/**
 * 编辑器主题与语法配色 —— **零硬编码颜色**，配色与官方代码预览同源。
 *
 * ## 皮肤契约
 *
 * 只用平台令牌。主题切换（浅色/深色）由平台换令牌实现，写死颜色的插件在换主题时
 * 会变成一块突兀的补丁。
 *
 * ## 为什么用官方 `--shiki-token-*`，而不是 `--dsw-alias-*` 语义色
 *
 * 上一版把语法类别映射到语义色（关键字 = `brand-primary`、数字 = `state-warn-primary`、
 * 函数 = `label-primary-bluish`……）。真实 GUI 里和官方对不上，原因很具体：
 *
 * - `brand-primary` 在浅色下等于 `label-primary`（#0f1115）、深色下等于 #f9fafb ——
 *   **关键字根本没有颜色**，和正文一样；
 * - `label-primary-bluish` 在深色下也等于正文色 —— 函数名 / 类型名在深色里同样消失；
 * - 数字被画成琥珀色（`state-warn-primary`），而官方预览里数字/常量是蓝色；
 * - 变量是正文色，官方预览里大多数标识符是蓝色、函数/类型是紫色。
 *
 * 官方代码预览（`dsh-client-ui-sidebar-documentpreview` 的 `CodeBody` → 共享
 * `CodeBlock`）走 shiki，主题是 `dsh-client-ui-theme` 的 `shiki.css`：那套样式给出了
 * **语法专用**令牌 `--shiki-token-*`（constant / string / comment / keyword /
 * parameter / function / string-expression / punctuation / link）。官方聊天里的代码块、
 * 右栏文档预览用的是同一个色源。
 *
 * 所以这里把 CodeMirror 的 tag 映射到这套官方令牌：编辑器和官方预览**同一个色源**，
 * 换主题时一起换，不再各调一套调色板。
 *
 * ## 为什么"正文色"不用 `--shiki-foreground`
 *
 * 实测：`shiki.css` 把 `--shiki-foreground` 定义在 `:root` 上，值却是
 * `var(--dsw-alias-label-primary)`，而后者定义在 `body` 上 —— 在 `:root` 求值时引用
 * 不到，整条自定义属性变成 guaranteed-invalid（浏览器里读出来是空串，`color:
 * var(--shiki-foreground)` 会静默失效）。所以正文色用 `--dsw-alias-label-primary`，
 * 和官方实际渲染出来的前景色一致。
 *
 * ## 映射表（CodeMirror tag → 官方 shiki 令牌）
 *
 * | 语法类别 | CodeMirror tag | 令牌 | 官方 TextMate scope |
 * |---|---|---|---|
 * | 关键字 | `keyword` 家族 | `token-keyword` | `keyword`、`storage.type`… |
 * | 运算符 | 各 `operator` 家族 | `token-keyword` | `keyword.operator`（官方运算符是粉的） |
 * | 字符串 | `string` / `character` | `token-string` | `string` |
 * | 模板串 / 正则 / 转义 | `special(string)` / `regexp` / `escape` | `token-string-expression` | `string.template`、`string.regexp` |
 * | 数字 / 布尔 / null / this | `number` / `bool` / `null` / `self` | `token-constant` | `constant.numeric`、`constant.language`、`variable.language.this` |
 * | super | `atom` | `token-function` | `support.function`（官方 super 是紫的） |
 * | 标识符 / 变量 | `name` / `variableName` | `token-constant` | `variable.other.*`、`meta.property-name` |
 * | 函数 / 类 / 类型 / 命名空间 | `function(...)` / `className` / `typeName` / `namespace` | `token-function` | `entity.name.function`、`entity.name.type` |
 * | 属性名 / 对象键 | `propertyName` | 正文 | 官方属性名是正文色 |
 * | HTML/XML 标签名 | `tagName` | `token-string-expression` | `entity.name.tag` |
 * | HTML/JSX 属性名 | `attributeName` | `token-function` | `entity.other.attribute-name` |
 * | 注释 | `comment` 家族 | `token-comment` | `comment` |
 * | 标点 / 分隔符 | `punctuation` / `separator` | `token-punctuation` | `punctuation.separator` |
 * | 括号 | `bracket` 家族 | 正文 | 官方括号是正文色（不是灰的） |
 * | 链接 / URL | `link` / `url` | `token-link` | `markup.underline.link` |
 * | 非法 | `invalid` | `state-error-primary` | —（官方主题没有 invalid 令牌） |
 *
 * ## 已知的近似
 *
 * CodeMirror 的 tag 是**语言无关**的，官方 shiki 用的是每门语言各自的 TextMate scope，
 * 所以有两处只能近似：
 *
 * 1. 参数和局部变量在 Lezer JS 里都是 `definition(variableName)`，分不出来 ——
 *    统一走变量色（官方 TS 里参数也是正文/变量色，Python 才是橙色参数）；
 * 2. JSON 的键在 CodeMirror 里是 `propertyName`（正文色），官方 shiki 是
 *    `token-keyword`（粉色）。这里选正文色：对象键用粉色在编辑器里噪音太大。
 */
