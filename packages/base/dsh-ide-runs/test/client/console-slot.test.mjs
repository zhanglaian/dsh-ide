/**
 * 票 06：控制台槽位（缓冲 / 复用 / 清除 / 右键菜单）的客户端回归。
 *
 * 覆盖（全部打在可观察行为上，不碰 DOM 事件）：
 *   1. 槽位键对同一配置稳定、不同配置各自成槽（复用 `routing.ts` 的纯函数）；
 *   2. 同槽位再启动 → 缓冲清空、从头输出、不新增槽位行；
 *   3. 不同槽位不共享缓冲（清一个不影响另一个）；
 *   4. 「清除日志」只清文本 / lossy / spill 展示态：owner 与游标保留（重放不倒回）；
 *   5. 重放去重（同一 cursor 只消费一次）；
 *   6. 右键菜单项集合（清除日志 / 复制 / 全选）与空态禁用；
 *   7. SSR：控制台区域没有 `<input>`、没有过滤条。
 *
 * 跑法：`npm test`（脚本先把客户端编译到 `.scratch/client/`，和浏览器 bundle 同一份代码）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const routing = await import('../../.scratch/client/routing.js')
const buffer = await import('../../.scratch/client/client/console/buffer.js')
// 展示层与菜单条目表单独拆出来，Node 侧无需加载平台 primitives（种子模块）。
const consoleView = await import('../../.scratch/client/client/console/view.js')
const consoleMenu = await import('../../.scratch/client/client/console/menu-items.js')

/**
 * 造一条能参与槽位键 / 头行渲染的 run 记录。
 * @param overrides - 覆盖字段。
 * @returns run 记录。
 */
function run(overrides = {}) {
  return {
    id: 'run_1',
    label: 'demo-app',
    kind: 'custom',
    mode: 'run',
    module: '',
    argv: ['java', '-jar', 'app.jar'],
    cwd: '/w',
    status: 'running',
    ports: [],
    startedAt: 1,
    logBytes: 0,
    logLossy: false,
    ...overrides,
  }
}

/**
 * 造一帧 `runs/console`。
 * @param runs - run 列表。
 * @param logs - 日志增量。
 * @returns 帧。
 */
function frame(runs, logs) {
  return { runs, logs }
}

/** 一条日志增量。 */
function chunk(id, cursor, text, extra = {}) {
  return { id, cursor, text, lossy: false, ...extra }
}

/** 每个用例前清空模块级缓冲（单例之间隔离）。 */
test.beforeEach(() => {
  buffer.resetConsoleBuffersForTest()
})

test('★ 槽位键：同一运行配置稳定，不同配置 / 无配置各自成槽', () => {
  const a = run({ id: 'run_a', configId: 'cfg_1', startedAt: 1 })
  const b = run({ id: 'run_b', configId: 'cfg_1', startedAt: 2 })
  assert.equal(routing.slotKeyOf(a), routing.slotKeyOf(b), '同一配置的两次启动必须归一到同一个槽位')
  assert.equal(routing.slotKeyOf(a), 'config:cfg_1')
  assert.notEqual(routing.slotKeyOf(run({ configId: 'cfg_2' })), 'config:cfg_1')
  // 没有配置（Maven / AI）：沿用联合键，不含实例 id（同一目标再执行还是同一个槽位）
  assert.equal(routing.slotKeyOf(run({ kind: 'maven', module: 'order', entryPoint: 'package' })), 'maven:order:package')
})

test('★ 同槽位再启动：缓冲清空、从头输出、槽位行数不变', () => {
  const tracked = new Set(['config:cfg_1'])
  const old = run({ id: 'run_old', configId: 'cfg_1', startedAt: 1 })
  buffer.applyConsoleFrame('s1', frame([old], [chunk('run_old', 10, '旧输出 old output')]), tracked)
  assert.match(buffer.consoleBufferOf('s1', 'config:cfg_1').text, /old output/)

  // 同一配置再启动：宿主先停旧实例、再起新实例（新 id、startedAt 更大）。
  const fresh = run({ id: 'run_new', configId: 'cfg_1', startedAt: 2 })
  buffer.applyConsoleFrame('s1', frame([old, fresh], [chunk('run_new', 5, '全新输出 fresh output')]), tracked)
  const slot = buffer.consoleBufferOf('s1', 'config:cfg_1')
  assert.doesNotMatch(slot.text, /old output/, '同槽位再启动必须清掉上一轮的日志')
  assert.match(slot.text, /fresh output/)
  assert.equal(slot.generation, 1, '复用一次 = 缓冲重置一次')
  assert.equal(slot.ownerRunId, 'run_new', 'owner 跟着新实例走（下一次对账不会重复清空）')

  // 「不新增行」：窗口按槽位键分组，两条实例仍只占一个槽位。
  const groups = routing.slotGroupsOf([old, fresh], [{ id: 'cfg_1' }], 'run')
  assert.equal(groups.length, 1, '同一配置的两个实例只占一行')
  assert.equal(groups[0].latest.id, 'run_new')
})

