// 工具层工作区 scope 的兼容回归（DSH 0.3 / 0.2.2）。
//
// 0.3 起会话的有效工作目录可以被 Host 移动，必须优先走
// `ctx.workingDirectory.ensure(agent, signal)`；服务缺席或旧版没有 ensure 时
// 才回退 `exec.agent.session.header.cwd`。测试直接用有结构的假服务钉行为，
// 不需要真 cordis / 真文件系统。
import assert from 'node:assert/strict'
import test from 'node:test'

const { agentScope } = await import('../lib/tool-scope.js')

const SESSION_ID = 'sess-tool-scope-1'
const HEADER_ROOT = '/project/original'

/** 期望的 scope：新版 roots 绑定 + 旧版 workspaceRoot 字段（跨版本兼容）。 */
function expectedScope(rootDir) {
  return { sessionId: SESSION_ID, roots: [{ host: { kind: 'local' }, rootDir }], workspaceRoot: rootDir }
}

/**
 * 造一个最小工具执行上下文。
 *
 * @param options - 覆盖 agent/signal/header。
 * @returns `{ agent, signal, session }`。
 */
function fakeExec(options = {}) {
  const header = options.header ?? { id: SESSION_ID, cwd: HEADER_ROOT }
  const session = { header }
  const agent = options.agent === undefined ? { session } : options.agent
  return { agent, signal: options.signal ?? new AbortController().signal }
}

/**
 * 造一个只实现 `get` 的最小宿主上下文。
 *
 * @param services - 可被 `get(name)` 取到的服务表。
 * @returns 记录被读取服务名的 fake ctx。
 */
function fakeContext(services = {}) {
  const gets = []
  return {
    gets,
    get(name) {
      gets.push(name)
      return services[name]
    },
  }
}

test('0.3：优先用 workingDirectory.ensure(agent, exec.signal) 的有效目录', async () => {
  const seen = []
  const workingDirectory = {
    async ensure(agent, signal) {
      seen.push([agent, signal])
      return '/project/moved-by-host'
    },
  }
  const exec = fakeExec()
  const ctx = fakeContext({ workingDirectory })
  const scope = await agentScope(exec, ctx)
  assert.deepEqual(scope, expectedScope('/project/moved-by-host'))
  assert.equal(seen.length, 1)
  assert.equal(seen[0][0], exec.agent)
  assert.equal(seen[0][1], exec.signal, '省略显式 signal 时必须转发执行上下文的 signal')
  assert.deepEqual(ctx.gets, ['workingDirectory'])
})

test('0.3：显式 signal 优先于 exec.signal 传给 ensure', async () => {
  const explicit = new AbortController().signal
  const seen = []
  const workingDirectory = {
    async ensure(_agent, signal) {
      seen.push(signal)
      return '/project/explicit'
    },
  }
  const scope = await agentScope(fakeExec(), fakeContext({ workingDirectory }), explicit)
  assert.deepEqual(scope, expectedScope('/project/explicit'))
  assert.equal(seen[0], explicit)
})

test('0.3：header.cwd 缺失时仍可由 workingDirectory.ensure 给出目录', async () => {
  const exec = fakeExec({ header: { id: SESSION_ID } })
  const workingDirectory = {
    async ensure() {
      return '/project/from-service'
    },
  }
  const scope = await agentScope(exec, fakeContext({ workingDirectory }))
  assert.deepEqual(scope, expectedScope('/project/from-service'))
})

test('旧 API：workingDirectory 服务缺席时回退 header.cwd', async () => {
  const scope = await agentScope(fakeExec(), fakeContext())
  assert.deepEqual(scope, expectedScope(HEADER_ROOT))
})

test('旧 API：workingDirectory 没有 ensure 方法时回退 header.cwd', async () => {
  const workingDirectory = { get: () => '/project/moved' }
  const scope = await agentScope(fakeExec(), fakeContext({ workingDirectory }))
  assert.deepEqual(scope, expectedScope(HEADER_ROOT))
})

test('旧调用：不传 ctx 时回退 header.cwd（异步路径保持兼容）', async () => {
  const scope = await agentScope(fakeExec())
  assert.deepEqual(scope, expectedScope(HEADER_ROOT))
})

test('ensure 拒绝直接上抛，不静默回退到可能过期的 header.cwd', async () => {
  const workingDirectory = {
    async ensure() {
      throw new Error('WORKING_DIRECTORY_UNAVAILABLE')
    },
  }
  await assert.rejects(
    agentScope(fakeExec(), fakeContext({ workingDirectory })),
    /WORKING_DIRECTORY_UNAVAILABLE/,
  )
})

test('没有 Agent/session 时给出模型看得懂的错误，且不调用服务', async () => {
  let called = false
  const workingDirectory = {
    async ensure() {
      called = true
      return '/project/unused'
    },
  }
  const ctx = fakeContext({ workingDirectory })
  await assert.rejects(
    agentScope({ agent: undefined, signal: new AbortController().signal }, ctx),
    /This tool must be called by an agent inside a session/,
  )
  await assert.rejects(
    agentScope({ agent: { session: undefined }, signal: new AbortController().signal }, ctx),
    /This tool must be called by an agent inside a session/,
  )
  assert.equal(called, false)
})

test('无服务且 header.cwd 也缺失时给出同一条 model-facing 错误', async () => {
  await assert.rejects(
    agentScope(fakeExec({ header: { id: SESSION_ID } }), fakeContext()),
    /This tool must be called by an agent inside a session/,
  )
})
