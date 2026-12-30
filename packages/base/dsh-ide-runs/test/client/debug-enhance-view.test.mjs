/**
 * 调试增强的 SSR 视图回归：
 * - 断点面板：条件 / 日志徽标 + 明细 + 编辑入口 + 未生效原因 + 普通断点不显示徽标；
 * - 条件 / 日志编辑表单：预填当前值（可直接 SSR），保存走 store 更新后面板重渲染；
 * - Watch 区：添加表单与一次性求值输入共存；暂停 → 值；求值失败 → 错误；
 *   非暂停 → 明确「未暂停」文案；删除 / 编辑按钮在；
 * - 调试输出区：日志点输出与条件错误按类别渲染。
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

const store = await import('../../.scratch/client/client/debug-store.js')
const watch = await import('../../.scratch/client/client/debug-watch.js')
const remote = await import('../../.scratch/client/client/remote.js')
const { BreakpointsPanel, BreakpointOptionsForm } = await import(
  '../../.scratch/client/client/debug-view/breakpoints-panel.js'
)
const { VariablesPane } = await import('../../.scratch/client/client/debug-view/variables-view.js')

const require_ = createRequire(import.meta.url)
const React = require_('react')
const { renderToStaticMarkup } = require_('react-dom/server')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 1500, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(10)
  }
}

function stateOf(overrides = {}) {
  return {
    phase: 'paused',
    breakpoints: [],
    frames: [],
    variables: [],
    threads: [],
    frameIndex: 0,
    ...overrides,
  }
}

function renderBreakpoints(sessionId) {
  return renderToStaticMarkup(
    React.createElement(BreakpointsPanel, { sessionId, onClose: () => undefined }),
  )
}

function renderVariables(sessionId, paused) {
  return renderToStaticMarkup(
    React.createElement(VariablesPane, {
      sessionId,
      paused,
      phase: paused ? 'paused' : 'running',
      inputRef: { current: null },
    }),
  )
}

/** 取某一个断点条目的 HTML 片段（没有后续条目就到结尾）。 */
function itemHtml(html, key) {
  const start = html.indexOf(`data-bp-item="${key}"`)
  assert.ok(start >= 0, `missing breakpoint item ${key}`)
  const rest = html.slice(start)
  const next = rest.indexOf('data-bp-item=', 10)
  return next < 0 ? rest : rest.slice(0, next)
}

test('SSR 断点面板：条件 / 命中次数 / 日志徽标 + 明细 + 编辑入口；未生效显示原因；普通断点无徽标', () => {
  const sessionId = 'view-bp'
  store.setDebugStateForTest(
    sessionId,
    stateOf({
      breakpoints: [
        {
          path: 'src/Main.java',
          line: 12,
          condition: 'count > 2',
          hitCondition: '>= 3',
          logMessage: 'i={i}',
          applied: true,
        },
        {
          path: 'src/Other.java',
          line: 7,
          condition: 'flag',
          applied: false,
          error: 'conditional breakpoints are not supported',
        },
        { path: 'src/Plain.java', line: 3, applied: true },
      ],
    }),
  )
  const html = renderBreakpoints(sessionId)
  assert.match(html, /data-services-breakpoints="true"/u)
  const main = itemHtml(html, 'src/Main.java:12')
  assert.match(main, /data-bp-badge="condition"/u)
  assert.match(main, /data-bp-badge="hit"/u)
  assert.match(main, /data-bp-badge="log"/u)
  assert.match(main, /count &gt; 2/u)
  assert.match(main, /&gt;= 3/u)
  assert.match(main, /i=\{i\}/u)
  assert.match(main, /data-bp-edit="true"/u)
  assert.match(main, /编辑断点条件/u)
  assert.doesNotMatch(main, /data-bp-editor/u, '未点编辑时不展开表单')

  const other = itemHtml(html, 'src/Other.java:7')
  assert.match(other, /data-bp-badge="condition"/u)
  assert.match(other, /data-bp-error="true"/u)
  assert.match(other, /conditional breakpoints are not supported/u)

  const plain = itemHtml(html, 'src/Plain.java:3')
  assert.doesNotMatch(plain, /data-bp-badge/u)
  assert.doesNotMatch(plain, /data-bp-error/u)
})

test('SSR 条件 / 命中次数 / 日志编辑表单：预填当前值与占位提示；保存 / 取消按钮可发现', () => {
  const html = renderToStaticMarkup(
    React.createElement(BreakpointOptionsForm, {
      sessionId: 'view-form',
      breakpoint: {
        path: 'src/Main.java',
        line: 12,
        condition: 'count > 2',
        hitCondition: '>= 3',
        logMessage: 'i={i}',
        applied: true,
      },
      onDone: () => undefined,
    }),
  )
  assert.match(html, /data-bp-editor="true"/u)
  assert.match(html, /data-bp-condition="true"/u)
  assert.match(html, /data-bp-hit="true"/u)
  assert.match(html, /data-bp-log="true"/u)
  assert.match(html, /value="count &gt; 2"/u)
  assert.match(html, /value="&gt;= 3"/u)
  assert.match(html, /value="i=\{i\}"/u)
  assert.match(html, /data-bp-save="true"/u)
  assert.match(html, /日志消息用 \{表达式\} 插值/u)
  assert.match(html, /命中次数支持/u)
  assert.match(html, /取消/u)
  assert.match(html, /保存/u)
})

