/**
 * 票 01 / ADR-0014：「配置能力」由宿主解析（`launch/capability.ts`）。
 *
 * 这一层是**唯一**一处判「这条运行配置能不能跑 / 调试 / 热更新」的代码；
 * 列表（`launchList`）、启动前校验（`launchRun` 的 debug/dev 闸门）、以及票 02
 * 之后的客户端四个面都读它。所以测试按**决策表**写：输入（启动归一化之后的
 * 配置 + 模板/via 注册事实）→ 输出（三项能力 + 不可用 code / reasonKey）。
 *
 * 期望值来自票面与 ADR-0014，不在断言里重算公式：
 * - 默认 Spring Boot（存储旧值 `via: "maven"`、无 `fallback`）= 宿主按 java 执行
 *   → 运行 / 调试 / 热更新都可用；
 * - 显式兜底（`fallback: true`）= mvn spawn → 能跑，不能调试、不能热更新；
 * - `via: "source"`（单文件直跑，模板 `debuggable`）= 能跑、能调试（JDWP 拼进 argv），
 *   不能热更新；
 * - `maven-goal` 模板 = 能跑，不能调试、不能热更新；
 * - 模板不可 hot（没有 dev loop）/ 模板未知 / via 未知 / 坏数据 → 不可用 + 稳定 code。
 *
 * 跑法：`npx tsc -p tsconfig.json && node --test test/launch-capability.test.mjs`
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const lib = '../lib/launch/'
const { resolveConfigCapability, capabilityOfConfig } = await import(`${lib}capability.js`)
const { applyFallbackMode } = await import(`${lib}fallback.js`)
const { javaHost, coreHost } = await import('./fixtures/java-language.mjs')

/** 三个能力的「都可用」。 */
const ALL_OK = { run: { ok: true }, debug: { ok: true }, dev: { ok: true } }

/**
 * 造一条运行配置（字段按需覆盖）。
 * @param {object} over - 覆盖字段。
 * @returns {object} 配置。
 */
function config(over = {}) {
  return {
    id: 'cfg_1',
    name: 'OrderServiceApplication',
    kind: 'spring-boot',
    origin: 'gutter',
    anchor: { file: 'order-service/src/main/java/com/shop/order/OrderServiceApplication.java', mainClass: 'com.shop.order.OrderServiceApplication', line: 7 },
    cwd: 'order-service',
    run: {
      via: 'java',
      argv: [],
      module: 'order-service',
      display: 'java -cp <classpath> com.shop.order.OrderServiceApplication',
    },
    programArgs: [],
    vmArgs: [],
    env: {},
    maxInstances: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  }
}

/**
 * 走**同一个启动归一化**（`applyFallbackMode`）再算能力。
 *
 * 能力解析的输入按 ADR-0014 必须是归一化之后的配置；测试也照真实宿主走一遍，
 * 避免"测试里的输入不是生产里的输入"。
 * @param {object} host - LanguageHost。
 * @param {object} value - 存储形状的配置。
 * @returns {Promise<object>} 归一化后的配置。
 */
async function normalized(host, value) {
  const runType = host.runContributions.runType(value.kind)
  const fallback = runType?.fallback
  const result = await applyFallbackMode({
    config: value,
    runType,
    fallback,
    // ★ 票 13：兜底 argv 由**模板声明的 fallback.via** 注册（构建工具适配器）提供。
    via: fallback === undefined ? host.via(value.run.via) : host.via(fallback.via),
    root: '/w',
    platform: 'linux',
  })
  assert.equal(result.ok, true, result.reason)
  return result.config
}

// ───────────────────── ① 四种执行形态（归一化之后） ─────────────────────

test('★ 默认 Spring Boot：落盘 via "maven" 无 fallback → 归一到 java → 运行/调试/热更新都可用', async () => {
  const host = javaHost()
  const stored = config({
    run: {
      via: 'maven',
      argv: ['./mvnw', '-pl', 'order-service', 'spring-boot:run'],
      module: 'order-service',
      goals: ['spring-boot:run'],
      display: './mvnw -pl order-service spring-boot:run',
    },
  })
  const view = await normalized(host, stored)
  assert.equal(view.run.via, 'java', '旧默认值必须按 ADR-0002 归一成 java')
  assert.deepEqual(capabilityOfConfig(view, host), ALL_OK)
})

test('显式兜底 fallback: true（mvn spawn）→ 能跑，不能调试、不能热更新（code: fallback-mode）', async () => {
  const host = javaHost()
  const view = await normalized(host, config({
    fallback: true,
    run: { via: 'maven', argv: [], module: 'order-service', display: '' },
  }))
  assert.equal(view.run.via, 'maven')
  assert.deepEqual(capabilityOfConfig(view, host), {
    run: { ok: true },
    debug: { ok: false, code: 'fallback-mode', reasonKey: 'rc.debugFallbackUnsupported' },
    dev: { ok: false, code: 'fallback-mode', reasonKey: 'rc.devFallbackUnsupported' },
  })
})

