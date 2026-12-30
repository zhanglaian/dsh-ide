/**
 * `launch/build.ts` 的单测：**配置 → 启动请求**这一层。
 *
 * 这一层错了的后果都是"跑起来了，但跑的不是用户以为的东西"：
 * - Spring Boot 的参数必须走 `-Dspring-boot.run.*`，直接拼到命令行上是错的；
 * - `via: 'java'` 必须走 dev mode（否则 classpath 是空的，起来就 NoClassDefFound）；
 * - `cwd` 必须在跑之前就校验（配置会落盘、跨会话存在，问题在配置里）。
 */
import assert from 'node:assert/strict'

const lib = '../lib/launch/'
const { buildLaunch, launchKindOf, unsafeCwdReason, withArguments } = await import(`${lib}build.js`)
const { javaHost } = await import('./fixtures/java-language.mjs')
const { applyFallbackMode } = await import(`${lib}../launch/fallback.js`)
const { validateLaunchConfig } = await import(`${lib}../launch/validate.js`)
const { launchConfigSchema, reviveConfig } = await import(`${lib}../launch/store.js`)

/** 带 Java 插件注册的 buildLaunch（票 12：core 不再注册 java）。 */
const run = (config, options = {}) => buildLaunch(config, { baseEnv: {}, languages: javaHost(), ...options })

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param name - 断言名。
 * @param fn - 断言体。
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

/** 一条基线配置。 */
function config(overrides = {}) {
  return {
    id: 'cfg_1',
    name: 'OrderServiceApplication',
    kind: 'spring-boot',
    origin: 'gutter',
    anchor: { file: 'order-service/src/main/java/A.java', mainClass: 'com.shop.A' },
    cwd: '',
    run: {
      via: 'maven',
      argv: ['./mvnw', '-pl', 'order-service', 'spring-boot:run'],
      module: 'order-service',
      goals: ['spring-boot:run'],
      display: './mvnw -pl order-service spring-boot:run',
    },
    programArgs: [],
    vmArgs: [],
    env: {},
    port: { mode: 'auto', expected: 8083 },
    maxInstances: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

check('Spring Boot：跑的是 mvn，cwd / 模块 / 端口 / configId 都带上', () => {
  const result = run(config(), { baseEnv: {} })
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'spawn')
  assert.equal(result.request.kind, 'maven')
  assert.equal(result.request.module, 'order-service')
  assert.equal(result.request.cwd, '')
  assert.equal(result.request.expectedPort, 8083)
  assert.equal(result.request.configId, 'cfg_1')
  assert.equal(result.request.entryPoint, 'com.shop.A')
})

check('★ Spring Boot 的程序参数走 -Dspring-boot.run.arguments（不是拼到命令行）', () => {
  const result = run(
    config({ programArgs: ['--spring.profiles.active=dev', '--x=1'], vmArgs: ['-Xmx1g'] }),
    { baseEnv: {} },
  )
  assert.deepEqual(result.request.argv.slice(-2), [
    '-Dspring-boot.run.arguments=--spring.profiles.active=dev --x=1',
    '-Dspring-boot.run.jvmArguments=-Xmx1g',
  ])
})

check('command：程序参数追加到末尾，JVM 参数忽略但要**明说**', () => {
  const warnings = []
  const argv = withArguments(
    config({
      kind: 'command',
      run: { via: 'command', argv: ['node', 'server.js'], display: 'node server.js' },
      programArgs: ['--port', '3000'],
      vmArgs: ['-Xmx1g'],
    }),
    ['node', 'server.js'],
    warnings,
  )
  assert.deepEqual(argv, ['node', 'server.js', '--port', '3000'])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /JVM arguments are ignored/)
})

check('compose：种类映射成 compose，参数不硬塞', () => {
  const result = run(
    config({ kind: 'compose', run: { via: 'compose', argv: ['docker', 'compose', 'up', 'redis'], display: 'docker compose up redis' } }),
    { baseEnv: {} },
  )
  assert.equal(result.request.kind, 'compose')
  assert.deepEqual(result.request.argv, ['docker', 'compose', 'up', 'redis'])
})

