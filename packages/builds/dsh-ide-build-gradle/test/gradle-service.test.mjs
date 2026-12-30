/**
 * **Gradle host 服务**（票 03）：`devtoolsGradle` 的七个端点。
 *
 * 真 cordis `Context` + 假 fs / 假 subprocess / 假 runs + **真的** Gradle 工具链规格：
 * 端点接线、命令来源判定（wrapper / configured / installed）、`origin.source='gradle'`、
 * 安装委派与 Options 落盘都在这里钉住。不跑真 Gradle、不碰网络。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const { Context } = await import('@deepseek-ai/cordis')
const { GradleService } = await import('../lib/service.js')
const { createGradleToolchainSpec } = await import('../lib/toolchain/spec.js')

// 产品自装目录的位置由 env 决定（与生产同一口径）；测试把规格与服务一起指向 /toolchains。
const PREVIOUS_TOOLCHAINS = process.env.DSH_DEVTOOLS_TOOLCHAINS
process.env.DSH_DEVTOOLS_TOOLCHAINS = '/toolchains'
test.after(() => {
  if (PREVIOUS_TOOLCHAINS === undefined) delete process.env.DSH_DEVTOOLS_TOOLCHAINS
  else process.env.DSH_DEVTOOLS_TOOLCHAINS = PREVIOUS_TOOLCHAINS
})

/** 一个按绝对路径索引的内存 fs（工作区 + 工具链目录可以同时挂在里面）。 */
function fakeFs(files = {}) {
  const set = new Map(Object.entries(files))
  const dirs = new Set(['/'])
  const normalize = (raw) => {
    const parts = []
    for (const segment of raw.replaceAll('\\', '/').split('/')) {
      if (segment === '' || segment === '.') continue
      if (segment === '..') parts.pop()
      else parts.push(segment)
    }
    return `/${parts.join('/')}`
  }
  for (const file of set.keys()) {
    const parts = normalize(file).split('/').filter((part) => part !== '')
    for (let index = 1; index <= parts.length; index += 1) dirs.add(`/${parts.slice(0, index).join('/')}`)
  }
  return {
    files: set,
    async resolve(target, options = {}) {
      if (target.startsWith('/')) return normalize(target)
      return normalize(`${options.cwd ?? '/'}/${target}`)
    },
    async stat(target) {
      if (set.has(target)) return { type: 'file' }
      if (dirs.has(target)) return { type: 'directory' }
      return undefined
    },
    async readText(target) {
      if (!set.has(target)) throw new Error(`FS_NOT_FOUND: ${target}`)
      return set.get(target)
    },
    async listDir(target) {
      if (!dirs.has(target)) throw new Error(`FS_NOT_FOUND: ${target}`)
      const names = new Set()
      for (const entry of [...set.keys(), ...dirs]) {
        if (!entry.startsWith(`${target === '/' ? '' : target}/`) || entry === target) continue
        names.add(entry.slice(target === '/' ? 1 : target.length + 1).split('/')[0])
      }
      return [...names]
        .filter((name) => name !== '')
        .map((name) => ({ name, type: set.has(`${target === '/' ? '' : target}/${name}`) ? 'file' : 'directory' }))
    },
  }
}

/** 假子进程（记录 spawn 请求，按 respond 返回输出）。 */
function fakeSubprocess(respond = () => ({ code: 0, out: '', err: '' })) {
  const calls = []
  return {
    calls,
    spawn(spec) {
      calls.push(spec)
      const result = respond(spec)
      return {
        done: Promise.resolve({ exitCode: result.code ?? 0 }),
        collected: {
          stdout: { readFrom: () => ({ text: result.out ?? '' }) },
          stderr: { readFrom: () => ({ text: result.err ?? '' }) },
        },
        terminate() {},
        async waitForExit() {
          return true
        },
      }
    },
  }
}

