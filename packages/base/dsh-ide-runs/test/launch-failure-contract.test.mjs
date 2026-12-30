/**
 * **RunFailure 贯穿宿主接缝 + 失败诊断 overlay**（run-failure-and-diagnostics 票 02；
 * spec §4.3 / §4.6 / D2 / D3）。
 *
 * 宿主这一层有两个失败方式，都是静默的：
 *
 * 1. 语言插件给了 `failure`（阶段 / 稳定码 / 命令 / 诊断），但宿主只把
 *    `reason` 透出去 —— 客户端 / AI / Problems 全拿不到结构化事实；
 * 2. 失败携带的编译诊断没有进 `languageServiceDiagnostics` —— 用户点 ▶ 失败后
 *    Problems 还是空的（D3 要求语言插件只产数据、不用额外注册检查 provider）。
 *
 * 所以这里直接走服务层原型方法（与 `run-config.test.mjs` / `launch-capability.test.mjs`
 * 同一手法），钉住：
 * - `prepareLaunch` / `startDev` / `startPlainJava` / `buildLaunch` 四个接缝的
 *   `failure` 透传（旧 `reason`-only 插件按接缝 fallback 归一，不出现空 phase）；
 * - `launchRun` 失败时记录 `failure.diagnostics`、成功时清空、新失败覆盖；
 * - `languageServiceDiagnostics` 的合并顺序（LSP → overlay）。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-runs test`
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { javaHost, prepareContextOf } from './fixtures/java-language.mjs'

const { RunsService } = await import('../lib/service.js')
const { FailureDiagnosticsOverlay } = await import('../lib/diagnostics/failure-overlay.js')

const ROOT = '/work/app'

/** 一条编译诊断。 */
const DIAGNOSTIC = Object.freeze({
  path: 'src/main/java/demo/DemoApplication.java',
  line: 12,
  character: 8,
  severity: 'error',
  message: 'cannot find symbol',
  source: 'javac',
})

/**
 * 一条 maven-goal 运行配置（spawn 分支，才会走 `prepareLaunch`）。
 * @param overrides - 覆盖字段。
 * @returns 运行配置。
 */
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

/**
 * 造一个能跑 `launchRun` 的假服务。
 *
 * 只 stub 外围事实（配置 / 工具链 / 环境 / 启动），**不** stub 被测的接缝方法：
 * `prepareLaunch` / `startDev` / `startPlainJava` / `withMode` / `withOrigin` 都
 * 接到真实原型上，这样测的是真实编排。
 *
 * @param options - `{ config, preparations, start, host }`。
 * @returns 假服务。
 */
function fakeService(options = {}) {
  const config = options.config ?? mavenConfig()
  const preparations = options.preparations ?? []
  const host = options.host ?? javaHost()
  for (const preparation of preparations) {
    host.runContributions.register({ id: `probe-${preparation.id}`, preparations: [preparation] })
  }
  const started = []
  return {
    lastFailureDiagnostics: new FailureDiagnosticsOverlay(),
    config: {},
    log: { info() {}, warn() {}, debug() {} },
    ctx: prepareContextOf(host),
    domain: host,
    devLoops: new Map(),
    // 真实编排方法（被测对象）。
    prepareLaunch: RunsService.prototype.prepareLaunch,
    startDev: RunsService.prototype.startDev,
    startPlainJava: RunsService.prototype.startPlainJava,
    withMode: RunsService.prototype.withMode,
    withOrigin: RunsService.prototype.withOrigin,
    recordFailureDiagnostics: RunsService.prototype.recordFailureDiagnostics,
    clearFailureDiagnostics: RunsService.prototype.clearFailureDiagnostics,
    refusedLaunch: RunsService.prototype.refusedLaunch,
    // 外围事实。
    launch: { find: () => config, save: async (_root, next) => next },
    async repairStaleLaunchConfig(_root, stored) {
      return stored
    },
    async workspaceToolchainFor() {
      return {
        project: { config: {} },
        workspace: {
          registry: {
            get: () => undefined,
            list: (kind) =>
              kind === 'jdk'
                ? [{ id: 'jdk_1', kind: 'jdk', path: '/opt/jdk', source: 'manual' }]
                : kind === 'maven'
                  ? [{ id: 'maven_1', kind: 'maven', path: '/opt/mvn', source: 'manual' }]
                  : [],
          },
          resolved: { jdk: { path: '/opt/jdk' }, maven: { path: '/opt/mvn' } },
        },
      }
    },
    environmentOf() {
      return {}
    },
    async javaRequirementFor() {
      return undefined
    },
    async toolchainUsableOf() {
      return () => true
    },
    pluginBuildToolExecutable: async () => undefined,
    resolveBuildPortFor: async () => undefined,
    // ★ 票 06：准备步骤的构建调用面（本文件的用例都不经过真实构建工具解析）。
    preparationBuildCallFor: async () => undefined,
    async start(_scope, request) {
      started.push(request)
      return options.start === undefined ? { ok: true } : options.start(request)
    },
    started,
    // dev 分支：假 loop 直接返回测试给的 DevLoopStartResult。
    async devLoopFor() {
      return {
        prepare: async () => ({}),
        start: async () => options.devStart ?? { ok: false, reason: 'dev start failed' },
        startPlain: async () => options.plainStart ?? { ok: false, reason: 'plain start failed' },
        reload: async () => ({ ok: true }),
        stop: async () => ({ ok: true }),
        state: () => null,
      }
    },
    registry: { setMode: () => undefined, setOrigin: () => undefined, get: () => undefined },
    configCapability: () => ({ run: { ok: true }, debug: { ok: true }, dev: { ok: true } }),
    fallbackViaOf: () => undefined,
    resolveLaunchCommand: RunsService.prototype.resolveLaunchCommand,
    devLoopForRunType: () => undefined,
  }
}

