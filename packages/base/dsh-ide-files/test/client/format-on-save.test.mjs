// 保存时格式化（`editor/format-on-save.ts` + `view/document.ts` 接线）。
//
// 验收口径：
// 1. 开关默认关闭（localStorage 键 `dsh-devtools:files:format-on-save:v1`），读写一致；
// 2. 开关打开且会话 / 桥 / v2 语言 / 根齐全时，保存前请求 v2 `formatting`，
//    把 TextEdit[] 应用到**当前文本**；失败 / 超时 / 无 provider / 空结果 / 桥缺席 /
//    非 v2 文件一律回退原文（保存本身永不因格式化失败）；
// 3. 格式化结果只在「用户等待期间没有继续输入」时被接受（竞态判定）；
// 4. document.ts 保存链路：格式化请求在 writeFile 之前且只写一次盘。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { afterEach } from 'node:test'
import { installDom } from './dom.mjs'
import { fakeBridge, memoryStorage, range } from './v2-test-helpers.mjs'

installDom()

const f = await import('../../.scratch/client/client/editor/format-on-save.js')
const v2 = await import('../../.scratch/client/client/editor/v2-features.js')
const contextModule = await import('../../.scratch/client/client/editor/v2-context.js')
const languages = await import('../../.scratch/client/client/editor/languages.js')

const R = range
const formattingResult = (edits) => ({ ok: true, feature: 'formatting', value: edits })

afterEach(() => {
  f.writeFormatOnSave(false)
  languages.setEditorLanguageRegistry(undefined)
})

/** 一条保存上下文（测试注入用）。 */
function contextOf(bridge, overrides = {}) {
  return {
    bridge,
    root: '/w',
    languageId: 'probe',
    fileName: 'a.probe',
    uri: 'src/a.probe',
    ...overrides,
  }
}

// ───────────────────────────── 开关存储 ─────────────────────────────

test('★ 保存时格式化开关默认关闭；键读写一致；禁用时移除键', () => {
  assert.equal(f.FORMAT_ON_SAVE_KEY, 'dsh-devtools:files:format-on-save:v1')
  assert.equal(f.SAVE_FORMAT_TIMEOUT_MS, 2000)
  const storage = memoryStorage()
  assert.equal(f.readFormatOnSave(storage), false, '未写过的键默认关闭')
  assert.equal(f.readFormatOnSave(memoryStorage({ [f.FORMAT_ON_SAVE_KEY]: '0' })), false, '只认 1')
  f.writeFormatOnSave(true, storage)
  assert.equal(storage.getItem(f.FORMAT_ON_SAVE_KEY), '1')
  assert.equal(f.readFormatOnSave(storage), true)
  f.writeFormatOnSave(false, storage)
  assert.equal(storage.getItem(f.FORMAT_ON_SAVE_KEY), null, '关闭时删除键而不是写 0')
  assert.equal(f.readFormatOnSave(storage), false)
  // 没有存储 / 存储抛错 → 默认关闭 / 不抛
  assert.equal(f.readFormatOnSave(null), false)
  f.writeFormatOnSave(true, null)
  assert.equal(
    f.readFormatOnSave({
      getItem() {
        throw new Error('denied')
      },
      setItem() {},
      removeItem() {},
    }),
    false,
  )
  assert.doesNotThrow(() =>
    f.writeFormatOnSave(true, {
      getItem: () => null,
      setItem() {
        throw new Error('quota')
      },
      removeItem() {},
    }),
  )
})

test('默认存储（localStorage）走同一个键：默认关闭 → 打开 → 关闭', () => {
  f.writeFormatOnSave(false)
  assert.equal(f.readFormatOnSave(), false)
  f.writeFormatOnSave(true)
  assert.equal(globalThis.localStorage.getItem(f.FORMAT_ON_SAVE_KEY), '1')
  assert.equal(f.readFormatOnSave(), true)
  f.writeFormatOnSave(false)
  assert.equal(f.readFormatOnSave(), false)
})

