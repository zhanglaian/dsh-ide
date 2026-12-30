/**
 * W4 宿主 Provider 设置端点测试。
 *
 * 覆盖：
 * - `LanguagePlatform.settingsSchemaOf`（registerProvider 携带 / registerSettingsSchema 注册 /
 *   先 schema 后 provider / 未知 id）；
 * - `SettingsEndpoint` 核心：列表投影（descriptor 元数据、状态、Schema、默认值、
 *   全局 / 项目层）、单个 provider 出错隔离、平台缺席；
 * - 写入校验：boolean/number/string/enum/array/nested/required、部分层合并、
 *   项目覆盖全局、空对象清除覆盖、未知属性、无 Schema provider 仍可列/设；
 * - 非法输入：未知 provider / 非法 layer / 非普通对象 / 过大 values / 外部抛错不写入；
 * - 真实 HTTP 往返与围栏（回环 Host、跨站、方法、content-type、坏 JSON、过大 body、
 *   卸载）；
 * - Cordis 入口接线：settings 路由并入既有 feature endpoints effect（不新增 effect），
 *   有 webServer 时 4 条路由、最小 mock ctx 的 effect 数（5 个）、卸载全部摘除。
 *
 * 默认导入 lead 统一编译的 `../lib/`；本地临时编译可用
 * `DSH_IDE_LANGUAGES_LIB=file:///.../src/ node --test test/settings-endpoint.test.mjs`。
 */
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import {
  makeFeatureDescriptor,
  makeImplementation,
  makeRoleDescriptor,
} from './host-helpers.mjs'

const libBase = (() => {
  const raw = process.env.DSH_IDE_LANGUAGES_LIB
  if (raw === undefined || raw === '') return new URL('../lib/', import.meta.url).href
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  return `${pathToFileURL(raw.endsWith('/') ? raw : `${raw}/`).href}`
})()

const { LanguagePlatform } = await import(`${libBase}host/kernel.js`)
const {
  SettingsEndpoint,
  registerSettingsRoutes,
  LANGUAGE_PROVIDERS_ROUTE,
  LANGUAGE_SETTINGS_ROUTE,
  MAX_PROVIDER_SETTINGS_VALUE_BYTES,
} = await import(`${libBase}host/settings-endpoint.js`)
const {
  LANGUAGE_SERVERS_ROUTE,
  LANGUAGE_SERVER_ACTION_ROUTE,
  LANGUAGE_SERVER_LOGS_ROUTE,
} = await import(`${libBase}host/server-status-endpoint.js`)
const {
  LANGUAGE_ARTIFACTS_ROUTE,
  LANGUAGE_ARTIFACT_INSTALL_ROUTE,
  LANGUAGE_ARTIFACT_CANCEL_ROUTE,
} = await import(`${libBase}host/artifact-endpoint.js`)
const { LANGUAGE_DOCUMENT_ROUTE } = await import(`${libBase}host/document-endpoint.js`)
const { LANGUAGE_AUTO_INSTALL_ROUTE } = await import(`${libBase}host/auto-install.js`)
const {
  LANGUAGE_FEATURE_ROUTE,
  LANGUAGE_EXECUTE_COMMAND_ROUTE,
  LANGUAGE_SERVER_OPERATION_ROUTE,
  LANGUAGE_WORKSPACE_EDIT_ROUTE,
  MAX_LANGUAGE_ENDPOINT_BODY_BYTES,
} = await import(`${libBase}host/remote.js`)
const pluginEntry = await import(`${libBase}index.js`)

// ───────────────────────────── 夹具 ─────────────────────────────

/** 覆盖全部支持类型的 Schema；`target` 必填且无默认值，用来验证合并后 required。 */
function richSchema() {
  return {
    type: 'object',
    required: ['target'],
    additionalProperties: false,
    properties: {
      target: { type: 'string', title: 'Target' },
      retries: { type: 'number', default: 3 },
      enabled: { type: 'boolean', default: true },
      mode: { type: 'string', enum: ['fast', 'full'], default: 'fast' },
      args: { type: 'array', items: { type: 'string' }, default: ['--quiet'] },
      nested: {
        type: 'object',
        properties: {
          depth: { type: 'number', default: 2 },
          label: { type: 'string' },
        },
      },
    },
  }
}

/** 建一个含 schema provider、无 schema 角色 provider 的平台。 */
function makePlatform() {
  const platform = new LanguagePlatform()
  const kit = makeFeatureDescriptor({
    id: 'pack#kit',
    role: 'formatter',
    features: ['formatting'],
    name: 'Kit Formatter',
    availability: 'auto',
    priority: 20,
  })
  const schema = richSchema()
  platform.registerProvider({
    descriptor: kit,
    packId: 'pack',
    implementation: makeImplementation(kit, {
      async format() {
        return []
      },
    }),
    settingsSchema: schema,
  })
  const plain = makeRoleDescriptor({
    id: 'pack#tool',
    role: 'toolchain',
    capabilities: ['resolve', 'inspect'],
    name: 'Plain Toolchain',
    scope: 'workspace',
    availability: 'optIn',
    priority: 5,
  })
  platform.registerProvider({
    descriptor: plain,
    implementation: makeImplementation(plain, {
      async resolve() {
        return {}
      },
    }),
  })
  return { platform, kit, plain, schema }
}

function endpointOf(platform) {
  return new SettingsEndpoint({ platform })
}

function startSettingsServer(t, endpoint) {
  const webServer = {
    host: '127.0.0.1',
    routes: new Map(),
    register(route) {
      this.routes.set(route.path, route)
      return () => {
        this.routes.delete(route.path)
      }
    },
  }
  const disposeRoutes = registerSettingsRoutes(webServer, endpoint)
  t.after(disposeRoutes)
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    const route = webServer.routes.get(pathname)
    if (route === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
      return
    }
    void Promise.resolve(route.handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  t.after(
    () =>
      new Promise((resolveClose) => {
        server.close(() => resolveClose())
      }),
  )
  return new Promise((resolveStart) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolveStart({ base: `http://127.0.0.1:${String(address.port)}`, webServer, disposeRoutes })
    })
  })
}

