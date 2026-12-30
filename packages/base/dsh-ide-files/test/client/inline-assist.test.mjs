/**
 * Inline Assistant 客户端测试：
 * - 纯逻辑（选区捕获 / 过期校验 / 替换计划 / diff / 请求构造 / 失败码映射）；
 * - 控制器（选路→请求→预览→应用/取消/过期/并发/保存失败/磁盘版本）；
 * - 真实 CodeMirror `history()` 撤销回归；
 * - 8 套 locale、API Remote 转发、浮层 SSR 与接线/端口清理。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { EditorState } from '@codemirror/state'
import { history, undo } from '@codemirror/commands'

const core = await import('../../.scratch/client/client/editor/inline-assist-core.js')
const { InlineAssistController, INLINE_ASSIST_SAVE_DELAY_MS } = await import(
  '../../.scratch/client/client/editor/inline-assist-controller.js'
)
const { InlineAssistPanel } = await import('../../.scratch/client/client/editor/inline-assist-panel.js')
const api = await import('../../.scratch/client/client/api.js')
const remote = await import('../../.scratch/client/client/remote.js')
const locale = await import('../../.scratch/client/client/locale/index.js')
const port = await import('../../.scratch/client/client/editor/inline-assist-port.js')
const keymap = await import('../../.scratch/client/client/keymap/index.js')

// 让 t() 在 Node 里用 zh 字典（真实浏览器由宿主 locale 注入）。
locale.installLocale({
  bind() {
    return (key, params) => {
      const template = locale.zh[key] ?? key
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/gu, (_match, name) => String(params[name] ?? ''))
    }
  },
})

const readSource = (relative) => readFileSync(new URL(`../../src/client/${relative}`, import.meta.url), 'utf8')
const settle = async () => {
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
}

// ─────────────────────────── 纯逻辑 ───────────────────────────

test('captureInlineTarget：非空选区原样捕获；空选区扩成当前行（不含换行）', () => {
  const document = 'line1\n  const a = 1\nline3'
  const nonEmpty = core.captureInlineTarget({
    snapshot: { document, selection: { from: 6, to: 19 }, readOnly: false },
    sessionId: 's1',
    path: 'src/a.ts',
    languageId: 'typescript',
  })
  assert.equal(nonEmpty.ok, true)
  if (!nonEmpty.ok) return
  assert.equal(nonEmpty.target.from, 6)
  assert.equal(nonEmpty.target.to, 19)
  assert.equal(nonEmpty.target.text, '  const a = 1')
  assert.equal(nonEmpty.target.expanded, false)
  assert.equal(nonEmpty.target.languageId, 'typescript')

  const caret = document.indexOf('const')
  const expanded = core.captureInlineTarget({
    snapshot: { document, selection: { from: caret, to: caret }, readOnly: false },
    sessionId: 's1',
    path: 'src/a.ts',
  })
  assert.equal(expanded.ok, true)
  if (!expanded.ok) return
  assert.equal(expanded.target.from, 6)
  assert.equal(expanded.target.to, 19)
  assert.equal(expanded.target.expanded, true)
})

test('captureInlineTarget：只读 / 无身份 / 空行 / 越界选区被拒绝', () => {
  const base = {
    snapshot: { document: 'abc\n\n', selection: { from: 0, to: 1 }, readOnly: false },
    sessionId: 's1',
    path: 'src/a.ts',
  }
  assert.equal(core.captureInlineTarget({ ...base, snapshot: { ...base.snapshot, readOnly: true } }).code, 'read-only')
  assert.equal(core.captureInlineTarget({ ...base, sessionId: undefined }).code, 'no-identity')
  assert.equal(core.captureInlineTarget({ ...base, path: '' }).code, 'no-identity')
  assert.equal(
    core.captureInlineTarget({
      ...base,
      snapshot: { document: 'abc\n\n', selection: { from: 4, to: 4 }, readOnly: false },
    }).code,
    'no-selection',
    '光标在空行上 = 无选区',
  )
  assert.equal(
    core.captureInlineTarget({
      ...base,
      snapshot: { document: 'abc', selection: { from: 2, to: 99 }, readOnly: false },
    }).code,
    'invalid-selection',
  )
})

test('inlineTargetValid：文档任意变化 / 选区原文变化 / 只读都拒绝；仅移动光标仍可应用', () => {
  const target = {
    sessionId: 's1',
    path: 'src/a.ts',
    document: 'const a = 1\nconst b = 2\n',
    from: 0,
    to: 11,
    text: 'const a = 1',
    expanded: false,
  }
  const snapshot = (document, selection, readOnly = false) => ({ document, selection, readOnly })
  assert.equal(core.inlineTargetValid(snapshot(target.document, { from: 0, to: 11 }), target), true)
  assert.equal(core.inlineTargetValid(snapshot(target.document, { from: 13, to: 15 }), target), true, '移动光标不影响')
  assert.equal(core.inlineTargetValid(snapshot(`${target.document}// edited\n`, { from: 0, to: 11 }), target), false)
  assert.equal(
    core.inlineTargetValid(snapshot('const a = 9\nconst b = 2\n', { from: 0, to: 11 }), target),
    false,
  )
  assert.equal(core.inlineTargetValid(snapshot(target.document, { from: 0, to: 11 }, true), target), false)
})

test('planInlineReplacement：只改 from..to，选区外逐字不变；非法区间拒绝', () => {
  const document = 'before\nSELECTED\nafter\n'
  const from = document.indexOf('SELECTED')
  const to = from + 'SELECTED'.length
  const plan = core.planInlineReplacement(document, from, to, 'REPLACED')
  assert.equal(plan.ok, true)
  if (!plan.ok) return
  assert.equal(plan.text, 'before\nREPLACED\nafter\n')
  assert.equal(plan.text.slice(0, from), document.slice(0, from))
  assert.equal(plan.text.slice(from + 'REPLACED'.length), document.slice(to))
  assert.equal(core.planInlineReplacement(document, -1, to, 'x').ok, false)
  assert.equal(core.planInlineReplacement(document, from, 9999, 'x').ok, false)
  assert.equal(core.planInlineReplacement(document, to, from, 'x').ok, false)
  // UTF-16 偏移（emoji 占两个码元）也按 CodeMirror 坐标工作。
  const emojiDoc = 'a😀b'
  const emojiPlan = core.planInlineReplacement(emojiDoc, 1, 3, 'X')
  assert.equal(emojiPlan.ok, true)
  if (emojiPlan.ok) assert.equal(emojiPlan.text, 'aXb')
})

test('inlineDiffOf：复用 computeLineDiff 的行级差异', () => {
  const diff = core.inlineDiffOf('a\nold\nc', 'a\nnew\nc')
  assert.equal(diff.added, 1)
  assert.equal(diff.removed, 1)
  assert.deepEqual(
    diff.rows.map((row) => [row.kind, row.text]),
    [
      ['same', 'a'],
      ['removed', 'old'],
      ['added', 'new'],
      ['same', 'c'],
    ],
  )
  const same = core.inlineDiffOf('same', 'same')
  assert.equal(same.added, 0)
  assert.equal(same.removed, 0)
  assert.deepEqual(same.rows, [])
  const truncated = core.inlineDiffOf(
    Array.from({ length: 450 }, (_, index) => `old-${String(index)}`).join('\n'),
    'new',
  )
  assert.equal(truncated.truncated, true)
  assert.ok(truncated.rows.length <= 400)
})

test('buildInlineAssistRequest：trim 指令、校验空/超长、可选 languageId', () => {
  const target = {
    sessionId: 's1',
    path: 'src/a.ts',
    languageId: 'typescript',
    document: 'const a = 1\n',
    from: 0,
    to: 11,
    text: 'const a = 1',
    expanded: false,
  }
  const built = core.buildInlineAssistRequest(target, '  rename a to b  ')
  assert.equal(built.ok, true)
  if (built.ok) {
    assert.deepEqual(built.request, {
      instruction: 'rename a to b',
      document: 'const a = 1\n',
      selection: { from: 0, to: 11 },
      languageId: 'typescript',
    })
  }
  assert.equal(core.buildInlineAssistRequest(target, '   ').ok, false)
  assert.equal(core.buildInlineAssistRequest(target, 'x'.repeat(4001)).ok, false)
  const noLanguage = core.buildInlineAssistRequest({ ...target, languageId: undefined }, 'x')
  assert.equal(noLanguage.ok, true)
  if (noLanguage.ok) assert.equal('languageId' in noLanguage.request, false)
})

// ─────────────────────────── 控制器 ───────────────────────────

function makeHarness(overrides = {}) {
  const view = {
    document: overrides.document ?? 'const a = 1\n',
    selection: overrides.selection ?? { from: 0, to: 11 },
    readOnly: overrides.readOnly ?? false,
    connected: true,
  }
  const dispatched = []
  const buffer = {
    get isConnected() {
      return view.connected
    },
    snapshot: () => ({
      document: view.document,
      selection: { ...view.selection },
      readOnly: view.readOnly,
    }),
    applyReplacement: (from, to, replacement) => {
      dispatched.push({ from, to, replacement })
      view.document = view.document.slice(0, from) + replacement + view.document.slice(to)
    },
  }
  const state = { requestCalls: [], dispatched, saveCalls: 0, statCalls: [], waits: [], applied: 0, closed: 0 }
  const controller = new InlineAssistController({
    sessionId: 's1',
    path: 'src/a.ts',
    languageId: 'typescript',
    capture: () =>
      view.connected
        ? { document: view.document, selection: { ...view.selection }, readOnly: view.readOnly }
        : undefined,
    buffers: overrides.buffers === undefined ? () => [buffer] : (harness) => overrides.buffers(harness, buffer),
    request:
      overrides.request ??
      (async (sessionId, path, request, signal) => {
        state.requestCalls.push({ sessionId, path, request, signal })
        return { ok: true, replacement: 'const b = 2' }
      }),
    statFile: async (sessionId, path) => {
      state.statCalls.push({ sessionId, path })
      return overrides.stat === undefined ? undefined : overrides.stat(state.statCalls.length)
    },
    save:
      overrides.save === undefined
        ? async () => {
            state.saveCalls += 1
            return true
          }
        : overrides.save(state),
    wait: async (ms) => {
      state.waits.push(ms)
    },
    saveDelayMs: overrides.saveDelayMs ?? 0,
    onApplied: () => {
      state.applied += 1
    },
    onClose: () => {
      state.closed += 1
    },
  })
  return { controller, state, view, buffer }
}

test('控制器：选区 → 请求 → 预览 → 应用 → 保存；只改选区、等待一帧、通知已应用', async () => {
  const h = makeHarness({ saveDelayMs: INLINE_ASSIST_SAVE_DELAY_MS })
  await h.controller.start('  rename a to b  ')
  const first = h.state.requestCalls[0]
  assert.equal(first.sessionId, 's1')
  assert.equal(first.path, 'src/a.ts')
  assert.deepEqual(first.request.selection, { from: 0, to: 11 })
  assert.equal(first.request.instruction, 'rename a to b')
  assert.equal(first.request.document, 'const a = 1\n')
  assert.equal(first.signal instanceof AbortSignal, true)
  assert.equal(h.controller.state.phase, 'preview')
  assert.equal(h.controller.state.replacement, 'const b = 2')
  assert.equal(h.controller.state.diff.added, 1)
  assert.equal(h.controller.state.diff.removed, 1)
  assert.equal(h.state.dispatched.length, 0, '预览不能落盘或改文档')

  await h.controller.apply()
  assert.deepEqual(h.state.dispatched, [{ from: 0, to: 11, replacement: 'const b = 2' }])
  assert.equal(h.view.document, 'const b = 2\n')
  assert.deepEqual(h.state.waits, [INLINE_ASSIST_SAVE_DELAY_MS], 'dispatch 后先等一帧再保存')
  assert.equal(h.state.saveCalls, 1)
  assert.equal(h.controller.state.phase, 'done')
  assert.equal(h.state.applied, 1)
})

test('控制器：取消/卸载会 abort 在途请求并丢弃迟到结果，不应用也不保存', async () => {
  let resolveRequest
  const h = makeHarness({
    request: (_sessionId, _path, _request, signal) =>
      new Promise((resolve) => {
        resolveRequest = resolve
        signal.addEventListener('abort', () => {
          h.state.abortedSignal = signal.aborted
        })
      }),
  })
  const pending = h.controller.start('rewrite')
  await settle()
  assert.equal(h.controller.state.phase, 'generating')
  assert.equal(h.controller.cancel(), true)
  assert.equal(h.controller.isDisposed, true)
  assert.equal(h.state.closed, 1)
  assert.equal(h.state.abortedSignal, true, 'cancel 必须 abort 传给 Remote 的 AbortSignal')
  resolveRequest({ ok: true, replacement: 'late result' })
  await pending
  await settle()
  assert.equal(h.controller.state.phase, 'generating', '取消后迟到结果不得改变状态')
  assert.equal(h.state.dispatched.length, 0)
  assert.equal(h.state.saveCalls, 0)
})

test('控制器：同一时间只允许一个生成；生成期间文档变化 → stale 错误且不进入预览', async () => {
  let resolveRequest
  let requestCount = 0
  const h = makeHarness({
    request: () => {
      requestCount += 1
      return new Promise((resolve) => {
        resolveRequest = resolve
      })
    },
  })
  const first = h.controller.start('one')
  await settle()
  assert.equal(h.controller.state.phase, 'generating')
  await h.controller.start('two')
  assert.equal(requestCount, 1, 'busy 时第二次生成被忽略')
  h.view.document = 'const a = 9\n'
  resolveRequest({ ok: true, replacement: 'const b = 2' })
  await first
  await settle()
  assert.equal(h.controller.state.phase, 'error')
  assert.equal(h.controller.state.failure.code, 'stale')
  assert.equal(h.state.dispatched.length, 0)
  assert.equal(h.state.saveCalls, 0)
})

test('控制器：预览后文档变化 / 只读化，Apply 拒绝并提示重新生成', async () => {
  const h = makeHarness()
  await h.controller.start('rewrite')
  assert.equal(h.controller.state.phase, 'preview')
  h.view.document = 'const a = 1\n// external\n'
  await h.controller.apply()
  assert.equal(h.controller.state.phase, 'error')
  assert.equal(h.controller.state.failure.code, 'stale')
  assert.equal(h.state.dispatched.length, 0)
  assert.equal(h.state.saveCalls, 0)

  const ro = makeHarness()
  await ro.controller.start('rewrite')
  ro.view.readOnly = true
  await ro.controller.apply()
  assert.equal(ro.controller.state.phase, 'error')
  assert.equal(ro.controller.state.failure.code, 'stale')
})

test('控制器：磁盘版本在触发后变化 → external-change，拒绝应用', async () => {
  const h = makeHarness({ stat: (count) => ({ version: count === 1 ? 'v1' : 'v2' }) })
  await h.controller.start('rewrite')
  assert.equal(h.controller.state.phase, 'preview')
  assert.equal(h.state.statCalls.length, 1)
  await h.controller.apply()
  assert.equal(h.controller.state.phase, 'error')
  assert.equal(h.controller.state.failure.code, 'external-change')
  assert.equal(h.state.dispatched.length, 0)
  assert.equal(h.state.statCalls.length, 2)
})

test('控制器：同文件多个分栏内容不一致 → conflict，拒绝应用', async () => {
  const h = makeHarness({
    buffers: (harness, buffer) => [
      buffer,
      {
        isConnected: true,
        snapshot: () => ({ document: 'const other = 1\n', selection: { from: 0, to: 11 }, readOnly: false }),
        applyReplacement: () => {
          throw new Error('must not apply')
        },
      },
    ],
  })
  await h.controller.start('rewrite')
  await h.controller.apply()
  assert.equal(h.controller.state.phase, 'error')
  assert.equal(h.controller.state.failure.code, 'conflict')
  assert.equal(h.state.dispatched.length, 0)
})

test('控制器：保存失败 / 无保存入口如实报错；撤销后文档仍可恢复原文', async () => {
  const failed = makeHarness({
    save: () => async () => {
      failed.state.saveCalls += 1
      return false
    },
  })
  await failed.controller.start('rewrite')
  await failed.controller.apply()
  assert.equal(failed.controller.state.phase, 'save-failed')
  assert.equal(failed.controller.state.failure.code, 'save-failed')
  assert.equal(failed.state.dispatched.length, 1, '编辑器改动已应用')
  assert.equal(failed.state.applied, 0, '保存失败不能谎报已应用完成')

  const thrown = makeHarness({
    save: () => async () => {
      throw new Error('disk full')
    },
  })
  await thrown.controller.start('rewrite')
  await thrown.controller.apply()
  assert.equal(thrown.controller.state.phase, 'save-failed')
  assert.equal(thrown.controller.state.failure.code, 'save-failed')
  assert.ok(thrown.controller.state.failure.detail?.includes('disk full'))

  const noSave = makeHarness({ save: () => undefined })
  await noSave.controller.start('rewrite')
  await noSave.controller.apply()
  assert.equal(noSave.controller.state.phase, 'save-failed')
  assert.equal(noSave.controller.state.failure.code, 'no-save')
})

test('控制器：空指令 / 空行选区 / 无变更 / 传输失败 / 业务失败都有可读错误码', async () => {
  const emptyInstruction = makeHarness()
  await emptyInstruction.controller.start('   ')
  assert.equal(emptyInstruction.controller.state.phase, 'error')
  assert.equal(emptyInstruction.controller.state.failure.code, 'invalid-input')
  assert.equal(emptyInstruction.state.requestCalls.length, 0)

  const noSelection = makeHarness({ document: 'abc\n\n', selection: { from: 4, to: 4 } })
  await noSelection.controller.start('rewrite')
  assert.equal(noSelection.controller.state.phase, 'error')
  assert.equal(noSelection.controller.state.failure.code, 'no-selection')
  assert.equal(noSelection.state.requestCalls.length, 0)

  const noChange = makeHarness({
    request: async () => ({ ok: true, replacement: 'const a = 1' }),
  })
  await noChange.controller.start('rewrite')
  assert.equal(noChange.controller.state.phase, 'preview')
  assert.equal(noChange.controller.state.diff.added, 0)
  assert.equal(noChange.controller.state.diff.removed, 0)
  await noChange.controller.apply()
  assert.equal(noChange.controller.state.failure.code, 'no-change')
  assert.equal(noChange.state.dispatched.length, 0)

  const transport = makeHarness({
    request: async () => {
      throw new Error('gateway down')
    },
  })
  await transport.controller.start('rewrite')
  assert.equal(transport.controller.state.phase, 'error')
  assert.equal(transport.controller.state.failure.code, 'transport')
  assert.ok(transport.controller.state.failure.detail?.includes('gateway down'))

  const business = makeHarness({
    request: async () => ({ ok: false, code: 'no-model', message: 'No model service is available' }),
  })
  await business.controller.start('rewrite')
  assert.equal(business.controller.state.phase, 'error')
  assert.equal(business.controller.state.failure.code, 'no-model')
})

test('真实 CodeMirror history()：userEvent 单事务可被 undo 撤销回原文', () => {
  let state = EditorState.create({ doc: 'before\nconst a = 1\nafter\n', extensions: [history()] })
  const view = {
    get state() {
      return state
    },
    dispatch(spec) {
      state = state.update(spec).state
    },
  }
  const before = state.doc.toString()
  const from = before.indexOf('const a = 1')
  const to = from + 'const a = 1'.length
  const replacement = 'const b = 2'
  view.dispatch({
    changes: { from, to, insert: replacement },
    selection: { anchor: from + replacement.length },
    userEvent: 'input.inlineAssist',
  })
  assert.equal(state.doc.toString(), 'before\nconst b = 2\nafter\n')
  assert.equal(state.doc.toString().slice(0, from), before.slice(0, from))
  assert.equal(state.doc.toString().slice(from + replacement.length), before.slice(to))
  assert.equal(undo(view), true)
  assert.equal(state.doc.toString(), before, '原生撤销应恢复原文')
})

// ─────────────────────────── API / Remote ───────────────────────────

test('API：inlineAssist 转发参数含 signal；传输错误抛 FilesApiError；状态缺方法时降级', async () => {
  const calls = []
  try {
    remote.installFilesClient({
      async inlineAssist(sessionId, path, request, signal) {
        calls.push({ sessionId, path, request, signal })
        return { ok: true, value: { ok: true, replacement: 'new' } }
      },
      async inlineAssistStatus() {
        return { ok: true, value: { enabled: true, available: false } }
      },
    })
    const controller = new AbortController()
    const request = { instruction: 'x', document: 'abc', selection: { from: 0, to: 1 } }
    const result = await api.requestInlineAssist('s1', 'src/a.ts', request, controller.signal)
    assert.deepEqual(result, { ok: true, replacement: 'new' })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].sessionId, 's1')
    assert.equal(calls[0].path, 'src/a.ts')
    assert.equal(calls[0].request, request)
    assert.equal(calls[0].signal, controller.signal)
    assert.deepEqual(await api.inlineAssistStatus(), { enabled: true, available: false })

    remote.installFilesClient({
      async inlineAssist() {
        return { ok: false, error: { code: 'devtools-files/io', message: 'transport failed' } }
      },
    })
    await assert.rejects(
      api.requestInlineAssist('s1', 'src/a.ts', request),
      (error) => error instanceof api.FilesApiError && error.code === 'devtools-files/io',
    )
    assert.deepEqual(await api.inlineAssistStatus(), { enabled: true, available: true })

    remote.installFilesClient({
      async inlineAssist() {
        return { ok: true, value: { ok: false, code: 'too-large', message: 'too big' } }
      },
    })
    assert.deepEqual(await api.requestInlineAssist('s1', 'src/a.ts', request), {
      ok: false,
      code: 'too-large',
      message: 'too big',
    })
  } finally {
    remote.uninstallFilesClient()
  }
})

test('Remote 描述符：inlineAssist 带 workspaceFileScope/path/request 与 cancellation signal；状态无参数', () => {
  const descriptors = remote.TYPERT_REMOTE.descriptors
  const assist = descriptors.find((descriptor) => descriptor.method === 'inlineAssist')
  assert.ok(assist !== undefined, '缺少 inlineAssist 描述符')
  assert.deepEqual(
    assist.parameters.map((parameter) => parameter.name),
    ['workspaceFileScope', 'path', 'request'],
  )
  assert.deepEqual(assist.cancellation, { parameter: 'signal' })
  const status = descriptors.find((descriptor) => descriptor.method === 'inlineAssistStatus')
  assert.ok(status !== undefined, '缺少 inlineAssistStatus 描述符')
  assert.deepEqual(status.parameters, [])
  assert.equal(status.cancellation, undefined)
})

// ─────────────────────────── 8 套 locale / SSR / 接线 ───────────────────────────

test('八套 locale 都有 Inline Assistant 文案且键集一致、非中日文不夹中文', () => {
  const dictionaries = { zh: locale.zh, en: locale.en, ja: locale.ja, es: locale.es, fr: locale.fr, de: locale.de, ru: locale.ru, pt: locale.pt }
  const keys = [
    'keymap.editor.inlineAssist',
    'inlineAssist.toolbar',
    'inlineAssist.unavailable',
    'inlineAssist.title',
    'inlineAssist.close',
    'inlineAssist.promptLabel',
    'inlineAssist.promptPlaceholder',
    'inlineAssist.promptHint',
    'inlineAssist.generate',
    'inlineAssist.regenerate',
    'inlineAssist.generating',
    'inlineAssist.cancel',
    'inlineAssist.apply',
    'inlineAssist.applying',
    'inlineAssist.applied',
    'inlineAssist.previewTitle',
    'inlineAssist.previewSummary',
    'inlineAssist.previewEmpty',
    'inlineAssist.previewTruncated',
    'inlineAssist.diffLabel',
    'inlineAssist.error.noModel',
    'inlineAssist.error.disabled',
    'inlineAssist.error.noRoute',
    'inlineAssist.error.emptyOutput',
    'inlineAssist.error.tooLarge',
    'inlineAssist.error.canceled',
    'inlineAssist.error.timeout',
    'inlineAssist.error.providerError',
    'inlineAssist.error.truncatedOutput',
    'inlineAssist.error.invalidInput',
    'inlineAssist.error.transport',
    'inlineAssist.error.stale',
    'inlineAssist.error.externalChange',
    'inlineAssist.error.conflict',
    'inlineAssist.error.noSave',
    'inlineAssist.error.saveFailed',
    'inlineAssist.error.noSelection',
    'inlineAssist.error.readOnly',
    'inlineAssist.error.noIdentity',
    'inlineAssist.error.closed',
    'inlineAssist.error.noChange',
    'inlineAssist.error.unknown',
  ]
  const zhKeys = Object.keys(locale.zh).sort()
  const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u
  for (const [language, dictionary] of Object.entries(dictionaries)) {
    assert.deepEqual(Object.keys(dictionary).sort(), zhKeys, `${language} 键集与 zh 不一致`)
    for (const key of keys) {
      assert.equal(typeof dictionary[key], 'string', `${language} 缺 ${key}`)
      assert.ok(dictionary[key].trim().length > 0, `${language} 的 ${key} 为空`)
      if (language !== 'zh' && language !== 'ja') {
        assert.doesNotMatch(dictionary[key], HAN, `${language}.${key} 夹了中文`)
      }
    }
    for (const key of ['inlineAssist.previewSummary', 'inlineAssist.previewTruncated']) {
      const value = dictionary[key]
      if (key === 'inlineAssist.previewSummary') {
        assert.match(value, /\{added\}/u, `${language} 缺 {added}`)
        assert.match(value, /\{removed\}/u, `${language} 缺 {removed}`)
      } else {
        assert.match(value, /\{shown\}/u, `${language} 缺 {shown}`)
        assert.match(value, /\{total\}/u, `${language} 缺 {total}`)
      }
    }
    for (const key of ['inlineAssist.error.providerError', 'inlineAssist.error.transport', 'inlineAssist.error.saveFailed']) {
      assert.match(dictionary[key], /\{detail\}/u, `${language}.${key} 缺 {detail}`)
    }
  }
  // 所有失败码都能映射到合法 key。
  const codes = [
    'no-model', 'disabled', 'no-route', 'empty-output', 'too-large', 'canceled', 'timeout',
    'provider-error', 'truncated-output', 'invalid-input', 'transport', 'stale', 'external-change',
    'conflict', 'no-save', 'save-failed', 'no-selection', 'read-only', 'no-identity',
    'invalid-selection', 'closed', 'no-change', 'unknown',
  ]
  for (const code of codes) {
    const key = core.inlineAssistFailureKey(code)
    assert.equal(typeof locale.zh[key], 'string', code)
    assert.ok(core.inlineAssistFailureText({ code, detail: 'boom' }).length > 0)
  }
})

test('SSR：InlineAssistPanel 的 prompt / generating / preview / error / save-failed 内容与无障碍文案', () => {
  const render = (props) => renderToStaticMarkup(createElement(InlineAssistPanel, props))
  const base = { draft: '', onDraftChange() {}, onGenerate() {}, onApply() {}, onCancel() {} }

  const prompt = render({ ...base, state: { phase: 'prompt', instruction: '' } })
  assert.match(prompt, /class="dsh-files-inline-assist"/)
  assert.match(prompt, /role="dialog"/)
  assert.match(prompt, /Inline Assistant/)
  assert.match(prompt, /告诉 AI 如何改写选中的代码/)
  assert.match(prompt, /type="submit"/)
  assert.match(prompt, /disabled=""/, '空指令时生成按钮禁用')

  const generating = render({
    ...base,
    draft: 'rewrite',
    state: { phase: 'generating', instruction: 'rewrite' },
  })
  assert.match(generating, /正在生成…/)
  assert.match(generating, /role="status"/)
  assert.match(generating, /disabled=""/)

  const previewState = {
    phase: 'preview',
    instruction: 'rewrite',
    replacement: 'const b = 2',
    diff: core.inlineDiffOf('const a = 1', 'const b = 2'),
  }
  const preview = render({ ...base, state: previewState })
  assert.match(preview, /预览改动/)
  assert.match(preview, /\+1 行，-1 行/)
  assert.match(preview, /is-removed/)
  assert.match(preview, /is-added/)
  assert.match(preview, /选区改动预览/)
  assert.match(preview, /应用/)

  const noChange = render({
    ...base,
    state: { ...previewState, diff: core.inlineDiffOf('same', 'same') },
  })
  assert.match(noChange, /没有改动/)
  assert.match(noChange, /disabled=""/, '无改动时应用按钮禁用')

  const error = render({
    ...base,
    state: {
      phase: 'error',
      instruction: 'rewrite',
      failure: { code: 'no-model' },
    },
  })
  assert.match(error, /role="alert"/)
  assert.match(error, /当前宿主没有可用的模型服务/)
  assert.match(error, /重新生成/)

  const saveFailed = render({
    ...base,
    state: {
      phase: 'save-failed',
      instruction: 'rewrite',
      replacement: 'x',
      failure: { code: 'save-failed', detail: 'disk full' },
    },
  })
  assert.match(saveFailed, /改写已应用到编辑器，但保存失败：disk full/)
  assert.match(saveFailed, /关闭/)
})

test('接线：工具栏入口 / 状态探测 / keymap 命令 / CodeMirror 卸载清理端口 / 样式类', () => {
  const viewer = readSource('view/FileViewer.tsx')
  const actionButtons = viewer.slice(viewer.indexOf('const actionButtons = ('), viewer.indexOf('const actionsHost ='))
  assert.match(actionButtons, /IconSparkleRegular/u)
  assert.match(actionButtons, /openInlineAssistForFile\(target\.sessionId, target\.path\)/u)
  assert.match(actionButtons, /inlineAssist\.toolbar/u)
  assert.match(actionButtons, /inlineAssist\.unavailable/u)
  assert.match(actionButtons, /disabled=\{inlineUnavailable\}/u)
  assert.match(viewer, /inlineAssistStatus\(\)/u)

  const codeEditor = readSource('editor/CodeEditor.tsx')
  assert.match(codeEditor, /disposeInlineAssistForView/u)

  const command = keymap.EDITOR_COMMANDS.find((entry) => entry.id === 'editor.inlineAssist')
  assert.ok(command !== undefined, '缺少 editor.inlineAssist 命令')
  assert.equal(command.owner, 'editor')
  assert.equal(command.labelKey, 'keymap.editor.inlineAssist')
  assert.equal(command.defaultBinding, null, '不抢平台/浏览器默认键')
  assert.equal(typeof command.run, 'function')
  assert.ok(command.aliases.length > 0)

  // 端口：注册的清理函数能被按视图调用。
  let disposedView
  port.registerInlineAssistCloser((view) => {
    disposedView = view
  })
  const fake = { id: 'view-1' }
  port.disposeInlineAssistForView(fake)
  assert.equal(disposedView, fake)

  const styles = readSource('styles.ts')
  assert.match(styles, /\.dsh-files-inline-assist \{/u)
  assert.match(styles, /\.dsh-files-inline-assist-diff-row/u)
})

test('Esc 的 document 级兜底：焦点在浮层外也能取消，处理过的键盘事件不重复触发', () => {
  const listeners = new Set()
  const target = {
    addEventListener(type, listener) {
      assert.equal(type, 'keydown')
      listeners.add(listener)
    },
    removeEventListener(type, listener) {
      assert.equal(type, 'keydown')
      listeners.delete(listener)
    },
  }
  let cancelled = 0
  const off = core.listenEscapeToCancel(target, () => {
    cancelled += 1
  })
  assert.equal(listeners.size, 1)

  const fire = (key, defaultPrevented = false) => {
    const event = {
      key,
      defaultPrevented,
      prevented: false,
      preventDefault() {
        this.prevented = true
      },
    }
    for (const listener of [...listeners]) listener(event)
    return event
  }

  const enter = fire('Enter')
  assert.equal(cancelled, 0, '非 Esc 不取消')
  assert.equal(enter.prevented, false)
  const escape = fire('Escape')
  assert.equal(cancelled, 1, '焦点不在浮层内时 Esc 也应取消')
  assert.equal(escape.prevented, true)
  fire('Escape', true)
  assert.equal(cancelled, 1, '已处理/已阻止默认行为的 Esc 不重复取消')

  off()
  assert.equal(listeners.size, 0, '浮层卸载时必须移除 document 监听')
  fire('Escape')
  assert.equal(cancelled, 1)
})
