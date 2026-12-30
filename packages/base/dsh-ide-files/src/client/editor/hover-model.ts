/**
 * 悬停（hover）的**纯逻辑模型**（票 04 从 `java-hover.ts` 抽出的语言无关部分）。
 *
 * 只做三件事：目标的位置形状、请求闸门（服务就绪 / 调试暂停让路）、卡片可见状态机。
 * 目标识别（哪些词能悬停）和 hover 文本拆解是**语言/协议形状**，留在
 * `local-syntax.ts` 的本地语法表里（Java 的实现在 `java-hover.ts`）。
 *
 * 单独成文件的原因：悬停状态机 / 文案判定不依赖具体语言，但 0.6 的测试和
 * `java-hover.ts` 的兼容面要原样保留 —— 这里作单一实现，Java 模块只做别名。
 */

/** 悬停延迟（毫秒）。IDEA 约 500ms、VSCode 约 300ms；取 VSCode 的量级。 */
export const HOVER_DELAY_MS = 300

/** 一个可悬停的目标（全部 0-based；`from`/`to` 是整份文档的偏移）。 */
export interface HoverTarget {
  readonly line: number
  readonly character: number
  readonly from: number
  readonly to: number
  readonly word: string
}

/** LSP hover 文本拆出来的两段。空段 = 没有。 */
export interface HoverContent {
  readonly signature: readonly string[]
  readonly documentation: readonly string[]
}

/** 标识符字符（字母 / 数字 / `_` / `$`；各语言取交集足够做"指针停在哪个词上"）。 */
function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}_$]/u.test(char)
}

/** 标识符首字符（数字字面量不是符号）。 */
function isWordStart(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}_$]/u.test(char)
}

/**
 * 一行里的某个偏移是否落在一个**可悬停的标识符**上（语言中立版本）。
 *
 * 外部只读文档没有本地语法表（那是每种语言自己的资产），悬停目标识别只需要
 * "这个位置是不是一个词"；关键字过滤由调用方的语法表负责。
 *
 * @param lineStart - 这一行在整份文档里的起始偏移。
 * @param lineNumber - 0-based 行号。
 * @param lineText - 这一行的文本（不含换行）。
 * @param offset - 指针在这一行里的 0-based 偏移。
 * @returns 符号位置；不在符号上时 undefined。
 */
export function hoverTargetAtPosition(
  lineStart: number,
  lineNumber: number,
  lineText: string,
  offset: number,
): HoverTarget | undefined {
  if (!Number.isInteger(lineStart) || lineStart < 0) return undefined
  if (!Number.isInteger(lineNumber) || lineNumber < 0) return undefined
  if (!Number.isInteger(offset) || offset < 0 || offset >= lineText.length) return undefined
  if (!isWordChar(lineText[offset])) return undefined
  let from = offset
  let to = offset + 1
  while (from > 0 && isWordChar(lineText[from - 1])) from -= 1
  while (to < lineText.length && isWordChar(lineText[to])) to += 1
  const word = lineText.slice(from, to)
  if (word === '' || !isWordStart(word[0])) return undefined
  return { line: lineNumber, character: from, from: lineStart + from, to: lineStart + to, word }
}

/** 悬停卡锚点（视口坐标；`top` 取符号下沿或指针位置）。 */
export interface HoverAnchor {
  readonly left: number
  readonly top: number
}

/** 悬停卡在视口里的落位。 */
export interface HoverCardPlacement {
  /** 卡片左边缘（视口坐标）。 */
  readonly left: number
  /** 卡片上边缘（视口坐标）。 */
  readonly top: number
  /** 卡片最大高度（px；文档区超出时自己滚动）。 */
  readonly maxHeight: number
  /** 卡片在锚点下方还是上方。 */
  readonly side: 'above' | 'below'
}

/** 悬停卡与锚点之间留的缝（px）：不让卡片压住鼠标下的符号。 */
export const HOVER_CARD_GAP = 14

/** 悬停卡与视口边缘的安全距离（px）。 */
export const HOVER_CARD_MARGIN = 12

/** 悬停卡的最大高度（px）。 */
export const HOVER_CARD_MAX_HEIGHT = 360

/** 悬停卡在视口里至少要留出的高度（px；再挤也先保证能看两行）。 */
const HOVER_CARD_MIN_HEIGHT = 64

/**
 * 算悬停卡在视口里的落位（纯函数，单测直接钉边界行为）。
 *
 * 规则（和 IDEA / 浏览器原生 tooltip 的手感一致）：
 * 1. 默认贴在锚点**右下**：右边放不下就翻到锚点左侧，下面放不下就翻到上方；
 * 2. 卡片整体必须留在视口安全区内（`margin` 为边）；
 * 3. 上下都放不下时选空间大的一侧，并把 `maxHeight` 压到那一侧的可用高度
 *    （正文区自己滚动，不把弹层顶出屏幕）。
 *
 * @param input - 锚点、卡片实测尺寸、视口尺寸与可选间距。
 * @returns 左 / 上坐标、最大高度与上下侧。
 */
