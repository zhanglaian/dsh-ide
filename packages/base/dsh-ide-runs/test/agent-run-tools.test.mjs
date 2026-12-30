/**
 * 运行工具回归：`run_start`（真实 kind、configId、启动前工具链检查、失败提示）、
 * `run_config_add`（文件类型 → 正确锚点 want）与 `run_config_list`（argv/cwd 可见）。
 *
 * 用真实 `@deepseek-ai/dsh-tools` 的 `defineTool` 注册（schema 由真实编译器校验），
 * 服务侧用记录调用的假实现；真实 RunsService / 真实启动由根测试与人工验收覆盖。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { registerRunTools } = await import('../lib/tools/runs.js')
const { registerLaunchTools, anchorIntentOf, SUPPORTED_ENTRY_POINT_TYPES } = await import(
  '../lib/tools/launch.js'
)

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

const emptyView = { resolved: {}, entries: [], line: '', diagnostics: [] }

const fullView = {
  resolved: { jdk: 'jdk_1', maven: 'maven_1', gradle: 'gradle_1', node: 'node_1' },
  entries: [
    { id: 'jdk_1', kind: 'jdk', path: '/jdks/21', source: 'manual', version: '21.0.4' },
    { id: 'maven_1', kind: 'maven', path: '/opt/maven/bin/mvn', source: 'manual' },
    { id: 'gradle_1', kind: 'gradle', path: '/opt/gradle/bin/gradle', source: 'manual' },
    { id: 'node_1', kind: 'node', path: '/opt/node/bin/node', source: 'manual' },
  ],
  line: 'JDK 21.0.4 · Maven maven · Gradle gradle · Node node',
  diagnostics: [],
}

function fakeRunRecord(request = {}) {
  return {
    id: 'run-1',
    label: request.label ?? 'svc',
    status: 'queued',
    kind: request.kind ?? 'custom',
    module: request.module ?? '',
    cwd: request.cwd ?? '',
    ports: [],
    ...(request.expectedPort === undefined ? {} : { expectedPort: request.expectedPort }),
  }
}

function fakeLaunchConfig(request) {
  const kind = request.want
  return {
    id: `cfg_${request.want}${request.script === undefined ? '' : `_${request.script}`}`,
    name: request.script ?? request.file,
    kind,
    origin: 'gutter',
    cwd: '',
    run: {
      via: kind,
      argv: [`<${kind}>`, request.file],
      display: `<${kind}> ${request.file}`,
      module: '',
    },
    programArgs: [],
    vmArgs: [],
    env: {},
    port: { mode: 'auto' },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...(request.script === undefined ? {} : { anchor: { file: request.file, script: request.script } }),
  }
}

function makeRunService(handlers = {}) {
  const calls = { start: [], launchRun: [], status: [], list: [], anchor: [], launchList: [], launchSave: [] }
  const service = {
    async start(scope, request) {
      calls.start.push({ scope, request })
      if (handlers.start !== undefined) return await handlers.start(scope, request)
      return { ok: true, run: fakeRunRecord(request) }
    },
    async list(scope) {
      calls.list.push(scope)
      if (handlers.list !== undefined) return await handlers.list(scope)
      return []
    },
    async stop() {
      return { ok: true }
    },
    registry: {
      readLogs() {
        return { text: '', cursor: 0, lossy: false }
      },
    },
    async launchRun(scope, id, mode) {
      calls.launchRun.push({ scope, id, mode })
      if (handlers.launchRun !== undefined) return await handlers.launchRun(scope, id, mode)
      return { ok: true, run: fakeRunRecord({ label: id, kind: 'python' }) }
    },
    async launchToolchains(scope) {
      calls.status.push(scope)
      if (handlers.status !== undefined) return await handlers.status(scope)
      return fullView
    },
    async launchList(scope) {
      calls.launchList.push(scope)
      if (handlers.launchList !== undefined) return await handlers.launchList(scope)
      return { workspaceRoot: '/workspace/a', configs: [], updatedAt: 0 }
    },
    async launchCreateFromAnchor(scope, request) {
      calls.anchor.push({ scope, request })
      if (handlers.anchor !== undefined) return await handlers.anchor(scope, request)
      return { config: fakeLaunchConfig(request) }
    },
    async launchSave(scope, config) {
      calls.launchSave.push({ scope, config })
      if (handlers.launchSave !== undefined) return await handlers.launchSave(scope, config)
      return config
    },
  }
  return { service, calls }
}

function setupRunTools(handlers = {}) {
  const captured = captureTools()
  const fake = makeRunService(handlers)
  registerRunTools(captured.ctx, fake.service)
  return { ...captured, ...fake, runStart: captured.tool('run_start') }
}

function setupLaunchTools(handlers = {}) {
  const captured = captureTools()
  const fake = makeRunService(handlers)
  registerLaunchTools(captured.ctx, fake.service)
  return {
    ...captured,
    ...fake,
    list: captured.tool('run_config_list'),
    add: captured.tool('run_config_add'),
    update: captured.tool('run_config_update'),
  }
}

// ───────────────────────────── run_start：真实 kind ─────────────────────────────

test('run_start：去掉 kind 白名单，python/typescript/npm-script/vue-dev/gradle/custom 等原样传给 service', async () => {
  const t = setupRunTools()
  const cases = [
    { kind: 'python', argv: ['python', 'app.py'] },
    { kind: 'typescript', argv: ['node', 'dist/app.js'] },
    { kind: 'npm-script', argv: ['npm', 'run', 'dev'] },
    { kind: 'vue-dev', argv: ['npm', 'run', 'dev'] },
    { kind: 'gradle', argv: ['./gradlew', 'build'] },
    { kind: 'maven', argv: ['mvn', 'package'] },
    { kind: 'custom', argv: ['./run.sh'] },
    { kind: 'kotlin-run', argv: ['kotlin', 'Main.kt'] },
    { kind: 'node', argv: ['node', 'server.js'] },
    { kind: 'compose', argv: ['docker', 'compose', 'up'] },
    { kind: 'java-application', argv: ['java', '-cp', 'app.jar', 'Main'] },
    { kind: 'spring-boot', argv: ['mvn', 'spring-boot:run'] },
  ]
  for (const item of cases) {
    const value = await t.runStart.execute(
      {
        label: 'svc',
        kind: item.kind,
        module: 'mod',
        argv: item.argv,
        cwd: 'app',
      },
      fakeExec(),
    )
    assert.equal(value.ok, true, item.kind)
    const request = t.calls.start.at(-1).request
    assert.equal(request.kind, item.kind, `${item.kind} must pass through unchanged`)
    assert.deepEqual(request.argv, item.argv)
    assert.equal(request.label, 'svc')
    assert.equal(request.module, 'mod')
    assert.equal(request.cwd, 'app')
    assert.equal(value.next, undefined)
    const rendered = t.runStart.output.render({}, value)[0].text
    assert.match(rendered, /Queued run-1/u)
  }
  assert.equal(t.calls.start.length, cases.length)
})

test('run_start：旧 enum 之外的空字符串由 execute 拒绝（不会悄悄按 custom 启动）', async () => {
  const t = setupRunTools()
  const value = await t.runStart.execute(
    { label: 'svc', kind: '', module: '', argv: ['echo', 'hi'], cwd: '' },
    fakeExec(),
  )
  assert.equal(value.ok, false)
  assert.match(value.reason, /configId/u)
  assert.equal(t.calls.start.length, 0)
})

test('run_start：configId 走 launchRun（不伪造 ad-hoc argv），失败带可操作 next step', async () => {
  const ok = setupRunTools()
  const started = await ok.runStart.execute({ configId: 'cfg_1' }, fakeExec())
  assert.equal(started.ok, true)
  assert.equal(started.run.runId, 'run-1')
  assert.equal(ok.calls.launchRun.length, 1)
  assert.deepEqual(
    { id: ok.calls.launchRun[0].id, mode: ok.calls.launchRun[0].mode },
    { id: 'cfg_1', mode: 'run' },
  )
  assert.equal(ok.calls.launchRun[0].scope.workspaceRoot, '/workspace/a')
  assert.equal(ok.calls.start.length, 0)
  assert.match(ok.runStart.output.render({}, started)[0].text, /Queued run-1/u)

  const failed = setupRunTools({
    async launchRun() {
      return {
        ok: false,
        reason: 'This launch needs the maven toolchain, but none is configured.',
        issue: { kind: 'maven', code: 'toolchain.missing' },
      }
    },
  })
  const value = await failed.runStart.execute({ configId: 'cfg_1' }, fakeExec())
  assert.equal(value.ok, false)
  assert.deepEqual(value.missing, ['maven'])
  assert.match(value.next.join('\n'), /ide_toolchain_status/u)
  assert.match(value.next.join('\n'), /ide_toolchain_configure/u)
  const rendered = failed.runStart.output.render({}, value)[0].text
  assert.match(rendered, /did not start:/u)
  assert.match(rendered, /Missing toolchains: maven/u)
  assert.match(rendered, /- Call ide_toolchain_status/u)

  const throwing = setupRunTools({
    async launchRun() {
      throw new Error('config store exploded')
    },
  })
  const thrown = await throwing.runStart.execute({ configId: 'cfg_9' }, fakeExec())
  assert.equal(thrown.ok, false)
  assert.match(thrown.reason, /Could not launch configuration "cfg_9": config store exploded/u)
})

test('run_start：旧宿主没有 launchRun 时 configId 可读失败，且不调用 start', async () => {
  const captured = captureTools()
  const fake = makeRunService()
  delete fake.service.launchRun
  registerRunTools(captured.ctx, fake.service)
  const value = await captured.tool('run_start').execute({ configId: 'cfg_1' }, fakeExec())
  assert.equal(value.ok, false)
  assert.match(value.reason, /launchRun is unavailable/u)
  assert.equal(fake.calls.start.length, 0)
})

test('run_start：省略 configId 但缺少必填字段时返回可读失败，不调用 start', async () => {
  const t = setupRunTools()
  const missingAll = await t.runStart.execute({ label: 'svc', kind: 'python' }, fakeExec())
  assert.equal(missingAll.ok, false)
  assert.match(missingAll.reason, /configId/u)
  const missingCwd = await t.runStart.execute(
    { label: 'svc', kind: 'python', module: '', argv: ['python', 'a.py'] },
    fakeExec(),
  )
  assert.equal(missingCwd.ok, false)
  assert.equal(t.calls.start.length, 0)
})

// ───────────────────────────── run_start：启动前工具链检查 ─────────────────────────────

test('run_start 预检：缺 maven / gradle / jdk 时不启动并返回结构化失败 + next step', async () => {
  const cases = [
    { kind: 'maven', argv: ['mvn', 'spring-boot:run'], missing: ['maven'] },
    { kind: 'gradle', argv: ['./gradlew', 'build'], missing: ['gradle'] },
    { kind: 'java-application', argv: ['java', '-cp', 'app.jar', 'Main'], missing: ['jdk'] },
    { kind: 'spring-boot', argv: ['mvn', 'spring-boot:run'], missing: ['maven'] },
  ]
  for (const item of cases) {
    const t = setupRunTools({ status: async () => emptyView })
    const value = await t.runStart.execute(
      { label: 'svc', kind: item.kind, module: '', argv: item.argv, cwd: '' },
      fakeExec(),
    )
    assert.equal(value.ok, false, item.kind)
    assert.deepEqual(value.missing, item.missing, item.kind)
    assert.match(value.reason, /workspace .* toolchain/u)
    assert.match(value.reason, /not started/u)
    assert.match(value.next.join('\n'), /ide_toolchain_status/u)
    assert.match(value.next.join('\n'), /ide_toolchain_configure/u)
    assert.match(value.next.join('\n'), /run_start again/u)
    assert.equal(t.calls.start.length, 0, `${item.kind} must not reach service.start`)
    assert.equal(t.calls.status.length, 1, 'preflight must read toolchain status')
    const rendered = t.runStart.output.render({}, value)[0].text
    assert.match(rendered, /did not start:/u)
    assert.match(rendered, new RegExp(`Missing toolchains: ${item.missing[0]}`, 'u'))
    assert.match(rendered, /- Call ide_toolchain_status/u)
  }
})

test('run_start 预检：已有有效解析或项目 wrapper 时不误拦', async () => {
  const resolved = setupRunTools({
    status: async () => ({
      resolved: { maven: 'maven_1' },
      entries: [{ id: 'maven_1', kind: 'maven', path: '/opt/maven/bin/mvn', source: 'manual' }],
      line: '',
      diagnostics: [],
    }),
  })
  const mavenOk = await resolved.runStart.execute(
    { label: 'svc', kind: 'maven', module: '', argv: ['mvn', 'package'], cwd: '' },
    fakeExec(),
  )
  assert.equal(mavenOk.ok, true)
  assert.equal(resolved.calls.start.length, 1)

  // wrapper 条目（resolved 即使为空）也算项目已配置。
  const wrapper = setupRunTools({
    status: async () => ({
      resolved: {},
      entries: [
        { id: 'gradle_w', kind: 'gradle', path: '/workspace/a/gradlew', source: 'detected', label: 'project wrapper', wrapper: true },
      ],
      line: '',
      diagnostics: [],
    }),
  })
  const gradleOk = await wrapper.runStart.execute(
    { label: 'svc', kind: 'gradle', module: '', argv: ['./gradlew', 'test'], cwd: '' },
    fakeExec(),
  )
  assert.equal(gradleOk.ok, true)
  assert.equal(wrapper.calls.start.length, 1)

  const javaOk = setupRunTools({
    status: async () => ({
      resolved: { jdk: 'jdk_1' },
      entries: [{ id: 'jdk_1', kind: 'jdk', path: '/jdks/21', source: 'manual' }],
      line: '',
      diagnostics: [],
    }),
  })
  const javaValue = await javaOk.runStart.execute(
    { label: 'svc', kind: 'java-application', module: '', argv: ['java', '-cp', 'a.jar', 'Main'], cwd: '' },
    fakeExec(),
  )
  assert.equal(javaValue.ok, true)
  assert.equal(javaOk.calls.start.length, 1)
})

test('run_start 预检：非 Java kind 即使工具链缺失也不拦（python/typescript/node/npm-script/vue-dev/custom/compose）', async () => {
  const cases = [
    { kind: 'python', argv: ['python', 'app.py'] },
    { kind: 'typescript', argv: ['node', 'dist/app.js'] },
    { kind: 'node', argv: ['node', 'server.js'] },
    { kind: 'npm-script', argv: ['npm', 'run', 'dev'] },
    { kind: 'vue-dev', argv: ['npm', 'run', 'dev'] },
    { kind: 'custom', argv: ['./run.sh'] },
    { kind: 'compose', argv: ['docker', 'compose', 'up'] },
  ]
  const t = setupRunTools({ status: async () => emptyView })
  for (const item of cases) {
    const value = await t.runStart.execute(
      { label: 'svc', kind: item.kind, module: '', argv: item.argv, cwd: '' },
      fakeExec(),
    )
    assert.equal(value.ok, true, item.kind)
  }
  assert.equal(t.calls.start.length, cases.length)
  assert.equal(t.calls.status.length, 0, 'non-Java kinds skip the toolchain preflight entirely')
})

test('run_start 预检：无法安全判断（kind 非 Java / argv 不可判定）照常启动；视图读取失败 fail-open', async () => {
  // Java kind 但 argv 不是可判定工具链命令（shell 包装）→ 不拦。
  const shell = setupRunTools({ status: async () => emptyView })
  const shellValue = await shell.runStart.execute(
    { label: 'svc', kind: 'maven', module: '', argv: ['bash', '-c', 'mvn package'], cwd: '' },
    fakeExec(),
  )
  assert.equal(shellValue.ok, true)
  assert.equal(shell.calls.start.length, 1)

  // 非 Java kind + 看起来像 mvn 的命令 → 不拦（避免误伤 custom 等）。
  const custom = setupRunTools({ status: async () => emptyView })
  const customValue = await custom.runStart.execute(
    { label: 'svc', kind: 'custom', module: '', argv: ['mvn', 'package'], cwd: '' },
    fakeExec(),
  )
  assert.equal(customValue.ok, true)
  assert.equal(custom.calls.start.length, 1)

  // 工具链视图读取抛错 → 不拦，仍走原启动逻辑。
  const broken = setupRunTools({
    status: async () => {
      throw new Error('toolchain view unavailable')
    },
  })
  const brokenValue = await broken.runStart.execute(
    { label: 'svc', kind: 'maven', module: '', argv: ['mvn', 'package'], cwd: '' },
    fakeExec(),
  )
  assert.equal(brokenValue.ok, true)
  assert.equal(broken.calls.start.length, 1)

  // 老宿主没有 launchToolchains → 不拦。
  const captured = captureTools()
  const legacy = makeRunService()
  delete legacy.service.launchToolchains
  registerRunTools(captured.ctx, legacy.service)
  const legacyValue = await captured.tool('run_start').execute(
    { label: 'svc', kind: 'maven', module: '', argv: ['mvn', 'package'], cwd: '' },
    fakeExec(),
  )
  assert.equal(legacyValue.ok, true)
  assert.equal(legacy.calls.start.length, 1)
})

test('run_start：启动失败时对工具链相关原因追加可操作提示，无关失败不追加', async () => {
  // 预检已有 maven，但真正 spawn 仍可能失败（如路径失效）→ 失败提示带上 status/configure。
  const mvn = setupRunTools({
    async start() {
      return { ok: false, reason: 'spawn mvn ENOENT' }
    },
  })
  const mvnValue = await mvn.runStart.execute(
    { label: 'svc', kind: 'maven', module: '', argv: ['mvn', 'package'], cwd: '' },
    fakeExec(),
  )
  assert.equal(mvnValue.ok, false)
  assert.match(mvnValue.next.join('\n'), /ide_toolchain_status/u)
  assert.match(mvnValue.next.join('\n'), /ide_toolchain_configure/u)
  const mvnRendered = mvn.runStart.output.render({}, mvnValue)[0].text
  assert.match(mvnRendered, /did not start: spawn mvn ENOENT/u)
  assert.match(mvnRendered, /- Call ide_toolchain_status/u)

  // Python 运行失败（未预检，python 不在 Java 预检范围）→ 失败提示也能指向工具链工具。
  const py = setupRunTools({
    async start() {
      return { ok: false, reason: 'spawn python ENOENT' }
    },
  })
  const pyValue = await py.runStart.execute(
    { label: 'svc', kind: 'python', module: '', argv: ['python', 'app.py'], cwd: '' },
    fakeExec(),
  )
  assert.equal(pyValue.ok, false)
  assert.match(pyValue.next.join('\n'), /ide_toolchain_status/u)

  // 无关失败（端口占用）不追加工具链提示。
  const port = setupRunTools({
    async start() {
      return { ok: false, reason: 'port 8080 is already in use' }
    },
  })
  const portValue = await port.runStart.execute(
    { label: 'svc', kind: 'maven', module: '', argv: ['mvn', 'package'], cwd: '' },
    fakeExec(),
  )
  assert.equal(portValue.ok, false)
  assert.equal(portValue.next, undefined)
  assert.doesNotMatch(port.runStart.output.render({}, portValue)[0].text, /ide_toolchain_status/u)

  // 服务抛错也返回可读失败（工具不向外抛）。
  const throwing = setupRunTools({
    async start() {
      throw new Error('registry exploded')
    },
  })
  const thrown = await throwing.runStart.execute(
    { label: 'svc', kind: 'python', module: '', argv: ['python', 'app.py'], cwd: '' },
    fakeExec(),
  )
  assert.equal(thrown.ok, false)
  assert.match(thrown.reason, /Could not start "svc": registry exploded/u)
})

// ───────────────────────────── run_config_add：文件 → want ─────────────────────────────

test('anchorIntentOf：按文件类型选择锚点 want，未知/声明文件给出可读原因', () => {
  assert.deepEqual(anchorIntentOf('src/main/java/com/x/App.java'), { kind: 'anchor', want: 'java' })
  assert.deepEqual(anchorIntentOf('scripts/tool.py'), { kind: 'anchor', want: 'python' })
  for (const file of ['web/app.ts', 'web/app.tsx', 'web/app.mts', 'web/app.cts', 'WEB/APP.TS']) {
    assert.deepEqual(anchorIntentOf(file), { kind: 'anchor', want: 'typescript' }, file)
  }
  assert.deepEqual(anchorIntentOf('web/package.json'), { kind: 'npm-script' })
  assert.deepEqual(anchorIntentOf('web\\package.json'), { kind: 'npm-script' })

  const unknown = anchorIntentOf('docs/README.md')
  assert.equal(unknown.kind, 'unsupported')
  assert.match(unknown.reason, /unsupported entry file type/u)
  assert.match(unknown.reason, /\.java/u)
  assert.match(unknown.reason, /\.py/u)
  assert.match(unknown.reason, /\.ts\/\.tsx\/\.mts\/\.cts/u)
  assert.match(unknown.reason, /package\.json/u)

  const declaration = anchorIntentOf('web/types.d.ts')
  assert.equal(declaration.kind, 'unsupported')
  assert.match(declaration.reason, /declaration file/u)
  const stub = anchorIntentOf('scripts/types.pyi')
  assert.equal(stub.kind, 'unsupported')
})

test('run_config_add：混合文件列表逐文件用正确 want，不支持的文件进入 rejected 且不调用服务', async () => {
  const t = setupLaunchTools()
  const value = await t.add.execute(
    {
      files: [
        'src/Main.java',
        'app/run.py',
        'web/app.ts',
        'web/app.tsx',
        'web/app.mts',
        'web/app.cts',
        'web/package.json',
        'docs/README.md',
        'web/types.d.ts',
      ],
      scripts: ['dev'],
    },
    fakeExec(),
  )
  assert.deepEqual(
    t.calls.anchor.map((call) => ({ file: call.request.file, want: call.request.want, ...(call.request.script === undefined ? {} : { script: call.request.script }) })),
    [
      { file: 'src/Main.java', want: 'java' },
      { file: 'app/run.py', want: 'python' },
      { file: 'web/app.ts', want: 'typescript' },
      { file: 'web/app.tsx', want: 'typescript' },
      { file: 'web/app.mts', want: 'typescript' },
      { file: 'web/app.cts', want: 'typescript' },
      { file: 'web/package.json', want: 'npm-script', script: 'dev' },
    ],
  )
  assert.equal(value.created.length, 7)
  assert.equal(value.reused.length, 0)
  assert.deepEqual(
    value.rejected.map((item) => item.file),
    ['docs/README.md', 'web/types.d.ts'],
  )
  assert.match(value.rejected[0].reason, /unsupported entry file type/u)
  assert.match(value.rejected[0].reason, /\.java/u)
  assert.match(value.rejected[1].reason, /declaration file/u)
  // 非 package.json 不再一律落到 java。
  assert.equal(t.calls.anchor.some((call) => call.request.want === 'java' && !call.request.file.endsWith('.java')), false)
  for (const config of value.created) {
    assert.equal(typeof config.id, 'string')
    assert.equal(typeof config.argv, 'object')
    assert.equal(typeof config.cwd, 'string')
  }
  const rendered = t.add.output.render({}, value)[0].text
  assert.match(rendered, /Created:/u)
  assert.match(rendered, /Rejected:/u)
  assert.match(rendered, /docs\/README\.md: .*supported entry points/u)
  assert.match(rendered, /run_config_list/u)
  assert.match(rendered, /run_start with configId/u)

  // 只有不支持的文件：服务不被调用。
  const t2 = setupLaunchTools()
  const unsupported = await t2.add.execute({ files: ['notes.txt'] }, fakeExec())
  assert.equal(t2.calls.anchor.length, 0)
  assert.equal(unsupported.created.length, 0)
  assert.equal(unsupported.rejected.length, 1)
  assert.ok(unsupported.rejected[0].reason.includes(SUPPORTED_ENTRY_POINT_TYPES))
})

test('run_config_add：package.json 默认建主要脚本（dev/start/serve/watch），命中不到给出可读 rejected', async () => {
  const t = setupLaunchTools()
  const value = await t.add.execute({ files: ['web/package.json'] }, fakeExec())
  assert.deepEqual(
    t.calls.anchor.map((call) => ({ want: call.request.want, script: call.request.script })),
    [
      { want: 'npm-script', script: 'dev' },
      { want: 'npm-script', script: 'start' },
      { want: 'npm-script', script: 'serve' },
      { want: 'npm-script', script: 'watch' },
    ],
  )
  assert.equal(value.created.length, 4)

  const none = setupLaunchTools({
    async anchor() {
      return { reason: 'no such script' }
    },
  })
  const rejected = await none.add.execute({ files: ['web/package.json'] }, fakeExec())
  assert.equal(rejected.created.length, 0)
  assert.equal(rejected.rejected.length, 1)
  assert.match(rejected.rejected[0].reason, /no script named dev \/ start \/ serve \/ watch in this package\.json/u)
})

test('run_config_add：复用已有配置 / 服务返回 rejected / 服务抛错逐文件处理不中断', async () => {
  const t = setupLaunchTools({
    async anchor(scope, request) {
      if (request.file === 'app/run.py') {
        return { config: fakeLaunchConfig(request), reused: true }
      }
      if (request.file === 'bad.java') return { reason: 'the entry point could not be resolved' }
      if (request.file === 'boom.ts') throw new Error('materialize exploded')
      return { config: fakeLaunchConfig(request) }
    },
  })
  const value = await t.add.execute(
    {
      files: ['app/run.py', 'bad.java', 'boom.ts', 'ok.go'],
    },
    fakeExec(),
  )
  assert.equal(value.reused.length, 1)
  assert.equal(value.reused[0].name, 'app/run.py')
  assert.equal(value.created.length, 0)
  assert.deepEqual(
    value.rejected.map((item) => item.file),
    ['bad.java', 'boom.ts', 'ok.go'],
  )
  assert.match(value.rejected[0].reason, /entry point could not be resolved/u)
  assert.match(value.rejected[1].reason, /could not create a configuration: materialize exploded/u)
  assert.match(value.rejected[2].reason, /unsupported entry file type/u)
})

// ───────────────────────────── run_config_list：argv/cwd 可见 ─────────────────────────────

test('run_config_list：返回 argv / cwd / entryPoint / expectedPort，render 带 id 与下一步', async () => {
  const config = {
    id: 'cfg_1',
    name: 'Main',
    kind: 'java-application',
    origin: 'gutter',
    anchor: { file: 'src/Main.java', mainClass: 'com.example.Main', line: 1 },
    cwd: 'backend',
    run: { via: 'java', argv: [], display: 'java com.example.Main', module: '' },
    programArgs: [],
    vmArgs: [],
    env: {},
    port: { mode: 'auto', expected: 8080 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const t = setupLaunchTools({
    async launchList() {
      return { workspaceRoot: '/workspace/a', configs: [config], updatedAt: 1 }
    },
  })
  const value = await t.list.execute({}, fakeExec())
  assert.equal(value.configs.length, 1)
  assert.deepEqual(value.configs[0], {
    id: 'cfg_1',
    name: 'Main',
    kind: 'java-application',
    command: 'java com.example.Main',
    argv: [],
    cwd: 'backend',
    module: '',
    entryPoint: 'com.example.Main',
    expectedPort: 8080,
    autoHotReload: false,
    hotReloadCapable: false,
  })
  const rendered = t.list.output.render({}, value)[0].text
  assert.match(rendered, /- cfg_1  Main \[java-application\] java com\.example\.Main/u)
  assert.match(rendered, /run_start configId/u)

  const empty = setupLaunchTools()
  const emptyValue = await empty.list.execute({}, fakeExec())
  assert.deepEqual(emptyValue.configs, [])
  assert.match(empty.list.output.render({}, emptyValue)[0].text, /No run configurations yet/u)
  assert.match(empty.list.output.render({}, emptyValue)[0].text, /\.py/u)
})

test('run_config_update：把 autoHotReload 持久化到配置（true/false），并返回可读结果', async () => {
  const config = {
    id: 'cfg_1',
    name: 'Main',
    kind: 'java-application',
    origin: 'gutter',
    anchor: { file: 'src/Main.java', mainClass: 'com.example.Main', line: 1 },
    cwd: 'backend',
    run: { via: 'java', argv: [], display: 'java com.example.Main', module: '' },
    programArgs: [],
    vmArgs: [],
    env: {},
    port: { mode: 'auto', expected: 8080 },
    capability: { run: { ok: true }, debug: { ok: true }, dev: { ok: true } },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const t = setupLaunchTools({
    async launchList() {
      return { workspaceRoot: '/workspace/a', configs: [config], updatedAt: 1 }
    },
    async launchSave(_scope, next) {
      return { ...next, capability: config.capability }
    },
  })
  const enabled = await t.update.execute({ configId: 'cfg_1', autoHotReload: true }, fakeExec())
  assert.equal(enabled.ok, true, JSON.stringify(enabled))
  assert.equal(enabled.config.autoHotReload, true)
  assert.equal(enabled.config.hotReloadCapable, true)
  assert.equal(t.calls.launchSave.length, 1)
  assert.equal(t.calls.launchSave[0].config.id, 'cfg_1')
  assert.equal(t.calls.launchSave[0].config.autoHotReload, true)
  assert.equal(t.calls.launchList.length, 1)
  const onText = t.update.output.render({ configId: 'cfg_1' }, enabled)[0].text
  assert.match(onText, /Auto hot reload is ON for cfg_1/u)
  assert.match(onText, /Future normal launches/u)

  const cleared = await t.update.execute({ configId: 'cfg_1', autoHotReload: false }, fakeExec())
  assert.equal(cleared.ok, true)
  assert.equal(cleared.config.autoHotReload, false)
  assert.equal(t.calls.launchSave[1].config.autoHotReload, false)
  assert.match(t.update.output.render({ configId: 'cfg_1' }, cleared)[0].text, /Auto hot reload is OFF/u)
})

test('run_config_update：缺 id / 未知配置 / 宿主拒绝都返回可读失败，不吞异常', async () => {
  const empty = await setupLaunchTools().update.execute({ configId: ' ', autoHotReload: true }, fakeExec())
  assert.equal(empty.ok, false)
  assert.match(empty.reason, /non-empty configId/u)

  const missing = setupLaunchTools({
    async launchList() {
      return { workspaceRoot: '/workspace/a', configs: [], updatedAt: 1 }
    },
  })
  const unknown = await missing.update.execute({ configId: 'cfg_missing', autoHotReload: true }, fakeExec())
  assert.equal(unknown.ok, false)
  assert.match(unknown.reason, /no run configuration with id "cfg_missing"/u)
  assert.match(
    missing.update.output.render({ configId: 'cfg_missing' }, unknown)[0].text,
    /Could not update run configuration cfg_missing/u,
  )

  const rejected = setupLaunchTools({
    async launchList() {
      return {
        workspaceRoot: '/workspace/a',
        configs: [
          {
            id: 'cfg_py',
            name: 'main.py',
            kind: 'python',
            origin: 'gutter',
            cwd: '',
            run: { via: 'python', argv: [], display: 'python main.py' },
            programArgs: [],
            vmArgs: [],
            env: {},
            maxInstances: 1,
            createdAt: '',
            updatedAt: '',
            capability: { run: { ok: true }, debug: { ok: false }, dev: { ok: false } },
          },
        ],
        updatedAt: 1,
      }
    },
    async launchSave() {
      throw new Error('autoHotReload needs a configuration with hot reload support: Hot reload is only wired for direct-java')
    },
  })
  const refused = await rejected.update.execute({ configId: 'cfg_py', autoHotReload: true }, fakeExec())
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /hot reload support/u)
  assert.equal(refused.config, undefined)
})

test('run_start：返回自动热重载结果；attach 失败不把启动判失败', async () => {
  const attached = setupRunTools({
    async launchRun() {
      return {
        ok: true,
        run: fakeRunRecord({ label: 'java-app', kind: 'java-application' }),
        hotReload: { ok: true, state: { runId: 'run-1', phase: 'starting' } },
      }
    },
  })
  const started = await attached.runStart.execute({ configId: 'cfg_1' }, fakeExec())
  assert.equal(started.ok, true)
  assert.equal(started.run.runId, 'run-1')
  assert.equal(started.hotReload.ok, true)
  const text = attached.runStart.output.render({}, started)[0].text
  assert.match(text, /Hot reload: attached automatically/u)
  assert.match(text, /process was not restarted/u)

  const failed = setupRunTools({
    async launchRun() {
      return {
        ok: true,
        run: fakeRunRecord({ label: 'java-app', kind: 'java-application' }),
        hotReload: { ok: false, code: 'missing-pid', reason: 'no process id yet' },
      }
    },
  })
  const startedButNotAttached = await failed.runStart.execute({ configId: 'cfg_1' }, fakeExec())
  assert.equal(startedButNotAttached.ok, true, '进程已经启动，不能因热更新失败判启动失败')
  assert.equal(startedButNotAttached.run.runId, 'run-1')
  assert.equal(startedButNotAttached.hotReload.ok, false)
  const failedText = failed.runStart.output.render({}, startedButNotAttached)[0].text
  assert.match(failedText, /Hot reload: automatic attach failed: no process id yet/u)
  assert.match(failedText, /run is still running/u)
  assert.match(failedText, /dev_attach/u)
})

test('run_ports：指定 runId 时已停止的运行不返回历史端口，未知 id 仍报错', async () => {
  const runs = [
    { id: 'run-live', label: 'live', status: 'running', ports: [{ port: 4100, url: 'http://localhost:4100/', source: 'probe' }] },
    { id: 'run-starting', label: 'starting', status: 'starting', ports: [{ port: 4101, url: 'http://localhost:4101/', source: 'log' }] },
    { id: 'run-dead', label: 'dead', status: 'stopped', ports: [{ port: 4102, url: 'http://localhost:4102/', source: 'probe' }] },
    { id: 'run-failed', label: 'failed', status: 'failed', ports: [{ port: 4103, url: 'http://localhost:4103/', source: 'log' }] },
  ]
  const t = setupRunTools({
    async list() {
      return runs
    },
  })
  const ports = t.tool('run_ports')
  const live = await ports.execute({ runId: 'run-live' }, fakeExec())
  assert.deepEqual(live.ports.map((p) => p.port), [4100])
  const starting = await ports.execute({ runId: 'run-starting' }, fakeExec())
  assert.deepEqual(starting.ports.map((p) => p.port), [4101])
  const dead = await ports.execute({ runId: 'run-dead' }, fakeExec())
  assert.deepEqual(dead.ports, [], 'stopped run must not expose historical ports')
  assert.match(ports.output.render({}, dead)[0].text, /No listening port has been confirmed yet/u)
  const failed = await ports.execute({ runId: 'run-failed' }, fakeExec())
  assert.deepEqual(failed.ports, [])
  const all = await ports.execute({}, fakeExec())
  assert.deepEqual(all.ports.map((p) => p.port).sort((a, b) => a - b), [4100, 4101])
  await assert.rejects(() => ports.execute({ runId: 'missing' }, fakeExec()), /No such run: missing/u)
})
