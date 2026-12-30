/**
 * 票 04：编辑器内联诊断（`editor/diagnostics-extension.ts`）。
 *
 * 验收口径（票面 + spec §4.7）：
 * 1. 位置映射 `diagnosticRangeOf`：有 end 用区间（含跨行 / 越界钳制）；没有 end
 *    退化为「标识符边界 → 行尾」，中英标识符、空行、行尾位置都要稳；
 * 2. 严重级映射 error/warning/info/hint（未知值按 error，宁可按错误提示也不静默）；
 * 3. 数据同源：`lintDiagnosticsOf` 从 store 快照映射成 CodeMirror 诊断（同位置）；
 * 4. 能力位门控：只有「语言注册声明 diagnostics 能力位 + 该文件有语言服务」才挂
 *    扩展；其余语言返回空数组（不挂、不报错、不轮询）。
 *
 * 跑法：`npm test`（脚本先 build，再编译 client 到 `.scratch/client/`）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { afterEach, beforeEach } from 'node:test'
import { EditorState } from '@codemirror/state'
import { installDom } from './dom.mjs'
import {
  clearLanguageWorld,
  descriptorOf,
  installLanguageWorld,
  providersOfDescriptor,
} from './v2-language-world.mjs'

installDom()

const store = await import('../../.scratch/client/client/editor/diagnostics-store.js')
const extension = await import('../../.scratch/client/client/editor/diagnostics-extension.js')

/** 全能力位（假语言 `probe`）。 */
const ALL_CAPABILITIES = {
  navigation: true,
  references: true,
  structure: true,
  diagnostics: true,
  runAnchors: false,
  hover: true,
  completion: true,
  declaration: true,
  typeDefinition: true,
  workspaceSymbols: true,
}

/**
 * 一条语言描述（默认：`.probe` + 全能力位 + 有语言服务）。
 * @param overrides - 覆盖字段。
 * @returns 描述。
 */
function descriptor(overrides = {}) {
  return {
    languageId: 'probe',
    extensions: ['.probe'],
    capabilities: { ...ALL_CAPABILITIES },
    hasLanguageService: true,
    ...overrides,
  }
}

/**
 * 用 v2 注册表 + provider 目录装配语言世界（不再需要 v1 桥）。
 * @param options - `languages` 旧描述列表。
 */
async function installBridge({ languages = [descriptor()] } = {}) {
  await installLanguageWorld({
    descriptors: languages.map((item) => descriptorOf(item.languageId, item.extensions)),
    providers: languages.flatMap((item) => providersOfDescriptor(item)),
  })
}

/** 由文本造一个 CodeMirror Text（位置映射的输入）。 */
function docOf(text) {
  return EditorState.create({ doc: text }).doc
}

beforeEach(() => {
  store.resetDiagnosticsStore()
})

afterEach(async () => {
  store.resetDiagnosticsStore()
  await clearLanguageWorld()
})

// ─────────────────────────── 位置映射 ───────────────────────────

test('★ 有 end：按 LSP 区间映射（同一行）', () => {
  const doc = docOf('const abc = 1\n')
  assert.deepEqual(extension.diagnosticRangeOf(doc, { line: 0, character: 6, endLine: 0, endCharacter: 9 }), {
    from: 6,
    to: 9,
  })
  assert.equal(doc.sliceString(6, 9), 'abc')
})

test('★ 有 end：跨行区间', () => {
  const doc = docOf('aa\nbb\ncc')
  // line 0 char 1 → 偏移 1；line 2 char 1 → line2.from(6) + 1 = 7。
  assert.deepEqual(extension.diagnosticRangeOf(doc, { line: 0, character: 1, endLine: 2, endCharacter: 1 }), {
    from: 1,
    to: 7,
  })
})

test('★ 没有 end：标识符边界（中英都按"词"标）', () => {
  const ascii = docOf('foo bar')
  assert.deepEqual(extension.diagnosticRangeOf(ascii, { line: 0, character: 0 }), { from: 0, to: 3 })
  assert.equal(ascii.sliceString(0, 3), 'foo')

  const cjk = docOf('变量名 = 1')
  assert.deepEqual(extension.diagnosticRangeOf(cjk, { line: 0, character: 0 }), { from: 0, to: 3 })
  assert.equal(cjk.sliceString(0, 3), '变量名')

  // 从标识符中间开始：标到词尾（不回头覆盖已匹配的前缀）。
  assert.deepEqual(extension.diagnosticRangeOf(ascii, { line: 0, character: 1 }), { from: 1, to: 3 })
})

test('★ 没有 end：空白 / 行尾 / 空行退化为行尾（点标记，不抛）', () => {
  const doc = docOf('foo   \nbar')
  assert.deepEqual(extension.diagnosticRangeOf(doc, { line: 0, character: 4 }), { from: 4, to: 6 })
  // 行尾位置本身：from = 行尾，to 也是行尾（零长度，CodeMirror 允许）。
  assert.deepEqual(extension.diagnosticRangeOf(doc, { line: 0, character: 6 }), { from: 6, to: 6 })
  // 空行。
  const empty = docOf('a\n\nb')
  assert.deepEqual(extension.diagnosticRangeOf(empty, { line: 1, character: 0 }), { from: 2, to: 2 })
  assert.deepEqual(extension.diagnosticRangeOf(empty, { line: 1, character: 5 }), { from: 2, to: 2 })
})

