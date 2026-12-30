// **票据 11：编辑器切换视图 / 卸载重挂时保留未保存草稿** 的回归。
//
// 真实失败链路：`useFileDoc` 的文本与保存态原本是组件局部 state；切到「对话」时
// `FileTabView` 卸载，未保存内容随之丢失，切回只能从磁盘重读。
//
// 修复要点（这里逐条钉住）：
//   1. 草稿仓库按页签身份 `sessionId + path + seq` 隔离，切视图卸载不清草稿；
//   2. 重挂时同步恢复文本 / dirty / 基线，**不重读磁盘覆盖草稿**；dirty 仍在
//      （`isPathDirty` 继续为 true，Follow 的 dirty 保护才成立）；
//   3. 同页签多视图（分栏 / 右栏内嵌 + 内容区）共享同一份草稿、同步文本；
//      不同 seq（固定 + 预览同路径）各自隔离，互不覆盖；
//   4. 显式重新载入 / 保存成干净 / 关闭页签（保存或放弃）/ 重新打开换 seq /
//      会话淘汰 / 插件卸载 都会清掉对应草稿，旧草稿不会复活到新打开的文件；
//   5. 干净文件卸载后重挂照旧从磁盘重读（外部改动会拿到）；
//   6. 已保存文本的换行归一 / 尾随换行 / 写盘内容不变（CRLF 仍写 LF，由宿主还原）。
//
// 被测代码是 `tsc` 编译到 `.scratch/client/` 的真实产物；React hook 用
// `hooks.mjs` 的最小运行器驱动真实实现（本仓库没有 jsdom / testing-library）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { installDom } from './dom.mjs'
import { createHookRoot } from './hooks.mjs'

const { dom } = installDom()

const { installWorkspaceFiles, uninstallWorkspaceFiles } = await import('../../.scratch/client/client/api.js')
const { installFilesClient, uninstallFilesClient } = await import('../../.scratch/client/client/remote.js')
const { savePath, canSavePath } = await import('../../.scratch/client/client/view/save-registry.js')
const drafts = await import('../../.scratch/client/client/view/drafts.js')
const docs = await import('../../.scratch/client/client/view/document.js')
const store = await import('../../.scratch/client/client/tabs/store.js')
const { FORCE_WRITE } = await import('../../.scratch/client/contract.js')

const CAPS = {
  maxEditableBytes: 2 * 1024 * 1024,
  pageBytes: 256 * 1024,
  uploadMaxBytes: 32 * 1024 * 1024,
  htmlPreview: true,
  wordWrap: false,
  previewMode: 'editor',
}

const targetOf = (path, seq = 1, sessionId = 'sess-a') => ({
  sessionId,
  path,
  root: '/ws',
  seq,
})

/**
 * 装一份假磁盘：`workspaceFiles.read/stat` + `devtoolsFiles.writeText`。
 *
 * @param initial - 初始文件内容（相对路径 → 文本）。
 * @param options - `beforeWrite`：写盘前的等待钩子（模拟慢写盘）。
 * @returns `{ files, calls }`。
 */
function installMockWorkspace(initial, options = {}) {
  const files = new Map(Object.entries(initial))
  const calls = { reads: [], stats: [], writes: [] }
  const relPath = (location) => {
    const absolute = typeof location === 'string' ? location : location.path
    return absolute.startsWith('/ws/') ? absolute.slice('/ws/'.length) : absolute
  }

  installFilesClient({
    workspaceRoot: async () => ({ ok: true, value: { root: '/ws' } }),
    writeText: async (sessionId, path, content, expectedVersion) => {
      calls.writes.push({ sessionId, path, content, expectedVersion })
      if (options.beforeWrite !== undefined) await options.beforeWrite({ path, content })
      files.set(path, content)
      return {
        ok: true,
        value: {
          version: 'v-next',
          operation: 'update',
          bytes: content.length,
          eol: options.writeEol ?? 'lf',
        },
      }
    },
  })

  installWorkspaceFiles({
    stat: async (sessionId, location) => {
      const path = relPath(location)
      calls.stats.push({ sessionId, path })
      if (!files.has(path)) {
        return { ok: false, error: { code: 'workspace-file/not-found', message: 'missing' } }
      }
      const text = files.get(path)
      return {
        ok: true,
        value: { absolutePath: `/ws/${path}`, version: 'v1', bytes: text.length },
      }
    },
    read: async (sessionId, location, range) => {
      const path = relPath(location)
      calls.reads.push({ sessionId, path, offset: range.offset, limit: range.limit })
      if (!files.has(path)) {
        return { ok: false, error: { code: 'workspace-file/not-found', message: 'missing' } }
      }
      const text = files.get(path)
      return {
        ok: true,
        value: {
          offset: range.offset,
          limit: range.limit,
          text,
          lines: text === '' ? 0 : text.split('\n').length,
          eof: true,
          absolutePath: `/ws/${path}`,
          version: 'v1',
          bytes: text.length,
        },
      }
    },
  })

  return { files, calls }
}

