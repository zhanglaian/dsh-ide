// **底部工作台的终端外观与可用性接线** —— 源码级守卫。
//
// 为什么是源码扫描而不是渲染测试：这三个 bug 全都在"编译得过、测试全绿、
// 界面是坏的"这一类里，而它们的可观测面在浏览器（xterm、CSS 溢出裁剪、
// 平台服务的到达时机）—— 在 jsdom 里造不出真实结论。仓库里对同类问题
// （files 的 `offset` 从 0 开始）也是这个做法：把**不变式**钉在源码上。
//
// 每一条都对应一次真实故障：
//
//   ① 终端永远停在「正在准备终端…」—— `ctx.get('webTerminals')` 是一次性读，
//      读到 undefined 就渲染成"没有终端"，而且**没有订阅**，服务后来到了也
//      没人重渲染。同一个人刷新两次可能一次好一次坏（看加载顺序）。
//   ② 终端区常驻一行工具条（状态 + 只读 + 选择 shell + 重连 + 关闭终端），
//      260px 的面板被吃掉 29px，而且"关闭终端"贴着终端容易误点。
//      参考实现（DSH-better-sidebar 的 TerminalView）连上以后**一行都不画**。
//   ③ 选 shell 的下拉放在页签条里 —— 页签条是 `overflow-x: auto`，按 CSS 规范
//      它的 `overflow-y` 会被算成 `auto`，绝对定位的下拉被裁掉：DOM 里有、
//      屏幕上看不见。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
/**
 * 读源码并**把 CRLF 归一成 LF**。
 *
 * 这些断言是"源码级守卫"：靠 `indexOf('\n      </div>\n')`、`\n` 之类定位 JSX
 * 片段和模板字符串边界。Windows 上 `core.autocrlf=true` 的 checkout 里文件是
 * CRLF，那些字面量一个都匹配不上（症状：`'菜单不能是页签条的后代'`、
 * `'ALL_CSS 模板没有闭合'` 这类"源码明明是对的"的红灯）。归一之后同一份断言
 * 在两套平台上盯的是同一段文本。
 */
const read = (relative) => readFileSync(join(packageRoot, relative), 'utf8').replaceAll('\r\n', '\n')

const pane = read('src/client/terminal/TerminalPane.tsx')
const service = read('src/client/terminal/service.ts')
const workbench = read('src/client/Workbench.tsx')
const styles = read('src/client/styles.ts')

test('★ 终端可用性必须**订阅**，不能在渲染时读一次（读一次 = 永远停在加载中）', () => {
  assert.match(
    pane,
    /useSyncExternalStore\(\s*subscribeTerminals\s*,\s*terminalsAvailable/,
    'TerminalPane 必须用 useSyncExternalStore 订阅终端服务的到达',
  )
  assert.doesNotMatch(
    pane,
    /const available = terminalsAvailable\(\)/,
    '渲染时读一次的写法就是那个 bug 本身（服务晚到 → 没有订阅 → 永不重渲染）',
  )
  assert.match(service, /export function subscribeTerminals/, 'service.ts 必须导出订阅入口')
  assert.match(service, /function notifyTerminals\(\)/, 'service.ts 必须有通知函数')
  assert.match(service, /notifyTerminals\(\)/, 'adopt() 必须通知订阅者')
  assert.match(
    service,
    /if \(next === service\) return next !== undefined/,
    '可用性没变时必须提前返回，否则 terminals() 的反复探测会变成通知风暴',
  )
})

test('★ 会话必须同时进 ref 和 state —— 异步建出来的会话不 setState 就没人重渲染', () => {
  assert.match(pane, /const \[session, setSession\] = useState<TerminalSession \| undefined>\(undefined\)/)
  assert.match(pane, /setSession\(session\)/)
  assert.match(pane, /useTerminalStatus\(session, active\)/, '状态投影要读 state 里的会话，不是 ref')
  // attach 的 effect 必须把会话放进依赖：只依赖 active 的话，"建好时本来就是
  // 当前页签"这条路径不会跑，终端永远没被 attach 上。
  assert.match(pane, /\}, \[active, session\]\)/)
})

