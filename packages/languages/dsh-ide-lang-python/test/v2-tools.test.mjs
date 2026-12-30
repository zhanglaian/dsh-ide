/**
 * Python 语言包 Language Platform v2 —— W4 外部工具（ruff）测试。
 *
 * 覆盖：
 * - manifest 的 ruff-format / ruff-lint 声明与工厂 descriptor（含自定义 packId）；
 * - `parseRuffDiagnostics`：ruff JSON（1-based → 0-based、float 向 0 取整、clamp、
 *   end_location 缺失 / 反向、code null、severity 默认 warning / 选项映射、非法 JSON/形状）；
 * - `registerPythonV2` 后 `platform.reconcile('python').ok`、feature 解析包含 ruff；
 * - formatter 端到端（真实 `LanguagePlatform` + fake ExecutionPort/WorkspaceReadPort）：
 *   命令/参数/stdin/cwd/signal/timeoutMs 断言、全文替换 TextEdit、失败归因不换源；
 * - diagnostics 聚合端到端：pyright 用返回 [] 的 fake languageServerHandler，ruff-lint
 *   执行成功并盖章 providerId；缺 execution 端口时失败带 `python#ruff-lint`；
 * - `platform.settingsOf('python#ruff-format')` 默认值 / 覆盖 / 校验 issues / 非法值回退；
 * - 直接 provider 的退出码/空 stdout/非法 JSON/严重级别映射、默认命令参数与选项覆盖。
 *
 * 依赖编译产物：
 * - 宿主侧：`../lib/`（lead 统一构建；本地验证可用 `PYTHON_V2_LIB=../.scratch/lib`）；
 * - `dsh-ide-languages`：`../../../base/dsh-ide-languages/lib/`（可用
 *   `DSH_IDE_LANGUAGES_LIB` 指向临时编译目录）。
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const LIB = process.env.PYTHON_V2_LIB ?? '../lib'

const DSH_LIB = (() => {
  const raw = process.env.DSH_IDE_LANGUAGES_LIB
  if (raw === undefined || raw === '') {
    return new URL('../../../base/dsh-ide-languages/lib/', import.meta.url).href
  }
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  const absolute = path.resolve(raw.endsWith('/') ? raw : `${raw}/`)
  return pathToFileURL(absolute.endsWith('/') ? absolute : `${absolute}/`).href
})()

const { ProviderError, validateManifest, validateSettingsSchema } = await import(
  '@zhangzhian/dsh-ide-shared/language-v2'
)
const { PYTHON_V2_MANIFEST, PYTHON_PACK_ID } = await import(`${LIB}/v2/manifest.js`)
const { PYTHON_V2_PROVIDER_IDS } = await import(`${LIB}/v2/providers.js`)
const {
  DEFAULT_TOOL_SETTINGS_SCHEMA,
  PYTHON_RUFF_COMMAND,
  createPythonRuffFormatterProvider,
  createPythonRuffLinterProvider,
  defaultRuffCheckArgs,
  defaultRuffFormatArgs,
  parseRuffDiagnostics,
  ruffPositionOf,
} = await import(`${LIB}/v2/tools.js`)
const { registerPythonV2 } = await import(`${LIB}/v2/register.js`)
const { LanguagePlatform } = await import(`${DSH_LIB}host/kernel.js`)

// ─────────────────────────── 夹具 ───────────────────────────

const ROOT = '/workspace'
const FORMAT_REQUEST = Object.freeze({
  uri: 'a.py',
  options: { tabSize: 4, insertSpaces: true },
})

function makeCtx(providerId, overrides = {}) {
  return {
    root: ROOT,
    languageId: 'python',
    providerId,
    signal: new AbortController().signal,
    log: () => {},
    ...overrides,
  }
}

function resultOf(overrides = {}) {
  return { exitCode: 0, stdout: '', stderr: '', durationMs: 2, ...overrides }
}

function fakeExecution(handler) {
  const requests = []
  return {
    requests,
    port: {
      async exec(request) {
        requests.push(request)
        return typeof handler === 'function' ? await handler(request, requests.length) : handler
      },
      async start() {
        throw new Error('fakeExecution.start is not used in tests')
      },
    },
  }
}

function fakeWorkspace(files = {}, { byRoot } = {}) {
  const reads = []
  const readRoots = []
  return {
    reads,
    readRoots,
    port: {
      async list() {
        return []
      },
      async readFile(uri, root) {
        reads.push(uri)
        readRoots.push(root)
        return byRoot !== undefined ? byRoot[root]?.[uri] : files[uri]
      },
      async exists(uri, root) {
        return byRoot !== undefined ? Object.hasOwn(byRoot[root] ?? {}, uri) : Object.hasOwn(files, uri)
      },
      async search() {
        return []
      },
    },
  }
}

/** 返回 `[]` 的 fake language-server 网关（pyright 在 diagnostics 聚合中的位置）。 */
function fakeLanguageServerHandler() {
  const calls = []
  return {
    calls,
    handler: {
      async request(provider, feature, version, request) {
        calls.push({ providerId: provider.id, feature, version, request })
        return []
      },
    },
  }
}

