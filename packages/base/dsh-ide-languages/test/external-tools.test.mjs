/**
 * Language Platform v2 —— 通用外部工具 provider 辅助测试（W4）。
 *
 * 覆盖 `src/host/external-tools.ts` 的纯宿主逻辑（全部经注入端口，不 spawn、不读盘）：
 * - `DEFAULT_TOOL_SETTINGS_SCHEMA` 通过 shared `validateSettingsSchema`，默认值/合并/校验；
 * - formatter：读文档 → 执行（命令/参数/`{file}`/cwd/stdin/signal/timeoutMs）→ 默认全文
 *   替换 / 相同返回 `[]` / `fullDocumentRange` 末行与尾换行；非零退出失败带 stderr 尾；
 * - 权限与文档错误：execution 端口缺失、workspace 端口缺失、文档不存在、读文档异常；
 * - 取消（调用前已中止、执行中 signal abort、结果 cancelled）与超时（timedOut）；
 * - 设置覆盖 command/args/timeoutMs、非法 timeout 忽略回退、`enabled:false` 不读不执行；
 * - 动态 command/args resolver（含 stdin）与配置缺失的 invalid-request；
 * - linter：解析 JSON 诊断（`request.text` 优先、执行取文本、providerId 补给、float 取整
 *   约定）、`acceptExitCodes`（默认 `[0]`，ruff 风格 `[0,1]` 放行退出 1）、非法 JSON /
 *   非法形状 → invalid-response、非接受退出码 → execution-failed；
 * - `onError` 观察钩子（错误上下文，钩子抛错不掩盖工具错误）。
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const {
  ProviderError,
  localizeSettingsSchema,
  resolveProviderSettings,
  validateSettingsSchema,
  validateSettingsValue,
} = await import('@zhangzhian/dsh-ide-shared/language-v2')

const LIB = (() => {
  const raw = process.env.DSH_IDE_LANGUAGES_LIB
  if (raw === undefined || raw === '') return new URL('../lib/', import.meta.url).href
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  return `${pathToFileURL(raw.endsWith('/') ? raw : `${raw}/`).href}`
})()

const {
  DEFAULT_TOOL_SETTINGS_SCHEMA,
  DEFAULT_TOOL_TIMEOUT_MS,
  createCommandFormatter,
  createCommandLinter,
  formatViaExecution,
  lintViaExecution,
  fullDocumentRange,
  wholeDocumentEdits,
} = await import(`${LIB}host/external-tools.js`)

// ─────────────────────────── 夹具 ───────────────────────────

const FORMATTER_DESCRIPTOR = Object.freeze({
  id: 'pack#fmt',
  role: 'formatter',
  name: 'Test formatter',
  scope: 'language',
  languages: ['fake'],
  features: [{ id: 'formatting', version: 1 }],
  availability: 'auto',
})

const LINTER_DESCRIPTOR = Object.freeze({
  id: 'pack#lint',
  role: 'linter',
  name: 'Test linter',
  scope: 'language',
  languages: ['fake'],
  features: [{ id: 'diagnostics', version: 1 }],
  availability: 'auto',
})

const FORMAT_REQUEST = Object.freeze({
  uri: 'a.fake',
  options: { tabSize: 2, insertSpaces: true },
})

const LINT_REQUEST = Object.freeze({ uri: 'a.fake' })

function makeCtx(providerId, overrides = {}) {
  return {
    root: '/workspace',
    languageId: 'fake',
    providerId,
    signal: new AbortController().signal,
    log: () => {},
    ...overrides,
  }
}

function resultOf(overrides = {}) {
  return {
    exitCode: 0,
    stdout: '',
    stderr: '',
    durationMs: 3,
    ...overrides,
  }
}

/** 假执行端口：记录请求；handler 可为结果对象或 `(request) => Promise<结果>`。 */
function fakeExecution(handler) {
  const requests = []
  return {
    requests,
    port: {
      async exec(request) {
        requests.push(request)
        return typeof handler === 'function' ? await handler(request) : handler
      },
      async start() {
        throw new Error('fakeExecution.start is not implemented in tests')
      },
    },
  }
}

/** 假工作区读端口：记录读取与传入的 root；readFile 按 root / 默认 files 映射查找。 */
function fakeWorkspace(files = {}, { readError, byRoot } = {}) {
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
        if (readError !== undefined) throw readError
        return byRoot !== undefined ? byRoot[root]?.[uri] : files[uri]
      },
      async exists(uri) {
        return Object.hasOwn(files, uri)
      },
      async search() {
        return []
      },
    },
  }
}

/** 测试用 linter JSON 解析器：1-based → 0-based，float 取整向 0。 */
function parseJsonDiagnostics(result, context) {
  if (result.stdout.trim() === '') return []
  const raw = JSON.parse(result.stdout)
  if (!Array.isArray(raw)) throw new Error('diagnostics JSON must be an array')
  return raw.map((entry) => {
    const row = Number(entry.row)
    const column = Number(entry.column)
    const endRow = Number(entry.endRow ?? entry.row)
    const endColumn = Number(entry.endColumn ?? entry.column)
    return {
      uri: context.request.uri,
      range: {
        start: {
          line: Math.max(0, Math.trunc(row - 1)),
          character: Math.max(0, Math.trunc(column - 1)),
        },
        end: {
          line: Math.max(0, Math.trunc(endRow - 1)),
          character: Math.max(0, Math.trunc(endColumn - 1)),
        },
      },
      severity: entry.severity ?? 'warning',
      ...(entry.code === undefined ? {} : { code: entry.code }),
      source: 'json-lint',
      message: String(entry.message),
    }
  })
}

