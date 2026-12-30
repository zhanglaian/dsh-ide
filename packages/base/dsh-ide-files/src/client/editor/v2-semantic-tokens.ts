/**
 * Language Platform v2 —— Semantic Tokens 的 CodeMirror 消费层（ADR-0037）。
 *
 * 通用实现，不按语言分支：
 * - 文档有 v2 languageId 时，在打开 / 变更 debounce（250ms）后请求 `semanticTokens`
 *   Feature（request = `{ uri }`）；
 * - 响应里的 `data` 按 LSP 相对编码（deltaLine/deltaStart/length/tokenType/
 *   tokenModifiers）解码为 0-based line / UTF-16 character 的 token；
 * - `legend` 把 tokenType 索引映射到稳定的 CSS class（`dsh-files-sem-tok-<type>`，
 *   未知类型退化为 `dsh-files-sem-tok-unknown`；modifier 位集映射为 `is-<name>`），
 *   再由 `semanticTokensToSpecs` 解析成文档偏移，生成 `Decoration.mark` **覆盖层**；
 * - 覆盖层与语法高亮**叠加**：只用 mark decoration 加 class，不删除 / 替换语法
 *   高亮，也不修改文档；颜色由 `styles.ts` 的令牌规则决定；
 * - 请求失败 / 超时 / 无 provider / 无 legend / legend 为空：安静清空旧装饰，不抛、
 *   不阻塞编辑；
 * - 切文件 / 关闭编辑器：Compartment 重配销毁 ViewPlugin，定时器与在途请求作废；
 *   每个请求带单调令牌，迟到的旧响应不会写回新文档。
 *
 * ## 开关
 *
 * 默认**开启**；用户可在本地存储键 `dsh-devtools:files:semantic-tokens:v1` 写 `'0'`
 * 关闭（{@link writeSemanticTokensEnabled}），或由调用方通过 `isEnabled` 参数覆盖。
 *
 * ## 坐标与越界
 *
 * LSP 的 `line` 是 0-based，`character` / `length` 是 UTF-16 code unit 偏移（与
 * CodeMirror 的 `Text` 索引一致，emoji 算 2 个单元）。多行 token 由 delta 累积得出
 * 行号；起始列或结束列越出该行、行号超出文档、长度 <= 0、非法数字的 token 整条丢弃。
 */
