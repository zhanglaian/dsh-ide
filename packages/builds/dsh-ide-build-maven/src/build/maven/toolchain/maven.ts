/**
 * **Maven 获取的纯逻辑**（票 06 / ADR-0008）：计划、镜像顺序、SHA-512 校验、
 * 解压参数、自检解析、失败文案。
 *
 * ## 为什么单独一层
 *
 * 下载链路里最容易错的是"决策"不是"IO"：已装要不要重下、官方源和镜像谁先、
 * 校验和从哪取、失败该说网络还是校验。把这些做成纯函数以后，单测不碰网络、
 * 不开子进程，也能把每条路径钉死（真正的 IO 编排在 `install.ts`，边界注入）。
 *
 * ## 版本线
 *
 * 只装 **3.9.x**：Maven 4 还没到"随便升"的程度，3.8 又太老（插件 API 差异）。
 * 版本号是常量，**不写死 URL** —— URL 由版本号拼出来（ADR-0008 的要求）。
 */
import { createHash } from 'node:crypto'
import type { MavenInstallStage } from './contract.js'

/** 允许安装的 Maven 版本线。 */
export const MAVEN_VERSION_LINE = '3.9'

/** 默认安装版本（版本线内一个确定存在的发行版）。 */
export const DEFAULT_MAVEN_VERSION = '3.9.9'

/** 全局工具链目录里 Maven 的子目录名。 */
export const MAVEN_TOOLCHAIN_DIR = 'maven'

/** 一个下载源。 */
export interface MavenMirror {
  /** 稳定 id（`apache-archive` / `maven-central` / `aliyun`）。 */
  readonly id: string
  /** 人读名（失败提示里说"试过哪些源"）。 */
  readonly label: string
  readonly archiveUrl: string
  readonly checksumUrl: string
}

/**
 * 版本号是不是版本线内的合法发行版。
 * @param version - 版本号（`3.9.9`）。
 * @param line - 版本线（缺省 `3.9`）。
 * @returns 合法时 true。
 */
export function isSupportedMavenVersion(version: string, line: string = MAVEN_VERSION_LINE): boolean {
  return new RegExp(`^${line.replaceAll('.', '\\.')}\\.\\d+$`, 'u').test(version.trim())
}

/** 发行包文件名（`apache-maven-3.9.9-bin.tar.gz`）。 */
export function mavenArchiveName(version: string): string {
  return `apache-maven-${version}-bin.tar.gz`
}

/**
 * 拼出镜像列表（**顺序即回退顺序**）。
 *
 * 规则（ADR-0008）：官方 Apache 归档 / Maven Central 在前，区域镜像在后。
 * 用 `archive.apache.org` 而不是 `dlcdn`：dlcdn 只留最近几个版本，钉版本号后
 * 老补丁会 404；归档站对"已发布版本"长期可用。
 * @param version - 版本号（`3.9.9`）。
 * @returns 镜像列表。
 */
