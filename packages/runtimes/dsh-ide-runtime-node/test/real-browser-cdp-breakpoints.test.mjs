/**
 * **真实 Chrome 浏览器 CDP 断点增强冒烟（env-gated）**。
 *
 * 真实 Chrome（headless）+ 真实 `connectBrowser` / `BrowserCdpBackend`：
 * - 日志点（`{expr}` 模板 + `Runtime.addBinding` 回传）真实输出到调试事件，不暂停；
 * - 条件 + 命中次数组合真实暂停在正确迭代（条件先通过再计数）；
 * - 原地更新为日志点后旧条件断点不再触发，且不再暂停；
 * - 页面 `location.reload()` 后断点按新 scriptId 重放、日志点回传仍生效
 *   （验证 `Runtime.addBinding` 的跨执行上下文能力）。
 *
 * ## 环境变量
 *
 * - `DSH_REAL_BROWSER_CDP=1`（必需）：未设置时整个测试 skip；
 * - `DSH_REAL_BROWSER_PATH`（可选）：Chrome / Chromium 可执行文件；
 * - `DSH_REAL_BROWSER_CDP_TIMEOUT_MS`（可选）：等待超时，默认 30000。
 *
 * 跑法（仓库根目录）：
 *
 * ```bash
 * DSH_REAL_BROWSER_CDP=1 node --test \
 *   packages/runtimes/dsh-ide-runtime-node/test/real-browser-cdp-breakpoints.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { connectBrowser, findBrowserExecutable } from '../lib/debug/browser.js'

const ENABLED = process.env.DSH_REAL_BROWSER_CDP === '1'
const WAIT_MS = Number(process.env.DSH_REAL_BROWSER_CDP_TIMEOUT_MS ?? 30_000)

const MAIN_JS = `async function waitForGo() {
  while (true) {
    const res = await fetch('/go', { cache: 'no-store' })
    if (res.ok) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}
async function run() {
  await waitForGo()
  let total = 0
  for (let i = 1; i <= 9; i += 1) {
    total += i
    if (i === 4) console.log('four')
  }
  console.log('done', total)
}
async function main() {
  await run()
  await fetch('/done', { method: 'POST' })
  while (true) {
    const again = await fetch('/again', { cache: 'no-store' })
    if (again.ok) {
      location.reload()
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}
main()
`

const BREAK_LINE = MAIN_JS.split('\n').findIndex((line) => line.includes('total += i')) + 1
assert.ok(BREAK_LINE > 0, 'test fixture must contain the breakpoint line')

const HTML = `<!doctype html>
<html><body><h1>browser cdp breakpoints</h1>
<script type="module" src="/src/main.js?t=1"></script>
</body></html>
`

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = predicate()
    if (value !== undefined && value !== false) return value
    await sleep(20)
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)
}

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  await new Promise((resolve) => server.close(resolve))
  assert.ok(port > 0, 'the OS returned no free loopback port')
  return port
}

/** 本地静态页 + 闸门服务器；页面脚本等 `/go` 放行前不会跑到循环。 */
async function startServer() {
  const state = { gateOpen: false, reloadAllowed: false, goPolls: 0, doneCount: 0, errors: [] }
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const send = (status, body, type = 'text/plain; charset=utf-8') => {
      response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
      response.end(body)
    }
    if (url.pathname === '/') return send(200, HTML, 'text/html; charset=utf-8')
    if (url.pathname === '/src/main.js') return send(200, MAIN_JS, 'text/javascript; charset=utf-8')
    if (url.pathname === '/go') {
      state.goPolls += 1
      return state.gateOpen ? send(200, 'go') : send(503, 'wait')
    }
    if (url.pathname === '/done' && request.method === 'POST') {
      state.doneCount += 1
      return send(200, 'ok')
    }
    if (url.pathname === '/again') {
      return state.reloadAllowed ? send(200, 'again') : send(503, 'not yet')
    }
    if (url.pathname === '/error') {
      state.errors.push(url.searchParams.get('m') ?? 'unknown')
      return send(200, 'ok')
    }
    return send(404, 'not found')
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  const close = () => new Promise((resolve) => server.close(resolve))
  return { state, origin: `http://127.0.0.1:${String(port)}`, port, close }
}