test('formatOnSaveSettings：关闭 → 双 false；打开 → 允许尝试 + 能力位为真', () => {
  const storage = memoryStorage()
  const off = f.formatOnSaveSettings(storage)
  assert.deepEqual(off, { formatOnSave: false, supportsFormatting: false })
  assert.equal(v2.shouldFormatOnSave(off), false)
  f.writeFormatOnSave(true, storage)
  const on = f.formatOnSaveSettings(storage)
  assert.deepEqual(on, { formatOnSave: true, supportsFormatting: true })
  assert.equal(v2.shouldFormatOnSave(on), true)
  // supportsFormatting 单独为真不够：必须有 formatOnSave
  assert.equal(v2.shouldFormatOnSave({ supportsFormatting: true }), false)
  assert.equal(v2.shouldFormatOnSave(undefined), false)
})

// ───────────────────────────── formatBeforeSave ─────────────────────────────

test('★ formatBeforeSave：关闭 / 无桥 / 非法 URI 都不发请求', async () => {
  const { bridge, calls } = fakeBridge(async () => formattingResult([]))
  const base = {
    bridge,
    root: '/w',
    fileName: 'a.probe',
    languageId: 'probe',
    text: 'x=1\n',
    settings: { formatOnSave: true, supportsFormatting: true },
  }
  for (const settings of [
    undefined,
    { formatOnSave: false, supportsFormatting: true },
    { formatOnSave: true, supportsFormatting: false },
    { formatOnSave: true },
  ]) {
    const result = await f.formatBeforeSave({ ...base, settings })
    assert.deepEqual(result, { text: 'x=1\n', formatted: false, requested: false, outcome: 'skipped' })
  }
  const noBridge = await f.formatBeforeSave({ ...base, bridge: undefined })
  assert.deepEqual(noBridge, { text: 'x=1\n', formatted: false, requested: false, outcome: 'skipped' })
  for (const bad of [{ uri: '../escape' }, { uri: '/outside/x.probe' }, { fileName: '../x.probe', uri: undefined }]) {
    const result = await f.formatBeforeSave({ ...base, ...bad })
    assert.equal(result.outcome, 'invalid', JSON.stringify(bad))
    assert.equal(result.text, 'x=1\n')
    assert.equal(result.formatted, false)
  }
  assert.equal(calls.length, 0, '跳过 / 非法上下文不能打网络')
})

test('★ formatBeforeSave：成功请求 formatting，多编辑正确应用且 DTO 正确', async () => {
  const { bridge, calls } = fakeBridge(async () =>
    formattingResult([
      { range: R(1, 1, 1, 2), newText: ' = ' },
      { range: R(0, 1, 0, 2), newText: ' = ' },
    ]),
  )
  const result = await f.formatBeforeSave({
    bridge,
    root: '/w',
    fileName: 'a.probe',
    languageId: 'probe',
    text: 'x=1\ny=2',
    uri: 'src/a.probe',
    sessionId: 's-1',
    settings: { formatOnSave: true, supportsFormatting: true },
  })
  assert.deepEqual(result, {
    text: 'x = 1\ny = 2',
    formatted: true,
    requested: true,
    outcome: 'formatted',
  })
  assert.equal(calls.length, 1)
  const params = calls[0]
  assert.equal(params.feature, 'formatting')
  assert.equal(params.languageId, 'probe')
  assert.equal(params.root, '/w')
  assert.equal(params.sessionId, 's-1')
  assert.deepEqual(params.request, {
    uri: 'src/a.probe',
    options: { tabSize: 2, insertSpaces: true },
  })
  assert.deepEqual(
    params.document,
    { uri: 'src/a.probe', text: 'x=1\ny=2' },
    '保存时格式化把 snapshot 文本作为 overlay 发送',
  )
  assert.equal(params.timeoutMs, f.SAVE_FORMAT_TIMEOUT_MS, '保存链路默认用较短的 2s 超时')
  assert.equal('content' in params.request, false, 'FormatRequest 契约目前没有 content 字段')

  // 自定义格式化选项 / 超时原样透传
  const custom = fakeBridge(async () => formattingResult([]))
  await f.formatBeforeSave({
    bridge: custom.bridge,
    root: '/w',
    fileName: 'a.probe',
    languageId: 'probe',
    text: 'x',
    uri: 'src/a.probe',
    settings: { formatOnSave: true, supportsFormatting: true },
    options: { tabSize: 4, insertSpaces: false },
    timeoutMs: 123,
  })
  assert.deepEqual(custom.calls[0].request.options, { tabSize: 4, insertSpaces: false })
  assert.deepEqual(custom.calls[0].document, { uri: 'src/a.probe', text: 'x' })
  assert.equal(custom.calls[0].timeoutMs, 123)
})

