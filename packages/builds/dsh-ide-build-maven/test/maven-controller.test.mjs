/**
 * 票 15 返工：**Maven 执行控制器**的单测（host 端点可注入 facade）。
 *
 * 覆盖审阅要求：`startRun` 的 RunRecord 注册（kind:'maven' + argv + runId 记录）、
 * `executions` 返回、`cancel` 调 core `stop(runId)`（不私有 kill）、失败不伪造记录；
 * 以及 Effective POM 的 argv 与失败原因（纯函数）。
 */
import assert from 'node:assert/strict'
import {
  createMavenController,
  downloadArtifactArgv,
  effectivePomArgv,
  effectivePomFailureReason,
  mavenOriginLabel,
} from '../lib/build/maven/controller.js'

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param name - 断言名。
 * @param fn - 断言体。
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

/** 造一个记录调用的 fake core Runs 面。 */
function fakeRuns(options = {}) {
  const calls = { start: [], stop: [], env: [] }
  return {
    calls,
    async workspaceEnvironment(_scope, overrides) {
      calls.env.push(overrides)
      return { JAVA_HOME: '/jdk' }
    },
    async start(_scope, request) {
      calls.start.push(request)
      if (options.startResult !== undefined) return options.startResult
      const index = calls.start.length - 1
      const ids = options.ids ?? ['run_1']
      return { ok: true, run: { id: ids[index] ?? `run_${String(index + 1)}` } }
    },
    async stop(_scope, runId) {
      calls.stop.push(runId)
      return options.stopResult ?? { ok: true }
    },
  }
}

const SCOPE = { workspaceRoot: '/w' }
const START = {
  root: '/w',
  moduleDir: 'order-service',
  goals: ['package'],
  profiles: [],
  label: 'Maven: order-service [package]',
  argv: ['./mvnw', '-pl', 'order-service', 'package'],
}

await check('★ startRun：按 kind=maven 注册 RunRecord，argv 原样、runId 入记录', async () => {
  const runs = fakeRuns()
  const controller = createMavenController(runs, { now: () => 42 })
  const result = await controller.startRun(SCOPE, START)
  assert.equal(result.ok, true)
  assert.equal(runs.calls.start.length, 1)
  const request = runs.calls.start[0]
  assert.equal(request.kind, 'maven', 'Maven 执行必须注册成 maven run（进运行实例列表）')
  assert.equal(request.module, 'order-service')
  assert.deepEqual(request.argv, ['./mvnw', '-pl', 'order-service', 'package'])
  assert.equal(request.label, 'Maven: order-service [package]')

  const records = controller.executions('/w')
  assert.equal(records.length, 1)
  assert.deepEqual(records[0], {
    runId: 'run_1',
    label: START.label,
    goals: ['package'],
    moduleDir: 'order-service',
    profiles: [],
    startedAt: 42,
    status: 'running',
  })
  assert.deepEqual(controller.executions('/other'), [], '执行记录按工作区隔离')
})

await check('★★ 票 05 来源：startRun 显式带 origin={source:maven,label:"<module> <goals>"}（宿主不再猜）', async () => {
  const runs = fakeRuns()
  const controller = createMavenController(runs)
  await controller.startRun(SCOPE, { ...START, goals: ['clean', 'package'], profiles: ['dev'] })
  const request = runs.calls.start[0]
  assert.deepEqual(request.origin, { source: 'maven', label: 'order-service clean package' })
  // 根模块用 `root`（和工具窗标签一致）。
  await controller.startRun(SCOPE, { ...START, moduleDir: '', goals: ['install'] })
  assert.deepEqual(runs.calls.start[1].origin, { source: 'maven', label: 'root install' })
  // label 只是人话补充；精确重跑信息在记录里（含 profiles，新→旧）。
  const [newest, oldest] = controller.executions('/w')
  assert.equal(newest.moduleDir, '', '第二次执行是根模块')
  assert.deepEqual(newest.profiles, [])
  assert.equal(oldest.moduleDir, 'order-service')
  assert.deepEqual(oldest.profiles, ['dev'])
})

await check('★ mavenOriginLabel：纯函数（根模块 root、多 goal 空格分隔）', () => {
  assert.equal(mavenOriginLabel({ moduleDir: 'order-service', goals: ['package'] }), 'order-service package')
  assert.equal(mavenOriginLabel({ moduleDir: '', goals: ['clean', 'install'] }), 'root clean install')
})

await check('★ startRun 失败：不伪造 runId、不记录', async () => {
  const runs = fakeRuns({ startResult: { ok: false, reason: 'queue full' } })
  const controller = createMavenController(runs)
  const result = await controller.startRun(SCOPE, START)
  assert.equal(result.ok, false)
  assert.match(result.reason, /queue full/u)
  assert.deepEqual(controller.executions('/w'), [])
})

