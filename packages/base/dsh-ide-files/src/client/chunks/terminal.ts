/**
 * **终端分块** —— 惰性加载的 xterm 封装。
 *
 * ## 自注册
 *
 * 同 `chunks/mermaid.ts`：IIFE，执行时挂到全局槽。
 *
 * ## 为什么不用平台的终端组件
 *
 * 平台把终端放在 `dsh-client-ui-dockkit` 里（`data-dockkit-strip`），但那个包
 * **在工作区里解析不到**（`require.resolve` 直接 MODULE_NOT_FOUND）—— 它是
 * 打进 `dsh-web-frontend` 的，没有独立的类型入口也没有对外 API。
 * 所以工作台的终端只能用 xterm 自己搭（参考实现也是这么做的）。
 *
 * ## 只读模式
 *
 * "输出"面板要的是一个**只读的日志视图**，不是终端。同一个组件加
 * `disableStdin: true` 就是它 —— 省掉一套日志渲染器。
 */
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import type { TerminalHandle, TerminalOptions } from '../chunk-loader.js'

/**
 * 在宿主元素上建一个终端。
 *
 * @param host - 宿主元素（必须是已经在文档里、且有尺寸的）。
 * @param options - 选项。
 * @returns 句柄。
 */
export function createTerminal(host: HTMLElement, options: TerminalOptions): TerminalHandle {
  const terminal = new Terminal({
    fontSize: options.fontSize,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    disableStdin: options.readOnly,
    cursorBlink: !options.readOnly,
    convertEol: true,
    scrollback: 5000,
    // 主题色走令牌：xterm 只认具体颜色值，所以这里**读一次**计算样式。
    // （xterm 的 canvas 渲染没法用 CSS 变量。）
    theme: readTheme(),
  })
  const fit = new FitAddon()
  terminal.loadAddon(fit)
  terminal.open(host)
  // 首帧宿主可能还没尺寸，`fit()` 会抛；延迟一帧。
  requestAnimationFrame(() => {
    try {
      fit.fit()
    } catch {
      // 忽略：容器还没布局完。
    }
  })

  if (options.onData !== undefined) {
    terminal.onData((data) => {
      options.onData?.(data)
    })
  }
  terminal.onResize((size) => {
    options.onResize?.(size.cols, size.rows)
  })

  return {
    write: (data) => {
      terminal.write(data)
    },
    clear: () => {
      terminal.clear()
    },
    fit: () => {
      try {
        fit.fit()
      } catch {
        // 忽略。
      }
    },
    dispose: () => {
      terminal.dispose()
    },
  }
}

/**
 * 读一次终端配色。
 *
 * xterm 用 canvas 渲染，吃不了 CSS 变量，所以只能在这里把令牌的**计算值**
 * 取出来。主题切换后需要重建终端 —— 调用方负责（`TerminalPane` 在主题变化时
 * 重新挂载）。
 *
 * @returns xterm 主题对象。
 */
function readTheme(): Record<string, string> {
  const style = getComputedStyle(document.documentElement)
  const token = (name: string, fallback: string): string => {
    const value = style.getPropertyValue(name).trim()
    return value === '' ? fallback : value
  }
  return {
    background: token('--dsw-alias-bg-layer-1', '#00000000'),
    foreground: token('--dsw-alias-label-primary', '#d0d0d0'),
    cursor: token('--dsw-alias-label-primary', '#d0d0d0'),
    selectionBackground: token('--dsw-alias-bg-document-selection', '#3a3a3a'),
  }
}

// ── 自注册 ──────────────────────────────────────────────────────
;(globalThis as { __devtoolsFilesChunk__?: Record<string, unknown> }).__devtoolsFilesChunk__ ??= {}
;((globalThis as { __devtoolsFilesChunk__: Record<string, unknown> }).__devtoolsFilesChunk__).terminal = createTerminal