async function rejectsProvider(promise, expected) {
  let caught
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof ProviderError, `expected ProviderError, got ${String(caught)}`)
  const failure = caught.failure
  if (expected.providerId !== undefined) assert.equal(failure.providerId, expected.providerId)
  if (expected.domain !== undefined) assert.equal(failure.domain, expected.domain)
  if (expected.code !== undefined) assert.equal(failure.code, expected.code)
  if (expected.message !== undefined) assert.match(failure.message, expected.message)
  if (expected.logTail !== undefined) {
    assert.equal(typeof failure.logTail, 'string')
    assert.match(failure.logTail, expected.logTail)
  }
  if (expected.logTail === undefined && 'logTail' in expected) {
    assert.equal(failure.logTail, undefined)
  }
  return caught
}

// ─────────────────────────── 设置 Schema ───────────────────────────

test('DEFAULT_TOOL_SETTINGS_SCHEMA passes shared validation and exposes safe defaults', () => {
  assert.deepEqual(validateSettingsSchema(DEFAULT_TOOL_SETTINGS_SCHEMA), [])
  assert.equal(DEFAULT_TOOL_TIMEOUT_MS, 15_000)

  const resolved = resolveProviderSettings(DEFAULT_TOOL_SETTINGS_SCHEMA, {})
  assert.deepEqual(resolved.value, { enabled: true, timeoutMs: 15_000 })
  assert.deepEqual(resolved.issues, [])

  const merged = resolveProviderSettings(DEFAULT_TOOL_SETTINGS_SCHEMA, {
    global: { command: 'ruff', args: ['check', '{file}'], timeoutMs: 3000 },
    project: { enabled: false, args: ['check', '--fix', '{file}'] },
  })
  assert.deepEqual(merged.value, {
    enabled: false,
    command: 'ruff',
    args: ['check', '--fix', '{file}'],
    timeoutMs: 3000,
  })
  assert.deepEqual(merged.issues, [])

  const invalid = resolveProviderSettings(DEFAULT_TOOL_SETTINGS_SCHEMA, {
    global: {
      enabled: 'yes',
      command: 7,
      args: ['ok', 1],
      timeoutMs: 'fast',
      unknownKey: true,
    },
  })
  const paths = invalid.issues.map((issue) => issue.path).sort()
  assert.deepEqual(paths, [
    '$.args[1]',
    '$.command',
    '$.enabled',
    '$.timeoutMs',
    '$.unknownKey',
  ])
  assert.ok(invalid.issues.some((issue) => issue.path === '$.unknownKey' && /unknown property/u.test(issue.message)))
  // 类型错误仍能通过 validateSettingsValue 单独确认。
  assert.equal(
    validateSettingsValue(DEFAULT_TOOL_SETTINGS_SCHEMA, { enabled: true, timeoutMs: 1 }).length,
    0,
  )
})

test('DEFAULT_TOOL_SETTINGS_SCHEMA 的 zh 文案完整，并能被 localizeSettingsSchema 选中', () => {
  const zh = localizeSettingsSchema(DEFAULT_TOOL_SETTINGS_SCHEMA, 'zh-CN')
  assert.notEqual(zh, DEFAULT_TOOL_SETTINGS_SCHEMA, '中文展示不影响原 Schema')
  assert.equal(DEFAULT_TOOL_SETTINGS_SCHEMA.title, 'External tool')
  assert.equal(zh.title, '外部工具')
  assert.equal(zh.description, '配置外部格式化器或检查器命令。')
  const keys = ['enabled', 'command', 'args', 'timeoutMs']
  assert.deepEqual(
    Object.fromEntries(keys.map((key) => [key, zh.properties?.[key]?.title])),
    {
      enabled: '启用此工具',
      command: '命令',
      args: '参数',
      timeoutMs: '超时（毫秒）',
    },
  )
  for (const key of keys) {
    const description = zh.properties?.[key]?.description
    assert.equal(typeof description, 'string')
    assert.ok(description.length > 0, `${key} 有中文说明`)
    assert.notEqual(description, DEFAULT_TOOL_SETTINGS_SCHEMA.properties?.[key]?.description)
  }
  const en = localizeSettingsSchema(DEFAULT_TOOL_SETTINGS_SCHEMA, 'en')
  assert.equal(en.title, 'External tool')
})

// ─────────────────────────── formatter ───────────────────────────

test('formatter runs command via injected ports and replaces the whole document by default', async () => {
  const original = 'x=1\n'
  const formatted = 'x = 1\n'
  const ws = fakeWorkspace({ 'a.fake': original })
  const execution = fakeExecution(resultOf({ stdout: formatted }))
  const ctx = makeCtx('pack#fmt')
  const options = {
    descriptor: FORMATTER_DESCRIPTOR,
    ports: { execution: execution.port, workspace: ws.port },
    command: 'fmt',
    args: ['format', '--stdin-filename', '{file}', '-'],
    timeoutMs: 9000,
  }

  const edits = await formatViaExecution(options, FORMAT_REQUEST, ctx)
  assert.deepEqual(edits, [
    {
      range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
      newText: formatted,
    },
  ])
  assert.deepEqual(ws.reads, ['a.fake'])
  assert.deepEqual(ws.readRoots, ['/workspace'], 'workspace.readFile receives ctx.root')
  assert.equal(execution.requests.length, 1)
  const request = execution.requests[0]
  assert.equal(request.providerId, 'pack#fmt')
  assert.equal(request.command, 'fmt')
  assert.deepEqual(request.args, ['format', '--stdin-filename', 'a.fake', '-'])
  assert.equal(request.cwd, '/workspace')
  assert.equal(request.stdin, original)
  assert.equal(request.signal, ctx.signal)
  assert.equal(request.timeoutMs, 9000)
})

