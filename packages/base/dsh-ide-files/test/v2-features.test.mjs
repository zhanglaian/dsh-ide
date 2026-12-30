/**
 * W3 客户端通用消费层测试（`v2-features.ts`）。
 *
 * 纯 Node（无浏览器 / 无真实 EditorView）：用结构替身验证
 * - TextEdit → CodeMirror change 的逆序应用与越界 / 重叠拒绝；
 * - 工作区相对 URI 解析与 `..` / 绝对路径 / scheme 拒绝；
 * - Feature 请求成功 / 业务失败 / 抛错 / 超时 / 无桥的降级；
 * - 格式化请求 DTO（含 tabSize / insertSpaces 默认值）与空 / 失败回退；
 * - CodeAction 归一（title / kind / preferred / edit / providerId）与上下文传递；
 * - 保存时格式化判断纯函数；
 * - HTTP 桥的 URL / 方法 / 头 / Body 与网络失败降级；
 * - 全局桥安装 / 卸载 / 会话作用域；
 * - WorkspaceEdit 本地 dispatch、host 刷新、编辑器格式化 dispatch。
 *
 * 真实 CodeMirror `EditorView` 的菜单 DOM / 键位触发未在这里做浏览器冒烟
 * （`openV2CodeActions` 的 DOM 分支只做了不可用 / 空结果路径）。
 *
 * 默认导入 `../.scratch/client/`（files 的 test 脚本先 tsc 编译 client）；
 * 本地临时编译可设 `DSH_IDE_FILES_CLIENT_LIB=file:///.../.scratch-client-local/`。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { pathToFileURL } from 'node:url'

const clientBase = (() => {
  const raw = process.env.DSH_IDE_FILES_CLIENT_LIB
  if (raw === undefined || raw === '') return new URL('../.scratch/client/', import.meta.url).href
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  return `${pathToFileURL(raw.endsWith('/') ? raw : `${raw}/`).href}`
})()

const v2 = await import(`${clientBase}client/editor/v2-features.js`)
const buffers = await import(`${clientBase}client/editor/editor-buffers.js`)

const RANGE = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } })

/** 共享的假编辑器：维护文本，应用 dispatch 的 changes，记录每次 dispatch。 */
function fakeView(initial, options = {}) {
  let text = initial
  const dispatches = []
  let readOnly = options.readOnly === true
  const view = {
    dispatches,
    dom: {
      isConnected: true,
      querySelectorAll: () => [],
      append() {},
      addEventListener() {},
      removeEventListener() {},
    },
    get text() {
      return text
    },
    get state() {
      return {
        get doc() {
          return { toString: () => text, length: text.length, lines: text.split('\n').length }
        },
        get readOnly() {
          return readOnly
        },
        selection: { main: options.selection ?? { from: 0, to: 0 } },
        tabSize: options.tabSize ?? 2,
        facet: () => options.indentUnit ?? '  ',
      }
    },
    setReadOnly(value) {
      readOnly = value
    },
    dispatch(spec) {
      dispatches.push(spec)
      const changes = spec.changes
      if (Array.isArray(changes)) {
        let next = text
        const sorted = [...changes].sort((a, b) => (b.from ?? 0) - (a.from ?? 0))
        for (const change of sorted) {
          const from = change.from ?? 0
          const to = change.to ?? from
          next = next.slice(0, from) + (change.insert ?? '') + next.slice(to)
        }
        text = next
      } else if (changes !== undefined && typeof changes.from === 'number') {
        const from = changes.from
        const to = changes.to ?? from
        text = text.slice(0, from) + (changes.insert ?? '') + text.slice(to)
      }
    },
    focus() {},
  }
  return view
}

function bridgeWith(handlers = {}) {
  return {
    requestFeature: handlers.requestFeature ?? (async () => undefined),
    ...(handlers.previewWorkspaceEdit === undefined ? {} : { previewWorkspaceEdit: handlers.previewWorkspaceEdit }),
    ...(handlers.applyWorkspaceEdit === undefined ? {} : { applyWorkspaceEdit: handlers.applyWorkspaceEdit }),
    ...(handlers.revertWorkspaceEdit === undefined ? {} : { revertWorkspaceEdit: handlers.revertWorkspaceEdit }),
  }
}

const formattingResult = (edits) => ({
  ok: true,
  feature: 'formatting',
  strategy: 'primary',
  providers: ['pack#formatter'],
  value: edits,
})

// ───────────────────────────── TextEdit 应用 ─────────────────────────────

test('textEditsToChanges：多编辑乱序输入按偏移升序产出，并从后往前正确应用', () => {
  const text = 'const a = 1\nconst b = 2\n'
  const edits = [
    { range: RANGE(1, 10, 1, 11), newText: '3' },
    { range: RANGE(0, 0, 0, 0), newText: '/*x*/' },
    { range: RANGE(0, 6, 0, 7), newText: 'value' },
  ]
  const result = v2.textEditsToChanges(text, edits)
  assert.equal(result.ok, true)
  assert.equal(result.text, '/*x*/const value = 1\nconst b = 3\n')
  assert.deepEqual(
    result.changes.map((change) => [change.from, change.to, change.insert]),
    [
      [0, 0, '/*x*/'],
      [6, 7, 'value'],
      [22, 23, '3'],
    ],
  )
  // 纯文本应用别名同结果
  assert.deepEqual(v2.applyTextEditsToText(text, edits), result)
  assert.deepEqual(v2.formatDocumentEditsToChanges(text, edits), result)
  // 空编辑：原样返回
  const empty = v2.textEditsToChanges(text, [])
  assert.deepEqual(empty, { ok: true, changes: [], text })
  // 相接（不重叠）编辑允许
  const touching = v2.textEditsToChanges('abcdef', [
    { range: RANGE(0, 0, 0, 2), newText: 'X' },
    { range: RANGE(0, 2, 0, 4), newText: 'Y' },
  ])
  assert.equal(touching.ok, true)
  assert.equal(touching.text, 'XYef')
})

