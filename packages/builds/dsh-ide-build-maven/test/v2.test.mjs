/**
 * Maven 构建包 v2（W5）：manifest 对账、角色解析、build（detect/projectModel/
 * unitForFile/classpath/compile/lspSettings）、toolchain（resolve/inspect/install）、
 * run（templates/resolveArgv）适配。不要求真实 Maven / JDK。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const LIB_ROOT = new URL(process.env.DSH_W5_LIB_ROOT ?? '../lib/', import.meta.url)
const PACK_JSON = new URL(process.env.DSH_W5_PACK_JSON ?? '../dsh-pack.json', import.meta.url)

const { LanguagePlatform } = await import(
  '../../../base/dsh-ide-languages/lib/host/kernel.js'
)
const { RoleGateway } = await import(
  '../../../base/dsh-ide-languages/lib/host/role-gateway.js'
)
const sharedV2 = await import('@zhangzhian/dsh-ide-shared/language-v2')
const mavenV2 = await import(new URL('v2/index.js', LIB_ROOT))
const { fakeFs } = await import('./fake-fs.mjs')

/** 调 provider 方法的最小调用上下文。 */
function callContext(providerId, logs = []) {
  return {
    root: '/w',
    providerId,
    signal: new AbortController().signal,
    log: (level, message) => logs.push(`${level}:${message}`),
  }
}

/** 一个带根 pom + 一个模块的最小 Maven 工作区。 */
function mavenTree() {
  return {
    'pom.xml':
      '<project><artifactId>shop</artifactId><packaging>pom</packaging><modules><module>order-service</module></modules></project>',
    'order-service/pom.xml':
      '<project><parent><artifactId>shop</artifactId></parent><artifactId>order-service</artifactId></project>',
  }
}

/** 注册 Maven v2 的临时平台。 */
function fresh(options = {}) {
  const platform = new LanguagePlatform()
  const dispose = mavenV2.registerMavenV2(platform, options)
  return { platform, dispose }
}

test('manifest：dsh-pack.json 与 TS 常量一致，validateManifest 通过，id=maven 且无语言身份', () => {
  const file = JSON.parse(readFileSync(PACK_JSON, 'utf8'))
  assert.deepEqual(file, mavenV2.MAVEN_V2_MANIFEST)
  const result = sharedV2.validateManifest(file)
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  assert.equal(file.id, 'maven')
  assert.equal(file.languages, undefined, '构建包没有语言身份')
  assert.equal(file.editor, undefined)
  assert.deepEqual(
    file.providers.map((provider) => `${provider.role}:${provider.id}:${provider.scope}`),
    ['build:build:workspace', 'toolchain:toolchain:workspace', 'run:run:workspace'],
  )
  assert.deepEqual(
    file.providers.find((provider) => provider.id === 'build').capabilities,
    ['detect', 'projectModel', 'classpath', 'compile'],
  )
  assert.deepEqual(
    file.providers.find((provider) => provider.id === 'toolchain').capabilities,
    ['resolve', 'inspect', 'install'],
  )
  assert.deepEqual(
    file.providers.find((provider) => provider.id === 'run').capabilities,
    ['templates', 'resolveArgv'],
    'v1 运行贡献没有 preparations，不声明 prepare',
  )
})

test('registerMavenV2：reconcile ok，build/toolchain/run 角色解析命中，注销干净', () => {
  const { platform, dispose } = fresh()
  const reconciliation = platform.reconcile('maven')
  assert.equal(
    reconciliation.ok,
    true,
    reconciliation.issues.map((issue) => `${issue.path}:${issue.code}:${issue.message}`).join('; '),
  )
  assert.equal(platform.languageOf('pom.xml'), undefined)
  assert.deepEqual(platform.resolveRoleProviders('build'), ['maven#build'])
  assert.deepEqual(platform.resolveRoleProviders('build', { languageId: 'java' }), ['maven#build'])
  assert.deepEqual(platform.resolveRoleProviders('build', { capability: 'compile' }), [
    'maven#build',
  ])
  assert.deepEqual(platform.resolveRoleProviders('toolchain'), ['maven#toolchain'])
  assert.deepEqual(platform.resolveRoleProviders('toolchain', { capability: 'install' }), [
    'maven#toolchain',
  ])
  assert.deepEqual(platform.resolveRoleProviders('run', { languageId: 'java' }), ['maven#run'])
  dispose()
  dispose()
  assert.equal(platform.providers().length, 0)
  assert.equal(platform.manifestOf('maven'), undefined)
  assert.equal(platform.reconcile('maven').ok, false)
})