test('formatter reads the document from ctx.root and runs with the same cwd across multiple roots', async () => {
  const rootA = '/ws/a'
  const rootB = '/ws/b'
  const ws = fakeWorkspace({}, {
    byRoot: {
      [rootA]: { 'a.fake': 'alpha=1\n' },
      [rootB]: { 'a.fake': 'beta=2\n' },
    },
  })
  const execution = fakeExecution((request) => resultOf({ stdout: request.stdin ?? '' }))
  const options = {
    descriptor: FORMATTER_DESCRIPTOR,
    ports: { execution: execution.port, workspace: ws.port },
    command: 'fmt',
    args: ['format', '{file}', '-'],
  }
  assert.deepEqual(
    await formatViaExecution(options, FORMAT_REQUEST, makeCtx(FORMATTER_DESCRIPTOR.id, { root: rootA })),
    [],
  )
  assert.deepEqual(
    await formatViaExecution(options, FORMAT_REQUEST, makeCtx(FORMATTER_DESCRIPTOR.id, { root: rootB })),
    [],
  )
  assert.deepEqual(ws.reads, ['a.fake', 'a.fake'])
  assert.deepEqual(ws.readRoots, [rootA, rootB])
  assert.deepEqual(execution.requests.map((item) => item.cwd), [rootA, rootB])
  assert.deepEqual(execution.requests.map((item) => item.stdin), ['alpha=1\n', 'beta=2\n'])
})

test('createCommandFormatter returns a FormatterProvider and identical output yields no edits', async () => {
  const text = 'x = 1\n'
  const ws = fakeWorkspace({ 'a.fake': text })
  const execution = fakeExecution(resultOf({ stdout: text }))
  const provider = createCommandFormatter({
    descriptor: FORMATTER_DESCRIPTOR,
    ports: { execution: execution.port, workspace: ws.port },
    command: 'fmt',
    args: ['format', '{file}', '-'],
  })

  assert.equal(provider.id, 'pack#fmt')
  assert.equal(provider.role, 'formatter')
  assert.equal(provider.name, 'Test formatter')
  assert.deepEqual(provider.features, [{ id: 'formatting', version: 1 }])
  assert.equal(typeof provider.format, 'function')
  assert.equal(provider.rangeFormat, undefined)
  assert.deepEqual(await provider.format(FORMAT_REQUEST, makeCtx('pack#fmt')), [])
  assert.equal(execution.requests[0].timeoutMs, DEFAULT_TOOL_TIMEOUT_MS)
  assert.deepEqual(execution.requests[0].args, ['format', 'a.fake', '-'])
})

test('fullDocumentRange / wholeDocumentEdits handle trailing newlines, empty text and identity', () => {
  assert.deepEqual(fullDocumentRange(''), {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 0 },
  })
  assert.deepEqual(fullDocumentRange('abc'), {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 3 },
  })
  assert.deepEqual(fullDocumentRange('a\nb'), {
    start: { line: 0, character: 0 },
    end: { line: 1, character: 1 },
  })
  // 以 \n 结尾：末位置在最后空行的 0 列（行数 = split('\n').length - 1）。
  assert.deepEqual(fullDocumentRange('a\nb\n'), {
    start: { line: 0, character: 0 },
    end: { line: 2, character: 0 },
  })
  assert.deepEqual(fullDocumentRange('x\n\n'), {
    start: { line: 0, character: 0 },
    end: { line: 2, character: 0 },
  })
  assert.deepEqual(wholeDocumentEdits('a\n', 'a\n'), [])
  assert.deepEqual(wholeDocumentEdits('a\n', 'a = 1\n'), [
    { range: fullDocumentRange('a\n'), newText: 'a = 1\n' },
  ])
  assert.deepEqual(wholeDocumentEdits('', 'x\n'), [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: 'x\n' },
  ])
})

test('formatter honors dynamic args and command resolvers (including custom stdin)', async () => {
  const text = 'x=1\n'
  const ws = fakeWorkspace({ 'a.fake': text })
  const execution = fakeExecution(resultOf({ stdout: 'x = 1\n' }))
  const settings = { tabSize: 8 }
  let argsSeen
  const argsProvider = createCommandFormatter({
    descriptor: FORMATTER_DESCRIPTOR,
    ports: { execution: execution.port, workspace: ws.port },
    command: 'tool',
    args: (request, receivedText, receivedSettings) => {
      argsSeen = { request, receivedText, receivedSettings }
      return ['--fix', '{file}', '--tab', String(receivedSettings['tabSize'])]
    },
    settings: () => settings,
  })
  await argsProvider.format(FORMAT_REQUEST, makeCtx('pack#fmt'))
  assert.equal(argsSeen.request, FORMAT_REQUEST)
  assert.equal(argsSeen.receivedText, text)
  assert.equal(argsSeen.receivedSettings, settings)
  assert.deepEqual(execution.requests[0].args, ['--fix', 'a.fake', '--tab', '8'])

  const resolverExecution = fakeExecution(resultOf({ stdout: 'wrapped\n' }))
  const resolverProvider = createCommandFormatter({
    descriptor: FORMATTER_DESCRIPTOR,
    ports: { execution: resolverExecution.port, workspace: ws.port },
    command: (request, receivedText, receivedSettings) => ({
      command: 'wrapper',
      args: ['--stdin-filename', request.uri, '--body', String(receivedSettings['tabSize'] ?? 4)],
      stdin: `${receivedText}# marker`,
    }),
    settings: { tabSize: 8 },
  })
  const edits = await resolverProvider.format(FORMAT_REQUEST, makeCtx('pack#fmt'))
  assert.equal(edits.length, 1)
  assert.equal(edits[0].newText, 'wrapped\n')
  assert.equal(resolverExecution.requests[0].command, 'wrapper')
  assert.deepEqual(resolverExecution.requests[0].args, ['--stdin-filename', 'a.fake', '--body', '8'])
  assert.equal(resolverExecution.requests[0].stdin, `${text}# marker`)
})

test('formatter non-zero exit fails with providerId and stderr tail', async () => {
  const ws = fakeWorkspace({ 'a.fake': 'x=1\n' })
  const stderr = 'Traceback (most recent call last):\n  File "fmt", line 1\nModuleNotFoundError: No module named ruff\n'
  const execution = fakeExecution(resultOf({ exitCode: 1, stdout: 'garbage', stderr }))
  const error = await rejectsProvider(
    formatViaExecution(
      {
        descriptor: FORMATTER_DESCRIPTOR,
        ports: { execution: execution.port, workspace: ws.port },
        command: 'ruff',
        args: ['format', '--stdin-filename', '{file}', '-'],
      },
      FORMAT_REQUEST,
      makeCtx('pack#fmt'),
    ),
    {
      providerId: 'pack#fmt',
      domain: 'execution',
      code: 'execution-failed',
      message: /exited with code 1.*No module named ruff/u,
      logTail: /ModuleNotFoundError: No module named ruff/u,
    },
  )
  assert.match(error.failure.message, /ruff format --stdin-filename a\.fake -/u)
})

