/**
 * 工具链 Agent 工具回归（`ide_toolchain_status` / `ide_toolchain_configure`）
 * 与项目级工具链严格校验纯函数。
 *
 * 覆盖：
 * - 真实 `defineTool` 注册形状（2 个工具；status 只读并发安全，configure 不声明）；
 * - status：已解析条目 / 候选 entries / 缺什么 / 诊断 / 有界截断 / 服务不可用 /
 *   无工作区 / 服务抛错 / launchToolchainsAt 回退；
 * - configure：只写项目级配置、合并并保留 env/run/其它 toolchain、前后摘要、
 *   路径错误拒绝且不写盘、读诊断阻断、保存失败可读失败、不验证成功不报成功；
 * - 严格校验 `validateProjectToolchainPath`：jdk/maven/gradle/node/插件 kind/未知
 *   kind 的存在性与可执行入口（目录存在 != 可用）；
 * - 预检纯函数 `startToolchainPreflight`（与 run_start 的集成测试在 agent-run-tools）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

const {
  registerToolchainTools,
  toolchainStatusValueOf,
  startToolchainPreflight,
  requiredToolchainsForArgv,
  toolchainNextSteps,
  MAX_TOOLCHAIN_STATUS_ENTRIES,
  MAX_TOOLCHAIN_STATUS_DIAGNOSTICS,
  MAX_TOOLCHAIN_TEXT_CHARS,
} = await import('../lib/tools/toolchain.js')
const { validateProjectToolchainPath, validateToolchainSelectionFormat } = await import(
  '../lib/launch/toolchain-validate.js'
)
const { readProjectConfig, writeProjectConfig } = await import('../lib/launch/project-config.js')

// ───────────────────────────── 测试辅助 ─────────────────────────────

function captureTools() {
  const tools = new Map()
  const ctx = {
    get() {
      return undefined
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
  }
  return {
    tools,
    ctx,
    tool(name) {
      const tool = tools.get(name)
      assert.ok(tool, `missing tool ${name}`)
      return tool
    },
  }
}

/** 最小 ToolRunContext：agentScope 只读 agent.session.header 与 signal。 */
function fakeExec(sessionId = 'sess-1', cwd = '/workspace/a') {
  return {
    callId: 'call-1',
    name: 'test',
    arguments: {},
    agent: { session: { header: { id: sessionId, cwd } } },
    signal: new AbortController().signal,
    deferContext() {},
    concludeTurn() {},
  }
}

function baseConfigState(overrides = {}) {
  return {
    path: '/workspace/a/.dshremote/project.json',
    exists: true,
    config: {
      toolchain: { maven: '/old/maven' },
      env: { FOO: 'bar' },
      run: { cwd: 'app' },
    },
    diagnostics: [],
    ...overrides,
  }
}

function fakeToolchainService(handlers = {}, initial = baseConfigState()) {
  const calls = { status: [], config: [], save: [], check: [], validate: [] }
  const state = { view: initial }
  const service = {
    async launchToolchains(scope) {
      calls.status.push(scope)
      if (handlers.status !== undefined) return await handlers.status(scope)
      return {
        resolved: { jdk: 'jdk_1', node: 'node_1' },
        entries: [
          { id: 'jdk_1', kind: 'jdk', path: '/jdks/21', source: 'manual', label: 'project config', version: '21.0.4' },
          { id: 'node_1', kind: 'node', path: '/opt/node/bin/node', source: 'manual', version: '22.1.0' },
        ],
        line: 'JDK java-21 (project config) · Node node (manual)',
        diagnostics: [],
      }
    },
    async projectConfig(scope) {
      calls.config.push(scope)
      if (handlers.config !== undefined) return await handlers.config(scope, state)
      return state.view
    },
    async projectConfigSave(scope, config) {
      calls.save.push({ scope, config })
      if (handlers.save !== undefined) return await handlers.save(scope, config, state)
      state.view = { ...state.view, exists: true, config }
      return state.view
    },
    async projectToolchainCheck(scope, kind, path) {
      calls.check.push({ scope, kind, path })
      if (handlers.check !== undefined) return await handlers.check(scope, kind, path)
      return { ok: true, kind, path, version: '1.2.3' }
    },
    async validateToolchain(scope, kind, path) {
      calls.validate.push({ scope, kind, path })
      if (handlers.validate !== undefined) return await handlers.validate(scope, kind, path)
      return { ok: true }
    },
  }
  return { service, calls, state }
}

function setup(handlers = {}, initial) {
  const captured = captureTools()
  const fake = fakeToolchainService(handlers, initial)
  registerToolchainTools(captured.ctx, fake.service)
  return {
    ...captured,
    ...fake,
    status: captured.tool('ide_toolchain_status'),
    configure: captured.tool('ide_toolchain_configure'),
  }
}

