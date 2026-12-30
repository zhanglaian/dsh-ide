/**
 * 运行配置的**存储与注册表**单测。
 *
 * 覆盖的都是"静默丢数据"那一类：
 * - ★ schema 不能丢字段（照抄 `plan.test.mjs` / `runs.test.mjs` 那条 ——
 *   zod 的 object 是过滤式的，少写一个字段就是"磁盘上有、读回来没了"）
 * - ★ 迁移**幂等**（同一个工作区迁两次，配置条数不变）
 * - ★ 同锚点不重复建配置（用户点两次 gutter 只该有一个配置）
 * - 读回来时坏一条不牵连别的（`backup-and-skip` 之后还要语义校验）
 */
import assert from 'node:assert/strict'

const lib = '../lib/launch/'
const { launchConfigSchema, launchFileSchema, reviveConfig, reviveFile, LAUNCH_DOMAIN } = await import(`${lib}store.js`)
const { LaunchConfigRegistry } = await import(`${lib}registry.js`)
const { configFromDraft } = await import(`${lib}materialize.js`)
const { runSchema, reviveRecord } = await import('../lib/store.js')
const { javaHost } = await import('./fixtures/java-language.mjs')

/** 已装 Java 插件时的旧列表映射器（票 12：Java 判定由插件提供）。 */
const JAVA_MAPPINGS = javaHost().legacyPlanMappings()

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

/** 待 await 的异步断言。 */
const asyncChecks = []
/**
 * 登记一条异步断言。
 * @param name - 断言名。
 * @param fn - 断言体（可 async）。
 */
function checkAsync(name, fn) {
  asyncChecks.push({ name, fn })
}

/** 一条功能齐全的配置（每个字段都填上，才测得出"丢字段"）。 */
const FULL_CONFIG = {
  id: 'cfg_a_1',
  name: 'OrderServiceApplication',
  kind: 'spring-boot',
  origin: 'gutter',
  anchor: { file: 'order-service/src/main/java/com/shop/order/OrderServiceApplication.java', mainClass: 'com.shop.order.OrderServiceApplication', line: 7 },
  cwd: 'order-service',
  run: {
    via: 'maven',
    argv: ['./mvnw', '-pl', 'order-service', 'spring-boot:run'],
    module: 'order-service',
    goals: ['spring-boot:run'],
    display: './mvnw -pl order-service spring-boot:run',
  },
  programArgs: ['--spring.profiles.active=dev'],
  vmArgs: ['-Xmx1g'],
  env: { SPRING_PROFILES_ACTIVE: 'dev' },
  toolchain: { jdk: 'jdk_abc', maven: 'maven_def', packageManager: 'pnpm' },
  port: { mode: 'auto', expected: 8083 },
  // 票 05：服务成员（跟配置走、跨会话记住；schema 漏了就是"加了服务、重启后没了"）。
  serviceMember: true,
  maxInstances: 2,
  createdAt: '2026-11-16T00:00:00.000Z',
  updatedAt: '2026-11-16T00:00:00.000Z',
}

check('★ schema 不丢字段（逐字段对齐 LaunchConfig）', () => {
  const parsed = launchConfigSchema.parse(FULL_CONFIG)
  assert.deepEqual(parsed, FULL_CONFIG)
})

check('域名是独立的新域（不往 devtools_run_plans 里塞）', () => {
  assert.equal(LAUNCH_DOMAIN, 'devtools_launch_configs')
  assert.doesNotMatch(LAUNCH_DOMAIN, /plans/)
})

check('文档 schema 不丢字段', () => {
  const file = { workspaceRoot: '/w', configs: [FULL_CONFIG], updatedAt: 5 }
  assert.deepEqual(launchFileSchema.parse(file), file)
})

