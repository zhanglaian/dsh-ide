// Node 运行时插件（0.8 Tax-02 起包名 runtime-node；票 10/11）的纯函数回归。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createNodeToolchain, nodeExecutableOf, nodeVersionOf } from '../lib/toolchain.js'
import {
  inspectNodeProject,
  minimumNodeOf,
  nodeVersionBelow,
  packageJsonFactsOf,
  packageManagerRunCommand,
} from '../lib/project.js'
import { createNodeRunDomain, materializeNodeAnchor } from '../lib/run.js'

/** 假 fs。 */
function fakeFs(tree, root = '/w') {
  return {
    async resolve(rel, opts = {}) {
      if (rel.startsWith('/')) return rel
      const base = opts.cwd === undefined || opts.cwd === '' ? root : opts.cwd === '.' ? root : `${opts.cwd.replace(/\/+$/u, '')}/${rel}`
      return base.replace(/\/\.\//gu, '/')
    },
    async stat(target) {
      const key = target.replace(/\/+$/u, '')
      if (Object.hasOwn(tree, key)) return { type: 'file' }
      if (Object.keys(tree).some((item) => item.startsWith(`${key}/`))) return { type: 'directory' }
      return undefined
    },
    async readText(target) {
      const text = tree[target]
      if (text === undefined) throw new Error(`ENOENT ${target}`)
      return text
    },
    async listDir() {
      return []
    },
  }
}

function context(overrides = {}) {
  return {
    root: '/w',
    platform: 'linux',
    env: {},
    projectToolchain: {},
    settings: {},
    ...overrides,
  }
}

test('Node 工具链：路径归一化与版本解析', () => {
  assert.equal(nodeExecutableOf('/opt/node', 'linux'), '/opt/node/bin/node')
  assert.equal(nodeExecutableOf('/opt/node/bin/node', 'linux'), '/opt/node/bin/node')
  assert.equal(nodeExecutableOf('node', 'linux'), 'node')
  assert.equal(nodeExecutableOf('C:\\nodejs', 'win32'), 'C:\\nodejs\\bin\\node.exe')
  assert.equal(nodeVersionOf('v24.22.0'), '24.22.0')
  assert.equal(nodeVersionOf('nope'), undefined)
})

test('Node 工具链：resolve 优先级 项目 > 全局（不读 NVM_BIN/PATH）', async () => {
  const spec = createNodeToolchain({
    fs: () =>
      fakeFs({
        '/usr/bin/node': '',
        '/project/node/bin/node': '',
        '/global/node/bin/node': '',
        '/nvm/bin/node': '',
      }),
  })
  assert.deepEqual(await spec.resolve(context({ projectToolchain: { node: '/project/node' }, settings: { path: '/global/node' }, env: { NVM_BIN: '/nvm/bin' } })), {
    path: '/project/node/bin/node',
    source: 'project',
  })
  assert.deepEqual(await spec.resolve(context({ settings: { path: '/global/node' }, env: { NVM_BIN: '/nvm/bin' } })), {
    path: '/global/node/bin/node',
    source: 'global',
  })
  assert.equal(
    await spec.resolve(context({ env: { NVM_BIN: '/nvm/bin', VOLTA_HOME: '/nvm' } })),
    undefined,
    '只有环境变量不够（解析只剩显式三层）',
  )
  assert.equal(
    await spec.resolve(context({ env: { PATH: '/usr/bin' } })),
    undefined,
    '只有 PATH 不够（不扫盘）',
  )
  assert.equal(await spec.resolve(context({ projectToolchain: { node: '/missing/node' } })), undefined)
  assert.equal(await spec.resolve(context({ env: {} })), undefined)
})

test('Node 工具链：没有候选发现面；环境注入前置 PATH', () => {
  const spec = createNodeToolchain({ fs: () => fakeFs({}) })
  assert.equal('detect' in spec, false, '候选发现已从契约删除')
  const env = spec.envOf({ path: '/usr/bin/node' }, { PATH: '/bin' }, 'linux')
  assert.match(env.PATH, /^\/usr\/bin:/u)
})

test('Node 项目模型：engines / packageManager / 锁文件 / .nvmrc', async () => {
  const fs = fakeFs({
    '/w/package.json': '{"engines":{"node":">=20"},"packageManager":"pnpm@9.1.0"}',
    '/w/.nvmrc': '20\n',
    '/w/pnpm-lock.yaml': '',
  })
  const facts = await inspectNodeProject(fs, '/w')
  assert.equal(facts.hasPackageJson, true)
  assert.equal(facts.enginesNode, '>=20')
  assert.equal(facts.declaredPackageManager, 'pnpm')
  assert.equal(facts.lockfilePackageManager, 'pnpm')
  assert.equal(facts.packageManager, 'pnpm')
  assert.equal(minimumNodeOf('>=20'), '20')
  assert.deepEqual(packageJsonFactsOf('{"engines":{"node":"^22.0.0"}}'), { enginesNode: '^22.0.0' })
  assert.deepEqual(packageManagerRunCommand('yarn'), ['yarn', 'run'])
  assert.equal(nodeVersionBelow('20.2.0', '20.10'), true)
  assert.equal(nodeVersionBelow('22.0.0', '20'), false)
})

test('Node 运行：锚点 → 配置；resolveArgv 用工具链 runtime', async () => {
  const materialized = materializeNodeAnchor({ root: '/w', file: 'src/index.js', want: 'node', text: '', platform: 'linux', now: 0 })
  assert.equal(materialized.ok, true)
  assert.equal(materialized.config.kind, 'node')
  assert.deepEqual(materialized.config.run.argv, [])
  const runType = createNodeRunDomain().runTypes[0]
  const resolved = await runType.resolveArgv({
    root: '/w',
    config: materialized.config,
    toolchain: { runtime: '/w/.nvm/versions/node/v20/bin/node' },
    platform: 'linux',
  })
  assert.equal(resolved.ok, true)
  assert.deepEqual(resolved.argv, ['/w/.nvm/versions/node/v20/bin/node', 'src/index.js'])
  const bare = await runType.resolveArgv({
    root: '/w',
    config: { ...materialized.config, anchor: undefined },
    toolchain: {},
    platform: 'linux',
  })
  assert.equal(bare.ok, false)
})

// ───────────────────────── IDE 域（IDE 配置票 03） ─────────────────────────

test('IDE 域：Node 工具链规格声明 TypeScript / JavaScript 域（节内 order 10）', () => {
  const spec = createNodeToolchain({ fs: () => fakeFs({}) })
  assert.deepEqual(spec.domain, { id: 'typescript', order: 20, label: 'domain.typescript', description: 'domain.typescript.description' })
  assert.equal(spec.sectionOrder, 10)
})
