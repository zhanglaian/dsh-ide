/**
 * 项目配置弹窗的样式（`dsh-project-config-` 前缀）。
 *
 * 设计取向：项目作用域的 IDE 配置。左侧是领域导航，右侧是平面设置行——
 * 一行的主内容是「现在用什么、来自哪一层」，编辑只在该行需要输入时出现。
 * 所有颜色、圆角、字体都走平台 `--dsw-*` 令牌，浅色/深色由主题负责。
 *
 * ⚠️ 平台 Modal 的卡片（`.dialog`）写死小宽度与内边距；这里用 headless 自绘，
 * 选择器带 `[role="dialog"]` 提权，宽度与高度上限写在卡片自己身上。
 */
const STYLE_ID = 'dsh-devtools-workbench-project-config'

const CSS = `
/* ── 平台 Modal 卡片：项目作用域的设置面板 ───────────────────────── */
.dsh-project-config-modal[role="dialog"] {
  width: min(920px, calc(100vw - 48px));
  height: min(740px, calc(100vh - 48px));
  max-height: 100%;
  padding: 0;
  gap: 0;
  overflow: hidden;
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
}
.dsh-project-config {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  font-family: var(--dsw-font-family);
  font-size: 13px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

/* ── 头部：作用域 + 工作区 + 全局入口 ─────────────────────────────── */
.dsh-project-config-head {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  column-gap: 24px;
  row-gap: 6px;
  align-items: start;
  flex: none;
  padding: 20px 18px 16px 24px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.dsh-project-config-heading {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 10px;
  min-width: 0;
}
.dsh-project-config-title {
  margin: 0;
  font-size: 18px;
  line-height: 26px;
  font-weight: 650;
  letter-spacing: -0.015em;
  color: var(--dsw-alias-label-primary);
}
.dsh-project-config-scope {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-tertiary);
  color: var(--dsw-alias-state-business-primary);
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
}
.dsh-project-config-head-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px 8px;
  min-width: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-project-config-sub {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--dsw-font-markdown-code-font-family, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
}
.dsh-project-config-scope-hint {
  white-space: normal;
}
.dsh-project-config-scope-hint::before {
  content: "·";
  margin-right: 8px;
  color: var(--dsw-alias-label-dimmed);
}
.dsh-project-config-head-actions {
  grid-column: 2;
  grid-row: 1 / span 2;
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.dsh-project-config-global-link {
  display: inline-flex;
  align-items: center;
  height: 30px;
  padding: 0 9px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.dsh-project-config-global-link:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-project-config-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.dsh-project-config-close:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}

/* ── 未保存改动的关闭确认 ──────────────────────────────────────── */
.dsh-project-config-confirm {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: none;
  padding: 10px 24px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-state-warn-tertiary);
  color: var(--dsw-alias-label-primary);
}
.dsh-project-config-confirm-text {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 12.5px;
}
.dsh-project-config-confirm-actions {
  display: flex;
  gap: 6px;
  flex: none;
}

/* ── 主体：左领域导航 + 右平面表单 ─────────────────────────────── */
.dsh-project-config-body {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
}
.dsh-project-config-nav {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 0 0 184px;
  padding: 20px 12px 20px 16px;
  border-right: 1px solid var(--dsw-alias-border-l1);
  overflow: auto;
}
.dsh-project-config-nav-item {
  display: flex;
  align-items: center;
  width: 100%;
  height: 36px;
  padding: 0 12px;
  border: 0;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  text-align: left;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.dsh-project-config-nav-item:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-project-config-nav-item.is-active {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
.dsh-project-config-form {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 24px;
  min-width: 0;
  min-height: 0;
  padding: 24px 28px 32px;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}

/* ── 运行环境：参照 IDE 配置的域标题 + 每域一张细边分组卡片 ─────── */
.dsh-project-config-pane-head {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.dsh-project-config-pane-title {
  margin: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 20px;
  font-weight: 650;
  line-height: 28px;
  letter-spacing: -0.02em;
}
.dsh-project-config-pane-desc {
  margin: 0;
  max-width: 68ch;
  color: var(--dsw-alias-label-secondary);
  font-size: 12.5px;
  line-height: 19px;
}
.dsh-project-config-toolchains {
  display: flex;
  flex-direction: column;
  gap: 26px;
  min-width: 0;
}
.dsh-project-config-tool-section {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.dsh-project-config-section-head {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin-bottom: 12px;
  padding: 0 2px;
  min-width: 0;
}
.dsh-project-config-section-title {
  margin: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 15px;
  font-weight: 600;
  line-height: 22px;
  letter-spacing: -0.01em;
}
.dsh-project-config-section-desc {
  margin: 0;
  max-width: 68ch;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
}
.dsh-project-config-tool-list {
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow: hidden;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
}
.dsh-project-config-tool-row {
  display: grid;
  grid-template-columns: 146px minmax(0, 1fr);
  column-gap: 24px;
  align-items: start;
  padding: 17px 18px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  min-width: 0;
}
.dsh-project-config-tool-row:first-child {
  border-top: 0;
}
/* 编辑时名称与控件纵向排开，输入独占整张卡片的宽度：长路径不再和清除按钮挤一行。 */
.dsh-project-config-tool-row.is-editing {
  grid-template-columns: minmax(0, 1fr);
  row-gap: 9px;
}
.dsh-project-config-tool-row.is-editing .dsh-project-config-tool-name {
  flex-direction: row;
  align-items: baseline;
  gap: 8px;
  padding-top: 0;
}
.dsh-project-config-tool-name {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  padding-top: 1px;
}
.dsh-project-config-tool-title {
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  font-weight: 600;
  line-height: 20px;
}
.dsh-project-config-tool-role {
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 17px;
}
.dsh-project-config-tool-content {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.dsh-project-config-tool-summary {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  min-width: 0;
}
.dsh-project-config-tool-value {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 8px;
  min-width: 0;
  min-height: 24px;
}
.dsh-project-config-source {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  height: 22px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
}
.dsh-project-config-source.is-project {
  background: var(--dsw-alias-state-business-tertiary);
  color: var(--dsw-alias-state-business-primary);
}
.dsh-project-config-source.is-inherited {
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
}
.dsh-project-config-source.is-workspace {
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-border-l1);
}
.dsh-project-config-source.is-missing {
  background: var(--dsw-alias-state-warn-tertiary);
  color: var(--dsw-alias-state-warn-label);
}
.dsh-project-config-source.is-invalid {
  background: var(--dsw-alias-interactive-bg-hover-danger);
  color: var(--dsw-alias-state-error-primary);
}
.dsh-project-config-tool-primary {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-primary);
  font-size: 13.5px;
  font-weight: 600;
  line-height: 22px;
}
.dsh-project-config-tool-primary.is-mono {
  font-family: var(--dsw-font-markdown-code-font-family, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12.5px;
  font-weight: 500;
}
.dsh-project-config-pending {
  color: var(--dsw-alias-state-warn-label);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 20px;
}
.dsh-project-config-tool-path {
  display: block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--dsw-font-markdown-code-font-family, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  line-height: 18px;
}
.dsh-project-config-tool-note {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
}
.dsh-project-config-tool-note > svg {
  flex: none;
  margin-top: 2px;
}
.dsh-project-config-tool-note.is-warning {
  color: var(--dsw-alias-state-warn-label);
}
.dsh-project-config-tool-note.is-error {
  color: var(--dsw-alias-state-error-primary);
}
.dsh-project-config-tool-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 14px;
  min-height: 26px;
}
.dsh-project-config-tool-editor {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
  width: 100%;
  min-width: 0;
}
.dsh-project-config-path-field {
  position: relative;
  display: flex;
  align-items: center;
  flex: none;
  width: 100%;
  min-width: 0;
}
.dsh-project-config-editor-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}
.dsh-project-config-editor-actions .dsh-project-config-text-btn {
  margin-left: 0;
  padding: 0 8px;
}
.dsh-project-config-path-input {
  height: 36px;
  padding: 0 40px 0 11px;
  border-radius: var(--dsw-radius-md);
  font-family: var(--dsw-font-markdown-code-font-family, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12.5px;
  line-height: 20px;
  transition: border-color 120ms ease, background-color 120ms ease;
}
.dsh-project-config-path-input[aria-invalid="true"] {
  border-color: var(--dsw-alias-state-error-primary);
}
.dsh-project-config-icon-btn {
  position: absolute;
  right: 3px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.dsh-project-config-icon-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-project-config-icon-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

/* ── 文字动作：行内操作不抢主按钮 ──────────────────────────────── */
.dsh-project-config-text-btn {
  display: inline-flex;
  align-items: center;
  flex: none;
  height: 26px;
  padding: 0 6px;
  margin-left: -6px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.dsh-project-config-text-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-project-config-text-btn.is-action {
  color: var(--dsw-alias-state-business-primary);
  font-weight: 600;
}
.dsh-project-config-text-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

/* ── 环境变量 / 运行默认 / 语言服务共用表单基础 ───────────────── */
.dsh-project-config-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dsh-project-config-field-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
}
.dsh-project-config-label {
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
}
.dsh-project-config-input,
.dsh-project-config-area,
.dsh-project-config-select {
  box-sizing: border-box;
  width: 100%;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  transition: border-color 120ms ease, background-color 120ms ease;
}
.dsh-project-config-input,
.dsh-project-config-select {
  height: 34px;
  padding: 0 10px;
}
.dsh-project-config-input:hover:not(:disabled),
.dsh-project-config-area:hover:not(:disabled),
.dsh-project-config-select:hover:not(:disabled) {
  border-color: var(--dsw-alias-border-l3);
}
.dsh-project-config-input:disabled,
.dsh-project-config-select:disabled {
  opacity: 0.55;
}
.dsh-project-config-area {
  min-height: 84px;
  padding: 8px 10px;
  font-family: var(--dsw-font-markdown-code-font-family, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  line-height: 1.55;
  resize: vertical;
}
.dsh-project-config-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}
.dsh-project-config-row > .dsh-project-config-input {
  flex: 1 1 260px;
  width: auto;
  min-width: 0;
}
.dsh-project-config-row > .dsh-project-config-select {
  flex: 0 0 auto;
  width: auto;
  min-width: 130px;
}
.dsh-project-config-hint {
  margin: 0;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 1.55;
}
.dsh-project-config-hint.is-error {
  color: var(--dsw-alias-state-error-primary);
}

/* ── 环境变量 ──────────────────────────────────────────────────── */
.dsh-project-config-env {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dsh-project-config-env-row {
  display: grid;
  grid-template-columns: minmax(120px, 1fr) auto minmax(170px, 1.6fr) auto;
  align-items: center;
  gap: 8px;
}
.dsh-project-config-env-equals {
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--dsw-font-markdown-code-font-family, ui-monospace, SFMono-Regular, Menlo, monospace);
}
.dsh-project-config-env-row > .dsh-project-config-hint {
  grid-column: 1 / -1;
}
.dsh-project-config-env-key,
.dsh-project-config-env-value {
  font-family: var(--dsw-font-markdown-code-font-family, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12.5px;
}

/* ── 空态 / 通用问题区 ─────────────────────────────────────────── */
.dsh-project-config-empty {
  margin: 0;
  padding: 24px 16px;
  border: 1px dashed var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  line-height: 1.6;
  text-align: center;
}
.dsh-project-config-issues {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 12px 14px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2);
}
.dsh-project-config-issues-title {
  color: var(--dsw-alias-state-error-primary);
  font-size: 12.5px;
  font-weight: 600;
  line-height: 20px;
}
.dsh-project-config-issues-line {
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

/* ── 语言服务：与工具链相同的平面分组，去掉层层嵌套卡片 ───────── */
.dsh-project-config-langs {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.dsh-project-config-lang {
  padding: 18px 0;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  min-width: 0;
}
.dsh-project-config-lang:first-child {
  padding-top: 0;
}
.dsh-project-config-lang-title {
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  font-weight: 600;
  line-height: 20px;
}
.dsh-project-config-lang-meta {
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin-top: 3px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 18px;
}
.dsh-project-config-ls {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 14px;
  padding-top: 14px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.dsh-project-config-ls-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
  color: var(--dsw-alias-label-primary);
  font-size: 12.5px;
  font-weight: 600;
}
.dsh-project-config-ls-service-id {
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--dsw-font-markdown-code-font-family, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  font-weight: 400;
}
.dsh-project-config-ls-fact {
  display: grid;
  grid-template-columns: 128px minmax(0, 1fr);
  align-items: baseline;
  gap: 12px;
  font-size: 12px;
  line-height: 19px;
}
.dsh-project-config-ls-fact .dsh-project-config-label {
  font-size: 12px;
  font-weight: 400;
}
.dsh-project-config-ls-fact-value {
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.dsh-project-config-ls-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dsh-project-config-badge {
  display: inline-flex;
  align-items: center;
  height: 21px;
  padding: 0 7px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
}

/* ── 底栏：状态左、动作右，只有一个实心主按钮 ─────────────────── */
.dsh-project-config-foot {
  display: flex;
  align-items: center;
  gap: 16px;
  flex: none;
  padding: 14px 20px 14px 24px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
}
.dsh-project-config-status {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 20px;
}
.dsh-project-config-status.is-error {
  color: var(--dsw-alias-state-error-primary);
}
.dsh-project-config-foot-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  margin-left: auto;
}
.dsh-project-config-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 34px;
  padding: 0 14px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, opacity 120ms ease;
}
.dsh-project-config-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  border-color: var(--dsw-alias-border-l3);
}
.dsh-project-config-btn:disabled {
  opacity: 0.42;
  cursor: default;
}
.dsh-project-config-btn.is-quiet {
  border-color: transparent;
  color: var(--dsw-alias-label-secondary);
}
.dsh-project-config-btn.is-primary {
  border-color: var(--dsw-alias-brand-primary);
  background: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary-inverted);
  font-weight: 600;
}
.dsh-project-config-btn.is-primary:hover:not(:disabled) {
  background: var(--dsw-alias-brand-primary-invert, var(--dsw-alias-brand-primary));
  border-color: var(--dsw-alias-brand-primary);
}
.dsh-project-config-btn.is-danger {
  border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary);
}
.dsh-project-config-btn.is-danger:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-danger);
}
.dsh-project-config-confirm .dsh-project-config-btn {
  height: 30px;
  padding: 0 11px;
}

/* ── 焦点环：键盘可见，不靠颜色单独传达状态 ─────────────────── */
.dsh-project-config-nav-item:focus-visible,
.dsh-project-config-input:focus-visible,
.dsh-project-config-area:focus-visible,
.dsh-project-config-select:focus-visible,
.dsh-project-config-btn:focus-visible,
.dsh-project-config-text-btn:focus-visible,
.dsh-project-config-global-link:focus-visible,
.dsh-project-config-close:focus-visible,
.dsh-project-config-icon-btn:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
}

@media (max-width: 960px) {
  .dsh-project-config-tool-row {
    grid-template-columns: minmax(0, 1fr);
    row-gap: 9px;
    padding: 16px 18px;
  }
  .dsh-project-config-tool-name {
    flex-direction: row;
    align-items: baseline;
    gap: 8px;
    padding-top: 0;
  }
}

@media (max-width: 680px) {
  .dsh-project-config-modal[role="dialog"] {
    width: calc(100vw - 24px);
    height: min(780px, calc(100vh - 24px));
  }
  .dsh-project-config-head {
    padding: 16px 14px 14px 18px;
    column-gap: 12px;
  }
  .dsh-project-config-head-meta {
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
  }
  .dsh-project-config-scope-hint::before {
    content: none;
  }
  .dsh-project-config-body {
    flex-direction: column;
  }
  .dsh-project-config-nav {
    flex: none;
    flex-direction: row;
    gap: 4px;
    padding: 10px 14px;
    border-right: 0;
    border-bottom: 1px solid var(--dsw-alias-border-l1);
    overflow-x: auto;
  }
  .dsh-project-config-nav-item {
    width: auto;
    flex: none;
    padding: 0 11px;
  }
  .dsh-project-config-form {
    padding: 20px 18px 28px;
  }
  .dsh-project-config-tool-row {
    grid-template-columns: minmax(0, 1fr);
    gap: 9px;
    padding: 16px 18px;
  }
  .dsh-project-config-foot {
    padding: 12px 14px 12px 18px;
  }
  .dsh-project-config-ls-fact {
    grid-template-columns: minmax(0, 1fr);
    gap: 1px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .dsh-project-config button,
  .dsh-project-config input,
  .dsh-project-config textarea,
  .dsh-project-config select {
    transition: none;
  }
}
`

/**
 * 注入一次样式（幂等；SSR 里没有 document 时静默跳过）。
 */
export function installProjectConfigStyles(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(STYLE_ID) !== null) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = CSS
  document.head.append(style)
}