test('via "source"（单文件直跑）→ 能跑、能调试（模板 debuggable），不能热更新', async () => {
  const host = javaHost()
  const source = config({
    kind: 'java-application',
    run: { via: 'source', argv: [], display: 'java src/A.java' },
  })
  const view = await normalized(host, source)
  assert.deepEqual(capabilityOfConfig(view, host), {
    run: { ok: true },
    debug: { ok: true },
    dev: { ok: false, code: 'non-dev-strategy', reasonKey: 'rc.devUnsupported' },
  })
})

test('spawn 策略 + 模板没声明 debuggable → 调试仍不可用（code: non-dev-strategy）', async () => {
  const host = javaHost({
    // 镜像一个不支持调试的模板：source 能跑，但没人负责把 JDWP 拼进去。
    runTypes: [{ id: 'java-application', label: 'Java application', via: 'java', recordKind: 'maven', resolveArgv: async () => ({ ok: true, argv: ['java', 'A.java'], display: 'java A.java' }) }],
  })
  const view = await normalized(host, config({
    kind: 'java-application',
    run: { via: 'source', argv: [], display: 'java src/A.java' },
  }))
  assert.deepEqual(capabilityOfConfig(view, host), {
    run: { ok: true },
    debug: { ok: false, code: 'non-dev-strategy', reasonKey: 'rc.debugUnsupported' },
    dev: { ok: false, code: 'non-dev-strategy', reasonKey: 'rc.devUnsupported' },
  })
})

test('固定命令的 spawn 策略（无 argvAtLaunch）→ 即使模板 debuggable 也不能调试', async () => {
  const host = javaHost()
  const view = await normalized(host, config({
    kind: 'java-application',
    run: { via: 'command', argv: ['java', 'A'], display: 'java A' },
  }))
  assert.deepEqual(capabilityOfConfig(view, host).debug, {
    ok: false,
    code: 'non-dev-strategy',
    reasonKey: 'rc.debugUnsupported',
  })
})

test('maven-goal 模板（mvn spawn）→ 能跑，不能调试、不能热更新（模板不可 hot）', async () => {
  const host = javaHost()
  const view = await normalized(host, config({
    kind: 'maven-goal',
    anchor: undefined,
    run: { via: 'maven', argv: ['mvn', 'package'], display: 'mvn package' },
  }))
  assert.deepEqual(capabilityOfConfig(view, host), {
    run: { ok: true },
    debug: { ok: false, code: 'non-dev-strategy', reasonKey: 'rc.debugUnsupported' },
    dev: { ok: false, code: 'non-dev-strategy', reasonKey: 'rc.devUnsupported' },
  })
})

// ───────────────────── ② 注册表事实缺失（模板 / via / dev loop） ─────────────────────

test('没有 dev loop 的语言插件：能跑，不能调试、不能热更新（code: no-dev-loop）', async () => {
  const host = javaHost({ devLoop: undefined })
  const view = await normalized(host, config({
    kind: 'java-application',
    run: { via: 'java', argv: [], module: 'order-service', display: 'java -cp <classpath> com.shop.A' },
  }))
  assert.deepEqual(capabilityOfConfig(view, host), {
    run: { ok: true },
    debug: { ok: false, code: 'no-dev-loop', reasonKey: 'rc.debugNoDevLoop' },
    dev: { ok: false, code: 'no-dev-loop', reasonKey: 'rc.devNoDevLoop' },
  })
})

test('模板没装（未知 kind）：三项都不可用 + code: unknown-run-type（不抛）', () => {
  // 没装 Java 插件的工作区里读到了 spring-boot 配置：不能猜，只能说"没有这个模板"。
  const capability = capabilityOfConfig(config({ kind: 'spring-boot' }), coreHost())
  const expected = { ok: false, code: 'unknown-run-type', reasonKey: 'rc.capabilityUnknownRunType' }
  assert.deepEqual(capability, { run: expected, debug: expected, dev: expected })
})

test('via 没注册（未知策略）：三项都不可用 + code: unknown-via（不抛）', () => {
  const host = javaHost()
  const capability = capabilityOfConfig(config({ run: { via: 'gradle', argv: ['gradle', 'bootRun'], display: 'gradle bootRun' } }), host)
  const expected = { ok: false, code: 'unknown-via', reasonKey: 'rc.capabilityUnknownVia' }
  assert.deepEqual(capability, { run: expected, debug: expected, dev: expected })
})

