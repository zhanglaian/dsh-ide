/**
 * 票 07：调试会话共享 JDI 连接做 `redefineClasses` + 热更新执行端口的适配函数。
 *
 * JDWP 单连接：调试会话 attach 后，语言插件再 spawn 独立的 `RedefineTool`
 * SocketAttach 同一端口会 `Connection refused`。这里单测钉住 runs 侧的两块：
 *
 * 1. `DebugSession.redefineClasses` 复用**注入的假后端**（ADR-0033 的 `DebugBackend`
 *    端口；不 spawn Java、不需要真 JVM/JDWP），把「类名 + 字节码」送进同一条连接；
 * 2. `sharedRedefineChannel(getSession)` 的 `available()` / `redefine()` 契约：
 *    有会话 → 可用；会话断开 → 失效并 `disconnected: true`（语言插件据此回落
 *    独立工具）；VM 拒绝结构变化 → 不算断连；重新 attach 后自动恢复。
 *
 * 语言插件那侧的「共享优先 / 无会话回落 / 断连回落 + warning」调用序列在
 * `dsh-ide-lang-java/test/dev-runtime.test.mjs`（票 07 用例）。
 */
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'

const lib = '../lib/'
const { DebugSession } = await import(`${lib}debug/session.js`)
const { isDisconnectedError } = await import(`${lib}debug/jdi-tool.js`)
const { sharedRedefineChannel } = await import(`${lib}debug/shared-redefine.js`)

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param {string} name - 断言名。
 * @param {() => unknown | Promise<unknown>} fn - 断言体。
 */
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

/** 一个"类名 + 字节码"的测试定义。 */
const definition = (name = 'com.shop.A', text = 'new-bytes') => ({
  name,
  bytes: new TextEncoder().encode(text),
})

/**
 * 假调试后端（ADR-0033 的 `DebugBackend` 端口）：`DebugSession` 的热替换路径
 * 只用到 onEvent / hotSwap / dispose。
 * @param {(definitions: readonly { name: string; bytes: Uint8Array }[]) => Promise<object>} redefine
 *   替代真实 `JdiBackend.hotSwap.redefine` 的实现。
 */
function fakeBackend(redefine) {
  const calls = []
  return {
    calls,
    backend: {
      onEvent: () => () => undefined,
      hotSwap: {
        available: () => true,
        redefine: async (definitions) => {
          calls.push(definitions)
          return await redefine(definitions)
        },
      },
      dispose: () => undefined,
    },
  }
}

/**
 * 用假后端开一条调试会话（不 spawn Java helper、不连 JDWP）。
 * @param {ReturnType<typeof fakeBackend>['backend']} backend - 假后端。
 */
async function attachSession(backend) {
  return new DebugSession(backend)
}

/**
 * 只覆盖断点身份路径的假后端（ADR-0033 第 5 条：`location` 对核心不透明）。
 * @param {{ location?: string | undefined, ok?: boolean, error?: string }} options
 *   后端回报的断点位置 / 成败 / 原因。
 */
function breakpointBackend({ location = 'com.shop.A', ok = true, error = undefined } = {}) {
  const cleared = []
  return {
    cleared,
    backend: {
      onEvent: () => () => undefined,
      async setBreakpoint() {
        return ok ? { ok: true, location } : { ok: false, location, error }
      },
      async clearBreakpoint(at) {
        cleared.push(at)
      },
      dispose: () => undefined,
    },
  }
}

await check('★ 断点身份中立：target 由后端 location 回填，清除时原样送回；快照里没有 className', async () => {
  const fake = breakpointBackend()
  const session = new DebugSession(fake.backend)
  await session.applyBreakpoint('src/main/java/com/shop/A.java', 8)
  const [installed] = session.snapshot().breakpoints
  assert.deepEqual(installed, {
    path: 'src/main/java/com/shop/A.java',
    line: 8,
    target: 'com.shop.A',
    applied: true,
  })
  assert.equal('className' in installed, false, '共享断点契约里不许再出现 JDI 形状的 className')
  await session.removeBreakpoint('src/main/java/com/shop/A.java', 8)
  assert.deepEqual(
    fake.cleared,
    [{ path: 'src/main/java/com/shop/A.java', line: 8, location: 'com.shop.A' }],
    '清除断点要用后端回填的不透明 target（类名原文不参与核心逻辑）',
  )
  session.dispose()
})

await check('★ 断点身份中立：后端拒绝时也把已知 location 写进 target（applied:false 保留原因）', async () => {
  const fake = breakpointBackend({ ok: false, error: 'No executable code at line 3' })
  const session = new DebugSession(fake.backend)
  await assert.rejects(() => session.applyBreakpoint('src/A.java', 3), /No executable code/u)
  const [rejected] = session.snapshot().breakpoints
  assert.equal(rejected.applied, false)
  assert.equal(rejected.target, 'com.shop.A')
  assert.equal(rejected.error, 'No executable code at line 3')
  assert.equal('className' in rejected, false, '未生效的断点也只带不透明 target')
  session.dispose()
})

