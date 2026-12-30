// **外部只读文档 / 类源码的 v2 客户端链路**：
//   · `v2EditorLanguageApi.documentContent` / `documentLocation` 走
//     `POST /devtools-languages/document`，按文档语言 / 文档提供者补 languageId；
//   · `jdt://` 的 status 用提供者声明的 languageId=java 判断可用（悬停 / 跳转入口不隐藏）；
//   · `file://` 外部文档与 `jdt://` 类源码都经 `DocumentHost` 映射到只读视图；
//   · 失败 / 旧宿主 / 非法响应安静降级成可读失败（不抛）。
import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { installDom } from './dom.mjs'
import {
  clearLanguageWorld,
  descriptorOf,
  installFeatureBridge,
  installLanguageWorld,
  installWorkspaceRoot,
  providerOf,
} from './v2-language-world.mjs'

register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function resolve(specifier, context, nextResolve) {\n' +
        "  if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {\n" +
        "    return { url: 'data:text/javascript,' + encodeURIComponent('export const HoverCard = () => null; export const Menu = () => null; export const MenuItemButton = () => null; export const IconCloseOutlineMedium = () => null'), shortCircuit: true }\n" +
        '  }\n' +
        '  return nextResolve(specifier, context)\n' +
        '}\n',
    ),
)

installDom()

const language = await import('../../.scratch/client/client/editor/editor-language.js')
const documentHost = await import('../../.scratch/client/client/view/DocumentHost.js')
const classSource = await import('../../.scratch/client/client/view/ClassSourceViewer.js')
const openLocation = await import('../../.scratch/client/client/editor/open-location.js')

const EXTERNAL_URI = 'file:///opt/tools/node_modules/server/dist/typeshed/stdlib/builtins.pyi'
const JDT_URI = 'jdt://contents/java.base/java.lang/String.class'

/** 安装一个带 java / python 描述符与 provider 的 v2 世界。 */
async function installWorld({ bridge = true } = {}) {
  await installLanguageWorld({
    descriptors: [descriptorOf('java', ['.java']), descriptorOf('python', ['.py', '.pyi'])],
    providers: [
      providerOf('java', ['definition', 'declaration', 'references', 'hover', 'documentSymbols']),
      providerOf('python', ['definition', 'declaration', 'references', 'hover', 'documentSymbols']),
    ],
    root: '/w',
  })
  installWorkspaceRoot('/w')
  if (bridge) installFeatureBridge(async () => undefined)
}

/** 替换全局 fetch 捕获文档端点请求；返回记录与还原函数。 */
function mockDocumentFetch(responder) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body))
    calls.push({ url: String(url), init, body })
    const payload = await responder(body)
    if (payload === undefined) return { ok: false, status: 404, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => payload }
  }
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

const waitTick = () => new Promise((resolve) => setTimeout(resolve, 15))

test.afterEach(async () => {
  await clearLanguageWorld()
})

test('★ documentContent：file:// 外部文档按扩展名解析 languageId → 走 v2 文档端点 → 归一正文', async () => {
  await installWorld()
  const fetch = mockDocumentFetch(async () => ({
    ok: true,
    value: {
      uri: EXTERNAL_URI,
      label: 'builtins.pyi',
      detail: 'pyright · typeshed',
      languageId: 'python',
      text: 'def print(*args): ...\n',
      readOnly: true,
      origin: 'server',
    },
  }))
  try {
    const api = language.getEditorLanguageApi()
    const outcome = await api.documentContent('s-1', EXTERNAL_URI)
    assert.deepEqual(outcome, {
      ok: true,
      value: {
        uri: EXTERNAL_URI,
        label: 'builtins.pyi',
        detail: 'pyright · typeshed',
        languageId: 'python',
        text: 'def print(*args): ...\n',
        readOnly: true,
        origin: 'server',
      },
    })
    assert.equal(fetch.calls.length, 1)
    const call = fetch.calls[0]
    assert.equal(call.url, '/devtools-languages/document')
    assert.equal(call.init.method, 'POST')
    assert.equal(call.init.credentials, 'same-origin')
    assert.equal(call.init.cache, 'no-store')
    assert.equal(call.body.action, 'content')
    assert.equal(call.body.root, '/w')
    assert.equal(call.body.sessionId, 's-1')
    assert.equal(call.body.uri, EXTERNAL_URI)
    assert.equal(call.body.languageId, 'python', 'file:// 外部文档也带上由扩展名解析的语言')
  } finally {
    fetch.restore()
  }
})

