/**
 * SCM 面板共用的小零件：样式表、图标按钮、快速选择、表单对话框、确认框。
 *
 * ## 为什么这里有一整张样式表
 *
 * 行内动作要**悬停才出现**（VSCode 的源代码管理就是这个行为：鼠标不经过时
 * 一行只有文件名，干净；经过时右边冒出暂存/丢弃按钮）。`style` 属性表达不了
 * `:hover`，所以必须有一段真 CSS。DSH 的插件包不支持 `import './x.css'`
 * （客户端产物只有一份 js），于是把 CSS 作为字符串渲染进一个 `<style>` ——
 * 挂在面板根节点里，跟着面板一起卸载。
 *
 * 颜色全部走 `--dsw-alias-*` 令牌，深色/浅色主题自动跟随，不写死色值。
 */
import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  Button,
  IconEllipsisOutlineRegular,
  IconLoadingOutlineRegular,
  Input,
  Menu,
  Modal,
  RiskConfirmation,
  Tooltip,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { t } from '../locale/index.js'
import { scmMenuPlacementOf } from './menu-placement.js'

/** 等宽小字（面板里所有路径、分支名、sha 都用它）。 */
export const MONO = 'var(--dsw-font-markdown-code-block-font-family, ui-monospace, SFMono-Regular, Menlo, monospace)'

/**
 * 文件名与目录分开（VSCode 的 `ResourceLabel`：文件名在前，目录淡化、更小）。
 *
 * @param path - 仓库相对路径。
 * @returns 目录（带结尾斜杠，根目录下为空串）与文件名。
 */
export function splitPath(path: string): { dir: string; name: string } {
  const at = path.lastIndexOf('/')
  return at < 0 ? { dir: '', name: path } : { dir: path.slice(0, at + 1), name: path.slice(at + 1) }
}

/** 面板样式表。类名统一 `dsh-scm-` 前缀，避免和宿主页面撞车。 */
/*
 * ⚠️⚠️ 这段 CSS 是**模板字符串**：注释里绝对不能出现反引号。
 * 混进一个反引号会把它变成 `字符串 > 字符串` 的布尔比较（合法 JS！），
 * 样式表整个变成 `true`/`false`，页面看起来"完全没上样式" —— 踩过一次。
 * 下面的 `: string` 注解就是护栏：真发生了，tsc 会当场报类型错。
 */
