/**
 * Inline Assistant 的客户端纯逻辑（不碰 DOM / 网络 / React）：
 *
 * - 从编辑器快照抓选取区目标（空选区扩成当前行、只读/无身份/空行拒绝）；
 * - 应用前校验文档快照与选区原文（生成期间文档变化 → 拒绝应用）；
 * - 只替换 from..to 的替换计划（选区外逐字不变）；
 * - 复用 `computeLineDiff` 的选区 diff 包装；
 * - 请求构造与失败码 → 本地化文案映射。
 */
import {
  INLINE_ASSIST_MAX_INSTRUCTION_CHARS,
  type FilesInlineAssistCode,
  type FilesInlineAssistRequest,
} from '../../contract.js'
import { t, type FilesLocaleKey } from '../locale/index.js'
import { computeLineDiff, type LineDiff } from '../view/local-history.js'

/** 选区（UTF-16 偏移）。 */
export interface InlineAssistSelection {
  readonly from: number
  readonly to: number
}

/** 从编辑器读到的最小快照。 */
export interface InlineAssistViewSnapshot {
  readonly document: string
  readonly selection: InlineAssistSelection
  readonly readOnly: boolean
}

/** 选区捕获失败的原因。 */
export type InlineAssistCaptureFailure = 'no-identity' | 'read-only' | 'no-selection' | 'invalid-selection'

/** 捕获到的 Inline Assistant 目标。 */
export interface InlineAssistTarget {
  readonly sessionId: string
  readonly path: string
  readonly languageId?: string | undefined
  readonly document: string
  readonly from: number
  readonly to: number
  readonly text: string
  /** 选区为空、已扩成当前行。 */
  readonly expanded: boolean
}

/** 捕获结果。 */
export type InlineAssistCaptureResult =
  | { readonly ok: true; readonly target: InlineAssistTarget }
  | { readonly ok: false; readonly code: InlineAssistCaptureFailure }

/**
 * 取光标所在行的范围（不含行尾换行）。
 *
 * @param document - 全文。
 * @param head - 光标偏移。
 * @returns 行起点与终点。
 */
function lineRangeAt(document: string, head: number): InlineAssistSelection {
  const start = head <= 0 ? 0 : document.lastIndexOf('\n', head - 1) + 1
  const next = document.indexOf('\n', head)
  const end = next === -1 ? document.length : next
  return { from: start, to: Math.max(start, end) }
}

/**
 * 从编辑器快照捕获改写目标。
 *
 * - 非空选区：原样使用 `main`；
 * - 空选区：扩成当前行（不含换行）；空行/纯空白行视为无选区；
 * - 只读、无会话/路径身份、越界选区一律拒绝。
 *
 * @param input - 快照与编辑器身份。
 * @returns 目标或可读失败码。
 */
export function captureInlineTarget(input: {
  readonly snapshot: InlineAssistViewSnapshot
  readonly sessionId?: string | undefined
  readonly path?: string | undefined
  readonly languageId?: string | undefined
}): InlineAssistCaptureResult {
  const { snapshot } = input
  if (snapshot.readOnly) return { ok: false, code: 'read-only' }
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
  const path = typeof input.path === 'string' ? input.path : ''
  if (sessionId === '' || path === '') return { ok: false, code: 'no-identity' }
  const document = snapshot.document
  if (typeof document !== 'string') return { ok: false, code: 'invalid-selection' }
  const from = snapshot.selection?.from
  const to = snapshot.selection?.to
  if (
    typeof from !== 'number' ||
    typeof to !== 'number' ||
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from < 0 ||
    to > document.length ||
    from > to
  ) {
    return { ok: false, code: 'invalid-selection' }
  }
  let range: InlineAssistSelection = { from, to }
  let expanded = false
  if (from === to) {
    range = lineRangeAt(document, from)
    expanded = true
    if (document.slice(range.from, range.to).trim() === '') return { ok: false, code: 'no-selection' }
  }
  const text = document.slice(range.from, range.to)
  if (text === '') return { ok: false, code: 'no-selection' }
  const languageRaw = typeof input.languageId === 'string' ? input.languageId.trim() : ''
  const languageId = languageRaw !== '' && languageRaw.length <= 64 ? languageRaw : undefined
  return {
    ok: true,
    target: {
      sessionId,
      path,
      ...(languageId === undefined ? {} : { languageId }),
      document,
      from: range.from,
      to: range.to,
      text,
      expanded,
    },
  }
}