/** 页签平台桩（store 里需要注册面）。 */
let live

function resetStore() {
  store.unmountFileTabs()
  drafts.clearAllDrafts()
  for (const key of [...dom.stored.keys()]) {
    if (key.startsWith('dsh-devtools:files:tabs:v1:')) dom.stored.delete(key)
    if (key.startsWith('dsh-devtools:files:format-on-save:')) dom.stored.delete(key)
  }
  live = new Map()
  store.mountFileTabs((options) => {
    live.set(options.id, typeof options.label === 'function' ? options.label() : options.label)
    return () => {
      live.delete(options.id)
    }
  })
  store.provideGroupView({ label: '编辑器', component: () => null })
  dom.strip = undefined
}

/** 挂一个 `useFileDoc` 实例（相当于挂载一个 FileViewer）。 */
function mountDoc(target, caps = CAPS) {
  return createHookRoot(() => docs.useFileDoc(target, caps))
}

function fakeDraft(target, text) {
  return {
    text,
    saved: 'disk',
    bytes: undefined,
    eol: undefined,
    savedAt: undefined,
    kind: 'text',
  }
}

test.beforeEach(() => {
  uninstallWorkspaceFiles()
  uninstallFilesClient()
  resetStore()
})

// ─────────────────────── 纯草稿仓库：键与清理语义 ───────────────────────

test('草稿键按 session + path + seq 隔离；同路径不同 seq / 不同会话互不覆盖', () => {
  const k1 = drafts.draftKeyOf('s1', 'a.txt', 1)
  const k2 = drafts.draftKeyOf('s1', 'a.txt', 2)
  const k3 = drafts.draftKeyOf('s2', 'a.txt', 1)
  assert.notEqual(k1, k2)
  assert.notEqual(k1, k3)

  drafts.putDraft({ sessionId: 's1', path: 'a.txt', seq: 1 }, fakeDraft(targetOf('a.txt', 1), 'one'))
  drafts.putDraft({ sessionId: 's1', path: 'a.txt', seq: 2 }, fakeDraft(targetOf('a.txt', 2), 'two'))
  drafts.putDraft({ sessionId: 's2', path: 'a.txt', seq: 1 }, fakeDraft(targetOf('a.txt', 1, 's2'), 'other'))

  assert.equal(drafts.getDraft('s1', 'a.txt', 1)?.text, 'one')
  assert.equal(drafts.getDraft('s1', 'a.txt', 2)?.text, 'two')
  assert.equal(drafts.getDraft('s2', 'a.txt', 1)?.text, 'other')
  assert.equal(drafts.getDraft('s1', 'a.txt', 3), undefined)

  // 同一文件多个 seq 的草稿只算一个 dirty 文件；清掉一个另一份还在。
  assert.equal(drafts.dirtyCount(), 2, 's1/a.txt 与 s2/a.txt 两个文件')
  assert.equal(drafts.isPathDirty('s1', 'a.txt'), true)
  assert.equal(drafts.isPathDirty('s2', 'a.txt'), true)
  assert.equal(drafts.isPathDirty('s3', 'a.txt'), false)

  drafts.clearDraft('s1', 'a.txt', 1)
  assert.equal(drafts.isPathDirty('s1', 'a.txt'), true, 'seq=2 的草稿还在')
  drafts.clearDraft('s1', 'a.txt', 2)
  assert.equal(drafts.isPathDirty('s1', 'a.txt'), false)
  assert.equal(drafts.isPathDirty('s2', 'a.txt'), true, '另一个会话不受影响')
})

test('只存脏稿：text === saved 等价于清掉草稿；dirty 订阅只在布尔翻转时通知', () => {
  let dirtyCalls = 0
  let draftCalls = 0
  const offDirty = drafts.subscribeDirty(() => {
    dirtyCalls += 1
  })
  const offDraft = drafts.subscribeDraftChanges(() => {
    draftCalls += 1
  })
  try {
    drafts.putDraft({ sessionId: 's1', path: 'a.txt', seq: 1 }, fakeDraft(targetOf('a.txt'), 'edited'))
    assert.equal(drafts.isPathDirty('s1', 'a.txt'), true)
    assert.equal(dirtyCalls, 1, '0 → 1 通知一次')
    assert.equal(draftCalls, 1)

    // 同一路径的第二个 seq：文件级 dirty 没变，只通知草稿内容订阅者。
    drafts.putDraft({ sessionId: 's1', path: 'a.txt', seq: 2 }, fakeDraft(targetOf('a.txt', 2), 'edited 2'))
    assert.equal(dirtyCalls, 1, '仍 dirty，不重复通知 dirty 订阅')
    assert.equal(draftCalls, 2)

    // 更新同键内容也不翻转 dirty。
    drafts.putDraft({ sessionId: 's1', path: 'a.txt', seq: 1 }, fakeDraft(targetOf('a.txt'), 'edited again'))
    assert.equal(dirtyCalls, 1)
    assert.equal(draftCalls, 3)

    // 写回磁盘原文 → 不存草稿（等价于清除）。
    drafts.putDraft(
      { sessionId: 's1', path: 'a.txt', seq: 1 },
      { ...fakeDraft(targetOf('a.txt'), 'disk'), saved: 'disk' },
    )
    assert.equal(drafts.getDraft('s1', 'a.txt', 1), undefined)
    assert.equal(drafts.isPathDirty('s1', 'a.txt'), true, 'seq=2 的草稿还让文件 dirty')
    assert.equal(dirtyCalls, 1)

    drafts.clearDraft('s1', 'a.txt', 2)
    assert.equal(drafts.isPathDirty('s1', 'a.txt'), false)
    assert.equal(dirtyCalls, 2, '1 → 0 通知一次')
  } finally {
    offDirty()
    offDraft()
  }
})

