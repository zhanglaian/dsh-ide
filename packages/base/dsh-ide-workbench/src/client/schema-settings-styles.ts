/**
 * Provider 设置 Schema 通用表单的样式（类名前缀 `dsh-wb-schema-`）。
 *
 * 跟 `language-service-settings-styles.ts` / `environment-settings-styles.ts` 同款：
 * 样式随视图渲染的 `<style>` 注入；颜色与字体只用平台 `--dsw-*` 令牌，浅色/深色
 * 主题由平台负责；扁平设置项（无卡片），保持与本包其他设置面板一致的节奏。
 *
 * 这是模板字面量：CSS 注释里不出现反引号，收尾定界符独占一行。
 */
export const SCHEMA_SETTINGS_CSS = `
.dsh-wb-schema-settings{--dsh-wb-schema-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;--dsh-wb-schema-bad-ink:var(--dsw-static-red-900);--dsh-wb-schema-bad-ink:oklch(from var(--dsw-alias-state-error-primary) .48 c h);--dsh-wb-schema-warn-ink:var(--dsw-static-amber-900);--dsh-wb-schema-warn-ink:oklch(from var(--dsw-alias-state-warn-primary) .50 c h);--dsh-wb-schema-accent-ink:var(--dsw-static-deepseek-600);--dsh-wb-schema-accent-ink:oklch(from var(--dsw-alias-state-business-primary) .47 c h);--dsh-wb-schema-field-bg:color-mix(in oklch,var(--dsw-alias-bg-module-platform) 38%,var(--dsw-alias-bg-base));--dsh-wb-schema-field-bg-hover:color-mix(in oklch,var(--dsw-alias-bg-module-platform) 54%,var(--dsw-alias-bg-base));--dsh-wb-schema-focus-ring:color-mix(in oklch,var(--dsw-alias-state-business-primary) 22%,transparent);box-sizing:border-box;container-type:inline-size;container-name:dsh-wb-schema;display:flex;flex-direction:column;gap:20px;width:100%;max-width:824px;min-width:0;padding:4px clamp(14px,2.6vw,24px) 8px;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family);font-size:13px;line-height:20px}
body[data-ds-dark-theme] .dsh-wb-schema-settings{--dsh-wb-schema-bad-ink:var(--dsw-static-red-400);--dsh-wb-schema-bad-ink:oklch(from var(--dsw-alias-state-error-primary) .78 c h);--dsh-wb-schema-warn-ink:var(--dsw-static-amber-400);--dsh-wb-schema-warn-ink:oklch(from var(--dsw-alias-state-warn-primary) .82 c h);--dsh-wb-schema-accent-ink:var(--dsw-static-deepseek-300);--dsh-wb-schema-accent-ink:oklch(from var(--dsw-alias-state-business-primary) .86 c h)}

/* ── 作用域切换 + 保存态 ─────────────────────────────────────── */
.dsh-wb-schema-topbar{display:flex;align-items:center;flex-wrap:wrap;gap:8px 12px;min-width:0}
.dsh-wb-schema-layer-switch{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:8px;background:color-mix(in oklch,var(--dsw-alias-bg-module-platform) 54%,var(--dsw-alias-bg-base))}
.dsh-wb-schema-layer-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;height:28px;padding:0 12px;border:1px solid transparent;border-radius:6px;background-color:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;font-weight:500;line-height:20px;white-space:nowrap;cursor:pointer;transition:background-color .14s ease,border-color .14s ease,color .14s ease}
.dsh-wb-schema-layer-btn:hover:not(:disabled){color:var(--dsw-alias-label-primary)}
.dsh-wb-schema-layer-btn[aria-pressed="true"]{border-color:var(--dsw-alias-border-l2);background-color:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);cursor:default}
.dsh-wb-schema-layer-btn:disabled{opacity:.55;cursor:default}
.dsh-wb-schema-layer-btn:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.dsh-wb-schema-saving{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}

/* ── Provider 节：标题 → 说明 → 警告/问题汇总 → 扁平字段 ─────── */
.dsh-wb-schema-provider{display:flex;flex-direction:column;gap:12px;min-width:0;padding:0}
.dsh-wb-schema-provider + .dsh-wb-schema-provider{padding-top:18px;border-top:1px solid var(--dsw-alias-border-l1)}
.dsh-wb-schema-provider-head{display:flex;flex-direction:column;gap:2px;min-width:0}
.dsh-wb-schema-provider-title{margin:0;min-width:0;font-size:15px;font-weight:600;line-height:22px;letter-spacing:-.01em;color:var(--dsw-alias-label-primary)}
.dsh-wb-schema-provider-description{margin:0;max-width:72ch;font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsh-wb-schema-banner{display:flex;flex-direction:column;gap:4px;min-width:0;padding:8px 11px;border-radius:8px;font-size:12px;line-height:18px}
.dsh-wb-schema-banner.is-warn{background:color-mix(in oklch,var(--dsw-alias-state-warn-primary) 9%,var(--dsw-alias-bg-base));color:var(--dsh-wb-schema-warn-ink)}
.dsh-wb-schema-banner.is-error{background:color-mix(in oklch,var(--dsw-alias-state-error-primary) 9%,var(--dsw-alias-bg-base));color:var(--dsh-wb-schema-bad-ink)}
.dsh-wb-schema-banner-title{margin:0;font-weight:600}
.dsh-wb-schema-issue-list{display:flex;flex-direction:column;gap:2px;margin:0;padding-left:18px;overflow-wrap:anywhere}

/* ── 字段：标签 + 来源/默认值/必填/路径 → 控件 → 提示/错误 ────── */
.dsh-wb-schema-fields{display:flex;flex-direction:column;gap:20px;min-width:0}
.dsh-wb-schema-field{display:flex;flex-direction:column;gap:6px;min-width:0}
.dsh-wb-schema-field-head{display:flex;flex-direction:column;gap:2px;min-width:0}
.dsh-wb-schema-field-label{align-self:flex-start;min-width:0;font-size:13px;font-weight:600;line-height:20px;letter-spacing:-.003em;color:var(--dsw-alias-label-primary)}
.dsh-wb-schema-field-meta{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dsh-wb-schema-field-description{margin:0;max-width:70ch;font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsh-wb-schema-source{display:inline-flex;align-items:center;gap:5px;flex:none;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsh-wb-schema-source-dot{flex:none;width:5px;height:5px;border-radius:50%;background:var(--dsw-alias-border-l4)}
.dsh-wb-schema-source.is-project{color:var(--dsh-wb-schema-accent-ink)}
.dsh-wb-schema-source.is-project .dsh-wb-schema-source-dot{background:var(--dsw-alias-state-business-primary)}
.dsh-wb-schema-source.is-global{color:var(--dsw-alias-label-primary)}
.dsh-wb-schema-source.is-global .dsh-wb-schema-source-dot{background:var(--dsw-alias-label-secondary)}
.dsh-wb-schema-source.is-default,.dsh-wb-schema-source.is-unset{color:var(--dsw-alias-label-tertiary)}
.dsh-wb-schema-default{min-width:0;font-family:var(--dsh-wb-schema-mono);font-size:11.5px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.dsh-wb-schema-path{min-width:0;font-family:var(--dsh-wb-schema-mono);font-size:11.5px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.dsh-wb-schema-required-tag{flex:none;font-size:11.5px;line-height:18px;color:var(--dsh-wb-schema-warn-ink)}
.dsh-wb-schema-required-asterisk{margin-left:2px;color:var(--dsh-wb-schema-warn-ink)}

/* ── 控件：输入/下拉/多行/复选框 ─────────────────────────────── */
.dsh-wb-schema-controls{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}
.dsh-wb-schema-input,.dsh-wb-schema-select,.dsh-wb-schema-textarea{box-sizing:border-box;min-width:0;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background-color:var(--dsh-wb-schema-field-bg);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;transition:border-color .14s ease,background-color .14s ease,box-shadow .14s ease}
.dsh-wb-schema-input,.dsh-wb-schema-select{height:36px;padding:0 12px;line-height:34px}
.dsh-wb-schema-input{flex:0 1 420px;width:100%;max-width:420px;font-family:var(--dsh-wb-schema-mono);font-size:12.5px;letter-spacing:-.01em}
.dsh-wb-schema-input.is-number{flex:0 1 220px;max-width:220px}
.dsh-wb-schema-select{flex:0 1 320px;width:auto;max-width:100%;padding-right:30px;appearance:none;-webkit-appearance:none;background-image:linear-gradient(45deg,transparent 50%,var(--dsw-alias-label-tertiary) 50%),linear-gradient(135deg,var(--dsw-alias-label-tertiary) 50%,transparent 50%);background-position:calc(100% - 15px) 16px,calc(100% - 11px) 16px;background-repeat:no-repeat;background-size:4px 4px,4px 4px;cursor:pointer}
.dsh-wb-schema-textarea{display:block;width:100%;max-width:640px;min-height:68px;padding:8px 12px;resize:vertical;font-family:var(--dsh-wb-schema-mono);font-size:12.5px;line-height:19px}
.dsh-wb-schema-input::placeholder,.dsh-wb-schema-textarea::placeholder{color:var(--dsw-alias-label-tertiary);opacity:1}
.dsh-wb-schema-input:hover:not(:disabled),.dsh-wb-schema-select:hover:not(:disabled),.dsh-wb-schema-textarea:hover:not(:disabled){border-color:var(--dsw-alias-border-l3);background-color:var(--dsh-wb-schema-field-bg-hover)}
.dsh-wb-schema-input:disabled,.dsh-wb-schema-select:disabled,.dsh-wb-schema-textarea:disabled{opacity:.6}
.dsh-wb-schema-input:focus-visible,.dsh-wb-schema-select:focus-visible,.dsh-wb-schema-textarea:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary);background-color:var(--dsw-alias-bg-base);box-shadow:0 0 0 3px var(--dsh-wb-schema-focus-ring)}
.dsh-wb-schema-checkbox{flex:none;width:16px;height:16px;margin:0;accent-color:var(--dsw-alias-state-business-primary)}
.dsh-wb-schema-checkbox:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.dsh-wb-schema-input[aria-invalid="true"],.dsh-wb-schema-select[aria-invalid="true"],.dsh-wb-schema-textarea[aria-invalid="true"]{border-color:var(--dsh-wb-schema-bad-ink)}
.dsh-wb-schema-reset{box-sizing:border-box;flex:none;display:inline-flex;align-items:center;justify-content:center;height:30px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background-color:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;white-space:nowrap;cursor:pointer;transition:background-color .14s ease,border-color .14s ease,color .14s ease}
.dsh-wb-schema-reset:hover:not(:disabled){border-color:var(--dsw-alias-border-l3);background-color:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-wb-schema-reset:disabled{opacity:.55;cursor:default}
.dsh-wb-schema-reset:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);outline-offset:2px}

/* ── 提示 / 错误 / 空态 ──────────────────────────────────────── */
.dsh-wb-schema-hint{margin:0;max-width:68ch;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsh-wb-schema-errors{display:flex;flex-direction:column;gap:2px;min-width:0}
.dsh-wb-schema-error{margin:0;font-size:12px;line-height:18px;color:var(--dsh-wb-schema-bad-ink);overflow-wrap:anywhere}
.dsh-wb-schema-empty,.dsh-wb-schema-no-fields{margin:0;padding:10px 12px;border-radius:8px;background:color-mix(in oklch,var(--dsw-alias-bg-module-platform) 54%,var(--dsw-alias-bg-base));font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-secondary)}

/* ── 面板外壳（SchemaSettingsPanel） ─────────────────────────── */
.dsh-wb-schema-panel{display:flex;flex-direction:column;gap:12px;min-width:0}
.dsh-wb-schema-panel-title{margin:0;font-size:16px;font-weight:600;line-height:24px;letter-spacing:-.01em;color:var(--dsw-alias-label-primary)}
.dsh-wb-schema-panel-description{margin:0;max-width:72ch;font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}

/* 窄容器：控件自然占满一行。 */
@container dsh-wb-schema (max-width:560px){
.dsh-wb-schema-input,.dsh-wb-schema-input.is-number{flex-basis:100%;max-width:none}
.dsh-wb-schema-select{flex-basis:100%;max-width:none}
.dsh-wb-schema-textarea{max-width:none}
}
@media (prefers-reduced-motion:reduce){
.dsh-wb-schema-layer-btn,.dsh-wb-schema-input,.dsh-wb-schema-select,.dsh-wb-schema-textarea,.dsh-wb-schema-reset{transition:none}
}
`
