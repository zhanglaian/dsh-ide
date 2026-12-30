/**
 * Vue SFC 的 v2 浏览器调试适配器（W5 / ADR-0036）。
 *
 * 实现不重写：直接复用包内 `createVueDebugAdapter(deps)`
 * （`vue-browser`：等 dev server 可达、启动 / 连接托管浏览器、交回页面 CDP 后端）。
 * 本文件只做 v2 → 本地上下文的映射：
 *
 * - `root` ← `ProviderCallContext.root`；
 * - `cwd` ← `scenario.target.cwd ?? scenario.request.cwd`（v1 `basePath`：dev server
 *   项目根，用于把 `/src/App.vue` 映射回工作区文件）；
 * - `mode` ← `scenario.request.kind`；
 * - `url` ← `scenario.target.url`（v1 语义：浏览器页面地址，由运行配置的 expected
 *   port 推出；缺失时 v1 `createBackend` 抛出可读错误，不猜端口）；
 * - `log` ← `ctx.log('debug', message)`；
 * - `platform` ← `process.platform`。
 *
 * 能力与 manifest 一致：v1 九项能力位里只有 `attach` / `evaluate` 为 true，因此只
 * 声明这两项；目标只有 `browser`（v1 `target: 'browser'`）。
 */
import type {
  DebugAdapterProvider,
  DebugScenario,
  ProviderCallContext,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type {
  DebugAdapterResolveContext,
  DebugAdapterCapabilities,
} from '../contracts.js'
import { createVueDebugAdapter, type VueDebugAdapterDeps } from '../debug/browser.js'
import { vueProviderDescriptor } from './manifest.js'

/** v2 调试适配器的 canonical provider id（manifest 本地 key：`vue-debugger`）。 */
export const VUE_DEBUG_PROVIDER_ID = 'vue#vue-debugger'

/** 只支持 `vue` 语言（v1 `DebugAdapterDefinition.languageIds` 同值）。 */
const VUE_DEBUG_LANGUAGES: readonly string[] = Object.freeze(['vue'])

/**
 * v2 `DebugScenario` + `ProviderCallContext` → v1 `DebugAdapterResolveContext`。
 *
 * @param scenario - 调试场景（浏览器目标）。
 * @param ctx - provider 调用上下文（root / log / 取消信号）。
 * @returns 可交给 v1 Vue 调试适配器 `createBackend` 的上下文。
 */
export function vueDebugResolveContextOf(
  scenario: DebugScenario,
  ctx: ProviderCallContext,
): DebugAdapterResolveContext {
  const cwd = scenario.target.cwd ?? scenario.request.cwd
  return {
    root: ctx.root,
    ...(cwd === undefined ? {} : { cwd }),
    platform: process.platform,
    mode: scenario.request.kind,
    ...(scenario.target.url === undefined ? {} : { url: scenario.target.url }),
    log: (message) => ctx.log('debug', message),
  }
}

/**
 * 造 Vue 的 v2 浏览器调试适配器（`vue#vue-debugger`）。
 *
 * @param deps - v1 适配器依赖（连接 / 找 Chrome / 空闲端口 / 等 dev server；默认生产
 *   实现；单测注入假实现，不启动真实 Chrome / dev server）。
 * @returns v2 `DebugAdapterProvider`（只实现 `createBackend`，targetKinds `['browser']`）。
 * @throws manifest 未声明 / 角色不符或 v1 注册没有 `createBackend` 时抛（接线错误）。
 */
export function createVueDebugAdapterProvider(deps?: VueDebugAdapterDeps): DebugAdapterProvider {
  const descriptor = vueProviderDescriptor('vue-debugger')
  if (descriptor.role !== 'debug-adapter' || !('targetKinds' in descriptor)) {
    throw new Error('vue manifest provider "vue-debugger" is not a debug-adapter with targetKinds')
  }
  const adapter = createVueDebugAdapter(deps ?? {})
  const createBackend = adapter.createBackend
  const debugDescriptor = descriptor as DebugAdapterProvider
  return {
    ...debugDescriptor,
    targetKinds: [...debugDescriptor.targetKinds],
    async createBackend(scenario: DebugScenario, ctx: ProviderCallContext) {
      if (!VUE_DEBUG_LANGUAGES.includes(scenario.languageId)) {
        ctx.log('warn', `the Vue browser debug adapter does not support language "${scenario.languageId}"`)
        return undefined
      }
      if (scenario.targetKind !== 'browser' || scenario.target.kind !== 'browser') {
        ctx.log(
          'warn',
          `the Vue browser debug adapter only debugs browser targets; scenario "${scenario.id}" targets "${scenario.targetKind}"`,
        )
        return undefined
      }
      const context = vueDebugResolveContextOf(scenario, ctx)
      // v1 适配器自己的可读错误（缺页面 URL / 缺 Chrome / dev server 不可达）原样上抛，
      // 由 resolveDebugExecution 归一为 provider-failed（不吞掉原因、不猜端口）。
      return await createBackend(context)
    },
  }
}