test('build：真实 Maven 贡献 detect/projectModel/unitForFile（内存 fake fs）', async () => {
  const fs = fakeFs(mavenTree(), '/fake')
  const { platform, dispose } = fresh({
    fs: () => fs,
    subprocess: () => undefined,
    mavenCommand: () => '',
  })
  const gateway = new RoleGateway(platform)
  const request = { root: '/fake', platform: 'linux', env: {} }
  const detected = await gateway.buildDetect(request)
  assert.deepEqual(detected, { providerId: 'maven#build', detected: true, issues: [] })
  const model = await gateway.buildProjectModel('maven#build', request)
  assert.deepEqual(
    model.units.map((unit) => ({ id: unit.id, dir: unit.dir, kind: unit.kind })),
    [
      { id: 'maven:', dir: '', kind: 'project' },
      { id: 'maven:order-service', dir: 'order-service', kind: 'module' },
    ],
  )
  assert.deepEqual(model.warnings, [])
  const unit = await gateway.buildUnitForFile('maven#build', {
    ...request,
    file: 'order-service/src/main/java/com/shop/App.java',
  })
  assert.equal(unit.dir, 'order-service')
  // 不在任何模块的文件归根单元；工作区外文件不属于任何单元。
  const rootUnit = await gateway.buildUnitForFile('maven#build', {
    ...request,
    file: 'README.md',
  })
  assert.equal(rootUnit.dir, '')
  assert.equal(
    await gateway.buildUnitForFile('maven#build', { ...request, file: '/elsewhere/A.java' }),
    undefined,
  )
  dispose()
})

test('build：非 Maven 工作区 detect=false；无 fs 时模型为空 + 可读告警（不抛）', async () => {
  const fs = fakeFs({ 'README.md': 'hi' }, '/none')
  const { platform, dispose } = fresh({ fs: () => fs, subprocess: () => undefined })
  const gateway = new RoleGateway(platform)
  const request = { root: '/none', platform: 'linux', env: {} }
  const detected = await gateway.buildDetect(request)
  assert.equal(detected.detected, false)
  assert.deepEqual(detected.issues, [])
  const model = await gateway.buildProjectModel('maven#build', request)
  assert.ok(Array.isArray(model.warnings), '非 Maven 工作区也给可读模型（不抛）')

  const noFs = fresh()
  const gatewayNoFs = new RoleGateway(noFs.platform)
  const noFsDetected = await gatewayNoFs.buildDetect({
    root: '/w',
    platform: 'linux',
    env: {},
  })
  assert.equal(noFsDetected.detected, false)
  const noFsModel = await gatewayNoFs.buildProjectModel('maven#build', {
    root: '/w',
    platform: 'linux',
    env: {},
  })
  assert.deepEqual(noFsModel.units, [])
  assert.equal(noFsModel.warnings[0].code, 'fs-unavailable')
  noFs.dispose()
  dispose()
})

