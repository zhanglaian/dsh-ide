/**
 * Language Platform v2 —— Signature Help（签名提示）的通用编辑器消费层（ADR-0037）。
 *
 * 通用实现，不按语言分支：
 * - 在编辑器里输入 `(` 或 `,`（且不在字符串 / 注释里、最近的未闭合括号是 `(`）时，
 *   请求 `signatureHelp` Feature，request = `{ uri, position, context }`；
 * - 响应 `SignatureHelp | null` 归一成纯模型（{@link signatureHelpModelOf}）：
 *   `activeSignature` / `activeParameter` 越界或缺失回退 0；参数 `label` 支持字符串
 *   或在签名 label 里的 `[start, end]` 偏移切片；字符串 label 在签名里按顺序定位；
 * - 用 CodeMirror `showTooltip` 在光标处展示签名 label 与参数列表，active 参数用
 *   `is-active` class 高亮（颜色 / 样式在 `styles.ts`，只用平台令牌）；
 * - 继续输入 `)` 等非触发字符、移动光标、Esc、失焦、切换文件 / 文档变更都会隐藏；
 *   请求失败 / 超时 / 无 provider / null：安静隐藏，不抛、不阻塞编辑；
 * - 每个请求带单调令牌，旧响应不会覆盖新状态；切文件 / 卸载时作废在途请求。
 *
 * ## 开关
 *
 * 签名提示没有独立持久化开关；调用方可传 `isEnabled` 覆盖（默认开启）。
 */
import {
  StateEffect,
  StateField,
  type Extension,
  type Text,
} from '@codemirror/state'
import {
  keymap,
  showTooltip,
  ViewPlugin,
  type EditorView,
  type Tooltip,
  type TooltipView,
  type ViewUpdate,
} from '@codemirror/view'
import type { V2EditorRequestContext } from './v2-context.js'
import {
  isV2Position,
  requestLanguageFeature,
  resolveRequestUri,
  type LanguageFeatureBridge,
  type V2FeatureDocument,
  type V2Position,
} from './v2-features.js'

/** 单次 signatureHelp 请求超时（毫秒）。 */
export const SIGNATURE_HELP_TIMEOUT_MS = 5000

// ─────────────────────────────── DTO（结构同 shared） ───────────────────────────────

/** 与 shared `ParameterInformation` 同形。 */
export interface V2SignatureParameterInformation {
  readonly label: string | readonly [number, number]
  readonly documentation?: string
}

/** 与 shared `SignatureInformation` 同形。 */
export interface V2SignatureInformation {
  readonly label: string
  readonly documentation?: string
  readonly parameters?: readonly V2SignatureParameterInformation[]
}

/** 与 shared `SignatureHelp` 同形。 */
export interface V2SignatureHelp {
  readonly signatures: readonly V2SignatureInformation[]
  readonly activeSignature?: number
  readonly activeParameter?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function documentationTextOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (isRecord(value) && typeof value.value === 'string') return value.value
  return undefined
}

function normalizeParameter(value: unknown): V2SignatureParameterInformation | undefined {
  if (!isRecord(value)) return undefined
  const documentation = documentationTextOf(value.documentation)
  const extra = documentation === undefined ? {} : { documentation }
  if (typeof value.label === 'string') return { label: value.label, ...extra }
  if (
    Array.isArray(value.label) &&
    value.label.length === 2 &&
    typeof value.label[0] === 'number' &&
    typeof value.label[1] === 'number' &&
    Number.isFinite(value.label[0]) &&
    Number.isFinite(value.label[1])
  ) {
    return { label: [value.label[0], value.label[1]] as const, ...extra }
  }
  return undefined
}

/**
 * 归一不可信 `SignatureHelp | null` 响应；没有合法签名时 `undefined`（安静隐藏）。
 *
 * 参数 label 形状非法的参数丢弃；签名 label 缺失的签名丢弃；文档字段保留字符串值。
 *
 * @param value - 不可信响应值。
 * @returns 归一后的 SignatureHelp 或 `undefined`。
 */
