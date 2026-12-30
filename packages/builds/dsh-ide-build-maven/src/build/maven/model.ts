/**
 * Maven 项目模型（**纯函数**）：pom → 工具窗要的那四段。
 *
 * ## 为什么自己解析，不跑 `mvn help:effective-pom`
 *
 * effective-pom 准，但一次要几秒到几十秒（还要联网解析父 pom 与插件版本）。
 * 工具窗要的是"这个仓库有哪些模块 / 哪些 profile / 哪些插件"，**看得见就够**，
 * 而且必须是**打开就有**。真正需要精确答案的动作（`dependency:tree`、
 * 双击 phase 跑构建）本来就交给 mvn。
 *
 * ## 有效 pom 的边界（诚实记录）
 *
 * 这里解析的是**单个 pom 的字面内容**：`<plugins>` / `<repositories>` 不合并父 pom，
 * profile 里的插件也不合并。所以 UI 上这一段标的是「本 pom 声明的」，
 * 不是「构建时真正生效的」—— 后者要 mvn 才知道。
 */
import { blockAtDepth, directChildText, mavenModules, scanTags, textOf } from './xml.js'
import type { MavenDependencyNode } from '../../contract.js'

/** 一个 profile。 */
export interface MavenProfile {
  readonly id: string
  /** `<activation><activeByDefault>true</activeByDefault>`。 */
  readonly activeByDefault: boolean
}

/** 一个插件的坐标（允许缺 groupId：Maven 默认 `org.apache.maven.plugins`）。 */
export interface MavenPluginRef {
  readonly groupId?: string
  readonly artifactId: string
  readonly version?: string
}

/** 一个仓库声明。 */
export interface MavenRepositoryRef {
  readonly id?: string
  readonly url?: string
}

/**
 * 一个 `<dependency>` 声明（devtools-ux-pass 票 03：两段式的第一段数据源）。
 *
 * 只收本地 pom 能直接看出来的字段；版本/scope 可能来自父链的
 * `<dependencyManagement>`，由 `src/maven/deps.ts` 合并（不在解析层猜）。
 */
export interface MavenDependencyRef {
  readonly groupId: string
  readonly artifactId: string
  readonly version?: string
  readonly type?: string
  readonly scope?: string
  readonly classifier?: string
  readonly optional?: boolean
}

/** 一个 pom 的模型。 */
export interface PomModel {
  readonly artifactId?: string
  readonly groupId?: string
  readonly version?: string
  /** `jar` / `pom` / `war`…；没写时 Maven 的默认是 `jar`。 */
  readonly packaging: string
  readonly parent?: {
    readonly groupId?: string
    readonly artifactId?: string
    readonly version?: string
    /**
     * `<parent><relativePath>` 原值（票 03）。
     *
     * `undefined` = 用 Maven 默认的 `../pom.xml`；空串 = 显式禁用相对路径；
     * 其它值 = 相对当前模块目录的 pom 路径/目录。
     */
    readonly relativePath?: string
  }
  /** **项目级** `<modules>`（不含 profile 里的）。 */
  readonly modules: readonly string[]
  readonly profiles: readonly MavenProfile[]
  readonly plugins: readonly MavenPluginRef[]
  readonly repositories: readonly MavenRepositoryRef[]
  /** **项目级** `<dependencies>`，票 03（两段式的第一段）。 */
  readonly dependencies: readonly MavenDependencyRef[]
  /** **项目级** `<dependencyManagement><dependencies>`，票 03（父链继承版本用）。 */
  readonly dependencyManagement: readonly MavenDependencyRef[]
}

/**
 * 取一个**片段**里直属子元素的文本。
 *
 * ⚠️ `blockAtDepth` 的 `depth` 是「这个标签打开时所处的层级」：整份 pom 里
 * `<parent>` 在 depth 1，而**片段** `<parent>…</parent>` 的内层在 depth **0**。
 * `dsh-ide-runs` 里现成的 `parentChildText` 对片段传了 1，实测恒返回
 * undefined —— 所以这里自己按片段语义取（`childOf(pom,'artifactId')` 仍走
 * 整份文档的 depth 1，两套语义别混）。
 * @param fragment - 片段（根标签已剥掉）。
 * @param tag - 子元素名。
 * @returns 文本；没有则 undefined。
 */
function childOf(fragment: string, tag: string): string | undefined {
  const block = blockAtDepth(fragment, tag, 0)
  if (block === undefined) return undefined
  const text = textOf(block)
  return text === '' ? undefined : text
}

