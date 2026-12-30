// Semantic Tokens（`editor/v2-semantic-tokens.ts`，ADR-0037）：解码 / legend 映射 /
// 文档偏移与覆盖层装饰 / 请求 DTO / 控制器生命周期。
//
// 验收口径：
// 1. `data` 按 LSP 五元组 + delta 行/列解码；多行累积；长度 <= 0 / 非法 / 越界丢弃；
// 2. legend 决定 class：常见类型 → `dsh-files-sem-tok-<type>`，未知 → unknown；
//    modifier 位集 → `is-<name>`；无 legend / 空 tokenTypes 不做高亮；
// 3. 行/列按 UTF-16 偏移解析（emoji 占 2 个单元），生成 `Decoration.mark` 覆盖层，
//    用真实 EditorState 验证范围、class 与文档变更映射；只叠加不删语法高亮；
// 4. 请求 `semanticTokens`，request 只有 `{ uri }`；失败 / 无上下文 / 无 legend 清空；
// 5. 开关默认开启（`dsh-devtools:files:semantic-tokens:v1`，'0' 关闭）；
// 6. 文档变更 debounce（250ms）；切文件 / dispose / 迟到响应不写回；关闭不发请求。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { afterEach } from 'node:test'
import { EditorState, Text } from '@codemirror/state'
import { Decoration, EditorView } from '@codemirror/view'
import { installDom } from './dom.mjs'
import { deferred, fakeBridge, flushMicrotasks, sleep } from './v2-test-helpers.mjs'

installDom()

const h = await import('../../.scratch/client/client/editor/v2-semantic-tokens.js')

const LEGEND = {
  tokenTypes: ['keyword', 'function', 'variable', 'string', 'comment', 'type'],
  tokenModifiers: ['declaration', 'readonly'],
}

// 三枚 token：line 0 col 0 len 4 keyword；line 0 col 5 len 3 function + declaration；
// line 1 col 2 len 4 type + readonly（相对 delta 编码）。
const DATA = [0, 0, 4, 0, 0, 0, 5, 3, 1, 1, 1, 2, 4, 5, 2]

const DOC = Text.of(['keyw fun', '  type'])

const STYLES = readFileSync(new URL('../../src/client/styles.ts', import.meta.url), 'utf8')

afterEach(() => {
  h.writeSemanticTokensEnabled(true)
})

/** 保存 `setSemanticTokens` 结果的假视图。 */
function fakeView(text, { connected = true } = {}) {
  let doc = Text.of(text.split('\n'))
  const dispatches = []
  const view = {
    dom: { isConnected: connected },
    dispatches,
    get state() {
      return { doc }
    },
    setDoc(next) {
      doc = Text.of(next.split('\n'))
    },
    setConnected(next) {
      view.dom = { isConnected: next }
    },
    dispatch(spec) {
      dispatches.push(spec)
    },
  }
  return view
}

/** 所有 setSemanticTokens 效果的值（按 dispatch 顺序）。 */
function tokenSpecs(view) {
  return view.dispatches
    .filter((spec) => spec?.effects?.is?.(h.setSemanticTokens) === true)
    .map((spec) => spec.effects.value)
}

/** 一次完整请求上下文。 */
function contextOf(bridge, overrides = {}) {
  return {
    bridge,
    root: '/w',
    languageId: 'probe',
    fileName: 'a.probe',
    sessionId: 's-1',
    uri: 'a.probe',
    ...overrides,
  }
}

/** 从 state.field(semanticTokensField) 读出 mark 装饰摘要。 */
function marksOf(state) {
  const marks = []
  state.field(h.semanticTokensField).between(0, state.doc.length, (from, to, value) => {
    marks.push({ from, to, className: value.spec.class })
  })
  return marks
}

// ───────────────────────────── 开关 ─────────────────────────────

test('★ 开关默认开启；localStorage 键读写一致；异常按开启 / 不抛处理', () => {
  assert.equal(h.SEMANTIC_TOKENS_KEY, 'dsh-devtools:files:semantic-tokens:v1')
  assert.equal(h.SEMANTIC_TOKENS_DEBOUNCE_MS, 250)
  assert.equal(h.SEMANTIC_TOKENS_TIMEOUT_MS, 5000)
  globalThis.localStorage.removeItem(h.SEMANTIC_TOKENS_KEY)
  assert.equal(h.readSemanticTokensEnabled(), true, '没有键 = 默认开启')
  h.writeSemanticTokensEnabled(false)
  assert.equal(globalThis.localStorage.getItem(h.SEMANTIC_TOKENS_KEY), '0')
  assert.equal(h.readSemanticTokensEnabled(), false)
  h.writeSemanticTokensEnabled(true)
  assert.equal(globalThis.localStorage.getItem(h.SEMANTIC_TOKENS_KEY), '1')
  assert.equal(h.readSemanticTokensEnabled(), true)
  assert.equal(h.readSemanticTokensEnabled(null), true)
  assert.equal(
    h.readSemanticTokensEnabled({
      getItem() {
        throw new Error('denied')
      },
      setItem() {},
      removeItem() {},
    }),
    true,
  )
  assert.doesNotThrow(() =>
    h.writeSemanticTokensEnabled(false, {
      getItem: () => null,
      setItem() {
        throw new Error('quota')
      },
      removeItem() {},
    }),
  )
  assert.equal(
    h.readSemanticTokensEnabled({ getItem: (key) => (key === h.SEMANTIC_TOKENS_KEY ? '0' : null), setItem() {}, removeItem() {} }),
    false,
  )
  h.writeSemanticTokensEnabled(true)
})

