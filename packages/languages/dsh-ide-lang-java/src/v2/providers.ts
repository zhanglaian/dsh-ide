/**
 * Java 包的 v2 provider 实现（W5）。
 *
 * 业务逻辑不重写：语言服务直接包 v1 `JavaLanguageServiceAdapter`；运行 provider 包
 * `RunContributor`（模板 / `resolveArgv` / 启动前准备）。调试相关只提供本包能诚实
 * 声明的部分：
 * - 内置调试适配器的**本体**是 runs 的 JDI 后端（同进程 `createBackend`，非外部
 *   DAP；ADR-0036）：本包 v2 描述符声明它真实的三个能力（attach / evaluate /
 *   hotSwap）与 `process` 目标。JDI 后端工厂由宿主经 `registerJavaV2` 的
 *   `debugBackend` 注入（本包不能 import runs）；缺工厂 / 缺 JDWP 端点时
 *   `createBackend` 返回 undefined 并写日志，不假装能启动 DAP 进程。
 * - `debug-locator` 从 run-config / build-task / test-item 生成简单的 launch 场景。
 */
import type {
  ArtifactInstallSpec,
  CompileResult as V2CompileResult,
  DebugAdapterProvider,
  DebugLocateRequest,
  DebugLocatorProvider,
  DebugScenario,
  LanguageServerArtifact,
  LanguageServerDocumentProtocol,
  LanguageServerInspection,
  LanguageServerProvider,
  LanguageServerResolveContext,
  ProviderCallContext,
  ProviderDiagnostic as V2ProviderDiagnostic,
  RunArgvRequest,
  RunArgvResolution,
  RunPrepareBuildPort,
  RunPrepareRequest,
  RunPreparationResult,
  RunProvider,
  RunTemplate,
  RunTemplateRequest,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type {
  BuildToolContext,
  CompileResult as V1CompileResult,
  DebugAdapterResolveContext,
  DebugBackendLike,
  DebugEndpoint,
  EditorDiagnostic,
  JvmBuildPort,
  LanguageServiceArtifact,
  JavaLanguageServiceAdapter,
  LanguageServiceFailure,
  LanguageServiceInspection,
  LanguageServiceInstallPlan,
  LaunchConfig,
  RunArgvInput,
  RunContributor,
  RunPreparationBuildCall,
  RunPreparationInput,
  RunTypeRegistration,
} from '../contracts.js'
import {
  JAVA_V2_LANGUAGE_ID,
  javaProviderDescriptorOf,
} from './manifest.js'
import {
  javaBinaryArgumentsOf,
  javaBinaryEnvironmentOf,
  mergeJavaV2Settings,
} from './settings.js'
import {
  JAVA_CLASS_FILE_CONTENTS_METHOD,
  LSP_TEXT_DOCUMENT_CONTENT_METHOD,
  classFileContentsMethodsOf,
  classFileSourceOf,
  textOfClassFileResult,
} from '../language-service/class-file.js'
import { JAVA_CHANGE_SIGNATURE_OPERATIONS } from './change-signature.js'

/** v2 设置里关闭语言服务时，inspect 返回的可读原因。 */
export const JAVA_LANGUAGE_SERVER_DISABLED_REASON = 'Java language service is disabled in settings'

/** 错误 → 一行可读原因（不向用户抛栈）。 */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** 普通对象守卫。 */
function recordOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined
}

/** 字符串数组（坏值按空数组）。 */
function stringArrayOf(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

/** 字符串字典（丢掉非字符串项）。 */
function stringRecordOf(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  const record = recordOf(value)
  if (record === undefined) return out
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === 'string') out[key] = item
  }
  return out
}

// ─────────────────────────── 语言服务（jdtls） ───────────────────────────

/** v1 安装计划 → v2 `ArtifactInstallSpec`（保留 v1 动态计划引用，不伪造静态 url/hash）。 */
function installSpecOf(
  artifact: LanguageServiceArtifact,
  plan: LanguageServiceInstallPlan,
): ArtifactInstallSpec {
  if (plan.kind === 'package') {
    return {
      kind: 'package',
      label: artifact.label,
      package: plan.package,
      version: plan.version,
      metadata: {
        manager: plan.manager,
        bin: plan.bin,
        legacyInstallPlan: plan,
      },
    }
  }
  return {
    kind: 'artifact',
    label: artifact.label,
    metadata: {
      verification: plan.verification,
      legacyInstallPlan: plan,
    },
  }
}

