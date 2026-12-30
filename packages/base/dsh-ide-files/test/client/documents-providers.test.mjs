// **文档提供者注册表**（ADR-0028：file-external 外部源码 + jdt 类源码）。
//
// 钉住注册表契约：
//   · scheme 分派：file-external 只认工作区外 file:；jdt: 归 jdt 提供者；
//   · `claims()`：工作区根未知先认领，根已知则按边界判定；
//   · 同 scheme 多个提供者：按登记顺序，先登记者优先；
//   · `navigation` 通道：提供者自己声明，通用编辑器据此分派。
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const registry = await import('../../.scratch/client/client/documents/registry.js')
const { fileExternalDocument } = await import('../../.scratch/client/client/documents/file-external.js')
const { jdtDocument } = await import('../../.scratch/client/client/documents/jdt.js')

const EXTERNAL_URI = 'file:///opt/tools/node_modules/server/dist/typeshed/stdlib/builtins.pyi'
const JDT_URI = 'jdt://contents/java.base/java.lang/String.class'

test('★ scheme 分派：file → file-external；jdt → jdt；未知 scheme 与相对路径一律拒绝', () => {
  assert.equal(registry.documentProviderForUri(EXTERNAL_URI)?.id, 'file-external')
  assert.equal(registry.documentProviderForUri(JDT_URI)?.id, 'jdt')
  assert.equal(registry.documentProviderForUri('https://example.invalid/a.py'), undefined)
  assert.equal(registry.documentProviderForUri('zip://archive/x.py'), undefined)
  assert.equal(registry.documentProviderForUri('src/A.java'), undefined)
  assert.equal(registry.documentProviderForUri(''), undefined)
  assert.equal(registry.documentProviderForUri(undefined), undefined)
  assert.deepEqual(registry.documentRefOf(JDT_URI), { uri: JDT_URI, provider: 'jdt' })
  assert.equal(registry.isDocumentUri('zip://archive/x.py'), false)
})

test('★ claims()：file-external 只认工作区外；根未知时先认领', () => {
  const facts = { workspaceRoot: '/ws' }
  assert.equal(registry.documentRefOf('file:///ws/src/a.py', facts), undefined, '区内 file: 交给现有文件编辑器')
  assert.equal(registry.documentRefOf('file:///opt/typeshed/builtins.pyi', facts)?.provider, 'file-external')
  assert.equal(registry.documentRefOf('file:///ws/src/a.py')?.provider, 'file-external')
})

function provider(id, scheme, claims) {
  return {
    id,
    scheme,
    readOnly: true,
    labelOf: () => id,
    ...(claims === undefined ? {} : { claims }),
  }
}

test('★ 同 scheme 多提供者：先登记者优先；先登记者 claims() 拒绝时下一个接手', () => {
  registry.registerDocumentProvider(provider('demo-first', 'demo', (uri) => uri.endsWith('/owned')))
  registry.registerDocumentProvider(provider('demo-second', 'demo'))
  assert.equal(registry.documentProviderForUri('demo://x/owned')?.id, 'demo-first')
  assert.equal(registry.documentLabelOf({ uri: 'demo://x/owned', provider: 'demo-first' }), 'demo-first')
  assert.equal(registry.documentProviderForUri('demo://x/other')?.id, 'demo-second')
  assert.deepEqual(registry.documentRefOf('demo://x/other'), { uri: 'demo://x/other', provider: 'demo-second' })
})

test('★ navigation 通道在提供者里：file-external / jdt 都走通用文档位置端点', () => {
  assert.equal(fileExternalDocument.navigation, 'language-service', '外部只读源码走通用文档位置端点')
  assert.equal(registry.documentNavigationChannelOf(EXTERNAL_URI), 'language-service')
  assert.equal(jdtDocument.navigation, 'language-service', '类源码走 v2 文档位置端点（jdt:// URI）')
  assert.equal(registry.documentNavigationChannelOf(JDT_URI), 'language-service')
  assert.equal(registry.documentNavigationChannelOf('zip://archive/x.py'), undefined)
  assert.equal(registry.documentNavigationChannelOf('src/A.java'), undefined)
  assert.equal(registry.documentNavigationChannelOf(undefined), undefined)
})

test('★ jdt 提供者：标题是类名 + 来源；languageId=java 供文档内悬停 / 位置路由', () => {
  assert.equal(jdtDocument.languageId, 'java')
  assert.equal(fileExternalDocument.languageId, undefined, 'file-external 的语言由扩展名解析')
  assert.equal(registry.documentLabelOf({ uri: JDT_URI, provider: 'jdt' }), 'String · JDK · java.base')
  assert.equal(
    registry.documentLabelOf({ uri: 'jdt://contents/demo-1.0.jar/com/example/A.class', provider: 'jdt' }),
    'A · demo-1.0',
  )
})

