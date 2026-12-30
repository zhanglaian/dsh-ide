/**
 * DAP 线上消息的形状。
 *
 * 字段全部可选：这些对象来自 `JSON.parse`，任何一项都可能缺失或类型不对；
 * 调用方必须先判类型再使用（与 `lsp/jsonrpc.ts` 的解析结果同一口径）。
 */
import type { JsonRpcMessage } from '../../lsp/jsonrpc.js'

/** 一条 DAP 消息（request / response / event 共用外壳）。 */
export interface DapMessage extends JsonRpcMessage {
  readonly seq?: number
  readonly type?: 'request' | 'response' | 'event'
  readonly command?: string
  readonly arguments?: unknown
  readonly event?: string
  readonly request_seq?: number
  readonly success?: boolean
  readonly message?: string
  readonly body?: unknown
}

/** 一条事件（`event` 已判过类型）。 */
export interface DapEvent extends DapMessage {
  readonly type: 'event'
  readonly event: string
}