check('★ via java：走 dev mode，带主类与模块', () => {
  const result = run(
    config({ kind: 'java-application', run: { via: 'java', argv: [], module: 'order-service', display: 'java -cp <x> com.shop.A' } }),
    { baseEnv: {} },
  )
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'dev')
  assert.equal(result.request.entryPoint, 'com.shop.A')
  assert.equal(result.request.module, 'order-service')
  assert.equal(result.request.kind, 'maven')
  /*
   * ★ 票 13 行为等价：dev 请求的字段与改动前逐字段一致（kind 仍是运行记录分类
   * `maven`；`buildTool` 由**服务层**解析后补，`buildLaunch` 是纯函数不填）。
   */
  assert.deepEqual(result.request, {
    label: 'OrderServiceApplication',
    kind: 'maven',
    module: 'order-service',
    entryPoint: 'com.shop.A',
    cwd: '',
    expectedPort: 8083,
  })
})

check('via java 但没有主类：拒绝（classpath 有也没用）', () => {
  const result = run(
    config({
      kind: 'java-application',
      anchor: { file: 'A.java' },
      run: { via: 'java', argv: [], display: 'java -cp <x> ?' },
    }),
    { baseEnv: {} },
  )
  assert.equal(result.ok, false)
  assert.match(result.reason, /needs a main class/)
})

check('★ env：工具链注入的与环境变量合并，配置里的赢', () => {
  const result = run(config({ env: { JAVA_HOME: '/custom/jdk', FOO: 'bar' } }), {
    baseEnv: { JAVA_HOME: '/toolchain/jdk', PATH: '/usr/bin' },
  })
  assert.equal(result.request.env.JAVA_HOME, '/custom/jdk')
  assert.equal(result.request.env.PATH, '/usr/bin')
  assert.equal(result.request.env.FOO, 'bar')
})

check('端口策略 off 时不带 expectedPort（面板不该再报"端口不一致"）', () => {
  const result = run(config({ port: { mode: 'off', expected: 8083 } }), { baseEnv: {} })
  assert.equal(result.request.expectedPort, undefined)
})

check('cwd 校验：绝对路径 / 盘符 / .. 全拒', () => {
  assert.match(unsafeCwdReason('/etc'), /absolute/)
  assert.match(unsafeCwdReason('C:/Windows'), /absolute/)
  assert.match(unsafeCwdReason('../other'), /climb out/)
  assert.equal(unsafeCwdReason('order-service'), undefined)
  assert.equal(unsafeCwdReason(''), undefined)
})

check('cwd 不安全时直接拒绝，不进 spawn', () => {
  const result = run(config({ cwd: '../escape' }), { baseEnv: {} })
  assert.equal(result.ok, false)
  assert.match(result.reason, /climb out/)
})

check('空命令：拒绝（否则 spawn 一条空壳命令，用户只看到"失败"）', () => {
  const result = run(config({ run: { via: 'command', argv: [], display: '' } }), { baseEnv: {} })
  assert.equal(result.ok, false)
  assert.match(result.reason, /empty/)
})

check('LaunchKind 映射：运行记录的图标/分类', () => {
  assert.equal(launchKindOf(config({ kind: 'spring-boot' }), javaHost()), 'maven')
  assert.equal(launchKindOf(config({ kind: 'npm-script' })), 'node')
  assert.equal(launchKindOf(config({ kind: 'compose' })), 'compose')
  assert.equal(launchKindOf(config({ kind: 'command' })), 'custom')
})

check('★ 票 13：LaunchKind 开放 —— 未知 recordKind 原样透传，未声明/空串才是 custom', () => {
  const unknown = javaHost({ runTypes: [{ id: 'probe-run', label: 'Probe', via: 'command', recordKind: 'gradle' }] })
  assert.equal(launchKindOf(config({ kind: 'probe-run' }), unknown), 'gradle', '未知标识不能被改写成 custom')
  const custom = javaHost({ runTypes: [{ id: 'probe-run', label: 'Probe', via: 'command', recordKind: 'my-build' }] })
  assert.equal(launchKindOf(config({ kind: 'probe-run' }), custom), 'my-build', '分类是开放集合')
  const undeclared = javaHost({ runTypes: [{ id: 'probe-run', label: 'Probe', via: 'command' }] })
  assert.equal(launchKindOf(config({ kind: 'probe-run' }), undeclared), 'custom', '没声明 recordKind → custom')
  const empty = javaHost({ runTypes: [{ id: 'probe-run', label: 'Probe', via: 'command', recordKind: '' }] })
  assert.equal(launchKindOf(config({ kind: 'probe-run' }), empty), 'custom', '空串 → custom（非空才透传）')
})

