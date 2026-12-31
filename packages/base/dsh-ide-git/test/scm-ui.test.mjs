// 源码级断言：SCM 面板的**图标与设计令牌**。
//
// 这一组不跑 git、不起浏览器，只读源码 —— 钉住的是"看"的东西：
//   · 「放弃更改」必须是回退箭头（自画的 `DiscardIcon`），不是垃圾桶
//     （用户："你把放弃更改的图标也改了呀，你现在的是删除图标。你要换那种撤销图标"）
//   · 危险态只在悬停底色上体现，图标本身不变红
//   · 不许再用平台里**不存在**的设计令牌（用了会静默回退，颜色/字体悄悄不对）
import { readFileSync, readdirSync } from 'node:fs'
import assert from 'node:assert/strict'
import test from 'node:test'

/**
 * 读源码并**把 CRLF 归一成 LF**。
 *
 * 这个文件里几乎全是"源码级断言"：正则里带着 `\n` 去定位多行片段。Windows 上
 * `core.autocrlf=true` 的 checkout 是 CRLF，不归一的话同一份源码在两套平台上一
 * 边绿一边红（实测一次红了 8 条）。
 */
const readText = (target) => readFileSync(target, 'utf8').replaceAll('\r\n', '\n')

const uiSource = readText(new URL('../src/client/scm/ui.tsx', import.meta.url), 'utf8')
const panelSource = readText(new URL('../src/client/scm/scm-panel.tsx', import.meta.url), 'utf8')

test('DiscardIcon 是自画的回退箭头（平台图标集里没有撤销字形）', () => {
  assert.match(uiSource, /export function DiscardIcon/)
  // 平台图标的约定：16×16、fill none、stroke currentColor、stroke-width 1
  assert.match(uiSource, /viewBox="0 0 16 16"/)
  assert.match(uiSource, /strokeWidth=\{1\}/)
  // 一条横杆 + 向右下的四分之一圆弧（尾巴），加一个向左的箭头
  assert.match(uiSource, /d="M4 8h5\.25A3\.75 3\.75 0 0 1 13 11\.75"/)
  assert.match(uiSource, /d="M6\.75 4\.75 3\.5 8l3\.25 3\.25"/)
})

