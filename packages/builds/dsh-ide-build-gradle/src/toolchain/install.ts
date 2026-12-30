/**
 * **Gradle 下载编排**（票 01）。
 *
 * 一条链路：`计划（幂等 / 修复 / 覆盖） → 按源顺序下载 → SHA-256 校验 →
 * 解压到临时目录 → 用选定 JDK 跑 gradle --version 自检 → 原子换入正式目录`。
 *
 * ## 为什么 IO 全在注入边界后面
 *
 * 单测不允许碰网络（仓库里没有任何网络测试）。`fetchBytes` / `fetchText` /
 * `extract` / `selfCheck` / fs 全部经 `GradleInstallDeps` 注入：测试给假实现就能
 * 钉住"源回退、校验失败、自检失败、取消清理、幂等"，生产适配器在 `spec.ts` 里。
 *
 * ## 为什么先解压到临时目录
 *
 * 半成品目录是真实故障源：下载中断 / 解压报错 / 自检失败都会留下一个"看起来装了
 * 但起不来"的目录，下次打开又会被当成已装。这里解压到
 * `<toolchainRoot>/gradle/.install-<version>-<时间戳>/`，**只有自检通过才 rename
 * 换入** `<toolchainRoot>/gradle/<version>/`；任何失败/取消都在 finally 里删掉
 * 临时目录。rename 在同一文件系统内是原子的。
 */
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import { windowsCommandArgv } from '@zhangzhian/dsh-ide-shared/subprocess'
import type { BuildSubprocess } from '../subprocess.js'
import {
  DEFAULT_GRADLE_VERSION,
  GRADLE_TOOLCHAIN_DIR,
  GRADLE_VERSION_LINE,
  compareGradleVersions,
  gradleExecutableOfHome,
  gradleHomeOf,
  isSupportedGradleVersion,
  parseGradleVersion,
  unsupportedGradleVersionReason,
} from './versions.js'

/** 安装请求参数（客户端可选传）。 */
export interface GradleInstallOptions {
  /** 要装的 8.x 版本（缺省用内置默认版本）。 */
  readonly version?: string
  /** 已装也重新下载覆盖（缺省 = 幂等跳过）。 */
  readonly force?: boolean
}

/** 安装失败的阶段（决定提示里说"网络 / 校验 / 解压 / 自检 / 落盘"哪一类）。 */
export type GradleInstallStage = 'plan' | 'http' | 'checksum' | 'extract' | 'write' | 'self-check'

/** 一次 Gradle 获取的结果（成功 / 跳过 / 取消 / 失败都带可读信息）。 */
export interface GradleInstallResult {
  readonly ok: boolean
  /** 计划结论：已经装好（跳过）/ 这次下载了 / 计划直接失败。 */
  readonly plan: 'installed' | 'download' | 'error'
  /** 装好的 Gradle home（`<toolchainRoot>/gradle/<version>`）。 */
  readonly root?: string
  /** 实际生效的版本（自检输出解析出的优先）。 */
  readonly version?: string
  /** `home/bin/gradle`（Windows：`gradle.bat`）。 */
  readonly executable?: string
  /** 复用了已有安装（幂等：没有重新下载）。 */
  readonly skipped?: boolean
  /** 从哪个源装的（mirror id；排查"哪个源慢"用）。 */
  readonly source?: string
  /** 已下载并校验通过的 SHA-256（成功时）。 */
  readonly sha256?: string
  /** 失败阶段；成功时省略。 */
  readonly stage?: GradleInstallStage
  readonly reason?: string
  readonly hint?: string
  /** 用户取消（取消后不留半成品目录）。 */
  readonly cancelled?: boolean
}

/** 一个下载源。 */
export interface GradleMirror {
  /** 稳定 id（`gradle-services` / `gradle-downloads`）。 */
  readonly id: string
  /** 人读名（失败提示里说"试过哪些源"）。 */
  readonly label: string
  readonly archiveUrl: string
  readonly checksumUrl: string
}

/** 解压一次的结果。 */
export interface GradleExtractOutcome {
  readonly ok: boolean
  /** 失败细节（unzip / PowerShell 的 stderr 尾巴）。 */
  readonly detail?: string
}

