/**
 * 「环境与工具链」设置页的样式（类名前缀 `.dsh-wb-env-settings-*`）。
 *
 * ## 为什么单独一个文件
 *
 * 设置页的正文由外壳包（`@zhangzhian/dsh-ide-settings`）渲染，但样式是
 * 本包自己的 —— 和 `project-config/styles.ts` 同一先例：跟主样式表分开，便于
 * 这一页被重做 / 抽走时整块摘掉。
 *
 * ## 约束
 *
 * - 颜色 / 圆角 / 字号**只用 `--dsw-*` 令牌**（仓库级 `design-tokens` 回归要求
 *   令牌必须真实存在；硬编码颜色会在浅色主题下变成一块黑斑）；
 * - 类名都挂 `.dsh-wb-` 前缀（`css-namespace` 回归：同一个类名只能在一个包定义）；
 * - 这是**模板字面量**：CSS 注释里**绝不能**出现反引号，否则模板提前闭合
 *   （`scripts/check-css-templates.mjs` 会在构建前拦住）。
 */

/** 样式元素 id（幂等安装 / 卸载用）。 */
const STYLE_ID = 'dsh-devtools-workbench-environment-settings'

/** 全部 CSS。 */
export const CSS = `
/* 扁平设置项（VS Code 式）：无卡片；克制的层级、紧凑的控件和清晰的焦点。 */
.dsh-wb-env-settings{--dsh-wb-env-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;--dsh-wb-env-ok-ink:var(--dsw-static-green-900);--dsh-wb-env-ok-ink:oklch(from var(--dsw-alias-state-success-primary) .50 c h);--dsh-wb-env-bad-ink:var(--dsw-static-red-900);--dsh-wb-env-bad-ink:oklch(from var(--dsw-alias-state-error-primary) .48 c h);--dsh-wb-env-field-bg:color-mix(in oklch,var(--dsw-alias-bg-module-platform) 38%,var(--dsw-alias-bg-base));--dsh-wb-env-field-bg-hover:color-mix(in oklch,var(--dsw-alias-bg-module-platform) 54%,var(--dsw-alias-bg-base));--dsh-wb-env-focus-ring:color-mix(in oklch,var(--dsw-alias-state-business-primary) 22%,transparent);box-sizing:border-box;container-type:inline-size;container-name:dsh-wb-env-settings;width:100%;max-width:824px;min-width:0;padding:6px clamp(14px,2.4vw,24px) 4px;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family);font-size:13px;line-height:20px}
body[data-ds-dark-theme] .dsh-wb-env-settings{--dsh-wb-env-ok-ink:var(--dsw-static-green-400);--dsh-wb-env-ok-ink:oklch(from var(--dsw-alias-state-success-primary) .80 c h);--dsh-wb-env-bad-ink:var(--dsw-static-red-400);--dsh-wb-env-bad-ink:oklch(from var(--dsw-alias-state-error-primary) .78 c h)}

/* 提示：无端点 / 读取中 / 失败 / 无字段。 */
.dsh-wb-env-settings-notice,.dsh-wb-env-settings-status,.dsh-wb-env-settings-note{margin:0;padding:10px 12px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:12.5px;line-height:19px}
.dsh-wb-env-settings > .dsh-wb-env-settings-error{margin:0;padding:10px 12px;border-radius:var(--dsw-radius-sm);background:color-mix(in oklch,var(--dsw-alias-state-error-primary) 8%,transparent);color:var(--dsh-wb-env-bad-ink);font-size:12.5px;line-height:19px}

/* ── 标题 → 小字说明 → 一体化控件行 ─────────────────────────────── */
.dsh-wb-env-settings-cards{display:flex;flex-direction:column;gap:28px;min-width:0}
.dsh-wb-env-settings-item{display:flex;flex-direction:column;gap:10px;min-width:0}
.dsh-wb-env-settings-main{display:flex;flex-direction:column;gap:2px;min-width:0}
.dsh-wb-env-settings-label{display:block;min-width:0;font-size:15px;font-weight:600;line-height:22px;letter-spacing:-.01em;color:var(--dsw-alias-label-primary)}
.dsh-wb-env-settings-context{margin:0;max-width:64ch;font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-secondary)}
.dsh-wb-env-settings-control{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0;width:100%}
.dsh-wb-env-settings-field-row{position:relative;display:flex;align-items:center;flex:1 1 360px;min-width:0;max-width:760px}
.dsh-wb-env-settings-input,.dsh-wb-env-settings-select{box-sizing:border-box;min-width:0;height:36px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background-color:var(--dsh-wb-env-field-bg);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:34px;transition:border-color .14s ease,background-color .14s ease,box-shadow .14s ease}
.dsh-wb-env-settings-input{flex:1 1 auto;width:100%;font-family:var(--dsh-wb-env-mono);font-size:12.5px;letter-spacing:-.01em}
.dsh-wb-env-settings-input.has-picker{padding-right:42px}
.dsh-wb-env-settings-select{flex:0 1 320px;width:auto}
.dsh-wb-env-settings-input::placeholder{color:var(--dsw-alias-label-tertiary);opacity:1}
.dsh-wb-env-settings-select{padding-right:30px;appearance:none;-webkit-appearance:none;background-image:linear-gradient(45deg,transparent 50%,var(--dsw-alias-label-tertiary) 50%),linear-gradient(135deg,var(--dsw-alias-label-tertiary) 50%,transparent 50%);background-position:calc(100% - 15px) 16px,calc(100% - 11px) 16px;background-repeat:no-repeat;background-size:4px 4px,4px 4px;cursor:pointer}
.dsh-wb-env-settings-input:hover:not(:disabled),.dsh-wb-env-settings-select:hover:not(:disabled){border-color:var(--dsw-alias-border-l3);background-color:var(--dsh-wb-env-field-bg-hover)}
.dsh-wb-env-settings-input:disabled,.dsh-wb-env-settings-select:disabled{opacity:.6}
.dsh-wb-env-settings-checkbox{flex:none;width:16px;height:16px;margin:0;accent-color:var(--dsw-alias-state-business-primary)}

/* 文件夹按钮嵌在输入框右侧：不占地址宽度，也不把动作拆成第二行。 */
.dsh-wb-env-settings-icon-btn{position:absolute;right:4px;top:4px;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:6px;background-color:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background-color .14s ease,color .14s ease}
.dsh-wb-env-settings-icon-btn:hover:not(:disabled){background-color:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-wb-env-settings-icon-btn:disabled{opacity:.4;cursor:default}
.dsh-wb-env-settings-actions{display:flex;flex:none;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}

/* 按钮：轻量描边 / 主操作实心；禁用与未出现不制造噪音。 */
.dsh-wb-env-settings-btn{box-sizing:border-box;flex:none;display:inline-flex;align-items:center;justify-content:center;height:32px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background-color:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;font-weight:500;line-height:20px;white-space:nowrap;cursor:pointer;transition:background-color .14s ease,border-color .14s ease,color .14s ease,filter .14s ease}
.dsh-wb-env-settings-btn:hover:not(:disabled){border-color:var(--dsw-alias-border-l3);background-color:var(--dsw-alias-interactive-bg-hover)}
.dsh-wb-env-settings-btn:disabled{border-color:var(--dsw-alias-border-l1);background-color:transparent;color:var(--dsw-alias-label-tertiary);cursor:default}
.dsh-wb-env-settings-btn.is-quiet{border-color:transparent;background-color:transparent;color:var(--dsw-alias-label-secondary);padding:0 8px}
.dsh-wb-env-settings-btn.is-quiet:hover:not(:disabled){border-color:transparent;background-color:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-wb-env-settings-btn.is-primary{border-color:transparent;background-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-foreground)}
.dsh-wb-env-settings-btn.is-primary:hover:not(:disabled){border-color:transparent;background-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-foreground);filter:brightness(.94)}
.dsh-wb-env-settings-btn.is-primary:disabled{border-color:var(--dsw-alias-border-l1);background-color:transparent;color:var(--dsw-alias-label-tertiary);filter:none}

/* 校验反馈：只在保存后出现，紧跟在控件下方。 */
.dsh-wb-env-settings-feedback{min-width:0;padding-top:0}
.dsh-wb-env-settings-version{display:inline-flex;align-items:center;gap:6px;color:var(--dsh-wb-env-ok-ink);font-family:var(--dsh-wb-env-mono);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.dsh-wb-env-settings-invalid,.dsh-wb-env-settings-error{margin:0;color:var(--dsh-wb-env-bad-ink);font-size:12px;line-height:18px;overflow-wrap:anywhere}

/* 焦点：输入框用 OKLCH 柔光环替代粗描边；按钮保留清晰外轮廓。 */
.dsh-wb-env-settings-input:focus-visible,.dsh-wb-env-settings-select:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary);background-color:var(--dsw-alias-bg-base);box-shadow:0 0 0 3px var(--dsh-wb-env-focus-ring)}
.dsh-wb-env-settings-checkbox:focus-visible,.dsh-wb-env-settings-btn:focus-visible,.dsh-wb-env-settings-icon-btn:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);outline-offset:2px}

/* 窄容器：控件行自然折行；输入仍占满可用宽度。 */
@container dsh-wb-env-settings (max-width:560px){
.dsh-wb-env-settings-context{max-width:none}
.dsh-wb-env-settings-field-row{flex-basis:100%;max-width:none}
.dsh-wb-env-settings-actions{width:100%;justify-content:flex-start}
}

@media (prefers-reduced-motion:reduce){
.dsh-wb-env-settings-input,.dsh-wb-env-settings-select,.dsh-wb-env-settings-btn,.dsh-wb-env-settings-icon-btn{transition:none}
}

/* 域级只读「高级」节（ticket 04）：设置文件 / 诊断 / 节来源，全是文字，没有控件。 */
.dsh-wb-advanced { width: 100%; padding: 0; color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-family); font-size: 12.5px; line-height: 1.55; }
.dsh-wb-advanced-row { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 10px; font-size: 11.5px; color: var(--dsw-alias-label-tertiary); }
.dsh-wb-advanced-path { font-family: var(--dsw-font-markdown-code-font-family, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); word-break: break-all; }
.dsh-wb-advanced-missing { flex: none; padding: 0 6px; border: 0.5px dashed var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); color: var(--dsw-alias-label-secondary); font-size: 11px; }
.dsh-wb-advanced-block { margin-top: 14px; padding-top: 12px; border-top: .5px solid var(--dsw-alias-border-l1); }
.dsh-wb-advanced-title { margin-bottom: 6px; font-size: 11px; font-weight: 600; letter-spacing: .04em; color: var(--dsw-alias-label-tertiary); }
.dsh-wb-advanced-list { display: flex; flex-direction: column; gap: 5px; margin: 0; padding: 0; list-style: none; }
.dsh-wb-advanced-diagnostic { position: relative; padding-left: 12px; color: var(--dsw-alias-label-secondary); }
.dsh-wb-advanced-diagnostic::before { content: ""; position: absolute; left: 1px; top: 7px; width: 4px; height: 4px; border-radius: 50%; background: var(--dsw-alias-state-warn-primary); }
.dsh-wb-advanced-source { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; }
.dsh-wb-advanced-source-id { font-family: var(--dsw-font-markdown-code-font-family, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.dsh-wb-advanced-source-label { color: var(--dsw-alias-label-primary); }
.dsh-wb-advanced-source-owner { color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.dsh-wb-advanced-note { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 11.5px; }
`

/**
 * 注入一次样式（幂等；SSR 里没有 document 时静默跳过）。
 * @returns 卸载函数。
 */
export function installEnvironmentSettingsStyles(): () => void {
  if (typeof document === 'undefined') return () => undefined
  if (document.getElementById(STYLE_ID) !== null) return () => undefined
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = CSS
  document.head.append(style)
  return () => {
    style.remove()
  }
}
