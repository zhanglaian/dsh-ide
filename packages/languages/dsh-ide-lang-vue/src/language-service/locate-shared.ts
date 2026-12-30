/**
 * 全局语言服务安装根 / 运行环境根的定位 helper（W7 起包内本地实现）。
 *
 * 形状与语义对齐原 原 shared 的 language-service-locate 模块：
 * - 新布局 `<home>/.dsh/dshIDE/language-servers/<serviceId>/<version>/node_modules/.bin/<bin>`；
 * - 旧布局 `<home>/.dsh/dshIDE/language-services/node_modules/.bin/<bin>`（只读兼容）；
 * - 运行环境 `<home>/.dsh/dshIDE/runtimes`。
 *
 * 纯函数边界：只读 `process.env` 的 `homeDir()`，目录枚举经 `readDir` 端口注入。
 */

import { join } from 'node:path'
import { ideHomeDirOf } from '@zhangzhian/dsh-ide-shared/ide-home'

/** 列目录端口。 */
export type LanguageServiceReadDir = (path: string) => Promise<readonly string[]>

/** 用户主目录（`HOME` → `USERPROFILE` → 当前目录）。 */
export function homeDir(): string {
  return process.env.HOME ?? process.env.USERPROFILE ?? '.'
}

/** 主目录归一：trim + 去尾部分隔符。 */
function normalizedHomeOf(home: string): string {
  return home.trim().replace(/[/\\]+$/u, '')
}

/**
 * 新的全局安装根。
 *
 * @param home - 用户主目录。
 * @returns 绝对路径；主目录为空时为空串。
 */
export function globalLanguageServersRoot(home: string): string {
  const userHome = normalizedHomeOf(home)
  return userHome === '' ? '' : join(ideHomeDirOf(userHome), 'language-servers')
}

/**
 * 全局语言服务根（新根在前，旧根在后）。
 *
 * @param home - 用户主目录。
 * @returns 根的绝对路径（主目录为空时为空数组）。
 */
export function globalLanguageServersRoots(home: string): readonly string[] {
  const userHome = normalizedHomeOf(home)
  if (userHome === '') return []
  const ideHome = ideHomeDirOf(userHome)
  return [join(ideHome, 'language-servers'), join(ideHome, 'language-services')]
}

/**
 * 托管运行环境根。
 *
 * @param home - 用户主目录。
 * @returns 绝对路径；主目录为空时为空串。
 */
export function globalRuntimesRoot(home: string): string {
  const userHome = normalizedHomeOf(home)
  return userHome === '' ? '' : join(ideHomeDirOf(userHome), 'runtimes')
}

/**
 * 某平台上的可执行文件名候选。
 *
 * @param binName - 包声明的 bin 名。
 * @param platform - 宿主平台。
 * @returns 文件名（POSIX 只有裸名）。
 */
export function serverBinaryNamesOf(binName: string, platform: string): readonly string[] {
  if (platform !== 'win32') return [binName]
  return [`${binName}.cmd`, `${binName}.exe`, binName]
}

/** 一条全局根下的候选。 */
export interface GlobalServerCandidate {
  readonly command: string
  readonly source: 'global'
}

/** 候选枚举输入。 */
export interface GlobalServerCandidatesOptions {
  readonly home: string
  readonly serviceId: string
  readonly binNames: readonly string[]
  readonly platform: string
  readonly readDir: LanguageServiceReadDir
}

/**
 * 全局安装根下的服务候选（新布局版本目录从新到旧 + 旧布局）。
 *
 * @param options - 主目录 / 服务 id / bin 名 / 平台 / 列目录端口。
 * @returns 候选。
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