function makePlatform({ execution, workspace, languageServerHandler } = {}) {
  const platform = new LanguagePlatform({
    ports: {
      ...(execution === undefined ? {} : { execution }),
      ...(workspace === undefined ? {} : { workspace }),
    },
    ...(languageServerHandler === undefined ? {} : { languageServerHandler }),
  })
  const registration = registerPythonV2(platform)
  return { platform, registration }
}

async function failureOf(promise) {
  let error
  try {
    await promise
  } catch (caught) {
    error = caught
  }
  assert.ok(error instanceof ProviderError, `expected ProviderError, got ${String(error)}`)
  return error.failure
}

function assertFailure(failure, expected) {
  if (expected.providerId !== undefined) assert.equal(failure.providerId, expected.providerId)
  if (expected.domain !== undefined) assert.equal(failure.domain, expected.domain)
  if (expected.code !== undefined) assert.equal(failure.code, expected.code)
  if (expected.message !== undefined) assert.match(failure.message, expected.message)
  if (expected.logTail !== undefined) {
    assert.equal(typeof failure.logTail, 'string')
    assert.match(failure.logTail, expected.logTail)
  }
}

async function requestFormatting(platform) {
  return await platform.requestFeature({
    root: ROOT,
    feature: 'formatting',
    languageId: 'python',
    request: FORMAT_REQUEST,
  })
}

async function requestDiagnostics(platform, request = { uri: 'a.py' }) {
  return await platform.requestFeature({
    root: ROOT,
    feature: 'diagnostics',
    languageId: 'python',
    request,
  })
}

// ─────────────────────────── manifest / descriptor ───────────────────────────

test('manifest declares ruff-format and ruff-lint with honest features and permissions', () => {
  const byId = new Map(PYTHON_V2_MANIFEST.providers.map((provider) => [provider.id, provider]))
  const format = byId.get('ruff-format')
  assert.deepEqual(format, {
    id: 'ruff-format',
    role: 'formatter',
    name: 'Ruff formatter',
    scope: 'language',
    languages: ['python'],
    features: [{ id: 'formatting', version: 1 }],
    availability: 'auto',
  })
  const lint = byId.get('ruff-lint')
  assert.deepEqual(lint, {
    id: 'ruff-lint',
    role: 'linter',
    name: 'Ruff linter',
    scope: 'language',
    languages: ['python'],
    features: [{ id: 'diagnostics', version: 1 }],
    availability: 'auto',
  })
  assert.equal(PYTHON_PACK_ID, 'python')
  assert.deepEqual(PYTHON_V2_MANIFEST.permissions, ['project.read', 'process.exec', 'external.read'])
  const validation = validateManifest(PYTHON_V2_MANIFEST)
  assert.equal(validation.ok, true, validation.ok ? '' : JSON.stringify(validation.issues))
  assert.deepEqual(validateSettingsSchema(DEFAULT_TOOL_SETTINGS_SCHEMA), [])
})