check('★ runSchema 带上 configId（漏了「运行」窗就归不了组）', () => {  const record = {
    id: 'run_1',
    label: 'A',
    kind: 'maven',
    module: '',
    argv: ['./mvnw', 'spring-boot:run'],
    cwd: '/w',
    status: 'stopped',
    ports: [],
    startedAt: 1,
    logBytes: 0,
    logLossy: false,
    configId: 'cfg_1',
  }
  assert.equal(runSchema.parse(record).configId, 'cfg_1')
  assert.equal(reviveRecord(record).configId, 'cfg_1')
})

// ───────────── 票 05：服务成员（LaunchConfig.serviceMember） ─────────────

check('★ serviceMember 进 schema / revive：true 原样读回，缺省仍是普通配置', () => {
  const { serviceMember: _drop, ...plain } = FULL_CONFIG
  assert.equal(launchConfigSchema.parse(plain).serviceMember, undefined, '旧配置没有这个字段')
  assert.equal(reviveConfig(plain).serviceMember, undefined, '缺省 = 非成员（旧配置语义不变）')
  assert.equal(reviveConfig(FULL_CONFIG).serviceMember, true, '落盘再读回不能丢')
})

check('★ 模板 options 与 devStrategy 落盘往返；核心不认识 option key 也原样保留', () => {
  const extended = {
    ...FULL_CONFIG,
    devStrategy: 'jbr',
    autoHotReload: true,
    options: { profile: 'dev', retries: 3, verbose: true, tags: ['web', 'api'] },
  }
  assert.deepEqual(launchConfigSchema.parse(extended).options, extended.options)
  assert.equal(launchConfigSchema.parse(extended).devStrategy, 'jbr')
  assert.equal(launchConfigSchema.parse(extended).autoHotReload, true)
  const revived = reviveConfig(extended)
  assert.deepEqual(revived.options, extended.options)
  assert.equal(revived.devStrategy, 'jbr')
  assert.equal(revived.autoHotReload, true)
  const rebuilt = configFromDraft(extended, 1_700_000_000_000)
  assert.deepEqual(rebuilt.options, extended.options)
  assert.equal(rebuilt.devStrategy, 'jbr')
  assert.equal(rebuilt.autoHotReload, true)
  const { autoHotReload: _dropAuto, ...withoutAuto } = extended
  assert.equal(reviveConfig(withoutAuto).autoHotReload, undefined, '缺省/旧配置不产生 autoHotReload')
  assert.equal(configFromDraft(withoutAuto, 1_700_000_000_000).autoHotReload, undefined)
  const revivedBad = reviveConfig({ ...extended, options: { ok: 'yes', bad: { nested: 1 }, mixed: ['a', 1] } })
  assert.deepEqual(revivedBad.options, { ok: 'yes' }, '非词表值丢弃，不污染公共外壳')
})

check('★ 宿主 configFromDraft 保留 serviceMember（保存一次不能掉成员身份）', () => {
  // `launchSave` 走这个函数重建配置；它漏字段 = 用户编辑一次名字就被踢出服务窗。
  assert.equal(configFromDraft(FULL_CONFIG, 1_700_000_000_000).serviceMember, true)
  const { serviceMember: _drop, ...plain } = FULL_CONFIG
  assert.equal(configFromDraft(plain, 1_700_000_000_000).serviceMember, undefined)
})

check('二次校验：空 argv 的配置照常 revive（能不能跑由启动管线按注册表判断）', () => {
  // ★ 票 12：存储层不再写死 `via === 'java'`。dev 类 via 由语言插件注册，读配置时
  //   不知道插件装没装 —— 静默丢配置比"启动时给可读原因"更糟。
  const noArgv = { ...FULL_CONFIG, run: { via: 'command', argv: [], display: '' } }
  assert.equal(reviveConfig(noArgv).id, 'cfg_a_1')
  assert.equal(reviveConfig(noArgv).run.argv.length, 0)

  const javaConfig = {
    ...FULL_CONFIG,
    kind: 'java-application',
    run: { via: 'java', argv: [], display: 'java -cp <x> Foo' },
  }
  assert.equal(reviveConfig(javaConfig).id, 'cfg_a_1')
  assert.equal(reviveConfig(javaConfig).kind, 'java-application')
})