test('textEditsToChanges：越界 / 反向区间 / 重叠 / 非法形状整组拒绝，不返回半截文本', () => {
  const text = 'one\ntwo\n'
  const cases = [
    ['line out of bounds', [{ range: RANGE(5, 0, 5, 1), newText: 'x' }]],
    ['character out of bounds', [{ range: RANGE(0, 0, 0, 99), newText: 'x' }]],
    ['negative position', [{ range: RANGE(-1, 0, 0, 1), newText: 'x' }]],
    ['reversed range', [{ range: RANGE(1, 2, 0, 1), newText: 'x' }]],
    ['non-integer', [{ range: { start: { line: 0, character: 0.5 }, end: { line: 0, character: 1 } }, newText: 'x' }]],
    [
      'overlap',
      [
        { range: RANGE(0, 0, 0, 3), newText: 'A' },
        { range: RANGE(0, 2, 0, 4), newText: 'B' },
      ],
    ],
    ['bad newText', [{ range: RANGE(0, 0, 0, 1), newText: 42 }]],
    ['not an edit', [null]],
  ]
  for (const [label, edits] of cases) {
    const result = v2.textEditsToChanges(text, edits)
    assert.equal(result.ok, false, `${label} 应拒绝`)
    assert.equal(typeof result.message, 'string', `${label} 应带可读原因`)
    assert.equal(Object.hasOwn(result, 'text'), false, `${label} 不应返回半截文本`)
  }
})

test('textEditsToChanges：UTF-16 列与 CRLF 行尾坐标', () => {
  const emoji = '😀x'
  assert.equal(emoji.length, 3)
  const replaced = v2.textEditsToChanges(emoji, [{ range: RANGE(0, 2, 0, 3), newText: 'y' }])
  assert.equal(replaced.ok, true)
  assert.equal(replaced.text, '😀y')
  assert.equal(v2.textEditsToChanges(emoji, [{ range: RANGE(0, 3, 0, 4), newText: 'y' }]).ok, false)

  const crlf = 'a\r\nb'
  const onSecondLine = v2.textEditsToChanges(crlf, [{ range: RANGE(1, 0, 1, 1), newText: 'c' }])
  assert.equal(onSecondLine.ok, true)
  assert.equal(onSecondLine.text, 'a\r\nc')
  // 第一行字符不能越过 `\r`（LF 坐标语义）
  assert.equal(v2.textEditsToChanges(crlf, [{ range: RANGE(0, 0, 0, 2), newText: 'x' }]).ok, false)
})

// ───────────────────────────── URI / WorkspaceEdit ─────────────────────────────

test('workspaceRelativeUri / resolveRequestUri：相对、绝对根内、根外与逃逸拒绝', () => {
  assert.equal(v2.workspaceRelativeUri('/w', 'src/a.ts'), 'src/a.ts')
  assert.equal(v2.workspaceRelativeUri('/w', './src/a.ts'), 'src/a.ts')
  assert.equal(v2.workspaceRelativeUri('/w', 'src\\a.ts'), 'src/a.ts')
  assert.equal(v2.workspaceRelativeUri('/w/', '/w/src/a.ts'), 'src/a.ts')
  assert.equal(v2.workspaceRelativeUri('C:\\w', 'C:\\w\\src\\a.ts'), 'src/a.ts')
  assert.equal(v2.workspaceRelativeUri('/w', '/other/a.ts'), undefined)
  assert.equal(v2.workspaceRelativeUri('/w', '/w'), undefined)
  assert.equal(v2.workspaceRelativeUri('/w', '../a.ts'), undefined)
  assert.equal(v2.workspaceRelativeUri('/w', 'src/../a.ts'), undefined)
  assert.equal(v2.workspaceRelativeUri('/w', 'src/./a.ts'), undefined)
  assert.equal(v2.workspaceRelativeUri('/w', 'file:///w/a.ts'), undefined)
  assert.equal(v2.workspaceRelativeUri('/w', ''), undefined)
  assert.equal(v2.resolveRequestUri('/w', 'src/a.ts', 'ignored.ts'), 'src/a.ts')
  assert.equal(v2.resolveRequestUri('/w', undefined, 'a.ts'), 'a.ts')
  assert.equal(v2.resolveRequestUri('/w', 'jdt://foo', 'A.class'), undefined)
  assert.equal(v2.isSafeRelativeUri('a/b.ts'), true)
  assert.equal(v2.isSafeRelativeUri('a//b.ts'), false)
})

test('workspaceEditForCodeMirror：生成共享 WorkspaceEdit v2，非法 URI / 编辑返回 undefined', () => {
  const edits = [{ range: RANGE(0, 0, 0, 1), newText: 'x' }]
  assert.deepEqual(v2.workspaceEditForCodeMirror('src/a.ts', edits), {
    changes: [{ uri: 'src/a.ts', edits }],
  })
  assert.deepEqual(v2.workspaceEditForCodeMirror('src/a.ts', edits, { version: 7 }), {
    changes: [{ uri: 'src/a.ts', version: 7, edits }],
  })
  assert.equal(v2.workspaceEditForCodeMirror('../a.ts', edits), undefined)
  assert.equal(v2.workspaceEditForCodeMirror('a.ts', [{ range: { start: { line: 0 } }, newText: 'x' }]), undefined)
  assert.equal(v2.workspaceEditForCodeMirror('a.ts', []).changes[0].edits.length, 0)
})

// ───────────────────────────── Feature 请求 / 降级 ─────────────────────────────

test('requestLanguageFeature：成功透传、业务失败透传、抛错 / 超时 / 无桥返回 undefined', async () => {
  const params = {
    root: '/w',
    feature: 'formatting',
    languageId: 'fake',
    request: { uri: 'a.fake', options: { tabSize: 2, insertSpaces: true } },
  }
  const calls = []
  const ok = bridgeWith({
    async requestFeature(input) {
      calls.push(input)
      return formattingResult([{ range: RANGE(0, 0, 0, 1), newText: 'x' }])
    },
  })
  const result = await v2.requestLanguageFeature(ok, params)
  assert.equal(result.ok, true)
  assert.equal(result.value[0].newText, 'x')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].timeoutMs, v2.DEFAULT_LANGUAGE_FEATURE_TIMEOUT_MS, '未给 timeoutMs 时补默认值')

  const failure = { ok: false, failure: { code: 'unsupported', message: 'no provider' } }
  assert.deepEqual(
    await v2.requestLanguageFeature(bridgeWith({ requestFeature: async () => failure }), params),
    failure,
  )
  assert.equal(
    await v2.requestLanguageFeature(
      bridgeWith({
        requestFeature: async () => {
          throw new Error('network down')
        },
      }),
      params,
    ),
    undefined,
  )
  let timeoutCalls = 0
  const never = bridgeWith({
    requestFeature: () => {
      timeoutCalls += 1
      return new Promise(() => {})
    },
  })
  const started = Date.now()
  assert.equal(await v2.requestLanguageFeature(never, { ...params, timeoutMs: 8 }), undefined)
  assert.ok(Date.now() - started < 2000, '超时应及时返回')
  assert.equal(timeoutCalls, 1)
  assert.equal(await v2.requestLanguageFeature(undefined, params), undefined)

  const invalidTimeout = []
  await v2.requestLanguageFeature(
    bridgeWith({
      requestFeature: async (input) => {
        invalidTimeout.push(input.timeoutMs)
        return formattingResult([])
      },
    }),
    { ...params, timeoutMs: -5 },
  )
  assert.equal(invalidTimeout[0], v2.DEFAULT_LANGUAGE_FEATURE_TIMEOUT_MS)
})

