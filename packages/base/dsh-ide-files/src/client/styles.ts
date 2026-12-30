/**
 * 插件的全部样式 —— **零硬编码颜色**。
 *
 * ## 为什么是一段字符串而不是 CSS 文件
 *
 * 客户端半身打成 CJS，`tsdown` 会把 CSS import 抽成独立文件；而模块加载器
 * 只认那一个 `client.js`。要么再加一条 HTTP 路由去服务 CSS，要么把它变成
 * 字符串在运行时注入。后者简单得多，而且注入是**幂等**的（按 id 去重）。
 *
 * ## 皮肤契约
 *
 * 所有颜色来自 `--dsw-*` 主题令牌（语义色为基准，静态色作回退），字体来自
 * `--dsw-font-*`。**没有一处 `#rrggbb`**（除了透明色 `transparent`）。所以换主题、
 * 换字号、换语言都不用改这里一行。
 *
 * 尺寸类令牌（`--dsw-radius-*`、`--dsw-shadow-*`）在这个版本里没找到稳定的
 * 名字，所以圆角、间距、阴影写死 —— 它们不随主题变，不属于皮肤契约。
 */

/** 样式元素 id。 */
export const STYLE_ID = 'dsh-devtools-files-style'

/** 全部 CSS。 */
const CSS = `
/* ─────────────────────────── 基础 ─────────────────────────── */
.dsh-files-viewer {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family);
  font-size: 13px;
  line-height: 1.5;
}
.dsh-files-viewer[data-files-chrome="inline"] { font-size: 12.5px; }
.dsh-files-spacer { flex: 1 1 auto; }
.dsh-files-muted { color: var(--dsw-alias-label-tertiary); font-size: 11.5px; }
.dsh-files-error { color: var(--dsw-alias-state-error-primary); }
.dsh-files-dot {
  width: 7px; height: 7px; border-radius: 50%;
  background: var(--dsw-alias-state-warn-primary);
  flex: none;
}

/* ─────────────────────────── 标题栏 ─────────────────────────── */
.dsh-files-viewer-head {
  display: flex; align-items: center; gap: 4px;
  min-height: 30px; padding: 0 6px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  flex: none;
  /* 和页签条一样钉住（面包屑 + 动作行不该跟着正文滚走）。 */
  position: sticky;
  top: 0;
  z-index: 1;
  /* sticky 元素必须**不透明**，否则正文会从它下面透出来。 */
  background: var(--dsw-alias-bg-base);
}
.dsh-files-crumbs {
  display: flex; align-items: center; gap: 1px;
  overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
  min-width: 0;
}
.dsh-files-crumb {
  color: var(--dsw-alias-label-secondary);
  background: none; border: none; padding: 0 2px; font: inherit;
  overflow: hidden; text-overflow: ellipsis;
}
.dsh-files-crumb.is-last { color: var(--dsw-alias-label-primary); }
.dsh-files-crumb.is-link { cursor: pointer; border-radius: 3px; }
.dsh-files-crumb.is-link:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-files-crumb-sep { color: var(--dsw-alias-label-tertiary); }

.dsh-files-icon {
  display: inline-flex; align-items: center; justify-content: center;
  width: 22px; height: 22px; flex: none;
  border: none; border-radius: 4px; padding: 0;
  background: transparent; color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.dsh-files-icon:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-files-icon:disabled { opacity: 0.35; cursor: default; }
.dsh-files-icon.is-active {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
}
.dsh-files-icon.is-danger:hover { color: var(--dsw-alias-state-error-primary); }

.dsh-files-btn {
  display: inline-flex; align-items: center; gap: 4px;
  height: 22px; padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 4px;
  background: var(--dsw-alias-button-elevated-fill);
  color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 12px; cursor: pointer; text-decoration: none;
  white-space: nowrap;
}
.dsh-files-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-files-btn:disabled { opacity: 0.4; cursor: default; }
.dsh-files-btn.is-primary {
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-inverted);
  border-color: transparent;
}
.dsh-files-btn.is-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }

.dsh-files-spinner {
  width: 16px; height: 16px; flex: none;
  border: 2px solid var(--dsw-alias-border-l2);
  border-top-color: var(--dsw-alias-brand-primary);
  border-radius: 50%;
  animation: dsh-files-spin 0.7s linear infinite;
}
@keyframes dsh-files-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .dsh-files-spinner { animation-duration: 2s; }
}

/* ─────────────────────────── 正文 ─────────────────────────── */
.dsh-files-viewer-body {
  flex: 1 1 auto; min-height: 0; position: relative; overflow: hidden;
  display: flex; flex-direction: column;
}
.dsh-files-empty {
  flex: 1 1 auto;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 8px; padding: 24px; text-align: center;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-files-empty p { margin: 0; }

.dsh-files-banner {
  display: flex; align-items: center; gap: 6px;
  padding: 5px 8px; flex: none;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  font-size: 12px;
}
.dsh-files-banner.is-warn {
  background: var(--dsw-alias-state-warn-tertiary);
  color: var(--dsw-alias-state-warn-label);
}
.dsh-files-banner.is-error {
  background: var(--dsw-alias-state-error-secondary);
  color: var(--dsw-alias-label-primary);
}

.dsh-files-viewer-foot {
  display: flex; align-items: center; gap: 8px;
  height: 22px; padding: 0 8px; flex: none;
  border-top: 1px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  /*
   * ★ 固定在内容区**底部**（用户："文件标签（编辑器）底部应该固定"）。
   *
   *   平台给内容区套了一层 overflow: auto 的 _scrollBody，而我们的高度链是 auto
   *   （见 GROUP_CSS 里页签条那段注释），所以长文件一滚，这一行会被推到几万像素
   *   之外 —— 用户要滚到底才看得见"多少行 / 多大 / 存了没"。
   *
   *   sticky bottom 和页签条的 sticky top 是同一招，不依赖任何祖先的高度。
   *   ★ 背景必须不透明：否则正文会从它后面透出来（页签条那个令牌 bug 的同一个坑）。
   */
  position: sticky;
  bottom: 0;
  z-index: 2;
  background: var(--dsw-alias-bg-layer-2);
}

/* ─────────────────────────── 编辑器 ─────────────────────────── */
.dsh-files-editor { flex: 1 1 auto; min-height: 0; overflow: hidden; }
.dsh-files-editor .cm-editor { height: 100%; }
.dsh-files-editor .cm-scroller { height: 100%; }

/* ─────────────────────────── v2 语义高亮覆盖层 / 签名提示 ─────────────────────────── */
/*
 * 语义 token 是叠加在语法高亮之上的 mark 覆盖层：只改前景色，不设置字体样式 /
 * 背景，因此语法高亮的粗体、斜体与选区 / 搜索高亮的底色都保留。
 * 以 .dsh-files-editor .cm-editor 为前缀让优先级高于 CodeMirror 单类高亮规则。
 */
.dsh-files-editor .cm-editor .dsh-files-sem-tok-keyword,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-modifier,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-operator { color: var(--dsw-alias-state-business-primary); }
.dsh-files-editor .cm-editor .dsh-files-sem-tok-function,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-method,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-macro,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-decorator { color: var(--dsw-alias-brand-primary); }
.dsh-files-editor .cm-editor .dsh-files-sem-tok-type,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-class,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-interface,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-enum,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-struct,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-typeParameter,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-namespace { color: var(--dsw-alias-state-warn-primary); }
.dsh-files-editor .cm-editor .dsh-files-sem-tok-string,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-regexp { color: var(--dsw-alias-state-success-primary); }
.dsh-files-editor .cm-editor .dsh-files-sem-tok-number,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-boolean {
  color: color-mix(in oklab, var(--dsw-alias-state-warn-primary) 72%, var(--dsw-alias-state-error-primary));
}
.dsh-files-editor .cm-editor .dsh-files-sem-tok-comment { color: var(--dsw-alias-label-tertiary); }
.dsh-files-editor .cm-editor .dsh-files-sem-tok-variable,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-parameter,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-property,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-enumMember,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-event { color: var(--dsw-alias-label-primary); }
.dsh-files-editor .cm-editor .dsh-files-sem-tok-null,
.dsh-files-editor .cm-editor .dsh-files-sem-tok-unknown { color: var(--dsw-alias-label-secondary); }
/*
 * 语义 mark 与语法高亮 mark 可能嵌套（先后取决于装饰迭代次序）。若语法 span 在
 * 语义 span 内层，它自己的 color 会压过继承色；这里让内层 span 继承语义色，
 * 保证「覆盖层盖在语法高亮之上」而不改字体样式 / 背景 / 选区。
 */
.dsh-files-editor .cm-editor .dsh-files-sem-tok span { color: inherit; }

/*
 * 签名提示：CodeMirror tooltip 内容只读展示，active 参数用品牌色 + 加粗高亮。
 * 根节点同时带 cm-tooltip，必须用更高优先级压过 CodeMirror 默认 tooltip 主题的
 * 背景 / 边框 / 颜色，否则暗色模式会继承默认浅色底。
 */
.dsh-files-editor .cm-editor .cm-tooltip.dsh-files-v2-signature-help {
  max-width: 460px;
  padding: 6px 9px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-markdown-code-font-family);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
}
.dsh-files-v2-signature-help-content { display: flex; flex-direction: column; gap: 4px; }
.dsh-files-v2-signature-label { white-space: pre-wrap; }
.dsh-files-editor .cm-editor .cm-tooltip.dsh-files-v2-signature-help .cm-tooltip-arrow:before {
  border-top-color: var(--dsw-alias-border-l2);
  border-bottom-color: var(--dsw-alias-border-l2);
}
.dsh-files-editor .cm-editor .cm-tooltip.dsh-files-v2-signature-help .cm-tooltip-arrow:after {
  border-top-color: var(--dsw-alias-bg-layer-2);
  border-bottom-color: var(--dsw-alias-bg-layer-2);
}
.dsh-files-v2-signature-label-part.is-active,
.dsh-files-v2-signature-param.is-active {
  color: var(--dsw-alias-brand-primary);
  font-weight: 600;
}
.dsh-files-v2-signature-params {
  display: flex; flex-wrap: wrap; gap: 4px 10px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
}
.dsh-files-v2-signature-param { white-space: pre; }
.dsh-files-v2-signature-count {
  align-self: flex-end;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

/* ─────────────────────────── 分页预览 ─────────────────────────── */
.dsh-files-paged { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.dsh-files-paged-body { flex: 1 1 auto; min-height: 0; overflow: auto; }
.dsh-files-paged-text {
  margin: 0; padding: 8px 10px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px; line-height: 1.55;
  white-space: pre; tab-size: 4;
  color: var(--dsw-alias-label-primary);
}
.dsh-files-paged-sentinel { height: 1px; }
.dsh-files-paged-foot {
  display: flex; align-items: center; gap: 8px;
  padding: 4px 8px; flex: none;
  border-top: 1px solid var(--dsw-alias-border-l2);
}

/* ─────────────────────────── 媒体 ─────────────────────────── */
.dsh-files-media { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.dsh-files-media-body {
  flex: 1 1 auto; min-height: 0; overflow: auto;
  display: flex; align-items: center; justify-content: center;
  padding: 12px;
  background: var(--dsw-alias-bg-document-preview);
}
.dsh-files-media-image {
  max-width: 100%; max-height: 100%;
  object-fit: contain; display: block;
  /* 透明图（棋盘格）用一个极淡的底色区分，颜色仍走令牌。 */
  background: var(--dsw-alias-bg-layer-2);
}
.dsh-files-media-video { max-width: 100%; max-height: 100%; }
.dsh-files-media-audio { width: min(420px, 100%); }
.dsh-files-media-frame { width: 100%; height: 100%; border: none; background: var(--dsw-alias-bg-base); }
.dsh-files-media-foot {
  display: flex; align-items: center; gap: 8px;
  padding: 4px 8px; flex: none;
  border-top: 1px solid var(--dsw-alias-border-l2);
}

/* ─────────────────────────── 表格预览（xlsx / xlsm） ─────────────────────────── */
/*
 * 格子由 FortuneSheet（官方同款渲染器）画，样式也来自它的 index.css
 * （构建时复制到 client/fortune-sheet.css，按需 <link>，见 chunks/sheet.ts）。
 *
 * 这里只负责**外壳**：一块有确定高度的容器 + 加载/错误浮层。FortuneSheet
 * 要求容器自己有尺寸，否则它算不出视口。
 */
.dsh-files-sheet {
  flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column;
  background: var(--dsw-alias-bg-document-preview);
}
/*
 * 表格底一定是白的：FortuneSheet 只有浅色主题，官方也明确"表格控件在明暗两种
 * 主题下都保持浅色背景和深色文字"。所以这里不用皮肤令牌。
 */
.dsh-files-sheet-body { position: relative; flex: 1 1 auto; min-height: 0; background: #fff; }
.dsh-files-sheet-host { position: absolute; inset: 0; }
.dsh-files-sheet-overlay {
  position: absolute; inset: 0;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 8px; padding: 24px; text-align: center;
  background: var(--dsw-alias-bg-document-preview);
  color: var(--dsw-alias-label-tertiary);
}
.dsh-files-sheet-overlay p { margin: 0; }

/* ─────────────────────────── HTML 沙箱 ─────────────────────────── */
.dsh-files-html { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.dsh-files-html-frame {
  flex: 1 1 auto; min-height: 0; width: 100%; border: none;
  background: var(--dsw-alias-bg-base);
}
.dsh-files-html-foot {
  display: flex; align-items: center; gap: 8px;
  padding: 4px 8px; flex: none;
  border-top: 1px solid var(--dsw-alias-border-l2);
}

/* ─────────────────────────── Markdown ─────────────────────────── */
/*
 * 正文排版**全部**来自平台（MarkdownText 自己的 CSS module）。这一层只管三件事：
 * 滚动容器、官方 MarkdownBody 的同款度量、目录让位。
 *
 * ★ 背景**不要**再写自己的令牌。
 *   以前这里是 background: var(--dsw-alias-bg-document-preview) —— 于是同一个
 *   文件切「源码 / 预览」底色会变（编辑器那边是 bg-base），和官方文档预览
 *   （外壳不带底色、跟着宿主走）也不是一套。留空 = 继承 .dsh-files-viewer
 *   的 --dsw-alias-bg-base，两边一致。
 */
.dsh-files-problems {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  font-size: 12.5px;
  color: var(--dsw-alias-label-primary);
}
.dsh-files-problems-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 8px 10px 6px;
}
.dsh-files-problems-summary {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
}
.dsh-files-problems-title { flex: none; font-weight: 600; font-size: 12.5px; white-space: nowrap; }
.dsh-files-problems-count {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}
.dsh-files-problems-empty { margin: 8px 14px; color: var(--dsw-alias-label-tertiary); line-height: 1.6; }
.dsh-files-problems-filters {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  padding: 0 10px 6px;
}
.dsh-files-problems-filter {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  min-width: 0;
  padding: 1px 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11px;
  line-height: 1.6;
  cursor: pointer;
}
.dsh-files-problems-filter:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-files-problems-filter:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dsh-files-problems-filter.is-active {
  background: var(--dsw-alias-interactive-bg-active);
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary);
}
.dsh-files-problems-filter-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-files-problems-filter-count { flex: none; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.dsh-files-problems-list { min-height: 0; overflow-y: auto; padding: 0 6px 8px; flex: 1 1 auto; }
.dsh-files-problems-file { margin-top: 6px; }
.dsh-files-problems-file-name {
  padding: 2px 6px;
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--dsw-font-markdown-code-font-family);
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-files-problems-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  padding: 3px 6px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.45;
  text-align: left;
  cursor: pointer;
}
.dsh-files-problems-item:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-files-problems-item:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dsh-files-problems-severity { flex: none; font-family: var(--dsw-font-markdown-code-font-family); font-size: 10.5px; font-weight: 600; }
.dsh-files-problems-item.is-error .dsh-files-problems-severity { color: var(--dsw-alias-state-error-primary); }
.dsh-files-problems-item.is-warning .dsh-files-problems-severity { color: var(--dsw-alias-state-warn-primary); }
.dsh-files-problems-item.is-info .dsh-files-problems-severity,
.dsh-files-problems-item.is-hint .dsh-files-problems-severity { color: var(--dsw-alias-label-tertiary); }
.dsh-files-problems-message { min-width: 0; flex: 1 1 auto; word-break: break-word; }
.dsh-files-problems-source {
  flex: none;
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary);
  font-size: 10.5px;
}
.dsh-files-problems-line { flex: none; color: var(--dsw-alias-label-tertiary); font-family: var(--dsw-font-markdown-code-font-family); font-size: 11px; }

.dsh-files-outside-notice {
  margin: 0 0 8px;
  padding: 6px 10px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-state-warn-primary);
  font-size: 12px;
  line-height: 1.45;
  word-break: break-word;
}

.dsh-files-markdown {
  position: relative; flex: 1 1 auto; min-height: 0;
  display: flex; flex-direction: column;
  /*
   * 给下面的容器查询当容器。inline-size 只约束**宽度**，而这一层的高度是父级
   * 给的（flex: 1 1 auto + min-height: 0），不是内容撑的，所以安全。
   */
  container-type: inline-size;
}
/*
 * 滚动条在**正文**这一层，不在外层：这样浮动目录（绝对定位在外层）不会跟着滚走。
 *
 * 度量抄官方 dsh-client-ui-sidebar-documentpreview 的 MarkdownBody.module.css
 * （._0RKuNG_document）里**有意义**的那两条：min-width: 0; white-space: normal。
 *
 * ★ 官方那条 font-family 兜底写法 **故意不抄**：整个平台里 --dsw-font 一次都
 *   没有被**定义**过（只有 7 处带兜底引用的写法），所以它恒定解析成兜底值
 *   inherit —— 抄过来是个空声明，还会撞上仓库级守卫（test/design-tokens.test.mjs
 *   要求每个 --dsw-* 引用都真实存在；那一条连注释里的引用也算）。正文本来
 *   就从根节点继承字体，不写就是对的。
 *
 * 内边距比官方大 —— 它活在 ~360px 的侧栏里，我们在几百像素宽的内容区里。
 */
.dsh-files-markdown-body {
  flex: 1 1 auto; min-width: 0; overflow: auto;
  padding: 16px 20px 40px;
  white-space: normal;
}
/* 可读宽度：和对话区的 --dsh-chat-content-width（748px）同一个量级。 */
.dsh-files-markdown-body > * { max-width: 860px; margin-left: auto; margin-right: auto; }

/* ─────────────────────────── 浮动目录 ─────────────────────────── */
/*
 * ★ 目录展开时**给正文让出装订线**，而不是浮在文字上面。
 *
 *   用户圈的"这个 md 的展示太丑了"里最直接的一块：.dsh-files-toc 是绝对定位、
 *   宽 240px，展开时**直接压住右上角的正文**（截图里 README 的段落被切掉一截）。
 *   目录是参考实现里就有的功能，不该删，所以改成"占位"。
 *
 *   用 :has() 判"目录列表在不在"，不必把折叠状态提到 React 里 ——
 *   平台自己的 CSS 也在用 :has()（见 primitives 的 MarkdownText.module.css）。
 *   折叠后列表不渲染 → 这条规则自然失效 → 正文拿回整幅宽度。
 *
 *   286 是**量出来的**，不是估的：目录盒子的实际宽度 = 240 (width) + 16 (padding)
 *   + 2 (border) = 258（这个元素是 content-box，width 不含内边距），再加 right: 10
 *   和 18 的视觉间隙。写 268 时正文最右边界正好等于目录左边界（贴死、0 间隙）。
 */
.dsh-files-markdown:has(.dsh-files-toc-list) .dsh-files-markdown-body { padding-right: 286px; }

.dsh-files-toc {
  position: absolute; top: 8px; right: 10px; z-index: 2;
  display: flex; flex-direction: column; gap: 4px;
  /*
   * ★ 收起时**必须**跟着内容收（max-content），不能写死宽度。
   *   写死 width: 240px 的话，收起态只剩一颗按钮，那个盒子仍然画 240px 宽的
   *   灰底 + 边框 —— 屏幕右上角凭空多一个空方块（实测过，比原来还丑）。
   */
  width: max-content; max-width: 240px;
  max-height: 60%;
  padding: 6px 8px; border-radius: 6px;
  background: var(--dsw-alias-bg-overlay);
  border: 1px solid var(--dsw-alias-border-l2);
  box-shadow: 0 2px 8px var(--dsw-alias-bg-overlay);
  overflow: auto;
}
/* 展开：固定宽度 —— 正文已经按上面的装订线让位了。 */
.dsh-files-toc:has(.dsh-files-toc-list) { width: 240px; }

/*
 * 窄栏（内容区分栏、或窗口本来就小）：目录和装订线一起收窄。
 * 不这么做的话，540px 的正文区里目录要吃掉 286px，正文只剩 234px —— 那是
 * "修好了压字、换成了太窄"，一样难看。
 *
 * ⚠️ 这段**必须放在**上面两条基础规则**之后**：容器查询本身不加特异性，
 *    同特异性的规则按**源码顺序**决胜。放在前面时 width: 240px 会反过来盖住
 *    width: 176px —— 装订线收窄了、目录没收，正文照样被压（踩过）。
 */
@container (max-width: 760px) {
  .dsh-files-toc { max-width: 176px; }
  .dsh-files-toc:has(.dsh-files-toc-list) { width: 176px; }
  /* 176 + 16 (padding) + 2 (border) + 10 (right) + 18 (间隙) = 222。 */
  .dsh-files-markdown:has(.dsh-files-toc-list) .dsh-files-markdown-body { padding-right: 222px; }
}
.dsh-files-toc-toggle {
  align-self: flex-start; cursor: pointer;
  padding: 2px 6px; border-radius: 4px;
  border: 1px solid transparent; background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px; font-weight: 600; letter-spacing: 0.04em;
}
.dsh-files-toc-toggle:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-files-toc-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 1px; }
.dsh-files-toc-item[data-level="2"] { padding-left: 8px; }
.dsh-files-toc-item[data-level="3"] { padding-left: 16px; }
.dsh-files-toc-item[data-level="4"],
.dsh-files-toc-item[data-level="5"],
.dsh-files-toc-item[data-level="6"] { padding-left: 24px; }
.dsh-files-toc-link {
  display: block; width: 100%; text-align: left; cursor: pointer;
  padding: 2px 6px; border: 0; border-radius: 4px; background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px; line-height: 1.5;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dsh-files-toc-link:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-files-toc-link.is-active { color: var(--dsw-alias-label-primary-bluish); }

/* ─────────────────────────── Mermaid ─────────────────────────── */
.dsh-files-diagram { display: flex; flex-direction: column; align-items: center; gap: 8px; margin: 12px 0; }
.dsh-files-diagram-body { width: 100%; display: flex; justify-content: center; }
.dsh-files-diagram-body svg { max-width: 100%; height: auto; }
.dsh-files-mermaid-file { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 16px 20px 40px; display: flex; flex-direction: column; gap: 12px; }
.dsh-files-mermaid-source { display: flex; flex-direction: column; gap: 8px; align-items: flex-start; }
.dsh-files-mermaid-source > pre { width: 100%; margin: 0; }

/* ─────────────────────────── JSONL 卡片 ─────────────────────────── */
.dsh-files-jsonl {
  flex: 1 1 auto; min-height: 0; overflow: auto;
  padding: 12px 16px 40px;
  display: flex; flex-direction: column; gap: 8px;
  background: var(--dsw-alias-bg-document-preview);
}
.dsh-files-jsonl-card {
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px;
  background: var(--dsw-alias-bg-layer-1);
  overflow: hidden;
}
.dsh-files-jsonl-head {
  display: flex; align-items: baseline; gap: 8px;
  padding: 4px 8px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
}
.dsh-files-jsonl-index { color: var(--dsw-alias-label-tertiary); font-size: 11px; font-variant-numeric: tabular-nums; }
.dsh-files-jsonl-title { color: var(--dsw-alias-label-primary); font-size: 12px; font-weight: 600; }
.dsh-files-jsonl-body {
  margin: 0; padding: 8px; max-height: 320px; overflow: auto;
  font-family: var(--dsw-font-family); font-size: 12px; line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
  white-space: pre-wrap; word-break: break-word;
}
.dsh-files-jsonl-body.is-raw { color: var(--dsw-alias-state-warn-primary); }

/* ───────────────── 插在宿主文件页签上的动作 ───────────────── */
/* 宿主那一排按钮是图标按钮，所以这里也用同一个 class 保持视觉一致；
   唯一要补的是 <a> 默认的下划线和颜色。
   ⚠️ 这个文件整体是一个模板字符串 —— 注释里**不能**出现反引号，否则会把
   字符串提前闭合（编译错误长得很像"CSS 变成了代码"）。 */
/* 面板头里那组"针对当前聚焦文件"的动作。 */
.dsh-files-head-actions { display: inline-flex; align-items: center; gap: 2px; margin-left: 6px; }

/* 「在编辑器中打开」的下拉：绝对定位，不挤动旁边的图标。 */
.dsh-files-file-menu { position: relative; display: inline-flex; }
.dsh-files-file-menu-list {
  position: absolute; top: 100%; right: 0; z-index: 10;
  display: flex; flex-direction: column; min-width: 140px;
  padding: 4px; border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-overlay);
  box-shadow: 0 4px 14px var(--dsw-alias-bg-overlay);
}
.dsh-files-file-menu-item {
  text-align: left; cursor: pointer; white-space: nowrap;
  padding: 3px 8px; border-radius: 4px; border: 0; background: transparent;
  color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-family); font-size: 12px;
}
.dsh-files-file-menu-item:hover { background: var(--dsw-alias-interactive-bg-hover); }

/* ─────────────────── 多选与拖拽上传 ─────────────────── */
/*
 * ★ 这里**没有** .dsh-files-selection（"已选 N 个"提示行）。
 *   用户要求整行去掉（见 FilesPanel.tsx 里的说明），样式跟着一起删，
 *   免得留下一段"谁都匹配不到"的死规则。
 */
/* 危险动作只用颜色区分：把文字按钮包一层，避免给它加新的 variant。 */

/*
 * 拖拽悬停：整块面板给一个可见的落点提示（虚线框 + 树那一块高亮）。
 *
 * 框在**面板**上而不是树上：标题栏也接住拖拽（见 FilesPanel 的处理器），
 * 否则那一条会被平台的"拖到对话"接管。
 */
.dsh-files-panel.is-drop { outline: 1px dashed var(--dsw-alias-brand-primary); outline-offset: -3px; }
.dsh-files-panel.is-drop .dsh-files-panel-body { background: var(--dsw-alias-interactive-bg-hover); }
`


