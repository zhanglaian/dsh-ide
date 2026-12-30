/**
 * 平台页签条上的**本插件装饰**：给 `编辑器` 页签补一个关闭图标。
 *
 * ## 为什么得动 DOM
 *
 * 平台的 `ViewTab` 只有 `{id, label}`（`contract/views.d.ts`），渲染出来是：
 *
 * ```jsx
 * <button type="button" role="tab" aria-selected={...} className={...}>
 *   {viewTab.label}
 * </button>
 * ```
 *
 * **没有**承载 view id 的 HTML 属性，`className` 是 CSS Module 的哈希类名，
 * 槽注册选项里也没有"页签图标 / 页签按钮"这类钩子。用户要求 `编辑器` 页签上有
 * 关闭图标（VSCode 的编辑器组页签就有），所以只能自己补进去。
 *
 * 识别**不在这个文件里** —— 它是 `buttons.ts` 的 `findTabButton`（React 的 fiber key
 * 精确命中，退路是唯一文本匹配）。这里只负责"找到之后挂/摘图标"，以及
 * "什么时候该重新找"（订阅 store + 观察页签条）。
 *
 * ## 为什么是 `<span role="button">` 而不是 `<button>`
 *
 * 平台那个页签本身就是 `<button>`。往 `<button>` 里塞 `<button>` 是非法 HTML，
 * 浏览器会把 DOM 结构拆散。用带 `role` / `tabIndex` 的 `<span>` 就绕开了，
 * 键盘可达性由我们自己补（Enter / Space）。
 *
 * ## 开销
 *
 * 观察器挂在 `document.body` 上（页签条可能被整块重建），但**回调先做一次
 * 廉价判定**：只有变更节点落在页签条里面才真的重新装饰。对话在流式输出时
 * 每秒会产生上百条 mutation，它们的目标都是消息节点，`closest()` 立刻返回
 * `null` —— 不会触发任何重新装饰。
 *
 * `编辑器` 页签不在时观察器**整个断开**。
 */
import { t } from '../locale/index.js'
import { CLOSE_ICON_MARKUP } from '../view/icons.js'
import { findTabButton, tabButtons } from './buttons.js'
import { FILES_VIEW_ID, closeAllTabs, fileTabsState, groupLabel, subscribeFileTabs, tabStrip } from './store.js'

/** 注入到 `编辑器` 页签里的关闭图标类。 */
const CLOSE_CLASS = 'dsh-files-tab-close'

/** 样式元素 id（重复注入时用它去重）。 */
const STYLE_ID = 'dsh-files-tab-style'

/**
 * 「文件视图正占着内容区」时挂在 `<html>` 上的类。
 *
 * 用途只有一个：**把对话输入框藏起来**（用户要求："在文件标签区域要把与 AI 对话的
 * 输入框也隐藏或去掉"）。
 *
 * ## 为什么用 DOM 类，而不是官方的 `conversation.composer` 链式槽
 *
 * 官方那个槽就是干这个的（"Selector-routed replacements for the current Session's
 * resident composer"），但它的 `select` 是在**渲染期**求值的：
 *
 *   点页签 → store 变化 → 重渲染（此刻 select 求值）→ **提交** → 我们的视图
 *   `useEffect` 跑起来，才知道"我被挂上了"。
 *
 * 也就是说 select 永远**慢一帧**：第一次点进文件页签，输入框还在；要等下一次
 * 无关的重渲染才会消失。而链式槽一旦选了我们，我们就必须自己把输入框画回来
 * —— 做不到（fallback 是宿主私有的 `composerBar`）。
 *
 * 挂类没有这个时序问题：视图一提交就生效，CSS 立刻把 seat 收掉。代价是"用样式
 * 藏"而不是"不渲染"，但视觉与布局结果一样（宿主在 seat 上挂了 ResizeObserver，
 * 收掉之后滚动区会自动长回来）。
 */
const VIEW_ACTIVE_CLASS = 'dsh-files-view-active'

/** 当前观察器；没有 `编辑器` 页签时为 undefined。 */
let observer: MutationObserver | undefined

/** 合并多次变更用的 rAF 句柄。 */
let frame: number | undefined

