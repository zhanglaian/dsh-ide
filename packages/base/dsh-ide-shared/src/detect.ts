/**
 * **运行目标发现（detect）的通用工具** —— 从 `dsh-ide-runs` 搬到 shared
 * （票 12）：Java 的检测搬进 `dsh-ide-lang-java`，但 XML/YAML 扫描、
 * 入口点扫描、端口提示这些是**与语言无关**的通用件，核心（gradle/node/compose）
 * 与语言插件（Maven/Java）都要用同一份。
 *
 * ## 迁移方式
 *
 * `runs/src/detect/{xml,yaml,stats,scan-sources,port-hint}.ts` 现在只是
 * re-export 本模块（旧 import 路径不变）；客户端 bundle 只 `import type` 其中的
 * 类型（`PortHint` 等来自 `./launch.js`），所以这个模块**只在 host 侧运行**。
 *
 * 内容顺序：XML 扫描器 → YAML 轻解析 → 扫描统计 → 入口点扫描 → 端口提示。
 */
import type { PortHint } from './launch.js'
import { collectFiles, DEFAULT_SKIP_DIRS, readFileIfPresent, type FsLike } from './fs-util.js'

/**
 * 极小的 XML 扫描器 —— 只为了从 `pom.xml` 里抠出**项目级**的 `<modules>`。
 *
 * 为什么不用正则一把梭：`<modules>` 在 pom 里会出现**两次**，
 * 一次是项目级的（真正要的），一次在 `<profiles><profile><modules>` 里
 * （profile 不激活时那些模块根本不存在）。正则分不清，会把 profile 里的
 * 模块也扫进来 —— 结果就是列出几个永远启动不了的幽灵模块。
 *
 * 所以这里做一件很窄的事：**带深度计数地扫标签**，只在指定深度取块。
 * 不做 DTD、不做命名空间解析、不做 CDATA 里的标签（那些都跳过）。
 */

/** 一个标签的原始位置。 */
export interface XmlTag {
  /** 标签名，含命名空间前缀（`maven:foo`）。 */
  readonly name: string
  readonly kind: 'open' | 'close' | 'self'
  /** `<` 的下标。 */
  readonly start: number
  /** `>` 之后的下标。 */
  readonly end: number
}

/** XML 预定义实体 + 数字实体。 */
const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

/** 解开 XML 实体；不认识的保持原样（宁可显示 `&nbsp;` 也别吃掉它）。 */
export function decodeXml(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isNaN(code) ? whole : String.fromCodePoint(code)
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isNaN(code) ? whole : String.fromCodePoint(code)
    }
    return ENTITIES[body] ?? whole
  })
}

/**
 * 扫出所有标签。
 *
 * 跳过的内容：注释、CDATA、处理指令（`<?xml ...?>`）、DOCTYPE、以及属性值内部
 * 的 `>`（靠引号状态跟踪）。
 * @param xml - 原始文本。
 * @returns 按出现顺序排列的标签。
 */
export function scanTags(xml: string): XmlTag[] {
  const tags: XmlTag[] = []
  let i = 0
  while (i < xml.length) {
    const lt = xml.indexOf('<', i)
    if (lt === -1) break

    // 注释 / CDATA / 处理指令 / DOCTYPE：整段跳过
    if (xml.startsWith('<!--', lt)) {
      const close = xml.indexOf('-->', lt + 4)
      i = close === -1 ? xml.length : close + 3
      continue
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const close = xml.indexOf(']]>', lt + 9)
      i = close === -1 ? xml.length : close + 3
      continue
    }
    if (xml.startsWith('<?', lt) || xml.startsWith('<!', lt)) {
      const close = xml.indexOf('>', lt + 2)
      i = close === -1 ? xml.length : close + 1
      continue
    }

    // 找标签的收尾 `>`，途中跟踪引号，别被属性里的 `>` 骗了
    let j = lt + 1
    let quote: string | undefined
    while (j < xml.length) {
      const ch = xml[j]
      if (quote !== undefined) {
        if (ch === quote) quote = undefined
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        break
      }
      j += 1
    }
    if (j >= xml.length) break

    const inner = xml.slice(lt + 1, j)
    if (inner.startsWith('/')) {
      const name = inner.slice(1).trim()
      if (name !== '') tags.push({ name, kind: 'close', start: lt, end: j + 1 })
    } else {
      const selfClosing = inner.endsWith('/')
      const name = inner.replace(/\/$/, '').trim().split(/[\s]/, 1)[0] ?? ''
      if (name !== '') tags.push({ name, kind: selfClosing ? 'self' : 'open', start: lt, end: j + 1 })
    }
    i = j + 1
  }
  return tags
}

