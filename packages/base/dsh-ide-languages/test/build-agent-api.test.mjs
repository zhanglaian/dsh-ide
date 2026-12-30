/**
 * Host 构建 Agent 服务（devtoolsBuildAgent）单元测试。
 *
 * 覆盖：
 * - modules：detect → projectModel、env 读取（runs.workspaceEnvironment 注入 / process.env
 *   回退）、按 path 标出所属单元、路径越界拒绝、无构建 provider、provider 失败、provider
 *   不支持 unitForFile、units / warnings 有界与 matched 单元保留；
 * - classpath：单单元自动选择、id / dir / name 匹配、歧义 / 未知 / 多单元未指定、path
 *   优先、path 未匹配、entries / systemEntries / warnings 裁剪、失败可读；
 * - compile：立即返回 buildId、后台完成 / 失败、抛错可读、取消（真实 AbortSignal）、
 *   适配器忽略 signal 时如实完成、跨会话 / 跨根 / 未知句柄拒绝、job 表上限与淘汰、
 *   dispose 中止 + 清空；
 * - 与真实 RoleGateway + fake build provider 的集成（detect / model / classpath /
 *   compile 成功与取消）。
 */
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const libBase = (() => {
  const raw = process.env.DSH_IDE_LANGUAGES_LIB
  if (raw === undefined || raw === '') return new URL('../lib/', import.meta.url).href
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  return `${pathToFileURL(raw.endsWith('/') ? raw : `${raw}/`).href}`
})()

const {
  createBuildAgentApi,
  DEFAULT_MAX_BUILD_JOBS,
  MAX_BUILD_UNITS,
  MAX_BUILD_WARNINGS,
  MAX_CLASSPATH_ENTRIES,
  MAX_CLASSPATH_SYSTEM_ENTRIES,
  MAX_COMPILE_OUTPUT_CHARS,
  MAX_COMPILE_INITIAL_LOG_CHARS,
  MAX_COMPILE_REASON_CHARS,
  MAX_COMPILE_DIAGNOSTICS,
  MAX_COMPILE_COMMAND_ARGS,
} = await import(`${libBase}host/build-agent-api.js`)
const { LanguagePlatform } = await import(`${libBase}host/kernel.js`)
const { RoleGateway } = await import(`${libBase}host/role-gateway.js`)

const ROOT = '/workspace/proj'
const SESSION = 'session-1'
const PROVIDER = 'fake-pack#build'

