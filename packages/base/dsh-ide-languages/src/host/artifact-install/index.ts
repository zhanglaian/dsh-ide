/**
 * **受管语言服务器产物安装器**（W8 / v2 artifact 安装核心库；从旧 install-core 移植）。
 *
 * 适配器只声明「从哪来的哪个版本、哈希是多少、装在哪算装好」（v2 的
 * `LanguageServerArtifact.auto.install: ArtifactInstallSpec`）；下载、校验、解包、
 * 包管理器、受管安装根、并发锁、安装记录、进度、取消全在这里。安装策略 / 审批 /
 * 语言服务注册与生命周期都不在本目录 —— 这里只保留执行能力，供宿主后续接线。
 *
 * ## 一次安装的形状（两个槽位）
 *
 * 安装目标是 {@link ManagedArtifactSlot}：服务本体（`server` = serviceId）或运行
 * 环境（`runtime` = artifactId，跨服务共享的产物同名即同一件）。
 *
 * 1. 同进程内按槽位合流（promise 表），跨进程按槽位根下 `locks/<ownerId>.lock` 串行；
 * 2. 候选选择：跳过带 `requires` 的候选；全被跳过时把第一条候选的理由给用户；
 * 3. 下载到 `<槽位根>/.tmp/…`、校验 sha256、解包（zip 内置 / tar.gz 走平台 tar）、
 *    复核产物；运行环境槽位在 `rename` 前写入 `runtime.json` 回执；
 * 4. 任何失败/取消都只清临时目录 —— 已经装好的旧版本一个字节都不动；
 * 5. 装没装成、从哪来、哈希多少，写进 `<ideHome>/registry.json`（服务与运行环境同账）。
 *
 * ## 数据根
 *
 * 默认 `<home>/.dsh/dshIDE`（`DSH_IDE_HOME` 可覆盖；绝不写旧 `~/.dsh/devtools`）：
 * - `<ideHome>/language-servers/<serviceId>/<version>/`
 * - `<ideHome>/runtimes/<artifactId>/<version>/`
 * - `<ideHome>/registry.json`
 *
 * ## 失败语义
 *
 * 失败返回 `{ ok: false, code: 'install-failed' | 'not-installed', message }`，不抛；
 * 取消返回 `{ ok: false, cancelled: true, message: 'the installation was cancelled' }`，
 * 不当作安装失败、不写台账 / 回执、不进退避循环。
 */
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { extractArchive } from './archive.js'
import { downloadArchive, type DownloadResult } from './download.js'
import { withManagedArtifactLock } from './lock.js'
import {
  exactVersionError,
  installedPackageVersion,
  mergeStagedPackageJsonTextOf,
  packageInstallArgv,
  packageManagerError,
  packageNameError,
  packageOverridesError,
} from './package-manager.js'
import {
  createManagedArtifactTmpDirOf,
  managedArtifactLocksDirOf,
  managedArtifactVersionDirOf,
  managedGlobalRootOf,
  managedArtifactIdeHomeOf,
} from './paths.js'
import {
  artifactPathError,
  artifactInstallPlanOf,
  resolveManagedArtifactCandidates,
  usableArtifactCandidateOf,
} from './plan.js'
import { nodeProbeFs } from './probe-fs.js'
import { redactText } from './redact.js'
import { recordManagedArtifactInstall } from './registry.js'
import { createNodeInstallSubprocess, InstallCancelledError, runInstallProcess } from './subprocess.js'
import type {
  ManagedArtifactArchivePlan,
  ManagedArtifactEnv,
  ManagedArtifactInstallOutcome,
  ManagedArtifactInstallPlan,
  ManagedArtifactInstaller,
  ManagedArtifactInstallerDeps,
  ManagedArtifactInstallProgress,
  ManagedArtifactInstallRequest,
  ManagedArtifactInstallSubprocessPort,
  ManagedArtifactLogPort,
  ManagedArtifactPackagePlan,
  ManagedArtifactProbeFs,
  ManagedArtifactRuntimeReceipt,
  ManagedArtifactSlot,
} from './types.js'

