/**
 * 重命名符号：编辑应用纯函数 + 键位/命令表 + 8 语言文案。
 *
 * 事件级提示表单由编辑器内真实交互覆盖；这里钉住最容易静默出错的部分：
 * LSP 行/列 → 偏移边界、乱序/重叠拒绝、跨文件编辑保持原顺序、默认键位与文案。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

const { applyTextEditsToText } = await import('../../.scratch/client/client/editor/rename-edits.js')
const { EDITOR_COMMANDS, templateBinding } = await import('../../.scratch/client/client/keymap/index.js')
const { zh, en, ja, es, fr, de, ru, pt } = await import('../../.scratch/client/client/locale/index.js')

installDom()
const { registerEditorBuffer } = await import('../../.scratch/client/client/editor/editor-buffers.js')
const { applyRenameWorkspaceEdit } = await import('../../.scratch/client/client/editor/rename.js')
const { installWorkspaceFiles, uninstallWorkspaceFiles } = await import('../../.scratch/client/client/api.js')
const { installFilesClient, uninstallFilesClient } = await import('../../.scratch/client/client/remote.js')

/** 一条 LSP 风格编辑。 */
function edit(startLine, startChar, endLine, endChar, newText) {
  return {
    range: {
      start: { line: startLine, character: startChar },
      end: { line: endLine, character: endChar },
    },
    newText,
  }
}

test('applyTextEditsToText：不同行 / 同行多处倒序替换，保留未涉及文本', () => {
  const text = 'let old = 1\nold += old\n// old remains in comment\n'
  const result = applyTextEditsToText(text, [
    edit(0, 4, 0, 7, 'fresh'),
    edit(1, 0, 1, 3, 'fresh'),
    edit(1, 7, 1, 10, 'fresh'),
  ])
  assert.deepEqual(result, {
    ok: true,
    changes: [
      { from: 4, to: 7, insert: 'fresh' },
      { from: 12, to: 15, insert: 'fresh' },
      { from: 19, to: 22, insert: 'fresh' },
    ],
    text: 'let fresh = 1\nfresh += fresh\n// old remains in comment\n',
  })
})

test('applyTextEditsToText：乱序输入按位置排序；零宽插入 / 删除 / 多行区间 / UTF-16 代理对', () => {
  const result = applyTextEditsToText('a\r\n', [])
  assert.deepEqual(result, { ok: true, changes: [], text: 'a\r\n' })
  const text = 'const x = x\nname = "😀x"'
  const applied = applyTextEditsToText(text, [
    edit(1, 8, 1, 11, 'y'), // 代理对占 2 个 UTF-16 码元；emoji + x 是 3 个码元
    edit(0, 6, 0, 7, 'longName'),
    edit(0, 0, 0, 0, 'export '),
    edit(0, 8, 1, 4, ';'),
  ])
  assert.equal(applied.ok, true, applied.ok ? '' : applied.message)
  if (applied.ok) {
    assert.equal(applied.text, 'export const longName ; = "y"')
  }
  const removed = applyTextEditsToText('abc\ndef', [edit(0, 2, 1, 2, '')])
  assert.deepEqual(removed, {
    ok: true,
    changes: [{ from: 2, to: 6, insert: '' }],
    text: 'abf',
  })
})

test('applyTextEditsToText：越界行列、倒序区间、重叠编辑整体拒绝且不产出半成品', () => {
  const invalid = [
    [edit(9, 0, 9, 1, 'x')], // 行不存在
    [edit(0, 999, 0, 999, 'x')], // 列超出行内容
    [edit(0, -1, 0, 1, 'x')],
    [edit(1, 0, 0, 0, 'x')], // end 在 start 前
    [edit(0.5, 0, 0, 1, 'x')],
  ]
  for (const edits of invalid) {
    const result = applyTextEditsToText('abc\ndef', edits)
    assert.equal(result.ok, false, JSON.stringify(edits))
    if (!result.ok) assert.ok(result.message.length > 0)
  }
  const overlap = applyTextEditsToText('abcdef', [edit(0, 1, 0, 4, 'x'), edit(0, 3, 0, 5, 'y')])
  assert.equal(overlap.ok, false)
  if (!overlap.ok) assert.match(overlap.message, /重叠/u)
  const duplicate = applyTextEditsToText('abc', [edit(0, 0, 0, 1, 'x'), edit(0, 0, 0, 1, 'y')])
  assert.equal(duplicate.ok, false)
})

test('★ 键位：Shift+F6 默认绑定到 editor.renameSymbol，命令表唯一且带 labelKey', () => {
  assert.deepEqual(templateBinding('editor.renameSymbol'), { code: 'F6', modifiers: ['shift'] })
  const matches = EDITOR_COMMANDS.filter((command) => command.id === 'editor.renameSymbol')
  assert.equal(matches.length, 1)
  assert.equal(matches[0].labelKey, 'keymap.editor.renameSymbol')
  assert.equal(matches[0].owner, 'editor')
  assert.ok(matches[0].run !== undefined)
  assert.deepEqual(matches[0].defaultBinding, { code: 'F6', modifiers: ['shift'] })
})