test('formatDocumentViaV2：成功 / 空 / 失败 / 形状非法 / 无桥 / 非法 URI 都安静降级', async () => {
  const calls = []
  const edits = [{ range: RANGE(0, 0, 0, 3), newText: 'LET' }]
  const bridge = bridgeWith({
    async requestFeature(input) {
      calls.push(input)
      return formattingResult(edits)
    },
  })
  const formatted = await v2.formatDocumentViaV2(bridge, {
    root: '/w',
    fileName: 'src/a.fake',
    languageId: 'fake',
    content: 'let\n',
    sessionId: 's1',
  })
  assert.deepEqual(formatted, edits)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], {
    root: '/w',
    sessionId: 's1',
    feature: 'formatting',
    languageId: 'fake',
    request: { uri: 'src/a.fake', options: { tabSize: 2, insertSpaces: true } },
    timeoutMs: v2.DEFAULT_LANGUAGE_FEATURE_TIMEOUT_MS,
  })
  assert.equal('document' in calls[0], false, '没有显式 document 时 content 不隐式变成 overlay')

  // 自定义选项 / 绝对路径 uri 解析成相对路径
  const customCalls = []
  await v2.formatDocumentViaV2(
    bridgeWith({
      async requestFeature(input) {
        customCalls.push(input)
        return formattingResult([])
      },
    }),
    {
      root: '/w',
      fileName: 'ignored.fake',
      uri: '/w/src/a.fake',
      languageId: 'fake',
      content: 'x',
      options: { tabSize: 4, insertSpaces: false, trimTrailingWhitespace: true },
    },
  )
  assert.deepEqual(customCalls[0].request, {
    uri: 'src/a.fake',
    options: { tabSize: 4, insertSpaces: false, trimTrailingWhitespace: true },
  })

  // 空编辑是成功结果 []；失败 / 形状非法 → undefined
  assert.deepEqual(
    await v2.formatDocumentViaV2(bridgeWith({ requestFeature: async () => formattingResult([]) }), {
      root: '/w',
      fileName: 'a.fake',
      languageId: 'fake',
      content: '',
    }),
    [],
  )
  const failure = { ok: false, failure: { code: 'unsupported', message: 'none' } }
  assert.equal(
    await v2.formatDocumentViaV2(bridgeWith({ requestFeature: async () => failure }), {
      root: '/w',
      fileName: 'a.fake',
      languageId: 'fake',
      content: '',
    }),
    undefined,
  )
  assert.equal(
    await v2.formatDocumentViaV2(bridgeWith({ requestFeature: async () => formattingResult('not-array') }), {
      root: '/w',
      fileName: 'a.fake',
      languageId: 'fake',
      content: '',
    }),
    undefined,
  )
  assert.equal(
    await v2.formatDocumentViaV2(bridgeWith({ requestFeature: async () => formattingResult([{ bogus: true }]) }), {
      root: '/w',
      fileName: 'a.fake',
      languageId: 'fake',
      content: '',
    }),
    undefined,
  )
  assert.equal(
    await v2.formatDocumentViaV2(undefined, { root: '/w', fileName: 'a.fake', languageId: 'fake', content: '' }),
    undefined,
  )
  // 非法 URI 不发请求
  let called = 0
  const spy = bridgeWith({
    async requestFeature() {
      called += 1
      return formattingResult([])
    },
  })
  assert.equal(
    await v2.formatDocumentViaV2(spy, {
      root: '/w',
      fileName: '../escape.fake',
      languageId: 'fake',
      content: '',
    }),
    undefined,
  )
  assert.equal(called, 0)
})

test('overlay 透传：formatDocumentViaV2 / codeActionsViaV2 / diagnosticsViaV2 携带当前文档；不给 document 保持旧 payload', async () => {
  const calls = []
  const bridge = bridgeWith({
    async requestFeature(input) {
      calls.push(input)
      if (input.feature === 'formatting') return formattingResult([])
      if (input.feature === 'diagnostics') return { ok: true, feature: 'diagnostics', value: [] }
      if (input.feature === 'codeActions') return { ok: true, feature: 'codeActions', value: [] }
      return undefined
    },
  })
  // 显式 document：uri 归一为解析后的请求 uri，text / version 原样发送。
  await v2.formatDocumentViaV2(bridge, {
    root: '/w',
    fileName: 'src/a.fake',
    languageId: 'fake',
    document: { uri: 'ignored.fake', text: 'buffer\n', version: 4 },
  })
  assert.deepEqual(calls.at(-1).document, { uri: 'src/a.fake', text: 'buffer\n', version: 4 })
  assert.equal(calls.at(-1).request.uri, 'src/a.fake')
  // 没有 document / content / text 时不带 document（旧 payload 不变）。
  await v2.formatDocumentViaV2(bridge, {
    root: '/w',
    fileName: 'src/a.fake',
    languageId: 'fake',
  })
  assert.equal('document' in calls.at(-1), false)

  await v2.diagnosticsViaV2(bridge, {
    root: '/w',
    fileName: 'src/a.fake',
    languageId: 'fake',
    version: 3,
    document: { uri: 'src/a.fake', text: 'diagnosed buffer\n', version: 8 },
  })
  assert.deepEqual(calls.at(-1).document, {
    uri: 'src/a.fake',
    text: 'diagnosed buffer\n',
    version: 8,
  })
  assert.deepEqual(calls.at(-1).request, { uri: 'src/a.fake', version: 3 }, 'document 不污染请求 DTO')
  await v2.diagnosticsViaV2(bridge, {
    root: '/w',
    fileName: 'src/a.fake',
    languageId: 'fake',
  })
  assert.equal('document' in calls.at(-1), false)

  const range = RANGE(0, 0, 0, 1)
  await v2.codeActionsViaV2(bridge, {
    root: '/w',
    fileName: 'src/a.fake',
    languageId: 'fake',
    range,
    document: { uri: 'src/a.fake', text: 'actions buffer\n' },
  })
  assert.deepEqual(calls.at(-1).document, { uri: 'src/a.fake', text: 'actions buffer\n' })
  await v2.codeActionsViaV2(bridge, {
    root: '/w',
    fileName: 'src/a.fake',
    languageId: 'fake',
    range,
  })
  assert.equal('document' in calls.at(-1), false)
})

