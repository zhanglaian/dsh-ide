/**
 * **Language Platform v2 真实 TypeScript 冒烟（env-gated）**。
 *
 * 真实链路：真实 `LanguagePlatform` + 真实 `LanguageServerEngine`（`attachLspEngine`）
 * + 真实 child_process `ExecutionPort` + 真实 `typescript-language-server` /
 * `tsserver`，经 `registerTypeScriptV2` 注册的 `typescript#language-server` provider
 * 走 `platform.requestFeature`。
 *
 * 覆盖：
 * - 临时 TS 工作区（`tsconfig.json` strict + 跨文件函数/类型 + 故意类型错误），
 *   `node_modules/typescript` 软链到仓库开发依赖（项目 TypeScript，tsserver 由此启动）；
 * - 真实 `initialize` 握手（`onCapabilities` 收到服务端 capabilities）、
 *   `attachLspEngine` 上报健康且 `platform.resolveFeatureProviders` 随能力收窄；
 * - 真实 `hover` / `definition`（跨文件跳转）/ `diagnostics`（含类型错误）/
 *   `documentSymbols` / `completion` / `workspaceSymbols`；断言非空真实输出；
 * - 已中止 signal 的请求返回 `cancelled`；`engine.disposeAll()` 关闭真实进程并清会话。
 *
 * ## 环境变量与默认候选路径
 *
 * - `DSH_REAL_TSSERVER=1`（必需）：未设置时整个测试 skip，不假报 PASS；
 * - `DSH_REAL_TSSERVER_PATH`（可选）：显式指定 `typescript-language-server` 可执行
 *   文件；未设置时依次尝试：
 *   1. `$HOME/.dsh/dshIDE/language-servers/node_modules/.bin/typescript-language-server`
 *   2. `$HOME/.dsh/dshIDE/language-services/node_modules/.bin/typescript-language-server`
 * - `DSH_REAL_TSSERVER_TIMEOUT_MS`（可选）：等待上限，默认 60000。
 *
 * 项目 TypeScript 默认取仓库 `node_modules/typescript`（需要 `lib/tsserver.js`）。
 *
 * 跑法（仓库根目录）：
 *
 * ```bash
 * DSH_REAL_TSSERVER=1 node --test packages/languages/dsh-ide-lang-typescript/test/real-v2-tsserver.test.mjs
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

const ENABLED = process.env.DSH_REAL_TSSERVER === '1'
const HOME = process.env.HOME ?? process.env.USERPROFILE ?? ''
const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const TIMEOUT_MS = Number(process.env.DSH_REAL_TSSERVER_TIMEOUT_MS ?? 60_000)

/** 候选 `typescript-language-server` 路径（env 优先）。 */
function serverCandidates() {
  return [
    process.env.DSH_REAL_TSSERVER_PATH,
    `${HOME}/.dsh/dshIDE/language-servers/node_modules/.bin/typescript-language-server`,
    `${HOME}/.dsh/dshIDE/language-services/node_modules/.bin/typescript-language-server`,
  ].filter((path) => typeof path === 'string' && path !== '')
}