import {
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
  type Text,
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view'
import { defaultPreferenceStorage, type PreferenceStorage } from '../prefs.js'
import type { V2EditorRequestContext } from './v2-context.js'
import {
  requestLanguageFeature,
  resolveRequestUri,
  type LanguageFeatureBridge,
  type V2FeatureDocument,
} from './v2-features.js'

// ─────────────────────────────── 偏好 ───────────────────────────────

/** Semantic Tokens 的本地开关键；`'0'` 关闭，其余（含未设置）按默认开启。 */
export const SEMANTIC_TOKENS_KEY = 'dsh-devtools:files:semantic-tokens:v1'

/** 文档变更后重新请求的 debounce（毫秒）。 */
export const SEMANTIC_TOKENS_DEBOUNCE_MS = 250

/** 单次 semanticTokens 请求超时（毫秒）。 */
export const SEMANTIC_TOKENS_TIMEOUT_MS = 5000

/** 单次响应最多解码的 token 数（防御异常服务端返回超大数组）。 */
export const MAX_SEMANTIC_TOKENS = 100_000

/**
 * 读 Semantic Tokens 开关：默认开启，只有显式 `'0'` 才关闭。
 *
 * @param storage - 测试可注入；省略 = localStorage。
 * @returns 是否开启。
 */
export function readSemanticTokensEnabled(
  storage: PreferenceStorage | null | undefined = undefined,
): boolean {
  const store = storage === undefined ? defaultPreferenceStorage() : storage ?? undefined
  if (store === undefined) return true
  try {
    return store.getItem(SEMANTIC_TOKENS_KEY) !== '0'
  } catch {
    return true
  }
}

/**
 * 写 Semantic Tokens 开关（设置页 / 测试用）。
 *
 * @param enabled - 是否开启。
 * @param storage - 测试可注入；省略 = localStorage。
 */
export function writeSemanticTokensEnabled(
  enabled: boolean,
  storage: PreferenceStorage | null | undefined = undefined,
): void {
  const store = storage === undefined ? defaultPreferenceStorage() : storage ?? undefined
  if (store === undefined) return
  try {
    store.setItem(SEMANTIC_TOKENS_KEY, enabled ? '1' : '0')
  } catch {
    // 存不下时仅本次会话不生效。
  }
}

// ─────────────────────────────── DTO / 归一 ───────────────────────────────

/** 与 shared `SemanticTokensLegend` 同形的结构类型（ADR-0037）。 */
export interface V2SemanticTokensLegend {
  readonly tokenTypes: readonly string[]
  readonly tokenModifiers: readonly string[]
}

/** 与 shared `SemanticTokens` 同形的结构类型（legend 可选）。 */
export interface V2SemanticTokens {
  readonly resultId?: string
  readonly data: readonly number[]
  readonly legend?: V2SemanticTokensLegend
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/** 判断不可信值是否是合法 legend（两个字段都是字符串数组）。 */
export function isSemanticTokensLegend(value: unknown): value is V2SemanticTokensLegend {
  return isRecord(value) && isStringArray(value.tokenTypes) && isStringArray(value.tokenModifiers)
}

/**
 * 归一宿主返回的 `semanticTokens` 值；data 非有限数字数组 → `undefined`。
 *
 * legend 形状不合法时按缺失处理（保留 data，但不做高亮）；合法 legend 复制一份，
 * 不与响应对象共享数组。
 *
 * @param value - 不可信响应值。
 * @returns 归一后的 SemanticTokens 或 `undefined`。
 */
export function normalizeSemanticTokensResponse(value: unknown): V2SemanticTokens | undefined {
  if (!isRecord(value) || !Array.isArray(value.data)) return undefined
  const data: number[] = []
  for (const item of value.data) {
    if (typeof item !== 'number' || !Number.isFinite(item)) return undefined
    data.push(item)
  }
  const legend = isSemanticTokensLegend(value.legend)
    ? { tokenTypes: [...value.legend.tokenTypes], tokenModifiers: [...value.legend.tokenModifiers] }
    : undefined
  return {
    data,
    ...(typeof value.resultId === 'string' ? { resultId: value.resultId } : {}),
    ...(legend === undefined ? {} : { legend }),
  }
}

/**
 * legend 是否可用于高亮：必须存在且 `tokenTypes` 非空。
 *
 * @param legend - 归一 legend。
 * @returns 可用时 true。
 */
export function hasUsableSemanticLegend(
  legend: V2SemanticTokensLegend | undefined,
): legend is V2SemanticTokensLegend {
  return legend !== undefined && legend.tokenTypes.length > 0
}

// ─────────────────────────────── 类型 / 修饰符 → class ───────────────────────────────

/** 稳定 class 前缀：`dsh-files-sem-tok-`。 */
export const SEMANTIC_TOKEN_CLASS_PREFIX = 'dsh-files-sem-tok-'

/** 基础 class：所有语义 token mark 都带。 */
export const SEMANTIC_TOKEN_BASE_CLASS = 'dsh-files-sem-tok'

/** 未知 / 未在 legend 中解析到的 tokenType 的退化 class。 */
export const SEMANTIC_TOKEN_UNKNOWN_CLASS = 'dsh-files-sem-tok-unknown'

/**
 * 有专属颜色规则的语义 token 类型（与 `styles.ts` 的规则一一对应）。
 *
 * 标准 LSP 23 种类型之外补了 `boolean` / `null`（部分服务端会这样命名）。
 */
export const SEMANTIC_TOKEN_TYPES: readonly string[] = Object.freeze([
  'namespace',
  'type',
  'class',
  'enum',
  'interface',
  'struct',
  'typeParameter',
  'parameter',
  'variable',
  'property',
  'enumMember',
  'event',
  'function',
  'method',
  'macro',
  'keyword',
  'modifier',
  'comment',
  'string',
  'number',
  'regexp',
  'operator',
  'decorator',
  'boolean',
  'null',
])

const SEMANTIC_TOKEN_TYPE_SET: ReadonlySet<string> = new Set(SEMANTIC_TOKEN_TYPES)

/**
 * legend 里的类型名 → 稳定的 CSS class；未知 / 缺失类型退化到 unknown class。
 *
 * @param typeName - legend.tokenTypes[tokenType]（不可信字符串）。
 * @returns class 名。
 */
export function semanticTokenTypeClass(typeName: string | undefined): string {
  return typeName !== undefined && SEMANTIC_TOKEN_TYPE_SET.has(typeName)
    ? `${SEMANTIC_TOKEN_CLASS_PREFIX}${typeName}`
    : SEMANTIC_TOKEN_UNKNOWN_CLASS
}

/** 修饰符名 → 安全的 `is-<name>` class；不合法的名字丢弃。 */
function modifierClassOf(name: string): string | undefined {
  return /^[A-Za-z][A-Za-z0-9_-]*$/u.test(name) ? `is-${name}` : undefined
}

/**
 * 一个语义 token 的完整 class 串：基础 class + 类型 class + 合法修饰符 class。
 *
 * @param typeName - 类型名（未知时 undefined）。
 * @param modifiers - 位集命中的修饰符名。
 * @returns 空格分隔的 class 串。
 */
export function semanticTokenClassName(
  typeName: string | undefined,
  modifiers: readonly string[] = [],
): string {
  const classes = [SEMANTIC_TOKEN_BASE_CLASS, semanticTokenTypeClass(typeName)]
  for (const modifier of modifiers) {
    const modifierClass = modifierClassOf(modifier)
    if (modifierClass !== undefined) classes.push(modifierClass)
  }
  return classes.join(' ')
}

// ─────────────────────────────── 解码 ───────────────────────────────

/** 尚未解析到文档偏移的语义 token（0-based line / UTF-16 character / length）。 */
export interface DecodedSemanticToken {
  readonly line: number
  readonly character: number
  readonly length: number
  readonly tokenType: number
  readonly tokenModifiers: number
  /** `legend.tokenTypes[tokenType]`；未传 legend 或索引越界时 undefined。 */
  readonly typeName: string | undefined
  /** 位集命中且落在 `legend.tokenModifiers` 内的修饰符名。 */
  readonly modifierNames: readonly string[]
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
}

/** 读取非负整数 number 的第 bit 位（用除法避免 32 位位运算溢出）。 */
function hasBit(value: number, bit: number): boolean {
  return Math.floor(value / 2 ** bit) % 2 === 1
}

/**
 * 解码 LSP 相对编码的 `SemanticTokens.data`。
 *
 * - 每个五元组：deltaLine / deltaStart / length / tokenType / tokenModifiers；
 * - deltaLine 累加到行号，deltaStart 在同一行累加到列，跨行时列重置为 deltaStart；
 * - delta 字段非法（非整数 / 负数 / 非有限）→ 后续位置不可信，停止解码；
 * - length <= 0 或 tokenType / tokenModifiers 非法的 token 丢弃，但 delta 仍已累积，
 *   不拖偏后续 token；
 * - 不足 5 个的尾部数字与超大数组（超过 {@link MAX_SEMANTIC_TOKENS}）忽略。
 *
 * @param data - LSP data（不可信）。
 * @param legend - 可选 legend（只用于解析 typeName / modifierNames，不影响位置）。
 * @returns 解码后的 token 列表（按 LSP 顺序）。
 */
export function decodeSemanticTokens(
  data: unknown,
  legend?: V2SemanticTokensLegend,
): DecodedSemanticToken[] {
  if (!Array.isArray(data)) return []
  const out: DecodedSemanticToken[] = []
  let line = 0
  let character = 0
  for (let index = 0; index + 4 < data.length && out.length < MAX_SEMANTIC_TOKENS; index += 5) {
    const deltaLine = data[index]
    const deltaStart = data[index + 1]
    const length = data[index + 2]
    const tokenType = data[index + 3]
    const tokenModifiers = data[index + 4]
    if (!isNonNegativeInteger(deltaLine) || !isNonNegativeInteger(deltaStart)) break
    const nextLine = line + deltaLine
    const nextCharacter = deltaLine === 0 ? character + deltaStart : deltaStart
    if (!Number.isSafeInteger(nextLine) || !Number.isSafeInteger(nextCharacter)) break
    line = nextLine
    character = nextCharacter
    if (!isNonNegativeInteger(length) || length === 0) continue
    if (!isNonNegativeInteger(tokenType) || !isNonNegativeInteger(tokenModifiers)) continue
    const typeName = legend?.tokenTypes[tokenType]
    const modifierNames: string[] = []
    if (legend !== undefined) {
      for (let bit = 0; bit < legend.tokenModifiers.length; bit += 1) {
        if (!hasBit(tokenModifiers, bit)) continue
        const name = legend.tokenModifiers[bit]
        if (name !== undefined) modifierNames.push(name)
      }
    }
    out.push({ line, character, length, tokenType, tokenModifiers, typeName, modifierNames })
  }
  return out
}

// ─────────────────────────────── 文档偏移 / 装饰规格 ───────────────────────────────

/** 已解析到文档偏移的语义 token 规格（装饰与测试的稳定形状）。 */
export interface SemanticTokenSpec extends DecodedSemanticToken {
  /** 0-based 文档偏移（UTF-16 码元）。 */
  readonly from: number
  /** 半开区间结束偏移。 */
  readonly to: number
  /** 覆盖层 mark 的 class 串。 */
  readonly className: string
}

/**
 * 把 LSP data 解析成文档偏移规格；没有可用 legend、行 / 列越界、长度非法的 token 丢弃。
 *
 * 列偏移按该行文本（UTF-16 code unit）解释：起始列或 `character + length` 超出该行
 * 长度即整条丢弃，不做截断或换行拼接。
 *
 * @param doc - 当前文档。
 * @param data - LSP data（不可信）。
 * @param legend - 来自响应的 legend；缺失 / tokenTypes 为空时返回空数组。
 * @returns 按 from 升序的规格列表。
 */
export function semanticTokensToSpecs(
  doc: Text,
  data: unknown,
  legend: V2SemanticTokensLegend | undefined,
): readonly SemanticTokenSpec[] {
  if (!hasUsableSemanticLegend(legend)) return []
  const specs: SemanticTokenSpec[] = []
  for (const token of decodeSemanticTokens(data, legend)) {
    if (token.line >= doc.lines) continue
    const lineInfo = doc.line(token.line + 1)
    if (token.character > lineInfo.length) continue
    const endCharacter = token.character + token.length
    if (endCharacter > lineInfo.length) continue
    const from = lineInfo.from + token.character
    const to = lineInfo.from + endCharacter
    if (from >= to) continue
    specs.push({
      ...token,
      from,
      to,
      className: semanticTokenClassName(token.typeName, token.modifierNames),
    })
  }
  specs.sort((left, right) => left.from - right.from || left.to - right.to)
  return specs
}

/**
 * 规格 → CodeMirror mark 装饰集。
 *
 * - 用 `RangeSetBuilder` 按 from / to 排序；非整数 / 负偏移 / 越界 / 空区间丢弃；
 * - 与上一个已接受区间重叠的规格丢弃（重叠 token 不叠加 class，后一次覆盖前一次
 *   在语义上更安全）；
 * - 只生成 `Decoration.mark`，不改文档、不替换语法高亮。
 *
 * @param doc - 当前文档（用于再次校验越界）。
 * @param specs - 规格列表。
 * @returns DecorationSet。
 */
export function semanticTokenDecorations(
  doc: Text,
  specs: readonly SemanticTokenSpec[],
): DecorationSet {
  if (!Array.isArray(specs) || specs.length === 0) return Decoration.none
  const ordered = [...specs].sort(
    (left, right) =>
      left.from - right.from ||
      left.to - right.to ||
      (left.className < right.className ? -1 : left.className > right.className ? 1 : 0),
  )
  const builder = new RangeSetBuilder<Decoration>()
  let lastTo = 0
  for (const spec of ordered) {
    if (!Number.isInteger(spec.from) || !Number.isInteger(spec.to)) continue
    if (spec.from < 0 || spec.to > doc.length || spec.from >= spec.to) continue
    if (spec.from < lastTo) continue
    builder.add(spec.from, spec.to, Decoration.mark({ class: spec.className }))
    lastTo = spec.to
  }
  return builder.finish()
}

// ─────────────────────────────── 请求 ───────────────────────────────

/** semanticTokens 请求参数。 */
export interface SemanticTokensParams {
  readonly root: string
  readonly fileName: string
  readonly languageId: string
  readonly uri?: string
  readonly sessionId?: string
  /** 当前编辑器文档（未保存文本）；省略保持旧行为（服务端按 URI 读文件）。 */
  readonly document?: V2FeatureDocument
  readonly timeoutMs?: number
}

/**
 * 请求 `semanticTokens` Feature；失败 / 超时 / 无 provider / 形状非法 → `undefined`。
 *
 * @param bridge - v2 Feature 桥。
 * @param params - 请求参数。
 * @returns 归一后的 SemanticTokens（legend 可能缺失）或 `undefined`。
 */
export async function semanticTokensViaV2(
  bridge: LanguageFeatureBridge | undefined,
  params: SemanticTokensParams,
): Promise<V2SemanticTokens | undefined> {
  if (bridge === undefined) return undefined
  const uri = resolveRequestUri(params.root, params.uri, params.fileName)
  if (uri === undefined) return undefined
  const document = params.document === undefined ? undefined : { ...params.document, uri }
  const result = await requestLanguageFeature(bridge, {
    root: params.root,
    ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
    feature: 'semanticTokens',
    languageId: params.languageId,
    request: { uri },
    ...(document === undefined ? {} : { document }),
    ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
  })
  if (result === undefined || result.ok !== true) return undefined
  return normalizeSemanticTokensResponse(result.value)
}

// ─────────────────────────────── 装饰 / StateField ───────────────────────────────

/** 用新规格替换当前语义覆盖层的 StateEffect（空数组 = 清空）。 */
export const setSemanticTokens = StateEffect.define<readonly SemanticTokenSpec[]>()

/**
 * 保存当前语义覆盖层装饰的 StateField。
 *
 * 文档一变就先丢弃旧覆盖层（位置已不可信，稍后由控制器按新文档重算）；这样
 * `ViewPlugin.update` 内不需要同步 dispatch（CodeMirror 不允许在更新中重入 dispatch）。
 */
export const semanticTokensField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, transaction) {
    let next = transaction.docChanged ? Decoration.none : decorations
    for (const effect of transaction.effects) {
      if (effect.is(setSemanticTokens)) {
        next = semanticTokenDecorations(transaction.state.doc, effect.value)
      }
    }
    return next
  },
  provide: (field) => EditorView.decorations.from(field),
})