/**
 * 取第一个**在指定深度打开**的 `<tag>` 的内层文本。
 *
 * 深度定义：根元素在深度 0 打开、其内容处于深度 1。所以
 * `blockAtDepth(pom, 'modules', 1)` 拿到的就是 `<project>` 的直接子元素
 * `<modules>`，profile 里的那个在更深的地方，取不到。
 * @param xml - 原始文本。
 * @param tag - 标签名。
 * @param depth - 该标签**打开时**所处的深度。
 * @returns 内层原始文本；没有则 undefined。
 */
export function blockAtDepth(xml: string, tag: string, depth: number): string | undefined {
  const tags = scanTags(xml)
  let level = 0
  for (let index = 0; index < tags.length; index += 1) {
    const current = tags[index] as XmlTag
    if (current.kind === 'close') {
      level -= 1
      continue
    }
    if (level === depth && current.name === tag) {
      if (current.kind === 'self') return ''
      // 找到配对的 close
      let inner = level + 1
      for (let k = index + 1; k < tags.length; k += 1) {
        const probe = tags[k] as XmlTag
        if (probe.kind === 'close') {
          inner -= 1
          if (inner === level) return xml.slice(current.end, probe.start)
        } else if (probe.kind === 'open') {
          inner += 1
        }
      }
      return xml.slice(current.end)
    }
    if (current.kind === 'open') level += 1
  }
  return undefined
}

