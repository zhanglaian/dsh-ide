// runs 命名空间客户端描述符 ↔ host @Remote 方法一一对应（W7 保留端点）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { registerParityTests } from '../../../../test/remote-parity.mjs'

const { host, client } = registerParityTests(
  {
    dir: 'dsh-ide-runs',
    descriptorName: 'runsDescriptor',
    namespace: 'runs',
    minMethods: 40,
  },
  assert,
  test,
)

test('W7：v1 语言服务 / Java / 编辑器语言路由端点已从两端删除', () => {
  for (const name of [
    'languageServiceStatus',
    'languageServiceSync',
    'languageServiceClose',
    'languageServiceRestart',
    'languageServiceInstall',
    'languageServiceHover',
    'languageServiceCompletion',
    'languageServiceDefinition',
    'languageServiceDiagnostics',
    'languageServiceDeclaration',
    'languageServiceTypeDefinition',
    'languageServiceReferences',
    'languageServiceImplementation',
    'languageServiceRename',
    'languageServiceDocumentSymbols',
    'languageServiceWorkspaceSymbols',
    'languageServiceDocumentContent',
    'languageServiceDocumentLocation',
    'editorLanguages',
    'javaStatus',
    'javaSync',
    'javaClose',
    'javaDefinition',
    'javaReferences',
    'javaImplementation',
    'javaDeclaration',
    'javaTypeDefinition',
    'javaClassFile',
    'javaClassDefinition',
    'javaClassReferences',
    'javaWorkspaceSymbol',
    'javaDocumentSymbol',
    'javaHover',
    'javaDiagnostics',
    'javaCheck',
    'javaSessionStatuses',
    'javaInstall',
  ]) {
    assert.equal(host.has(name), false, `host 仍暴露 v1 端点 ${name}`)
    assert.equal(client.has(name), false, `client 仍声明 v1 端点 ${name}`)
  }
})

test('W7：保留的 run / debug / test / 构建 / 工具链端点仍在两端', () => {
  for (const name of [
    'start',
    'exec',
    'launchList',
    'launchSave',
    'launchRun',
    'launchRunTypes',
    'mavenInstall',
    'toolchainInstall',
    'projectConfig',
    'projectConfigAt',
    'launchToolchains',
    'devPlan',
    'devStart',
    'debugAttach',
    'debugState',
    'debugToggleBreakpoint',
    'debugEvents',
    'globalSettings',
    'globalSettingsCatalog',
  ]) {
    assert.ok(host.has(name), `host 缺少保留端点 ${name}`)
    assert.ok(client.has(name), `client 缺少保留端点 ${name}`)
  }
})

test('runs：票 04 launchRun 第四个参数 origin 两边都在，入口原样转发', () => {
  assert.deepEqual(client.get('launchRun').wires, ['workspaceFileScope', 'id', 'mode', 'origin'])
  const entry = readFileSync(new URL('../src/client/index.tsx', import.meta.url), 'utf8')
  assert.match(
    entry,
    /launchRun: \(sessionId, id, mode: 'run' \| 'debug' \| 'dev', origin\) =>\s*\n\s*runs\.launchRun\(sessionId, id, mode, origin\),/u,
  )
})

test('runs：debugEvents 仍是 stream 且客户端声明取消', () => {
  assert.equal(host.get('debugEvents').stream, true)
  assert.equal(client.get('debugEvents').stream, true)
  assert.equal(client.get('debugEvents').cancellation, true)
})

test('runs：Tests 工具窗三个端点（testDiscover / testRun / testCancel）两端参数逐字一致', () => {
  assert.deepEqual(client.get('testDiscover').wires, ['workspaceFileScope', 'request'])
  assert.deepEqual(host.get('testDiscover').params, ['workspaceFileScope', 'request'])
  assert.deepEqual(client.get('testRun').wires, ['workspaceFileScope', 'request'])
  assert.deepEqual(host.get('testRun').params, ['workspaceFileScope', 'request'])
  assert.deepEqual(client.get('testCancel').wires, ['workspaceFileScope', 'requestId'])
  assert.deepEqual(host.get('testCancel').params, ['workspaceFileScope', 'requestId'])
  const entry = readFileSync(new URL('../src/client/index.tsx', import.meta.url), 'utf8')
  assert.match(entry, /testDiscover: \(sessionId, request\) => runs\.testDiscover\(sessionId, request\),/u)
  assert.match(entry, /testRun: \(sessionId, request\) => runs\.testRun\(sessionId, request\),/u)
  assert.match(entry, /testCancel: \(sessionId, requestId\) => runs\.testCancel\(sessionId, requestId\),/u)
})