test('★ 提供者声明是唯一判据：换一个提供者，editor 看到的分派跟着变', () => {
  registry.registerDocumentProvider(provider('demo-navigation', 'demo-nav', undefined))
  assert.equal(registry.documentNavigationChannelOf('demo-nav://x'), undefined)
  registry.registerDocumentProvider({ ...provider('demo-navigation', 'demo-nav2', undefined), navigation: 'language-service' })
  assert.equal(registry.documentNavigationChannelOf('demo-nav2://x'), 'language-service')
})

/** 去掉块注释 / 行注释（判据看代码形态，不看解释性注释）。 */
function codeOf(text) {
  return text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '')
}

test('★ 泛型编辑器 / 快捷键模块不认识 jdt：没有 scheme 字面量、没有提供者 id 比较', () => {
  const root = fileURLToPath(new URL('../../src/client/', import.meta.url))
  const modules = [
    'editor/navigate.ts',
    'editor/symbol-nav.ts',
    'editor/open-location.ts',
    'editor/nav-history.ts',
    'editor/keymap-context.ts',
    'editor/CodeEditor.tsx',
    'editor/location-choice.ts',
  ]
  for (const module of modules) {
    const code = codeOf(readFileSync(join(root, module), 'utf8'))
    assert.ok(!code.includes('jdt://'), `${module} 的代码里出现了 jdt:// 字面量`)
    assert.doesNotMatch(code, /documents\/jdt\.js/u, `${module} 直接 import 了 jdt 提供者（判据应在注册表）`)
    assert.doesNotMatch(code, /provider\s*===\s*'jdt'/u, `${module} 按提供者 id 判 jdt`)
  }
})

test('★ 提供者契约：只读是声明出来的能力位，未知 scheme / 未知提供者 id 一律拒绝', () => {
  for (const id of ['file-external', 'jdt']) {
    const provider = registry.documentProviderOf({ provider: id })
    assert.notEqual(provider, undefined, `${id} 没有登记`)
    assert.equal(provider.readOnly, true, `${id} 的只读必须是提供者声明的能力位`)
    assert.equal(provider.scheme, provider.scheme.toLowerCase(), `${id} 的 scheme 必须是小写规范形式`)
    assert.equal(typeof provider.labelOf, 'function', `${id} 必须能给出页签标题`)
  }
  assert.equal(registry.documentProviderOf({ provider: 'zip' }), undefined)
  assert.equal(registry.documentProviderOf(undefined), undefined)
  for (const uri of [
    'https://example.invalid/a.py',
    'data:text/plain,hello',
    'zip://archive/x.py',
    'untitled:Untitled-1',
  ]) {
    assert.equal(registry.documentProviderForUri(uri), undefined, `${uri} 不该被任何提供者认领`)
    assert.equal(registry.documentRefOf(uri), undefined)
    assert.equal(registry.isDocumentUri(uri), false)
    assert.equal(registry.documentNavigationChannelOf(uri), undefined)
  }
})

test('★ claims() 边界：file-external 只认区外（根自身/前缀相似路径都判对）', () => {
  const facts = { workspaceRoot: '/ws' }
  assert.equal(registry.documentRefOf('file:///ws', facts), undefined)
  assert.equal(registry.documentRefOf('file:///ws/', facts), undefined)
  assert.equal(registry.documentRefOf('file:///ws2/a.py', facts)?.provider, 'file-external')
  assert.equal(registry.documentRefOf('file:///ws/a.py', { workspaceRoot: '' })?.provider, 'file-external')
  assert.equal(registry.documentRefOf('file:/ws/a.py', facts), undefined)
  assert.equal(registry.documentRefOf('file:///ws/a.py', facts), undefined)
})

function sourcesOf(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const child = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourcesOf(child))
    else if (/\.tsx?$/u.test(entry.name)) out.push(child)
  }
  return out
}

test('★ 认 scheme 的代码只在 class-source 解析器：jdt:// 字面量只许在 editor/class-source.ts', () => {
  const root = fileURLToPath(new URL('../../src/client/', import.meta.url))
  const allowed = new Set(['editor/class-source.ts'])
  const offenders = []
  for (const file of sourcesOf(root)) {
    const modulePath = relative(root, file).split('\\').join('/')
    if (!codeOf(readFileSync(file, 'utf8')).includes('jdt://')) continue
    if (!allowed.has(modulePath)) offenders.push(modulePath)
  }
  assert.deepEqual(
    offenders.sort(),
    [],
    `这些模块的代码里还有 jdt:// 字面量（认 scheme 的代码只许在 provider）：\n${offenders.join('\n')}`,
  )
})
