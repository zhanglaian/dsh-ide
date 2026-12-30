/**
 * Vue SFC 语言包的 v2 manifest 声明（W5）。
 *
 * `dsh-pack.json` 是声明式事实来源；这里的 `VUE_V2_MANIFEST` 是同一份内容的
 * TypeScript 常量（注册函数直接使用；单测断言两者逐字一致）。
 *
 * - 语言 `vue` 的扩展名逐字取自现有 `locate.ts`（`.vue`）；
 * - 编辑器贡献（v2 `EditorLanguageContribution`，W5）：`editor` 声明 `vue-editor`
 *   （语法 + 片段），客户端半登记同源贡献；
 * - language-server 的 feature 列表由 v1 `VUE_LANGUAGE_SERVICE_CAPABILITIES` 的 11 位
 *   逐项映射为 v2 `FeatureId`（全部 version 1）；
 * - run provider 服务 `vue` 的 `vue-dev` 模板（浏览器调试目标）；
 * - debug-adapter `vue-debugger` 复用 v1 浏览器适配器（`createBackend` 同进程 CDP
 *   后端；ADR-0036 增补了 v2 的 `createBackend` 钩子）。能力只声明 v1 实际为 true 的
 *   `attach` / `evaluate`（不虚报），目标 `browser`。
 */
import type { DshPackManifest, FeatureRef, ProviderDescriptor } from '@zhangzhian/dsh-ide-shared/language-v2'
import { manifestProviderDescriptor } from '@zhangzhian/dsh-ide-shared/language-v2'
import { VUE_EXTENSIONS, VUE_LANGUAGE_ID } from '../language-service/locate.js'

/** 包 id（canonical provider id 前缀：`vue#<local>`）。 */
export const VUE_PACK_ID = 'vue'

/**
 * v1 `VUE_LANGUAGE_SERVICE_CAPABILITIES`（11 位）→ v2 feature 引用（全部 v1）。
 */
export const VUE_LANGUAGE_SERVER_FEATURES: readonly FeatureRef[] = Object.freeze([
  { id: 'definition', version: 1 },
  { id: 'declaration', version: 1 },
  { id: 'typeDefinition', version: 1 },
  { id: 'references', version: 1 },
  { id: 'implementation', version: 1 },
  { id: 'hover', version: 1 },
  { id: 'completion', version: 1 },
  { id: 'documentSymbols', version: 1 },
  { id: 'workspaceSymbols', version: 1 },
  { id: 'diagnostics', version: 1 },
  { id: 'rename', version: 1 },
  // Volar 2.2.12 真实 capabilities.codeActionProvider：codeActionKinds 含
  // quickfix / refactor / refactor.extract / refactor.inline / refactor.rewrite /
  // source.fixAll / source.organizeImports，resolveProvider: true。
  { id: 'codeActions', version: 1 },
])

/**
 * `vue#hierarchy`（native-semantic）提供的 6 个层级 feature。
 *
 * Volar 2.2.12 的 `initialize` 不声明 `callHierarchyProvider` / `typeHierarchyProvider`，
 * 所以这些 feature 不放在 `vue#language-server` 声明里，由包内 native-semantic 回退
 * 直接用 TypeScript 编译器 API 解析 `.vue` 的脚本文本（见 hierarchy.ts）。
 */
export const VUE_HIERARCHY_FEATURES: readonly FeatureRef[] = Object.freeze([
  { id: 'callHierarchyPrepare', version: 1 },
  { id: 'callHierarchyIncomingCalls', version: 1 },
  { id: 'callHierarchyOutgoingCalls', version: 1 },
  { id: 'typeHierarchyPrepare', version: 1 },
  { id: 'typeHierarchySupertypes', version: 1 },
  { id: 'typeHierarchySubtypes', version: 1 },
])