test('ruff provider factories derive descriptors from the manifest and support a custom packId', () => {
  assert.equal(PYTHON_RUFF_COMMAND, 'ruff')
  const formatter = createPythonRuffFormatterProvider()
  assert.equal(formatter.id, 'python#ruff-format')
  assert.equal(formatter.role, 'formatter')
  assert.equal(formatter.name, 'Ruff formatter')
  assert.equal(formatter.scope, 'language')
  assert.deepEqual(formatter.languages, ['python'])
  assert.deepEqual(formatter.features, [{ id: 'formatting', version: 1 }])
  assert.equal(formatter.availability, 'auto')
  assert.equal(typeof formatter.format, 'function')
  assert.equal(formatter.rangeFormat, undefined)

  const linter = createPythonRuffLinterProvider()
  assert.equal(linter.id, 'python#ruff-lint')
  assert.equal(linter.role, 'linter')
  assert.equal(linter.name, 'Ruff linter')
  assert.equal(linter.scope, 'language')
  assert.deepEqual(linter.languages, ['python'])
  assert.deepEqual(linter.features, [{ id: 'diagnostics', version: 1 }])
  assert.equal(linter.availability, 'auto')
  assert.equal(typeof linter.lint, 'function')
  assert.equal(linter.codeActions, undefined)
  assert.equal(PYTHON_V2_PROVIDER_IDS.ruffFormatter, 'python#ruff-format')
  assert.equal(PYTHON_V2_PROVIDER_IDS.ruffLinter, 'python#ruff-lint')

  const customFormat = createPythonRuffFormatterProvider({ packId: 'other-pack' })
  assert.equal(customFormat.id, 'other-pack#ruff-format')
  assert.equal(customFormat.name, 'Ruff formatter')
  const customLint = createPythonRuffLinterProvider({ packId: 'other-pack' })
  assert.equal(customLint.id, 'other-pack#ruff-lint')
})

// ─────────────────────────── ruff JSON 解析 ───────────────────────────

test('parseRuffDiagnostics maps positions, codes and severity (ruff JSON has no severity)', () => {
  assert.deepEqual(ruffPositionOf({ row: 2.9, column: 4.2 }), { line: 1, character: 3 })
  assert.deepEqual(ruffPositionOf({ row: 0.5, column: 0.5 }), { line: 0, character: 0 })
  assert.deepEqual(ruffPositionOf({ row: -3, column: -4 }), { line: 0, character: 0 })

  const raw = [
    {
      filename: 'pkg/a.py',
      location: { row: 2.9, column: 4.2 },
      end_location: { row: 2.9, column: 9.8 },
      code: 'F401',
      message: '`os` imported but unused',
      url: 'https://docs.astral.sh/ruff/rules/unused-import/',
      fix: { applicability: 'safe', edits: [] },
    },
    { location: { row: 0, column: 0 }, code: null, message: 'zero position' },
    {
      location: { row: 3, column: 5 },
      end_location: { row: 2, column: 1 },
      code: 'E999',
      message: 'backwards end',
    },
  ]
  const diagnostics = parseRuffDiagnostics(JSON.stringify(raw), 'pkg/a.py')
  assert.equal(diagnostics.length, 3)
  assert.deepEqual(diagnostics[0], {
    uri: 'pkg/a.py',
    range: { start: { line: 1, character: 3 }, end: { line: 1, character: 8 } },
    severity: 'warning',
    code: 'F401',
    source: 'ruff',
    message: '`os` imported but unused',
  })
  assert.equal('url' in diagnostics[0], false)
  assert.deepEqual(diagnostics[1].range, {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 0 },
  })
  assert.equal('code' in diagnostics[1], false)
  assert.equal(diagnostics[1].severity, 'warning')
  // 反向 end → 收拢成零宽区间（合法 Range，不生成非法响应）。
  assert.deepEqual(diagnostics[2].range, {
    start: { line: 2, character: 4 },
    end: { line: 2, character: 4 },
  })

  assert.deepEqual(parseRuffDiagnostics('', 'a.py'), [])
  assert.deepEqual(parseRuffDiagnostics('[]', 'a.py'), [])
  assert.deepEqual(parseRuffDiagnostics('  \n', 'a.py'), [])

  const mapped = parseRuffDiagnostics(JSON.stringify(raw), 'a.py', {
    severity: (diagnostic) =>
      typeof diagnostic.code === 'string' && diagnostic.code.startsWith('E')
        ? 'error'
        : 'information',
  })
  assert.equal(mapped[0].severity, 'information')
  assert.equal(mapped[2].severity, 'error')

  assert.throws(() => parseRuffDiagnostics('{not json', 'a.py'), /ruff output is not valid JSON/u)
  assert.throws(() => parseRuffDiagnostics('{"x":1}', 'a.py'), /must be a JSON array/u)
  assert.throws(() => parseRuffDiagnostics('[{"message":"x"}]', 'a.py'), /location must be an object/u)
  assert.throws(
    () => parseRuffDiagnostics('[{"location":{"row":1,"column":"left"},"message":"m"}]', 'a.py'),
    /column must be a finite number/u,
  )
  assert.throws(
    () => parseRuffDiagnostics('[{"location":{"row":1,"column":1}}]', 'a.py'),
    /message must be a string/u,
  )
  assert.throws(
    () =>
      parseRuffDiagnostics(JSON.stringify(raw), 'a.py', {
        severity: () => 'catastrophic',
      }),
    /unsupported severity/u,
  )
})

