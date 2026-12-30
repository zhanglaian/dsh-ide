/**
 * W7：文件编辑器的**语言路由层**（`editor/editor-language.ts` + v2 后端）。
 *
 * 验收口径：
 * 1. 文件 → v2 注册表语言 → provider 目录能力位；编辑器不认具体语言；
 * 2. 能力位来自 `GET /devtools-languages/providers`（providers endpoint），
 *    无端点 / 无 provider / 全被禁用时全 false（安静降级）；
 * 3. v2 API 请求走 `requestFeature`（feature 名 / 请求体 / overlay document /
 *    会话作用域 / 失败降级），不触碰 runs v1 `languageService*` 面；
 * 4. 键盘 / 鼠标入口仍只由「能力位 + 本地语法」决定；Java 本地兜底独立工作。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { installDom } from './dom.mjs'
import {
  ALL_EDITOR_CAPABILITIES,
  clearLanguageWorld,
  descriptorOf,
  featureFailure,
  featureOk,
  installFeatureBridge,
  installLanguageWorld,
  installWorkspaceRoot,
  providerOf,
  providersOfDescriptor,
  refreshProviders,
} from './v2-language-world.mjs'

installDom()

const language = await import('../../.scratch/client/client/editor/editor-language.js')
const { editorKeymapContextFor } = await import('../../.scratch/client/client/editor/keymap-context.js')
const { symbolNavExtensions, symbolNavigationEnabled } = await import(
  '../../.scratch/client/client/editor/symbol-nav.js'
)
const { localSyntaxFor } = await import('../../.scratch/client/client/editor/local-syntax.js')

/** 一个桥会收到的 Feature 请求集合。 */
function fakeRequestBridge() {
  const calls = []
  const handler = async (params) => {
    calls.push(params)
    return undefined
  }
  installFeatureBridge(handler)
  return calls
}

test.afterEach(async () => {
  await clearLanguageWorld()
})

test('★ v2 provider 目录：能力位由 providers 的 role/languages/features/status 投影；无 provider 全 false', async () => {
  const providers = [
    providerOf('probe', [
      'definition',
      'references',
      'documentSymbols',
      'hover',
      'completion',
      'declaration',
      'typeDefinition',
      'workspaceSymbols',
      'rename',
      'diagnostics',
    ]),
    providerOf('probe', undefined, {
      providerId: 'probe-pack#debug',
      role: 'debug-adapter',
    }),
  ]
  const { fetchImpl } = await installLanguageWorld({
    descriptors: [descriptorOf('probe', ['.probe'])],
    providers,
  })
  // 请求的是 v2 providers GET 端点（同源凭据 / no-store / accept JSON）。
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(fetchImpl.calls[0].url, '/devtools-languages/providers')
  assert.equal(fetchImpl.calls[0].init.method, 'GET')
  assert.equal(fetchImpl.calls[0].init.credentials, 'same-origin')
  assert.equal(fetchImpl.calls[0].init.cache, 'no-store')

  const info = language.languageDescriptorForFile('src/main.probe')
  assert.equal(info?.languageId, 'probe')
  assert.deepEqual(info?.extensions, ['.probe'])
  assert.deepEqual(info?.capabilities, {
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
  })
  assert.equal(info?.hasLanguageService, true)
  assert.equal(info?.debug, true)
  assert.equal(language.hasEditorCapability('src/main.probe', 'diagnostics'), true)
  assert.equal(language.hasEditorCapability('src/main.probe', 'completion'), true)
  assert.equal(language.hasAnyDiagnosticsProvider(), true)
  // 扩展名大小写不敏感 + 未注册扩展名无描述。
  assert.equal(language.languageDescriptorForFile('src/Main.PROBE')?.languageId, 'probe')
  assert.equal(language.languageDescriptorForFile('src/main.unknown'), undefined)

  // 语言列表来自 v2 注册表 + provider 能力。
  const listed = language.getEditorLanguages()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].languageId, 'probe')

  // providers 端点不可达 → 保留旧快照？新目录清空 / 失败时安静降级为无能力。
  await clearLanguageWorld()
  assert.deepEqual(language.getEditorLanguages(), [])
  await installLanguageWorld({ descriptors: [descriptorOf('probe', ['.probe'])], providers: [] })
  const bare = language.languageDescriptorForFile('src/main.probe')
  assert.equal(bare?.hasLanguageService, false)
  assert.equal(bare?.debug, false)
  assert.deepEqual(bare?.capabilities, {
    navigation: false,
    references: false,
    structure: false,
    diagnostics: false,
    runAnchors: false,
    hover: false,
    completion: false,
    declaration: false,
    typeDefinition: false,
    workspaceSymbols: false,
  })
  assert.equal(language.hasAnyDiagnosticsProvider(), false)
})

