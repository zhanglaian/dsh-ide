/**
 * Java 热更新（attach/detach）与按 run 的状态/重载工具测试。
 *
 * 用真实 `@deepseek-ai/dsh-tools` 的 `defineTool` 注册（schema 由真实编译器校验），
 * 服务侧用记录调用的假实现。真实 JVM attach/热替换/不重启进程由环境门控的真机
 * 验收覆盖（见 docs/agent-tools.md 与 `.scratch/ide-agent/run-language-acceptance.md`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { registerDevTools } = await import('../lib/tools/dev.js')

/** 捕获真实 defineTool 注册的工具。 */
function captureTools() {
  const tools = new Map()
  const ctx = {
    get() {
      return undefined
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
  }
  return {
    tools,
    ctx,
    tool(name) {
      const tool = tools.get(name)
      assert.ok(tool, `missing tool ${name}`)
      return tool
    },
  }
}

/** 带会话的最小 tool exec 上下文（agentScope 从 header 取 session/cwd）。 */
function fakeExec(sessionId = 'sess-1', cwd = '/workspace/a') {
  return {
    callId: 'call-1',
    name: 'test',
    arguments: {},
    agent: { session: { header: { id: sessionId, cwd } } },
    signal: new AbortController().signal,
    deferContext() {},
    concludeTurn() {},
  }
}

/** describe() 会读到的 DevState 子集。 */
function devState(overrides = {}) {
  return {
    phase: 'watching',
    runId: 'run-1',
    bootModule: 'app',
    mainClass: 'com.example.App',
    strategy: 'jdi',
    warnings: [],
    lastCompile: { ok: true, ms: 42 },
    lastReload: { kind: 'hot-reloaded', count: 2 },
    ...overrides,
  }
}

/** 记录调用的假 RunsService（只实现 dev 工具会用到的方法）。 */
function makeService(handlers = {}) {
  const calls = {
    start: [],
    stop: [],
    status: [],
    reload: [],
    attach: [],
    detach: [],
  }
  const service = {
    async devStart(scope, request) {
      calls.start.push({ scope, request })
      return handlers.start === undefined ? { ok: true, run: { id: 'run-1' } } : await handlers.start(scope, request)
    },
    async devStop(scope) {
      calls.stop.push(scope)
      return handlers.stop === undefined ? { ok: true } : await handlers.stop(scope)
    },
    async devStatus(scope, runId) {
      calls.status.push({ scope, runId })
      return handlers.status === undefined ? devState() : await handlers.status(scope, runId)
    },
    async devReload(scope, runId) {
      calls.reload.push({ scope, runId })
      return handlers.reload === undefined ? { ok: true, state: devState() } : await handlers.reload(scope, runId)
    },
    async devAttach(scope, runId) {
      calls.attach.push({ scope, runId })
      return handlers.attach === undefined ? { ok: true, state: devState() } : await handlers.attach(scope, runId)
    },
    async devDetach(scope, runId) {
      calls.detach.push({ scope, runId })
      return handlers.detach === undefined ? { ok: true } : await handlers.detach(scope, runId)
    },
  }
  return { service, calls }
}

function setup(handlers) {
  const captured = captureTools()
  const fake = makeService(handlers)
  registerDevTools(captured.ctx, fake.service)
  return {
    ...captured,
    ...fake,
    attach: captured.tool('dev_attach'),
    detach: captured.tool('dev_detach'),
    status: captured.tool('dev_status'),
    reload: captured.tool('dev_reload'),
    start: captured.tool('dev_start'),
    stop: captured.tool('dev_stop'),
  }
}

// ───────────────────────────── dev_attach / dev_detach ─────────────────────────────

test('dev_attach 要求非空 runId，调用 devAttach 并声明进程未重启；失败/异常可读', async () => {
  const ok = setup()
  const value = await ok.attach.execute({ runId: '  run-1  ' }, fakeExec())
  assert.equal(value.ok, true)
  assert.equal(ok.calls.attach.length, 1)
  assert.equal(ok.calls.attach[0].runId, 'run-1')
  assert.equal(ok.calls.attach[0].scope.sessionId, 'sess-1')
  assert.equal(value.state.phase, 'watching')
  const rendered = ok.attach.output.render({ runId: 'run-1' }, value)[0].text
  assert.match(rendered, /Hot reload attached to run run-1/u)
  assert.match(rendered, /process was not restarted/u)
  assert.match(rendered, /lastReload=hot-reloaded\(2 classes\)/u)

  const refused = setup({
    async attach() {
      return { ok: false, reason: 'Run run-1 is not running (stopped), so hot reload cannot be attached.', code: 'not-running' }
    },
  })
  const denial = await refused.attach.execute({ runId: 'run-1' }, fakeExec())
  assert.equal(denial.ok, false)
  assert.equal(denial.code, 'not-running')
  assert.match(denial.reason, /not running/u)
  assert.match(refused.attach.output.render({ runId: 'run-1' }, denial)[0].text, /Could not attach hot reload to run run-1/u)

  const thrown = setup({
    async attach() {
      throw new Error('bridge down')
    },
  })
  const failed = await thrown.attach.execute({ runId: 'run-1' }, fakeExec())
  assert.equal(failed.ok, false)
  assert.equal(failed.reason, 'bridge down')

  const missing = await ok.attach.execute({ runId: '   ' }, fakeExec())
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /non-empty run id/u)
  assert.equal(ok.calls.attach.length, 1, 'missing runId must not call the service')
  await assert.rejects(() => ok.attach.execute({}, fakeExec()), /missing required property "runId"/u)
})

