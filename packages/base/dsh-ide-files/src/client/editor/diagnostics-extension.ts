/**
 * 编辑器**内联诊断**（票 04 / spec §4.7 D4/D6/D7）：CodeMirror 官方 lint 扩展的
 * 装配层 + 位置/严重级映射的纯函数。
 *
 * ## 数据从哪来
 *
 * 不自己发请求：诊断由 `diagnostics-store`（同一会话一份快照）提供，Problems 与
 * 编辑器因此**同源同位置**。store 快照变化时用 `setDiagnostics` 把最新诊断推进
 * 编辑器；`linter()` 仍挂着，负责初次打开与文档改动后的重算。
 *
 * ## 什么时候挂
 *
 * 只有「文件语言注册声明 `diagnostics` 能力位 **且** 该文件有语言服务」才挂
 * （`diagnosticsExtensionsFor` 的闸门，与补全/悬停同一套能力位判据）。没有 runs
 * 桥 / 没有语言服务 / 请求失败：安静降级为空扩展，编辑器行为与以前完全一致。
 *
 * ## 位置映射
 *
 * 宿主给的是语言服务的 0-based `line` / `character` + 可选 `endLine` / `endCharacter`。
 * 有 end 就画精确区间；没有（旧宿主 / 旧插件）退化为**标识符边界 → 行尾**：
 * 常见诊断都指向一个符号，标到词尾比标到行尾可读，也不会把整行变红。
 *
 * ## 不画 gutter 图标
 *
 * 用户明确要求问题**只在正文里画波浪线**：gutter 里不再放 `lintGutter()` 的
 * 圆点/三角（它们和断点圆点挤在同一列，既增加列宽又难分辨）。悬停波浪线仍能
 * 看到诊断详情（官方 lint 的 hover）；Problems 面板是完整列表。
 *
 * ## 样式
 *
 * 只覆盖 lint 扩展的基础主题里**硬编码颜色**的那几处（波浪线 / 悬停项左边框 /
 * 选中高亮），全部换成平台 `--dsw-*` 令牌：深浅主题由平台换令牌自动跟随。
 */
import {
  forceLinting,
  linter,
  setDiagnostics,
  type Diagnostic,
  type LintSource,
} from '@codemirror/lint'
import type { Extension, Text } from '@codemirror/state'
import { EditorView, ViewPlugin } from '@codemirror/view'
import { getFileDiagnostics, subscribeSessionDiagnostics } from './diagnostics-store.js'
import {
  hasEditorCapability,
  hasLanguageServiceForFile,
  type EditorLanguageDiagnostic,
} from './editor-language.js'

/** 一个编辑器的诊断身份（会话 + 工作区相对路径）。 */
export interface DiagnosticHost {
  readonly sessionId: string
  readonly path: string
}

/** 一条诊断的位置（宿主 DTO 的位置子集；`end*` 可选）。 */
export interface DiagnosticPositionLike {
  readonly line: number
  readonly character: number
  readonly endLine?: number | undefined
  readonly endCharacter?: number | undefined
}

/** 标识符字符（Unicode 字母 / 数字 / `_` / `$`；无 end 时的兜底边界用）。 */
const IDENTIFIER_CHAR = /[\p{L}\p{N}_$]/u