export function placeHoverCard(input: {
  readonly anchor: HoverAnchor
  readonly size: { readonly width: number; readonly height: number }
  readonly viewport: { readonly width: number; readonly height: number }
  readonly maxHeight?: number
  readonly gap?: number
  readonly margin?: number
}): HoverCardPlacement {
  const margin = Math.max(0, input.margin ?? HOVER_CARD_MARGIN)
  const gap = Math.max(0, input.gap ?? HOVER_CARD_GAP)
  const viewportWidth = Math.max(0, input.viewport.width)
  const viewportHeight = Math.max(0, input.viewport.height)
  const ceiling = Math.max(0, viewportHeight - margin * 2)
  const width = Math.max(0, Math.min(input.size.width, Math.max(0, viewportWidth - margin * 2)))
  const wanted = Math.min(Math.max(0, input.size.height), input.maxHeight ?? HOVER_CARD_MAX_HEIGHT, ceiling)

  const belowSpace = Math.max(0, viewportHeight - margin - (input.anchor.top + gap))
  const aboveSpace = Math.max(0, input.anchor.top - gap - margin)
  const side =
    wanted <= belowSpace || aboveSpace <= belowSpace ? ('below' as const) : ('above' as const)
  const available = side === 'below' ? belowSpace : aboveSpace
  /*
   * 可用高度为 0（贴边）时仍给一个最小高度：否则 maxHeight: 0 会把卡片变成
   * 一条线。位置会被下面的 clamp 拉回视口，极端小窗口下允许略微压边。
   */
  const maxHeight = Math.round(
    Math.max(
      Math.min(HOVER_CARD_MIN_HEIGHT, ceiling),
      Math.min(wanted > 0 ? wanted : ceiling, available > 0 ? available : ceiling),
    ),
  )
  const height = Math.min(wanted > 0 ? wanted : maxHeight, maxHeight)
  const rawTop = side === 'below' ? input.anchor.top + gap : input.anchor.top - gap - height
  const top = clamp(rawTop, margin, Math.max(margin, viewportHeight - margin - height))
  const rawLeft =
    input.anchor.left + gap + width > viewportWidth - margin
      ? input.anchor.left - gap - width
      : input.anchor.left + gap
  const left = clamp(rawLeft, margin, Math.max(margin, viewportWidth - margin - width))
  return { left: Math.round(left), top: Math.round(top), maxHeight, side }
}

/** 数值夹在 `[min, max]` 里。 */
function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/** 诊断位置的最小形状（宿主 / store 里的 `EditorLanguageDiagnostic` 子集）。 */
export interface DiagnosticSpanLike {
  readonly line: number
  readonly character: number
  readonly endLine?: number | undefined
  readonly endCharacter?: number | undefined
}

/**
 * 指针下的符号是否被一条诊断覆盖（有波浪线就别再弹语言悬停卡）。
 *
 * 用户要求：「有报错/警告波浪线的地方，只弹诊断信息，不要再弹提示信息」。
 * 两个卡叠在同一个词上既遮挡正文又互相矛盾，所以语言悬停要在**探测阶段**和
 * **结果回来时**各查一次（诊断可能在这 300ms 里到达）。
 *
 * 只比位置（0-based 行 + 行内字符区间），不解析文档。没有 `end*` 的诊断按
 * {@link ../diagnostics-extension.js | diagnosticRangeOf} 的同一套兜底算终点：
 * 起点是标识符 → 标识符边界，否则 → 行尾（需要调用方给这一行的文本）。
 *
 * @param target - 悬停目标（行 + 词在行内的起止列）。
 * @param diagnostics - 同一文件的诊断（`getFileDiagnostics` 的快照）。
 * @param lineText - 目标行的文本（可选；没有时 no-end 诊断按"起点一格"处理）。
 * @returns 这个词上有诊断时 true。
 */
export function diagnosticsTouchTarget(
  target: Pick<HoverTarget, 'line' | 'character' | 'word'>,
  diagnostics: readonly DiagnosticSpanLike[],
  lineText = '',
): boolean {
  const start = target.character
  const end = start + target.word.length
  for (const diagnostic of diagnostics) {
    const from = diagnostic.character
    if (!Number.isInteger(from)) continue
    // 跨行诊断：起点在上一行、终点落在目标行 → 覆盖到终点列。
    if (diagnostic.line < target.line) {
      if (diagnostic.endLine === target.line && (diagnostic.endCharacter ?? 0) > start) return true
      continue
    }
    if (diagnostic.line !== target.line) continue
    let to: number
    if (diagnostic.endLine !== undefined && diagnostic.endLine !== diagnostic.line) {
      to = end
    } else if (diagnostic.endCharacter !== undefined) {
      to = diagnostic.endCharacter
    } else {
      // 没有 end：和 diagnosticRangeOf 一样 —— 标识符边界，否则行尾。
      const first = lineText.charAt(from)
      if (first !== '' && /[\p{L}\p{N}_$]/u.test(first)) {
        to = from
        while (to < lineText.length && /[\p{L}\p{N}_$]/u.test(lineText.charAt(to))) to += 1
      } else {
        to = lineText.length
      }
    }
    if (from < end && to > start) return true
  }
  return false
}

