/**
 * Python 的 Language Platform v2 provider 适配层（W5 / W7）。
 *
 * 这里**不重写业务逻辑**：每个 provider 只把包内已有的纯函数 / 适配器（
 * `PythonLanguageServiceHost`、`createPythonRunDomainContributions`、
 * `createPythonToolchainSpec`、`createPythonDebugRuntime`、
 * `createPythonKnowledgeProvider`）的输入输出映射到 v2 DTO。W7 起这些业务
 * 形状改为包内本地类型（`../contracts.js`），不再依赖 shared 的 v1 模块。
 *
 * 映射的已知取舍（详见各函数注释）：
 *
 * - language-server：本地 `LspServerSpec` → v2 `LanguageServerLaunchSpec`；v1 的
 *   `options` / `clientCapabilities` 在 v2 没有对应字段（Python 不使用），丢弃；
 *   本地 `artifacts` 搬到 launch spec，`LanguageServiceArtifactFact` → `ArtifactFact`；
 * - run：v2 `RunArgvRequest.config` 按 `LaunchConfig` 兼容形状读取（`anchor.file`、
 *   `run.module`、`programArgs`、`cwd`、`env`；另接受顶层 `file` / `module` / `args`
 *   作为便捷别名）；v2 没有 preparations 时 `prepare` 如实返回 `{ok:true}`；
 * - toolchain：v2 `request.project` 映射为 `projectToolchain`（`{python: ...}`），
 *   `request.global` 映射为工具链设置切片（`{path, venv, packageManager}`）；
 * - debug-adapter：debugpy 适配器只认「已经等着的回环 TCP 端点」。冻结的
 *   `DebugScenario` 没有独立 endpoint 字段，因此这里约定从 `request.env`
 *   （`DEBUGPY_HOST` / `DEBUGPY_PORT`）、`target.url`（`tcp://host:port`）或
 *   `request.args`（debugpy 的 `--listen host:port`）读取；都没有时返回 undefined；
 * - 所有方法在入口/await 之后检查 `ctx.signal`（底层业务逻辑多数不接受 signal，
 *   这是尽力而为的取消点）。
 */
import { fileURLToPath } from 'node:url'
import type {
  AdapterLaunchSpec,
  ArtifactFact,
  ArtifactInstallSpec,
  DebugAdapterProvider,
  DebugLocateSource,
  DebugLocatorProvider,
  DebugScenario,
  DebugTargetKind,
  FeatureId,
  FeatureRequest,
  FeatureResponse,
  FeatureRef,
  LanguageServerArtifact,
  LanguageServerInspection,
  LanguageServerLaunchSpec,
  LanguageServerProvider,
  LanguageServerResolveContext,
  LanguageServerSourceRoot,
  NativeSemanticProvider,
  ProviderBase,
  ProviderCallContext,
  RunArgvRequest,
  RunArgvResolution,
  RunPreparationResult,
  RunProvider,
  RunTemplate,
  ToolchainProvider,
  ToolchainResolveRequest,
  ToolchainResolved,
  WorkspaceReadPort,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type {
  DebugAdapterLocation,
  DebugAdapterResolveContext,
  DebugEndpoint,
  DevToolchain,
  LaunchViaRegistration,
  LspResolveContext,
  LspServerSpec,
  RunArgvInput,
  RunTypeRegistration,
  LaunchAnchor,
  LaunchConfig,
  LaunchOrigin,
  LaunchStep,
  LanguageServiceArtifact,
  LanguageServiceArtifactFact,
  LanguageServiceInspection,
  LanguageServiceInstallPlan,
  LanguageServiceSourceRoot,
  PythonToolchainSpec,
  ToolchainResolveContext,
  ToolchainResolvedPath,
} from '../contracts.js'
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import type { ManifestProvider } from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  DEBUG_ADAPTER_CAPABILITIES,
  manifestProviderDescriptor,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { PYTHON_LANGUAGE_ID } from '../capabilities.js'
import {
  DEBUGPY_LISTEN_HOST,
  PYTHON_DEBUG_CAPABILITIES,
  createPythonDebugRuntime,
  type PythonDebugRuntime,
} from '../debugpy.js'
import { PythonLanguageServiceHost } from '../language-service/definition.js'
import type { ProbeFs } from '../language-service/locate.js'
import type { LanguageServiceSettingsPort } from '../language-service/ports.js'
import { PYTHON_VIA_ID, createPythonRunDomainContributions } from '../run.js'
import { createPythonToolchainSpec } from '../toolchain.js'
import { PYTHON_V2_MANIFEST } from './manifest.js'
import { normalizePyrightSettings, type PyrightProviderSettings } from './pyright-settings.js'
import { handlePythonTypeHierarchyRequest } from './type-hierarchy.js'

/** canonical provider id（与 manifest 的包内 key 一一对应）。 */
export const PYTHON_V2_PROVIDER_IDS = Object.freeze({
  languageServer: 'python#pyright',
  refactor: 'python#refactor',
  typeHierarchy: 'python#type-hierarchy',
  ruffFormatter: 'python#ruff-format',
  ruffLinter: 'python#ruff-lint',
  test: 'python#test',
  run: 'python#run',
  toolchain: 'python#toolchain',
  debugAdapter: 'python#debugpy',
  debugLocator: 'python#debug-locator',
  knowledge: 'python#knowledge',
} as const)

// ─────────────────────────── 公共小工具 ───────────────────────────

function manifestProviderOf(localId: string): ManifestProvider {
  const provider = PYTHON_V2_MANIFEST.providers?.find((entry) => entry.id === localId)
  if (provider === undefined) {
    throw new Error(`Python v2 manifest is missing provider "${localId}"`)
  }
  return provider
}

/**
 * 从 manifest 派生 descriptor 的公共元数据（id / role / name / scope / languages /
 * availability / priority / settingsSchema / activation）。manifest 是事实来源，
 * 避免两处手写漂移。
 */
function providerBaseOf(localId: string): ProviderBase {
  const declared = manifestProviderOf(localId)
  const descriptor = manifestProviderDescriptor(PYTHON_V2_MANIFEST, declared)
  return {
    id: descriptor.id,
    role: descriptor.role,
    name: descriptor.name,
    scope: descriptor.scope,
    ...(descriptor.languages === undefined ? {} : { languages: [...descriptor.languages] }),
    ...(descriptor.availability === undefined ? {} : { availability: descriptor.availability }),
    ...(descriptor.priority === undefined ? {} : { priority: descriptor.priority }),
    ...(descriptor.settingsSchema === undefined ? {} : { settingsSchema: descriptor.settingsSchema }),
    ...(descriptor.activation === undefined ? {} : { activation: descriptor.activation }),
  }
}

function featuresOf(localId: string): readonly FeatureRef[] {
  return (manifestProviderOf(localId).features ?? []).map((ref) => ({ id: ref.id, version: ref.version }))
}

function capabilitiesOf(localId: string): readonly string[] {
  return [...(manifestProviderOf(localId).capabilities ?? [])]
}

function targetKindsOf(localId: string): readonly DebugTargetKind[] {
  return [...(manifestProviderOf(localId).targetKinds ?? [])]
}

/** 取消检查：signal 已中止时抛（gateway 会归一成 cancelled / timeout）。 */
function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  const reason: unknown = signal.reason
  if (reason instanceof Error) throw reason
  const error = new Error('the Python provider call was aborted')
  error.name = 'AbortError'
  throw error
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function stringArrayOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.every((item): item is string => typeof item === 'string') ? [...value] : undefined
}