const existsIn = (paths) => async (path) => paths.includes(path)
const jdkOutput = (version = '21.0.4') => async () => ({
  code: 0,
  out: '',
  err: `openjdk version "${version}" 2024-07-16\nOpenJDK Runtime Environment`,
})

// ───────────────────────────── 注册守卫 ─────────────────────────────

test('真实 defineTool 注册 2 个工具：status 只读并发安全，configure 是变更工具', () => {
  const captured = captureTools()
  registerToolchainTools(captured.ctx, {})
  assert.deepEqual(
    [...captured.tools.keys()].sort(),
    ['ide_toolchain_configure', 'ide_toolchain_status'].sort(),
  )
  for (const tool of captured.tools.values()) {
    assert.equal(typeof tool.name, 'string')
    assert.equal(typeof tool.description, 'string')
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.output.schema, 'object')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(typeof tool.execute, 'function')
  }
  assert.equal(captured.tool('ide_toolchain_status').isConcurrencySafe({}), true)
  assert.equal(captured.tool('ide_toolchain_configure').isConcurrencySafe, undefined)
  const required = captured.tool('ide_toolchain_configure').parameters.required
  assert.ok(Array.isArray(required))
  assert.ok(required.includes('kind'))
  assert.ok(required.includes('path'))
  assert.equal(typeof captured.tool('ide_toolchain_configure').parameters.properties.kind, 'object')
  assert.equal(typeof captured.tool('ide_toolchain_configure').parameters.properties.path, 'object')
})

test('缺少 tools 服务时安静降级（不抛错、不产生工具）', () => {
  assert.doesNotThrow(() => registerToolchainTools({}, {}))
  const names = []
  registerToolchainTools(
    {
      get(name) {
        if (name !== 'tools') return undefined
        return {
          register(tool) {
            names.push(tool.name)
            return () => {}
          },
        }
      },
    },
    {},
  )
  assert.deepEqual(names.sort(), ['ide_toolchain_configure', 'ide_toolchain_status'].sort())
})

// ───────────────────────────── ide_toolchain_status ─────────────────────────────