/** 调试器暂停位置（结构类型，和 `debug-api.ts` 的 `EditorPaused` 对齐）。 */
export interface HoverPause {
  readonly path?: string
  readonly line?: number
}

/**
 * 悬停请求的**闸门**：什么时候该真的去问语言服务。
 *
 * 拆成纯函数是为了单测「语言服务没就绪 → 不发」「调试暂停 → 让给 JDI」两条降级。
 *
 * @param gate - 当前状态。
 * @returns 可以发请求时 true。
 */
export function shouldRequestHover(gate: {
  readonly target: HoverTarget | undefined
  readonly servicePresent: boolean
  readonly serviceUsable: boolean
  readonly debugPausedHere: boolean
}): boolean {
  return gate.target !== undefined && gate.servicePresent && gate.serviceUsable && !gate.debugPausedHere
}

/**
 * 调试器停住时，同一文件同一行的悬停归 **JDI 取值气泡**（`debug.ts`）。
 *
 * 命中时这里必须让路：两边都装鼠标处理器的话，两个气泡会叠在同一个符号上。
 *
 * @param input - 暂停位置 + 当前悬停的行（0-based）与文件。
 * @returns JDI 拥有这次悬停时 true。
 */
export function debugHoverOwns(input: {
  readonly paused: HoverPause | undefined
  readonly path: string
  readonly line: number
}): boolean {
  const { paused } = input
  if (paused === undefined) return false
  if (paused.path === undefined || paused.line === undefined) return false
  // 暂停行是 1-based（JDI / 编辑器页签用 1 起）；悬停行是 0-based LSP 行号。
  return normalizePath(paused.path) === normalizePath(input.path) && paused.line === input.line + 1
}

/** 悬停卡的可见状态。 */
export type HoverState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'pending'; readonly key: string }
  | {
      readonly phase: 'visible'
      readonly key: string
      readonly target: HoverTarget
      readonly anchor: HoverAnchor
      readonly content: HoverContent
    }

/** 悬停卡上的状态事件（组件层把鼠标 / 键盘 / 异步结果翻译成它）。 */
export type HoverEvent =
  | { readonly type: 'probe'; readonly target: HoverTarget }
  | {
      readonly type: 'loaded'
      readonly key: string
      readonly target: HoverTarget
      readonly anchor: HoverAnchor
      readonly content: HoverContent | undefined
    }
  | { readonly type: 'dismiss' }

/** 初始状态。 */
export const HOVER_IDLE: HoverState = { phase: 'idle' }

/**
 * 一个符号的稳定标识（同文件内用它判断"还是刚才那个符号吗"）。
 * @param target - 符号位置。
 * @returns 键。
 */
export function hoverKeyOf(target: HoverTarget): string {
  return `${String(target.line)}:${String(target.character)}:${target.word}`
}

/**
 * 悬停卡状态机。
 *
 * - 只有 `pending` 状态下、键对得上的 `loaded` 才会显示（陈旧异步结果不弹卡）；
 * - `loaded` 的内容是空 → 回到 idle（服务端没信息就什么都不显示）；
 * - `dismiss` 从任何状态都回 idle（Esc / 鼠标移出 / 滚动 / 打字共用）。
 *
 * @param state - 当前状态。
 * @param event - 事件。
 * @returns 新状态（没有变化时返回原对象，避免多余的 React 重渲染）。
 */
export function hoverReducer(state: HoverState, event: HoverEvent): HoverState {
  switch (event.type) {
    case 'probe': {
      const key = hoverKeyOf(event.target)
      if (state.phase === 'pending' && state.key === key) return state
      if (state.phase === 'visible' && state.key === key) return state
      return { phase: 'pending', key }
    }
    case 'loaded': {
      if (state.phase !== 'pending' || state.key !== event.key) return state
      if (event.content === undefined) return HOVER_IDLE
      return {
        phase: 'visible',
        key: event.key,
        target: event.target,
        anchor: event.anchor,
        content: event.content,
      }
    }
    case 'dismiss':
      return state.phase === 'idle' ? state : HOVER_IDLE
  }
}

/** 路径归一（宿主 / 页签 / JDI 的路径分隔符可能不一致）。 */
function normalizePath(path: string): string {
  return path.replaceAll('\\', '/')
}