test('formatBeforeSave：空编辑 / 未改文本 = unchanged；失败 / 非法 / 越界 / 重叠 = failed 且原文', async () => {
  const base = {
    root: '/w',
    fileName: 'a.probe',
    languageId: 'probe',
    text: 'x=1\n',
    settings: { formatOnSave: true, supportsFormatting: true },
  }
  const cases = [
    ['空编辑', formattingResult([]), 'unchanged', []],
    ['编辑不改文本', formattingResult([{ range: R(0, 0, 0, 1), newText: 'x' }]), 'unchanged', []],
    ['业务失败', { ok: false, failure: { code: 'unsupported', message: 'none' } }, 'failed', []],
    ['值形状非法', { ok: true, feature: 'formatting', value: 'nope' }, 'failed', []],
    ['编辑非法', formattingResult([{ range: 'bad', newText: 'x' }]), 'failed', []],
    ['越界', formattingResult([{ range: R(9, 0, 9, 1), newText: 'x' }]), 'failed', []],
    [
      '重叠',
      formattingResult([
        { range: R(0, 0, 0, 2), newText: 'A' },
        { range: R(0, 1, 0, 3), newText: 'B' },
      ]),
      'failed',
      [],
    ],
  ]
  for (const [name, response, outcome, extra] of cases) {
    const { bridge } = fakeBridge(async () => response)
    const result = await f.formatBeforeSave({ ...base, ...Object.fromEntries(extra), bridge })
    assert.equal(result.outcome, outcome, name)
    assert.equal(result.text, base.text, `${name} 必须回退原文`)
    assert.equal(result.formatted, false, name)
    assert.equal(result.requested, true, `${name} 确实请求过`)
  }
})

test('formatBeforeSave：桥抛错 / 超时都安静回退原文', async () => {
  const base = {
    root: '/w',
    fileName: 'a.probe',
    languageId: 'probe',
    text: 'x=1\n',
    settings: { formatOnSave: true, supportsFormatting: true },
  }
  const throwing = fakeBridge(async () => {
    throw new Error('socket closed')
  })
  const fromThrow = await f.formatBeforeSave({ ...base, bridge: throwing.bridge })
  assert.deepEqual(fromThrow, { text: 'x=1\n', formatted: false, requested: true, outcome: 'failed' })

  const hanging = fakeBridge(() => new Promise(() => {}))
  const started = Date.now()
  const timedOut = await f.formatBeforeSave({ ...base, bridge: hanging.bridge, timeoutMs: 10 })
  assert.deepEqual(timedOut, { text: 'x=1\n', formatted: false, requested: true, outcome: 'failed' })
  assert.ok(Date.now() - started < 1000, '必须按 timeoutMs 及时返回，不能挂住保存')
  assert.equal(hanging.calls.length, 1)
})

// ───────────────────────────── formatTextBeforeSave ─────────────────────────────