test('codeActionsViaV2：DTO 归一（preferred / edit / providerId / command），请求带上 uri / range / context', async () => {
  const calls = []
  const edit = { changes: [{ uri: 'a.fake', edits: [{ range: RANGE(0, 0, 0, 1), newText: 'x' }] }] }
  const actions = [
    {
      title: 'Fix it',
      kind: 'quickfix',
      isPreferred: true,
      providerId: 'pack#linter',
      edit,
      command: { title: 'Apply', command: 'pack.apply', arguments: [1] },
      diagnostics: [{ uri: 'a.fake', range: RANGE(0, 0, 0, 1), severity: 'error', message: 'bad' }],
    },
    { title: 'Plain action', isPreferred: false },
    { title: '', isPreferred: true },
    { kind: 'quickfix' },
    { title: 'Bad edit', edit: { changes: 'nope' } },
  ]
  const bridge = bridgeWith({
    async requestFeature(input) {
      calls.push(input)
      return { ok: true, feature: 'codeActions', strategy: 'aggregate', providers: ['pack#linter'], value: actions }
    },
  })
  const diagnostics = [
    { uri: 'a.fake', range: RANGE(0, 0, 0, 1), severity: 'error', message: 'bad' },
    { bogus: true },
  ]
  const range = RANGE(0, 0, 0, 2)
  const items = await v2.codeActionsViaV2(bridge, {
    root: '/w',
    fileName: 'a.fake',
    languageId: 'fake',
    range,
    sessionId: 's1',
    diagnostics,
    only: ['quickfix'],
    triggerKind: 'automatic',
  })
  assert.equal(items.length, 3)
  assert.equal(items[0].title, 'Fix it')
  assert.equal(items[0].kind, 'quickfix')
  assert.equal(items[0].preferred, true)
  assert.equal(items[0].isPreferred, true)
  assert.equal(items[0].hasEdit, true)
  assert.equal(items[0].providerId, 'pack#linter')
  assert.deepEqual(items[0].edit, edit)
  assert.deepEqual(items[0].command, { title: 'Apply', command: 'pack.apply', arguments: [1] })
  assert.equal(items[0].diagnostics.length, 1)
  assert.equal(items[1].preferred, false)
  assert.equal(items[1].hasEdit, false)
  assert.equal(items[2].title, 'Bad edit')
  assert.equal(items[2].hasEdit, false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].feature, 'codeActions')
  assert.equal(calls[0].sessionId, 's1')
  assert.deepEqual(calls[0].request, {
    uri: 'a.fake',
    range,
    context: {
      diagnostics: [diagnostics[0]],
      triggerKind: 'automatic',
      only: ['quickfix'],
    },
  })

  // 失败 / 无桥 / 非法 range 返回 undefined
  const failure = { ok: false, failure: { code: 'provider-failed', message: 'boom' } }
  assert.equal(
    await v2.codeActionsViaV2(bridgeWith({ requestFeature: async () => failure }), {
      root: '/w',
      fileName: 'a.fake',
      languageId: 'fake',
      range,
    }),
    undefined,
  )
  assert.equal(
    await v2.codeActionsViaV2(undefined, { root: '/w', fileName: 'a.fake', languageId: 'fake', range }),
    undefined,
  )
  let called = 0
  const spy = bridgeWith({
    async requestFeature() {
      called += 1
      return { ok: true, feature: 'codeActions', value: [] }
    },
  })
  assert.equal(
    await v2.codeActionsViaV2(spy, {
      root: '/w',
      fileName: 'a.fake',
      languageId: 'fake',
      range: RANGE(1, 0, 0, 0),
    }),
    undefined,
  )
  assert.equal(called, 0)
})

test('normalizeCodeAction：单个动作的边界输入；diagnosticsViaV2 过滤非法项', async () => {
  assert.equal(v2.normalizeCodeAction(null), undefined)
  assert.equal(v2.normalizeCodeAction({ title: '   ' }), undefined)
  const onlyCommand = v2.normalizeCodeAction({ title: 'cmd', command: { title: 'Run', command: 'x.run' } })
  assert.equal(onlyCommand.hasEdit, false)
  assert.equal(onlyCommand.preferred, false)
  assert.deepEqual(onlyCommand.command, { title: 'Run', command: 'x.run' })
  assert.equal(v2.normalizeCodeAction({ title: 'bad cmd', command: { title: 'only' } }).command, undefined)

  const bridge = bridgeWith({
    requestFeature: async (input) => {
      assert.equal(input.feature, 'diagnostics')
      assert.deepEqual(input.request, { uri: 'a.fake', version: 3 })
      return {
        ok: true,
        feature: 'diagnostics',
        value: [
          { providerId: 'p#l', uri: 'a.fake', range: RANGE(0, 0, 0, 1), severity: 'warning', message: 'ok' },
          { uri: 'a.fake', message: 'missing severity' },
        ],
      }
    },
  })
  const diagnostics = await v2.diagnosticsViaV2(bridge, {
    root: '/w',
    fileName: 'a.fake',
    languageId: 'fake',
    version: 3,
  })
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0].severity, 'warning')
  assert.equal(
    await v2.diagnosticsViaV2(bridgeWith({ requestFeature: async () => ({ ok: false, failure: { code: 'x', message: 'x' } }) }), {
      root: '/w',
      fileName: 'a.fake',
      languageId: 'fake',
    }),
    undefined,
  )
})

test('shouldFormatOnSave：仅当设置开启且 provider 声明 formatting 支持', () => {
  assert.equal(v2.shouldFormatOnSave(undefined), false)
  assert.equal(v2.shouldFormatOnSave({}), false)
  assert.equal(v2.shouldFormatOnSave({ formatOnSave: true }), false)
  assert.equal(v2.shouldFormatOnSave({ supportedFeatures: ['formatting'] }), false)
  assert.equal(v2.shouldFormatOnSave({ formatOnSave: false, supportedFeatures: ['formatting'] }), false)
  assert.equal(v2.shouldFormatOnSave({ formatOnSave: true, supportedFeatures: ['hover'] }), false)
  assert.equal(v2.shouldFormatOnSave({ formatOnSave: true, supportedFeatures: ['formatting'] }), true)
  assert.equal(v2.shouldFormatOnSave({ formatOnSave: true, supportsFormatting: true }), true)
  assert.equal(v2.shouldFormatOnSave({ formatOnSaveEnabled: true, formatting: true }), true)
  assert.equal(v2.shouldFormatOnSave({ formatOnSaveEnabled: false, formatting: true }), false)
})

