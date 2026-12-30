/**
 * 「热更新能力」的客户端映射（纯函数，无 DOM；票 02 / ADR-0014）。
 *
 * 判据**不在客户端**：宿主在启动归一化之后解析好 `config.capability.dev`，
 * 客户端只读它、把 `reasonKey` 翻成一句话（见 `capability-view.ts`）。
 *
 * 这里钉三件事：
 * 1. `capability.dev.ok` → `supported: true`；
 * 2. 不可用项 → `supported: false` + 可读原因（不是原始 key）；
 * 3. 契约缺 `capability` 字段（升级中的旧运行组件）→ 显示「不可用 + 升级」，
 *    绝不回退到用 `run.via` / `fallback` 推导（那个判据已随 ADR-0014 删除）。
 *
 * 跑法：`npm test`（脚本先把 client 编译到 `.scratch/client/`）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const capability = await import('../../.scratch/client/client/dev-capability.js')

/**
 * 造一条只带能力字段的最小配置。
 * @param devItem - `capability.dev`；`undefined` = 整个字段缺失。
 * @returns 配置。
 */
function configWith(devItem) {
  const config = {
    id: 'cfg_1',
    name: 'demo',
    kind: 'spring-boot',
    origin: 'gutter',
    cwd: '',
    // ★ 存储里的 via 故意写成旧默认值：能力映射不许看它。
    run: { via: 'maven', argv: ['mvn'], display: 'mvn spring-boot:run' },
    programArgs: [],
    vmArgs: [],
    env: {},
    maxInstances: 1,
    createdAt: '',
    updatedAt: '',
  }
  if (devItem === undefined) return config
  return { ...config, capability: { run: { ok: true }, debug: { ok: true }, dev: devItem } }
}

test('★ capability.dev.ok → 可热更新（不管存储里的 run.via 是什么）', () => {
  assert.deepEqual(capability.devCapabilityOf(configWith({ ok: true })), { supported: true })
})

test('★★ 不可用能力 → supported:false + 渲染好的原因（不是原始 reasonKey）', () => {
  const support = capability.devCapabilityOf(
    configWith({ ok: false, code: 'fallback-mode', reasonKey: 'rc.devFallbackUnsupported' }),
  )
  assert.equal(support.supported, false)
  assert.match(support.reason, /兜底/u)
  assert.notEqual(support.reason, 'rc.devFallbackUnsupported')
})

test('★ 每个 dev 不可用 code 的 reasonKey 都能渲染（缺 key 会露出原始 key）', () => {
  const reasonKeys = [
    'rc.capabilityInvalidConfig',
    'rc.capabilityUnknownRunType',
    'rc.capabilityUnknownVia',
    'rc.capabilityFallbackUnsupported',
    'rc.capabilityFallbackMismatch',
    'rc.capabilityEmptyCommand',
    'rc.capabilityMissingMainClass',
    'rc.devFallbackUnsupported',
    'rc.devUnsupported',
    'rc.devNoDevLoop',
  ]
  for (const reasonKey of reasonKeys) {
    const support = capability.devCapabilityOf(
      configWith({ ok: false, code: 'non-dev-strategy', reasonKey }),
    )
    assert.equal(support.supported, false)
    assert.ok(typeof support.reason === 'string' && support.reason.length > 0)
    assert.notEqual(support.reason, reasonKey, `${reasonKey}: 字典缺 key`)
  }
})

test('★★ 旧宿主没有 capability 字段 → 不可用 + 运行组件需要升级（不回退推导）', () => {
  const support = capability.devCapabilityOf(configWith(undefined))
  assert.equal(support.supported, false)
  assert.match(support.reason, /升级/u)
})

test('★ 客户端不再用 run.via / fallback / 模板 devCapable 推热更新能力（源码守卫）', () => {
  /* 注释里讲反例是允许的：先剥注释再查代码。 */
  const source = readFileSync(new URL('../../src/client/dev-capability.ts', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
  // 只读 capability 的薄映射：没有 via / fallback / runTypes 这些推导输入。
  assert.doesNotMatch(source, /\.run\.via/u)
  assert.doesNotMatch(source, /\bdevCapable\b/u)
  assert.doesNotMatch(source, /\bfallback\b/u)
  assert.match(source, /config\.capability\?\.dev/u)
})