test('★ 终端区没有常驻工具条；状态行只在"没连上 / 不可写"时出现', () => {
  assert.doesNotMatch(pane, /dsh-wb-terminal-bar/, '常驻工具条已经删掉，别再回来')
  assert.doesNotMatch(styles, /\.dsh-wb-terminal-bar\s*\{/, '样式也要一起删干净')
  assert.match(pane, /dsh-wb-terminal-status/, '临时状态行的类名')
  assert.match(
    pane,
    /const needsAttention = status\.phase !== 'connected' \|\| !status\.writable/,
    '状态行的显示条件：连上且可写就一行都不画（参考实现同款）',
  )
  assert.match(pane, /\{needsAttention \? \(/, '状态行必须是条件渲染')
  // 关闭终端 / 选 shell 搬到了页签条，不再出现在终端区域。
  assert.doesNotMatch(pane, /selectShell|launchShells/, '终端区域不再管 shell 选择')
  assert.doesNotMatch(pane, /t\('terminal\.close'\)/, '终端区域不再有关闭按钮')
})

test('★ 新建页签菜单必须在页签条**外面**（否则被 overflow-x 裁掉）', () => {
  // 页签条那一段 JSX：从它的开标签到它自己的闭标签（6 空格缩进的那个 `</div>`）。
  const stripStart = workbench.indexOf('<div className="dsh-wb-tabs"')
  const strip = workbench.slice(stripStart, workbench.indexOf('\n      </div>\n', stripStart))
  assert.ok(strip.length > 0, '没找到页签条那段 JSX')
  assert.doesNotMatch(
    strip,
    /dsh-wb-menu/,
    '菜单不能是页签条的后代：页签条 overflow-x:auto 会把 overflow-y 也算成 auto，绝对定位的下拉直接被裁掉',
  )
  assert.match(workbench, /className="dsh-wb-menu" role="menu"/, '菜单是面板的直接子节点')
  assert.match(
    styles,
    /\.dsh-wb-menu\s*\{[^}]*position: absolute/,
    '菜单靠绝对定位浮在页签条下方，不挤动布局',
  )
  assert.match(styles, /\.dsh-wb-tabs\s*\{[^}]*overflow-x: auto/, '页签条仍然是横向滚动容器')
  // 打开时挂监听、关掉就撤 —— 不留常驻监听器。
  assert.match(workbench, /document\.addEventListener\('pointerdown', close, true\)/)
  assert.match(workbench, /document\.addEventListener\('keydown', close, true\)/)
})

test('★ 顶部「＋」= 把其他面板加载进来；终端列表的「＋|▾」= 新建终端（两个菜单各管一摊）', () => {
  // ★ 用户要求：「＋」跟在**页签后面**，用来加载其他菜单（面板）进来；
  //   `[＋|▾]` 是**终端**的"新建终端"，只在终端视图里出现。
  assert.match(workbench, /className="dsh-wb-tab-add dsh-wb-anchor"/, '「＋」在页签条里、跟在页签后面')
  assert.match(workbench, /ref=\{paneAnchor\}/, '「＋」是面板菜单的锚点')
  assert.match(workbench, /t\('tab\.menu\.panes'\)/, '面板菜单要有「面板」分组')
  assert.match(workbench, /paneList\.map\(\(pane\)/, '面板那一组要遍历注册表')
  assert.match(workbench, /openPane\(pane\.id\)/, '点一项 = 打开那个面板视图')

  // shell 菜单挂在终端列表表头上，标题用「选择 shell」。
  assert.match(workbench, /ref=\{shellAnchor\}/, 'shell 菜单的锚点是终端列表表头那颗 ▾')
  assert.match(workbench, /t\('terminal\.shell'\)/, '终端列表表头要有"选择 shell"')
  assert.match(workbench, /t\('tab\.menu\.terminal'\)/, 'shell 菜单要有「终端」分组')
  assert.match(workbench, /launchShells\(sessionId, controller\.signal\)/, '打开 shell 菜单时拉 shell 列表')
  assert.match(workbench, /newTerminalWithShell\(shell\.path\)/, '点一个 shell = 用它新建终端')

  // 面板视图是**单例**：已经打开就只切过去。
  assert.match(workbench, /state\.panes\.includes\(paneId\) \? state\.panes : \[\.\.\.state\.panes, paneId\]/, '面板视图按 id 去重')
  // 注册表要**订阅**（兄弟插件可能比工作台晚加载，坑 B）。
  assert.match(workbench, /useSyncExternalStore\(subscribePanes, listPanes, listPanes\)/)
})

test('★ 工作台必须把 `devtoolsWorkbench` 服务挂到**根**上下文上', () => {
  const index = read('src/client/index.tsx')
  assert.match(index, /ctx\.effect\(\(\) => ctx\.provide\('devtoolsWorkbench', workbenchService\(\)\)/, '在 ctx（不是 scoped）上 provide')
  assert.match(index, /registerBuiltinPanes\(\(\) => t\('tab\.output'\)\)/, '内置「输出」页签要注册进注册表')
  const panes = read('src/client/panes.tsx')
  assert.match(panes, /export function workbenchService\(\): WorkbenchService \{/, '服务面在 panes.tsx 里造')
  assert.match(panes, /icons: \{/, '服务面要带内置字形（兄弟插件不重复画）')
  assert.match(panes, /export function subscribePanes\(/, '注册表必须可订阅（兄弟插件晚到）')
  assert.match(index, /export const inject = \['remote'\]/, 'devtoolsWorkbench 绝不能进静态 inject（那是硬依赖）')
})

test('★ 图标必须是**手画的 inline SVG**，不许引入图标库、不许写死颜色', () => {
  const icons = read('src/client/icons.tsx')
  assert.match(icons, /viewBox="0 0 16 16"/, '统一 16 格')
  assert.match(icons, /stroke="currentColor"/, '颜色只来自 currentColor（皮肤契约）')
  assert.doesNotMatch(icons, /from 'react-icons/, '不引图标库')
  // 客户端源码里不许出现硬编码色值（根仓库的 design-tokens 测试也会扫）。
  assert.doesNotMatch(icons, /#[0-9a-fA-F]{3,8}\b/, '不许写死颜色')
  // 页签条上每一处都要有字形：页签、＋、关闭、收起。
  for (const name of [
    'IconTerminalOutline16',
    'IconPlusOutline16',
    'IconChevronDownOutline16',
    'IconCloseOutline16',
    'IconMaximizeOutline16',
    'IconRestoreOutline16',
  ]) {
    assert.ok(workbench.includes(`<${name}`), `页签条要用上 ${name}`)
  }
  assert.match(styles, /\.dsh-wb-tab-icon/, '页签要有图标位')
  assert.match(styles, /\.dsh-wb-icon-btn/, '图标按钮要方方正正')
  // 垃圾桶那套已经不用了：页签的关闭是 ×（在页签里），不是"关当前标签"的垃圾桶。
  assert.doesNotMatch(workbench, /IconTrashOutline16/, '页签条不再用垃圾桶字形')
})

test('★ ALL_CSS 模板里不许出现反引号（出现过三次：字符串提前闭合，整块样式变语法垃圾）', () => {
  const marker = 'export const ALL_CSS = `'
  const start = styles.indexOf(marker)
  assert.ok(start >= 0, '没找到 ALL_CSS 模板')
  const end = styles.indexOf('\n`\n', start)
  assert.ok(end > start, 'ALL_CSS 模板没有闭合')
  const body = styles.slice(start + marker.length, end)
  assert.ok(
    !body.includes('`'),
    'ALL_CSS 是一个大模板字符串：CSS 注释里出现反引号会让它提前闭合（编译期才报错）',
  )
})

test('★ xterm 的样式表必须内联进懒加载块 —— 少了它 textarea 会渲染成一个可见的小方框', () => {
  const chunk = read('src/client/chunks/terminal.ts')
  const config = readFileSync(join(packageRoot, 'tsdown.config.ts'), 'utf8')
  const built = read('client/chunk-terminal.js')

  // ① 源码：虚拟模块 + 注入函数，且注入必须发生在 `new Terminal()` **之前**
  //    （xterm 在 open() 里就做首次尺寸测量，晚了就是一次错误的 fit）。
  assert.match(chunk, /import xtermCss from 'virtual:xterm-css'/, '懒加载块要 import 虚拟样式模块')
  assert.match(chunk, /function installXtermStyles\(\): void \{/, '要有幂等的注入函数')
  const injectAt = chunk.indexOf('installXtermStyles()\n  const terminal = new Terminal(')
  assert.ok(injectAt > 0, 'installXtermStyles() 必须在 new Terminal() 之前调用')

  // ② 构建配置：虚拟模块得有人提供（读的是装好的 @xterm/xterm，不手抄规则）
  assert.match(config, /const XTERM_CSS_ID = 'virtual:xterm-css'/, 'tsdown 配置里要有虚拟模块 id')
  assert.match(config, /require_\.resolve\('@xterm\/xterm\/css\/xterm\.css'\)/, '样式从装好的包里读，避免版本漂移')
  assert.match(config, /plugins: \[xtermCssPlugin\]/, '懒加载块那一份配置要挂上插件')

  // ③ 产物：样式表真的在 chunk 里（只在源码里 import、构建时被丢掉是最坏的情况：
  //    编译过、测试过、界面还是坏的）。
  assert.match(built, /dsh-devtools-workbench-xterm-style/, 'chunk 里要有 style 元素的 id')
  assert.match(
    built,
    /\.xterm \.xterm-helper-textarea \{/,
    'chunk 里要真的有 xterm 的样式表原文（它是 JSON 字符串常量，不会跟 JS 混）',
  )
})

test('★ 关掉**最后一个**终端：实例留着、代次 +1（代次跟着面板状态落盘）', () => {
  // 代次是**内容身份**的一部分：重建一次换一条新 contentId，平台才会新建终端
  // （否则它会一直拿旧绑定去恢复一个不存在的宿主终端 → missingTerminal）。
  assert.match(workbench, /const epoch = \(state\.terminalEpochs\[String\(index\)\] \?\? 0\) \+ 1/)
  assert.match(workbench, /writeLayout\(\{ terminalEpochs: \{ \.\.\.state\.terminalEpochs, \[String\(index\)\]: epoch \} \}\)/)
  assert.doesNotMatch(workbench, /setEpochs\(/, '局部 epochs state 已删除 —— 代次必须持久化（刷新后还得是新的内容身份）')
  assert.match(workbench, /<div key=\{contentId\} className="dsh-wb-pane"/, 'key 必须是内容身份（重建才重挂）')
  assert.match(workbench, /terminalContentId\(index, panel\.terminalEpochs\)/, '渲染时要按持久化代次算内容身份')
})

test('★ 刷新后终端实例列表与打开的面板都要回来（用户："重新进来还是保留原来的样子"）', () => {
  // 页签集合/视图集合以前是界面 state（每次加载 [1] / ['output']）→ 刷新后
  // 多开的终端和摊开的面板全没了。现在它们跟面板状态一起持久化。
  assert.match(workbench, /useState<readonly number\[\]>\(\(\) => panel\.terminals\)/, '终端实例列表要从持久化状态初始化')
  assert.match(workbench, /useState<readonly string\[\]>\(\(\) => panel\.panes\)/, '打开的面板也要从持久化状态初始化')
  assert.match(workbench, /terminals: next/, '新建/关闭终端要写回实例列表')
  assert.match(workbench, /panes: next/, '打开/关闭面板要写回视图集合')
  const state = read('src/client/layout/state.ts')
  assert.match(state, /readonly terminals: readonly number\[\]/, '面板状态要记终端实例列表')
  assert.match(state, /readonly panes: readonly string\[\]/, '面板状态要记打开的面板')
  assert.match(state, /readonly terminalEpochs: Readonly<Record<string, number>>/, '面板状态要记终端代次')
})

test('★ missingTerminal 必须**换内容身份重建**，不能只点重连/重试', () => {
  // 根因：平台把 contentId → 宿主终端 id 记在 localStorage，刷新时按绑定恢复
  // 且 createWhenMissing=false；宿主重启后终端没了 → 每次都 missingTerminal，
  // 重试走的还是同一条绑定。
  const pane = read('src/client/terminal/TerminalPane.tsx')
  assert.match(pane, /if \(status\.issue === 'missingTerminal'\)/, '正文要识别 missingTerminal')
  assert.match(pane, /onMissing\?\.\(\)/, '要请求上层重建（换内容身份）')
  assert.match(workbench, /onMissing=\{\(\) => recoverTerminal\(index\)\}/, 'Workbench 要把重建入口接上')
  assert.match(workbench, /closeTerminal\(sessionId, id, terminalContentId\(index, state\.terminalEpochs\)\)/, '重建前先回收旧内容身份的绑定')
  assert.match(workbench, /MAX_AUTO_RECOVERIES/, '自动重建必须有上限（宿主真的建不出来时不能忙循环）')
  // 连上之后计数清零：同一次页面会话里宿主再重启还能自愈。
  assert.match(pane, /onReady\?\.\(\)/, '连上要通知上层清零重建计数')
  assert.match(workbench, /onReady=\{\(\) => \{\s*terminalReady\(index\)/, 'Workbench 要接 onReady')
})

test('★ 终端组件卸载要销毁本地 xterm（面板收起/切会话不再泄漏）', () => {
  const pane = read('src/client/terminal/TerminalPane.tsx')
  assert.match(pane, /current\?\.destroy\(\)/, '卸载时销毁 TerminalSession（xterm + 帧订阅 + ResizeObserver）')
  assert.match(pane, /const current = sessionRef\.current\s*\n\s*sessionRef\.current = undefined/, '先摘 ref 再销毁，避免重复 destroy')
  assert.doesNotMatch(pane, /区分交给 `killTerminal\(\)` \/ 面板卸载路径显式处理/, '旧的"面板卸载路径会清理"注释是假的（Workbench 从来没清理）')
})

test('★ 顶部是**视图**（终端只有一个），终端**实例**在右侧列表里（VS Code tabs.location=right）', () => {
  // 视图列表：终端永远第一颗，且**没有 ×**（它是底部终端的本体）。
  assert.match(workbench, /const VIEW_TERMINAL = 'terminal'/, '终端视图是独立常量')
  assert.match(workbench, /id: VIEW_TERMINAL, label: t\('tab\.terminal'\)/, '「终端」视图永远在视图列表里')
  assert.match(workbench, /view\.kind === 'pane' \? \(/, '只有面板视图才有 ×')
  assert.doesNotMatch(workbench, /const tabs = useMemo/, '旧的"终端实例当顶部页签"整条路径要删干净')
  // 实例列表在终端视图里，右侧一列。
  assert.match(workbench, /className="dsh-wb-term-list" data-wb-term-list=""/, '终端视图里要有实例列表')
  assert.match(styles, /\.dsh-wb-view \{[^}]*flex-direction: row/, '终端视图是"左屏幕 + 右列表"')
  assert.match(styles, /\.dsh-wb-col-resizer \{[^}]*cursor: col-resize/, '左边要有竖向拖动条（也是分界线）')
  assert.match(workbench, /className="dsh-wb-stage"/, '终端屏幕单独一层（列表是它的兄弟）')
  // 点列表项 = 切实例（并且把视图拉回终端）。
  assert.match(workbench, /selectTerminal\(index\)/)
  assert.match(workbench, /const selectTerminal = useCallback/)
  // 实例列表里"只剩一个就不给 ×"。
  assert.match(workbench, /terminals\.length > 1 \? \(/, '只剩一个终端时不给 ×')
})

test('★ 持久化的终端实例序号也可能不存在，必须兜到第一个实例（否则终端区一片空白）', () => {
  // 和"视图 id 兜底"同一类坑：`panel.terminal` 是持久化的，实例列表是界面状态
  // （每次加载从 [1] 开始）。刷新之后 panel.terminal=2 而列表只有 1 —— 不校验就
  // 每个实例都不显示，且一个错都不报。
  assert.match(workbench, /const currentTerminal = terminals\.includes\(activeTerminal\) \? activeTerminal : \(terminals\[0\] \?\? 1\)/)
  assert.match(workbench, /const showing = index === currentTerminal/, '渲染必须用校验后的实例号')
  assert.match(workbench, /index === currentTerminal \? 'dsh-wb-term-item is-active'/, '高亮也要用校验后的实例号')
  assert.doesNotMatch(workbench, /const showing = index === activeTerminal/, '不能直接用裸 activeTerminal')
})

test('★ 持久化下来的视图 id 可能已经不存在，必须兜到第一个视图（否则一个视图都不显示）', () => {
  assert.match(workbench, /const current = views\.some\(\(view\) => view\.id === active\) \? active : \(views\[0\]\?\.id \?\? VIEW_TERMINAL\)/)
  assert.doesNotMatch(workbench, /className=\{tab\.id === active/, '渲染必须用 current，不是裸 active')
  // 老版本存的是 `terminal:3`（那时实例就是顶部页签）：要拆成"视图=终端 + 实例=3"。
  assert.match(workbench, /if \(restored\.startsWith\(TERMINAL_PREFIX\)\) \{/, '要兼容老的 terminal:N 持久化值')
  const state = read('src/client/layout/state.ts')
  assert.match(state, /readonly terminal: number/, '面板状态要记住当前实例')
  assert.doesNotMatch(state, /tab: 'terminal:1'/, '视图 id 是 terminal，不是 terminal:1')
})

test('★ 面板页签的 × 在页签**里面**，终端视图页签没有 ×', () => {
  const stripStart = workbench.indexOf('<div className="dsh-wb-tabs"')
  const strip = workbench.slice(stripStart, workbench.indexOf('\n      </div>\n', stripStart))
  assert.match(strip, /className="dsh-wb-tab-close"/, '× 必须画在页签内部')
  assert.match(strip, /closePane\(view\.id\.slice\(PANE_PREFIX\.length\)\)/, '点 × 关的是**那个面板视图**')
  assert.doesNotMatch(workbench, /closeActive/, '旧的"关当前页签"整条路径要删干净')
  assert.doesNotMatch(strip, /dsh-wb-tab-actions/, '页签条右端不再有"关闭当前标签"按钮组')
  assert.match(workbench, /const closePane = useCallback/, '关面板视图要单独一个函数')
})

test('★ 面板动作位：`[＋|▾]`（只在终端视图）/ 全屏 / 关闭，顺序照 VS Code', () => {
  const stripStart = workbench.indexOf('<div className="dsh-wb-tabs"')
  const strip = workbench.slice(stripStart, workbench.indexOf('\n      </div>\n', stripStart))
  const actions = strip.indexOf('dsh-wb-actions')
  assert.ok(actions > 0, '要有右侧动作组')
  assert.ok(strip.indexOf('toggleMaximize') > actions, '全屏在动作组里')
  assert.ok(strip.indexOf('toggle(false)') > strip.indexOf('toggleMaximize'), '关闭在最后')
  // ★ 用户要求：`[＋|▾]` 放到**最顶上面**（面板右上角，VS Code 的位置），
  //   而不是终端列表自己的表头里。
  assert.match(strip.slice(actions), /className="dsh-wb-split"/, '新建终端的分裂按钮在右上角动作组里')
  assert.match(strip.slice(actions), /current === VIEW_TERMINAL \? \(/, '它只在终端视图里出现')
  assert.ok(strip.indexOf('dsh-wb-split') < strip.indexOf('toggleMaximize'), '顺序：新建 → 全屏 → 关闭')
  assert.match(strip.slice(actions), /ref=\{shellAnchor\}/, '▾ 仍是 shell 菜单的锚点')
  // 表头（"终端"两个字 + 那颗旧的分裂按钮）整个删掉。
  assert.doesNotMatch(workbench, /dsh-wb-term-head/, '终端列表不再有表头行')
  assert.doesNotMatch(workbench, /dsh-wb-term-title/, '"终端"两个字要删掉')
  // 全屏要有两个状态的字形 + 可访问性属性。
  assert.match(strip, /maximized \? <IconRestoreOutline16 size=\{14\} \/> : <IconMaximizeOutline16 size=\{14\} \/>/)
  assert.match(strip, /aria-pressed=\{maximized\}/)
  assert.match(workbench, /const toggleMaximize = useCallback/, '全屏要能切换')
  assert.match(workbench, /setWorkbenchHeight\(maximized \? maximizedHeight\(\) : height, host\.current, center\.current\)/, '全屏高度走"中心列上边界到底边"')
  assert.match(workbench, /const maximizedHeight = useCallback/, '全屏高度要用**量出来的** top，不猜顶栏高度')
  assert.match(styles, /\.dsh-wb-panel\.is-maximized \.dsh-wb-resizer \{ display: none; \}/, '全屏时拖动条藏掉')
})

test('★ 拖动条：不能进 React，effect 依赖里不能有 height（否则第一帧后自己重挂，拖不动）', () => {
  assert.match(workbench, /const heightRef = useRef\(0\)/)
  assert.match(workbench, /currentHeight: \(\) => heightRef\.current/, '拖动读 ref，不读渲染期的 height')
  assert.match(workbench, /heightRef\.current = next\s*\n\s*setWorkbenchHeight\(next, host\.current, center\.current\)/, '拖动只写 DOM + ref')
  assert.doesNotMatch(workbench, /setProperty\(['"]--devtools-workbench-height/, '拖动时不能写 <html> 的 CSS 变量（会让样式引擎重算整棵树）')
  assert.doesNotMatch(styles, /var\(--devtools-workbench-height/, '高度不走根上的 CSS 变量（内联样式直写）')
  assert.match(
    workbench,
    /const cached = bounds\.current\s*\n\s*if \(cached !== undefined && cached\.element === element && cached\.left === left && cached\.right === right\) return/,
    '左右边界没变就别重复写 style.left/right（同值写入也会触发样式重算）',
  )
  assert.doesNotMatch(workbench, /apply: \(next\) => \{\s*\n\s*updatePanelState/, '拖动绝不能走 updatePanelState（每帧一次全量重渲染）')
  assert.match(workbench, /\}, \[open, maximized, sessionId\]\)/, '拖动条的 effect 依赖里**不能**有 height')
  // 松手才落库。
  assert.match(workbench, /end: \(\) => \{\s*\n\s*dragging\.current = false\s*\n\s*updatePanelState\(sessionId, \{ height: heightRef\.current \}\)/)
})

test('★ 会话标题栏的开关必须和同槽位的平台按钮同尺寸（28×28 + 16px 图标）', () => {
  const toggle = read('src/client/HeaderToggle.tsx')
  // 票 10：组件里不再手写 <svg>，字形收进 icons 模块；尺寸经 props 传 16px。
  assert.match(toggle, /<IconWorkbenchToggle16 size=\{16\} \/>/, '图标 16px（平台同槽位就是 16px）')
  assert.doesNotMatch(toggle, /<svg\s/, '组件里不许再手写 <svg>')
  assert.doesNotMatch(toggle, /size=\{14\}/, '原来画 14px，摆在平台按钮旁边明显小一圈')
  assert.match(styles, /\.dsh-wb-toggle \{[^}]*width: 28px; height: 28px/, '按钮 28×28')
})

test('★ 终端列表宽度必须能拖，而且拖动同样**不进 React**', () => {
  assert.match(workbench, /className="dsh-wb-col-resizer"/, 'stage 和 list 之间要有竖向拖动条')
  assert.match(workbench, /data-wb-col-resizer=""/, '拖动条要有稳定的 data 属性给 effect 找')
  assert.match(workbench, /axis: 'x'/, '横向拖动共用同一个状态机，靠 axis 区分')
  assert.match(workbench, /currentHeight: \(\) => termWidthRef\.current/, '读 ref，不读渲染期的值')
  assert.match(workbench, /termList\.current\.style\.width = `\$\{String\(next\)\}px`/, '拖动只写 DOM')
  assert.doesNotMatch(workbench, /apply: \(next\) => \{\s*\n\s*updatePanelState\(sessionId, \{ termWidth/, '拖动不能走 updatePanelState')
  assert.match(workbench, /updatePanelState\(sessionId, \{ termWidth: termWidthRef\.current \}\)/, '松手才落库')
  // ★ 拖动条 effect 的依赖：**不能有 `termWidth`**（拖动中每帧都在变的值，
  //   进了依赖就会每帧重挂拖动条，松手前的位移全丢）；**必须**有 `termListOpen`
  //   （列表收起时那整块不在 DOM 里，见 term-list-toggle.test.mjs）。
  //   定位用**列**拖动条自己的选择器（`attachResizer` 在文件里有两处：纵向那条
  //   是面板高度，先出现 —— 用 `indexOf('attachResizer(')` 会取错那一处）；
  //   写回宽度那条 effect 的依赖里有 `termWidth` 是**对的**，泛扫会误报。
  const resizerEffect = workbench.slice(workbench.indexOf("'[data-wb-col-resizer]'"))
  const deps = /^\s*\}, \[([^\]]*)\]\)/mu.exec(resizerEffect)
  assert.ok(deps !== null, '找不到拖动条 effect 的依赖数组')
  assert.ok(!deps[1].includes('termWidth'), `拖动条的依赖里不能有 termWidth：${deps[1]}`)
  assert.ok(deps[1].includes('termListOpen'), '收起列表后拖动条必须跟着卸载')
  const state = read('src/client/layout/state.ts')
  assert.match(state, /readonly termWidth: number/, '宽度要持久化')
  assert.match(state, /export const TERM_WIDTH_MIN = 120/, '要有下限（再窄连实例名都看不全）')
  // 分界线要看得见：不是靠列表的 border，而是拖动条自己画一条线。
  assert.match(styles, /\.dsh-wb-col-resizer::after \{[^}]*background: var\(--dsw-alias-border-l3\)/, '分界线要看得见（separator-primary 太淡）')
  assert.match(styles, /\.dsh-wb-col-resizer:hover::after/, 'hover 时要变粗变色，让人看出来能拖')
})
