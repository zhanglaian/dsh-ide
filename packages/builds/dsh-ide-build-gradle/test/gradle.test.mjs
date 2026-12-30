/**
 * **Gradle 适配器**（票 37）的包内验收：全部用假 fs / 假子进程，不发真命令。
 *
 * 判据：settings include → 构建单元；文件 → 单元（最长前缀）；classpath 解析
 * runtimeClasspath 标记行；编译走 `gradle classes`；工具链 spec 的 wrapper /
 * GRADLE_HOME / PATH 优先级与 envOf；四条注册（构建工具 / 工具链 / 运行贡献 /
 * 语言发现）都在真实注册表里生效。
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

const { createGradleBuildTool } = await import('../lib/build-tool.js')
const {
  dirOfProjectPath,
  modulesOfSettings,
  projectPathOfDir,
  projectPathsOfSettings,
  taskPathOf,
} = await import('../lib/project-paths.js')
const { createGradleRunContributions } = await import('../lib/run-contributions.js')
const { createGradleToolchainSpec } = await import('../lib/toolchain/spec.js')
const { apply } = await import('../lib/index.js')
const { COMPILE_LOG_PREFIX, compileFailureLog, compileLogBlock } = await import(
  '../lib/contracts.js'
)

/** 假 fs：工作区根 `/w` 下的内存树（相对路径）。 */
function fakeFs(tree) {
  const files = new Map(Object.entries(tree))
  const dirs = new Set([''])
  for (const path of files.keys()) {
    const parts = path.split('/')
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'))
  }
  const key = (target) => {
    let raw = String(target).replaceAll('\\', '/')
    if (raw === '/w') return ''
    if (raw.startsWith('/w/')) raw = raw.slice(3)
    return raw.replace(/^\/+|\/+$/gu, '')
  }
  return {
    async resolve(path, opts = {}) {
      const raw = path.replaceAll('\\', '/')
      if (raw.startsWith('/')) return raw.replace(/^\/+|\/+$/gu, '/').replace(/\/$/u, '') || '/w'
      const cwd = opts.cwd === undefined ? '/w' : String(opts.cwd).replaceAll('\\', '/').replace(/\/+$/u, '')
      return `${cwd}/${raw}`
    },
    async stat(target) {
      const k = key(target)
      if (files.has(k)) return { type: 'file' }
      if (dirs.has(k)) return { type: 'directory' }
      return undefined
    },
    async readText(target) {
      const k = key(target)
      if (!files.has(k)) throw new Error(`FS_NOT_FOUND: ${k}`)
      return files.get(k)
    },
    async listDir(target) {
      const dir = key(target)
      const prefix = dir === '' ? '' : `${dir}/`
      const names = new Set()
      for (const path of [...files.keys(), ...dirs]) {
        if (!path.startsWith(prefix) || path === dir) continue
        const rest = path.slice(prefix.length)
        if (rest === '') continue
        names.add(rest.split('/')[0])
      }
      return [...names].sort().map((name) => ({
        name,
        type: files.has(dir === '' ? name : `${dir}/${name}`) ? 'file' : 'directory',
      }))
    },
  }
}

/** 假子进程：记录 argv，按 `respond` 返回输出。 */
function fakeSubprocess(respond = () => ({ code: 0, out: '', err: '' })) {
  const calls = []
  const specs = []
  return {
    calls,
    specs,
    spawn(spec) {
      calls.push(spec.argv)
      specs.push(spec)
      const result = respond(spec.argv)
      const stdout = { readFrom: () => ({ text: result.out }) }
      const stderr = { readFrom: () => ({ text: result.err }) }
      return {
        done: Promise.resolve({ exitCode: result.code }),
        collected: { stdout, stderr },
        terminate() {},
        async waitForExit() {
          return true
        },
      }
    },
  }
}

