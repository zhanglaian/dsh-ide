/**
 * **Python 语言插件**（W7：v2-only）。
 *
 * | 面 | 内容 | 注册面 |
 * |---|---|---|
 * | 语言 / 编辑器 / 语言服务 / 运行 / 工具链 / 调试 / 测试 / 检查 / 格式化 / 知识 | v2 manifest（`dsh-pack.json` + `registerPythonV2`） | `devtoolsLanguagePlatform`（可选 inject） |
 * | 运行锚点 | `.py` 文件 gutter ▶（`want: 'python'`） | `devtoolsRunAnchors` |
 * | 运行领域 | `python` 运行模板 + `python` 执行策略 | `devtoolsRunDomain` |
 *
 * ## 不再有的 v1 注册面（W7）
 *
 * `devtoolsLanguages` / `devtoolsRunContributions` / `devtoolsToolchains` /
 * `devtoolsLanguageServices` / `devtoolsLanguageServiceSettings` 均已删除；本包
 * 不再静态 inject 或注册它们。pyright 适配器、运行 / 工具链 / debugpy 业务保留在
 * 本包，但契约类型本地化为 `src/contracts.ts`。
 *
 * ## 懒取核心端口 / 没装 runs 时
 *
 * - 运行锚点与运行领域面由 runs 提供（静态 inject）：没装 runs 时插件等待，不报错；
 * - v2 平台（`devtoolsLanguagePlatform`）通过可选 `ctx.inject` 注册：平台缺席时
 *   安静跳过，锚点与运行领域注册照常生效；
 * - fs / subprocess 仍用 `ctx.get(...)` 懒取，缺失时各自降级。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import { createDevtoolsLog } from '@zhangzhian/dsh-ide-shared/log'
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import type { RunAnchorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'
import { createPythonRunAnchor } from './capabilities.js'
import { Config, configOf, type PythonConfig } from './config.js'
import type { RunDomainRegistry } from './contracts.js'
import { createPythonDebugRuntime } from './debugpy.js'
import { createDebugpyInstaller } from './debugpy-runtime.js'
import { createPythonRunDomainContributions } from './run.js'
import type { BuildSubprocess } from './subprocess.js'
import { registerPythonV2, type LanguagePlatformLike } from './v2/register.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 核心提供的运行锚点注册面（gutter ▶ provider；ADR-0024 第 8 条）。 */
    devtoolsRunAnchors: RunAnchorRegistry
    /** runs 提供的运行领域注册面（runTypes / vias / devLoops；本地结构类型）。 */
    devtoolsRunDomain: RunDomainRegistry
  }
}

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-lang-python'

/** 静态依赖：运行锚点与运行领域注册面都由 runs 提供（没装 runs 时插件等待）。 */
export const inject = ['devtoolsRunAnchors', 'devtoolsRunDomain']

export { Config }
export type { PythonConfig }
export {
  PYTHON_EXTENSIONS,
  PYTHON_LANGUAGE_ID,
  createPythonRunAnchor,
} from './capabilities.js'
export { PythonLanguageServiceHost } from './language-service/definition.js'
export type { PythonLanguageServiceHostOptions, PythonResolution } from './language-service/definition.js'
export type {
  LanguageServiceEffectiveSettings,
  LanguageServiceEffectiveValue,
  LanguageServiceSettingsPort,
} from './language-service/ports.js'
export {
  MISSING_PYRIGHT_HINT,
  PYRIGHT_INSTALL_PLAN,
  PYRIGHT_LANGUAGE_SERVER,
  PYTHON_SERVICE_ID,
  interpreterBinaryNamesOf,
  configuredInterpreterOf,
  discoverInterpreter,
  locateInterpreter,
  locateServer,
  projectConfigFactsOf,
  pyprojectPyrightFactsOf,
  pyrightAnalysisFactsOf,
  serverVersionOf,
  venvInterpreterOf,
  venvRootOfInterpreter,
} from './language-service/locate.js'
export type {
  InterpreterResolution,
  InvalidVirtualEnvironment,
  ProbeFs,
  PyrightAnalysisFacts,
  PyrightProjectFacts,
  PythonInterpreter,
  ServerLocation,
  ServerSource,
} from './language-service/locate.js'
export {
  PYTHON_RUN_DOMAIN_ID,
  PYTHON_RUN_TYPE_ID,
  PYTHON_VIA_ID,
  createPythonRunDomainContributions,
  materializePythonAnchor,
} from './run.js'
export type { PythonRunDeps } from './run.js'
export {
  DEBUGPY_LISTEN_HOST,
  PYTHON_DEBUG_ADAPTER_ID,
  PYTHON_DEBUG_CAPABILITIES,
  createPythonDebugRuntime,
  debugpyArgv,
  probeDebugpy,
} from './debugpy.js'
export type {
  DebugpyArgvInput,
  DebugpyProbe,
  DebugpyProbeResult,
  PythonDebugRuntime,
  PythonDebugRuntimeOptions,
} from './debugpy.js'
export {
  DEBUGPY_INSTALL_TIMEOUT_MS,
  DEBUGPY_VERSION_RANGE,
  MANAGED_DEBUGPY_DIR,
  autoInstallAllowedOf,
  createDebugpyInstaller,
  debugpyInstallArgv,
  debugpyInstallCommand,
  managedDebugpyDirOf,
} from './debugpy-runtime.js'
export type {
  DebugpyCommandResult,
  DebugpyInstallFs,
  DebugpyInstallLog,
  DebugpyInstaller,
  DebugpyInstallerOptions,
  DebugpyResolution,
  DebugpyRunner,
} from './debugpy-runtime.js'
// ── v2 manifest / provider（W5 / W7）──
export {
  PYTHON_DEBUG_ADAPTER_CAPABILITIES,
  PYTHON_PACK_ID,
  PYTHON_V2_MANIFEST,
  PYTHON_V2_PROVIDER_IDS,
  createPythonDebugAdapterProvider,
  createPythonDebugLocatorProvider,
  createPythonLanguageServerProvider,
  createPythonRunProvider,
  createPythonToolchainProvider,
  registerPythonV2,
} from './v2/index.js'
export type {
  LanguagePlatformLike,
  PythonDebugAdapterProviderOptions,
  PythonLanguageServerProviderOptions,
  PythonRunProviderOptions,
  PythonToolchainProviderOptions,
  PythonV2ProviderDeps,
  PythonV2Registration,
  RegisterPythonV2Options,
} from './v2/index.js'