/** 树 / 面板 / 对话框 / 工作台的样式。 */
const PANEL_CSS = `
/* ─────────────────────────── 侧边栏面板 ─────────────────────────── */
.dsh-files-panel {
  display: flex; flex-direction: column; height: 100%; min-height: 0;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family);
  font-size: 12.5px;
}
.dsh-files-panel-head {
  display: flex; align-items: center; gap: 4px;
  height: 30px; padding: 0 6px; flex: none;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
}
.dsh-files-panel-title {
  font-size: 11px; font-weight: 600; letter-spacing: 0.02em;
  color: var(--dsw-alias-label-secondary);
  text-transform: uppercase;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dsh-files-panel-body {
  position: relative; /* 拖拽落点胶囊是绝对定位的，不参与布局 */
  flex: 1 1 auto; min-height: 0; overflow: hidden;
  display: flex; flex-direction: column;
}
/*
 * 拖拽落点胶囊：告诉用户「松手会传到哪」。
 *
 * ★ 必须是**悬浮**的（absolute + pointer-events:none）：拖拽过程中如果插一行
 *   占位把文件树顶下去，松手前整块面板会跳一下 —— 用户实拍的"抖动"就是这么来的。
 */
.dsh-files-drop-hint {
  position: absolute; top: 8px; left: 50%; transform: translateX(-50%);
  z-index: 4; pointer-events: none;
  max-width: calc(100% - 16px);
  padding: 4px 10px; border-radius: 999px;
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
  font-size: 11.5px; line-height: 1.45;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  box-shadow: 0 4px 12px var(--dsw-alias-bg-mask-drop);
}
.dsh-files-panel-split { flex: none; height: 1px; background: var(--dsw-alias-border-l2); }
.dsh-files-panel-viewer { flex: 1 1 1; min-height: 0; overflow: hidden; display: flex; flex-direction: column; }
.dsh-files-panel-viewer[hidden] { display: none; }

/* ─────────────────────────── 文件树 ─────────────────────────── */
.dsh-files-tree { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 2px 0 8px; }
.dsh-files-tree-row {
  display: flex; align-items: center; gap: 4px;
  height: 22px; padding: 0 6px 0 0;
  cursor: pointer; user-select: none;
  white-space: nowrap;
}
.dsh-files-tree-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-files-tree-row.is-selected { background: var(--dsw-alias-bg-multi-select); }
.dsh-files-tree-row.is-preview .dsh-files-tree-name { font-style: italic; }
.dsh-files-tree-row.is-focused { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.dsh-files-tree-twisty {
  width: 14px; height: 14px; flex: none;
  display: inline-flex; align-items: center; justify-content: center;
  color: var(--dsw-alias-label-tertiary);
  transition: transform 0.1s ease;
}
.dsh-files-tree-twisty.is-open { transform: rotate(90deg); }
.dsh-files-tree-twisty.is-leaf { visibility: hidden; }
.dsh-files-tree-icon { flex: none; display: inline-flex; color: var(--dsw-alias-label-tertiary); }
.dsh-files-tree-name {
  overflow: hidden; text-overflow: ellipsis;
  color: var(--dsw-alias-label-primary);
}
.dsh-files-tree-row.is-dir .dsh-files-tree-name { color: var(--dsw-alias-label-primary); }
.dsh-files-tree-badge {
  flex: none; margin-left: 4px;
  font-size: 10px; padding: 0 4px; border-radius: 3px;
  background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-tertiary);
}
/* Git 状态直接染文件名（IDEA 习惯）。明暗两套在 OKLCH 里收拢到 IDEA 的色相与可读明度；
   前一行是同色系的静态令牌，作为不支持相对色彩语法时的回退。 */
.dsh-files-tree-row[data-git="added"] .dsh-files-tree-name {
  color: var(--dsw-static-green-900);
  color: oklch(from var(--dsw-alias-state-success-primary) .50 c h);
}
.dsh-files-tree-row[data-git="modified"] .dsh-files-tree-name {
  color: var(--dsw-static-blue-900);
  color: oklch(from var(--dsw-alias-state-business-primary) .376 .18 h);
}
.dsh-files-tree-row[data-git="deleted"] .dsh-files-tree-name {
  color: var(--dsw-static-neutral-bluish-700);
}
.dsh-files-tree-row[data-git="untracked"] .dsh-files-tree-name {
  color: var(--dsw-static-red-900);
  color: oklch(from var(--dsw-alias-state-error-primary) .45 .12 46deg);
}
.dsh-files-tree-row[data-git="renamed"] .dsh-files-tree-name {
  color: var(--dsw-static-blue-800);
  color: oklch(from var(--dsw-alias-state-business-primary) .53 .09 195deg);
}
.dsh-files-tree-row[data-git="conflicted"] .dsh-files-tree-name {
  color: var(--dsw-alias-state-error-primary);
}
body[data-ds-dark-theme] .dsh-files-tree-row[data-git="added"] .dsh-files-tree-name {
  color: var(--dsw-static-green-400);
  color: oklch(from var(--dsw-alias-state-success-primary) .70 .10 h);
}
body[data-ds-dark-theme] .dsh-files-tree-row[data-git="modified"] .dsh-files-tree-name {
  color: var(--dsw-static-blue-300);
  color: oklch(from var(--dsw-alias-state-business-primary) .66 .075 h);
}
body[data-ds-dark-theme] .dsh-files-tree-row[data-git="deleted"] .dsh-files-tree-name {
  color: var(--dsw-static-neutral-bluish-500);
}
body[data-ds-dark-theme] .dsh-files-tree-row[data-git="untracked"] .dsh-files-tree-name {
  color: var(--dsw-static-red-400);
  color: oklch(from var(--dsw-alias-state-error-primary) .67 .125 h);
}
body[data-ds-dark-theme] .dsh-files-tree-row[data-git="renamed"] .dsh-files-tree-name {
  color: var(--dsw-static-blue-300);
  color: oklch(from var(--dsw-alias-state-business-primary) .68 .075 195deg);
}
body[data-ds-dark-theme] .dsh-files-tree-row[data-git="conflicted"] .dsh-files-tree-name {
  color: var(--dsw-static-red-400);
  color: oklch(from var(--dsw-alias-state-error-primary) .68 .12 h);
}
.dsh-files-tree-hint { padding: 12px; color: var(--dsw-alias-label-tertiary); }
.dsh-files-tree-error { padding: 12px; color: var(--dsw-alias-state-error-primary); }

/* ─────────────────────────── 对话框 ─────────────────────────── */
/*
 * ★ 输入 / 确认两个对话框**不在这套 CSS 里**：它们走平台的 Modal
 *   （tree/Dialogs.tsx，ADR-0009）。这里只剩「关有未保存改动的页签」那一张
 *   自绘卡片 —— 它有三个动作和一块图标，形状和平台默认弹窗不同，所以自己画；
 *   但它的根节点同样 createPortal 到 document.body（层级拿回根上下文比），
 *   否则会被底部工作台盖住。
 *
 * ## 皮肤直接抄平台自己的模态（不另起一套）
 *
 * 平台 dsh-web-frontend 的 modal 是这么写的：遮罩 --dsw-alias-bg-mask-1 +
 * backdrop-filter: var(--dsw-mask-blur)；卡片 --dsw-alias-bg-layer-2 +
 * --dsw-radius-panel（28px）+ --dsw-elevation-prominent；标题 16px/24 字重 500；
 * 正文 14px/22；页脚右对齐、间距 8px。这里照抄，所以对话框和平台自己的弹窗是同胞，
 * 而不是"插件自己发明的一张贴纸"。
 *
 * 之前踩过的坑：卡片用 --dsw-alias-bg-overlay，那个令牌在深色下是 #61666b
 * 的中灰 —— 白字压在中灰上，整张卡像一块没加载完的遮罩。
 *
 * ## 层级（按钮只允许一个实心）
 *
 * 主按钮（保存并关闭）实心；「丢弃并关闭」是中性描边，**悬停才染红**
 * —— 危险是这一下的后果，不需要一行大红字一直喊；「继续编辑」是文字型动作。
 *
 * 这里**不要**退回浏览器原生 confirm/alert —— 它们不受主题控制（深色界面里
 * 一块刺眼的白）、阻塞渲染进程，标题还是页面标题（"dsh remote"）。
 */
.dsh-files-dialog-backdrop {
  position: fixed; inset: 0; z-index: 1000;
  display: flex; align-items: center; justify-content: center;
  padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px;
  background: var(--dsw-alias-bg-mask-1);
  backdrop-filter: var(--dsw-mask-blur);
  animation: dsh-files-dialog-fade 0.16s ease-out;
}
.dsh-files-dialog {
  box-sizing: border-box;
  display: flex; flex-direction: column;
  width: min(420px, 100%);
  padding: 24px;
  border: 0;
  border-radius: var(--dsw-radius-panel);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsw-elevation-prominent);
  font-family: var(--dsw-font-family); font-size: 14px; line-height: 22px;
  animation: dsh-files-dialog-rise 0.16s ease-out;
}
.dsh-files-dialog h3 {
  margin: 0 0 16px;
  font-size: 16px; font-weight: 500; line-height: 24px;
  color: var(--dsw-alias-label-primary);
}
.dsh-files-dialog p { margin: 0; color: var(--dsw-alias-label-secondary); }

/* 头部：图标块 + 标题。36px 圆角方块，和平台列表行的图标同一种语言。 */
.dsh-files-dialog .dsh-files-dialog-head {
  display: flex; align-items: center; gap: 12px;
  padding-right: 4px;
}
.dsh-files-dialog .dsh-files-dialog-head h3 { margin: 0; }
.dsh-files-dialog .dsh-files-dialog-mark {
  flex: none; width: 36px; height: 36px;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-state-warn-tertiary);
  color: var(--dsw-alias-state-warn-label);
}
/* 正文：文件名一行（等宽、整行、可省略）+ 一句后果说明。 */
.dsh-files-dialog .dsh-files-dialog-body {
  display: flex; flex-direction: column; gap: 12px;
  margin-top: 20px;
}
.dsh-files-dialog .dsh-files-dialog-body p {
  font-size: 14px; line-height: 22px;
}
.dsh-files-dialog .dsh-files-dialog-file {
  display: flex; align-items: center; gap: 8px;
  width: 100%; min-width: 0; padding: 9px 12px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
  font-size: 12.5px; line-height: 18px;
}
.dsh-files-dialog .dsh-files-dialog-file-icon {
  flex: none; display: inline-flex;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-files-dialog .dsh-files-dialog-file-name {
  flex: 1 1 auto; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
}
/*
 * 平台 Modal 里的正文（输入 / 确认对话框的皮肤归平台，只有这一条是我们加的）：
 * 删除多条时正文是「一句话 + 每行一个路径」，折成一行就数不清要删几个。
 */
.dsh-files-dialog-text {
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 14px; line-height: 22px;
  white-space: pre-line;
}
/*
 * 「删除」：中性描边，**悬停才染红** —— 危险是这一下的后果，不需要一行大红字
 * 一直喊。平台 Button 没有 danger 变体，这里只补颜色，形状仍归平台。
 */
.dsh-files-dialog-danger:hover:not(:disabled) {
  border-color: var(--dsw-alias-state-error-secondary);
  color: var(--dsw-alias-state-error-primary);
  background: var(--dsw-alias-interactive-bg-hover-danger);
}
/* 页脚：右对齐，主按钮唯一实心。 */
.dsh-files-dialog-foot {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end;
  gap: 8px; margin-top: 24px;
}
/*
 * 窄屏（手机 / 分栏拖窄）：卡片会撞到背板的内边距。
 * 320px 视口下三颗按钮一行放不下 —— 改成竖排，主按钮留在**最下面**（拇指位）。
 */
@media (max-width: 420px) {
  .dsh-files-dialog-backdrop { padding: 16px; }
  .dsh-files-dialog { padding: 18px; }
  .dsh-files-dialog-foot { flex-direction: column; align-items: stretch; }
  .dsh-files-dialog .dsh-files-btn { width: 100%; justify-content: center; }
}
.dsh-files-dialog .dsh-files-btn {
  height: 32px; padding: 0 16px;
  border-radius: var(--dsw-radius-md);
  font-size: 13px; font-weight: 500;
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
.dsh-files-dialog .dsh-files-btn:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}
/* 「继续编辑」：文字型动作，去掉边框和底色。 */
.dsh-files-dialog .dsh-files-btn.is-ghost {
  border-color: transparent; background: transparent;
  color: var(--dsw-alias-label-secondary);
}
.dsh-files-dialog .dsh-files-btn.is-ghost:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
/* 「丢弃并关闭」：中性描边，悬停才染红。 */
.dsh-files-dialog .dsh-files-btn.is-outline {
  border: 0.5px solid var(--dsw-alias-border-l4);
  background: transparent;
  color: var(--dsw-alias-label-primary);
}
.dsh-files-dialog .dsh-files-btn.is-outline:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  border-color: var(--dsw-alias-border-l3);
}
.dsh-files-dialog .dsh-files-btn.is-outline.is-danger:hover:not(:disabled) {
  border-color: var(--dsw-alias-state-error-secondary);
  color: var(--dsw-alias-state-error-primary);
  background: var(--dsw-alias-interactive-bg-hover-danger);
}
@keyframes dsh-files-dialog-fade { from { opacity: 0; } }
@keyframes dsh-files-dialog-rise {
  from { opacity: 0; transform: translateY(4px); }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-files-dialog-backdrop, .dsh-files-dialog { animation: none; }
}

/*
 * ★ 这里**没有** .dsh-files-panel-foot（面板底部"2 文件"状态行）。
 *   用户要求去掉（见 FilesPanel.tsx）。
 */

/* ─────────────────────────── 右键菜单 ─────────────────────────── */
/*
 * 菜单本体与条目样式全部交给平台 Menu（compact）—— 和 Git 面板的右键菜单
 * 同一个组件、同一套令牌。这里只剩一个平台管不到的点：整棵菜单 portal 到
 * body 后，零尺寸的 fixed 包裹元素需要手动补回层级（见 tree/ContextMenu.tsx）。
 */
.dsh-files-menu-root { z-index: 1100; }

/* 拖拽落点：整行高亮 + 虚线框（目录 = 会进这个目录；文件 = 会进它的父目录）。 */
.dsh-files-tree-row.is-drop {
  background: var(--dsw-alias-interactive-bg-active);
  outline: 1px dashed var(--dsw-alias-brand-primary);
  outline-offset: -1px;
}

.dsh-files-btn.is-danger {
  color: var(--dsw-alias-state-error-primary);
  border-color: var(--dsw-alias-state-error-secondary);
}
.dsh-files-btn.is-danger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger); }

/* ─────────────────────────── 面板外壳 ─────────────────────────── */
.dsh-files-pane-shell { display: flex; flex-direction: column; height: 100%; min-height: 0; }

/*
 * ★ 设置页的样式**不在这里**：它是「开发工具」里的一个页签，只在打开时才渲染，所以
 *   settings.tsx 自己带一段 SETTINGS_CSS 随组件注入。以前这里有
 *   .dsh-files-settings / -hint / -table 三条规则（裸 table 那一版），现在组件
 *   已经不用它们了 —— 留着就是**两份定义同一个类名**，谁生效取决于注入顺序，
 *   正是 test/css-namespace.test.mjs 想避免的那类问题。
 */

/* ─────────────────────────── 状态栏动作 ─────────────────────────── */
.dsh-files-status {
  display: inline-flex; align-items: center; gap: 4px;
  height: 22px; padding: 0 6px;
  border: none; border-radius: 4px; background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: 11.5px; cursor: pointer;
}
.dsh-files-status:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-files-status.is-active { color: var(--dsw-alias-label-primary); }
`