test('fallback: true 但模板没有兜底能力 → 不能跑（code: fallback-unsupported），不是静默空命令', () => {
  const host = javaHost()
  // maven-goal 模板的注册里没有 fallback；这种配置可能是旧客户端 / 手改写进去的。
  const capability = capabilityOfConfig(config({
    kind: 'maven-goal',
    fallback: true,
    anchor: undefined,
    run: { via: 'maven', argv: ['mvn', 'package'], display: 'mvn package' },
  }), host)
  const expected = { ok: false, code: 'fallback-unsupported', reasonKey: 'rc.capabilityFallbackUnsupported' }
  assert.deepEqual(capability, { run: expected, debug: expected, dev: expected })
})

// ───────────────────── ③ 坏数据（缺字段的旧客户端组合） ─────────────────────

test('坏数据：缺 run / via 为空 → 三项不可用 + code: invalid-config，不抛异常', () => {
  const host = javaHost()
  const expected = { ok: false, code: 'invalid-config', reasonKey: 'rc.capabilityInvalidConfig' }
  for (const broken of [{ run: undefined }, { run: { via: '', argv: [], display: '' } }, { run: null }]) {
    const capability = capabilityOfConfig(config({ ...broken }), host)
    assert.deepEqual(capability, { run: expected, debug: expected, dev: expected })
  }
})

test('坏数据：dev via 但锚点没有主类 → 不能跑（code: missing-main-class），三项同一原因', () => {
  const host = javaHost()
  const capability = capabilityOfConfig(config({ anchor: undefined }), host)
  const expected = { ok: false, code: 'missing-main-class', reasonKey: 'rc.capabilityMissingMainClass' }
  assert.deepEqual(capability, { run: expected, debug: expected, dev: expected })
})

// ───────────────────── ④ 接缝：纯函数输入 + 归一化幂等 ─────────────────────

test('纯函数接缝：直接给归一化之后的配置 + 模板/via/dev loop 事实', () => {
  const host = javaHost()
  const value = config()
  const capability = resolveConfigCapability({
    config: value,
    runType: host.runContributions.runType('spring-boot'),
    via: host.runContributions.via('java'),
    devLoop: true,
  })
  assert.deepEqual(capability, ALL_OK)
})

test('★ 启动归一化幂等：对归一化结果再归一化，一个字节都不变', async () => {
  const host = javaHost()
  const stored = config({
    run: { via: 'maven', argv: ['./mvnw', '-pl', 'order-service', 'spring-boot:run'], module: 'order-service', display: './mvnw -pl order-service spring-boot:run' },
  })
  const once = await normalized(host, stored)
  const twice = await normalized(host, once)
  assert.deepEqual(twice, once)
  // fallback 形态同样幂等（argv 由模板重新生成，结果相同）。
  const fallbackOnce = await normalized(host, config({ fallback: true, run: { via: 'maven', argv: [], module: 'order-service', display: '' } }))
  assert.deepEqual(await normalized(host, fallbackOnce), fallbackOnce)
})

// ───────────────────── ⑤ 接缝：launchList 的形状与能力 ─────────────────────

const { RunsService } = await import('../lib/service.js')
const { FailureDiagnosticsOverlay } = await import('../lib/diagnostics/failure-overlay.js')

test('★ launchList：每条配置都带 capability，且返回的是启动归一化之后的形状', async () => {
  const legacyMaven = config({
    id: 'cfg_legacy',
    run: { via: 'maven', argv: ['./mvnw', '-pl', 'order-service', 'spring-boot:run'], module: 'order-service', goals: ['spring-boot:run'], display: './mvnw -pl order-service spring-boot:run' },
  })
  const fallback = config({ id: 'cfg_fallback', fallback: true, run: { via: 'maven', argv: [], module: 'order-service', display: '' } })
  const goal = config({
    id: 'cfg_goal',
    kind: 'maven-goal',
    anchor: undefined,
    run: { via: 'maven', argv: ['mvn', 'package'], display: 'mvn package' },
  })
  // 列表端点只依赖 launch 注册表 + languages + log（不碰工具链/进程）；
  // 原型上的私有方法照 run-config.test.mjs 的先例显式接上。
  const fake = {
    legacyPlans: undefined,
    launch: { get: () => ({ workspaceRoot: '/w', configs: [legacyMaven, fallback, goal], updatedAt: 1 }) },
    domain: javaHost(),
    log: { info() {}, warn() {}, debug() {} },
    launchConfigViewOf: RunsService.prototype.launchConfigViewOf,
    normalizedLaunchConfig: RunsService.prototype.normalizedLaunchConfig,
    configCapability: RunsService.prototype.configCapability,
    fallbackViaOf: RunsService.prototype.fallbackViaOf,
  }
  const file = await RunsService.prototype.launchList.call(fake, { workspaceRoot: '/w' })
  assert.equal(file.configs.length, 3)
  for (const item of file.configs) assert.ok(item.capability !== undefined, `${item.id} 缺 capability`)

  const [legacyView, fallbackView, goalView] = file.configs
  // 旧配置在列表里显示的就是它实际执行的方式（ADR-0014 的用户可见结果）。
  assert.equal(legacyView.run.via, 'java')
  assert.match(legacyView.run.display, /java -cp/)
  assert.deepEqual(legacyView.capability, ALL_OK)
  assert.equal(fallbackView.run.via, 'maven')
  assert.match(fallbackView.run.argv.join(' '), /spring-boot:run/, '兜底 argv 由同一份归一化重新生成')
  assert.deepEqual(fallbackView.capability.debug, { ok: false, code: 'fallback-mode', reasonKey: 'rc.debugFallbackUnsupported' })
  assert.equal(goalView.run.via, 'maven')
  assert.deepEqual(goalView.capability.run, { ok: true })
  assert.equal(goalView.capability.dev.ok, false)
})

