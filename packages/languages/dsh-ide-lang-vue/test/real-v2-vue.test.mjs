/**
 * **Language Platform v2 真实 Vue/Volar 冒烟（env-gated）**。
 *
 * 真实链路：真实 `LanguagePlatform` + 真实 `LanguageServerEngine`（`attachLspEngine`）
 * + 真实 child_process `ExecutionPort` + 真实 `vue-language-server`（2.x 自托管线，
 * 经 `initializationOptions.typescript.tsdk` 指向项目 TypeScript），经
 * `registerVueV2` 注册的 `vue#language-server` provider 走 `platform.requestFeature`。
 *
 * 覆盖：
 * - 临时 Vue SFC 工作区（`<script setup lang="ts">` + template、type error 与模板
 *   类型错误、跨文件 `helper.ts`、`node_modules/typescript` 软链到仓库开发依赖）；
 * - 真实 `initialize` 握手（`onCapabilities` 收到服务端 capabilities）、
 *   `attachLspEngine` 上报健康且 `platform.resolveFeatureProviders` 随能力收窄；
 * - 真实 `definition`（SFC 脚本 → helper.ts）、`hover`（脚本内真实类型信息）与
 *   `diagnostics`（SFC 脚本类型错误；Volar 2.2.12 若同时发布 template 诊断则一并断言）；
 * - 已中止 signal 的请求返回 `cancelled`；`engine.disposeAll()` 关闭真实进程并清会话。
 *
 * ## 环境变量与默认候选路径
 *
 * - `DSH_REAL_VUE=1`（必需）：未设置时整个测试 skip，不假报 PASS；
 * - `DSH_REAL_VUE_PATH`（可选）：显式指定 2.x `vue-language-server` 可执行文件；
 *   未设置时依次尝试：
 *   1. `$HOME/.dsh/dshIDE/language-servers-vue2/node_modules/.bin/vue-language-server`
 *      （2.2.12 自托管线验收目录）
 *   2. `$HOME/.dsh/dshIDE/language-servers/node_modules/.bin/vue-language-server`
 *   3. `$HOME/.dsh/dshIDE/language-services/node_modules/.bin/vue-language-server`
 *   （候选若非 2.x 会被 `--version` 检查跳过，不会去 spawn 3.x 挂起）
 * - `DSH_REAL_VUE_TIMEOUT_MS`（可选）：等待上限，默认 60000。
 *
 * 项目 TypeScript 默认取仓库 `node_modules/typescript`（需要 `lib/tsserver.js`）。
 *
 * 跑法（仓库根目录）：
 *
 * ```bash
 * DSH_REAL_VUE=1 node --test packages/languages/dsh-ide-lang-vue/test/real-v2-vue.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ENABLED = process.env.DSH_REAL_VUE === '1'
const HOME = process.env.HOME ?? process.env.USERPROFILE ?? ''
const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const TIMEOUT_MS = Number(process.env.DSH_REAL_VUE_TIMEOUT_MS ?? 60_000)

/** 候选 `vue-language-server` 路径（env 优先）。 */
function serverCandidates() {
  return [
    process.env.DSH_REAL_VUE_PATH,
    `${HOME}/.dsh/dshIDE/language-servers-vue2/node_modules/.bin/vue-language-server`,
    `${HOME}/.dsh/dshIDE/language-servers/node_modules/.bin/vue-language-server`,
    `${HOME}/.dsh/dshIDE/language-services/node_modules/.bin/vue-language-server`,
  ].filter((path) => typeof path === 'string' && path !== '')
}

/** 运行 `server --version`（5s 超时），返回 stdout+stderr 文本。 */
function versionOf(command) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (text) => {
      if (settled) return
      settled = true
      resolve(text)
    }
    const child = spawn(command, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] })
    const out = []
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => out.push(chunk))
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // 已退出
      }
      finish('')
    }, 5_000)
    timer.unref?.()
    child.on('error', () => {
      clearTimeout(timer)
      finish('')
    })
    child.on('close', () => {
      clearTimeout(timer)
      finish(Buffer.concat(out).toString('utf8'))
    })
  })
}

