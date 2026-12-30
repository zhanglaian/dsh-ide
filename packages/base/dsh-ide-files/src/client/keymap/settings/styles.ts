/**
 * 「键盘映射」设置页的样式（模板字符串，注入在组件里）。
 *
 * ## 和「IDE 配置」外壳同一套语言
 *
 * 上一版每行一张独立底卡、三行堆叠、按钮和徽标各长各的，放进外壳里像一张
 * 第三方清单。这一版复用外壳的度量口径（只抄度量与令牌，不抄类名）：
 *
 * - 一组一张细边圆角卡片（12px 圆角、0.5px 发丝线、行间发丝线），不再是每行
 *   一张卡；
 * - 宽内容列里一行排成「命令 + 元信息 · 键帽 · 操作」三列，长中文仍可折行；
 * - 搜索框 34px 高 / 10px 圆角 / 左侧搜索图标，与 IDE 配置顶栏搜索同形；
 * - 次要操作是安静的文字按钮，主要动作（改键 / 保存）才用细边或实心强调；
 * - 状态是 19px 的紧凑胶囊（和外壳徽标同高），「正常」不占徽标位。
 *
 * ## 388px 可用宽度（左栏 156px）是硬约束
 *
 * 窄容器（容器查询 max-width: 640px）里操作落到下一行；行内容用 flex-wrap：
 * 动作名先占满一行，键帽与来源/徽标各自换行；长中文名 overflow-wrap: anywhere
 * 折行而不是被 ellipsis 截成乱码。任何宽度下都不出现横向滚动条。
 *
 * ## 动效
 *
 * 只有背景色 / 边框色 120–160ms 的过渡，并在 `prefers-reduced-motion` 下关掉。
 *
 * ⚠️ 模板体里不许出现反引号（会提前闭合模板）；等宽字体栈在模板外用常量拼。
 */
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace"

/**
 * 页面样式。
 *
 * 类名一律 `dsh-files-keymap-` 开头：仓库级 `test/css-namespace.test.mjs` 要求
 * 同一个 `.dsh-*` 类名只能在一个包里定义，本页的类名保证不与别处撞。
 */
