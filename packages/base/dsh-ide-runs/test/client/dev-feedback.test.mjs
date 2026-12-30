/**
 * 票 03 / spec D8：**「保存后发生了什么」只有该实例的输出一个出口**。
 *
 * 覆盖的是可观察行为（不测 hook 接线）：
 *   1. 一次热替换成功 → 输出里多一行（类数 / 模块 / 耗时）；
 *   2. 一次拒绝 / 失败 → 输出里多一行原因（warning 与 lastReload 同一句只保留一行）；
 *   3. 重复帧不刷屏（按 lastReload 身份 + warning code 去重）；
 *   4. 关掉热更新再开：只记新基线，不把历史重放进输出。
 *
 * 跑法：`npm test`（脚本先把 client 编译到 `.scratch/client/`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const feedback = await import('../../.scratch/client/client/dev-feedback.js')
const buffer = await import('../../.scratch/client/client/console/buffer.js')

/**
 * 造一条能算槽位键的运行实例。
 * @param overrides - 覆盖字段。
 * @returns run 记录。
 */
function run(overrides = {}) {
  return {
    id: 'run_1',
    label: 'shop',
    kind: 'maven',
    mode: 'run',
    module: '',
    argv: ['java', '-jar', 'shop.jar'],
    cwd: '/w',
    status: 'running',
    ports: [],
    startedAt: 1,
    logBytes: 0,
    logLossy: false,
    configId: 'cfg_1',
    ...overrides,
  }
}

/**
 * 造一份 `RunRecord.dev` 快照。
 * @param overrides - 覆盖字段。
 * @returns dev 快照。
 */
function dev(overrides = {}) {
  return {
    runId: 'run_1',
    label: 'shop',
    bootModule: '',
    mainClass: 'com.example.App',
    phase: 'watching',
    strategy: 'jdi',
    debugEndpoint: { transport: 'tcp', host: '127.0.0.1', port: 5005 },
    watchedModules: [],
    warnings: [],
    ...overrides,
  }
}

/**
 * 读这个会话控制台槽位的当前文本。
 * @returns 文本（还没写过缓冲时是空串）。
 */
function consoleText() {
  return buffer.peekConsoleBuffer('s1', 'config:cfg_1')?.text ?? ''
}

test.beforeEach(() => {
  buffer.resetConsoleBuffersForTest()
  feedback.resetDevFeedbackForTest()
})

test('★★ 一次热替换成功：输出里只多一行（类数 / 模块 / 耗时），重复帧不刷屏', () => {
  // 第一次看到 = 基线，不补历史。
  feedback.syncDevFeedback('s1', run({ dev: dev() }))
  assert.equal(consoleText(), '', '基线帧不该往输出里写任何东西')

  const reloaded = run({
    dev: dev({
      phase: 'watching',
      lastCompile: { module: 'shop-core', ms: 800, ok: true },
      lastReload: { at: 100, kind: 'hot-reloaded', count: 2, ms: 1234 },
    }),
  })
  feedback.syncDevFeedback('s1', reloaded)
  const once = consoleText()
  assert.match(once, /热更新：已热替换 2 个类/u)
  assert.match(once, /shop-core/u, '模块要写出来')
  assert.match(once, /1234ms/u, '耗时要写出来')

  // 同一帧再投几次（live 重发 / 两个窗口同时看）：不能追加。
  feedback.syncDevFeedback('s1', reloaded)
  feedback.syncDevFeedback('s1', { ...reloaded })
  assert.equal(consoleText(), once, '同一个 lastReload 身份只打一次')
})

test('★★ 一次拒绝：只留失败那一行（warning 与 lastReload 的原因同一句不重复刷）', () => {
  feedback.syncDevFeedback('s1', run({ dev: dev() }))
  const reason = '这条实例不是调试启动，结构变化需要重跑'
  const refused = run({
    dev: dev({
      phase: 'failed',
      message: reason,
      lastReload: { at: 200, kind: 'failed', count: 1, ms: 900, reason },
      warnings: [{ code: 'hot-reload-not-hot-swappable', message: reason }],
    }),
  })
  feedback.syncDevFeedback('s1', refused)
  const text = consoleText()
  assert.match(text, /热更新：失败（这条实例不是调试启动，结构变化需要重跑）/u)
  assert.equal(
    text.match(/热更新：失败/gu)?.length ?? 0,
    1,
    '一次拒绝只能有一行失败，不能 warning 再重复一遍',
  )
  assert.doesNotMatch(text, /hot-reload-not-hot-swappable/u, '同一句原因不再按 code 重复打')

  // 幂等：再投同一帧不追加。
  feedback.syncDevFeedback('s1', refused)
  assert.equal(consoleText(), text)
})

