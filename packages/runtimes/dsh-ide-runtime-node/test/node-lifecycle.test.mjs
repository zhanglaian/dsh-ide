// 票 12 的卸载回归（W7 v2-only 更新）：apply 注册锚点 + 运行领域；dispose 后全部撤销。
//
// ★ 0.8 Tax-02：包名从 `dsh-devtools-lang-node` 改为 `dsh-ide-runtime-node`；
//   注册面/注销行为保持。v1 注册面（语言 / 运行贡献 / 工具链）已删除，运行锚点
//   在 `devtoolsRunAnchors`，runTypes/vias 在 `devtoolsRunDomain`。
import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../lib/index.js'
import { RunAnchorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'

test('Node 运行时插件：apply 注册运行锚点 + 运行领域，dispose 后全部撤销', () => {
  const runAnchors = new RunAnchorRegistry()
  const domains = []
  const disposers = []
  const ctx = {
    devtoolsRunAnchors: runAnchors,
    devtoolsRunDomain: {
      register(contribution) {
        domains.push(contribution)
        return () => {
          const index = domains.indexOf(contribution)
          if (index !== -1) domains.splice(index, 1)
        }
      },
    },
    effect(fn) {
      const dispose = fn()
      disposers.push(dispose)
      return dispose
    },
    get(name) {
      if (name === 'fs') return { resolve: async (p) => p, stat: async () => undefined, readText: async () => '', listDir: async () => [] }
      return undefined
    },
  }
  apply(ctx)
  // 运行锚点在独立注册面：want=node + `.js/.mjs/.cjs` 匹配（与 0.6 一致）。
  const anchor = runAnchors.anchorFor('src/index.js', 'node')
  assert.notEqual(anchor, undefined, '运行锚点 provider 必须仍在')
  assert.equal(anchor.id, 'node')
  assert.equal(runAnchors.anchorFor('src/index.ts', 'node'), undefined, '.ts/`.jsx` 不归本包')
  // 运行领域：node 模板 + via（旧运行配置继续有效；票 13 加 debuggable）。
  assert.equal(domains.length, 1)
  const domain = domains[0]
  assert.equal(domain.id, 'lang-node')
  assert.equal(domain.runTypes.length, 1)
  assert.equal(domain.runTypes[0].id, 'node')
  assert.equal(domain.runTypes[0].toolchainKind, 'node')
  assert.equal(domain.runTypes[0].debuggable, true)
  assert.deepEqual(domain.vias.map((via) => via.id), ['node'])
  assert.equal(domain.devLoops, undefined)
  for (const dispose of disposers) dispose?.()
  assert.equal(runAnchors.anchorFor('src/index.js', 'node'), undefined, 'dispose 后锚点 provider 撤销')
  assert.equal(runAnchors.isEmpty(), true)
  assert.equal(domains.length, 0)
})
