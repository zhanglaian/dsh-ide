/**
 * 行式 JSON（JSON Lines / NDJSON）的极简高亮（W7 从 `dsh-ide-files` 迁出）。
 *
 * 自研的理由：`@codemirror/lang-json` 是**整篇一个 JSON 文档**的语法，
 * 遇到 `.jsonl`（一行一个独立 JSON）会在第二个对象处报错并停止高亮。
 *
 * 这里不建语法树，只按字符扫一遍分四类：字符串 / 数字 / 字面量 / 标点。
 * 每行**独立**处理（`StreamLanguage` 的 `token` 每行从头开始调），
 * 所以不存在「跨行状态」。
 */
import type { StreamParser, StringStream } from '@codemirror/language'

/** 行式 JSON 的 `StreamLanguage` 模式。 */
export const jsonlMode: StreamParser<Record<string, never>> = {
  name: 'jsonl',
  startState: () => ({}),
  token(stream: StringStream): string | null {
    if (stream.eatWhile(/\s/)) return null
    const ch = stream.string.charAt(stream.pos)
    if (ch === '"') {
      // 扫到未转义的闭引号为止。
      let escaped = false
      stream.next()
      while (!stream.eol()) {
        const c = stream.next()
        if (c === undefined) break
        if (escaped) {
          escaped = false
          continue
        }
        if (c === '\\') {
          escaped = true
          continue
        }
        if (c === '"') break
      }
      return 'string'
    }
    if (/[-0-9]/.test(ch)) {
      stream.match(/-?\d+(\.\d+)?([eE][+-]?\d+)?/)
      return 'number'
    }
    if (stream.match(/true|false|null/) !== null) return 'atom'
    if (stream.match(/[{}[\],:]/) !== null) return 'punctuation'
    stream.next()
    return 'invalid'
  },
  languageData: { commentTokens: { line: '//' } },
}