/** `gradle --version` 自检的结果。 */
export interface GradleSelfCheckOutcome {
  readonly ok: boolean
  /** 输出里解析到的版本。 */
  readonly version?: string
  /** 失败细节（退出码 + 输出尾巴）。 */
  readonly detail?: string
}

/** 安装链路需要的 IO 能力（注入点）。 */
export interface GradleInstallDeps {
  /** 下载字节（非 2xx 必须抛错；`signal` 要能中断）。 */
  fetchBytes(url: string, signal?: AbortSignal): Promise<Uint8Array>
  /** 下载校验文件文本（非 2xx 必须抛错）。 */
  fetchText(url: string, signal?: AbortSignal): Promise<string>
  readonly fs: {
    exists(absolutePath: string): Promise<boolean>
    listDir(absolutePath: string): Promise<readonly string[]>
    mkdir(absolutePath: string): Promise<void>
    writeFile(absolutePath: string, bytes: Uint8Array): Promise<void>
    remove(absolutePath: string): Promise<void>
    rename(from: string, to: string): Promise<void>
  }
  /** 解压发行包（生产：posix `unzip -q` / Windows `Expand-Archive`）。 */
  extract(input: {
    readonly archive: string
    readonly destination: string
    readonly signal?: AbortSignal
  }): Promise<GradleExtractOutcome>
  /** 用选定 JDK 跑一次 `gradle --version`（生产：`ctx.subprocess`）。 */
  selfCheck(input: {
    readonly executable: string
    readonly home: string
    readonly env: Readonly<Record<string, string>>
    readonly signal?: AbortSignal
  }): Promise<GradleSelfCheckOutcome>
  /** 当前时间（临时目录后缀；测试可固定）。 */
  now(): number
}

/** 安装请求。 */
export interface GradleInstallRequest {
  /** 全局工具链目录（`~/.dsh/dshIDE/toolchains` 或配置值）。 */
  readonly toolchainRoot: string
  readonly platform: string
  /** 自检要用的环境变量（已含选定 JDK 的 `JAVA_HOME` / `PATH`）。 */
  readonly env: Readonly<Record<string, string>>
  readonly options?: GradleInstallOptions
  readonly signal?: AbortSignal
}

/** 一套已经在本机的 Gradle。 */
export interface InstalledGradle {
  readonly version: string
  readonly home: string
  readonly executable: string
  readonly usable: boolean
}

/** 已安装目录的探测能力（注入，便于单测）。 */
export interface GradleProbe {
  exists(absolutePath: string): Promise<boolean>
  listDir(absolutePath: string): Promise<readonly string[]>
}

/** 安装计划的输入。 */
export interface PlanGradleInstallInput {
  readonly toolchainRoot: string
  readonly platform: string
  readonly installed: readonly InstalledGradle[]
  /** 请求的版本（省略 = 默认版本）。 */
  readonly version?: string
  readonly force: boolean
}

/** 安装计划。 */
export type GradleInstallPlan =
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
      readonly mirrors: readonly GradleMirror[]
    }

/** 一条可读的安装失败说明 + 下一步。 */
export interface GradleInstallFailure {
  readonly reason: string
  readonly hint: string
}

/** 去尾分隔符。 */
function trimTrailingSeparators(value: string): string {
  return value.replace(/[/\\]+$/u, '')
}

/** 发行包文件名（`gradle-8.9-bin.zip`）。 */
export function gradleArchiveName(version: string): string {
  return `gradle-${version}-bin.zip`
}

/**
 * 拼出下载源列表（**顺序即回退顺序**）。
 *
 * `services.gradle.org` 是发布方入口；`downloads.gradle.org` 是它的 CDN 落点，
 * 官方入口被墙 / 超时的时候还能走。两个源都给 `.sha256` 校验文件。
 * @param version - 版本号（`8.9`）。
 * @returns 源列表。
 */
export function gradleMirrors(version: string): readonly GradleMirror[] {
  const archive = gradleArchiveName(version)
  const services = `https://services.gradle.org/distributions/${archive}`
  const downloads = `https://downloads.gradle.org/distributions/${archive}`
  return [
    { id: 'gradle-services', label: 'Gradle (services.gradle.org)', archiveUrl: services, checksumUrl: `${services}.sha256` },
    { id: 'gradle-downloads', label: 'Gradle CDN (downloads.gradle.org)', archiveUrl: downloads, checksumUrl: `${downloads}.sha256` },
  ]
}

