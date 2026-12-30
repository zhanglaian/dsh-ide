// W7 的可卸载性回归：apply 只注册运行锚点 + 运行领域 + 可选 v2 平台 provider；
// dispose 后逐面撤销。这验证「插件禁用/卸载 = 入口消失」的**宿主注册层**，不是 GUI。
//
// v1 的 devtoolsLanguages / devtoolsRunContributions / devtoolsToolchains 已删除：
// 测试的假 ctx 不提供这些服务（若 apply 仍访问它们会直接抛错），只提供 runs 的
// 运行锚点 / 运行领域与 v2 语言平台。
import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../lib/index.js'
import { RunAnchorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'
import { LanguagePlatform } from '../../../base/dsh-ide-languages/lib/host/kernel.js'

/** 内存里的运行领域注册面（runs 的 `RunDomainRegistry` 最小替身）。 */
function fakeRunDomain() {
  const registrations = new Map()
  return {
    registrations,
    register(contribution) {
      registrations.set(contribution.id, contribution)
      return () => {
        if (registrations.get(contribution.id) === contribution) registrations.delete(contribution.id)
      }
    },
  }
}

test('Python 插件：apply 注册运行锚点 + 运行领域 + v2 providers，dispose 后全部撤销', () => {
  const runAnchors = new RunAnchorRegistry()
  const runDomain = fakeRunDomain()
  const platform = new LanguagePlatform()
  const disposers = []
  const ctx = {
    devtoolsRunAnchors: runAnchors,
    devtoolsRunDomain: runDomain,
    // 票 10：apply 会建宿主日志面（托管 debugpy 的安装日志）。
    logger: Object.assign((name) => ({ name, info() {}, warn() {}, debug() {} }), { exporter() {} }),
    effect(fn) {
      const dispose = fn()
      disposers.push(dispose)
      return dispose
    },
    get(name) {
      if (name === 'devtoolsLanguagePlatform') return platform
      if (name === 'fs') {
        return { resolve: async (p) => p, stat: async () => undefined, readText: async () => '', listDir: async () => [] }
      }
      return undefined
    },
    inject(deps, callback) {
      if (deps.includes('devtoolsLanguagePlatform')) {
        const scope = {
          get: (name) => (name === 'devtoolsLanguagePlatform' ? platform : undefined),
          effect(fn) {
            const dispose = fn()
            disposers.push(dispose)
            return dispose
          },
        }
        callback(scope)
      }
      return () => {}
    },
  }

  apply(ctx)

  // 运行锚点（独立注册面）：want / matches 行为不变。
  assert.notEqual(runAnchors.anchorFor('app.py', 'python'), undefined, 'gutter 锚点仍在 devtoolsRunAnchors')
  assert.equal(runAnchors.anchorFor('app.pyi', 'python'), undefined, '类型桩不给 ▶')

  // 运行领域贡献：模板 + via 登记到 devtoolsRunDomain（不再是 v1 contributor）。
  const contribution = runDomain.registrations.get('lang-python')
  assert.notEqual(contribution, undefined, '运行领域贡献登记到 devtoolsRunDomain')
  assert.equal(contribution.runTypes[0].id, 'python')
  assert.equal(contribution.runTypes[0].toolchainKind, 'python')
  assert.equal(contribution.vias[0].id, 'python')
  assert.equal('preparations' in contribution, false, 'preparations 不再注册')

  // v2 providers：manifest 对账通过；11 个 provider 全部注册。
  assert.equal(platform.language('python')?.id, 'python')
  assert.equal(platform.reconcile('python').ok, true)
  assert.deepEqual(
    platform.providers().map((provider) => provider.descriptor.id).sort(),
    [
      'python#debug-locator',
      'python#debugpy',
      'python#knowledge',
      'python#pyright',
      'python#refactor',
      'python#ruff-format',
      'python#ruff-lint',
      'python#run',
      'python#test',
      'python#toolchain',
      'python#type-hierarchy',
    ],
  )

  for (const dispose of disposers.reverse()) dispose?.()
  assert.equal(runAnchors.anchorFor('app.py', 'python'), undefined)
  assert.equal(runAnchors.isEmpty(), true)
  assert.equal(runDomain.registrations.size, 0)
  assert.equal(platform.languages().length, 0)
  assert.equal(platform.providers().length, 0)
})
