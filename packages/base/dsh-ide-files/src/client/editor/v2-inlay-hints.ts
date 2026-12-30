/**
 * Language Platform v2 —— Inlay Hints（行内提示）的 CodeMirror 消费层。
 *
 * 通用实现，不按语言分支：
 * - 文档有 v2 languageId 时，在打开 / 变更 debounce 后请求 `inlayHints`
 *   Feature（request = `{ uri, range: 全文范围 }`）；
 * - 把 `InlayHint[]` 归一成纯规格（label 字符串或 part 数组拼接、tooltip、kind），
 *   再转成 CodeMirror widget decoration；
 * - 请求失败 / 超时 / 无 provider / 形状非法：安静清空，不抛、不阻塞编辑；
 * - 切文件 / 关闭编辑器：Compartment 重配销毁 ViewPlugin，定时器与在途请求作废。
 *
 * ## 开关
 *
 * 默认**开启**；用户可在本地存储键 `dsh-devtools:files:inlay-hints:v1` 写 `'0'`
 * 关闭（{@link writeInlayHintsEnabled}），或由调用方通过 `isEnabled` 参数覆盖。
 * 后续设置页驱动同一个键即可。
 *
 * ## 位置与越界
 *
 * `position` 是 0-based line / UTF-16 character。行号超出文档 / 列号超出该行
 * 长度（或非整数）的提示整条丢弃；`position` 映射到行首偏移后作为 widget 的
 * 锚点，不修改文档内容。
 */