test('★ 越界钳制：行号 / 列号超界不抛、end 在起点之前时退回兜底', () => {
  const doc = docOf('one\ntwo')
  // 行号超界 → 最后一行。
  assert.deepEqual(extension.diagnosticRangeOf(doc, { line: 99, character: 0 }), { from: 4, to: 7 })
  // 列号超界 → 行尾。
  assert.deepEqual(extension.diagnosticRangeOf(doc, { line: 0, character: 99 }), { from: 3, to: 3 })
  // end 在起点之前（坏数据）→ 按"没有 end"兜底：标识符边界。
  assert.deepEqual(
    extension.diagnosticRangeOf(doc, { line: 0, character: 0, endLine: 0, endCharacter: 0 }),
    { from: 0, to: 3 },
  )
  // end 行超界 → 钳到最后一行末尾。
  assert.deepEqual(
    extension.diagnosticRangeOf(doc, { line: 0, character: 0, endLine: 99, endCharacter: 99 }),
    { from: 0, to: 7 },
  )
})

// ─────────────────────────── 严重级 / 同源 ───────────────────────────

test('★ 严重级映射：四档原样透传，未知值按 error（不静默降级）', () => {
  for (const severity of ['error', 'warning', 'info', 'hint']) {
    assert.equal(extension.lintSeverityOf(severity), severity)
  }
  for (const value of [undefined, null, 'fatal', 3, {}]) {
    assert.equal(extension.lintSeverityOf(value), 'error')
  }
})

test('★ 同源：lintDiagnosticsOf 直接映射 store 快照（位置 / 严重级 / 来源一致）', () => {
  store.setV2Diagnostics('s-1', 'src/A.probe', [
    {
      path: 'src/A.probe',
      line: 0,
      character: 6,
      endLine: 0,
      endCharacter: 9,
      severity: 'warning',
      message: '未解析的符号',
      source: 'probe',
    },
  ])

  const mapped = extension.lintDiagnosticsOf(docOf('const abc = 1\n'), 's-1', 'src/A.probe')
  assert.deepEqual(mapped, [{ from: 6, to: 9, severity: 'warning', message: '未解析的符号', source: 'probe' }])
  assert.deepEqual(extension.lintDiagnosticsOf(docOf('x'), 's-1', 'src/other.probe'), [])
})

// ─────────────────────────── 能力位门控 ───────────────────────────

test('★ 门控：只有「diagnostics 能力位 + 语言服务」的文件才挂扩展', async () => {
  await installBridge({
    languages: [
      descriptor(),
      descriptor({
        languageId: 'plain',
        extensions: ['.plain'],
        capabilities: { ...ALL_CAPABILITIES, diagnostics: false },
      }),
      descriptor({ languageId: 'nosvc', extensions: ['.nosvc'], hasLanguageService: false }),
    ],
  })

  assert.equal(extension.diagnosticsEnabledFor('src/A.probe'), true)
  assert.equal(extension.diagnosticsEnabledFor('src/A.plain'), false, '能力位 false 不挂')
  assert.equal(extension.diagnosticsEnabledFor('src/A.nosvc'), false, '没有语言服务不挂')
  assert.equal(extension.diagnosticsEnabledFor('src/A.unknown'), false, '没有语言注册不挂')

  assert.ok(extension.diagnosticsExtensionsFor({ sessionId: 's-1', path: 'src/A.probe' }).length > 0)
  assert.deepEqual(extension.diagnosticsExtensionsFor({ sessionId: 's-1', path: 'src/A.plain' }), [])
  assert.deepEqual(extension.diagnosticsExtensionsFor({ sessionId: 's-1', path: 'src/A.nosvc' }), [])
  assert.deepEqual(extension.diagnosticsExtensionsFor({ sessionId: 's-1', path: 'src/A.unknown' }), [])
})

test('★ 无 v2 语言注册 / 无 provider：安静降级为空扩展，不抛', async () => {
  await clearLanguageWorld()
  assert.equal(extension.diagnosticsEnabledFor('src/A.probe'), false)
  assert.deepEqual(extension.diagnosticsExtensionsFor({ sessionId: 's-1', path: 'src/A.probe' }), [])
})

test('★ 扩展能塞进 EditorState（linter + 波浪线 + hover 装配不抛）', async () => {
  await installBridge()
  store.setV2Diagnostics('s-1', 'src/A.probe', [
    {
      path: 'src/A.probe',
      line: 0,
      character: 0,
      endLine: 0,
      endCharacter: 3,
      severity: 'error',
      message: 'boom',
    },
  ])
  const extensions = extension.diagnosticsExtensionsFor({ sessionId: 's-1', path: 'src/A.probe' })
  const state = EditorState.create({ doc: 'foo', extensions })
  assert.equal(state.doc.toString(), 'foo')
})

// ── 问题只在正文里画波浪线（不在 gutter 放图标）──────────────────────

test('★ 诊断不再往 gutter 里画图标（用户要求：行号栏别放报错/警告图标）', () => {
  const source = readFileSync(new URL('../../src/client/editor/diagnostics-extension.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /import \{[^}]*lintGutter/u, 'lintGutter 会自带一条独立竖列，已从装配里删掉')
  assert.doesNotMatch(source, /signalMarkers|GutterMarker/u, '诊断不再贡献 gutter 标记')
  // 扩展仍然只有 linter + store 插件 + 主题三件。
  assert.match(source, /return \[linter\(source\), storePlugin, LINT_THEME\]/u)
})
