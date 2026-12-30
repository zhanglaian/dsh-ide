/**
 * `ctx.runs` —— 启动管理：运行配置（launch）、run 生命周期、dev 热更新、
 * 调试（按语言选适配器；内置 Java 适配器走 JDI）、jdtls、Maven 工具窗、统一控制台。
 *
 * 端点（按组）：
 * - `start` / `stop` / `exec` / `list` / `watch` / `console` / `live`
 *   —— run 生命周期与日志；
 * - `launchList` / `launchSave` / `launchDelete` / `launchCreateFromAnchor` /
 *   `launchRun` —— 运行配置（启动的**唯一**入口，命令由宿主算）；
 * - `dev*` / `debug*` —— 开发模式与调试；
 * - `java*` / `maven*` —— 语言服务与工具窗。
 *
 * ⚠️ **没有扫描端点**：Rust 扫描器已退役（ADR-0001），跨文件符号索引改由
 * jdtls 提供。旧「启动列表」只剩 `launch/legacy-plan.ts` 的只读迁移源。
 */
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-fs'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { RunsConfig } from './config.js'
import { ideHomeDirOf } from '@zhangzhian/dsh-ide-shared/ide-home'
import { workspaceRootOf } from '@zhangzhian/dsh-ide-shared/workspace-scope'
import { toolchainSettingError } from '@zhangzhian/dsh-ide-shared/toolchain'
import type {
  GlobalSettingsCatalogView,
  GlobalSettingsPatch,
  GlobalSettingsView,
} from './settings/contract.js'
import { globalSettingsCatalogOf, validateGlobalSettingsPatch } from './settings/catalog.js'
import { FailureDiagnosticsOverlay } from './diagnostics/failure-overlay.js'
import { createFailureRedactor, redactRunFailure, type SecretEnv } from './diagnostics/redact-failure.js'
import { redactText } from './diagnostics/redact.js'
import {
  normalizeRunFailure,
  type RunFailure,
  type RunFailureFallback,
  type RunFailureInput,
} from '@zhangzhian/dsh-ide-shared/run-failure'
import { isGlobalSettingsKey } from './settings/global.js'
import {
  GLOBAL_SETTINGS_FILE,
  applyGlobalSettingsPatch,
  globalSettingsViewOf,
  readGlobalSettings,
  writeGlobalSettings,
  type GlobalSettingsFile,
} from './settings/global.js'
import { createDevtoolsLog, type DevtoolsLog } from '@zhangzhian/dsh-ide-shared/log'
import { invalidRepoPaths } from '@zhangzhian/dsh-ide-shared/repo-paths'
import { createWake } from '@zhangzhian/dsh-ide-shared/wake'
import { utf8OutputEnv } from '@zhangzhian/dsh-ide-shared/encoding'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import type {
  DebugBreakpoint,
  DebugBreakpointOptions,
  DebugEvaluation,
  DebugState,
  DevPlan,
  DevReloadResult,
  DevStartRequest,
  DevState,
  LaunchRequestMode,
  RunMode,
  RunOrigin,
  RunRecord,
  RunsFrame,
  StartRunRequest,
  StartRunResult,
  StopRunResult,
} from './contract.js'
import { RunRegistry, type RunDefaults } from './registry.js'
import type { RunInstance } from './instance.js'
import { canListen, devProcessHandle, findFreePort, runDevCommand, watchDirectories } from './dev/host.js'
import { devRecoveryOf, REAL_DEV_RECOVERY_PROBE, type DevRecoveryProbe } from './recovery.js'
import { lookupPid, pidLookupInputOf, type PidLookup, type PidLookupResult } from './recovery-pid.js'
import { DebugSession } from './debug/session.js'
import { JdiBackend } from './debug/jdi-backend.js'
import { createJavaDebugBackendFactory, type JavaDebugBackendDeps } from './debug/java-backend.js'
import {
  breakpointWorkspaceKeyOf,
  openBreakpointStore,
  storedBreakpointsOf,
  type BreakpointStore,
} from './debug/breakpoint-store.js'
import { sharedRedefineChannel } from './debug/shared-redefine.js'
import { loginShell } from './instance.js'
import { openRunStore } from './store.js'
import { initialLogOf, isLiveRun, isRunInWorkspace, runSignature, startOriginOf } from './view.js'
import { reportRunRecords } from '@zhangzhian/dsh-ide-ports'
// ── v3：运行配置（一等公民） ────────────────────────────────────────
import type {
  ConfigCapability,
  LaunchAnchorRequest,
  LaunchAnchorResult,
  LaunchConfig,
  LaunchConfigFile,
  ProjectConfig,
  RunTypeView,
  ProjectConfigView,
  WorkspaceToolchainEntry,
  WorkspaceToolchainsView,
} from './launch/contract.js'
import { LaunchConfigRegistry } from './launch/registry.js'
import { openLaunchStore } from './launch/store.js'
import { buildLaunch, unsafeCwdReason } from './launch/build.js'
import { applyFallbackMode } from './launch/fallback.js'
import { browserDebugTargetOf } from './launch/browser-target.js'
import { capabilityOfConfig, unavailableReason } from './launch/capability.js'
import { validateLaunchConfig } from './launch/validate.js'
import { configFromDraft, dirOf, materializeAnchor, type AnchorFacts } from './launch/materialize.js'
import { runTypeViewOf } from './launch/editor.js'
import { detectPackageManager } from './launch/package-manager.js'
import {
  describeToolchain,
  jdkHomeOf,
  javaExecutableOf,
  javacExecutableOf,
  resolveToolchain,
  toolchainId,
  withJdkVersion,
  workspaceEnv,
  workspaceToolchain,
  type ResolvedToolchain,
  type ToolchainEntry,
  type ToolchainKind,
  type WorkspaceToolchain,
} from './launch/toolchain.js'
import {
  PROJECT_CONFIG_FILE,
  readProjectConfig,
  validateProjectConfigForWrite,
  writeProjectConfig,
  type ProjectConfigFs,
  type ProjectConfigRead,
} from './launch/project-config.js'
import { repairStaleLaunch } from './launch/stale-launch.js'
import { resolveWorkspaceToolchain } from './launch/workspace.js'
import { openLegacyPlanReader, type LegacyPlanReader } from './launch/legacy-plan.js'
import { existsAsFile, listDirIfPresent, readFileIfPresent, type FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
// v4：运行领域契约（v2 RunProvider 未覆盖的执行元数据 / dev loop / anchors）
import type {
  AnchorMaterializeResult,
  DevAttachResult,
  DevDetachResult,
  DevLoop,
  DevLoopRegistration,
  DevLoopStartResult,
  DevRunRequest,
  DevRunStartResult,
  DevRuntimeHost,
  DevToolchain,
  LaunchViaRegistration,
} from './domain/contracts.js'
import type { DebugAdapterResolveContext, DebugEndpoint } from './domain/contracts.js'
import type {
  AdapterLaunchSpec,
  DebugAdapterProvider,
  DebugScenario,
  ProviderCallContext,
  RunArgvRequest,
  RunPrepareRequest,
  RunPreparationResult as V2RunPreparationResult,
  ToolchainResolveRequest,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { DebugProtocolBackend, type DapTransportSpec } from './debug/dap/index.js'
import type { DebugBackend } from '@zhangzhian/dsh-ide-shared/debug'
import {
  RunDomainHost,
  type DiscoveredRunTemplate,
  type LanguagePlatformView,
} from './domain/run-host.js'
import type { RoleCallOptions, RunRoleGatewayLike } from './domain/v2-gateway.js'
import type {
  TestCancelResult,
  TestDiscoverInput,
  TestDiscoveryView,
  TestRunInput,
  TestRunOutcome,
} from './tests/contract.js'
import { failedTestOutcome, TestRunCoordinator } from './tests/runner.js'
import {
  buildContributionOf,
  toolchainSpecOf,
  type BuildProviderView,
  type ToolchainProviderView,
} from './domain/v2-adapters.js'
// v5（票 06 / ADR-0008）：Maven 下载端点。
import type { MavenInstallOptions, MavenInstallResult, MavenInstallStage } from './launch/toolchain-contract.js'
import {
  describeToolchainIssue,
  launchToolchainNeeds,
  toolchainExecutablePaths,
  toolchainIssueForLaunch,
} from './launch/toolchain-guard.js'
import { javaRequirementOf } from './launch/java-requirement.js'
import {
  validateProjectToolchainPath,
  validateToolchainPath,
  type ProjectToolchainValidation,
  type ToolchainValidation,
} from './launch/toolchain-validate.js'
import { BUILD_DESCRIPTOR_FILES } from '@zhangzhian/dsh-ide-shared/build-metadata'
import { createToolchainPort } from './launch/toolchain-port.js'
import type {
  ToolchainInstallContext,
  ToolchainInstallOptions,
  ToolchainInstallResult,
  ToolchainSpec,
} from '@zhangzhian/dsh-ide-shared/toolchain'
import type { BuildToolContext, BuildToolContribution, JvmBuildPort } from '@zhangzhian/dsh-ide-shared/build-tool'

/** Java 语言 id（调试目标 / 开发循环默认归属）。 */
const JAVA_LANGUAGE_ID = 'java'
/** JVM dev loop id。 */
const JVM_DEV_LOOP_ID = 'jvm'

/** 「没装语言插件」的统一可读原因。 */
function missingLanguageReason(languageId: string): string {
  return `no language plugin is installed for "${languageId}" — install the matching language plugin to enable it`
}

export type {
  RunRecord,
  RunStatus,
  RunPort,
  RunLogChunk,
  RunsFrame,
  StartRunRequest,
  StartRunResult,
  StopRunResult,
} from './contract.js'

/** 没有调试会话时的空快照（断点仍可能已记录）。 */
function emptyDebugState(breakpoints: readonly DebugBreakpoint[] = []): DebugState {
  return { phase: 'detached', breakpoints, frames: [], variables: [], threads: [], frameIndex: 0 }
}

/** 条件 / 日志消息的空白口径：空白条件视为未设置；日志消息只有全空白才视为未设置。 */
function breakpointConditionOf(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** 命中次数条件：去首尾空白；空 / null 视为未设置。 */
function breakpointHitConditionOf(value: string | null | undefined): string | undefined {
  return breakpointConditionOf(value)
}

/** 日志消息规范化（保留有效消息的原样空格）。 */
function breakpointLogMessageOf(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  return value
}

/** 注册表里的断点 → 交给调试会话 / 后端的可选字段（普通断点不带空字段）。 */
function breakpointOptionsOf(breakpoint: DebugBreakpoint): DebugBreakpointOptions {
  return {
    ...(breakpoint.condition === undefined ? {} : { condition: breakpoint.condition }),
    ...(breakpoint.hitCondition === undefined ? {} : { hitCondition: breakpoint.hitCondition }),
    ...(breakpoint.logMessage === undefined ? {} : { logMessage: breakpoint.logMessage }),
  }
}

/**
 * `package.json` 里的 `name`。
 *
 * gutter 建出来的 npm 配置要有个像样的名字（`web: dev` 比 `dev` 好认）。
 * 坏 JSON（正在编辑）返回 undefined —— 名字退回脚本名，不影响能不能跑。
 * @param text - package.json 文本（可空）。
 * @returns 包名或 undefined。
 */
function packageNameOf(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const name = (parsed as { name?: unknown }).name
    return typeof name === 'string' && name.trim() !== '' ? name : undefined
  } catch {
    return undefined
  }
}

/**
 * 请求侧启动模式 → **落盘**记录模式（票 05）。
 *
 * `dev` 只存在于双轨期的**请求**上（legacy 热更新启动）；记录层只认
 * `run | debug`，热更新用 `dev` 状态表达。调试保留 `debug`，其余都落 `run`。
 * 做成模块级纯函数（而不是方法）是因为 service 的单测常用
 * `RunsService.prototype.launchRun.call(fake, …)` 跑分支，`this` 上没有方法。
 * @param mode - 端点收到的请求模式。
 * @returns 该写进 `RunRecord.mode` 的模式。
 */
export function recordModeOf(mode: LaunchRequestMode): RunMode {
  return mode === 'debug' ? 'debug' : 'run'
}

/*
 * RunFailure 接缝的 fallback（run-failure-and-diagnostics 票 02；spec §4.3）。
 *
 * 「阶段」只有接缝自己知道：配置校验失败是 configuration、启动前任务是 prepare、
 * 工具链缺口是 toolchain、核心 spawn 失败是 spawn。旧插件 / 旧数据只给 `reason`
 * 时，`normalizeRunFailure` 用这些 fallback 补出**不空**的 phase / 核心码。
 */
const CONFIGURATION_FAILURE: RunFailureFallback = Object.freeze({
  phase: 'configuration',
  code: 'configuration-invalid',
})
const PREPARE_FAILURE: RunFailureFallback = Object.freeze({ phase: 'prepare', code: 'prepare-failed' })
const SPAWN_FAILURE: RunFailureFallback = Object.freeze({ phase: 'spawn', code: 'spawn-failed' })
const TOOLCHAIN_FAILURE: RunFailureFallback = Object.freeze({ phase: 'toolchain', code: 'toolchain-missing' })

/** v2 语言平台（懒取；未装 languages 包时 undefined）。 */
function platformViewOf(ctx: Context | undefined): LanguagePlatformView | undefined {
  if (ctx === undefined || ctx === null || typeof (ctx as { get?: unknown }).get !== 'function') return undefined
  try {
    return ctx.get('devtoolsLanguagePlatform') as unknown as LanguagePlatformView | undefined
  } catch {
    return undefined
  }
}

/** v2 角色网关（懒取；未装 languages 包时 undefined）。 */
function roleGatewayOf(ctx: Context | undefined): RunRoleGatewayLike | undefined {
  if (ctx === undefined || ctx === null || typeof (ctx as { get?: unknown }).get !== 'function') return undefined
  try {
    return ctx.get('devtoolsRoleGateway') as unknown as RunRoleGatewayLike | undefined
  } catch {
    return undefined
  }
}

/** 从 v2 RunProvider 刷新运行模板快照（失败只降级到领域注册表）。 */
async function refreshDomainOf(
  ctx: Context | undefined,
  domain: RunDomainHost,
  log: { warn(message: string): void } | undefined,
  root: string,
): Promise<void> {
  const gateway = roleGatewayOf(ctx)
  if (gateway === undefined) return
  try {
    const result = await gateway.runTemplates({ root })
    const platform = platformViewOf(ctx)
    const templates: DiscoveredRunTemplate[] = result.templates.map(({ providerId, template }) => {
      const provider = platform?.provider?.(providerId)
      return {
        template,
        providerId,
        ...(provider?.packId === undefined ? {} : { packId: provider.packId }),
        ...(provider?.descriptor.languages === undefined
          ? {}
          : { languages: provider.descriptor.languages }),
      }
    })
    domain.setTemplates(templates)
  } catch (cause) {
    log?.warn(
      `runs: v2 run template discovery failed (using domain registry only): ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    )
  }
}

/** v2 工具链 provider 列表（kind = packId）。 */
function toolchainProviderViewsOf(ctx: Context | undefined): readonly ToolchainProviderView[] {
  const platform = platformViewOf(ctx)
  if (platform === undefined) return []
  const views: ToolchainProviderView[] = []
  for (const entry of platform.providers()) {
    if (entry.descriptor.role !== 'toolchain') continue
    const packId = entry.packId ?? entry.descriptor.id.split('#')[0] ?? entry.descriptor.id
    views.push({
      providerId: entry.descriptor.id,
      kind: packId,
      label: entry.descriptor.name ?? packId,
      ...(entry.packId === undefined ? {} : { packId: entry.packId }),
    })
  }
  return views
}

/** 造 v2 工具链 resolve 请求（显式两层：项目配置 + 全局设置切片）。 */
function toolchainV2RequestForOf(
  values: Readonly<Record<string, string>>,
  projectToolchain: Readonly<Record<string, string>>,
  root: string,
  kind: string,
): ToolchainResolveRequest {
  const prefix = `${kind}.`
  const settings: Record<string, string> = {}
  for (const [key, value] of Object.entries(values)) {
    if (key.startsWith(prefix)) settings[key.slice(prefix.length)] = value
  }
  return {
    root,
    platform: process.platform,
    env: process.env,
    project: { toolchain: projectToolchain },
    global: { [kind]: settings },
  }
}

/**
 * 合并一个 v2 工具链 provider 返回的环境变量。
 *
 * provider 的 `resolve().env` 只带它自己从 `{}` 起算出的前置片段（例如 Maven
 * provider 会返回 `PATH=/maven/bin`、Node provider 会返回 `PATH=/node/bin`）。
 * 这些 PATH **不是**完整的宿主 PATH：多个 provider 依次返回时，后一个不能把
 * 前一个的 bin 目录覆盖掉，否则最终 spawn 时找不到 `mvn`（真实回归：Maven 工具窗
 * 报 `mvn: not found`）。其余键后到者覆盖，PATH 则按 provider 顺序持续前置。
 */
export function mergeToolchainProviderEnv(
  current: Readonly<Record<string, string>>,
  incoming: Readonly<Record<string, string>> | undefined,
  platform: string = process.platform,
): Record<string, string> {
  const out: Record<string, string> = { ...current }
  if (incoming === undefined) return out
  const pieces: string[] = []
  for (const [key, value] of Object.entries(incoming)) {
    if (key === 'PATH' || key === 'Path') {
      if (value.trim() !== '') pieces.push(value)
      continue
    }
    out[key] = value
  }
  if (pieces.length > 0) {
    const separator = platform === 'win32' ? ';' : ':'
    const existing = out.PATH ?? out.Path ?? ''
    // Windows 的 process.env 常见键名是 `Path`；统一落到 `PATH`，避免同一环境里
    // 同时留大小写两个键、子进程拿到哪一个不确定。
    if (out.Path !== undefined) delete out.Path
    out.PATH = [...pieces, ...(existing === '' ? [] : [existing])].join(separator)
  }
  return out
}

/** 把 v2 `ProviderFailure` 投影回 `RunFailure`（保留提供方附带的结构化字段）。 */
function runFailureOfProviderFailure(failure: unknown): RunFailure | undefined {
  if (typeof failure !== 'object' || failure === null) return undefined
  const raw = failure as Record<string, unknown>
  const message = typeof raw['message'] === 'string' ? raw['message'] : 'the before-launch preparation failed'
  const phase = typeof raw['phase'] === 'string' ? raw['phase'] : 'prepare'
  const code = typeof raw['code'] === 'string' && raw['code'] !== '' ? raw['code'] : 'prepare-failed'
  const logTail =
    Array.isArray(raw['logTail'])
      ? raw['logTail'].filter((line): line is string => typeof line === 'string')
      : typeof raw['logTail'] === 'string'
        ? [raw['logTail']]
        : undefined
  return {
    phase: phase as RunFailure['phase'],
    code,
    message,
    ...(logTail === undefined ? {} : { logTail }),
    ...(Array.isArray(raw['diagnostics'])
      ? { diagnostics: raw['diagnostics'] as NonNullable<RunFailure['diagnostics']> }
      : {}),
    ...(typeof raw['command'] === 'object' && raw['command'] !== null
      ? { command: raw['command'] as NonNullable<RunFailure['command']> }
      : {}),
    ...(typeof raw['issue'] === 'object' && raw['issue'] !== null
      ? { issue: raw['issue'] as NonNullable<RunFailure['issue']> }
      : {}),
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 启动管理能力（运行配置 / run 生命周期 / dev / 调试 / jdtls / Maven）。 */
    runs: RunsService
  }
}

/**
 * 一次工作区构建工具解析的产物（票 13）。
 *
 * 窄端口给消费方（锚点 materialize / dev loop），`id` 给 dev 启动请求
 * （`DevStartRequest.buildTool`）—— **同一次探测**同时拿到两者，dev 路径不解析两次。
 */
export interface WorkspaceBuildResolution {
  /** 窄端口（`JvmBuildPort` 是构建工具贡献的结构子集）。 */
  readonly port: JvmBuildPort
  /** 构建工具标识（`BuildToolContribution.id`，如 `maven`）。 */
  readonly id: string
}

/** 一次工作区工具链解析的产物（票 14）。 */
export interface WorkspaceToolchainResolution {
  readonly project: ProjectConfigRead
  readonly workspace: WorkspaceToolchain
}

/** Maven 安装阶段的白名单（客户端契约的穷尽联合；未知值不透传给客户端）。 */
const MAVEN_INSTALL_STAGES = new Set<string>(['plan', 'http', 'checksum', 'extract', 'write', 'self-check'])

/**
 * 工具链规格的安装结果 → 既有 `MavenInstallResult`（端点返回体，逐字段不变）。
 *
 * 规格在 `details` 里带自己的完整结果（计划 / 安装目录 / 可执行文件 / 镜像 / 校验和），
 * 核心只是字段搬运工：**不认识** Maven 的安装阶段语义，只按白名单透传 `stage`。
 * @param result - 规格 `install` 的返回值。
 * @returns 客户端契约的安装结果。
 */
function mavenInstallResultOf(result: ToolchainInstallResult): MavenInstallResult {
  const details = (result.details ?? {}) as Partial<MavenInstallResult>
  const plan = details.plan ?? (result.ok ? 'download' : 'download')
  const stage: string | undefined = result.ok ? undefined : (result.stage ?? details.stage)
  if (result.ok) {
    const root = details.root ?? result.value
    return {
      ok: true,
      plan,
      ...(root === undefined ? {} : { root }),
      ...(result.version === undefined && details.version === undefined
        ? {}
        : { version: result.version ?? details.version }),
      ...(details.executable === undefined ? {} : { executable: details.executable }),
      ...(details.skipped === undefined ? {} : { skipped: details.skipped }),
      ...(details.source === undefined ? {} : { source: details.source }),
      ...(details.sha512 === undefined ? {} : { sha512: details.sha512 }),
    }
  }
  return {
    ok: false,
    plan,
    stage: stage !== undefined && MAVEN_INSTALL_STAGES.has(stage) ? (stage as MavenInstallStage) : 'plan',
    reason: result.reason,
    ...(result.hint === undefined ? {} : { hint: result.hint }),
    ...(details.cancelled === undefined && result.cancelled === undefined
      ? {}
      : { cancelled: details.cancelled ?? result.cancelled }),
  }
}

/**
 * 打开调试会话所需的**目标事实**（ADR-0033 第 7 条 + 票 15 的浏览器目标）。
 *
 * 与具体调试器 / 语言无关：端点怎么用是适配器的事；语言只用来查适配器。
 *
 * 两种目标：
 * - `dev` / `spawn`：我们启动的进程，适配器拿 `endpoint`；
 * - `browser`：dev server 照常跑，调试目标是页面，适配器拿 `url`（没有端点）。
 */
type DebugTarget =
  | {
      readonly endpoint: DebugEndpoint
      /** 源码目录（工作区相对；内置 Java 后端反查类 → 源码用）。 */
      readonly modules: readonly string[]
      readonly kind: 'dev' | 'spawn'
      /** 目标语言；答不出时 undefined（打开会话给可读错误，不静默）。 */
      readonly languageId?: string | undefined
    }
  | {
      readonly kind: 'browser'
      /** 页面地址（由运行配置的 expected port 推出）。 */
      readonly url: string
      /** 运行配置的工作目录（工作区相对）：dev server 的 URL 路径以它为根。 */
      readonly cwd: string
      /** 目标语言；答不出时 undefined（打开会话给可读错误，不静默）。 */
      readonly languageId?: string | undefined
    }

/**
 * 一个已登记的、来自 spawn 类调试启动的目标（工作区根 → 一条）。
 *
 * `kind` 省略 = 进程目标（旧测试 / 旧记录的直接构造；票 15 起新路径都写明确值）。
 */
type SpawnDebugTarget =
  | {
      readonly kind?: 'process' | undefined
      readonly runId: string
      readonly endpoint: DebugEndpoint
      readonly modules: readonly string[]
      readonly languageId?: string | undefined
    }
  | {
      readonly kind: 'browser'
      readonly runId: string
      readonly url: string
      /** 运行配置的工作目录（工作区相对）：dev server 的 URL 路径以它为根。 */
      readonly cwd: string
      readonly languageId?: string | undefined
    }

/** 启动管理服务。 */
export class RunsService extends TypertRemoteService {
  /**
   * ⚠️ 类插件用到的**静态**服务必须在这里声明。
   *
   * 少写 `fs` 的后果不是启动失败，而是**每次调用**都返回
   * `gateway/internal: cannot get property "fs" without inject` —— 因为
   * `ctx.fs` 是在方法体里读的，cordis 到那一刻才拦。对照 `GitService`
   * 的 `static inject = ['typert', 'subprocess', 'fs']`。
   */
  static inject = [
    'typert',
    'fs',
    'subprocess',
    'devtoolsRunDomain',
    'devtoolsRunAnchors',
  ]

  private readonly config: RunsConfig
  private readonly log: DevtoolsLog
  /** 用户级全局设置的短缓存（写时刷新；见 settings/global.ts）。 */
  private globalSettingsCache: GlobalSettingsFile | undefined
  /** 运行领域查找面（v2 RunProvider 模板 + `devtoolsRunDomain` + `devtoolsRunAnchors`）。 */
  readonly domain: RunDomainHost
  /** run 注册表。 */
  readonly registry = new RunRegistry()
  /** Tests 工具窗的运行协调器（发现 / 运行只转发 v2 test provider；取消令牌按会话隔离）。 */
  readonly testRuns = new TestRunCoordinator()
  /**
   * 最近一次启动失败携带的诊断（run-failure-and-diagnostics 票 02；spec §4.6）。
   *
   * 内存态、不落盘、不新增端点：`launchRun` 失败时记录（成功 / 新失败覆盖清空），
   * `languageServiceDiagnostics` 把它按 LSP → overlay 的顺序合并 ——
   * 语言插件只要在 `RunFailure.diagnostics` 里带回编译诊断，Problems / 编辑器
   * 就自动同源，不需要额外注册检查 provider（D3）。
   */
  private readonly lastFailureDiagnostics = new FailureDiagnosticsOverlay()
  /** 当前打开的 watch 流数量（排查泄漏用）。 */
  private activeStreams = 0
  /** 终端编号发到几了（懒初始化，见 `nextTerminalLabel`）。 */
  private terminalSeq: number | undefined
  /**
   * dev loop 实例（`DevLoopRegistration.create` 的产物；按 id|工作区 缓存）。
   *
   * ★ 票 13b：会话/计划缓存都在插件实例里，core 不再自己持有
   *   `devSessions` / `devPlanCache`。
   */
  private readonly devLoops = new Map<string, DevLoop>()

  /**
   * 运行配置注册表（v3）。
   *
   * ⚠️ 在构造器里赋值（要用 `config.launchMaxConfigs`），所以不能像 `registry`
   * 那样写成字段初始化器。
   */
  readonly launch: LaunchConfigRegistry

  /**
   * 每个工作区最近一次报过的项目配置诊断签名。
   *
   * ★ 项目配置是**每次动作现读**的（改完不用重启），所以诊断也会反复出现；
   * 同一份坏配置不该在日志里刷屏。内容变了才再报一次。
   */
  private readonly projectConfigWarned = new Map<string, string>()

  /**
   * 旧「启动列表」的只读读取器（只为迁移进运行配置，扫描器退役后不再有写入侧）。
   *
   * 存储打不开时是 undefined —— 迁移是加分项，不能拖垮插件加载。
   */
  private legacyPlans: LegacyPlanReader | undefined

  /** 每个工作区一个调试会话（后端由目标的语言适配器决定；票 04 起不再是 JDI 专用）。 */
  private readonly debugSessions = new Map<string, DebugSession>()
  /**
   * spawn 类调试启动的目标（工作区根 → 端点 / 源码目录 / 语言 / 对应的 run）。
   *
   * 单文件调试（`via:'source'`）没有 dev loop，调试端点与源码目录只在宿主这边
   * 知道；`DebugSession` 建会话时从这里取，dev 类调试仍读 loop 的 `DevState`。
   *
   * ★ 票 04：目标是**端点 + 语言**，不再是 JDWP 端口 —— 打开会话时按语言选
   *   适配器，端点原样交给它。
   * ★ 票 15：浏览器目标（`vue-dev`）也登记在**同一张表**（一工作区一调试目标）：
   *   带 `url` 而不是端点，适配器自己启动 / 连接浏览器。
   */
  private readonly spawnDebugTargets = new Map<string, SpawnDebugTarget>()

  /** 正在 attach 的工作区：编辑器自动连接和面板连接可能同时触发，必须去重。 */
  private readonly debugAttaching = new Map<string, Promise<DebugSession>>()

  /**
   * 断点注册表**独立于调试会话**。
   *
   * 用户经常先点行号下断点、再点「调试」；如果断点只存在 DebugSession 里，
   * 没 attach 时根本无处可存，启动后也不会自动应用。这里按 root 保存。
   */
  private readonly debugBreakpoints = new Map<string, Map<string, DebugBreakpoint>>()
  /**
   * 断点注册表的持久化句柄（undefined = 存储不可用，纯内存模式）。
   *
   * ★ 断点与运行配置 / 运行记录一样是用户资产：重启宿主后从存储回读，编辑器里
   *   的红点不会凭空消失，下次调试 attach 时再按注册表装进目标。
   */
  private debugBreakpointStore: BreakpointStore | undefined
  /** 存储打开 + 回读完成；断点相关端点在它落定后再读 / 写，避免启动竞态。 */
  private debugBreakpointsReady: Promise<void> = Promise.resolve()
  /** 串行化断点写盘：连续点两下时后一次写不能被前一次覆盖。 */
  private debugBreakpointWrites: Promise<void> = Promise.resolve()

  /**
   * 断点静音（IDEA 的 Mute Breakpoints）。
   *
   * 静音**不清注册表**：用户点一下静音是"先别停"，不是"把断点删了"。所以这里
   * 只记住开关，JVM 里的请求全部撤掉；取消静音再按注册表装回去。
   */
  private readonly debugMuted = new Map<string, boolean>()

  /**
   * @param ctx - 插件上下文。
   * @param config - 生效配置。
   */
  constructor(ctx: Context, config: RunsConfig) {
    super(ctx, 'runs')
    this.config = config
    this.log = createDevtoolsLog(ctx, config.logLevel)
    const platformOf = (): LanguagePlatformView | undefined => {
      if (typeof ctx.get !== 'function') return undefined
      try {
        return ctx.get('devtoolsLanguagePlatform') as unknown as LanguagePlatformView | undefined
      } catch {
        return undefined
      }
    }
    this.domain = new RunDomainHost({
      domain: ctx.devtoolsRunDomain,
      anchors: ctx.devtoolsRunAnchors,
      platform: platformOf,
    })
    const javaDebugDeps: JavaDebugBackendDeps = {
      connect: (options) => JdiBackend.connect({ ...options, ctx }),
      runtimeFor: async (root) => {
        const { workspace } = await this.workspaceToolchainFor(root)
        return javaExecutableOf(workspace.resolved, process.platform) ?? fallbackJavaCommand(this.config)
      },
    }
    /*
     * W5/W7：同进程 JDI 后端工厂仍由 runs 提供（语言包不能 import runs）；v1
     * DebugAdapterDefinition 注册已删除，Java 包通过 v2 `java#jdi` 的
     * `createBackend` 消费它。
     */
    const javaDebugBackend = createJavaDebugBackendFactory(javaDebugDeps)
    ctx.effect(
      () => ctx.provide('devtoolsJvmDebugBackend', javaDebugBackend),
      'devtools runs: JVM debug backend factory',
    )
    this.launch = new LaunchConfigRegistry(config.launchMaxConfigs, this.log)
    // ★ 工具链不再在构造器里播种成一个进程级单例（ADR-0004 / 票 03）：
    //   每个工作区在"启动/终端/jdtls/dev 编译"发生的那一刻现解析
    //   （`workspaceToolchainFor`），所以两个项目可以各用各的 JDK，
    //   改项目配置也不需要重启宿主。
    this.log.debug(
      'runs: toolchains resolve per workspace (project config > global settings > env); ' +
        'set .dshremote/project.json in a workspace to pin a JDK/Maven',
    )

    // run → 端口注册表桥接。注册表在**另一个组件包**里（`@zhangzhian/dsh-ide-ports`），
    // 通过模块级单例函数通信：那个插件没加载时 `reportRunRecords` 是 no-op，
    // 这里不需要判空、也不需要 import 它的任何内部实现。
    // 全局订阅（而不是只在某个 watch 流开着时同步）：run 的状态变化不会因为
    // 没人看面板就不发生。
    ctx.effect(
      () => {
        const sync = (): void => {
          reportRunRecords(this.registry.liveRecords())
        }
        const off = this.registry.onChange(sync)
        sync()
        return off
      },
      'devtools runs: report run ports to the registry',
    )


    // 存储是**可选**的：打不开就纯内存跑，不能因为存储挂了整个插件不能用。
    // 用动态 inject，因为 storageDomain 不在 static inject 里 —— 它可能整个不存在。
    ctx.inject(['storageDomain'], (scope) => {
      let closed = false
      void openRunStore(scope).then(
        (store) => {
          if (store === undefined) return
          if (closed) {
            void store.close()
            return
          }
          this.registry.attachStore(store)
          this.log.debug(`runs: storage attached (${String(this.registry.list().length)} history records)`)
          // 票 09 收口：盘上的热更新状态要跟活着的进程对一次账（见 recoverDevSessions）。
          void this.recoverDevSessions(scope).catch((cause: unknown) => {
            this.log.warn(`dev recovery: session rebuild check failed: ${cause instanceof Error ? cause.message : String(cause)}`)
          })
        },
        (cause: unknown) => {
          this.log.debug(`runs: storage unavailable, in-memory only: ${String(cause)}`)
        },
      )
      // 旧「启动列表」只读打开：只为把老用户的列表迁进运行配置（写侧已随扫描器退役）。
      void openLegacyPlanReader(scope).then(
        (reader) => {
          if (reader === undefined) return
          if (closed) {
            void reader.close()
            return
          }
          this.legacyPlans = reader
          this.log.debug('runs: legacy launch-list reader attached (read-only, migration source)')
        },
        (cause: unknown) => {
          this.log.debug(`runs: legacy launch-list storage unavailable: ${String(cause)}`)
        },
      )
      // 运行配置：**另一个域**（`devtools_launch_configs`）。
      // storageDomain 没有数据迁移，改旧域的 schema 等于拿用户的列表冒险。
      void openLaunchStore(scope).then(
        (store) => {
          if (store === undefined) return
          if (closed) {
            void store.close()
            return
          }
          this.launch.attachStore(store)
          this.log.debug(`runs: run configurations attached (${String(this.launch.all().length)} workspaces)`)
        },
        (cause: unknown) => {
          this.log.debug(`runs: run-configuration storage unavailable, in-memory only: ${String(cause)}`)
        },
      )
      /*
       * 断点注册表：第三个独立域（`devtools_debug_breakpoints`）。
       *
       * 回读必须赶在第一次 `debugState` / `debugAttach` 之前落定，所以把这次
       * 初始化的 promise 留给断点端点 await（见 `readyForBreakpoints()`）。
       */
      this.debugBreakpointsReady = openBreakpointStore(scope).then(
        (store) => {
          if (store === undefined) return
          if (closed) {
            void store.close()
            return
          }
          const hadInMemory = this.debugBreakpoints.size > 0 || this.debugMuted.size > 0
          const restored = this.attachBreakpointStore(store)
          this.log.debug(`runs: breakpoint store attached (${String(restored)} breakpoints restored)`)
          // 存储打开前用户已经点出来的断点：回读完成后补写一次，别让它们只在内存里。
          if (hadInMemory) {
            for (const root of new Set([...this.debugBreakpoints.keys(), ...this.debugMuted.keys()])) {
              void this.persistBreakpoints(root)
            }
          }
        },
        (cause: unknown) => {
          this.log.debug(`runs: breakpoint storage unavailable, in-memory only: ${String(cause)}`)
        },
      )
      // 端口来源不再写快照文件：客户端订阅 `GET /__dsh_remote/ports` + SSE。
      // 旧实现（`snapshot.ts` / `ports-driver.ts` / `probe/owned.ts`）已按契约删除。
      return () => {
        closed = true
      }
    })

    // 插件卸载时把还在跑的进程收干净 —— 否则宿主退出会留一堆孤儿占端口
    ctx.effect(() => () => {
      void this.legacyPlans?.close()
      this.legacyPlans = undefined
      for (const loop of this.devLoops.values()) loop.dispose()
      this.devLoops.clear()
      this.testRuns.cancelAll()
      void this.registry.stopAll(ctx)
    }, 'devtools runs: stopping every run')
  }

  // ───────────────────────── 读：生效配置 ─────────────────────────

  /**
   * 把这一行 loader 喂进来的生效配置原样交出去。
   *
   * 设置页要摊开"到底生效了什么"。配置住在 host 侧（loader 校验并填默认值），
   * 客户端拿不到，所以得开一个只读端点。**不叫 `config`** —— 那样会和构造器里
   * 那个 `private readonly config` 成员重名。
   * @returns 生效配置（全是 JSON 值）。
   */
  @Remote
  effectiveConfig(): RunsConfig {
    return this.config
  }

  // ───────────────────── 全局设置（ADR-0021 / 票 02） ─────────────────────
  //
  // 用户级、跨工作区共享；单写者在本服务，插件只声明字段（票 03 接描述符）。
  // 客户端只读视图 + 提交补丁；值不经过插件，也不会被未知键过滤掉。

  /** 读全局设置（含旧字段提示与可读诊断）。 */
  @Remote
  async globalSettings(): Promise<GlobalSettingsView> {
    return this.globalSettingsView()
  }

  /** 读全局设置目录：值 + 工具链字段 + 语言服务描述符（设置页用）。 */
  @Remote
  async globalSettingsCatalog(): Promise<GlobalSettingsCatalogView> {
    return this.globalSettingsCatalogView()
  }

  /**
   * 应用一次全局设置补丁（`set` 空串 = 删除；`remove` 显式删除）。
   *
   * 原子写成功后刷新本机缓存；失败原样抛给客户端（设置页给可读错误）。
   * @param patch - 要改的键。
   * @returns 写入后的视图。
   */
  @Remote
  async globalSettingsApply(patch: GlobalSettingsPatch): Promise<GlobalSettingsView> {
    /*
     * 写入前按**设置描述符**校验：只校验已注册 kind 的字段（enum/boolean/长度/
     * secret）；未知键仍允许（跨版本/跨插件保留），但键名必须是合法形状。
     * 非法输入抛可读错误（客户端设置页直接显示），不静默写一半。
     */
    const current = await this.globalSettingsView()
    const catalog = globalSettingsCatalogOf(current, this.catalogToolchainSpecs())
    const invalid = validateGlobalSettingsPatch(catalog, patch)
    if (invalid !== undefined) throw new Error(invalid)
    const read = await readGlobalSettings()
    const next = applyGlobalSettingsPatch(read.file, patch)
    await writeGlobalSettings(GLOBAL_SETTINGS_FILE, next)
    this.globalSettingsCache = next
    return this.globalSettingsView()
  }

  /**
   * 校验一个工具链路径（票 02：设置页「保存」时的即时反馈）。
   *
   * 与运行期拒绝共用同一套路径规则：保存时说不通，运行时也一定跑不起来。
   * 不扫盘、不读环境变量、不产生候选 —— 只回答"你填的这个能不能跑、是哪个版本"。
   * @param workspaceFileScope - 会话换来的工作区作用域（相对路径按它展开）。
   * @param kind - 工具链 kind（目前认 `jdk` / `maven`）。
   * @param path - 用户填的路径或命令名。
   * @returns 校验结论。
   */
  @Remote
  async validateToolchain(
    workspaceFileScope: WorkspaceFileScope,
    kind: string,
    path: string,
  ): Promise<ToolchainValidation> {
    const probe = this.probeFs()
    const result = await validateToolchainPath({
      kind,
      path,
      platform: process.platform,
      root: workspaceRootOf(workspaceFileScope),
      exists: (absolutePath: string) => probe.exists(absolutePath),
      // 版本读法来自注册规格（票 06 决策 6）；JDK 由核心自己认。
      spec: this.toolchainSpec(kind),
    })
    this.log.info(`runs: validateToolchain kind=${kind} ok=${String(result.ok)} path=${path}`)
    return result
  }

  /**
   * 严格校验一个**项目级**工具链选择（AI `ide_toolchain_configure` 写入前调用）。
   *
   * 与 {@link validateToolchain}（设置页保存时的宽松校验）不同：这里要求路径
   * 是绝对路径，并且确实存在对应的可执行入口（目录本身存在不算通过）。不写盘、
   * 不改全局设置；只是把"能不能安全写进 `.dshremote/project.json`"这件事答清楚。
   *
   * 不是 `@Remote`：只给宿主内工具层用，浏览器不需要直接调（项目配置弹窗走
   * 自己的表单 / `projectConfigSave`）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param kind - 工具链 kind（jdk / maven / gradle / node / 插件 kind）。
   * @param path - 要写入的绝对路径。
   * @returns 校验结论（失败带可读消息）。
   */
  async projectToolchainCheck(
    workspaceFileScope: WorkspaceFileScope,
    kind: string,
    path: string,
  ): Promise<ProjectToolchainValidation> {
    const root = workspaceRootOf(workspaceFileScope)
    const probe = this.probeFs()
    const result = await validateProjectToolchainPath({
      kind,
      path,
      platform: process.platform,
      root,
      exists: (absolutePath: string) => probe.exists(absolutePath),
      isFile: (absolutePath: string) => probe.isFile(absolutePath),
      spec: this.toolchainSpec(kind.trim()),
    })
    this.log.info(
      `runs: projectToolchainCheck kind=${kind} ok=${String(result.ok)}` +
        `${result.ok ? '' : ` code=${result.code ?? '?'}`} path=${path}`,
    )
    return result
  }

  /** 清除指定键（等价于 `set` 空串，但意图更明确）。 */
  @Remote
  async globalSettingsReset(keys: readonly string[]): Promise<GlobalSettingsView> {
    return this.globalSettingsApply({ remove: keys })
  }

  /** 读一次设置文件并造视图；顺带刷新解析用缓存。 */
  private async globalSettingsView(): Promise<GlobalSettingsView> {
    const read = await readGlobalSettings()
    this.globalSettingsCache = read.file
    return globalSettingsViewOf(read, GLOBAL_SETTINGS_FILE, { devJavaPath: this.config.devJavaPath })
  }

  /**
   * 全局设置目录（工具链；v1 语言服务目录已随 W7 删除）。
   * @returns 目录视图。
   */
  private async globalSettingsCatalogView(): Promise<GlobalSettingsCatalogView> {
    const read = await readGlobalSettings()
    this.globalSettingsCache = read.file
    const view = globalSettingsViewOf(read, GLOBAL_SETTINGS_FILE, { devJavaPath: this.config.devJavaPath })
    return globalSettingsCatalogOf(view, this.catalogToolchainSpecs())
  }

  /** 解析用的全局值（懒加载；写设置后由 `globalSettingsApply` 刷新）。 */
  private async globalSettingsValues(): Promise<Readonly<Record<string, string>>> {
    if (this.globalSettingsCache === undefined) {
      this.globalSettingsCache = (await readGlobalSettings()).file
    }
    return this.globalSettingsCache.values
  }

  /**
   * 全局 JDK 路径：新键 `jdk.path` 优先，旧 `devJavaPath` 兜底一个版本。
   *
   * 空串/未设置 = undefined：解析只剩显式三层，不再兜底 `JAVA_HOME` / 系统探测。
   */
  private async jdkPathGlobal(): Promise<string | undefined> {
    const values = await this.globalSettingsValues()
    const configured = (values['jdk.path'] ?? '').trim()
    if (configured !== '') return configured
    const legacy = this.config.devJavaPath.trim()
    return legacy === '' ? undefined : legacy
  }

  /** 全局 Node 路径（ADR-0021；没有旧组件配置兜底）。 */
  private async nodePathGlobal(): Promise<string | undefined> {
    const values = await this.globalSettingsValues()
    const configured = (values['node.path'] ?? '').trim()
    return configured === '' ? undefined : configured
  }

  // ───────────────────────── 阶段 4：run 生命周期 ─────────────────────────

  /**
   * 启动一个 run。
   *
   * 命令来自运行配置（argv 由宿主算），**不是**用户手打的 —— 所以这里没有 shell，
   * argv 数组原样交给 provider（`instance.ts` 会在外面包一层拿 pid 的壳）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param request - 要启动的候选。
   * @returns 启动结果（失败时 `reason` 是给人看的中文）。
   */
  @Remote
  async start(workspaceFileScope: WorkspaceFileScope, request: StartRunRequest): Promise<StartRunResult> {
    const root = workspaceRootOf(workspaceFileScope)

    // cwd 由客户端给的是**工作区相对**路径；这里换成绝对路径。
    // 绝对路径与 `..` 一律挡掉（`invalidRepoPaths`）。
    const bad = invalidRepoPaths(request.cwd === '' ? [] : [request.cwd])
    if (bad.length > 0) {
      return { ok: false, reason: `Working directories must be workspace-relative: ${bad.join(', ')}` }
    }
    const cwd = request.cwd === '' ? root : `${root.replace(/\/+$/, '')}/${request.cwd}`

    // ★ spawn 路径的工具链注入：项目配置 → 全局 → env，运行配置的 env 最高
    const { project, workspace } = await this.workspaceToolchainFor(root)
    const env = await this.environmentOf(root, workspace.resolved, project, request.env)
    /*
     * ADR-0006：来源是启动入口的元数据，**只由调用方给**。
     * 票 05 删掉了「`kind === 'maven'` 且 `key` 以 `maven:` 开头就猜 Maven」的
     * 启发式：Maven 控制器现在在 `MavenRunsCore.start()` 的请求里显式带
     * `origin: { source: 'maven', label }`，这里只做转发；AI 的 `run_start`
     * 没显式给来源 → `unknown`（不会被误标成 Maven）。
     */
    const origin = startOriginOf(request)
    // 票 06：同槽位（同运行配置 / 同一联合键）再启动 = 先停旧实例再起新的 ——
    // 「还是那个窗，但日志全新」。终端 `exec` 不走这里（同一命令连跑是常态）。
    const result = await this.registry.startReplacing(this.ctx, { ...request, cwd, env, origin }, this.defaults())
    if (result.ok) {
      this.log.info(
        `run start id=${result.run?.id ?? '?'} label=${request.label} ` +
          `kind=${request.kind} module=${request.module} cwd=${cwd} argv=${request.argv.join(' ')}`,
      )
    } else {
      this.log.info(`run start refused label=${request.label} reason=${result.reason ?? '?'}`)
    }
    return result
  }

  // ───────────────────────── 开发模式（Dev Mode） ─────────────────────────
  //
  // ★ 票 13b：core 只做**注册表委派 + 结果映射**。
  //   计划的解析/缓存、按需编译、argfile、起进程、watcher、JDI/devtools 重载
  //   全在语言插件的 `DevLoop` 实现里（Java 的在 `dsh-ide-lang-java`）。
  //   core 不再 import classpath/compiler/session/plain-launch，也不再有
  //   `devSessions` / `devPlanCache` / `DevSession`。

  /**
   * 准备开发模式：解析模块、system 依赖、devtools、classpath。
   *
   * 只读，不启动进程；面板可以先用它把 warning 摊给用户。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param request - 候选身份（工作区相对）。
   * @returns 计划。
   */
  @Remote
  async devPlan(workspaceFileScope: WorkspaceFileScope, request: DevStartRequest): Promise<DevPlan> {
    const root = workspaceRootOf(workspaceFileScope)
    const loop = await this.requireDevLoop(root)
    if (!this.config.devEnabled) throw new Error('Dev mode is disabled in the devtools-runs settings.')
    try {
      return await loop.prepare(request)
    } catch (cause) {
      throw cause instanceof Error ? cause : new Error(String(cause))
    }
  }

  /**
   * 启动开发模式：直接 `java @args`，不经过 `spring-boot:run`。
   *
   * 一个工作区同时只允许一个 dev 会话；重复启动会明确拒绝，而不是起第二个
   * 抢 JDWP / 服务端口。会话状态在插件里，core 只映射 `StartRunResult`。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param request - 候选身份。
   * @returns 启动结果。
   */
  @Remote
  async devStart(workspaceFileScope: WorkspaceFileScope, request: DevStartRequest): Promise<StartRunResult> {
    const root = workspaceRootOf(workspaceFileScope)
    const registration = this.domain.devLoop(JVM_DEV_LOOP_ID)
    if (registration === undefined) {
      return { ok: false, reason: `Dev mode needs a development loop from a language plugin — ${missingLanguageReason(JAVA_LANGUAGE_ID)}` }
    }
    if (!this.config.devEnabled) return { ok: false, reason: 'Dev mode is disabled in the devtools-runs settings.' }
    // 票 05：热更新不再是启动模式 —— 记录落 `run`，热更新由 loop 写上的 `dev`
    // 状态表达（`startRunForDev` 已按 run 造记录，这里不再 `withMode(…, 'dev')`）。
    return this.startDev(root, registration, request)
  }

  /**
   * 开发模式的状态（票 08 起支持**按 run** 查）。
   *
   * - 给了 `runId`：返回那条 run 上的热更新状态（没挂 / 已关都返回 `null`）；
   * - 没给：保持旧语义 —— 工作区级的当前会话（旧客户端兼容）。
   *
   * 热更新从「启动方式」变成「run 上的能力」之后，状态条必须问“**这条 run** 开着
   * 没有”；工作区级的口径在多实例下根本答不了。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param runId - 要查的运行实例 id；省略 = 工作区级旧口径。
   * @returns 状态；没有会话 / 没挂热更新时 null。
   */
  @Remote
  async devStatus(workspaceFileScope: WorkspaceFileScope, runId?: string): Promise<DevState | null> {
    // 没有 dev loop 的语言插件 → 这台机器上没有"开发模式"这东西（入口隐藏）。
    const loop = await this.devLoopFor(workspaceRootOf(workspaceFileScope))
    if (loop === undefined) return null
    const id = typeof runId === 'string' ? runId.trim() : ''
    if (id !== '') {
      // 只认真实挂着的会话：`RunRecord.dev` 可能是上一次 attach 留下的历史状态，
      // 把它当成"现在开着"会让用户去关一个已经不存在的能力。
      return loop.stateOf?.(id) ?? null
    }
    // 用 null 而不是 undefined：JSON-RPC 的 result 里 undefined 会被省略，
    // 客户端拿到的是"没有 value"而不是"没有会话"，两边契约容易对不上。
    return loop.state()
  }

  /**
   * 手动「重新编译」（票 08：可以指名某条 run）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param runId - 要重编译的运行实例 id；省略 = 工作区级旧口径。
   * @returns 结果。
   */
  @Remote
  async devReload(workspaceFileScope: WorkspaceFileScope, runId?: string): Promise<DevReloadResult> {
    const loop = await this.devLoopFor(workspaceRootOf(workspaceFileScope))
    if (loop === undefined) {
      return { ok: false, reason: `Dev mode needs a development loop from a language plugin — ${missingLanguageReason(JAVA_LANGUAGE_ID)}` }
    }
    const id = typeof runId === 'string' ? runId.trim() : ''
    return loop.reload(id === '' ? undefined : id)
  }

  /**
   * 给一条**已经在跑**的 run 打开热更新（票 08 的核心端点）。
   *
   * 与 `devStart` 的区别是本质性的：这里**不启动进程**，只把热更新能力挂到现有
   * 实例上（编译 watcher + JDI 重载；Java 还会当场 `jcmd` 开启预装 JDWP）。
   * 进程属于那条 run，失败也绝不替用户杀它。
   *
   * 计划身份：用 run 记录 + 运行配置重建启动请求，再让语言插件 `prepare()` ——
   * 语言插件会拿它和 run 启动时的计划 key 比对，不一致就拒绝并说明哪一项变了
   * （改了 module/主类/工具链的 run 不能被一份猜出来的计划硬挂）。
   *
   * 宿主重启后，语言插件的内存留档已经没了：这时把 `RunRecord.dev` 里留着的启动
   * 身份 + 真实 argv 作为 `adopt` 证据交给插件，让它在**逐项校验一致**后重建留档；
   * 不一致仍由插件拒绝并说明差异（见 `DevAttachOptions.adopt`）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param runId - 目标运行实例 id。
   * @returns 挂上后的状态，或被拒绝的可读原因（`code` 是稳定失败码）。
   */
  @Remote
  async devAttach(workspaceFileScope: WorkspaceFileScope, runId: string): Promise<DevAttachResult> {
    const root = workspaceRootOf(workspaceFileScope)
    const id = typeof runId === 'string' ? runId.trim() : ''
    if (id === '') return { ok: false, reason: 'Hot reload needs the run id of an existing run.' }
    if (!this.config.devEnabled) {
      return { ok: false, reason: 'Dev mode is disabled in the devtools-runs settings.' }
    }
    const instance = this.registry.get(id)
    if (instance === undefined) {
      return { ok: false, reason: `There is no live run with id "${id}" in this workspace (it may have stopped).` }
    }
    const record = instance.snapshot()
    if (!instance.live) {
      return { ok: false, reason: `Run ${id} is not running (${record.status}), so hot reload cannot be attached.` }
    }
    const loop = await this.devLoopFor(root)
    if (loop === undefined) {
      return { ok: false, reason: `Dev mode needs a development loop from a language plugin — ${missingLanguageReason(JAVA_LANGUAGE_ID)}` }
    }
    if (loop.attach === undefined) {
      return {
        ok: false,
        reason:
          'The registered development loop cannot attach hot reload to a running instance; install a newer language plugin.',
      }
    }
    const request = this.attachRequestOf(root, record)
    if (request === undefined) {
      return {
        ok: false,
        reason: `Run ${id} has no main class (entry point), so hot reload cannot be attached to it.`,
      }
    }
    let plan: DevPlan
    try {
      plan = await loop.prepare(request)
    } catch (cause) {
      return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
    }
    const handle = devProcessHandle(instance, this.ctx, this.registry)
    let result: DevAttachResult
    try {
      result = await loop.attach(id, handle, plan, {
        ...(record.configId === undefined ? {} : { configId: record.configId }),
        ...(record.pid === undefined ? {} : { pid: record.pid }),
        // 票 08：把原启动模式带过去，结构变化重启才保得住调试身份。
        mode: record.mode,
        /*
         * raw `java @argfile` 启动没有 pid 探测壳（Windows 上 java.exe 也不经 cmd），
         * 宿主拿不到 pid。允许语言插件按启动身份（主类 + 唯一 JDWP 端口）反查；
         * 反查不到时它仍按 `missing-pid` 明确拒绝。
         */
        ...(record.pid === undefined ? { allowPidLookup: true } : {}),
        /*
         * 宿主重启后的接管：语言插件的启动留档只在内存里，重启后没了，但盘上的
         * `record.dev` 还留着这条 run 的启动身份（boot 模块/主类/label/调试端点，
         * 都是语言插件自己在启动/attach 时写进去的）。把它连同真实 argv 交给插件，
         * 由插件逐项校验后重建留档；对不上时插件负责拒绝并说明差异（不猜、不硬挂）。
         *
         * 没有 `record.dev` 的 run 不提供证据 —— 那说明它本来就不是热更新 run，
         * 还走原来的明确拒绝。
         */
        ...(record.dev === undefined
          ? {}
          : {
              adopt: {
                bootModule: record.dev.bootModule,
                mainClass: record.dev.mainClass,
                label: record.dev.label,
                argv: record.argv,
                ...(record.dev.debugEndpoint === undefined ? {} : { debugEndpoint: record.dev.debugEndpoint }),
              },
            }),
      })
    } catch (cause) {
      return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
    }
    if (!result.ok) {
      // 失败必须可见、但不伪造状态：不 patchDev、不建会话，状态条拿到原因直接展示。
      this.log.info(`dev attach refused id=${id} code=${result.code ?? '?'} reason=${result.reason ?? '?'}`)
      return result
    }
    /*
     * 语言插件在构造会话时就会 `patchDev`（record.dev + runs/live 推帧）。这里
     * 只在它没来得及 patch 的极端情况下兜底，保证“attach 成功 ⇒ record.dev 存在”
     * 这条不变式（客户端靠 dev 是否存在判断热更新开没开）。
     */
    if (result.state !== undefined && instance.record.dev === undefined) instance.patchDev(result.state)
    this.log.info(
      `dev attach id=${id} pid=${String(record.pid ?? '?')} config=${record.configId ?? '(none)'} ` +
        `mode=${record.mode} phase=${result.state?.phase ?? '?'}`,
    )
    return result
  }

  /**
   * 关闭某条 run 上的热更新（票 08）—— **只摘能力，不杀进程**。
   *
   * 关闭后 `RunRecord.dev` 整个摘掉（D5：有无 dev 状态就是开没开的判据），并通过
   * `runs/live` 推给客户端；进程 / 日志 / 端口全部原样留给那条 run。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param runId - 目标运行实例 id。
   * @returns 结果；没挂过时是幂等成功（顺手清掉残留状态）。
   */
  @Remote
  async devDetach(workspaceFileScope: WorkspaceFileScope, runId: string): Promise<DevDetachResult> {
    const root = workspaceRootOf(workspaceFileScope)
    const id = typeof runId === 'string' ? runId.trim() : ''
    if (id === '') return { ok: false, reason: 'Hot reload needs the run id to detach from.' }
    const loop = await this.devLoopFor(root)
    if (loop?.detach === undefined) {
      return {
        ok: false,
        reason:
          'The registered development loop cannot detach hot reload from a running instance; install a newer language plugin.',
      }
    }
    let result: DevDetachResult
    try {
      result = loop.detach(id)
    } catch (cause) {
      return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
    }
    const instance = this.registry.get(id)
    if (!result.ok && instance?.record.dev !== undefined) {
      // 语言插件已经不认得这个会话（宿主重载 / 上一轮已摘），但记录里还留着热更新
      // 状态：把记录清干净，按幂等成功返回 —— 用户的动作目标（关掉）已经达成。
      instance.clearDev()
      this.log.info(`dev detach id=${id} cleared stale dev state`)
      return { ok: true }
    }
    if (result.ok) {
      // record.dev 由 attach/detach 维护：摘掉后 runs/live 立刻显示「热更新 OFF」。
      this.registry.clearDev(id)
      this.log.info(`dev detach id=${id}`)
    } else {
      this.log.info(`dev detach refused id=${id} reason=${result.reason ?? '?'}`)
    }
    return result
  }

  /**
   * 给 attach 用的启动身份：从 run 记录 + 运行配置重建 `DevStartRequest`。
   *
   * 计划 key 只含 `root|module|entryPoint|label|toolchain`，所以这里只需要把这几项
   * 还原成**启动时那份**值：label 优先取运行配置名（plain 启动与 legacy dev 启动都
   * 按它算 key），没有配置时退回记录里的 label。
   * @param root - 工作区根。
   * @param record - 目标 run 记录。
   * @returns 启动请求；没有主类（热更新挂不上）时 undefined。
   */
  private attachRequestOf(root: string, record: RunRecord): DevStartRequest | undefined {
    if (record.entryPoint === undefined || record.entryPoint.trim() === '') return undefined
    const config = record.configId === undefined ? undefined : this.launch.find(root, record.configId)
    const request: DevStartRequest = {
      label: config?.name ?? record.label,
      // 计划身份不含 kind；Java 的 dev loop 只支持 Maven（旧记录里也只会是它）。
      kind: 'maven',
      module: record.module,
      entryPoint: record.entryPoint,
      // `RunRecord.cwd` 是绝对路径（宿主启动时换过），这里给工作区相对的模块目录
      // —— 计划解析只需要一个不越界的候选目录。
      cwd: record.module,
    }
    return request
  }

  /**
   * 停止开发模式（进程 + 文件监听）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @returns 停止结果。
   */
  @Remote
  async devStop(workspaceFileScope: WorkspaceFileScope): Promise<StopRunResult> {
    const root = workspaceRootOf(workspaceFileScope)
    const registration = this.domain.devLoop(JVM_DEV_LOOP_ID)
    if (registration === undefined) {
      return { ok: false, reason: `Dev mode needs a development loop from a language plugin — ${missingLanguageReason(JAVA_LANGUAGE_ID)}` }
    }
    const key = this.devLoopKey(root, registration)
    const loop = this.devLoops.get(key)
    if (loop === undefined) return { ok: false, reason: 'No dev session is running for this workspace.' }
    const runId = loop.state()?.runId
    const clean = await loop.stop()
    this.devLoops.delete(key)
    loop.dispose()
    this.debugSessions.get(root)?.dispose()
    this.debugSessions.delete(root)
    const record = runId === undefined || runId === '' ? undefined : this.registry.get(runId)?.snapshot()
    this.log.info(`dev stop id=${runId ?? '?'} clean=${String(clean.ok)}`)
    return clean.ok
      ? { ok: true, ...(record === undefined ? {} : { run: record }) }
      : { ok: true, reason: clean.reason ?? 'The process did not exit within the grace period and was killed', ...(record === undefined ? {} : { run: record }) }
  }

  /**
   * 宿主重启后的**热更新会话重建判定**（票 09 收口；票 13 补 pid 反查）。
   *
   * 存储一接上（`registry.attachStore`）就跑一次：盘上带 `record.dev` 的记录，
   * 会话早就不在了。逐条判定（规则见 `recovery.ts`）：
   *
   * - **有 dev 但没有 pid**（raw `java @argfile` 启动）→ 先按落盘的启动身份
   *   （主类 + JDWP 端口）用 `jcmd` 反查 pid（票 13，规则见 `recovery-pid.ts`）：
   *   - 唯一命中 → 把 pid 合进记录**再**走 revive（revive 落盘时 pid 一起写回）；
   *   - 不命中 / 多个命中 → 保持"无法确认"，下面的判定仍保守清 dev（不猜）；
   * - 进程不在了 / 没有 pid 无法确认 → 清掉 `record.dev` 并写回盘（记录自洽，
   *   不再有「上次开着」的假状态）；
   * - 进程还活着 → **保留** dev，并把记录接管成活的 run（`registry.revive`），
   *   让状态条之后还能对它发起 attach。
   *
   * ★ 这里**不 attach、不开 JDWP 端口**：只做「留不留」的判定。真正的 attach 由
   *   用户点状态条的「开启热更新」触发（`devAttach`），失败原因照常可读地展示。
   *
   * @param ctx - 上下文（接管进程的停止要用）。
   * @param probe - 进程探针（缺省按 `process.kill(pid, 0)`；单测注入假探针）。
   * @param lookup - pid 反查（缺省走 jcmd；单测注入假反查，避免依赖本机 JDK）。
   * @returns 判定跑完（永不拒绝）。
   */
  private async recoverDevSessions(
    ctx: Context,
    probe: DevRecoveryProbe = REAL_DEV_RECOVERY_PROBE,
    lookup: PidLookup = (record) => this.lookupPidFor(record),
  ): Promise<void> {
    const records = this.registry.list().filter((record) => record.dev !== undefined)
    if (records.length === 0) return
    const defaults = this.defaults()
    for (const record of records) {
      // 本次宿主自己起的、还活着的实例不用判 —— 它的 dev 会话就在内存里。
      const live = this.registry.get(record.id)
      if (live !== undefined && live.live) continue
      /*
       * 票 13：raw `java @argfile` 启动拿不到 pid，盘上记录只剩启动身份。
       * 反查命中就把 pid 合进记录（revive 会连同 pid 一起落盘），否则保持原样 ——
       * 下面的 `devRecoveryOf` 对"没有 pid"的判定仍然是保守清 dev。
       */
      const identified = await this.withRecoveredPid(record, lookup)
      const decision = devRecoveryOf(identified, probe)
      if (decision.kind === 'none') continue
      if (decision.kind === 'clear') {
        const cleared = this.registry.clearDev(record.id)
        if (cleared !== undefined) {
          this.log.info(
            `dev recovery: cleared stale hot reload state id=${record.id} ` +
              `pid=${String(identified.pid ?? '?')} reason=${decision.reason}`,
          )
        }
        continue
      }
      const revived = this.registry.revive(identified, defaults, ctx)
      if (revived === undefined) {
        this.log.warn(`dev recovery: could not adopt run id=${record.id}; clearing its hot reload state instead`)
        this.registry.clearDev(record.id)
        continue
      }
      this.log.info(
        `dev recovery: adopted live run id=${record.id} pid=${String(identified.pid ?? '?')} ` +
          'hot reload state kept; attach stays user-triggered',
      )
    }
  }

  /**
   * 恢复判定前补齐 pid（票 13）：只有「有 dev、没 pid」的记录才需要反查。
   *
   * 反查失败绝不能让整轮恢复失败（`lookup` 抛错也吞掉）：证据不足时原样返回，
   * 调用方按既有规则保守清 dev。命中时**不在这里写盘** —— 记录会和 revive
   * 一起落盘（见 `recoverDevSessions`），避免"写回 pid 了但 revive 又失败"的
   * 中间态。
   *
   * @param record - 盘上读回的记录。
   * @param lookup - pid 反查。
   * @returns 补了 pid 的记录（没命中时原记录）。
   */
  private async withRecoveredPid(record: RunRecord, lookup: PidLookup): Promise<RunRecord> {
    if (record.pid !== undefined) return record
    let result: PidLookupResult
    try {
      result = await lookup(record)
    } catch (cause) {
      this.log.warn(`dev recovery: pid lookup failed id=${record.id}: ${cause instanceof Error ? cause.message : String(cause)}`)
      return record
    }
    if (result.kind === 'found') {
      this.log.info(
        `dev recovery: resolved pid for id=${record.id} pid=${String(result.pid)} ` +
          `via jcmd=${result.jcmd} (main class + JDWP port matched)`,
      )
      return { ...record, pid: result.pid }
    }
    this.log.info(`dev recovery: pid lookup for id=${record.id} found nothing (${result.kind}): ${result.reason}`)
    return record
  }

  /**
   * 反查一条 run 的 pid（票 13；恢复 / 启动两条路径共用）。
   *
   * jcmd 候选：`record.argv[0]`（raw 启动用的 java）与工具链 java 的
   * `bin/jcmd` 优先，PATH 上的 `jcmd` 兜底（见 `recovery-pid.ts`）。命令执行走
   * 通用子进程面，失败/超时按"查不到"处理。
   *
   * @param record - run 记录（要 `entryPoint` + `dev.debugEndpoint`）。
   * @param javaFromToolchain - 工具链解析出的 java（可选，第二优先来源）。
   * @returns 反查结果（永不拒绝）。
   */
  private async lookupPidFor(record: RunRecord, javaFromToolchain?: string): Promise<PidLookupResult> {
    const input = pidLookupInputOf(record, {
      platform: process.platform,
      ...(javaFromToolchain === undefined ? {} : { java: javaFromToolchain }),
    })
    if (input === undefined) {
      return {
        kind: 'not-found',
        reason: 'the record has no main class / JDWP port, so a JVM cannot be identified by it',
      }
    }
    try {
      return await lookupPid(input, (argv, timeoutMs) => runDevCommand(this.ctx, argv, { cwd: tmpdir(), timeoutMs }))
    } catch (cause) {
      return { kind: 'not-found', reason: cause instanceof Error ? cause.message : String(cause) }
    }
  }

  /**
   * 启动路径补 pid（票 13）：raw `java @argfile` 启动后若拿不到 pid，后台补一次
   * 反查并写回记录。
   *
   * 不阻塞启动、不影响 run 状态：整个流程在后台跑，失败静默降级（debug 日志）。
   * 反查到的 pid 走 {@link RunInstance.setPid} → 落盘 + `runs/live` 推帧，宿主
   * 下次重启时 recovery 就能用它判活并接管，而不是保守清掉 dev。
   *
   * @param instance - 刚启动的 run 实例。
   * @param root - 工作区根（解析工具链 java，作为 jcmd 的首选来源）。
   * @param lookup - pid 反查（缺省走 jcmd；单测注入假反查）。
   * @returns 补写完成（永不拒绝）。
   */
  private async backfillPidAfterStart(
    instance: RunInstance,
    root: string,
    lookup?: PidLookup,
  ): Promise<void> {
    const record = instance.snapshot()
    // 只有"raw 热更新启动没拿到 pid"这一种情况需要补：有 pid 就不用反查。
    if (record.pid !== undefined || record.dev === undefined) return
    let result: PidLookupResult
    try {
      if (lookup !== undefined) {
        result = await lookup(record)
      } else {
        let java: string | undefined
        try {
          const { workspace } = await this.workspaceToolchainFor(root)
          java = javaExecutableOf(workspace.resolved, process.platform)
        } catch {
          java = undefined
        }
        result = await this.lookupPidFor(record, java)
      }
    } catch (cause) {
      this.log.debug(`run pid backfill id=${record.id}: lookup failed: ${cause instanceof Error ? cause.message : String(cause)}`)
      return
    }
    if (result.kind !== 'found') {
      this.log.debug(`run pid backfill id=${record.id}: no pid (${result.kind}): ${result.reason}`)
      return
    }
    // 反查期间进程可能已经退出 / 被别的路径补上了 pid：setPid 自己会拒。
    if (!instance.live) return
    if (!instance.setPid(result.pid)) return
    this.log.info(
      `run pid backfill id=${record.id} pid=${String(result.pid)} ` +
        `(raw launch had no pid; persisted for the next host restart)`,
    )
  }

  /**
   * 热更新 / 调试启动的共用实现：委派插件 loop，把结果映射回 `StartRunResult`。
   * @param root - 工作区根。
   * @param registration - 运行类型对应的 dev loop 登记。
   * @param request - dev 启动请求。
   * @param configId - 运行配置 id（票 08：启动留档有了它，attach 才能按同一槽位重启）。
   * @returns 启动结果。
   */
  private async startDev(
    root: string,
    registration: DevLoopRegistration,
    request: DevStartRequest,
    configId?: string,
  ): Promise<StartRunResult> {
    /*
     * ★ 票 13：构建工具只解析一次 —— `id` 填进 dev 请求（`request.buildTool`），
     *   端口交给 `devLoopFor` 创建 loop 时复用（不能再为"知道是谁"解析第二次）。
     */
    const build = await this.resolveBuildPortFor(root)
    // `build ?? null`：null 表示「调用方已解析，这个工作区没有构建工具」——
    // 与「没传」区分开，避免 devLoopFor 里再解析第二遍。
    const loop = await this.devLoopFor(root, registration, build ?? null)
    if (loop === undefined) {
      return this.refusedLaunch(root, 'the registered development loop has no executable implementation (install the language plugin)', CONFIGURATION_FAILURE)
    }
    const devRequest: DevStartRequest =
      build === undefined ? request : { ...request, buildTool: build.id }
    let result: DevLoopStartResult
    try {
      result = await loop.start(devRequest, configId === undefined ? {} : { configId })
    } catch (cause) {
      return this.refusedLaunch(root, cause instanceof Error ? cause.message : String(cause), PREPARE_FAILURE)
    }
    if (!result.ok) {
      // ★ 票 02：插件给的结构化 `failure` 原样透传；旧插件只有 `reason` 时按
      //   prepare 接缝归一 —— dev 启动的编译失败也会带诊断进 Problems。
      // ★ 票 08：`request.env` 是这次启动的生效环境，失败出口据此脱敏。
      return this.refusedLaunch(root, result.reason, PREPARE_FAILURE, { failure: result.failure }, request.env)
    }
    this.clearFailureDiagnostics(root)
    const state = result.state
    /*
     * 调试启动：**由宿主自己**在 JDWP 端口一出现时立刻 attach，而不是等客户端
     * 那一秒一次的轮询（详见 attachDebugOnDevStart 的说明）。
     */
    if (request.debug === true && state?.debugEndpoint !== undefined) {
      void this.attachDebugOnDevStart(root, state.debugEndpoint, result.runId ?? state.runId)
    }
    const record = result.runId === undefined ? undefined : this.registry.get(result.runId)?.snapshot()
    return { ok: true, ...(record === undefined ? {} : { run: record }) }
  }

  /**
   * **普通 Play 的 java 启动**（票 10）：委派插件 loop 的 `startPlain`。
   *
   * 与 `devStart` 共用插件里的 classpath 解析（含缓存），但**不创建 dev 会话**：
   * 没有编译 watcher、没有 JDI/devtools 重载，进程就是一个普通 java 进程。
   * @param root - 工作区根。
   * @param registration - 运行类型对应的 dev loop 登记。
   * @param request - dev 形态的启动请求（buildLaunch 的 mode:'dev' 产出）。
   * @param configId - 运行配置 id（票 08：留在启动身份里，供 attach / 重启复用）。
   * @returns 启动结果。
   */
  private async startPlainJava(
    root: string,
    registration: DevLoopRegistration,
    request: DevStartRequest,
    configId?: string,
  ): Promise<StartRunResult> {
    // ★ 票 13：与 startDev 同一口径 —— 构建工具解析一次，标识进 dev 请求。
    const build = await this.resolveBuildPortFor(root)
    const loop = await this.devLoopFor(root, registration, build ?? null)
    if (loop === undefined) {
      return this.refusedLaunch(root, 'the registered development loop has no executable implementation (install the language plugin)', CONFIGURATION_FAILURE)
    }
    const devRequest: DevStartRequest =
      build === undefined ? request : { ...request, buildTool: build.id }
    let result: DevLoopStartResult
    try {
      result = await loop.startPlain(devRequest, configId === undefined ? {} : { configId })
    } catch (cause) {
      return this.refusedLaunch(root, cause instanceof Error ? cause.message : String(cause), PREPARE_FAILURE)
    }
    if (!result.ok) {
      // ★ 票 02：普通 Play 的编译失败同样带结构化失败 / 诊断回客户端。
      // ★ 票 08：与 dev 分支同一失败出口，同样带生效环境做脱敏。
      return this.refusedLaunch(root, result.reason, PREPARE_FAILURE, { failure: result.failure }, request.env)
    }
    this.clearFailureDiagnostics(root)
    const record = result.runId === undefined ? undefined : this.registry.get(result.runId)?.snapshot()
    return { ok: true, ...(record === undefined ? {} : { run: record }) }
  }

  /**
   * 取（必要时创建）某个工作区的 dev loop 实例。
   *
   * ★ 票 11：创建前先解析这个工作区的**构建端口**（没有构建工具时省略，语言插件
   * 给出可读降级）。端口是构建工具注册面 + 项目配置的产品，只有 core 能解析；
   * 语言插件不 inject 注册面（ADR-0018 第 4 条）。
   *
   * ★ 票 13：调用方（dev 启动路径）可以把**同一次**解析的产物传进来（`resolved`），
   * 这样「知道构建工具是谁」与「把端口交给 loop」不会各解析一遍。
   * @param root - 工作区根。
   * @param registration - 登记（缺省按 JVM 的 id 查）。
   * @param resolved - 调用方已经解析好的构建工具：`undefined` = 没解析过（这里解析一次）；
   *   `null` = 调用方解析过、这个工作区没有构建工具（不再重复解析）。
   * @returns loop；插件没提供实现时 undefined。
   */
  private async devLoopFor(
    root: string,
    registration = this.domain.devLoop(JVM_DEV_LOOP_ID),
    resolved?: WorkspaceBuildResolution | null,
  ): Promise<DevLoop | undefined> {
    if (registration === undefined || registration.create === undefined) return undefined
    const key = this.devLoopKey(root, registration)
    const existing = this.devLoops.get(key)
    if (existing !== undefined) return existing
    // 每条创建路径都带上端口：先解析再 create（实例按 root 缓存，后到调用复用同一份）。
    const build = resolved === undefined ? await this.resolveBuildPortFor(root) : (resolved ?? undefined)
    const loop = registration.create({
      root,
      host: this.devRuntimeHost(build?.id ?? null),
      /*
       * 票 07/08 接缝：把「调试会话共享 JDI 连接」的通道交给语言插件。
       *
       * JDWP 单连接：调试会话活着时，热更新再 SocketAttach 同一端口必坏。通道用
       * `getSession` 延迟取（会话退出/重连后自然失效/恢复），不能在这里缓存会话。
       */
      reloadPorts: {
        sharedRedefine: sharedRedefineChannel(() => this.liveDebugSession(root)),
      },
      ...(build === undefined ? {} : { build: build.port }),
    })
    this.devLoops.set(key, loop)
    return loop
  }

  /**
   * 取 dev loop；没有语言插件/没有实现时抛可读错误（devPlan 是"必须成功"的读）。
   * @param root - 工作区根。
   * @returns loop。
   */
  private async requireDevLoop(root: string): Promise<DevLoop> {
    const loop = await this.devLoopFor(root)
    if (loop !== undefined) return loop
    if (this.domain.devLoop(JVM_DEV_LOOP_ID) === undefined) {
      throw new Error(`Dev mode needs a development loop from a language plugin — ${missingLanguageReason(JAVA_LANGUAGE_ID)}`)
    }
    throw new Error('the registered development loop has no executable implementation (install the language plugin)')
  }

  /** dev loop 缓存 key（同 id + 同工作区一个实例）。 */
  private devLoopKey(root: string, registration: DevLoopRegistration): string {
    return `${registration.id}|${root}`
  }

  /**
   * core 提供给语言插件的**通用能力面**（`DevRuntimeHost` 实现）。
   *
   * 与语言无关：配置快照 / 工具链解析 / 子进程 / 运行实例 / 目录监听 / 端口 /
   * 日志。Java/Maven 的词汇不在这里（那在插件），但"按工作区解析工具链"这条
   * 共用线仍由 core 持有（一处解析，处处注入）。
   * @returns 能力面。
   */
  private devRuntimeHost(buildToolId?: string | null): DevRuntimeHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- 闭包里要稳定拿到 service
    const service = this
    return {
      settings: () => service.config,
      toolchain: (root: string) => service.workspaceDevToolchain(root, buildToolId),
      runCommand: (argv, options) => runDevCommand(service.ctx, argv, options),
      startRun: (root, request) => service.startRunForDev(root, request),
      watch: (input) =>
        watchDirectories({
          paths: input.paths,
          debounceMs: input.debounceMs,
          onChange: input.onChange,
          ...(input.onWarning === undefined ? {} : { onWarning: input.onWarning }),
        }),
      canListen,
      findFreePort,
      log: (level, message) => {
        if (level === 'warn') service.log.warn(`dev: ${message}`)
        else service.log.info(`dev: ${message}`)
      },
    }
  }

  /**
   * 按工作区解析出的工具链（`DevToolchain` 口径：runtime / compiler / buildTool / env）。
   *
   * ★ 一处解析、两处消费：dev loop 的能力面（`devRuntimeHost().toolchain`）与
   *   「启动时才算 argv」的执行策略（`resolveLaunchCommand`）共用同一份，避免
   *   两条路各自拼一套 `JAVA_HOME` / PATH。
   * @param root - 工作区根。
   * @param owningBuildTool - 调用方已经解析出的**认领该工作区的构建工具 id**：
   *   `undefined` = 没解析过（这里解析一次）、`null` = 已解析且该工作区没有构建工具
   *   （不再重复解析）。与 `devLoopFor` 的 `resolved` 同一套语义。
   * @returns 工具链（缺的字段省略，交给插件退回 PATH）。
   */
  private async workspaceDevToolchain(
    root: string,
    owningBuildTool?: string | null,
    toolchainKind: string = 'jdk',
  ): Promise<DevToolchain> {
    const { project, workspace } = await this.workspaceToolchainFor(root)
    const resolved = workspace.resolved
    /*
     * 非 JVM 语言（Python 等）：runtime 来自注册规格自己的 resolve（票 07）。
     * 环境仍由 environmentOf 注入（其中 pluginToolchainEnv 会调规格的 envOf），
     * 所以这里只补 runtime，不复制第二套 env 逻辑。
     */
    if (toolchainKind !== 'jdk' && toolchainKind !== '') {
      const gateway = roleGatewayOf(this.ctx)
      const view = toolchainProviderViewsOf(this.ctx).find((item) => item.kind === toolchainKind)
      if (gateway !== undefined && view !== undefined) {
        try {
          const pluginResolved = await gateway.toolchainResolve(
            view.providerId,
            toolchainV2RequestForOf(await this.globalSettingsValues(), this.projectToolchainOf(project), root, toolchainKind),
          )
          if (pluginResolved !== undefined) {
            return {
              runtime: pluginResolved.path,
              env: await this.environmentOf(root, resolved, project),
            }
          }
        } catch {
          /* 解析失败 = 交给插件退回 PATH */
        }
      }
    }
    const runtime = javaExecutableOf(resolved, process.platform)
    const compiler = javacExecutableOf(resolved, process.platform)
    /*
     * ★ 票 37 回归（真机）：构建工具可执行文件必须来自**认领这个工作区**的那个
     *   规格，不能是「第一个解析成功的规格」。Gradle 规格的 `resolve` 在没有
     *   wrapper 时也会退回 PATH 名（`gradle.bat`），而规格注册顺序由插件加载顺序
     *   决定 —— Maven 项目因此拿到 `gradle.bat` 去跑 `dependency:build-classpath`，
     *   依赖解析全空，应用起来就是 `NoClassDefFoundError: SpringApplication`。
     */
    const owner =
      owningBuildTool === null ? undefined : (owningBuildTool ?? (await this.resolveBuildPortFor(root))?.id)
    const buildTool = owner === undefined ? undefined : await this.pluginBuildToolExecutable(root, project, owner)
    return {
      ...(runtime === undefined ? {} : { runtime }),
      ...(compiler === undefined ? {} : { compiler }),
      ...(buildTool === undefined ? {} : { buildTool }),
      ...(buildTool === undefined || owner === undefined ? {} : { buildToolId: owner }),
      env: await this.environmentOf(root, resolved, project),
    }
  }

  /**
   * 旧运行配置自愈（ADR-0012 回归）：把「要构建工具、但工作区没有」的启动方式
   * 按锚点重新材质化，换成今天能跑的形状。
   *
   * 真机现场：ADR-0012 之前创建、落盘至今的 `via:'java'` 配置，在一个没有
   * `pom.xml`、只有 `demo.java` 的工作区里点运行 → 语言插件的 dev loop 报
   * `Dev mode needs a build tool …`，而同一个文件从 gutter 重新点一次会得到
   * `via:'source'`（`java demo.java`）并且能跑。修法是在启动前**按锚点重算一次**
   * 形状（规则全在 {@link repairStaleLaunch}，这里只注入宿主事实）。
   *
   * @param root - 工作区根。
   * @param config - 落盘的运行配置。
   * @param fresh - gutter 路径已经算好的材质化结果（省一次读文件 + 材质化）。
   * @returns 修复后的配置；不需要/不能修时原样返回。
   */
  private async repairStaleLaunchConfig(
    root: string,
    config: LaunchConfig,
    fresh?: AnchorMaterializeResult,
  ): Promise<LaunchConfig> {
    const file = config.anchor?.file ?? ''
    return repairStaleLaunch(
      config,
      {
        viaMode: (via) => this.domain.via(via)?.mode,
        hasBuildFile: () => this.hasKnownBuildFile(root),
        readSource: () => readFileIfPresent(this.ctx.fs as FsLike<FsTarget>, root, file),
        materialize: async (text) => {
          const anchor = this.domain.anchorProviderForFile(file)
          if (anchor === undefined) {
            return { ok: false, reason: `no installed language plugin handles "${file}" run anchors` }
          }
          /*
           * ★ 构建端口按**当前**工作区解析后交给插件：有构建工具认领（哪怕完全
           *   没有已知标志文件的自定义插件）时材质化结果仍是 dev 形状，自愈会
           *   自己放弃 —— 不能因为"没看到 pom.xml"就替它判定成单文件。
           */
          const build = await this.resolveBuildPortFor(root)
          return this.domain.materialize(anchor, {
            root,
            file,
            want: anchor.want,
            text,
            ...(config.anchor?.mainClass === undefined ? {} : { mainClass: config.anchor.mainClass }),
            platform: process.platform,
            now: Date.now(),
            ...(build === undefined ? {} : { build: build.port }),
          })
        },
        save: async (healed) => {
          await this.launch.save(root, healed)
        },
        log: (level, message) => {
          if (level === 'warn') this.log.warn(`runs: ${message}`)
          else this.log.info(`runs: ${message}`)
        },
      },
      fresh,
    )
  }

  /**
   * 补齐「启动时才算」的命令行（优先 v2 `RunProvider.resolveArgv`，领域登记兼容兜底）。
   */
  private async resolveLaunchCommand(
    root: string,
    config: LaunchConfig,
    options: { readonly mode?: 'run' | 'debug'; readonly debugPort?: number } = {},
  ): Promise<
    | { readonly ok: true; readonly config: LaunchConfig }
    | { readonly ok: false; readonly reason: string; readonly kind?: 'configuration' | 'toolchain' }
  > {
    if (config.run.argv.length > 0) return { ok: true, config }
    const viaAtLaunch = this.domain.via(config.run.via)?.argvAtLaunch === true
    const runType = this.domain.runType(config.kind)
    if (!viaAtLaunch && runType?.argvAtLaunch !== true) return { ok: true, config }
    const resolvedType = this.domain.resolveRunType({ kind: config.kind, via: config.run.via })
    if (!resolvedType.ok) return { ok: false, reason: resolvedType.reason }
    const toolchain = await this.workspaceDevToolchain(root, undefined, resolvedType.runType.toolchainKind ?? 'jdk')

    const providerId = this.domain.providerForRunType(config.kind)
    const gateway = roleGatewayOf(this.ctx)
    const provider = providerId === undefined ? undefined : this.domain.provider(providerId)
    const viaV2 =
      providerId !== undefined &&
      gateway !== undefined &&
      provider?.descriptor.role === 'run' &&
      (provider.descriptor.capabilities ?? []).includes('resolveArgv')
    let resolved: { readonly ok: true; readonly argv: readonly string[]; readonly cwd?: string; readonly env?: Readonly<Record<string, string>>; readonly display: string } | { readonly ok: false; readonly reason: string; readonly kind?: 'configuration' | 'toolchain' }
    if (viaV2) {
      const request: RunArgvRequest = {
        root,
        templateId: config.kind,
        config: config as unknown as Readonly<Record<string, unknown>>,
        toolchain: toolchain as unknown as Readonly<Record<string, unknown>>,
        platform: process.platform,
        ...(options.mode === undefined ? {} : { mode: options.mode }),
        ...(options.debugPort === undefined ? {} : { debugPort: options.debugPort }),
      }
      try {
        resolved = await gateway.runResolveArgv(providerId, request)
      } catch (cause) {
        return { ok: false, reason: cause instanceof Error ? cause.message : String(cause), kind: 'configuration' }
      }
    } else {
      const resolveArgv = resolvedType.runType.resolveArgv
      if (resolveArgv === undefined) {
        return {
          ok: false,
          reason:
            `run configuration type "${config.kind}" launches via "${config.run.via}", ` +
            'which computes its command at launch time, but no run provider supplies that command builder',
        }
      }
      resolved = await resolveArgv({
        root,
        config,
        toolchain,
        platform: process.platform,
        ...(options.mode === undefined ? {} : { mode: options.mode }),
        ...(options.debugPort === undefined ? {} : { debugPort: options.debugPort }),
      })
    }
    if (!resolved.ok) {
      return {
        ok: false,
        reason: resolved.reason,
        ...(resolved.kind === undefined ? {} : { kind: resolved.kind }),
      }
    }
    this.log.info(
      `runs: resolved launch command id=${config.id} via=${config.run.via} argv=${resolved.argv.join(' ')}`,
    )
    return {
      ok: true,
      config: {
        ...config,
        ...(resolved.cwd === undefined ? {} : { cwd: resolved.cwd }),
        ...(resolved.env === undefined ? {} : { env: { ...config.env, ...resolved.env } }),
        run: { ...config.run, argv: [...resolved.argv], display: resolved.display },
      },
    }
  }

  /**
   * 跑一条配置的启动前准备（v2 `RunProvider.prepare`；由 RoleGateway 注入构建端口）。
   */
  private async prepareLaunch(
    root: string,
    config: LaunchConfig,
    env: Readonly<Record<string, string>>,
  ): Promise<
    | { readonly ok: true; readonly initialLog?: string }
    | { readonly ok: false; readonly reason: string; readonly failure?: RunFailure }
  > {
    const providerId = this.domain.providerForRunType(config.kind)
    const gateway = roleGatewayOf(this.ctx)
    if (providerId === undefined || gateway === undefined) return { ok: true }
    const provider = this.domain.provider(providerId)
    if (
      provider?.descriptor.role !== 'run' ||
      !(provider.descriptor.capabilities ?? []).includes('prepare')
    ) {
      return { ok: true }
    }
    const request: RunPrepareRequest = {
      root,
      templateId: config.kind,
      config: config as unknown as Readonly<Record<string, unknown>>,
      env: { ...env },
    }
    try {
      const result: V2RunPreparationResult = await gateway.runPrepare(providerId, request)
      if (!result.ok) {
        return {
          ok: false,
          reason: result.reason ?? 'the before-launch preparation failed',
          ...(result.failure === undefined
            ? {}
            : (() => {
                const failure = runFailureOfProviderFailure(result.failure)
                return failure === undefined ? {} : { failure }
              })()),
        }
      }
      return {
        ok: true,
        ...(result.initialLog === undefined || result.initialLog === ''
          ? {}
          : { initialLog: result.initialLog }),
      }
    } catch (cause) {
      return {
        ok: false,
        reason: `The before-launch preparation failed: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      }
    }
  }

  /**
   * 插件 loop 起进程的唯一入口：把 `DevRunRequest` 补成 core 的启动请求并注册。
   *
   * ★ 环境变量在这一层合并（项目 env + 工作区工具链 + 运行配置 env），和
   *   `start()` 端点走同一条线 —— 插件不需要知道工具链怎么来的。
   * @param root - 工作区根。
   * @param request - 语言插件给的启动请求。
   * @returns 句柄或失败原因。
   */
  private async startRunForDev(root: string, request: DevRunRequest): Promise<DevRunStartResult> {
    const { project, workspace } = await this.workspaceToolchainFor(root)
    const env = await this.environmentOf(root, workspace.resolved, project, request.env)
    const cwd = request.cwd === '' ? root : path.resolve(root, request.cwd)
    /*
     * 票 04：语言插件可能已经跑过「启动前编译」，并把那段日志块挂在请求上带过来
     * （`initialLogOf` 说明为什么按结构读）。宿主只做转发 —— 文本怎么拼是语言
     * 插件的事，这里不猜命令、不拼文案。
     */
    const initialLog = initialLogOf(request)
    const startRequest: StartRunRequest = {
      label: request.label,
      kind: request.kind as StartRunRequest['kind'],
      /*
       * 票 05：记录模式只有 `run` / `debug`。dev loop 起出来的实例**按请求里的
       * 模式**落记录（票 08 起 `DevRunRequest` 带 `mode`；旧插件不传也没有 `dev`
       * 之外的语义）。热更新由下面转发过去的 `dev` 状态表达；`launchRun` 仍会用
       * 请求模式经 `setMode` 兜底补成 `debug`（与 origin 同一套路）。
       */
      mode: request.mode ?? 'run',
      module: request.module,
      ...(request.entryPoint === undefined ? {} : { entryPoint: request.entryPoint }),
      argv: [...request.argv],
      cwd,
      env,
      ...(request.raw === true ? { raw: true } : {}),
      ...(request.expectedPort === undefined ? {} : { expectedPort: request.expectedPort }),
      ...(request.portHint === undefined ? {} : { portHint: request.portHint }),
      ...(request.configId === undefined ? {} : { configId: request.configId }),
      ...(request.dev === undefined ? {} : { dev: request.dev }),
      ...(initialLog === undefined ? {} : { initialLog }),
    }
    let result: StartRunResult
    try {
      // 票 06：dev loop 起的实例同样按槽位复用（同配置的旧进程先停）。
      result = await this.registry.startReplacing(this.ctx, startRequest, this.defaults())
    } catch (cause) {
      return { ok: false, reason: `Could not start the process: ${cause instanceof Error ? cause.message : String(cause)}` }
    }
    if (!result.ok || result.run === undefined) {
      return { ok: false, ...(result.reason === undefined ? {} : { reason: result.reason }) }
    }
    const instance: RunInstance | undefined = this.registry.get(result.run.id)
    if (instance === undefined) return { ok: false, reason: 'The run was created but its instance is unavailable.' }
    /*
     * 票 13：raw `java @argfile` 启动没有 pid 探测壳（宿主拿不到组长 pid）——
     * 后台补一次 jcmd 反查并写回记录。**不阻塞启动**：`void` 出去，失败静默降级；
     * 下一次宿主重启时 recovery 才有 pid 可判活、才能接管并重挂热更新。
     */
    void this.backfillPidAfterStart(instance, root)
    return { ok: true, handle: devProcessHandle(instance, this.ctx, this.registry) }
  }

  /**
   * 在底部终端里执行一条命令（阶段 8）。
   *
   * 和 {@link start} 的区别只有三点，但每一点都是刻意的：
   *
   * 1. **命令是用户手打的**，所以必须过 shell（管道、`&&`、通配符、
   *    重定向都得能用）。argv 直接给 provider 的话 `ls | wc -l` 会被当成
   *    三个参数传给 `ls`。
   * 2. **不排队**。终端不是"启动一个服务"，用户在提示符上敲了回车就期待
   *    它立刻跑 —— 排在两个 Spring Boot 后面是最莫名其妙的等待。
   *    （`registry.start` 本来就不走队列，这里用的正是它。）
   * 3. **没有 module / 入口点 / 预计端口**，只有一个递增的终端号。
   *
   * ⚠️ 每条命令都是一个**新 shell**，不是持久会话：`cd` 不会留到下一句。
   *    要换目录得写 `cd x && cmd`。真做持久会话要上 pty，那是另一件事。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param command - 用户敲的整行命令。
   * @returns 启动结果（失败时 `reason` 是给人看的中文）。
   */
  @Remote
  async exec(workspaceFileScope: WorkspaceFileScope, command: string): Promise<StartRunResult> {
    const root = workspaceRootOf(workspaceFileScope)
    const line = command.trim()
    if (line === '') return { ok: false, reason: 'the command is empty' }
    // 终端里跑的命令不受"一个 label 只能有一条"的限制（同一个命令连跑两次
    // 是常态），所以编号必须唯一 —— 见 nextTerminalLabel
    const label = this.nextTerminalLabel(line)
    // ★ 终端路径的工具链注入（和 spawn 同一套合并顺序）：用户在 devtools 终端
    //   里敲的 `mvn` / `java` 必须和运行配置用的是同一套 JDK/Maven。
    const { project, workspace } = await this.workspaceToolchainFor(root)
    const request: StartRunRequest = {
      label,
      kind: 'custom',
      module: '',
      terminal: true,
      command: line,
      // `wrapArgv` 会在这个数组外面再包一层 `sh -c 'echo $$; exec "$@"'`，
      // 所以这里给的 shell 就是**真正执行命令的那个进程**，pid 也就是它
      argv: [loginShell(), '-lc', line],
      cwd: root,
      env: await this.environmentOf(root, workspace.resolved, project),
    }
    const result = this.registry.start(this.ctx, request, this.defaults())
    this.log.info(
      `terminal exec label=${label} ok=${String(result.ok)} ` +
        `${result.ok ? `id=${result.run?.id ?? '?'}` : `reason=${result.reason ?? '?'}`} cmd=${line}`,
    )
    return result
  }

  /**
   * 给终端命令取一个不重名的 label（`3: pnpm test`）。
   *
   * ⚠️ 三条都是踩出来的：
   *
   * 1. **不能"数一数有几条终端再 +1"**：历史记录会被 `prune()` 清掉，
   *    清完之后编号会**退回去**，新终端就和一条还活着的旧终端撞名 ——
   *    而 `RunRegistry.refuse()` 正是按 label 挡重复的，撞名的后果是新命令
   *    被直接拒掉（用户看到"已经在运行了"，可他明明是在开新终端）。
   * 2. **也不能只避开"活着的"编号**：`echo hi` 这种命令一秒就结束了，
   *    下一条命令会拿到同一个号，下拉列表里就出现两个「1: …」（实测踩到）。
   *    VSCode 的编号是**单调递增**的，这里照做。
   * 3. 号从历史里的最大值往后接，所以宿主重启后不会重头开始。
   * @param command - 命令原文（只用来做标题）。
   * @returns 形如 `1: pnpm test`。
   */
  private nextTerminalLabel(command: string): string {
    if (this.terminalSeq === undefined) {
      let max = 0
      for (const record of this.registry.list()) {
        if (record.terminal !== true) continue
        const match = /^(\d+): /.exec(record.label)
        if (match !== null) max = Math.max(max, Number(match[1]))
      }
      this.terminalSeq = max
    }
    this.terminalSeq += 1
    // 标题取第一行并截断：粘贴进来的多行命令不该把下拉列表撑爆
    const firstLine = command.split('\n', 1)[0] ?? command
    const title = firstLine.length > 60 ? `${firstLine.slice(0, 57)}…` : firstLine
    return `${String(this.terminalSeq)}: ${title}`
  }

  /**
  // ───────────────────── v3：运行配置（一等公民） ─────────────────────
  //
  // 这一组端点是"启动管理"的**唯一主体**：界面读它、gutter 写它、AI 也能读写它。
  // 旧「启动列表」只剩只读迁移源（`launch/legacy-plan.ts`），不再有扫描树。
  //
  // ★ 客户端只传**锚点 / 配置**，命令永远由宿主算（`launch/materialize.ts`）。

  /**
   * 这个工作区的运行配置。
   *
   * 第一次读时顺手做一次旧「启动列表」迁移（幂等，见 `LaunchConfigRegistry`）——
   * 用户升级后不会看到"我原来那几项不见了"。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @returns 文档（配置列表 + 更新时间）。
   */
  @Remote
  async launchList(workspaceFileScope: WorkspaceFileScope): Promise<LaunchConfigFile> {
    const root = workspaceRootOf(workspaceFileScope)
    await refreshDomainOf(this.ctx, this.domain, this.log, root)
    const legacy = this.legacyPlans?.find(root)
    const migrated =
      legacy === undefined
        ? 0
        : await this.launch.migrateFromPlan(root, legacy, Date.now(), [])
    if (migrated > 0) this.log.info(`runs: launchList migrated=${String(migrated)} old launch-list entries (${root})`)
    const file = this.launch.get(root)
    /*
     * ★ ADR-0014 / D3：列表返回**启动归一化之后**的形状 + 宿主解析的配置能力。
     *   和 `launchRun` 是同一份归一化 / 同一个纯函数 —— 同一条配置不会在
     *   "配置列表看到的"与"启动时真正执行的"之间出现两种说法。
     */
    const configs = await Promise.all(file.configs.map((config) => this.launchConfigViewOf(root, config)))
    return { ...file, configs }
  }

  /**
   * 一条运行配置的**视图**：启动归一化之后的形状 + 配置能力（ADR-0014）。
   *
   * `launchList` 用它；客户端四个面（gutter / 会话工具栏 / 运行条 / 配置行）
   * 之后只读 `config.capability`，不再自己按 `run.via` 推导。
   * @param root - 工作区根。
   * @param config - 存储形状的配置。
   * @returns 视图（能力对每条配置都存在）。
   */
  private async launchConfigViewOf(root: string, config: LaunchConfig): Promise<LaunchConfig> {
    const normalized = await this.normalizedLaunchConfig(root, config)
    return { ...normalized, capability: this.configCapability(normalized) }
  }

  /**
   * 按宿主唯一的一份启动归一化整理配置（列表与启动共用）。
   *
   * 归一化失败（兜底配置但模板没有兜底）或语言插件的 argv 钩子抛异常时，**不抛**
   * —— 列表照常返回，能力解析会把这条判成「不可用 + 原因」，宿主日志留 warn。
   * @param root - 工作区根。
   * @param config - 存储形状的配置。
   * @returns 归一化之后的配置；失败时原样返回。
   */
  private async normalizedLaunchConfig(root: string, config: LaunchConfig): Promise<LaunchConfig> {
    try {
      const result = await applyFallbackMode({
        config,
        runType: this.domain.runType(config.kind),
        fallback: this.domain.runTypeFallback(config.kind),
        // ★ 票 13：兜底 argv 优先由**兜底 via**（构建工具适配器）提供，模板只声明走哪条。
        via: this.fallbackViaOf(config.kind),
        resolveToolchainCommand: (via) => this.fallbackToolchainCommand(root, via),
        root,
        platform: process.platform,
      })
      if (result.ok) return result.config
      this.log.warn(`runs: launch normalization failed for ${config.id}: ${result.reason}`)
      return config
    } catch (cause) {
      this.log.warn(`runs: launch normalization crashed for ${config.id}: ${String(cause)}`)
      return config
    }
  }

  /**
   * 一条配置的「配置能力」（ADR-0014：宿主唯一判据）。
   *
   * 列表与启动前校验（`launchRun` 的 debug/dev 闸门）共用它 —— 不再各自判 `via`。
   * @param config - **归一化之后**的配置。
   * @returns 运行 / 调试 / 热更新三项能力。
   */
  private configCapability(config: LaunchConfig): ConfigCapability {
    return capabilityOfConfig(config, this.domain)
  }

  /**
   * 兜底 via 的执行策略登记（票 13：兜底 argv 由它提供）。
   *
   * ★ 取的是**模板声明的** `fallback.via`，不是存储里的 `config.run.via`：客户端
   *   勾选兜底保存时，draft 里的 `via` 可能还是模板默认的 `java`；按存储 via 找
   *   会找不到 Maven 适配器的 `fallbackArguments`，把正常保存误判成"没人提供命令"。
   * @param kind - 运行配置模板 id。
   * @returns 兜底 via 的登记；模板不支持兜底时 undefined。
   */
  private fallbackViaOf(kind: string): LaunchViaRegistration | undefined {
    const fallback = this.domain.runTypeFallback(kind)
    return fallback === undefined ? undefined : this.domain.via(fallback.via)
  }

  /**
   * 兜底 via 的构建工具命令（按**工作区工具链**解析；票 09）。
   *
   * 只查注册规格（Maven / Gradle 各自的四层解析在规格里），不复制核心的
   * 环境 / 版本探测：这里要的就是"该跑哪个可执行文件"。
   * @param root - 工作区根。
   * @param kind - 兜底 via id（= 工具链规格的 kind）。
   * @returns 命令路径；没有注册规格 / 解析不出时 undefined。
   */
  private async fallbackToolchainCommand(root: string, kind: string): Promise<string | undefined> {
    const gateway = roleGatewayOf(this.ctx)
    const view = toolchainProviderViewsOf(this.ctx).find((item) => item.kind === kind)
    if (gateway === undefined || view === undefined) return undefined
    try {
      const project = await readProjectConfig(this.ctx.fs as ProjectConfigFs<FsTarget>, root, {
        platform: process.platform,
        pathExists: (absolutePath) => this.probeFs().exists(absolutePath),
      })
      const resolved = await gateway.toolchainResolve(
        view.providerId,
        toolchainV2RequestForOf(await this.globalSettingsValues(), this.projectToolchainOf(project), root, kind),
      )
      const path = resolved?.path.trim() ?? ''
      return path === '' ? undefined : path
    } catch {
      return undefined
    }
  }

  /**
   * 建 / 改一条运行配置。
   *
   * 校验放在这里而不是 UI：配置会落盘、跨会话存在，也是 AI 能写的对象。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param draft - 配置（`id` 为空 = 新建）。
   * @returns 写好的配置。
   */
  @Remote
  async launchSave(workspaceFileScope: WorkspaceFileScope, draft: LaunchConfig): Promise<LaunchConfig> {
    const root = workspaceRootOf(workspaceFileScope)
    await refreshDomainOf(this.ctx, this.domain, this.log, root)
    const normalized: LaunchConfig = {
      ...configFromDraft(draft, Date.now()),
      id: draft.id,
      ...(draft.anchor === undefined ? {} : { anchor: draft.anchor }),
      // ★ 表单新增字段（configFromDraft 只认它认识的）：启动方式与高级热更新策略
      //   必须原样进配置，否则"选了兜底保存后又是 java"。
      ...(draft.fallback === true ? { fallback: true } : {}),
      ...(draft.devStrategy === undefined ? {} : { devStrategy: draft.devStrategy }),
    }
    // ★ 票 09：先按 runType 声明的「启动方式」归一化（默认 java / 显式兜底 mvn），
    //   再校验。旧配置没有 fallback 字段 → 一律走默认 java（不隐式回退 mvn）。
    const withMode = await applyFallbackMode({
      config: normalized,
      runType: this.domain.runType(normalized.kind),
      fallback: this.domain.runTypeFallback(normalized.kind),
      // ★ 票 13：兜底 argv 优先由兜底 via 注册的 fallbackArguments 生成
      //   （UI 勾兜底时 draft 的 run.via 可能还是 java，不能按它找）。
      via: this.fallbackViaOf(normalized.kind),
      resolveToolchainCommand: (via) => this.fallbackToolchainCommand(root, via),
      root,
      platform: process.platform,
    })
    if (!withMode.ok) throw new Error(withMode.reason)
    const finalConfig = withMode.config
    // 校验集中在 `launch/validate.ts`（纯函数、单测覆盖）：配置会落盘、跨会话
    // 存在，也是 AI 能写的对象 —— 只在前端挡等于"手改 / AI 写 / 旧版本存的"全都能进来。
    const invalid = validateLaunchConfig(finalConfig, this.domain)
    if (invalid !== undefined) throw new Error(invalid)

    const saved = await this.launch.save(root, finalConfig)
    this.log.info(
      `runs: launchSave id=${saved.id} name=${saved.name} via=${saved.run.via} ` +
        `module=${saved.run.module ?? ''} argv=${saved.run.argv.join(' ')}`,
    )
    // 与 `launchList` / `launchDelete` 同形：客户端会把这条直接并进本地列表。
    return this.launchConfigViewOf(root, saved)
  }

  /**
   * 删一条运行配置（在跑的 run 不受影响 —— 它们是两条命）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param id - 配置 id。
   * @returns 删后的文档。
   */
  @Remote
  async launchDelete(workspaceFileScope: WorkspaceFileScope, id: string): Promise<LaunchConfigFile> {
    const root = workspaceRootOf(workspaceFileScope)
    await refreshDomainOf(this.ctx, this.domain, this.log, root)
    const file = await this.launch.remove(root, id)
    this.log.info(`runs: launchDelete id=${id} remaining=${String(file.configs.length)}`)
    /*
     * ★ 返回**视图**（启动归一化 + 配置能力），与 `launchList` 同形。
     *
     * 客户端把删之后的文档直接套进本地列表、不再重拉（`launch-store` 的
     * `applyFile`）。回原样快照会让剩下每一条配置都丢掉 `capability`，界面于是
     * 把它们全判成「运行组件需要升级」——一次删除把整个列表的能力抹掉。
     */
    const configs = await Promise.all(file.configs.map((config) => this.launchConfigViewOf(root, config)))
    return { ...file, configs }
  }

  /**
   * ★ gutter ▶ 点一下：**有就复用、没有就建一条并保存**。
   *
   * 宿主自己读磁盘文件、自己算 argv —— 客户端只说"哪个文件的哪一处"。
   * 这就是文档 §4.2 的"首次点击即创建并保存配置"，也是反幻觉那条线。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param request - 锚点请求。
   * @returns 配置（可能带 `reused`）。
   */
  @Remote
  async launchCreateFromAnchor(
    workspaceFileScope: WorkspaceFileScope,
    request: LaunchAnchorRequest,
  ): Promise<LaunchAnchorResult> {
    const root = workspaceRootOf(workspaceFileScope)
    await refreshDomainOf(this.ctx, this.domain, this.log, root)
    const file = request.file.replaceAll('\\', '/').replace(/^\.\//, '')
    if (file === '') return { reason: 'the request does not name a file' }
    const badFile = unsafeCwdReason(file)
    if (badFile !== undefined) return { reason: badFile }

    const text = await readFileIfPresent(this.ctx.fs as FsLike<FsTarget>, root, file)
    if (text === undefined) {
      return { reason: `${file} cannot be read (it may have been deleted or renamed)` }
    }

    // ★ 票 12：锚点生成走**语言插件**（core 只保留与语言无关的 package.json 脚本）。
    //   core 的职责只剩：读磁盘文本 → 按 want/匹配找 provider → 调 materialize →
    //   填 id/去重/落盘。
    let config: LaunchConfig
    if (request.want === 'npm-script') {
      const facts = await this.npmAnchorFacts(root, file, text)
      const result = materializeAnchor({ ...request, file }, facts)
      if (!result.ok) {
        this.log.info(`runs: launchCreateFromAnchor refused file=${file} reason=${result.reason}`)
        return { reason: result.reason }
      }
      config = result.config
    } else {
      const anchor = this.domain.anchorFor(file, request.want)
      if (anchor === undefined) {
        const reason = `no installed language plugin handles "${request.want}" run anchors (install the matching language plugin)`
        this.log.info(`runs: launchCreateFromAnchor refused file=${file} reason=${reason}`)
        return { reason }
      }
      /*
       * ★ 票 10：语言插件的锚点改走构建端口 —— 核心解析「这个工作区归哪个构建工具
       *   管」，把窄端口交给插件；插件不再自己读构建文件判断「在不在项目里」。
       *   没有构建工具时省略（插件退回单文件运行 / 给可读拒绝）。
       */
      const build = await this.resolveBuildPortFor(root)
      const result = await this.domain.materialize(anchor, {
        root,
        file,
        want: request.want,
        text,
        ...(request.mainClass === undefined ? {} : { mainClass: request.mainClass }),
        ...(request.script === undefined ? {} : { script: request.script }),
        platform: process.platform,
        now: Date.now(),
        ...(build === undefined ? {} : { build: build.port }),
      })
      if (!result.ok) {
        this.log.info(`runs: launchCreateFromAnchor refused file=${file} reason=${result.reason}`)
        return { reason: result.reason }
      }
      config = result.config
    }
    const adopted = await this.launch.adopt(root, config)
    /*
     * ★ ADR-0012 回归：复用到的可能是 ADR-0012 之前建的 `via:'java'` 配置 ——
     *   同一个锚点今天该产出的是单文件直跑。刚算出来的 `config` 就是答案，
     *   直接交给自愈（不再读一遍文件、不再材质化一次）；形状本来就一致时
     *   一个字节都不碰。
     */
    /*
     * ★ 票 18 follow-up：同一个锚点可以有**两种模板**（`package.json` 的 dev 脚本
     *   曾经是 `npm-script`，现在是 Vue 的 `vue-dev`）。复用只看锚点身份，所以旧
     *   配置会被原样交出，永远没有「调试」。
     *
     *   规则：复用到的配置**模板不同** → 用新材料化的形状原地升级（保留 id /
     *   名字 / 用户字段），下次打开菜单就是新模板的能力；形状都没变时一个字节
     *   都不碰。via 变化的旧自愈（ADR-0012）保持原样。
     */
    let current = adopted.config
    if (adopted.reused) {
      if (adopted.config.kind !== config.kind) {
        current = await this.upgradeLaunchShape(root, adopted.config, config)
      } else if (adopted.config.run.via !== config.run.via) {
        current = await this.repairStaleLaunchConfig(root, adopted.config, { ok: true, config })
      }
    }
    this.log.info(
      `runs: launchCreateFromAnchor file=${file} id=${current.id} reused=${String(adopted.reused)} ` +
        `argv=${current.run.argv.join(' ')}`,
    )
    return { config: await this.launchConfigViewOf(root, current), reused: adopted.reused }
  }

  /**
   * 同锚点、不同模板：把已保存的配置**原地升级**成新模板的形状。
   *
   * 只换「锚点材质化决定」的字段（模板、命令、锚点、端口），以及空着的 cwd；
   * 名字、参数、env、工具链这些用户字段原样保留。id 不变，所以历史 run 记录、
   * 服务成员身份都跟着走。
   *
   * @param root - 工作区根。
   * @param existing - 复用到的那条旧配置。
   * @param fresh - 这次刚材质化出来的配置。
   * @returns 升级后的配置（已落盘；落盘失败只记 warn，这一次照新形状用）。
   */
  private async upgradeLaunchShape(
    root: string,
    existing: LaunchConfig,
    fresh: LaunchConfig,
  ): Promise<LaunchConfig> {
    const anchor = fresh.anchor ?? existing.anchor
    const healed: LaunchConfig = {
      ...existing,
      kind: fresh.kind,
      run: fresh.run,
      ...(anchor === undefined ? {} : { anchor }),
      ...(existing.cwd.trim() === '' ? { cwd: fresh.cwd } : {}),
      ...(fresh.port === undefined ? {} : { port: fresh.port }),
      updatedAt: new Date().toISOString(),
    }
    try {
      await this.launch.save(root, healed)
    } catch (cause) {
      this.log.warn(
        `runs: could not save upgraded launch configuration ${existing.id}: ${cause instanceof Error ? cause.message : String(cause)}`,
      )
    }
    this.log.info(
      `runs: upgraded launch configuration ${existing.id} (${existing.anchor?.file ?? ''}): ` +
        `kind ${existing.kind} -> ${fresh.kind}`,
    )
    return healed
  }

  /**
   * 跑一条配置（或按它调试）。
   *
   * 执行分两条：`via: 'java'` 走开发模式（`java -cp`，可热更/调试），其余走
   * 现成的 `RunRegistry`。工具链在这里解析并注入 —— 运行、终端、将来的 jdtls
   * 共用同一份解析结果，避免"运行用 21、终端用 17"。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param id - 配置 id。
   * @param mode - **请求侧**启动模式（`run` / `debug` / `dev`；`dev` = 双轨期的
   *   legacy 热更新启动）。落盘记录只会有 `run` / `debug`，映射见 {@link recordModeOf}。
   * @returns 启动结果。
   */
  @Remote
  async launchRun(
    workspaceFileScope: WorkspaceFileScope,
    id: string,
    mode: LaunchRequestMode,
    origin?: RunOrigin,
  ): Promise<StartRunResult> {
    const root = workspaceRootOf(workspaceFileScope)
    await refreshDomainOf(this.ctx, this.domain, this.log, root)
    /*
     * ADR-0006：来源缺省是 `run-config` —— 这个端点本身就是"按运行配置启动"，
     * 老客户端不传也不会把来源显示成 unknown。真正的入口（gutter / 服务窗口 /
     * AI）由客户端传更精确的值。
     */
    const resolvedOrigin: RunOrigin = origin ?? { source: 'run-config' }
    // 票 05：请求模式 → 落盘模式。`dev` 不会进记录（热更新是运行态能力）。
    const recordMode = recordModeOf(mode)
    const stored = this.launch.find(root, id)
    if (stored === undefined) {
      return this.refusedLaunch(
        root,
        `There is no run configuration with id "${id}" in this workspace.`,
        CONFIGURATION_FAILURE,
      )
    }
    /*
     * ★ ADR-0012 回归：先给旧配置自愈一次形状（无构建工具的工作区里的
     *   `via:'java'` 配置换成单文件直跑）。
     *
     * 自愈可能连 `kind` 一起换（锚点材质化的产物）：后面的模板 / 兜底查找必须用
     * **修好之后**的 kind，否则会拿旧模板的规则把刚换的 via 又归一回去。
     */
    const current = await this.repairStaleLaunchConfig(root, stored)
    // 票 09：旧配置（无 fallback 字段）在启动时归一到默认 java；显式兜底才用 mvn。
    const normalized = await applyFallbackMode({
      config: current,
      runType: this.domain.runType(current.kind),
      fallback: this.domain.runTypeFallback(current.kind),
      // ★ 票 13：兜底 argv 优先由兜底 via 注册的 fallbackArguments 生成（Maven 适配器）。
      via: this.fallbackViaOf(current.kind),
      resolveToolchainCommand: (via) => this.fallbackToolchainCommand(root, via),
      root,
      platform: process.platform,
    })
    if (!normalized.ok) return this.refusedLaunch(root, normalized.reason, CONFIGURATION_FAILURE)
    const config = normalized.config
    /*
     * ★ ADR-0014 / 票 01：调试 / 热更新的准入读**宿主解析的配置能力**，不再自己
     *   判 `via`。这份能力和 `launchList` 给客户端的是同一份 —— 客户端禁用按钮
     *   与宿主拒绝请求不会再出现两种结论。
     */
    if (mode !== 'run') {
      const capability = this.configCapability(config)
      const item = mode === 'debug' ? capability.debug : capability.dev
      if (!item.ok) {
        const subject = mode === 'debug' ? 'Debugging' : 'Hot reload'
        this.log.info(`runs: launchRun refused (${mode} unavailable) id=${config.id} code=${item.code}`)
        return this.refusedLaunch(root, unavailableReason(item, subject), CONFIGURATION_FAILURE)
      }
    }

    /*
     * ★ 票 15：浏览器调试目标（`vue-dev`）。
     *
     * 调试启动与普通运行**同一条 spawn 路径**（dev server 照常起），只是不起
     * JDWP / inspector：调试目标是页面。页面地址只认运行配置的 expected port
     * —— 从 argv / 日志猜端口会把「连错页面」变成静默错误；没有端口就明确拒绝。
     */
    const runType = this.domain.runType(config.kind)
    const browserTarget = mode === 'debug' && runType?.debugTarget === 'browser'
    let browserUrl: string | undefined
    if (browserTarget) {
      const resolvedTarget = browserDebugTargetOf(config)
      if (!resolvedTarget.ok) {
        return this.refusedLaunch(root, resolvedTarget.reason, CONFIGURATION_FAILURE)
      }
      browserUrl = resolvedTarget.url
      this.log.info(`runs: browser debug launch id=${config.id} url=${browserUrl}`)
    }

    /*
     * ★ 票 20：dev server 已经由「运行」跑着时，再点「调试」**不要再起一条**
     *   （maxInstances=1 会拒绝，或起第二条撞端口 —— 用户实测"我自己启动的就是
     *   不行"）。直接把这个调试目标挂到已活实例上，后续 attach 走同一条链路。
     */
    if (browserTarget && browserUrl !== undefined) {
      const live = this.liveRunOfConfig(root, config.id)
      if (live !== undefined) {
        this.log.info(
          `runs: browser debug attach to running instance id=${config.id} run=${live.id} url=${browserUrl}`,
        )
        const result: StartRunResult = { ok: true, run: live }
        this.registerBrowserDebugTarget(root, browserUrl, config, result)
        return result
      }
    }

    // ★ 工具链按工作区解析（项目配置参与），运行配置的 ref 再叠最前面
    const { project, workspace } = await this.workspaceToolchainFor(root)
    const resolved = resolveToolchain(workspace.registry, config.toolchain)
    const env = await this.environmentOf(root, resolved, project, config.env)
    /*
     * ★ 单文件调试（ADR-0012 延伸）：spawn 类执行策略没有 dev loop，调试参数只能
     *   由 `resolveArgv` 在启动时拼进命令行。JDWP 端口必须在写 argv 时就定死
     *   （`address=0` 拿不回真实端口），所以宿主先选好一个空闲端口交下去。
     *
     * 浏览器目标不拼调试参数（页面由适配器接管），所以不选端口。
     */
    let spawnDebugPort: number | undefined
    if (mode === 'debug' && !browserTarget && this.domain.viaMode(config.run.via) === 'spawn') {
      try {
        spawnDebugPort = await findFreePort(this.config.devJdwpPort)
      } catch (cause) {
        return this.refusedLaunch(
          root,
          cause instanceof Error ? cause.message : String(cause),
          CONFIGURATION_FAILURE,
        )
      }
      this.log.info(`runs: debug launch id=${config.id} debugPort=${String(spawnDebugPort)}`)
    }
    /*
     * ★ ADR-0012：`via: 'source'` 这类策略的 argv 在启动时才算（可执行文件路径
     *   来自工具链）。先补命令行，再交给 `buildLaunch` —— 纯函数分派保持原样。
     */
    const commanded = await this.resolveLaunchCommand(root, config, {
      mode: mode === 'debug' ? 'debug' : 'run',
      ...(spawnDebugPort === undefined ? {} : { debugPort: spawnDebugPort }),
    })
    if (!commanded.ok) {
      /*
       * 票 10：缺运行时组件（例如 Python 的托管 debugpy 装不上）走工具链阶段，
       * 不说成「配置无效」—— 用户改配置也没有用。其余仍归配置。
       * `reason` 可能带安装工具的输出尾巴，按与子进程同一份 env 脱敏。
       */
      return this.refusedLaunch(
        root,
        commanded.reason,
        commanded.kind === 'toolchain' ? TOOLCHAIN_FAILURE : CONFIGURATION_FAILURE,
        {},
        env,
      )
    }
    const built = buildLaunch(commanded.config, { baseEnv: env, languages: this.domain })
    const toolchainLine = describeToolchain(resolved)
    this.log.info(
      `runs: launchRun id=${config.id} name=${config.name} via=${config.run.via} ` +
        `toolchain=${toolchainLine === '' ? '(none)' : toolchainLine}`,
    )
    if (!built.ok) {
      return this.refusedLaunch(root, built.reason, CONFIGURATION_FAILURE, { failure: built.failure })
    }
    for (const warning of built.warnings) this.log.warn(`runs: ${config.name}: ${warning}`)

    /*
     * ★ 票 01（环境 v2）：**运行期唯一那句话**。
     *
     * 缺 JDK / 缺 Maven / 路径无效 / 版本不够，都在这里一次性判完：不启动进程，
     * 返回结构化缺口（`issue`），客户端据此渲染一行本地化原因 + 「打开环境设置」。
     * 文案不在这里拼 —— 宿主只给 code 与参数，人话归客户端。
     */
    const spawnArgv = built.mode === 'spawn' ? built.request.argv : []
    const needs = launchToolchainNeeds({
      via: config.run.via,
      mode: built.mode,
      argv: spawnArgv,
      platform: process.platform,
    })
    // 项目自带的 wrapper：结构化判据（条目自己标了 `wrapper`），不靠 label 字符串。
    const projectWrapper = workspace.registry.list('maven').find((entry) => entry.wrapper === true)?.path
    const gradleWrapper = workspace.registry.list('gradle').find((entry) => entry.wrapper === true)?.path
    const issue = toolchainIssueForLaunch({
      needs,
      resolved,
      mvnw: projectWrapper,
      gradlew: gradleWrapper,
      // 只有这次运行真的要用 JDK 时才读构建描述文件（版本比较只对 JDK 做）。
      expectedJava: needs.jdk ? await this.javaRequirementFor(root) : undefined,
      usable: await this.toolchainUsableOf(root, resolved),
    })
    if (issue !== undefined) {
      this.log.warn(`runs: launchRun refused (${issue.code} ${issue.kind}): ${config.name}`)
      // 票 02：`issue` 与新 `failure.issue` 并存一个版本（旧客户端只认前者）。
      return this.refusedLaunch(root, describeToolchainIssue(issue), TOOLCHAIN_FAILURE, { issue })
    }

    /*
     * ★ 启动前准备（Before-launch preparation / IDEA BeforeRunTask）。
     *
     * 放在工具链缺件检查之后：准备步骤多半就要跑 mvn/npm，缺件时先给"没装工具链"
     * 那句更基础的话，别让用户先看到一条编译失败。本轮只接 spawn 分支（spec
     * §兼容性：dev 分支还牵着 initialLog/plan 缓存/JDI 挂载）。
     */
    let preparedLog: string | undefined
    if (built.mode === 'spawn') {
      const prepared = await this.prepareLaunch(root, config, env)
      if (!prepared.ok) {
        // ★ 票 08：`reason` 可能内嵌编译输出（旧插件把输出塞进 reason 当兜底），
        //   宿主日志与失败出口都要脱敏。
        this.log.info(
          `runs: launchRun refused (before-launch failed) id=${config.id}: ${redactText(prepared.reason, env)}`,
        )
        return this.refusedLaunch(root, prepared.reason, PREPARE_FAILURE, { failure: prepared.failure }, env)
      }
      preparedLog = prepared.initialLog
    }

    if (built.mode === 'dev') {
      // ★ 票 11：这条运行类型的 dev loop 必须由语言插件注册过；没有就明确拒绝。
      const registration = this.domain.devLoopForRunType(config.kind)
      if (registration === undefined) {
        return this.refusedLaunch(
          root,
          `run configuration type "${config.kind}" has no registered dev loop (install the language plugin that provides it)`,
          CONFIGURATION_FAILURE,
        )
      }
      // ★ 票 10 返工：普通 Play（请求模式 `run`）**只起进程**（插件解析 classpath
      //   后 spawn java，不挂编译 watcher / 不自动重载）。
      //   票 05：请求模式 `dev`（legacy 热更新启动）才走 dev loop 的 start，但
      //   **落盘记录仍是 `run`** —— 热更新由 loop 写上的 `dev` 状态表达。
      if (mode === 'run') {
        const started = await this.startPlainJava(root, registration, built.request, config.id)
        // 只有配置显式要求时才进入自动 attach；默认启动不碰这条路径。
        const withHotReload =
          config.autoHotReload === true && started.ok
            ? await this.autoAttachHotReload(workspaceFileScope, config, started)
            : started
        return this.withMode(this.withOrigin(withHotReload, resolvedOrigin), recordMode)
      }
      // 票 10：运行配置里的高级热更新策略（JBR/JRebel 互斥）随启动请求下发。
      return this.withMode(
        this.withOrigin(
          await this.startDev(
            root,
            registration,
            {
              ...(config.devStrategy === undefined ? {} : { devStrategy: config.devStrategy }),
              ...built.request,
              ...(mode === 'debug' ? { debug: true } : {}),
            },
            config.id,
          ),
          resolvedOrigin,
        ),
        recordMode,
      )
    }
    const started = await this.start(workspaceFileScope, {
      ...built.request,
      mode: recordMode,
      origin: resolvedOrigin,
      // 票 04 的通道：准备步骤的日志块进实例日志开头；没有步骤时字段不存在。
      ...(preparedLog === undefined ? {} : { initialLog: preparedLog }),
    })
    if (!started.ok) {
      /*
       * ★ 票 02：spawn 失败也带结构化失败。但**带现有实例**的拒绝（同一配置已在跑）
       *   是既有语义（客户端 reveal 现有实例 + 行错误标记），不是一次新的启动失败
       *   —— 不覆盖 overlay，也不改写失败形状。
       */
      if (started.run !== undefined) {
        return this.withMode(this.withOrigin(started, resolvedOrigin), recordMode)
      }
      return this.withMode(
        this.withOrigin(
          this.refusedLaunch(root, started.reason, SPAWN_FAILURE, { failure: started.failure }, env),
          resolvedOrigin,
        ),
        recordMode,
      )
    }
    // 启动成功：最近一次失败尝试的诊断不能挂在新进程上（spec §4.6）。
    this.clearFailureDiagnostics(root)
    // 单文件调试：把端点/源码目录/语言登记成调试目标，并像 dev 调试一样自动 attach
    // （`suspend=y` 的 JVM 正停在 main 之前，attach 晚了会像"断点没命中"）。
    if (spawnDebugPort !== undefined) {
      this.registerSpawnDebugTarget(root, tcpDebugEndpoint(spawnDebugPort), config, started)
    } else if (browserUrl !== undefined) {
      // 浏览器目标不自动 attach：适配器要先确认页面可达再启动托管 Chrome，
      // 客户端在启动成功后自己调 `debugAttach`（与进程目标同一条入口）。
      this.registerBrowserDebugTarget(root, browserUrl, config, started)
    }
    return this.withMode(this.withOrigin(started, resolvedOrigin), recordMode)
  }

  /**
   * 登记一次 spawn 类调试启动的目标，并让宿主自动 attach。
   *
   * 为什么宿主主动 attach：调试启动是 `suspend=y`，JVM 停在 main 之前；等用户/
   * 客户端点开调试面板再连，中间任何一次误操作都会让应用"看起来没启动"。
   * 自动 attach 与 dev 调试（{@link attachDebugOnDevStart}）同一条路。
   *
   * @param root - 工作区根。
   * @param endpoint - 本次启动定死的调试端点（JDWP 监听地址）。
   * @param config - 这条运行配置（锚点文件决定源码目录与语言）。
   * @param result - 启动结果（没有 run 时什么都不做）。
   */
  private registerSpawnDebugTarget(
    root: string,
    endpoint: DebugEndpoint,
    config: LaunchConfig,
    result: StartRunResult,
  ): void {
    const runId = result.run?.id
    if (!result.ok || runId === undefined) return
    /*
     * 同一工作区只保留一个调试会话（JDWP 单连接）：上一次调试可能还挂在旧
     * 进程上，先显式 dispose，避免 `ensureDebugSession` 复用一条已死的连接。
     */
    const previous = this.debugSessions.get(root)
    if (previous !== undefined) {
      previous.dispose()
      this.debugSessions.delete(root)
    }
    const file = config.anchor?.file ?? ''
    const modules = [file === '' ? '' : dirOf(file)]
    /*
     * 语言由锚点文件推出（`java` 扩展名 → `java`）。推不出不是错误：目标仍然
     * 登记着，打开会话时给一句「不知道这是哪门语言」的可读原因，而不是在这里
     * 静默丢掉目标。
     */
    const languageId = this.domain.languageOf(file)
    this.spawnDebugTargets.set(root, { kind: 'process', runId, endpoint, modules, languageId })
    this.watchDebugRunStop(root, runId)
    this.log.info(
      `runs: spawn debug target runId=${runId} endpoint=${describeDebugEndpoint(endpoint)} ` +
        `modules=${modules.join(',') || '(root)'} language=${languageId ?? '(unknown)'}`,
    )
    void this.attachDebugOnSpawn(root, endpoint, runId)
  }

  /**
   * 登记一次**浏览器**调试启动的目标（票 15）。
   *
   * 与 {@link registerSpawnDebugTarget} 的区别只有目标形态：dev server 已经按
   * 普通运行启动，调试目标是页面。这里不自动 attach —— 适配器要先等页面可达
   * 再启动托管 Chrome（`connectBrowser` 的页面发现只有一次机会），客户端在启动
   * 成功后调 `debugAttach`，失败时用户可重试。
   *
   * @param root - 工作区根。
   * @param url - 页面地址（由运行配置的 expected port 推出）。
   * @param config - 这条运行配置（锚点文件决定语言）。
   * @param result - 启动结果（没有 run 时什么都不做）。
   */
  private registerBrowserDebugTarget(
    root: string,
    url: string,
    config: LaunchConfig,
    result: StartRunResult,
  ): void {
    const runId = result.run?.id
    if (!result.ok || runId === undefined) return
    const previous = this.debugSessions.get(root)
    if (previous !== undefined) {
      previous.dispose()
      this.debugSessions.delete(root)
    }
    /*
     * 语言：锚点文件（有的话）优先；没有锚点时唯一浏览器适配器可以替它回答。
     * 多于一个浏览器适配器 / 一个都没有时留 undefined，打开会话给可读错误。
     */
    const file = config.anchor?.file ?? ''
    const languageId = this.domain.languageOf(file) ?? this.uniqueBrowserDebugLanguage()
    this.spawnDebugTargets.set(root, { kind: 'browser', runId, url, cwd: config.cwd ?? '', languageId })
    this.watchDebugRunStop(root, runId)
    this.log.info(
      `runs: browser debug target runId=${runId} url=${url} language=${languageId ?? '(unknown)'}`,
    )
  }

  /**
   * 某条运行配置当前**活着的**实例（没有时 undefined）。
   *
   * 浏览器调试要用它判断「dev server 已经在跑」：这时不重起进程，只把调试目标
   * 挂到现有实例上（票 20）。
   *
   * @param root - 工作区根。
   * @param configId - 运行配置 id。
   * @returns 活着的运行记录。
   */
  private liveRunOfConfig(root: string, configId: string): RunRecord | undefined {
    void root
    return this.registry
      .list()
      .find((record) => record.configId === configId && isLiveRun(record) && record.status === 'running')
  }

  /**
   * 唯一的浏览器调试适配器声明的语言（没有 / 多个时 undefined）。
   *
   * 浏览器运行配置可以没有锚点文件（用户手填命令 + 端口），这时没法按扩展名推
   * 语言；只装了一个浏览器适配器（Vue）时它就是答案。多个时不猜 —— 打开会话
   * 会给出可读的「不知道语言」错误。
   *
   * @returns 语言 id 或 undefined。
   */
  private uniqueBrowserDebugLanguage(): string | undefined {
    const adapters = this.domain.debugAdapters()
    const languages = [
      ...new Set(
        adapters
          .filter((adapter) => adapter.targetKinds.includes('browser'))
          .flatMap((adapter) => adapter.languages),
      ),
    ]
    return languages.length === 1 ? languages[0] : undefined
  }

  /**
   * run 真的结束后收掉调试会话并清掉目标。
   *
   * ⚠️ 必须用 `onStopped` 而**不是** `onSettle`：`settled` 的语义是"让出启动
   *    槽位"，`running` 也算落定（见 `orchestrator.ts` 的 §7.2）。用 onSettle
   *    会在应用打出**第一行日志**、状态从 starting 变 running 的那一瞬间触发 ——
   *    调试启动时目标正停在断点上，这一收就把 JDI 桥杀了，而 JDWP 的语义是
   *    "调试器断开 → VM 恢复运行"：用户看到的就是"点一下跳过，应用自己跑完，
   *    控制台只剩 transport error 202 / VM_DEAD(112)"（真机事故）。浏览器后端
   *    同理：dev server 退出后会话必须一起收，否则 dispose 不到 Chrome。
   *
   * @param root - 工作区根。
   * @param runId - 这次调试的 run id。
   */
  private watchDebugRunStop(root: string, runId: string): void {
    this.registry.get(runId)?.onStopped(() => {
      const target = this.spawnDebugTargets.get(root)
      if (target?.runId !== runId) return
      this.spawnDebugTargets.delete(root)
      const session = this.debugSessions.get(root)
      if (session === undefined) return
      // 落定前记下阶段：paused 说明是"调试器先断了、JVM 才跑完"，running 才是正常跑完。
      const phase = session.snapshot().phase
      session.dispose()
      this.debugSessions.delete(root)
      this.log.info(`runs: debug session closed (run ${runId} stopped; phase=${phase})`)
    })
  }

  /**
   * spawn 类调试启动的自动 attach：进程活着就反复尝试，直到调试器连上。
   *
   * 与 {@link attachDebugOnDevStart} 同一条策略（**不要**先 TCP 探测：JDWP 单连接、
   * 断开即 resume，探测会把 `suspend=y` 的 JVM 放跑），只是"还在不在"的判据从
   * dev 状态换成 run 记录。
   *
   * @param root - 工作区根。
   * @param endpoint - 调试端点。
   * @param runId - 这次调试的 run id（被替换/退出就放弃）。
   */
  private async attachDebugOnSpawn(root: string, endpoint: DebugEndpoint, runId: string): Promise<void> {
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      const target = this.spawnDebugTargets.get(root)
      if (target === undefined || target.runId !== runId) return
      const status = this.registry.get(runId)?.record.status
      if (status === undefined || status === 'stopped' || status === 'failed') return
      if (this.debugSessions.get(root) !== undefined) return
      try {
        const session = await this.ensureDebugSession(root)
        this.log.info(
          `debug auto-attach ok endpoint=${describeDebugEndpoint(endpoint)} phase=${session.snapshot().phase}`,
        )
        return
      } catch (cause) {
        this.log.debug(`debug auto-attach retry: ${cause instanceof Error ? cause.message : String(cause)}`)
      }
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    this.log.info(`debug auto-attach gave up: ${describeDebugEndpoint(endpoint)} never became reachable`)
  }

  /**
   * 把来源补到**已经造出来**的 run 上（ADR-0006）。
   *
   * `via: 'java'` 的普通/调试启动经过语言插件的 dev loop，`DevStartRequest` 没有
   * 来源字段；实例是先造后补的。这里统一补写，让所有启动路径的来源一致。
   * 失败 / 没有实例时原样返回（不吞错误）。
   * @param result - 启动结果。
   * @param origin - 本次启动的来源。
   * @returns 补好来源的结果（可能换成带 origin 的新快照）。
   */
  private withOrigin(result: StartRunResult, origin: RunOrigin): StartRunResult {
    const runId = result.run?.id
    if (runId === undefined) return result
    const updated = this.registry.setOrigin(runId, origin)
    return updated === undefined ? result : { ...result, run: updated }
  }

  /**
   * 把**落盘启动模式**补到已经造出来的 run 上（票 05）。
   *
   * 和 {@link withOrigin} 同一个理由：`via: 'java'` 的调试启动经过语言插件的
   * dev loop，`DevRunRequest` 没有模式字段，实例先造后补。补写会触发
   * `runs/live` 推一帧（指纹含 mode），客户端的路由因此拿到正确的窗口。
   *
   * @param result - 启动结果。
   * @param mode - 落盘模式（`run` / `debug`；由 {@link recordModeOf} 映射得到）。
   * @returns 带正确 mode 的结果（失败 / 没有实例时原样返回）。
   */
  private withMode(result: StartRunResult, mode: RunMode): StartRunResult {
    const runId = result.run?.id
    if (runId === undefined) return result
    const updated = this.registry.setMode(runId, mode)
    return updated === undefined ? result : { ...result, run: updated }
  }

  /**
   * 普通启动成功后按配置自动挂上热更新（`config.autoHotReload === true`）。
   *
   * 只在普通运行（mode `run`）调用；调试启动本身已经走 dev loop 并带 dev 会话，
   * 不需要、也不能再次 attach。热更新是进程的运行态能力：attach 失败不会杀掉
   * 已启动的进程，也不会阻塞启动成功，只把可读结果放进 `hotReload` 并记日志。
   * 启动成功后记录已带 `dev` 时，回填到返回的 run 快照，保证 Agent 与 UI 看到
   * 的“是否已开启热更新”与实例一致。
   *
   * @param scope - 工作区作用域（devAttach 按它解析 root）。
   * @param config - 归一化后的运行配置。
   * @param result - 启动结果。
   * @returns 带 `hotReload`（若请求自动）和最新 run 快照的结果。
   */
  private async autoAttachHotReload(
    scope: WorkspaceFileScope,
    config: LaunchConfig,
    result: StartRunResult,
  ): Promise<StartRunResult> {
    if (!result.ok || result.run === undefined || config.autoHotReload !== true) return result
    if (result.run.mode === 'debug') return result
    const runId = result.run.id
    let attached: DevAttachResult
    try {
      attached = await this.devAttach(scope, runId)
    } catch (cause) {
      attached = {
        ok: false,
        reason: `Could not attach hot reload automatically: ${cause instanceof Error ? cause.message : String(cause)}`,
      }
    }
    if (attached.ok) {
      this.log.info(`dev auto attach id=${runId} config=${config.id} phase=${attached.state?.phase ?? '?'}`)
    } else {
      this.log.warn(
        `dev auto attach failed id=${runId} config=${config.id} code=${attached.code ?? '?'} reason=${attached.reason ?? '?'} ` +
          '(the run keeps running; hot reload can be attached manually)',
      )
    }
    const updated = this.registry.get(runId)?.snapshot()
    return {
      ...result,
      ...(updated === undefined ? {} : { run: updated }),
      hotReload: attached,
    }
  }

  // ───────────────────── 启动失败（RunFailure / 诊断 overlay，票 02） ─────────────────────
  //
  // spec §4.3 / §4.6：5 个接缝的失败统一在这里归一并写进内存态 overlay。
  // 语言插件只产数据；「最近一次失败尝试携带的诊断」由核心持有并并入
  // `languageServiceDiagnostics` —— Problems / 编辑器对所有语言零额外接线。

  /**
   * 记一次启动失败的诊断（spec §4.6）。
   *
   * 只保留**最近一次**失败尝试：带诊断 → 覆盖；不带诊断 → 清空（旧的不能冒充
   * 新状态）。成功路径由 {@link clearFailureDiagnostics} 负责。
   *
   * @param root - 工作区根（绝对）。
   * @param failure - 归一化后的失败事实（可 undefined）。
   */
  private recordFailureDiagnostics(root: string, failure: RunFailure | undefined): void {
    if (failure === undefined) {
      this.lastFailureDiagnostics.clear(root)
      return
    }
    this.lastFailureDiagnostics.record(root, failure)
  }

  /**
   * 启动成功：清掉该工作区的失败诊断 overlay（上一轮诊断不能挂在新进程上）。
   * @param root - 工作区根。
   */
  private clearFailureDiagnostics(root: string): void {
    this.lastFailureDiagnostics.clear(root)
  }

  /**
   * 一次启动被拒的**唯一出口**：归一化 `RunFailure` + 写 overlay + 保留旧字段。
   *
   * 为什么收成一个方法：`launchRun` 有十几条拒绝路径，每条都手写一遍
   * 「normalize + record + 拼返回体」迟早漏掉一处（漏掉的那条就是 UI 上永远
   * 没有结构化原因的失败）。阶段由调用方通过 `fallback` 给出（接缝语义）。
   *
   * @param root - 工作区根（overlay 按它索引）。
   * @param reason - 旧字段（社区插件 / 旧客户端读它；可 undefined）。
   * @param fallback - 该接缝的兜底阶段 / 核心码。
   * @param input - 插件给的结构化失败 / 工具链缺口（可省略）。
   * @returns `{ ok: false, reason?, issue?, failure }`。
   */
  private refusedLaunch(
    root: string,
    reason: string | undefined,
    fallback: RunFailureFallback,
    input: Omit<RunFailureInput, 'reason'> = {},
    env?: SecretEnv,
  ): StartRunResult {
    /*
     * ★ 票 08（spec §4.2）：失败出口统一脱敏。`logTail` / `message` / 旧 `reason`
     *   都是构建 / 安装工具的原始输出，可能带 env 秘密、代理 URL、registry token；
     *   它们会直达失败控制台、Problems 与 AI 工具。规则复用语言服务既有实现
     *   （`language-service/redact.ts`），不在这里另写一套。
     *
     * `env` 是**与随后 spawn 的子进程同一份**的生效环境（调用方在拿得到时传）：
     * 早期配置失败没有子进程、也没有秘密来源，缺席时保持原文。
     */
    const redact = createFailureRedactor(env)
    const redactedReason = redact === undefined || reason === undefined ? reason : redact(reason)
    const redactedStructured =
      redact === undefined || input.failure === undefined ? input.failure : redactRunFailure(input.failure, redact)
    const failure = normalizeRunFailure(
      {
        ...input,
        ...(redactedStructured === undefined ? {} : { failure: redactedStructured }),
        ...(redactedReason === undefined ? {} : { reason: redactedReason }),
      },
      fallback,
    )
    this.recordFailureDiagnostics(root, failure)
    return {
      ok: false,
      ...(redactedReason === undefined ? {} : { reason: redactedReason }),
      ...(input.issue === undefined ? {} : { issue: input.issue }),
      failure,
    }
  }

  // ───────────────────── 项目配置端点（ADR-0004 / 票 03） ─────────────────────
  //
  // 03 只做存储与解析；弹窗（07）与运行配置对话框（01）消费这两个端点。
  // ⚠️ 读**永远**返回（坏 JSON 也是一条 diagnosis），写**失败才抛** —— 和
  //    `project-config.ts` 的取舍一致。

  /**
   * 这个工作区的项目配置（弹窗初值 + 诊断）。
   *
   * 缺失文件是正常状态（`exists: false`：用全局设置），不是错误。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @returns 配置 + 诊断。
   */
  @Remote
  async projectConfig(workspaceFileScope: WorkspaceFileScope): Promise<ProjectConfigView> {
    const { project } = await this.workspaceToolchainFor(workspaceRootOf(workspaceFileScope))
    return await this.projectConfigViewOf(project)
  }

  // ── 工作区作用域端点（B7-04）：项目配置按工作区，不依赖会话 ──
  //
  // 为什么需要：工作区右键菜单可能**没有会话**（用户刚注册工作区、还没在里面
  // 开对话）。session 作用域端点要靠 `ctx.sessions.list` 的 cwd 反解 sessionId，
  // 无会话就直接失败；而项目配置本来就是 `<root>/.dshremote/project.json`。
  //
  // ⚠️ 安全边界：`root` 来自客户端，**收绝对路径 = 任意路径读写**。三个端点共用
  //   `validatedWorkspaceRoot()`：绝对路径、不含 `..`、存在且是目录、规范化
  //   （realpath）后配置路径仍在 root 内（拒绝 `.dshremote` 软链指向 root 外）。

  /**
   * 读一个**工作区**的项目配置（不需要会话）。
   * @param root - 工作区绝对根（客户端传，宿主校验）。
   * @returns 配置视图（坏 JSON 也返回诊断，不抛）。
   */
  @Remote
  async projectConfigAt(root: string): Promise<ProjectConfigView> {
    const workspaceRoot = await this.validatedWorkspaceRoot(root)
    const { project } = await this.workspaceToolchainFor(workspaceRoot)
    return await this.projectConfigViewOf(project)
  }

  /**
   * 写一个**工作区**的项目配置（不需要会话；原子写 + 校验）。
   * @param root - 工作区绝对根。
   * @param config - 新配置。
   * @returns 磁盘上生效的那份。
   */
  @Remote
  async projectConfigSaveAt(root: string, config: ProjectConfig): Promise<ProjectConfigView> {
    const workspaceRoot = await this.validatedWorkspaceRoot(root)
    return this.saveProjectConfigFor(workspaceRoot, config)
  }

  /**
   * 一个**工作区**可选/生效的工具链（不需要会话）。
   * @param root - 工作区绝对根。
   * @returns 条目 + 默认解析 + 一行人话。
   */
  @Remote
  async launchToolchainsAt(root: string): Promise<WorkspaceToolchainsView> {
    const workspaceRoot = await this.validatedWorkspaceRoot(root)
    return this.toolchainsViewFor(workspaceRoot)
  }

  /**
   * 写项目配置（原子写；写之前校验）。
   *
   * 写失败（非法 env 名 / 没有写权限 / 路径不可写）**抛错**，错误消息可直接
   * 显示给用户 —— 弹窗不能"点了确定但没保存"。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param config - 新配置。
   * @returns 磁盘上生效的那份（含 `missing-path` 诊断）。
   */
  @Remote
  async projectConfigSave(
    workspaceFileScope: WorkspaceFileScope,
    config: ProjectConfig,
  ): Promise<ProjectConfigView> {
    return this.saveProjectConfigFor(workspaceRootOf(workspaceFileScope), config)
  }

  /**
   * 项目配置的**唯一写入实现**（session / workspace 两个端点共用）。
   * @param root - 工作区绝对根。
   * @param config - 新配置。
   * @returns 磁盘上生效的那份。
   */
  private async saveProjectConfigFor(root: string, config: ProjectConfig): Promise<ProjectConfigView> {
    const probe = this.probeFs()
    const saved = await writeProjectConfig(this.ctx.fs as ProjectConfigFs<FsTarget>, root, config, {
      pathExists: (absolutePath: string) => probe.exists(absolutePath),
      platform: process.platform,
    })
    this.reportProjectDiagnostics(root, saved)
    this.log.info(
      `runs: projectConfigSave ${saved.path} exists=${String(saved.exists)} diagnostics=${String(saved.diagnostics.length)}`,
    )
    return await this.projectConfigViewOf(saved)
  }

  /**
   * 项目配置读结果 → 端点返回体。
   *
   * 附带语言服务设置的**生效值**（项目 > 全局 > 内置；票 05）：客户端不重实现
   * ADR-0021 的优先级，只显示来源徽标。没有注册服务时省略该字段。
   * @param project - 读结果。
   * @returns 视图。
   */
  private async projectConfigViewOf(project: ProjectConfigRead): Promise<ProjectConfigView> {
    return {
      path: project.path,
      exists: project.exists,
      config: project.config,
      diagnostics: project.diagnostics,
    }
  }

  /**
   * 校验客户端给的工作区根（B7-04 的**安全边界**）。
   *
   * 收绝对路径意味着"任意路径读写"，所以逐条挡：
   * 1. 非空、绝对路径、不含 `..` 段；
   * 2. 存在且是**目录**（不存在就报错，绝不顺手创建 `.dshremote`）；
   * 3. 规范化（fs.resolve 会 realpath）后，`<root>/.dshremote/project.json` 仍
   *    在 root 内 —— 拒绝 `.dshremote` 是软链、指向 root 外的情况。
   * @param raw - 客户端给的根。
   * @returns 规范化后的绝对根。
   */
  private async validatedWorkspaceRoot(raw: string): Promise<string> {
    const trimmed = raw.trim()
    if (trimmed === '') throw new Error('The workspace root is required.')
    if (!path.isAbsolute(trimmed)) throw new Error('The workspace root must be an absolute path.')
    if (trimmed.replaceAll('\\', '/').split('/').includes('..')) {
      throw new Error('The workspace root must not contain ".." segments.')
    }
    const fs = this.ctx.fs as FsLike<FsTarget> & {
      processPath(target: FsTarget): string
      contains(parent: FsTarget, child: FsTarget): boolean
    }
    let target: FsTarget
    try {
      target = await fs.resolve(trimmed, { cwd: homeDir() })
    } catch (cause) {
      throw new Error(`The workspace root cannot be resolved: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
    const info = await fs.stat(target).catch(() => undefined)
    if (info === undefined) throw new Error('The workspace root does not exist.')
    if (info.type !== 'directory') throw new Error('The workspace root is not a directory.')
    const canonical = fs.processPath(target)
    /*
     * 配置路径的包含性：`.dshremote` 可能是软链。`resolve` 会 realpath（跟随
     * 链接），所以这里检查最终目标是否还在 root 里。文件还不存在时 resolve
     * 可能失败 —— 那说明路径就是 root 下的字面路径，按 root 内的常规路径放行。
     */
    try {
      const configTarget = await fs.resolve(`${canonical.replace(/[/\\]+$/u, '')}/${PROJECT_CONFIG_FILE}`, { cwd: homeDir() })
      if (!fs.contains(target, configTarget)) {
        throw new Error('The project configuration path escapes the workspace root (symbolic link?).')
      }
    } catch (cause) {
      if (cause instanceof Error && cause.message.includes('escapes the workspace root')) throw cause
      // 文件不存在时 resolve 失败：路径仍在 root 内（字面拼接），继续。
    }
    return canonical
  }

  /**
   * 这个工作区可选/生效的工具链（`launchToolchains`；运行配置对话框的 JDK 下拉用）。
   *
   * 条目顺序 = 优先级顺序（项目配置 → 全局设置 → 项目自带 wrapper）；`resolved`
   * 是没有任何运行配置覆盖时的默认值（都是 id，运行配置里存的就是它）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @returns 条目 + 默认解析 + 一行人话。
   */
  @Remote
  async launchToolchains(workspaceFileScope: WorkspaceFileScope): Promise<WorkspaceToolchainsView> {
    return this.toolchainsViewFor(workspaceRootOf(workspaceFileScope))
  }

  /**
   * 工具链视图的**唯一实现**（session / workspace 两个端点共用）。
   * @param root - 工作区绝对根。
   * @returns 条目 + 默认解析 + 一行人话。
   */
  private async toolchainsViewFor(root: string): Promise<WorkspaceToolchainsView> {
    const { project, workspace } = await this.workspaceToolchainFor(root)
    const entries: WorkspaceToolchainEntry[] = []
    for (const entry of workspace.registry.list()) {
      entries.push({
        id: entry.id,
        kind: entry.kind,
        path: entry.path,
        source: entry.source,
        ...(entry.label === undefined ? {} : { label: entry.label }),
        ...(entry.version === undefined ? {} : { version: entry.version }),
        ...(entry.wrapper === true ? { wrapper: true } : {}),
      })
    }
    const resolved = workspace.resolved
    return {
      resolved: {
        ...(resolved.jdk === undefined ? {} : { jdk: resolved.jdk.id }),
        ...(resolved.maven === undefined ? {} : { maven: resolved.maven.id }),
        ...(resolved.gradle === undefined ? {} : { gradle: resolved.gradle.id }),
        ...(resolved.node === undefined ? {} : { node: resolved.node.id }),
        ...(resolved.packageManager === undefined ? {} : { packageManager: resolved.packageManager }),
      },
      entries,
      line: describeToolchain(resolved),
      diagnostics: project.diagnostics.map((item) => item.message),
    }
  }

  // ───────────────── 票 06：Maven 内置下载 ─────────────────
  //
  // 下载是**显式动作**，不是隐式副作用：用户点「下载 Maven」才发生，可取消、
  // 可重试、幂等（已装直接跳过）。候选枚举已随 `toolchain-explicit` 票 05/06
  // 删除（设置页不要"检测"，解析只剩显式三层）。

  /**
   * **安装一种工具链**（通用端点；票 01）。
   *
   * 核心只按 `kind` 查注册规格，把工作区环境 / 安装目录 / 项目配置交给规格的
   * `install`：下载源、校验、解压、自检全是规格自己的事，核心不认识任何具体
   * 工具链的语义（ADR-0018）。
   * @param workspaceFileScope - 网关解析出的 workspace root（自检环境从这里解析）。
   * @param kind - 工具链种类（规格声明的稳定字符串，如 `maven` / `gradle`）。
   * @param options - 版本 / 是否强制覆盖（由规格解释）。
   * @param signal - 取消信号（下载 / 解压 / 自检都应响应）。
   * @returns 规格的安装结果（成功/跳过/取消/失败都由规格定义）。
   */
  @Remote
  async toolchainInstall(
    workspaceFileScope: WorkspaceFileScope,
    kind: string,
    options?: ToolchainInstallOptions,
    signal?: AbortSignal,
  ): Promise<ToolchainInstallResult> {
    return this.installToolchainFor(workspaceRootOf(workspaceFileScope), kind, options, signal)
  }

  /**
   * **下载并安装 Maven**（票 06 / ADR-0008；票 14 实现搬进 Maven 工具链规格）。
   *
   * 端点名字与返回体**逐字段不变**（客户端调用等价）：核心只查注册规格、把
   * `install` 结果（`value` / `version` / `stage` / 规格给的 `details`）映射成既有
   * `MavenInstallResult`。没有注册规格（没装 lang-java）→ 可读失败，不抛。
   * @param workspaceFileScope - 网关解析出的 workspace root（自检 JDK 从这里解析）。
   * @param options - 版本（3.9.x）与是否强制覆盖。
   * @param signal - 取消信号（下载 / 解压 / 自检都响应）。
   * @returns 安装结果（成功/跳过/取消/失败都带可读原因与下一步）。
   */
  @Remote
  async mavenInstall(
    workspaceFileScope: WorkspaceFileScope,
    options?: MavenInstallOptions,
    signal?: AbortSignal,
  ): Promise<MavenInstallResult> {
    const root = workspaceRootOf(workspaceFileScope)
    const spec = this.toolchainSpec('maven')
    if (spec?.install === undefined) {
      const reason =
        'This runs host has no Maven toolchain plugin registered, so it cannot download Maven.'
      const hint = 'Install the Java language plugin (dsh-ide-lang-java) and retry.'
      this.log.warn(`runs: mavenInstall refused (no Maven toolchain spec): ${reason}`)
      return { ok: false, plan: 'error', stage: 'plan', reason, hint }
    }
    const mapped = mavenInstallResultOf(await this.installToolchainFor(root, 'maven', options, signal))
    if (mapped.ok) {
      this.log.info(
        `runs: mavenInstall ok plan=${mapped.plan} version=${mapped.version ?? '?'} ` +
          `source=${mapped.source ?? 'installed'} root=${mapped.root ?? '?'}`,
      )
    } else if (mapped.cancelled === true) {
      this.log.info('runs: mavenInstall cancelled')
    } else {
      this.log.warn(`runs: mavenInstall failed stage=${mapped.stage ?? '?'} reason=${mapped.reason ?? '?'}`)
    }
    return mapped
  }

  /**
   * 通用的工具链安装实现（两个端点共用）。
   *
   * 做法与既有 `mavenInstall` 完全一致：自检环境 = 运行/终端同一套（含选定 JDK
   * 的 `JAVA_HOME` 与 PATH 前置），安装目录来自核心的全局工具链目录。
   * @param root - 工作区根。
   * @param kind - 工具链种类。
   * @param options - 版本 / 强制覆盖。
   * @param signal - 取消信号。
   * @returns 规格的安装结果；没有注册规格时可读失败（不抛）。
   */
  private async installToolchainFor(
    root: string,
    kind: string,
    options: ToolchainInstallOptions | undefined,
    signal?: AbortSignal,
  ): Promise<ToolchainInstallResult> {
    const spec = this.toolchainSpec(kind)
    if (spec?.install === undefined) {
      const reason = `This runs host has no ${kind} toolchain plugin registered, so it cannot install it.`
      const hint = `Install the plugin that provides the "${kind}" toolchain and retry.`
      this.log.warn(`runs: toolchainInstall refused (no ${kind} toolchain spec): ${reason}`)
      return { ok: false, reason, hint, stage: 'plan', details: { plan: 'error', stage: 'plan' } }
    }
    const { project, workspace } = await this.workspaceToolchainFor(root)
    const env = await this.environmentOf(root, workspace.resolved, project)
    const installContext: ToolchainInstallContext = {
      root,
      platform: process.platform,
      env,
      projectToolchain: this.projectToolchainOf(project),
      toolchainRoot: this.toolchainRoot(),
    }
    return spec.install(
      {
        ...(options?.version === undefined ? {} : { version: options.version }),
        ...(options?.force === undefined ? {} : { force: options.force }),
      },
      installContext,
      signal,
    )
  }

  /**
   * 已装语言插件注册的运行配置模板（客户端表单据此显示「启动方式」选择）。
   *
   * ★ 不按 kind 写死：只有模板声明了 `fallback` 才有 `fallbackVia`。
   * @returns 模板视图（按 id 排序）。
   */
  @Remote
  async launchRunTypes(): Promise<RunTypeView[]> {
    await refreshDomainOf(this.ctx, this.domain, this.log, process.cwd())
    return this.domain.listRunTypes().map((runType) => {
      // 可热更新 = 走 dev 策略（via mode dev）或有注册的 dev loop。
      const devCapable =
        this.domain.viaMode(runType.via) === 'dev' ||
        this.domain.devLoopForRunType(runType.id) !== undefined
      const kind = runType.toolchainKind?.trim()
      const spec = kind === undefined || typeof this.toolchainSpec !== 'function' ? undefined : this.toolchainSpec(kind)
      return runTypeViewOf(runType, {
        devCapable,
        ...(spec === undefined ? {} : { toolchainLabel: spec.label }),
      })
    })
  }

  /**
   * 造 **package.json 锚点** materialize 需要的外部事实。
   *
   * ⚠️ Java 锚点的模块/主类事实现在由语言插件自己读（票 12）；这里只剩与语言无关的
   * 包管理器推断。只在用户点 gutter 时跑，不是热路径。
   * @param root - 工作区根（绝对）。
   * @param file - 锚点文件（工作区相对）。
   * @param text - 文件文本（宿主自己读的）。
   * @returns 事实。
   */
  private async npmAnchorFacts(root: string, file: string, text: string): Promise<AnchorFacts> {
    const fs = this.ctx.fs as FsLike<FsTarget>
    const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : ''
    /* 全局设置 `node.packageManager` 只作为**没有锁文件时的兜底**；项目自己的
     * packageManager 字段/锁文件永远优先（票 11）。 */
    const configured = ((await this.globalSettingsValues())['node.packageManager'] ?? '').trim()
    const fallback = configured === 'npm' || configured === 'pnpm' || configured === 'yarn' ? configured : 'npm'
    const packageManager = detectPackageManager(
      await readFileIfPresent(fs, root, dir === '' ? 'package.json' : `${dir}/package.json`),
      (await listDirIfPresent(fs, root, dir)).map((entry) => entry.name),
      fallback,
    )
    const packageName = packageNameOf(await readFileIfPresent(fs, root, dir === '' ? 'package.json' : `${dir}/package.json`))

    return {
      text,
      packageManager,
      ...(packageName === undefined ? {} : { packageName }),
      now: Date.now(),
    }
  }

  /**
   * 给 jdtls 定位用的 fs 探测（**绝对路径**，不依赖工作区根）。
   *
   * jdtls 定位与工作区文件探测共用同一份判据，避免两套实现导致的分歧。
   * @returns 探测能力。
   */
  private probeFs(): {
    exists(path: string): Promise<boolean>
    isFile(path: string): Promise<boolean>
    listDir(path: string): Promise<readonly string[]>
  } {
    const fs = this.ctx.fs as FsLike<FsTarget>
    return {
      exists: async (path: string): Promise<boolean> => {
        try {
          const info = await fs.stat(await fs.resolve(path, { cwd: homeDir() }))
          return info !== undefined
        } catch {
          return false
        }
      },
      isFile: async (path: string): Promise<boolean> => {
        try {
          const info = await fs.stat(await fs.resolve(path, { cwd: homeDir() }))
          return info !== undefined && info.type === 'file'
        } catch {
          return false
        }
      },
      listDir: async (path: string): Promise<readonly string[]> => {
        try {
          return (await fs.listDir(await fs.resolve(path, { cwd: homeDir() }))).map((entry) => entry.name)
        } catch {
          return []
        }
      },
    }
  }

  /**
   * 工作区根下的**相对路径**是否存在（绝对路径交给 {@link probeFs}）。
   *
   * 构建文件探测（旧配置自愈）用它拼路径。
   * @param root - 工作区根。
   * @param relativePath - 工作区相对路径。
   * @returns 存在时 true。
   */
  private workspaceFileExists(root: string, relativePath: string): Promise<boolean> {
    return this.probeFs().exists(`${root.replace(/[/\\]+$/u, '')}/${relativePath}`)
  }

  /**
   * 工作区根有没有**任一**已知构建描述文件。
   *
   * 自愈（`launch/stale-launch.ts`）用它区分两种「没有构建工具」：
   * - 一个构建文件都没有 → 单文件运行是合法降级（ADR-0012）；
   * - 有 `pom.xml` / `build.gradle` 但支持没装 → **不**静默按单文件跑。
   * @param root - 工作区绝对根。
   * @returns 命中任一标志文件时 true。
   */
  private async hasKnownBuildFile(root: string): Promise<boolean> {
    for (const name of BUILD_DESCRIPTOR_FILES) {
      if (await this.workspaceFileExists(root, name)) return true
    }
    return false
  }

  // ───────────────────── 工具链 / 项目配置（ADR-0004 / 票 03） ─────────────────────
  //
  // ★ 解析链：运行配置 > 项目配置 > 全局设置（不读环境变量、不扫盘）。
  //   运行配置的 ref（id）在调用点通过 `resolveToolchain(workspace.registry, ref)`
  //   叠在最前面；这里只负责"读这个工作区的项目配置 + 建登记表"。

  /**
   * 解析这个工作区归哪个 v2 构建工具管（`RoleGateway.buildDetect`），并返回适配后的
   * `BuildToolContribution` + 既有调用上下文。
   */
  private async buildToolFor(
    root: string,
  ): Promise<{ readonly contribution: BuildToolContribution; readonly ctx: BuildToolContext } | undefined> {
    const gateway = roleGatewayOf(this.ctx)
    const platform = platformViewOf(this.ctx)
    if (gateway === undefined || platform === undefined) return undefined
    const { project, workspace } = await this.workspaceToolchainFor(root)
    const env = await this.environmentOf(root, workspace.resolved, project)
    let detected: { readonly providerId?: string; readonly detected: boolean }
    try {
      detected = await gateway.buildDetect({ root, platform: process.platform, env })
    } catch (cause) {
      this.log.warn(`runs: build provider detection failed: ${cause instanceof Error ? cause.message : String(cause)}`)
      return undefined
    }
    if (!detected.detected || detected.providerId === undefined) {
      this.log.info(`runs: no build provider claims ${root}`)
      return undefined
    }
    const providerId = detected.providerId
    const provider = platform.provider?.(providerId) ?? platform.providers().find((entry) => entry.descriptor.id === providerId)
    const packId = provider?.packId ?? providerId.split('#')[0] ?? providerId
    const view: BuildProviderView = {
      providerId,
      kind: packId,
      label: provider?.descriptor.name ?? packId,
      ...(provider?.packId === undefined ? {} : { packId: provider.packId }),
    }
    const contribution = buildContributionOf(view, gateway)
    const probe = this.probeFs()
    const context: BuildToolContext = {
      root,
      platform: process.platform,
      env,
      toolchain: createToolchainPort({
        fs: this.ctx.fs as ProjectConfigFs<FsTarget>,
        root,
        platform: process.platform,
        global: { jdkPath: await this.jdkPathGlobal(), nodePath: await this.nodePathGlobal() },
        globalSettings: await this.globalSettingsValues(),
        specs: this.toolchainSpecs(),
        projectToolchain: this.projectToolchainOf(project),
        pathExists: (absolutePath: string) => probe.exists(absolutePath),
      }),
      signal: new AbortController().signal,
      log: (level, message) => {
        if (level === 'warn') this.log.warn(`runs: build tool: ${message}`)
        else this.log.info(`runs: build tool: ${message}`)
      },
    }
    return { contribution, ctx: context }
  }

  /**
   * 解析这个工作区当前归哪个构建工具管，并把它的**窄端口 + 标识**交给消费方。
   *
   * ★ 票 13：返回 `{ port, id }` —— 标识随同一次解析给出，dev 启动路径把它填进
   *   `DevStartRequest.buildTool`，不为了「知道是 maven 还是 gradle」再解析一次。
   * @param root - 工作区根（绝对路径）。
   * @returns 命中的构建端口 + 标识；没有构建工具 / 解析不出时 undefined。
   */
  private async resolveBuildPortFor(root: string): Promise<WorkspaceBuildResolution | undefined> {
    const build = await this.buildToolFor(root)
    if (build === undefined) return undefined
    // 同一份对象既是完整贡献也是窄端口（ADR-0018 第 4 条）。
    return { port: build.contribution, id: build.contribution.id }
  }

  /**
   * 读这个工作区的项目配置并解析工具链。
   *
   * **任何失败都退回全局设置**（`readProjectConfig` 不抛），所以调用点不需要
   * try/catch —— 配置坏了只是"生效的是全局那套 + 一条可读诊断"。
   *
   * ★ 票 14：核心播种 JDK / Node 之后，把**注册规格 `resolve` 的结果**投影成
   *   登记表条目一并登记（顺序即优先级）—— Maven 的解析由插件给，核心不扫盘。
   *   没有注册规格时登记表里就只有 JDK / Node。
   * @param root - 工作区根（绝对路径）。
   * @returns 项目配置读结果 + 该工作区的工具链。
   */
  private async workspaceToolchainFor(root: string): Promise<WorkspaceToolchainResolution> {
    const probe = this.probeFs()
    const project = await readProjectConfig(this.ctx.fs as ProjectConfigFs<FsTarget>, root, {
      platform: process.platform,
      pathExists: (absolutePath: string) => probe.exists(absolutePath),
    })
    /*
     * ★ 票 01（环境 v2）决策 2：解析只剩**显式三层** —— 运行配置 > 项目配置 >
     *   全局设置。这里刻意不给环境变量、不跑系统发现：用户没填就是没有，
     *   运行期那句话才永远指向同一个地方（设置里的那一行）。
     *   插件注册面给的条目（如工作区里的 `mvnw`）是**工作区事实**，不是探测，保留。
     */
    const entries = await this.pluginToolchainEntries(root, project)
    const workspace = workspaceToolchain({
      global: { jdkPath: await this.jdkPathGlobal(), nodePath: await this.nodePathGlobal() },
      project: project.config,
      ...(entries.length === 0 ? {} : { extraEntries: entries }),
    })
    this.reportProjectDiagnostics(root, project)
    return { project, workspace: await this.withExplicitJdkVersion(root, workspace) }
  }

  /**
   * 给显式解析出来的 JDK **补上版本**（票 01 决策 11：版本不符才判得出来）。
   *
   * 登记表是纯内存的，读版本只能宿主做一次（`<home>/bin/java -version`）。只在
   * 这次动作真的解析到 JDK 时才起进程；读不出来就保持"版本未知"（不误杀）。
   * @param root - 工作区根（相对路径按它展开）。
   * @param workspace - 显式三层播种出来的解析结果。
   * @returns 补过版本的解析结果。
   */
  private async withExplicitJdkVersion(root: string, workspace: WorkspaceToolchain): Promise<WorkspaceToolchain> {
    const jdk = workspace.resolved.jdk
    if (jdk === undefined || jdk.version !== undefined) return workspace
    const probe = this.probeFs()
    const validated = await validateToolchainPath({
      kind: 'jdk',
      path: jdk.path,
      platform: process.platform,
      root,
      exists: (absolutePath: string) => probe.exists(absolutePath),
    })
    if (!validated.ok || validated.version === undefined) return workspace
    return withJdkVersion(workspace, validated.version)
  }

  /**
   * 解析出来的工具链路径**能不能真跑**（票 01）：只问 fs「那个可执行文件在不在」。
   *
   * 裸命令名（`mvn`）无法在本地验证，按用户声明算可用；JDK 看 `<home>/bin/java`。
   * 结论按 kind 缓存在一次调用里 —— 一次启动只问这么几个路径。
   * @param root - 工作区根（相对路径按它展开）。
   * @param resolved - 显式三层解析出来的结果。
   * @returns 判定谓词。
   */
  private async toolchainUsableOf(
    root: string,
    resolved: Pick<ResolvedToolchain, 'jdk' | 'maven' | 'gradle'>,
  ): Promise<(kind: 'jdk' | 'maven' | 'gradle') => boolean> {
    const probe = this.probeFs()
    const verdict = new Map<'jdk' | 'maven' | 'gradle', boolean>()
    for (const kind of ['jdk', 'maven', 'gradle'] as const) {
      const entry = resolved[kind]
      if (entry === undefined) continue
      const targets = toolchainExecutablePaths(kind, entry.path, process.platform, root)
      if (targets.length === 0) {
        verdict.set(kind, true)
        continue
      }
      let usable = false
      for (const target of targets) {
        if (await probe.exists(target)) {
          usable = true
          break
        }
      }
      verdict.set(kind, usable)
    }
    return (kind) => verdict.get(kind) ?? true
  }

  /**
   * 这个工作区要求的 Java 大版本（票 01）：只读构建描述文件里的通用属性。
   *
   * 读不出来就是没有要求 —— 运行期因此不比较版本，也不猜默认值。
   * @param root - 工作区根。
   * @returns 大版本（如 `21`）；没有要求时 undefined。
   */
  private async javaRequirementFor(root: string): Promise<string | undefined> {
    const fs = this.ctx.fs as FsLike<FsTarget>
    const sources: { readonly name: string; readonly text: string }[] = []
    for (const name of BUILD_DESCRIPTOR_FILES) {
      const text = await readFileIfPresent(fs, root, name)
      if (text !== undefined) sources.push({ name, text })
    }
    return javaRequirementOf(sources)
  }

  /**
   * 全局工具链目录（产品下载的工具链装在这里；**跨工作区共享**）。
   *
   * 默认 `~/.dsh/dshIDE/toolchains`（ADR-0008 的"全局 devtools 工具链目录"）；
   * `DSH_DEVTOOLS_TOOLCHAINS` 可改成别的可写目录（离线机器 / 多盘机器）。
   * 缺省值不写进 `RunsConfig`：这是**安装位置**不是运行行为，改它不需要重启宿主。
   *
   * ★ 票 14：核心只把「安装位置」交给注册规格（`ToolchainInstallContext.toolchainRoot`），
   *   不再自己读目录里的具体工具链。
   * @returns 工具链根目录（绝对路径）。
   */
  private toolchainRoot(): string {
    const configured = process.env.DSH_DEVTOOLS_TOOLCHAINS?.trim() ?? ''
    return configured === '' ? path.join(ideHomeDirOf(homeDir()), 'toolchains') : configured
  }

  /**
   * 设置目录用规格：无 Maven/Gradle 时 Java 语言插件（v2 provider）也代表 Java 域，
   * 需让全局 JDK 设置节继续出现（v1 语言服务来源已删除）。
   */
  private catalogToolchainSpecs(): readonly ToolchainSpec[] {
    const specs = this.toolchainSpecs()
    if (specs.some((spec) => spec.domain?.id === 'java')) return specs
    const platform = platformViewOf(this.ctx)
    const hasJava =
      platform?.providers().some(
        (entry) =>
          entry.packId === 'java' ||
          entry.descriptor.languages?.includes('java') === true ||
          entry.descriptor.role === 'debug-adapter' && entry.descriptor.languages?.includes('java') === true,
      ) ?? false
    if (!hasJava) return specs
    return [
      ...specs,
      {
        kind: 'jdk',
        label: 'JDK',
        domain: { id: 'java', order: 10, label: 'domain.java', description: 'domain.java.description' },
        sectionOrder: 10,
        owner: 'dsh-ide-runs',
        settings: [{ key: 'path', label: 'toolchain.jdk.path', type: 'path' }],
        normalizePath: (raw) => raw.trim(),
        probeVersion: async () => undefined,
        resolve: async () => undefined,
        envOf: () => ({}),
      },
    ]
  }

  /** v2 工具链 provider 适配成的规格（UI 元数据内建 + 解析/探测/安装走 RoleGateway）。 */
  private toolchainSpecs(): readonly ToolchainSpec[] {
    const gateway = roleGatewayOf(this.ctx)
    if (gateway === undefined) return []
    return toolchainProviderViewsOf(this.ctx).map((view) => toolchainSpecOf(view, gateway))
  }

  /**
   * 按 kind 找工具链规格。
   * @param kind - 种类（`maven` / …）。
   * @returns 规格；没有对应 v2 provider 时 undefined。
   */
  private toolchainSpec(kind: string): ToolchainSpec | undefined {
    return this.toolchainSpecs().find((spec) => spec.kind === kind)
  }

  /**
   * 项目配置里的工具链选择 → 规格上下文的 `projectToolchain`（扁平只读投影）。
   * @param project - 项目配置读结果。
   * @returns 扁平键值（空对象 = 没配）。
   */
  private projectToolchainOf(project: ProjectConfigRead): Readonly<Record<string, string>> {
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(project.config.toolchain ?? {})) {
      if (typeof value === 'string' && value.trim() !== '') out[key] = value
    }
    return out
  }

  /**
   * 造规格上下文（所有 `resolve` 调用共用同一份事实）。
   *
   * 上下文里**没有进程环境**：解析只剩显式三层（`toolchain-explicit` 决策 2）。
   * @param root - 工作区根。
   * @param project - 项目配置读结果。
   * @param kind - 工具链种类（决定取哪一段全局设置）。
   * @returns 规格上下文。
   */
  private async toolchainContextFor(
    root: string,
    project: ProjectConfigRead,
    kind: string,
  ): Promise<{
    readonly root: string
    readonly platform: string
    readonly projectToolchain: Readonly<Record<string, string>>
    readonly settings: Readonly<Record<string, string>>
  }> {
    const values = await this.globalSettingsValues()
    const prefix = `${kind}.`
    const settings: Record<string, string> = {}
    for (const [key, value] of Object.entries(values)) {
      if (key.startsWith(prefix)) settings[key.slice(prefix.length)] = value
    }
    return {
      root,
      platform: process.platform,
      projectToolchain: this.projectToolchainOf(project),
      settings,
    }
  }

  /**
   * 注册规格的**解析结果** → 登记表条目（顺序即优先级）。
   *
   * 核心不解释具体种类：`kind` 是规格自己声明的字符串，解析值原样登记。
   * 项目自带的 wrapper 由规格标 `wrapper: true`（工作区事实），运行期据此区分
   * "项目给的答案"与"用户填的路径"。没有注册规格 = 空（登记表里只有 JDK / Node）。
   * @param root - 工作区根。
   * @param project - 项目配置读结果（项目里的选择参与规格解析）。
   * @returns 条目。
   */
  private async pluginToolchainEntries(
    root: string,
    project: ProjectConfigRead,
  ): Promise<readonly ToolchainEntry[]> {
    const entries: ToolchainEntry[] = []
    const gateway = roleGatewayOf(this.ctx)
    if (gateway === undefined) return entries
    for (const view of toolchainProviderViewsOf(this.ctx)) {
      // JDK 仍由核心自己的解析链登记；其它 kind（含 Node）由 v2 toolchain provider 解析。
      if (view.kind === 'jdk') continue
      let resolved: { readonly path: string; readonly version?: string } | undefined
      try {
        resolved = await gateway.toolchainResolve(
          view.providerId,
          toolchainV2RequestForOf(await this.globalSettingsValues(), this.projectToolchainOf(project), root, view.kind),
        )
      } catch (cause) {
        this.log.warn(`runs: toolchain "${view.kind}" resolve failed: ${String(cause)}`)
        continue
      }
      if (resolved === undefined || resolved.path.trim() === '') continue
      const wrapper = /(?:[/\\])(?:mvnw(?:\.cmd)?|gradlew(?:\.bat)?)$/iu.test(resolved.path.trim())
      entries.push({
        id: toolchainId(view.kind as ToolchainKind, resolved.path),
        kind: view.kind as ToolchainKind,
        path: resolved.path,
        source: wrapper ? 'detected' : 'manual',
        label: wrapper ? 'project wrapper' : 'toolchain provider',
        ...(resolved.version === undefined ? {} : { version: resolved.version }),
        ...(wrapper ? { wrapper: true } : {}),
      })
    }
    return entries
  }

  /**
   * 把插件工具链规格推导出的环境变量合进基础 env（按注册顺序叠加）。
   *
   * ★ 票 14：Maven 的 `MAVEN_HOME` / PATH 前置由规格的 `envOf` 产出，核心不再
   *   认识这些键。JDK / Node 仍由 {@link workspaceEnv} 在之后统一注入（批次 3）。
   * @param root - 工作区根。
   * @param project - 项目配置读结果。
   * @param base - 已合并的基础环境。
   * @returns 合并后的环境变量。
   */
  private async pluginToolchainEnv(
    root: string,
    project: ProjectConfigRead,
    base: Readonly<Record<string, string>>,
  ): Promise<Record<string, string>> {
    let env: Record<string, string> = { ...base }
    const gateway = roleGatewayOf(this.ctx)
    if (gateway === undefined) return env
    for (const view of toolchainProviderViewsOf(this.ctx)) {
      if (view.kind === 'jdk') continue
      let resolved: { readonly path: string; readonly env?: Readonly<Record<string, string>> } | undefined
      try {
        resolved = await gateway.toolchainResolve(
          view.providerId,
          toolchainV2RequestForOf(await this.globalSettingsValues(), this.projectToolchainOf(project), root, view.kind),
        )
      } catch (cause) {
        this.log.debug(`runs: toolchain "${view.kind}" resolve failed: ${String(cause)}`)
        continue
      }
      if (resolved === undefined) continue
      env = mergeToolchainProviderEnv(env, resolved.env, process.platform)
    }
    return env
  }

  /**
   * **认领这个工作区**的构建工具可执行文件（dev loop 的 `DevToolchain.buildTool`）。
   *
   * 只问 `kind` 对应的那一个规格（`kind` = 构建贡献的 id）。多个适配器并存时
   * 「第一个解析成功的规格」是错的：Gradle 规格即使没有 wrapper 也会退回 PATH
   * 名字，Maven 项目因此会拿到 `gradle.bat`。解析不到就省略，由语言插件退回 PATH。
   * @param root - 工作区根。
   * @param project - 项目配置读结果。
   * @param kind - 认领该工作区的构建工具 id（= 工具链规格的 `kind`）。
   * @returns 可执行文件路径；没有该规格 / 解析不到时 undefined。
   */
  private async pluginBuildToolExecutable(
    root: string,
    project: ProjectConfigRead,
    kind: string,
  ): Promise<string | undefined> {
    const gateway = roleGatewayOf(this.ctx)
    const view = toolchainProviderViewsOf(this.ctx).find((item) => item.kind === kind)
    if (gateway === undefined || view === undefined) return undefined
    try {
      const resolved = await gateway.toolchainResolve(
        view.providerId,
        toolchainV2RequestForOf(await this.globalSettingsValues(), this.projectToolchainOf(project), root, kind),
      )
      return resolved?.path
    } catch {
      // 解析失败只影响「用哪个命令」；插件会退回 PATH。
      return undefined
    }
  }

  /**
   * **通用能力面**给语言插件用：这个工作区解析出的工具链环境（票 14 / D-B4-3）。
   *
   * Maven 工具窗搬进 `dsh-ide-lang-java` 之后，它跑 `mvn` 也要用同一套
   * 按工作区解析的 JAVA_HOME / PATH / 项目 env。这里只暴露**与语言无关**的
   * "给我这个工作区的环境变量"，不暴露任何 Maven 语义 —— 语言插件不复制工具链
   * 解析逻辑（「一处解析，处处注入」）。
   *
   * 不是 `@Remote`：这是宿主内部的插件间能力面，浏览器不需要直接调。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param overrides - 额外的环境变量（运行配置/调用方显式给的，最高优先级）。
   * @returns 合并后的环境变量。
   */
  async workspaceEnvironment(
    workspaceFileScope: WorkspaceFileScope,
    overrides?: Readonly<Record<string, string>>,
  ): Promise<Record<string, string>> {
    const { project, workspace } = await this.workspaceToolchainFor(workspaceRootOf(workspaceFileScope))
    return this.environmentOf(workspaceRootOf(workspaceFileScope), workspace.resolved, project, overrides)
  }

  /**
   * 解析结果 + 两层 env 覆盖 → 子进程环境变量（四个注入路径共用）。
   *
   * 合并顺序：`宿主 env < 项目 env < 规格 envOf < 核心 JAVA_HOME/PATH < 运行配置 env`。
   * @param root - 工作区根（规格 `envOf` 需要）。
   * @param resolved - 工具链解析结果（JDK / Node 由核心注入）。
   * @param project - 项目配置读结果（取 `env`）。
   * @param overrides - 运行配置的 env（最高优先级）。
   * @returns 环境变量表。
   */
  private async environmentOf(
    root: string,
    resolved: WorkspaceToolchain['resolved'],
    project: ProjectConfigRead,
    overrides?: Readonly<Record<string, string>>,
  ): Promise<Record<string, string>> {
    const merged: Record<string, string> = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) merged[key] = value
    }
    for (const [key, value] of Object.entries(project.config.env ?? {})) merged[key] = value
    /*
     * ★ 票 14：先叠插件规格推导的键（Maven 的 MAVEN_HOME / PATH 前置来自适配器），
     *   再由核心的 `workspaceEnv` 注入 JDK / Node —— 顺序与搬家前一致
     *   （JAVA_HOME 在前、MAVEN_HOME 在后；PATH 上 JDK 的 bin 优先）。
     */
    const withPlugins = await this.pluginToolchainEnv(root, project, merged)
    const env = workspaceEnv({
      resolved,
      base: withPlugins,
      ...(overrides === undefined ? {} : { overrides }),
      platform: process.platform,
    })
    /*
     * ★ 输出编码（ADR-0016）：这里产出的环境会被**直接 spawn** 的工具链命令使用
     *   （依赖树、Effective POM、下载…），它们不走 `RunInstance` 那条 choke point。
     *   叠加同一份 `utf8OutputEnv`，两条路才是同一个口径。
     */
    return { ...env, ...utf8OutputEnv(env) }
  }

  /**
   * 项目配置的诊断进日志（同样一份配置只报一次）。
   * @param root - 工作区根。
   * @param read - 读结果。
   */
  private reportProjectDiagnostics(root: string, read: ProjectConfigRead): void {
    if (read.diagnostics.length === 0) {
      this.projectConfigWarned.delete(root)
      return
    }
    const signature = read.diagnostics.map((item) => `${item.code}:${item.message}`).join('|')
    if (this.projectConfigWarned.get(root) === signature) return
    this.projectConfigWarned.set(root, signature)
    for (const item of read.diagnostics) this.log.warn(`runs: project config (${read.path}): ${item.message}`)
  }

  /** 配置里的 run 默认值。 */
  private defaults(): RunDefaults {
    return {
      logMaxBytes: this.config.logMaxBytes,
      logSpillBytes: this.config.logSpillBytes,
      graceMs: this.config.graceMs,
      maxConcurrentRuns: this.config.maxConcurrentRuns,
      middlewareReadyMs: this.config.middlewareReadyMs,
    }
  }

  /**
   * 停止一个 run（SIGTERM → 宽限 → SIGKILL，然后等整个受管范围清空）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param id - run id。
   * @returns 停止结果。
   */
  @Remote
  async stop(workspaceFileScope: WorkspaceFileScope, id: string): Promise<StopRunResult> {
    void workspaceFileScope
    const started = Date.now()
    const result = await this.registry.stop(this.ctx, id)
    this.log.info(
      `run stop id=${id} ok=${String(result.ok)} ` +
        `status=${result.run?.status ?? '?'} ms=${String(Date.now() - started)} ` +
        `${result.reason === undefined ? '' : `note=${result.reason}`}`,
    )
    return result
  }

  /**
   * 当前全部 run（活的 + 上次宿主留下的历史记录）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @returns run 列表，按开始时间倒序。
   */
  @Remote
  async list(workspaceFileScope: WorkspaceFileScope): Promise<RunRecord[]> {
    void workspaceFileScope
    return this.registry.list()
  }

  // ───────────────────────────── 调试（JDI / JDWP）─────────────────────────────

  /**
   * 连接当前工作区 dev 进程的 JDWP 端口。
   *
   * 已经有会话时直接返回快照；dev 没在跑就报错，不偷偷启动应用。
   * @param workspaceFileScope - 工作区。
   * @returns 调试快照。
   */
  @Remote
  async debugAttach(workspaceFileScope: WorkspaceFileScope): Promise<DebugState> {
    const root = workspaceRootOf(workspaceFileScope)
    /*
     * 没有可调试目标**不是错误**：调试启动的应用可能已经跑完（没设断点 /
     * 提前退出），客户端在启动成功后自动 attach 时正好撞上这种情况。返回当前
     * 状态（空 + 已记录断点）即可 —— 抛错会让用户看到一条"调试失败"提示，
     * 但那次运行本身是成功的。
     *
     * 真有目标却连不上（端口没开、JDI 桥失败）时下面的 `ensureDebugSession`
     * 照常抛，错误不被吞。
     */
    const target = await this.debugTargetOf(root)
    if (target === undefined) return this.debugStateFor(root)
    await this.ensureDebugSession(root)
    return this.debugStateFor(root)
  }

  /** 当前调试快照（没有会话时也带回已记录的断点）。 */
  @Remote
  async debugState(workspaceFileScope: WorkspaceFileScope): Promise<DebugState> {
    await this.readyForBreakpoints?.()
    const root = workspaceRootOf(workspaceFileScope)
    const state = this.debugStateFor(root)
    this.log.info(`debug state poll phase=${state.phase}`)
    return state
  }

  /**
   * 切换一个源码断点。
   *
   * ★ 不要求 dev 已经启动：先记录，等「调试」启动后 attach 时统一 apply。
   *
   * ★★ **JDI 拒绝某一行时也不删记录**，而是把 `applied: false` + 原因带回给
   *    界面（实心红点 → 空心红点 + tooltip）。这样用户能立刻知道"这个断点
   *    永远不会命中"，而不是对着一个红点干等 —— 这是最难查的一类问题。
   *
   * ★ 断点身份中立（ADR-0033 第 5 条）：这里只记录 `{ path, line }`，不读源码
   *   算类名。目标侧标识（JDI 类名 / DAP source reference）由后端在安装成功时
   *   回填到 `target`，核心只把它当不透明句柄用。
   */
  @Remote
  async debugToggleBreakpoint(
    workspaceFileScope: WorkspaceFileScope,
    relativePath: string,
    line: number,
  ): Promise<DebugState> {
    await this.readyForBreakpoints?.()
    const root = workspaceRootOf(workspaceFileScope)
    const path = relativePath.replaceAll('\\', '/')
    const key = `${path}:${String(line)}`
    const map = this.breakpointsOf(root)
    const session = this.liveDebugSession(root)
    this.log.info(
      `debug toggle path=${path} line=${String(line)} session=${session === undefined ? 'none' : session.snapshot().phase} muted=${String(this.debugMuted.get(root) === true)}`,
    )
    const existing = map.get(key)
    if (existing !== undefined) {
      map.delete(key)
      if (session !== undefined) await session.removeBreakpoint(path, line).catch(() => undefined)
      await this.persistBreakpoints?.(root)
      return this.debugStateFor(root)
    }

    map.set(key, { path, line })
    // 静音期间只记录、不装进 JVM（取消静音时按注册表统一装回去）。
    if (session !== undefined && this.debugMuted.get(root) !== true) {
      try {
        await session.applyBreakpoint(path, line)
        map.set(key, { path, line, applied: true })
      } catch (cause) {
        // 连接已经断了：先别标"未生效"（那不是用户的问题），等下次 attach 再装。
        if (!isDeadDebugConnection(cause)) {
          map.set(key, {
            path,
            line,
            applied: false,
            error: cause instanceof Error ? cause.message : String(cause),
          })
        }
      }
    }
    await this.persistBreakpoints?.(root)
    return this.debugStateFor(root)
  }

  /**
   * 修改一条已存在断点的条件 / 命中次数 / 日志消息（原地更新，不取消重建）。
   *
   * `options.condition` / `options.hitCondition` / `options.logMessage`：省略 =
   * 保持原值，`null` / 空串 = 清空，字符串 = 设置。已连接且未静音时让后端
   * **原地替换**该行请求；后端拒绝时记录仍保留（`applied:false` + 可读原因）
   * 交给面板展示。普通断点（旧调用方）不受影响：`debugToggleBreakpoint` 仍然
   * 只建 `{ path, line }`。
   */
  @Remote
  async debugUpdateBreakpoint(
    workspaceFileScope: WorkspaceFileScope,
    relativePath: string,
    line: number,
    options: DebugBreakpointOptions,
  ): Promise<DebugState> {
    await this.readyForBreakpoints?.()
    const root = workspaceRootOf(workspaceFileScope)
    const path = relativePath.replaceAll('\\', '/')
    const key = `${path}:${String(line)}`
    const map = this.breakpointsOf(root)
    const existing = map.get(key)
    if (existing === undefined) {
      this.log.info(`debug update ignored (no breakpoint) path=${path} line=${String(line)}`)
      return this.debugStateFor(root)
    }
    const condition =
      options.condition === undefined ? existing.condition : breakpointConditionOf(options.condition)
    const hitCondition =
      options.hitCondition === undefined
        ? existing.hitCondition
        : breakpointHitConditionOf(options.hitCondition)
    const logMessage =
      options.logMessage === undefined ? existing.logMessage : breakpointLogMessageOf(options.logMessage)
    const next: DebugBreakpoint = {
      path,
      line,
      ...(condition === undefined ? {} : { condition }),
      ...(hitCondition === undefined ? {} : { hitCondition }),
      ...(logMessage === undefined ? {} : { logMessage }),
    }
    map.set(key, next)
    const session = this.liveDebugSession(root)
    this.log.info(
      `debug update path=${path} line=${String(line)} ` +
        `condition=${condition === undefined ? '-' : JSON.stringify(condition)} ` +
        `hitCondition=${hitCondition === undefined ? '-' : JSON.stringify(hitCondition)} ` +
        `logMessage=${logMessage === undefined ? '-' : JSON.stringify(logMessage)} ` +
        `session=${session === undefined ? 'none' : session.snapshot().phase} ` +
        `muted=${String(this.debugMuted.get(root) === true)}`,
    )
    // 静音期间只记录、不装进目标（取消静音时按注册表带着字段统一装回去）。
    if (session !== undefined && this.debugMuted.get(root) !== true) {
      try {
        await session.applyBreakpoint(path, line, breakpointOptionsOf(next))
        map.set(key, { ...next, applied: true })
      } catch (cause) {
        if (!isDeadDebugConnection(cause)) {
          map.set(key, {
            ...next,
            applied: false,
            error: cause instanceof Error ? cause.message : String(cause),
          })
        }
      }
    }
    await this.persistBreakpoints?.(root)
    return this.debugStateFor(root)
  }

  /** 清空所有断点（已经 attach 时同步清 JDI）。 */
  @Remote
  async debugClearBreakpoints(workspaceFileScope: WorkspaceFileScope): Promise<DebugState> {
    await this.readyForBreakpoints?.()
    const root = workspaceRootOf(workspaceFileScope)
    this.debugBreakpoints.delete(root)
    const session = this.liveDebugSession(root)
    if (session !== undefined) await session.clearAll().catch(() => undefined)
    await this.persistBreakpoints?.(root)
    return this.debugStateFor(root)
  }

  /** 记录 / 读取断点。 */
  private breakpointsOf(root: string): Map<string, DebugBreakpoint> {
    let map = this.debugBreakpoints.get(root)
    if (map === undefined) {
      map = new Map()
      this.debugBreakpoints.set(root, map)
    }
    return map
  }

  /**
   * 等断点存储的首次回读完成（存储不可用 / 测试替身下立即完成）。
   *
   * 端点的第一行都先调它：客户端可能在宿主刚启动时就打开编辑器、发 `debugState`，
   * 那时候 `openBreakpointStore` 可能还在读盘。
   */
  private async readyForBreakpoints(): Promise<void> {
    await this.debugBreakpointsReady.catch(() => undefined)
  }

  /**
   * 接上断点存储，并把落盘的断点回读进内存注册表。
   *
   * 只恢复用户设置（路径 / 行 / 条件 / 命中次数 / 日志消息）；`applied` 等会话
   * 派生字段本来就不在磁盘上，回读后是"尚未尝试应用"，等 attach 时再装。
   * 内存里已经存在的断点优先（用户可能在存储打开前就点了 gutter），不覆盖。
   *
   * @param store - 已打开的断点存储。
   * @returns 这次回读新增的断点数。
   */
  private attachBreakpointStore(store: BreakpointStore): number {
    this.debugBreakpointStore = store
    let restored = 0
    for (const { file } of store.load()) {
      const map = this.breakpointsOf(file.workspaceRoot)
      // 静音（忽略断点）也是用户意图：随工作区一起恢复；启动前已经点过的
      // 内存状态优先，不被磁盘上的旧值覆盖。
      if (!this.debugMuted.has(file.workspaceRoot)) {
        this.debugMuted.set(file.workspaceRoot, file.muted === true)
      }
      for (const breakpoint of file.breakpoints) {
        const key = `${breakpoint.path}:${String(breakpoint.line)}`
        if (map.has(key)) continue
        map.set(key, { ...breakpoint })
        restored += 1
      }
    }
    return restored
  }

  /**
   * 把当前工作区的断点快照写盘（存储不可用 / 测试替身下 no-op）。
   *
   * 写队列串行化：两次快速切换断点时，前一次写不能晚到把后一次覆盖掉。
   * 存储只是用户资产的影子 —— 写失败记 warn，不让断点操作本身失败。
   *
   * @param root - 工作区根。
   * @returns 本次写完成（含失败被吞掉）的 promise。
   */
  private persistBreakpoints(root: string): Promise<void> {
    const store = this.debugBreakpointStore
    if (store === undefined) return Promise.resolve()
    const key = breakpointWorkspaceKeyOf(root)
    const recorded = [...(this.debugBreakpoints.get(root)?.values() ?? [])]
    const muted = this.debugMuted.get(root) === true
    const write = this.debugBreakpointWrites.then(async () => {
      try {
        if (recorded.length === 0 && !muted) {
          await store.remove(key)
        } else {
          await store.save(key, {
            workspaceRoot: root,
            breakpoints: storedBreakpointsOf(recorded),
            muted,
            updatedAt: Date.now(),
          })
        }
      } catch (cause) {
        this.log.warn(
          `debug breakpoints persist failed root=${root}: ${cause instanceof Error ? cause.message : String(cause)}`,
        )
      }
    })
    this.debugBreakpointWrites = write
    return write
  }

  /**
   * 还活着的调试会话（`exited` / `detached` 视为没有）。
   *
   * 断点操作只对活会话发 JDI；死连接的会话留在 map 里只是为了保留最后一帧
   * 状态（消息 / 断点），不能拿来执行命令。
   */
  private liveDebugSession(root: string): DebugSession | undefined {
    const session = this.debugSessions.get(root)
    if (session === undefined) return undefined
    const phase = session.snapshot().phase
    return phase === 'exited' || phase === 'detached' ? undefined : session
  }

  /**
   * 当前状态。
   *
   * ★ **断点列表以宿主上的注册表为准**，不跟着调试会话走：
   *   - 没 attach 时也要能看到已记录的断点；
   *   - 会话退出（应用停了）之后断点仍然保留，下次 attach 重新应用；
   *   - 单条断点因为"行不可执行"没应用成功时，至少记录还在（用户能改行号）。
   */
  private debugStateFor(root: string): DebugState {
    const recorded = [...(this.debugBreakpoints.get(root)?.values() ?? [])]
    const muted = this.debugMuted.get(root) === true
    const session = this.debugSessions.get(root)
    const snapshot = session?.snapshot()
    /*
     * 在途 attach 是**真实阶段**（契约 / 客户端 idle 文案一直为 `attaching` 保留
     * 分支）：没有活会话时按它回答，而不是假装 `detached`（票 08 第 5 条）。
     * 活会话仍然赢 —— 已经在调试时不该被下一次重连伪装成"正在连接"。
     */
    if (
      this.debugAttaching.has(root) &&
      (snapshot === undefined || snapshot.phase === 'exited' || snapshot.phase === 'detached')
    ) {
      return { ...emptyDebugState(recorded), phase: 'attaching', muted }
    }
    if (snapshot === undefined) return { ...emptyDebugState(recorded), muted }
    if (snapshot.phase === 'exited' || snapshot.phase === 'detached') {
      return {
        ...emptyDebugState(recorded),
        phase: snapshot.phase,
        muted,
        ...(snapshot.message === undefined ? {} : { message: snapshot.message }),
      }
    }
    return { ...snapshot, breakpoints: recorded, muted }
  }

  /**
   * 静音 / 取消静音断点（IDEA 工具条最后两颗之一）。
   *
   * 静音 = 把 JVM 里的断点请求**全部撤掉**，但注册表原样保留；取消静音 =
   * 按注册表重新装回去（装失败的那条继续标 `applied:false`，不会假装成功）。
   * @param workspaceFileScope - 工作区。
   * @param muted - `true` 静音。
   * @returns 最新快照。
   */
  @Remote
  async debugMuteBreakpoints(workspaceFileScope: WorkspaceFileScope, muted: boolean): Promise<DebugState> {
    await this.readyForBreakpoints?.()
    const root = workspaceRootOf(workspaceFileScope)
    this.debugMuted.set(root, muted)
    const session = this.liveDebugSession(root)
    const recorded = this.debugBreakpoints.get(root)
    if (session !== undefined) {
      if (muted) {
        await session.clearAll().catch(() => undefined)
      } else {
        for (const [key, breakpoint] of recorded ?? []) {
          try {
            await session.applyBreakpoint(breakpoint.path, breakpoint.line, breakpointOptionsOf(breakpoint))
            recorded?.set(key, { ...breakpoint, applied: true })
          } catch (cause) {
            if (!isDeadDebugConnection(cause)) {
              recorded?.set(key, {
                ...breakpoint,
                applied: false,
                error: cause instanceof Error ? cause.message : String(cause),
              })
            }
          }
        }
      }
    }
    this.log.info(`debug mute=${String(muted)} breakpoints=${String(recorded?.size ?? 0)}`)
    await this.persistBreakpoints?.(root)
    return this.debugStateFor(root)
  }

  /** 继续。 */
  @Remote
  async debugContinue(workspaceFileScope: WorkspaceFileScope): Promise<DebugState> {
    const root = workspaceRootOf(workspaceFileScope)
    const session = await this.ensureDebugSession(root)
    this.log.info(`debug continue phase=${session.snapshot().phase}`)
    await session.resume()
    return this.debugStateFor(root)
  }

  /** 暂停。 */
  @Remote
  async debugPause(workspaceFileScope: WorkspaceFileScope): Promise<DebugState> {
    const root = workspaceRootOf(workspaceFileScope)
    const session = await this.ensureDebugSession(root)
    this.log.info(`debug pause phase=${session.snapshot().phase}`)
    await session.pause()
    return this.debugStateFor(root)
  }

  /** 单步。 */
  @Remote
  async debugStep(
    workspaceFileScope: WorkspaceFileScope,
    mode: 'over' | 'into' | 'out',
  ): Promise<DebugState> {
    const root = workspaceRootOf(workspaceFileScope)
    const startedAt = Date.now()
    const session = await this.ensureDebugSession(root)
    /*
     * 这条日志和 `debug event paused` 的时间差 = **目标程序自己在跑多久**（跳过
     * 一个 `SpringApplication.run(...)` 就是整个启动）。命令本身只花几毫秒，
     * 用户感觉"点了没反应"时先看这两个数，别把应用启动时间算到调试器头上。
     */
    this.log.info(`debug step mode=${mode} phase=${session.snapshot().phase}`)
    await session.step(mode)
    this.log.info(`debug step mode=${mode} command=${String(Date.now() - startedAt)}ms`)
    return this.debugStateFor(root)
  }

  /** 选择栈帧。 */
  @Remote
  async debugSelectFrame(workspaceFileScope: WorkspaceFileScope, index: number): Promise<DebugState> {
    const root = workspaceRootOf(workspaceFileScope)
    const session = await this.ensureDebugSession(root)
    await session.selectFrame(index)
    return this.debugStateFor(root)
  }

  /** 选择线程。 */
  @Remote
  async debugSelectThread(workspaceFileScope: WorkspaceFileScope, threadId: string): Promise<DebugState> {
    const root = workspaceRootOf(workspaceFileScope)
    const session = await this.ensureDebugSession(root)
    await session.selectThread(threadId)
    return this.debugStateFor(root)
  }

  /** 调试表达式求值（变量 / 字段 / 数组下标）。 */
  @Remote
  async debugEvaluate(workspaceFileScope: WorkspaceFileScope, expression: string): Promise<DebugEvaluation> {
    const session = await this.ensureDebugSession(workspaceRootOf(workspaceFileScope))
    return await session.evaluate(expression)
  }

  /**
   * 调试状态流：初始快照 + 每次暂停 / 继续 / 退出。
   * @param workspaceFileScope - 工作区。
   * @param signal - 取消信号。
   */
  @Remote({ mode: 'stream' })
  async *debugEvents(workspaceFileScope: WorkspaceFileScope, signal: AbortSignal): AsyncIterable<DebugState> {
    const root = workspaceRootOf(workspaceFileScope)
    /*
     * 排查用：调试事件流的开/关本身就是一条线索 —— 客户端每次 `refreshDebugState`
     * 都会 `startDebugStream(restart: true)`，旧流被 abort、新流再开。
     * 「点跳过之后应用自己跑完」的真机事故里，这段时序只能从这里看出来。
     */
    this.log.info(`debug events stream open root=${root}`)
    /**
     * 每一帧都带上宿主记录的断点与静音开关。
     *
     * 会话自己的快照只有后端事实（断点 / 暂停 / 栈帧），不知道服务级的
     * `debugBreakpoints` / `debugMuted`；漏掉 `muted` 会让客户端在下一个事件帧
     * 把「忽略断点」的选中态抹掉，而宿主仍然静音着断点 —— 界面与事实相反。
     */
    const withRecorded = (state: DebugState): DebugState => ({
      ...state,
      breakpoints: [...(this.debugBreakpoints.get(root)?.values() ?? [])],
      muted: this.debugMuted.get(root) === true,
    })
    let session: DebugSession
    try {
      session = await this.ensureDebugSession(root)
    } catch (cause) {
      yield {
        ...emptyDebugState([...(this.debugBreakpoints.get(root)?.values() ?? [])]),
        phase: 'exited',
        muted: this.debugMuted.get(root) === true,
        message: cause instanceof Error ? cause.message : String(cause),
      }
      return
    }

    const queue: DebugState[] = []
    let notify: (() => void) | undefined
    const off = session.subscribe((state) => {
      queue.push(withRecorded(state))
      notify?.()
    })
    try {
      yield withRecorded(session.snapshot())
      while (!signal.aborted) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            notify = resolve
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
        }
        const next = queue.shift()
        if (next !== undefined) {
          if (next.phase === 'exited' || next.phase === 'detached') {
            this.log.info(`debug events ${next.phase}${next.message === undefined ? '' : `: ${next.message}`}`)
          }
          yield next
          // 目标 VM 已经没了：这一条流到此为止。客户端下次 attach 会重新开流；
          // 留着不结束只会让"第二次调试"的客户端以为还有一条活的流。
          if (next.phase === 'exited') return
        }
      }
    } finally {
      off()
      this.log.info(`debug events stream close root=${root} phase=${session.snapshot().phase}`)
    }
  }

  /**
   * 调试启动时**由宿主**盯着调试端点，一可连就 attach（见 `devStart` 里的说明）。
   *
   * @param root - 工作区根。
   * @param endpoint - 本次 dev 使用的调试端点（Java = JDWP 监听地址）。
   * @param runId - 这次 dev 的 run id（换了/停了就放弃，别去连下一次的端点）。
   */
  private async attachDebugOnDevStart(root: string, endpoint: DebugEndpoint, runId: string): Promise<void> {
    const deadline = Date.now() + 60_000
    const loop = await this.devLoopFor(root)
    while (Date.now() < deadline) {
      const dev = loop?.state()
      if (dev === undefined || dev === null || dev.runId !== runId) return
      const phase = dev.phase
      if (phase === 'stopped' || phase === 'failed') return
      if (this.debugSessions.get(root) !== undefined) return
      /*
       * ⚠️ **不要**先 TCP 连一下端口来"探测它通不通"。JDWP 是单连接协议，
       * 而且**调试器一断开就会 resume 目标 VM** —— 探测用的 connect+close
       * 恰好把 JVM 从 suspend=y 放跑了，main 在我们装断点之前就执行完，
       * 于是"点了调试，永远不停在断点"（实测就是这么坏的）。
       *
       * 正确做法：直接尝试 JDI attach，连不上（Connection refused）就退避重试。
       * 失败的 attach 不会占用那一次连接。
       */
      try {
        const session = await this.ensureDebugSession(root)
        this.log.info(
          `debug auto-attach ok endpoint=${describeDebugEndpoint(endpoint)} phase=${session.snapshot().phase}`,
        )
        return
      } catch (cause) {
        this.log.debug(`debug auto-attach retry: ${cause instanceof Error ? cause.message : String(cause)}`)
      }
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    this.log.info(`debug auto-attach gave up: ${describeDebugEndpoint(endpoint)} never became reachable`)
  }

  /** 确保一个调试会话，必要时 attach 到当前 dev 端口。 */
  private async ensureDebugSession(root: string): Promise<DebugSession> {
    const existing = this.debugSessions.get(root)
    const phase = existing?.snapshot().phase
    // `detached` 也已经 dispose 过了（JDI 句柄没了），不能当活会话复用。
    if (existing !== undefined && phase !== 'exited' && phase !== 'detached') return existing
    if (existing !== undefined) {
      /*
       * 排查用：这是**唯一**会在目标还活着的时候收掉调试会话的入口（换目标 /
       * 重连）。真机上"桥被收掉 → JDWP 放跑目标 VM"必须能在这里对上账。
       */
      this.log.warn(`debug session replaced (previous phase=${String(phase)}); disposing its bridge`)
      existing.dispose()
      this.debugSessions.delete(root)
    }

    /*
     * ★ 去重必须在**开始 attach 之前**登记。
     *
     * 调试启动时有两路同时在抢：宿主自己的 `attachDebugOnDevStart`，和客户端
     * 「调试」/刷新页面时的 `debugAttach`。而 JDWP 只接受**一个**连接 —— 谁先
     * 挂上谁就独占，另一个只会拿到 `Connection refused`。两路同时发起就会出现
     * "有时连着、有时连不上、有时连上了却收不到事件"。
     */
    const attaching = this.debugAttaching.get(root)
    if (attaching !== undefined) return await attaching

    let settle: { resolve: (session: DebugSession) => void; reject: (cause: unknown) => void } | undefined
    const task = new Promise<DebugSession>((resolve, reject) => {
      settle = { resolve, reject }
    })
    /*
     * 这条 promise 是给**并发调用方**共享的：没人 await 时它不能变成未处理的
     * rejection（attach 失败是正常路径 —— 端口还没开、目标已经退出）。给 base
     * promise 挂一个空 catch 只消掉"没人接"的告警，`await` 方仍然会收到拒绝。
     */
    task.catch(() => undefined)
    this.debugAttaching.set(root, task)
    try {
      const session = await this.openDebugSession(root)
      settle?.resolve(session)
      return session
    } catch (cause) {
      settle?.reject(cause)
      throw cause
    } finally {
      this.debugAttaching.delete(root)
    }
  }

  /**
   * 当前可 attach 的调试目标（dev 会话优先，其次 spawn / 浏览器目标）。
   *
   * dev 目标的端点来自 `DevState.debugEndpoint`（语言插件声明），spawn / 浏览器
   * 目标来自 {@link registerSpawnDebugTarget} / {@link registerBrowserDebugTarget}。
   * 后两者还要确认对应的 run 还活着 —— 进程已经退出时端点只会 `connection refused`
   * / 页面早已关闭，不如给一句能执行的说明。
   *
   * ★ 票 04：目标同时答出**语言**（spawn 从锚点扩展名推；dev 从 dev loop 的
   *   runTypes 反查注册表），打开会话时据此选适配器。
   * ★ 票 15：浏览器目标不给端点，给 `url`。
   *
   * @param root - 工作区根。
   * @returns 端点 + 源码目录 + 语言 + 种类；浏览器目标是 url + 语言；没有可调试目标时 undefined。
   */
  private async debugTargetOf(root: string): Promise<DebugTarget | undefined> {
    await refreshDomainOf(this.ctx, this.domain, this.log, root)
    const registration = this.domain.devLoop(JVM_DEV_LOOP_ID)
    const dev = (await this.devLoopFor(root, registration))?.state() ?? undefined
    if (
      dev !== undefined &&
      dev.phase !== 'stopped' &&
      dev.phase !== 'failed' &&
      dev.phase !== 'preparing' &&
      dev.debugEndpoint !== undefined
    ) {
      return {
        endpoint: dev.debugEndpoint,
        modules: dev.watchedModules,
        kind: 'dev',
        languageId: this.devLanguageOf(registration),
      }
    }
    const spawn = this.spawnDebugTargets.get(root)
    if (spawn === undefined) return undefined
    const status = this.registry.get(spawn.runId)?.record.status
    if (status === undefined || status === 'stopped' || status === 'failed') {
      this.spawnDebugTargets.delete(root)
      return undefined
    }
    if (spawn.kind === 'browser') {
      return {
        kind: 'browser',
        url: spawn.url,
        cwd: spawn.cwd,
        languageId: spawn.languageId,
      }
    }
    return {
      endpoint: spawn.endpoint,
      modules: spawn.modules,
      kind: 'spawn',
      languageId: spawn.languageId,
    }
  }

  /**
   * 某套 dev loop 归哪门语言：`runTypes → 语言注册表`。
   *
   * @param registration - dev loop 登记（由 `JVM_DEV_LOOP_ID` 取）。
   * @returns 语言 id；没装认领这些运行类型的语言插件时 undefined。
   */
  private devLanguageOf(registration: DevLoopRegistration | undefined): string | undefined {
    if (registration === undefined) return undefined
    for (const runType of registration.runTypes) {
      const languageId = this.domain.languageForRunType(runType)
      if (languageId !== undefined) return languageId
    }
    return undefined
  }

  /**
   * 按目标语言经 v2 `debug-adapter` provider 创建后端。
   *
   * `createBackend`（同进程 JDI / CDP / 浏览器）优先；否则 `resolveAdapter`
   * 返回外部 DAP 启动规格，由核心起进程 / 连回环端点。
   */
  private async createDebugBackend(root: string, target: DebugTarget): Promise<DebugBackend> {
    const languageId =
      target.languageId ??
      (target.kind === 'browser' ? this.uniqueBrowserDebugLanguage() : undefined)
    if (languageId === undefined || languageId.trim() === '') {
      throw new Error(
        target.kind === 'browser'
          ? 'cannot tell which language this browser debug target is in; ' +
              'no browser debug adapter is installed, or more than one is installed and none is unique'
          : 'cannot tell which language this debug target is in; ' +
              'the run configuration anchor or the dev loop did not declare one',
      )
    }
    const platform = platformViewOf(this.ctx)
    if (platform === undefined) {
      throw new Error('the Language Platform v2 is not available in this host; install dsh-ide-languages to debug')
    }
    const targetKind = target.kind === 'browser' ? 'browser' : 'process'
    const selection = this.domain.selectDebugAdapter(languageId, targetKind)
    if (selection.kind === 'ambiguous') {
      throw new Error(
        `multiple debug adapters are registered for language "${languageId}" and target "${targetKind}" ` +
          `(${selection.candidates.map((candidate) => candidate.id).join(', ')}); choose one explicitly`,
      )
    }
    if (selection.kind === 'none') {
      throw new Error(
        target.kind === 'browser'
          ? `no browser debug adapter is registered for language "${languageId}"; ` +
              'install the language plugin that provides browser debugging for it'
          : `no debug adapter is registered for language "${languageId}"; ` +
              'install the language plugin that provides debugging for it',
      )
    }
    if (selection.kind === 'error') throw new Error(selection.reason)
    const providerId = selection.provider.id
    const registered = this.domain.provider(providerId)
    if (registered === undefined || registered.descriptor.role !== 'debug-adapter') {
      throw new Error(`debug adapter "${providerId}" is not registered`)
    }
    const status = platform.providerStatus?.(providerId)
    if (
      status !== undefined &&
      (!status.healthy ||
        status.state === 'disabled' ||
        status.state === 'failed' ||
        status.state === 'stopped')
    ) {
      throw new Error(
        `debug adapter "${providerId}" is not enabled and healthy ` +
          `(state: ${status.state}, healthy: ${String(status.healthy)})`,
      )
    }
    const provider = registered.implementation as DebugAdapterProvider
    if (typeof provider.createBackend !== 'function' && typeof provider.resolveAdapter !== 'function') {
      throw new Error(`debug adapter "${providerId}" implements neither createBackend nor resolveAdapter`)
    }
    const endpointFacts =
      target.kind === 'browser' ? { args: [] as string[], env: {} as Record<string, string> } : debugEndpointFactsOf(target.endpoint)
    const scenario: DebugScenario = {
      id: `runs:${target.kind}:${root}`,
      label: target.kind === 'browser' ? `Browser ${target.url}` : 'Debug process target',
      languageId,
      targetKind,
      request: {
        kind: 'attach',
        ...(endpointFacts.args.length === 0 ? {} : { args: endpointFacts.args }),
        ...(Object.keys(endpointFacts.env).length === 0 ? {} : { env: endpointFacts.env }),
      },
      target:
        target.kind === 'browser'
          ? {
              kind: 'browser',
              url: target.url,
              ...(target.cwd === undefined || target.cwd === '' ? {} : { cwd: target.cwd }),
            }
          : { kind: 'process' },
    }
    const controller = new AbortController()
    const ctx: ProviderCallContext = {
      root,
      languageId,
      providerId,
      signal: controller.signal,
      log: (level, message) => {
        const line = `debug adapter ${providerId}: ${message}`
        if (level === 'warn') this.log.warn(line)
        else this.log.info(line)
      },
    }
    if (typeof provider.createBackend === 'function') {
      const backend = await provider.createBackend(scenario, ctx)
      if (backend === undefined) {
        throw new Error(
          `debug adapter "${providerId}" is not available for this target; check the language toolchain settings for what it needs`,
        )
      }
      return backend as DebugBackend
    }
    if (target.kind === 'browser') {
      throw new Error(
        `debug adapter "${providerId}" debugs browser pages but only declares an external DAP adapter; ` +
          'browser targets need a backend factory (createBackend)',
      )
    }
    const location = await provider.resolveAdapter!(scenario, ctx)
    if (location === undefined) {
      throw new Error(
        `debug adapter "${providerId}" is not available for this workspace; check the language toolchain settings for what it needs`,
      )
    }
    return await DebugProtocolBackend.connect({
      root,
      transport: dapTransportOfSpec(location, providerId),
      startup: { kind: 'attach' },
      log: (message) => this.log.info(message),
    })
  }

  /** 真正建立连接：按语言选适配器 → 建后端 → 装上已记录的断点 → 放行启动阶段的挂起。 */
  private async openDebugSession(root: string): Promise<DebugSession> {
    // 重启宿主后第一次 attach：先等持久化断点回读到注册表，再装进目标。
    await this.readyForBreakpoints?.()
    const target = await this.debugTargetOf(root)
    if (target === undefined) {
      throw new Error('no debug target is running in this workspace; start the application with Debug first')
    }
    const backend = await this.createDebugBackend(root, target)
    const session = new DebugSession(backend, (message) => this.log.info(message))
    this.debugSessions.set(root, session)
    /*
     * 应用启动前就记录好的断点；类没加载时 JDI 会延迟，不影响 attach。
     *
     * ★ 每一条的结果都要**记回注册表**并打日志：`suspend=y` 的窗口只有
     *   "attach 到 resume"这一瞬，装不上的断点（行上没有可执行代码、源码比
     *   target/classes 新导致行号漂了）必须让用户看见，不能只有一个红点。
     */
    const recorded = this.debugBreakpoints.get(root)
    // 静音状态下 attach：一条都不装，等用户取消静音时再统一装回去。
    const muted = this.debugMuted.get(root) === true
    let applied = 0
    const failures: string[] = []
    const installed: string[] = []
    for (const [key, breakpoint] of (muted ? [] : (recorded ?? []))) {
      try {
        await session.applyBreakpoint(breakpoint.path, breakpoint.line, breakpointOptionsOf(breakpoint))
        recorded?.set(key, { ...breakpoint, applied: true })
        applied += 1
        installed.push(`${breakpoint.path}:${String(breakpoint.line)}`)
      } catch (cause) {
        const error = cause instanceof Error ? cause.message : String(cause)
        if (recorded !== undefined) recorded.set(key, { ...breakpoint, applied: false, error })
        failures.push(`${breakpoint.path}:${String(breakpoint.line)} — ${error}`)
      }
    }
    this.log.info(
      `debug attach target=${describeDebugTarget(target)} kind=${target.kind} ` +
        `language=${target.languageId ?? '(unknown)'} ` +
        `breakpoints=${String(recorded?.size ?? 0)} applied=${String(applied)} failed=${String(failures.length)} ` +
        `installed=[${installed.slice(0, 5).join(', ')}]` +
        (failures.length === 0 ? '' : ` failedDetail=(${failures.join(' | ')})`),
    )
    /*
     * 放行启动阶段的挂起（`suspend=y`）。
     *
     * ⚠️ **先观察一小段**：启动类（main / 静态初始化）上的断点常常在"装好断点 →
     *    放行"的同一瞬间命中（我们正是在 ClassPrepare 回调里补上的请求）。
     *    这时再发一次 resume 会立刻把刚停住的断点放跑 —— 用户看到的就是
     *    "调试器停了一下又跑了 / 根本没停"。真机上实测踩过。
     */
    const paused = await session.waitForPause(600)
    if (!paused) await session.resume()
    else this.log.info('debug attach: paused on a breakpoint during attach; not resuming')
    return session
  }

  /**
   * 订阅 run 状态与日志。
   *
   * 一帧里带**全量 run 列表**（客户端整体替换，不用自己做增量合并）+ 这一轮的
   * **日志增量**。日志增量的 `lossy` 语义见 `contract.ts` —— 为 true 时
   * 客户端必须替换缓冲而不是追加。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param signal - 取消信号（必须是最后一个参数）。
   */
  // ⚠️ `@Remote` 不带 `{ mode: 'stream' }` 的话，host 侧标记里就没有 `mode`，
  //    网关会按**一元**方法处理，调用时报
  //    `gateway/signature-invalid: unary Remote methods cannot be opened through
  //    the stream carrier` —— 而客户端的 descriptor 里写没写 `mode: 'stream'`
  //    都救不了（网关看的是 host 侧注册的那份）。对照 `GitService.statusStream`。
  @Remote({ mode: 'stream' })
  async *watch(workspaceFileScope: WorkspaceFileScope, signal: AbortSignal): AsyncIterable<RunsFrame> {
    void workspaceFileScope
    this.activeStreams += 1
    this.log.debug(`runs/watch open (active=${String(this.activeStreams)})`)

    const wake = createWake()
    // 端口注册表的 run 桥接（跨包单例；注册表插件没加载时是 no-op）。
    const off = this.registry.onChange(() => {
      wake.notify()
      reportRunRecords(this.registry.liveRecords())
    })
    // ★ 每个订阅者一张游标表：两个页签各读各的，互不吞噬
    const cursors = new Map<string, number>()
    // 有 run 在跑的时候日志要跟得紧一点；全停了就慢下来
    const liveMs = this.config.logPollMs
    const idleMs = this.config.idlePollMs

    try {
      yield this.registry.frame(cursors)
      while (!signal.aborted) {
        const hasLive = this.registry.list().some(
          (record) => record.status === 'starting' || record.status === 'running' || record.status === 'stopping',
        )
        const fired = await wake.wait(signal, hasLive ? liveMs : idleMs)
        if (!fired) break
        const frame = this.registry.frame(cursors)
        // 没有 run、也没有日志的时候不必推空帧
        if (frame.runs.length === 0 && frame.logs.length === 0) continue
        yield frame
      }
    } finally {
      // 顺序和 git 那边一致：先记账再解绑，避免假的泄漏报告
      off()
      this.activeStreams -= 1
      this.log.debug(`runs/watch closed (active=${String(this.activeStreams)})`)
    }
  }

  /**
   * 本工作区的**统一控制台**：所有 run 的日志（java、maven、终端…）都在这里。
   *
   * 复用 {@link watch} 的游标/唤醒逻辑，只在出口按 workspace root 过滤，
   * 避免把别的项目的输出混进来。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param signal - 取消信号（必须是最后一个参数）。
   */
  @Remote({ mode: 'stream' })
  async *console(workspaceFileScope: WorkspaceFileScope, signal: AbortSignal): AsyncIterable<RunsFrame> {
    const root = workspaceRootOf(workspaceFileScope)
    for await (const frame of this.watch(workspaceFileScope, signal)) {
      const runs = frame.runs.filter((record) => isRunInWorkspace(record, root))
      const ids = new Set(runs.map((record) => record.id))
      yield { runs, logs: frame.logs.filter((chunk) => ids.has(chunk.id)) }
    }
  }

  // ─────────────────────── 「运行中」：本工作区的 run 状态流 ───────────────────────

  /**
   * 订阅**这个工作区**里 run 的状态（**不带日志**）。
   *
   * ## 为什么不是复用 {@link watch}
   *
   * `watch` 一帧里带**日志增量**，而「运行中」那段只需要状态。dev server 很吵，
   * 复用它等于每 400ms 把几 KB 输出推到浏览器、客户端拿到就丢 —— 白流量，而且
   * `watch` 的游标表还要为它维护。所以这里开一条**只推列表**的流。
   * `watch` 一个字没改，将来真要做日志视图时它还在。
   *
   * ## 为什么工作区筛选在**宿主**做
   *
   * `RunRecord.cwd` 是绝对路径，工作区根也是绝对路径 —— 只有宿主两个都知道。
   * 客户端要自己筛就得先拿到工作区根，那是绕一圈的耦合。
   *
   * ⚠️ `list` / `stop` **故意没跟着改**：`run_list` / `run_stop` 这两个 Agent 工具
   * 用的就是它们，把 `list` 筛成工作区作用域会让 Agent 看不见别的工作区的 run
   * （那是它排查问题的依据），而 `stop` 加工作区校验会让 `run_stop` 拒掉
   * `run_list` 明明列出来的 id —— 自相矛盾。客户端这边只对自己收到的那几条
   * 提供停止，天然就是作用域内的。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param signal - 取消信号（必须是最后一个参数）。
   */
  @Remote({ mode: 'stream' })
  async *live(workspaceFileScope: WorkspaceFileScope, signal: AbortSignal): AsyncIterable<RunRecord[]> {
    const root = workspaceRootOf(workspaceFileScope)
    this.activeStreams += 1
    this.log.debug(`runs/live open root=${root} (active=${String(this.activeStreams)})`)

    const wake = createWake()
    const off = this.registry.onChange(wake.notify)
    let last = ''

    try {
      for (;;) {
        const runs = this.workspaceRuns(root)
        // ★ 只在**内容真变了**的时候推。注册表的 onChange 很密（每次状态变更、
        //   每次端口确认、每次队列位置刷新），原样转发就是每 400ms 一帧一模一样的
        //   列表 —— 客户端还得自己比对，纯浪费。
        const signature = runSignature(runs)
        if (signature !== last) {
          last = signature
          yield runs
        }
        if (signal.aborted) break
        // 有活着的就跟着紧一点（端口/状态变得快），全停了就慢下来
        const live = runs.some((record) => isLiveRun(record))
        const fired = await wake.wait(signal, live ? this.config.logPollMs : this.config.idlePollMs)
        if (!fired) break
      }
    } finally {
      off()
      this.activeStreams -= 1
      this.log.debug(`runs/live closed (active=${String(this.activeStreams)})`)
    }
  }

  /**
   * 这个工作区里的全部 run（活着的 + 历史），按开始时间倒序 —— `registry.list()` 的顺序。
   * @param root - 工作区根（绝对路径）。
   * @returns 属于这个工作区的 run。
   */
  private workspaceRuns(root: string): RunRecord[] {
    return this.registry.list().filter((record) => isRunInWorkspace(record, root))
  }

  // ───────────────────── Tests 工具窗（v2 test 角色，W4） ─────────────────────
  //
  // ⚠️ 授权边界沿用既有会话端点：第一个参数是平台按 `sessionId` 查出来的
  //    `WorkspaceFileScope`（`workspaceFileScopeId` wire 由网关 lookup 换成 scope，
  //    浏览器不能自带 root）。这里只把 `scope.workspaceRoot` 交给 RoleGateway，
  //    不新增命令 / cwd / 任意 root 参数；provider 解析、启用健康、能力词表与
  //    `process.exec` 权限仍由 RoleGateway 校验（与运行 / 构建 / 工具链共用）。

  /**
   * 发现测试：跨 test provider 合并（经 RoleGateway.testDiscover）。
   *
   * 没有语言平台 / 网关（例如只装了 runs）或没有 test provider 时返回空列表
   * `{ providers: [], issues: [] }` —— 安静降级，不抛。单个 provider 失败在
   * `issues` 里给出可读原因，其它 provider 的结果照常返回。
   * @param workspaceFileScope - 网关按会话解析出的工作区作用域。
   * @param request - 可选 `uri` / `languageId` 收窄（不含 root / 命令）。
   * @returns 按 provider 分组的测试树（每个节点带 providerId）+ 诊断。
   */
  @Remote
  async testDiscover(
    workspaceFileScope: WorkspaceFileScope,
    request: TestDiscoverInput | string,
  ): Promise<TestDiscoveryView> {
    const gateway = roleGatewayOf(this.ctx)
    if (gateway === undefined) return { providers: [], issues: [] }
    const view = await this.testRuns.discover(
      gateway,
      platformViewOf(this.ctx),
      workspaceRootOf(workspaceFileScope),
      request,
    )
    this.log?.debug?.(
      `tests: discover root=${workspaceRootOf(workspaceFileScope)} providers=${String(view.providers.length)} issues=${String(view.issues.length)}`,
    )
    return view
  }

  /**
   * 运行某个 test provider 的测试项（经 RoleGateway.testRun）。
   *
   * root 只会是 `workspaceRootOf(workspaceFileScope)`；`items` 为空 = 该 provider 全部
   * （provider 语义），非空 = 发现阶段得到的 item / suite / file id。实际执行端口由
   * RoleGateway 注入（缺 `process.exec` 权限 → provider 级失败，可读 `failure.message`）。
   * @param workspaceFileScope - 网关按会话解析出的工作区作用域。
   * @param request - providerId + item ids + 可选 requestId（用于取消）。
   * @returns providerId + TestRunResult（失败 / 取消也以结果返回）。
   */
  @Remote
  async testRun(
    workspaceFileScope: WorkspaceFileScope,
    request: TestRunInput,
  ): Promise<TestRunOutcome> {
    const gateway = roleGatewayOf(this.ctx)
    if (gateway === undefined) {
      const providerId =
        typeof request?.providerId === 'string' && request.providerId.trim() !== ''
          ? request.providerId.trim()
          : 'unknown'
      const requestId =
        typeof request?.requestId === 'string' && request.requestId.trim() !== ''
          ? request.requestId.trim()
          : undefined
      return failedTestOutcome(
        providerId,
        'No language platform is available, so tests cannot be executed. Install a language plugin (for example Python or Java) and retry.',
        requestId,
      )
    }
    const outcome = await this.testRuns.run(
      gateway,
      String(workspaceFileScope.sessionId),
      workspaceRootOf(workspaceFileScope),
      request,
    )
    this.log?.debug?.(
      `tests: run provider=${outcome.providerId} status=${outcome.result.status} results=${String(outcome.result.results.length)}`,
    )
    return outcome
  }

  /**
   * 取消一次仍在进行的测试运行（按会话 + `requestId` 隔离）。
   *
   * 只中止本服务登记过、由同一会话发起的运行；未知 / 已结束的令牌返回
   * `{ cancelled: false }`（不报错）。中止后原来的 `testRun` 会返回 `cancelled`
   * 结果（或按 provider 已解析出的结果返回），不会抛到线缆上。
   * @param workspaceFileScope - 网关按会话解析出的工作区作用域。
   * @param requestId - `testRun` 时客户端给的运行令牌。
   * @returns 是否确实找到并中止了一次进行中的运行。
   */
  @Remote
  async testCancel(
    workspaceFileScope: WorkspaceFileScope,
    requestId: string,
  ): Promise<TestCancelResult> {
    if (typeof requestId !== 'string') throw new Error('testCancel requires a requestId string.')
    return this.testRuns.cancel(String(workspaceFileScope.sessionId), requestId)
  }
}