export function normalizeSignatureHelp(value: unknown): V2SignatureHelp | undefined {
  if (!isRecord(value) || !Array.isArray(value.signatures)) return undefined
  const signatures: V2SignatureInformation[] = []
  for (const raw of value.signatures) {
    if (!isRecord(raw) || typeof raw.label !== 'string') continue
    const parameters: V2SignatureParameterInformation[] = []
    if (Array.isArray(raw.parameters)) {
      for (const rawParam of raw.parameters) {
        const parameter = normalizeParameter(rawParam)
        if (parameter !== undefined) parameters.push(parameter)
      }
    }
    const documentation = documentationTextOf(raw.documentation)
    signatures.push({
      label: raw.label,
      ...(documentation === undefined ? {} : { documentation }),
      parameters,
    })
  }
  if (signatures.length === 0) return undefined
  const activeSignature =
    typeof value.activeSignature === 'number' && Number.isFinite(value.activeSignature)
      ? Math.trunc(value.activeSignature)
      : undefined
  const activeParameter =
    typeof value.activeParameter === 'number' && Number.isFinite(value.activeParameter)
      ? Math.trunc(value.activeParameter)
      : undefined
  return {
    signatures,
    ...(activeSignature === undefined ? {} : { activeSignature }),
    ...(activeParameter === undefined ? {} : { activeParameter }),
  }
}

// ─────────────────────────────── 触发判定 ───────────────────────────────

/** 精确的触发字符。 */
export type SignatureTriggerCharacter = '(' | ','

interface PrefixLexState {
  /** 光标处是否位于字符串 / 注释里（含未闭合字符串 / 块注释 / 行注释）。 */
  readonly inLiteral: boolean
  /** 尚未闭合的括号栈（只含字符串 / 注释外的括号）。 */
  readonly brackets: readonly ('(' | '[' | '{')[]
}

/**
 * 简单通用词法扫描：识别单 / 双 / 反引号字符串、三引号字符串、`//` `#` 行注释、
 * `/* … *\/` 块注释，并维护括号栈。不是各语言完整词法器，只用于避免在明显
 * 的字符串 / 注释和数组 / 对象字面量里触发签名提示。
 */
function scanPrefix(text: string): PrefixLexState {
  const brackets: ('(' | '[' | '{')[] = []
  /** `quote` 为单字符引号或三字符引号；undefined 表示不在字符串里。 */
  let quote: string | undefined
  let blockComment = false
  let lineComment = false
  let index = 0
  while (index < text.length) {
    const ch = text[index]
    const next = text[index + 1]
    if (lineComment) {
      if (ch === '\n' || ch === '\r') lineComment = false
      index += 1
      continue
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false
        index += 2
        continue
      }
      index += 1
      continue
    }
    if (quote !== undefined) {
      if (ch === '\\') {
        index += 2
        continue
      }
      if (quote.length === 3 ? text.startsWith(quote, index) : ch === quote) {
        index += quote.length
        quote = undefined
        continue
      }
      index += 1
      continue
    }
    if (ch === '/' && next === '/') {
      lineComment = true
      index += 2
      continue
    }
    if (ch === '/' && next === '*') {
      blockComment = true
      index += 2
      continue
    }
    if (ch === '#') {
      lineComment = true
      index += 1
      continue
    }
    if (text.startsWith('"""', index) || text.startsWith("'''", index)) {
      quote = text.slice(index, index + 3)
      index += 3
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      index += 1
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      brackets.push(ch)
      index += 1
      continue
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      const open = ch === ')' ? '(' : ch === ']' ? '[' : '{'
      if (brackets.at(-1) === open) brackets.pop()
      index += 1
      continue
    }
    index += 1
  }
  return { inLiteral: quote !== undefined || blockComment || lineComment, brackets }
}

/**
 * 光标前文本是否以 `(` 或 `,` 结束（忽略尾随空白），且该字符在字符串 / 注释之外、
 * 最近的未闭合括号是 `(`。
 *
 * 例：`foo(`、`foo(a, `、`foo(\n  ` → true；`foo)`、`a, `、`foo([1,`、`foo("` → false。
 *
 * @param textBeforeCursor - 从文档开头到光标（或输入点之后）的文本。
 * @returns 是否应触发签名提示。
 */
