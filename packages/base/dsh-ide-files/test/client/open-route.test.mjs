// **共享打开路由**（`open-route.ts`）的选路 / 路径 / dirty 保护单测。
//
// 钉住 G1a/G1b 共用行为：
//   · 工作区内的绝对 / 相对路径按 root 归一；工作区外 / `..` 逃逸 / 无根返回可读失败；
//   · 空白会话先 ensureEditorArea，长不出来或右栏全屏走资源页（渲染可见）；
//   · dirty 文档只激活已有页签、绝不 openFile（不换 seq、不重载）；干净文档才重开；
//   · 异步根解析期间 isActive 失效则放弃打开（切会话 / 关开关后的迟到打开）。
import assert from 'node:assert/strict'
import test from 'node:test'

const { openWorkspaceFile } = await import('../../.scratch/client/client/open-route.js')

function harness(overrides = {}) {
  const calls = {
    rootRequests: [],
    probes: 0,
    grows: [],
    reveals: [],
    activations: [],
    opens: [],
    resources: [],
  }
  const ports = {
    cachedRootOf: () => '/ws',
    rootOf: async () => {
      throw new Error('rootOf 不该被调用（缓存里有根）')
    },
    probeStrip: () => {
      calls.probes += 1
    },
    readContentPhase: () => 'active',
    isStripAvailable: () => true,
    isSidebarFullscreen: () => false,
    ensureEditorArea: (sessionId) => {
      calls.grows.push(sessionId)
      return false
    },
    isPathDirty: () => false,
    findOpenTab: () => undefined,
    activateOpenTab: (sessionId, id) => {
      calls.activations.push({ sessionId, id })
      return true
    },
    requestReveal: (sessionId, path, line) => {
      calls.reveals.push({ sessionId, path, line })
    },
    openContent: (input, mode) => {
      calls.opens.push({ ...input, mode })
    },
    openResource: (address) => {
      calls.resources.push(address)
    },
    ...overrides,
  }
  return { calls, ports }
}

const request = (overrides = {}) => ({ sessionId: 's1', path: '/ws/src/a.ts', ...overrides })

test('活跃会话：绝对路径归一成工作区相对路径并打开进内容区', async () => {
  const { calls, ports } = harness()
  const outcome = await openWorkspaceFile(request(), ports)
  assert.deepEqual(outcome, {
    ok: true,
    target: 'content',
    relativePath: 'src/a.ts',
    dirty: false,
  })
  assert.equal(calls.probes, 1, '选路前要刷新页签条探测')
  assert.deepEqual(calls.opens, [{ sessionId: 's1', path: 'src/a.ts', root: '/ws', mode: 'single' }])
  assert.deepEqual(calls.resources, [])
  assert.deepEqual(calls.reveals, [], '没有行号不该登记定位')
})

test('相对路径按 base（workingDirectory）解析，也支持相对工作区根', async () => {
  const { calls, ports } = harness()
  assert.equal(
    (await openWorkspaceFile(request({ path: 'a.ts', base: '/ws/src' }), ports)).ok,
    true,
  )
  assert.equal(calls.opens.at(-1).path, 'src/a.ts')
  assert.equal(
    (await openWorkspaceFile(request({ path: 'src/b.ts' }), ports)).ok,
    true,
  )
  assert.equal(calls.opens.at(-1).path, 'src/b.ts')
  // 从子目录向上逃出工作区 → 拒绝（不打开）。
  const escaped = await openWorkspaceFile(
    request({ path: '../../../outside.ts', base: '/ws/src/deep' }),
    ports,
  )
  assert.deepEqual(escaped, { ok: false, reason: 'outside-workspace', candidate: '../../../outside.ts' })
  assert.equal(calls.opens.length, 2)
})

