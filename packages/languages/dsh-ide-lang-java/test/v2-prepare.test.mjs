/**
 * Java v2 run provider 启动前准备（W4/W5）。
 *
 * 重点：`RoleGateway.runPrepare` 按工作区解析并注入 v2 `RunPrepareBuildPort`，Java
 * provider 把它适配成 v1 `RunPreparationBuildCall` 后复用现有 `jvmBuildPreparation`
 * （`jvm-build` 的 `needed` / `run` / 失败映射不重写）。
 *
 * 用真实 `LanguagePlatform` + `RoleGateway` + `registerJavaV2` + 假 v2 build provider
 * 覆盖：detect 选择与请求映射、compile 成功（initialLog/ms）、失败映射、无构建端口时
 * 安静跳过、缺能力/方法缺失/编译抛错的可读失败、request.build 优先于静态兜底。
 * 不要求真实 Maven/JDK；临时目录在用例结束时清理。
 *
 * 正常情况下导入 `../lib/`；本地临时编译验证时可用 `DSH_W5_LIB_ROOT` 指向临时输出。
 */
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

const LIB_ROOT = new URL(process.env.DSH_W5_LIB_ROOT ?? '../lib/', import.meta.url)
const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
const { RoleGateway } = await import('../../../base/dsh-ide-languages/lib/host/role-gateway.js')
const javaV2 = await import(new URL('v2/index.js', LIB_ROOT))

const RUNTIME = {
  resolveServer: async () => undefined,
  inspect: async () => ({ available: false }),
  editor: {},
  // createJavaRunContributions 只在 dev 存在时登记 jvm-build 准备项；这里只需要它存在。
  dev: {},
}

const UNIT = {
  id: 'app',
  dir: '',
  name: 'app',
  kind: 'project',
  sourceRoots: ['src'],
  outputDirs: ['out'],
  resourceDirs: [],
}

function callContext(providerId) {
  return {
    root: '/w',
    languageId: 'java',
    providerId,
    signal: new AbortController().signal,
    log: () => {},
  }
}

/** 注册 Java v2 全套 provider 的临时平台（不触碰 v1 注册面）。 */
function fresh() {
  const platform = new LanguagePlatform()
  const dispose = javaV2.registerJavaV2(platform, { runtime: RUNTIME })
  return { platform, dispose }
}

/** 注册假 v2 build provider；默认 detect 命中、项目模型只有根单元。 */
function registerBuild(platform, options = {}) {
  const id = options.id ?? 'test-maven#build'
  const descriptor = {
    id,
    role: 'build',
    name: 'Test build',
    scope: 'workspace',
    capabilities: options.capabilities ?? ['detect', 'projectModel', 'classpath', 'compile'],
    priority: options.priority ?? 100,
  }
  const implementation = {
    ...descriptor,
    detect: options.detect ?? (async () => true),
    projectModel: options.projectModel ?? (async () => ({ units: [UNIT], warnings: [] })),
    ...(options.unitForFile === undefined ? {} : { unitForFile: options.unitForFile }),
    ...(options.classpath === undefined ? {} : { classpath: options.classpath }),
    ...(options.compile === undefined ? {} : { compile: options.compile }),
  }
  platform.registerProvider({ descriptor, implementation })
  return id
}