/** v1 产物声明 → v2 产物声明（inspect 事实映射；安装规格保留 v1 动态计划）。 */
function serverArtifactsOf(artifacts: readonly LanguageServiceArtifact[]): LanguageServerArtifact[] {
  return artifacts.map((artifact): LanguageServerArtifact => {
    const auto: LanguageServerArtifact['auto'] =
      artifact.auto.kind === 'discover'
        ? { kind: 'discover', reason: artifact.auto.reason }
        : { kind: 'managed', install: installSpecOf(artifact, artifact.auto.install) }
    return {
      id: artifact.id,
      role: artifact.role,
      label: artifact.label,
      auto,
      ...(artifact.requiredForStartup === undefined
        ? {}
        : { requiredForStartup: artifact.requiredForStartup }),
      async inspect(context) {
        try {
          const fact = await artifact.inspect({ root: context.root, env: context.env })
          return {
            present: fact.available,
            ...(fact.version === undefined ? {} : { version: fact.version }),
            ...(fact.path === undefined ? {} : { path: fact.path }),
            ...(fact.reason === undefined ? {} : { reason: fact.reason }),
          }
        } catch (cause) {
          return { present: false, reason: messageOf(cause) }
        }
      },
    }
  })
}

/** v1 检测结果 → v2 检测结果（v1 的 `hint` 在 v2 形状里没有对应字段，丢弃）。 */
function inspectionOf(inspected: LanguageServiceInspection): LanguageServerInspection {
  return {
    available: inspected.available,
    ...(inspected.version === undefined ? {} : { version: inspected.version }),
    ...(inspected.source === undefined ? {} : { source: inspected.source }),
    ...(inspected.reason === undefined ? {} : { reason: inspected.reason }),
  }
}

/** Java v2 语言服务 provider 的接线选项。 */
export interface JavaLanguageServerProviderOptions {
  /**
   * 根感知的 v2 设置读取（`platform.settingsOf('java#jdtls', root).value`）。
   *
   * 核心会把解析后的设置放进 `context.settings`；这个 getter 用于核心尚未把
   * 根感知值传进上下文 / 直接调用 provider 的场景，按 `context.root` 现取。
   */
  readonly settingsOf?: (root: string) => Readonly<Record<string, unknown>> | undefined
}

/**
 * Java v2 语言服务 provider：在 shared `LanguageServerProvider` 之上额外暴露
 * 只读的产物声明入口（供安装器在服务器/JDK 缺失或禁用时也能拿到声明）。
 */
export type JavaLanguageServerProvider = LanguageServerProvider & {
  /**
   * 返回 `server` / `jdk` 产物声明（含 `auto.install` 规格），不依赖
   * `resolveServer` 成功或 `enabled`；没有 service 时返回空数组。
   */
  artifacts?(
    context: LanguageServerResolveContext,
  ): Promise<readonly LanguageServerArtifact[]>
}

/**
 * 造 Java 语言服务的 v2 provider（描述符来自 manifest 的 `jdtls`）。
 *
 * `resolveServer` / `inspect` / `settingsFor` / `recoverStartupFailure` / `sourceRoots`
 * 逐项委派 v1 `JavaLanguageServiceAdapter`；没有 definition 时安静不可用（resolveServer
 * 返回 undefined），不抛。
 *
 * v2 设置里 `enabled=false` 时直接不产出启动规格（不调用 service、不 spawn）；
 * `binary.arguments` / `binary.env` 叠加在 host 产出的 LaunchSpec 上，不改 host
 * 内部的 jdtls argv / env 解析。
 * @param service - 本包 v1 语言服务定义（`JavaLanguageServiceHost.definition()`）。
 * @param options - 可选的根感知 v2 设置 getter。
 * @returns v2 language-server provider。
 */
