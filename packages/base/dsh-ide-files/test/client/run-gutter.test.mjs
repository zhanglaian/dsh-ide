/**
 * 编辑器 gutter 的**运行菜单 + 手势**（票 02 建立，票 07 换成平台菜单）。
 *
 * 票 02：右键 / 长按出菜单，不可调试的入口（npm 脚本、旧版运行组件）里**调试
 * 整项不出现**（spec D5：不画灰按钮），「运行」仍然可用。
 *
 * 左键直接运行，右键 / 键盘 / 长按开菜单（`gutterGestureOf` 钉住）；菜单项随 runs
 * 的能力增减；断点尺寸常量与 CSS 同源。
 *
 * editor-idea-gutter：断点不再占自己的一列，圆点通过 `lineNumberMarkers` 画在
 * **行号格**里（有断点的行不画数字）；行号 → 运行 ▶ → 折箭的次序对齐 IDEA；
 * 折叠列默认透明、鼠标进入任意 gutter 区域才显示；点击行号 = 切换断点（**先问
 * 宿主这门语言能不能调试**，能调就照常请求后端，由 `applied:false` 回答这一行
 * 有没有代码 —— 前端不再自己猜可执行行）。所以这里同时是 gutter 布局与断点落点
 * 的口径测试。
 *
 * 票 02（热更新交互重构）：
 * 1. 菜单固定为**三项**：运行 / 调试 / 打开运行配置，任何锚点、任何实例状态都
 *    不会出现第四项（含灰项）——「热更新」项与 `devState` / `devToggle` 已删，
 *    文件插件不再知道热更新存在（spec D5）；
 * 2. 调试项出不出现由 runs 侧读宿主 `config.capability.debug` 后的
 *    `debugSupport.supported` 决定，gutter 自己不再按锚点种类 / `run.via` 判；
 * 3. 菜单仍是「零尺寸 fixed 包裹元素 + 列表绝对定位」，不依赖 CSS anchor 定位。
 *
 * 这里测**纯函数 + 源码口径**，不造 EditorView：仓库测试零依赖，没有 jsdom 布局；
 * 菜单 DOM 的键盘/点击行为在真实浏览器里由人眼与 E2E 覆盖。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()

const { gutterGestureOf, runMenuEntries, runGutterExtensions, runMenuPlacementOf } = await import(
  '../../.scratch/client/client/editor/run-gutter.js'
)
const { BREAKPOINT_DOT_SIZE_PX } = await import('../../.scratch/client/client/editor/debug.js')

/** 读源码（Windows 检出是 CRLF，统一归一成 LF 再匹配，否则断言必红）。 */
const readSource = (relative) =>
  readFileSync(new URL(relative, import.meta.url), 'utf8').replaceAll('\r\n', '\n')

/** 菜单项按 id 取。 */
function entryOf(entries, id) {
  const found = entries.find((entry) => entry.id === id)
  assert.ok(found, `菜单里没有 ${id}`)
  return found
}

/** 菜单项 id 列表（断言顺序用）。 */
function idsOf(entries) {
  return entries.map((entry) => entry.id)
}

/** 抠一段 CSS 规则体（`selector {` 到下一个 `}`），找不到直接红。 */
function cssRule(source, selector) {
  const from = source.indexOf(`${selector} {`)
  assert.ok(from >= 0, `styles.ts 里找不到 ${selector}`)
  const bodyStart = from + selector.length + 2
  const end = source.indexOf('}', bodyStart)
  assert.ok(end > bodyStart, `${selector} 的规则体没闭合`)
  return source.slice(bodyStart, end)
}

// ── ① 菜单模型：固定三项，不可用动作不出现（spec D5）──────────────────
test('★ Java 入口 + 可调试 + 能打开配置：菜单恰好 运行 / 调试 / 打开运行配置 三项', () => {
  const entries = runMenuEntries({
    anchorKind: 'java',
    launchAvailable: true,
    openConfigAvailable: true,
    debug: { supported: true },
  })
  assert.deepEqual(idsOf(entries), ['run', 'debug', 'open-config'])
  assert.equal(entryOf(entries, 'run').enabled, true)
  assert.equal(entryOf(entries, 'run').hint, 'Shift+F10')
  assert.equal(entryOf(entries, 'debug').enabled, true)
  assert.equal(entryOf(entries, 'debug').hint, 'Shift+F9')
  assert.equal(entryOf(entries, 'open-config').enabled, true)
  assert.equal(entryOf(entries, 'open-config').separatorBefore, true)
})

test('★★ 不可调试（兜底 / 单文件运行 / 缺 dev loop / npm 锚点）：调试项整项不出现，不画灰项', () => {
  /*
   * 这些原因的**判据**在 runs / 宿主侧（`config.capability.debug`）；gutter 只认
   * `supported: false`，并且 spec D5 要求：不可用的动作不出现，不画灰按钮。
   * 原因文案由 runs 渲染，gutter 不再显示它（没有灰项就没有第二行原因）。
   */
  for (const anchorKind of ['java', 'npm-script']) {
    const entries = runMenuEntries({
      anchorKind,
      launchAvailable: true,
      openConfigAvailable: true,
      debug: { supported: false, reason: '这条配置不能调试（原因由 runs 渲染）' },
    })
    assert.deepEqual(
      idsOf(entries),
      ['run', 'open-config'],
      `${anchorKind}：调试不可用时整项不出现，不能是灰项`,
    )
    assert.equal(entries.some((entry) => !entry.enabled), false, '菜单里不能出现禁用项')
    assert.equal(entries.some((entry) => entry.id === 'debug'), false)
  }
})

