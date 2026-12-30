/**
 * 断点持久化回归：
 *
 * - 断点注册表（路径 / 行 / 条件 / 命中次数 / 日志消息）落盘到独立存储域；
 * - 静音断点（忽略断点）的开关随工作区一起持久化；
 * - `applied` / `error` / `target` 这类会话派生字段不落盘；
 * - 新建的 RunsService（模拟宿主重启）能从同一份存储回读断点；
 * - 增加 / 修改 / 清空都会写盘，写盘串行化，写失败只 warn、不影响断点操作；
 * - 首次回读未完成时，断点端点会等它（避免重启竞态把旧断点挤掉）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const {
  DEBUG_BREAKPOINTS_DOMAIN,
  breakpointWorkspaceKeyOf,
  debugBreakpointDomain,
  debugBreakpointFileSchema,
  debugBreakpointSchema,
  openBreakpointStore,
  reviveBreakpointFile,
  storedBreakpointsOf,
} = await import('../lib/debug/breakpoint-store.js')
const { RunsService } = await import('../lib/service.js')

const log = { info() {}, warn() {}, debug() {} }

/**
 * 一个只实现断点存储面的假后端。
 * @param rows - 初始磁盘记录。
 * @param options - 写失败 / 写延迟开关。
 * @returns 存储面与观测点。
 */
function fakeStore(rows = new Map(), options = {}) {
  const writes = []
  const removals = []
  return {
    writes,
    removals,
    rows,
    load: () =>
      [...rows.entries()].map(([key, value]) => {
        const file = reviveBreakpointFile(value)
        return file === undefined ? undefined : { key, file }
      }).filter((entry) => entry !== undefined),
    save: async (key, file) => {
      const index = writes.length
      writes.push({ key, file })
      if (options.failWrites === true) throw new Error('disk full')
      if (options.delay !== undefined) await new Promise((resolve) => setTimeout(resolve, options.delay(index)))
      rows.set(key, file)
    },
    remove: async (key) => {
      removals.push(key)
      rows.delete(key)
    },
    close: async () => {},
  }
}

/**
 * 只用真实 RunsService 原型的断点方法 + 假存储编排的服务替身。
 * @param store - 假存储。
 * @returns 服务替身。
 */
function lightweightService(store = fakeStore()) {
  return {
    debugBreakpoints: new Map(),
    debugMuted: new Map(),
    debugSessions: new Map(),
    debugAttaching: new Map(),
    debugBreakpointStore: store,
    debugBreakpointWrites: Promise.resolve(),
    log,
    breakpointsOf: RunsService.prototype.breakpointsOf,
    liveDebugSession: RunsService.prototype.liveDebugSession,
    debugStateFor: RunsService.prototype.debugStateFor,
    persistBreakpoints: RunsService.prototype.persistBreakpoints,
    attachBreakpointStore: RunsService.prototype.attachBreakpointStore,
    debugToggleBreakpoint: RunsService.prototype.debugToggleBreakpoint,
    debugUpdateBreakpoint: RunsService.prototype.debugUpdateBreakpoint,
    debugClearBreakpoints: RunsService.prototype.debugClearBreakpoints,
    debugMuteBreakpoints: RunsService.prototype.debugMuteBreakpoints,
  }
}

const SCOPE = { workspaceRoot: '/w' }

test('schema 往返：条件 / 命中次数 / 日志消息 / 静音开关都不丢', () => {
  const file = {
    workspaceRoot: '/w',
    breakpoints: [
      { path: 'src/Main.java', line: 12 },
      { path: 'src/Main.java', line: 20, condition: 'count > 3', hitCondition: '>= 2' },
      { path: 'src/App.java', line: 7, logMessage: 'i={i}' },
    ],
    muted: true,
    updatedAt: 123,
  }
  assert.deepEqual(debugBreakpointFileSchema.parse(file), file)
  assert.deepEqual(storedBreakpointsOf(file.breakpoints), file.breakpoints)
  // 旧文档没有 muted 字段：schema 允许，revive 归一成未静音。
  const legacy = { workspaceRoot: '/w', breakpoints: [], updatedAt: 1 }
  assert.deepEqual(debugBreakpointFileSchema.parse(legacy), legacy)
  assert.equal(reviveBreakpointFile(legacy).muted, false)
})

test('storedBreakpointsOf 剥掉 applied / error / target，并去重（后者覆盖前者）', () => {
  const stored = storedBreakpointsOf([
    { path: 'src/Main.java', line: 12, applied: true, target: 'com.demo.Main' },
    { path: 'src/Main.java', line: 12, condition: 'x > 1' },
    { path: 'src/Main.java', line: 20, error: 'no code at line', applied: false },
  ])
  assert.deepEqual(stored, [
    { path: 'src/Main.java', line: 12, condition: 'x > 1' },
    { path: 'src/Main.java', line: 20 },
  ])
  assert.equal('applied' in stored[0], false)
})