// ─────────────────────────── 端到端：注册 / 解析 / 格式化 ───────────────────────────

test('registerPythonV2 reconciles and resolves ruff providers for formatting and diagnostics', () => {
  const execution = fakeExecution(resultOf({ stdout: 'x = 1\n' }))
  const workspace = fakeWorkspace({ 'a.py': 'x=1\n' })
  const { platform, registration } = makePlatform({ execution: execution.port, workspace: workspace.port })
  try {
    const reconciliation = platform.reconcile('python')
    assert.equal(reconciliation.ok, true, JSON.stringify(reconciliation.issues))
    assert.deepEqual(platform.resolveFeatureProviders('formatting', 1, 'python'), ['python#ruff-format'])
    assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'python'), [
      'python#pyright',
      'python#ruff-lint',
    ])
    assert.deepEqual(platform.resolveFeatureProviders('rangeFormatting', 1, 'python'), [])
    assert.deepEqual(platform.resolveFeatureProviders('codeActions', 1, 'python'), [
      'python#pyright',
      'python#refactor',
    ])
    assert.equal(platform.provider('python#ruff-format')?.descriptor.role, 'formatter')
    assert.equal(platform.provider('python#ruff-lint')?.descriptor.role, 'linter')
  } finally {
    registration.dispose()
  }
})

test('formatting requestFeature runs ruff format via ExecutionPort and returns a full-document TextEdit', async () => {
  const files = { 'a.py': 'x=1\n' }
  const workspace = fakeWorkspace(files)
  const execution = fakeExecution(resultOf({ stdout: 'x = 1\n' }))
  const { platform, registration } = makePlatform({ execution: execution.port, workspace: workspace.port })
  try {
    const result = await requestFormatting(platform)
    assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.failure))
    assert.equal(result.feature, 'formatting')
    assert.equal(result.strategy, 'primary')
    assert.deepEqual(result.providers, ['python#ruff-format'])
    assert.deepEqual(result.value, [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
        newText: 'x = 1\n',
      },
    ])

    assert.deepEqual(workspace.reads, ['a.py'])
    assert.deepEqual(workspace.readRoots, [ROOT], 'workspace.readFile receives ctx.root')
    assert.equal(execution.requests.length, 1)
    const request = execution.requests[0]
    assert.equal(request.providerId, 'python#ruff-format')
    assert.equal(request.command, 'ruff')
    assert.deepEqual(request.args, ['format', '--stdin-filename', 'a.py', '-'])
    assert.equal(request.cwd, ROOT)
    assert.equal(request.stdin, 'x=1\n')
    assert.equal(request.timeoutMs, 15_000)
    assert.ok(request.signal instanceof AbortSignal)

    // 原文已与 stdout 相同 → []（不产生空 TextEdit）。把文档换成格式化结果再请求一次。
    files['a.py'] = 'x = 1\n'
    const unchanged = await requestFormatting(platform)
    assert.equal(unchanged.ok, true)
    assert.deepEqual(unchanged.value, [])
    assert.equal(execution.requests.length, 2)
    assert.deepEqual(workspace.reads, ['a.py', 'a.py'])
  } finally {
    registration.dispose()
  }
})

test('formatting reads stdin and runs with the request root (multi-root)', async () => {
  const rootA = '/ws/a'
  const rootB = '/ws/b'
  const workspace = fakeWorkspace({}, {
    byRoot: {
      [rootA]: { 'a.py': 'A=1\n' },
      [rootB]: { 'a.py': 'B=2\n' },
    },
  })
  const execution = fakeExecution((request) =>
    resultOf({ stdout: String(request.stdin ?? '').replace('=', ' = ') }),
  )
  const { platform, registration } = makePlatform({ execution: execution.port, workspace: workspace.port })
  try {
    const resultA = await platform.requestFeature({
      root: rootA,
      feature: 'formatting',
      languageId: 'python',
      request: FORMAT_REQUEST,
    })
    const resultB = await platform.requestFeature({
      root: rootB,
      feature: 'formatting',
      languageId: 'python',
      request: FORMAT_REQUEST,
    })
    assert.equal(resultA.ok, true)
    assert.equal(resultB.ok, true)
    assert.deepEqual(resultA.value, [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
        newText: 'A = 1\n',
      },
    ])
    assert.deepEqual(resultB.value, [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
        newText: 'B = 2\n',
      },
    ])
    assert.deepEqual(workspace.reads, ['a.py', 'a.py'])
    assert.deepEqual(workspace.readRoots, [rootA, rootB])
    assert.deepEqual(execution.requests.map((request) => request.cwd), [rootA, rootB])
    assert.deepEqual(execution.requests.map((request) => request.stdin), ['A=1\n', 'B=2\n'])
  } finally {
    registration.dispose()
  }
})