/**
 * 当前编辑器快照是否仍与捕获的目标一致（文档全文 + 选区原文 + 可编辑）。
 *
 * 只看捕获的 `from..to` 原文与文档全文：用户只是移动光标/选区不影响应用；
 * 文档任意位置变化、选区原文变化或变成只读都拒绝。
 *
 * @param snapshot - 当前快照。
 * @param target - 捕获的目标。
 * @returns 仍可应用时为 `true`。
 */
export function inlineTargetValid(snapshot: InlineAssistViewSnapshot, target: InlineAssistTarget): boolean {
  if (snapshot.readOnly) return false
  if (snapshot.document !== target.document) return false
  if (
    !Number.isInteger(target.from) ||
    !Number.isInteger(target.to) ||
    target.from < 0 ||
    target.to > snapshot.document.length ||
    target.from >= target.to
  ) {
    return false
  }
  return snapshot.document.slice(target.from, target.to) === target.text
}

/** 替换计划结果。 */
export type InlineAssistReplacementPlan =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly message: string }

/**
 * 只替换 from..to 的全文计划（用于应用与单测「选区外逐字不变」）。
 *
 * @param document - 原全文。
 * @param from - 起点。
 * @param to - 终点。
 * @param replacement - 替换文本。
 * @returns 新全文或失败原因。
 */
export function planInlineReplacement(
  document: string,
  from: number,
  to: number,
  replacement: string,
): InlineAssistReplacementPlan {
  if (
    typeof document !== 'string' ||
    typeof replacement !== 'string' ||
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from < 0 ||
    to > document.length ||
    from > to
  ) {
    return { ok: false, message: 'Invalid replacement range' }
  }
  return { ok: true, text: document.slice(0, from) + replacement + document.slice(to) }
}

/**
 * 选区原文到替换文本的行级差异（复用 `computeLineDiff`）。
 *
 * @param original - 选中原文。
 * @param replacement - 模型替换文本。
 * @returns 差异结果（带上下文，最多 400 行展示）。
 */
export function inlineDiffOf(original: string, replacement: string): LineDiff {
  return computeLineDiff(original, replacement, { context: 2, maxRows: 400 })
}

/** 请求构造结果。 */
export type InlineAssistRequestBuild =
  | { readonly ok: true; readonly request: FilesInlineAssistRequest }
  | { readonly ok: false; readonly message: string }

/**
 * 构造 Remote 请求（trim 指令并校验长度）。
 *
 * @param target - 捕获目标。
 * @param instruction - 用户指令。
 * @returns 请求或失败消息。
 */
export function buildInlineAssistRequest(
  target: InlineAssistTarget,
  instruction: string,
): InlineAssistRequestBuild {
  const trimmed = typeof instruction === 'string' ? instruction.trim() : ''
  if (trimmed === '') return { ok: false, message: 'The instruction is empty' }
  if (trimmed.length > INLINE_ASSIST_MAX_INSTRUCTION_CHARS) {
    return {
      ok: false,
      message: `The instruction is too long (max ${String(INLINE_ASSIST_MAX_INSTRUCTION_CHARS)} characters)`,
    }
  }
  const languageId = target.languageId?.trim()
  return {
    ok: true,
    request: {
      instruction: trimmed,
      document: target.document,
      selection: { from: target.from, to: target.to },
      ...(languageId === undefined || languageId === '' ? {} : { languageId }),
    },
  }
}

/** 客户端失败码（宿主失败码 + 应用/校验/传输失败码）。 */
export type InlineAssistClientFailureCode =
  | FilesInlineAssistCode
  | 'transport'
  | 'stale'
  | 'external-change'
  | 'conflict'
  | 'no-save'
  | 'save-failed'
  | 'no-selection'
  | 'read-only'
  | 'no-identity'
  | 'invalid-selection'
  | 'closed'
  | 'no-change'
  | 'unknown'

