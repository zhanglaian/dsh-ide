/**
 * 语言服务显式生命周期回归（真实 LSP 子进程 + 真实状态端点）。
 *
 * 锁定用户可见语义：
 * - `stop` 后服务保持停止，下一次语言请求不能偷偷把它懒启动；
 * - `start` 立即拉起并恢复服务；
 * - `restart` 立即重建进程（PID 改变），不是只释放会话等下一次请求；
 * - 停止 / 启动 / 重启后 `GET /servers` 与实际会话一致。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  makeCallContext,
  makeDocumentSource,
  makeFakeLspProvider,
  makeTempWorkspace,
  readLog,
  validRequest,
} from './fixtures/lsp-helpers.mjs'
import { createChildProcessExecutionPort } from './fixtures/execution-port.mjs'

const libBase = (() => {
  const raw = process.env.DSH_IDE_LANGUAGES_LIB
  if (raw === undefined || raw === '') return new URL('../lib/', import.meta.url).href
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  return `${pathToFileURL(raw.endsWith('/') ? raw : `${raw}/`).href}`
})()

const { LanguagePlatform } = await import(`${libBase}host/kernel.js`)
const { LanguageServerEngine } = await import(`${libBase}host/lsp/engine.js`)
const { ServerStatusEndpoint } = await import(`${libBase}host/server-status-endpoint.js`)

const PROVIDER_ID = 'fake-lsp-pack#server'
const LANGUAGE_ID = 'fakelang'

async function makeLifecycleHarness(t) {
  const workspace = makeTempWorkspace()
  const root = fs.realpathSync(workspace.root)
  const execution = createChildProcessExecutionPort()
  const docs = makeDocumentSource({ 'a.fakelang': 'fake line\n' })
  const provider = makeFakeLspProvider({ logPath: workspace.logPath })
  const platform = new LanguagePlatform()
  const engine = new LanguageServerEngine({
    execution: execution.port,
    documents: docs.documentSource,
    platform: 'test-platform',
    env: {},
  })
  platform.setLanguageServerHandler(engine)
  platform.registerLanguage({
    id: LANGUAGE_ID,
    name: 'Fake Lang',
    fileMatch: { extensions: ['.fakelang'] },
  })
  platform.registerProvider({
    descriptor: provider.descriptor,
    implementation: provider.implementation,
  })
  const endpoint = new ServerStatusEndpoint({
    platform,
    engine,
    allowedRoots: () => [root],
  })
  const call = makeCallContext(PROVIDER_ID, root, { languageId: LANGUAGE_ID })
  const hover = () =>
    platform.requestFeature({
      root,
      feature: 'hover',
      languageId: LANGUAGE_ID,
      request: validRequest('hover'),
      document: { uri: 'a.fakelang', text: 'fake line\n' },
      signal: new AbortController().signal,
    })
  const status = () => {
    const listed = endpoint.listServers({ root })
    assert.equal(listed.ok, true)
    return listed.servers.find(
      (server) =>
        server.providerId === PROVIDER_ID &&
        (server.root === root || server.root === undefined),
    )
  }
  const starts = () =>
    readLog(workspace.logPath).filter(
      (line) => line.dir === 'lifecycle' && line.event === 'start',
    )

  t.after(async () => {
    await engine.disposeAll()
    platform.dispose()
    workspace.cleanup()
  })

  return {
    root,
    engine,
    endpoint,
    call,
    hover,
    status,
    starts,
    execution,
  }
}

test('显式生命周期：stop 保持停止、start 立即拉起、restart 立即换新进程', async (t) => {
  const h = await makeLifecycleHarness(t)

  // 首次请求按原语义懒启动。
  const first = await h.hover()
  assert.equal(first.ok, true, JSON.stringify(first.ok ? {} : first.failure))
  assert.equal(h.starts().length, 1)
  assert.equal(h.status().state, 'ready')
  const firstPid = h.engine.sessionStatus(PROVIDER_ID, h.root)?.pid
  assert.equal(typeof firstPid, 'number')

  // 用户点“停止”：立即清掉会话，状态变 stopped。
  const stopped = await h.endpoint.serverAction({
    action: 'stop',
    providerId: PROVIDER_ID,
    root: h.root,
  })
  assert.deepEqual(stopped, { ok: true })
  assert.equal(h.engine.sessionStatus(PROVIDER_ID, h.root), undefined)
  assert.equal(h.status().state, 'stopped')

  // 停止后语言请求不得偷偷懒启动。
  const whileStopped = await h.hover()
  assert.equal(whileStopped.ok, false, '停止后的语言请求必须失败而不是自动拉起')
  assert.match(whileStopped.failure.message, /no provider|stopped|start/i)
  assert.equal(h.starts().length, 1, '停止期间没有再 spawn')
  assert.equal(h.status().state, 'stopped')

  // 用户点“启动”：立即启动并恢复语言请求。
  const started = await h.endpoint.serverAction({
    action: 'start',
    providerId: PROVIDER_ID,
    root: h.root,
  })
  assert.deepEqual(started, { ok: true })
  assert.equal(h.status().state, 'ready')
  assert.equal(h.starts().length, 2)
  const startedPid = h.engine.sessionStatus(PROVIDER_ID, h.root)?.pid
  assert.equal(typeof startedPid, 'number')
  assert.notEqual(startedPid, firstPid)
  const resumed = await h.hover()
  assert.equal(resumed.ok, true, JSON.stringify(resumed.ok ? {} : resumed.failure))

  // 用户点“重启”：立即销毁旧进程并创建新进程，无需等待下一次语言请求。
  const restarted = await h.endpoint.serverAction({
    action: 'restart',
    providerId: PROVIDER_ID,
    root: h.root,
  })
  assert.deepEqual(restarted, { ok: true })
  assert.equal(h.status().state, 'ready')
  assert.equal(h.starts().length, 3, 'restart 自身就触发了新进程')
  const restartedPid = h.engine.sessionStatus(PROVIDER_ID, h.root)?.pid
  assert.equal(typeof restartedPid, 'number')
  assert.notEqual(restartedPid, startedPid)

  // 重启后同一会话继续提供服务，不额外再拉起。
  const afterRestart = await h.hover()
  assert.equal(afterRestart.ok, true, JSON.stringify(afterRestart.ok ? {} : afterRestart.failure))
  assert.equal(h.starts().length, 3)
})

test('显式生命周期：未启动过的服务也能 start；restart 不带 root 会重建已知根', async (t) => {
  const h = await makeLifecycleHarness(t)
  assert.equal(h.status().state, 'stopped')

  const started = await h.endpoint.serverAction({
    action: 'start',
    providerId: PROVIDER_ID,
    root: h.root,
  })
  assert.deepEqual(started, { ok: true })
  assert.equal(h.status().state, 'ready')
  assert.equal(h.starts().length, 1)

  const restarted = await h.endpoint.serverAction({
    action: 'restart',
    providerId: PROVIDER_ID,
  })
  assert.deepEqual(restarted, { ok: true })
  assert.equal(h.status().state, 'ready')
  assert.equal(h.starts().length, 2, 'restart 不带 root 也立即重建已登记的根')
})