/** 退订 store 的函数。 */
let unsubscribe: (() => void) | undefined

/**
 * 装上页签装饰器。
 *
 * @returns 卸载函数。
 */
export function installTabMarker(): () => void {
  injectStyle()
  // 订阅 store 而不是轮询 DOM：`编辑器` 页签挂上 / 摘掉都是 store 的事。
  unsubscribe = subscribeFileTabs(() => {
    sync()
  })
  sync()
  return () => {
    unsubscribe?.()
    unsubscribe = undefined
    stopObserving()
    clearClose()
    clearViewActive()
  }
}

/**
 * 标记「文件视图正占着内容区」（挂到 `<html>` 上）。
 *
 * 由编辑器组组件在挂载 / 卸载时调用 —— 平台的 `conversation.view` 槽是
 * `only: viewId` 渲染的（同一时刻**只挂一个**），所以"我挂上了"就等于"我是当前
 * 视图"。见 {@link VIEW_ACTIVE_CLASS} 里为什么不用官方的链式槽。
 *
 * @param active - 当前是不是文件视图。
 */
export function setViewActive(active: boolean): void {
  if (typeof document === 'undefined') return
  document.documentElement.classList.toggle(VIEW_ACTIVE_CLASS, active)
}

/** 摘掉视图标记（插件停用 / 标记器卸载时）。 */
export function clearViewActive(): void {
  if (typeof document === 'undefined') return
  document.documentElement.classList.remove(VIEW_ACTIVE_CLASS)
}

// ─────────────────────────────── 内部 ───────────────────────────────

/**
 * 按当前状态补 / 摘关闭图标，并管理观察器的开关。
 */
function sync(): void {
  const state = fileTabsState()
  const open = state.preview !== undefined || state.pinned.length > 0
  if (!open) {
    stopObserving()
    clearClose()
    return
  }
  applyClose()
  startObserving()
}

/**
 * 给 `编辑器` 页签补关闭图标（幂等）。
 *
 * 找不到那个按钮就什么都不做 —— 判定只走 `buttons.ts` 那一处，有歧义时
 * `findTabButton` 返回 `undefined`，于是**不补**。宁可不给图标，也不能把关闭
 * 按钮挂到"轨迹"上去。
 */
function applyClose(): void {
  const strip = tabStrip()
  if (strip === null) return
  const buttons = tabButtons(strip)
  const target = findTabButton(buttons, FILES_VIEW_ID, groupLabel())
  if (target === undefined) return
  if (target.querySelector(`.${CLOSE_CLASS}`) !== null) return
  const close = document.createElement('span')
  close.className = CLOSE_CLASS
  close.setAttribute('role', 'button')
  close.setAttribute('tabindex', '0')
  close.setAttribute('aria-label', t('tab.close'))
  close.setAttribute('title', t('tab.close'))
  // 字形本体住在 `view/icons.tsx`（允许手画 SVG 的图标模块），这里只用标记串：
  // 标记器在 React 之外直接操作页签按钮的 DOM，拿不到组件。几何与平台
  // `IconCloseOutline` 一致，12px 渲染 ≈ 1px 视觉描边。
  close.innerHTML = CLOSE_ICON_MARKUP
  const fire = (event: Event): void => {
    // 不让平台把这一下当成"选中页签"：关掉编辑器组不等于要切过去。
    event.stopPropagation()
    event.preventDefault()
    closeAllTabs()
  }
  close.addEventListener('click', fire)
  close.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    fire(event)
  })
  target.append(close)
}

/** 摘掉所有注入的关闭图标。 */
function clearClose(): void {
  if (typeof document === 'undefined') return
  for (const node of document.querySelectorAll<HTMLElement>(`.${CLOSE_CLASS}`)) {
    node.remove()
  }
}