test('formatter fails readably when execution or workspace ports are missing, or document is absent', async () => {
  const ws = fakeWorkspace({ 'a.fake': 'x=1\n' })
  const ctx = makeCtx('pack#fmt')

  await rejectsProvider(
    formatViaExecution(
      { descriptor: FORMATTER_DESCRIPTOR, ports: { workspace: ws.port }, command: 'fmt' },
      FORMAT_REQUEST,
      ctx,
    ),
    {
      providerId: 'pack#fmt',
      domain: 'permission',
      code: 'permission-denied',
      message: /process\.exec/u,
    },
  )
  assert.deepEqual(ws.reads, [], 'execution permission is checked before reading the document')

  const execution = fakeExecution(resultOf({ stdout: 'x = 1\n' }))
  await rejectsProvider(
    formatViaExecution(
      { descriptor: FORMATTER_DESCRIPTOR, ports: { execution: execution.port }, command: 'fmt' },
      FORMAT_REQUEST,
      ctx,
    ),
    {
      providerId: 'pack#fmt',
      domain: 'permission',
      code: 'permission-denied',
      message: /project\.read/u,
    },
  )
  assert.equal(execution.requests.length, 0)

  const empty = fakeWorkspace({})
  await rejectsProvider(
    formatViaExecution(
      {
        descriptor: FORMATTER_DESCRIPTOR,
        ports: { execution: execution.port, workspace: empty.port },
        command: 'fmt',
      },
      FORMAT_REQUEST,
      ctx,
    ),
    {
      providerId: 'pack#fmt',
      domain: 'execution',
      code: 'document-not-found',
      message: /a\.fake.*not found/u,
    },
  )
  assert.equal(execution.requests.length, 0, 'missing document must not execute the tool')

  const broken = fakeWorkspace({}, { readError: new Error('disk exploded') })
  await rejectsProvider(
    formatViaExecution(
      {
        descriptor: FORMATTER_DESCRIPTOR,
        ports: { execution: execution.port, workspace: broken.port },
        command: 'fmt',
      },
      FORMAT_REQUEST,
      ctx,
    ),
    {
      providerId: 'pack#fmt',
      domain: 'execution',
      code: 'execution-failed',
      message: /could not read "a\.fake": disk exploded/u,
    },
  )
})

test('formatter cancellation: pre-aborted signal, abort during exec, and cancelled result', async () => {
  const ws = fakeWorkspace({ 'a.fake': 'x=1\n' })
  const preAborted = new AbortController()
  preAborted.abort()
  const unused = fakeExecution(resultOf({ stdout: 'x = 1\n' }))
  await rejectsProvider(
    formatViaExecution(
      {
        descriptor: FORMATTER_DESCRIPTOR,
        ports: { execution: unused.port, workspace: ws.port },
        command: 'fmt',
      },
      FORMAT_REQUEST,
      makeCtx('pack#fmt', { signal: preAborted.signal }),
    ),
    { providerId: 'pack#fmt', domain: 'execution', code: 'cancelled', message: /cancelled/u },
  )
  assert.deepEqual(ws.reads, [])
  assert.equal(unused.requests.length, 0)

  const controller = new AbortController()
  let markStarted
  const started = new Promise((resolve) => {
    markStarted = resolve
  })
  const hanging = {
    async exec(request) {
      markStarted()
      return await new Promise((_, reject) => {
        if (request.signal.aborted) {
          reject(new Error('already aborted'))
          return
        }
        request.signal.addEventListener('abort', () => reject(new Error('killed by abort')), {
          once: true,
        })
      })
    },
    async start() {
      throw new Error('unused')
    },
  }
  const pending = formatViaExecution(
    {
      descriptor: FORMATTER_DESCRIPTOR,
      ports: { execution: hanging, workspace: fakeWorkspace({ 'a.fake': 'x=1\n' }).port },
      command: 'fmt',
    },
    FORMAT_REQUEST,
    makeCtx('pack#fmt', { signal: controller.signal }),
  )
  await started
  controller.abort()
  await rejectsProvider(pending, {
    providerId: 'pack#fmt',
    domain: 'execution',
    code: 'cancelled',
    message: /cancelled/u,
  })

  const cancelledExecution = fakeExecution(resultOf({ exitCode: null, cancelled: true }))
  await rejectsProvider(
    formatViaExecution(
      {
        descriptor: FORMATTER_DESCRIPTOR,
        ports: { execution: cancelledExecution.port, workspace: ws.port },
        command: 'fmt',
      },
      FORMAT_REQUEST,
      makeCtx('pack#fmt'),
    ),
    { providerId: 'pack#fmt', domain: 'execution', code: 'cancelled' },
  )
})

test('formatter timeout result becomes a timeout ProviderError with configured limit and stderr tail', async () => {
  const ws = fakeWorkspace({ 'a.fake': 'x=1\n' })
  const execution = fakeExecution(
    resultOf({ exitCode: null, timedOut: true, stdout: '', stderr: 'partial progress\n' }),
  )
  await rejectsProvider(
    formatViaExecution(
      {
        descriptor: FORMATTER_DESCRIPTOR,
        ports: { execution: execution.port, workspace: ws.port },
        command: 'fmt',
        args: ['format', '-'],
        settings: { timeoutMs: 2500 },
      },
      FORMAT_REQUEST,
      makeCtx('pack#fmt'),
    ),
    {
      providerId: 'pack#fmt',
      domain: 'execution',
      code: 'timeout',
      message: /timed out after 2500ms/u,
      logTail: /partial progress/u,
    },
  )
  assert.equal(execution.requests[0].timeoutMs, 2500)
})