/** 假 core Runs 能力面。 */
function fakeRuns(options = {}) {
  const calls = { env: [], projectConfig: [], globalSettings: 0, install: [], start: [] }
  return {
    calls,
    async workspaceEnvironment(scope) {
      calls.env.push(scope.workspaceRoot)
      return options.env ?? { JAVA_HOME: '/jdk' }
    },
    async projectConfig(scope) {
      calls.projectConfig.push(scope.workspaceRoot)
      return { config: { toolchain: options.projectToolchain ?? {} } }
    },
    async globalSettings() {
      calls.globalSettings += 1
      return { values: options.settings ?? {} }
    },
    async toolchainInstall(scope, kind, installOptions, signal) {
      calls.install.push({ scope, kind, installOptions, signal })
      return options.installResult ?? { ok: true, value: '/toolchains/gradle/8.9', version: '8.9' }
    },
    async start(scope, request) {
      calls.start.push({ scope, request })
      return options.startResult ?? { ok: true, run: { id: 'run_1' } }
    },
  }
}

/** 造一个能跑 host 端点的 GradleService（真 Context + 真工具链规格）。 */
function makeHost(options = {}) {
  const fs = fakeFs(options.files ?? {})
  const subprocess = fakeSubprocess(options.subprocess)
  const runs = fakeRuns(options.runs)
  const spec = createGradleToolchainSpec({
    fs: () => fs,
    subprocess: () => subprocess,
    toolchainRoot: () => '/toolchains',
    home: () => '/home/u',
  })
  const ctx = new Context()
  ctx.provide('fs', fs)
  ctx.provide('subprocess', subprocess)
  ctx.provide('runs', runs)
  ctx.provide('devtoolsToolchains', { list: () => [spec] })
  return { service: new GradleService(ctx), fs, subprocess, runs, spec }
}

/** 模型标记行。 */
function modelOut(payload = { gradleVersion: '8.9', projects: [], configurations: [] }) {
  return `DSH_GRADLE_MODEL:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}\nBUILD SUCCESSFUL\n`
}

/** 依赖标记行。 */
function depsOut(payload = { projectPath: ':', configuration: 'compileClasspath', declared: [], resolved: [] }) {
  return `DSH_GRADLE_DEPS:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}\n`
}

const WS = { workspaceRoot: '/ws' }

test('★ gradleDetect：wrapper / 全局命令 / 产品自装目录 三种命令来源', async () => {
  const wrapper = makeHost({ files: { '/ws/build.gradle': '', '/ws/gradlew': '#!/bin/sh\n' } })
  assert.deepEqual(await wrapper.service.gradleDetect(WS), { gradle: true, source: 'wrapper' })

  const configured = makeHost({
    files: { '/ws/settings.gradle.kts': '' },
    runs: { settings: { 'gradle.command': '/opt/gradle/bin/gradle' } },
  })
  assert.deepEqual(await configured.service.gradleDetect(WS), { gradle: true, source: 'configured' })

  const installed = makeHost({
    files: { '/ws/build.gradle.kts': '', '/toolchains/gradle/8.9/bin/gradle': 'x' },
  })
  assert.deepEqual(await installed.service.gradleDetect(WS), { gradle: true, source: 'installed' })
})

test('★ DSH 0.4：gradleDetect 接受仅含 roots 的新版作用域', async () => {
  const host = makeHost({ files: { '/ws/build.gradle': '' } })
  const scope = {
    sessionId: 'sess-roots',
    roots: [{ host: { kind: 'local' }, rootDir: '/ws' }],
  }
  assert.deepEqual(await host.service.gradleDetect(scope), { gradle: true, source: 'none' })
})

test('★ gradleDetect：gradle 只看根构建文件，source 只看命令来源（两者独立）', async () => {
  // ★ 票 05 追加：Gradle 工程但没有可解析的命令 —— 页面必须保留（空态给下载 / 选路径），
  //   gate 不能再拿「命令解析出来了没有」当「是不是 Gradle 工程」。
  const noCommand = makeHost({ files: { '/ws/settings.gradle': '' } })
  assert.deepEqual(await noCommand.service.gradleDetect(WS), { gradle: true, source: 'none' })
  assert.equal(noCommand.subprocess.calls.length, 0, '探测只 stat / 读设置，不起子进程')

  // 非 Gradle 工程：即使全局配了 gradle.command 也不该出现 Gradle 页。
  const otherProject = makeHost({ runs: { settings: { 'gradle.command': '/opt/gradle/bin/gradle' } } })
  assert.deepEqual(await otherProject.service.gradleDetect(WS), { gradle: false, source: 'none' })

  const none = makeHost()
  assert.deepEqual(await none.service.gradleDetect(WS), { gradle: false, source: 'none' })
})