/**
 * 解析 `.sha256` 文件内容（裸 hash 或 `<hash>  <文件名>` 两种格式都认）。
 * @param text - 校验文件内容。
 * @returns 小写十六进制 hash；解析不出时 undefined。
 */
export function parseSha256Checksum(text: string): string | undefined {
  const match = /[0-9a-f]{64}/iu.exec(text)
  return match?.[0].toLowerCase()
}

/**
 * 算一段字节的 SHA-256。
 * @param bytes - 字节。
 * @returns 小写十六进制。
 */
export function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * 校验 SHA-256。
 * @param expected - 发布方给的（小写十六进制；空 = 没有可校验的，按失败算）。
 * @param actual - 实际算出来的。
 * @returns 不匹配/缺失时的人话；匹配时 undefined。
 */
export function verifySha256(expected: string, actual: string): string | undefined {
  const want = expected.trim().toLowerCase()
  if (want === '') return 'the download source did not publish a SHA-256 checksum'
  if (want === actual.trim().toLowerCase()) return undefined
  return `sha256 mismatch: expected ${want}, got ${actual.trim().toLowerCase()}`
}

/**
 * 从 `gradle --version` 输出里取版本号（`Gradle 8.9`）。
 * @param text - stdout + stderr。
 * @returns 版本号；解析不出时 undefined。
 */
export function gradleVersionFromOutput(text: string): string | undefined {
  return parseGradleVersion(text)
}

/**
 * 自检失败的可读细节（退出码 + 输出尾巴 + 常见原因）。
 *
 * 真机上 Gradle 自检失败几乎只有两种：解压不完整（`bin/gradle` 起不来）或 JDK 不对
 * （`JAVA_HOME` 空 / 指到 JRE / 版本太老）。把两种都写进一句话，用户不用猜。
 * @param code - `gradle --version` 退出码（spawn 失败时 null）。
 * @param text - stdout + stderr。
 * @returns 人话细节。
 */
export function gradleSelfCheckDetail(code: number | null, text: string): string {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  const tail = lines.slice(-3).join(' | ')
  const hint =
    /JAVA_HOME|java\.lang|UnsupportedClassVersion|no `?java`?/iu.test(text) || code === null
      ? ' (Gradle needs a usable JDK; pick a JDK 17+ candidate)'
      : ''
  return `exit ${code === null ? '?' : String(code)}${tail === '' ? '' : `: ${tail}`}${hint}`
}

/** PowerShell 单引号字符串（路径里的空格 / 单引号都安全）。 */
function powershellQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

/**
 * 解压 Gradle 发行包的 argv。
 *
 * posix 用 `unzip -q`；Windows 用 `powershell -NoProfile -Command Expand-Archive`
 * （不依赖用户装过 7zip / tar）。发行包自带 `gradle-<version>/` 顶层目录，
 * `findGradleHomeIn` 会往下找一层。
 * @param platform - 平台。
 * @param archive - 下载下来的 zip。
 * @param destination - 解压目标目录。
 * @returns argv。
 */
export function gradleExtractArgv(platform: string, archive: string, destination: string): string[] {
  if (platform === 'win32') {
    return [
      'powershell',
      '-NoProfile',
      '-Command',
      `Expand-Archive -LiteralPath ${powershellQuote(archive)} -DestinationPath ${powershellQuote(destination)} -Force`,
    ]
  }
  return ['unzip', '-q', archive, '-d', destination]
}

/**
 * 把安装各阶段的异常翻译成**一个原因 + 一个下一步**。
 * @param stage - 出错的阶段。
 * @param cause - 原始异常或说明文本。
 * @returns 可读原因与下一步。
 */