export type {
  ManagedArtifactArchivePlan,
  ManagedArtifactCandidate,
  ManagedArtifactEnv,
  ManagedArtifactInstallOutcome,
  ManagedArtifactInstallPlan,
  ManagedArtifactInstaller,
  ManagedArtifactInstallerDeps,
  ManagedArtifactInstallProbe,
  ManagedArtifactInstallProcessHandle,
  ManagedArtifactInstallProgress,
  ManagedArtifactInstallRequest,
  ManagedArtifactInstallSpec,
  ManagedArtifactInstallSubprocessPort,
  ManagedArtifactInstallSpawnSpec,
  ManagedArtifactLogPort,
  ManagedArtifactPackageManager,
  ManagedArtifactPackageOverrides,
  ManagedArtifactPackagePlan,
  ManagedArtifactProbeFs,
  ManagedArtifactRuntimeReceipt,
  ManagedArtifactSlot,
} from './types.js'
export {
  artifactCandidateError,
  artifactInstallPlanOf,
  artifactPathError,
  resolveManagedArtifactCandidates,
  usableArtifactCandidateOf,
} from './plan.js'
export type {
  ManagedArtifactCandidateResolution,
  ManagedArtifactInstallPlanConversion,
} from './plan.js'
export {
  createManagedArtifactTmpDirOf,
  legacyManagedArtifactRegistryPathOf,
  managedArtifactIdeHomeOf,
  managedArtifactLocksDirOf,
  managedArtifactRegistryPathOf,
  managedArtifactTmpRootOf,
  managedArtifactVersionDirOf,
  managedGlobalRootOf,
  managedLanguageServersRootOf,
  managedRuntimesRootOf,
  safePathSegment,
} from './paths.js'
export { nodeProbeFs } from './probe-fs.js'
export {
  MANAGED_ARTIFACT_INSTALL_REGISTRY_LIMIT,
  readManagedArtifactRegistry,
  recordManagedArtifactInstall,
} from './registry.js'
export { ManagedArtifactLockTimeoutError } from './lock.js'
export { MAX_ZIP_UNCOMPRESSED_BYTES, extractZipArchive, InstallArchiveError } from './zip.js'
export { extractArchive, type ExtractArchiveOptions } from './archive.js'
export {
  createNodeInstallSubprocess,
  INSTALL_SUBPROCESS_TIMEOUT_MS,
  InstallCancelledError,
  InstallProcessError,
  runInstallProcess,
  type InstallProcessOptions,
} from './subprocess.js'
export { downloadArchive, type DownloadOptions, type DownloadResult } from './download.js'
export { createSecretRedactor, isSecretEnvName, redactText } from './redact.js'
export {
  MANAGED_ARTIFACT_CORE_PACKAGE_MANAGERS,
  exactVersionError,
  installedPackageVersion,
  mergeStagedPackageJsonTextOf,
  packageInstallArgv,
  packageManagerError,
  packageNameError,
  packageOverridesError,
  type StagedPackageJsonMerge,
} from './package-manager.js'

/** 等锁上限默认值（比一次真安装长，比"卡住"短）。 */
const DEFAULT_LOCK_TIMEOUT_MS = 5 * 60 * 1000

/** 残留锁判定（持锁进程被杀后留下的锁，超过这个时长可被接管）。 */
const DEFAULT_STALE_LOCK_MS = 30 * 60 * 1000

/** 取消的对外文案（不抛，也不伪装成"安装失败"）。 */
const CANCELLED_MESSAGE = 'the installation was cancelled'

/** 回执文件名（版本目录里）。 */
const RUNTIME_RECEIPT_FILE = 'runtime.json'

/** 默认静默日志。 */
const SILENT_LOG: ManagedArtifactLogPort = {
  info() {},
  warn() {},
  debug() {},
}

/** 槽位的 owner id（台账去重键 / 版本目录名 / 锁名）。 */
export function installSlotOwnerIdOf(slot: ManagedArtifactSlot): string {
  return slot.scope === 'server' ? slot.serviceId : slot.artifactId
}

/** 运行时防御：slot 形状不合法时给出 undefined（不让裸 TypeError 冒出去）。 */
function ownerIdOfSlot(slot: unknown): string | undefined {
  if (slot === null || typeof slot !== 'object') return undefined
  const record = slot as {
    readonly scope?: unknown
    readonly serviceId?: unknown
    readonly artifactId?: unknown
  }
  if (record.scope === 'server' && typeof record.serviceId === 'string') return record.serviceId
  if (record.scope === 'runtime' && typeof record.artifactId === 'string') return record.artifactId
  return undefined
}

/** 槽位的人话主语（下载/安装消息用；核心英文消息，UI 不解析）。 */
function installSlotSubjectOf(slot: ManagedArtifactSlot): string {
  return slot.scope === 'server'
    ? `the ${slot.serviceId} language service`
    : `the ${slot.artifactId} runtime`
}

/** 一次计划执行的结果（记录进台账前的事实）。 */
type PlanResult =
  | {
      readonly ok: true
      readonly version: string
      readonly source: string
      readonly sha256?: string
      /** 「已安装」快速路径：这次没有下载/落盘任何东西，不重写台账。 */
      readonly alreadyInstalled?: true
      readonly message?: string
      readonly path: string
    }
  | {
      readonly ok: false
      readonly code: 'install-failed' | 'not-installed'
      readonly message: string
      readonly version?: string
      readonly source?: string
      readonly sha256?: string
    }

