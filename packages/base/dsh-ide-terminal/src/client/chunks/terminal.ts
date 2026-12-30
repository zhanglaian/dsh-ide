/**
 * xterm 懒加载块。
 *
 * 这个文件**独立打包**成 `client/chunk-terminal.js`（iife），加载时把自己挂到
 * `globalThis.__devtoolsTerminalChunk__.terminal`。它不 import 主 bundle 的任何
 * 运行时值（只有 `import type`），否则会变成浏览器里的裸 `require`。
 *
 * ## 和平台终端的对应关系
 *
 * 行为照着平台 `dsh-client-ui-sidebar-terminal` 的懒加载块实现：
 *
 * - `TerminalTheme`：观察程序发来的 OSC 4/10-12/104/110-112 调色命令，
 *   `ls --color`、oh-my-zsh 这类程序会改调色板 / 光标色；**程序覆盖优先于令牌**，
 *   OSC 重置之后再回到令牌色。
 * - `observeTerminalCursor`：逐帧读光标所在单元格的底色/前景色，算出在任何
 *   背景上都看得见的对比色，经 CSS 变量交给正文样式（光标落在彩色格子上的
 *   时候默认颜色会整段看不见）。
 * - 以平台同样的选项建终端（`minimumContrastRatio`、`cursorBlink`、宿主给的
 *   `scrollback`），主题色从**挂载元素的计算样式**读（令牌在 CSS 里），不写死。
 *
 * ## 为什么自己打一份 xterm
 *
 * 平台把 xterm 内联在它的私有懒加载块里，既不在 9 个种子模块表里，也没有导出。
 * 我们只能依赖 `@xterm/xterm` 自己打一份（版本 5.5，和平台 6.x 的 API 差异只在
 * 渲染器内部，用到的都是两边都稳定的公开面）。
 */
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import type { IDisposable, ITheme } from '@xterm/xterm'
import xtermCss from 'virtual:xterm-css'
import { installTerminalLinks } from '../link-provider.js'
import { injectStyle } from '../styles.js'
import type { TerminalChunkHandle, TerminalChunkOptions, TerminalChunkRegistry } from '../terminal/chunk-loader.js'

/** xterm 样式表注入用的 id（跨主 bundle / 懒加载块两份 injectStyle 也能去重）。 */
const XTERM_STYLE_ID = 'dsh-ide-terminal/xterm'

/** 令牌读取失败时的兜底字号（不是颜色 —— 颜色一律来自令牌）。 */
const DEFAULT_FONT_SIZE = 13

/**
 * 注入 xterm 的样式表（**必须在 `open()` 之前**）。
 *
 * ## 这不是"美化"，是"不注入就是坏的"
 *
 * xterm 的 DOM 结构完全靠 xterm.css 定位：
 *
 * - `.xterm-helper-textarea` 要 `position:absolute; opacity:0; width:0; height:0`。
 *   没有它，那个**输入用的 textarea 会当普通元素渲染出来** —— 屏幕上就是终端
 *   左上角一个带斜线的小方框。
 * - `.xterm-helpers` 要 `position:absolute`，否则它占几十像素的流内空间，把
 *   `.xterm-rows` 整个往下挤。
 * - `.xterm-viewport` 要 `position:absolute; inset:0`，否则高度塌成 0，滚轮回溯失效。
 *
 * 而且必须在 `open()` 之前注入：xterm 会**读容器尺寸**做首次测量，晚了就是
 * 一次错误的 fit。
 */
function installXtermStyles(): void {
  injectStyle(XTERM_STYLE_ID, xtermCss)
}

/**
 * 建一个终端。
 *
 * @param host - 挂载元素（必须已经在文档里且有盒子尺寸）。
 * @param options - 选项。
 * @returns 句柄。
 */
