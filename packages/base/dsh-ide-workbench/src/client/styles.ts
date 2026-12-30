/**
 * 工作台的样式。
 *
 * ## 只写令牌，不写颜色
 *
 * 皮肤契约（根仓库 `test/design-tokens.test.mjs`）要求所有颜色来自
 * `--dsw-alias-*` / `--dsw-font-*`。硬编码一个 `#1e1e1e` 就会在浅色主题下变成
 * 一块黑斑。
 *
 * ## 关键的两条几何规则
 *
 * 1. **中心列挤压**：中心列的 `margin-bottom` 由 JS 直接写内联样式（高度拖动时
 *    每帧都会变，不能走根上的 CSS 变量 —— 那要重算整棵树）。只挤高度、不写宽度
 *    —— 宽度由宿主管。
 * 2. **面板定位**：`left`/`right` 由 JS **直接写内联样式**（见 `Workbench.tsx`），
 *    这里只给初值和过渡。别在这里写死 `left: 0`，那会盖住内联样式吗？不会
 *    （内联优先级更高），但会让人误以为面板是全宽的。
 */

/** 样式元素 id。 */
const STYLE_ID = 'dsh-devtools-workbench-style'

/** 全部 CSS。 */
export const ALL_CSS = `
/* ─────────────────────── body 层固定宿主 ─────────────────────── */
.dsh-wb-host {
  position: fixed; inset: 0; height: 100vh;
  /* 25：> AppFrame overlay(20)，< 宿主动态插件面板(30)，< DSH 浮层(100+) */
  z-index: 25;
  /* ★ 这一层盖住整个视口，不关掉指针事件的话下面全都点不到。 */
  pointer-events: none;
  overflow: clip;
  font-family: var(--dsw-font-family);
}

/* ─────────────────────── 中心列挤压（只挤高度） ─────────────────────── */
/* 两个选择器：优先 #root 里的（正常情况下都在），再留一条**不带 #root** 的兜底 ——
   定位逻辑（findCenterColumn）的最后一个锚点也不带 #root，两者必须对得上：
   对不上就会变成"变量写了但没人消费"，面板盖住会话而不是挤压它。
   ⚠️ 这个文件是一个大模板字符串，**注释里绝对不能出现反引号** —— 出现一个就把
   字符串提前闭合，后面整段变成 TS 语法错误。 */
#root [data-dsh-center-col],
[data-dsh-center-col] {
  min-height: 0;
  overflow-wrap: anywhere;
}

/* ─────────────────────── 面板 ─────────────────────── */
.dsh-wb-panel {
  position: absolute; bottom: 0;
  /* left/right 由 JS 每帧直接写内联样式；这里的初值是"定位还没算出来"时的兜底。 */
  left: 0; right: 0;
  /* 初始兜底；真实高度由 JS 写 inline style（不走根上的 CSS 变量，见 geometry.ts）。 */
  height: 260px;
  min-height: 0;
  display: flex; flex-direction: column;
  pointer-events: auto;
  /* 40：盖住宿主右栏（它自己的 z-index 更低），但仍低于 DSH 浮层。 */
  z-index: 40;
  background: var(--dsw-alias-bg-layer-1);
  border-top: 1px solid var(--dsw-alias-border-l2);
  box-shadow: 0 -2px 10px var(--dsw-alias-bg-overlay);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
}

/* 顶部 8px 拖动条：命中区比视觉线宽，好抓。 */
.dsh-wb-resizer {
  flex: none; height: 8px; cursor: ns-resize;
  background: transparent;
  touch-action: none;
}
.dsh-wb-resizer:hover { background: var(--dsw-alias-interactive-bg-hover); }

.dsh-wb-tabs {
  flex: none; display: flex; align-items: center; gap: 2px;
  padding: 0 8px 0 4px; height: 28px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
  overflow-x: auto;
}
/*
 * 页签 = **主体按钮 + 一颗 ×**（VS Code 那种）。
 *
 * 外层 span 只负责"图标 + 文字 + ×"的整体底色和圆角，里面的 button 才是可点的
 * tab 本体；× 单独一颗按钮，所以它有自己的命中区和 hover 态，不会误触到"切页签"。
 * （★ 这个文件整块是一个模板字符串 —— CSS 注释里**绝不能**出现反引号，踩过四次了。）
 */
.dsh-wb-tab {
  flex: none;
  display: inline-flex; align-items: center;
  height: 22px; padding: 0 2px 0 0; border-radius: 5px;
  border: 1px solid transparent; background: transparent;
  color: var(--dsw-alias-label-secondary);
}
.dsh-wb-tab:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-wb-tab.is-active {
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-border-l3);
}
.dsh-wb-tab-main {
  display: inline-flex; align-items: center; gap: 5px;
  height: 100%; padding: 0 4px 0 9px;
  border: 0; background: transparent; cursor: pointer;
  color: inherit; font-size: 12px; font-family: var(--dsw-font-family);
  white-space: nowrap;
}
.dsh-wb-tab-icon { display: inline-flex; flex: none; opacity: .85; }
/* 右栏「IDE」页签标题里的品牌标：固定渐变，不能被页签条压扁（和 FilesTitle 的
   flex: none 同一条度量）。 */
.dsh-wb-brand-tab-icon { flex: none; }
.dsh-wb-tab-label { line-height: 1; }
/*
 * 页签状态点（二轮票 03）：窗口**不是当前页签**但有后台活动时的一颗小点。
 * 运行中 = 成功色、失败 = 错误色；不加动画、不抢注意力（它不是通知系统）。
 */
.dsh-wb-tab-status {
  flex: none; width: 6px; height: 6px; border-radius: 50%;
  background: var(--dsw-alias-state-success-primary);
}
.dsh-wb-tab-status[data-wb-tab-status="failed"] { background: var(--dsw-alias-state-error-primary); }
/* 没有 × 的页签（只剩一个的终端）补回右侧内边距，不然文字贴着边。 */
.dsh-wb-tab:not(:has(.dsh-wb-tab-close)) { padding-right: 9px; }
.dsh-wb-tab-close {
  display: inline-flex; align-items: center; justify-content: center;
  flex: none; width: 18px; height: 18px; margin-right: 3px;
  padding: 0; border: 0; border-radius: 4px;
  background: transparent; cursor: pointer;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-wb-tab-close:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}

/*
 * 页签条里、**跟在页签后面**的那颗「＋」：把其他面板加载进来。
 * 不是右上角那颗 —— 右上角是面板自己的动作位（全屏 / 关闭）。
 */
.dsh-wb-tab-add {
  flex: none; display: inline-flex; align-items: center; justify-content: center;
  width: 22px; height: 22px; margin-left: 2px; padding: 0;
  border: 1px solid transparent; border-radius: 5px;
  background: transparent; cursor: pointer;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-wb-tab-add:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-wb-tab-add svg { display: block; }

/*
 * 面板右端的动作组：全屏 / 关闭。
 * 位置照 VS Code 的面板右上角。
 */
.dsh-wb-actions { flex: none; display: inline-flex; align-items: center; gap: 2px; margin-left: 4px; }
/* 分裂按钮：两颗按钮共用一个圆角外框，中间一条分隔线。 */
.dsh-wb-split {
  display: inline-flex; align-items: center;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 5px;
  overflow: hidden;
}
.dsh-wb-split .dsh-wb-icon-btn { border-radius: 0; }
.dsh-wb-split .dsh-wb-icon-btn.is-caret { border-left: 1px solid var(--dsw-alias-border-l2); width: 18px; }
/* 只有图标的方形按钮。 */
.dsh-wb-icon-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 24px; height: 22px; padding: 0;
  border: 0; border-radius: 5px; background: transparent; cursor: pointer;
  color: var(--dsw-alias-label-secondary);
}
.dsh-wb-icon-btn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
/* 开关的"开着"态（终端列表）：只染字色，不加底色 —— 底色留给 hover，
   两者叠在一起会让人分不清"鼠标在上面"还是"它是开着的"。 */
.dsh-wb-icon-btn[data-wb-term-list-toggle][aria-pressed="true"] { color: var(--dsw-alias-brand-primary); }
.dsh-wb-icon-btn svg { display: block; }

.dsh-wb-body { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
/* 所有页签**常驻挂载**，非当前的用 display:none —— 这样终端不会因为切页签而重建。 */
.dsh-wb-pane { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }

/* ─────────────────────── 终端 ─────────────────────── */
.dsh-wb-terminal { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
/* 终端**临时**状态行：只在"还没连上 / 连上但不可写"时出现。
   连上以后这一行整个不渲染 —— 面板只有 200 多像素，一行常驻工具条就是白吃屏幕。
   （参考实现 DSH-better-sidebar 的 TerminalView 同款做法。） */
.dsh-wb-terminal-status {
  flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
  padding: 4px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
}
.dsh-wb-terminal-body {
  flex: 1 1 auto; min-height: 0; overflow: hidden;
  /* ★ 主题桥：xterm 读的是**这个容器**的计算样式（getComputedStyle），
     所以背景/前景必须真的落在这里，而不是只写在 .xterm 上。 */
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  padding: 4px 6px;
}
/* xterm 的 viewport 背景默认是它自己的主题色，这里跟着令牌走。 */
.dsh-wb-terminal-body .xterm-viewport { background: var(--dsw-alias-bg-base) !important; }

.dsh-wb-status { color: var(--dsw-alias-label-secondary); }
.dsh-wb-status[data-phase="failed"] { color: var(--dsw-alias-state-error-primary); }
.dsh-wb-status[data-phase="connected"] { color: var(--dsw-alias-state-success-primary); }
.dsh-wb-status[data-phase="disconnected"],
.dsh-wb-status[data-phase="closed"] { color: var(--dsw-alias-state-warn-primary); }

/* 页签条右侧的动作组。 */
.dsh-wb-tab-actions { flex: none; display: inline-flex; align-items: center; gap: 4px; }

/* 新建页签菜单：面板的直接子节点，浮在页签条下方。
   放在页签条里会被它的 overflow-x:auto 裁掉（见 Workbench.tsx 的注释）。 */
.dsh-wb-menu {
  /* left 由组件在打开那一刻量出来（对齐「＋」按钮），见 Workbench.tsx。 */
  position: absolute; top: 34px; z-index: 5;
  display: flex; flex-direction: column; gap: 1px; min-width: 190px;
  /* ★ 必须 border-box：min-width 是**内容**宽度的话，加上 padding/border 之后
     实际是 202px，而组件按 198px 留的余量 —— 菜单会从右边缘溢出去 4px（实测过）。 */
  box-sizing: border-box;
  padding: 5px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: 0 6px 18px var(--dsw-alias-bg-overlay);
}
.dsh-wb-menu-head {
  padding: 5px 8px 3px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px; letter-spacing: .04em;
}
.dsh-wb-menu-item {
  display: flex; align-items: center; gap: 8px;
  cursor: pointer; text-align: left;
  padding: 5px 8px; border-radius: 5px; border: 0; background: transparent;
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family); font-size: 12px;
}
.dsh-wb-menu-item:hover { background: var(--dsw-alias-interactive-bg-hover); }
/* 二级项（某个具体 shell）：缩进到和上一级的文字对齐。 */
.dsh-wb-menu-item.is-sub { padding-left: 26px; color: var(--dsw-alias-label-secondary); }
.dsh-wb-menu-icon {
  display: inline-flex; flex: none; width: 14px; height: 14px;
  align-items: center; justify-content: center;
  color: var(--dsw-alias-label-tertiary);
}

/* ─────────────────────── 输出 ─────────────────────── */
.dsh-wb-output { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.dsh-wb-output-bar {
  flex: none; display: flex; align-items: center; gap: 8px;
  padding: 4px 8px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
}
.dsh-wb-output-list {
  flex: 1 1 auto; min-height: 0; overflow: auto;
  margin: 0; padding: 4px 0; list-style: none;
  font-family: var(--dsw-font-family);
}
.dsh-wb-output-row {
  display: flex; align-items: baseline; gap: 8px;
  padding: 1px 8px;
  white-space: pre-wrap; word-break: break-word;
}
.dsh-wb-output-row[data-level="warn"] .dsh-wb-output-text { color: var(--dsw-alias-state-warn-primary); }
.dsh-wb-output-row[data-level="error"] .dsh-wb-output-text { color: var(--dsw-alias-state-error-primary); }
.dsh-wb-output-time { flex: none; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.dsh-wb-output-source { flex: none; color: var(--dsw-alias-label-primary-bluish); }
.dsh-wb-output-text { color: var(--dsw-alias-label-secondary); }

/* ─────────────────────── 小件 ─────────────────────── */
.dsh-wb-input {
  flex: 1 1 auto; min-width: 80px;
  padding: 2px 6px; border-radius: 4px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family); font-size: 12px;
}
.dsh-wb-btn {
  flex: none; cursor: pointer;
  padding: 2px 8px; border-radius: 4px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family); font-size: 12px;
}
.dsh-wb-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }
/* 只有图标的按钮：正方形，字形居中。 */
.dsh-wb-btn.is-icon {
  display: inline-flex; align-items: center; justify-content: center;
  width: 24px; height: 22px; padding: 0;
}
.dsh-wb-btn.is-icon svg { display: block; }
.dsh-wb-btn.is-danger { color: var(--dsw-alias-state-error-primary); }
.dsh-wb-btn.is-danger:hover { background: var(--dsw-alias-interactive-bg-hover-danger); }
.dsh-wb-spacer { flex: 1 1 auto; }

/*
 * 终端视图 = **左边屏幕 + 右边终端实例列表**（VS Code
 * terminal.integrated.tabs.location 设成 right）。
 *
 * 为什么实例列表要单独占一列、而不是摊在顶部页签条里：顶部是**视图**（终端 / 输出 /
 * Git…），每种只有一个；终端**实例**可以有几十个。混在一层的话，多开几个终端就把
 * 视图挤没了。分列之后"视图固定、实例可增"两件事各归各位。
 */
.dsh-wb-view { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: row; }
.dsh-wb-stage { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; }
.dsh-wb-term-list {
  /* 宽度由 JS 直接写内联样式（拖动时每帧写、松手落库）；这里是初值。 */
  flex: none; width: 168px; min-height: 0;
  display: flex; flex-direction: column;
  background: var(--dsw-alias-bg-layer-2);
  overflow-y: auto;
}
/*
 * 竖向拖动条（终端列表的左边缘）。
 *
 * ★ 它自己就是**分界线**：用户反馈"左边命令行和右边的切换终端标签区域分界线不太清楚"。
 *   所以这里画一条实心细线（不是靠列表的 border-left），hover / 拖动时加粗变色 ——
 *   既看得见，又看得出来"这里可以拖"。
 *
 * 用负 margin 让它**压在**两边之上：命中区 7px，但视觉上只占 1px 的线。
 */
.dsh-wb-col-resizer {
  flex: none; width: 7px; margin-left: -3px; margin-right: -3px;
  position: relative; z-index: 1;
  cursor: col-resize;
  background: transparent;
}
/* 静止时就是一条**看得见**的分界线：separator-primary 太淡了（用户反馈"不清楚"），
   用 border-l3 —— 和选中页签的描边同一个层级。 */
.dsh-wb-col-resizer::after {
  content: ""; position: absolute; top: 0; bottom: 0; left: 3px; width: 1px;
  background: var(--dsw-alias-border-l3);
}
/* 悬停 / 拖动：变粗 + 换成品牌色，一眼看出"这里能拖"。 */
.dsh-wb-col-resizer:hover::after,
.dsh-wb-col-resizer:active::after {
  left: 2px; width: 3px; border-radius: 1px;
  background: var(--dsw-alias-brand-primary);
}
/* 终端实例行：和顶部页签同样的"主体按钮 + 一颗 ×"结构。 */
.dsh-wb-term-item {
  flex: none; display: flex; align-items: center;
  height: 24px; padding: 0 2px 0 0;
  color: var(--dsw-alias-label-secondary);
}
.dsh-wb-term-item:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-wb-term-item.is-active { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
.dsh-wb-term-item-main {
  flex: 1 1 auto; min-width: 0;
  display: inline-flex; align-items: center; gap: 6px;
  height: 100%; padding: 0 2px 0 9px;
  border: 0; background: transparent; cursor: pointer;
  color: inherit; font-size: 12px; font-family: var(--dsw-font-family);
}
.dsh-wb-term-item-icon { display: inline-flex; flex: none; opacity: .85; }
.dsh-wb-term-item-label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; }
.dsh-wb-term-item-close {
  display: inline-flex; align-items: center; justify-content: center;
  flex: none; width: 18px; height: 18px; margin-right: 3px; padding: 0;
  border: 0; border-radius: 4px; background: transparent; cursor: pointer;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-wb-term-item-close:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-wb-term-item:not(:has(.dsh-wb-term-item-close)) .dsh-wb-term-item-main { padding-right: 9px; }

/* 终端列表表头的菜单贴着右边缘，往左收一点。 */
.dsh-wb-menu.is-terminal { min-width: 168px; }

/* 全屏时不画拖动条（那时高度由中心列决定，拖了也没意义）。 */
.dsh-wb-panel.is-maximized .dsh-wb-resizer { display: none; }
.dsh-wb-muted { color: var(--dsw-alias-label-tertiary); }
.dsh-wb-strong { color: var(--dsw-alias-label-primary); font-weight: 600; }
.dsh-wb-empty {
  flex: 1 1 auto; display: flex; flex-direction: column;
  align-items: center; justify-content: center; gap: 6px;
  padding: 16px; text-align: center;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-wb-banner {
  flex: none; margin: 0; padding: 4px 8px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
}
.dsh-wb-banner.is-error { color: var(--dsw-alias-state-error-primary); }

/* 会话标题栏上的开关。 */
/* 会话标题栏上的开关。★ 28×28 是**和同槽位的平台按钮对齐**的尺寸
   （平台那边是 28×28 + 16px 图标）；小一圈就会在标题栏里显眼地"陷下去"。 */
.dsh-wb-toggle {
  display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px; border-radius: 6px; cursor: pointer;
  border: 1px solid transparent; background: transparent;
  color: var(--dsw-alias-label-secondary);
}
.dsh-wb-toggle:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-wb-toggle.is-active { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-border-l3); }

/* ─────────────────────── 开发面板（右栏唯一入口） ─────────────────────── */
/*
 * IDEA 式两栏：左边内容、右边一列图标。几何三条铁律：
 *   1. 图标列固定 40px（按钮 32px，够触摸最小目标）；
 *   2. 内容列 min-width: 0 + 高度链，只有内容自己滚；
 *   3. 面板里不放第二个 resizer —— 平台右栏那个是唯一的。
 * 隐藏用 visibility 而不是 display:none：后者会把滚动容器的 scrollTop 清零，
 * 切回文件页时用户的滚动位置就没了。
 */
.dsh-dev-panel {
  /* 两栏 + 底部状态条：内容 / 图标列在第一行，状态条横跨整行。
     grid 比再包一层 flex 少一个 DOM 节点，也让状态条天然贴住面板底边。 */
  display: grid;
  grid-template-columns: minmax(0, 1fr) 40px;
  grid-template-rows: minmax(0, 1fr) auto;
  height: 100%; min-height: 0; min-width: 0;
  overflow: hidden;
  background: var(--dsw-alias-bg-layer-1);
}
.dsh-dev-content {
  grid-column: 1; grid-row: 1;
  flex: 1 1 auto; min-width: 0; min-height: 0;
  display: flex; flex-direction: column;
  overflow: hidden;
}
.dsh-dev-panes {
  position: relative;
  flex: 1 1 auto; min-width: 0; min-height: 0;
  overflow: hidden;
}
.dsh-dev-pane {
  position: absolute; inset: 0;
  display: flex; flex-direction: column;
  min-width: 0; min-height: 0;
  overflow: hidden;
  visibility: hidden; pointer-events: none;
}
.dsh-dev-pane.is-active { visibility: visible; pointer-events: auto; }
.dsh-dev-empty {
  flex: 1 1 auto;
  display: flex; align-items: center; justify-content: center;
  padding: 16px; text-align: center;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
}

/* 图标列（竖向 tablist）。 */
.dsh-dev-rail {
  grid-column: 2; grid-row: 1;
  flex: none;
  width: 40px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-start;
  gap: 4px;
  padding: 6px 0;
  border-left: 1px solid var(--dsw-alias-border-l2);
  /* IDEA 观感：rail 与面板同底色，只靠图标与选中块的**填充底色**分层（票 08） */
  background: var(--dsw-alias-bg-layer-2);
}
/* 32×32 可点区、图标 18px 光学居中；不要方块描边（B7-06） */
.dsh-dev-rail-btn {
  position: relative;
  width: 32px; height: 32px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.dsh-dev-rail-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
/* 选中态 = **整块填充底色** + 品牌色图标（IDEA 式），不带描边、不带任何竖条。
 *
 * ⚠️ 口径变更（票 08，用户决定）：上一批 B7-06 把「描边」改成了「2px 左竖条」，
 * 本批按用户口径**反向**改成整块填充 —— 不要再加回 inset 竖条，也不要改回
 * 方块描边。它刻意比 hover 深一档（hover = interactive-bg-hover）。
 *
 * ★ 为什么用 sidebar-nav-item-active 而不是 bg-layer-3：light 主题里
 *   bg-layer-1/2/3 全是 #fff（rail 底色 layer-2 也是 #fff），填充会白对白**看不见**，
 *   还会让 hover 比选中更明显（与「hover 浅一档」相反）。这个令牌就是平台侧边导航
 *   「选中项」自己的填充（light #ebeef2 / dark #43454a），两套主题都可见，语义也最贴。 */
.dsh-dev-rail-btn.is-active {
  color: var(--dsw-alias-brand-primary);
  background: var(--dsw-specific-sidebar-nav-item-active);
}
/* 选中项 hover：提亮到 hover 档（比选中底色浅一档），图标仍保持品牌色。 */
.dsh-dev-rail-btn.is-active:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-brand-primary);
}
.dsh-dev-rail-btn:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color);
  outline-offset: -2px;
}
.dsh-dev-rail-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  line-height: 0;
}
.dsh-dev-rail-btn svg { display: block; }
@media (prefers-reduced-motion: reduce) {
  .dsh-dev-rail-btn { transition: none; }
}

/* ─────────────────────── 底部工具窗容器（票 04；pass3 票 01 收窄） ───────────────────────
   运行 / 调试 / 构建三个窗口共用的**纯面板容器**。旧骨架的窗口头（槽位名 + 状态
   点）、底部分栏与空态随 pass3 票 01 删除（spec §C）：会话页签 / 工具栏 / 视图页签
   / 空态全部由内容方（runs 的 SessionView）负责，这里只剩容纳与高度链。
   ★ 和这个文件的其他部分一样：整个 CSS 是一个模板字符串，注释里不许出现反引号。 */
.dsh-wb-window { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }

/* 内容区：内容方自己决定纵向结构（会话视图内部再分页签/工具栏/内容）。 */
.dsh-wb-window-body {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}


/* ─────────────────────── 开发面板底部任务状态条 ───────────────────────
   IDEA 式：高度 26px、横跨内容 + 图标列。左侧只在有活时画一条行内进度
   （标签 + 细进度条 + 取消），空闲时留白；右侧是异构状态项 + 语言服务 +
   任务中心入口。弹层向上展开，不改变面板高度。
   ★ 整个 CSS 是一个模板字符串，注释里不许出现反引号。 */
.dsh-task-bar-host {
  grid-column: 1 / -1;
  grid-row: 2;
  min-width: 0;
}
.dsh-task-bar {
  position: relative;
  height: 26px;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 2px;
  /* 状态条是面板的**最后一行**，不是贴上去的另一块工具栏：底色取面板的 chrome
     档（layer-2 —— 亮色与面板同为白，暗色就是图标列那一档），分层只留头上一条
     发丝线。以前是「底色压暗 5%」+「border-l2」两道分层叠在同一个接缝上，而且
     那点灰不在令牌阶梯上（亮色 layer-1/2/3 全是白；暗色正好落在 layer-3，比
     图标列还亮一档），整条读起来像外来的条。发丝线用 darkmode-thin：亮色与
     border-l2 同值，暗色取 6%，不跟底色那一档变化叠成双缝。 */
  border-top: 1px solid var(--dsw-alias-border-l2-darkmode-thin);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 1;
  user-select: none;
}
.dsh-task-bar-left {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 4px;
}
.dsh-task-bar-right {
  flex: none;
  display: flex;
  align-items: center;
  gap: 1px;
}

/* 左侧行内进度：与 IDEA 状态栏里的 Gradle 后台任务同构（标签 + 细进度条 + ×）。 */
.dsh-task-inline {
  flex: 1 1 auto;
  min-width: 0;
  height: 24px;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 4px;
  border-radius: var(--dsw-radius-sm);
}
.dsh-task-inline:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-task-inline-open {
  flex: 0 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.dsh-task-inline-open:focus-visible { outline: 2px solid var(--dsw-focus-ring-color); outline-offset: 1px; border-radius: var(--dsw-radius-sm); }
.dsh-task-inline-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
}
.dsh-task-inline-track {
  flex: 1 1 84px;
  max-width: 260px;
  min-width: 40px;
  height: 3px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-tertiary);
}
.dsh-task-inline-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--dsw-alias-state-business-primary);
  transition: width 240ms ease;
}
.dsh-task-inline-track.is-indeterminate .dsh-task-inline-fill {
  width: 38%;
  animation: dsh-task-inline-slide 1400ms ease-in-out infinite;
}
.dsh-task-inline-cancel {
  flex: none;
  width: 18px;
  height: 18px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}
/* hover 用 interactive-bg-hover，不用 bg-layer-3：亮色下 layer-3 也是白，
   底色跟状态条一样就 hover 不出来了。 */
.dsh-task-inline-cancel:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-task-inline-cancel:focus-visible { outline: 2px solid var(--dsw-focus-ring-color); outline-offset: -1px; }

/* 没有进行中但有失败：一行红色摘要，点开弹层。 */
.dsh-task-bar-failed {
  flex: none;
  height: 22px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0 4px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-state-error-primary);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.dsh-task-bar-failed:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-task-bar-failed:focus-visible { outline: 2px solid var(--dsw-focus-ring-color); outline-offset: -1px; }

/* 右侧每一格：可注册状态项 / 任务中心。图标 14px，整格 24px。 */
.dsh-task-status-item,
.dsh-task-bar-tasks {
  position: relative;
  flex: none;
  height: 24px;
  min-width: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  padding: 0 4px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
}
.dsh-task-status-item:not(button) { cursor: default; }
.dsh-task-bar-tasks,
.dsh-task-status-item[title]:not(span) { cursor: pointer; }
.dsh-task-bar-tasks:hover,
.dsh-task-status-item[title]:not(span):hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-task-bar-tasks:focus-visible,
.dsh-task-status-item:focus-visible { outline: 2px solid var(--dsw-focus-ring-color); outline-offset: -1px; }
.dsh-task-bar-tasks[aria-expanded='true'] {
  background: var(--dsw-specific-sidebar-nav-item-active);
  color: var(--dsw-alias-label-primary);
}
.dsh-task-status-item.is-busy { color: var(--dsw-alias-state-business-primary); }
.dsh-task-status-item.is-error { color: var(--dsw-alias-state-error-primary); }
.dsh-task-status-dot {
  position: absolute;
  right: 2px;
  bottom: 3px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--dsw-alias-state-business-primary);
}
.dsh-task-status-dot.is-busy { animation: dsh-task-pulse 1200ms ease-in-out infinite; }
.dsh-task-status-dot.is-error { background: var(--dsw-alias-state-error-primary); }
.dsh-task-status-badge {
  color: var(--dsw-alias-label-secondary);
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.dsh-task-bar-count {
  min-width: 9px;
  color: var(--dsw-alias-label-secondary);
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.dsh-task-bar-error-dot {
  position: absolute;
  right: 3px;
  bottom: 4px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--dsw-alias-state-error-primary);
}
/* ─────────────────── 底部语言服务图标条与信息弹窗 ───────────────────
   每个已启用语言服务一格（24px）；状态角标与图标同位：变暗无角标 = 已停止，
   绕图标的细弧环 = 启动/安装/索引中，绿点 + 图标变亮 = 就绪，红色错误标记 = 失败。
   弹窗 fixed 定位、由脚本按触发图标位置夹在视口内，不撑开也不裁切面板。 */
.dsh-task-language-strip {
  display: flex;
  align-items: center;
  gap: 1px;
  flex: none;
}
.dsh-task-language-item {
  --dsh-language-indicator-ring: var(--dsw-alias-bg-layer-2);
  position: relative;
  flex: none;
  width: 24px;
  height: 24px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  cursor: pointer;
}
.dsh-task-language-item:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-task-language-item[aria-expanded='true'] {
  background: var(--dsw-specific-sidebar-nav-item-active);
  color: var(--dsw-alias-label-primary);
}
.dsh-task-language-item:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color);
  outline-offset: -1px;
}
.dsh-task-language-glyph {
  width: 16px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  opacity: .6;
  transition: opacity 140ms ease, color 140ms ease;
}
.dsh-task-language-item.is-busy .dsh-task-language-glyph,
.dsh-task-language-item.is-ready .dsh-task-language-glyph {
  opacity: 1;
}
.dsh-task-language-item.is-busy .dsh-task-language-glyph,
.dsh-task-language-item.is-ready .dsh-task-language-glyph {
  color: var(--dsw-alias-label-primary);
}
.dsh-task-language-item.is-error .dsh-task-language-glyph { opacity: .74; }
.dsh-task-language-item.is-blocked .dsh-task-language-glyph { opacity: .35; }
.dsh-task-language-item:hover .dsh-task-language-glyph,
.dsh-task-language-item[aria-expanded='true'] .dsh-task-language-glyph { opacity: 1; }
.dsh-task-language-item.is-blocked:hover .dsh-task-language-glyph,
.dsh-task-language-item.is-blocked[aria-expanded='true'] .dsh-task-language-glyph { opacity: .65; }
/* 进行中：绕图标一圈的细弧线（轨道 + 圆头弧），不再在右下角叠迷你转圈。 */
.dsh-task-language-ring {
  position: absolute;
  inset: 0;
  width: 24px;
  height: 24px;
  pointer-events: none;
  transform-origin: center;
  animation: dsh-task-spin 1000ms linear infinite;
}
.dsh-task-language-ring-track {
  fill: none;
  stroke: color-mix(in oklch, var(--dsw-alias-state-business-primary) 16%, transparent);
  stroke-width: 1.75px;
}
.dsh-task-language-ring-arc {
  fill: none;
  stroke: var(--dsw-alias-state-business-primary);
  stroke-width: 1.75px;
  stroke-linecap: round;
}
.dsh-task-language-item > .dsh-language-indicator {
  position: absolute;
  right: 1px;
  bottom: 1px;
}
.dsh-task-language-item > .dsh-language-indicator.is-success {
  right: 2px;
  bottom: 2px;
}
.dsh-language-indicator {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
}
.dsh-language-indicator.is-spinner {
  width: 11px;
  height: 11px;
  border: 1.5px solid color-mix(in oklch, var(--dsw-alias-state-business-primary) 20%, transparent);
  border-top-color: var(--dsw-alias-state-business-primary);
  border-radius: 50%;
  animation: dsh-task-spin 900ms linear infinite;
}
.dsh-language-indicator.is-success {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-state-success-primary);
  box-shadow: 0 0 0 1.5px var(--dsh-language-indicator-ring);
}
.dsh-language-indicator.is-error {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-label-primary-foreground);
  font-size: 8px;
  font-weight: 700;
  line-height: 1;
  box-shadow: 0 0 0 1.5px var(--dsh-language-indicator-ring);
}
.dsh-language-indicator.is-blocked {
  color: var(--dsw-alias-state-error-primary);
  width: 9px;
  height: 9px;
  box-sizing: border-box;
  border: 1.5px solid currentColor;
  border-radius: 50%;
}

/* 信息弹窗：向上展开的小卡片；内容多时自身滚动，不改变面板高度。
   浏览器里由视图 portal 到 document.body（SSR 回退内联）：留在右栏 tab 节点里
   会被它的层叠上下文困住，z-index 再大也盖不过 body 层的工作台宿主。
   z-index 80 的契约：> 工作台宿主 25 / 面板 40，< DSH 自己的浮层 100+。 */
.dsh-language-popover {
  --dsh-language-indicator-ring: var(--dsw-alias-bg-layer-1);
  position: fixed;
  z-index: 80;
  box-sizing: border-box;
  width: min(320px, calc(100vw - 16px));
  max-height: min(380px, 62vh);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: var(--dsw-elevation-prominent);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 1.45;
  user-select: text;
}
.dsh-language-popover:focus { outline: none; }
.dsh-language-popover:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color);
  outline-offset: 2px;
}
.dsh-language-popover-head {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  margin-bottom: 8px;
}
.dsh-language-popover-glyph {
  flex: none;
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
}
.dsh-language-popover-title {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  line-height: 18px;
  overflow-wrap: anywhere;
}
.dsh-language-state {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  line-height: 18px;
  white-space: nowrap;
}
.dsh-language-state.is-error { color: var(--dsw-alias-state-error-primary); }
.dsh-language-state.is-blocked { color: var(--dsw-alias-state-error-primary); }
.dsh-language-message {
  margin: 0;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.dsh-language-detail {
  margin: 4px 0 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  overflow-wrap: anywhere;
}
.dsh-language-progress {
  height: 4px;
  margin-top: 8px;
  overflow: hidden;
  border-radius: 999px;
  background: color-mix(in oklch, var(--dsw-alias-state-business-primary) 18%, transparent);
}
.dsh-language-progress i {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--dsw-alias-state-business-primary);
}
.dsh-language-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 1px;
}
.dsh-language-action {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.dsh-language-action:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-language-action:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color);
  outline-offset: 1px;
}
.dsh-language-action.is-danger:hover:not(:disabled) {
  color: var(--dsw-alias-state-error-primary);
}
.dsh-language-action.is-active {
  color: var(--dsw-alias-state-error-primary);
  background: color-mix(in oklch, var(--dsw-alias-state-error-primary) 11%, transparent);
}
.dsh-language-action.is-active:hover:not(:disabled) {
  background: color-mix(in oklch, var(--dsw-alias-state-error-primary) 16%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.dsh-language-action:disabled {
  opacity: .55;
  cursor: default;
}
.dsh-language-action-error {
  margin: 8px 0 0;
  color: var(--dsw-alias-state-error-primary);
  font-size: 11.5px;
  line-height: 18px;
  overflow-wrap: anywhere;
}
.dsh-language-failure {
  margin-top: 8px;
  padding: 8px;
  border-radius: 8px;
  background: color-mix(in oklch, var(--dsw-alias-state-error-primary) 8%, var(--dsw-alias-bg-layer-1));
}
.dsh-language-failure-code {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 6px;
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
}
.dsh-language-failure-code code {
  color: var(--dsw-alias-label-primary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.dsh-language-log-details { margin-top: 6px; }
.dsh-language-log-details > summary {
  cursor: pointer;
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
}
.dsh-language-log {
  margin: 6px 0 0;
  padding: 8px;
  max-height: 160px;
  overflow: auto;
  border-radius: 6px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}
.dsh-language-meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 10px 0 0;
  padding-top: 8px;
  border-top: 1px solid var(--dsw-alias-border-l2);
}
.dsh-language-meta > div { display: flex; gap: 8px; align-items: baseline; min-width: 0; }
.dsh-language-meta dt { flex: none; margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 11.5px; }
.dsh-language-meta dd { margin: 0; min-width: 0; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dsh-language-caps {
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--dsw-alias-border-l2);
}
.dsh-language-caps > summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  cursor: pointer;
  list-style: none;
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
.dsh-language-caps > summary::-webkit-details-marker { display:none; }
.dsh-language-caps-summary { color: var(--dsw-alias-label-secondary); font-size: 11.5px; font-weight: 400; }
.dsh-language-caps-grid { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 8px; }
.dsh-language-cap {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 18px;
}
.dsh-language-cap.is-on { color: var(--dsw-alias-label-primary); }
.dsh-language-cap-dot { width: 4px; height: 4px; border-radius: 50%; background: var(--dsw-alias-border-l4); }
.dsh-language-cap.is-on .dsh-language-cap-dot { background: var(--dsw-alias-state-success-primary); }
.dsh-language-stale {
  margin: 8px 0 0;
  padding-top: 8px;
  border-top: 1px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-state-warn-primary);
  font-size: 11.5px;
}

/* 语言服务列表弹层（v2）：在状态条上方展开，逐条列 server。 */
.dsh-language-popover.is-servers {
  width: min(360px, calc(100vw - 16px));
  max-height: min(440px, 68vh);
}
.dsh-language-server-count {
  flex: none;
  min-width: 16px;
  height: 16px;
  padding: 0 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}
.dsh-language-server-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dsh-language-server {
  min-width: 0;
  padding-top: 10px;
  border-top: 1px solid var(--dsw-alias-border-l2);
}
.dsh-language-server:first-child {
  padding-top: 0;
  border-top: 0;
}
.dsh-language-server-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 7px;
  min-width: 0;
}
.dsh-language-server-name {
  flex: 0 1 auto;
  min-width: 0;
  font-weight: 600;
  font-size: 12.5px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.dsh-language-server-code {
  min-width: 0;
  color: var(--dsw-alias-label-tertiary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10.5px;
  overflow-wrap: anywhere;
}
.dsh-language-server-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 7px;
  margin-top: 4px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  line-height: 17px;
}
.dsh-language-server-tag {
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 18px;
  white-space: nowrap;
}
.dsh-language-server-root {
  min-width: 0;
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}
.dsh-language-server-message {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 2px 6px;
  margin: 5px 0 0;
  color: var(--dsw-alias-label-primary);
  font-size: 11.5px;
  line-height: 17px;
  overflow-wrap: anywhere;
}
.dsh-language-server-message code {
  color: var(--dsw-alias-label-secondary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10.5px;
}
.dsh-language-server-progress {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  margin-top: 6px;
}
.dsh-language-server-progress-track {
  display: block;
  height: 4px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-tertiary);
}
.dsh-language-server-progress-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--dsw-alias-state-business-primary);
  transition: width 240ms ease;
}
.dsh-language-server-progress-message {
  margin: 0;
  font-size: 11.5px;
  line-height: 17px;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}
.dsh-language-server-progress-text {
  margin: 0;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-language-server-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 7px;
}
.dsh-language-text-btn {
  box-sizing: border-box;
  height: 22px;
  padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11.5px;
  line-height: 17px;
  white-space: nowrap;
  cursor: pointer;
}
.dsh-language-text-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-language-text-btn:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color);
  outline-offset: 1px;
}
.dsh-language-text-btn:disabled {
  opacity: .55;
  cursor: default;
}
.dsh-language-server-busy {
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
}
.dsh-language-server-logs {
  margin-top: 6px;
}

/* 语言服务弹层视觉收敛：操作是头部 / 行头右侧的图标按钮，状态、健康与工作区
   信息留在下方；头部固定、列表可滚动。 */
.dsh-language-popover.is-servers {
  width: min(360px, calc(100vw - 16px));
  max-height: min(460px, 68vh);
  padding: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  border-color: color-mix(in oklch, var(--dsw-alias-border-l2) 88%, transparent);
  box-shadow:
    0 18px 44px rgba(0, 0, 0, 0.16),
    0 2px 6px rgba(0, 0, 0, 0.06);
}
.dsh-language-popover.is-servers .dsh-language-popover-head {
  flex: none;
  margin: 0;
  padding: 14px 16px 13px;
  gap: 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  background: linear-gradient(
    180deg,
    color-mix(in oklch, var(--dsw-alias-bg-module-platform) 64%, transparent),
    color-mix(in oklch, var(--dsw-alias-bg-module-platform) 18%, transparent)
  );
}
.dsh-language-popover.is-servers .dsh-language-popover-glyph {
  width: 32px;
  height: 32px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
}
.dsh-language-popover-heading {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.dsh-language-popover.is-servers .dsh-language-popover-title {
  flex: none;
  font-size: 14px;
  line-height: 20px;
  font-weight: 600;
  letter-spacing: -0.005em;
}
.dsh-language-popover-subtitle {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11.5px;
  line-height: 16px;
}
.dsh-language-popover-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 12px 16px 14px;
}
.dsh-language-popover .dsh-language-state {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 20px;
  padding: 0 8px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  font-weight: 500;
  line-height: 20px;
  white-space: nowrap;
}
.dsh-language-popover .dsh-language-state .dsh-language-indicator {
  box-shadow: none;
}
.dsh-language-popover .dsh-language-state.is-ready {
  color: var(--dsw-alias-state-success-primary);
  background: color-mix(in oklch, var(--dsw-alias-state-success-primary) 10%, var(--dsw-alias-bg-layer-1));
}
.dsh-language-popover .dsh-language-state.is-busy {
  color: var(--dsw-alias-state-business-primary);
  background: color-mix(in oklch, var(--dsw-alias-state-business-primary) 10%, var(--dsw-alias-bg-layer-1));
}
.dsh-language-popover .dsh-language-state.is-idle {
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-module-platform);
}
.dsh-language-popover .dsh-language-state.is-error,
.dsh-language-popover .dsh-language-state.is-blocked {
  color: var(--dsw-alias-state-error-primary);
  background: color-mix(in oklch, var(--dsw-alias-state-error-primary) 10%, var(--dsw-alias-bg-layer-1));
}
.dsh-language-server[data-language-server-state='disabled'] .dsh-language-state.is-blocked {
  color: var(--dsw-alias-label-tertiary);
  background: var(--dsw-alias-bg-module-platform);
}
.dsh-language-server[data-language-server-state='disabled'] .dsh-language-state.is-blocked .dsh-language-indicator.is-blocked {
  color: var(--dsw-alias-label-tertiary);
}
.dsh-language-server-list {
  gap: 0;
}
.dsh-language-server {
  padding: 12px 0;
  border-top: 1px solid color-mix(in oklch, var(--dsw-alias-border-l2) 82%, transparent);
}
.dsh-language-server:first-child {
  padding-top: 0;
  border-top: 0;
}
.dsh-language-server:last-child {
  padding-bottom: 0;
}
.dsh-language-server-head {
  align-items: center;
  flex-wrap: nowrap;
  gap: 6px;
  margin-bottom: 4px;
}
.dsh-language-server-name {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  line-height: 17px;
  font-weight: 600;
}
.dsh-language-server-code {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10.5px;
  line-height: 16px;
}
.dsh-language-server-meta {
  margin-top: 0;
  gap: 4px 8px;
  align-items: center;
}
.dsh-language-server-tag {
  padding: 0;
  border-radius: 0;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 20px;
}
.dsh-language-server-tag.is-error {
  color: var(--dsw-alias-state-error-primary);
}
.dsh-language-server-head + .dsh-language-server-meta {
  margin-top: 4px;
}
.dsh-language-server-workspace {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  margin-top: 8px;
  padding: 6px 8px;
  border: 1px solid color-mix(in oklch, var(--dsw-alias-border-l2) 76%, transparent);
  border-radius: 8px;
  background: color-mix(in oklch, var(--dsw-alias-bg-module-platform) 68%, transparent);
}
.dsh-language-server-workspace-glyph {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-language-server-root {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  overflow-wrap: normal;
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  line-height: 17px;
}
.dsh-language-server-count {
  min-width: 20px;
  height: 20px;
  padding: 0 7px;
  font-size: 11px;
  font-weight: 500;
}
.dsh-language-server-actions {
  margin-top: 0;
  gap: 1px;
  flex-wrap: nowrap;
}
.dsh-language-popover.is-servers .dsh-language-popover-head .dsh-language-server-actions {
  flex: none;
  margin-left: auto;
}
.dsh-language-server-head .dsh-language-server-actions {
  flex: none;
  margin-left: auto;
}
.dsh-language-icon-btn {
  box-sizing: border-box;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.dsh-language-icon-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-language-icon-btn:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color);
  outline-offset: 1px;
}
.dsh-language-icon-btn:disabled {
  opacity: 0.42;
  cursor: default;
}
.dsh-language-icon-btn.is-active {
  background: color-mix(in oklch, var(--dsw-alias-state-business-primary) 10%, transparent);
  color: var(--dsw-alias-state-business-primary);
}
.dsh-language-icon-btn.is-danger:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-danger);
  color: var(--dsw-alias-state-error-primary);
}
.dsh-language-icon-btn.is-project-active {
  background: color-mix(in oklch, var(--dsw-alias-state-error-primary) 11%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.dsh-language-icon-btn.is-project-active:hover:not(:disabled) {
  background: color-mix(in oklch, var(--dsw-alias-state-error-primary) 16%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.dsh-language-server-busy {
  flex: none;
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.dsh-language-server-busy .dsh-language-indicator.is-spinner {
  box-shadow: none;
}

/* 任务中心：向上展开的浮层（IDEA Background Tasks 的位置与信息层级）。 */
.dsh-task-center {
  position: absolute;
  right: 6px; bottom: calc(100% + 6px);
  width: min(360px, calc(100% - 12px));
  z-index: 40;
  max-height: min(380px, 60vh);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.16);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 1.45;
  user-select: text;
}
.dsh-task-center-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
}
.dsh-task-center-title { flex: none; font-weight: 600; font-size: 12px; color: var(--dsw-alias-label-primary); }
.dsh-task-center-summary {
  flex: 1 1 auto; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
}
.dsh-task-center-clear {
  flex: none;
  padding: 1px 3px;
  border: 0; border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: 11px;
  cursor: pointer;
}
.dsh-task-center-clear:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-task-center-clear:focus-visible { outline: 2px solid var(--dsw-focus-ring-color); outline-offset: -1px; }
.dsh-task-center-minimize {
  flex: none;
  width: 18px; height: 18px;
  padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}
.dsh-task-center-minimize:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-task-center-minimize:focus-visible { outline: 2px solid var(--dsw-focus-ring-color); outline-offset: -1px; }
.dsh-task-center-empty {
  display: flex; flex-direction: column; align-items: center; gap: 4px;
  padding: 16px 12px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
}
.dsh-task-center-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding-bottom: 3px; }
.dsh-task-section-title {
  padding: 6px 9px 2px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.02em;
}
.dsh-task-row {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 6px 7px 7px 9px;
}
.dsh-task-row + .dsh-task-row { border-top: 1px solid var(--dsw-alias-border-l2); }
.dsh-task-row-glyph { flex: none; width: 14px; height: 15px; display: inline-flex; align-items: center; justify-content: center; margin-top: 1px; }
.dsh-task-spinner {
  width: 10px; height: 10px;
  border: 1.5px solid var(--dsw-alias-border-l3);
  border-top-color: var(--dsw-alias-state-business-primary);
  border-radius: 50%;
  animation: dsh-task-spin 800ms linear infinite;
}
.dsh-task-state.is-failed { color: var(--dsw-alias-state-error-primary); }
.dsh-task-state.is-succeeded { color: var(--dsw-alias-state-success-primary); }
.dsh-task-state.is-cancelled { color: var(--dsw-alias-label-tertiary); }
.dsh-task-row-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.dsh-task-row-titleline { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.dsh-task-row-title {
  flex: 1 1 auto; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 12px; font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh-task-row-time { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 10px; font-variant-numeric: tabular-nums; }
.dsh-task-row-detail {
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
}
.dsh-task-row-bytes {
  color: var(--dsw-alias-label-tertiary);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}
.dsh-task-row-hint {
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  padding: 1px 3px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--dsw-font-family);
  font-size: 10px;
}
.dsh-task-progress {
  position: relative;
  height: 2.5px;
  margin-top: 2px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-tertiary);
}
.dsh-task-progress-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--dsw-alias-state-business-primary);
  transition: width 240ms ease;
}
.dsh-task-progress.is-indeterminate .dsh-task-progress-fill {
  width: 38%;
  animation: dsh-task-progress-slide 1400ms ease-in-out infinite;
}
.dsh-task-actions { display: flex; flex-wrap: wrap; gap: 2px; margin-top: 2px; }
.dsh-task-action {
  padding: 1px 4px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: 11px;
  cursor: pointer;
}
.dsh-task-action:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-task-action:focus-visible { outline: 2px solid var(--dsw-focus-ring-color); outline-offset: -1px; }
.dsh-task-action.is-danger { color: var(--dsw-alias-state-error-primary); }
.dsh-task-dismiss {
  flex: none;
  width: 18px; height: 18px;
  margin-top: -1px;
  padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}
.dsh-task-dismiss:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-task-dismiss:focus-visible { outline: 2px solid var(--dsw-focus-ring-color); outline-offset: -1px; }
.dsh-task-visually-hidden {
  position: absolute;
  width: 1px; height: 1px;
  padding: 0; margin: -1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}

@keyframes dsh-task-spin { to { transform: rotate(360deg); } }
@keyframes dsh-task-pulse { 0%, 100% { opacity: 0.35; } 50% { opacity: 1; } }
@keyframes dsh-task-inline-slide { 0% { transform: translateX(-110%); } 100% { transform: translateX(310%); } }
@keyframes dsh-task-progress-slide { 0% { transform: translateX(-110%); } 100% { transform: translateX(300%); } }
@media (prefers-reduced-motion: reduce) {
  .dsh-task-spinner,
  .dsh-task-status-dot.is-busy,
  .dsh-task-inline-track.is-indeterminate .dsh-task-inline-fill,
  .dsh-task-progress.is-indeterminate .dsh-task-progress-fill { animation: none; }
  .dsh-task-inline-track.is-indeterminate .dsh-task-inline-fill { width: 100%; opacity: 0.4; }
  .dsh-task-progress.is-indeterminate .dsh-task-progress-fill { width: 100%; opacity: 0.4; }
  .dsh-task-bar-chevron { transition: none; }
  .dsh-task-language-ring { animation: none; }
  .dsh-language-indicator.is-spinner { animation: none; opacity: 0.75; }
  .dsh-task-language-glyph { transition: none; }
}
`

/**
 * 装样式（幂等）。
 *
 * @returns 卸载函数。
 */
export function installStyles(): () => void {
  if (document.getElementById(STYLE_ID) !== null) return () => undefined
  const element = document.createElement('style')
  element.id = STYLE_ID
  element.textContent = ALL_CSS
  document.head.append(element)
  return () => {
    element.remove()
  }
}
