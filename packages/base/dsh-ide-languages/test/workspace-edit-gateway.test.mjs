/**
 * WorkspaceEditGateway 测试：文本编辑 + 资源操作（create/rename/delete/move）的预览、
 * 原子应用、按 token 回滚、冲突整体拒绝、中途失败回滚与未知/重复 token 的可读错误。
 *
 * 依赖编译后的 `../lib/host/workspace-edit-gateway.js` 与 shared 的 workspace-edit 纯函数。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { WorkspaceEditGateway } from '../lib/host/workspace-edit-gateway.js'
import { createMemoryWorkspaceHost } from './fixtures/memory-workspace-host.mjs'

const range = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } })

const INITIAL = {
  'a.txt': 'alpha beta\n',
  'b.txt': 'one\ntwo\n',
  'old.txt': 'old content\n',
}

const INITIAL_FILES = { ...INITIAL }

/** 多文件文本编辑 + create + rename 的混合事务。 */
function mixedEdit() {
  return {
    changes: [
      { uri: 'a.txt', edits: [{ range: range(0, 0, 0, 5), newText: 'ALPHA' }] },
      { uri: 'b.txt', edits: [{ range: range(1, 0, 1, 3), newText: 'TWO' }] },
    ],
    resourceOperations: [
      { kind: 'create', uri: 'generated/new.txt' },
      { kind: 'rename', oldUri: 'old.txt', newUri: 'moved.txt' },
    ],
  }
}

test('preview: multi-file text edits + create + rename, no writes', async () => {
  const host = createMemoryWorkspaceHost(INITIAL)
  const gateway = new WorkspaceEditGateway(host)
  const preview = await gateway.preview(mixedEdit())

  assert.equal(preview.ok, true)
  assert.deepEqual(preview.issues, [])
  assert.deepEqual(preview.files, [
    { uri: 'a.txt', kind: 'modify', before: 'alpha beta\n', after: 'ALPHA beta\n' },
    { uri: 'b.txt', kind: 'modify', before: 'one\ntwo\n', after: 'one\nTWO\n' },
    { uri: 'generated/new.txt', kind: 'create', after: '' },
    { uri: 'moved.txt', kind: 'rename', before: 'old content\n', from: 'old.txt', to: 'moved.txt' },
  ])
  for (const uri of ['a.txt', 'b.txt', 'generated/new.txt', 'old.txt', 'moved.txt']) {
    assert.ok(preview.affected.includes(uri), `affected should include ${uri}`)
  }
  // 预览不写盘：内容不变，host 未收到任何写/删/改名调用
  assert.deepEqual(host.snapshot(), INITIAL_FILES)
  const mutating = host.calls.filter((call) => ['writeFile', 'createFile', 'deleteFile', 'rename'].includes(call.op))
  assert.deepEqual(mutating, [])
})

test('apply records a journal token; revert restores every file and resource operation', async () => {
  const host = createMemoryWorkspaceHost(INITIAL)
  const gateway = new WorkspaceEditGateway(host)
  const result = await gateway.apply(mixedEdit())

  assert.equal(result.ok, true)
  assert.match(result.token, /^workspace-edit-/u)
  assert.equal(result.preview.ok, true)
  assert.deepEqual(
    result.journal.entries.map((entry) => entry.kind),
    ['write', 'write', 'create', 'rename'],
  )
  assert.deepEqual(gateway.journalOf(result.token), result.journal)
  assert.equal(gateway.journalOf('no-such-token'), undefined)
  assert.deepEqual(host.snapshot(), {
    'a.txt': 'ALPHA beta\n',
    'b.txt': 'one\nTWO\n',
    'generated/new.txt': '',
    'moved.txt': 'old content\n',
  })

  const reverted = await gateway.revert(result.token)
  assert.deepEqual(reverted, { ok: true, issues: [] })
  assert.deepEqual(host.snapshot(), INITIAL_FILES)
  assert.equal(gateway.journalOf(result.token), undefined)

  // 重复 revert：可读 issue、不抛
  const again = await gateway.revert(result.token)
  assert.equal(again.ok, false)
  assert.equal(again.issues.length, 1)
  assert.equal(again.issues[0].code, 'unknown-token')
  assert.match(again.issues[0].message, /already reverted/u)
  assert.ok(again.issues[0].message.includes(result.token))
})

test('unknown token revert returns a readable issue and does not touch files', async () => {
  const host = createMemoryWorkspaceHost(INITIAL)
  const gateway = new WorkspaceEditGateway(host)
  const result = await gateway.revert('missing-token')
  assert.equal(result.ok, false)
  assert.equal(result.issues[0].code, 'unknown-token')
  assert.ok(result.issues[0].message.includes('missing-token'))
  assert.deepEqual(host.calls, [])
  assert.deepEqual(host.snapshot(), INITIAL_FILES)
})

