// **文档身份 = URI**（ADR-0028 / 票 01）的回归。
//
// W7 删除 jdt 类源码提供者后，文档页签只剩外部只读源码（`file-external`）这一种
// 提供者；这里继续钉住通用模型：
//   · 注册表按 scheme 分派，未知 scheme 拒绝；
//   · 只读是提供者的能力位；
//   · 页签只存 URI（稳定 key 也还是它），标题由提供者从 URI 推出；
//   · 持久化：新形状往返一致，坏数据逐项降级。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

const { dom } = installDom()

const registry = await import('../../.scratch/client/client/documents/registry.js')
const store = await import('../../.scratch/client/client/tabs/store.js')

const EXTERNAL_URI = 'file:///opt/tools/node_modules/server/dist/typeshed/stdlib/builtins.pyi'
const EXTERNAL_URI_2 = 'file:///opt/tools/node_modules/server/dist/typeshed/stdlib/os.pyi'
const LEGACY_PREFIX = 'dsh-devtools:files:tabs:v1:'

let live

function reset() {
  store.unmountFileTabs()
  for (const key of [...dom.stored.keys()]) {
    if (key.startsWith(LEGACY_PREFIX)) dom.stored.delete(key)
  }
  live = new Map()
  store.mountFileTabs((options) => {
    live.set(options.id, typeof options.label === 'function' ? options.label() : options.label)
    return () => live.delete(options.id)
  })
  store.provideGroupView({ label: '文件', component: () => null })
}

function reloadPlugin() {
  store.unmountFileTabs()
  store.mountFileTabs((options) => {
    live.set(options.id, typeof options.label === 'function' ? options.label() : options.label)
    return () => live.delete(options.id)
  })
  store.provideGroupView({ label: '文件', component: () => null })
}

test.beforeEach(() => {
  reset()
})

test('★ 按 scheme 认领：file: 归 file-external；jdt 与未知 scheme / 相对路径一律不认领', () => {
  assert.equal(registry.documentProviderForUri('file:///w/src/a.ts')?.id, 'file-external')
  assert.deepEqual(registry.documentRefOf(EXTERNAL_URI), { uri: EXTERNAL_URI, provider: 'file-external' })
  assert.equal(registry.documentProviderForUri('jdt://contents/java.base/java.lang/String.class')?.id, 'jdt')
  assert.deepEqual(registry.documentRefOf('jdt://contents/java.base/java.lang/String.class'), {
    uri: 'jdt://contents/java.base/java.lang/String.class',
    provider: 'jdt',
  })
  assert.equal(registry.documentProviderForUri('https://example.invalid/a.ts'), undefined)
  assert.equal(registry.documentProviderForUri('src/A.java'), undefined)
  assert.equal(registry.documentProviderForUri(undefined), undefined)
  assert.equal(registry.documentRefOf('src/A.java'), undefined)
  assert.equal(registry.isDocumentUri(EXTERNAL_URI), true)
  assert.equal(registry.isDocumentUri('jdt://contents/java.base/java.lang/String.class'), true)
  assert.equal(registry.isDocumentUri('src/A.java'), false)
  assert.equal(registry.isDocumentUri(undefined), false)
})

test('★ 只读是提供者的能力位（不是"路径在区外"的副作用）', () => {
  const provider = registry.documentProviderOf({ uri: EXTERNAL_URI, provider: 'file-external' })
  assert.equal(provider?.readOnly, true, '外部文档声明只读')
  assert.equal(registry.documentProviderOf({ uri: EXTERNAL_URI, provider: 'no-such-provider' }), undefined)
})

test('★ 页签标题由提供者从 URI 推出（页签里不再存类身份字段）', () => {
  assert.equal(registry.documentLabelOf({ uri: EXTERNAL_URI, provider: 'file-external' }), 'builtins.pyi')
  assert.equal(registry.documentLabelOf({ uri: EXTERNAL_URI, provider: 'gone' }), 'builtins.pyi')
})

test('★ 打开文档页签：path = 文档 URI（稳定 key），document = { uri, provider }，固定只读', () => {
  store.openDocument({ sessionId: 'sess-a', uri: EXTERNAL_URI })
  const state = store.fileTabsState()
  assert.equal(state.preview, undefined, '文档不该进预览槽（会被下一次单击替换）')
  assert.equal(state.pinned.length, 1)
  assert.equal(state.pinned[0].kind, 'pinned')
  assert.equal(state.pinned[0].target.path, EXTERNAL_URI, '稳定 key = URI')
  assert.equal(state.pinned[0].target.root, '')
  assert.deepEqual(state.pinned[0].target.document, { uri: EXTERNAL_URI, provider: 'file-external' })
  assert.equal(Object.hasOwn(state.pinned[0].target, 'virtual'), false)
  assert.equal(store.labelOf(state.pinned[0].target), 'builtins.pyi')
  assert.equal(store.currentTarget()?.path, EXTERNAL_URI)
})