export function createTerminal(host: HTMLElement, options: TerminalChunkOptions): TerminalChunkHandle {
  installXtermStyles()
  const terminal = new Terminal({
    // 对比度下限：某些主题的前景色和背景色太近，光标/文字会看不见。
    minimumContrastRatio: 4.5,
    cursorBlink: true,
    fontFamily: options.fontFamily,
    fontSize: options.fontSize > 0 ? options.fontSize : DEFAULT_FONT_SIZE,
    scrollback: options.scrollback,
    disableStdin: options.readOnly,
  })
  const fitAddon = new FitAddon()
  terminal.loadAddon(fitAddon)
  terminal.open(host)

  // 调色板与光标观察必须在 open() 之后建：两者都要 `terminal.parser` / DOM。
  const palette = new TerminalPalette(terminal)
  const theme = readTheme(host)
  palette.update(theme.background, theme.foreground)
  const cursor = observeTerminalCursor(terminal, host, () => palette.cursor)
  setLabel(terminal, options.label)

  // 链接能力：Ctrl/Cmd+点击开 URL（实现说明见 link-provider.ts）。
  // 落点由正文注入 —— 优先 DSH 右栏浏览器页签，不可用才回退系统浏览器
  // （规则见 src/link-target.ts；块里拿不到 ctx，所以不在这里决定）。
  const links = installTerminalLinks(terminal, {
    open: options.openUrl,
    openFile: options.openFile,
    fileBase: options.fileBase,
  })
  const input = terminal.onData((data) => {
    options.onData(data)
  })

  return {
    write(data, onDone) {
      if (onDone === undefined) terminal.write(data)
      else terminal.write(data, onDone)
    },
    reset(cols, rows) {
      terminal.reset()
      terminal.resize(cols, rows)
    },
    resize(cols, rows) {
      terminal.resize(cols, rows)
    },
    fit() {
      try {
        const dimensions = fitAddon.proposeDimensions()
        if (dimensions === undefined) return undefined
        if (!Number.isFinite(dimensions.cols) || !Number.isFinite(dimensions.rows)) return undefined
        // 太小的尺寸会被宿主拒绝（PTY 侧也有下限），也算"算不出来"。
        if (dimensions.cols < 2 || dimensions.rows < 1) return undefined
        terminal.resize(dimensions.cols, dimensions.rows)
        return { cols: dimensions.cols, rows: dimensions.rows }
      } catch {
        // 容器不可见（display:none）时测量会抛 —— 忽略，等 ResizeObserver 再调。
        return undefined
      }
    },
    setReadOnly(readOnly) {
      terminal.options.disableStdin = readOnly
    },
    setFont(fontFamily, fontSize) {
      const size = fontSize > 0 ? fontSize : DEFAULT_FONT_SIZE
      if (terminal.options.fontFamily === fontFamily && terminal.options.fontSize === size) return false
      terminal.options.fontFamily = fontFamily
      terminal.options.fontSize = size
      return true
    },
    setLabel(label) {
      setLabel(terminal, label)
    },
    applyTheme() {
      const next = readTheme(host)
      palette.update(next.background, next.foreground)
    },
    focus() {
      terminal.focus()
    },
    dispose() {
      input.dispose()
      links?.()
      cursor.dispose()
      palette.dispose()
      terminal.dispose()
    },
  }
}

/**
 * 设置读屏标签。
 *
 * @param terminal - xterm 实例。
 * @param label - 文案。
 */
function setLabel(terminal: Terminal, label: string): void {
  terminal.textarea?.setAttribute('aria-label', label)
}

/**
 * 从挂载元素读出主题色。
 *
 * 颜色来自 CSS 令牌（`--dsw-alias-bg-base` / `--dsw-alias-label-primary`），
 * 所以这里**读计算样式**而不是写死色值：换主题、换皮肤不用改代码。
 *
 * @param host - 挂载元素。
 * @returns 背景色与前景色（CSS 颜色字符串）。
 */
function readTheme(host: HTMLElement): { background: string; foreground: string } {
  const style = getComputedStyle(host)
  return { background: resolveBackground(style.backgroundColor), foreground: style.color }
}

/**
 * 解析出真正可见的背景色。
 *
 * 如果容器背景是透明的（样式还没生效 / 令牌被皮肤删掉），就用页面底色兜底 ——
 * 否则 xterm 会把整块画成透明，选区、光标对比度全跟着算错。
 *
 * @param own - 容器自己的背景色。
 * @returns 不透明的背景色（拿不到就原样返回）。
 */