async function tempProject(t) {
  const root = await fsp.mkdtemp(path.join(tmpdir(), 'dsh-java-v2-prepare-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  await fsp.mkdir(path.join(root, 'src', 'com', 'example'), { recursive: true })
  await fsp.writeFile(
    path.join(root, 'src', 'com', 'example', 'Main.java'),
    'package com.example; public class Main {}\n',
  )
  return root
}

test('Java v2 prepare（经 RoleGateway）：detect 命中 → 注入构建端口 → jvm-build 编译成功并回传 initialLog/ms', async (t) => {
  const root = await tempProject(t)
  const env = { JAVA_HOME: '/fake/jdk' }
  const seen = []
  const { platform } = fresh()
  registerBuild(platform, {
    detect: async (request, ctx) => {
      seen.push(['detect', request, ctx.providerId, ctx.root])
      return true
    },
    projectModel: async (request, ctx) => {
      seen.push(['projectModel', request, ctx.providerId, ctx.root])
      return { units: [UNIT], warnings: [] }
    },
    compile: async (request, ctx) => {
      seen.push(['compile', request, ctx.providerId, ctx.root])
      return { ok: true, ms: 12, initialLog: 'Before launch: mvn -q compile\ncompiled' }
    },
  })
  const gateway = new RoleGateway(platform)
  const result = await gateway.runPrepare('java#run', {
    root,
    templateId: 'java-application',
    config: { module: '', entryPoint: 'com.example.Main' },
    env,
  })
  assert.deepEqual(result, {
    ok: true,
    initialLog: 'Before launch: mvn -q compile\ncompiled',
    ms: 12,
  })
  // detect 由网关发起；needed 与 run 各自经 projectModel 解析一次构建单元，再 compile 一次
  assert.deepEqual(
    seen.map(([method]) => method),
    ['detect', 'projectModel', 'projectModel', 'compile'],
  )
  const base = { root, platform: process.platform, env }
  assert.deepEqual(seen[0].slice(0, 2), ['detect', base])
  assert.equal(seen[0][2], 'test-maven#build')
  assert.equal(seen[0][3], root)
  assert.deepEqual(seen[1].slice(0, 2), ['projectModel', base])
  assert.deepEqual(seen[2].slice(0, 2), ['projectModel', base])
  assert.equal(seen[3][0], 'compile')
  assert.deepEqual(seen[3][1], { ...base, unit: UNIT })
  assert.equal(seen[3][2], 'test-maven#build')
  assert.equal(seen[3][3], root)
})

test('Java v2 prepare：compile 失败 → ok:false + 可读 reason + v2 failure（providerId/domain/code/logTail）', async (t) => {
  const root = await tempProject(t)
  const { platform } = fresh()
  registerBuild(platform, {
    compile: async () => ({
      ok: false,
      ms: 9,
      output: 'src/com/example/Main.java:3: error: cannot find symbol',
      initialLog: 'Before launch: mvn -q compile',
      diagnostics: [
        {
          uri: 'src/com/example/Main.java',
          range: { start: { line: 2, character: 0 }, end: { line: 2, character: 20 } },
          severity: 'error',
          message: 'cannot find symbol',
        },
        {
          uri: 'src/com/example/Main.java',
          range: { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } },
          severity: 'information',
          message: 'note',
        },
      ],
    }),
  })
  const gateway = new RoleGateway(platform)
  const result = await gateway.runPrepare('java#run', {
    root,
    templateId: 'java-application',
    config: { module: '', entryPoint: 'com.example.Main' },
    env: {},
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /could not be compiled before launch/iu)
  assert.equal(result.initialLog, 'Before launch: mvn -q compile')
  assert.equal(result.failure?.providerId, 'java#run')
  assert.equal(result.failure?.domain, 'run')
  assert.equal(result.failure?.code, 'compile-failed')
  assert.equal(result.failure?.message, 'Compilation failed (1 error)')
  assert.match(result.failure?.logTail ?? '', /cannot find symbol/u)
})

test('Java v2 prepare：无 build provider 或 detect 全 false/抛错 → 不注入 build，jvm-build 安静跳过', async (t) => {
  const root = await tempProject(t)
  const request = {
    root,
    templateId: 'java-application',
    config: { module: '', entryPoint: 'com.example.Main' },
    env: {},
  }

  // 没有任何 build provider
  const empty = fresh()
  assert.deepEqual(await new RoleGateway(empty.platform).runPrepare('java#run', request), { ok: true })
  empty.dispose()

  // detect false + detect 抛错：都未命中；不调用 projectModel / compile
  const { platform } = fresh()
  let modelCalls = 0
  let compileCalls = 0
  registerBuild(platform, {
    id: 'test-false#build',
    priority: 20,
    detect: async () => false,
    projectModel: async () => {
      modelCalls += 1
      return { units: [UNIT], warnings: [] }
    },
    compile: async () => {
      compileCalls += 1
      return { ok: true, ms: 1 }
    },
  })
  registerBuild(platform, {
    id: 'test-broken#build',
    priority: 10,
    detect: async () => {
      throw new Error('detect-fail')
    },
  })
  const gateway = new RoleGateway(platform)
  assert.deepEqual(await gateway.runPrepare('java#run', request), { ok: true })
  assert.equal(modelCalls, 0)
  assert.equal(compileCalls, 0)
})

test('Java v2 prepare：选中的构建工具缺 compile 能力或编译抛错 → ok:false + 可读 reason', async (t) => {
  const root = await tempProject(t)
  const request = {
    root,
    templateId: 'java-application',
    config: { module: '', entryPoint: 'com.example.Main' },
    env: {},
  }

  // 声明了 detect/projectModel 但没声明 compile
  const minimal = fresh()
  registerBuild(minimal.platform, {
    id: 'test-min#build',
    priority: 30,
    capabilities: ['detect', 'projectModel'],
  })
  const missing = await new RoleGateway(minimal.platform).runPrepare('java#run', request)
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /jvm-build/u)
  assert.match(missing.reason, /capability "compile"/u)
  assert.equal(missing.failure?.providerId, 'java#run')
  assert.equal(missing.failure?.domain, 'run')
  assert.equal(missing.failure?.code, 'prepare-failed')

  // compile 抛错 → 归一为可读失败，不吞成成功
  const broken = fresh()
  registerBuild(broken.platform, {
    id: 'test-boom#build',
    priority: 30,
    compile: async () => {
      throw new Error('compile-boom')
    },
  })
  const boom = await new RoleGateway(broken.platform).runPrepare('java#run', request)
  assert.equal(boom.ok, false)
  assert.match(boom.reason, /jvm-build/u)
  assert.match(boom.reason, /compile-boom/u)
  assert.equal(boom.failure?.providerId, 'java#run')
  assert.equal(boom.failure?.code, 'prepare-failed')
})

test('Java v2 provider：request.build 优先于 options.prepareBuild；端口缺可选方法时给出可读失败', async () => {
  const ctx = callContext('java#run')
  const seen = []
  const contributor = {
    id: 'java',
    runTypes: [],
    preparations: [
      {
        id: 'probe',
        label: 'Probe',
        runTypes: ['java-application'],
        needed: async (input) => {
          seen.push(input.build?.context.root)
          return input.build !== undefined
        },
        run: async (input) => {
          const built = await input.build.port.compile(input.build.context, UNIT)
          return { ok: true, initialLog: built.initialLog, ms: built.ms }
        },
      },
    ],
  }
  const staticCall = {
    port: {
      projectModel: async () => ({ units: [UNIT], warnings: [] }),
      unitForFile: async () => undefined,
      classpath: async () => ({ entries: [], warnings: [] }),
      compile: async () => ({ ok: true, ms: 99, initialLog: 'static' }),
    },
    context: {
      root: '/static',
      platform: 'linux',
      env: {},
      toolchain: { resolve: async () => undefined },
      signal: new AbortController().signal,
      log: () => {},
    },
  }
  const provider = javaV2.createJavaRunProvider(contributor, { prepareBuild: staticCall })

  // 动态端口（请求自带）→ 用动态端口，忽略静态兜底
  const dynamicPort = {
    providerId: 'dynamic#build',
    detect: async () => true,
    projectModel: async () => ({ units: [UNIT], warnings: [] }),
    compile: async () => ({ ok: true, ms: 2, initialLog: 'dynamic' }),
  }
  assert.deepEqual(
    await provider.prepare(
      {
        root: '/dynamic',
        templateId: 'java-application',
        config: { module: '', entryPoint: 'com.example.Main' },
        env: {},
        build: dynamicPort,
      },
      ctx,
    ),
    { ok: true, initialLog: 'dynamic', ms: 2 },
  )
  assert.deepEqual(seen, ['/dynamic'])

  // 请求没有 build → 退回静态 options.prepareBuild
  assert.deepEqual(
    await provider.prepare(
      {
        root: '/dynamic',
        templateId: 'java-application',
        config: { module: '', entryPoint: 'com.example.Main' },
        env: {},
      },
      ctx,
    ),
    { ok: true, initialLog: 'static', ms: 99 },
  )
  assert.deepEqual(seen, ['/dynamic', '/static'])

  // 端口缺少可选 compile 成员：可读失败，不静默成功
  const partial = await provider.prepare(
    {
      root: '/dynamic',
      templateId: 'java-application',
      config: {},
      env: {},
      build: {
        providerId: 'partial#build',
        detect: async () => true,
        projectModel: async () => ({ units: [], warnings: [] }),
      },
    },
    ctx,
  )
  assert.equal(partial.ok, false)
  assert.match(partial.reason, /does not implement compile\(\)/u)
  assert.equal(partial.failure?.providerId, 'java#run')
  assert.equal(partial.failure?.domain, 'run')
  assert.equal(partial.failure?.code, 'prepare-failed')
})
