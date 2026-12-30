/**
 * 票 09 收口（客户端侧）：**attach 会话的停止 / 重跑**。
 *
 * 背景（用户报的真机问题）：
 *
 * - 停止 attach 到 run 上的热更新实例时，客户端还在调 `devStop` —— 它只认
 *   legacy devStart 的工作区级单例会话，对 attach 会话只会回「No dev session is
 *   running」，进程照跑、watcher 照挂，用户看到的「停止」毫无效果；
 * - 重跑同样走 `devStop` + 请求侧 `'dev'` 再启动，attach 会话既停不干净，也不会
 *   对**新实例**把热更新挂回去；
 * - 调试实例带 `record.dev`，被 `rerunModeOf` 判成 `'dev'`，重跑会把调试身份
 *   悄悄降级。
 *
 * 这组用例钉住修正后的契约（纯客户端，不渲染组件）：
 *   1. 停：有 dev → 先 `devDetach` 再 `runs.stop`；没有 dev → 只 `runs.stop`；
 *   2. 重跑：先停 → 以 `run` / `debug` 启动 → 旧实例有 dev 就对**新实例** `devAttach`；
 *   3. 两个 UI 入口（运行页 / 服务窗及共用窗口工具条）都走同一套实现。
 *
 * 跑法：`pnpm -C packages/base/dsh-ide-runs test`（client 产物在 `.scratch/client`）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const rerun = await import('../../.scratch/client/client/services-rerun.js')
const remote = await import('../../.scratch/client/client/remote.js')

/** 客户端源码路径（静态审计入口接线用）。 */
function sourceOf(relative) {
  return readFileSync(fileURLToPath(new URL(`../../src/client/${relative}`, import.meta.url)), 'utf8')
}

/** 一条最小的运行记录。 */
function run(overrides = {}) {
  return {
    id: 'run_1',
    label: 'demo',
    kind: 'maven',
    mode: 'run',
    module: '',
    argv: ['java'],
    cwd: '',
    status: 'running',
    ports: [],
    startedAt: 1,
    logBytes: 0,
    logLossy: false,
    ...overrides,
  }
}

/** 一条最小的运行配置。 */
function config(overrides = {}) {
  return {
    id: 'cfg_1',
    name: 'demo',
    kind: 'java-application',
    origin: 'dialog',
    cwd: '',
    run: { via: 'java', argv: ['java'], display: 'java' },
    programArgs: [],
    vmArgs: [],
    env: {},
    maxInstances: 1,
    createdAt: '',
    updatedAt: '',
    ...overrides,
  }
}

/**
 * 装一个记录调用的假 Remote 面。
 * @param overrides - 覆盖某个端点的返回。
 * @returns 调用记录。
 */
function installFace(overrides = {}) {
  const calls = { stop: [], devStop: [], devDetach: [], devAttach: [], launch: [] }
  remote.installRunsClient({
    runs: {
      // 真实客户端面一定有 `launchList`：启动尝试的路由会在配置未加载时拉一次
      // （`ensureLaunchConfigs`）。测试替身补齐这个端点，别让缺方法变成同步异常。
      async launchList() {
        return { ok: true, value: { configs: [] } }
      },
      async stop(sessionId, id) {
        calls.stop.push({ sessionId, id })
        return overrides.stop ?? { ok: true, value: { ok: true } }
      },
      async devStop(sessionId) {
        calls.devStop.push({ sessionId })
        return { ok: true, value: { ok: true } }
      },
      async devDetach(sessionId, runId) {
        calls.devDetach.push({ sessionId, runId })
        return overrides.devDetach ?? { ok: true, value: { ok: true } }
      },
      async devAttach(sessionId, runId) {
        calls.devAttach.push({ sessionId, runId })
        return overrides.devAttach ?? { ok: true, value: { ok: true } }
      },
      async launchRun(sessionId, id, mode, origin) {
        calls.launch.push({ sessionId, id, mode, origin })
        return overrides.launch ?? { ok: true, value: { ok: true, run: { id: 'run_new' } } }
      },
    },
  })
  return calls
}

/** 调用顺序（跨端点），用于断言「先 detach 再 stop」这类顺序契约。 */
function callOrder(calls) {
  return [
    ...calls.devDetach.map((call) => `devDetach:${call.runId}`),
    ...calls.stop.map((call) => `stop:${call.id}`),
    ...calls.launch.map((call) => `launch:${call.mode}`),
    ...calls.devAttach.map((call) => `devAttach:${call.runId}`),
  ]
}

test.beforeEach(() => {
  remote.installRunsClient(undefined)
})

// ───────────────────── 1. attach 实例停止 ─────────────────────

test('★★ attach 实例停止：先 devDetach 收监听，再 runs.stop 杀进程（不再走 devStop）', async () => {
  const calls = installFace()
  const outcome = await rerun.stopRunWithDev('s1', run({ dev: { phase: 'watching' } }))
  assert.deepEqual(outcome, { ok: true })
  assert.deepEqual(calls.devDetach, [{ sessionId: 's1', runId: 'run_1' }], '有 record.dev 必须先 devDetach（只摘能力）')
  assert.deepEqual(calls.stop, [{ sessionId: 's1', id: 'run_1' }], '摘完能力还要真的把进程停掉')
  assert.deepEqual(calls.devStop, [], 'devStop 只认 legacy 会话，attach 会话停不掉 —— 不能再调')
  assert.deepEqual(callOrder(calls), ['devDetach:run_1', 'stop:run_1'], '顺序必须是先 detach 再 stop')
})