// ───────────────────────────── 解码 ─────────────────────────────

test('★ decodeSemanticTokens：五元组 delta 解码、多行累积、typeName / modifierNames 来自 legend', () => {
  assert.deepEqual(h.decodeSemanticTokens(DATA, LEGEND), [
    { line: 0, character: 0, length: 4, tokenType: 0, tokenModifiers: 0, typeName: 'keyword', modifierNames: [] },
    { line: 0, character: 5, length: 3, tokenType: 1, tokenModifiers: 1, typeName: 'function', modifierNames: ['declaration'] },
    { line: 1, character: 2, length: 4, tokenType: 5, tokenModifiers: 2, typeName: 'type', modifierNames: ['readonly'] },
  ])
  // 不传 legend：位置仍解码，名字全空（消费层不会在没有 legend 时高亮）
  assert.deepEqual(
    h.decodeSemanticTokens(DATA).map((token) => [token.line, token.character, token.typeName, token.modifierNames]),
    [
      [0, 0, undefined, []],
      [0, 5, undefined, []],
      [1, 2, undefined, []],
    ],
  )
  // 多行：deltaLine > 0 时列重置为 deltaStart；再下一行同列用 deltaStart 累加
  assert.deepEqual(
    h.decodeSemanticTokens([0, 2, 1, 0, 0, 2, 3, 1, 0, 0, 0, 4, 1, 0, 0, 1, 0, 1, 0, 0], LEGEND).map(
      (token) => [token.line, token.character, token.length],
    ),
    [
      [0, 2, 1],
      [2, 3, 1],
      [2, 7, 1],
      [3, 0, 1],
    ],
  )
  // tokenModifiers 位集：多 bit / 超出 legend 长度的 bit 忽略 / 高位（>31）不溢出
  const multi = h.decodeSemanticTokens([0, 0, 1, 0, 3, 0, 1, 1, 0, 4], LEGEND)
  assert.deepEqual(multi[0].modifierNames, ['declaration', 'readonly'])
  assert.deepEqual(multi[1].modifierNames, [])
  const longModifiers = Array.from({ length: 41 }, (_, index) => `m${index}`)
  const high = h.decodeSemanticTokens([0, 0, 1, 0, 2 ** 40], { tokenTypes: ['keyword'], tokenModifiers: longModifiers })
  assert.deepEqual(high[0].modifierNames, ['m40'])
  // 未知 tokenType 索引：typeName undefined，解码不崩
  assert.equal(h.decodeSemanticTokens([0, 0, 1, 99, 0], LEGEND)[0].typeName, undefined)
})

test('★ decodeSemanticTokens：非法 delta 停止；长度 <= 0 / 非法类型丢弃但 delta 不拖偏后续 token', () => {
  // 长度 0 的 token 丢弃，但它在同行的 deltaStart=2 仍累积：下一 token 落在列 5 而不是 3
  assert.deepEqual(
    h.decodeSemanticTokens([0, 2, 0, 0, 0, 0, 3, 2, 1, 0], LEGEND).map((token) => [token.character, token.typeName]),
    [[5, 'function']],
  )
  // 负数长度 / 小数长度 / 负数 tokenType / 负数 modifiers：丢弃该 token，后续位置继续正确
  for (const bad of [
    [0, 2, -1, 0, 0],
    [0, 2, 1.5, 0, 0],
    [0, 2, 2, -1, 0],
    [0, 2, 2, 0, -1],
    [0, 2, 2, 0.5, 0],
  ]) {
    assert.deepEqual(
      h.decodeSemanticTokens([...bad, 0, 5, 3, 1, 0], LEGEND).map((token) => [token.character, token.typeName]),
      [[7, 'function']],
      JSON.stringify(bad),
    )
  }
  // 非法 delta（负数 / 小数 / 非数字）让后续位置不可信 → 保留此前的 token 并停止
  for (const badDelta of [
    [-1, 0, 2, 0, 0],
    [0, -1, 2, 0, 0],
    [0.5, 0, 2, 0, 0],
    [0, 1.5, 2, 0, 0],
    ['0', 0, 2, 0, 0],
    [Number.NaN, 0, 2, 0, 0],
    [Number.POSITIVE_INFINITY, 0, 2, 0, 0],
  ]) {
    assert.deepEqual(
      h.decodeSemanticTokens([0, 0, 4, 0, 0, ...badDelta], LEGEND).map((token) => [token.line, token.character]),
      [[0, 0]],
      JSON.stringify(badDelta),
    )
  }
  // 尾部不足 5 个 / 空数组 / 非数组输入
  assert.deepEqual(h.decodeSemanticTokens([0, 0, 4, 0], LEGEND), [])
  assert.deepEqual(h.decodeSemanticTokens([], LEGEND), [])
  assert.deepEqual(h.decodeSemanticTokens([0, 0, 4, 0, 0, 99], LEGEND).length, 1, '尾部零头忽略')
  for (const bad of [null, undefined, 'nope', 42, {}, { data: [] }]) {
    assert.deepEqual(h.decodeSemanticTokens(bad, LEGEND), [], JSON.stringify(bad))
  }
})