function resolveBackground(own: string): string {
  const parsed = parseColor(own)
  if (parsed !== undefined && parsed.alpha > 0) return own
  const body = getComputedStyle(document.body).backgroundColor
  const fallback = parseColor(body)
  if (fallback !== undefined && fallback.alpha > 0) return body
  return own
}

/* ═════════════════════════ 调色板（OSC 颜色覆盖） ═════════════════════════ */

/** xterm 主题里 16 个 ANSI 色的键名（顺序与 OSC 4 的索引一致）。 */
const ANSI_KEYS = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const

/** 三个"特殊色"的键名（OSC 10/11/12 分别对应它们）。 */
const SPECIAL_KEYS = ['foreground', 'background', 'cursor'] as const

/** 特殊色键名。 */
type SpecialKey = (typeof SPECIAL_KEYS)[number]

/**
 * 令牌色 + 程序自定色的合成分辨率。
 *
 * 平台同款做法：令牌色是"默认值"，程序发来的 OSC 覆盖是"补丁"。主题变化时只
 * 换默认值，**不能把程序定义过的颜色冲掉**（很多 TUI 靠它画自己的配色）。
 */
class TerminalPalette {
  private readonly terminal: Terminal
  private readonly subscriptions: IDisposable[]
  private defaults: ITheme = {}
  private readonly indexed = new Map<number, string>()
  private readonly special = new Map<SpecialKey, string>()

  /**
   * @param terminal - 已经 `open()` 的 xterm 实例。
   */
  constructor(terminal: Terminal) {
    this.terminal = terminal
    const observe = (code: number, change: (data: string) => void): IDisposable =>
      terminal.parser.registerOscHandler(code, (data) => {
        change(data)
        // 返回 false：只观察，不吞掉 xterm 自己的颜色处理。
        return false
      })
    const subscriptions: IDisposable[] = []

    // OSC 4：设置调色板索引色。
    subscriptions.push(
      observe(4, (data) => {
        const parts = data.split(';')
        for (let index = 0; index + 1 < parts.length; index += 2) {
          const slot = colorIndex(parts[index])
          const color = oscColor(parts[index + 1])
          if (slot !== undefined && color !== undefined) this.indexed.set(slot, color)
        }
      }),
    )

    // OSC 104：重置调色板（空参数 = 全清）。
    subscriptions.push(
      observe(104, (data) => {
        if (data === '') this.indexed.clear()
        else {
          for (const part of data.split(';')) {
            const slot = colorIndex(part)
            if (slot !== undefined) this.indexed.delete(slot)
          }
        }
        this.apply()
      }),
    )

    // OSC 10/11/12：前景 / 背景 / 光标色；110/111/112 是各自的复位。
    SPECIAL_KEYS.forEach((key, offset) => {
      subscriptions.push(
        observe(10 + offset, (data) => {
          for (const [index, part] of data.split(';').entries()) {
            const target = SPECIAL_KEYS[offset + index]
            const color = oscColor(part)
            if (target !== undefined && color !== undefined) this.special.set(target, color)
          }
        }),
      )
      subscriptions.push(
        observe(110 + offset, () => {
          this.special.delete(key)
          this.apply()
        }),
      )
    })
    this.subscriptions = subscriptions
  }

  /**
   * 换默认色（主题变化时调）。
   *
   * @param background - 解析后的不透明背景色。
   * @param foreground - 前景色。
   */
  update(background: string, foreground: string): void {
    if (this.defaults.background === background && this.defaults.foreground === foreground) return
    this.defaults = {
      background,
      foreground,
      cursor: foreground,
      cursorAccent: background,
      // 选区：用前景色做底、背景色做字（平台同款，不引入额外的令牌）。
      selectionBackground: foreground,
      selectionForeground: background,
      selectionInactiveBackground: foreground,
    }
    this.apply()
  }

  /** 当前光标色（含程序的 OSC 12 覆盖）。 */
  get cursor(): string | undefined {
    return this.special.get('cursor') ?? this.defaults.cursor
  }

  /** 卸载 OSC 观察者（必须在 xterm dispose 之前调）。 */
  dispose(): void {
    for (const subscription of this.subscriptions) subscription.dispose()
  }