export const SCM_CSS: string = `
/*
 * 尺寸与配色照 VSCode 的源代码管理面板（dark+/light+ 的 list.row 22px、
 * 13px 正文、11px 的 description、16px 图标），不自己发明。
 *
 * ⚠️ 两个踩过的坑：
 *   1. font-size: var(--dsw-font-xs-13) 不是字号 —— 那个令牌的值是
 *      "13px/20px <family>"（font 简写），赋给 font-size 会被整条丢弃，
 *      于是行文字继承了 16px。这里一律写死 px。
 *   2. 根节点必须 flex: 1 1 auto + min-height: 0：右栏的宿主是 flex 容器，
 *      flex: 0 1 auto 会让面板长到内容高度（实测 5324px），滚动的责任就跑到
 *      了平台的 overflow: hidden 容器上 —— 结果就是没有滚动条、下面看不到。
 */
.dsh-scm {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  font-size: 13px;
  line-height: 22px;
  /* VSCode 的 button.background：light+ #005FB8 / dark+ #0078D4 */
  --dsh-scm-accent: #005fb8;
  --dsh-scm-accent-hover: #0258a8;
  --dsh-scm-accent: light-dark(#005fb8, #0078d4);
  --dsh-scm-accent-hover: light-dark(#0258a8, #026ec1);
}
.dsh-scm-toolbar { display: flex; align-items: center; gap: 4px; padding: 4px 8px; border-bottom: 1px solid var(--dsw-alias-border-l2); }
.dsh-scm-title { flex: 1; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-scm-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; scrollbar-gutter: stable; padding: 2px 0 10px; }
.dsh-scm-row { display: flex; align-items: center; gap: 4px; min-height: 22px; padding: 0 8px; cursor: pointer; color: var(--dsw-alias-label-secondary); font-size: 13px; }
.dsh-scm-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-scm-row.is-selected { background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-label-primary); }
.dsh-scm-row.is-section { font-weight: 600; color: var(--dsw-alias-label-primary); }
.dsh-scm-row.is-group { color: var(--dsw-alias-label-secondary); font-weight: 400; }
.dsh-scm-row.is-group.is-selected { background: var(--dsw-alias-interactive-bg-active); }
.dsh-scm-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 文件名在前（正常色），目录在后（淡、更小）—— VSCode 的 label + description */
.dsh-scm-name { flex: none; color: var(--dsw-alias-label-primary); }
.dsh-scm-dir { flex: 1; min-width: 0; color: var(--dsw-alias-label-tertiary); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-scm-code { flex: none; width: 16px; text-align: center; font-family: ${MONO}; font-size: 12px; }
.dsh-scm-actions { display: flex; align-items: center; gap: 2px; opacity: 0; transition: opacity .12s ease; }
/* 危险按钮（放弃更改）：平时和别的图标一个颜色，只有悬停底色带一点红 —— VSCode 同款。
   图标本身不变红：一排里单独一个红图标太吵（用户只要求换图标形状）。 */
.dsh-scm-actions button.is-danger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger) !important; }
/* 开关态（图表工具条的「自动」「只看当前分支」）：VSCode 的 toggle action 按下时
   是"底色高亮 + 文字变亮"，不是换图标。 */
.dsh-scm-actions button.is-active:not(:disabled) { background: var(--dsw-alias-button-ghost-active-fill) !important; color: var(--dsw-alias-label-primary) !important; }
.dsh-scm-actions button.is-active:hover:not(:disabled) { background: var(--dsw-alias-button-ghost-active-hover) !important; }
.dsh-scm-action-text { font-size: 11px; line-height: 14px; }
.dsh-scm-row:hover .dsh-scm-actions, .dsh-scm-row:focus-within .dsh-scm-actions, .dsh-scm-actions.is-pinned { opacity: 1; }
.dsh-scm-count { color: var(--dsw-alias-label-tertiary); font-weight: 400; }
/* 仓库分区头：VSCode 里它是列表第一层，点箭头折叠，整块（提交框 + 分组）跟着收起来 */
.dsh-scm-repo-head { display: flex; align-items: center; gap: 4px; min-height: 22px; padding: 0 8px; font-size: 13px; font-weight: 700; color: var(--dsw-alias-label-primary); cursor: pointer; }
.dsh-scm-repo-head:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-scm-repo-branch { flex: none; font-family: ${MONO}; font-size: 11px; font-weight: 400; color: var(--dsw-alias-label-tertiary); }
/* 仓库重名时的消歧后缀（VSCode 的 description）：淡色小字，太长就省略号 */
.dsh-scm-repo-path { flex: 0 1 auto; min-width: 0; max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; font-weight: 400; color: var(--dsw-alias-label-tertiary); }
/* 标题栏的仓库计数：只在多仓库工作区出现 */
.dsh-scm-repo-count { flex: none; font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.dsh-scm-commit { display: flex; flex-direction: column; gap: 6px; padding: 6px 8px; }
/* 提交按钮：整行宽 + 右侧一个独立的"提交变体"箭头，和 VSCode 的 split button 一样 */
.dsh-scm-commit-split { display: flex; width: 100%; border-radius: var(--dsw-radius-sm); overflow: hidden; }
/* ⚠️ 用后代选择器而不是直接子选择器：平台的 Menu 会把 anchor 包一层自己的元素，
   直接子选择器匹配不到那个 button，箭头就会掉回默认的白色样式。 */
.dsh-scm-commit-split button { border: none; cursor: pointer; color: #fff; background: var(--dsh-scm-accent); font-size: 12px; height: 26px; display: inline-flex; align-items: center; justify-content: center; }
.dsh-scm-commit-split button:hover:not(:disabled) { background: var(--dsh-scm-accent-hover); }
/* 禁用态照 VSCode：整条变中性灰（而不是把蓝色调淡），文字也跟着淡 */
.dsh-scm-commit-split button:disabled { background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-label-tertiary); cursor: not-allowed; }
.dsh-scm-commit-split button.is-dim { background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-label-secondary); border-left-color: var(--dsw-alias-border-l2); }
.dsh-scm-commit-split button.is-main { flex: 1; gap: 4px; }
.dsh-scm-commit-split button.is-chevron { flex: none; width: 26px; border-left: 1px solid #ffffff33; }
.dsh-scm-commit-split > * { display: flex; min-width: 0; }
.dsh-scm-commit-split > *:first-child { flex: 1; }
.dsh-scm-commit-split > *:last-child { flex: none; }
.dsh-scm-textarea { width: 100%; box-sizing: border-box; resize: vertical; min-height: 48px; max-height: 200px; padding: 4px 6px; font-family: inherit; font-size: 13px; line-height: 18px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); outline: none; }
.dsh-scm-textarea:focus { border-color: var(--dsh-scm-accent); }
/* 「AI 生成提交信息」：★ 图标**放在输入框里面**（右端），和 VSCode 那颗 sparkle
   一致（用户："你不行像这样，放一个图标到输入里面，你现在那个一整个按钮太丑了"）。
   外层只负责定位；有图标时输入框留 30px 右内边距，文字不会跑到图标底下。 */
.dsh-scm-message { position: relative; display: flex; }
.dsh-scm-message.is-ai .dsh-scm-textarea { padding-right: 30px; }
.dsh-scm-ai { position: absolute; top: 4px; right: 4px; width: 20px; height: 20px; display: inline-flex; align-items: center; justify-content: center; padding: 0; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); cursor: pointer; }
.dsh-scm-ai:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-scm-ai:disabled { opacity: 0.5; cursor: not-allowed; }
.dsh-scm-banner { display: flex; align-items: center; gap: 6px; margin: 4px 8px; padding: 6px 8px; border-radius: var(--dsw-radius-sm); font-size: 12px; }
.dsh-scm-banner.is-info { background: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-label-primary-foreground); }
.dsh-scm-banner.is-warn { background: var(--dsw-alias-state-warn-tertiary); color: var(--dsw-alias-state-warn-label); }
.dsh-scm-banner.is-error { background: var(--dsw-alias-interactive-bg-hover-danger); color: var(--dsw-alias-state-error-primary); }
.dsh-scm-sync { display: flex; align-items: center; gap: 6px; padding: 6px 8px; color: var(--dsw-alias-label-tertiary); font-size: 12px; }
.dsh-scm-sync-track { display: flex; align-items: center; gap: 4px; font-family: ${MONO}; }
.dsh-scm-empty { display: flex; flex-direction: column; gap: 10px; padding: 18px 14px; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 1.6; }
.dsh-scm-empty-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.dsh-scm-detail { margin: 4px 8px; padding: 6px 8px; font-family: ${MONO}; font-size: 11px; white-space: pre-wrap; word-break: break-all; color: var(--dsw-alias-label-tertiary); background: var(--dsw-alias-bg-layer-2); border-radius: var(--dsw-radius-sm); max-height: 160px; overflow: auto; }
.dsh-scm-pick { display: flex; flex-direction: column; gap: 8px; width: 100%; min-width: 0; }
.dsh-scm-pick-list { display: flex; flex-direction: column; max-height: min(52vh, 460px); overflow: auto; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); }
.dsh-scm-pick-item { display: flex; align-items: center; gap: 8px; padding: 6px 10px; cursor: pointer; color: var(--dsw-alias-label-secondary); }
.dsh-scm-pick-item:hover, .dsh-scm-pick-item.is-active { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-scm-pick-item.is-picked { background: var(--dsw-alias-interactive-bg-active); }
.dsh-scm-pick-main { flex: 1; min-width: 0; }
.dsh-scm-pick-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-scm-pick-detail { font-size: 11px; color: var(--dsw-alias-label-dimmed); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-scm-pick-group { padding: 6px 10px 2px; font-size: 11px; color: var(--dsw-alias-label-dimmed); }
.dsh-scm-form { display: flex; flex-direction: column; gap: 10px; width: 100%; min-width: 0; }
/*
 * ⚠️⚠️ 弹窗宽度：平台的 Modal 卡片写死 width: min(380px, 100%)，而 .dialog 是
 * .root（flex 容器）的 flex item —— 子元素一旦有 min-width，flex item 的自动
 * 最小尺寸就把它**撑破**：卡片被撑到 560px、内容再溢出到卡片外面
 * （实测 scrollWidth 584 / clientWidth 380），在窄窗口里就是用户截图那样
 * "文字被卡片左边缘切掉一半"。
 *
 * 修法分两半，缺一不可：
 *   1. 内容不再设 min-width（改成 width: 100%，见上面两条）；
 *   2. 需要宽一点的对话框，把宽度**写在卡片自己身上**（Modal 的 className
 *      落在 .dialog 上）—— 两段类名（.dsh-scm-modal.is-pick）比平台那句
 *      单类名权重高，不依赖样式表先后顺序。
 * 再加 max-height: 100% + overflow: hidden 和内容区滚动：长列表不会顶出视口。
 *
 * ⚠️ 这段注释在模板字符串里：**绝对不能出现反引号**（见文件头的踩坑记录）。
 */
.dsh-scm-modal.is-pick, .dsh-scm-modal.is-form, .dsh-scm-modal.is-confirm { max-height: 100%; overflow: hidden; }
.dsh-scm-modal.is-pick { width: min(560px, 100%); }
.dsh-scm-modal.is-form { width: min(460px, 100%); }
.dsh-scm-modal.is-confirm { width: min(440px, 100%); }
.dsh-scm-modal-content { min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
/* 对话框页脚里的整行按钮（存储的"弹出最新一条"）：VSCode 的 quick pick 页脚就是
   一条左对齐的行，不是右对齐的按钮组。 */
.dsh-scm-pick-footer { display: flex; align-items: center; gap: 6px; width: 100%; padding: 6px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font-size: 12px; cursor: pointer; text-align: left; }
.dsh-scm-pick-footer:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-scm-field { display: flex; flex-direction: column; gap: 4px; }
.dsh-scm-field-label { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dsh-scm-hint { font-size: 11px; color: var(--dsw-alias-label-dimmed); line-height: 1.5; }
.dsh-scm-error { font-size: 12px; color: var(--dsw-alias-state-error-primary); }
.dsh-scm-footer { display: flex; justify-content: flex-end; gap: 8px; }
.dsh-scm-spin { animation: dsh-scm-spin 1s linear infinite; }
.dsh-scm-file-icon { flex: none; display: inline-flex; width: 14px; height: 14px; align-items: center; justify-content: center; }
/* 会话内容区里的 diff 页签：标题栏 + 正文（正文就是平台的 DiffBlock） */
/*
 * ⚠️ 这里**不能有 overflow: hidden**（原来有）。
 *
 * 平台的会话滚动容器是 wSkVaW_scrollBody（overflow: auto），我们的 .dsh-scm-diff
 * 高度是跟着内容长的（父级不是定高的 flex）。只要中间有一个 overflow: hidden 的盒子，
 * sticky 认的"滚动容器"就变成那个不滚的盒子 —— 标题栏照样跟着内容滚走
 * （实测：滚到底时 .dsh-scm-diff-head 的 top 跑到 -2782px，用户："你加的那个头最好固定住"）。
 * 去掉它，sticky 才会认到平台那个真正的滚动容器。
 */
.dsh-scm-diff { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; font-size: 13px; }
.dsh-scm-diff-head { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; gap: 6px; flex: none; min-height: 28px; padding: 0 8px; border-bottom: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-base); }
/*
 * ⚠️ 正文必须是**块级**容器（写死 display: block，别改成 flex）。
 *
 * 平台的 DiffBlock 卡片是个块级 div：放进 flex 行容器里它就是 flex 项，
 * flex-grow 默认 0 → 按**内容宽度**收缩。于是短行的 diff 只有两三百 px 宽，
 * 右边空一大块；同一个文件列表里每个文件的卡片宽度还都不一样 ——
 * 用户：「如果有些 diff 内容短，宽度短，右边就缺了一大段，不统一了」。
 * 块级流里卡片自然撑满整行，和对话里工具卡片的行为一致。
 */
.dsh-scm-diff-body { display: block; flex: 1 1 auto; min-height: 0; overflow: auto; }
.dsh-scm-diffblock { border: none; background: transparent; }
/*
 * 平台的 DiffBlock 自带一条工具条（语言标签 + 折行 + 复制），和我们上面那行
 * 叠成**两条工具条** —— 用户："怎么会有2个头，有问题吧"。这里把它藏掉，
 * 只留我们自己那行（文件名 / 目录 / 状态 / +N −M / 复制 / 刷新）。
 *
 * ⚠️ 认的是工具条根的**稳定标记** data-code-block-banner，不是"第几个孩子"：
 *    万一平台哪天把这个标记去掉，后果只是"又变回两条工具条"（外观问题）；
 *    用 :first-child 之类的写法一旦平台调整了子节点顺序，会把 **diff 正文**藏掉。
 *
 * 代价：没有「折行」开关（平台默认本来也不折行），也没有语言标签
 * （文件名后缀 + 类型图标已经说明是什么语言了）。
 */
.dsh-scm-diffblock [data-code-block-banner] { display: none; }
/*
 * × 是**原生 DOM 插进平台页签**里的（[data-conversation-tabs] [role=tab]）。
 *
 * ★ 0.2.2 起页签名被平台包进了 span.tabLabel（display: block），
 *   × 光靠 vertical-align 已经排不回同一行了 —— 那一步在 diff-panel.tsx
 *   的 adoptTabRow() 里做：把页签按钮本身改成 inline-flex 一行。
 *   这里只管 × 自己的尺寸/呼吸/悬停。
 *
 * 图标 14px、盒子 16px：和 13px 的页签名看起来一条线上（对齐交给父级
 * align-items: center）。悬停只换颜色（不加底色：用户不喜欢多出来的背景）。
 */
.dsh-scm-tab-close { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; margin-left: 5px; padding: 0; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; }
.dsh-scm-tab-close:hover { color: var(--dsw-alias-label-primary); }
.dsh-scm-raw { margin: 0; padding: 8px 12px 20px; font: var(--dsw-font-markdown-code-block); white-space: pre-wrap; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); }
.dsh-scm-tab-hint { margin: 4px 8px; }
/*
 * ── 图表（提交图）─────────────────────────────────────────────────────
 * 结构照 VSCode 的源代码管理图表：分组头（可折叠 + 工具条）/ 泳道图 / 提交行。
 * 行高和别的列表行一样是 22px，列宽 12px（见 graph.ts 的 LANE_WIDTH）。
 */
/*
 * ── 图表（提交图）─────────────────────────────────────────────────────
 * 结构照 VSCode 的源代码管理图表：**整个面板共用一块**，表头 = 折叠箭头 +
 * 标题 + 工具条；下面是提交行。
 *
 * 两块的高度关系（用户："图表展示层可以上下拖动"）：
 *   .dsh-scm-body        更改列表，flex: 1 1 auto —— 剩下的高度都给它，自己滚
 *   .dsh-scm-resizer     拖动条，5px，上下拖 = 改下面那块的高度
 *   .dsh-scm-graph-pane  图表，高度由 React 的行内 style 给（默认 240px）
 * 图表**收起时只有表头一行**（不设高度，由内容撑开），这样"收起"就是真的只剩一行。
 */
.dsh-scm-graph-pane { flex: none; display: flex; flex-direction: column; min-height: 0; max-height: calc(100% - 140px); border-top: 1px solid var(--dsw-alias-border-l1); }
/*
  ★ 这一条是"图表内容多了要能滚"的**关键**（用户："图表里面，内容太多了，你要出现滚动条呀"）。

  GraphPane 的根元素就是这个 .dsh-scm-graph，而它以前**没有任何样式** ——
  于是它是 display: block、高度由内容撑开：200 条提交 = 4400px，整块图直接
  溢出 240px 的 pane（overflow 是 visible），面板自己滚，图表正文那个
  overflow-y: auto **永远不会触发**（实测 clientHeight === scrollHeight === 2138）。

  补上"占满 pane + 纵向 flex + min-height: 0"这三件套，正文才拿得到有限高度、
  滚动条才出现。min-height: 0 不能省：flex 项默认 min-height: auto，
  内容多高它就多高，照样撑破。
*/
.dsh-scm-graph { flex: 1 1 auto; display: flex; flex-direction: column; min-height: 0; }
.dsh-scm-resizer { flex: none; height: 5px; margin-top: -3px; cursor: ns-resize; position: relative; z-index: 1; }
.dsh-scm-resizer::after { content: ''; position: absolute; left: 0; right: 0; top: 2px; height: 1px; background: var(--dsw-alias-border-l2); opacity: 0; transition: opacity 120ms ease; }
.dsh-scm-resizer:hover::after, .dsh-scm-resizer:focus-visible::after { opacity: 1; background: var(--dsw-alias-state-business-primary); }
.dsh-scm-graph-head { display: flex; align-items: center; gap: 4px; min-height: 22px; padding: 0 8px; font-size: 13px; font-weight: 700; color: var(--dsw-alias-label-primary); cursor: pointer; }
.dsh-scm-graph-head:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-scm-graph-head .dsh-scm-actions { flex: none; }
/* 标题可以被压窄（工具条那七颗图标不能），窄面板下先挤掉文字 */
.dsh-scm-graph-title { flex: none; }
/*
  ── 提交图正文（用户："图表里面，内容太多了，你要出现滚动条呀"）──

  真正让它能滚的是上面那条 .dsh-scm-graph（高度链断在那儿了），这里只管
  正文自己：overflow-y: auto + min-height: 0。

  - scrollbar-gutter: stable：右边**永远留出**滚动条的宽度，出现/消失不会让
    内容横向抖一下；
  - overflow-x: hidden：泳道图不需要横向滚（列宽是按整段算好的）。

  ⚠️ 滚动条的**样子**一个字都别写：平台的全局样式（dsh-client-ui-theme 的
  scrollbar.css）已经给所有元素配好了 ::-webkit-scrollbar（5px、主题色、
  一直可见），自己再抄一份只会和别处长得不一样。更要紧的是
  **一旦写了 scrollbar-width / scrollbar-color，Chrome 会把
  ::-webkit-scrollbar 整套忽略**（121+ 的规矩），滚动条会退回 macOS 的
  覆盖式 —— "不滚就看不见"，正好是用户抱怨的那件事。
  （这一段原来带了反引号 —— 第四次踩同一个坑，见文件顶上那条警告。）
*/
.dsh-scm-graph-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; scrollbar-gutter: stable; padding-bottom: 4px; }
.dsh-scm-graph-cell { flex: none; display: inline-flex; align-items: center; height: 22px; }
.dsh-scm-commit-row { display: flex; align-items: center; gap: 6px; min-height: 22px; padding: 0 8px; cursor: pointer; color: var(--dsw-alias-label-secondary); font-size: 13px; }
.dsh-scm-commit-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-scm-commit-row.is-head .dsh-scm-commit-subject { color: var(--dsw-alias-label-primary); }
.dsh-scm-commit-subject { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-scm-commit-author { flex: none; max-width: 76px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--dsw-alias-label-dimmed); }
/* 展开的那条提交：左边一条强调线，一眼看出"文件是属于它的" */
.dsh-scm-commit-row.is-expanded { background: var(--dsw-alias-button-ghost-active-fill); }
.dsh-scm-commit-row.is-expanded .dsh-scm-commit-subject { color: var(--dsw-alias-label-primary); }
/* 展开后的一行改动文件：和文件列表同一套排版，只是多了泳道那一条竖线 */
.dsh-scm-commit-file { display: flex; align-items: center; gap: 4px; min-height: 22px; padding: 0 8px; font-size: 12px; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.dsh-scm-commit-file:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-scm-commit-file.is-muted { padding-left: 28px; color: var(--dsw-alias-label-tertiary); cursor: default; }
.dsh-scm-commit-file .dsh-scm-code { flex: none; width: 12px; font-family: ${MONO}; font-size: 11px; text-align: center; }
.dsh-scm-commit-file .dsh-scm-name { flex: none; max-width: 55%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary); }
/* 图表正在画的仓库：仓库行左边一条强调线（联动的可见证据） */
[data-scm-repo-graph-active='true'] > .dsh-scm-repo-head { box-shadow: inset 2px 0 0 var(--dsw-alias-state-business-primary); }
/* 引用标签（分支 / 远端分支 / tag）：VSCode 的胶囊，圆角、小字、淡底 */
.dsh-scm-pills { flex: none; display: flex; align-items: center; gap: 4px; max-width: 62%; overflow: hidden; }
.dsh-scm-pill { display: inline-flex; align-items: center; gap: 3px; max-width: 132px; padding: 0 6px; border-radius: 999px; font-size: 11px; line-height: 16px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-secondary); }
.dsh-scm-pill.is-head { background: var(--dsw-alias-state-business-tertiary); color: var(--dsw-alias-state-business-primary); }
.dsh-scm-pill.is-remote { background: var(--dsw-alias-markdown-tag); color: var(--dsw-alias-label-secondary); }
.dsh-scm-pill.is-tag { background: var(--dsw-alias-markdown-tag); color: var(--dsw-alias-state-warn-label); }
.dsh-scm-pill svg { flex: none; }
/* 「有提交没推送」的云：VSCode 的图表也把它挂在当前分支标签旁边 */
.dsh-scm-cloud { display: inline-flex; flex: none; color: var(--dsw-alias-state-business-primary); }
.dsh-scm-graph-empty { padding: 6px 8px 8px 28px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
/*
  ── tooltip 的字号 ──

  用户："我鼠标放到图标上面，会出现字体，但是现在字体太大了。"

  平台的 .bubble 写死 13px/20px（CSS Module 哈希类名，够不着），但它给气泡留了
  data-side 属性，而**不带 portal** 的气泡就渲染在 .dsh-scm 子树里 ——
  所以这一条只改我们自己的 tooltip，别的插件不受影响（这就是不用 portal 的原因）。
  11px/16px 和面板里那些小字（分支胶囊、kbd 提示）一个字号。

  ⚠️ 这个字符串是模板串：注释里**不能出现反引号**（踩过三次了，见 README 坑）。
*/
.dsh-scm [data-side], .dsh-scm-diff [data-side] { font-size: 11px; line-height: 16px; padding: 3px 6px; border-radius: var(--dsw-radius-sm); }
@keyframes dsh-scm-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
.dsh-scm-kbd { font-family: ${MONO}; font-size: 11px; color: var(--dsw-alias-label-dimmed); }

/*
 * diff 视图占着内容区时**收掉对话输入框**（用户："把 diff 的时候，那个对话框隐藏吧"）。
 *
 * 为什么是藏而不是不渲染：平台的 conversation.composer 链式槽在渲染期求值、永远
 * 慢一帧（同一个坑在 files 插件的 marker.ts 里记过）。宿主在座位
 * [data-composer-seat] 上挂了 ResizeObserver，display:none 之后内容区会自动长回来，
 * 我们的定高 hook 再按新窗口高度量。
 *
 * 两个选择器都写：宿主换 DOM 结构时至少有一个还能命中。
 * 这是模板字符串：注释里不能出现反引号。
 */
html.dsh-scm-view-active [data-composer-seat],
html.dsh-scm-view-active [data-conversation-region="composer"] {
  display: none !important;
}

/*
 * ── 左右对比（官方「变更视图」那种两栏）──────────────────────────────
 *
 * 行高 / 行号列宽 / 等宽字体 / 增删底色**全部照官方变更视图那套令牌**：
 *   · 行 22px、行号列 3.5em、字体 var(--dsw-font-markdown-code-block)
 *   · 增删底色 var(--dsw-alias-file-diff-added-bg) / -deleted-bg
 *   · 行号底色 ...-gutter、行号字色 ...-marker（官方是行号单独一块底色）
 *   · 空半格用官方那句 color-mix 的等价写法（--forge-diff-empty 同一个配方）
 *
 * ## 不折行：两半各自一个滚动容器（用户第三轮反馈）
 *
 * 用户原话："把文件放在窗口里面，一人一半，然后再这一半里面超出的再出现滚动条，
 * 你参考官方呀。" —— 所以整块**不横向滚**（.dsh-scm-split 自己 overflow:hidden），
 * 左右各 50%（.dsh-scm-split-pane flex:1 1 0），每一半自己 overflow:auto：
 * 长行在自己那一半里横向滚动，两半的竖向滚动由组件联动。
 *
 * ## 折行：两半共享一个 grid（行 display:contents）
 *
 * 行高由同一行网格决定，不会左右错行；列宽两等分，不需要横向滚动。
 *
 * ⚠️ 这段注释在模板字符串里：不能出现反引号。
 */
.dsh-scm-split { --dsh-scm-diff-fill: var(--dsw-static-neutral-50); --dsh-scm-diff-empty: color-mix(in srgb, var(--dsw-alias-interactive-bg-hover) 50%, transparent); height: 100%; overflow: hidden; font: var(--dsw-font-markdown-code-block); }
body[data-ds-dark-theme] .dsh-scm-split { --dsh-scm-diff-fill: var(--dsw-static-neutral-850); }
/* 不折行：两半各自滚动 */
.dsh-scm-split-panes { display: flex; height: 100%; align-items: stretch; }
.dsh-scm-split-pane { flex: 1 1 0; min-width: 0; height: 100%; overflow: auto; }
.dsh-scm-split-pane + .dsh-scm-split-pane { border-left: .5px solid var(--dsw-alias-border-l3); }
.dsh-scm-split-line { display: grid; grid-template-columns: 3.5em max-content; width: max-content; min-width: 100%; min-height: 22px; line-height: 22px; box-sizing: border-box; }
.dsh-scm-split-line.is-empty { display: block; width: auto; min-width: 100%; background: var(--dsh-scm-diff-empty); }
.dsh-scm-split-line.is-hunk, .dsh-scm-split-line.is-meta { grid-template-columns: max-content; background: var(--dsh-scm-diff-fill); color: var(--dsw-alias-label-tertiary); padding: 0 12px; }
.dsh-scm-split-line.is-hunk { color: var(--dsw-alias-label-secondary); }
.dsh-scm-split-line.is-add { background: var(--dsw-alias-file-diff-added-bg); }
.dsh-scm-split-line.is-del { background: var(--dsw-alias-file-diff-deleted-bg); }
.dsh-scm-split-line.is-add .dsh-scm-split-no { background: var(--dsw-alias-file-diff-added-gutter); color: var(--dsw-alias-file-diff-added-marker); }
.dsh-scm-split-line.is-del .dsh-scm-split-no { background: var(--dsw-alias-file-diff-deleted-gutter); color: var(--dsw-alias-file-diff-deleted-marker); }
/* 折行：两半共享 grid */
.dsh-scm-split[data-scm-split-wrap] { overflow: auto; }
.dsh-scm-split-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); align-content: start; min-width: 100%; }
.dsh-scm-split-row { display: contents; }
.dsh-scm-split-cell { display: grid; grid-template-columns: 3.5em minmax(0, 1fr); min-width: 0; box-sizing: border-box; }
.dsh-scm-split-row > .dsh-scm-split-cell:nth-child(2) { border-left: .5px solid var(--dsw-alias-border-l3); }
.dsh-scm-split-hunk, .dsh-scm-split-meta { grid-column: 1 / -1; background: var(--dsh-scm-diff-fill); color: var(--dsw-alias-label-tertiary); min-height: 22px; line-height: 22px; padding: 0 12px; white-space: pre; overflow: hidden; text-overflow: ellipsis; }
.dsh-scm-split-hunk { color: var(--dsw-alias-label-secondary); }
.dsh-scm-split-cell.is-add { background: var(--dsw-alias-file-diff-added-bg); }
.dsh-scm-split-cell.is-del { background: var(--dsw-alias-file-diff-deleted-bg); }
.dsh-scm-split-cell.is-add .dsh-scm-split-no { background: var(--dsw-alias-file-diff-added-gutter); color: var(--dsw-alias-file-diff-added-marker); }
.dsh-scm-split-cell.is-del .dsh-scm-split-no { background: var(--dsw-alias-file-diff-deleted-gutter); color: var(--dsw-alias-file-diff-deleted-marker); }
.dsh-scm-split-cell.is-context .dsh-scm-split-text { color: var(--dsw-alias-label-secondary); }
.dsh-scm-split-cell.is-empty { background: var(--dsh-scm-diff-empty); }
/* 行号 / 正文：两种排布共用 */
.dsh-scm-split-no { color: var(--dsw-alias-label-tertiary); text-align: right; padding-right: 6px; user-select: none; }
.dsh-scm-split-text { padding: 0 16px 0 6px; white-space: pre; }
.dsh-scm-split[data-scm-split-wrap] .dsh-scm-split-text { white-space: pre-wrap; overflow-wrap: anywhere; }
/* 布局开关（一个按钮，图标旋转表示"已切到单栏"，和官方那个 compare 按钮同一套语义） */
.dsh-scm-icon-rotated { display: inline-flex; transform: rotate(90deg); }
/*
 * 右键菜单的**根包裹元素**：菜单列表就地绝对定位在 0×0 的 fixed 包裹元素里
 * （见 ContextMenu 的文件头），没有平台 portal 列表自带的 z-index: 1100，所以
 * 在这里把层级补回来（面板宿主 25 / 40，菜单必须永远在最上层）。
 *
 * 这段注释在模板字符串里：不能出现反引号。
 */
.dsh-scm-menu-root { z-index: 1100; }
`