test('★ 旧运行组件（没有 debugSupport）：调试项不出现，也不按锚点种类猜', () => {
  for (const anchorKind of ['java', 'npm-script']) {
    const entries = runMenuEntries({ anchorKind, launchAvailable: true, openConfigAvailable: true })
    assert.deepEqual(idsOf(entries), ['run', 'open-config'], `${anchorKind}：无从判断能力时不给调试入口`)
    assert.equal(entries.some((entry) => entry.id === 'debug'), false)
  }
})

test('★ 旧运行组件（没有 launch / 没有 openConfig）：对应项不出现，运行仍然可用', () => {
  assert.deepEqual(idsOf(runMenuEntries({ anchorKind: 'java', launchAvailable: false })), ['run'])
  assert.deepEqual(
    idsOf(runMenuEntries({ anchorKind: 'java', launchAvailable: true, debug: { supported: true } })),
    ['run', 'debug'],
  )
})

test('★★ 已落盘配置但 capability.run 不可用：运行项整项不出现（不可用项不画灰）', () => {
  /*
   * 票 02 后续：runs 侧读宿主给的 `config.capability.run`（ADR-0014），不可运行时
   * 菜单里**不出现**运行项 —— 点下去必失败的入口不渲染（spec D5）。
   */
  const entries = runMenuEntries({
    anchorKind: 'java',
    launchAvailable: true,
    openConfigAvailable: true,
    debug: { supported: false },
    run: { supported: false, reason: '这条配置不能运行（原因由 runs 渲染）' },
  })
  assert.deepEqual(idsOf(entries), ['open-config'], '运行 / 调试都不可用时只剩「打开运行配置」')
  assert.equal(entries.some((entry) => entry.id === 'run'), false)
  assert.equal(entries.some((entry) => !entry.enabled), false, '菜单里不能出现禁用项')
})

test('★★ 锚点还没有落盘配置：运行项保持乐观出现（gutter 是建配置入口）', () => {
  /*
   * 配置由第一次运行创建；没有配置时客户端无从知道将来的能力，保持今天的乐观
   * 行为（runs 侧 `runSupport` 对无配置返回 supported: true）。
   */
  for (const options of [
    { anchorKind: 'java', launchAvailable: true, run: { supported: true } },
    { anchorKind: 'java', launchAvailable: true, run: undefined },
    // 旧版 runs 没有 `runSupport` 成员：同样保持乐观（今天的菜单形状）。
    { anchorKind: 'java', launchAvailable: true },
  ]) {
    const entries = runMenuEntries(options)
    assert.deepEqual(idsOf(entries), ['run'], `${JSON.stringify(options)}：没有配置时运行项必须还在`)
  }
})

test('★ 运行不可用但调试可用：只剩调试项（运行项不出现，调试仍按自己的能力）', () => {
  const entries = runMenuEntries({
    anchorKind: 'java',
    launchAvailable: true,
    openConfigAvailable: true,
    debug: { supported: true },
    run: { supported: false },
  })
  assert.deepEqual(idsOf(entries), ['debug', 'open-config'])
})