/** 只保留字符串值的记录（v1 的工具链 / env 形状）。 */
function stringRecordOf(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') out[key] = item
  }
  return out
}

// ─────────────────────────── Language Server（pyright） ───────────────────────────

/** v1 产物事实 → v2 `ArtifactFact`。 */
export function mapLanguageServiceArtifactFact(fact: LanguageServiceArtifactFact): ArtifactFact {
  return {
    present: fact.available,
    ...(fact.version === undefined ? {} : { version: fact.version }),
    ...(fact.path === undefined ? {} : { path: fact.path }),
    ...(fact.reason === undefined ? {} : { reason: fact.reason }),
  }
}

/** v1 `LanguageServiceInspection` → v2 `LanguageServerInspection`（`hint` 并入 `reason`）。 */
export function mapLanguageServiceInspection(
  inspection: LanguageServiceInspection,
): LanguageServerInspection {
  const parts = [inspection.reason, inspection.hint].filter(
    (part): part is string => typeof part === 'string' && part.trim() !== '',
  )
  return {
    available: inspection.available,
    ...(inspection.version === undefined ? {} : { version: inspection.version }),
    ...(inspection.source === undefined ? {} : { source: inspection.source }),
    ...(parts.length === 0 ? {} : { reason: parts.join('; ') }),
  }
}

/** v1 可信只读源码根 → v2（形状一致，复制为普通对象）。 */
export function mapLanguageServiceSourceRoots(
  roots: readonly LanguageServiceSourceRoot[],
): readonly LanguageServerSourceRoot[] {
  return roots.map((root) => ({
    path: root.path,
    kind: root.kind,
    ...(root.label === undefined ? {} : { label: root.label }),
  }))
}

/**
 * v1 安装计划 → v2 `ArtifactInstallSpec`。
 *
 * v2 的声明式规格没有 `manager` / `bin` / `verification` / `license` 字段，这些放进
 * `metadata`；`package` / `version` / `url` / `sha256` 提升到顶层。归档安装的候选
 * 函数无法声明式表达，原样保留在 `metadata.candidates` 供后续安装器解释。
 */
export function mapLanguageServiceInstallPlan(
  plan: LanguageServiceInstallPlan,
  label?: string,
): ArtifactInstallSpec {
  if (plan.kind === 'package') {
    const metadata: Record<string, unknown> = {
      manager: plan.manager,
      bin: plan.bin,
      verification: plan.verification,
    }
    if (plan.sizeBytes !== undefined) metadata.sizeBytes = plan.sizeBytes
    if (plan.license !== undefined) metadata.license = plan.license
    if (plan.overrides !== undefined) metadata.overrides = plan.overrides
    if (plan.verification === 'manager') metadata.reason = plan.reason
    return {
      kind: 'package',
      ...(label === undefined ? {} : { label }),
      version: plan.version,
      package: plan.package,
      ...(plan.verification === 'root-sha256'
        ? { url: plan.integrity.url, sha256: plan.integrity.sha256 }
        : {}),
      metadata,
    }
  }
  return {
    kind: 'artifact',
    ...(label === undefined ? {} : { label }),
    metadata: { verification: plan.verification, candidates: plan.candidates },
  }
}

/** v1 产物声明 → v2 `LanguageServerArtifact`（inspect 适配为 v2 上下文）。 */
export function mapLanguageServiceArtifact(artifact: LanguageServiceArtifact): LanguageServerArtifact {
  const auto: LanguageServerArtifact['auto'] =
    artifact.auto.kind === 'managed'
      ? { kind: 'managed', install: mapLanguageServiceInstallPlan(artifact.auto.install, artifact.label) }
      : { kind: 'discover', reason: artifact.auto.reason }
  return {
    id: artifact.id,
    role: artifact.role,
    label: artifact.label,
    auto,
    ...(artifact.requiredForStartup === undefined ? {} : { requiredForStartup: artifact.requiredForStartup }),
    inspect: async (context) =>
      mapLanguageServiceArtifactFact(await artifact.inspect(lspResolveContextOf(context))),
  }
}