export function createJavaLanguageServerProvider(
  service: JavaLanguageServiceAdapter | undefined,
  options: JavaLanguageServerProviderOptions = {},
): JavaLanguageServerProvider {
  const descriptor = javaProviderDescriptorOf('jdtls') as LanguageServerProvider
  const settingsFor = service?.settingsFor
  const recoverStartupFailure = service?.recoverStartupFailure
  const sourceRoots = service?.sourceRoots
  const platformSettingsOf = options.settingsOf
  const runtimeSettingsOf = (
    context: LanguageServerResolveContext,
  ): Readonly<Record<string, unknown>> => {
    let fromPlatform: Readonly<Record<string, unknown>> | undefined
    if (platformSettingsOf !== undefined) {
      try {
        fromPlatform = platformSettingsOf(context.root)
      } catch {
        fromPlatform = undefined
      }
    }
    return mergeJavaV2Settings(recordOf(context.settings), fromPlatform)
  }
  /**
   * 虚拟类源码文档协议（供宿主通用文档端点消费，核心不写具体语言）：
   * 先发私有 `java/classFileContents`；服务端声明 LSP 3.18 能力时再降级
   * `workspace/textDocumentContent`；标题 / 来源从 URI 身份推出。
   */
  const documentProtocols: readonly LanguageServerDocumentProtocol[] = [
    {
      scheme: 'jdt',
      content: [
        {
          method: JAVA_CLASS_FILE_CONTENTS_METHOD,
          params: (uri) => ({ uri }),
        },
        {
          method: LSP_TEXT_DOCUMENT_CONTENT_METHOD,
          params: (uri) => ({ uri }),
          when: (capabilities) =>
            classFileContentsMethodsOf(capabilities).includes(LSP_TEXT_DOCUMENT_CONTENT_METHOD),
        },
      ],
      textOf: textOfClassFileResult,
      metaOf: (uri) => {
        const source = classFileSourceOf(uri)
        if (source === undefined) return undefined
        return {
          label: source.className,
          detail: source.origin,
          origin:
            source.originKind === 'jdk'
              ? 'toolchain'
              : source.originKind === 'dependency'
                ? 'dependency'
                : 'server',
        }
      },
    },
  ]
  return {
    ...descriptor,
    documentProtocols,
    // jdtls 1.54 的 Change Signature 需要客户端两步私有协议（表单输入）；标准
    // workspace/executeCommand 对它返回 -32601。操作声明在这里，核心只做白名单转发。
    operations: JAVA_CHANGE_SIGNATURE_OPERATIONS,
    async artifacts(
      _context: LanguageServerResolveContext,
    ): Promise<readonly LanguageServerArtifact[]> {
      return service === undefined ? [] : serverArtifactsOf(service.artifacts ?? [])
    },
    async resolveServer(context) {
      const settings = runtimeSettingsOf(context)
      if (settings['enabled'] === false) return undefined
      if (service === undefined) return undefined
      const spec = await service.resolveServer({ root: context.root, env: context.env })
      if (spec === undefined) return undefined
      const artifacts = serverArtifactsOf(service.artifacts ?? [])
      const extraArgs = javaBinaryArgumentsOf(settings)
      const extraEnv = javaBinaryEnvironmentOf(settings)
      const baseEnv = spec.env === undefined ? undefined : { ...spec.env }
      const mergedEnv =
        Object.keys(extraEnv).length === 0
          ? baseEnv
          : { ...(baseEnv ?? {}), ...extraEnv }
      return {
        command: spec.command,
        args: [...(spec.args ?? []), ...extraArgs],
        ...(mergedEnv === undefined ? {} : { env: mergedEnv }),
        ...(spec.initializationOptions === undefined
          ? {}
          : { initializationOptions: spec.initializationOptions }),
        ...(spec.settings === undefined ? {} : { settings: spec.settings }),
        ...(spec.languageIdMap === undefined ? {} : { languageIdMap: { ...spec.languageIdMap } }),
        ...(artifacts.length === 0 ? {} : { artifacts }),
        transport: 'stdio',
      }
    },
    async inspect(context): Promise<LanguageServerInspection> {
      const settings = runtimeSettingsOf(context)
      if (settings['enabled'] === false) {
        return { available: false, reason: JAVA_LANGUAGE_SERVER_DISABLED_REASON }
      }
      if (service === undefined) {
        return { available: false, reason: 'no Java language service definition is available' }
      }
      if (service.inspect !== undefined) {
        return inspectionOf(await service.inspect({ root: context.root, env: context.env }))
      }
      const available =
        (await service.resolveServer({ root: context.root, env: context.env })) !== undefined
      return {
        available,
        ...(available ? {} : { reason: 'the Java language server is not available' }),
      }
    },
    ...(settingsFor === undefined
      ? {}
      : {
          async settingsFor(
            context: LanguageServerResolveContext,
          ): Promise<Readonly<Record<string, unknown>>> {
            return await settingsFor(context.root, context.env)
          },
        }),
    ...(recoverStartupFailure === undefined
      ? {}
      : {
          async recoverStartupFailure(context): Promise<boolean> {
            const failure: LanguageServiceFailure = {
              code: context.failure.code as LanguageServiceFailure['code'],
              message: context.failure.message,
              ...(context.failure.logTail === undefined
                ? {}
                : { logTail: [context.failure.logTail] }),
            }
            return await recoverStartupFailure({
              root: context.root,
              env: context.env,
              failure,
            })
          },
        }),
    ...(sourceRoots === undefined
      ? {}
      : {
          async sourceRoots(context) {
            const roots = await sourceRoots({ root: context.root, env: context.env })
            return roots.map((root) => ({
              path: root.path,
              kind: root.kind,
              ...(root.label === undefined ? {} : { label: root.label }),
            }))
          },
        }),
  }
}

// ─────────────────────────── 调试适配器（内置 JDI） ───────────────────────────

/**
 * 同进程 JDI 后端工厂形状（由宿主 `runs` 注入；本包不能 import runs）。
 *
 * 输入是 v1 `DebugAdapterResolveContext`（与本包 v2 → v1 映射后的上下文同形），返回
 * v1 `createJavaDebugAdapter(deps).createBackend` 交出的 JDI 后端句柄。
 */