test('ide_toolchain_status：返回已解析条目、候选 entries、缺什么与诊断', async () => {
  const t = setup(
    {
      status() {
        return {
          resolved: { jdk: 'jdk_1', node: 'node_1' },
          entries: [
            { id: 'jdk_1', kind: 'jdk', path: '/jdks/21', source: 'manual', label: 'project config', version: '21.0.4' },
            { id: 'maven_w', kind: 'maven', path: '/workspace/a/mvnw', source: 'detected', label: 'project wrapper', wrapper: true },
            { id: 'node_1', kind: 'node', path: '/opt/node/bin/node', source: 'manual', version: '22.1.0' },
          ],
          line: 'JDK java-21 · Node node',
          diagnostics: ['project config: toolchain.maven path is missing'],
        }
      },
    },
  )
  const value = await t.status.execute({}, fakeExec())
  assert.equal(value.ok, true)
  assert.equal(value.workspaceRoot, '/workspace/a')
  assert.equal(value.entriesTotal, 3)
  assert.equal(value.entriesTruncated, false)
  assert.deepEqual(value.missing, ['maven', 'gradle'])
  assert.equal(value.resolved.length, 2)
  assert.equal(value.resolved[0].kind, 'jdk')
  assert.equal(value.resolved[0].path, '/jdks/21')
  assert.equal(value.resolved[0].version, '21.0.4')
  assert.equal(value.resolved[1].kind, 'node')
  assert.deepEqual(value.entries[1].wrapper, true)
  assert.deepEqual(value.diagnostics, ['project config: toolchain.maven path is missing'])
  assert.ok(Array.isArray(value.next))
  assert.match(value.next.join('\n'), /ide_toolchain_configure/u)

  const rendered = t.status.output.render({}, value)[0].text
  assert.match(rendered, /Workspace toolchains \(/u)
  assert.match(rendered, /jdk: \/jdks\/21/u)
  assert.match(rendered, /21\.0\.4/u)
  assert.match(rendered, /wrapper/u)
  assert.match(rendered, /Missing: maven, gradle/u)
  assert.match(rendered, /ide_toolchain_configure/u)
  assert.equal(t.calls.status.length, 1)
  assert.equal(t.calls.status[0].sessionId, 'sess-1')
  assert.equal(t.calls.status[0].workspaceRoot, '/workspace/a')
})

test('ide_toolchain_status：空视图列出全部缺失；无候选时也正常返回', async () => {
  const t = setup({
    status() {
      return { resolved: {}, entries: [], line: '', diagnostics: [] }
    },
  })
  const value = await t.status.execute({}, fakeExec())
  assert.equal(value.ok, true)
  assert.deepEqual(value.resolved, [])
  assert.deepEqual(value.entries, [])
  assert.equal(value.entriesTruncated, false)
  assert.deepEqual(value.missing, ['jdk', 'maven', 'gradle', 'node'])
  const rendered = t.status.output.render({}, value)[0].text
  assert.match(rendered, /Resolved: \(none\)/u)
  assert.match(rendered, /Candidate entries: \(none\)/u)
  assert.match(rendered, /Missing: jdk, maven, gradle, node/u)
})

test('ide_toolchain_status：entries / diagnostics 有界并标注截断；长路径裁剪', async () => {
  const manyEntries = Array.from({ length: 35 }, (_, index) => ({
    id: `e_${String(index)}`,
    kind: index % 2 === 0 ? 'jdk' : 'node',
    path: `/tools/${String(index)}/${'x'.repeat(600)}`,
    source: 'manual',
  }))
  const manyDiagnostics = Array.from({ length: 12 }, (_, index) => `diagnostic ${String(index)}`)
  const value = toolchainStatusValueOf(
    {
      resolved: { jdk: 'e_0' },
      entries: manyEntries,
      line: 'line',
      diagnostics: manyDiagnostics,
    },
    '/workspace/a',
  )
  assert.equal(value.entries.length, MAX_TOOLCHAIN_STATUS_ENTRIES)
  assert.equal(value.entriesTotal, 35)
  assert.equal(value.entriesTruncated, true)
  assert.equal(value.truncated, true)
  assert.ok(value.entries[0].path.length <= MAX_TOOLCHAIN_TEXT_CHARS + 1)
  assert.ok(value.entries[0].path.endsWith('…'))
  assert.equal(value.diagnostics.length, MAX_TOOLCHAIN_STATUS_DIAGNOSTICS + 1)
  assert.match(value.diagnostics.at(-1), /more diagnostic/u)
  const rendered = setup().status.output.render({}, value)[0].text
  assert.match(rendered, /Candidate entries \(30 of 35, truncated\)/u)
})

test('ide_toolchain_status：服务不可用 / 无工作区 / 服务抛错都是可读失败、不抛', async () => {
  const captured = captureTools()
  registerToolchainTools(captured.ctx, {})
  const unavailable = await captured.tool('ide_toolchain_status').execute({}, fakeExec())
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.failure.code, 'unavailable')
  assert.match(unavailable.failure.message, /launchToolchains/u)
  assert.match(
    captured.tool('ide_toolchain_status').output.render({}, unavailable)[0].text,
    /Toolchain status unavailable/u,
  )

  const t = setup()
  const noWorkspace = await t.status.execute({}, {})
  assert.equal(noWorkspace.ok, false)
  assert.equal(noWorkspace.failure.code, 'no-workspace')
  assert.match(noWorkspace.failure.message, /agent inside a session/u)

  const failing = setup({
    status() {
      throw new Error('boom reading toolchains')
    },
  })
  const failed = await failing.status.execute({}, fakeExec())
  assert.equal(failed.ok, false)
  assert.equal(failed.failure.code, 'read-failed')
  assert.match(failed.failure.message, /boom reading toolchains/u)
})

test('ide_toolchain_status：只有 launchToolchainsAt 的宿主回退到工作区根查询', async () => {
  const captured = captureTools()
  const roots = []
  registerToolchainTools(captured.ctx, {
    async launchToolchainsAt(root) {
      roots.push(root)
      return {
        resolved: { jdk: 'jdk_1' },
        entries: [{ id: 'jdk_1', kind: 'jdk', path: '/jdks/21', source: 'manual' }],
        line: '',
        diagnostics: [],
      }
    },
  })
  const value = await captured.tool('ide_toolchain_status').execute({}, fakeExec('s', '/workspace/b'))
  assert.equal(value.ok, true)
  assert.deepEqual(roots, ['/workspace/b'])
  assert.equal(value.resolved[0].path, '/jdks/21')
})

// ───────────────────────────── ide_toolchain_configure ─────────────────────────────

