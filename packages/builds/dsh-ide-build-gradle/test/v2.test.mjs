/**
 * Gradle 构建包 v2（W5）：manifest 对账、角色解析、build（detect/projectModel/
 * unitForFile/classpath/compile/lspSettings）、toolchain（resolve/inspect/install）、
 * run（templates/resolveArgv）适配。不要求真实 Gradle / JDK。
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
const gradleV2 = await import(new URL('v2/index.js', LIB_ROOT))
const { createGradleRunContributions } = await import(new URL('run-contributions.js', LIB_ROOT))

/** 调 provider 方法的最小调用上下文。 */
function callContext(providerId, logs = []) {
  return {
    root: '/w',
    providerId,
    signal: new AbortController().signal,
    log: (level, message) => logs.push(`${level}:${message}`),
  }
}

/** 内存 fake fs（路径语义与 dsh-fs-local / Maven fake-fs 同一口径）。 */
function fakeFs(tree, root = '/fake') {
  const normalize = (value) => {
    const parts = []
    for (const segment of value.split('/')) {
      if (segment === '' || segment === '.') continue
      if (segment === '..') parts.pop()
      else parts.push(segment)
    }
    return `/${parts.join('/')}`
  }
  const files = new Map()
  const dirs = new Set([normalize(root)])
  for (const [file, content] of Object.entries(tree)) {
    const absolute = normalize(`${root}/${file}`)
    files.set(absolute, content)
    const parts = absolute.split('/')
    for (let index = 2; index < parts.length; index += 1) {
      dirs.add(parts.slice(0, index).join('/'))
    }
  }
  return {
    async resolve(target, options = {}) {
      const cwd = options.cwd ?? root
      return normalize(target.startsWith('/') ? target : `${cwd}/${target}`)
    },
    async stat(target) {
      const path = normalize(target)
      if (files.has(path)) return { type: 'file', size: Buffer.byteLength(files.get(path), 'utf8') }
      if (dirs.has(path)) return { type: 'directory' }
      return undefined
    },
    async readText(target) {
      const path = normalize(target)
      if (!files.has(path)) throw new Error(`FS_NOT_FOUND: ${path}`)
      return files.get(path)
    },
    async listDir(target) {
      const path = normalize(target)
      if (!dirs.has(path)) throw new Error(`FS_NOT_FOUND: ${path}`)
      const names = new Set()
      for (const file of files.keys()) {
        if (file.startsWith(`${path}/`)) names.add(file.slice(path.length + 1).split('/')[0])
      }
      for (const dir of dirs) {
        if (dir.startsWith(`${path}/`)) names.add(dir.slice(path.length + 1).split('/')[0])
      }
      return [...names]
        .filter((name) => name !== '')
        .map((name) => {
          const child = `${path}/${name}`
          return {
            name,
            type: files.has(child) ? 'file' : 'directory',
            target: child,
            size: files.has(child) ? Buffer.byteLength(files.get(child), 'utf8') : undefined,
          }
        })
        .sort((left, right) => (left.name < right.name ? -1 : 1))
    },
  }
}

/** 一个有 settings/build 文件与 wrapper 的 Gradle 工作区。 */
function gradleTree() {
  return {
    'build.gradle': "plugins { id 'java' }\n",
    'settings.gradle': "include 'order-service'\n",
    'order-service/build.gradle': '',
    gradlew: '',
  }
}

/** 注册 Gradle v2 的临时平台。 */
function fresh(options = {}) {
  const platform = new LanguagePlatform()
  const dispose = gradleV2.registerGradleV2(platform, options)
  return { platform, dispose }
}