test('所有「放弃更改」都用 DiscardIcon，垃圾桶只剩「删除分支」', () => {
  const discards = panelSource.match(/<DiscardIcon size=\{(14|16)\} \/>/g) ?? []
  assert.equal(discards.length, 6, '文件行 2 + 分组 2 + 文件菜单 1 + 分组菜单 1')
  const trashes = panelSource.match(/<IconTrashOutlineRegular[^>]*\/>/g) ?? []
  assert.equal(trashes.length, 1, '只剩「删除分支…」用垃圾桶')
  assert.match(panelSource, /delete-branch', label: t\('panel\.deleteBranch'\), icon: <IconTrashOutlineRegular/)
})

test('危险态只在悬停底色上体现，图标本身不变红', () => {
  assert.match(
    uiSource,
    /\.dsh-scm-actions button\.is-danger:hover:not\(:disabled\) \{ background: var\(--dsw-alias-interactive-bg-hover-danger\) !important; \}/,
  )
  assert.match(uiSource, /color: 'var\(--dsw-alias-label-secondary\)'/)
})

test('点行内图标不会连带折叠/选中整行（用户反馈的回归）', () => {
  // 三处"整行可点"的容器都要有守卫：
  //   仓库行（点一下折叠整块）、分组行（点一下选中整组）、文件行（点一下开 diff）
  const guards = panelSource.match(/onClick=\{\(event\) => event\.stopPropagation\(\)\}/g) ?? []
  assert.ok(guards.length >= 3, `仓库行/分组行/文件行的动作区都要 stopPropagation（实测 ${guards.length} 处）`)
  // ⋯ 菜单按钮（它住在仓库行里，是最容易漏的一个）
  assert.match(uiSource, /export function MenuTrigger/)
  assert.match(uiSource, /onClick=\{\(event\) => \{\n\s+event\.stopPropagation\(\)\n\s+setOpen/)
  // 键盘也要挡住：焦点在图标上按回车，不能折叠整块
  const keyGuards = panelSource.match(/if \(event\.target !== event\.currentTarget\) return/g) ?? []
  assert.ok(keyGuards.length >= 3, `Enter 键也要判断焦点（实测 ${keyGuards.length} 处）`)
})

test('「放弃所有更改」只有一个三分支实现：分组行内联按钮 / 右键菜单都走它', () => {
  // 用户报的 bug：分组行内联「放弃所有更改」把未跟踪路径一锅端传给 discard →
  // 宿主拒绝整批，界面弹英文报错且什么都没放弃。修法是把"取消暂存 / 还原 / 删除"
  // 抽到 `client/scm/discard.ts`，所有入口共用。
  assert.match(panelSource, /from '\.\/discard\.js'/)
  assert.match(panelSource, /planDiscard\(files\)/)
  const calls = panelSource.match(/discardFiles\(/g) ?? []
  assert.ok(
    calls.length >= 3,
    `分组内联（staged / unstaged / untracked）+ 右键 discard-all 都要走 discardFiles（实测 ${calls.length} 处）`,
  )
  // 回归闸：分组级「放弃全部」里不许再出现"把所有路径一起传给 discard"的老写法。
  assert.doesNotMatch(
    panelSource,
    /git\.discard\(sessionId, id, paths\)/,
    '分组内联按钮不能再把整组路径直接喂给 discard（未跟踪路径会被端点拒绝）',
  )
})

test('「图表」是**整个面板共用**的一块提交图，高度可拖动', () => {
  const graphView = readText(new URL('../src/client/scm/graph-view.tsx', import.meta.url), 'utf8')
  const graphCore = readText(new URL('../src/client/scm/graph.ts', import.meta.url), 'utf8')
  // ① 共用：面板级只挂一次（不在 RepoSection 里），数据源是"选中的那个仓库"
  assert.equal((panelSource.match(/<GraphPane/g) ?? []).length, 1, '面板里只该有一块图表')
  assert.doesNotMatch(panelSource, /<RepoGraph/, '旧的"每仓库一块"必须已经拿掉')
  assert.match(panelSource, /const \[graphRepo, setGraphRepo\] = useState<string>\(\)/)
  assert.match(graphView, /export function GraphPane/)
  // 用户："我git插件里面的 图表 普通切换项目的删除。不要这样切换。"
  // 表头**不再有仓库选择器**：换仓库只走上方项目联动，表头只报"现在画的是谁"。
  assert.doesNotMatch(graphView, /function RepoPicker/, '仓库选择器组件必须已删掉')
  assert.doesNotMatch(graphView, /data-scm-graph-repo=""/, '表头不许再挂仓库选择器')
  assert.doesNotMatch(graphView, /onSelectRepo/, 'GraphPane 不许再接受"自己换仓库"的回调')
  assert.doesNotMatch(graphView, /data-scm-graph-repo-name/, '表头不再显示仓库名（用户："把红框字体去掉"）')
  assert.doesNotMatch(graphView, /activeName/, '仓库名消歧随表头文字一起删掉')
  assert.doesNotMatch(uiSource, /\.dsh-scm-graph-repo\b/, '表头仓库名样式随文字一起删掉')
  assert.match(graphView, /const active = repos\.find\(\(entry\) => entry\.repo\.id === repoId\) \?\? repos\[0\]/, '当前仓库仍然认 panel 传进来的 repoId')
  // ② 默认收起（展开才 git log）+ 展开后只有选中的仓库会读历史
  assert.match(panelSource, /const \[graphOpen, setGraphOpen\] = useState\(false\)/)
  assert.match(graphView, /if \(!open \|\| active === undefined\) return/)
  // ③ 上下拖动改高度：pointer 事件 + 键盘 + 双击还原 + 上下限
  assert.match(panelSource, /data-scm-graph-resizer=""/)
  assert.match(panelSource, /setPointerCapture\(event\.pointerId\)/)
  assert.match(panelSource, /setGraphHeight\(Math\.min\(limit, Math\.max\(graphMin, Math\.round\(next\)\)\)\)/)
  assert.match(panelSource, /onDoubleClick=\{\(\) => setGraphHeight\(240\)\}/)
  assert.match(panelSource, /event\.key === 'ArrowUp'/)
  assert.match(uiSource, /\.dsh-scm-resizer \{ flex: none; height: 5px; [^}]*cursor: ns-resize;/)
  // ④ 收起时只剩表头一行（不设高度，由内容撑开）；展开时高度来自行内 style
  assert.match(panelSource, /style=\{graphOpen \? \{ height: graphHeight \} : undefined\}/)
  assert.match(uiSource, /\.dsh-scm-graph-body \{ flex: 1 1 auto; min-height: 0; overflow-y: auto;/)
  // ⑤ 工具条七颗：自动 / 只看当前分支 / 抓取 / 拉取 / 推送 / 刷新 / 更多
  // （用探针钩子断言 —— 「只看当前分支」的文案是随状态变的，写死文案会假失败）
  for (const hook of [
    'data-scm-graph-auto',
    'data-scm-graph-current',
    'data-scm-graph-fetch',
    'data-scm-graph-pull',
    'data-scm-graph-push',
    'data-scm-graph-refresh',
  ]) {
    assert.ok(graphView.includes(hook), `工具条缺了 ${hook}`)
  }
  assert.ok(graphView.includes("text={t('graph.auto')}"), '「自动」是图标 + 文字（参考图同款）')
  assert.match(graphView, /<MenuTrigger[\s\S]{0,240}label=\{t\('graph\.moreGraphActions'\)\}/)
  // 泳道图是纯函数算出来的，不是画死在组件里
  assert.match(graphCore, /export function layoutGraph/)
  assert.match(graphCore, /export const LANE_WIDTH = 12/)
  assert.match(graphView, /LANE_COLORS\[index % LANE_COLORS\.length\]/)
  // HEAD 用空心圆环（VSCode 同款）
  assert.match(graphView, /row\.head \? 'var\(--dsw-alias-bg-base\)' : color\(row\.color\)/)
  // ★ 用户 2026-10-23："当有多个分支时，图表的文字离前面的链条太远了。"
  //   列宽改成**按行算**（`GraphRow.width`），不再用整图最大列数统一撑宽。
  assert.match(graphCore, /readonly width: number/, 'GraphRow 要带"本行占几列"')
  assert.match(
    graphView,
    /width=\{row\.width \* LANE_WIDTH\}/,
    '渲染时按本行宽度算图列宽（文字紧跟本行链条）',
  )
  assert.doesNotMatch(
    graphView,
    /const graphWidth = Math\.max\(1, layout\.lanes\) \* LANE_WIDTH/,
    '整图统一列宽必须已经拿掉（那正是文字被推远的根因）',
  )
})

test('弹窗不再被内容撑破（Modal 是 380px 的卡片，内容不许自带 min-width）', () => {
  // ① 内容不许再写 min-width —— 那正是把卡片撑破、文字被切掉的原因
  assert.doesNotMatch(uiSource, /\.dsh-scm-pick \{[^}]*min-width: min\(/)
  assert.doesNotMatch(uiSource, /\.dsh-scm-form \{[^}]*min-width: min\(/)
  assert.match(uiSource, /\.dsh-scm-pick \{[^}]*width: 100%; min-width: 0;/)
  assert.match(uiSource, /\.dsh-scm-form \{[^}]*width: 100%; min-width: 0;/)
  // ② 宽度写在卡片自己身上（Modal 的 className 落在 .dialog 上），两段类名权重更高
  assert.match(uiSource, /\.dsh-scm-modal\.is-pick \{ width: min\(560px, 100%\); \}/)
  assert.match(uiSource, /\.dsh-scm-modal\.is-form \{ width: min\(460px, 100%\); \}/)
  assert.match(uiSource, /className="dsh-scm-modal is-pick"/)
  assert.match(uiSource, /className="dsh-scm-modal is-form"/)
  assert.match(uiSource, /className="dsh-scm-modal is-confirm"/)
  // ③ 长内容要能滚，不能顶出视口
  assert.match(uiSource, /\.dsh-scm-modal-content \{ min-height: 0; overflow-y: auto;/)
  assert.match(uiSource, /contentClassName="dsh-scm-modal-content"/)
})

// ────────────────────────────────────────────────────────────────────
// 第五轮：图表与项目联动 / tooltip / 滚动条 / 提交展开 / 复用平台预览
// ────────────────────────────────────────────────────────────────────

test('① 图表与上面的项目联动：点提交框或仓库行都会切换图表', () => {
  const graphView = readText(new URL('../src/client/scm/graph-view.tsx', import.meta.url), 'utf8')
  // 面板：一个 activateRepo，把图表的仓库设成"用户刚碰的那个"
  assert.match(panelSource, /const activateRepo = useCallback\(\(repoId: string\) => \{\n\s+setGraphRepo\(repoId\)/)
  // 三个触发点：仓库行、提交框、改动文件
  assert.match(panelSource, /onClick=\{\(\) => \{\n\s+\/\/ 联动：点哪个仓库，图表就切到哪个[\s\S]{0,80}onActivate\(\)/)
  assert.match(panelSource, /onFocus=\{onActivate\}/)
  assert.match(panelSource, /onClick=\{onActivate\}/)
  assert.match(panelSource, /onActivate=\{\(\) => activateRepo\(repo\.repo\.id\)\}/)
  // 图表正在画的仓库要能看出来（仓库行左边一条强调线）
  assert.match(panelSource, /graphActive=\{/)
  assert.match(uiSource, /\[data-scm-repo-graph-active='true'\] > \.dsh-scm-repo-head \{ box-shadow: inset 2px 0 0/)
  // 联动**不**顺手把图表弹开（用户只是在提交而已）
  assert.match(panelSource, /不顺手把图表展开/)
  assert.match(graphView, /const \[expanded, setExpanded\] = useState/)
})

test('文件右键菜单有「在编辑器中打开」，走文件插件的 devtoolsFilesNav', () => {
  const editorOpen = readText(new URL('../src/client/scm/editor-open.ts', import.meta.url), 'utf8')
  assert.match(
    panelSource,
    /\{\n\s+id: 'editor',\n\s+label: t\('panel\.openInEditor'\),\n\s+disabled: file\.code === 'D',\n\s+icon: <EditorIcon size=\{14\} \/>,\n\s+\},/,
    '文件右键菜单要新增「在编辑器中打开」，已删除的文件禁用',
  )
  assert.match(uiSource, /export function EditorIcon/, '编辑器菜单用自绘的「窗口 + 铅笔」图标，不用平台的 # 字形')
  assert.match(panelSource, /case 'editor':\n\s+onOpenEditor\(frame, file\.path, staged\)/)
  assert.match(
    panelSource,
    /if \(!openInEditor\(sessionId, repo\.repo\.id, path\)\) \{\n\s+say\(t\('panel\.editorUnavailable'\)\)/,
    '编辑器插件缺席时要给一句可读提示',
  )
  assert.match(panelSource, /import \{ openInEditor \} from '\.\/editor-open\.js'/)
  assert.match(editorOpen, /lookup\?\.get\('devtoolsFilesNav'\)/, '点击时现取服务，不缓存早期 undefined')
  assert.match(editorOpen, /workspacePathOf\(repoId, path\)/, '仓库相对路径要拼成工作区相对路径')
})

test('② 图标 tooltip：小字号 + 放在图标下方（不盖住图标）', () => {
  // 平台 Tooltip 默认 side: 'right'、13px、max-width: 50vw —— 我们的图标贴着
  // 面板右边缘，气泡会被视口贴合推回来盖住按钮，字号也偏大。
  assert.match(uiSource, /const TIP_PLACEMENT = \{\n\s+side: 'bottom',\n\s+align: 'end',\n\s+gap: 4,\n\s+maxWidth: 220,/)
  assert.match(uiSource, /return <Tooltip \{\.\.\.TIP_PLACEMENT\} label=\{label\}>\{button\}<\/Tooltip>/)
  // ⋯ 菜单也要有 tooltip（原来只有 aria-label，鼠标悬停什么都没有）
  assert.match(uiSource, /<Tooltip \{\.\.\.TIP_PLACEMENT\} label=\{label\}>\n\s+<Button/)
  // 字号：平台的 .bubble 是 CSS Module 哈希类名，唯一抓手是 data-side 属性；
  // 所以气泡**不能 portal**（portal 会挂到 body 上，规则就够不着了）。
  // （Menu 的 portal 是另一回事：只有 Tooltip 不能 portal，见下面那句注释。）
  assert.match(uiSource, /\*\*故意不用 `portal`\*\*/)
  assert.match(uiSource, /\.dsh-scm \[data-side\], \.dsh-scm-diff \[data-side\] \{ font-size: 11px; line-height: 16px;/)
  // 表头已经不再显示仓库名，对应的仓库名 tooltip 也一起删掉
  const graphView = readText(new URL('../src/client/scm/graph-view.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(graphView, /title=\{current === undefined \? '选择仓库'/)
  assert.doesNotMatch(graphView, /graph\.followsActiveRepo/, '表头不再挂仓库名 tooltip')
})

test('③ 图表正文真的会滚（少一条 flex 规则就永远不滚）', () => {
  // ⚠️ 这条是这一轮最隐蔽的 bug：GraphPane 的根元素 .dsh-scm-graph 以前**没有样式**，
  //    于是 display: block、高度由内容撑开 —— 200 条提交 = 4400px 直接溢出 240px 的
  //    pane，面板自己滚，正文那个 overflow-y: auto 永远不触发
  //    （实测 clientHeight === scrollHeight === 2138）。
  assert.match(uiSource, /\.dsh-scm-graph \{ flex: 1 1 auto; display: flex; flex-direction: column; min-height: 0; \}/)
  assert.match(uiSource, /\.dsh-scm-graph-body \{ flex: 1 1 auto; min-height: 0; overflow-y: auto;/)
  assert.match(uiSource, /scrollbar-gutter: stable/)
  // 滚动条的**样子**交给平台全局样式（5px、主题色），别自己抄一份：
  // 一旦写 scrollbar-width / scrollbar-color，Chrome 会把 ::-webkit-scrollbar 整套忽略。
  assert.doesNotMatch(uiSource, /scrollbar-width: thin/)
  assert.doesNotMatch(uiSource, /scrollbar-color:/)
})

test('④ 提交行点一下展开改动文件，点文件看 diff', () => {
  const graphView = readText(new URL('../src/client/scm/graph-view.tsx', import.meta.url), 'utf8')
  const stateSource = readText(new URL('../src/client/scm/state.ts', import.meta.url), 'utf8')
  const diffPanel = readText(new URL('../src/client/scm/diff-panel.tsx', import.meta.url), 'utf8')
  // 交互照 VSCode：左键展开/收起，右键出动作菜单，悬停出现 ⋯
  assert.match(graphView, /onClick=\{onToggle\}/)
  assert.match(graphView, /onContextMenu=\{\(event\) => \{\n\s+event\.preventDefault\(\)\n\s+onMenu\(event\.clientX, event\.clientY\)/)
  assert.match(graphView, /data-scm-commit-expanded=\{expanded \? 'true' : 'false'\}/)
  assert.match(graphView, /data-scm-commit-file=\{`\$\{file\.status\}:\$\{file\.path\}`\}/)
  // 展开的文件行里泳道不能断（否则图被劈成两半）
  assert.match(graphView, /只画竖线：起止都连上，图不会因为展开而断开/)
  // 文件列表按需读（200 条提交一次性全读 = 200 次 git 调用），读过就缓存
  assert.match(graphView, /client\.git\.commitFiles\(sessionId, activeId, commit\.sha\)/)
  assert.match(graphView, /\[commit\.sha\]: 'loading'/)
  // diff 页签支持"历史版本"：target 上多一个 commit，数据来源换成 commitDiff
  assert.match(stateSource, /readonly commit\?: string/)
  assert.match(diffPanel, /client\.git\.commitDiff\(target\.sessionId, target\.repo, target\.commit, target\.path\)/)
  assert.match(diffPanel, /data-scm-diff-commit=/)
})

test('⑦ diff 页签的正文是块级容器（短行的 diff 不能缩成一小条）', () => {
  // 平台的 DiffBlock 卡片是块级 div：放进 flex 行容器里就成了 flex 项，
  // flex-grow 默认 0 → 按**内容宽度**收缩。短行的 diff 只有两三百 px 宽，
  // 右边空一大块，而且每个文件的宽度都不一样 ——
  // 用户：「如果有些 diff 内容短，宽度短，右边就缺了一大段，不统一了」。
  assert.match(
    uiSource,
    /\.dsh-scm-diff-body \{ display: block; flex: 1 1 auto; min-height: 0; overflow: auto; \}/,
  )
  assert.doesNotMatch(uiSource, /\.dsh-scm-diff-body \{[^}]*display: flex/, '正文不能是 flex 容器')
  // 自己画的那套（文件栏 / hunk / 行号 / 并排）已经删干净 —— 死规则会和新的互相覆盖
  assert.doesNotMatch(uiSource, /\.dsh-scm-diff-rail/, '旧的文件栏规则要删掉')
  assert.doesNotMatch(uiSource, /\.dsh-scm-line \{/, '旧的行号规则要删掉')
  assert.doesNotMatch(uiSource, /\.dsh-scm-hunk/, '旧的 hunk 规则要删掉')
})

test('⑧ diff 页签的 × 长在平台页签里（VSCode 那种「名字 + ×」）', () => {
  const diffPanel = readText(new URL('../src/client/scm/diff-panel.tsx', import.meta.url), 'utf8')
  // 用户："我想要你的关闭图标是放在红框位置呀"（红框画在页签名右边）。
  // 平台的 `conversation.view` 页签条是 `tabs.map((tab) => <button role="tab">{tab.label}</button>)`
  // —— 没有槽位、label 只有字符串，所以只能把按钮插进那个页签节点。
  assert.match(diffPanel, /const TAB_STRIP = '\[data-conversation-tabs\]'/, '平台页签条的选择器只有一处')
  assert.match(diffPanel, /\$\{TAB_STRIP\} \[role="tab"\]/, '按页签名找平台页签')
  assert.match(diffPanel, /el\.className = 'dsh-scm-tab-close'/)
  assert.match(diffPanel, /host\.appendChild\(el\)/, '× 插在页签名后面')
  // ⚠️ 必须走原生 DOM，不能用 portal：页签节点是平台的、换文件时会被整个换掉，
  //    portal 的 container 一换就炸 removeChild，整个 conversation.session 槽位跟着崩
  //    （实测：切一次文件，diff 区就空了）。
  assert.doesNotMatch(diffPanel, /createPortal/, 'portal 换 container 会炸，别再用')
  assert.match(diffPanel, /event\.stopPropagation\(\)/, '点击不许连带切页签')
  // 页签是平台渲染的、节点会被换掉（换文件是注销再注册）：盯着 body 重新挂
  // 页签是平台渲染的、节点会被换掉（换文件是注销再注册）：盯着 body 重新挂，
  // 但先筛掉"没动到页签条"的变更（AI 跑起来时 body 每秒几百批变更，见测试 ⑪）
  assert.match(diffPanel, /new MutationObserver\(\(records\) => \{/)
  assert.match(diffPanel, /observer\.observe\(document\.body, \{ childList: true, subtree: true \}\)/)
  // 插不进去时（平台改了 DOM / 空白会话整个标题栏都不渲染）退回标题栏 —— 别让用户关不掉
  assert.match(diffPanel, /\{tabCloseInTab \? null : \(\n\s+<IconAction/, '退回标题栏的 ×')
  assert.match(diffPanel, /testId="data-scm-close"/)
  // ── 0.2.2 的回归：页签名被平台包进了 span.tabLabel（display: block）──
  //
  // 0.2.1 里页签名是**裸文本节点**，× 是行内元素，两个行内盒自然排在同一行；
  // 0.2.2 把名字包成块级 span 之后，× 只能折到第二行（用户截图：× 吊在文件名下面，
  // 页签被撑成两行高）。
  //
  // 修法不是再写一条 CSS：折行发生在**父元素**（平台那个 button）的排版里，
  // 所以必须在 attach 时把宿主改成一行，摘 × 时再把行内样式还回去。
  assert.match(diffPanel, /restoreRow = adoptTabRow\(host\)/, 'attach 时把平台页签改成一行')
  assert.match(diffPanel, /restoreRow\?\.\(\)/, '摘 × 时把页签样式还回去')
  assert.match(diffPanel, /host\.style\.display = 'inline-flex'/, '页签按钮排成一行')
  assert.match(diffPanel, /host\.style\.alignItems = 'center'/, '标题和 × 垂直居中')
  // × 自己的样式里不该再有 vertical-align：flex 行里它不起作用，留着会误导下一个人
  assert.doesNotMatch(uiSource, /\.dsh-scm-tab-close \{[^}]*vertical-align/, 'flex 行里不该再用 vertical-align')
})

test('⑨ 平台 DiffBlock 自带那条工具条藏掉（别叠成两个头）', () => {
  // 用户："怎么会有2个头，有问题吧" —— 上面是我们那行（文件名/目录/状态/统计/刷新），
  // 下面是平台 DiffBlock 自带的（语言标签/折行/复制）。
  assert.match(
    uiSource,
    /\.dsh-scm-diffblock \[data-code-block-banner\] \{ display: none; \}/,
    '按平台的稳定标记藏',
  )
  // ⚠️ 不许用位置选择器：平台一调整子节点顺序就会把 diff 正文一起藏掉
  assert.doesNotMatch(uiSource, /\.dsh-scm-diffblock > div:first-child/, '别用 :first-child 藏')
  // 只能藏在我们的 diff 卡片里，不能影响对话里的代码块（同一个组件）
  assert.doesNotMatch(uiSource, /^\[data-code-block-banner\]/m, '规则必须带 .dsh-scm-diffblock 前缀')
})

test('⑩ diff 标题栏固定住（滚 diff 的时候不跟着跑）', () => {
  // 用户：「你加的那个头最好固定住」。
  assert.match(uiSource, /\.dsh-scm-diff-head \{ position: sticky; top: 0; z-index: 1;/)
  // ⚠️ 从标题栏到平台的滚动容器（会话的 scrollBody）之间**不能有 overflow: hidden**：
  //    sticky 会认那个不滚的盒子当滚动容器，头照样跟着内容滚走
  //    （实测：滚到底时 head 的 top 跑到 -2782px）。
  assert.doesNotMatch(uiSource, /\.dsh-scm-diff \{[^}]*overflow: hidden/, '.dsh-scm-diff 不能裁剪')
  // 固定住的头必须有底色，否则 diff 行会从它底下透出来
  assert.match(uiSource, /\.dsh-scm-diff-head \{[^}]*background: var\(--dsw-alias-bg-base\)/)
})

test('⑪ AI 在跑的时候 diff 不会一直重拉（target 必须是稳定引用）', () => {
  const diffPanel = readText(new URL('../src/client/scm/diff-panel.tsx', import.meta.url), 'utf8')
  // 用户：「ai在跑的时候，diff预览页面就会一直刷新。」
  // 内联 { ...state.target, sessionId } 每次渲染都是新对象 → load 的 useCallback 每次
  // 换新函数 → "换文件才重拉" 的 effect 每次都重跑（清空 + 重新请求）。空闲时没人
  // 重渲染，看不出来；AI 一跑（平台不停重渲染 + SCM 摘要不停更新）就变成一直刷新。
  assert.match(
    diffPanel,
    /const target = useMemo\(\n\s+\(\) => \(state\.target === undefined \? undefined : \{ \.\.\.state\.target, sessionId \}\),\n\s+\[state\.target, sessionId\],\n\s+\)/,
    'target 要用 useMemo 稳住引用',
  )
  assert.doesNotMatch(diffPanel, /target=\{target === undefined \? undefined : \{ \.\.\.target, sessionId \}\}/, '不许内联造新对象')
  // load 的依赖只列"真正决定请求"的原始值：对象一换壳就重拉是上一行那个 bug 的放大器
  assert.match(
    diffPanel,
    /\}, \[client, target\?\.sessionId, target\?\.repo, target\?\.path, target\?\.staged, target\?\.commit\]\)/,
  )
  assert.doesNotMatch(diffPanel, /\}, \[client, target\]\)/, 'load 不能依赖整个 target 对象')
  // 页签的 MutationObserver 也不能被流式输出的海量变更拖着跑（只有动到页签条才重新找）
  assert.match(diffPanel, /if \(touchesTabs\(records\)\) attach\(\)/, '先筛一遍变更')
})

test('⑤ 图片这类二进制文件复用平台的文件预览（不自己写预览）', () => {
  const bridge = readText(new URL('../src/client/scm/platform-file.ts', import.meta.url), 'utf8')
  const graphView = readText(new URL('../src/client/scm/graph-view.tsx', import.meta.url), 'utf8')
  const diffPanel = readText(new URL('../src/client/scm/diff-panel.tsx', import.meta.url), 'utf8')
  const indexSource = readText(new URL('../src/client/index.tsx', import.meta.url), 'utf8')
  // 判断依据来自**平台注册表自己的 binaryExtensions**，不是我们自己维护后缀表
  assert.match(bridge, /definition\.binaryExtensions \?\? \[\]/)
  assert.match(bridge, /export function platformSaysBinary/)
  assert.doesNotMatch(bridge, /const BINARY_EXTENSIONS = \[/, '不要自己列后缀')
  // 打开走平台的右栏资源 API
  assert.match(
    bridge,
    /sidebar\.openResource\(fileAddress\(sessionId, workspacePath, workspaceRoots\.get\(sessionId\)\), \{/,
    '平台预览地址要带上工作区根（DSH 0.4 要求绝对路径）',
  )
  assert.match(bridge, /preferNewPane: true/)
  assert.match(bridge, /dsh-resource:\/\/file\/session\//)
  // 两个能力都用 ctx.get() **可选**读：缺一个也不能让整个 inject 回调不执行
  assert.match(indexSource, /installPlatformFiles\(\{/)
  assert.match(indexSource, /get: \(name: string\) => ctx\.get\(name\)/)
  // ⚠️ 转发时 options 不能丢：`preferNewPane` 就在里面。第一版少转了这个参数，
  //    图照样能开、但 Git 面板被顶掉了，而且一点错都不报。
  assert.match(indexSource, /openResource: \(address: string, options\?: \{ preferNewPane\?: boolean \}\) => \{\n\s+scoped\.sidebarRight\.openResource\(address, options\)/)
  assert.match(
    indexSource,
    /exitFullscreen: \(\) => \{[\s\S]*?service\.exitFullscreen\?\.\(\)/,
    'index 必须把 exitFullscreen 显式转给 platform-file（适配对象原本只有 openResource）',
  )
  // 调用点：面板的文件行 + 提交里的文件
  assert.match(panelSource, /platformSaysBinary\(workspacePath\) && openPlatformPreview\(sessionId, workspacePath\)/)
  assert.match(graphView, /platformSaysBinary\(workspacePath\) && openPlatformPreview\(sessionId, workspacePath\)/)
  // DSH 0.4 资源地址必须是绝对路径：Git 拿到 frame.root 后记下来供预览使用
  assert.match(panelSource, /rememberWorkspaceRoot\(sessionId, frame\.root\)/)
  assert.match(bridge, /export function rememberWorkspaceRoot/)
  assert.match(bridge, /workspaceRoots\.get\(sessionId\)/)
  // 全屏右栏会盖住内容区 diff：打开前先退出全屏
  assert.match(bridge, /export function leaveFullscreenForContent/)
  assert.match(bridge, /sidebar\.exitFullscreen\(\)/)
  assert.match(panelSource, /leaveFullscreenForContent\(\)\n\s+openDiffTarget\(/)
  assert.match(graphView, /leaveFullscreenForContent\(\)\n\s+openDiffTarget\(/)
  // 二进制那条路上（我们的 diff 面板）也给一个按钮，兜住"平台注册表不认识这个后缀"
  assert.match(diffPanel, /t\('diff\.openPlatformFile'\)/)
})

test('⑥ 平台预览的接入点写清了两条硬约束', () => {
  const bridge = readText(new URL('../src/client/scm/platform-file.ts', import.meta.url), 'utf8')
  // 为什么不用 inject：缺一个服务整个回调不跑，页签注册会一起消失（踩过的坑）
  assert.match(bridge, /为什么.*不写进.*ctx\.inject|不写进 `ctx\.inject/)
  // 为什么不自己写预览：官方以后加新预览器我们不用改代码
  assert.match(bridge, /官方以后加新预览器|官方加了新预览器/)
})

test('不许再用平台里不存在的设计令牌（会静默回退）', () => {
  const sources = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, dir)
      if (entry.isDirectory()) walk(full)
      else if (/\.tsx?$/.test(entry.name)) sources.push(readText(full))
    }
  }
  walk(new URL('../src/client/', import.meta.url))
  assert.ok(sources.length > 5, '应该扫到客户端源码')
  for (const src of sources) {
    // 这三个令牌在平台的主题表里查不到：写上去不报错，但计算值是空的。
    // 只查 `var(...)` 用法 —— 注释里提到名字（记录踩过的坑）是允许的。
    assert.doesNotMatch(src, /var\(--dsw-alias-label-error\)/)
    assert.doesNotMatch(src, /var\(--dsw-font-mono\b/)
    assert.doesNotMatch(src, /var\(--dsw-alias-border-secondary\)/)
  }
})

/*
 * 推送被拒时的"下一步"。
 *
 * 用户报的原话是"本地 git 与远程有 3 个版本落后，你就给我提交不了" ——
 * 面板只显示两行字，没有任何可点的东西。这一组钉住修法的形状：
 *   ① `non-fast-forward` 的失败块里有「拉取并推送」「拉取」，而且真的接到
 *      `git.sync` / `git.pull` 上（不是画了三个死按钮）；
 *   ② `force-push-stale`（租约挡下）给的是「抓取」——"再强推一次"是错的方向；
 *   ③ 强制推送**不放**在失败块里（VSCode 的 PushRejected 也不放），它在仓库行的
 *      ⋯ 菜单里，并且必须过一道带勾选项的确认框；
 *   ④ 提示前必须先抓取再数 ahead/behind —— 不抓的话快照是旧的（真 git 测过：
 *      刚被拒时本地以为"0 落后"）。
 */
test('推送被拒的失败块给可执行的下一步（不是两行死文字）', () => {
  assert.match(panelSource, /failure\.value\.failure === 'non-fast-forward' \? \(/)
  // 三个按钮的 testId 与它们各自的接线。
  assert.match(panelSource, /data-scm-failure-sync=""/)
  assert.match(
    panelSource,
    /data-scm-failure-sync=""[\s\S]{0,400}?git\.sync\(sessionId, failure\.repo, false\)/,
    '「拉取并推送」要接上 sync（rebase 传 false = 按 rebaseWhenSync 配置走）',
  )
  assert.match(panelSource, /data-scm-failure-pull=""/)
  assert.match(panelSource, /data-scm-failure-pull=""[\s\S]{0,400}?git\.pull\(sessionId, failure\.repo, false\)/)
  assert.match(panelSource, /data-scm-failure-fetch=""/)
  assert.match(panelSource, /data-scm-failure-fetch=""[\s\S]{0,400}?git\.fetch\(sessionId, failure\.repo, '', true\)/)

  // 强制推送**不在**失败块里：覆盖远端是另一件事，入口在 ⋯ 菜单。
  const fromRejected = panelSource.indexOf("failure.value.failure === 'non-fast-forward' ? (")
  const toStale = panelSource.indexOf("failure.value.failure === 'force-push-stale' ? (")
  assert.ok(fromRejected > 0 && toStale > fromRejected, '两个失败分支都该在失败块里')
  assert.doesNotMatch(
    panelSource.slice(fromRejected, toStale),
    /git\.push\(/,
    '失败块里不该出现推送按钮（尤其不该出现强制推送）',
  )
})

test('认证入口是常驻的（不能只在"失败被认成 auth-*"时才出现）', () => {
  /*
   * 用户原话："现在在插件里面我没有地方做登入认证，vscode git 是怎么解决的。"
   *
   * 在这之前凭据框只有一条触发路径 —— 失败原文被 `classifyGitFailure` 认成
   * `auth-required` / `auth-failed` 时，失败块里那颗「登录」。这条路径两头都漏：
   * 规则没覆盖的原文会掉进 `unknown`（面板只剩"推送失败"，一个按钮都没有），
   * 而"我知道要填访问令牌"的用户也不该先失败一次才找得到入口。
   *
   * VSCode 的账号入口是常驻的，所以这里钉三件事：
   *   ① ⋯ 菜单里有「登录 / 凭据…」；
   *   ② 它真的接到凭据框（`kind: 'credential'`），不是死按钮；
   *   ③ 主机名从 `git.remotes` 现读（状态帧里没有远端 URL），没有远端时给一句
   *      能照做的中文，而不是弹一个空标题的框。
   */
  assert.match(panelSource, /\{ id: 'credential', label: t\('panel\.signCredentials'\)/)
  assert.match(
    panelSource,
    /case 'credential':[\s\S]{0,80}?openCredentials\(\)/,
    '菜单项要接到 openCredentials',
  )
  assert.match(
    panelSource,
    /const openCredentials = \(\): void => \{[\s\S]{0,900}?git\.remotes\(sessionId, id\)[\s\S]{0,900}?kind: 'credential'/,
    'openCredentials 要现读远端再开凭据框',
  )
  assert.match(panelSource, /t\('panel\.repositoryHasRemote'\)/)
  // 常驻入口按"还没给过凭据"讲：用户是主动来填的，不是被拒了。
  assert.match(panelSource, /reason: 'required'/)
})

test('「登录并重试」真的会重试（不是只存凭据就把框关掉）', () => {
  /*
   * 凭据框的提交按钮写着「登录并重试」。原先它只调 `storeCredential` 然后
   * `ctx.close()` —— 令牌存进去了，**那次推送没有发生**，用户得自己再点一次。
   * 按钮上的字是承诺，这里把它钉住：
   *   ① `Dialog.credential` 带 `retry`；
   *   ② 表单在**存成功之后**才重放（存失败就重放 = 用同一份空凭据再失败一遍）；
   *   ③ 两条触发路径都要带上它：自动弹框（失败那一刻）与失败横幅上的「登录」。
   */
  const dialogsSource = readText(new URL('../src/client/scm/scm-dialogs.tsx', import.meta.url), 'utf8')
  assert.match(dialogsSource, /readonly retry\?: \(\) => void/)
  assert.match(
    dialogsSource,
    /void saving\.then\(\(saved\) => \{\s*if \(saved\) retry\?\.\(\)\s*\}\)/,
    '存成功之后才重放',
  )
  assert.match(panelSource, /retryRef\.current = attempt/)
  assert.match(panelSource, /setDialog\(\{ kind: 'credential', repo, auth: outcome\.auth, retry: attempt \}\)/)
  assert.match(
    panelSource,
    /data-scm-login=""[\s\S]{0,500}?retry: retryRef\.current/,
    '失败横幅那颗「登录」也要带上重放目标',
  )
  // 成功之后要作废，否则那颗按钮会拿一条过时的操作去重试。
  assert.match(panelSource, /retryRef\.current = undefined/)
})

test('强制推送是独立入口，且必须过确认框', () => {
  assert.match(panelSource, /\{ id: 'push-force', label: t\('panel\.pushForce'\)/)
  assert.match(
    panelSource,
    /case 'push-force':[\s\S]{0,1200}?acknowledge: t\('panel\.iConfirmOverwriting'\)[\s\S]{0,300}?git\.push\(sessionId, id, false, true, false\)/,
    '确认框文案 + 勾选项 + 真推（force = true）',
  )
  // `force = true` 只该出现在 ⋯ 菜单这一条路径上：一处是 confirmForcePush=false
  // 的直通，一处是确认框里的 run。别的地方（发布分支、提交并推送、同步）都是普通推送。
  const forced = panelSource.match(/git\.push\(sessionId, id, false, true, false\)/g) ?? []
  assert.equal(forced.length, 2, `force=true 只该出现在 push-force 这一条路径上（实测 ${forced.length} 处）`)
  for (const call of panelSource.match(/git\.push\(sessionId, [^)]*\)/g) ?? []) {
    if (!call.includes('true, false)') || call.includes('false, false, false)')) continue
    assert.match(call, /git\.push\(sessionId, id, false, true, false\)/, `意外的强推调用点：${call}`)
  }
})

test('推送被拒的提示：先抓取再数 ahead/behind（快照是旧的）', () => {
  const serviceSource = readText(new URL('../src/service.ts', import.meta.url), 'utf8')
  const start = serviceSource.indexOf('private async withPushRemedy')
  assert.ok(start > 0, 'service.ts 里该有 withPushRemedy')
  const remedy = serviceSource.slice(start, start + 2000)
  const fetchAt = remedy.indexOf("'fetch', '--quiet'")
  const countAt = remedy.indexOf('branchSummary(root)')
  assert.ok(fetchAt > 0, '提示前必须抓一次远端')
  assert.ok(countAt > fetchAt, '抓取要在读 ahead/behind 之前 —— 否则读到的是上次抓取的快照')
  assert.match(remedy, /pushRejectedHint\(/, '文案走纯函数（有单测）')
  assert.match(remedy, /outcome\.failure !== 'non-fast-forward'/, '只对推送被拒生效，别的失败不加计数')
})

/*
 * 删除分支：远端分支原来被一行 filter 挡在门外（"能力全在、就是不给按钮"）。
 * `deleteBranch(scope, repo, name, force, remote)` 的 `remote` 参数早就支持
 * `git push <remote> --delete`（service.ts 里那条分支），只是 picker 把它滤掉了。
 */
test('删除分支：远端分支也能删，且要拆开远端名与分支名', () => {
  const dialogs = readText(new URL('../src/client/scm/scm-dialogs.tsx', import.meta.url), 'utf8')
  // ⚠️ 盯**可执行形态**，别盯文本：新加的注释里引用了旧代码原文（记录踩过的坑），
  // 用 /item\.description !== '远端'/ 去断言会被自己的注释打中。
  assert.doesNotMatch(
    dialogs,
    /return all\.filter\(\(item\) => item\.description !== '远端'\)/,
    '那行 filter 是把远端删除挡在门外的元凶',
  )
  assert.match(dialogs, /function splitRemoteRef/)
  assert.match(
    dialogs,
    /branch\?\.remote === true[\s\S]{0,1200}?deleteBranch\(ctx\.sessionId, repo, name, false, remote\)/,
    '远端分支要按 `git push <remote> --delete <branch>` 调（force 用不上）',
  )
  assert.match(dialogs, /!item\.id\.endsWith\('\/HEAD'\)/, '`origin/HEAD` 这类符号引用要滤掉')
  assert.match(dialogs, /acknowledge: t\('dialog\.iConfirmDeleting'\)/, '删远端影响所有人，勾选项不能沿用本地那套')
})

/*
 * ── 本轮（第二批）补的对标项 ──
 *
 * 1. `git.pullRebase` / `git.syncRebase`：菜单里两条独立入口（VSCode 也是独立命令），
 *    以及 `rebaseWhenSync` 的"或"关系（宿主里测过）。
 * 2. `git.pushForce` 的三道门控：`allowForcePush` 决定入口在不在、
 *    `confirmForcePush` 决定要不要勾选确认、`--force-if-includes` 在宿主 argv 里。
 * 3. 提交上的团队规范件：`--signoff` / `--no-verify` / `--allow-empty`。
 * 4. `git.stashDrop` / `stashDropAll`：stash 列表的"删除"模式 + 清空。
 */
test('拉取/同步的变基入口是两条独立命令（对齐 git.pullRebase / git.syncRebase）', () => {
  assert.match(panelSource, /\{ id: 'pull-rebase', label: t\('panel\.pullRebase'\)/)
  assert.match(panelSource, /\{ id: 'sync-rebase', label: t\('panel\.syncRebase'\)/)
  assert.match(
    panelSource,
    /case 'pull-rebase':[\s\S]{0,200}?git\.pull\(sessionId, id, true\)/,
    '「拉取（变基）」要传 rebase = true',
  )
  assert.match(
    panelSource,
    /case 'sync-rebase':[\s\S]{0,200}?git\.sync\(sessionId, id, true\)/,
    '「同步（变基）」要传 rebase = true',
  )
  // 普通「同步」必须显式传 false —— 让宿主按 `rebaseWhenSync` 决定，
  // 而不是把"这一次"写死成合并。
  assert.match(panelSource, /case 'sync':[\s\S]{0,200}?git\.sync\(sessionId, id, false\)/)
  assert.match(panelSource, /t\('panel\.syncChanges2'\), \(\) => client!\.git\.sync\(sessionId, id, false\)/)
})

test('强推的三道门控：入口受配置、确认框受配置、argv 在宿主', () => {
  // ① 入口：`allowForcePush` 关着时菜单里根本没有这一项。
  assert.match(
    panelSource,
    /\.\.\.\(allowForcePush\s*\?\s*\(\[\{ id: 'push-force'/,
    '「推送（强制）」要按 allowForcePush 决定在不在菜单里',
  )
  assert.match(panelSource, /const allowForcePush = prefs\?\.allowForcePush === true/)
  // ② 确认框：`confirmForcePush = false` 时直接推，不再问。
  assert.match(
    panelSource,
    /if \(!confirmForcePush\) \{[\s\S]{0,200}?git\.push\(sessionId, id, false, true, false\)/,
    'confirmForcePush = false 时要跳过确认框',
  )
  assert.match(panelSource, /const confirmForcePush = prefs\?\.confirmForcePush !== false/)
  // ③ 面板挂载时读一次生效配置（否则门控永远按"关着"算）。
  assert.match(panelSource, /client\.git\.effectiveConfig\(\)/)
})

test('提交上的团队规范件：署名 / 跳过钩子 / 允许空', () => {
  assert.match(panelSource, /\{ id: 'commit-signoff', label: t\('panel\.commitSignOff'\) \}/)
  assert.match(panelSource, /\{ id: 'commit-empty', label: t\('panel\.commitAllowEmpty'\) \}/)
  // 「跳过钩子」受 allowNoVerifyCommit 门控（默认 false）—— 和强推同一个道理。
  assert.match(
    panelSource,
    /\.\.\.\(allowNoVerify\s*\?\s*\(\[\{ id: 'commit-no-verify'/,
    '「提交（跳过钩子）」要按 allowNoVerifyCommit 决定在不在菜单里',
  )
  assert.match(panelSource, /submit\(false, true, \{ signoff: true \}\)/)
  assert.match(panelSource, /submit\(false, true, \{ noVerify: true \}\)/)
  assert.match(panelSource, /submit\(false, true, \{ allowEmpty: true \}\)/)
  // 规范件要能穿过"没有暂存更改 → 要不要全部提交"那道确认框：
  // 用户选了「提交（署名）」再答"是"，仍然是署名提交。
  assert.match(
    panelSource,
    /t\('panel\.stageAllChanges4'\)[\s\S]{0,300}?run: \(\) => commit\(false, true, flags\)/,
    'smart commit 的确认框不能把规范件丢掉',
  )
  // 「允许空」在 confirmEmptyCommits 开着、且真的一个改动都没有时问一句。
  assert.match(
    panelSource,
    /flags\.allowEmpty === true && confirmEmpty && total === 0/,
    '空提交的确认框只在"完全没改动"时出现',
  )
})

test('提交默认把当前全部改动 add 进来（含未跟踪），只提交暂存是显式菜单项', () => {
  /*
   * 用户原话："我点击提交要把 当前的都 add了（包括修改，未提交过文件，还有未加入git
   * 未提交的那边）。"
   *
   * 之前主按钮走 `submit(false, false)`：只提交暂存区。暂存区半满时，用户看到"更改"
   * 里还有文件没进提交，以为是插件漏了 —— 实际是没暂存。VSCode/IDEA 的主提交按钮
   * 没有这个坑，所以默认必须改成 `git add -A` + commit，staged-only 变成菜单里的
   * 显式选择。
   */
  // ① 主按钮：all=true，文案固定「提交」，title 说清会先暂存全部。
  assert.match(
    panelSource,
    /title=\{t\('panel\.commitAllHint'\)\}[\s\S]{0,120}?onClick=\{\(\) => submit\(false, true\)\}/,
    '主按钮要先把全部改动 add 进来再提交',
  )
  assert.doesNotMatch(panelSource, /stagedCount === 0 \? t\('panel\.commit3'\)/, '按钮文案不再用暂存数吓人')
  assert.match(panelSource, /<span>\{t\('panel\.commit3'\)\}<\/span>/, '主按钮文案固定为「提交」')
  // ② 快捷键和仓库行 ✓ 走同一条路。
  assert.match(
    panelSource,
    /event\.key === 'Enter'\) \{\n\s+event\.preventDefault\(\)\n\s+\/\/ 与主按钮同语义[\s\S]{0,60}?submit\(false, true\)/,
    '⌘/Ctrl+Enter 必须和主按钮同语义',
  )
  assert.match(
    panelSource,
    /firstTick\.current = false\n\s+return\n\s+\}\n\s+submit\(false, true\)/,
    '仓库行 ✓ 也必须带上全部改动',
  )
  // ③ 菜单：默认那条 + 规范件 + 提交并推送/同步都是 all=true；只有「只提交已暂存文件」是 false。
  assert.match(panelSource, /if \(id === 'commit'\) submit\(false, true\)/)
  assert.match(panelSource, /id === 'commit-staged'\) submit\(false, false\)/)
  assert.match(panelSource, /id === 'commit-push'\) commitThen\('push', false, true\)/)
  assert.match(panelSource, /id === 'commit-sync'\) commitThen\('sync', false, true\)/)
  // ④ 重复入口删掉：commit-all 现在与默认提交完全同义，留着只会让人以为有区别。
  assert.doesNotMatch(panelSource, /id: 'commit-all'/)
  assert.doesNotMatch(panelSource, /panel\.commitAllFiles/)
  // ⑤ AI 生成提交信息也必须按"默认提交 = 全部改动"取 diff。旧的
  //    `staged: stagedCount > 0` 会让模型只看暂存区，漏掉马上要一起提交的其余文件。
  assert.match(
    panelSource,
    /\{ hint: '', staged: false \}/,
    'AI 生成提交信息要按全部改动取 diff（默认提交会先 add -A）',
  )
  assert.doesNotMatch(panelSource, /staged: stagedCount > 0/, '不许再按暂存区生成（会漏改动）')
})

test('stash：删除某一条 + 清空全部（原来只有"应用"和"弹出最新"）', () => {
  const dialogs = readText(new URL('../src/client/scm/scm-dialogs.tsx', import.meta.url), 'utf8')
  assert.match(dialogs, /readonly mode\?: 'apply' \| 'drop'/, 'Dialog 上要有 stash 的两种模式')
  assert.match(dialogs, /mode=\{dialog\.mode \?\? 'apply'\}/)
  assert.match(dialogs, /data-scm-stash-manage=""/, '应用模式下要能进"删除…"')
  assert.match(
    dialogs,
    /if \(dropping\)[\s\S]{0,600}?git\.stashDrop\(ctx\.sessionId, repo, index\)/,
    '删除模式点一条 → stashDrop',
  )
  assert.match(dialogs, /data-scm-stash-clear=""/, '页脚要有「清空所有存储」')
  assert.match(
    dialogs,
    /dialog\.clearAllStash[\s\S]{0,600}?git\.stashClear\(ctx\.sessionId, repo\)/,
    '清空要接上 stashClear 端点',
  )
  assert.match(dialogs, /acknowledge: t\('dialog\.iConfirmClearing'\)/, '清空不可逆，必须勾选确认')
})

test('⑫ diff 模式收起输入框，并把 diff 区定高到窗口剩余高度（滚动条贴窗口底部）', () => {
  const diffPanel = readText(new URL('../src/client/scm/diff-panel.tsx', import.meta.url), 'utf8')
  // 用户 2026-11-08："把 diff 的时候，那个对话框隐藏吧"。
  // 藏而不是不渲染：官方 composer 链式槽在渲染期求值，永远慢一帧（files 插件记过同一个坑）。
  assert.match(diffPanel, /const VIEW_ACTIVE_CLASS = 'dsh-scm-view-active'/)
  assert.match(diffPanel, /document\.documentElement\.classList\.toggle\(VIEW_ACTIVE_CLASS, active\)/)
  assert.match(diffPanel, /setDiffViewActive\(true\)/, '挂载时收起输入框')
  assert.match(diffPanel, /setDiffViewActive\(false\)/, '卸载时恢复输入框')
  // 宿主座位 + 区域标记双保险（和 files 插件同一套选择器）
  assert.match(uiSource, /html\.dsh-scm-view-active \[data-composer-seat\],/)
  assert.match(uiSource, /html\.dsh-scm-view-active \[data-conversation-region="composer"\] \{/)
  assert.match(uiSource, /display: none !important;/)

  // 用户："底部滚动条要可以看到，不是滑到最低下次出来" → diff 区定高、内部滚动。
  assert.match(diffPanel, /function useFitWindow\(ref: RefObject<HTMLDivElement \| null>\): void/)
  assert.match(diffPanel, /window\.innerHeight - top - FIT_BOTTOM_GAP/, '高度 = 窗口 − 顶部 − 留白')
  assert.match(diffPanel, /el\.style\.height = /, '把高度写到根节点上')
  assert.match(diffPanel, /window\.addEventListener\('resize', schedule\)/, '窗口变化时重算')
  assert.match(diffPanel, /useFitWindow\(rootRef\)/, 'diff 视图挂上定高')
  assert.match(diffPanel, /ref=\{rootRef\}/)
})

test('状态流用带重连的订阅器（不再一次性 for await），装好 Git 后无需重开面板', () => {
  assert.match(panelSource, /import \{ subscribeWorkspaceStream \} from '\.\/stream\.js'/)
  assert.match(panelSource, /return subscribeWorkspaceStream\(\{/)
  assert.doesNotMatch(
    panelSource,
    /const handle = client\.git\.workspaceStream\(sessionId\)/,
    '组件里不能回到一次性订阅 —— 失败后整条流就死了',
  )
})

test('重连循环：失败后按退避重新订阅，收到帧后重置退避，卸载后不再重连', async () => {
  const { subscribeWorkspaceStream } = await import('../.scratch/client/client/scm/stream.js')
  let opened = 0
  const frames = []
  const errors = []
  const timers = []
  const stop = subscribeWorkspaceStream({
    open: () => {
      opened += 1
      if (opened === 1) {
        return (async function* failing() {
          throw new Error('subprocess-local: command "git" was not found on PATH')
        })()
      }
      if (opened === 2) {
        return (async function* ok() {
          yield { root: '/repo', repos: [] }
        })()
      }
      return (async function* empty() {})()
    },
    onFrame: (frame) => frames.push(frame),
    onError: (error) => errors.push(String(error)),
    retryDelaysMs: [1, 2, 5],
    schedule: (callback, delay) => {
      timers.push({ callback, delay })
      return timers.length
    },
    cancel: () => undefined,
  })
  const flush = () => new Promise((resolve) => setImmediate(resolve))

  await flush()
  assert.equal(errors.length, 1, '第一次失败把原因交给调用方显示')
  assert.match(errors[0], /git.*not found on PATH/)
  assert.equal(timers.length, 1, '失败后安排了重连')
  assert.equal(timers[0].delay, 1, '第一档退避')

  timers.shift().callback()
  await flush()
  assert.deepEqual(frames, [{ root: '/repo', repos: [] }], '重订阅成功后推到帧（调用方在这里清掉错误）')
  assert.equal(timers.length, 1)
  assert.equal(timers[0].delay, 1, '收到帧后退避重置回第一档')

  // 流正常结束也会重连（host 侧生成器无声结束不能把面板永久留在旧状态）。
  timers.shift().callback()
  await flush()
  assert.equal(opened, 3)
  assert.equal(timers.length, 1)
  assert.equal(timers[0].delay, 2, '连续无帧的结束按下一档退避')

  const pending = timers.shift()
  stop()
  pending.callback()
  await flush()
  assert.equal(opened, 3, '卸载后定时器必须失效，不再开新流')
})