/** 平台令牌 → 四档严重级的颜色（只列存在的令牌，见 design-tokens 闸门）。 */
const LINT_THEME = EditorView.theme({
  /*
   * 波浪线：lint 基础主题用硬编码的 #f11 / orange / #999 / #66d 画背景图。
   * 换成 text-decoration 后颜色可以吃平台令牌；先统一清掉基础主题的背景图。
   */
  '.cm-lintRange': {
    backgroundImage: 'none',
    textDecorationLine: 'underline',
    textDecorationStyle: 'wavy',
    textUnderlineOffset: '2px',
  },
  '.cm-lintRange-error': { textDecorationColor: 'var(--dsw-alias-state-error-primary)' },
  '.cm-lintRange-warning': { textDecorationColor: 'var(--dsw-alias-state-warn-primary)' },
  '.cm-lintRange-info': { textDecorationColor: 'var(--dsw-alias-state-business-primary)' },
  '.cm-lintRange-hint': { textDecorationColor: 'var(--dsw-alias-label-tertiary)' },
  '.cm-lintRange-active': { backgroundColor: 'var(--dsw-alias-bg-multi-select)' },
  /* hover / gutter 悬浮卡里每条诊断的左边框（基础主题同样写死了颜色）。 */
  '.cm-diagnostic-error': { borderLeftColor: 'var(--dsw-alias-state-error-primary)' },
  '.cm-diagnostic-warning': { borderLeftColor: 'var(--dsw-alias-state-warn-primary)' },
  '.cm-diagnostic-info': { borderLeftColor: 'var(--dsw-alias-state-business-primary)' },
  '.cm-diagnostic-hint': { borderLeftColor: 'var(--dsw-alias-label-tertiary)' },
  '.cm-diagnosticSource': { color: 'var(--dsw-alias-label-tertiary)' },
})

/**
 * 严重级映射：宿主 DTO → CodeMirror 词表（同一组名字；未知值按 error）。
 *
 * 未知值按 error 是刻意的：服务端没说清严重级时，漏报比误报更糟。
 * @param value - 不可信严重级。
 * @returns CodeMirror 严重级。
 */
export function lintSeverityOf(value: unknown): Diagnostic['severity'] {
  if (value === 'error' || value === 'warning' || value === 'info' || value === 'hint') return value
  return 'error'
}

/**
 * 把任意数字钳到 `[0, max]`（非数字按 0；NaN / Infinity 不往上抛）。
 * @param value - 不可信数字。
 * @param max - 上界。
 * @returns 整数。
 */
function clampOffset(value: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.min(Math.max(Math.trunc(value), 0), max)
}

/**
 * 有区间终点时算它的文档偏移。
 * @param doc - 文档。
 * @param diagnostic - 诊断位置。
 * @returns 偏移；end 缺失 / 非法时 undefined。
 */
function endOffsetOf(doc: Text, diagnostic: DiagnosticPositionLike): number | undefined {
  const { endLine, endCharacter } = diagnostic
  if (typeof endLine !== 'number' || typeof endCharacter !== 'number') return undefined
  if (!Number.isFinite(endLine) || !Number.isFinite(endCharacter)) return undefined
  if (endLine < 0 || endCharacter < 0) return undefined
  const line = doc.line(clampOffset(endLine, doc.lines - 1) + 1)
  return line.from + clampOffset(endCharacter, line.length)
}

/**
 * 一条诊断 → 文档区间（`[from, to)`）。
 *
 * 规则：
 * 1. 有合法 `end*`（映射后严格大于起点）→ 精确区间，跨行也支持；
 * 2. 没有 / 非法 / 终点在起点之前 → 兜底：从起点标到**标识符边界**（中文等
 *    Unicode 字母算标识符）；
 * 3. 起点不在标识符里（空白 / 行尾 / 标点）→ 标到**行尾**（空行退化为零长度）。
 *
 * 所有越界（行号 / 列号超过文档）都钳制，不抛 —— 宿主快照比缓冲区旧是常态。
 *
 * @param doc - 文档（`EditorState.doc`）。
 * @param diagnostic - 宿主诊断的位置字段。
 * @returns CodeMirror 的 `{ from, to }`。
 */
export function diagnosticRangeOf(
  doc: Text,
  diagnostic: DiagnosticPositionLike,
): { readonly from: number; readonly to: number } {
  const line = doc.line(clampOffset(diagnostic.line, doc.lines - 1) + 1)
  const startOffset = clampOffset(diagnostic.character, line.length)
  const from = line.from + startOffset

  const end = endOffsetOf(doc, diagnostic)
  if (end !== undefined && end > from) return { from, to: end }

  // 兜底：标识符边界 → 行尾。
  const text = line.text
  const first = text.charAt(startOffset)
  if (first !== '' && IDENTIFIER_CHAR.test(first)) {
    let offset = startOffset
    while (offset < text.length && IDENTIFIER_CHAR.test(text.charAt(offset))) offset += 1
    return { from, to: line.from + offset }
  }
  return { from, to: line.to }
}

