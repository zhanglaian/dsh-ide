/**
 * CodeMirror 的调试装饰：断点圆点（画在行号上）、断点行 / 暂停行底色、hover 求值。
 *
 * 断点数据不在编辑器里，而在 runs 插件的 `devtoolsDebug` 服务上；这里只
 * 负责画点和把点击翻译成 `toggleBreakpoint`。所以：
 * - 同一个断点从调试面板删除，编辑器会自动消失；
 * - 没装 runs / 没连接调试器时，行号仍然可点（点击才 attach）。
 *
 * ## 两种行底色（IDEA 的两个样子，颜色见 `styles.ts`）
 *
 * - **断点行**：很淡的错误色底 —— 一眼看到"这一行会停"；
 * - **暂停行**：平台的选中蓝底，压在断点底色之上（停在断点上时两个类同时在）。
 *
 * 两套装饰各存一个 `DecorationSet`、各自 map 过文档变更：编辑时跟着文本走，
 * 也不会互相覆盖。
 *
 * ## 断点为什么画在行号 gutter 里
 *
 * 对齐 IDEA：有断点的那一行**不画数字**，圆点直接压在数字的位置上
 * （`lineNumberMarkers` 一到，CodeMirror 的 `lineNumbers` 就不再给这一行
 * 画 `NumberMarker`）。早先断点占自己的一列（20px），gutter 从左到右是
 * 「断点 | ▶ | 行号」，比 IDEA 多一列 —— 用户要的是「断点搭在行号上面」。
 *
 * 圆点的点击命中区随之变成**整格行号**：`CodeEditor` 把行号 gutter 的
 * mousedown 交给 {@link toggleBreakpointAt}。
 *
 * 所有扩展都按**单个文件实例**创建（`path` 闭包），避免多个页签互相串数据。
 */
import {
  RangeSet,
  StateEffect,
  StateField,
  type Extension,
  type Text,
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  GutterMarker,
  ViewPlugin,
  hoverTooltip,
  lineNumberMarkers,
  type DecorationSet,
} from '@codemirror/view'
import type { EditorBreakpoint, EditorDebugApi } from './debug-api.js'

/** 断点行集合（1-based，带"装上了没有"）。 */
const setBreakpointLines = StateEffect.define<readonly EditorBreakpoint[]>()

/** 当前暂停行（null = 没有）。 */
const setPausedLine = StateEffect.define<number | null>()

/**
 * 断点圆点直径（px，票 07）。
 *
 * 单测钉住这个常量**并且**核对 `styles.ts` 里 `.dsh-files-breakpoint-dot` 的
 * width/height —— 常量只是"口径声明"，真正画出来的是 CSS，两边不许漂。
 */
export const BREAKPOINT_DOT_SIZE_PX = 12

/**
 * 断点圆点。
 *
 * `missing` = 记录在案但调试后端拒绝了（这一行没有可执行代码 / 源码与目标不同步）。
 * 画成**空心圆** + tooltip 说明原因：否则用户会对着一个永远不命中的实心红点干等。
 *
 * ⚠️ 票 07 起圆点是**真正的 CSS 盒子**（12px、`border-radius: 50%`），不再是
 *    `●` / `○` 字符：10px 的字形在不同字体/缩放下大小不可控，也没法保证
 *    描边圆的线宽一致。颜色仍由 CSS（`color` + `currentColor`）给。
 */
class BreakpointDot extends GutterMarker {
  /**
   * @param missing - 这条断点没装进 JVM（空心圈）。
   * @param reason - 装不上的原因。
   * @param muted - 全局静音（半透明实心点：断点还在，但不会停）。
   * @param condition - 条件断点表达式（tooltip 里显示）。
   * @param hitCondition - 命中次数条件（tooltip 里显示）。
   * @param logMessage - 日志断点消息模板（tooltip 里显示）。
   */
  constructor(
    private readonly missing = false,
    private readonly reason?: string,
    private readonly muted = false,
    private readonly condition?: string,
    private readonly hitCondition?: string,
    private readonly logMessage?: string,
  ) {
    super()
  }