/** 全部样式。 */
/*
 * ★ 这里曾经还有一段 WORKBENCH_CSS（.dsh-wb-host / .dsh-wb-panel /
 *   .dsh-wb-pane …）—— 是早期几轮里从 workbench 包复制过来的**死代码**，
 *   在本包里一个类名都没用到，但它会**真的被注入进文档**。
 *
 *   后果不是"多几条没用的规则"，而是**跨包的类名打架**：.dsh-wb-pane 在本包是
 *   position: absolute; inset: 0，在 workbench 包是 flex: 1 1 auto —— 谁的规则
 *   生效取决于两个插件谁先装样式。实测就是终端视图里右侧的终端列表被终端面板整个
 *   盖住（.dsh-wb-pane 变成了 280..1600 的绝对定位层），而 CSS 里完全看不出问题。
 *
 *   守卫见根仓库 test/css-namespace.test.mjs：同一个 .dsh-* 类名不许在两个包里
 *   各定义一次。
 */

/**
 * **文件编辑器组**：组容器 + 组里那条 VSCode 式的编辑器页签条。
 *
 * 
 * [对话][轨迹][文件 ✕]          ← 平台画的
 * ┌[📄 README.md ✕][📄 a.ts ✕]┐ ← 这里画的
 * │ /README.md      [动作]     │
 * │ 1  # …                     │
 * 
 *
 * 页签条固定高度、横向可滚（文件多了不换行，VSCode 同款行为）；
 * 预览页签用**斜体**区分（对齐 VSCode 的 Preview Editor）。
 */