export type JavaDebugBackendFactory = (
  context: DebugAdapterResolveContext,
) => Promise<DebugBackendLike | undefined> | DebugBackendLike | undefined

/** `createJavaDebugAdapterProvider` 的选项。 */
export interface JavaDebugAdapterProviderOptions {
  /**
   * 同进程 JDI 后端工厂。真实接线由 runs 提供 `devtoolsJvmDebugBackend`
   * （`createJavaDebugAdapter(deps).createBackend`）并经 Java 插件入口的
   * `registerJavaV2({ debugBackend })` 注入；缺省时 provider 的 `createBackend`
   * 返回 undefined（`resolveDebugExecution` 给 debug/unavailable 可读失败）。
   */
  readonly createBackend?: JavaDebugBackendFactory
}

/** 合法 TCP 端口（否则 undefined）。 */
function validPort(value: number): number | undefined {
  return Number.isInteger(value) && value > 0 && value <= 65_535 ? value : undefined
}

/** 从一段 JDWP 参数里找端口（`--jdwp-port=5005` / `jdwp=5005` / `address=…:5005`）。 */
function jdwpPortOfToken(token: string): number | undefined {
  const inline = /^(?:--jdwp-port=|jdwp=)(\d+)$/u.exec(token)
  if (inline?.[1] !== undefined) return validPort(Number(inline[1]))
  const address = /\baddress=(?:[^,\s]*:)?(\d+)(?=,|\s|$)/u.exec(token)
  if (address?.[1] !== undefined) return validPort(Number(address[1]))
  return undefined
}

/** 把环境变量值切成参数 token（简单引号处理；不改写内容）。 */
function optionTokens(value: string): readonly string[] {
  const tokens: string[] = []
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/gu
  for (const match of value.matchAll(pattern)) {
    const token = match[1] ?? match[2] ?? match[3]
    if (token !== undefined && token !== '') tokens.push(token)
  }
  return tokens
}

/**
 * 从调试场景里显式携带的事实推导 JDWP TCP 端点。
 *
 * 只读 `request.args` 与 `JAVA_TOOL_OPTIONS` / `JDK_JAVA_OPTIONS` / `_JAVA_OPTIONS`
 * 里的 JDWP 声明；找不到就返回 undefined（不猜默认端口）。
 *
 * @param scenario - v2 调试场景。
 * @returns JDWP TCP 端点或 undefined。
 */
export function javaJdwpEndpointOf(scenario: DebugScenario): DebugEndpoint | undefined {
  const tokens: string[] = [...(scenario.request.args ?? [])]
  for (const key of ['JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS']) {
    const value = scenario.request.env?.[key]
    if (value !== undefined && value.trim() !== '') tokens.push(...optionTokens(value))
  }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? ''
    if (token === '--jdwp-port') {
      const next = tokens[index + 1]
      const port = next === undefined ? undefined : validPort(Number(next))
      if (port !== undefined) return { transport: 'tcp', port }
      continue
    }
    const port = jdwpPortOfToken(token)
    if (port !== undefined) return { transport: 'tcp', port }
  }
  return undefined
}

/**
 * v2 `DebugScenario` + `ProviderCallContext` → v1 `DebugAdapterResolveContext`。
 *
 * v2 `DebugTarget` 没有 `modules`（源码目录）字段：JDI 的「类名 → 源码」反查拿不到
 * 运行实例声明的 modules（v1 由核心按目标填），这里不伪造，保留 v1 的空列表语义。
 *
 * @param scenario - 调试场景。
 * @param ctx - provider 调用上下文（root / log / 取消信号）。
 * @returns 可交给注入的 JDI 后端工厂的上下文。
 */
export function javaDebugResolveContextOf(
  scenario: DebugScenario,
  ctx: ProviderCallContext,
): DebugAdapterResolveContext {
  const endpoint = javaJdwpEndpointOf(scenario)
  const cwd = scenario.target.cwd ?? scenario.request.cwd
  return {
    root: ctx.root,
    ...(cwd === undefined ? {} : { cwd }),
    platform: process.platform,
    mode: scenario.request.kind,
    ...(endpoint === undefined ? {} : { endpoint }),
    log: (message) => ctx.log('debug', message),
  }
}

/**
 * 造内置 JDI 调试适配器的 v2 provider（描述符来自 manifest 的 `jdi`）。
 *
 * 能力与 v1 适配器逐项一致：attach / evaluate / hotSwap；launch / 条件断点 / hit /
 * logPoint / setVariable / exceptionBreakpoints 不支持，不声明。它是同进程 JDI
 * 适配器（v1 `createBackend` 语义），只实现 `createBackend`：把场景映射成 v1
 * `DebugAdapterResolveContext` 后委托注入的 `JavaDebugBackendFactory`。
 * 缺工厂 / 缺 JDWP TCP 端点 / 语言或目标不匹配时返回 undefined（写可读日志），
 * 由核心按不可用处理，不猜端口、不静默换源。
 *
 * @param options - 后端工厂（宿主注入）。
 * @returns v2 debug-adapter provider。
 */