test('★ documentContent：jdt:// 经文档提供者 languageId=java 路由；响应 readOnly 恒为 true', async () => {
  await installWorld()
  const fetch = mockDocumentFetch(async () => ({
    ok: true,
    value: {
      uri: JDT_URI,
      label: 'String',
      detail: 'JDK · java.base',
      languageId: 'java',
      text: 'public final class String {}\n',
      readOnly: false,
      origin: 'toolchain',
    },
  }))
  try {
    const api = language.getEditorLanguageApi()
    const outcome = await api.documentContent('s-1', JDT_URI)
    assert.equal(outcome.ok, true)
    assert.equal(outcome.value.readOnly, true, '只读契约不受响应字段影响')
    assert.equal(outcome.value.text, 'public final class String {}\n')
    assert.equal(outcome.value.detail, 'JDK · java.base')
    const body = fetch.calls[0].body
    assert.equal(body.languageId, 'java', 'jdt 文档提供者声明 languageId=java')
    assert.equal(body.action, 'content')
  } finally {
    fetch.restore()
  }
})

test('★ documentContent：旧宿主 / 404 / 非法失败码 → 可读 unavailable；不抛', async () => {
  await installWorld()
  const fetch = mockDocumentFetch(async () => undefined)
  try {
    const api = language.getEditorLanguageApi()
    const missing = await api.documentContent('s-1', EXTERNAL_URI)
    assert.equal(missing.ok, false)
    assert.equal(missing.failure.code, 'unavailable')
    assert.match(missing.failure.message, /not available/u)
    const emptyUri = await api.documentContent('s-1', '')
    assert.equal(emptyUri.ok, false)
  } finally {
    fetch.restore()
  }
  const fetch2 = mockDocumentFetch(async () => ({
    ok: false,
    failure: { code: 'weird-code', message: '/etc/passwd is not allowed' },
  }))
  try {
    const api = language.getEditorLanguageApi()
    const denied = await api.documentContent('s-1', EXTERNAL_URI)
    assert.equal(denied.ok, false)
    assert.equal(denied.failure.code, 'unavailable', '未知失败码收窄到契约五码')
    assert.match(denied.failure.message, /not allowed/u)
  } finally {
    fetch2.restore()
  }
})

test('★ documentLocation：definition / references / hover 走文档端点，映射回旧契约；失败 / 非法形状 → undefined', async () => {
  await installWorld()
  const replies = [
    {
      ok: true,
      value: {
        kind: 'definition',
        locations: [
          {
            uri: 'src/a.py',
            range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } },
          },
          {
            uri: EXTERNAL_URI,
            range: { start: { line: 4, character: 0 }, end: { line: 4, character: 3 } },
          },
        ],
      },
    },
    {
      ok: true,
      value: {
        kind: 'references',
        locations: [{ uri: 'src/b.py', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }],
      },
    },
    { ok: true, value: { kind: 'hover', text: '**hint**' } },
    { ok: false, failure: { code: 'unsupported', message: 'not open' } },
    { ok: true, value: { kind: 'definition', locations: 'bad' } },
  ]
  const fetch = mockDocumentFetch(async () => replies.shift())
  try {
    const api = language.getEditorLanguageApi()
    const definition = await api.documentLocation('s-1', EXTERNAL_URI, 2, 4, 'definition')
    assert.deepEqual(definition, {
      kind: 'definition',
      locations: [
        { path: 'src/a.py', uri: 'src/a.py', line: 1, character: 2 },
        { uri: EXTERNAL_URI, line: 4, character: 0, external: true },
      ],
    })
    assert.deepEqual(fetch.calls[0].body, {
      action: 'location',
      root: '/w',
      sessionId: 's-1',
      uri: EXTERNAL_URI,
      line: 2,
      character: 4,
      kind: 'definition',
      languageId: 'python',
      timeoutMs: 30_000,
    })
    assert.deepEqual(await api.documentLocation('s-1', EXTERNAL_URI, 0, 0, 'references'), {
      kind: 'references',
      locations: [{ path: 'src/b.py', uri: 'src/b.py', line: 0, character: 0 }],
    })
    assert.deepEqual(await api.documentLocation('s-1', EXTERNAL_URI, 0, 0, 'hover'), {
      kind: 'hover',
      text: '**hint**',
    })
    assert.equal(await api.documentLocation('s-1', EXTERNAL_URI, 0, 0, 'definition'), undefined)
    assert.equal(await api.documentLocation('s-1', EXTERNAL_URI, 0, 0, 'definition'), undefined)
    assert.equal(await api.documentLocation('s-1', EXTERNAL_URI, -1, 0, 'definition'), undefined, '非法位置不发请求')
    assert.equal(await api.documentLocation('s-1', EXTERNAL_URI, 0, 0, 'bogus'), undefined, '未知 kind 不发请求')
  } finally {
    fetch.restore()
  }
})