test('ide_toolchain_configure：写项目配置并保留 env/run/其它 toolchain，返回前后摘要', async () => {
  const t = setup()
  const value = await t.configure.execute({ kind: 'jdk', path: '/opt/jdk-21' }, fakeExec())
  assert.equal(value.ok, true)
  assert.equal(value.kind, 'jdk')
  assert.equal(value.path, '/opt/jdk-21')
  assert.equal(value.version, '1.2.3')
  assert.equal(value.previousPath, undefined)
  assert.equal(value.changed, true)
  assert.equal(value.configPath, '/workspace/a/.dshremote/project.json')
  assert.deepEqual(value.before.toolchain, { maven: '/old/maven' })
  assert.deepEqual(value.after.toolchain, { maven: '/old/maven', jdk: '/opt/jdk-21' })
  assert.deepEqual(value.after.envKeys, ['FOO'])
  assert.equal(value.after.runConfigured, true)
  assert.deepEqual(value.preserved, { env: true, run: true, otherToolchains: ['maven'] })
  assert.match(value.next.join('\n'), /run_start/u)
  assert.match(value.next.join('\n'), /global settings.*not changed/u)

  assert.equal(t.calls.check.length, 1)
  assert.deepEqual(
    { kind: t.calls.check[0].kind, path: t.calls.check[0].path },
    { kind: 'jdk', path: '/opt/jdk-21' },
  )
  assert.equal(t.calls.save.length, 1)
  assert.deepEqual(t.calls.save[0].config, {
    toolchain: { maven: '/old/maven', jdk: '/opt/jdk-21' },
    env: { FOO: 'bar' },
    run: { cwd: 'app' },
  })
  // 没有任何全局设置/安装/环境读取调用面。
  assert.equal(t.calls.validate.length, 0)

  const rendered = t.configure.output.render({}, value)[0].text
  assert.match(rendered, /Configured project toolchain jdk/u)
  assert.match(rendered, /\/opt\/jdk-21/u)
  assert.match(rendered, /Preserved: env=true/u)
  assert.match(rendered, /otherToolchains=\[maven\]/u)
})

test('ide_toolchain_configure：更新已有 kind 保留其它 key 并报告 previousPath；相同路径 changed=false', async () => {
  const t = setup({}, baseConfigState({
    config: {
      toolchain: { maven: '/old/maven', jdk: '/jdks/17' },
      env: { A: '1' },
      run: { cwd: 'app' },
    },
  }))
  const first = await t.configure.execute({ kind: 'maven', path: '/opt/maven' }, fakeExec())
  assert.equal(first.ok, true)
  assert.equal(first.previousPath, '/old/maven')
  assert.equal(first.changed, true)
  assert.equal(first.after.toolchain.maven, '/opt/maven')
  assert.equal(first.after.toolchain.jdk, '/jdks/17')
  assert.deepEqual(first.preserved.otherToolchains, ['jdk'])

  const again = await t.configure.execute({ kind: 'maven', path: '/opt/maven' }, fakeExec())
  assert.equal(again.ok, true)
  assert.equal(again.previousPath, '/opt/maven')
  assert.equal(again.changed, false)
  assert.match(t.configure.output.render({}, again)[0].text, /Previous value: \/opt\/maven \(unchanged\)/u)
})

test('ide_toolchain_configure：路径校验失败返回可读失败且不写盘', async () => {
  const t = setup({
    check(scope, kind, path) {
      return {
        ok: false,
        kind,
        path,
        code: 'not-found',
        message: `no ${kind} executable was found at ${path} (checked: /opt/maven/bin/mvn)`,
      }
    },
  })
  const value = await t.configure.execute({ kind: 'maven', path: '/opt/missing-maven' }, fakeExec())
  assert.equal(value.ok, false)
  assert.equal(value.failure.code, 'not-found')
  assert.match(value.failure.message, /no maven executable was found/u)
  assert.match(value.next.join('\n'), /ide_toolchain_configure/u)
  assert.equal(t.calls.save.length, 0)
  const rendered = t.configure.output.render({}, value)[0].text
  assert.match(rendered, /did not configure the project toolchain/u)
  assert.match(rendered, /ide_toolchain_status/u)
})

test('ide_toolchain_configure：格式错误（kind/相对路径/..）在调用服务前拒绝', async () => {
  const t = setup()
  const badKind = await t.configure.execute({ kind: 'Bad Kind', path: '/opt/x' }, fakeExec())
  assert.equal(badKind.ok, false)
  assert.equal(badKind.failure.code, 'invalid-kind')
  assert.match(badKind.failure.message, /lowercase toolchain id/u)
  const relative = await t.configure.execute({ kind: 'jdk', path: 'bin/java' }, fakeExec())
  assert.equal(relative.ok, false)
  assert.equal(relative.failure.code, 'invalid-path')
  assert.match(relative.failure.message, /absolute path/u)
  const climbing = await t.configure.execute({ kind: 'jdk', path: '/opt/../jdk' }, fakeExec())
  assert.equal(climbing.ok, false)
  assert.equal(climbing.failure.code, 'invalid-path')
  assert.match(climbing.failure.message, /\.\./u)
  const control = await t.configure.execute({ kind: 'jdk', path: '/opt/jdk\nrm -rf' }, fakeExec())
  assert.equal(control.ok, false)
  assert.equal(control.failure.code, 'invalid-path')
  assert.equal(t.calls.check.length, 0)
  assert.equal(t.calls.save.length, 0)
})

