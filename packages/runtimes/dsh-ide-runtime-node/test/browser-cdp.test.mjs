/**
 * 票 14：浏览器页面调试后端的自动化回归。
 *
 * 不联网、不启动真 Chrome：
 * - `/json/list` 用假 fetch；
 * - 页面 WebSocket 用假 socket（记录出站命令、按脚本回响应 / 推事件）；
 * - Chrome 进程用假 spawn（只记 argv 与 kill）。
 *
 * 真机证据（真 Chrome + sourcemap 断点命中）在票 Comments 的 spike 结论里。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  CHROME_PROFILE_DIR,
  browserLaunchArgs,
  connectBrowser,
  findBrowserExecutable,
} from '../lib/debug/browser.js'

const ORIGIN = 'http://127.0.0.1:5173'
const PAGE_WS = 'ws://127.0.0.1:9222/devtools/page/PAGE-1'

/** 让已排队的微任务 / 事件先跑完。 */
function tick() {
  return new Promise((resolve) => setImmediate(resolve))
}

/** 轮询到条件成立（map 异步加载 / 重放是微任务链）。 */
async function waitFor(predicate, label, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await tick()
  }
  assert.fail(`timed out waiting for ${label}`)
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

function sourceMapDataUri(map) {
  return `data:application/json;charset=utf-8;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`
}

/**
 * `.vue` 的缩水 sourcemap：生成脚本第 2/3 行（0-based 1/2）分别对应原始
 * `.vue` 第 5/6 行（0-based 4/5）。source 带 `?t=`，钉住查询串剥离。
 */
const VUE_MAP = {
  version: 3,
  file: 'App.vue',
  sources: ['/src/App.vue?t=123'],
  mappings: ';AAIA;AACA',
}
const VUE_SCRIPT = {
  scriptId: 's-app',
  url: `${ORIGIN}/src/App.vue?t=1700000000000`,
  sourceMapURL: sourceMapDataUri(VUE_MAP),
}

/** 假 WebSocket：足够让 `CdpSession` 认为自己在跟页面说话。 */
class FakeSocket {
  constructor({ scripts = [], handler } = {}) {
    this.url = undefined
    this.readyState = 0
    this.sent = []
    this.closeCount = 0
    this.listeners = new Map()
    this.scripts = scripts
    this.setBreakpoints = []
    this.removedBreakpoints = []
    this.breakpointCount = 0
    this.handler = handler
    queueMicrotask(() => {
      this.readyState = 1
      this.emit('open', {})
    })
  }

  addEventListener(type, listener) {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener)
  }

  emit(type, event) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event)
  }

  send(text) {
    const message = JSON.parse(text)
    this.sent.push(message)
    if (this.handler !== undefined) this.handler(message, this)
    else this.defaultRespond(message, this)
  }

  close() {
    if (this.readyState === 3) return
    this.closeCount += 1
    this.readyState = 3
    this.emit('close', { code: 1000, reason: 'disposed' })
  }

  defaultRespond(message, socket) {
    if (message.method === 'Debugger.enable') {
      socket.respond(message.id, { debuggerId: 'fake' })
      // Chrome 在 Debugger.enable 之后回放已解析脚本。
      for (const script of socket.scripts) {
        queueMicrotask(() => socket.serverEvent('Debugger.scriptParsed', { ...script, executionContextId: 1 }))
      }
      return
    }
    if (message.method === 'Debugger.setBreakpoint') {
      socket.setBreakpoints.push(message.params)
      socket.breakpointCount += 1
      socket.respond(message.id, {
        breakpointId: `bp-${String(socket.breakpointCount)}`,
        actualLocation: message.params.location,
      })
      return
    }
    if (message.method === 'Debugger.removeBreakpoint') {
      socket.removedBreakpoints.push(message.params.breakpointId)
      socket.respond(message.id, {})
      return
    }
    socket.respond(message.id, {})
  }

  respond(id, result) {
    queueMicrotask(() => this.emit('message', { data: JSON.stringify({ id, result }) }))
  }

  serverEvent(method, params = {}) {
    this.emit('message', { data: JSON.stringify({ method, params }) })
  }

  methods() {
    return this.sent.map((message) => message.method)
  }
}