  override toDOM(): HTMLElement {
    const dot = document.createElement('span')
    const extra =
      (this.muted ? ' is-muted' : this.missing ? ' is-missing' : '') +
      (this.condition === undefined ? '' : ' has-condition') +
      (this.hitCondition === undefined ? '' : ' has-hit') +
      (this.logMessage === undefined ? '' : ' has-log')
    dot.className = `dsh-files-breakpoint-dot${extra}`
    dot.title = breakpointTitleOfParts(
      this.missing,
      this.reason,
      this.muted,
      this.condition,
      this.hitCondition,
      this.logMessage,
    )
    return dot
  }

  override eq(other: GutterMarker): boolean {
    return (
      other instanceof BreakpointDot &&
      other.missing === this.missing &&
      other.reason === this.reason &&
      other.muted === this.muted &&
      other.condition === this.condition &&
      other.hitCondition === this.hitCondition &&
      other.logMessage === this.logMessage
    )
  }
}

/** 断点圆点的 tooltip（条件 / 命中次数 / 日志必须能从 gutter 直接看出来）。 */
function breakpointTitleOfParts(
  missing: boolean,
  reason: string | undefined,
  muted: boolean,
  condition: string | undefined,
  hitCondition: string | undefined,
  logMessage: string | undefined,
): string {
  const base = muted
    ? '断点已静音（不会停）：在「服务」工具条点静音按钮恢复'
    : missing
      ? `断点未生效：${reason ?? '这一行没有可执行代码'}`
      : '左键切换断点'
  const lines = [base, '右键编辑断点条件']
  if (condition !== undefined) lines.push(`条件: ${condition}`)
  if (hitCondition !== undefined) lines.push(`命中次数: ${hitCondition}`)
  if (logMessage !== undefined) lines.push(`日志: ${logMessage}`)
  return lines.join('\n')
}

/**
 * 一条断点在 gutter 上的 tooltip（单测用：条件 / 日志 / 未生效原因都要可读）。
 * @param entry - 编辑器断点。
 * @param muted - 是否全局静音。
 */
export function breakpointTooltipOf(entry: EditorBreakpoint, muted = false): string {
  return breakpointTitleOfParts(
    entry.applied === false,
    entry.error,
    muted,
    entry.condition,
    entry.hitCondition,
    entry.logMessage,
  )
}

const dot = new BreakpointDot()

/**
 * 已经向宿主对齐过断点的会话。
 *
 * 编辑器是"打开文件才挂载"的，同一个会话会开很多个文件 —— 每个文件都发一次
 * `debugState` 就打爆了。每个会话只对齐一次；失败（宿主还没连上）时允许重试。
 */
const refreshed = new Set<string>()

/**
 * 从宿主拉一次断点（每个会话一次）。
 * @param api - runs 提供的调试面。
 * @param sessionId - 会话 id。
 */
function ensureRefreshed(api: EditorDebugApi, sessionId: string): void {
  if (refreshed.has(sessionId)) return
  refreshed.add(sessionId)
  void api.refresh(sessionId).catch(() => {
    refreshed.delete(sessionId)
  })
}

/**
 * 生成一个文件的调试扩展。
 * @param api - runs 提供的调试面。
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @returns CodeMirror 扩展数组。
 */
