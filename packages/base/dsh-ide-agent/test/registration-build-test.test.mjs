/**
 * 真实 DSH `CommandRuntime` 下的 `/ide build` 与 `/ide test` 回归：
 * - 命令目录与描述/hint 来自同一常量；
 * - 构建/测试命令可执行、输出只走 UI 文本；生命周期只写 command/run / command/done，
 *   不调用 Agent 模型入口、不注册工具；
 * - 异步测试句柄跨命令轮询/取消，插件卸载时取消进行中的测试运行；
 * - 服务缺失时返回可读错误。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as ideAgent from '../lib/index.js'
import { deferred, flush } from './fixtures.mjs'

/**
 * 挂真实命令/技能服务 + 可选假服务。
 * @param options - 假服务。
 * @returns Cordis 上下文。
 */
async function mountHost({ build, runs, workingDirectory, tools } = {}) {
  const ctx = new Context()
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(SkillRegistry)
  if (build !== undefined) ctx.provide('devtoolsBuildAgent', build)
  if (runs !== undefined) ctx.provide('runs', runs)
  if (workingDirectory !== undefined) ctx.provide('workingDirectory', workingDirectory)
  if (tools !== undefined) ctx.provide('tools', tools)
  return ctx
}

/**
 * 构造记录事件与模型调用的 Agent。
 * @param id - 会话 id。
 * @returns Agent 与记录数组。
 */
function makeAgent(id) {
  const events = []
  const modelCalls = []
  const agent = {
    session: {
      header: { id, cwd: '/workspace/fallback' },
      append(type, data) {
        events.push({ type, data })
        return { type, data }
      },
    },
    steer(...args) {
      modelCalls.push(['steer', args])
    },
    submit(...args) {
      modelCalls.push(['submit', args])
    },
    send(...args) {
      modelCalls.push(['send', args])
    },
  }
  return { agent, events, modelCalls }
}

/**
 * 执行一条命令。
 * @param ctx - 宿主上下文。
 * @param agent - 会话 Agent。
 * @param rawInput - 命令文本。
 * @returns 命令执行结果。
 */
function execute(ctx, agent, rawInput) {
  return ctx.commands.execute(agent, rawInput, [], new AbortController().signal)
}

