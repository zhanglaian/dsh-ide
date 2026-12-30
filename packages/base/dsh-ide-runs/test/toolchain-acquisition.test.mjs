/**
 * 工具链 / 构建 v2 接线（W7）：runs 不再有 v1 BuildToolRegistry / ToolchainRegistry；
 * 解析、安装、构建模型全部经 Language Platform 的 RoleGateway。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { isMavenArgv0, launchNeedsMaven, toolchainIssueForLaunch } from '../lib/launch/toolchain-guard.js'
import { createToolchainPort, toolchainResolvedPathOf } from '../lib/launch/toolchain-port.js'
import { fakeFs } from './fake-fs.mjs'

const { RunsService } = await import('../lib/service.js')

// ───────────────────────── 启动守卫（纯函数） ─────────────────────────

test('守卫：via=maven / argv 头是 mvn/mvnw 才需要 Maven；java dev 启动不拦', () => {
  assert.equal(isMavenArgv0('mvn', 'linux'), true)
  assert.equal(isMavenArgv0('/opt/maven/bin/mvn', 'linux'), true)
  assert.equal(isMavenArgv0('./mvnw', 'linux'), true)
  assert.equal(isMavenArgv0('C:\\work\\mvnw.cmd', 'win32'), true)
  assert.equal(isMavenArgv0('java', 'linux'), false)
  assert.equal(launchNeedsMaven({ via: 'maven', mode: 'spawn', argv: [], platform: 'linux' }), true)
  assert.equal(launchNeedsMaven({ via: 'java', mode: 'dev', argv: [], platform: 'linux' }), false)
  assert.equal(launchNeedsMaven({ via: 'command', mode: 'spawn', argv: ['mvn', 'spring-boot:run'], platform: 'linux' }), true)
  assert.equal(launchNeedsMaven({ via: 'command', mode: 'spawn', argv: ['node', 'x'], platform: 'linux' }), false)
})

test('★ 守卫：缺 Maven 时拒绝启动，指向环境设置（不再提已删的环境横幅）', () => {
  const missing = toolchainIssueForLaunch({
    needs: { jdk: false, maven: true },
    resolved: {},
    mvnw: undefined,
    expectedJava: undefined,
  })
  assert.equal(missing?.kind, 'maven')
  assert.equal(missing?.code, 'toolchain.missing')
  assert.deepEqual(missing?.fix, { kind: 'open-settings', section: 'devtools.environment', target: 'maven' })
  assert.equal(
    toolchainIssueForLaunch({ needs: { jdk: false, maven: true }, resolved: {}, mvnw: '/work/shop/mvnw', expectedJava: undefined }),
    undefined,
  )
  assert.equal(
    toolchainIssueForLaunch({ needs: { jdk: false, maven: true }, resolved: { maven: { path: '/opt/mvn' } }, mvnw: undefined, expectedJava: undefined }),
    undefined,
  )
})

// ───────────────────── 工具链窄端口（保持纯函数行为） ─────────────────────

test('★ 工具链端口 resolve：JDK 走核心解析链；插件规格拿上下文事实', async () => {
  const fs = fakeFs(
    { '.dshremote/project.json': JSON.stringify({ version: 1, toolchain: { jdk: '/project/jdk21' } }) },
    '/work/shop',
  )
  const seen = []
  const spec = {
    kind: 'maven',
    async resolve(context) {
      seen.push(context)
      return { path: '/global/maven/bin/mvn', version: '3.9.9' }
    },
  }
  const port = createToolchainPort({
    fs,
    root: '/work/shop',
    platform: 'linux',
    global: { jdkPath: '/global/jdk20' },
    specs: [spec],
    projectToolchain: { maven: '/global/maven' },
  })
  assert.equal((await port.resolve('jdk'))?.path, '/project/jdk21/bin/java')
  assert.deepEqual(await port.resolve('maven'), { path: '/global/maven/bin/mvn', version: '3.9.9' })
  assert.deepEqual(seen[0].projectToolchain, { maven: '/global/maven' })
  assert.equal(await port.resolve('gradle'), undefined)
  assert.equal(await port.resolve('node'), undefined)
})

test('★ 工具链端口：没有注册 Maven 规格 → resolve undefined（合法降级，不崩）', async () => {
  const fs = fakeFs({}, '/w')
  const port = createToolchainPort({ fs, root: '/w', platform: 'linux', global: { jdkPath: '/global/jdk' } })
  assert.equal(await port.resolve('maven'), undefined)
  assert.equal(await port.resolve('node'), undefined)
  assert.deepEqual(Object.keys(port), ['resolve'])
})

test('工具链端口：核心种类投影 —— JDK 解析到 java 可执行文件，未知种类没有兜底', () => {
  assert.deepEqual(toolchainResolvedPathOf({}, 'jdk', 'linux'), undefined)
  assert.deepEqual(
    toolchainResolvedPathOf(
      { jdk: { id: 'jdk_1', kind: 'jdk', path: '/opt/jdk21', source: 'manual', version: '21.0.4' } },
      'jdk',
      'linux',
    ),
    { path: '/opt/jdk21/bin/java', version: '21.0.4' },
  )
})

// ───────────────────── v2 工具链安装 / 服务适配器 ─────────────────────

function toolchainProvider(id, kind, name) {
  return {
    packId: kind,
    descriptor: { id, role: 'toolchain', name, scope: 'workspace', capabilities: ['resolve', 'inspect', 'install'] },
    implementation: { role: 'toolchain', capabilities: ['resolve', 'inspect', 'install'] },
  }
}

function fakeToolchainService({ providers, install }) {
  const calls = { install: [] }
  const platform = { providers: () => providers, provider: (id) => providers.find((p) => p.descriptor.id === id) }
  const gateway = {
    async toolchainInstall(providerId, request, options) {
      calls.install.push({ providerId, request, options })
      return install === undefined ? { ok: true, path: '/home/u/.dsh/dshIDE/toolchains/maven/3.9.9', version: '3.9.9' } : install(providerId, request)
    },
    async toolchainResolve() {
      return undefined
    },
  }
  const ctx = {
    get(name) {
      if (name === 'devtoolsLanguagePlatform') return platform
      if (name === 'devtoolsRoleGateway') return gateway
      return undefined
    },
  }
  return {
    calls,
    service: {
      ctx,
      log: { info() {}, warn() {}, debug() {} },
      installToolchainFor: RunsService.prototype.installToolchainFor,
      toolchainSpec: RunsService.prototype.toolchainSpec,
      toolchainSpecs: RunsService.prototype.toolchainSpecs,
      projectToolchainOf: RunsService.prototype.projectToolchainOf,
      globalSettingsValues: async () => ({}),
      toolchainRoot: () => '/home/u/.dsh/dshIDE/toolchains',
      async workspaceToolchainFor() {
        return { project: { config: {} }, workspace: { resolved: {} } }
      },
      async environmentOf() {
        return { PATH: '/bin' }
      },
    },
  }
}

test('★ service.mavenInstall：v2 toolchain provider install → MavenInstallResult 映射', async () => {
  const fake = fakeToolchainService({
    providers: [toolchainProvider('maven#toolchain', 'maven', 'Maven toolchain')],
  })
  const result = await RunsService.prototype.mavenInstall.call(fake.service, { workspaceRoot: '/w' }, { version: '3.9.9', force: true })
  assert.equal(result.ok, true)
  assert.equal(result.version, '3.9.9')
  assert.equal(result.root, '/home/u/.dsh/dshIDE/toolchains/maven/3.9.9')
  assert.equal(fake.calls.install.length, 1)
  assert.deepEqual(fake.calls.install[0], {
    providerId: 'maven#toolchain',
    request: { root: '/w', platform: process.platform, version: '3.9.9' },
    options: undefined,
  })
})

test('★ service.mavenInstall：没有 v2 Maven provider → 可读失败（不抛）', async () => {
  const fake = fakeToolchainService({ providers: [] })
  const result = await RunsService.prototype.mavenInstall.call(fake.service, { workspaceRoot: '/w' })
  assert.equal(result.ok, false)
  assert.match(result.reason, /no Maven toolchain plugin registered/u)
})

test('★ service.toolchainInstall：失败结果映射 stage / reason', async () => {
  const fake = fakeToolchainService({
    providers: [toolchainProvider('maven#toolchain', 'maven', 'Maven toolchain')],
    install: async () => ({ ok: false, reason: 'offline', logTail: 'network down' }),
  })
  const result = await RunsService.prototype.toolchainInstall.call(fake.service, { workspaceRoot: '/w' }, 'maven', { version: '3.9.9' }, undefined)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'offline')
  assert.equal(result.hint, 'Check the toolchain settings and retry.')
})

test('★ service.toolchainInstall：没有该 kind 的 v2 provider → 可读失败', async () => {
  const fake = fakeToolchainService({ providers: [] })
  const result = await RunsService.prototype.toolchainInstall.call(fake.service, { workspaceRoot: '/w' }, 'maven', undefined, undefined)
  assert.equal(result.ok, false)
  assert.match(result.reason, /no maven toolchain plugin registered/u)
})

// ───────────────────── buildToolFor：v2 BuildProvider 适配 ─────────────────────

test('★ buildToolFor：v2 buildDetect 命中 → BuildToolContribution 经 RoleGateway 委派', async () => {
  const calls = []
  const provider = {
    packId: 'maven',
    descriptor: { id: 'maven#build', role: 'build', name: 'Maven build', scope: 'workspace', capabilities: ['detect', 'projectModel', 'classpath', 'compile'] },
    implementation: {},
  }
  const platform = {
    providers: () => [provider],
    provider: (id) => (id === 'maven#build' ? provider : undefined),
  }
  const gateway = {
    async buildDetect(request) {
      calls.push({ method: 'detect', request })
      return { providerId: 'maven#build', detected: true, issues: [] }
    },
    async buildProjectModel(providerId, request) {
      calls.push({ method: 'projectModel', providerId, request })
      return { units: [], warnings: [] }
    },
    async buildUnitForFile(providerId) {
      calls.push({ method: 'unitForFile', providerId })
      return undefined
    },
    async buildClasspath(providerId) {
      calls.push({ method: 'classpath', providerId })
      return { entries: [], warnings: [] }
    },
    async buildCompile(providerId) {
      calls.push({ method: 'compile', providerId })
      return { ok: true, ms: 2, diagnostics: [{ uri: 'A.java', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 'error', message: 'x' }] }
    },
  }
  const service = {
    ctx: {
      get(name) {
        if (name === 'devtoolsLanguagePlatform') return platform
        if (name === 'devtoolsRoleGateway') return gateway
        return undefined
      },
    },
    log: { info() {}, warn() {}, debug() {} },
    async workspaceToolchainFor() {
      return {
        project: { config: {}, diagnostics: [] },
        workspace: { registry: { get: () => undefined, list: () => [] }, resolved: {} },
      }
    },
    async environmentOf() {
      return { PATH: '/bin' }
    },
    projectToolchainOf: RunsService.prototype.projectToolchainOf,
    async jdkPathGlobal() {
      return undefined
    },
    async nodePathGlobal() {
      return undefined
    },
    async globalSettingsValues() {
      return {}
    },
    probeFs() {
      return { exists: async () => false }
    },
    buildToolFor: RunsService.prototype.buildToolFor,
    resolveBuildPortFor: RunsService.prototype.resolveBuildPortFor,
    toolchainSpecs: RunsService.prototype.toolchainSpecs,
    toolchainSpec: RunsService.prototype.toolchainSpec,
    projectToolchainOf: RunsService.prototype.projectToolchainOf,
  }
  const build = await RunsService.prototype.buildToolFor.call(service, '/w')
  assert.ok(build !== undefined)
  assert.equal(build.contribution.id, 'maven')
  assert.equal(build.contribution.label, 'Maven build')
  const model = await build.contribution.projectModel(build.ctx)
  assert.deepEqual(model, { units: [], warnings: [] })
  const compiled = await build.contribution.compile(build.ctx, { id: 'u', dir: '', name: 'root', kind: 'project', sourceRoots: [], outputDirs: [], resourceDirs: [] })
  assert.equal(compiled.ok, true)
  assert.equal(compiled.diagnostics?.[0]?.path, 'A.java')
  assert.deepEqual(calls.map((c) => c.method), ['detect', 'projectModel', 'compile'])
  assert.equal(calls[1].providerId, 'maven#build')
})

test('★ buildToolFor：没有 build provider 命中 → undefined（合法降级）', async () => {
  const platform = { providers: () => [], provider: () => undefined }
  const gateway = { async buildDetect() { return { detected: false, issues: [] } } }
  const service = {
    ctx: {
      get(name) {
        return name === 'devtoolsLanguagePlatform' ? platform : name === 'devtoolsRoleGateway' ? gateway : undefined
      },
    },
    log: { info() {}, warn() {}, debug() {} },
    async workspaceToolchainFor() {
      return { project: { config: {}, diagnostics: [] }, workspace: { resolved: {} } }
    },
    async environmentOf() {
      return {}
    },
    buildToolFor: RunsService.prototype.buildToolFor,
  }
  assert.equal(await RunsService.prototype.buildToolFor.call(service, '/w'), undefined)
})