test('clearDraftsForSession 只清目标会话；clearAllDrafts 清全部', () => {
  drafts.putDraft({ sessionId: 's1', path: 'a.txt', seq: 1 }, fakeDraft(targetOf('a.txt'), 'one'))
  drafts.putDraft({ sessionId: 's1', path: 'b.txt', seq: 2 }, fakeDraft(targetOf('b.txt', 2), 'two'))
  drafts.putDraft({ sessionId: 's2', path: 'a.txt', seq: 3 }, fakeDraft(targetOf('a.txt', 3, 's2'), 'other'))
  assert.equal(drafts.dirtyCount(), 3)

  drafts.clearDraftsForSession('s1')
  assert.equal(drafts.dirtyCount(), 1)
  assert.equal(drafts.isPathDirty('s1', 'a.txt'), false)
  assert.equal(drafts.isPathDirty('s1', 'b.txt'), false)
  assert.equal(drafts.isPathDirty('s2', 'a.txt'), true)

  drafts.clearAllDrafts()
  assert.equal(drafts.dirtyCount(), 0)
  assert.equal(drafts.getDraft('s2', 'a.txt', 3), undefined)
})

// ─────────────────────── 真实 hook：编辑 → 卸载 → 重挂 → 保存 ───────────────────────

test('★ 编辑 → 切到其它视图（卸载）→ 切回（重挂）：文本/dirty 保留，不重读磁盘，保存清草稿', async () => {
  const mock = installMockWorkspace({ 'a.txt': 'disk v1' })
  const target = targetOf('a.txt', 1)

  const first = mountDoc(target)
  await first.settle()
  assert.equal(first.latest.state.render.kind, 'text')
  assert.equal(first.latest.state.text, 'disk v1')
  assert.equal(first.latest.state.dirty, false)
  assert.equal(first.latest.state.saved, 'disk v1')
  const readsAfterLoad = mock.calls.reads.length

  first.latest.actions.setText('disk v1\nDIRTY2')
  await first.settle()
  assert.equal(first.latest.state.dirty, true)
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), true)
  assert.equal(drafts.dirtyCount(), 1)
  const savedDraft = drafts.getDraft('sess-a', 'a.txt', 1)
  assert.equal(savedDraft?.text, 'disk v1\nDIRTY2')
  assert.equal(savedDraft?.saved, 'disk v1')
  assert.equal(savedDraft?.kind, 'text')
  assert.equal(savedDraft?.eol, undefined)

  // 切到「对话」：FileTabView 卸载。dirty 必须还在（页签圆点 / Follow 保护）。
  first.unmount()
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), true, '卸载不能注销未保存状态')
  assert.equal(docs.dirtyCount(), 1)

  // 期间磁盘被 Agent 改成新版本：草稿不能被它覆盖。
  mock.files.set('a.txt', 'disk v2 from agent')

  const second = mountDoc(target)
  // 首帧（effect 之前）就同步恢复草稿：不闪 loading，也不闪磁盘版本。
  assert.equal(second.latest.state.text, 'disk v1\nDIRTY2')
  assert.equal(second.latest.state.dirty, true)
  assert.equal(second.latest.state.render.kind, 'text')
  await second.settle()
  assert.equal(second.latest.state.text, 'disk v1\nDIRTY2')
  assert.equal(second.latest.state.saved, 'disk v1')
  assert.equal(second.latest.state.dirty, true, '仍在草稿的 dirty 状态')
  assert.equal(mock.calls.reads.length, readsAfterLoad, '重挂不重读磁盘')
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), true, '重挂后 Follow 仍认为 dirty')

  // 保存：无条件写盘，写入的是草稿文本；成功后草稿清掉、dirty 归零。
  assert.equal(await second.latest.actions.save(), true)
  await second.settle()
  assert.equal(mock.calls.writes.length, 1)
  assert.deepEqual(mock.calls.writes[0], {
    sessionId: 'sess-a',
    path: 'a.txt',
    content: 'disk v1\nDIRTY2',
    expectedVersion: FORCE_WRITE,
  })
  assert.equal(second.latest.state.dirty, false)
  assert.equal(second.latest.state.saved, 'disk v1\nDIRTY2')
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), false)
  assert.equal(drafts.getDraft('sess-a', 'a.txt', 1), undefined)
  assert.equal(drafts.dirtyCount(), 0)

  // 保存后卸载再挂载：干净文件重新从磁盘读（拿到之后的外部改动）。
  second.unmount()
  mock.files.set('a.txt', 'disk v3 later')
  const third = mountDoc(target)
  await third.settle()
  assert.equal(third.latest.state.text, 'disk v3 later')
  assert.equal(third.latest.state.dirty, false)
  assert.equal(mock.calls.reads.length, readsAfterLoad + 1)
})

