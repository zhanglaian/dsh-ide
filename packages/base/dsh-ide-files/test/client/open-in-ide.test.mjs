// **G1a：file target 右键「在 IDE 编辑器中打开」**（`open-in-ide.tsx`）。
//
// 钉住：远端主机 / 工作区外 / 无根不提供动作；本地工作区内给出带图标/文案的动作；
// run 走共享打开路由（mode=pin），失败或 dirty 时给可读通知；不改变任何默认点击。
import assert from 'node:assert/strict'
import test from 'node:test'

const {
  OPEN_IN_IDE_ICON_KEY,
  OPEN_IN_IDE_MENU_ID,
  OPEN_IN_IDE_MENU_ORDER,
  openInIdeFailureMessage,
  registerOpenInIde,
} = await import('../../.scratch/client/client/open-in-ide.js')

function harness(overrides = {}) {
  const calls = { registered: [], notifications: [], opened: [], rootRequests: [] }
  const menus = {
    register(contribution) {
      calls.registered.push(contribution)
      return () => {
        calls.unregistered = (calls.unregistered ?? 0) + 1
      }
    },
    notify(text, success) {
      calls.notifications.push({ text, success })
    },
  }
  const deps = {
    cachedRootOf: () => '/ws',
    rootOf: async (sessionId) => {
      calls.rootRequests.push(sessionId)
      return '/ws'
    },
    open: async (request) => {
      calls.opened.push(request)
      return { ok: true, target: 'content', relativePath: 'src/a.ts', dirty: false }
    },
    ...overrides,
  }
  return { calls, menus, deps }
}

const target = (overrides = {}) => ({
  sessionId: 's1',
  path: '/ws/src/a.ts',
  ...overrides,
})

const signal = () => new AbortController().signal

test('注册形状：file target、唯一 id、order 150、resolve；注销闭包透传', () => {
  const { calls, menus, deps } = harness()
  const dispose = registerOpenInIde(menus, deps)
  assert.equal(calls.registered.length, 1)
  const contribution = calls.registered[0]
  assert.equal(contribution.id, OPEN_IN_IDE_MENU_ID)
  assert.equal(contribution.id, 'devtools-files.open-in-ide')
  assert.equal(contribution.target, 'file')
  assert.equal(contribution.order, OPEN_IN_IDE_MENU_ORDER)
  assert.equal(contribution.order, 150)
  assert.equal(typeof contribution.resolve, 'function')
  assert.equal(typeof dispose, 'function')
  dispose()
  assert.equal(calls.unregistered, 1)
})

test('本地工作区内文件 → 提供一个带图标和本地化文案的动作', async () => {
  const { calls, menus, deps } = harness()
  registerOpenInIde(menus, deps)
  const actions = await calls.registered[0].resolve(target(), signal())
  assert.equal(actions.length, 1)
  assert.equal(actions[0].id, 'open')
  assert.equal(actions[0].label, '在 IDE 编辑器中打开')
  assert.deepEqual(actions[0].icon, { key: OPEN_IN_IDE_ICON_KEY })
  assert.equal(actions[0].failureLabel, '在 IDE 编辑器中打开失败')
  assert.equal(typeof actions[0].run, 'function')
  assert.equal(calls.rootRequests.length, 0, '根已缓存时不该发远程请求')
})

test('远端执行主机 → 不提供动作（也不去解析根）', async () => {
  const { calls, menus, deps } = harness({ cachedRootOf: () => undefined })
  registerOpenInIde(menus, deps)
  const actions = await calls.registered[0].resolve(target({ hostId: 'remote-host' }), signal())
  assert.deepEqual(actions, [])
  assert.deepEqual(calls.rootRequests, [])
})