/** 一个 Gradle 多模块工作区。 */
const TREE = {
  'settings.gradle': "rootProject.name = 'shop'\ninclude ':order-service', ':common'\n",
  'build.gradle': 'plugins { id "java" }\n',
  'order-service/build.gradle': 'plugins { id "org.springframework.boot" }\n',
  'order-service/src/main/java/com/shop/Main.java': 'package com.shop; public class Main { public static void main(String[] args) {} }\n',
  'common/build.gradle': 'plugins { id "java" }\n',
}

/** 假构建上下文。 */
function contextOf(fs, subprocess, overrides = {}) {
  return {
    root: '/w',
    platform: 'linux',
    env: {},
    toolchains: {
      async resolve() {
        return undefined
      },
      async candidates() {
        return []
      },
    },
    toolchain: {
      async resolve() {
        return undefined
      },
      async candidates() {
        return []
      },
    },
    signal: new AbortController().signal,
    log: () => undefined,
    ...overrides,
    ...(fs === undefined ? {} : { fs }),
    ...(subprocess === undefined ? {} : { subprocess }),
  }
}

test('settings include 解析：冒号/引号/逗号都认；模块目录去重', () => {
  assert.deepEqual(modulesOfSettings(TREE['settings.gradle']), ['order-service', 'common'])
  assert.deepEqual(modulesOfSettings("include 'a:b', ':c'\n"), ['a/b', 'c'])
  assert.deepEqual(modulesOfSettings(''), [])
})

test('★ 项目路径：include 的四种写法都映射成 :path 与工作区相对目录', () => {
  assert.deepEqual(projectPathsOfSettings("include 'a'\n"), [{ path: ':a', dir: 'a' }])
  assert.deepEqual(projectPathsOfSettings("include 'a:b'\n"), [{ path: ':a:b', dir: 'a/b' }])
  assert.deepEqual(projectPathsOfSettings("include(':a', ':b')\n"), [
    { path: ':a', dir: 'a' },
    { path: ':b', dir: 'b' },
  ])
  assert.deepEqual(projectPathsOfSettings('include("a:b")\n'), [{ path: ':a:b', dir: 'a/b' }])
  // Kotlin DSL 的 settings.gradle.kts 与 Groovy 同一套 include 语义；注释里的不算。
  assert.deepEqual(projectPathsOfSettings("// include 'ignored'\ninclude(\":app\")\n"), [
    { path: ':app', dir: 'app' },
  ])
  assert.deepEqual(projectPathsOfSettings('includeBuild("build-logic")\n'), [])
})

test('★ 项目路径 ⇄ 目录：默认映射可逆；dir → project path 取最长前缀', () => {
  assert.equal(dirOfProjectPath(':a:b'), 'a/b')
  assert.equal(dirOfProjectPath(''), '')
  const projects = projectPathsOfSettings("include 'a', 'a:b'\n")
  assert.equal(projectPathOfDir(projects, 'a/b/src/main/java'), ':a:b')
  assert.equal(projectPathOfDir(projects, 'a/src/main/java'), ':a')
  assert.equal(projectPathOfDir(projects, 'README.md'), '')
  assert.equal(taskPathOf(':a:b', 'classes'), ':a:b:classes')
  assert.equal(taskPathOf('', 'classes'), ':classes')
  assert.equal(taskPathOf('a:b', 'bootRun'), ':a:b:bootRun')
})