test('干净文件卸载重挂照旧从磁盘重读（没有草稿就不缓存旧内容）', async () => {
  const mock = installMockWorkspace({ 'a.txt': 'v1' })
  const target = targetOf('a.txt', 1)
  const first = mountDoc(target)
  await first.settle()
  assert.equal(first.latest.state.text, 'v1')
  first.unmount()
  mock.files.set('a.txt', 'v2')
  const second = mountDoc(target)
  // 干净文件首帧是 loading（没有草稿可恢复），随后读到磁盘新内容。
  assert.equal(second.latest.state.render.kind, 'loading')
  await second.settle()
  assert.equal(second.latest.state.text, 'v2')
  assert.equal(second.latest.state.dirty, false)
  assert.equal(mock.calls.reads.length, 2)
})

test('★ 显式「从磁盘重新载入」清草稿并读回磁盘版本', async () => {
  const mock = installMockWorkspace({ 'a.txt': 'disk v1' })
  const target = targetOf('a.txt', 1)
  const root = mountDoc(target)
  await root.settle()
  root.latest.actions.setText('local unsaved')
  await root.settle()
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), true)
  mock.files.set('a.txt', 'disk v2')

  root.latest.actions.reload()
  await root.settle()
  assert.equal(root.latest.state.text, 'disk v2')
  assert.equal(root.latest.state.dirty, false)
  assert.equal(root.latest.state.saved, 'disk v2')
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), false)
  assert.equal(drafts.getDraft('sess-a', 'a.txt', 1), undefined)
})

test('保存期间继续输入：写入发起保存时的文本，草稿基线推进且仍 dirty', async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const mock = installMockWorkspace(
    { 'a.txt': 'base' },
    {
      beforeWrite: () => gate,
    },
  )
  const target = targetOf('a.txt', 1)
  const root = mountDoc(target)
  await root.settle()

  root.latest.actions.setText('first')
  const saving = root.latest.actions.save()
  root.latest.actions.setText('second')
  release()
  assert.equal(await saving, true)
  await root.settle()

  assert.equal(mock.files.get('a.txt'), 'first', '磁盘落的是发起保存那一刻的快照')
  assert.equal(root.latest.state.text, 'second', '保存期间的新输入还在')
  assert.equal(root.latest.state.saved, 'first')
  assert.equal(root.latest.state.dirty, true)
  const draft = drafts.getDraft('sess-a', 'a.txt', 1)
  assert.equal(draft?.text, 'second')
  assert.equal(draft?.saved, 'first')

  root.unmount()
  const again = mountDoc(target)
  await again.settle()
  assert.equal(again.latest.state.text, 'second')
  assert.equal(again.latest.state.saved, 'first')
  assert.equal(again.latest.state.dirty, true)
})

// ─────────────────────── 多视图：共享 / 隔离 ───────────────────────

test('★ 同页签多视图（分栏 / 内嵌 + 内容区）共享同一份草稿并实时同步，不互相覆盖', async () => {
  const mock = installMockWorkspace({ 'a.txt': 'base' })
  const target = targetOf('a.txt', 1)

  const left = mountDoc(target)
  const right = mountDoc(target)
  await left.settle()
  await right.settle()
  assert.equal(left.latest.state.text, 'base')
  assert.equal(right.latest.state.text, 'base')

  // 左栏编辑 → 右栏看到同一份草稿（不是各自一份互相覆盖）。
  left.latest.actions.setText('from left')
  await left.settle()
  await right.settle()
  assert.equal(right.latest.state.text, 'from left')
  assert.equal(right.latest.state.dirty, true)
  assert.equal((drafts.getDraft('sess-a', 'a.txt', 1))?.text, 'from left')

  // 右栏继续编辑 → 左栏跟上。
  right.latest.actions.setText('from right')
  await left.settle()
  await right.settle()
  assert.equal(left.latest.state.text, 'from right')
  assert.equal((drafts.getDraft('sess-a', 'a.txt', 1))?.text, 'from right')

  // 关闭其中一个视图（卸载）不能清掉草稿：另一个视图仍然 dirty。
  left.unmount()
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), true)
  assert.equal(right.latest.state.text, 'from right')
  assert.equal(right.latest.state.dirty, true)

  // 剩下的视图保存 → 写最新文本，清草稿。
  assert.equal(await right.latest.actions.save(), true)
  await right.settle()
  assert.equal(mock.files.get('a.txt'), 'from right')
  assert.equal(right.latest.state.dirty, false)
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), false)

  // 切回时重新挂载的是干净文件 → 从磁盘读保存后的内容。
  const fresh = mountDoc(target)
  await fresh.settle()
  assert.equal(fresh.latest.state.text, 'from right')
  assert.equal(fresh.latest.state.dirty, false)
})