async function firstExisting(candidates) {
  for (const candidate of candidates) {
    try {
      await access(candidate)
      return candidate
    } catch {
      // 试下一个
    }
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

/** 手动 server 设置端口；TypeScript 运行环境保持 auto（项目 node_modules 优先）。 */
function manualServerSettingsPort(serverPath) {
  return {
    effective: async () => ({
      path: { value: '', source: 'builtin' },
      version: { value: '', source: 'builtin' },
      installPolicy: { value: 'manual', source: 'builtin' },
      trace: { value: 'off', source: 'builtin' },
    }),
    artifact: async (_serviceId, _root, artifactId) =>
      artifactId === 'server'
        ? { mode: { value: 'manual', source: 'global' }, path: { value: serverPath, source: 'global' } }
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
    },
    include: ['src/**/*.ts'],
  },
  null,
  2,
)

const MATH_TS = `export interface Point {
  x: number
  y: number
}

export function add(a: number, b: number): number {
  return a + b
}
`

const MAIN_TS = `import { add } from './lib/math'
import type { Point } from './lib/math'

export function greet(name: string): string {
  return \`hi \${name}\`
}

const p: Point = { x: 1, y: 2 }
const total: number = add(1, 2)
const broken: number = 'not a number'
export { total, broken, p }
`

const COMPLETE_TS = `const text = 'abc'
text.
`

const REFACTOR_TS = `export function compute(a: number, b: number): number {
  const sum = a + b
  return sum * 2
}
`

test(
  '★ 真实 tsserver v2 冒烟：registerTypeScriptV2 → LanguagePlatform → attachLspEngine → 真 typescript-language-server，跨文件 hover/definition/diagnostics 等有真实输出',
  { skip: ENABLED ? false : 'set DSH_REAL_TSSERVER=1 to run the real tsserver v2 acceptance' },
  async (t) => {
    const serverPath = await firstExisting(serverCandidates())
    if (serverPath === undefined) {
      t.skip('no real typescript-language-server found (set DSH_REAL_TSSERVER_PATH)')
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
    const { registerTypeScriptV2 } = await import('../lib/v2/register.js')
    const { TypeScriptLanguageServiceHost } = await import('../lib/language-service/definition.js')

    const root = await mkdtemp(join(tmpdir(), 'dsh-v2-real-tsserver-'))
    for (const [relative, text] of Object.entries({
      'tsconfig.json': TSCONFIG,
      'src/lib/math.ts': MATH_TS,
      'src/main.ts': MAIN_TS,
      'src/complete.ts': COMPLETE_TS,
      'src/refactor.ts': REFACTOR_TS,
    })) {
      const absolute = join(root, relative)
      await mkdir(dirname(absolute), { recursive: true })
      await writeFile(absolute, text)
    }
    await mkdir(join(root, 'node_modules'), { recursive: true })
    await symlink(repoTs, join(root, 'node_modules', 'typescript'), 'dir')

    const host = new TypeScriptLanguageServiceHost({ settings: () => manualServerSettingsPort(serverPath) })
    const execution = createChildProcessExecutionPort()
    const appliedEdits = []
    const platform = new LanguagePlatform({
      ports: createNodePorts({ execution: execution.port, readRoot: root }),
    })
    const registration = registerTypeScriptV2(platform, { host })
    const capabilityReports = []
    const engine = attachLspEngine(platform, {
      execution: execution.port,
      documents: lspDocumentSourceFromNode(root),
      snippetSupport: true,
      requestTimeoutMs: 60_000,
      applyEdit: async (edit, context) => {
        appliedEdits.push({ edit, root: context.root })
        return {
          applied: true,
          preview: {
            ok: true,
            issues: [],
            files: edit.changes.map((change) => ({ uri: change.uri, kind: 'modify' })),
            affected: edit.changes.map((change) => change.uri),
          },
        }
      },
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

    const providerId = 'typescript#language-server'
    const feature = (name, request, extra = {}) =>
      platform.requestFeature({
        root,
        feature: name,
        languageId: 'typescript',
        request,
        signal: extra.signal ?? new AbortController().signal,
        ...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }),
      })

    // 1) 注册与解析（不启动进程）。
    assert.equal(platform.reconcile('typescript').ok, true)
    assert.deepEqual(platform.resolveFeatureProviders('definition', 1, 'typescript'), [providerId])
    assert.deepEqual(platform.resolveFeatureProviders('hover', 1, 'typescript'), [providerId])
    assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'typescript'), [providerId])
    assert.equal(execution.starts.length, 0)
    assert.equal(engine.sessionStatus(providerId), undefined)

    // 2) 跨文件 definition：main.ts 的 add(1, 2) → src/lib/math.ts 的 export function add。
    const addPosition = positionOf(MAIN_TS, 'add(1, 2)', 1)
    const definition = await eventually(
      async () => {
        const result = await feature('definition', { uri: 'src/main.ts', position: addPosition })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.some((location) => location.uri === 'src/lib/math.ts') ? result : undefined
      },
      { label: 'definition of add (cross-file)' },
    )
    assert.deepEqual(definition.providers, [providerId])
    t.diagnostic(`definition result: ${JSON.stringify(definition.value)}`)
    const target = definition.value.find((location) => location.uri === 'src/lib/math.ts')
    assert.ok(target !== undefined, JSON.stringify(definition.value))
    assert.equal(target.range.start.line, MATH_TS.split('\n').findIndex((line) => line.startsWith('export function add')))
    assert.equal(execution.starts.length, 1)

    // 3) 真实握手与能力收窄。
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
    assert.ok(
      effectiveIds.has('codeActions'),
      `typescript-language-server 6.1.0 handshake must expose codeActions; got ${[...effectiveIds].join(', ')}`,
    )
    const declared = platform.provider(providerId).descriptor.features.map((ref) => ref.id)
    for (const id of declared.filter((featureId) => !effectiveIds.has(featureId))) {
      assert.ok(!platform.resolveFeatureProviders(id, 1, 'typescript').includes(providerId))
    }
    const session = engine.sessionStatus(providerId, root)
    assert.ok(session !== undefined)
    assert.equal(session.pid, execution.starts[0].pid)
    t.diagnostic(`typescript effective ${status.effectiveFeatures.length}/${declared.length}`)

    // 4) hover：真实 markdown 含函数签名。
    const hover = await eventually(
      async () => {
        const result = await feature('hover', { uri: 'src/main.ts', position: addPosition })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value !== null ? result : undefined
      },
      { label: 'hover on add' },
    )
    const hoverText = JSON.stringify(hover.value)
    assert.match(hoverText, /add/u)
    assert.match(hoverText, /number/u)

    // 5) diagnostics：真实 tsserver 报出 "'string' is not assignable to 'number'"。
    const diagnostics = await eventually(
      async () => {
        const result = await feature('diagnostics', { uri: 'src/main.ts' })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.length > 0 ? result : undefined
      },
      { label: 'typescript diagnostics for src/main.ts' },
    )
    assert.deepEqual(diagnostics.providers, [providerId])
    assert.ok(
      diagnostics.value.some((item) => /not assignable/u.test(item.message)),
      `expected type error diagnostic, got: ${JSON.stringify(diagnostics.value)}`,
    )
    const brokenLine = MAIN_TS.split('\n').findIndex((line) => line.includes("'not a number'"))
    assert.ok(
      diagnostics.value.some((item) => item.range.start.line === brokenLine),
      `expected diagnostic on line ${String(brokenLine)}, got: ${JSON.stringify(diagnostics.value)}`,
    )
    assert.ok(diagnostics.value.some((item) => item.severity === 'error'))
    t.diagnostic(`typescript diagnostics: ${diagnostics.value.map((item) => item.message).join(' | ')}`)

    // 6) documentSymbols：math.ts 的 Point / add。
    const symbols = await feature('documentSymbols', { uri: 'src/lib/math.ts' })
    assert.equal(symbols.ok, true, JSON.stringify(symbols.ok ? {} : symbols.failure))
    const symbolNames = symbols.value.map((symbol) => symbol.name)
    assert.ok(symbolNames.includes('Point'), JSON.stringify(symbolNames))
    assert.ok(symbolNames.includes('add'), JSON.stringify(symbolNames))

    // 7) completion：`text.` 的真实字符串候选。
    const completePosition = positionOf(COMPLETE_TS, 'text.', 'text.'.length)
    const completion = await eventually(
      async () => {
        const result = await feature('completion', { uri: 'src/complete.ts', position: completePosition })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.items.length > 0 ? result : undefined
      },
      { label: 'completion after text.' },
    )
    const labels = completion.value.items.map((item) => item.label)
    assert.ok(
      labels.some((label) => /^(toUpperCase|toLowerCase|charAt|substring)/u.test(label)),
      `expected string completion candidates, got ${JSON.stringify(labels.slice(0, 20))}`,
    )

    // 8) workspaceSymbols（真实 tsserver 支持时）；能力被收窄时诚实拒绝。
    if (effectiveIds.has('workspaceSymbols')) {
      const workspaceSymbols = await eventually(
        async () => {
          const result = await feature('workspaceSymbols', { query: 'add' })
          assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
          return result.value.length > 0 ? result : undefined
        },
        { label: 'workspace symbols for add' },
      )
      assert.ok(workspaceSymbols.value.some((symbol) => /add|Point/u.test(symbol.name)))
    } else {
      const unsupported = await feature('workspaceSymbols', { query: 'add' })
      assert.equal(unsupported.ok, false)
      assert.equal(unsupported.failure.code, 'unsupported')
    }

    // 8.5) codeActions → 真实重构动作：tsserver 的 Extract 通过 refactor.* 动作返回，
    // 动作携带命令而非 edit/data；执行命令走 workspace/executeCommand，服务端用
    // workspace/applyEdit 回传真实 WorkspaceEdit（宿主网关钩子收到编辑）。
    const refactorRange = (() => {
      const start = positionOf(REFACTOR_TS, 'a + b')
      return { start, end: { line: start.line, character: start.character + 'a + b'.length } }
    })()
    const codeActions = await feature('codeActions', {
      uri: 'src/refactor.ts',
      range: refactorRange,
      context: { diagnostics: [], only: ['refactor'] },
    })
    assert.equal(codeActions.ok, true, JSON.stringify(codeActions.ok ? {} : codeActions.failure))
    t.diagnostic(`typescript refactor actions: ${codeActions.value.map((action) => `${action.title} [${action.kind ?? ''}]`).join(' | ')}`)
    assert.ok(
      codeActions.value.some((action) => action.kind === 'refactor.extract.constant'),
      `expected a real Extract-to-constant refactor, got ${JSON.stringify(codeActions.value.map((action) => [action.title, action.kind]))}`,
    )
    const extract = codeActions.value.find((action) => action.kind === 'refactor.extract.constant')
    assert.ok(extract !== undefined)
    assert.equal(extract.edit, undefined, 'refactor actions do not carry a pre-computed edit')
    assert.equal(extract.data, undefined, 'TS refactors resolve through a command, not codeAction/resolve data')
    assert.equal(extract.command?.command, '_typescript.applyRefactoring')
    assert.ok(Array.isArray(extract.command?.arguments) && extract.command.arguments.length > 0)
    assert.equal(extract.providerId, providerId)
    const implementation = platform.provider(providerId).implementation
    const appliedBefore = appliedEdits.length
    const outcome = await engine.executeCommand(
      implementation,
      extract.command.command,
      extract.command.arguments ?? [],
      {
        root,
        languageId: 'typescript',
        providerId,
        signal: new AbortController().signal,
        log: () => {},
      },
    )
    assert.equal(appliedEdits.length, appliedBefore + 1, 'server workspace/applyEdit must reach the host hook')
    assert.equal(appliedEdits[appliedBefore].root, root)
    const refactorEdit = appliedEdits[appliedBefore].edit
    assert.ok(
      refactorEdit.changes.some((change) => change.uri === 'src/refactor.ts'),
      `workspace edit must target the refactored file with a workspace-relative URI: ${JSON.stringify(refactorEdit.changes.map((change) => change.uri))}`,
    )
    assert.ok(
      refactorEdit.changes.some((change) =>
        change.edits.some((edit) => /const\s+\w+\s*=\s*a\s*\+\s*b/u.test(edit.newText) || /\w+\s*=\s*a\s*\+\s*b/u.test(edit.newText)),
      ),
      `extract-to-constant edit must introduce a constant: ${JSON.stringify(refactorEdit.changes)}`,
    )
    assert.equal(outcome.appliedEdits?.length, 1, 'engine.executeCommand returns the applied WorkspaceEdit preview')

    // 9) 同一会话复用同一个进程；已中止 signal 返回 cancelled。
    assert.equal(execution.starts.length, 1, 'all requests share the single tsserver process')
    const aborted = new AbortController()
    aborted.abort()
    const cancelled = await feature(
      'hover',
      { uri: 'src/main.ts', position: addPosition },
      { signal: aborted.signal },
    )
    assert.equal(cancelled.ok, false)
    assert.equal(cancelled.failure.code, 'cancelled')

    // 10) disposeAll 关闭进程并清会话。
    const pid = session.pid
    await engine.disposeAll()
    assert.equal(engine.sessionStatus(providerId), undefined)
    assert.equal(await waitForExit(pid), true, `tsserver process ${String(pid)} should exit after disposeAll`)
  },
)