const GROUP_CSS = `
.dsh-files-group {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.dsh-files-group-tabs {
  display: flex;
  align-items: stretch;
  flex: none;
  /* 页签高 30px；自绘滚动条是**浮在上面**的，不占高度。 */
  min-height: 30px;
  background: var(--dsw-alias-bg-layer-2);
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  /*
   * ★ sticky：让页签条**钉住**，不跟着正文滚。
   *
   *   为什么必须 sticky 而不是靠 height: 100%：平台给内容区套了一层
   *   overflow: auto 的 _scrollBody，而它和我们的 .dsh-files-group 之间还夹着
   *   一个**高度 auto** 的包装 div —— height: 100% 在 auto 父级上解析成 auto，
   *   于是组的高度等于内容高度，长文件一来整个组（含页签条）就被外层滚走。
   *   用户原话："文件标签下的文件列表头，你没有固定，会跟随滚动条移动"。
   *
   *   sticky 不依赖任何祖先的高度链，只要有滚动祖先就生效。
   */
  position: sticky;
  top: 0;
  z-index: 2;
}
.dsh-files-group-tabs::-webkit-scrollbar { height: 0; }
/* 页签列表：占满左侧、自己横向滚；右边的动作区**不跟着滚**。 */
.dsh-files-group-tablist-wrap {
  /* 自绘滚动条要**绝对定位在滚动容器外面**（在里面会跟着内容一起滚）。 */
  position: relative;
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
}
.dsh-files-group-tablist {
  display: flex;
  align-items: stretch;
  flex: 1 1 auto;
  min-width: 0;
  overflow-x: auto;
  overflow-y: hidden;
  /*
   * ★ 原生滚动条**藏掉**，换成下面自绘的那条。
   *
   *   为什么自绘：原生那条没法"鼠标放上去才出现" —— 实测 :hover::-webkit-scrollbar-thumb
   *   和"加 class 再改 background"**都不重绘**（像素级验证：悬停前后截图逐像素相同）。
   *   原生滚动条由滚动条绘制器画，祖先的 hover/class 不会让它失效重画；
   *   而一直显形又太扎眼（用户："不要那么明显"）。完整实测表见 tabs/scrollbar.ts。
   */
  scrollbar-width: none;
}
.dsh-files-group-tablist::-webkit-scrollbar { display: none; }
/*
 * 自绘滚动条：一条 4px 的轨道 + 一个滑块。
 * 默认透明，**鼠标在页签条上（或正在拖）**才现形 —— 普通元素的 :hover 是会重绘的。
 * 轨道一直占着位置，所以现形时不会跳布局。
 */
.dsh-files-group-scrollbar {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 1px;
  height: 4px;
  opacity: 0;
  transition: opacity 120ms ease;
  pointer-events: none;
}
.dsh-files-group-tablist-wrap:hover .dsh-files-group-scrollbar,
.dsh-files-group-scrollbar.is-dragging { opacity: 1; pointer-events: auto; }
.dsh-files-group-scrollbar-thumb {
  height: 100%;
  border-radius: 2px;
  background: var(--dsw-alias-border-l3);
}
.dsh-files-group-scrollbar-thumb:hover { background: var(--dsw-alias-border-l4); }
/* Firefox 之类不支持 ::-webkit-scrollbar 的：退回标准属性（那边 thin 是真细条）。 */
@supports not selector(::-webkit-scrollbar) {
  .dsh-files-group-tablist { scrollbar-width: thin; }
}

/*
 * 动作按钮区（VSCode 布局：左边打开的文件页签、右边动作按钮）。
 *
 * 按钮是 FileViewer 用 portal 画进来的，所以这里只负责"排在哪、多宽"。
 * flex: none 是关键 —— 否则页签一多，按钮会被挤扁。
 */
.dsh-files-group-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: none;
  padding: 0 6px;
  border-left: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
}

.dsh-files-group-tab {
  display: flex;
  align-items: center;
  /* 先**缩**再滚：页签多的时候允许挤到 84px（名字省略号），再溢出才出滚动条。 */
  flex: 0 1 auto;
  min-width: 84px;
  max-width: 200px;
  gap: 5px;
  flex: none;
  max-width: 200px;
  padding: 0 6px 0 9px;
  border-right: 1px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-secondary);
  font-size: 12.5px;
  cursor: pointer;
  user-select: none;
}
/*
 * position: relative 只为落点指示线（下面两个伪元素）—— 它们要贴着页签的左右边。
 * 注意页签本身**没有** overflow: hidden，否则那条线会被裁掉。
 */
.dsh-files-group-tab { position: relative; }
.dsh-files-group-tab:hover { background: var(--dsw-alias-bg-layer-3); }
/* 拖动中的那个页签淡一点，让"我正抓着它"看得出来。 */
.dsh-files-group-tab.is-dragging { opacity: 0.5; }
/*
 * 落点指示线：拖动排序时告诉用户"松手会插在这儿"。
 *
 * 用伪元素而不是插一个占位 div：占位 div 会改变布局、让页签在拖动过程中左右跳，
 * 落点判定（按矩形算）跟着抖 —— 用户会觉得"拖不准"。
 */
.dsh-files-group-tab.is-drop-before::before,
.dsh-files-group-tab.is-drop-after::after {
  content: '';
  position: absolute;
  top: 3px;
  bottom: 3px;
  width: 2px;
  border-radius: 1px;
  background: var(--dsw-alias-label-primary-bluish);
}
.dsh-files-group-tab.is-drop-before::before { left: -1px; }
.dsh-files-group-tab.is-drop-after::after { right: -1px; }
/*
 * 分栏时"另一栏显示的那个页签"的标记。
 *
 * 用 box-shadow: inset 而不是伪元素：伪元素已经被落点指示线占着了，
 * 拖动中同时命中两个状态时会把落点线吃掉（而那正是最需要看清落点的时候）。
 */
.dsh-files-group-tab.is-other-pane { box-shadow: inset 2px 0 0 0 var(--dsw-alias-border-l3); }
/*
 * ★ 激活页签：**底色 + 底部 2px 强调线**（用户："编辑器选择有点看不出来是选中的"）。
 *
 *   上一版只换 bg-base。在深色主题里 bg-layer-2（#2c2c2e）与 bg-base
 *   （#151517）的亮度差很小，页签条一行扫过去几乎一样；唯一的视觉线索其实是
 *   浏览器给 tabIndex=0 元素画的**焦点环**（被 overflow 裁成底部一条蓝线）——
 *   焦点一移走，选中态就彻底看不见了。
 *
 *   现在两件事分开：
 *   - 底色用 --dsw-specific-sidebar-nav-item-active（右栏选中项用的同一档），
 *     浅色是 #ebeef2、深色是 #43454a，两种主题下都比页签条亮一档，一眼能分；
 *   - 底部 2px 用 label-primary-bluish（浅色深蓝 / 深色近白）画出 IDEA 那种
 *     "当前页签"下缘线。用 background-image 而不是 box-shadow / 伪元素：
 *     伪元素已被拖动落点线占着，box-shadow 被分栏标记占着，三者不能互相覆盖。
 *
 * ⚠️ 仍然**不要**加顶线（inset 0 2px 0 0 配 brand-primary）：
 *   实测踩过，brand-primary 在浅色下是近黑（rgb(15,17,21)），用户原话是
 *   "文件名称上怎么有一个边框一样的，去掉"。底部线不会被误认成"边框"。
 */
.dsh-files-group-tab.is-active {
  background-color: var(--dsw-specific-sidebar-nav-item-active, var(--dsw-alias-bg-layer-3));
  background-image: linear-gradient(
    to top,
    var(--dsw-alias-label-primary-bluish) 0 2px,
    transparent 2px
  );
  color: var(--dsw-alias-label-primary);
}
/*
 * 焦点环只留给键盘（:focus-visible）。鼠标点页签也会让它拿到焦点，默认那圈
 * 焦点环会被页签条的 overflow: hidden 裁成一条边，看起来像"选中线"，和真正的
 * 选中态混在一起 —— 用户就分不清"我点了它"和"它现在是打开的"。
 */
.dsh-files-group-tab:focus:not(:focus-visible) { outline: none; }
.dsh-files-group-tab:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: -2px;
}
/* 预览页签：斜体 —— 对齐 VSCode 的 Preview Editor。 */
.dsh-files-group-tab.is-preview .dsh-files-group-tab-name { font-style: italic; }
.dsh-files-group-tab-name {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.dsh-files-group-tab-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 0;
  border-radius: 3px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  flex: none;
  opacity: 0;
}
.dsh-files-group-tab:hover .dsh-files-group-tab-close,
.dsh-files-group-tab.is-active .dsh-files-group-tab-close { opacity: 1; }
/*
 * 票 05：文件页签上的**错误点**（紧挨关闭按钮，也就是 dirty 点的左边）。
 *
 * 与 dirty 点同尺寸 / 同圆点形态，只换颜色：dirty 代表"没保存"，红点代表
 * "这个文件有 error"。flex: none 保证页签挤到 84px 名字开始省略时圆点不被压掉。
 */
.dsh-files-group-tab-error {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-state-error-primary);
}
/* 未保存圆点：✕ 的替身（点它还是关闭，只是会先问一句）。 */
.dsh-files-group-tab-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--dsw-alias-label-primary);
}

.dsh-files-group-tab-close:hover {
  background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-primary);
}
.dsh-files-group-body {
  flex: 1 1 auto;
  min-height: 0;
  /* 拖动落点区要绝对定位在这上面。 */
  position: relative;
  display: flex;
  /*
   * ★ 横向排（分栏时两栏**左右并排**）。
   *
   *   实测踩过：这里原来是 column —— 分栏后两栏变成上下叠着，探针量出来两栏的
   *   getBoundingClientRect() 一模一样（都是 x=280、宽 393），也就是"分栏"看着
   *   像"两个文件挤在一栏里"。VSCode 的 Split Right 是左右并排，用户要的也是
   *   "同时预览 2 个文件"（对照着看），上下叠着对照不了。
   *
   *   单栏时也不受影响：flex: 1 1 0 的子项在 row 里照样撑满整宽整高。
   */
  flex-direction: row;
}
/*
 * 一栏（VSCode 的编辑器组）。单栏时它就是一个撑满的容器，分栏时两栏并排各占一半。
 *
 * ⚠️ min-width: 0 不能少：flex 项默认 min-width: auto，里面的长代码行会把
 *    栏撑宽，两栏一起把内容区顶出横向滚动条。
 */
.dsh-files-group-pane {
  flex: 1 1 0;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  /*
   * ★ contain: size —— 让这一栏的尺寸**与自己的内容无关**。
   *
   *   这是"分栏后正文会长到 1543px、把整个内容区顶出外层滚动条"的根因修复。
   *
   *   平台的内容区是 flex 链：scrollBody（定高 823、overflow auto）
   *   → viewArea（**flex: 1 0 auto**，也就是 flex-shrink: 0，永远不缩）
   *   → 我们的 .dsh-files-group（height: 100%）。
   *   单栏时我们的内容高度只有 ~790，viewArea 靠 flex-grow 撑到 823，我们的组被
   *   stretch 到 823（定高）→ 一切正常。
   *   分栏后每栏只有 ~196px 宽，编辑器里的长行折行，CodeMirror 的自然高度涨到 1489；
   *   这个高度沿着 auto 链一路上传 → viewArea 拒绝收缩 → 组变成 1543 →
   *   scrollBody 出现外层滚动条，两栏各自 1512 高（用户要"并排对照"，结果要滚着看）。
   *
   *   contain: size 把这条"内容 → 祖先"的尺寸反馈**切断**：栏的尺寸只由 flex 决定
   *   （宽度来自 flex-basis，高度来自 stretch），内容再高也不会撑大它。
   *   于是 viewArea 恢复成 823，两栏各 792，编辑器在**自己内部**滚动 —— 这才是
   *   VSCode 的行为（每个编辑器组各滚各的）。
   *
   *   实测：contain 前 group=1543 / pane=1512 / scrollBody sh=1543；contain 后
   *   group=823 / pane=792 / scrollBody sh=ch=823（外层不再滚）。
   *
   *   min-height 是**兜底**：万一哪天祖先链给不出确定高度，栏也不会塌成 0 高。
   *   （只给 pane 加，不给 viewer 加 —— viewer 在侧边栏内联模式也用，那边的高度
   *   来自面板自己的 flex，不能让它跟内容脱钩。）
   */
  contain: size layout paint;
  min-height: 120px;
}
/* 两栏之间的分界线。 */
.dsh-files-group-pane + .dsh-files-group-pane { border-left: 1px solid var(--dsw-alias-border-l2); }
/*
 * 页签条右端那颗加号（以及组级按钮）。
 *
 * 对齐右侧边栏页签条：左边一排页签，中间是当前文件的动作按钮，加号在**最右端**。
 */
.dsh-files-group-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 24px;
  height: 24px;
  margin-right: 2px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.dsh-files-group-btn:hover {
  background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-primary);
}
.dsh-files-group-btn[aria-expanded="true"] {
  background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-primary);
}
/*
 * 拖动落点区：拖到正文左半/右半 = 把页签放到那一栏（对齐侧边栏的落点区）。
 *
 * 只画内描边 + 一点点底色，颜色全走令牌；pointer-events: none 是必须的 ——
 * 它浮在正文上，吃到指针事件的话拖动中途就会"掉线"（我们自己按坐标算落点）。
 */
.dsh-files-group-dropzone {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 50%;
  z-index: 5;
  pointer-events: none;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--dsw-alias-bg-layer-3);
  box-shadow: inset 0 0 0 2px var(--dsw-alias-label-primary-bluish);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
}
.dsh-files-group-dropzone.is-right { left: auto; right: 0; }
`

