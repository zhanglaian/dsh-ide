/**
 * Language Platform v2 的本地结构兜底 → 编辑器结构 UI（W2 / ADR-0035 §4）。
 *
 * - **大纲**：`structure.outline(input)` → `StructureOutlineEntry[]`（`symbol-nav`
 *   在语言服务不可用/无结果时使用；`keymap-context` 用 `structureOfFile` 判断
 *   大纲入口是否可用）。
 * - **折叠**：`structure.fold(input)` → CodeMirror `foldService`，无 LSP 也能在
 *   `foldGutter` / `foldKeymap` 下折叠贡献声明的作用域。`fold` 契约允许同步数组
 *   或 Promise：同步结果按文本缓存；异步结果在途时先返回 null，完成后刷新
 *   `structureFoldRevisionField`（`CodeEditor` 的 `foldGutter` 监听它重建标记）。
 *
 * 本模块不按具体语言写分支，只消费注册表窄面与 shared 结构类型；所有失败
 * （注册表/贡献缺失、结构函数抛错、返回非法、Promise reject）都安静降级为空。
 */
import { foldService } from '@codemirror/language'
import { StateEffect, StateField, type EditorState, type Extension } from '@codemirror/state'
import { ViewPlugin, type EditorView, type ViewUpdate } from '@codemirror/view'
import {
  isRange,
  type EditorLanguageContribution,
  type EditorOutlineItem,
  type EditorStructureContribution,
  type EditorStructureInput,
  type FoldingRange,
  type LanguageId,
} from '@zhangzhian/dsh-ide-shared/language-v2'

/** 文件解析结果的结构形状（与 `EditorLanguageRegistry.resolveFile` 对齐）。 */
export interface StructureFileResolution {
  readonly descriptor?: { readonly id: LanguageId }
  readonly contribution?: EditorLanguageContribution
}

/** 结构兜底消费的注册表窄面（真实 `EditorLanguageRegistry` 结构兼容）。 */
export interface StructureRegistryLike {
  resolveFile?(file: string, firstLine?: string): StructureFileResolution
  structureOf?(languageId: LanguageId): EditorStructureContribution | undefined
}

/** 解析出的语言 id 与它的结构贡献。 */
export interface StructureTarget {
  readonly languageId: LanguageId
  readonly structure: EditorStructureContribution
}

/** 大纲浮层使用的一行（与 `symbol-nav.ts` 的 `OutlineEntry` 同形）。 */
export interface StructureOutlineEntry {
  readonly kind: string
  readonly name: string
  readonly where: string
  /** 1-based 行号（`focusAt` 使用）。 */
  readonly line: number
}

/**
 * 按文件解析语言 id，再从注册表 `structureOf(languageId)` 取结构贡献。
 *
 * 先问注册表的结构查询；测试替身/旧实现没有 `structureOf` 时回退到
 * `resolveFile(...).contribution.structure`。认不出文件/没有结构贡献时 undefined。
 *
 * @param registry - 注册表窄面（可空）。
 * @param fileName - 文件名或路径。
 * @returns `{ languageId, structure }` 或 undefined。
 */
export function structureOfFile(
  registry: StructureRegistryLike | undefined | null,
  fileName: string,
): StructureTarget | undefined {
  if (registry === undefined || registry === null) return undefined
  let resolved: StructureFileResolution | undefined
  try {
    resolved = registry.resolveFile?.(fileName)
  } catch {
    resolved = undefined
  }
  const languageId = resolved?.descriptor?.id ?? resolved?.contribution?.languageId
  if (languageId === undefined) return undefined
  let structure: EditorStructureContribution | undefined
  try {
    structure = registry.structureOf?.(languageId)
  } catch {
    structure = undefined
  }
  structure ??= resolved?.contribution?.structure
  if (structure === undefined) return undefined
  return { languageId, structure }
}