test('一个视图显式重载：同页签另一个视图也跟随重载，不会留着旧草稿状态', async () => {
  const mock = installMockWorkspace({ 'a.txt': 'v1' })
  const target = targetOf('a.txt', 1)
  const a = mountDoc(target)
  const b = mountDoc(target)
  await a.settle()
  await b.settle()
  a.latest.actions.setText('local')
  await a.settle()
  await b.settle()
  assert.equal(b.latest.state.text, 'local')
  mock.files.set('a.txt', 'v2')

  a.latest.actions.reload()
  await a.settle()
  await b.settle()
  assert.equal(a.latest.state.text, 'v2')
  assert.equal(b.latest.state.text, 'v2')
  assert.equal(a.latest.state.dirty, false)
  assert.equal(b.latest.state.dirty, false)
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), false)
  assert.equal(drafts.getDraft('sess-a', 'a.txt', 1), undefined)
})

test('★ 同一路径不同 seq（固定页签 + 新打开/预览）各有各的草稿，旧草稿不复活、不相互覆盖', async () => {
  const mock = installMockWorkspace({ 'a.txt': 'disk base' })
  const first = targetOf('a.txt', 1)
  const second = targetOf('a.txt', 2)
  const a = mountDoc(first)
  const b = mountDoc(second)
  await a.settle()
  await b.settle()

  a.latest.actions.setText('draft one')
  await a.settle()
  await b.settle()
  assert.equal(b.latest.state.text, 'disk base', '新 seq 读磁盘内容，不被旧草稿污染')
  assert.equal(b.latest.state.dirty, false)
  assert.equal(drafts.getDraft('sess-a', 'a.txt', 2), undefined)
  assert.equal(drafts.isPathDirty('sess-a', 'a.txt'), true)

  b.latest.actions.setText('draft two')
  await a.settle()
  await b.settle()
  assert.equal(a.latest.state.text, 'draft one', '两个 seq 的草稿互不覆盖')
  assert.equal(b.latest.state.text, 'draft two')
  assert.equal(drafts.getDraft('sess-a', 'a.txt', 1)?.text, 'draft one')
  assert.equal(drafts.getDraft('sess-a', 'a.txt', 2)?.text, 'draft two')

  // 只重载 seq=1：只清它的草稿、只它读盘；seq=2 的草稿原样保留。
  mock.files.set('a.txt', 'disk base updated')
  a.latest.actions.reload()
  await a.settle()
  await b.settle()
  assert.equal(a.latest.state.text, 'disk base updated')
  assert.equal(a.latest.state.dirty, false)
  assert.equal(b.latest.state.text, 'draft two')
  assert.equal(b.latest.state.dirty, true)
  assert.equal(drafts.getDraft('sess-a', 'a.txt', 1), undefined)
  assert.equal(drafts.getDraft('sess-a', 'a.txt', 2)?.text, 'draft two')
})

// ─────────────────────── store 生命周期：关闭 / 重开 / 淘汰 / 卸载 ───────────────────────

test('★ 关闭页签（放弃 + 保存并关闭）清掉草稿，重挂/重开不复活', async () => {
  const mock = installMockWorkspace({ 'a.txt': 'disk base' })
  resetStore()

  // ① 放弃并关闭：store.closeTab 清草稿。
  store.openFile({ sessionId: 'sess-a', path: 'a.txt', root: '/ws' }, 'pin')
  const tab1 = store.fileTabsState().pinned[0]
  const view1 = mountDoc(tab1.target)
  await view1.settle()
  view1.latest.actions.setText('unsaved discard me')
  await view1.settle()
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), true)
  store.closeTab(tab1.id)
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), false)
  assert.equal(drafts.getDraft('sess-a', 'a.txt', tab1.target.seq), undefined)
  view1.unmount()
  // 同一个 target 再挂（新打开会换 seq；这里是直接验证旧 key 无草稿）：读到磁盘。
  const afterDiscard = mountDoc(tab1.target)
  await afterDiscard.settle()
  assert.equal(afterDiscard.latest.state.text, 'disk base')
  assert.equal(afterDiscard.latest.state.dirty, false)
  afterDiscard.unmount()

  // ② 保存并关闭：FileTabView 的对话框走 savePath 再 closeTab。
  store.openFile({ sessionId: 'sess-a', path: 'a.txt', root: '/ws' }, 'pin')
  const tab2 = store.fileTabsState().pinned[0]
  const view2 = mountDoc(tab2.target)
  await view2.settle()
  view2.latest.actions.setText('saved on close')
  await view2.settle()
  assert.equal(canSavePath('sess-a', 'a.txt'), true)
  assert.equal(await savePath('sess-a', 'a.txt'), true)
  await view2.settle()
  assert.equal(mock.files.get('a.txt'), 'saved on close')
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), false)
  assert.equal(drafts.getDraft('sess-a', 'a.txt', tab2.target.seq), undefined)
  store.closeTab(tab2.id)
  view2.unmount()
  assert.equal(docs.dirtyCount(), 0)
})