test('formatter settings override command/args/timeoutMs and ignore invalid timeout values', async () => {
  const ws = fakeWorkspace({ 'a.fake': 'x=1\n' })
  const execution = fakeExecution(resultOf({ stdout: 'x = 1\n' }))
  let currentSettings = {
    command: 'custom-fmt',
    args: ['--stdin-filename', '{file}', '--write-stdout'],
    timeoutMs: 1234.9,
  }
  const options = {
    descriptor: FORMATTER_DESCRIPTOR,
    ports: { execution: execution.port, workspace: ws.port },
    command: 'fmt',
    args: ['--default'],
    timeoutMs: 5000,
    settings: () => currentSettings,
  }
  await formatViaExecution(options, FORMAT_REQUEST, makeCtx('pack#fmt'))
  assert.equal(execution.requests[0].command, 'custom-fmt')
  assert.deepEqual(execution.requests[0].args, ['--stdin-filename', 'a.fake', '--write-stdout'])
  assert.equal(execution.requests[0].timeoutMs, 1234)

  // getter 每次调用重新读取；无效 timeoutMs（负/零/非数字）忽略并回退到选项 / 默认。
  const timeouts = []
  for (const [settings, fallback, expected] of [
    [{ timeoutMs: -5 }, 2500, 2500],
    [{ timeoutMs: 0 }, 2500, 2500],
    [{ timeoutMs: 'fast' }, 2500, 2500],
    [{ timeoutMs: Number.NaN }, 2500, 2500],
    [{ timeoutMs: Number.POSITIVE_INFINITY }, 2500, 2500],
    [{ timeoutMs: -5 }, undefined, DEFAULT_TOOL_TIMEOUT_MS],
    [{}, undefined, DEFAULT_TOOL_TIMEOUT_MS],
    [{ timeoutMs: 77 }, undefined, 77],
  ]) {
    currentSettings = settings
    const callExecution = fakeExecution(resultOf({ stdout: 'x=1\n' }))
    await formatViaExecution(
      {
        descriptor: FORMATTER_DESCRIPTOR,
        ports: { execution: callExecution.port, workspace: ws.port },
        command: 'fmt',
        ...(fallback === undefined ? {} : { timeoutMs: fallback }),
        settings: () => currentSettings,
      },
      FORMAT_REQUEST,
      makeCtx('pack#fmt'),
    )
    timeouts.push(callExecution.requests[0].timeoutMs)
  }
  assert.deepEqual(timeouts, [2500, 2500, 2500, 2500, 2500, DEFAULT_TOOL_TIMEOUT_MS, DEFAULT_TOOL_TIMEOUT_MS, 77])

  // 非法 command / args 设置忽略，回退到选项默认值（设置 Schema 另行报告类型问题）。
  const fallbackExecution = fakeExecution(resultOf({ stdout: 'x=1\n' }))
  await formatViaExecution(
    {
      descriptor: FORMATTER_DESCRIPTOR,
      ports: { execution: fallbackExecution.port, workspace: ws.port },
      command: 'fmt',
      args: ['--fallback'],
      settings: { command: '   ', args: ['ok', 3] },
    },
    FORMAT_REQUEST,
    makeCtx('pack#fmt'),
  )
  assert.equal(fallbackExecution.requests[0].command, 'fmt')
  assert.deepEqual(fallbackExecution.requests[0].args, ['--fallback'])
})

test('enabled:false returns [] without reading the document or running the tool', async () => {
  const ws = fakeWorkspace({ 'a.fake': 'x=1\n' })
  const execution = fakeExecution(resultOf({ stdout: 'x = 1\n' }))
  const ctx = makeCtx('pack#fmt')
  const provider = createCommandFormatter({
    descriptor: FORMATTER_DESCRIPTOR,
    ports: { execution: execution.port, workspace: ws.port },
    command: 'fmt',
    settings: () => ({ enabled: false }),
  })
  assert.deepEqual(await provider.format(FORMAT_REQUEST, ctx), [])
  assert.deepEqual(ws.reads, [])
  assert.equal(execution.requests.length, 0)

  // 即使没有任何端口，enabled:false 也直接返回 []（不做权限检查）。
  const disabled = createCommandFormatter({
    descriptor: FORMATTER_DESCRIPTOR,
    ports: {},
    command: 'fmt',
    settings: { enabled: false },
  })
  assert.deepEqual(await disabled.format(FORMAT_REQUEST, ctx), [])

  const linter = createCommandLinter({
    descriptor: LINTER_DESCRIPTOR,
    ports: {},
    command: 'lint',
    parse: parseJsonDiagnostics,
    settings: { enabled: false },
  })
  assert.deepEqual(await linter.lint(LINT_REQUEST, makeCtx('pack#lint')), [])
})

test('missing or malformed tool command configuration yields readable invalid-request errors', async () => {
  const ws = fakeWorkspace({ 'a.fake': 'x=1\n' })
  const execution = fakeExecution(resultOf({ stdout: 'x=1\n' }))
  const base = {
    descriptor: FORMATTER_DESCRIPTOR,
    ports: { execution: execution.port, workspace: ws.port },
  }
  await rejectsProvider(
    formatViaExecution(base, FORMAT_REQUEST, makeCtx('pack#fmt')),
    {
      providerId: 'pack#fmt',
      domain: 'execution',
      code: 'invalid-request',
      message: /has no executable configured/u,
    },
  )
  await rejectsProvider(
    formatViaExecution(
      {
        ...base,
        command: () => ({ command: 'bad', args: 'not-an-array' }),
      },
      FORMAT_REQUEST,
      makeCtx('pack#fmt'),
    ),
    {
      providerId: 'pack#fmt',
      domain: 'execution',
      code: 'invalid-request',
      message: /must return \{ command: string, args: string\[\], stdin\?: string \}/u,
    },
  )
  await rejectsProvider(
    formatViaExecution(
      {
        ...base,
        command: () => {
          throw new Error('resolver exploded')
        },
      },
      FORMAT_REQUEST,
      makeCtx('pack#fmt'),
    ),
    {
      providerId: 'pack#fmt',
      domain: 'execution',
      code: 'invalid-request',
      message: /command resolver failed: resolver exploded/u,
    },
  )
  assert.equal(execution.requests.length, 0)
})

