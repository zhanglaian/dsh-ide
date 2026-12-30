/**
 * runtime-node v2（W5）回归：manifest 与常量一致、validateManifest、注册后 reconcile、
 * 角色解析、run/toolchain provider 的成功/不可用路径，以及 Cordis 入口的可选 v2 接线。
 *
 * 不启动真实 Node / 子进程：fs 与工具链版本探测都注入内存假实现；内核用真实
 * `LanguagePlatform`（从仓库已构建产物相对导入，不要求本包依赖内核包）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
const { validateManifest } = await import('@zhangzhian/dsh-ide-shared/language-v2')
const v2 = await import('../lib/v2/index.js')

/** 读包根 dsh-pack.json。 */
function packFile() {
  return JSON.parse(readFileSync(new URL('../dsh-pack.json', import.meta.url), 'utf8'))
}

/** 内存 fs（`FsLike` 的结构子集：resolve/stat/readText/listDir）。 */
function fakeFs(tree, root = '/w') {
  return {
    async resolve(rel, opts = {}) {
      if (rel.startsWith('/')) return rel
      const base =
        opts.cwd === undefined || opts.cwd === '' || opts.cwd === '.'
          ? root
          : `${String(opts.cwd).replace(/\/+$/u, '')}/${rel}`
      return base.replace(/\/\.\//gu, '/')
    },
    async stat(target) {
      const key = String(target).replace(/\/+$/u, '')
      if (Object.hasOwn(tree, key)) return { type: 'file' }
      if (Object.keys(tree).some((item) => item.startsWith(`${key}/`))) return { type: 'directory' }
      return undefined
    },
    async readText(target) {
      const text = tree[target]
      if (text === undefined) throw new Error(`ENOENT ${String(target)}`)
      return text
    },
    async listDir() {
      return []
    },
  }
}

/** 固定的 `ProviderCallContext` 桩。 */
function callCtx(providerId, root = '/w') {
  return {
    root,
    providerId,
    signal: new AbortController().signal,
    log: () => {},
  }
}

/** 版本探测桩：`node --version` → v24.22.0。 */
function fakeRun(out = 'v24.22.0\n') {
  const calls = []
  return {
    calls,
    run: async (argv, options) => {
      calls.push({ argv, options })
      return { code: 0, out, err: '' }
    },
  }
}

test('★ manifest：dsh-pack.json 与 TS 常量逐字一致且 validateManifest 通过', () => {
  const manifest = packFile()
  assert.deepEqual(v2.NODE_V2_MANIFEST, manifest)
  const validation = validateManifest(manifest)
  assert.equal(validation.ok, true, JSON.stringify(validation.issues ?? []))
  assert.equal(manifest.id, 'node')
  assert.equal(manifest.languages, undefined, 'runtime-node 没有语言身份')
  assert.equal(manifest.editor, undefined, 'runtime-node 没有编辑器贡献')
  assert.deepEqual(
    manifest.providers.map((provider) => [provider.id, provider.role, provider.scope]),
    [
      ['run', 'run', 'workspace'],
      ['toolchain', 'toolchain', 'global'],
    ],
  )
  assert.equal(
    manifest.providers.some((provider) => provider.role === 'debug-adapter'),
    false,
    '同进程 CDP 调试适配器暂不迁到 v2（契约缺口）',
  )
})

test('★ 注册：reconcile ok、canonical id、角色解析按能力/目标过滤、dispose 清理', () => {
  const platform = new LanguagePlatform()
  const registration = v2.registerRuntimeNodeV2(platform, {
    toolchain: { fs: () => fakeFs({}), run: fakeRun().run },
  })
  assert.equal(platform.manifestOf('node')?.id, 'node')
  assert.deepEqual(platform.reconcile('node'), { ok: true, issues: [] })
  assert.deepEqual(
    platform.providers().map((entry) => entry.descriptor.id),
    ['node#run', 'node#toolchain'],
  )
  assert.deepEqual(platform.resolveRoleProviders('run', { capability: 'templates' }), ['node#run'])
  assert.deepEqual(platform.resolveRoleProviders('run', { capability: 'resolveArgv' }), ['node#run'])
  assert.deepEqual(platform.resolveRoleProviders('run', { capability: 'prepare' }), [])
  // workspace scope 的 run provider 对带 languageId 的角色解析也可见（不参加 feature 解析）。
  assert.deepEqual(platform.resolveRoleProviders('run', { languageId: 'typescript' }), ['node#run'])
  assert.deepEqual(platform.resolveRoleProviders('toolchain', { capability: 'resolve' }), ['node#toolchain'])
  assert.deepEqual(platform.resolveRoleProviders('toolchain', { capability: 'inspect' }), ['node#toolchain'])
  assert.deepEqual(platform.resolveRoleProviders('toolchain', { capability: 'install' }), [])
  assert.deepEqual(platform.resolveRoleProviders('debug-adapter'), [])
  assert.deepEqual(platform.resolveRoleProviders('debug-locator'), [])
  assert.deepEqual(platform.resolveFeatureProviders('definition', 1, 'typescript'), [])
  registration.dispose()
  assert.equal(platform.manifestOf('node'), undefined)
  assert.deepEqual(platform.providers(), [])
  registration.dispose()
})

test('★ run provider：node 模板、resolveArgv（运行/debug/缺文件/未知模板）', async () => {
  const platform = new LanguagePlatform()
  const registration = v2.registerRuntimeNodeV2(platform, { toolchain: { fs: () => fakeFs({}) } })
  const provider = platform.provider('node#run')?.implementation
  assert.notEqual(provider, undefined)
  assert.equal(provider.role, 'run')
  assert.deepEqual(provider.capabilities, ['templates', 'resolveArgv'])

  const templates = await provider.templates({ root: '/w' }, callCtx('node#run'))
  assert.deepEqual(templates, [
    {
      id: 'node',
      label: 'Node.js',
      via: 'node',
      toolchainKind: 'node',
      debuggable: true,
      argvAtLaunch: true,
    },
  ])

  const run = await provider.resolveArgv(
    {
      root: '/w',
      templateId: 'node',
      config: { anchor: { file: 'src/main.js', line: 1 }, cwd: '', programArgs: ['--flag'] },
      toolchain: { path: '/usr/bin/node' },
      platform: 'linux',
    },
    callCtx('node#run'),
  )
  assert.deepEqual(run, {
    ok: true,
    argv: ['/usr/bin/node', 'src/main.js', '--flag'],
    cwd: '',
    display: '/usr/bin/node src/main.js --flag',
  })

  const debug = await provider.resolveArgv(
    {
      root: '/w',
      templateId: 'node',
      config: { anchor: { file: 'src/main.js' }, cwd: 'app' },
      toolchain: { runtime: '/opt/node/bin/node' },
      platform: 'linux',
      mode: 'debug',
      debugPort: 9229,
    },
    callCtx('node#run'),
  )
  assert.equal(debug.ok, true)
  assert.deepEqual(debug.argv, ['/opt/node/bin/node', '--inspect-brk=127.0.0.1:9229', 'src/main.js'])
  assert.equal(debug.cwd, 'app')

  const missingRuntime = await provider.resolveArgv(
    {
      root: '/w',
      templateId: 'node',
      config: { anchor: { file: 'src/main.js' } },
      toolchain: {},
      platform: 'linux',
      mode: 'debug',
      debugPort: 9229,
    },
    callCtx('node#run'),
  )
  assert.equal(missingRuntime.ok, false)
  assert.equal(missingRuntime.kind, 'toolchain')
  assert.match(missingRuntime.reason, /Node debugging needs a Node\.js runtime/u)

  const noFile = await provider.resolveArgv(
    {
      root: '/w',
      templateId: 'node',
      config: { cwd: '' },
      toolchain: {},
      platform: 'linux',
    },
    callCtx('node#run'),
  )
  assert.equal(noFile.ok, false)
  assert.equal(noFile.kind, undefined)
  assert.match(noFile.reason, /no source file/u)

  const unknown = await provider.resolveArgv(
    {
      root: '/w',
      templateId: 'not-node',
      config: { anchor: { file: 'src/main.js' } },
      toolchain: {},
      platform: 'linux',
    },
    callCtx('node#run'),
  )
  assert.equal(unknown.ok, false)
  assert.equal(unknown.kind, 'configuration')
  assert.match(unknown.reason, /not provided by the Node runtime/u)
  registration.dispose()
})

test('★ toolchain provider：项目 > 全局解析、inspect、不可用返回 undefined', async () => {
  const fs = fakeFs({
    '/project/node/bin/node': '',
    '/global/node/bin/node': '',
  })
  const version = fakeRun()
  const platform = new LanguagePlatform()
  const registration = v2.registerRuntimeNodeV2(platform, {
    toolchain: { fs: () => fs, run: version.run },
  })
  const provider = platform.provider('node#toolchain')?.implementation
  assert.notEqual(provider, undefined)
  assert.equal(provider.role, 'toolchain')
  assert.deepEqual(provider.capabilities, ['resolve', 'inspect'])

  const project = await provider.resolve(
    {
      root: '/w',
      platform: 'linux',
      env: {},
      project: { node: '/project/node' },
      global: { path: '/global/node' },
    },
    callCtx('node#toolchain'),
  )
  assert.deepEqual(project, {
    kind: 'node',
    path: '/project/node/bin/node',
    source: 'project',
    env: { PATH: '/project/node/bin' },
  })

  const global = await provider.resolve(
    {
      root: '/w',
      platform: 'linux',
      env: {},
      project: {},
      global: { node: { path: '/global/node' } },
    },
    callCtx('node#toolchain'),
  )
  assert.equal(global?.path, '/global/node/bin/node')
  assert.equal(global?.source, 'global')

  const nested = await provider.resolve(
    {
      root: '/w',
      platform: 'linux',
      env: {},
      project: { toolchain: { node: '/project/node' } },
      global: {},
    },
    callCtx('node#toolchain'),
  )
  assert.equal(nested?.source, 'project')

  const missing = await provider.resolve(
    {
      root: '/w',
      platform: 'linux',
      env: {},
      project: { node: '/missing/node' },
      global: { path: '/global/node' },
    },
    callCtx('node#toolchain'),
  )
  assert.equal(missing, undefined, '项目配置了但路径不存在时不得回退到全局')

  const inspected = await provider.inspect(
    { root: '/w', platform: 'linux', env: {}, project: { node: '/project/node' }, global: {} },
    callCtx('node#toolchain'),
  )
  assert.deepEqual(inspected, { available: true, path: '/project/node/bin/node', version: '24.22.0' })
  assert.deepEqual(version.calls[0].argv, ['/project/node/bin/node', '--version'])

  const unavailable = await provider.inspect(
    { root: '/w', platform: 'linux', env: {}, project: {}, global: {} },
    callCtx('node#toolchain'),
  )
  assert.equal(unavailable.available, false)
  assert.match(unavailable.reason, /no node runtime is configured/u)
  registration.dispose()
})

test('★ 入口接线：域注册 + 锚点注册 + 平台存在时注册 v2；卸载/缺席行为', async () => {
  const { RunAnchorRegistry } = await import('@zhangzhian/dsh-ide-shared/run-anchor')
  const entry = await import('../lib/index.js')
  assert.deepEqual(entry.inject, ['devtoolsRunAnchors', 'devtoolsRunDomain'])
  assert.equal(entry.name, 'dsh-ide-runtime-node')

  const platform = new LanguagePlatform()
  const disposers = []
  const domains = []
  const anchors = new RunAnchorRegistry()
  const scope = {
    get(name) {
      return name === 'devtoolsLanguagePlatform' ? platform : undefined
    },
    effect(fn) {
      const dispose = fn()
      disposers.push(dispose)
      return dispose
    },
  }
  const ctx = {
    devtoolsRunAnchors: anchors,
    devtoolsRunDomain: {
      register(contribution) {
        domains.push(contribution)
        return () => {
          const index = domains.indexOf(contribution)
          if (index !== -1) domains.splice(index, 1)
        }
      },
    },
    get() {
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      disposers.push(dispose)
      return dispose
    },
    inject(names, callback) {
      if (names.includes('devtoolsLanguagePlatform')) callback(scope)
    },
  }
  entry.apply(ctx)
  assert.equal(platform.manifestOf('node')?.id, 'node')
  assert.deepEqual(platform.reconcile('node'), { ok: true, issues: [] })
  assert.equal(domains.length, 1)
  assert.equal(domains[0].id, 'lang-node')
  assert.deepEqual(domains[0].runTypes.map((runType) => runType.id), ['node'])
  assert.deepEqual(domains[0].vias.map((via) => via.id), ['node'])
  assert.equal(domains[0].preparations, undefined)
  assert.equal(anchors.anchorFor('src/index.js', 'node')?.id, 'node')
  for (const dispose of [...disposers].reverse()) dispose?.()
  assert.equal(platform.manifestOf('node'), undefined)
  assert.deepEqual(platform.providers(), [])
  assert.equal(domains.length, 0)
  assert.equal(anchors.isEmpty(), true)

  // 平台缺席：inject 回调拿到 undefined，不抛；锚点 + 领域注册仍然生效。
  const quietDomains = []
  const quietAnchors = new RunAnchorRegistry()
  const quietCtx = {
    devtoolsRunAnchors: quietAnchors,
    devtoolsRunDomain: {
      register(contribution) {
        quietDomains.push(contribution)
        return () => undefined
      },
    },
    get() {
      return undefined
    },
    effect(fn) {
      return fn()
    },
    inject(names, callback) {
      if (names.includes('devtoolsLanguagePlatform')) {
        callback({ get: () => undefined, effect: (fn) => fn() })
      }
    },
  }
  assert.doesNotThrow(() => entry.apply(quietCtx))
  assert.equal(quietDomains.length, 1)
  assert.notEqual(quietAnchors.anchorFor('src/index.js', 'node'), undefined)
})