// ───────────────────────────── legend 映射 ─────────────────────────────

test('★ legend → 稳定 class：常见类型各有类、未知类型回退 unknown、modifier → is-*', () => {
  assert.equal(h.SEMANTIC_TOKEN_CLASS_PREFIX, 'dsh-files-sem-tok-')
  assert.equal(h.SEMANTIC_TOKEN_UNKNOWN_CLASS, 'dsh-files-sem-tok-unknown')
  for (const type of ['keyword', 'function', 'variable', 'string', 'number', 'comment', 'type', 'class', 'interface', 'enum', 'parameter', 'property', 'operator', 'namespace', 'regexp', 'decorator', 'boolean', 'null']) {
    assert.equal(h.semanticTokenTypeClass(type), `dsh-files-sem-tok-${type}`, type)
    assert.ok(h.SEMANTIC_TOKEN_TYPES.includes(type), `SEMANTIC_TOKEN_TYPES 包含 ${type}`)
  }
  for (const unknown of ['weird', 'macro-extra', '', undefined, null, 42]) {
    assert.equal(h.semanticTokenTypeClass(unknown), h.SEMANTIC_TOKEN_UNKNOWN_CLASS, String(unknown))
  }
  assert.equal(
    h.semanticTokenClassName('type', ['declaration', 'readonly']),
    'dsh-files-sem-tok dsh-files-sem-tok-type is-declaration is-readonly',
  )
  assert.equal(
    h.semanticTokenClassName(undefined, ['declaration', 'bad name', '', '1st', 'x.y']),
    'dsh-files-sem-tok dsh-files-sem-tok-unknown is-declaration',
  )
  assert.equal(h.semanticTokenClassName('keyword'), 'dsh-files-sem-tok dsh-files-sem-tok-keyword')
  // 从解码到规格：未知类型和越界 tokenType 都落到 unknown
  const specs = h.semanticTokensToSpecs(
    Text.of(['abc']),
    [0, 0, 1, 2, 0, 0, 1, 1, 99, 0],
    { tokenTypes: ['keyword', 'function', 'weird'], tokenModifiers: [] },
  )
  assert.deepEqual(
    specs.map((spec) => [spec.from, spec.to, spec.typeName, spec.className]),
    [
      [0, 1, 'weird', 'dsh-files-sem-tok dsh-files-sem-tok-unknown'],
      [1, 2, undefined, 'dsh-files-sem-tok dsh-files-sem-tok-unknown'],
    ],
  )
})