export function debugExtensions(api: EditorDebugApi, sessionId: string, path: string): Extension[] {
  // 断点注册表在宿主上；编辑器一挂载就对齐一次，否则刷新过页面之后
  // gutter 是空的（用户会以为"断点自己丢了"）。
  ensureRefreshed(api, sessionId)

  const breakpointField = StateField.define<RangeSet<GutterMarker>>({
    create: (state) => markersOf(state.doc, api.breakpoints(sessionId, path), api.muted(sessionId)),
    update(value, transaction) {
      for (const effect of transaction.effects) {
        if (effect.is(setBreakpointLines)) {
          return markersOf(transaction.state.doc, effect.value, api.muted(sessionId))
        }
      }
      return value
    },
  })

  const pausedField = StateField.define<DecorationSet>({
    create: (state) => pausedDecoration(state.doc, api.paused(sessionId), path),
    update(value, transaction) {
      for (const effect of transaction.effects) {
        if (effect.is(setPausedLine)) {
          const line = effect.value
          if (line === null) return Decoration.none
          const docLine = transaction.state.doc.line(Math.min(Math.max(line, 1), transaction.state.doc.lines))
          return Decoration.set([Decoration.line({ class: 'dsh-files-debug-line' }).range(docLine.from)])
        }
      }
      return value.map(transaction.changes)
    },
    provide: (field) => EditorView.decorations.from(field),
  })

  /*
   * 断点行的**底色**（IDEA 的 "断点行淡色底"）。
   *
   * 单独一个字段、单独一条 `Decoration.line`：和暂停行互不覆盖 —— 两者都要
   * 能同时存在（停在断点上时，那一行同时是"断点行"和"暂停行"），最终颜色由
   * `styles.ts` 的规则优先级定（`.dsh-files-debug-line` 在断点底色之后，赢）。
   *
   * 编辑时**跟着文本走**（`map(transaction.changes)`）：断点行落的是行首位置，
   * 在上面插一行也不会把底色留在旧行上。
   */
  const breakpointLinesField = StateField.define<DecorationSet>({
    create: (state) => breakpointDecoration(state.doc, api.breakpoints(sessionId, path)),
    update(value, transaction) {
      for (const effect of transaction.effects) {
        if (effect.is(setBreakpointLines)) return breakpointDecoration(transaction.state.doc, effect.value)
      }
      return value.map(transaction.changes)
    },
    provide: (field) => EditorView.decorations.from(field),
  })

  /*
   * 断点标记喂给**行号 gutter**（`lineNumberMarkers` facet），不再自己开一列。
   *
   * CodeMirror 的 `lineNumbers` 有一条现成规则：这一行如果已经有带 `toDOM` 的
   * 标记，就不画数字。于是「有断点的行 = 只有圆点」正好是 IDEA 的样子，
   * 也不用再给圆点单独留一列宽度。
   */
  const breakpointMarkers = lineNumberMarkers.from(breakpointField)

  const syncPlugin = ViewPlugin.fromClass(
    class {
      private readonly unsubscribe: () => void
      private destroyed = false
      constructor(private readonly view: EditorView) {
        this.unsubscribe = api.subscribe(sessionId, () => this.sync())
        this.revealOnMount()
      }
      destroy(): void {
        this.destroyed = true
        this.unsubscribe()
      }
      /**
       * 挂载时如果这个文件正是当前暂停点，滚到那一行。
       *
       * 编辑器是"停在断点之后才被打开"的（自动跳转 / 用户点调用栈），那一刻
       * `create` 只会画那一行的装饰，不会滚动；补一次，别让用户自己去翻。
       */
      private revealOnMount(): void {
        const paused = api.paused(sessionId)
        if (paused === undefined || paused.path !== path || paused.line === undefined) return
        const line = paused.line
        requestAnimationFrame(() => {
          if (this.destroyed) return
          const doc = this.view.state.doc
          if (line < 1 || line > doc.lines) return
          this.view.dispatch({ effects: EditorView.scrollIntoView(doc.line(line).from, { y: 'center' }) })
        })
      }
      private sync(): void {
        if (this.destroyed) return
        const paused = api.paused(sessionId)
        const line = paused !== undefined && paused.path === path ? paused.line ?? null : null
        const effects: StateEffect<unknown>[] = [
          setBreakpointLines.of(api.breakpoints(sessionId, path)),
          setPausedLine.of(line),
        ]
        if (line !== null && line >= 1 && line <= this.view.state.doc.lines) {
          effects.push(EditorView.scrollIntoView(this.view.state.doc.line(line).from, { y: 'center' }))
        }
        this.view.dispatch({ effects })
      }
    },
  )

  const hover = hoverTooltip(async (view, position) => {
    const line = view.state.doc.lineAt(position)
    const range = wordAt(line.text, position - line.from)
    if (range === undefined) return null
    const paused = api.paused(sessionId)
    if (paused === undefined || paused.path !== path || paused.line !== line.number) return null
    const word = line.text.slice(range.from, range.to)
    const text = await api.hover(sessionId, word)
    if (text === undefined) return null
    return {
      pos: line.from + range.from,
      end: line.from + range.to,
      create: () => {
        const dom = document.createElement('div')
        dom.className = 'dsh-files-debug-hover'
        dom.textContent = text
        return { dom }
      },
    }
  })

  return [
    breakpointField,
    pausedField,
    breakpointLinesField,
    breakpointMarkers,
    /*
     * 编辑器根节点上的标记：只有调试服务在时行号才是「可点断点」的。
     * `theme.ts` 用它把行号格的 `cursor` 切成手形 —— 没装 runs 的编辑器里
     * 行号点击什么都不做，也就不该出现手形。
     */
    EditorView.editorAttributes.of({ class: 'dsh-files-has-debug' }),
    syncPlugin,
    breakpointMenuPlugin(api, sessionId, path),
    hover,
  ]
}