// ───────────────────────────── HTTP 桥 / 全局安装 ─────────────────────────────

test('HTTP 桥：POST 到 /devtools-languages/*，头 / Body / 返回值；非 2xx / 抛错 / 坏 JSON 返回 undefined', async () => {
  const requests = []
  let response = { ok: true, json: async () => ({ ok: true, feature: 'formatting', value: [] }) }
  const fetchImpl = async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body) })
    return response
  }
  const bridge = v2.createHttpLanguageFeatureBridge({ fetchImpl, baseUrl: 'http://host/' })
  const result = await bridge.requestFeature({
    root: '/w',
    sessionId: 's1',
    feature: 'formatting',
    version: 1,
    languageId: 'fake',
    request: { uri: 'a.fake', options: { tabSize: 2, insertSpaces: true } },
    document: { uri: 'a.fake', text: 'unsaved ✓\n', version: 12 },
    timeoutMs: 123,
  })
  assert.equal(result.ok, true)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'http://host/devtools-languages/feature')
  assert.equal(requests[0].init.method, 'POST')
  assert.equal(requests[0].init.credentials, 'same-origin')
  assert.equal(requests[0].init.cache, 'no-store')
  assert.equal(requests[0].init.headers['content-type'], 'application/json')
  assert.equal(requests[0].init.headers.accept, 'application/json')
  assert.deepEqual(requests[0].body, {
    root: '/w',
    sessionId: 's1',
    feature: 'formatting',
    version: 1,
    languageId: 'fake',
    request: { uri: 'a.fake', options: { tabSize: 2, insertSpaces: true } },
    document: { uri: 'a.fake', text: 'unsaved ✓\n', version: 12 },
    timeoutMs: 123,
  })
  // 没有 document 时不写该字段（旧 payload 不变）。
  await bridge.requestFeature({
    root: '/w',
    feature: 'formatting',
    languageId: 'fake',
    request: { uri: 'a.fake', options: { tabSize: 2, insertSpaces: true } },
  })
  assert.equal('document' in requests.at(-1).body, false)

  const edit = { changes: [{ uri: 'a.txt', edits: [{ range: RANGE(0, 0, 0, 1), newText: 'x' }] }] }
  response = { ok: true, json: async () => ({ ok: true, token: 't1', preview: { ok: true, issues: [], files: [], affected: [] } }) }
  const applied = await bridge.applyWorkspaceEdit({ root: '/w', sessionId: 's1', edit })
  assert.equal(applied.token, 't1')
  assert.equal(requests.at(-1).url, 'http://host/devtools-languages/workspace-edit')
  assert.deepEqual(requests.at(-1).body, { action: 'apply', root: '/w', sessionId: 's1', edit })

  response = { ok: true, json: async () => ({ ok: true, issues: [], files: [], affected: [] }) }
  await bridge.previewWorkspaceEdit({ root: '/w', edit })
  assert.deepEqual(requests.at(-1).body, { action: 'preview', root: '/w', edit })

  response = { ok: true, json: async () => ({ ok: true, issues: [] }) }
  await bridge.revertWorkspaceEdit({ root: '/w', sessionId: 's1', token: 't1' })
  assert.deepEqual(requests.at(-1).body, { action: 'revert', root: '/w', sessionId: 's1', token: 't1' })

  // 非 2xx → undefined
  response = { ok: false, json: async () => ({ ok: false, error: 'forbidden' }) }
  assert.equal(await bridge.requestFeature({ root: '/w', feature: 'formatting', languageId: 'fake', request: {} }), undefined)

  // fetch 抛错 / json 解析失败 → undefined
  const throwing = v2.createHttpLanguageFeatureBridge({
    fetchImpl: async () => {
      throw new Error('offline')
    },
  })
  assert.equal(await throwing.requestFeature({ root: '/w', feature: 'formatting', languageId: 'fake', request: {} }), undefined)
  const badJson = v2.createHttpLanguageFeatureBridge({
    fetchImpl: async () => ({ ok: true, json: async () => JSON.parse('{bad') }),
  })
  assert.equal(await badJson.previewWorkspaceEdit({ root: '/w', edit }), undefined)
})