test('formatting failure is attributed to python#ruff-format and never falls back silently', async () => {
  const workspace = fakeWorkspace({ 'a.py': 'x=1\n' })
  const execution = fakeExecution(
    resultOf({ exitCode: 1, stdout: '', stderr: 'error: Failed to parse a.py: Expected an expression\n' }),
  )
  const { platform, registration } = makePlatform({ execution: execution.port, workspace: workspace.port })
  try {
    const result = await requestFormatting(platform)
    assert.equal(result.ok, false)
    assert.equal(result.feature, 'formatting')
    assertFailure(result.failure, {
      providerId: 'python#ruff-format',
      domain: 'execution',
      code: 'execution-failed',
      message: /exited with code 1.*Failed to parse a\.py/u,
      logTail: /Failed to parse a\.py/u,
    })
    assert.match(result.failure.message, /ruff format --stdin-filename a\.py -/u)
    assert.equal(execution.requests.length, 1)
  } finally {
    registration.dispose()
  }
})

// ─────────────────────────── 端到端：诊断聚合 ───────────────────────────

test('diagnostics aggregate executes ruff check, parses JSON and stamps python#ruff-lint', async () => {
  const source = 'import os\nprint(os.name)\n'
  const workspace = fakeWorkspace({ 'a.py': source })
  const ruffJson = [
    {
      filename: 'a.py',
      location: { row: 2, column: 1 },
      end_location: { row: 2, column: 6 },
      code: 'F401',
      message: '`os` imported but unused',
      url: 'https://docs.astral.sh/ruff/rules/unused-import/',
      fix: null,
    },
  ]
  const execution = fakeExecution(
    resultOf({ exitCode: 1, stdout: JSON.stringify(ruffJson), stderr: '' }),
  )
  const lsp = fakeLanguageServerHandler()
  const { platform, registration } = makePlatform({
    execution: execution.port,
    workspace: workspace.port,
    languageServerHandler: lsp.handler,
  })
  try {
    const result = await requestDiagnostics(platform)
    assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.failure))
    assert.equal(result.feature, 'diagnostics')
    assert.equal(result.strategy, 'aggregate')
    assert.deepEqual(result.providers, ['python#pyright', 'python#ruff-lint'])
    assert.deepEqual(result.byProvider, [
      { providerId: 'python#pyright', value: [] },
      {
        providerId: 'python#ruff-lint',
        value: [
          {
            providerId: 'python#ruff-lint',
            uri: 'a.py',
            range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } },
            severity: 'warning',
            code: 'F401',
            source: 'ruff',
            message: '`os` imported but unused',
          },
        ],
      },
    ])
    assert.deepEqual(result.value, [
      {
        providerId: 'python#ruff-lint',
        uri: 'a.py',
        range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } },
        severity: 'warning',
        code: 'F401',
        source: 'ruff',
        message: '`os` imported but unused',
      },
    ])

    assert.equal(lsp.calls.length, 1)
    assert.equal(lsp.calls[0].providerId, 'python#pyright')
    assert.equal(lsp.calls[0].feature, 'diagnostics')
    assert.deepEqual(lsp.calls[0].request, { uri: 'a.py' })

    assert.deepEqual(workspace.reads, ['a.py'])
    assert.equal(execution.requests.length, 1)
    const request = execution.requests[0]
    assert.equal(request.providerId, 'python#ruff-lint')
    assert.equal(request.command, 'ruff')
    assert.deepEqual(request.args, [
      'check',
      '--output-format=json',
      '--stdin-filename',
      'a.py',
      '-',
    ])
    assert.equal(request.cwd, ROOT)
    assert.equal(request.stdin, source)
    assert.equal(request.timeoutMs, 15_000)
    assert.ok(request.signal instanceof AbortSignal)

    // 通关无诊断：退出 0 + stdout [] → 聚合仍成功且没有 ruff 诊断。
    const cleanExecution = fakeExecution(resultOf({ exitCode: 0, stdout: '[]' }))
    const clean = makePlatform({
      execution: cleanExecution.port,
      workspace: fakeWorkspace({ 'a.py': source }).port,
      languageServerHandler: fakeLanguageServerHandler().handler,
    })
    try {
      const cleanResult = await requestDiagnostics(clean.platform)
      assert.equal(cleanResult.ok, true)
      assert.deepEqual(cleanResult.providers, ['python#pyright', 'python#ruff-lint'])
      assert.deepEqual(cleanResult.value, [])
    } finally {
      clean.registration.dispose()
    }
  } finally {
    registration.dispose()
  }
})