test('工作区外 / 空路径 / 无根：不打开，返回可辨别的失败原因', async () => {
  const outside = harness()
  const outsideOutcome = await openWorkspaceFile(request({ path: '/other/a.ts' }), outside.ports)
  assert.deepEqual(outsideOutcome, {
    ok: false,
    reason: 'outside-workspace',
    candidate: '/other/a.ts',
  })
  assert.equal(outside.calls.opens.length, 0)

  const empty = harness()
  const emptyOutcome = await openWorkspaceFile(request({ path: '   ' }), empty.ports)
  assert.equal(emptyOutcome.ok, false)
  assert.equal(empty.calls.opens.length, 0)

  const noRoot = harness({
    cachedRootOf: () => undefined,
    rootOf: async (sessionId) => {
      noRoot.calls.rootRequests.push(sessionId)
      return undefined
    },
  })
  assert.deepEqual(await openWorkspaceFile(request(), noRoot.ports), { ok: false, reason: 'no-root' })
  assert.deepEqual(noRoot.calls.rootRequests, ['s1'], '缓存没有根时要异步解析一次')
  assert.equal(noRoot.calls.opens.length, 0)
})

test('根解析 fallback：缓存 miss 时 await rootOf，成功后照常打开', async () => {
  let rootRequested = 0
  const { calls, ports } = harness({
    cachedRootOf: () => undefined,
    rootOf: async () => {
      rootRequested += 1
      return '/ws'
    },
  })
  const outcome = await openWorkspaceFile(request({ path: 'src/a.ts' }), ports)
  assert.equal(outcome.ok, true)
  assert.equal(rootRequested, 1)
  assert.deepEqual(calls.opens, [{ sessionId: 's1', path: 'src/a.ts', root: '/ws', mode: 'single' }])
})

test('右栏全屏 → 平台资源页（内容区被盖住，用户至少看得见）', async () => {
  const { calls, ports } = harness({ isSidebarFullscreen: () => true })
  const outcome = await openWorkspaceFile(request(), ports)
  assert.deepEqual(outcome, {
    ok: true,
    target: 'resource',
    relativePath: 'src/a.ts',
    dirty: false,
  })
  assert.deepEqual(calls.resources, ['dsh-resource://file/session/s1//ws/src/a.ts'])
  assert.deepEqual(calls.opens, [], '全屏时不该偷偷开在看不见的内容区')
})

test('空白会话：长出内容区就走内容区；长不出来或没有容器就走资源页', async () => {
  const grows = harness({
    readContentPhase: () => 'hero',
    ensureEditorArea: (sessionId) => {
      grows.calls.grows.push(sessionId)
      return true
    },
  })
  const active = await openWorkspaceFile(request(), grows.ports)
  assert.equal(active.target, 'content')
  assert.deepEqual(grows.calls.grows, ['s1'])
  assert.equal(grows.calls.opens.length, 1)

  const cannotGrow = harness({
    readContentPhase: () => 'settling',
    ensureEditorArea: (sessionId) => {
      cannotGrow.calls.grows.push(sessionId)
      return false
    },
  })
  const resource = await openWorkspaceFile(request(), cannotGrow.ports)
  assert.equal(resource.target, 'resource')
  assert.equal(cannotGrow.calls.resources.length, 1)
  assert.equal(cannotGrow.calls.opens.length, 0)

  const noContainer = harness({ readContentPhase: () => undefined })
  assert.equal((await openWorkspaceFile(request(), noContainer.ports)).target, 'resource')
  assert.equal(noContainer.calls.grows.length, 0, '没有内容区容器时不该尝试长出内容区')
})

test('资源注入面缺失（没有 openResource 端口）时兜底回内容区', async () => {
  const { calls, ports } = harness({ isSidebarFullscreen: () => true })
  delete ports.openResource
  const outcome = await openWorkspaceFile(request(), ports)
  assert.equal(outcome.target, 'content')
  assert.equal(calls.opens.length, 1)
})