function statusWithHost(url, options, body) {
  return new Promise((resolveStatus, rejectRequest) => {
    const request = httpRequest(url, options, (response) => {
      response.resume()
      response.on('end', () => resolveStatus(response.statusCode))
    })
    request.on('error', rejectRequest)
    request.end(body)
  })
}

// ─────────────────────── 内核 settingsSchemaOf ───────────────────────

test('settingsSchemaOf：provider 携带 / registerSettingsSchema / 先 schema 后 provider / 未知 id', () => {
  const platform = new LanguagePlatform()
  const carrier = makeFeatureDescriptor({ id: 'pack#carrier', features: ['hover'] })
  const carrierSchema = { type: 'object', properties: { level: { type: 'number', default: 3 } } }
  platform.registerProvider({
    descriptor: carrier,
    implementation: makeImplementation(carrier, { async handle() {} }),
    settingsSchema: carrierSchema,
  })
  assert.equal(platform.settingsSchemaOf(carrier.id), carrierSchema)
  assert.equal(platform.settingsOf(carrier.id).value.level, 3)

  // 先 registerSettingsSchema 再 registerProvider（反序）
  const late = makeFeatureDescriptor({ id: 'pack#late', features: ['hover'] })
  const lateSchema = { type: 'object', properties: { flag: { type: 'boolean', default: true } } }
  platform.registerSettingsSchema(late.id, lateSchema)
  assert.equal(platform.settingsSchemaOf(late.id), lateSchema)
  platform.registerProvider({
    descriptor: late,
    implementation: makeImplementation(late, { async handle() {} }),
  })
  assert.equal(platform.settingsSchemaOf(late.id), lateSchema)
  assert.equal(platform.settingsOf(late.id).value.flag, true)

  // registerSettingsSchema 覆盖 provider 携带的 schema
  const laterSchema = { type: 'object', properties: { level: { type: 'string', default: 'x' } } }
  platform.registerSettingsSchema(carrier.id, laterSchema)
  assert.equal(platform.settingsSchemaOf(carrier.id), laterSchema)
  assert.equal(platform.settingsOf(carrier.id).value.level, 'x')

  // 无 schema / 未知 id
  const bare = makeFeatureDescriptor({ id: 'pack#bare', features: ['hover'] })
  platform.registerProvider({
    descriptor: bare,
    implementation: makeImplementation(bare, { async handle() {} }),
  })
  assert.equal(platform.settingsSchemaOf(bare.id), undefined)
  assert.equal(platform.settingsSchemaOf('pack#missing'), undefined)
})

// ───────────────────────────── 列表 ─────────────────────────────

test('列表：descriptor 元数据 / 状态 / Schema / 默认值 / 层；不暴露 implementation 与内部字段', () => {
  const { platform, kit, plain, schema } = makePlatform()
  const endpoint = endpointOf(platform)
  const result = endpoint.listProviders()
  assert.equal(result.ok, true)
  assert.deepEqual(
    result.providers.map((item) => item.providerId),
    [kit.id, plain.id],
  )

  const formatted = result.providers.find((item) => item.providerId === kit.id)
  assert.equal(formatted.role, 'formatter')
  assert.equal(formatted.name, 'Kit Formatter')
  assert.equal(formatted.scope, 'language')
  assert.deepEqual(formatted.languages, ['fake'])
  assert.equal(formatted.availability, 'auto')
  assert.equal(formatted.priority, 20)
  assert.deepEqual(formatted.features, [{ id: 'formatting', version: 1 }])
  assert.equal(formatted.capabilities, undefined)
  assert.deepEqual(formatted.status, { state: 'registered', healthy: true })
  assert.deepEqual(formatted.settingsSchema, schema)
  assert.deepEqual(formatted.settings.layers.defaults, {
    retries: 3,
    enabled: true,
    mode: 'fast',
    args: ['--quiet'],
    nested: { depth: 2 },
  })
  assert.deepEqual(formatted.settings.layers.global, {})
  assert.deepEqual(formatted.settings.layers.project, {})
  assert.equal(formatted.settings.value.retries, 3)
  assert.equal(formatted.settings.value.target, undefined)
  assert.ok(formatted.settings.issues.some((issue) => issue.path === '$.target'))
  // 不返回实现对象 / 日志 / 权限等内部面
  assert.equal(Object.hasOwn(formatted, 'implementation'), false)
  assert.equal(Object.hasOwn(formatted, 'logTail'), false)
  assert.equal(Object.hasOwn(formatted, 'permissions'), false)
  assert.equal(Object.hasOwn(formatted.status, 'logTail'), false)
  assert.equal(Object.hasOwn(formatted.status, 'requestCount'), false)

  const tool = result.providers.find((item) => item.providerId === plain.id)
  assert.equal(tool.role, 'toolchain')
  assert.equal(tool.name, 'Plain Toolchain')
  assert.equal(tool.scope, 'workspace')
  assert.equal(tool.availability, 'optIn')
  assert.equal(tool.priority, 5)
  assert.deepEqual(tool.capabilities, ['resolve', 'inspect'])
  assert.equal(tool.features, undefined)
  assert.equal(Object.hasOwn(tool, 'settingsSchema'), false)
  assert.deepEqual(tool.settings.value, {})
  assert.deepEqual(tool.settings.issues, [])
  assert.deepEqual(tool.settings.layers, { defaults: {}, global: {}, project: {} })

  // 修改返回的层对象不会改到内核状态（端点做了拷贝）
  formatted.settings.layers.global.injected = true
  assert.deepEqual(platform.settingsOf(kit.id).layers.global, {})
})