/** 去掉所有标签，只留文本（再解实体、压空白）。 */
export function textOf(xml: string): string {
  return decodeXml(xml.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim()
}

/**
 * 取根元素的直接子元素文本，如 `directChildText(pom, 'artifactId')`。
 * @param xml - 原始文本。
 * @param tag - 子元素名。
 * @returns 文本；没有则 undefined。
 */
export function directChildText(xml: string, tag: string): string | undefined {
  const block = blockAtDepth(xml, tag, 1)
  if (block === undefined) return undefined
  const text = textOf(block)
  return text === '' ? undefined : text
}

/**
 * 取根元素直接子元素 `<parent>` 里的某个子元素，如 `parent/artifactId`。
 * @param xml - 原始文本。
 * @param tag - `<parent>` 内的子元素名。
 * @returns 文本；没有则 undefined。
 */
export function parentChildText(xml: string, tag: string): string | undefined {
  const parent = blockAtDepth(xml, 'parent', 1)
  if (parent === undefined) return undefined
  const block = blockAtDepth(parent, tag, 1)
  if (block === undefined) return undefined
  const text = textOf(block)
  return text === '' ? undefined : text
}

/**
 * 项目级 `<modules>` 里的模块路径列表。
 *
 * 顺带处理 Maven 里常见的两种写法：`<module>services/user-service</module>`
 * 这种**嵌套路径**是合法的，必须原样保留；末尾斜杠则要去掉。
 * @param pom - `pom.xml` 原文。
 * @returns 模块路径（相对 pom 所在目录），已去重。
 */
export function mavenModules(pom: string): string[] {
  const block = blockAtDepth(pom, 'modules', 1)
  if (block === undefined) return []
  const paths: string[] = []
  for (const match of block.matchAll(/<module\b[^>]*>([\s\S]*?)<\/module>/g)) {
    const raw = textOf(match[1] ?? '')
    if (raw === '') continue
    // 统一成 `/` 分隔、去掉 `./` 前缀与末尾斜杠；Windows 风格的反斜杠也顺手换掉
    const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
    if (normalized === '' || normalized === '.') continue
    if (!paths.includes(normalized)) paths.push(normalized)
  }
  return paths
}

/**
 * `pom.xml` 里有没有某个 artifactId 的插件/依赖（任意深度）。
 * @param pom - `pom.xml` 原文。
 * @param artifactId - 要查的 artifactId。
 * @returns 命中则 true。
 */
export function mentionsArtifact(pom: string, artifactId: string): boolean {
  const pattern = new RegExp(`<artifactId>\\s*${escapeRe(artifactId)}\\s*</artifactId>`)
  return pattern.test(pom)
}

/** 转义正则里的字面量。 */
function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 某个 artifactId 是**真的当插件用了**，还是只在 `pluginManagement` 里被管着。
 *
 * ★ 这两者必须分开：`pluginManagement` 只声明版本与默认配置，**不会**让模块
 * 变成可执行的 boot 应用。把 `pluginManagement` 当成"有 boot 插件"会让
 * 一堆纯库模块的理由变成"有 boot 插件"，等于误导用户去点它。
 * @param pom - `pom.xml` 原文。
 * @param artifactId - 要查的 artifactId。
 * @returns `plugin` = 在 `<build><plugins>` 里；`managed` = 只在 pluginManagement 里；`none` = 都没有。
 */
export function artifactUsage(pom: string, artifactId: string): 'plugin' | 'managed' | 'none' {
  const block = blockAtDepth(pom, 'build', 1)
  if (block === undefined) return 'none'
  // ⚠️ `block` 已经是 `<build>` 的**内层文本**，所以它的直接子元素在深度 0 打开
  //    （对比 `blockAtDepth(pom, 'build', 1)`：那里的 1 是因为 pom 有 `<project>` 包着）。
  const managed = blockAtDepth(block, 'pluginManagement', 0) ?? ''
  const plugins = blockAtDepth(block, 'plugins', 0) ?? ''
  if (mentionsArtifact(plugins, artifactId)) return 'plugin'
  if (mentionsArtifact(managed, artifactId)) return 'managed'
  return 'none'
}

/**
 * 极小的 YAML 子集解析器 —— 只够读 `application.yml` 的 `server.port`
 * 和 `docker-compose.yml` 的 `services`。
 *
 * **为什么不引 yaml 库**：设计文档第 17 条要求 host 侧只用 `ctx.*` 能力，
 * 而引一个运行时依赖会把这个"零依赖可内联"的插件变重。更重要的是：
 * 我们只需要**两个具体位置**的值，不需要一个完整的 YAML 实现。
 *
 * 支持的子集（够用，且都有测试）：
 * - 缩进嵌套的映射（`key:` 下面缩进更多就是子块）
 * - 行内标量（`key: value`），带引号或不带
 * - 块序列（`- item`）与流序列（`key: [a, b]`）
 * - `#` 注释（引号里的 `#` 不算）
 *
 * **不支持的**（遇到了就返回 undefined，绝不猜）：锚点/别名、多行标量
 * （`|` / `>`）、复杂键、制表符缩进。
 */

/** 一行 YAML 的解析结果。 */
export interface YamlEntry {
  /** 缩进空格数。 */
  readonly indent: number
  /** `key:` 或 `key: value` 的键；纯列表项为 undefined。 */
  readonly key?: string
  /** 行内值（已去引号、去行尾注释）。 */
  readonly value?: string
  /** `- xxx` 里的 xxx。 */
  readonly item?: string
  /** 从 1 开始的行号。 */
  readonly line: number
}

/** 去掉行尾注释；引号里的 `#` 保留。 */
function stripComment(text: string): string {
  let quote: string | undefined
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== undefined) {
      if (ch === quote) quote = undefined
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(text[i - 1] ?? ''))) {
      return text.slice(0, i)
    }
  }
  return text
}

/** 去掉包裹的引号。 */
function unquote(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

/**
 * 把文本切成条目序列。
 * @param text - 文件原文。
 * @returns 按出现顺序排列的条目；空行、注释、`---`、`%YAML` 都不产生条目。
 */
export function parseYamlLite(text: string): YamlEntry[] {
  const entries: YamlEntry[] = []
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? ''
    // 制表符缩进是 YAML 明令禁止的；这里直接当普通字符，不做兼容
    const withoutComment = stripComment(raw)
    if (withoutComment.trim() === '') continue
    const trimmed = withoutComment.trim()
    if (trimmed === '---' || trimmed.startsWith('%YAML')) continue

    const indent = withoutComment.length - withoutComment.trimStart().length
    const line = index + 1

    if (trimmed.startsWith('- ') || trimmed === '-') {
      entries.push({ indent, item: unquote(trimmed.slice(1)), line })
      continue
    }

    const colon = trimmed.indexOf(':')
    if (colon === -1) {
      // 没有冒号也不是列表项 —— 不是我们支持的子集，跳过而不是猜
      continue
    }
    const key = unquote(trimmed.slice(0, colon))
    const rest = trimmed.slice(colon + 1).trim()
    entries.push(rest === '' ? { indent, key, line } : { indent, key, value: unquote(rest), line })
  }
  return entries
}