test('★ gradleModel：用解析出的 wrapper 命令跑模型任务，来源/标签/版本回填', async () => {
  const host = makeHost({
    files: { '/ws/gradlew': '#!/bin/sh\n' },
    subprocess: () => ({
      code: 0,
      out: modelOut({
        gradleVersion: '8.9',
        projects: [
          {
            path: ':',
            name: 'shop',
            dir: '/ws',
            tasks: [
              { name: 'bootRun', path: ':bootRun', projectPath: ':', group: 'application', description: '' },
              { name: 'assemble', path: ':assemble', projectPath: ':', group: 'build', description: '' },
            ],
          },
        ],
        configurations: [{ name: 'runtimeClasspath', resolvable: true }],
      }),
    }),
  })
  const model = await host.service.gradleModel(WS)
  assert.equal(model.commandSource, 'wrapper')
  assert.equal(model.commandLabel, './gradlew')
  assert.equal(model.gradleVersion, '8.9')
  assert.deepEqual(model.projects[0].tasks.map((task) => [task.group, task.name]), [
    ['application', 'bootRun'],
    ['build', 'assemble'],
  ])
  assert.equal(host.subprocess.calls.length, 1)
  assert.equal(host.subprocess.calls[0].argv[0], '/ws/gradlew', 'wrapper 用绝对路径执行')
  assert.equal(host.subprocess.calls[0].argv.at(-1), ':dshGradleModel')
  assert.deepEqual(host.subprocess.calls[0].env.JAVA_HOME, '/jdk', 'env 来自 core 的 workspaceEnvironment')
})

test('★ gradleModel：未配置 Gradle → 空模型 + gradle.not-configured（面板给下载/设置入口）', async () => {
  const host = makeHost()
  const model = await host.service.gradleModel(WS)
  assert.deepEqual(model.projects, [])
  assert.deepEqual(model.configurations, [])
  assert.deepEqual(model.warnings.map((warning) => warning.code), ['gradle.not-configured'])
  assert.equal(host.subprocess.calls.length, 0, '没有命令就不要起子进程')
})

test('★ gradleDependencies：-P 传项目与 configuration，返回逐层展开的依赖树', async () => {
  const host = makeHost({
    files: { '/ws/gradlew': '#!/bin/sh\n' },
    subprocess: () => ({
      code: 0,
      out: depsOut({
        projectPath: ':app',
        configuration: 'compileClasspath',
        graph: [
          {
            group: 'org.springframework.boot',
            name: 'spring-boot-starter-web',
            version: '3.1.5',
            requested: '3.1.5',
            children: [
              { group: 'org.springframework', name: 'spring-core', version: '6.0.13', children: [] },
            ],
          },
        ],
      }),
    }),
  })
  const view = await host.service.gradleDependencies(WS, ':app', 'compileClasspath')
  assert.equal(view.configuration, 'compileClasspath')
  assert.deepEqual(view.dependencies, [
    {
      group: 'org.springframework.boot',
      name: 'spring-boot-starter-web',
      version: '3.1.5',
      requested: '3.1.5',
      children: [
        {
          group: 'org.springframework',
          name: 'spring-core',
          version: '6.0.13',
          children: [],
        },
      ],
    },
  ])
  const argv = host.subprocess.calls[0].argv
  assert.ok(argv.includes('-PdshProject=:app'))
  assert.ok(argv.includes('-PdshConfiguration=compileClasspath'))
})

test('★ gradleDependencies：不安全的项目路径在起进程前拒绝', async () => {
  const host = makeHost({ files: { '/ws/gradlew': '#!/bin/sh\n' } })
  for (const projectPath of ['../escape', '/abs', 'a/../b']) {
    const view = await host.service.gradleDependencies(WS, projectPath, 'compileClasspath')
    assert.deepEqual(view.dependencies, [])
    assert.equal(view.warnings[0].code, 'gradle.invalid-project')
  }
  assert.equal(host.subprocess.calls.length, 0)
})

