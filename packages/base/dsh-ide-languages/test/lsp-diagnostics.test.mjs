/**
 * W8：LSP 诊断（失败留存 / 日志环 / 多 root 查询与控制）与 settingsFor root 透传。
 *
 * 覆盖：
 * - `settingsFor(provider, root)`：session 传自己的 `this.root`，engine 保留 root；
 *   真实 LanguagePlatform 的 `settingsOf(id, root)` 让多根拿到各自 project 设置；
 * - engine 最近失败：启动失败 / 崩溃留存 `code/message/logTail/root`，会话移除后仍可查；
 *   成功重新 ready 后自动清除；`clearFailure` 按 provider / root 清理；
 * - 日志环：capture `ctx.log`（含 resolveServer 的 stderr 风格日志）且保留原调用；
 *   每 `(providerId, root)` 最多 200 行、单行限长；dispose / 失败后仍保留；新会话续写；
 * - 多 root 会话快照、按 root dispose、action 通过状态端点清理真实 engine 会话；
 * - `disposeProvider` 保持既有签名与返回值（关闭数量）。
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { ProviderError } from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  SERVER_PATH,
  failureOfCall,
  makeCallContext,
  makeDocumentSource,
  makeFakeLspProvider,
  makeTempWorkspace,
  validRequest,
  waitFor,
} from './fixtures/lsp-helpers.mjs'
import { createChildProcessExecutionPort } from './fixtures/execution-port.mjs'

const libBase = (() => {
  const raw = process.env.DSH_IDE_LANGUAGES_LIB
  if (raw === undefined || raw === '') return new URL('../lib/', import.meta.url).href
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  return `${pathToFileURL(raw.endsWith('/') ? raw : `${raw}/`).href}`
})()

const {
  LanguageServerEngine,
  LSP_ENGINE_LOG_LIMIT,
  LSP_ENGINE_LOG_LINE_LIMIT,
} = await import(`${libBase}host/lsp/index.js`)
const { LanguagePlatform } = await import(`${libBase}host/kernel.js`)
const { ServerStatusEndpoint } = await import(`${libBase}host/server-status-endpoint.js`)

const baseLogArgs = (logPath, extra = []) => ({
  command: process.execPath,
  args: [SERVER_PATH, `--log=${logPath}`, ...extra],
  env: {},
  languageIdMap: { fakelang: 'fake-lsp-lang' },
  initializationOptions: { token: 'init-token' },
})

// ───────────────────────────── settingsFor root ─────────────────────────────

test('settingsFor：session 把自身 root 传给宿主，多根 fake provider 经内核拿到各自 project 设置', async (t) => {
  const workspaceA = makeTempWorkspace()
  const workspaceB = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const platform = new LanguagePlatform()
  const provider = makeFakeLspProvider({ logPath: workspaceA.logPath })
  platform.registerProvider({
    descriptor: provider.descriptor,
    implementation: provider.implementation,
    packId: 'fake-lsp-pack',
    settingsSchema: {
      type: 'object',
      properties: {
        rootMarker: { type: 'string' },
        enabled: { type: 'boolean', default: true },
      },
    },
  })
  platform.seedSettings(provider.providerId, 'project', { rootMarker: 'root-a' }, workspaceA.root)
  platform.seedSettings(provider.providerId, 'project', { rootMarker: 'root-b' }, workspaceB.root)
  platform.seedSettings(provider.providerId, 'global', { enabled: true })
  const seenRoots = []
  const engine = new LanguageServerEngine({
    execution: execution.port,
    documents: makeDocumentSource().documentSource,
    settingsFor: async (actor, root) => {
      seenRoots.push(root ?? null)
      return platform.settingsOf(actor.id, root).value
    },
  })
  t.after(async () => {
    await engine.disposeAll()
    workspaceA.cleanup()
    workspaceB.cleanup()
    platform.dispose()
  })
  const callA = makeCallContext(provider.providerId, workspaceA.root)
  const callB = makeCallContext(provider.providerId, workspaceB.root)

  await engine.request(provider.implementation, 'hover', 1, validRequest('hover'), callA.context)
  await engine.request(provider.implementation, 'hover', 1, validRequest('hover'), callB.context)

  assert.deepEqual(seenRoots.sort(), [workspaceA.root, workspaceB.root].sort())
  const byRoot = new Map(provider.resolveContexts.map((context) => [context.root, context]))
  assert.equal(byRoot.get(workspaceA.root).settings.rootMarker, 'root-a')
  assert.equal(byRoot.get(workspaceB.root).settings.rootMarker, 'root-b')
  assert.equal(byRoot.get(workspaceA.root).settings.enabled, true)
  assert.notEqual(
    byRoot.get(workspaceA.root).settings.rootMarker,
    byRoot.get(workspaceB.root).settings.rootMarker,
    '两个 root 的设置不串',
  )
  assert.deepEqual(
    engine.sessionStatuses(provider.providerId).map((status) => status.root).sort(),
    [workspaceA.root, workspaceB.root].sort(),
  )
})

// ─────────────────────── 失败留存 / 日志环 / 多 root ───────────────────────

test('engine：启动失败按 (providerId, root) 留存 code/message/logTail；成功 ready 清旧失败；日志环捕获 stderr 风格日志', async (t) => {
  const workspaceA = makeTempWorkspace()
  const workspaceB = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const attempts = new Map()
  const bootLine = (root) => `[lsp:fake-lsp-pack#server] stderr: boot-${path.basename(root)}`
  const provider = makeFakeLspProvider({
    logPath: workspaceA.logPath,
    resolveServer: (context) => {
      // 通过 session 的 log（ctx.log 的包装）写 stderr 风格行；引擎日志环必须能拿到。
      context.log('debug', bootLine(context.root))
      const attempt = (attempts.get(context.root) ?? 0) + 1
      attempts.set(context.root, attempt)
      if (attempt === 1) {
        throw new ProviderError({
          domain: 'lsp',
          code: 'not-installed',
          message: 'server binary missing',
          logTail: 'err-line-from-failure\nsecond-tail-line',
        })
      }
      return baseLogArgs(workspaceA.logPath)
    },
  })
  const engine = new LanguageServerEngine({ execution: execution.port })
  t.after(async () => {
    await engine.disposeAll()
    workspaceA.cleanup()
    workspaceB.cleanup()
  })
  const callA = makeCallContext(provider.providerId, workspaceA.root)
  const callB = makeCallContext(provider.providerId, workspaceB.root)
  const hover = (call) => engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context)

  // A 第一次失败：会话不存在，但诊断仍可查。
  const failedA = await failureOfCall(hover(callA))
  assert.equal(failedA.providerId, provider.providerId)
  assert.equal(failedA.code, 'not-installed')
  assert.equal(engine.sessionStatuses(provider.providerId).length, 0)
  const failureA = engine.recentFailure(provider.providerId, workspaceA.root)
  assert.equal(failureA.providerId, provider.providerId)
  assert.equal(failureA.root, workspaceA.root)
  assert.equal(failureA.code, 'not-installed')
  assert.match(failureA.message, /server binary missing/)
  assert.equal(failureA.logTail, 'err-line-from-failure\nsecond-tail-line')
  assert.equal(typeof failureA.at, 'number')
  assert.equal(engine.recentFailure(provider.providerId, workspaceB.root), undefined)
  // ctx.log 的日志环拿到了 resolveServer 写出的 stderr 行（原始回调也保留：callA.logs）。
  assert.ok(engine.logsOf(provider.providerId, workspaceA.root).some((line) => line.includes('stderr: boot-')))
  assert.ok(callA.logs.some((line) => line.includes('stderr: boot-')))

  // B 第一次也失败：两个 root 的失败并存。
  const failedB = await failureOfCall(hover(callB))
  assert.equal(failedB.code, 'not-installed')
  assert.equal(engine.recentFailures(provider.providerId).length, 2)
  assert.equal(engine.recentFailure(provider.providerId, workspaceB.root).code, 'not-installed')

  // 按 root 清失败只清 A，B 保留。
  assert.equal(engine.clearFailure(provider.providerId, workspaceA.root), 1)
  assert.equal(engine.recentFailure(provider.providerId, workspaceA.root), undefined)
  assert.equal(engine.recentFailure(provider.providerId, workspaceB.root).code, 'not-installed')

  // A 重试成功 → ready，旧失败清掉；日志环保留旧行并续写 initialized。
  await hover(callA)
  assert.equal(engine.recentFailure(provider.providerId, workspaceA.root), undefined)
  assert.equal(engine.sessionStatus(provider.providerId, workspaceA.root).state, 'ready')
  assert.equal(engine.recentFailure(provider.providerId, workspaceB.root).code, 'not-installed')
  const logsA = engine.logsOf(provider.providerId, workspaceA.root)
  assert.ok(logsA[0].includes('stderr: boot-'))
  assert.ok(logsA.some((line) => line.includes('initialized')))
  assert.ok(logsA.every((line) => !line.includes(path.basename(workspaceB.root))))
  assert.ok(engine.logsOf(provider.providerId, workspaceB.root).some((line) => line.includes(path.basename(workspaceB.root))))

  // B 重试成功 → 只剩 B 的旧失败清掉；会话按 root 各自一条快照。
  await hover(callB)
  assert.equal(engine.recentFailure(provider.providerId, workspaceB.root), undefined)
  const statuses = engine.sessionStatuses(provider.providerId)
  assert.equal(statuses.length, 2)
  assert.deepEqual(statuses.map((status) => status.root), [workspaceA.root, workspaceB.root])
  assert.deepEqual(engine.sessionStatuses(provider.providerId, workspaceB.root).map((s) => s.root), [workspaceB.root])
  assert.equal(engine.sessionStatuses(provider.providerId, '/elsewhere').length, 0)
  // rootless 日志聚合包含两个根的日志，仍为旧 → 新。
  assert.ok(engine.logsOf(provider.providerId).length >= 4)
  assert.ok(engine.logsOf(provider.providerId).some((line) => line.includes(path.basename(workspaceB.root))))

  // 按 root dispose：只关 A，B 仍 ready；A 日志在 dispose 后仍保留。
  assert.equal(await engine.disposeProvider(provider.providerId, workspaceA.root), 1)
  assert.equal(engine.sessionStatus(provider.providerId, workspaceA.root), undefined)
  assert.equal(engine.sessionStatus(provider.providerId, workspaceB.root).state, 'ready')
  assert.ok(engine.logsOf(provider.providerId, workspaceA.root).some((line) => line.includes('initialized')))
  // 契约兼容：再 dispose 返回 0；不带 root 关闭剩余会话。
  assert.equal(await engine.disposeProvider(provider.providerId, workspaceA.root), 0)
  assert.equal(await engine.disposeProvider(provider.providerId), 1)
  assert.equal(engine.sessionStatuses(provider.providerId).length, 0)
  // 不带 root 的 clearFailure 清掉全部剩余记录（上面已清，返回 0 如此时无失败）——先制造失败再验证。
  assert.equal(engine.clearFailure(provider.providerId), 0)
})

test('engine：意外崩溃留 provider-exited 失败与日志尾；下一次成功请求 ready 后清失败并重启', async (t) => {
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const provider = makeFakeLspProvider({
    logPath: workspace.logPath,
    args: ['--crash=textDocument/hover'],
    resolveServer: (context) => {
      context.log('debug', `[lsp:${provider.providerId}] stderr: before-crash`)
      return baseLogArgs(workspace.logPath, ['--crash=textDocument/hover'])
    },
  })
  const engine = new LanguageServerEngine({ execution: execution.port })
  t.after(async () => {
    await engine.disposeAll()
    workspace.cleanup()
  })
  const call = makeCallContext(provider.providerId, workspace.root)
  await engine.request(provider.implementation, 'definition', 1, validRequest('definition'), call.context)
  const crashed = await failureOfCall(
    engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context),
  )
  assert.equal(crashed.code, 'provider-exited')
  await waitFor(() => engine.sessionStatus(provider.providerId, workspace.root) === undefined, {
    label: 'crashed session removed',
  })
  assert.equal(engine.sessionStatuses(provider.providerId).length, 0)
  const failure = engine.recentFailure(provider.providerId, workspace.root)
  assert.equal(failure.code, 'provider-exited')
  assert.equal(failure.root, workspace.root)
  assert.match(failure.message, /exited unexpectedly|exited/i)
  assert.ok(engine.logsOf(provider.providerId, workspace.root).some((line) => line.includes('before-crash')))
  assert.ok(failure.logTail.includes('before-crash'))

  // 下一次请求重新拉起并 ready → 清旧失败；日志环仍保留旧行。
  await engine.request(provider.implementation, 'definition', 1, validRequest('definition'), call.context)
  assert.equal(engine.sessionStatus(provider.providerId, workspace.root).state, 'ready')
  assert.equal(engine.recentFailure(provider.providerId, workspace.root), undefined)
  assert.equal(execution.starts.length, 2)
  assert.ok(engine.logsOf(provider.providerId, workspace.root).some((line) => line.includes('before-crash')))
})

test('engine：日志环每 (providerId, root) 最多 200 行、单行限长 2000 字符，保留最近行', async (t) => {
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const longLine = 'x'.repeat(LSP_ENGINE_LOG_LINE_LIMIT + 1000)
  const provider = makeFakeLspProvider({
    logPath: workspace.logPath,
    resolveServer: (context) => {
      for (let index = 0; index < 250; index += 1) context.log('debug', `ring line ${String(index)}`)
      context.log('debug', longLine)
      return baseLogArgs(workspace.logPath)
    },
  })
  const engine = new LanguageServerEngine({ execution: execution.port })
  t.after(async () => {
    await engine.disposeAll()
    workspace.cleanup()
  })
  const call = makeCallContext(provider.providerId, workspace.root)
  await engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context)
  const lines = engine.logsOf(provider.providerId, workspace.root)
  assert.equal(lines.length, LSP_ENGINE_LOG_LIMIT)
  assert.equal(LSP_ENGINE_LOG_LIMIT, 200)
  // 250 行 ring + 1 行长行 + 1 行 initialized = 252；保留最后 200 行 → 从 ring line 52 开始。
  assert.equal(lines[0], 'ring line 52')
  assert.ok(lines.includes('ring line 249'))
  assert.ok(lines.every((line) => line !== 'ring line 0'))
  const storedLong = lines.find((line) => line.startsWith('xxx'))
  assert.equal(storedLong.length, LSP_ENGINE_LOG_LINE_LIMIT)
  assert.ok(lines.at(-1).includes('initialized'))
  // 新会话续写同一个环；总量仍受限。
  await engine.disposeProvider(provider.providerId, workspace.root)
  await engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context)
  const after = engine.logsOf(provider.providerId, workspace.root)
  assert.equal(after.length, LSP_ENGINE_LOG_LIMIT)
  assert.ok(after.at(-1).includes('initialized'))
  assert.ok(after.includes('ring line 249'))
})

// ─────────────────── 状态端点 + 真实 engine 的启停往返 ───────────────────

test('ServerStatusEndpoint + 真实 engine：restart 立即清失败并启动，stop 后请求不自动拉起，start 恢复', async (t) => {
  const workspace = makeTempWorkspace()
  const root = workspace.root
  const execution = createChildProcessExecutionPort()
  const platform = new LanguagePlatform()
  let attempts = 0
  const provider = makeFakeLspProvider({
    logPath: workspace.logPath,
    resolveServer: (context) => {
      attempts += 1
      if (attempts === 1) {
        throw new ProviderError({ domain: 'lsp', code: 'not-installed', message: 'missing first try' })
      }
      return baseLogArgs(workspace.logPath)
    },
  })
  platform.registerProvider({
    descriptor: provider.descriptor,
    implementation: provider.implementation,
    packId: 'fake-lsp-pack',
  })
  const engine = new LanguageServerEngine({ execution: execution.port })
  const endpoint = new ServerStatusEndpoint({ platform, engine })
  t.after(async () => {
    await engine.disposeAll()
    workspace.cleanup()
    platform.dispose()
  })
  const call = makeCallContext(provider.providerId, root)

  // 未启动 → stopped 汇总。
  let listed = endpoint.listServers()
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.servers, [
    { providerId: provider.providerId, state: 'stopped', healthy: false },
  ])

  await failureOfCall(engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context))
  listed = endpoint.listServers()
  assert.equal(listed.ok, true)
  const failed = listed.servers.find((server) => server.state === 'failed')
  assert.ok(failed)
  assert.equal(failed.root, root)
  assert.equal(failed.code, 'not-installed')
  assert.match(failed.message, /missing first try/)
  assert.equal(failed.healthy, false)

  // restart 立即重建：清掉失败并启动新会话（第二次 resolveServer 成功）。
  const restarted = await endpoint.serverAction({ action: 'restart', providerId: provider.providerId, root })
  assert.deepEqual(restarted, { ok: true })
  assert.equal(engine.recentFailure(provider.providerId, root), undefined)
  assert.equal(attempts, 2)
  listed = endpoint.listServers({ root })
  const ready = listed.servers.find((server) => server.providerId === provider.providerId)
  assert.equal(ready.state, 'ready')
  assert.equal(ready.healthy, true)
  assert.equal(ready.root, root)
  assert.equal(typeof ready.pid, 'number')
  assert.ok(engine.logsOf(provider.providerId, root).length > 0)

  // 已就绪的会话继续服务，不额外启动。
  await engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context)
  assert.equal(attempts, 2)

  // stop：释放会话、清失败、记住用户已停止；日志保留；status 回 stopped。
  const stopped = await endpoint.serverAction({ action: 'stop', providerId: provider.providerId, root })
  assert.deepEqual(stopped, { ok: true })
  assert.equal(engine.sessionStatus(provider.providerId, root), undefined)
  assert.ok(engine.logsOf(provider.providerId, root).length > 0)
  listed = endpoint.listServers({ root })
  assert.equal(listed.servers.find((s) => s.providerId === provider.providerId).state, 'stopped')

  // 停止后的语言请求不得偷偷懒启动，也不得被记成失败。
  const whileStopped = await failureOfCall(
    engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context),
  )
  assert.equal(whileStopped.code, 'unsupported')
  assert.match(whileStopped.message, /stopped|start/i)
  assert.equal(attempts, 2)
  assert.equal(engine.recentFailure(provider.providerId, root), undefined)

  // 显式 start 才恢复，并启动一次新会话。
  const started = await endpoint.serverAction({ action: 'start', providerId: provider.providerId, root })
  assert.deepEqual(started, { ok: true })
  assert.equal(engine.sessionStatus(provider.providerId, root).state, 'ready')
  assert.equal(attempts, 3)
})
