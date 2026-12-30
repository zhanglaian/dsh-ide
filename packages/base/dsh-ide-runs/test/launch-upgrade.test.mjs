/**
 * 同一锚点、不同模板的**原地升级**（Vue 的 `npm-script` → `vue-dev`）。
 *
 * 背景：`package.json` 的 dev 脚本以前按 npm 模板建过配置；锚点判定改成 Vue 之后
 * 复用会拿到旧配置（kind=npm-script），它永远没有「调试」。升级规则只换锚点
 * 材质化决定的字段，用户字段保留、id 不变。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { RunsService } = await import('../lib/service.js')

/** 一条最小的已保存配置。 */
function config(overrides = {}) {
  return {
    id: 'cfg_vue',
    name: '我改过的名字',
    kind: 'npm-script',
    origin: 'gutter',
    anchor: { file: 'vue/package.json', script: 'dev', line: 7 },
    cwd: 'vue',
    run: { via: 'command', argv: ['npm', 'run', 'dev'], display: 'npm run dev' },
    programArgs: ['--flag'],
    vmArgs: [],
    env: { A: '1' },
    toolchain: { node: '/opt/node' },
    port: { mode: 'auto' },
    maxInstances: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

/** 宿主这次的材质化结果（vue-dev）。 */
function fresh(overrides = {}) {
  return config({
    id: '',
    name: 'Vue dev',
    kind: 'vue-dev',
    anchor: { file: 'vue/package.json', script: 'dev', line: 7 },
    run: { via: 'command', argv: ['pnpm', 'run', 'dev'], display: 'pnpm run dev' },
    programArgs: [],
    env: {},
    port: { mode: 'auto', expected: 5174 },
    ...overrides,
  })
}

/** 只够跑 upgradeLaunchShape 的假 service。 */
function service() {
  const saved = []
  return {
    saved,
    launch: { save: async (_root, next) => void saved.push(next) },
    log: { info() {}, warn() {}, debug() {} },
  }
}

test('升级：换 kind / 命令 / 端口，保留 id、名字、用户参数、env、工具链', async () => {
  const fake = service()
  const healed = await RunsService.prototype.upgradeLaunchShape.call(
    fake,
    '/w',
    config(),
    fresh(),
  )
  assert.equal(fake.saved.length, 1, '升级要落盘')
  assert.equal(healed.id, 'cfg_vue', 'id 不变（历史记录 / 服务成员跟着走）')
  assert.equal(healed.name, '我改过的名字', '用户改过的名字保留')
  assert.equal(healed.kind, 'vue-dev')
  assert.deepEqual(healed.run.argv, ['pnpm', 'run', 'dev'])
  assert.equal(healed.port.expected, 5174)
  assert.deepEqual(healed.programArgs, ['--flag'], '用户参数保留')
  assert.deepEqual(healed.env, { A: '1' })
  assert.deepEqual(healed.toolchain, { node: '/opt/node' })
  assert.equal(healed.anchor.script, 'dev')
})

test('升级：cwd 为空时才采用新模板的 cwd', async () => {
  const fake = service()
  const healed = await RunsService.prototype.upgradeLaunchShape.call(
    fake,
    '/w',
    config({ cwd: '' }),
    fresh(),
  )
  assert.equal(healed.cwd, 'vue', '空 cwd 用新模板的项目目录')
})

test('升级：落盘失败不阻断（这一次照新形状用）', async () => {
  const fake = service()
  fake.launch.save = async () => {
    throw new Error('disk full')
  }
  const healed = await RunsService.prototype.upgradeLaunchShape.call(
    fake,
    '/w',
    config(),
    fresh(),
  )
  assert.equal(healed.kind, 'vue-dev')
})
