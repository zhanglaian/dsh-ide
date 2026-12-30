/**
 * 终端正文自己的样式（注入 + 类名字符串）。
 *
 * ## 为什么和平台终端长得像
 *
 * 我们这个组件接管的是平台内置的 `terminal` 页签 —— 用户看到的还是同一个面板。
 * 所以几何照着平台那份 CSS 抄（flex 列、屏幕区撑满、状态行只在需要时出现），
 * 只换类名前缀；否则同一个页签在两种实现之间切换时会跳一下。
 *
 * ## 只写令牌，不写颜色
 *
 * 皮肤契约（根仓库 `test/design-tokens.test.mjs`）要求颜色来自 `--dsw-alias-*`。
 * 这里唯一"写死"的颜色是光标对比色，由懒加载块按单元格背景实时算出来，经 CSS
 * 变量传进来（见 `chunks/terminal.ts` 的 `observeTerminalCursor`）—— 它必须
 * 是具体色值，没法用令牌表达。
 *
 * ## 注入时机
 *
 * 模块加载时注入一次（`injectStyle` 按 id 幂等，热重载不会叠样式表）。正文是
 * 本包唯一使用这些类名的组件，不需要入口再记得调一次安装函数。
 */
import { injectStyle } from '../styles.js'

/** 样式表 id（与 `src/client/title.tsx` 的 id 风格一致）。 */
export const STYLE_ID = 'dsh-ide-terminal/body'

/** 类名（前缀统一 `dsh-devtools-terminal-`，避免和别的插件抢样式）。 */
export const cls = {
  /** 正文根节点（带 `data-devtools-terminal`）。 */
  root: 'dsh-devtools-terminal-root',
  /** 状态行（loading / 重连 / 只读 / 已退出）。 */
  status: 'dsh-devtools-terminal-status',
  /** 终端屏幕区（xterm 的容器）。 */
  screen: 'dsh-devtools-terminal-screen',
  /** xterm 真正挂载的元素（跟随屏幕区撑满）。 */
  host: 'dsh-devtools-terminal-host',
  /** 临时状态文字。 */
  muted: 'dsh-devtools-terminal-muted',
  /** 占位（把右侧按钮推到行尾）。 */
  spacer: 'dsh-devtools-terminal-spacer',
  /** 状态行 / 空态里的按钮。 */
  button: 'dsh-devtools-terminal-button',
  /** 错误段落。 */
  error: 'dsh-devtools-terminal-error',
  /** 空态（缺终端 / 缺服务）。 */
  empty: 'dsh-devtools-terminal-empty',
  /** 空态主文案。 */
  emptyMessage: 'dsh-devtools-terminal-empty-message',
  /** 空态次要说明（宿主错误原文）。 */
  emptyDetail: 'dsh-devtools-terminal-empty-detail',
  /** xterm 初始化失败的覆盖层。 */
  failure: 'dsh-devtools-terminal-failure',
} as const

