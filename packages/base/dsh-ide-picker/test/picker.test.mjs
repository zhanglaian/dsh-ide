/**
 * `dsh-ide-picker` 单测（`node test/...`，与仓库其它测试同风格）。
 *
 * 盯的是"升级窗口里不撞重复服务"这条契约：
 * - seam 空闲 → 只挂**一个**子条目，包名是官方 browse 后端；
 * - seam 被占用 → **等**它释放，而不是跳过（跳过 = 最后没人注册 seam）；
 * - 挂载撞重复服务 → 移除失败子条目、重试，最终挂上；
 * - 等超预算 → 放弃但**不抛错**（本行保持运行，只是降级）；
 * - stop() → 移除子条目并等它退干净（HMR 重载靠这条自愈）。
 *
 * 用假 ctx / 假 loader：本组件的全部行为就是"看 seam + 动 loader"，
 * 真的 cordis 树留到 e2e 里验。
 */
import assert from 'node:assert/strict'

const lib = '../lib/'
const { BROWSE_BACKEND, PICKER_SERVICE, startPickerModule } = await import(`${lib}index.js`)

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param name - 断言名。
 * @param fn - 断言体。
 */
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

/** 记录型日志面。 */
function fakeLog() {
  const lines = []
  return {
    lines,
    info: (message) => lines.push(['info', message]),
    warn: (message) => lines.push(['warn', message]),
    debug: (message) => lines.push(['debug', message]),
  }
}

/**
 * 假 loader：create 返回递增 id，resolve 返回条目，remove 记账。
 *
 * @param options - `failTimes`：前几次 fiber.await() 抛"重复服务"（模拟撞车）。
 * @returns 假 loader 与调用记录。
 */
function fakeLoader(options = {}) {
  let failTimes = options.failTimes ?? 0
  let nextId = 0
  const calls = { create: [], resolve: [], remove: [], dispose: [] }
  const entries = new Map()
  return {
    calls,
    loader: {
      async create(entryOptions) {
        calls.create.push(entryOptions)
        const id = `child-${++nextId}`
        entries.set(id, {
          fiber: {
            async await() {
              if (failTimes > 0) {
                failTimes -= 1
                throw new Error(`service "${PICKER_SERVICE}" has been registered at <BrowseDirectoryPicker>`)
              }
            },
            async dispose() {
              calls.dispose.push(id)
            },
          },
        })
        return id
      },
      resolve(id) {
        calls.resolve.push(id)
        const entry = entries.get(id)
        if (entry === undefined) throw new Error(`cannot resolve entry ${id}`)
        return entry
      },
      remove(id) {
        calls.remove.push(id)
        entries.delete(id)
      },
    },
  }
}

/**
 * 假 ctx：`get(service)` 由调用方决定；loader 用假的。
 *
 * @param loader - 假 loader。
 * @param occupied - 返回 seam 当前实现（undefined = 空闲）。
 * @returns 假上下文。
 */
function fakeContext(loader, occupied = () => undefined) {
  return {
    get: (name) => (name === PICKER_SERVICE ? occupied() : undefined),
    loader,
  }
}

/** 轮询等一个条件成立（真等待；本测试的间隔都是毫秒级）。 */
async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return
    if (Date.now() >= deadline) throw new Error('等待条件超时')
    await new Promise((resolve) => {
      setTimeout(resolve, 5)
    })
  }
}

await check('seam 空闲：立刻挂一个 browse 后端子条目', async () => {
  const { loader, calls } = fakeLoader()
  const log = fakeLog()
  const handle = startPickerModule(fakeContext(loader), { log, retryIntervalMs: 1 })
  assert.equal(await handle.firstAttempt, true)
  assert.deepEqual(calls.create, [{ name: BROWSE_BACKEND }])
  assert.equal(handle.mountedId(), 'child-1')
  assert.equal(calls.remove.length, 0)
  await handle.stop()
})

await check('seam 被占用：等它释放再挂（不是跳过）', async () => {
  const { loader, calls } = fakeLoader()
  const log = fakeLog()
  let occupiedChecks = 0
  const occupied = () => (++occupiedChecks <= 3 ? { kind: 'browse' } : undefined)
  const handle = startPickerModule(fakeContext(loader, occupied), { log, retryIntervalMs: 1 })
  assert.equal(await handle.firstAttempt, false, '第一次尝试时 seam 还被占着')
  await waitFor(() => handle.mountedId() !== undefined)
  assert.deepEqual(calls.create, [{ name: BROWSE_BACKEND }], '释放之后只挂一次')
  await handle.stop()
})

await check('挂载撞重复服务：移除失败子条目后重试，最终挂上', async () => {
  const { loader, calls } = fakeLoader({ failTimes: 1 })
  const log = fakeLog()
  const handle = startPickerModule(fakeContext(loader), { log, retryIntervalMs: 1 })
  assert.equal(await handle.firstAttempt, false, '第一次撞车')
  await waitFor(() => handle.mountedId() !== undefined)
  assert.equal(calls.create.length, 2, '撞车后重试了一次')
  assert.deepEqual(calls.remove, ['child-1'], '失败的那个子条目被移除')
  assert.equal(handle.mountedId(), 'child-2')
  await handle.stop()
})

await check('等超预算：放弃但不抛错，也不留子条目', async () => {
  const { loader, calls } = fakeLoader()
  const log = fakeLog()
  const handle = startPickerModule(fakeContext(loader, () => ({ kind: 'native' })), {
    log,
    retryIntervalMs: 2,
    waitBudgetMs: 15,
  })
  assert.equal(await handle.firstAttempt, false)
  await waitFor(() => log.lines.some(([level]) => level === 'warn'))
  assert.equal(calls.create.length, 0, 'seam 一直被占，一次都没挂')
  assert.equal(handle.mountedId(), undefined)
  await handle.stop()
})

await check('stop()：移除子条目并等 fiber 退干净', async () => {
  const { loader, calls } = fakeLoader()
  const log = fakeLog()
  const handle = startPickerModule(fakeContext(loader), { log, retryIntervalMs: 1 })
  assert.equal(await handle.firstAttempt, true)
  await handle.stop()
  assert.deepEqual(calls.remove, ['child-1'])
  assert.deepEqual(calls.dispose, ['child-1'])
  assert.equal(handle.mountedId(), undefined)
})

process.stdout.write(`\ndsh-devtools-picker: ${passed} 通过，${failed} 失败\n`)
if (failed > 0) process.exitCode = 1
