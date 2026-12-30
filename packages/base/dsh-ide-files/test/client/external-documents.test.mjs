// **工作区外只读文档**（ADR-0028 / 票 02）：提供者认领 + 位置统一解析 + 列表。
//
// 这里钉的是"位置 → 提供者 → 打开文档"这条唯一解析：
//   · `file-external` 只认领工作区外的 `file:`；
//   · 区内目标仍然走文件页签（行为不变）；
//   · 老宿主没有 external 时按「有 path = 区内、无 path = 外部」降级；
//   · 没有提供者认领的 URI 得到 unsupported（调用方给可读提示）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()

const registry = await import('../../.scratch/client/client/documents/registry.js')
const provider = await import('../../.scratch/client/client/documents/file-external.js')
const openLocation = await import('../../.scratch/client/client/editor/open-location.js')
const choice = await import('../../.scratch/client/client/editor/location-choice.js')
const editorLanguage = await import('../../.scratch/client/client/editor/editor-language.js')

const EXTERNAL_URI = 'file:///opt/tools/node_modules/server/dist/typeshed/stdlib/builtins.pyi'
const JDT_URI = 'jdt://contents/java.base/java.lang/String.class'

// ─────────────────────────── 提供者：只认领工作区外 ───────────────────────────

test('★ file-external：认领工作区外的 file:，不认领区内 / 非 file scheme', () => {
  assert.equal(registry.documentRefOf(EXTERNAL_URI)?.provider, 'file-external')
  assert.equal(registry.documentRefOf('file:///ws/src/a.py', { workspaceRoot: '/ws' }), undefined, '区内 file: 不认领')
  assert.equal(registry.documentRefOf('file:///ws/src/a.py')?.provider, 'file-external', '根未知时先认领（恢复路径）')
  assert.equal(registry.documentRefOf('https://example.invalid/x.py'), undefined)
  assert.equal(registry.documentRefOf('jdt://contents/java.base/java.lang/String.class')?.provider, 'jdt')
})

test('★ file-external：标题 = 文件名（百分号转义解码）；旁路工具函数形状正确', () => {
  assert.equal(registry.documentLabelOf({ uri: EXTERNAL_URI, provider: 'file-external' }), 'builtins.pyi')
  assert.equal(
    registry.documentLabelOf({ uri: 'file:///opt/a%20b.pyi', provider: 'file-external' }),
    'a b.pyi',
  )
  assert.equal(provider.absolutePathOfFileUri(EXTERNAL_URI), '/opt/tools/node_modules/server/dist/typeshed/stdlib/builtins.pyi')
  assert.equal(provider.absolutePathOfFileUri('file:///C:/x/y.py'), 'C:/x/y.py')
  assert.equal(provider.absolutePathOfFileUri('https://x/y.py'), undefined)
  assert.equal(provider.fileNameOfFileUri('file:///bad%zz.py'), 'bad%zz.py', '坏转义不抛')
})

// ─────────────────────────── 跨版本降级：external 缺字段 ───────────────────────────

test('★ isExternalLocation：新字段优先；老宿主按有没有 path 降级（不造第三态）', () => {
  assert.equal(editorLanguage.isExternalLocation({ path: 'src/a.py' }), false)
  assert.equal(editorLanguage.isExternalLocation({ uri: 'file:///x.py' }), true)
  assert.equal(editorLanguage.isExternalLocation({ path: 'src/a.py', external: false }), false)
  assert.equal(editorLanguage.isExternalLocation({ path: 'src/a.py', external: true }), true)
})

// ─────────────────────────── 位置 → 打开计划 ───────────────────────────

test('★ planLocationOpen：区内 path → 文件；external/provider → 文档；未知 scheme → unsupported', () => {
  assert.deepEqual(
    openLocation.planLocationOpen({ path: 'src\\A.py', uri: 'file:///ws/src/A.py', line: 3, character: 0 }),
    { kind: 'file', path: 'src/A.py', line: 4 },
  )
  assert.deepEqual(openLocation.planLocationOpen({ uri: EXTERNAL_URI, line: 0, external: true }), {
    kind: 'document',
    uri: EXTERNAL_URI,
    line: 1,
  })
  // jdt 类源码提供者已恢复：jdt URI 走只读类源码文档。
  assert.deepEqual(openLocation.planLocationOpen({ uri: JDT_URI, line: 10, external: true }), {
    kind: 'document',
    uri: JDT_URI,
    line: 11,
  })
  assert.deepEqual(openLocation.planLocationOpen({ uri: JDT_URI, line: 0 }), {
    kind: 'document',
    uri: JDT_URI,
    line: 1,
  })
  assert.deepEqual(
    openLocation.planLocationOpen({ uri: 'zip://archive/x.py', line: 0, external: true }),
    { kind: 'unsupported', uri: 'zip://archive/x.py' },
  )
  // 显式 external=true 时即便带着 path 也不当工作区文件（新宿主说了算）。
  assert.equal(
    openLocation.planLocationOpen({ path: 'src/a.py', uri: EXTERNAL_URI, line: 0, external: true }).kind,
    'document',
  )
})

