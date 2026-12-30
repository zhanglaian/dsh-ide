/**
 * 给一个 xterm `Terminal` 装上「Ctrl/Cmd+点击打开 URL」。
 *
 * ## 为什么是 link provider（而不是 DOM 监听）
 *
 * `registerLinkProvider` 是 xterm 的公开 API（不需要 `allowProposedApi`）：
 * 交给它链接范围，悬停下划线、手型光标、折行、宽字符、回滚全由 xterm 自己处理；
 * 我们只负责「哪些字符是链接」和「点下去干什么」。这比在 `.xterm-rows` 上算
 * 坐标稳得多，也不依赖渲染器实现。
 *
 * ## 点击语义（VSCode 同款）
 *
 * - 悬停 → 下划线 + 手型（xterm 的 link 装饰）；
 * - **Ctrl / Cmd + 点击** → 打开；只认 http(s)。**打开到哪儿**由调用方注入
 *   （`options.open`）：本插件正文注入的是「优先 DSH 右栏浏览器页签、不可用才回退
 *   系统浏览器」（规则见 `src/link-target.ts`）。缺省值仍然是
 *   `window.open(..., 'noopener,noreferrer')`，方便单独使用/测试；
 * - **普通点击** → 什么都不做（把这一下还给光标/选区）。
 *
 * xterm 的 linkifier 在 mouseup 时对**任何**点击都会调 activate，所以
 * activate 里必须自己判断修饰键 —— 这也是「普通点击不打开」这条断言的来源。
 *
 * ## OSC 8 超链接
 *
 * 顺手给 `options.linkHandler` 换上同一套逻辑：xterm 默认对 OSC 8 用的是
 * 「单击 + confirm 弹窗 + `window.open()` 空白页」的兜底，语义与普通 URL 不一致，
 * 而且在 Electron 里那个 `about:blank` 还会被外壳拦掉。
 */
import type { IBufferRange, ILink, ILinkHandler, ILinkProvider, Terminal } from '@xterm/xterm'
import { fileLinksForRow, linksForRow, type LineLike } from '../links.js'

/** 打开一个链接的方式（默认交给浏览器）。 */
export type ExternalUrlOpener = (url: string) => void

/** 安装选项。 */
export interface TerminalLinksOptions {
  /**
   * 自定义「打开」动作（测试或产品定制用）。
   *
   * @param url - 已经校验过是 http(s) 的地址。
   */
  readonly open?: ExternalUrlOpener
  /**
   * 打开输出里的**文件链接**（票 18：`Foo.java:42`）。
   *
   * 由正文注入面决定怎么落到编辑器（工作区内 → 打开并定位；工作区外 → 提示）。
   * 省略时文件链接不生效（老行为：只有 URL 可点）。
   *
   * @param path - 文本里原样的路径。
   * @param line - 行号（1 起）。
   * @param column - 列号（1 起）。
   * @param base - 相对路径的基准（终端 cwd，绝对路径）。
   */
  readonly openFile?: (path: string, line?: number, column?: number, base?: string) => void
  /**
   * 取当前终端的工作目录（相对路径解析用）。
   *
   * @returns 绝对路径；宿主没给 cwd 时 `undefined`（按工作区根解析）。
   */
  readonly fileBase?: () => string | undefined
}

/** 已经装过链接能力的终端（避免同一实例重复注册）。 */
const installed = new WeakSet<Terminal>()

/**
 * 是不是「要打开链接」的那一下。
 *
 * @param event - xterm 交回来的鼠标事件。
 * @returns 按着 Ctrl 或 Cmd 才为 true。
 */
function isActivation(event: MouseEvent | undefined): boolean {
  return event !== undefined && (event.ctrlKey === true || event.metaKey === true)
}

/**
 * 默认打开方式：浏览器新标签页。
 *
 * `noopener,noreferrer` 是必须的 —— 打开的页面不该拿到 opener。
 *
 * @param url - http(s) 地址。
 */