test('★ 同文件重开（点击仍打开且 dirty 的页签）只激活：不换 seq、不丢草稿', async () => {
  const mock = installMockWorkspace({ 'a.txt': 'disk base' })
  resetStore()

  store.openFile({ sessionId: 'sess-a', path: 'a.txt', root: '/ws' }, 'pin')
  const before = store.fileTabsState().pinned[0]
  const view = mountDoc(before.target)
  await view.settle()
  view.latest.actions.setText('draft stays')
  await view.settle()
  view.unmount()
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), true)

  // 外部改了磁盘；用户从文件树再点一次同一个文件。不能把未保存内容冲掉。
  mock.files.set('a.txt', 'disk v2')
  store.openFile({ sessionId: 'sess-a', path: 'a.txt', root: '/ws' }, 'pin')
  const after = store.fileTabsState().pinned[0]
  assert.equal(after.target.seq, before.target.seq, 'dirty 重开不换 seq（否则查看器重挂会丢草稿）')
  assert.equal(drafts.getDraft('sess-a', 'a.txt', before.target.seq)?.text, 'draft stays')
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), true)

  const newView = mountDoc(after.target)
  await newView.settle()
  assert.equal(newView.latest.state.text, 'draft stays')
  assert.equal(newView.latest.state.saved, 'disk base')
  assert.equal(newView.latest.state.dirty, true, '重挂后仍是未保存草稿，未被磁盘新版本覆盖')
  newView.unmount()

  // 用 'single'（单击）再次打开同一路径也一样：已有 dirty 固定页签只激活。
  store.openFile({ sessionId: 'sess-a', path: 'a.txt', root: '/ws' }, 'single')
  assert.equal(store.fileTabsState().pinned[0].target.seq, before.target.seq)
  assert.equal(store.fileTabsState().preview, undefined)
  assert.equal(drafts.getDraft('sess-a', 'a.txt', before.target.seq)?.text, 'draft stays')
})

test('★ 干净文件重新打开（换 seq）读磁盘新内容；放弃关闭后重开不复活旧草稿', async () => {
  const mock = installMockWorkspace({ 'a.txt': 'disk base' })
  resetStore()

  store.openFile({ sessionId: 'sess-a', path: 'a.txt', root: '/ws' }, 'pin')
  const first = store.fileTabsState().pinned[0]
  const firstView = mountDoc(first.target)
  await firstView.settle()
  assert.equal(firstView.latest.state.text, 'disk base')
  firstView.unmount()

  // 干净页签 + 磁盘被外部修改 → 重新打开换 seq 并读磁盘新内容。
  mock.files.set('a.txt', 'disk v2')
  store.openFile({ sessionId: 'sess-a', path: 'a.txt', root: '/ws' }, 'pin')
  const second = store.fileTabsState().pinned[0]
  assert.notEqual(second.target.seq, first.target.seq, '干净重开要换 seq 以刷新内容')
  assert.equal(drafts.getDraft('sess-a', 'a.txt', first.target.seq), undefined)
  const secondView = mountDoc(second.target)
  await secondView.settle()
  assert.equal(secondView.latest.state.text, 'disk v2')
  assert.equal(secondView.latest.state.dirty, false)
  secondView.unmount()

  // 制造草稿 → 放弃并关闭（closeTab）→ 重新打开：旧的未保存内容不能复活。
  const dirtyView = mountDoc(second.target)
  await dirtyView.settle()
  dirtyView.latest.actions.setText('discarded draft')
  await dirtyView.settle()
  dirtyView.unmount()
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), true)
  store.closeTab(second.id)
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), false)
  assert.equal(drafts.getDraft('sess-a', 'a.txt', second.target.seq), undefined)

  mock.files.set('a.txt', 'disk v3')
  store.openFile({ sessionId: 'sess-a', path: 'a.txt', root: '/ws' }, 'pin')
  const third = store.fileTabsState().pinned[0]
  assert.notEqual(third.target.seq, second.target.seq)
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), false)
  const thirdView = mountDoc(third.target)
  await thirdView.settle()
  assert.equal(thirdView.latest.state.text, 'disk v3', '新打开读磁盘，不复活旧草稿')
  assert.equal(thirdView.latest.state.dirty, false)
  assert.equal(mock.files.get('a.txt'), 'disk v3')
  assert.equal(drafts.dirtyCount(), 0)
})