/** 一个键的子块范围 `[start, end)`。 */
function blockRange(entries: readonly YamlEntry[], keyIndex: number): [number, number] {
  const keyIndent = entries[keyIndex]?.indent ?? 0
  let end = keyIndex + 1
  while (end < entries.length && (entries[end]?.indent ?? 0) > keyIndent) end += 1
  return [keyIndex + 1, end]
}

/** 一个待查找路径解析出的作用域。 */
interface YamlScope {
  /** 作用域在 entries 里的起止（左闭右开）。 */
  readonly from: number
  readonly to: number
  /** 路径的最后一段：要在作用域里找的键名。 */
  readonly last: string
}

/**
 * 沿路径逐段下钻，返回最后一段要用的作用域。
 *
 * 每段都必须比上一段缩进更深 —— 这正是"嵌套"在 YAML 里的定义。
 * @param entries - 条目序列。
 * @param path - 键路径，至少一段。
 * @returns 作用域；中间某段找不到时 undefined。
 */
function resolveScope(entries: readonly YamlEntry[], path: readonly string[]): YamlScope | undefined {
  const last = path[path.length - 1]
  if (last === undefined) return undefined
  let from = 0
  let to = entries.length
  for (const segment of path.slice(0, -1)) {
    let keyIndex = -1
    for (let i = from; i < to; i += 1) {
      if (entries[i]?.key === segment) {
        keyIndex = i
        break
      }
    }
    if (keyIndex === -1) return undefined
    ;[from, to] = blockRange(entries, keyIndex)
  }
  return { from, to, last }
}

/** 在作用域里找第一个名为 `key` 的条目下标。 */
function findKey(entries: readonly YamlEntry[], scope: YamlScope): number {
  for (let i = scope.from; i < scope.to; i += 1) {
    if (entries[i]?.key === scope.last) return i
  }
  return -1
}

/**
 * 按路径找条目，如 `yamlValue(entries, ['server', 'port'])`。
 *
 * 最后一段没有行内值时也会返回该条目（`server:` 这种纯容器），
 * 调用方可以用 `value === undefined` 区分。
 * @param entries - `parseYamlLite` 的结果。
 * @param path - 键路径。
 * @returns 命中的条目；没找到返回 undefined。
 */
export function yamlValue(entries: readonly YamlEntry[], path: readonly string[]): YamlEntry | undefined {
  const scope = resolveScope(entries, path)
  if (scope === undefined) return undefined
  const index = findKey(entries, scope)
  return index === -1 ? undefined : entries[index]
}

/**
 * 取某个键下面的序列项，块序列与流序列都认。
 * @param entries - `parseYamlLite` 的结果。
 * @param path - 键路径。
 * @returns 项文本；没有则空数组。
 */
export function yamlItems(entries: readonly YamlEntry[], path: readonly string[]): string[] {
  const scope = resolveScope(entries, path)
  if (scope === undefined) return []
  const index = findKey(entries, scope)
  if (index === -1) return []
  const entry = entries[index] as YamlEntry
  if (entry.value !== undefined && entry.value.startsWith('[') && entry.value.endsWith(']')) {
    return entry.value
      .slice(1, -1)
      .split(',')
      .map((part) => unquote(part))
      .filter((part) => part !== '')
  }
  const [from, to] = blockRange(entries, index)
  const items: string[] = []
  for (let i = from; i < to; i += 1) {
    const item = entries[i]?.item
    if (item !== undefined && item !== '') items.push(item)
  }
  return items
}

/**
 * 取某个键下面所有**直接子键**的名字。
 *
 * `docker-compose.yml` 的 `services:` 下面是服务名，它们没有行内值、只有子块，
 * 用这个函数把它们列出来。只认**同一缩进层**的键，更深的孙子不算。
 * @param entries - `parseYamlLite` 的结果。
 * @param path - 键路径。
 * @returns 子键名，按出现顺序、已去重。
 */