test('★ lspSettings：Gradle 项目声明 Lombok 时从 GRADLE_USER_HOME 缓存找到 lombokJar（声明版本优先）', async () => {
  const fs = fakeFs({
    'settings.gradle': "include 'app'\n",
    'build.gradle': 'plugins { id "java" }\n',
    'app/build.gradle': "dependencies { compileOnly 'org.projectlombok:lombok:1.18.42' }\n",
    '.gradle/caches/modules-2/files-2.1/org.projectlombok/lombok/1.18.42/abc/lombok-1.18.42.jar': '',
    '.gradle/caches/modules-2/files-2.1/org.projectlombok/lombok/1.18.30/def/lombok-1.18.30.jar': '',
  })
  const tool = createGradleBuildTool({ fs: () => fs, subprocess: () => undefined })
  const settings = await tool.lspSettings(
    contextOf(fs, undefined, { env: { GRADLE_USER_HOME: '/w/.gradle' } }),
  )
  assert.equal(
    settings?.lombokJar?.replaceAll('\\', '/'),
    path.join(
      '/w/.gradle',
      'caches',
      'modules-2',
      'files-2.1',
      'org.projectlombok',
      'lombok',
      '1.18.42',
      'abc',
      'lombok-1.18.42.jar',
    ).replaceAll('\\', '/'),
    '必须优先使用构建脚本声明的版本，而不是缓存里的最高版本',
  )

  const withoutLombok = createGradleBuildTool({
    fs: () => fakeFs({ 'build.gradle': 'plugins { id "java" }\n' }),
    subprocess: () => undefined,
  })
  const plain = await withoutLombok.lspSettings(contextOf(fakeFs({ 'build.gradle': 'plugins { id "java" }\n' })))
  assert.equal(plain?.lombokJar, undefined, '项目没声明 Lombok 时不得给 lombokJar')
})

test('★ 五种工程形状：单模块 / include 单层 / 嵌套 / 无 settings / Kotlin DSL', async () => {
  const shapes = [
    {
      name: '单模块（无 settings）',
      tree: { 'build.gradle': 'plugins { id "java" }\n' },
      dirs: [''],
    },
    {
      name: 'include 单层',
      tree: { 'settings.gradle': "include 'app'\n", 'build.gradle': '', 'app/build.gradle': '' },
      dirs: ['', 'app'],
    },
    {
      name: 'include 嵌套',
      tree: { 'settings.gradle': "include 'app:inner'\n", 'build.gradle': '', 'app/inner/build.gradle': '' },
      dirs: ['', 'app/inner'],
    },
    {
      name: 'Kotlin DSL',
      tree: {
        'settings.gradle.kts': 'rootProject.name = "shop"\ninclude(":app", ":common")\n',
        'build.gradle.kts': '',
        'app/build.gradle.kts': '',
        'common/build.gradle.kts': '',
      },
      dirs: ['', 'app', 'common'],
    },
  ]
  for (const shape of shapes) {
    const fs = fakeFs(shape.tree)
    const tool = createGradleBuildTool({ fs: () => fs, subprocess: () => fakeSubprocess() })
    assert.equal(await tool.detect(contextOf(fs)), true, shape.name)
    const model = await tool.projectModel(contextOf(fs))
    assert.deepEqual(model.units.map((unit) => unit.dir), shape.dirs, shape.name)
    assert.deepEqual(model.warnings, [], shape.name)
    if (shape.dirs.length > 1) {
      const nested = shape.dirs.at(-1)
      assert.equal(
        (await tool.unitForFile(contextOf(fs), `${nested}/src/main/java/com/shop/Main.java`))?.dir,
        nested,
        shape.name,
      )
    }
  }
})

test('★ detect / projectModel / unitForFile：根有构建文件才算 Gradle；模块最长前缀', async () => {
  const fs = fakeFs(TREE)
  const tool = createGradleBuildTool({ fs: () => fs, subprocess: () => fakeSubprocess() })
  assert.equal(await tool.detect(contextOf(fs)), true)
  const emptyTool = createGradleBuildTool({ fs: () => fakeFs({}), subprocess: () => fakeSubprocess() })
  assert.equal(await emptyTool.detect(contextOf(fakeFs({}))), false)
  const model = await tool.projectModel(contextOf(fs))
  assert.deepEqual(model.units.map((unit) => unit.dir), ['', 'order-service', 'common'])
  assert.equal(model.units[1].outputDirs[0], 'order-service/build/classes/java/main')
  assert.equal((await tool.unitForFile(contextOf(fs), 'order-service/src/main/java/com/shop/Main.java'))?.dir, 'order-service')
  assert.equal((await tool.unitForFile(contextOf(fs), 'README.md'))?.dir, '')
  assert.equal(await tool.unitForFile(contextOf(fs), '/elsewhere/x.java'), undefined)
})

