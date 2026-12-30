/**
 * **`dependency:tree` 结果的磁盘缓存**（devtools-ux-pass 票 03）。
 *
 * 一次 `mvn dependency:tree` 要起一个完整 Maven JVM（几秒到几十秒）。同一个工作区、
 * 同一个模块、同一组 pom（内容和目录都没变）没有理由再跑一遍 —— 展开依赖面板
 * 不该每次都为同一个答案等一次 Maven。
 *
 * 和 `classpath-cache.ts` 同一套两层设计：
 *
 * 1. **纯 key**：`dependencyCacheKey(parts)` / `dependencyCacheFileName(parts)` ——
 *    工作区根 + 模块目录 + pom 内容指纹。可单测「同输入稳定 / 换模块换 key /
 *    pom 变化换 key」。
 * 2. **IO 薄层**：`readDependencyCache` / `writeDependencyCache` +
 *    `dependencyCacheDir()`（测试用 `DSH_DEVTOOLS_DEPENDENCY_CACHE` 指向临时目录，
 *    不污染用户缓存）。
 *
 * **Reload 只清内存不删磁盘**：磁盘缓存是"同一份 pom 内容不必重跑 Maven"的事实，
 * Reload 的语义是"重新读 pom / 重排队"，不是"把机器上所有答案删掉"。
 *
 * 缓存不可写 / 读坏了都只影响速度，不阻塞功能（返回 undefined → 老老实实跑 mvn）。
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { ideCacheDirOf } from '@zhangzhian/dsh-ide-shared/ide-home'
import type { MavenDependencyNode } from '../../contract.js'

/** 缓存格式版本：换结构时改它（旧文件自然失效，不需要迁移）。 */
const CACHE_VERSION = 1

/** 一份依赖树缓存的身份。 */
export interface DependencyCacheKeyParts {
  /** 工作区根（绝对路径）。 */
  readonly root: string
  /** 模块目录（工作区相对；根模块空串）。 */
  readonly module: string
  /** 模块父链 pom 的**内容**指纹（`src/maven/deps.ts` 的 `pomChainFingerprint`）。 */
  readonly fingerprint: string
}

/** 命中/未命中计数（排查"为什么又跑了一次 Maven"、也给测试断言用）。 */
export const dependencyCacheStats = { hits: 0, misses: 0 }

/**
 * 依赖树缓存目录。
 * @returns 绝对目录（可用 `DSH_DEVTOOLS_DEPENDENCY_CACHE` 覆盖）。
 */
export function dependencyCacheDir(): string {
  return (
    process.env.DSH_DEVTOOLS_DEPENDENCY_CACHE ??
    path.join(ideCacheDirOf(os.homedir()), 'dependencies')
  )
}

/**
 * 缓存 key（**纯函数**）。
 * @param parts - 身份字段。
 * @returns sha1 摘要（不含版本号，版本只在文件名里）。
 */
export function dependencyCacheKey(parts: DependencyCacheKeyParts): string {
  const payload = `${parts.root}|${parts.module}|${parts.fingerprint}`
  return createHash('sha1').update(payload).digest('hex')
}

/**
 * 缓存文件名（**纯函数**）。
 * @param parts - 身份字段。
 * @returns 文件名。
 */
export function dependencyCacheFileName(parts: DependencyCacheKeyParts): string {
  return `v${String(CACHE_VERSION)}-${dependencyCacheKey(parts)}.json`
}

/**
 * 一个缓存文件路径（host 侧拼路径的唯一入口）。
 * @param parts - 身份字段。
 * @returns 绝对路径。
 */
export function dependencyCacheFile(parts: DependencyCacheKeyParts): string {
  return path.join(dependencyCacheDir(), dependencyCacheFileName(parts))
}

/**
 * 缓存里的一个节点是否像 `MavenDependencyNode`。
 *
 * 只校验"渲染必需"的字段（深度是数字、坐标是字符串）；残缺条目宁可当未命中，
 * 也不把 undefined 塞进 UI（`node.groupId.split` 之类会在渲染时炸）。
 * @param value - 解析出的 JSON 项。
 * @returns 是合法节点时为 true。
 */
function isDependencyNode(value: unknown): value is MavenDependencyNode {
  if (typeof value !== 'object' || value === null) return false
  const node = value as Partial<MavenDependencyNode>
  return (
    typeof node.depth === 'number' &&
    Number.isFinite(node.depth) &&
    typeof node.groupId === 'string' &&
    typeof node.artifactId === 'string' &&
    typeof node.version === 'string'
  )
}

/**
 * 读缓存。
 * @param file - 缓存文件绝对路径。
 * @returns 节点数组；没有/坏了/版本不对返回 undefined。
 */
export async function readDependencyCache(file: string): Promise<MavenDependencyNode[] | undefined> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const record = parsed as { version?: unknown; nodes?: unknown }
    if (record.version !== CACHE_VERSION) return undefined
    if (!Array.isArray(record.nodes)) return undefined
    if (!record.nodes.every(isDependencyNode)) return undefined
    return record.nodes as MavenDependencyNode[]
  } catch {
    return undefined
  }
}

/**
 * 写缓存（失败不阻塞：缓存是加速项，不是正确性前提）。
 * @param file - 缓存文件绝对路径。
 * @param nodes - 依赖树节点。
 */
export async function writeDependencyCache(
  file: string,
  nodes: readonly MavenDependencyNode[],
): Promise<void> {
  try {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify({ version: CACHE_VERSION, nodes }), 'utf8')
  } catch {
    /* 缓存不可写只影响下次展开的速度 */
  }
}