/** 把样式表挂进面板（跟着面板一起卸载）。 */
export function ScmStyles(): ReactNode {
  return <style>{SCM_CSS}</style>
}

/**
 * 「放弃更改」的图标 —— 回退箭头（↩），不是垃圾桶。
 *
 * ⚠️ 平台的图标集（280 个）里**没有**撤销/回退字形，最接近的只有 Trash / Refresh /
 * ChevronLeft，而 VSCode 的 "Discard Changes" 用的正是这种回退箭头
 * （用户："你现在的是删除图标。你要换那种撤销图标"）。
 * 所以这里按平台图标的画法自己画一个：16×16、`fill="none"`、
 * `stroke="currentColor"`、`stroke-width 1` —— 和 `IconRefreshOutlineArtwork`
 * 完全同一套约定，放进一排图标里看不出是外来的。
 * @param props.size - 边长，默认 16（行内按钮 16、菜单里 14）。
 */
export function DiscardIcon({ size = 16 }: { size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      strokeWidth={1}
    >
      {/* 横向的杆 + 向右下的四分之一圆弧（尾巴） */}
      <path d="M4 8h5.25A3.75 3.75 0 0 1 13 11.75" stroke="currentColor" />
      {/* 向左的箭头 */}
      <path d="M6.75 4.75 3.5 8l3.25 3.25" stroke="currentColor" />
    </svg>
  )
}

