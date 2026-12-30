/**
 * 会话内容区里的 diff 页签（需求三：diff 展示放到与 AI 交互的内容区域）。
 *
 * ## 交互对齐 VSCode 的预览编辑器
 *
 * 右侧源代码管理里点一个文件 → 内容区出现一个**以文件名命名**的页签（可关闭），
 * 里面是这个文件的 diff。再点另一个文件，**换的是同一个页签**（不越开越多），
 * 关掉之后再点才重新开。页签的注册/改名/注销都在 `scm/state.ts` 里，
 * 这里只负责渲染。
 *
 * ## 正文复用平台的 `DiffBlock`
 *
 * 对话里工具改文件时看到的就是它 —— 同一份改动在两处长得一样。
 * 自己画的那套（行号、内联/并排、折行开关、逐块暂存按钮、跨仓库文件栏）
 * 按用户要求删掉了："你现在那个太复杂了"。
 *
 * 换文件的入口就是**右侧源代码管理里的文件列表**（VSCode 也是这样）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  Button,
  DiffBlock,
  FileTypeIcon,
  IconCloseOutlineRegular,
  IconCompareSplitOutlineRegular,
  IconCopyOutlineRegular,
  IconRefreshOutlineRegular,
  IconWarningTriangleOutlineRegular,
  IconWrapLinesOutlineRegular,
  Tag,
  type DiffBlockLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { GitFileDiff } from '../../contract.js'
import { gitClient } from '../remote.js'
import { closeDiffTarget, diffTabName, useScmState, type DiffTarget } from './state.js'
import { copyText, diffToText, toDiffHunks } from './diff-view.js'
import { openPlatformPreview, workspacePathOf } from './platform-file.js'
import { readOfficialFileDiff } from './official-diff.js'
import { SplitDiff } from './split-diff.js'
import { isOneSidedDiff } from './split-model.js'
import { IconAction, ScmStyles, Spinner, splitPath } from './ui.js'
import { t } from '../locale/index.js'

/**
 * 平台页签条的选择器：**平台内部 DOM**，只在这一个文件里出现（改平台版本时先看这里）。
 */
const TAB_STRIP = '[data-conversation-tabs]'

/**
 * 找到平台上**我们那个 diff 页签**的 DOM 节点（× 要插进它里面）。
 *
 * ★ 为什么是查 DOM：`conversation.view` 的页签条是平台自己渲染的
 *   `tabs.map((tab) => <button role="tab">{tab.label}</button>)` ——
 *   既没有槽位，`ViewTab` 上也只有一个字符串 `label`，插件没有别的入口。
 *   用户要的是 VSCode 编辑器页签那种「名字 + ×」：「我想要你的关闭图标是
 *   放在红框位置呀」（红框就画在页签名右边）。
 *
 * ⚠️ 这是**平台内部 DOM**（`data-conversation-tabs`）。平台改了这里就会找不到 ——
 *   那时返回 null，调用方把 × 退回画在自己的标题栏里（见 `DiffPanelBody`）。
 *
 * @returns 页签名与当前一致的那个 `<button role="tab">`；找不到给 null。
 */
function findDiffTabHost(): HTMLElement | null {
  const label = diffTabName()
  const tabs = document.querySelectorAll<HTMLElement>(`${TAB_STRIP} [role="tab"]`)
  return Array.from(tabs).find((tab) => (tab.textContent ?? '').trim() === label) ?? null
}