test('★ 8 语言字典：重命名提示 / 状态 / 键位标签键齐全且非空', () => {
  const keys = [
    'keymap.editor.renameSymbol',
    'symbol.renamePrompt',
    'symbol.renameConfirm',
    'symbol.renameCancel',
    'symbol.renameWorking',
    'symbol.renameEmpty',
    'symbol.renameNoSymbol',
    'symbol.renameUnsupported',
    'symbol.renameUnavailable',
    'symbol.renameFailed',
    'symbol.renameNoChanges',
    'symbol.renameApplied',
  ]
  for (const [language, dictionary] of Object.entries({ zh, en, ja, es, fr, de, ru, pt })) {
    for (const key of keys) {
      assert.equal(typeof dictionary[key], 'string', `${language} 缺 ${key}`)
      assert.ok(dictionary[key].trim().length > 0, `${language} 的 ${key} 为空`)
    }
    assert.match(dictionary['symbol.renameUnavailable'], /\{p1\}/u, `${language} 缺不可用原因占位符`)
    assert.match(dictionary['symbol.renameApplied'], /\{p1\}/u)
    assert.match(dictionary['symbol.renameApplied'], /\{p2\}/u)
  }
})

/** 极简 EditorView 替身：只实现重命名应用用到的文档 / dispatch 面。 */
function fakeEditorView(text) {
  let current = text
  const dispatched = []
  return {
    dom: { isConnected: true },
    state: { doc: { toString: () => current } },
    dispatch(spec) {
      dispatched.push(spec)
      if (spec.changes === undefined) return
      for (const change of [...spec.changes].sort((left, right) => right.from - left.from)) {
        current = current.slice(0, change.from) + change.insert + current.slice(change.to)
      }
    },
    text: () => current,
    dispatched,
  }
}

test('★ applyRenameWorkspaceEdit：挂载编辑器走事务（保留未保存），未挂载文件从 offset 1 读整份后写回', async () => {
  const view = fakeEditorView('const a = a\n')
  const release = registerEditorBuffer('s-rename', 'src/a.ts', view)
  const reads = []
  const writes = []
  installWorkspaceFiles({
    async read(sessionId, path, range) {
      reads.push({ sessionId, path, range })
      return {
        ok: true,
        value: { offset: range.offset, limit: range.limit, text: 'const b = 1\r\n', lines: 1, eof: true },
      }
    },
  })
  installFilesClient({
    async workspaceRoot() {
      return { ok: true, value: { root: '/ws' } }
    },
    async writeText(sessionId, path, content, expectedVersion) {
      writes.push({ sessionId, path, content, expectedVersion })
      return { ok: true, value: { version: 'v2', bytes: content.length } }
    },
  })
  try {
    const result = await applyRenameWorkspaceEdit('s-rename', {
      changes: [
        {
          path: 'src/a.ts',
          edits: [edit(0, 6, 0, 7, 'alpha')],
        },
        {
          path: 'src/b.ts',
          edits: [edit(0, 6, 0, 7, 'beta')],
        },
      ],
    })
    assert.deepEqual(result, { ok: true, files: 2, edits: 2 })
    assert.equal(view.text(), 'const alpha = a\n')
    assert.deepEqual(view.dispatched[0].changes, [{ from: 6, to: 7, insert: 'alpha' }])
    assert.equal(view.dispatched[0].userEvent, 'input.rename')
    assert.equal(writes.length, 1)
    assert.equal(writes[0].sessionId, 's-rename')
    assert.equal(writes[0].path, 'src/b.ts')
    assert.equal(writes[0].content, 'const beta = 1\n', '写回文本按 LF 应用，宿主负责还原原 EOL')
    assert.equal(writes[0].expectedVersion, '*', '打开中的旧草稿不应阻塞跨文件改名')
    assert.equal(reads.length, 1)
    assert.equal(reads[0].range.offset, 1, 'readTextPage 行号从 1 开始')
    assert.deepEqual(reads[0].path, { path: '/ws/src/b.ts' }, '0.4 宿主按 WorkspaceLocation 收绝对路径')
  } finally {
    release()
    uninstallWorkspaceFiles()
    uninstallFilesClient()
  }
})

test('applyRenameWorkspaceEdit：任一文件区间非法则整体拒绝，不改编辑器也不写盘', async () => {
  const view = fakeEditorView('const a = 1\n')
  const release = registerEditorBuffer('s-rename-bad', 'src/a.ts', view)
  const writes = []
  installWorkspaceFiles({
    async read(_sessionId, _path, range) {
      return { ok: true, value: { offset: range.offset, limit: range.limit, text: 'const b = 1\n', lines: 1, eof: true } }
    },
  })
  installFilesClient({
    async workspaceRoot() {
      return { ok: true, value: { root: '/ws' } }
    },
    async writeText(...args) {
      writes.push(args)
      return { ok: true, value: { version: 'v2', bytes: 0 } }
    },
  })
  try {
    const result = await applyRenameWorkspaceEdit('s-rename-bad', {
      changes: [
        { path: 'src/a.ts', edits: [edit(0, 6, 0, 7, 'alpha')] },
        { path: 'src/b.ts', edits: [edit(9, 0, 9, 1, 'beta')] },
      ],
    })
    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.message, /src\/b\.ts/u)
    assert.equal(view.dispatched.length, 0)
    assert.equal(view.text(), 'const a = 1\n')
    assert.equal(writes.length, 0)
  } finally {
    release()
    uninstallWorkspaceFiles()
    uninstallFilesClient()
  }
})