test('manifest：dsh-pack.json 与 TS 常量一致，validateManifest 通过，id=gradle 且无语言身份', () => {
  const file = JSON.parse(readFileSync(PACK_JSON, 'utf8'))
  assert.deepEqual(file, gradleV2.GRADLE_V2_MANIFEST)
  const result = sharedV2.validateManifest(file)
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  assert.equal(file.id, 'gradle')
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

test('registerGradleV2：reconcile ok，build/toolchain/run 角色解析命中，注销干净', () => {
  const { platform, dispose } = fresh()
  const reconciliation = platform.reconcile('gradle')
  assert.equal(
    reconciliation.ok,
    true,
    reconciliation.issues.map((issue) => `${issue.path}:${issue.code}:${issue.message}`).join('; '),
  )
  assert.equal(platform.languageOf('build.gradle'), undefined)
  assert.deepEqual(platform.resolveRoleProviders('build'), ['gradle#build'])
  assert.deepEqual(platform.resolveRoleProviders('build', { capability: 'compile' }), [
    'gradle#build',
  ])
  assert.deepEqual(platform.resolveRoleProviders('toolchain'), ['gradle#toolchain'])
  assert.deepEqual(platform.resolveRoleProviders('run', { languageId: 'java' }), ['gradle#run'])
  dispose()
  dispose()
  assert.equal(platform.providers().length, 0)
  assert.equal(platform.manifestOf('gradle'), undefined)
  assert.equal(platform.reconcile('gradle').ok, false)
})

test('build：真实 Gradle 贡献 detect/projectModel/unitForFile（内存 fake fs）', async () => {
  const fs = fakeFs(gradleTree(), '/fake')
  const { platform, dispose } = fresh({
    fs: () => fs,
    subprocess: () => undefined,
  })
  const gateway = new RoleGateway(platform)
  const request = { root: '/fake', platform: 'linux', env: {} }
  const detected = await gateway.buildDetect(request)
  assert.deepEqual(detected, { providerId: 'gradle#build', detected: true, issues: [] })
  const model = await gateway.buildProjectModel('gradle#build', request)
  assert.deepEqual(
    model.units.map((unit) => ({ id: unit.id, dir: unit.dir, kind: unit.kind })),
    [
      { id: '(root)', dir: '', kind: 'project' },
      { id: 'order-service', dir: 'order-service', kind: 'module' },
    ],
  )
  assert.deepEqual(model.warnings, [])
  const unit = await gateway.buildUnitForFile('gradle#build', {
    ...request,
    file: 'order-service/src/main/java/com/shop/App.java',
  })
  assert.equal(unit.dir, 'order-service')
  const rootUnit = await gateway.buildUnitForFile('gradle#build', {
    ...request,
    file: 'README.md',
  })
  assert.equal(rootUnit.dir, '')
  assert.equal(
    await gateway.buildUnitForFile('gradle#build', { ...request, file: '/elsewhere/A.java' }),
    undefined,
  )

  const nonGradleFs = fakeFs({ 'README.md': 'hi' }, '/none')
  const nonGradle = fresh({ fs: () => nonGradleFs, subprocess: () => undefined })
  const detectedNone = await new RoleGateway(nonGradle.platform).buildDetect({
    root: '/none',
    platform: 'linux',
    env: {},
  })
  assert.equal(detectedNone.detected, false)
  const noFs = fresh()
  const noFsModel = await new RoleGateway(noFs.platform).buildProjectModel('gradle#build', {
    root: '/w',
    platform: 'linux',
    env: {},
  })
  assert.deepEqual(noFsModel.units, [])
  assert.equal(noFsModel.warnings[0].code, 'gradle.no-fs')
  noFs.dispose()
  nonGradle.dispose()
  dispose()
})

test('build：classpath / compile / lspSettings 包装 v1 贡献并映射 DTO；toolchain 端口可用', async () => {
  const calls = []
  const resolvedPaths = []
  const unit = {
    id: 'stub:',
    dir: '',
    name: 'stub',
    kind: 'project',
    sourceRoots: ['src/main/java'],
    outputDirs: ['build/classes/java/main'],
    resourceDirs: ['src/main/resources'],
  }
  const stubTool = {
    id: 'gradle',
    label: 'Stub Gradle',
    buildFiles: ['build.gradle'],
    async detect(ctx) {
      const resolved = await ctx.toolchain.resolve('gradle')
      resolvedPaths.push(resolved?.path)
      calls.push(['detect', ctx.root, ctx.platform, resolved?.path])
      return resolved?.path === '/fake/gradlew'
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
        initialLog: 'Before launch: ./gradlew :classes',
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
        command: {
          label: './gradlew :classes',
          argv: ['./gradlew', ':classes'],
          cwd: '/w',
          exitCode: 0,
        },
      }
    },
    async lspSettings() {
      return { javaTarget: { level: '17' } }
    },
  }
  const fs = fakeFs(gradleTree(), '/fake')
  const { platform, dispose } = fresh({
    buildTool: stubTool,
    fs: () => fs,
    subprocess: () => undefined,
  })
  const gateway = new RoleGateway(platform)
  const request = { root: '/fake', platform: 'linux', env: {} }
  const detected = await gateway.buildDetect(request)
  assert.deepEqual(detected, { providerId: 'gradle#build', detected: true, issues: [] })
  assert.deepEqual(resolvedPaths, ['/fake/gradlew'], 'build→toolchain 端口经 v2 toolchain provider 解析')

  const model = await gateway.buildProjectModel('gradle#build', request)
  assert.deepEqual(model.units.map((entry) => entry.id), ['stub:'])
  assert.equal(
    (await gateway.buildUnitForFile('gradle#build', { ...request, file: 'src/A.java' })).id,
    'stub:',
  )
  assert.deepEqual(
    await gateway.buildClasspath('gradle#build', { ...request, unit }),
    { entries: ['/repo/a.jar'], systemEntries: ['/jdk/lib'], warnings: [] },
  )
  const compiled = await gateway.buildCompile('gradle#build', { ...request, unit })
  assert.equal(compiled.ok, true)
  assert.equal(compiled.ms, 12)
  assert.equal(compiled.output, 'compiled')
  assert.equal(compiled.initialLog, 'Before launch: ./gradlew :classes')
  assert.equal(compiled.command.label, './gradlew :classes')
  assert.deepEqual(compiled.command.argv, ['./gradlew', ':classes'])
  assert.equal(compiled.command.exitCode, 0)
  assert.equal(compiled.command.cwd, undefined)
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
  const implementation = platform.provider('gradle#build').implementation
  assert.deepEqual(await implementation.lspSettings(request, callContext('gradle#build')), {
    javaTarget: { level: '17' },
  })
  assert.ok(calls.some((call) => call[0] === 'classpath'))
  assert.ok(calls.some((call) => call[0] === 'compile'))
  dispose()
})

test('toolchain：真实 Gradle 规格 resolve（wrapper / 项目配置 / 全局）/ inspect；不可用返回 undefined', async () => {
  const fs = fakeFs(gradleTree(), '/fake')
  const { platform, dispose } = fresh({ fs: () => fs, subprocess: () => undefined })
  const toolchain = platform.provider('gradle#toolchain').implementation
  const ctx = callContext('gradle#toolchain')
  const wrapper = await toolchain.resolve({ root: '/fake', platform: 'linux', env: {} }, ctx)
  assert.equal(wrapper.kind, 'gradle')
  assert.equal(wrapper.path, '/fake/gradlew')
  assert.equal(wrapper.source, 'project')
  const inspected = await toolchain.inspect({ root: '/fake', platform: 'linux', env: {} }, ctx)
  assert.equal(inspected.available, true)
  assert.equal(inspected.path, '/fake/gradlew')
  assert.equal(inspected.version, undefined, '无 subprocess 时版本未知但可用，不抛')

  const fromProject = await toolchain.resolve(
    {
      root: '/other',
      platform: 'linux',
      env: {},
      project: { toolchain: { gradle: '/custom/gradle-install' } },
      global: { command: '/global/gradle-install' },
    },
    ctx,
  )
  assert.equal(fromProject.path, '/custom/gradle-install/bin/gradle')
  assert.equal(fromProject.source, 'project')
  const fromFlatProject = await toolchain.resolve(
    { root: '/other', platform: 'linux', env: {}, project: { gradle: '/flat/gradle-install' } },
    ctx,
  )
  assert.equal(fromFlatProject.path, '/flat/gradle-install/bin/gradle')
  const fromGlobal = await toolchain.resolve(
    {
      root: '/other',
      platform: 'linux',
      env: {},
      project: { toolchain: {} },
      global: { command: '/global/gradle-install' },
    },
    ctx,
  )
  assert.equal(fromGlobal.path, '/global/gradle-install/bin/gradle')
  assert.equal(fromGlobal.source, 'global')

  assert.equal(await toolchain.resolve({ root: '/none', platform: 'linux', env: {} }, ctx), undefined)
  const unavailable = await toolchain.inspect(
    { root: '/none', platform: 'linux', env: {} },
    ctx,
  )
  assert.equal(unavailable.available, false)
  assert.match(unavailable.reason, /Gradle toolchain/u)
  dispose()
})

test('toolchain：install / inspect 委派 v1 规格；toolchainRoot、version、env 映射', async () => {
  const calls = []
  const stubSpec = {
    kind: 'gradle',
    label: 'Stub Gradle',
    settings: [],
    normalizePath: (raw) => raw,
    probeVersion: async () => '8.9',
    resolve: async () => ({ path: '/stub/gradle', source: 'global' }),
    envOf: () => ({ GRADLE_HOME: '/stub', PATH: '/stub/bin' }),
    install: async (options, ctx) => {
      calls.push([options, ctx])
      return { ok: true, value: '/stub-install', version: '8.9' }
    },
  }
  const { platform, dispose } = fresh({
    toolchainSpec: stubSpec,
    toolchainRoot: () => '/roots/toolchains',
  })
  const toolchain = platform.provider('gradle#toolchain').implementation
  const ctx = callContext('gradle#toolchain')
  assert.deepEqual(await toolchain.resolve({ root: '/w', platform: 'linux', env: {} }, ctx), {
    kind: 'gradle',
    path: '/stub/gradle',
    source: 'global',
    env: { GRADLE_HOME: '/stub', PATH: '/stub/bin' },
  })
  assert.deepEqual(await toolchain.inspect({ root: '/w', platform: 'linux', env: {} }, ctx), {
    available: true,
    path: '/stub/gradle',
    version: '8.9',
  })
  assert.deepEqual(
    await toolchain.install({ root: '/w', platform: 'linux', version: '8.9' }, ctx),
    { ok: true, path: '/stub-install', version: '8.9' },
  )
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0][0], { version: '8.9' })
  assert.equal(calls[0][1].root, '/w')
  assert.equal(calls[0][1].platform, 'linux')
  assert.equal(calls[0][1].toolchainRoot, '/roots/toolchains')
  dispose()
})