test('build：classpath / compile / lspSettings 包装 v1 贡献并映射诊断与命令 DTO', async () => {
  const calls = []
  const unit = {
    id: 'stub:',
    dir: '',
    name: 'stub',
    kind: 'project',
    sourceRoots: ['src/main/java'],
    outputDirs: ['target/classes'],
    resourceDirs: ['src/main/resources'],
  }
  const stubTool = {
    id: 'maven',
    label: 'Stub Maven',
    buildFiles: ['pom.xml'],
    async detect(ctx) {
      calls.push(['detect', ctx.root, ctx.platform])
      return true
    },
    async projectModel() {
      return { units: [unit], warnings: [] }
    },
    async unitForFile(_ctx, file) {
      calls.push(['unitForFile', file])
      return unit
    },
    async classpath(ctx, passedUnit) {
      calls.push(['classpath', ctx.root, ctx.platform, passedUnit.id])
      return { entries: ['/repo/a.jar'], systemEntries: ['/jdk/lib'], warnings: [] }
    },
    async compile(ctx, passedUnit) {
      calls.push(['compile', ctx.root, ctx.platform, passedUnit.id])
      return {
        ok: true,
        ms: 12,
        output: 'compiled',
        initialLog: 'Before launch: mvn compile',
        diagnostics: [
          {
            path: 'src\\A.java',
            line: 1,
            character: 2,
            endLine: 1,
            endCharacter: 5,
            severity: 'info',
            message: 'note',
            source: 'javac',
          },
        ],
        command: { label: 'mvn compile', argv: ['mvn', 'compile'], cwd: '/w', exitCode: 0 },
      }
    },
    async lspSettings() {
      return { javaTarget: { level: '17' }, mavenUserSettings: '/home/u/.m2/settings.xml' }
    },
  }
  const { platform, dispose } = fresh({ buildTool: stubTool })
  const gateway = new RoleGateway(platform)
  const request = { root: '/w', platform: 'linux', env: {} }
  const detected = await gateway.buildDetect(request)
  assert.deepEqual(detected, { providerId: 'maven#build', detected: true, issues: [] })
  assert.deepEqual(
    (await gateway.buildProjectModel('maven#build', request)).units.map((entry) => entry.id),
    ['stub:'],
  )
  assert.equal(
    (await gateway.buildUnitForFile('maven#build', { ...request, file: 'src/A.java' })).id,
    'stub:',
  )
  assert.deepEqual(
    await gateway.buildClasspath('maven#build', { ...request, unit }),
    { entries: ['/repo/a.jar'], systemEntries: ['/jdk/lib'], warnings: [] },
  )
  const compiled = await gateway.buildCompile('maven#build', { ...request, unit })
  assert.equal(compiled.ok, true)
  assert.equal(compiled.ms, 12)
  assert.equal(compiled.output, 'compiled')
  assert.equal(compiled.initialLog, 'Before launch: mvn compile')
  assert.equal(compiled.command.label, 'mvn compile')
  assert.deepEqual(compiled.command.argv, ['mvn', 'compile'])
  assert.equal(compiled.command.exitCode, 0)
  assert.equal(compiled.command.cwd, undefined, 'v2 CompileCommand 没有 cwd 字段')
  assert.deepEqual(compiled.diagnostics, [
    {
      uri: 'src/A.java',
      range: {
        start: { line: 1, character: 2 },
        end: { line: 1, character: 5 },
      },
      severity: 'information',
      source: 'javac',
      message: 'note',
    },
  ])
  const implementation = platform.provider('maven#build').implementation
  assert.deepEqual(await implementation.lspSettings(request, callContext('maven#build')), {
    javaTarget: { level: '17' },
    mavenUserSettings: '/home/u/.m2/settings.xml',
  })
  assert.ok(calls.some((call) => call[0] === 'classpath'))
  assert.ok(calls.some((call) => call[0] === 'compile'))
  dispose()
})