/**
 * 把平台那个页签按钮改成**一行**：页签名 + 我们插进去的 ×。
 *
 * ## 为什么非改不可（0.2.2 的回归）
 *
 * 0.2.1 的页签条 DOM 是：
 *
 * ```jsx
 * <button role="tab">index.ts<button class="dsh-scm-tab-close">×</button></button>
 * ```
 *
 * 名字是**裸文本节点**，× 是行内元素 —— 两个行内盒自然排在同一行，
 * 只靠 `.dsh-scm-tab-close { vertical-align: top }` 对齐就够了。
 *
 * 0.2.2 把名字包进了 `<span class="…tabLabel">`，而平台的样式是
 * `.tabLabel { display: block; max-width: 88px; overflow: hidden }`：
 * 块级盒后面跟一个行内盒，浏览器只能把 × **折到第二行** ——
 * 页签被撑成两行高，× 居中吊在文件名下面（用户截图）。
 *
 * ## 为什么用**行内样式**，而不是再加一条 CSS
 *
 * 页签是平台的节点，它的布局由平台的 CSS Module 说了算；我们那些样式表
 * （`ScmStyles`、`marker.ts` 注入的 `<style>`）都是**旁观者**，靠选择器权重
 * 和插入顺序抢赢 —— 平台改一次结构就可能再次失效（这次就是这样）。
 *
 * 行内样式权重最高、且不依赖 `:has()` / 样式表加载顺序；平台重渲染时
 * React 不会去动它（`style` 不在平台的 props 里）。代价是"改了平台的节点"，
 * 所以返回的函数必须把原来的 `style` 原样还回去 —— 摘掉 × 时页签要恢复原状。
 *
 * @param host - 平台渲染的 `<button role="tab">`。
 * @returns 还原函数（幂等调用无害）。
 */
function adoptTabRow(host: HTMLElement): () => void {
  const previous = host.getAttribute('style')
  host.style.display = 'inline-flex'
  host.style.alignItems = 'center'
  return () => {
    if (host.isConnected !== true) return
    if (previous === null) host.removeAttribute('style')
    else host.setAttribute('style', previous)
  }
}

/**
 * × 的图形：**照抄**平台 `IconCloseOutlineRegular` 的 14px 版本
 * （viewBox 16、stroke-width 1、两条对角线），这样它和平台别处的 × 一模一样。
 * 抄字符串是因为这个按钮不走 React（见 `useDiffTabClose`），拿不到那个组件。
 */
const CLOSE_GLYPH =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" stroke-width="1">' +
  '<path d="M2.5 2.5L13.5 13.5" stroke="currentColor"></path>' +
  '<path d="M13.5 2.5L2.5 13.5" stroke="currentColor"></path>' +
  '</svg>'

/**
 * 把 × **用原生 DOM** 插进平台那个页签里，紧挨着页签名（VSCode 的编辑器页签）。
 *
 * ⚠️ 为什么**不用 portal**（踩过）：页签节点是平台的，换文件时视图要
 *   注销再注册、节点会被整个换掉。portal 的 container 一换，React 的 DOM 账本
 *   就对不上，实测直接炸 `NotFoundError: Failed to execute 'removeChild'`，
 *   而且崩的是整个 `conversation.session` 槽位 —— 页面还在、diff 区空了。
 *   原生 DOM 没有这层耦合：自己挂、自己摘，谁换节点都不影响。
 *
 * ⚠️ 两层嵌套的按钮（页签自己是 `button`）在 HTML 里不合法，但这是 DOM 拼出来的、
 *   浏览器不会拆。点击也**不会**连带切页签：原生 `stopPropagation` 发生在平台那个
 *   React 根监听器之前，它根本收不到这次点击。
 *
 * ⚠️ 这是**平台内部 DOM**（`data-conversation-tabs`）。平台改了这里就找不到 ——
 *   那时返回 false，调用方把 × 退回画在自己的标题栏里（别让用户关不掉）。
 *
 * @param onClose - 点 × 时做什么（关页签 + 清目标）。
 * @returns × 是否已经插进平台页签；false = 用回退的标题栏 ×。
 */