/**
 * v1 `LspServerSpec` → v2 `LanguageServerLaunchSpec`。
 *
 * v1 的 `options`（插件私有启动事实）与 `clientCapabilities`（插件扩展客户端能力）
 * 在 v2 没有对应字段；Python 两者都不使用。v1 固定 stdio，v2 显式写 `transport`。
 */
export function mapLspServerSpec(
  spec: LspServerSpec,
  artifacts?: readonly LanguageServiceArtifact[],
): LanguageServerLaunchSpec {
  return {
    command: spec.command,
    args: [...spec.args],
    ...(spec.env === undefined ? {} : { env: { ...spec.env } }),
    ...(spec.initializationOptions === undefined ? {} : { initializationOptions: spec.initializationOptions }),
    ...(spec.settings === undefined ? {} : { settings: spec.settings }),
    ...(spec.languageIdMap === undefined ? {} : { languageIdMap: { ...spec.languageIdMap } }),
    ...(artifacts === undefined || artifacts.length === 0
      ? {}
      : { artifacts: artifacts.map(mapLanguageServiceArtifact) }),
    transport: 'stdio',
  }
}

/** v2 解析上下文 → v1 `LspResolveContext`（v1 只读 root + env）。 */
function lspResolveContextOf(context: LanguageServerResolveContext): LspResolveContext {
  return { root: context.root, env: context.env }
}

/** pyright provider 的构造选项（单测注入内存 fs / 设置端口）。 */
export interface PythonLanguageServerProviderOptions {
  /** 现成宿主（index.ts 的 v1 宿主实例；与 v1 注册共用同一份解析）。 */
  readonly host?: PythonLanguageServiceHost | undefined
  /** fs 探测面 getter（缺省 = Node fs）。 */
  readonly probeFs?: (() => ProbeFs | undefined) | undefined
  /** 核心语言服务设置端口 getter（缺省 = 内置默认值）。 */
  readonly settings?: (() => LanguageServiceSettingsPort | undefined) | undefined
  /**
   * 根感知的 `python#pyright` provider 设置 getter（注册处传
   * `(root) => platform.settingsOf('python#pyright', root).value`），消费
   * `enabled` / `binary.arguments` / `binary.env`。省略或返回 undefined 时回退
   * `resolveServer(context)` / `inspect(context)` 的 `context.settings`。
   */
  readonly providerSettings?: ((root: string) => Readonly<Record<string, unknown>> | undefined) | undefined
  /** 用户主目录 getter（单测注入）。 */
  readonly home?: (() => string) | undefined
  /** 平台 getter（单测注入）。 */
  readonly platform?: (() => string) | undefined
}

/**
 * 创建 Python 的 language-server provider（`python#pyright`）。
 *
 * `resolveServer` 复用 `PythonLanguageServiceHost.definition().resolveServer`；
 * 缺 pyright 时按 v1 语义返回 undefined。不 spawn、不写盘、不联网（纯 fs 探测）。
 */
export function createPythonLanguageServerProvider(
  options: PythonLanguageServerProviderOptions = {},
): PythonLanguageServerProvider {
  const host =
    options.host ??
    new PythonLanguageServiceHost({
      ...(options.probeFs === undefined ? {} : { fs: options.probeFs }),
      ...(options.settings === undefined ? {} : { settings: options.settings }),
      ...(options.home === undefined ? {} : { home: options.home }),
      ...(options.platform === undefined
        ? {}
        : { platform: () => options.platform?.() ?? process.platform }),
    })
  const definition = host.definition()

  /**
   * 取本次调用的 pyright provider 设置：优先根感知 getter（读取失败/返回 undefined
   * 时回退 `context.settings`），最后按内置默认值归一。
   */
  const providerSettingsOf = (context: LanguageServerResolveContext): PyrightProviderSettings => {
    if (options.providerSettings !== undefined) {
      try {
        const value = options.providerSettings(context.root)
        if (value !== undefined) return normalizePyrightSettings(value)
      } catch {
        // 设置读取失败不影响语言服务：继续用 context.settings / 内置默认值。
      }
    }
    return normalizePyrightSettings(context.settings)
  }

  return {
    ...providerBaseOf('pyright'),
    role: 'language-server',
    features: featuresOf('pyright'),
    async resolveServer(context) {
      throwIfAborted(context.signal)
      const settings = providerSettingsOf(context)
      // enabled=false：不启动 pyright（不影响编辑器 / 其它 provider）。
      if (!settings.enabled) return undefined
      const spec = await definition.resolveServer(lspResolveContextOf(context))
      throwIfAborted(context.signal)
      if (spec === undefined) return undefined
      const launch = mapLspServerSpec(spec, definition.artifacts)
      // binary.arguments 追加到最终 args 末尾；binary.env overlay 到 launch.env（同 key 覆盖）。
      const mergedEnv = { ...(launch.env ?? {}), ...settings.env }
      const hasEnv = launch.env !== undefined || Object.keys(settings.env).length > 0
      return {
        ...launch,
        args: [...(launch.args ?? []), ...settings.extraArgs],
        ...(hasEnv ? { env: mergedEnv } : {}),
      }
    },
    async artifacts(context) {
      throwIfAborted(context.signal)
      // 安装器 / 状态入口即使 pyright 缺失或 disabled 也要拿得到产物声明：
      // 直接映射 definition.artifacts，不经过 resolveServer / 设置启用状态。
      const artifacts = definition?.artifacts
      if (artifacts === undefined) return []
      const mapped = artifacts.map((artifact) => mapLanguageServiceArtifact(artifact))
      throwIfAborted(context.signal)
      return mapped
    },
    async settingsFor(context) {
      throwIfAborted(context.signal)
      const settingsFor = definition.settingsFor
      if (settingsFor === undefined) return {}
      const settings = await settingsFor(context.root, context.env)
      throwIfAborted(context.signal)
      return settings
    },
    async inspect(context) {
      throwIfAborted(context.signal)
      if (!providerSettingsOf(context).enabled) {
        return {
          available: false,
          reason:
            'python#pyright is disabled by its "enabled" setting; enable the Python language server to start it',
        }
      }
      const inspect = definition.inspect
      if (inspect === undefined) {
        const spec = await definition.resolveServer(lspResolveContextOf(context))
        throwIfAborted(context.signal)
        return { available: spec !== undefined }
      }
      const inspection = await inspect(lspResolveContextOf(context))
      throwIfAborted(context.signal)
      return mapLanguageServiceInspection(inspection)
    },
    async sourceRoots(context) {
      throwIfAborted(context.signal)
      if (!providerSettingsOf(context).enabled) return []
      const sourceRoots = definition.sourceRoots
      if (sourceRoots === undefined) return []
      const roots = await sourceRoots(lspResolveContextOf(context))
      throwIfAborted(context.signal)
      return mapLanguageServiceSourceRoots(roots)
    },
  }
}