/**
 * 「在编辑器中打开」的图标 —— 一个带标题栏的小窗口，右下角一支斜放的铅笔。
 *
 * 平台最接近的 `IconCodeOutlineRegular` 画出来是一个 `#`，放进菜单里既不像
 * 编辑器也不好看（用户："你这个图标也太丑了"）。按平台图标的约定自己画：
 * 16×16、`fill="none"`、`stroke="currentColor"`，圆角线条比默认的尖角更柔和。
 * 「窗口 + 铅笔」对应的是编辑器本身，不和「放弃更改」的 ↩、「打开文件」的
 * 分栏图标撞语义。
 * @param props.size - 边长，默认 16（菜单里用 14）。
 */
export function EditorIcon({ size = 16 }: { size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      stroke="currentColor"
      strokeWidth={1.15}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {/* 编辑器的窗口轮廓：右下角留空给铅笔 */}
      <path d="M8.6 13.6H3.6A1.6 1.6 0 0 1 2 12V3.9a1.6 1.6 0 0 1 1.6-1.6h8.2A1.6 1.6 0 0 1 13.4 3.9v3.2" />
      {/* 标题栏分隔线 */}
      <path d="M2.1 5.5h11.2" />
      {/* 斜放的铅笔（笔尖朝左下，笔尾朝右上） */}
      <path d="M12.9 7.75a1.25 1.25 0 0 1 1.77 1.77l-4.55 4.55-2.45.68.68-2.45 4.55-4.55Z" />
      <path d="m11.9 8.75 1.77 1.77" />
    </svg>
  )
}