export function describeGradleFailure(stage: GradleInstallStage, cause: unknown): GradleInstallFailure {
  const detail = cause instanceof Error ? cause.message : String(cause)
  switch (stage) {
    case 'plan':
      return {
        reason: `Could not plan the Gradle download: ${detail}`,
        hint: `Pick a ${GRADLE_VERSION_LINE}.x Gradle version and retry.`,
      }
    case 'http':
      return {
        reason: `Could not download the Gradle archive: ${detail}`,
        hint:
          'Check your network/proxy. Official sources (services.gradle.org, then the downloads.gradle.org CDN) are tried in order; ' +
          'if all of them fail, install Gradle manually and pick it in the project configuration.',
      }
    case 'checksum':
      return {
        reason: `SHA-256 verification failed: ${detail}`,
        hint:
          'The downloaded bytes do not match the published .sha256 checksum. Retry the download (the next mirror is tried automatically); ' +
          'if it keeps failing, use your own Gradle install instead of the downloaded one.',
      }
    case 'extract':
      return {
        reason: `Could not extract the Gradle archive: ${detail}`,
        hint:
          'Make sure the system has `unzip` (macOS/Linux) or PowerShell (Windows 10+), the download is complete, and the toolchain directory is writable.',
      }
    case 'write':
      return {
        reason: `Could not write the Gradle toolchain directory: ${detail}`,
        hint:
          'Check free disk space and write permission for the devtools toolchain root (DSH_DEVTOOLS_TOOLCHAINS), or install Gradle yourself.',
      }
    case 'self-check':
      return {
        reason: `The downloaded Gradle failed its self-check (gradle --version): ${detail}`,
        hint:
          'The archive was verified but Gradle cannot run with the current JDK. Pick a JDK 17+ candidate in the project configuration ' +
          '(the product never downloads a JDK) and retry; the broken install was removed.',
      }
  }
}

/**
 * 决定这次「下载 Gradle」到底做什么（幂等 / 修复 / 覆盖 / 参数错误）。
 *
 * 语义：
 * - 版本不在 8.x → 报错（附照抄即可的下一步）；
 * - 请求版本已装且可用，或**没指定版本**时已有任意可用 8.x → 跳过；
 * - 装了但不可用（半成品/被删了 bin）→ 重下修复；
 * - `force` → 总是重下覆盖。
 * @param input - 版本、工具链目录、已装列表、是否强制。
 * @returns 计划。
 */
export function planGradleInstall(input: PlanGradleInstallInput): GradleInstallPlan {
  const requested = (input.version ?? DEFAULT_GRADLE_VERSION).trim()
  const unsupported = unsupportedGradleVersionReason(requested)
  if (unsupported !== undefined) {
    return {
      kind: 'error',
      reason: unsupported,
      hint: `Use a ${GRADLE_VERSION_LINE}.x release such as ${DEFAULT_GRADLE_VERSION}.`,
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
        hint: 'Gradle is already installed; the download was skipped (use force to reinstall).',
      }
    }
    // 没指定版本时，任意可用的 8.x 都算"已装"——不要为了补丁号再下一遍 ~130MB。
    if (input.version === undefined) {
      const anyUsable = input.installed.find((entry) => entry.usable && isSupportedGradleVersion(entry.version))
      if (anyUsable !== undefined) {
        return {
          kind: 'installed',
          home: anyUsable.home,
          version: anyUsable.version,
          executable: anyUsable.executable,
          hint: `Gradle ${anyUsable.version} is already installed; the download was skipped (use force to reinstall).`,
        }
      }
    }
  }
  const home = gradleHomeOf(input.toolchainRoot, requested)
  return {
    kind: 'download',
    version: requested,
    home,
    executable: gradleExecutableOfHome(home, input.platform),
    archiveName: gradleArchiveName(requested),
    mirrors: gradleMirrors(requested),
  }
}

/**
 * 扫全局工具链目录下**产品下载的 Gradle**（`<root>/gradle/<version>/`）。
 *
 * 只认目录名是合法 8.x 的（临时目录以 `.` 开头，天然被挡掉）。版本从目录名读，
 * 不跑 `gradle --version` —— 这是解析链上的热路径。
 * @param input - 工具链目录、平台、探测能力。
 * @returns 已装列表（版本降序）。
 */
