/**
 * LSP 纯转换函数单测：Location/LocationLink、hover、completion、符号、签名、WorkspaceEdit v2
 * 资源操作、诊断严重级、代码动作（Command/CodeAction）、高亮/折叠/选择/semanticTokens/inlayHints，
 * 以及请求参数构造与能力映射。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  FEATURE_LSP_METHODS,
  FEATURE_SERVER_CAPABILITY_KEYS,
  LspConversionError,
  buildClientCapabilities,
  buildFeatureParams,
  buildInitializeParams,
  configurationValueOf,
  convertCallHierarchyIncomingCalls,
  convertCallHierarchyItem,
  convertCallHierarchyItems,
  convertCallHierarchyOutgoingCalls,
  convertCodeActions,
  convertCompletion,
  convertDocumentHighlights,
  convertDocumentSymbols,
  convertFeatureResult,
  convertFoldingRanges,
  convertHover,
  convertInlayHints,
  convertLocations,
  convertLspDiagnostic,
  convertPublishDiagnosticsParams,
  convertPullDiagnosticsResponse,
  convertSelectionRanges,
  convertSemanticTokens,
  convertSignatureHelp,
  convertTextEdits,
  convertTypeHierarchyItem,
  convertTypeHierarchyItems,
  convertWorkspaceEdit,
  convertWorkspaceSymbols,
  diagnosticsSupportMode,
  effectiveFeaturesFromServer,
  mapCompletionKind,
  mapDiagnosticSeverity,
  mapSymbolKind,
  hierarchyItemToLsp,
  semanticTokensLegendFromCapabilities,
  serverSupportsFeature,
  symbolKindToLsp,
} from '../lib/host/lsp/index.js'
import { FEATURE_IDS } from '@zhangzhian/dsh-ide-shared/language-v2'

const ROOT = '/workspace'
const RANGE = { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }
const FILE = 'file:///workspace/a.fakelang'
const range = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } })

test('convertLocations: Location, array, LocationLink (targetSelectionRange) and null', () => {
  assert.deepEqual(convertLocations(null, ROOT), [])
  assert.deepEqual(convertLocations(undefined, ROOT), [])
  // 单个 Location：file URI 归一为工作区相对路径
  assert.deepEqual(convertLocations({ uri: FILE, range: RANGE }, ROOT), [
    { uri: 'a.fakelang', range: RANGE },
  ])
  // 混合数组：Location + LocationLink（优先 targetSelectionRange 而非 targetRange）
  assert.deepEqual(
    convertLocations(
      [
        { uri: 'file:///workspace/b.fake', range: range(1, 0, 1, 2) },
        {
          targetUri: 'file:///workspace/c.fake',
          targetRange: range(0, 0, 9, 0),
          targetSelectionRange: range(2, 3, 2, 6),
          originSelectionRange: range(0, 0, 0, 1),
        },
        // root 之外的 URI 原样保留
        { uri: 'file:///outside/lib.d.ts', range: range(0, 0, 0, 1) },
        // 坏条目跳过
        { uri: 'file:///workspace/bad.fake', range: { start: { line: 3, character: 0 }, end: { line: 1, character: 0 } } },
        42,
      ],
      ROOT,
    ),
    [
      { uri: 'b.fake', range: range(1, 0, 1, 2) },
      { uri: 'c.fake', range: range(2, 3, 2, 6) },
      { uri: 'file:///outside/lib.d.ts', range: range(0, 0, 0, 1) },
    ],
  )
  // 顶层非法形状 → LspConversionError
  assert.throws(() => convertLocations(42, ROOT), LspConversionError)
})

test('convertHover: MarkupContent, string, MarkedString[] and null', () => {
  assert.equal(convertHover(null), null)
  assert.deepEqual(convertHover({ contents: { kind: 'markdown', value: '**hi**' }, range: RANGE }), {
    contents: { kind: 'markdown', value: '**hi**' },
    range: RANGE,
  })
  assert.deepEqual(convertHover({ contents: 'plain text' }), {
    contents: { kind: 'plaintext', value: 'plain text' },
  })
  assert.deepEqual(
    convertHover({
      contents: ['first', { language: 'ts', value: 'const a = 1' }, { kind: 'markdown', value: '**second**' }],
    }),
    {
      contents: { kind: 'plaintext', value: 'first\n\nconst a = 1\n\n**second**' },
    },
  )
  assert.deepEqual(convertHover({ contents: [{ kind: 'markdown', value: 'a' }, { kind: 'markdown', value: 'b' }] }), {
    contents: { kind: 'markdown', value: 'a\n\nb' },
  })
  // 空内容 = 没有 hover
  assert.equal(convertHover({ contents: [] }), null)
  assert.equal(convertHover({ contents: '' }), null)
  // 坏形状 → 转换错误（invalid-response）
  assert.throws(() => convertHover({ contents: 42 }), LspConversionError)
  assert.throws(() => convertHover(42), LspConversionError)
})

test('convertCompletion: kinds, snippet format, textEdit/additionalTextEdits, command, data', () => {
  const result = convertCompletion({
    isIncomplete: true,
    items: [
      {
        label: 'fakeCompletion',
        kind: 3,
        detail: 'detail',
        documentation: { kind: 'markdown', value: 'docs' },
        insertText: 'fake(${1:arg})',
        insertTextFormat: 2,
        textEdit: { range: range(0, 0, 0, 4), newText: 'fake(${1:arg})' },
        additionalTextEdits: [
          { range: range(1, 0, 1, 0), newText: 'import fake\n' },
          { range: 'bad', newText: 'dropped' },
        ],
        command: { title: 'Run fake', command: 'fake.run', arguments: [1] },
        filterText: 'fake',
        sortText: '0001',
        data: { id: 42 },
      },
      { label: 'plain', kind: 99, insertTextFormat: 1, insertText: 'plain' },
      { label: 'insertReplace', textEdit: { insert: range(0, 0, 0, 1), replace: range(0, 0, 0, 4), newText: 'rep' } },
      { label: 'documented', documentation: 'as string', kind: 'customKind' },
      { kind: 3 }, // 缺 label → 丢弃
    ],
  })
  assert.equal(result.isIncomplete, true)
  assert.equal(result.items.length, 4)
  assert.deepEqual(result.items[0], {
    label: 'fakeCompletion',
    kind: 'function',
    detail: 'detail',
    documentation: { kind: 'markdown', value: 'docs' },
    insertText: 'fake(${1:arg})',
    insertTextFormat: 'snippet',
    textEdit: { range: range(0, 0, 0, 4), newText: 'fake(${1:arg})' },
    additionalTextEdits: [{ range: range(1, 0, 1, 0), newText: 'import fake\n' }],
    command: { title: 'Run fake', command: 'fake.run', arguments: [1] },
    filterText: 'fake',
    sortText: '0001',
    data: { id: 42 },
  })
  assert.equal(result.items[1].kind, 'kind-99')
  assert.equal(result.items[1].insertTextFormat, 'plainText')
  // InsertReplaceEdit 归一成 shared TextEdit（用 replace 区间）
  assert.deepEqual(result.items[2].textEdit, { range: range(0, 0, 0, 4), newText: 'rep' })
  assert.equal(result.items[3].documentation, 'as string')
  assert.equal(result.items[3].kind, 'customKind')
  // CompletionItem[] 形状
  assert.deepEqual(convertCompletion([{ label: 'a' }]), { isIncomplete: false, items: [{ label: 'a' }] })
  assert.deepEqual(convertCompletion(null), { isIncomplete: false, items: [] })
  assert.throws(() => convertCompletion('nope'), LspConversionError)
  assert.equal(mapCompletionKind(15), 'snippet')
  assert.equal(mapCompletionKind(undefined), undefined)
})

test('convertDocumentSymbols: hierarchical DocumentSymbol and flat SymbolInformation', () => {
  const hierarchical = convertDocumentSymbols(
    [
      {
        name: 'FakeClass',
        detail: 'class detail',
        kind: 5,
        range: range(0, 0, 4, 0),
        selectionRange: range(0, 6, 0, 11),
        children: [
          { name: 'fakeMethod', kind: 6, range: range(1, 2, 2, 3), selectionRange: range(1, 2, 1, 8) },
          { name: 'badChild', kind: 6 },
        ],
      },
      { name: 'weird', kind: 99, range: range(5, 0, 5, 1), selectionRange: range(5, 0, 5, 1) },
    ],
    ROOT,
  )
  assert.deepEqual(hierarchical, [
    {
      name: 'FakeClass',
      detail: 'class detail',
      kind: 'class',
      range: range(0, 0, 4, 0),
      selectionRange: range(0, 6, 0, 11),
      children: [{ name: 'fakeMethod', kind: 'method', range: range(1, 2, 2, 3), selectionRange: range(1, 2, 1, 8) }],
    },
    { name: 'weird', kind: 'kind-99', range: range(5, 0, 5, 1), selectionRange: range(5, 0, 5, 1) },
  ])

  const flat = convertDocumentSymbols(
    [
      {
        name: 'LegacyClass',
        kind: 5,
        location: { uri: FILE, range: range(1, 0, 1, 10) },
        containerName: 'module.legacy',
      },
      { name: 'bad', kind: 5, location: { uri: FILE } },
    ],
    ROOT,
  )
  assert.deepEqual(flat, [
    {
      name: 'LegacyClass',
      detail: 'module.legacy',
      kind: 'class',
      range: range(1, 0, 1, 10),
      selectionRange: range(1, 0, 1, 10),
    },
  ])
  assert.deepEqual(convertDocumentSymbols(null, ROOT), [])
  assert.throws(() => convertDocumentSymbols({}, ROOT), LspConversionError)
  assert.equal(mapSymbolKind(12), 'function')
  assert.equal(mapSymbolKind(26), 'typeParameter')
  assert.equal(mapSymbolKind(undefined), undefined)
})

test('convertWorkspaceSymbols: WorkspaceSymbol[]/SymbolInformation[] normalized', () => {
  assert.deepEqual(
    convertWorkspaceSymbols(
      [
        { name: 'FakeClass', kind: 5, location: { uri: FILE, range: range(1, 0, 1, 10) }, containerName: 'fake' },
        { name: 'FakeFn', kind: 12, location: { uri: 'file:///workspace/lib/fn.fake', range: range(0, 0, 0, 4) } },
        { name: 'noRange', kind: 12, location: { uri: FILE } }, // 3.17 无 range → 跳过
        { name: 'bad', kind: 12, location: { uri: FILE, range: 'bad' } },
      ],
      ROOT,
    ),
    [
      {
        name: 'FakeClass',
        kind: 'class',
        location: { uri: 'a.fakelang', range: range(1, 0, 1, 10) },
        containerName: 'fake',
      },
      { name: 'FakeFn', kind: 'function', location: { uri: 'lib/fn.fake', range: range(0, 0, 0, 4) } },
    ],
  )
  assert.deepEqual(convertWorkspaceSymbols(null, ROOT), [])
  assert.throws(() => convertWorkspaceSymbols({}, ROOT), LspConversionError)
})

test('convertSignatureHelp: labels, parameter tuples, docs and active indexes', () => {
  assert.equal(convertSignatureHelp(null), null)
  assert.deepEqual(
    convertSignatureHelp({
      signatures: [
        {
          label: 'fake(a: number, b: string)',
          documentation: { kind: 'markdown', value: 'signature doc' },
          parameters: [
            { label: [5, 6], documentation: 'param doc' },
            { label: 'b: string', documentation: { kind: 'plaintext', value: 'b doc' } },
            { label: [1, 2, 3] },
          ],
        },
        { label: 42 },
      ],
      activeSignature: 0,
      activeParameter: 1.9,
    }),
    {
      signatures: [
        {
          label: 'fake(a: number, b: string)',
          documentation: { kind: 'markdown', value: 'signature doc' },
          parameters: [
            { label: [5, 6], documentation: 'param doc' },
            { label: 'b: string', documentation: { kind: 'plaintext', value: 'b doc' } },
          ],
        },
      ],
      activeSignature: 0,
      activeParameter: 1,
    },
  )
  assert.throws(() => convertSignatureHelp({}), LspConversionError)
})

test('convertWorkspaceEdit: changes object and documentChanges with create/rename/move/delete', () => {
  // changes 对象（URI → TextEdit[]）
  assert.deepEqual(
    convertWorkspaceEdit(
      {
        changes: {
          [FILE]: [{ range: range(0, 0, 0, 4), newText: 'renamed' }],
          'file:///workspace/src/b.fake': [{ range: range(1, 0, 1, 1), newText: 'x', annotationId: 'ignored' }],
        },
      },
      ROOT,
    ),
    {
      changes: [
        { uri: 'a.fakelang', edits: [{ range: range(0, 0, 0, 4), newText: 'renamed' }] },
        { uri: 'src/b.fake', edits: [{ range: range(1, 0, 1, 1), newText: 'x' }] },
      ],
    },
  )

  // documentChanges：TextDocumentEdit + 资源操作（Create / Rename / Move / Delete）
  const edit = convertWorkspaceEdit(
    {
      documentChanges: [
        {
          textDocument: { uri: FILE, version: 7 },
          edits: [{ range: range(0, 0, 0, 4), newText: 'renamed' }],
        },
        { textDocument: { uri: 'file:///workspace/b.fake', version: 2 }, edits: [{ range: range(0, 0, 0, 0), newText: 'y' }] },
        { textDocument: { uri: FILE, version: 8 }, edits: [{ range: range(1, 0, 1, 0), newText: 'z' }] },
        { kind: 'create', uri: 'file:///workspace/generated/new.fake', options: { overwrite: true } },
        { kind: 'create', uri: 'file:///workspace/generated/plain.fake' },
        { kind: 'rename', oldUri: 'file:///workspace/old.fake', newUri: 'file:///workspace/new.fake', options: { overwrite: true } },
        { kind: 'move', oldUri: 'file:///workspace/dir/a.fake', newUri: 'file:///workspace/archive/a.fake' },
        { kind: 'delete', uri: 'file:///workspace/gone.fake', options: { recursive: true } },
      ],
    },
    ROOT,
  )
  assert.deepEqual(edit, {
    changes: [
      // 同一 URI 的多次 TextDocumentEdit 合并；version 取首次给出的 7
      {
        uri: 'a.fakelang',
        version: 7,
        edits: [
          { range: range(0, 0, 0, 4), newText: 'renamed' },
          { range: range(1, 0, 1, 0), newText: 'z' },
        ],
      },
      { uri: 'b.fake', version: 2, edits: [{ range: range(0, 0, 0, 0), newText: 'y' }] },
    ],
    resourceOperations: [
      { kind: 'create', uri: 'generated/new.fake', overwrite: true },
      { kind: 'create', uri: 'generated/plain.fake' },
      { kind: 'rename', oldUri: 'old.fake', newUri: 'new.fake', overwrite: true },
      { kind: 'move', oldUri: 'dir/a.fake', newUri: 'archive/a.fake' },
      { kind: 'delete', uri: 'gone.fake', recursive: true },
    ],
  })

  // 明确 null → null；documentsChanges 优先于 changes
  assert.equal(convertWorkspaceEdit(null, ROOT), null)
  assert.deepEqual(
    convertWorkspaceEdit(
      {
        changes: { [FILE]: [{ range: range(0, 0, 0, 1), newText: 'ignored' }] },
        documentChanges: [{ textDocument: { uri: FILE }, edits: [{ range: range(0, 0, 0, 1), newText: 'used' }] }],
      },
      ROOT,
    ),
    { changes: [{ uri: 'a.fakelang', edits: [{ range: range(0, 0, 0, 1), newText: 'used' }] }] },
  )

  // 写操作不半截接受：非法文本编辑 / 未知资源操作 → 整体抛错
  assert.throws(
    () => convertWorkspaceEdit({ changes: { [FILE]: [{ range: 'bad', newText: 'x' }] } }, ROOT),
    LspConversionError,
  )
  assert.throws(
    () => convertWorkspaceEdit({ documentChanges: [{ kind: 'annotate', uri: FILE }] }, ROOT),
    LspConversionError,
  )
  assert.throws(() => convertWorkspaceEdit('not-an-edit', ROOT), LspConversionError)
})

test('convertTextEdits: null → [], valid edits kept, any invalid edit rejects', () => {
  assert.deepEqual(convertTextEdits(null), [])
  assert.deepEqual(convertTextEdits([{ range: RANGE, newText: 'x' }]), [{ range: RANGE, newText: 'x' }])
  assert.throws(() => convertTextEdits([{ range: RANGE, newText: 'ok' }, { range: RANGE }]), LspConversionError)
  assert.throws(() => convertTextEdits({}), LspConversionError)
})

test('convertCodeActions: CodeAction with WorkspaceEdit v2 resources, diagnostics and bare Commands', () => {
  const result = convertCodeActions(
    [
      {
        title: 'Fix fake',
        kind: 'quickfix',
        diagnostics: [
          {
            range: RANGE,
            severity: 2,
            code: 'W1',
            source: 'fake-lsp',
            message: 'warning diag',
            tags: [1, 2, 99],
          },
        ],
        isPreferred: true,
        edit: {
          documentChanges: [
            { textDocument: { uri: FILE, version: 3 }, edits: [{ range: RANGE, newText: 'fixed' }] },
            { kind: 'create', uri: 'file:///workspace/generated/action.fake' },
          ],
        },
      },
      // 裸 LSP Command → shared CodeAction { title, command: { title, command, arguments } }
      { title: 'Run fake command', command: 'fake.command', arguments: [1, 'two'] },
      {
        title: 'Refactor fake',
        kind: 'refactor',
        command: { title: 'Apply refactor', command: 'fake.refactor', arguments: ['x'] },
      },
      { title: 'no fields' },
      { command: 'fakeless' }, // 缺 title → 丢弃
    ],
    { root: ROOT, uri: 'a.fakelang' },
  )
  assert.deepEqual(result, [
    {
      title: 'Fix fake',
      kind: 'quickfix',
      diagnostics: [
        {
          uri: 'a.fakelang',
          range: RANGE,
          severity: 'warning',
          code: 'W1',
          source: 'fake-lsp',
          message: 'warning diag',
          tags: ['unnecessary', 'deprecated'],
        },
      ],
      isPreferred: true,
      edit: {
        changes: [{ uri: 'a.fakelang', version: 3, edits: [{ range: RANGE, newText: 'fixed' }] }],
        resourceOperations: [{ kind: 'create', uri: 'generated/action.fake' }],
      },
    },
    {
      title: 'Run fake command',
      command: { title: 'Run fake command', command: 'fake.command', arguments: [1, 'two'] },
    },
    {
      title: 'Refactor fake',
      kind: 'refactor',
      command: { title: 'Apply refactor', command: 'fake.refactor', arguments: ['x'] },
    },
    { title: 'no fields' },
  ])
  assert.deepEqual(convertCodeActions(null, { root: ROOT }), [])
  // 没有请求 uri 时不带 diagnostics 字段（LSP 诊断本身没有 uri）
  assert.deepEqual(convertCodeActions([{ title: 't', diagnostics: [{ range: RANGE, message: 'm' }] }], { root: ROOT }), [
    { title: 't' },
  ])
  assert.throws(() => convertCodeActions({}, { root: ROOT }), LspConversionError)
})

test('diagnostics: severity 1..4, code/source/tags/related, publish params and pull full/unchanged', () => {
  assert.equal(mapDiagnosticSeverity(1), 'error')
  assert.equal(mapDiagnosticSeverity(2), 'warning')
  assert.equal(mapDiagnosticSeverity(3), 'information')
  assert.equal(mapDiagnosticSeverity(4), 'hint')
  assert.equal(mapDiagnosticSeverity(undefined), 'error')
  assert.equal(mapDiagnosticSeverity(99), 'error')

  const lspDiagnostic = {
    range: RANGE,
    severity: 3,
    code: 200,
    source: 'fake-lsp',
    message: 'info message',
    tags: [1, 2, 7],
    relatedInformation: [
      { location: { uri: 'file:///workspace/related.fake', range: range(1, 0, 1, 3) }, message: 'related info' },
      { location: { uri: 'file:///outside/x.fake', range: range(1, 0, 1, 3) }, message: 'outside' },
      { location: { uri: 'x', range: 'bad' }, message: 'dropped' },
    ],
  }
  assert.deepEqual(convertLspDiagnostic(lspDiagnostic, 'a.fakelang', ROOT), {
    uri: 'a.fakelang',
    range: RANGE,
    severity: 'information',
    code: 200,
    source: 'fake-lsp',
    message: 'info message',
    related: [
      { location: { uri: 'related.fake', range: range(1, 0, 1, 3) }, message: 'related info' },
      { location: { uri: 'file:///outside/x.fake', range: range(1, 0, 1, 3) }, message: 'outside' },
    ],
    tags: ['unnecessary', 'deprecated'],
  })
  assert.equal(convertLspDiagnostic({ range: RANGE, message: 'no severity' }, 'a.fakelang', ROOT).severity, 'error')
  assert.equal(convertLspDiagnostic({ range: RANGE }, 'a.fakelang', ROOT), undefined)

  assert.deepEqual(
    convertPublishDiagnosticsParams(
      { uri: 'file:///workspace/a.fakelang', diagnostics: [lspDiagnostic] },
      ROOT,
    ),
    {
      uri: 'a.fakelang',
      diagnostics: [convertLspDiagnostic(lspDiagnostic, 'a.fakelang', ROOT)],
    },
  )
  assert.deepEqual(convertPublishDiagnosticsParams({ uri: FILE, diagnostics: [] }, ROOT), {
    uri: 'a.fakelang',
    diagnostics: [],
  })
  assert.equal(convertPublishDiagnosticsParams({ uri: FILE, diagnostics: 'bad' }, ROOT), undefined)
  assert.equal(convertPublishDiagnosticsParams(null, ROOT), undefined)

  assert.deepEqual(convertPullDiagnosticsResponse({ kind: 'full', resultId: 'r1', items: [lspDiagnostic] }, 'a.fakelang', ROOT), {
    kind: 'full',
    resultId: 'r1',
    items: [convertLspDiagnostic(lspDiagnostic, 'a.fakelang', ROOT)],
  })
  assert.deepEqual(convertPullDiagnosticsResponse({ kind: 'unchanged', resultId: 'r1' }, 'a.fakelang', ROOT), {
    kind: 'unchanged',
    resultId: 'r1',
  })
  assert.throws(() => convertPullDiagnosticsResponse({ kind: 'other' }, 'a.fakelang', ROOT), LspConversionError)
  assert.throws(() => convertPullDiagnosticsResponse({ kind: 'full', items: 'bad' }, 'a.fakelang', ROOT), LspConversionError)
})

test('documentHighlight / foldingRange / selectionRange / semanticTokens / inlayHints', () => {
  assert.deepEqual(
    convertDocumentHighlights([
      { range: RANGE, kind: 2 },
      { range: range(0, 5, 0, 7), kind: 3 },
      { range: range(1, 0, 1, 2), kind: 1 },
      { range: range(1, 0, 1, 2), kind: 99 },
      { range: 'bad' },
    ]),
    [
      { range: RANGE, kind: 'read' },
      { range: range(0, 5, 0, 7), kind: 'write' },
      { range: range(1, 0, 1, 2), kind: 'text' },
      { range: range(1, 0, 1, 2) },
    ],
  )
  assert.deepEqual(convertDocumentHighlights(null), [])

  assert.deepEqual(
    convertFoldingRanges([
      { startLine: 0, endLine: 2, kind: 'comment' },
      { startLine: 3, endLine: 5, kind: 'imports' },
      { startLine: 6, endLine: 7, kind: 'region' },
      { startLine: 8, endLine: 9, kind: 'weird' },
      { startLine: 5, endLine: 4 },
      { startLine: -1, endLine: 2 },
    ]),
    [
      { startLine: 0, endLine: 2, kind: 'comment' },
      { startLine: 3, endLine: 5, kind: 'imports' },
      { startLine: 6, endLine: 7, kind: 'region' },
      { startLine: 8, endLine: 9 },
    ],
  )
  assert.throws(() => convertFoldingRanges({}), LspConversionError)

  assert.deepEqual(
    convertSelectionRanges([
      {
        range: range(0, 2, 0, 4),
        parent: { range: range(0, 1, 0, 6), parent: { range: range(0, 0, 0, 9) } },
      },
      { range: range(1, 0, 1, 1), parent: { range: 'bad' } },
      { range: 'bad' },
    ]),
    [
      {
        range: range(0, 2, 0, 4),
        parent: { range: range(0, 1, 0, 6), parent: { range: range(0, 0, 0, 9) } },
      },
      { range: range(1, 0, 1, 1) },
    ],
  )

  assert.deepEqual(convertSemanticTokens({ resultId: 'sem-1', data: [0, 0, 4, 1, 0, 1, 2, 3, 0, 1] }), {
    resultId: 'sem-1',
    data: [0, 0, 4, 1, 0, 1, 2, 3, 0, 1],
  })
  assert.deepEqual(convertSemanticTokens({ data: [] }), { data: [] })
  assert.throws(() => convertSemanticTokens({ data: [1, 'x'] }), LspConversionError)
  assert.throws(() => convertSemanticTokens(null), LspConversionError)

  // ADR-0037：legend 随结果附加；data 五元组原样保留；未传/非法 legend 不输出该字段
  const legend = {
    tokenTypes: ['keyword', 'function', 'variable', 'string', 'comment', 'type'],
    tokenModifiers: ['declaration', 'readonly'],
  }
  assert.deepEqual(convertSemanticTokens({ resultId: 'sem-2', data: [0, 0, 4, 0, 0] }, legend), {
    resultId: 'sem-2',
    data: [0, 0, 4, 0, 0],
    legend,
  })
  assert.deepEqual(convertSemanticTokens({ data: [] }, legend), { data: [], legend })
  const copied = convertSemanticTokens({ data: [] }, legend)
  assert.notEqual(copied.legend.tokenTypes, legend.tokenTypes, 'legend 数组应是副本，不与调用方共享')
  assert.deepEqual(convertSemanticTokens({ data: [1, 2] }, { tokenTypes: 'keyword', tokenModifiers: [] }), { data: [1, 2] })
  assert.equal(convertSemanticTokens({ data: [] }, null).legend, undefined)

  assert.deepEqual(
    convertInlayHints([
      {
        position: { line: 0, character: 4 },
        label: ' type: Fake',
        kind: 1,
        tooltip: { kind: 'markdown', value: 'fake hint' },
        paddingLeft: true,
      },
      {
        position: { line: 1, character: 0 },
        label: [{ value: 'arg', tooltip: 'argument' }, { value: 5 }],
        kind: 2,
        paddingRight: true,
      },
      { position: { line: 2, character: 0 }, label: [], kind: 9 },
      { position: 'bad', label: 'x' },
    ]),
    [
      {
        position: { line: 0, character: 4 },
        label: ' type: Fake',
        kind: 'type',
        tooltip: { kind: 'markdown', value: 'fake hint' },
        paddingLeft: true,
      },
      {
        position: { line: 1, character: 0 },
        label: [{ value: 'arg', tooltip: 'argument' }],
        kind: 'parameter',
        paddingRight: true,
      },
    ],
  )
  assert.deepEqual(convertInlayHints(null), [])
  assert.throws(() => convertInlayHints({}), LspConversionError)
})

test('symbolKindToLsp：SymbolKind 数字与可读字符串双向往返，未知 kind 拒绝', () => {
  for (let value = 1; value <= 26; value += 1) {
    const name = mapSymbolKind(value)
    assert.equal(symbolKindToLsp(name), value, `${value} → ${name}`)
  }
  assert.equal(symbolKindToLsp('function'), 12)
  assert.equal(symbolKindToLsp('class'), 5)
  assert.equal(symbolKindToLsp('kind-99'), 99)
  assert.equal(symbolKindToLsp('kind--2'), -2)
  assert.equal(symbolKindToLsp('unknown'), undefined)
  assert.equal(symbolKindToLsp('mystery'), undefined)
  assert.equal(symbolKindToLsp('12'), undefined)
})

test('convertCallHierarchyItems / convertTypeHierarchyItems：item 归一（URI、kind、范围、data）与坏条目丢弃', () => {
  const selection = range(0, 2, 0, 5)
  const rawItem = {
    name: 'runTask',
    kind: 12,
    detail: 'function detail',
    uri: FILE,
    range: RANGE,
    selectionRange: selection,
    data: { id: 'call-1' },
    // 服务端多余字段不进入 DTO
    tags: [1],
    extra: true,
  }
  const normalized = {
    name: 'runTask',
    kind: 'function',
    detail: 'function detail',
    uri: 'a.fakelang',
    range: RANGE,
    selectionRange: selection,
    data: { id: 'call-1' },
  }
  assert.deepEqual(convertCallHierarchyItems(null, ROOT), [])
  assert.deepEqual(convertCallHierarchyItems(undefined, ROOT), [])
  assert.throws(() => convertCallHierarchyItems({ name: 'x' }, ROOT), LspConversionError)
  assert.throws(() => convertCallHierarchyItems({ name: 'x' }, ROOT), /array or null/u)
  assert.throws(() => convertTypeHierarchyItems('bad', ROOT), /array or null/u)

  // 坏条目逐项丢弃：缺 name / 缺 uri / 坏 range / 标量
  assert.deepEqual(
    convertCallHierarchyItems(
      [
        rawItem,
        { name: '', kind: 5, uri: FILE, range: RANGE, selectionRange: RANGE },
        { name: 'noUri', kind: 5, range: RANGE, selectionRange: RANGE },
        { name: 'badRange', kind: 5, uri: FILE, range: 'bad', selectionRange: RANGE },
        { kind: 5, uri: FILE, range: RANGE, selectionRange: RANGE },
        7,
        null,
      ],
      ROOT,
    ),
    [normalized],
  )
  assert.equal(convertCallHierarchyItem(rawItem, ROOT).uri, 'a.fakelang')
  assert.equal(convertCallHierarchyItem({ name: 'bad', kind: 5, uri: FILE, range: 'bad' }, ROOT), undefined)

  // 缺少/非法 selectionRange 退回 range；未知数字 kind → kind-<n>；缺 kind → unknown
  const fallback = convertCallHierarchyItems(
    [
      { name: 'fallback', kind: 5, uri: FILE, range: RANGE },
      { name: 'badSelection', kind: 5, uri: FILE, range: RANGE, selectionRange: 'bad' },
      { name: 'weirdKind', kind: 99, uri: FILE, range: RANGE, selectionRange: RANGE },
      { name: 'noKind', uri: FILE, range: RANGE, selectionRange: RANGE },
    ],
    ROOT,
  )
  assert.deepEqual(fallback.map((item) => item.selectionRange), [RANGE, RANGE, RANGE, RANGE])
  assert.equal(fallback[2].kind, 'kind-99')
  assert.equal(fallback[3].kind, 'unknown')

  // 类型层次与调用层次同形；root 外 file URI / 非 file URI 原样保留
  const external = convertTypeHierarchyItem(
    { name: 'External', kind: 5, uri: 'file:///elsewhere/External.fake', range: RANGE, selectionRange: RANGE },
    ROOT,
  )
  assert.equal(external.uri, 'file:///elsewhere/External.fake')
  const virtual = convertTypeHierarchyItem(
    { name: 'Virtual', kind: 11, uri: 'jdt://contents/Base.class', range: RANGE, selectionRange: RANGE },
    ROOT,
  )
  assert.equal(virtual.uri, 'jdt://contents/Base.class')
  assert.deepEqual(convertTypeHierarchyItems([rawItem], ROOT), [normalized])
  assert.throws(() => convertTypeHierarchyItems({}, ROOT, 'typeHierarchy/supertypes'), /typeHierarchy\/supertypes result must be an array or null/u)

  // convertFeatureResult 分派一致
  assert.deepEqual(convertFeatureResult('callHierarchyPrepare', [rawItem], { root: ROOT }), [normalized])
  assert.deepEqual(convertFeatureResult('typeHierarchyPrepare', null, { root: ROOT }), [])
  assert.deepEqual(convertFeatureResult('typeHierarchySupertypes', [rawItem], { root: ROOT }), [normalized])
  assert.deepEqual(convertFeatureResult('typeHierarchySubtypes', [rawItem], { root: ROOT }), [normalized])
  assert.throws(() => convertFeatureResult('callHierarchyIncomingCalls', 42, { root: ROOT }), /array or null/u)
})

test('convertCallHierarchyIncomingCalls / OutgoingCalls：from/to 归一、fromRanges 过滤坏 range、坏条目丢弃', () => {
  const selection = range(0, 2, 0, 5)
  const rawItem = {
    name: 'caller',
    kind: 6,
    uri: FILE,
    range: RANGE,
    selectionRange: selection,
    data: { id: 'm-1' },
  }
  const normalized = {
    name: 'caller',
    kind: 'method',
    uri: 'a.fakelang',
    range: RANGE,
    selectionRange: selection,
    data: { id: 'm-1' },
  }
  const r1 = range(2, 4, 2, 8)
  const r2 = range(3, 1, 3, 2)
  assert.deepEqual(convertCallHierarchyIncomingCalls(null, ROOT), [])
  assert.deepEqual(convertCallHierarchyIncomingCalls(undefined, ROOT), [])
  assert.throws(() => convertCallHierarchyIncomingCalls({}, ROOT), /callHierarchy\/incomingCalls result must be an array or null/u)
  assert.deepEqual(
    convertCallHierarchyIncomingCalls(
      [
        { from: rawItem, fromRanges: [r1, { bad: true }, r2] },
        { from: rawItem },
        { from: { name: 'broken' }, fromRanges: [r1] },
        { fromRanges: [r1] },
        5,
      ],
      ROOT,
    ),
    [{ from: normalized, fromRanges: [r1, r2] }],
  )
  assert.deepEqual(
    convertCallHierarchyIncomingCalls([{ from: rawItem, fromRanges: [] }], ROOT),
    [{ from: normalized, fromRanges: [] }],
  )

  assert.deepEqual(convertCallHierarchyOutgoingCalls(null, ROOT), [])
  assert.throws(() => convertCallHierarchyOutgoingCalls('bad', ROOT), /callHierarchy\/outgoingCalls result must be an array or null/u)
  assert.deepEqual(
    convertCallHierarchyOutgoingCalls(
      [
        { to: rawItem, fromRanges: [r1, 'bad', r2] },
        { fromRanges: [r1] },
        { to: rawItem, fromRanges: null },
      ],
      ROOT,
    ),
    [{ to: normalized, fromRanges: [r1, r2] }],
  )
  assert.deepEqual(
    convertFeatureResult('callHierarchyIncomingCalls', [{ from: rawItem, fromRanges: [r1] }], { root: ROOT }),
    [{ from: normalized, fromRanges: [r1] }],
  )
  assert.deepEqual(
    convertFeatureResult('callHierarchyOutgoingCalls', [{ to: rawItem, fromRanges: [r2] }], { root: ROOT }),
    [{ to: normalized, fromRanges: [r2] }],
  )
})

test('buildFeatureParams：调用/类型层次 prepare 与 item 回传（URI、kind 数字还原、data/detail 保留）', () => {
  const uri = 'file:///workspace/a.fakelang'
  const position = { line: 2, character: 3 }
  const rangeValue = range(0, 0, 0, 4)
  const selection = range(0, 2, 0, 5)
  const opts = { lspUri: uri, root: ROOT }
  for (const feature of ['callHierarchyPrepare', 'typeHierarchyPrepare']) {
    assert.deepEqual(buildFeatureParams(feature, { uri: 'a.fakelang', position }, opts), {
      textDocument: { uri },
      position,
    })
    assert.throws(() => buildFeatureParams(feature, { uri: 'a.fakelang', position }, { root: ROOT }), /requires a document URI/u)
  }

  const sharedItem = {
    name: 'runTask',
    kind: 'method',
    detail: 'detail',
    uri: 'a.fakelang',
    range: rangeValue,
    selectionRange: selection,
    data: { id: 'call-1' },
  }
  const lspItem = {
    name: 'runTask',
    kind: 6,
    detail: 'detail',
    uri,
    range: rangeValue,
    selectionRange: selection,
    data: { id: 'call-1' },
  }
  for (const feature of [
    'callHierarchyIncomingCalls',
    'callHierarchyOutgoingCalls',
    'typeHierarchySupertypes',
    'typeHierarchySubtypes',
  ]) {
    assert.deepEqual(buildFeatureParams(feature, { item: sharedItem }, { root: ROOT }), { item: lspItem }, feature)
  }
  // 已是 file:// 或非 file scheme 的 URI 原样保留（root 外 / 虚拟文档）
  assert.equal(
    hierarchyItemToLsp(
      { ...sharedItem, uri: 'jdt://contents/Base.class', data: undefined, detail: undefined },
      ROOT,
    ).uri,
    'jdt://contents/Base.class',
  )
  const outside = hierarchyItemToLsp({ ...sharedItem, uri: 'file:///elsewhere/x.fake' }, ROOT)
  assert.equal(outside.uri, 'file:///elsewhere/x.fake')
  assert.equal('data' in hierarchyItemToLsp({ ...sharedItem, data: undefined }, ROOT), false)
  assert.equal('detail' in hierarchyItemToLsp({ ...sharedItem, detail: undefined }, ROOT), false)

  // 无法还原的 kind → 可读错误（会话归一为 invalid-request）
  assert.throws(
    () => buildFeatureParams('callHierarchyIncomingCalls', { item: { ...sharedItem, kind: 'unknown' } }, { root: ROOT }),
    /cannot be mapped to an LSP SymbolKind/u,
  )
  assert.throws(
    () => buildFeatureParams('typeHierarchySubtypes', { item: { ...sharedItem, kind: 'mystery' } }, { root: ROOT }),
    /mystery/u,
  )
})

test('buildFeatureParams covers every feature and enum mapping', () => {
  const uri = 'file:///workspace/a.fakelang'
  const position = { line: 2, character: 3 }
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }
  const opts = { lspUri: uri, root: ROOT }
  for (const feature of ['definition', 'declaration', 'typeDefinition', 'implementation', 'hover', 'documentHighlight']) {
    assert.deepEqual(buildFeatureParams(feature, { uri: 'a.fakelang', position }, opts), { textDocument: { uri }, position })
  }
  assert.deepEqual(buildFeatureParams('references', { uri: 'a.fakelang', position }, opts), {
    textDocument: { uri },
    position,
    context: { includeDeclaration: true },
  })
  assert.deepEqual(
    buildFeatureParams('references', { uri: 'a.fakelang', position, context: { includeDeclaration: false } }, opts),
    { textDocument: { uri }, position, context: { includeDeclaration: false } },
  )
  assert.deepEqual(
    buildFeatureParams(
      'completion',
      { uri: 'a.fakelang', position, context: { triggerKind: 'triggerCharacter', triggerCharacter: '.' } },
      opts,
    ),
    { textDocument: { uri }, position, context: { triggerKind: 2, triggerCharacter: '.' } },
  )
  assert.deepEqual(buildFeatureParams('completion', { uri: 'a.fakelang', position }, opts), {
    textDocument: { uri },
    position,
  })
  assert.deepEqual(
    buildFeatureParams(
      'completion',
      { uri: 'a.fakelang', position, context: { triggerKind: 'incomplete' } },
      opts,
    ).context,
    { triggerKind: 3 },
  )
  assert.deepEqual(
    buildFeatureParams(
      'signatureHelp',
      {
        uri: 'a.fakelang',
        position,
        context: { triggerKind: 'contentChange', triggerCharacter: ',', isRetrigger: true },
      },
      opts,
    ),
    { textDocument: { uri }, position, context: { triggerKind: 3, triggerCharacter: ',', isRetrigger: true } },
  )
  assert.deepEqual(buildFeatureParams('signatureHelp', { uri: 'a.fakelang', position }, opts), {
    textDocument: { uri },
    position,
  })
  for (const feature of ['documentSymbols', 'foldingRange', 'semanticTokens', 'diagnostics']) {
    assert.deepEqual(buildFeatureParams(feature, { uri: 'a.fakelang' }, opts), { textDocument: { uri } })
  }
  assert.deepEqual(buildFeatureParams('workspaceSymbols', { query: 'Fake' }, { root: ROOT }), { query: 'Fake' })
  assert.deepEqual(buildFeatureParams('rename', { uri: 'a.fakelang', position, newName: 'renamedThing' }, opts), {
    textDocument: { uri },
    position,
    newName: 'renamedThing',
  })
  assert.deepEqual(
    buildFeatureParams(
      'formatting',
      {
        uri: 'a.fakelang',
        options: {
          tabSize: 4,
          insertSpaces: false,
          trimTrailingWhitespace: true,
          insertFinalNewline: false,
          trimFinalNewlines: true,
        },
      },
      opts,
    ),
    {
      textDocument: { uri },
      options: {
        tabSize: 4,
        insertSpaces: false,
        trimTrailingWhitespace: true,
        insertFinalNewline: false,
        trimFinalNewlines: true,
      },
    },
  )
  assert.deepEqual(
    buildFeatureParams(
      'rangeFormatting',
      { uri: 'a.fakelang', range, options: { tabSize: 2, insertSpaces: true } },
      opts,
    ),
    { textDocument: { uri }, range, options: { tabSize: 2, insertSpaces: true } },
  )
  assert.deepEqual(
    buildFeatureParams(
      'codeActions',
      {
        uri: 'a.fakelang',
        range,
        context: {
          diagnostics: [
            {
              uri: 'a.fakelang',
              range,
              severity: 'warning',
              code: 'W1',
              source: 'fake',
              message: 'diag',
              tags: ['deprecated'],
              related: [{ location: { uri: 'related.fake', range }, message: 'more' }],
            },
          ],
          only: ['quickfix'],
          triggerKind: 'automatic',
        },
      },
      opts,
    ),
    {
      textDocument: { uri },
      range,
      context: {
        diagnostics: [
          {
            range,
            severity: 2,
            code: 'W1',
            source: 'fake',
            message: 'diag',
            relatedInformation: [{ location: { uri: 'file:///workspace/related.fake', range }, message: 'more' }],
            tags: [2],
          },
        ],
        only: ['quickfix'],
        triggerKind: 2,
      },
    },
  )
  assert.deepEqual(
    buildFeatureParams('selectionRange', { uri: 'a.fakelang', positions: [{ line: 0, character: 0 }, { line: 1, character: 2 }] }, opts),
    { textDocument: { uri }, positions: [{ line: 0, character: 0 }, { line: 1, character: 2 }] },
  )
  assert.deepEqual(buildFeatureParams('inlayHints', { uri: 'a.fakelang', range }, opts), {
    textDocument: { uri },
    range,
  })
  // 需要文档的 feature 缺 lspUri → 可读错误
  assert.throws(() => buildFeatureParams('hover', { uri: 'a.fakelang', position }, { root: ROOT }), /requires a document URI/u)
})

test('capabilities: feature mapping, effective intersection and diagnostics pull/push', () => {
  const fullCaps = {
    definitionProvider: true,
    declarationProvider: true,
    typeDefinitionProvider: true,
    implementationProvider: true,
    referencesProvider: true,
    hoverProvider: true,
    completionProvider: { triggerCharacters: ['.'] },
    documentSymbolProvider: true,
    workspaceSymbolProvider: true,
    signatureHelpProvider: { triggerCharacters: ['('] },
    renameProvider: { prepareProvider: false },
    documentFormattingProvider: true,
    documentRangeFormattingProvider: true,
    codeActionProvider: true,
    diagnosticProvider: { interFileDependencies: false },
    documentHighlightProvider: true,
    foldingRangeProvider: true,
    selectionRangeProvider: true,
    semanticTokensProvider: { full: true, legend: { tokenTypes: [], tokenModifiers: [] } },
    inlayHintProvider: true,
    callHierarchyProvider: true,
    typeHierarchyProvider: true,
  }
  // 每个 feature 都有方法名；服务端字段与 key 表逐项对应
  assert.deepEqual(Object.keys(FEATURE_LSP_METHODS).sort(), [...FEATURE_IDS].sort())
  const expectedKeys = {
    definition: 'definitionProvider',
    declaration: 'declarationProvider',
    typeDefinition: 'typeDefinitionProvider',
    implementation: 'implementationProvider',
    references: 'referencesProvider',
    hover: 'hoverProvider',
    completion: 'completionProvider',
    documentSymbols: 'documentSymbolProvider',
    workspaceSymbols: 'workspaceSymbolProvider',
    signatureHelp: 'signatureHelpProvider',
    rename: 'renameProvider',
    formatting: 'documentFormattingProvider',
    rangeFormatting: 'documentRangeFormattingProvider',
    codeActions: 'codeActionProvider',
    diagnostics: undefined,
    documentHighlight: 'documentHighlightProvider',
    foldingRange: 'foldingRangeProvider',
    selectionRange: 'selectionRangeProvider',
    semanticTokens: 'semanticTokensProvider',
    inlayHints: 'inlayHintProvider',
    callHierarchyPrepare: 'callHierarchyProvider',
    callHierarchyIncomingCalls: 'callHierarchyProvider',
    callHierarchyOutgoingCalls: 'callHierarchyProvider',
    typeHierarchyPrepare: 'typeHierarchyProvider',
    typeHierarchySupertypes: 'typeHierarchyProvider',
    typeHierarchySubtypes: 'typeHierarchyProvider',
  }
  assert.deepEqual({ ...FEATURE_SERVER_CAPABILITY_KEYS }, expectedKeys)
  assert.equal(FEATURE_LSP_METHODS.semanticTokens, 'textDocument/semanticTokens/full')
  assert.equal(FEATURE_LSP_METHODS.diagnostics, 'textDocument/diagnostic')
  assert.equal(FEATURE_LSP_METHODS.formatting, 'textDocument/formatting')
  assert.equal(FEATURE_LSP_METHODS.callHierarchyPrepare, 'textDocument/prepareCallHierarchy')
  assert.equal(FEATURE_LSP_METHODS.callHierarchyIncomingCalls, 'callHierarchy/incomingCalls')
  assert.equal(FEATURE_LSP_METHODS.callHierarchyOutgoingCalls, 'callHierarchy/outgoingCalls')
  assert.equal(FEATURE_LSP_METHODS.typeHierarchyPrepare, 'textDocument/prepareTypeHierarchy')
  assert.equal(FEATURE_LSP_METHODS.typeHierarchySupertypes, 'typeHierarchy/supertypes')
  assert.equal(FEATURE_LSP_METHODS.typeHierarchySubtypes, 'typeHierarchy/subtypes')

  const declared = FEATURE_IDS.map((id) => ({ id, version: 1 }))
  assert.deepEqual(effectiveFeaturesFromServer(declared, fullCaps, { publishDiagnostics: true }), declared)

  for (const feature of FEATURE_IDS) {
    if (feature === 'diagnostics') continue
    const key = expectedKeys[feature]
    assert.equal(serverSupportsFeature(feature, { [key]: false }), false, `${feature} false means unsupported`)
    assert.equal(serverSupportsFeature(feature, { [key]: true }), true, `${feature} true means supported`)
    assert.equal(serverSupportsFeature(feature, { [key]: { some: 'options' } }), true, `${feature} options object means supported`)
    assert.equal(serverSupportsFeature(feature, {}), false, `${feature} missing means unsupported`)
  }
  // 只缺 semanticTokensProvider → 仅 semanticTokens 被收窄
  const { semanticTokensProvider, ...noSemantic } = fullCaps
  void semanticTokensProvider
  assert.deepEqual(
    effectiveFeaturesFromServer(declared, noSemantic, { publishDiagnostics: true }).map((ref) => ref.id),
    FEATURE_IDS.filter((id) => id !== 'semanticTokens'),
  )
  // 服务端字段存在但为 null/false 都不算
  assert.equal(serverSupportsFeature('hover', { hoverProvider: null }), false)
  assert.equal(serverSupportsFeature('hover', null), false)
  assert.equal(serverSupportsFeature('documentSymbols', { documentSymbolProvider: true }), true)
  assert.equal(serverSupportsFeature('completion', { completionProvider: {} }), true)

  // 调用 / 类型层次：每个能力位覆盖各自 3 个 feature；缺能力位 → 6 个全部收窄
  const { callHierarchyProvider, typeHierarchyProvider, ...noHierarchy } = fullCaps
  void callHierarchyProvider
  void typeHierarchyProvider
  assert.deepEqual(
    effectiveFeaturesFromServer(declared, noHierarchy, { publishDiagnostics: true }).map((ref) => ref.id),
    FEATURE_IDS.filter(
      (id) =>
        ![
          'callHierarchyPrepare',
          'callHierarchyIncomingCalls',
          'callHierarchyOutgoingCalls',
          'typeHierarchyPrepare',
          'typeHierarchySupertypes',
          'typeHierarchySubtypes',
        ].includes(id),
    ),
  )
  assert.deepEqual(
    effectiveFeaturesFromServer(declared, { callHierarchyProvider: true }, {}).map((ref) => ref.id),
    ['callHierarchyPrepare', 'callHierarchyIncomingCalls', 'callHierarchyOutgoingCalls'],
  )
  assert.deepEqual(
    effectiveFeaturesFromServer(declared, { typeHierarchyProvider: {} }, {}).map((ref) => ref.id),
    ['typeHierarchyPrepare', 'typeHierarchySupertypes', 'typeHierarchySubtypes'],
  )
  assert.equal(serverSupportsFeature('callHierarchyPrepare', { callHierarchyProvider: false }), false)
  assert.equal(serverSupportsFeature('typeHierarchySubtypes', { typeHierarchyProvider: null }), false)

  // diagnostics：pull 优先；只看 push 监听；都没有才 unsupported
  assert.equal(diagnosticsSupportMode(fullCaps, true), 'pull')
  assert.equal(diagnosticsSupportMode(noSemantic, true), 'pull', 'removing semanticTokens keeps diagnosticProvider')
  assert.equal(diagnosticsSupportMode({}, true), 'push')
  assert.equal(diagnosticsSupportMode({}, false), 'unsupported')
  assert.equal(serverSupportsFeature('diagnostics', {}, { publishDiagnostics: true }), true)
  assert.equal(serverSupportsFeature('diagnostics', {}, { publishDiagnostics: false }), false)
  assert.equal(serverSupportsFeature('diagnostics', { diagnosticProvider: {} }), true)
  assert.deepEqual(
    effectiveFeaturesFromServer([{ id: 'diagnostics', version: 1 }, { id: 'hover', version: 1 }], {}, { publishDiagnostics: true }),
    [{ id: 'diagnostics', version: 1 }],
  )

  // ADR-0037：legend 只从 semanticTokensProvider.legend 取；provider 只有 full/range 时退化为 undefined
  assert.deepEqual(semanticTokensLegendFromCapabilities(fullCaps), { tokenTypes: [], tokenModifiers: [] })
  assert.deepEqual(
    semanticTokensLegendFromCapabilities({
      semanticTokensProvider: {
        legend: { tokenTypes: ['keyword', 7, 'function', null], tokenModifiers: ['declaration', 'readonly', 3] },
        full: true,
      },
    }),
    { tokenTypes: ['keyword', 'function'], tokenModifiers: ['declaration', 'readonly'] },
  )
  assert.deepEqual(
    semanticTokensLegendFromCapabilities({ semanticTokensProvider: { legend: { tokenTypes: ['type'] } } }),
    { tokenTypes: ['type'], tokenModifiers: [] },
    '缺失的 tokenModifiers 退化为空数组',
  )
  assert.deepEqual(
    semanticTokensLegendFromCapabilities({ semanticTokensProvider: { legend: { tokenModifiers: ['readonly'] } } }),
    { tokenTypes: [], tokenModifiers: ['readonly'] },
  )
  for (const caps of [
    {},
    null,
    { semanticTokensProvider: true },
    { semanticTokensProvider: { full: true } },
    { semanticTokensProvider: { range: true, full: { delta: true } } },
    { semanticTokensProvider: { legend: 'keyword' } },
    { semanticTokensProvider: { legend: {} } },
  ]) {
    assert.equal(semanticTokensLegendFromCapabilities(caps), undefined, JSON.stringify(caps))
  }
  assert.deepEqual(
    semanticTokensLegendFromCapabilities({ semanticTokensProvider: { legend: { tokenTypes: 'keyword', tokenModifiers: [] } } }),
    { tokenTypes: [], tokenModifiers: [] },
    '非数组字段按缺失退化',
  )
})

test('client capabilities, initialize params and configuration section lookup', () => {
  const off = buildClientCapabilities(false)
  const on = buildClientCapabilities(true)
  assert.equal(off.textDocument.completion.completionItem.snippetSupport, false)
  assert.equal(on.textDocument.completion.completionItem.snippetSupport, true)
  assert.equal(off.workspace.configuration, true)
  assert.equal(off.workspace.workspaceEdit.documentChanges, true)
  assert.deepEqual(off.workspace.workspaceEdit.resourceOperations, ['create', 'rename', 'delete'])
  assert.deepEqual(off.general.positionEncodings, ['utf-16'])
  assert.deepEqual(off.textDocument.callHierarchy, { dynamicRegistration: false })
  assert.deepEqual(off.textDocument.typeHierarchy, { dynamicRegistration: false })

  const params = buildInitializeParams({
    rootUri: 'file:///workspace',
    rootPath: '/workspace',
    workspaceName: 'workspace',
    snippetSupport: true,
    initializationOptions: { token: 'init-token' },
  })
  assert.equal(params.rootUri, 'file:///workspace')
  assert.equal(params.rootPath, '/workspace')
  assert.deepEqual(params.workspaceFolders, [{ uri: 'file:///workspace', name: 'workspace' }])
  assert.deepEqual(params.initializationOptions, { token: 'init-token' })
  assert.equal(params.capabilities.textDocument.completion.completionItem.snippetSupport, true)
  const withoutInit = buildInitializeParams({ rootUri: 'file:///workspace', rootPath: '/workspace', workspaceName: 'workspace' })
  assert.equal('initializationOptions' in withoutInit, false)
  assert.equal(withoutInit.capabilities.textDocument.completion.completionItem.snippetSupport, false)

  const settings = { fake: { section: { answer: 42 } }, 'dotted.key': 'direct', empty: null, plain: 'yes' }
  assert.deepEqual(configurationValueOf(settings, 'fake.section'), { answer: 42 })
  assert.equal(configurationValueOf(settings, 'dotted.key'), 'direct')
  assert.equal(configurationValueOf(settings, 'plain'), 'yes')
  assert.deepEqual(configurationValueOf(settings, 'fake.missing'), {})
  assert.deepEqual(configurationValueOf(settings, ''), settings)
  assert.deepEqual(configurationValueOf(settings, undefined), settings)
  assert.deepEqual(configurationValueOf(settings, 'plain.deeper'), {})
})