export function createJavaDebugAdapterProvider(
  options: JavaDebugAdapterProviderOptions = {},
): DebugAdapterProvider {
  const descriptor = javaProviderDescriptorOf('jdi') as DebugAdapterProvider
  const createBackend = options.createBackend
  return {
    ...descriptor,
    targetKinds: [...descriptor.targetKinds],
    async createBackend(scenario: DebugScenario, ctx: ProviderCallContext) {
      if (scenario.languageId !== JAVA_V2_LANGUAGE_ID) {
        ctx.log('warn', `the built-in JDI debug adapter does not support language "${scenario.languageId}"`)
        return undefined
      }
      if (scenario.targetKind !== 'process' || scenario.target.kind !== 'process') {
        ctx.log(
          'warn',
          `the built-in JDI debug adapter only debugs process targets; scenario "${scenario.id}" targets "${scenario.targetKind}"`,
        )
        return undefined
      }
      if (createBackend === undefined) {
        ctx.log(
          'warn',
          'the built-in JDI backend factory is not wired into the Java v2 package; ' +
            'the host must provide it (runs supplies devtoolsJvmDebugBackend and the Java plugin passes it as debugBackend)',
        )
        return undefined
      }
      const context = javaDebugResolveContextOf(scenario, ctx)
      if (context.endpoint === undefined) {
        ctx.log(
          'warn',
          `Java debugging needs a TCP JDWP endpoint; scenario "${scenario.id}" carried no port ` +
            '(pass --jdwp-port=<port> or an address=...:<port> agentlib option in request.args or JAVA_TOOL_OPTIONS)',
        )
        return undefined
      }
      return await createBackend(context)
    },
  }
}

// ─────────────────────────── 调试场景定位 ───────────────────────────

/**
 * 造 Java 的 v2 debug-locator（描述符来自 manifest 的 `locator`）。
 *
 * 简单可靠映射：`run-config` → launch 场景 + run 前置；`build-task` → launch 场景 +
 * build 前置；`test-item` → launch 场景 + test 前置。来源语言不是 Java 时返回空。
 * @returns v2 debug-locator provider。
 */
export function createJavaDebugLocatorProvider(): DebugLocatorProvider {
  const descriptor = javaProviderDescriptorOf('locator') as DebugLocatorProvider
  return {
    ...descriptor,
    async locate(request: DebugLocateRequest): Promise<readonly DebugScenario[]> {
      const source = request.source
      if (source.languageId !== undefined && source.languageId !== JAVA_V2_LANGUAGE_ID) return []
      const targetKind = 'process'
      const prelaunch =
        source.kind === 'run-config'
          ? ({ kind: 'run', id: source.id } as const)
          : source.kind === 'build-task'
            ? ({ kind: 'build', id: source.id } as const)
            : ({ kind: 'test', id: source.id } as const)
      const label =
        source.kind === 'run-config'
          ? `Run ${source.id}`
          : source.kind === 'build-task'
            ? `Build ${source.id}`
            : `Test ${source.id}`
      return [
        {
          id: `java:${source.kind}:${source.id}`,
          label,
          languageId: source.languageId ?? JAVA_V2_LANGUAGE_ID,
          targetKind,
          request: { kind: 'launch' },
          prelaunch,
          target: { kind: targetKind },
        },
      ]
    },
  }
}

// ─────────────────────────── 运行（run） ───────────────────────────

/** v1 运行模板 → v2 RunTemplate（保留模板元数据；configEditor 作为 configSchema 透传）。 */
function runTemplateOf(runType: RunTypeRegistration): RunTemplate {
  return {
    id: runType.id,
    label: runType.label,
    via: runType.via,
    ...(runType.toolchainKind === undefined ? {} : { toolchainKind: runType.toolchainKind }),
    ...(runType.debugTarget === undefined ? {} : { debugTarget: runType.debugTarget }),
    ...(runType.debuggable === undefined ? {} : { debuggable: runType.debuggable }),
    ...(runType.argvAtLaunch === undefined ? {} : { argvAtLaunch: runType.argvAtLaunch }),
    ...(runType.configEditor === undefined
      ? {}
      : { configSchema: runType.configEditor as unknown as Readonly<Record<string, unknown>> }),
  }
}

