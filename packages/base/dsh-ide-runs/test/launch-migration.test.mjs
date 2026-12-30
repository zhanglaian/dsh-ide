/**
 * 票 01 / ADR-0014：旧运行配置的「启动方式」迁移（决策 D4）。
 *
 * 背景（真机事实）：ADR-0002 之前建的 Spring Boot 配置落盘是
 * `run.via: "maven"` 且**没有** `fallback` 字段；宿主启动时会把它归一化成
 * `via: 'java'` 真正执行（真机日志 `dev: plain java launch config=cfg_…`）。
 * 于是配置列表显示 mvn、实际跑 java —— 存储持续说谎。
 *
 * 迁移判据（票面 D4）：`kind === 'spring-boot'` 且 `run.via === 'maven'` 且
 * **没有** `fallback` 字段 ⇒ 改写成 `via: 'java'`，清掉遗留兜底 `argv` / `goals`。
 * `fallback: true`（用户真的选了兜底）与 `maven-goal` 模板不动。
 *
 * 存储版本：**不 +1**。`@deepseek-ai/dsh-storage-domain` 的域版本不一致会让
 * `open` 以 `version-mismatch` 直接失败（旧数据打不开 = 丢配置）；迁移只改**值**、
 * 不改 schema 形状，所以保持 version 1、在 load 时幂等改写并尽力回写。
 *
 * 跑法：`npx tsc -p tsconfig.json && node --test test/launch-migration.test.mjs`
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const lib = '../lib/launch/'
const { reviveConfig, reviveFile, reviveFileWithMigration, openLaunchStore, LAUNCH_DOMAIN, launchDomain } = await import(
  `${lib}store.js`
)
const { LaunchConfigRegistry } = await import(`${lib}registry.js`)

/** 一条 ADR-0002 之前落盘的 Spring Boot 配置（没有 `fallback` 字段）。 */
function legacy(over = {}) {
  return {
    id: 'cfg_legacy',
    name: 'OrderServiceApplication',
    kind: 'spring-boot',
    origin: 'gutter',
    anchor: {
      file: 'order-service/src/main/java/com/shop/order/OrderServiceApplication.java',
      mainClass: 'com.shop.order.OrderServiceApplication',
      line: 7,
    },
    cwd: 'order-service',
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
    maxInstances: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  }
}

/** 一条工作区文档（load 的输入形状）。 */
function fileWith(configs) {
  return { workspaceRoot: '/w', configs, updatedAt: 1 }
}

// ───────────────────────── ① 迁移生效 ─────────────────────────

test('★ 旧默认值迁移：spring-boot + via maven + 无 fallback → via "java"，清掉遗留兜底 argv/goals', () => {
  const revived = reviveConfig(legacy())
  assert.notEqual(revived, undefined)
  assert.equal(revived.run.via, 'java', '存储里的形状必须改成它实际执行的方式')
  assert.deepEqual(revived.run.argv, [], 'via java 的 argv 留空（classpath 启动时算）')
  assert.equal(revived.run.goals, undefined, '遗留的 mvn 目标要清掉')
  assert.equal(revived.run.module, 'order-service', '模块是定位事实，不能丢')
  assert.match(revived.run.display, /java -cp <classpath> com\.shop\.order\.OrderServiceApplication/u, '显示串跟着回到 java')
  assert.equal(revived.fallback, undefined, '不要凭空多出 fallback: false')
})

test('迁移后的 display 与启动归一化（默认 java）算出来的一致（一处实现）', async () => {
  const { applyFallbackMode } = await import(`${lib}fallback.js`)
  const { javaHost } = await import('./fixtures/java-language.mjs')
  const host = javaHost()
  const revived = reviveConfig(legacy())
  const normalized = await applyFallbackMode({
    config: { ...legacy() },
    runType: host.runContributions.runType('spring-boot'),
    fallback: host.runContributions.runType('spring-boot')?.fallback,
    via: host.via(legacy().run.via),
    root: '/w',
    platform: 'linux',
  })
  assert.equal(normalized.ok, true)
  assert.equal(revived.run.display, normalized.config.run.display, '迁移与归一化必须落成同一个形状')
})