test('★★ 普通实例停止：直接 runs.stop，不调 devDetach / devStop', async () => {
  const calls = installFace()
  const outcome = await rerun.stopRunWithDev('s1', run())
  assert.deepEqual(outcome, { ok: true })
  assert.deepEqual(calls.stop, [{ sessionId: 's1', id: 'run_1' }])
  assert.deepEqual(calls.devDetach, [])
  assert.deepEqual(calls.devStop, [])
})

test('★ detach 失败不阻断停止（用户点的是「停止」，进程必须停下来）', async () => {
  const calls = installFace({ devDetach: { ok: true, value: { ok: false, reason: 'not attached' } } })
  const outcome = await rerun.stopRunWithDev('s1', run({ dev: { phase: 'watching' } }))
  assert.deepEqual(outcome, { ok: true }, 'detach 失败只是留痕，进程照样要停')
  assert.deepEqual(calls.stop, [{ sessionId: 's1', id: 'run_1' }])
})

test('★ 停止被宿主拒绝：返回可读原因（不静默吞掉）', async () => {
  installFace({ stop: { ok: true, value: { ok: false, reason: 'process already gone' } } })
  const outcome = await rerun.stopRunWithDev('s1', run({ dev: { phase: 'watching' } }))
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /process already gone/u)
})

test('★ 没连上宿主：给「客户端还没连上宿主」的可读原因（不抛）', async () => {
  const outcome = await rerun.stopRunWithDev('s1', run())
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /还没连上宿主/u)
})

// ───────────────────── 2. attach 实例重跑 ─────────────────────

test('★★ attach 实例重跑：detach → stop → 以 run 启动 → 对新实例 devAttach', async () => {
  const calls = installFace()
  const outcome = await rerun.rerunService('s1', {
    run: run({ configId: 'cfg_1', dev: { phase: 'watching' } }),
    config: config(),
    mavenActionAvailable: false,
  })
  assert.deepEqual(outcome, { ok: true })
  assert.deepEqual(callOrder(calls), ['devDetach:run_1', 'stop:run_1', 'launch:run', 'devAttach:run_new'])
  assert.equal(calls.launch[0].origin.source, 'services')
})

test('★ attach 实例重跑：新启动拿不到 runId 时明确失败（不能假装热更新恢复了）', async () => {
  installFace({ launch: { ok: true, value: { ok: true } } })
  const outcome = await rerun.rerunService('s1', {
    run: run({ configId: 'cfg_1', dev: { phase: 'watching' } }),
    config: config(),
    mavenActionAvailable: false,
  })
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /热更新没能重新挂上/u)
})

// ───────────────────── 3. 调试实例重跑保持 debug ─────────────────────

test('★★ 调试实例重跑：请求侧保持 debug，且不再额外 attach（调试启动自带 dev 会话）', async () => {
  const calls = installFace()
  const outcome = await rerun.rerunService('s1', {
    run: run({ configId: 'cfg_1', mode: 'debug', dev: { phase: 'watching' } }),
    config: config(),
    mavenActionAvailable: false,
  })
  assert.deepEqual(outcome, { ok: true })
  assert.equal(calls.launch[0].mode, 'debug', '调试身份优先，不能因为 record.dev 存在就退化成 run / dev')
  assert.deepEqual(calls.devAttach, [], '调试启动经过 dev loop 自带 dev 会话，再 attach 会被拒绝')
  assert.deepEqual(callOrder(calls), ['devDetach:run_1', 'stop:run_1', 'launch:debug'])
})

// ───────────────────── 4. 两个 UI 入口都改到 ─────────────────────

test('★★ 停止/重跑的入口接线：运行页、共用窗口工具条（运行/调试/构建窗）、服务窗走同一套', () => {
  const slotControls = sourceOf('debug-view/use-slot-controls.ts')
  assert.match(slotControls, /stopRunWithDev/u, '窗口工具条的停止必须走共享的 devDetach + stop 实现')
  assert.doesNotMatch(slotControls, /runs\.devStop/u, '窗口工具条不能再调只认 legacy 会话的 devStop')
  assert.match(slotControls, /rerunService/u, '重跑仍走共享的 rerunService')

  // 运行 / 调试 / 构建窗（window-panes）与服务窗（services-pane）共用这个 hook：
  // 两个入口（「运行页/窗口」与「服务窗」）都因此覆盖。
  assert.match(sourceOf('window-panes.tsx'), /useSlotControls/u, '运行/调试/构建窗必须用共享工具条 hook')
  assert.match(sourceOf('services-pane.tsx'), /useSlotControls/u, '服务窗必须用共享工具条 hook')

  // 运行页自己的实例行 ■ 停止是另一个入口，同样必须走共享实现。
  assert.match(sourceOf('run-configs-pane.tsx'), /stopRunWithDev/u, '运行页的实例行停止也要先摘热更新')
  assert.doesNotMatch(
    sourceOf('run-configs-pane.tsx'),
    /face\.runs\.stop\(sessionId, runId\)/u,
    '运行页不能再自己拼一条只停进程的路径',
  )
})