test('★ 反复打开同一个文档复用同一个页签（id 由 sessionId + URI 算）', () => {
  store.openDocument({ sessionId: 'sess-a', uri: EXTERNAL_URI })
  store.openDocument({ sessionId: 'sess-a', uri: EXTERNAL_URI })
  assert.equal(store.fileTabsState().pinned.length, 1, '同一个 URI 只应有一个页签')
  const id = store.fileTabsState().pinned[0].id
  assert.match(id, /^pin:/u)
  store.openDocument({ sessionId: 'sess-a', uri: EXTERNAL_URI_2 })
  assert.equal(store.fileTabsState().pinned.length, 2)
})

test('★ 没有提供者认领的 URI 不打开（不制造点了没反应的白页签）', () => {
  store.openDocument({ sessionId: 'sess-a', uri: 'https://example.invalid/x.py' })
  assert.equal(store.fileTabsState().pinned.length, 0)
  assert.equal(store.fileTabsState().preview, undefined)
  store.openDocument({ sessionId: 'sess-a', uri: 'jdt://contents/java.base/java.lang/String.class' })
  assert.equal(store.fileTabsState().pinned.length, 1)
  assert.deepEqual(store.fileTabsState().pinned[0].target.document, {
    uri: 'jdt://contents/java.base/java.lang/String.class',
    provider: 'jdt',
  })
  assert.equal(store.labelOf(store.fileTabsState().pinned[0].target), 'String · JDK · java.base')
})

test('★ 新形状往返：刷新后 document 原样恢复，标题不变', () => {
  store.openDocument({ sessionId: 'sess-a', uri: EXTERNAL_URI })
  reloadPlugin()
  store.setActiveSession('sess-a')
  const restored = store.fileTabsState().pinned[0]
  assert.deepEqual(restored?.target.document, { uri: EXTERNAL_URI, provider: 'file-external' })
  assert.equal(restored?.target.path, EXTERNAL_URI)
  assert.equal(store.labelOf(restored.target), 'builtins.pyi')
})

test('★ 坏掉的 document：只降级那一项，不丢整组页签、不抛错', () => {
  const legacy = {
    pinned: [
      { path: 'src/ok.ts', root: '/w' },
      { path: EXTERNAL_URI, root: '', document: { uri: EXTERNAL_URI, provider: 'gone' } },
      { path: 'https://example.invalid/a.py', root: '', document: { uri: 42 } },
      { path: 'src/tail.ts', root: '/w' },
    ],
    focus: 0,
  }
  dom.stored.set(`${LEGACY_PREFIX}sess-a`, JSON.stringify(legacy))
  reloadPlugin()
  store.setActiveSession('sess-a')
  const targets = store.fileTabsState().pinned.map((tab) => tab.target)
  assert.deepEqual(
    targets.map((target) => target.path),
    ['src/ok.ts', EXTERNAL_URI, 'https://example.invalid/a.py', 'src/tail.ts'],
    '坏数据只降级自己那一项，前后页签都还在',
  )
  assert.equal(targets[0]?.document, undefined)
  assert.equal(targets[1]?.document, undefined, '不认识的提供者 id 不当文档打开')
  assert.equal(targets[2]?.document, undefined, '残缺字段不当文档打开')
  store.openDocument({ sessionId: 'sess-a', uri: EXTERNAL_URI })
  const reopened = store.fileTabsState().pinned.find((tab) => tab.target.path === EXTERNAL_URI)
  assert.equal(store.labelOf(reopened.target), 'builtins.pyi')
  assert.deepEqual(reopened.target.document, { uri: EXTERNAL_URI, provider: 'file-external' })
})

test('★ 工作区外 file: 文档：URI 身份、文件名标题、跨刷新恢复', () => {
  store.openDocument({ sessionId: 'sess-a', uri: EXTERNAL_URI })
  const opened = store.fileTabsState().pinned[0]
  assert.deepEqual(opened.target.document, { uri: EXTERNAL_URI, provider: 'file-external' })
  assert.equal(opened.target.path, EXTERNAL_URI, '页签 key = 文档 URI')
  assert.equal(opened.target.root, '')
  assert.equal(store.labelOf(opened.target), 'builtins.pyi')

  reloadPlugin()
  store.setActiveSession('sess-a')
  const restored = store.fileTabsState().pinned.find((tab) => tab.target.document !== undefined)
  assert.deepEqual(restored?.target.document, { uri: EXTERNAL_URI, provider: 'file-external' }, '只读文档跨刷新恢复身份')
})