test('ide_toolchain_configure：读不懂的用户配置（invalid-json / invalid-field）拒绝覆盖', async () => {
  for (const code of ['invalid-json', 'invalid-field', 'unreadable']) {
    const t = setup({}, baseConfigState({
      diagnostics: [
        { code, message: 'project file has problems' },
        { code: 'missing-path', message: 'old missing path can be preserved' },
      ],
    }))
    const value = await t.configure.execute({ kind: 'jdk', path: '/opt/jdk-21' }, fakeExec())
    assert.equal(value.ok, false, code)
    assert.equal(value.failure.code, 'config-invalid')
    assert.match(value.failure.message, /Refusing to overwrite/u)
    assert.match(value.failure.message, /project file has problems/u)
    assert.equal(t.calls.save.length, 0)
  }
  // 只有 missing-path 诊断时可以合并：显式覆盖保留，不阻塞新写入。
  const t = setup({}, baseConfigState({
    diagnostics: [{ code: 'missing-path', message: 'toolchain.maven path missing; project override kept' }],
  }))
  const ok = await t.configure.execute({ kind: 'jdk', path: '/opt/jdk-21' }, fakeExec())
  assert.equal(ok.ok, true)
  assert.equal(ok.before.toolchain.maven, '/old/maven')
  assert.equal(ok.after.toolchain.jdk, '/opt/jdk-21')
})

test('ide_toolchain_configure：保存抛错 / 保存结果未落盘都是可读失败，不假报成功', async () => {
  const throwing = setup({
    save() {
      throw new Error('permission denied')
    },
  })
  const failed = await throwing.configure.execute({ kind: 'jdk', path: '/opt/jdk-21' }, fakeExec())
  assert.equal(failed.ok, false)
  assert.equal(failed.failure.code, 'write-failed')
  assert.match(failed.failure.message, /permission denied/u)

  const unverified = setup({
    save(scope, config, state) {
      return { ...state.view, config: { ...config, toolchain: { maven: '/old/maven' } } }
    },
  })
  const notSaved = await unverified.configure.execute({ kind: 'jdk', path: '/opt/jdk-21' }, fakeExec())
  assert.equal(notSaved.ok, false)
  assert.equal(notSaved.failure.code, 'write-unverified')
  assert.match(notSaved.failure.message, /persisting/u)
  assert.match(notSaved.next.join('\n'), /ide_toolchain_status/u)
})

test('ide_toolchain_configure：无服务 / 无工作区 / 校验异常都可读失败', async () => {
  const captured = captureTools()
  registerToolchainTools(captured.ctx, {})
  const unavailable = await captured.tool('ide_toolchain_configure').execute(
    { kind: 'jdk', path: '/opt/jdk-21' },
    fakeExec(),
  )
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.failure.code, 'unavailable')

  const t = setup()
  const noWorkspace = await t.configure.execute({ kind: 'jdk', path: '/opt/jdk-21' }, {})
  assert.equal(noWorkspace.ok, false)
  assert.equal(noWorkspace.failure.code, 'no-workspace')

  const throwing = setup({
    check() {
      throw new Error('stat exploded')
    },
  })
  const failed = await throwing.configure.execute({ kind: 'jdk', path: '/opt/jdk-21' }, fakeExec())
  assert.equal(failed.ok, false)
  assert.equal(failed.failure.code, 'validation-failed')
  assert.match(failed.failure.message, /stat exploded/u)
  assert.equal(throwing.calls.save.length, 0)
})

test('ide_toolchain_configure：没有 projectToolchainCheck 的旧宿主回退到 validateToolchain', async () => {
  const captured = captureTools()
  const saved = []
  const service = {
    async projectConfig() {
      return baseConfigState()
    },
    async projectConfigSave(scope, config) {
      saved.push(config)
      return { ...baseConfigState(), config }
    },
    async validateToolchain(scope, kind, path) {
      return { ok: true, version: '3.9.9' }
    },
  }
  registerToolchainTools(captured.ctx, service)
  const value = await captured.tool('ide_toolchain_configure').execute(
    { kind: 'maven', path: '/opt/maven' },
    fakeExec(),
  )
  assert.equal(value.ok, true)
  assert.equal(value.version, '3.9.9')
  assert.deepEqual(saved[0].toolchain, { maven: '/opt/maven' })

  const failing = {
    ...service,
    async validateToolchain() {
      return { ok: false, reason: 'toolchain.pathInvalid' }
    },
  }
  const captured2 = captureTools()
  registerToolchainTools(captured2.ctx, failing)
  const failed = await captured2.tool('ide_toolchain_configure').execute(
    { kind: 'maven', path: '/opt/missing' },
    fakeExec(),
  )
  assert.equal(failed.ok, false)
  assert.equal(failed.failure.code, 'not-found')
})