/** Maven 标准生命周期（工具窗的 Lifecycle 段是固定表，不需要扫）。 */
export const LIFECYCLE_PHASES: readonly string[] = [
  'clean',
  'validate',
  'compile',
  'test',
  'package',
  'verify',
  'install',
  'site',
  'deploy',
]

/**
 * 检查 pom 的**基础 XML 结构**，给工具窗提供带行号诊断（票 15）。
 *
 * 这是有意保守的检查：只抓"标签没闭合 / 多闭合 / 根不是 project"这类会让模块
 * 静默消失的问题；不追求完整 XML 校验（Maven 自己会报更准的错）。返回空数组 =
 * 结构看不出来问题。
 *
 * ⚠️ 必须用 `scanTags` 跨行扫，不能按行跑正则：真实的根标签常写成多行
 * （`<project xmlns=…` 的 xmlns / schemaLocation 各占一行 —— ruoyi-vue-pro
 * 就是 3 行）。按行扫时这条开标签匹配不上，文件末尾的 `</project>` 就会被
 * 误报成"没有对应开标签"（真机上 41 个模块 41 条假诊断）。
 * @param text - `pom.xml` 原文。
 * @returns 诊断（行号 1-based）。
 */
export function diagnosePom(text: string): { line: number; message: string }[] {
  const problems: { line: number; message: string }[] = []
  const stack: { name: string; line: number }[] = []
  const lineStarts = lineStartOffsets(text)
  for (const tag of scanTags(text)) {
    const line = lineOf(lineStarts, tag.start)
    if (tag.kind === 'self') continue
    if (tag.kind === 'open') {
      stack.push({ name: tag.name, line })
      continue
    }
    const top = stack.at(-1)
    if (top === undefined) {
      problems.push({ line, message: `unexpected closing </${tag.name}> without an opening tag` })
      continue
    }
    if (top.name !== tag.name) {
      problems.push({
        line,
        message: `closing </${tag.name}> does not match <${top.name}> opened on line ${String(top.line)}`,
      })
      stack.pop()
      continue
    }
    stack.pop()
  }
  for (const open of stack.slice(-3)) {
    problems.push({ line: open.line, message: `<${open.name}> is not closed` })
  }
  if (problems.length === 0) {
    const hasRoot = blockAtDepth(text, 'project', 0) !== undefined || !text.trim().startsWith('<')
    if (!hasRoot) problems.push({ line: 1, message: 'the pom must have a <project> root element' })
  }
  return problems
}

/**
 * 每个行首的字符下标（第 1 行的下标是 0）。
 * @param text - 原文。
 * @returns 升序下标表。
 */
function lineStartOffsets(text: string): number[] {
  const starts = [0]
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) {
    starts.push(index + 1)
  }
  return starts
}

/**
 * 一个字符下标落在第几行（1-based；二分查找）。
 * @param starts - `lineStartOffsets` 的结果。
 * @param offset - 字符下标。
 * @returns 1-based 行号。
 */
function lineOf(starts: readonly number[], offset: number): number {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    const start = starts[mid]
    if (start !== undefined && start <= offset) low = mid
    else high = mid - 1
  }
  return low + 1
}

/**
 * 解析一个 pom。
 * @param text - `pom.xml` 原文。
 * @returns 模型（解析不出来的字段就是 undefined，不抛）。
 */
export function parsePom(text: string): PomModel {
  const packaging = directChildText(text, 'packaging') ?? 'jar'
  const parent = blockAtDepth(text, 'parent', 1)

  /**
   * 取一个字段；缺了就返回空对象。
   *
   * 这样写而不是三元表达式塞进字面量：`exactOptionalPropertyTypes` 下
   * `{ key: string | undefined }` 和 `{ key?: string }` 是两种类型，直接塞会报错。
   * @param key - 字段名。
   * @returns 可展开的对象。
   */
  const child = (key: 'artifactId' | 'groupId' | 'version'): Record<string, string> => {
    const value = directChildText(text, key)
    return value === undefined ? {} : { [key]: value }
  }

  return {
    ...child('artifactId'),
    ...child('groupId'),
    ...child('version'),
    packaging,
    ...(parent === undefined
      ? {}
      : {
          parent: {
            ...(childOf(parent, 'groupId') === undefined ? {} : { groupId: childOf(parent, 'groupId') as string }),
            ...(childOf(parent, 'artifactId') === undefined ? {} : { artifactId: childOf(parent, 'artifactId') as string }),
            ...(childOf(parent, 'version') === undefined ? {} : { version: childOf(parent, 'version') as string }),
            // ⚠️ `<relativePath/>`（空标签）与「没写 relativePath」是两种语义：
            //   前者显式禁用相对路径（去仓库找父 pom），后者用 Maven 默认的 `../pom.xml`。
            //   这里用 block 存在性 + 文本区分它们（空串 = 显式禁用）。
            ...(blockAtDepth(parent, 'relativePath', 0) === undefined
              ? {}
              : { relativePath: textOf(blockAtDepth(parent, 'relativePath', 0) ?? '') }),
          },
        }),
    modules: mavenModules(text),
    profiles: parseProfiles(text),
    plugins: parsePlugins(text),
    repositories: parseRepositories(text),
    dependencies: parseDependencies(text),
    dependencyManagement: parseDependencyManagement(text),
  }
}