test('★ gradleReveal：Kotlin DSL 优先、按依赖坐标给行号；没有构建文件 → undefined', async () => {
  const kotlin = [
    'dependencies {',
    '    implementation("com.acme:lib:1.2")',
    '}',
  ].join('\n')
  const host = makeHost({
    files: {
      '/ws/build.gradle': "implementation 'com.acme:other:1.0'\n",
      '/ws/build.gradle.kts': kotlin,
      '/ws/app/build.gradle': "implementation 'com.acme:lib:1.2'\n",
    },
  })
  assert.deepEqual(await host.service.gradleReveal(WS, '', 'com.acme:lib:1.2'), {
    path: 'build.gradle.kts',
    line: 2,
    exact: true,
  })
  assert.deepEqual(await host.service.gradleReveal(WS, 'app', 'com.acme:lib:1.2'), {
    path: 'app/build.gradle',
    line: 1,
    exact: true,
  })
  // 找不到声明：打开构建文件第 1 行（best-effort），不报错。
  assert.deepEqual(await host.service.gradleReveal(WS, '', 'com.acme:missing'), {
    path: 'build.gradle.kts',
    line: 1,
    exact: false,
  })
  // 项目里根本没有构建文件：undefined（面板菜单项禁用）。
  assert.equal(await host.service.gradleReveal(WS, 'nowhere', 'com.acme:lib'), undefined)
  // 绝对路径 / 越界目录拒绝。
  assert.equal(await host.service.gradleReveal(WS, '/etc', 'com.acme:lib'), undefined)
  assert.equal(await host.service.gradleReveal(WS, '../up', 'com.acme:lib'), undefined)
})

test('★ gradleRun：origin.source=gradle、:path:task、argv 全对', async () => {
  const host = makeHost({ files: { '/ws/gradlew': '#!/bin/sh\n' } })
  const result = await host.service.gradleRun(WS, {
    projectPath: ':app',
    tasks: ['bootRun', 'classes'],
  })
  assert.equal(result.ok, true)
  assert.equal(host.runs.calls.start.length, 1)
  const { request } = host.runs.calls.start[0]
  assert.equal(request.kind, 'gradle')
  assert.equal(request.module, ':app')
  assert.equal(request.cwd, '')
  assert.deepEqual(request.origin, { source: 'gradle', label: ':app bootRun classes' })
  assert.equal(request.label, 'Gradle: :app bootRun classes')
  assert.deepEqual(request.argv, ['/ws/gradlew', '--console=plain', ':app:bootRun', ':app:classes'])
})

test('★ gradleRun：非法任务 / 空任务 / 未配置命令 → 可读失败且不起 run', async () => {
  const host = makeHost({ files: { '/ws/gradlew': '#!/bin/sh\n' } })
  for (const tasks of [[], ['--init-script'], ['bad task'], ['a b']]) {
    const result = await host.service.gradleRun(WS, { projectPath: '', tasks })
    assert.equal(result.ok, false, JSON.stringify(tasks))
    assert.equal(typeof result.reason, 'string')
  }
  assert.equal(host.runs.calls.start.length, 0)

  const unconfigured = makeHost()
  const result = await unconfigured.service.gradleRun(WS, { projectPath: '', tasks: ['build'] })
  assert.equal(result.ok, false)
  assert.match(result.reason, /Gradle/u)
})

test('★ gradleInstall：委派 core 的 toolchainInstall(kind=gradle) 并投影结果', async () => {
  const host = makeHost({
    runs: { installResult: { ok: true, value: '/toolchains/gradle/8.9', version: '8.9', details: { stage: 'done' } } },
  })
  const signal = new AbortController().signal
  const result = await host.service.gradleInstall(WS, { version: '8.9', force: true }, signal)
  assert.deepEqual(result, { ok: true, version: '8.9', root: '/toolchains/gradle/8.9' })
  assert.equal(host.runs.calls.install.length, 1)
  const call = host.runs.calls.install[0]
  assert.equal(call.kind, 'gradle')
  assert.deepEqual(call.installOptions, { version: '8.9', force: true })
  assert.equal(call.signal, signal)
})

test('★ gradleInstall：失败 / 取消的字段透传（面板要能显示阶段与下一步）', async () => {
  const failed = makeHost({
    runs: { installResult: { ok: false, reason: 'download failed', hint: 'check network', stage: 'download' } },
  })
  assert.deepEqual(await failed.service.gradleInstall(WS), {
    ok: false,
    reason: 'download failed',
    hint: 'check network',
    stage: 'download',
  })

  const cancelled = makeHost({ runs: { installResult: { ok: false, reason: 'canceled', cancelled: true } } })
  assert.deepEqual(await cancelled.service.gradleInstall(WS), { ok: false, reason: 'canceled', cancelled: true })
})