/**
 * 文件视图占着内容区时**收掉对话输入框**（用户要求）。
 *
 * 为什么是"藏"而不是"不渲染"：见 `marker.ts` 里 `VIEW_ACTIVE_CLASS` 的说明 ——
 * 官方的 `conversation.composer` 链式槽在**渲染期**求值，永远慢一帧。
 *
 * 两个选择器都要：
 * - `[data-composer-seat]` 是宿主自己挂的座位（它带 `ResizeObserver` 同步
 *   `--dsh-composer-height`），收掉之后滚动区会自动长回来；
 * - `[data-conversation-region="composer"]` 是同一块的区域标记 ——
 *   宿主换 DOM 结构时至少有一个还能命中。
 *
 * 用 `display: none`（不是 `visibility` / `height: 0`）：布局真的让出来。
 *
 * ## 还顺手收掉对话的「正文宽度把手」
 *
 * `[data-width-handle]` 是对话根上的左右两条**绝对定位**拖拽区（宿主用它改
 * 正文宽度）。文件视图接管内容区之后对话根还挂着，把手就会浮在编辑器边缘：
 * 鼠标掠过 gutter 时冒出一条 2px 的可拖动竖线（用户实拍："编辑器边缘出现可以
 * 拖动的东西"）。文件视图里没有对话正文可调宽，直接收掉。
 *
 * ⚠️ 用 `data-width-handle` 而不是宿主的哈希类名：类名随构建变，`data-` 属性
 *    是宿主 JSX 里写死的稳定锚点（同 `data-composer-seat` 的做法）。
 */
const VIEW_CSS = `
html.dsh-files-view-active [data-composer-seat],
html.dsh-files-view-active [data-conversation-region="composer"],
html.dsh-files-view-active [data-width-handle] {
  display: none !important;
}
`
/**
 * 调试装饰：断点圆点（画在行号里）、暂停行、hover 浮层。
 *
 * 用 CodeMirror 的 gutter / decoration 类名，不依赖编辑器内部结构。
 */