  /** 把默认色 + 覆盖合成一个 xterm 主题并应用。 */
  private apply(): void {
    const theme: ITheme = { ...this.defaults }
    for (const [key, color] of this.special) theme[key] = color
    for (const [index, color] of this.indexed) {
      if (index < ANSI_KEYS.length) {
        const key = ANSI_KEYS[index]
        if (key !== undefined) theme[key] = color
      } else {
        const extended = theme.extendedAnsi ?? []
        extended[index - ANSI_KEYS.length] = color
        theme.extendedAnsi = extended
      }
    }
    this.terminal.options.theme = theme
  }
}

/**
 * 解析 OSC 调色板索引。
 *
 * @param value - OSC 参数里的一个片段。
 * @returns 0-255 的索引，不合法时为 `undefined`。
 */
function colorIndex(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/u.test(value)) return undefined
  const index = Number(value)
  return index < 256 ? index : undefined
}

/**
 * 解析 OSC 颜色值（`rgb:RR/GG/BB` 或 `#RGB` / `#RRGGBB` / `#RRGGBBAA` 等）。
 *
 * 形状照抄平台实现（包括各位宽的缩放规则），保证同一段输出在两边渲染一致。
 *
 * @param value - OSC 参数里的颜色片段。
 * @returns `#rrggbb` 形式，不合法时为 `undefined`。
 */