/** v2 `RunArgvRequest.config` → v1 `RunArgvInput.config`（最小 LaunchConfig 投影）。 */
function launchConfigOf(
  templateId: string,
  runType: RunTypeRegistration,
  raw: Readonly<Record<string, unknown>>,
): LaunchConfig {
  const anchorRaw = recordOf(raw['anchor'])
  const anchorFile = typeof anchorRaw?.['file'] === 'string' ? anchorRaw['file'] : undefined
  const anchorMain = typeof anchorRaw?.['mainClass'] === 'string' ? anchorRaw['mainClass'] : undefined
  const runRaw = recordOf(raw['run'])
  const via =
    typeof runRaw?.['via'] === 'string' && runRaw['via'] !== '' ? runRaw['via'] : runType.via
  const argv = stringArrayOf(runRaw?.['argv'])
  const module = typeof runRaw?.['module'] === 'string' ? runRaw['module'] : undefined
  const goals = stringArrayOf(runRaw?.['goals'])
  const display = typeof runRaw?.['display'] === 'string' ? runRaw['display'] : ''
  const optionsRaw = recordOf(raw['options'])
  return {
    id: typeof raw['id'] === 'string' && raw['id'] !== '' ? raw['id'] : 'v2-config',
    name: typeof raw['name'] === 'string' && raw['name'] !== '' ? raw['name'] : templateId,
    kind: templateId,
    origin: 'agent',
    ...(anchorFile === undefined
      ? {}
      : {
          anchor: {
            file: anchorFile,
            ...(anchorMain === undefined ? {} : { mainClass: anchorMain }),
          },
        }),
    cwd: typeof raw['cwd'] === 'string' ? raw['cwd'] : '',
    run: {
      via,
      argv,
      ...(module === undefined ? {} : { module }),
      ...(goals.length === 0 ? {} : { goals }),
      display,
    },
    programArgs: stringArrayOf(raw['programArgs']),
    vmArgs: stringArrayOf(raw['vmArgs']),
    env: stringRecordOf(raw['env']),
    ...(optionsRaw === undefined
      ? {}
      : { options: optionsRaw as unknown as NonNullable<LaunchConfig['options']> }),
    maxInstances:
      typeof raw['maxInstances'] === 'number' && Number.isFinite(raw['maxInstances'])
        ? raw['maxInstances']
        : 1,
    createdAt: typeof raw['createdAt'] === 'string' ? raw['createdAt'] : '',
    updatedAt: typeof raw['updatedAt'] === 'string' ? raw['updatedAt'] : '',
  }
}

/** v2 `RunArgvRequest.toolchain` → v1 `DevToolchain`。 */
function devToolchainOf(raw: Readonly<Record<string, unknown>> | undefined): {
  readonly runtime?: string
  readonly compiler?: string
  readonly buildTool?: string
  readonly buildToolId?: string
  readonly env?: Readonly<Record<string, string>>
} {
  if (raw === undefined) return {}
  const pick = (key: string): string | undefined =>
    typeof raw[key] === 'string' ? (raw[key] as string) : undefined
  const runtime = pick('runtime')
  const compiler = pick('compiler')
  const buildTool = pick('buildTool')
  const buildToolId = pick('buildToolId')
  const envRaw = recordOf(raw['env'])
  return {
    ...(runtime === undefined ? {} : { runtime }),
    ...(compiler === undefined ? {} : { compiler }),
    ...(buildTool === undefined ? {} : { buildTool }),
    ...(buildToolId === undefined ? {} : { buildToolId }),
    ...(envRaw === undefined ? {} : { env: stringRecordOf(envRaw) }),
  }
}

/** Java v2 run provider 选项。 */
export interface JavaRunProviderOptions {
  /**
   * 静态的构建调用面兜底（v1 形状）。正常 v2 路径由宿主把构建端口放进
   * `RunPrepareRequest.build`（`RunPrepareBuildPort`），本字段只在请求没有 `build`
   * 时使用；两者都缺席 = 无构建端口，准备项安静跳过。
   */
  readonly prepareBuild?: RunPreparationInput['build']
}

/**
 * 把 v2 `RunPrepareBuildPort` 适配成 v1 `RunPreparationBuildCall`。
 *
 * v1 的 `JvmBuildPort` 成员签名是「`BuildToolContext` + 参数」，v2 端口是「自带
 * root / platform / env 的请求 DTO」：这里用本次 prepare 的工作区 / 环境 / 取消信号
 * 造一份 `BuildToolContext`，并把 v1 调用翻译成 v2 请求。`request.env` 是生效环境
 * （与随后启动的子进程同一份）；`platform` 取宿主进程平台（与 v1 `jvmBuildCallOf`
 * 一致）。可选成员缺席时抛可读错误——不静默跳过编译。
 *
 * @param port - 宿主绑定的 v2 构建端口。
 * @param request - 本次启动前准备请求（root / env）。
 * @param ctx - run provider 调用上下文（取消信号与日志）。
 * @returns v1 准备步骤认识的构建调用面。
 */