import {
  StateEffect,
  StateField,
  type Extension,
  type Range,
  type Text,
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view'
import { defaultPreferenceStorage, type PreferenceStorage } from '../prefs.js'
import type { V2EditorRequestContext } from './v2-context.js'
import {
  isV2Range,
  requestLanguageFeature,
  resolveRequestUri,
  type LanguageFeatureBridge,
  type V2FeatureDocument,
  type V2Position,
  type V2Range,
} from './v2-features.js'

// ─────────────────────────────── 偏好 ───────────────────────────────

/** Inlay Hints 的本地开关键；`'0'` 关闭，其余（含未设置）按默认开启。 */
export const INLAY_HINTS_KEY = 'dsh-devtools:files:inlay-hints:v1'

/** 文档变更后重新请求的 debounce（毫秒）。 */
export const INLAY_HINTS_DEBOUNCE_MS = 300

/** 单次 inlayHints 请求超时（毫秒）。 */
export const INLAY_HINTS_TIMEOUT_MS = 5000

/**
 * 读 Inlay Hints 开关：默认开启，只有显式 `'0'` 才关闭。
 *
 * @param storage - 测试可注入；省略 = localStorage。
 * @returns 是否开启。
 */
export function readInlayHintsEnabled(
  storage: PreferenceStorage | null | undefined = undefined,
): boolean {
  const store = storage === undefined ? defaultPreferenceStorage() : storage ?? undefined
  if (store === undefined) return true
  try {
    return store.getItem(INLAY_HINTS_KEY) !== '0'
  } catch {
    return true
  }
}

/**
 * 写 Inlay Hints 开关（设置页 / 测试用）。
 *
 * @param enabled - 是否开启。
 * @param storage - 测试可注入；省略 = localStorage。
 */
export function writeInlayHintsEnabled(
  enabled: boolean,
  storage: PreferenceStorage | null | undefined = undefined,
): void {
  const store = storage === undefined ? defaultPreferenceStorage() : storage ?? undefined
  if (store === undefined) return
  try {
    store.setItem(INLAY_HINTS_KEY, enabled ? '1' : '0')
  } catch {
    // 存不下时仅本次会话不生效。
  }
}

// ─────────────────────────────── DTO / 归一 ───────────────────────────────

/** 与 shared `InlayHintLabelPart` 同形的结构类型。 */
export interface V2InlayHintLabelPart {
  readonly value: string
  readonly tooltip?: unknown
}

/** 与 shared `InlayHint` 同形的结构类型。 */
export interface V2InlayHint {
  readonly position: V2Position
  readonly label: string | readonly V2InlayHintLabelPart[]
  readonly kind?: 'type' | 'parameter' | 'other'
  readonly tooltip?: unknown
  readonly paddingLeft?: boolean
  readonly paddingRight?: boolean
}

/** 尚未映射到文档偏移的提示规格。 */
export interface InlayHintDraft {
  readonly position: V2Position
  readonly label: string
  readonly kind?: 'type' | 'parameter' | 'other'
  readonly tooltip?: string
  readonly paddingLeft: boolean
  readonly paddingRight: boolean
}

/** 已解析到文档偏移的提示规格（装饰与测试的稳定形状）。 */
export interface InlayHintSpec extends InlayHintDraft {
  /** 0-based 文档偏移（UTF-16 码元）。 */
  readonly offset: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositionLike(value: unknown): value is V2Position {
  return (
    isRecord(value) &&
    typeof value.line === 'number' &&
    Number.isInteger(value.line) &&
    value.line >= 0 &&
    typeof value.character === 'number' &&
    Number.isInteger(value.character) &&
    value.character >= 0
  )
}

/**
 * 是否合法的 InlayHint（位置 + label 形状；kind / padding 等宽松忽略）。
 *
 * @param value - 不可信响应项。
 * @returns 合法时 true。
 */
export function isInlayHint(value: unknown): value is V2InlayHint {
  if (!isRecord(value) || !isPositionLike(value.position)) return false
  if (typeof value.label === 'string') return true
  return (
    Array.isArray(value.label) &&
    value.label.every((part) => isRecord(part) && typeof part.value === 'string')
  )
}

/** tooltip 归一：字符串或 `{ kind, value }`（MarkupContent）取 value。 */
function tooltipTextOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (isRecord(value) && typeof value.value === 'string') return value.value
  return undefined
}

/** kind 归一：只接受 shared 词表里的三个值，其余忽略。 */
function kindOf(value: unknown): 'type' | 'parameter' | 'other' | undefined {
  return value === 'type' || value === 'parameter' || value === 'other' ? value : undefined
}

/**
 * 一条不可信 InlayHint → 归一规格（不含文档偏移）；非法返回 `undefined`。
 *
 * @param value - 不可信响应项。
 * @returns 归一后的 draft。
 */
export function normalizeInlayHint(value: unknown): InlayHintDraft | undefined {
  if (!isInlayHint(value)) return undefined
  let label: string
  if (typeof value.label === 'string') {
    label = value.label
  } else {
    label = value.label.map((part) => part.value).join('')
  }
  const kind = kindOf(value.kind)
  const tooltip = tooltipTextOf(value.tooltip)
  return {
    position: { line: value.position.line, character: value.position.character },
    label,
    ...(kind === undefined ? {} : { kind }),
    ...(tooltip === undefined ? {} : { tooltip }),
    paddingLeft: value.paddingLeft === true,
    paddingRight: value.paddingRight === true,
  }
}

/**
 * 0-based 位置 → 文档偏移；行 / 列越界或非整数返回 `undefined`（整条丢弃）。
 *
 * @param doc - 当前文档。
 * @param position - 0-based line / character。
 * @returns 偏移或 `undefined`。
 */
export function inlayHintOffsetOf(doc: Text, position: V2Position): number | undefined {
  if (!isPositionLike(position)) return undefined
  if (position.line >= doc.lines) return undefined
  const line = doc.line(position.line + 1)
  if (position.character > line.length) return undefined
  return line.from + position.character
}

/**
 * 提示列表 → 已解析偏移的规格列表（越界丢弃；按偏移稳定排序）。
 *
 * @param doc - 当前文档。
 * @param hints - 宿主返回的（可能不可信的）InlayHint[]。
 * @returns 规格列表。
 */
export function inlayHintsToSpecs(
  doc: Text,
  hints: readonly unknown[],
): readonly InlayHintSpec[] {
  if (!Array.isArray(hints)) return []
  const specs: InlayHintSpec[] = []
  for (const raw of hints) {
    const draft = normalizeInlayHint(raw)
    if (draft === undefined) continue
    const offset = inlayHintOffsetOf(doc, draft.position)
    if (offset === undefined) continue
    specs.push({ ...draft, offset })
  }
  specs.sort(
    (left, right) =>
      left.offset - right.offset ||
      left.position.line - right.position.line ||
      left.position.character - right.position.character,
  )
  return specs
}

/**
 * 当前文档全文范围（从 0:0 到末行行尾）；用于 inlayHints 请求的 range。
 *
 * @param doc - 当前文档。
 * @returns LSP 风格范围（0-based）。
 */
export function fullDocumentRangeOf(doc: Text): V2Range {
  const last = doc.line(doc.lines)
  return {
    start: { line: 0, character: 0 },
    end: { line: doc.lines - 1, character: last.length },
  }
}

// ─────────────────────────────── 请求 ───────────────────────────────

/** inlayHints 请求参数。 */
export interface InlayHintsParams {
  readonly root: string
  readonly fileName: string
  readonly languageId: string
  readonly range: V2Range
  readonly uri?: string
  readonly sessionId?: string
  /** 当前编辑器文档（未保存文本）；省略保持旧行为（服务端按 URI 读文件）。 */
  readonly document?: V2FeatureDocument
  readonly timeoutMs?: number
}

/**
 * 请求 `inlayHints` Feature；失败 / 超时 / 无 provider / 形状非法 → `undefined`。
 *
 * @param bridge - v2 Feature 桥。
 * @param params - 请求参数（range 由调用方按当前文档计算）。
 * @returns 过滤后的 InlayHint[] 或 `undefined`。
 */
export async function inlayHintsViaV2(
  bridge: LanguageFeatureBridge | undefined,
  params: InlayHintsParams,
): Promise<V2InlayHint[] | undefined> {
  if (bridge === undefined) return undefined
  if (!isV2Range(params.range)) return undefined
  const uri = resolveRequestUri(params.root, params.uri, params.fileName)
  if (uri === undefined) return undefined
  const document = params.document === undefined ? undefined : { ...params.document, uri }
  const result = await requestLanguageFeature(bridge, {
    root: params.root,
    ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
    feature: 'inlayHints',
    languageId: params.languageId,
    request: { uri, range: params.range },
    ...(document === undefined ? {} : { document }),
    ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
  })
  if (result === undefined || result.ok !== true || !Array.isArray(result.value)) return undefined
  return result.value.filter(isInlayHint)
}

// ─────────────────────────────── 装饰 ───────────────────────────────

/** 行内提示的 widget：只读文本，tooltip 走原生 title。 */
export class InlayHintWidget extends WidgetType {
  /**
   * @param spec - 提示规格。
   */
  constructor(readonly spec: InlayHintDraft) {
    super()
  }

  /**
   * 相等判定（CodeMirror 复用 DOM）：标签 / 种类 / tooltip / padding 相同即相等。
   *
   * @param other - 另一个 widget。
   * @returns 可复用 DOM 时 true。
   */
  override eq(other: InlayHintWidget): boolean {
    return (
      other.spec.label === this.spec.label &&
      other.spec.kind === this.spec.kind &&
      other.spec.tooltip === this.spec.tooltip &&
      other.spec.paddingLeft === this.spec.paddingLeft &&
      other.spec.paddingRight === this.spec.paddingRight
    )
  }

  /**
   * 创建 DOM 节点。
   *
   * @returns span 节点。
   */
  override toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = `dsh-files-v2-inlay-hint${this.spec.kind === undefined ? '' : ` is-${this.spec.kind}`}`
    span.textContent = this.spec.label
    span.dataset.v2InlayHint = this.spec.kind ?? 'other'
    if (this.spec.tooltip !== undefined) span.title = this.spec.tooltip
    if (this.spec.paddingLeft) span.style.marginLeft = '0.15em'
    if (this.spec.paddingRight) span.style.marginRight = '0.25em'
    return span
  }

  /**
   * widget 本身不处理事件（只读装饰，与 WidgetType 默认一致由编辑器忽略）。
   *
   * @returns true。
   */
  override ignoreEvent(): boolean {
    return true
  }
}

