/**
 * **依赖两段式加载的宿主侧纯逻辑**（devtools-ux-pass 票 03）。
 *
 * 这一层回答三个问题，全部是「输入 → 输出」，不读盘、不 spawn：
 *
 * 1. **父链是谁**：Maven 的子模块会继承父 pom 的 `<dependencies>` 与
 *    `<dependencyManagement>`，而仓库里只有目录结构 + `<parent>` 声明。
 *    先按 `<relativePath>`（Maven 默认 `../pom.xml`）找；找不到（父 pom 不在
 *    reactor 里 / 显式禁用了相对路径）再按 `g:a:v` 在已读的 pom 表里对一次。
 *    **外部父 pom（spring-boot-starter-parent 那种）读不到就老实截断** ——
 *    远端仓库里的 pom 不归本地解析管，等 `dependency:tree` 给最终答案。
 * 2. **直接依赖是什么**：父链上所有 `<dependencies>` 的并集，子覆盖父
 *    （`g:a:type:classifier` 为键），版本/scope 从父链的
 *    `<dependencyManagement>` 补（本地尽力而为）。
 * 3. **缓存键**：父链每份 pom 的**内容**指纹（不是 mtime —— `git checkout` 会
 *    刷新 mtime 但内容没变；内容改了 mtime 没变则必须失效）。
 *
 * 为什么单独一个文件：`service.ts` 只负责 IO（读 pom、跑 mvn、落盘），这里可以
 * 被 `test/maven.test.mjs` 直接单测（父链解析 / 继承覆盖 / 指纹稳定性）。
 */
import { createHash } from 'node:crypto'
import type { MavenDirectDependency } from '../../contract.js'
import type { MavenDependencyRef, PomModel } from './model.js'

/** 一份已经读进内存的 pom：目录（工作区相对、`/` 分隔）+ 原文 + 解析结果。 */
export interface PomSource {
  readonly dir: string
  readonly text: string
  readonly pom: PomModel
}

/** `<parent>` 声明里本模块用得到的字段。 */
export interface PomParentRef {
  readonly groupId?: string
  readonly artifactId?: string
  readonly version?: string
  readonly relativePath?: string
}

/**
 * 工作区相对目录的 canonical 形式（`/` 分隔、去掉 `.`、折叠 `..`；越界返回 undefined）。
 *
 * host 的模块目录、`<relativePath>` 的写法都可能带 `./` / 反斜杠 / `..`，父链比对
 * 必须在同一形式上做。
 * @param dir - 原始目录。
 * @returns canonical 目录；越出工作区根时 `undefined`。
 */
export function canonicalModuleDir(dir: string): string | undefined {
  const segments: string[] = []
  for (const segment of dir.split(/[\\/]+/u)) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (segments.length === 0) return undefined
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return segments.join('/')
}

/**
 * `<relativePath>` → 父 pom 所在目录（**纯函数**）。
 *
 * Maven 的 `<relativePath>` 既可以写 pom 文件（`../pom.xml`、`../parent/pom.xml`），
 * 也可以写目录（`..`）；空串 = 显式禁用相对路径（调用方跳过这一步）。
 * @param moduleDir - 当前模块目录。
 * @param relativePath - `<parent><relativePath>` 原值。
 * @returns 父 pom 目录；越界 / 非法时 `undefined`。
 */
export function resolveRelativePomDir(moduleDir: string, relativePath: string): string | undefined {
  const parts = relativePath.split(/[\\/]+/u).filter((part) => part !== '' && part !== '.')
  // 写成 pom 文件时去掉文件名（`../pom.xml` → `..`）；只认最后一段的 .xml。
  const last = parts.at(-1)
  if (last !== undefined && /\.xml$/iu.test(last)) parts.pop()
  return canonicalModuleDir([moduleDir, ...parts].filter((part) => part !== '').join('/'))
}

/**
 * 一个模块的父 pom 目录（`relativePath` 优先，`g:a:v` 兜底）。
 * @param input - 当前目录、`<parent>` 声明、工作区 pom 表。
 * @returns 父目录；找不到（外部父 pom / 坐标对不上）时 `undefined`。
 */
export function parentDirOf(input: {
  readonly moduleDir: string
  readonly parent: PomParentRef | undefined
  readonly poms: ReadonlyMap<string, PomSource>
}): string | undefined {
  const { moduleDir, parent, poms } = input
  if (parent === undefined) return undefined

  // ① `<relativePath>`：undefined = Maven 默认 `../pom.xml`；空串 = 显式禁用。
  if (parent.relativePath !== '') {
    const candidate = resolveRelativePomDir(moduleDir, parent.relativePath ?? '../pom.xml')
    if (candidate !== undefined && candidate !== moduleDir && poms.has(candidate)) return candidate
  }

  // ② 坐标兜底：reactor 内的 pom 通常相对路径就能找到；这条给「父 pom 不在
  //    预期相对位置」的仓库（例如根 pom 在子目录里、模块清单是手写的）。
  const artifactId = parent.artifactId
  if (artifactId === undefined) return undefined
  for (const [dir, source] of poms) {
    if (dir === moduleDir) continue
    if (source.pom.artifactId !== artifactId) continue
    // groupId / version 只有两边都写了才比较：子 pom 常从父 pom 继承，自己没写。
    if (parent.groupId !== undefined && source.pom.groupId !== undefined && source.pom.groupId !== parent.groupId) {
      continue
    }
    if (parent.version !== undefined && source.pom.version !== undefined && source.pom.version !== parent.version) {
      continue
    }
    return dir
  }
  return undefined
}