import { EditorView } from '@codemirror/view'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import type { Extension } from '@codemirror/state'

/** 编辑器外壳。 */
const shell = EditorView.theme({
  '&': {
    height: '100%',
    fontSize: '12.5px',
    fontFamily: 'var(--dsw-font-family)',
    color: 'var(--dsw-alias-label-primary)',
    backgroundColor: 'transparent',
  },
  '&.cm-editor.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    lineHeight: '1.55',
    overflow: 'auto',
  },
  /*
   * 自定义 I 型文字光标：**白描边 + 黑芯**，深浅背景都能看见。
   *
   * 原生 `text` 光标由系统决定颜色：macOS 深色外观 + 浅色页面（或反过来）时
   * 会是白色，压在浅色代码背景上直接消失（用户实拍"找不到鼠标"）。cursor
   * 图片不能继承 CSS 变量，所以这里固定用黑白两层描边 —— 它是**对比度件**，
   * 不属于主题皮肤，不随浅色 / 深色令牌变。
   */
  '.cm-content': {
    padding: '8px 0',
    caretColor: 'var(--dsw-alias-label-primary)',
    cursor:
      'url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2218%22 height=%2218%22 viewBox=%220 0 18 18%22%3E%3Cpath d=%22M9 2v14M6 2h6M6 16h6%22 fill=%22none%22 stroke=%22%23fff%22 stroke-width=%224%22 stroke-linecap=%22round%22/%3E%3Cpath d=%22M9 2v14M6 2h6M6 16h6%22 fill=%22none%22 stroke=%22%23000%22 stroke-width=%221.5%22 stroke-linecap=%22round%22/%3E%3C/svg%3E") 9 9, text',
  },
  '.cm-line': { padding: '0 10px' },
  /*
   * 行号栏**不跟着光标变色**（用户 2026-12-10 实拍：点哪一行，那一格行号就变灰）。
   *
   * 两条都要：
   * - `user-select: none`：行号是文字节点，从正文往左拖着选会把带数字的 gutter
   *   一起选上，浏览器用 `::selection` 给它们刷一层选中色 —— 看着也像"行号栏变了"；
   * - 不装 `highlightActiveLineGutter()`（见 `CodeEditor.tsx`）：那一层灰底就是这么来的。
   * 断点圆点与行号本身就是行号栏的全部内容，和 IDEA 一样不随焦点变化。
   */
  '.cm-gutters': {
    backgroundColor: 'transparent',
    color: 'var(--dsw-alias-label-tertiary)',
    border: 'none',
    borderRight: '1px solid var(--dsw-alias-border-l2)',
    userSelect: 'none',
  },
  /*
   * 行号格是断点圆点的容器（`debug.ts` 把圆点喂给 `lineNumberMarkers`）：
   * `position: relative` 让圆点能绝对定位在数字正中间，有断点时数字已经不被
   * 画出来了（CodeMirror 的规则），所以圆点看起来就是"压在行号上"。
   *
   * 内边距压到 4px（原 12/8px）：用户要求"行号栏尽量缩小"。
   */
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 4px', position: 'relative' },
  /*
   * 只有调试服务在时（`debug.ts` 往编辑器根节点挂 `dsh-files-has-debug`）
   * 行号才是可点断点的：那时才出现手形光标。
   */
  '&.dsh-files-has-debug .cm-lineNumbers .cm-gutterElement': { cursor: 'pointer' },
  /*
   * 折叠 gutter：IDEA 那种安静的折箭。
   *
   * - 列宽 12px、图标 12px（用户反馈"可以稍微大一点点"；再大就抢正文了）；
   * - **整列默认透明**，鼠标进入**任意 gutter 区域**（行号 / 信号列 / 折箭列）
   *   才显形 —— 用户原话："鼠标放到行号、启动图标那些地方，收缩图标也要出来"；
   *   列宽保留，所以显隐不会有布局跳动；
   * - 折箭仍可点，只是看不见；`transition` 让出现/消失不突兀。
   */
  '.cm-foldGutter': {
    width: '12px',
    opacity: '0',
    transition: 'opacity 120ms ease',
  },
  '.cm-gutters:hover .cm-foldGutter': { opacity: '1' },
  '.cm-gutters:focus-within .cm-foldGutter': { opacity: '1' },
  '.cm-foldGutter .cm-gutterElement': {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '12px',
  },
  '.cm-foldGutter span': {
    padding: '0',
    fontSize: '12px',
    lineHeight: '1',
    opacity: '0.8',
  },
  '.cm-activeLine': { backgroundColor: 'var(--dsw-alias-interactive-bg-hover)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--dsw-alias-bg-document-selection)',
  },
  /*
   * 插入光标：2px（默认 1px 在白底 / 密集代码里太细，扫一眼找不到），
   * 颜色仍用正文主色 —— 浅色下是近黑、深色下是近白，跟随主题。
   */
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--dsw-alias-label-primary)',
    borderLeftWidth: '2px',
  },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
    backgroundColor: 'var(--dsw-alias-bg-multi-select)',
    outline: 'none',
  },
  '.cm-nonmatchingBracket': { color: 'var(--dsw-alias-state-error-primary)' },
  '.cm-searchMatch': { backgroundColor: 'var(--dsw-alias-bg-multi-select)' },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'var(--dsw-alias-brand-primary)',
  },
  '.cm-panels': {
    backgroundColor: 'var(--dsw-alias-bg-layer-2)',
    color: 'var(--dsw-alias-label-primary)',
    border: 'none',
  },
  '.cm-panels input, .cm-panels button': {
    font: 'inherit',
    color: 'inherit',
    backgroundColor: 'var(--dsw-alias-bg-layer-3)',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: '4px',
    padding: '2px 6px',
  },
  /*
   * 通用 tooltip（补全弹窗另有更细的一套，见 `completion-extension.ts`）。
   *
   * ★ 底色用跟随主题的浮层表面，不是 `--dsw-alias-tooltip-bg`：那个令牌是反色的
   * （浅色主题下深灰 #2c2c2e），配 `--dsw-alias-label-primary`（浅色主题下近黑）
   * 就是黑字压深灰。浅色主题的浮层还要靠边框 + 阴影和白色正文区分开。
   */
  '.cm-tooltip': {
    backgroundColor: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: 'var(--dsw-radius-sm)',
  },
  '.cm-tooltip-autocomplete ul li[aria-selected]': {
    backgroundColor: 'var(--dsw-alias-interactive-bg-hover-accent)',
    color: 'var(--dsw-alias-label-primary)',
  },
  '.cm-foldPlaceholder': {
    backgroundColor: 'var(--dsw-alias-bg-layer-3)',
    border: 'none',
    color: 'var(--dsw-alias-label-tertiary)',
  },

  /*
   * ── 查找 / 替换面板（`search-panel.ts`）──────────────────────────────
   *
   * 面板容器默认是 `position: sticky` 的整行，会把正文顶下去。`mount()` 给容器
   * 加了 `dsh-files-find-host` 类，这里把它摘出文档流 —— `.cm-editor` 本身是
   * `position: relative`，于是卡片浮在正文右上角，不占高度、不盖住左侧代码。
   *
   * `pointer-events` 一关一开：容器透明区域可以点穿到正文，卡片本身可交互。
   */
  '.cm-panels.dsh-files-find-host': {
    position: 'absolute',
    top: '0',
    left: '0',
    right: '0',
    zIndex: '300',
    padding: '0',
    border: 'none',
    backgroundColor: 'transparent',
    pointerEvents: 'none',
  },
  /*
   * 同一容器里还可能有 `Mod-Alt-G` 的「转到行」对话框（CodeMirror 的面板共享
   * 一个 `.cm-panels` 包装）。容器被摘出文档流 + 关了 pointer-events，对话框
   * 必须自己把交互和底色要回来，否则两个面板同时开着时它点不动、也看不清。
   */
  '.cm-panels.dsh-files-find-host .cm-dialog': {
    pointerEvents: 'auto',
    backgroundColor: 'var(--dsw-alias-bg-layer-2)',
    borderBottom: '1px solid var(--dsw-alias-border-l2)',
  },
  '@keyframes dsh-files-find-in': {
    from: { opacity: '0', transform: 'translateY(-4px)' },
    to: { opacity: '1', transform: 'translateY(0)' },
  },
  '.dsh-files-find': {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: '3px',
    width: 'min(440px, calc(100% - 24px))',
    margin: '8px 12px 0 auto',
    padding: '5px',
    pointerEvents: 'auto',
    background: 'var(--dsw-alias-bg-layer-2)',
    color: 'var(--dsw-alias-label-primary)',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: 'var(--dsw-radius-md)',
    boxShadow: 'var(--dsw-shadow-lv2)',
    fontFamily: 'var(--dsw-font-family)',
    fontSize: '12px',
    lineHeight: '1.4',
    animation: 'dsh-files-find-in 120ms ease-out',
  },
  /* `hidden` 要压过下面这些 `display: flex` 的类；否则替换行收不起来。 */
  '.dsh-files-find [hidden]': { display: 'none !important' },
  '.dsh-files-find-row': {
    display: 'flex',
    alignItems: 'center',
    gap: '2px',
    minWidth: '0',
  },
  '.dsh-files-find-spacer': {
    flex: '0 0 22px',
    width: '22px',
    height: '22px',
  },
  '.dsh-files-find-input': {
    boxSizing: 'border-box',
    flex: '1 1 auto',
    minWidth: '0',
    height: '23px',
    padding: '0 6px',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: 'var(--dsw-radius-sm)',
    backgroundColor: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: '12px',
    lineHeight: '21px',
    transition: 'border-color 120ms ease',
  },
  '.dsh-files-find-input::placeholder': {
    color: 'var(--dsw-alias-label-tertiary)',
    opacity: '1',
  },
  '.dsh-files-find-input:hover': { borderColor: 'var(--dsw-alias-border-l3)' },
  '.dsh-files-find-input:focus-visible': {
    outline: 'var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))',
    outlineOffset: '1px',
    borderColor: 'var(--dsw-alias-state-business-primary)',
  },
  '.dsh-files-find[data-state="error"] .dsh-files-find-input[name="search"]': {
    borderColor: 'var(--dsw-alias-state-error-primary)',
  },
  '.dsh-files-find-count': {
    flex: '0 0 auto',
    minWidth: '30px',
    padding: '0 2px',
    textAlign: 'right',
    color: 'var(--dsw-alias-label-tertiary)',
    fontSize: '11px',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  '.dsh-files-find[data-state="empty"] .dsh-files-find-count': {
    color: 'var(--dsw-alias-label-secondary)',
  },
  '.dsh-files-find[data-state="error"] .dsh-files-find-count': {
    color: 'var(--dsw-alias-state-error-primary)',
  },
  '.dsh-files-find-btn': {
    boxSizing: 'border-box',
    display: 'inline-flex',
    flex: '0 0 auto',
    alignItems: 'center',
    justifyContent: 'center',
    width: '22px',
    height: '22px',
    padding: '0',
    border: '0',
    borderRadius: 'var(--dsw-radius-sm)',
    backgroundColor: 'transparent',
    color: 'var(--dsw-alias-label-secondary)',
    cursor: 'pointer',
    transition: 'background-color 120ms ease, color 120ms ease',
  },
  '.dsh-files-find-btn:hover:not(:disabled)': {
    backgroundColor: 'var(--dsw-alias-interactive-bg-hover)',
    color: 'var(--dsw-alias-label-primary)',
  },
  '.dsh-files-find-btn:active:not(:disabled)': {
    backgroundColor: 'var(--dsw-alias-interactive-bg-active)',
  },
  '.dsh-files-find-btn:focus-visible': {
    outline: 'var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))',
    outlineOffset: '1px',
  },
  '.dsh-files-find-btn:disabled': { opacity: '0.4', cursor: 'default' },
  '.dsh-files-find-btn svg': { display: 'block', width: '14px', height: '14px' },
  '.dsh-files-find-expand': {
    boxSizing: 'border-box',
    display: 'inline-flex',
    flex: '0 0 auto',
    alignItems: 'center',
    justifyContent: 'center',
    width: '22px',
    height: '22px',
    padding: '0',
    border: '0',
    borderRadius: 'var(--dsw-radius-sm)',
    backgroundColor: 'transparent',
    color: 'var(--dsw-alias-label-secondary)',
    cursor: 'pointer',
    transition: 'background-color 120ms ease, color 120ms ease',
  },
  '.dsh-files-find-expand:hover': {
    backgroundColor: 'var(--dsw-alias-interactive-bg-hover)',
    color: 'var(--dsw-alias-label-primary)',
  },
  '.dsh-files-find-expand:focus-visible': {
    outline: 'var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))',
    outlineOffset: '1px',
  },
  '.dsh-files-find-expand svg': {
    display: 'block',
    width: '14px',
    height: '14px',
    transition: 'transform 120ms ease',
  },
  '.dsh-files-find[data-replace="true"] .dsh-files-find-expand svg': { transform: 'rotate(90deg)' },
  '.dsh-files-find-toggle': {
    boxSizing: 'border-box',
    flex: '0 0 auto',
    minWidth: '22px',
    height: '22px',
    padding: '0 4px',
    border: '0',
    borderRadius: 'var(--dsw-radius-sm)',
    backgroundColor: 'transparent',
    color: 'var(--dsw-alias-label-tertiary)',
    fontFamily: 'inherit',
    fontSize: '11px',
    lineHeight: '1',
    cursor: 'pointer',
    transition: 'background-color 120ms ease, color 120ms ease',
  },
  '.dsh-files-find-toggle:hover': {
    backgroundColor: 'var(--dsw-alias-interactive-bg-hover)',
    color: 'var(--dsw-alias-label-secondary)',
  },
  '.dsh-files-find-toggle[data-kind="word"]': {
    textDecoration: 'underline',
    textUnderlineOffset: '2px',
  },
  '.dsh-files-find-toggle[aria-pressed="true"]': {
    backgroundColor: 'var(--dsw-alias-interactive-bg-active)',
    color: 'var(--dsw-alias-label-primary)',
  },
  '.dsh-files-find-toggle:focus-visible': {
    outline: 'var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))',
    outlineOffset: '1px',
  },
  '.dsh-files-find-action': {
    boxSizing: 'border-box',
    flex: '0 0 auto',
    height: '23px',
    padding: '0 8px',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: 'var(--dsw-radius-sm)',
    backgroundColor: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-secondary)',
    fontFamily: 'inherit',
    fontSize: '11.5px',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    transition: 'background-color 120ms ease, color 120ms ease, border-color 120ms ease',
  },
  '.dsh-files-find-action:hover:not(:disabled)': {
    backgroundColor: 'var(--dsw-alias-interactive-bg-hover)',
    borderColor: 'var(--dsw-alias-border-l3)',
    color: 'var(--dsw-alias-label-primary)',
  },
  '.dsh-files-find-action:active:not(:disabled)': {
    backgroundColor: 'var(--dsw-alias-interactive-bg-active)',
  },
  '.dsh-files-find-action:focus-visible': {
    outline: 'var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))',
    outlineOffset: '1px',
  },
  '.dsh-files-find-action:disabled': { opacity: '0.4', cursor: 'default' },
  '@media (prefers-reduced-motion: reduce)': {
    '.dsh-files-find': { animation: 'none' },
    '.dsh-files-find-expand svg, .dsh-files-find-btn, .dsh-files-find-toggle, .dsh-files-find-action, .dsh-files-find-input': {
      transition: 'none',
    },
    '.cm-foldGutter': { transition: 'none' },
  },
})