/**
 * 提示规格 → CodeMirror 装饰集（按当前文档重新校验位置，越界丢弃）。
 *
 * @param doc - 当前文档。
 * @param specs - 提示规格。
 * @returns DecorationSet。
 */
export function inlayHintDecorations(
  doc: Text,
  specs: readonly InlayHintSpec[],
): DecorationSet {
  const ranges: Range<Decoration>[] = []
  for (const spec of specs) {
    const offset = inlayHintOffsetOf(doc, spec.position)
    if (offset === undefined) continue
    ranges.push(
      Decoration.widget({
        widget: new InlayHintWidget({
          position: spec.position,
          label: spec.label,
          ...(spec.kind === undefined ? {} : { kind: spec.kind }),
          ...(spec.tooltip === undefined ? {} : { tooltip: spec.tooltip }),
          paddingLeft: spec.paddingLeft,
          paddingRight: spec.paddingRight,
        }),
        side: 1,
      }).range(offset),
    )
  }
  return Decoration.set(ranges, true)
}

/** 用新提示替换当前装饰的 StateEffect。 */
export const setInlayHints = StateEffect.define<readonly InlayHintSpec[]>()

/** 保存当前 Inlay Hints 装饰的 StateField（文档变化时先按 change 映射）。 */
export const inlayHintsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, transaction) {
    // 文档变化时旧提示的位置/内容已失效：StateField 直接清空，避免在
    // ViewPlugin.update 里同步 dispatch 触发 CodeMirror 的更新重入错误。
    let next = transaction.docChanged ? Decoration.none : decorations.map(transaction.changes)
    for (const effect of transaction.effects) {
      if (effect.is(setInlayHints)) {
        next = inlayHintDecorations(transaction.state.doc, effect.value)
      }
    }
    return next
  },
  provide: (field) => EditorView.decorations.from(field),
})