export async function locateInstalledGradles(input: {
  readonly toolchainRoot: string
  readonly platform: string
  readonly probe: GradleProbe
}): Promise<InstalledGradle[]> {
  const gradleRoot = `${trimTrailingSeparators(input.toolchainRoot)}/${GRADLE_TOOLCHAIN_DIR}`
  if (!(await input.probe.exists(gradleRoot))) return []
  const versions = (await input.probe.listDir(gradleRoot)).filter((name) => isSupportedGradleVersion(name))
  versions.sort((left, right) => compareGradleVersions(right, left))
  const out: InstalledGradle[] = []
  for (const version of versions) {
    const home = `${gradleRoot}/${version}`
    const executable = gradleExecutableOfHome(home, input.platform)
    out.push({ version, home, executable, usable: await input.probe.exists(executable) })
  }
  return out
}

/** 取消信号是否已 abort（用函数读，避免 TS 控制流把可变的 signal 收窄成常量）。 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** 是不是取消异常。 */
function isAbortError(cause: unknown): boolean {
  if (cause instanceof Error) return cause.name === 'AbortError' || /abort/iu.test(cause.message)
  return /\babort/iu.test(String(cause))
}

/** 取消结果（No exceptions）：取消不是"报错"，是可预期的一次尝试结束。 */
function cancelledResult(stage: GradleInstallStage): GradleInstallResult {
  return {
    ok: false,
    plan: 'download',
    cancelled: true,
    stage,
    reason: 'The Gradle download was cancelled.',
    hint: 'Nothing was installed. Start the download again when you are ready; half-downloaded files are always cleaned up.',
  }
}

/**
 * 失败结果（统一的字段拼装，避免 `exactOptionalPropertyTypes` 下到处写空值）。
 * @param stage - 失败阶段。
 * @param failure - 可读原因 + 下一步。
 * @param extra - 额外字段（计划、源 id）。
 * @returns 结果。
 */
function failureResult(
  stage: GradleInstallStage,
  failure: GradleInstallFailure,
  extra?: { readonly plan?: GradleInstallResult['plan']; readonly source?: string },
): GradleInstallResult {
  return {
    ok: false,
    plan: extra?.plan ?? 'download',
    stage,
    reason: failure.reason,
    hint: failure.hint,
    ...(extra?.source === undefined ? {} : { source: extra.source }),
  }
}

/**
 * 在解压目录里找 Gradle home。
 *
 * 发行包带 `gradle-<version>/` 顶层目录；如果某个解压实现直接摊平了，
 * 解压目录本身就是 home。判据是 `bin/gradle`（Windows：`bin/gradle.bat`）
 * 在**这个目录**里。
 * @param staged - 解压目录。
 * @param platform - 平台。
 * @param fs - fs 能力。
 * @returns home 路径；找不到时 undefined。
 */
async function findGradleHomeIn(
  staged: string,
  platform: string,
  fs: GradleInstallDeps['fs'],
): Promise<string | undefined> {
  const executableIn = (home: string): string => gradleExecutableOfHome(home, platform)
  if (await fs.exists(executableIn(staged))) return staged
  for (const name of await fs.listDir(staged)) {
    const candidate = `${trimTrailingSeparators(staged)}/${name}`
    if (await fs.exists(executableIn(candidate))) return candidate
  }
  return undefined
}

/**
 * 执行一次 Gradle 获取（幂等：已装直接返回，不重新下载）。
 * @param request - 工具链目录、平台、自检环境、选项、取消信号。
 * @param deps - 注入的 IO 边界。
 * @returns 结果（失败时带阶段 + 原因 + 下一步）。
 */
