/**
 * IDE 配置页的样式（一段字符串，运行时按 id 幂等注入）。
 *
 * ## 这一版的骨架
 *
 * ```
 * ┌──────────────────────────────────────────────────────────────┐
 * │ IDE 配置                                [ 搜索设置… ]        │  ← 固定，不随内容滚
 * ├───────────────────┬──────────────────────────────────────────┤
 * │ ⌄ 基础            │ 编辑器                                   │  ← 域头：h2 + 一句说明
 * │   账号与远程      │ ─────────────────────────────────────── │
 * │ ⌄ 编辑器          │ 编辑器偏好                               │  ← 域内可配置节纵向排列
 * │     编辑器偏好    │ 每个用户在本机生效的编辑器行为。           │
 * │     键盘映射      │ ┌────────────────────────────────────┐   │
 * │   › Git           │ │ 编辑器默认折行                 [●] │   │  ← 一组设置一张安静的卡片
 * │ ⌄ 扩展            │ │ 打开文本文件时编辑器默认软换行      │   │
 * │ ⌄ Java            │ ├────────────────────────────────────┤   │
 * │     JDK           │ │ 默认打开方式        [ 自动 …    ▾ ] │   │
 * │     Maven         │ └────────────────────────────────────┘   │
 * │     键盘映射      │ 键盘映射                                 │
 * └───────────────────┴──────────────────────────────────────────┘
 * ```
 *
 * 整节只读内容（`surface: 'diagnostics'`）不进入页面：不占目录、主内容区或搜索。
 *
 * 只有一条内容列（`--dsh-ide-column`）：左侧分类与右侧内容从同一条列分宽度，
 * 页头、导航、内容左边缘对齐。贡献面板不再自己设宽度或居中。
 *
 * ## 视觉口径
 *
 * - **左侧是可折叠的分层目录**：基础 / 扩展 → 域 → 节。目录用浅底、细竖条与缩进
 *   表达层级，不铺整块灰底，也不和平台侧栏抢层级。
 * - **一组设置一张卡片**：设置行放在细边圆角容器里，行与行用发丝线分隔；输入框、
 *   下拉、开关与按钮共用 32px 控件高与 8px 圆角。贡献面板自带容器，页面不再套一层。
 * - **层级靠字号与留白**：域 h2（24/600）→ 节 h3（15/600）→ 行标题（13/500）。
 * - **一个强调色只表示"位置"和"主操作"**：当前项、焦点、搜索命中与
 *   修改计数。颜色全部来自平台语义令牌，深浅主题不另写一套。
 *
 * ## 只抄度量和令牌，不抄类名
 *
 * 仓库级回归 `test/css-namespace.test.mjs` 要求同一个 `.dsh-*` 类名只能在一个包里
 * 定义，所以全部带本包前缀 `dsh-ide-config-`；`test/design-tokens.test.mjs` 要求
 * 每个 `var(--dsw-*)` 都在平台主题表里真实存在。
 *
 * ## 为什么是一段字符串而不是 CSS 文件
 *
 * 客户端半身打成 CJS，`tsdown` 会把 CSS import 抽成独立文件；而模块加载器只认那
 * 一个 `client.js`。把 CSS 变成字符串在运行时注入，幂等且不需要额外路由。
 *
 * ⚠️ 下面是一个**模板字符串**：里面的注释不能出现反引号（会提前闭合，
 * `scripts/check-css-templates.mjs` 会在构建前拦下来）。
 */

/** 样式元素 id。 */
export const STYLE_ID = 'dsh-ide-config-style'

