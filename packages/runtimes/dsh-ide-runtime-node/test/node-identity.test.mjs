/**
 * **改名兼容守卫**（0.8 / Tax-02 / ADR-0024 第 10 条；W7 v2-only 更新）。
 *
 * 包名/目录/插件名从 `dsh-devtools-lang-node` 改成 `dsh-ide-runtime-node`
 * 是**用户可见**变更，但用户已有的数据与入口一个都不能变。这里把「不能变」的
 * 身份逐字钉住：
 *
 * - 设置键：全局/项目工具链里的 `node.path`、`node.packageManager`（= 工具链
 *   kind `node` + settings key `path` / `packageManager`）；
 * - 工具链 kind：`node`；
 * - 运行配置：模板 `kind: 'node'`、执行策略 `via: 'node'`、`toolchainKind: 'node'`；
 * - 运行锚点：注册键/`want` 都是 `node`，`.js/.mjs/.cjs` 匹配、`.ts/.jsx` 不认领；
 * - 运行领域注册键：仍是 `lang-node`（内部诊断/注销键）；
 * - 运行锚点 / 领域注册走 `devtoolsRunAnchors` / `devtoolsRunDomain`，不再触碰 v1
 *   注册面（`devtoolsLanguages` / `devtoolsRunContributions` / `devtoolsToolchains`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { RunAnchorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'
import { Config, apply, inject, name, createNodeRunAnchor } from '../lib/index.js'
import {
  createNodeRunDomain,
  materializeNodeAnchor,
  NODE_RUN_CONTRIBUTOR_ID,
  NODE_RUN_TYPE_ID,
  NODE_VIA_ID,
} from '../lib/run.js'
import { NODE_TOOLCHAIN_KIND, createNodeToolchain } from '../lib/toolchain.js'

test('插件身份：name 是 runtime-node，inject 列表与 Config 仍由 loader 解析', () => {
  assert.equal(name, 'dsh-ide-runtime-node')
  assert.deepEqual(inject, ['devtoolsRunAnchors', 'devtoolsRunDomain'])
  assert.equal(typeof Config['~standard'].validate, 'function')
  assert.deepEqual(Config['~standard'].validate({ anything: true }), { value: {} })
})

test('运行锚点身份逐字不变：注册键/want = node，只认 `.js/.mjs/.cjs`', () => {
  const anchor = createNodeRunAnchor()
  assert.equal(anchor.id, 'node')
  assert.equal(anchor.want, 'node')
  for (const file of ['src/index.js', 'src/app.mjs', 'src/app.cjs']) {
    assert.equal(anchor.matches(file), true, `${file} 应被 node 锚点认领`)
  }
  for (const file of ['src/index.ts', 'src/view.tsx', 'src/a.mts', 'src/a.cts', 'src/a.json', '/w/a.JS']) {
    // 大小写敏感与 0.7 逐字一致（`.JS` 本来就不认领）。
    assert.equal(anchor.matches(file), false, `${file} 不归 node 锚点（.ts/.jsx 归 lang-typescript）`)
  }
})

test('运行领域身份逐字不变：kind/via/toolchainKind = node，领域注册键仍是 lang-node', () => {
  const domain = createNodeRunDomain()
  assert.equal(NODE_RUN_CONTRIBUTOR_ID, 'lang-node')
  assert.equal(domain.id, 'lang-node')
  assert.equal(NODE_RUN_TYPE_ID, 'node')
  assert.equal(NODE_VIA_ID, 'node')
  const [runType] = domain.runTypes
  const [via] = domain.vias
  assert.equal(runType.id, 'node')
  assert.equal(runType.via, 'node')
  assert.equal(runType.toolchainKind, 'node')
  assert.equal(via.id, 'node')
  assert.equal(via.mode, 'spawn')
  assert.equal(via.argvAtLaunch, true)
  assert.equal(domain.devLoops, undefined)
})

test('工具链身份逐字不变：kind = node，settings 键 path / packageManager', () => {
  assert.equal(NODE_TOOLCHAIN_KIND, 'node')
  const spec = createNodeToolchain({ fs: () => undefined })
  assert.equal(spec.kind, 'node')
  assert.deepEqual(
    spec.settings?.map((setting) => setting.key),
    ['path', 'packageManager'],
    '全局设置里是 node.path / node.packageManager，改 key 会让用户设置失联',
  )
  assert.equal('envNames' in spec, false, '环境变量名已从契约删除（解析不再读环境变量）')
  assert.equal('detect' in spec, false, '候选发现已从契约删除')
})

test('apply 注册出的表就是旧包的形状：锚点 + 运行领域，不触碰 v1 注册面', async () => {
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
    get() {
      return undefined
    },
  }
  apply(ctx)

  const anchor = runAnchors.anchorFor('src/index.js', 'node')
  assert.notEqual(anchor, undefined)
  assert.equal(anchor.id, 'node')
  assert.equal(domains.length, 1, '只注册一个运行领域贡献')
  const domain = domains[0]
  assert.equal(domain.id, 'lang-node')
  assert.deepEqual(domain.runTypes.map((runType) => runType.id), ['node'], '只应有一个 run type')
  assert.deepEqual(domain.vias.map((via) => via.id), ['node'], '只应有一个 via')
  assert.equal(domain.runTypes[0].toolchainKind, 'node')
  assert.equal(domain.runTypes[0].debuggable, true)
  assert.equal(domain.preparations, undefined)

  // 旧落盘配置能继续材质化出 kind/via = node。
  const materialized = materializeNodeAnchor({ root: '/w', file: 'src/index.js', want: 'node', text: '', platform: 'linux', now: 0 })
  assert.equal(materialized.ok, true)
  assert.equal(materialized.config.kind, 'node')
  assert.equal(materialized.config.run.via, 'node')

  for (const dispose of disposers.reverse()) dispose?.()
  assert.equal(runAnchors.isEmpty(), true)
  assert.equal(domains.length, 0)
})