function useDiffTabClose(onClose: () => void): boolean {
  const [attached, setAttached] = useState(() => findDiffTabHost() !== null)
  // onClose 是模块级函数，这里只是防止调用方哪天传了个新引用进来导致重挂
  const close = useRef(onClose)
  close.current = onClose

  useEffect(() => {
    let host: HTMLElement | null = null
    let button: HTMLButtonElement | undefined
    /** 我们改过页签按钮的行内样式，摘 × 时要还回去（见 `adoptTabRow`）。 */
    let restoreRow: (() => void) | undefined

    const detach = (): void => {
      button?.remove()
      button = undefined
      restoreRow?.()
      restoreRow = undefined
      host = null
    }

    const attach = (): void => {
      const next = findDiffTabHost()
      if (next === host) {
        // 节点没变，但语言可能换了：文案就地刷新一下
        if (button !== undefined) {
          const text = t('diff.closeTab')
          button.title = text
          button.setAttribute('aria-label', text)
        }
        return
      }
      detach()
      host = next
      if (host === null) {
        setAttached(false)
        return
      }
      const el = document.createElement('button')
      el.type = 'button'
      el.className = 'dsh-scm-tab-close'
      el.setAttribute('data-scm-close', '')
      el.innerHTML = CLOSE_GLYPH
      const onClick = (event: MouseEvent): void => {
        event.stopPropagation()
        close.current()
      }
      el.addEventListener('click', onClick)
      const text = t('diff.closeTab')
      el.title = text
      el.setAttribute('aria-label', text)
      host.appendChild(el)
      /*
       * ★ 0.2.2 起页签名是块级 `<span class="…tabLabel">`，× 会被折到第二行
       *   （见 `adoptTabRow` 的长注释）。改平台的按钮而不是改我们自己的样式，
       *   是因为折行发生在**父元素**的排版里，子元素的样式救不回来。
       */
      restoreRow = adoptTabRow(host)
      button = el
      setAttached(true)
    }

    attach()
    /*
     * 页签条是平台渲染的、节点会被换掉（换文件是注销再注册），所以盯着 body 的子树。
     *
     * ⚠️ 但**不能**每条变更都重新找一遍：AI 在跑的时候，会话正文每毫秒都在变
     *    （流式输出、工具卡片），body 子树一秒钟能有几百批变更。这里先筛一遍
     *    —— 只有"动到页签条"的变更才值得重新找（页签条被换掉时，新节点在
     *    addedNodes 里，所以也要看新增/删除的节点）。
     */
    const touchesTabs = (records: MutationRecord[]): boolean =>
      records.some((record) => {
        const target = record.target instanceof Element ? record.target : record.target.parentElement
        if (target !== null && (target.matches(TAB_STRIP) || target.closest(TAB_STRIP) !== null)) return true
        return Array.from(record.addedNodes)
          .concat(Array.from(record.removedNodes))
          .some((node) => node instanceof Element && (node.matches(TAB_STRIP) || node.querySelector(TAB_STRIP) !== null))
      })
    const observer = new MutationObserver((records) => {
      if (touchesTabs(records)) attach()
    })
    observer.observe(document.body, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      detach()
    }
  }, [])

  return attached
}

/**
 * diff 视图占着内容区时挂在 `<html>` 上的类：用来收起底部的对话输入框。
 *
 * 用户 2026-11-08："把 diff 的时候，那个对话框隐藏吧"（截图红框圈着输入框）。
 *
 * 为什么是"藏"而不是"不渲染"：平台的 `conversation.composer` 链式槽在**渲染期**
 * 求值、永远慢一帧（这条踩坑记录在 files 插件的 marker.ts 里，同一个宿主行为）。
 * 宿主在输入框座位上挂了 ResizeObserver，`display: none` 之后内容区会自动长回来。
 */
const VIEW_ACTIVE_CLASS = 'dsh-scm-view-active'

/** diff 区底部与窗口底之间留的呼吸（像素）。 */
const FIT_BOTTOM_GAP = 10

/**
 * 切换"diff 视图占着内容区"的标记。
 *
 * @param active - 当前是不是 diff 视图。
 */
function setDiffViewActive(active: boolean): void {
  if (typeof document === 'undefined') return
  document.documentElement.classList.toggle(VIEW_ACTIVE_CLASS, active)
}

/**
 * 把 diff 面板定高成"窗口里剩下的高度"，让滚动发生在面板**内部**。
 *
 * 用户两轮要求连起来看："把文件放在这个窗口里面"、"底部滚动条要可以看到，
 * 不是滑到最低下次出来"。不定高的话，两半的高度等于整份 diff 的内容高度，
 * 横向滚动条被推到内容最底部 —— 要滚到底才看得见。
 *
 * 定高之后：
 * - 两半各自 `height:100%`、内部纵向滚动（组件里同步 scrollTop）；
 * - 横向滚动条贴在**窗口底部**，一直可见；
 * - 输入框此时已经被 `VIEW_ACTIVE_CLASS` 收掉，所以可用高度不用再减它。
 *
 * 窗口尺寸变化时重算；另外在挂载后补两次（下一帧 + 120ms）—— 输入框让出空间
 * 和字体/布局稳定都可能晚一帧。
 *
 * @param ref - `.dsh-scm-diff` 根节点。
 */