/** 全部 CSS。 */
const CSS = `
.dsh-devtools-terminal-root {
  box-sizing: border-box;
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  padding-top: 8px;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
}

/* ─────────────────────── 状态行 ─────────────────────── */
/* 只在"还没连上 / 连上但不可写 / 已经结束"时出现，连上以后一行都不画（平台同款：
   右侧栏本来就不宽，常驻工具条是纯浪费）。 */
.dsh-devtools-terminal-status {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 5px 12px;
  background: var(--dsw-alias-bg-layer-2);
}
.dsh-devtools-terminal-spacer { flex: 1 1 auto; }
.dsh-devtools-terminal-muted { color: var(--dsw-alias-label-tertiary); font-size: 11.5px; }
.dsh-devtools-terminal-button {
  flex: none;
  padding: 2px 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  line-height: 1.6;
  cursor: pointer;
}
.dsh-devtools-terminal-button:hover { background: var(--dsw-alias-interactive-bg-hover); }

/* ─────────────────────── 终端屏幕 ─────────────────────── */
/* 屏幕区必须真的撑满：xterm 靠容器的盒子尺寸算行列，高度塌了就是 0 行。 */
.dsh-devtools-terminal-screen {
  position: relative;
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  padding: 8px;
  overflow: hidden;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
}
/* 主题色也从这里读（懒加载块读这个元素的计算样式），所以背景写在这一层。 */
.dsh-devtools-terminal-host {
  position: relative;
  width: 100%;
  height: 100%;
  background: var(--dsw-alias-bg-base);
}
.dsh-devtools-terminal-host .xterm { height: 100%; }
/* xterm 自己的 .xterm-viewport 默认是 #000，不盖掉会在浅色主题下露黑边。 */
.dsh-devtools-terminal-host .xterm-viewport { background: var(--dsw-alias-bg-base); }

/* ─────────────────────── 光标 ─────────────────────── */
/* 光标颜色由懒加载块逐帧算（保证在任何单元格背景上都看得见），这里是消费端。
   --dsh-devtools-terminal-cursor-* 由 chunks/terminal.ts 写在 host 的行内样式上。 */
.dsh-devtools-terminal-host .xterm-cursor { opacity: 1; }
.dsh-devtools-terminal-host .xterm .xterm-rows .xterm-cursor.xterm-cursor-block {
  background-color: var(--dsh-devtools-terminal-cursor);
  color: var(--dsh-devtools-terminal-cursor-accent);
}
.dsh-devtools-terminal-host .xterm .xterm-rows .xterm-cursor.xterm-cursor-block:not(.xterm-cursor-blink) {
  background-color: var(--dsh-devtools-terminal-cursor) !important;
  color: var(--dsh-devtools-terminal-cursor-accent) !important;
}
.dsh-devtools-terminal-host .xterm .xterm-rows .xterm-cursor.xterm-cursor-outline {
  outline-color: var(--dsh-devtools-terminal-cursor);
}
.dsh-devtools-terminal-host .xterm .xterm-rows .xterm-cursor.xterm-cursor-bar {
  box-shadow: 1px 0 0 var(--dsh-devtools-terminal-cursor) inset;
}
.dsh-devtools-terminal-host .xterm .xterm-rows .xterm-cursor.xterm-cursor-underline {
  border-bottom-color: var(--dsh-devtools-terminal-cursor);
}
@keyframes dsh-devtools-terminal-cursor-blink {
  0% {
    background-color: var(--dsh-devtools-terminal-cursor);
    color: var(--dsh-devtools-terminal-cursor-accent);
  }
  50% {
    background-color: var(--dsh-devtools-terminal-cursor-cell-background);
    color: var(--dsh-devtools-terminal-cursor-cell-foreground);
  }
}
.dsh-devtools-terminal-host .xterm .xterm-rows.xterm-focus .xterm-cursor.xterm-cursor-block.xterm-cursor-blink {
  animation: 1s step-end infinite dsh-devtools-terminal-cursor-blink;
}

/* ─────────────────────── 错误与空态 ─────────────────────── */
.dsh-devtools-terminal-error {
  flex: none;
  margin: 0;
  padding: 10px 12px;
  overflow-wrap: anywhere;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
}
.dsh-devtools-terminal-empty {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 16px;
  min-height: 0;
  padding: 24px;
  overflow: auto;
  text-align: center;
}
.dsh-devtools-terminal-empty-message {
  max-width: 28ch;
  margin: 0;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.dsh-devtools-terminal-empty-detail {
  max-width: 40ch;
  margin: 0;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11.5px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
/* xterm 建不起来（懒加载块 404 / 浏览器不兼容）时的覆盖层：终端区不能留一块
   黑屏让人猜，要给错误原文和重试。 */
.dsh-devtools-terminal-failure {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 24px;
  text-align: center;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
}
`

injectStyle(STYLE_ID, CSS)