test('★ formatTextBeforeSave：关闭时不解析上下文；session 缺席 / 上下文缺席都跳过', async () => {
  let resolveCalls = 0
  const resolveContext = async () => {
    resolveCalls += 1
    return contextOf(fakeBridge(async () => formattingResult([])).bridge)
  }
  const disabled = await f.formatTextBeforeSave('s-1', 'src/a.probe', 'x', {
    readEnabled: () => false,
    resolveContext,
  })
  assert.deepEqual(disabled, { text: 'x', formatted: false, requested: false, outcome: 'skipped' })
  assert.equal(resolveCalls, 0)

  const throwingRead = await f.formatTextBeforeSave('s-1', 'src/a.probe', 'x', {
    readEnabled: () => {
      throw new Error('storage')
    },
    resolveContext,
  })
  assert.equal(throwingRead.outcome, 'skipped')
  assert.equal(resolveCalls, 0, '开关读失败按关闭处理，不再继续')

  for (const sessionId of [undefined, '']) {
    const result = await f.formatTextBeforeSave(sessionId, 'src/a.probe', 'x', {
      readEnabled: () => true,
      resolveContext,
    })
    assert.equal(result.outcome, 'skipped')
  }
  assert.equal(resolveCalls, 0, '没有会话就没有请求')

  for (const resolver of [
    async () => undefined,
    async () => contextOf(undefined),
    async () => {
      throw new Error('root failed')
    },
  ]) {
    const result = await f.formatTextBeforeSave('s-1', 'src/a.probe', 'x', {
      readEnabled: () => true,
      resolveContext: resolver,
    })
    assert.deepEqual(result, { text: 'x', formatted: false, requested: false, outcome: 'skipped' })
  }
})

