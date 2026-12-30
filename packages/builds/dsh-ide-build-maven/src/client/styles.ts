/**
 * 「Maven」工具窗的样式（票 B7-02：按 IDEA 工具窗重做视觉与密度）。
 *
 * 设计口径：
 * - **IDE chrome，不是卡片**：细分割线（1px `--dsw-alias-border-l2`）、零大圆角、
 *   零阴影；唯一强化的东西是"当前选中行"（品牌色左侧 2px 条）。
 * - **密度**：行高 22px、可折叠头 24px、标题行 30px；正文 12px、弱化 11px、chip 10px。
 * - **颜色全部来自平台 `--dsw-*` 令牌**（主题切换自动跟随）；不写任何 raw hex。
 * - **可达性**：所有图标按钮 24×24 且有 `aria-label`/`title`；行/区头是原生 button；
 *   `:focus-visible` 统一 2px 品牌色 ring，`prefers-reduced-motion` 关闭过渡。
 *
 * ⚠️ 类名统一 `dsh-maven-*` 前缀（`test/css-namespace` 会检查命名空间）。
 */

/** 样式表 id（幂等注入）。 */
const STYLE_ID = 'dsh-devtools-lang-java-maven-pane'

/** 全部 CSS（单一字符串：客户端 bundle 只带这一份）。 */
const CSS = `
/* ── 根容器：完整高度、自动滚动，不做卡片/背景色，跟随宿主面板 ── */
.dsh-maven {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 1.4;
  text-align: left;
}

/* ── 标题行：M 图标 + Maven + 右侧图标动作（30px） ── */
.dsh-maven-header {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 30px;
  padding: 0 6px 0 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  user-select: none;
}
.dsh-maven-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-maven-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
}

/* 图标动作按钮：24×24、hover 背景、禁用降透明度、focus ring */
.dsh-maven-icon-btn {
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
.dsh-maven-icon-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-maven-icon-btn.is-active {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-brand-primary);
}
.dsh-maven-icon-btn.is-danger:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-danger);
  color: var(--dsw-alias-state-error-primary);
}
.dsh-maven-icon-btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.dsh-maven-icon-btn:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: -2px;
}

/* ── 滚动区 ── */
.dsh-maven-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  /* 键盘在树里上下走时，让聚焦行离滚动边缘留一点余量（WCAG 2.2「焦点不被遮挡」）。 */
  scroll-padding: 4px 0;
  padding-bottom: 8px;
}

/* ── 说明/错误/空态（轻量文字，不用大按钮） ── */
.dsh-maven-note {
  margin: 3px 10px 3px 22px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.dsh-maven-note.is-error {
  color: var(--dsw-alias-state-error-primary);
}
.dsh-maven-empty {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 12px 10px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 1.5;
}
.dsh-maven-link {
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
.dsh-maven-link:hover {
  text-decoration-thickness: 2px;
}
.dsh-maven-link:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}

/* ── 模块树（票 01/02：项目 → 模块 → 分组 → 行） ── */
.dsh-maven-tree {
  display: flex;
  flex-direction: column;
  padding: 1px 0 3px;
  border-top: 1px solid var(--dsw-alias-border-l2);
}
.dsh-maven-tree + .dsh-maven-section {
  border-top: 1px solid var(--dsw-alias-border-l2);
}
.dsh-maven-tree-node {
  display: block;
}
/* APG tree（B10 遗留 #1/#2）：焦点落在**行元素**（role=treeitem）上。
   模块 / 分组的 treeitem 包着整棵子树，直接给 treeitem 描边会把整棵子树框住 ——
   所以 treeitem 自身不画 outline，2px ring 画到它的行内容上。
   outline-offset: -2px 是 **inset**（画在盒子内侧）：依赖行的虚拟列表与滚动
   容器都是 overflow:hidden/auto，外扩的 ring 会被裁掉。 */
.dsh-maven-tree-node:focus,
.dsh-maven-tree-node:focus-visible {
  outline: none;
}
.dsh-maven-tree-node:focus-visible > .dsh-maven-row,
.dsh-maven-tree-node:focus-visible > .dsh-maven-group-row {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: -2px;
}
.dsh-maven-tree-children {
  display: flex;
  flex-direction: column;
}
/* 模块行的折叠按钮：16×16（与 Gradle 树同口径），chevron 旋转表示展开 */
.dsh-maven-tree-chevron {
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
.dsh-maven-tree-chevron:hover {
  color: var(--dsw-alias-label-primary);
}
.dsh-maven-tree-chevron.is-open {
  transform: rotate(90deg);
}
.dsh-maven-tree-chevron:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: -2px;
}
/* 分组头：和 section head 同口径，24px 行高、缩进由树层级决定 */
.dsh-maven-group-row {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  min-height: 24px;
  padding: 0 8px 0 0;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 20px;
  text-align: left;
  cursor: pointer;
}
.dsh-maven-group-row:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-maven-group-row:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: -2px;
}
.dsh-maven-group-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-maven-tree-empty {
  margin: 0;
  min-height: 22px;
  padding-right: 8px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 22px;
}

/* ── 可折叠区块：chevron + 标题 + 计数；区块之间只有 1px 细线 ── */
.dsh-maven-section + .dsh-maven-section {
  border-top: 1px solid var(--dsw-alias-border-l2);
}
.dsh-maven-section-head {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  height: 24px;
  padding: 0 8px 0 12px;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}
.dsh-maven-section-head:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-maven-section-head:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: -2px;
}
.dsh-maven-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex: none;
  color: var(--dsw-alias-label-tertiary);
  transition: transform 120ms ease;
}
.dsh-maven-chevron.is-open {
  transform: rotate(90deg);
}
.dsh-maven-section-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* IDEA 官方字形（Maven 树）：颜色走 light-dark，明/暗两套 IDEA 调色板 */
.dsh-maven-glyph {
  display: block;
  width: 16px;
  height: 16px;
  flex: none;
}
.dsh-maven-glyph__fg {
  fill: light-dark(#6c707e, #ced0d6);
}
.dsh-maven-glyph__stroke {
  fill: none;
  stroke: light-dark(#6c707e, #ced0d6);
}
.dsh-maven-glyph__surface {
  fill: light-dark(#ebecf0, #43454a);
}
.dsh-maven-glyph__accent {
  fill: light-dark(#3574f0, #548af7);
}
.dsh-maven-glyph__accent-soft {
  fill: light-dark(#e7effd, #25324d);
}
.dsh-maven-section-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex: none;
}
.dsh-maven-count {
  flex: none;
  min-width: 14px;
  padding-left: 4px;
  font-size: 10.5px;
  font-weight: 500;
  color: var(--dsw-alias-label-tertiary);
  text-align: right;
}
.dsh-maven-section-body {
  display: flex;
  flex-direction: column;
  padding: 1px 0 3px;
}

/* ── 通用行：22px 高、hover 整行、选中左侧品牌条 ── */
.dsh-maven-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 24px;
  padding: 0 8px 0 22px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 20px;
  border: none;
  background: transparent;
  text-align: left;
  width: 100%;
}
.dsh-maven-row:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
/* 选中行 = hover 背景 + 左侧 2px 品牌条；用伪元素而不是 box-shadow（无卡片/无阴影口径）。 */
.dsh-maven-row.is-selected {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-maven-row.is-selected::before {
  content: '';
  position: absolute;
  inset: 0 auto 0 0;
  width: 2px;
  background: var(--dsw-alias-brand-primary);
  pointer-events: none;
}
.dsh-maven-row.is-selected .dsh-maven-row-icon {
  color: var(--dsw-alias-brand-primary);
}
.dsh-maven-row:focus-visible,
.dsh-maven-row-main:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: -2px;
}
.dsh-maven-row-main {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1;
  min-width: 0;
  height: 20px;
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  border-radius: 2px;
}
.dsh-maven-row-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  flex: none;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-maven-row-label {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-maven-row--goal,
.dsh-maven-row--dep {
  cursor: default;
}
.dsh-maven-row--module {
  cursor: pointer;
}
.dsh-maven-row--module:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: -2px;
}

/* ── 依赖行虚拟化（devtools-ux-pass 票 03）──
   外层 dsh-maven-scroll 负责滚动；列表自己撑出「行数 × 22px」的总高度，
   每行绝对定位到 index × 22px。行高必须与 maven-view 的
   DEPENDENCY_ROW_HEIGHT（22）一致：可见窗口是按这个常量算的。 */
.dsh-maven-dep-list {
  position: relative;
  overflow: hidden;
}
.dsh-maven-dep-list .dsh-maven-row {
  position: absolute;
  left: 0;
  right: 0;
  height: 22px;
  min-height: 22px;
  line-height: 20px;
}
/* ── 行内动作（票 04：hover / 键盘聚焦才出现，去掉常驻按钮墙） ── */
.dsh-maven-row-actions {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  flex: none;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition: opacity 100ms ease, visibility 100ms ease;
}
.dsh-maven-row:hover .dsh-maven-row-actions,
.dsh-maven-row:focus-within .dsh-maven-row-actions {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
}
/* 依赖行没有子节点时的 chevron 占位（保持文字缩进对齐） */
.dsh-maven-dep-spacer,
.dsh-maven-chevron-spacer {
  width: 16px;
  height: 16px;
  flex: none;
}
/* Skip Tests 弱化（票 05：不隐藏、仍可执行；title 解释会追加 -DskipTests） */
.dsh-maven-row.is-muted {
  opacity: 0.55;
}
.dsh-maven-row.is-muted:hover {
  opacity: 0.85;
}
/* Maven 判定 omitted（不在最终 classpath）的依赖行弱化（票 03） */
.dsh-maven-row.is-omitted {
  opacity: 0.5;
}
.dsh-maven-row.is-omitted:hover {
  opacity: 0.85;
}

/* ── 弱化 chip（默认标记/下载中） ── */
.dsh-maven-chip {
  flex: none;
  padding: 0 5px;
  border-radius: 3px;
  background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-tertiary);
  font-size: 10px;
  line-height: 14px;
  white-space: nowrap;
}
.dsh-maven-chip.is-muted {
  padding: 0 3px;
  background: transparent;
  font-size: 10.5px;
}
/* ── 依赖行（IDEA 口径：坐标一串 + scope 尾巴 + library 图标） ── */
.dsh-maven-row--dep {
  color: var(--dsw-alias-label-primary);
}
/* library 图标比行内动作弱一档：行 hover 时才和坐标一起提亮。 */
.dsh-maven-dep-icon {
  width: 14px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-maven-row--dep:hover .dsh-maven-dep-icon {
  color: var(--dsw-alias-label-secondary);
}
/* dependency:tree 在跑 / 排队：chevron 位换 spinner。不插说明行，树不跳。 */
.dsh-maven-dep-spinner {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex: none;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-maven-dep-spinner > svg {
  animation: dsh-maven-spin 900ms linear infinite;
  transform-origin: center;
}
@keyframes dsh-maven-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

/* ── Profiles：整行可点复选框列表（键盘可达） ── */
.dsh-maven-row--profile {
  cursor: pointer;
  padding-left: 22px;
}
.dsh-maven-row--profile:focus-within {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: -2px;
}
.dsh-maven-check-input {
  width: 13px;
  height: 13px;
  margin: 0;
  accent-color: var(--dsw-alias-brand-primary);
  cursor: pointer;
}

/* ── Effective POM 只读页签正文（devtools-ux-pass 票 02：从面板区块移到右栏页签） ──
   页签正文是一整块可滚动区域：加载中/错误复用 .dsh-maven-note，成功后是平台
   CodeBlock（自带工具栏/行号/复制）。这里只负责撑满与留白，不加卡片阴影。 */
.dsh-maven-pom-tab {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  overflow: auto;
  padding: 4px 8px 8px;
  background: var(--dsw-alias-bg-layer-1);
}
.dsh-maven-pom-tab .dsh-maven-note {
  margin: 6px 2px;
}

/* ── 行内结果（状态不只靠颜色：旁边有文字） ── */
.dsh-maven-row-status {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-maven-row-status.is-error {
  color: var(--dsw-alias-state-error-primary);
  font-weight: 600;
}
.dsh-maven-row-status.is-ok {
  color: var(--dsw-alias-state-success-primary);
}

/* ── 模块右键菜单（票 06：portal 到 body + fixed 定位，不受面板滚动容器裁切） ── */
.dsh-maven-menu {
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
.dsh-maven-menu-item {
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
.dsh-maven-menu-item:hover,
.dsh-maven-menu-item:focus-visible {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-maven-menu-item:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: -2px;
}

@media (prefers-reduced-motion: reduce) {
  .dsh-maven-icon-btn,
  .dsh-maven-chevron,
  .dsh-maven-tree-chevron,
  .dsh-maven-row-actions {
    transition: none;
  }
  .dsh-maven-dep-spinner > svg {
    animation: none;
  }
}
`

/**
 * 注入一次样式（幂等；SSR 里没有 document 时静默跳过）。
 */
export function installMavenPaneStyles(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(STYLE_ID) !== null) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = CSS
  document.head.append(style)
}