test('reviveBreakpointFile：只丢坏条目，归一斜杠与空白；派生字段即使混进来也不保留', () => {
  const revived = reviveBreakpointFile({
    workspaceRoot: '/w',
    updatedAt: 1,
    breakpoints: [
      { path: 'src\\Main.java', line: 12, condition: '  count > 0  ', applied: false, target: 'x' },
      { path: '', line: 3 },
      { path: 'src/Empty.java', line: 0 },
      { path: 'src/Empty.java', line: 1.5 },
      { path: 'src/Log.java', line: 2, logMessage: '  i={i}  ', hitCondition: '   ' },
    ],
  })
  assert.deepEqual(revived, {
    workspaceRoot: '/w',
    updatedAt: 1,
    muted: false,
    breakpoints: [
      { path: 'src/Main.java', line: 12, condition: 'count > 0' },
      { path: 'src/Log.java', line: 2, logMessage: '  i={i}  ' },
    ],
  })
  assert.equal(reviveBreakpointFile({ workspaceRoot: '/w', updatedAt: 1, breakpoints: [], muted: true }).muted, true)
  assert.equal(reviveBreakpointFile({ workspaceRoot: '/w', breakpoints: 'bad', updatedAt: 1 }), undefined)
  assert.equal(debugBreakpointSchema.safeParse({ path: 'a', line: 0 }).success, false)
})

test('存储域独立且版本 1；openBreakpointStore 走 storageDomain（读 / 写 / 删 / 关）', async () => {
  assert.equal(DEBUG_BREAKPOINTS_DOMAIN, 'devtools_debug_breakpoints')
  assert.equal(debugBreakpointDomain.version, 1)
  assert.equal(debugBreakpointDomain.layout, 'per-record')

  const rows = new Map()
  let closed = 0
  let tableName = ''
  const table = {
    entries: () => rows.entries(),
    put: async (key, value) => rows.set(key, value),
    delete: async (key) => void rows.delete(key),
  }
  const ctx = {
    get: (name) =>
      name === 'storageDomain'
        ? {
            open: async (domain) => {
              assert.equal(domain, debugBreakpointDomain)
              return {
                table: (name) => {
                  tableName = name
                  return table
                },
                close: async () => {
                  closed += 1
                },
              }
            },
          }
        : undefined,
    logger: { warn: () => assert.fail('打开成功时不该 warn') },
  }
  const store = await openBreakpointStore(ctx)
  assert.notEqual(store, undefined)
  assert.equal(tableName, 'workspaces')
  const file = { workspaceRoot: '/w', breakpoints: [{ path: 'src/Main.java', line: 12 }], muted: false, updatedAt: 1 }
  await store.save(breakpointWorkspaceKeyOf('/w'), file)
  assert.deepEqual(store.load(), [{ key: breakpointWorkspaceKeyOf('/w'), file }])
  await store.remove(breakpointWorkspaceKeyOf('/w'))
  assert.deepEqual(store.load(), [])
  await store.close()
  assert.equal(closed, 1)
})

test('没有 storageDomain 时返回 undefined（调用方降级为纯内存）', async () => {
  const store = await openBreakpointStore({ get: () => undefined, logger: { warn() {} } })
  assert.equal(store, undefined)
})

test('debugToggle / debugUpdate / debugClear 都同步落盘；重启后的新服务从存储回读', async () => {
  const rows = new Map()
  const store = fakeStore(rows)
  const first = lightweightService(store)

  let state = await first.debugToggleBreakpoint.call(first, SCOPE, 'src\\Main.java', 12)
  assert.deepEqual(state.breakpoints, [{ path: 'src/Main.java', line: 12 }], '写路径前先归一斜杠')
  assert.equal(rows.size, 1, '增加断点后立刻有存储记录')
  const [key] = rows.keys()
  assert.equal(key, breakpointWorkspaceKeyOf('/w'))
  assert.deepEqual(rows.get(key).breakpoints, [{ path: 'src/Main.java', line: 12 }])
  assert.equal(rows.get(key).muted, false)
  assert.equal(typeof rows.get(key).updatedAt, 'number')

  state = await first.debugUpdateBreakpoint.call(first, SCOPE, 'src/Main.java', 12, {
    condition: ' count > 2 ',
    hitCondition: '>= 3',
    logMessage: 'i={i}',
  })
  assert.deepEqual(state.breakpoints[0], {
    path: 'src/Main.java',
    line: 12,
    condition: 'count > 2',
    hitCondition: '>= 3',
    logMessage: 'i={i}',
  })
  assert.deepEqual(rows.get(key).breakpoints, [
    { path: 'src/Main.java', line: 12, condition: 'count > 2', hitCondition: '>= 3', logMessage: 'i={i}' },
  ])

  // 模拟宿主 / 插件重启：新的服务实例，空的内存注册表，同一份磁盘记录。
  const restartedStore = fakeStore(rows)
  const second = lightweightService(restartedStore)
  second.debugBreakpoints.clear()
  const restored = second.attachBreakpointStore.call(second, restartedStore)
  assert.equal(restored, 1)
  assert.deepEqual(second.debugStateFor('/w').breakpoints, [
    { path: 'src/Main.java', line: 12, condition: 'count > 2', hitCondition: '>= 3', logMessage: 'i={i}' },
  ])
  assert.equal(second.debugStateFor('/w').muted, false)
  // 回读出来的 `applied` 必须是"尚未尝试"，不能带上一台 JVM 的旧结果。
  assert.equal(second.debugStateFor('/w').breakpoints[0].applied, undefined)

  // 清空后存储记录被删掉（不是留下空文档）。
  const cleared = await second.debugClearBreakpoints.call(second, SCOPE)
  assert.deepEqual(cleared.breakpoints, [])
  assert.equal(rows.size, 0)
})