function prepareBuildCallOf(
  port: RunPrepareBuildPort,
  request: RunPrepareRequest,
  ctx: ProviderCallContext,
): RunPreparationBuildCall {
  const context: BuildToolContext = {
    root: request.root,
    platform: process.platform,
    env: { ...request.env },
    // v2 build provider 在自己的注册选项里解析工具链；准备链路不消费这个端口。
    toolchain: { resolve: async () => undefined },
    signal: ctx.signal,
    log: (level, message) => ctx.log(level, message),
  }
  const baseOf = (callCtx: BuildToolContext) => ({
    root: callCtx.root,
    platform: callCtx.platform,
    env: callCtx.env,
  })
  const missing = (method: string): never => {
    throw new Error(`build provider "${port.providerId}" does not implement ${method}()`)
  }
  const build: JvmBuildPort = {
    projectModel: async (callCtx) => await port.projectModel(baseOf(callCtx)),
    unitForFile: async (callCtx, file) =>
      port.unitForFile === undefined
        ? missing('unitForFile')
        : await port.unitForFile({ ...baseOf(callCtx), file }),
    classpath: async (callCtx, unit) =>
      port.classpath === undefined
        ? missing('classpath')
        : await port.classpath({ ...baseOf(callCtx), unit }),
    compile: async (callCtx, unit) =>
      port.compile === undefined
        ? missing('compile')
        : compileResultForPrepare(await port.compile({ ...baseOf(callCtx), unit })),
  }
  return { port: build, context }
}

/** v2 编译诊断 → v1 `EditorDiagnostic`（相对 URI → path；information → info）。 */
function diagnosticForPrepare(diagnostic: V2ProviderDiagnostic): EditorDiagnostic {
  return {
    path: diagnostic.uri,
    line: diagnostic.range.start.line,
    character: diagnostic.range.start.character,
    endLine: diagnostic.range.end.line,
    endCharacter: diagnostic.range.end.character,
    severity: diagnostic.severity === 'information' ? 'info' : diagnostic.severity,
    message: diagnostic.message,
    ...(diagnostic.source === undefined ? {} : { source: diagnostic.source }),
  }
}

/**
 * v2 编译结果 → v1 构建契约的编译结果。
 *
 * v1 准备步骤只关心 `ok/ms/output/reason/initialLog` 与诊断/命令事实：这里把
 * `ProviderDiagnostic`（range + 相对 uri）折回 `EditorDiagnostic`（path + 起止行列），
 * 把 v2 `CompileCommand` 补成 v1 `RunFailureCommand`（v2 DTO 无 cwd；按约定空串 =
 * 工作区根）。
 */
function compileResultForPrepare(result: V2CompileResult): V1CompileResult {
  return {
    ok: result.ok,
    ms: result.ms,
    ...(result.output === undefined ? {} : { output: result.output }),
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    ...(result.initialLog === undefined ? {} : { initialLog: result.initialLog }),
    ...(result.diagnostics === undefined
      ? {}
      : { diagnostics: result.diagnostics.map(diagnosticForPrepare) }),
    ...(result.command === undefined
      ? {}
      : {
          command: {
            label: result.command.label,
            argv: [...result.command.argv],
            cwd: '',
            ...(result.command.exitCode === undefined
              ? {}
              : { exitCode: result.command.exitCode }),
          },
        }),
  }
}

/**
 * 造 Java 的 v2 run provider（描述符来自 manifest 的 `run`）。
 *
 * `templates` 映射 v1 `RunContributor.runTypes`；`resolveArgv` 优先调模板的 v1
 * `resolveArgv`（`java-application` 的单文件 JDWP / 工具链逻辑原样复用），没有时
 * 若配置自带 `run.argv` 则原样返回，否则给可读失败；`prepare` 按 `runTypes` 依次
 * 跑 v1 `RunPreparationRegistration`（请求自带 `build` 时经适配器作为 v1
 * `RunPreparationInput.build` 交给准备步骤）。
 * @param contributor - v1 运行贡献（默认由 `createJavaRunContributions` 生成）。
 * @param options - 可选构建调用面。
 * @returns v2 run provider。
 */