/**
 * 本包对 language-server provider 的本地扩展（交叉类型，不改 shared 冻结契约）。
 *
 * `artifacts` 是可选的：安装器端点可在 `resolveServer` 不可用（pyright 缺失 /
 * `enabled=false`）时直接向 provider 取产物声明（含 server 的 install 规格）。
 */
export type PythonLanguageServerProvider = LanguageServerProvider & {
  artifacts?(context: LanguageServerResolveContext): Promise<readonly LanguageServerArtifact[]>
}

/**
 * 创建本包内置的 Python 重构 companion LSP provider（`python#refactor`）。
 *
 * 背景：真实 pyright 1.1.414 的 `codeActionProvider` 只声明 `quickfix` /
 * `source.organizeImports`，对 `only:['refactor']` 返回空；因此本包用
 * `python-refactor.ts` 的纯逻辑 + `refactor-server.ts` 的极简 LSP server 提供真实的
 * `refactor.extract`（Extract Variable）。它是独立的 **companion language-server**
 * （仅声明 `codeActions`），不与 `python#pyright` 抢 feature：
 * - 引擎按 `(providerId, root)` 各自管理会话，收到编辑器 overlay 后 didOpen/didChange
 *   全量同步文档，因此重构基于未保存的当前文本，不读磁盘旧内容；
 * - 进程由 v2 `LanguageServerEngine` 经 `ExecutionPort` 按需启动（本 provider 只返回
 *   launch spec，不自己 spawn）；
 * - pyright 的 quickfix / codeAction 仍由 `python#pyright` 独立返回，二者在
 *   `codeActions`（aggregate）里按 providerId 区分、去重，不互相覆盖。
 */
export function createPythonRefactorProvider(): PythonLanguageServerProvider {
  const scriptPath = fileURLToPath(new URL('./refactor-server.js', import.meta.url))
  return {
    ...providerBaseOf('refactor'),
    role: 'language-server',
    features: featuresOf('refactor'),
    async resolveServer(context) {
      throwIfAborted(context.signal)
      return {
        command: process.execPath,
        args: [scriptPath],
        transport: 'stdio',
      }
    },
    async inspect(context) {
      throwIfAborted(context.signal)
      return { available: true, version: '1.0.0', source: 'builtin' }
    },
  }
}

/** 类型层次 provider 的构造选项。 */
export interface PythonTypeHierarchyProviderOptions {
  /** 只读工作区端口（或获取器）；注册处按请求从 `platform.portsFor` 懒取。 */
  readonly workspace?: (() => WorkspaceReadPort | undefined) | WorkspaceReadPort | undefined
  /** 单次索引的文件上限（默认 400）。 */
  readonly maxFiles?: number | undefined
}

/**
 * 创建 Python 类型层次 native-semantic provider（`python#type-hierarchy`）。
 *
 * Pyright 1.1.414 没有 `typeHierarchyProvider`（方法也未实现），因此这里用本包
 * Lezer 解析 `.py` / `.pyi` 的类与基类关系，只声明真实实现的三个 typeHierarchy
 * feature。它不声明 callHierarchy（仍由 `python#pyright` 提供），也不声明任何 LSP
 * feature，不抢 pyright 的 provider 选择。工作区读取一律经注入的只读端口，不直接
 * 读盘 / 不联网 / 不 spawn。
 */
export function createPythonTypeHierarchyProvider(
  options: PythonTypeHierarchyProviderOptions = {},
): NativeSemanticProvider {
  const resolveWorkspace = (): WorkspaceReadPort | undefined =>
    typeof options.workspace === 'function' ? options.workspace() : options.workspace
  return {
    ...providerBaseOf('type-hierarchy'),
    role: 'native-semantic',
    features: featuresOf('type-hierarchy'),
    async handle<K extends FeatureId>(
      feature: K,
      _version: number,
      request: FeatureRequest<K>,
      ctx: ProviderCallContext,
    ): Promise<FeatureResponse<K>> {
      throwIfAborted(ctx.signal)
      const result = await handlePythonTypeHierarchyRequest(feature, request, ctx, resolveWorkspace(), {
        ...(options.maxFiles === undefined ? {} : { maxFiles: options.maxFiles }),
      })
      throwIfAborted(ctx.signal)
      return result as unknown as FeatureResponse<K>
    },
  }
}