/** 执行上下文（解析完默认值后的依赖）。 */
interface InstallContext {
  readonly slot: ManagedArtifactSlot
  readonly ownerId: string
  readonly subject: string
  /** IDE 数据根（`<home>/.dsh/dshIDE` 或 `DSH_IDE_HOME`）。 */
  readonly ideHome: string
  /** 槽位自己的安装根（服务本体根或运行环境根）。 */
  readonly globalRoot: string
  /** 本次安装的有效环境：request.env 与 deps.env 叠加（deps 优先）。 */
  readonly env: ManagedArtifactEnv
  readonly request: ManagedArtifactInstallRequest
  readonly subprocess: ManagedArtifactInstallSubprocessPort
  readonly fetchImpl: typeof fetch
  readonly fs: ManagedArtifactProbeFs
  readonly now: () => number
  readonly log: ManagedArtifactLogPort
  /** 内置 zip 的解压体积上限（未注入 = 默认值）。 */
  readonly maxUncompressedArchiveBytes?: number
  report(progress: ManagedArtifactInstallProgress): void
}

/** 取消（AbortSignal）在整条链路里的唯一判据（含自定义 abort reason）。 */
function isCancellation(cause: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true
  return cause instanceof Error && cause.name === 'AbortError'
}

/** 可读的异常文本。 */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** 取消结果（不写台账 / 回执，不带 code）。 */
function cancelledOutcome(): ManagedArtifactInstallOutcome {
  return { ok: false, cancelled: true, message: CANCELLED_MESSAGE }
}

/**
 * 本次安装的有效环境：request.env 与 deps.env 叠加（deps 优先）；两者都没给时
 * 退回 `process.env`（与「默认 home 用 homedir()」同一口径）。
 */
function effectiveEnvOf(
  deps: ManagedArtifactInstallerDeps,
  request: ManagedArtifactInstallRequest,
): ManagedArtifactEnv {
  if (request.env === undefined && deps.env === undefined) return process.env
  return { ...(request.env ?? {}), ...(deps.env ?? {}) }
}

/** 早失败的可读结果（消息按 env 脱敏）。 */
function failureOutcomeOf(
  request: ManagedArtifactInstallRequest,
  code: 'install-failed' | 'not-installed',
  message: string,
  env: ManagedArtifactEnv = request.env ?? {},
): ManagedArtifactInstallOutcome {
  return { ok: false, code, message: redactText(message, env) }
}

/** 声明给的字符串要当**一个**目录名用：拒绝空、`.`/`..`、分隔符与控制字符。 */
function pathSegmentError(value: string, what: string): string | undefined {
  if (value.trim() === '') return `the ${what} is empty`
  if (/[/\\\u0000-\u001f]/u.test(value) || value === '.' || value === '..') {
    return `the ${what} "${value}" cannot be used as an installation directory name`
  }
  return undefined
}

/** 版本目录里已经有可用产物（已装过 → 不重复下载）。 */
async function artifactInstalled(
  fs: ManagedArtifactProbeFs,
  versionDir: string,
  executable: string | undefined,
): Promise<boolean> {
  if (!(await fs.exists(versionDir))) return false
  return executable === undefined ? true : await fs.exists(join(versionDir, executable))
}

/** `archive: 'none'`：下载文件本身就是产物，落到 `executable`（或 URL 文件名）。 */
async function placeSingleFile(
  candidate: { readonly version: string; readonly url: string; readonly executable?: string },
  downloadPath: string,
  tmpDir: string,
): Promise<void> {
  const name = candidate.executable ?? basename(new URL(candidate.url).pathname)
  if (name === '' || name === '.' || name === '..') {
    throw new Error(
      `the artifact candidate ${candidate.version} has no executable path and its url has no file name`,
    )
  }
  const target = join(tmpDir, name)
  await mkdir(dirname(target), { recursive: true })
  await rename(downloadPath, target)
}

/** 回执的实际内容（artifactId 来自槽位，调用方只给这条安装的事实）。 */
type RuntimeReceiptFacts = Omit<ManagedArtifactRuntimeReceipt, 'artifactId'>

/** 一条下载源的失败事实（全部失败时拼可读消息用）。 */
type SourceAttempt =
  | { readonly url: string; readonly kind: 'network'; readonly reason: string }
  | { readonly url: string; readonly kind: 'sha256'; readonly expected: string; readonly actual: string }

/** 多源下载的结果：成功给**实际命中**的 URL，失败给已拼好的可读消息。 */
type SourceDownload =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly message: string }

/**
 * 网络类失败的可读原因：Node fetch 顶层只给 `fetch failed`，真正原因（DNS / 连接
 * 超时 / TLS）在 `cause` 里。
 *
 * @param cause - 下载抛出的异常。
 * @returns 可读原因（顶层消息 + 下层 cause 消息）。
 */