function makeUnit(id, dir = id, name = id) {
  return {
    id,
    dir,
    name,
    kind: 'module',
    sourceRoots: [dir],
    outputDirs: [`${dir}/target`],
    resourceDirs: [],
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flush() {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
}

async function waitForStatus(api, handle, wanted, attempts = 100) {
  for (let index = 0; index < attempts; index += 1) {
    const status = api.compileStatus(handle)
    if (!status.ok) return status
    if (status.status === wanted) return status
    await flush()
  }
  return api.compileStatus(handle)
}

function makeGateway(options = {}) {
  const state = {
    options,
    calls: [],
    units: options.units ?? [makeUnit('u1', 'app', 'App'), makeUnit('u2', 'lib', 'Lib')],
  }
  const gateway = {
    async buildDetect(request) {
      state.calls.push({ method: 'buildDetect', request })
      if (state.options.detect !== undefined) return await state.options.detect(request, state)
      return { providerId: PROVIDER, detected: true, issues: [] }
    },
    async buildProjectModel(providerId, request) {
      state.calls.push({ method: 'buildProjectModel', providerId, request })
      if (state.options.projectModel !== undefined) {
        return await state.options.projectModel(providerId, request, state)
      }
      return { units: state.units, warnings: state.options.warnings ?? [] }
    },
    async buildUnitForFile(providerId, request) {
      state.calls.push({ method: 'buildUnitForFile', providerId, request })
      if (state.options.unitForFile !== undefined) {
        return await state.options.unitForFile(providerId, request, state)
      }
      return state.units.find(
        (unit) => request.file.startsWith(`${unit.dir}/`) || (unit.dir === '' && request.file !== ''),
      )
    },
    async buildClasspath(providerId, request) {
      state.calls.push({ method: 'buildClasspath', providerId, request })
      if (state.options.classpath !== undefined) {
        return await state.options.classpath(providerId, request, state)
      }
      return { entries: ['/repo/lib/a.jar'], warnings: [] }
    },
    async buildCompile(providerId, request, callOptions) {
      state.calls.push({ method: 'buildCompile', providerId, request, signal: callOptions?.signal })
      if (state.options.compile !== undefined) {
        return await state.options.compile(providerId, request, callOptions, state)
      }
      return { ok: true, ms: 7 }
    },
  }
  return { gateway, state }
}

function makeApi(options = {}) {
  const { gateway, state } = makeGateway(options)
  const envInputs = []
  const { noGateway, env, now, maxJobs, ...rest } = options
  const api = createBuildAgentApi({
    gateway: () => {
      if (noGateway === true) return undefined
      if (typeof rest.gateway === 'function') return rest.gateway(gateway)
      return gateway
    },
    ...(env === undefined
      ? {}
      : {
          env: async (input) => {
            envInputs.push(input)
            if (typeof env === 'function') return await env(input)
            return env
          },
        }),
    ...(now === undefined ? {} : { now }),
    ...(maxJobs === undefined ? {} : { maxJobs }),
  })
  return { api, gateway, state, envInputs }
}

const baseInput = { root: ROOT, sessionId: SESSION }

// ───────────────────────────── 注册面 / modules ─────────────────────────────

test('build agent: modules detects provider, returns units + warnings and uses injected env', async () => {
  const warnings = [{ code: 'w1', message: 'project model warning' }]
  const { api, state, envInputs } = makeApi({
    env: { PATH: '/tool/bin', CUSTOM: '1' },
    warnings,
  })
  const result = await api.modules(baseInput)
  assert.deepEqual(result, {
    ok: true,
    providerId: PROVIDER,
    units: state.units,
    warnings,
    truncated: false,
    total: 2,
  })
  assert.deepEqual(envInputs, [{ root: ROOT, sessionId: SESSION }])
  const detectCall = state.calls.find((call) => call.method === 'buildDetect')
  assert.deepEqual(detectCall.request, {
    root: ROOT,
    platform: process.platform,
    env: { PATH: '/tool/bin', CUSTOM: '1' },
  })
  const modelCall = state.calls.find((call) => call.method === 'buildProjectModel')
  assert.equal(modelCall.providerId, PROVIDER)
  assert.deepEqual(modelCall.request, detectCall.request)
})

test('build agent: modules path marks the matched unit and keeps all units listed', async () => {
  const { api, state } = makeApi({ env: {} })
  const result = await api.modules({ ...baseInput, path: './lib/src/Main.fake' })
  assert.equal(result.ok, true)
  assert.equal(result.matchedUnitId, 'u2')
  assert.deepEqual(
    result.units.map((unit) => unit.id),
    ['u1', 'u2'],
  )
  const lookup = state.calls.find((call) => call.method === 'buildUnitForFile')
  assert.equal(lookup.request.file, 'lib/src/Main.fake')
  assert.equal(lookup.request.root, ROOT)
  assert.equal(lookup.providerId, PROVIDER)
})

test('build agent: modules rejects absolute, parent-traversal, drive, empty and root paths before gateway calls', async () => {
  for (const bad of ['/etc/passwd', '../secret', 'a/../../b', 'C:\\Windows\\x', '', '.']) {
    const { api, state } = makeApi({ env: {} })
    const result = await api.modules({ ...baseInput, path: bad })
    assert.equal(result.ok, false, `path ${JSON.stringify(bad)} must fail`)
    assert.equal(result.failure.code, 'invalid-path', JSON.stringify(result))
    assert.equal(state.calls.length, 0, `path ${JSON.stringify(bad)} must be rejected before gateway calls`)
  }
})

test('build agent: modules returns a readable failure when no build provider is detected', async () => {
  const { api, state } = makeApi({
    env: {},
    detect: () => ({ detected: false, issues: [{ code: 'none', message: 'no build files found' }] }),
  })
  const result = await api.modules(baseInput)
  assert.equal(result.ok, false)
  assert.equal(result.failure.code, 'no-build-provider')
  assert.match(result.failure.message, /no build provider is available/)
  assert.match(result.failure.message, /no build files found/)
  assert.equal(
    state.calls.some((call) => call.method === 'buildProjectModel'),
    false,
  )
})

test('build agent: modules surfaces provider errors and thrown ProviderFailure as readable failures', async () => {
  const thrown = makeApi({
    env: {},
    projectModel: () => {
      throw new Error('model exploded')
    },
  })
  const first = await thrown.api.modules(baseInput)
  assert.equal(first.ok, false)
  assert.equal(first.failure.code, 'provider-failed')
  assert.equal(first.failure.message, 'model exploded')
  assert.equal('stack' in first.failure, false)

  const providerFailure = makeApi({
    env: {},
    projectModel: () => {
      throw {
        name: 'ProviderError',
        failure: { providerId: PROVIDER, domain: 'execution', code: 'timeout', message: 'provider timed out' },
      }
    },
  })
  const second = await providerFailure.api.modules(baseInput)
  assert.deepEqual(second, { ok: false, failure: { code: 'timeout', message: 'provider timed out' } })
})

test('build agent: modules warns instead of failing when unitForFile is unsupported', async () => {
  const { api } = makeApi({
    env: {},
    unitForFile: () => {
      throw { failure: { domain: 'resolution', code: 'unsupported', message: 'no unitForFile' } }
    },
  })
  const result = await api.modules({ ...baseInput, path: 'app/src/Main.fake' })
  assert.equal(result.ok, true)
  assert.equal(result.matchedUnitId, undefined)
  assert.equal(result.units.length, 2)
  assert.equal(result.warnings.length, 1)
  assert.equal(result.warnings[0].code, 'unit-lookup-unsupported')
  assert.equal(result.truncated, false)
})

test('build agent: modules bounds units and warnings while keeping the matched unit visible', async () => {
  const units = Array.from({ length: MAX_BUILD_UNITS + 5 }, (_, index) =>
    makeUnit(`unit-${String(index)}`, `unit-${String(index)}`, `Unit ${String(index)}`),
  )
  const warnings = Array.from({ length: MAX_BUILD_WARNINGS + 10 }, (_, index) => ({
    code: `w${String(index)}`,
    message: `warning ${String(index)}`,
  }))
  const { api } = makeApi({ env: {}, units, warnings })
  const list = await api.modules(baseInput)
  assert.equal(list.ok, true)
  assert.equal(list.units.length, MAX_BUILD_UNITS)
  assert.equal(list.total, units.length)
  assert.equal(list.truncated, true)
  assert.equal(list.warnings.length, MAX_BUILD_WARNINGS)

  // 匹配单元在截断区之外（unit-204）：仍应出现在 units 列表中且 capped。
  const matched = await api.modules({
    ...baseInput,
    path: `unit-${String(MAX_BUILD_UNITS + 4)}/src/Main.fake`,
  })
  assert.equal(matched.ok, true)
  assert.equal(matched.matchedUnitId, `unit-${String(MAX_BUILD_UNITS + 4)}`)
  assert.equal(matched.units.length, MAX_BUILD_UNITS)
  assert.ok(matched.units.some((unit) => unit.id === matched.matchedUnitId))
  assert.equal(matched.truncated, true)
  assert.equal(matched.total, units.length)
})

// ───────────────────────────── classpath ─────────────────────────────

test('build agent: classpath auto-selects a single unit and resolves unit by id, dir or unique name', async () => {
  const single = makeApi({ env: {}, units: [makeUnit('only', 'app', 'Only')] })
  const auto = await single.api.classpath(baseInput)
  assert.equal(auto.ok, true)
  assert.deepEqual(auto.unit, { id: 'only', name: 'Only', dir: 'app' })
  assert.deepEqual(auto.entries, ['/repo/lib/a.jar'])
  assert.equal(auto.total, 1)
  assert.equal(auto.truncated, false)
  const classpathCall = single.state.calls.find((call) => call.method === 'buildClasspath')
  assert.equal(classpathCall.request.unit.id, 'only')

  const multi = makeApi({ env: {} })
  const byId = await multi.api.classpath({ ...baseInput, unit: 'u2' })
  assert.equal(byId.ok, true)
  assert.equal(byId.unit.id, 'u2')

  const byDir = await multi.api.classpath({ ...baseInput, unit: 'lib/' })
  assert.equal(byDir.ok, true)
  assert.equal(byDir.unit.id, 'u2')

  const byName = await multi.api.classpath({ ...baseInput, unit: 'App' })
  assert.equal(byName.ok, true)
  assert.equal(byName.unit.id, 'u1')
})

test('build agent: classpath reports ambiguous, unknown and unspecified multi-unit selections readably', async () => {
  const { api } = makeApi({
    env: {},
    units: [makeUnit('a1', 'a', 'Same'), makeUnit('a2', 'b', 'Same'), makeUnit('a3', 'c', 'Other')],
  })
  const ambiguous = await api.classpath({ ...baseInput, unit: 'Same' })
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.failure.code, 'ambiguous-unit')
  assert.match(ambiguous.failure.message, /a1/)
  assert.match(ambiguous.failure.message, /a2/)

  const unknown = await api.classpath({ ...baseInput, unit: 'missing' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.failure.code, 'unit-not-found')
  assert.match(unknown.failure.message, /a1/)

  const unspecified = await api.classpath(baseInput)
  assert.equal(unspecified.ok, false)
  assert.equal(unspecified.failure.code, 'unit-required')
  assert.match(unspecified.failure.message, /3 build units/)

  const noUnits = makeApi({ env: {}, units: [] })
  const empty = await noUnits.api.classpath(baseInput)
  assert.equal(empty.ok, false)
  assert.equal(empty.failure.code, 'no-build-units')
})

test('build agent: classpath path takes precedence over unit and resolves via buildUnitForFile', async () => {
  const { api, state } = makeApi({ env: {} })
  const result = await api.classpath({ ...baseInput, unit: 'u1', path: 'lib/src/Main.fake' })
  assert.equal(result.ok, true)
  assert.equal(result.unit.id, 'u2')
  const lookup = state.calls.find((call) => call.method === 'buildUnitForFile')
  assert.equal(lookup.request.file, 'lib/src/Main.fake')
  assert.equal(
    state.calls.some((call) => call.method === 'buildProjectModel'),
    false,
    'path lookup does not need the project model',
  )

  const unmatched = makeApi({
    env: {},
    unitForFile: () => undefined,
  })
  const noMatch = await unmatched.api.classpath({ ...baseInput, path: 'unknown/file.fake' })
  assert.equal(noMatch.ok, false)
  assert.equal(noMatch.failure.code, 'unit-not-found')

  const badPath = await api.classpath({ ...baseInput, path: '/etc/passwd' })
  assert.equal(badPath.ok, false)
  assert.equal(badPath.failure.code, 'invalid-path')
})

test('build agent: classpath bounds entries, systemEntries and warnings with totals', async () => {
  const entries = Array.from({ length: MAX_CLASSPATH_ENTRIES + 50 }, (_, index) => `/repo/e/${String(index)}.jar`)
  const systemEntries = Array.from(
    { length: MAX_CLASSPATH_SYSTEM_ENTRIES + 30 },
    (_, index) => `/sys/s${String(index)}.jar`,
  )
  const warnings = Array.from({ length: MAX_BUILD_WARNINGS + 10 }, (_, index) => ({
    code: `cw${String(index)}`,
    message: `classpath warning ${String(index)}`,
  }))
  const { api } = makeApi({
    env: {},
    units: [makeUnit('only', 'app', 'Only')],
    classpath: () => ({ entries, systemEntries, warnings }),
  })
  const result = await api.classpath(baseInput)
  assert.equal(result.ok, true)
  assert.equal(result.entries.length, MAX_CLASSPATH_ENTRIES)
  assert.equal(result.total, entries.length)
  assert.equal(result.systemEntries.length, MAX_CLASSPATH_SYSTEM_ENTRIES)
  assert.equal(result.systemTotal, systemEntries.length)
  assert.equal(result.warnings.length, MAX_BUILD_WARNINGS)
  assert.equal(result.truncated, true)
})

test('build agent: classpath surfaces provider failures and missing gateway support', async () => {
  const failed = makeApi({
    env: {},
    units: [makeUnit('only', 'app', 'Only')],
    classpath: () => {
      throw { failure: { domain: 'execution', code: 'unsupported', message: 'classpath is not supported' } }
    },
  })
  const failure = await failed.api.classpath(baseInput)
  assert.deepEqual(failure, { ok: false, failure: { code: 'unsupported', message: 'classpath is not supported' } })

  const noMethod = makeApi({
    env: {},
    units: [makeUnit('only', 'app', 'Only')],
    gateway: (gateway) => {
      const { buildClasspath: _omit, ...rest } = gateway
      return rest
    },
  })
  const unsupported = await noMethod.api.classpath(baseInput)
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.failure.code, 'unsupported')
})

// ───────────────────────────── compile / status / cancel ─────────────────────────────

test('build agent: compile returns immediately with a running buildId and finishes in the background', async () => {
  const gate = deferred()
  let compileStarted = 0
  const { api, state } = makeApi({
    env: {},
    compile: () => {
      compileStarted += 1
      return gate.promise
    },
  })
  const started = await api.compile({ ...baseInput, unit: 'u2' })
  assert.equal(started.ok, true)
  assert.match(started.buildId, /^build-/)
  assert.equal(started.providerId, PROVIDER)
  assert.deepEqual(started.unit, { id: 'u2', name: 'Lib', dir: 'lib' })
  assert.equal(started.status, 'running')
  assert.equal(compileStarted, 1, 'buildCompile must be called once in the background')

  const handle = { sessionId: SESSION, root: ROOT, buildId: started.buildId }
  const running = api.compileStatus(handle)
  assert.deepEqual(running, {
    ok: true,
    buildId: started.buildId,
    providerId: PROVIDER,
    unit: { id: 'u2', name: 'Lib', dir: 'lib' },
    status: 'running',
  })

  gate.resolve({ ok: true, ms: 12, output: 'build succeeded' })
  const settled = await waitForStatus(api, handle, 'done')
  assert.equal(settled.ok, true)
  assert.equal(settled.status, 'done')
  assert.deepEqual(settled.result, { ok: true, ms: 12, output: 'build succeeded', truncated: false })
  const signal = state.calls.find((call) => call.method === 'buildCompile').signal
  assert.equal(signal instanceof AbortSignal, true)
})

test('build agent: compile maps ok:false to failed and preserves diagnostics/command facts', async () => {
  const diagnostic = {
    uri: 'app/src/Main.fake',
    range: { start: { line: 1, character: 2 }, end: { line: 1, character: 3 } },
    severity: 'error',
    message: 'type mismatch',
    code: 'E1',
    source: 'fake',
    related: [{ uri: 'ignored' }],
    tags: [1],
  }
  const { api } = makeApi({
    env: {},
    units: [makeUnit('only', 'app', 'Only')],
    compile: () => ({
      ok: false,
      ms: 5,
      reason: 'compile error',
      output: 'ERR',
      initialLog: 'LOG',
      diagnostics: [diagnostic],
      command: { label: 'build', argv: ['tool', '-x'], exitCode: 1 },
    }),
  })
  const started = await api.compile(baseInput)
  assert.equal(started.ok, true)
  const handle = { sessionId: SESSION, root: ROOT, buildId: started.buildId }
  const settled = await waitForStatus(api, handle, 'failed')
  assert.equal(settled.status, 'failed')
  assert.equal(settled.result.ok, false)
  assert.equal(settled.result.ms, 5)
  assert.equal(settled.result.reason, 'compile error')
  assert.equal(settled.result.output, 'ERR')
  assert.equal(settled.result.initialLog, 'LOG')
  assert.deepEqual(settled.result.command, { label: 'build', argv: ['tool', '-x'], exitCode: 1 })
  assert.deepEqual(settled.result.diagnostics, [
    {
      uri: 'app/src/Main.fake',
      range: { start: { line: 1, character: 2 }, end: { line: 1, character: 3 } },
      severity: 'error',
      message: 'type mismatch',
      code: 'E1',
      source: 'fake',
    },
  ])
  assert.equal(settled.result.truncated, false)
})

test('build agent: compile thrown errors become failed status with readable reason (no stack)', async () => {
  let tick = 0
  const { api } = makeApi({
    env: {},
    units: [makeUnit('only', 'app', 'Only')],
    now: () => {
      tick += 1
      return 1000 + tick * 10
    },
    compile: () => {
      throw new Error('compiler crashed')
    },
  })
  const started = await api.compile(baseInput)
  assert.equal(started.ok, true)
  const handle = { sessionId: SESSION, root: ROOT, buildId: started.buildId }
  const settled = await waitForStatus(api, handle, 'failed')
  assert.equal(settled.status, 'failed')
  assert.equal(settled.result.ok, false)
  assert.equal(settled.result.reason, 'compiler crashed')
  assert.equal(typeof settled.result.ms, 'number')
  assert.equal('stack' in settled.result, false)
  assert.doesNotMatch(JSON.stringify(settled.result), /at .*build-agent-api/)

  const withLogTail = makeApi({
    env: {},
    units: [makeUnit('only', 'app', 'Only')],
    compile: () => {
      throw {
        failure: {
          providerId: PROVIDER,
          domain: 'execution',
          code: 'provider-failed',
          message: 'provider failed',
          logTail: 'tail of provider log',
        },
      }
    },
  })
  const started2 = await withLogTail.api.compile(baseInput)
  const settled2 = await waitForStatus(
    withLogTail.api,
    { sessionId: SESSION, root: ROOT, buildId: started2.buildId },
    'failed',
  )
  assert.equal(settled2.result.reason, 'provider failed')
  assert.equal(settled2.result.initialLog, 'tail of provider log')
})

test('build agent: compile bounds output, initialLog, diagnostics and command argv', async () => {
  const big = 'x'.repeat(MAX_COMPILE_OUTPUT_CHARS + 100)
  const bigLog = 'y'.repeat(MAX_COMPILE_INITIAL_LOG_CHARS + 100)
  const diagnostics = Array.from({ length: MAX_COMPILE_DIAGNOSTICS + 5 }, (_, index) => ({
    uri: `f${String(index)}.fake`,
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    severity: 'error',
    message: `m${String(index)}`,
  }))
  const argv = Array.from({ length: MAX_COMPILE_COMMAND_ARGS + 10 }, (_, index) => `arg-${String(index)}`)
  const { api } = makeApi({
    env: {},
    units: [makeUnit('only', 'app', 'Only')],
    compile: () => ({
      ok: true,
      ms: 1,
      output: big,
      initialLog: bigLog,
      reason: 'r'.repeat(MAX_COMPILE_REASON_CHARS + 5),
      diagnostics,
      command: { label: 'cmd', argv },
    }),
  })
  const started = await api.compile(baseInput)
  const settled = await waitForStatus(api, { sessionId: SESSION, root: ROOT, buildId: started.buildId }, 'done')
  assert.equal(settled.status, 'done')
  assert.equal(settled.result.output.length, MAX_COMPILE_OUTPUT_CHARS)
  assert.equal(settled.result.output, big.slice(big.length - MAX_COMPILE_OUTPUT_CHARS))
  assert.equal(settled.result.initialLog.length, MAX_COMPILE_INITIAL_LOG_CHARS)
  assert.equal(settled.result.initialLog, bigLog.slice(bigLog.length - MAX_COMPILE_INITIAL_LOG_CHARS))
  assert.equal(settled.result.diagnostics.length, MAX_COMPILE_DIAGNOSTICS)
  assert.equal(settled.result.command.argv.length, MAX_COMPILE_COMMAND_ARGS)
  assert.equal(settled.result.truncated, true)
  assert.deepEqual(
    [...settled.result.truncatedFields].sort(),
    ['command', 'diagnostics', 'initialLog', 'output', 'reason'].sort(),
  )
})

test('build agent: compile cancel aborts through the signal and reports cancelled status', async () => {
  let observedSignal
  let observedReject
  const { api } = makeApi({
    env: {},
    units: [makeUnit('only', 'app', 'Only')],
    compile: (_providerId, _request, callOptions) => {
      observedSignal = callOptions.signal
      return new Promise((_resolve, reject) => {
        observedReject = reject
        callOptions.signal.addEventListener('abort', () => {
          reject({
            failure: {
              providerId: PROVIDER,
              domain: 'execution',
              code: 'cancelled',
              message: 'build was cancelled',
            },
          })
        })
      })
    },
  })
  const started = await api.compile(baseInput)
  assert.equal(started.ok, true)
  const handle = { sessionId: SESSION, root: ROOT, buildId: started.buildId }
  assert.equal(api.compileCancel(handle).cancelled, true)
  assert.equal(observedSignal.aborted, true)
  const settled = await waitForStatus(api, handle, 'cancelled')
  assert.equal(settled.status, 'cancelled')
  assert.equal(settled.result.ok, false)
  assert.equal(settled.result.reason, 'build was cancelled')
  // 已经取消的 job 再取消：不报成功。
  assert.deepEqual(api.compileCancel(handle), { ok: true, cancelled: false })
  // 已完成 / 失败的 job 取消：cancelled:false。
  const done = makeApi({ env: {}, units: [makeUnit('only', 'app', 'Only')] })
  const doneStart = await done.api.compile(baseInput)
  const doneHandle = { sessionId: SESSION, root: ROOT, buildId: doneStart.buildId }
  await waitForStatus(done.api, doneHandle, 'done')
  assert.deepEqual(done.api.compileCancel(doneHandle), { ok: true, cancelled: false })
  assert.equal(typeof observedReject, 'function')
})

test('build agent: cancel does not pretend success when the adapter ignores the signal', async () => {
  const gate = deferred()
  const { api } = makeApi({
    env: {},
    units: [makeUnit('only', 'app', 'Only')],
    compile: () => gate.promise,
  })
  const started = await api.compile(baseInput)
  const handle = { sessionId: SESSION, root: ROOT, buildId: started.buildId }
  assert.deepEqual(api.compileCancel(handle), { ok: true, cancelled: true })
  const still = api.compileStatus(handle)
  assert.equal(still.status, 'running')
  gate.resolve({ ok: true, ms: 3 })
  const settled = await waitForStatus(api, handle, 'done')
  assert.equal(settled.status, 'done')
  assert.equal(settled.result.ok, true)
})

test('build agent: status/cancel isolate handles by sessionId + root and reject unknown buildIds', async () => {
  const { api } = makeApi({ env: {}, units: [makeUnit('only', 'app', 'Only')] })
  const started = await api.compile(baseInput)
  assert.equal(started.ok, true)
  const handle = { sessionId: SESSION, root: ROOT, buildId: started.buildId }

  const crossSession = api.compileStatus({ sessionId: 'session-2', root: ROOT, buildId: started.buildId })
  assert.equal(crossSession.ok, false)
  assert.equal(crossSession.failure.code, 'not-found')
  const crossRoot = api.compileStatus({ sessionId: SESSION, root: '/workspace/other', buildId: started.buildId })
  assert.equal(crossRoot.ok, false)
  assert.equal(crossRoot.failure.code, 'not-found')
  const crossCancel = api.compileCancel({ sessionId: 'session-2', root: ROOT, buildId: started.buildId })
  assert.equal(crossCancel.ok, false)
  assert.equal(crossCancel.failure.code, 'not-found')
  const unknown = api.compileStatus({ sessionId: SESSION, root: ROOT, buildId: 'build-unknown' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.failure.code, 'not-found')

  for (const bad of [null, 'x', 42, [], {}]) {
    const status = api.compileStatus(bad)
    assert.equal(status.ok, false)
    assert.equal(status.failure.code, 'invalid-request')
    const cancel = api.compileCancel(bad)
    assert.equal(cancel.ok, false)
    assert.equal(cancel.failure.code, 'invalid-request')
  }
  assert.equal(api.compileStatus({ sessionId: SESSION, root: ROOT, buildId: '' }).failure.code, 'invalid-request')
  assert.equal(api.compileStatus({ sessionId: 1, root: ROOT, buildId: 'b' }).failure.code, 'invalid-request')
  // 同一 buildId 在另一个会话中不可见（即使数值相同也不存在）。
  const other = api.compileStatus({ sessionId: 'session-2', root: ROOT, buildId: started.buildId })
  assert.equal(other.ok, false)
  // 原句柄仍然可用。
  assert.equal(api.compileStatus(handle).ok, true)
})

test('build agent: job table is bounded per session+root, evicts finished jobs and rejects when all slots run', async () => {
  const gates = []
  const { api } = makeApi({
    env: {},
    units: [makeUnit('only', 'app', 'Only')],
    maxJobs: 2,
    compile: () => {
      const gate = deferred()
      gates.push(gate)
      return gate.promise
    },
  })
  const first = await api.compile(baseInput)
  const second = await api.compile(baseInput)
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  const third = await api.compile(baseInput)
  assert.equal(third.ok, false)
  assert.equal(third.failure.code, 'busy')
  assert.match(third.failure.message, /limit 2/)

  const h1 = { sessionId: SESSION, root: ROOT, buildId: first.buildId }
  const h2 = { sessionId: SESSION, root: ROOT, buildId: second.buildId }
  gates[0].resolve({ ok: true, ms: 1 })
  await waitForStatus(api, h1, 'done')
  const fourth = await api.compile(baseInput)
  assert.equal(fourth.ok, true, 'finished job should be evicted to make room')
  assert.equal(api.compileStatus(h1).ok, false, 'evicted finished job is no longer addressable')
  assert.equal(api.compileStatus(h2).ok, true)
  const h4 = { sessionId: SESSION, root: ROOT, buildId: fourth.buildId }

  gates[1].resolve({ ok: true, ms: 1 })
  gates[2].resolve({ ok: true, ms: 1 })
  await waitForStatus(api, h2, 'done')
  await waitForStatus(api, h4, 'done')
  const fifth = await api.compile(baseInput)
  assert.equal(fifth.ok, true)
  assert.equal(api.compileStatus(h2).ok, false, 'oldest finished job is evicted first')
  assert.equal(api.compileStatus(h4).ok, true)

  // 另一个 (sessionId, root) 作用域有独立配额。
  const otherScope = await api.compile({ root: ROOT, sessionId: 'session-2' })
  assert.equal(otherScope.ok, true)
})

test('build agent: dispose aborts running jobs and clears handles', async () => {
  let signal
  const { api } = makeApi({
    env: {},
    units: [makeUnit('only', 'app', 'Only')],
    compile: (_providerId, _request, callOptions) => {
      signal = callOptions.signal
      return new Promise(() => {})
    },
  })
  const started = await api.compile(baseInput)
  assert.equal(started.ok, true)
  const handle = { sessionId: SESSION, root: ROOT, buildId: started.buildId }
  api.dispose()
  assert.equal(signal.aborted, true)
  assert.equal(api.compileStatus(handle).ok, false)
  assert.equal(api.compileCancel(handle).ok, false)
})

// ───────────────────────────── 环境 / 输入 / 网关 ─────────────────────────────

test('build agent: environment falls back to a process.env string snapshot when runs env is absent, undefined or throws', async () => {
  const key = 'DSH_BUILD_AGENT_TEST_ENV'
  const previous = process.env[key]
  process.env[key] = 'present'
  try {
    const fallback = makeApi({})
    await fallback.api.modules(baseInput)
    const request = fallback.state.calls.find((call) => call.method === 'buildDetect').request
    assert.equal(request.env[key], 'present')
    assert.ok(Object.values(request.env).every((value) => typeof value === 'string'))

    const empty = makeApi({ env: () => undefined })
    await empty.api.modules(baseInput)
    const emptyRequest = empty.state.calls.find((call) => call.method === 'buildDetect').request
    assert.equal(emptyRequest.env[key], 'present')

    const broken = makeApi({
      env: () => {
        throw new Error('runs is down')
      },
    })
    const result = await broken.api.modules(baseInput)
    assert.equal(result.ok, true)
    const brokenRequest = broken.state.calls.find((call) => call.method === 'buildDetect').request
    assert.equal(brokenRequest.env[key], 'present')

    const filtered = makeApi({ env: { PATH: '/only/strings', BAD: 123 } })
    await filtered.api.modules(baseInput)
    const filteredRequest = filtered.state.calls.find((call) => call.method === 'buildDetect').request
    assert.deepEqual(filteredRequest.env, { PATH: '/only/strings' })

    const noSession = makeApi({ env: {} })
    await noSession.api.modules({ root: ROOT })
    assert.deepEqual(noSession.envInputs, [{ root: ROOT }])
  } finally {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  }
})

test('build agent: invalid input and missing/throwing gateway return readable failures without throwing', async () => {
  const { api } = makeApi({ env: {} })
  const cases = [
    [api.modules(null), 'invalid-request'],
    [api.modules({}), 'invalid-root'],
    [api.modules({ root: '   ' }), 'invalid-root'],
    [api.modules({ root: ROOT, sessionId: 5 }), 'invalid-request'],
    [api.modules({ root: ROOT, path: 5 }), 'invalid-path'],
    [api.classpath(null), 'invalid-request'],
    [api.classpath({ root: ROOT, unit: '' }), 'invalid-request'],
    [api.classpath({ root: ROOT, path: '../x' }), 'invalid-path'],
    [api.compile(null), 'invalid-request'],
    [api.compile({ root: ROOT, unit: '  ' }), 'invalid-request'],
  ]
  for (const [pending, code] of cases) {
    const result = await pending
    assert.equal(result.ok, false)
    assert.equal(result.failure.code, code)
  }

  const noGateway = makeApi({ noGateway: true })
  assert.equal((await noGateway.api.modules(baseInput)).failure.code, 'unsupported')
  assert.equal((await noGateway.api.classpath(baseInput)).failure.code, 'unsupported')
  assert.equal((await noGateway.api.compile(baseInput)).failure.code, 'unsupported')

  const throwing = makeApi({
    env: {},
    detect: () => {
      throw new Error('detect exploded')
    },
  })
  const failed = await throwing.api.modules(baseInput)
  assert.equal(failed.ok, false)
  assert.equal(failed.failure.code, 'provider-failed')
  assert.equal(failed.failure.message, 'detect exploded')
})

// ───────────────────────────── 真实 RoleGateway 集成 ─────────────────────────────

function roleDescriptor({ id, role, capabilities }) {
  return { id, role, name: id, scope: 'workspace', capabilities }
}

test('build agent + real RoleGateway: detect/model/classpath/compile and AbortSignal cancellation', async () => {
  const platform = new LanguagePlatform()
  const units = [makeUnit('fast', 'fast', 'Fast'), makeUnit('slow', 'slow', 'Slow')]
  const descriptor = roleDescriptor({
    id: PROVIDER,
    role: 'build',
    capabilities: ['detect', 'projectModel', 'classpath', 'compile'],
  })
  const calls = []
  let slowSignal
  platform.registerProvider({
    descriptor,
    implementation: {
      ...descriptor,
      async detect(request) {
        calls.push({ method: 'detect', request })
        return true
      },
      async projectModel(request) {
        calls.push({ method: 'projectModel', request })
        return { units, warnings: [] }
      },
      async unitForFile(request) {
        calls.push({ method: 'unitForFile', request })
        return units.find((unit) => request.file.startsWith(`${unit.dir}/`))
      },
      async classpath(request) {
        calls.push({ method: 'classpath', request })
        return { entries: ['/repo/lib/a.jar'], warnings: [] }
      },
      async compile(request, ctx) {
        calls.push({ method: 'compile', request, providerId: ctx.providerId })
        if (request.unit.id === 'slow') {
          slowSignal = ctx.signal
          // 适配器忽略 signal：调用方仍应通过 RoleGateway 的取消竞速拿到 cancelled。
          return await new Promise(() => {})
        }
        return { ok: true, ms: 4 }
      },
    },
  })
  const logs = []
  const gateway = new RoleGateway(platform, { log: (providerId, level, message) => logs.push(`${providerId}:${level}:${message}`) })
  const envInputs = []
  const api = createBuildAgentApi({
    gateway: () => gateway,
    env: async (input) => {
      envInputs.push(input)
      return { PATH: '/role/gateway/bin' }
    },
  })
  try {
    const modules = await api.modules(baseInput)
    assert.equal(modules.ok, true, JSON.stringify(modules))
    assert.equal(modules.providerId, PROVIDER)
    assert.deepEqual(
      modules.units.map((unit) => unit.id),
      ['fast', 'slow'],
    )
    assert.deepEqual(envInputs[0], baseInput)

    const classpath = await api.classpath({ ...baseInput, unit: 'slow' })
    assert.equal(classpath.ok, true)
    assert.equal(classpath.unit.id, 'slow')
    assert.deepEqual(classpath.entries, ['/repo/lib/a.jar'])

    const fast = await api.compile({ ...baseInput, path: 'fast/src/Main.fake' })
    assert.equal(fast.ok, true)
    const fastHandle = { sessionId: SESSION, root: ROOT, buildId: fast.buildId }
    const fastStatus = await waitForStatus(api, fastHandle, 'done')
    assert.equal(fastStatus.status, 'done')
    assert.equal(fastStatus.result.ok, true)
    assert.equal(fastStatus.result.ms, 4)

    const slow = await api.compile({ ...baseInput, unit: 'slow' })
    assert.equal(slow.ok, true)
    const slowHandle = { sessionId: SESSION, root: ROOT, buildId: slow.buildId }
    assert.equal(api.compileStatus(slowHandle).status, 'running')
    assert.deepEqual(api.compileCancel(slowHandle), { ok: true, cancelled: true })
    assert.equal(slowSignal.aborted, true)
    const cancelled = await waitForStatus(api, slowHandle, 'cancelled')
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(cancelled.result.ok, false)

    const detectCall = calls.find((call) => call.method === 'detect')
    assert.equal(detectCall.request.root, ROOT)
    assert.equal(detectCall.request.platform, process.platform)
    assert.deepEqual(detectCall.request.env, { PATH: '/role/gateway/bin' })
  } finally {
    api.dispose()
    platform.dispose()
  }
})
