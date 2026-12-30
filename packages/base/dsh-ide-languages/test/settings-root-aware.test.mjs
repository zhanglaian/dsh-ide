/**
 * W8：root-aware provider 设置（kernel / SettingsEndpoint）与 settings 变化回调。
 *
 * 覆盖：
 * - kernel：global + 按 root 的 project 层并存；settingsOf(id, root) 不串；
 *   不带 root 保持最近写入兼容；旧的无 root 写入作为兼容默认层；
 * - SettingsEndpoint：保存 project A / B 后内核同时保留两个 root；更新 A 不覆盖 B；
 *   列表按 root 读对应层；store 仍写 project.<root>.<providerId>；
 * - onProviderSettingsChanged：global 变化 → 不带 root；project 变化 → 目标 root；
 *   相同值不重复通知；回调失败只记录 issue，不回滚 / 不谎报保存失败；写盘失败不通知；
 * - 顶层 languages 投影（listProviders 与 GET /providers）。
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { makeFeatureDescriptor, makeImplementation, makeLanguage } from './host-helpers.mjs'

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
} = await import(`${libBase}host/settings-endpoint.js`)

const SCHEMA = {
  type: 'object',
  properties: {
    target: { type: 'string' },
    retries: { type: 'number', default: 3 },
  },
}

function makePlatform() {
  const platform = new LanguagePlatform()
  const kit = makeFeatureDescriptor({ id: 'pack#kit', role: 'formatter', features: ['formatting'] })
  platform.registerProvider({
    descriptor: kit,
    implementation: makeImplementation(kit, {
      async format() {
        return []
      },
    }),
    packId: 'pack',
    settingsSchema: SCHEMA,
  })
  return { platform, kit }
}

function memoryStore() {
  const state = { global: {}, project: {}, issues: [] }
  return {
    state,
    async load() {
      return {
        global: structuredClone(state.global),
        project: structuredClone(state.project),
        issues: [...state.issues],
      }
    },
    async save(providerId, layer, values, root) {
      if (layer === 'global') {
        if (Object.keys(values).length === 0) delete state.global[providerId]
        else state.global[providerId] = structuredClone(values)
        return
      }
      const key = String(root)
      const providers = (state.project[key] ??= {})
      if (Object.keys(values).length === 0) delete providers[providerId]
      else providers[providerId] = structuredClone(values)
      if (Object.keys(providers).length === 0) delete state.project[key]
    },
  }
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
      res.writeHead(404)
      res.end('not found')
      return
    }
    void Promise.resolve(route.handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  t.after(() => new Promise((resolveClose) => server.close(() => resolveClose())))
  return new Promise((resolveStart) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolveStart({ base: `http://127.0.0.1:${String(address.port)}`, webServer, disposeRoutes })
    })
  })
}

// ───────────────────────────── kernel ─────────────────────────────

test('kernel：global + 按 root 的 project 层并存，settingsOf(id, root) 互不串，未带 root 保持最近写入兼容', () => {
  const { platform, kit } = makePlatform()
  platform.setSettings(kit.id, 'global', { retries: 1, target: 'global' })
  platform.seedSettings(kit.id, 'project', { retries: 5, target: 'a' }, '/ws/a')
  platform.seedSettings(kit.id, 'project', { retries: 7, target: 'b' }, '/ws/b')

  assert.deepEqual(platform.settingsOf(kit.id, '/ws/a').value, { retries: 5, target: 'a' })
  assert.deepEqual(platform.settingsOf(kit.id, '/ws/b').value, { retries: 7, target: 'b' })
  // 没有自己 project 层的 root 只用 global + defaults（不会读到 A/B 的项目值）。
  assert.deepEqual(platform.settingsOf(kit.id, '/ws/c').value, { retries: 1, target: 'global' })
  // 不带 root 保持旧行为：最近一次写入的 project 层。
  assert.deepEqual(platform.settingsOf(kit.id).value, { retries: 7, target: 'b' })
  assert.deepEqual(platform.settingsOf(kit.id).layers.project, { retries: 7, target: 'b' })

  // setSettings 带 root：只更新该 root 的槽。
  platform.setSettings(kit.id, 'project', { retries: 6, target: 'a2' }, '/ws/a')
  assert.equal(platform.settingsOf(kit.id, '/ws/a').value.retries, 6)
  assert.equal(platform.settingsOf(kit.id, '/ws/a').value.target, 'a2')
  assert.equal(platform.settingsOf(kit.id, '/ws/b').value.retries, 7)
  assert.equal(platform.settingsOf(kit.id, '/ws/b').value.target, 'b')

  // 清除 A 的覆盖不影响 B。
  platform.setSettings(kit.id, 'project', {}, '/ws/a')
  assert.equal(platform.settingsOf(kit.id, '/ws/a').value.retries, 1)
  assert.equal(platform.settingsOf(kit.id, '/ws/a').value.target, 'global')
  assert.equal(platform.settingsOf(kit.id, '/ws/b').value.retries, 7)

  // 旧的无 root project 写入 = 兼容默认层：未带 root 的读取可见，且仅在 root 没有自己的
  // project 覆盖时作为回退（A 已清除覆盖 → 回退到兼容默认层；B 仍保留自己的覆盖）。
  platform.setSettings(kit.id, 'project', { retries: 9, target: 'legacy' })
  assert.equal(platform.settingsOf(kit.id).value.target, 'legacy')
  assert.equal(platform.settingsOf(kit.id, '/ws/a').value.target, 'legacy')
  assert.equal(platform.settingsOf(kit.id, '/ws/b').value.target, 'b')

  platform.dispose()
})

// ─────────────────────────── SettingsEndpoint ───────────────────────────

test('端点：两个 root 的 project 层在内核里同时可读，写 A / B 互不覆盖，列表按 root 投影', async () => {
  const { platform, kit } = makePlatform()
  const store = memoryStore()
  const endpoint = new SettingsEndpoint({
    platform,
    store,
    projectRoot: '/ws/a',
    allowedRoots: () => ['/ws/a', '/ws/b'],
  })
  try {
    await endpoint.restore()
    assert.equal(
      (await endpoint.saveSettings({ providerId: kit.id, layer: 'global', values: { target: 'g', retries: 2 } })).ok,
      true,
    )
    const savedA = await endpoint.saveSettings({
      providerId: kit.id,
      layer: 'project',
      values: { retries: 5, target: 'a' },
      root: '/ws/a',
    })
    assert.equal(savedA.ok, true)
    assert.equal(savedA.settings.value.retries, 5)

    // 此时内核里 A 的 project 覆盖仍在。
    assert.equal(platform.settingsOf(kit.id, '/ws/a').value.retries, 5)
    assert.equal(platform.settingsOf(kit.id, '/ws/b').value.retries, 2)

    const savedB = await endpoint.saveSettings({
      providerId: kit.id,
      layer: 'project',
      values: { retries: 7, target: 'b' },
      root: '/ws/b',
    })
    assert.equal(savedB.ok, true)
    assert.equal(savedB.settings.value.retries, 7)
    assert.equal(savedB.settings.value.target, 'b')

    // 关键：写 B 之后 A 在内核里没有丢（旧实现切换 single layer 会清掉 A）。
    assert.deepEqual(platform.settingsOf(kit.id, '/ws/a').value, { retries: 5, target: 'a' })
    assert.deepEqual(platform.settingsOf(kit.id, '/ws/b').value, { retries: 7, target: 'b' })

    // 更新 A 不覆盖 B。
    const updatedA = await endpoint.saveSettings({
      providerId: kit.id,
      layer: 'project',
      values: { retries: 6, target: 'a2' },
      root: '/ws/a',
    })
    assert.equal(updatedA.ok, true)
    assert.equal(platform.settingsOf(kit.id, '/ws/a').value.retries, 6)
    assert.deepEqual(platform.settingsOf(kit.id, '/ws/b').value, { retries: 7, target: 'b' })

    // 列表按 root 读取各自层（即使列表构建前 active root 是别的根）。
    const listA = endpoint.listProviders({ root: '/ws/a' })
    assert.equal(listA.ok, true)
    assert.deepEqual(
      listA.providers.find((item) => item.providerId === kit.id).settings.layers.project,
      { retries: 6, target: 'a2' },
    )
    const listB = endpoint.listProviders('/ws/b')
    assert.equal(listB.ok, true)
    assert.deepEqual(
      listB.providers.find((item) => item.providerId === kit.id).settings.layers.project,
      { retries: 7, target: 'b' },
    )
    assert.deepEqual(
      listA.providers.find((item) => item.providerId === kit.id).settings.layers.global,
      { target: 'g', retries: 2 },
    )

    // 清空 A 的 project 覆盖回落到 global；B 不动。
    await endpoint.saveSettings({ providerId: kit.id, layer: 'project', values: {}, root: '/ws/a' })
    assert.equal(platform.settingsOf(kit.id, '/ws/a').value.target, 'g')
    assert.equal(platform.settingsOf(kit.id, '/ws/a').value.retries, 2)
    assert.deepEqual(platform.settingsOf(kit.id, '/ws/b').value, { retries: 7, target: 'b' })

    // 持久化仍按 project.<root>.<providerId> 分根保存。
    assert.deepEqual(store.state.project['/ws/b'][kit.id], { retries: 7, target: 'b' })
    assert.equal(store.state.project['/ws/a']?.[kit.id], undefined)
  } finally {
    await endpoint.disposeAndFlush()
    platform.dispose()
  }
})

test('onProviderSettingsChanged：global → 无 root；project → 目标 root；相同值不重复通知', async () => {
  const { platform, kit } = makePlatform()
  const calls = []
  const endpoint = new SettingsEndpoint({
    platform,
    projectRoot: '/ws/a',
    allowedRoots: () => ['/ws/a', '/ws/b'],
    onProviderSettingsChanged: (providerId, root) => {
      calls.push({ providerId, root: root ?? null })
    },
  })
  try {
    const save = (input) => endpoint.saveSettings({ providerId: kit.id, ...input })

    // global 变化 → 不带 root（全部会话失效）。
    assert.equal((await save({ layer: 'global', values: { target: 'g1', retries: 2 } })).ok, true)
    assert.deepEqual(calls, [{ providerId: kit.id, root: null }])

    // 相同 global 值 → 不通知。
    assert.equal((await save({ layer: 'global', values: { target: 'g1', retries: 2 } })).ok, true)
    assert.equal(calls.length, 1)

    // project A 变化 → 带 A；相同值不重复通知。
    assert.equal((await save({ layer: 'project', values: { retries: 5 }, root: '/ws/a' })).ok, true)
    assert.deepEqual(calls.at(-1), { providerId: kit.id, root: '/ws/a' })
    const afterA = calls.length
    assert.equal((await save({ layer: 'project', values: { retries: 5 }, root: '/ws/a' })).ok, true)
    assert.equal(calls.length, afterA)

    // project B 变化 → 带 B（A 的会话不应被误通知）。
    assert.equal((await save({ layer: 'project', values: { retries: 7 }, root: '/ws/b' })).ok, true)
    assert.deepEqual(calls.at(-1), { providerId: kit.id, root: '/ws/b' })

    // project 清空（值实际变化）也通知目标 root。
    assert.equal((await save({ layer: 'project', values: {}, root: '/ws/b' })).ok, true)
    assert.deepEqual(calls.at(-1), { providerId: kit.id, root: '/ws/b' })
    const afterClear = calls.length
    assert.equal((await save({ layer: 'project', values: {}, root: '/ws/b' })).ok, true)
    assert.equal(calls.length, afterClear)

    // global 再次变化 → 不带 root。
    assert.equal((await save({ layer: 'global', values: { target: 'g2', retries: 2 } })).ok, true)
    assert.deepEqual(calls.at(-1), { providerId: kit.id, root: null })
  } finally {
    await endpoint.disposeAndFlush()
    platform.dispose()
  }
})

test('端点：内核里直接按 root seed 的 project 覆盖，经端点按 root 列表 / 写入时不被空镜像覆盖', async () => {
  const { platform, kit } = makePlatform()
  platform.seedSettings(kit.id, 'project', { target: 'direct', retries: 11 }, '/ws/c')
  const endpoint = new SettingsEndpoint({
    platform,
    projectRoot: '/ws/a',
    allowedRoots: () => ['/ws/a', '/ws/c'],
  })
  try {
    const listed = endpoint.listProviders({ root: '/ws/c' })
    assert.equal(listed.ok, true)
    assert.deepEqual(
      listed.providers.find((item) => item.providerId === kit.id).settings.layers.project,
      { target: 'direct', retries: 11 },
    )
    assert.equal(platform.settingsOf(kit.id, '/ws/c').value.retries, 11)
    // 写到 /ws/a 不会清掉内核里 /ws/c 的直接 seed。
    assert.equal(
      (
        await endpoint.saveSettings({
          providerId: kit.id,
          layer: 'project',
          values: { retries: 4 },
          root: '/ws/a',
        })
      ).ok,
      true,
    )
    assert.equal(platform.settingsOf(kit.id, '/ws/c').value.retries, 11)
    assert.equal(platform.settingsOf(kit.id, '/ws/a').value.retries, 4)
  } finally {
    await endpoint.disposeAndFlush()
    platform.dispose()
  }
})

test('restore：store 中其它根的 project 覆盖也装入内核（LSP 可按 root 直接读取），rootless 仍指向当前根', async () => {
  const store = memoryStore()
  const first = makePlatform()
  const writer = new SettingsEndpoint({
    platform: first.platform,
    store,
    projectRoot: '/ws/a',
    allowedRoots: () => ['/ws/a', '/ws/b'],
  })
  try {
    await writer.restore()
    await writer.saveSettings({ providerId: first.kit.id, layer: 'global', values: { target: 'g', retries: 2 } })
    await writer.saveSettings({
      providerId: first.kit.id,
      layer: 'project',
      values: { target: 'a', retries: 1 },
      root: '/ws/a',
    })
    await writer.saveSettings({
      providerId: first.kit.id,
      layer: 'project',
      values: { target: 'b', retries: 2 },
      root: '/ws/b',
    })
  } finally {
    await writer.disposeAndFlush()
    first.platform.dispose()
  }

  const second = makePlatform()
  const reader = new SettingsEndpoint({
    platform: second.platform,
    store,
    projectRoot: '/ws/a',
    allowedRoots: () => ['/ws/a', '/ws/b'],
  })
  try {
    const restored = await reader.restore()
    assert.equal(restored.ok, true)
    assert.equal(second.platform.settingsOf(second.kit.id, '/ws/a').value.retries, 1)
    assert.equal(second.platform.settingsOf(second.kit.id, '/ws/a').value.target, 'a')
    // 关键：当前根是 A，但 B 的持久化 project 覆盖也直接在内核里可供 LSP settingsFor 读取。
    assert.equal(second.platform.settingsOf(second.kit.id, '/ws/b').value.retries, 2)
    assert.equal(second.platform.settingsOf(second.kit.id, '/ws/b').value.target, 'b')
    // 不带 root 的兼容读取仍指向当前（目标）根 A。
    assert.equal(second.platform.settingsOf(second.kit.id).value.retries, 1)

    const restoredB = await reader.restore('/ws/b')
    assert.equal(restoredB.ok, true)
    assert.equal(restoredB.projectRoot, '/ws/b')
    assert.equal(second.platform.settingsOf(second.kit.id).value.retries, 2)
    assert.equal(second.platform.settingsOf(second.kit.id, '/ws/a').value.retries, 1)
    assert.equal(second.platform.settingsOf(second.kit.id, '/ws/b').value.retries, 2)
  } finally {
    await reader.disposeAndFlush()
    second.platform.dispose()
  }
})

test('onProviderSettingsChanged：同步 setSettings 也会通知；回调失败只记 issue，不回滚已落盘设置；写盘失败不通知', async () => {
  const { platform, kit } = makePlatform()
  const store = memoryStore()
  let failSave = true
  store.save = async (providerId, layer, values, root) => {
    if (failSave) throw new Error('disk full')
    if (layer === 'global') {
      if (Object.keys(values).length === 0) delete store.state.global[providerId]
      else store.state.global[providerId] = structuredClone(values)
      return
    }
    const providers = (store.state.project[String(root)] ??= {})
    if (Object.keys(values).length === 0) delete providers[providerId]
    else providers[providerId] = structuredClone(values)
  }
  const calls = []
  const issues = []
  let callbackError = null
  const endpoint = new SettingsEndpoint({
    platform,
    store,
    projectRoot: '/ws/a',
    onProviderSettingsChanged: async (providerId, root) => {
      calls.push({ providerId, root: root ?? null })
      if (callbackError !== null) throw callbackError
    },
    onIssue: (issue) => issues.push(issue),
  })
  try {
    await endpoint.restore()
    // 写盘失败：不通知、返回失败、内存回滚。
    const failed = await endpoint.saveSettings({
      providerId: kit.id,
      layer: 'global',
      values: { target: 'disk', retries: 4 },
    })
    assert.equal(failed.ok, false)
    assert.match(failed.message, /disk full/)
    assert.equal(calls.length, 0)
    assert.deepEqual(platform.settingsOf(kit.id).layers.global, {})

    failSave = false
    // 回调失败：保存仍成功、已落盘 / 内存层不回滚，issue 记录（并交给 onIssue）。
    callbackError = new Error('dispose exploded')
    const saved = await endpoint.saveSettings({
      providerId: kit.id,
      layer: 'global',
      values: { target: 'ok', retries: 6 },
    })
    assert.equal(saved.ok, true)
    assert.equal(saved.settings.value.target, 'ok')
    assert.equal(platform.settingsOf(kit.id).value.retries, 6)
    assert.deepEqual(store.state.global[kit.id], { target: 'ok', retries: 6 })
    assert.deepEqual(calls, [{ providerId: kit.id, root: null }])
    assert.ok(issues.some((issue) => issue.code === 'settings-changed-failed'))
    assert.ok(
      endpoint
        .persistenceIssues()
        .some((issue) => issue.code === 'settings-changed-failed' && issue.providerId === kit.id),
    )

    // 同步 setSettings（旧嵌入 API）：内存写入成功，回调同步发起；异步回调失败记录 issue。
    callbackError = null
    const sync = endpoint.setSettings({
      providerId: kit.id,
      layer: 'project',
      values: { retries: 8 },
      root: '/ws/a',
    })
    assert.equal(sync.ok, true)
    await endpoint.flush()
    await new Promise((resolveTick) => setImmediate(resolveTick))
    assert.deepEqual(calls.at(-1), { providerId: kit.id, root: '/ws/a' })
    assert.equal(platform.settingsOf(kit.id, '/ws/a').value.retries, 8)
    assert.equal(store.state.project['/ws/a'][kit.id].retries, 8)
  } finally {
    await endpoint.disposeAndFlush()
    platform.dispose()
  }
})

// ───────────────────────────── languages 投影 ─────────────────────────────

test('列表顶层 languages：id + name，按平台注册顺序稳定；HTTP GET /providers 也带同一投影', async (t) => {
  const { platform, kit } = makePlatform()
  platform.registerLanguage(makeLanguage({ id: 'alpha', name: 'Alpha', extensions: ['.alpha'] }))
  platform.registerLanguage(makeLanguage({ id: 'beta', name: 'Beta', extensions: ['.beta'] }))
  const endpoint = new SettingsEndpoint({ platform })
  const listed = endpoint.listProviders()
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.languages, [
    { id: 'alpha', name: 'Alpha' },
    { id: 'beta', name: 'Beta' },
  ])
  assert.ok(listed.providers.some((item) => item.providerId === kit.id), '原 providers 投影仍在')

  const { base } = await startSettingsServer(t, endpoint)
  const response = await fetch(`${base}${LANGUAGE_PROVIDERS_ROUTE}`)
  assert.equal(response.status, 200)
  const json = await response.json()
  assert.deepEqual(json.languages, [
    { id: 'alpha', name: 'Alpha' },
    { id: 'beta', name: 'Beta' },
  ])
  assert.equal(json.ok, true)
  assert.ok(Array.isArray(json.providers))
  endpoint.dispose()
  platform.dispose()
})