check('★ 票 13：dev 请求的 kind 走注册表（不再写死 maven）', () => {
  const host = javaHost({
    runTypes: [{ id: 'spring-boot', label: 'Spring Boot', via: 'java', recordKind: 'gradle', fallback: { via: 'maven' } }],
  })
  const result = run(
    config({ kind: 'spring-boot', run: { via: 'java', argv: [], display: 'java -cp <x> com.shop.A' } }),
    { languages: host },
  )
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.mode, 'dev')
  assert.equal(result.request.kind, 'gradle', 'dev 请求的分类必须来自 recordKind，不能写死 mvn/spring 的值')
})

check('不改原配置（argv 是复制出来的）', () => {
  const source = config({ programArgs: ['--x'] })
  const before = [...source.run.argv]
  run(source, { baseEnv: {} })
  assert.deepEqual(source.run.argv, before)
})

// ───────────────── 09：启动方式（默认 java / 显式 mvn 兜底） ─────────────────

/** 一条 Spring Boot 配置（旧版本：没有 fallback 字段，argv 里是 mvn）。 */
function legacySpringBoot() {
  return config({
    kind: 'spring-boot',
    anchor: { file: 'order-service/src/main/java/com/shop/A.java', mainClass: 'com.shop.A', line: 1 },
    run: { via: 'maven', argv: ['./mvnw', '-pl', 'order-service', 'spring-boot:run'], module: 'order-service', display: './mvnw -pl order-service spring-boot:run' },
  })
}

check('★ 旧配置没有 fallback 字段 → 归一成默认 java（不隐式回退 mvn）', async () => {
  const host = javaHost()
  const result = await applyFallbackMode({
    config: legacySpringBoot(),
    runType: host.runContributions.runType('spring-boot'),
    fallback: host.runTypeFallback('spring-boot'),
    via: host.via('maven'),
    root: '/w',
    platform: 'linux',
  })
  assert.equal(result.ok, true)
  assert.equal(result.config.fallback, false)
  assert.equal(result.config.run.via, 'java', '缺字段 = 默认 java（ADR-0002）')
  assert.deepEqual(result.config.run.argv, [], 'via java 的 argv 留空，classpath 启动时算')
  assert.match(result.config.run.display, /java -cp/, 'display 也要换回 java（日志能看出没走 mvn 兜底）')
})

check('★ fallback:true → mvn 兜底 argv，display 也是 mvn（日志可辨）', async () => {
  const host = javaHost()
  const result = await applyFallbackMode({
    config: { ...legacySpringBoot(), fallback: true },
    runType: host.runContributions.runType('spring-boot'),
    fallback: host.runTypeFallback('spring-boot'),
    via: host.via('maven'),
    root: '/w',
    platform: 'linux',
  })
  assert.equal(result.ok, true)
  assert.equal(result.config.fallback, true)
  assert.equal(result.config.run.via, 'maven')
  assert.deepEqual(result.config.run.argv, [
    'mvn',
    '-pl',
    'order-service',
    'spring-boot:run',
    '-Dspring-boot.run.main-class=com.shop.A',
  ])
  assert.match(result.config.run.display, /mvn -pl order-service spring-boot:run/)
  // 校验与 buildLaunch 都要能接住兜底配置
  assert.equal(validateLaunchConfig(result.config, host), undefined)
  const built = buildLaunch(result.config, { baseEnv: {}, languages: host })
  assert.equal(built.ok, true)
  assert.equal(built.mode, 'spawn')
  assert.match(built.request.argv.join(' '), /spring-boot:run/)
})

check('★ 票 13：兜底 argv 优先由 via 注册的 fallbackArguments 提供（模板只剩 fallback.via）', async () => {
  const host = javaHost()
  const spring = host.runContributions.runType('spring-boot')
  assert.deepEqual(spring.fallback, { via: 'maven' }, '模板不再自己实现兜底 argv')
  const via = host.via('maven')
  assert.equal(typeof via.fallbackArguments, 'function', 'Maven via 必须提供 fallbackArguments')
  const result = await applyFallbackMode({
    config: { ...legacySpringBoot(), fallback: true },
    runType: spring,
    fallback: spring.fallback,
    via,
    root: '/w',
    platform: 'linux',
  })
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(result.config.run.argv, [
    'mvn',
    '-pl',
    'order-service',
    'spring-boot:run',
    '-Dspring-boot.run.main-class=com.shop.A',
  ])
})