function networkFailureReasonOf(cause: unknown): string {
  const message = messageOf(cause)
  const nested = cause instanceof Error && cause.cause instanceof Error ? cause.cause.message : undefined
  if (nested === undefined || nested === '' || message.includes(nested)) return message
  return `${message} (${nested})`
}

/**
 * 全部下载源失败时的可读消息：单源保留旧文案（sha 不符 = 期望/实际；网络 = 原因 +
 * 检查网络/代理）；多源时列出每个试过的源与各自的失败原因。
 */
function sourcesFailureMessageOf(
  subject: string,
  version: string,
  attempts: readonly SourceAttempt[],
): string {
  const only = attempts.length === 1 ? attempts[0] : undefined
  if (only !== undefined) {
    if (only.kind === 'sha256') {
      return (
        `the downloaded ${subject} ${version} archive did not match the pinned sha256 ` +
        `(expected ${only.expected}, got ${only.actual})`
      )
    }
    return `could not download the ${subject} ${version} archive: ${only.reason}; check the network / proxy`
  }
  const tried = attempts.map((attempt) =>
    attempt.kind === 'sha256'
      ? `${attempt.url} (did not match the pinned sha256: expected ${attempt.expected}, got ${attempt.actual})`
      : `${attempt.url} (${attempt.reason})`,
  )
  return (
    `could not download the ${subject} ${version} archive from any pinned source; ` +
    `check the network / proxy. Tried: ${tried.join('; ')}`
  )
}

/**
 * 按 `url` → `mirrors…` 顺序下载并校验一条候选：
 * - 网络错误与 sha256 不符都只是「这个源不行」，换下一个源；
 * - 每个源都重新下载并重新计算同一个 sha256（不拼接、不沿用上一个源的文件）；
 * - 取消（AbortError / signal.aborted）不换源、直接向上抛；
 * - 全部失败时返回列出每个源与原因的可读消息（不抛）。
 */
async function downloadFromPinnedSources(
  context: InstallContext,
  candidate: {
    readonly url: string
    readonly mirrors?: readonly string[]
    readonly sha256: string
  },
  version: string,
  downloadPath: string,
): Promise<SourceDownload> {
  const sources = [candidate.url, ...(candidate.mirrors ?? [])]
  const expected = candidate.sha256.toLowerCase()
  const attempts: SourceAttempt[] = []
  for (const [index, url] of sources.entries()) {
    if (index > 0) {
      context.report({
        phase: 'downloading',
        message: `retrying ${context.subject} ${version} from another pinned source…`,
      })
    }
    let download: DownloadResult
    try {
      download = await downloadArchive({
        url,
        destination: downloadPath,
        ...(context.request.signal === undefined ? {} : { signal: context.request.signal }),
        fetchImpl: context.fetchImpl,
        onProgress: (progress) => {
          context.report({
            phase: 'downloading',
            receivedBytes: progress.receivedBytes,
            ...(progress.totalBytes === undefined ? {} : { totalBytes: progress.totalBytes }),
            ...(progress.percent === undefined ? {} : { percent: progress.percent }),
            message: `downloading ${context.subject} ${version}…`,
          })
        },
      })
    } catch (cause) {
      if (isCancellation(cause, context.request.signal)) throw cause
      attempts.push({ url, kind: 'network', reason: networkFailureReasonOf(cause) })
      await rm(downloadPath, { force: true }).catch(() => undefined)
      continue
    }
    if (download.sha256 !== expected) {
      attempts.push({ url, kind: 'sha256', expected, actual: download.sha256 })
      await rm(downloadPath, { force: true }).catch(() => undefined)
      continue
    }
    return { ok: true, url }
  }
  return { ok: false, message: sourcesFailureMessageOf(context.subject, version, attempts) }
}

/**
 * runtime 槽位在 `rename` **之前**把回执写进暂存目录（server 槽位不写）。
 *
 * @param context - 安装上下文（决定槽位与回执是否发生）。
 * @param stagingDir - 即将 rename 成版本目录的暂存目录。
 * @param facts - 本次安装的版本 / 来源 / 哈希 / 时间 / 包管理器事实。
 */