test('ide_toolchain_configure：真实项目配置读写（临时目录）合并保留 env/run 且不碰用户配置', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-runs-toolchain-test-'))
  try {
    await mkdir(join(root, '.dshremote'), { recursive: true })
    await writeFile(
      join(root, '.dshremote', 'project.json'),
      JSON.stringify({
        version: 1,
        toolchain: { maven: '/old/maven' },
        env: { FOO: 'bar' },
        run: { cwd: 'app', jvmArgs: ['-Xmx1g'] },
      }),
      'utf8',
    )
    const realFs = {
      async resolve(target, opts = {}) {
        return isAbsolute(target) ? target : join(opts.cwd ?? '', target)
      },
      async stat(target) {
        try {
          const { stat } = await import('node:fs/promises')
          const info = await stat(target)
          return { type: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other' }
        } catch {
          return undefined
        }
      },
      async readText(target) {
        return await readFile(target, 'utf8')
      },
      async writeText(target, text) {
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, text, 'utf8')
      },
    }
    const viewOf = (read) => ({
      path: read.path,
      exists: read.exists,
      config: read.config,
      diagnostics: read.diagnostics,
    })
    const realConfigService = {
      async projectConfig() {
        return viewOf(await readProjectConfig(realFs, root, { platform: process.platform }))
      },
      async projectConfigSave(scope, config) {
        void scope
        return viewOf(await writeProjectConfig(realFs, root, config, { platform: process.platform }))
      },
      async projectToolchainCheck(scope, kind, path) {
        void scope
        return { ok: true, kind, path, version: '21.0.4' }
      },
    }
    const captured = captureTools()
    registerToolchainTools(captured.ctx, realConfigService)
    const value = await captured.tool('ide_toolchain_configure').execute(
      { kind: 'jdk', path: '/opt/jdk-21' },
      fakeExec('sess-1', root),
    )
    assert.equal(value.ok, true)
    assert.equal(value.configPath, join(root, '.dshremote', 'project.json'))
    assert.deepEqual(value.before.toolchain, { maven: '/old/maven' })
    assert.deepEqual(value.after.toolchain, { maven: '/old/maven', jdk: '/opt/jdk-21' })
    assert.deepEqual(value.preserved, { env: true, run: true, otherToolchains: ['maven'] })

    const onDisk = JSON.parse(await readFile(join(root, '.dshremote', 'project.json'), 'utf8'))
    assert.deepEqual(onDisk, {
      version: 1,
      toolchain: { maven: '/old/maven', jdk: '/opt/jdk-21' },
      env: { FOO: 'bar' },
      run: { cwd: 'app', jvmArgs: ['-Xmx1g'] },
    })

    // 第二次写入另一个 kind：两个 toolchain 都在，env/run 仍原样。
    const second = await captured.tool('ide_toolchain_configure').execute(
      { kind: 'maven', path: '/opt/maven' },
      fakeExec('sess-1', root),
    )
    assert.equal(second.ok, true)
    const onDiskAgain = JSON.parse(await readFile(join(root, '.dshremote', 'project.json'), 'utf8'))
    assert.deepEqual(onDiskAgain.toolchain, { maven: '/opt/maven', jdk: '/opt/jdk-21' })
    assert.deepEqual(onDiskAgain.env, { FOO: 'bar' })
    assert.deepEqual(onDiskAgain.run, { cwd: 'app', jvmArgs: ['-Xmx1g'] })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ───────────────────────────── 严格校验纯函数 ─────────────────────────────

test('validateToolchainSelectionFormat：kind 与绝对路径格式', () => {
  assert.deepEqual(validateToolchainSelectionFormat(' jdk ', ' /opt/jdk '), {
    ok: true,
    kind: 'jdk',
    path: '/opt/jdk',
  })
  assert.equal(validateToolchainSelectionFormat('jdk', 'C:\\jdk\\21').ok, true)
  assert.equal(validateToolchainSelectionFormat('jdk', '\\\\server\\share\\jdk').ok, true)
  assert.equal(validateToolchainSelectionFormat('', '/opt/jdk').code, 'invalid-kind')
  assert.equal(validateToolchainSelectionFormat('JDK', '/opt/jdk').code, 'invalid-kind')
  assert.equal(validateToolchainSelectionFormat('jdk', '').code, 'invalid-path')
  assert.equal(validateToolchainSelectionFormat('jdk', 'mvn').code, 'invalid-path')
  assert.equal(validateToolchainSelectionFormat('jdk', '/opt/jdk\0').code, 'invalid-path')
  assert.equal(validateToolchainSelectionFormat('jdk', '/opt/../jdk').code, 'invalid-path')
})

test('validateProjectToolchainPath：jdk 要求 bin/java 存在且能跑，读版本', async () => {
  const ok = await validateProjectToolchainPath({
    kind: 'jdk',
    path: '/opt/jdk-21',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/jdk-21/bin/java']),
    run: jdkOutput('21.0.4'),
  })
  assert.deepEqual(ok, { ok: true, kind: 'jdk', path: '/opt/jdk-21', version: '21.0.4' })

  const missing = await validateProjectToolchainPath({
    kind: 'jdk',
    path: '/opt/jdk-21',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/jdk-21']),
    run: jdkOutput(),
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'not-found')
  assert.ok(missing.checked.includes('/opt/jdk-21/bin/java'))

  const broken = await validateProjectToolchainPath({
    kind: 'jdk',
    path: '/opt/jdk-21',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/jdk-21/bin/java']),
    run: async () => undefined,
  })
  assert.equal(broken.ok, false)
  assert.equal(broken.code, 'not-runnable')
})

test('validateProjectToolchainPath：maven/gradle 目录必须带可执行入口（目录存在不算）', async () => {
  const mavenOk = await validateProjectToolchainPath({
    kind: 'maven',
    path: '/opt/maven',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/maven/bin/mvn']),
  })
  assert.equal(mavenOk.ok, true)

  const mavenDirOnly = await validateProjectToolchainPath({
    kind: 'maven',
    path: '/opt/maven',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/maven']),
  })
  assert.equal(mavenDirOnly.ok, false)
  assert.equal(mavenDirOnly.code, 'not-found')
  assert.deepEqual(mavenDirOnly.checked, ['/opt/maven/bin/mvn', '/opt/maven/bin/mvn.cmd'])

  const mavenBinDir = await validateProjectToolchainPath({
    kind: 'maven',
    path: '/opt/maven/bin',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/maven/bin/mvn']),
  })
  assert.equal(mavenBinDir.ok, true)

  const mavenWrapper = await validateProjectToolchainPath({
    kind: 'maven',
    path: '/ws/mvnw',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/ws/mvnw']),
  })
  assert.equal(mavenWrapper.ok, true)

  const gradleDirOnly = await validateProjectToolchainPath({
    kind: 'gradle',
    path: '/opt/gradle',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/gradle']),
  })
  assert.equal(gradleDirOnly.ok, false)
  assert.equal(gradleDirOnly.code, 'not-found')

  const gradleOk = await validateProjectToolchainPath({
    kind: 'gradle',
    path: '/opt/gradle',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/gradle/bin/gradle']),
  })
  assert.equal(gradleOk.ok, true)

  // 真正指向可执行文件（不在 bin/ 下）时由 isFile 判型后接受。
  const gradleFile = await validateProjectToolchainPath({
    kind: 'gradle',
    path: '/opt/tools/gradle',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/tools/gradle']),
    isFile: async (target) => target === '/opt/tools/gradle',
  })
  assert.equal(gradleFile.ok, true)
})

test('validateProjectToolchainPath：node / 插件 kind / 未知 kind', async () => {
  const nodeDir = await validateProjectToolchainPath({
    kind: 'node',
    path: '/opt/node',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/node/bin/node']),
  })
  assert.equal(nodeDir.ok, true)

  const nodeBin = await validateProjectToolchainPath({
    kind: 'node',
    path: '/usr/local/bin/node',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/usr/local/bin/node']),
  })
  assert.equal(nodeBin.ok, true)

  const nodeEmptyDir = await validateProjectToolchainPath({
    kind: 'node',
    path: '/opt/node',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/node']),
  })
  assert.equal(nodeEmptyDir.ok, false)
  assert.equal(nodeEmptyDir.code, 'not-found')

  // 插件 kind：用规格自己的 normalizePath（/opt/py → /opt/py/bin/python）。
  const spec = {
    normalizePath: (raw) => `${raw}/bin/python`,
    probeVersion: async () => '3.12.1',
  }
  const python = await validateProjectToolchainPath({
    kind: 'python',
    path: '/opt/py',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/py/bin/python']),
    spec,
  })
  assert.equal(python.ok, true)
  assert.equal(python.version, '3.12.1')

  const pythonDirOnly = await validateProjectToolchainPath({
    kind: 'python',
    path: '/opt/py',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/py']),
    spec,
  })
  assert.equal(pythonDirOnly.ok, false)

  // 没有规格的未知 kind：只要求绝对路径存在。
  const custom = await validateProjectToolchainPath({
    kind: 'customTool',
    path: '/opt/custom',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/custom']),
  })
  assert.equal(custom.ok, true)
  const customMissing = await validateProjectToolchainPath({
    kind: 'customTool',
    path: '/opt/missing',
    platform: 'linux',
    root: '/ws',
    exists: existsIn([]),
  })
  assert.equal(customMissing.ok, false)
  assert.equal(customMissing.code, 'not-found')

  const badFormat = await validateProjectToolchainPath({
    kind: 'node',
    path: 'node',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['node']),
  })
  assert.equal(badFormat.ok, false)
  assert.equal(badFormat.code, 'invalid-path')
})

// ───────────────────────────── 预检纯函数 ─────────────────────────────

test('requiredToolchainsForArgv：只认明确的 mvn / gradle / java 命令头', () => {
  assert.deepEqual(requiredToolchainsForArgv(['mvn', 'package']), ['maven'])
  assert.deepEqual(requiredToolchainsForArgv(['./mvnw', 'spring-boot:run']), ['maven'])
  assert.deepEqual(requiredToolchainsForArgv(['/opt/maven/bin/mvn', 'package']), ['maven'])
  assert.deepEqual(requiredToolchainsForArgv(['gradle', 'build']), ['gradle'])
  assert.deepEqual(requiredToolchainsForArgv(['./gradlew', 'test']), ['gradle'])
  assert.deepEqual(requiredToolchainsForArgv(['gradlew.bat', 'test'], 'win32'), ['gradle'])
  assert.deepEqual(requiredToolchainsForArgv(['java', '-jar', 'app.jar']), ['jdk'])
  assert.deepEqual(requiredToolchainsForArgv(['/opt/jdk/bin/java', '-version']), ['jdk'])
  assert.deepEqual(requiredToolchainsForArgv(['bash', '-c', 'mvn package']), [])
  assert.deepEqual(requiredToolchainsForArgv(['python', 'app.py']), [])
  assert.deepEqual(requiredToolchainsForArgv([]), [])
})

test('startToolchainPreflight：缺主工具链拦截；有解析/wrapper 不拦；非 Java kind 不拦', () => {
  const emptyView = { resolved: {}, entries: [], line: '', diagnostics: [] }
  const blocked = startToolchainPreflight({ kind: 'maven', argv: ['mvn', 'spring-boot:run'] }, emptyView)
  assert.equal(blocked.blocked, true)
  assert.deepEqual(blocked.missing, ['maven'])
  assert.match(blocked.reason, /workspace maven toolchain/u)
  assert.match(blocked.reason, /not started/u)
  assert.match(blocked.next.join('\n'), /ide_toolchain_status/u)
  assert.match(blocked.next.join('\n'), /ide_toolchain_configure/u)

  // 有解析 → 不拦（即使视图里没有 jdk 条目：mvn 由用户显式声明，JDK 缺失留给失败提示/IDE 设置）。
  const resolved = startToolchainPreflight(
    { kind: 'maven', argv: ['mvn', 'package'] },
    { resolved: { maven: 'maven_1' }, entries: [{ id: 'maven_1', kind: 'maven', path: '/opt/maven/bin/mvn', source: 'manual' }], line: '', diagnostics: [] },
  )
  assert.deepEqual(resolved, { blocked: false })

  // wrapper 条目（即使 resolved 没填）→ 不拦。
  const wrapper = startToolchainPreflight(
    { kind: 'gradle', argv: ['./gradlew', 'test'] },
    {
      resolved: {},
      entries: [{ id: 'gradle_w', kind: 'gradle', path: '/ws/gradlew', source: 'detected', wrapper: true }],
      line: '',
      diagnostics: [],
    },
  )
  assert.deepEqual(wrapper, { blocked: false })

  // 非 Java kind 即使视图为空且 argv 像工具链命令也不拦（只拦 Java 相关 kind）。
  for (const kind of ['python', 'typescript', 'node', 'npm-script', 'vue-dev', 'custom', 'compose']) {
    assert.deepEqual(
      startToolchainPreflight({ kind, argv: ['mvn', 'package'] }, emptyView),
      { blocked: false },
      kind,
    )
  }
  // Java 相关 kind + 无法判断的 argv → 不拦（照常启动）。
  assert.deepEqual(
    startToolchainPreflight({ kind: 'maven', argv: ['bash', '-c', 'mvn package'] }, emptyView),
    { blocked: false },
  )
  // 视图缺失 → 不拦（无法安全判断）。
  assert.deepEqual(
    startToolchainPreflight({ kind: 'maven', argv: ['mvn', 'package'] }, undefined),
    { blocked: false },
  )
})

test('toolchainNextSteps：带 missing 的工具链名与通用版都指向 status/configure', () => {
  const specific = toolchainNextSteps(['jdk']).join('\n')
  assert.match(specific, /ide_toolchain_status/u)
  assert.match(specific, /\(jdk\)/u)
  assert.match(specific, /ide_toolchain_configure/u)
  assert.match(toolchainNextSteps().join('\n'), /ide_toolchain_configure/u)
})