test('★ 其它 warning（不同 code）各自留一行，且按 code 去重', () => {
  feedback.syncDevFeedback('s1', run({ dev: dev() }))
  const warned = run({
    dev: dev({
      warnings: [
        { code: 'jdwp-not-started', message: 'JDWP could not start; hot reload uses a separate JDI attach.' },
      ],
    }),
  })
  feedback.syncDevFeedback('s1', warned)
  const text = consoleText()
  assert.match(text, /jdwp-not-started/u)
  assert.match(text, /JDWP could not start/u)

  // 同 code 的 warning 再来一次（live 重发）：不重复。
  feedback.syncDevFeedback('s1', warned)
  assert.equal(consoleText(), text)
})

test('★ 结构变化走容器重启：输出里明确说「已容器重启」（不能伪装成热替换）', () => {
  feedback.syncDevFeedback('s1', run({ dev: dev() }))
  feedback.syncDevFeedback(
    's1',
    run({
      dev: dev({ lastCompile: { module: '', ms: 300, ok: true }, lastReload: { at: 300, kind: 'restarted', count: 3, ms: 2500 } }),
    }),
  )
  const text = consoleText()
  assert.match(text, /已容器重启/u)
  assert.match(text, /根模块/u, '根模块的空串要写成「根模块」')
  assert.doesNotMatch(text, /已热替换/u, '容器重启不能写成热替换')
})

test('★★ 关掉热更新再开：只记新基线，不把上一次历史重放进输出', () => {
  feedback.syncDevFeedback('s1', run({ dev: dev() }))
  const reloaded = run({ dev: dev({ lastReload: { at: 400, kind: 'hot-reloaded', count: 1, ms: 500 } }) })
  feedback.syncDevFeedback('s1', reloaded)
  const afterFirst = consoleText()
  assert.match(afterFirst, /已热替换 1 个类/u)

  // detach：dev 快照消失 → 忘掉游标。
  feedback.syncDevFeedback('s1', run())
  // 再 attach 回来：同样是那条历史 lastReload，但这次是"新基线"，不能再打一遍。
  feedback.syncDevFeedback('s1', reloaded)
  assert.equal(consoleText(), afterFirst, '重新开启热更新不能把历史结果重放进输出')
})

test('★ 本地行落进该实例的槽位缓冲（不是别的槽位）', () => {
  feedback.syncDevFeedback('s1', run({ dev: dev() }))
  feedback.syncDevFeedback(
    's1',
    run({ dev: dev({ lastReload: { at: 500, kind: 'hot-reloaded', count: 1, ms: 100 } }) }),
  )
  assert.match(consoleText(), /已热替换 1 个类/u)
  assert.equal(buffer.peekConsoleBuffer('s1', 'config:cfg_2'), undefined, '不能写到别的槽位')
})

test('★★ 编译失败也要在输出里留一行（状态条删掉后这是唯一的反馈出口）', () => {
  feedback.syncDevFeedback('s1', run({ dev: dev() }))
  const broken = run({
    dev: dev({
      phase: 'compile-error',
      lastCompile: {
        module: 'shop-core',
        ms: 700,
        ok: false,
        error: 'ERROR A.java:[12,9] cannot find symbol\n  second line of output',
      },
    }),
  })
  feedback.syncDevFeedback('s1', broken)
  const text = consoleText()
  assert.match(text, /热更新：编译失败/u)
  assert.match(text, /shop-core/u, '要说清哪个模块没编过')
  assert.match(text, /cannot find symbol/u, '要带一行编译器输出')
  assert.doesNotMatch(text, /second line of output/u, '只取第一条有内容的行，不把整段输出灌进控制台')

  // 同一帧重发（live 重发 / 两个窗口同时看）：不追加。
  feedback.syncDevFeedback('s1', broken)
  assert.equal(consoleText(), text)

  // 修好保存一次（编译成功）不追加；再失败一次是新的一行。
  feedback.syncDevFeedback('s1', run({ dev: dev({ lastCompile: { module: 'shop-core', ms: 800, ok: true } }) }))
  assert.equal(consoleText(), text, '编译成功不该往输出里写东西')
  feedback.syncDevFeedback(
    's1',
    run({ dev: dev({ phase: 'compile-error', lastCompile: { module: 'shop-core', ms: 900, ok: false, error: 'boom' } }) }),
  )
  assert.match(consoleText(), /boom/u, '下一次编译失败必须是新的一行')
})