const DEBUG_CSS = `
/*
 * 运行 gutter：main 方法 / package.json 脚本左边的 ▶（v3 的主入口）。
 *
 * - 位置在行号与折箭之间（IDEA 的排法）：断点压在行号上、管"哪里停"；
 *   这一列管"从这里跑"；
 * - 列宽 **14px**：图标本身 12px，两侧各留 1px。用户要求"行号栏尽量窄"，
 *   这一列只放 ▶，不再和问题图标共用；
 * - 未建配置 = 灰；已建配置 = 绿（is-configured）。
 *
 * 问题（错误 / 警告）只在正文里画波浪线，不再在 gutter 里放图标（用户要求）。
 */
.dsh-files-run-gutter {
  width: 14px;
}
/*
 * 文件里**一个 ▶ 都没有**时，这一列不留宽度。
 *
 * 用户实拍（图 1）：断点打在行号上之后，行号与正文之间空出一条 26px 的竖白条 ——
 * 就是这条 14px 的 ▶ 列 + 右边 12px 的折箭列。折箭列得留着（列宽要稳，否则鼠标
 * 移进去整块正文会左右跳），▶ 列没有必要：没有锚点的文件里它永远是空的。
 */
.dsh-files-run-gutter:not(:has(.dsh-files-run-mark)) {
  width: 0;
}
.dsh-files-run-gutter .cm-gutterElement {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  line-height: 1;
}
.dsh-files-run-mark {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 12px;
  height: 12px;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  transition: color 120ms ease, transform 120ms ease;
}
/* 9×12 的实心三角：不靠字体里的字形（字号随字体/缩放漂）。 */
.dsh-files-run-mark::before {
  content: "";
  width: 0;
  height: 0;
  border-left: 9px solid currentColor;
  border-top: 6px solid transparent;
  border-bottom: 6px solid transparent;
}
/* 悬停时整条 gutter 变亮，而不是只有那个 9px 的三角 —— 点起来才不费劲。 */
.dsh-files-run-gutter:hover .dsh-files-run-mark {
  color: var(--dsw-alias-brand-primary);
}
.dsh-files-run-mark:hover {
  transform: scale(1.15);
}
.dsh-files-run-mark.is-configured {
  color: var(--dsw-alias-state-success-primary);
}
/*
 * 票 07：开了「减少动效」就不再给 gutter 图标过渡（菜单本身没有任何 transition /
 * animation，见 run-menu.tsx）。
 */
@media (prefers-reduced-motion: reduce) {
  .dsh-files-run-mark {
    transition: none;
  }
}
/*
 * 测试 gutter：测试定义行旁的运行按钮（Java / Python / TypeScript / Vue 同一个）。
 *
 * 与运行 gutter 一样窄（14px），放在它后面、行号前面；没有测试的文件收成 0 宽。
 * 状态用图标 + 语义色表达：未运行 ▶、运行中转圈、通过 ✓、失败 ✕、跳过 –。
 */
.dsh-files-test-gutter {
  width: 14px;
}
.dsh-files-test-gutter:not(:has(.dsh-files-test-mark)) {
  width: 0;
}
.dsh-files-test-gutter .cm-gutterElement {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  line-height: 1;
}
.dsh-files-test-mark {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 12px;
  height: 12px;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  transition: color 120ms ease, transform 120ms ease;
}
.dsh-files-test-mark:hover {
  color: var(--dsw-alias-brand-primary);
  transform: scale(1.15);
}
.dsh-files-test-mark:focus-visible {
  outline: 1px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
  border-radius: 2px;
}
.dsh-files-test-glyph {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 12px;
  height: 12px;
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
}
.dsh-files-test-mark[data-test-status='idle'] .dsh-files-test-glyph,
.dsh-files-test-mark[data-test-status='cancelled'] .dsh-files-test-glyph {
  width: 0;
  height: 0;
  border-left: 8px solid currentColor;
  border-top: 5px solid transparent;
  border-bottom: 5px solid transparent;
}
.dsh-files-test-mark[data-test-status='running'] {
  color: var(--dsw-alias-brand-primary);
}
.dsh-files-test-mark[data-test-status='running'] .dsh-files-test-glyph {
  width: 8px;
  height: 8px;
  border: 1.5px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  animation: dsh-files-test-spin 0.7s linear infinite;
}
.dsh-files-test-mark[data-test-status='running'][data-test-cancelling='true'] {
  opacity: 0.6;
}
.dsh-files-test-mark[data-test-status='passed'] {
  color: var(--dsw-alias-state-success-primary);
}
.dsh-files-test-mark[data-test-status='passed'] .dsh-files-test-glyph::before {
  content: "✓";
}
.dsh-files-test-mark[data-test-status='failed'] {
  color: var(--dsw-alias-state-error-primary);
}
.dsh-files-test-mark[data-test-status='failed'] .dsh-files-test-glyph::before {
  content: "✕";
}
.dsh-files-test-mark[data-test-status='skipped'] .dsh-files-test-glyph::before {
  content: "–";
}
.dsh-files-test-mark[data-test-status='skipped'] {
  color: var(--dsw-alias-label-tertiary);
}
@keyframes dsh-files-test-spin {
  to {
    transform: rotate(360deg);
  }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-files-test-mark {
    transition: none;
  }
  .dsh-files-test-mark[data-test-status='running'] .dsh-files-test-glyph {
    animation-duration: 2s;
  }
}
/*
 * 运行 gutter 菜单（票 07；票 10 改为「零尺寸 fixed 包围元素 + 列表绝对定位」，
 * 见 run-menu.tsx）。
 *
 * 平台 Menu 负责卡片本身与定位，这里只剩平台管不到的两件事：
 * 1. 禁用项的**第二行原因** —— 平台的 itemLabel 是单行省略号，原因被截掉就等于
 *    没给原因，所以 run-menu.tsx 用两行小 flex 覆盖；
 * 2. 就地渲染的列表没有平台 portal 列表的 1100 层级，用根元素把层级补回来。
 *
 * ⚠️ 不再有 0×0 的 fixed 宿主 / 锚点元素样式：那是旧的「量矩形」定位机制
 * （宿主 0.2.2 已删除该 prop，且不 spread 未知 props）。定位只走
 * Menu.anchorPoint，留两套会让人不知道该改哪一套。
 * （这段注释在模板字符串里：不能出现反引号。）
 */
.dsh-files-run-menu-row {
  display: flex;
  flex-direction: column;
  gap: 1px;
  white-space: normal;
}
.dsh-files-run-menu-hint {
  color: var(--dsw-alias-label-tertiary);
  font-size: 10px;
  line-height: 1.35;
}
/*
 * 菜单的**根包裹元素**：它是 0×0 的 fixed 定位盒子（平台 Menu 按 anchorPoint
 * 内联写 left/top）。列表是它的绝对定位子节点，不再是平台的 portal 列表 ——
 * 那个列表自带 z-index: 1100，就地渲染的列表没有，所以在这里把根元素的层级
 * 抬到同一档，避免被底部工作台 / 浮动面板盖住（菜单必须永远在最上层）。
 *
 * ⚠️ 根元素只有 0×0，不能写 overflow / max-height；尺寸归列表自己。
 */
.dsh-files-run-menu-root {
  z-index: 1100;
}
/*
 * 断点圆点：画在**行号格**里（lineNumberMarkers），有断点的那一行不画数字。
 *
 * 圆点是 **12px 的 CSS 盒子**而不是「●」字形 —— 字号随字体/缩放漂，盒子不漂。
 * 定位贴着数字的**右边缘**（right: 4px，行号格右内边距 5px）：数字本来就是右
 * 对齐的，圆点因此落在数字原本的位置上，而不是格子中间那条"看起来歪"的左车道。
 * 父格子的 position: relative 在 theme.ts 的 .cm-lineNumbers .cm-gutterElement 上。
 *
 * ⚠️ 不要给 .cm-gutterElement 写 height / min-height：CodeMirror 按每一行的实测
 *    行高**内联**设置高度与 marginTop，我们再压一个最小高度会让 spacer 和每一行
 *    都比正文高一点，几十行后断点就整体错位。
 */
.dsh-files-breakpoint-dot {
  box-sizing: border-box;
  position: absolute;
  top: 50%;
  right: 3px;
  transform: translateY(-50%);
  z-index: 1;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background-color: currentColor;
  /* 行号 gutter 的文字色是灰的；圆点自带错误色，不跟着 active-line 变。 */
  color: var(--dsw-alias-state-error-primary);
  pointer-events: none;
}
/*
 * 记录在案但**没装进 JVM** 的断点：空心红圈（此处是警示色的描边圆）。
 *
 * 典型原因：这一行没有可执行代码（空行 / 注释 / 方法签名），或者源码比
 * target/classes 新、行号已经漂了。画成实心的话用户会一直等一个永远不会
 * 命中的断点 —— 必须一眼能看出"这个不生效"。
 */
.dsh-files-breakpoint-dot.is-missing {
  background-color: transparent;
  border: 2px solid currentColor;
  color: var(--dsw-alias-state-warn-primary);
}
/* 全局静音：断点还在但不会停，画成半透明，别让人以为它还生效。 */
.dsh-files-breakpoint-dot.is-muted {
  opacity: 0.4;
}
/*
 * 断点行 + 暂停行的**底色**（IDEA 的两种底：断点行淡红、停在那一行是蓝）。
 *
 * 两条规则都写成 .cm-line 加断点 / 暂停类（两个类）而不是单个类：
 * .cm-activeLine 是 CodeMirror 基础主题里的单类规则，而它的样式表**插在我们的
 * 后面**（编辑器挂载时才注入），同优先级拼不过。两类的选择器保证"点一下那一行、
 * 把光标放上去也不变色" —— 这正是用户提的"点击和鼠标输入那行不要变"。
 *
 * 顺序也有意义：暂停行排在断点行**之后** —— 停在断点上时两个类同时在，蓝底赢。
 */
.cm-line.dsh-files-breakpoint-line {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 7%, transparent);
}
.cm-line.dsh-files-debug-line,
.cm-line.cm-activeLine.dsh-files-debug-line {
  background: var(--dsw-alias-bg-document-selection);
}
.dsh-files-debug-hover {
  max-width: 420px;
  padding: 4px 7px;
  font-family: var(--dsw-font-markdown-code-block-font-family, ui-monospace, monospace);
  font-size: 11px;
  line-height: 1.5;
  white-space: pre-wrap;
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  color: var(--dsw-alias-label-primary);
}
`

/**
 * 语言悬停卡（`language-hover-card.tsx`）。
 *
 * 卡片由本插件自己 portal 到 body 并按视口坐标定位，不再用平台 `HoverCard`：
 * 编辑器面板的 `contain: paint` 会把 fixed 锚点的包含块改成面板，卡片会整体
 * 偏移一个面板原点（用户实拍的"弹到右上角"）。
 *
 * 视觉口径：
 * - 不透明表面 + 细边 + 平台 elevation 阴影，压在代码上也能读；
 * - 签名用等宽字体 + 极浅品牌色底，文档用正文次级色；列表 / 代码块按块排版；
 * - 文档区自己滚动（卡片最大高度由 `placeHoverCard` 给），签名始终留在顶部。
 */
const HOVER_CSS = `
.dsh-files-language-hover-card {
  position: fixed;
  z-index: 100;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  overflow: hidden;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: var(--dsw-elevation-panel);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family);
  font-size: 12.5px;
  line-height: 1.65;
  user-select: text;
  animation: dsh-files-language-hover-in 120ms ease-out;
  -webkit-app-region: no-drag;
}
.dsh-files-language-hover-card[data-scrollable]::after {
  content: "";
  position: absolute;
  right: 0;
  bottom: 0;
  left: 0;
  height: 18px;
  pointer-events: none;
  background: linear-gradient(to bottom, transparent, var(--dsw-alias-bg-layer-1));
}
@keyframes dsh-files-language-hover-in {
  from { opacity: 0; transform: translateY(-2px); }
  to { opacity: 1; transform: none; }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-files-language-hover-card { animation: none; }
}
.dsh-files-language-hover-body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
}
.dsh-files-language-hover-signature {
  flex: none;
  padding: 9px 12px;
  background: var(--dsw-alias-bg-layer-1);
  background: color-mix(in oklch, var(--dsw-alias-brand-primary) 4%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-markdown-code-font-family);
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.dsh-files-language-hover-signature.is-sectioned {
  border-bottom: 1px solid var(--dsw-alias-border-l2);
}
.dsh-files-language-hover-doc {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 10px 12px 12px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12.5px;
  line-height: 1.65;
  overflow-wrap: anywhere;
  scrollbar-gutter: stable;
}
.dsh-files-language-hover-doc p {
  margin: 0;
}
.dsh-files-language-hover-doc p + p,
.dsh-files-language-hover-doc p + ul,
.dsh-files-language-hover-doc ul + p,
.dsh-files-language-hover-doc ul + ul {
  margin-top: 8px;
}
.dsh-files-language-hover-doc ul {
  margin: 0;
  padding-left: 16px;
  list-style: disc;
}
.dsh-files-language-hover-doc li {
  margin: 2px 0;
}
.dsh-files-language-hover-doc li::marker {
  color: var(--dsw-alias-label-tertiary);
}
.dsh-files-language-hover-code {
  margin: 0;
  padding: 8px 10px;
  overflow-x: auto;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-markdown-code-block);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-markdown-code-font-family);
  font-size: 11.5px;
  line-height: 1.55;
  white-space: pre;
  tab-size: 4;
}
.dsh-files-language-hover-doc p + .dsh-files-language-hover-code,
.dsh-files-language-hover-doc ul + .dsh-files-language-hover-code,
.dsh-files-language-hover-code + .dsh-files-language-hover-code,
.dsh-files-language-hover-code + p,
.dsh-files-language-hover-code + ul {
  margin-top: 8px;
}
`

/**
 * 附 A：移动成员的插入线 / grabbing 光标 / 提示条 / 符号候选浮层。
 *
 * 全部颜色走平台令牌，类名统一 `dsh-files-` 前缀（跨包唯一性由根测试守）。
 * 插入线用行装饰上的渐变，而不是往文档里插 widget —— widget 会改变光标位置，
 * 而这里只是**预览**下一次移动会发生什么。
 */