await check('★ cancel：只对 running 可用，走 core stop 并标记 canceled（不删记录）', async () => {
  const runs = fakeRuns()
  const controller = createMavenController(runs)
  await controller.startRun(SCOPE, START)
  assert.equal(controller.executions('/w')[0].status, 'running')
  const result = await controller.cancel(SCOPE, 'run_1')
  assert.equal(result.ok, true)
  assert.deepEqual(runs.calls.stop, ['run_1'], 'Cancel 必须调 core stop')
  assert.equal(runs.calls.start.length, 1, 'Cancel 不能自己起进程')
  assert.equal(controller.executions('/w')[0].status, 'canceled', '取消后标记 canceled（记录保留）')
  const again = await controller.cancel(SCOPE, 'run_1')
  assert.equal(again.ok, false, '已取消的不能再取消')
  assert.match(again.reason, /not running/u)
})

await check('★ Effective POM argv：-pl 指向模块、输出到指定文件；根模块不加 -pl', () => {
  assert.deepEqual(
    effectivePomArgv({ moduleDir: 'order-service', maven: './mvnw', outputFile: '/tmp/effective.xml' }),
    ['./mvnw', '-q', '-pl', 'order-service', 'help:effective-pom', '-Doutput=/tmp/effective.xml'],
  )
  assert.deepEqual(
    effectivePomArgv({ moduleDir: '', maven: 'mvn', outputFile: '/tmp/effective.xml' }),
    ['mvn', '-q', 'help:effective-pom', '-Doutput=/tmp/effective.xml'],
  )
})

await check('★ Effective POM 失败：可读原因带退出码与 stderr 尾部', () => {
  const reason = effectivePomFailureReason(1, '[ERROR] The goal you specified requires a project to execute but there is no POM in this directory')
  assert.match(reason, /mvn help:effective-pom failed \(exit 1\)/u)
  assert.match(reason, /no POM in this directory/u)
  assert.match(effectivePomFailureReason(null, ''), /exit \?/u)
})

await check('★ refresh：有 core list 时把结束的 run 标 finished/failed；canceled 不被覆盖', async () => {
  const runs = fakeRuns({ ids: ['run_1', 'run_2', 'run_3'] })
  runs.list = async () => [
    { id: 'run_1', status: 'stopped' },
    { id: 'run_2', status: 'failed' },
    { id: 'run_3', status: 'running' },
  ]
  const controller = createMavenController(runs)
  for (const runId of ['run_1', 'run_2', 'run_3']) {
    await controller.startRun(SCOPE, { ...START, label: `run ${runId}` })
  }
  const refreshed = await controller.refresh(SCOPE)
  assert.deepEqual(
    refreshed.map((item) => [item.runId, item.status]),
    [
      ['run_3', 'running'],
      ['run_2', 'failed'],
      ['run_1', 'finished'],
    ],
    '新→旧顺序；状态来自 core list',
  )
})

await check('★ 下载源码/文档 argv：dependency:get 带 classifier 且非传递', () => {
  assert.deepEqual(
    downloadArtifactArgv({ maven: './mvnw', groupId: 'com.a', artifactId: 'lib', version: '1.2', kind: 'sources' }),
    ['./mvnw', '-q', 'dependency:get', '-Dartifact=com.a:lib:1.2:jar:sources', '-Dtransitive=false'],
  )
  assert.deepEqual(
    downloadArtifactArgv({ maven: 'mvn', groupId: 'com.a', artifactId: 'lib', version: '1.2', kind: 'javadoc' }),
    ['mvn', '-q', 'dependency:get', '-Dartifact=com.a:lib:1.2:jar:javadoc', '-Dtransitive=false'],
  )
})

await check('★ DSH 0.4：仅含 roots 的作用域下 startRun / cancel / executions 按根工作', async () => {
  const runs = fakeRuns()
  const controller = createMavenController(runs)
  const scope = {
    sessionId: 'sess-roots',
    roots: [{ host: { kind: 'local' }, rootDir: '/w-roots' }],
  }
  const started = await controller.startRun(scope, { ...START, root: '/w-roots' })
  assert.equal(started.ok, true)
  assert.equal(controller.executions('/w-roots').length, 1)
  assert.deepEqual(controller.executions('/w'), [])
  const cancelled = await controller.cancel(scope, 'run_1')
  assert.equal(cancelled.ok, true)
  assert.equal(controller.executions('/w-roots')[0].status, 'canceled')
})

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