test('★ 离线模式：设置落盘到 .dshremote/gradle/settings.json，模型 / 依赖 / 执行都带 --offline', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-gradle-offline-'))
  try {
    const host = makeHost({
      files: { [`${root}/gradlew`]: '#!/bin/sh\n' },
      subprocess: (spec) => ({
        code: 0,
        out: spec.argv.includes(':dshGradleModel')
          ? modelOut({ gradleVersion: '8.9', projects: [], configurations: [] })
          : depsOut({ projectPath: '', configuration: 'compileClasspath', graph: [] }),
      }),
    })
    assert.deepEqual(await host.service.gradleOffline({ workspaceRoot: root }), { offline: false })
    assert.deepEqual(await host.service.gradleOfflineSet({ workspaceRoot: root }, true), { offline: true })
    const onDisk = JSON.parse(await readFile(path.join(root, '.dshremote', 'gradle', 'settings.json'), 'utf8'))
    assert.deepEqual(onDisk, { offline: true }, '开关要真的写进工作区设置文件')

    await host.service.gradleModel({ workspaceRoot: root }, true)
    assert.ok(host.subprocess.calls.at(-1).argv.includes('--offline'), '模型查询带 --offline')
    await host.service.gradleDependencies({ workspaceRoot: root }, '', 'compileClasspath')
    assert.ok(host.subprocess.calls.at(-1).argv.includes('--offline'), '依赖解析带 --offline')
    await host.service.gradleRun({ workspaceRoot: root }, { projectPath: '', tasks: ['build'] })
    const argv = host.runs.calls.start.at(-1).request.argv
    assert.deepEqual(argv.slice(0, 3), [`${root}/gradlew`, '--console=plain', '--offline'], '执行带 --offline')

    await host.service.gradleOfflineSet({ workspaceRoot: root }, false)
    await host.service.gradleModel({ workspaceRoot: root }, true)
    assert.equal(host.subprocess.calls.at(-1).argv.includes('--offline'), false, '关掉后不再带')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('★ gradleResolve：一次 Gradle 进程解析 classpath；失败告警逐条解出来', async () => {
  const warn = (code, message) =>
    `DSH_GRADLE_WARN:${Buffer.from(JSON.stringify({ code, message }), 'utf8').toString('base64')}`
  const host = makeHost({
    files: { '/ws/gradlew': '#!/bin/sh\n' },
    subprocess: () => ({ code: 0, out: `${warn('gradle.resolve-failed', 'root compileClasspath: boom')}\n`, err: '' }),
  })
  const result = await host.service.gradleResolve(WS)
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings.map((warning) => warning.code), ['gradle.resolve-failed'])
  assert.equal(host.subprocess.calls.at(-1).argv.at(-1), ':dshGradleResolve')
})

test('★ gradleDaemon：status / stop 都走同一条命令解析，输出原样返回', async () => {
  const host = makeHost({
    files: { '/ws/gradlew': '#!/bin/sh\n' },
    subprocess: () => ({ code: 0, out: 'No Gradle daemons are running.\n', err: '' }),
  })
  const status = await host.service.gradleDaemon(WS, 'status')
  assert.equal(status.ok, true)
  assert.match(status.output, /daemons/u)
  assert.deepEqual(host.subprocess.calls.at(-1).argv.slice(-1), ['--status'])

  const stop = await host.service.gradleDaemon(WS, 'stop')
  assert.equal(stop.ok, true)
  assert.deepEqual(host.subprocess.calls.at(-1).argv.slice(-1), ['--stop'])
})

test('★ gradleDaemon：没有可解析的命令 → 可读原因，不起子进程', async () => {
  const host = makeHost({ files: { '/ws/build.gradle': '' } })
  const result = await host.service.gradleDaemon(WS, 'status')
  assert.equal(result.ok, false)
  assert.match(result.reason, /Gradle/u)
  assert.equal(host.subprocess.calls.length, 0)
})