function fakeBrowser() {
  return {
    pid: 4242,
    signals: [],
    kill(signal) {
      this.signals.push(signal)
      return true
    },
    // 真 ChildProcess 有 once；假进程不触发事件即可。
    once() {
      return this
    },
  }
}

/** 默认 `/json/list`：立即给出一个匹配 origin 的页面。 */
function pageList(pageUrl = `${ORIGIN}/`) {
  return [{ id: 'page-1', type: 'page', url: pageUrl, webSocketDebuggerUrl: PAGE_WS }]
}

/**
 * 启动一个假浏览器后端。
 *
 * @returns 后端 + 假 socket / 进程 + 所有 fetch 过的 URL。
 */
async function startBrowser(t, options = {}) {
  const socket = new FakeSocket({ scripts: options.scripts, handler: options.handler })
  const homeDir = options.homeDir ?? mkdtempSync(join(tmpdir(), 'dsh-browser-'))
  if (options.homeDir === undefined) {
    t.after(() => rmSync(homeDir, { recursive: true, force: true }))
  }
  const spawned = []
  const spawnProcess =
    options.spawnProcess ??
    ((command, args) => {
      const process = fakeBrowser()
      process.command = command
      process.args = args
      spawned.push(process)
      return process
    })
  const fetchCalls = []
  const fetchImpl =
    options.fetchImpl ??
    (async (url) => {
      fetchCalls.push(url)
      return jsonResponse(pageList(options.pageUrl))
    })
  const backend = await connectBrowser({
    root: options.root,
    origin: options.origin ?? ORIGIN,
    ...(options.url === undefined ? {} : { url: options.url }),
    ...(options.basePath === undefined ? {} : { basePath: options.basePath }),
    port: options.port ?? 9222,
    headless: options.headless ?? true,
    browserPath: '/Applications/Fake Chrome.app/Contents/MacOS/Google Chrome',
    timeoutMs: options.timeoutMs ?? 1_000,
    retryDelayMs: options.retryDelayMs ?? 1,
    requestTimeoutMs: options.requestTimeoutMs ?? 1_000,
    homeDir,
    exists: options.exists ?? (() => true),
    spawn: spawnProcess,
    fetch: (url, init) => {
      fetchCalls.push(url)
      return fetchImpl(url, init)
    },
    createWebSocket: (url) => {
      socket.url = url
      return socket
    },
    ...(options.log === undefined ? {} : { log: options.log }),
  })
  t.after(() => backend.dispose())
  await tick()
  return { backend, socket, browser: spawned[0], spawned, fetchCalls, homeDir }
}

/** 建一个临时工作区。 */
function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-browser-root-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// ─────────────────────────── 可执行文件 / argv ───────────────────────────

test('可执行文件：VUE_BROWSER_PATH 优先，其次 macOS Chrome，再 PATH 上的 chrome/chromium', () => {
  const macPath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  assert.equal(
    findBrowserExecutable({
      platform: 'darwin',
      env: { VUE_BROWSER_PATH: '/custom/chrome', PATH: '/usr/bin' },
      exists: (candidate) => candidate === '/custom/chrome' || candidate === macPath,
    }),
    '/custom/chrome',
  )
  assert.equal(
    findBrowserExecutable({
      platform: 'darwin',
      env: { PATH: '/usr/bin' },
      exists: (candidate) => candidate === macPath,
    }),
    macPath,
  )
  assert.equal(
    findBrowserExecutable({
      platform: 'linux',
      env: { PATH: '/usr/bin:/opt/browsers' },
      exists: (candidate) => candidate === '/opt/browsers/chromium',
    }),
    '/opt/browsers/chromium',
  )
  assert.throws(
    () => findBrowserExecutable({ platform: 'linux', env: { PATH: '/usr/bin' }, exists: () => false }),
    /no Chrome\/Chromium executable was found; set VUE_BROWSER_PATH/u,
  )
  assert.throws(
    () =>
      findBrowserExecutable({
        browserPath: '/missing/chrome',
        env: {},
        exists: () => false,
      }),
    /the browser executable "\/missing\/chrome" does not exist/u,
  )
})