test('★ formatTextBeforeSave：开启且上下文齐全时走 formatting 并返回格式化文本', async () => {
  const { bridge, calls } = fakeBridge(async () =>
    formattingResult([{ range: R(0, 1, 0, 2), newText: ' = ' }]),
  )
  const resolved = []
  const result = await f.formatTextBeforeSave('s-9', 'src/a.probe', 'x=1', {
    readEnabled: () => true,
    resolveContext: async (sessionId, path) => {
      resolved.push([sessionId, path])
      return contextOf(bridge, { uri: path })
    },
    options: { tabSize: 4, insertSpaces: false },
    timeoutMs: 321,
  })
  assert.deepEqual(resolved, [['s-9', 'src/a.probe']])
  assert.deepEqual(result, {
    text: 'x = 1',
    formatted: true,
    requested: true,
    outcome: 'formatted',
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 's-9')
  assert.equal(calls[0].request.uri, 'src/a.probe')
  assert.deepEqual(calls[0].document, { uri: 'src/a.probe', text: 'x=1' })
  assert.equal(calls[0].timeoutMs, 321)
  assert.deepEqual(calls[0].request.options, { tabSize: 4, insertSpaces: false })
})

test('formatTextBeforeSave 默认读 localStorage 开关；关闭时连上下文都不解析', async () => {
  f.writeFormatOnSave(false)
  let resolveCalls = 0
  const off = await f.formatTextBeforeSave('s-1', 'src/a.probe', 'x', {
    resolveContext: async () => {
      resolveCalls += 1
      return undefined
    },
  })
  assert.equal(off.outcome, 'skipped')
  assert.equal(resolveCalls, 0)

  f.writeFormatOnSave(true)
  const { bridge } = fakeBridge(async () =>
    formattingResult([{ range: R(0, 0, 0, 1), newText: 'Y' }]),
  )
  const on = await f.formatTextBeforeSave('s-1', 'src/a.probe', 'x', {
    resolveContext: async () => contextOf(bridge),
  })
  assert.equal(on.outcome, 'formatted')
  assert.equal(on.text, 'Y')
})

// ───────────────────────────── 竞态接受判定 ─────────────────────────────

test('★ shouldApplyFormattedSaveText：只有成功、有变化、等待期间没有新输入才接受', () => {
  const formatted = { text: 'formatted', formatted: true, requested: true, outcome: 'formatted' }
  assert.equal(f.shouldApplyFormattedSaveText('original', formatted, 'original'), true)
  assert.equal(
    f.shouldApplyFormattedSaveText('original', formatted, 'original + user typed'),
    false,
    '等待期间用户又输入了：丢弃迟到的格式化结果，不能覆盖',
  )
  assert.equal(
    f.shouldApplyFormattedSaveText('formatted', formatted, 'formatted'),
    false,
    '没有变化就不需要写回',
  )
  for (const outcome of ['skipped', 'unchanged', 'failed', 'invalid']) {
    const result = { ...formatted, formatted: false, outcome }
    assert.equal(f.shouldApplyFormattedSaveText('original', result, 'original'), false, outcome)
  }
  const noChange = { text: 'original', formatted: false, requested: true, outcome: 'unchanged' }
  assert.equal(f.shouldApplyFormattedSaveText('original', noChange, 'original'), false)
})

// ───────────────────────────── v2 上下文（保存链路共用） ─────────────────────────────

test('v2LanguageIdForFile：只认 v2 注册表；无注册表 / 非 v2 文件 / 解析抛错 → undefined', () => {
  assert.equal(contextModule.v2LanguageIdForFile('a.probe'), undefined)
  const registry = {
    resolveFile(file) {
      if (file === 'a.probe') return { descriptor: { id: 'probe' } }
      if (file === 'b.prop') return { contribution: { languageId: 'prop' } }
      if (file === 'broken.probe') throw new Error('boom')
      return {}
    },
    get: () => undefined,
    loadSyntax: async () => undefined,
  }
  languages.setEditorLanguageRegistry(registry)
  assert.equal(contextModule.v2LanguageIdForFile('a.probe'), 'probe')
  assert.equal(contextModule.v2LanguageIdForFile('b.prop'), 'prop')
  assert.equal(contextModule.v2LanguageIdForFile('notes.txt'), undefined)
  assert.equal(contextModule.v2LanguageIdForFile('broken.probe'), undefined)
})

test('resolveV2EditorContext：非 v2 文件 / 无桥 / 无根都返回 undefined；齐全时给出完整上下文', async () => {
  const bridge = fakeBridge(async () => undefined).bridge
  const calls = []
  const deps = {
    languageIdForFile: (file) => {
      calls.push(['lang', file])
      return file.endsWith('.probe') ? 'probe' : undefined
    },
    bridgeForSession: (sessionId) => {
      calls.push(['bridge', sessionId])
      return bridge
    },
    rootForSession: async (sessionId) => {
      calls.push(['root', sessionId])
      return '/w'
    },
  }
  assert.equal(await contextModule.resolveV2EditorContext({ sessionId: '', fileName: 'a.probe' }, deps), undefined)
  assert.equal(await contextModule.resolveV2EditorContext({ sessionId: 's-1', fileName: 'notes.txt' }, deps), undefined)
  assert.deepEqual(calls, [['lang', 'notes.txt']], '非 v2 文件不应继续查桥 / 根')

  calls.length = 0
  const noBridge = await contextModule.resolveV2EditorContext(
    { sessionId: 's-1', fileName: 'a.probe' },
    { ...deps, bridgeForSession: () => undefined },
  )
  assert.equal(noBridge, undefined)
  assert.equal(calls.some(([kind]) => kind === 'root'), false, '无桥不解析根')

  const noRoot = await contextModule.resolveV2EditorContext(
    { sessionId: 's-1', fileName: 'a.probe' },
    { ...deps, rootForSession: async () => undefined },
  )
  assert.equal(noRoot, undefined)

  const full = await contextModule.resolveV2EditorContext(
    { sessionId: 's-1', fileName: 'a.probe', path: 'src/a.probe' },
    deps,
  )
  assert.deepEqual(full, {
    bridge,
    root: '/w',
    languageId: 'probe',
    fileName: 'a.probe',
    sessionId: 's-1',
    uri: 'src/a.probe',
  })
  const withoutPath = await contextModule.resolveV2EditorContext(
    { sessionId: 's-1', fileName: 'a.probe' },
    deps,
  )
  assert.equal('uri' in withoutPath, false)

  // 任何依赖抛错都安静降级
  const throwing = {
    languageIdForFile: () => {
      throw new Error('lang')
    },
    bridgeForSession: () => {
      throw new Error('bridge')
    },
    rootForSession: async () => {
      throw new Error('root')
    },
  }
  assert.equal(await contextModule.resolveV2EditorContext({ sessionId: 's-1', fileName: 'a.probe' }, throwing), undefined)
  assert.equal(
    await contextModule.resolveV2EditorContext(
      { sessionId: 's-1', fileName: 'a.probe' },
      { ...deps, bridgeForSession: throwing.bridgeForSession },
    ),
    undefined,
  )
  assert.equal(
    await contextModule.resolveV2EditorContext(
      { sessionId: 's-1', fileName: 'a.probe' },
      { ...deps, rootForSession: throwing.rootForSession },
    ),
    undefined,
  )
})

// ───────────────────────────── 接线（源码级） ─────────────────────────────

test('★ document.ts：保存前请求格式化 → 只写一次盘 → 成功后刷新 v2 诊断', () => {
  const doc = readFileSync(new URL('../../src/client/view/document.ts', import.meta.url), 'utf8')
  assert.match(doc, /import \{ formatTextBeforeSave, shouldApplyFormattedSaveText \} from '\.\.\/editor\/format-on-save\.js'/u)
  assert.match(doc, /import \{ syncV2DiagnosticsForFile \} from '\.\.\/editor\/v2-diagnostics\.js'/u)
  assert.match(doc, /formatTextBeforeSave\(\s*target\.sessionId,\s*target\.path,\s*snapshot\.text,?\s*\)/u)
  assert.match(
    doc,
    /shouldApplyFormattedSaveText\(snapshot\.text, formatted, latestText\.current\)/u,
    '必须用同步最新文本判定，而不是可能过期的渲染快照',
  )
  assert.match(doc, /const latestText = useRef\(state\.text\)/u)
  assert.match(doc, /latestText\.current = next/u, 'setText 必须在渲染前同步最新文本')
  assert.match(doc, /latestText\.current = formatted\.text/u)
  assert.match(doc, /if \(!snapshot\.dirty\) return true/u, '干净文档仍然 no-op')
  assert.equal(
    [...doc.matchAll(/await writeFile\(/gu)].length,
    1,
    '保存链路只能有一处写盘（格式化和正常保存共用同一次写）',
  )
  const formatAt = doc.indexOf('await formatTextBeforeSave(')
  const writeAt = doc.indexOf('await writeFile(')
  assert.ok(formatAt > 0 && writeAt > 0 && formatAt < writeAt, '格式化请求必须在写盘之前')
  const syncAt = doc.indexOf('void syncV2DiagnosticsForFile(target.sessionId, target.path)')
  assert.ok(syncAt > writeAt, '保存成功后才刷新 v2 诊断')
})

test('★ 保存时格式化与 v2 诊断实现无语言分支', () => {
  for (const file of ['format-on-save.ts', 'v2-inlay-hints.ts', 'v2-diagnostics.ts', 'v2-context.ts']) {
    const source = readFileSync(new URL(`../../src/client/editor/${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /\b(?:python|java|typescript|vue)\b/iu, `${file} 不应出现具体语言名`)
    assert.doesNotMatch(source, /languageId\s*===\s*['"`]/u, `${file} 不应按语言 id 写分支`)
  }
})