// ───────────────────────── ② 不该动的配置 ─────────────────────────

test('迁移不动 fallback: true（用户真的选了兜底）：via/argv/goals/fallback 原样保留', () => {
  const stored = legacy({ fallback: true })
  const revived = reviveConfig(stored)
  assert.equal(revived.run.via, 'maven')
  assert.deepEqual(revived.run.argv, stored.run.argv)
  assert.deepEqual(revived.run.goals, ['spring-boot:run'])
  assert.deepEqual(revived.run.display, stored.run.display)
  assert.equal(revived.fallback, true)
})

test('迁移不动 maven-goal 模板的配置（非 Spring Boot 的 mvn 目标）', () => {
  const stored = legacy({
    id: 'cfg_goal',
    name: 'package',
    kind: 'maven-goal',
    anchor: undefined,
    run: { via: 'maven', argv: ['mvn', '-pl', 'order-service', 'package'], module: 'order-service', display: 'mvn -pl order-service package' },
  })
  const revived = reviveConfig(stored)
  assert.equal(revived.run.via, 'maven')
  assert.deepEqual(revived.run.argv, ['mvn', '-pl', 'order-service', 'package'])
  assert.equal(revived.run.display, 'mvn -pl order-service package')
})

test('迁移只认旧默认值：已有 fallback 字段的 Spring Boot java 配置原样读回', () => {
  const stored = legacy({
    run: { via: 'java', argv: [], module: 'order-service', display: 'java -cp <classpath> com.shop.A' },
    fallback: false,
  })
  const revived = reviveConfig(stored)
  assert.equal(revived.run.via, 'java')
  assert.equal(revived.fallback, undefined, 'revive 的既有语义：false 不落字段')
})

// ───────────────────────── ③ 幂等 + 坏数据 ─────────────────────────

test('★ 迁移幂等：连续两次结果相同（可重入）', () => {
  const once = reviveConfig(legacy())
  const twice = reviveConfig(JSON.parse(JSON.stringify(once)))
  assert.deepEqual(twice, once)
  // 直接对已迁移的内存对象再跑一次也必须是同一个形状。
  assert.deepEqual(reviveConfig(once), once)
})

test('坏数据不抛：缺 run / via 为空 / 不是对象 → 按存储既有语义丢弃，不炸整个文档', () => {
  assert.doesNotThrow(() => reviveConfig({ id: 'x', name: 'x' }))
  assert.equal(reviveConfig({ id: 'x', name: 'x' }), undefined)
  assert.equal(reviveConfig(legacy({ run: { via: '', argv: [], display: '' } })), undefined)
  assert.equal(reviveConfig(null), undefined)

  // 一条坏的不能牵连好的（reviveFile 的既有语义）。
  const file = reviveFile(fileWith([{ id: 'broken' }, legacy(), legacy({ id: 'cfg_ok2', name: 'ok2' })]))
  assert.deepEqual(file.configs.map((item) => item.id), ['cfg_legacy', 'cfg_ok2'])
  assert.ok(file.configs.every((item) => item.run.via === 'java'))
})

// ───────────────────────── ④ load → rewrite（落盘） ─────────────────────────

test('reviveFile 报告「这次读发生了迁移」，供 load 决定要不要回写', () => {
  const migrated = reviveFileWithMigration(fileWith([legacy()]))
  assert.equal(migrated.file.configs[0].run.via, 'java')
  assert.equal(migrated.migrated, true)

  const untouched = reviveFileWithMigration(
    fileWith([legacy({ kind: 'maven-goal', anchor: undefined, run: { via: 'maven', argv: ['mvn', 'package'], display: 'mvn package' } })]),
  )
  assert.equal(untouched.migrated, false, '不该动的配置不能触发无谓写盘')
})

