/**
 * **Vue 单文件组件（SFC）语言插件**（W7：v2-only）。
 *
 * 语言身份（`vue` / `.vue`）、编辑器贡献与 Volar language-server provider 走
 * Language Platform v2（`dsh-pack.json` + `registerVueV2`）；运行模板 `vue-dev`
 * 与浏览器调试适配器同样由 v2 provider 承载。
 *
 * | 面 | 内容 | 注册面 |
 * |---|---|---|
 * | 语言 / 编辑器 / 服务 / 运行 / 调试 | v2 manifest（`vue`、编辑器贡献、language-server / run / vue-debugger provider） | `devtoolsLanguagePlatform` |
 * | 运行 / 调试锚点 | Vue 项目 `package.json` dev 脚本行（`want: 'vue'`） | `devtoolsRunAnchors` |
 * | 运行领域 | `vue-dev` 模板（执行策略复用 core 的 `command`） | `devtoolsRunDomain` |
 *
 * v1 语言 / 调试 / 语言服务设置注册面已删除；shared v1 类型在包内本地化
 * （`contracts.ts` / `language-service/types.ts`）。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { RunAnchorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'
import { VUE_LANGUAGE_LABEL } from './capabilities.js'
import type { RunDomainRegistry } from './contracts.js'
import { createVueRunDomain } from './run.js'
import { createVueRunAnchor } from './run-anchor.js'
import { registerVueV2, type LanguagePlatformLike } from './v2/index.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 运行锚点面（`want: 'vue'`，ADR-0024 第 8 条）。 */
    devtoolsRunAnchors: RunAnchorRegistry
    /** runs 的领域注册面（runTypes / vias / devLoops；`register` 返回注销闭包）。 */
    devtoolsRunDomain: RunDomainRegistry
  }
}

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-lang-vue'

/** 静态依赖：运行锚点与运行领域注册面都由 runs 提供；没装 runs 时等待，不报错。 */
export const inject = ['devtoolsRunAnchors', 'devtoolsRunDomain']