const NAV_CSS = `
/*
 * 插入线：点在目标成员上半 → 线贴目标第一行顶部；下半 → 贴最后一行底部。
 * 2px 的渐变而不是 border：border 会把行高撑开 1px，移动预览不该改变布局。
 */
.dsh-files-member-insert.is-before {
  background-image: linear-gradient(to bottom, var(--dsw-alias-brand-primary) 0 2px, transparent 2px);
}
.dsh-files-member-insert.is-after {
  background-image: linear-gradient(to top, var(--dsw-alias-brand-primary) 0 2px, transparent 2px);
}
/* Ctrl+拖拽预览期间：光标换成「正在搬东西」，和插入线一起表达"松手就落在这"。 */
.dsh-files-member-drag .cm-content { cursor: grabbing; }

/* 一次性的状态提示（移动被拒绝 / 会破坏语法 / 找不到符号）。 */
.dsh-files-editor-notice {
  position: absolute;
  left: 50%;
  bottom: 14px;
  transform: translateX(-50%);
  z-index: 60;
  max-width: min(520px, 80%);
  padding: 6px 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family);
  font-size: 12px;
  line-height: 1.45;
  box-shadow: 0 4px 14px var(--dsw-alias-bg-overlay);
  /* 提示条不该挡住下一次点击。 */
  pointer-events: none;
}

/* 重命名符号的小表单（编辑器顶部居中；Enter 提交 / Esc 取消）。 */
.dsh-files-rename-prompt {
  position: absolute;
  top: 10px;
  left: 50%;
  z-index: 65;
  display: flex;
  flex-direction: column;
  gap: 6px;
  box-sizing: border-box;
  width: min(380px, calc(100% - 24px));
  padding: 8px 10px;
  transform: translateX(-50%);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family);
  font-size: 12px;
  box-shadow: 0 8px 24px var(--dsw-alias-bg-overlay);
}
.dsh-files-rename-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dsh-files-rename-label {
  flex: none;
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  white-space: nowrap;
}
.dsh-files-rename-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  outline: none;
}
.dsh-files-rename-input:focus {
  border-color: var(--dsw-alias-brand-primary);
  background: var(--dsw-alias-bg-layer-1);
}
.dsh-files-rename-input:disabled { opacity: 0.6; }
.dsh-files-rename-confirm,
.dsh-files-rename-cancel {
  flex: none;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  white-space: nowrap;
  cursor: pointer;
}
.dsh-files-rename-cancel { border-color: transparent; color: var(--dsw-alias-label-secondary); }
.dsh-files-rename-confirm {
  border-color: transparent;
  background: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary-foreground);
}
.dsh-files-rename-confirm:hover:not(:disabled) { filter: brightness(0.94); }
.dsh-files-rename-cancel:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-files-rename-confirm:disabled,
.dsh-files-rename-cancel:disabled { opacity: 0.55; cursor: default; }
.dsh-files-rename-confirm:focus-visible,
.dsh-files-rename-cancel:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color);
  outline-offset: 1px;
}
.dsh-files-rename-error {
  margin: 0;
  color: var(--dsw-alias-state-error-primary);
  font-size: 11.5px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.dsh-files-rename-error[hidden] { display: none; }

/* Inline Assistant 浮层（选区改写：prompt → 生成中 → diff 预览 → 应用）。 */
.dsh-files-inline-assist-host {
  position: absolute;
  top: 10px;
  left: 50%;
  z-index: 65;
  width: min(560px, calc(100% - 24px));
  transform: translateX(-50%);
}
.dsh-files-inline-assist {
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-sizing: border-box;
  max-height: min(72vh, 560px);
  overflow: hidden;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family);
  font-size: 12px;
  line-height: 1.45;
  box-shadow: 0 8px 24px var(--dsw-alias-bg-overlay);
}
.dsh-files-inline-assist-head,
.dsh-files-inline-assist-actions,
.dsh-files-inline-assist-preview-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.dsh-files-inline-assist-title {
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.dsh-files-inline-assist-spacer { flex: 1 1 auto; }
.dsh-files-inline-assist-close {
  flex: none;
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  line-height: 22px;
  cursor: pointer;
}
.dsh-files-inline-assist-close:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-files-inline-assist-close:disabled { opacity: 0.55; cursor: default; }
.dsh-files-inline-assist-form,
.dsh-files-inline-assist-preview {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-height: 0;
}
.dsh-files-inline-assist-label {
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
}
.dsh-files-inline-assist-input {
  box-sizing: border-box;
  width: 100%;
  height: 30px;
  padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  outline: none;
}
.dsh-files-inline-assist-input:focus {
  border-color: var(--dsw-alias-brand-primary);
  background: var(--dsw-alias-bg-layer-1);
}
.dsh-files-inline-assist-input:disabled { opacity: 0.6; }
.dsh-files-inline-assist-hint {
  margin: 0;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 1.4;
}
.dsh-files-inline-assist-busy {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
}
.dsh-files-inline-assist-button {
  flex: none;
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  white-space: nowrap;
  cursor: pointer;
}
.dsh-files-inline-assist-button:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-files-inline-assist-button.is-primary {
  border-color: transparent;
  background: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary-foreground);
}
.dsh-files-inline-assist-button.is-primary:hover:not(:disabled) {
  background: var(--dsw-alias-brand-primary);
  filter: brightness(0.94);
}
.dsh-files-inline-assist-button:disabled { opacity: 0.55; cursor: default; }
.dsh-files-inline-assist-button:focus-visible,
.dsh-files-inline-assist-close:focus-visible,
.dsh-files-inline-assist-input:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color);
  outline-offset: 1px;
}
.dsh-files-inline-assist-error {
  margin: 0;
  color: var(--dsw-alias-state-error-primary);
  font-size: 11.5px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.dsh-files-inline-assist-summary {
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
}
.dsh-files-inline-assist-diff {
  flex: 1 1 auto;
  min-height: 0;
  max-height: 300px;
  overflow: auto;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-base);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  font-size: 11.5px;
  line-height: 18px;
}
.dsh-files-inline-assist-diff:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color);
  outline-offset: -2px;
}
.dsh-files-inline-assist-diff-row {
  display: flex;
  align-items: flex-start;
  min-width: max-content;
  padding: 0 8px 0 6px;
  color: var(--dsw-alias-label-primary);
}
.dsh-files-inline-assist-diff-row.is-added {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent);
}
.dsh-files-inline-assist-diff-row.is-removed {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
}
.dsh-files-inline-assist-diff-row.is-gap {
  justify-content: center;
  padding: 2px 10px;
  color: var(--dsw-alias-label-tertiary);
  font-style: italic;
}
.dsh-files-inline-assist-diff-no {
  flex: none;
  width: 32px;
  padding-right: 6px;
  text-align: right;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
  user-select: none;
}
.dsh-files-inline-assist-diff-sign {
  flex: none;
  width: 14px;
  text-align: center;
  user-select: none;
}
.dsh-files-inline-assist-diff-row.is-added .dsh-files-inline-assist-diff-sign {
  color: var(--dsw-alias-state-success-primary);
}
.dsh-files-inline-assist-diff-row.is-removed .dsh-files-inline-assist-diff-sign {
  color: var(--dsw-alias-state-error-primary);
}
.dsh-files-inline-assist-diff-text { white-space: pre; }
.dsh-files-inline-assist-diff-note {
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
}
.dsh-files-inline-assist-diff-empty {
  padding: 12px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  text-align: center;
}

/* 符号候选 / 大纲浮层。position: fixed + 视口夹取，见 symbol-nav.ts 的 placeMenu。 */
.dsh-files-symbol-menu {
  /* 尺寸是单一来源：editor/location-chooser.ts 的 LOCATION_MENU_WIDTH /
     LOCATION_MENU_HEIGHT 用同样的值做视口贴边夹取，改这里要同步改那里。 */
  position: fixed;
  z-index: 70;
  display: flex;
  flex-direction: column;
  width: 340px;
  max-height: 280px;
  overflow: hidden;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family);
  font-size: 12px;
  box-shadow: 0 8px 24px var(--dsw-alias-bg-mask-drop);
}
.dsh-files-symbol-menu-title {
  flex: none;
  padding: 6px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
}
.dsh-files-symbol-menu-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
}
.dsh-files-symbol-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  padding: 5px 10px;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dsh-files-symbol-item:hover { background: var(--dsw-alias-interactive-bg-hover); }
/* 票 06：位置列表的键盘选中态（不只靠 hover，↑↓ 移动时也要看得见）。 */
.dsh-files-symbol-item.is-active,
.dsh-files-symbol-item[aria-selected='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
  outline: 1px solid var(--dsw-alias-brand-primary);
  outline-offset: -1px;
}
.dsh-files-symbol-kind {
  flex: none;
  width: 62px;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
}
.dsh-files-symbol-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-files-symbol-where {
  flex: none;
  margin-left: auto;
  max-width: 130px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
}
/* 票 06：列表底部操作提示 + 关闭按钮。 */
.dsh-files-symbol-menu-hint {
  flex: none;
  padding: 5px 10px;
  border-top: 1px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
}
.dsh-files-symbol-menu-close {
  position: absolute;
  top: 2px;
  right: 4px;
  padding: 0 4px;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: 14px;
  line-height: 1.2;
  cursor: pointer;
}
.dsh-files-symbol-menu-close:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }

/* ── 搜索窗（IDEA 的 Search Everywhere） ────────────────────────
 *
 * 视觉目标：命令面板。四条规则决定它好不好看，其余都是细节：
 *
 * 1. **一整块表面**：整窗只用 bg-layer-1，页眉/底栏不再各刷一层底色 ——
 *    平台令牌里 bg-overlay 是偏蓝的灰，和白色的 layer-1 拼在一起就是一条脏色带。
 * 2. **输入框不画边框**：边框 + 外发光会把它画成表单控件。焦点只用放大镜提色 +
 *    一条 1px 品牌色细线表达。这里必须显式写 border: 0 / appearance: none：
 *    文件面板的搜索框用的是同一批类名，漏一条就会被它的盒子样式染上。
 * 3. **空查询不撑大窗口**：没有结果时窗只有"搜索行 + 页签 + 一句提示 + 底栏"，
 *    不留一块空色板。
 * 4. **层级靠留白与细线**，不靠阴影堆叠：段间一条 1px border-l1，行高 32。
 *
 * 颜色全部走平台令牌，浅色 / 深色各自成立；类名保持 dsh-files-search-*。
 */
.dsh-files-search-backdrop {
  position: fixed; inset: 0; z-index: 1200;
  display: flex; justify-content: center; align-items: flex-start;
  padding: 11vh 16px 16px;
  background: var(--dsw-alias-bg-mask-drop);
  backdrop-filter: blur(4px);
  animation: dsh-files-fade-in 140ms ease-out;
}
@media (prefers-reduced-motion: reduce) {
  .dsh-files-search-backdrop { animation: none; }
}
.dsh-files-search-overlay {
  display: flex; flex-direction: column;
  width: min(720px, 92vw);
  max-height: min(560px, 72vh);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
  box-shadow:
    0 24px 48px -24px color-mix(in srgb, var(--dsw-static-neutral-bluish-1000) 38%, transparent),
    0 2px 8px -2px color-mix(in srgb, var(--dsw-static-neutral-bluish-1000) 14%, transparent);
  overflow: hidden;
  font-family: var(--dsw-font-family);
  font-size: 13px;
  color: var(--dsw-alias-label-primary);
  animation: dsh-files-search-rise 150ms cubic-bezier(0.2, 0.8, 0.2, 1);
}
@keyframes dsh-files-search-rise {
  from { opacity: 0; transform: translateY(-6px) scale(0.997); }
  to { opacity: 1; transform: none; }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-files-search-overlay { animation: none; }
}

/* ① 搜索行：放大镜 + 无边框输入。显式清零，避免继承文件面板搜索框的盒子样式。 */
.dsh-files-search-overlay .dsh-files-search-field {
  flex: none;
  display: flex; align-items: center; gap: 10px;
  height: auto; padding: 13px 16px;
  border: 0; border-bottom: 1px solid var(--dsw-alias-border-l1);
  border-radius: 0; background: transparent;
  box-shadow: inset 0 -1px 0 0 transparent;
  transition: box-shadow 140ms ease;
}
.dsh-files-search-overlay .dsh-files-search-field:focus-within {
  box-shadow: inset 0 -1px 0 0 var(--dsw-alias-brand-primary);
}
.dsh-files-search-overlay .dsh-files-search-glyph {
  flex: none; display: inline-flex; align-items: center;
  color: var(--dsw-alias-label-tertiary);
  transition: color 140ms ease;
}
.dsh-files-search-overlay .dsh-files-search-field:focus-within .dsh-files-search-glyph {
  color: var(--dsw-alias-brand-primary);
}
.dsh-files-search-overlay .dsh-files-search-input {
  flex: 1 1 auto; min-width: 0;
  height: 22px; padding: 0;
  border: 0; border-radius: 0; background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 15px; line-height: 22px;
  outline: none; appearance: none; box-shadow: none;
}
.dsh-files-search-overlay .dsh-files-search-input:focus,
.dsh-files-search-overlay .dsh-files-search-input:focus-visible {
  outline: none; box-shadow: none;
}
.dsh-files-search-overlay .dsh-files-search-input::placeholder {
  color: var(--dsw-alias-label-tertiary);
}

/* ② 页签：安静的胶囊，选中态靠浅灰填充 + 主色文字（白底上下划线太吵）。 */
.dsh-files-search-overlay .dsh-files-search-tabs {
  flex: none;
  display: flex; align-items: center; gap: 2px;
  padding: 6px 6px 2px;
}
.dsh-files-search-overlay .dsh-files-search-tab {
  display: inline-flex; align-items: center;
  height: 24px; padding: 0 10px;
  border: none; border-radius: 6px;
  background: transparent; cursor: pointer;
  color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: 12px;
  transition: color 120ms ease, background-color 120ms ease;
}
.dsh-files-search-overlay .dsh-files-search-tab:hover {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-files-search-overlay .dsh-files-search-tab:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
.dsh-files-search-overlay .dsh-files-search-tab.is-active {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-interactive-bg-hover);
  box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l1);
  font-weight: 500;
}
.dsh-files-search-overlay .dsh-files-search-tab-title { white-space: nowrap; }

/* ③ 结果列表 */
.dsh-files-search-overlay .dsh-files-search-results {
  flex: 0 1 auto; min-height: 0;
  max-height: min(420px, 58vh);
  overflow: auto;
  padding: 2px 8px 6px;
  scroll-padding: 8px;
}
.dsh-files-search-overlay .dsh-files-search-group + .dsh-files-search-group { margin-top: 2px; }
.dsh-files-search-overlay .dsh-files-search-group-title {
  padding: 8px 8px 2px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px; font-weight: 500; letter-spacing: 0.02em;
}
.dsh-files-search-overlay .dsh-files-search-result {
  position: relative;
  display: flex; align-items: center; gap: 10px;
  width: 100%; height: 30px; padding: 0 8px;
  border: none; border-radius: 6px; background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 12.5px; text-align: left;
  cursor: pointer; white-space: nowrap;
  scroll-margin: 8px;
  transition: background-color 90ms ease;
}
.dsh-files-search-overlay .dsh-files-search-result:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-files-search-overlay .dsh-files-search-result.is-active {
  /* 品牌色的 9% 叠加：浅色主题下是淡灰、深色主题下是淡白，两边都看得见。
     平台的 bg-multi-select 在深色下几乎等于面板底色（875 vs 850），键盘高亮会消失。 */
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, transparent);
}
/* 键盘高亮行左侧的品牌色细条：方向感比整行变色更清楚，也不抢图标的活。 */
.dsh-files-search-overlay .dsh-files-search-result.is-active::before {
  content: "";
  position: absolute; left: 1px; top: 6px; bottom: 6px;
  width: 2px; border-radius: 2px;
  background: var(--dsw-alias-brand-primary);
}
.dsh-files-search-overlay .dsh-files-search-result:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: -2px;
}
.dsh-files-search-overlay .dsh-files-search-type-icon {
  flex: none; display: inline-flex; align-items: center; justify-content: center;
  width: 16px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-files-search-overlay .dsh-files-search-title {
  flex: 0 1 auto; max-width: 56%;
  overflow: hidden; text-overflow: ellipsis;
  color: var(--dsw-alias-label-primary);
}
.dsh-files-search-overlay .dsh-files-search-subtitle {
  flex: 1 1 auto; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; text-align: right;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11.5px;
}
.dsh-files-search-overlay .dsh-files-search-detail {
  flex: 0 1 auto; min-width: 0; max-width: 40%;
  overflow: hidden; text-overflow: ellipsis;
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
}
/* 命中片段：加粗 + 品牌蓝。不加底色块 —— 块状高亮会把整行搅花；
   也不用 brand-primary：它在浅色主题里是近黑色，等于什么都没发生。 */
.dsh-files-search-overlay .dsh-files-search-hit {
  background: transparent;
  color: var(--dsw-alias-brand-primary-new-colorprimary-new-color, var(--dsw-alias-brand-primary));
  font-weight: 600;
}
.dsh-files-search-overlay .dsh-files-search-more {
  display: block; width: auto; text-align: left;
  margin: 1px 0 4px 34px; padding: 3px 8px;
  border: none; border-radius: 6px; background: transparent;
  color: var(--dsw-alias-brand-primary);
  font: inherit; font-size: 11.5px; cursor: pointer;
  transition: background-color 120ms ease;
}
.dsh-files-search-overlay .dsh-files-search-more:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-files-search-overlay .dsh-files-search-more:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: -2px;
}
/* 构建中占位行（票 03 的 "正在建立声明索引 · 已扫描 N 个文件"）：它不是可选项，
   也不能画成空态。次要色 + 缩进到结果标题的位置（8px 内边距 + 16px 图标 + 10px
   间距 = 34px），读起来是"还在长"的一行进度，而不是一条结果或一句没有结果。 */
.dsh-files-search-overlay .dsh-files-search-building {
  padding: 4px 8px 6px 34px;
  overflow: hidden;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11.5px;
  line-height: 18px;
  white-space: nowrap;
  text-overflow: ellipsis;
}
/* 空态：只占一条消息的高度，不把窗口撑成一块空色板。 */
.dsh-files-search-overlay .dsh-files-search-blank {
  padding: 20px 16px 24px;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
  font-size: 12.5px;
}

/* ④ 底栏：左键位、右状态 —— 状态不挤在输入框下面冒充正文。 */
.dsh-files-search-overlay .dsh-files-search-footer {
  flex: none;
  display: flex; align-items: center; gap: 12px;
  min-height: 28px; padding: 4px 14px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
}
.dsh-files-search-overlay .dsh-files-search-keys {
  display: flex; align-items: center; gap: 10px;
  min-width: 0; overflow: hidden;
}
.dsh-files-search-overlay .dsh-files-search-key {
  white-space: nowrap;
  color: var(--dsw-alias-label-secondary);
}
.dsh-files-search-overlay .dsh-files-search-statusline {
  flex: none;
  display: flex; align-items: center; gap: 6px;
  margin-left: auto;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.dsh-files-search-overlay .dsh-files-search-status-text { color: var(--dsw-alias-label-secondary); }
.dsh-files-search-overlay .dsh-files-search-note { color: var(--dsw-alias-label-tertiary); }
.dsh-files-search-overlay .dsh-files-search-note + .dsh-files-search-note::before {
  content: "·"; margin-right: 6px;
}

/* ─────────────────────────── 本地历史弹窗 ─────────────────────────── */
.dsh-files-dialog.dsh-files-history-dialog {
  width: min(960px, 100%);
  height: min(720px, calc(100vh - 48px));
  max-height: calc(100vh - 48px);
  padding: 0;
  overflow: hidden;
  outline: none;
}
.dsh-files-history-head {
  flex: none;
  display: flex; align-items: center; gap: 10px;
  padding: 14px 20px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
}
.dsh-files-history-mark {
  flex: none; width: 34px; height: 34px;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
}
.dsh-files-history-heading {
  flex: 1 1 auto; min-width: 0;
  display: flex; flex-direction: column; gap: 2px;
}
.dsh-files-history-heading h3 {
  margin: 0;
  font-size: 15px; font-weight: 600; line-height: 20px;
  color: var(--dsw-alias-label-primary);
}
.dsh-files-history-file {
  min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11.5px; line-height: 16px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
}
.dsh-files-history-close { margin-left: auto; }
.dsh-files-history-close:disabled { opacity: 0.4; cursor: default; }
.dsh-files-history-state {
  flex: 1 1 auto;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 8px; padding: 24px;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
}
.dsh-files-history-state p { margin: 0; }
.dsh-files-history-body {
  flex: 1 1 auto; min-height: 0;
  display: flex;
}
.dsh-files-history-list {
  flex: 0 0 252px; min-width: 0;
  overflow: auto;
  display: flex; flex-direction: column; gap: 2px;
  padding: 8px;
  border-right: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
}
.dsh-files-history-entry {
  display: flex; flex-direction: column; align-items: flex-start; gap: 2px;
  width: 100%; padding: 8px 10px;
  border: 1px solid transparent; border-radius: var(--dsw-radius-md);
  background: transparent; color: var(--dsw-alias-label-primary);
  font: inherit; text-align: left; cursor: pointer;
}
.dsh-files-history-entry:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-files-history-entry.is-selected {
  background: var(--dsw-alias-interactive-bg-active);
  border-color: var(--dsw-alias-border-l3);
}
.dsh-files-history-entry:disabled { opacity: 0.6; cursor: default; }
.dsh-files-history-entry:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: -2px;
}
.dsh-files-history-entry-time {
  font-size: 12.5px; font-weight: 500; line-height: 18px;
  font-variant-numeric: tabular-nums;
}
.dsh-files-history-entry-summary {
  color: var(--dsw-alias-label-secondary);
  font-size: 11px; line-height: 16px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
}
.dsh-files-history-entry-reason { color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; }
.dsh-files-history-detail {
  flex: 1 1 auto; min-width: 0; min-height: 0;
  display: flex; flex-direction: column; gap: 10px;
  padding: 16px 20px 18px;
}
.dsh-files-history-detail-head {
  flex: none;
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 10px;
}
.dsh-files-history-detail-meta {
  min-width: 0;
  display: flex; flex-direction: column; gap: 2px;
}
.dsh-files-history-detail-time { font-size: 12.5px; font-weight: 600; line-height: 18px; }
.dsh-files-history-detail-actions {
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
}
.dsh-files-history-tabs {
  display: inline-flex; align-items: center; gap: 2px;
  padding: 2px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
}
.dsh-files-history-tab {
  padding: 4px 9px;
  border: none; border-radius: var(--dsw-radius-sm);
  background: transparent; color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: 11.5px; cursor: pointer;
}
.dsh-files-history-tab:hover { color: var(--dsw-alias-label-primary); }
.dsh-files-history-tab.is-active {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
}
.dsh-files-history-tab:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
}
.dsh-files-history-restore { height: 26px; }
.dsh-files-history-status {
  flex: none;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-md);
  font-size: 12px; line-height: 18px;
}
.dsh-files-history-status.is-success {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent);
  color: var(--dsw-alias-label-primary);
}
.dsh-files-history-status.is-error {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.dsh-files-history-confirm {
  flex: none;
  display: flex; flex-direction: column; gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
}
.dsh-files-history-confirm-title { margin: 0; font-size: 12.5px; font-weight: 600; line-height: 18px; }
.dsh-files-history-confirm-body {
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px; line-height: 18px;
}
.dsh-files-history-confirm-actions {
  display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px;
}
.dsh-files-history-detail-state {
  flex: 1 1 auto;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 8px; padding: 24px;
  text-align: center; color: var(--dsw-alias-label-secondary);
}
.dsh-files-history-detail-state p { margin: 0; }
.dsh-files-history-diff-wrap,
.dsh-files-history-content {
  flex: 1 1 auto; min-height: 0;
  display: flex; flex-direction: column; gap: 6px;
}
.dsh-files-history-diff-summary { flex: none; color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 16px; }
.dsh-files-history-diff,
.dsh-files-history-preview {
  flex: 1 1 auto; min-height: 0; margin: 0;
  overflow: auto;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  font-size: 11.5px; line-height: 18px;
}
.dsh-files-history-diff:focus-visible,
.dsh-files-history-preview:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: -2px;
}
.dsh-files-history-preview {
  padding: 10px 12px;
  color: var(--dsw-alias-label-primary);
  white-space: pre;
  tab-size: 4;
}
.dsh-files-history-diff-row {
  display: flex; align-items: flex-start;
  min-width: max-content;
  padding: 0 8px 0 6px;
  color: var(--dsw-alias-label-primary);
}
.dsh-files-history-diff-row.is-added {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent);
}
.dsh-files-history-diff-row.is-removed {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
}
.dsh-files-history-diff-row.is-gap {
  justify-content: center;
  padding: 2px 10px;
  color: var(--dsw-alias-label-tertiary);
  font-style: italic;
}
.dsh-files-history-diff-no {
  flex: none; width: 34px; padding-right: 6px;
  text-align: right;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
  user-select: none;
}
.dsh-files-history-diff-sign {
  flex: none; width: 14px;
  text-align: center;
  user-select: none;
}
.dsh-files-history-diff-row.is-added .dsh-files-history-diff-sign { color: var(--dsw-alias-state-success-primary); }
.dsh-files-history-diff-row.is-removed .dsh-files-history-diff-sign { color: var(--dsw-alias-state-error-primary); }
.dsh-files-history-diff-text { white-space: pre; }
.dsh-files-history-diff-note { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.dsh-files-history-diff-empty {
  flex: 1 1 auto;
  display: flex; align-items: center; justify-content: center;
  padding: 16px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
}
@media (max-width: 640px) {
  .dsh-files-dialog.dsh-files-history-dialog {
    height: calc(100vh - 32px);
    max-height: calc(100vh - 32px);
  }
  .dsh-files-history-body { flex-direction: column; }
  .dsh-files-history-list {
    flex: 0 0 auto; max-height: 32%;
    border-right: none;
    border-bottom: 1px solid var(--dsw-alias-border-l2);
  }
  .dsh-files-history-detail { padding: 12px 14px 14px; }
}
`