/**
 * 挂载 Python 能力。
 *
 * @param ctx - host 根上下文。
 * @param rawConfig - loader 校验前 / 直接 apply 的配置（当前不消费）。
 */
export function apply(ctx: Context, rawConfig?: PythonConfig): void {
  void configOf(rawConfig)
  const fs = (): FsLike<unknown> | undefined => ctx.get('fs') as FsLike<unknown> | undefined
  const subprocess = (): BuildSubprocess | undefined => ctx.get('subprocess') as BuildSubprocess | undefined

  /*
   * ★ 票 06 / 票 10：调试运行时同时喂给运行领域（debug 启动前的 debugpy 保证 +
   *   PYTHONPATH 注入）与 v2 debug-adapter provider。**同一个实例** ——
   *   `resolveArgv` 记下的工具链解释器就是适配器随后探测 / attach 用的那个解释器。
   *   托管安装器带宿主日志（安装开始 / 结果各一行；失败带 pip 尾巴）。
   */
  const debug = createPythonDebugRuntime({
    installer: createDebugpyInstaller({ log: createDevtoolsLog(ctx, 'info') }),
  })

  /*
   * ★ Tax-01 / ADR-0024 第 8 条：gutter 锚点登记在独立注册面。
   *   `want: 'python'` / `.py` 匹配逐字不变（旧 gutter ▶ 行为零回归）。
   */
  ctx.effect(
    () => ctx.devtoolsRunAnchors.register(createPythonRunAnchor()),
    'dsh-devtools-lang-python: gutter anchors',
  )
  /*
   * 运行领域注册（W7）：run 模板 + 执行策略登记到 `ctx.devtoolsRunDomain`；
   * v1 contributor / preparations 包装已删除（Python 无 preparations，v2
   * `RunProvider.prepare` 如实返回空成功）。
   */
  ctx.effect(
    () => ctx.devtoolsRunDomain.register(createPythonRunDomainContributions({ fs, debug })),
    'dsh-devtools-lang-python: run domain',
  )
  /*
   * v2（W5 / W7）：平台组件装载时注册 Python 的 manifest + language + 全部 provider
   * （pyright / ruff-format / ruff-lint / test / run / toolchain / debugpy /
   * debug-locator / knowledge）。平台缺席时安静跳过；knowledge 的 workspace 端口由
   * registerPythonV2 在注册后用 portsFor 懒绑定。
   */
  if (typeof ctx.inject === 'function') {
    ctx.inject(['devtoolsLanguagePlatform'], (scope) => {
      const platform = scope.get('devtoolsLanguagePlatform') as unknown as LanguagePlatformLike | undefined
      if (platform === undefined) return
      scope.effect(
        () => {
          const registration = registerPythonV2(platform, {
            fs,
            subprocess,
            debug,
          })
          return () => registration.dispose()
        },
        'dsh-devtools-lang-python: v2 providers',
      )
    })
  }
}