check('二次校验：坏一条不牵连别的，好的一条留下', () => {
  const revived = reviveFile({
    workspaceRoot: '/w',
    updatedAt: 1,
    configs: [FULL_CONFIG, { id: 'broken' }, { ...FULL_CONFIG, id: 'cfg_a_2', name: 'second' }],
  })
  assert.deepEqual(
    revived.configs.map((item) => item.id),
    ['cfg_a_1', 'cfg_a_2'],
  )
})

check('二次校验：重复 id 只留最后一个（点一行不该变成改两行）', () => {
  const revived = reviveFile({
    workspaceRoot: '/w',
    updatedAt: 1,
    configs: [
      { ...FULL_CONFIG, name: 'old' },
      { ...FULL_CONFIG, name: 'new' },
    ],
  })
  assert.equal(revived.configs.length, 1)
  assert.equal(revived.configs[0].name, 'new')
})

check('二次校验：缺省字段用安全值补，不让配置整条消失', () => {
  const revived = reviveConfig({
    id: 'cfg_min',
    name: 'minimal',
    run: { via: 'command', argv: ['node', 'x.js'], display: 'node x.js' },
  })
  assert.equal(revived.cwd, '')
  assert.deepEqual(revived.env, {})
  assert.deepEqual(revived.programArgs, [])
  assert.equal(revived.maxInstances, 1)
  assert.equal(revived.kind, 'command')
  assert.equal(revived.origin, 'dialog')
})

/** 一个内存假存储。 */
function fakeStore() {
  const saved = new Map()
  return {
    saved,
    load: () => [...saved.entries()].map(([key, file]) => ({ key, file })),
    save: async (key, file) => {
      saved.set(key, file)
    },
    remove: async (key) => {
      saved.delete(key)
    },
    close: async () => {},
  }
}

checkAsync('注册表：新建时分配 id、名字去重', async () => {
  const registry = new LaunchConfigRegistry(10)
  const first = await registry.save('/w', { ...FULL_CONFIG, id: '' })
  assert.match(first.id, /^cfg_/)
  const second = await registry.save('/w', { ...FULL_CONFIG, id: '', name: 'OrderServiceApplication' })
  assert.equal(second.name, 'OrderServiceApplication (2)')
  assert.equal(registry.get('/w').configs.length, 2)
})

checkAsync('注册表：改同 id 保留 createdAt 与 origin', async () => {
  const registry = new LaunchConfigRegistry(10)
  const created = await registry.save('/w', { ...FULL_CONFIG, id: '', origin: 'gutter' })
  const edited = await registry.save(
    '/w',
    { ...created, name: 'renamed', origin: 'dialog', createdAt: '1999-01-01T00:00:00.000Z' },
    1_700_000_100_000,
  )
  assert.equal(edited.name, 'renamed')
  assert.equal(edited.createdAt, created.createdAt, 'createdAt 被编辑改掉了')
  assert.equal(edited.origin, 'gutter', 'origin 被一次编辑改掉了')
  assert.equal(registry.get('/w').configs.length, 1)
})

checkAsync('★ 同锚点不重复建（点两次 gutter 只有一个配置）', async () => {
  const registry = new LaunchConfigRegistry(10)
  /** 同一条锚点的配置（gutter 生成的等价形状；Java materialize 本身在 lang-java 里测）。 */
  const config = configFromDraft(
    {
      name: 'OrderServiceApplication',
      kind: 'command',
      origin: 'gutter',
      anchor: {
        file: 'order-service/src/main/java/com/shop/order/OrderServiceApplication.java',
        mainClass: 'com.shop.order.OrderServiceApplication',
        line: 6,
      },
      run: { via: 'command', argv: ['mvn', 'spring-boot:run'], display: 'mvn spring-boot:run' },
    },
    1_700_000_000_000,
  )
  const first = await registry.adopt('/w', config)
  const second = await registry.adopt('/w', config)
  assert.equal(second.reused, true, '第二次 adopt 应该复用同一条')
  assert.equal(first.config.id, second.config.id)
  assert.equal((await registry.get('/w')).configs.length, 1)
})