test('formatter parse errors and invalid edits become invalid-response with providerId', async () => {
  const ws = fakeWorkspace({ 'a.fake': 'x=1\n' })
  const execution = fakeExecution(resultOf({ stdout: 'x = 1\n' }))
  const base = {
    descriptor: FORMATTER_DESCRIPTOR,
    ports: { execution: execution.port, workspace: ws.port },
    command: 'fmt',
  }
  await rejectsProvider(
    formatViaExecution(
      {
        ...base,
        parse: () => {
          throw new Error('cannot understand output')
        },
      },
      FORMAT_REQUEST,
      makeCtx('pack#fmt'),
    ),
    {
      providerId: 'pack#fmt',
      domain: 'execution',
      code: 'invalid-response',
      message: /invalid formatter response: cannot understand output/u,
      logTail: /x = 1/u,
    },
  )
  await rejectsProvider(
    formatViaExecution(
      { ...base, parse: () => ({ not: 'an array' }) },
      FORMAT_REQUEST,
      makeCtx('pack#fmt'),
    ),
    {
      providerId: 'pack#fmt',
      domain: 'execution',
      code: 'invalid-response',
      message: /must return an array of TextEdit/u,
    },
  )
  await rejectsProvider(
    formatViaExecution(
      {
        ...base,
        parse: () => [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            newText: 42,
          },
        ],
      },
      FORMAT_REQUEST,
      makeCtx('pack#fmt'),
    ),
    {
      providerId: 'pack#fmt',
      domain: 'execution',
      code: 'invalid-response',
      message: /result\[0\] is not a valid TextEdit/u,
    },
  )
})

test('onError observes normalized failures with command/result context and cannot mask them', async () => {
  const ws = fakeWorkspace({ 'a.fake': 'x=1\n' })
  const stderr = 'line one\nfatal lint failure\n'
  const execution = fakeExecution(resultOf({ exitCode: 1, stderr }))
  const seen = []
  const error = await rejectsProvider(
    formatViaExecution(
      {
        descriptor: FORMATTER_DESCRIPTOR,
        ports: { execution: execution.port, workspace: ws.port },
        command: 'fmt',
        args: ['--check', '{file}'],
        onError: (failure, context) => {
          seen.push({ failure, context })
        },
      },
      FORMAT_REQUEST,
      makeCtx('pack#fmt'),
    ),
    { providerId: 'pack#fmt', domain: 'execution', code: 'execution-failed' },
  )
  assert.equal(seen.length, 1)
  assert.equal(seen[0].failure.code, 'execution-failed')
  assert.equal(seen[0].failure.providerId, 'pack#fmt')
  assert.equal(seen[0].context.providerId, 'pack#fmt')
  assert.equal(seen[0].context.request, FORMAT_REQUEST)
  assert.equal(seen[0].context.command, 'fmt')
  assert.deepEqual(seen[0].context.args, ['--check', 'a.fake'])
  assert.equal(seen[0].context.result?.stderr, stderr)
  assert.equal(error.failure.code, 'execution-failed')

  // 钩子自身抛错不掩盖原始 ProviderError。
  await rejectsProvider(
    formatViaExecution(
      {
        descriptor: FORMATTER_DESCRIPTOR,
        ports: { execution: execution.port, workspace: ws.port },
        command: 'fmt',
        onError: () => {
          throw new Error('observer exploded')
        },
      },
      FORMAT_REQUEST,
      makeCtx('pack#fmt'),
    ),
    {
      providerId: 'pack#fmt',
      domain: 'execution',
      code: 'execution-failed',
      message: /exited with code 1/u,
    },
  )
})

// ─────────────────────────── linter ───────────────────────────

test('linter executes with stdin text, parses JSON diagnostics, and fills providerId', async () => {
  const source = 'import os\nprint(os.name)\n'
  const ws = fakeWorkspace({ 'a.fake': source })
  const diagnosticsJson = [
    {
      row: 2.9,
      column: 4.2,
      endRow: 2.9,
      endColumn: 9.8,
      code: 'F401',
      message: 'unused import',
    },
    {
      row: 1,
      column: 1,
      endRow: 1,
      endColumn: 10,
      code: 'E999',
      message: 'syntax issue',
      severity: 'error',
    },
  ]
  const execution = fakeExecution(
    resultOf({ exitCode: 1, stdout: JSON.stringify(diagnosticsJson) }),
  )
  let parseContext
  const provider = createCommandLinter({
    descriptor: LINTER_DESCRIPTOR,
    ports: { execution: execution.port, workspace: ws.port },
    command: 'ruff',
    args: ['check', '--output-format=json', '--stdin-filename', '{file}', '-'],
    acceptExitCodes: [0, 1],
    settings: { timeoutMs: 4321 },
    parse: (result, context) => {
      parseContext = context
      return parseJsonDiagnostics(result, context)
    },
  })

  const diagnostics = await provider.lint(LINT_REQUEST, makeCtx('pack#lint'))
  assert.equal(provider.id, 'pack#lint')
  assert.equal(provider.role, 'linter')
  assert.deepEqual(provider.features, [{ id: 'diagnostics', version: 1 }])
  assert.equal(provider.codeActions, undefined)
  assert.equal(execution.requests.length, 1)
  const request = execution.requests[0]
  assert.equal(request.providerId, 'pack#lint')
  assert.equal(request.command, 'ruff')
  assert.deepEqual(request.args, [
    'check',
    '--output-format=json',
    '--stdin-filename',
    'a.fake',
    '-',
  ])
  assert.equal(request.cwd, '/workspace')
  assert.equal(request.stdin, source)
  assert.equal(request.timeoutMs, 4321)
  assert.deepEqual(ws.reads, ['a.fake'])

  assert.equal(parseContext.providerId, 'pack#lint')
  assert.equal(parseContext.request, LINT_REQUEST)
  assert.equal(parseContext.text, source)
  assert.equal(parseContext.settings.timeoutMs, 4321)
  assert.equal(parseContext.command, 'ruff')
  assert.equal(parseContext.timeoutMs, 4321)

  assert.equal(diagnostics.length, 2)
  assert.equal(diagnostics[0].providerId, 'pack#lint')
  assert.equal(diagnostics[0].uri, 'a.fake')
  // 1-based → 0-based；float 取整向 0（2.9 → 行 1；4.2 → 列 3；9.8 → 列 8）。
  assert.deepEqual(diagnostics[0].range, {
    start: { line: 1, character: 3 },
    end: { line: 1, character: 8 },
  })
  assert.equal(diagnostics[0].severity, 'warning')
  assert.equal(diagnostics[0].code, 'F401')
  assert.equal(diagnostics[0].message, 'unused import')
  assert.equal(diagnostics[0].source, 'json-lint')
  assert.equal(diagnostics[1].severity, 'error')
  assert.deepEqual(diagnostics[1].range, {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 9 },
  })
})