/** 一个只有图标的小按钮（悬停出提示）。 */
export function IconAction({
  label,
  icon,
  onClick,
  danger,
  disabled,
  pinned,
  active,
  text,
  testId,
}: {
  label: string
  icon: ReactNode
  onClick: () => void
  danger?: boolean
  disabled?: boolean
  /** 常显（不跟随 hover）。 */
  pinned?: boolean
  /** 开关态（VSCode 的 toggle action）：按下时底色高亮 + `aria-pressed`。 */
  active?: boolean
  /** 图标后面的小字（图表工具条的「自动」就是这么写的）。 */
  text?: string
  /** 探针用的 `data-*` 钩子（例如 `data-scm-close`）。 */
  testId?: string
}): ReactNode {
  const button = (
    <Button
      // ⚠️ 不能用 `variant="toolbar"`：平台给它一块灰色圆角底，一排图标看着像按钮墙
      //    （用户："你那几个按钮为什么要有背景颜色呀，去掉好丑"）。ghost = 无底色，
      //    悬停才出浅底。
      variant="ghost"
      size="sm"
      disabled={disabled ?? false}
      aria-label={label}
      {...(active === undefined ? {} : { 'aria-pressed': active })}
      {...(testId === undefined ? {} : { [testId]: '' })}
      className={[
        pinned === true ? 'is-pinned' : '',
        danger === true ? 'is-danger' : '',
        active === true ? 'is-active' : '',
        text === undefined ? '' : 'is-text',
      ]
        .filter((name) => name !== '')
        .join(' ')}
      style={{
        padding: text === undefined ? 2 : '0 5px',
        height: 22,
        minHeight: 22,
        background: 'transparent',
        // ⚠️ 图标颜色**不随 danger 变红**：VSCode 的行内按钮平时也是图标色，
        //    红色只出现在悬停底色和菜单项上。之前这里写的是
        //    `--dsw-alias-label-error` —— 那个令牌根本不存在（静默回退成继承色），
        //    顺带一起修掉：危险态改成**悬停底色**（见下面 .is-danger 的 CSS）。
        color: 'var(--dsw-alias-label-secondary)',
      }}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
    >
      {icon}
      {text === undefined ? null : <span className="dsh-scm-action-text">{text}</span>}
    </Button>
  )
  return <Tooltip {...TIP_PLACEMENT} label={label}>{button}</Tooltip>
}

