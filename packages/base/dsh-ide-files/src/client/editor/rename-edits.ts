/**
 * 重命名 WorkspaceEdit 的纯文本应用（不碰 DOM / 网络，可单测）。
 *
 * 文本一律按 LF 处理（编辑器传给语言服务的就是 LF；磁盘读取方先 `normalizeEol`，
 * 写回时宿主按原文件行尾还原）。LSP 位置是 0-based 行 + UTF-16 列，正好等于
 * JavaScript 字符串下标；这里把区间解析成偏移、校验不重叠后倒序应用。
 */
import type { EditorLanguageTextEdit, EditorLanguageTextPosition } from './editor-language.js'

/** 已解析成 JavaScript 字符串偏移的一条编辑。 */
export interface ResolvedTextEdit {
  readonly from: number
  readonly to: number
  readonly insert: string
}

/** 编辑解析/应用结果（失败不抛）。 */
export type TextEditsResult =
  | { readonly ok: true; readonly changes: readonly ResolvedTextEdit[]; readonly text: string }
  | { readonly ok: false; readonly message: string }

/** 每一行的起始偏移（`\n` 分割；末尾换行后还有一个空行）。 */
function lineStartsOf(text: string): number[] {
  const starts = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1)
  }
  return starts
}

/** 一个 LSP 位置 → 字符串偏移；非法位置返回 undefined。 */
function offsetOf(text: string, starts: readonly number[], position: EditorLanguageTextPosition): number | undefined {
  const { line, character } = position
  if (!Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) return undefined
  const start = starts[line]
  if (start === undefined) return undefined
  const next = starts[line + 1]
  const contentEnd = next === undefined ? text.length : next - 1
  if (character > contentEnd - start) return undefined
  return start + character
}

/**
 * 把 LSP 文本编辑解析成偏移并应用到一份 LF 文本。
 *
 * @param text - 当前文本（LF；位置坐标系与服务端看到的一致）。
 * @param edits - 文本编辑（可能乱序，但必须互不重叠）。
 * @returns 新文本或可读拒绝原因。
 */
export function applyTextEditsToText(text: string, edits: readonly EditorLanguageTextEdit[]): TextEditsResult {
  if (edits.length === 0) return { ok: true, changes: [], text }
  const starts = lineStartsOf(text)
  const resolved: ResolvedTextEdit[] = []
  for (const edit of edits) {
    const from = offsetOf(text, starts, edit.range.start)
    const to = offsetOf(text, starts, edit.range.end)
    if (from === undefined || to === undefined || to < from) {
      return { ok: false, message: '重命名编辑的位置超出了当前文件内容' }
    }
    resolved.push({ from, to, insert: edit.newText })
  }
  resolved.sort((left, right) => left.from - right.from || left.to - right.to)
  for (let index = 1; index < resolved.length; index += 1) {
    const previous = resolved[index - 1]
    const current = resolved[index]
    if (previous !== undefined && current !== undefined && previous.to > current.from) {
      return { ok: false, message: '重命名返回了相互重叠的文本编辑' }
    }
  }
  // 从后往前替换，前面的偏移不需要重算。
  let next = text
  for (let index = resolved.length - 1; index >= 0; index -= 1) {
    const change = resolved[index]
    if (change === undefined) continue
    next = next.slice(0, change.from) + change.insert + next.slice(change.to)
  }
  return { ok: true, changes: resolved, text: next }
}