/**
 * shared `EditorOutlineItem[]` → 大纲浮层行（1-based 行号；跳过非法项）。
 *
 * 行号优先取 `selectionRange.start.line`（名字所在行），否则 `range.start.line`；
 * `where` 显示该行号，点击条目跳到该行。空数组/非法输入安全返回 `[]`。
 *
 * @param items - 结构贡献返回的大纲条目。
 * @returns 新数组（保持原顺序）。
 */
export function outlineEntriesFromStructure(
  items: readonly EditorOutlineItem[] | undefined | null,
): StructureOutlineEntry[] {
  if (!Array.isArray(items)) return []
  const entries: StructureOutlineEntry[] = []
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue
    if (typeof item.name !== 'string' || item.name.length === 0) continue
    if (!isRange(item.range)) continue
    const selection = item.selectionRange !== undefined && isRange(item.selectionRange)
      ? item.selectionRange
      : item.range
    const line = Math.max(1, Math.trunc(selection.start.line) + 1)
    entries.push({
      kind: typeof item.kind === 'string' && item.kind.length > 0 ? item.kind : 'symbol',
      name: item.name,
      where: String(line),
      line,
    })
  }
  return entries
}

/**
 * 调用 v2 结构贡献的 `outline` 并转换成大纲行（无 LSP 也可用）。
 *
 * `outline` 可同步或异步返回；缺失/抛错/reject/非数组一律返回 `[]`，绝不向 UI 抛。
 *
 * @param registry - 注册表窄面（可空）。
 * @param fileName - 文件名或路径（解析语言 id）。
 * @param text - 当前文档全文。
 * @param uri - 可选 URI（传递到 `EditorStructureInput.uri`）。
 * @returns 大纲行；不可用/失败时 `[]`。
 */
export async function structureOutlineEntries(
  registry: StructureRegistryLike | undefined | null,
  fileName: string,
  text: string,
  uri?: string,
): Promise<StructureOutlineEntry[]> {
  const target = structureOfFile(registry, fileName)
  const outline = target?.structure.outline
  if (target === undefined || typeof outline !== 'function') return []
  const input: EditorStructureInput = {
    languageId: target.languageId,
    text: typeof text === 'string' ? text : '',
    ...(typeof uri === 'string' && uri.length > 0 ? { uri } : {}),
  }
  try {
    const items = await outline.call(target.structure, input)
    return outlineEntriesFromStructure(items)
  } catch {
    return []
  }
}

/**
 * 纯函数：把 shared `FoldingRange[]` 映射成某一行可用的 CodeMirror 折叠范围。
 *
 * `FoldingRange.startLine/endLine` 是 0-based 且 end 包含；折叠隐藏从起始行
 * 行尾到结束行行尾的文本（保留起始行标题）。只匹配 `startLine` 等于
 * `lineStart` 所在 0-based 行号的第一个合法范围；越界/单行/非法项跳过。
 *
 * @param ranges - 结构贡献返回的折叠范围。
 * @param state - 当前编辑器状态（取文档行结构）。
 * @param lineStart - `foldService` 给出的行起点偏移。
 * @returns `{ from, to }` 或 null。
 */
export function foldRangeOnLine(
  ranges: readonly FoldingRange[] | undefined | null,
  state: EditorState,
  lineStart: number,
): { from: number; to: number } | null {
  if (!Array.isArray(ranges)) return null
  const clamp = Math.max(0, Math.min(state.doc.length, lineStart))
  const headerLine = state.doc.lineAt(clamp).number - 1
  for (const range of ranges) {
    if (typeof range !== 'object' || range === null) continue
    if (!Number.isInteger(range.startLine) || !Number.isInteger(range.endLine)) continue
    if (range.startLine !== headerLine || range.endLine <= range.startLine) continue
    if (range.startLine < 0 || range.endLine >= state.doc.lines) continue
    const start = state.doc.line(range.startLine + 1)
    const end = state.doc.line(range.endLine + 1)
    if (end.to <= start.to) continue
    return { from: start.to, to: end.to }
  }
  return null
}