await check('★ DebugSession.redefineClasses：复用已持有的 JDI VM，把类名 + 字节码送进去', async () => {
  const fake = fakeBackend(async (definitions) => ({ ok: true, count: definitions.length, skipped: [] }))
  const session = await attachSession(fake.backend)
  assert.equal(session.redefineAvailable(), true, '刚 attach 的会话应可作为共享通道')
  assert.equal(session.snapshot().phase, 'running')

  const bytes = new TextEncoder().encode('class-bytes')
  const result = await session.redefineClasses([{ name: 'com.shop.A', bytes }])
  assert.equal(result.ok, true, result.error)
  assert.equal(result.count, 1)
  assert.deepEqual(result.skipped, [])
  assert.equal(fake.calls.length, 1, '必须调用 JDI 的 redefineClasses（同一个 VM）')
  assert.equal(fake.calls[0][0].name, 'com.shop.A')
  assert.deepEqual([...fake.calls[0][0].bytes], [...bytes], '字节码原样送达 JDI')
  assert.equal(session.redefineAvailable(), true, '普通成功不影响共享通道')
  session.dispose()
})

await check('★ DebugSession.redefineClasses：没有变化类时直接成功、不碰 JDI', async () => {
  const fake = fakeBackend(async () => {
    throw new Error('should not be called')
  })
  const session = await attachSession(fake.backend)
  const result = await session.redefineClasses([])
  assert.equal(result.ok, true)
  assert.equal(result.count, 0)
  assert.equal(fake.calls.length, 0, '空定义不应发 JDI 命令')
  session.dispose()
})

await check('★ DebugSession：连接中途断 → disconnected + 共享通道立刻失效（回落独立工具的触发条件）', async () => {
  const fake = fakeBackend(async () => ({
    ok: false,
    count: 0,
    skipped: [],
    disconnected: true,
    error: 'VMDisconnectedException: connection is closed',
  }))
  const session = await attachSession(fake.backend)
  assert.equal(session.redefineAvailable(), true)

  const result = await session.redefineClasses([definition()])
  assert.equal(result.ok, false)
  assert.equal(result.disconnected, true, '断连必须带 disconnected，供语言插件回落独立连接')
  assert.equal(session.redefineAvailable(), false, '断连后共享通道必须立即失效')
  assert.equal(session.snapshot().phase, 'exited', '调试面板不能停在假的 running')
  assert.match(session.snapshot().message, /connection is closed/u)

  const again = await session.redefineClasses([definition()])
  assert.equal(again.disconnected, true, '失效后再调用仍是 disconnected，不得抛异常')
  session.dispose()
})

await check('★ DebugSession：VM 拒绝结构变化 ≠ 断连（仍 available，由上游走容器/进程重启）', async () => {
  const fake = fakeBackend(async () => ({
    ok: false,
    count: 1,
    skipped: [],
    error: 'UnsupportedOperationException: class structure changed',
  }))
  const session = await attachSession(fake.backend)
  const result = await session.redefineClasses([definition()])
  assert.equal(result.ok, false)
  assert.equal(result.disconnected, undefined, '结构变化不是断连')
  assert.equal(session.redefineAvailable(), true, '连接还在，共享通道仍可用')
  assert.equal(session.snapshot().phase, 'running')
  session.dispose()
})

await check('★ sharedRedefineChannel：有会话 → 可用；会话断开/换掉后自动失效；再 attach 恢复', async () => {
  const fake = fakeBackend(async (definitions) => ({ ok: true, count: definitions.length, skipped: ['com.shop.Stale'] }))
  let current
  const channel = sharedRedefineChannel(() => current)
  assert.equal(channel.available(), false, '没有调试会话时共享通道不可用')

  const unavailable = await channel.redefine([definition()])
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.disconnected, true, '无会话 = 连接不可用，语言插件回落独立工具')

  current = await attachSession(fake.backend)
  assert.equal(channel.available(), true, 'attach 后共享通道恢复（每次现取会话）')
  const shared = await channel.redefine([definition()])
  assert.equal(shared.ok, true)
  assert.equal(shared.count, 1)
  assert.deepEqual(shared.skipped, ['com.shop.Stale'], '跳过（类未加载）要透传')

  current.dispose()
  assert.equal(channel.available(), false, '调试会话退出后共享通道失效 → 热更新回落独立连接')

  const reattached = await attachSession(fake.backend)
  current = reattached
  assert.equal(channel.available(), true, '重新 attach 后恢复共享（同一通道对象）')
  current.dispose()
})