export { VUE_LANGUAGE_LABEL } from './capabilities.js'
export { createVueRunAnchor, materializeVueAnchor } from './run-anchor.js'
export {
  VUE_DEBUG_ADAPTER_ID,
  VUE_DEBUG_CAPABILITIES,
  VUE_DEV_SERVER_RETRY_MS,
  VUE_DEV_SERVER_TIMEOUT_MS,
  createVueDebugAdapter,
  findFreeBrowserPort,
  waitForDevServer,
} from './debug/browser.js'
export type { VueDebugAdapter, VueDebugAdapterDeps } from './debug/browser.js'
export type {
  VueBrowserConnectOptions,
  VueBrowserConnector,
  VueBrowserFinder,
  VueBrowserPortFinder,
  VueDevServerWaiter,
} from './debug/browser.js'
export {
  VUE_DEV_MISSING_ARGV_REASON,
  VUE_RUN_CONTRIBUTOR_ID,
  VUE_RUN_TYPE_ID,
  VUE_RUN_VIA_ID,
  createVueRunDomain,
  resolveVueDevArgv,
} from './run.js'
export {
  VUE_LANGUAGE_SERVICE_CAPABILITIES,
  VueLanguageServiceHost,
  nodeProbeFs,
  vueSpawnEnvOf,
} from './language-service/definition.js'
export type { VueLanguageServiceHostOptions, VueResolution } from './language-service/definition.js'
export type {
  LanguageServiceEffectiveSettings,
  LanguageServiceEffectiveValue,
  LanguageServiceSettingsPort,
} from './language-service/ports.js'
export {
  MISSING_TYPESCRIPT_HINT,
  MISSING_TYPESCRIPT_REASON,
  MISSING_VUE_SERVER_HINT,
  MISSING_VUE_SERVER_REASON,
  NO_PROJECT_CONFIG_HINT,
  SERVER_ARTIFACT_ID,
  TYPESCRIPT_RUNTIME_ID,
  TYPESCRIPT_RUNTIME_INSTALL_PLAN,
  TYPESCRIPT_RUNTIME_PIN,
  VUE_INSTALL_PLAN,
  VUE_LANGUAGE_SERVER,
  VUE_EXTENSIONS,
  VUE_LANGUAGE_ID,
  VUE_LANGUAGE_SERVER_PACKAGE,
  VUE_SERVICE_ID,
  VUE_STATUS_LABEL_KEY,
  VUE_SUPPORTED_SERVER_MAJORS,
  configuredServerCommandOf,
  incompatibleServerReasonOf,
  isSupportedServerVersion,
  locateConfiguredTypeScriptSdk,
  locateManagedServer,
  locateManualServer,
  locateTypeScriptSdk,
  managedTypeScriptSdkRootOf,
  packageRootCandidatesOf,
  parseJsonConfig,
  pickManagedServerCandidate,
  projectConfigFactsOf,
  serverBinaryNamesOf,
  serverMajorOf,
  serverSourceLabel,
  serverVersionOf,
  stripJsonComments,
  typeScriptSourceLabel,
  typeScriptTsdkOfConfiguredPath,
} from './language-service/locate.js'
export type {
  IncompatibleServer,
  ManagedServerCandidate,
  ProbeFs,
  ServerLocation,
  ServerResolution,
  ServerSource,
  TypeScriptLocation,
  TypeScriptSource,
  VueProjectFacts,
} from './language-service/locate.js'
// ── W5：v2 manifest / provider（v1 注册保持不动）──
export {
  VUE_HIERARCHY_FEATURES,
  VUE_PACK_ID,
  VUE_V2_MANIFEST,
  createVueHierarchyProvider,
  createVueLanguageServerProvider,
  createVueRunProvider,
  registerVueV2,
} from './v2/index.js'
export type {
  LanguagePlatformLike,
  RegisterVueV2Options,
  VueV2Registration,
} from './v2/index.js'

/**
 * 挂载 Vue 语言能力（文件语言 + Volar + `vue-dev` 运行类型 + 浏览器调试适配器）。
 *
 * @param ctx - host 根上下文。
 */
export function apply(ctx: Context): void {
  /*
   * 运行/调试锚点：`.vue` 与 Vue 项目 package.json 的 dev 脚本行材质化成 `vue-dev`
   * 配置（独立注册面 `ctx.devtoolsRunAnchors`）。
   */
  ctx.effect(
    () => ctx.devtoolsRunAnchors.register(createVueRunAnchor()),
    'dsh-devtools-lang-vue: vue run anchor',
  )

  /*
   * 运行领域注册：`vue-dev` 模板（浏览器调试目标）；执行策略复用 core 的 `command`。
   * v1 contributor / preparations 已删除，准备步骤由 v2 RunProvider.prepare 承担。
   */
  ctx.effect(
    () => ctx.devtoolsRunDomain.register(createVueRunDomain()),
    'dsh-devtools-lang-vue: run domain',
  )
  /*
   * v2（W5 / W7）：平台内核存在时注册 manifest + 语言 + language-server / run /
   * vue-debugger provider；平台缺席时安静跳过（锚点与领域注册仍生效）。注入作用域
   * 随平台服务生命周期回收（卸载时 manifest / provider 一并注销）。
   * 语言服务宿主由注册函数按平台 `settingsOf` 建默认宿主（W8：根感知 artifact 适配）。
   */
  if (typeof ctx.inject === 'function') {
    ctx.inject(['devtoolsLanguagePlatform'], (scope) => {
      const platform = scope.get('devtoolsLanguagePlatform') as unknown as LanguagePlatformLike | undefined
      if (platform === undefined) return
      scope.effect(
        () => {
          const registration = registerVueV2(platform)
          return () => registration.dispose()
        },
        'dsh-devtools-lang-vue: v2 providers',
      )
    })
  }
}
