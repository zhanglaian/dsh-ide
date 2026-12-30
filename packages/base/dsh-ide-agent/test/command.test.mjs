/**
 * `/ide` 命令单测：解析、各子命令成功/错误、服务缺失、根解析回退、
 * 长输出截断与路径校验。全部用假 `devtoolsLanguageAgent` + 假 Agent/ctx。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  IDE_HELP_TEXT,
  IDE_LOG_LINES_MAX,
  IDE_MAX_LOG_LINE_CHARS,
  IDE_SERVICE_MISSING_MESSAGE,
  parseIdeCommand,
  runIdeCommand,
} from '../lib/index.js'

const ROOT = '/workspace/project'
const SIGNAL = new AbortController().signal
const AGENT = { session: { header: { id: 'session-1', cwd: ROOT } } }

/**
 * 构造只通过 get() 暴露指定服务的读取面。
 * @param services - 服务名 → 值。
 * @returns 读取面（记录查询过的服务名）。
 */
function makeReader(services = {}) {
  const lookups = []
  return {
    lookups,
    get(name) {
      lookups.push(name)
      return services[name]
    },
  }
}

/**
 * 构造假语言服务；未覆盖的方法记录调用并返回成功结果。
 * @param overrides - 覆盖的方法。
 * @returns 服务与调用记录。
 */
function fakeService(overrides = {}) {
  const calls = []
  const base = {
    async diagnostics(input) {
      calls.push(['diagnostics', input])
      return {
        ok: true,
        root: input.root,
        scope: 'workspace',
        filesScanned: 2,
        filesWithDiagnostics: 1,
        counts: { error: 1, warning: 1, information: 0, hint: 0, total: 2 },
        diagnostics: [
          {
            uri: 'file:///workspace/project/src/App.java',
            severity: 'error',
            message: 'Cannot resolve symbol foo',
            range: {
              start: { line: 11, character: 5 },
              end: { line: 11, character: 8 },
            },
            source: 'jdt',
            code: 'java(1)',
            providerId: 'java:jdtls',
          },
          {
            uri: 'file:///workspace/project/src/App.java',
            severity: 'warning',
            message: 'Unused import',
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 10 },
            },
          },
        ],
        truncated: false,
      }
    },
    listServers(input) {
      calls.push(['listServers', input])
      return {
        ok: true,
        servers: [
          {
            providerId: 'java:jdtls',
            state: 'ready',
            healthy: true,
            root: input.root,
            languageId: 'java',
            pid: 4242,
          },
        ],
      }
    },
    serverLogs(input) {
      calls.push(['serverLogs', input])
      return {
        ok: true,
        providerId: input.providerId,
        root: input.root,
        lines: Array.from({ length: 100 }, (_, index) => `line ${String(index + 1)}`),
      }
    },
    async serverAction(input) {
      calls.push(['serverAction', input])
      return { ok: true }
    },
  }
  return { service: { ...base, ...overrides }, calls }
}

/**
 * 跑一条命令。
 * @param rawInput - `/ide` 之后的输入。
 * @param options - 服务/Agent/信号覆盖。
 * @returns 命令结果。
 */
function run(rawInput, options = {}) {
  const { service, services = {}, agent = AGENT, signal = SIGNAL } = options
  const reader = makeReader(service === undefined ? services : { ...services, devtoolsLanguageAgent: service })
  return runIdeCommand({ rawInput, agent, signal, ctx: reader })
}

test('parses the /ide command grammar', () => {
  assert.deepEqual(parseIdeCommand(''), { ok: true, command: { kind: 'help' } })
  assert.deepEqual(parseIdeCommand('   '), { ok: true, command: { kind: 'help' } })
  assert.deepEqual(parseIdeCommand('help'), { ok: true, command: { kind: 'help' } })
  assert.deepEqual(parseIdeCommand(' status '), { ok: true, command: { kind: 'status' } })
  assert.deepEqual(parseIdeCommand('problems'), { ok: true, command: { kind: 'problems' } })
  assert.deepEqual(parseIdeCommand('problems src/App.java'), {
    ok: true,
    command: { kind: 'problems', path: 'src/App.java' },
  })
  assert.deepEqual(parseIdeCommand('problems "src/my file.ts"'), {
    ok: true,
    command: { kind: 'problems', path: 'src/my file.ts' },
  })
  assert.deepEqual(parseIdeCommand('problems src\\App.java'), {
    ok: true,
    command: { kind: 'problems', path: 'src\\App.java' },
  })
  assert.deepEqual(parseIdeCommand('lsp status'), { ok: true, command: { kind: 'lsp-status' } })
  assert.deepEqual(parseIdeCommand('lsp logs java:jdtls'), {
    ok: true,
    command: { kind: 'lsp-logs', providerId: 'java:jdtls', lines: 40 },
  })
  assert.deepEqual(parseIdeCommand('lsp logs java:jdtls 7'), {
    ok: true,
    command: { kind: 'lsp-logs', providerId: 'java:jdtls', lines: 7 },
  })
  assert.deepEqual(parseIdeCommand('lsp restart java:jdtls'), {
    ok: true,
    command: { kind: 'lsp-restart', providerId: 'java:jdtls' },
  })
  assert.deepEqual(parseIdeCommand('lsp stop java:jdtls'), {
    ok: true,
    command: { kind: 'lsp-stop', providerId: 'java:jdtls' },
  })
})