test('Chrome argv：托管 profile、固定 flag、headless 可开关，URL 在最后', () => {
  const base = { port: 9333, userDataDir: '/home/.dsh/dshIDE/chrome-profile', url: `${ORIGIN}/app` }
  assert.deepEqual(browserLaunchArgs(base), [
    '--remote-debugging-port=9333',
    '--user-data-dir=/home/.dsh/dshIDE/chrome-profile',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    `${ORIGIN}/app`,
  ])
  assert.deepEqual(browserLaunchArgs({ ...base, headless: true }), [
    '--remote-debugging-port=9333',
    '--user-data-dir=/home/.dsh/dshIDE/chrome-profile',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--headless=new',
    `${ORIGIN}/app`,
  ])
})

test('启动：spawn 收到查找出的可执行文件与 argv；profile 落在托管 home 下', async (t) => {
  const root = workspace(t)
  const { backend, browser, homeDir } = await startBrowser(t, {
    root,
    url: `${ORIGIN}/app?x=1`,
    headless: true,
  })
  assert.equal(backend.browserPid, 4242, '后端记住自己 spawn 的 pid（dispose 只回收这个）')
  assert.equal(browser.command, '/Applications/Fake Chrome.app/Contents/MacOS/Google Chrome')
  assert.deepEqual(browser.args, [
    '--remote-debugging-port=9222',
    `--user-data-dir=${join(homeDir, CHROME_PROFILE_DIR)}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--headless=new',
    `${ORIGIN}/app?x=1`,
  ])
  assert.deepEqual(browser.signals, [])
})

test('启动：缺浏览器给可读错误，不 spawn', async (t) => {
  const root = workspace(t)
  let spawned = false
  await assert.rejects(
    connectBrowser({
      root,
      origin: ORIGIN,
      port: 9222,
      browserPath: '/missing/chrome',
      exists: () => false,
      homeDir: mkdtempSync(join(tmpdir(), 'dsh-browser-')),
      spawn: () => {
        spawned = true
        return fakeBrowser()
      },
      fetch: async () => jsonResponse(pageList()),
    }),
    /the browser executable "\/missing\/chrome" does not exist/u,
  )
  assert.equal(spawned, false)
})

test('启动：origin 非法 / 页面 URL 跨源时早失败', async (t) => {
  const root = workspace(t)
  await assert.rejects(
    connectBrowser({
      root,
      origin: `${ORIGIN}/app`,
      port: 9222,
      browserPath: '/chrome',
      exists: () => true,
      homeDir: mkdtempSync(join(tmpdir(), 'dsh-browser-')),
      fetch: async () => jsonResponse([]),
    }),
    /must not include a path or query/u,
  )
  await assert.rejects(
    connectBrowser({
      root,
      origin: ORIGIN,
      url: 'http://127.0.0.1:9999/',
      port: 9222,
      browserPath: '/chrome',
      exists: () => true,
      homeDir: mkdtempSync(join(tmpdir(), 'dsh-browser-')),
      fetch: async () => jsonResponse([]),
    }),
    /is not under the configured origin/u,
  )
})

// ─────────────────────────── 发现 / attach ───────────────────────────

test('发现：轮询到页面出现；多页面优先路径精确匹配', async (t) => {
  const root = workspace(t)
  let attempts = 0
  const fetchImpl = async () => {
    attempts += 1
    if (attempts === 1) return jsonResponse([{ type: 'page', url: 'about:blank' }])
    return jsonResponse([
      {
        type: 'page',
        url: `${ORIGIN}/other`,
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/OTHER',
      },
      {
        type: 'page',
        url: `${ORIGIN}/app?x=1`,
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/APP',
      },
      {
        type: 'page',
        url: `${ORIGIN}/`,
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/ROOT',
      },
    ])
  }
  const { socket } = await startBrowser(t, { root, url: `${ORIGIN}/app`, fetchImpl })
  assert.equal(attempts, 2)
  assert.equal(socket.url, 'ws://127.0.0.1:9222/devtools/page/APP')
})

test('发现：没有匹配页面时按超时给可读错误并回收浏览器', async (t) => {
  const root = workspace(t)
  const fetchImpl = async () =>
    jsonResponse([{ type: 'page', url: 'http://127.0.0.1:9999/', webSocketDebuggerUrl: PAGE_WS }])
  let browser
  await assert.rejects(
    connectBrowser({
      root,
      origin: ORIGIN,
      port: 9222,
      browserPath: '/chrome',
      exists: () => true,
      homeDir: mkdtempSync(join(tmpdir(), 'dsh-browser-')),
      timeoutMs: 40,
      retryDelayMs: 5,
      spawn: () => {
        browser = fakeBrowser()
        return browser
      },
      fetch: fetchImpl,
      createWebSocket: () => {
        throw new Error('must not connect')
      },
    }),
    /could not attach to the browser page .*could not reach the browser's DevTools endpoint/u,
  )
  assert.deepEqual(browser.signals, ['SIGTERM'])
})

test('attach：按 Runtime / Debugger / Page 顺序握手，并连页面的 WebSocket', async (t) => {
  const root = workspace(t)
  const { socket } = await startBrowser(t, { root })
  assert.deepEqual(socket.methods().slice(0, 3), ['Runtime.enable', 'Debugger.enable', 'Page.enable'])
  assert.equal(socket.url, PAGE_WS)
})

// ─────────────────────────── URL / 断点 / sourcemap ───────────────────────────

test('sourcemap 断点：工作区 .vue 行 → 生成脚本位置（脚本 URL 的 ?t= 与 source 的查询都剥离）', async (t) => {
  const root = workspace(t)
  const { backend, socket } = await startBrowser(t, { root, scripts: [VUE_SCRIPT] })
  const result = await backend.setBreakpoint({ path: 'src/App.vue', line: 5 })
  assert.deepEqual(result, { ok: true, location: 'browser:src/App.vue:5' })
  assert.deepEqual(socket.setBreakpoints, [
    { location: { scriptId: 's-app', lineNumber: 1, columnNumber: 0 } },
  ])
})

test('项目子目录（basePath）：URL 的 /src/App.vue 映射到工作区 vue/src/App.vue', async (t) => {
  const root = workspace(t)
  const { backend, socket } = await startBrowser(t, { root, scripts: [VUE_SCRIPT], basePath: 'vue' })
  const result = await backend.setBreakpoint({ path: 'vue/src/App.vue', line: 5 })
  assert.deepEqual(result, { ok: true, location: 'browser:vue/src/App.vue:5' })
  assert.deepEqual(
    socket.setBreakpoints,
    [{ location: { scriptId: 's-app', lineNumber: 1, columnNumber: 0 } }],
    '项目在子目录时，URL 路径按 basePath 映射后才找得到断点',
  )
})

test('项目子目录（basePath）：暂停帧也映射回 vue/src/App.vue（不是 src/App.vue）', async (t) => {
  const root = workspace(t)
  const { backend, socket } = await startBrowser(t, { root, scripts: [VUE_SCRIPT], basePath: 'vue' })
  const events = []
  backend.onEvent((event) => events.push(event))
  await backend.setBreakpoint({ path: 'vue/src/App.vue', line: 5 })
  socket.serverEvent('Debugger.paused', {
    reason: 'other',
    hitBreakpoints: ['bp-1'],
    callFrames: [
      {
        callFrameId: 'frame-0',
        functionName: 'setup',
        url: '',
        location: { scriptId: 's-app', lineNumber: 1, columnNumber: 0 },
        scopeChain: [],
      },
    ],
  })
  await tick()
  const frames = await backend.frames()
  assert.deepEqual(
    frames.frames.map((frame) => ({ path: frame.path, line: frame.line })),
    [{ path: 'vue/src/App.vue', line: 5 }],
  )
})

test('sourcemap 断点：没有映射的原始行不下发（不猜生成行）', async (t) => {
  const root = workspace(t)
  const { backend, socket } = await startBrowser(t, { root, scripts: [VUE_SCRIPT] })
  const result = await backend.setBreakpoint({ path: 'src/App.vue', line: 99 })
  assert.equal(result.ok, true, '断点先接受，等脚本/映射到达后再解析')
  assert.deepEqual(socket.setBreakpoints, [])
})

test('普通脚本：没有 sourcemap 时按同路径脚本的生成行下发', async (t) => {
  const root = workspace(t)
  const script = { scriptId: 's-main', url: `${ORIGIN}/src/main.js` }
  const { backend, socket } = await startBrowser(t, { root, scripts: [script] })
  const result = await backend.setBreakpoint({ path: 'src/main.js', line: 3 })
  assert.equal(result.ok, true)
  assert.deepEqual(socket.setBreakpoints, [
    { location: { scriptId: 's-main', lineNumber: 2, columnNumber: 0 } },
  ])
})

test('外部 sourcemap：同源 http URL 异步取图，取到后断点才下发', async (t) => {
  const root = workspace(t)
  const mapUrl = `${ORIGIN}/src/App.vue.map`
  const script = {
    scriptId: 's-app',
    url: `${ORIGIN}/src/App.vue?t=1`,
    sourceMapURL: mapUrl,
  }
  const fetchImpl = async (url) => {
    if (url.endsWith('/json/list')) return jsonResponse(pageList())
    if (url === mapUrl) {
      return jsonResponse(VUE_MAP)
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  const { backend, socket, fetchCalls } = await startBrowser(t, { root, scripts: [script], fetchImpl })
  const result = await backend.setBreakpoint({ path: 'src/App.vue', line: 5 })
  assert.equal(result.ok, true)
  assert.ok(fetchCalls.includes(mapUrl))
  assert.deepEqual(socket.setBreakpoints, [
    { location: { scriptId: 's-app', lineNumber: 1, columnNumber: 0 } },
  ])
})

test('跨源 sourcemap 不取、不下发（sourceMapURL 是页面给的，不能替它访问任意主机）', async (t) => {
  const root = workspace(t)
  const script = {
    scriptId: 's-app',
    url: `${ORIGIN}/src/App.vue`,
    sourceMapURL: 'https://maps.example/app.map',
  }
  const { backend, socket, fetchCalls } = await startBrowser(t, { root, scripts: [script] })
  const result = await backend.setBreakpoint({ path: 'src/App.vue', line: 5 })
  assert.equal(result.ok, true)
  await tick()
  assert.equal(fetchCalls.some((url) => url.startsWith('https://maps.example')), false)
  assert.deepEqual(socket.setBreakpoints, [])
})

test('断点路径在根外 → 可读失败；同一位置重复 setBreakpoint 替换旧 CDP 断点（不留下重复触发）', async (t) => {
  const root = workspace(t)
  const { backend, socket } = await startBrowser(t, { root, scripts: [VUE_SCRIPT] })
  assert.deepEqual(await backend.setBreakpoint({ path: '../escape.vue', line: 1 }), {
    ok: false,
    error: 'breakpoint path is outside the workspace',
  })
  assert.equal(socket.setBreakpoints.length, 0)

  const first = await backend.setBreakpoint({ path: 'src/App.vue', line: 5 })
  const second = await backend.setBreakpoint({ path: 'src/App.vue', line: 5 })
  assert.deepEqual(first, second)
  assert.equal(socket.setBreakpoints.length, 2, '重复调用 = 原地替换：先撤旧再装新')
  assert.deepEqual(socket.removedBreakpoints, ['bp-1'])
})

test('暂停：帧映射回 .vue 原始行，事件按 breakpoint 翻译', async (t) => {
  const root = workspace(t)
  const { backend, socket } = await startBrowser(t, { root, scripts: [VUE_SCRIPT] })
  const events = []
  backend.onEvent((event) => events.push(event))
  const breakpoint = await backend.setBreakpoint({ path: 'src/App.vue', line: 5 })

  socket.serverEvent('Debugger.paused', {
    reason: 'other',
    hitBreakpoints: [socket.breakpointCount === 1 ? 'bp-1' : 'bp-other'],
    callFrames: [
      {
        callFrameId: 'frame-0',
        functionName: 'setup',
        url: '',
        location: { scriptId: 's-app', lineNumber: 1, columnNumber: 0 },
        scopeChain: [],
      },
    ],
  })
  await tick()
  assert.deepEqual(events, [{ kind: 'paused', reason: 'breakpoint' }])
  assert.equal(breakpoint.ok, true)
  assert.deepEqual(await backend.frames(), {
    ok: true,
    frames: [{ index: 0, className: 'App.vue', method: 'setup', line: 5, path: 'src/App.vue' }],
  })
})

test('导航 / HMR：清上下文后新脚本到达时重放断点；同 loader 的 frameNavigated 幂等', async (t) => {
  const root = workspace(t)
  const { backend, socket } = await startBrowser(t, { root, scripts: [VUE_SCRIPT] })
  await backend.setBreakpoint({ path: 'src/App.vue', line: 5 })
  assert.equal(socket.setBreakpoints.length, 1)

  socket.serverEvent('Runtime.executionContextsCleared')
  socket.serverEvent('Debugger.scriptParsed', {
    ...VUE_SCRIPT,
    scriptId: 's-app-2',
  })
  await waitFor(() => socket.setBreakpoints.length === 2, 'breakpoint replay')
  assert.deepEqual(socket.setBreakpoints[1], {
    location: { scriptId: 's-app-2', lineNumber: 1, columnNumber: 0 },
  })

  // 同一份脚本还在：frameNavigated（新 loader）只触发幂等重放，不重复下发。
  socket.serverEvent('Page.frameNavigated', {
    frame: { id: 'F1', loaderId: 'L2', url: `${ORIGIN}/src/App.vue` },
  })
  await tick()
  assert.equal(socket.setBreakpoints.length, 2)
})

test('清理：clearBreakpoint / clearAllBreakpoints 撤掉目标里的 CDP 断点', async (t) => {
  const root = workspace(t)
  const { backend, socket } = await startBrowser(t, { root, scripts: [VUE_SCRIPT] })
  const breakpoint = await backend.setBreakpoint({ path: 'src/App.vue', line: 5 })
  await backend.setBreakpoint({ path: 'src/App.vue', line: 6 })
  assert.equal(socket.setBreakpoints.length, 2)

  await backend.clearBreakpoint({ path: 'src/App.vue', line: 5, location: breakpoint.location })
  assert.deepEqual(socket.removedBreakpoints, ['bp-1'])

  await backend.clearAllBreakpoints()
  assert.deepEqual([...socket.removedBreakpoints].sort(), ['bp-1', 'bp-2'])
})

// ─────────────────────────── 断点增强 ───────────────────────────

test('断点增强：condition/hitCondition/logMessage 进 Debugger.setBreakpoint；更新替换旧断点；bindingCalled 变 output', async (t) => {
  const root = workspace(t)
  const { backend, socket } = await startBrowser(t, { root, scripts: [VUE_SCRIPT] })
  const events = []
  backend.onEvent((event) => events.push(event))

  const first = await backend.setBreakpoint({ path: 'src/App.vue', line: 5, condition: 'x > 1' })
  assert.deepEqual(first, { ok: true, location: 'browser:src/App.vue:5' })
  assert.equal(socket.setBreakpoints.length, 1)
  assert.deepEqual(socket.setBreakpoints[0].location, {
    scriptId: 's-app',
    lineNumber: 1,
    columnNumber: 0,
  })
  const cond1 = socket.setBreakpoints[0].condition
  assert.equal(typeof cond1, 'string')
  assert.match(cond1, /x > 1/u)
  assert.match(cond1, /category:"error"/u)
  assert.equal(cond1.includes('category:"log"'), false)

  const addBinding = socket.sent.find((message) => message.method === 'Runtime.addBinding')
  assert.ok(addBinding, '增强断点要先注册 Runtime.addBinding')
  assert.match(addBinding.params.name, /^__dshDebugBp_/u)

  // 同一位置更新：先撤旧（bp-1），再按新配置装新断点；旧条件不能残留。
  const updated = await backend.setBreakpoint({
    path: 'src/App.vue',
    line: 5,
    hitCondition: '% 2',
    logMessage: 'v={v}',
  })
  assert.deepEqual(updated, first)
  assert.deepEqual(socket.removedBreakpoints, ['bp-1'])
  assert.equal(socket.setBreakpoints.length, 2)
  assert.deepEqual(socket.setBreakpoints[1].location, {
    scriptId: 's-app',
    lineNumber: 1,
    columnNumber: 0,
  })
  const cond2 = socket.setBreakpoints[1].condition
  assert.equal(cond2.includes('x > 1'), false, '旧条件不能留进新断点')
  assert.match(cond2, /c\.n % 2 === 0/u)
  assert.match(cond2, /category:"log"/u)
  assert.match(cond2, /return false;/u)
  assert.equal(
    socket.methods().includes('Debugger.resume'),
    false,
    '浏览器增强断点不能靠暂停后自动恢复',
  )

  // 绑定回调 → output；新断点命中仍正常翻译成 paused。
  socket.serverEvent('Runtime.bindingCalled', {
    name: addBinding.params.name,
    payload: JSON.stringify({ category: 'log', text: 'v=3' }),
  })
  socket.serverEvent('Runtime.bindingCalled', { name: 'other', payload: '{"category":"log","text":"no"}' })
  socket.serverEvent('Debugger.paused', {
    reason: 'other',
    hitBreakpoints: ['bp-2'],
    callFrames: [
      {
        callFrameId: 'frame-0',
        functionName: 'setup',
        url: '',
        location: { scriptId: 's-app', lineNumber: 1, columnNumber: 0 },
        scopeChain: [],
      },
    ],
  })
  await tick()
  assert.deepEqual(events, [
    { kind: 'output', text: 'v=3', category: 'log' },
    { kind: 'paused', reason: 'breakpoint' },
  ])

  // 清除后只移除新的 CDP 断点 id。
  await backend.clearBreakpoint({ path: 'src/App.vue', line: 5 })
  assert.deepEqual(socket.removedBreakpoints, ['bp-1', 'bp-2'])
})

test('断点增强：浏览器非法输入可读失败且不动旧断点；攻击性绑定失败时日志点失败/纯条件可用', async (t) => {
  const root = workspace(t)
  const { backend, socket } = await startBrowser(t, { root, scripts: [VUE_SCRIPT] })
  const installed = await backend.setBreakpoint({ path: 'src/App.vue', line: 5, condition: 'x > 0' })
  assert.equal(installed.ok, true, installed.error)
  const badHit = await backend.setBreakpoint({
    path: 'src/App.vue',
    line: 5,
    hitCondition: '0',
  })
  assert.equal(badHit.ok, false)
  assert.match(badHit.error ?? '', /invalid hit condition/u)
  const badLog = await backend.setBreakpoint({ path: 'src/App.vue', line: 5, logMessage: 'broken {' })
  assert.equal(badLog.ok, false)
  assert.match(badLog.error ?? '', /unclosed '\{' in log message/u)
  assert.equal(socket.setBreakpoints.length, 1, '校验失败不能重装 / 撤掉旧断点')
  assert.deepEqual(socket.removedBreakpoints, [])
  await backend.clearAllBreakpoints()
  assert.deepEqual(socket.removedBreakpoints, ['bp-1'])

  // 目标拒绝 Runtime.addBinding：日志点读失败，纯条件（不依赖回传通道）仍可安装。
  const rejected = await startBrowser(t, {
    root,
    scripts: [VUE_SCRIPT],
    handler: (message, current) => {
      if (message.method === 'Runtime.addBinding') {
        current.respondError(message.id, 'Method not found')
        return
      }
      if (message.method === 'Debugger.enable') {
        current.respond(message.id, { debuggerId: 'fake' })
        for (const script of current.scripts) {
          queueMicrotask(() =>
            current.serverEvent('Debugger.scriptParsed', { ...script, executionContextId: 1 }),
          )
        }
        return
      }
      if (message.method === 'Debugger.setBreakpoint') {
        current.setBreakpoints.push(message.params)
        current.breakpointCount += 1
        current.respond(message.id, {
          breakpointId: `bp-${String(current.breakpointCount)}`,
          actualLocation: message.params.location,
        })
        return
      }
      current.respond(message.id, {})
    },
  })
  const log = await rejected.backend.setBreakpoint({ path: 'src/App.vue', line: 5, logMessage: 'v={v}' })
  assert.equal(log.ok, false)
  assert.match(log.error ?? '', /logpoints need Runtime\.addBinding/u)
  const condition = await rejected.backend.setBreakpoint({
    path: 'src/App.vue',
    line: 5,
    condition: 'x > 0',
  })
  assert.equal(condition.ok, true, condition.error)
  assert.equal(
    rejected.socket.methods().filter((method) => method === 'Runtime.addBinding').length,
    1,
    '绑定尝试失败后不重复发 addBinding',
  )
})

test('断点增强：导航重放同一条件表达式到新脚本，计数键不变（新上下文计数重新开始）', async (t) => {
  const root = workspace(t)
  const { backend, socket } = await startBrowser(t, { root, scripts: [VUE_SCRIPT] })
  await backend.setBreakpoint({
    path: 'src/App.vue',
    line: 5,
    condition: 'x > 1',
    hitCondition: '>= 2',
    logMessage: 'v={v}',
  })
  assert.equal(socket.setBreakpoints.length, 1)
  const firstCondition = socket.setBreakpoints[0].condition

  socket.serverEvent('Runtime.executionContextsCleared')
  socket.serverEvent('Debugger.scriptParsed', { ...VUE_SCRIPT, scriptId: 's-app-2' })
  await waitFor(() => socket.setBreakpoints.length === 2, 'enhanced breakpoint replay')
  assert.equal(socket.setBreakpoints[1].location.scriptId, 's-app-2')
  assert.equal(socket.setBreakpoints[1].condition, firstCondition, '重放沿用同一条件 / 计数器键')
})

test('断点增强：安装还在飞时被替换 → 过期的 CDP 断点被撤掉，不会留下重复触发', async (t) => {
  const root = workspace(t)
  const pendingFirst = []
  const { backend, socket } = await startBrowser(t, {
    root,
    scripts: [VUE_SCRIPT],
    handler: (message, current) => {
      if (message.method === 'Debugger.setBreakpoint') {
        current.setBreakpoints.push(message.params)
        current.breakpointCount += 1
        const reply = () =>
          current.respond(message.id, {
            breakpointId: `bp-${String(current.breakpointCount)}`,
            actualLocation: message.params.location,
          })
        if (current.setBreakpoints.length === 1) pendingFirst.push(reply)
        else reply()
        return
      }
      current.defaultRespond(message, current)
    },
  })
  t.after(() => backend.dispose())

  const firstPromise = backend.setBreakpoint({ path: 'src/App.vue', line: 5 })
  await waitFor(() => socket.setBreakpoints.length === 1, 'first install in flight')
  const secondPromise = backend.setBreakpoint({ path: 'src/App.vue', line: 5, condition: 'x > 1' })
  await tick()
  await tick()
  await tick()
  pendingFirst.shift()()
  const [first, second] = await Promise.all([firstPromise, secondPromise])
  assert.equal(first.ok, true, first.error)
  assert.equal(second.ok, true, second.error)
  assert.equal(socket.setBreakpoints.length, 2)
  assert.equal(socket.setBreakpoints[0].condition, undefined)
  assert.match(socket.setBreakpoints[1].condition, /x > 1/u)
  assert.deepEqual(socket.removedBreakpoints, ['bp-1'], '过期的旧安装必须被撤掉')
  assert.equal(socket.removedBreakpoints.includes('bp-2'), false, '新断点不能被误删')
})

// ─────────────────────────── 生命周期 ───────────────────────────

test('页面关闭：主 frameDetached / WebSocket 关闭各推一帧 exit（不重复）', async (t) => {
  const root = workspace(t)
  const { backend, socket, browser } = await startBrowser(t, { root })
  const events = []
  backend.onEvent((event) => events.push(event))
  socket.serverEvent('Page.frameNavigated', {
    frame: { id: 'F1', loaderId: 'L1', url: `${ORIGIN}/` },
  })
  socket.serverEvent('Page.frameDetached', { frameId: 'F1', reason: 'remove' })
  socket.serverEvent('Page.frameDetached', { frameId: 'F1', reason: 'remove' })
  await tick()
  assert.deepEqual(events, [{ kind: 'exit', reason: 'the browser page closed' }])

  socket.emit('close', { code: 1006, reason: 'target gone' })
  await tick()
  assert.equal(events.length, 1, '页面关闭只推一帧 exit')

  backend.dispose()
  backend.dispose()
  assert.equal(socket.closeCount, 1, 'dispose 必须幂等（只关一次连接）')
  assert.deepEqual(browser.signals, ['SIGTERM'], '只杀我们 spawn 的浏览器，且只杀一次')
  assert.deepEqual(await backend.resume(), {
    ok: false,
    error: 'debug session disposed',
  })
})

test('WebSocket 提前关闭：exit 带关闭原因；dispose 仍然收进程', async (t) => {
  const root = workspace(t)
  const { backend, socket, browser } = await startBrowser(t, { root })
  const events = []
  backend.onEvent((event) => events.push(event))
  socket.emit('close', { code: 1006, reason: 'target gone' })
  await tick()
  assert.deepEqual(events, [
    { kind: 'exit', reason: 'the debugger connection closed (code 1006, target gone)' },
  ])
  backend.dispose()
  assert.deepEqual(browser.signals, ['SIGTERM'])
})
