/**
 * 插件入口**根上零 inject**（D-B4 现场事故的第二层回归）。
 *
 * 现场：起动宿主时 `dsh-ide-git` / `-runs` 的 `apply`
 * 各跑了 2~3 遍（日志同一条 `loaded(...)` 出现多次），因为 Cordis 的 fiber epoch
 * 是 `revision:uid(每个注入服务)…` —— **注入的服务换实例，整个插件就 unload+reload**，
 * 而 `typert` 在启动阶段会换几次实例。
 *
 * 危害不是多两行日志：`RunsService` 的卸载路径上有 `registry.stopAll()`
 * （`packages/base/dsh-ide-runs/src/service.ts` 的 `devtools runs: stopping every run`
 * effect），所以每重载一次就**杀掉用户正在跑的应用、丢掉热更新会话**。
 *
 * 这条测试用真 Cordis 打一次「typert 换实例」，然后断言：
 *   1. 对照组（根上 `inject: ['typert','tools']` 的插件）**必须**被重载 —— 证明
 *      这次抖动是真的、测试是能变红的；
 *   2. 入口插件**不得**被重载。
 *
 * 跑法：仓库根 `node --test test/plugin-entry-inject.test.mjs`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'

/** 让 Cordis 把微任务/epoch 变更都跑完。 */
const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 5))
}

/** 挂一个提供服务的插件（dispose 时服务随之释放）。 */
function providePlugin(name, serviceName, value) {
  return {
    name,
    apply(ctx) {
      ctx.provide(serviceName, value)
    },
  }
}

/** 入口插件（按包名 → 构建产物）。 */
const ENTRIES = [
  ['dsh-ide-runs', '../packages/base/dsh-ide-runs/lib/index.js'],
  ['dsh-ide-git', '../packages/base/dsh-ide-git/lib/index.js'],
]

for (const [label, specifier] of ENTRIES) {
  test(`${label}: typert 换实例不重启插件入口`, async () => {
    const module = await import(specifier)
    assert.equal(
      (module.inject ?? []).includes('typert'),
      false,
      '根上不得声明 typert：服务抖动会让整个插件（含 runs 的 stopAll）重载',
    )

    const ctx = new Context()
    const typertA = ctx.plugin(providePlugin('typert-a', 'typert', { version: 1 }))
    ctx.plugin(providePlugin('tools-a', 'tools', {}))
    await settle()

    // 对照组：根上声明 typert 的插件，用来证明"这次抖动真的会重载依赖方"。
    let controlApplies = 0
    ctx.plugin({
      name: 'control-root-typert',
      inject: ['typert', 'tools'],
      apply() {
        controlApplies += 1
      },
    })

    let applies = 0
    ctx.plugin({
      ...module,
      apply(scope, config) {
        applies += 1
        module.apply(scope, config)
      },
    }, { enabled: false, logLevel: 'silent' })
    await settle()

    assert.equal(controlApplies, 1, '对照组应该先挂一次')
    assert.equal(applies, 1, '入口插件应该先挂一次')

    // typert 换实例：旧 provider 释放 + 新 provider 挂载。
    await typertA.dispose()
    await settle()
    ctx.plugin(providePlugin('typert-b', 'typert', { version: 2 }))
    await settle()

    assert.ok(controlApplies >= 2, `对照组应该被重载过（实际 ${String(controlApplies)} 次）`)
    assert.equal(applies, 1, `入口插件不得因 typert 换实例而重载（实际 ${String(applies)} 次）`)

    ctx.scope?.dispose?.()
  })
}