// ─────────────────── 接缝 1：RunPreparationResult.failure ───────────────────

test('★ prepareLaunch：插件给结构化 failure → 原样透传（含诊断 / 命令 / 自定义码）', async () => {
  const failure = {
    phase: 'prepare',
    code: 'compile-failed',
    message: 'Compilation failed (1 error)',
    command: { label: './gradlew :classes', argv: ['./gradlew', ':classes'], cwd: '', exitCode: 1 },
    diagnostics: [DIAGNOSTIC],
  }
  const service = fakeService({
    preparations: [
      {
        id: 'jvm-build',
        label: 'Build',
        runTypes: ['maven-goal'],
        needed: async () => true,
        run: async () => ({ ok: false, reason: 'javac failed', failure, initialLog: 'compile log' }),
      },
    ],
  })
  const result = await RunsService.prototype.prepareLaunch.call(service, ROOT, mavenConfig(), {})
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'javac failed', '旧 reason 必须保留（社区插件 / 旧客户端读它）')
  assert.deepEqual(result.failure, failure, '结构化 failure 原样透传（宿主不认识 compile-failed）')
})

test('★ prepareLaunch：旧插件只给 reason → 不带 failure（由 launchRun 按 prepare 接缝归一）', async () => {
  const service = fakeService({
    preparations: [
      {
        id: 'jvm-build',
        label: 'Build',
        runTypes: ['maven-goal'],
        needed: async () => true,
        run: async () => ({ ok: false, reason: 'Build failed' }),
      },
    ],
  })
  const result = await RunsService.prototype.prepareLaunch.call(service, ROOT, mavenConfig(), {})
  assert.deepEqual(result, { ok: false, reason: 'Build failed' })
})

// ─────────────────── 接缝 2/3：DevLoopStartResult.failure ───────────────────

test('★ startDev / startPlainJava：插件 failure 透传并按 prepare 接缝归一旧 reason-only', async () => {
  const failure = {
    phase: 'prepare',
    code: 'compile-failed',
    message: 'javac failed',
    diagnostics: [DIAGNOSTIC],
  }
  const registration = { id: 'jvm', label: 'JVM reload', runTypes: ['java-application'], strategies: ['hotswap'], create: () => undefined }
  const request = { label: 'demo', kind: 'custom', module: '', entryPoint: 'demo.Main', cwd: '', argv: [] }
  const structured = fakeService({ devStart: { ok: false, reason: 'compile failed', failure } })
  const devResult = await RunsService.prototype.startDev.call(structured, ROOT, registration, request, 'cfg_1')
  assert.equal(devResult.ok, false)
  assert.equal(devResult.reason, 'compile failed')
  assert.deepEqual(devResult.failure, failure)

  const structuredPlain = fakeService({ plainStart: { ok: false, reason: 'compile failed', failure } })
  const plainResult = await RunsService.prototype.startPlainJava.call(structuredPlain, ROOT, registration, request, 'cfg_1')
  assert.equal(plainResult.ok, false)
  assert.deepEqual(plainResult.failure, failure)

  // 旧插件：只有 reason → phase/code 用 prepare 接缝兜底（不能出现空 phase）。
  const legacy = fakeService({ devStart: { ok: false, reason: 'legacy compile failed' } })
  const legacyResult = await RunsService.prototype.startDev.call(legacy, ROOT, registration, request, 'cfg_1')
  assert.equal(legacyResult.failure.phase, 'prepare')
  assert.equal(legacyResult.failure.code, 'prepare-failed')
  assert.equal(legacyResult.failure.message, 'legacy compile failed')

  // 成功：overlay 清空（上一轮失败诊断不能留到这次成功之后）。
  const overlay = new FailureDiagnosticsOverlay()
  overlay.record(ROOT, { diagnostics: [DIAGNOSTIC] }, 1)
  const ok = fakeService({ devStart: { ok: true }, plainStart: { ok: true } })
  ok.lastFailureDiagnostics = overlay
  await RunsService.prototype.startDev.call(ok, ROOT, registration, request, 'cfg_1')
  assert.deepEqual(overlay.diagnostics(ROOT), [], 'dev 启动成功要清掉失败诊断 overlay')
})

