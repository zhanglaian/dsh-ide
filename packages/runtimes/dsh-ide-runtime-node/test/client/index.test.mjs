/**
 * **Node 运行时客户端半**回归（0.8 / Tax-02）。
 *
 * 客户端半有两件事：往项目配置弹窗注册 `node` 分组、往运行锚点注册表注册 `.js`
 * 文件的 detector。失败方式是**静默**的（分组 / ▶ 没了），所以这里直接把「平台
 * 收到了什么」钉死：
 *
 * - 导出的 `name` = 新包名，`inject = ['remote']`；
 * - 只注册**一个**分组，内容逐字为 `{ languageId: 'node', label: 'Node.js',
 *   toolchains: ['node'], env: true, runDefaults: true }` —— `languageId: 'node'`
 *   是旧项目配置里存的键，改名后逐字不变（ADR-0024 第 10 条）；
 * - 注册发生在 `ctx.effect` 里（注销时分组 / detector 随之撤销）；
 * - 客户端 detector 给 `.js/.mjs/.cjs` 第 1 行的 `kind: 'node'` 锚点（`.ts` 归 TS 插件）；
 * - 旧包薄壳的客户端冻结副本注册的是同一份分组（见旧包 test/client）。
 *
 * 跑法：本包 `npm test`（脚本先 tsc 出 `.scratch/client/`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const client = await import('../../.scratch/client/client/index.js')

/**
 * 造一个记录客户端注册的假 ctx。
 * @returns {{ ctx: object, groups: object[], detectors: object[], effects: Function[] }} 夹具。
 */
function fakeClientContext() {
  const groups = []
  const detectors = []
  const effects = []
  const scopedOf = (names) => ({
    effect(fn) {
      const dispose = fn()
      effects.push(dispose)
      return dispose
    },
    ...(names.includes('devtoolsProjectConfigGroups')
      ? {
          devtoolsProjectConfigGroups: {
            register(group) {
              groups.push(group)
              return () => undefined
            },
          },
        }
      : {}),
    ...(names.includes('devtoolsRunAnchorDetectors')
      ? {
          devtoolsRunAnchorDetectors: {
            register(detector) {
              detectors.push(detector)
              return () => undefined
            },
          },
        }
      : {}),
  })
  const ctx = {
    inject(names, callback) {
      return Promise.resolve(callback(scopedOf(names)))
    },
  }
  return { ctx, groups, detectors, effects }
}

test('客户端半：注入 remote；注册 node 项目配置分组 + 客户端运行锚点 detector', async () => {
  assert.equal(client.name, 'dsh-ide-runtime-node')
  assert.deepEqual(client.inject, ['remote'])

  const { ctx, groups, detectors, effects } = fakeClientContext()
  await client.apply(ctx)

  assert.deepEqual(groups, [
    {
      languageId: 'node',
      label: 'Node.js',
      toolchains: ['node'],
      env: true,
      runDefaults: true,
    },
  ])
  assert.equal(groups.length, 1, '只注册一个项目配置分组')
  assert.equal(detectors.length, 1, '同时注册一个运行锚点 detector')
  assert.equal(detectors[0].id, 'node')
  assert.deepEqual(detectors[0].detect({ file: 'src/app.js', text: '' }), [
    { kind: 'node', line: 1, label: 'Run app.js', primary: true },
  ])
  assert.deepEqual(detectors[0].detect({ file: 'src/main.ts', text: '' }), [], '.ts 不归 Node 运行时')
  assert.equal(effects.length, 2, '分组与 detector 都挂在 ctx.effect 里（卸载时能撤销）')
})