/** 语法配色（与官方 shiki 主题同一个色源）。 */
const highlight = HighlightStyle.define([
  // ── 关键字 ────────────────────────────────────────────────────────────
  // 官方 shiki 主题把 keyword、storage.*、modifier 都归到 token-keyword（粉色）。
  // null / atom / self 是 keyword 的子 tag，这里用更具体的规则覆盖。
  { tag: [tags.keyword, tags.controlKeyword, tags.moduleKeyword], color: 'var(--shiki-token-keyword)' },
  { tag: [tags.definitionKeyword, tags.modifier, tags.operatorKeyword], color: 'var(--shiki-token-keyword)' },
  // ── 运算符：官方（shiki css-variables 主题）把运算符也归到 keyword 色 ──
  { tag: [tags.operator, tags.definitionOperator, tags.updateOperator], color: 'var(--shiki-token-keyword)' },
  { tag: [tags.arithmeticOperator, tags.logicOperator, tags.bitwiseOperator], color: 'var(--shiki-token-keyword)' },
  { tag: [tags.compareOperator, tags.typeOperator, tags.controlOperator], color: 'var(--shiki-token-keyword)' },
  // 箭头函数 `=>` 在 Lezer 里是 `function(punctuation)`，官方把它当 keyword 粉。
  { tag: [tags.function(tags.punctuation)], color: 'var(--shiki-token-keyword)' },
  // 成员访问的 `.` / `?.` 官方是正文色（keyword.operator.accessor → foreground）。
  { tag: [tags.derefOperator], color: 'var(--dsw-alias-label-primary)' },
  // ── 字符串 / 字面量 ───────────────────────────────────────────────────
  { tag: [tags.string, tags.character], color: 'var(--shiki-token-string)' },
  { tag: [tags.special(tags.string), tags.regexp], color: 'var(--shiki-token-string-expression)' },
  // 转义序列是字符串的一部分，跟随普通字符串的绿（官方不单独着色）。
  { tag: [tags.escape], color: 'var(--shiki-token-string)' },
  // 常量：数字 / 布尔 / null / this —— 官方都是蓝色（token-constant）。
  { tag: [tags.number, tags.bool, tags.null, tags.self], color: 'var(--shiki-token-constant)' },
  // super 在官方是紫色（support.function → token-function）。
  { tag: [tags.atom], color: 'var(--shiki-token-function)' },
  // ── 注释 ─────────────────────────────────────────────────────────────
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: 'var(--shiki-token-comment)' },
  // ── 标识符与命名 ──────────────────────────────────────────────────────
  // 官方 TS 语法里绝大多数标识符是 variable.other.* → token-constant（蓝）。
  // name 是 variableName / className / namespace 等的基 tag，靠更具体的规则分流。
  { tag: [tags.name, tags.variableName], color: 'var(--shiki-token-constant)' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: 'var(--shiki-token-function)' },
  { tag: [tags.className, tags.typeName, tags.namespace], color: 'var(--shiki-token-function)' },
  { tag: [tags.definition(tags.className), tags.definition(tags.typeName)], color: 'var(--shiki-token-function)' },
  // 属性名 / 对象键：官方是正文色（不是变量蓝，避免整屏蓝色）。
  { tag: [tags.propertyName, tags.definition(tags.propertyName)], color: 'var(--dsw-alias-label-primary)' },
  // HTML/XML 标签名 → entity.name.tag → token-string-expression（绿）。
  { tag: [tags.tagName], color: 'var(--shiki-token-string-expression)' },
  // HTML/JSX 属性名 → entity.other.attribute-name → token-function（紫）。
  { tag: [tags.attributeName], color: 'var(--shiki-token-function)' },
  // ── 标点 / 括号 ───────────────────────────────────────────────────────
  { tag: [tags.punctuation, tags.separator], color: 'var(--shiki-token-punctuation)' },
  // 括号在官方预览里是正文色，只有分隔符（逗号等）才是灰的。
  { tag: [tags.bracket, tags.angleBracket, tags.squareBracket, tags.paren, tags.brace], color: 'var(--dsw-alias-label-primary)' },
  // ── 链接 ─────────────────────────────────────────────────────────────
  { tag: [tags.link, tags.url], color: 'var(--shiki-token-link)', textDecoration: 'underline' },
  // ── Markdown（源码视图）────────────────────────────────────────────────
  { tag: [tags.heading, tags.strong], color: 'var(--dsw-alias-label-primary)', fontWeight: '600' },
  { tag: [tags.emphasis], color: 'var(--dsw-alias-label-primary)', fontStyle: 'italic' },
  { tag: [tags.strikethrough], textDecoration: 'line-through' },
  { tag: [tags.quote], color: 'var(--dsw-alias-label-tertiary)' },
  { tag: [tags.meta, tags.processingInstruction], color: 'var(--dsw-alias-label-tertiary)' },
  // ── 非法 ─────────────────────────────────────────────────────────────
  { tag: [tags.invalid], color: 'var(--dsw-alias-state-error-primary)' },
])

/** 编辑器样式（主题 + 语法配色）。 */
export const filesEditorTheme: Extension = [shell, syntaxHighlighting(highlight)]
