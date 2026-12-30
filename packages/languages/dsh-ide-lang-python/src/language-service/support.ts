/**
 * 本包本地化的只读定位 / 源码根 helper（W7）。
 *
 * 这些纯函数原先来自 shared 的 v1 helper 模块（`language-service-locate` /
 * `language-service`）。v2 下语言包不再依赖 shared 的 v1 模块，但 pyright 的
 * 全局安装根枚举与可信源码根收集逻辑保持不变，因此把所需实现原样本地化：
 *
 * - `homeDir` / `globalLanguageServersRoots` / `serverBinaryNamesOf` /
 *   `globalServerCandidatesOf`：全局安装根与版本目录候选；
 * - `createSourceRootCollector` / `serverPackageRootOf`：可信源码根收集。
 *
 * 纯函数、不读盘（目录枚举经注入的 `readDir`），与 v1 行为逐字一致。
 */
import { join } from 'node:path'
import { ideHomeDirOf } from '@zhangzhian/dsh-ide-shared/ide-home'
import type { LanguageServiceSourceRoot } from '../contracts.js'

// ─────────────────────────── 全局安装根 / home ───────────────────────────

/** 列一个目录的子项名（注入）。 */
export type LanguageServiceReadDir = (path: string) => Promise<readonly string[]>

/** 用户主目录（`HOME` → `USERPROFILE` → 当前目录）。 */
export function homeDir(): string {
  return process.env.HOME ?? process.env.USERPROFILE ?? '.'
}

/** 主目录归一：trim + 去尾部分隔符（Windows 的 `\` 也算）。 */
function normalizedHomeOf(home: string): string {
  return home.trim().replace(/[/\\]+$/u, '')
}

/** 全局语言服务根（新根在前，旧根在后）。 */
export function globalLanguageServersRoots(home: string): readonly string[] {
  const userHome = normalizedHomeOf(home)
  if (userHome === '') return []
  const ideHome = ideHomeDirOf(userHome)
  return [join(ideHome, 'language-servers'), join(ideHome, 'language-services')]
}

/** 某平台上的可执行文件名候选（`win32` 还要试 `.cmd` / `.exe` 包装器）。 */
export function serverBinaryNamesOf(binName: string, platform: string): readonly string[] {
  if (platform !== 'win32') return [binName]
  return [`${binName}.cmd`, `${binName}.exe`, binName]
}

/** 一条全局根下的候选。 */
export interface GlobalServerCandidate {
  readonly command: string
  readonly source: 'global'
}

/** `globalServerCandidatesOf` 的输入。 */
export interface GlobalServerCandidatesOptions {
  readonly home: string
  readonly serviceId: string
  readonly binNames: readonly string[]
  readonly platform: string
  readonly readDir: LanguageServiceReadDir
}

/**
 * 全局安装根下的服务候选，顺序：
 *
 * 1. 新布局 `<根>/<serviceId>/<version>/node_modules/.bin/<bin>`，版本目录从新到旧；
 * 2. 旧布局（只读兼容）`<根>/node_modules/.bin/<bin>` 与
 *    `<home>/.dsh/dshIDE/language-services/node_modules/.bin/<bin>`。
 */
export async function globalServerCandidatesOf(
  options: GlobalServerCandidatesOptions,
): Promise<readonly GlobalServerCandidate[]> {
  const roots = globalLanguageServersRoots(options.home)
  const binaries = options.binNames.flatMap((binName) => serverBinaryNamesOf(binName, options.platform))
  const out: GlobalServerCandidate[] = []
  for (const [index, root] of roots.entries()) {
    if (index === 0) {
      for (const version of await versionsOf(`${root}/${options.serviceId}`, options.readDir)) {
        for (const binary of binaries) {
          out.push({ command: `${root}/${options.serviceId}/${version}/node_modules/.bin/${binary}`, source: 'global' })
        }
      }
    }
    for (const binary of binaries) {
      out.push({ command: `${root}/node_modules/.bin/${binary}`, source: 'global' })
    }
  }
  return out
}

/** 列出服务目录下的版本目录（从新到旧）。 */
async function versionsOf(serviceRoot: string, readDir: LanguageServiceReadDir): Promise<readonly string[]> {
  let entries: readonly string[]
  try {
    entries = await readDir(serviceRoot)
  } catch {
    return []
  }
  return [...entries].sort(compareVersionsDescending)
}

/** 版本目录名降序比较（数字段按数值）。 */
function compareVersionsDescending(left: string, right: string): number {
  const leftParts = left.split(/(\d+)/u)
  const rightParts = right.split(/(\d+)/u)
  const length = Math.max(leftParts.length, rightParts.length)
  for (let index = 0; index < length; index += 1) {
    const leftPart = leftParts[index] ?? ''
    const rightPart = rightParts[index] ?? ''
    if (leftPart === rightPart) continue
    const leftNumber = /^\d+$/u.test(leftPart) ? Number(leftPart) : undefined
    const rightNumber = /^\d+$/u.test(rightPart) ? Number(rightPart) : undefined
    if (leftNumber !== undefined && rightNumber !== undefined) return rightNumber - leftNumber
    return leftPart < rightPart ? 1 : -1
  }
  return 0
}

// ─────────────────────────── 可信源码根收集 ───────────────────────────

/** 可信源码根收集器（去重 + 归一）。 */
export function createSourceRootCollector(): {
  add(path: string, kind: LanguageServiceSourceRoot['kind'], label?: string): void
  roots(): readonly LanguageServiceSourceRoot[]
} {
  const out: LanguageServiceSourceRoot[] = []
  const seen = new Set<string>()
  return {
    add(path: string, kind: LanguageServiceSourceRoot['kind'], label?: string): void {
      const trimmed = path.replaceAll('\\', '/').replace(/\/+$/u, '')
      if (trimmed === '' || seen.has(trimmed)) return
      seen.add(trimmed)
      out.push({ path: trimmed, kind, ...(label === undefined ? {} : { label }) })
    },
    roots(): readonly LanguageServiceSourceRoot[] {
      return out
    },
  }
}

/** 从候选包目录里挑出第一个真实存在的包根（含 `package.json`）。 */
export async function serverPackageRootOf(
  candidates: readonly string[],
  exists: (path: string) => Promise<boolean>,
): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (await exists(`${candidate}/package.json`)) return candidate
  }
  return undefined
}