test('全局桥：安装 / 会话作用域注入 / 卸载只清自己那一份', async () => {
  v2.uninstallV2FeatureBridge()
  const calls = []
  const base = bridgeWith({
    async requestFeature(input) {
      calls.push(input)
      return formattingResult([])
    },
  })
  assert.equal(v2.currentV2FeatureBridge(), undefined)
  const uninstall = v2.installV2FeatureBridge(base)
  assert.equal(v2.currentV2FeatureBridge(), base)
  const scoped = v2.v2FeatureBridgeForSession('session-a')
  assert.ok(scoped !== undefined)
  assert.equal(v2.v2FeatureBridgeForSession(undefined), undefined)
  assert.equal(v2.v2FeatureBridgeForSession(''), undefined)
  await scoped.requestFeature({
    root: '/w',
    sessionId: 'spoofed',
    feature: 'formatting',
    languageId: 'fake',
    request: {},
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 'session-a', '会话作用域必须覆盖调用方传入的 sessionId')

  // 安装新的桥后，旧卸载函数不应清掉新桥
  const next = bridgeWith({ requestFeature: async () => formattingResult([]) })
  const uninstallOld = uninstall
  const uninstallNext = v2.installV2FeatureBridge(next)
  uninstallOld()
  assert.equal(v2.currentV2FeatureBridge(), next)
  uninstallNext()
  assert.equal(v2.currentV2FeatureBridge(), undefined)
  v2.installV2FeatureBridge(base)
  v2.uninstallV2FeatureBridge()
  assert.equal(v2.currentV2FeatureBridge(), undefined)
})

// ───────────────────────────── 编辑器应用（假 view） ─────────────────────────────

test('applyWorkspaceEditToCodeMirror：单文档 dispatch + userEvent；多文档 / 资源操作 / 越界拒绝', () => {
  const view = fakeView('alpha beta\n')
  const edit = { changes: [{ uri: 'a.txt', edits: [{ range: RANGE(0, 0, 0, 5), newText: 'ALPHA' }] }] }
  const applied = v2.applyWorkspaceEditToCodeMirror(view, edit)
  assert.equal(applied.ok, true)
  assert.equal(applied.changes.length, 1)
  assert.equal(view.text, 'ALPHA beta\n')
  assert.equal(view.dispatches.length, 1)
  assert.equal(view.dispatches[0].userEvent, 'input.format')

  // 无 uri 且多个文档 → 拒绝，不 dispatch
  const before = view.dispatches.length
  const multi = {
    changes: [
      { uri: 'a.txt', edits: [{ range: RANGE(0, 0, 0, 1), newText: 'x' }] },
      { uri: 'b.txt', edits: [{ range: RANGE(0, 0, 0, 1), newText: 'y' }] },
    ],
  }
  assert.equal(v2.applyWorkspaceEditToCodeMirror(view, multi).ok, false)
  assert.equal(v2.applyWorkspaceEditToCodeMirror(view, multi, 'a.txt').ok, false)
  assert.equal(view.dispatches.length, before)

  // 资源操作必须走宿主
  const withResource = {
    changes: [{ uri: 'a.txt', edits: [{ range: RANGE(0, 0, 0, 1), newText: 'x' }] }],
    resourceOperations: [{ kind: 'create', uri: 'new.txt' }],
  }
  assert.equal(v2.applyWorkspaceEditToCodeMirror(view, withResource).ok, false)
  assert.equal(view.dispatches.length, before)

  // 越界整体拒绝
  const bad = { changes: [{ uri: 'a.txt', edits: [{ range: RANGE(9, 0, 9, 1), newText: 'x' }] }] }
  assert.equal(v2.applyWorkspaceEditToCodeMirror(view, bad).ok, false)
  assert.equal(view.text, 'ALPHA beta\n')
  assert.equal(view.dispatches.length, before)
})

test('formatEditorInPlace：成功 dispatch TextEdit；空 / 失败 / 只读 / 越界不改文档', async () => {
  const edits = [
    { range: RANGE(0, 0, 0, 3), newText: 'LET' },
    { range: RANGE(1, 0, 1, 1), newText: 'A' },
  ]
  const formatCalls = []
  const okBridge = bridgeWith({
    requestFeature: async (input) => {
      formatCalls.push(input)
      return formattingResult(edits)
    },
  })
  const view = fakeView('let x\nb\n')
  const outcome = await v2.formatEditorInPlace(view, {
    bridge: okBridge,
    root: '/w',
    fileName: 'a.fake',
    languageId: 'fake',
    options: { tabSize: 4, insertSpaces: false },
  })
  assert.equal(outcome, 'formatted')
  assert.equal(view.text, 'LET x\nA\n')
  assert.equal(view.dispatches[0].userEvent, 'input.format')
  assert.deepEqual(formatCalls[0].document, { uri: 'a.fake', text: 'let x\nb\n' }, '当前编辑器文本作为 overlay')

  const emptyView = fakeView('x')
  assert.equal(
    await v2.formatEditorInPlace(emptyView, {
      bridge: bridgeWith({ requestFeature: async () => formattingResult([]) }),
      root: '/w',
      fileName: 'a.fake',
      languageId: 'fake',
    }),
    'unchanged',
  )
  assert.equal(emptyView.dispatches.length, 0)

  const failedView = fakeView('x')
  assert.equal(
    await v2.formatEditorInPlace(failedView, {
      bridge: bridgeWith({
        requestFeature: async () => ({ ok: false, failure: { code: 'unsupported', message: 'none' } }),
      }),
      root: '/w',
      fileName: 'a.fake',
      languageId: 'fake',
    }),
    'unavailable',
  )
  assert.equal(failedView.dispatches.length, 0)

  const readOnlyView = fakeView('x', { readOnly: true })
  let called = 0
  assert.equal(
    await v2.formatEditorInPlace(readOnlyView, {
      bridge: bridgeWith({
        requestFeature: async () => {
          called += 1
          return formattingResult(edits)
        },
      }),
      root: '/w',
      fileName: 'a.fake',
      languageId: 'fake',
    }),
    'unavailable',
  )
  assert.equal(called, 0)
  assert.equal(readOnlyView.dispatches.length, 0)

  // 返回的编辑越界：failed + 不 dispatch（整组拒绝）
  const outOfBoundsView = fakeView('abc')
  assert.equal(
    await v2.formatEditorInPlace(outOfBoundsView, {
      bridge: bridgeWith({
        requestFeature: async () =>
          formattingResult([{ range: RANGE(5, 0, 5, 1), newText: 'x' }]),
      }),
      root: '/w',
      fileName: 'a.fake',
      languageId: 'fake',
    }),
    'failed',
  )
  assert.equal(outOfBoundsView.dispatches.length, 0)
  assert.equal(outOfBoundsView.text, 'abc')
})

test('openV2CodeActions：只读 / 无桥返回 unavailable；无可用动作返回 empty（不触 DOM 菜单）', async () => {
  const params = {
    root: '/w',
    fileName: 'a.fake',
    languageId: 'fake',
    sessionId: 's1',
  }
  const readOnlyView = fakeView('x', { readOnly: true })
  assert.equal(
    await v2.openV2CodeActions(readOnlyView, { ...params, bridge: bridgeWith() }),
    'unavailable',
  )
  const normalView = fakeView('x')
  assert.equal(await v2.openV2CodeActions(normalView, { ...params, bridge: undefined }), 'unavailable')

  const noActionsBridge = bridgeWith({
    async requestFeature(input) {
      if (input.feature === 'diagnostics') return { ok: false, failure: { code: 'unsupported', message: 'none' } }
      assert.equal(input.feature, 'codeActions')
      return { ok: true, feature: 'codeActions', value: [] }
    },
  })
  assert.equal(await v2.openV2CodeActions(normalView, { ...params, bridge: noActionsBridge }), 'empty')
})

test('codeActionSelectabilityOf：编辑动作可选；command 必须有执行器且已知命令；空动作不可选', () => {
  const edit = { changes: [] }
  const editOnly = v2.normalizeCodeAction({ title: 'Edit', edit })
  const commandOnly = v2.normalizeCodeAction({
    title: 'Run',
    command: { title: 'Run', command: 'x.run', arguments: [1, 'two'] },
  })
  const both = v2.normalizeCodeAction({
    title: 'Edit and run',
    edit,
    command: { title: 'Run', command: 'x.run' },
  })
  const empty = v2.normalizeCodeAction({ title: 'Nothing' })

  assert.deepEqual(v2.codeActionSelectabilityOf(empty), {
    selectable: false,
    mode: 'none',
    reason: 'empty',
    message: 'This code action has no edit or command',
  })
  assert.deepEqual(v2.codeActionSelectabilityOf(editOnly), { selectable: true, mode: 'edit' })

  const noExecutor = v2.codeActionSelectabilityOf(commandOnly)
  assert.equal(noExecutor.selectable, false)
  assert.equal(noExecutor.mode, 'command')
  assert.equal(noExecutor.reason, 'no-executor')
  assert.match(noExecutor.message, /x\.run/u)

  const withExecutor = { executeCommand: () => true }
  assert.deepEqual(v2.codeActionSelectabilityOf(commandOnly, withExecutor), {
    selectable: true,
    mode: 'command',
  })
  const unknown = v2.codeActionSelectabilityOf(commandOnly, {
    ...withExecutor,
    canExecuteCommand: () => false,
  })
  assert.equal(unknown.selectable, false)
  assert.equal(unknown.reason, 'unknown-command')
  assert.match(unknown.message, /x\.run/u)

  // canExecuteCommand 收到原样的 id / arguments，且抛错按未知命令处理。
  const queries = []
  assert.equal(
    v2.codeActionSelectabilityOf(commandOnly, {
      ...withExecutor,
      canExecuteCommand: (id, args) => {
        queries.push([id, args])
        return true
      },
    }).selectable,
    true,
  )
  assert.deepEqual(queries, [['x.run', [1, 'two']]])
  assert.equal(
    v2.codeActionSelectabilityOf(commandOnly, {
      ...withExecutor,
      canExecuteCommand: () => {
        throw new Error('bad lookup')
      },
    }).reason,
    'unknown-command',
  )
  // edit+command 缺执行器同样不可选（不能只应用一半 edit）。
  assert.equal(v2.codeActionSelectabilityOf(both).selectable, false)
  assert.equal(v2.codeActionSelectabilityOf(both).mode, 'edit+command')
  assert.equal(v2.codeActionSelectabilityOf(both, withExecutor).selectable, true)
})

test('runCodeAction：command-only 收到原样 id/args；edit+command 先 edit 后 command；edit 失败不执行 command；未知/缺席无副作用', async () => {
  const edit = { changes: [{ uri: 'a.fake', edits: [{ range: RANGE(0, 0, 0, 1), newText: 'X' }] }] }
  const args = [1, { nested: { ok: true } }, 'two']
  const commandOnly = v2.normalizeCodeAction({
    title: 'Run',
    command: { title: 'Run', command: 'x.run', arguments: args },
  })
  const both = v2.normalizeCodeAction({
    title: 'Both',
    edit,
    command: { title: 'Run', command: 'x.run', arguments: ['a'] },
  })

  const seen = []
  const commandResult = await v2.runCodeAction(commandOnly, {
    executeCommand: (id, received) => {
      seen.push([id, received])
      return true
    },
  })
  assert.deepEqual(commandResult, {
    ok: true,
    action: commandOnly,
    appliedEdit: false,
    executedCommand: true,
    rolledBack: false,
  })
  assert.equal(seen.length, 1)
  assert.equal(seen[0][0], 'x.run')
  assert.strictEqual(seen[0][1], args, 'arguments 原样传入（同一数组引用）')

  // edit 成功 → command；顺序明确。
  const timeline = []
  const bothResult = await v2.runCodeAction(both, {
    applyEdit: async (receivedEdit) => {
      timeline.push('edit')
      assert.deepEqual(receivedEdit, edit)
      return true
    },
    executeCommand: async (id, received) => {
      timeline.push(`command:${id}:${received.join(',')}`)
      return true
    },
  })
  assert.deepEqual(timeline, ['edit', 'command:x.run:a'])
  assert.equal(bothResult.ok, true)
  assert.equal(bothResult.appliedEdit, true)
  assert.equal(bothResult.executedCommand, true)

  // edit 返回 false / 抛错：不执行 command。
  const failedTimeline = []
  const editFailed = await v2.runCodeAction(both, {
    applyEdit: () => {
      failedTimeline.push('edit')
      return false
    },
    executeCommand: () => {
      failedTimeline.push('command')
      return true
    },
  })
  assert.deepEqual(failedTimeline, ['edit'])
  assert.equal(editFailed.ok, false)
  assert.equal(editFailed.stage, 'edit')
  assert.equal(editFailed.appliedEdit, false)
  assert.equal(editFailed.executedCommand, false)

  let commandCalls = 0
  const editThrew = await v2.runCodeAction(both, {
    applyEdit: () => {
      throw new Error('apply exploded')
    },
    executeCommand: () => {
      commandCalls += 1
      return true
    },
  })
  assert.equal(commandCalls, 0)
  assert.equal(editThrew.ok, false)
  assert.equal(editThrew.stage, 'edit')
  assert.match(editThrew.message, /apply exploded/u)

  // edit 成功但 command 失败：stage command、appliedEdit true；提供 revertEdit 时调用回滚。
  let reverted = 0
  const commandFailed = await v2.runCodeAction(both, {
    applyEdit: () => true,
    executeCommand: () => false,
    revertEdit: () => {
      reverted += 1
      return true
    },
  })
  assert.equal(commandFailed.ok, false)
  assert.equal(commandFailed.stage, 'command')
  assert.equal(commandFailed.appliedEdit, true)
  assert.equal(commandFailed.executedCommand, false)
  assert.equal(commandFailed.rolledBack, true)
  assert.equal(reverted, 1)
  assert.match(commandFailed.message, /x\.run/u)
  assert.match(commandFailed.message, /rolled back/u)

  const commandThrew = await v2.runCodeAction(commandOnly, {
    executeCommand: () => {
      throw new Error('command exploded')
    },
  })
  assert.equal(commandThrew.ok, false)
  assert.equal(commandThrew.stage, 'command')
  assert.match(commandThrew.message, /command exploded/u)

  // 执行器缺席 / 命令未知：预检失败，edit 与 command 都不应产生副作用。
  let sideEffects = 0
  const noExecutor = await v2.runCodeAction(both, {
    applyEdit: () => {
      sideEffects += 1
      return true
    },
  })
  assert.equal(noExecutor.ok, false)
  assert.equal(noExecutor.stage, 'command')
  assert.equal(noExecutor.appliedEdit, false)
  assert.equal(sideEffects, 0)
  const unknown = await v2.runCodeAction(both, {
    applyEdit: () => {
      sideEffects += 1
      return true
    },
    executeCommand: () => {
      sideEffects += 1
      return true
    },
    canExecuteCommand: () => false,
  })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.stage, 'command')
  assert.equal(sideEffects, 0)

  // 无 edit 无 command。
  const empty = await v2.runCodeAction(v2.normalizeCodeAction({ title: 'Nothing' }))
  assert.equal(empty.ok, false)
  assert.equal(empty.stage, 'empty')
  assert.equal(empty.appliedEdit, false)
  assert.equal(empty.executedCommand, false)
})

