#!/usr/bin/env node
/**
 * **假 LSP server**（票 01 测试缝；ADR-0023 第 10 条 / spec 实现决策 7）。
 *
 * 为什么要有它：0.7 的通用语言服务管理器（票 02）、语言适配器（票 03/06/08）与
 * 生命周期加固（票 10）都必须在**真实 stdio 的 JSON-RPC 帧**上测，而不是 mock
 * 协议内部。这个文件是一个可以直接 spawn 的 Node 脚本：按 LSP 的
 * `Content-Length` 分帧读 stdin、写 stdout，行为由 CLI flag 控制；测试不认识的
 * 任何具体语言。
 *
 * 用法（测试里通过 `startFakeLspClient()` 起，见 `fake-lsp-client.mjs`）：
 *
 * ```sh
 * node fake-lsp-server.mjs [--flag value ...]
 * ```
 *
 * ## 支持的 LSP 行为（最小但够用）
 *
 * - `initialize` → `{ capabilities, serverInfo }`（能力可用 `--capabilities` 覆盖）；
 * - `initialized` → 若 `--configuration`，向客户端发 `workspace/configuration` 请求；
 * - `textDocument/hover` → 回 `contents.value`（含收到的 languageId/位置/uri/配置）；
 * - `textDocument/definition`（以及 declaration / typeDefinition / references /
 *   implementation）→ 回一个 Location，uri 里带**线上 languageId**（证明多语言 id
 *   与 languageIdMap 生效）；
 * - `textDocument/documentSymbol` / `workspace/symbol` / `textDocument/completion` →
 *   确定性的最小结果；
 * - `textDocument/didOpen` / `didChange`（全文同步）/ `didClose` / `didSave` →
 *   更新内存文档，并推 `textDocument/publishDiagnostics`（诊断文案含 languageId、
 *   version 与文本长度，方便断言全文同步真的到了）；
 * - `shutdown` / `exit` → 标准收尾（或 `--exit-on-shutdown` 直接退）。
 *
 * ## 测试控制（CLI flag；数字参数用十进制）
 *
 * | flag | 作用 |
 * |---|---|
 * | `--crash-on <method>` | 收到该方法（请求或通知）立刻退出（不响应） |
 * | `--crash-exit-code <n>` | crash 退出码（默认 3） |
 * | `--exit-code <n>` | shutdown/exit/关闭 stdin 的退出码（默认 0） |
 * | `--delay-ms <n>` | 所有请求应答延迟 n 毫秒（超时/取消测试） |
 * | `--ignore <method>` | 收到该方法请求后**永远不响应**（确定性的超时测试） |
 * | `--oversized-on <method>` | 对该方法回一个超大 payload（消息上限测试） |
 * | `--oversized-bytes <n>` | 超大 payload 的字节数（默认 1 MiB，内容全是 `x`） |
 * | `--exit-on-shutdown` | 收到 `shutdown` 请求立刻退出（不响应），测「关停中途崩」 |
 * | `--configuration` | `initialized` 之后向客户端发 `workspace/configuration` |
 * | `--configuration-section <s>` | 配置请求的 section（默认 `fake`） |
 * | `--server-request <method>` | `initialized` 之后向客户端发一个服务端请求（测 workspace/workspaceFolders / 未知请求回 null）；应答记进 `serverRequestAnswers` |
 * | `--server-request-params <json>` | 上面那个请求的 params（默认 `null`） |
 * | `--progress` | `initialized` 之后推送 `$/progress` begin → report(42%) → end（测 indexing 状态机） |
 * | `--diagnostics-severity <n>` | 推送诊断的 severity（LSP 1–4；默认 1 = error） |
 * | `--state-file <path>` | 每处理完一条消息就把 `snapshot()` **同步写**到这个 JSON 文件（测试不抢 stdout、不额外发请求就能读服务端事实；票 02 起使用） |
 * | `--workspace-symbols <n>` | `workspace/symbol` 返回几条（默认 1；票 03 测 limit/truncated 用） |
 * | `--completion-result <json>` | `textDocument/completion` 的原始 result（`CompletionItem[]` 或 `CompletionList`；0.8 补全载荷测试用；省略 = 确定性的最小结果） |
 * | `--location-uri <uri>` | 位置类请求返回的 URI（默认 `file:///fake/<languageId>/<kind>`；外部源码文档测试用） |
 * | `--capabilities <json>` | 覆盖 initialize 返回的 serverCapabilities |
 * | `--initialize-error <msg>` | initialize 回 JSON-RPC error（测 initialize-failed） |
 * | `--crash-once-file <path>` | 只崩一次：`--crash-on` 命中前若该文件已存在则不崩（票 10 崩溃重启测试） |
 * | `--diagnostics-count <n>` | 每次推诊断的条数（默认 1；票 10 诊断上限测试） |
 * | `--echo-env <NAME>` | 启动时把该环境变量的值写进 stderr 与 window/logMessage（票 10 脱敏测试） |
 * | `--workspace-symbol-uri <uri>` | `workspace/symbol` 结果的 location.uri（默认 `file:///fake/workspace/symbol`；外部源码文档许可清单测试用） |
 * | `--extra-diagnostics-uri <uri>` | 每次推诊断时额外给这个 URI 也推一条（从没打开过的外部 URI；外部源码文档许可清单测试用） |
 *
 * 额外提供测试自省请求 `fake/state`：返回收到的 initialize 参数、文档、配置应答、
 * 最近请求等（见 `snapshot()`）。它只属于假 server，不是 LSP 标准方法。
 *
 * ★ 不传 `--state-file` 时行为与票 01 完全一致（纯增量扩展）：所有新能力都只在
 *   显式传 flag 时启用，票 01 的 25 个用例不依赖任何新分支。
 *
 * ## 导入约定
 *
 * 本文件既可以执行，也可以被测试 helper import —— 只有作为主脚本（`process.argv[1]`
 * 是它自己）时才解析 CLI 并起服务，import 时零副作用。
 */
import { existsSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 脚本自身路径（测试 spawn / spawn 参数用）。 */
export const FAKE_LSP_SERVER_PATH = fileURLToPath(import.meta.url)

/** 假 server 的版本（断言 initialize.serverInfo 用）。 */
export const FAKE_SERVER_VERSION = '0.0.0'

/**
 * 默认 serverCapabilities：把 ADR-0023 的 11 个能力位都声明上（diagnostics 走
 * push，不需要 `diagnosticProvider`），这样管理器测试默认就能走到所有端点。
 */
export const FAKE_SERVER_DEFAULT_CAPABILITIES = Object.freeze({
  // 1 = Full（全文同步）；LSP 的 TextDocumentSyncKind.Full。
  textDocumentSync: 1,
  hoverProvider: true,
  definitionProvider: true,
  declarationProvider: true,
  typeDefinitionProvider: true,
  referencesProvider: true,
  implementationProvider: true,
  documentSymbolProvider: true,
  workspaceSymbolProvider: true,
  completionProvider: { triggerCharacters: ['.'] },
  renameProvider: true,
})

/**
 * 把测试控制对象翻译成 CLI 参数（避免各票手写/拼错 flag）。
 *
 * @param {object} options - 见文件头的 flag 表（camelCase）。
 * @returns {string[]} 可直接传给 spawn 的参数。
 */
export function fakeLspServerFlags(options = {}) {
  const flags = []
  /**
   * 追加一个带值 flag（undefined 表示不传）。
   * @param {string} flag - flag 名。
   * @param {unknown} value - flag 值。
   */
  const push = (flag, value) => {
    if (value === undefined) return
    flags.push(flag, String(value))
  }
  push('--crash-on', options.crashOn)
  push('--crash-exit-code', options.crashExitCode)
  push('--exit-code', options.exitCode)
  push('--delay-ms', options.delayMs)
  push('--ignore', options.ignore)
  push('--oversized-on', options.oversizedOn)
  push('--oversized-bytes', options.oversizedBytes)
  push('--configuration-section', options.configurationSection)
  push('--initialize-error', options.initializeError)
  push('--state-file', options.stateFile)
  push('--workspace-symbols', options.workspaceSymbols)
  push('--server-request', options.serverRequest)
  push('--diagnostics-severity', options.diagnosticsSeverity)
  push('--crash-once-file', options.crashOnceFile)
  push('--diagnostics-count', options.diagnosticsCount)
  push('--echo-env', options.echoEnv)
  push('--location-uri', options.locationUri)
  push('--workspace-symbol-uri', options.workspaceSymbolUri)
  push('--extra-diagnostics-uri', options.extraDiagnosticsUri)
  if (options.renameResult !== undefined) {
    flags.push('--rename-result', JSON.stringify(options.renameResult))
  }
  if (options.completionResult !== undefined) {
    flags.push('--completion-result', JSON.stringify(options.completionResult))
  }
  if (options.serverRequestParams !== undefined) {
    flags.push('--server-request-params', JSON.stringify(options.serverRequestParams))
  }
  if (options.exitOnShutdown === true) flags.push('--exit-on-shutdown')
  if (options.configuration === true) flags.push('--configuration')
  if (options.progress === true) flags.push('--progress')
  if (options.capabilities !== undefined) flags.push('--capabilities', JSON.stringify(options.capabilities))
  return flags
}

/**
 * 解析 CLI 参数。
 *
 * @param {readonly string[]} argv - `process.argv.slice(2)`。
 * @returns {object} 规范化后的行为开关。
 * @throws 未知 flag / 缺值 / 数字或 JSON 非法时抛（启动即失败，测试能立刻看到）。
 */
export function parseFakeServerArgs(argv) {
  const options = {
    crashOn: undefined,
    crashExitCode: 3,
    exitCode: 0,
    delayMs: 0,
    ignore: undefined,
    oversizedOn: undefined,
    oversizedBytes: 1024 * 1024,
    exitOnShutdown: false,
    configuration: false,
    configurationSection: 'fake',
    capabilities: undefined,
    initializeError: undefined,
    /** 同步写快照的 JSON 文件（省略 = 不写；票 01 行为不变）。 */
    stateFile: undefined,
    /** `initialized` 之后向客户端发的一个服务端请求（方法名）。 */
    serverRequest: undefined,
    /** 上面那个服务端请求的 params（JSON）。 */
    serverRequestParams: null,
    /** 是否推送 `$/progress`（begin → report 42% → end）。 */
    progress: false,
    /** 推送诊断的 severity（LSP 1–4）。 */
    diagnosticsSeverity: 1,
    workspaceSymbols: 1,
    /** `textDocument/completion` 的原始 result（省略 = 默认最小结果；0.8 补全载荷测试用）。 */
    completionResult: undefined,
    /** `--crash-on` 只生效一次（文件存在 = 已经崩过，不再崩）。 */
    crashOnceFile: undefined,
    /** 位置类请求返回的 URI（省略 = 确定性的假 URI）。 */
    locationUri: undefined,
    /** `workspace/symbol` 结果的 location.uri（省略 = 确定性的假 URI）。 */
    workspaceSymbolUri: undefined,
    /** 额外推诊断的 URI（省略 = 不推；用于「从没打开过的外部 URI」）。 */
    extraDiagnosticsUri: undefined,
    /** 每次 publishDiagnostics 推几条（票 10 诊断上限测试）。 */
    diagnosticsCount: 1,
    /** 启动时回显的环境变量名（脱敏测试；不打印值以外的内容）。 */
    echoEnv: undefined,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    /**
     * 取下一个参数作为 flag 值。
     * @returns {string} flag 值。
     */
    const next = () => {
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`flag ${flag} needs a value`)
      index += 1
      return value
    }
    /**
     * 取下一个参数并转成有限数字。
     * @returns {number} 数字。
     */
    const nextNumber = () => {
      const value = Number(next())
      if (!Number.isFinite(value)) throw new Error(`flag ${flag} needs a number`)
      return value
    }
    switch (flag) {
      case '--crash-on':
        options.crashOn = next()
        break
      case '--crash-exit-code':
        options.crashExitCode = nextNumber()
        break
      case '--exit-code':
        options.exitCode = nextNumber()
        break
      case '--delay-ms':
        options.delayMs = nextNumber()
        break
      case '--ignore':
        options.ignore = next()
        break
      case '--oversized-on':
        options.oversizedOn = next()
        break
      case '--oversized-bytes':
        options.oversizedBytes = nextNumber()
        break
      case '--exit-on-shutdown':
        options.exitOnShutdown = true
        break
      case '--configuration':
        options.configuration = true
        break
      case '--configuration-section':
        options.configurationSection = next()
        break
      case '--capabilities':
        options.capabilities = JSON.parse(next())
        break
      case '--initialize-error':
        options.initializeError = next()
        break
      case '--state-file':
        options.stateFile = next()
        break
      case '--server-request':
        options.serverRequest = next()
        break
      case '--server-request-params':
        options.serverRequestParams = JSON.parse(next())
        break
      case '--progress':
        options.progress = true
        break
      case '--workspace-symbols':
        options.workspaceSymbols = nextNumber()
        break
      case '--completion-result':
        options.completionResult = JSON.parse(next())
        break
      case '--location-uri':
        options.locationUri = next()
        break
      case '--diagnostics-severity':
        options.diagnosticsSeverity = nextNumber()
        break
      case '--crash-once-file':
        options.crashOnceFile = next()
        break
      case '--diagnostics-count':
        options.diagnosticsCount = nextNumber()
        break
      case '--echo-env':
        options.echoEnv = next()
        break
      case '--workspace-symbol-uri':
        options.workspaceSymbolUri = next()
        break
      case '--extra-diagnostics-uri':
        options.extraDiagnosticsUri = next()
        break
      case '--rename-result':
        options.renameResult = JSON.parse(next())
        break
      default:
        throw new Error(`unknown flag ${flag}`)
    }
  }
  return options
}