test('★ 窗关着时重跑：重新挂流重放历史，也只显示**当前实例**的日志（历史不混入）', () => {
  const tracked = new Set(['config:cfg_1'])
  const old = run({ id: 'run_old', configId: 'cfg_1', startedAt: 1 })
  const fresh = run({ id: 'run_new', configId: 'cfg_1', startedAt: 2 })
  // 模拟"控制台晚挂上来"：宿主从头重放，同时给出新旧两条实例的增量。
  buffer.applyConsoleFrame(
    's1',
    frame([old, fresh], [chunk('run_old', 4, '上一轮日志 STALE'), chunk('run_new', 6, '这一轮 NEW')]),
    tracked,
  )
  const slot = buffer.consoleBufferOf('s1', 'config:cfg_1')
  assert.doesNotMatch(slot.text, /STALE/u, '历史实例的日志不属于当前槽位，重放时也不能混进来')
  assert.match(slot.text, /NEW/u)
  assert.equal(slot.ownerRunId, 'run_new')
})

test('★ 不同槽位不共享缓冲：清一个不影响另一个', () => {
  const tracked = new Set(['config:cfg_1', 'config:cfg_2'])
  const one = run({ id: 'run_1', configId: 'cfg_1', startedAt: 1 })
  const two = run({ id: 'run_2', configId: 'cfg_2', startedAt: 2 })
  buffer.applyConsoleFrame(
    's1',
    frame([one, two], [chunk('run_1', 3, 'one'), chunk('run_2', 4, 'two')]),
    tracked,
  )
  assert.match(buffer.consoleBufferOf('s1', 'config:cfg_1').text, /one/)
  assert.match(buffer.consoleBufferOf('s1', 'config:cfg_2').text, /two/)

  buffer.clearConsoleSlot('s1', 'config:cfg_1')
  assert.equal(buffer.consoleBufferOf('s1', 'config:cfg_1').text, '')
  assert.match(buffer.consoleBufferOf('s1', 'config:cfg_2').text, /two/, '清空是槽位级的，不能串到隔壁槽位')
  assert.equal(buffer.consoleBufferOf('s1', 'config:cfg_2').generation, 0)
})

test('★ 清除日志：只清文本 / lossy / spill 展示态，owner 与游标保留（重放不倒回）', () => {
  const tracked = new Set(['config:cfg_1'])
  const owner = run({ id: 'run_1', configId: 'cfg_1', startedAt: 1 })
  buffer.applyConsoleFrame(
    's1',
    frame([owner], [chunk('run_1', 9, '整个保留窗口', { lossy: true, spillPath: '/tmp/s1.log' })]),
    tracked,
  )
  const before = buffer.consoleBufferOf('s1', 'config:cfg_1')
  assert.equal(before.lossy, true)
  assert.equal(before.spillPath, '/tmp/s1.log')

  buffer.clearConsoleSlot('s1', 'config:cfg_1')
  const after = buffer.consoleBufferOf('s1', 'config:cfg_1')
  assert.equal(after.text, '', '清除后缓冲长度为 0')
  assert.equal(after.bytes, 0)
  assert.equal(after.lossy, false, 'lossy 展示态一起清掉')
  assert.equal(after.spillPath, undefined, 'spill 展示态清掉（磁盘文件不删，语义在注释里）')
  assert.equal(after.ownerRunId, 'run_1', 'owner 保留：下一帧不会把"清除"误判成"换实例"')

  // 重新挂流会从 cursor 0 重放：已经消费过的游标必须去重，不能把清掉的日志倒回来。
  buffer.applyConsoleFrame('s1', frame([owner], [chunk('run_1', 9, '整个保留窗口', { lossy: true })]), tracked)
  assert.equal(buffer.consoleBufferOf('s1', 'config:cfg_1').text, '', '重放不能把清除的日志倒回来')
})

test('★ 重放去重：同一 cursor 的增量只消费一次', () => {
  const tracked = new Set(['config:cfg_1'])
  const owner = run({ id: 'run_1', configId: 'cfg_1', startedAt: 1 })
  const first = chunk('run_1', 5, 'hello')
  buffer.applyConsoleFrame('s1', frame([owner], [first]), tracked)
  const once = buffer.consoleBufferOf('s1', 'config:cfg_1').text
  // 模拟"重新挂流"：同一段历史原样再来一遍。
  buffer.applyConsoleFrame('s1', frame([owner], [first]), tracked)
  assert.equal(buffer.consoleBufferOf('s1', 'config:cfg_1').text, once, '重放不能重复追加')
  // 新游标才追加。
  buffer.applyConsoleFrame('s1', frame([owner], [chunk('run_1', 11, ' world')]), tracked)
  assert.match(buffer.consoleBufferOf('s1', 'config:cfg_1').text, /hello world/)
})