export function shouldTriggerSignatureHelp(textBeforeCursor: string): boolean {
  return signatureTriggerCharacterOf(textBeforeCursor) !== undefined
}

/**
 * 返回光标前文本对应的触发字符；不应触发时 `undefined`。
 *
 * @param textBeforeCursor - 光标前文本。
 * @returns `'('` / `','` / `undefined`。
 */
export function signatureTriggerCharacterOf(
  textBeforeCursor: string,
): SignatureTriggerCharacter | undefined {
  if (typeof textBeforeCursor !== 'string') return undefined
  const trimmed = textBeforeCursor.replace(/\s+$/u, '')
  const last = trimmed.at(-1)
  if (last !== '(' && last !== ',') return undefined
  // 用完整光标前文本判断词法状态：尾随换行能结束行注释（`foo(1, // c\n  ` 应触发）。
  const state = scanPrefix(textBeforeCursor)
  if (state.inLiteral) return undefined
  if (state.brackets.at(-1) !== '(') return undefined
  return last
}

// ─────────────────────────────── 纯模型 ───────────────────────────────

/** 归一后的参数：`label` 是实际展示文本；`highlight` 是签名 label 内的高亮区间。 */
export interface SignatureHelpParameterModel {
  readonly label: string
  readonly documentation?: string
  /** 在签名 label 里的 UTF-16 偏移区间；无法定位（或偏移非法）时 undefined。 */
  readonly highlight?: readonly [number, number]
}

/** 归一后的签名。 */
export interface SignatureHelpSignatureModel {
  readonly label: string
  readonly documentation?: string
  readonly parameters: readonly SignatureHelpParameterModel[]
}

/** 归一后的签名提示模型（可直接用于渲染 / 测试）。 */
export interface SignatureHelpModel {
  readonly signatures: readonly SignatureHelpSignatureModel[]
  /** 选中的签名索引（越界 / 缺失回退 0）。 */
  readonly activeSignature: number
  /** 选中签名里的 active 参数索引（越界 / 缺失回退 0；没有参数时也是 0）。 */
  readonly activeParameter: number
  /** `signatures[activeSignature]`。 */
  readonly active: SignatureHelpSignatureModel
  /** 请求位置（0-based，tooltip 锚点 / 诊断用）。 */
  readonly requestPosition: V2Position
}

/** 一个签名 label 的展示分段。 */
export interface SignatureLabelPart {
  readonly text: string
  readonly active: boolean
}

function normalizeActiveIndex(value: number | undefined, length: number): number {
  if (length <= 0) return 0
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < length ? value : 0
}

/**
 * 解析一条签名的参数：`[start,end]` 切片 / 字符串 label 在签名里按顺序定位。
 *
 * 字符串 label 从第一个 `(` 之后开始、并从上一次命中位置之后继续找：既不会把
 * 函数名里的字母当成参数（`make(a, ...)`），重复参数名（`f(x, x)`）也会落到各自
 * 的出现位置；签名没有 `(` 时从 label 开头找。找不到的参数 highlight 省略。
 */
function parametersOf(
  signatureLabel: string,
  parameters: readonly V2SignatureParameterInformation[],
): SignatureHelpParameterModel[] {
  const out: SignatureHelpParameterModel[] = []
  const paren = signatureLabel.indexOf('(')
  let searchFrom = paren >= 0 ? paren + 1 : 0
  for (const parameter of parameters) {
    const documentation = parameter.documentation
    const docPart = documentation === undefined ? {} : { documentation }
    if (typeof parameter.label !== 'string') {
      const [start, end] = parameter.label
      if (
        Number.isInteger(start) &&
        Number.isInteger(end) &&
        start >= 0 &&
        start <= end &&
        end <= signatureLabel.length
      ) {
        out.push({
          label: signatureLabel.slice(start, end),
          highlight: [start, end],
          ...docPart,
        })
      } else {
        out.push({ label: '', ...docPart })
      }
      continue
    }
    const label = parameter.label
    const found = label === '' ? -1 : signatureLabel.indexOf(label, searchFrom)
    if (found >= 0) {
      out.push({
        label,
        highlight: [found, found + label.length],
        ...docPart,
      })
      searchFrom = found + label.length
    } else {
      out.push({ label, ...docPart })
    }
  }
  return out
}