test('工作区外 / 空路径 / 根未解析 / 已取消 → 不提供动作', async () => {
  const outside = harness()
  registerOpenInIde(outside.menus, outside.deps)
  assert.deepEqual(await outside.calls.registered[0].resolve(target({ path: '/other/a.ts' }), signal()), [])

  const empty = harness()
  registerOpenInIde(empty.menus, empty.deps)
  assert.deepEqual(await empty.calls.registered[0].resolve(target({ path: '  ' }), signal()), [])

  const missingRoot = harness({ cachedRootOf: () => undefined, rootOf: async () => undefined })
  registerOpenInIde(missingRoot.menus, missingRoot.deps)
  assert.deepEqual(await missingRoot.calls.registered[0].resolve(target(), signal()), [])

  const aborted = harness()
  registerOpenInIde(aborted.menus, aborted.deps)
  const controller = new AbortController()
  controller.abort()
  assert.deepEqual(await aborted.calls.registered[0].resolve(target(), controller.signal), [])

  // 异步解析根期间被取消（菜单已关闭）→ 返回空。
  const late = harness({
    cachedRootOf: () => undefined,
    rootOf: async () => {
      lateController.abort()
      return '/ws'
    },
  })
  const lateController = new AbortController()
  registerOpenInIde(late.menus, late.deps)
  assert.deepEqual(await late.calls.registered[0].resolve(target(), lateController.signal), [])
})

test('根未缓存时异步解析一次；相对工作区路径也能解析为工作区内', async () => {
  const { calls, menus, deps } = harness({ cachedRootOf: () => undefined })
  registerOpenInIde(menus, deps)
  const actions = await calls.registered[0].resolve(target({ path: 'src/b.ts', line: 9 }), signal())
  assert.equal(actions.length, 1)
  assert.deepEqual(calls.rootRequests, ['s1'])
})

test('run：走共享路由并以 pin 打开（带 line）；成功后不发通知', async () => {
  const { calls, menus, deps } = harness()
  registerOpenInIde(menus, deps)
  const actions = await calls.registered[0].resolve(target({ line: 12.9 }), signal())
  await actions[0].run()
  assert.deepEqual(calls.opened, [
    { sessionId: 's1', path: '/ws/src/a.ts', line: 12, mode: 'pin' },
  ])
  assert.deepEqual(calls.notifications, [])
})

test('run：打开失败 / 抛错 → contextMenus.notify 可读提示', async () => {
  const outside = harness({
    open: async () => ({ ok: false, reason: 'outside-workspace', candidate: '/ws/../x.ts' }),
  })
  registerOpenInIde(outside.menus, outside.deps)
  const outsideAction = (await outside.calls.registered[0].resolve(target(), signal()))[0]
  await outsideAction.run()
  assert.equal(outside.calls.notifications.length, 1)
  assert.equal(outside.calls.notifications[0].success, false)
  assert.ok(outside.calls.notifications[0].text.includes('/ws/../x.ts'))

  const noRoot = harness({ open: async () => ({ ok: false, reason: 'no-root' }) })
  registerOpenInIde(noRoot.menus, noRoot.deps)
  await (await noRoot.calls.registered[0].resolve(target(), signal()))[0].run()
  assert.equal(noRoot.calls.notifications[0].text, '无法在 IDE 编辑器中打开：工作区根目录尚未解析出来')

  const thrown = harness({
    open: async () => {
      throw new Error('boom')
    },
  })
  registerOpenInIde(thrown.menus, thrown.deps)
  await (await thrown.calls.registered[0].resolve(target(), signal()))[0].run()
  assert.equal(thrown.calls.notifications[0].text, '在 IDE 编辑器中打开失败')

  assert.equal(openInIdeFailureMessage(undefined, '/x'), '在 IDE 编辑器中打开失败')
  assert.equal(openInIdeFailureMessage({ ok: false, reason: 'stale' }, '/x'), '在 IDE 编辑器中打开失败')
})

test('run：dirty 文档没有重载 → 通知用户（不静默丢改动）', async () => {
  const { calls, menus, deps } = harness({
    open: async () => ({ ok: true, target: 'content', relativePath: 'src/a.ts', dirty: true }),
  })
  registerOpenInIde(menus, deps)
  const action = (await calls.registered[0].resolve(target(), signal()))[0]
  await action.run()
  assert.equal(calls.notifications.length, 1)
  assert.equal(calls.notifications[0].success, false)
  assert.ok(calls.notifications[0].text.includes('src/a.ts'))
  assert.ok(calls.notifications[0].text.includes('未保存'))
})