// ─────────────────── launchRun：接缝归一 + overlay 记录/清空 ───────────────────

test('★★ launchRun（启动前任务失败）：failure 归一到 prepare + 诊断进 overlay + reason 保留', async () => {
  const failure = {
    phase: 'prepare',
    code: 'compile-failed',
    message: 'Compilation failed (1 error)',
    diagnostics: [DIAGNOSTIC],
  }
  const service = fakeService({
    preparations: [
      {
        id: 'jvm-build',
        label: 'Build',
        runTypes: ['maven-goal'],
        needed: async () => true,
        run: async () => ({ ok: false, reason: 'compile failed', failure }),
      },
    ],
  })
  const result = await RunsService.prototype.launchRun.call(service, { workspaceRoot: ROOT }, 'cfg_mvn', 'run')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'compile failed')
  assert.deepEqual(result.failure, failure)
  assert.deepEqual(service.lastFailureDiagnostics.diagnostics(ROOT), [DIAGNOSTIC], '失败诊断进 overlay（Problems / 编辑器同源）')
})

test('★★ launchRun（旧 reason-only 启动前任务）：failure 用 prepare/prepare-failed 兜底，不出现空 phase', async () => {
  const service = fakeService({
    preparations: [
      {
        id: 'jvm-build',
        label: 'Build',
        runTypes: ['maven-goal'],
        needed: async () => true,
        run: async () => ({ ok: false, reason: 'Build failed' }),
      },
    ],
  })
  const result = await RunsService.prototype.launchRun.call(service, { workspaceRoot: ROOT }, 'cfg_mvn', 'run')
  assert.equal(result.failure.phase, 'prepare')
  assert.equal(result.failure.code, 'prepare-failed')
  assert.equal(result.failure.message, 'Build failed')
  assert.deepEqual(service.lastFailureDiagnostics.diagnostics(ROOT), [], '没有诊断的失败清空旧 overlay')
})

test('★ launchRun（配置非法 / buildLaunch 失败）：补 configuration 阶段', async () => {
  // 空命令：buildLaunch 直接失败（spawn 分支）。
  const service = fakeService({
    config: mavenConfig({ run: { via: 'maven', argv: [], display: '' } }),
  })
  const result = await RunsService.prototype.launchRun.call(service, { workspaceRoot: ROOT }, 'cfg_mvn', 'run')
  assert.equal(result.ok, false)
  assert.equal(result.failure.phase, 'configuration')
  assert.equal(result.failure.code, 'configuration-invalid')
  assert.match(result.failure.message, /empty/u)
})

test('★ launchRun（工具链缺口）：failure.phase=toolchain + issue 两处都在（旧字段留一个版本）', async () => {
  const service = fakeService()
  // 有 JDK、没有 Maven：resolved 里 maven 缺席 → toolchainIssueForLaunch 给 maven 缺口。
  service.workspaceToolchainFor = async () => ({
    project: { config: {} },
    workspace: {
      registry: {
        get: () => undefined,
        list: (kind) => (kind === 'jdk' ? [{ id: 'jdk_1', kind: 'jdk', path: '/opt/jdk', source: 'manual' }] : []),
      },
      resolved: { jdk: { path: '/opt/jdk' } },
    },
  })
  const result = await RunsService.prototype.launchRun.call(service, { workspaceRoot: ROOT }, 'cfg_mvn', 'run')
  assert.equal(result.ok, false)
  assert.equal(result.failure.phase, 'toolchain')
  assert.equal(result.failure.code, 'toolchain-missing')
  assert.equal(result.issue.kind, 'maven', '旧字段 issue 保留一个版本')
  assert.deepEqual(result.failure.issue, result.issue, '新字段 failure.issue 是客户端优先读的那个')
})