test('列表：单个 provider 的 status/settings 抛错不影响其它项（记 issue / empty settings）', () => {
  const good = makeFeatureDescriptor({ id: 'pack#good', features: ['hover'], name: 'Good' })
  const bad = makeFeatureDescriptor({ id: 'pack#bad', features: ['hover'], name: 'Bad' })
  const fakePlatform = {
    providers: () => [{ descriptor: good }, { descriptor: bad }],
    providerStatus(providerId) {
      if (providerId === bad.id) throw new Error('status exploded')
      return {
        providerId,
        state: 'ready',
        healthy: true,
        logTail: ['internal'],
        effectiveFeatures: [],
        effectiveCapabilities: [],
        requestCount: 3,
      }
    },
    settingsSchemaOf: () => ({ type: 'object', properties: { a: { type: 'number' } } }),
    settingsOf(providerId) {
      if (providerId === bad.id) throw new Error('settings exploded')
      return {
        value: { a: 1 },
        issues: [],
        layers: { defaults: { a: 1 }, global: {}, project: {} },
      }
    },
  }
  const result = new SettingsEndpoint({ platform: fakePlatform }).listProviders()
  assert.equal(result.ok, true)
  assert.equal(result.providers.length, 2)

  const goodView = result.providers.find((item) => item.providerId === good.id)
  assert.deepEqual(goodView.status, { state: 'ready', healthy: true })
  assert.deepEqual(goodView.settings.value, { a: 1 })

  const badView = result.providers.find((item) => item.providerId === bad.id)
  assert.deepEqual(badView.status, { state: 'failed', healthy: false, lastErrorCode: 'status-failed' })
  assert.deepEqual(badView.settings.value, {})
  assert.deepEqual(badView.settings.layers, { defaults: {}, global: {}, project: {} })
  assert.equal(badView.settings.issues.length, 2)
  assert.ok(badView.settings.issues.every((issue) => issue.path === '$'))
  assert.ok(badView.settings.issues.some((issue) => issue.message.includes('status exploded')))
  assert.ok(badView.settings.issues.some((issue) => issue.message.includes('settings exploded')))
})

test('列表/写入：平台缺席返回可读失败（不抛）', () => {
  const missing = new SettingsEndpoint()
  const listed = missing.listProviders()
  assert.equal(listed.ok, false)
  assert.match(listed.message, /language platform is not available/i)
  const written = missing.setSettings({ providerId: 'pack#kit', layer: 'global', values: {} })
  assert.equal(written.ok, false)
  assert.match(written.message, /language platform is not available/i)

  const throwing = new SettingsEndpoint({
    platform: () => {
      throw new Error('platform exploded')
    },
  })
  const thrown = throwing.listProviders()
  assert.equal(thrown.ok, false)
  assert.match(thrown.message, /platform exploded/)
})

// ───────────────────────────── 写入 ─────────────────────────────

test('写入：global 生效、project 部分覆盖并合并、空对象清除覆盖、合并结果校验', () => {
  const { platform, kit } = makePlatform()
  const endpoint = endpointOf(platform)

  // global 成功（target 由本次提供；nested 只给 depth）
  let result = endpoint.setSettings({
    providerId: kit.id,
    layer: 'global',
    values: { target: 'workspace', retries: 5, nested: { depth: 7 } },
  })
  assert.equal(result.ok, true)
  assert.equal(result.settings.value.target, 'workspace')
  assert.equal(result.settings.value.retries, 5)
  assert.equal(result.settings.value.enabled, true)
  assert.equal(result.settings.value.mode, 'fast')
  assert.deepEqual(result.settings.value.args, ['--quiet'])
  assert.deepEqual(result.settings.value.nested, { depth: 7 })
  assert.deepEqual(result.settings.layers.global, { target: 'workspace', retries: 5, nested: { depth: 7 } })
  assert.deepEqual(result.settings.layers.defaults.nested, { depth: 2 })
  assert.deepEqual(result.settings.layers.project, {})
  assert.deepEqual(result.settings.issues, [])
  assert.equal(platform.settingsOf(kit.id).value.retries, 5)

  // project 部分覆盖：只写 retries / nested.label；target 继承 global，nested.depth 继承 global
  result = endpoint.setSettings({
    providerId: kit.id,
    layer: 'project',
    values: { retries: 9, nested: { label: 'project' } },
  })
  assert.equal(result.ok, true)
  assert.equal(result.settings.value.retries, 9)
  assert.equal(result.settings.value.target, 'workspace')
  assert.equal(result.settings.value.enabled, true)
  assert.deepEqual(result.settings.value.nested, { depth: 7, label: 'project' })
  assert.deepEqual(result.settings.layers.project, { retries: 9, nested: { label: 'project' } })
  assert.deepEqual(result.settings.layers.global, { target: 'workspace', retries: 5, nested: { depth: 7 } })
  assert.deepEqual(result.settings.issues, [])

  // 项目层可设其他类型（boolean/enum/array）并覆盖默认
  result = endpoint.setSettings({
    providerId: kit.id,
    layer: 'project',
    values: { target: 'workspace', retries: 9, enabled: false, mode: 'full', args: ['-v', '-q'], nested: { label: 'project' } },
  })
  assert.equal(result.ok, true)
  assert.equal(result.settings.value.enabled, false)
  assert.equal(result.settings.value.mode, 'full')
  assert.deepEqual(result.settings.value.args, ['-v', '-q'])

  // 空对象清除项目覆盖 → 回落到 global
  result = endpoint.setSettings({ providerId: kit.id, layer: 'project', values: {} })
  assert.equal(result.ok, true)
  assert.deepEqual(result.settings.layers.project, {})
  assert.equal(result.settings.value.retries, 5)
  assert.equal(result.settings.value.enabled, true)
  assert.equal(result.settings.value.mode, 'fast')
  assert.equal(result.settings.value.target, 'workspace')
  assert.deepEqual(result.settings.value.nested, { depth: 7 })

  // global 清空后 required target 缺失 → 拒绝且不写入
  result = endpoint.setSettings({ providerId: kit.id, layer: 'global', values: {} })
  assert.equal(result.ok, false)
  assert.ok(result.issues.some((issue) => issue.path === '$.target' && /required/.test(issue.message)))
  assert.equal(platform.settingsOf(kit.id).value.target, 'workspace')
  assert.equal(platform.settingsOf(kit.id).layers.global.target, 'workspace')
})