test('linter uses request.text snapshot when provided and does not read the workspace', async () => {
  const provided = 'b=2\n'
  const ws = fakeWorkspace({ 'a.fake': 'different\n' })
  const execution = fakeExecution(
    resultOf({ exitCode: 0, stdout: JSON.stringify([{ row: 1, column: 2, message: 'm' }]) }),
  )
  const diagnostics = await lintViaExecution(
    {
      descriptor: LINTER_DESCRIPTOR,
      ports: { execution: execution.port, workspace: ws.port },
      command: 'lint',
      args: ['{file}'],
      parse: parseJsonDiagnostics,
    },
    { uri: 'a.fake', text: provided },
    makeCtx('pack#lint'),
  )
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0].providerId, 'pack#lint')
  assert.equal(execution.requests[0].stdin, provided)
  assert.deepEqual(execution.requests[0].args, ['a.fake'])
  assert.deepEqual(ws.reads, [])

  // 没有 workspace 端口时，request.text 已足够（不需要 project.read）。
  const executionOnly = fakeExecution(resultOf({ exitCode: 0, stdout: '[]' }))
  assert.deepEqual(
    await lintViaExecution(
      {
        descriptor: LINTER_DESCRIPTOR,
        ports: { execution: executionOnly.port },
        command: 'lint',
        parse: parseJsonDiagnostics,
      },
      { uri: 'a.fake', text: provided },
      makeCtx('pack#lint'),
    ),
    [],
  )
})

test('linter accepts exit code 1 only when configured via acceptExitCodes', async () => {
  const ws = fakeWorkspace({ 'a.fake': 'x=1\n' })
  const stdout = JSON.stringify([{ row: 1, column: 1, code: 'F401', message: 'unused' }])

  const defaultExecution = fakeExecution(resultOf({ exitCode: 1, stdout, stderr: 'lint found issues\n' }))
  await rejectsProvider(
    lintViaExecution(
      {
        descriptor: LINTER_DESCRIPTOR,
        ports: { execution: defaultExecution.port, workspace: ws.port },
        command: 'lint',
        parse: parseJsonDiagnostics,
      },
      LINT_REQUEST,
      makeCtx('pack#lint'),
    ),
    {
      providerId: 'pack#lint',
      domain: 'execution',
      code: 'execution-failed',
      message: /exited with code 1.*lint found issues/u,
      logTail: /lint found issues/u,
    },
  )

  const acceptExecution = fakeExecution(resultOf({ exitCode: 1, stdout }))
  const diagnostics = await lintViaExecution(
    {
      descriptor: LINTER_DESCRIPTOR,
      ports: { execution: acceptExecution.port, workspace: ws.port },
      command: 'lint',
      acceptExitCodes: [0, 1],
      parse: parseJsonDiagnostics,
    },
    LINT_REQUEST,
    makeCtx('pack#lint'),
  )
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0].code, 'F401')
  assert.equal(diagnostics[0].providerId, 'pack#lint')

  const unexpected = fakeExecution(resultOf({ exitCode: 2, stdout, stderr: 'fatal\n' }))
  await rejectsProvider(
    lintViaExecution(
      {
        descriptor: LINTER_DESCRIPTOR,
        ports: { execution: unexpected.port, workspace: ws.port },
        command: 'lint',
        acceptExitCodes: [0, 1],
        parse: parseJsonDiagnostics,
      },
      LINT_REQUEST,
      makeCtx('pack#lint'),
    ),
    {
      providerId: 'pack#lint',
      domain: 'execution',
      code: 'execution-failed',
      message: /exited with code 2.*fatal/u,
      logTail: /fatal/u,
    },
  )

  // 退出码 0 且 stdout 为空 → 解析器返回 []，不伪造诊断。
  const cleanExecution = fakeExecution(resultOf({ exitCode: 0, stdout: '' }))
  assert.deepEqual(
    await lintViaExecution(
      {
        descriptor: LINTER_DESCRIPTOR,
        ports: { execution: cleanExecution.port, workspace: ws.port },
        command: 'lint',
        acceptExitCodes: [0, 1],
        parse: parseJsonDiagnostics,
      },
      LINT_REQUEST,
      makeCtx('pack#lint'),
    ),
    [],
  )
})