test('missing execution port reports permission-denied attributed to the ruff provider', async () => {
  const workspace = fakeWorkspace({ 'a.py': 'x=1\n' })
  const lsp = fakeLanguageServerHandler()
  const { platform, registration } = makePlatform({
    workspace: workspace.port,
    languageServerHandler: lsp.handler,
  })
  try {
    const formatted = await requestFormatting(platform)
    assert.equal(formatted.ok, false)
    assertFailure(formatted.failure, {
      providerId: 'python#ruff-format',
      domain: 'permission',
      code: 'permission-denied',
      message: /process\.exec/u,
    })
    assert.deepEqual(workspace.reads, [], 'formatter checks execution permission before reading')

    const diagnostics = await requestDiagnostics(platform)
    assert.equal(diagnostics.ok, false)
    assertFailure(diagnostics.failure, {
      providerId: 'python#ruff-lint',
      domain: 'permission',
      code: 'permission-denied',
      message: /process\.exec/u,
    })
    // pyright 的 fake handler 已先成功执行（聚合失败归因于 ruff-lint，不误伤 pyright）。
    assert.equal(lsp.calls.length, 1)
    assert.equal(lsp.calls[0].providerId, 'python#pyright')
  } finally {
    registration.dispose()
  }
})

test('missing workspace port reports permission-denied for ruff formatter', async () => {
  const execution = fakeExecution(resultOf({ stdout: 'x = 1\n' }))
  const { platform, registration } = makePlatform({ execution: execution.port })
  try {
    const formatted = await requestFormatting(platform)
    assert.equal(formatted.ok, false)
    assertFailure(formatted.failure, {
      providerId: 'python#ruff-format',
      domain: 'permission',
      code: 'permission-denied',
      message: /project\.read/u,
    })
    assert.equal(execution.requests.length, 0)
  } finally {
    registration.dispose()
  }
})

// ─────────────────────────── 设置 Schema / 覆盖 ───────────────────────────

test('platform.settingsOf exposes ruff defaults, merges overrides and reports validation issues', async () => {
  const workspace = fakeWorkspace({ 'a.py': 'x=1\n' })
  const execution = fakeExecution(resultOf({ stdout: 'x = 1\n' }))
  const { platform, registration } = makePlatform({ execution: execution.port, workspace: workspace.port })
  try {
    const defaults = platform.settingsOf('python#ruff-format')
    assert.deepEqual(defaults.value, { enabled: true, timeoutMs: 15_000 })
    assert.deepEqual(defaults.issues, [])
    const lintDefaults = platform.settingsOf('python#ruff-lint')
    assert.deepEqual(lintDefaults.value, { enabled: true, timeoutMs: 15_000 })
    assert.deepEqual(lintDefaults.issues, [])

    // 全局设置覆盖 command / args / timeoutMs，并在请求时生效。
    platform.setSettings('python#ruff-format', 'global', {
      command: '/opt/ruff',
      args: ['format', '--stdin-filename', '{file}', '-', '--line-length', '100'],
      timeoutMs: 2000,
    })
    const overridden = platform.settingsOf('python#ruff-format')
    assert.deepEqual(overridden.issues, [])
    assert.deepEqual(overridden.value, {
      enabled: true,
      command: '/opt/ruff',
      args: ['format', '--stdin-filename', '{file}', '-', '--line-length', '100'],
      timeoutMs: 2000,
    })
    const first = await requestFormatting(platform)
    assert.equal(first.ok, true, first.ok ? '' : JSON.stringify(first.failure))
    assert.equal(first.ok && first.value.length, 1)
    assert.equal(execution.requests.length, 1)
    assert.equal(execution.requests[0].command, '/opt/ruff')
    assert.deepEqual(execution.requests[0].args, [
      'format',
      '--stdin-filename',
      'a.py',
      '-',
      '--line-length',
      '100',
    ])
    assert.equal(execution.requests[0].timeoutMs, 2000)

    // 项目层 enabled:false 覆盖全局 → 禁用 provider 被内核移出候选，返回 unsupported，
    // 不读文档、不执行（与 real-v2-ruff 的真实测试同一语义）。
    platform.setSettings('python#ruff-format', 'project', { enabled: false })
    const disabled = platform.settingsOf('python#ruff-format')
    assert.deepEqual(disabled.value, {
      enabled: false,
      command: '/opt/ruff',
      args: ['format', '--stdin-filename', '{file}', '-', '--line-length', '100'],
      timeoutMs: 2000,
    })
    assert.deepEqual(disabled.issues, [])
    const readsBefore = workspace.reads.length
    const skipped = await requestFormatting(platform)
    assert.equal(skipped.ok, false, JSON.stringify(skipped.ok ? {} : skipped.failure))
    assert.equal(skipped.failure.code, 'unsupported')
    assert.equal(execution.requests.length, 1)
    assert.equal(workspace.reads.length, readsBefore)

    // 非法设置值：schema 报告 issues；运行时忽略非法 command/args/timeout 并回退默认。
    platform.setSettings('python#ruff-format', 'project', {})
    platform.setSettings('python#ruff-format', 'global', {
      timeoutMs: 'fast',
      args: ['format', 1],
      enabled: 'yes',
    })
    const invalid = platform.settingsOf('python#ruff-format')
    assert.deepEqual(
      invalid.issues.map((issue) => issue.path).sort(),
      ['$.args[1]', '$.enabled', '$.timeoutMs'],
    )
    assert.ok(invalid.issues.every((issue) => typeof issue.message === 'string' && issue.message !== ''))
    const fallback = await requestFormatting(platform)
    assert.equal(fallback.ok, true, fallback.ok ? '' : JSON.stringify(fallback.failure))
    assert.equal(fallback.ok && fallback.value.length, 1)
    assert.equal(execution.requests.length, 2)
    assert.equal(execution.requests[1].command, 'ruff')
    assert.deepEqual(execution.requests[1].args, ['format', '--stdin-filename', 'a.py', '-'])
    assert.equal(execution.requests[1].timeoutMs, 15_000)
  } finally {
    registration.dispose()
  }
})

