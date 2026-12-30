/**
 * **启动前准备（BeforeRunTask）的构建工具端口注入**（run-failure-and-diagnostics 票 06）。
 *
 * 票 11/14 留下的接缝：核心调准备项时只给 `RunPreparationInput`（root / 模块 /
 * 主类 / 生效环境），而构建端口是「按工作区解析」的、只有核心能拿到 —— 于是
 * Java 的 `jvm-build` 准备项只能是 `needed:false` 占位，真正的编译藏在 dev loop
 * 里（两条路径各走各的）。
 *
 * 票 06 把端口接进契约：`RunPreparationInput.build` = 窄端口（`JvmBuildPort`，
 * 完整构建贡献的结构子集）+ 核心已绑定的上下文（工具链窄端口只有核心能造）。
 * 这个文件钉住**核心这一侧**：
 *
 * - 一次 `prepareLaunch` 只解析一次构建工具，并把**同一份**调用面交给每个步骤；
 * - 上下文里的 `env` 用**生效环境**（与随后 spawn 的子进程同一份）；
 * - 没有构建工具 / 旧宿主：不注入（字段根本不出现），插件安静降级；
 * - 准备项真的能用这个端口编译；失败经准备通道返回同一 `RunFailure` 事实。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-runs test`
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { javaHost, prepareContextOf, setTestBuildPort } from './fixtures/java-language.mjs'

const { RunsService } = await import('../lib/service.js')

const ROOT = '/work/app'

/** 一条 maven-goal 运行配置（spawn 分支，才会走 `prepareLaunch`）。 */
function mavenConfig(overrides = {}) {
  return {
    id: 'cfg_mvn',
    name: 'Maven goal',
    kind: 'maven-goal',
    origin: 'dialog',
    cwd: '',
    run: { via: 'maven', argv: ['mvn', '-q', 'package'], display: 'mvn -q package' },
    programArgs: [],
    vmArgs: [],
    env: {},
    maxInstances: 1,
    createdAt: '',
    updatedAt: '',
    ...overrides,
  }
}

/** 一条编译诊断（与票 02 的失败诊断同一个 DTO）。 */
const DIAGNOSTIC = Object.freeze({
  path: 'order-service/src/main/java/com/shop/A.java',
  line: 12,
  character: 27,
  severity: 'error',
  message: 'cannot find symbol',
  source: 'javac',
})

/** 假构建工具窄端口（只保留注入测试关心的成员形状）。 */
const BUILD_PORT = Object.freeze({
  id: 'maven',
  async projectModel() {
    return { units: [], warnings: [] }
  },
  async unitForFile() {
    return undefined
  },
  async classpath() {
    return { entries: [], warnings: [] }
  },
  async compile() {
    return { ok: true, ms: 1 }
  },
})

/** 假构建工具调用上下文（形状 = `BuildToolContext`；只做身份断言）。 */
function buildContext() {
  return {
    root: ROOT,
    platform: 'linux',
    env: {},
    toolchain: {
      async resolve() {
        return undefined
      },
    },
    signal: new AbortController().signal,
    log: () => undefined,
  }
}

/**
 * 造一个只接被测编排的假服务。
 *
 * `buildToolFor` 是核心解析构建工具的唯一入口；`preparationBuildCallFor` 用真实
 * 原型（被测对象），其余外围事实用测试给的假值。
 *
 * @param options - `{ preparations, build, env }`。
 * @returns 假服务。
 */
function fakeService(options = {}) {
  const host = options.host ?? javaHost()
  for (const preparation of options.preparations ?? []) {
    host.runContributions.register({ id: `probe-${preparation.id}`, preparations: [preparation] })
  }
  setTestBuildPort(host, options.build?.port)
  return {
    ctx: prepareContextOf(host),
    domain: host,
    log: options.log ?? { info() {}, warn() {}, debug() {} },
    // 准备步骤的构建端口由 v2 准备网关注入（本 fixture 在 runPrepare 内只解析一次）。
    prepareLaunch: RunsService.prototype.prepareLaunch,
  }
}