test('★★ launchRun（成功）：清掉失败诊断 overlay（上一轮诊断不能挂在新进程上）', async () => {
  const service = fakeService({
    start: () => ({ ok: true, run: { id: 'run_1', kind: 'maven', mode: 'run', module: '', label: 'x' } }),
  })
  service.lastFailureDiagnostics.record(ROOT, { diagnostics: [DIAGNOSTIC] }, 1)
  const result = await RunsService.prototype.launchRun.call(service, { workspaceRoot: ROOT }, 'cfg_mvn', 'run')
  assert.equal(result.ok, true)
  assert.deepEqual(service.lastFailureDiagnostics.diagnostics(ROOT), [])
})

test('★ launchRun（新的失败不带诊断）：覆盖/清空旧 overlay（只保留最近一次）', async () => {
  const service = fakeService({
    config: mavenConfig({ run: { via: 'maven', argv: [], display: '' } }),
  })
  service.lastFailureDiagnostics.record(ROOT, { diagnostics: [DIAGNOSTIC] }, 1)
  await RunsService.prototype.launchRun.call(service, { workspaceRoot: ROOT }, 'cfg_mvn', 'run')
  assert.deepEqual(service.lastFailureDiagnostics.diagnostics(ROOT), [])
})

// ─────────────────── 票 06：dev / spawn 两条分支的失败同形 ───────────────────

/**
 * 一条 `via: 'java'` 的运行配置（dev 分支；编译在插件 loop 内部）。
 * @returns 运行配置。
 */
function springBootConfig(overrides = {}) {
  return {
    id: 'cfg_dev',
    name: 'OrderServiceApplication',
    kind: 'spring-boot',
    origin: 'gutter',
    anchor: { file: 'order-service/src/main/java/com/shop/A.java', mainClass: 'com.shop.OrderServiceApplication' },
    cwd: '',
    run: { via: 'java', argv: [], module: 'order-service', display: 'java -cp <x> com.shop.OrderServiceApplication' },
    programArgs: [],
    vmArgs: [],
    env: {},
    maxInstances: 1,
    createdAt: '',
    updatedAt: '',
    ...overrides,
  }
}

test('★★ 票 06：spawn 准备失败与 dev 分支编译失败产出同一 RunFailure 形状（UI 无需分支）', async () => {
  /*
   * 两条分支都经 `compileRunFailureOf()` 包装（lang-java 的 preparation.ts 只有
   * 一份实现）：这里用**同一份期望字面值**分别喂给两个接缝，断言核心归一后的
   * `StartRunResult.failure` 逐字段一致 —— 客户端 / Problems / AI 不需要知道
   * 失败来自"启动前任务"还是"dev loop 内部编译"。
   */
  const failure = {
    phase: 'prepare',
    code: 'compile-failed',
    message: 'Compilation failed (2 errors)',
    command: { label: './mvnw -q compile', argv: ['./mvnw', '-q', 'compile'], cwd: ROOT, exitCode: 1 },
    logTail: ['[ERROR] cannot find symbol'],
    diagnostics: [DIAGNOSTIC],
  }

  // spawn：Java 的 jvm-build 准备项（票 06 起核心注入构建端口，真正编译）。
  const spawnService = fakeService({
    preparations: [
      {
        id: 'jvm-build',
        label: 'Build',
        runTypes: ['maven-goal'],
        needed: async () => true,
        run: async () => ({ ok: false, reason: 'compile failed', failure }),
      },
    ],
  })
  const spawn = await RunsService.prototype.launchRun.call(spawnService, { workspaceRoot: ROOT }, 'cfg_mvn', 'run')

  // dev：插件 loop 在 `startPlain` 里用同一份包装返回（票 03 的接线）。
  const devService = fakeService({
    config: springBootConfig(),
    plainStart: { ok: false, reason: 'compile failed', failure: { ...failure, diagnostics: [{ ...DIAGNOSTIC }] } },
  })
  devService.devLoopForRunType = () => ({ id: 'jvm', label: 'JVM reload', runTypes: ['spring-boot'], strategies: ['hotswap'] })
  const dev = await RunsService.prototype.launchRun.call(devService, { workspaceRoot: ROOT }, 'cfg_dev', 'run')

  assert.equal(spawn.ok, false, '准备失败不 spawn')
  assert.equal(dev.ok, false, 'dev 编译失败起不了实例')
  assert.equal(spawn.failure.phase, 'prepare')
  assert.equal(dev.failure.phase, 'prepare')
  assert.deepEqual(spawn.failure, dev.failure, '两条路径的 RunFailure 必须同形')
  assert.deepEqual(spawn.failure.diagnostics, [DIAGNOSTIC])
})