// ─────────────────────────────── 控制器 / 扩展 ───────────────────────────────

/** 控制器需要的最小视图面（测试可用假 view；真实 EditorView 结构兼容）。 */
export interface SemanticTokensViewLike {
  readonly state: { readonly doc: Text }
  dispatch(spec: { readonly effects: StateEffect<unknown> }): void
  readonly dom?: { readonly isConnected?: boolean }
}

/** 控制器选项。 */
export interface SemanticTokensControllerOptions {
  readonly view: SemanticTokensViewLike
  /** 解析请求上下文；无桥 / 无语言 / 根未知返回 undefined（安静清空）。 */
  readonly getContext: () =>
    | Promise<V2EditorRequestContext | undefined>
    | V2EditorRequestContext
    | undefined
  /** 开关；省略 = localStorage 键（默认开）。 */
  readonly isEnabled?: () => boolean
  /** 文档变更后的 debounce；省略 = {@link SEMANTIC_TOKENS_DEBOUNCE_MS}。 */
  readonly debounceMs?: number
  /** 单次请求超时；省略 = {@link SEMANTIC_TOKENS_TIMEOUT_MS}。 */
  readonly timeoutMs?: number
}

/** Semantic Tokens 控制器（可独立于 CodeMirror ViewPlugin 测试）。 */
export interface V2SemanticTokensController {
  /** 立即刷新（取消挂起定时器并使旧请求作废）。 */
  refresh(): void
  /** 文档变更：清掉旧覆盖层并在 debounce 后请求。 */
  notifyDocChanged(): void
  /** 文件 / 语言 / 桥切换：清空并立即请求新上下文。 */
  reconfigure(): void
  /** 清空覆盖层并取消挂起 / 在途请求。 */
  clear(): void
  /** 卸载：取消一切，不再 dispatch。 */
  dispose(): void
}

