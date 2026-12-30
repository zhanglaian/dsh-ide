/**
 * Language Platform v2 —— v2 LSP 语义引擎公开入口。
 *
 * - {@link LanguageServerEngine}：实现内核 `LanguageServerGatewayHandler`，按
 *   `(providerId, root, languageId?)` 管理会话，懒启动、握手收窄、超时/取消、退出重启；
 * - {@link LspSession}：单会话（进程/stdio、initialize、文档同步、诊断缓存）；
 * - {@link attachLspEngine}：宿主接线辅助（把 onCapabilities 接到
 *   `platform.reportProviderHealth` 并 `setLanguageServerHandler`）；
 * - 纯转换函数（`convert*` / `buildFeatureParams` / 能力映射 / 帧解析）供单测与复用。
 *
 * 运行前提：进程只经注入的 `ExecutionPort.start` 启动（本目录不 import child_process）；
 * 文档通过 `LspDocumentSource` 读取；工作区相对 URI 在边界转成 LSP `file://` URI。
 */
export {
  LanguageServerEngine,
  attachLspEngine,
  LSP_ENGINE_LOG_LIMIT,
  LSP_ENGINE_LOG_LINE_LIMIT,
} from './engine.js'
export type {
  AttachLspEngineOptions,
  LanguageServerEngineOptions,
  LspFailureRecord,
  LspSessionStatus,
} from './engine.js'
export { LspSession } from './session.js'
export type {
  LspDocumentSource,
  LspSessionOptions,
  LspSessionState,
  LspSessionStopInfo,
} from './session.js'
export * from './capabilities.js'
export * from './convert.js'
export * from './params.js'
export * from './protocol.js'
export * from './settings.js'
export * from './uri.js'
