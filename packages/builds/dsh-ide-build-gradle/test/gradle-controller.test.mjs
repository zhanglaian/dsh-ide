/**
 * **Gradle 执行控制器**（票 03）：argv / cwd / env / 超时 / 取消 / 错误分类 / single-flight。
 *
 * 单测全部 fake 子进程与 fake 缓存：不发真 Gradle、不碰网络。这里钉住的是
 * 「真机上最容易只有一次机会看见」的那些行为 —— 超时真的 terminate、取消真的
 * 杀进程、并发刷新只跑一次、失败原因归到稳定 code。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { createGradleController, classifyGradleFailure } = await import('../lib/build/gradle/controller.js')

/** 模型标记行。 */
function modelText(payload = { gradleVersion: '8.9', projects: [], configurations: [] }) {
  return `DSH_GRADLE_MODEL:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}\nBUILD SUCCESSFUL\n`
}

/** 依赖标记行。 */
function depsText(payload = { projectPath: ':', configuration: 'compileClasspath', graph: [] }) {
  return `DSH_GRADLE_DEPS:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}\n`
}

/** 一个立即完成的假子进程。 */
function fakeSubprocess(result = {}) {
  const calls = []
  const terminated = []
  return {
    calls,
    terminated,
    spawn(spec) {
      calls.push(spec)
      return {
        done: Promise.resolve({ exitCode: result.code ?? 0 }),
        collected: {
          stdout: { readFrom: () => ({ text: result.out ?? '' }) },
          stderr: { readFrom: () => ({ text: result.err ?? '' }) },
        },
        terminate() {
          terminated.push(spec.argv[0])
        },
        async waitForExit() {
          return true
        },
      }
    },
  }
}

/** 一个直到 terminate 才结束的假子进程（超时 / 取消用）。 */
function pendingSubprocess() {
  const calls = []
  let terminated = 0
  return {
    calls,
    get terminated() {
      return terminated
    },
    spawn(spec) {
      calls.push(spec)
      let resolveDone
      const done = new Promise((resolve) => {
        resolveDone = resolve
      })
      return {
        done,
        collected: {
          stdout: { readFrom: () => ({ text: '' }) },
          stderr: { readFrom: () => ({ text: '' }) },
        },
        terminate() {
          terminated += 1
          resolveDone({ exitCode: null })
        },
        async waitForExit() {
          return true
        },
      }
    },
  }
}

/** 一个内存模型缓存。 */
function memoryCache() {
  const entries = new Map()
  const calls = { read: 0, write: 0 }
  return {
    entries,
    calls,
    file: '/ws/.dshremote/gradle/model.json',
    async read(fingerprint) {
      calls.read += 1
      return entries.get(fingerprint)
    },
    async write(fingerprint, model) {
      calls.write += 1
      entries.set(fingerprint, model)
    },
  }
}

/** 造控制器（默认注入固定 init script / env / 缓存；缓存按工作区隔离，与生产同形）。 */
function controllerFor(options = {}) {
  const removed = []
  const caches = new Map()
  const cacheOf = (root) => {
    const existing = caches.get(root)
    if (existing !== undefined) return existing
    const created = options.cache ?? memoryCache()
    caches.set(root, created)
    return created
  }
  const controller = createGradleController({
    fs: () => options.fs,
    subprocess: () => options.subprocess,
    envOf: async () => options.env ?? { JAVA_HOME: '/jdk' },
    writeInitScript: async () => options.initScript ?? '/tmp/dsh-gradle-init.gradle',
    removeInitScript: async (file) => {
      removed.push(file)
    },
    cacheOf,
    timeouts: options.timeouts,
    platform: 'linux',
    now: () => 4242,
  })
  return { controller, removed }
}

const MODEL_RUN = { root: '/ws', command: '/gradle', source: 'configured', label: '/gradle' }