function useFitWindow(ref: RefObject<HTMLDivElement | null>): void {
  useEffect(() => {
    const el = ref.current
    if (el === null) return
    let frame = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const fit = (): void => {
      frame = 0
      const top = el.getBoundingClientRect().top
      const height = window.innerHeight - top - FIT_BOTTOM_GAP
      el.style.height = `${String(Math.max(240, Math.round(height)))}px`
    }
    const schedule = (): void => {
      if (frame !== 0) return
      frame = requestAnimationFrame(fit)
    }
    // 先收起输入框，再量高度（下一帧量，确保座位已经让出空间）。
    setDiffViewActive(true)
    schedule()
    timer = setTimeout(schedule, 120)
    window.addEventListener('resize', schedule)
    return () => {
      window.removeEventListener('resize', schedule)
      if (frame !== 0) cancelAnimationFrame(frame)
      if (timer !== undefined) clearTimeout(timer)
      setDiffViewActive(false)
    }
  }, [ref])
}

/** 会话内容区里的 diff 页签（`conversation.view` 槽，session 作用域）。 */
export function ConversationDiffView({ sessionId }: { sessionId: string }): ReactNode {
  const state = useScmState()
  /*
   * diff 占着内容区时：收起输入框 + 把面板定高到窗口剩余高度（底部横向滚动条才可见）。
   * 这两个动作在同一个 effect 里，见 `useFitWindow`。
   */
  const rootRef = useRef<HTMLDivElement>(null)
  useFitWindow(rootRef)
  /*
   * ⚠️ target 必须是**稳定引用**（别写成内联的 { ...state.target, sessionId }）。
   *
   * 内联写法每次渲染都造一个新对象 → `DiffPanelBody` 里 `load` 的 useCallback 依赖它
   * → 每次渲染都换一个新函数 → "换文件/换提交才重新拉" 的那个 effect 每次都重跑。
   * 空闲时没人重渲染，看不出来；**AI 一跑**就不一样了：平台在流式输出时不停重渲染，
   * SCM 摘要也在不停更新（AI 正在改文件）→ 父组件一渲染就重新拉一次 diff
   * → diff 页签一直"清空 → 转圈 → 重画"（用户："ai在跑的时候，diff预览页面就会一直刷新"）。
   *
   * useMemo 之后：只有**真的换了文件/提交**（state.target 换引用）才会重新拉。
   */
  const target = useMemo(
    () => (state.target === undefined ? undefined : { ...state.target, sessionId }),
    [state.target, sessionId],
  )
  return (
    <div ref={rootRef} className="dsh-scm-diff" data-scm-conversation-diff="">
      <ScmStyles />
      <DiffPanelBody
        // target 里记的是**打开它的那个会话**；当前页签的会话才是权威
        // （用户可能在 A 会话点了文件，然后切到 B 会话的页签）。
        target={target}
        sessionId={sessionId}
      />
    </div>
  )
}

/** 中间 diff 的两种摆法：官方变更视图那种左右对比，或平台 `DiffBlock` 的单栏。 */
type DiffLayout = 'split' | 'inline'

/** 记住上次选的摆法（和官方变更视图一样，"看过一次就按我的来"）。 */
const LAYOUT_STORAGE_KEY = 'dsh-devtools-git:diff-layout'

/** 记住两栏模式下的折行开关。 */
const WRAP_STORAGE_KEY = 'dsh-devtools-git:diff-wrap'

/**
 * 读上次选的摆法。
 *
 * ⚠️ 隐私模式 / 禁 cookie 时 `localStorage` 会抛 —— 读取失败就当没存过（默认左右对比），
 *    不能因此让面板打不开。
 * @returns 摆法。
 */
function readStoredLayout(): DiffLayout {
  try {
    return globalThis.localStorage?.getItem(LAYOUT_STORAGE_KEY) === 'inline' ? 'inline' : 'split'
  } catch {
    return 'split'
  }
}

/**
 * 记住摆法（写失败不影响当前操作）。
 * @param value - 摆法。
 */