/** 找一台真正可用的 2.x `vue-language-server`。 */
async function locateVue2Server() {
  for (const candidate of serverCandidates()) {
    try {
      await access(candidate)
    } catch {
      continue
    }
    const text = await versionOf(candidate)
    if (/^2\./mu.test(text)) return candidate
  }
  return undefined
}

/** 轮询直到 `fn()` 返回非 undefined（超时响亮失败）。 */
async function eventually(fn, options = {}) {
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS
  const deadline = Date.now() + timeoutMs
  let lastError
  for (;;) {
    try {
      const value = await fn()
      if (value !== undefined) return value
    } catch (error) {
      lastError = error
    }
    if (Date.now() > deadline) {
      throw new Error(
        `condition was not met before ${String(timeoutMs)}ms${options.label ? ` (${options.label})` : ''}` +
          (lastError === undefined ? '' : `; last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`),
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
}

/** 等待真实子进程退出（ESRCH）。 */
async function waitForExit(pid, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/**
 * 测试用最小 `ExecutionPort`（仅测试使用 node:child_process；生产代码不 spawn）。
 * 与 `packages/base/dsh-ide-languages/test/fixtures/execution-port.mjs` 等价：
 * start 句柄提供 result/write/close/cancel/onStdout/onStderr（供 `LspSession` 使用）。
 */
function createChildProcessExecutionPort() {
  const starts = []
  const execs = []
  return {
    port: {
      async exec(request) {
        execs.push(request)
        return await new Promise((resolve) => {
          const startedAt = Date.now()
          const child = spawn(request.command, request.args ?? [], {
            cwd: request.cwd,
            env: { ...process.env, ...(request.env ?? {}) },
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          const out = []
          const err = []
          child.stdout.on('data', (chunk) => out.push(chunk))
          child.stderr.on('data', (chunk) => err.push(chunk))
          let settled = false
          const finish = (exitCode, exitSignal, extraError) => {
            if (settled) return
            settled = true
            resolve({
              exitCode,
              ...(exitSignal ? { signal: exitSignal } : {}),
              stdout: Buffer.concat(out).toString('utf8'),
              stderr: `${Buffer.concat(err).toString('utf8')}${extraError === undefined ? '' : String(extraError)}`,
              durationMs: Date.now() - startedAt,
            })
          }
          child.on('error', (error) => finish(1, undefined, error))
          child.on('close', (code, exitSignal) => finish(code, exitSignal))
        })
      },
      async start(request) {
        const startedAt = Date.now()
        const child = spawn(request.command, request.args ?? [], {
          cwd: request.cwd,
          env: { ...process.env, ...(request.env ?? {}) },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        starts.push({ request, pid: child.pid, startedAt })
        const stdoutDecoder = new StringDecoder('utf8')
        const stderrDecoder = new StringDecoder('utf8')
        const stdoutListeners = new Set()
        const stderrListeners = new Set()
        let stdout = ''
        let stderr = ''
        let settled = false
        let resolveResult
        const result = new Promise((resolve) => {
          resolveResult = resolve
        })
        const finish = (exitCode, exitSignal, extraError) => {
          if (settled) return
          settled = true
          const outRest = stdoutDecoder.end()
          const errRest = stderrDecoder.end()
          if (outRest !== '') {
            stdout += outRest
            for (const listener of [...stdoutListeners]) listener(outRest)
          }
          if (errRest !== '') stderr += errRest
          resolveResult({
            exitCode,
            stdout,
            stderr: `${stderr}${extraError === undefined ? '' : `\n${String(extraError)}`}`,
            durationMs: Date.now() - startedAt,
            ...(exitSignal ? { signal: exitSignal } : {}),
          })
        }
        child.stdout.on('data', (chunk) => {
          const text = stdoutDecoder.write(chunk)
          stdout += text
          for (const listener of [...stdoutListeners]) listener(text)
        })
        child.stderr.on('data', (chunk) => {
          const text = stderrDecoder.write(chunk)
          stderr += text
          for (const listener of [...stderrListeners]) listener(text)
        })
        child.on('error', (error) => finish(1, undefined, error))
        child.on('close', (code, exitSignal) => finish(code, exitSignal ?? undefined))
        child.stdin.on('error', () => {})

        return {
          pid: child.pid,
          result,
          write: (data) =>
            new Promise((resolve, reject) => {
              if (child.stdin.destroyed || !child.stdin.writable) {
                reject(new Error('stdin is closed'))
                return
              }
              child.stdin.write(data, (error) => {
                if (error) reject(error)
                else resolve()
              })
            }),
          close: async () => {
            if (!child.stdin.destroyed) child.stdin.end()
          },
          cancel: () => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill('SIGTERM')
              const timer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
              }, 500)
              timer.unref?.()
            }
          },
          onStdout: (listener) => {
            stdoutListeners.add(listener)
            return () => stdoutListeners.delete(listener)
          },
          onStderr: (listener) => {
            stderrListeners.add(listener)
            return () => stderrListeners.delete(listener)
          },
        }
      },
    },
    starts,
    execs,
  }
}

/** 真实 server 手动路径 + TypeScript 运行环境 auto（项目自带优先）的设置端口。 */
function settingsPortOf(path) {
  return {
    effective: async () => ({
      path: { value: path, source: 'global' },
      version: { value: '', source: 'builtin' },
      installPolicy: { value: 'manual', source: 'builtin' },
      trace: { value: 'off', source: 'builtin' },
    }),
    artifact: async (_serviceId, _root, artifactId) =>
      artifactId === 'server'
        ? { mode: { value: 'manual', source: 'global' }, path: { value: path, source: 'global' } }
        : { mode: { value: 'auto', source: 'builtin' }, path: { value: '', source: 'builtin' } },
  }
}

/** 在文本里定位一段内容的行列（0-based LSP 位置）。 */
function positionOf(text, needle, offset = 0) {
  const index = text.indexOf(needle)
  if (index === -1) throw new Error(`fixture is missing "${needle}"`)
  const before = text.slice(0, index + offset).split('\n')
  return { line: before.length - 1, character: before[before.length - 1].length }
}

const TSCONFIG = JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      jsx: 'preserve',
    },
    include: ['src/**/*.ts', 'src/**/*.vue'],
  },
  null,
  2,
)

const HELPER_TS = `export interface User {
  name: string
  age: number
}

export function greet(user: User): string {
  return 'Hello ' + user.name
}
`

const APP_VUE = `<script setup lang="ts">
import { greet, type User } from './helper'

const user: User = { name: 'Ada', age: 36 }
const broken: number = 'not a number'
const message = greet(user)
</script>

<template>
  <div>{{ message }}</div>
  <p>{{ user.age.toUpperCase() }}</p>
</template>
`

test(
  '★ 真实 Volar v2 冒烟：registerVueV2 → LanguagePlatform → attachLspEngine → 真 vue-language-server 2.x，SFC 跨文件 definition/hover/diagnostics 有真实输出',
  { skip: ENABLED ? false : 'set DSH_REAL_VUE=1 to run the real Vue v2 acceptance' },
  async (t) => {
    const serverPath = await locateVue2Server()
    if (serverPath === undefined) {
      t.skip('no real vue-language-server 2.x found (set DSH_REAL_VUE_PATH)')
      return
    }
    const repoTs = join(REPO_ROOT, 'node_modules', 'typescript')
    try {
      await access(join(repoTs, 'lib', 'tsserver.js'))
    } catch {
      t.skip('repo node_modules/typescript/lib/tsserver.js is not available')
      return
    }

    const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
    const { attachLspEngine } = await import('../../../base/dsh-ide-languages/lib/host/lsp/index.js')
    const { lspDocumentSourceFromNode, createNodePorts } = await import(
      '../../../base/dsh-ide-languages/lib/host/ports.js'
    )
    const { registerVueV2 } = await import('../lib/v2/register.js')
    const { VueLanguageServiceHost } = await import('../lib/language-service/definition.js')

    const root = await mkdtemp(join(tmpdir(), 'dsh-v2-real-vue-'))
    for (const [relative, text] of Object.entries({
      'tsconfig.json': TSCONFIG,
      'src/helper.ts': HELPER_TS,
      'src/App.vue': APP_VUE,
    })) {
      const absolute = join(root, relative)
      await mkdir(dirname(absolute), { recursive: true })
      await writeFile(absolute, text)
    }
    await mkdir(join(root, 'node_modules'), { recursive: true })
    await symlink(repoTs, join(root, 'node_modules', 'typescript'), 'dir')

    const host = new VueLanguageServiceHost({ settings: () => settingsPortOf(serverPath) })
    const execution = createChildProcessExecutionPort()
    const platform = new LanguagePlatform({
      ports: createNodePorts({ execution: execution.port, readRoot: root }),
    })
    const registration = registerVueV2(platform, { host })
    const capabilityReports = []
    const engine = attachLspEngine(platform, {
      execution: execution.port,
      documents: lspDocumentSourceFromNode(root),
      snippetSupport: true,
      requestTimeoutMs: 60_000,
      onCapabilities: (providerId, effective, serverCapabilities) => {
        capabilityReports.push({ providerId, effective, serverCapabilities })
      },
    })
    t.after(async () => {
      await engine.disposeAll()
      registration.dispose()
      platform.dispose()
      await rm(root, { recursive: true, force: true })
    })

    const providerId = 'vue#language-server'
    const feature = (name, request, extra = {}) =>
      platform.requestFeature({
        root,
        feature: name,
        languageId: 'vue',
        request,
        signal: extra.signal ?? new AbortController().signal,
        ...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }),
      })

    // 1) 注册与解析（不启动进程）。
    assert.equal(platform.reconcile('vue').ok, true)
    assert.deepEqual(platform.resolveFeatureProviders('definition', 1, 'vue'), [providerId])
    assert.deepEqual(platform.resolveFeatureProviders('hover', 1, 'vue'), [providerId])
    assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'vue'), [providerId])
    assert.equal(execution.starts.length, 0)
    assert.equal(engine.sessionStatus(providerId), undefined)

    // 2) definition：App.vue 脚本里 greet(user) → src/helper.ts 的 greet 声明。
    const greetPosition = positionOf(APP_VUE, 'greet(user)', 1)
    const definition = await eventually(
      async () => {
        const result = await feature('definition', { uri: 'src/App.vue', position: greetPosition })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.some((location) => location.uri === 'src/helper.ts') ? result : undefined
      },
      { label: 'SFC cross-file definition of greet' },
    )
    t.diagnostic(`definition result: ${JSON.stringify(definition.value)}`)
    const target = definition.value.find((location) => location.uri === 'src/helper.ts')
    assert.ok(target !== undefined)
    assert.equal(target.range.start.line, HELPER_TS.split('\n').findIndex((line) => line.startsWith('export function greet')))
    assert.equal(execution.starts.length, 1, 'one Volar process per root')

    // 3) 握手与能力收窄。
    assert.equal(capabilityReports.length, 1)
    assert.equal(capabilityReports[0].providerId, providerId)
    assert.ok(capabilityReports[0].serverCapabilities.hoverProvider)
    assert.ok(capabilityReports[0].serverCapabilities.definitionProvider)
    const status = platform.providerStatus(providerId)
    assert.equal(status.healthy, true, JSON.stringify(status.lastError))
    assert.equal(status.state, 'ready')
    assert.deepEqual(status.effectiveFeatures, capabilityReports[0].effective)
    const effectiveIds = new Set(status.effectiveFeatures.map((ref) => ref.id))
    assert.ok(effectiveIds.has('definition') && effectiveIds.has('hover') && effectiveIds.has('diagnostics'))
    const declared = platform.provider(providerId).descriptor.features.map((ref) => ref.id)
    for (const id of declared.filter((featureId) => !effectiveIds.has(featureId))) {
      assert.ok(!platform.resolveFeatureProviders(id, 1, 'vue').includes(providerId))
    }
    const session = engine.sessionStatus(providerId, root)
    assert.ok(session !== undefined)
    assert.equal(session.pid, execution.starts[0].pid)
    t.diagnostic(`vue effective ${status.effectiveFeatures.length}/${declared.length}`)

    // 4) hover：App.vue 脚本内真实类型信息（greet/user）。
    const hover = await eventually(
      async () => {
        const result = await feature('hover', { uri: 'src/App.vue', position: greetPosition })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value !== null ? result : undefined
      },
      { label: 'hover on greet(user) in SFC script' },
    )
    const hoverText = JSON.stringify(hover.value)
    assert.match(hoverText, /greet|User|string/u)
    assert.match(hoverText, /user|User/u)

    // 5) diagnostics：SFC 脚本类型错误必有；模板诊断若 Volar 发布则一并断言。
    const diagnostics = await eventually(
      async () => {
        const result = await feature('diagnostics', { uri: 'src/App.vue' })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.length > 0 ? result : undefined
      },
      { label: 'Volar diagnostics for src/App.vue' },
    )
    assert.deepEqual(diagnostics.providers, [providerId])
    assert.ok(
      diagnostics.value.every((item) => item.uri === 'src/App.vue'),
      JSON.stringify(diagnostics.value.map((item) => item.uri)),
    )
    assert.ok(
      diagnostics.value.some((item) => /not assignable|is not assignable/u.test(item.message)),
      `expected SFC script type error, got: ${JSON.stringify(diagnostics.value.map((item) => item.message))}`,
    )
    assert.ok(diagnostics.value.some((item) => item.severity === 'error'))
    t.diagnostic(`vue diagnostics: ${diagnostics.value.map((item) => `${item.range.start.line}:${item.message}`).join(' | ')}`)
    const templateLine = APP_VUE.split('\n').findIndex((line) => line.includes('user.age.toUpperCase'))
    const templateDiagnostics = diagnostics.value.filter((item) => item.range.start.line === templateLine)
    if (templateDiagnostics.length > 0) {
      assert.ok(
        templateDiagnostics.some((item) => /toUpperCase|does not exist|Property/u.test(item.message)),
        JSON.stringify(templateDiagnostics),
      )
    } else {
      t.diagnostic('Volar 2.2.12 did not publish a template-expression diagnostic for this fixture (script diagnostic verified)')
    }

    // 6) workspaceSymbols（Volar 支持时）真实输出。
    if (effectiveIds.has('workspaceSymbols')) {
      const symbols = await eventually(
        async () => {
          const result = await feature('workspaceSymbols', { query: 'greet' })
          assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
          return result.value.length > 0 ? result : undefined
        },
        { label: 'workspace symbols for greet' },
      )
      assert.ok(symbols.value.some((symbol) => /greet|User/u.test(symbol.name)))
    } else {
      const unsupported = await feature('workspaceSymbols', { query: 'greet' })
      assert.equal(unsupported.ok, false)
      assert.equal(unsupported.failure.code, 'unsupported')
    }

    // 7) 同一会话复用同一个进程；已中止 signal 返回 cancelled。
    assert.equal(execution.starts.length, 1, 'all requests share the single Volar process')
    const aborted = new AbortController()
    aborted.abort()
    const cancelled = await feature(
      'hover',
      { uri: 'src/App.vue', position: greetPosition },
      { signal: aborted.signal },
    )
    assert.equal(cancelled.ok, false)
    assert.equal(cancelled.failure.code, 'cancelled')

    // 8) disposeAll 关闭进程并清会话。
    const pid = session.pid
    await engine.disposeAll()
    assert.equal(engine.sessionStatus(providerId), undefined)
    assert.equal(await waitForExit(pid), true, `Volar process ${String(pid)} should exit after disposeAll`)
  },
)