/**
 * 把 `SignatureHelp | null` 归一成渲染模型。
 *
 * - `activeSignature` 缺失 / 非整数 / 越界 → 0；
 * - `activeParameter` 缺失 / 非整数 / 越界（相对选中签名的参数数）→ 0；
 * - 参数 label 为 `[start,end]` 时截取签名 label（越界 / 反向 → 空文本且不高亮）；
 * - 参数 label 为字符串时保留文本，并在签名里按顺序查找高亮区间；
 * - null / 无合法签名 → `undefined`（安静隐藏）。
 *
 * @param help - 不可信 SignatureHelp 响应。
 * @param requestPosition - 请求时的 0-based 位置。
 * @returns 归一模型或 `undefined`。
 */
export function signatureHelpModelOf(
  help: unknown,
  requestPosition: V2Position,
): SignatureHelpModel | undefined {
  const normalized = normalizeSignatureHelp(help)
  if (normalized === undefined) return undefined
  const signatures: SignatureHelpSignatureModel[] = normalized.signatures.map((signature) => {
    const documentation = signature.documentation
    return {
      label: signature.label,
      ...(documentation === undefined ? {} : { documentation }),
      parameters: parametersOf(signature.label, signature.parameters ?? []),
    }
  })
  const activeSignature = normalizeActiveIndex(normalized.activeSignature, signatures.length)
  const active = signatures[activeSignature]
  if (active === undefined) return undefined
  const activeParameter = normalizeActiveIndex(normalized.activeParameter, active.parameters.length)
  const position = isV2Position(requestPosition)
    ? { line: requestPosition.line, character: requestPosition.character }
    : { line: 0, character: 0 }
  return { signatures, activeSignature, activeParameter, active, requestPosition: position }
}

/**
 * 把选中签名 label 切成普通 / active 片段：active 片段就是 activeParameter 在签名里
 * 的 `highlight` 区间；没有可用区间时整段作为普通片段返回。
 *
 * @param signature - 归一签名。
 * @param activeParameter - active 参数索引（越界按无高亮处理）。
 * @returns label 分段（不产生空文本片段）。
 */
export function signatureLabelParts(
  signature: SignatureHelpSignatureModel,
  activeParameter: number,
): readonly SignatureLabelPart[] {
  const label = signature.label
  const parameters = Array.isArray(signature.parameters) ? signature.parameters : []
  const parameter =
    Number.isInteger(activeParameter) && activeParameter >= 0 ? parameters[activeParameter] : undefined
  const range = parameter?.highlight
  const plain = (): readonly SignatureLabelPart[] => (label === '' ? [] : [{ text: label, active: false }])
  if (range === undefined) return plain()
  const [start, end] = range
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > label.length || start > end) {
    return plain()
  }
  const parts: SignatureLabelPart[] = []
  if (start > 0) parts.push({ text: label.slice(0, start), active: false })
  if (end > start) parts.push({ text: label.slice(start, end), active: true })
  if (end < label.length) parts.push({ text: label.slice(end), active: false })
  return parts
}

// ─────────────────────────────── 请求 ───────────────────────────────

/** signatureHelp 请求参数。 */
export interface SignatureHelpParams {
  readonly root: string
  readonly fileName: string
  readonly languageId: string
  readonly uri?: string
  readonly sessionId?: string
  /** 当前编辑器文档（未保存文本）；省略保持旧行为（服务端按 URI 读文件）。 */
  readonly document?: V2FeatureDocument
  readonly position: V2Position
  readonly triggerKind?: 'invoked' | 'triggerCharacter'
  readonly triggerCharacter?: string
  readonly isRetrigger?: boolean
  readonly timeoutMs?: number
}