test('★ provider 可用性过滤：disabled/failed/不健康/optIn/非语言域不参与能力位；formatter-only 不算语言服务', async () => {
  const providers = [
    providerOf('probe', ['definition'], { providerId: 'p#ok' }),
    providerOf('probe', ['hover'], { providerId: 'p#disabled', status: { state: 'disabled', healthy: true } }),
    providerOf('probe', ['completion'], { providerId: 'p#failed', status: { state: 'failed', healthy: true } }),
    providerOf('probe', ['references'], { providerId: 'p#unhealthy', status: { state: 'registered', healthy: false } }),
    providerOf('probe', ['diagnostics'], { providerId: 'p#optin', availability: 'optIn' }),
    providerOf('probe', ['workspaceSymbols'], { providerId: 'p#global', scope: 'global' }),
    providerOf('other', ['hover'], { providerId: 'p#other' }),
    // 只声明 formatting 的 formatter：能力位全 false，但算有语言服务。
    providerOf('fmt', ['formatting'], { providerId: 'p#fmt' }),
  ]
  await installLanguageWorld({
    descriptors: [descriptorOf('probe', ['.probe']), descriptorOf('fmt', ['.fmt'])],
    providers,
  })
  const probe = language.languageDescriptorForFile('a.probe')
  assert.equal(probe?.capabilities.navigation, true)
  assert.equal(probe?.capabilities.hover, false)
  assert.equal(probe?.capabilities.completion, false)
  assert.equal(probe?.capabilities.references, false)
  assert.equal(probe?.capabilities.diagnostics, false)
  assert.equal(probe?.capabilities.workspaceSymbols, false)
  assert.equal(probe?.hasLanguageService, true)
  assert.equal(probe?.debug, false)

  const fmt = language.languageDescriptorForFile('a.fmt')
  assert.equal(fmt?.hasLanguageService, true)
  assert.equal(language.hasEditorCapability('a.fmt', 'navigation'), false)
})

test('★ 语言注册表变化 / provider 刷新递增修订号，订阅者收到通知', async () => {
  let notified = 0
  const unsubscribe = language.subscribeEditorLanguages(() => {
    notified += 1
  })
  const before = language.getEditorLanguageRevision()
  await installLanguageWorld({
    descriptors: [descriptorOf('probe', ['.probe'])],
    providers: [providerOf('probe', ['definition'])],
  })
  assert.equal(notified > 0, true)
  assert.equal(language.getEditorLanguageRevision() > before, true)
  const revision = language.getEditorLanguageRevision()
  // 同一份 provider 列表再拉一次（内容未变）不递增修订号。
  await refreshProviders([providerOf('probe', ['definition'])])
  assert.equal(language.getEditorLanguageRevision(), revision)
  // 内容变化才递增。
  await refreshProviders([providerOf('probe', ['definition', 'hover'])])
  assert.equal(language.getEditorLanguageRevision() > revision, true)
  assert.equal(language.hasEditorCapability('a.probe', 'hover'), true)
  unsubscribe()
})