test('★ styles.ts：每种语义类型都有令牌颜色 class；内层语法 span 继承语义色；不覆盖字体 / 背景', () => {
  for (const type of h.SEMANTIC_TOKEN_TYPES) {
    assert.match(STYLES, new RegExp(`\\.dsh-files-sem-tok-${type}\\b`, 'u'), type)
  }
  assert.match(STYLES, /\.dsh-files-sem-tok-unknown \{ color: var\(--dsw-alias-label-secondary\); \}/u)
  assert.match(
    STYLES,
    /\.dsh-files-editor \.cm-editor \.dsh-files-sem-tok span \{ color: inherit; \}/u,
    '语法高亮 span 嵌套在语义 mark 内层时也要让语义色生效',
  )
  const start = STYLES.indexOf('v2 语义高亮覆盖层')
  const end = STYLES.indexOf('签名提示：CodeMirror tooltip')
  assert.ok(start >= 0 && end > start)
  const semanticCss = STYLES.slice(start, end)
  // 覆盖层只改前景色；不设置背景 / 字体样式（语法高亮与选区 / 搜索高亮保留）
  assert.doesNotMatch(semanticCss, /(?:background|font-style|font-weight|text-decoration)\s*:/u)
  // 所有颜色都走平台允许的 --dsw-* 令牌（根 design-tokens 守卫也会全仓再查）
  for (const match of semanticCss.matchAll(/var\((--[a-z0-9-]+)/gu)) {
    assert.ok(match[1].startsWith('--dsw-'), match[1])
  }
})

// ───────────────────────────── 文档偏移 / 装饰规格 ─────────────────────────────

test('★ semanticTokensToSpecs：UTF-16 偏移（emoji 占 2）、多行行起点、越界 / 非法 / 无 legend 丢弃', () => {
  // line 0 = 'a😀b foo'（UTF-16 长度 8：a=1, 😀=2, b=1, 空格=1, foo=3）；line 1 从偏移 9 开始
  const doc = Text.of(['a😀b foo', '  typ()'])
  const data = [0, 1, 2, 0, 0, 0, 4, 3, 1, 1, 1, 2, 4, 5, 2]
  const specs = h.semanticTokensToSpecs(doc, data, LEGEND)
  assert.deepEqual(
    specs.map((spec) => ({
      from: spec.from,
      to: spec.to,
      line: spec.line,
      character: spec.character,
      typeName: spec.typeName,
      className: spec.className,
    })),
    [
      { from: 1, to: 3, line: 0, character: 1, typeName: 'keyword', className: 'dsh-files-sem-tok dsh-files-sem-tok-keyword' },
      {
        from: 5,
        to: 8,
        line: 0,
        character: 5,
        typeName: 'function',
        className: 'dsh-files-sem-tok dsh-files-sem-tok-function is-declaration',
      },
      {
        from: 11,
        to: 15,
        line: 1,
        character: 2,
        typeName: 'type',
        className: 'dsh-files-sem-tok dsh-files-sem-tok-type is-readonly',
      },
    ],
  )
  assert.equal(doc.line(1).from, 0)
  assert.equal(doc.line(2).from, 9)
  // 越界：行号超出 / 起始列超出 / 结束列超出该行（不截断、不换行拼到下一行）
  for (const dataBad of [
    [3, 0, 1, 0, 0],
    [0, 9, 1, 0, 0],
    [0, 7, 2, 0, 0],
    [0, 8, 1, 0, 0],
    [0, 0, 9, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 1, 0, 0, 3, 0, 1, 0, 0],
  ]) {
    const resolved = h.semanticTokensToSpecs(doc, dataBad, LEGEND)
    assert.equal(
      resolved.every((spec) => spec.from >= 0 && spec.to <= doc.length && spec.from < spec.to && spec.to - spec.from === spec.length),
      true,
      JSON.stringify(dataBad),
    )
    assert.equal(resolved.some((spec) => spec.line > 1), false)
  }
  assert.deepEqual(h.semanticTokensToSpecs(doc, data, undefined), [], '无 legend 不做高亮')
  assert.deepEqual(h.semanticTokensToSpecs(doc, data, { tokenTypes: [], tokenModifiers: [] }), [], '空 tokenTypes 不做高亮')
  assert.deepEqual(h.semanticTokensToSpecs(doc, [0, 0, 1], LEGEND), [])
  assert.deepEqual(h.semanticTokensToSpecs(doc, 'nope', LEGEND), [])
})

test('★ semanticTokenDecorations：RangeSetBuilder 排序 / class 对应 / 越界与重叠丢弃', () => {
  const doc = Text.of(['keyw fun', '  type'])
  const specs = h.semanticTokensToSpecs(doc, DATA, LEGEND)
  const set = h.semanticTokenDecorations(doc, [...specs].reverse())
  const marks = []
  set.between(0, doc.length, (from, to, value) => {
    marks.push({ from, to, className: value.spec.class })
  })
  assert.deepEqual(marks, [
    { from: 0, to: 4, className: 'dsh-files-sem-tok dsh-files-sem-tok-keyword' },
    { from: 5, to: 8, className: 'dsh-files-sem-tok dsh-files-sem-tok-function is-declaration' },
    { from: 11, to: 15, className: 'dsh-files-sem-tok dsh-files-sem-tok-type is-readonly' },
  ])
  // 每条都是 mark decoration（带 class spec，而不是 widget / replace）
  const kinds = []
  set.between(0, doc.length, (_from, _to, value) => {
    kinds.push(typeof value.spec.widget === 'undefined' && typeof value.spec.class === 'string')
  })
  assert.deepEqual(kinds, [true, true, true])

  const base = { line: 0, character: 0, length: 1, tokenType: 0, tokenModifiers: 0, typeName: 'keyword', modifierNames: [] }
  const crafted = [
    { ...base, from: 5, to: 8, className: 'second' },
    { ...base, from: 0, to: 4, className: 'first' },
    { ...base, from: -1, to: 2, className: 'negative' },
    { ...base, from: 7, to: 7, className: 'empty' },
    { ...base, from: 12, to: 99, className: 'too-far' },
    { ...base, from: 0.5, to: 2, className: 'fractional' },
    { ...base, from: 3, to: 6, className: 'overlap' }, // 与 first(0..4) 重叠 → 丢弃
    { ...base, from: 8, to: 10, className: 'adjacent' }, // 紧邻 second 之后 → 保留
  ]
  const craftedMarks = []
  h.semanticTokenDecorations(doc, crafted).between(0, doc.length, (from, to, value) => {
    craftedMarks.push([from, to, value.spec.class])
  })
  assert.deepEqual(craftedMarks, [
    [0, 4, 'first'],
    [5, 8, 'second'],
    [8, 10, 'adjacent'],
  ])
  assert.equal(h.semanticTokenDecorations(doc, []).size, 0)
  assert.equal(h.semanticTokenDecorations(doc, null).size, 0)
})

test('★ 真实 EditorState：setSemanticTokens 装/清覆盖层；文档变更映射偏移；字段不抛', () => {
  let state = EditorState.create({ doc: DOC, extensions: [h.semanticTokensField] })
  assert.equal(state.field(h.semanticTokensField).size, 0, '初始没有装饰')
  const specs = h.semanticTokensToSpecs(DOC, DATA, LEGEND)
  state = state.update({ effects: h.setSemanticTokens.of(specs) }).state
  assert.deepEqual(marksOf(state), [
    { from: 0, to: 4, className: 'dsh-files-sem-tok dsh-files-sem-tok-keyword' },
    { from: 5, to: 8, className: 'dsh-files-sem-tok dsh-files-sem-tok-function is-declaration' },
    { from: 11, to: 15, className: 'dsh-files-sem-tok dsh-files-sem-tok-type is-readonly' },
  ])
  // 文档变更：旧覆盖层立即丢弃（位置已不可信），等待 debounce 后的新响应
  state = state.update({ changes: { from: 0, insert: 'XY' } }).state
  assert.deepEqual(marksOf(state), [])
  assert.equal(state.doc.toString(), 'XYkeyw fun\n  type')
  // 新响应按新文档重算：插入的 XY 后，line 0 col 2 的 2 字符 function
  state = state.update({
    effects: h.setSemanticTokens.of(h.semanticTokensToSpecs(state.doc, [0, 2, 2, 1, 0], LEGEND)),
  }).state
  assert.deepEqual(marksOf(state), [
    { from: 2, to: 4, className: 'dsh-files-sem-tok dsh-files-sem-tok-function' },
  ])
  // 用越界 spec 替换：重算后丢弃，旧装饰不残留
  state = state.update({
    effects: h.setSemanticTokens.of([{ ...specs[0], from: 999, to: 1000 }]),
  }).state
  assert.deepEqual(marksOf(state), [])
  // 空集清空
  state = state.update({ effects: h.setSemanticTokens.of(h.semanticTokensToSpecs(state.doc, DATA, LEGEND)) }).state
  assert.deepEqual(
    marksOf(state).map((mark) => [mark.from, mark.to]),
    [
      [0, 4],
      [5, 8],
      [13, 17],
    ],
    '新响应按新文档重算：line 1 起点变为 11，col 2..6 → 13..17',
  )
  state = state.update({ effects: h.setSemanticTokens.of([]) }).state
  assert.equal(marksOf(state).length, 0)

  // 与语法高亮 mark 叠加：同一区间上同时存在语法 mark 与语义 mark，互不替换
  const syntax = EditorView.decorations.of(
    Decoration.set([Decoration.mark({ class: 'syntax-highlight-mark' }).range(0, 4)]),
  )
  let combined = EditorState.create({ doc: DOC, extensions: [syntax, h.semanticTokensField] })
  combined = combined.update({
    effects: h.setSemanticTokens.of(h.semanticTokensToSpecs(DOC, DATA, LEGEND)),
  }).state
  const classes = []
  for (const set of combined.facet(EditorView.decorations)) {
    if (set === null || typeof set.between !== 'function') continue
    set.between(0, combined.doc.length, (_from, _to, value) => {
      if (typeof value.spec.class === 'string') classes.push(value.spec.class)
    })
  }
  assert.ok(classes.includes('syntax-highlight-mark'), '语法高亮 mark 仍在')
  assert.ok(classes.some((name) => name.includes('dsh-files-sem-tok-keyword')), '语义 mark 以独立覆盖层叠加（不删除语法高亮）')
})

test('semanticTokensExtension：可装进 EditorState（不抛）并带 StateField；无上下文不请求', () => {
  let contextCalls = 0
  const extension = h.semanticTokensExtension({
    getContext: async () => {
      contextCalls += 1
      return undefined
    },
  })
  const state = EditorState.create({ doc: 'x', extensions: [extension] })
  assert.equal(state.field(h.semanticTokensField).size, 0)
  assert.equal(contextCalls, 0, '没有 EditorView 就不会实例化 ViewPlugin / 发请求')
})

// ───────────────────────────── 请求 ─────────────────────────────

test('★ semanticTokensViaV2：请求 DTO（feature / uri / timeout）；归一 data + 可选 legend', async () => {
  const { bridge, calls } = fakeBridge(async () => ({
    ok: true,
    feature: 'semanticTokens',
    value: { resultId: 'r-1', data: DATA, legend: LEGEND, extra: 'ignored' },
  }))
  const raw = await h.semanticTokensViaV2(bridge, {
    root: '/w',
    fileName: 'a.probe',
    languageId: 'probe',
    uri: 'src/a.probe',
    sessionId: 's-1',
  })
  assert.deepEqual(raw, { resultId: 'r-1', data: DATA, legend: LEGEND })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].feature, 'semanticTokens')
  assert.equal(calls[0].languageId, 'probe')
  assert.equal(calls[0].root, '/w')
  assert.equal(calls[0].sessionId, 's-1')
  assert.deepEqual(calls[0].request, { uri: 'src/a.probe' })
  assert.equal(calls[0].timeoutMs, 10_000, '未传 timeoutMs 时用通用默认值')

  const custom = fakeBridge(async () => ({ ok: true, feature: 'semanticTokens', value: { data: [] } }))
  const empty = await h.semanticTokensViaV2(custom.bridge, {
    root: '/w',
    fileName: 'a.probe',
    languageId: 'probe',
    timeoutMs: 123,
  })
  assert.deepEqual(empty, { data: [] })
  assert.equal(custom.calls[0].timeoutMs, 123)
  assert.deepEqual(custom.calls[0].request, { uri: 'a.probe' }, '没有 uri 时由 fileName 解析相对 URI')
})

