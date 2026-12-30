/**
 * 语言服务 / Provider 设置页的样式（类名前缀 `.dsh-wb-provider-settings-*`）。
 *
 * 视觉对齐 V1 语言服务页与环境与工具链页：扁平设置项、无嵌套描边卡片，
 * 服务标题 → 安装方式 → 手动路径 / 产物 → 折叠高级设置。只用平台主题令牌，
 * 浅色 / 深色主题由 `--dsw-*` 负责。
 *
 * 这是模板字符串：注释里不出现反引号。
 */
export const PROVIDER_SETTINGS_CSS = `
.dsh-wb-provider-settings{box-sizing:border-box;container-type:inline-size;container-name:dsh-wb-provider-settings;display:flex;flex-direction:column;gap:18px;width:100%;max-width:824px;min-width:0;padding:6px clamp(14px,2.4vw,24px) 8px;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family);font-size:13px;line-height:20px}
.dsh-wb-provider-settings-loading,.dsh-wb-provider-settings-hint,.dsh-wb-provider-settings-note{margin:0;font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsh-wb-provider-settings-hint{padding:8px 11px;border-radius:8px;background:color-mix(in oklch,var(--dsw-alias-bg-module-platform) 46%,var(--dsw-alias-bg-base))}
.dsh-wb-provider-settings-banner{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px;padding:8px 11px;border-radius:8px;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);background:color-mix(in oklch,var(--dsw-alias-state-error-primary) 9%,var(--dsw-alias-bg-base))}
.dsh-wb-provider-settings-banner-text{margin:0;min-width:0;overflow-wrap:anywhere}
.dsh-wb-provider-settings-empty{margin:0;padding:10px 12px;border-radius:8px;background:color-mix(in oklch,var(--dsw-alias-bg-module-platform) 54%,var(--dsw-alias-bg-base));font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-secondary)}

/* ── 安装方式分段 / 保存态 ───────────────────────────────────── */
.dsh-wb-provider-settings-segment{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:8px;background:color-mix(in oklch,var(--dsw-alias-bg-module-platform) 54%,var(--dsw-alias-bg-base))}
.dsh-wb-provider-settings-segment-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;height:28px;padding:0 12px;border:1px solid transparent;border-radius:6px;background-color:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;font-weight:500;line-height:20px;white-space:nowrap;cursor:pointer;transition:background-color .14s ease,border-color .14s ease,color .14s ease}
.dsh-wb-provider-settings-segment-btn:hover:not(:disabled){color:var(--dsw-alias-label-primary)}
.dsh-wb-provider-settings-segment-btn[aria-pressed="true"]{border-color:var(--dsw-alias-border-l2);background-color:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);cursor:default}
.dsh-wb-provider-settings-segment-btn:disabled{opacity:.55;cursor:default}
.dsh-wb-provider-settings-segment-btn:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.dsh-wb-provider-settings-saving{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}

/* ── 扁平服务区：分隔线代替描边卡片 ───────────────────────────── */
.dsh-wb-provider-settings-groups{display:flex;flex-direction:column;gap:22px;min-width:0}
.dsh-wb-provider-settings-group{display:flex;flex-direction:column;gap:0;min-width:0}
.dsh-wb-provider-settings-group.is-collapsible{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;overflow:hidden}
.dsh-wb-provider-settings-group-summary{display:flex;align-items:center;gap:8px;min-height:38px;padding:8px 12px;list-style:none;cursor:pointer;user-select:none}
.dsh-wb-provider-settings-group-summary::-webkit-details-marker{display:none}
.dsh-wb-provider-settings-group-summary::before{content:'';flex:none;width:6px;height:6px;margin:0 3px 2px 1px;border-right:1.5px solid var(--dsw-alias-label-tertiary);border-bottom:1.5px solid var(--dsw-alias-label-tertiary);transform:rotate(-45deg);transition:transform .12s ease}
.dsh-wb-provider-settings-group[open]>.dsh-wb-provider-settings-group-summary::before{transform:rotate(45deg)}
.dsh-wb-provider-settings-group-summary:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-wb-provider-settings-group-title{margin:0;font-size:13px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary)}
.dsh-wb-provider-settings-group-count,.dsh-wb-provider-settings-advanced-count{flex:none;display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:color-mix(in oklch,var(--dsw-alias-bg-module-platform) 50%,var(--dsw-alias-bg-base));font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.dsh-wb-provider-settings-group-body{display:flex;flex-direction:column;gap:0;padding:0 12px 4px;border-top:1px solid var(--dsw-alias-border-l1)}
.dsh-wb-provider-settings-list{display:flex;flex-direction:column;gap:0;margin:0;padding:0;list-style:none}
.dsh-wb-provider-settings-item{display:flex;flex-direction:column;gap:14px;min-width:0;padding:22px 0 2px;border-top:1px solid var(--dsw-alias-border-l1)}
.dsh-wb-provider-settings-list>.dsh-wb-provider-settings-item:first-child{border-top:0;padding-top:0}
.dsh-wb-provider-settings-head{display:flex;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;gap:8px 16px;min-width:0}
.dsh-wb-provider-settings-head-main{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1 1 300px}
.dsh-wb-provider-settings-title-row{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 10px;min-width:0}
.dsh-wb-provider-settings-name{min-width:0;margin:0;font-size:15px;font-weight:600;line-height:22px;letter-spacing:-.01em;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.dsh-wb-provider-settings-code{min-width:0;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:11.5px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.dsh-wb-provider-settings-description{margin:0;max-width:72ch;font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsh-wb-provider-settings-enabled{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;flex:none;min-height:22px}
.dsh-wb-provider-settings-enabled-label{font-size:12.5px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.dsh-wb-provider-settings-switch{position:relative;box-sizing:border-box;flex:none;width:34px;height:20px;padding:0;border:1px solid var(--dsw-alias-border-l3);border-radius:999px;background:var(--dsw-alias-bg-module-platform);cursor:pointer;transition:background-color .14s ease,border-color .14s ease}
.dsh-wb-provider-settings-switch-thumb{position:absolute;top:2px;left:2px;display:block;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-label-secondary);transition:transform .14s ease,background-color .14s ease}
.dsh-wb-provider-settings-switch[aria-checked="true"]{border-color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-state-business-primary)}
.dsh-wb-provider-settings-switch[aria-checked="true"] .dsh-wb-provider-settings-switch-thumb{transform:translateX(14px);background:var(--dsw-alias-label-primary-foreground)}
.dsh-wb-provider-settings-switch:hover:not(:disabled){border-color:var(--dsw-alias-border-l4)}
.dsh-wb-provider-settings-switch:disabled{opacity:.55;cursor:default}
.dsh-wb-provider-settings-switch:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);outline-offset:2px}

/* ── 图标按钮（手动路径目录选择） / 通用错误与忙碌态 ─────────── */
.dsh-wb-provider-settings-icon-btn{box-sizing:border-box;flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background-color .12s ease,color .12s ease}
.dsh-wb-provider-settings-icon-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-wb-provider-settings-icon-btn:disabled{opacity:.5;cursor:default}
.dsh-wb-provider-settings-icon-btn:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.dsh-wb-provider-settings-error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}
.dsh-wb-provider-settings-busy{margin:0;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary)}

/* ── 安装方式 + 手动路径（切换后立即在下方出现，无需再翻到页面底部） ── */
.dsh-wb-provider-settings-install-mode{display:flex;flex-direction:column;gap:6px;min-width:0;padding:0;border:0;background:none}
.dsh-wb-provider-settings-install-mode-head{display:flex;align-items:center;flex-wrap:wrap;gap:8px 10px;min-width:0}
.dsh-wb-provider-settings-install-mode-label{font-size:13px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary)}
.dsh-wb-provider-settings-install-mode-hint{margin:0;max-width:72ch;font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsh-wb-provider-settings-manual-paths{display:flex;flex-direction:column;gap:16px;min-width:0;padding-top:2px}
.dsh-wb-provider-settings-manual-path{display:flex;flex-direction:column;gap:5px;min-width:0}
.dsh-wb-provider-settings-manual-path-label{font-size:13px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary)}
.dsh-wb-provider-settings-manual-path-desc{margin:0;max-width:72ch;font-size:12px;line-height:19px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsh-wb-provider-settings-manual-path-control{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}
.dsh-wb-provider-settings-manual-path-input-wrap{position:relative;display:flex;align-items:center;flex:1 1 360px;min-width:0;max-width:760px}
.dsh-wb-provider-settings-input{box-sizing:border-box;width:100%;min-width:0;height:36px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background-color:color-mix(in oklch,var(--dsw-alias-bg-module-platform) 38%,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:12.5px;line-height:34px;letter-spacing:-.01em;transition:border-color .14s ease,background-color .14s ease,box-shadow .14s ease}
.dsh-wb-provider-settings-input.has-picker{padding-right:42px}
.dsh-wb-provider-settings-input::placeholder{color:var(--dsw-alias-label-tertiary);opacity:1}
.dsh-wb-provider-settings-input:hover:not(:disabled){border-color:var(--dsw-alias-border-l3);background-color:color-mix(in oklch,var(--dsw-alias-bg-module-platform) 54%,var(--dsw-alias-bg-base))}
.dsh-wb-provider-settings-input:disabled{opacity:.6}
.dsh-wb-provider-settings-input:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary);background-color:var(--dsw-alias-bg-base);box-shadow:0 0 0 3px color-mix(in oklch,var(--dsw-alias-state-business-primary) 22%,transparent)}
.dsh-wb-provider-settings-manual-path-input-wrap .dsh-wb-provider-settings-icon-btn{position:absolute;right:4px;top:4px}
.dsh-wb-provider-settings-manual-path-error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}

/* ── 受管组件（自动模式只读状态；手动模式不显示） ────────────── */
.dsh-wb-provider-settings-artifacts{display:flex;flex-direction:column;gap:0;min-width:0;border-top:1px solid var(--dsw-alias-border-l1)}
.dsh-wb-provider-settings-artifact{display:flex;flex-direction:column;gap:4px;min-width:0;padding:10px 0;border:0;border-radius:0;background:none}
.dsh-wb-provider-settings-artifact+.dsh-wb-provider-settings-artifact{border-top:1px solid var(--dsw-alias-border-l1)}
.dsh-wb-provider-settings-artifact-head{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 8px;min-width:0}
.dsh-wb-provider-settings-artifact-label{min-width:0;font-size:12.5px;font-weight:600;line-height:19px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.dsh-wb-provider-settings-artifact-state{font-size:11.5px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dsh-wb-provider-settings-artifact-state[data-artifact-state-label="failed"],.dsh-wb-provider-settings-artifact-state[data-artifact-state-label="missing"]{color:var(--dsw-alias-state-warn-primary)}
.dsh-wb-provider-settings-artifact-state[data-artifact-state-label="failed"]{color:var(--dsw-alias-state-error-primary)}
.dsh-wb-provider-settings-artifact-state[data-artifact-state-label="installing"]{color:var(--dsw-alias-state-business-primary)}
.dsh-wb-provider-settings-artifact-meta{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 8px;min-width:0;margin:0;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsh-wb-provider-settings-artifact-path{min-width:0;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.dsh-wb-provider-settings-artifact-reason{margin:0;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.dsh-wb-provider-settings-artifact-progress{display:flex;flex-direction:column;gap:3px;min-width:0}
.dsh-wb-provider-settings-artifact-progress-text{margin:0;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary)}
.dsh-wb-provider-settings-artifact-bar{width:100%;height:4px;accent-color:var(--dsw-alias-state-business-primary)}
.dsh-wb-provider-settings-artifact-failure{margin:0;font-size:11.5px;line-height:17px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}
.dsh-wb-provider-settings-artifact-actions{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.dsh-wb-provider-settings-artifact-actions .dsh-wb-provider-settings-btn{height:26px;padding:0 10px;font-size:12px}

/* ── 折叠的高级设置（默认收起；中文标签来自 Schema i18n） ────── */
.dsh-wb-provider-settings-advanced{min-width:0;border-top:1px solid var(--dsw-alias-border-l1);padding-top:12px;margin-top:-2px}
.dsh-wb-provider-settings-advanced-summary{display:flex;align-items:center;gap:8px;min-height:26px;list-style:none;cursor:pointer;user-select:none;font-size:13px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary)}
.dsh-wb-provider-settings-advanced-summary::-webkit-details-marker{display:none}
.dsh-wb-provider-settings-advanced-summary::before{content:'';flex:none;width:6px;height:6px;margin:0 3px 2px 1px;border-right:1.5px solid var(--dsw-alias-label-tertiary);border-bottom:1.5px solid var(--dsw-alias-label-tertiary);transform:rotate(-45deg);transition:transform .12s ease}
.dsh-wb-provider-settings-advanced[open]>.dsh-wb-provider-settings-advanced-summary::before{transform:rotate(45deg)}
.dsh-wb-provider-settings-advanced-summary:hover{color:var(--dsw-alias-label-primary)}
.dsh-wb-provider-settings-advanced-summary:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);outline-offset:2px;border-radius:4px}
.dsh-wb-provider-settings-advanced-body{display:flex;flex-direction:column;gap:12px;min-width:0;padding-top:14px}
.dsh-wb-provider-settings-advanced-body .dsh-wb-schema-settings{max-width:none;padding:0;gap:14px}
.dsh-wb-provider-settings-advanced-body .dsh-wb-schema-provider+ .dsh-wb-schema-provider{border-top:0;padding-top:0}
.dsh-wb-provider-settings-advanced-body .dsh-wb-schema-fields{gap:18px}

/* ── 按钮 ────────────────────────────────────────────────────── */
.dsh-wb-provider-settings-btn{box-sizing:border-box;flex:none;display:inline-flex;align-items:center;justify-content:center;height:32px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background-color:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;font-weight:500;line-height:20px;white-space:nowrap;cursor:pointer;transition:background-color .14s ease,border-color .14s ease,color .14s ease,filter .14s ease}
.dsh-wb-provider-settings-btn:hover:not(:disabled){border-color:var(--dsw-alias-border-l3);background-color:var(--dsw-alias-interactive-bg-hover)}
.dsh-wb-provider-settings-btn:disabled{border-color:var(--dsw-alias-border-l1);background-color:transparent;color:var(--dsw-alias-label-tertiary);cursor:default}
.dsh-wb-provider-settings-btn.is-primary{border-color:transparent;background-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-foreground)}
.dsh-wb-provider-settings-btn.is-primary:hover:not(:disabled){border-color:transparent;background-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-foreground);filter:brightness(.94)}
.dsh-wb-provider-settings-btn.is-primary:disabled{border-color:var(--dsw-alias-border-l1);background-color:transparent;color:var(--dsw-alias-label-tertiary);filter:none}
.dsh-wb-provider-settings-btn.is-quiet{border-color:transparent;background-color:transparent;color:var(--dsw-alias-label-secondary);padding:0 8px}
.dsh-wb-provider-settings-btn.is-quiet:hover:not(:disabled){border-color:transparent;background-color:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-wb-provider-settings-btn:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);outline-offset:2px}

/* ── 旧全局自动安装开关（兜底页字段保留兼容） ────────────────── */
.dsh-wb-provider-settings-auto-install{display:flex;flex-direction:column;gap:6px;min-width:0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:color-mix(in oklch,var(--dsw-alias-bg-module-platform) 46%,var(--dsw-alias-bg-base))}
.dsh-wb-provider-settings-auto-install-row{display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0}
.dsh-wb-provider-settings-auto-install-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.dsh-wb-provider-settings-auto-install-label{font-size:12.5px;font-weight:600;line-height:19px;color:var(--dsw-alias-label-primary)}
.dsh-wb-provider-settings-auto-install-description{margin:0;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsh-wb-provider-settings-auto-install-switch{position:relative;flex:none;box-sizing:border-box;width:32px;height:18px;padding:0;border:1px solid var(--dsw-alias-border-l3);border-radius:999px;background:var(--dsw-alias-bg-base);cursor:pointer;transition:background 140ms ease,border-color 140ms ease}
.dsh-wb-provider-settings-auto-install-switch[aria-checked="true"]{border-color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-state-business-primary)}
.dsh-wb-provider-settings-auto-install-switch:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.dsh-wb-provider-settings-auto-install-switch:disabled{opacity:.55;cursor:default}
.dsh-wb-provider-settings-auto-install-thumb{position:absolute;top:1px;left:1px;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);box-sizing:border-box;transition:transform 140ms ease}
.dsh-wb-provider-settings-auto-install-switch[aria-checked="true"] .dsh-wb-provider-settings-auto-install-thumb{transform:translateX(14px)}
.dsh-wb-provider-settings-auto-install-status{margin:0;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary)}
.dsh-wb-provider-settings-auto-install-error{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;min-width:0}
.dsh-wb-provider-settings-auto-install-error-text{margin:0;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}

/* ── 窄容器 ──────────────────────────────────────────────────── */
@container dsh-wb-provider-settings (max-width:560px){
.dsh-wb-provider-settings-manual-path-input-wrap{flex-basis:100%;max-width:none}
.dsh-wb-provider-settings-head{flex-direction:column}
}
@media (prefers-reduced-motion:reduce){
.dsh-wb-provider-settings-segment-btn,.dsh-wb-provider-settings-icon-btn,.dsh-wb-provider-settings-input,.dsh-wb-provider-settings-btn,.dsh-wb-provider-settings-switch,.dsh-wb-provider-settings-switch-thumb,.dsh-wb-provider-settings-advanced-summary::before,.dsh-wb-provider-settings-auto-install-switch,.dsh-wb-provider-settings-auto-install-thumb{transition:none}
}
`
