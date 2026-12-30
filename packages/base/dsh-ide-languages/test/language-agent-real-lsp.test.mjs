/**
 * 语言 Agent 工具的**真实** `typescript-language-server` 冒烟（本机已安装时运行，否则 skip）。
 *
 * 与 `language-agent-lsp.test.mjs` 的 fake LSP server 不同：这里启动真实的
 * typescript-language-server（node 子进程 + stdio JSON-RPC），走
 * `LanguagePlatform → attachLspEngine → LanguageFeatureEndpoint → devtoolsLanguageAgent →
 * ide_* 工具` 全链路，验证真实语义诊断（首拉可能为空，需有界轮询）、定义、引用、
 * 文档符号、代码动作、服务状态与一次可控重启。
 *
 * 服务器查找顺序：`DSH_REAL_TSSERVER_CLI` → `$DSH_IDE_HOME/language-servers/...` →
 * `~/.dsh/dshIDE/language-servers/node_modules/typescript-language-server/lib/cli.mjs`。
 * 找不到时 skip，不伪造结果。真实 jdtls / pyright 不在本测试范围（本机 Java 运行时不可用）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { LanguagePlatform } from '../lib/host/kernel.js'
import { attachLspEngine } from '../lib/host/lsp/index.js'
import { createWorkspaceReadPort, lspDocumentSourceFromNode } from '../lib/host/ports.js'
import { LanguageFeatureEndpoint } from '../lib/host/remote.js'
import { ServerStatusEndpoint } from '../lib/host/server-status-endpoint.js'
import { createLanguageAgentApi } from '../lib/host/language-agent-api.js'
import { registerLanguageTools } from '../lib/host/language-tools.js'
import { createChildProcessExecutionPort } from './fixtures/execution-port.mjs'

const LANG = 'typescript'
const PROVIDER_ID = 'smoke#ts'

function findTsserverCli() {
  const override = process.env.DSH_REAL_TSSERVER_CLI
  if (typeof override === 'string' && override !== '' && existsSync(override)) return override
  const roots = []
  if (typeof process.env.DSH_IDE_HOME === 'string' && process.env.DSH_IDE_HOME !== '') {
    roots.push(join(process.env.DSH_IDE_HOME, 'language-servers'))
  }
  roots.push(join(homedir(), '.dsh', 'dshIDE', 'language-servers'))
  for (const root of roots) {
    for (const relative of ['lib/cli.mjs', 'lib/cli.js']) {
      const candidate = join(root, 'node_modules', 'typescript-language-server', relative)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

const tsserverCli = findTsserverCli()
const skip =
  tsserverCli === undefined
    ? '未找到本机 typescript-language-server（设置 DSH_REAL_TSSERVER_CLI 或安装到 ~/.dsh/dshIDE/language-servers 后重跑）'
    : false

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeExec(root) {
  return {
    agent: { session: { header: { id: 'real-lsp-session', cwd: root } } },
    signal: new AbortController().signal,
  }
}

function makeStack(t, cli) {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-real-tsls-'))
  mkdirSync(join(workspace, 'src'), { recursive: true })
  writeFileSync(
    join(workspace, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { target: 'ES2020', module: 'ESNext', strict: true, noEmit: true },
      include: ['src'],
    }),
  )
  writeFileSync(
    join(workspace, 'src', 'a.ts'),
    'export function add(a: number, b: number): number {\n  const unused = 1\n  return a + b\n}\n',
  )
  writeFileSync(
    join(workspace, 'src', 'b.ts'),
    'export function mul(x: number, y: number): number {\n  return x * y\n}\nconst n: string = mul(2, 3)\n',
  )
  const features = ['definition', 'references', 'documentSymbols', 'codeActions', 'diagnostics', 'hover'].map(
    (id) => ({ id, version: 1 }),
  )
  const descriptor = {
    id: PROVIDER_ID,
    role: 'language-server',
    name: 'TypeScript language server (smoke)',
    scope: 'language',
    languages: [LANG],
    priority: 10,
    features,
  }
  const implementation = {
    ...descriptor,
    async resolveServer() {
      return {
        command: process.execPath,
        args: [cli, '--stdio'],
        env: {},
        languageIdMap: { [LANG]: 'typescript' },
        initializationOptions: {},
      }
    },
  }
  const manifest = {
    schemaVersion: 1,
    minPlatformVersion: '2.0.0',
    id: 'smoke',
    name: 'TypeScript smoke pack',
    languages: [{ id: LANG, name: 'TypeScript', extensions: ['.ts'] }],
    editor: [{ id: 'typescript-editor', languageId: LANG }],
    providers: [
      {
        id: 'ts',
        role: 'language-server',
        name: 'TypeScript language server (smoke)',
        scope: 'language',
        languages: [LANG],
        priority: 10,
        features,
      },
    ],
    permissions: ['process.exec', 'project.read'],
  }
  const execution = createChildProcessExecutionPort()
  const platform = new LanguagePlatform({ ports: { execution: execution.port } })
  const engine = attachLspEngine(platform, {
    execution: execution.port,
    documents: lspDocumentSourceFromNode(workspace),
    snippetSupport: true,
  })
  const disposers = [
    platform.registerManifest(manifest),
    platform.registerLanguage({ id: LANG, name: 'TypeScript', fileMatch: { extensions: ['.ts'] } }, { packId: 'smoke' }),
    platform.registerProvider({
      descriptor,
      implementation,
      packId: 'smoke',
      permissions: manifest.permissions,
    }),
  ]
  const allowedRoots = () => [workspace]
  const endpoint = new LanguageFeatureEndpoint({ platform, allowedRoots })
  const serverStatus = new ServerStatusEndpoint({
    platform,
    engine,
    allowedRoots,
    sessionRoot: () => workspace,
  })
  const api = createLanguageAgentApi({
    platform: () => platform,
    endpoint,
    serverStatus,
    workspace: createWorkspaceReadPort({ root: workspace }),
  })
  const tools = new Map()
  registerLanguageTools(
    {
      tools: {
        register(tool) {
          tools.set(tool.name, tool)
          return () => tools.delete(tool.name)
        },
      },
    },
    api,
  )
  t.after(async () => {
    for (const dispose of [...disposers].reverse()) dispose()
    platform.dispose()
    await engine.disposeAll()
    endpoint.dispose()
    rmSync(workspace, { recursive: true, force: true })
  })
  return { workspace, execution, api, tools }
}

test('real typescript-language-server: diagnostics, definition, references, symbols, code actions and restart', { skip }, async (t) => {
  const stack = makeStack(t, tsserverCli)
  const { workspace, execution, api, tools } = stack
  const exec = makeExec(workspace)

  // 真实 tsserver 首次拉取诊断可能早于项目加载完成（返回空）；有界轮询到语义诊断出现。
  let diagnostic = await api.diagnostics({ root: workspace, path: 'src/b.ts' })
  const deadline = Date.now() + 12_000
  while ((!diagnostic.ok || diagnostic.diagnostics.length === 0) && Date.now() < deadline) {
    await delay(300)
    diagnostic = await api.diagnostics({ root: workspace, path: 'src/b.ts' })
  }
  assert.equal(diagnostic.ok, true, JSON.stringify(diagnostic))
  assert.ok(diagnostic.diagnostics.length > 0, 'real tsserver should report the type error in src/b.ts')
  assert.ok(
    diagnostic.diagnostics.some((item) => /not assignable to type 'string'/.test(item.message)),
    JSON.stringify(diagnostic.diagnostics.map((item) => item.message)),
  )
  assert.ok(diagnostic.diagnostics.every((item) => item.providerId === PROVIDER_ID))
  assert.ok(diagnostic.diagnostics.every((item) => item.uri === 'src/b.ts'))
  assert.ok(diagnostic.counts.error >= 1)
  assert.equal(diagnostic.counts.total, diagnostic.diagnostics.length)

  // 整个工作区有界扫描：src 下两个 .ts 文件都被扫到，至少 b.ts 有诊断
  const scan = await tools.get('ide_diagnostics').execute({}, exec)
  assert.equal(scan.ok, true, JSON.stringify(scan))
  assert.equal(scan.scope, 'workspace')
  assert.equal(scan.filesScanned, 2)
  assert.ok(scan.filesWithDiagnostics >= 1)
  assert.ok(scan.diagnostics.some((item) => item.uri === 'src/b.ts'))
  assert.equal(scan.truncated, false)

  const definition = await tools
    .get('ide_definition')
    .execute({ path: 'src/b.ts', line: 3, character: 19 }, exec)
  assert.equal(definition.ok, true, JSON.stringify(definition))
  assert.equal(definition.languageId, LANG)
  assert.deepEqual(definition.providers, [PROVIDER_ID])
  assert.ok(definition.locations.length >= 1)
  assert.equal(definition.locations[0].uri, 'src/b.ts')
  assert.equal(definition.locations[0].range.start.line, 0)

  const references = await tools
    .get('ide_references')
    .execute({ path: 'src/b.ts', line: 0, character: 16 }, exec)
  assert.equal(references.ok, true, JSON.stringify(references))
  assert.ok(references.locations.length >= 2)
  assert.ok(references.locations.some((item) => item.uri === 'src/b.ts' && item.range.start.line === 3))

  const symbols = await tools.get('ide_document_symbols').execute({ path: 'src/a.ts' }, exec)
  assert.equal(symbols.ok, true, JSON.stringify(symbols))
  assert.ok(symbols.symbols.some((symbol) => symbol.name === 'add' && symbol.kind === 'function'))
  assert.ok(symbols.symbols.some((symbol) => Array.isArray(symbol.children) && symbol.children.some((child) => child.name === 'unused')))

  const actions = await tools
    .get('ide_code_actions')
    .execute({ path: 'src/b.ts', line: 3, character: 6 }, exec)
  assert.equal(actions.ok, true, JSON.stringify(actions))
  assert.ok(actions.actions.length >= 1)
  for (const action of actions.actions) {
    assert.equal(typeof action.title, 'string')
    assert.equal(typeof action.hasEdit, 'boolean')
    assert.equal(typeof action.hasCommand, 'boolean')
    for (const forbidden of ['edit', 'command', 'data']) {
      assert.equal(forbidden in action, false)
    }
  }

  // 语言服务状态 / 日志 / 可控重启
  const servicesTool = tools.get('ide_language_services')
  const services = await servicesTool.execute({ includeLogs: true, logsLines: 5 }, exec)
  assert.equal(services.ok, true, JSON.stringify(services))
  assert.equal(services.servers.length, 1)
  assert.equal(services.servers[0].providerId, PROVIDER_ID)
  assert.equal(services.servers[0].state, 'ready')
  assert.equal(services.servers[0].healthy, true)
  assert.equal(typeof services.servers[0].pid, 'number')
  assert.equal(services.logs.length, 1)
  assert.equal(services.logs[0].ok, true)
  assert.ok(Array.isArray(services.logs[0].lines))
  assert.ok(services.logs[0].lines.length <= 5)

  const actionTool = tools.get('ide_language_service_action')
  assert.deepEqual(await actionTool.execute({ action: 'restart', providerId: PROVIDER_ID }, exec), {
    ok: true,
    action: 'restart',
    providerId: PROVIDER_ID,
  })
  // restart 自身立即重建会话；随后的语义请求直接复用新会话。
  const afterRestart = await tools
    .get('ide_definition')
    .execute({ path: 'src/b.ts', line: 3, character: 19 }, exec)
  assert.equal(afterRestart.ok, true, JSON.stringify(afterRestart))
  assert.ok(afterRestart.locations.length >= 1)
  assert.ok(execution.starts.length >= 2)

  assert.deepEqual(await actionTool.execute({ action: 'stop', providerId: PROVIDER_ID }, exec), {
    ok: true,
    action: 'stop',
    providerId: PROVIDER_ID,
  })
  const afterStop = await servicesTool.execute({}, exec)
  assert.equal(afterStop.ok, true)
  assert.equal(afterStop.servers[0].state, 'stopped')
})