test('semanticTokensViaV2：无桥 / 非法 URI 不发请求；失败 / 超时 / 形状非法 → undefined；非法 legend 按缺失', async () => {
  const params = { root: '/w', fileName: 'a.probe', languageId: 'probe' }
  assert.equal(await h.semanticTokensViaV2(undefined, params), undefined)
  const unused = fakeBridge(async () => ({ ok: true, feature: 'semanticTokens', value: { data: [] } }))
  assert.equal(await h.semanticTokensViaV2(unused.bridge, { ...params, uri: '../escape' }), undefined)
  assert.equal(await h.semanticTokensViaV2(unused.bridge, { ...params, fileName: '/outside/a.probe', uri: undefined }), undefined)
  assert.equal(unused.calls.length, 0)

  for (const response of [
    undefined,
    { ok: false, failure: { code: 'unsupported', message: 'none' } },
    { ok: true, feature: 'semanticTokens', value: null },
    { ok: true, feature: 'semanticTokens', value: { data: 'nope' } },
    { ok: true, feature: 'semanticTokens', value: { data: [0, 0, 'x'] } },
    { ok: true, feature: 'semanticTokens', value: { data: [0, 0, Number.NaN] } },
  ]) {
    const { bridge } = fakeBridge(async () => response)
    assert.equal(await h.semanticTokensViaV2(bridge, params), undefined, JSON.stringify(response))
  }
  // 非法 legend 形状按缺失处理：保留 data，但不产生高亮
  const badLegend = fakeBridge(async () => ({
    ok: true,
    feature: 'semanticTokens',
    value: { data: [0, 0, 1, 0, 0], legend: { tokenTypes: ['keyword'] } },
  }))
  const raw = await h.semanticTokensViaV2(badLegend.bridge, params)
  assert.deepEqual(raw, { data: [0, 0, 1, 0, 0] })
  assert.equal(raw.legend, undefined)
  // legend 数组是副本
  const shared = { tokenTypes: ['keyword'], tokenModifiers: ['readonly'] }
  const copied = h.normalizeSemanticTokensResponse({ data: [], legend: shared })
  assert.notEqual(copied.legend.tokenTypes, shared.tokenTypes)
  assert.deepEqual(copied.legend, shared)

  const throwing = fakeBridge(async () => {
    throw new Error('closed')
  })
  assert.equal(await h.semanticTokensViaV2(throwing.bridge, params), undefined)
  const hanging = fakeBridge(() => new Promise(() => {}))
  const started = Date.now()
  assert.equal(await h.semanticTokensViaV2(hanging.bridge, { ...params, timeoutMs: 10 }), undefined)
  assert.ok(Date.now() - started < 1000)
})