/** 判定 thenable（结构贡献的 `fold` 允许返回 Promise）。 */
function isPromiseLike(value: unknown): value is PromiseLike<readonly FoldingRange[]> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { readonly then?: unknown }).then === 'function'
  )
}

/** 结构折叠异步完成后的刷新信号（递增版本号，`foldGutter` 的 foldingChanged 监听）。 */
export const structureFoldRevisionEffect = StateEffect.define<null>()

/** 结构折叠版本号（由 `CodeEditor` 装在基础扩展里，所有结构贡献共用）。 */
export const structureFoldRevisionField = StateField.define<number>({
  create: () => 0,
  update(value, transaction) {
    let next = value
    for (const effect of transaction.effects) {
      if (effect.is(structureFoldRevisionEffect)) next += 1
    }
    return next
  },
})

/**
 * `foldGutter({ foldingChanged })` 用的比较器：只有结构折叠版本变化才重建标记。
 *
 * @param update - CodeMirror 视图更新。
 * @returns 版本号是否变化。
 */
export function structureFoldChanged(update: ViewUpdate): boolean {
  return (
    update.startState.field(structureFoldRevisionField, false) !==
    update.state.field(structureFoldRevisionField, false)
  )
}

/**
 * 把 v2 贡献的 `structure.fold` 接入 CodeMirror `foldService`。
 *
 * 没有注册表/文件无贡献/贡献没有 `fold` 时返回 `[]`（保持原有语法树折叠与
 * legacy 行为）。同步返回的折叠范围按当前文本缓存；异步返回在途时返回 null，
 * 完成后刷新版本号并让 `foldGutter` 重建标记。`fold` 抛错/reject/非法返回都
 * 安静降级。每次对相同文本只调用一次 `fold`，直到文本变化。
 *
 * @param registry - 注册表窄面（可空）。
 * @param fileName - 文件名或路径。
 * @returns CodeMirror 扩展（foldService + 异步刷新插件）。
 */
export function structureFoldExtension(
  registry: StructureRegistryLike | undefined | null,
  fileName: string,
): Extension {
  const target = structureOfFile(registry, fileName)
  const fold = target?.structure.fold
  if (target === undefined || typeof fold !== 'function') return []
  const structure = target.structure
  const languageId = target.languageId
  let cached: { readonly text: string; readonly ranges: readonly FoldingRange[] } | undefined
  let pendingText: string | undefined
  let refresh: (() => void) | undefined

  const service = (
    state: EditorState,
    lineStart: number,
    _lineEnd: number,
  ): { from: number; to: number } | null => {
    const text = state.doc.toString()
    if (cached === undefined || cached.text !== text) {
      cached = undefined
      if (pendingText !== text) {
        let result: readonly FoldingRange[] | Promise<readonly FoldingRange[]>
        try {
          result = fold.call(structure, { languageId, text })
        } catch {
          return null
        }
        if (Array.isArray(result)) {
          cached = { text, ranges: result }
          pendingText = undefined
        } else if (isPromiseLike(result)) {
          pendingText = text
          void Promise.resolve(result).then(
            (ranges) => {
              if (pendingText !== text) return
              pendingText = undefined
              if (!Array.isArray(ranges)) return
              cached = { text, ranges }
              refresh?.()
            },
            () => {
              if (pendingText === text) pendingText = undefined
            },
          )
          return null
        } else {
          return null
        }
      } else {
        // 同一文本的异步折叠仍在途：等它完成，不重复调用 fold()。
        return null
      }
    }
    if (cached === undefined) return null
    return foldRangeOnLine(cached.ranges, state, lineStart)
  }

  const refreshPlugin = ViewPlugin.fromClass(
    class {
      private readonly view: EditorView

      constructor(view: EditorView) {
        this.view = view
        refresh = () => {
          if (!view.dom.isConnected) return
          view.dispatch({ effects: structureFoldRevisionEffect.of(null) })
        }
      }

      destroy(): void {
        refresh = undefined
      }
    },
  )

  return [foldService.of(service), refreshPlugin]
}