test('★ gutter 把 runs 的 runSupport 接进菜单（run: runOf(anchor)）', () => {
  const source = readSource('../../src/client/editor/run-gutter.ts')
  assert.match(source, /runSupport\?\(/u, '运行能力必须走 runs 提供的可选成员 runSupport')
  assert.match(source, /run: runOf\(anchor\)/u, '菜单必须把 runs 给的运行能力传给构造器')
})

test('★★ 任何锚点 / 能力组合都不超过三项、没有第四项、没有灰项、运行在时恒第一位', () => {
  const allowed = new Set(['run', 'debug', 'open-config'])
  const combos = []
  for (const anchorKind of ['java', 'npm-script']) {
    for (const launchAvailable of [true, false]) {
      for (const openConfigAvailable of [true, false]) {
        for (const debug of [undefined, { supported: true }, { supported: false }]) {
          for (const run of [undefined, { supported: true }, { supported: false }]) {
            combos.push({
              anchorKind,
              launchAvailable,
              openConfigAvailable,
              ...(debug === undefined ? {} : { debug }),
              ...(run === undefined ? {} : { run }),
            })
          }
        }
      }
    }
  }
  for (const options of combos) {
    const entries = runMenuEntries(options)
    const ids = idsOf(entries)
    assert.ok(entries.length <= 3, `${JSON.stringify(options)}：菜单超过三项（出现第四项）`)
    assert.deepEqual(ids.filter((id) => !allowed.has(id)), [], `${JSON.stringify(options)}：出现了未知菜单项`)
    assert.equal(new Set(ids).size, ids.length, `${JSON.stringify(options)}：菜单项重复`)
    assert.equal(entries.every((entry) => entry.enabled), true, `${JSON.stringify(options)}：出现了灰项`)
    if (options.run?.supported !== false) {
      assert.equal(ids[0], 'run', `${JSON.stringify(options)}：运行可用时必须恒定在第一项`)
    } else {
      assert.equal(ids.includes('run'), false, `${JSON.stringify(options)}：运行不可用时不许出现运行项`)
    }
  }
})

test('菜单项都有可读文案与 aria-label（不是纯图标按钮）', () => {
  for (const anchorKind of ['java', 'npm-script']) {
    for (const debug of [{ supported: true }, { supported: false }, undefined]) {
      const options = { anchorKind, launchAvailable: true, openConfigAvailable: true }
      for (const entry of runMenuEntries(debug === undefined ? options : { ...options, debug })) {
        assert.ok(entry.label.length > 0)
        assert.ok(entry.ariaLabel.length > 0)
      }
    }
  }
})

test('★ gutter 不再知道热更新：没有 dev 菜单项 / devState / devToggle / run.menu.dev 文案', () => {
  const gutterSource = readSource('../../src/client/editor/run-gutter.ts')
  // 菜单项 id 只有三个；IDEA 的三项设计（spec D5）。
  assert.match(gutterSource, /export type RunMenuId = 'run' \| 'debug' \| 'open-config'/u)
  // 跨 bundle 的 dev 成员必须从**接口与实现**里都删掉（文件插件不再知道热更新）。
  for (const banned of ['devState', 'devToggle', 'GutterDevState', 'GutterDevOutcome', "id: 'dev'"]) {
    assert.doesNotMatch(gutterSource, new RegExp(banned), `run-gutter.ts 里还有 ${banned}`)
  }
  // 调试项只按 runs 的能力出现。
  assert.match(gutterSource, /debugSupport\?\(/u, '调试能力必须走 runs 提供的可选成员 debugSupport')
  assert.match(gutterSource, /debug: debugOf\(anchor\)/u, '菜单必须把 runs 给的调试能力传给构造器')
  assert.doesNotMatch(
    gutterSource,
    /from '@zhangzhian\/dsh-ide-runs/u,
    'files 包不能 import runs 的实现（跨 bundle 只能按结构类型接）',
  )
  // 本地化字典里 dev 文案整组删掉（含 8 语言，根 locale.test.mjs 守键位一致）。
  const localeSource = readSource('../../src/client/locale/index.ts')
  assert.doesNotMatch(localeSource, /"run\.menu\.dev/u, '字典里不该再有 run.menu.dev* 文案')
  assert.doesNotMatch(localeSource, /"run\.menu\.(?:notDebuggable|debugJavaOnly|debugUnsupported)"/u)
})

test('★ 打开运行配置：可用时出现，并且前面有一条分隔线', () => {
  const entries = runMenuEntries({ anchorKind: 'java', launchAvailable: true, openConfigAvailable: true })
  const open = entryOf(entries, 'open-config')
  assert.equal(open.enabled, true)
  assert.equal(open.separatorBefore, true, '打开运行配置和启动动作之间要有一条分隔线')
  assert.equal(open.hint, undefined, '可用项不带原因文案')
})

test('★ 打开运行配置：能力缺失时整项不出现（不做死按钮）', () => {
  const entries = runMenuEntries({ anchorKind: 'java', launchAvailable: true })
  assert.equal(entries.some((entry) => entry.id === 'open-config'), false)
})

// ── ③ 左键直接运行；右键 / 键盘 / 长按开菜单 ───────────────────────────
test('★★ 桌面左键按在 ▶ 上 → 直接运行', () => {
  const gesture = gutterGestureOf({ type: 'mouse', button: 0, touchRecent: false, line: 4, x: 120, y: 240 })
  assert.deepEqual(gesture, { type: 'run', line: 4 })
})

test('★★ 只有桌面左键直接运行；其它鼠标按键不触发运行', () => {
  assert.deepEqual(
    gutterGestureOf({ type: 'mouse', button: 0, touchRecent: false, line: 4, x: 1, y: 2 }),
    { type: 'run', line: 4 },
  )
  for (const button of [1, 2, 3]) {
    const gesture = gutterGestureOf({ type: 'mouse', button, touchRecent: false, line: 4, x: 1, y: 2 })
    assert.deepEqual(gesture, { type: 'ignore' }, `button=${String(button)} 不该直接执行`)
  }
})

test('★ 触屏合成的 mousedown 忽略：交给 pointerup 决定 tap（运行）/ 长按（菜单）', () => {
  const gesture = gutterGestureOf({ type: 'mouse', button: 0, touchRecent: true, line: 4, x: 1, y: 2 })
  assert.deepEqual(gesture, { type: 'ignore' }, '一次 tap 不能既跑一次又弹一次菜单')
})

test('★ 右键 / Shift+F10 / ContextMenu 键 / 下箭头 → 同一个菜单', () => {
  assert.deepEqual(gutterGestureOf({ type: 'context-menu', line: 3, x: 5, y: 6 }), {
    type: 'menu',
    line: 3,
    x: 5,
    y: 6,
  })
  for (const input of [
    { key: 'F10', shiftKey: true },
    { key: 'ContextMenu', shiftKey: false },
    { key: 'ArrowDown', shiftKey: false },
  ]) {
    assert.deepEqual(
      gutterGestureOf({ type: 'key', line: 3, x: 5, y: 6, ...input }),
      { type: 'menu', line: 3, x: 5, y: 6 },
      `${input.key} 应该开菜单`,
    )
  }
})

test('★ 键盘 Enter / 空格仍然是直接运行（票 02 的快捷路径保留）', () => {
  for (const key of ['Enter', ' ']) {
    assert.deepEqual(gutterGestureOf({ type: 'key', key, shiftKey: false, line: 7, x: 0, y: 0 }), {
      type: 'run',
      line: 7,
    })
  }
  // 其它键不处理（Esc 归菜单自己管）。
  assert.deepEqual(gutterGestureOf({ type: 'key', key: 'Escape', shiftKey: false, line: 7, x: 0, y: 0 }), {
    type: 'ignore',
  })
})

// ── ④ 断点圆点画在**行号格**里（IDEA 观感）──────────────────────────
test('★★ 断点圆点尺寸常量：12px', () => {
  assert.equal(BREAKPOINT_DOT_SIZE_PX, 12)
})

test('★★ 断点是行号 gutter 里的绝对定位盒子（12px / 圆形 / 实心 currentColor / 错误色）', () => {
  const styles = readSource('../../src/client/styles.ts')
  const dot = cssRule(styles, '.dsh-files-breakpoint-dot')
  assert.match(dot, new RegExp(`width:\\s*${String(BREAKPOINT_DOT_SIZE_PX)}px`), '圆点宽度必须是 12px 的盒子')
  assert.match(dot, new RegExp(`height:\\s*${String(BREAKPOINT_DOT_SIZE_PX)}px`), '圆点高度必须是 12px 的盒子')
  assert.match(dot, /border-radius:\s*50%/u, '圆点必须是圆')
  assert.match(dot, /background-color:\s*currentColor/u, '实心圆用 currentColor')
  assert.match(dot, /color:\s*var\(--dsw-alias-state-error-primary\)/u, '行号文字是灰的，圆点要自带错误色')
  /*
   * 绝对定位 + 贴右：数字是右对齐的，圆点因此落在数字原本的位置上
   * （用户反馈"断点与行那列有点歪"—— 早先是格内居中，看起来像另起一条左车道）。
   */
  assert.match(dot, /position:\s*absolute/u, '圆点要绝对定位在行号格里')
  assert.match(dot, /right:\s*3px/u, '圆点贴着数字的右边缘（行号格右内边距 4px）')
  assert.match(dot, /top:\s*50%/u, '纵向居中')
  assert.match(dot, /transform:\s*translateY\(-50%\)/u)
  // 不许再靠 ● / ○ 字形画圆点：字号随字体/缩放漂，盒子不漂。
  // （只查"写成 textContent"的用法 —— 注释里提旧字形是在记录为什么改。）
  const debugSource = readSource('../../src/client/editor/debug.ts')
  assert.doesNotMatch(
    debugSource,
    /textContent\s*=\s*[^\n;]*[●○]/u,
    'debug.ts 里又用 ● / ○ 字形当断点了',
  )
})

test('★★ 断点不再单独占一列：`lineNumberMarkers` 喂给行号 gutter', () => {
  const debugSource = readSource('../../src/client/editor/debug.ts')
  assert.match(debugSource, /lineNumberMarkers\.from\(breakpointField\)/u, '断点标记必须喂给行号 gutter')
  assert.doesNotMatch(debugSource, /gutter\(\{/u, 'debug.ts 里不许再开第二列断点 gutter')
  const styles = readSource('../../src/client/styles.ts')
  assert.doesNotMatch(styles, /\.dsh-files-breakpoint-gutter/u, '旧的断点列样式要删干净')
  // 圆点的包含块（行号格）要能绝对定位。
  const theme = readSource('../../src/client/editor/theme.ts')
  assert.match(theme, /\.cm-lineNumbers \.cm-gutterElement'?:?\s*\{[^}]*position:\s*'relative'/u, '行号格要 position: relative')
})

test('★★ 行号 gutter 上按一下 = 切换断点；能不能打由宿主回答（前端不再猜可执行行）', async () => {
  const { EditorState } = await import('@codemirror/state')
  const { toggleBreakpointAt } = await import('../../.scratch/client/client/editor/debug.js')
  const doc = 'class A {\n\n  void f() {\n    int x = 1;\n  }\n}\n'
  const view = { state: EditorState.create({ doc }) }
  const calls = []
  const debug = {
    api: {
      toggleBreakpoint: async (sessionId, path, line) => {
        calls.push([sessionId, path, line])
      },
      breakpoints: () => [{ line: 2, applied: true }],
      muted: () => false,
      paused: () => undefined,
      // 宿主是这个事实的唯一来源：这里只让 .java 可调试（YAML 之类回答 false）。
      debuggable: (sessionId, path) => path.endsWith('.java'),
      refresh: async () => undefined,
      subscribe: () => () => undefined,
      hover: async () => undefined,
    },
    sessionId: 's1',
    path: 'src/A.java',
  }
  // 没有调试服务：不接手、不报错。
  assert.equal(toggleBreakpointAt(view, 0, undefined), false, '没装 runs 时行号点击应原样放过')
  assert.equal(calls.length, 0)

  // 空行 / 收尾行（第 5 行）：宿主说这门语言可调试 → **照常请求后端**。
  // 前端不再用 looksExecutable 猜哪一行有代码；后端拒绝时回 applied:false + 原因。
  assert.equal(toggleBreakpointAt(view, view.state.doc.line(5).from, debug), true)
  await Promise.resolve()
  assert.deepEqual(calls, [['s1', 'src/A.java', 5]], '空行也要问后端（空心点由 applied:false 给出）')
  // 类声明行（第 1 行）：同样交给后端判定。
  assert.equal(toggleBreakpointAt(view, view.state.doc.line(1).from, debug), true)
  await Promise.resolve()
  assert.deepEqual(calls, [['s1', 'src/A.java', 5], ['s1', 'src/A.java', 1]], '声明行也要问后端')
  // 已有断点的行（第 2 行，虽然现在是空行）：原样切换（删除）。
  assert.equal(toggleBreakpointAt(view, view.state.doc.line(2).from, debug), true)
  await Promise.resolve()
  assert.deepEqual(calls, [['s1', 'src/A.java', 5], ['s1', 'src/A.java', 1], ['s1', 'src/A.java', 2]])
  // 可执行的行（第 4 行）：原样切换那一行。
  assert.equal(toggleBreakpointAt(view, view.state.doc.line(4).from, debug), true)
  await Promise.resolve()
  assert.deepEqual(calls, [
    ['s1', 'src/A.java', 5],
    ['s1', 'src/A.java', 1],
    ['s1', 'src/A.java', 2],
    ['s1', 'src/A.java', 4],
  ])

  // YAML 之类不可调试的文件：**宿主答 false → 一个请求都不发**，行号点击原样放过。
  const yaml = { ...debug, path: 'src/application-dev.yaml' }
  assert.equal(toggleBreakpointAt(view, 0, yaml), false, '宿主答 false 时不该接手行号点击')
  assert.equal(toggleBreakpointAt(view, view.state.doc.line(3).from, yaml), false)
  await Promise.resolve()
  assert.deepEqual(
    calls,
    [
      ['s1', 'src/A.java', 5],
      ['s1', 'src/A.java', 1],
      ['s1', 'src/A.java', 2],
      ['s1', 'src/A.java', 4],
    ],
    '不可调试的语言不发任何 toggle 请求',
  )

  /*
   * 首帧：语言表还没加载，宿主回答「未知 = 允许」（票 08 第 3 条）。编辑器必须
   * 照常把请求发出去 —— 在这里再猜一次语言表就会把能调试的语言的第一次点击吞掉。
   */
  const unknown = { ...debug, path: 'src/app.py', api: { ...debug.api, debuggable: () => true } }
  assert.equal(toggleBreakpointAt(view, view.state.doc.line(3).from, unknown), true, '未知 ≠ 不能：首帧点得动')
  await Promise.resolve()
  assert.deepEqual(calls.at(-1), ['s1', 'src/app.py', 3], '快照为空时断点请求仍要发出')
})

test('★★ 断点只对宿主答可调试的语言开放；编辑器不再持有调试知识', () => {
  const debugSource = readSource('../../src/client/editor/debug.ts')
  assert.doesNotMatch(debugSource, /notExecutable/iu, '不能打的断点不再弹提示文案')
  assert.doesNotMatch(debugSource, /showEditorNotice|notify\(/u, '断点点击不再接提示出口')
  assert.doesNotMatch(debugSource, /looksExecutable/u, '前端不再猜「这一行可执行吗」（Python/装饰器上必错）')
  assert.doesNotMatch(debugSource, /localSyntaxFor/u, '调试闸门不该再读本地语法表')
  const editorSource = readSource('../../src/client/editor/CodeEditor.tsx')
  assert.match(editorSource, /function debugTargetFor\(/u, '调试服务要按文件过滤')
  assert.match(editorSource, /\.debuggable\(/u, '能不能调试要问宿主（debug.api.debuggable）')
  const localSyntax = readSource('../../src/client/editor/local-syntax.ts')
  assert.doesNotMatch(localSyntax, /debuggable/u, '本地语法表不再持有调试策略')
})

test('★★ 行号 / 运行 / 折叠三列的次序 = IDEA（▶ → 行号 → 折箭）', () => {
  const source = readSource('../../src/client/editor/CodeEditor.tsx')
  const lineNumbersAt = source.indexOf('lineNumbers({')
  const runAt = source.indexOf('compartments.current.run.of(')
  // W2 的本地结构兜底给 foldGutter 传了 foldingChanged 选项（不是无参调用）。
  const foldAt = source.indexOf('foldGutter({')
  assert.ok(lineNumbersAt >= 0 && runAt >= 0 && foldAt >= 0, '三列都必须注册')
  /*
   * 用户 2026-12-10 实拍（图 1）：断点打在行号上之后，行号与正文之间空出一条
   * 26px 的竖白条 —— 就是「行号 → ▶ → 折箭」里那两条多为空的窄列。行号现在紧贴
   * 折箭列 / 正文，图标列（▶）挪到最左，和 IDEA 一样。
   */
  assert.ok(runAt < lineNumbersAt, '运行 ▶ 列必须排在行号前面（行号要紧贴折箭列 / 正文）')
  assert.ok(lineNumbersAt < foldAt, '行号必须排在折叠 gutter 前面')
  // 行号点击要转给断点切换（行号格就是断点的命中区）。
  const handler = source.slice(lineNumbersAt, source.indexOf('}),', lineNumbersAt))
  assert.match(handler, /domEventHandlers/u, '行号 gutter 要有点击处理器')
  assert.match(handler, /toggleBreakpointAt\(/u, '行号点击要转给 toggleBreakpointAt')
  assert.match(handler, /debugTargetFor\(callbacks\.current\)/u, '点击时读当前的调试服务，并按可调试语言过滤')
})

test('★★ 折叠列：12px / 12px，默认透明，鼠标进入任意 gutter 区域就显示', () => {
  const theme = readSource('../../src/client/editor/theme.ts')
  const fold = theme.slice(theme.indexOf("'.cm-foldGutter': {"), theme.indexOf("'.cm-foldGutter span'"))
  assert.match(fold, /width:\s*'12px'/u, '折叠列 12px（用户要求"稍微大一点点"）')
  assert.match(fold, /opacity:\s*'0'/u, '折叠图标默认不可见')
  // 用户原话："鼠标放到行号、启动图标那些地方，收缩图标也要出来"。
  assert.match(fold, /\.cm-gutters:hover \.cm-foldGutter/u, '鼠标进入任意 gutter 区域就显示')
  assert.match(theme, /fontSize:\s*'12px'/u, '折箭字号 12px')
})

test('★★ 行号列紧凑：内边距 4px（用户要求"行号栏尽量缩小"）', () => {
  const theme = readSource('../../src/client/editor/theme.ts')
  assert.match(
    theme,
    /\.cm-lineNumbers \.cm-gutterElement'?[^}]*padding:\s*'0 4px'/u,
    '行号格内边距压到 0 4px',
  )
})

test('★★ 运行 gutter 窄列 + CSS 三角 + 行号区域手形', () => {
  const styles = readSource('../../src/client/styles.ts')
  const gutter = cssRule(styles, '.dsh-files-run-gutter')
  assert.match(gutter, /width:\s*14px/u, '运行列只要 14px（图标 12px + 两侧各 1px）')
  assert.match(styles, /\.dsh-files-run-mark::before\s*\{[^}]*border-left:\s*9px solid currentColor/u, '▶ 是 9×12 的 CSS 三角')
  assert.match(styles, /\.dsh-files-run-mark\s*\{[^}]*cursor:\s*pointer/u, '▶ 上是手形')
  const debug = readSource('../../src/client/editor/debug.ts')
  assert.match(debug, /editorAttributes\.of\(\{ class: 'dsh-files-has-debug' \}\)/u, '调试服务在场时给编辑器根节点打标记')
  const theme = readSource('../../src/client/editor/theme.ts')
  assert.match(
    theme,
    /&\.dsh-files-has-debug \.cm-lineNumbers \.cm-gutterElement'?[^}]*cursor:\s*'pointer'/u,
    '只有调试服务在场时行号才是手形（点下去真的会切换断点）',
  )
})

test('★ 未生效断点是警示色描边圆；静音断点 40% 透明', () => {
  const styles = readSource('../../src/client/styles.ts')
  const missing = cssRule(styles, '.dsh-files-breakpoint-dot.is-missing')
  assert.match(missing, /background-color:\s*transparent/u, '未生效 = 空心圆')
  assert.match(missing, /border:\s*2px solid currentColor/u, '未生效 = 描边圆')
  assert.match(missing, /--dsw-alias-state-warn-primary/u, '未生效用警示色')
  const muted = cssRule(styles, '.dsh-files-breakpoint-dot.is-muted')
  assert.match(muted, /opacity:\s*0\.4/u, '静音断点仍是 40% 透明')
})

test('★ 文件视图激活时藏掉对话区宽度把手（DSH 壳压在编辑器边缘的那条拖拽条）', () => {
  const styles = readSource('../../src/client/styles.ts')
  const view = styles.slice(styles.indexOf('const VIEW_CSS = `'), styles.indexOf('const DEBUG_CSS = `'))
  assert.match(view, /html\.dsh-files-view-active \[data-width-handle\]/u, '宽度把手要按 data 属性藏')
  assert.match(view, /display:\s*none !important/u, '必须真的从布局里收掉')
})

test('★ reduced-motion：gutter 图标没有过渡动画（菜单本身不加动画）', () => {
  const styles = readSource('../../src/client/styles.ts')
  // ★ 按块找，不能只看第一个 @media：spinner 也有一条 prefers-reduced-motion。
  const blocks = [...styles.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/gu)]
  assert.ok(
    blocks.some(
      (block) => block[1].includes('.dsh-files-run-mark') && /transition:\s*none/u.test(block[1]),
    ),
    '减少动效时要关掉 run mark 的过渡',
  )
})

// ── ⑥ 票 07 / 票 10：平台 Menu 锚在点击坐标 + 不再依赖 CSS anchor 定位 ──
test('★★ 菜单锚点 = 客户端视口坐标（anchorPoint）；下半屏往上翻', () => {
  const upper = runMenuPlacementOf({ x: 320, y: 180, viewportHeight: 900 })
  assert.deepEqual(
    upper.anchorPoint,
    { x: 320, y: 180 },
    '锚点必须就是这次手势的 clientX/clientY（0.2.2 的 anchorPoint 坐标系）',
  )
  assert.equal(upper.side, 'bottom', '视口上半部：菜单从指针下方展开')

  const lower = runMenuPlacementOf({ x: 320, y: 800, viewportHeight: 900 })
  assert.deepEqual(lower.anchorPoint, { x: 320, y: 800 })
  assert.equal(lower.side, 'top', '视口下半部：菜单要往上翻，否则会被贴着屏幕底边裁掉')
})

test('★ 票 10：横向夹在视口内（列表不再由平台做 CSS anchor 钳制）', () => {
  const right = runMenuPlacementOf({ x: 1600, y: 200, viewportHeight: 900, viewportWidth: 1600 })
  assert.ok(right.anchorPoint.x < 1600, '贴右边缘时锚点要左移，否则菜单会被裁掉')
  assert.ok(right.anchorPoint.x + 168 <= 1600, '夹取后菜单最小宽度必须放得下')
  assert.equal(right.anchorPoint.y, 200, '只夹横向，纵向锚点保持点击位置')

  const left = runMenuPlacementOf({ x: 2, y: 200, viewportHeight: 900, viewportWidth: 1600 })
  assert.equal(left.anchorPoint.x, 12, '贴左边缘时留 12px 边距')
})

test('★ 右键菜单的坐标来自 event.clientX / clientY', () => {
  const gutterSource = readSource('../../src/client/editor/run-gutter.ts')
  // 菜单锚点必须直接用客户端坐标：换成 offsetX/offsetY 或页面坐标都会偏。
  for (const type of ['contextmenu']) {
    const from = gutterSource.indexOf(`case '${type}': {`)
    assert.ok(from >= 0, `run-gutter.ts 里找不到 ${type} 分支`)
    const body = gutterSource.slice(from, gutterSource.indexOf('case ', from + 10))
    assert.match(body, /x: mouse\.clientX/u, `${type} 要把 clientX 交给菜单请求`)
    assert.match(body, /y: mouse\.clientY/u, `${type} 要把 clientY 交给菜单请求`)
  }
})

test('★ 菜单用平台 Menu（anchorPoint + 列表就地绝对定位），没有自绘卡片 / 过渡动画', () => {
  const menuSource = readSource('../../src/client/editor/run-menu.tsx')
  assert.match(
    menuSource,
    /import \{[^}]*\bMenu\b[^}]*\} from '@deepseek-ai\/dsh-client-ui-primitives'/u,
    '菜单必须来自平台 primitives（不许 fork / 自绘）',
  )
  /*
   * 宿主 0.2.2-rc.3 删除了 `getAnchorRect`，改用 `anchorPoint`（客户端视口坐标）；
   * 未知 props 会被静默丢弃 —— 所以这里既钉新 API，也钉旧的已经不在。
   */
  assert.match(menuSource, /anchorPoint=\{placement\.anchorPoint\}/u, '指针锚定必须传 anchorPoint（event.clientX/clientY 坐标系）')
  assert.match(menuSource, /side=\{placement\.side\}/u, '下半屏上翻仍然由我们算 side')
  assert.doesNotMatch(menuSource, /getAnchorRect/u, '旧 API 已从宿主删除，不许再出现')
  /*
   * 票 10 的核心修复：**不给 `Menu` 传 `portal`**。
   *
   * portal 模式下列表由平台的 CSS anchor 定位（`position-anchor` + `anchor()`）；
   * 这条链解析不到锚点时列表会退回 `.portal` 的 `bottom/right: 12px` —— 也就是
   * 用户报的「菜单跑到窗口右下角」。改为零尺寸 fixed 包裹元素 + 列表绝对定位后，
   * 位置只由 `anchorPoint` 决定，不再有第二个定位层。
   */
  assert.doesNotMatch(menuSource, /^\s+portal$/mu, '列表不许再走平台的 CSS anchor portal 定位')
  /*
   * 整棵 `Menu`（含 fixed 的包裹元素）仍要离开面板子树：面板有
   * `contain: size layout paint`，留在里面会以面板为包含块 → 整体偏移。
   */
  assert.match(menuSource, /import \{ createPortal \} from 'react-dom'/u, '锚点包裹元素也要离开面板子树')
  assert.match(menuSource, /createPortal\([\s\S]*?\n\s+document\.body,/u, '整棵 Menu portal 到 document.body')
  assert.match(menuSource, /document\.body/u)
  // 就地渲染的列表没有平台的 1100 层级；根包裹元素要把层级补回来，别被工作台盖住。
  assert.match(menuSource, /className="dsh-files-run-menu-root"/u, '菜单根包裹元素要带层级钩子类')
  assert.doesNotMatch(menuSource, /transition:|animation:/u, '菜单不加过渡动画（reduced-motion 也要零动画）')

  // 旧的 0×0 定位机制（宿主 div / 锚点 class / fixed 样式）不许留第二套。
  const styles = readSource('../../src/client/styles.ts')
  assert.match(styles, /\.dsh-files-run-menu-root \{/u, 'styles.ts 缺菜单根层级的样式')
  assert.match(cssRule(styles, '.dsh-files-run-menu-root'), /z-index:\s*1100/u, '菜单要盖在面板/工作台之上')
  assert.doesNotMatch(styles, /\.dsh-files-run-menu-host/u, '0×0 的 fixed 宿主样式要删掉')
  assert.doesNotMatch(styles, /\.dsh-files-run-menu-anchor/u, '0×0 的 fixed 锚点样式要删掉')
  assert.doesNotMatch(styles, /dsh-files-run-menu-anchor/u)
  assert.match(styles, /\.dsh-files-run-menu-row \{/u, '菜单行/提示文字样式仍然要用')
  assert.match(styles, /\.dsh-files-run-menu-hint \{/u, '禁用原因的第二行样式仍然要用')

  // 手写那套（showMenu / MENU_STYLE / WeakMap 关闭）整块删掉，不留两套实现。
  const gutterSource = readSource('../../src/client/editor/run-gutter.ts')
  assert.ok(!gutterSource.includes('MENU_STYLE ='), 'run-gutter.ts 里还有手写菜单的样式表')
  assert.ok(!gutterSource.includes('const openMenus'), 'run-gutter.ts 里还有手写菜单的 WeakMap 收口')
  assert.ok(!gutterSource.includes('new WeakMap'), 'run-gutter.ts 里还有手写菜单的生命周期收口')
  assert.ok(!gutterSource.includes("createElement('div')"), 'run-gutter.ts 里还在自己拼菜单 DOM')
})

// ── ⑦ 扩展仍可组合进 EditorState ───────────────────────────────────
test('运行 gutter 扩展可以组合进 EditorState（不抛错；field/gutter 都在）', async () => {
  const { EditorState } = await import('@codemirror/state')
  const calls = []
  const api = {
    configuredLines: () => [],
    anchors: (sessionId, path, text) => {
      calls.push({ sessionId, path, text })
      return [{ line: 3, kind: 'fake', label: 'Run App', primary: true }]
    },
    run: async () => ({ ok: true }),
    launch: async () => ({ ok: true }),
    subscribe: () => () => undefined,
  }
  const extensions = runGutterExtensions(api, 'sess-1', 'src/App.java')
  // 票 07：菜单生命周期交给 React 层（`RunMenuLayer`），不再有 WeakMap 收口插件。
  assert.equal(extensions.length, 3)
  const state = EditorState.create({
    doc: 'package demo;\n\npublic class App {\n  public static void main(String[] args) {}\n}\n',
    extensions,
  })
  assert.ok(state.doc.lines > 1)
  assert.equal(calls.length, 1, 'EditorState 创建时向 runs 要当前文本的锚点')
  assert.equal(calls[0].sessionId, 'sess-1')
  assert.equal(calls[0].path, 'src/App.java')
  assert.match(calls[0].text, /public static void main/u)
})

test('★ gutter 只消费 api.anchors：不再 import shared 的语言扫描器', () => {
  const source = readSource('../../src/client/editor/run-gutter.ts')
  assert.doesNotMatch(source, /from '@zhangzhian\/dsh-ide-shared\/anchors'/u, '基础编辑器不能再内置语言扫描器')
  assert.doesNotMatch(source, /\banchorsOf\(/u, '旧的 anchorsOf 封闭分派必须删掉')
  assert.match(source, /api\.anchors\(/u, '锚点必须从 runs 汇总的 detector 结果取')
})

test('★★ gutter 标记跟随 api.anchors 的行号；已配置行画绿色；非 primary 不画', async () => {
  const { EditorState } = await import('@codemirror/state')
  const api = {
    configuredLines: () => [3],
    anchors: () => [
      { line: 1, kind: 'fake', label: 'ignored', primary: false },
      { line: 3, kind: 'fake', label: 'Run fake', primary: true },
      { line: 99, kind: 'fake', label: 'out of range', primary: true },
    ],
    run: async () => ({ ok: true }),
    launch: async () => ({ ok: true }),
    subscribe: () => () => undefined,
  }
  const extensions = runGutterExtensions(api, 'sess', 'src/App.fake')
  const state = EditorState.create({ doc: 'one\ntwo\nthree\nfour\n', extensions })
  const marks = []
  for (let iter = state.field(extensions[0]).iter(); iter.value !== null; iter.next()) {
    marks.push(iter.value)
  }
  assert.equal(marks.length, 1, '只有 primary 且在文档内的锚点才画标记')
  assert.equal(marks[0].line, 3, '标记落在 detector 给出的行号')
  assert.equal(marks[0].configured, true, 'configuredLines 命中同一行 → 绿标')
})

test('旧版 runs（没有 anchors 成员 / anchors 抛错）：不画 ▶，编辑器不崩', async () => {
  const { EditorState } = await import('@codemirror/state')
  for (const anchors of [undefined, () => { throw new Error('broken plugin') }]) {
    const api = {
      configuredLines: () => [],
      ...(anchors === undefined ? {} : { anchors }),
      run: async () => ({ ok: true }),
      subscribe: () => () => undefined,
    }
    const extensions = runGutterExtensions(api, 'sess', 'src/App.fake')
    const state = EditorState.create({ doc: 'one\ntwo\n', extensions })
    const marks = []
    for (let iter = state.field(extensions[0]).iter(); iter.value !== null; iter.next()) marks.push(iter.value)
    assert.deepEqual(marks, [], '拿不到锚点时不画图标（旧 runs 兼容 / 插件失败降级）')
  }
})