function openInBrowser(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer')
}

/**
 * 把一个 URL 交给浏览器（只在 http(s) 且按着 Ctrl/Cmd 时动）。
 *
 * @param event - 鼠标事件。
 * @param url - 候选地址。
 * @param open - 打开动作。
 * @returns 真的打开了才为 true。
 */
function openLink(url: string, event: MouseEvent | undefined, open: ExternalUrlOpener): boolean {
  if (!isActivation(event)) return false
  let protocol: string
  try {
    protocol = new URL(url).protocol
  } catch {
    return false
  }
  if (protocol !== 'http:' && protocol !== 'https:') return false
  event?.preventDefault()
  event?.stopPropagation()
  open(url)
  return true
}

/** 两个 xterm 范围是否重叠（都是 1 基、含首尾）。 */
function overlaps(left: IBufferRange, right: IBufferRange): boolean {
  if (left.start.y !== right.start.y) return false
  return left.start.x <= right.end.x && right.start.x <= left.end.x
}

/**
 * 给终端装链接能力。
 *
 * @param terminal - xterm 实例。
 * @param options - 打开方式等。
 * @returns 卸载函数；实例不合法或已装过时返回 null。
 */
export function installTerminalLinks(terminal: Terminal, options: TerminalLinksOptions = {}): (() => void) | null {
  if (typeof terminal.registerLinkProvider !== 'function') return null
  if (installed.has(terminal)) return null
  installed.add(terminal)
  const open = options.open ?? openInBrowser
  const openFile = options.openFile
  const fileBase = options.fileBase

  // ① OSC 8：换成同一套点击语义（丢掉默认的 confirm + about:blank）。
  const handler: ILinkHandler = {
    activate(event: MouseEvent, text: string, _range: IBufferRange): void {
      openLink(text, event, open)
    },
  }
  try {
    terminal.options.linkHandler = handler
  } catch {
    // 个别版本 options 可能是只读代理；普通 URL 的 link provider 不受影响。
  }

  // ② 普通文本 URL。
  const provider: ILinkProvider = {
    provideLinks(lineNumber: number, callback: (links: ILink[] | undefined) => void): void {
      let links: ILink[] = []
      try {
        const buffer = terminal.buffer.active
        const getLine = (row: number): LineLike | undefined => buffer.getLine(row) as LineLike | undefined
        links = linksForRow<ILink>(
          (row) => buffer.getLine(row) as LineLike | undefined,
          lineNumber - 1,
          (url, range) => ({
            text: url,
            range: range as IBufferRange,
            activate(event) {
              openLink(url, event, open)
            },
          }),
        )
        // ② 文件链接：`path:line[:col]`（Ctrl/Cmd+点击跳编辑器；票 18）。
        //    与 URL 重叠的跳过（URL 优先，避免同一个字符区间两套语义）。
        if (openFile !== undefined) {
          const occupied = links.map((link) => link.range)
          for (const match of fileLinksForRow(getLine, lineNumber - 1)) {
            const range: IBufferRange = {
              start: { x: match.segment.startCol + 1, y: match.segment.row + 1 },
              end: { x: match.segment.endCol + 1, y: match.segment.row + 1 },
            }
            if (occupied.some((existing) => overlaps(existing, range))) continue
            links.push({
              text: match.link.raw,
              range,
              activate(event) {
                if (!isActivation(event)) return
                event?.preventDefault()
                event?.stopPropagation()
                openFile(match.link.path, match.link.line, match.link.column, fileBase?.())
              },
            })
          }
        }
      } catch {
        // buffer 正在重排/销毁时可能抛；一行没链接而已，不能把鼠标事件打挂。
      }
      callback(links.length > 0 ? links : undefined)
    },
  }
  const disposable = terminal.registerLinkProvider(provider)
  return () => {
    installed.delete(terminal)
    disposable.dispose()
  }
}