/**
 * 请求 `signatureHelp` Feature 并归一成模型。
 *
 * 失败 / 超时 / 无 provider / null / 形状非法 / 无签名都返回 `undefined`（不抛）。
 *
 * @param bridge - v2 Feature 桥。
 * @param params - 请求参数。
 * @returns 归一模型或 `undefined`。
 */
export async function signatureHelpViaV2(
  bridge: LanguageFeatureBridge | undefined,
  params: SignatureHelpParams,
): Promise<SignatureHelpModel | undefined> {
  if (bridge === undefined) return undefined
  if (!isV2Position(params.position)) return undefined
  const uri = resolveRequestUri(params.root, params.uri, params.fileName)
  if (uri === undefined) return undefined
  const document = params.document === undefined ? undefined : { ...params.document, uri }
  const position = { line: params.position.line, character: params.position.character }
  const context =
    params.triggerKind === undefined
      ? undefined
      : {
          triggerKind: params.triggerKind,
          ...(params.triggerCharacter === undefined ? {} : { triggerCharacter: params.triggerCharacter }),
          ...(params.isRetrigger === undefined ? {} : { isRetrigger: params.isRetrigger }),
        }
  const result = await requestLanguageFeature(bridge, {
    root: params.root,
    ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
    feature: 'signatureHelp',
    languageId: params.languageId,
    request: { uri, position, ...(context === undefined ? {} : { context }) },
    ...(document === undefined ? {} : { document }),
    ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
  })
  if (result === undefined || result.ok !== true) return undefined
  return signatureHelpModelOf(result.value, position)
}

// ─────────────────────────────── 渲染 ───────────────────────────────

/** 渲染所需的最小 document 面（测试可注入假实现）。 */
export interface SignatureHelpDocumentLike {
  createElement(tag: 'div' | 'span'): HTMLElement
}

/**
 * 构造签名提示的 DOM（不依赖 CodeMirror）：签名 label 分段，active 参数带 `is-active`；
 * 下方是参数列表（active 参数带 `is-active`）；多个签名时右下角显示 `1/2` 计数。
 *
 * @param model - 归一模型。
 * @param doc - 创建元素用（省略 = 全局 document）。
 * @returns 根元素（class `dsh-files-v2-signature-help-content`）。
 */
export function buildSignatureHelpDom(
  model: SignatureHelpModel,
  doc: SignatureHelpDocumentLike = document as unknown as SignatureHelpDocumentLike,
): HTMLElement {
  const root = doc.createElement('div')
  root.className = 'dsh-files-v2-signature-help-content'

  const label = doc.createElement('div')
  label.className = 'dsh-files-v2-signature-label'
  for (const part of signatureLabelParts(model.active, model.activeParameter)) {
    const span = doc.createElement('span')
    span.className = part.active
      ? 'dsh-files-v2-signature-label-part is-active'
      : 'dsh-files-v2-signature-label-part'
    span.textContent = part.text
    label.appendChild(span)
  }
  root.appendChild(label)

  if (model.active.parameters.length > 0) {
    const parameters = doc.createElement('div')
    parameters.className = 'dsh-files-v2-signature-params'
    model.active.parameters.forEach((parameter, index) => {
      const item = doc.createElement('span')
      item.className =
        index === model.activeParameter
          ? 'dsh-files-v2-signature-param is-active'
          : 'dsh-files-v2-signature-param'
      item.textContent = parameter.label === '' ? '…' : parameter.label
      parameters.appendChild(item)
    })
    root.appendChild(parameters)
  }

  if (model.signatures.length > 1) {
    const count = doc.createElement('span')
    count.className = 'dsh-files-v2-signature-count'
    count.textContent = `${String(model.activeSignature + 1)}/${String(model.signatures.length)}`
    root.appendChild(count)
  }
  return root
}

/**
 * 用模型刷新容器内容（`container.textContent = ''` 后追加 {@link buildSignatureHelpDom}）。
 *
 * @param container - 容器元素。
 * @param model - 模型；null 清空。
 */
export function renderSignatureHelpDom(
  container: HTMLElement,
  model: SignatureHelpModel | null,
): void {
  container.textContent = ''
  if (model === null) return
  container.appendChild(buildSignatureHelpDom(model))
}