/**
 * 宿主自己选端口时的默认调试端点（只绑回环；ADR-0033 第 11 条）。
 * @param port - 已选好的端口。
 * @returns TCP 回环端点。
 */
function tcpDebugEndpoint(port: number): DebugEndpoint {
  return { transport: 'tcp', host: '127.0.0.1', port }
}

/**
 * 端点的一句话描述（宿主日志用；不参与任何判断）。
 * @param endpoint - 调试端点。
 * @returns 人可读的地址。
 */
function describeDebugEndpoint(endpoint: DebugEndpoint): string {
  if (endpoint.transport === 'stdio') return 'stdio'
  return `${endpoint.host ?? '127.0.0.1'}:${String(endpoint.port ?? '(none)')}`
}

/**
 * 调试目标的一句话描述（宿主日志用；不参与任何判断）。
 * @param target - 调试目标（进程端点或浏览器页面）。
 * @returns 人可读的目标地址。
 */
function describeDebugTarget(target: DebugTarget): string {
  return target.kind === 'browser' ? `browser:${target.url}` : `endpoint:${describeDebugEndpoint(target.endpoint)}`
}

/**
 * v2 外部适配器启动规格 → DAP 传输参数。
 */
function dapTransportOfSpec(location: AdapterLaunchSpec, providerId: string): DapTransportSpec {
  if (location.transport === 'tcp') {
    if (location.port === undefined) {
      throw new Error(`debug adapter "${providerId}" reported a TCP endpoint without a port`)
    }
    return {
      kind: 'tcp',
      ...(location.host === undefined ? {} : { host: location.host }),
      port: location.port,
    }
  }
  const command = location.command?.trim() ?? ''
  if (command === '') {
    throw new Error(`debug adapter "${providerId}" reported a stdio endpoint without a command`)
  }
  return {
    kind: 'stdio',
    argv: [command, ...(location.args ?? [])],
    ...(location.env === undefined ? {} : { env: location.env }),
  }
}