/**
 * 服务主循环。所有可变状态都在这个闭包里 —— 本模块被 import 时不会碰 stdin/stdout。
 */
function main() {
  const options = parseFakeServerArgs(process.argv.slice(2))

  /** 收到的事实（`fake/state` 暴露给测试）。 */
  const state = {
    /** initialize 的 params（捕获客户端发来的能力/初始化参数/rootUri）。 */
    initialize: null,
    initialized: false,
    shutdown: false,
    /** workspace/configuration 的应答（客户端回给 server 的 result）。 */
    configuration: undefined,
    configurationRequests: [],
    /** uri → { languageId, version, text }（文档全文同步内存）。 */
    documents: new Map(),
    notifications: { didOpen: 0, didChange: 0, didClose: 0, didSave: 0 },
    /** 最近收到的请求（自省/断言用；只留最后 32 条）。 */
    requests: [],
    nextServerRequestId: 1000,
    /** 收到过几条 `$/cancelRequest`（票 02 的取消通路断言）。 */
    cancelRequests: 0,
    /** `--server-request` 发出去的服务端请求 → 客户端回给我们的 result。 */
    serverRequestAnswers: {},
    /** 推送过的 `$/progress` 事件（kind + percentage）。 */
    progressEvents: [],
    /** 当前在飞（收到请求、还没发应答）的请求数。 */
    inFlight: 0,
    /** 观察到的最大在飞请求数（票 10 并发上限的观测点）。 */
    inFlightMax: 0,
  }
  /** 已发出、等客户端应答的 server→client 请求 id（配置请求）。 */
  const pendingConfigurationIds = new Set()
  /** 已发出、等客户端应答的通用服务端请求 id（`--server-request`）。 */
  const pendingServerRequestIds = new Set()
  /** 输入分帧缓冲。 */
  let inputBuffer = Buffer.alloc(0)

  /**
   * 写一行诊断信息到 stderr（管理器测试断言 logTail 用；**不要**写 stdout）。
   * @param {string} line - 内容。
   */
  function writeStderr(line) {
    process.stderr.write(`fake-lsp-server: ${line}\n`)
  }

  /**
   * 把当前快照**同步**写进 `--state-file`（没传就不做）。
   *
   * 为什么不用 `fake/state`：管理器（票 02）是生产代码，不能为了测试多一个自省
   * 请求；写文件对被测方零侵入，又能在"进程已崩、无法再应答"之后继续读到崩溃前
   * 的事实（票 10 的日志尾/生命周期测试也会用）。
   */
  function writeStateFile() {
    if (options.stateFile === undefined) return
    try {
      writeFileSync(options.stateFile, JSON.stringify(snapshot()))
    } catch {
      // 测试临时目录被删不能影响被测进程（最多是测试拿不到快照、自己失败）。
    }
  }

  /**
   * 发一条消息（自动按 UTF-8 字节算 Content-Length —— 中文字符不能被按字符数算）。
   * @param {object} message - JSON-RPC 消息。
   */
  function send(message) {
    // 应答发出 = 这条请求不再在飞（观测并发用；通知/服务端请求不计）。
    if (
      message.method === undefined &&
      message.id !== undefined &&
      (message.result !== undefined || message.error !== undefined) &&
      state.inFlight > 0
    ) {
      state.inFlight -= 1
    }
    const body = JSON.stringify(message)
    process.stdout.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`)
  }

  /**
   * 发请求应答（受 `--delay-ms` 影响）。
   * @param {number|string} id - 请求 id。
   * @param {unknown} result - 应答。
   */
  function respond(id, result) {
    if (options.delayMs > 0) {
      setTimeout(() => send({ jsonrpc: '2.0', id, result }), options.delayMs)
      return
    }
    send({ jsonrpc: '2.0', id, result })
  }

  /**
   * 发错误应答（不受 delay 影响：错误要立刻可见）。
   * @param {number|string} id - 请求 id。
   * @param {number} code - JSON-RPC error code。
   * @param {string} message - 错误消息。
   */
  function respondError(id, code, message) {
    send({ jsonrpc: '2.0', id, error: { code, message } })
  }

  /**
   * 稍后退出：先让 stdout/stderr 的少量缓冲冲出去，再退（直接 process.exit 可能截断）。
   * @param {number} code - 退出码。
   */
  function exitSoon(code) {
    setTimeout(() => process.exit(code), 10)
  }

  /**
   * 当前文档（没 didOpen 时 undefined）。
   * @param {object|undefined} params - LSP 请求 params。
   * @returns {{languageId: string, version: number, text: string}|undefined} 文档。
   */
  function documentOf(params) {
    const uri = params?.textDocument?.uri
    return typeof uri === 'string' ? state.documents.get(uri) : undefined
  }

  /**
   * 线上 languageId（假 server 只认识客户端发来的字符串；断言 languageIdMap 用）。
   * @param {object|undefined} params - LSP 请求 params。
   * @returns {string} languageId。
   */
  function languageIdOf(params) {
    return documentOf(params)?.languageId ?? 'unknown'
  }

  /**
   * 位置 → 一个最小的 Range。
   * @param {object|undefined} params - LSP 请求 params。
   * @returns {{start: object, end: object}} Range。
   */
  function rangeOf(params) {
    const start = { line: params?.position?.line ?? 0, character: params?.position?.character ?? 0 }
    return { start, end: { line: start.line, character: start.character + 1 } }
  }

  /**
   * 位置类请求的确定性结果：uri 里带线上 languageId（多语言 id / 映射的断言点）。
   * @param {object|undefined} params - LSP 请求 params。
   * @param {string} kind - `definition` / `references`…
   * @returns {object[]} Location 列表。
   */
  function locationsOf(params, kind) {
    const uri = options.locationUri ?? `file:///fake/${languageIdOf(params)}/${kind}`
    return [{ uri, range: rangeOf(params) }]
  }

  /**
   * hover 文案：languageId / 位置 / uri（+ 收到的配置，若客户端应答过）。
   * @param {object|undefined} params - LSP 请求 params。
   * @returns {string} 文案。
   */
  function hoverText(params) {
    const uri = params?.textDocument?.uri ?? ''
    const line = params?.position?.line ?? 0
    const character = params?.position?.character ?? 0
    const parts = [`hover:${languageIdOf(params)}:${line}:${character}:${uri}`]
    if (state.configuration !== undefined) parts.push(`configuration=${JSON.stringify(state.configuration)}`)
    return parts.join(' ')
  }

  /**
   * 给一个**从没打开过**的 URI 推一条诊断（外部源码文档的许可清单测试用：
   * 诊断虽然被宿主丢弃，但它证明「服务给过这个目标」）。
   * @param {string} uri - 目标 uri。
   */
  function publishExternalDiagnostics(uri) {
    send({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: {
        uri,
        diagnostics: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            severity: 1,
            source: 'fake-lsp',
            code: 'fake-external-diagnostic',
            message: `fake diagnostic for ${uri}`,
          },
        ],
      },
    })
  }

  /**
   * 文档变化后推诊断（诊断里带 version 与文本长度 = 全文同步真的收到的证据）。
   * @param {string} uri - 文档 uri。
   */
  function publishDiagnostics(uri) {
    const document = state.documents.get(uri)
    if (document === undefined) return
    const count = Math.max(0, Math.trunc(options.diagnosticsCount))
    /** @type {object[]} */
    const diagnostics = []
    for (let index = 0; index < count; index += 1) {
      diagnostics.push({
        range: { start: { line: index, character: 0 }, end: { line: index, character: 1 } },
        severity: options.diagnosticsSeverity,
        source: 'fake-lsp',
        code: 'fake-diagnostic',
        message:
          count > 1
            ? `fake diagnostic #${String(index)} for ${document.languageId} v${document.version} textLength=${document.text.length}`
            : `fake diagnostic for ${document.languageId} v${document.version} textLength=${document.text.length}`,
      })
    }
    /** @type {object} */
    const params = { uri, diagnostics }
    if (typeof document.version === 'number') params.version = document.version
    send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params })
  }

  /**
   * `initialized` 之后替真实 server 发 `workspace/configuration`（测 settingsFor 应答）。
   */
  function requestConfiguration() {
    const id = state.nextServerRequestId
    state.nextServerRequestId += 1
    pendingConfigurationIds.add(id)
    state.configurationRequests.push(id)
    send({
      jsonrpc: '2.0',
      id,
      method: 'workspace/configuration',
      params: { items: [{ scopeUri: state.initialize?.rootUri ?? null, section: options.configurationSection }] },
    })
  }

  /**
   * `initialized` 之后推一条 `$/progress` 序列（begin → report 42% → end）。
   *
   * 时间点刻意留出可观测窗口：begin(+10ms) → report(+120ms) → end(+320ms)。
   * 管理器的状态机应当从 `ready` 切到 `indexing`、再回到 `ready`；测试用轮询抓
   * 中间态（status 是外部可观察的，不读私有字段）。
   */
  function scheduleProgress() {
    const token = 'fake-index'
    setTimeout(() => {
      state.progressEvents.push({ kind: 'begin' })
      send({
        jsonrpc: '2.0',
        method: '$/progress',
        params: { token, value: { kind: 'begin', title: 'Indexing', percentage: 0 } },
      })
      writeStateFile()
    }, 10)
    setTimeout(() => {
      state.progressEvents.push({ kind: 'report', percentage: 42 })
      send({
        jsonrpc: '2.0',
        method: '$/progress',
        params: { token, value: { kind: 'report', message: 'Indexing fake workspace', percentage: 42 } },
      })
      writeStateFile()
    }, 120)
    setTimeout(() => {
      state.progressEvents.push({ kind: 'end' })
      send({ jsonrpc: '2.0', method: '$/progress', params: { token, value: { kind: 'end' } } })
      writeStateFile()
    }, 320)
  }

  /**
   * `initialized` 之后向客户端发一个**通用**服务端请求（`--server-request`）。
   *
   * 用来测 `workspace/workspaceFolders` 的应答形状与「未知请求回 null」：
   * 客户端回什么都记进 `state.serverRequestAnswers[method]`，测试从快照读。
   */
  function requestServerAction() {
    if (options.serverRequest === undefined) return
    setTimeout(() => {
      const id = state.nextServerRequestId
      state.nextServerRequestId += 1
      pendingServerRequestIds.add(id)
      state.pendingServerRequestMethods ??= new Map()
      state.pendingServerRequestMethods.set(id, options.serverRequest)
      send({
        jsonrpc: '2.0',
        id,
        method: options.serverRequest,
        params: options.serverRequestParams ?? null,
      })
    }, 15)
  }

  /**
   * 测试自省：把收到的事实变成一个 JSON 对象（`fake/state` 请求的应答）。
   * @returns {object} 快照。
   */
  function snapshot() {
    return {
      server: 'fake-language-server',
      pid: process.pid,
      initialize: state.initialize,
      initialized: state.initialized,
      shutdown: state.shutdown,
      configuration: state.configuration ?? null,
      configurationRequests: [...state.configurationRequests],
      documents: [...state.documents.entries()].map(([uri, document]) => ({ uri, ...document })),
      notifications: { ...state.notifications },
      requests: state.requests.slice(-32).map(({ method, params }) => ({ method, params })),
      cancelRequests: state.cancelRequests,
      serverRequestAnswers: { ...state.serverRequestAnswers },
      progressEvents: [...state.progressEvents],
      inFlight: state.inFlight,
      inFlightMax: state.inFlightMax,
    }
  }

  /** 只发一次的超大 payload（`--oversized-on` 用；避免每次请求重复分配）。 */
  let oversizedPayload
  /**
   * 取超大 payload（默认 1 MiB 的 `x`，字节数确定）。
   * @returns {string} 大字符串。
   */
  function bigPayload() {
    if (oversizedPayload === undefined) oversizedPayload = 'x'.repeat(options.oversizedBytes)
    return oversizedPayload
  }

  /**
   * 一个请求的方法 → 结果；不认识的返回 `UNSUPPORTED`（→ -32601）。
   * @param {string} method - LSP 方法名。
   * @param {object|undefined} params - 请求参数。
   * @returns {unknown|symbol} 结果，或 UNSUPPORTED 标记。
   */
  function resultOf(method, params) {
    switch (method) {
      case 'textDocument/hover':
        return { contents: { kind: 'plaintext', value: hoverText(params) } }
      case 'textDocument/definition':
        return locationsOf(params, 'definition')
      case 'textDocument/declaration':
        return locationsOf(params, 'declaration')
      case 'textDocument/typeDefinition':
        return locationsOf(params, 'typeDefinition')
      case 'textDocument/references':
        return locationsOf(params, 'references')
      case 'textDocument/implementation':
        return locationsOf(params, 'implementation')
      case 'textDocument/documentSymbol':
        return [
          {
            name: `${languageIdOf(params)}-symbol`,
            kind: 5,
            range: rangeOf(params),
            selectionRange: rangeOf(params),
          },
        ]
      case 'workspace/symbol':
        return Array.from({ length: options.workspaceSymbols }, (_, index) => ({
          name: `symbol:${params?.query ?? ''}:${String(index)}`,
          kind: 5,
          location: {
            uri: options.workspaceSymbolUri ?? 'file:///fake/workspace/symbol',
            range: { start: { line: index, character: 0 }, end: { line: index, character: 1 } },
          },
        }))
      case 'textDocument/completion':
        return (
          options.completionResult ?? { isIncomplete: false, items: [{ label: `${languageIdOf(params)}-completion`, kind: 6 }] }
        )
      case 'textDocument/rename': {
        if (options.renameResult !== undefined) return options.renameResult
        const line = typeof params?.position?.line === 'number' ? params.position.line : 0
        const character = typeof params?.position?.character === 'number' ? params.position.character : 0
        const uri = typeof params?.textDocument?.uri === 'string' ? params.textDocument.uri : 'file:///fake/workspace/file.fake'
        const newName = typeof params?.newName === 'string' ? params.newName : 'renamed'
        return {
          changes: {
            [uri]: [
              {
                range: {
                  start: { line, character },
                  end: { line, character: character + 1 },
                },
                newText: newName,
              },
            ],
          },
        }
      }
      default:
        return UNSUPPORTED
    }
  }
  const UNSUPPORTED = Symbol('unsupported')

  /**
   * 处理一条客户端请求。
   * @param {object} message - JSON-RPC 请求。
   */
  function handleRequest(message) {
    const { id, method, params } = message
    state.requests.push({ method, params })
    if (state.requests.length > 64) state.requests.shift()

    if (method === 'initialize') {
      state.initialize = params ?? null
      if (options.initializeError !== undefined) {
        respondError(id, -32603, options.initializeError)
        return
      }
      respond(id, {
        capabilities: options.capabilities ?? FAKE_SERVER_DEFAULT_CAPABILITIES,
        serverInfo: { name: 'fake-language-server', version: FAKE_SERVER_VERSION },
      })
      return
    }
    if (method === 'shutdown') {
      state.shutdown = true
      if (options.exitOnShutdown) {
        writeStderr('exit-on-shutdown')
        exitSoon(options.exitCode)
        return
      }
      respond(id, null)
      return
    }
    if (method === 'fake/state') {
      send({ jsonrpc: '2.0', id, result: snapshot() })
      return
    }
    /*
     * 测试控制方法：改每次推诊断的条数并立刻给所有已打开文档重推一次。
     * 只属于假 server（不是 LSP），票 10 用它测诊断上限/替换语义。
     */
    if (method === 'fake/diagnostics') {
      const requested = Number(params?.count)
      if (Number.isFinite(requested) && requested >= 0) {
        options.diagnosticsCount = Math.trunc(requested)
      }
      for (const uri of state.documents.keys()) publishDiagnostics(uri)
      send({ jsonrpc: '2.0', id, result: { count: options.diagnosticsCount } })
      return
    }
    if (options.oversizedOn === method) {
      respond(id, { oversized: true, payload: bigPayload() })
      return
    }
    const result = resultOf(method, params)
    if (result === UNSUPPORTED) {
      respondError(id, -32601, `method not found: ${method}`)
      return
    }
    respond(id, result)
  }

  /**
   * 处理一条客户端通知（文档同步 / exit / cancelRequest）。
   * @param {object} message - JSON-RPC 通知。
   */
  function handleNotification(message) {
    const { method, params } = message
    switch (method) {
      case 'initialized':
        state.initialized = true
        if (options.configuration) requestConfiguration()
        if (options.progress) scheduleProgress()
        requestServerAction()
        return
      case 'exit':
        exitSoon(options.exitCode)
        return
      case 'textDocument/didOpen': {
        const textDocument = params?.textDocument ?? {}
        state.notifications.didOpen += 1
        state.documents.set(textDocument.uri, {
          languageId: textDocument.languageId ?? 'unknown',
          version: textDocument.version ?? 1,
          text: textDocument.text ?? '',
        })
        publishDiagnostics(textDocument.uri)
        if (options.extraDiagnosticsUri !== undefined) {
          publishExternalDiagnostics(options.extraDiagnosticsUri)
        }
        return
      }
      case 'textDocument/didChange': {
        const textDocument = params?.textDocument ?? {}
        state.notifications.didChange += 1
        const document = state.documents.get(textDocument.uri)
        if (document === undefined) return
        document.version = textDocument.version ?? document.version
        // v1 只支持全文同步：取最后一条不带 range 的 contentChanges 作为新全文。
        const changes = params?.contentChanges ?? []
        for (const change of changes) {
          if (change?.range === undefined && typeof change?.text === 'string') document.text = change.text
        }
        publishDiagnostics(textDocument.uri)
        return
      }
      case 'textDocument/didClose': {
        const uri = params?.textDocument?.uri
        state.notifications.didClose += 1
        state.documents.delete(uri)
        // 关文档后清空该 uri 的诊断（真实 server 也这么做）。
        send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: [] } })
        return
      }
      case 'textDocument/didSave': {
        const uri = params?.textDocument?.uri
        state.notifications.didSave += 1
        if (typeof params?.text === 'string' && state.documents.has(uri)) {
          state.documents.get(uri).text = params.text
        }
        publishDiagnostics(uri)
        return
      }
      case '$/cancelRequest':
        state.cancelRequests += 1
        return
      default:
        return
    }
  }

  /**
   * 分发一条已解析的 JSON-RPC 消息。
   * @param {object} message - 消息。
   */
  function dispatch(message) {
    // 测试控制先于一切：crash-on 时连 initialize 都不应答（manager 按 server-exited 处理）。
    // 注意：应答消息没有 method —— 不能拿 undefined 和未设置的 flag 比较。
    if (message.method !== undefined && options.crashOn !== undefined && message.method === options.crashOn) {
      /*
       * `--crash-once-file`：测试「崩一次 → 自动重启后恢复」时，第二个进程要**不崩**。
       * 第一个进程崩之前同步写一个标记文件；之后的进程看到标记就不再崩。
       */
      if (options.crashOnceFile !== undefined) {
        if (existsSync(options.crashOnceFile)) {
          // 已经崩过一次：本次正常处理（不 return）。
        } else {
          try {
            writeFileSync(options.crashOnceFile, `crashed at ${String(Date.now())}\n`)
          } catch {
            // 标记文件写不了就退回每次都崩（测试自己会看到 spawn 数变多）。
          }
          writeStderr(`crash-on ${message.method}`)
          exitSoon(options.crashExitCode)
          return
        }
      } else {
        writeStderr(`crash-on ${message.method}`)
        exitSoon(options.crashExitCode)
        return
      }
    }
    if (message.method !== undefined && options.ignore !== undefined && message.method === options.ignore) return

    const isResponse = message.method === undefined && message.id !== undefined
    if (isResponse) {
      // 客户端应答我们发出的 workspace/configuration（配置通路断言）。
      if (pendingConfigurationIds.has(message.id)) {
        pendingConfigurationIds.delete(message.id)
        state.configuration = message.error !== undefined ? message.error : (message.result ?? null)
        return
      }
      // 客户端应答 `--server-request` 发出的通用服务端请求。
      if (pendingServerRequestIds.has(message.id)) {
        pendingServerRequestIds.delete(message.id)
        const method = state.pendingServerRequestMethods?.get(message.id) ?? 'unknown'
        state.serverRequestAnswers[method] = message.error !== undefined ? message.error : (message.result ?? null)
        return
      }
      return
    }
    if (message.id !== undefined) {
      state.inFlight += 1
      if (state.inFlight > state.inFlightMax) state.inFlightMax = state.inFlight
      handleRequest(message)
      return
    }
    handleNotification(message)
  }

  /** 从 stdin 缓冲里尽可能多地解出完整帧。 */
  function drainFrames() {
    for (;;) {
      const headerEnd = inputBuffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) {
        // 头一直不结束 = 客户端坏了；丢掉避免无限吃内存（管理器有自己的上限）。
        if (inputBuffer.length > 16 * 1024) inputBuffer = Buffer.alloc(0)
        return
      }
      const header = inputBuffer.subarray(0, headerEnd).toString('ascii')
      const match = /(?:^|\r\n)content-length:\s*(\d+)/i.exec(header)
      if (match === null) {
        inputBuffer = inputBuffer.subarray(headerEnd + 4)
        continue
      }
      const length = Number(match[1])
      const bodyStart = headerEnd + 4
      if (inputBuffer.length < bodyStart + length) return
      const body = inputBuffer.subarray(bodyStart, bodyStart + length).toString('utf8')
      inputBuffer = inputBuffer.subarray(bodyStart + length)
      let message
      try {
        message = JSON.parse(body)
      } catch {
        writeStderr('bad-json')
        continue
      }
      dispatch(message)
      writeStateFile()
    }
  }

  /**
   * 脱敏测试：把指定环境变量的值写进 stderr + 两个 LSP 日志通知（ticket 10）。
   *
   * 只回显 `--echo-env` 显式指定的变量；默认一个都不打印（票 01 行为不变）。
   */
  function echoConfiguredEnv() {
    if (options.echoEnv === undefined) return
    const value = process.env[options.echoEnv]
    if (value === undefined) return
    writeStderr(`echo-env ${options.echoEnv}=${value}`)
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'window/logMessage',
        params: { type: 3, message: `log-env ${options.echoEnv}=${value}` },
      })
    }, 5)
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'window/showMessage',
        params: { type: 2, message: `show-env ${options.echoEnv}=${value}` },
      })
    }, 6)
  }

  process.stdout.on('error', () => {})
  process.stderr.on('error', () => {})
  writeStderr(`started pid=${process.pid}`)
  echoConfiguredEnv()
  writeStateFile()
  process.stdin.on('data', (chunk) => {
    inputBuffer = inputBuffer.length === 0 ? chunk : Buffer.concat([inputBuffer, chunk])
    drainFrames()
  })
  process.stdin.on('end', () => exitSoon(options.exitCode))
}

// 只有作为主脚本执行时才起服务；被 helper import 时零副作用。
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main()
  } catch (error) {
    process.stderr.write(`fake-lsp-server: fatal ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(2)
  }
}
