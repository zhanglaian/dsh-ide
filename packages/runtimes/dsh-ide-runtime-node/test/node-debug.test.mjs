/**
 * 票 13：**Node 调试接线** —— debug argv / 失败分型 / 适配器注册 / 运行时事实。
 *
 * 判据（票面 Acceptance 的自动化部分）：
 * 1. 运行类型 `node` 声明 `debuggable`，`mode: 'debug'` 时 argv 是
 *    `[node, --inspect-brk=127.0.0.1:<port>, file, ...programArgs]`；普通运行不变；
 * 2. 缺端口给可读失败（不猜端口），缺运行时走 `toolchain` 分型（不是「配置无效」）；
 * 3. 调试适配器注册后（`.js` 经语言插件路由到 `javascript`）`debuggable` 为真，
 *    能力位固定、只声明 `createBackend`；
 * 4. `createBackend` 用 `context.root` + `context.endpoint` 调注入的 `connect`，
 *    交回**完整 `DebugBackend`**（不是只带 dispose 的句柄）；
 * 5. `inspect` 只用工具链事实（运行贡献记下的 runtime 路径），不联网。
 *
 * 不启动真 node：连接注入假后端，端口是假端口。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createNodeDebugRuntime } from '../lib/debug/node-adapter.js'
import { createNodeRunDomain, materializeNodeAnchor } from '../lib/run.js'

/** 九项能力位（票 13 固定矩阵）。 */
const CAPABILITIES = {
  attach: true,
  launch: false,
  conditionalBreakpoints: true,
  hitCondition: true,
  logPoints: true,
  evaluate: true,
  setVariable: false,
  exceptionBreakpoints: false,
  hotSwap: false,
}

/** 锚点 → 可调 `resolveArgv` 的 `node` 配置。 */
function nodeConfig(overrides = {}) {
  const materialized = materializeNodeAnchor({
    root: '/w',
    file: 'src/index.js',
    want: 'node',
    text: '',
    platform: 'linux',
    now: 0,
  })
  assert.equal(materialized.ok, true)
  return { ...materialized.config, ...overrides }
}

/**
 * 假调试后端（完整 `DebugBackend` 端口；只记录被调用的方法）。
 * @returns 满足端口形状的普通对象。
 */
function fakeBackend() {
  const listeners = new Set()
  return {
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async setBreakpoint() {
      return { ok: true, location: 'bp-1' }
    },
    async clearBreakpoint() {},
    async clearAllBreakpoints() {},
    async resume() {
      return { ok: true }
    },
    async pause() {
      return { ok: true }
    },
    async step() {
      return { ok: true }
    },
    async threads() {
      return { ok: true, threads: [{ id: '1', name: 'MainThread', current: true }] }
    },
    async frames() {
      return { ok: true, frames: [] }
    },
    async variables() {
      return { ok: true, variables: [] }
    },
    async evaluate() {
      return { ok: true, evaluation: { type: 'string', value: 'ok' } }
    },
    async selectThread() {},
    dispose() {},
  }
}

/** 调试上下文（核心只给标准事实）。 */
function debugContext(overrides = {}) {
  return {
    root: '/w',
    platform: 'linux',
    mode: 'attach',
    endpoint: { transport: 'tcp', host: '127.0.0.1', port: 9230 },
    ...overrides,
  }
}

test('Node 运行类型：debuggable；debug 启动把 --inspect-brk 插在 runtime 之后', async () => {
  const runType = createNodeRunDomain().runTypes[0]
  assert.equal(runType.debuggable, true, '票 13 要求 node 模板声明可调试')

  const resolved = await runType.resolveArgv({
    root: '/w',
    config: nodeConfig({ programArgs: ['--port', '3000'] }),
    toolchain: { runtime: '/opt/node/bin/node' },
    platform: 'linux',
    mode: 'debug',
    debugPort: 9230,
  })
  assert.equal(resolved.ok, true)
  assert.deepEqual(resolved.argv, [
    '/opt/node/bin/node',
    '--inspect-brk=127.0.0.1:9230',
    'src/index.js',
    '--port',
    '3000',
  ])
  assert.equal(resolved.display, '/opt/node/bin/node --inspect-brk=127.0.0.1:9230 src/index.js --port 3000')
})

test('Node 普通运行：argv 不带 inspector 参数（行为不变）', async () => {
  const runType = createNodeRunDomain().runTypes[0]
  const resolved = await runType.resolveArgv({
    root: '/w',
    config: nodeConfig({ programArgs: ['--port', '3000'] }),
    toolchain: { runtime: '/opt/node/bin/node' },
    platform: 'linux',
    mode: 'run',
  })
  assert.equal(resolved.ok, true)
  assert.deepEqual(resolved.argv, ['/opt/node/bin/node', 'src/index.js', '--port', '3000'])
})