/** 开始观察（幂等）。 */
function startObserving(): void {
  if (observer !== undefined || typeof document === 'undefined') return
  observer = new MutationObserver((records) => {
    // 廉价判定：只有落在页签条里的变更才值得重新装饰。
    for (const record of records) {
      const node = record.target
      if (!(node instanceof Element)) continue
      if (node.closest('[data-conversation-tabs]') !== null) {
        schedule()
        return
      }
      // 页签条本身被整块替换（会话切换）：新节点里可能就有一个页签条。
      for (const added of record.addedNodes) {
        if (
          added instanceof Element &&
          (added.matches('[data-conversation-tabs]') !== null || added.querySelector('[data-conversation-tabs]') !== null)
        ) {
          schedule()
          return
        }
      }
    }
  })
  observer.observe(document.body, { childList: true, subtree: true })
}

/** 停止观察。 */
function stopObserving(): void {
  observer?.disconnect()
  observer = undefined
  if (frame !== undefined) {
    cancelAnimationFrame(frame)
    frame = undefined
  }
}

/** 合并到下一帧重新装饰。 */
function schedule(): void {
  if (frame !== undefined) return
  frame = requestAnimationFrame(() => {
    frame = undefined
    const state = fileTabsState()
    if (state.preview === undefined && state.pinned.length === 0) return
    applyClose()
  })
}

/**
 * 注入样式（只注一次，但**内容跟着源码走**）。
 *
 * 幂等靠 `STYLE_ID` 去重；不过发现同名 `<style>` 时不能直接 `return` —— 插件模块
 * 热重载时旧的那个还挂在 `<head>` 上，跳过注入就会一直用**旧规则**（改样式要整页
 * 刷新才生效）。所以那条路径改成"就地更新内容"。
 */
function injectStyle(): void {
  if (typeof document === 'undefined') return
  const css = [
    '/* `编辑器` 页签上的关闭图标：平时淡、悬停变清楚（VSCode 的页签就是这个节奏）。 */',
    `[data-conversation-tabs] > button[role="tab"] .${CLOSE_CLASS} {`,
    '  display: inline-flex;',
    '  align-items: center;',
    '  justify-content: center;',
    '  width: 16px;',
    '  height: 16px;',
    '  margin-left: 2px;',
    '  border-radius: 3px;',
    '  color: var(--dsw-alias-label-tertiary);',
    '  cursor: pointer;',
    /*
     * ★ 只在"这个页签是当前视图"或"鼠标停在页签上"时显示。
     *
     *   用户原话："我从文件标签切换到对话标签，文件标签的关闭图标还在"。
     *   一直杵着会让**非当前**的页签看起来像被选中，VSCode 的做法也是
     *   悬停才浮出关闭图标（激活的那个常显）。
     */
    '  opacity: 0;',
    '}',
    /*
     * ★ 带关闭图标的页签必须是一行 flex。
     *
     *   平台页签里的标题是 `<span class="…tabLabel">`，样式是 `display: block`
     *   （`max-width: 88px` + `text-overflow: ellipsis`，为了截断长文件名）。
     *   我们把关闭图标 append 在它**后面**：一个行内元素跟在一个块级元素后面，
     *   浏览器只能把它折到下一行 —— 页签变成两行高，✕ 居中吊在文件名下面。
     *
     *   把**这个页签**改成 `inline-flex` 行，标题和 ✕ 就回到同一条线上；
     *   `:has()` 保证只动带关闭图标的页签，对话 / 轨迹 保持平台原样
     *   （平台自己的 CSS 也在用 `:has()`，不算新增兼容性风险）。
     */
    `[data-conversation-tabs] > button[role="tab"]:has(> .${CLOSE_CLASS}) {`,
    '  display: inline-flex;',
    '  align-items: center;',
    '}',
    `[data-conversation-tabs] > button[role="tab"][aria-selected="true"] .${CLOSE_CLASS},`,
    `[data-conversation-tabs] > button[role="tab"]:hover .${CLOSE_CLASS},`,
    `[data-conversation-tabs] > button[role="tab"] .${CLOSE_CLASS}:focus-visible {`,
    '  opacity: 1;',
    '}',
    `[data-conversation-tabs] > button[role="tab"] .${CLOSE_CLASS}:hover {`,
    '  background: var(--dsw-alias-bg-layer-3);',
    '  color: var(--dsw-alias-label-primary);',
    '}',
  ].join('\n')
  const existing = document.getElementById(STYLE_ID)
  if (existing !== null) {
    existing.textContent = css
    return
  }
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = css
  document.head.append(style)
}
