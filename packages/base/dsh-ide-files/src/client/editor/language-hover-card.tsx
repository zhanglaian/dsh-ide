/**
 * 语言中立的**悬停卡渲染层**：CodeMirror 的指针事件 → 语言服务 hover → 卡片。
 *
 * ## 为什么不直接用平台 `HoverCard`
 *
 * 平台 `HoverCard` 的锚点必须留在原地（`position: fixed`），但文件编辑器所在的
 * 面板有 `contain: size layout paint`。`contain: paint` 会让 fixed 后代的包含块
 * 变成面板本身，于是锚点的 `getBoundingClientRect()` 比指针多出面板原点
 * （实测横向多 280px、纵向多 107px）—— 卡片就弹到右上方去了。
 *
 * 这里改成**整张卡 portal 到 body**，落位由 `placeHoverCard` 用视口坐标算：
 * 不再依赖祖先的包含块，也不会被编辑器的 `overflow: hidden` 裁掉。
 *
 * ## 卡片长什么样
 *
 * - 签名（等宽字体）+ 文档（正文），文档注释里的列表 / 代码块按块渲染，
 *   不再是一整片未经整理的 `*` 与 `jdt://` 链接；
 * - 宽度 400px 左右、最大高度 360px，文档区自己滚动；卡片不透明，盖住正文时
 *   不会透出后面的代码；
 * - 指针从符号移进卡片不会立刻收起（允许选中 / 滚动文档），移出后才收。
 *
 * ## 延迟与降级
 *
 * - `HOVER_DELAY_MS`（300ms）之后才发请求：扫读代码时不会一路弹卡；
 * - 语言服务没就绪 / 请求失败 / 结果为空 → `lookupHover` 返回 undefined，
 *   卡片根本不挂载（不闪空框、不写 console）；
 * - 调试暂停在同一行时让给 JDI 取值气泡（`debugHoverOwns`），只留一个悬停路径；
 * - **指针下有诊断（波浪线）时不弹**：诊断信息由 lint 的悬停卡负责，两个卡
 *   叠在同一个词上既遮挡又矛盾（用户明确要求）；探测前与结果回来时各查一次；
 * - 卡片锚在**鼠标指针**上（不是符号下沿），再由 `placeHoverCard` 往右下让出
 *   14px，所以不会压住指针下的那个词。
 *
 * 本模块不认识任何具体语言：「哪些词能悬停」「文本怎么拆」都来自
 * `local-syntax.ts` 的 `LocalEditorSyntax`（由 `CodeEditor` 按文件传入）。
 */