export async function installGradle(
  request: GradleInstallRequest,
  deps: GradleInstallDeps,
): Promise<GradleInstallResult> {
  const requestOptions = request.options ?? {}
  const installed = await locateInstalledGradles({
    toolchainRoot: request.toolchainRoot,
    platform: request.platform,
    probe: { exists: deps.fs.exists, listDir: deps.fs.listDir },
  })
  const plan = planGradleInstall({
    toolchainRoot: request.toolchainRoot,
    platform: request.platform,
    installed,
    force: requestOptions.force === true,
    ...(requestOptions.version === undefined ? {} : { version: requestOptions.version }),
  })
  if (plan.kind === 'error') {
    return { ok: false, plan: 'error', stage: 'plan', reason: plan.reason, hint: plan.hint }
  }
  if (plan.kind === 'installed') {
    return {
      ok: true,
      plan: 'installed',
      skipped: true,
      root: plan.home,
      version: plan.version,
      executable: plan.executable,
      hint: plan.hint,
    }
  }

  // 清理上一次异常中断（宿主崩溃 / 断电）留下的半成品目录：它们不会被当成已装
  // （`locateInstalledGradles` 只认 8.x 版本目录），但会一直占磁盘。
  const gradleRoot = `${trimTrailingSeparators(request.toolchainRoot)}/${GRADLE_TOOLCHAIN_DIR}`
  if (await deps.fs.exists(gradleRoot)) {
    for (const name of await deps.fs.listDir(gradleRoot)) {
      // `.install-*` 是下载/解压残留；`*.replace-*` 是换入过程中崩溃留下的旧安装备份。
      if (name.startsWith('.install-') || name.includes('.replace-')) {
        await deps.fs.remove(`${gradleRoot}/${name}`).catch(() => undefined)
      }
    }
  }

  const stamp = deps.now()
  const base = `${gradleRoot}/.install-${plan.version}-${String(stamp)}`
  const archive = `${base}/${plan.archiveName}`
  const staged = `${base}/home`
  let lastFailure: GradleInstallResult | undefined

  try {
    if (isAborted(request.signal)) return cancelledResult('http')
    await deps.fs.mkdir(staged)

    for (const mirror of plan.mirrors) {
      if (isAborted(request.signal)) return cancelledResult('http')

      // ① 发行包
      let bytes: Uint8Array
      try {
        bytes = await deps.fetchBytes(mirror.archiveUrl, request.signal)
      } catch (cause) {
        if (isAbortError(cause)) return cancelledResult('http')
        lastFailure = failureResult('http', describeGradleFailure('http', `${String(cause)} (source: ${mirror.label})`), {
          source: mirror.id,
        })
        continue
      }

      // ② 发布方校验和（必须拿到才可信；拿不到就换下一个源）
      let expected: string
      try {
        expected = parseSha256Checksum(await deps.fetchText(mirror.checksumUrl, request.signal)) ?? ''
      } catch (cause) {
        if (isAbortError(cause)) return cancelledResult('http')
        lastFailure = failureResult('http', describeGradleFailure('http', `${String(cause)} (checksum: ${mirror.label})`), {
          source: mirror.id,
        })
        continue
      }

      // ③ SHA-256：不通过就换源（可能只是这个源/这条链路坏了）
      const actual = sha256Of(bytes)
      const mismatch = verifySha256(expected, actual)
      if (mismatch !== undefined) {
        lastFailure = failureResult('checksum', describeGradleFailure('checksum', `${mismatch} (source: ${mirror.label})`), {
          source: mirror.id,
        })
        continue
      }

      // ④ 落盘 + 解压（本地错误不换源：换一个源也是同一台机器同一个 unzip）
      try {
        await deps.fs.writeFile(archive, bytes)
      } catch (cause) {
        return failureResult('write', describeGradleFailure('write', cause), { source: mirror.id })
      }
      let extracted: GradleExtractOutcome
      try {
        extracted = await deps.extract({
          archive,
          destination: staged,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        })
      } catch (cause) {
        if (isAbortError(cause)) return cancelledResult('extract')
        return failureResult('extract', describeGradleFailure('extract', cause), { source: mirror.id })
      }
      if (!extracted.ok) {
        return failureResult('extract', describeGradleFailure('extract', extracted.detail ?? 'unzip failed'), {
          source: mirror.id,
        })
      }

      // ⑤ 自检：用**选定 JDK** 跑 `gradle --version`。不通过就删掉，不留半成品。
      const stagedHome = await findGradleHomeIn(staged, request.platform, deps.fs)
      if (stagedHome === undefined) {
        return failureResult(
          'extract',
          describeGradleFailure('extract', 'the archive did not contain a Gradle home with bin/gradle'),
          { source: mirror.id },
        )
      }
      const stagedExecutable = gradleExecutableOfHome(stagedHome, request.platform)
      let checked: GradleSelfCheckOutcome
      try {
        checked = await deps.selfCheck({
          executable: stagedExecutable,
          home: stagedHome,
          env: request.env,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        })
      } catch (cause) {
        if (isAbortError(cause)) return cancelledResult('self-check')
        return failureResult('self-check', describeGradleFailure('self-check', cause), { source: mirror.id })
      }
      if (!checked.ok) {
        return failureResult(
          'self-check',
          describeGradleFailure('self-check', checked.detail ?? gradleSelfCheckDetail(null, '')),
          { source: mirror.id },
        )
      }

      /*
       * ⑥ 通过：换入正式目录。
       *
       * force 覆盖时**不能先 remove(home) 再 rename**：两步之间崩溃就把用户上一套
       * 能用的安装删了、新的一套又没到位。改成先把旧目录改名到备份、再 rename
       * staged；成功后才删备份，失败则把备份改回来（旧安装原样可用）。
       */
      const backup = `${plan.home}.replace-${String(stamp)}`
      const hadExisting = await deps.fs.exists(plan.home)
      let movedAside = false
      try {
        if (hadExisting) {
          await deps.fs.rename(plan.home, backup)
          movedAside = true
        }
        await deps.fs.rename(stagedHome, plan.home)
      } catch (cause) {
        if (movedAside) {
          // 尽力恢复：先清掉可能已落位的半套，再把备份改回正式目录。
          await deps.fs.remove(plan.home).catch(() => undefined)
          await deps.fs.rename(backup, plan.home).catch(() => undefined)
        }
        return failureResult('write', describeGradleFailure('write', cause), { source: mirror.id })
      }
      if (hadExisting) await deps.fs.remove(backup).catch(() => undefined)
      return {
        ok: true,
        plan: 'download',
        root: plan.home,
        version: checked.version ?? plan.version,
        executable: gradleExecutableOfHome(plan.home, request.platform),
        source: mirror.id,
        sha256: actual,
      }
    }

    // 所有源都失败：把最后一个源的失败原样返回（带"试过哪些源"）
    if (lastFailure !== undefined) {
      const tried = plan.mirrors.map((mirror) => mirror.label).join(' → ')
      return {
        ...lastFailure,
        reason: `${lastFailure.reason ?? 'Could not download Gradle.'} (tried ${tried})`,
      }
    }
    return failureResult('http', describeGradleFailure('http', 'all mirrors failed'))
  } finally {
    // 无论成功/失败/取消：临时目录（发行包 + 解压残留）都删掉。
    await deps.fs.remove(base).catch(() => undefined)
  }
}