// ─────────────────────────── Run ───────────────────────────

const LAUNCH_ORIGINS: readonly LaunchOrigin[] = ['gutter', 'dialog', 'suggestion', 'agent', 'migration']

function launchOriginOf(value: unknown): LaunchOrigin | undefined {
  return typeof value === 'string' && (LAUNCH_ORIGINS as readonly string[]).includes(value)
    ? (value as LaunchOrigin)
    : undefined
}

/**
 * v1 `RunTypeRegistration` → v2 `RunTemplate`。
 *
 * `argvAtLaunch` 来自模板或它绑定的 via（Python 的 via 声明了 `argvAtLaunch: true`）；
 * v1 的 `configEditor` 是编辑器声明，不是 v2 `configSchema`（JSON Schema），不硬塞。
 */
export function runTemplateOf(runType: RunTypeRegistration, via?: LaunchViaRegistration): RunTemplate {
  const argvAtLaunch = runType.argvAtLaunch === true || via?.argvAtLaunch === true
  return {
    id: runType.id,
    label: runType.label,
    via: runType.via,
    ...(runType.toolchainKind === undefined ? {} : { toolchainKind: runType.toolchainKind }),
    ...(runType.debugTarget === undefined ? {} : { debugTarget: runType.debugTarget }),
    ...(runType.debuggable === undefined ? {} : { debuggable: runType.debuggable }),
    ...(argvAtLaunch ? { argvAtLaunch: true } : {}),
  }
}

/** v2 `request.toolchain` → `DevToolchain`（`runtime`，或工具链解析结果的 `path`）。 */
function devToolchainOf(value: Readonly<Record<string, unknown>> | undefined): DevToolchain {
  const raw = value ?? {}
  const runtime = nonEmptyString(raw.runtime) ?? nonEmptyString(raw.path)
  const compiler = nonEmptyString(raw.compiler)
  const buildTool = nonEmptyString(raw.buildTool)
  const env = isRecord(raw.env) ? stringRecordOf(raw.env) : undefined
  return {
    ...(runtime === undefined ? {} : { runtime }),
    ...(compiler === undefined ? {} : { compiler }),
    ...(buildTool === undefined ? {} : { buildTool }),
    ...(env === undefined ? {} : { env }),
  }
}

/**
 * v2 `RunArgvRequest` → 包内 `RunArgvInput`。
 *
 * `config` 按 `LaunchConfig` 兼容形状读取：`anchor.file` / `run.module` /
 * `run.argv` / `programArgs` / `cwd` / `env`；另接受顶层 `file` / `module` / `args`
 * 作为便捷别名（`args` 是 `programArgs` 的别名）。v2 请求没有的工具链引用、端口策略、
 * 模板 options 等字段在 Python resolveArgv 里不被消费，用默认值填充。
 */
export function runArgvInputOf(request: RunArgvRequest): RunArgvInput {
  const raw = isRecord(request.config) ? request.config : {}
  const anchorRaw = isRecord(raw.anchor) ? raw.anchor : undefined
  const runRaw = isRecord(raw.run) ? raw.run : undefined
  const file = nonEmptyString(anchorRaw?.file) ?? nonEmptyString(raw.file)
  const line = finiteNumber(anchorRaw?.line)
  const anchor: LaunchAnchor | undefined =
    file === undefined ? undefined : { file, ...(line === undefined ? {} : { line }) }
  const moduleName = nonEmptyString(runRaw?.module) ?? nonEmptyString(raw.module)
  const run: LaunchStep = {
    via: nonEmptyString(runRaw?.via) ?? PYTHON_VIA_ID,
    argv: stringArrayOf(runRaw?.argv) ?? [],
    ...(moduleName === undefined ? {} : { module: moduleName }),
    display: typeof runRaw?.display === 'string' ? runRaw.display : '',
  }
  const config: LaunchConfig = {
    id: typeof raw.id === 'string' ? raw.id : '',
    name: typeof raw.name === 'string' ? raw.name : '',
    kind: request.templateId,
    origin: launchOriginOf(raw.origin) ?? 'dialog',
    ...(anchor === undefined ? {} : { anchor }),
    cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
    run,
    programArgs: stringArrayOf(raw.programArgs) ?? stringArrayOf(raw.args) ?? [],
    vmArgs: stringArrayOf(raw.vmArgs) ?? [],
    env: stringRecordOf(raw.env),
    maxInstances: finiteNumber(raw.maxInstances) ?? 1,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  }
  return {
    root: request.root,
    config,
    toolchain: devToolchainOf(request.toolchain),
    platform: request.platform,
    ...(request.mode === undefined ? {} : { mode: request.mode }),
    ...(request.debugPort === undefined ? {} : { debugPort: request.debugPort }),
  }
}

/** run provider 的构造选项（与 `createPythonRunDomainContributions` 同一份依赖）。 */
export interface PythonRunProviderOptions {
  readonly fs?: (() => FsLike<unknown> | undefined) | undefined
  readonly debug?: PythonDebugRuntime | undefined
}

/**
 * 创建 Python 的 run provider（`python#run`）。
 *
 * `templates` / `resolveArgv` 直接委托包内运行模板；`prepare` 在 Python 没有
 * preparations 的前提下如实返回 `{ok:true}`（不虚构安装/构建步骤）。
 */
