/**
 * 共享 snippet 展开器单测（`src/snippet.ts`）。
 *
 * 覆盖：首个 tabstop 光标与默认文本选区、$0 回退、重复/乱序 tabstop、嵌套与
 * choice、变量/转义及坏输入降级。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { expandSnippet } = await import('../lib/snippet.js')

test('expandSnippet：光标落在编号最小的非零 tabstop，并选中它的默认文本', () => {
  assert.deepEqual(expandSnippet('foo($1, $0)'), { text: 'foo(, )', cursorOffset: 4 })
  assert.deepEqual(expandSnippet('hello ${1:world}'), {
    text: 'hello world',
    cursorOffset: 6,
    selectionEndOffset: 11,
  })
  assert.deepEqual(expandSnippet('for ${1:item} in ${2:iterable}:'), {
    text: 'for item in iterable:',
    cursorOffset: 4,
    selectionEndOffset: 8,
  })
  assert.deepEqual(expandSnippet('${1:two} ${2:one}'), {
    text: 'two one',
    cursorOffset: 0,
    selectionEndOffset: 3,
  })
  assert.deepEqual(expandSnippet('${2:two}${1:one}'), {
    text: 'twoone',
    cursorOffset: 3,
    selectionEndOffset: 6,
  })
})

test('expandSnippet：重复 tabstop 取首次出现；没有选区的空占位符不产生 selectionEndOffset', () => {
  assert.deepEqual(expandSnippet('${1:a}${1:bb}'), {
    text: 'abb',
    cursorOffset: 0,
    selectionEndOffset: 1,
  })
  assert.deepEqual(expandSnippet('${1}${2}${3:end}'), { text: 'end', cursorOffset: 0 })
  assert.deepEqual(expandSnippet('x$1y'), { text: 'xy', cursorOffset: 1 })
  assert.deepEqual(expandSnippet('System.out.println(${1});'), {
    text: 'System.out.println();',
    cursorOffset: 19,
  })
})

test('expandSnippet：没有非零 tabstop 时回退 $0，再回退末尾', () => {
  assert.deepEqual(expandSnippet('$0tail'), { text: 'tail', cursorOffset: 0 })
  assert.deepEqual(expandSnippet('a$0b$0c'), { text: 'abc', cursorOffset: 1 })
  assert.deepEqual(expandSnippet('${0:end}tail'), { text: 'endtail', cursorOffset: 0 })
  assert.deepEqual(expandSnippet('plain'), { text: 'plain', cursorOffset: 5 })
  assert.deepEqual(expandSnippet('if ${1:ok}:$0'), {
    text: 'if ok:',
    cursorOffset: 3,
    selectionEndOffset: 5,
  })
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
  let deep = 'x'
  for (let i = 0; i < 20; i += 1) deep = `\${${i + 1}:${deep}}`
  const result = expandSnippet(deep)
  assert.equal(typeof result.text, 'string')
  assert.ok(result.text.length > 0 && result.text.length < 500)
  assert.ok(result.cursorOffset >= 0 && result.cursorOffset <= result.text.length)
  assert.ok((result.selectionEndOffset ?? result.cursorOffset) <= result.text.length)
})

test('expandSnippet：转义、坏输入、变量与未知变量语义保持', () => {
  assert.deepEqual(expandSnippet('\\$1 and $1'), { text: '$1 and ', cursorOffset: 7 })
  assert.deepEqual(expandSnippet('a\\\\b'), { text: 'a\\b', cursorOffset: 3 })
  assert.deepEqual(expandSnippet('\\} ${1:ok}'), {
    text: '} ok',
    cursorOffset: 2,
    selectionEndOffset: 4,
  })
  assert.equal(expandSnippet('open ${1:unclosed').text, 'open ${1:unclosed')
  assert.equal(expandSnippet('trailing \\').text, 'trailing \\')
  assert.deepEqual(
    expandSnippet('${TM_FILENAME} / ${TM_FILENAME_BASE} / ${UNKNOWN} / ${CUSTOM}', {
      TM_FILENAME: 'pkg/mod.py',
      TM_FILENAME_BASE: 'mod',
      CUSTOM: 'custom-value',
    }),
    { text: 'pkg/mod.py / mod / ${UNKNOWN} / custom-value', cursorOffset: 44 },
  )
  assert.deepEqual(expandSnippet('[${TM_FILENAME}]'), { text: '[]', cursorOffset: 2 })
  assert.deepEqual(expandSnippet('$NOT_A_VARIABLE'), { text: '$NOT_A_VARIABLE', cursorOffset: 15 })
  assert.deepEqual(expandSnippet('${CUSTOM}', { CUSTOM: '$1 ${UNKNOWN}' }), {
    text: '$1 ${UNKNOWN}',
    cursorOffset: 13,
  })
})