test('静音断点（忽略断点）持久化：重启后恢复，取消静音写回；静音中清空断点仍保留开关', async () => {
  const rows = new Map()
  const first = lightweightService(fakeStore(rows))
  await first.debugToggleBreakpoint.call(first, SCOPE, 'src/Main.java', 12)

  const muted = await first.debugMuteBreakpoints.call(first, SCOPE, true)
  assert.equal(muted.muted, true)
  const [key] = rows.keys()
  assert.equal(rows.get(key).muted, true, '静音开关必须立刻落盘')
  assert.deepEqual(rows.get(key).breakpoints, [{ path: 'src/Main.java', line: 12 }], '静音不清断点')

  // 模拟宿主 / 插件重启：断点与静音状态一起回读。
  const restarted = lightweightService(fakeStore(rows))
  const restored = restarted.attachBreakpointStore.call(restarted, restarted.debugBreakpointStore)
  assert.equal(restored, 1)
  assert.equal(restarted.debugStateFor('/w').muted, true, '重启后仍然是静音（忽略断点）')

  // 静音期间清空断点：记录不能直接删掉，否则静音开关会在重启后丢失。
  const clearedWhileMuted = await restarted.debugClearBreakpoints.call(restarted, SCOPE)
  assert.deepEqual(clearedWhileMuted.breakpoints, [])
  assert.equal(clearedWhileMuted.muted, true)
  assert.equal(rows.get(key).muted, true)
  assert.deepEqual(rows.get(key).breakpoints, [])

  // 取消静音后写回 false；此时仍无断点，最终清空记录。
  const unmuted = await restarted.debugMuteBreakpoints.call(restarted, SCOPE, false)
  assert.equal(unmuted.muted, false)
  assert.equal(rows.size, 0, '既不静音也没有断点时删除记录')
})

test('取消单条断点也删除持久记录', async () => {
  const store = fakeStore()
  const service = lightweightService(store)
  await service.debugToggleBreakpoint.call(service, SCOPE, 'src/Main.java', 12)
  assert.equal(store.rows.size, 1)
  const state = await service.debugToggleBreakpoint.call(service, SCOPE, 'src/Main.java', 12)
  assert.deepEqual(state.breakpoints, [])
  assert.equal(store.rows.size, 0)
})

test('写失败只 warn，不抛也不回滚内存断点', async () => {
  const warnings = []
  const store = fakeStore(new Map(), { failWrites: true })
  const service = lightweightService(store)
  service.log = { info() {}, debug() {}, warn: (message) => warnings.push(String(message)) }
  const state = await service.debugToggleBreakpoint.call(service, SCOPE, 'src/Main.java', 12)
  assert.deepEqual(state.breakpoints, [{ path: 'src/Main.java', line: 12 }])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /persist failed/u)
})

test('连续修改串行写盘：早的快照不会晚到覆盖新快照', async () => {
  const rows = new Map()
  // 第一次写故意慢 30ms，第二次写立即完成：没有串行化时磁盘会停在旧快照。
  const store = fakeStore(rows, { delay: (index) => (index === 0 ? 30 : 0) })
  const service = lightweightService(store)
  await Promise.all([
    service.debugToggleBreakpoint.call(service, SCOPE, 'src/Main.java', 12),
    service.debugToggleBreakpoint.call(service, SCOPE, 'src/Main.java', 20),
  ])
  const [key] = rows.keys()
  assert.deepEqual(rows.get(key).breakpoints, [
    { path: 'src/Main.java', line: 12 },
    { path: 'src/Main.java', line: 20 },
  ])
  assert.equal(store.writes.length, 2)
})

test('首次回读未完成时，断点端点等它落定（避免重启竞态）', async () => {
  let release
  const ready = new Promise((resolve) => {
    release = resolve
  })
  const store = fakeStore()
  const service = lightweightService(store)
  service.debugBreakpointsReady = ready
  service.readyForBreakpoints = RunsService.prototype.readyForBreakpoints
  const pending = service.debugToggleBreakpoint.call(service, SCOPE, 'src/Main.java', 12)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(service.debugBreakpoints.size, 0, '回读未完成前不能先改注册表（否则可能被旧记录覆盖）')
  release()
  const state = await pending
  assert.deepEqual(state.breakpoints, [{ path: 'src/Main.java', line: 12 }])
})
