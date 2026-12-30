/**
 * 宿主内核（`LanguagePlatform`）单元测试。
 *
 * 覆盖：语言 / provider 注册校验与幂等注销、languageOf、Feature / 角色 / 调试适配器
 * 解析、状态 / 日志 / 健康 / 空闲回收、设置、manifest 对账、权限端口、dispose、
 * Cordis 入口 apply。Feature Gateway 的路径在 `host-gateway.test.mjs`。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  HOVER,
  fakePorts,
  hoverRequest,
  makeFeatureDescriptor,
  makeImplementation,
  makeLanguage,
  makeRoleDescriptor,
} from './host-helpers.mjs'

const LIB = '../lib/'
const { LanguagePlatform } = await import(`${LIB}host/kernel.js`)
const hostIndex = await import(`${LIB}host/index.js`)
const pluginEntry = await import(`${LIB}index.js`)

// ───────────────────────────── 语言注册 ─────────────────────────────

test('registerLanguage validates descriptors, rejects conflicts and unregisters idempotently', () => {
  const platform = new LanguagePlatform()
  const alpha = makeLanguage({ id: 'alpha', extensions: ['.alpha'], fileNames: ['AlphaFile'] })
  const offAlpha = platform.registerLanguage(alpha, { packId: 'pack-a' })
  assert.equal(platform.language('alpha'), alpha)
  assert.deepEqual(platform.languages(), [alpha])

  assert.throws(
    () => platform.registerLanguage(makeLanguage({ id: 'alpha', extensions: ['.other'] })),
    /already registered/,
  )
  assert.throws(
    () => platform.registerLanguage(makeLanguage({ id: 'beta', extensions: ['.alpha'] })),
    /extension/i,
  )
  assert.throws(
    () =>
      platform.registerLanguage(
        makeLanguage({ id: 'beta', extensions: ['.beta'], fileNames: ['AlphaFile'] }),
      ),
    /file name/i,
  )
  // shared `languageDescriptorProblem` 的校验先于落表
  assert.throws(
    () => platform.registerLanguage({ id: 'bad', name: 'Bad', fileMatch: { extensions: [] } }),
    /extension/i,
  )
  assert.throws(
    () =>
      platform.registerLanguage({
        id: 'bad-regex',
        name: 'Bad',
        fileMatch: { extensions: ['.bad'], firstLine: '[' },
      }),
    /regular expression/,
  )
  assert.equal(platform.language('beta'), undefined)
  assert.equal(platform.language('bad'), undefined)

  offAlpha()
  offAlpha()
  assert.equal(platform.language('alpha'), undefined)
  const offAgain = platform.registerLanguage(makeLanguage({ id: 'alpha', extensions: ['.alpha'] }))
  offAlpha() // 旧闭包不能删掉新注册
  assert.ok(platform.language('alpha'))
  offAgain()
  assert.equal(platform.language('alpha'), undefined)
})

test('languageOf resolves fileNames, then extensions, then firstLine, in registration order', () => {
  const platform = new LanguagePlatform()
  platform.registerLanguage(makeLanguage({ id: 'first', extensions: ['.first'], firstLine: '^#!first' }))
  platform.registerLanguage(makeLanguage({ id: 'second', extensions: ['.second'], firstLine: '^#!second' }))
  platform.registerLanguage(makeLanguage({ id: 'make', extensions: ['.mk'], fileNames: ['Makefile'] }))

  // fileNames：精确 basename，兼容 `/` 与 `\`
  assert.equal(platform.languageOf('dir/Makefile'), 'make')
  assert.equal(platform.languageOf('dir\\Makefile'), 'make')
  assert.equal(platform.languageOf('Makefile'), 'make')
  assert.equal(platform.languageOf('src/MAKEFILE'), undefined)

  // 扩展名：大小写不敏感
  assert.equal(platform.languageOf('dir/MAIN.FIRST'), 'first')
  assert.equal(platform.languageOf('a.b.second'), 'second')
  assert.equal(platform.languageOf('x.second', '#!first'), 'second')

  // firstLine 正则
  assert.equal(platform.languageOf('script', '#!first\n'), 'first')
  assert.equal(platform.languageOf('script', '#!second\n'), 'second')
  assert.equal(platform.languageOf('script', 'plain text'), undefined)
  assert.equal(platform.languageOf('script'), undefined)

  // 同类内按注册顺序
  const ordered = new LanguagePlatform()
  ordered.registerLanguage(makeLanguage({ id: 'one', extensions: ['.one'], firstLine: '^#!both' }))
  ordered.registerLanguage(makeLanguage({ id: 'two', extensions: ['.two'], firstLine: '^#!both' }))
  assert.equal(ordered.languageOf('noext', '#!both'), 'one')

  // 运行期被破坏的首行正则视为不匹配，而不是抛出
  const broken = makeLanguage({ id: 'broken', extensions: ['.broken'], firstLine: '^#!broken' })
  const defensive = new LanguagePlatform()
  defensive.registerLanguage(broken)
  broken.fileMatch.firstLine = '['
  assert.equal(defensive.languageOf('noext', '#!broken'), undefined)
})

// ──────────────────────────── provider 注册 ────────────────────────────

test('registerProvider validates descriptors, features and required methods before touching the registry', () => {
  const platform = new LanguagePlatform()
  const register = (descriptor, implementation = {}) =>
    platform.registerProvider({ descriptor, implementation })

  // canonical id
  assert.throws(
    () => register(makeFeatureDescriptor({ id: 'no-pack' }), { handle() {} }),
    /canonical/,
  )
  // 未知 feature / 不支持的版本
  assert.throws(
    () => register(makeFeatureDescriptor({ id: 'pack#x', features: ['nope'] }), { handle() {} }),
    /unknown feature/,
  )
  assert.throws(
    () =>
      register(
        makeFeatureDescriptor({ id: 'pack#x', features: [{ id: 'hover', version: 2 }] }),
        { handle() {} },
      ),
    /not supported/,
  )
  // feature 不被该角色允许
  assert.throws(
    () =>
      register(
        makeFeatureDescriptor({ id: 'pack#x', role: 'formatter', features: ['hover'] }),
        { format() {} },
      ),
    /may not provide/,
  )
  // 判别联合：两类字段不能混用
  assert.throws(
    () =>
      register(
        {
          ...makeFeatureDescriptor({ id: 'pack#x' }),
          capabilities: ['discover'],
        },
        { handle() {} },
      ),
    /capabilities/,
  )
  assert.throws(
    () =>
      register(
        {
          ...makeRoleDescriptor({ id: 'pack#x', role: 'test', capabilities: ['discover'] }),
          features: [{ id: 'hover', version: 1 }],
        },
        { discover() {}, run() {} },
      ),
    /feature references/,
  )

  // 必要方法缺失
  assert.throws(
    () =>
      register(
        makeFeatureDescriptor({ id: 'pack#x', role: 'formatter', features: ['formatting'] }),
        {},
      ),
    /"format"/,
  )
  assert.throws(
    () =>
      register(
        makeFeatureDescriptor({ id: 'pack#x', role: 'native-semantic', features: ['hover'] }),
        {},
      ),
    /"handle"/,
  )
  assert.throws(
    () =>
      register(
        makeFeatureDescriptor({ id: 'pack#x', role: 'language-server', features: ['hover'] }),
        {},
      ),
    /"resolveServer"/,
  )
  assert.throws(
    () =>
      register(
        makeRoleDescriptor({ id: 'pack#x', role: 'test', capabilities: ['discover', 'run'] }),
        { discover() {} },
      ),
    /"run"/,
  )
  assert.throws(
    () =>
      register(
        makeRoleDescriptor({ id: 'pack#x', role: 'debug-locator', capabilities: ['locate'] }),
        {},
      ),
    /"locate"/,
  )

  // debug-adapter 必须声明非空 targetKinds
  assert.throws(
    () =>
      register(
        makeRoleDescriptor({ id: 'pack#x', role: 'debug-adapter', capabilities: ['launch'] }),
        { resolveAdapter() {} },
      ),
    /targetKind/,
  )
  assert.throws(
    () =>
      register(
        makeRoleDescriptor({
          id: 'pack#x',
          role: 'debug-adapter',
          capabilities: ['launch'],
          targetKinds: [],
        }),
        { resolveAdapter() {} },
      ),
    /targetKind/,
  )

  // 角色能力由 shared 校验
  assert.throws(
    () =>
      register(
        makeRoleDescriptor({ id: 'pack#x', role: 'test', capabilities: ['bogus'] }),
        { discover() {}, run() {} },
      ),
    /capability/,
  )

  // 失败的注册不留下残余
  assert.equal(platform.provider('pack#x'), undefined)
  assert.deepEqual(platform.providers(), [])
})

test('registerProvider derives packId and manifest permissions and unregisters only itself', () => {
  const platform = new LanguagePlatform()
  platform.registerManifest({
    schemaVersion: 1,
    minPlatformVersion: '2.0.0',
    id: 'pack',
    permissions: ['project.read', 'process.exec'],
  })
  const descriptor = makeFeatureDescriptor({ id: 'pack#ns', features: ['hover'] })
  const implementation = makeImplementation(descriptor, { async handle() { return HOVER } })
  const off = platform.registerProvider({ descriptor, implementation })

  const registered = platform.provider('pack#ns')
  assert.equal(registered.packId, 'pack')
  assert.deepEqual(registered.permissions, ['project.read', 'process.exec'])
  assert.equal(registered.descriptor, descriptor)
  assert.equal(registered.implementation, implementation)
  assert.deepEqual(platform.providers().map((item) => item.descriptor.id), ['pack#ns'])

  assert.throws(
    () => platform.registerProvider({ descriptor, implementation }),
    /already registered/,
  )

  off()
  off()
  assert.equal(platform.provider('pack#ns'), undefined)

  // 显式 permissions 覆盖 manifest 默认值；显式 packId 覆盖 id 解析结果
  const off2 = platform.registerProvider({
    descriptor,
    implementation,
    permissions: ['network'],
    packId: 'other',
  })
  assert.equal(platform.provider('pack#ns').packId, 'other')
  assert.deepEqual(platform.provider('pack#ns').permissions, ['network'])
  off() // 旧闭包不影响新注册
  assert.ok(platform.provider('pack#ns'))
  off2()
  assert.equal(platform.provider('pack#ns'), undefined)

  // 没有同 packId 的 manifest → 默认 []
  const fresh = new LanguagePlatform()
  fresh.registerProvider({ descriptor, implementation })
  assert.deepEqual(fresh.provider('pack#ns').permissions, [])
})

// ───────────────────────── Feature / 角色解析器 ─────────────────────────

test('feature resolver: priority, canonical order, user order, optIn, disable, health and effective features', () => {
  const platform = new LanguagePlatform()
  const registerLinter = (id, priority, extra = {}) => {
    const descriptor = makeFeatureDescriptor({
      id,
      role: 'linter',
      features: extra.features ?? ['diagnostics'],
      priority,
      ...(extra.availability === undefined ? {} : { availability: extra.availability }),
    })
    platform.registerProvider({
      descriptor,
      implementation: makeImplementation(descriptor, { async lint() { return [] } }),
    })
    return descriptor
  }
  const a = registerLinter('pack#a', 10, { features: ['diagnostics', 'codeActions'] })
  const b = registerLinter('pack#b', 5)
  const c = registerLinter('pack#c', 10)
  const opt = registerLinter('pack#opt', 100, { availability: 'optIn' })

  // priority 降序 → canonical id 升序；optIn 默认不参与
  assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'fake'), [a.id, c.id, b.id])
  // 语言 / 版本过滤
  assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'other'), [])
  assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 2, 'fake'), [])
  assert.deepEqual(platform.resolveFeatureProviders('nope', 1, 'fake'), [])
  // primary 策略只返回一个
  assert.deepEqual(platform.resolveFeatureProviders('codeActions', 1, 'fake'), [a.id])

  // 用户顺序优先
  platform.setUserOrder('fake', [b.id, c.id])
  assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'fake'), [b.id, c.id, a.id])

  // 显式启用 optIn
  platform.setOptInEnabled(opt.id, true)
  assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'fake'), [
    b.id,
    c.id,
    opt.id,
    a.id,
  ])

  // 清空用户顺序 → priority 重新主导
  platform.setUserOrder('fake', [])
  assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'fake'), [
    opt.id,
    a.id,
    c.id,
    b.id,
  ])
  platform.setOptInEnabled(opt.id, false)
  assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'fake'), [a.id, c.id, b.id])

  // 禁用 / 重新启用
  platform.setProviderEnabled(a.id, false)
  assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'fake'), [c.id, b.id])
  platform.setProviderEnabled(a.id, true)
  assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'fake'), [a.id, c.id, b.id])

  // 健康收窄 / 恢复
  platform.reportProviderHealth(a.id, { healthy: false })
  assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'fake'), [c.id, b.id])
  platform.reportProviderHealth(a.id, { healthy: true })
  assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'fake'), [a.id, c.id, b.id])

  // 有效 feature 收窄（与声明的 id+version 求交；未知项被丢弃）
  platform.reportProviderHealth(a.id, {
    healthy: true,
    effectiveFeatures: [
      { id: 'codeActions', version: 1 },
      { id: 'hover', version: 1 },
      { id: 'diagnostics', version: 1 },
    ],
  })
  assert.deepEqual(platform.providerStatus(a.id).effectiveFeatures, [
    { id: 'codeActions', version: 1 },
    { id: 'diagnostics', version: 1 },
  ])
  assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'fake'), [a.id, c.id, b.id])
  assert.deepEqual(platform.resolveFeatureProviders('codeActions', 1, 'fake'), [a.id])

  platform.reportProviderHealth(a.id, {
    healthy: true,
    effectiveFeatures: [{ id: 'codeActions', version: 1 }],
  })
  assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'fake'), [c.id, b.id])
  assert.deepEqual(platform.resolveFeatureProviders('codeActions', 1, 'fake'), [a.id])

  // 未给 effectiveFeatures 时保持当前收窄结果
  platform.reportProviderHealth(a.id, { healthy: true })
  assert.deepEqual(platform.providerStatus(a.id).effectiveFeatures, [
    { id: 'codeActions', version: 1 },
  ])
  assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'fake'), [c.id, b.id])
})

test('role resolver filters by scope, language, capability, targetKind and effective capabilities', () => {
  const platform = new LanguagePlatform()
  const registerTest = (id, priority, capabilities, extra = {}) => {
    const descriptor = makeRoleDescriptor({
      id,
      role: 'test',
      capabilities,
      priority,
      ...extra,
    })
    platform.registerProvider({
      descriptor,
      implementation: makeImplementation(descriptor, {
        async discover() { return [] },
        async run() { return { status: 'passed', results: [] } },
      }),
    })
    return descriptor
  }
  const t1 = registerTest('pack#t1', 0, ['discover', 'run', 'rerunFailed'])
  const t2 = registerTest('pack#t2', 5, ['discover', 'run'])
  registerTest('pack#t3', 100, ['discover', 'run'], { languages: ['other'] })

  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: 'fake' }), [
    t2.id,
    t1.id,
  ])
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: 'fake', capability: 'rerunFailed' }), [
    t1.id,
  ])
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: 'fake', capability: 'bogus' }), [])
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: 'other' }), ['pack#t3'])
  // 语言作用域 provider 没有 languageId 时不参与
  assert.deepEqual(platform.resolveRoleProviders('test'), [])

  platform.setUserOrder('fake', [t1.id])
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: 'fake' }), [
    t1.id,
    t2.id,
  ])

  // 有效能力收窄
  platform.reportProviderHealth(t2.id, {
    healthy: true,
    effectiveCapabilities: ['run', 'unknown'],
  })
  assert.deepEqual(platform.providerStatus(t2.id).effectiveCapabilities, ['run'])
  assert.deepEqual(
    platform.resolveRoleProviders('test', { languageId: 'fake', capability: 'discover' }),
    [t1.id],
  )
  assert.deepEqual(
    platform.resolveRoleProviders('test', { languageId: 'fake', capability: 'run' }),
    [t1.id, t2.id],
  )

  // workspace 作用域的 run provider 不要求语言
  const run = makeRoleDescriptor({
    id: 'pack#run',
    role: 'run',
    capabilities: ['templates'],
    scope: 'workspace',
  })
  platform.registerProvider({ descriptor: run, implementation: makeImplementation(run) })
  assert.deepEqual(platform.resolveRoleProviders('run'), ['pack#run'])
  assert.deepEqual(platform.resolveRoleProviders('run', { languageId: 'fake' }), ['pack#run'])
  assert.deepEqual(platform.resolveRoleProviders('run', { languageId: 'other' }), ['pack#run'])
})

test('selectDebugAdapter covers ambiguous, default, explicit, only, optIn, disabled and health', () => {
  const platform = new LanguagePlatform()
  const registerAdapter = (id, priority, extra = {}) => {
    const descriptor = makeRoleDescriptor({
      id,
      role: 'debug-adapter',
      capabilities: ['launch'],
      priority,
      targetKinds: ['process', 'browser'],
      ...extra,
    })
    platform.registerProvider({
      descriptor,
      implementation: makeImplementation(descriptor, {
        async resolveAdapter() {
          return { transport: 'stdio', command: 'fake-dap' }
        },
      }),
    })
    return descriptor
  }
  const d1 = registerAdapter('pack#d1', 10)
  const d2 = registerAdapter('pack#d2', 0)

  // 多个候选 → ambiguous（不得任意挑选）
  const ambiguous = platform.selectDebugAdapter('fake', 'process')
  assert.equal(ambiguous.kind, 'ambiguous')
  assert.deepEqual(ambiguous.candidates.map((candidate) => candidate.id), [d1.id, d2.id])

  assert.equal(platform.selectDebugAdapter('other', 'process').kind, 'none')
  assert.equal(platform.selectDebugAdapter('fake', 'node').kind, 'none')
  assert.deepEqual(
    platform.resolveRoleProviders('debug-adapter', { languageId: 'fake', targetKind: 'process' }),
    [d1.id, d2.id],
  )
  assert.deepEqual(
    platform.resolveRoleProviders('debug-adapter', { languageId: 'fake', targetKind: 'node' }),
    [],
  )

  // 默认适配器
  platform.setDefaultDebugAdapter('fake', 'process', d1.id)
  const byDefault = platform.selectDebugAdapter('fake', 'process')
  assert.equal(byDefault.kind, 'selected')
  assert.equal(byDefault.reason, 'default')
  assert.equal(byDefault.provider.id, d1.id)

  // 显式适配器
  const explicit = platform.selectDebugAdapter('fake', 'process', d2.id)
  assert.equal(explicit.kind, 'selected')
  assert.equal(explicit.reason, 'explicit')
  assert.equal(explicit.provider.id, d2.id)
  assert.equal(explicit.provider.id, 'pack#d2')

  // 显式但未知 / 不可用 → error，不回退
  const unknown = platform.selectDebugAdapter('fake', 'process', 'pack#missing')
  assert.equal(unknown.kind, 'error')
  assert.match(unknown.reason, /not registered/)

  // optIn 适配器默认不参与（即使是显式也不行）
  const opt = registerAdapter('pack#opt', 100, {
    availability: 'optIn',
    targetKinds: ['process'],
  })
  const explicitOptIn = platform.selectDebugAdapter('fake', 'process', opt.id)
  assert.equal(explicitOptIn.kind, 'error')
  assert.match(explicitOptIn.reason, /not available/)
  platform.setOptInEnabled(opt.id, true)
  const nowExplicit = platform.selectDebugAdapter('fake', 'process', opt.id)
  assert.equal(nowExplicit.kind, 'selected')
  assert.equal(nowExplicit.reason, 'explicit')
  assert.equal(platform.selectDebugAdapter('fake', 'process').reason, 'default')

  // 默认适配器被禁用 → error（不静默换源）
  platform.setProviderEnabled(d1.id, false)
  const disabledDefault = platform.selectDebugAdapter('fake', 'process')
  assert.equal(disabledDefault.kind, 'error')
  assert.match(disabledDefault.reason, /default debug adapter/)
  platform.setProviderEnabled(d1.id, true)
  assert.equal(platform.selectDebugAdapter('fake', 'process').kind, 'selected')

  // 不健康 → 不作为候选；默认不可用同样报错
  platform.reportProviderHealth(d1.id, { healthy: false })
  const unhealthyDefault = platform.selectDebugAdapter('fake', 'process')
  assert.equal(unhealthyDefault.kind, 'error')
  platform.reportProviderHealth(d1.id, { healthy: true })
  assert.equal(platform.selectDebugAdapter('fake', 'process').kind, 'selected')

  // 唯一候选 → only
  const single = new LanguagePlatform()
  const onlyDescriptor = makeRoleDescriptor({
    id: 'pack#only',
    role: 'debug-adapter',
    capabilities: ['launch'],
    targetKinds: ['process'],
  })
  single.registerProvider({
    descriptor: onlyDescriptor,
    implementation: makeImplementation(onlyDescriptor, {
      async resolveAdapter() {
        return { transport: 'stdio', command: 'fake-dap' }
      },
    }),
  })
  const only = single.selectDebugAdapter('fake', 'process')
  assert.equal(only.kind, 'selected')
  assert.equal(only.reason, 'only')
  assert.equal(only.provider.id, 'pack#only')
})

// ─────────────────── 状态 / 日志 / 健康 / 空闲回收 ───────────────────

test('provider status, log tail, health narrowing and idle reclaim', async () => {
  let clock = 1000
  const platform = new LanguagePlatform({ now: () => clock })
  const descriptor = makeFeatureDescriptor({
    id: 'pack#idle',
    features: ['hover'],
    priority: 10,
    activation: { idleTimeoutMs: 100 },
  })
  const counts = { activate: 0, deactivate: 0, handle: 0 }
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, {
      async handle(feature, version, request, ctx) {
        counts.handle += 1
        for (let index = 0; index < 46; index += 1) ctx.log('info', `line ${index}`)
        return HOVER
      },
    }),
    hooks: {
      activate() {
        counts.activate += 1
      },
      deactivate() {
        counts.deactivate += 1
      },
    },
  })

  assert.equal(platform.providerStatus('pack#missing'), undefined)
  assert.deepEqual(platform.logTailOf('pack#missing'), [])
  assert.equal(platform.provider('pack#missing'), undefined)

  let status = platform.providerStatus('pack#idle')
  assert.equal(status.providerId, 'pack#idle')
  assert.equal(status.state, 'registered')
  assert.equal(status.healthy, true)
  assert.equal(status.lastError, undefined)
  assert.deepEqual(status.logTail, [])
  assert.deepEqual(status.effectiveFeatures, [{ id: 'hover', version: 1 }])
  assert.deepEqual(status.effectiveCapabilities, [])
  assert.equal(status.requestCount, 0)
  assert.equal(status.lastRequestAt, undefined)

  const result = await platform.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'fake',
    request: hoverRequest(),
  })
  assert.equal(result.ok, true)
  assert.equal(counts.activate, 1)
  assert.equal(counts.handle, 1)

  status = platform.providerStatus('pack#idle')
  assert.equal(status.state, 'ready')
  assert.equal(status.requestCount, 1)
  assert.equal(status.lastRequestAt, 1000)
  assert.equal(status.logTail.length, 40)
  assert.ok(status.logTail[0].includes('line 6'))
  assert.ok(status.logTail[39].includes('line 45'))

  // 快照是拷贝：改返回值不影响内核
  status.logTail.push('tampered')
  status.effectiveFeatures.push({ id: 'definition', version: 1 })
  status.effectiveCapabilities.push('tampered')
  assert.equal(platform.providerStatus('pack#idle').logTail.length, 40)
  assert.deepEqual(platform.providerStatus('pack#idle').effectiveFeatures, [
    { id: 'hover', version: 1 },
  ])
  assert.deepEqual(platform.providerStatus('pack#idle').effectiveCapabilities, [])
  assert.equal(platform.logTailOf('pack#idle', 1).length, 1)
  assert.ok(platform.logTailOf('pack#idle', 1)[0].includes('line 45'))
  assert.deepEqual(platform.logTailOf('pack#idle', 0), [])

  // 禁用 / 重新启用
  platform.setProviderEnabled('pack#idle', false)
  assert.equal(platform.providerStatus('pack#idle').state, 'disabled')
  assert.equal(platform.providerStatus('pack#idle').healthy, false)
  assert.deepEqual(platform.resolveFeatureProviders('hover', 1, 'fake'), [])
  platform.setProviderEnabled('pack#idle', true)
  assert.equal(platform.providerStatus('pack#idle').state, 'registered')
  assert.equal(platform.providerStatus('pack#idle').healthy, true)
  assert.deepEqual(platform.resolveFeatureProviders('hover', 1, 'fake'), ['pack#idle'])
  assert.throws(() => platform.setProviderEnabled('pack#missing', true), /not registered/)

  // 健康上报失败 → failed + lastError；恢复 → ready（激活过）
  platform.reportProviderHealth('pack#idle', {
    healthy: false,
    failure: {
      domain: 'feature',
      code: 'provider-failed',
      providerId: 'pack#idle',
      message: 'unhealthy',
    },
  })
  status = platform.providerStatus('pack#idle')
  assert.equal(status.state, 'failed')
  assert.equal(status.healthy, false)
  assert.equal(status.lastError.code, 'provider-failed')
  assert.deepEqual(platform.resolveFeatureProviders('hover', 1, 'fake'), [])
  platform.reportProviderHealth('pack#idle', { healthy: true })
  status = platform.providerStatus('pack#idle')
  assert.equal(status.state, 'ready')
  assert.equal(status.healthy, true)
  assert.equal(status.lastError, undefined)
  assert.deepEqual(platform.resolveFeatureProviders('hover', 1, 'fake'), ['pack#idle'])

  // 有效 feature 收窄
  platform.reportProviderHealth('pack#idle', {
    healthy: true,
    effectiveFeatures: [
      { id: 'hover', version: 1 },
      { id: 'definition', version: 1 },
    ],
  })
  assert.deepEqual(platform.providerStatus('pack#idle').effectiveFeatures, [
    { id: 'hover', version: 1 },
  ])

  // 空闲回收：未到期不回收
  assert.equal(platform.providerStatus('pack#idle').lastRequestAt, 1000)
  clock = 1050
  assert.deepEqual(await platform.reclaimIdle(), [])
  assert.equal(counts.deactivate, 0)
  // 到期 → deactivate + stopped
  clock = 1100
  assert.deepEqual(await platform.reclaimIdle(), ['pack#idle'])
  assert.equal(counts.deactivate, 1)
  assert.equal(platform.providerStatus('pack#idle').state, 'stopped')
  assert.equal(platform.providerStatus('pack#idle').healthy, true)

  // 停止后再次请求：激活缓存复用，不再调 activate，状态回到 ready
  clock = 1200
  const again = await platform.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'fake',
    request: hoverRequest(),
  })
  assert.equal(again.ok, true)
  assert.equal(counts.activate, 1)
  assert.equal(counts.handle, 2)
  assert.equal(platform.providerStatus('pack#idle').state, 'ready')
  assert.equal(platform.providerStatus('pack#idle').lastRequestAt, 1200)
})

test('reclaimIdle skips providers without timeout or activity, supports explicit now and failure', async () => {
  const platform = new LanguagePlatform({ now: () => 5000 })
  const register = (id, features, extra = {}, hooks = {}) => {
    const descriptor = makeFeatureDescriptor({ id, features, ...extra })
    platform.registerProvider({
      descriptor,
      implementation: makeImplementation(descriptor, { async handle() { return HOVER } }),
      ...(Object.keys(hooks).length > 0 ? { hooks } : {}),
    })
    return descriptor
  }
  const noIdle = register('pack#no-idle', ['hover'], { priority: 30 })
  const zero = register('pack#zero', ['definition'], {
    priority: 20,
    activation: { idleTimeoutMs: 0 },
  })
  const unused = register('pack#unused', ['references'], {
    priority: 10,
    activation: { idleTimeoutMs: 1 },
  })

  await platform.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'fake',
    request: hoverRequest(),
  })
  await platform.requestFeature({
    root: '/w',
    feature: 'definition',
    languageId: 'fake',
    request: hoverRequest(),
  })
  // 只回收有活动记录且到期的 ready provider；显式 now 覆盖 options.now
  const reclaimed = await platform.reclaimIdle(1_000_000)
  assert.deepEqual(reclaimed, [zero.id])
  assert.equal(platform.providerStatus(noIdle.id).state, 'ready')
  assert.equal(platform.providerStatus(unused.id).state, 'registered')
  assert.equal(platform.providerStatus(unused.id).lastRequestAt, undefined)

  // deactivate 失败不抛：记 lastError、标 failed、仍算作被回收
  const failing = register(
    'pack#failing',
    ['implementation'],
    { priority: 40, activation: { idleTimeoutMs: 10 } },
    {
      deactivate() {
        throw new Error('deactivate boom')
      },
    },
  )
  await platform.requestFeature({
    root: '/w',
    feature: 'implementation',
    languageId: 'fake',
    request: hoverRequest(),
  })
  assert.equal(platform.providerStatus(failing.id).state, 'ready')
  const reclaimedFail = await platform.reclaimIdle(5000 + 20)
  assert.deepEqual(reclaimedFail, [failing.id])
  const failingStatus = platform.providerStatus(failing.id)
  assert.equal(failingStatus.state, 'failed')
  assert.equal(failingStatus.healthy, false)
  assert.equal(failingStatus.lastError.code, 'provider-failed')
  assert.match(failingStatus.lastError.message, /deactivate boom/)

  // 未激活过的 provider 健康恢复 → registered
  const fresh = makeFeatureDescriptor({ id: 'pack#fresh', features: ['hover'] })
  platform.registerProvider({
    descriptor: fresh,
    implementation: makeImplementation(fresh, { async handle() { return HOVER } }),
  })
  platform.reportProviderHealth(fresh.id, { healthy: false })
  assert.equal(platform.providerStatus(fresh.id).state, 'failed')
  platform.reportProviderHealth(fresh.id, { healthy: true })
  assert.equal(platform.providerStatus(fresh.id).state, 'registered')
})

// ─────────────────────────────── 设置 ───────────────────────────────

test('settings: schema validation, layer merge, issues and no-schema fallback', () => {
  const platform = new LanguagePlatform()
  const descriptor = makeFeatureDescriptor({ id: 'pack#ns', features: ['hover'] })
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, { async handle() { return HOVER } }),
  })
  const schema = {
    type: 'object',
    properties: {
      indent: { type: 'number', default: 2 },
      mode: { type: 'string', enum: ['a', 'b'], default: 'a' },
      flags: { type: 'array', items: { type: 'string' }, default: ['x'] },
    },
    additionalProperties: false,
  }

  // 非法 schema 抛含 issues 的 Error
  assert.throws(
    () => platform.registerSettingsSchema(descriptor.id, { type: 'bogus' }),
    /type must be one of/,
  )
  assert.throws(
    () => platform.registerSettingsSchema(descriptor.id, { type: 'object', extra: true }),
    /unsupported schema keyword/,
  )
  assert.throws(
    () =>
      platform.registerProvider({
        descriptor: { ...descriptor, id: 'pack#bad-schema' },
        implementation: makeImplementation(descriptor, { async handle() { return HOVER } }),
        settingsSchema: { type: 'bogus' },
      }),
    /settings schema is invalid/,
  )
  assert.equal(platform.provider('pack#bad-schema'), undefined)

  platform.registerSettingsSchema(descriptor.id, schema)
  const initial = platform.settingsOf(descriptor.id)
  assert.deepEqual(initial.value, { indent: 2, mode: 'a', flags: ['x'] })
  assert.deepEqual(initial.issues, [])
  assert.deepEqual(initial.layers.defaults, { indent: 2, mode: 'a', flags: ['x'] })
  assert.deepEqual(initial.layers.global, {})
  assert.deepEqual(initial.layers.project, {})

  platform.setSettings(descriptor.id, 'global', { indent: 4, mode: 'b' })
  platform.setSettings(descriptor.id, 'project', { indent: 8 })
  const merged = platform.settingsOf(descriptor.id)
  assert.equal(merged.value.indent, 8)
  assert.equal(merged.value.mode, 'b')
  assert.deepEqual(merged.value.flags, ['x'])
  assert.deepEqual(merged.issues, [])
  assert.deepEqual(merged.layers.global, { indent: 4, mode: 'b' })
  assert.deepEqual(merged.layers.project, { indent: 8 })

  // 合并后校验失败 → issues 带路径
  platform.setSettings(descriptor.id, 'project', { indent: 'nope' })
  const invalid = platform.settingsOf(descriptor.id)
  assert.equal(invalid.issues.length, 1)
  assert.equal(invalid.issues[0].path, '$.indent')

  // 未知 provider
  assert.throws(
    () => platform.setSettings('pack#missing', 'global', { x: 1 }),
    /not registered/,
  )

  // provider 注册时携带的 settingsSchema 直接生效
  const withSchema = makeFeatureDescriptor({ id: 'pack#schema', features: ['hover'] })
  platform.registerProvider({
    descriptor: withSchema,
    implementation: makeImplementation(withSchema, { async handle() { return HOVER } }),
    settingsSchema: { type: 'object', properties: { level: { type: 'number', default: 3 } } },
  })
  platform.setSettings(withSchema.id, 'global', { level: 5 })
  assert.equal(platform.settingsOf(withSchema.id).value.level, 5)

  // 未注册 schema：只合并层、issues 为空、defaults = {}
  const plain = makeFeatureDescriptor({ id: 'pack#plain', features: ['hover'] })
  platform.registerProvider({
    descriptor: plain,
    implementation: makeImplementation(plain, { async handle() { return HOVER } }),
  })
  platform.setSettings(plain.id, 'global', { a: 1, nested: { x: 1 } })
  platform.setSettings(plain.id, 'project', { nested: { y: 2 } })
  const untyped = platform.settingsOf(plain.id)
  assert.deepEqual(untyped.value, { a: 1, nested: { x: 1, y: 2 } })
  assert.deepEqual(untyped.issues, [])
  assert.deepEqual(untyped.layers.defaults, {})
  assert.deepEqual(platform.settingsOf('pack#missing').value, {})
  assert.deepEqual(platform.settingsOf('pack#missing').issues, [])
})

// ─────────────────────────── manifest / 对账 ───────────────────────────

test('manifest registration validates with ProviderError with ids and unregisters idempotently', () => {
  const platform = new LanguagePlatform()
  const manifest = {
    schemaVersion: 1,
    minPlatformVersion: '2.0.0',
    id: 'pkg',
    name: 'Pkg',
    languages: [{ id: 'fake', name: 'Fake', extensions: ['.fake'] }],
    providers: [
      {
        id: 'ns',
        role: 'native-semantic',
        scope: 'language',
        languages: ['fake'],
        features: [{ id: 'hover', version: 1 }],
      },
    ],
  }
  const off = platform.registerManifest(manifest)
  assert.equal(platform.manifestOf('pkg'), manifest)
  assert.throws(() => platform.registerManifest(manifest), /already registered/)

  // 非法 manifest → ProviderError(domain=manifest, code=manifest-invalid, message 汇总 issues)
  assert.throws(
    () => platform.registerManifest({ schemaVersion: 2, minPlatformVersion: '2.0.0', id: 'bad' }),
    (error) => {
      assert.equal(error.name, 'ProviderError')
      assert.equal(error.failure.domain, 'manifest')
      assert.equal(error.failure.code, 'manifest-invalid')
      assert.match(error.failure.message, /schemaVersion/)
      return true
    },
  )
  assert.equal(platform.manifestOf('bad'), undefined)

  off()
  off()
  assert.equal(platform.manifestOf('pkg'), undefined)
  const offAgain = platform.registerManifest(manifest)
  off() // 旧闭包不影响新注册
  assert.equal(platform.manifestOf('pkg'), manifest)
  offAgain()
  assert.equal(platform.manifestOf('pkg'), undefined)
})

test('reconcile compares manifest languages/providers with runtime registrations of the same pack', () => {
  const platform = new LanguagePlatform()
  assert.deepEqual(platform.reconcile('nope'), {
    ok: false,
    issues: [
      {
        path: '',
        code: 'missing-manifest',
        message: platform.reconcile('nope').issues[0].message,
      },
    ],
  })
  assert.match(platform.reconcile('nope').issues[0].message, /nope/)

  const manifest = {
    schemaVersion: 1,
    minPlatformVersion: '2.0.0',
    id: 'pkg',
    languages: [{ id: 'fake', name: 'Fake', extensions: ['.fake'] }],
    providers: [
      {
        id: 'ns',
        role: 'native-semantic',
        scope: 'language',
        languages: ['fake'],
        features: [{ id: 'hover', version: 1 }],
      },
    ],
  }
  platform.registerManifest(manifest)
  const offLang = platform.registerLanguage(makeLanguage({ id: 'fake', extensions: ['.fake'] }), {
    packId: 'pkg',
  })
  const descriptor = makeFeatureDescriptor({ id: 'pkg#ns', features: ['hover'] })
  const offProvider = platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, { async handle() { return HOVER } }),
  })
  assert.deepEqual(platform.reconcile('pkg'), { ok: true, issues: [] })

  offProvider()
  let issues = platform.reconcile('pkg').issues
  assert.ok(issues.some((issue) => issue.code === 'missing-runtime-provider'))
  assert.equal(platform.reconcile('pkg').ok, false)

  // 注册 manifest 之外的 provider / 语言 → unknown-runtime-*
  const extra = makeFeatureDescriptor({ id: 'pkg#extra', features: ['hover'] })
  const offExtra = platform.registerProvider({
    descriptor: extra,
    implementation: makeImplementation(extra, { async handle() { return HOVER } }),
  })
  const offExtraLang = platform.registerLanguage(
    makeLanguage({ id: 'extra', extensions: ['.extra'] }),
    { packId: 'pkg' },
  )
  issues = platform.reconcile('pkg').issues
  assert.ok(issues.some((issue) => issue.code === 'unknown-runtime-provider'))
  assert.ok(issues.some((issue) => issue.code === 'unknown-runtime-language'))
  offExtra()
  offExtraLang()
  offLang()
  issues = platform.reconcile('pkg').issues
  assert.ok(issues.some((issue) => issue.code === 'missing-runtime-language'))

  // 其它 pack 的注册不参与本 pack 对账
  const offOther = platform.registerProvider({
    descriptor: makeFeatureDescriptor({ id: 'other#ns', features: ['hover'] }),
    implementation: makeImplementation(
      makeFeatureDescriptor({ id: 'other#ns', features: ['hover'] }),
      { async handle() { return HOVER } },
    ),
  })
  assert.equal(platform.reconcile('pkg').issues.some((issue) => issue.code === 'unknown-runtime-provider'), false)
  offOther()

  // role 不匹配
  const mismatch = new LanguagePlatform()
  mismatch.registerManifest(manifest)
  mismatch.registerLanguage(makeLanguage({ id: 'fake', extensions: ['.fake'] }), { packId: 'pkg' })
  const wrong = makeFeatureDescriptor({
    id: 'pkg#ns',
    role: 'language-server',
    features: ['hover'],
  })
  mismatch.registerProvider({
    descriptor: wrong,
    implementation: makeImplementation(wrong, { async resolveServer() { return undefined } }),
  })
  const mismatchIssues = mismatch.reconcile('pkg').issues
  assert.ok(mismatchIssues.some((issue) => issue.code === 'provider-role-mismatch'))
})

// ─────────────────────────── 权限端口 ───────────────────────────

test('portsFor grants only the ports permitted by the manifest for that provider', () => {
  const ports = fakePorts()
  const platform = new LanguagePlatform({ ports })
  platform.registerManifest({
    schemaVersion: 1,
    minPlatformVersion: '2.0.0',
    id: 'perm',
    permissions: ['project.read', 'process.exec'],
  })
  const ns = makeFeatureDescriptor({ id: 'perm#ns', features: ['hover'] })
  platform.registerProvider({
    descriptor: ns,
    implementation: makeImplementation(ns, { async handle() { return HOVER } }),
  })
  const granted = platform.portsFor(ns.id)
  assert.equal(granted.workspace, ports.workspace)
  assert.equal(granted.execution, ports.execution)
  assert.equal('external' in granted, false)
  assert.equal('network' in granted, false)
  assert.deepEqual(Object.keys(granted).sort(), ['execution', 'workspace'])

  // 显式 permissions 覆盖 manifest 默认
  const net = makeFeatureDescriptor({ id: 'perm#net', features: ['hover'] })
  platform.registerProvider({
    descriptor: net,
    implementation: makeImplementation(net, { async handle() { return HOVER } }),
    permissions: ['network'],
  })
  const netPorts = platform.portsFor(net.id)
  assert.equal(netPorts.network, ports.network)
  assert.deepEqual(Object.keys(netPorts), ['network'])

  // 没有权限（无 manifest / 显式 []）→ 没有任何端口
  const fresh = new LanguagePlatform({ ports })
  const bare = makeFeatureDescriptor({ id: 'bare#ns', features: ['hover'] })
  fresh.registerProvider({
    descriptor: bare,
    implementation: makeImplementation(bare, { async handle() { return HOVER } }),
  })
  assert.deepEqual(fresh.portsFor(bare.id), {})

  // 宿主没有提供的端口不会出现
  const partial = new LanguagePlatform({ ports: { workspace: ports.workspace } })
  partial.registerManifest({
    schemaVersion: 1,
    minPlatformVersion: '2.0.0',
    id: 'perm',
    permissions: ['project.read', 'process.exec'],
  })
  const partialProvider = makeFeatureDescriptor({ id: 'perm#ns', features: ['hover'] })
  partial.registerProvider({
    descriptor: partialProvider,
    implementation: makeImplementation(partialProvider, { async handle() { return HOVER } }),
  })
  assert.deepEqual(Object.keys(partial.portsFor(partialProvider.id)), ['workspace'])

  // 显式空权限
  const empty = makeFeatureDescriptor({ id: 'perm#empty', features: ['hover'] })
  platform.registerProvider({
    descriptor: empty,
    implementation: makeImplementation(empty, { async handle() { return HOVER } }),
    permissions: [],
  })
  assert.deepEqual(platform.portsFor(empty.id), {})
  assert.deepEqual(platform.portsFor('perm#missing'), {})
})

// ─────────────────────────── dispose / Cordis 入口 ───────────────────────────

test('dispose clears all internal state and does not throw', async () => {
  const platform = new LanguagePlatform()
  platform.registerManifest({
    schemaVersion: 1,
    minPlatformVersion: '2.0.0',
    id: 'pkg',
    permissions: ['project.read'],
  })
  platform.registerLanguage(makeLanguage({ id: 'fake', extensions: ['.fake'] }), { packId: 'pkg' })
  const descriptor = makeFeatureDescriptor({ id: 'pkg#ns', features: ['hover'] })
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, { async handle() { return HOVER } }),
  })
  platform.setSettings(descriptor.id, 'global', { a: 1 })
  platform.setUserOrder('fake', [descriptor.id])
  platform.setOptInEnabled(descriptor.id, true)
  platform.setDefaultDebugAdapter('fake', 'process', descriptor.id)

  platform.dispose()
  platform.dispose()
  assert.deepEqual(platform.languages(), [])
  assert.equal(platform.language('fake'), undefined)
  assert.deepEqual(platform.providers(), [])
  assert.equal(platform.provider(descriptor.id), undefined)
  assert.equal(platform.providerStatus(descriptor.id), undefined)
  assert.deepEqual(platform.logTailOf(descriptor.id), [])
  assert.equal(platform.manifestOf('pkg'), undefined)
  const result = await platform.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'fake',
    request: hoverRequest(),
  })
  assert.equal(result.ok, false)
  assert.equal(result.failure.code, 'unsupported')
})

test('Cordis entry provides devtoolsLanguagePlatform via ctx.effect/ctx.provide', () => {
  assert.equal(pluginEntry.name, 'dsh-ide-languages')
  assert.equal(pluginEntry.LanguagePlatform, LanguagePlatform)
  assert.equal(hostIndex.LanguagePlatform, LanguagePlatform)
  assert.equal(typeof pluginEntry.apply, 'function')

  const provided = new Map()
  const labels = []
  const ctx = {
    effect(fn, label) {
      labels.push(label)
      return fn()
    },
    provide(key, value) {
      provided.set(key, value)
      return () => provided.delete(key)
    },
  }
  pluginEntry.apply(ctx)
  const platform = provided.get('devtoolsLanguagePlatform')
  assert.ok(platform instanceof LanguagePlatform)
  // 默认 10 分钟空闲回收：Host 必须把阈值传给 LSP 引擎（否则会话永久常驻）。
  const engine = platform.languageServerHandler
  assert.ok(engine)
  assert.equal(engine.idleTimeoutMs, pluginEntry.LANGUAGE_SERVER_IDLE_TIMEOUT_MS)
  assert.equal(pluginEntry.LANGUAGE_SERVER_IDLE_TIMEOUT_MS, 10 * 60 * 1000)
  assert.equal(typeof platform.registerProvider, 'function')
  assert.equal(typeof platform.requestFeature, 'function')
  assert.equal(typeof provided.get('devtoolsKnowledge')?.docs, 'function')
  // W4：devtoolsRoleGateway 提供 + LSP 引擎卸载清理；Batch 1：devtoolsLanguageAgent 提供；
  // Batch 2：devtoolsBuildAgent 提供（共 6 个 effect）
  assert.equal(labels.length, 6)
  for (const label of labels) assert.match(label, /dsh-ide-languages/)
  assert.equal(typeof provided.get('devtoolsRoleGateway')?.runTemplates, 'function')
  assert.equal(typeof provided.get('devtoolsRoleGateway')?.testRun, 'function')
  assert.equal(typeof provided.get('devtoolsLanguageAgent')?.diagnostics, 'function')
  assert.equal(typeof provided.get('devtoolsLanguageAgent')?.listServers, 'function')
  assert.equal(typeof provided.get('devtoolsBuildAgent')?.modules, 'function')
  assert.equal(typeof provided.get('devtoolsBuildAgent')?.compile, 'function')
  // mock ctx 没有 get/inject：执行端口惰性不可用，但 apply 本身不能崩（上面已跑通）
  assert.equal(provided.has('devtoolsExecution'), false)
})