test('★ 每段日志第一次出现时带 `$ label` + 命令行头行（终端手感）', () => {
  const tracked = new Set(['config:cfg_1'])
  const owner = run({ id: 'run_1', configId: 'cfg_1', startedAt: 1 })
  buffer.applyConsoleFrame('s1', frame([owner], [chunk('run_1', 3, 'boot')]), tracked)
  const text = buffer.consoleBufferOf('s1', 'config:cfg_1').text
  assert.match(text, /\$ demo-app/)
  assert.match(text, /> java -jar app\.jar/)
  assert.match(text, /boot/)
})

test('★ 右键菜单项集合：清除日志 / 复制 / 全选；空日志时后两项禁用', () => {
  const items = consoleMenu.consoleMenuItems(true)
  assert.deepEqual(items.map((item) => item.id), ['clear', 'copy', 'selectAll'])
  assert.deepEqual(
    items.map((item) => item.label),
    ['清除日志', '复制', '全选'],
    '未装 locale 时回退中文（t() 的约定）',
  )
  assert.equal(items.every((item) => item.disabled !== true), true)

  const empty = consoleMenu.consoleMenuItems(false)
  assert.equal(empty[0].disabled, undefined, '没有日志时"清除"仍然可用（幂等）')
  assert.equal(empty[1].disabled, true, '没有日志时复制禁用')
  assert.equal(empty[2].disabled, true, '没有日志时全选禁用')
})

/**
 * 渲染某个槽位的控制台正文（纯展示层；和生产组件的正文是同一份实现）。
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键（省略 = 空态）。
 * @returns 静态 HTML。
 */
function renderConsole(sessionId, slotKey) {
  const current = slotKey === undefined ? buffer.EMPTY_CONSOLE_BUFFER : buffer.consoleBufferOf(sessionId, slotKey)
  return renderToStaticMarkup(
    createElement(consoleView.ConsoleBodyView, {
      sessionId,
      buffer: current,
      ...(slotKey === undefined ? {} : { slotKey }),
    }),
  )
}

test('★ SSR：控制台区域没有 `<input>`、没有过滤条（只有输出）', () => {
  const tracked = new Set(['config:cfg_1'])
  const owner = run({ id: 'run_1', configId: 'cfg_1', startedAt: 1 })
  buffer.applyConsoleFrame('s1', frame([owner], [chunk('run_1', 4, 'boot ok')]), tracked)

  const html = renderConsole('s1', 'config:cfg_1')
  assert.match(html, /data-console-slot="config:cfg_1"/)
  assert.doesNotMatch(html, /<input/iu, '控制台区域内不能渲染任何 input')
  assert.doesNotMatch(html, /只显示选中实例的输出/u, '过滤条文案必须删掉')
  assert.doesNotMatch(html, /显示全部/u, '过滤条文案必须删掉')
  assert.doesNotMatch(html, /dsh-runs-console-filter/u, '过滤条的样式钩子必须删掉')
  assert.match(html, /role="log"/u, '正文仍然是日志区域')
  assert.match(html, /boot ok/u, '当前槽位的输出要显示出来')
})

test('★ SSR：没有当前槽位 → 空态（同样没有 input / 过滤条）', () => {
  const html = renderConsole('s2', undefined)
  assert.match(html, /data-console-empty/u)
  assert.match(html, /还没有选中控制台槽位/u)
  assert.doesNotMatch(html, /<input/iu)
  assert.doesNotMatch(html, /dsh-runs-console-filter/u)
})

test('★ SSR：底部控制台日志溢出不显示黄色提示条 / 完整日志路径', () => {
  const tracked = new Set(['config:cfg_1'])
  const owner = run({ id: 'run_1', configId: 'cfg_1', startedAt: 1 })
  buffer.applyConsoleFrame(
    's1',
    frame([owner], [chunk('run_1', 9, '只保留内存窗口里的最后一段', { lossy: true, spillPath: '/tmp/full.log' })]),
    tracked,
  )

  const html = renderConsole('s1', 'config:cfg_1')
  assert.match(html, /只保留内存窗口里的最后一段/u, '日志正文仍要显示')
  assert.doesNotMatch(html, /data-console-lossy/u, '底部控制台不能再画 lossy 提示条')
  assert.doesNotMatch(html, /内存窗口已丢过数据/u, '底部控制台不能显示丢日志提示文字')
  assert.doesNotMatch(html, /完整日志/u, '底部控制台不能显示完整日志提示')
  assert.doesNotMatch(html, /\/tmp\/full\.log/u, '落盘路径不能出现在底部控制台里')
})

test('★ SSR：渲染某个槽位时不会混入别的槽位的日志（不串味）', () => {
  buffer.applyConsoleFrame(
    's1',
    frame(
      [run({ id: 'run_1', configId: 'cfg_1', startedAt: 1 }), run({ id: 'run_2', configId: 'cfg_2', startedAt: 2 })],
      [chunk('run_1', 2, 'SLOT_ONE'), chunk('run_2', 2, 'SLOT_TWO')],
    ),
    new Set(['config:cfg_1', 'config:cfg_2']),
  )
  const html = renderConsole('s1', 'config:cfg_1')
  assert.match(html, /SLOT_ONE/u)
  assert.doesNotMatch(html, /SLOT_TWO/u, '控制台只显示当前槽位的日志')
})
