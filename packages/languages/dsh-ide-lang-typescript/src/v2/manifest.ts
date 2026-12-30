/**
 * TypeScript / JavaScript 语言包的 v2 manifest 声明（W5）。
 *
 * `dsh-pack.json` 是声明式事实来源；这里的 `TYPESCRIPT_V2_MANIFEST` 是同一份内容
 * 的 TypeScript 常量（注册函数直接使用；单测断言两者逐字一致）。
 *
 * - 一个 pack 声明两个语言（`javascript` 与 `typescript`），扩展名逐字取自现有
 *   `capabilities.ts` 的 v1 语言注册（顺序也一致）；
 * - 编辑器贡献（v2 `EditorLanguageContribution`，W5）：`editor` 声明
 *   `javascript-editor` / `typescript-editor` 两项（语法 + 片段），客户端半登记同源贡献；
 * - language-server 的 feature 列表由 v1 `TypeScriptLanguageServiceAdapter.capabilities` 的
 *   11 位逐项映射为 v2 `FeatureId`，再加上 v2 `codeActions`（typescript-language-server
 *   6.1.0 真实握手提供 `codeActionProvider`；重构动作经 `textDocument/codeAction`
 *   返回命令型 `refactor.*` 动作，由 `workspace/executeCommand` 应用）；
 * - run provider 只服务 `typescript` 模板（v1 `typescript` run type 只接受 `.ts` 系
 *   文件）；Node 的 `node` 模板在 runtime-node 的 workspace 级 run provider 上；
 * - debug-adapter `node-debugger` 复用 v1 `runtime-node` 的 Node CDP 后端
 *   （`createBackend`，同进程后端；ADR-0036 增补了 v2 的 `createBackend` 钩子）。
 *   能力按真实 CDP 实现声明 `attach` / `conditionalBreakpoints` / `hitCondition` /
 *   `logPoints` / `evaluate`（不虚报 launch / setVariable / 热替换等）；
 *   `targetKinds: ['process']`。语言按 W5 票面声明 `javascript` 与 `typescript`
 *   （v1 注册面只登记了 `javascript`；v2 在同一个 backend 上接受两者，真实 `.ts`
 *   目标的 sourcemap / 启动方式仍由运行管线与 Node 运行时事实决定）；
 * - test provider（`typescript#test`）：Node 内置测试运行器（`node --test`，默认）
 *   与 Vitest；两者都经宿主 `ExecutionPort`（`project.read` / `process.exec`）。
 *   `languages` 同时声明 `javascript` 与 `typescript`。
 */
import type { DshPackManifest, FeatureRef, ProviderDescriptor } from '@zhangzhian/dsh-ide-shared/language-v2'
import { manifestProviderDescriptor } from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  JAVASCRIPT_EXTENSIONS,
  JAVASCRIPT_LANGUAGE_ID,
  TYPESCRIPT_EXTENSIONS,
  TYPESCRIPT_LANGUAGE_ID,
} from '../capabilities.js'

/** 包 id（canonical provider id 前缀：`typescript#<local>`）。 */
export const TYPESCRIPT_PACK_ID = 'typescript'

/**
 * v1 `TypeScriptLanguageServiceAdapter.capabilities`（11 位）+ v2 codeActions
 * → v2 feature 引用（全部 v1）。
 *
 * 顺序与 v1 定义里的能力位一致，便于对账测试逐项比较。
 */
export const TYPESCRIPT_LANGUAGE_SERVER_FEATURES: readonly FeatureRef[] = Object.freeze([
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
  // typescript-language-server 6.1.0 的 codeActionProvider（含 refactor.*）：
  // tsserver 的 Extract / Move to new file 等重构经 textDocument/codeAction 返回，
  // 执行走 workspace/executeCommand → workspace/applyEdit（宿主 WorkspaceEdit 网关）。
  { id: 'codeActions', version: 1 },
])

/**
 * 原生层级 provider 的 feature 集合（call / type hierarchy 各 3 个）。
 *
 * typescript-language-server 6.1.0 的 `initialize` 不返回 `callHierarchyProvider` /
 * `typeHierarchyProvider`，所以 language-server 不声明这 6 项；由 `typescript#hierarchy`
 * （native-semantic）用本地 TypeScript compiler API 真实计算。若将来自动升级的服务
 * 开始声明，也仍可把对应项加到 language-server 的 features 里由握手收窄。
 */