await check('★ sharedRedefineChannel：断连结果原样透传 disconnected（不吞成结构变化）', async () => {
  const fake = fakeBackend(async () => ({ ok: false, count: 0, skipped: [], disconnected: true, error: 'debug process exited (1)' }))
  const session = await attachSession(fake.backend)
  const channel = sharedRedefineChannel(() => session)
  assert.equal(channel.available(), true)
  const result = await channel.redefine([definition()])
  assert.equal(result.ok, false)
  assert.equal(result.disconnected, true)
  assert.match(result.error, /debug process exited/u)
  assert.equal(channel.available(), false, '断连后通道失效')
  session.dispose()
})

await check('★ dispose 摘掉 pause：detached 后不能继续画编辑器的暂停行', async () => {
  /** 捕获后端推上来的事件回调。 */
  let listener
  const backend = {
    onEvent: (fn) => {
      listener = fn
      return () => undefined
    },
    frames: async () => ({ ok: true, frames: [{ index: 0, className: 'demo', method: 'main', line: 6 }] }),
    variables: async () => ({ ok: true, variables: [] }),
    threads: async () => ({ ok: true, threads: [] }),
    hotSwap: { available: () => true, redefine: async () => ({ ok: true, count: 0, skipped: [] }) },
    dispose: () => undefined,
  }
  const debug = await attachSession(backend)
  listener({ kind: 'paused', reason: 'breakpoint' })
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(debug.snapshot().phase, 'paused')
  assert.equal(debug.snapshot().pause?.line, 6)
  debug.dispose()
  assert.equal(debug.snapshot().phase, 'detached')
  assert.equal(debug.snapshot().pause, undefined, 'detached 不能带旧 pause（否则编辑器黄色暂停行一直留着）')
})

await check('isDisconnectedError：只把"连接没了"算断连（结构变化不能误判）', () => {
  assert.equal(isDisconnectedError('debug process exited (1)'), true)
  assert.equal(isDisconnectedError('debug session disposed'), true)
  assert.equal(isDisconnectedError('VMDisconnectedException: connection is closed'), true)
  assert.equal(isDisconnectedError('UnsupportedOperationException: add method'), false)
  assert.equal(isDisconnectedError('redefine failed'), false)
  assert.equal(isDisconnectedError(undefined), false)
})

/*
 * 真机事故（单文件调试点「跳过」后应用自己跑完 + JDWP transport error）：
 * 桥的命令通道断掉时，宿主要能**说清楚**，并且不能因为收尸抛错把状态卡在 paused。
 */

/** 一个只够 `JdiSession` 用的假子进程句柄。 */
function fakeBridgeHandle({ stderr = 'FATAL command channel: boom\n', exit = new Promise(() => {}) } = {}) {
  return {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: undefined,
    collected: { stderr: { readFrom: () => ({ text: stderr, nextOffset: stderr.length, lossy: false }) } },
    done: exit,
    terminate: () => undefined,
    waitForExit: async () => true,
  }
}

await check('★ 命令通道断掉：command 回可读错误、不抛（往死流写会崩宿主）', async () => {
  const { JdiSession } = await import(`${lib}debug/jdi-tool.js`)
  const handle = fakeBridgeHandle()
  const bridge = new JdiSession(handle)
  handle.stdin.destroy(new Error('EPIPE'))
  await new Promise((resolve) => setTimeout(resolve, 10))
  const result = await bridge.command('FRAMES')
  assert.equal(result.ok, false)
  assert.match(result.error, /command channel/u, `通道关闭必须说清楚：${String(result.error)}`)
  bridge.dispose()
})

await check('★ 桥退出原因带 stderr 尾巴（桥为什么死只能靠它）', async () => {
  const { JdiSession } = await import(`${lib}debug/jdi-tool.js`)
  const handle = fakeBridgeHandle({ stderr: 'FATAL command channel closed by the host (stdin ended)\n' })
  const bridge = new JdiSession(handle)
  assert.match(bridge.stderrTail(), /command channel closed/u)
  bridge.dispose()
})

await check('★ 桥退出时 dispose 抛错也要落到 exited（否则界面永远停在 paused）', async () => {
  /** 捕获后端推上来的事件回调。 */
  let listener
  const backend = {
    onEvent: (fn) => {
      listener = fn
      return () => undefined
    },
    dispose: () => {
      throw new Error('terminate failed')
    },
  }
  const debug = await attachSession(backend)
  listener({ kind: 'exit', reason: 'debug bridge exited (code 1): FATAL stdin' })
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(debug.snapshot().phase, 'exited', '收尸抛错不能把会话卡在 paused')
  assert.match(debug.snapshot().message ?? '', /debug bridge exited/u)
})

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