// ─────────────────────────── 直接 provider 行为 ───────────────────────────

test('ruff linter accepts exit 1 diagnostics, rejects empty stdout on exit 1, bad JSON and exit 2', async () => {
  const source = 'import os\n'
  const ctx = makeCtx('python#ruff-lint')

  const emptyOnFailure = fakeExecution(resultOf({ exitCode: 1, stdout: '', stderr: 'boom\n' }))
  const emptyFailure = await failureOf(
    createPythonRuffLinterProvider({
      ports: { execution: emptyOnFailure.port, workspace: fakeWorkspace({ 'a.py': source }).port },
    }).lint({ uri: 'a.py' }, ctx),
  )
  assertFailure(emptyFailure, {
    providerId: 'python#ruff-lint',
    domain: 'execution',
    code: 'invalid-response',
    message: /exited with code 1 but produced no JSON diagnostics on stdout/u,
  })
  assert.equal(emptyOnFailure.requests.length, 1)

  const invalidJson = fakeExecution(resultOf({ exitCode: 1, stdout: 'not-json', stderr: '' }))
  const jsonFailure = await failureOf(
    createPythonRuffLinterProvider({
      ports: { execution: invalidJson.port, workspace: fakeWorkspace({ 'a.py': source }).port },
    }).lint({ uri: 'a.py' }, ctx),
  )
  assertFailure(jsonFailure, {
    providerId: 'python#ruff-lint',
    domain: 'execution',
    code: 'invalid-response',
    message: /invalid diagnostics response: ruff output is not valid JSON/u,
    logTail: /not-json/u,
  })

  const exitTwo = fakeExecution(
    resultOf({
      exitCode: 2,
      stdout: JSON.stringify([{ location: { row: 1, column: 1 }, message: 'x' }]),
      stderr: 'fatal: invalid configuration\n',
    }),
  )
  const exitFailure = await failureOf(
    createPythonRuffLinterProvider({
      ports: { execution: exitTwo.port, workspace: fakeWorkspace({ 'a.py': source }).port },
    }).lint({ uri: 'a.py' }, ctx),
  )
  assertFailure(exitFailure, {
    providerId: 'python#ruff-lint',
    domain: 'execution',
    code: 'execution-failed',
    message: /exited with code 2.*fatal: invalid configuration/u,
    logTail: /fatal: invalid configuration/u,
  })

  const clean = fakeExecution(resultOf({ exitCode: 0, stdout: '' }))
  assert.deepEqual(
    await createPythonRuffLinterProvider({
      ports: { execution: clean.port, workspace: fakeWorkspace({ 'a.py': source }).port },
    }).lint({ uri: 'a.py' }, ctx),
    [],
  )

  const mapped = fakeExecution(
    resultOf({
      exitCode: 1,
      stdout: JSON.stringify([
        {
          location: { row: 1, column: 1 },
          end_location: { row: 1, column: 8 },
          code: 'F401',
          message: 'unused',
        },
        {
          location: { row: 1, column: 1 },
          end_location: { row: 1, column: 4 },
          code: 'E999',
          message: 'syntax',
        },
      ]),
    }),
  )
  const mappedDiagnostics = await createPythonRuffLinterProvider({
    ports: { execution: mapped.port, workspace: fakeWorkspace({ 'a.py': source }).port },
    severity: (diagnostic) =>
      typeof diagnostic.code === 'string' && diagnostic.code.startsWith('E') ? 'error' : 'warning',
  }).lint({ uri: 'a.py' }, ctx)
  assert.equal(mappedDiagnostics.length, 2)
  assert.equal(mappedDiagnostics[0].severity, 'warning')
  assert.equal(mappedDiagnostics[1].severity, 'error')
  assert.equal(mappedDiagnostics[0].providerId, 'python#ruff-lint')
  assert.equal(mappedDiagnostics[0].source, 'ruff')
})

