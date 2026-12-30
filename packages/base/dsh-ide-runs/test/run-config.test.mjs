/**
 * 票 01：运行配置对话框补全的**宿主侧**回归（存储 / 恢复 / 启动构建三层）。
 *
 * 这一层的失败方式都是"用户填了，但没生效"，而且**没有报错**：
 * - 对话框里填的 VM 参数没进 dev 的 argfile（`via: 'java'` 分支直接返回）；
 * - env 只进了 spawn 分支，dev 分支丢掉；
 * - 端口策略 `off` 仍然带 `expectedPort`，于是每次启动都报一次"端口不一致"；
 * - 非法值（空 env key / 越界端口 / 带换行的参数）被静默丢弃，用户以为配上了。
 *
 * 三层各自有明确入口：
 * - 存储：`launch/store.ts` 的 schema 与 `reviveConfig`（旧配置缺省值不变）；
 * - 恢复：`validateLaunchConfig`（非法值给可读错误）；
 * - 启动构建：`buildLaunch`（java 分支回填字段；dev argfile 顺序在 lang-java 侧测）。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-runs test`
 */
import assert from 'node:assert/strict'

const lib = '../lib/launch/'
const { validateLaunchConfig } = await import(`${lib}validate.js`)
const { buildLaunch } = await import(`${lib}build.js`)
const { reviveConfig } = await import(`${lib}store.js`)
const { javaHost, coreHost, prepareContextOf } = await import('./fixtures/java-language.mjs')

/** 带 Java 插件注册的语言面（票 12：core 不再注册 java）。 */
const host = javaHost()
/** 校验（带注册表）。 */
const validate = (config) => validateLaunchConfig(config, host)
/** 构建启动请求（带注册表）。 */
const build = (config, options = {}) => buildLaunch(config, { baseEnv: {}, languages: host, ...options })

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param {string} name - 断言名。
 * @param {() => unknown} fn - 断言体。
 */