test('★★ launchDelete：删完之后的文档仍带 capability（删一条不能把别条的能力抹掉）', async () => {
  const keep = config({ id: 'cfg_keep' })
  // 客户端把删之后的文档**直接套进本地列表、不重拉**（launch-store 的 applyFile），
  // 所以这里必须是视图：少一份 capability，界面就会把剩下的配置全判成
  // 「运行组件需要升级」。
  const fake = {
    launch: { remove: () => ({ workspaceRoot: '/w', configs: [keep], updatedAt: 1 }) },
    domain: javaHost(),
    log: { info() {}, warn() {}, debug() {} },
    launchConfigViewOf: RunsService.prototype.launchConfigViewOf,
    normalizedLaunchConfig: RunsService.prototype.normalizedLaunchConfig,
    configCapability: RunsService.prototype.configCapability,
    fallbackViaOf: RunsService.prototype.fallbackViaOf,
  }
  const file = await RunsService.prototype.launchDelete.call(fake, { workspaceRoot: '/w' }, 'cfg_gone')
  assert.equal(file.configs.length, 1)
  assert.ok(file.configs[0].capability !== undefined, '删完之后剩下的配置必须还带能力')
  assert.deepEqual(file.configs[0].capability, ALL_OK)
})

test('宿主启动前校验：debug/dev 闸门读同一份能力（不再自己判 via）', async () => {
  const host = javaHost()
  const storageOf = (value) => ({
    find: () => value,
  })
  const serviceFor = (value) => ({
    launch: storageOf(value),
    domain: host,
    log: { info() {}, warn() {}, debug() {} },
    configCapability: RunsService.prototype.configCapability,
    fallbackViaOf: RunsService.prototype.fallbackViaOf,
    // 票 02：能力拒绝也要带结构化 failure（假服务显式接上真实类）。
    lastFailureDiagnostics: new FailureDiagnosticsOverlay(),
    recordFailureDiagnostics: RunsService.prototype.recordFailureDiagnostics,
    clearFailureDiagnostics: RunsService.prototype.clearFailureDiagnostics,
    refusedLaunch: RunsService.prototype.refusedLaunch,
    // 旧配置自愈的规则在 `stale-launch.test.mjs` 覆盖；这里只验能力闸门。
    async repairStaleLaunchConfig(_root, config) {
      return config
    },
  })


  // maven-goal（spawn 策略）：debug 被能力拒绝，原因说的是执行策略。
  const goal = config({ id: 'cfg_goal', kind: 'maven-goal', anchor: undefined, run: { via: 'maven', argv: ['mvn', 'package'], display: 'mvn package' } })
  const debugRefused = await RunsService.prototype.launchRun.call(serviceFor(goal), { workspaceRoot: '/w' }, 'cfg_goal', 'debug')
  assert.equal(debugRefused.ok, false)
  assert.match(debugRefused.reason, /only wired for direct-java/u)

  // 同一配置请求 legacy 热更新启动（mode dev）：读的是 dev 能力，原因换主语。
  const devRefused = await RunsService.prototype.launchRun.call(serviceFor(goal), { workspaceRoot: '/w' }, 'cfg_goal', 'dev')
  assert.equal(devRefused.ok, false)
  assert.match(devRefused.reason, /Hot reload/u)

  // 兜底模式：能力说 fallback-mode，拒绝原因必须点出兜底（而不是笼统的"不支持"）。
  const fallback = config({ id: 'cfg_fb', fallback: true, run: { via: 'maven', argv: [], module: 'order-service', display: '' } })
  const fallbackRefused = await RunsService.prototype.launchRun.call(serviceFor(fallback), { workspaceRoot: '/w' }, 'cfg_fb', 'debug')
  assert.equal(fallbackRefused.ok, false)
  assert.match(fallbackRefused.reason, /fallback/u)
})