test('Node debug 启动失败分型：缺端口可读失败不猜端口；缺运行时走 toolchain', async () => {
  const runType = createNodeRunDomain().runTypes[0]
  const noPort = await runType.resolveArgv({
    root: '/w',
    config: nodeConfig(),
    toolchain: { runtime: '/opt/node/bin/node' },
    platform: 'linux',
    mode: 'debug',
  })
  assert.equal(noPort.ok, false)
  assert.match(noPort.reason, /needs a valid inspector port from the host/u)
  assert.equal(noPort.kind, undefined, '缺端口是宿主接线问题（configuration），不是工具链问题')

  const noRuntime = await runType.resolveArgv({
    root: '/w',
    config: nodeConfig(),
    toolchain: {},
    platform: 'linux',
    mode: 'debug',
    debugPort: 9230,
  })
  assert.equal(noRuntime.ok, false)
  assert.equal(noRuntime.kind, 'toolchain', '缺 Node 运行时要报工具链阶段，不能说成「配置无效」')
  assert.match(noRuntime.reason, /toolchain did not resolve one/u)

  const invalidPort = await runType.resolveArgv({
    root: '/w',
    config: nodeConfig(),
    toolchain: { runtime: '/opt/node/bin/node' },
    platform: 'linux',
    mode: 'debug',
    debugPort: 70_000,
  })
  assert.equal(invalidPort.ok, false)
})

test('Node 调试适配器：用 TCP 端点调 connect，交回完整 DebugBackend（不是只带 dispose 的句柄）', async () => {
  const calls = []
  const backend = fakeBackend()
  const runtime = createNodeDebugRuntime({
    connect: async (options) => {
      calls.push(options)
      return backend
    },
  })
  const created = await runtime.createBackend(debugContext())
  assert.equal(created, backend, 'createBackend 原样交回后端')
  assert.deepEqual(calls, [{ root: '/w', port: 9230, host: '127.0.0.1' }])
  for (const method of [
    'onEvent',
    'setBreakpoint',
    'clearBreakpoint',
    'clearAllBreakpoints',
    'resume',
    'pause',
    'step',
    'threads',
    'frames',
    'variables',
    'evaluate',
    'selectThread',
    'dispose',
  ]) {
    assert.equal(typeof created[method], 'function', `端口方法 ${method} 不能在后端里缺掉`)
  }

  await assert.rejects(
    () => runtime.createBackend(debugContext({ endpoint: undefined })),
    /TCP inspector endpoint/u,
  )
  await assert.rejects(
    () => runtime.createBackend(debugContext({ endpoint: { transport: 'stdio' } })),
    /TCP inspector endpoint/u,
  )
})

test('Node 调试器 inspect：复用工具链 runtime 事实，不联网', () => {
  const runtime = createNodeDebugRuntime({ runtimeExists: (path) => path === '/opt/node/bin/node' })
  assert.deepEqual(runtime.inspect(debugContext()), { available: true }, '还没有工具链事实：没有额外组件要装')

  runtime.rememberRuntime('/w/', '/opt/node/bin/node')
  assert.deepEqual(runtime.inspect(debugContext()), { available: true }, '尾部分隔符不影响同一个工作区')

  runtime.rememberRuntime('/w', 'node')
  assert.deepEqual(runtime.inspect(debugContext()), { available: true }, '裸命令名交给 PATH，不猜本机路径')

  runtime.rememberRuntime('/w', '/missing/node')
  const missing = runtime.inspect(debugContext())
  assert.equal(missing.available, false)
  assert.match(missing.reason, /"\/missing\/node" resolved for this workspace no longer exists/u)
  assert.equal(missing.command, undefined, 'v1 没有可执行的安装计划')
})

test('Node 运行贡献把工具链 runtime 记给适配器（run 与 debug 两条路）', async () => {
  const remembered = []
  const base = createNodeDebugRuntime()
  const debug = {
    createBackend: base.createBackend,
    inspect: base.inspect,
    rememberRuntime: (root, runtime) => remembered.push({ root, runtime }),
  }
  const runType = createNodeRunDomain({ debug }).runTypes[0]
  const debugResolution = await runType.resolveArgv({
    root: '/w',
    config: nodeConfig(),
    toolchain: { runtime: '/opt/node/bin/node' },
    platform: 'linux',
    mode: 'debug',
    debugPort: 9230,
  })
  assert.equal(debugResolution.ok, true)
  const runResolution = await runType.resolveArgv({
    root: '/w',
    config: nodeConfig(),
    toolchain: { runtime: '/opt/node/bin/node' },
    platform: 'linux',
    mode: 'run',
  })
  assert.equal(runResolution.ok, true)
  assert.deepEqual(remembered, [
    { root: '/w', runtime: '/opt/node/bin/node' },
    { root: '/w', runtime: '/opt/node/bin/node' },
  ])
})
