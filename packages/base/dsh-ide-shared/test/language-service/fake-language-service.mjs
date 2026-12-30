/**
 * **假语言适配器**（`LanguageServiceDefinition` 的测试实现；票 01 测试缝）。
 *
 * 为什么单独一份：票 02（通用管理器）、票 06（TS/JS）、票 08（Python）、票 10
 * （生命周期加固）都要在「一个真实 stdio 的假 LSP server + 一个最简适配器定义」上
 * 测端到端。适配器只回答「怎么定位/启动/配置/安装、声明哪些能力」，不实现协议 ——
 * 协议在 `fake-lsp-server.mjs`，这正是 ADR-0023 要求的分层。
 *
 * 复用方式（相对路径 import，测试期不需要 npm 发布）：
 *
 * ```js
 * import {
 *   createFakeLanguageService,
 *   createFakeLanguageRegistration,
 * } from '../../test/language-service/index.mjs'
 * ```
 */
import process from 'node:process'
import { FAKE_LSP_SERVER_PATH, fakeLspServerFlags } from './fake-lsp-server.mjs'

/** 假服务 id（断言用）。 */
export const FAKE_SERVICE_ID = 'fake-language'

/** 假服务默认服务的两个语言 id（验证「一个服务多个语言 id」）。 */
export const FAKE_LANGUAGE_IDS = Object.freeze(['fake', 'fake-alt'])

/** 64 位 hex 的假哈希（形状合法，不指向任何真实产物）。 */
const FAKE_SHA256 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

/**
 * 假归档安装声明（`installPlan.kind === 'artifact'`；票 01 的新形状）。
 *
 * 两条候选故意覆盖可选字段的两种极端：第一条带 `executable`，第二条只有
 * `requires`（核心据此跳过）且 `archive: 'none'`。
 */
export const FAKE_ARTIFACT_INSTALL_PLAN = Object.freeze({
  kind: 'artifact',
  verification: 'sha256',
  candidates: async () => [
    Object.freeze({
      version: '1.54.0',
      url: 'https://example.invalid/fake-language-server-1.54.0.tar.gz',
      sha256: FAKE_SHA256,
      archive: 'tar.gz',
      executable: 'bin/fake-language-server',
    }),
    Object.freeze({
      version: '1.0.0',
      url: 'https://example.invalid/fake-language-server.jar',
      sha256: FAKE_SHA256,
      archive: 'none',
      requires: 'needs a JDK 21+ runtime',
    }),
  ],
})

/** 假包管理器安装声明（推荐档：根包 tarball 固定哈希）。 */
export const FAKE_PACKAGE_ROOT_SHA256_PLAN = Object.freeze({
  kind: 'package',
  manager: 'npm',
  package: 'fake-language-server',
  version: '1.0.0',
  integrity: Object.freeze({
    url: 'https://registry.example.invalid/fake-language-server-1.0.0.tgz',
    sha256: FAKE_SHA256,
  }),
  bin: 'fake-language-server',
  verification: 'root-sha256',
})

/** 假包管理器安装声明（豁免档：只做精确版本 + 装完读回，必须给理由）。 */
export const FAKE_PACKAGE_MANAGER_PLAN = Object.freeze({
  kind: 'package',
  manager: 'pip',
  package: 'fake-language-server',
  version: '1.0.0',
  bin: 'fake-langserver',
  verification: 'manager',
  reason: '假 registry 不提供根包 tarball 的固定哈希',
})

/** 假托管安装根的根（只在断言里出现；不指向真实目录）。 */
const FAKE_MANAGED_ROOT = '/home/u/.dsh/dshIDE'

/**
 * 假产物：服务本体（`role: 'server'`，managed 归档安装）。
 *
 * 形状刻意把标准里的必填字段写全：id / role / label / labelKey / auto / inspect；
 * `minVersion` 是信息字段（不参与任何判断）。
 */
export const FAKE_SERVER_ARTIFACT = Object.freeze({
  id: 'server',
  role: 'server',
  label: 'Fake language server',
  labelKey: 'languageService.fake.status.artifact.server.label',
  auto: Object.freeze({ kind: 'managed', install: FAKE_ARTIFACT_INSTALL_PLAN }),
  minVersion: '21',
  inspect: async () => ({ available: false, source: 'missing', reason: 'not installed yet' }),
})