/** 页面骨架、分层目录、表单、搜索与空态的全部 CSS。 */
const CSS = `
/* ── 页面：定高、两轴不滚，滚的是导航 / 内容区；所有东西收在一条文档列里 ───── */
.dsh-ide-config-page{--dsh-ide-column:1160px;--dsh-ide-nav-width:232px;--dsh-ide-gap:36px;--dsh-ide-pad-x:clamp(24px,3.4vw,40px);--dsh-ide-top-inset:22px;--dsh-ide-accent:var(--dsw-alias-state-business-primary);--dsh-ide-accent-ink:var(--dsw-static-deepseek-600);--dsh-ide-accent-ink:oklch(from var(--dsw-alias-state-business-primary) .47 c h);--dsh-ide-accent-wash:color-mix(in oklch,var(--dsw-alias-state-business-primary) 10%,var(--dsw-alias-bg-base));--dsh-ide-hairline:var(--dsw-alias-border-l2);--dsh-ide-hairline-soft:var(--dsw-alias-border-l1);--dsh-ide-card-radius:12px;--dsh-ide-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;position:relative;box-sizing:border-box;display:flex;flex-direction:column;height:100%;min-width:0;padding:0 var(--dsh-ide-pad-x);overflow:hidden;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family)}
/* macOS 的红绿灯压在内容上：页头整体下移一个帧顶净空（非 darwin 该变量不存在，用 0px 兜底）。 */
[data-platform=darwin] .dsh-ide-config-page{--dsh-ide-top-inset:calc(22px + var(--dsh-frame-top-clearance,0px))}
/* 深色主题下"强调色文字"要更亮：只改 oklch 的 L，色相与彩度沿用品牌蓝令牌。 */
body[data-ds-dark-theme] .dsh-ide-config-page{--dsh-ide-accent-ink:var(--dsw-static-deepseek-300);--dsh-ide-accent-ink:oklch(from var(--dsw-alias-state-business-primary) .86 c h)}
.dsh-ide-config-sheet{display:flex;flex-direction:column;height:100%;min-height:0;min-width:0}
.dsh-ide-config-page button:focus-visible,.dsh-ide-config-page input:focus-visible,.dsh-ide-config-page select:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsh-ide-accent);outline-offset:2px}

/* ── 顶栏：标题 + 搜索；固定不滚 ─────────────────────────────────── */
.dsh-ide-config-topbar{box-sizing:border-box;flex:none;display:flex;align-items:center;justify-content:space-between;gap:24px;width:100%;max-width:var(--dsh-ide-column);margin:0 auto;padding-top:var(--dsh-ide-top-inset);padding-bottom:16px;border-bottom:.5px solid var(--dsh-ide-hairline-soft)}
.dsh-ide-config-titlebar{flex:none;box-sizing:border-box}
.dsh-ide-config-title{margin:0;font-size:22px;font-weight:600;line-height:30px;letter-spacing:-.02em;text-wrap:balance}
.dsh-ide-config-topbar-tools{display:flex;flex:1 1 auto;align-items:center;justify-content:flex-end;gap:10px;min-width:0}
.dsh-ide-config-search{position:relative;display:flex;flex:0 1 360px;align-items:center;min-width:180px}
.dsh-ide-config-search-icon{position:absolute;left:11px;top:50%;display:inline-flex;align-items:center;justify-content:center;transform:translateY(-50%);color:var(--dsw-alias-label-tertiary);pointer-events:none}
.dsh-ide-config-search-input{box-sizing:border-box;width:100%;height:34px;padding:0 32px 0 34px;border:.5px solid var(--dsh-ide-hairline);border-radius:10px;background:var(--dsw-alias-bg-base);font:inherit;font-size:13px;line-height:32px;color:var(--dsw-alias-label-primary);appearance:none;-webkit-appearance:none;transition:border-color .14s ease,background-color .14s ease}
.dsh-ide-config-search-input::placeholder{color:var(--dsw-alias-label-tertiary);opacity:1}
.dsh-ide-config-search-input::-webkit-search-cancel-button{display:none}
.dsh-ide-config-search-input:hover{border-color:var(--dsw-alias-border-l3)}
.dsh-ide-config-search-input:focus-visible{outline-offset:1px;border-color:var(--dsh-ide-accent)}
.dsh-ide-config-search-clear{position:absolute;right:5px;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;transition:background-color .12s ease,color .12s ease}
.dsh-ide-config-search-clear:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}

/* ── 空态 ─────────────────────────────────────────────────────── */
.dsh-ide-config-empty{box-sizing:border-box;display:flex;flex:1 1 auto;flex-direction:column;align-items:center;justify-content:center;gap:6px;width:100%;max-width:var(--dsh-ide-column);min-height:0;margin:0 auto;padding:48px 24px;text-align:center}
.dsh-ide-config-empty-title{margin:0;font-size:14px;font-weight:600;line-height:21px;color:var(--dsw-alias-label-primary)}
.dsh-ide-config-empty-hint{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}

/* ── 主体：左侧分类 + 右侧域内容 ───────────────────────────────────── */
.dsh-ide-config-body{display:grid;grid-template-columns:var(--dsh-ide-nav-width) minmax(0,1fr);align-items:stretch;column-gap:var(--dsh-ide-gap);width:100%;max-width:var(--dsh-ide-column);min-height:0;min-width:0;flex:1 1 auto;margin:0 auto}

/* 左侧：基础 / 扩展 → 域 → 节的可折叠树。目录本身不铺灰底，只用浅底与细竖条定位。 */
.dsh-ide-config-nav{display:flex;flex-direction:column;min-width:0;min-height:0;padding:22px 0 40px;overflow-y:auto}
.dsh-ide-config-nav-group{display:flex;flex-direction:column;min-width:0}
.dsh-ide-config-nav-group + .dsh-ide-config-nav-group{margin-top:12px;padding-top:10px;border-top:.5px solid var(--dsh-ide-hairline-soft)}
.dsh-ide-config-nav-group-toggle{display:flex;align-items:center;gap:3px;box-sizing:border-box;width:100%;height:30px;padding:0 8px 0 2px;border:0;border-radius:7px;background:transparent;font:inherit;font-size:11px;font-weight:600;line-height:16px;letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary);text-align:left;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.dsh-ide-config-nav-group-toggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-ide-config-nav-group-toggle:focus-visible{outline-offset:-2px}
.dsh-ide-config-nav-group-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/*
 * 教程入口：沿用目录行自己的安静语法（底色、圆角、hover 与域行一致），不上卡片、
 * 边框或强调色；左侧文档图标、右侧外链角标表明它是跳去 dsh-site 的外链。
 * 位置在「基础」之后、「扩展」之前：上方发丝线保留原来的分组分隔。
 */
.dsh-ide-config-tutorial{position:relative;display:flex;align-items:center;box-sizing:border-box;width:100%;height:34px;margin-top:22px;padding:0 10px 0 4px;border-radius:8px;font:inherit;font-size:13px;font-weight:500;line-height:20px;color:var(--dsw-alias-label-secondary);text-decoration:none;transition:background-color .12s ease,color .12s ease}
.dsh-ide-config-nav-group + .dsh-ide-config-tutorial::before{content:"";position:absolute;left:0;right:0;top:-10px;height:.5px;background:var(--dsh-ide-hairline-soft);pointer-events:none}
.dsh-ide-config-tutorial:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-ide-config-tutorial:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsh-ide-accent);outline-offset:-2px}
.dsh-ide-config-tutorial-icon{display:inline-flex;flex:none;align-items:center;justify-content:center;width:24px;margin-right:2px;color:var(--dsw-alias-label-tertiary);transition:color .12s ease}
.dsh-ide-config-tutorial:hover .dsh-ide-config-tutorial-icon{color:var(--dsw-alias-label-secondary)}
.dsh-ide-config-tutorial-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-ide-config-tutorial-external{display:inline-flex;flex:none;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary);transition:color .12s ease,transform .12s ease}
.dsh-ide-config-tutorial:hover .dsh-ide-config-tutorial-external{color:var(--dsw-alias-label-primary);transform:translate(1px,-1px)}
.dsh-ide-config-tutorial + .dsh-ide-config-nav-group{margin-top:4px;padding-top:0;border-top:0}
.dsh-ide-config-nav-list{display:flex;flex-direction:column;gap:1px;min-width:0;min-height:0;margin:2px 0 0;padding:0;list-style:none}
.dsh-ide-config-nav-entry{display:flex;flex-direction:column;min-width:0}
.dsh-ide-config-nav-row{display:flex;align-items:center;box-sizing:border-box;width:100%;min-width:0;padding-left:4px;border-radius:8px;transition:background-color .12s ease}
.dsh-ide-config-nav-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-ide-config-nav-row-current{background:var(--dsw-alias-interactive-bg-active)}
.dsh-ide-config-nav-toggle{display:inline-flex;flex:none;align-items:center;justify-content:center;box-sizing:border-box;width:24px;height:34px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.dsh-ide-config-nav-toggle:hover{color:var(--dsw-alias-label-primary)}
.dsh-ide-config-nav-toggle:focus-visible{outline-offset:-2px}
.dsh-ide-config-nav-toggle-icon{display:inline-flex;flex:none;align-items:center;justify-content:center}
.dsh-ide-config-nav-chevron{transition:transform .14s ease}
.dsh-ide-config-nav-chevron[data-expanded=true]{transform:rotate(90deg)}
.dsh-ide-config-nav-toggle-placeholder{display:block;flex:none;width:24px;height:34px}
.dsh-ide-config-nav-row:hover .dsh-ide-config-nav-toggle,.dsh-ide-config-nav-row:hover .dsh-ide-config-nav-item,.dsh-ide-config-nav-row-current .dsh-ide-config-nav-toggle,.dsh-ide-config-nav-row-current .dsh-ide-config-nav-item{color:var(--dsw-alias-label-primary)}
.dsh-ide-config-nav-item{display:flex;flex:1 1 auto;align-items:center;justify-content:space-between;gap:8px;box-sizing:border-box;min-width:0;height:34px;padding:0 10px 0 2px;overflow:hidden;border:0;border-radius:8px;background:transparent;font:inherit;font-size:13px;font-weight:500;line-height:20px;color:var(--dsw-alias-label-secondary);text-align:left;white-space:nowrap;cursor:pointer;transition:color .12s ease}
.dsh-ide-config-nav-item:focus-visible{outline-offset:-2px}
.dsh-ide-config-nav-item-current{font-weight:600;color:var(--dsw-alias-label-primary)}
.dsh-ide-config-nav-label{min-width:0;overflow:hidden;text-overflow:ellipsis}
.dsh-ide-config-nav-sections{position:relative;display:flex;flex-direction:column;gap:1px;min-width:0;margin:0 0 4px;padding:0 0 0 28px;list-style:none}
.dsh-ide-config-nav-sections::before{content:"";position:absolute;left:15px;top:2px;bottom:6px;width:.5px;background:var(--dsh-ide-hairline-soft)}
.dsh-ide-config-nav-section{display:flex;align-items:center;box-sizing:border-box;width:100%;min-height:28px;padding:4px 8px 4px 11px;overflow:hidden;border:0;border-radius:7px;background:transparent;font:inherit;font-size:12.5px;font-weight:400;line-height:18px;color:var(--dsw-alias-label-secondary);text-align:left;white-space:nowrap;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.dsh-ide-config-nav-section:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-ide-config-nav-section:focus-visible{outline-offset:-2px}
.dsh-ide-config-nav-section-current{background:var(--dsw-alias-interactive-bg-active);font-weight:500;color:var(--dsw-alias-label-primary)}
.dsh-ide-config-nav-section-label{min-width:0;overflow:hidden;text-overflow:ellipsis}

/* 内容区：每个域自己滚；顶部域头固定，滚动时仍知道自己在哪里。 */
.dsh-ide-config-content{display:flex;min-width:0;min-height:0}
.dsh-ide-config-domain{box-sizing:border-box;display:flex;flex:1 1 auto;flex-direction:column;min-width:0;width:100%;height:100%;padding:0 0 72px;overflow-y:auto;scrollbar-gutter:stable}
.dsh-ide-config-domain[hidden]{display:none}
.dsh-ide-config-domain-top{position:sticky;top:0;z-index:3;flex:none;padding-top:28px;background:var(--dsw-alias-bg-base);border-bottom:.5px solid var(--dsh-ide-hairline)}
.dsh-ide-config-domain-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:0 0 18px}
.dsh-ide-config-domain-heading{display:flex;flex-direction:column;min-width:0}
.dsh-ide-config-domain-title{margin:0;font-size:24px;font-weight:600;line-height:32px;letter-spacing:-.02em}
.dsh-ide-config-domain-desc{margin:6px 0 0;max-width:72ch;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}

/* 域内可配置节纵向排列：每节一块标题 + 内容，节与节用留白和细线分开。 */
.dsh-ide-config-domain-content{display:flex;flex-direction:column;min-width:0;padding-top:24px}
.dsh-ide-config-section + .dsh-ide-config-section{margin-top:30px;padding-top:28px;border-top:.5px solid var(--dsh-ide-hairline-soft)}
/* 语言扩展面板自带内边距，节间只留紧凑间距：工具链与语言服务之间不再出现大片空白。 */
.dsh-ide-config-domain:has([data-wb-env-settings],[data-devtools-language-services]) .dsh-ide-config-section + .dsh-ide-config-section{margin-top:12px;padding-top:16px}

/* ── 节：标题 / 说明 ───────────────────────────────────────────── */
.dsh-ide-config-section{display:flex;flex-direction:column;min-width:0;scroll-margin-top:20px}
.dsh-ide-config-section[hidden]{display:none}
.dsh-ide-config-section-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:16px}
.dsh-ide-config-section-heading{display:flex;flex-direction:column;gap:4px;min-width:0}
.dsh-ide-config-section-title{margin:0;flex:none;font-size:15px;font-weight:600;line-height:22px;letter-spacing:-.01em}
.dsh-ide-config-section-desc{margin:0;max-width:72ch;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
/* 读屏可读、视觉隐藏：面板或域头承担可见标题时，页面只保留这一份无障碍标题。 */
.dsh-ide-config-visually-hidden{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}

/* 安静的按钮：恢复默认 / 重试。不抢主操作的位。 */
.dsh-ide-config-section-reset,.dsh-ide-config-row-reset,.dsh-ide-config-retry{flex:none;padding:3px 7px;border:0;border-radius:6px;background:transparent;font:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;cursor:pointer;transition:background-color .14s ease,color .14s ease}
.dsh-ide-config-section-reset:hover,.dsh-ide-config-row-reset:hover,.dsh-ide-config-retry:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}

/* ── 配置行：一组设置一张细边卡片；左标题 / 说明，右控件固定窄栏 ───────── */
.dsh-ide-config-rows{display:flex;flex-direction:column;overflow:hidden;border:.5px solid var(--dsh-ide-hairline);border-radius:var(--dsh-ide-card-radius);background:var(--dsw-alias-bg-layer-1)}
.dsh-ide-config-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(220px,320px);align-items:center;column-gap:32px;padding:16px 18px;border-top:.5px solid var(--dsh-ide-hairline-soft)}
.dsh-ide-config-row:first-child{border-top:0}
.dsh-ide-config-row[data-ide-config-highlighted=true]{background:var(--dsh-ide-accent-wash);box-shadow:inset 2px 0 0 var(--dsh-ide-accent)}
.dsh-ide-config-row-main{min-width:0}
.dsh-ide-config-row-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;min-width:0}
.dsh-ide-config-row-label{min-width:0;font-size:13px;font-weight:500;line-height:20px;color:var(--dsw-alias-label-primary)}
.dsh-ide-config-badge{display:inline-flex;align-items:center;height:19px;padding:0 7px;border-radius:999px;background:var(--dsw-alias-bg-module-platform);font-size:11px;font-weight:500;line-height:19px;color:var(--dsw-alias-label-secondary)}
.dsh-ide-config-badge[data-ide-config-badge=reload]{background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-state-warn-label)}
.dsh-ide-config-badge[data-ide-config-badge=modified]{background:var(--dsh-ide-accent-wash);color:var(--dsh-ide-accent-ink)}
.dsh-ide-config-row-hint{margin:3px 0 0;max-width:68ch;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dsh-ide-config-row-error{margin:5px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}
.dsh-ide-config-row-control{display:flex;align-items:center;justify-content:flex-end;gap:8px;min-width:0;padding:0}
.dsh-ide-config-row[data-ide-config-readonly=true] .dsh-ide-config-row-control{opacity:.9}

/* 控件：32px 高、8px 圆角；焦点用品牌蓝外描边（不是删掉 outline）。 */
.dsh-ide-config-input,.dsh-ide-config-select{box-sizing:border-box;width:100%;max-width:320px;height:32px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3);border-radius:8px;background:var(--dsw-alias-bg-base);font:inherit;font-size:13px;line-height:30px;color:var(--dsw-alias-label-primary);transition:border-color .14s ease}
.dsh-ide-config-input:hover,.dsh-ide-config-select:hover{border-color:var(--dsw-alias-border-l4)}
.dsh-ide-config-input:focus-visible,.dsh-ide-config-select:focus-visible{outline-offset:1px;border-color:var(--dsh-ide-accent)}
.dsh-ide-config-select{padding-right:28px;appearance:none;-webkit-appearance:none;background-image:linear-gradient(45deg,transparent 50%,var(--dsw-alias-label-tertiary) 50%),linear-gradient(135deg,var(--dsw-alias-label-tertiary) 50%,transparent 50%);background-position:calc(100% - 14px) 13.5px,calc(100% - 10px) 13.5px;background-repeat:no-repeat;background-size:4px 4px,4px 4px;cursor:pointer}
.dsh-ide-config-number{width:140px}
/* 布尔值画成开关，而不是一行最右边孤零零的复选框。 */
.dsh-ide-config-switch{position:relative;flex:none;box-sizing:border-box;width:36px;height:20px;margin:0;border:0;border-radius:999px;background:var(--dsw-alias-border-l4);appearance:none;-webkit-appearance:none;cursor:pointer;transition:background-color .16s ease}
.dsh-ide-config-switch::after{content:"";position:absolute;left:2px;top:2px;width:16px;height:16px;border-radius:50%;background:var(--dsw-static-neutral-bluish-00);box-shadow:0 1px 2px color-mix(in oklch,var(--dsw-alias-bg-mask-3) 28%,transparent);transition:transform .16s ease}
.dsh-ide-config-switch:checked{background:var(--dsh-ide-accent)}
.dsh-ide-config-switch:checked::after{transform:translateX(16px)}
.dsh-ide-config-switch:focus-visible{outline-offset:3px}
.dsh-ide-config-secret{display:flex;align-items:center;justify-content:flex-end;gap:10px;min-width:0}
.dsh-ide-config-secret .dsh-ide-config-input{flex:0 1 240px;width:auto}
.dsh-ide-config-secret-state{flex:none;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsh-ide-config-readonly-value{max-width:340px;overflow-wrap:anywhere;font-family:var(--dsh-ide-mono);font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary);text-align:right}

/* ── 节的读取状态（loading / unavailable / error） ─────────────────── */
.dsh-ide-config-status{box-sizing:border-box;margin:0;padding:11px 14px;border:.5px solid var(--dsh-ide-hairline);border-radius:10px;background:var(--dsw-alias-bg-module-platform);font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-secondary)}
.dsh-ide-config-status[data-ide-config-status=error]{border-color:color-mix(in oklch,var(--dsw-alias-state-error-primary) 30%,transparent);background:color-mix(in oklch,var(--dsw-alias-state-error-primary) 6%,transparent)}
.dsh-ide-config-status[data-ide-config-status=error] .dsh-ide-config-retry{margin-left:10px}
.dsh-ide-config-error-text{display:inline;margin:0;font-size:12.5px;line-height:19px;color:var(--dsw-alias-state-error-primary)}

/* ── 节面板（贡献方自己的界面） ─────────────────────────────────── */
.dsh-ide-config-panel{display:flex;flex-direction:column;gap:12px;min-width:0;width:100%;margin-top:16px}
.dsh-ide-config-panel > *{min-width:0}
.dsh-ide-config-section-head + .dsh-ide-config-panel,.dsh-ide-config-section > .dsh-ide-config-panel:first-child{margin-top:0}

/* ── 搜索结果 ─────────────────────────────────────────────────── */
.dsh-ide-config-search-results{box-sizing:border-box;display:flex;flex:1 1 auto;flex-direction:column;min-width:0;min-height:0;width:100%;padding:24px 0 64px;overflow-y:auto;scrollbar-gutter:stable}
.dsh-ide-config-search-summary{margin:0 0 4px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dsh-ide-config-search-group{padding:18px 0 10px;border-top:.5px solid var(--dsh-ide-hairline)}
.dsh-ide-config-search-group:first-of-type{padding-top:10px;border-top:0}
.dsh-ide-config-search-group-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px;max-width:100%;margin:0 0 8px}
.dsh-ide-config-search-domain{flex:none;font-size:12px;font-weight:500;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dsh-ide-config-search-domain-sep{flex:none;color:var(--dsw-alias-label-tertiary)}
.dsh-ide-config-search-section{margin:0;font-size:14px;font-weight:600;line-height:22px;color:var(--dsw-alias-label-primary)}
.dsh-ide-config-search-list{display:flex;flex-direction:column;gap:2px;margin:0;padding:0;list-style:none}
.dsh-ide-config-search-hit{position:relative;display:flex;flex-direction:column;gap:2px;box-sizing:border-box;width:100%;padding:10px 34px 10px 12px;border:0;border-radius:10px;background:transparent;font:inherit;color:var(--dsw-alias-label-primary);text-align:left;cursor:pointer;transition:background-color .14s ease}
.dsh-ide-config-search-hit:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-ide-config-search-hit:focus-visible{outline-offset:-2px}
.dsh-ide-config-search-hit-label{font-size:13px;font-weight:500;line-height:20px}
.dsh-ide-config-search-hit-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsh-ide-config-search-hit-arrow{position:absolute;right:10px;top:50%;display:inline-flex;color:var(--dsw-alias-label-tertiary);opacity:0;transform:translateY(-50%);transition:opacity .14s ease,transform .14s ease}
.dsh-ide-config-search-hit:hover .dsh-ide-config-search-hit-arrow{opacity:1;transform:translateY(-50%) translateX(2px)}
.dsh-ide-config-search-hit.is-section{padding-top:12px;padding-bottom:12px}
.dsh-ide-config-search-hit.is-section .dsh-ide-config-search-hit-label{font-size:13.5px;font-weight:600}
.dsh-ide-config-search-hit.is-section .dsh-ide-config-search-hit-arrow{opacity:.7}
.dsh-ide-config-search-hit mark{box-sizing:border-box;padding:0 2px;border-radius:2px;background:var(--dsh-ide-accent-wash);color:var(--dsh-ide-accent-ink);font-weight:600}
.dsh-ide-config-search-empty{display:flex;flex:1 1 auto;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:48px 24px;text-align:center}
.dsh-ide-config-search-empty-title{margin:0;font-size:13px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary)}
.dsh-ide-config-search-empty-hint{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}

/* ── 账号与远程（原首页，第一个工具域；内容由贡献方按同一套账本口径渲染）──── */
.dsh-ide-config-domain[data-ide-config-domain='home'] .dsh-ide-config-section{margin-top:0}
.dsh-ide-config-domain[data-ide-config-domain='home'] .dsh-ide-config-panel{margin-top:0}
.dsh-ide-config-home{display:flex;flex-direction:column;width:100%;min-width:0;padding:0 0 24px}
/* 面板里的子页（例如 DSH Remote 的消息中心）可以让域标题让位，自己承担返回与标题。 */
.dsh-ide-config-domain:has([data-ide-config-fullpage]) > .dsh-ide-config-domain-top{display:none}

/* ── 中等宽度：收一点列宽，搜索框让位给标题 ─────────────────────────── */
@media (max-width:980px){
.dsh-ide-config-page{--dsh-ide-nav-width:208px;--dsh-ide-gap:28px}
.dsh-ide-config-search{flex-basis:280px}
}

/* ── 窄窗口：页头两行，左侧分类折成一行可横滑，设置行上下排列 ─────────── */
@media (max-width:840px){
.dsh-ide-config-page{--dsh-ide-pad-x:18px}
.dsh-ide-config-topbar{flex-wrap:wrap;align-items:center;column-gap:16px;row-gap:12px;padding-bottom:12px}
.dsh-ide-config-titlebar{order:1}
.dsh-ide-config-title{font-size:20px;line-height:28px}
.dsh-ide-config-topbar-tools{display:contents}
.dsh-ide-config-search{order:2;flex:1 1 100%;min-width:0}
.dsh-ide-config-search-input{height:36px}
.dsh-ide-config-body{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr);row-gap:0}
.dsh-ide-config-nav{flex-direction:row;align-items:center;gap:10px;padding:8px 0;overflow-x:auto;overflow-y:hidden;border-bottom:.5px solid var(--dsh-ide-hairline-soft);scrollbar-width:none}
.dsh-ide-config-nav::-webkit-scrollbar{display:none}
.dsh-ide-config-nav-group{flex:none;flex-direction:row;align-items:center;gap:2px}
.dsh-ide-config-nav-group + .dsh-ide-config-nav-group{margin-top:0;margin-left:2px;padding-top:0;padding-left:10px;border-top:0;border-left:.5px solid var(--dsh-ide-hairline)}
.dsh-ide-config-nav-group-toggle{flex:none;width:auto;height:28px;padding:0 4px;font-size:10.5px;white-space:nowrap}
.dsh-ide-config-nav-group-title{font-size:10.5px;white-space:nowrap}
.dsh-ide-config-nav-list{flex:none;flex-direction:row;align-items:center;gap:2px;margin:0;padding:0}
.dsh-ide-config-nav-entry{flex:none;flex-direction:row;align-items:center}
.dsh-ide-config-nav-row{flex:none;height:28px;padding-left:0}
.dsh-ide-config-nav-toggle,.dsh-ide-config-nav-toggle-placeholder{display:none}
.dsh-ide-config-nav-item{flex:none;width:auto;height:28px;padding:0 10px;font-size:12.5px}
.dsh-ide-config-tutorial{flex:none;width:auto;height:28px;margin:0 0 0 2px;padding:0 8px 0 4px;border-radius:7px;font-size:12.5px;white-space:nowrap}
.dsh-ide-config-nav-group + .dsh-ide-config-tutorial::before{display:none}
.dsh-ide-config-tutorial-icon{width:20px;margin-right:4px}
.dsh-ide-config-tutorial + .dsh-ide-config-nav-group{margin-left:2px;padding-left:10px;border-left:.5px solid var(--dsw-alias-border-l2)}
/* 窄屏只保留域作为横向分类；可配置节在右侧按标题纵向展开，避免一行里挤两组导航。 */
.dsh-ide-config-nav-sections{display:none}
.dsh-ide-config-domain{padding-bottom:48px}
.dsh-ide-config-domain-top{padding-top:18px}
.dsh-ide-config-domain-head{padding-bottom:14px}
.dsh-ide-config-domain-title{font-size:21px;line-height:28px}
.dsh-ide-config-domain-desc{font-size:12.5px;line-height:19px}
.dsh-ide-config-domain-content{padding-top:18px}
.dsh-ide-config-section + .dsh-ide-config-section{margin-top:22px;padding-top:20px}
.dsh-ide-config-section-head{flex-direction:column;gap:8px;margin-bottom:12px}
.dsh-ide-config-section-reset{align-self:flex-start;margin-left:-7px}
.dsh-ide-config-row{grid-template-columns:minmax(0,1fr);row-gap:10px;padding:14px}
.dsh-ide-config-row-control{justify-content:flex-start}
.dsh-ide-config-input,.dsh-ide-config-select{max-width:none;width:100%}
.dsh-ide-config-number{width:100%}
.dsh-ide-config-readonly-value{max-width:none;text-align:left}
.dsh-ide-config-secret{flex-wrap:wrap;justify-content:flex-start}
.dsh-ide-config-secret .dsh-ide-config-input{flex:1 1 160px}
.dsh-ide-config-search-results{padding-top:16px}
.dsh-ide-config-home{padding-bottom:16px}
}

/* ── 侧栏底部 DSH Remote 下载入口（基础包自有，不依赖 dsh-remote） ───────── */
.dsh-ide-config-sidebar-promo-root { flex: none; width: 100%; min-width: 0; }
.dsh-ide-config-sidebar-promo {
  position: relative;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  margin: 8px 0 2px;
  padding: 7px 7px 7px 8px;
  overflow: hidden;
  border: .5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background:
    radial-gradient(120px 60px at 0% 50%, color-mix(in srgb, var(--dsw-alias-state-business-primary) 11%, transparent), transparent 78%),
    linear-gradient(105deg, color-mix(in srgb, var(--dsw-alias-state-business-primary) 5%, var(--dsw-alias-bg-layer-1)) 0%, var(--dsw-alias-bg-layer-1) 100%);
  box-shadow: var(--dsw-shadow-lv1);
  transition: border-color .16s ease, box-shadow .16s ease;
}
.dsh-ide-config-sidebar-promo:hover { border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, var(--dsw-alias-border-l2)); box-shadow: var(--dsw-shadow-lv2); }
.dsh-ide-config-sidebar-promo-top { display: flex; align-items: center; gap: 2px; min-width: 0; }
.dsh-ide-config-sidebar-promo-link {
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  gap: 9px;
  min-width: 0;
  padding: 2px 0;
  border-radius: var(--dsw-radius-sm);
  color: inherit;
  text-decoration: none;
}
.dsh-ide-config-sidebar-promo-link:focus-visible,
.dsh-ide-config-sidebar-promo-more:focus-visible,
.dsh-ide-config-sidebar-promo-rail:focus-visible,
.dsh-ide-config-sidebar-promo-panel-snooze:focus-visible,
.dsh-ide-config-sidebar-promo-panel-close:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.dsh-ide-config-sidebar-promo-icon {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  flex: none;
  border: .5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, var(--dsw-alias-border-l2));
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: var(--dsw-shadow-lv1);
}
.dsh-ide-config-sidebar-promo-copy { display: flex; flex: 1 1 auto; flex-direction: column; min-width: 0; gap: 1px; }
.dsh-ide-config-sidebar-promo-name { min-width: 0; overflow: hidden; font-size: 12.5px; font-weight: 600; line-height: 17px; letter-spacing: -.005em; color: var(--dsw-alias-label-primary); text-overflow: ellipsis; white-space: nowrap; }
.dsh-ide-config-sidebar-promo-sub { display: inline-flex; align-items: center; gap: 3px; min-width: 0; overflow: hidden; color: var(--dsw-alias-state-business-primary); font-size: 11px; font-weight: 500; line-height: 16px; text-overflow: ellipsis; white-space: nowrap; }
.dsh-ide-config-sidebar-promo-sub svg { flex: none; }
.dsh-ide-config-sidebar-promo-more {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  transition: background-color .14s ease, color .14s ease;
}
.dsh-ide-config-sidebar-promo-more:hover,
.dsh-ide-config-sidebar-promo-more[aria-expanded=true] { background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-label-primary); }
.dsh-ide-config-sidebar-promo-rail {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  flex: none;
  margin: 0;
  border: .5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 22%, var(--dsw-alias-border-l2));
  border-radius: 50%;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 8%, var(--dsw-alias-bg-layer-1));
  text-decoration: none;
  transition: background-color .14s ease, border-color .14s ease;
}
.dsh-ide-config-sidebar-promo-rail:hover { background: var(--dsw-alias-interactive-bg-hover); border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 36%, var(--dsw-alias-border-l2)); }

/* 下载入口设置弹层（fixed + portal 到 body：侧栏 overflow 会裁剪浮层，也防工作台压住）。 */
.dsh-ide-config-sidebar-promo-backdrop { position: fixed; inset: 0; z-index: 60; background: transparent; }
.dsh-ide-config-sidebar-promo-panel {
  position: fixed;
  z-index: 61;
  box-sizing: border-box;
  padding: 16px 16px 13px;
  border: .5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family);
  font-size: 13px;
  line-height: 20px;
  box-shadow: var(--dsw-elevation-prominent);
}
.dsh-ide-config-sidebar-promo-panel-head { display: flex; align-items: flex-start; gap: 10px; min-width: 0; }
.dsh-ide-config-sidebar-promo-panel-mark { display: grid; place-items: center; width: 34px; height: 34px; flex: none; border-radius: var(--dsw-radius-sm); background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, var(--dsw-alias-bg-layer-2)); }
.dsh-ide-config-sidebar-promo-panel-copy { min-width: 0; }
.dsh-ide-config-sidebar-promo-panel-copy h2 { margin: 0; font-size: 14px; font-weight: 600; line-height: 20px; letter-spacing: -.01em; color: var(--dsw-alias-label-primary); }
.dsh-ide-config-sidebar-promo-panel-copy p { margin: 3px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dsh-ide-config-sidebar-promo-panel-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; margin-top: 14px; padding: 11px 12px; border: .5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); }
.dsh-ide-config-sidebar-promo-panel-rowmain { min-width: 0; }
.dsh-ide-config-sidebar-promo-panel-label { display: block; font-size: 12.5px; font-weight: 500; line-height: 19px; color: var(--dsw-alias-label-primary); }
.dsh-ide-config-sidebar-promo-panel-rowmain p { margin: 2px 0 0; font-size: 11.5px; line-height: 17px; color: var(--dsw-alias-label-secondary); }
.dsh-ide-config-sidebar-promo-panel-note { margin: 9px 0 0; font-size: 11.5px; line-height: 17px; color: var(--dsw-alias-label-secondary); }
.dsh-ide-config-sidebar-promo-panel-foot { display: flex; align-items: center; gap: 6px; margin-top: 12px; }
.dsh-ide-config-sidebar-promo-panel-snooze { height: 30px; padding: 0 9px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; font-weight: 500; cursor: pointer; transition: background-color .14s ease, color .14s ease; }
.dsh-ide-config-sidebar-promo-panel-snooze:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-ide-config-sidebar-promo-panel-close { height: 30px; margin-left: auto; padding: 0 11px; border: .5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; font-weight: 500; cursor: pointer; transition: background-color .14s ease; }
.dsh-ide-config-sidebar-promo-panel-close:hover { background: var(--dsw-alias-interactive-bg-hover); }

/* ── 「开源与客户端」：深色 GitHub 开源卡 + 浅色 DSH Remote 客户端卡 ──────── */
.dsh-ide-config-community { display: flex; flex-direction: column; min-width: 0; margin-top: 26px; container-type: inline-size; container-name: dsh-ide-config-community; }
.dsh-ide-config-community-title { margin: 0; font-size: 15px; font-weight: 600; line-height: 22px; letter-spacing: -.01em; color: var(--dsw-alias-label-primary); }
.dsh-ide-config-community-grid { display: grid; grid-template-columns: minmax(0, 1.42fr) minmax(252px, 1fr); gap: 12px; align-items: stretch; min-width: 0; margin-top: 12px; }

.dsh-ide-config-github {
  position: relative;
  isolation: isolate;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
  min-height: 200px;
  padding: 18px 20px 16px;
  overflow: hidden;
  border: 1px solid var(--dsw-static-neutral-bluish-800);
  border-radius: var(--dsw-radius-md);
  background:
    radial-gradient(360px 200px at 100% 0%, color-mix(in srgb, var(--dsw-static-deepseek-400) 22%, transparent), transparent 70%),
    linear-gradient(145deg, var(--dsw-static-neutral-bluish-1000) 0%, var(--dsw-static-neutral-bluish-950) 100%);
  color: var(--dsw-static-neutral-bluish-50);
  box-shadow: var(--dsw-shadow-lv1);
  transition: border-color .18s ease, box-shadow .18s ease;
}
.dsh-ide-config-github:hover { border-color: var(--dsw-static-neutral-bluish-750); box-shadow: var(--dsw-shadow-lv2); }
.dsh-ide-config-github-watermark { position: absolute; z-index: -1; right: -18px; top: -20px; width: 148px; height: 148px; color: var(--dsw-static-neutral-bluish-500); opacity: .22; pointer-events: none; }
.dsh-ide-config-github-top { display: flex; align-items: center; gap: 8px; min-width: 0; }
.dsh-ide-config-github-mark { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; flex: none; border: 1px solid color-mix(in srgb, var(--dsw-static-neutral-bluish-50) 16%, transparent); border-radius: var(--dsw-radius-sm); background: color-mix(in srgb, var(--dsw-static-neutral-bluish-50) 7%, transparent); color: var(--dsw-static-neutral-bluish-50); }
.dsh-ide-config-github-repo { min-width: 0; overflow: hidden; font-family: var(--dsh-ide-mono); font-size: 11.5px; line-height: 18px; letter-spacing: -.01em; color: var(--dsw-static-neutral-bluish-300); text-overflow: ellipsis; white-space: nowrap; }
.dsh-ide-config-github-license { display: inline-flex; align-items: center; height: 19px; flex: none; margin-left: auto; padding: 0 7px; border: 1px solid var(--dsw-static-neutral-bluish-800); border-radius: 999px; background: var(--dsw-static-neutral-bluish-900); color: var(--dsw-static-neutral-bluish-400); font-family: var(--dsh-ide-mono); font-size: 9.5px; font-weight: 600; line-height: 19px; letter-spacing: .04em; }
.dsh-ide-config-github-body { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.dsh-ide-config-github-title { margin: 0; font-size: 17px; font-weight: 600; line-height: 24px; letter-spacing: -.02em; color: var(--dsw-static-neutral-bluish-50); text-wrap: balance; }
.dsh-ide-config-github-desc { margin: 0; max-width: 48ch; font-size: 12px; line-height: 19px; color: var(--dsw-static-neutral-bluish-400); overflow-wrap: anywhere; }
.dsh-ide-config-github-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px; min-width: 0; margin-top: 2px; }
.dsh-ide-config-github-star { display: inline-flex; align-items: center; justify-content: center; gap: 6px; box-sizing: border-box; height: 34px; padding: 0 13px 0 11px; border-radius: var(--dsw-radius-sm); background: var(--dsw-static-neutral-bluish-50); color: var(--dsw-static-neutral-bluish-1000); font-size: 12px; font-weight: 600; line-height: 1; text-decoration: none; white-space: nowrap; box-shadow: var(--dsw-shadow-lv1); transition: background-color .16s ease, transform .16s ease, box-shadow .16s ease; }
.dsh-ide-config-github-star svg { flex: none; color: var(--dsw-static-amber-500); }
.dsh-ide-config-github-star:hover { background: var(--dsw-static-neutral-bluish-00); transform: translateY(-1px); box-shadow: var(--dsw-shadow-lv2); }
.dsh-ide-config-github-star:active { transform: translateY(0); }
.dsh-ide-config-github-star:focus-visible, .dsh-ide-config-github-source:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dsh-ide-config-github-source { display: inline-flex; align-items: center; gap: 4px; min-width: 0; height: 30px; padding: 0 4px; border-radius: 6px; color: var(--dsw-static-neutral-bluish-300); font-size: 12px; font-weight: 500; line-height: 18px; text-decoration: none; white-space: nowrap; transition: color .16s ease, background-color .16s ease; }
.dsh-ide-config-github-source:hover { color: var(--dsw-static-neutral-bluish-00); background: color-mix(in srgb, var(--dsw-static-neutral-bluish-50) 9%, transparent); }

.dsh-ide-config-client-card { box-sizing: border-box; display: flex; flex-direction: column; min-width: 0; padding: 16px 16px 13px; border: .5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: linear-gradient(155deg, color-mix(in srgb, var(--dsw-alias-state-business-primary) 5%, var(--dsw-alias-bg-layer-1)) 0%, var(--dsw-alias-bg-layer-1) 55%); box-shadow: var(--dsw-shadow-lv1); }
.dsh-ide-config-client-head { display: flex; align-items: center; gap: 10px; min-width: 0; }
.dsh-ide-config-client-icon { display: grid; place-items: center; width: 38px; height: 38px; flex: none; border: .5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, var(--dsw-alias-border-l2)); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); box-shadow: var(--dsw-shadow-lv1); }
.dsh-ide-config-client-copy { display: flex; flex: 1 1 auto; flex-direction: column; gap: 1px; min-width: 0; }
.dsh-ide-config-client-title { margin: 0; font-size: 13.5px; font-weight: 600; line-height: 20px; letter-spacing: -.01em; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dsh-ide-config-client-tagline { margin: 0; font-size: 11.5px; line-height: 17px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dsh-ide-config-client-hint { margin: 12px 0 0; max-width: 56ch; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dsh-ide-config-client-foot { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px 10px; min-width: 0; margin-top: auto; padding-top: 13px; }
.dsh-ide-config-client-download { display: inline-flex; align-items: center; gap: 5px; min-width: 0; height: 28px; margin-left: -7px; padding: 0 7px; border-radius: 7px; color: var(--dsh-ide-accent-ink); font-size: 12px; font-weight: 500; line-height: 18px; text-decoration: none; white-space: nowrap; transition: background-color .14s ease, color .14s ease; }
.dsh-ide-config-client-download:hover { background: var(--dsh-ide-accent-wash); color: var(--dsh-ide-accent-ink); }
.dsh-ide-config-client-download:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.dsh-ide-config-client-download svg { flex: none; }
.dsh-ide-config-client-download svg:last-child { opacity: .65; }
.dsh-ide-config-client-state { display: inline-flex; align-items: center; gap: 5px; flex: none; font-size: 11.5px; line-height: 18px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dsh-ide-config-client-state-dot { width: 6px; height: 6px; flex: none; border-radius: 50%; background: var(--dsw-alias-label-tertiary); }
.dsh-ide-config-client-card[data-state=shown] .dsh-ide-config-client-state-dot { background: var(--dsw-alias-state-success-primary); }
.dsh-ide-config-client-card[data-state=snoozed] .dsh-ide-config-client-state-dot { background: var(--dsw-alias-state-warn-primary); }
@container dsh-ide-config-community (max-width: 660px) {
  .dsh-ide-config-community-grid { grid-template-columns: minmax(0, 1fr); }
  .dsh-ide-config-github { min-height: 0; }
}

@media (prefers-reduced-motion:reduce){
.dsh-ide-config-search-input,.dsh-ide-config-search-clear,.dsh-ide-config-nav-group-toggle,.dsh-ide-config-nav-row,.dsh-ide-config-nav-toggle,.dsh-ide-config-nav-item,.dsh-ide-config-nav-section,.dsh-ide-config-nav-chevron,.dsh-ide-config-tutorial,.dsh-ide-config-section-reset,.dsh-ide-config-row-reset,.dsh-ide-config-retry,.dsh-ide-config-input,.dsh-ide-config-select,.dsh-ide-config-switch,.dsh-ide-config-switch::after,.dsh-ide-config-search-hit,.dsh-ide-config-search-hit-arrow,.dsh-ide-config-sidebar-promo,.dsh-ide-config-sidebar-promo-more,.dsh-ide-config-sidebar-promo-rail,.dsh-ide-config-sidebar-promo-panel-snooze,.dsh-ide-config-sidebar-promo-panel-close,.dsh-ide-config-github,.dsh-ide-config-github-star,.dsh-ide-config-github-source,.dsh-ide-config-client-download{transition:none}
}
`

/**
 * 注入样式（幂等）。
 *
 * 本仓库的统一写法是"按 id 幂等 + 返回卸载函数"，交给 `ctx.effect` 管生命周期。
 *
 * @returns 卸载函数（移除样式元素）。
 */
export function installStyles(): () => void {
  if (typeof document === 'undefined') return () => undefined
  const existing = document.getElementById(STYLE_ID)
  if (existing !== null) return () => undefined
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = CSS
  document.head.append(style)
  return () => {
    style.remove()
  }
}