/**
 * 面板里所有图标 tooltip 的统一定位。
 *
 * 用户反馈："我鼠标放到图标上面，会出现字体，但是现在字体太大了，并且显示的地方
 * 有问题覆盖了图标按钮了。" 平台 `Tooltip` 的默认是 `side: 'right'` ——
 * 我们的图标全都贴着面板**右边缘**，气泡右边没地方放，平台的视口贴合会把它
 * 拉回来盖在图标上；再加上 `width: max-content`（上限半个视口），
 * 一句"自动刷新（HEAD 变化时重新读取）"就成了一块盖住按钮的大板子。
 *
 * 所以统一改成：**放在图标正下方、右对齐**（`align: 'end'` 让气泡右边缘贴住
 * 图标右边缘，不会往左铺开），`gap` 压到 4px，`maxWidth` 限到 220px（长句折行，
 * 而不是横着长出去）。
 *
 * ⚠️ **故意不用 `portal`**：气泡留在 `.dsh-scm` 子树里，下面那条
 * `.dsh-scm [data-side]` 规则才够得着它 —— 平台的 `.bubble` 是 CSS Module 的
 * 哈希类名，除了 `data-side` 这个属性没有别的抓手，而 `portal: true` 会把气泡
 * 挂到 `document.body` 上，那条规则就管不到（只能写成全局 `[data-portal]`，
 * 那会连别的插件的 tooltip 一起改掉，不能干）。
 *
 * 裁剪问题不用担心：平台的气泡是 `position: fixed`，而我们的祖先里没有
 * transform / filter（那才会把它变成 fixed 的包含块），所以滚动容器裁不到它。
 */
const TIP_PLACEMENT = {
  side: 'bottom',
  align: 'end',
  gap: 4,
  maxWidth: 220,
} as const

/**
 * 「图表」工具条上「自动」那颗图标 —— 提交图的字形（三个节点 + 连线）。
 *
 * ⚠️ 和 `DiscardIcon` 同样的理由：平台的 280 个图标里**没有**"提交图/泳道"这个
 * 字形（最接近的 `IconBranchOutlineRegular` 是分支，一眼看着像"切分支"而不是
 * "图表"）。按平台图标的约定自己画一个：16×16、`fill="none"`、
 * `stroke="currentColor"`、`stroke-width 1`。
 * @param props.size - 边长，默认 16。
 */
export function GraphIcon({ size = 16 }: { size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      strokeWidth={1}
    >
      {/* 主干：上面那个节点连到下面的节点 */}
      <path d="M4.5 5.6v4.8" stroke="currentColor" />
      {/* 岔出去的一条分支（曲线，和 git 图里的合并线一个样子） */}
      <path d="M4.9 4.3h1.6c1.4 0 2 .8 2.6 1.7l1 1.5" stroke="currentColor" />
      <circle cx="4.5" cy="4" r="1.6" stroke="currentColor" />
      <circle cx="4.5" cy="12" r="1.6" stroke="currentColor" />
      <circle cx="12" cy="9" r="1.6" stroke="currentColor" />
    </svg>
  )
}

/**
 * 「拉取」的图标：向下的箭头 + 一条底线（git 里 pull = 取回来再并到本地）。
 *
 * 为什么自己画：平台的箭头类字形只有 `IconDownloadOutlineRegular`（↓ + 托盘，
 * 已经给「抓取」用了）和 `IconRightUpOutlineRegular`（↗，给「推送」用了）。
 * 参考图里抓取和拉取都是同一颗 ↓ —— 两颗一模一样的图标挂不同 tooltip，
 * 用户根本分不出哪个是哪个，所以拉取单独画一颗。
 * @param props.size - 边长，默认 16。
 */
export function PullIcon({ size = 16 }: { size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.2v7.1" />
      <path d="M5.1 6.5 8 9.4l2.9-2.9" />
      <path d="M2.6 12.6h10.8" />
    </svg>
  )
}

/**
 * 「有提交没推送」的云朵（VSCode 的图表就在当前分支标签旁边挂这个）。
 *
 * 同样是自己画的：平台图标集里没有云（只有 `IconGlobeOutlineRegular` 和
 * `IconRightUpOutlineRegular`，前者是"远端"、后者是"发布分支"，都不是
 * "本地攒着没推上去"这个意思）。
 * @param props.size - 边长，默认 14。
 */
export function CloudIcon({ size = 14 }: { size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      strokeWidth={1}
    >
      <path
        d="M4.6 12.2h6.7a2.4 2.4 0 0 0 .3-4.78 3.8 3.8 0 0 0-7.3-.78A2.6 2.6 0 0 0 4.6 12.2Z"
        stroke="currentColor"
      />
    </svg>
  )
}