/** 断点服务面（编辑器 `props.debug` 的结构子集）。 */
export interface DebugTarget {
  /** runs 提供的调试面。 */
  readonly api: EditorDebugApi
  /** 会话 id。 */
  readonly sessionId: string
  /** 工作区相对路径。 */
  readonly path: string
}

/**
 * 行号 gutter 上按了一下：切换这一行的断点。
 *
 * 行号 gutter 是 `CodeEditor` 建的（它不知道调试服务在不在），所以点击处理器
 * 拿到的是 `props.debug` 的当前值；没装 runs / 没连接调试器时返回 `false`，
 * 行号上不产生任何动作。
 *
 * ## 能不能打由宿主回答
 *
 * 「这个文件能不能打断点」是宿主的语言注册事实（`debug.api.debuggable`，
 * ADR-0033 第 10 条）：宿主说 false（YAML 之类）就不接手，不发请求、不画点。
 * 宿主说 true 就照常发 —— 包括语言表还没加载时的「未知」（未知 ≠ 不能，票 08
 * 第 3 条）：这里不再自己查语言表，首次点击不能被前端吞掉。
 *
 * ## 能打的语言：每一行都问后端
 *
 * 早先前端会用行文本启发式猜「这一行看起来可执行吗」，空行 / 注释 / 声明行被
 * **静默吞掉**（点了没反应，用户以为坏了）。这个启发式在 Python 的多行语句、
 * 装饰器上必错，所以删掉了：现在照常请求后端，由它的 `applied:false` + 原因
 * 给出事实 —— gutter 画空心点 + tooltip，与 IDEA 一致。
 *
 * 用户另一个明确要求：**不要为"这一行没有可执行代码"弹提示条**。点击空行本来
 * 就不是错误操作，弹一次浮层只会挡住正文。所以这里不接任何通知出口。
 *
 * @param view - 编辑器实例。
 * @param from - 被点击行的起始位置。
 * @param debug - 调试服务（缺省 = 不处理）。
 * @returns 有没有接手这次点击。
 */
export function toggleBreakpointAt(
  view: EditorView,
  from: number,
  debug: DebugTarget | undefined,
): boolean {
  if (debug === undefined) return false
  // 宿主说这门语言不可调试：行号点击原样放过（不画点、不发请求）。
  if (!debug.api.debuggable(debug.sessionId, debug.path)) return false
  const line = view.state.doc.lineAt(from)
  void debug.api.toggleBreakpoint(debug.sessionId, debug.path, line.number).catch((cause: unknown) => {
    // 不要静默：宿主会拒掉"这一行没有可执行代码"这类请求，用户至少能在
    // 控制台看到原因（真正的提示条属于调试面板，那里有 error 区）。
    console.warn(`[dsh-ide-files] breakpoint rejected at ${debug.path}:${String(line.number)}`, cause)
  })
  return true
}

