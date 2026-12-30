/**
 * 全局 `Ctrl/Cmd + S`：保存**当前可见的**文件，并吃掉浏览器的"网页另存为"。
 *
 * ## 为什么不能只靠编辑器自己绑
 *
 * 三件事逼着这里必须有一个全局入口：
 *
 * 1. **浏览器默认行为**。`Ctrl+S` 在 Chrome 里是"保存网页"。只要按键没被
 *    `preventDefault`，用户就会看到一个原生保存对话框 —— 在一个编辑器里，
 *    那看起来就是"这个应用卡死了"。CodeMirror 的 keymap 只在**编辑器有焦点**时
 *    生效；焦点在页签条、预览（Markdown / 图片）、状态栏上时就漏过去了。
 * 2. **同一次按键只能写一次**。查看器原来也挂了一个 `onKeyDown`，和 CodeMirror
 *    的 `Mod-s` 一起响应同一次按键（CodeMirror 只 `preventDefault`，不
 *    `stopPropagation`）。两次并发写盘让第二次必然带上过期的版本号 —— 旧版本
 *    的"冲突条"就是这么每次保存都弹出来的。
 * 3. **分栏**。两栏各有一份文档，`Ctrl+S` 该存焦点栏那份（VSCode 语义）。
 *
 * ## 怎么找到"当前文档"
 *
 * 在**捕获阶段**监听 `window`（这样一定早于 CodeMirror / 平台自己的处理），
 * 从 DOM 里读出可见的 `.dsh-files-viewer`：
 *
 * - 优先焦点栏里的那个（`.dsh-files-group-pane[data-files-pane="active"]`）；
 * - 没有分栏 / 焦点栏里没文件时，取第一个**看得见**的查看器；
 * - 一个都看不见（用户现在在对话页）→ 什么都不做，把 `Ctrl+S` 还给浏览器。
 *
 * 然后按 `sessionId + path` 从 `save-registry` 里取出保存函数。查看器把身份写在
 * `data-files-session` / `data-files-path` 上（见 `FileViewer`）。
 *
 * ## 什么时候不接管
 *
 * 焦点在**查看器之外**的可编辑控件里（聊天输入框、树上的重命名输入框…）时
 * 不接管：那里的 `Ctrl+S` 不是"保存文件"，硬抢只会让用户以为输入被吞了。
 */
import { savePath } from './save-registry.js'

/** 可见的编辑器正文根节点。 */
const VIEWER = '.dsh-files-viewer[data-files-path]'

/** 焦点栏里的编辑器正文根节点（分栏时优先它）。 */
const FOCUSED_VIEWER = `.dsh-files-group-pane[data-files-pane="active"] ${VIEWER}`

/** 一个文档的身份。 */
interface DocIdentity {
  readonly sessionId: string
  readonly path: string
}

/**
 * 找出 `Ctrl+S` 现在该保存哪一份文档。
 *
 * @returns 文档身份；没有可见的编辑器时为 `undefined`。
 */
function activeDoc(): DocIdentity | undefined {
  if (typeof document === 'undefined') return undefined
  const focused = document.querySelector<HTMLElement>(FOCUSED_VIEWER)
  const visible =
    focused !== null && isVisible(focused)
      ? focused
      : [...document.querySelectorAll<HTMLElement>(VIEWER)].find((node) => isVisible(node))
  if (visible === undefined) return undefined
  const sessionId = visible.dataset.filesSession ?? ''
  const path = visible.dataset.filesPath ?? ''
  // 空路径 = 工作区根（树上的根节点），它不是文档，存不了。
  if (sessionId === '' || path === '') return undefined
  return { sessionId, path }
}

/**
 * 这个节点现在真的看得见吗。
 *
 * `getClientRects().length` 比 `offsetParent !== null` 靠谱：`position: fixed`
 * 的祖先会让 `offsetParent` 变 `null`（平台右栏全屏就是这么干的），而
 * `display: none` 的节点一个矩形都不会有。
 *
 * @param node - 节点。
 * @returns 看得见时为 `true`。
 */
function isVisible(node: HTMLElement): boolean {
  return node.getClientRects().length > 0
}

/**
 * 按键是不是"保存"。
 *
 * @param event - 键盘事件。
 * @returns 是 `Ctrl/Cmd+S`（不带 Alt / Shift）时为 `true`。
 */
function isSaveKey(event: KeyboardEvent): boolean {
  if (!event.ctrlKey && !event.metaKey) return false
  if (event.altKey || event.shiftKey) return false
  return event.key.toLowerCase() === 's'
}

/**
 * 这个 DOM 节点是不是一个"可编辑控件"。
 *
 * 用**鸭子类型**而不是 `instanceof HTMLElement`：`instanceof` 依赖浏览器全局
 * 存在（`node --test` 里没有），而且跨 realm 的元素（iframe / 沙箱预览）
 * `instanceof` 会失败 —— 那正是需要判断的场景之一。
 *
 * @param target - 事件目标。
 * @returns 是输入控件 / contenteditable 时为 `true`。
 */
function isEditable(target: EventTarget | null): boolean {
  if (target === null || typeof target !== 'object') return false
  const node = target as { tagName?: unknown; isContentEditable?: unknown }
  if (node.isContentEditable === true) return true
  return typeof node.tagName === 'string' && /^(input|textarea|select)$/i.test(node.tagName)
}

/**
 * 这次按键该不该由我们接管（只看按键与焦点，不看有没有文档）。
 *
 * @param event - 键盘事件。
 * @returns 该接管时为 `true`。
 */
function shouldHandle(event: KeyboardEvent): boolean {
  if (!isSaveKey(event)) return false
  const target = event.target
  if (isEditable(target)) {
    // 查看器外的输入框（聊天输入、重命名对话框…）：Ctrl+S 不是"保存文件"。
    const node = target as unknown as { closest?: (selector: string) => Element | null }
    if (typeof node.closest !== 'function' || node.closest(VIEWER) === null) return false
  }
  return true
}

/**
 * 装上全局保存快捷键。
 *
 * @returns 卸载函数。
 */
export function installSaveShortcut(): () => void {
  if (typeof window === 'undefined') return () => undefined
  const handler = (event: KeyboardEvent): void => {
    if (!shouldHandle(event)) return
    const doc = activeDoc()
    if (doc === undefined) return
    /*
     * ⚠️ `preventDefault` + `stopPropagation` 都必须有：
     *
     * - `preventDefault`：挡住 Chrome 的"网页另存为"原生对话框；
     * - `stopPropagation`（捕获阶段就能拦住）：让 CodeMirror 的 `Mod-s`
     *   keymap 拿不到这次按键 —— 否则一次按键写两次盘（见文件头）。
     *
     * 保存本身是异步的，这里不等它：按键处理必须同步结束，否则浏览器会把它
     * 当成"页面无响应"。
     */
    event.preventDefault()
    event.stopPropagation()
    void savePath(doc.sessionId, doc.path)
  }
  // 捕获阶段：早于 CodeMirror / 平台快捷键分派，也早于 React 的合成事件。
  window.addEventListener('keydown', handler, true)
  return () => {
    window.removeEventListener('keydown', handler, true)
  }
}