/** 结构化失败。 */
export interface InlineAssistFailure {
  readonly code: InlineAssistClientFailureCode
  readonly detail?: string | undefined
}

/**
 * 失败码 → locale 键。
 *
 * @param code - 失败码。
 * @returns 本地化文案键。
 */
export function inlineAssistFailureKey(code: InlineAssistClientFailureCode): FilesLocaleKey {
  switch (code) {
    case 'no-model':
      return 'inlineAssist.error.noModel'
    case 'disabled':
      return 'inlineAssist.error.disabled'
    case 'no-route':
      return 'inlineAssist.error.noRoute'
    case 'empty-output':
      return 'inlineAssist.error.emptyOutput'
    case 'too-large':
      return 'inlineAssist.error.tooLarge'
    case 'canceled':
      return 'inlineAssist.error.canceled'
    case 'timeout':
      return 'inlineAssist.error.timeout'
    case 'provider-error':
      return 'inlineAssist.error.providerError'
    case 'truncated-output':
      return 'inlineAssist.error.truncatedOutput'
    case 'invalid-input':
      return 'inlineAssist.error.invalidInput'
    case 'transport':
      return 'inlineAssist.error.transport'
    case 'stale':
      return 'inlineAssist.error.stale'
    case 'external-change':
      return 'inlineAssist.error.externalChange'
    case 'conflict':
      return 'inlineAssist.error.conflict'
    case 'no-save':
      return 'inlineAssist.error.noSave'
    case 'save-failed':
      return 'inlineAssist.error.saveFailed'
    case 'no-selection':
      return 'inlineAssist.error.noSelection'
    case 'read-only':
      return 'inlineAssist.error.readOnly'
    case 'no-identity':
      return 'inlineAssist.error.noIdentity'
    case 'invalid-selection':
      return 'inlineAssist.error.invalidInput'
    case 'closed':
      return 'inlineAssist.error.closed'
    case 'no-change':
      return 'inlineAssist.error.noChange'
    case 'unknown':
      return 'inlineAssist.error.unknown'
  }
}

/**
 * 失败 → 本地化文案（使用当前 locale）。
 *
 * @param failure - 结构化失败。
 * @returns 可直接显示的一句话。
 */
export function inlineAssistFailureText(failure: InlineAssistFailure): string {
  const key = inlineAssistFailureKey(failure.code)
  const detail = failure.detail?.trim() ?? ''
  if (
    key === 'inlineAssist.error.providerError' ||
    key === 'inlineAssist.error.transport' ||
    key === 'inlineAssist.error.saveFailed'
  ) {
    return t(key, { detail: detail === '' ? '—' : detail })
  }
  return t(key)
}

/**
 * 捕获失败 → 本地化文案。
 *
 * @param code - 捕获失败码。
 * @returns 可直接显示的一句话。
 */
export function inlineAssistCaptureText(code: InlineAssistCaptureFailure): string {
  return inlineAssistFailureText({ code })
}

/**
 * 在给定目标（真实环境是 `document`）上监听 Escape 并触发取消。
 *
 * 浮层自身也有 `onKeyDown`（焦点在浮层内时负责 cancel + stopPropagation），
 * 但生成期间输入框被禁用、`applying` 之外没有可靠的焦点停留点时，键盘事件
 * 可能落在页面 body 上。这个挂在 document 上的监听是兜底：只要浮层还挂着，
 * 无论焦点在哪，Esc 都能关闭/取消当前 Inline Assistant。已处理/已阻止默认行为
 * 的事件不重复触发。
 *
 * @param target - 事件目标（`document` 或测试替身）。
 * @param cancel - 取消回调（通常调用 controller.cancel()）。
 * @returns 卸载监听的函数。
 */
export function listenEscapeToCancel(
  target: Pick<Document, 'addEventListener' | 'removeEventListener'>,
  cancel: () => void,
): () => void {
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    cancel()
  }
  target.addEventListener('keydown', onKeyDown)
  return () => {
    target.removeEventListener('keydown', onKeyDown)
  }
}
