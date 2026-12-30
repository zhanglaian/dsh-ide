/**
 * 票 15：`vue-dev` 运行类型 + 浏览器调试适配器的纯函数单测。
 *
 * 覆盖：
 * - 运行模板的形状（`via: 'command'` / `debuggable` / `debugTarget: 'browser'` /
 *   `argvAtLaunch`）与 argv 解析（有命令原样返回、没命令给可读失败）；
 * - 页面地址只认 `port.expected`（不猜）；
 * - 注册适配器后 `debuggable('App.vue')` 为真（注册表投影，核心零改动）；
 * - `createBackend` 把 `{ root, url, origin, port, headless }` 交给 `connectBrowser`；
 * - `inspect()` 的浏览器可发现性 / 缺 Chrome 的可读原因。
 *
 * 不联网、不启动真 Chrome：连接 / 查找 / 等 dev server 全部注入假实现。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const lib = new URL('../lib/', import.meta.url).pathname
const {
  VUE_DEV_MISSING_ARGV_REASON,
  VUE_RUN_TYPE_ID,
  VUE_RUN_VIA_ID,
  createVueRunDomain,
  resolveVueDevArgv,
} = await import(`${lib}run.js`)
const {
  VUE_DEBUG_ADAPTER_ID,
  VUE_DEBUG_CAPABILITIES,
  createVueDebugAdapter,
  findFreeBrowserPort,
  waitForDevServer,
} = await import(`${lib}debug/browser.js`)
const { browserDebugPageUrlOf } = await import('@zhangzhian/dsh-ide-shared/debug')

/** 一条最小的 `vue-dev` 配置（只填测试关心的事实）。 */
function vueConfig(overrides = {}) {
  return {
    id: 'cfg_vue',
    name: 'Vue app',
    kind: VUE_RUN_TYPE_ID,
    origin: 'dialog',
    cwd: '',
    run: { via: VUE_RUN_VIA_ID, argv: ['npm', 'run', 'dev'], display: 'npm run dev' },
    programArgs: [],
    vmArgs: [],
    env: {},
    port: { mode: 'auto', expected: 5173 },
    maxInstances: 1,
    createdAt: '',
    updatedAt: '',
    ...overrides,
  }
}

/** 假的调试后端（只需要标准要求的 `dispose`）。 */
function fakeBackend() {
  return { disposed: 0, dispose() { this.disposed += 1 } }
}

test('★ vue-dev 模板：命令 + 浏览器调试目标 + 启动时算 argv', () => {
  const contributor = createVueRunDomain()
  assert.equal(contributor.id, 'lang-vue')
  assert.equal(contributor.runTypes.length, 1)
  assert.equal(contributor.vias, undefined, '执行策略复用 core 的 command')
  const runType = contributor.runTypes[0]
  assert.equal(runType.id, VUE_RUN_TYPE_ID)
  assert.equal(runType.via, VUE_RUN_VIA_ID)
  assert.equal(runType.toolchainKind, 'node')
  assert.equal(runType.debuggable, true, 'Vue 项目要出现「调试」动作')
  assert.equal(runType.debugTarget, 'browser', '调试目标是页面，不是 dev server 进程')
  assert.equal(runType.argvAtLaunch, true, '通用 command 策略要靠模板声明空 argv 合法')
  assert.equal(typeof runType.resolveArgv, 'function')
})

test('★ vue-dev argv：配置里的命令原样使用；没有命令给可读失败', async () => {
  const argv = await resolveVueDevArgv({
    root: '/w',
    config: vueConfig(),
    toolchain: { runtime: undefined },
    platform: 'linux',
  })
  assert.deepEqual(argv, { ok: true, argv: ['npm', 'run', 'dev'], display: 'npm run dev' })

  const empty = await resolveVueDevArgv({
    root: '/w',
    config: vueConfig({ run: { via: VUE_RUN_VIA_ID, argv: [], display: '' } }),
    toolchain: { runtime: undefined },
    platform: 'linux',
  })
  assert.deepEqual(empty, { ok: false, reason: VUE_DEV_MISSING_ARGV_REASON })
  assert.match(empty.reason, /npm run dev/u, '失败要告诉用户填什么')
})

test('★ 页面地址：只认 expected port（不猜 argv / 日志）', () => {
  assert.equal(browserDebugPageUrlOf({ port: { mode: 'auto', expected: 5173 } }), 'http://localhost:5173')
  assert.equal(browserDebugPageUrlOf({ port: { mode: 'off', expected: 3000 } }), 'http://localhost:3000')
  assert.equal(browserDebugPageUrlOf({ port: { mode: 'auto' } }), undefined, '没有端口不猜')
  assert.equal(browserDebugPageUrlOf({}), undefined)
  assert.equal(browserDebugPageUrlOf({ port: { mode: 'auto', expected: 70_000 } }), undefined)
})

test('★ createBackend：等页面可达 → 选空闲端口 → connectBrowser 拿页面后端', async () => {
  const backend = fakeBackend()
  const connects = []
  const waited = []
  const adapter = createVueDebugAdapter({
    connectBrowser: async (options) => {
      connects.push(options)
      return backend
    },
    findBrowserPort: async () => 9333,
    waitForDevServer: async (url) => {
      waited.push(url)
    },
  })
  assert.equal(adapter.id, VUE_DEBUG_ADAPTER_ID)
  assert.equal(adapter.target, 'browser')
  assert.deepEqual(adapter.capabilities, VUE_DEBUG_CAPABILITIES)
  const result = await adapter.createBackend({
    root: '/w',
    platform: 'linux',
    mode: 'attach',
    url: 'http://localhost:5173/src/App.vue',
    cwd: 'vue',
  })
  assert.equal(result, backend)
  assert.deepEqual(waited, ['http://localhost:5173/src/App.vue'], '先等 dev server 起来')
  assert.deepEqual(
    connects,
    [
      {
        root: '/w',
        origin: 'http://localhost:5173',
        url: 'http://localhost:5173/src/App.vue',
        port: 9333,
        headless: false,
        basePath: 'vue',
      },
    ],
    'connectBrowser 拿到工作区根 + origin + 完整页面 URL + 项目根 basePath + 适配器选的端口',
  )
})

test('★ createBackend：没有页面 URL 给可读失败（不启动浏览器）', async () => {
  const adapter = createVueDebugAdapter({
    connectBrowser: async () => fakeBackend(),
    findBrowserPort: async () => 9333,
    waitForDevServer: async () => undefined,
  })
  await assert.rejects(
    () => adapter.createBackend({ root: '/w', platform: 'linux', mode: 'attach' }),
    /needs the page URL/u,
  )
})

test('★ inspect：Chrome 可发现为可用；找不到时给可读原因', () => {
  const available = createVueDebugAdapter({ findBrowser: () => '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
  assert.deepEqual(available.inspect(), { available: true })

  const missing = createVueDebugAdapter({
    findBrowser: () => {
      throw new Error('no Chrome/Chromium executable was found; set VUE_BROWSER_PATH')
    },
  })
  assert.deepEqual(missing.inspect(), {
    available: false,
    reason: 'no Chrome/Chromium executable was found; set VUE_BROWSER_PATH',
  })
})

test('★ 空闲端口 / 等 dev server 的默认实现可用于真机（不启动 Chrome）', async () => {
  const port = await findFreeBrowserPort()
  assert.ok(Number.isInteger(port) && port > 0 && port < 65_536, `端口应是合法值，实际 ${String(port)}`)
  await assert.rejects(
    () => waitForDevServer('http://127.0.0.1:1/', { timeoutMs: 300, retryDelayMs: 50 }),
    /did not become reachable/u,
  )
})