function oscColor(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const rgb = /^rgb:([\da-f]{1,4})\/([\da-f]{1,4})\/([\da-f]{1,4})$/iu.exec(value)
  if (rgb !== null) {
    const red = rgb[1]
    const green = rgb[2]
    const blue = rgb[3]
    if (red === undefined || green === undefined || blue === undefined) return undefined
    if (red.length !== green.length || red.length !== blue.length) return undefined
    const scale = 16 ** red.length - 1
    const channels = [red, green, blue].map((channel) =>
      Math.round((Number.parseInt(channel, 16) * 255) / scale)
        .toString(16)
        .padStart(2, '0'),
    )
    return `#${channels.join('')}`
  }
  if (!/^#(?:[\da-f]{3}){1,4}$/iu.test(value)) return undefined
  const width = (value.length - 1) / 3
  const channels = [value.slice(1, width + 1), value.slice(width + 1, 2 * width + 1), value.slice(2 * width + 1)]
  if (!channels.every((channel) => channel.length === channels[0]?.length)) return undefined
  return `#${channels
    .map((channel) => Number.parseInt(channel.padEnd(2, '0').slice(0, 2), 16).toString(16).padStart(2, '0'))
    .join('')}`
}

/* ═════════════════════════ 光标对比色 ═════════════════════════ */

/**
 * 逐帧保证光标可见。
 *
 * 光标落到有底色的单元格（`ls --color`、vim 选中、进度条）上时，默认光标色会
 * 和背景糊在一起。这里读光标格子的实际底色/字色，按对比度挑一个填充色，写进
 * CSS 变量由样式消费 —— 不改 xterm 输入/调色板，也不影响程序自己的配色。
 *
 * @param terminal - 已经 `open()` 的 xterm 实例。
 * @param node - 挂载元素（CSS 变量的作用域）。
 * @param preferredCursor - 当前"应该用的"光标色（令牌色或 OSC 12 覆盖）。
 * @returns 监听卸载函数。
 */
function observeTerminalCursor(
  terminal: Terminal,
  node: HTMLElement,
  preferredCursor: () => string | undefined,
): IDisposable {
  return terminal.onRender(() => {
    try {
      const cursor = node.querySelector<HTMLElement>('.xterm-cursor')
      if (cursor === null) return
      // 读单元格颜色时必须先摘掉光标类：我们自己的 CSS 会把光标背景改成
      // 高对比色，不摘读到的是"上一帧我们写的颜色"，会自锁在一个值上。
      cursor.classList.remove('xterm-cursor')
      let background: string
      let foreground: string
      try {
        const style = getComputedStyle(cursor)
        foreground = style.color
        background = opaqueColor(style.backgroundColor, () => getComputedStyle(node).backgroundColor)
      } finally {
        cursor.classList.add('xterm-cursor')
      }
      const preferred = opaqueColor(preferredCursor() ?? background, () => background)
      const backgroundLuminance = luminance(background)
      const preferredLuminance = luminance(preferred)
      // 对比度 ≥ 3 就用首选色；否则在深/浅背景上分别用白/黑，保证永远看得见。
      const contrast = (Math.max(backgroundLuminance, preferredLuminance) + 0.05) / (Math.min(backgroundLuminance, preferredLuminance) + 0.05)
      const fill = contrast >= 3 ? preferred : backgroundLuminance > 0.179 ? '#000000' : '#ffffff'
      node.style.setProperty('--dsh-devtools-terminal-cursor', fill)
      node.style.setProperty('--dsh-devtools-terminal-cursor-accent', luminance(fill) > 0.179 ? '#000000' : '#ffffff')
      node.style.setProperty('--dsh-devtools-terminal-cursor-cell-background', background)
      node.style.setProperty('--dsh-devtools-terminal-cursor-cell-foreground', foreground)
    } catch {
      // 渲染器重排/销毁期间 DOM 可能暂时对不上；光标颜色是锦上添花，不能把渲染打挂。
    }
  })
}

/** 解析后的颜色（分量 0-255，alpha 0-1）。 */
interface ParsedColor {
  readonly red: number
  readonly green: number
  readonly blue: number
  readonly alpha: number
}

/**
 * 解析 CSS 颜色。
 *
 * 浏览器给的计算值是 `rgb()` / `rgba()` 或十六进制，两种都认。
 *
 * @param color - CSS 颜色字符串。
 * @returns 分量；解析不了时为 `undefined`。
 */
function parseColor(color: string): ParsedColor | undefined {
  if (color.startsWith('#')) {
    const hex = color.slice(1)
    const width = hex.length === 3 || hex.length === 4 ? 1 : hex.length === 6 || hex.length === 8 ? 2 : 0
    if (width === 0) return undefined
    const read = (index: number): number => {
      const part = hex.slice(index * width, index * width + width)
      // 一位的简写（#f00）要展开成两位（ff），否则 0xf 会被当成 15。
      return Number.parseInt(width === 1 ? part + part : part, 16)
    }
    const alpha = hex.length === width * 3 ? 1 : read(3) / 255
    return { red: read(0), green: read(1), blue: read(2), alpha }
  }
  const parts = color.match(/[\d.]+/gu)
  if (parts === null || parts.length < 3) return undefined
  const red = parts[0]
  const green = parts[1]
  const blue = parts[2]
  if (red === undefined || green === undefined || blue === undefined) return undefined
  const alpha = parts[3] === undefined ? 1 : Number(parts[3])
  return { red: Number(red), green: Number(green), blue: Number(blue), alpha }
}

/**
 * 叠加到不透明背景上（半透明颜色先混色，再参与对比度计算）。
 *
 * @param color - 待处理颜色。
 * @param background - 背景色读取函数（只有需要混色时才调）。
 * @returns 不透明颜色（解析不了就原样返回）。
 */
function opaqueColor(color: string, background: () => string): string {
  const parsed = parseColor(color)
  if (parsed === undefined || parsed.alpha >= 1) return color
  const surface = parseColor(background())
  if (surface === undefined) return color
  const blend = (channel: number, base: number): number => Math.round(channel * parsed.alpha + base * (1 - parsed.alpha))
  return `rgb(${blend(parsed.red, surface.red)}, ${blend(parsed.green, surface.green)}, ${blend(parsed.blue, surface.blue)})`
}

/**
 * 相对亮度（WCAG 公式）。
 *
 * @param color - CSS 颜色。
 * @returns 0-1；解析不了时为 0（按黑处理，至少不会把光标写成黑色）。
 */
function luminance(color: string): number {
  const parsed = parseColor(color)
  if (parsed === undefined) return 0
  const channel = (value: number): number => {
    const scaled = value / 255
    return scaled <= 0.04045 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(parsed.red) + 0.7152 * channel(parsed.green) + 0.0722 * channel(parsed.blue)
}

/* ═════════════════════════ 注册 ═════════════════════════ */

const chunks = (globalThis as { __devtoolsTerminalChunk__?: Partial<TerminalChunkRegistry> })
  .__devtoolsTerminalChunk__ ?? {}
chunks.terminal = createTerminal
;(globalThis as { __devtoolsTerminalChunk__?: Partial<TerminalChunkRegistry> }).__devtoolsTerminalChunk__ = chunks