function storeLayout(value: DiffLayout): void {
  try {
    globalThis.localStorage?.setItem(LAYOUT_STORAGE_KEY, value)
  } catch {
    // 存不了就算了：本次会话照样生效。
  }
}

/**
 * 读两栏模式的折行开关（默认不折，和官方变更视图一致）。
 * @returns 是否折行。
 */
function readStoredWrap(): boolean {
  try {
    return globalThis.localStorage?.getItem(WRAP_STORAGE_KEY) === 'wrap'
  } catch {
    return false
  }
}

/**
 * 记住折行开关。
 * @param value - 是否折行。
 */
function storeWrap(value: boolean): void {
  try {
    globalThis.localStorage?.setItem(WRAP_STORAGE_KEY, value ? 'wrap' : 'nowrap')
  } catch {
    // 同上。
  }
}

/**
 * 面板主体：一行标题 + 平台 `DiffBlock`。
 *
 * 没有任何自绘的 diff 控件 —— 内联/并排切换、折行开关、逐块暂存都删掉了
 * （用户："你现在那个太复杂了"）。这里只保留"这个文件是什么状态"和
 * "复制/刷新/关闭"这几件事。
 *
 * ## 数据来源：官方优先，自研保底（2026-11-07）
 *
 * 新版 DSH 自带「代码审查和变更」（forge）插件，它算本地改动的宿主 Remote
 * （`remote.forgePanel.localDiff`）是公开的 —— 中间预览优先用**官方算好的**
 * 那份 diff，渲染仍然交给平台官方 `DiffBlock`，所以同一份改动在官方面板和我们
 * 这里算出来、画出来都一致。
 *
 * 官方不可用（老版本 DSH / 没启用 forge 套件）或这次读不出来时，退回本插件
 * 自己的 `remote.git.diff` —— 也就是原来的行为。用户在 2026-11-07 明确要求：
 * "我自己的也先不要删除，作为保底（因为老用户可能没有升级）"。
 * 细节与边界在 `official-diff.ts` 的文件头里。
 */