test('run：模板映射 v1 runTypes；resolveArgv 支持显式 argv / fallback v1 生成器 / 可读失败', async () => {
  const fs = fakeFs({ gradlew: '' }, '/w')
  const { platform, dispose } = fresh({ fs: () => fs, subprocess: () => undefined })
  const provider = platform.provider('gradle#run').implementation
  const ctx = callContext('gradle#run')
  const templates = await provider.templates({ root: '/w' }, ctx)
  assert.deepEqual(templates, [
    {
      id: 'gradle-goal',
      label: 'Gradle task',
      via: 'gradle',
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
      templateId: 'gradle-goal',
      config: { run: { via: 'gradle', argv: ['./gradlew', ':classes'], display: './gradlew :classes' } },
      platform: 'linux',
    },
    ctx,
  )
  assert.deepEqual(direct, {
    ok: true,
    argv: ['./gradlew', ':classes'],
    display: './gradlew :classes',
  })
  const noArgv = await provider.resolveArgv(
    {
      root: '/w',
      templateId: 'gradle-goal',
      config: { run: { via: 'gradle', argv: [] } },
      platform: 'linux',
    },
    ctx,
  )
  assert.equal(noArgv.ok, false)
  assert.equal(noArgv.kind, 'configuration')

  const real = createGradleRunContributions({ fs: () => fs })
  const fallbackProvider = gradleV2.createGradleRunProvider({
    id: 'custom',
    runTypes: [
      {
        id: 'spring-boot',
        label: 'Spring Boot (custom)',
        via: 'java',
        fallback: { via: 'gradle' },
      },
    ],
    vias: real.vias,
  })
  const fallback = await fallbackProvider.resolveArgv(
    {
      root: '/w',
      templateId: 'spring-boot',
      config: { run: { via: 'java', argv: [], module: 'order-service' } },
      toolchain: { buildTool: '/opt/gradle' },
      platform: 'linux',
    },
    ctx,
  )
  assert.equal(fallback.ok, true)
  assert.deepEqual(fallback.argv, ['/opt/gradle', '--console=plain', ':order-service:bootRun'])
  assert.equal(fallback.display, '/opt/gradle --console=plain :order-service:bootRun')

  const missingFallback = gradleV2.createGradleRunProvider({
    id: 'custom',
    runTypes: [
      {
        id: 'spring-boot',
        label: 'Spring Boot (custom)',
        via: 'java',
        fallback: { via: 'gradle' },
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