test('★ status：jdt:// 文档用提供者 languageId 判定可用（悬停 / 跳转入口不隐藏）；file:// 用扩展名', async () => {
  await installWorld()
  const api = language.getEditorLanguageApi()
  const jdt = await api.status('s-1', JDT_URI)
  assert.equal(jdt.phase, 'ready')
  assert.equal(jdt.capabilities.definition, true)
  assert.equal(jdt.capabilities.hover, true)
  const external = await api.status('s-1', EXTERNAL_URI)
  assert.equal(external.phase, 'ready')
  assert.equal(external.capabilities.hover, true)
  // 未知文档名仍 stopped（不虚报语言服务）
  const unknown = await api.status('s-1', 'jdt://contents/java.base/java.lang/Thing.txt')
  assert.equal(unknown.phase, 'ready', 'jdt 提供者声明 java，与文件名扩展无关')
  const relative = await api.status('s-1', 'src/a.unknown')
  assert.equal(relative.phase, 'stopped')
})

test('★ close：只读文档 URI 触发 close POST（jdt 幂等；工作区路径不发请求）', async () => {
  await installWorld()
  const fetch = mockDocumentFetch(async () => ({ ok: true, value: false }))
  try {
    installWorkspaceRoot('/w')
    const api = language.getEditorLanguageApi()
    api.close('s-1', 'src/a.java')
    api.close('s-1', EXTERNAL_URI)
    await waitTick()
    assert.equal(fetch.calls.length, 1, '工作区文件路径不触发文档端点')
    assert.equal(fetch.calls[0].body.action, 'close')
    assert.equal(fetch.calls[0].body.uri, EXTERNAL_URI)
    assert.equal(fetch.calls[0].body.root, '/w')
  } finally {
    fetch.restore()
  }
})

test('★ classSourceViewOf：undefined / ok / failure 三态纯映射；正文行数按换行算', () => {
  assert.deepEqual(classSource.classSourceViewOf(undefined), { kind: 'missing' })
  assert.deepEqual(
    classSource.classSourceViewOf({
      ok: true,
      value: {
        uri: JDT_URI,
        label: 'String',
        text: 'package java.lang;\n\npublic final class String {}\n',
        readOnly: true,
        origin: 'toolchain',
      },
    }),
    { kind: 'source', text: 'package java.lang;\n\npublic final class String {}\n', lineCount: 4 },
  )
  assert.deepEqual(
    classSource.classSourceViewOf({
      ok: false,
      failure: { code: 'too-large', message: 'larger than 2 MiB' },
    }),
    { kind: 'failed', code: 'too-large', reason: 'larger than 2 MiB' },
  )
  assert.deepEqual(
    classSource.classSourceViewOf({ ok: false, failure: { code: 'unavailable', message: '' } }),
    { kind: 'failed', code: 'unavailable' },
  )
})

test('★ DocumentHost：jdt 提供者映射到类源码只读视图（标题 / 来源 / 只读），外部 file 视图仍可用', () => {
  const jdtMarkup = renderToStaticMarkup(
    createElement(documentHost.DocumentHost, {
      sessionId: 's-1',
      document: { uri: JDT_URI, provider: 'jdt' },
    }),
  )
  assert.match(jdtMarkup, /data-files-document="jdt:\/\/contents\/java\.base\/java\.lang\/String\.class"/u)
  assert.match(jdtMarkup, /String/u)
  assert.match(jdtMarkup, /JDK · java\.base/u)
  assert.match(jdtMarkup, /正在读取类源码|Reading class sources/u)
  assert.match(jdtMarkup, /只读/u)

  const externalMarkup = renderToStaticMarkup(
    createElement(documentHost.DocumentHost, {
      sessionId: 's-1',
      document: { uri: EXTERNAL_URI, provider: 'file-external' },
    }),
  )
  assert.match(externalMarkup, /data-files-document="file:\/\/\/opt\/tools\/node_modules\/server\/dist\/typeshed\/stdlib\/builtins\.pyi"/u)
  assert.match(externalMarkup, /builtins\.pyi/u)
  assert.match(externalMarkup, /只读/u)
})

test('★ 打开计划：jdt 目标走只读文档（不再 unsupported）', () => {
  const jdt = openLocation.planLocationOpen({ uri: JDT_URI, line: 10, external: true })
  assert.deepEqual(jdt, { kind: 'document', uri: JDT_URI, line: 11 })
})