export const TYPESCRIPT_HIERARCHY_FEATURES: readonly FeatureRef[] = Object.freeze([
  { id: 'callHierarchyPrepare', version: 1 },
  { id: 'callHierarchyIncomingCalls', version: 1 },
  { id: 'callHierarchyOutgoingCalls', version: 1 },
  { id: 'typeHierarchyPrepare', version: 1 },
  { id: 'typeHierarchySupertypes', version: 1 },
  { id: 'typeHierarchySubtypes', version: 1 },
])

/** v2 manifest（与包根 `dsh-pack.json` 逐字一致）。 */
export const TYPESCRIPT_V2_MANIFEST: DshPackManifest = {
  schemaVersion: 1,
  minPlatformVersion: '2.0.0',
  id: TYPESCRIPT_PACK_ID,
  name: 'TypeScript / JavaScript',
  languages: [
    {
      id: JAVASCRIPT_LANGUAGE_ID,
      name: 'JavaScript',
      extensions: [...JAVASCRIPT_EXTENSIONS],
    },
    {
      id: TYPESCRIPT_LANGUAGE_ID,
      name: 'TypeScript',
      extensions: [...TYPESCRIPT_EXTENSIONS],
    },
  ],
  editor: [
    {
      id: 'javascript-editor',
      languageId: JAVASCRIPT_LANGUAGE_ID,
      syntax: true,
      snippets: ['snippets/javascript.json'],
    },
    {
      id: 'typescript-editor',
      languageId: TYPESCRIPT_LANGUAGE_ID,
      syntax: true,
      snippets: ['snippets/typescript.json'],
    },
  ],
  providers: [
    {
      id: 'language-server',
      name: 'TypeScript Language Server',
      role: 'language-server',
      scope: 'language',
      languages: [JAVASCRIPT_LANGUAGE_ID, TYPESCRIPT_LANGUAGE_ID],
      features: TYPESCRIPT_LANGUAGE_SERVER_FEATURES,
      settingsSchema: 'settings/language-server.schema.json',
    },
    {
      id: 'run',
      name: 'TypeScript run',
      role: 'run',
      scope: 'language',
      languages: [TYPESCRIPT_LANGUAGE_ID],
      capabilities: ['templates', 'resolveArgv'],
    },
    {
      id: 'node-debugger',
      name: 'Node.js (CDP)',
      role: 'debug-adapter',
      scope: 'language',
      languages: [JAVASCRIPT_LANGUAGE_ID, TYPESCRIPT_LANGUAGE_ID],
      capabilities: ['attach', 'conditionalBreakpoints', 'hitCondition', 'logPoints', 'evaluate'],
      targetKinds: ['process'],
    },
    {
      id: 'test',
      name: 'TypeScript tests',
      role: 'test',
      scope: 'language',
      languages: [JAVASCRIPT_LANGUAGE_ID, TYPESCRIPT_LANGUAGE_ID],
      capabilities: ['discover', 'run', 'rerunFailed'],
      availability: 'auto',
      settingsSchema: 'settings/test.schema.json',
    },
    {
      id: 'hierarchy',
      name: 'TypeScript hierarchy',
      role: 'native-semantic',
      scope: 'language',
      languages: [JAVASCRIPT_LANGUAGE_ID, TYPESCRIPT_LANGUAGE_ID],
      features: TYPESCRIPT_HIERARCHY_FEATURES,
      availability: 'auto',
    },
  ],
  permissions: ['project.read', 'process.exec'],
}

/**
 * 按 manifest 声明构造 provider 描述符（运行时注册与 manifest 同源，避免漂移）。
 *
 * @param localId - manifest 里的包内 provider id。
 * @returns canonical 描述符（`typescript#<localId>`）。
 * @throws manifest 未声明该 provider 时抛（接线错误）。
 */
export function typescriptProviderDescriptor(
  localId: 'language-server' | 'run' | 'node-debugger' | 'test' | 'hierarchy',
): ProviderDescriptor {
  const provider = (TYPESCRIPT_V2_MANIFEST.providers ?? []).find((item) => item.id === localId)
  if (provider === undefined) throw new Error(`typescript manifest has no provider "${localId}"`)
  const descriptor = manifestProviderDescriptor(TYPESCRIPT_V2_MANIFEST, provider)
  if (provider.role !== 'debug-adapter') return descriptor
  return {
    ...descriptor,
    ...(provider.targetKinds === undefined ? {} : { targetKinds: [...provider.targetKinds] }),
    ...(provider.configSchema === undefined ? {} : { configSchema: provider.configSchema }),
  } as ProviderDescriptor
}