export function createJavaRunProvider(
  contributor: RunContributor,
  options: JavaRunProviderOptions = {},
): RunProvider {
  const descriptor = javaProviderDescriptorOf('run') as RunProvider
  return {
    ...descriptor,
    async templates(_request: RunTemplateRequest): Promise<readonly RunTemplate[]> {
      return (contributor.runTypes ?? []).map(runTemplateOf)
    },
    async resolveArgv(
      request: RunArgvRequest,
      _ctx: ProviderCallContext,
    ): Promise<RunArgvResolution> {
      const runType = (contributor.runTypes ?? []).find((entry) => entry.id === request.templateId)
      if (runType === undefined) {
        return {
          ok: false,
          kind: 'configuration',
          reason: `the Java run provider has no template "${request.templateId}"`,
        }
      }
      const runRaw = recordOf(request.config['run'])
      const argv = stringArrayOf(runRaw?.['argv'])
      /*
       * v1 的核心只在 argv 为空且模板/via 声明 argvAtLaunch 时调用 resolveArgv；
       * 已有显式 argv 时原样 spawn。这里保留同一优先级。
       */
      if (runType.resolveArgv !== undefined && argv.length === 0) {
        const input: RunArgvInput = {
          root: request.root,
          config: launchConfigOf(request.templateId, runType, request.config),
          toolchain: devToolchainOf(request.toolchain),
          platform: request.platform,
          ...(request.mode === undefined ? {} : { mode: request.mode }),
          ...(request.debugPort === undefined ? {} : { debugPort: request.debugPort }),
        }
        try {
          return await runType.resolveArgv(input)
        } catch (cause) {
          return {
            ok: false,
            kind: 'configuration',
            reason: `the Java run template "${request.templateId}" failed to resolve argv: ${messageOf(cause)}`,
          }
        }
      }
      if (argv.length > 0) {
        const display =
          typeof runRaw?.['display'] === 'string' && runRaw['display'] !== ''
            ? runRaw['display']
            : argv.join(' ')
        const cwd = typeof request.config['cwd'] === 'string' ? request.config['cwd'] : undefined
        return {
          ok: true,
          argv,
          display,
          ...(cwd === undefined || cwd === '' ? {} : { cwd }),
        }
      }
      return {
        ok: false,
        kind: 'configuration',
        reason:
          `the Java run template "${request.templateId}" has no argv resolver of its own; ` +
          'supply run.argv (fallback launch is resolved by the build-tool run providers)',
      }
    },
    async prepare(
      request: RunPrepareRequest,
      ctx: ProviderCallContext,
    ): Promise<RunPreparationResult> {
      const preparations = (contributor.preparations ?? []).filter((preparation) =>
        preparation.runTypes.includes(request.templateId),
      )
      if (preparations.length === 0) return { ok: true }
      const runRaw = recordOf(request.config['run'])
      const anchorRaw = recordOf(request.config['anchor'])
      const module =
        typeof request.config['module'] === 'string'
          ? request.config['module']
          : typeof runRaw?.['module'] === 'string'
            ? runRaw['module']
            : ''
      const entryPoint =
        typeof request.config['entryPoint'] === 'string'
          ? request.config['entryPoint']
          : typeof anchorRaw?.['mainClass'] === 'string'
            ? anchorRaw['mainClass']
            : undefined
      const build: RunPreparationInput['build'] =
        request.build !== undefined
          ? prepareBuildCallOf(request.build, request, ctx)
          : options.prepareBuild
      const input: RunPreparationInput = {
        root: request.root,
        config: {
          kind: request.templateId,
          module,
          ...(entryPoint === undefined ? {} : { entryPoint }),
          env: { ...request.env },
        },
        ...(build === undefined ? {} : { build }),
        log: (level, message) => ctx.log(level, message),
      }
      let initialLog = ''
      let ms = 0
      for (const preparation of preparations) {
        try {
          if (!(await preparation.needed(input))) continue
        } catch (cause) {
          const message = `the Java run preparation "${preparation.id}" failed: ${messageOf(cause)}`
          return {
            ok: false,
            reason: message,
            failure: { providerId: descriptor.id, domain: 'run', code: 'prepare-failed', message },
          }
        }
        let result
        try {
          result = await preparation.run(input)
        } catch (cause) {
          const message = `the Java run preparation "${preparation.id}" failed: ${messageOf(cause)}`
          return {
            ok: false,
            reason: message,
            failure: { providerId: descriptor.id, domain: 'run', code: 'prepare-failed', message },
          }
        }
        if (!result.ok) {
          return {
            ok: false,
            reason: result.reason,
            ...(result.initialLog === undefined ? {} : { initialLog: result.initialLog }),
            ...(result.failure === undefined
              ? {}
              : {
                  failure: {
                    providerId: descriptor.id,
                    domain: 'run',
                    code: result.failure.code,
                    message: result.failure.message,
                    ...(result.failure.logTail === undefined
                      ? {}
                      : { logTail: result.failure.logTail.join('\n') }),
                  },
                }),
          }
        }
        if (result.initialLog !== undefined) {
          initialLog = initialLog === '' ? result.initialLog : `${initialLog}\n${result.initialLog}`
        }
        if (result.ms !== undefined) ms += result.ms
      }
      return {
        ok: true,
        ...(initialLog === '' ? {} : { initialLog }),
        ...(ms === 0 ? {} : { ms }),
      }
    },
  }
}