function DiffPanelBody({ target, sessionId }: { target: DiffTarget | undefined; sessionId?: string }): ReactNode {
  const client = gitClient()
  const [diff, setDiff] = useState<GitFileDiff>()
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [copied, setCopied] = useState(false)
  /** 这一份 diff 是谁算的：官方 forge（`official`）还是自研（`own`）。标题栏拿它出「官方」角标。 */
  const [source, setSource] = useState<'official' | 'own'>()
  /** 左右对比 / 单栏。默认左右对比 —— 用户要的就是"2 个区域对比"那个效果。 */
  const [layout, setLayout] = useState<DiffLayout>(readStoredLayout)
  /** 两栏模式下长行折不折。 */
  const [wrap, setWrap] = useState<boolean>(readStoredWrap)
  /** 二进制文件那条路上"用平台预览打开"的回执。 */
  const [previewHint, setPreviewHint] = useState<string>()
  /** × 已经插进平台页签了吗；没有就把 × 画回自己的标题栏。 */
  const tabCloseInTab = useDiffTabClose(closeDiffTarget)
  /**
   * 请求代号：换文件 / 点刷新 / 官方数据晚到时，只有**最后一次**请求能写状态。
   *
   * 官方那条路比自研多一次跨进程往返，慢一步回来把新文件的 diff 覆盖成旧文件的，
   * 就是"我点 B 却看到 A"——之前自研那条路也是一样的问题，顺手一起收掉。
   */
  const requestSeq = useRef(0)
  /** 官方那次读取的取消信号（换文件 / 卸载时中止，别让旧请求继续跑）。 */
  const abortRef = useRef<AbortController | undefined>(undefined)

  /*
   * ⚠️ 依赖只列**真正决定这次请求**的原始值，别写 [client, target]。
   *
   * 依赖里带对象引用的话，只要哪天上游漏了个新对象进来（见 ConversationDiffView
   * 那段注释：内联 { ...target } 就是这么把 diff 变成"一直刷新"的），
   * 每次渲染都会换一个新 load → 下面那个 effect 每次都重跑 → 重新拉一遍 diff。
   * 列原始值的话，哪怕对象换了新壳，只要文件/提交没变就不会重拉。
   */
  const load = useCallback(() => {
    if (client === undefined || target === undefined) return
    const seq = requestSeq.current + 1
    requestSeq.current = seq
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setLoading(true)
    setError(undefined)

    /** 只有最后一次请求能落状态。 */
    const settle = (apply: () => void): void => {
      if (seq !== requestSeq.current) return
      setLoading(false)
      apply()
    }

    /*
     * 保底那条路：自研的 `remote.git.diff`（和 0.2.1 之前完全一样）。
     *
     * 提交模式（提交图里点开的历史版本）和工作区模式只差这一个调用 —— 官方没有
     * "某个历史提交的某个文件"这种 scope，所以提交模式**直接**走这里。
     */
    const fallback = (): void => {
      const request =
        target.commit === undefined
          ? client.git.diff(target.sessionId, target.repo, target.path, target.staged)
          : client.git.commitDiff(target.sessionId, target.repo, target.commit, target.path)
      request.then(
        (result) =>
          settle(() => {
            if (result.ok) {
              setDiff(result.value)
              setSource('own')
            } else {
              setError(JSON.stringify(result.error))
            }
          }),
        (cause: unknown) => {
          settle(() => {
            setError(String(cause))
          })
        },
      )
    }

    // ① 官方优先。读不到（官方不在 / 这个文件官方表达不了）就落到 ②。
    void readOfficialFileDiff({
      sessionId: target.sessionId,
      repo: target.repo,
      path: target.path,
      staged: target.staged,
      ...(target.commit === undefined ? {} : { commit: target.commit }),
      signal: controller.signal,
    }).then(
      (official) => {
        if (seq !== requestSeq.current) return
        if (official === undefined) {
          fallback()
          return
        }
        settle(() => {
          setDiff(official)
          setSource('official')
        })
      },
      () => {
        // 官方那边炸了也**不能**让面板空着：退回自研，用户至少还能看 diff。
        if (seq === requestSeq.current) fallback()
      },
    )
  }, [client, target?.sessionId, target?.repo, target?.path, target?.staged, target?.commit])

  // `seq` 也在依赖里：再点一次同一个文件也要重新拉（用户点它就是想要最新的）。
  useEffect(() => {
    setDiff(undefined)
    setSource(undefined)
    // 换了文件/提交，上一句"已打开预览"的回执就该消失（不然它挂在新文件下面）
    setPreviewHint(undefined)
    load()
  }, [load, target?.seq, target?.path, target?.staged, target?.repo, target?.commit])

  // 页签关掉 / 组件卸载：把还在飞的官方读取掐掉。
  useEffect(
    () => () => {
      abortRef.current?.abort()
    },
    [],
  )

  const hunks = useMemo(() => (diff === undefined ? [] : toDiffHunks(diff)), [diff])
  const labels = useMemo(() => diffLabels(), [])
  /**
   * 纯新增 / 纯删除的文件（新文件、删掉的文件）：两栏有一边永远空着，
   * 官方变更视图对这类固定单栏。用户 2026-11-07："新文件应该都是单栏展示
   * （切换单栏和双栏对它也没用，官方就这样的）"。
   */
  const oneSided = useMemo(() => (diff === undefined ? false : isOneSidedDiff(diff.hunks)), [diff])
  /** 实际摆法：纯一侧改动固定单栏，其余按用户上次选择。 */
  const shownLayout: DiffLayout = oneSided ? 'inline' : layout

  if (target === undefined) {
    return (
      <div className="dsh-scm-empty" data-scm-diff-hint="">
        <div>{t('diff.fileOpenYet')}</div>
        <div style={{ color: 'var(--dsw-alias-label-tertiary)' }}>
          {t('diff.pickFileUnder')}
        </div>
      </div>
    )
  }

  const { name, dir } = splitPath(target.path)
  return (
    <>
      {/* ── 标题栏：文件名 + 目录 + 状态 + 动作 ── */}
      <div className="dsh-scm-diff-head">
        <span className="dsh-scm-file-icon">
          <FileTypeIcon path={target.path} size={14} />
        </span>
        <span className="dsh-scm-name" data-scm-diff-path={target.path}>
          {name}
        </span>
        {/* × 长在平台的页签里（VSCode 那种「名字 + ×」）；插不进去才退回这里。 */}
        {tabCloseInTab ? null : (
          <IconAction
            label={t('diff.closeTab')}
            icon={<IconCloseOutlineRegular size={16} />}
            testId="data-scm-close"
            onClick={closeDiffTarget}
          />
        )}
        <span className="dsh-scm-dir" title={target.path}>
          {dir === '' ? target.repoName : dir.replace(/\/$/, '')}
        </span>
        {target.commit === undefined ? (
          <Tag tone={target.staged ? 'info' : 'neutral'}>{target.staged ? t('diff.staged') : t('diff.workingTree')}</Tag>
        ) : (
          // ⚠️ 平台 Tag 只认 tone/className/children（多余的 props 不落到 DOM 上），
          //    所以探针钩子挂在外面这层 span 上。
          <span data-scm-diff-commit={target.commitShort ?? target.commit}>
            <Tag tone="info">{target.commitShort ?? target.commit.slice(0, 7)}</Tag>
          </span>
        )}
        {source === 'official' ? (
          // 角标让用户一眼看出这份 diff 是官方插件算的（也就是"用官方的那套"）。
          // ⚠️ 平台 Tag 只认 tone/className/children，探针钩子挂在外面这层 span 上。
          <span data-scm-diff-official="" title={t('diff.officialSourceHint')}>
            <Tag tone="neutral">{t('diff.officialSource')}</Tag>
          </span>
        ) : null}
        {diff === undefined ? null : (
          <span className="dsh-scm-kbd" data-scm-diff-totals="">
            +{String(diff.totals.added)} −{String(diff.totals.removed)}
            {diff.synthesized ? t('diff.newFile') : ''}
            {diff.truncated ? t('diff.outputTruncated') : ''}
          </span>
        )}
        {loading ? <Spinner /> : null}
        <span style={{ flex: 1 }} />
        {/*
          官方那种**一个按钮切换**「左右对比 / 单栏对比」：同一个 compare 图标，
          切到单栏时旋转 90°（官方 ChangesTab 的 compareIcon 就是 rotate(90deg)），
          按下态 = 左右对比。用户 2026-11-07："官方那种可以左右对比和单栏，
          其实一个按钮变化替换"。
        */}
        <IconAction
          label={
            oneSided
              ? t('diff.layoutOneSided')
              : layout === 'split'
                ? t('diff.layoutInline')
                : t('diff.layoutSplit')
          }
          icon={
            <span className={shownLayout === 'inline' ? 'dsh-scm-icon-rotated' : undefined}>
              <IconCompareSplitOutlineRegular size={16} />
            </span>
          }
          active={shownLayout === 'split'}
          disabled={oneSided}
          testId="data-scm-layout-toggle"
          onClick={() => {
            const next = layout === 'split' ? 'inline' : 'split'
            setLayout(next)
            storeLayout(next)
          }}
        />
        {/*
          自动换行开关：只在两栏里生效（单栏用的是平台官方 DiffBlock，它自己的
          折行开关被我们藏了整条工具条）。文案按"点下去会发生什么"写，和官方一致。
        */}
        {layout === 'split' && !oneSided ? (
          <IconAction
            label={wrap ? t('diff.wrapOff') : t('diff.wrapOn')}
            icon={<IconWrapLinesOutlineRegular size={16} />}
            active={wrap}
            testId="data-scm-wrap"
            onClick={() => {
              const next = !wrap
              setWrap(next)
              storeWrap(next)
            }}
          />
        ) : null}
        <IconAction
          label={copied ? t('diff.copied') : t('diff.copyRawDiff')}
          icon={<IconCopyOutlineRegular size={16} />}
          testId="data-scm-copy"
          onClick={() => {
            if (diff === undefined) return
            copyText(diffToText(diff))
            setCopied(true)
            setTimeout(() => setCopied(false), 1200)
          }}
        />
        <IconAction
          label={t('diff.reload')}
          icon={<IconRefreshOutlineRegular size={16} />}
          testId="data-scm-refresh"
          onClick={load}
        />
      </div>

      {error === undefined ? null : (
        <div className="dsh-scm-banner is-error" data-scm-diff-error="">
          <IconWarningTriangleOutlineRegular size={14} />
          <span style={{ flex: 1, whiteSpace: 'pre-wrap' }}>{error}</span>
        </div>
      )}

      {/* ── 正文：平台 DiffBlock（和对话里工具改文件时长得一样） ── */}
      <div
        className="dsh-scm-diff-body"
        data-scm-diff-body=""
        data-scm-diff-source={source ?? 'none'}
        data-scm-diff-layout={shownLayout}
      >
        {diff === undefined ? (
          loading ? null : (
            <div className="dsh-scm-empty">{t('diff.nothingWasRead')}</div>
          )
        ) : diff.raw !== undefined ? (
          // 冲突文件 / git diff 没输出但有变化：直接摊原文（DiffBlock 表达不了）。
          <>
            <div className="dsh-scm-kbd" style={{ padding: '4px 12px' }}>
              {diff.rawReason === 'conflict' ? t('diff.rawConflictFile') : t('diff.lineDiffShowing')}
            </div>
            <pre className="dsh-scm-raw" data-scm-diff-raw="">
              {diff.raw}
            </pre>
          </>
        ) : diff.binary ? (
          /*
            二进制文件（图片、PDF、Office…）：git 这边没有可看的差异，
            但**平台自己会渲染它** —— 所以给一个按钮直接把文件打开到右栏，
            而不是自己写一套预览（用户："如果你可以引用我就不需要开发了"）。
          */
          <div className="dsh-scm-empty" data-scm-diff-binary="">
            <div>{t('diff.binaryFileDiff')}</div>
            {target.commit === undefined ? null : (
              <div style={{ color: 'var(--dsw-alias-label-tertiary)' }}>
                {t('diff.looking')} {target.commitShort ?? target.commit.slice(0, 7)} {t('diff.versionButtonBelow')}
              </div>
            )}
            <div className="dsh-scm-empty-actions">
              <Button
                variant="outline"
                size="sm"
                data-scm-diff-preview=""
                onClick={() => {
                  const ok = openPlatformPreview(
                    target.sessionId,
                    workspacePathOf(target.repo, target.path),
                  )
                  setPreviewHint(ok ? t('diff.openedFilePreview') : t('diff.platformPreviewService'))
                }}
              >
                {t('diff.openPlatformFile')}
              </Button>
              {previewHint === undefined ? null : (
                <span className="dsh-scm-kbd" data-scm-diff-preview-hint="">
                  {previewHint}
                </span>
              )}
            </div>
          </div>
        ) : hunks.length === 0 ? (
          <div className="dsh-scm-empty">{t('diff.fileHasDiff')}</div>
        ) : shownLayout === 'split' ? (
          /*
           * 左右对比：两栏、两侧行号、官方配色 + 官方 shiki 高亮（见 `split-diff.tsx`
           * 的文件头：官方组件拿不到，能复用的数据 / 高亮 / 令牌都复用了）。
           */
          <SplitDiff diff={diff} wrap={wrap} />
        ) : (
          /*
           * 单栏：平台官方 `DiffBlock`（对话里工具改文件时看到的就是它）。
           * 两条路的数据是同一份（官方优先、自研保底），切摆法不重新拉请求。
           */
          <DiffBlock diffs={hunks} labels={labels} maxLines={400} className="dsh-scm-diffblock" />
        )}
      </div>
    </>
  )
}

/**
 * `DiffBlock` 的界面文案。
 *
 * 平台里这些字符串来自 `dsh-client-ui-tool` 的 locale 座位（`diffBlockLabels`），
 * 那是它自己的命名空间，插件读不到 —— 所以这里写死中文。
 *
 * @returns DiffBlock 需要的全部标签。
 */
function diffLabels(): DiffBlockLabels {
  return {
    codeLabel: 'diff',
    wrapLabel: t('diff.wrap'),
    unwrapLabel: t('diff.wrap2'),
    copy: t('diff.copy'),
    copied: t('diff.copied2'),
    collapseAria: t('diff.collapse'),
    expandAria: (hidden: number) => t('diff.showRemainingLines', { p1: String(hidden) }),
    collapse: t('diff.collapse2'),
    expand: (hidden: number) => t('diff.showRemainingLines2', { p1: String(hidden) }),
  }
}