/** 平台令牌主题：行内提示用低对比度标签色，参数提示略亮。 */
const INLAY_HINT_THEME = EditorView.theme({
  '.dsh-files-v2-inlay-hint': {
    color: 'var(--dsw-alias-label-tertiary)',
    fontSize: '0.92em',
    fontStyle: 'normal',
    whiteSpace: 'pre',
  },
  '.dsh-files-v2-inlay-hint.is-parameter': {
    color: 'var(--dsw-alias-label-secondary)',
  },
})

// ─────────────────────────────── 控制器 / 扩展 ───────────────────────────────

/** 控制器需要的最小视图面（测试可用假 view；真实 EditorView 结构兼容）。 */
export interface InlayHintsViewLike {
  readonly state: { readonly doc: Text }
  dispatch(spec: { readonly effects: StateEffect<unknown> }): void
  readonly dom?: { readonly isConnected?: boolean }
}

/** 控制器选项。 */
export interface InlayHintsControllerOptions {
  readonly view: InlayHintsViewLike
  /** 解析请求上下文；无桥 / 无语言 / 根未知返回 undefined（安静清空）。 */
  readonly getContext: () =>
    | Promise<V2EditorRequestContext | undefined>
    | V2EditorRequestContext
    | undefined
  /** 开关；省略 = localStorage 键（默认开）。 */
  readonly isEnabled?: () => boolean
  /** 文档变更后的 debounce；省略 = {@link INLAY_HINTS_DEBOUNCE_MS}。 */
  readonly debounceMs?: number
  /** 单次请求超时；省略 = {@link INLAY_HINTS_TIMEOUT_MS}。 */
  readonly timeoutMs?: number
}

/** Inlay Hints 控制器（可独立于 CodeMirror ViewPlugin 测试）。 */
export interface V2InlayHintsController {
  /** 立即刷新（取消挂起定时器并使旧请求作废）。 */
  refresh(): void
  /** 文档变更：清掉旧提示并在 debounce 后请求（不能在 ViewPlugin.update 内调用）。 */
  notifyDocChanged(): void
  /**
   * ViewPlugin.update 内的文档变更入口：旧装饰由 StateField 在 docChanged 时
   * 直接清空（不再 dispatch），这里只作废旧请求并重新 debounce。
   */
  scheduleAfterDocChange(): void
  /** 文件 / 语言 / 桥切换：清空并立即请求新上下文。 */
  reconfigure(): void
  /** 清空提示并取消挂起 / 在途请求。 */
  clear(): void
  /** 卸载：取消一切，不再 dispatch。 */
  dispose(): void
}

/**
 * 创建 Inlay Hints 控制器。
 *
 * 每个请求带单调令牌：文档再次变更 / 重新配置 / 卸载后，旧请求的迟到结果被丢弃。
 *
 * @param options - 见 {@link InlayHintsControllerOptions}。
 * @returns 控制器。
 */
