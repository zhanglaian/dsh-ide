/**
 * 构建 Agent 工具（5 个 ide_build_*）单元测试。
 *
 * 覆盖：真实 DSH `defineTool` 注册（名称 / 参数与输出 schema / 只读并发标记 / 英文
 * 描述）、每个工具对 `devtoolsBuildAgent` 的调用形状、路径越界拒绝、异步编译句柄的
 * 返回与渲染（下一步提示）、status / cancel 的会话作用域与可读失败、异常不外抛、
 * 无 tools 服务安静降级、卸载清理，以及 Cordis `apply` 接线提供 devtoolsBuildAgent。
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

const { registerBuildTools } = await import(`${libBase}host/build-tools.js`)
const plugin = await import(`${libBase}index.js`)

const TOOL_NAMES = [
  'ide_build_cancel',
  'ide_build_classpath',
  'ide_build_compile',
  'ide_build_modules',
  'ide_build_status',
]
const READ_ONLY = ['ide_build_classpath', 'ide_build_modules', 'ide_build_status']

const ROOT = '/workspace/proj'
const SESSION = 'session-1'

function makeExec(root = ROOT, sessionId = SESSION) {
  return {
    agent: { session: { header: { id: sessionId, cwd: root } } },
    signal: new AbortController().signal,
  }
}

function captureTools() {
  const registered = new Map()
  const ctx = {
    tools: {
      register(tool) {
        registered.set(tool.name, tool)
        return () => {
          registered.delete(tool.name)
        }
      },
    },
  }
  return { ctx, registered }
}

const UNIT = { id: 'u1', name: 'App', dir: 'app' }
const UNITS = [
  {
    id: 'u1',
    name: 'App',
    dir: 'app',
    kind: 'module',
    sourceRoots: ['app/src'],
    outputDirs: ['app/target'],
    resourceDirs: [],
  },
  {
    id: 'u2',
    name: 'Lib',
    dir: 'lib',
    kind: 'module',
    sourceRoots: ['lib/src'],
    outputDirs: ['lib/target'],
    resourceDirs: [],
  },
]

function fakeBuildApi(overrides = {}) {
  const calls = []
  const api = {
    async modules(input) {
      calls.push({ method: 'modules', input })
      if (overrides.modules !== undefined) return await overrides.modules(input)
      return { ok: true, providerId: 'fake#build', units: UNITS, warnings: [], truncated: false, total: 2 }
    },
    async classpath(input) {
      calls.push({ method: 'classpath', input })
      if (overrides.classpath !== undefined) return await overrides.classpath(input)
      return {
        ok: true,
        providerId: 'fake#build',
        unit: UNIT,
        entries: ['/repo/lib/a.jar'],
        warnings: [],
        truncated: false,
        total: 1,
      }
    },
    async compile(input) {
      calls.push({ method: 'compile', input })
      if (overrides.compile !== undefined) return await overrides.compile(input)
      return { ok: true, buildId: 'build-1', providerId: 'fake#build', unit: UNIT, status: 'running' }
    },
    compileStatus(input) {
      calls.push({ method: 'compileStatus', input })
      if (overrides.compileStatus !== undefined) return overrides.compileStatus(input)
      return {
        ok: true,
        buildId: input.buildId,
        providerId: 'fake#build',
        unit: UNIT,
        status: 'done',
        result: { ok: true, ms: 9, output: 'compiled', truncated: false },
      }
    },
    compileCancel(input) {
      calls.push({ method: 'compileCancel', input })
      if (overrides.compileCancel !== undefined) return overrides.compileCancel(input)
      return { ok: true, cancelled: true }
    },
  }
  return { api, calls }
}

function setup(overrides = {}) {
  const { api, calls } = fakeBuildApi(overrides)
  const { ctx, registered } = captureTools()
  registerBuildTools(ctx, api)
  return { api, calls, tools: registered }
}

function renderText(tool, args, value) {
  const blocks = tool.output.render(args, value)
  assert.equal(Array.isArray(blocks), true)
  assert.equal(blocks[0].type, 'text')
  return blocks[0].text
}

// ───────────────────────────── 注册面 ─────────────────────────────

test('registerBuildTools registers 5 ide_build_* tools through real defineTool with strict DSL schemas', () => {
  const { tools } = setup()
  assert.deepEqual([...tools.keys()].sort(), TOOL_NAMES)
  for (const name of TOOL_NAMES) {
    const tool = tools.get(name)
    assert.equal(tool.name, name)
    assert.equal(typeof tool.description, 'string')
    assert.match(tool.description, /[A-Za-z]/)
    assert.equal(/[\u4e00-\u9fff]/u.test(tool.description), false, `${name} description must be English`)
    assert.equal(/maven|gradle|java|python/i.test(tool.description), false, `${name} must stay build-tool neutral`)
    assert.equal(typeof tool.parameters, 'object')
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.output, 'object')
    assert.equal(tool.output.schema.type, 'object')
    assert.equal(tool.output.schema.additionalProperties, false, `${name} output must be closed`)
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(typeof tool.execute, 'function')
    assert.ok(tool.output.schema.required.includes('ok'), `${name} output must require ok`)
  }

  // 只读工具 isConcurrencySafe=true；compile / cancel 是执行 / 变更类，不设该标记。
  assert.equal(tools.get('ide_build_modules').isConcurrencySafe({}), true)
  assert.equal(tools.get('ide_build_classpath').isConcurrencySafe({}), true)
  assert.equal(tools.get('ide_build_status').isConcurrencySafe({ buildId: 'build-1' }), true)
  assert.equal(tools.get('ide_build_status').isConcurrencySafe({}), false)
  assert.equal(tools.get('ide_build_compile').isConcurrencySafe, undefined)
  assert.equal(tools.get('ide_build_cancel').isConcurrencySafe, undefined)
  for (const name of READ_ONLY) {
    assert.match(tools.get(name).description, /read-only/i, `${name} should say read-only`)
  }
  assert.match(tools.get('ide_build_modules').description, /ide_build_classpath/)
  assert.match(tools.get('ide_build_modules').description, /ide_build_compile/)
  assert.match(tools.get('ide_build_classpath').description, /ide_build_modules/)
  assert.match(tools.get('ide_build_compile').description, /ide_build_status/)
  assert.match(tools.get('ide_build_compile').description, /ide_build_cancel/)

  // 参数 schema：可选参数不产生 required；status/cancel 要求 buildId。
  const modules = tools.get('ide_build_modules')
  assert.equal('required' in modules.parameters, false)
  assert.deepEqual(Object.keys(modules.parameters.properties), ['path'])
  for (const name of ['ide_build_classpath', 'ide_build_compile']) {
    const tool = tools.get(name)
    assert.equal('required' in tool.parameters, false)
    assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['path', 'unit'])
  }
  for (const name of ['ide_build_status', 'ide_build_cancel']) {
    const tool = tools.get(name)
    assert.deepEqual(tool.parameters.required, ['buildId'])
    assert.equal(tool.parameters.properties.buildId.type, 'string')
  }
  assert.deepEqual(tools.get('ide_build_status').output.schema.properties.status.enum, [
    'running',
    'done',
    'failed',
    'cancelled',
  ])
  assert.deepEqual(tools.get('ide_build_compile').output.schema.properties.status.enum, ['running'])
})

test('registerBuildTools resolves tools via ctx.get, degrades quietly without tools and disposes through ctx.effect', () => {
  const { api } = fakeBuildApi()
  // 通过 ctx.get('tools') 注册
  const registeredViaGet = new Map()
  const getCtx = {
    get(name) {
      if (name !== 'tools') return undefined
      return {
        register(tool) {
          registeredViaGet.set(tool.name, tool)
          return () => registeredViaGet.delete(tool.name)
        },
      }
    },
  }
  registerBuildTools(getCtx, api)
  assert.deepEqual([...registeredViaGet.keys()].sort(), TOOL_NAMES)

  // 无 tools 服务：安静降级，不抛错
  assert.doesNotThrow(() => registerBuildTools({}, api))
  assert.doesNotThrow(() => registerBuildTools({ get: () => undefined }, api))

  // 注册 disposer 随 effect 清理
  const registered = new Map()
  const effects = []
  const cleanups = []
  const ctx = {
    tools: {
      register(tool) {
        registered.set(tool.name, tool)
        return () => registered.delete(tool.name)
      },
    },
    effect(fn, label) {
      effects.push(label)
      const disposer = fn()
      cleanups.push(disposer)
      return disposer
    },
  }
  registerBuildTools(ctx, api)
  assert.equal(registered.size, 5)
  assert.deepEqual(effects, ['dsh-ide-languages: build agent tools'])
  assert.equal(typeof cleanups[0], 'function')
  cleanups[0]()
  assert.equal(registered.size, 0)
})

// ───────────────────────────── 工具行为 ─────────────────────────────

test('ide_build_modules forwards scope + normalized path, returns units and renders summary', async () => {
  const { calls, tools } = setup()
  const tool = tools.get('ide_build_modules')
  const value = await tool.execute({ path: './app/src/Main.fake' }, makeExec())
  assert.deepEqual(calls.at(-1), {
    method: 'modules',
    input: { root: ROOT, sessionId: SESSION, path: 'app/src/Main.fake' },
  })
  assert.equal(value.ok, true)
  assert.equal(value.units.length, 2)
  const text = renderText(tool, { path: './app/src/Main.fake' }, value)
  assert.match(text, /Build provider: fake#build/)
  assert.match(text, /units: 2 of 2/)
  assert.match(text, /u1 \(module\)/)
  assert.match(text, /ide_build_classpath/)

  // 不带 path 时请求里不出现 path
  await tool.execute({}, makeExec())
  assert.deepEqual(calls.at(-1), { method: 'modules', input: { root: ROOT, sessionId: SESSION } })

  // 输出 schema 必需的 ok 字段在失败时也保留
  assert.equal(typeof tool.output.render({}, { ok: false, failure: { code: 'x', message: 'bad' } })[0].text, 'string')
})

test('ide_build_modules and ide_build_classpath reject invalid paths before calling the service', async () => {
  for (const bad of ['/etc/passwd', '../secret', 'a/../../b', 'C:\\Windows\\x', '', '.']) {
    const modules = setup()
    const modulesTool = modules.tools.get('ide_build_modules')
    const moduleValue = await modulesTool.execute({ path: bad }, makeExec())
    assert.equal(moduleValue.ok, false, `modules path ${JSON.stringify(bad)}`)
    assert.equal(moduleValue.failure.code, 'invalid-path')
    assert.equal(modules.calls.length, 0)
    assert.match(renderText(modulesTool, { path: bad }, moduleValue), /Build modules failed/)

    const classpath = setup()
    const classpathTool = classpath.tools.get('ide_build_classpath')
    const classpathValue = await classpathTool.execute({ path: bad }, makeExec())
    assert.equal(classpathValue.ok, false, `classpath path ${JSON.stringify(bad)}`)
    assert.equal(classpathValue.failure.code, 'invalid-path')
    assert.equal(classpath.calls.length, 0)
  }
})

test('ide_build_classpath forwards unit or path (path wins) and renders entries + warnings', async () => {
  const { calls, tools } = setup({
    classpath: async (input) => ({
      ok: true,
      providerId: 'fake#build',
      unit: input.unit === 'u2' ? { id: 'u2', name: 'Lib', dir: 'lib' } : UNIT,
      entries: ['/repo/a.jar', '/repo/b.jar'],
      systemEntries: ['/sys/s.jar'],
      warnings: [{ code: 'cw', message: 'classpath warning' }],
      truncated: true,
      total: 5,
      systemTotal: 2,
    }),
  })
  const tool = tools.get('ide_build_classpath')
  const value = await tool.execute({ unit: 'u2' }, makeExec())
  assert.deepEqual(calls.at(-1), {
    method: 'classpath',
    input: { root: ROOT, sessionId: SESSION, unit: 'u2' },
  })
  assert.equal(value.ok, true)
  const text = renderText(tool, {}, value)
  assert.match(text, /Classpath for unit u2 \(name=Lib, dir=lib\)/)
  assert.match(text, /2 of 5 entries \(truncated\)/)
  assert.match(text, /\/repo\/a\.jar/)
  assert.match(text, /System entries: 1 of 2/)
  assert.match(text, /cw: classpath warning/)

  // path 与 unit 同时给出：工具只传 path，由服务按 path 优先解析
  await tool.execute({ unit: 'u1', path: './lib/src/Main.fake' }, makeExec())
  assert.deepEqual(calls.at(-1), {
    method: 'classpath',
    input: { root: ROOT, sessionId: SESSION, path: 'lib/src/Main.fake' },
  })
})

test('ide_build_classpath returns readable failures from the service and renders them', async () => {
  const { tools } = setup({
    classpath: async () => ({ ok: false, failure: { code: 'unit-required', message: 'multiple build units; pass unit or path' } }),
  })
  const tool = tools.get('ide_build_classpath')
  const value = await tool.execute({}, makeExec())
  assert.deepEqual(value, {
    ok: false,
    failure: { code: 'unit-required', message: 'multiple build units; pass unit or path' },
  })
  const text = renderText(tool, {}, value)
  assert.match(text, /Build classpath failed: multiple build units; pass unit or path \(unit-required\)/)
})

test('ide_build_compile returns a running handle immediately and renders next-step guidance', async () => {
  const { calls, tools } = setup()
  const tool = tools.get('ide_build_compile')
  const value = await tool.execute({ unit: 'u1' }, makeExec())
  assert.deepEqual(calls.at(-1), {
    method: 'compile',
    input: { root: ROOT, sessionId: SESSION, unit: 'u1' },
  })
  assert.deepEqual(value, {
    ok: true,
    buildId: 'build-1',
    providerId: 'fake#build',
    unit: UNIT,
    status: 'running',
  })
  const text = renderText(tool, { unit: 'u1' }, value)
  assert.match(text, /Compile started: buildId=build-1/)
  assert.match(text, /status=running/)
  assert.match(text, /ide_build_status/)
  assert.match(text, /ide_build_cancel/)

  await tool.execute({ unit: 'u1', path: 'app/src/Main.fake' }, makeExec())
  assert.deepEqual(calls.at(-1), {
    method: 'compile',
    input: { root: ROOT, sessionId: SESSION, path: 'app/src/Main.fake' },
  })

  const failed = setup({
    compile: async () => ({ ok: false, failure: { code: 'unit-required', message: 'pick a unit' } }),
  })
  const failedValue = await failed.tools.get('ide_build_compile').execute({}, makeExec())
  assert.equal(failedValue.ok, false)
  assert.equal(failedValue.failure.code, 'unit-required')
  assert.match(renderText(failed.tools.get('ide_build_compile'), {}, failedValue), /Build compile could not start/)
})

test('ide_build_status queries with session + root + buildId, renders results and rejects cross-session handles', async () => {
  const { calls, tools } = setup()
  const tool = tools.get('ide_build_status')
  const value = await tool.execute({ buildId: ' build-1 ' }, makeExec())
  assert.deepEqual(calls.at(-1), {
    method: 'compileStatus',
    input: { sessionId: SESSION, root: ROOT, buildId: 'build-1' },
  })
  assert.equal(value.ok, true)
  const text = renderText(tool, { buildId: 'build-1' }, value)
  assert.match(text, /Build build-1: status=done/)
  assert.match(text, /Result: ok=true, ms=9/)
  assert.match(text, /Output:\ncompiled/)

  const failing = setup({
    compileStatus: () => ({
      ok: true,
      buildId: 'build-2',
      providerId: 'fake#build',
      unit: UNIT,
      status: 'failed',
      result: {
        ok: false,
        ms: 20,
        output: '',
        reason: 'compile error',
        initialLog: 'log line',
        diagnostics: [
          {
            uri: 'app/src/Main.fake',
            severity: 'error',
            message: 'type mismatch',
            range: { start: { line: 3, character: 4 }, end: { line: 3, character: 5 } },
            code: 'E1',
            source: 'fake',
          },
        ],
        command: { label: 'build', argv: ['tool', '-x'], exitCode: 1 },
        truncated: true,
        truncatedFields: ['output', 'command'],
      },
    }),
  })
  const failedValue = await failing.tools.get('ide_build_status').execute({ buildId: 'build-2' }, makeExec())
  const failedText = renderText(failing.tools.get('ide_build_status'), { buildId: 'build-2' }, failedValue)
  assert.match(failedText, /status=failed/)
  assert.match(failedText, /Result: ok=false, ms=20, truncated/)
  assert.match(failedText, /Reason: compile error/)
  assert.match(failedText, /Command: build \[tool -x\] exitCode=1/)
  assert.match(failedText, /app\/src\/Main\.fake:3:4 error: type mismatch \[fake:E1\]/)
  assert.match(failedText, /Initial log:\nlog line/)
  assert.match(failedText, /Truncated fields: output, command/)

  const running = setup({
    compileStatus: () => ({ ok: true, buildId: 'build-3', providerId: 'fake#build', unit: UNIT, status: 'running' }),
  })
  const runningText = renderText(
    running.tools.get('ide_build_status'),
    { buildId: 'build-3' },
    await running.tools.get('ide_build_status').execute({ buildId: 'build-3' }, makeExec()),
  )
  assert.match(runningText, /status=running/)
  assert.match(runningText, /poll ide_build_status again/)

  const rejected = setup({
    compileStatus: () => ({ ok: false, failure: { code: 'not-found', message: 'no build with this buildId' } }),
  })
  const denied = await rejected.tools.get('ide_build_status').execute({ buildId: 'other-session-build' }, makeExec())
  assert.equal(denied.ok, false)
  assert.equal(denied.failure.code, 'not-found')
  assert.match(
    renderText(rejected.tools.get('ide_build_status'), { buildId: 'other-session-build' }, denied),
    /Build status failed: no build with this buildId \(not-found\)/,
  )

  // 会话缺少 sessionId：拒绝查询而不是跨会话猜测
  const noSession = await tools.get('ide_build_status').execute({ buildId: 'build-1' }, makeExec(ROOT, ''))
  assert.equal(noSession.ok, false)
  assert.equal(noSession.failure.code, 'invalid-request')

  const blank = await tool.execute({ buildId: '   ' }, makeExec())
  assert.equal(blank.ok, false)
  assert.equal(blank.failure.code, 'invalid-request')
})

test('ide_build_cancel forwards buildId, renders cancellation honestly and surfaces failures', async () => {
  const { calls, tools } = setup()
  const tool = tools.get('ide_build_cancel')
  const value = await tool.execute({ buildId: 'build-1' }, makeExec())
  assert.deepEqual(calls.at(-1), {
    method: 'compileCancel',
    input: { sessionId: SESSION, root: ROOT, buildId: 'build-1' },
  })
  assert.deepEqual(value, { ok: true, buildId: 'build-1', cancelled: true })
  const text = renderText(tool, { buildId: 'build-1' }, value)
  assert.match(text, /Cancellation requested for build build-1/)
  assert.match(text, /ide_build_status/)

  const finished = setup({ compileCancel: () => ({ ok: true, cancelled: false }) })
  const finishedValue = await finished.tools.get('ide_build_cancel').execute({ buildId: 'build-1' }, makeExec())
  assert.deepEqual(finishedValue, { ok: true, buildId: 'build-1', cancelled: false })
  assert.match(
    renderText(finished.tools.get('ide_build_cancel'), { buildId: 'build-1' }, finishedValue),
    /was not running/,
  )

  const rejected = setup({
    compileCancel: () => ({ ok: false, failure: { code: 'not-found', message: 'unknown buildId' } }),
  })
  const denied = await rejected.tools.get('ide_build_cancel').execute({ buildId: 'build-9' }, makeExec())
  assert.deepEqual(denied, { ok: false, buildId: 'build-9', failure: { code: 'not-found', message: 'unknown buildId' } })
  assert.match(
    renderText(rejected.tools.get('ide_build_cancel'), { buildId: 'build-9' }, denied),
    /Build cancel failed: unknown buildId \(not-found\)/,
  )

  // 会话缺少 sessionId：拒绝取消
  const noSession = await tool.execute({ buildId: 'build-1' }, makeExec(ROOT, ''))
  assert.equal(noSession.ok, false)
  assert.equal(noSession.failure.code, 'invalid-request')
  assert.equal(noSession.buildId, 'build-1')
})

test('build tools convert thrown or rejected service errors into readable failures', async () => {
  const throwing = setup({
    modules: async () => {
      throw new Error('modules exploded')
    },
    classpath: async () => {
      throw 'string failure'
    },
    compile: async () => {
      throw new Error('compile exploded')
    },
    compileStatus: () => {
      throw new Error('status exploded')
    },
    compileCancel: () => {
      throw new Error('cancel exploded')
    },
  })
  const modules = await throwing.tools.get('ide_build_modules').execute({}, makeExec())
  assert.deepEqual(modules, { ok: false, failure: { code: 'internal-error', message: 'modules exploded' } })
  const classpath = await throwing.tools.get('ide_build_classpath').execute({}, makeExec())
  assert.deepEqual(classpath, { ok: false, failure: { code: 'internal-error', message: 'string failure' } })
  const compile = await throwing.tools.get('ide_build_compile').execute({}, makeExec())
  assert.deepEqual(compile, { ok: false, failure: { code: 'internal-error', message: 'compile exploded' } })
  const status = await throwing.tools.get('ide_build_status').execute({ buildId: 'b' }, makeExec())
  assert.deepEqual(status, { ok: false, failure: { code: 'internal-error', message: 'status exploded' } })
  const cancel = await throwing.tools.get('ide_build_cancel').execute({ buildId: 'b' }, makeExec())
  assert.deepEqual(cancel, { ok: false, failure: { code: 'internal-error', message: 'cancel exploded' } })
  // 渲染失败值也不能抛
  for (const [name, value] of [
    ['ide_build_modules', modules],
    ['ide_build_classpath', classpath],
    ['ide_build_compile', compile],
    ['ide_build_status', status],
    ['ide_build_cancel', cancel],
  ]) {
    const tool = throwing.tools.get(name)
    assert.equal(typeof tool.output.render({ buildId: 'b' }, value)[0].text, 'string')
  }
})

// ───────────────────────────── Cordis apply 接线 ─────────────────────────────

test('Cordis apply provides devtoolsBuildAgent and registers build tools alongside language tools', async () => {
  const provided = new Map()
  const registered = []
  const tools = {
    register(tool) {
      registered.push(tool)
      return () => {
        const index = registered.indexOf(tool)
        if (index !== -1) registered.splice(index, 1)
      }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'tools') return tools
      return undefined
    },
    effect(fn) {
      return fn()
    },
    provide(key, value) {
      provided.set(key, value)
      return () => provided.delete(key)
    },
    inject(names, callback) {
      const scope = { get: ctx.get, tools }
      callback(scope)
    },
  }
  plugin.apply(ctx)
  const service = provided.get('devtoolsBuildAgent')
  assert.ok(service)
  for (const method of ['modules', 'classpath', 'compile', 'compileStatus', 'compileCancel']) {
    assert.equal(typeof service[method], 'function', `devtoolsBuildAgent.${method}`)
  }
  const names = registered.map((tool) => tool.name).sort()
  for (const name of TOOL_NAMES) assert.ok(names.includes(name), `missing ${name}`)
  assert.ok(names.includes('ide_diagnostics'))
  assert.ok(names.includes('language_knowledge_query'))

  // 经真实 LanguagePlatform + RoleGateway 接线：没有构建 provider 时返回可读失败而不是抛错。
  const result = await service.modules({ root: '/workspace/empty', sessionId: 's' })
  assert.equal(result.ok, false)
  assert.equal(result.failure.code, 'no-build-provider')
  // status / cancel 在真实服务下也有界、可读。
  assert.equal(service.compileStatus({ sessionId: 's', root: '/workspace/empty', buildId: 'build-none' }).ok, false)
  assert.equal(service.compileCancel({ sessionId: 's', root: '/workspace/empty', buildId: 'build-none' }).ok, false)
})