test('toolchain：真实 Maven 规格 resolve（wrapper / 项目配置 / 全局）/ inspect；不可用返回 undefined', async () => {
  const fs = fakeFs({ ...mavenTree(), mvnw: '' }, '/fake')
  const { platform, dispose } = fresh({ fs: () => fs, subprocess: () => undefined })
  const toolchain = platform.provider('maven#toolchain').implementation
  const ctx = callContext('maven#toolchain')
  const wrapper = await toolchain.resolve(
    { root: '/fake', platform: 'linux', env: {} },
    ctx,
  )
  assert.equal(wrapper.kind, 'maven')
  assert.equal(wrapper.path, '/fake/mvnw')
  assert.equal(wrapper.source, 'project')
  const inspected = await toolchain.inspect(
    { root: '/fake', platform: 'linux', env: {} },
    ctx,
  )
  assert.equal(inspected.available, true)
  assert.equal(inspected.path, '/fake/mvnw')
  assert.equal(inspected.version, undefined, '无 subprocess 时版本未知但可用，不抛')

  const fromProject = await toolchain.resolve(
    {
      root: '/other',
      platform: 'linux',
      env: {},
      project: { toolchain: { maven: '/custom/maven' } },
      global: { command: '/global/mvn' },
    },
    ctx,
  )
  assert.equal(fromProject.path, '/custom/maven/bin/mvn')
  assert.equal(fromProject.source, 'project')
  const fromFlatProject = await toolchain.resolve(
    { root: '/other', platform: 'linux', env: {}, project: { maven: '/flat/maven' } },
    ctx,
  )
  assert.equal(fromFlatProject.path, '/flat/maven/bin/mvn')
  const fromGlobal = await toolchain.resolve(
    {
      root: '/other',
      platform: 'linux',
      env: {},
      project: { toolchain: {} },
      global: { command: '/global/mvn' },
    },
    ctx,
  )
  assert.equal(fromGlobal.path, '/global/mvn')
  assert.equal(fromGlobal.source, 'global')

  assert.equal(await toolchain.resolve({ root: '/none', platform: 'linux', env: {} }, ctx), undefined)
  const unavailable = await toolchain.inspect(
    { root: '/none', platform: 'linux', env: {} },
    ctx,
  )
  assert.equal(unavailable.available, false)
  assert.match(unavailable.reason, /Maven toolchain/u)
  dispose()
})

test('toolchain：install / inspect 委派 v1 规格；toolchainRoot、version、env 映射', async () => {
  const calls = []
  const stubSpec = {
    kind: 'maven',
    label: 'Stub Maven',
    settings: [],
    normalizePath: (raw) => raw,
    probeVersion: async () => '3.9.9',
    resolve: async () => ({ path: '/stub/mvn', source: 'global' }),
    envOf: () => ({ MAVEN_HOME: '/stub', PATH: '/stub/bin' }),
    install: async (options, ctx) => {
      calls.push([options, ctx])
      return { ok: true, value: '/stub-install', version: '3.9.9' }
    },
  }
  const { platform, dispose } = fresh({
    toolchainSpec: stubSpec,
    toolchainRoot: () => '/roots/toolchains',
  })
  const toolchain = platform.provider('maven#toolchain').implementation
  const ctx = callContext('maven#toolchain')
  assert.deepEqual(await toolchain.resolve({ root: '/w', platform: 'linux', env: {} }, ctx), {
    kind: 'maven',
    path: '/stub/mvn',
    source: 'global',
    env: { MAVEN_HOME: '/stub', PATH: '/stub/bin' },
  })
  assert.deepEqual(await toolchain.inspect({ root: '/w', platform: 'linux', env: {} }, ctx), {
    available: true,
    path: '/stub/mvn',
    version: '3.9.9',
  })
  assert.deepEqual(
    await toolchain.install({ root: '/w', platform: 'linux', version: '3.9.9' }, ctx),
    { ok: true, path: '/stub-install', version: '3.9.9' },
  )
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0][0], { version: '3.9.9' })
  assert.equal(calls[0][1].root, '/w')
  assert.equal(calls[0][1].platform, 'linux')
  assert.equal(calls[0][1].toolchainRoot, '/roots/toolchains')
  assert.equal(calls[0][1].projectToolchain.maven, undefined)
  dispose()
})