async function writeRuntimeReceipt(
  context: InstallContext,
  stagingDir: string,
  facts: RuntimeReceiptFacts,
): Promise<void> {
  const slot = context.slot
  if (slot.scope !== 'runtime') return
  const receipt: ManagedArtifactRuntimeReceipt = { artifactId: slot.artifactId, ...facts }
  await writeFile(join(stagingDir, RUNTIME_RECEIPT_FILE), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8')
}

/** artifact 分支：候选 → 下载 → 校验 → 解包 → 复核 → 原子落位。 */
async function installArtifact(
  context: InstallContext,
  plan: ManagedArtifactArchivePlan,
): Promise<PlanResult> {
  const resolution = await resolveManagedArtifactCandidates(plan, {
    root: context.request.root,
    env: context.env,
    platform: process.platform,
    arch: process.arch,
  })
  if (!resolution.ok) return { ok: false, code: 'install-failed', message: resolution.message }
  const selected = usableArtifactCandidateOf(resolution.candidates)
  if (!selected.ok) {
    return {
      ok: false,
      code: 'not-installed',
      message:
        selected.reason === ''
          ? `${context.subject} has no build for ${process.platform}/${process.arch}`
          : selected.reason,
    }
  }
  const { candidate } = selected
  const { version } = candidate
  const versionError = pathSegmentError(version, 'install candidate version')
  if (versionError !== undefined) return { ok: false, code: 'install-failed', message: versionError }
  const executableError =
    candidate.executable === undefined ? undefined : artifactPathError(candidate.executable)
  if (executableError !== undefined) return { ok: false, code: 'install-failed', message: executableError }

  const versionDir = managedArtifactVersionDirOf(context.globalRoot, context.ownerId, version)
  if (await artifactInstalled(context.fs, versionDir, candidate.executable)) {
    return {
      ok: true,
      version,
      source: candidate.url,
      alreadyInstalled: true,
      message: `${context.subject} ${version} is already installed`,
      path: versionDir,
    }
  }

  /*
   * 暂存目录分两层：workDir 放下载物与中间产物，stagingDir 是最终要 rename 成版本
   * 目录的那棵树（回执也写在它里面）。这样解包剥层的中间目录不会混进版本目录。
   */
  const workDir = createManagedArtifactTmpDirOf(context.globalRoot, context.ownerId, version)
  const stagingDir = join(workDir, 'staging')
  const downloadPath = join(workDir, 'payload')
  const expected = candidate.sha256.toLowerCase()
  try {
    await mkdir(workDir, { recursive: true })
    context.report({
      phase: 'downloading',
      message: `downloading ${context.subject} ${version}…`,
    })
    // 多源：按 url → mirrors 依次下载校验；任何一源通过即成功。
    const download = await downloadFromPinnedSources(context, candidate, version, downloadPath)
    if (!download.ok) {
      return {
        ok: false,
        code: 'install-failed',
        version,
        source: candidate.url,
        message: download.message,
      }
    }
    const source = download.url
    if (candidate.archive === 'none') {
      context.report({
        phase: 'installing',
        message: `installing ${context.subject} ${version}…`,
      })
      // `archive: 'none'` 的文件名回退要跟**实际命中**的源走（镜像文件名与首选同名）。
      await placeSingleFile({ ...candidate, url: source }, downloadPath, stagingDir)
    } else {
      context.report({
        phase: 'extracting',
        message: `unpacking ${context.subject} ${version}…`,
      })
      await extractArchive({
        subprocess: context.subprocess,
        archive: candidate.archive,
        file: downloadPath,
        destination: stagingDir,
        ...(candidate.stripComponents === undefined ? {} : { stripComponents: candidate.stripComponents }),
        ...(context.maxUncompressedArchiveBytes === undefined
          ? {}
          : { maxUncompressedBytes: context.maxUncompressedArchiveBytes }),
        env: context.env,
        ...(context.request.signal === undefined ? {} : { signal: context.request.signal }),
      })
      // 归档本身留在暂存目录里没有意义（版本目录只该有解包后的产物）。
      await rm(downloadPath, { force: true }).catch(() => undefined)
    }
    if (candidate.executable !== undefined && !(await context.fs.exists(join(stagingDir, candidate.executable)))) {
      return {
        ok: false,
        code: 'install-failed',
        version,
        source,
        sha256: expected,
        message:
          `the ${context.subject} ${version} archive does not contain "${candidate.executable}" ` +
          'after unpacking; the pinned layout looks wrong',
      }
    }
    await writeRuntimeReceipt(context, stagingDir, {
      version,
      // 回执记录**实际使用**的源（镜像命中就是镜像 URL；sha256 仍是同一条 pin）。
      source,
      sha256: expected,
      at: context.now(),
      ...(candidate.license === undefined ? {} : { license: candidate.license }),
    })
    // 版本目录已存在但复核不过 = 上一次装坏了：让位给这次完整产物。
    await rm(versionDir, { recursive: true, force: true })
    await mkdir(dirname(versionDir), { recursive: true })
    await rename(stagingDir, versionDir)
    return {
      ok: true,
      version,
      source,
      sha256: expected,
      message: `installed ${context.subject} ${version}`,
      path: versionDir,
    }
  } finally {
    // 成功时暂存树已 rename 走，这里只剩下载物/失败中间态；总是清掉工作目录。
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** 包管理器分支：可选地先下根包 tarball，再交给 npm 装进暂存目录，读回版本后落位。 */
async function installPackage(
  context: InstallContext,
  plan: ManagedArtifactPackagePlan,
): Promise<PlanResult> {
  const { version } = plan
  const managerError = packageManagerError(plan.manager)
  if (managerError !== undefined) return { ok: false, code: 'install-failed', message: managerError }
  const nameError = packageNameError(plan.package)
  if (nameError !== undefined) return { ok: false, code: 'install-failed', message: nameError }
  const versionError = exactVersionError(version)
  if (versionError !== undefined) return { ok: false, code: 'install-failed', message: versionError }
  const overridesError = plan.overrides === undefined ? undefined : packageOverridesError(plan.overrides)
  if (overridesError !== undefined) return { ok: false, code: 'install-failed', message: overridesError }

  const versionDir = managedArtifactVersionDirOf(context.globalRoot, context.ownerId, version)
  const installed = await installedPackageVersion(context.fs, versionDir, plan.package)
  if (installed === version) {
    return {
      ok: true,
      version,
      source: plan.verification === 'root-sha256' ? plan.integrity.url : 'manager',
      alreadyInstalled: true,
      message: `${context.subject} ${version} is already installed`,
      path: versionDir,
    }
  }

  const workDir = createManagedArtifactTmpDirOf(context.globalRoot, context.ownerId, version)
  const stagingDir = join(workDir, 'staging')
  const tarballPath = join(workDir, 'root.tgz')
  const source = plan.verification === 'root-sha256' ? plan.integrity.url : 'manager'
  let sha256: string | undefined
  try {
    await mkdir(workDir, { recursive: true })
    await mkdir(stagingDir, { recursive: true })
    /*
     * npm 的 `overrides` 只从项目根的 package.json 读；安装器用 `--prefix <staging>`
     * 把包装进暂存目录，所以先把这份最小项目文件放到那里（`private: true`），
     * overrides 才会生效。已有文件按合并处理，不是 JSON 对象时拒绝覆盖。
     */
    if (plan.overrides !== undefined) {
      const existing = await context.fs.readText(join(stagingDir, 'package.json'))
      const staged = mergeStagedPackageJsonTextOf(existing, plan.overrides)
      if (!staged.ok) return { ok: false, code: 'install-failed', version, source, message: staged.message }
      await writeFile(join(stagingDir, 'package.json'), staged.text, 'utf8')
    }
    let target: string
    if (plan.verification === 'root-sha256') {
      context.report({
        phase: 'downloading',
        message: `downloading the ${plan.package} package ${version}…`,
      })
      let download: DownloadResult
      try {
        download = await downloadArchive({
          url: plan.integrity.url,
          destination: tarballPath,
          ...(context.request.signal === undefined ? {} : { signal: context.request.signal }),
          fetchImpl: context.fetchImpl,
          onProgress: (progress) => {
            context.report({
              phase: 'downloading',
              receivedBytes: progress.receivedBytes,
              ...(progress.totalBytes === undefined ? {} : { totalBytes: progress.totalBytes }),
              ...(progress.percent === undefined ? {} : { percent: progress.percent }),
              message: `downloading the ${plan.package} package ${version}…`,
            })
          },
        })
      } catch (cause) {
        if (isCancellation(cause, context.request.signal)) throw cause
        return {
          ok: false,
          code: 'install-failed',
          version,
          source,
          message:
            `could not download the ${plan.package} package ${version}: ` +
            `${networkFailureReasonOf(cause)}; check the network / proxy`,
        }
      }
      sha256 = plan.integrity.sha256.toLowerCase()
      if (download.sha256 !== sha256) {
        return {
          ok: false,
          code: 'install-failed',
          version,
          source,
          message:
            `the downloaded ${plan.package} root tarball did not match the pinned sha256 ` +
            `(expected ${sha256}, got ${download.sha256})`,
        }
      }
      target = tarballPath
    } else {
      target = `${plan.package}@${version}`
    }

    context.report({
      phase: 'installing',
      message: `installing ${plan.package} ${version}…`,
    })
    try {
      await runInstallProcess({
        subprocess: context.subprocess,
        argv: packageInstallArgv(stagingDir, target),
        cwd: stagingDir,
        label: `installing ${plan.package} with ${plan.manager}`,
        env: context.env,
        ...(context.request.signal === undefined ? {} : { signal: context.request.signal }),
      })
    } catch (cause) {
      if (isCancellation(cause, context.request.signal)) throw cause
      return {
        ok: false,
        code: 'install-failed',
        version,
        source,
        ...(sha256 === undefined ? {} : { sha256 }),
        message: messageOf(cause),
      }
    }

    const actual = await installedPackageVersion(context.fs, stagingDir, plan.package)
    if (actual !== version) {
      return {
        ok: false,
        code: 'install-failed',
        version,
        source,
        ...(sha256 === undefined ? {} : { sha256 }),
        message:
          `the package manager installed ${plan.package} ` +
          `${actual === undefined ? 'nothing recognisable' : actual}, but the plan pins ${version}`,
      }
    }
    // 根包 tarball 只是校验材料，别留进版本目录。
    await rm(tarballPath, { force: true }).catch(() => undefined)
    await writeRuntimeReceipt(context, stagingDir, {
      version,
      source,
      ...(sha256 === undefined ? {} : { sha256 }),
      at: context.now(),
      manager: plan.manager,
      package: plan.package,
      ...(plan.license === undefined ? {} : { license: plan.license }),
    })
    await rm(versionDir, { recursive: true, force: true })
    await mkdir(dirname(versionDir), { recursive: true })
    await rename(stagingDir, versionDir)
    return {
      ok: true,
      version,
      source,
      ...(sha256 === undefined ? {} : { sha256 }),
      message: `installed ${context.subject} ${version}`,
      path: versionDir,
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** 执行一个计划（按 `kind` 分派）。 */
async function runPlan(context: InstallContext, plan: ManagedArtifactInstallPlan): Promise<PlanResult> {
  return plan.kind === 'artifact'
    ? await installArtifact(context, plan)
    : await installPackage(context, plan)
}

/** 把计划结果写成对外的 outcome（并写安装记录）。 */
async function finish(
  context: InstallContext,
  result: PlanResult,
): Promise<ManagedArtifactInstallOutcome> {
  const env = context.env
  const redactedMessage = result.message === undefined ? undefined : redactText(result.message, env)
  // 只有在真的尝试过某个版本时才进台账（"没有可用候选"不是一次安装；"已安装"快速
  // 路径也没有下载/落盘，重写台账会把来源改成首选 URL、把实际来源抹掉）。
  if (
    result.version !== undefined &&
    result.source !== undefined &&
    !(result.ok && result.alreadyInstalled === true)
  ) {
    const failureMessage = result.ok ? undefined : (redactedMessage ?? 'the installation failed')
    await recordManagedArtifactInstall(
      context.ideHome,
      {
        scope: context.slot.scope,
        ownerId: context.ownerId,
        version: result.version,
        source: result.source,
        ...(result.sha256 === undefined ? {} : { sha256: result.sha256 }),
        at: context.now(),
        ok: result.ok,
        ...(failureMessage === undefined ? {} : { message: failureMessage }),
      },
      context.log,
    )
  }
  if (result.ok) {
    // 收尾事件：让 `installing` 的进度条走到 100%，而不是停在最后一句阶段文案上。
    context.report({
      phase: 'done',
      percent: 100,
      ...(redactedMessage === undefined ? {} : { message: redactedMessage }),
    })
    return {
      ok: true,
      ...(redactedMessage === undefined ? {} : { message: redactedMessage }),
      version: result.version,
      source: result.source,
      ...(result.sha256 === undefined ? {} : { sha256: result.sha256 }),
      ...(result.alreadyInstalled === true ? { alreadyInstalled: true } : {}),
      path: result.path,
    }
  }
  const message = redactedMessage ?? 'the installation failed'
  return {
    ok: false,
    code: result.code,
    message,
    ...(result.version === undefined ? {} : { version: result.version }),
    ...(result.source === undefined ? {} : { source: result.source }),
    ...(result.sha256 === undefined ? {} : { sha256: result.sha256 }),
  }
}

/** 一次安装（锁已经拿到之后）。 */
async function installOnce(
  deps: ManagedArtifactInstallerDeps,
  request: ManagedArtifactInstallRequest,
): Promise<ManagedArtifactInstallOutcome> {
  if (request.signal?.aborted === true) return cancelledOutcome()
  // 有效环境 = 请求环境 + 注入环境（注入项优先）：同时用于数据根解析、候选探测、
  // 子进程与脱敏；request.env 的 DSH_IDE_HOME 在未显式注入 env 时也生效。
  const env = effectiveEnvOf(deps, request)
  const homeDir = deps.homeDir ?? homedir()
  const ideHome = managedArtifactIdeHomeOf(homeDir, env)
  const ownerId = ownerIdOfSlot(request.slot)
  if (ownerId === undefined) {
    return failureOutcomeOf(
      request,
      'install-failed',
      'the install slot is malformed (expected { scope: "server", serviceId } or { scope: "runtime", artifactId })',
      env,
    )
  }
  const slot = request.slot
  const ownerIdError = pathSegmentError(
    ownerId,
    slot.scope === 'server' ? 'language service id' : 'runtime artifact id',
  )
  if (ownerIdError !== undefined) return failureOutcomeOf(request, 'install-failed', ownerIdError, env)

  const planConversion = artifactInstallPlanOf(request.install, request.install?.label)
  if (!planConversion.ok) {
    return failureOutcomeOf(request, 'install-failed', planConversion.message, env)
  }
  const plan = planConversion.plan
  const subject = installSlotSubjectOf(slot)
  const globalRoot = managedGlobalRootOf(ideHome, slot)
  const now = deps.now ?? Date.now
  const log = deps.log ?? SILENT_LOG
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    return failureOutcomeOf(
      request,
      'install-failed',
      'fetch is not available in this runtime; inject deps.fetchImpl',
      env,
    )
  }
  const context: InstallContext = {
    slot,
    ownerId,
    subject,
    ideHome,
    globalRoot,
    env,
    request,
    subprocess: deps.subprocess ?? createNodeInstallSubprocess(),
    fetchImpl,
    fs: deps.fs ?? nodeProbeFs(),
    now,
    log,
    ...(deps.maxUncompressedArchiveBytes === undefined
      ? {}
      : { maxUncompressedArchiveBytes: deps.maxUncompressedArchiveBytes }),
    report(progress) {
      // 运行环境槽位知道自己在装哪件产物；server 槽位的进度形状保持旧样。
      request.onProgress?.(
        slot.scope === 'runtime' ? { ...progress, artifactId: slot.artifactId } : progress,
      )
    },
  }
  let result: PlanResult
  try {
    result = await withManagedArtifactLock(
      {
        locksRoot: managedArtifactLocksDirOf(globalRoot),
        ownerId,
        subject,
        timeoutMs: deps.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
        staleMs: deps.staleLockMs ?? DEFAULT_STALE_LOCK_MS,
        now,
        log,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        ...(deps.lockPollMs === undefined ? {} : { pollMs: deps.lockPollMs }),
      },
      async () => await runPlan(context, plan),
    )
  } catch (cause) {
    if (isCancellation(cause, request.signal)) {
      log.warn(`artifact install: installing ${subject} was cancelled`)
      return cancelledOutcome()
    }
    const message = redactText(messageOf(cause), env)
    log.warn(`artifact install: installing ${subject} failed: ${message}`)
    return { ok: false, code: 'install-failed', message }
  }
  return await finish(context, result)
}

/**
 * 等一个已在途的共享安装；调用方自己的 signal 中止时返回取消（不取消第一个请求）。
 */
function waitForShared(
  running: Promise<ManagedArtifactInstallOutcome>,
  signal: AbortSignal | undefined,
): Promise<ManagedArtifactInstallOutcome> {
  if (signal === undefined) return running
  if (signal.aborted) return Promise.reject(new InstallCancelledError())
  return new Promise<ManagedArtifactInstallOutcome>((resolve, reject) => {
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      cleanup()
      reject(new InstallCancelledError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    running.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (cause: unknown) => {
        cleanup()
        reject(cause)
      },
    )
  })
}

/**
 * 建一个受管产物安装器（一次装配、多次调用）。
 *
 * @param deps - 子进程 / 日志 / 下载 / 探测 / 时钟 / 数据根 / 锁超时（全部可省略）。
 * @returns 安装器（**不抛**：失败都走 `ManagedArtifactInstallOutcome`）。
 */
export function createManagedArtifactInstaller(
  deps: ManagedArtifactInstallerDeps = {},
): ManagedArtifactInstaller {
  /*
   * 同进程内同一槽位 owner 只跑一次：第二个请求等第一个的结果（跨工作区的两个窗口
   * 就是这个形状；不同服务声明同一个共享 runtime 时也走这里）。表里的 promise 落地
   * 即删，手动重试仍然会真的重来。
   */
  const inflight = new Map<string, Promise<ManagedArtifactInstallOutcome>>()
  return {
    async install(request: ManagedArtifactInstallRequest): Promise<ManagedArtifactInstallOutcome> {
      const ownerId = ownerIdOfSlot(request.slot)
      try {
        if (ownerId === undefined) return await installOnce(deps, request)
        const key = `${request.slot.scope}:${ownerId}`
        const running = inflight.get(key)
        if (running !== undefined) return await waitForShared(running, request.signal)
        const pending = installOnce(deps, request)
        inflight.set(key, pending)
        try {
          return await pending
        } finally {
          inflight.delete(key)
        }
      } catch (cause) {
        if (isCancellation(cause, request.signal)) return cancelledOutcome()
        return {
          ok: false,
          code: 'install-failed',
          message: redactText(messageOf(cause), effectiveEnvOf(deps, request)),
        }
      }
    },
  }
}