test('★ runModel：统一 argv / cwd / env，解析标记行，写缓存', async () => {
  const subprocess = fakeSubprocess({
    out: modelText({
      gradleVersion: '8.9',
      projects: [{ path: ':', name: 'shop', dir: '/ws', tasks: [{ name: 'bootRun', path: ':bootRun', projectPath: ':', group: 'application' }] }],
      configurations: [{ name: 'runtimeClasspath', resolvable: true }],
    }),
  })
  const cache = memoryCache()
  const { controller, removed } = controllerFor({ subprocess, cache })
  const run = await controller.runModel(MODEL_RUN)

  assert.equal(run.fromCache, false)
  assert.equal(run.model.gradleVersion, '8.9')
  assert.equal(run.model.commandSource, 'configured')
  assert.equal(run.model.commandLabel, '/gradle')
  assert.equal(run.model.fetchedAt, 4242)
  assert.deepEqual(run.model.projects[0].tasks.map((task) => task.path), [':bootRun'])
  assert.equal(cache.calls.write, 1, '成功后写缓存')
  assert.deepEqual(removed, ['/tmp/dsh-gradle-init.gradle'], '临时 init script 必须清理')

  assert.equal(subprocess.calls.length, 1)
  const request = subprocess.calls[0]
  assert.deepEqual(request.argv, [
    '/gradle',
    '--console=plain',
    '--no-configuration-cache',
    '-q',
    '--init-script',
    '/tmp/dsh-gradle-init.gradle',
    ':dshGradleModel',
  ])
  assert.equal(request.cwd, '/ws', 'cwd = 工作区根（任务用 :path:task，不用 -p）')
  assert.equal(request.env.JAVA_HOME, '/jdk', 'env 来自 core 的工作区环境')
})

test('★ runModel：缓存命中不跑子进程；refresh 强制重跑', async () => {
  const subprocess = fakeSubprocess({ out: modelText() })
  const cache = memoryCache()
  const { controller } = controllerFor({ subprocess, cache })

  const first = await controller.runModel(MODEL_RUN)
  const second = await controller.runModel(MODEL_RUN)
  assert.equal(first.fromCache, false)
  assert.equal(second.fromCache, true, '第二次命中缓存')
  assert.equal(subprocess.calls.length, 1, '命中缓存时一次 Gradle 都不起')

  const refreshed = await controller.runModel({ ...MODEL_RUN, refresh: true })
  assert.equal(refreshed.fromCache, false, 'refresh 强制重跑')
  assert.equal(subprocess.calls.length, 2)
})

test('★ runModel：同工作区并发刷新合并成一次（single-flight）', async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const calls = []
  const subprocess = {
    spawn(spec) {
      calls.push(spec)
      return {
        done: gate.then(() => ({ exitCode: 0 })),
        collected: {
          stdout: { readFrom: () => ({ text: modelText() }) },
          stderr: { readFrom: () => ({ text: '' }) },
        },
        terminate() {},
        async waitForExit() {
          return true
        },
      }
    },
    get calls() {
      return calls
    },
  }
  const { controller } = controllerFor({ subprocess })
  const [left, right] = [controller.runModel(MODEL_RUN), controller.runModel(MODEL_RUN)]
  // 让第一次查询走过缓存读取、真正 spawn（spawn 在第一个 await 之后）。
  await new Promise((resolve) => setTimeout(resolve, 0))
  try {
    assert.equal(calls.length, 1, '两个并发请求只起一个进程')
  } finally {
    // 断言失败也要放行，否则挂起的 Promise 会让整个测试进程不退出。
    release()
  }
  const results = await Promise.all([left, right])
  assert.equal(results[0].model.commandLabel, '/gradle')
  assert.equal(results[1].model.commandLabel, '/gradle')
  assert.equal(calls.length, 1)

  // 不同工作区不合并。
  const other = await controller.runModel({ ...MODEL_RUN, root: '/other' })
  assert.equal(other.model.commandLabel, '/gradle')
  assert.equal(calls.length, 2, '不同工作区各自跑')
})

test('★ runDependencies：-P 参数 + :dshGradleDeps，解析成依赖视图', async () => {
  const subprocess = fakeSubprocess({
    out: depsText({
      projectPath: ':app',
      configuration: 'compileClasspath',
      graph: [
        {
          group: 'com.acme',
          name: 'lib',
          version: '1.2',
          requested: '1.0',
          children: [{ group: 'com.acme', name: 'leaf', version: '2.0', duplicate: true, children: [] }],
        },
      ],
    }),
  })
  const { controller } = controllerFor({ subprocess })
  const view = await controller.runDependencies({
    root: '/ws',
    command: '/gradle',
    projectPath: ':app',
    configuration: 'compileClasspath',
  })
  assert.equal(view.configuration, 'compileClasspath')
  assert.deepEqual(view.dependencies, [
    {
      group: 'com.acme',
      name: 'lib',
      version: '1.2',
      requested: '1.0',
      children: [{ group: 'com.acme', name: 'leaf', version: '2.0', duplicate: true, children: [] }],
    },
  ])
  const argv = subprocess.calls[0].argv
  assert.ok(argv.includes('-PdshProject=:app'), '项目路径按 -P 传（任务仍从根执行）')
  assert.ok(argv.includes('-PdshConfiguration=compileClasspath'), 'configuration 按 -P 传')
  assert.equal(argv.at(-1), ':dshGradleDeps')
})