test('页签右键「重新载入」先清草稿再 openFile：显式重载仍换 seq 并读磁盘', async () => {
  const mock = installMockWorkspace({ 'a.txt': 'disk base' })
  resetStore()

  store.openFile({ sessionId: 'sess-a', path: 'a.txt', root: '/ws' }, 'pin')
  const before = store.fileTabsState().pinned[0]
  const view = mountDoc(before.target)
  await view.settle()
  view.latest.actions.setText('draft to reload away')
  await view.settle()
  view.unmount()
  mock.files.set('a.txt', 'disk v2')

  // reloadTab 的接线：显式重新载入 = 先 clearDraft，再 openFile（否则 dirty 重开只激活）。
  const source = readFileSync(new URL('../../src/client/tabs/FileTabView.tsx', import.meta.url), 'utf8')
  const fnStart = source.indexOf('function reloadTab(')
  assert.ok(fnStart >= 0)
  const clearAt = source.indexOf('clearDraft(', fnStart)
  const openAt = source.indexOf('openFile(', fnStart)
  assert.ok(clearAt > fnStart && openAt > clearAt, 'reloadTab 必须先 clearDraft 再 openFile')

  drafts.clearDraft('sess-a', 'a.txt', before.target.seq)
  store.openFile({ sessionId: 'sess-a', path: 'a.txt', root: '/ws' }, 'pin')
  const after = store.fileTabsState().pinned[0]
  assert.notEqual(after.target.seq, before.target.seq, '显式重载要换 seq 重读')
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), false)
  const reloaded = mountDoc(after.target)
  await reloaded.settle()
  assert.equal(reloaded.latest.state.text, 'disk v2')
  assert.equal(reloaded.latest.state.dirty, false)
})

test('closeOthers / closeToRight / closeAllTabs 清理被关页签的草稿，保留页签不受影响', () => {
  resetStore()
  store.openFile({ sessionId: 'sess-a', path: 'a.txt', root: '/ws' }, 'pin')
  store.openFile({ sessionId: 'sess-a', path: 'b.txt', root: '/ws' }, 'pin')
  store.openFile({ sessionId: 'sess-a', path: 'c.txt', root: '/ws' }, 'pin')
  const byPath = new Map(store.fileTabsState().pinned.map((tab) => [tab.target.path, tab]))
  const a = byPath.get('a.txt')
  const b = byPath.get('b.txt')
  const c = byPath.get('c.txt')
  for (const tab of [a, b, c]) {
    drafts.putDraft(
      { sessionId: tab.target.sessionId, path: tab.target.path, seq: tab.target.seq },
      fakeDraft(tab.target, `draft ${tab.target.path}`),
    )
  }
  // 固定页签顺序：新开的在前 [c, b, a]；closeToRight(a) 关掉 a 右边的 b、c？——
  // 按 orderedIds（固定现有顺序）里 a 在最后，所以 closeToRight(a) 没有可关的。
  // 用 c（最前）验证：关掉它右边的全部 = b 与 a。
  store.closeToRight(c.id)
  assert.equal(drafts.getDraft(c.target.sessionId, c.target.path, c.target.seq)?.text, 'draft c.txt')
  assert.equal(docs.isPathDirty('sess-a', 'a.txt'), false)
  assert.equal(docs.isPathDirty('sess-a', 'b.txt'), false)

  // 只留下 c，再放一个 b 进来，closeOthers(c) 应清掉 b。
  store.openFile({ sessionId: 'sess-a', path: 'b.txt', root: '/ws' }, 'pin')
  const b2 = store.fileTabsState().pinned.find((tab) => tab.target.path === 'b.txt')
  drafts.putDraft(
    { sessionId: 'sess-a', path: 'b.txt', seq: b2.target.seq },
    fakeDraft(b2.target, 'draft b2'),
  )
  store.closeOthers(c.id)
  assert.equal(docs.isPathDirty('sess-a', 'b.txt'), false)
  assert.equal(docs.isPathDirty('sess-a', 'c.txt'), true)

  store.closeAllTabs()
  assert.equal(docs.dirtyCount(), 0)
  assert.equal(docs.isPathDirty('sess-a', 'c.txt'), false)
})