// ─────────────────────────────── 状态 / tooltip ───────────────────────────────

/** tooltip 状态：模型 + 锚点（文档偏移）。 */
export interface SignatureHelpState {
  readonly model: SignatureHelpModel
  readonly position: number
}

/** 展示 / 更新 / 隐藏（null）签名提示的 StateEffect。 */
export const setSignatureHelp = StateEffect.define<SignatureHelpState | null>()

/**
 * 文档 / 选区变化即隐藏（状态字段自动清空）；effect 可在同一事务里重新设置。
 *
 * 这样 `ViewPlugin.update` 中不必同步 dispatch 隐藏（CodeMirror 不允许更新期间重入
 * dispatch）；tooltip 的显隐立即随事务生效，控制器只负责作废在途请求。
 */
export const signatureHelpStateField = StateField.define<SignatureHelpState | null>({
  create: () => null,
  update(state, transaction) {
    const reset =
      transaction.docChanged ||
      (transaction.selection !== undefined &&
        !transaction.selection.eq(transaction.startState.selection))
    let next = reset ? null : state
    for (const effect of transaction.effects) {
      if (effect.is(setSignatureHelp)) next = effect.value
    }
    return next
  },
  provide: (field) =>
    showTooltip.from(field, (value) => (value === null ? null : signatureHelpTooltip(value))),
})

/** 把状态字段的值包装成 CodeMirror Tooltip（create 保持模块级同一函数引用以便复用 DOM）。 */
export function signatureHelpTooltip(state: SignatureHelpState): Tooltip {
  return {
    pos: state.position,
    above: false,
    arrow: true,
    create: createSignatureHelpTooltip,
  }
}

/** 模块级稳定的 Tooltip create：复用同一个 DOM 容器，由 update 重新读取状态字段。 */
function createSignatureHelpTooltip(view: EditorView): TooltipView {
  const dom = document.createElement('div')
  dom.className = 'dsh-files-v2-signature-help'
  dom.setAttribute('role', 'tooltip')
  dom.dataset.v2SignatureHelp = ''
  const render = (): void => {
    const current = view.state.field(signatureHelpStateField, false)
    renderSignatureHelpDom(dom, current?.model ?? null)
  }
  render()
  return {
    dom,
    update() {
      render()
    },
    mount() {
      render()
    },
  }
}

// ─────────────────────────────── 控制器 / 扩展 ───────────────────────────────

/** 控制器需要的最小视图面（测试可用假 view；真实 EditorView 结构兼容）。 */
export interface SignatureHelpViewLike {
  readonly state: {
    readonly doc: Text
    readonly selection: { readonly main: { readonly head: number } }
  }
  dispatch(spec: { readonly effects: StateEffect<unknown> }): void
  readonly dom?: { readonly isConnected?: boolean }
}

/** 签名提示控制器选项。 */
export interface SignatureHelpControllerOptions {
  readonly view: SignatureHelpViewLike
  /** 解析请求上下文；无桥 / 无语言 / 根未知返回 undefined（安静隐藏）。 */
  readonly getContext: () =>
    | Promise<V2EditorRequestContext | undefined>
    | V2EditorRequestContext
    | undefined
  readonly timeoutMs?: number
  /** 开关（默认开启）；false 时不请求、不展示。 */
  readonly isEnabled?: () => boolean
}

/** 签名提示控制器（可独立于 CodeMirror ViewPlugin 测试）。 */
export interface V2SignatureHelpController {
  /** 手动触发（triggerKind = 'invoked'）。 */
  invoke(): void
  /** 文档变更：非触发输入直接隐藏；触发字符则请求（隐藏由状态字段同步完成）。 */
  notifyDocChanged(): void
  /** 光标 / 选区移动：隐藏并使在途请求作废。 */
  notifySelectionChanged(): void
  /** 失焦：隐藏并使在途请求作废。 */
  notifyBlur(): void
  /** Esc / 主动关闭：当前可见时隐藏并返回 true；否则返回 false（不消费按键）。 */
  dismiss(): boolean
  /** 切换文件 / 语言 / 桥：隐藏并使在途请求作废，不自动重发。 */
  reconfigure(): void
  /** 卸载：取消一切，不再 dispatch。 */
  dispose(): void
  /** 当前是否应可见。 */
  isVisible(): boolean
}