export function createPythonRunProvider(options: PythonRunProviderOptions = {}): RunProvider {
  const contribution = createPythonRunDomainContributions({
    ...(options.fs === undefined ? {} : { fs: options.fs }),
    ...(options.debug === undefined ? {} : { debug: options.debug }),
  })
  const contributorRunTypes = contribution.runTypes ?? []
  const contributorVias = contribution.vias ?? []
  const runTypes = new Map(contributorRunTypes.map((runType) => [runType.id, runType]))
  const vias = new Map(contributorVias.map((via) => [via.id, via]))
  const templates: readonly RunTemplate[] = contributorRunTypes.map((runType) =>
    runTemplateOf(runType, vias.get(runType.via)),
  )

  return {
    ...providerBaseOf('run'),
    role: 'run',
    capabilities: capabilitiesOf('run'),
    async templates(request, ctx) {
      throwIfAborted(ctx.signal)
      if (request.languageId !== undefined && request.languageId !== PYTHON_LANGUAGE_ID) return []
      return templates.map((template) => ({ ...template }))
    },
    async prepare(request, ctx): Promise<RunPreparationResult> {
      throwIfAborted(ctx.signal)
      if (!runTypes.has(request.templateId)) {
        const reason = `unknown Python run template "${request.templateId}"`
        return {
          ok: false,
          reason,
          failure: {
            providerId: PYTHON_V2_PROVIDER_IDS.run,
            domain: 'resolution',
            code: 'not-found',
            message: reason,
          },
        }
      }
      // Python run 没有 preparations（v1 时代也没有；v2 由 prepare 如实返回空成功）。
      return { ok: true }
    },
    async resolveArgv(request, ctx): Promise<RunArgvResolution> {
      throwIfAborted(ctx.signal)
      const runType = runTypes.get(request.templateId)
      if (runType === undefined || runType.resolveArgv === undefined) {
        return {
          ok: false,
          kind: 'configuration',
          reason: `unknown Python run template "${request.templateId}"`,
        }
      }
      const resolution = await runType.resolveArgv(runArgvInputOf(request))
      throwIfAborted(ctx.signal)
      return resolution
    },
  }
}

// ─────────────────────────── Toolchain ───────────────────────────

/**
 * v2 工具链请求 → 包内 `ToolchainResolveContext`。
 *
 * 约定：`request.project` 是项目工具链选择（扁平字符串记录，如 `{python: '/venv'}`），
 * `request.global` 是本工具链 kind 的全局设置切片（`{path, venv, packageManager}`）。
 * 为兼容宿主可能传入的包装形状，另接受 `project.toolchain` 嵌套记录与
 * `global.python` / `global.toolchain` 嵌套记录（同键时顶层字符串优先）；非字符串值
 * 被忽略。
 */
export function toolchainResolveContextOf(request: ToolchainResolveRequest): ToolchainResolveContext {
  const project = isRecord(request.project) ? request.project : {}
  const projectNested = isRecord(project['toolchain']) ? stringRecordOf(project['toolchain']) : {}
  const global = isRecord(request.global) ? request.global : {}
  const globalNested = isRecord(global['python'])
    ? stringRecordOf(global['python'])
    : isRecord(global['toolchain'])
      ? stringRecordOf(global['toolchain'])
      : {}
  return {
    root: request.root,
    platform: request.platform,
    projectToolchain: { ...projectNested, ...stringRecordOf(project) },
    settings: { ...globalNested, ...stringRecordOf(global) },
  }
}

/** 工具链解析结果 → v2 `ToolchainResolved`（env 由 `spec.envOf` 计算）。 */
export function toolchainResolvedOf(
  spec: Pick<PythonToolchainSpec, 'kind' | 'envOf'>,
  request: ToolchainResolveRequest,
  resolved: ToolchainResolvedPath,
): ToolchainResolved {
  return {
    kind: spec.kind,
    path: resolved.path,
    ...(resolved.version === undefined ? {} : { version: resolved.version }),
    ...(resolved.source === undefined ? {} : { source: resolved.source }),
    env: spec.envOf(resolved, stringRecordOf(request.env), request.platform),
  }
}

/** 工具链版本探测（与 index.ts 的 `runBuildCommand` 形状一致）。 */
export type PythonToolchainRun = (
  argv: readonly string[],
  options: { readonly cwd: string; readonly platform: string },
) => Promise<{ readonly code: number | null; readonly out: string; readonly err: string }>

/** toolchain provider 的构造选项。 */
export interface PythonToolchainProviderOptions {
  readonly fs?: (() => FsLike<unknown> | undefined) | undefined
  /** 版本探测用的子进程执行器（省略 = 版本未知）。 */
  readonly run?: PythonToolchainRun | undefined
}

/**
 * 创建 Python 的 toolchain provider（`python#toolchain`）。
 *
 * 复用 `createPythonToolchainSpec`：解析链、路径归一化、`envOf` 保持不变；
 * `inspect` 用同一份 resolve 事实 + `probeVersion`；不实现 `install`（manifest 不列）。
 */