// ─────────────────────────── 引用列表：外部目标进列表 ───────────────────────────

test('★ 引用列表：external 目标进列表（URI 当身份）；老宿主「只有 uri」的裸目标保持不进', () => {
  const document = { path: 'src/a.py', text: 'x\ny\n' }
  const choices = choice.locationChoicesOf(document, [
    { path: 'src/b.py', uri: 'file:///ws/src/b.py', line: 1, character: 0 },
    { uri: EXTERNAL_URI, line: 4, character: 2, external: true },
    { uri: 'jdt://contents/java.base/java.lang/String.class', line: 0, character: 0 },
  ])
  assert.equal(choices.length, 2, '既没有 path 也没有 external 的老形状目标仍不进列表')
  assert.deepEqual(
    choices.map((item) => [item.kind, item.kind === 'file' ? item.path : item.uri, item.line]),
    [
      ['file', 'src/b.py', 2],
      ['document', EXTERNAL_URI, 5],
    ],
  )
  assert.equal(choices[1].displayName, 'builtins.pyi')
  assert.equal(choices[1].displayPath, '/opt/tools/node_modules/server/dist/typeshed/stdlib/builtins.pyi')
})

// ───────────────── 外部文档上的悬停 / 键位入口（ADR-0028 票 03） ─────────────────

test('★ 外部文档悬停：documentLocation(kind=hover) + 语言中立的目标识别；不退回 hover 端点', async () => {
  const { DOCUMENT_HOVER_SYNTAX } = await import('../../.scratch/client/client/editor/local-syntax.js')
  const { lookupHover } = await import('../../.scratch/client/client/editor/language-hover.js')
  const calls = []
  const api = {
    async status() {
      return { phase: 'ready', capabilities: {} }
    },
    async hover() {
      calls.push('hover')
      return 'workspace hover'
    },
    async documentLocation(...args) {
      calls.push(['documentLocation', ...args])
      return { kind: 'hover', text: '```python\ndef print(*values): ...\n```\nPrints the values.' }
    },
  }
  const target = { line: 2, character: 4, from: 24, to: 29, word: 'print' }
  const content = await lookupHover(
    api,
    { sessionId: 's-1', path: EXTERNAL_URI, target, paused: undefined },
    DOCUMENT_HOVER_SYNTAX,
  )
  assert.deepEqual(content, {
    signature: ['def print(*values): ...'],
    documentation: ['Prints the values.'],
  })
  assert.deepEqual(calls, [
    ['documentLocation', 's-1', EXTERNAL_URI, 2, 4, 'hover'],
  ])
})

test('★ 外部文档悬停：旧宿主缺 documentLocation → undefined（不退回按路径的 hover）', async () => {
  const { DOCUMENT_HOVER_SYNTAX } = await import('../../.scratch/client/client/editor/local-syntax.js')
  const { lookupHover } = await import('../../.scratch/client/client/editor/language-hover.js')
  const calls = []
  const api = {
    async status() {
      return { phase: 'ready', capabilities: {} }
    },
    async hover() {
      calls.push('hover')
      return 'workspace hover'
    },
  }
  const content = await lookupHover(
    api,
    {
      sessionId: 's-1',
      path: EXTERNAL_URI,
      target: { line: 0, character: 0, from: 0, to: 5, word: 'print' },
      paused: undefined,
    },
    DOCUMENT_HOVER_SYNTAX,
  )
  assert.equal(content, undefined)
  assert.deepEqual(calls, [], '外部文档的悬停不能按工作区路径发（宿主会拒绝）')
})

test('★ 提供者文档始终装 Ctrl+点击手势（旧宿主给可读提示，而不是点了没反应）', async () => {
  const { symbolNavigationEnabled, symbolNavExtensions } = await import(
    '../../.scratch/client/client/editor/symbol-nav.js'
  )
  assert.equal(symbolNavigationEnabled(EXTERNAL_URI, 'builtins.pyi'), true)
  assert.equal(symbolNavExtensions({ sessionId: 's-1', path: EXTERNAL_URI, fileName: 'builtins.pyi' }).length, 1)
})