test('conflicts reject the whole edit with no writes: missing file / version / target exists / overlap / edit on deleted', async () => {
  // ① 缺文件：同一编辑里另一个文件的合法编辑也不能落盘
  {
    const host = createMemoryWorkspaceHost(INITIAL)
    const gateway = new WorkspaceEditGateway(host)
    const edit = {
      changes: [
        { uri: 'a.txt', edits: [{ range: range(0, 0, 0, 5), newText: 'ALPHA' }] },
        { uri: 'missing.txt', edits: [{ range: range(0, 0, 0, 0), newText: 'x' }] },
      ],
    }
    const preview = await gateway.preview(edit)
    assert.equal(preview.ok, false)
    assert.ok(preview.issues.some((issue) => issue.code === 'missing-file' && issue.uri === 'missing.txt'))
    const applied = await gateway.apply(edit)
    assert.equal(applied.ok, false)
    assert.ok(applied.issues.some((issue) => issue.code === 'missing-file'))
    assert.deepEqual(host.snapshot(), INITIAL_FILES)
    assert.equal(host.calls.filter((call) => call.op === 'writeFile').length, 0)
  }

  // ② 版本冲突
  {
    const host = createMemoryWorkspaceHost(INITIAL, { versions: { 'a.txt': 5 } })
    const gateway = new WorkspaceEditGateway(host)
    const edit = {
      changes: [{ uri: 'a.txt', version: 4, edits: [{ range: range(0, 0, 0, 5), newText: 'ALPHA' }] }],
    }
    const preview = await gateway.preview(edit)
    assert.equal(preview.ok, false)
    assert.ok(preview.issues.some((issue) => issue.code === 'version-conflict' && issue.uri === 'a.txt'))
    const applied = await gateway.apply(edit)
    assert.equal(applied.ok, false)
    assert.ok(applied.issues.some((issue) => issue.code === 'version-conflict'))
    assert.deepEqual(host.snapshot(), INITIAL_FILES)
    assert.equal(host.calls.filter((call) => call.op === 'writeFile').length, 0)
  }

  // ③ 目标已存在：create 不覆盖 + rename 到已存在文件
  {
    const host = createMemoryWorkspaceHost(INITIAL)
    const gateway = new WorkspaceEditGateway(host)
    const edit = {
      changes: [],
      resourceOperations: [
        { kind: 'create', uri: 'b.txt' },
        { kind: 'rename', oldUri: 'old.txt', newUri: 'a.txt' },
      ],
    }
    const preview = await gateway.preview(edit)
    assert.equal(preview.ok, false)
    assert.deepEqual(
      preview.issues.map((issue) => [issue.code, issue.uri]),
      [
        ['target-exists', 'b.txt'],
        ['target-exists', 'a.txt'],
      ],
    )
    const applied = await gateway.apply(edit)
    assert.equal(applied.ok, false)
    assert.deepEqual(host.snapshot(), INITIAL_FILES)
    assert.equal(host.calls.filter((call) => ['createFile', 'rename'].includes(call.op)).length, 0)
  }

  // ④ 重叠文本编辑
  {
    const host = createMemoryWorkspaceHost(INITIAL)
    const gateway = new WorkspaceEditGateway(host)
    const edit = {
      changes: [
        {
          uri: 'a.txt',
          edits: [
            { range: range(0, 0, 0, 5), newText: 'X' },
            { range: range(0, 3, 0, 8), newText: 'Y' },
          ],
        },
      ],
    }
    const preview = await gateway.preview(edit)
    assert.equal(preview.ok, false)
    assert.ok(preview.issues.some((issue) => issue.code === 'overlapping-edits' && issue.uri === 'a.txt'))
    const applied = await gateway.apply(edit)
    assert.equal(applied.ok, false)
    assert.ok(applied.issues.some((issue) => issue.code === 'overlapping-edits'))
    assert.deepEqual(host.snapshot(), INITIAL_FILES)
    assert.equal(host.calls.filter((call) => call.op === 'writeFile').length, 0)
  }

  // ⑤ 文本编辑指向被删除文件（结构冲突，预览即拒绝）
  {
    const host = createMemoryWorkspaceHost(INITIAL)
    const gateway = new WorkspaceEditGateway(host)
    const edit = {
      changes: [{ uri: 'a.txt', edits: [{ range: range(0, 0, 0, 0), newText: 'x' }] }],
      resourceOperations: [{ kind: 'delete', uri: 'a.txt' }],
    }
    const applied = await gateway.apply(edit)
    assert.equal(applied.ok, false)
    assert.ok(applied.issues.some((issue) => issue.code === 'edit-on-deleted-file'))
    assert.deepEqual(host.snapshot(), INITIAL_FILES)
    assert.equal(host.calls.filter((call) => call.op === 'deleteFile').length, 0)
  }

  // ⑥ 结构非法（changes 不是数组）
  {
    const host = createMemoryWorkspaceHost(INITIAL)
    const gateway = new WorkspaceEditGateway(host)
    const preview = await gateway.preview({ changes: 'nope' })
    assert.equal(preview.ok, false)
    assert.ok(preview.issues.some((issue) => issue.code === 'invalid-edit'))
  }
})