/** 行号集合 → gutter 标记。 */
function markersOf(
  doc: Text,
  breakpoints: readonly EditorBreakpoint[],
  muted: boolean,
): RangeSet<GutterMarker> {
  const ranges = [...breakpoints]
    .filter((entry) => entry.line >= 1 && entry.line <= doc.lines)
    .sort((left, right) => left.line - right.line)
    .map((entry) => {
      if (entry.applied) {
        if (
          !muted &&
          entry.condition === undefined &&
          entry.hitCondition === undefined &&
          entry.logMessage === undefined
        ) {
          return dot.range(doc.line(entry.line).from)
        }
        return new BreakpointDot(
          false,
          undefined,
          muted,
          entry.condition,
          entry.hitCondition,
          entry.logMessage,
        ).range(doc.line(entry.line).from)
      }
      return new BreakpointDot(
        true,
        entry.error,
        false,
        entry.condition,
        entry.hitCondition,
        entry.logMessage,
      ).range(doc.line(entry.line).from)
    })
  return ranges.length === 0 ? RangeSet.empty : RangeSet.of(ranges)
}

/** 暂停位置 → 行装饰。 */
function pausedDecoration(
  doc: Text,
  paused: { readonly path?: string; readonly line?: number } | undefined,
  path: string,
): DecorationSet {
  if (paused === undefined || paused.path !== path || paused.line === undefined) return Decoration.none
  if (paused.line < 1 || paused.line > doc.lines) return Decoration.none
  return Decoration.set([
    Decoration.line({ class: 'dsh-files-debug-line' }).range(doc.line(paused.line).from),
  ])
}

/** 断点行 → 行底色装饰（`applied` 与否都画：空心点那行也要看得出来是断点）。 */
function breakpointDecoration(doc: Text, breakpoints: readonly EditorBreakpoint[]): DecorationSet {
  const lines = [...new Set(breakpoints.map((entry) => entry.line))]
    .filter((line) => line >= 1 && line <= doc.lines)
    .sort((left, right) => left - right)
  if (lines.length === 0) return Decoration.none
  return Decoration.set(
    lines.map((line) => Decoration.line({ class: 'dsh-files-breakpoint-line' }).range(doc.line(line).from)),
  )
}

/** 光标所在单词范围。 */
function wordAt(text: string, offset: number): { from: number; to: number } | undefined {
  const isWord = (char: string | undefined): boolean => char !== undefined && /[\w$]/u.test(char)
  if (!isWord(text[offset])) return undefined
  let from = offset
  let to = offset
  while (from > 0 && isWord(text[from - 1])) from -= 1
  while (to < text.length && isWord(text[to])) to += 1
  return { from, to }
}

// ───────────────────── 右键行号 gutter：编辑条件 / 日志消息 ─────────────────────

/** 当前打开的断点编辑浮层（同一时刻只留一个）。 */
let activeBreakpointMenu: { readonly close: () => void } | undefined

/** 关掉还开着的断点编辑浮层。 */
function closeBreakpointMenu(): void {
  activeBreakpointMenu?.close()
}

/**
 * 右键行号 gutter 的编辑浮层扩展。
 *
 * 编辑器根节点上做事件委托：只有落在 `.cm-lineNumbers` 里的右键才接管（运行 ▶
 * 与折叠列保持原样），行号由鼠标纵坐标对应的文档行反推 —— 有断点的行在
 * gutter 里画的是圆点、数字被 CodeMirror 省掉了，不能从文本里读行号。
 */
function breakpointMenuPlugin(api: EditorDebugApi, sessionId: string, path: string): Extension {
  return ViewPlugin.fromClass(
    class {
      private readonly uninstall: () => void
      constructor(private readonly view: EditorView) {
        const dom = view.dom
        const onContextMenu = (event: MouseEvent): void => {
          if (event.button !== 2) return
          const target = event.target
          if (!(target instanceof Element) || target.closest('.cm-lineNumbers') === null) return
          if (!api.debuggable(sessionId, path)) return
          const line = lineAtClientY(view, event.clientY)
          if (line === undefined) return
          event.preventDefault()
          event.stopPropagation()
          const existing = api.breakpoints(sessionId, path).find((entry) => entry.line === line)
          closeBreakpointMenu()
          openBreakpointMenu({
            api,
            sessionId,
            path,
            line,
            ...(existing === undefined ? {} : { existing }),
            x: event.clientX,
            y: event.clientY,
          })
        }
        dom.addEventListener('contextmenu', onContextMenu)
        this.uninstall = () => {
          dom.removeEventListener('contextmenu', onContextMenu)
          closeBreakpointMenu()
        }
      }
      destroy(): void {
        this.uninstall()
      }
    },
  )
}