test('dev_detach 只摘热更新（不调 devStop），失败可读', async () => {
  const ok = setup()
  const value = await ok.detach.execute({ runId: 'run-1' }, fakeExec())
  assert.equal(value.ok, true)
  assert.equal(ok.calls.detach.length, 1)
  assert.equal(ok.calls.detach[0].runId, 'run-1')
  assert.equal(ok.calls.stop.length, 0, 'detach must not stop the process')
  const rendered = ok.detach.output.render({ runId: 'run-1' }, value)[0].text
  assert.match(rendered, /Hot reload detached from run run-1/u)
  assert.match(rendered, /process is still running/u)

  const refused = setup({
    async detach() {
      return { ok: false, reason: 'Hot reload is not attached to this run.' }
    },
  })
  const denial = await refused.detach.execute({ runId: 'run-1' }, fakeExec())
  assert.equal(denial.ok, false)
  assert.match(denial.reason, /not attached/u)

  const missing = await ok.detach.execute({ runId: '  ' }, fakeExec())
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /non-empty run id/u)
  assert.equal(ok.calls.detach.length, 1)
  await assert.rejects(() => ok.detach.execute({}, fakeExec()), /missing required property "runId"/u)
})

// ───────────────────────────── dev_status / dev_reload 的按 run 参数 ─────────────────────────────

test('dev_status：不传 runId 看工作区会话；传 runId 精确看该 run 的 attach 状态', async () => {
  const t = setup()
  const ws = await t.status.execute({}, fakeExec())
  assert.equal(ws.running, true)
  assert.equal(t.calls.status[0].runId, undefined)
  assert.match(t.status.output.render({}, ws)[0].text, /phase=watching/u)

  const one = await t.status.execute({ runId: ' run-1 ' }, fakeExec())
  assert.equal(t.calls.status[1].runId, 'run-1')
  assert.match(t.status.output.render({ runId: 'run-1' }, one)[0].text, /lastReload=hot-reloaded/u)

  const empty = setup({ async status() { return null } })
  const none = await empty.status.execute({ runId: 'run-2' }, fakeExec())
  assert.equal(none.running, false)
  assert.equal(none.state, undefined)
  assert.match(empty.status.output.render({ runId: 'run-2' }, none)[0].text, /not attached to run "run-2"/u)
  const workspace = await empty.status.execute({}, fakeExec())
  assert.match(empty.status.output.render({}, workspace)[0].text, /No dev session is running for this workspace/u)
})

test('dev_reload：可指定 runId；方法体热替换结果可见，失败带 runId 可读', async () => {
  const t = setup({
    async reload(_scope, runId) {
      return {
        ok: true,
        state: devState({ runId, lastReload: { kind: 'hot-reloaded', count: 3 } }),
      }
    },
  })
  const targeted = await t.reload.execute({ runId: 'run-1' }, fakeExec())
  assert.equal(targeted.ok, true)
  assert.equal(t.calls.reload[0].runId, 'run-1')
  assert.match(t.reload.output.render({ runId: 'run-1' }, targeted)[0].text, /hot-reloaded\(3 classes\)/u)

  const workspace = await t.reload.execute({}, fakeExec())
  assert.equal(workspace.ok, true)
  assert.equal(t.calls.reload[1].runId, undefined)

  const refused = setup({
    async reload() {
      return { ok: false, reason: 'Hot reload refused: structural changes cannot be applied in place.' }
    },
  })
  const denial = await refused.reload.execute({ runId: 'run-7' }, fakeExec())
  assert.equal(denial.ok, false)
  assert.match(
    refused.reload.output.render({ runId: 'run-7' }, denial)[0].text,
    /Reload failed for run run-7: Hot reload refused/u,
  )
  const empty = await refused.reload.execute({}, fakeExec())
  assert.match(refused.reload.output.render({}, empty)[0].text, /^Reload failed: /u)
})

test('dev_start / dev_stop 仍走 devStart/devStop（原有行为不变）', async () => {
  const t = setup()
  const started = await t.start.execute({ module: 'app', entryPoint: 'com.example.App' }, fakeExec())
  assert.equal(started.ok, true)
  assert.equal(t.calls.start.length, 1)
  assert.equal(t.calls.start[0].request.module, 'app')
  assert.equal(t.calls.start[0].request.entryPoint, 'com.example.App')
  const stopped = await t.stop.execute({}, fakeExec())
  assert.equal(stopped.ok, true)
  assert.equal(t.calls.stop.length, 1)
  assert.match(t.stop.output.render({}, stopped)[0].text, /Dev mode stopped/u)
})
