/**
 * 「Gradle」工具窗的样式（IDEA 工具窗的形状）。
 *
 * 口径：
 * - **IDE chrome，不是卡片**：1px 细分割线、零大圆角、零阴影；整页只有一棵树，
 *   工程节点下面并排 `Tasks` / `Dependencies`，没有区块标题、没有计数；
 * - **密度对齐 IDEA 的树**：24px 行高、16px/级缩进、16px 图标、12px 正文；
 * - **颜色**：除图标自身的 IDEA 调色板外，全部来自平台 `--dsw-*` 令牌（主题切换
 *   自动跟随）。图标是 IDEA 官方 SVG（`icons.tsx`），固定色用 `light-dark()` 给出
 *   IDEA 的明/暗两套值 —— 平台令牌表里没有「文件夹底色 / 徽标浅色」这一档；
 * - **可达性**：图标按钮 24×24 且有 aria-label/title；`:focus-visible` 统一 2px ring，
 *   `prefers-reduced-motion` 关闭过渡。
 *
 * ⚠️ 类名统一 `dsh-gradle-*` 前缀（仓库根 css-namespace 守卫会检查命名空间）。
 */

/** 样式表 id（幂等注入）。 */
const STYLE_ID = 'dsh-devtools-build-gradle-pane'

/** 全部 CSS（单一字符串：客户端 bundle 只带这一份）。 */
const CSS = `
/* ── 根容器：工具栏 + 树 + Options 脚注，整页不滚（只有树滚） ── */
.dsh-gradle {
  /* 焦点环用平台给的 focus 令牌（蓝色），不是品牌色（本产品品牌色是近黑，
     画成 2px 会像一圈黑框）；与壳层 :focus-visible 的口径一致。 */
  --dsh-gradle-focus: var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 1.4;
  text-align: left;
}

/* ── 标题行（IDEA 工具窗的 header：左边标题，右边工具动作） ── */
.dsh-gradle-header {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 4px 0 8px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  user-select: none;
}
.dsh-gradle-title {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.dsh-gradle-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
  margin-left: auto;
}

/* 图标动作按钮：24×24、hover 背景、禁用降透明度、focus ring */
.dsh-gradle-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  transition: background-color 100ms ease, color 100ms ease;
}
.dsh-gradle-icon-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-gradle-icon-btn:disabled {
  opacity: 0.4;
  cursor: default;
}
/* 开关型按钮（离线模式）：按下态 */
.dsh-gradle-icon-btn.is-active {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-brand-primary);
}
.dsh-gradle-icon-btn:focus-visible {
  outline: 2px solid var(--dsh-gradle-focus);
  outline-offset: -2px;
}

/* ── 滚动区（只有树滚；虚拟化按这里的视口量窗口） ── */
.dsh-gradle-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  /* 键盘在树里上下走时，让聚焦行离滚动边缘留一点余量（WCAG 2.2「焦点不被遮挡」）。 */
  scroll-padding: 4px 0;
  padding-bottom: 6px;
}

/* ── 说明 / 提示 / 空态（轻量文字，不用大按钮） ── */
.dsh-gradle-note {
  display: flex;
  align-items: center;
  gap: 4px;
  margin: 2px 10px 2px 8px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.dsh-gradle-note.is-error {
  color: var(--dsw-alias-state-error-primary);
}
.dsh-gradle-note.is-warning {
  color: var(--dsw-alias-state-warn-label);
}
.dsh-gradle-notice {
  flex: none;
  margin: 2px 10px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.dsh-gradle-warnings {
  flex: none;
  display: flex;
  flex-direction: column;
  padding: 2px 0;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
}
.dsh-gradle-empty {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 12px 10px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 1.5;
}
.dsh-gradle-empty-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.dsh-gradle-button {
  min-height: 24px;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.dsh-gradle-button:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-gradle-button:disabled {
  opacity: 0.5;
  cursor: default;
}
.dsh-gradle-button:focus-visible {
  outline: 2px solid var(--dsh-gradle-focus);
  outline-offset: -2px;
}
.dsh-gradle-link {
  align-self: flex-start;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--dsw-alias-brand-primary);
  font: inherit;
  font-size: 11px;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
  border-radius: 2px;
}
.dsh-gradle-link:hover {
  text-decoration-thickness: 2px;
}
.dsh-gradle-link:focus-visible {
  outline: 2px solid var(--dsh-gradle-focus);
  outline-offset: 1px;
}
.dsh-gradle-output {
  max-height: 220px;
  overflow: auto;
  margin: 0;
  padding: 6px 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-family: var(--dsw-font-markdown-code-font-family);
  font-size: 11px;
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* ── 加载骨架（不做动画，reduced-motion 下也稳定） ── */
.dsh-gradle-skeleton {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
}
.dsh-gradle-skeleton-row {
  height: 10px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-3);
}

/* ── 树（APG：treeitem 是行元素；ring 画在行内容上） ── */
.dsh-gradle-tree {
  display: flex;
  flex-direction: column;
  padding: 2px 0;
}
/*
 * treeitem 可能包着整棵子树（工程 / 分组），直接给 treeitem 描边会把整棵子树
 * 框住 —— 所以 treeitem 自身不画 outline，2px ring 画到行内容上。
 * outline-offset: -2px 是 inset（画在盒子内侧）：虚拟列表与滚动容器都是
 * overflow:auto，外扩的 ring 会被裁掉。
 */
.dsh-gradle-tree-node:focus,
.dsh-gradle-tree-node:focus-visible {
  outline: none;
}
.dsh-gradle-tree-node:focus-visible > .dsh-gradle-row {
  outline: 2px solid var(--dsh-gradle-focus);
  outline-offset: -2px;
}
/* 依赖行按固定行高由内联 top/height 摆放；这里只保证行本身不会被内容撑高。 */
.dsh-gradle-tree > .dsh-gradle-tree-node {
  display: block;
}
.dsh-gradle-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 24px;
  padding: 0 8px 0 6px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 20px;
  border: none;
  background: transparent;
  text-align: left;
  width: 100%;
  box-sizing: border-box;
  cursor: default;
  user-select: none;
}
.dsh-gradle-row:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
/* 选中行 = hover 背景 + 左侧 2px 品牌条（伪元素，不用 box-shadow）。 */
.dsh-gradle-row.is-selected {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-gradle-row.is-selected::before {
  content: '';
  position: absolute;
  inset: 0 auto 0 0;
  width: 2px;
  background: var(--dsw-alias-brand-primary);
  pointer-events: none;
}
.dsh-gradle-row:focus-visible {
  outline: 2px solid var(--dsh-gradle-focus);
  outline-offset: -2px;
}

/* 折叠箭头（16px 盒子 + 12px 字形，展开时转 90°） */
.dsh-gradle-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex: none;
  padding: 0;
  border: none;
  border-radius: 2px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  transition: transform 120ms ease, color 100ms ease;
}
.dsh-gradle-chevron:hover {
  color: var(--dsw-alias-label-primary);
}
.dsh-gradle-chevron.is-open {
  transform: rotate(90deg);
}
.dsh-gradle-chevron:focus-visible {
  outline: 2px solid var(--dsh-gradle-focus);
  outline-offset: -2px;
}
/* 叶子行的 chevron 占位（保持文字缩进对齐） */
.dsh-gradle-chevron-spacer {
  width: 16px;
  height: 16px;
  flex: none;
}

/* IDEA 官方字形（颜色在下面按明/暗两套给；见文件头） */
.dsh-gradle-glyph {
  display: block;
  width: 16px;
  height: 16px;
  flex: none;
}
.dsh-gradle-glyph__fg {
  fill: light-dark(#6c707e, #ced0d6);
}
.dsh-gradle-glyph__stroke {
  fill: none;
  stroke: light-dark(#6c707e, #ced0d6);
}
.dsh-gradle-glyph__surface {
  fill: light-dark(#ebecf0, #43454a);
}
.dsh-gradle-glyph__accent {
  fill: light-dark(#3574f0, #548af7);
}
.dsh-gradle-glyph__accent-soft {
  fill: light-dark(#e7effd, #25324d);
}

.dsh-gradle-row-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex: none;
}
.dsh-gradle-row-label {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 行内动作（play）：hover / 行内键盘聚焦才出现，不常驻按钮墙 */
.dsh-gradle-row-actions {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  flex: none;
  margin-left: auto;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition: opacity 100ms ease, visibility 100ms ease;
}
.dsh-gradle-row:hover .dsh-gradle-row-actions,
.dsh-gradle-row:focus-within .dsh-gradle-row-actions {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
}
/* APG tree：焦点在 treeitem 行元素上时，行内动作同样要露出来。 */
.dsh-gradle-tree-node:focus-within > .dsh-gradle-row .dsh-gradle-row-actions {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
}

/* 工程节点：IDEA 里是普通字重的一级节点（只是比子行亮一档） */
.dsh-gradle-row--project {
  color: var(--dsw-alias-label-primary);
}
/* Tasks / Dependencies 两个固定节点：与 IDEA 一样用次级文字色 */
.dsh-gradle-row--tasks,
.dsh-gradle-row--dependencies {
  color: var(--dsw-alias-label-primary);
}
.dsh-gradle-row--group {
  color: var(--dsw-alias-label-secondary);
}
.dsh-gradle-row--task:hover,
.dsh-gradle-row--dependency:hover {
  color: var(--dsw-alias-label-primary);
}

/* configuration 下的状态行：浅色文字，不可选中；错误 / 告警按状态上色 */
/* 解析不了的依赖：IDEA 里是红字（状态行里同时有一条告警说明原因） */
.dsh-gradle-row--dependency.is-unresolved {
  color: var(--dsw-alias-state-error-primary);
}
.dsh-gradle-row--note {
  color: var(--dsw-alias-label-tertiary);
  font-size: 11.5px;
}
.dsh-gradle-row--note:hover {
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-gradle-row--note.is-error,
.dsh-gradle-row--note.is-error:hover {
  color: var(--dsw-alias-state-error-primary);
}
.dsh-gradle-row--note.is-warning,
.dsh-gradle-row--note.is-warning:hover {
  color: var(--dsw-alias-state-warn-label);
}
.dsh-gradle-row-retry {
  align-self: center;
  margin-left: 4px;
}

/* ── 守护进程弹层（portal 到 body + fixed 定位） ── */
.dsh-gradle-popover {
  position: fixed;
  z-index: 70;
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: min(360px, calc(100vw - 24px));
  padding: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
}
.dsh-gradle-popover-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
.dsh-gradle-popover-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.dsh-gradle-popover-body {
  max-height: 220px;
  overflow: auto;
  margin: 0;
  padding: 6px 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  font-family: var(--dsw-font-markdown-code-font-family);
  font-size: 11px;
  line-height: 1.45;
  /* gradle --status 是表格：保留列对齐，长行横向滚动而不是折行。 */
  white-space: pre;
}
.dsh-gradle-popover-actions {
  display: flex;
  justify-content: flex-end;
}

/* ── 右键菜单（portal 到 body + fixed 定位，不受面板滚动容器裁切） ── */
.dsh-gradle-menu {
  position: fixed;
  z-index: 70;
  min-width: 188px;
  max-width: 320px;
  padding: 3px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 20px;
  user-select: none;
}
.dsh-gradle-menu-item {
  display: block;
  width: 100%;
  min-height: 24px;
  padding: 0 8px;
  border: none;
  border-radius: 2px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  line-height: 20px;
  text-align: left;
  cursor: pointer;
}
.dsh-gradle-menu-item:hover:not(:disabled),
.dsh-gradle-menu-item:focus-visible {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-gradle-menu-item:focus-visible {
  outline: 2px solid var(--dsh-gradle-focus);
  outline-offset: -2px;
}
.dsh-gradle-menu-item:disabled {
  opacity: 0.45;
  cursor: default;
}

@media (prefers-reduced-motion: reduce) {
  .dsh-gradle-icon-btn,
  .dsh-gradle-chevron,
  .dsh-gradle-row-actions {
    transition: none;
  }
}
`

/** 把面板样式装进当前文档（重复调用幂等；SSR 下是空操作）。 */
export function installGradlePaneStyles(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(STYLE_ID) !== null) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = CSS
  document.head.append(style)
}