export function createPythonToolchainProvider(
  options: PythonToolchainProviderOptions = {},
): ToolchainProvider {
  const spec = createPythonToolchainSpec({
    fs: options.fs ?? (() => undefined),
    ...(options.run === undefined ? {} : { run: options.run }),
  })

  return {
    ...providerBaseOf('toolchain'),
    role: 'toolchain',
    capabilities: capabilitiesOf('toolchain'),
    async resolve(request, ctx) {
      throwIfAborted(ctx.signal)
      const resolved = await spec.resolve(toolchainResolveContextOf(request))
      throwIfAborted(ctx.signal)
      if (resolved === undefined) return undefined
      return toolchainResolvedOf(spec, request, resolved)
    },
    async inspect(request, ctx) {
      throwIfAborted(ctx.signal)
      const resolved = await spec.resolve(toolchainResolveContextOf(request))
      if (resolved === undefined) {
        return {
          available: false,
          reason:
            'no Python interpreter is configured for this workspace, or the configured interpreter does not exist',
        }
      }
      const version = resolved.version ?? (await spec.probeVersion(resolved.path))
      throwIfAborted(ctx.signal)
      return {
        available: true,
        path: resolved.path,
        ...(version === undefined ? {} : { version }),
      }
    },
  }
}

// ─────────────────────────── Debug Adapter（debugpy） ───────────────────────────

/**
 * debugpy 实际支持的能力（九项词表中 `PYTHON_DEBUG_CAPABILITIES` 为 true 的项）。
 *
 * 与 `src/debugpy.ts` 的布尔表同源；manifest 的 `debugpy.capabilities` 必须与它一致。
 */
export const PYTHON_DEBUG_ADAPTER_CAPABILITIES: readonly string[] = Object.freeze(
  DEBUG_ADAPTER_CAPABILITIES.filter((capability) => PYTHON_DEBUG_CAPABILITIES[capability]),
)

/** v1 `DebugAdapterLocation` → v2 `AdapterLaunchSpec`。 */
export function mapDebugAdapterLocation(location: DebugAdapterLocation): AdapterLaunchSpec {
  return {
    transport: location.transport,
    ...(location.command === undefined ? {} : { command: location.command }),
    ...(location.args === undefined ? {} : { args: [...location.args] }),
    ...(location.env === undefined ? {} : { env: { ...location.env } }),
    ...(location.host === undefined ? {} : { host: location.host }),
    ...(location.port === undefined ? {} : { port: location.port }),
  }
}

function tcpEndpointOf(host: string | undefined, port: number): DebugEndpoint | undefined {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined
  const trimmed = host?.trim()
  return {
    transport: 'tcp',
    ...(trimmed === undefined || trimmed === '' ? {} : { host: trimmed }),
    port,
  }
}

function portOf(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isInteger(value) ? value : undefined
  if (typeof value !== 'string' || !/^\d+$/u.test(value.trim())) return undefined
  const port = Number(value.trim())
  return Number.isInteger(port) ? port : undefined
}

/** 解析 `host:port`（支持 `[::1]:port` 与 `tcp://` 前缀）。 */
function parseHostPort(value: string): DebugEndpoint | undefined {
  const trimmed = value.trim().replace(/^tcp:\/\//u, '')
  const bracket = /^\[([^\]]+)\]:(\d+)$/u.exec(trimmed)
  if (bracket !== null) return tcpEndpointOf(bracket[1], Number(bracket[2]))
  const colon = trimmed.lastIndexOf(':')
  if (colon <= 0) return undefined
  const port = portOf(trimmed.slice(colon + 1))
  if (port === undefined) return undefined
  return tcpEndpointOf(trimmed.slice(0, colon), port)
}

/**
 * 从冻结的 `DebugScenario` 推导 debugpy 需要的 TCP 端点。
 *
 * 冻结的 DTO 没有 endpoint 字段；按以下顺序读取（都没有 = undefined）：
 * 1. `request.env.DEBUGPY_PORT`（+ 可选 `DEBUGPY_HOST`，默认 `127.0.0.1`）；
 * 2. `target.url` 的 `tcp://host:port`；
 * 3. `request.args` 里 debugpy 自己的 `--listen host:port` / `--listen=host:port`。
 *
 * 端点缺失时 v1 debugpy 适配器同样返回 undefined（它不提供 stdio 适配器形态）。
 */
export function debugEndpointOfScenario(scenario: DebugScenario): DebugEndpoint | undefined {
  const env = scenario.request.env
  const envPort = portOf(env?.['DEBUGPY_PORT'])
  if (envPort !== undefined) {
    return tcpEndpointOf(env?.['DEBUGPY_HOST'] ?? DEBUGPY_LISTEN_HOST, envPort)
  }
  const url = scenario.target.url?.trim()
  if (url !== undefined && url.startsWith('tcp://')) {
    const fromUrl = parseHostPort(url)
    if (fromUrl !== undefined) return fromUrl
  }
  const args = scenario.request.args ?? []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === undefined) continue
    let address: string | undefined
    if (arg === '--listen') address = args[index + 1]
    else if (arg.startsWith('--listen=')) address = arg.slice('--listen='.length)
    if (address === undefined) continue
    const parsed = parseHostPort(address)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

/** debug-adapter provider 的构造选项。 */
export interface PythonDebugAdapterProviderOptions {
  /** 调试运行时（index.ts 与 v1 语言注册共用同一实例；缺省 = 新建默认运行时）。 */
  readonly debug?: PythonDebugRuntime | undefined
}

/**
 * 创建 Python 的 debug-adapter provider（`python#debugpy`）。
 *
 * 复用 `createPythonDebugRuntime().adapter.resolveAdapter`：只支持 `process` 目标；
 * launch 走 v1 的本地 debugpy 可用性探测，attach 只看端点。
 */