// ───────────────────────────── 控制器 ─────────────────────────────

test('★ 控制器：refresh 请求 semanticTokens 并把 legend/data 解码成覆盖层规格', async () => {
  const { bridge, calls } = fakeBridge(async () => ({
    ok: true,
    feature: 'semanticTokens',
    value: { resultId: 'sem-1', data: DATA, legend: LEGEND },
  }))
  const view = fakeView('keyw fun\n  type')
  const controller = h.createSemanticTokensController({
    view,
    getContext: () => contextOf(bridge),
    isEnabled: () => true,
    timeoutMs: 500,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].feature, 'semanticTokens')
  assert.deepEqual(calls[0].request, { uri: 'a.probe' })
  assert.equal(calls[0].timeoutMs, 500)
  assert.equal(calls[0].languageId, 'probe')
  assert.equal(calls[0].root, '/w')
  assert.equal(calls[0].sessionId, 's-1')
  const values = tokenSpecs(view)
  assert.equal(values.length, 1)
  assert.deepEqual(
    values[0].map((spec) => [spec.from, spec.to, spec.className]),
    [
      [0, 4, 'dsh-files-sem-tok dsh-files-sem-tok-keyword'],
      [5, 8, 'dsh-files-sem-tok dsh-files-sem-tok-function is-declaration'],
      [11, 15, 'dsh-files-sem-tok dsh-files-sem-tok-type is-readonly'],
    ],
  )
  controller.dispose()
})

