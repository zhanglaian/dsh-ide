/**
 * **Language Platform v2 真实 Vue 浏览器 CDP 冒烟（env-gated）**。
 *
 * 真实链路：真实 `LanguagePlatform` + `registerVueV2({ debugDeps })` → `vue#vue-debugger`
 * → `resolveDebugExecution` → 真实 `BrowserCdpBackend`（v1 `connectBrowser` 启动的
 * 托管 Chrome）→ 本地真实 HTTP 页面（`index.html` + `app.js`）→ 断点暂停 / 线程 /
 * 调用栈 / 变量 / 求值 / 恢复。
 *
 * ## 测试注入与生产默认的差异（只限浏览器启动方式）
 *
 * 包内 `createVueDebugAdapter` 生产默认 `headless: false`、Chrome profile 在
 * `~/.dsh/dshIDE/chrome-profile`、连接等待 5s。测试为了不弹窗口、不动用户 profile，
 * 通过 `debugDeps.connectBrowser` 包一层**真实 `connectBrowser`**，只覆盖：
 * `headless: true`、`homeDir` 指向临时目录、`timeoutMs: 25000`。其余（Chrome 可执行
 * 查找、远程调试端口、页面发现、CDP 握手、sourcemap/断点逻辑）都是生产实现；
 * `findBrowserPort` / `waitForDevServer` 用生产默认。
 *
 * ## 目标页面与断点时序
 *
 * 页面里的 `app.js` 调 `fetch('/go')`；测试的 HTTP 服务把 `/go` 挂起，直到测试装好
 * 断点并等脚本解析/重放完成（500ms）才放行。断点装在 `app.js` 第 4 行
 * （`return text.length`），放行后 `text === 'ok'`、`text.length === 2`。
 * 测试先等 `/go` 请求到达（说明页面脚本已加载并在运行），再 `setBreakpoint`。
 *
 * ## 环境变量
 *
 * - `DSH_REAL_VUE_DEBUG=1`（必需）：未设置时整个测试 skip；
 * - `DSH_REAL_VUE_DEBUG_BROWSER`（可选）：Chrome/Chromium 可执行文件；未设置时走
 *   生产 `findBrowserExecutable`（`VUE_BROWSER_PATH` → macOS Chrome.app → PATH）；
 * - `DSH_REAL_VUE_DEBUG_TIMEOUT_MS`（可选）：测试超时，默认 120000。
 *
 * 跑法（仓库根目录，需先构建相关 `lib/`）：
 *
 * ```bash
 * DSH_REAL_VUE_DEBUG=1 node --test packages/languages/dsh-ide-lang-vue/test/real-v2-vue-debug.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const ENABLED = process.env.DSH_REAL_VUE_DEBUG === '1'
const BROWSER_PATH = process.env.DSH_REAL_VUE_DEBUG_BROWSER
const TIMEOUT_MS = Number(process.env.DSH_REAL_VUE_DEBUG_TIMEOUT_MS ?? 120_000)

const APP_JS = `async function main() {
  const r = await fetch('/go')
  const text = await r.text()
  return text.length
}
main().then((n) => { console.log('vue debug smoke done', n) })
`

const INDEX_HTML = `<!doctype html>
<html><body><h1>vue debug smoke</h1><script src="/app.js"></script></body></html>
`

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 给一个 promise 加超时（计时器清掉，不拖住测试进程）。 */
async function withTimeout(promise, timeoutMs, message) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** 轮询到条件为真（返回非 undefined / 非 false）；超时抛带标签的错误。 */
async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value !== undefined && value !== false) return value
    await sleep(25)
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)
}

