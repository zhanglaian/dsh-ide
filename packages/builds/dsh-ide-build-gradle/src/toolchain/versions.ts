/**
 * **Gradle 版本线**（票 01）：允许安装的 8.x、默认版本、安装目录与可执行文件的拼法。
 *
 * 只装 8.x：Gradle 9 删掉了 Spring Boot 3.1/3.2 构建仍在用的 API，工具窗
 * （init script / 模型任务）优先保证"现有工程能跑"，升级留到单独一票。
 * 版本号是常量，URL 由版本号拼出来（不写死发行包地址）。
 */

/** 允许安装的 Gradle 版本线。 */
export const GRADLE_VERSION_LINE = '8'

/** 默认安装版本（版本线内一个确定存在的发行版）。 */
export const DEFAULT_GRADLE_VERSION = '8.9'

/** 全局工具链目录里 Gradle 的子目录名。 */
export const GRADLE_TOOLCHAIN_DIR = 'gradle'

/**
 * 版本号是不是 8.x 的合法发行版。
 * @param version - 版本号（`8.9` / `8.14.3`）。
 * @returns 合法时 true。
 */
export function isSupportedGradleVersion(version: string): boolean {
  return new RegExp(`^${GRADLE_VERSION_LINE}(?:\\.\\d+){1,2}$`, 'u').test(version.trim())
}

/**
 * 版本不可用时的人话原因（前端可照抄的下一步）。
 * @param version - 用户请求的版本。
 * @returns 可读原因；合法时 undefined。
 */
export function unsupportedGradleVersionReason(version: string): string | undefined {
  if (isSupportedGradleVersion(version)) return undefined
  const trimmed = version.trim()
  if (/^9(?:\.|$)/u.test(trimmed)) {
    return `Gradle ${trimmed} is not supported: this product installs the 8.x line only (Gradle 9 removes APIs that Spring Boot 3.x builds still use)`
  }
  return `"${trimmed}" is not a Gradle ${GRADLE_VERSION_LINE}.x version`
}

/**
 * 从 `gradle --version` 输出里解析版本号（`Gradle 8.9`）。
 * @param text - stdout + stderr。
 * @returns 版本号；解析不出时 undefined。
 */
export function parseGradleVersion(text: string): string | undefined {
  const match = /Gradle\s+(\d+(?:\.\d+)*)/u.exec(text)
  return match?.[1]
}

/**
 * 版本号比较（降序用；只认数字段）。
 * @param left - 版本。
 * @param right - 版本。
 * @returns 负数 / 0 / 正数。
 */
export function compareGradleVersions(left: string, right: string): number {
  const parts = (value: string): number[] => value.split(/[.-]/u).map((part) => Number(part) || 0)
  const a = parts(left)
  const b = parts(right)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/** 去尾分隔符。 */
function trimTrailingSeparators(value: string): string {
  return value.replace(/[/\\]+$/u, '')
}

/** 平台分隔符。 */
function separator(platform: string): string {
  return platform === 'win32' ? '\\' : '/'
}

/**
 * 一套 Gradle 安装的根目录（`<toolchainRoot>/gradle/<version>`）。
 * @param toolchainRoot - 全局工具链目录。
 * @param version - 版本号。
 * @returns Gradle home。
 */
export function gradleHomeOf(toolchainRoot: string, version: string): string {
  return `${trimTrailingSeparators(toolchainRoot)}/${GRADLE_TOOLCHAIN_DIR}/${version}`
}

/**
 * Gradle home → `gradle` 可执行文件。
 * @param home - Gradle home。
 * @param platform - 平台。
 * @returns 可执行文件绝对路径。
 */
export function gradleExecutableOfHome(home: string, platform: string): string {
  const sep = separator(platform)
  const normalized = platform === 'win32' ? home.replaceAll('/', '\\') : home.replaceAll('\\', '/')
  return `${trimTrailingSeparators(normalized)}${sep}bin${sep}${platform === 'win32' ? 'gradle.bat' : 'gradle'}`
}
