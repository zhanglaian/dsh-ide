/**
 * Java 的 v2 声明式 manifest（与包根 `dsh-pack.json` 逐字一致）。
 *
 * 只有 v2 语言服务 / 运行 / 测试 / 调试 provider 走这里（v1 注册已删除）。Java 包**不**
 * 声明 toolchain / build：
 * - JDK 工具链解析是 runs 的内置路径（本包没有 `ToolchainSpec`）；
 * - 各构建工具在各自的构建包中声明；
 * - 调试适配器本体是 runs 的 JDI 后端（v2 `java#jdi` 只实现 `createBackend`，
 *   委托宿主经 `registerJavaV2({ debugBackend })` 注入的 JDI 工厂；能力如实声明
 *   attach / evaluate / hotSwap，不虚报 launch）。
 * 编辑器贡献（W5）：`editor` 声明 `java-editor`（语法 + 片段），客户端半登记同源贡献；
 * 本地大纲/折叠结构兜底也由该贡献提供。
 */
import type {
  DshPackManifest,
  FeatureRef,
  ManifestProvider,
  ProviderDescriptor,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { manifestProviderDescriptor } from '@zhangzhian/dsh-ide-shared/language-v2'

/** Java 语言包 id。 */
export const JAVA_V2_PACK_ID = 'java'

/** 语言 id。 */
export const JAVA_V2_LANGUAGE_ID = 'java'

/** v1 `LanguageServiceDefinition.capabilities` 的 11 个能力位 + v2 codeActions → v2 FeatureRef。 */
export const JAVA_SERVER_FEATURES: readonly FeatureRef[] = Object.freeze([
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
  // jdtls 1.54 的 codeActionProvider（resolveProvider: true）：重构动作经
  // textDocument/codeAction + codeAction/resolve 返回真实 WorkspaceEdit。
  { id: 'codeActions', version: 1 },
  // jdtls 的调用层次 / 类型层次（握手不支持时由 v2 引擎收窄，不虚报结果）。
  { id: 'callHierarchyPrepare', version: 1 },
  { id: 'callHierarchyIncomingCalls', version: 1 },
  { id: 'callHierarchyOutgoingCalls', version: 1 },
  { id: 'typeHierarchyPrepare', version: 1 },
  { id: 'typeHierarchySupertypes', version: 1 },
  { id: 'typeHierarchySubtypes', version: 1 },
])

/** 内置 JDI 适配器的 v1 能力位（attach / evaluate / hotSwap）→ v2 角色能力名。 */
export const JAVA_DEBUG_CAPABILITIES: readonly string[] = Object.freeze([
  'attach',
  'evaluate',
  'hotSwap',
])

/** v2 manifest（与 `dsh-pack.json` 相同；测试断言两者 deepEqual）。 */
export const JAVA_V2_MANIFEST: DshPackManifest = Object.freeze({
  schemaVersion: 1,
  minPlatformVersion: '2.0.0',
  id: JAVA_V2_PACK_ID,
  name: 'Java',
  languages: [
    {
      id: JAVA_V2_LANGUAGE_ID,
      name: 'Java',
      extensions: ['.java'],
    },
  ],
  editor: [
    {
      id: 'java-editor',
      languageId: JAVA_V2_LANGUAGE_ID,
      syntax: true,
      snippets: ['snippets/java.json'],
    },
  ],
  providers: [
    {
      id: 'jdtls',
      role: 'language-server',
      name: 'jdtls',
      scope: 'language',
      languages: [JAVA_V2_LANGUAGE_ID],
      features: [...JAVA_SERVER_FEATURES],
      priority: 100,
      activation: { lazy: true },
      settingsSchema: 'settings/jdtls.schema.json',
    },
    {
      id: 'jdi',
      role: 'debug-adapter',
      name: 'Java built-in JDI',
      scope: 'language',
      languages: [JAVA_V2_LANGUAGE_ID],
      capabilities: [...JAVA_DEBUG_CAPABILITIES],
      targetKinds: ['process'],
    },
    {
      id: 'locator',
      role: 'debug-locator',
      name: 'Java debug locator',
      scope: 'language',
      languages: [JAVA_V2_LANGUAGE_ID],
      capabilities: ['locate'],
    },
    {
      id: 'run',
      role: 'run',
      name: 'Java run',
      scope: 'workspace',
      capabilities: ['templates', 'prepare', 'resolveArgv'],
    },
    {
      id: 'test',
      role: 'test',
      name: 'Java tests',
      scope: 'language',
      languages: [JAVA_V2_LANGUAGE_ID],
      capabilities: ['discover', 'run', 'rerunFailed'],
      availability: 'auto',
      settingsSchema: 'settings/test.schema.json',
    },
  ],
  permissions: ['project.read', 'process.exec'],
} satisfies DshPackManifest)

/**
 * 取一条 manifest 声明的 canonical 描述符（manifest ←→ descriptor 单一事实来源）。
 *
 * `manifestProviderDescriptor` 不复制 `debug-adapter` 的 `targetKinds` / `configSchema`
 * （角色专属字段），这里补上；内核注册调试适配器需要非空 `targetKinds`。
 * @param localId - manifest 内的 provider key。
 * @returns canonical descriptor（不含方法）。
 */
export function javaProviderDescriptorOf(localId: string): ProviderDescriptor {
  const declared = (JAVA_V2_MANIFEST.providers ?? []).find((provider) => provider.id === localId)
  if (declared === undefined) {
    throw new Error(`java v2 manifest has no provider "${localId}"`)
  }
  return descriptorFor(JAVA_V2_MANIFEST, declared)
}

/**
 * 把 manifest 里的一条声明转成运行时描述符（含调试适配器专属字段）。
 * @param manifest - 所属 manifest。
 * @param declared - manifest 里的 provider 声明。
 * @returns canonical descriptor。
 */
export function descriptorFor(manifest: DshPackManifest, declared: ManifestProvider): ProviderDescriptor {
  const descriptor = manifestProviderDescriptor(manifest, declared)
  if (declared.role !== 'debug-adapter') return descriptor
  return {
    ...descriptor,
    ...(declared.targetKinds === undefined ? {} : { targetKinds: [...declared.targetKinds] }),
    ...(declared.configSchema === undefined ? {} : { configSchema: declared.configSchema }),
  } as ProviderDescriptor
}