const LEGACY_PLAN = {
  workspaceRoot: '/w',
  updatedAt: 1,
  entries: [
    {
      key: 'target:a#main:A',
      targetId: 'target:a#main:A',
      label: 'A',
      kind: 'main',
      module: 'a',
      argv: ['./mvnw', '-pl', 'a', 'spring-boot:run'],
      cwd: '',
      source: 'manual',
      addedAt: 1,
    },
    {
      key: 'target:b#script:dev',
      label: 'b · dev',
      kind: 'script',
      module: 'b',
      argv: ['pnpm', 'run', 'dev'],
      cwd: 'b',
      source: 'agent',
      addedAt: 2,
    },
  ],
}

checkAsync('★ 迁移幂等：同一工作区迁两次，条数不变', async () => {
  const registry = new LaunchConfigRegistry(10)
  const first = await registry.migrateFromPlan('/w', LEGACY_PLAN, 1, JAVA_MAPPINGS)
  const second = await registry.migrateFromPlan('/w', LEGACY_PLAN, 2, JAVA_MAPPINGS)
  assert.equal(first, 2)
  assert.equal(second, 0, '第二次又迁了一遍（会凭空多出重复配置）')
  assert.equal(registry.get('/w').configs.length, 2)
})

checkAsync('★ 迁移幂等：宿主重启后（新注册表 + 已落盘）也不再迁', async () => {
  const store = fakeStore()
  const first = new LaunchConfigRegistry(10)
  first.attachStore(store)
  await first.migrateFromPlan('/w', LEGACY_PLAN, 1, JAVA_MAPPINGS)
  assert.equal(store.saved.size, 1)

  const second = new LaunchConfigRegistry(10)
  second.attachStore(store)
  const again = await second.migrateFromPlan('/w', LEGACY_PLAN, 2, JAVA_MAPPINGS)
  assert.equal(again, 0)
  assert.equal(second.get('/w').configs.length, 2)
})

checkAsync('有配置时不迁移（用户删光了才轮得到迁移）', async () => {
  const registry = new LaunchConfigRegistry(10)
  await registry.save('/w', { ...FULL_CONFIG, id: '' })
  const migrated = await registry.migrateFromPlan('/w', LEGACY_PLAN, 1, JAVA_MAPPINGS)
  assert.equal(migrated, 0)
  assert.equal(registry.get('/w').configs.length, 1)
})

checkAsync('上限：到顶了拒绝新增，但不影响改已有的', async () => {
  const registry = new LaunchConfigRegistry(1)
  const first = await registry.save('/w', { ...FULL_CONFIG, id: '' })
  await assert.rejects(() => registry.save('/w', { ...FULL_CONFIG, id: '', name: 'another' }), /limit/)
  const edited = await registry.save('/w', { ...first, name: 'ok' })
  assert.equal(edited.name, 'ok')
})

checkAsync('删除不存在的 id 是 no-op（面板手里的列表可能旧了）', async () => {
  const registry = new LaunchConfigRegistry(10)
  await registry.save('/w', { ...FULL_CONFIG, id: '' })
  const before = registry.get('/w').configs.length
  await registry.remove('/w', 'cfg_nope')
  assert.equal(registry.get('/w').configs.length, before)
})

checkAsync('落盘失败只记日志，内存里还在（存储是影子）', async () => {
  const registry = new LaunchConfigRegistry(10, {
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: () => {},
  })
  registry.attachStore({
    load: () => [],
    save: async () => {
      throw new Error('disk full')
    },
    remove: async () => {},
    close: async () => {},
  })
  const saved = await registry.save('/w', { ...FULL_CONFIG, id: '' })
  assert.equal(registry.find('/w', saved.id).id, saved.id)
})

for (const item of asyncChecks) {
  try {
    await item.fn()
    passed += 1
    process.stdout.write(`  ✓ ${item.name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${item.name}\n      ${error.message}\n`)
  }
}

process.stdout.write(`\n${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