/**
 * 创建 Semantic Tokens 控制器。
 *
 * 每个请求带单调令牌：文档再次变更 / 重新配置 / 卸载后，旧请求的迟到结果被丢弃。
 *
 * @param options - 见 {@link SemanticTokensControllerOptions}。
 * @returns 控制器。
 */
export function createSemanticTokensController(
  options: SemanticTokensControllerOptions,
): V2SemanticTokensController {
  const { view } = options
  const enabled = options.isEnabled ?? (() => readSemanticTokensEnabled())
  const debounceMs = options.debounceMs ?? SEMANTIC_TOKENS_DEBOUNCE_MS
  const timeoutMs = options.timeoutMs ?? SEMANTIC_TOKENS_TIMEOUT_MS
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let token = 0
  /** 当前是否可能有已应用的覆盖层（避免重复 dispatch 空集）。 */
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
      view.dispatch({ effects: setSemanticTokens.of([]) })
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
    const uri = resolveRequestUri(context.root, context.uri, context.fileName)
    const document = uri === undefined ? undefined : { uri, text: view.state.doc.toString() }
    let raw: V2SemanticTokens | undefined
    try {
      raw = await semanticTokensViaV2(context.bridge, {
        root: context.root,
        fileName: context.fileName,
        languageId: context.languageId,
        ...(document === undefined ? {} : { document }),
        ...(context.uri === undefined ? {} : { uri: context.uri }),
        sessionId: context.sessionId,
        timeoutMs,
      })
    } catch {
      raw = undefined
    }
    if (disposed || current !== token || !enabled() || !viewAlive()) return
    if (raw === undefined || !hasUsableSemanticLegend(raw.legend)) {
      clearDecorations()
      return
    }
    const specs = semanticTokensToSpecs(view.state.doc, raw.data, raw.legend)
    try {
      view.dispatch({ effects: setSemanticTokens.of(specs) })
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
      // StateField 已在 docChanged 事务里丢弃旧覆盖层；这里只同步标记并重排请求，
      // 不在 ViewPlugin.update 中同步 dispatch（CodeMirror 禁止更新期间重入）。
      applied = false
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

/** `semanticTokensExtension` 的选项。 */
export interface SemanticTokensExtensionOptions {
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
 * Semantic Tokens 的 CodeMirror 扩展：StateField（覆盖层装饰）+ ViewPlugin（生命周期 /
 * 文档变更 debounce）。主题 / 颜色规则在 `styles.ts` 中按 class 定义。
 *
 * 只在调用方确认「文件有 v2 languageId + 有会话 / 路径」时安装；没有桥时请求上下文
 * 为 undefined，控制器安静清空，不产生网络请求。
 *
 * @param options - 见 {@link SemanticTokensExtensionOptions}。
 * @returns CodeMirror 扩展。
 */
export function semanticTokensExtension(options: SemanticTokensExtensionOptions): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      readonly controller: V2SemanticTokensController

      /**
       * @param view - 编辑器视图。
       */
      constructor(view: EditorView) {
        this.controller = createSemanticTokensController({
          view: view as unknown as SemanticTokensViewLike,
          getContext: options.getContext,
          ...(options.isEnabled === undefined ? {} : { isEnabled: options.isEnabled }),
          ...(options.debounceMs === undefined ? {} : { debounceMs: options.debounceMs }),
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        })
        this.controller.reconfigure()
      }

      /**
       * 文档变更：清旧覆盖层并 debounce 后重请求；其他更新忽略。
       *
       * @param update - 视图更新。
       */
      update(update: ViewUpdate): void {
        if (update.docChanged) this.controller.notifyDocChanged()
      }

      /** 卸载：取消定时器与在途请求。 */
      destroy(): void {
        this.controller.dispose()
      }
    },
  )
  return [semanticTokensField, plugin]
}