test('★ v2 API：位置类/悬停/补全/大纲/重命名走 requestFeature 并把 v2 DTO 映射回旧契约', async () => {
  await installLanguageWorld({
    descriptors: [descriptorOf('probe', ['.probe'])],
    providers: [
      providerOf('probe', [
        'definition',
        'declaration',
        'typeDefinition',
        'implementation',
        'references',
        'hover',
        'completion',
        'documentSymbols',
        'rename',
      ]),
    ],
  })
  installWorkspaceRoot('/w')
  const calls = []
  installFeatureBridge(async (params) => {
    calls.push(params)
    switch (params.feature) {
      case 'definition':
        return featureOk('definition', [
          {
            uri: 'src/a.probe',
            range: { start: { line: 2, character: 4 }, end: { line: 2, character: 8 } },
          },
          {
            // 外部 scheme URI 沿用外部文档规则：保留原 uri + external，不带 path。
            uri: 'jdt://contents/a.class',
            range: { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } },
          },
          { uri: '', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } },
        ])
      case 'declaration':
        return featureOk('declaration', [])
      case 'references':
        return featureOk('references', [
          { uri: 'src/b.probe', range: { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } } },
        ])
      case 'implementation':
        return featureOk('implementation', [])
      case 'typeDefinition':
        return featureOk('typeDefinition', [])
      case 'hover':
        return featureOk('hover', {
          contents: { kind: 'markdown', value: '**String**\n\n docs' },
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
        })
      case 'completion':
        return featureOk('completion', {
          isIncomplete: false,
          items: [
            {
              label: 'alpha',
              kind: 'method',
              insertText: 'alpha()',
              insertTextFormat: 'plainText',
              detail: 'void alpha()',
              filterText: 'alpha',
              sortText: '0001',
              textEdit: {
                range: { start: { line: 0, character: 2 }, end: { line: 0, character: 5 } },
                newText: 'alpha()',
              },
              additionalTextEdits: [
                {
                  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                  newText: 'import x;\n',
                },
              ],
            },
            { label: 'broken', textEdit: { range: { start: { line: -1, character: 0 }, end: { line: 0, character: 1 } }, newText: 'x' } },
            { label: '' },
          ],
        })
      case 'documentSymbols':
        return featureOk('documentSymbols', [
          {
            name: 'Main',
            kind: 'class',
            range: { start: { line: 0, character: 0 }, end: { line: 5, character: 0 } },
            selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 10 } },
            children: [
              {
                name: 'run',
                kind: 'method',
                range: { start: { line: 2, character: 2 }, end: { line: 4, character: 3 } },
                selectionRange: { start: { line: 2, character: 7 }, end: { line: 2, character: 10 } },
              },
            ],
          },
        ])
      case 'rename':
        return featureOk('rename', {
          changes: [
            {
              uri: 'src/a.probe',
              edits: [
                {
                  range: { start: { line: 0, character: 1 }, end: { line: 0, character: 4 } },
                  newText: 'renamed',
                },
              ],
            },
            { uri: 'src/b.probe', edits: [] },
          ],
        })
      default:
        return undefined
    }
  })
  const api = language.getEditorLanguageApi()
  const status = await api.status('s-1', 'src/a.probe')
  assert.equal(status.phase, 'ready')
  assert.equal(status.capabilities.definition, true)
  assert.equal(status.capabilities.hover, true)
  assert.equal(status.capabilities.rename, true)
  assert.equal(status.capabilities.formatting, false)

  const definitions = await api.definition('s-1', 'src/a.probe', 2, 4)
  assert.deepEqual(definitions, [
    { path: 'src/a.probe', uri: 'src/a.probe', line: 2, character: 4 },
    { uri: 'jdt://contents/a.class', line: 0, character: 1, external: true },
  ])
  const request = calls.at(-1)
  assert.equal(request.root, '/w')
  assert.equal(request.feature, 'definition')
  assert.equal(request.version, 1)
  assert.equal(request.languageId, 'probe')
  assert.equal(request.sessionId, 's-1')
  assert.deepEqual(request.request, {
    uri: 'src/a.probe',
    position: { line: 2, character: 4 },
  })
  assert.equal('document' in request, false, '位置请求不带 overlay document')
  assert.equal('timeoutMs' in request, true)

  assert.deepEqual(await api.references('s-1', 'src/a.probe', 0, 0), [
    { path: 'src/b.probe', uri: 'src/b.probe', line: 1, character: 0 },
  ])
  assert.deepEqual(calls.at(-1).request, {
    uri: 'src/a.probe',
    position: { line: 0, character: 0 },
    context: { includeDeclaration: true },
  })
  assert.equal(await api.hover('s-1', 'src/a.probe', 0, 1), '**String**\n\n docs')
  assert.equal(await api.hover('s-1', 'src/a.probe', -1, 1), undefined, '非法位置不发请求')

  const items = await api.completion('s-1', 'src/a.probe', 0, 5, undefined, 'foo.ba')
  assert.deepEqual(items, [
    {
      label: 'alpha',
      insertText: 'alpha()',
      insertTextFormat: 'plainText',
      detail: 'void alpha()',
      kind: 2,
      filterText: 'alpha',
      sortText: '0001',
      textEdit: {
        range: { start: { line: 0, character: 2 }, end: { line: 0, character: 5 } },
        newText: 'alpha()',
      },
      additionalTextEdits: [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
          newText: 'import x;\n',
        },
      ],
    },
    { label: 'broken' },
  ])
  const completionCall = calls.at(-1)
  assert.equal(completionCall.feature, 'completion')
  assert.deepEqual(completionCall.document, { uri: 'src/a.probe', text: 'foo.ba' }, '当前缓冲区作为 overlay document 发送')
  assert.deepEqual(completionCall.request, { uri: 'src/a.probe', position: { line: 0, character: 5 } })

  const symbols = await api.documentSymbols('s-1', 'src/a.probe')
  assert.deepEqual(symbols, [
    { name: 'Main', kind: 5, line: 0, character: 6, depth: 0 },
    { name: 'run', kind: 6, line: 2, character: 7, depth: 1 },
  ])

  const outcome = await api.rename('s-1', 'src/a.probe', 0, 1, 'renamed', 'class Main {}\n')
  assert.deepEqual(outcome, {
    ok: true,
    value: {
      changes: [
        {
          path: 'src/a.probe',
          edits: [
            {
              range: { start: { line: 0, character: 1 }, end: { line: 0, character: 4 } },
              newText: 'renamed',
            },
          ],
        },
      ],
    },
  })
  const renameCall = calls.at(-1)
  assert.equal(renameCall.feature, 'rename')
  assert.deepEqual(renameCall.document, { uri: 'src/a.probe', text: 'class Main {}\n' })
  assert.deepEqual(renameCall.request, {
    uri: 'src/a.probe',
    position: { line: 0, character: 1 },
    newName: 'renamed',
  })

  // 空的 declaration 结果 + 失败降级
  assert.deepEqual(await api.declaration('s-1', 'src/a.probe', 0, 0), [])
  installFeatureBridge(async (params) => {
    if (params.feature === 'hover') return featureFailure('hover', 'provider crashed')
    if (params.feature === 'definition') throw new Error('transport down')
    if (params.feature === 'rename') return featureFailure('rename', 'cannot rename')
    return undefined
  })
  assert.equal(await api.hover('s-1', 'src/a.probe', 0, 0), undefined)
  assert.deepEqual(await api.definition('s-1', 'src/a.probe', 0, 0), [])
  assert.deepEqual(await api.rename('s-1', 'src/a.probe', 0, 0, 'x', ''), {
    ok: false,
    message: 'cannot rename',
  })
})