export function createInlayHintsController(
  options: InlayHintsControllerOptions,
): V2InlayHintsController {
  const { view } = options
  const enabled = options.isEnabled ?? (() => readInlayHintsEnabled())
  const debounceMs = options.debounceMs ?? INLAY_HINTS_DEBOUNCE_MS
  const timeoutMs = options.timeoutMs ?? INLAY_HINTS_TIMEOUT_MS
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let token = 0
  /** 当前是否可能有已应用的装饰（避免重复 dispatch 空集）。 */
  let applied = false

  const viewAlive = (): boolean => {
    const dom = (view as { readonly dom?: { readonly isConnected?: boolean } }).dom
    return dom === undefined || dom.isConnected !== false
  }

  const cancelTimer = (): void => {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
  }

  const clearDecorations = (): void => {
    if (!applied) return
    applied = false
    if (!viewAlive()) return
    try {
      view.dispatch({ effects: setInlayHints.of([]) })
    } catch {
      // 视图正在销毁：忽略。
    }
  }

  const run = async (current: number): Promise<void> => {
    if (disposed || current !== token || !enabled()) return
    let context: V2EditorRequestContext | undefined
    try {
      context = await options.getContext()
    } catch {
      context = undefined
    }
    if (disposed || current !== token || !enabled()) return
    if (context === undefined) {
      clearDecorations()
      return
    }
    const doc = view.state.doc
    const range = fullDocumentRangeOf(doc)
    const uri = resolveRequestUri(context.root, context.uri, context.fileName)
    const document = uri === undefined ? undefined : { uri, text: doc.toString() }
    let raw: V2InlayHint[] | undefined
    try {
      raw = await inlayHintsViaV2(context.bridge, {
        root: context.root,
        fileName: context.fileName,
        languageId: context.languageId,
        range,
        ...(document === undefined ? {} : { document }),
        ...(context.uri === undefined ? {} : { uri: context.uri }),
        sessionId: context.sessionId,
        timeoutMs,
      })
    } catch {
      raw = undefined
    }
    if (disposed || current !== token || !enabled() || !viewAlive()) return
    if (raw === undefined) {
      clearDecorations()
      return
    }
    const specs = inlayHintsToSpecs(view.state.doc, raw)
    try {
      view.dispatch({ effects: setInlayHints.of(specs) })
      applied = specs.length > 0
    } catch {
      applied = false
    }
  }

  const startImmediate = (): void => {
    cancelTimer()
    token += 1
    const current = token
    if (disposed) return
    if (!enabled()) {
      clearDecorations()
      return
    }
    void run(current)
  }

  const schedule = (delay: number): void => {
    cancelTimer()
    token += 1
    const current = token
    if (disposed) return
    if (!enabled()) {
      clearDecorations()
      return
    }
    timer = setTimeout(() => {
      timer = undefined
      void run(current)
    }, delay)
  }

  return {
    refresh() {
      startImmediate()
    },
    notifyDocChanged() {
      clearDecorations()
      schedule(debounceMs)
    },
    scheduleAfterDocChange() {
      schedule(debounceMs)
    },
    reconfigure() {
      clearDecorations()
      startImmediate()
    },
    clear() {
      cancelTimer()
      token += 1
      clearDecorations()
    },
    dispose() {
      if (disposed) return
      disposed = true
      cancelTimer()
      token += 1
    },
  }
}

/** `inlayHintsExtension` 的选项。 */
export interface InlayHintsExtensionOptions {
  /** 解析请求上下文；无桥 / 无语言 / 根未知返回 undefined。 */
  readonly getContext: () =>
    | Promise<V2EditorRequestContext | undefined>
    | V2EditorRequestContext
    | undefined
  readonly isEnabled?: () => boolean
  readonly debounceMs?: number
  readonly timeoutMs?: number
}

/**
 * Inlay Hints 的 CodeMirror 扩展：StateField（装饰）+ ViewPlugin（生命周期 /
 * 文档变更 debounce）+ 平台令牌主题。
 *
 * 只在调用方确认「文件有 v2 languageId + 有会话 / 路径」时安装；没有桥时
 * 请求上下文为 undefined，控制器安静清空，不产生网络请求。
 *
 * @param options - 见 {@link InlayHintsExtensionOptions}。
 * @returns CodeMirror 扩展。
 */
export function inlayHintsExtension(options: InlayHintsExtensionOptions): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      readonly controller: V2InlayHintsController

      /**
       * @param view - 编辑器视图。
       */
      constructor(view: EditorView) {
        this.controller = createInlayHintsController({
          view: view as unknown as InlayHintsViewLike,
          getContext: options.getContext,
          ...(options.isEnabled === undefined ? {} : { isEnabled: options.isEnabled }),
          ...(options.debounceMs === undefined ? {} : { debounceMs: options.debounceMs }),
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        })
        this.controller.reconfigure()
      }

      /**
       * 文档变更：debounce 后重新请求；其他更新忽略。
       *
       * @param update - 视图更新。
       */
      update(update: ViewUpdate): void {
        // 不在 update 内 dispatch：旧装饰由 StateField 对 docChanged 清空，
        // 控制器只作废旧请求并重新 debounce（语义色/签名提示模块同口径）。
        if (update.docChanged) this.controller.scheduleAfterDocChange()
      }

      /** 卸载：取消定时器与在途请求。 */
      destroy(): void {
        this.controller.dispose()
      }
    },
  )
  return [inlayHintsField, plugin, INLAY_HINT_THEME]
}