test('SSR 断点编辑后重渲染：updateDebugBreakpoint 改条件 / 清日志的新状态进入面板', async () => {
  const sessionId = 'view-bp-edit'
  store.setDebugStateForTest(
    sessionId,
    stateOf({
      breakpoints: [
        {
          path: 'src/Main.java',
          line: 12,
          condition: 'count > 2',
          logMessage: 'i={i}',
          applied: true,
        },
      ],
    }),
  )
  const calls = []
  remote.installRunsClient({
    runs: {
      debugUpdateBreakpoint: async (sid, relativePath, line, options) => {
        calls.push({ sid, relativePath, line, options })
        return {
          ok: true,
          value: stateOf({
            breakpoints: [
              { path: 'src/Main.java', line: 12, condition: 'count == 5', applied: true },
            ],
          }),
        }
      },
      debugEvaluate: async () => ({ ok: true, value: { type: 'int', value: '3' } }),
    },
  })
  try {
    await store.updateDebugBreakpoint(sessionId, 'src/Main.java', 12, {
      condition: 'count == 5',
      logMessage: null,
    })
    assert.deepEqual(calls[0].options, { condition: 'count == 5', logMessage: null })
    const html = renderBreakpoints(sessionId)
    const main = itemHtml(html, 'src/Main.java:12')
    assert.match(main, /data-bp-badge="condition"/u)
    assert.doesNotMatch(main, /data-bp-badge="log"/u)
    assert.match(main, /count == 5/u)
  } finally {
    remote.installRunsClient(undefined)
  }
})

test('SSR 变量面板：Watch 区与一次求值共存；暂停显示值 / 错误；非暂停有明确状态；调试输出按类别渲染', async () => {
  const sessionId = 'view-watch'
  watch.addDebugWatch(sessionId, 'count')
  watch.addDebugWatch(sessionId, 'bad')
  remote.installRunsClient({
    runs: {
      debugEvaluate: async (_sid, expression) => {
        if (expression === 'bad') {
          return { ok: false, error: { code: 'EvalError', message: 'unknown variable: bad' } }
        }
        return { ok: true, value: { type: 'int', value: '3' } }
      },
    },
  })
  try {
    store.setDebugStateForTest(
      sessionId,
      stateOf({
        output: [
          { text: 'i=3, value=6', category: 'log' },
          { text: 'demo.Main:12 condition error: unknown variable: nope', category: 'error' },
        ],
      }),
    )
    await waitFor(
      () =>
        watch.debugWatchesOf(sessionId).find((item) => item.expression === 'count')?.status === 'ok' &&
        watch.debugWatchesOf(sessionId).find((item) => item.expression === 'bad')?.status === 'error',
      1500,
      'watch values',
    )
    const pausedHtml = renderVariables(sessionId, true)
    assert.match(pausedHtml, /data-runs-debug-evaluate="true"/u, '一次性求值输入仍在')
    assert.match(pausedHtml, /data-services-evaluate="true"/u)
    assert.match(pausedHtml, /data-runs-debug-watch="true"/u, 'Watch 区渲染')
    assert.match(pausedHtml, /data-runs-debug-watch-form="true"/u)
    assert.match(pausedHtml, /data-watch-input="true"/u)
    assert.match(pausedHtml, /data-watch-item="[^"]+"/u)
    assert.match(pausedHtml, /data-watch-expression="true"/u)
    assert.match(pausedHtml, /data-watch-value="true"/u)
    assert.match(pausedHtml, />3</u)
    assert.match(pausedHtml, /data-watch-error="true"/u)
    assert.match(pausedHtml, /unknown variable: bad/u)
    assert.match(pausedHtml, /data-watch-remove="true"/u)
    assert.match(pausedHtml, /data-watch-edit-button="true"/u)
    assert.match(pausedHtml, /监视/u)

    // 调试输出：log / error 两条 + 类别属性。
    assert.match(pausedHtml, /data-runs-debug-output="true"/u)
    assert.match(pausedHtml, /data-debug-output-category="log"/u)
    assert.match(pausedHtml, /data-debug-output-category="error"/u)
    assert.match(pausedHtml, /i=3, value=6/u)
    assert.match(pausedHtml, /condition error: unknown variable: nope/u)

    // 继续运行：Watch 显示「未暂停」而不是旧值 / 旧错误。
    store.setDebugStateForTest(sessionId, { ...stateOf(), phase: 'running' })
    await waitFor(
      () => watch.debugWatchesOf(sessionId).every((item) => item.status === 'inactive'),
      1500,
      'watches inactive',
    )
    const runningHtml = renderVariables(sessionId, false)
    assert.match(runningHtml, /data-watch-state="true"/u)
    assert.match(runningHtml, /未暂停/u)
    assert.doesNotMatch(runningHtml, /data-watch-value="true"/u)
    assert.doesNotMatch(runningHtml, /data-watch-error="true"/u)
    assert.doesNotMatch(runningHtml, />3</u)
  } finally {
    remote.installRunsClient(undefined)
  }
})