test('★ v2 API：无桥 / 无 provider / 非 v2 语言 / 非安全路径 → 安静降级，不抛', async () => {
  await installLanguageWorld({
    descriptors: [descriptorOf('probe', ['.probe'])],
    providers: [providerOf('probe', ['definition', 'hover', 'workspaceSymbols'])],
  })
  const api = language.getEditorLanguageApi()
  assert.equal(typeof api.documentContent, 'function', 'v2 文档正文端点（新宿主）')
  assert.equal(typeof api.documentLocation, 'function', 'v2 文档位置端点（新宿主）')
  // 无桥：status failed（能力全 false）；请求返回空。
  const noBridgeStatus = await api.status('s-1', 'src/a.probe')
  assert.equal(noBridgeStatus.phase, 'failed')
  assert.equal(noBridgeStatus.capabilities.definition, false)
  assert.deepEqual(await api.definition('s-1', 'src/a.probe', 0, 0), [])
  assert.equal(await api.hover('s-1', 'src/a.probe', 0, 0), undefined)
  assert.equal((await api.rename('s-1', 'src/a.probe', 0, 0, 'x', '')).ok, false)
  const unsupported = await api.workspaceSymbols('s-1', 'Order')
  assert.equal(unsupported.supported, false)

  const calls = fakeRequestBridge()
  // 未注册语言 / 无 provider 的语言
  assert.deepEqual(await api.definition('s-1', 'src/a.unknown', 0, 0), [])
  assert.equal((await api.status('s-1', 'src/a.unknown')).phase, 'stopped')
  // 目录变量（非工作区相对 URI）不能发 Feature
  assert.deepEqual(await api.definition('s-1', 'jdt://contents/a.class', 0, 0), [])
  assert.equal(calls.length, 0, '闸门不满足不发请求')

  // 没有注册表也没有文件时的状态：stopped + 全 false。
  await clearLanguageWorld()
  installFeatureBridge(async () => undefined)
  const empty = await language.getEditorLanguageApi().status('s-1', 'src/A.java')
  assert.equal(empty.phase, 'stopped')
  assert.equal(empty.capabilities.definition, false)
})

