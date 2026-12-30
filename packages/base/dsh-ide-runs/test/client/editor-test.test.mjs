/**
 * 编辑器测试 gutter 的客户端状态测试（`editor-test.ts`）。
 *
 * 覆盖：按文件发现 / 过滤与同线归并；运行中 / 通过 / 失败 / 取消状态；
 * 请求只带 providerId + itemIds + requestId；取消走 testCancel；订阅通知。
 * 不依赖 React / DOM。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const api = await import('../../.scratch/client/client/editor-test.js')
const remote = await import('../../.scratch/client/client/remote.js')

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function discovery(overrides = {}) {
  return {
    providers: [
      {
        providerId: 'typescript#test',
        label: 'TypeScript tests',
        items: [
          {
            providerId: 'typescript#test',
            id: 'src/a.test.ts',
            label: 'a.test.ts',
            kind: 'file',
            uri: 'src/a.test.ts',
            children: [
              {
                providerId: 'typescript#test',
                id: 'src/a.test.ts#suite:math',
                label: 'math',
                kind: 'suite',
                uri: 'src/a.test.ts',
                range: { start: { line: 2, character: 0 }, end: { line: 2, character: 10 } },
                children: [
                  {
                    providerId: 'typescript#test',
                    id: 'src/a.test.ts#test:math > adds',
                    label: 'adds',
                    kind: 'test',
                    uri: 'src/a.test.ts',
                    range: { start: { line: 4, character: 2 }, end: { line: 4, character: 20 } },
                  },
                  {
                    providerId: 'typescript#test',
                    id: 'src/a.test.ts#test:math > adds param[1]',
                    label: 'adds param[1]',
                    kind: 'test',
                    uri: 'src/a.test.ts',
                    range: { start: { line: 4, character: 2 }, end: { line: 4, character: 20 } },
                  },
                  {
                    providerId: 'typescript#test',
                    id: 'src/a.test.ts#test:math > missing range',
                    label: 'missing range',
                    kind: 'test',
                    uri: 'src/a.test.ts',
                  },
                ],
              },
            ],
          },
          {
            providerId: 'typescript#test',
            id: 'src/b.test.ts',
            label: 'b.test.ts',
            kind: 'test',
            uri: 'src/b.test.ts',
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          },
        ],
      },
      {
        providerId: 'python#test',
        label: 'Python tests',
        items: [
          {
            providerId: 'python#test',
            id: 'tests/test_a.py',
            label: 'test_a.py',
            kind: 'suite',
            uri: 'tests/test_a.py',
            children: [],
          },
        ],
      },
    ],
    issues: [],
    ...overrides,
  }
}

function installFake(overrides = {}) {
  const calls = { discover: [], run: [], cancel: [] }
  const face = {
    testDiscover:
      overrides.testDiscover ??
      (async (sessionId, request) => {
        calls.discover.push({ sessionId, request })
        return { ok: true, value: discovery() }
      }),
    testRun:
      overrides.testRun ??
      (async (sessionId, request) => {
        calls.run.push({ sessionId, request })
        return {
          ok: true,
          value: {
            providerId: request.providerId,
            result: {
              status: 'passed',
              results: request.items.map((id) => ({ id, status: 'passed', durationMs: 3 })),
              durationMs: 5,
              outputTail: 'ok',
            },
          },
        }
      }),
    testCancel:
      overrides.testCancel ??
      (async (sessionId, requestId) => {
        calls.cancel.push({ sessionId, requestId })
        return { ok: true, value: { cancelled: true } }
      }),
  }
  remote.installRunsClient({ runs: face })
  return { calls, face }
}

function fresh() {
  api.resetEditorTestsForTest()
  remote.installRunsClient(undefined)
}

test('按文件发现：只留当前文件的叶子测试；suite/file 节点跳过；同 provider 同线参数组合并', async () => {
  const { calls } = installFake()
  const seen = []
  const unsubscribe = api.editorTestApi.subscribe('s1', () => seen.push(api.editorTestApi.marks('s1', 'src/a.test.ts')))
  api.editorTestApi.refresh('s1', 'src/a.test.ts')
  api.editorTestApi.refresh('s1', 'src/a.test.ts')
  api.editorTestApi.refresh('s1', 'src/a.test.ts')
  await tick()
  await tick()
  assert.equal(calls.discover.length, 1)
  assert.deepEqual(calls.discover[0], { sessionId: 's1', request: { uri: 'src/a.test.ts' } })
  const marks = api.editorTestApi.marks('s1', 'src/a.test.ts')
  assert.equal(marks.length, 1, '同一行两个参数项应合并为一个按钮；其它文件和无 range 的项不出现')
  assert.equal(marks[0].line, 5, 'range.start.line 是 0-based → gutter 行号 +1')
  assert.equal(marks[0].providerId, 'typescript#test')
  assert.equal(marks[0].label, 'adds')
  assert.equal(marks[0].itemCount, 2)
  assert.equal(marks[0].itemIds.length, 2)
  assert.equal(marks[0].status, 'idle')
  assert.ok(seen.length > 0, '发现完成应通知订阅者')
  assert.equal(api.editorTestApi.marks('s1', 'src/b.test.ts').length, 0, '同一结果里的别的文件不混进来')
  assert.equal(api.editorTestApi.marks('s1', 'src/a.test.ts')[0].id, marks[0].id, '标记 id 稳定')
  unsubscribe()
  fresh()
})

test('同一行被多个 provider 声明时按平台 provider 顺序以后注册者为准（Vue 优先于 TS）', async () => {
  const shared = { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }
  const providers = [
    {
      providerId: 'typescript#test',
      items: [
        {
          providerId: 'typescript#test',
          id: 'src/a.spec.ts#test:shared',
          label: 'shared',
          kind: 'test',
          uri: 'src/a.spec.ts',
          range: shared,
        },
      ],
    },
    {
      providerId: 'vue#test',
      items: [
        {
          providerId: 'vue#test',
          id: 'src/a.spec.ts::shared',
          label: 'shared',
          kind: 'test',
          uri: 'src/a.spec.ts',
          range: shared,
        },
      ],
    },
  ]
  const { calls } = installFake({
    testDiscover: async () => ({ ok: true, value: { providers, issues: [] } }),
  })
  api.editorTestApi.refresh('s-vue', 'src/a.spec.ts')
  await tick()
  const mark = api.editorTestApi.marks('s-vue', 'src/a.spec.ts')[0]
  assert.equal(mark.providerId, 'vue#test')
  assert.deepEqual([...mark.itemIds], ['src/a.spec.ts::shared'])
  await api.editorTestApi.run('s-vue', 'src/a.spec.ts', mark.id)
  assert.equal(calls.run.at(-1).request.providerId, 'vue#test')
  fresh()
})

test('运行：先标 running，完成后 passed；请求带 providerId / itemIds / requestId，状态可按标记读取', async () => {
  const gate = deferred()
  const { calls } = installFake({
    testRun: async (sessionId, request) => {
      calls.run.push({ sessionId, request })
      return gate.promise
    },
  })
  api.editorTestApi.refresh('s1', 'src/a.test.ts')
  await tick()
  const mark = api.editorTestApi.marks('s1', 'src/a.test.ts')[0]
  const states = []
  api.editorTestApi.subscribe('s1', () => {
    states.push(api.editorTestApi.marks('s1', 'src/a.test.ts')[0]?.status)
  })
  const running = api.editorTestApi.run('s1', 'src/a.test.ts', mark.id)
  assert.equal(api.editorTestApi.marks('s1', 'src/a.test.ts')[0].status, 'running')
  assert.equal(calls.run.length, 1)
  assert.equal(calls.run[0].request.providerId, 'typescript#test')
  assert.deepEqual([...calls.run[0].request.items], mark.itemIds)
  assert.match(calls.run[0].request.requestId, /^editor-test-/u)
  gate.resolve({
    ok: true,
    value: {
      providerId: 'typescript#test',
      result: {
        status: 'passed',
        results: mark.itemIds.map((id) => ({ id, status: 'passed', durationMs: 3 })),
        durationMs: 6,
      },
    },
  })
  const outcome = await running
  assert.equal(outcome.status, 'passed')
  assert.equal(outcome.durationMs, 6)
  await tick()
  const after = api.editorTestApi.marks('s1', 'src/a.test.ts')[0]
  assert.equal(after.status, 'passed')
  assert.equal(after.durationMs, 6)
  assert.deepEqual(states, ['running', 'passed'])
  fresh()
})

test('失败 / 取消 / 工具级错误映射到标记状态与可读信息', async () => {
  const { calls } = installFake({
    testRun: async (sessionId, request) => {
      calls.run.push({ sessionId, request })
      return {
        ok: true,
        value: {
          providerId: request.providerId,
          result: {
            status: 'failed',
            results: request.items.map((id) => ({ id, status: 'failed', message: 'expected 1, got 2' })),
            outputTail: 'stack trace tail',
          },
        },
      }
    },
  })
  api.editorTestApi.refresh('s1', 'src/a.test.ts')
  await tick()
  const mark = api.editorTestApi.marks('s1', 'src/a.test.ts')[0]
  const failed = await api.editorTestApi.run('s1', 'src/a.test.ts', mark.id)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.message, 'expected 1, got 2')
  assert.equal(failed.outputTail, 'stack trace tail')
  assert.equal(api.editorTestApi.marks('s1', 'src/a.test.ts')[0].status, 'failed')
  assert.equal(api.editorTestApi.marks('s1', 'src/a.test.ts')[0].message, 'expected 1, got 2')
  // 再次点击可重跑：状态先回 running，再按新结果覆盖。
  await api.editorTestApi.run('s1', 'src/a.test.ts', mark.id)
  assert.equal(calls.run.length, 2)
  fresh()

  const gate = deferred()
  installFake({
    testRun: async (sessionId, request) => {
      calls.run.push({ sessionId, request })
      return gate.promise
    },
    testCancel: async (sessionId, requestId) => {
      calls.cancel.push({ sessionId, requestId })
      return { ok: true, value: { cancelled: true } }
    },
  })
  api.editorTestApi.refresh('s2', 'src/a.test.ts')
  await tick()
  const cancelMark = api.editorTestApi.marks('s2', 'src/a.test.ts')[0]
  const pending = api.editorTestApi.run('s2', 'src/a.test.ts', cancelMark.id)
  const requestId = calls.run.at(-1).request.requestId
  api.editorTestApi.cancel('s2', 'src/a.test.ts', cancelMark.id)
  assert.equal(calls.cancel.length, 1)
  assert.equal(calls.cancel[0].requestId, requestId)
  assert.equal(api.editorTestApi.marks('s2', 'src/a.test.ts')[0].cancelling, true)
  gate.resolve({
    ok: true,
    value: {
      providerId: 'typescript#test',
      result: { status: 'cancelled', cancelled: true, results: [] },
    },
  })
  const cancelled = await pending
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(api.editorTestApi.marks('s2', 'src/a.test.ts')[0].status, 'cancelled')
  fresh()
})

test('发现失败安静记录；不存在的标记 / 正在运行的标记给出可读失败', async () => {
  installFake({
    testDiscover: async () => ({ ok: false, error: { message: 'provider exploded' } }),
  })
  api.editorTestApi.refresh('s-bad', 'src/a.test.ts')
  await tick()
  assert.deepEqual(api.editorTestApi.marks('s-bad', 'src/a.test.ts'), [])
  assert.deepEqual(api.editorTestFileStateForTest('s-bad', 'src/a.test.ts'), {
    status: 'error',
    error: 'provider exploded',
  })
  const outcome = await api.editorTestApi.run('s-bad', 'src/a.test.ts', 'no-such-mark')
  assert.equal(outcome.status, 'failed')
  assert.match(outcome.message, /no longer available/u)
  fresh()

  const gate = deferred()
  installFake({
    testRun: async () => gate.promise,
  })
  const original = discovery()
  // 让 mark id 可预测：直接从 discovery 走一遍 refresh，再运行同一个 mark 两次。
  remote.installRunsClient({ runs: { testDiscover: async () => ({ ok: true, value: original }), testRun: async () => gate.promise } })
  api.editorTestApi.refresh('s-run', 'src/a.test.ts')
  await tick()
  const mark = api.editorTestApi.marks('s-run', 'src/a.test.ts')[0]
  void api.editorTestApi.run('s-run', 'src/a.test.ts', mark.id)
  const duplicate = await api.editorTestApi.run('s-run', 'src/a.test.ts', mark.id)
  assert.equal(duplicate.status, 'failed')
  assert.match(duplicate.message, /already running/u)
  gate.resolve({ ok: true, value: { providerId: 'typescript#test', result: { status: 'cancelled', results: [] } } })
  await tick()
  fresh()
})