test('★ 失败 / 超时 / 无上下文 / 无 legend / 空 legend 都安静清空旧覆盖层，不抛', async () => {
  let response = { ok: true, feature: 'semanticTokens', value: { data: DATA, legend: LEGEND } }
  const { bridge, calls } = fakeBridge(async () => response)
  const view = fakeView('keyw fun\n  type')
  let context = contextOf(bridge)
  const controller = h.createSemanticTokensController({
    view,
    getContext: async () => context,
    isEnabled: () => true,
    timeoutMs: 20,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.equal(tokenSpecs(view).at(-1).length, 3, '首次成功画出三枚 token')

  // 业务失败：保留旧装饰是不对的，必须清空
  response = { ok: false, failure: { code: 'unsupported', message: 'none' } }
  controller.refresh()
  await flushMicrotasks()
  assert.deepEqual(tokenSpecs(view).at(-1), [])
  assert.equal(calls.length, 2)

  // 重新成功 → 响应缺 legend（旧服务端 / 无 legend）→ 清空
  response = { ok: true, feature: 'semanticTokens', value: { data: DATA, legend: LEGEND } }
  controller.refresh()
  await flushMicrotasks()
  assert.equal(tokenSpecs(view).at(-1).length, 3)
  response = { ok: true, feature: 'semanticTokens', value: { data: DATA } }
  controller.refresh()
  await flushMicrotasks()
  assert.deepEqual(tokenSpecs(view).at(-1), [])

  // 重新成功 → legend.tokenTypes 为空 → 清空
  response = { ok: true, feature: 'semanticTokens', value: { data: DATA, legend: LEGEND } }
  controller.refresh()
  await flushMicrotasks()
  assert.equal(tokenSpecs(view).at(-1).length, 3)
  response = { ok: true, feature: 'semanticTokens', value: { data: DATA, legend: { tokenTypes: [], tokenModifiers: [] } } }
  controller.refresh()
  await flushMicrotasks()
  assert.deepEqual(tokenSpecs(view).at(-1), [])

  // 响应 undefined / 形状非法 → 清空
  response = { ok: true, feature: 'semanticTokens', value: { data: DATA, legend: LEGEND } }
  controller.refresh()
  await flushMicrotasks()
  response = undefined
  controller.refresh()
  await flushMicrotasks()
  assert.deepEqual(tokenSpecs(view).at(-1), [])
  response = { ok: true, feature: 'semanticTokens', value: { data: DATA, legend: LEGEND } }
  controller.refresh()
  await flushMicrotasks()
  response = { ok: true, feature: 'semanticTokens', value: { data: 'bad' } }
  controller.refresh()
  await flushMicrotasks()
  assert.equal(tokenSpecs(view).at(-1).length, 0)

  // 无上下文：不请求、清空
  response = { ok: true, feature: 'semanticTokens', value: { data: DATA, legend: LEGEND } }
  controller.refresh()
  await flushMicrotasks()
  const before = calls.length
  context = undefined
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, before)
  assert.deepEqual(tokenSpecs(view).at(-1), [])

  // getContext 抛错：不抛、不请求
  const throwing = h.createSemanticTokensController({
    view,
    getContext: () => {
      throw new Error('context failed')
    },
    isEnabled: () => true,
  })
  throwing.refresh()
  await flushMicrotasks()
  throwing.dispose()

  // 超时：先成功再挂起 → 超时清空旧覆盖层
  let mode = 'ok'
  const hanging = fakeBridge(() => {
    if (mode === 'ok') return { ok: true, feature: 'semanticTokens', value: { data: DATA, legend: LEGEND } }
    return new Promise(() => {})
  })
  const slowView = fakeView('keyw fun\n  type')
  const slow = h.createSemanticTokensController({
    view: slowView,
    getContext: () => contextOf(hanging.bridge),
    isEnabled: () => true,
    timeoutMs: 10,
  })
  slow.refresh()
  await flushMicrotasks()
  assert.equal(tokenSpecs(slowView).at(-1).length, 3)
  mode = 'hang'
  slow.refresh()
  await sleep(40)
  assert.equal(hanging.calls.length, 2)
  assert.deepEqual(tokenSpecs(slowView).at(-1), [])
  slow.dispose()
  controller.dispose()
})

test('★ 控制器：开关关闭不发请求；关闭时清空已有覆盖层；默认读 localStorage', async () => {
  let enabled = false
  const { bridge, calls } = fakeBridge(async () => ({
    ok: true,
    feature: 'semanticTokens',
    value: { data: DATA, legend: LEGEND },
  }))
  const view = fakeView('keyw fun\n  type')
  const controller = h.createSemanticTokensController({
    view,
    getContext: () => contextOf(bridge),
    isEnabled: () => enabled,
    debounceMs: 10,
    timeoutMs: 500,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 0, '关闭时不发请求')
  assert.equal(view.dispatches.length, 0)

  enabled = true
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  assert.equal(tokenSpecs(view).at(-1).length, 3)

  enabled = false
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 1, '关闭后 refresh 不再请求')
  assert.deepEqual(tokenSpecs(view).at(-1), [], '关闭态清空已有覆盖层')
  controller.notifyDocChanged()
  await sleep(30)
  assert.equal(calls.length, 1, '关闭后 debounce 到期也不再请求')
  assert.deepEqual(tokenSpecs(view).at(-1), [])
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  controller.dispose()

  // 默认 isEnabled = localStorage 键
  h.writeSemanticTokensEnabled(false)
  const defaultOff = fakeBridge(async () => ({ ok: true, feature: 'semanticTokens', value: { data: [], legend: LEGEND } }))
  const defaultView = fakeView('keyw fun\n')
  const defaultController = h.createSemanticTokensController({
    view: defaultView,
    getContext: () => contextOf(defaultOff.bridge),
  })
  defaultController.refresh()
  await flushMicrotasks()
  assert.equal(defaultOff.calls.length, 0)
  defaultController.dispose()
  h.writeSemanticTokensEnabled(true)
})

test('★ 文档变更 debounce：连续变更只发一次；先清旧覆盖层', async (t) => {
  const { bridge, calls } = fakeBridge(async () => ({
    ok: true,
    feature: 'semanticTokens',
    value: { data: DATA, legend: LEGEND },
  }))
  const view = fakeView('keyw fun\n  type')
  const controller = h.createSemanticTokensController({
    view,
    getContext: () => contextOf(bridge),
    isEnabled: () => true,
    debounceMs: 20,
    timeoutMs: 500,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].document, { uri: 'a.probe', text: 'keyw fun\n  type' }, '首次请求带当前文档 overlay')
  assert.equal(tokenSpecs(view).at(-1).length, 3, '先有三枚 token')
  view.dispatches.length = 0
  controller.notifyDocChanged()
  controller.notifyDocChanged()
  controller.notifyDocChanged()
  await sleep(5)
  assert.equal(calls.length, 1, 'debounce 未到不发请求')
  await sleep(35)
  assert.equal(calls.length, 2, '连续变更只发一次')
  assert.equal(tokenSpecs(view).at(-1).length, 3)
  controller.dispose()
  void t
})

test('★ 迟到结果作废：refresh / refresh 只应用最后一次', async () => {
  const pending = []
  const calls = []
  const bridge = {
    requestFeature(params) {
      calls.push(params)
      const item = deferred()
      pending.push(item)
      return item.promise
    },
  }
  const view = fakeView('keyw fun\n  type')
  const controller = h.createSemanticTokensController({
    view,
    getContext: () => contextOf(bridge),
    isEnabled: () => true,
    timeoutMs: 1000,
  })
  controller.refresh()
  await flushMicrotasks()
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 2)
  pending[0].resolve({
    ok: true,
    feature: 'semanticTokens',
    value: { data: [0, 0, 4, 0, 0], legend: LEGEND },
  })
  await flushMicrotasks()
  assert.equal(tokenSpecs(view).length, 0, '第一次请求的迟到结果必须被丢弃')
  pending[1].resolve({
    ok: true,
    feature: 'semanticTokens',
    value: { data: [0, 1, 2, 1, 0], legend: LEGEND },
  })
  await flushMicrotasks()
  const last = tokenSpecs(view).at(-1)
  assert.equal(last.length, 1)
  assert.equal(last[0].typeName, 'function')
  assert.equal(last[0].from, 1)
  controller.dispose()
})