/**
 * 造一个 `storageDomain` facility 的假实现（只覆盖 `openLaunchStore` 用到的面）。
 * @param {Map<string, object>} rows - 磁盘上的记录。
 * @param {{ failWrites?: boolean }} options - 写失败开关。
 * @returns 假 ctx + 观测点。
 */
function fakeStorage(rows, options = {}) {
  const writes = []
  const warns = []
  const table = {
    entries: () => rows.entries(),
    put: async (key, value) => {
      if (options.failWrites === true) throw new Error('disk full')
      writes.push([key, value])
      rows.set(key, value)
    },
    delete: async (key) => {
      rows.delete(key)
    },
  }
  const domain = { table: (name) => (name === 'configs' ? table : undefined), close: async () => {} }
  const facility = { open: async () => domain }
  const ctx = {
    get: (name) => (name === 'storageDomain' ? facility : undefined),
    logger: { warn: (message) => warns.push(String(message)) },
  }
  return { ctx, rows, writes, warns }
}

/** 等一拍，让 load 里 fire-and-forget 的迁移回写跑完。 */
async function tick() {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

test('★ load 时把迁移结果回写存储（不能只在内存里改）且幂等：第二次 load 不再写', async () => {
  const key = 'ws_test'
  const storage = fakeStorage(new Map([[key, fileWith([legacy()])]]))
  const store = await openLaunchStore(storage.ctx)
  assert.notEqual(store, undefined)

  const loaded = store.load()
  assert.equal(loaded.length, 1)
  assert.equal(loaded[0].file.configs[0].run.via, 'java', '内存里必须立刻是迁移后的形状')
  await tick()
  assert.equal(storage.writes.length, 1, '迁移要尽力落盘（否则每次启动重做、存储继续说谎）')
  assert.equal(storage.rows.get(key).configs[0].run.via, 'java')

  // 幂等：同一个 store 再 load 一次，不再产生写。
  store.load()
  await tick()
  assert.equal(storage.writes.length, 1, '已经迁移过的记录不该每次读都写一遍')
  assert.deepEqual(storage.warns, [])
})

test('★ 回写失败必须可见（warn 日志），不许静默只改内存', async () => {
  const key = 'ws_test'
  const storage = fakeStorage(new Map([[key, fileWith([legacy()])]]), { failWrites: true })
  const store = await openLaunchStore(storage.ctx)
  const loaded = store.load()
  assert.equal(loaded[0].file.configs[0].run.via, 'java', '内存里仍然可用（存储是影子）')
  await tick()
  assert.equal(storage.writes.length, 0)
  assert.equal(storage.warns.length, 1, '写失败必须留一条 warn')
  assert.match(storage.warns[0], /migrat/u)
})

test('★ 存储域版本保持 1（bump 会让旧数据 version-mismatch 打不开 = 丢配置）', () => {
  assert.equal(LAUNCH_DOMAIN, 'devtools_launch_configs')
  assert.equal(launchDomain.version, 1, '值迁移不需要也不允许升 schema 版本')
})

test('注册表 attachStore：读盘后内存里就是迁移后的配置（重启后列表不再显示 maven）', () => {
  const key = 'ws_test'
  const rows = new Map([[key, fileWith([legacy()])]])
  const registry = new LaunchConfigRegistry(10)
  // `attachStore` 拿到的文档来自 `openLaunchStore.load()`（已经过 revive + 迁移）。
  registry.attachStore({
    load: () => [...rows.entries()].map(([rowKey, value]) => ({ key: rowKey, file: reviveFileWithMigration(value).file })),
    save: async (rowKey, file) => {
      rows.set(rowKey, file)
    },
    remove: async (rowKey) => {
      rows.delete(rowKey)
    },
    close: async () => {},
  })
  const configs = registry.get('/w').configs
  assert.equal(configs.length, 1)
  assert.equal(configs[0].run.via, 'java')
})