test('★ v2 API workspaceSymbols：会话作用域 root + languageId + limit/truncate 与 kind 映射', async () => {
  await installLanguageWorld({
    descriptors: [descriptorOf('probe', ['.probe'])],
    providers: [providerOf('probe', ['workspaceSymbols'])],
  })
  installWorkspaceRoot('/workspace-a')
  const calls = []
  installFeatureBridge(async (params) => {
    calls.push(params)
    return featureOk('workspaceSymbols', [
      {
        name: 'OrderService',
        kind: 'class',
        containerName: 'app',
        location: {
          uri: 'src/OrderService.probe',
          range: { start: { line: 2, character: 0 }, end: { line: 2, character: 12 } },
        },
      },
      {
        name: 'OrderId',
        kind: 'struct',
        location: {
          uri: 'src/OrderId.probe',
          range: { start: { line: 1, character: 0 }, end: { line: 1, character: 7 } },
        },
      },
      { name: 'bad', kind: 'class', location: { uri: '', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } } },
    ])
  })
  const api = language.getEditorLanguageApi()
  const result = await api.workspaceSymbols('s-ws', 'Order', 1)
  assert.equal(result.supported, true)
  assert.equal(result.truncated, true)
  assert.deepEqual(result.symbols, [
    {
      name: 'OrderService',
      container: 'app',
      kind: 5,
      uri: 'src/OrderService.probe',
      path: 'src/OrderService.probe',
      line: 2,
      character: 0,
    },
  ])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].feature, 'workspaceSymbols')
  assert.equal(calls[0].languageId, 'probe')
  assert.equal(calls[0].root, '/workspace-a')
  assert.deepEqual(calls[0].request, { query: 'Order' })

  // 未声明 workspaceSymbols 语种：不支持、不发请求。
  const noCap = await api.workspaceSymbols('s-ws', 'Order', 10, undefined, 'other')
  assert.equal(noCap.supported, false)
  assert.equal(calls.length, 1)
})

test('★ v2 API rename 校验：null → 空 changes；越界/资源操作/非法位置返回可读失败', async () => {
  await installLanguageWorld({
    descriptors: [descriptorOf('probe', ['.probe'])],
    providers: [providerOf('probe', ['rename'])],
  })
  installWorkspaceRoot('/w')
  let nextValue = null
  installFeatureBridge(async () => featureOk('rename', nextValue))
  const api = language.getEditorLanguageApi()
  assert.deepEqual(await api.rename('s-1', 'src/a.probe', 0, 0, 'x', ''), {
    ok: true,
    value: { changes: [] },
  })
  nextValue = {
    changes: [
      {
        uri: 'src/a.probe',
        edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: 'x' }],
      },
    ],
    resourceOperations: [{ kind: 'create', uri: 'new.probe' }],
  }
  const resource = await api.rename('s-1', 'src/a.probe', 0, 0, 'x', '')
  assert.equal(resource.ok, false)
  assert.match(resource.message, /unsupported file operations/u)
  nextValue = {
    changes: [
      {
        uri: '/outside/a.probe',
        edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: 'x' }],
      },
    ],
  }
  const outside = await api.rename('s-1', 'src/a.probe', 0, 0, 'x', '')
  assert.equal(outside.ok, false)
  assert.match(outside.message, /outside the workspace root/u)
  nextValue = { changes: 'bad' }
  assert.equal((await api.rename('s-1', 'src/a.probe', 0, 0, 'x', '')).ok, false)
  assert.equal((await api.rename('s-1', 'src/a.probe', 0, 0, '  ', '')).ok, false)
})