export function mavenMirrors(version: string): readonly MavenMirror[] {
  const archive = mavenArchiveName(version)
  const apacheBase = `https://archive.apache.org/dist/maven/${MAVEN_TOOLCHAIN_DIR}-3/${version}/binaries/${archive}`
  const centralBase = `https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/${version}/${archive}`
  const aliyunBase = `https://maven.aliyun.com/repository/public/org/apache/maven/apache-maven/${version}/${archive}`
  return [
    { id: 'apache-archive', label: 'Apache archive', archiveUrl: apacheBase, checksumUrl: `${apacheBase}.sha512` },
    { id: 'maven-central', label: 'Maven Central', archiveUrl: centralBase, checksumUrl: `${centralBase}.sha512` },
    { id: 'aliyun', label: 'Aliyun mirror', archiveUrl: aliyunBase, checksumUrl: `${aliyunBase}.sha512` },
  ]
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
 * 一套 Maven 安装的根目录（`<toolchainRoot>/maven/<version>`）。
 * @param toolchainRoot - 全局工具链目录。
 * @param version - 版本号。
 * @returns Maven home。
 */
export function mavenHomeOf(toolchainRoot: string, version: string): string {
  return `${trimTrailingSeparators(toolchainRoot)}/${MAVEN_TOOLCHAIN_DIR}/${version}`
}

/**
 * Maven home → `mvn` 可执行文件。
 * @param home - Maven home。
 * @param platform - 平台。
 * @returns 可执行文件绝对路径。
 */
export function mavenExecutableOfHome(home: string, platform: string): string {
  const sep = separator(platform)
  const normalized = platform === 'win32' ? home.replaceAll('/', '\\') : home.replaceAll('\\', '/')
  return `${trimTrailingSeparators(normalized)}${sep}bin${sep}${platform === 'win32' ? 'mvn.cmd' : 'mvn'}`
}

/**
 * 一个路径是不是"Maven 可执行文件"（`mvn` / `mvn.cmd` / `mvn.bat` / `mvn.exe`）。
 * @param value - 路径。
 * @returns 是则 true。
 */
export function looksLikeMavenExecutable(value: string): boolean {
  return /[/\\]mvn(?:\.cmd|\.bat|\.exe)?$/iu.test(trimTrailingSeparators(value))
}

/**
 * 解压 Maven 发行包用的 argv。
 *
 * `--strip-components=1` 去掉发行包自带的 `apache-maven-<version>/` 顶层目录，
 * 解出来直接就是 Maven home（否则 `MAVEN_HOME` 会指到上一层）。
 * `-C` 要求目标目录已存在（调用方 mkdir）。
 * @param archive - 下载下来的发行包。
 * @param destination - 解压目标（将变成 Maven home）。
 * @returns argv。
 */
export function mavenExtractArgv(archive: string, destination: string): string[] {
  return ['tar', '-x', '-f', archive, '-C', destination, '--strip-components', '1']
}

/**
 * 解析 `.sha512` 文件内容（Apache 归档与 Maven Central 的两种格式都认）。
 *
 * - Maven Central：整行只有 128 位十六进制；
 * - Apache 归档：`<hash>  <文件名>`（也可能是 `*文件名`）。
 * @param text - 校验文件内容。
 * @returns 小写十六进制 hash；解析不出时 undefined。
 */
export function parseSha512Checksum(text: string): string | undefined {
  const match = /[0-9a-f]{128}/iu.exec(text)
  return match?.[0].toLowerCase()
}

/**
 * 算一段字节的 SHA-512。
 * @param bytes - 字节。
 * @returns 小写十六进制。
 */
export function sha512Of(bytes: Uint8Array): string {
  return createHash('sha512').update(bytes).digest('hex')
}

/**
 * 校验 SHA-512。
 * @param expected - 发布方给的（小写十六进制；空 = 没有可校验的，按失败算）。
 * @param actual - 实际算出来的。
 * @returns 不匹配/缺失时的人话；匹配时 undefined。
 */
export function verifySha512(expected: string, actual: string): string | undefined {
  const want = expected.trim().toLowerCase()
  if (want === '') return 'the download source did not publish a SHA-512 checksum'
  if (want === actual.trim().toLowerCase()) return undefined
  return `sha512 mismatch: expected ${want}, got ${actual.trim().toLowerCase()}`
}

/**
 * 从 `mvn -v` 输出里解析版本号（`Apache Maven 3.9.9 (...)`）。
 * @param text - stdout + stderr。
 * @returns 版本号；解析不出时 undefined。
 */
export function parseMavenVersion(text: string): string | undefined {
  const match = /Apache Maven\s+(\d+(?:\.\d+)*)/u.exec(text)
  return match?.[1]
}

/**
 * 从 `mvn -version` 输出里取版本号（`Apache Maven 3.9.9 (...)`）。
 * @param text - stdout + stderr。
 * @returns 版本号；解析不出时 undefined。
 */
export function mavenVersionFromOutput(text: string): string | undefined {
  return parseMavenVersion(text)
}

/** 计划输入里的一条"已经在本机"的 Maven。 */
export interface InstalledMaven {
  readonly version: string
  readonly home: string
  readonly executable: string
  readonly usable: boolean
}

/** 安装计划的输入。 */
export interface PlanMavenInstallInput {
  readonly toolchainRoot: string
  readonly platform: string
  readonly installed: readonly InstalledMaven[]
  /** 请求的版本（省略 = 默认版本）。 */
  readonly version?: string
  readonly force: boolean
}

/** 安装计划。 */
export type MavenInstallPlan =
  | { readonly kind: 'error'; readonly reason: string; readonly hint: string }
  | {
      /** 已经装好且不需要覆盖 —— 直接返回现有安装，不重新下载。 */
      readonly kind: 'installed'
      readonly home: string
      readonly version: string
      readonly executable: string
      readonly hint: string
    }
  | {
      readonly kind: 'download'
      readonly version: string
      readonly home: string
      readonly executable: string
      readonly archiveName: string
      readonly mirrors: readonly MavenMirror[]
    }

/**
 * 决定这次「下载 Maven」到底做什么（幂等 / 修复 / 覆盖 / 参数错误）。
 *
 * 语义：
 * - 版本不在 3.9.x → 报错（附照抄即可的下一步）；
 * - 请求版本已装且可用，或**没指定版本**时已有任意 3.9.x 可用 → 跳过；
 * - 装了但不可用（半成品/被删了 bin）→ 重下修复；
 * - `force` → 总是重下覆盖。
 * @param input - 版本、工具链目录、已装列表、是否强制。
 * @returns 计划。
 */
export function planMavenInstall(input: PlanMavenInstallInput): MavenInstallPlan {
  const requested = (input.version ?? DEFAULT_MAVEN_VERSION).trim()
  if (!isSupportedMavenVersion(requested)) {
    return {
      kind: 'error',
      reason: `"${requested}" is not a ${MAVEN_VERSION_LINE}.x Maven version`,
      hint: `Use a ${MAVEN_VERSION_LINE}.x release such as ${DEFAULT_MAVEN_VERSION} (for example 3.9.9).`,
    }
  }
  if (!input.force) {
    const exact = input.installed.find((entry) => entry.usable && entry.version === requested)
    if (exact !== undefined) {
      return {
        kind: 'installed',
        home: exact.home,
        version: exact.version,
        executable: exact.executable,
        hint: 'Maven is already installed; the download was skipped (use force to reinstall).',
      }
    }
    // 没指定版本时，任意可用的 3.9.x 都算"已装"——不要为了补丁号再下一遍 9MB。
    if (input.version === undefined) {
      const anyUsable = input.installed.find((entry) => entry.usable && isSupportedMavenVersion(entry.version))
      if (anyUsable !== undefined) {
        return {
          kind: 'installed',
          home: anyUsable.home,
          version: anyUsable.version,
          executable: anyUsable.executable,
          hint: `Maven ${anyUsable.version} is already installed; the download was skipped (use force to reinstall).`,
        }
      }
    }
  }
  const home = mavenHomeOf(input.toolchainRoot, requested)
  return {
    kind: 'download',
    version: requested,
    home,
    executable: mavenExecutableOfHome(home, input.platform),
    archiveName: mavenArchiveName(requested),
    mirrors: mavenMirrors(requested),
  }
}

/** 一条可读的安装失败说明 + 下一步。 */
export interface MavenInstallFailure {
  readonly reason: string
  readonly hint: string
}

/**
 * 把安装各阶段的异常翻译成**一个原因 + 一个下一步**。
 *
 * 和 jdtls 安装器同一套口径（`lsp/install.ts`）：`fetch failed` / `tar exited 2`
 * 对用户等于没有信息，必须告诉他"查网络 / 换镜像 / 装 tar / 换 JDK"。
 * @param stage - 出错的阶段。
 * @param cause - 原始异常或说明文本。
 * @returns 可读原因与下一步。
 */
export function describeMavenFailure(stage: MavenInstallStage, cause: unknown): MavenInstallFailure {
  const detail = cause instanceof Error ? cause.message : String(cause)
  switch (stage) {
    case 'plan':
      return { reason: `Could not plan the Maven download: ${detail}`, hint: 'Pick a 3.9.x Maven version and retry.' }
    case 'http':
      return {
        reason: `Could not download the Maven archive: ${detail}`,
        hint:
          'Check your network/proxy. Official sources (Apache archive, Maven Central) are tried first, then the Aliyun regional mirror; ' +
          'if all of them fail, install Maven manually and pick it in the project configuration.',
      }
    case 'checksum':
      return {
        reason: `SHA-512 verification failed: ${detail}`,
        hint:
          'The downloaded bytes do not match the published .sha512 checksum. Retry the download (the next mirror is tried automatically); ' +
          'if it keeps failing, use your own Maven install instead of the downloaded one.',
      }
    case 'extract':
      return {
        reason: `Could not extract the Maven archive: ${detail}`,
        hint: 'Make sure the system has `tar` (Windows 10+ ships bsdtar), the download is complete, and the toolchain directory is writable.',
      }
    case 'write':
      return {
        reason: `Could not write the Maven toolchain directory: ${detail}`,
        hint: 'Check free disk space and write permission for the devtools toolchain root (DSH_DEVTOOLS_TOOLCHAINS), or install Maven yourself.',
      }
    case 'self-check':
      return {
        reason: `The downloaded Maven failed its self-check (mvn -version): ${detail}`,
        hint:
          'The archive was verified but Maven cannot run with the current JDK. Pick a JDK 17+ candidate in the project configuration ' +
          '(the product never downloads a JDK) and retry; the broken install was removed.',
      }
  }
}

/**
 * 自检失败的可读细节（退出码 + 输出尾巴 + 常见原因）。
 *
 * 真机上自检失败几乎只有两种：解压不完整（`bin/mvn` 起不来）或 JDK 不对
 * （`JAVA_HOME` 指到 JRE / 空 / 版本太老）。把两种都写进一句话，用户不用猜。
 * @param code - `mvn -version` 退出码（spawn 失败时 null）。
 * @param text - stdout + stderr。
 * @returns 人话细节。
 */
export function mavenSelfCheckDetail(code: number | null, text: string): string {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  const tail = lines.slice(-3).join(' | ')
  const hint =
    /JAVA_HOME|java\.lang|UnsupportedClassVersion|no `?java`?/iu.test(text) || code === null
      ? ' (Maven cannot find a usable JDK; pick a JDK 17+ candidate)'
      : ''
  return `exit ${code === null ? '?' : String(code)}${tail === '' ? '' : `: ${tail}`}${hint}`
}