test('写入：global 缺少 required 时被合并校验拒绝，不写入任何层', () => {
  const { platform, kit } = makePlatform()
  const endpoint = endpointOf(platform)
  const result = endpoint.setSettings({ providerId: kit.id, layer: 'global', values: { retries: 4 } })
  assert.equal(result.ok, false)
  assert.ok(result.issues.some((issue) => issue.path === '$.target'))
  assert.deepEqual(platform.settingsOf(kit.id).layers.global, {})
  assert.deepEqual(platform.settingsOf(kit.id).layers.project, {})
})

test('写入：非法值（类型/枚举/数组项/未知属性）返回 issues 且不写入', () => {
  const { platform, kit } = makePlatform()
  const endpoint = endpointOf(platform)
  const base = { target: 'workspace', retries: 5 }
  assert.equal(
    endpoint.setSettings({ providerId: kit.id, layer: 'global', values: base }).ok,
    true,
  )
  const before = JSON.stringify(platform.settingsOf(kit.id))

  const cases = [
    [{ ...base, retries: 'many' }, '$.retries'],
    [{ ...base, enabled: 'yes' }, '$.enabled'],
    [{ ...base, mode: 'turbo' }, '$.mode'],
    [{ ...base, args: ['ok', 7] }, '$.args[1]'],
    [{ ...base, nested: { depth: 'deep' } }, '$.nested.depth'],
    [{ ...base, nested: { label: 3 } }, '$.nested.label'],
    [{ ...base, unknown: true }, '$.unknown'],
  ]
  for (const [values, path] of cases) {
    const result = endpoint.setSettings({ providerId: kit.id, layer: 'project', values })
    assert.equal(result.ok, false, `values ${JSON.stringify(values)} 应被拒绝`)
    assert.ok(Array.isArray(result.issues), '校验失败必须返回 issues 数组')
    assert.ok(
      result.issues.some((issue) => issue.path === path),
      `issues 应包含路径 ${path}，实际 ${JSON.stringify(result.issues)}`,
    )
    assert.equal(JSON.stringify(platform.settingsOf(kit.id)), before, '失败后设置不得变化')
  }
  // 顶层 required 缺失
  const missing = endpoint.setSettings({ providerId: kit.id, layer: 'project', values: { retries: 6 } })
  assert.equal(missing.ok, true, 'project 层只写 retries 时 target 继承 global，应合法')
  // project 写入不会破坏 global
  assert.equal(platform.settingsOf(kit.id).layers.global.target, 'workspace')
  assert.equal(platform.settingsOf(kit.id).value.retries, 6)
})

