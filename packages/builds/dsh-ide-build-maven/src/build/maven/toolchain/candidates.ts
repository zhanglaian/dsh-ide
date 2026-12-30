/**
 * **Maven 已下载安装的定位**（票 06 / ADR-0008；票 14 从核心搬到适配器）。
 *
 * 只做一件事：把全局工具链目录下**产品自己下载的** Maven 列出来
 * （`<root>/maven/<version>/`），供安装器做幂等判断。本机扫描（PATH / sdkman /
 * Homebrew / 项目 wrapper）已随 `toolchain-explicit` 删除：解析只剩显式三层，
 * 项目 wrapper 是对 `<root>/mvnw` 的存在性判断，不需要扫盘。核心不再认识
 * Maven 的安装位。
 */
import { isSupportedMavenVersion, mavenExecutableOfHome } from './maven.js'
import type { InstalledMaven } from './maven.js'

/** 已下载目录的探测能力（注入，便于单测）。 */
export interface CandidateProbe {
  exists(absolutePath: string): Promise<boolean>
  listDir(absolutePath: string): Promise<readonly string[]>
}

/** 去尾分隔符。 */
function trimTrailingSeparators(value: string): string {
  return value.replace(/[/\\]+$/u, '')
}

/** 平台是不是 Windows。 */
function isWindows(platform: string): boolean {
  return platform === 'win32'
}

/**
 * 版本号比较（降序用；只认数字段）。
 * @param left - 版本。
 * @param right - 版本。
 * @returns 负数 / 0 / 正数。
 */
export function compareMavenVersions(left: string, right: string): number {
  const parts = (value: string): number[] => value.split(/[.-]/u).map((part) => Number(part) || 0)
  const a = parts(left)
  const b = parts(right)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * 扫全局工具链目录下**产品下载的 Maven**（`<root>/maven/<version>/`）。
 *
 * 只认目录名是合法 `3.9.x` 的（临时目录以 `.` 开头，天然被挡掉）。
 * 版本从目录名读，不跑 `mvn -version` —— 这是解析链上的热路径。
 * @param input - 工具链目录、平台、探测能力。
 * @returns 已装列表（版本降序）。
 */
export async function locateDownloadedMavens(input: {
  readonly toolchainRoot: string
  readonly platform: string
  readonly probe: CandidateProbe
}): Promise<InstalledMaven[]> {
  const mavenRoot = `${trimTrailingSeparators(input.toolchainRoot)}/maven`
  if (!(await input.probe.exists(mavenRoot))) return []
  const versions = (await input.probe.listDir(mavenRoot)).filter((name) => isSupportedMavenVersion(name))
  versions.sort((left, right) => compareMavenVersions(right, left))
  const out: InstalledMaven[] = []
  for (const version of versions) {
    const home = `${mavenRoot}/${version}`
    const executable = mavenExecutableOfHome(home, input.platform)
    out.push({ version, home, executable, usable: await input.probe.exists(executable) })
  }
  return out
}

/** 跑一条命令读版本的执行能力（注入点；绝对路径语义）。 */
export interface MavenVersionExec {
  run(
    argv: readonly string[],
    options: { readonly cwd?: string; readonly timeoutMs?: number },
  ): Promise<{ readonly code: number | null; readonly out: string; readonly err: string }>
}