// ─────────────────── 票 08：失败出口脱敏（spec §4.2「核心截断/脱敏」） ───────────────────
//
// `RunFailure.logTail` 是 Gradle / Maven / npm 的**原始输出尾部**：启动失败时工具
// 经常把收到的 env、代理 URL、registry token 原样打出来。这些文本会直达失败控制台、
// Problems、AI 工具与未来远程客户端 —— 不脱敏 = 把秘密抄进用户能截图的地方。
//
// 脱敏规则复用语言服务既有实现（`language-service/redact.ts`：env 秘密值、URL
// userinfo、Bearer），宿主失败出口统一做一次；旧 `reason` 字符串与宿主日志里的
// 编译输出同样不能漏（它们也是「用户能看到的失败原文」）。

test('★★ 票 08：宿主失败出口脱敏 —— logTail / message / 旧 reason / before-launch 日志都不含明文秘密', async () => {
  const secret = 'ghp_abcdefghijklmnop'
  const env = { FAKE_DEPLOY_TOKEN: secret }
  const failure = {
    phase: 'prepare',
    code: 'compile-failed',
    message: `Compilation failed while pushing with token=${secret}`,
    logTail: [
      `BUILD FAILED token=${secret}`,
      'Authorization: Bearer abcdefghijkl',
      'proxy=http://alice:s3cr3t@proxy.example:8080/path',
      '> Task :compileJava FAILED',
    ],
  }
  const logs = []
  const service = fakeService({
    preparations: [
      {
        id: 'jvm-build',
        label: 'Build',
        runTypes: ['maven-goal'],
        needed: async () => true,
        run: async () => ({ ok: false, reason: `compile failed token=${secret}`, failure, initialLog: `raw output token=${secret}` }),
      },
    ],
  })
  service.environmentOf = () => env
  service.log = {
    info(...args) {
      logs.push(args.map(String).join(' '))
    },
    warn(...args) {
      logs.push(args.map(String).join(' '))
    },
    debug() {},
  }

  const result = await RunsService.prototype.launchRun.call(service, { workspaceRoot: ROOT }, 'cfg_mvn', 'run')
  assert.equal(result.ok, false)

  const tail = (result.failure.logTail ?? []).join('\n')
  assert.doesNotMatch(tail, new RegExp(secret, 'u'), 'env 秘密值不得出现在 logTail')
  assert.match(tail, /token=\*\*\*/u, '秘密值替换成 ***（普通上下文保留）')
  assert.match(tail, /Bearer \*\*\*/u, 'Bearer token 形状脱敏（既有规则）')
  assert.match(tail, /http:\/\/\*\*\*:\*\*\*@proxy/u, 'URL userinfo 脱敏（既有规则，host/path 保留）')
  assert.match(tail, /> Task :compileJava FAILED/u, '普通日志行必须原样保留')
  assert.doesNotMatch(result.failure.message, new RegExp(secret, 'u'), 'failure.message 也是失败出口')
  assert.doesNotMatch(result.reason, new RegExp(secret, 'u'), '旧 reason 字符串也是失败出口（社区插件 / 旧客户端读它）')
  for (const line of logs) {
    assert.doesNotMatch(line, new RegExp(secret, 'u'), `宿主日志不得写明文秘密：${line}`)
  }
})

test('★ 票 08：dev 分支（DevLoopStartResult.failure）同样在失败出口脱敏', async () => {
  const secret = 'aws-secret-value-123'
  const env = { AWS_SECRET_ACCESS_KEY: secret }
  const failure = {
    phase: 'prepare',
    code: 'compile-failed',
    message: 'Compilation failed',
    logTail: [`env: AWS_SECRET_ACCESS_KEY=${secret}`, 'compile failed'],
  }
  const service = fakeService({
    config: springBootConfig({ env }),
    plainStart: { ok: false, reason: 'compile failed', failure },
  })
  service.devLoopForRunType = () => ({ id: 'jvm', label: 'JVM reload', runTypes: ['spring-boot'], strategies: ['hotswap'] })
  const result = await RunsService.prototype.launchRun.call(service, { workspaceRoot: ROOT }, 'cfg_dev', 'run')
  assert.equal(result.ok, false)
  const tail = (result.failure.logTail ?? []).join('\n')
  assert.doesNotMatch(tail, new RegExp(secret, 'u'), 'dev 分支的编译输出同样要脱敏（同一失败出口）')
  assert.match(tail, /AWS_SECRET_ACCESS_KEY=\*\*\*/u)
})