test('★ classpath：init script 打印标记行 → 按平台分隔符切条目；编译跑 gradle classes', async () => {
  const fs = fakeFs(TREE)
  const subprocess = fakeSubprocess((argv) => {
    if (argv.at(-1)?.endsWith(':dshPrintRuntimeClasspath')) return { code: 0, out: 'DSH_GRADLE_CLASSPATH:/a.jar:/b.jar\n', err: '' }
    return { code: 0, out: 'BUILD SUCCESSFUL', err: '' }
  })
  const tool = createGradleBuildTool({ fs: () => fs, subprocess: () => subprocess })
  const model = await tool.projectModel(contextOf(fs))
  const unit = model.units[1]
  const classpath = await tool.classpath(contextOf(fs), unit)
  assert.deepEqual(classpath.entries, ['/a.jar', '/b.jar'])
  const compiled = await tool.compile(contextOf(fs), unit)
  assert.equal(compiled.ok, true)
  assert.equal(compiled.output.includes('BUILD SUCCESSFUL'), true)
  assert.equal(subprocess.calls.some((argv) => argv.at(-1)?.endsWith(':classes')), true)
})

test('★ 多模块一律从工作区根执行：classpath/compile 用 :path:task，不用 -p', async () => {
  const fs = fakeFs(TREE)
  const subprocess = fakeSubprocess((argv) => {
    if (argv.includes(':order-service:dshPrintRuntimeClasspath')) {
      return { code: 0, out: 'DSH_GRADLE_CLASSPATH:/a.jar\n', err: '' }
    }
    return { code: 0, out: 'BUILD SUCCESSFUL', err: '' }
  })
  const tool = createGradleBuildTool({ fs: () => fs, subprocess: () => subprocess })
  const model = await tool.projectModel(contextOf(fs))
  const unit = model.units.find((entry) => entry.dir === 'order-service')
  await tool.classpath(contextOf(fs), unit)
  await tool.compile(contextOf(fs), unit)

  const classpathArgv = subprocess.specs[0].argv
  assert.equal(classpathArgv[0], 'gradle')
  assert.equal(classpathArgv.includes('--init-script'), true)
  assert.equal(classpathArgv.includes('-PdshGradleProject=:order-service'), true)
  assert.equal(classpathArgv.at(-1), ':order-service:dshPrintRuntimeClasspath')
  assert.equal(classpathArgv.includes('-p'), false)
  assert.equal(subprocess.specs[0].cwd, '/w')

  const compileSpec = subprocess.specs[1]
  assert.deepEqual(compileSpec.argv, ['gradle', '--console=plain', ':order-service:classes'])
  assert.equal(compileSpec.cwd, '/w')

  await tool.compile(contextOf(fs), model.units[0])
  assert.deepEqual(subprocess.specs[2].argv, ['gradle', '--console=plain', ':classes'])
  assert.equal(subprocess.calls.every((argv) => !argv.includes('-p')), true)
})

test('★ classpath 的 init script 只给目标项目注册任务（不 allprojects）', async () => {
  const fs = fakeFs(TREE)
  const { readFileSync } = await import('node:fs')
  let script = ''
  const subprocess = fakeSubprocess((argv) => {
    const at = argv.indexOf('--init-script')
    if (at >= 0) {
      script = readFileSync(argv[at + 1], 'utf8')
      return { code: 0, out: 'DSH_GRADLE_CLASSPATH:/a.jar\n', err: '' }
    }
    return { code: 0, out: '', err: '' }
  })
  const tool = createGradleBuildTool({ fs: () => fs, subprocess: () => subprocess })
  const model = await tool.projectModel(contextOf(fs))
  const unit = model.units.find((entry) => entry.dir === 'order-service')
  await tool.classpath(contextOf(fs), unit)
  assert.match(script, /dshGradleProject/u)
  assert.match(script, /findProject/u)
  assert.match(script, /dshPrintRuntimeClasspath/u)
  assert.equal(script.includes('allprojects'), false)
})