test('rejects malformed /ide input with readable errors', () => {
  const cases = [
    ['frobnicate', /Unknown \/ide subcommand "frobnicate"/],
    ['status extra', /Unexpected argument for \/ide status: extra/],
    ['problems a b', /Too many arguments for \/ide problems/],
    ['lsp', /Missing \/ide lsp subcommand/],
    ['lsp unknown', /Unknown \/ide lsp subcommand "unknown"/],
    ['lsp status extra', /Unexpected argument for \/ide lsp status: extra/],
    ['lsp logs', /Usage: \/ide lsp logs <providerId> \[lines\]/],
    ['lsp logs p 0', /between 1 and 200/],
    ['lsp logs p 201', /between 1 and 200/],
    ['lsp logs p abc', /between 1 and 200/],
    ['lsp logs p 1.5', /between 1 and 200/],
    ['lsp logs p 5 extra', /Too many arguments for \/ide lsp logs/],
    ['lsp restart', /Usage: \/ide lsp restart <providerId>/],
    ['lsp stop', /Usage: \/ide lsp stop <providerId>/],
    ['lsp restart p extra', /Too many arguments for \/ide lsp restart/],
    ['problems "open', /Unclosed quote/],
  ]
  for (const [rawInput, pattern] of cases) {
    const parsed = parseIdeCommand(rawInput)
    assert.equal(parsed.ok, false, rawInput)
    assert.match(parsed.message, pattern, rawInput)
  }
  assert.equal(IDE_LOG_LINES_MAX, 200)
})

test('/ide help and empty input return usage without reading services', async () => {
  for (const rawInput of ['', '   ', 'help']) {
    const lookups = []
    const reader = {
      get(name) {
        lookups.push(name)
        throw new Error('must not read services for help')
      },
    }
    const result = await runIdeCommand({ rawInput, agent: {}, signal: SIGNAL, ctx: reader })
    assert.equal(result.kind, 'success')
    assert.equal(result.text, IDE_HELP_TEXT)
    assert.deepEqual(lookups, [])
  }
  assert.match(IDE_HELP_TEXT, /\/ide problems \[path\]/)
  assert.match(IDE_HELP_TEXT, /\/ide lsp logs <providerId> \[lines\]/)
  assert.match(IDE_HELP_TEXT, /no model message is created/)
})

test('/ide status prefers workingDirectory.ensure and calls listServers with root + sessionId', async () => {
  const { service, calls } = fakeService()
  const ensureCalls = []
  const reader = makeReader({
    devtoolsLanguageAgent: service,
    workingDirectory: {
      async ensure(agent, signal) {
        ensureCalls.push([agent, signal])
        return '/workspace/ensured'
      },
    },
  })
  const result = await runIdeCommand({ rawInput: 'status', agent: AGENT, signal: SIGNAL, ctx: reader })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /^Workspace root: \/workspace\/ensured$/m)
  assert.match(result.text, /Language servers: 1/)
  assert.match(
    result.text,
    /- java:jdtls \[state=ready, healthy=yes, language=java, pid=4242\] root=\/workspace\/ensured/,
  )
  assert.equal(ensureCalls.length, 1)
  assert.equal(ensureCalls[0][0], AGENT)
  assert.equal(ensureCalls[0][1], SIGNAL)
  assert.deepEqual(calls, [['listServers', { root: '/workspace/ensured', sessionId: 'session-1' }]])
})

test('/ide lsp status shares listServers with /ide status', async () => {
  const { service, calls } = fakeService()
  const result = await run('lsp status', { service })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /- java:jdtls \[state=ready, healthy=yes/)
  assert.deepEqual(calls, [['listServers', { root: ROOT, sessionId: 'session-1' }]])
})