/** 快速选择里的一项。 */
export interface PickItem {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly detail?: string
  readonly icon?: ReactNode
  readonly picked?: boolean
  readonly danger?: boolean
  /** 分组标题（同组连续排列）。 */
  readonly group?: string
  readonly disabled?: boolean
}

/**
 * 快速选择（VSCode 的 Quick Pick）。
 *
 * 搜索框 + 列表 + 回车选中，键盘上下走；`filter` 默认按 label/description 做
 * 不区分大小写的包含匹配。
 */
export function QuickPick({
  open,
  title,
  description,
  placeholder,
  items,
  onPick,
  onClose,
  emptyText,
  footer,
}: {
  open: boolean
  title: string
  description?: string
  placeholder?: string
  items: readonly PickItem[]
  onPick: (id: string) => void
  onClose: () => void
  emptyText?: string
  footer?: ReactNode
}): ReactNode {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)

  // 每次打开都从空查询开始：上一次的过滤词留着只会让人以为"列表少了一半"。
  useEffect(() => {
    if (open) {
      setQuery('')
      setActive(0)
    }
  }, [open])

  const needle = query.trim().toLowerCase()
  const shown = items.filter(
    (item) =>
      needle === '' ||
      item.label.toLowerCase().includes(needle) ||
      (item.description ?? '').toLowerCase().includes(needle) ||
      (item.detail ?? '').toLowerCase().includes(needle),
  )

  const pick = (index: number): void => {
    const item = shown[index]
    if (item === undefined || item.disabled === true) return
    onPick(item.id)
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      {...(description === undefined ? {} : { description })}
      closeLabel={t('ui.close')}
      /* 宽度和"能不能滚"都写在卡片上 —— 平台默认 380px 装不下带说明的列表，
         见 SCM_CSS 里 `.dsh-scm-modal` 那段注释。 */
      className="dsh-scm-modal is-pick"
      contentClassName="dsh-scm-modal-content"
    >
      <div className="dsh-scm-pick">
        <Input
          autoFocus
          value={query}
          placeholder={placeholder ?? t('ui.typeFilter')}
          onChange={(event) => {
            setQuery(event.target.value)
            setActive(0)
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setActive((current) => Math.min(current + 1, shown.length - 1))
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              setActive((current) => Math.max(current - 1, 0))
            } else if (event.key === 'Enter') {
              event.preventDefault()
              pick(active)
            }
          }}
        />
        <div className="dsh-scm-pick-list" data-scm-pick="">
          {shown.length === 0 ? (
            <div className="dsh-scm-pick-group">{emptyText ?? t('ui.matches')}</div>
          ) : (
            shown.map((item, index) => (
              <div key={item.id}>
                {item.group !== undefined && item.group !== shown[index - 1]?.group ? (
                  <div className="dsh-scm-pick-group">{item.group}</div>
                ) : null}
                <div
                  className={`dsh-scm-pick-item${index === active ? ' is-active' : ''}${item.picked === true ? ' is-picked' : ''}`}
                  data-scm-pick-item={item.id}
                  role="button"
                  tabIndex={-1}
                  style={
                    item.disabled === true
                      ? { opacity: 0.5, cursor: 'default' }
                      : item.danger === true
                        ? { color: 'var(--dsw-alias-state-error-primary)' }
                        : undefined
                  }
                  onMouseEnter={() => setActive(index)}
                  onClick={() => pick(index)}
                >
                  {item.icon === undefined ? null : <span style={{ display: 'flex' }}>{item.icon}</span>}
                  <span className="dsh-scm-pick-main">
                    <span className="dsh-scm-pick-label" style={{ display: 'block' }}>
                      {item.label}
                    </span>
                    {item.detail === undefined ? null : (
                      <span className="dsh-scm-pick-detail" style={{ display: 'block' }}>
                        {item.detail}
                      </span>
                    )}
                  </span>
                  {item.description === undefined ? null : (
                    <span className="dsh-scm-pick-detail" style={{ maxWidth: 200 }}>
                      {item.description}
                    </span>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
        {footer}
      </div>
    </Modal>
  )
}

/** 表单里的一项。 */
export interface FormField {
  readonly name: string
  readonly label: string
  readonly placeholder?: string
  readonly value?: string
  readonly type?: 'text' | 'password' | 'textarea'
  readonly hint?: string
  /** 只读展示（比如凭据框里不能改的主机名）。 */
  readonly readOnly?: boolean
}

/** 表单对话框。 */
export function FormDialog({
  open,
  title,
  description,
  fields,
  submitLabel,
  onSubmit,
  onClose,
  extra,
}: {
  open: boolean
  title: string
  description?: string
  fields: readonly FormField[]
  submitLabel: string
  onSubmit: (values: Record<string, string>) => void
  onClose: () => void
  /** 表单上方的附加内容（比如风险提示）。 */
  extra?: ReactNode
}): ReactNode {
  const [values, setValues] = useState<Record<string, string>>({})

  useEffect(() => {
    if (!open) return
    const initial: Record<string, string> = {}
    for (const field of fields) initial[field.name] = field.value ?? ''
    setValues(initial)
    // fields 每次渲染都是新数组，不能进依赖 —— 用 open 边沿触发即可。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const set = (name: string, value: string): void => setValues((current) => ({ ...current, [name]: value }))

  const submit = (): void => {
    // 密码以外的字段做一次 trim：git 的引用名对空白很敏感，多一个空格就是一个
    // 合法但找不到的分支名。
    const cleaned: Record<string, string> = {}
    for (const field of fields) {
      const raw = values[field.name] ?? ''
      cleaned[field.name] = field.type === 'password' ? raw : raw.trim()
    }
    onSubmit(cleaned)
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      {...(description === undefined ? {} : { description })}
      closeLabel={t('ui.close2')}
      className="dsh-scm-modal is-form"
      contentClassName="dsh-scm-modal-content"
      footer={
        <div className="dsh-scm-footer">
          <Button variant="ghost" size="sm" onClick={onClose}>
            {t('ui.cancel')}
          </Button>
          <Button variant="primary" size="sm" onClick={submit} data-scm-submit="">
            {submitLabel}
          </Button>
        </div>
      }
    >
      <div className="dsh-scm-form">
        {extra}
        {fields.map((field, index) => (
          <label className="dsh-scm-field" key={field.name}>
            <span className="dsh-scm-field-label">{field.label}</span>
            {field.type === 'textarea' ? (
              <textarea
                className="dsh-scm-textarea"
                value={values[field.name] ?? ''}
                placeholder={field.placeholder ?? ''}
                readOnly={field.readOnly ?? false}
                data-scm-field={field.name}
                {...(index === 0 ? { 'data-modal-autofocus': true } : {})}
                onChange={(event) => set(field.name, event.target.value)}
              />
            ) : (
              <Input
                type={field.type ?? 'text'}
                value={values[field.name] ?? ''}
                placeholder={field.placeholder ?? ''}
                readOnly={field.readOnly ?? false}
                data-scm-field={field.name}
                {...(index === 0 ? { 'data-modal-autofocus': true } : {})}
                onChange={(event) => set(field.name, event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') submit()
                }}
              />
            )}
            {field.hint === undefined ? null : <span className="dsh-scm-hint">{field.hint}</span>}
          </label>
        ))}
      </div>
    </Modal>
  )
}

/** 危险动作的确认框（沿用平台自带的"勾选后才能确认"）。 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  acknowledgeLabel,
  onConfirm,
  onClose,
}: {
  open: boolean
  title: string
  description: string
  confirmLabel: string
  /** 需要二次勾选时给文案；不给就是普通确认。 */
  acknowledgeLabel?: string
  onConfirm: () => void
  onClose: () => void
}): ReactNode {
  const [acknowledged, setAcknowledged] = useState(false)
  const [plain, setPlain] = useState(false)

  useEffect(() => {
    if (open) {
      setAcknowledged(false)
      setPlain(false)
    }
  }, [open])

  if (acknowledgeLabel === undefined) {
    return (
      <Modal
        open={open}
        onClose={onClose}
        title={title}
        description={description}
        closeLabel={t('ui.close3')}
        className="dsh-scm-modal is-confirm"
        contentClassName="dsh-scm-modal-content"
        footer={
          <div className="dsh-scm-footer">
            <Button variant="ghost" size="sm" onClick={onClose}>
              {t('ui.cancel2')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={plain}
              data-scm-confirm=""
              onClick={() => {
                // 连点两下等于执行两次（`git clean -f` 第二次就没东西可删了，
                // 但 `git push --delete` 会真的发两次请求）。按一次就锁住。
                setPlain(true)
                onConfirm()
              }}
            >
              {confirmLabel}
            </Button>
          </div>
        }
      />
    )
  }
  // 平台自带的 RiskConfirmation 要求"先勾选再确认"，用它就不必自己写一遍。
  return (
    <RiskConfirmation
      open={open}
      title={title}
      description={description}
      acknowledgeLabel={acknowledgeLabel}
      cancelLabel={t('ui.cancel3')}
      closeLabel={t('ui.close4')}
      confirmLabel={confirmLabel}
      acknowledged={acknowledged}
      onAcknowledgedChange={setAcknowledged}
      onCancel={onClose}
      onConfirm={() => {
        onConfirm()
        onClose()
      }}
    />
  )
}

/**
 * 一个带「⋯」图标的菜单触发器（菜单需要一个 anchor 元素）。
 *
 * ⚠️ 这里**必须** `stopPropagation`：这个按钮住在"整行可点"的容器里
 * （仓库行点一下折叠、分组行点一下选中），漏掉它就会出现用户报的那个现象 ——
 * "点项目右边那几个图标，这个项目的折叠组件就折叠了"。
 * 探针 33 钉住了这条（点 ⋯ 后 `data-scm-repo-collapsed` 必须还是 `false`）。
 * @param props.items - 菜单条目。
 * @param props.onSelect - 选中回调。
 * @param props.label - 无障碍标签（也进 tooltip）。
 * @param props.disabled - 禁用。
 * @param props.testId - 探针钩子（`data-*`）。
 */
export function MenuTrigger({
  items,
  onSelect,
  label,
  disabled,
  testId,
}: {
  items: MenuEntry[]
  onSelect: (id: string) => void
  label: string
  disabled?: boolean
  testId?: string
}): ReactNode {
  const [open, setOpen] = useState(false)
  return (
    <Menu
      open={open}
      anchor={
        // tooltip 的定位和 IconAction 完全一致（见 TIP_PLACEMENT）
        <Tooltip {...TIP_PLACEMENT} label={label}>
          <Button
            // 同 IconAction：不要平台的灰底（用户："你那几个按钮为什么要有背景颜色呀"）
            variant="ghost"
            size="sm"
            aria-label={label}
            disabled={disabled ?? false}
            {...(testId === undefined ? {} : { [testId]: '' })}
            style={{
              padding: 2,
              height: 22,
              minHeight: 22,
              background: 'transparent',
              color: 'var(--dsw-alias-label-secondary)',
            }}
            onClick={(event) => {
              event.stopPropagation()
              setOpen((value) => !value)
            }}
          >
            <IconEllipsisOutlineRegular size={16} />
          </Button>
        </Tooltip>
      }
      items={items}
      onSelect={(id) => {
        setOpen(false)
        onSelect(id)
      }}
      onClose={() => setOpen(false)}
      portal
      compact
    />
  )
}

/** 加载中的小圈（平台没有 Spinner 原语，用 loading 字形加一段 CSS 旋转）。 */
export function Spinner({ size = 14 }: { size?: number }): ReactNode {
  return (
    <span className="dsh-scm-spin" style={{ display: 'inline-flex' }} data-scm-spinner="">
      <IconLoadingOutlineRegular size={size} />
    </span>
  )
}

/**
 * 右键 / 点击弹出来的上下文菜单 —— 列表钉在**鼠标位置**。
 *
 * ## 指针锚定用 `anchorPoint`（宿主 0.2.2 API）
 *
 * 右键没有"渲染在原地的触发元素"，只有坐标。宿主 `Menu` 已删除旧的「量矩形」
 * prop，改用 `anchorPoint: { x, y }` —— 坐标系与 `event.clientX/clientY` 一致。
 * 旧写法在运行时会被**静默丢弃**（宿主不 spread 未知 props）。
 *
 * ## 为什么不给 `Menu` 传 `portal`（票 16）
 *
 * `portal` 模式下平台把列表挂到 `body`，再用 CSS anchor positioning
 * （`position-anchor` + `anchor(left/top)`）把它摆在 0×0 包裹元素旁边。这条链在
 * 本宿主里不可靠：`anchor()` 一旦解析不到（或解析到别的 `Menu` 实例的同名锚点 ——
 * 插件与宿主各有一份 `useId` 计数），列表就退回 `.portal` 的静态兜底
 * `bottom/right: 12px`，也就是「菜单跑到窗口右上角 / 右下角、不在光标旁边」。
 *
 * 所以这里只给 `anchorPoint`：包裹元素被 `position: fixed` 钉在手势坐标上，列表
 * 作为它的**绝对定位子节点**落在旁边 —— 纯静态定位，不依赖任何 anchor 解析。
 * 落点（下半屏上翻、贴右边缘往左长）由 `menu-placement.ts` 的纯函数算。
 *
 * ## 整棵菜单 portal 到 `document.body`
 *
 * SCM 面板有滚动 / 裁剪祖先，fixed 定位的包裹元素留在子树里会以那个祖先为包含块
 * （坐标再对也偏），所以用 `createPortal` 把整个 `Menu` 挂到 body。就地渲染的
 * 列表没有平台 portal 列表的 `z-index: 1100`，由 `SCM_CSS` 的
 * `.dsh-scm-menu-root` 补回来。
 *
 * @param props - open / 坐标 / 条目 / 选中回调 / 关闭回调。
 */
export function ContextMenu({
  open,
  x,
  y,
  items,
  onSelect,
  onClose,
}: {
  open: boolean
  x: number
  y: number
  items: MenuEntry[]
  onSelect: (id: string) => void
  onClose: () => void
}): ReactNode {
  if (!open) return null
  const placement = scmMenuPlacementOf({
    x,
    y,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
  })
  return createPortal(
    <Menu
      open
      anchor={<span />}
      anchorPoint={placement.anchorPoint}
      side={placement.side}
      align={placement.align}
      items={items}
      onSelect={(id) => {
        onClose()
        onSelect(id)
      }}
      onClose={onClose}
      className="dsh-scm-menu-root"
      compact
    />,
    document.body,
  )
}