/**
 * 一个文件的 store 快照 → CodeMirror 诊断列表（编辑器与 Problems 同源）。
 * @param doc - 当前文档。
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @returns CodeMirror 诊断列表。
 */
export function lintDiagnosticsOf(doc: Text, sessionId: string, path: string): Diagnostic[] {
  const out: Diagnostic[] = []
  for (const item of getFileDiagnostics(sessionId, path)) {
    out.push(toLintDiagnostic(doc, item))
  }
  return out
}

/**
 * 一条宿主诊断 → CodeMirror 诊断。
 * @param doc - 当前文档。
 * @param item - 宿主诊断。
 * @returns CodeMirror 诊断。
 */
function toLintDiagnostic(doc: Text, item: EditorLanguageDiagnostic): Diagnostic {
  const range = diagnosticRangeOf(doc, item)
  return {
    from: range.from,
    to: range.to,
    severity: lintSeverityOf(item.severity),
    message: item.message,
    ...(item.source === undefined ? {} : { source: item.source }),
  }
}

/**
 * 这个文件要不要挂内联诊断：能力位 + 语言服务，两条都满足才挂。
 *
 * 判据只认通用能力位，不认具体语言：给一门新语言开 `diagnostics` 能力位即可。
 * @param path - 工作区相对路径。
 * @returns 需要挂时 true。
 */
export function diagnosticsEnabledFor(path: string): boolean {
  return hasEditorCapability(path, 'diagnostics') && hasLanguageServiceForFile(path)
}

/**
 * 造**不门控**的诊断扩展（调用方或 {@link diagnosticsExtensionsFor} 已确认要挂）。
 *
 * 组成：
 * - `linter(source)`：打开 / 文档改动后按 store 快照重算（官方 lint 状态机）；
 * - 订阅 store 的 `ViewPlugin`：快照更新时 `setDiagnostics` 立即刷新（不等用户敲键）；
 * - 平台令牌主题（波浪线 / 悬停卡）。
 *
 * @param host - 会话 + 路径。
 * @returns CodeMirror 扩展。
 */
export function diagnosticsExtension(host: DiagnosticHost): Extension {
  const source: LintSource = (view) => lintDiagnosticsOf(view.state.doc, host.sessionId, host.path)

  /** store 快照变化 → 把最新诊断推进编辑器（Problems 与编辑器同源）。 */
  const storePlugin = ViewPlugin.fromClass(
    class {
      private readonly unsubscribe: () => void

      /**
       * @param view - 编辑器。
       */
      constructor(private readonly view: EditorView) {
        this.unsubscribe = subscribeSessionDiagnostics(host.sessionId, () => {
          const current = this.view
          current.dispatch(
            setDiagnostics(current.state, lintDiagnosticsOf(current.state.doc, host.sessionId, host.path)),
          )
          /*
           * 同一次快照里可能有新的诊断，但 lint 引擎自己的 idle 计时器还没到 ——
           * 让它在下一拍按 source 再算一遍，保证「打开文件后 3s 内出现波浪线」。
           */
          forceLinting(current)
        })
      }

      /** 页签关掉 / 切文件：退订，别让旧编辑器继续收快照。 */
      destroy(): void {
        this.unsubscribe()
      }
    },
  )

  return [linter(source), storePlugin, LINT_THEME]
}

/**
 * 按能力位门控的扩展工厂：不满足条件返回空数组（不挂、不轮询、不报错）。
 * @param host - 会话 + 路径。
 * @returns CodeMirror 扩展（可能为空数组）。
 */
export function diagnosticsExtensionsFor(host: DiagnosticHost): Extension {
  if (!diagnosticsEnabledFor(host.path)) return []
  return diagnosticsExtension(host)
}