test('★ 超时：到点 terminate，归为 gradle.timeout（不是一条 code null 的怪错误）', async () => {
  const subprocess = pendingSubprocess()
  const { controller } = controllerFor({ subprocess, timeouts: { modelMs: 10 } })
  const run = await controller.runModel(MODEL_RUN)
  assert.equal(subprocess.terminated, 1, '超时必须 terminate 子进程')
  assert.deepEqual(run.model.warnings.map((warning) => warning.code), ['gradle.timeout'])
})

test('★ 取消：signal abort → terminate，归为 gradle.cancelled（取消不是失败）', async () => {
  const subprocess = pendingSubprocess()
  const { controller } = controllerFor({ subprocess })
  const abort = new AbortController()
  const pending = controller.runDependencies({
    root: '/ws',
    command: '/gradle',
    projectPath: '',
    configuration: 'runtimeClasspath',
    signal: abort.signal,
  })
  // 让 runDependencies 先走到 spawn，再 abort。
  await new Promise((resolve) => setTimeout(resolve, 0))
  abort.abort(new Error('user canceled'))
  const view = await pending
  assert.equal(subprocess.terminated, 1)
  assert.deepEqual(view.warnings.map((warning) => warning.code), ['gradle.cancelled'])
  assert.deepEqual(view.dependencies, [])
})

test('★ 错误分类：JAVA_HOME / JDK 不兼容 / wrapper / 插件 / 依赖 / 构建脚本 / 兜底', async () => {
  const cases = [
    ['JAVA_HOME is not set and no java command could be found', 'gradle.java-home-missing'],
    ['Unsupported class file major version 65', 'gradle.jdk-incompatible'],
    ['Could not download gradle-8.9-bin.zip (gradle-wrapper)', 'gradle.wrapper-broken'],
    ["Plugin [id: 'org.springframework.boot'] was not found", 'gradle.plugin-resolution'],
    ["Could not resolve all files for configuration ':compileClasspath'.", 'gradle.dependency-resolution'],
    ["Could not compile build file '/ws/build.gradle'.", 'gradle.build-script'],
    ['BUILD FAILED', 'gradle.failed'],
  ]
  for (const [stderr, expected] of cases) {
    const subprocess = fakeSubprocess({ code: 1, err: stderr })
    const { controller } = controllerFor({ subprocess })
    const run = await controller.runModel(MODEL_RUN)
    assert.deepEqual(run.model.warnings.map((warning) => warning.code), [expected], stderr)
    assert.match(run.model.warnings[0].message, /BUILD|JAVA_HOME|Unsupported|Plugin|compile|Could not/u, stderr)
  }
})

test('★ 错误分类：超时 / 取消优先于 stderr 内容（stderr 里常带噪音）', () => {
  assert.equal(
    classifyGradleFailure({ code: null, out: '', err: 'JAVA_HOME is not set', timedOut: true, cancelled: false, argv: ['gradle'] }).code,
    'gradle.timeout',
  )
  assert.equal(
    classifyGradleFailure({ code: null, out: '', err: 'JAVA_HOME is not set', timedOut: false, cancelled: true, argv: ['gradle'] }).code,
    'gradle.cancelled',
  )
})

test('★ spawn 失败（ENOENT）：可读 gradle.command-not-found，不是退出码 null', async () => {
  const subprocess = {
    spawn() {
      const error = new Error('spawn gradle ENOENT')
      error.code = 'ENOENT'
      throw error
    },
  }
  const { controller } = controllerFor({ subprocess })
  const run = await controller.runModel({ ...MODEL_RUN, command: 'gradle' })
  assert.deepEqual(run.model.warnings.map((warning) => warning.code), ['gradle.command-not-found'])
  assert.match(run.model.warnings[0].message, /command not found: gradle/u)
})

test('★ 坏模型输出：空模型 + gradle.no-model-output（面板给重试，不是无限骨架）', async () => {
  const subprocess = fakeSubprocess({ out: 'BUILD SUCCESSFUL' })
  const { controller } = controllerFor({ subprocess })
  const run = await controller.runModel(MODEL_RUN)
  assert.deepEqual(run.model.projects, [])
  assert.deepEqual(run.model.warnings.map((warning) => warning.code), ['gradle.no-model-output'])
})

test('★ 子进程服务缺席：可读 gradle.no-subprocess（不抛）', async () => {
  const { controller } = controllerFor({ subprocess: undefined })
  const run = await controller.runModel(MODEL_RUN)
  assert.deepEqual(run.model.warnings.map((warning) => warning.code), ['gradle.no-subprocess'])
})