// ───────────────────── 生产 IO 边界（插件入口注入宿主能力） ─────────────────────

/** 宿主 env 里值为字符串的项。 */
function inheritedEnv(): Record<string, string> {
  const entries = Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  )
  return Object.fromEntries(entries)
}

/** 安装 IO 的生产依赖。 */
export interface GradleInstallHostDeps {
  readonly fs: () => FsLike<unknown> | undefined
  readonly subprocess: () => BuildSubprocess | undefined
  readonly platform: string
  readonly home: string
  readonly now?: () => number
}

/**
 * 产出安装链路的生产 IO 适配（与 Maven 安装器同一口径）。
 *
 * 读写分开：`exists` / `listDir` 走宿主 `ctx.fs`（远程/虚拟文件系统也一致），
 * `mkdir` / `writeFile` / `rename` / `remove` 是**本机**工具链目录的落盘，
 * 用 `node:fs/promises` 直接做。
 * @param deps - 宿主能力 + 平台 / 主目录 / 时钟。
 * @returns 注入给 `installGradle` 的 IO 边界。
 */
export function gradleInstallDepsOf(deps: GradleInstallHostDeps): GradleInstallDeps {
  const fsLike = deps.fs()
  const subprocess = deps.subprocess()
  const home = deps.home
  const platform = deps.platform
  const resolve = async (target: string): Promise<unknown> =>
    fsLike === undefined ? target : fsLike.resolve(target, { cwd: home })

  const exists = async (absolutePath: string): Promise<boolean> => {
    if (fsLike === undefined) {
      try {
        const { stat } = await import('node:fs/promises')
        return (await stat(absolutePath).catch(() => undefined)) !== undefined
      } catch {
        return false
      }
    }
    try {
      return (await fsLike.stat(await resolve(absolutePath))) !== undefined
    } catch {
      return false
    }
  }
  const listDir = async (absolutePath: string): Promise<readonly string[]> => {
    if (fsLike === undefined) {
      try {
        const { readdir } = await import('node:fs/promises')
        return await readdir(absolutePath).catch(() => [])
      } catch {
        return []
      }
    }
    try {
      return (await fsLike.listDir(await resolve(absolutePath))).map((entry) => entry.name)
    } catch {
      return []
    }
  }

  return {
    async fetchBytes(url, signal) {
      const response = await fetch(url, signal === undefined ? {} : { signal })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)} ${response.statusText} for ${url}`)
      return new Uint8Array(await response.arrayBuffer())
    },
    async fetchText(url, signal) {
      const response = await fetch(url, signal === undefined ? {} : { signal })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)} ${response.statusText} for ${url}`)
      return await response.text()
    },
    fs: {
      exists,
      listDir,
      mkdir: async (absolutePath) => {
        await mkdir(absolutePath, { recursive: true })
      },
      writeFile: async (absolutePath, bytes) => {
        await writeFile(absolutePath, bytes)
      },
      remove: async (absolutePath) => {
        await rm(absolutePath, { recursive: true, force: true })
      },
      rename: async (from, to) => {
        await rename(from, to)
      },
    },
    async extract(input): Promise<GradleExtractOutcome> {
      if (subprocess === undefined) return { ok: false, detail: 'the host subprocess service is unavailable' }
      let handle
      try {
        handle = subprocess.spawn({
          argv: gradleExtractArgv(platform, input.archive, input.destination),
          cwd: input.archive.replace(/[/\\][^/\\]+$/u, '') || home,
          stdio: { stdin: 'ignore', stdout: { maxBytes: 256 * 1024 }, stderr: { maxBytes: 256 * 1024 } },
          graceMs: 5_000,
        })
      } catch (cause) {
        return { ok: false, detail: cause instanceof Error ? cause.message : String(cause) }
      }
      const outcome = await handle.done
      if ((outcome.exitCode ?? -1) !== 0) {
        const tail = (handle.collected.stderr?.readFrom(0).text ?? '').trim().split('\n').slice(-4).join('\n')
        return { ok: false, detail: `unzip exited ${String(outcome.exitCode ?? '?')}: ${tail}` }
      }
      return { ok: true }
    },
    async selfCheck(input): Promise<GradleSelfCheckOutcome> {
      if (subprocess === undefined) return { ok: false, detail: 'the host subprocess service is unavailable' }
      /*
       * 用**选定 JDK** 跑 `gradle --version`：调用方给的环境里已经换好 JAVA_HOME / PATH。
       * Windows 上 `gradle.bat` 不能直接 CreateProcess，得包一层 cmd.exe。
       */
      let handle
      try {
        handle = subprocess.spawn({
          argv: windowsCommandArgv([input.executable, '--version'], platform),
          cwd: input.home,
          env: { ...inheritedEnv(), ...input.env },
          stdio: { stdin: 'ignore', stdout: { maxBytes: 256 * 1024 }, stderr: { maxBytes: 256 * 1024 } },
          graceMs: 5_000,
        })
      } catch (cause) {
        return { ok: false, detail: gradleSelfCheckDetail(null, cause instanceof Error ? cause.message : String(cause)) }
      }
      let code: number | null = null
      try {
        code = (await handle.done).exitCode
      } catch {
        code = null
      }
      await handle.waitForExit().catch(() => false)
      const output = `${handle.collected.stdout?.readFrom(0).text ?? ''}\n${handle.collected.stderr?.readFrom(0).text ?? ''}`
      const version = gradleVersionFromOutput(output)
      if (code !== 0) return { ok: false, detail: gradleSelfCheckDetail(code, output) }
      if (version === undefined) {
        return {
          ok: false,
          detail: gradleSelfCheckDetail(code, `could not parse the Gradle version from: ${output.trim().slice(-200)}`),
        }
      }
      return { ok: true, version }
    },
    now: deps.now ?? (() => Date.now()),
  }
}