/**
 * 假产物：托管运行环境（`role: 'runtime'`，managed 包管理器安装）。
 *
 * 与 server 用不同的安装种类，顺带证明 runtime 的 `auto.install` 也可以是 package 档。
 */
export const FAKE_RUNTIME_ARTIFACT = Object.freeze({
  id: 'fake-runtime',
  role: 'runtime',
  label: 'Fake runtime',
  labelKey: 'languageService.fake.status.artifact.fake-runtime.label',
  auto: Object.freeze({ kind: 'managed', install: FAKE_PACKAGE_ROOT_SHA256_PLAN }),
  requiredForStartup: false,
  inspect: async () => ({
    available: true,
    path: `${FAKE_MANAGED_ROOT}/runtimes/fake-runtime/1.0.0`,
    version: '1.0.0',
    source: 'managed',
  }),
})

/**
 * 假产物：发现型运行环境（`auto.kind: 'discover'`，无法托管）。
 *
 * 全方案唯一读用户环境/项目内容的形态：必须带理由，且 `requiredForStartup: false`
 * （找不到不判失败）。
 */
export const FAKE_DISCOVER_ARTIFACT = Object.freeze({
  id: 'fake-discovered',
  role: 'runtime',
  label: 'Discovered fake runtime',
  labelKey: 'languageService.fake.status.artifact.fake-discovered.label',
  auto: Object.freeze({ kind: 'discover', reason: 'fake runtime can only come from the project or machine' }),
  requiredForStartup: false,
  inspect: async () => ({ available: false, source: 'missing', reason: 'not discovered' }),
})

/**
 * 造一条 `LspServerSpec`（默认用当前 Node 可执行文件跑假 server 脚本）。
 *
 * @param {object} [options] - 覆盖项。
 * @param {string} [options.command] - 可执行文件（默认 `process.execPath`）。
 * @param {string} [options.serverPath] - 假 server 脚本（默认本目录那个）。
 * @param {readonly string[]} [options.flags] - 传给假 server 的 CLI 参数
 *   （可用 `fakeLspServerFlags()` 生成）。
 * @param {object} [options.env] - 追加环境变量。
 * @param {object} [options.initializationOptions] - initialize 的 initializationOptions。
 * @param {object} [options.settings] - workspace/configuration 初始应答。
 * @param {object} [options.clientCapabilities] - 客户端能力覆盖。
 * @param {Record<string, string>} [options.languageIdMap] - 语言 id → 线上 languageId。
 * @param {object} [options.options] - 插件私有启动事实（核心不解释）。
 * @returns {object} LspServerSpec。
 */
export function createFakeLspServerSpec(options = {}) {
  const {
    command = process.execPath,
    serverPath = FAKE_LSP_SERVER_PATH,
    flags = [],
    env,
    initializationOptions,
    settings,
    clientCapabilities,
    languageIdMap,
    options: serverOptions,
  } = options
  /** @type {Record<string, unknown>} */
  const spec = { command, args: [serverPath, ...flags] }
  if (env !== undefined) spec.env = env
  if (initializationOptions !== undefined) spec.initializationOptions = initializationOptions
  if (settings !== undefined) spec.settings = settings
  if (clientCapabilities !== undefined) spec.clientCapabilities = clientCapabilities
  if (languageIdMap !== undefined) spec.languageIdMap = languageIdMap
  if (serverOptions !== undefined) spec.options = serverOptions
  return spec
}