test('★★ 一次 prepareLaunch 只解析一次构建工具，同一份调用面交给每个步骤', async () => {
  const seen = []
  const preparations = ['one', 'two'].map((id) => ({
    id: `probe-${id}`,
    label: id,
    runTypes: ['maven-goal'],
    needed: async (input) => {
      seen.push(input)
      return false
    },
    run: async () => ({ ok: true }),
  }))
  const service = fakeService({
    preparations,
    build: { port: BUILD_PORT },
    context: buildContext(),
  })

  const result = await RunsService.prototype.prepareLaunch.call(service, ROOT, mavenConfig(), { PATH: '/bin' })
  assert.equal(result.ok, true)
  assert.equal(service.domain._prepare.detectCalls, 1, '一次准备只解析一次构建工具')
  assert.equal(seen.length, 2)
  for (const input of seen) {
    assert.equal(input.build?.port, BUILD_PORT, '窄端口原样交下来（不写适配器，ADR-0018 第 4 条）')
    assert.equal(typeof input.build?.context?.toolchain?.resolve, 'function', '上下文里必须有工具链窄端口')
    assert.equal(input.build?.context?.root, ROOT)
  }
  assert.equal(seen[0].build.context, seen[1].build.context, '同一次解析的上下文不能被复制成两份')
})

test('★ 注入的上下文用**生效环境**（与随后 spawn 的进程同一份），不是解析构建工具时的那份', async () => {
  const seen = []
  const service = fakeService({
    preparations: [
      {
        id: 'probe-env',
        label: 'Env',
        runTypes: ['maven-goal'],
        needed: async (input) => {
          seen.push(input)
          return false
        },
        run: async () => ({ ok: true }),
      },
    ],
    build: { port: BUILD_PORT },
  })
  const result = await RunsService.prototype.prepareLaunch.call(service, ROOT, mavenConfig(), {
    PATH: '/custom/bin',
    JAVA_HOME: '/opt/jdk',
  })
  assert.equal(result.ok, true)
  assert.deepEqual(seen[0].build.context.env, { PATH: '/custom/bin', JAVA_HOME: '/opt/jdk' })
})

test('★ 没有构建工具（或旧宿主）→ 不注入 build（字段根本不出现），插件安静降级', async () => {
  const seen = []
  const service = fakeService({
    preparations: [
      {
        id: 'probe-none',
        label: 'None',
        runTypes: ['maven-goal'],
        needed: async (input) => {
          seen.push(input)
          return false
        },
        run: async () => ({ ok: true }),
      },
    ],
    build: undefined,
  })
  const result = await RunsService.prototype.prepareLaunch.call(service, ROOT, mavenConfig(), {})
  assert.equal(result.ok, true)
  assert.equal('build' in seen[0], false, '没有端口 = 没有可构建的东西：字段缺席而不是 undefined 占位')
})

test('★★ 准备项能经注入的端口真正编译；失败原样走准备通道（不做核心侧特殊判断）', async () => {
  const failure = {
    phase: 'prepare',
    code: 'compile-failed',
    message: 'Compilation failed (1 error)',
    command: { label: './mvnw -q compile', argv: ['./mvnw', '-q', 'compile'], cwd: ROOT, exitCode: 1 },
    logTail: ['[ERROR] cannot find symbol'],
    diagnostics: [DIAGNOSTIC],
  }
  let compiled = 0
  const unit = { id: 'unit:', dir: '', name: 'root', kind: 'project', sourceRoots: [], outputDirs: [], resourceDirs: [] }
  const service = fakeService({
    preparations: [
      {
        id: 'probe-compile',
        label: 'Build',
        runTypes: ['maven-goal'],
        needed: async (input) => input.build !== undefined,
        run: async (input) => {
          const result = await input.build.port.compile(input.build.context, unit)
          assert.deepEqual(result, { ok: false, ms: 3, reason: 'compile failed' })
          return { ok: false, reason: 'The project could not be compiled before launch.', failure }
        },
      },
    ],
    build: {
      port: {
        ...BUILD_PORT,
        async compile() {
          compiled += 1
          return { ok: false, ms: 3, reason: 'compile failed' }
        },
      },
    },
    context: buildContext(),
  })
  const result = await RunsService.prototype.prepareLaunch.call(service, ROOT, mavenConfig(), {})
  assert.equal(result.ok, false, '准备失败必须拒绝启动（不 spawn）')
  assert.equal(compiled, 1, '准备项真的经端口调了 compile')
  assert.equal(result.failure?.phase, 'prepare')
  assert.equal(result.failure?.message, failure.message, '失败消息原样保留（v2 ProviderFailure 窄形状）')
  assert.equal(result.reason, 'The project could not be compiled before launch.')
})