test('★ 失败诊断：classpath warning / compile reason 带命令、cwd 与输出尾巴', async () => {
  const fs = fakeFs(TREE)
  const subprocess = fakeSubprocess((argv) => {
    if (argv.at(-1)?.endsWith(':dshPrintRuntimeClasspath')) {
      return { code: 1, out: '', err: 'FAILURE: Could not resolve\nCaused by: missing repo\n' }
    }
    return { code: 1, out: 'compiling...\n', err: 'error: cannot find symbol\n  symbol: class Foo\n' }
  })
  const tool = createGradleBuildTool({ fs: () => fs, subprocess: () => subprocess })
  const model = await tool.projectModel(contextOf(fs))
  const unit = model.units.find((entry) => entry.dir === 'order-service')

  const classpath = await tool.classpath(contextOf(fs), unit)
  assert.equal(classpath.entries.length, 0)
  assert.equal(classpath.warnings[0].code, 'gradle.classpath-failed')
  assert.match(classpath.warnings[0].message, /Could not resolve/u)
  assert.match(classpath.warnings[0].message, /Caused by: missing repo/u)

  const compiled = await tool.compile(contextOf(fs), unit)
  assert.equal(compiled.ok, false)
  assert.match(compiled.reason, /gradle --console=plain :order-service:classes/u)
  assert.match(compiled.reason, /cwd: \/w/u)
  assert.match(compiled.reason, /symbol: class Foo/u)
})

test('★ 命令根本起不来：说 could not start 并带上 spawn 原因，不说 exit code null', async () => {
  const fs = fakeFs(TREE)
  const subprocess = {
    spawn() {
      return {
        done: Promise.reject(new Error('spawn gradle ENOENT')),
        collected: {
          stdout: { readFrom: () => ({ text: '' }) },
          stderr: { readFrom: () => ({ text: '' }) },
        },
        terminate() {},
        async waitForExit() {
          return true
        },
      }
    },
  }
  const tool = createGradleBuildTool({ fs: () => fs, subprocess: () => subprocess })
  const model = await tool.projectModel(contextOf(fs))
  const compiled = await tool.compile(contextOf(fs), model.units.find((unit) => unit.dir === ''))

  assert.equal(compiled.ok, false)
  assert.match(compiled.reason, /could not start gradle/u)
  assert.match(compiled.reason, /ENOENT/u)
  assert.equal(compiled.reason.includes('exit code null'), false)
})

test('超时常量集中：编译 300s / 模型 120s，可覆盖', async () => {
  const { GRADLE_COMPILE_TIMEOUT_MS, GRADLE_MODEL_TIMEOUT_MS, gradleTimeoutsOf } = await import(
    '../lib/timeouts.js'
  )
  assert.equal(GRADLE_COMPILE_TIMEOUT_MS, 300_000)
  assert.equal(GRADLE_MODEL_TIMEOUT_MS, 120_000)
  assert.deepEqual(gradleTimeoutsOf(), { compileMs: 300_000, modelMs: 120_000 })
  assert.deepEqual(gradleTimeoutsOf({ compileMs: 10 }), { compileMs: 10, modelMs: 120_000 })
})