test('写入：无 schema provider 仍可列/设来源层（原样合并、issues 为空）', () => {
  const { platform, plain } = makePlatform()
  const endpoint = endpointOf(platform)
  let result = endpoint.setSettings({
    providerId: plain.id,
    layer: 'global',
    values: { cache: true, nested: { x: 1 } },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.settings.value, { cache: true, nested: { x: 1 } })
  assert.deepEqual(result.settings.layers.defaults, {})
  assert.deepEqual(result.settings.issues, [])

  result = endpoint.setSettings({
    providerId: plain.id,
    layer: 'project',
    values: { nested: { y: 2 } },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.settings.value, { cache: true, nested: { x: 1, y: 2 } })
  assert.deepEqual(result.settings.issues, [])

  const cleared = endpoint.setSettings({ providerId: plain.id, layer: 'project', values: {} })
  assert.equal(cleared.ok, true)
  assert.deepEqual(cleared.settings.value, { cache: true, nested: { x: 1 } })
  assert.deepEqual(cleared.settings.layers.project, {})
})

test('写入：项目层显式空串覆盖全局手动路径（binary.path/jdkPath/typescriptPath），再编辑与清除覆盖语义', () => {
  const platform = new LanguagePlatform()
  const descriptor = makeFeatureDescriptor({
    id: 'pack#pathkit',
    role: 'formatter',
    features: ['formatting'],
    name: 'Path Kit',
    availability: 'auto',
    priority: 10,
  })
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      binary: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', default: '' },
          arguments: { type: 'array', items: { type: 'string' }, default: [] },
        },
      },
      jdkPath: { type: 'string', default: '' },
      typescriptPath: { type: 'string', default: '' },
    },
  }
  platform.registerProvider({
    descriptor,
    packId: 'pack',
    implementation: makeImplementation(descriptor, {
      async format() {
        return []
      },
    }),
    settingsSchema: schema,
  })
  const endpoint = new SettingsEndpoint({ platform, projectRoot: '/ws/auto' })

  // 全局手动路径。
  let result = endpoint.setSettings({
    providerId: descriptor.id,
    layer: 'global',
    values: {
      binary: { path: '/global/server', arguments: ['--global'] },
      jdkPath: '/global/jdk',
      typescriptPath: '/global/sdk',
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.settings.value.binary.path, '/global/server')

  // 项目层显式空串：覆盖全局手动值并回到自动（空），不破坏兄弟字段 / 全局层。
  result = endpoint.setSettings({
    providerId: descriptor.id,
    layer: 'project',
    values: { binary: { path: '' }, jdkPath: '', typescriptPath: '' },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.settings.issues, [])
  assert.deepEqual(result.settings.value, {
    binary: { path: '', arguments: ['--global'] },
    jdkPath: '',
    typescriptPath: '',
  })
  assert.deepEqual(result.settings.layers.project, {
    binary: { path: '' },
    jdkPath: '',
    typescriptPath: '',
  })
  assert.deepEqual(result.settings.layers.defaults, {
    binary: { path: '', arguments: [] },
    jdkPath: '',
    typescriptPath: '',
  })
  assert.equal(result.settings.layers.global.binary.path, '/global/server')
  assert.equal(result.settings.layers.global.jdkPath, '/global/jdk')
  assert.equal(result.settings.layers.global.typescriptPath, '/global/sdk')
  // 真实内核按 root 解析的生效值也不带全局手动路径。
  const resolved = platform.settingsOf(descriptor.id, '/ws/auto')
  assert.equal(resolved.value.binary.path, '')
  assert.equal(resolved.value.jdkPath, '')
  assert.equal(resolved.value.typescriptPath, '')
  assert.deepEqual(resolved.issues, [])

  // 只重置一个字段：其它字段仍继承全局。
  result = endpoint.setSettings({
    providerId: descriptor.id,
    layer: 'project',
    values: { binary: { path: '' } },
  })
  assert.equal(result.ok, true)
  assert.equal(result.settings.value.binary.path, '')
  assert.equal(result.settings.value.jdkPath, '/global/jdk')
  assert.equal(result.settings.value.typescriptPath, '/global/sdk')

  // 再编辑为自定义项目路径并回填。
  result = endpoint.setSettings({
    providerId: descriptor.id,
    layer: 'project',
    values: { binary: { path: '/project/server' }, jdkPath: '/project/jdk', typescriptPath: '/project/sdk' },
  })
  assert.equal(result.ok, true)
  assert.equal(result.settings.value.binary.path, '/project/server')
  assert.equal(result.settings.value.jdkPath, '/project/jdk')
  assert.equal(result.settings.value.typescriptPath, '/project/sdk')
  assert.deepEqual(result.settings.layers.project, {
    binary: { path: '/project/server' },
    jdkPath: '/project/jdk',
    typescriptPath: '/project/sdk',
  })

  // 清除项目覆盖（空对象）才回退继承全局；显式空串与清除覆盖语义不同。
  result = endpoint.setSettings({ providerId: descriptor.id, layer: 'project', values: {} })
  assert.equal(result.ok, true)
  assert.deepEqual(result.settings.layers.project, {})
  assert.equal(result.settings.value.binary.path, '/global/server')
  assert.equal(result.settings.value.jdkPath, '/global/jdk')
  assert.equal(result.settings.value.typescriptPath, '/global/sdk')
})

test('写入：未知 provider / 非法 layer / 非法 values / 过大 values 都返回可读失败且不写入', () => {
  const { platform, kit } = makePlatform()
  const endpoint = endpointOf(platform)
  const before = JSON.stringify(platform.settingsOf(kit.id))

  const unknown = endpoint.setSettings({ providerId: 'pack#missing', layer: 'global', values: {} })
  assert.equal(unknown.ok, false)
  assert.match(unknown.message, /not registered/)

  for (const layer of ['workspace', 'GLOBAL', '', undefined, 1]) {
    const result = endpoint.setSettings({ providerId: kit.id, layer, values: {} })
    assert.equal(result.ok, false)
    assert.match(result.message, /layer must be/)
  }

  for (const values of [[], null, 'x', 3, undefined, new Date()]) {
    const result = endpoint.setSettings({ providerId: kit.id, layer: 'global', values })
    assert.equal(result.ok, false)
    assert.match(result.message, /plain JSON object/)
  }

  for (const input of [null, [], 'x', { providerId: '', layer: 'global', values: {} }, { layer: 'global', values: {} }]) {
    const result = endpoint.setSettings(input)
    assert.equal(result.ok, false)
    assert.equal(typeof result.message, 'string')
  }

  const huge = endpoint.setSettings({
    providerId: kit.id,
    layer: 'global',
    values: { target: 'workspace', pad: 'x'.repeat(MAX_PROVIDER_SETTINGS_VALUE_BYTES + 16) },
  })
  assert.equal(huge.ok, false)
  assert.match(huge.message, /byte limit/)

  assert.equal(JSON.stringify(platform.settingsOf(kit.id)), before)

  // 平台 setSettings 抛错 → 可读失败（不写入 / 不抛）
  const throwing = new SettingsEndpoint({
    platform: {
      providers: () => [{ descriptor: kit }],
      provider: () => ({ descriptor: kit }),
      providerStatus: () => ({ providerId: kit.id, state: 'registered', healthy: true }),
      settingsSchemaOf: () => undefined,
      settingsOf: () => ({ value: {}, issues: [], layers: { defaults: {}, global: {}, project: {} } }),
      setSettings: () => {
        throw new Error('disk full')
      },
    },
  })
  const failed = throwing.setSettings({ providerId: kit.id, layer: 'global', values: { a: 1 } })
  assert.equal(failed.ok, false)
  assert.match(failed.message, /disk full/)
})

// ───────────────────────────── HTTP 层 ─────────────────────────────

test('HTTP：GET providers / POST settings 真实往返，非法值返回 200 + issues 且不写入', async (t) => {
  const { platform, kit } = makePlatform()
  const endpoint = endpointOf(platform)
  const { base } = await startSettingsServer(t, endpoint)

  const listResponse = await fetch(`${base}${LANGUAGE_PROVIDERS_ROUTE}`, {
    credentials: 'same-origin',
    cache: 'no-store',
  })
  assert.equal(listResponse.status, 200)
  assert.match(listResponse.headers.get('content-type') ?? '', /application\/json/)
  assert.equal(listResponse.headers.get('cache-control'), 'no-store')
  assert.equal(listResponse.headers.get('x-content-type-options'), 'nosniff')
  const listJson = await listResponse.json()
  assert.equal(listJson.ok, true)
  assert.equal(listJson.providers.length, 2)
  assert.equal(listJson.providers.find((item) => item.providerId === kit.id).name, 'Kit Formatter')

  const save = async (body) => {
    const response = await fetch(`${base}${LANGUAGE_SETTINGS_ROUTE}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
    })
    return { status: response.status, json: await response.json() }
  }

  // 成功：global
  const saved = await save({
    providerId: kit.id,
    layer: 'global',
    values: { target: 'workspace', retries: 4 },
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.ok, true)
  assert.equal(saved.json.settings.value.target, 'workspace')
  assert.equal(saved.json.settings.value.retries, 4)
  assert.deepEqual(saved.json.settings.issues, [])
  assert.equal(platform.settingsOf(kit.id).value.retries, 4)

  // 成功：project 覆盖合并
  const overridden = await save({
    providerId: kit.id,
    layer: 'project',
    values: { retries: 8 },
  })
  assert.equal(overridden.status, 200)
  assert.equal(overridden.json.ok, true)
  assert.equal(overridden.json.settings.value.retries, 8)
  assert.equal(overridden.json.settings.value.target, 'workspace')
  assert.deepEqual(overridden.json.settings.layers.project, { retries: 8 })

  // 非法值 → 200 + { ok:false, issues }，不写入
  const invalid = await save({ providerId: kit.id, layer: 'project', values: { retries: 'nope' } })
  assert.equal(invalid.status, 200)
  assert.equal(invalid.json.ok, false)
  assert.ok(invalid.json.issues.some((issue) => issue.path === '$.retries'))
  assert.equal(platform.settingsOf(kit.id).value.retries, 8)
  assert.deepEqual(platform.settingsOf(kit.id).layers.project, { retries: 8 })

  // 未知 provider → 200 + { ok:false, message }
  const unknown = await save({ providerId: 'pack#missing', layer: 'global', values: {} })
  assert.equal(unknown.status, 200)
  assert.equal(unknown.json.ok, false)
  assert.match(unknown.json.message, /not registered/)

  // 非法 layer → 200 + { ok:false, message }
  const badLayer = await save({ providerId: kit.id, layer: 'workspace', values: {} })
  assert.equal(badLayer.status, 200)
  assert.equal(badLayer.json.ok, false)
  assert.match(badLayer.json.message, /layer must be/)

  // 清空项目覆盖
  const cleared = await save({ providerId: kit.id, layer: 'project', values: {} })
  assert.equal(cleared.status, 200)
  assert.equal(cleared.json.ok, true)
  assert.deepEqual(cleared.json.settings.layers.project, {})
  assert.equal(cleared.json.settings.value.retries, 4)

  // 列表反映写入后的设置
  const afterList = await (await fetch(`${base}${LANGUAGE_PROVIDERS_ROUTE}`)).json()
  const afterKit = afterList.providers.find((item) => item.providerId === kit.id)
  assert.deepEqual(afterKit.settings.layers.global, { target: 'workspace', retries: 4 })
  assert.deepEqual(afterKit.settings.layers.project, {})
  assert.deepEqual(afterKit.settings.issues, [])
})

test('HTTP：多根白名单下 GET ?root= 与 POST body.root 按根切换 project 层，未授权根可读拒绝', async (t) => {
  const { platform, kit } = makePlatform()
  const endpoint = new SettingsEndpoint({
    platform,
    projectRoot: '/ws/a',
    allowedRoots: () => ['/ws/a', '/ws/b'],
  })
  const { base } = await startSettingsServer(t, endpoint)
  const save = async (body) => {
    const response = await fetch(`${base}${LANGUAGE_SETTINGS_ROUTE}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
    })
    return { status: response.status, json: await response.json() }
  }
  const list = async (root) =>
    (await fetch(`${base}${LANGUAGE_PROVIDERS_ROUTE}?root=${encodeURIComponent(root)}`, {
      credentials: 'same-origin',
      cache: 'no-store',
    })).json()

  const savedA = await save({
    providerId: kit.id,
    layer: 'project',
    values: { target: 'a', retries: 1 },
    root: '/ws/a',
  })
  assert.equal(savedA.status, 200)
  assert.equal(savedA.json.ok, true)
  assert.equal(savedA.json.settings.value.target, 'a')

  const savedB = await save({
    providerId: kit.id,
    layer: 'project',
    values: { target: 'b', retries: 2 },
    root: '/ws/b',
    sessionId: 'session-b',
  })
  assert.equal(savedB.status, 200)
  assert.equal(savedB.json.ok, true)
  assert.equal(savedB.json.settings.value.target, 'b')

  const listA = await list('/ws/a')
  assert.equal(listA.ok, true)
  assert.deepEqual(
    listA.providers.find((item) => item.providerId === kit.id).settings.layers.project,
    { target: 'a', retries: 1 },
  )
  const listB = await list('/ws/b')
  assert.equal(listB.ok, true)
  assert.deepEqual(
    listB.providers.find((item) => item.providerId === kit.id).settings.layers.project,
    { target: 'b', retries: 2 },
  )

  const badList = await list('/ws/c')
  assert.equal(badList.ok, false)
  assert.match(badList.message, /not an allowed workspace/)
  const badSave = await save({
    providerId: kit.id,
    layer: 'project',
    values: { target: 'c' },
    root: '/ws/c',
  })
  assert.equal(badSave.status, 200)
  assert.equal(badSave.json.ok, false)
  assert.match(badSave.json.message, /not an allowed workspace/)
  endpoint.dispose()
})