test('real CommandRuntime executes /ide build and /ide test without model messages or tool registration', async () => {
  const buildCalls = []
  const runsCalls = []
  const pendingRuns = []
  const build = {
    async modules(input) {
      buildCalls.push(['modules', input])
      return { ok: true, providerId: 'maven', units: [], warnings: [], truncated: false, total: 0 }
    },
    async classpath(input) {
      buildCalls.push(['classpath', input])
      return {
        ok: true,
        providerId: 'maven',
        unit: { id: 'app', name: 'app', dir: 'app' },
        entries: ['a'],
        warnings: [],
        truncated: false,
        total: 1,
      }
    },
    async compile(input) {
      buildCalls.push(['compile', input])
      return {
        ok: true,
        buildId: 'build-real',
        providerId: 'maven',
        unit: { id: 'app', name: 'app', dir: 'app' },
        status: 'running',
      }
    },
    compileStatus(input) {
      buildCalls.push(['compileStatus', input])
      return {
        ok: true,
        buildId: input.buildId,
        providerId: 'maven',
        unit: { id: 'app', name: 'app', dir: 'app' },
        status: 'running',
      }
    },
    compileCancel(input) {
      buildCalls.push(['compileCancel', input])
      return { ok: true, cancelled: true }
    },
  }
  const runs = {
    async testDiscover(scope, request) {
      runsCalls.push(['testDiscover', scope, request])
      return {
        providers: [{ providerId: 'python#test', items: [{ id: 'a', label: 'a' }] }],
        issues: [],
      }
    },
    testRun(scope, request) {
      runsCalls.push(['testRun', scope, request])
      const pending = deferred()
      pendingRuns.push({ pending, request })
      return pending.promise
    },
    async testCancel(scope, requestId) {
      runsCalls.push(['testCancel', scope, requestId])
      return { cancelled: true }
    },
  }
  const toolRegistrations = []
  const ctx = await mountHost({
    build,
    runs,
    workingDirectory: { ensure: async () => '/workspace/ensured' },
    tools: {
      register(tool) {
        toolRegistrations.push(tool)
        return () => {}
      },
    },
  })
  const fiber = ctx.plugin(ideAgent)
  await fiber
  const { agent, events, modelCalls } = makeAgent('session-real')

  const descriptor = ctx.commands.list(agent).find((item) => item.name === 'ide')
  assert.ok(descriptor, '/ide is not discoverable')
  assert.equal(descriptor.description, ideAgent.IDE_COMMAND_DESCRIPTION)
  assert.equal(descriptor.input?.hint, ideAgent.IDE_COMMAND_HINT)
  assert.equal(
    (await ctx.skills.list()).some((skill) => skill.name === ideAgent.IDE_SKILL_NAME),
    true,
  )

  const buildRes = await execute(ctx, agent, '/ide build modules src/App.java')
  assert.equal(buildRes?.result.kind, 'success')
  assert.match(buildRes.result.text, /Build provider: maven; units: 0 of 0\./)
  assert.deepEqual(buildCalls[0], [
    'modules',
    { root: '/workspace/ensured', sessionId: 'session-real', path: 'src/App.java' },
  ])

  const classpathRes = await execute(ctx, agent, '/ide build classpath --unit app')
  assert.equal(classpathRes?.result.kind, 'success')
  assert.match(classpathRes.result.text, /Classpath for unit app/)

  const compileRes = await execute(ctx, agent, '/ide build compile --unit app')
  assert.equal(compileRes?.result.kind, 'success')
  assert.match(compileRes.result.text, /buildId=build-real/)
  const statusRes = await execute(ctx, agent, '/ide build status build-real')
  assert.equal(statusRes?.result.kind, 'success')
  assert.match(statusRes.result.text, /status=running/)
  const cancelRes = await execute(ctx, agent, '/ide build cancel build-real')
  assert.equal(cancelRes?.result.kind, 'success')
  assert.match(cancelRes.result.text, /Cancellation requested for build build-real/)

  const listRes = await execute(ctx, agent, '/ide test list')
  assert.equal(listRes?.result.kind, 'success')
  assert.match(listRes.result.text, /Provider python#test: 1 top-level item\(s\)/)
  const discoverCall = runsCalls.find((call) => call[0] === 'testDiscover')
  assert.ok(discoverCall)
  assert.equal(discoverCall[1].sessionId, 'session-real')
  assert.equal(discoverCall[1].workspaceRoot, '/workspace/ensured')

  const runRes = await execute(ctx, agent, '/ide test run python#test a,b')
  assert.equal(runRes?.result.kind, 'success')
  const runId = /Started test run (test-[0-9a-f-]+)/u.exec(runRes.result.text)[1]
  const runCall = runsCalls.find((call) => call[0] === 'testRun')
  assert.ok(runCall)
  assert.equal(runCall[2].providerId, 'python#test')
  assert.deepEqual(runCall[2].items, ['a', 'b'])
  assert.equal(runCall[2].requestId, runId)
  assert.equal(pendingRuns[0].pending.promise instanceof Promise, true)

  const pollRes = await execute(ctx, agent, `/ide test result ${runId}`)
  assert.equal(pollRes?.result.kind, 'success')
  assert.match(pollRes.result.text, /still running/)
  pendingRuns[0].pending.resolve({
    providerId: 'python#test',
    result: { status: 'passed', results: [{ id: 'a', status: 'passed' }] },
    requestId: runId,
  })
  await flush()
  const doneRes = await execute(ctx, agent, `/ide test result ${runId}`)
  assert.equal(doneRes?.result.kind, 'success')
  assert.match(doneRes.result.text, /: done\./)

  const finishedCancel = await execute(ctx, agent, `/ide test cancel ${runId}`)
  assert.equal(finishedCancel?.result.kind, 'success')
  assert.match(
    finishedCancel.result.text,
    /is not running \(status: done\); nothing was cancelled\./,
  )

  const secondRun = await execute(ctx, agent, '/ide test run python#test')
  assert.equal(secondRun?.result.kind, 'success')
  const secondRunId = /Started test run (test-[0-9a-f-]+)/u.exec(secondRun.result.text)[1]
  const activeCancel = await execute(ctx, agent, `/ide test cancel ${secondRunId}`)
  assert.equal(activeCancel?.result.kind, 'success')
  assert.match(
    activeCancel.result.text,
    /Cancellation requested for test run test-.*\. Check \/ide test result test-/,
  )
  const cancelCall = runsCalls.find((call) => call[0] === 'testCancel')
  assert.ok(cancelCall)
  assert.equal(cancelCall[2], secondRunId)
  pendingRuns[1].pending.resolve({
    providerId: 'python#test',
    result: { status: 'cancelled', cancelled: true, results: [] },
    requestId: secondRunId,
  })
  await flush()
  const cancelledRes = await execute(ctx, agent, `/ide test result ${secondRunId}`)
  assert.equal(cancelledRes?.result.kind, 'success')
  assert.match(cancelledRes.result.text, /: cancelled\./)

  assert.equal(events.length % 2, 0)
  assert.ok(events.length > 0)
  for (let index = 0; index < events.length; index += 2) {
    assert.equal(events[index].type, 'command/run')
    assert.equal(events[index].data.name, 'ide')
    assert.equal(events[index + 1].type, 'command/done')
    assert.equal(events[index + 1].data.kind, 'success')
  }
  assert.deepEqual(modelCalls, [])
  assert.deepEqual(toolRegistrations, [])

  await fiber.dispose()
  assert.equal(ctx.commands.find(agent, 'ide'), undefined)
})

test('real CommandRuntime returns readable errors for /ide build and /ide test when services are missing', async () => {
  const ctx = await mountHost({
    workingDirectory: { ensure: async () => '/workspace/project' },
  })
  const fiber = ctx.plugin(ideAgent)
  await fiber
  const { agent, events, modelCalls } = makeAgent('session-missing-build-test')

  const buildRes = await execute(ctx, agent, '/ide build')
  assert.equal(buildRes?.result.kind, 'error')
  assert.equal(buildRes.result.text, ideAgent.IDE_BUILD_SERVICE_MISSING_MESSAGE)
  const testRes = await execute(ctx, agent, '/ide test list')
  assert.equal(testRes?.result.kind, 'error')
  assert.equal(testRes.result.text, ideAgent.IDE_TEST_SERVICE_MISSING_MESSAGE)
  assert.deepEqual(
    events.map((event) => event.type),
    ['command/run', 'command/done', 'command/run', 'command/done'],
  )
  assert.deepEqual(
    events.filter((event) => event.type === 'command/done').map((event) => event.data.kind),
    ['error', 'error'],
  )
  assert.deepEqual(modelCalls, [])
  await fiber.dispose()
})

test('disposing the plugin cancels in-flight /ide test runs', async () => {
  const pending = deferred()
  const calls = []
  const runs = {
    async testDiscover() {
      return { providers: [], issues: [] }
    },
    testRun(scope, request) {
      calls.push(['testRun', scope, request])
      return pending.promise
    },
    async testCancel(scope, requestId) {
      calls.push(['testCancel', scope, requestId])
      return { cancelled: true }
    },
  }
  const ctx = await mountHost({
    runs,
    workingDirectory: { ensure: async () => '/workspace/project' },
  })
  const fiber = ctx.plugin(ideAgent)
  await fiber
  const { agent } = makeAgent('session-dispose')
  const runRes = await execute(ctx, agent, '/ide test run python#test')
  assert.equal(runRes?.result.kind, 'success')
  const runId = /Started test run (test-[0-9a-f-]+)/u.exec(runRes.result.text)[1]

  await fiber.dispose()
  const cancelCall = calls.find((call) => call[0] === 'testCancel')
  assert.ok(cancelCall, 'dispose did not cancel the in-flight test run')
  assert.equal(cancelCall[2], runId)
  assert.equal(ctx.commands.find(agent, 'ide'), undefined)
  pending.resolve({
    providerId: 'python#test',
    result: { status: 'cancelled', cancelled: true, results: [] },
    requestId: runId,
  })
  await flush()
})