function isOnTriggerPath(
  textBeforeCursor: string,
  triggerKind: 'invoked' | 'triggerCharacter',
  triggerCharacter: string | undefined,
): boolean {
  if (triggerKind !== 'triggerCharacter') return true
  const actual = signatureTriggerCharacterOf(textBeforeCursor)
  return actual !== undefined && (triggerCharacter === undefined || actual === triggerCharacter)
}

/**
 * 创建签名提示控制器。
 *
 * 请求在触发字符输入后立即发出；每个请求带单调令牌，后续输入 / 选区移动 / 重新
 * 配置 / 失焦 / 卸载都会使旧响应失效。响应后再次校验光标与触发上下文，避免
 * 把过期签名画到新位置 / 已闭合的调用上。
 *
 * @param options - 见 {@link SignatureHelpControllerOptions}。
 * @returns 控制器。
 */
export function createSignatureHelpController(
  options: SignatureHelpControllerOptions,
): V2SignatureHelpController {
  const { view } = options
  const timeoutMs = options.timeoutMs ?? SIGNATURE_HELP_TIMEOUT_MS
  const enabled = options.isEnabled ?? (() => true)
  let disposed = false
  let token = 0
  let visible = false

  const viewAlive = (): boolean => {
    const dom = (view as { readonly dom?: { readonly isConnected?: boolean } }).dom
    return dom === undefined || dom.isConnected !== false
  }

  const clampHead = (): number => {
    const head = view.state.selection.main.head
    const docLength = view.state.doc.length
    return Number.isFinite(head) ? Math.min(Math.max(0, Math.trunc(head)), docLength) : docLength
  }

  const hide = (): void => {
    if (!visible) return
    visible = false
    if (!viewAlive()) return
    try {
      view.dispatch({ effects: setSignatureHelp.of(null) })
    } catch {
      // 视图正在销毁：忽略。
    }
  }

  const show = (model: SignatureHelpModel, position: number): void => {
    if (disposed || !viewAlive()) return
    if (!Number.isFinite(position) || position < 0 || position > view.state.doc.length) return
    try {
      view.dispatch({ effects: setSignatureHelp.of({ model, position }) })
      visible = true
    } catch {
      visible = false
    }
  }

  const requestAt = async (
    current: number,
    head: number,
    triggerKind: 'invoked' | 'triggerCharacter',
    triggerCharacter: string | undefined,
  ): Promise<void> => {
    if (disposed || current !== token || !enabled()) return
    let context: V2EditorRequestContext | undefined
    try {
      context = await options.getContext()
    } catch {
      context = undefined
    }
    if (disposed || current !== token || !enabled()) return
    if (context === undefined) {
      hide()
      return
    }
    const doc = view.state.doc
    if (head > doc.length) return
    const lineInfo = doc.lineAt(head)
    const position: V2Position = { line: lineInfo.number - 1, character: head - lineInfo.from }
    const uri = resolveRequestUri(context.root, context.uri, context.fileName)
    const document = uri === undefined ? undefined : { uri, text: doc.toString() }
    let model: SignatureHelpModel | undefined
    try {
      model = await signatureHelpViaV2(context.bridge, {
        root: context.root,
        fileName: context.fileName,
        languageId: context.languageId,
        ...(document === undefined ? {} : { document }),
        ...(context.uri === undefined ? {} : { uri: context.uri }),
        sessionId: context.sessionId,
        position,
        triggerKind,
        ...(triggerCharacter === undefined ? {} : { triggerCharacter }),
        timeoutMs,
      })
    } catch {
      model = undefined
    }
    if (disposed || current !== token || !enabled() || !viewAlive()) return
    if (clampHead() !== head) {
      visible = false
      return
    }
    if (!isOnTriggerPath(view.state.doc.sliceString(0, head), triggerKind, triggerCharacter)) {
      hide()
      return
    }
    if (model === undefined) {
      hide()
      return
    }
    show(model, head)
  }

  const start = (
    triggerKind: 'invoked' | 'triggerCharacter',
    triggerCharacter: string | undefined,
  ): void => {
    if (disposed) return
    token += 1
    const current = token
    if (!enabled()) {
      hide()
      return
    }
    const doc = view.state.doc
    const head = clampHead()
    if (!isOnTriggerPath(doc.sliceString(0, head), triggerKind, triggerCharacter)) {
      hide()
      return
    }
    void requestAt(current, head, triggerKind, triggerCharacter)
  }

  return {
    invoke() {
      start('invoked', undefined)
    },
    notifyDocChanged() {
      if (disposed) return
      // 状态字段对 docChanged 自动清空 tooltip；控制器同步本地可见标记并作废旧请求。
      visible = false
      token += 1
      if (!enabled()) return
      const doc = view.state.doc
      const head = clampHead()
      const trigger = signatureTriggerCharacterOf(doc.sliceString(0, head))
      if (trigger === undefined) return
      start('triggerCharacter', trigger)
    },
    notifySelectionChanged() {
      if (disposed) return
      token += 1
      // 选区事务已让状态字段清空 tooltip；这里只同步标记、作废旧请求。
      visible = false
    },
    notifyBlur() {
      if (disposed) return
      token += 1
      hide()
    },
    dismiss() {
      token += 1
      if (!visible) return false
      hide()
      return true
    },
    reconfigure() {
      token += 1
      hide()
    },
    dispose() {
      if (disposed) return
      disposed = true
      token += 1
      visible = false
    },
    isVisible() {
      return visible
    },
  }
}