test('★ 会话隔离：切换会话不串草稿；旧会话被 LRU 淘汰时清掉它的草稿', async () => {
  installMockWorkspace({ 'a.txt': 'disk' })
  resetStore()

  store.openFile({ sessionId: 's1', path: 'a.txt', root: '/ws' }, 'pin')
  const s1Seq = store.fileTabsState().pinned[0].target.seq
  drafts.putDraft({ sessionId: 's1', path: 'a.txt', seq: s1Seq }, fakeDraft(targetOf('a.txt', 1, 's1'), 's1 draft'))

  // 切到另一个会话、同相对路径：不继承 s1 的 dirty / 草稿。
  store.openFile({ sessionId: 's2', path: 'a.txt', root: '/ws' }, 'pin')
  const s2Seq = store.fileTabsState().pinned[0].target.seq
  assert.equal(docs.isPathDirty('s2', 'a.txt'), false)
  assert.equal(docs.isPathDirty('s1', 'a.txt'), true)
  assert.equal(drafts.getDraft('s1', 'a.txt', s1Seq)?.text, 's1 draft')

  // 切回 s1：页签还在，草稿也还在（同一页签身份，不是新打开）。
  store.setActiveSession('s1')
  assert.equal(store.fileTabsState().pinned[0].target.seq, s1Seq)
  assert.equal(drafts.getDraft('s1', 'a.txt', s1Seq)?.text, 's1 draft')

  // 再开 9 个会话把 s1 挤出 LRU（上限 8）：s1 的页签与草稿一起清掉。
  drafts.putDraft({ sessionId: 's2', path: 'a.txt', seq: s2Seq }, fakeDraft(targetOf('a.txt', s2Seq, 's2'), 's2 draft'))
  for (let index = 3; index <= 10; index += 1) {
    store.openFile({ sessionId: `s${index}`, path: `f${index}.txt`, root: '/ws' }, 'pin')
  }
  assert.equal(drafts.getDraft('s1', 'a.txt', s1Seq), undefined, '被淘汰会话的草稿清掉')
  assert.equal(docs.isPathDirty('s1', 'a.txt'), false)
  // s2 也是旧会话，一并被淘汰；它的草稿也不该留着。
  assert.equal(docs.isPathDirty('s2', 'a.txt'), false)
  assert.equal(docs.dirtyCount(), 0)
})

test('插件卸载（unmountFileTabs）清掉全部会话草稿', () => {
  resetStore()
  store.openFile({ sessionId: 's1', path: 'a.txt', root: '/ws' }, 'pin')
  store.openFile({ sessionId: 's2', path: 'b.txt', root: '/ws' }, 'pin')
  const seq1 = store.fileTabsState().pinned[0].target.seq
  drafts.putDraft({ sessionId: 's1', path: 'a.txt', seq: seq1 }, fakeDraft(targetOf('a.txt', seq1, 's1'), 'one'))
  drafts.putDraft({ sessionId: 's2', path: 'b.txt', seq: 99 }, fakeDraft(targetOf('b.txt', 99, 's2'), 'two'))
  assert.equal(docs.dirtyCount(), 2)

  store.unmountFileTabs()
  assert.equal(docs.dirtyCount(), 0)
  assert.equal(docs.isPathDirty('s1', 'a.txt'), false)
  assert.equal(docs.isPathDirty('s2', 'b.txt'), false)
  assert.equal(drafts.getDraft('s1', 'a.txt', seq1), undefined)
  assert.equal(drafts.getDraft('s2', 'b.txt', 99), undefined)
})

// ─────────────────────── 换行 / 尾随换行 / 字节不变 ───────────────────────

test('CRLF 文件：草稿保存归一后的 LF 文本与基线，写盘仍是 LF，不额外增删尾随换行', async () => {
  const mock = installMockWorkspace({ 'a.txt': 'line1\r\nline2\r\n' })
  const target = targetOf('a.txt', 1)
  const root = mountDoc(target)
  await root.settle()

  assert.equal(root.latest.state.text, 'line1\nline2\n', '载入侧行尾归一成 LF')
  assert.equal(root.latest.state.saved, 'line1\nline2\n')
  assert.equal(root.latest.state.dirty, false)

  root.latest.actions.setText('line1\nline2\nDIRTY2\n')
  await root.settle()
  const draft = drafts.getDraft('sess-a', 'a.txt', 1)
  assert.equal(draft?.text, 'line1\nline2\nDIRTY2\n')
  assert.equal(draft?.saved, 'line1\nline2\n')
  assert.equal(draft?.text.includes('\r'), false)
  assert.equal(draft?.saved.includes('\r'), false)

  // 卸载重挂后仍是同一份归一文本；保存写盘内容与编辑内容逐字节一致（尾随换行保留）。
  root.unmount()
  const again = mountDoc(target)
  await again.settle()
  assert.equal(again.latest.state.text, 'line1\nline2\nDIRTY2\n')
  assert.equal(await again.latest.actions.save(), true)
  await again.settle()
  assert.equal(mock.calls.writes.length, 1)
  assert.equal(mock.calls.writes[0].content, 'line1\nline2\nDIRTY2\n')
  assert.equal(mock.calls.writes[0].expectedVersion, FORCE_WRITE)
})