test('openV2CodeActions 菜单：command-only 可执行；资源操作先走宿主 apply 再 command；未知命令禁用并带原因；请求带 overlay', async () => {
  const previousDocument = globalThis.document
  const created = []
  const createElement = (tag) => {
    const listeners = new Map()
    const element = {
      tagName: String(tag).toUpperCase(),
      style: {},
      dataset: {},
      attributes: {},
      children: [],
      disabled: false,
      textContent: '',
      title: '',
      className: '',
      setAttribute(name, value) {
        element.attributes[name] = String(value)
      },
      addEventListener(name, handler) {
        const list = listeners.get(name) ?? []
        list.push(handler)
        listeners.set(name, list)
      },
      removeEventListener() {},
      append(...nodes) {
        element.children.push(...nodes)
      },
      remove() {},
      contains(target) {
        return target === element || element.children.some((child) => child === target || child.contains?.(target))
      },
      focus() {},
      click() {
        for (const handler of listeners.get('click') ?? []) {
          handler({
            target: element,
            preventDefault() {},
            stopPropagation() {},
          })
        }
      },
    }
    created.push(element)
    return element
  }
  globalThis.document = { createElement, activeElement: null }
  try {
    const createdEdit = {
      changes: [],
      resourceOperations: [{ kind: 'create', uri: 'generated/action.fake' }],
    }
    const actions = [
      { title: 'Command only', command: { title: 'Run', command: 'x.run', arguments: [1, 'two'] } },
      {
        title: 'Edit then command',
        edit: createdEdit,
        command: { title: 'After', command: 'x.after', arguments: ['arg'] },
      },
      { title: 'Unknown command', command: { title: 'Nope', command: 'x.unknown' } },
    ]
    const calls = []
    const timeline = []
    const bridge = bridgeWith({
      async requestFeature(input) {
        calls.push(input)
        if (input.feature === 'diagnostics') return { ok: true, feature: 'diagnostics', value: [] }
        assert.equal(input.feature, 'codeActions')
        return { ok: true, feature: 'codeActions', value: actions }
      },
      async applyWorkspaceEdit(params) {
        timeline.push('apply')
        calls.push({ hostApply: params })
        return {
          ok: true,
          token: 'token-1',
          preview: { ok: true, issues: [], files: [], affected: [] },
        }
      },
    })
    const view = fakeView('alpha\n')
    const outcome = await v2.openV2CodeActions(view, {
      bridge,
      root: '/w',
      fileName: 'a.fake',
      languageId: 'fake',
      uri: 'a.fake',
      sessionId: 's1',
      executeCommand: async (id, args) => {
        timeline.push(`command:${id}:${args.join(',')}`)
        return true
      },
      canExecuteCommand: (id) => id !== 'x.unknown',
    })
    assert.equal(outcome, 'shown')
    const diagnosticsCall = calls.find((call) => call.feature === 'diagnostics')
    const actionsCall = calls.find((call) => call.feature === 'codeActions')
    assert.deepEqual(diagnosticsCall.document, { uri: 'a.fake', text: 'alpha\n' })
    assert.deepEqual(actionsCall.document, { uri: 'a.fake', text: 'alpha\n' })

    const buttons = created.filter((element) => element.tagName === 'BUTTON')
    assert.equal(buttons.length, 3)
    assert.equal(buttons[0].disabled, false)
    assert.equal(buttons[1].disabled, false)
    assert.equal(buttons[2].disabled, true, '未知命令必须禁用')
    assert.equal(buttons[2].dataset.v2CodeActionDisabled, 'unknown-command')
    assert.match(buttons[2].title, /x\.unknown/u)
    assert.match(buttons[2].attributes['aria-label'], /x\.unknown/u)

    // command-only：点击后收到原样 id / args。
    buttons[0].click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(timeline, ['command:x.run:1,two'])

    // edit（资源操作）走宿主 apply → 成功后才执行 command。
    timeline.length = 0
    buttons[1].click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(timeline, ['apply', 'command:x.after:arg'])
    const hostApply = calls.find((call) => call.hostApply !== undefined)
    assert.deepEqual(hostApply.hostApply.edit, createdEdit)
  } finally {
    globalThis.document = previousDocument
  }
})