/**
 * 一个 `<dependencies>` 块里的依赖声明（按出现顺序，去重按 `g:a:type:classifier`）。
 * @param block - `<dependencies>` 的内层（或它自己）。
 * @returns 依赖声明。
 */
function parseDependencyRefs(block: string): MavenDependencyRef[] {
  const out: MavenDependencyRef[] = []
  const seen = new Set<string>()
  for (const match of block.matchAll(/<dependency\b[^>]*>([\s\S]*?)<\/dependency>/gu)) {
    const inner = match[1] ?? ''
    const artifactId = childOf(inner, 'artifactId')
    if (artifactId === undefined) continue
    const groupId = childOf(inner, 'groupId')
    if (groupId === undefined) continue
    const type = childOf(inner, 'type')
    const classifier = childOf(inner, 'classifier')
    const key = `${groupId}:${artifactId}:${type ?? 'jar'}:${classifier ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    const version = childOf(inner, 'version')
    const scope = childOf(inner, 'scope')
    const optional = (childOf(inner, 'optional') ?? '').toLowerCase() === 'true'
    out.push({
      groupId,
      artifactId,
      ...(version === undefined ? {} : { version }),
      ...(type === undefined ? {} : { type }),
      ...(scope === undefined ? {} : { scope }),
      ...(classifier === undefined ? {} : { classifier }),
      ...(optional ? { optional } : {}),
    })
  }
  return out
}

/**
 * **项目级** `<dependencies>`（票 03 两段式的第一段）。
 *
 * 只认 depth 1 的块：`<profiles>` / `<dependencyManagement>` 里的同名标签在更深处，
 * 不属于「这个模块无条件声明的直接依赖」。
 * @param text - pom 原文。
 * @returns 直接依赖声明。
 */
export function parseDependencies(text: string): MavenDependencyRef[] {
  const block = blockAtDepth(text, 'dependencies', 1)
  if (block === undefined) return []
  return parseDependencyRefs(block)
}

/**
 * **项目级** `<dependencyManagement><dependencies>`（票 03：父链给版本/scope）。
 * @param text - pom 原文。
 * @returns 管理中的依赖声明。
 */
export function parseDependencyManagement(text: string): MavenDependencyRef[] {
  const management = blockAtDepth(text, 'dependencyManagement', 1)
  if (management === undefined) return []
  const block = blockAtDepth(management, 'dependencies', 0)
  if (block === undefined) return []
  return parseDependencyRefs(block)
}

/**
 * `<profiles>` 段。
 *
 * ⚠️ 只认**项目级** `<profiles>`（depth 1）：`<profiles>` 只会出现在顶层，
 * 但要防 `<pluginManagement>` 里嵌套的同名标签（第三方 pom 里见过）。
 * @param text - pom 原文。
 * @returns profile 列表。
 */
function parseProfiles(text: string): MavenProfile[] {
  const block = blockAtDepth(text, 'profiles', 1)
  if (block === undefined) return []
  const profiles: MavenProfile[] = []
  for (const match of block.matchAll(/<profile\b[^>]*>([\s\S]*?)<\/profile>/gu)) {
    const inner = match[1] ?? ''
    const id = childOf(inner, 'id')
    if (id === undefined) continue
    const activation = blockAtDepth(inner, 'activation', 0)
    const activeByDefault =
      activation !== undefined && (childOf(activation, 'activeByDefault') ?? '').toLowerCase() === 'true'
    profiles.push({ id, activeByDefault })
  }
  return profiles
}

/**
 * `<build><plugins>` + `<build><pluginManagement><plugins>`。
 *
 * 两段都收，因为工具窗要的是"这个项目用了哪些插件"——`pluginManagement` 里
 * 声明的版本同样决定构建行为（只是不一定被激活）。
 * @param text - pom 原文。
 * @returns 插件坐标（按出现顺序去重）。
 */
function parsePlugins(text: string): MavenPluginRef[] {
  const out: MavenPluginRef[] = []
  const seen = new Set<string>()
  const blocks: string[] = []
  const build = blockAtDepth(text, 'build', 1)
  if (build !== undefined) {
    for (const section of ['plugins', 'pluginManagement']) {
      const inner = blockAtDepth(build, section, 0)
      if (inner === undefined) continue
      const plugins = section === 'plugins' ? inner : blockAtDepth(inner, 'plugins', 0)
      if (plugins !== undefined) blocks.push(plugins)
    }
  }
  for (const block of blocks) {
    for (const match of block.matchAll(/<plugin\b[^>]*>([\s\S]*?)<\/plugin>/gu)) {
      const inner = match[1] ?? ''
      const artifactId = childOf(inner, 'artifactId')
      if (artifactId === undefined) continue
      const groupId = childOf(inner, 'groupId')
      const key = `${groupId ?? 'org.apache.maven.plugins'}:${artifactId}`
      if (seen.has(key)) continue
      seen.add(key)
      const version = childOf(inner, 'version')
      out.push({ ...(groupId === undefined ? {} : { groupId }), artifactId, ...(version === undefined ? {} : { version }) })
    }
  }
  return out
}

/**
 * `<repositories>` 段。
 * @param text - pom 原文。
 * @returns 仓库列表。
 */
function parseRepositories(text: string): MavenRepositoryRef[] {
  const block = blockAtDepth(text, 'repositories', 1)
  if (block === undefined) return []
  const out: MavenRepositoryRef[] = []
  for (const match of block.matchAll(/<repository\b[^>]*>([\s\S]*?)<\/repository>/gu)) {
    const inner = match[1] ?? ''
    const id = childOf(inner, 'id')
    const url = childOf(inner, 'url')
    if (id === undefined && url === undefined) continue
    out.push({ ...(id === undefined ? {} : { id }), ...(url === undefined ? {} : { url }) })
  }
  return out
}

/** 依赖树里的一行。 */
export interface MavenTreeNode {
  /** 0 = 模块自己，1 = 直接依赖，2 = 传递依赖… */
  readonly depth: number
  readonly groupId: string
  readonly artifactId: string
  readonly version: string
  /** `jar` / `pom` / `war`… */
  readonly type?: string
  readonly scope?: string
  /** `(version managed from …)` / `(omitted for conflict with …)` 这类后缀。 */
  readonly note?: string
}

/**
 * 解析 `mvn dependency:tree -DoutputType=text` 的输出。
 *
 * 输出形如（前缀固定 3 字符一级：`|  ` / `+- ` / `\\- ` / `   `）：
 *
 * ```
 * com.shop:order-service:jar:1.0.0
 * +- org.springframework.boot:spring-boot-starter-web:jar:3.3.5:compile
 * |  +- org.springframework:spring-web:jar:6.1.14:compile
 * \\- com.shop:common:jar:1.0.0:compile (version managed from 1.2.0)
 * ```
 *
 * @param text - mvn 的标准输出（可含 `[INFO]` 前缀与其它行）。
 * @returns 树（按输出顺序）。认不出的行跳过。
 */
export function parseDependencyTree(text: string): MavenTreeNode[] {
  const out: MavenTreeNode[] = []
  for (const rawLine of text.split(/\r?\n/u)) {
    // mvn 的行一般带 `[INFO] `；没有也能解析
    const line = rawLine.replace(/^\s*\[(?:INFO|DEBUG|WARNING)\]\s?/u, '')
    if (line.trim() === '') continue
    // 前缀：连续的 `|  ` / `+- ` / `\- ` / `   `（每级 3 字符）
    const prefix = /^[|+\\\-\s]*/u.exec(line)?.[0] ?? ''
    const rest = line.slice(prefix.length)
    const depth = Math.floor(prefix.length / 3)
    // `groupId:artifactId:type:version[:scope]`，后面可能跟括号注释
    const match = /^([\w.-]+):([\w.-]+):([\w.-]+):([\w.~-]+)(?::([\w-]+))?/u.exec(rest)
    if (match === null) continue
    const [, groupId, artifactId, type, version, scope] = match
    if (groupId === undefined || artifactId === undefined || type === undefined || version === undefined) continue
    const note = /\(([^)]+)\)/u.exec(rest)?.[1]
    out.push({
      depth,
      groupId,
      artifactId,
      version,
      type,
      ...(scope === undefined ? {} : { scope }),
      ...(note === undefined ? {} : { note }),
    })
  }
  return out
}

/**
 * 这个模块该不该在工具窗里显示（`pom` 打包的聚合模块不产生可运行产物）。
 * @param packaging - 模块的 packaging。
 * @returns 是聚合模块时为 true。
 */
export function isAggregator(packaging: string): boolean {
  return packaging === 'pom'
}

/**
 * 一个 pom 的坐标（`groupId:artifactId:version`），显示用。
 * @param pom - 模型。
 * @returns 坐标串；缺字段时尽量拼出可读的形式。
 */
export function coordinatesOf(pom: PomModel): string {
  const group = pom.groupId ?? pom.parent?.groupId ?? '?'
  const version = pom.version ?? pom.parent?.version ?? '?'
  return `${group}:${pom.artifactId ?? '?'}:${version}`
}

/** 供单测/调用的内部辅助出口（保持 XML 依赖面窄）。 */
export { textOf }



/**
 * 把 profile 三态变成 Maven 的 `-P` 参数（**纯函数**，D-B6-1）。
 *
 * - 已选（selected）→ `id`；
 * - 显式停用（disabled）→ `!id`（Maven 标准写法，停用 activeByDefault）；
 * - 两者都没有 = 未选（默认激活的仍会激活，除非在 disabled 里）。
 * @param selected - 显式启用。
 * @param disabled - 显式停用。
 * @returns `['-P', 'a,!b']`（没有选中项时返回空数组）。
 */
export function profilesArgv(
  selected: readonly string[],
  disabled: readonly string[],
): string[] {
  const tokens: string[] = []
  for (const id of [...new Set(selected)].sort()) tokens.push(id)
  for (const id of [...new Set(disabled)].sort()) tokens.push(`!${id}`)
  return tokens.length === 0 ? [] : ['-P', tokens.join(',')]
}

/**
 * 持久化状态与当前 pom 的 profile 列表**对账**（D-B6-1：丢弃已不存在的 id）。
 * @param state - 持久化状态。
 * @param known - 当前工程所有 profile id。
 * @param defaults - activeByDefault 的 id（disabled 只允许来自这里）。
 * @returns 对账后的状态。
 */
export function reconcileProfiles(
  state: { readonly selected: readonly string[]; readonly disabled: readonly string[] },
  known: readonly string[],
  defaults: readonly string[],
): { selected: string[]; disabled: string[] } {
  const knownSet = new Set(known)
  const defaultSet = new Set(defaults)
  return {
    selected: [...new Set(state.selected)].filter((id) => knownSet.has(id)).sort(),
    disabled: [...new Set(state.disabled)].filter((id) => knownSet.has(id) && defaultSet.has(id)).sort(),
  }
}

/**
 * 给依赖树加冲突/管理标记（**纯函数**，D-B6-2）。
 *
 * 冲突规则：同 GA 出现多个**不同解析版本**，或这一行带 `(omitted for conflict …)`。
 * managed：note 里出现 `version managed from`（dependencyManagement/BOM 选定版本）。
 * @param nodes - 解析出的节点。
 * @returns 新数组（不修改入参）。
 */
export function annotateDependencyTree(nodes: readonly MavenDependencyNode[]): MavenDependencyNode[] {
  const versions = new Map<string, Set<string>>()
  for (const node of nodes) {
    const key = `${node.groupId}:${node.artifactId}`
    const set = versions.get(key) ?? new Set<string>()
    set.add(node.version)
    versions.set(key, set)
  }
  return nodes.map((node) => {
    const key = `${node.groupId}:${node.artifactId}`
    const note = node.note ?? ''
    const omitted = /omitted for/u.test(note)
    const omittedFor = /omitted for conflict with ([\w.:-]+)/u.exec(note)?.[1]
    const conflict = omitted || (versions.get(key)?.size ?? 0) > 1
    const managed = /version managed from/u.test(note)
    return {
      ...node,
      ...(conflict ? { conflict: true } : {}),
      ...(omitted ? { omitted: true } : {}),
      ...(omittedFor === undefined ? {} : { omittedFor }),
      ...(managed ? { managed: true } : {}),
    }
  })
}

/**
 * 在 pom 文本里找一个依赖的声明行（**纯函数**，点击依赖跳 pom 用）。
 *
 * 只按 `<artifactId>` 匹配：同一 artifact 出现多次（dependencyManagement/plugin）
 * 时取**第一个**；找不到返回 undefined（UI 不提供跳转）。
 * @param text - pom 原文。
 * @param artifactId - 依赖的 artifactId。
 * @returns 1-based 行号。
 */
export function dependencyDeclarationLine(text: string, artifactId: string): number | undefined {
  const lines = text.split('\n')
  const needle = `<artifactId>${artifactId}</artifactId>`
  for (let index = 0; index < lines.length; index += 1) {
    if ((lines[index] ?? '').replaceAll(/\s/gu, '').includes(needle)) return index + 1
  }
  return undefined
}