/** 启动一个托管的 headless Chrome 并连上页面后端。 */
async function startBrowser(root, origin) {
  const homeDir = await mkdtemp(join(tmpdir(), 'dsh-real-browser-home-'))
  const debugPort = await freePort()
  const logs = []
  const backend = await connectBrowser({
    root,
    origin,
    url: `${origin}/`,
    port: debugPort,
    headless: true,
    timeoutMs: WAIT_MS,
    retryDelayMs: 50,
    requestTimeoutMs: 5_000,
    homeDir,
    log: (message) => logs.push(message),
  })
  const events = []
  const off = backend.onEvent((event) => events.push(event))
  const cleanup = async () => {
    off()
    try {
      backend.dispose()
    } catch {
      // 清理尽力而为。
    }
    // Chrome 收到 SIGTERM 后还会写一点 profile；rm 重试避免 ENOTEMPTY 掩盖测试失败。
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(
      () => undefined,
    )
  }
  return { backend, events, cleanup, logs }
}

const outputsOf = (events) => events.filter((event) => event.kind === 'output')
const pausedOf = (events) => events.filter((event) => event.kind === 'paused')

test(
  '★ 真实 Chrome CDP 断点增强：日志点/条件/命中次数/原地替换/页面重载重放',
  { skip: ENABLED ? false : 'set DSH_REAL_BROWSER_CDP=1 to run the real Chrome CDP breakpoint smoke', timeout: 180_000 },
  async (t) => {
    let executable
    try {
      executable = findBrowserExecutable()
    } catch (cause) {
      t.skip(cause instanceof Error ? cause.message : String(cause))
      return
    }
    t.diagnostic(`chrome=${executable}`)

    const root = await mkdtemp(join(tmpdir(), 'dsh-real-browser-root-'))
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'main.js'), MAIN_JS)
    const server = await startServer()
    let browser
    try {
      browser = await startBrowser(root, server.origin)
      const { backend, events } = browser
      t.diagnostic(`browser attached; waiting for page module to poll /go (line=${String(BREAK_LINE)})`)
      await waitFor(() => server.state.goPolls >= 1, WAIT_MS, 'page script polling /go')
      await sleep(120)

      // ── 场景 1：条件 + 日志点（真实输出，不暂停）──
      const logpoint = await backend.setBreakpoint({
        path: 'src/main.js',
        line: BREAK_LINE,
        condition: 'i >= 3',
        logMessage: 'log i={i} total={total}',
      })
      assert.equal(logpoint.ok, true, logpoint.error)
      server.state.gateOpen = true
      await waitFor(() => server.state.doneCount >= 1, WAIT_MS, 'page script first run done')
      await waitFor(() => outputsOf(events).length >= 7, WAIT_MS, 'logpoint outputs')
      assert.equal(pausedOf(events).length, 0, '日志点不能暂停')
      assert.deepEqual(
        outputsOf(events).map((output) => output.text),
        [
          'log i=3 total=3',
          'log i=4 total=6',
          'log i=5 total=10',
          'log i=6 total=15',
          'log i=7 total=21',
          'log i=8 total=28',
          'log i=9 total=36',
        ],
      )
      assert.ok(outputsOf(events).every((output) => output.category === 'log'))

      // ── 场景 2：页面 reload → executionContextsCleared → 新脚本重放同一日志点 ──
      // 重放后 Runtime.addBinding 的回调必须在新执行上下文里仍可用。
      events.length = 0
      server.state.gateOpen = false
      server.state.doneCount = 0
      server.state.goPolls = 0
      server.state.reloadAllowed = true
      await waitFor(() => server.state.goPolls >= 1, WAIT_MS, 'reloaded page polling /go')
      await sleep(150)
      server.state.gateOpen = true
      await waitFor(() => server.state.doneCount >= 1, WAIT_MS, 'reloaded page run done')
      await waitFor(() => outputsOf(events).length >= 7, WAIT_MS, 'logpoint outputs after reload')
      assert.equal(pausedOf(events).length, 0, '重载后的日志点仍不能暂停')
      assert.deepEqual(
        outputsOf(events).map((output) => output.text),
        [
          'log i=3 total=3',
          'log i=4 total=6',
          'log i=5 total=10',
          'log i=6 total=15',
          'log i=7 total=21',
          'log i=8 total=28',
          'log i=9 total=36',
        ],
        'reload 后断点按新 scriptId 重放，{expr} 与 binding 在新执行上下文仍生效',
      )
      assert.deepEqual(server.state.errors, [])
      await browser.cleanup()
      browser = undefined

      // ── 场景 3：条件 + 命中次数组合真实暂停，再原地更新为日志点 ──
      const secondServer = await startServer()
      try {
        browser = await startBrowser(root, secondServer.origin)
        const { backend: backend2, events: events2 } = browser
        await waitFor(() => secondServer.state.goPolls >= 1, WAIT_MS, 'second page polling /go')
        await sleep(120)
        const installed = await backend2.setBreakpoint({
          path: 'src/main.js',
          line: BREAK_LINE,
          condition: 'i >= 4',
          hitCondition: '== 2',
        })
        assert.equal(installed.ok, true, installed.error)
        secondServer.state.gateOpen = true
        await waitFor(() => pausedOf(events2)[0], WAIT_MS, 'browser conditional+hit pause')
        assert.equal(pausedOf(events2).length, 1)
        const frames = await backend2.frames()
        assert.equal(frames.ok, true, frames.error)
        assert.equal(frames.frames[0]?.path, 'src/main.js')
        assert.equal(frames.frames[0]?.line, BREAK_LINE, 'sourcemap 原样映射（普通脚本同路径）')
        const iValue = await backend2.evaluate(0, 'i')
        assert.equal(iValue.ok, true, iValue.error)
        assert.equal(iValue.evaluation?.value, '5', '条件先通过再计数：i=4 计 1，i=5 计 2 才暂停')
        const totalValue = await backend2.evaluate(0, 'total')
        assert.equal(totalValue.ok, true, totalValue.error)
        assert.equal(totalValue.evaluation?.value, '10')

        // 暂停中原地替换为日志点：旧条件 + 命中次数断点必须撤掉，恢复后不能再暂停。
        const updated = await backend2.setBreakpoint({
          path: 'src/main.js',
          line: BREAK_LINE,
          logMessage: 'after i={i}',
        })
        assert.equal(updated.ok, true, updated.error)
        events2.length = 0
        const resumed = await backend2.resume()
        assert.equal(resumed.ok, true, resumed.error)
        await waitFor(() => secondServer.state.doneCount >= 1, WAIT_MS, 'second page run done')
        await waitFor(() => outputsOf(events2).length >= 1, WAIT_MS, 'replacement logpoint outputs')
        assert.equal(pausedOf(events2).length, 0, '替换后的日志点与旧断点都不能再暂停')
        assert.deepEqual(
          outputsOf(events2).map((output) => output.text),
          ['after i=6', 'after i=7', 'after i=8', 'after i=9'],
          '恢复后从当前语句继续（i=5 不重入），后续 i=6..9 输出日志',
        )
      } finally {
        if (browser !== undefined) await browser.cleanup()
        await secondServer.close()
      }
    } catch (cause) {
      const logs = browser?.logs?.join('\n') ?? ''
      throw new Error(`${cause?.message ?? String(cause)}\nbackend logs:\n${logs}`, { cause })
    } finally {
      if (browser !== undefined) await browser.cleanup()
      await server.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)
