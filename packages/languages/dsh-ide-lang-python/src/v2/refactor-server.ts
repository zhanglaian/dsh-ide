/**
 * Python companion LSP refactor server（由 `python#refactor` provider 声明，经 v2
 * `LanguageServerEngine` + `ExecutionPort` 启动；本文件只实现自己的 LSP 子集）。
 *
 * 为什么存在：v2 的 `Document` overlay（未保存的编辑器文本）只会下发给
 * `language-server` 角色的会话（native-semantic / linter 的 `codeActions` 请求拿不到
 * 文本）。因此把本包实现的本地 Python 重构做成一个真正的 LSP 语言服务：引擎按需
 * 启动它、在请求前 didOpen/didChange 同步当前编辑器全文，它只返回自己真实实现且
 * 已带完整 WorkspaceEdit 的 `refactor.extract` 动作。不直接 spawn 任何进程，也不
 * 冒充 / 代理 pyright；pyright 的 codeActions（quickfix 等）仍由 `python#pyright`
 * 独立提供并聚合。
 *
 * 协议范围（最小实现）：
 * - initialize / initialized / shutdown / exit；
 * - textDocument/didOpen / didChange（全量同步，textDocumentSync = Full=1）/ didClose；
 * - textDocument/codeAction：仅当请求 kinds（context.only）允许 `refactor.extract`
 *   时返回 Extract Variable 动作（直接带 edit，不走 codeAction/resolve）；
 * - 其余请求回 JSON-RPC -32601；通知忽略。
 */
import {
  PYTHON_EXTRACT_VARIABLE_KIND,
  extractVariableAt,
} from './python-refactor.js'

const TEXT_DOCUMENT_SYNC_FULL = 1
const CONTENT_LENGTH_HEADER = 'content-length'
const MAX_HEADER_BYTES = 16 * 1024

interface JsonRpcMessage {
  readonly jsonrpc?: unknown
  readonly id?: unknown
  readonly method?: unknown
  readonly params?: unknown
}

interface PositionLike {
  readonly line: number
  readonly character: number
}

interface RangeLike {
  readonly start: PositionLike
  readonly end: PositionLike
}

function isPositionLike(value: unknown): value is PositionLike {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record['line'] === 'number' &&
    Number.isFinite(record['line']) &&
    typeof record['character'] === 'number' &&
    Number.isFinite(record['character'])
  )
}

function isRangeLike(value: unknown): value is RangeLike {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return isPositionLike(record['start']) && isPositionLike(record['end'])
}

function writeMessage(message: unknown): void {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  process.stdout.write(`Content-Length: ${String(body.length)}\r\n\r\n`)
  process.stdout.write(body)
}

function respond(id: unknown, result: unknown): void {
  writeMessage({ jsonrpc: '2.0', id, result })
}

function respondError(id: unknown, code: number, message: string): void {
  writeMessage({ jsonrpc: '2.0', id, error: { code, message } })
}

/** 文档存储：URI 使用 LSP 客户端传入的原始 URI（引擎总是发 file:// URI）。 */
const documents = new Map<string, string>()

/** `context.only` 是否允许我们的 `refactor.extract`（LSP kind 前缀匹配）。 */
function kindRequested(only: unknown): boolean {
  if (!Array.isArray(only) || only.length === 0) return true
  for (const value of only) {
    if (typeof value !== 'string' || value === '') continue
    if (value === PYTHON_EXTRACT_VARIABLE_KIND || PYTHON_EXTRACT_VARIABLE_KIND.startsWith(`${value}.`)) return true
  }
  return false
}

function handleCodeAction(params: unknown): unknown {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return []
  const record = params as Record<string, unknown>
  const textDocument = record['textDocument']
  const uri =
    typeof textDocument === 'object' && textDocument !== null && !Array.isArray(textDocument)
      ? (textDocument as Record<string, unknown>)['uri']
      : undefined
  const range = record['range']
  if (typeof uri !== 'string' || !isRangeLike(range)) return []
  const context = record['context']
  const only =
    typeof context === 'object' && context !== null && !Array.isArray(context)
      ? (context as Record<string, unknown>)['only']
      : undefined
  if (!kindRequested(only)) return []
  const text = documents.get(uri)
  if (text === undefined) return []
  const extracted = extractVariableAt(text, {
    start: { line: range.start.line, character: range.start.character },
    end: { line: range.end.line, character: range.end.character },
  })
  if (extracted === undefined) return []
  return [
    {
      title: extracted.title,
      kind: extracted.kind,
      edit: {
        changes: {
          [uri]: extracted.edits.map((edit) => ({ range: edit.range, newText: edit.newText })),
        },
      },
    },
  ]
}

