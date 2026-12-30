/**
 * 「运行配置」窗的样式（`dsh-runs-cfg-` 前缀）。
 *
 * 设计取向：列表保持紧凑稳定；修改配置在独立的居中弹窗内完成，基础字段常显、
 * 其余折叠。遮罩 / 焦点 / 回焦由平台 Modal 提供；所有颜色来自平台主题令牌。
 */

/** 样式 id（幂等用）。 */
const STYLE_ID = 'dsh-devtools-runs-run-configs'

const CSS = `
/* ── 容器 ─────────────────────────────────────────────────────────── */
.dsh-runs-cfg {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  font-size: 12.5px;
  color: var(--dsw-alias-label-primary);
}

.dsh-runs-cfg-head {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 10px 10px 6px 12px;
}

.dsh-runs-cfg-title {
  font-weight: 600;
  font-size: 13px;
  letter-spacing: -0.01em;
  margin-right: auto;
}

.dsh-runs-cfg-tool {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease, transform 80ms ease;
}
.dsh-runs-cfg-tool:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-runs-cfg-tool:active:not(:disabled) { transform: translateY(1px); }
.dsh-runs-cfg-tool:disabled { cursor: default; opacity: 0.45; }
.dsh-runs-cfg-tool:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}

/* ── 提示行（成功 / 失败） ─────────────────────────────────────────── */
.dsh-runs-cfg-note {
  margin: 0 10px 8px;
  padding: 7px 9px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.dsh-runs-cfg-note.is-error { color: var(--dsw-alias-state-error-primary); }

/* ── 列表 ─────────────────────────────────────────────────────────── */
.dsh-runs-cfg-list {
  list-style: none;
  margin: 0;
  padding: 0 6px 12px;
  overflow-y: auto;
  min-height: 0;
  flex: 1 1 auto;
}

.dsh-runs-cfg-item {
  position: relative;
  padding: 7px 8px;
  border-radius: var(--dsw-radius-md);
  transition: background 120ms ease;
}
.dsh-runs-cfg-item:hover,
.dsh-runs-cfg-item:focus-within,
.dsh-runs-cfg-item.is-selected {
  background: var(--dsw-alias-bg-layer-2);
}

/* 主行：运行按钮 · 名字 · 悬停才出现的动作（不挤压名字宽度） */
.dsh-runs-cfg-main {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  cursor: pointer;
}

.dsh-runs-cfg-glyph {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease, transform 80ms ease;
}
.dsh-runs-cfg-glyph:hover:not(:disabled) {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-brand-text);
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-runs-cfg-glyph:active:not(:disabled) { transform: translateY(1px); }
.dsh-runs-cfg-glyph:disabled { cursor: default; opacity: 0.45; }
.dsh-runs-cfg-glyph:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
.dsh-runs-cfg-glyph.is-live {
  border-color: var(--dsw-alias-state-success-primary);
  color: var(--dsw-alias-state-success-primary);
}
.dsh-runs-cfg-glyph.is-failed {
  border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary);
}

.dsh-runs-cfg-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 550;
  line-height: 22px;
}

.dsh-runs-cfg-actions {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  display: flex;
  align-items: center;
  gap: 2px;
  padding-left: 20px;
  opacity: 0;
  pointer-events: none;
  background: linear-gradient(90deg, transparent, var(--dsw-alias-bg-layer-2) 22%);
  transition: opacity 120ms ease;
}
.dsh-runs-cfg-item:hover .dsh-runs-cfg-actions,
.dsh-runs-cfg-item:focus-within .dsh-runs-cfg-actions {
  opacity: 1;
  pointer-events: auto;
}
@media (hover: none) {
  .dsh-runs-cfg-actions { opacity: 1; pointer-events: auto; }
  .dsh-runs-cfg-main { padding-right: 66px; }
}

.dsh-runs-cfg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-width: 24px;
  height: 24px;
  padding: 0 5px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  font-family: inherit;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease, transform 80ms ease;
}
.dsh-runs-cfg-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-runs-cfg-btn:active:not(:disabled) { transform: translateY(1px); }
.dsh-runs-cfg-btn.is-danger:hover:not(:disabled) {
  color: var(--dsw-alias-state-error-primary);
}
.dsh-runs-cfg-btn:disabled { cursor: default; opacity: 0.45; }
.dsh-runs-cfg-btn:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}

/* 第二行：类型标签 + 命令（等宽、可截断、悬停给完整 title） */
.dsh-runs-cfg-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  margin: 3px 0 0 30px;
  cursor: pointer;
}
.dsh-runs-cfg-chips {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.dsh-runs-cfg-chip {
  flex: 0 0 auto;
  padding: 0 5px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-secondary);
  font-size: 10px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
}
.dsh-runs-cfg-cmd {
  min-width: 0;
  flex: 1 1 auto;
  font-family: var(--dsw-font-markdown-code-font-family);
  font-size: 11px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ── 实例 ─────────────────────────────────────────────────────────── */
.dsh-runs-cfg-insts {
  margin: 5px 0 0 30px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dsh-runs-cfg-inst {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 2px 4px;
  border-radius: var(--dsw-radius-sm);
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-runs-cfg-inst.is-selected {
  background: var(--dsw-alias-interactive-bg-hover);
  box-shadow: inset 2px 0 0 var(--dsw-alias-brand-primary);
}
.dsh-runs-cfg-inst[role='button'] { cursor: pointer; }
.dsh-runs-cfg-inst[role='button']:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: -1px;
}
.dsh-runs-cfg-dot {
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-label-tertiary);
}
.dsh-runs-cfg-dot.is-running { background: var(--dsw-alias-state-success-primary); }
.dsh-runs-cfg-dot.is-starting { background: var(--dsw-alias-state-warn-primary); }
.dsh-runs-cfg-dot.is-queued { background: var(--dsw-alias-label-tertiary); }
.dsh-runs-cfg-dot.is-failed { background: var(--dsw-alias-state-error-primary); }
.dsh-runs-cfg-port {
  font-family: var(--dsw-font-markdown-code-font-family);
  font-size: 11px;
  color: var(--dsw-alias-label-primary);
}
.dsh-runs-cfg-inst-note {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary);
}

/* ── 编辑弹窗：平台 Modal 负责遮罩 / 焦点 / 回焦；内容用宽表单排版 ── */
.dsh-runs-config-modal[role="dialog"] {
  width: min(640px, 100%);
  max-width: 100%;
  max-height: min(780px, calc(100vh - 48px));
  padding: 0 0 20px;
  gap: 0;
  border-radius: var(--dsw-radius-lg, var(--dsw-radius-md));
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
}
.dsh-runs-config-modal-content {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
}
/* 平台 Modal 的 body 是 content 的最后一个子块：只让它滚动，标题与关闭按钮保持可见。 */
.dsh-runs-config-modal-content > div:last-child {
  flex: 1 1 auto;
  min-height: 0;
  margin-top: 0;
  padding: 8px 24px 20px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
/* 弹窗底栏：固定操作区 + 轻分隔线。 */
.dsh-runs-config-modal > div:last-child {
  flex: 0 0 auto;
  padding: 14px 24px 0;
  border-top: 1px solid var(--dsw-alias-border-l2);
}
.dsh-runs-cfg-editor {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}
.dsh-runs-cfg-editor-head {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.dsh-runs-cfg-editor-heading {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.dsh-runs-cfg-editor-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 17px;
  font-weight: 600;
  letter-spacing: -0.015em;
  line-height: 1.35;
}
.dsh-runs-cfg-editor-current {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-runs-cfg-editor-current > span { flex: 0 0 auto; }
.dsh-runs-cfg-editor-current > code {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-secondary);
  font-family: var(--dsw-font-markdown-code-font-family);
  font-size: 11px;
}

.dsh-runs-cfg-form {
  display: flex;
  flex-direction: column;
}
.dsh-runs-cfg-fields {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.dsh-runs-cfg-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.dsh-runs-cfg-label {
  font-size: 12px;
  font-weight: 500;
  line-height: 1.35;
  color: var(--dsw-alias-label-secondary);
}

.dsh-runs-cfg-input,
.dsh-runs-cfg-area,
.dsh-runs-cfg-select {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  font-family: inherit;
  transition: border-color 120ms ease, background 120ms ease, box-shadow 120ms ease;
}
.dsh-runs-cfg-input,
.dsh-runs-cfg-select {
  height: 34px;
  padding: 0 10px;
}
.dsh-runs-cfg-area {
  min-height: 96px;
  padding: 8px 10px;
  line-height: 1.5;
  resize: vertical;
}
.dsh-runs-cfg-input:hover:not(:disabled),
.dsh-runs-cfg-area:hover:not(:disabled),
.dsh-runs-cfg-select:hover:not(:disabled) {
  background: var(--dsw-alias-bg-layer-1);
}
.dsh-runs-cfg-input:focus-visible,
.dsh-runs-cfg-area:focus-visible,
.dsh-runs-cfg-select:focus-visible {
  outline: none;
  border-color: var(--dsw-alias-brand-primary);
  box-shadow: 0 0 0 2px var(--dsw-alias-interactive-bg-hover);
}
.dsh-runs-cfg-input::placeholder,
.dsh-runs-cfg-area::placeholder {
  color: var(--dsw-alias-label-tertiary);
  opacity: 0.78;
}
.dsh-runs-cfg-input:disabled,
.dsh-runs-cfg-area:disabled,
.dsh-runs-cfg-select:disabled {
  opacity: 0.55;
  cursor: default;
  background: var(--dsw-alias-bg-layer-1);
}
.dsh-runs-cfg-input.is-mono {
  font-family: var(--dsw-font-markdown-code-font-family);
  font-size: 12.5px;
}
.dsh-runs-cfg-input.is-number { font-variant-numeric: tabular-nums; }

.dsh-runs-cfg-select-wrap {
  position: relative;
  display: block;
  width: 100%;
}
.dsh-runs-cfg-select {
  appearance: none;
  -webkit-appearance: none;
  padding-right: 26px;
  cursor: pointer;
}
.dsh-runs-cfg-select-caret {
  position: absolute;
  top: 50%;
  right: 11px;
  width: 5px;
  height: 5px;
  border-right: 1.5px solid var(--dsw-alias-label-secondary);
  border-bottom: 1.5px solid var(--dsw-alias-label-secondary);
  transform: translateY(-70%) rotate(45deg);
  pointer-events: none;
}

.dsh-runs-cfg-hint {
  font-size: 10.5px;
  line-height: 1.45;
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}
.dsh-runs-cfg-hint.is-warning { color: var(--dsw-alias-state-warn-label, var(--dsw-alias-label-secondary)); }

/* 更多选项：轻量折叠入口，展开时才出现分隔线 */
.dsh-runs-cfg-more {
  display: flex;
  align-items: center;
  gap: 5px;
  align-self: flex-start;
  height: 30px;
  margin-top: 12px;
  padding: 0 4px 0 0;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: color 120ms ease;
}
.dsh-runs-cfg-more:hover { color: var(--dsw-alias-label-primary); }
.dsh-runs-cfg-more-caret {
  width: 5px;
  height: 5px;
  margin: 0 3px 0 1px;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: rotate(-45deg);
  transition: transform 120ms ease;
}
.dsh-runs-cfg-more-caret.is-open { transform: translateY(-1px) rotate(45deg); }
.dsh-runs-cfg-more:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
.dsh-runs-cfg-advanced {
  margin-top: 4px;
  padding-top: 14px;
  border-top: 1px solid var(--dsw-alias-border-l2);
}

/* 端口：模式 + 预计端口同一行 */
.dsh-runs-cfg-port-row {
  display: grid;
  grid-template-columns: minmax(0, 0.95fr) minmax(0, 1fr);
  gap: 6px;
  align-items: center;
}
.dsh-runs-cfg-input-port { font-variant-numeric: tabular-nums; }

/* 环境变量：可增删的键值行 */
.dsh-runs-cfg-env {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dsh-runs-cfg-env-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 30px;
  gap: 8px;
  align-items: center;
}
.dsh-runs-cfg-env-row .dsh-runs-cfg-input { height: 32px; padding: 0 9px; font-size: 12px; }
.dsh-runs-cfg-env-key {
  font-family: var(--dsw-font-markdown-code-font-family);
}
.dsh-runs-cfg-env-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 32px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.dsh-runs-cfg-env-remove:hover {
  background: var(--dsw-alias-interactive-bg-hover-danger);
  color: var(--dsw-alias-state-error-primary);
}
.dsh-runs-cfg-env-remove:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
.dsh-runs-cfg-env-remove-glyph {
  display: block;
  font-size: 16px;
  line-height: 1;
  transform: translateY(-1px);
}
.dsh-runs-cfg-env-add {
  display: inline-flex;
  align-items: center;
  align-self: flex-start;
  gap: 4px;
  height: 28px;
  margin-left: -4px;
  padding: 0 6px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.dsh-runs-cfg-env-add:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-runs-cfg-env-add:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
.dsh-runs-cfg-env-add > span {
  font-size: 14px;
  line-height: 1;
}

/* 通用开关（供声明 toggle 控件的语言插件复用） */
.dsh-runs-cfg-toggle {
  display: inline-flex;
  align-items: center;
  align-self: flex-start;
  gap: 8px;
  height: 28px;
  padding: 0 9px 0 4px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.dsh-runs-cfg-toggle:hover { color: var(--dsw-alias-label-primary); }
.dsh-runs-cfg-toggle:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
.dsh-runs-cfg-toggle-knob {
  position: relative;
  width: 28px;
  height: 16px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-3);
  transition: background 140ms ease;
}
.dsh-runs-cfg-toggle-knob::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--dsw-alias-label-secondary);
  transition: transform 140ms ease, background 140ms ease;
}
.dsh-runs-cfg-toggle.is-on .dsh-runs-cfg-toggle-knob { background: var(--dsw-alias-brand-primary); }
.dsh-runs-cfg-toggle.is-on .dsh-runs-cfg-toggle-knob::after {
  transform: translateX(12px);
  background: var(--dsw-alias-label-primary-inverted);
}

.dsh-runs-cfg-form-error {
  margin: 14px 0 0;
  padding: 9px 11px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: inset 2px 0 0 var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary);
  font-size: 12px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.dsh-runs-cfg-primary,
.dsh-runs-cfg-secondary {
  height: 32px;
  padding: 0 16px;
  border-radius: var(--dsw-radius-sm);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease, transform 80ms ease;
}
.dsh-runs-cfg-primary {
  border: 1px solid var(--dsw-alias-brand-primary);
  background: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary-inverted);
}
.dsh-runs-cfg-primary:hover:not(:disabled) { background: var(--dsw-alias-brand-primary-invert); }
.dsh-runs-cfg-primary:active:not(:disabled) { transform: translateY(1px); }
.dsh-runs-cfg-primary:disabled { opacity: 0.5; cursor: default; }
.dsh-runs-cfg-secondary {
  border: 1px solid var(--dsw-alias-border-l2);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
}
.dsh-runs-cfg-secondary:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-runs-cfg-secondary:active:not(:disabled) { transform: translateY(1px); }
.dsh-runs-cfg-secondary:disabled { opacity: 0.5; cursor: default; }
.dsh-runs-cfg-primary:focus-visible,
.dsh-runs-cfg-secondary:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}

/* ── 「运行」页（开发面板） ──────────────────────────────────────── */
.dsh-runs-run-pane {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: hidden;
}
.dsh-runs-run-pane-configs {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
}

/* 运行页头部的运行条：当前配置 + 解析后的工具链 + 运行/调试 */
.dsh-runs-run-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
  height: 32px;
  padding: 0 8px 0 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
}
.dsh-runs-run-bar-config {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 45%;
}
.dsh-runs-run-bar-toolchain {
  min-width: 0;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-runs-run-bar-toolchain.is-warning {
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-label-secondary));
}
.dsh-runs-run-bar-fill { flex: 1 1 auto; }
.dsh-runs-run-bar-action {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, color 120ms ease, transform 80ms ease;
}
.dsh-runs-run-bar-action:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-runs-run-bar-action:active:not(:disabled) { transform: translateY(1px); }
.dsh-runs-run-bar-action:disabled { opacity: 0.5; cursor: default; }
.dsh-runs-run-bar-action:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}

/* ── 空态 ─────────────────────────────────────────────────────────── */
.dsh-runs-cfg-empty {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  margin: 8px 14px;
  color: var(--dsw-alias-label-tertiary);
  line-height: 1.6;
}

@media (prefers-reduced-motion: reduce) {
  .dsh-runs-cfg-tool,
  .dsh-runs-cfg-glyph,
  .dsh-runs-cfg-btn,
  .dsh-runs-cfg-actions,
  .dsh-runs-cfg-input,
  .dsh-runs-cfg-area,
  .dsh-runs-cfg-select,
  .dsh-runs-cfg-toggle,
  .dsh-runs-cfg-toggle-knob,
  .dsh-runs-cfg-toggle-knob::after,
  .dsh-runs-cfg-more-caret,
  .dsh-runs-cfg-primary,
  .dsh-runs-cfg-secondary,
  .dsh-runs-cfg-env-remove,
  .dsh-runs-cfg-env-add,
  .dsh-runs-run-bar-action {
    transition: none;
  }
}
`

/**
 * 注入一次样式（幂等）。
 */
export function installRunConfigsStyles(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(STYLE_ID) !== null) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = CSS
  document.head.append(style)
}
