/**
 * W2 纯 TS snippet 引擎测试（`src/client/snippets.ts`）。
 *
 * 导入 lead 统一编译后的 `../lib/client/snippets.js`；不依赖 DOM / CodeMirror。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const {
  SNIPPET_ENGINE_AVAILABLE,
  parseSnippets,
  parseSnippetFile,
  expandSnippet,
  snippetBodyText,
  snippetCompletionItems,
  snippetSupport,
  snippetCapabilities,
} = await import('../lib/client/snippets.js')
const index = await import('../lib/client/index.js')

test('parseSnippets：合法定义解析、副本隔离、保留可选字段', () => {
  const input = {
    greet: {
      prefix: ['hi', 'hello'],
      body: ['Hi ${1:name}!', 'Bye'],
      description: 'Greeting',
      scope: 'alpha,beta',
    },
    plain: { prefix: 'pl', body: 'PLAIN' },
  }
  const parsed = parseSnippets(input)
  assert.deepEqual(parsed, {
    greet: {
      prefix: ['hi', 'hello'],
      body: ['Hi ${1:name}!', 'Bye'],
      description: 'Greeting',
      scope: 'alpha,beta',
    },
    plain: { prefix: 'pl', body: 'PLAIN' },
  })
  assert.notEqual(parsed, input)
  assert.notEqual(parsed.greet.prefix, input.greet.prefix, '数组应拷贝，外部改动不能污染结果')
  input.greet.prefix.push('mutated')
  input.greet.body.push('mutated')
  assert.deepEqual(parsed.greet.prefix, ['hi', 'hello'])
  assert.deepEqual(parsed.greet.body, ['Hi ${1:name}!', 'Bye'])

  assert.deepEqual(parseSnippets({}), {})
})

test('parseSnippets：非法 JSON 形状给出带 snippet 名/字段的可读错误', () => {
  const cases = [
    [null, /expected a JSON object/],
    [[], /expected a JSON object/],
    ['nope', /expected a JSON object/],
    [{ x: null }, /snippet "x": definition must be an object/],
    [{ x: [] }, /snippet "x": definition must be an object/],
    [{ x: { body: 'a' } }, /snippet "x": prefix/],
    [{ x: { prefix: '', body: 'a' } }, /snippet "x": prefix/],
    [{ x: { prefix: [], body: 'a' } }, /snippet "x": prefix/],
    [{ x: { prefix: ['ok', ''], body: 'a' } }, /snippet "x": prefix/],
    [{ x: { prefix: 1, body: 'a' } }, /snippet "x": prefix/],
    [{ x: { prefix: 'p' } }, /snippet "x": body/],
    [{ x: { prefix: 'p', body: '' } }, /snippet "x": body/],
    [{ x: { prefix: 'p', body: [] } }, /snippet "x": body/],
    [{ x: { prefix: 'p', body: ['ok', 1] } }, /snippet "x": body/],
    [{ x: { prefix: 'p', body: 'a', description: 1 } }, /snippet "x": description/],
    [{ x: { prefix: 'p', body: 'a', scope: [] } }, /snippet "x": scope/],
    [{ '': { prefix: 'p', body: 'a' } }, /snippet name must be a non-empty string/],
  ]
  for (const [input, pattern] of cases) {
    assert.throws(() => parseSnippets(input), pattern, `应拒绝输入 ${JSON.stringify(input)}`)
  }
})

test('parseSnippetFile：解析 JSON 文本并对语法错误给出可读消息', () => {
  const parsed = parseSnippetFile('{"a":{"prefix":"p","body":["x","y"]}}')
  assert.deepEqual(parsed, { a: { prefix: 'p', body: ['x', 'y'] } })
  assert.throws(() => parseSnippetFile('{not json'), /invalid snippet JSON/)
  assert.throws(() => parseSnippetFile('[]'), /expected a JSON object/)
  assert.throws(() => parseSnippetFile(42), /expected text to be a string/)
})

test('expandSnippet：占位符展开、首个 tabstop 光标/选区与 $0 回退', () => {
  assert.deepEqual(expandSnippet('foo($1, $0)'), { text: 'foo(, )', cursorOffset: 4 })
  assert.deepEqual(expandSnippet('hello ${1:world}'), {
    text: 'hello world',
    cursorOffset: 6,
    selectionEndOffset: 11,
  })
  assert.deepEqual(expandSnippet('$0tail'), { text: 'tail', cursorOffset: 0 })
  assert.deepEqual(expandSnippet('for ${1:item} in ${2:iterable}:'), {
    text: 'for item in iterable:',
    cursorOffset: 4,
    selectionEndOffset: 8,
  })
  // 重复 $0 以第一个为准；其余 $0 不再移动光标。
  assert.deepEqual(expandSnippet('a$0b$0c'), { text: 'abc', cursorOffset: 1 })
  // 数字 tabstop 与花括号形式等价。
  assert.deepEqual(expandSnippet('${1}${2}${3:end}'), { text: 'end', cursorOffset: 0 })
  // body 数组以换行连接。
  assert.equal(snippetBodyText(['a', 'b']), 'a\nb')
  assert.equal(snippetBodyText('a'), 'a')
})

test('expandSnippet：嵌套占位符、choice 与深度上限', () => {
  assert.deepEqual(expandSnippet('if ${1:${2:condition}}:$0'), {
    text: 'if condition:',
    cursorOffset: 3,
    selectionEndOffset: 12,
  })
  assert.deepEqual(expandSnippet('${1:outer ${2:inner}}'), {
    text: 'outer inner',
    cursorOffset: 0,
    selectionEndOffset: 11,
  })
  assert.deepEqual(expandSnippet('${1|one,two|}'), {
    text: 'one',
    cursorOffset: 0,
    selectionEndOffset: 3,
  })
  // 超过深度上限不递归崩溃：按字面输出剩余 `$`，长度有限。
  let deep = 'x'
  for (let i = 0; i < 20; i += 1) deep = `\${${i + 1}:${deep}}`
  const result = expandSnippet(deep)
  assert.equal(typeof result.text, 'string')
  assert.ok(result.text.length > 0 && result.text.length < 500)
  assert.ok(result.cursorOffset >= 0 && result.cursorOffset <= result.text.length)
  assert.ok((result.selectionEndOffset ?? result.cursorOffset) <= result.text.length)
})

test('expandSnippet：反斜杠转义与坏输入不抛', () => {
  assert.deepEqual(expandSnippet('\\$1 and $1'), { text: '$1 and ', cursorOffset: 7 })
  assert.deepEqual(expandSnippet('a\\\\b'), { text: 'a\\b', cursorOffset: 3 })
  assert.deepEqual(expandSnippet('\\} ${1:ok}'), {
    text: '} ok',
    cursorOffset: 2,
    selectionEndOffset: 4,
  })
  assert.equal(expandSnippet('open ${1:unclosed').text, 'open ${1:unclosed')
  assert.equal(expandSnippet('trailing \\').text, 'trailing \\')
})

test('expandSnippet：变量、未知变量保留、内置变量缺省为空', () => {
  assert.deepEqual(
    expandSnippet('${TM_FILENAME} / ${TM_FILENAME_BASE} / ${UNKNOWN} / ${CUSTOM}', {
      TM_FILENAME: 'pkg/mod.py',
      TM_FILENAME_BASE: 'mod',
      CUSTOM: 'custom-value',
    }),
    { text: 'pkg/mod.py / mod / ${UNKNOWN} / custom-value', cursorOffset: 44 },
  )
  // 内置变量已识别但调用方没给值 → 空串（不保留字面量）；未知变量则保留。
  assert.deepEqual(expandSnippet('[${TM_FILENAME}]'), { text: '[]', cursorOffset: 2 })
  assert.deepEqual(expandSnippet('[$TM_FILENAME_BASE]', { TM_FILENAME_BASE: 'mod' }), {
    text: '[mod]',
    cursorOffset: 5,
  })
  assert.deepEqual(expandSnippet('$NOT_A_VARIABLE'), { text: '$NOT_A_VARIABLE', cursorOffset: 15 })
  // 变量值不参与二次展开（按字面输出）。
  assert.deepEqual(expandSnippet('${CUSTOM}', { CUSTOM: '$1 ${UNKNOWN}' }), {
    text: '$1 ${UNKNOWN}',
    cursorOffset: 13,
  })
})

test('snippetCompletionItems：每个 prefix 生成 snippet 补全项并按 scope 过滤', () => {
  const defs = parseSnippetFile(
    JSON.stringify({
      greet: {
        prefix: ['hi', 'hello'],
        body: ['Hi ${1:name}!', 'Bye'],
        description: 'Greeting',
        scope: 'alpha, beta',
      },
      plain: { prefix: 'pl', body: 'PLAIN' },
      other: { prefix: 'ot', body: ['x'], description: 'Other', scope: 'gamma' },
    }),
  )
  const all = snippetCompletionItems(defs)
  assert.equal(all.length, 4)
  assert.deepEqual(all[0], {
    label: 'hi',
    kind: 'snippet',
    detail: 'Greeting',
    insertText: 'Hi ${1:name}!\nBye',
    insertTextFormat: 'snippet',
    filterText: 'hi',
  })
  assert.equal(all[1].label, 'hello')
  assert.equal(all[2].label, 'pl')
  assert.deepEqual(all[2], {
    label: 'pl',
    kind: 'snippet',
    detail: 'plain',
    insertText: 'PLAIN',
    insertTextFormat: 'snippet',
    filterText: 'pl',
  })
  assert.deepEqual(
    snippetCompletionItems(defs, 'beta').map((item) => item.label),
    ['hi', 'hello', 'pl'],
    'scope 列表命中任一即可，未声明 scope 的片段对所有语言可用',
  )
  assert.deepEqual(
    snippetCompletionItems(defs, 'gamma').map((item) => item.label),
    ['pl', 'ot'],
  )
  assert.deepEqual(
    snippetCompletionItems(defs, 'delta').map((item) => item.label),
    ['pl'],
  )
  assert.deepEqual(snippetCompletionItems({}), [])
})

test('snippetSupport：引擎可用时才声明 LSP snippetSupport', () => {
  assert.equal(SNIPPET_ENGINE_AVAILABLE, true)
  assert.equal(snippetSupport(), true)
  assert.deepEqual(snippetCapabilities(), { snippetSupport: true })
  assert.equal(index.SNIPPET_ENGINE_AVAILABLE, true)
  assert.equal(typeof index.expandSnippet, 'function')
  assert.equal(typeof index.parseSnippetFile, 'function')
})