function handleNotification(method: string, params: unknown): void {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return
  const record = params as Record<string, unknown>
  if (method === 'textDocument/didOpen') {
    const textDocument = record['textDocument']
    if (typeof textDocument !== 'object' || textDocument === null || Array.isArray(textDocument)) return
    const document = textDocument as Record<string, unknown>
    if (typeof document['uri'] === 'string' && typeof document['text'] === 'string') {
      documents.set(document['uri'], document['text'])
    }
    return
  }
  if (method === 'textDocument/didChange') {
    const textDocument = record['textDocument']
    const uri =
      typeof textDocument === 'object' && textDocument !== null && !Array.isArray(textDocument)
        ? (textDocument as Record<string, unknown>)['uri']
        : undefined
    if (typeof uri !== 'string') return
    const changes = record['contentChanges']
    if (!Array.isArray(changes)) return
    // 本服务声明 Full 同步；只接受不带 range 的整篇内容变化。
    for (const change of changes) {
      if (typeof change !== 'object' || change === null || Array.isArray(change)) continue
      const entry = change as Record<string, unknown>
      if (entry['range'] === undefined && typeof entry['text'] === 'string') documents.set(uri, entry['text'])
    }
    return
  }
  if (method === 'textDocument/didClose') {
    const textDocument = record['textDocument']
    const uri =
      typeof textDocument === 'object' && textDocument !== null && !Array.isArray(textDocument)
        ? (textDocument as Record<string, unknown>)['uri']
        : undefined
    if (typeof uri === 'string') documents.delete(uri)
  }
}

function handleMessage(message: JsonRpcMessage): void {
  if (typeof message.method !== 'string') return
  const method = message.method
  const hasId = message.id !== undefined && message.id !== null
  if (!hasId) {
    if (method === 'exit') {
      process.exit(0)
    }
    handleNotification(method, message.params)
    return
  }
  try {
    if (method === 'initialize') {
      respond(message.id, {
        capabilities: {
          textDocumentSync: TEXT_DOCUMENT_SYNC_FULL,
          codeActionProvider: { codeActionKinds: [PYTHON_EXTRACT_VARIABLE_KIND] },
        },
        serverInfo: { name: 'dsh-python-refactor', version: '1.0.0' },
      })
      return
    }
    if (method === 'shutdown') {
      respond(message.id, null)
      return
    }
    if (method === 'textDocument/codeAction') {
      respond(message.id, handleCodeAction(message.params))
      return
    }
    respondError(message.id, -32601, `Method not found: ${method}`)
  } catch (error) {
    respondError(message.id, -32603, error instanceof Error ? error.message : String(error))
  }
}

let buffer: Buffer = Buffer.alloc(0)

function pump(): void {
  for (;;) {
    const headerEnd = buffer.indexOf('\r\n\r\n')
    if (headerEnd < 0) {
      if (buffer.length > MAX_HEADER_BYTES) buffer = Buffer.alloc(0)
      return
    }
    const header = buffer.subarray(0, headerEnd).toString('ascii')
    let contentLength: number | undefined
    for (const line of header.split('\r\n')) {
      const colon = line.indexOf(':')
      if (colon < 0) continue
      if (line.slice(0, colon).trim().toLowerCase() !== CONTENT_LENGTH_HEADER) continue
      const parsed = Number(line.slice(colon + 1).trim())
      if (Number.isInteger(parsed) && parsed >= 0) contentLength = parsed
    }
    if (contentLength === undefined) {
      buffer = buffer.subarray(headerEnd + 4)
      continue
    }
    const bodyStart = headerEnd + 4
    if (buffer.length < bodyStart + contentLength) return
    const body = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8')
    buffer = buffer.subarray(bodyStart + contentLength)
    try {
      const message: unknown = JSON.parse(body)
      if (typeof message === 'object' && message !== null && !Array.isArray(message)) {
        handleMessage(message as JsonRpcMessage)
      }
    } catch {
      // 非法 JSON-RPC 帧：丢弃并继续读下一帧，协议流不因单帧损坏而停摆。
    }
  }
}

process.stdin.on('data', (chunk: Buffer | string) => {
  buffer = Buffer.concat([buffer, typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk])
  pump()
})
process.stdin.on('end', () => {
  pump()
})
// 保持进程存活直到客户端关闭 stdin / 发送 exit；不向 stdout 写任何非协议内容。
process.stdin.resume()
