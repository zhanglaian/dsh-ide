/**
 * `/ide test` 命令单测：发现 / 运行 / 结果 / 取消、异步句柄、有界输出、
 * 跨会话隔离、存储上限与淘汰、服务缺失/异常、缺少会话 id。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  IDE_TEST_SERVICE_MISSING_MESSAGE,
  IDE_TEST_SESSION_MISSING_MESSAGE,
  IdeTestRunStore,
  runIdeCommand,
} from '../lib/index.js'
import {
  AGENT,
  ROOT,
  SIGNAL,
  deferred,
  fakeRunsService,
  flush,
  makeReader,
  runCommand,
} from './fixtures.mjs'

const SESSION_TWO = { session: { header: { id: 'session-2', cwd: ROOT } } }
const NO_SESSION_ID = { session: { header: { cwd: ROOT } } }

/**
 * 从 `/ide test run` 输出里取 runId。
 * @param text - 命令输出。
 * @returns runId。
 */
function runIdOf(text) {
  const match = /Started test run (test-[0-9a-f-]+)/u.exec(text)
  assert.ok(match, `no runId in output: ${text}`)
  return match[1]
}

test('/ide test list discovers tests with the session workspace scope', async () => {
  const { service, calls } = fakeRunsService()
  const result = await runCommand('test list', { services: { runs: service } })
  assert.equal(result.kind, 'success')
  const [name, scope, request] = calls[0]
  assert.equal(name, 'testDiscover')
  assert.equal(scope.sessionId, 'session-1')
  assert.equal(scope.workspaceRoot, ROOT)
  assert.deepEqual(scope.roots, [{ host: { kind: 'local' }, rootDir: ROOT }])
  assert.deepEqual(request, {})
  assert.match(result.text, /Test discovery: 1 provider\(s\)\./)
  assert.match(result.text, /Provider python#test \(Python Tests\): 1 top-level item\(s\)/)
  assert.match(result.text, /^  - file: tests\/a\.py \(file:\/\/\/workspace\/project\/tests\/a\.py\)$/m)
  assert.match(result.text, /^    - test: test_add \[id: tests\/a\.py#test_add\]$/m)
  assert.match(result.text, /Next: \/ide test run <providerId> \[items\.\.\.\]/)
})

test('/ide test list normalizes path/language filters and supports flags', async () => {
  const { service, calls } = fakeRunsService()
  const first = await runCommand('test list ./src/../src java', { services: { runs: service } })
  assert.equal(first.kind, 'success')
  assert.deepEqual(calls[0][2], { uri: 'src', languageId: 'java' })
  assert.match(first.text, /Test discovery \(path "src", language "java"\): 1 provider\(s\)\./)

  const flags = await runCommand('test list --language java', { services: { runs: service } })
  assert.equal(flags.kind, 'success')
  assert.deepEqual(calls[1][2], { languageId: 'java' })
  assert.match(flags.text, /Test discovery \(language "java"\)/)

  const rootPath = await runCommand('test list . java', { services: { runs: service } })
  assert.equal(rootPath.kind, 'success')
  assert.deepEqual(calls[2][2], { languageId: 'java' })
  assert.doesNotMatch(rootPath.text, /path "/)

  for (const rawPath of ['/workspace/project/src', '../outside', 'C:\\workspace\\project\\src']) {
    const { service: svc, calls: c } = fakeRunsService()
    const bad = await runCommand(`test list ${rawPath}`, { services: { runs: svc } })
    assert.equal(bad.kind, 'error', rawPath)
    assert.match(bad.text, /workspace-relative|outside the workspace root/, rawPath)
    assert.deepEqual(c, [], rawPath)
  }
})

test('/ide test list bounds providers/tree/issues and handles empty discovery', async () => {
  let { service } = fakeRunsService({
    async testDiscover() {
      return { providers: [], issues: [] }
    },
  })
  let result = await runCommand('test list', { services: { runs: service } })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /No test providers were discovered for this workspace\./)
  assert.match(result.text, /Next: \/ide test run <providerId>/)

  const providers = Array.from({ length: 25 }, (_, index) => {
    const children =
      index === 0
        ? Array.from({ length: 120 }, (_, child) => ({
            id: `c${child + 1}`,
            label: `child ${child + 1}`,
          }))
        : []
    return {
      providerId: `p#${index + 1}`,
      items: [
        { id: `root-${index + 1}`, label: `root ${index + 1}`, kind: 'test', children },
      ],
    }
  })
  const issues = Array.from({ length: 25 }, (_, index) => ({
    providerId: `p#${index + 1}`,
    code: `i${index + 1}`,
    message: `issue ${index + 1}`,
  }))
  ;({ service } = fakeRunsService({
    async testDiscover() {
      return { providers, issues }
    },
  }))
  result = await runCommand('test list', { services: { runs: service } })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /Test discovery: 25 provider\(s\)\./)
  assert.match(result.text, /Provider p#1: 1 top-level item\(s\)/)
  assert.match(result.text, /Provider p#20: 1 top-level item\(s\)/)
  assert.doesNotMatch(result.text, /Provider p#21:/)
  assert.match(result.text, /child 99/)
  assert.doesNotMatch(result.text, /child 100/)
  assert.match(result.text, /Issues \(25, first 20 shown\):/)
  assert.match(result.text, /- p#20 i20: issue 20/)
  assert.doesNotMatch(result.text, /- p#21 i21:/)
  assert.match(
    result.text,
    /Output was truncated; narrow with a path or languageId to see more\./,
  )
})

test('/ide test list maps service throws to readable errors', async () => {
  const { service } = fakeRunsService({
    async testDiscover() {
      throw new Error('gateway down')
    },
  })
  const result = await runCommand('test list', { services: { runs: service } })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Could not discover tests: gateway down/)
})

test('/ide test run returns a runId immediately and result polls bounded outcome', async () => {
  const pending = deferred()
  const { service, calls } = fakeRunsService({
    testRun(scope, request) {
      calls.push(['testRun', scope, request])
      return pending.promise
    },
  })
  const store = new IdeTestRunStore()
  const started = await runCommand('test run python#test tests/a.py#test_add, tests/a.py#test_sub', {
    services: { runs: service },
    testRuns: store,
  })
  assert.equal(started.kind, 'success')
  assert.match(
    started.text,
    /Started test run test-[0-9a-f-]+ \(provider python#test, target: 2 item\(s\), status running\)\./,
  )
  const runId = runIdOf(started.text)
  const [, scope, request] = calls[0]
  assert.equal(scope.sessionId, 'session-1')
  assert.equal(scope.workspaceRoot, ROOT)
  assert.equal(request.providerId, 'python#test')
  assert.deepEqual(request.items, ['tests/a.py#test_add', 'tests/a.py#test_sub'])
  assert.equal(request.requestId, runId)

  const running = await runCommand(`test result ${runId}`, {
    services: { runs: service },
    testRuns: store,
  })
  assert.equal(running.kind, 'success')
  assert.match(running.text, /Test run test-.* \(provider python#test\) is still running\. Check again with \/ide test result/)
  assert.match(running.text, /cancel with \/ide test cancel/)
  assert.equal(calls.length, 1)

  const results = [
    { id: 't-passed', status: 'passed', durationMs: 5 },
    ...Array.from({ length: 6 }, (_, index) => ({
      id: `t-fail-${index + 1}`,
      status: 'failed',
      durationMs: 10,
      message: `msg ${index + 1}`,
      failure: { code: 'assert', message: `failure ${index + 1}` },
      outputTail: `out ${index + 1}`,
    })),
    { id: 't-skip', status: 'skipped' },
    { id: 't-cancel', status: 'cancelled' },
  ]
  pending.resolve({
    providerId: 'python#test',
    requestId: runId,
    result: {
      status: 'failed',
      durationMs: 123.4,
      results,
      outputTail: `line1\nline2\n${'z'.repeat(2500)}TAIL`,
      failure: { code: 'tests-failed', message: '6 tests failed' },
    },
  })
  await flush()
  const done = await runCommand(`test result ${runId}`, {
    services: { runs: service },
    testRuns: store,
  })
  assert.equal(done.kind, 'success')
  assert.match(done.text, /Test run test-.* \(provider python#test\): failed\./)
  assert.match(
    done.text,
    /Counts: passed 1, failed 6, skipped 1, cancelled 1, total 9\. Duration: 123 ms\./,
  )
  assert.match(done.text, /Run failure \(tests-failed\): 6 tests failed/)
  assert.match(
    done.text,
    /\(Output was truncated; counts cover all test results, only summarized details are shown\.\)/,
  )
  assert.match(done.text, /Failures \(first 5; more omitted\):/)
  assert.match(done.text, /- t-fail-1: failure 1/)
  assert.match(done.text, /- t-fail-5: failure 5/)
  assert.doesNotMatch(done.text, /- t-fail-6:/)
  assert.match(done.text, /  output tail:\n  out 1/m)
  assert.match(done.text, /Output tail \(truncated\):/)
  assert.match(done.text, /TAIL/)
  assert.doesNotMatch(done.text, /line1/)
  assert.ok(done.text.length <= 6200)
  assert.equal(calls.length, 1)
})

test('/ide test run targets the whole provider and result reports passed/cancelled/async failures', async () => {
  const store = new IdeTestRunStore()
  const { service, calls } = fakeRunsService()
  const started = await runCommand('test run python#test', {
    services: { runs: service },
    testRuns: store,
  })
  assert.equal(started.kind, 'success')
  assert.match(started.text, /target: all tests for the provider/)
  assert.deepEqual(calls[0][2].items, [])
  const runId = runIdOf(started.text)
  await flush()
  const done = await runCommand(`test result ${runId}`, {
    services: { runs: service },
    testRuns: store,
  })
  assert.equal(done.kind, 'success')
  assert.match(done.text, /: done\./)
  assert.match(done.text, /Counts: passed 1, failed 0, skipped 0, cancelled 0, total 1\. Duration: 12 ms\./)

  const pendingAbort = deferred()
  const { service: abortService } = fakeRunsService({
    testRun() {
      return pendingAbort.promise
    },
  })
  const startedAbort = await runCommand('test run python#test', {
    services: { runs: abortService },
    testRuns: store,
  })
  const abortRunId = runIdOf(startedAbort.text)
  const abortError = new Error('aborted')
  abortError.name = 'AbortError'
  pendingAbort.reject(abortError)
  await flush()
  const cancelled = await runCommand(`test result ${abortRunId}`, {
    services: { runs: abortService },
    testRuns: store,
  })
  assert.equal(cancelled.kind, 'success')
  assert.match(cancelled.text, /: cancelled\./)
  assert.match(cancelled.text, /Run failure \(cancelled\): aborted/)

  const pendingReject = deferred()
  const { service: rejectService } = fakeRunsService({
    testRun() {
      return pendingReject.promise
    },
  })
  const startedReject = await runCommand('test run python#test', {
    services: { runs: rejectService },
    testRuns: store,
  })
  const rejectRunId = runIdOf(startedReject.text)
  pendingReject.reject(new Error('runner crashed'))
  await flush()
  const failed = await runCommand(`test result ${rejectRunId}`, {
    services: { runs: rejectService },
    testRuns: store,
  })
  assert.equal(failed.kind, 'success')
  assert.match(failed.text, /: failed\./)
  assert.match(failed.text, /Run failure \(run-failed\): runner crashed/)

  const { service: throwing } = fakeRunsService({
    testRun() {
      throw new Error('cannot start')
    },
  })
  const startFailed = await runCommand('test run python#test', {
    services: { runs: throwing },
    testRuns: store,
  })
  assert.equal(startFailed.kind, 'error')
  assert.match(
    startFailed.text,
    /Could not start test run \[start-failed\]: Could not start the test run: cannot start/,
  )
})

test('/ide test cancel cancels only in-flight runs and reports states', async () => {
  const pending = deferred()
  const { service, calls } = fakeRunsService({
    testRun(scope, request) {
      calls.push(['testRun', scope, request])
      return pending.promise
    },
  })
  const store = new IdeTestRunStore()
  const started = await runCommand('test run python#test a', {
    services: { runs: service },
    testRuns: store,
  })
  const runId = runIdOf(started.text)
  const cancelled = await runCommand(`test cancel ${runId}`, {
    services: { runs: service },
    testRuns: store,
  })
  assert.equal(cancelled.kind, 'success')
  assert.match(cancelled.text, /Cancellation requested for test run test-.*\. Check \/ide test result test-/)
  const cancelCall = calls.find((call) => call[0] === 'testCancel')
  assert.ok(cancelCall)
  assert.equal(cancelCall[1].sessionId, 'session-1')
  assert.equal(cancelCall[2], runId)

  pending.resolve({
    providerId: 'python#test',
    result: { status: 'cancelled', cancelled: true, results: [] },
    requestId: runId,
  })
  await flush()
  const after = await runCommand(`test result ${runId}`, {
    services: { runs: service },
    testRuns: store,
  })
  assert.equal(after.kind, 'success')
  assert.match(after.text, /: cancelled\./)

  const beforeCalls = calls.length
  const again = await runCommand(`test cancel ${runId}`, {
    services: { runs: service },
    testRuns: store,
  })
  assert.equal(again.kind, 'success')
  assert.match(again.text, /Test run test-.* is not running \(status: cancelled\); nothing was cancelled\./)
  assert.equal(calls.length, beforeCalls)

  const never = deferred()
  const { service: falseCancel } = fakeRunsService({
    testRun() {
      return never.promise
    },
    async testCancel() {
      return { cancelled: false }
    },
  })
  const store2 = new IdeTestRunStore()
  const started2 = await runCommand('test run python#test', {
    services: { runs: falseCancel },
    testRuns: store2,
  })
  const runId2 = runIdOf(started2.text)
  const noActive = await runCommand(`test cancel ${runId2}`, {
    services: { runs: falseCancel },
    testRuns: store2,
  })
  assert.equal(noActive.kind, 'success')
  assert.match(noActive.text, /No active test run test-.* was cancelled — it may have just finished\./)

  const pendingThrow = deferred()
  const { service: throwing } = fakeRunsService({
    testRun() {
      return pendingThrow.promise
    },
    async testCancel() {
      throw new Error('cancel failed')
    },
  })
  const store3 = new IdeTestRunStore()
  const started3 = await runCommand('test run python#test', {
    services: { runs: throwing },
    testRuns: store3,
  })
  const runId3 = runIdOf(started3.text)
  const failedCancel = await runCommand(`test cancel ${runId3}`, {
    services: { runs: throwing },
    testRuns: store3,
  })
  assert.equal(failedCancel.kind, 'error')
  assert.match(
    failedCancel.text,
    /Could not cancel test run test-.* \[cancel-failed\]: Could not cancel the test run: cancel failed/,
  )
  assert.match(failedCancel.text, /Check \/ide test result test-/)
})

test('/ide test result/cancel reject unknown and cross-session handles with readable errors', async () => {
  const pending = deferred()
  const { service, calls } = fakeRunsService({
    testRun(scope, request) {
      calls.push(['testRun', scope, request])
      return pending.promise
    },
  })
  const store = new IdeTestRunStore()
  const started = await runCommand('test run python#test', {
    services: { runs: service },
    testRuns: store,
  })
  const runId = runIdOf(started.text)

  const unknown = await runCommand('test result test-does-not-exist', {
    services: { runs: service },
    testRuns: store,
  })
  assert.equal(unknown.kind, 'error')
  assert.match(
    unknown.text,
    /Could not read test run test-does-not-exist \[unknown-run\]: No test run "test-does-not-exist" exists in this session\./,
  )

  const crossResult = await runCommand(`test result ${runId}`, {
    agent: SESSION_TWO,
    services: { runs: service },
    testRuns: store,
  })
  assert.equal(crossResult.kind, 'error')
  assert.match(crossResult.text, /\[unknown-run\]: No test run "test-/)
  assert.match(crossResult.text, /only visible in the session that started them/)

  const crossCancel = await runCommand(`test cancel ${runId}`, {
    agent: SESSION_TWO,
    services: { runs: service },
    testRuns: store,
  })
  assert.equal(crossCancel.kind, 'error')
  assert.match(crossCancel.text, /\[unknown-run\]/)
  assert.equal(calls.filter((call) => call[0] === 'testCancel').length, 0)

  const stillMine = await runCommand(`test result ${runId}`, {
    services: { runs: service },
    testRuns: store,
  })
  assert.equal(stillMine.kind, 'success')
  assert.match(stillMine.text, /still running/)

  // test list still works from another session.
  const otherList = await runCommand('test list', {
    agent: SESSION_TWO,
    services: { runs: service },
  })
  assert.equal(otherList.kind, 'success')
  const [, otherScope] = calls.find((call) => call[0] === 'testDiscover')
  assert.equal(otherScope.sessionId, 'session-2')
})

test('/ide test run/result/cancel require a session id, while test list tolerates a missing one', async () => {
  const { service, calls } = fakeRunsService()
  const store = new IdeTestRunStore()
  for (const rawInput of ['test run python#test', 'test result test-1', 'test cancel test-1']) {
    const result = await runCommand(rawInput, {
      agent: NO_SESSION_ID,
      services: { runs: service },
      testRuns: store,
    })
    assert.equal(result.kind, 'error', rawInput)
    assert.equal(result.text, IDE_TEST_SESSION_MISSING_MESSAGE, rawInput)
  }
  const list = await runCommand('test list', {
    agent: NO_SESSION_ID,
    services: { runs: service },
  })
  assert.equal(list.kind, 'success')
  const discoverCall = calls.find((call) => call[0] === 'testDiscover')
  assert.ok(discoverCall)
  assert.equal(discoverCall[1].sessionId, '')
})

test('IdeTestRunStore bounds records per session, evicts finished records, and isolates sessions', async () => {
  const pending1 = deferred()
  const pending2 = deferred()
  const pending3 = deferred()
  const outcomes = [pending1.promise, pending2.promise, pending3.promise]
  let index = 0
  const calls = []
  const service = {
    async testDiscover() {
      return { providers: [], issues: [] }
    },
    testRun(scope, request) {
      calls.push(['testRun', scope, request])
      return outcomes[index++]
    },
    async testCancel(scope, requestId) {
      calls.push(['testCancel', scope, requestId])
      return { cancelled: true }
    },
  }
  const store = new IdeTestRunStore({ maxRecordsPerSession: 2 })
  const scope = {
    sessionId: 's1',
    workspaceRoot: ROOT,
    roots: [{ host: { kind: 'local' }, rootDir: ROOT }],
  }
  const first = store.start(service, scope, 'p1', ['a'])
  const second = store.start(service, scope, 'p1', ['b'])
  assert.equal(first.ok, true)
  assert.equal(first.itemCount, 1)
  assert.equal(second.ok, true)
  const third = store.start(service, scope, 'p1', ['c'])
  assert.equal(third.ok, false)
  assert.equal(third.failure.code, 'too-many-runs')
  assert.match(third.failure.message, /bounded number of recent runs/)

  pending1.resolve({
    providerId: 'p1',
    result: { status: 'passed', results: [{ id: 'a', status: 'passed' }] },
  })
  await flush()
  const third2 = store.start(service, scope, 'p1', ['c'])
  assert.equal(third2.ok, true)
  assert.equal(store.result('s1', first.runId).ok, false)
  assert.equal(store.result('s1', second.runId).status, 'running')
  assert.equal(store.result('s1', third2.runId).status, 'running')

  const crossResult = store.result('s2', second.runId)
  assert.equal(crossResult.ok, false)
  assert.equal(crossResult.failure.code, 'unknown-run')
  const crossCancel = await store.cancel(service, 's2', second.runId)
  assert.equal(crossCancel.ok, false)
  assert.equal(crossCancel.failure.code, 'unknown-run')
  assert.equal(calls.filter((call) => call[0] === 'testCancel').length, 0)
  assert.equal(store.has('s1', second.runId), true)
  assert.equal(store.has('s2', second.runId), false)

  assert.equal(store.result('s1', '   ').failure.code, 'invalid-run-id')
  assert.equal((await store.cancel(service, 's1', '')).failure.code, 'invalid-run-id')

  pending2.resolve({ providerId: 'p1', result: { status: 'passed', results: [] } })
  await flush()
  store.dispose(service)
  assert.equal(store.result('s1', third2.runId).ok, false)
  const cancelCalls = calls.filter((call) => call[0] === 'testCancel')
  assert.equal(cancelCalls.length, 1)
  assert.equal(cancelCalls[0][2], third2.runId)
})

test('direct runIdeCommand calls share the default bounded store across handle polls', async () => {
  const { service } = fakeRunsService()
  const started = await runIdeCommand({
    rawInput: 'test run python#test',
    agent: AGENT,
    signal: SIGNAL,
    ctx: makeReader({ runs: service }),
  })
  assert.equal(started.kind, 'success')
  const runId = runIdOf(started.text)
  await flush()
  const result = await runIdeCommand({
    rawInput: `test result ${runId}`,
    agent: AGENT,
    signal: SIGNAL,
    ctx: makeReader({ runs: service }),
  })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /: done\./)
})

test('/ide test commands return readable errors when runs is missing or incomplete', async () => {
  for (const rawInput of [
    'test list',
    'test run python#test',
    'test result test-1',
    'test cancel test-1',
  ]) {
    const reader = makeReader({})
    const result = await runIdeCommand({
      rawInput,
      agent: AGENT,
      signal: SIGNAL,
      ctx: reader,
      testRuns: new IdeTestRunStore(),
    })
    assert.equal(result.kind, 'error', rawInput)
    assert.equal(result.text, IDE_TEST_SERVICE_MISSING_MESSAGE, rawInput)
    assert.deepEqual(reader.lookups, ['runs'], rawInput)
  }
  const incomplete = await runCommand('test list', {
    services: { runs: { testDiscover() {} } },
  })
  assert.equal(incomplete.kind, 'error')
  assert.equal(incomplete.text, IDE_TEST_SERVICE_MISSING_MESSAGE)
})

test('/ide test returns a readable error when the request is already aborted', async () => {
  const controller = new AbortController()
  controller.abort()
  const reader = makeReader({})
  const result = await runIdeCommand({
    rawInput: 'test list',
    agent: AGENT,
    signal: controller.signal,
    ctx: reader,
  })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /cancelled/)
  assert.deepEqual(reader.lookups, [])
})