/** 鼠标纵坐标 → 1-based 行号（gutter 与正文共用同一套行块高度）。 */
function lineAtClientY(view: EditorView, clientY: number): number | undefined {
  const height = clientY - view.documentTop
  if (height < 0) return undefined
  const block = view.lineBlockAtHeight(height)
  const line = view.state.doc.lineAt(block.from).number
  return line >= 1 && line <= view.state.doc.lines ? line : undefined
}

interface BreakpointMenuArgs {
  readonly api: EditorDebugApi
  readonly sessionId: string
  readonly path: string
  readonly line: number
  readonly existing?: EditorBreakpoint
  readonly x: number
  readonly y: number
}

/** 文件路径只显示最后一段（浮层标题一行要窄）。 */
function shortName(path: string): string {
  const parts = path.replaceAll('\\', '/').split('/')
  return parts[parts.length - 1] ?? path
}

/** 打开条件 / 日志消息编辑浮层（纯 DOM，不经过 React；保存后由 runs 的 API 更新断点）。 */
function openBreakpointMenu(args: BreakpointMenuArgs): void {
  closeBreakpointMenu()
  const doc = document
  const root = doc.createElement('div')
  root.className = 'dsh-files-breakpoint-menu'
  root.setAttribute('data-dsh-breakpoint-menu', '')
  root.setAttribute('role', 'dialog')
  root.setAttribute('aria-label', '编辑断点条件与日志消息')
  root.style.cssText = [
    'position:fixed',
    'z-index:9999',
    'width:300px',
    'max-width:calc(100vw - 16px)',
    'box-sizing:border-box',
    'padding:10px',
    'border-radius:8px',
    'border:1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
    'background:var(--dsw-alias-bg-layer-2, #ffffff)',
    'color:var(--dsw-alias-label-primary, inherit)',
    'box-shadow:0 8px 24px rgba(0,0,0,0.22)',
    'font:12px/1.45 system-ui, sans-serif',
  ].join(';')
  const viewportWidth = doc.defaultView?.innerWidth ?? 1024
  const viewportHeight = doc.defaultView?.innerHeight ?? 768
  root.style.left = `${String(Math.max(8, Math.min(args.x, viewportWidth - 316)))}px`
  root.style.top = `${String(Math.max(8, Math.min(args.y, viewportHeight - 250)))}px`

  const form = doc.createElement('form')
  form.style.cssText = 'margin:0;'
  const title = doc.createElement('div')
  title.textContent = `断点 ${shortName(args.path)}:${String(args.line)}`
  title.style.cssText = 'font-weight:600;margin-bottom:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;'
  form.append(title)

  const field = (
    labelText: string,
    placeholder: string,
    value: string,
    name: string,
  ): { readonly wrap: HTMLElement; readonly input: HTMLInputElement } => {
    const wrap = doc.createElement('label')
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:3px;margin:6px 0;'
    const caption = doc.createElement('span')
    caption.textContent = labelText
    caption.style.cssText = 'font-size:11px;color:var(--dsw-alias-label-secondary, #777);'
    const input = doc.createElement('input')
    input.type = 'text'
    input.name = name
    input.value = value
    input.placeholder = placeholder
    input.autocomplete = 'off'
    input.spellcheck = false
    input.setAttribute('data-dsh-breakpoint-field', name)
    input.style.cssText = [
      'width:100%',
      'box-sizing:border-box',
      'padding:4px 6px',
      'border-radius:4px',
      'border:1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
      'background:transparent',
      'color:inherit',
      'font:inherit',
      'outline:none',
    ].join(';')
    wrap.append(caption, input)
    return { wrap, input }
  }

  const condition = field(
    '条件（仅当结果为 true 时暂停）',
    '例如 count > 3',
    args.existing?.condition ?? '',
    'condition',
  )
  const log = field(
    '日志消息（命中后输出并继续运行）',
    '例如 i = {i}, value = {value}',
    args.existing?.logMessage ?? '',
    'logMessage',
  )
  const hit = field(
    '命中次数（满足才暂停 / 输出日志）',
    '例如 >= 3、== 5、% 2；留空 = 每次命中',
    args.existing?.hitCondition ?? '',
    'hitCondition',
  )
  form.append(condition.wrap, hit.wrap, log.wrap)

  const hint = doc.createElement('div')
  hint.textContent =
    '命中次数支持 >=、>、==、<=、<、!=、% 或正整数；日志消息用 {表达式} 插值，{{ / }} 表示字面花括号；全部留空 = 普通断点。'
  hint.style.cssText = 'font-size:10.5px;color:var(--dsw-alias-label-tertiary, #888);margin:2px 0 6px;'
  const errorNode = doc.createElement('div')
  errorNode.setAttribute('data-dsh-breakpoint-error', '')
  errorNode.style.cssText =
    'display:none;font-size:11px;color:var(--dsw-alias-state-error-primary, #d33);margin:2px 0 6px;white-space:pre-wrap;'
  const actions = doc.createElement('div')
  actions.style.cssText = 'display:flex;justify-content:flex-end;gap:6px;margin-top:4px;'
  const cancel = doc.createElement('button')
  cancel.type = 'button'
  cancel.textContent = '取消'
  cancel.style.cssText = buttonStyle(false)
  const save = doc.createElement('button')
  save.type = 'submit'
  save.textContent = '保存'
  save.setAttribute('data-dsh-breakpoint-save', '')
  save.style.cssText = buttonStyle(true)
  actions.append(cancel, save)
  form.append(hint, errorNode, actions)
  root.append(form)
  doc.body.append(root)

  let saving = false
  let closed = false
  const onOutsideDown = (event: MouseEvent): void => {
    if (event.target instanceof Node && root.contains(event.target)) return
    close()
  }
  const close = (): void => {
    if (closed) return
    closed = true
    doc.removeEventListener('mousedown', onOutsideDown, true)
    root.remove()
    if (activeBreakpointMenu === handle) activeBreakpointMenu = undefined
  }
  const handle = { close }
  activeBreakpointMenu = handle
  doc.addEventListener('mousedown', onOutsideDown, true)
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  })
  cancel.addEventListener('click', () => close())
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    if (saving) return
    errorNode.style.display = 'none'
    errorNode.textContent = ''
    if (typeof args.api.updateBreakpoint !== 'function') {
      errorNode.textContent = '当前 runs 插件版本不支持编辑断点条件 / 命中次数 / 日志（缺少 updateBreakpoint）。'
      errorNode.style.display = 'block'
      return
    }
    saving = true
    save.disabled = true
    const conditionText = condition.input.value.trim()
    const hitText = hit.input.value.trim()
    const logText = log.input.value
    const options = {
      condition: conditionText === '' ? null : conditionText,
      hitCondition: hitText === '' ? null : hitText,
      logMessage: logText.trim() === '' ? null : logText,
    }
    void (async () => {
      try {
        if (args.existing === undefined) {
          await args.api.toggleBreakpoint(args.sessionId, args.path, args.line)
          if (options.condition === null && options.hitCondition === null && options.logMessage === null) {
            close()
            return
          }
        }
        await args.api.updateBreakpoint(args.sessionId, args.path, args.line, options)
        close()
      } catch (cause) {
        errorNode.textContent = cause instanceof Error ? cause.message : String(cause)
        errorNode.style.display = 'block'
        saving = false
        save.disabled = false
      }
    })()
  })
  condition.input.focus()
}

/** 浮层按钮样式（只走 `--dsw-*` 令牌，带离线兜底）。 */
function buttonStyle(primary: boolean): string {
  return [
    'border-radius:4px',
    'padding:3px 10px',
    'font:inherit',
    'cursor:pointer',
    primary
      ? 'border:1px solid var(--dsw-alias-state-error-primary, #d33)'
      : 'border:1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
    primary
      ? 'background:var(--dsw-alias-state-error-primary, #d33)'
      : 'background:transparent',
    primary ? 'color:#fff' : 'color:inherit',
  ].join(';')
}