test('dirty 文档：只激活已有页签并登记行号，不 openFile（不重载丢改动）', async () => {
  const { calls, ports } = harness({
    isPathDirty: () => true,
    findOpenTab: () => ({ id: 'pin:s1:src%2Fa.ts', kind: 'pinned' }),
  })
  const outcome = await openWorkspaceFile(request({ line: 7 }), ports)
  assert.deepEqual(outcome, {
    ok: true,
    target: 'content',
    relativePath: 'src/a.ts',
    dirty: true,
  })
  assert.deepEqual(calls.activations, [{ sessionId: 's1', id: 'pin:s1:src%2Fa.ts' }])
  assert.deepEqual(calls.opens, [], 'dirty 时绝不能调用 openFile（会换 seq 重载）')
  assert.deepEqual(calls.reveals, [{ sessionId: 's1', path: 'src/a.ts', line: 7 }])
})

test('dirty 但没有打开页签：宁可不打开，也不制造一次隐含重载', async () => {
  const { calls, ports } = harness({ isPathDirty: () => true, findOpenTab: () => undefined })
  const outcome = await openWorkspaceFile(request(), ports)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.dirty, true)
  assert.deepEqual(calls.activations, [])
  assert.deepEqual(calls.opens, [])
})

test('干净文档：已打开页签会重开刷新；固定页签保持 pin，预览 / 新文件按偏好', async () => {
  const pinned = harness({ findOpenTab: () => ({ id: 'pin', kind: 'pinned' }) })
  await openWorkspaceFile(request({ mode: 'single' }), pinned.ports)
  assert.equal(pinned.calls.opens[0].mode, 'pin', '已固定页签不能改走 preview（会造出重复页签）')

  const previewSingle = harness({ findOpenTab: () => ({ id: 'preview', kind: 'preview' }) })
  await openWorkspaceFile(request({ mode: 'single' }), previewSingle.ports)
  assert.equal(previewSingle.calls.opens[0].mode, 'single')

  const previewPin = harness({ findOpenTab: () => ({ id: 'preview', kind: 'preview' }) })
  await openWorkspaceFile(request({ mode: 'pin' }), previewPin.ports)
  assert.equal(previewPin.calls.opens[0].mode, 'pin', '右键打开会把预览页签升级成固定页签')

  const freshDefault = harness()
  await openWorkspaceFile(request(), freshDefault.ports)
  assert.equal(freshDefault.calls.opens[0].mode, 'single')

  const freshPin = harness()
  await openWorkspaceFile(request({ mode: 'pin' }), freshPin.ports)
  assert.equal(freshPin.calls.opens[0].mode, 'pin')
})

test('行号定位：1 起的数字登记 reveal；0 / 非数字忽略；资源页不登记', async () => {
  const { calls, ports } = harness()
  await openWorkspaceFile(request({ line: 42 }), ports)
  assert.deepEqual(calls.reveals, [{ sessionId: 's1', path: 'src/a.ts', line: 42 }])
  const second = harness()
  await openWorkspaceFile(request({ line: 0 }), second.ports)
  assert.deepEqual(second.calls.reveals, [])
  const third = harness()
  await openWorkspaceFile(request({ line: Number.NaN }), third.ports)
  assert.deepEqual(third.calls.reveals, [])

  const resource = harness({ isSidebarFullscreen: () => true })
  await openWorkspaceFile(request({ line: 42 }), resource.ports)
  assert.deepEqual(resource.calls.reveals, [], '资源页没有编辑器定位通道')
})

test('isActive 失效（切会话 / 关开关 / 卸载）→ 迟到打开放弃，不产生幽灵切换', async () => {
  let active = true
  const { calls, ports } = harness({
    cachedRootOf: () => undefined,
    rootOf: async () => {
      active = false
      return '/ws'
    },
  })
  const outcome = await openWorkspaceFile(request({ isActive: () => active }), ports)
  assert.deepEqual(outcome, { ok: false, reason: 'stale' })
  assert.equal(calls.opens.length, 0)
  assert.equal(calls.resources.length, 0)

  const immediate = harness()
  const stale = await openWorkspaceFile(request({ isActive: () => false }), immediate.ports)
  assert.deepEqual(stale, { ok: false, reason: 'stale' })
  assert.equal(immediate.calls.opens.length, 0)
})