/** `signatureHelpExtension` 的选项。 */
export interface SignatureHelpExtensionOptions {
  readonly getContext: () =>
    | Promise<V2EditorRequestContext | undefined>
    | V2EditorRequestContext
    | undefined
  readonly timeoutMs?: number
  readonly isEnabled?: () => boolean
}

/**
 * 签名提示的 CodeMirror 扩展：StateField（showTooltip）+ ViewPlugin（生命周期 /
 * 触发 / 选区与失焦清理）+ Esc keymap（可见时才消费按键）。
 *
 * 只在调用方确认「文件有 v2 languageId + 有会话 / 路径」时安装；没有桥时请求
 * 上下文为 undefined，控制器安静隐藏，不产生网络请求。
 *
 * @param options - 见 {@link SignatureHelpExtensionOptions}。
 * @returns CodeMirror 扩展。
 */
export function signatureHelpExtension(options: SignatureHelpExtensionOptions): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      readonly controller: V2SignatureHelpController
      private readonly view: EditorView
      private readonly onBlur: () => void

      /**
       * @param view - 编辑器视图。
       */
      constructor(view: EditorView) {
        this.view = view
        this.controller = createSignatureHelpController({
          view: view as unknown as SignatureHelpViewLike,
          getContext: options.getContext,
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          ...(options.isEnabled === undefined ? {} : { isEnabled: options.isEnabled }),
        })
        this.onBlur = (): void => {
          this.controller.notifyBlur()
        }
        // blur 不冒泡：在编辑器根节点上捕获。
        view.dom.addEventListener('blur', this.onBlur, true)
        this.controller.reconfigure()
      }

      /**
       * 文档变更：触发 / 关闭；否则选区移动：隐藏。
       *
       * @param update - 视图更新。
       */
      update(update: ViewUpdate): void {
        if (update.docChanged) this.controller.notifyDocChanged()
        else if (update.selectionSet) this.controller.notifySelectionChanged()
      }

      /** 卸载：移除失焦监听并作废在途请求。 */
      destroy(): void {
        this.view.dom.removeEventListener('blur', this.onBlur, true)
        this.controller.dispose()
      }
    },
  )
  const escape = keymap.of([
    {
      key: 'Escape',
      run: (view) => view.plugin(plugin)?.controller.dismiss() === true,
    },
  ])
  return [signatureHelpStateField, plugin, escape]
}