test('★ 切文件（reconfigure）：旧请求作废、旧覆盖层清空、按新文档请求', async () => {
  const pending = []
  const calls = []
  const bridge = {
    requestFeature(params) {
      calls.push(params)
      const item = deferred()
      pending.push(item)
      return item.promise
    },
  }
  let current = { fileName: 'a.probe', uri: 'a.probe' }
  const view = fakeView('keyw fun\n  type')
  const controller = h.createSemanticTokensController({
    view,
    getContext: () => contextOf(bridge, current),
    isEnabled: () => true,
    timeoutMs: 1000,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].request.uri, 'a.probe')
  assert.deepEqual(calls[0].document, { uri: 'a.probe', text: 'keyw fun\n  type' })

  // 切到新文件：文档变短 + 上下文换文件名
  view.setDoc('new')
  current = { fileName: 'b.probe', uri: 'b.probe' }
  controller.reconfigure()
  await flushMicrotasks()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].request.uri, 'b.probe')
  assert.deepEqual(calls[1].document, { uri: 'b.probe', text: 'new' }, '切文件后 overlay 用新文件当前文本')

  // 旧请求此后返回：不得画到新文件上
  pending[0].resolve({
    ok: true,
    feature: 'semanticTokens',
    // 故意用在新文档 'new' 上也合法的区间：若被错误写回会显式出现
    value: { data: [0, 0, 2, 5, 0], legend: LEGEND },
  })
  await flushMicrotasks()
  assert.equal(
    tokenSpecs(view).flat().some((spec) => spec.from === 0 && spec.to === 2),
    false,
  )
  pending[1].resolve({
    ok: true,
    feature: 'semanticTokens',
    value: { data: [0, 0, 3, 0, 0], legend: LEGEND },
  })
  await flushMicrotasks()
  assert.deepEqual(
    tokenSpecs(view).at(-1).map((spec) => [spec.from, spec.to, spec.className]),
    [[0, 3, 'dsh-files-sem-tok dsh-files-sem-tok-keyword']],
  )
  controller.dispose()
})

test('★ 卸载（dispose）：取消 debounce、作废在途请求、之后不再 dispatch', async () => {
  const pending = []
  const calls = []
  const bridge = {
    requestFeature(params) {
      calls.push(params)
      const item = deferred()
      pending.push(item)
      return item.promise
    },
  }
  const view = fakeView('keyw fun\n  type')
  const controller = h.createSemanticTokensController({
    view,
    getContext: () => contextOf(bridge),
    isEnabled: () => true,
    debounceMs: 15,
    timeoutMs: 1000,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  controller.dispose()
  pending[0].resolve({
    ok: true,
    feature: 'semanticTokens',
    value: { data: [0, 0, 4, 0, 0], legend: LEGEND },
  })
  await flushMicrotasks()
  assert.equal(view.dispatches.length, 0, '卸载后的迟到结果不能 dispatch')

  // 另一个控制器：pending 定时器在 dispose 后取消
  const secondView = fakeView('keyw fun\n  type')
  const second = h.createSemanticTokensController({
    view: secondView,
    getContext: () => contextOf(bridge),
    isEnabled: () => true,
    debounceMs: 15,
    timeoutMs: 1000,
  })
  second.notifyDocChanged()
  second.dispose()
  await sleep(35)
  assert.equal(calls.length, 1, 'dispose 后挂起的 debounce 不能再发请求')
  assert.equal(secondView.dispatches.length, 0)
})

test('视图已断开（dom.isConnected=false）时不 dispatch', async () => {
  const { bridge } = fakeBridge(async () => ({
    ok: true,
    feature: 'semanticTokens',
    value: { data: DATA, legend: LEGEND },
  }))
  const view = fakeView('keyw fun\n  type', { connected: false })
  const controller = h.createSemanticTokensController({
    view,
    getContext: () => contextOf(bridge),
    isEnabled: () => true,
    timeoutMs: 500,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.equal(view.dispatches.length, 0)
  controller.dispose()
})