test('session root falls back to session.header.cwd when workingDirectory is absent or returns empty', async () => {
  for (const workingDirectory of [undefined, { ensure: async () => '' }]) {
    const { service, calls } = fakeService()
    const services = { devtoolsLanguageAgent: service }
    if (workingDirectory !== undefined) services.workingDirectory = workingDirectory
    const result = await runIdeCommand({
      rawInput: 'status',
      agent: AGENT,
      signal: SIGNAL,
      ctx: makeReader(services),
    })
    assert.equal(result.kind, 'success')
    assert.match(result.text, /^Workspace root: \/workspace\/project$/m)
    assert.deepEqual(calls[0], ['listServers', { root: ROOT, sessionId: 'session-1' }])
  }
})

test('root resolution failures and ensure throws become readable errors', async () => {
  const { service, calls } = fakeService()
  const throwing = await runIdeCommand({
    rawInput: 'status',
    agent: AGENT,
    signal: SIGNAL,
    ctx: makeReader({
      devtoolsLanguageAgent: service,
      workingDirectory: {
        async ensure() {
          throw new Error('directory missing')
        },
      },
    }),
  })
  assert.equal(throwing.kind, 'error')
  assert.match(throwing.text, /Could not resolve the current session workspace: directory missing/)
  assert.deepEqual(calls, [])

  const noCwd = await runIdeCommand({
    rawInput: 'status',
    agent: { session: { header: { id: 'session-2' } } },
    signal: SIGNAL,
    ctx: makeReader({ devtoolsLanguageAgent: service }),
  })
  assert.equal(noCwd.kind, 'error')
  assert.match(noCwd.text, /Could not resolve the current session workspace/)
  assert.deepEqual(calls, [])
})

test('/ide subcommands return a readable error when devtoolsLanguageAgent is missing', async () => {
  for (const rawInput of [
    'status',
    'problems',
    'lsp status',
    'lsp logs java:jdtls',
    'lsp restart java:jdtls',
    'lsp stop java:jdtls',
  ]) {
    const reader = makeReader({})
    const result = await runIdeCommand({ rawInput, agent: AGENT, signal: SIGNAL, ctx: reader })
    assert.equal(result.kind, 'error', rawInput)
    assert.equal(result.text, IDE_SERVICE_MISSING_MESSAGE, rawInput)
    assert.deepEqual(reader.lookups, ['devtoolsLanguageAgent'], rawInput)
  }

  const incomplete = await run('status', { services: { devtoolsLanguageAgent: {} } })
  assert.equal(incomplete.kind, 'error')
  assert.equal(incomplete.text, IDE_SERVICE_MISSING_MESSAGE)
})

test('/ide status reports listServers failures and thrown errors as errors', async () => {
  const denied = fakeService({
    listServers: () => ({ ok: false, message: 'root not allowed' }),
  })
  const result = await run('status', { service: denied.service })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Could not list language servers: root not allowed/)
  assert.match(result.text, /@zhangzhian\/dsh-ide-languages/)

  const thrown = fakeService({
    listServers: () => {
      throw new Error('boom')
    },
  })
  const thrownResult = await run('status', { service: thrown.service })
  assert.equal(thrownResult.kind, 'error')
  assert.match(thrownResult.text, /Could not list language servers: boom/)
})

test('/ide problems formats counts and the first diagnostics with 1-based positions', async () => {
  const { service, calls } = fakeService()
  const result = await run('problems', { service })
  assert.equal(result.kind, 'success')
  assert.match(
    result.text,
    /Diagnostics \(workspace\): 1 error, 1 warning, 0 info, 0 hints; 2 total across 2 files scanned \(1 with diagnostics\)\./,
  )
  assert.match(
    result.text,
    /1\. src\/App\.java:12:6 error: Cannot resolve symbol foo \(jdt java\(1\) java:jdtls\)/,
  )
  assert.match(result.text, /2\. src\/App\.java:1:1 warning: Unused import/)
  assert.deepEqual(calls[0], ['diagnostics', { root: ROOT, sessionId: 'session-1' }])
  assert.equal('path' in calls[0][1], false)
})