test('linter parse errors and malformed diagnostics become invalid-response', async () => {
  const ws = fakeWorkspace({ 'a.fake': 'x=1\n' })
  const base = {
    descriptor: LINTER_DESCRIPTOR,
    ports: { execution: fakeExecution(resultOf({ exitCode: 0, stdout: '{not json' })).port, workspace: ws.port },
    command: 'lint',
  }
  await rejectsProvider(
    lintViaExecution({ ...base, parse: parseJsonDiagnostics }, LINT_REQUEST, makeCtx('pack#lint')),
    {
      providerId: 'pack#lint',
      domain: 'execution',
      code: 'invalid-response',
      message: /returned an invalid diagnostics response/u,
      logTail: /\{not json/u,
    },
  )

  const shapeExecution = fakeExecution(resultOf({ exitCode: 0, stdout: '{"not":"array"}' }))
  await rejectsProvider(
    lintViaExecution(
      {
        descriptor: LINTER_DESCRIPTOR,
        ports: { execution: shapeExecution.port, workspace: ws.port },
        command: 'lint',
        parse: parseJsonDiagnostics,
      },
      LINT_REQUEST,
      makeCtx('pack#lint'),
    ),
    {
      providerId: 'pack#lint',
      domain: 'execution',
      code: 'invalid-response',
      message: /diagnostics JSON must be an array/u,
    },
  )

  const badDiagnosticExecution = fakeExecution(resultOf({ exitCode: 0, stdout: '[]' }))
  await rejectsProvider(
    lintViaExecution(
      {
        descriptor: LINTER_DESCRIPTOR,
        ports: { execution: badDiagnosticExecution.port, workspace: ws.port },
        command: 'lint',
        parse: () => [
          {
            uri: 'a.fake',
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            severity: 'catastrophic',
            message: 'bad severity',
          },
        ],
      },
      LINT_REQUEST,
      makeCtx('pack#lint'),
    ),
    {
      providerId: 'pack#lint',
      domain: 'execution',
      code: 'invalid-response',
      message: /result\[0\] is not a valid ProviderDiagnostic/u,
    },
  )

  // 解析器返回非数组同样拒绝。
  const nonArrayExecution = fakeExecution(resultOf({ exitCode: 0, stdout: '[]' }))
  await rejectsProvider(
    lintViaExecution(
      {
        descriptor: LINTER_DESCRIPTOR,
        ports: { execution: nonArrayExecution.port, workspace: ws.port },
        command: 'lint',
        parse: () => ({ diagnostics: [] }),
      },
      LINT_REQUEST,
      makeCtx('pack#lint'),
    ),
    {
      providerId: 'pack#lint',
      domain: 'execution',
      code: 'invalid-response',
      message: /must return an array of ProviderDiagnostic/u,
    },
  )
})

test('linter permission, missing-document, cancellation and timeout paths match the shared contract', async () => {
  const ctx = makeCtx('pack#lint')
  const ws = fakeWorkspace({ 'a.fake': 'x=1\n' })

  const noWorkspace = fakeExecution(resultOf({ exitCode: 0, stdout: '[]' }))
  await rejectsProvider(
    lintViaExecution(
      {
        descriptor: LINTER_DESCRIPTOR,
        ports: { execution: noWorkspace.port },
        command: 'lint',
        parse: parseJsonDiagnostics,
      },
      LINT_REQUEST,
      ctx,
    ),
    { providerId: 'pack#lint', domain: 'permission', code: 'permission-denied', message: /project\.read/u },
  )
  assert.equal(noWorkspace.requests.length, 0)

  await rejectsProvider(
    lintViaExecution(
      {
        descriptor: LINTER_DESCRIPTOR,
        ports: { workspace: ws.port },
        command: 'lint',
        parse: parseJsonDiagnostics,
      },
      LINT_REQUEST,
      ctx,
    ),
    { providerId: 'pack#lint', domain: 'permission', code: 'permission-denied', message: /process\.exec/u },
  )

  const empty = fakeWorkspace({})
  const untouched = fakeExecution(resultOf({ exitCode: 0, stdout: '[]' }))
  await rejectsProvider(
    lintViaExecution(
      {
        descriptor: LINTER_DESCRIPTOR,
        ports: { execution: untouched.port, workspace: empty.port },
        command: 'lint',
        parse: parseJsonDiagnostics,
      },
      LINT_REQUEST,
      ctx,
    ),
    { providerId: 'pack#lint', domain: 'execution', code: 'document-not-found' },
  )
  assert.equal(untouched.requests.length, 0)

  const aborted = new AbortController()
  aborted.abort()
  const never = fakeExecution(resultOf({ exitCode: 0, stdout: '[]' }))
  await rejectsProvider(
    lintViaExecution(
      {
        descriptor: LINTER_DESCRIPTOR,
        ports: { execution: never.port, workspace: ws.port },
        command: 'lint',
        parse: parseJsonDiagnostics,
      },
      LINT_REQUEST,
      makeCtx('pack#lint', { signal: aborted.signal }),
    ),
    { providerId: 'pack#lint', domain: 'execution', code: 'cancelled' },
  )
  assert.equal(never.requests.length, 0)

  const timedOut = fakeExecution(
    resultOf({ exitCode: null, timedOut: true, stderr: 'lint stalled\n' }),
  )
  await rejectsProvider(
    lintViaExecution(
      {
        descriptor: LINTER_DESCRIPTOR,
        ports: { execution: timedOut.port, workspace: ws.port },
        command: 'lint',
        timeoutMs: 600,
        parse: parseJsonDiagnostics,
      },
      LINT_REQUEST,
      ctx,
    ),
    {
      providerId: 'pack#lint',
      domain: 'execution',
      code: 'timeout',
      message: /timed out after 600ms/u,
      logTail: /lint stalled/u,
    },
  )

  const rejected = {
    async exec() {
      throw new ProviderError({
        domain: 'execution',
        code: 'unavailable',
        message: 'execution service is down',
      })
    },
    async start() {
      throw new Error('unused')
    },
  }
  await rejectsProvider(
    lintViaExecution(
      {
        descriptor: LINTER_DESCRIPTOR,
        ports: { execution: rejected, workspace: ws.port },
        command: 'lint',
        parse: parseJsonDiagnostics,
      },
      LINT_REQUEST,
      ctx,
    ),
    {
      providerId: 'pack#lint',
      domain: 'execution',
      code: 'unavailable',
      message: /execution service is down/u,
    },
  )
})