export function yamlChildKeys(entries: readonly YamlEntry[], path: readonly string[]): string[] {
  const scope = resolveScope(entries, path)
  if (scope === undefined) return []
  const index = findKey(entries, scope)
  if (index === -1) return []
  const [from, to] = blockRange(entries, index)
  const childIndent = entries[from]?.indent
  if (childIndent === undefined) return []
  const keys: string[] = []
  for (let i = from; i < to; i += 1) {
    const entry = entries[i]
    if (entry?.indent === childIndent && entry.key !== undefined && !keys.includes(entry.key)) {
      keys.push(entry.key)
    }
  }
  return keys
}

/**
 * 取某个键下面某个子键的值，如 `yamlChildValue(entries, ['services','db'], 'image')`。
 * @param entries - `parseYamlLite` 的结果。
 * @param path - 父键路径。
 * @param child - 子键名。
 * @returns 命中的条目；没有则 undefined。
 */
export function yamlChildValue(
  entries: readonly YamlEntry[],
  path: readonly string[],
  child: string,
): YamlEntry | undefined {
  const scope = resolveScope(entries, path)
  if (scope === undefined) return undefined
  const index = findKey(entries, scope)
  if (index === -1) return undefined
  const [from, to] = blockRange(entries, index)
  for (let i = from; i < to; i += 1) {
    if (entries[i]?.key === child) return entries[i]
  }
  return undefined
}

/**
 * 扫描统计的累加器。
 *
 * 单独一个小接口，是因为"扫了多少文件/多少目录"这件事分散在四层调用里
 * （detect → buildXxxCandidates → scanModuleSources → collectFiles），
 * 逐层往返回值里塞会把每个签名都撑大。传一个可变对象进去最省事，
 * 而且这些数字只用于**展示与排障**，不影响任何判断。
 */
export interface ScanStats {
  filesRead: number
  dirsVisited: number
  /** 因为黑名单被整棵跳过的目录名（去重）。 */
  readonly skippedDirs: Set<string>
}

/** 建一个空累加器。 */
export function createStats(): ScanStats {
  return { filesRead: 0, dirsVisited: 0, skippedDirs: new Set() }
}

/** 把一次源码扫描的计数并进累加器。 */
export function addStats(
  stats: ScanStats,
  scan: { readonly filesRead: number; readonly dirsVisited: number; readonly skippedDirs: readonly string[] },
): void {
  stats.filesRead += scan.filesRead
  stats.dirsVisited += scan.dirsVisited
  for (const name of scan.skippedDirs) stats.skippedDirs.add(name)
}

/**
 * 入口点扫描 —— §5.5 的落地。
 *
 * **为什么找入口点而不是找注解**（设计文档已实测）：
 *
 * ```java
 * @CompanyBootApplication          // ← 公司封装，这里没有 @SpringBootApplication
 * public class UserServiceApplication {
 *     public static void main(String[] args) { ... }   // ← 入口点无法被封装掉
 * }
 * ```
 *
 * `grep @SpringBootApplication` 会漏掉 user-service，`grep "public static void main"` 全中。
 *
 * 搜索空间严格限定在模块的 `src/main/java`（以及 Kotlin 的 `src/main/kotlin`）：
 * `src/test/java` 里到处都是带 `main` 的工具类，`target/` 里是构建产物里的旧副本。
 */

/** 入口点所在的语言。 */
export type SourceLanguage = 'java' | 'kotlin' | 'go' | 'python'

/** 一个入口点。 */
export interface EntryPoint {
  readonly language: SourceLanguage
  /** 主类全名 / Go 的包目录 / Python 的文件路径。 */
  readonly name: string
  /** 相对工作区根的文件路径。 */
  readonly file: string
}

/** 一次源码扫描的结果。 */
export interface SourceScan {
  readonly entryPoint?: EntryPoint
  /** 一共找到几个入口点 —— 多于 1 个时界面要提示"这个模块有多个主类"。 */
  readonly entryPointCount: number
  /** 命中的 Spring 注解（去重）。用来给"不可启动"写更具体的理由。 */
  readonly annotations: readonly string[]
  readonly filesRead: number
  /** 走过了多少个目录 —— 大仓库里这个数决定扫描要多久。 */
  readonly dirsVisited: number
  /** 因为黑名单被整棵跳过的目录名。 */
  readonly skippedDirs: readonly string[]
  readonly truncated?: string
}