test('ruff formatter factory uses default command/args, supports options and lazy ports getter', async () => {
  const requests = []
  const execution = {
    async exec(request) {
      requests.push(request)
      return resultOf({ stdout: 'x = 1\n' })
    },
    async start() {
      throw new Error('unused')
    },
  }
  const workspace = fakeWorkspace({ 'a.py': 'x=1\n' })

  const provider = createPythonRuffFormatterProvider({
    ports: { execution, workspace: workspace.port },
    command: 'custom-ruff',
    args: ['format', '--stdin-filename', '{file}', '-', '--line-length', '88'],
    settings: () => ({}),
  })
  const edits = await provider.format(FORMAT_REQUEST, makeCtx('python#ruff-format'))
  assert.equal(edits.length, 1)
  assert.equal(edits[0].newText, 'x = 1\n')
  assert.equal(requests[0].command, 'custom-ruff')
  assert.deepEqual(requests[0].args, [
    'format',
    '--stdin-filename',
    'a.py',
    '-',
    '--line-length',
    '88',
  ])
  assert.equal(requests[0].providerId, 'python#ruff-format')
  assert.equal(requests[0].stdin, 'x=1\n')
  assert.equal(requests[0].cwd, ROOT)

  // 默认命令/参数 + `ports` getter 在每次调用时求值。
  const defaultRequests = []
  const lazyExecution = {
    async exec(request) {
      defaultRequests.push(request)
      return resultOf({ stdout: 'x = 1\n' })
    },
    async start() {
      throw new Error('unused')
    },
  }
  const lazyProvider = createPythonRuffFormatterProvider({
    ports: () => ({ execution: lazyExecution, workspace: workspace.port }),
  })
  await lazyProvider.format(FORMAT_REQUEST, makeCtx('python#ruff-format'))
  assert.equal(defaultRequests[0].command, 'ruff')
  assert.deepEqual(defaultRequests[0].args, ['format', '--stdin-filename', 'a.py', '-'])
  assert.equal(defaultRequests[0].timeoutMs, 15_000)
  assert.deepEqual(defaultRuffFormatArgs(FORMAT_REQUEST), [
    'format',
    '--stdin-filename',
    'a.py',
    '-',
  ])
  assert.deepEqual(defaultRuffCheckArgs({ uri: 'a.py' }), [
    'check',
    '--output-format=json',
    '--stdin-filename',
    'a.py',
    '-',
  ])

  // 未注入端口 → 明确 permission-denied（不静默空结果）。
  const noPorts = createPythonRuffFormatterProvider()
  const failure = await failureOf(noPorts.format(FORMAT_REQUEST, makeCtx('python#ruff-format')))
  assertFailure(failure, {
    providerId: 'python#ruff-format',
    domain: 'permission',
    code: 'permission-denied',
    message: /process\.exec/u,
  })

  // 设置 enabled:false → [] 且完全不经端口（没有权限错误）。
  const disabled = createPythonRuffFormatterProvider({
    settings: { enabled: false },
  })
  assert.deepEqual(await disabled.format(FORMAT_REQUEST, makeCtx('python#ruff-format')), [])
})