test('工具链 spec：wrapper 是工作区事实；envOf 设 GRADLE_HOME/PATH', async () => {
  const wrapperFs = fakeFs({ 'gradlew': '#!/bin/sh\n' })
  const wrapperSpec = createGradleToolchainSpec({ fs: () => wrapperFs, toolchainRoot: () => '/fake/toolchains' })
  const resolved = await wrapperSpec.resolve({ root: '/w', platform: 'linux', projectToolchain: {} })
  assert.equal(resolved.path, '/w/gradlew')
  assert.equal(resolved.source, 'project')
  assert.equal(resolved.wrapper, true)
  assert.equal('detect' in wrapperSpec, false, '候选发现已从契约删除')

  const env = wrapperSpec.envOf({ path: '/opt/gradle/bin/gradle' }, { PATH: '/usr/bin' }, 'linux')
  assert.equal(env.GRADLE_HOME, '/opt/gradle')
  assert.match(env.PATH, /^\/opt\/gradle\/bin:/u)
})

test('工具链 spec：不读 GRADLE_HOME / PATH —— 只有环境变量时解析不出东西', async () => {
  const spec = createGradleToolchainSpec({
    fs: () => fakeFs({}),
    toolchainRoot: () => '/fake/toolchains',
  })
  assert.equal(
    await spec.resolve({ root: '/w', platform: 'linux', env: { GRADLE_HOME: '/opt/gradle', PATH: '/opt/gradle/bin' }, projectToolchain: {} }),
    undefined,
  )
})

test('工具链 spec：全局设置 gradle.command 在项目配置之后', async () => {
  const spec = createGradleToolchainSpec({
    fs: () => fakeFs({}),
    toolchainRoot: () => '/fake/toolchains',
  })
  const global = await spec.resolve({
    root: '/w',
    platform: 'linux',
    projectToolchain: {},
    settings: { command: '/opt/global-gradle' },
  })
  assert.equal(global.path, '/opt/global-gradle/bin/gradle')
  assert.equal(global.source, 'global')

  const project = await spec.resolve({
    root: '/w',
    platform: 'linux',
    projectToolchain: { gradle: '/opt/project-gradle' },
    settings: { command: '/opt/global-gradle' },
  })
  assert.equal(project.path, '/opt/project-gradle/bin/gradle')

  const wrapperFs = fakeFs({ 'gradlew': '#!/bin/sh\n' })
  const wrapperSpec = createGradleToolchainSpec({ fs: () => wrapperFs, toolchainRoot: () => '/fake/toolchains' })
  const wrapper = await wrapperSpec.resolve({
    root: '/w',
    platform: 'linux',
    projectToolchain: {},
    settings: { command: '/opt/global-gradle' },
  })
  assert.equal(wrapper.path, '/w/gradlew')
})

test('运行贡献：gradle-goal 模板 + gradle via（wrapper 探测 / :path:bootRun）', async () => {
  const run = createGradleRunContributions({ fs: () => fakeFs({ 'gradlew': '' }) })
  assert.equal(run.runTypes[0].id, 'gradle-goal')
  assert.equal(run.runTypes[0].via, 'gradle')
  const via = run.vias.find((entry) => entry.id === 'gradle')
  assert.equal(via.mode, 'spawn')
  assert.equal('preparations' in run, false)
  const args = await via.fallbackArguments({ root: '/w', module: 'order-service', platform: 'linux' })
  assert.deepEqual(args.argv, ['./gradlew', '--console=plain', ':order-service:bootRun'])
  assert.deepEqual(args.goals, ['bootRun'])
})

test('★ 运行贡献：核心解析的工具链命令优先；没有才退回 wrapper → PATH 上的 gradle', async () => {
  const withCommand = createGradleRunContributions({ fs: () => fakeFs({ 'gradlew': '' }) })
  const fromCore = await withCommand.vias.find((entry) => entry.id === 'gradle').fallbackArguments({
    root: '/w',
    module: 'order-service',
    platform: 'linux',
    toolchainCommand: '/opt/gradle/bin/gradle',
  })
  assert.deepEqual(fromCore.argv, ['/opt/gradle/bin/gradle', '--console=plain', ':order-service:bootRun'])
  assert.equal(fromCore.display, '/opt/gradle/bin/gradle --console=plain :order-service:bootRun')

  const bare = createGradleRunContributions({ fs: () => fakeFs({}) })
  const rootModule = await bare.vias.find((entry) => entry.id === 'gradle').fallbackArguments({ root: '/w', module: '', platform: 'linux' })
  assert.deepEqual(rootModule.argv, ['gradle', '--console=plain', ':bootRun'])

  const winWrapper = createGradleRunContributions({ fs: () => fakeFs({ 'gradlew.bat': '' }) })
  const onWindows = await winWrapper
    .vias.find((entry) => entry.id === 'gradle')
    .fallbackArguments({ root: '/w', module: 'a:b', platform: 'win32' })
  assert.deepEqual(onWindows.argv, ['gradlew.bat', '--console=plain', ':a:b:bootRun'])
})