export function createPythonDebugAdapterProvider(
  options: PythonDebugAdapterProviderOptions = {},
): DebugAdapterProvider {
  const runtime = options.debug ?? createPythonDebugRuntime()
  const adapter = runtime.adapter
  return {
    ...providerBaseOf('debugpy'),
    role: 'debug-adapter',
    capabilities: capabilitiesOf('debugpy'),
    targetKinds: targetKindsOf('debugpy'),
    async resolveAdapter(scenario, ctx) {
      throwIfAborted(ctx.signal)
      if (scenario.languageId !== PYTHON_LANGUAGE_ID || scenario.targetKind !== 'process') {
        return undefined
      }
      const endpoint = debugEndpointOfScenario(scenario)
      const cwd = scenario.target.cwd ?? scenario.request.cwd
      const context: DebugAdapterResolveContext = {
        root: ctx.root,
        platform: process.platform,
        mode: scenario.request.kind,
        ...(endpoint === undefined ? {} : { endpoint }),
        ...(cwd === undefined ? {} : { cwd }),
        log: (message: string) => ctx.log('info', message),
      }
      const location = adapter.resolveAdapter?.(context)
      if (location === undefined) return undefined
      return mapDebugAdapterLocation(location)
    },
  }
}

// ─────────────────────────── Debug Locator ───────────────────────────

/**
 * 从 locator 来源生成一个 Python 调试场景。
 *
 * - `run-config`：生成 `python:run-config:<id>`，launch / process；
 * - `test-item`：生成 `python:test-item:<id>`，launch / process；
 * - `build-task`、非 python 语言、run-config 的非 process 目标：不生成（undefined）。
 *
 * 冻结 DTO 里没有文件 / 端口 / 测试运行参数，所以场景保持最小（无 prelaunch、无
 * adapter、无 args）；核心拿到后按需补目标信息或让用户选。
 */
export function debugScenarioOfSource(source: DebugLocateSource): DebugScenario | undefined {
  if (source.kind === 'build-task') return undefined
  if (source.languageId !== undefined && source.languageId !== PYTHON_LANGUAGE_ID) return undefined
  if (source.kind === 'run-config' && source.targetKind !== undefined && source.targetKind !== 'process') {
    return undefined
  }
  const id = source.id.trim()
  if (id === '') return undefined
  const label = source.kind === 'run-config' ? `Python run: ${id}` : `Python test: ${id}`
  return {
    id: `python:${source.kind}:${id}`,
    label,
    languageId: PYTHON_LANGUAGE_ID,
    targetKind: 'process',
    request: { kind: 'launch' },
    target: { kind: 'process' },
  }
}

/** 创建 Python 的 debug-locator provider（`python#debug-locator`）。 */
export function createPythonDebugLocatorProvider(): DebugLocatorProvider {
  return {
    ...providerBaseOf('debug-locator'),
    role: 'debug-locator',
    capabilities: capabilitiesOf('debug-locator'),
    async locate(request, ctx) {
      throwIfAborted(ctx.signal)
      const scenario = debugScenarioOfSource(request.source)
      return scenario === undefined ? [] : [scenario]
    },
  }
}

// ─────────────────────────── 导出汇总（供注册 / 测试） ───────────────────────────

/** v2 provider 的构造依赖（注册函数把它们分发给各工厂）。 */
export interface PythonV2ProviderDeps {
  readonly fs?: (() => FsLike<unknown> | undefined) | undefined
  readonly debug?: PythonDebugRuntime | undefined
  readonly run?: PythonToolchainRun | undefined
  readonly host?: PythonLanguageServiceHost | undefined
  readonly probeFs?: (() => ProbeFs | undefined) | undefined
  readonly settings?: (() => LanguageServiceSettingsPort | undefined) | undefined
  /** 根感知的 `python#pyright` provider 设置 getter（注册处从 platform.settingsOf 构造）。 */
  readonly providerSettings?: ((root: string) => Readonly<Record<string, unknown>> | undefined) | undefined
  readonly home?: (() => string) | undefined
  readonly platform?: (() => string) | undefined
}

/**
 * 创建内核内置的 Python v2 provider（pyright / run / toolchain / debugpy /
 * debug-locator）。knowledge、W4 的 ruff 外部工具与 test provider 需要平台的懒
 * 端口/设置 getter，由注册函数单独创建。
 */
export function createPythonV2Providers(deps: PythonV2ProviderDeps = {}): {
  readonly pyright: PythonLanguageServerProvider
  readonly refactor: PythonLanguageServerProvider
  readonly run: RunProvider
  readonly toolchain: ToolchainProvider
  readonly debugpy: DebugAdapterProvider
  readonly debugLocator: DebugLocatorProvider
} {
  return {
    pyright: createPythonLanguageServerProvider({
      ...(deps.host === undefined ? {} : { host: deps.host }),
      ...(deps.probeFs === undefined ? {} : { probeFs: deps.probeFs }),
      ...(deps.settings === undefined ? {} : { settings: deps.settings }),
      ...(deps.providerSettings === undefined ? {} : { providerSettings: deps.providerSettings }),
      ...(deps.home === undefined ? {} : { home: deps.home }),
      ...(deps.platform === undefined ? {} : { platform: deps.platform }),
    }),
    refactor: createPythonRefactorProvider(),
    run: createPythonRunProvider({
      ...(deps.fs === undefined ? {} : { fs: deps.fs }),
      ...(deps.debug === undefined ? {} : { debug: deps.debug }),
    }),
    toolchain: createPythonToolchainProvider({
      ...(deps.fs === undefined ? {} : { fs: deps.fs }),
      ...(deps.run === undefined ? {} : { run: deps.run }),
    }),
    debugpy: createPythonDebugAdapterProvider({
      ...(deps.debug === undefined ? {} : { debug: deps.debug }),
    }),
    debugLocator: createPythonDebugLocatorProvider(),
  }
}