/* ─────────────── Agent 协作：会话标题栏的 Follow 开关 ─────────────── */
const FOLLOW_CSS = `
.dsh-files-follow-toggle {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  height: 28px; padding: 0 8px;
  border: 1px solid transparent; border-radius: 6px;
  background: transparent; color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: 12px; line-height: 1;
  white-space: nowrap; cursor: pointer;
}
.dsh-files-follow-toggle:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-files-follow-toggle:disabled { opacity: 0.4; cursor: default; }
.dsh-files-follow-toggle.is-active {
  background: var(--dsw-alias-interactive-bg-active);
  border-color: var(--dsw-alias-border-l3);
  color: var(--dsw-alias-brand-primary);
}
.dsh-files-follow-toggle-label { font-size: 12px; }
`

export const ALL_CSS = `${CSS}\n${PANEL_CSS}\n${GROUP_CSS}\n${VIEW_CSS}\n${DEBUG_CSS}\n${HOVER_CSS}\n${NAV_CSS}\n${FOLLOW_CSS}`

/**
 * 注入样式（幂等）。
 *
 * @returns 卸载函数（移除样式元素）。
 */
export function installStyles(): () => void {
  if (typeof document === 'undefined') return () => undefined
  const existing = document.getElementById(STYLE_ID)
  if (existing !== null) return () => undefined
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = ALL_CSS
  document.head.append(style)
  return () => {
    style.remove()
  }
}