test('/ide problems validates and normalizes workspace-relative paths', async () => {
  {
    const { service, calls } = fakeService()
    const result = await run('problems ./src/../src/App.java', { service })
    assert.equal(result.kind, 'success')
    assert.deepEqual(calls[0], [
      'diagnostics',
      { root: ROOT, sessionId: 'session-1', path: 'src/App.java' },
    ])
  }
  {
    const { service, calls } = fakeService()
    const result = await run('problems .', { service })
    assert.equal(result.kind, 'success')
    assert.deepEqual(calls[0], ['diagnostics', { root: ROOT, sessionId: 'session-1' }])
  }
  {
    const { service, calls } = fakeService()
    const result = await run('problems "src/my file.ts"', { service })
    assert.equal(result.kind, 'success')
    assert.equal(calls[0][1].path, 'src/my file.ts')
  }
  for (const rawPath of [
    '/workspace/project/src/App.java',
    '../outside.txt',
    'src/../../outside.txt',
    'C:\\workspace\\project\\src\\App.java',
  ]) {
    const { service, calls } = fakeService()
    const result = await run(`problems ${rawPath}`, { service })
    assert.equal(result.kind, 'error', rawPath)
    assert.match(result.text, /workspace-relative|outside the workspace root/, rawPath)
    assert.deepEqual(calls, [], rawPath)
  }
})

test('/ide problems maps diagnostics failures to readable errors', async () => {
  const { service } = fakeService({
    diagnostics: async () => ({
      ok: false,
      failure: { code: 'PATH_NOT_FOUND', message: 'path "src/Missing.java" does not exist' },
    }),
  })
  const result = await run('problems src/Missing.java', { service })
  assert.equal(result.kind, 'error')
  assert.match(
    result.text,
    /Could not collect diagnostics \[PATH_NOT_FOUND\]: path "src\/Missing\.java" does not exist/,
  )
  assert.match(result.text, /\/ide lsp status/)
})

test('/ide problems bounds the shown diagnostics and reports truncation and skipped files', async () => {
  const diagnostics = Array.from({ length: 25 }, (_, index) => ({
    uri: 'file:///workspace/project/src/App.java',
    severity: 'error',
    message: `problem ${String(index + 1)}`,
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
  }))
  const { service } = fakeService({
    diagnostics: async () => ({
      ok: true,
      root: ROOT,
      scope: 'workspace',
      filesScanned: 3,
      filesWithDiagnostics: 1,
      counts: { error: 30, warning: 0, information: 0, hint: 0, total: 30 },
      diagnostics,
      truncated: true,
      skipped: ['no-provider-a', 'no-provider-b'],
    }),
  })
  const result = await run('problems', { service })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /20\. .*problem 20/)
  assert.doesNotMatch(result.text, /problem 21/)
  assert.match(result.text, /\.\.\. 5 more diagnostic\(s\) in this response were not shown/)
  assert.match(result.text, /\.\.\. 5 diagnostic\(s\) were omitted by the language service/)
  assert.match(result.text, /Note: the language service reported truncated results\./)
  assert.match(result.text, /Skipped: no-provider-a, no-provider-b/)
})

test('/ide problems clips long messages', async () => {
  const longMessage = 'x'.repeat(900)
  const { service } = fakeService({
    diagnostics: async () => ({
      ok: true,
      root: ROOT,
      scope: 'file',
      filesScanned: 1,
      filesWithDiagnostics: 1,
      counts: { error: 1, warning: 0, information: 0, hint: 0, total: 1 },
      diagnostics: [
        {
          uri: 'file:///workspace/project/src/App.java',
          severity: 'error',
          message: longMessage,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        },
      ],
      truncated: false,
    }),
  })
  const result = await run('problems', { service })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /…/)
  assert.equal(result.text.includes('x'.repeat(301)), false)
})

test('/ide lsp logs returns the tail with default, explicit, and maximum line counts', async () => {
  const { service, calls } = fakeService()
  const reader = makeReader({ devtoolsLanguageAgent: service })

  const def = await runIdeCommand({ rawInput: 'lsp logs java:jdtls', agent: AGENT, signal: SIGNAL, ctx: reader })
  assert.equal(def.kind, 'success')
  assert.match(def.text, /Logs for java:jdtls \(last 40 of 100 line\(s\)\):/)
  assert.match(def.text, /^line 61$/m)
  assert.match(def.text, /^line 100$/m)
  assert.doesNotMatch(def.text, /^line 60$/m)
  assert.match(
    def.text,
    /\.\.\. 60 earlier line\(s\) not shown\. Pass a larger line count \(max 200\) to see more of the tail\./,
  )
  assert.deepEqual(calls[0], [
    'serverLogs',
    { root: ROOT, sessionId: 'session-1', providerId: 'java:jdtls' },
  ])

  const five = await runIdeCommand({
    rawInput: 'lsp logs java:jdtls 5',
    agent: AGENT,
    signal: SIGNAL,
    ctx: reader,
  })
  assert.match(five.text, /Logs for java:jdtls \(last 5 of 100 line\(s\)\):/)
  assert.match(five.text, /^line 96$/m)
  assert.doesNotMatch(five.text, /^line 95$/m)
  assert.match(five.text, /\.\.\. 95 earlier line\(s\) not shown/)

  const all = await runIdeCommand({
    rawInput: 'lsp logs java:jdtls 200',
    agent: AGENT,
    signal: SIGNAL,
    ctx: reader,
  })
  assert.match(all.text, /Logs for java:jdtls \(last 100 of 100 line\(s\)\):/)
  assert.match(all.text, /^line 1$/m)
  assert.doesNotMatch(all.text, /earlier line\(s\) not shown/)
})