/**
 * 造一个假的 `LanguageServiceDefinition`。
 *
 * 默认值刻意把标准里的可选字段**全填上**（状态文案键 / 日志前缀 / 多语言 id /
 * 能力位 / 设置应答），方便契约测试逐项断言；要测「缺省」语义时传
 * `capabilities: undefined`（默认就是省略）或不传安装声明。
 *
 * @param {object} [options] - 覆盖项。
 * @param {string} [options.id] - 服务 id。
 * @param {string} [options.label] - 显示名。
 * @param {string|null} [options.statusLabelKey] - 状态文案键（`null` = 省略）。
 * @param {string|null} [options.logLabel] - 日志前缀（`null` = 省略）。
 * @param {readonly string[]} [options.languageIds] - 服务的语言 id。
 * @param {readonly string[]|undefined} [options.capabilities] - 能力位声明；省略 = 不声明。
 * @param {object|undefined} [options.server] - `createFakeLspServerSpec` 参数。
 * @param {boolean} [options.available] - `resolveServer` 返回 undefined 时为 false。
 * @param {object} [options.installPlan] - 安装声明（artifact / package；旧单计划形状）。
 * @param {readonly object[]} [options.artifacts] - 产物声明（新形状；与 installPlan 不得并存）。
 * @param {Function} [options.settingsFor] - settingsFor 实现。
 * @param {Function} [options.inspect] - inspect 实现。
 * @param {Function} [options.resolveServer] - 完全自定义 resolveServer（优先于 available）。
 * @param {Function} [options.sourceRoots] - 可选的可信源码根钩子（外部只读文档用）。
 * @param {Function} [options.recoverStartupFailure] - 可选的启动失败一次性自愈钩子。
 * @returns {object} `LanguageServiceDefinition`。
 */
export function createFakeLanguageService(options = {}) {
  const {
    id = FAKE_SERVICE_ID,
    label = 'Fake language service',
    statusLabelKey = 'languageService.fake.status',
    logLabel = '[fake-lsp]',
    languageIds = FAKE_LANGUAGE_IDS,
    capabilities,
    server,
    available = true,
    installPlan,
    artifacts,
    settingsFor,
    inspect,
    resolveServer,
    sourceRoots,
    recoverStartupFailure,
  } = options
  /** @type {Record<string, unknown>} */
  const definition = {
    id,
    label,
    languageIds,
    resolveServer:
      resolveServer ??
      (async () => (available ? createFakeLspServerSpec(server) : undefined)),
  }
  if (statusLabelKey !== null && statusLabelKey !== undefined) definition.statusLabelKey = statusLabelKey
  if (logLabel !== null && logLabel !== undefined) definition.logLabel = logLabel
  if (capabilities !== undefined) definition.capabilities = capabilities
  if (settingsFor !== undefined) definition.settingsFor = settingsFor
  if (inspect !== undefined) definition.inspect = inspect
  if (installPlan !== undefined) definition.installPlan = installPlan
  if (artifacts !== undefined) definition.artifacts = artifacts
  if (sourceRoots !== undefined) definition.sourceRoots = sourceRoots
  if (recoverStartupFailure !== undefined) definition.recoverStartupFailure = recoverStartupFailure
  return definition
}

/**
 * 造一条带通用语言服务的 `LanguageRegistration`（注册表测试 / 票 02 注册假适配器用）。
 *
 * @param {object} [options] - 覆盖项。
 * @param {string} [options.id] - 注册 id。
 * @param {string} [options.label] - 显示名。
 * @param {string} [options.languageId] - 注册归属的语言 id。
 * @param {readonly string[]} [options.extensions] - 扩展名。
 * @param {object|null} [options.service] - 服务定义；`null` = 不带服务（0.6 兼容形状）。
 * @param {object} [options.overrides] - 其余字段（`lsp` / `editor` / `devLoop`…）。
 * @returns {object} `LanguageRegistration`。
 */
export function createFakeLanguageRegistration(options = {}) {
  const {
    id = FAKE_SERVICE_ID,
    label = 'Fake language',
    languageId = 'fake',
    extensions = ['.fake', '.fake-alt'],
    service,
    overrides = {},
  } = options
  /** @type {Record<string, unknown>} */
  const registration = { id, label, languageId, extensions }
  if (service !== null) registration.service = service ?? createFakeLanguageService()
  return Object.assign(registration, overrides)
}

/**
 * 造一个最小的 initialize 覆盖参数（把插件初始化参数带进握手）。
 *
 * @param {object} [initializationOptions] - initialize 的 initializationOptions。
 * @returns {{initializationOptions?: object}} initialize 覆盖。
 */
export function fakeInitializeOptions(initializationOptions) {
  return initializationOptions === undefined ? {} : { initializationOptions }
}

/**
 * 生成假 server CLI 参数（`fakeLspServerFlags` 的再导出；集中 import 点）。
 */
export { fakeLspServerFlags }

/**
 * 假 server 脚本路径（spawn 断言用）。
 */
export { FAKE_LSP_SERVER_PATH }