function check(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

/** 一条**旧版本**的配置：没有 toolchain / port / jvmArgs / programArgs / env 之外的新字段。 */
function legacyConfig(overrides = {}) {
  return {
    id: 'cfg_old',
    name: 'OrderServiceApplication',
    kind: 'spring-boot',
    origin: 'gutter',
    anchor: { file: 'order-service/src/main/java/A.java', mainClass: 'com.shop.A' },
    cwd: '',
    run: { via: 'maven', argv: ['./mvnw', '-pl', 'order-service', 'spring-boot:run'], module: 'order-service', goals: ['spring-boot:run'], display: './mvnw -pl order-service spring-boot:run' },
    programArgs: [],
    vmArgs: [],
    env: {},
    maxInstances: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

/** 一条字段齐全的配置（01 对话框能编出来的全部字段）。 */
function fullConfig(overrides = {}) {
  return legacyConfig({
    kind: 'java-application',
    run: { via: 'java', argv: [], module: 'order-service', display: 'java -cp <x> com.shop.A' },
    programArgs: ['--spring.profiles.active=dev', '--server.port=8083'],
    vmArgs: ['-Xmx1g', '-Dfoo=bar'],
    env: { SPRING_PROFILES_ACTIVE: 'dev' },
    toolchain: { jdk: 'jdk_21', packageManager: 'pnpm' },
    port: { mode: 'auto', expected: 8083 },
    ...overrides,
  })
}

// ───────────────────────── ① 存储层：字段不丢、旧配置缺省不变 ─────────────────────────

check('存储：新字段（toolchain/vmArgs/programArgs/env/port）读回来一个不少', () => {
  const revived = reviveConfig(fullConfig())
  assert.ok(revived !== undefined)
  assert.deepEqual(revived.vmArgs, ['-Xmx1g', '-Dfoo=bar'])
  assert.deepEqual(revived.programArgs, ['--spring.profiles.active=dev', '--server.port=8083'])
  assert.equal(revived.env.SPRING_PROFILES_ACTIVE, 'dev')
  assert.equal(revived.toolchain.jdk, 'jdk_21')
  assert.equal(revived.toolchain.packageManager, 'pnpm')
  assert.equal(revived.port.mode, 'auto')
  assert.equal(revived.port.expected, 8083)
})

check('★ 旧配置缺省值不变：没有新字段也能恢复，且缺省是"空"而不是坏值', () => {
  const revived = reviveConfig(legacyConfig())
  assert.ok(revived !== undefined)
  assert.deepEqual(revived.vmArgs, [])
  assert.deepEqual(revived.programArgs, [])
  assert.deepEqual(revived.env, {})
  assert.equal(revived.toolchain, undefined)
  assert.equal(revived.port, undefined)
})

// ───────────────────────── ② 恢复层：非法值可读错误 ─────────────────────────

check('校验：合法配置返回 undefined', () => {
  assert.equal(validate(fullConfig()), undefined)
  assert.equal(validate(legacyConfig()), undefined)
})

check('校验：空 env key / 非法名字 → 可读错误（不静默丢）', () => {
  assert.match(validate(fullConfig({ env: { '': 'x' } })), /environment variable name "" is not valid/u)
  assert.match(validate(fullConfig({ env: { 'BAD NAME': 'x' } })), /BAD NAME/u)
  assert.match(validate(fullConfig({ env: { '1ABC': 'x' } })), /1ABC/u)
})

check('校验：越界 / 非整数端口 → 可读错误', () => {
  assert.match(validate(fullConfig({ port: { mode: 'auto', expected: 0 } })), /between 1 and 65535/u)
  assert.match(validate(fullConfig({ port: { mode: 'auto', expected: 70_000 } })), /between 1 and 65535/u)
  assert.match(validate(fullConfig({ port: { mode: 'auto', expected: 8.5 } })), /between 1 and 65535/u)
  assert.match(validate(fullConfig({ port: { mode: 'maybe' } })), /"auto" or "off"/u)
})

check('校验：带换行的 VM / 程序参数与 env 值 → 拒绝（argfile 一行一个参数，换行=注入）', () => {
  assert.match(validate(fullConfig({ vmArgs: ['-Xmx1g\n-agentlib:jdwp=x'] })), /line breaks/u)
  assert.match(validate(fullConfig({ programArgs: ['--x=1\r\n--y=2'] })), /line breaks/u)
  assert.match(validate(fullConfig({ env: { A: 'x\ny' } })), /line breaks/u)
})

check('校验：坏 cwd（绝对路径 / .. 越界）→ 可读错误', () => {
  assert.match(validate(fullConfig({ cwd: '/etc' })), /absolute/u)
  assert.match(validate(fullConfig({ cwd: '../other' })), /climb out/u)
})

check('校验：空工具链 id / 非法 packageManager → 可读错误', () => {
  assert.match(validate(fullConfig({ toolchain: { jdk: '' } })), /toolchain\.jdk/u)
  assert.match(validate(fullConfig({ toolchain: { packageManager: 'bun' } })), /packageManager/u)
})

check('校验：没名字 / 空命令 → 可读错误', () => {
  assert.match(validate(fullConfig({ name: '  ' })), /needs a name/u)
  assert.match(validate(legacyConfig({ run: { via: 'command', argv: [], display: '' } })), /empty/u)
})

check('★ 校验：via source（argvAtLaunch）允许空 argv；别的 spawn 策略仍要求命令', () => {
  const sourceConfig = legacyConfig({
    kind: 'java-application',
    anchor: { file: 'test/demo.java', mainClass: 'Demo2' },
    run: { via: 'source', argv: [], display: 'java test/demo.java' },
  })
  assert.equal(validate(sourceConfig), undefined, 'argv 启动时才算，保存时不该报空命令')
  // 对照：同一份配置改成 command 策略就必须有命令（argvAtLaunch 是 per-via 的）。
  assert.match(validate({ ...sourceConfig, run: { via: 'command', argv: [], display: '' } }), /empty/u)
})

// ───────────────────────── ③ 启动构建层：java 分支真的用上新值 ─────────────────────────

check('★ buildLaunch（via java）：vmArgs / programArgs / env 全部进 dev 请求（D8）', () => {
  const result = build(fullConfig(), { baseEnv: { PATH: '/usr/bin', JAVA_HOME: '/toolchain/jdk' } })
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'dev')
  assert.deepEqual(result.request.jvmArgs, ['-Xmx1g', '-Dfoo=bar'])
  assert.deepEqual(result.request.programArgs, ['--spring.profiles.active=dev', '--server.port=8083'])
  // env = 工具链注入的 baseEnv + 配置里的 env（配置赢）
  assert.equal(result.request.env.JAVA_HOME, '/toolchain/jdk')
  assert.equal(result.request.env.SPRING_PROFILES_ACTIVE, 'dev')
})

check('★ buildLaunch（via java）：端口策略进启动请求；off 时不带 expectedPort', () => {
  const auto = build(fullConfig({ port: { mode: 'auto', expected: 8083 } }), { baseEnv: {} })
  assert.equal(auto.request.expectedPort, 8083)
  const off = build(fullConfig({ port: { mode: 'off', expected: 8083 } }), { baseEnv: {} })
  assert.equal(off.request.expectedPort, undefined)
  const none = build(fullConfig({ port: undefined }), { baseEnv: {} })
  assert.equal(none.request.expectedPort, undefined)
})

check('旧配置（java）：没有 VM/程序参数与 env 时请求里也不出现空数组', () => {
  const result = build(
    legacyConfig({
      kind: 'java-application',
      run: { via: 'java', argv: [], module: 'order-service', display: 'java -cp <x> com.shop.A' },
    }),
    { baseEnv: {} },
  )
  assert.equal(result.ok, true)
  assert.equal(result.request.jvmArgs, undefined)
  assert.equal(result.request.programArgs, undefined)
  assert.equal(result.request.env, undefined)
})

check('maven / command 分支行为不变（回归：vmArgs 走 spring-boot 专用属性、command 忽略并提示）', () => {
  const spring = build(
    legacyConfig({ programArgs: ['--x=1'], vmArgs: ['-Xmx1g'] }),
    { baseEnv: {} },
  )
  assert.deepEqual(spring.request.argv.slice(-2), [
    '-Dspring-boot.run.arguments=--x=1',
    '-Dspring-boot.run.jvmArguments=-Xmx1g',
  ])
})

// ───────── 09 返工：service 层回归（launchSave / launchRun 不再误伤 spawn 类配置） ─────────

const { RunsService } = await import('../lib/service.js')
// 票 02：launchRun / startDev 的失败要写「最近一次失败诊断」overlay；假服务也接真实类。
const { FailureDiagnosticsOverlay } = await import('../lib/diagnostics/failure-overlay.js')

/**
 * 异步断言（本文件前半是同步 check；服务层回归要 await 异步调用）。
 * @param name - 断言名。
 * @param fn - 异步断言体。
 */
async function checkAsync(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

/**
 * 造一个最小可用的 RunsService 假实例（原型方法照常调用，依赖用 fixture/stub）。
 *
 * 这是**服务层**回归：不是只测 `applyFallbackMode` 纯函数，而是真的走
 * `RunsService.prototype.launchSave / launchRun` 的归一化 + 分支。
 * @param config - `launch.find` 要返回的已存配置（launchRun 用）。
 */
function fakeService(config) {
  const calls = { started: [], plain: [], devStart: [] }
  /*
   * 票 13b：dev/plain 的编排整份在语言插件的 `DevLoop` 里。服务层回归只需要
   * 一个**记录调用的假 loop** —— 断言 launchRun 的 `mode run` 走 startPlain、
   * `mode dev` 走 start（不再有 core 的 startDevSession/launchPlainJava）。
   */
  const loop = {
    prepare: async () => ({}),
    start: async (request) => {
      calls.devStart.push({ request })
      return { ok: true }
    },
    startPlain: async (request, options) => {
      calls.plain.push({ request, options })
      return { ok: true }
    },
    reload: async () => ({ ok: true }),
    stop: async () => ({ ok: true }),
    state: () => null,
    dispose() {},
  }
  const devHost = javaHost({
    devLoop: {
      id: 'jvm',
      label: 'JVM reload',
      runTypes: ['spring-boot', 'java-application'],
      strategies: ['hotswap', 'restart'],
      create: () => loop,
    },
  })
  return {
    calls,
    // dev loop 实例缓存（RunsService 的私有字段；原型方法会读它）。
    devLoops: new Map(),
    config: {},
    /*
     * launchRun 的分派经这些**原型方法**（票 13b：startDev/startPlainJava 都是
     * private，但仍然只是一个普通方法）。假实例显式接上它们，让"mode run →
     * startPlain / mode dev → start"这条服务层分派真的被执行到，再落到假 loop。
     */
    startDev: RunsService.prototype.startDev,
    startPlainJava: RunsService.prototype.startPlainJava,
    // 票 04：launchRun 的三种分支都要把来源补到实例上（dev/plain 路径是后置补写）。
    withOrigin: RunsService.prototype.withOrigin,
    // 票 05：模式同样是后置补写（调试启动也带 dev 状态，必须显式写 mode）。
    withMode: RunsService.prototype.withMode,
    // ★ ADR-0014 / 票 01：launchRun 的 debug/dev 闸门读宿主解析的配置能力。
    configCapability: RunsService.prototype.configCapability,
    // ★ 票 13：兜底 argv 由模板声明的 fallback.via 注册提供（不是存储里的 run.via）。
    fallbackViaOf: RunsService.prototype.fallbackViaOf,
    // ★ launchSave / launchDelete 返回**视图**（归一化 + 能力），客户端直接并进列表。
    launchConfigViewOf: RunsService.prototype.launchConfigViewOf,
    normalizedLaunchConfig: RunsService.prototype.normalizedLaunchConfig,
    registry: { setMode: () => undefined },
    // 票 11：dev loop 创建前要解析构建端口；这些用例不关心构建工具 → 没有端口。
    resolveBuildPortFor: async () => undefined,
    // ★ 票 06：准备步骤的构建调用面由核心按工作区解析；这些用例不关心构建工具 → 没有端口。
    preparationBuildCallFor: async () => undefined,
    // ADR-0012 自愈：工作区里有没有已知构建文件（构建描述文件名目录由契约提供）。
    hasKnownBuildFile: RunsService.prototype.hasKnownBuildFile,
    workspaceFileExists: RunsService.prototype.workspaceFileExists,
    probeFs: RunsService.prototype.probeFs,
    devLoopFor: RunsService.prototype.devLoopFor,
    requireDevLoop: RunsService.prototype.requireDevLoop,
    devLoopKey: RunsService.prototype.devLoopKey,
    devRuntimeHost: RunsService.prototype.devRuntimeHost,
    // ★ 票 02：启动失败的归一化 / 诊断 overlay（launchRun 的每条拒绝路径都走它）。
    lastFailureDiagnostics: new FailureDiagnosticsOverlay(),
    recordFailureDiagnostics: RunsService.prototype.recordFailureDiagnostics,
    clearFailureDiagnostics: RunsService.prototype.clearFailureDiagnostics,
    refusedLaunch: RunsService.prototype.refusedLaunch,
    // ★ 票 15：spawn 类调试目标登记后订阅 run 结束（浏览器目标共用）。
    watchDebugRunStop: RunsService.prototype.watchDebugRunStop,
    // ★ ADR-0012：`via: 'source'` 这类策略的 argv 在启动时补（launchRun 调它）。
    resolveLaunchCommand: RunsService.prototype.resolveLaunchCommand,
    // ★ launch-prepare 01a：spawn 分支的启动前准备（语言插件注册，核心按 kind 取）。
    prepareLaunch: RunsService.prototype.prepareLaunch,
    workspaceDevToolchain: RunsService.prototype.workspaceDevToolchain,
    launch: {
      find: () => config,
      save: async (_root, next) => next,
    },
    // 注册表里有一个 `jvm` dev loop，且 `create` 返回假 loop（票 13b 的接线）。
    domain: devHost,
    log: { info() {}, warn() {}, debug() {} },
    ctx: prepareContextOf(devHost),
    // launchRun 的依赖：工具链解析 stub（无工具链）
    async workspaceToolchainFor() {
      // 票 01：解析只剩显式层，缺 JDK 会拒绝启动；这些用例关心的是启动分派，
      // 所以给一份"用户已经配好"的解析结果。
      return {
        project: { config: {} },
        workspace: {
          registry: {
            get: () => undefined,
            // 票 01：`launchRun` 会从登记表重新解析；没有 JDK 就按"未配置"拒绝启动。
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
    // 票 01：运行前判工具链缺口。这些用例假定"工具链齐全"（解析结果为空也不拦），
    // 缺口判定本身在 `launch-toolchain-issue.test.mjs` 覆盖。
    async javaRequirementFor() {
      return undefined
    },
    async toolchainUsableOf() {
      return () => true
    },
    // ★ 票 14：构建工具可执行文件来自注册规格；这些用例没有 Maven 规格 → 省略。
    pluginBuildToolExecutable: async () => undefined,
    // ★ ADR-0012 回归：旧配置自愈的规则与接线在 `stale-launch.test.mjs` 单独覆盖；
    //   这里的用例只关心启动分派，不修形状。
    async repairStaleLaunchConfig(_root, config) {
      return config
    },
    async start(_scope, request) {
      calls.started.push(request)
      return { ok: true }
    },
  }
}

/**
 * 一条命令类配置草稿（launchSave 可直接吃）。
 * @param over - 覆盖字段。
 */
function spawnDraft(over = {}) {
  return {
    id: '',
    name: 'spawn',
    kind: 'command',
    origin: 'dialog',
    cwd: '',
    run: { via: 'command', argv: ['node', 'x.js'], display: 'node x.js' },
    programArgs: [],
    vmArgs: [],
    env: {},
    port: { mode: 'auto' },
    maxInstances: 1,
    createdAt: '',
    updatedAt: '',
    ...over,
  }
}

await checkAsync('★ service.launchSave：npm-script 原样保留（argv/display/via 一个字节不动）', async () => {
  const fake = fakeService(undefined)
  const saved = await RunsService.prototype.launchSave.call(fake, { workspaceRoot: '/w' }, spawnDraft({
    name: 'web',
    kind: 'npm-script',
    run: { via: 'command', argv: ['pnpm', 'run', 'dev'], display: 'pnpm run dev' },
  }))
  assert.equal(saved.run.via, 'command')
  assert.deepEqual(saved.run.argv, ['pnpm', 'run', 'dev'])
  assert.equal(saved.run.display, 'pnpm run dev', 'display 不能被改成 java')
})

await checkAsync('★ service.launchSave：command / compose 原样保留', async () => {
  const fake = fakeService(undefined)
  const command = await RunsService.prototype.launchSave.call(fake, { workspaceRoot: '/w' },
    spawnDraft({ name: 'cmd', run: { via: 'command', argv: ['node', 'x.js'], display: 'node x.js' } }))
  assert.deepEqual(command.run.argv, ['node', 'x.js'])
  assert.equal(command.run.display, 'node x.js')

  const compose = await RunsService.prototype.launchSave.call(fake, { workspaceRoot: '/w' }, spawnDraft({
    name: 'infra',
    kind: 'compose',
    run: { via: 'compose', argv: ['docker', 'compose', 'up'], display: 'docker compose up' },
  }))
  assert.equal(compose.run.via, 'compose')
  assert.deepEqual(compose.run.argv, ['docker', 'compose', 'up'])
  assert.equal(compose.run.display, 'docker compose up')
})

await checkAsync('★ service.launchSave：Spring Boot 默认归一为 java（声明了 fallback 的模板才动）', async () => {
  const fake = fakeService(undefined)
  const saved = await RunsService.prototype.launchSave.call(fake, { workspaceRoot: '/w' }, spawnDraft({
    name: 'app',
    kind: 'spring-boot',
    anchor: { file: 'src/main/java/com/shop/A.java', mainClass: 'com.shop.A', line: 1 },
    run: { via: 'maven', argv: ['mvn', 'spring-boot:run'], module: 'order-service', display: 'mvn spring-boot:run' },
  }))
  assert.equal(saved.run.via, 'java')
  assert.deepEqual(saved.run.argv, [])
  assert.equal(saved.fallback, false)
  assert.match(saved.run.display, /java -cp/)
})

await checkAsync('★ service.launchSave：显式 fallback → mvn 兜底 argv（仅该类模板；draft 的 via 还是 java 时也走兜底 via）', async () => {
  const fake = fakeService(undefined)
  const saved = await RunsService.prototype.launchSave.call(fake, { workspaceRoot: '/w' }, spawnDraft({
    name: 'app',
    kind: 'spring-boot',
    fallback: true,
    anchor: { file: 'src/main/java/com/shop/A.java', mainClass: 'com.shop.A', line: 1 },
    // ★ 真实 UI 形态：客户端勾兜底时 draft 的 run.via 仍是模板默认的 java；
    //   兜底 argv 必须由**模板声明的 fallback.via**（maven）的注册提供。
    run: { via: 'java', argv: [], module: 'order-service', display: '' },
  }))
  assert.equal(saved.fallback, true)
  assert.equal(saved.run.via, 'maven')
  assert.deepEqual(saved.run.argv, [
    'mvn',
    '-pl',
    'order-service',
    'spring-boot:run',
    '-Dspring-boot.run.main-class=com.shop.A',
  ])
  assert.match(saved.run.display, /mvn/)
})

await checkAsync('★ service.launchRun：普通 Play（mode run）走 plain 启动，不调用 devStart', async () => {
  const stored = spawnDraft({
    id: 'cfg_1',
    kind: 'spring-boot',
    anchor: { file: 'src/main/java/com/shop/A.java', mainClass: 'com.shop.A', line: 1 },
    run: { via: 'java', argv: [], module: 'order-service', display: 'java -cp <x> A' },
  })
  const fake = fakeService(stored)
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_1', 'run')
  assert.equal(result.ok, true)
  assert.equal(fake.calls.plain.length, 1, 'mode run 必须走插件 loop 的 startPlain（只起进程）')
  assert.equal(fake.calls.devStart.length, 0, '普通 Play 不能挂 dev 策略（watcher/自动重载）')
})

await checkAsync('★ service.launchRun：热更新启动（mode dev）走 devStart', async () => {
  const stored = spawnDraft({
    id: 'cfg_1',
    kind: 'spring-boot',
    anchor: { file: 'src/main/java/com/shop/A.java', mainClass: 'com.shop.A', line: 1 },
    run: { via: 'java', argv: [], module: 'order-service', display: 'java -cp <x> A' },
  })
  const fake = fakeService(stored)
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_1', 'dev')
  assert.equal(result.ok, true)
  assert.equal(fake.calls.devStart.length, 1, 'mode dev 才挂 watcher/自动重载')
  assert.equal(fake.calls.plain.length, 0)
})

await checkAsync('★ 票 13：launchRunTypes 合并 Java + Maven 两份运行贡献后与改动前逐字段一致', async () => {
  const fake = fakeService(undefined)
  // 生产形态：Java 语言侧 + Maven 构建侧两份运行贡献都在（fixture 镜像生产注册）。
  fake.domain = javaHost()
  // 工具链显示名来自 ToolchainSpec.label（不是核心按 kind 写文案）。
  fake.toolchainSpec = (kind) => ({ label: kind === 'jdk' ? 'JDK' : kind === 'node' ? 'Node.js' : kind })
  const views = await RunsService.prototype.launchRunTypes.call(fake)
  // 旧字段保持原义；新增的 editor 是声明式编辑视图（单独在 editor-projection 测试里断言内容）。
  const legacy = views.map(({ editor, ...rest }) => {
    assert.equal(editor?.version, 1, `${rest.id} 必须带编辑视图`)
    return rest
  })
  // 生产注册 = core 通用模板 + Java 语言侧 + Maven 构建侧；按 id 升序（与改动前一致）。
  assert.deepEqual(legacy, [
    { id: 'command', label: 'Command', via: 'command', devCapable: false },
    { id: 'compose', label: 'Docker Compose service', via: 'compose', devCapable: false },
    { id: 'java-application', label: 'Java application', via: 'java', toolchainKind: 'jdk', devCapable: true },
    { id: 'maven-goal', label: 'Maven goal', via: 'maven', devCapable: false },
    { id: 'npm-script', label: 'npm script', via: 'command', toolchainKind: 'node', devCapable: false },
    { id: 'spring-boot', label: 'Spring Boot', via: 'java', toolchainKind: 'jdk', fallbackVia: 'maven', devCapable: true },
  ])
  const npmView = views.find((entry) => entry.id === 'npm-script').editor
  assert.equal(npmView.toolchain.label, 'Node.js', 'npm 配置的工具链显示名来自 Node.js 的 ToolchainSpec')
  assert.equal(npmView.fields.some((field) => field.id === 'vmArgs'), false, 'npm 配置没有 JVM 参数')
  const springView = views.find((entry) => entry.id === 'spring-boot').editor
  assert.equal(springView.toolchain.label, 'JDK')
  assert.equal(springView.fields.find((field) => field.id === 'toolchain').label.zh, 'JDK 运行时')
})

await checkAsync('★ 票 13：dev 启动请求带宿主解析的构建工具标识（buildTool），同一次解析不重复', async () => {
  const stored = spawnDraft({
    id: 'cfg_1',
    kind: 'spring-boot',
    anchor: { file: 'src/main/java/com/shop/A.java', mainClass: 'com.shop.A', line: 1 },
    run: { via: 'java', argv: [], module: 'order-service', display: 'java -cp <x> A' },
  })
  const fake = fakeService(stored)
  let resolveCalls = 0
  fake.resolveBuildPortFor = async () => {
    resolveCalls += 1
    return { port: { projectModel: async () => ({ units: [], warnings: [] }) }, id: 'maven' }
  }
  const devResult = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_1', 'dev')
  assert.equal(devResult.ok, true, devResult.reason)
  assert.equal(fake.calls.devStart.length, 1)
  assert.equal(fake.calls.devStart[0].request.buildTool, 'maven', 'dev 请求必须带构建工具标识')
  assert.equal(resolveCalls, 1, 'dev 启动路径只解析一次构建工具（端口 + 标识同一次解析）')

  const plainResult = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_1', 'run')
  assert.equal(plainResult.ok, true, plainResult.reason)
  assert.equal(fake.calls.plain[0].request.buildTool, 'maven', '普通 Play 的 dev 形态请求同样带标识')
})

await checkAsync('★ 票 13：没有构建工具时 dev 路径也只解析一次（不重复探测，不写空 buildTool）', async () => {
  const stored = spawnDraft({
    id: 'cfg_1',
    kind: 'spring-boot',
    anchor: { file: 'src/main/java/com/shop/A.java', mainClass: 'com.shop.A', line: 1 },
    run: { via: 'java', argv: [], module: 'order-service', display: 'java -cp <x> A' },
  })
  const fake = fakeService(stored)
  let resolveCalls = 0
  fake.resolveBuildPortFor = async () => {
    resolveCalls += 1
    return undefined
  }
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_1', 'dev')
  assert.equal(result.ok, true, result.reason)
  assert.equal(resolveCalls, 1, '没有构建工具时也只能解析一次（null 哨兵区分「没解析」与「解析后没有」）')
  assert.equal('buildTool' in fake.calls.devStart[0].request, false, '没有构建工具时不塞一个空 buildTool')
})

await checkAsync('★ 票 13：dev 请求 kind 来自 recordKind（未知标识原样透传，不写死 maven）', async () => {
  const stored = spawnDraft({
    id: 'cfg_1',
    kind: 'spring-boot',
    anchor: { file: 'src/main/java/com/shop/A.java', mainClass: 'com.shop.A', line: 1 },
    run: { via: 'java', argv: [], module: 'order-service', display: 'java -cp <x> A' },
  })
  const fake = fakeService(stored)
  const loop = {
    prepare: async () => ({}),
    start: async (request) => {
      fake.calls.devStart.push({ request })
      return { ok: true }
    },
    startPlain: async (request, options) => {
      fake.calls.plain.push({ request, options })
      return { ok: true }
    },
    reload: async () => ({ ok: true }),
    stop: async () => ({ ok: true }),
    state: () => null,
    dispose() {},
  }
  // 注册一个声明了**未知 recordKind** 的 Java 模板：分类必须原样进 dev 请求。
  fake.domain = javaHost({
    runTypes: [{ id: 'spring-boot', label: 'Spring Boot', via: 'java', recordKind: 'gradle', fallback: { via: 'maven' } }],
    devLoop: {
      id: 'jvm',
      label: 'JVM reload',
      runTypes: ['spring-boot'],
      strategies: ['hotswap', 'restart'],
      create: () => loop,
    },
  })
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_1', 'dev')
  assert.equal(result.ok, true, result.reason)
  assert.equal(fake.calls.devStart[0].request.kind, 'gradle', 'dev 请求的 kind 必须走 launchKindOf（开放标识）')
})

await checkAsync('★ ADR-0012：via source 在启动时补齐 argv（不 spawn 空命令）', async () => {
  const stored = spawnDraft({
    id: 'cfg_src',
    kind: 'java-application',
    anchor: { file: 'test/demo.java', mainClass: 'Demo2', line: 1 },
    run: { via: 'source', argv: [], display: 'java test/demo.java' },
  })
  const fake = fakeService(stored)
  const resolved = await RunsService.prototype.resolveLaunchCommand.call(fake, '/w', stored)
  assert.equal(resolved.ok, true, resolved.reason)
  assert.deepEqual(resolved.config.run.argv, ['/opt/jdk/bin/java', '/w/test/demo.java'], '可执行文件来自工具链，源文件是绝对路径')
  assert.equal(resolved.config.run.display, 'java test/demo.java', 'display 保持人能读的相对形式')
  // 走完整 launchRun：spawn 分支拿到的就是补齐后的命令。
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_src', 'run')
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(fake.calls.started[0].argv, ['/opt/jdk/bin/java', '/w/test/demo.java'])
})

await checkAsync('★ ADR-0012 回归：旧 via:java 配置在没有构建文件的工作区里自愈成单文件直跑', async () => {
  /*
   * 真机现场（b7-08）：ADR-0012 之前落盘的配置还是 `java -cp <classpath>`。
   * 这里走**真实**的自愈接线（不用 stub），钉住「launchRun 先修形状，再按单文件
   * spawn」这条端到端路径 —— 修好之后 `applyFallbackMode` 必须按**新 kind** 查找，
   * 不能拿旧模板把 via 又归一回 java。
   */
  const stored = spawnDraft({
    id: 'cfg_stale',
    kind: 'java-application',
    anchor: { file: 'test/demo.java', mainClass: 'demo', line: 1 },
    run: { via: 'java', argv: [], display: 'java -cp <classpath> demo' },
  })
  const fake = fakeService(stored)
  const healedFresh = spawnDraft({
    id: '',
    kind: 'java-application',
    anchor: { file: 'test/demo.java', mainClass: 'demo', line: 2 },
    run: { via: 'source', argv: [], display: 'java test/demo.java' },
  })
  const saved = []
  const files = new Set(['/w/test/demo.java'])
  fake.ctx = {
    fs: {
      async resolve(relative, options = {}) {
        return relative.startsWith('/') ? relative : `${options.cwd ?? '/'}/${relative}`
      },
      async stat(target) {
        return files.has(target) ? { type: 'file' } : undefined
      },
      async readText() {
        return 'public class demo { public static void main(String[] args) {} }'
      },
      async listDir() {
        return []
      },
    },
    devtoolsBuildTools: { list: () => [] },
  }
  fake.domain.anchorProviderForFile = () => ({ want: 'java', matches: () => true })
  fake.domain.materialize = async () => ({ ok: true, config: healedFresh })
  fake.probeFs = RunsService.prototype.probeFs
  fake.workspaceFileExists = RunsService.prototype.workspaceFileExists
  fake.repairStaleLaunchConfig = RunsService.prototype.repairStaleLaunchConfig
  fake.launch.save = async (_root, next) => {
    saved.push(next)
    return next
  }

  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_stale', 'run')

  assert.equal(result.ok, true, result.reason)
  assert.equal(saved.length, 1, '自愈后的配置要落盘')
  assert.equal(saved[0].run.via, 'source', '落盘的是单文件直跑')
  assert.equal(fake.calls.plain.length, 0, '修好之后不能再走 dev/plain 的 classpath 启动')
  assert.deepEqual(fake.calls.started[0].argv, ['/opt/jdk/bin/java', '/w/test/demo.java'], '实际 spawn 的是 java <源文件>')
})

await checkAsync('★ 单文件调试：mode debug 选空闲 JDWP 端口、拼进 argv、登记调试目标', async () => {
  const stored = spawnDraft({
    id: 'cfg_src_dbg',
    kind: 'java-application',
    anchor: { file: 'test/demo.java', mainClass: 'Demo2', line: 1 },
    run: { via: 'source', argv: [], display: 'java test/demo.java' },
  })
  const fake = fakeService(stored)
  fake.config = { devJdwpPort: 5005 }
  fake.debugSessions = new Map()
  fake.spawnDebugTargets = new Map()
  fake.registerSpawnDebugTarget = RunsService.prototype.registerSpawnDebugTarget
  fake.attachDebugOnSpawn = async () => undefined
  fake.registry = { get: () => undefined, setMode: () => undefined, setOrigin: () => undefined }
  fake.start = async (_scope, request) => {
    fake.calls.started.push(request)
    return { ok: true, run: { id: 'run_dbg', status: 'running' } }
  }

  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_src_dbg', 'debug')

  assert.equal(result.ok, true, result.reason)
  const argv = fake.calls.started[0].argv
  const jdwp = argv.find((part) => part.startsWith('-agentlib:jdwp='))
  assert.ok(jdwp !== undefined, '调试启动必须带 JDWP 参数')
  assert.match(jdwp, /suspend=y/u, '单文件调试要停在 main 之前等 attach')
  const file = argv.indexOf('/w/test/demo.java')
  assert.ok(argv.indexOf(jdwp) < file, 'JDWP 在源文件之前')
  assert.equal(fake.calls.started[0].mode, 'debug', '落盘记录模式是 debug')

  // 宿主把这次调试的端口 / 源码目录登记下来，`debugAttach` 才能连着
  const target = fake.spawnDebugTargets.get('/w')
  assert.ok(target !== undefined, '要登记调试目标')
  assert.equal(target.runId, 'run_dbg')
  assert.equal(
    target.endpoint.port,
    Number(/address=127\.0\.0\.1:(\d+)/u.exec(jdwp)[1]),
    '端点端口与 argv 里的一致',
  )
  assert.deepEqual(target.endpoint, {
    transport: 'tcp',
    host: '127.0.0.1',
    port: Number(/address=127\.0\.0\.1:(\d+)/u.exec(jdwp)[1]),
  })
  assert.deepEqual(target.modules, ['test'], '源码目录 = 锚点文件所在目录（栈帧能映射回源码）')
  assert.equal(target.languageId, 'java', '锚点文件扩展名推出目标语言（打开会话按它选适配器）')
})

await checkAsync('★ 单文件调试：debugTargetOf 读登记的目标；进程退出后目标作废', async () => {
  const target = {
    runId: 'run_dbg',
    endpoint: { transport: 'tcp', host: '127.0.0.1', port: 5007 },
    modules: ['test'],
    languageId: 'java',
  }
  const registration = {
    id: 'jvm',
    label: 'JVM reload',
    runTypes: ['spring-boot', 'java-application'],
    strategies: ['hotswap', 'restart'],
  }
  const fake = {
    spawnDebugTargets: new Map([['/w', target]]),
    registry: { get: (id) => (id === 'run_dbg' ? { record: { status: 'running' } } : undefined) },
    domain: {
      devLoop: (id) => (id === 'jvm' ? registration : undefined),
      languageForRunType: (runType) => (runType === 'java-application' ? 'java' : undefined),
      languageOf: () => 'java',
    },
    devLoopFor: async () => undefined,
    debugTargetOf: RunsService.prototype.debugTargetOf,
    devLanguageOf: RunsService.prototype.devLanguageOf,
  }
  assert.deepEqual(await RunsService.prototype.debugTargetOf.call(fake, '/w'), {
    endpoint: { transport: 'tcp', host: '127.0.0.1', port: 5007 },
    modules: ['test'],
    kind: 'spawn',
    languageId: 'java',
  })

  // dev 会话活着时优先 dev（同一个工作区不会有两个可 attach 的目标）。
  const withDev = {
    ...fake,
    devLoopFor: async () => ({
      state: () => ({
        phase: 'running',
        debugEndpoint: { transport: 'tcp', host: '127.0.0.1', port: 5005 },
        watchedModules: ['app'],
      }),
    }),
  }
  assert.deepEqual(await RunsService.prototype.debugTargetOf.call(withDev, '/w'), {
    endpoint: { transport: 'tcp', host: '127.0.0.1', port: 5005 },
    modules: ['app'],
    kind: 'dev',
    languageId: 'java',
    }, 'dev 目标的语言从 dev loop 的 runTypes 反查注册表')

  // 进程已经停下：端点只会在 attach 时 connection refused，返回 undefined 并清掉。
  const dead = {
    spawnDebugTargets: new Map([['/w', target]]),
    registry: { get: () => ({ record: { status: 'stopped' } }) },
    domain: { devLoop: () => undefined, languageForRunType: () => undefined },
    devLoopFor: async () => undefined,
  }
  assert.equal(await RunsService.prototype.debugTargetOf.call(dead, '/w'), undefined)
  assert.equal(dead.spawnDebugTargets.size, 0, '死目标要从表里删掉')
})

await checkAsync('★ debugToggleBreakpoint：没 attach 时只记录 path+line，不读源码算类名', async () => {
  /*
   * 票 02：断点身份中立。以前这里要先 `classNameForSource` 读工作区的 Java 源文件
   * 反推包名 —— 一个不存在的 root 就直接抛 ENOENT，"先记录、attach 后统一装"根本
   * 走不到。现在宿主只记 { path, line }，目标侧标识（JDI 类名 / DAP source reference）
   * 由调试后端在安装成功时回填 `target`。
   */
  const service = {
    debugBreakpoints: new Map(),
    debugMuted: new Map(),
    debugSessions: new Map(),
    debugAttaching: new Map(),
    breakpointsOf: RunsService.prototype.breakpointsOf,
    liveDebugSession: RunsService.prototype.liveDebugSession,
    debugStateFor: RunsService.prototype.debugStateFor,
    log: { info() {}, warn() {}, debug() {} },
  }
  const scope = { workspaceRoot: '/w-does-not-exist' }
  const state = await RunsService.prototype.debugToggleBreakpoint.call(service, scope, 'src/main/java/com/shop/A.java', 8)
  assert.deepEqual(
    state.breakpoints,
    [{ path: 'src/main/java/com/shop/A.java', line: 8 }],
    '未 attach 的断点只记录路径 + 行号',
  )
  // 再点一次 = 删掉（同样不需要源码文件）。
  const removed = await RunsService.prototype.debugToggleBreakpoint.call(service, scope, 'src/main/java/com/shop/A.java', 8)
  assert.deepEqual(removed.breakpoints, [], '第二次点击移除这条断点')
})

await checkAsync('★ 调试会话生命周期：死会话先 dispose 再删；run 落定收掉调试会话', async () => {
  // ① ensureDebugSession：map 里那条已经 exited → 必须 dispose（否则 JDI 桥成孤儿进程）
  let disposed = 0
  const dead = {
    snapshot: () => ({ phase: 'exited' }),
    dispose: () => {
      disposed += 1
    },
  }
  const service = {
    debugSessions: new Map([['/w', dead]]),
    debugAttaching: new Map(),
    log: { info() {}, warn() {}, debug() {} },
    openDebugSession: async () => {
      throw new Error('stop here')
    },
    ensureDebugSession: RunsService.prototype.ensureDebugSession,
  }
  await assert.rejects(() => RunsService.prototype.ensureDebugSession.call(service, '/w'), /stop here/u)
  assert.equal(disposed, 1, '死会话要 dispose 掉 JDI 桥')
  assert.equal(service.debugSessions.size, 0)

  // ② 进程**真的结束**（stopped/failed）→ 清目标 + dispose 会话 + 清 map
  let settle
  const live = {
    snapshot: () => ({ phase: 'paused' }),
    dispose: () => {
      disposed += 1
    },
  }
  const fake = {
    debugSessions: new Map(),
    spawnDebugTargets: new Map(),
    domain: { languageOf: () => 'java' },
    log: { info() {}, warn() {}, debug() {} },
    attachDebugOnSpawn: async () => undefined,
    registry: {
      get: () => ({
        onStopped: (listener) => {
          settle = listener
        },
      }),
    },
    registerSpawnDebugTarget: RunsService.prototype.registerSpawnDebugTarget,
    watchDebugRunStop: RunsService.prototype.watchDebugRunStop,
  }
  RunsService.prototype.registerSpawnDebugTarget.call(
    fake,
    '/w',
    { transport: 'tcp', host: '127.0.0.1', port: 5007 },
    { anchor: { file: 'java/demo.java', mainClass: 'demo' } },
    { ok: true, run: { id: 'run_dbg' } },
  )
  assert.equal(fake.spawnDebugTargets.get('/w')?.runId, 'run_dbg')
  // 自动 attach 之后宿主才会把会话放进 map；这里直接放一条模拟那个时刻。
  fake.debugSessions.set('/w', live)
  assert.equal(typeof settle, 'function', '登记目标时要订阅 run 的**结束**（onStopped）')
  /*
   * ★★ 这里必须订阅 `onStopped` 而不是 `onSettle`：`settled` 的语义是"让出启动
   *    槽位"，`running` 也算 —— 调试启动时目标正停在断点上，应用打出第一行日志
   *    就会让状态变 running，用 onSettle 会在那一瞬间把 JDI 桥收掉，JDWP 随即
   *    放跑目标 VM（真机事故：点跳过 → 应用自己跑完 → transport error 202）。
   */
  assert.equal(
    fake.registry.get('run_dbg').onSettle,
    undefined,
    'registerSpawnDebugTarget 不能再拿 onSettle 当"进程没了"用',
  )
  settle()
  assert.equal(fake.spawnDebugTargets.size, 0, '进程结束要清掉调试目标')
  assert.equal(fake.debugSessions.size, 0, '进程结束要收掉调试会话')
  assert.equal(disposed, 2, '会话要 dispose')
})

await checkAsync('★ onStopped / isSettled 分离：running 算落定但**不算**结束', async () => {
  const { isSettled, isStopped } = await import('../lib/orchestrator.js')
  assert.equal(isSettled('running'), true, 'running 让出启动槽位')
  assert.equal(isStopped('running'), false, 'running 不是"结束"（否则调试桥会被误收）')
  assert.equal(isStopped('stopped'), true)
  assert.equal(isStopped('failed'), true)
})

await checkAsync('★ debugAttach：没有可调试目标时返回状态（应用已跑完 ≠ 调试失败）', async () => {
  const empty = { phase: 'detached', breakpoints: [], frames: [], variables: [], threads: [], frameIndex: 0 }
  const fake = {
    debugTargetOf: async () => undefined,
    debugStateFor: () => empty,
    debugAttach: RunsService.prototype.debugAttach,
  }
  const state = await RunsService.prototype.debugAttach.call(fake, { workspaceRoot: '/w' })
  assert.equal(state, empty, '不抛错、原样返回当前状态')
})

await checkAsync('★ ADR-0012：没有 resolveArgv 时明确拒绝（不 spawn 空命令）', async () => {
  const stored = spawnDraft({
    id: 'cfg_src',
    kind: 'java-application',
    anchor: { file: 'test/demo.java', mainClass: 'Demo2' },
    run: { via: 'source', argv: [], display: 'java test/demo.java' },
  })
  const fake = fakeService(stored)
  // 注册一个没有 resolveArgv 的同名模板：策略声明了 argvAtLaunch，却没人给命令。
  fake.domain = javaHost({
    runTypes: [{ id: 'java-application', label: 'Java application', via: 'java', recordKind: 'maven' }],
  })
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_src', 'run')
  assert.equal(result.ok, false)
  assert.match(result.reason, /command builder/u)
})

/** 一条「启动时算 argv」的 Python 式配置（票 10：托管 debugpy → PYTHONPATH）。 */
function pythonSourceDraft(over = {}) {
  return spawnDraft({
    id: 'cfg_py',
    kind: 'python',
    anchor: { file: 'app/main.py', line: 1 },
    run: { via: 'source', argv: [], display: 'python app/main.py' },
    env: { KEEP_ME: '1' },
    ...over,
  })
}

/**
 * 只有一条自定义 `python` 模板的语言面（via 用 core 的 `source`：已声明 argvAtLaunch）。
 * @param {object} runType - 模板字段（resolveArgv 是断言目标）。
 * @returns {object} LanguageHost。
 */
function pythonHost(runType) {
  return javaHost({
    runTypes: [{ id: 'python', label: 'Python', via: 'source', recordKind: 'custom', ...runType }],
  })
}

await checkAsync('★ 票 10：resolveArgv 返回 env → 合并进本次 LaunchConfig.env（不落盘）', async () => {
  const stored = pythonSourceDraft()
  const fake = fakeService(stored)
  fake.domain = pythonHost({
    resolveArgv: async () => ({
      ok: true,
      argv: ['/usr/bin/python3', '-m', 'debugpy', '--listen', '127.0.0.1:5678', '--wait-for-client', 'app/main.py'],
      env: { PYTHONPATH: '/home/u/.dsh/dshIDE/python-debug/3.11' },
      display: 'python app/main.py',
    }),
  })
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_py', 'run')
  assert.equal(result.ok, true)
  assert.equal(fake.calls.started.length, 1)
  // 宿主最终 spawn 的那份 env 里有插件注入的键，也有配置自己的键。
  assert.equal(fake.calls.started[0].env.PYTHONPATH, '/home/u/.dsh/dshIDE/python-debug/3.11')
  assert.equal(fake.calls.started[0].env.KEEP_ME, '1')
  assert.deepEqual(stored.env, { KEEP_ME: '1' }, '注入的 env 只进本次启动，绝不写回配置')
})

await checkAsync('★ 票 10：resolveArgv 的 kind:"toolchain" → 失败归工具链阶段（toolchain-missing）', async () => {
  const stored = pythonSourceDraft()
  const fake = fakeService(stored)
  fake.domain = pythonHost({
    resolveArgv: async () => ({
      ok: false,
      kind: 'toolchain',
      reason: 'debugpy could not be installed for /usr/bin/python3',
    }),
  })
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_py', 'run')
  assert.equal(result.ok, false)
  assert.equal(result.failure.phase, 'toolchain', '缺运行时组件不是「配置无效」')
  assert.equal(result.failure.code, 'toolchain-missing')
  assert.match(result.reason, /debugpy could not be installed/u)
  assert.equal(fake.calls.started.length, 0, '失败时绝不 spawn')
})

await checkAsync('★ 票 10：resolveArgv 不返回 kind 时仍是配置阶段（旧插件行为不变）', async () => {
  const stored = pythonSourceDraft()
  const fake = fakeService(stored)
  fake.domain = pythonHost({ resolveArgv: async () => ({ ok: false, reason: 'no source file' }) })
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_py', 'run')
  assert.equal(result.ok, false)
  assert.equal(result.failure.phase, 'configuration')
  assert.equal(result.failure.code, 'configuration-invalid')
})

await checkAsync('★ 无 Java 插件：热更新入口不出现（devStatus=null）、devStart/devPlan 明确拒绝', async () => {
  const fake = fakeService(undefined)
  fake.domain = coreHost()
  fake.ctx = prepareContextOf(fake.domain)
  const status = await RunsService.prototype.devStatus.call(fake, { workspaceRoot: '/w' })
  assert.equal(status, null, '没有 dev loop 时 devStatus 必须是 null（入口隐藏）')
  const started = await RunsService.prototype.devStart.call(fake, { workspaceRoot: '/w' }, {
    label: 'A',
    kind: 'spring-boot',
    module: 'order-service',
    entryPoint: 'com.shop.A',
    cwd: 'order-service',
  })
  assert.equal(started.ok, false)
  assert.match(started.reason, /language plugin|development loop/u, 'devStart 要明确说缺语言插件')
  let planError
  try {
    await RunsService.prototype.devPlan.call(fake, { workspaceRoot: '/w' }, {
      label: 'A',
      kind: 'spring-boot',
      module: 'order-service',
      entryPoint: 'com.shop.A',
      cwd: 'order-service',
    })
  } catch (cause) {
    planError = cause
  }
  assert.ok(planError instanceof Error, 'devPlan 没有 dev loop 时要抛可读错误')
  assert.match(planError.message, /language plugin|development loop/u)
})

await checkAsync('★ service.launchRun：npm-script 普通 Play 原样 spawn（argv 不被清空）', async () => {
  const stored = spawnDraft({
    id: 'cfg_2',
    kind: 'npm-script',
    name: 'web',
    run: { via: 'command', argv: ['pnpm', 'run', 'dev'], display: 'pnpm run dev' },
  })
  const fake = fakeService(stored)
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_2', 'run')
  assert.equal(result.ok, true)
  assert.equal(fake.calls.started.length, 1)
  assert.deepEqual(fake.calls.started[0].argv, ['pnpm', 'run', 'dev'])
})

/*
 * B5 评审非阻塞项（票 20 / task-26）：`coreHost()` 之前只被用来断言"没有 Java 插件
 * 时 dev 能力缺席"，没有**显式**覆盖 core 自己的通用类型还能不能跑。补上：
 * 没有 Java 插件时 npm-script 与 command 都必须照常启动（这是"没装语言插件不影响
 * 其它体系"的正向证据，不能只靠 fallback 推断）。
 */
await checkAsync('★ 无 Java 插件（coreHost）：npm-script 普通 Play 照常 spawn', async () => {
  const stored = spawnDraft({
    id: 'cfg_core_npm',
    kind: 'npm-script',
    name: 'web',
    run: { via: 'command', argv: ['pnpm', 'run', 'dev'], display: 'pnpm run dev' },
  })
  const fake = fakeService(stored)
  fake.domain = coreHost()
  fake.ctx = prepareContextOf(fake.domain)
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_core_npm', 'run')
  assert.equal(result.ok, true)
  assert.equal(fake.calls.started.length, 1)
  assert.deepEqual(fake.calls.started[0].argv, ['pnpm', 'run', 'dev'])
})

await checkAsync('★ 无 Java 插件（coreHost）：command 普通 Play 照常 spawn', async () => {
  const stored = spawnDraft({ id: 'cfg_core_cmd', kind: 'command', run: { via: 'command', argv: ['node', 'x.js'], display: 'node x.js' } })
  const fake = fakeService(stored)
  fake.domain = coreHost()
  fake.ctx = prepareContextOf(fake.domain)
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_core_cmd', 'run')
  assert.equal(result.ok, true)
  assert.equal(fake.calls.started.length, 1)
})

// ───────── launch-prepare 01a：启动前准备（BeforeRunTask）在 launchRun 的接线 ─────────
//
// 判据（spec §验收判据 3/5）：
// - `needed=false` → **不调用** `run`（避免每次启动都编译/安装依赖）；
// - `run` 失败 → 不 spawn，用户看到的是插件给的可执行原因；
// - 成功 → `initialLog` 走票 04 的通道（`StartRunRequest.initialLog`）进实例日志开头；
// - dev 分支本轮不接（spec §兼容性），所以热更新配置不跑准备步骤。

/**
 * 往能力查找面的运行贡献登记簿里挂一步启动前准备。
 * @param host - `fake.domain`（`LanguageHost`）。
 * @param preparation - 步骤定义。
 */
function withPreparation(host, preparation) {
  host.runContributions.register({
    id: `probe-prep-${preparation.id}`,
    preparations: [preparation],
  })
}

/**
 * 一条 core 通用类型（command）的已存配置 —— 走 spawn 分支，不依赖 Java 插件。
 * @returns 运行配置。
 */
function commandConfig() {
  return spawnDraft({
    id: 'cfg_prep',
    kind: 'command',
    name: 'prep probe',
    run: { via: 'command', argv: ['node', 'x.js'], display: 'node x.js' },
  })
}

await checkAsync('★ 启动前准备：needed=false 不调用 run，照常 spawn', async () => {
  const calls = { needed: 0, run: 0 }
  const fake = fakeService(commandConfig())
  fake.domain = coreHost()
  fake.ctx = prepareContextOf(fake.domain)
  fake.domain._testLog = (_level, message) => logs.push(`runs: before-launch ${message}`)
  withPreparation(fake.domain, {
    id: 'probe-install',
    label: 'Install dependencies',
    runTypes: ['command'],
    needed: async () => {
      calls.needed += 1
      return false
    },
    run: async () => {
      calls.run += 1
      return { ok: true, initialLog: 'should-not-appear' }
    },
  })
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_prep', 'run')
  assert.equal(result.ok, true, result.reason)
  assert.equal(calls.needed, 1, '每个注册的步骤都要先问 needed')
  assert.equal(calls.run, 0, 'needed=false 时不许调用 run')
  assert.equal(fake.calls.started.length, 1, '准备步骤不需要跑时照常 spawn')
  assert.equal(fake.calls.started[0].initialLog, undefined, '没跑准备步骤就不该有初始日志块')
})

await checkAsync('★ 启动前准备：run 失败 → 不 spawn，原因原样给用户', async () => {
  const seen = []
  const reason = 'Maven is not installed — set a Maven toolchain in the project settings.'
  const fake = fakeService(commandConfig())
  fake.domain = coreHost()
  fake.ctx = prepareContextOf(fake.domain)
  withPreparation(fake.domain, {
    id: 'probe-build',
    label: 'Build',
    runTypes: ['command'],
    needed: async (input) => {
      seen.push(input)
      return true
    },
    run: async () => ({ ok: false, reason }),
  })
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_prep', 'run')
  assert.equal(result.ok, false)
  assert.equal(result.reason, reason, '失败原因必须原样交给用户（插件负责写得能执行）')
  assert.equal(fake.calls.started.length, 0, '准备失败绝不能 spawn')
  // 输入投影：工作区根 + 配置关键事实（kind/module/entryPoint/env）+ 日志通道。
  assert.equal(seen.length, 1)
  assert.equal(seen[0].root, '/w')
  assert.equal(seen[0].config.kind, 'command')
  assert.equal(seen[0].config.module, '')
  assert.equal(seen[0].config.entryPoint, undefined)
  assert.deepEqual(seen[0].config.env, {}, 'env 是宿主合好的生效环境（这个假服务没有工具链）')
  assert.equal(typeof seen[0].log, 'function', 'log 是宿主日志通道')
})

await checkAsync('★ 启动前准备：run 抛异常也变成可读失败（插件 bug 不能把端点打崩）', async () => {
  const fake = fakeService(commandConfig())
  fake.domain = coreHost()
  fake.ctx = prepareContextOf(fake.domain)
  withPreparation(fake.domain, {
    id: 'probe-boom',
    label: 'Exploding preparation',
    runTypes: ['command'],
    needed: async () => true,
    run: async () => {
      throw new Error('mvn exited with code 1')
    },
  })
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_prep', 'run')
  assert.equal(result.ok, false, 'run 抛异常不能让 launchRun 一起抛')
  assert.match(result.reason, /Exploding preparation/)
  assert.match(result.reason, /mvn exited with code 1/)
  assert.equal(fake.calls.started.length, 0)
})

await checkAsync('★ 启动前准备：成功时 initialLog 走票 04 的通道（多个步骤按注册顺序拼接）', async () => {
  const order = []
  const logs = []
  const fake = fakeService(commandConfig())
  fake.log = {
    info: (message) => logs.push(message),
    warn: (message) => logs.push(message),
    debug() {},
  }
  fake.domain = coreHost()
  fake.ctx = prepareContextOf(fake.domain)
  fake.domain._testLog = (_level, message) => logs.push(`runs: before-launch ${message}`)
  withPreparation(fake.domain, {
    id: 'probe-install',
    label: 'Install dependencies',
    runTypes: ['command'],
    needed: async () => true,
    run: async (input) => {
      order.push('install')
      input.log('info', 'installed dependencies')
      return { ok: true, initialLog: 'Before launch: npm ci\nadded 12 packages' }
    },
  })
  withPreparation(fake.domain, {
    id: 'probe-build',
    label: 'Build',
    runTypes: ['command'],
    needed: async () => true,
    run: async () => {
      order.push('build')
      return { ok: true, initialLog: 'Before launch: npm run build' }
    },
  })
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_prep', 'run')
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(order, ['install', 'build'], '多个步骤按注册顺序执行')
  assert.equal(fake.calls.started.length, 1)
  assert.equal(
    fake.calls.started[0].initialLog,
    'Before launch: npm ci\nadded 12 packages\nBefore launch: npm run build',
    '每个步骤的 initialLog 按顺序拼成一块（实例构造时种进日志开头）',
  )
  assert.ok(
    logs.some((message) => message.includes('before-launch')),
    '准备步骤的 log 通道要落到宿主日志（排查"为什么编译/为什么没编译"）',
  )
})

await checkAsync('★ 启动前准备：dev 分支本轮不接（spec §兼容性），热更新配置不跑准备步骤', async () => {
  const calls = { needed: 0, run: 0 }
  const stored = spawnDraft({
    id: 'cfg_dev',
    kind: 'spring-boot',
    anchor: { file: 'src/main/java/com/shop/A.java', mainClass: 'com.shop.A', line: 1 },
    run: { via: 'java', argv: [], module: 'order-service', display: 'java -cp <x> A' },
  })
  const fake = fakeService(stored)
  withPreparation(fake.domain, {
    id: 'probe-build',
    label: 'Build',
    runTypes: ['spring-boot'],
    needed: async () => {
      calls.needed += 1
      return true
    },
    run: async () => {
      calls.run += 1
      return { ok: true }
    },
  })
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_dev', 'run')
  assert.equal(result.ok, true, result.reason)
  assert.equal(calls.needed, 0, 'dev 分支的准备通道本轮不接：不要偷偷跑到 dev loop 之前')
  assert.equal(calls.run, 0)
  assert.equal(fake.calls.plain.length, 1, 'dev 分支照旧走插件 loop 的 startPlain')
})

// ───────────────────────── 配置级自动热更新（autoHotReload） ─────────────────────────

/** 一条带 Java 锚点的启用自动热更新配置。 */
function autoHotConfig(overrides = {}) {
  return spawnDraft({
    id: 'cfg_1',
    name: 'Auto Reload App',
    kind: 'java-application',
    anchor: { file: 'src/main/java/com/shop/A.java', mainClass: 'com.shop.A', line: 1 },
    run: { via: 'java', argv: [], module: 'order-service', display: 'java -cp <x> com.shop.A' },
    autoHotReload: true,
    ...overrides,
  })
}

/**
 * 假服务 + 可控的普通启动和自动 attach，验证 launchRun 的自动挂载接线。
 * @param stored - 传给 launch.find 的配置。
 * @param attachResult - devAttach 的返回。
 */
function autoAttachFake(stored, attachResult = { ok: true, state: { runId: 'run_auto', phase: 'starting' } }) {
  const fake = fakeService(stored)
  const attached = []
  let run = { id: 'run_auto', mode: 'run', label: 'auto', status: 'starting' }
  fake.startPlainJava = async (_root, _registration, request, configId) => {
    fake.calls.plain.push({ request, options: configId === undefined ? {} : { configId } })
    return { ok: true, run }
  }
  fake.startDev = async (request) => {
    fake.calls.devStart.push({ request })
    return { ok: true, run }
  }
  fake.registry = {
    setMode: (id, mode) => {
      run = { ...run, mode }
      return run
    },
    setOrigin: (id, origin) => {
      run = { ...run, origin }
      return run
    },
    get: (id) => (id === run.id ? { snapshot: () => run } : undefined),
  }
  fake.devAttach = async (scope, runId) => {
    attached.push({ scope, runId })
    if (attachResult.ok) run = { ...run, dev: attachResult.state }
    return attachResult
  }
  fake.autoAttachHotReload = RunsService.prototype.autoAttachHotReload
  return { fake, attached, run: () => run }
}

await checkAsync('★ launchSave：autoHotReload 随配置落盘；非热更新配置 / 兜底模式设置 true 被拒', async () => {
  const fake = fakeService(undefined)
  const saved = await RunsService.prototype.launchSave.call(fake, { workspaceRoot: '/w' }, autoHotConfig())
  assert.equal(saved.autoHotReload, true, 'host 侧 configFromDraft / launchSave 必须保留 autoHotReload')
  assert.equal(saved.capability.dev.ok, true, 'Java 配置返回能力仍标记可热更新')

  const command = spawnDraft({ name: 'build', autoHotReload: true })
  await assert.rejects(
    () => RunsService.prototype.launchSave.call(fake, { workspaceRoot: '/w' }, command),
    /autoHotReload needs a configuration with hot reload support/u,
  )
  const fallback = autoHotConfig({ kind: 'spring-boot', fallback: true })
  await assert.rejects(
    () => RunsService.prototype.launchSave.call(fake, { workspaceRoot: '/w' }, fallback),
    /autoHotReload needs a configuration with hot reload support/u,
    '兜底启动没有 dev loop，不能开启自动热更新',
  )
  const cleared = autoHotConfig({ autoHotReload: false })
  const savedOff = await RunsService.prototype.launchSave.call(fake, { workspaceRoot: '/w' }, cleared)
  assert.equal(savedOff.autoHotReload, undefined, '关闭后不留字段（缺省 = false）')
})

await checkAsync('★ launchRun：autoHotReload=true 在普通启动成功后自动 attach，结果与 run.dev 都回填', async () => {
  const { fake, attached } = autoAttachFake(autoHotConfig())
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_1', 'run')
  assert.equal(result.ok, true, result.reason)
  assert.equal(fake.calls.plain.length, 1, '仍然走普通启动（startPlain），不是 legacy dev 启动')
  assert.equal(fake.calls.devStart.length, 0)
  assert.deepEqual(attached, [{ scope: { workspaceRoot: '/w' }, runId: 'run_auto' }], '宿主自动调用 devAttach，无需用户点击')
  assert.equal(result.hotReload?.ok, true, '返回自动 attach 结果')
  assert.equal(result.run?.dev?.phase, 'starting', '返回的 run 快照同步带 dev')
  assert.equal(result.run?.origin?.source, 'run-config')
  assert.equal(result.run?.mode, 'run')
})

await checkAsync('★ launchRun：未开启 autoHotReload 时不自动 attach；debug 模式（自带 dev 会话）也不重复 attach', async () => {
  const off = autoAttachFake(autoHotConfig({ autoHotReload: false }))
  const result = await RunsService.prototype.launchRun.call(off.fake, { workspaceRoot: '/w' }, 'cfg_1', 'run')
  assert.equal(result.ok, true)
  assert.equal(off.attached.length, 0, '缺省/ false 保持普通启动')
  assert.equal(result.hotReload, undefined)

  const debug = autoAttachFake(autoHotConfig())
  const debugResult = await RunsService.prototype.launchRun.call(debug.fake, { workspaceRoot: '/w' }, 'cfg_1', 'debug')
  assert.equal(debugResult.ok, true, debugResult.reason)
  assert.equal(debug.fake.calls.devStart.length, 1, 'debug 仍走自带 dev 会话的 startDev')
  assert.equal(debug.attached.length, 0, 'debug 自带 dev 会话，不能再自动 attach')
  assert.equal(debugResult.hotReload, undefined)
})

await checkAsync('★ launchRun：自动 attach 失败时进程启动仍算成功，失败原因原样返回（不半写 dev）', async () => {
  const failed = { ok: false, code: 'missing-pid', reason: 'no pid yet' }
  const { fake, attached } = autoAttachFake(autoHotConfig(), failed)
  const result = await RunsService.prototype.launchRun.call(fake, { workspaceRoot: '/w' }, 'cfg_1', 'run')
  assert.equal(result.ok, true, '热更新失败不能把已启动的进程判成启动失败')
  assert.equal(result.reason, undefined)
  assert.equal(attached.length, 1, '失败前确实尝试了一次 attach')
  assert.deepEqual(result.hotReload, failed)
  assert.equal(result.run?.dev, undefined, '失败不能伪造 record.dev')
})

process.stdout.write(`\n${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