import { useEffect, useLayoutEffect, useReducer, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { EditorView } from '@codemirror/view'
import type { EditorDebugApi } from './debug-api.js'
import {
  HOVER_CARD_MAX_HEIGHT,
  HOVER_DELAY_MS,
  HOVER_IDLE,
  debugHoverOwns,
  diagnosticsTouchTarget,
  hoverKeyOf,
  hoverReducer,
  placeHoverCard,
  type HoverCardPlacement,
  type HoverContent,
  type HoverPause,
  type HoverTarget,
} from './hover-model.js'
import { lookupHover, type HoverSyntax } from './language-hover.js'
import { getFileDiagnostics } from './diagnostics-store.js'
import type { EditorLanguageApi } from './editor-language.js'

/** 悬停层 props（由 `CodeEditor` 按文件实例注入）。 */
export interface LanguageHoverLayerProps {
  /** 当前编辑器（坐标换算 / 文档文本都从它来）。 */
  readonly editor: EditorView
  /** runs 提供的通用语言路由面 + 本文件。 */
  readonly language: {
    readonly api: EditorLanguageApi
    readonly sessionId: string
    readonly path: string
  }
  /** 本文件的本地语法（目标识别 / hover 文本拆解）。 */
  readonly syntax: HoverSyntax
  /** runs 提供的调试面：暂停时把悬停让给 JDI。没装 runs 时省略。 */
  readonly debug?:
    | {
        readonly api: EditorDebugApi
        readonly sessionId: string
      }
    | undefined
}

/** 卡片宽度上限（px）。文档类文本 400px 约 50 个字符，再宽就压正文了。 */
const CARD_MAX_WIDTH = 400

/** 卡片与视口边缘的安全距离（px；和 `placeHoverCard` 的默认值同源）。 */
const CARD_MARGIN = 12

/** 卡片内容块（由 `documentationBlocks` 从纯文本行归并出来）。 */
export type HoverDocBlock =
  | { readonly kind: 'paragraph'; readonly text: string }
  | { readonly kind: 'list'; readonly items: readonly string[] }
  | { readonly kind: 'code'; readonly lines: readonly string[] }

/**
 * 把文档注释的纯文本行归并成段落 / 列表 / 代码块。
 *
 * 判定口径（只认语言服务实际给的形状，不做完整 markdown）：
 * - 4 空格或 Tab 缩进 = 代码行（保留原始缩进，输出时去掉公共缩进）；
 * - `* ` / `- ` / `• ` 开头 = 列表项，紧随其后的非空普通行是这一项的折行；
 * - 其余非空行 = 段落，相邻行用空格拼成一段（文档注释按列硬折行）。
 *
 * @param lines - `parseJavaHover` 给出的文档行（空行是段落 / 代码块分隔）。
 * @returns 可直接渲染的块序列。
 */
export function documentationBlocks(lines: readonly string[]): readonly HoverDocBlock[] {
  const blocks: HoverDocBlock[] = []
  let paragraph: string[] = []
  let list: string[] = []
  let code: string[] = []

  const flushParagraph = (): void => {
    if (paragraph.length === 0) return
    blocks.push({ kind: 'paragraph', text: paragraph.join(' ') })
    paragraph = []
  }
  const flushList = (): void => {
    if (list.length === 0) return
    blocks.push({ kind: 'list', items: list })
    list = []
  }
  const flushCode = (): void => {
    if (code.length === 0) return
    while (code.length > 0 && code[code.length - 1]?.trim() === '') code.pop()
    if (code.length > 0) {
      const indents = code
        .filter((line) => line.trim() !== '')
        .map((line) => /^\s*/u.exec(line)?.[0].length ?? 0)
      const base = Math.min(...indents)
      blocks.push({
        kind: 'code',
        lines: code.map((line) => (line.trim() === '' ? '' : line.slice(base))),
      })
    }
    code = []
  }

  for (const raw of lines) {
    const line = raw.replace(/\s+$/u, '')
    const trimmed = line.trim()
    if (trimmed === '') {
      /*
       * 代码示例里的空行是代码的一部分；只有**不在代码块里**的空行才是块分隔。
       * 否则 JDT 的示例会在每个空行处断成多个小代码块。
       */
      if (code.length > 0) {
        code.push('')
        continue
      }
      flushParagraph()
      flushList()
      continue
    }
    if (/^(?: {4}|\t)/u.test(line)) {
      flushParagraph()
      flushList()
      code.push(line)
      continue
    }
    flushCode()
    const bullet = /^[*\-•]\s*(.*)$/u.exec(trimmed)
    if (bullet !== null) {
      const item = bullet[1] ?? ''
      if (item === '') {
        flushParagraph()
        flushList()
        continue
      }
      flushParagraph()
      list.push(item)
      continue
    }
    if (list.length > 0) {
      // 列表项的折行：并回上一项，而不是新起一段。
      list[list.length - 1] = `${list[list.length - 1] ?? ''} ${trimmed}`.trim()
      continue
    }
    paragraph.push(trimmed)
  }
  flushParagraph()
  flushList()
  flushCode()
  return blocks
}

/**
 * 卡片正文（纯展示、无状态；SSR 测试直接渲染它）。
 * @param props.content - 解析好的悬停内容。
 * @returns 卡片正文。
 */
export function HoverBody(props: { readonly content: HoverContent }): ReactNode {
  const { content } = props
  const blocks = documentationBlocks(content.documentation)
  return (
    <div data-language-hover="" className="dsh-files-language-hover-body">
      {content.signature.length > 0 ? (
        <div
          data-language-hover-signature=""
          className={
            blocks.length > 0
              ? 'dsh-files-language-hover-signature is-sectioned'
              : 'dsh-files-language-hover-signature'
          }
        >
          {content.signature.join('\n')}
        </div>
      ) : null}
      {blocks.length > 0 ? (
        <div data-language-hover-documentation="" className="dsh-files-language-hover-doc">
          {blocks.map((block, index) => (
            <HoverDocBlockView key={`${block.kind}:${String(index)}`} block={block} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** 一个内容块。 */
function HoverDocBlockView(props: { readonly block: HoverDocBlock }): ReactNode {
  const { block } = props
  if (block.kind === 'list') {
    return (
      <ul>
        {block.items.map((item, index) => (
          <li key={`item:${String(index)}`}>{item}</li>
        ))}
      </ul>
    )
  }
  if (block.kind === 'code') {
    return (
      <pre className="dsh-files-language-hover-code">
        <code>{block.lines.join('\n')}</code>
      </pre>
    )
  }
  return <p>{block.text}</p>
}

/**
 * 编辑器里的悬停层。
 *
 * 只在有语言服务悬停能力的文件上挂（`CodeEditor` 判定）；没装 runs / 服务不可用时自然安静。
 *
 * @param props - 见 {@link LanguageHoverLayerProps}。
 * @returns portal 到 body 的卡片；没有可显示内容时 null。
 */
export function LanguageHoverLayer(props: LanguageHoverLayerProps): ReactNode {
  const [state, dispatch] = useReducer(hoverReducer, HOVER_IDLE)
  const [placement, setPlacement] = useState<HoverCardPlacement | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)
  /** 最近一次渲染的 state：事件处理器与异步回调读它，避免闭包过期。 */
  const stateRef = useRef(state)
  stateRef.current = state
  /** 当前停在（或正在等）的符号键；`undefined` = 指针不在符号上。 */
  const probedKey = useRef<string | undefined>(undefined)
  /** Esc 收起过的符号：指针没离开它之前不再弹。 */
  const dismissedKey = useRef<string | undefined>(undefined)
  /** 悬停延迟定时器。 */
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  /** 请求代次：每次重新探测 / 收起都 +1，迟到的结果直接丢掉。 */
  const sequence = useRef(0)
  /** 最近的指针位置（卡片锚在这里；指针移出编辑器后不更新，但那时卡片已收起）。 */
  const pointer = useRef<{ x: number; y: number } | undefined>(undefined)
  /** 指针离开编辑器后的收卡缓冲：够把鼠标移进卡片（选中 / 滚动文档）。 */
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const { editor, language, syntax, debug } = props

  /** 取消"离开编辑器 → 收卡"的缓冲。 */
  const cancelLeave = (): void => {
    if (leaveTimer.current === undefined) return
    clearTimeout(leaveTimer.current)
    leaveTimer.current = undefined
  }

  /** 清掉悬停延迟定时器。 */
  const clearTimer = (): void => {
    if (timer.current === undefined) return
    clearTimeout(timer.current)
    timer.current = undefined
  }

  /** 作废正在等的请求与定时器。 */
  const cancelPending = (): void => {
    sequence.current += 1
    clearTimer()
    probedKey.current = undefined
  }

  /** 立即收起（Esc / 移出 / 滚动 / 输入共用）。 */
  const dismiss = (): void => {
    cancelLeave()
    cancelPending()
    if (stateRef.current.phase !== 'idle') dispatch({ type: 'dismiss' })
  }

  /**
   * 指针离开当前符号时"缓一下"再做下一步（收卡或切到新符号）。
   *
   * 卡片就在指针右下方，用户会先把鼠标移进卡片再选中 / 滚动文档；如果指针
   * 一离开符号就立刻收卡，鼠标永远够不到卡片（实测：跨过 14px 的缝就没了，
   * 而且路上常常会经过别的 token）。给 260ms 的桥接时间，卡片收到
   * pointerenter 会取消这次动作；停在别的词上超过 260ms 才切换。
   *
   * @param action - 到点后要执行的动作。
   */
  const scheduleSoft = (action: () => void): void => {
    cancelLeave()
    leaveTimer.current = setTimeout(() => {
      leaveTimer.current = undefined
      action()
    }, 260)
  }

  /** 卡片开着时软收；没有卡片时立刻收（取消在途请求）。 */
  const softDismiss = (): void => {
    if (stateRef.current.phase === 'visible') scheduleSoft(dismiss)
    else dismiss()
  }

  useEffect(() => {
    const view = editor
    const { api, sessionId, path } = language
    const debugApi = debug?.api
    const debugSession = debug?.sessionId

    /** 当前暂停位置；没装调试面 / 没暂停时 undefined。 */
    const pausedNow = (): HoverPause | undefined => {
      if (debugApi === undefined || debugSession === undefined) return undefined
      return debugApi.paused(debugSession)
    }

    /**
     * 真正问一次悬停信息，成功且仍然有效时显示卡片。
     * @param requestSequence - 发请求时的代次。
     * @param key - 符号键。
     * @param target - 符号位置。
     */
    const request = async (requestSequence: number, key: string, target: HoverTarget): Promise<void> => {
      const content = await lookupHover(api, { sessionId, path, target, paused: pausedNow() }, syntax)
      if (requestSequence !== sequence.current) return
      if (!view.dom.isConnected) return
      // 异步期间用户可能已经点了「继续」：再确认一次 JDI 没有接管这一行。
      if (debugHoverOwns({ paused: pausedNow(), path, line: target.line })) return
      // 诊断可能在这 300ms 里到达：有波浪线就让给诊断悬停卡。
      const doc = view.state.doc
      if (target.from > doc.length) return
      if (diagnosticsTouchTarget(target, getFileDiagnostics(sessionId, path), doc.lineAt(target.from).text)) return
      if (content === undefined) {
        if (stateRef.current.phase === 'pending') dispatch({ type: 'dismiss' })
        return
      }
      const at = pointer.current
      if (at === undefined) return
      dispatch({
        type: 'loaded',
        key,
        target,
        // 锚在指针上：`placeHoverCard` 会往右下让出 14px，不压住这个符号。
        anchor: { left: at.x, top: at.y },
        content,
      })
    }

    /**
     * 对一个符号开始 300ms 等待并请求。
     *
     * 卡片已经开着时**不立刻**换：`onPointerMove` 会先给 260ms 桥接时间
     * （见 `scheduleSoft`），到点才调这里；那时卡片才收起。
     *
     * @param target - 指针下的符号。
     */
    const beginProbe = (target: HoverTarget): void => {
      const key = hoverKeyOf(target)
      if (probedKey.current === key) return
      probedKey.current = key
      dispatch({ type: 'probe', target })
      clearTimer()
      const requestSequence = ++sequence.current
      timer.current = setTimeout(() => {
        timer.current = undefined
        void request(requestSequence, key, target)
      }, HOVER_DELAY_MS)
    }

    /** 指针移动：识别符号 → 重置延迟 → 到点请求。 */
    const onPointerMove = (event: PointerEvent): void => {
      cancelLeave()
      if (event.buttons !== 0 || event.pointerType === 'touch') {
        dismissedKey.current = undefined
        dismiss()
        return
      }
      if (!view.dom.isConnected) return
      const eventTarget = event.target
      if (!(eventTarget instanceof Node) || !view.contentDOM.contains(eventTarget)) {
        // 离开正文（行号 / gutter / 折叠列）：作废在途请求，别让迟到的结果把卡
        // 弹在 gutter 的鼠标位置上。
        dismissedKey.current = undefined
        if (probedKey.current !== undefined) softDismiss()
        return
      }
      // 只在正文里记录指针：卡片锚在"最近一次停在代码上的位置"。
      pointer.current = { x: event.clientX, y: event.clientY }
      const position = view.posAtCoords({ x: event.clientX, y: event.clientY })
      if (position === null) {
        dismissedKey.current = undefined
        if (probedKey.current !== undefined) softDismiss()
        return
      }
      const docLine = view.state.doc.lineAt(position)
      const target = syntax.hoverTargetAt(docLine.from, docLine.number - 1, docLine.text, position - docLine.from)
      if (target === undefined) {
        dismissedKey.current = undefined
        if (probedKey.current !== undefined) softDismiss()
        return
      }
      const key = hoverKeyOf(target)
      // 有诊断（波浪线）的词只留诊断悬停卡，不再弹语言提示卡。
      if (diagnosticsTouchTarget(target, getFileDiagnostics(sessionId, path), docLine.text)) {
        dismissedKey.current = undefined
        if (probedKey.current !== undefined) softDismiss()
        return
      }
      if (debugHoverOwns({ paused: pausedNow(), path, line: target.line })) {
        dismissedKey.current = undefined
        if (probedKey.current !== undefined) softDismiss()
        return
      }
      const suppressed = dismissedKey.current
      if (suppressed !== undefined) {
        if (suppressed === key) return
        dismissedKey.current = undefined
      }
      const active = stateRef.current
      if (active.phase === 'visible' && active.key === key) return
      if (active.phase === 'visible') {
        /*
         * 已经从旧符号移到新符号，但旧卡先留着：用户可能是在往卡片上移。
         * 260ms 内没进卡片、也没回到旧符号，再切到新符号。
         */
        scheduleSoft(() => beginProbe(target))
        return
      }
      beginProbe(target)
    }

    /**
     * 指针离开编辑器：稍等一下再收卡。
     *
     * 卡片就在指针旁边，用户很可能把鼠标移进去选中 / 滚动文档。立刻收卡会让
     * 卡"碰不到"；给 140ms 缓冲，卡片自己收到 pointerenter 时会取消它。
     */
    const onPointerLeave = (event: PointerEvent): void => {
      const related = event.relatedTarget
      if (related instanceof Node && cardRef.current?.contains(related)) return
      if (stateRef.current.phase === 'visible') scheduleSoft(dismiss)
      else dismiss()
    }

    /** 卡片内部的滚动不算"编辑器滚动"；编辑器 / 页面滚动才收卡。 */
    const onScroll = (event: Event): void => {
      if (event.target instanceof Node && cardRef.current?.contains(event.target)) return
      dismiss()
    }

    /** 在卡片里按下（选中文字）不收卡；其它位置按下就收。 */
    const onDocumentPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && cardRef.current?.contains(event.target)) return
      dismiss()
    }

    /** 键盘：Esc 收卡并暂时压制同一个符号；其他键直接收卡。 */
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && probedKey.current !== undefined && stateRef.current.phase !== 'idle') {
        dismissedKey.current = probedKey.current
      }
      dismiss()
    }

    /** 滚动 / 缩放 / 失焦 / 鼠标移出编辑器：位置已经不可信，收起。 */
    const onGeometryChange = (): void => {
      dismissedKey.current = undefined
      dismiss()
    }

    view.dom.addEventListener('pointermove', onPointerMove)
    view.dom.addEventListener('pointerleave', onPointerLeave)
    view.dom.addEventListener('pointerdown', onGeometryChange)
    view.dom.addEventListener('keydown', onKeyDown)
    view.scrollDOM.addEventListener('scroll', onScroll, { capture: true, passive: true })
    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    window.addEventListener('resize', onGeometryChange)
    window.addEventListener('blur', onGeometryChange)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('pointerdown', onDocumentPointerDown, true)

    return () => {
      sequence.current += 1
      clearTimer()
      cancelLeave()
      view.dom.removeEventListener('pointermove', onPointerMove)
      view.dom.removeEventListener('pointerleave', onPointerLeave)
      view.dom.removeEventListener('pointerdown', onGeometryChange)
      view.dom.removeEventListener('keydown', onKeyDown)
      view.scrollDOM.removeEventListener('scroll', onScroll, { capture: true })
      window.removeEventListener('scroll', onScroll, { capture: true })
      window.removeEventListener('resize', onGeometryChange)
      window.removeEventListener('blur', onGeometryChange)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('pointerdown', onDocumentPointerDown, true)
      dispatch({ type: 'dismiss' })
    }
    // 依赖按**值**列（props 里的对象每次渲染都是新的，按对象会每帧重装监听）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, language.api, language.sessionId, language.path, syntax, debug?.api, debug?.sessionId])

  const visible = state.phase === 'visible' ? state : undefined

  /*
   * 初始先按 maxHeight 量一次，再按真实宽高算落位。用 layout effect：在浏览器
   * 绘制前完成，不会出现"先闪到 0,0 再跳过去"。
   */
  useLayoutEffect(() => {
    if (visible === undefined) {
      setPlacement(null)
      return
    }
    const card = cardRef.current
    if (card === null || typeof window === 'undefined') return
    /*
     * 量**内容自然高度**，而不是当前被 maxHeight 裁过的 offsetHeight：否则从一条
     * 签名 hover 换到一整段文档时，卡片会一直停留在上一条的矮高度。
     * 临时摘掉 maxHeight 再量，layout effect 里做不会让用户看到闪动。
     */
    const previousMaxHeight = card.style.maxHeight
    card.style.maxHeight = 'none'
    const naturalHeight = Math.min(card.offsetHeight, HOVER_CARD_MAX_HEIGHT)
    card.style.maxHeight = previousMaxHeight
    setPlacement(
      placeHoverCard({
        anchor: visible.anchor,
        size: { width: card.offsetWidth, height: naturalHeight },
        viewport: { width: window.innerWidth, height: window.innerHeight },
      }),
    )
  }, [visible])

  /*
   * 文档区真的溢出时才画底部渐隐：否则签名-only 的短卡片也会被一层渐变盖住
   * 最后一行。滚动条在 macOS 上默认不可见，渐隐是"下面还有内容"的唯一提示。
   */
  useLayoutEffect(() => {
    const card = cardRef.current
    if (card === null) return
    const docs = card.querySelector<HTMLElement>('[data-language-hover-documentation]')
    card.toggleAttribute(
      'data-scrollable',
      docs !== null && docs.scrollHeight > docs.clientHeight + 1,
    )
  }, [visible, placement])

  if (visible === undefined || typeof document === 'undefined') return null
  const windowWidth = typeof window === 'undefined' ? CARD_MAX_WIDTH + CARD_MARGIN * 2 : window.innerWidth
  const cardWidth = Math.max(0, Math.min(CARD_MAX_WIDTH, windowWidth - CARD_MARGIN * 2))
  return createPortal(
    <div
      ref={cardRef}
      className="dsh-files-language-hover-card"
      data-language-hover-card=""
      role="tooltip"
      style={{
        left: placement?.left ?? -32000,
        top: placement?.top ?? -32000,
        width: cardWidth,
        maxHeight: placement?.maxHeight ?? HOVER_CARD_MAX_HEIGHT,
        visibility: placement === null ? 'hidden' : 'visible',
      }}
      onPointerEnter={cancelLeave}
      onPointerLeave={dismiss}
    >
      <HoverBody content={visible.content} />
    </div>,
    document.body,
  )
}