test('★ 键盘 / 鼠标入口：能力位驱动；Java 本地语法兜底独立；外部提供者文档保留入口', async () => {
  await installLanguageWorld({
    descriptors: [descriptorOf('probe', ['.probe'])],
    providers: providersOfDescriptor({
      languageId: 'probe',
      capabilities: ALL_EDITOR_CAPABILITIES,
      hasLanguageService: true,
    }),
  })
  const probe = editorKeymapContextFor({
    fileName: 'main.probe',
    readOnly: false,
    sessionId: 's-1',
    path: 'src/main.probe',
    onSave: () => undefined,
  })
  assert.equal(probe.knownLanguage, true)
  assert.equal(probe.languageId, 'probe')
  assert.equal(probe.navigation, true)
  assert.equal(probe.outline, true)
  assert.equal(probe.moveMember, false)
  assert.equal(symbolNavigationEnabled('src/main.probe', 'main.probe'), true)
  assert.equal(symbolNavExtensions({ sessionId: 's-1', path: 'src/main.probe', fileName: 'main.probe' }).length, 1)

  // 能力位 false 的假语言：入口隐藏。
  await installLanguageWorld({
    descriptors: [descriptorOf('probe', ['.probe'])],
    providers: [providerOf('probe', ['hover'])],
  })
  const hidden = editorKeymapContextFor({
    fileName: 'main.probe',
    readOnly: false,
    sessionId: 's-1',
    path: 'src/main.probe',
    onSave: () => undefined,
  })
  assert.equal(hidden.knownLanguage, true)
  assert.equal(hidden.navigation, false)
  assert.equal(hidden.outline, false)
  assert.equal(symbolNavigationEnabled('src/main.probe', 'main.probe'), false)
  assert.deepEqual(symbolNavExtensions({ sessionId: 's-1', path: 'src/main.probe', fileName: 'main.probe' }), [])
  assert.deepEqual(symbolNavExtensions({ sessionId: 's-1', path: 'src/x.unknown', fileName: 'x.unknown' }), [])

  // 没有 v2 注册表 / provider：Java 本地语法仍让 Ctrl+点击 / 大纲 / 移动成员可用。
  await clearLanguageWorld()
  assert.equal(language.getEditorLanguageApi() !== undefined, true, 'v2 API 实例始终可用（安静降级）')
  const java = editorKeymapContextFor({
    fileName: 'A.java',
    readOnly: false,
    sessionId: 's-1',
    path: 'src/A.java',
    onSave: () => undefined,
  })
  assert.equal(java.navigation, true)
  assert.equal(java.outline, true)
  assert.equal(java.moveMember, true)
  assert.equal(language.getEditorLanguages().length, 0)
  assert.equal(localSyntaxFor('src/A.java')?.moveMembers, true)

  // 只读提供者文档：导航 / 大纲入口按提供者通道保留，移动成员关闭。
  const externalUri = 'file:///opt/tools/typeshed/stdlib/builtins.pyi'
  const external = editorKeymapContextFor({
    fileName: 'builtins.pyi',
    readOnly: true,
    sessionId: 's-1',
    path: externalUri,
    documentNavigation: { uri: externalUri },
    onSave: () => undefined,
  })
  assert.equal(external.navigation, true)
  assert.equal(external.outline, true)
  assert.equal(external.moveMember, false)

  // 普通只读工作区文件不装导航。
  await installLanguageWorld({
    descriptors: [descriptorOf('probe', ['.probe'])],
    providers: providersOfDescriptor({ languageId: 'probe', capabilities: ALL_EDITOR_CAPABILITIES }),
  })
  const plain = editorKeymapContextFor({
    fileName: 'main.probe',
    readOnly: true,
    sessionId: 's-1',
    path: 'src/main.probe',
    onSave: () => undefined,
  })
  assert.equal(plain.navigation, false)
  assert.equal(plain.outline, false)
})

test('★ 安静降级：没有 provider 时跳转命令给可读提示、不抛；local-syntax 不依赖宿主', async () => {
  window.setTimeout = () => 0
  await clearLanguageWorld()
  const { locateAt } = await import('../../.scratch/client/client/editor/navigate.js')
  const notices = []
  const dom = {
    isConnected: true,
    children: [],
    querySelector: () => null,
    append(node) {
      this.children.push(node)
      notices.push(node.textContent)
    },
  }
  const view = {
    state: EditorState.create({ doc: 'class A {}\n' }),
    dom,
    dispatch() {},
    focus() {},
  }
  await locateAt(view, 'definition', { sessionId: 's-1', path: 'src/A.java' }, { line: 0, character: 6 })
  assert.equal(notices.length, 1)
  assert.match(notices[0], /不可用|不支持/u)
  assert.equal(localSyntaxFor('src/A.java')?.navigation, true)
})