test('★ 插件入口（v2-only）：run domain 登记 gradle-goal / gradle，不再 provide v1 服务', async () => {
  const registered = { domain: [], provides: [] }
  const disposers = []
  const ctx = {
    effect: (fn) => {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    provide: (key) => {
      registered.provides.push(key)
      return () => {}
    },
    // 票 03：入口还挂 Gradle 工具窗服务（真宿主里是 ctx.plugin；这里只断言接线）。
    plugin: () => undefined,
    get: () => undefined,
    devtoolsRunDomain: {
      register: (contribution) => {
        registered.domain.push(contribution)
        return () => {}
      },
    },
  }
  apply(ctx, {})
  assert.equal(registered.domain.length, 1)
  assert.equal(registered.domain[0].id, 'build-gradle')
  assert.deepEqual(registered.domain[0].runTypes.map((entry) => entry.id), ['gradle-goal'])
  assert.deepEqual(registered.domain[0].vias.map((entry) => entry.id), ['gradle'])
  assert.equal('preparations' in registered.domain[0], false)
  assert.deepEqual(registered.provides, [])
  for (const dispose of disposers.reverse()) dispose()
})

// ─────────────── 票 03：CompileResult.initialLog（成功/失败都产）+ 可复制失败命令 ───────────────

const ORDER_TASK = ':order-service:classes'

/** 造一个"成功编译"的子进程响应。 */
const successCompile = () => ({ code: 0, out: 'BUILD SUCCESSFUL in 1s', err: '' })
/** 造一个"javac 报错"的子进程响应（Gradle 原样转发编译器的多行输出）。 */
const failedCompile = () => ({
  code: 1,
  out: '> Task :order-service:compileJava FAILED\n',
  err: [
    'error: cannot find symbol',
    '        System.out.println(h);',
    '                           ^',
    '  symbol:   variable h',
    '  location: class DemoApplication',
    '1 error',
  ].join('\n'),
})

test('★ 票 03：成功的 initialLog 走通用日志块（前缀 + 命令行 + cwd 续行 + 输出尾部）', async () => {
  const fs = fakeFs(TREE)
  const subprocess = fakeSubprocess(successCompile)
  const tool = createGradleBuildTool({ fs: () => fs, subprocess: () => subprocess })
  const model = await tool.projectModel(contextOf(fs))
  const unit = model.units.find((entry) => entry.dir === 'order-service')
  const compiled = await tool.compile(contextOf(fs), unit)

  assert.equal(compiled.ok, true)
  // 与 Maven 同一份排版实现：直接用 shared 的纯函数断言，防止两边各写一份。
  assert.equal(
    compiled.initialLog,
    compileLogBlock({
      argv: ['gradle', '--console=plain', ORDER_TASK],
      cwd: '/w',
      output: 'BUILD SUCCESSFUL in 1s',
    }),
  )
  assert.match(compiled.initialLog, new RegExp(`^${COMPILE_LOG_PREFIX}gradle --console=plain ${ORDER_TASK}\\n  \\(cwd=/w\\)\\n`, 'u'))
  assert.equal(compiled.command.label, `gradle --console=plain ${ORDER_TASK}`, '成功也给可复制命令')
  assert.equal(compiled.command.exitCode, 0)
})

test('★ 票 03：失败的 initialLog 与 reason 逐字同源（不是第二份尾巴）', async () => {
  const fs = fakeFs(TREE)
  const subprocess = fakeSubprocess(failedCompile)
  const tool = createGradleBuildTool({ fs: () => fs, subprocess: () => subprocess })
  const model = await tool.projectModel(contextOf(fs))
  const unit = model.units.find((entry) => entry.dir === 'order-service')
  const compiled = await tool.compile(contextOf(fs), unit)

  assert.equal(compiled.ok, false)
  assert.equal(compiled.initialLog, compileFailureLog(compiled.reason), '日志块里的错误文本 = 失败原因那一份字符串')
  assert.equal(compiled.initialLog, `${compiled.reason.trim()}\n`)
  assert.match(compiled.reason, /cannot find symbol/u, '编译器原文仍在 reason 里')
})

test('★ 票 03：失败结果带可复制命令（label / argv / cwd / exitCode，语言插件直接填 RunFailure.command）', async () => {
  const fs = fakeFs(TREE)
  const subprocess = fakeSubprocess(failedCompile)
  const tool = createGradleBuildTool({ fs: () => fs, subprocess: () => subprocess })
  const model = await tool.projectModel(contextOf(fs))
  const unit = model.units.find((entry) => entry.dir === 'order-service')
  const compiled = await tool.compile(contextOf(fs), unit)

  assert.deepEqual(compiled.command, {
    label: `gradle --console=plain ${ORDER_TASK}`,
    argv: ['gradle', '--console=plain', ORDER_TASK],
    cwd: '/w',
    exitCode: 1,
  })
})

test('★ 票 03：工作区 wrapper 的命令 label 是 ./gradlew（可复制形式）', async () => {
  const fs = fakeFs({ ...TREE, gradlew: '#!/bin/sh\n' })
  const subprocess = fakeSubprocess(failedCompile)
  const tool = createGradleBuildTool({ fs: () => fs, subprocess: () => subprocess })
  const model = await tool.projectModel(contextOf(fs))
  const unit = model.units.find((entry) => entry.dir === 'order-service')
  const compiled = await tool.compile(contextOf(fs), unit)

  assert.equal(compiled.command.label, `./gradlew --console=plain ${ORDER_TASK}`)
  assert.ok(compiled.initialLog.startsWith(`./gradlew --console=plain ${ORDER_TASK}`), compiled.initialLog)
  assert.match(compiled.reason, /\.\/gradlew --console=plain/u, '用户可照着复现')
})

test('★ 票 03：工具链给的 wrapper 绝对路径 / wrapper 缓存路径不进 label 与日志', async () => {
  const resolvedPaths = [
    '/w/gradlew',
    '/home/dev/.gradle/wrapper/dists/gradle-8.5-bin/abcdef/gradle-8.5/bin/gradle',
  ]
  for (const resolvedPath of resolvedPaths) {
    const fs = fakeFs(TREE)
    const subprocess = fakeSubprocess(failedCompile)
    const tool = createGradleBuildTool({ fs: () => fs, subprocess: () => subprocess })
    const model = await tool.projectModel(contextOf(fs))
    const unit = model.units.find((entry) => entry.dir === 'order-service')
    const context = contextOf(fs, subprocess, {
      toolchain: {
        async resolve() {
          return { path: resolvedPath }
        },
        async candidates() {
          return []
        },
      },
    })
    const compiled = await tool.compile(context, unit)

    assert.equal(compiled.command.label, `./gradlew --console=plain ${ORDER_TASK}`, resolvedPath)
    assert.equal(compiled.command.argv[0], resolvedPath, 'argv 保留真实事实')
    assert.equal(compiled.initialLog.includes(resolvedPath), false, '日志块不展示 wrapper 绝对路径')
    assert.equal(compiled.reason.includes(resolvedPath), false, '失败原因不展示 wrapper 绝对路径')
  }
})