test('HTTP 围栏：回环 Host / 跨站 / 方法 / content-type / 坏 JSON / 过大 body / 卸载', async (t) => {
  const { platform, kit } = makePlatform()
  const endpoint = endpointOf(platform)
  const { base, webServer, disposeRoutes } = await startSettingsServer(t, endpoint)

  const post = (path, init = {}) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      ...init,
    })

  // 回环 Host 围栏（DNS rebinding）：GET providers 与 POST settings 都挡
  assert.equal(
    await statusWithHost(
      `${base}${LANGUAGE_PROVIDERS_ROUTE}`,
      { headers: { host: 'evil.example' } },
    ),
    403,
  )
  assert.equal(
    await statusWithHost(
      `${base}${LANGUAGE_SETTINGS_ROUTE}`,
      { method: 'POST', headers: { host: 'evil.example', 'content-type': 'application/json' } },
      '{}',
    ),
    403,
  )
  // 非回环但显式 Host 也不行
  assert.equal(
    await statusWithHost(`${base}${LANGUAGE_PROVIDERS_ROUTE}`, { headers: { host: '192.168.1.10' } }),
    403,
  )

  // 跨站
  assert.equal(
    (await fetch(`${base}${LANGUAGE_PROVIDERS_ROUTE}`, { headers: { 'sec-fetch-site': 'cross-site' } })).status,
    403,
  )
  assert.equal(
    (await post(LANGUAGE_SETTINGS_ROUTE, { headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' } })).status,
    403,
  )

  // Origin 头：外部源 / null 拒绝；回环源放行（GET 与 POST）
  assert.equal(
    await statusWithHost(`${base}${LANGUAGE_PROVIDERS_ROUTE}`, { headers: { origin: 'https://evil.example' } }),
    403,
  )
  assert.equal(
    await statusWithHost(`${base}${LANGUAGE_PROVIDERS_ROUTE}`, { headers: { origin: 'null' } }),
    403,
  )
  assert.equal(
    await statusWithHost(
      `${base}${LANGUAGE_SETTINGS_ROUTE}`,
      { method: 'POST', headers: { origin: 'http://evil.example', 'content-type': 'application/json' } },
      '{}',
    ),
    403,
  )
  assert.equal(
    await statusWithHost(`${base}${LANGUAGE_PROVIDERS_ROUTE}`, { headers: { origin: 'http://127.0.0.1:9' } }),
    200,
  )
  assert.equal(
    await statusWithHost(
      `${base}${LANGUAGE_SETTINGS_ROUTE}`,
      { method: 'POST', headers: { origin: 'http://localhost:9', 'content-type': 'application/json' } },
      JSON.stringify({ providerId: kit.id, layer: 'global', values: { target: 'workspace' } }),
    ),
    200,
  )

  // 方法：GET 只给列表，POST 只给设置
  assert.equal((await fetch(`${base}${LANGUAGE_SETTINGS_ROUTE}`)).status, 405)
  assert.equal(
    (await fetch(`${base}${LANGUAGE_PROVIDERS_ROUTE}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status,
    405,
  )

  // content-type 必须是 application/json
  assert.equal(
    (await fetch(`${base}${LANGUAGE_SETTINGS_ROUTE}`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })).status,
    415,
  )

  // 坏 JSON / 空 body / 非对象 JSON
  assert.equal((await post(LANGUAGE_SETTINGS_ROUTE, { body: '{bad' })).status, 400)
  assert.equal((await post(LANGUAGE_SETTINGS_ROUTE, { body: '' })).status, 400)
  assert.equal((await post(LANGUAGE_SETTINGS_ROUTE, { body: '[]' })).status, 400)
  assert.equal((await post(LANGUAGE_SETTINGS_ROUTE, { body: '"x"' })).status, 400)

  // 过大 body → 413
  const huge = await post(LANGUAGE_SETTINGS_ROUTE, {
    body: JSON.stringify({
      providerId: kit.id,
      layer: 'global',
      values: { target: 'workspace', pad: 'x'.repeat(MAX_LANGUAGE_ENDPOINT_BODY_BYTES + 1024) },
    }),
  })
  assert.equal(huge.status, 413)
  const hugeJson = await huge.json()
  assert.equal(hugeJson.ok, false)
  assert.match(hugeJson.error, /too large/)

  // 卸载后两条路由都消失（不留指向已销毁端点的 handler）
  disposeRoutes()
  assert.deepEqual([...webServer.routes.keys()], [])
  assert.equal((await fetch(`${base}${LANGUAGE_PROVIDERS_ROUTE}`)).status, 404)
  assert.equal((await fetch(`${base}${LANGUAGE_SETTINGS_ROUTE}`, { method: 'POST' })).status, 404)
  endpoint.dispose()
})

// ───────────────────────────── 插件接线 ─────────────────────────────

test('Cordis apply：settings / server 状态 / 产物 / 文档 / auto-install / execute-command / server-operation 路由并入既有 feature endpoints effect；卸载摘除全部 14 条路由', async () => {
  const routes = new Map()
  const labels = []
  const provided = new Map()
  const teardowns = []
  const webServer = {
    host: '127.0.0.1',
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
  const ctx = {
    get(name) {
      if (name === 'webServer') return webServer
      if (name === 'devtoolsLanguagePlatform') return provided.get('devtoolsLanguagePlatform')
      return undefined
    },
    effect(fn, label) {
      labels.push(label)
      const teardown = fn()
      if (typeof teardown === 'function') teardowns.push(teardown)
      return teardown
    },
    provide(key, value) {
      provided.set(key, value)
      return () => provided.delete(key)
    },
  }
  pluginEntry.apply(ctx)
  // 6 个既有（含 Batch 1 devtoolsLanguageAgent 与 Batch 2 devtoolsBuildAgent 提供）+ 1 个合并了 feature + settings 路由的 effect
  assert.equal(labels.length, 7, '6 个既有 effect + feature/settings endpoints')
  assert.equal(labels.filter((label) => label === 'dsh-ide-languages: feature endpoints').length, 1)
  assert.deepEqual(
    [...routes.keys()].sort(),
    [
      LANGUAGE_FEATURE_ROUTE,
      LANGUAGE_EXECUTE_COMMAND_ROUTE,
      LANGUAGE_SERVER_OPERATION_ROUTE,
      LANGUAGE_PROVIDERS_ROUTE,
      LANGUAGE_SETTINGS_ROUTE,
      LANGUAGE_WORKSPACE_EDIT_ROUTE,
      LANGUAGE_SERVERS_ROUTE,
      LANGUAGE_SERVER_ACTION_ROUTE,
      LANGUAGE_SERVER_LOGS_ROUTE,
      LANGUAGE_ARTIFACTS_ROUTE,
      LANGUAGE_ARTIFACT_INSTALL_ROUTE,
      LANGUAGE_ARTIFACT_CANCEL_ROUTE,
      LANGUAGE_DOCUMENT_ROUTE,
      LANGUAGE_AUTO_INSTALL_ROUTE,
    ].sort(),
  )
  for (const key of ['devtoolsLanguagePlatform', 'devtoolsKnowledge', 'devtoolsRoleGateway', 'devtoolsLanguageAgent', 'devtoolsBuildAgent']) {
    assert.ok(provided.has(key), `缺少服务 ${key}`)
  }

  // 路由能读到插件提供的平台：向 apply 暴出的平台注册 provider 后，经已注册路由的端点逻辑可见
  const platform = provided.get('devtoolsLanguagePlatform')
  const provider = makeRoleDescriptor({
    id: 'pack#wired',
    role: 'toolchain',
    capabilities: ['resolve'],
    name: 'Wired Toolchain',
    scope: 'global',
  })
  platform.registerProvider({
    descriptor: provider,
    implementation: makeImplementation(provider, { async resolve() { return {} } }),
    settingsSchema: { type: 'object', properties: { level: { type: 'number', default: 3 } } },
  })
  assert.ok(platform.providers().some((view) => view.descriptor.id === provider.id))

  // 卸载：10 条路由全部摘除
  for (const teardown of teardowns.reverse()) {
    try {
      await teardown()
    } catch {
      // 同步 disposer 可能返回 undefined
    }
  }
  assert.deepEqual([...routes.keys()], [])

  // 无 get / webServer 的最小 mock ctx：6 个 effect（含 Batch 2 build agent 服务）、不抛、不注册路由
  const minimalLabels = []
  const minimalCtx = {
    effect(fn, label) {
      minimalLabels.push(label)
      return fn()
    },
    provide() {
      return () => undefined
    },
  }
  pluginEntry.apply(minimalCtx)
  assert.equal(minimalLabels.length, 6)
  assert.ok(minimalLabels.every((label) => label.includes('dsh-ide-languages')))
})

test('项目层 enabled：setProjectEnabled 只改 enabled、保留其它字段，并按 sessionId 落到会话 root', async () => {
  const { platform, kit } = makePlatform()
  platform.setSettings(kit.id, 'global', { target: 'global-target', retries: 5 })
  platform.setSettings(kit.id, 'project', { target: 'project-a', retries: 8 }, '/ws/a')
  platform.setSettings(kit.id, 'project', { target: 'project-b' }, '/ws/b')
  const endpoint = new SettingsEndpoint({
    platform,
    projectRoot: '/ws/a',
    allowedRoots: () => ['/ws/a', '/ws/b'],
    sessionRoot: (sessionId) => (sessionId === 'session-b' ? '/ws/b' : undefined),
  })
  try {
    // 只带 sessionId 的 provider 列表必须读会话 root（/ws/b），而不是 Host 的初始 cwd。
    const listedB = endpoint.listProviders({ sessionId: 'session-b' })
    assert.equal(listedB.ok, true)
    const providerB = listedB.providers.find((provider) => provider.providerId === kit.id)
    assert.equal(providerB.settings.value.target, 'project-b')
    assert.equal(providerB.status.state, 'registered')

    const disabled = await endpoint.setProjectEnabled(kit.id, false, { sessionId: 'session-b' })
    assert.equal(disabled.ok, true)
    assert.deepEqual(platform.settingsOf(kit.id, '/ws/b').layers.project, {
      target: 'project-b',
      enabled: false,
    })
    assert.equal(platform.settingsOf(kit.id, '/ws/a').value.enabled, true, '另一个 root 不受影响')

    // 生效 enabled=false 的 provider 在列表中投影为 disabled。
    const disabledList = endpoint.listProviders({ sessionId: 'session-b' })
    assert.equal(disabledList.ok, true)
    const disabledView = disabledList.providers.find((provider) => provider.providerId === kit.id)
    assert.equal(disabledView.status.state, 'disabled')
    assert.equal(disabledView.settings.value.enabled, false)

    const listedA = endpoint.listProviders({ root: '/ws/a' })
    assert.equal(listedA.ok, true)
    const providerA = listedA.providers.find((provider) => provider.providerId === kit.id)
    assert.equal(providerA.status.state, 'registered')
    assert.deepEqual(providerA.settings.layers.project, { target: 'project-a', retries: 8 })

    const enabled = await endpoint.setProjectEnabled(kit.id, true, { root: '/ws/b' })
    assert.equal(enabled.ok, true)
    assert.deepEqual(platform.settingsOf(kit.id, '/ws/b').layers.project, {
      target: 'project-b',
      enabled: true,
    })
  } finally {
    platform.dispose()
  }
})

test('HTTP providers / settings：sessionId 查询与请求体把项目层绑定到会话工作区根', async (t) => {
  const { platform, kit } = makePlatform()
  platform.setSettings(kit.id, 'global', { target: 'global-target' })
  platform.setSettings(kit.id, 'project', { target: 'project-a' }, '/ws/a')
  platform.setSettings(kit.id, 'project', { target: 'project-b' }, '/ws/b')
  const endpoint = new SettingsEndpoint({
    platform,
    projectRoot: '/ws/a',
    allowedRoots: () => ['/ws/a', '/ws/b'],
    sessionRoot: (sessionId) => (sessionId === 'session-b' ? '/ws/b' : undefined),
  })
  const { base } = await startSettingsServer(t, endpoint)

  const providersResponse = await fetch(
    `${base}${LANGUAGE_PROVIDERS_ROUTE}?sessionId=session-b`,
  )
  assert.equal(providersResponse.status, 200)
  const providers = await providersResponse.json()
  assert.equal(providers.ok, true)
  assert.equal(
    providers.providers.find((provider) => provider.providerId === kit.id).settings.value.target,
    'project-b',
  )

  const saveResponse = await fetch(`${base}${LANGUAGE_SETTINGS_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      providerId: kit.id,
      layer: 'project',
      values: { target: 'project-b2' },
      sessionId: 'session-b',
    }),
  })
  assert.equal(saveResponse.status, 200)
  const saved = await saveResponse.json()
  assert.equal(saved.ok, true)
  assert.equal(saved.settings.value.target, 'project-b2')
  assert.equal(platform.settingsOf(kit.id, '/ws/b').layers.project.target, 'project-b2')
  assert.equal(platform.settingsOf(kit.id, '/ws/a').layers.project.target, 'project-a')
  platform.dispose()
})