test('run：模板映射 v1 runTypes；resolveArgv 支持显式 argv / fallback v1 生成器 / 可读失败', async () => {
  const fs = fakeFs({ mvnw: '' }, '/w')
  const { platform, dispose } = fresh({ fs: () => fs, subprocess: () => undefined })
  const provider = platform.provider('maven#run').implementation
  const ctx = callContext('maven#run')
  const templates = await provider.templates({ root: '/w' }, ctx)
  assert.deepEqual(templates, [
    {
      id: 'maven-goal',
      label: 'Maven goal',
      via: 'maven',
      configSchema: {
        version: 1,
        fields: [{ id: 'command' }, { id: 'port' }],
      },
    },
  ])
  const failures = await provider.resolveArgv(
    { root: '/w', templateId: 'missing', config: {}, platform: 'linux' },
    ctx,
  )
  assert.equal(failures.ok, false)
  assert.equal(failures.kind, 'configuration')

  const direct = await provider.resolveArgv(
    {
      root: '/w',
      templateId: 'maven-goal',
      config: { run: { via: 'maven', argv: ['mvn', 'compile'], display: 'mvn compile' } },
      platform: 'linux',
    },
    ctx,
  )
  assert.deepEqual(direct, {
    ok: true,
    argv: ['mvn', 'compile'],
    display: 'mvn compile',
  })

  const noArgv = await provider.resolveArgv(
    { root: '/w', templateId: 'maven-goal', config: { run: { via: 'maven', argv: [] } }, platform: 'linux' },
    ctx,
  )
  assert.equal(noArgv.ok, false)
  assert.equal(noArgv.kind, 'configuration')
  assert.match(noArgv.reason, /no argv resolver/u)

  // 自定义运行贡献：带 fallback 的模板走 via 的 v1 fallbackArguments 生成器。
  const fallbackCalls = []
  const fallbackProvider = mavenV2.createMavenRunProvider({
    id: 'custom',
    runTypes: [
      {
        id: 'spring-boot',
        label: 'Spring Boot (custom)',
        via: 'java',
        fallback: { via: 'maven' },
      },
    ],
    vias: [
      {
        id: 'maven',
        label: 'Maven',
        mode: 'spawn',
        fallbackArguments: async (input) => {
          fallbackCalls.push(input)
          return {
            argv: [
              'mvn',
              ...(input.module === '' ? [] : ['-pl', input.module]),
              'spring-boot:run',
              ...(input.mainClass === undefined
                ? []
                : [`-Dspring-boot.run.main-class=${input.mainClass}`]),
            ],
            display: 'mvn spring-boot:run',
          }
        },
      },
    ],
  })
  const fallback = await fallbackProvider.resolveArgv(
    {
      root: '/w',
      templateId: 'spring-boot',
      config: {
        anchor: { mainClass: 'com.shop.Main' },
        run: { via: 'java', argv: [], module: 'order-service' },
      },
      toolchain: { buildTool: '/opt/mvn' },
      platform: 'linux',
    },
    ctx,
  )
  assert.equal(fallback.ok, true)
  assert.deepEqual(fallback.argv, [
    'mvn',
    '-pl',
    'order-service',
    'spring-boot:run',
    '-Dspring-boot.run.main-class=com.shop.Main',
  ])
  assert.equal(fallback.display, 'mvn spring-boot:run')
  assert.equal(fallbackCalls[0].root, '/w')
  assert.equal(fallbackCalls[0].module, 'order-service')
  assert.equal(fallbackCalls[0].mainClass, 'com.shop.Main')
  assert.equal(fallbackCalls[0].toolchainCommand, '/opt/mvn')

  const missingFallback = mavenV2.createMavenRunProvider({
    id: 'custom',
    runTypes: [
      {
        id: 'spring-boot',
        label: 'Spring Boot (custom)',
        via: 'java',
        fallback: { via: 'maven' },
      },
    ],
    vias: [],
  })
  const failed = await missingFallback.resolveArgv(
    { root: '/w', templateId: 'spring-boot', config: {}, platform: 'linux' },
    ctx,
  )
  assert.equal(failed.ok, false)
  assert.equal(failed.kind, 'configuration')
  assert.match(failed.reason, /argv generator/u)
  dispose()
})