/**
 * 一个模块的父链（**纯函数**：模块自己在前，最近的父 pom 其次）。
 *
 * 成环（坏 pom）与外部父 pom 都安全截断：父链最多走到工作区里能读到的那一层，
 * 不会死循环、不会猜远端仓库。
 * @param moduleDir - 模块目录（工作区相对）。
 * @param poms - 工作区已读的 pom 表（键为 canonical 目录）。
 * @returns 父链；模块自己的 pom 不存在时返回空数组。
 */
export function parentChainOf(moduleDir: string, poms: ReadonlyMap<string, PomSource>): PomSource[] {
  const chain: PomSource[] = []
  const visited = new Set<string>()
  const first = poms.get(moduleDir)
  if (first === undefined) return chain
  let cursor: PomSource | undefined = first
  while (cursor !== undefined && !visited.has(cursor.dir)) {
    visited.add(cursor.dir)
    chain.push(cursor)
    const parentDir = parentDirOf({ moduleDir: cursor.dir, parent: cursor.pom.parent, poms })
    cursor = parentDir === undefined ? undefined : poms.get(parentDir)
  }
  return chain
}

/** 依赖的合并键（Maven 的「同一条依赖」= `groupId:artifactId:type:classifier`）。 */
function dependencyKeyOf(dependency: MavenDependencyRef): string {
  return `${dependency.groupId}:${dependency.artifactId}:${dependency.type ?? 'jar'}:${dependency.classifier ?? ''}`
}

/**
 * 父链 → 直接依赖（**纯函数**）。
 *
 * 规则与 Maven 继承一致：
 * 1. 子 pom 的 `<dependencies>` 覆盖父 pom 的同键声明；子模块自己的依赖排在前面，
 *    父 pom 引入的（未被子覆盖的）标 `inherited: true` 排在后面；
 * 2. 版本 / scope 缺省时用父链 `<dependencyManagement>` 补（最近的声明优先）；
 * 3. 顺序稳定：子 pom 内按声明顺序，然后按父链由近到远。
 * @param chain - `parentChainOf` 的结果（模块自己在前）。
 * @returns 直接依赖（父链为空时为空数组）。
 */
export function directDependenciesOf(chain: readonly PomSource[]): MavenDirectDependency[] {
  const own = chain[0]
  if (own === undefined) return []

  /** `g:a:type:classifier` → 管理版本/scope（近的父链覆盖远的）。 */
  const managed = new Map<string, MavenDependencyRef>()
  for (const source of chain) {
    for (const dependency of source.pom.dependencyManagement) {
      const key = dependencyKeyOf(dependency)
      if (!managed.has(key)) managed.set(key, dependency)
    }
  }

  const out = new Map<string, MavenDirectDependency>()
  for (const source of chain) {
    const inherited = source.dir !== own.dir
    for (const dependency of source.pom.dependencies) {
      const key = dependencyKeyOf(dependency)
      if (out.has(key)) continue
      const management = managed.get(key)
      const version = dependency.version ?? management?.version
      const scope = dependency.scope ?? management?.scope
      out.set(key, {
        groupId: dependency.groupId,
        artifactId: dependency.artifactId,
        ...(version === undefined ? {} : { version }),
        ...(dependency.type === undefined ? {} : { type: dependency.type }),
        ...(scope === undefined ? {} : { scope }),
        ...(dependency.classifier === undefined ? {} : { classifier: dependency.classifier }),
        ...(dependency.optional === true ? { optional: true } : {}),
        ...(inherited ? { inherited: true } : {}),
      })
    }
  }
  return [...out.values()]
}

/**
 * 工作区全部 pom 的**内容**指纹（**纯函数**，缓存键的一部分）。
 *
 * 为什么不是「只哈希模块自己的 pom」：`dependency:tree` 的答案不只取决于这个模块 ——
 * 父链的 `<dependencyManagement>`、以及 reactor 里兄弟模块的版本都会改变解析结果。
 * 与 `classpath-cache.ts` 同一口径：**整个工作区的 pom 内容都算进指纹**，任何
 * 一份 pom 变了就让所有模块的依赖缓存失效（宁可多跑一次，也不给过期答案）。
 *
 * 用**内容**而不是 mtime：`git checkout` 刷新 mtime 但内容没变（白丢缓存），
 * 而"内容改了但 mtime 没变"（某些工具写文件）必须失效 —— 后者是正确性问题。
 * 目录也进指纹：同样的内容挪到另一个模块目录是不同的解析上下文。
 * @param poms - 工作区已读的 pom 表（键为 canonical 目录）。
 * @returns sha1 十六进制串（空表也稳定）。
 */
export function workspacePomFingerprint(poms: ReadonlyMap<string, Pick<PomSource, 'dir' | 'text'>>): string {
  const payload = [...poms.values()]
    .map((source) => ({ dir: source.dir, text: source.text }))
    .sort((left, right) => left.dir.localeCompare(right.dir))
    .map((source) => `${source.dir}\u0000${source.text}`)
    .join('\u0001')
  return createHash('sha1').update(payload).digest('hex')
}