test('/ide lsp logs clips long lines and handles empty/error/throw results', async () => {
  const longLine = 'y'.repeat(800)
  let { service } = fakeService({
    serverLogs: (input) => ({ ok: true, providerId: input.providerId, lines: [longLine] }),
  })
  let result = await run('lsp logs java:jdtls', { service })
  assert.equal(result.kind, 'success')
  const rendered = result.text.split('\n').find((line) => line.startsWith('y'))
  assert.ok(rendered)
  assert.equal(rendered.length, IDE_MAX_LOG_LINE_CHARS)
  assert.ok(rendered.endsWith('…'))

  ;({ service } = fakeService({
    serverLogs: () => ({ ok: true, providerId: 'java:jdtls', lines: [] }),
  }))
  result = await run('lsp logs java:jdtls', { service })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /\(no log lines available\)/)

  ;({ service } = fakeService({
    serverLogs: () => ({ ok: false, message: 'provider "ghost" is not registered' }),
  }))
  result = await run('lsp logs ghost', { service })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Could not read language-server logs: provider "ghost" is not registered/)
  assert.match(result.text, /Check the provider id with \/ide lsp status/)

  ;({ service } = fakeService({
    serverLogs: () => {
      throw new Error('boom')
    },
  }))
  result = await run('lsp logs java:jdtls', { service })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Could not read language-server logs for "java:jdtls": boom/)
})

test('/ide lsp restart and stop call serverAction with the session root', async () => {
  const { service, calls } = fakeService()
  const reader = makeReader({ devtoolsLanguageAgent: service })
  const restarted = await runIdeCommand({
    rawInput: 'lsp restart java:jdtls',
    agent: AGENT,
    signal: SIGNAL,
    ctx: reader,
  })
  assert.equal(restarted.kind, 'success')
  assert.equal(
    restarted.text,
    'Restarted language server "java:jdtls" for workspace /workspace/project.',
  )
  assert.deepEqual(calls[0], [
    'serverAction',
    { root: ROOT, sessionId: 'session-1', action: 'restart', providerId: 'java:jdtls' },
  ])

  const stopped = await runIdeCommand({
    rawInput: 'lsp stop java:jdtls',
    agent: AGENT,
    signal: SIGNAL,
    ctx: reader,
  })
  assert.equal(stopped.kind, 'success')
  assert.equal(
    stopped.text,
    'Stopped language server "java:jdtls" for workspace /workspace/project.',
  )
  assert.deepEqual(calls[1], [
    'serverAction',
    { root: ROOT, sessionId: 'session-1', action: 'stop', providerId: 'java:jdtls' },
  ])
})

test('/ide lsp restart and stop return readable errors on failure and throws', async () => {
  let { service } = fakeService({
    serverAction: async () => ({ ok: false, message: 'provider "ghost" is not registered' }),
  })
  let result = await run('lsp restart ghost', { service })
  assert.equal(result.kind, 'error')
  assert.match(
    result.text,
    /Could not restart language server "ghost": provider "ghost" is not registered/,
  )
  assert.match(
    result.text,
    /Run \/ide lsp status to inspect the server, or \/ide lsp logs <providerId> for details\./,
  )

  ;({ service } = fakeService({
    serverAction: async () => {
      throw new Error('boom')
    },
  }))
  result = await run('lsp stop java:jdtls', { service })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Could not stop language server "java:jdtls": boom/)
})

test('/ide returns readable errors for malformed input without reading services', async () => {
  for (const rawInput of ['frobnicate', 'status extra', 'lsp logs p abc', 'problems "open']) {
    const reader = makeReader({})
    const result = await runIdeCommand({ rawInput, agent: AGENT, signal: SIGNAL, ctx: reader })
    assert.equal(result.kind, 'error', rawInput)
    assert.deepEqual(reader.lookups, [], rawInput)
  }
})

test('/ide returns a readable error when the request is already aborted', async () => {
  const controller = new AbortController()
  controller.abort()
  const reader = makeReader({})
  const result = await runIdeCommand({
    rawInput: 'status',
    agent: AGENT,
    signal: controller.signal,
    ctx: reader,
  })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /cancelled/)
  assert.deepEqual(reader.lookups, [])
})