test('refreshEditorsFromPreview：只回填已挂载的 modify 文件，其他类型 / 未挂载忽略', () => {
  const sessionId = 'session-refresh'
  const view = fakeView('old text\n')
  const unregister = buffers.registerEditorBuffer(sessionId, 'a.txt', view)
  try {
    const preview = {
      ok: true,
      issues: [],
      affected: ['a.txt', 'new.txt', 'gone.txt'],
      files: [
        { uri: 'a.txt', kind: 'modify', before: 'old text\n', after: 'new text\n' },
        { uri: 'new.txt', kind: 'create', after: '' },
        { uri: 'gone.txt', kind: 'delete', before: 'x' },
        { uri: 'other.txt', kind: 'modify', before: 'x', after: 'y' },
      ],
    }
    const count = v2.refreshEditorsFromPreview(sessionId, preview)
    assert.equal(count, 1)
    assert.equal(view.text, 'new text\n')
    assert.equal(view.dispatches.length, 1)
    assert.equal(view.dispatches[0].userEvent, 'input.v2WorkspaceEdit')
    // 已一致时不重复 dispatch
    assert.equal(v2.refreshEditorsFromPreview(sessionId, preview), 0)
    assert.equal(v2.refreshEditorsFromPreview(undefined, preview), 0)
    assert.equal(v2.refreshEditorsFromPreview(sessionId, undefined), 0)
  } finally {
    unregister()
  }
})

test('v2FeatureKeymap：可装入 EditorState（不抛）；selectionRangeOf / rangeOfOffsets 映射正确', () => {
  const extension = v2.v2FeatureKeymap({ format: () => true, codeActions: () => true })
  const state = EditorState.create({ doc: 'one\ntwo\n', extensions: [extension] })
  assert.equal(state.doc.lines, 3)
  assert.deepEqual(v2.rangeOfOffsets('one\ntwo\n', 4, 6), RANGE(1, 0, 1, 2))
  assert.deepEqual(v2.rangeOfOffsets('one\ntwo\n', 6, 4), RANGE(1, 0, 1, 2))
  assert.deepEqual(v2.offsetToPosition('a\nbb', 4), { line: 1, character: 2 })
  assert.deepEqual(v2.offsetToPosition('a\nbb', 999), { line: 1, character: 2 })
  const view = fakeView('one\ntwo\n', { selection: { from: 4, to: 6 } })
  assert.deepEqual(v2.selectionRangeOf(view), RANGE(1, 0, 1, 2))
})