export const KEYMAP_SETTINGS_CSS = `
/* 外壳：填满「IDE 配置」给的统一内容列（宽度由外壳管），字号与外壳的正文同一套度量。 */
.dsh-files-keymap { --km-ink-warn: var(--dsw-static-amber-900); --km-ink-warn: oklch(from var(--dsw-alias-state-warn-primary) .50 c h); --km-ink-bad: var(--dsw-static-red-900); --km-ink-bad: oklch(from var(--dsw-alias-state-error-primary) .48 c h); --km-accent-solid: var(--dsw-static-deepseek-600); --km-accent-solid: oklch(from var(--dsw-alias-state-business-primary) .52 c h); width: 100%; container-type: inline-size; color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-family); font-size: 13px; line-height: 1.5; }
/* 深色主题：同一组语义色只抬 oklch 的 L；文字用的墨色不直接用图形令牌。 */
body[data-ds-dark-theme] .dsh-files-keymap { --km-ink-warn: var(--dsw-static-amber-400); --km-ink-warn: oklch(from var(--dsw-alias-state-warn-primary) .82 c h); --km-ink-bad: var(--dsw-static-red-400); --km-ink-bad: oklch(from var(--dsw-alias-state-error-primary) .78 c h); --km-accent-solid: var(--dsw-alias-state-business-primary); }
/* 开头一句说明：外壳已经报了节名，这里用与外壳节说明同一套度量（13/20）。 */
.dsh-files-keymap-lede { margin: 0; max-width: 76ch; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
/* 降级提示条：与外壳的状态条同形，是唯一需要抢注意力的东西。 */
.dsh-files-keymap-alert { margin: 12px 0 0; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 10px; background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); font-size: 12.5px; line-height: 19px; }
/* 搜索区：可见 label（不是只靠 placeholder），字段与顶栏搜索同形。 */
.dsh-files-keymap-search { margin-top: 16px; }
.dsh-files-keymap-search-label { display: block; margin-bottom: 6px; font-size: 12px; font-weight: 500; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dsh-files-keymap-search-field { position: relative; display: flex; align-items: center; }
.dsh-files-keymap-search-icon { position: absolute; left: 11px; top: 50%; display: inline-flex; align-items: center; justify-content: center; color: var(--dsw-alias-label-tertiary); transform: translateY(-50%); pointer-events: none; }
.dsh-files-keymap-search-input { box-sizing: border-box; flex: 1; width: 100%; min-width: 0; height: 34px; padding: 0 34px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 10px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 32px; appearance: none; -webkit-appearance: none; transition: border-color 140ms ease, background-color 140ms ease; }
.dsh-files-keymap-search-input::placeholder { color: var(--dsw-alias-label-tertiary); opacity: 1; }
.dsh-files-keymap-search-input:hover { border-color: var(--dsw-alias-border-l3); }
.dsh-files-keymap-search-input:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; border-color: var(--dsw-alias-state-business-primary); }
/* 原生 search 的清空叉会和我们的按钮重复；只保留按钮（有 aria-label）。 */
.dsh-files-keymap-search-input::-webkit-search-cancel-button { display: none; }
.dsh-files-keymap-search-clear { position: absolute; right: 5px; box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; transition: background-color 120ms ease, color 120ms ease; }
.dsh-files-keymap-search-clear:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-files-keymap-search-clear:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.dsh-files-keymap-search-hint { margin: 6px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
/* 结果计数：aria-live 播报的落点，视觉上低调。 */
.dsh-files-keymap-count { margin: 14px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
/* 底部「全部恢复默认」：保留在列表之后（Tab 顺序 = 视觉顺序），是外壳节恢复按钮同一种安静文字动作。 */
.dsh-files-keymap-reset { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; margin-top: 18px; padding-top: 14px; border-top: 0.5px solid var(--dsw-alias-border-l1); }
.dsh-files-keymap-reset-btn { flex: none; padding: 4px 8px; margin-left: -8px; border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-tertiary); font: inherit; font-size: 12px; line-height: 18px; white-space: nowrap; cursor: pointer; transition: background-color 140ms ease, color 140ms ease; }
.dsh-files-keymap-reset-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-files-keymap-reset-btn:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.dsh-files-keymap-reset-btn:disabled { opacity: 0.55; cursor: default; }
/* 分组：13/600 的组名 + 一张细边圆角卡片（与 IDE 配置表单同一张卡，不再是每行一张卡）。 */
.dsh-files-keymap-group { margin-top: 20px; }
.dsh-files-keymap-group-head { display: flex; align-items: center; gap: 8px; min-height: 22px; }
.dsh-files-keymap-group-head > h4 { flex: 1; min-width: 0; margin: 0; font-size: 13px; font-weight: 600; line-height: 20px; letter-spacing: -0.005em; color: var(--dsw-alias-label-primary); }
.dsh-files-keymap-rows { display: grid; grid-template-columns: minmax(0, 1fr) auto max-content; column-gap: 18px; margin: 8px 0 0; padding: 0; overflow: hidden; list-style: none; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); scroll-padding-block: 12px; }
/* 一行：子网格继承卡片的三列（命令 · 键帽 · 操作）；列宽按该组最宽的一行定，所以
   有「恢复默认」的改键行和普通行共用同一列，键帽与操作都保持纵向对齐。行间是发丝线。 */
.dsh-files-keymap-row { box-sizing: border-box; display: grid; grid-column: 1 / -1; grid-template-columns: subgrid; align-items: center; row-gap: 2px; min-width: 0; margin: 0; padding: 9px 14px; scroll-margin: 12px; transition: background-color 140ms ease; }
.dsh-files-keymap-row + .dsh-files-keymap-row { border-top: 0.5px solid var(--dsw-alias-border-l1); }
.dsh-files-keymap-row:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; border-radius: 8px; }
/* 动作名：首行、左对齐；窄到 388px 时折行而不是截成省略号。 */
.dsh-files-keymap-action { grid-column: 1; grid-row: 1; min-width: 0; overflow-wrap: anywhere; font-size: 13px; font-weight: 500; line-height: 20px; }
/* 键帽列：右对齐成一列，跨两行垂直居中。 */
.dsh-files-keymap-keys { grid-column: 2; grid-row: 1 / span 2; align-self: center; justify-self: end; display: inline-flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px; }
/* 键帽：半高 border-bottom 模拟键帽厚度（kbd 的常规做法），全部用平台令牌。 */
.dsh-files-keymap-key { display: inline-block; padding: 0 6px; border: 0.5px solid var(--dsw-alias-border-l2); border-bottom-width: 1.5px; border-radius: 4px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-family: ${MONO}; font-size: 12px; line-height: 1.5; white-space: nowrap; }
.dsh-files-keymap-key.is-unbound { border-style: dashed; border-bottom-width: 0.5px; background: transparent; color: var(--dsw-alias-label-tertiary); font-family: inherit; }
/* 来源 + 状态：第二行，文字 + 颜色双通道，不只靠颜色。 */
.dsh-files-keymap-meta { grid-column: 1; grid-row: 2; display: flex; flex-wrap: wrap; align-items: center; gap: 3px 8px; min-width: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dsh-files-keymap-source { white-space: nowrap; }
/* 状态胶囊：和外壳徽标同高（19px / 11px），用淡底 + 文字表达，不再整行飘红字。 */
.dsh-files-keymap-status { display: inline-flex; align-items: center; gap: 5px; height: 19px; padding: 0 7px; border-radius: 999px; background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); font-size: 11px; font-weight: 500; line-height: 19px; white-space: nowrap; }
.dsh-files-keymap-status::before { content: ""; flex: none; width: 5px; height: 5px; border-radius: 50%; background: currentColor; }
.dsh-files-keymap-status.is-normal { background: transparent; padding: 0; }
.dsh-files-keymap-status.is-conflict { background: var(--dsw-alias-state-warn-tertiary); color: var(--km-ink-warn); }
.dsh-files-keymap-status.is-reserved { background: color-mix(in oklch, var(--dsw-alias-state-error-primary) 10%, transparent); color: var(--km-ink-bad); }
.dsh-files-keymap-status.is-platform { background: var(--dsw-alias-state-business-tertiary); color: var(--dsw-alias-label-primary); }
.dsh-files-keymap-status.is-platform::before { background: var(--dsw-alias-state-business-primary); }
/* 行尾编辑器：空闲时在第三列（跨两行居中）；录制时整行展开到命令下方。 */
.dsh-files-keymap-row-editor { grid-column: 3; grid-row: 1 / span 2; align-self: center; justify-self: end; min-width: 0; margin: 0; }
.dsh-files-keymap-row:has(.dsh-files-keymap-recorder) .dsh-files-keymap-row-editor { grid-column: 1 / -1; grid-row: 3; justify-self: stretch; }
/* 行内操作：主要动作用细边按钮 / 实心保存，其余是安静的文字按钮。 */
.dsh-files-keymap-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 2px; }
.dsh-files-keymap-action-btn { box-sizing: border-box; flex: none; height: 26px; padding: 0 9px; border: 0.5px solid transparent; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; font-weight: 500; line-height: 24px; white-space: nowrap; cursor: pointer; transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease; }
.dsh-files-keymap-action-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-files-keymap-action-btn:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.dsh-files-keymap-action-btn:disabled { opacity: 0.45; cursor: default; }
.dsh-files-keymap-action-btn[data-dsh-keymap-action=edit] { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
.dsh-files-keymap-action-btn[data-dsh-keymap-action=edit]:hover:not(:disabled) { border-color: var(--dsw-alias-border-l3); }
.dsh-files-keymap-action-btn[data-dsh-keymap-action=save] { border-color: transparent; background: var(--km-accent-solid); color: var(--dsw-alias-label-primary-foreground); }
.dsh-files-keymap-action-btn[data-dsh-keymap-action=save]:hover:not(:disabled) { background: color-mix(in oklch, var(--km-accent-solid) 86%, var(--dsw-alias-label-primary)); color: var(--dsw-alias-label-primary-foreground); }
/* 录制面板：整体换一层，明确「现在正在收键」；Esc 取消、Tab 到按钮。 */
.dsh-files-keymap-recorder { box-sizing: border-box; display: flex; flex-direction: column; gap: 7px; width: 100%; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-state-business-primary); border-radius: 10px; background: var(--dsw-alias-bg-base); }
.dsh-files-keymap-recorder-surface { box-sizing: border-box; display: flex; align-items: center; justify-content: center; min-height: 38px; padding: 6px 10px; border: 0.5px dashed var(--dsw-alias-border-l3); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 12.5px; line-height: 19px; text-align: center; cursor: crosshair; overflow-wrap: anywhere; }
.dsh-files-keymap-recorder-surface:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; border-color: var(--dsw-alias-state-business-primary); }
.dsh-files-keymap-recorder-status { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dsh-files-keymap-recorder-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
/* 保存 / 恢复失败的提示：紧贴操作处，用错误色 + role=alert。 */
.dsh-files-keymap-row-error { margin: 4px 0 0; font-size: 12px; line-height: 18px; color: var(--km-ink-bad); overflow-wrap: anywhere; }
/* 无匹配 / 空命令表：可行动的空态，不是只写一句「0 结果」。 */
.dsh-files-keymap-empty { margin-top: 16px; padding: 18px; border: 0.5px dashed var(--dsw-alias-border-l2); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); }
.dsh-files-keymap-empty-title { margin: 0; font-size: 13px; font-weight: 600; line-height: 20px; color: var(--dsw-alias-label-primary); }
.dsh-files-keymap-empty-hint { margin: 4px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dsh-files-keymap-empty-action { margin-top: 10px; padding: 4px 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; transition: background-color 120ms ease, border-color 120ms ease; }
.dsh-files-keymap-empty-action:hover { background: var(--dsw-alias-interactive-bg-hover); border-color: var(--dsw-alias-border-l3); }
.dsh-files-keymap-empty-action:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
/* 底部只读说明：发丝线与上面分隔（和外壳设置页一致）。 */
.dsh-files-keymap-hint { margin: 18px 0 0; padding-top: 14px; border-top: 0.5px solid var(--dsw-alias-border-l1); font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
/* 窄容器（内容列 < 640px）：操作落到下一行，命令名与键帽允许折行，不横向滚动。 */
@container (max-width: 640px) {
.dsh-files-keymap-rows { grid-template-columns: minmax(0, 1fr) auto; column-gap: 12px; }
.dsh-files-keymap-row { row-gap: 6px; padding: 10px 12px; }
.dsh-files-keymap-action { grid-column: 1; grid-row: 1; }
.dsh-files-keymap-keys { grid-column: 2; grid-row: 1; align-self: center; }
.dsh-files-keymap-meta { grid-column: 1 / -1; grid-row: 2; }
.dsh-files-keymap-row-editor { grid-column: 1 / -1; grid-row: 3; justify-self: stretch; }
.dsh-files-keymap-actions { justify-content: flex-start; }
}
/* 动效克制：系统要求减少动态时直接关掉。 */
@media (prefers-reduced-motion: reduce) { .dsh-files-keymap-row, .dsh-files-keymap-search-input, .dsh-files-keymap-search-clear, .dsh-files-keymap-empty-action, .dsh-files-keymap-action-btn, .dsh-files-keymap-reset-btn { transition: none; } }
`