/** Java：`public static void main(String[] args)`，允许 `final`、`String...`、`args[]`。 */
const JAVA_MAIN = /public\s+static\s+void\s+main\s*\(/
/** Kotlin：顶层或伴生对象里的 `fun main(`。 */
const KOTLIN_MAIN = /\bfun\s+main\s*\(/
/** Go：`package main` 与 `func main()` 必须同时出现。 */
const GO_PACKAGE_MAIN = /^\s*package\s+main\b/m
const GO_FUNC_MAIN = /^\s*func\s+main\s*\(\s*\)/m
/** Python：`if __name__ == "__main__":`。 */
const PYTHON_MAIN = /if\s+__name__\s*==\s*['"]__main__['"]\s*:/

/** 值得记下来、用于解释"为什么不可启动"的注解。 */
const INTERESTING_ANNOTATIONS: readonly string[] = [
  '@SpringBootApplication',
  '@EnableEurekaServer',
  '@EnableEurekaClient',
  '@EnableDiscoveryClient',
  '@EnableFeignClients',
  '@EnableConfigServer',
  '@ComponentScan',
]

/** 从 Java 源码里抠出包名。 */
function javaPackage(text: string): string | undefined {
  const match = /^\s*package\s+([\w.]+)\s*;/m.exec(text)
  return match?.[1]
}

/** 语言判定：靠文件扩展名。 */
function languageOf(name: string): SourceLanguage | undefined {
  if (name.endsWith('.java')) return 'java'
  if (name.endsWith('.kt') || name.endsWith('.kts')) return 'kotlin'
  if (name.endsWith('.go')) return 'go'
  if (name.endsWith('.py')) return 'python'
  return undefined
}

/** 每个语言在模块里的搜索起点。Java/Kotlin 是标准布局；Go/Python 退到模块根。 */
const SEARCH_DIRS: readonly string[] = ['src/main/java', 'src/main/kotlin', 'src/main/scala', 'cmd', 'src']

/**
 * 扫一个模块的源码，找入口点。
 *
 * Go 与 Python 比较特殊：它们没有 `src/main/java` 这种约定，所以退到模块根
 * （深度限制在 4 层以内）。Java/Kotlin 只认标准布局 —— 一个 Java 模块把主类
 * 放在 `src/main/java` 之外是不合法的 Maven 布局。
 * @param fs - 文件系统。
 * @param root - 工作区根。
 * @param moduleDir - 模块目录（相对根；根模块传空串）。
 * @param options - 上限与取消信号。
 * @returns 扫描结果。
 */
export async function scanModuleSources<T>(
  fs: FsLike<T>,
  root: string,
  moduleDir: string,
  options: { readonly maxFiles: number; readonly maxFileBytes: number; readonly signal?: AbortSignal },
): Promise<SourceScan> {
  const join = (part: string): string => (moduleDir === '' ? part : `${moduleDir}/${part}`)

  const found: EntryPoint[] = []
  const annotations = new Set<string>()
  let filesRead = 0
  let dirsVisited = 0
  const skippedDirs = new Set<string>()
  let truncated: string | undefined

  /** 扫一个目录，把命中的入口点收进 `found`。 */
  const scanDir = async (relDir: string, maxDepth: number): Promise<void> => {
    const result = await collectFiles(fs, root, relDir, {
      maxDepth,
      maxFiles: options.maxFiles,
      maxFileBytes: options.maxFileBytes,
      skipDirs: DEFAULT_SKIP_DIRS,
      match: (name) => languageOf(name) !== undefined,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    filesRead += result.filesRead
    dirsVisited += result.dirsVisited
    for (const name of result.skippedDirs) skippedDirs.add(name)
    truncated ??= result.truncated
    for (const [path, text] of result.files) {
      const language = languageOf(path)
      if (language === undefined) continue
      for (const annotation of INTERESTING_ANNOTATIONS) {
        if (text.includes(annotation)) annotations.add(annotation)
      }
      const hit =
        language === 'java'
          ? JAVA_MAIN.test(text)
          : language === 'kotlin'
            ? KOTLIN_MAIN.test(text)
            : language === 'go'
              ? GO_PACKAGE_MAIN.test(text) && GO_FUNC_MAIN.test(text)
              : PYTHON_MAIN.test(text)
      if (!hit) continue
      if (found.some((entry) => entry.file === path)) continue

      const basename = path.slice(path.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '')
      let name: string
      if (language === 'java') {
        const pkg = javaPackage(text)
        name = pkg === undefined ? basename : `${pkg}.${basename}`
      } else if (language === 'kotlin') {
        name = /^\s*(?:package|import|@|\/\/|\/\*)/m.test(text) && !/^\s*(?:public\s+)?class\s/m.test(text)
          ? `${basename}Kt`
          : basename
      } else {
        // Go 的 main 在包目录上；Python 直接给文件路径
        name = language === 'go' ? path.slice(0, path.lastIndexOf('/')) : path
      }
      found.push({ language, name, file: path })
    }
  }

  for (const dir of SEARCH_DIRS) {
    // Java/Kotlin 的标准布局深度大一些（com/company/foo/...），其余浅一点
    const maxDepth = dir === 'src' || dir === 'cmd' ? 4 : 12
    await scanDir(join(dir), maxDepth)
    if (found.length > 0 && (dir === 'src/main/java' || dir === 'src/main/kotlin')) {
      // 标准布局里已经找到就不用再翻别的目录了
      break
    }
  }

  // 一个模块有多个 main 时，优先选"看起来像应用入口"的那个：
  // 类名里带 Application / Bootstrap / Server 的排在前面。
  const ranked = [...found].sort((a, b) => rank(b) - rank(a))
  const best = ranked[0]
  return {
    ...(best === undefined ? {} : { entryPoint: best }),
    entryPointCount: found.length,
    annotations: [...annotations],
    filesRead,
    dirsVisited,
    skippedDirs: [...skippedDirs],
    ...(truncated === undefined ? {} : { truncated }),
  }
}

/** 入口点"像不像应用主类"的打分，只用于多个候选时的排序。 */
function rank(entry: EntryPoint): number {
  let score = 0
  if (/Application$/.test(entry.name)) score += 4
  if (/Bootstrap$/.test(entry.name)) score += 3
  if (/Server$/.test(entry.name)) score += 2
  if (/Main$/.test(entry.name)) score += 1
  // 路径越浅越像入口（`com/a/App.java` 优于 `com/a/b/c/d/Tool.java`）
  score -= entry.file.split('/').length * 0.1
  return score
}

/**
 * 端口提示 —— 从 `application.yml` 里读 `server.port`。
 *
 * **这只是"提示"，不是事实。** 真相靠阶段 4 的 PID→socket 反查：
 * `${USER_PORT:8081}` 到底是不是 8081，取决于启动时环境里有没有 `USER_PORT`，
 * 静态读文件永远回答不了。所以这里给的是"大概率是多少 + 凭什么这么猜"。
 */

/**
 * 解析一个 `server.port` 的值。
 *
 * 认得的形态（都有测试）：
 * - `8081` → `literal`
 * - `0` → `random`（让内核分配）
 * - `${USER_PORT:8081}` → `placeholder`，默认 8081，且标注可被 `USER_PORT` 覆盖
 * - `${USER_PORT:}` → `placeholder`，没有默认值，所以 `port` 为 undefined
 * - `${random.int}` / `${random.uuid}` → `random`
 * - 其它 → `unknown`（**不猜**，把原文交给用户看）
 * @param raw - 配置里那一行的原始值。
 * @param source - 来源文件（相对 workspace），写进结果里。
 * @returns 端口提示。
 */
export function parsePortValue(raw: string, source?: string): PortHint {
  const trimmed = raw.trim()
  const withSource = source === undefined ? {} : { source }

  if (trimmed === '') return { raw: trimmed, kind: 'unknown', ...withSource }

  // 纯数字
  if (/^\d+$/.test(trimmed)) {
    const port = Number.parseInt(trimmed, 10)
    if (port === 0) return { raw: trimmed, kind: 'random', ...withSource }
    if (port > 65535) return { raw: trimmed, kind: 'unknown', ...withSource }
    return { raw: trimmed, kind: 'literal', port, ...withSource }
  }

  // Spring 的占位符 ${...}
  const placeholder = /^\$\{([^}]*)\}$/.exec(trimmed)
  if (placeholder !== null) {
    const body = placeholder[1] ?? ''
    const colon = body.indexOf(':')
    const name = colon === -1 ? body : body.slice(0, colon)
    const fallback = colon === -1 ? undefined : body.slice(colon + 1)

    // ${random.int} / ${random.uuid} —— Spring 内置的随机值，端口不可预测
    if (name.startsWith('random.')) return { raw: trimmed, kind: 'random', envVar: name, ...withSource }

    if (fallback !== undefined && /^\d+$/.test(fallback.trim())) {
      const port = Number.parseInt(fallback.trim(), 10)
      if (port === 0) return { raw: trimmed, kind: 'random', envVar: name, ...withSource }
      if (port > 65535) return { raw: trimmed, kind: 'unknown', envVar: name, ...withSource }
      return { raw: trimmed, kind: 'placeholder', port, envVar: name, ...withSource }
    }

    // 有占位符但没有可用的默认值：仍然算 placeholder，只是不知道会落到哪个端口
    return { raw: trimmed, kind: 'placeholder', ...(name === '' ? {} : { envVar: name }), ...withSource }
  }

  return { raw: trimmed, kind: 'unknown', ...withSource }
}

/**
 * 读 `server.port` 的候选文件，按优先级排列。
 *
 * **为什么是这个顺序**：Spring Boot 里 `application.yml` 覆盖 `application.yaml`，
 * 两者都覆盖 `application.properties`；`bootstrap.*` 属于 Spring Cloud 的引导阶段，
 * 端口一般不写在那儿，所以排最后。
 *
 * ⚠️ **不读 `application-{profile}.yml`**：我们不知道启动时激活了哪个 profile，
 * 猜一个反而会给出错误的端口。宁可显示"未知"，也不给一个像模像样的错数。
 */
const PORT_FILES: readonly string[] = [
  'src/main/resources/application.yml',
  'src/main/resources/application.yaml',
  'src/main/resources/application.properties',
  'src/main/resources/bootstrap.yml',
  'src/main/resources/bootstrap.yaml',
  'src/main/resources/bootstrap.properties',
]

/** `.properties` 里的 `server.port=8081`。 */
function readPropertiesPort(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('!')) continue
    const eq = trimmed.indexOf('=')
    const colon = trimmed.indexOf(':')
    const sep = eq === -1 ? colon : colon === -1 ? eq : Math.min(eq, colon)
    if (sep === -1) continue
    if (trimmed.slice(0, sep).trim() !== 'server.port') continue
    return trimmed.slice(sep + 1).trim()
  }
  return undefined
}

/**
 * 读一个 Java 模块的端口提示。
 * @param fs - 文件系统。
 * @param root - 工作区根。
 * @param moduleDir - 模块目录（相对根；根模块传空串）。
 * @param signal - 取消信号。
 * @returns 端口提示；所有候选文件里都没有 `server.port` 时 undefined。
 */
export async function readPortHint<T>(
  fs: FsLike<T>,
  root: string,
  moduleDir: string,
  signal?: AbortSignal,
): Promise<PortHint | undefined> {
  for (const relative of PORT_FILES) {
    const path = moduleDir === '' ? relative : `${moduleDir}/${relative}`
    const text = await readFileIfPresent(fs, root, path, signal)
    if (text === undefined) continue
    if (relative.endsWith('.properties')) {
      const raw = readPropertiesPort(text)
      if (raw === undefined) continue
      return parsePortValue(raw, path)
    }
    const entry = yamlValue(parseYamlLite(text), ['server', 'port'])
    if (entry?.value === undefined) continue
    return parsePortValue(entry.value, path)
  }
  return undefined
}

/**
 * 读 Node 项目的端口提示：`.env` 系列里的 `PORT=`。
 *
 * 只看 `.env` / `.env.local` / `.env.development`，**不执行任何脚本** ——
 * 扫描阶段跑用户代码是绝对不行的。
 * @param fs - 文件系统。
 * @param root - 工作区根。
 * @param moduleDir - 模块目录（相对根）。
 * @param signal - 取消信号。
 * @returns 端口提示；没写 `PORT` 时 undefined。
 */
export async function readDotEnvPort<T>(
  fs: FsLike<T>,
  root: string,
  moduleDir: string,
  signal?: AbortSignal,
): Promise<PortHint | undefined> {
  for (const name of ['.env', '.env.local', '.env.development']) {
    const path = moduleDir === '' ? name : `${moduleDir}/${name}`
    const text = await readFileIfPresent(fs, root, path, signal)
    if (text === undefined) continue
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed === '' || trimmed.startsWith('#')) continue
      const match = /^(?:export\s+)?PORT\s*=\s*(.*)$/.exec(trimmed)
      if (match === null) continue
      return parsePortValue((match[1] ?? '').replace(/^["']|["']$/g, ''), path)
    }
  }
  return undefined
}
