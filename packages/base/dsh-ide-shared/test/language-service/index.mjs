/**
 * **通用语言服务测试缝**统一入口（票 01；ADR-0023 第 10 条 / spec 实现决策 7）。
 *
 * 三件套：
 * - `fake-lsp-server.mjs`：真实 stdio JSON-RPC 的假 LSP server（可直接 spawn）；
 * - `fake-lsp-client.mjs`：最小 stdio 客户端 + 假 server 启动器（测试不 mock 协议）；
 * - `fake-language-service.mjs`：假 `LanguageServiceDefinition` / 注册 / 安装计划。
 *
 * 后续票（02 管理器、06 TS/JS、08 Python、10 加固）从这里 import 同一套缝，不要各造
 * 第二套假协议：
 *
 * ```js
 * import {
 *   createFakeLanguageService,
 *   createFakeLanguageRegistration,
 *   fakeLspServerFlags,
 *   startFakeLspClient,
 * } from '../../test/language-service/index.mjs'
 * ```
 */
export {
  FAKE_LSP_SERVER_PATH,
  FAKE_SERVER_DEFAULT_CAPABILITIES,
  FAKE_SERVER_VERSION,
  fakeLspServerFlags,
  parseFakeServerArgs,
} from './fake-lsp-server.mjs'
export { FakeLspClient, encodeLanguageServerFrame, startFakeLspClient } from './fake-lsp-client.mjs'
export {
  FAKE_ARTIFACT_INSTALL_PLAN,
  FAKE_DISCOVER_ARTIFACT,
  FAKE_LANGUAGE_IDS,
  FAKE_PACKAGE_MANAGER_PLAN,
  FAKE_PACKAGE_ROOT_SHA256_PLAN,
  FAKE_RUNTIME_ARTIFACT,
  FAKE_SERVER_ARTIFACT,
  FAKE_SERVICE_ID,
  createFakeLanguageRegistration,
  createFakeLanguageService,
  createFakeLspServerSpec,
  fakeInitializeOptions,
} from './fake-language-service.mjs'