/**
 * 把调试端点编码进 v2 `DebugScenario.request` 的事实（按 provider 约定）：
 * Java 读 `--jdwp-port=`，Node 读 `--inspect=`，Python debugpy 读
 * `--listen=` / `DEBUGPY_HOST` + `DEBUGPY_PORT`。核心不按语言分支，只给齐事实。
 */
function debugEndpointFactsOf(endpoint: DebugEndpoint): {
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
} {
  if (endpoint.transport !== 'tcp' || endpoint.port === undefined) return { args: [], env: {} }
  const host = endpoint.host?.trim() === '' || endpoint.host === undefined ? '127.0.0.1' : endpoint.host
  const port = String(endpoint.port)
  return {
    args: [`--jdwp-port=${port}`, `--inspect=${host}:${port}`, `--listen=${host}:${port}`],
    env: { DEBUGPY_HOST: host, DEBUGPY_PORT: port },
  }
}

/**
 * 调试器 attach 用的 java 命令兜底（工作区没解析出 JDK 时）。
 *
 * ⚠️ 只服务核心自己的 JDI 调试会话（`debug/**` 仍留 core）；dev 编译/启动
 * 用的工具链由 `devRuntimeHost().toolchain()` 解析，和这里无关。
 * @param config - 生效配置（`devJavaPath` 覆盖）。
 * @returns java 命令。
 */
function fallbackJavaCommand(config: RunsConfig): string {
  const configured = config.devJavaPath.trim()
  if (configured !== '') return configured
  const home = process.env.JAVA_HOME
  if (home !== undefined && home.trim() !== '') {
    return path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
  }
  return 'java'
}

/**
 * 这个错误是不是"调试连接已经断了"。
 *
 * 断了和"这一行不可执行"要区别对待：
 * - 断了 → 断点**保留**，等下一次 attach 统一应用（用户下的断点不能白丢）；
 * - 行不可执行 → 标成 `applied: false` + 原因（界面画空心点并说明）。
 *
 * @param cause - JDI / 宿主抛上来的错误。
 * @returns 是死连接错误时为 `true`。
 */
function isDeadDebugConnection(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause)
  return /VMDisconnectedException|connection is closed|debug process exited|debugger is not attached/iu.test(message)
}

/** 用户主目录（跨平台；jdtls 的安装目录与索引目录都放它下面）。 */
function homeDir(): string {
  return process.env.HOME ?? process.env.USERPROFILE ?? '.'
}