/**
 * v2 manifest（与包根 `dsh-pack.json` 逐字一致）。
 *
 * 语言服务 feature：v1 的 11 项 + 真实 Volar 2.2.12 握手确认的 `codeActions`（
 * textDocument/codeAction + codeAction/resolve，refactor / source.organizeImports
 * 均有真实输出，见 test/real-v2-vue-refactor.test.mjs 与 README 的能力说明）。
 * test provider：Vitest 经 ExecutionPort 运行（`vue#test`，discover / run /
 * rerunFailed；settings/test.schema.json）。
 */
export const VUE_V2_MANIFEST: DshPackManifest = {
  schemaVersion: 1,
  minPlatformVersion: '2.0.0',
  id: VUE_PACK_ID,
  name: 'Vue SFC',
  languages: [
    {
      id: VUE_LANGUAGE_ID,
      name: 'Vue SFC',
      extensions: [...VUE_EXTENSIONS],
    },
  ],
  editor: [
    {
      id: 'vue-editor',
      languageId: VUE_LANGUAGE_ID,
      syntax: true,
      snippets: ['snippets/vue.json'],
    },
  ],
  providers: [
    {
      id: 'language-server',
      name: 'Vue Language Server',
      role: 'language-server',
      scope: 'language',
      languages: [VUE_LANGUAGE_ID],
      features: VUE_LANGUAGE_SERVER_FEATURES,
      settingsSchema: 'settings/language-server.schema.json',
    },
    {
      id: 'hierarchy',
      name: 'Vue hierarchy (native TypeScript)',
      role: 'native-semantic',
      scope: 'language',
      languages: [VUE_LANGUAGE_ID],
      features: VUE_HIERARCHY_FEATURES,
      availability: 'auto',
      // 低于语言服务默认 priority 0：将来若 Volar 声明并握手确认某个层级能力，
      // 该 feature 优先选语言服务 provider；握手未声明的 feature 仍回退到这里。
      priority: -10,
    },
    {
      id: 'test',
      name: 'Vue tests (Vitest)',
      role: 'test',
      scope: 'language',
      languages: [VUE_LANGUAGE_ID],
      capabilities: ['discover', 'run', 'rerunFailed'],
      availability: 'auto',
      settingsSchema: 'settings/test.schema.json',
    },
    {
      id: 'run',
      name: 'Vue dev server',
      role: 'run',
      scope: 'language',
      languages: [VUE_LANGUAGE_ID],
      capabilities: ['templates', 'resolveArgv'],
    },
    {
      id: 'vue-debugger',
      name: 'Vue browser debugging',
      role: 'debug-adapter',
      scope: 'language',
      languages: [VUE_LANGUAGE_ID],
      capabilities: [
        'attach',
        'conditionalBreakpoints',
        'hitCondition',
        'logPoints',
        'evaluate',
      ],
      targetKinds: ['browser'],
    },
  ],
  permissions: ['project.read', 'process.exec'],
}

/**
 * 按 manifest 声明构造 provider 描述符（运行时注册与 manifest 同源，避免漂移）。
 *
 * @param localId - manifest 里的包内 provider id。
 * @returns canonical 描述符（`vue#<localId>`）。
 * @throws manifest 未声明该 provider 时抛（接线错误）。
 */
export function vueProviderDescriptor(
  localId: 'language-server' | 'hierarchy' | 'test' | 'run' | 'vue-debugger',
): ProviderDescriptor {
  const provider = (VUE_V2_MANIFEST.providers ?? []).find((item) => item.id === localId)
  if (provider === undefined) throw new Error(`vue manifest has no provider "${localId}"`)
  const descriptor = manifestProviderDescriptor(VUE_V2_MANIFEST, provider)
  if (provider.role !== 'debug-adapter') return descriptor
  return {
    ...descriptor,
    ...(provider.targetKinds === undefined ? {} : { targetKinds: [...provider.targetKinds] }),
    ...(provider.configSchema === undefined ? {} : { configSchema: provider.configSchema }),
  } as ProviderDescriptor
}