check('★ 票 09：核心解析的工具链命令交给兜底生成器（工作区工具链不再被 wrapper/PATH 盖掉）', async () => {
  let seen
  let askedVia
  const result = await applyFallbackMode({
    config: {
      id: 'cfg_gradle',
      name: 'Gradle task',
      kind: 'gradle-goal',
      fallback: true,
      run: { via: 'java', argv: [], display: '' },
    },
    runType: { id: 'gradle-goal', label: 'Gradle task', via: 'java', recordKind: 'gradle' },
    fallback: { via: 'gradle' },
    via: {
      id: 'gradle',
      label: 'Gradle',
      mode: 'spawn',
      fallbackArguments: async (input) => {
        seen = input.toolchainCommand
        return { argv: [input.toolchainCommand ?? 'gradle', ':bootRun'], display: 'gradle :bootRun', goals: ['bootRun'] }
      },
    },
    resolveToolchainCommand: async (via) => {
      askedVia = via
      return '/ws/gradlew'
    },
    root: '/w',
    platform: 'linux',
  })
  assert.equal(result.ok, true, result.reason)
  assert.equal(askedVia, 'gradle', '按兜底 via 问工作区工具链')
  assert.equal(seen, '/ws/gradlew', '解析出来的命令必须进 RunFallbackArgumentsInput.toolchainCommand')
  assert.deepEqual(result.config.run.argv, ['/ws/gradlew', ':bootRun'])
})

check('★ 票 13：模板声明兜底但 via 与模板都不给 argv → 可读错误（说清由谁提供）', async () => {
  // 没有 Maven 构建侧贡献：via 存在但没声明 fallbackArguments，模板也只有 fallback.via。
  const host = javaHost({
    withMaven: false,
    vias: [{ id: 'java', label: 'java -cp (dev mode)', mode: 'dev' }, { id: 'maven', label: 'Maven', mode: 'spawn' }],
  })
  const result = await applyFallbackMode({
    config: { ...legacySpringBoot(), fallback: true },
    runType: host.runContributions.runType('spring-boot'),
    fallback: host.runTypeFallback('spring-boot'),
    via: host.via('maven'),
    root: '/w',
    platform: 'linux',
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /spring-boot/, '错误要点出是哪个模板')
  assert.match(result.reason, /fallbackArguments/, '错误要说清该由执行策略提供')
  assert.match(result.reason, /fallback\.arguments/, '同时指出旧模板的兼容路径')
})

check('★ fallback:true 但模板不支持兜底 → 可读拒绝（不静默空 argv）', async () => {
  const host = javaHost()
  const result = await applyFallbackMode({
    config: config({ kind: 'command', fallback: true, run: { via: 'command', argv: ['echo', 'hi'], display: 'echo hi' } }),
    runType: host.runContributions.runType('command'),
    fallback: host.runTypeFallback('command'),
    via: host.via('command'),
    root: '/w',
    platform: 'linux',
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /no fallback mode/)
})

check('★ store：fallback 持久化往返；旧配置（无字段）保持 undefined', () => {
  const fallbackConfig = { ...legacySpringBoot(), fallback: true }
  const parsed = launchConfigSchema.parse(fallbackConfig)
  assert.equal(parsed.fallback, true)
  assert.equal(reviveConfig(parsed).fallback, true)

  const legacy = launchConfigSchema.parse(legacySpringBoot())
  assert.equal(legacy.fallback, undefined)
  assert.equal(reviveConfig(legacy).fallback, undefined, '旧配置不能凭空多出 fallback:false')
})

check('★ validate：fallback 配置的 via 与模板兜底 via 不一致 → 可读错误', () => {
  const host = javaHost()
  const wrong = { ...legacySpringBoot(), fallback: true, run: { via: 'java', argv: [], display: 'java -cp <x> A' } }
  const error = validateLaunchConfig(wrong, host)
  assert.notEqual(error, undefined)
  assert.match(error, /fallback mode/)
})

process.stdout.write(`\n${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
