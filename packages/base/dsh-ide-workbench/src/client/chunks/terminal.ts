/**
 * xterm 懒加载块。
 *
 * 这个文件**独立打包**成 `chunk-terminal.js`（iife），加载时把自己注册到
 * `globalThis.__devtoolsWorkbenchChunk__.terminal`。
 *
 * ## 主题
 *
 * 平台的终端渲染器读的是**挂载元素的计算样式**（`getComputedStyle(node)`
 * 的 `backgroundColor` / `color`），所以这里也走同一条路：宿主把
 * `--dsw-alias-bg-base` / `--dsw-alias-label-primary` 写在容器上，我们读出来
 * 喂给 xterm。**不写死任何颜色** —— 皮肤契约（见根仓库的
 * `test/design-tokens.test.mjs`）不允许硬编码色值。
 *
 * ## 为什么自己打一份 xterm
 *
 * 平台把 xterm 内联在 `dsh-client-ui-sidebar-terminal` 的**私有**懒加载块里，
 * 既不在 9 个种子模块表里，也没有导出。所以只能自己依赖 `@xterm/xterm`。
 */
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import xtermCss from 'virtual:xterm-css'
import type { TerminalHandle, TerminalOptions } from '../chunk-loader.js'

/** 注入 xterm 样式表用的 style 元素 id（幂等用）。 */
const XTERM_STYLE_ID = 'dsh-devtools-workbench-xterm-style'

/**
 * 注入 xterm 的样式表（**必须在 `open()` 之前**）。
 *
 * ## 这不是"美化"，是"不注入就是坏的"
 *
 * xterm 的 DOM 结构完全靠 xterm.css 定位：
 *
 * - `.xterm-helper-textarea` 要 `position:absolute; opacity:0; width:0; height:0`。
 *   没有它，那个**输入用的 textarea 会当普通元素渲染出来** —— 屏幕上就是终端
 *   左上角一个带斜线的小方框（实测用户截图里的那个"多余的小圆角框"）。
 * - `.xterm-helpers` 要 `position:absolute`，否则它占 56px 的流内空间，把
 *   `.xterm-rows` 整个往下挤。
 * - `.xterm-viewport` 要 `position:absolute; inset:0`，否则高度塌成 0，滚轮回溯失效。
 *
 * 而且必须在 `open()` 之前注入：xterm 会**读容器尺寸**做首次测量，晚了就是
 * 一次错误的 fit。
 */
function installXtermStyles(): void {
  if (document.getElementById(XTERM_STYLE_ID) !== null) return
  const element = document.createElement('style')
  element.id = XTERM_STYLE_ID
  element.textContent = xtermCss
  document.head.append(element)
}

/** 令牌读取失败时的兜底字号（不是颜色 —— 颜色一律来自令牌）。 */
const DEFAULT_FONT_SIZE = 13

/** 等宽字体栈。 */
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'

/**
 * 建一个终端。
 *
 * @param host - 挂载元素（必须已经在文档里且有盒子尺寸）。
 * @param options - 选项。
 * @returns 句柄。
 */
export function createTerminal(host: HTMLElement, options: TerminalOptions): TerminalHandle {
  installXtermStyles()
  const terminal = new Terminal({
    fontFamily: MONO,
    fontSize: options.fontSize > 0 ? options.fontSize : DEFAULT_FONT_SIZE,
    cursorBlink: true,
    // 对比度下限：某些主题的前景色和背景色太近，光标会看不见。
    minimumContrastRatio: 4.5,
    // 会话日志可以很长；这个上限是 xterm 的默认值，写出来是为了让人知道它存在。
    scrollback: 5000,
    disableStdin: options.readOnly,
    theme: readTheme(host),
  })
  const fit = new FitAddon()
  terminal.loadAddon(fit)
  terminal.open(host)
  const input = terminal.onData((data) => {
    options.onData(data)
  })
  // 首帧尺寸：容器刚挂上时可能是 0×0，`fit()` 会返回 undefined，不报错。
  fit.fit()

  return {
    write(data, onDone) {
      if (onDone === undefined) terminal.write(data)
      else terminal.write(data, onDone)
    },
    resize(cols, rows) {
      terminal.resize(cols, rows)
    },
    reset(cols, rows) {
      terminal.reset()
      terminal.resize(cols, rows)
    },
    setReadOnly(readOnly) {
      terminal.options.disableStdin = readOnly
    },
    fit() {
      try {
        fit.fit()
        return { cols: terminal.cols, rows: terminal.rows }
      } catch {
        // 容器不可见（`display:none`）时 proposeDimensions 会抛 —— 忽略，
        // 等它可见时 ResizeObserver 会再调一次。
        return undefined
      }
    },
    applyTheme() {
      terminal.options.theme = readTheme(host)
    },
    dispose() {
      input.dispose()
      terminal.dispose()
    },
  }
}

/**
 * 从容器上读出主题色。
 *
 * @param host - 容器。
 * @returns xterm 主题。
 */
function readTheme(host: HTMLElement): { background: string; foreground: string; cursor: string; selectionBackground: string } {
  const style = getComputedStyle(host)
  const background = style.backgroundColor
  const foreground = style.color
  const selection = getComputedStyle(document.documentElement).getPropertyValue('--dsw-alias-bg-document-selection').trim()
  return {
    background,
    foreground,
    cursor: foreground,
    // 选区色没读到就给一个透明值 —— xterm 接受任意合法 CSS 颜色。
    selectionBackground: selection === '' ? 'rgba(127,127,127,0.3)' : selection,
  }
}

;(globalThis as { __devtoolsWorkbenchChunk__?: Record<string, unknown> }).__devtoolsWorkbenchChunk__ ??= {}
;((globalThis as { __devtoolsWorkbenchChunk__: Record<string, unknown> }).__devtoolsWorkbenchChunk__).terminal = createTerminal