test('mid-apply failure rolls back every applied write/create/rename step', async () => {
  // ① rename 失败：之前完成的两次 write 与一次 create 全部回滚
  {
    const host = createMemoryWorkspaceHost(INITIAL)
    host.failNext('rename', (oldUri) => oldUri === 'old.txt', 'disk full during rename')
    const gateway = new WorkspaceEditGateway(host)
    const result = await gateway.apply(mixedEdit())

    assert.equal(result.ok, false)
    assert.equal(result.rolledBack, true)
    assert.equal(result.issues[0].code, 'apply-failed')
    assert.match(result.issues[0].message, /disk full during rename/u)
    assert.deepEqual(host.snapshot(), INITIAL_FILES)
    assert.equal(gateway.journalOf('workspace-edit-1'), undefined)
  }

  // ② create 失败（发生在文本编辑之后）：两次 write 回滚
  {
    const host = createMemoryWorkspaceHost(INITIAL)
    host.failNext('createFile', (uri) => uri === 'generated/new.txt', 'cannot create file')
    const gateway = new WorkspaceEditGateway(host)
    const result = await gateway.apply(mixedEdit())
    assert.equal(result.ok, false)
    assert.equal(result.rolledBack, true)
    assert.equal(result.issues[0].code, 'apply-failed')
    assert.deepEqual(host.snapshot(), INITIAL_FILES)
  }

  // ③ 回滚本身遇到一次失败：token 保留，重试成功后再失效
  {
    const host = createMemoryWorkspaceHost(INITIAL)
    const gateway = new WorkspaceEditGateway(host)
    const applied = await gateway.apply({
      changes: [{ uri: 'a.txt', edits: [{ range: range(0, 0, 0, 5), newText: 'ALPHA' }] }],
    })
    assert.equal(applied.ok, true)
    host.failNext('writeFile', (uri) => uri === 'a.txt', 'restore failed once')
    const failedRevert = await gateway.revert(applied.token)
    assert.equal(failedRevert.ok, false)
    assert.equal(failedRevert.issues[0].code, 'revert-failed')
    assert.ok(gateway.journalOf(applied.token) !== undefined, 'token stays while revert failed')
    const retried = await gateway.revert(applied.token)
    assert.deepEqual(retried, { ok: true, issues: [] })
    assert.deepEqual(host.snapshot(), INITIAL_FILES)
    assert.equal(gateway.journalOf(applied.token), undefined)
  }
})

test('move + delete resource operations preview, apply and revert', async () => {
  const initial = { 'dir/file.txt': 'data\n', 'trash.txt': 'bye\n' }
  const host = createMemoryWorkspaceHost(initial)
  const gateway = new WorkspaceEditGateway(host)
  const edit = {
    changes: [],
    resourceOperations: [
      { kind: 'move', oldUri: 'dir/file.txt', newUri: 'archive/file.txt' },
      { kind: 'delete', uri: 'trash.txt' },
    ],
  }
  const preview = await gateway.preview(edit)
  assert.equal(preview.ok, true)
  assert.deepEqual(preview.files, [
    { uri: 'archive/file.txt', kind: 'move', before: 'data\n', from: 'dir/file.txt', to: 'archive/file.txt' },
    { uri: 'trash.txt', kind: 'delete', before: 'bye\n' },
  ])
  assert.deepEqual(host.snapshot(), { 'dir/file.txt': 'data\n', 'trash.txt': 'bye\n' })

  const applied = await gateway.apply(edit)
  assert.equal(applied.ok, true)
  assert.deepEqual(
    applied.journal.entries.map((entry) => entry.kind),
    ['move', 'delete'],
  )
  assert.deepEqual(host.snapshot(), { 'archive/file.txt': 'data\n' })

  const reverted = await gateway.revert(applied.token)
  assert.deepEqual(reverted, { ok: true, issues: [] })
  assert.deepEqual(host.snapshot(), { 'dir/file.txt': 'data\n', 'trash.txt': 'bye\n' })
})

test('concurrent applies are serialized and get distinct tokens', async () => {
  const host = createMemoryWorkspaceHost({ 'a.txt': 'aaa\n', 'b.txt': 'bbb\n', 'c.txt': 'ccc\n' })
  const gateway = new WorkspaceEditGateway(host)
  const [first, second] = await Promise.all([
    gateway.apply({ changes: [{ uri: 'a.txt', edits: [{ range: range(0, 0, 0, 3), newText: 'AAA' }] }] }),
    gateway.apply({ changes: [{ uri: 'b.txt', edits: [{ range: range(0, 0, 0, 3), newText: 'BBB' }] }] }),
  ])
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.notEqual(first.token, second.token)
  assert.deepEqual(host.snapshot(), { 'a.txt': 'AAA\n', 'b.txt': 'BBB\n', 'c.txt': 'ccc\n' })
  assert.deepEqual(await gateway.revert(first.token), { ok: true, issues: [] })
  assert.deepEqual(await gateway.revert(second.token), { ok: true, issues: [] })
  assert.deepEqual(host.snapshot(), { 'a.txt': 'aaa\n', 'b.txt': 'bbb\n', 'c.txt': 'ccc\n' })
})