/** 进程是否还活着（signal 0）。 */
function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test(
  '★ 真实 Vue 浏览器 CDP v2 冒烟：registerVueV2 真实 connectBrowser；resolveDebugExecution 返回真实 BrowserCdpBackend；真 Chrome 页面断点/栈/变量/求值/恢复',
  {
    skip: ENABLED ? false : 'set DSH_REAL_VUE_DEBUG=1 to run the real Vue browser CDP v2 smoke',
    timeout: TIMEOUT_MS + 30_000,
  },
  async (t) => {
    const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
    const { resolveDebugExecution } = await import(
      '../../../base/dsh-ide-languages/lib/host/debug-backend.js'
    )
    const { registerVueV2 } = await import('../lib/v2/register.js')
    const { connectBrowser, findBrowserExecutable } = await import(
      '../../../runtimes/dsh-ide-runtime-node/lib/index.js'
    )

    let browserPath
    try {
      browserPath = findBrowserExecutable(
        BROWSER_PATH === undefined || BROWSER_PATH.trim() === ''
          ? {}
          : { browserPath: BROWSER_PATH },
      )
    } catch (error) {
      t.skip(
        `no Chrome/Chromium executable found (${error?.message ?? String(error)}); ` +
          'set DSH_REAL_VUE_DEBUG_BROWSER or VUE_BROWSER_PATH',
      )
      return
    }
    t.diagnostic(`browser=${browserPath}`)

    const root = await mkdtemp(join(tmpdir(), 'dsh-v2-real-vue-debug-'))
    const home = await mkdtemp(join(tmpdir(), 'dsh-v2-real-vue-debug-home-'))
    let platform
    let registration
    let backend
    let offEvents
    let server
    let releaseGo = () => undefined
    let goRequestedResolve = () => undefined
    const goRequested = new Promise((resolve) => {
      goRequestedResolve = resolve
    })
    const logs = []
    let currentStage = 'setup'
    let browserPid
    try {
      await writeFile(join(root, 'index.html'), INDEX_HTML)
      await writeFile(join(root, 'app.js'), APP_JS)

      currentStage = 'start local real HTTP page'
      const goGate = new Promise((resolve) => {
        releaseGo = resolve
      })
      server = createServer(async (request, response) => {
        try {
          const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
          if (pathname === '/go') {
            goRequestedResolve()
            await goGate
            response.writeHead(200, { 'content-type': 'text/plain' })
            response.end('ok')
            return
          }
          if (pathname === '/app.js') {
            response.writeHead(200, { 'content-type': 'application/javascript' })
            response.end(await readFile(join(root, 'app.js')))
            return
          }
          response.writeHead(200, { 'content-type': 'text/html' })
          response.end(await readFile(join(root, 'index.html')))
        } catch {
          response.writeHead(500)
          response.end('error')
        }
      })
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      assert.ok(port > 0, 'the HTTP server did not get a port')
      const url = `http://127.0.0.1:${port}/`

      currentStage = 'registerVueV2 with real connectBrowser'
      const debugDeps = {
        connectBrowser: (options) =>
          connectBrowser({
            ...options,
            headless: true,
            homeDir: home,
            timeoutMs: 25_000,
            browserPath,
            log: (message) => logs.push(message),
          }),
      }
      platform = new LanguagePlatform()
      registration = registerVueV2(platform, { debugDeps })

      const reconcile = platform.reconcile('vue')
      assert.equal(reconcile.ok, true, JSON.stringify(reconcile.issues))
      const selected = platform.selectDebugAdapter('vue', 'browser')
      assert.equal(selected.kind, 'selected')
      assert.equal(selected.provider.id, 'vue#vue-debugger')

      const scenario = {
        id: 'vue-smoke',
        label: 'Vue browser debug smoke',
        languageId: 'vue',
        targetKind: 'browser',
        request: { kind: 'attach' },
        target: { kind: 'browser', url, cwd: root },
      }

      currentStage = 'resolveDebugExecution (waitForDevServer → spawn Chrome → connectBrowser)'
      let resolved
      try {
        resolved = await resolveDebugExecution(platform, { root, scenario })
      } catch (error) {
        throw new Error(`${error?.message ?? String(error)}\n--- browser log ---\n${logs.join('\n')}`)
      }
      assert.equal(
        resolved.ok,
        true,
        resolved.ok ? '' : `${JSON.stringify(resolved.failure)}\n--- browser log ---\n${logs.join('\n')}`,
      )
      assert.equal(resolved.providerId, 'vue#vue-debugger')
      assert.equal(resolved.kind, 'backend')
      backend = resolved.backend
      browserPid = backend.browserPid
      assert.equal(
        backend.constructor?.name,
        'BrowserCdpBackend',
        'resolveDebugExecution must hand back the real BrowserCdpBackend',
      )
      assert.ok(typeof browserPid === 'number' && browserPid > 0, 'BrowserCdpBackend must have a browser pid')
      for (const method of [
        'onEvent',
        'setBreakpoint',
        'clearBreakpoint',
        'resume',
        'threads',
        'frames',
        'variables',
        'evaluate',
        'dispose',
      ]) {
        assert.equal(typeof backend[method], 'function', `backend.${method}`)
      }
      t.diagnostic(`cdp browser backend attached: chrome pid=${browserPid} url=${url}`)

      currentStage = 'wait for /go request (page script loaded and running)'
      await withTimeout(goRequested, 15_000, 'page script to request /go')

      const events = []
      offEvents = backend.onEvent((event) => events.push(event))

      currentStage = 'set breakpoint on real page script'
      const breakpoint = await backend.setBreakpoint({ path: 'app.js', line: 4 })
      assert.equal(breakpoint.ok, true, breakpoint.error)
      // 页面脚本停在 /go 上；给 Debugger.scriptParsed → 断点重放一点时间，再放行。
      await sleep(500)
      releaseGo()

      currentStage = 'wait for paused'
      const paused = await waitFor(
        () => events.find((event) => event.kind === 'paused'),
        15_000,
        'browser breakpoint pause',
      )
      assert.equal(paused.reason, 'breakpoint')

      currentStage = 'inspect paused page'
      const threads = await backend.threads()
      assert.equal(threads.ok, true, threads.error)
      assert.ok(
        threads.threads.some((thread) => thread.name === 'MainThread'),
        JSON.stringify(threads.threads),
      )

      const frames = await backend.frames()
      assert.equal(frames.ok, true, frames.error)
      assert.equal(frames.frames[0]?.path, 'app.js')
      assert.equal(frames.frames[0]?.line, 4)
      assert.equal(frames.frames[0]?.method, 'main')

      const variables = await backend.variables(0)
      assert.equal(variables.ok, true, variables.error)
      const byName = new Map(variables.variables.map((variable) => [variable.name, variable]))
      assert.equal(byName.get('text')?.value, 'ok', JSON.stringify(variables.variables))

      const evaluated = await backend.evaluate(0, 'text.length')
      assert.equal(evaluated.ok, true, evaluated.error)
      assert.equal(evaluated.evaluation?.value, '2')

      currentStage = 'resume paused page'
      const resumed = await backend.resume()
      assert.equal(resumed.ok, true, resumed.error)

      t.diagnostic(
        `provider=${resolved.providerId} kind=${resolved.kind}; paused app.js:4 method=main;` +
          ' variables text="ok"; evaluate text.length=2',
      )
    } catch (error) {
      const detail =
        `stage: ${currentStage}\n` +
        (browserPid === undefined ? '' : `chrome pid=${browserPid}\n`) +
        `--- browser log (tail) ---\n${logs.slice(-30).join('\n')}\n`
      throw new Error(`${detail}${error?.message ?? String(error)}`, { cause: error })
    } finally {
      offEvents?.()
      try {
        backend?.dispose()
      } catch {
        // 清理尽力而为，不掩盖测试失败。
      }
      if (typeof browserPid === 'number' && browserPid > 0) {
        const gone = await waitFor(() => !alive(browserPid), 6_000, 'chrome process exit').catch(
          () => false,
        )
        if (gone === false) {
          try {
            process.kill(browserPid, 'SIGKILL')
          } catch {
            // 已经退出。
          }
        }
      }
      releaseGo()
      if (server !== undefined) {
        server.closeAllConnections?.()
        await new Promise((resolve) => server.close(resolve))
      }
      try {
        registration?.dispose()
      } catch {
        // 清理尽力而为。
      }
      try {
        platform?.dispose()
      } catch {
        // 清理尽力而为。
      }
      await rm(root, { recursive: true, force: true })
      await rm(home, { recursive: true, force: true })
    }
  },
)
