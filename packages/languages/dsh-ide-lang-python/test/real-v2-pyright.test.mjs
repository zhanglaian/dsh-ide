/**
 * **Language Platform v2 真实 pyright 冒烟（env-gated）**。
 *
 * 真实链路：真实 `LanguagePlatform` + 真实 `LanguageServerEngine`（`attachLspEngine`）
 * + 真实 child_process `ExecutionPort` + 真实 `pyright-langserver`，经
 * `registerPythonV2` 注册的 `python#pyright` provider 走 `platform.requestFeature`。
 *
 * 覆盖：
 * - `platform.resolveFeatureProviders('definition', 1, 'python')` 命中 `python#pyright`；
 * - 真实 `initialize` 握手（`onCapabilities` 收到服务端 capabilities）、
 *   `attachLspEngine` 上报健康且 `platform.resolveFeatureProviders` 随能力收窄；
 * - 临时 Python 项目（`pyrightconfig.json` strict + 跨文件函数 + 故意类型错误）上的
 *   真实 `hover` / `definition` / `completion` / `documentSymbols` /
 *   `workspaceSymbols` / `diagnostics`（诊断走 push 缓存，轮询到真实发布为止）；
 * - 已中止 signal 的请求返回 `cancelled`；`engine.disposeAll()` 后会话消失、进程退出，
 *   下一个请求重新懒启动（再次握手）；
 * - `registration.dispose()` / `platform.dispose()` 清理。
 *
 * ## 环境变量与默认候选路径
 *
 * - `DSH_REAL_PYRIGHT=1`（必需）：未设置时整个测试 skip，不假报 PASS；
 * - `DSH_REAL_PYRIGHT_PATH`（可选）：显式指定 `pyright-langserver` 可执行文件；
 *   未设置时依次尝试默认候选：
 *   1. `$HOME/.dsh/dshIDE/language-servers/python/1.1.414/node_modules/.bin/pyright-langserver`
 *   2. `$HOME/.dsh/dshIDE/language-servers/node_modules/.bin/pyright-langserver`
 *   3. `$HOME/.dsh/dshIDE/language-services/node_modules/.bin/pyright-langserver`
 * - `DSH_REAL_PYTHON`（可选）：传给 pyright 的项目解释器；默认 `/usr/bin/python3`
 *   （通过设置端口按手动模式注入解释器产物，不依赖全局配置）；
 * - `DSH_REAL_PYRIGHT_TIMEOUT_MS`（可选）：单次等待上限，默认 60000。
 *
 * 跑法（仓库根目录）：
 *
 * ```bash
 * DSH_REAL_PYRIGHT=1 node --test packages/languages/dsh-ide-lang-python/test/real-v2-pyright.test.mjs
 * ```
 *
 * 依赖仓库当前构建产物（各包 `lib/`）；若修改了 `src/`，先由 lead 统一构建或临时
 * 编译到 `.scratch` 并用 `PYTHON_V2_LIB` 指向（本测试只读已构建的 `lib/`）。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import test from 'node:test'

const ENABLED = process.env.DSH_REAL_PYRIGHT === '1'
const HOME = process.env.HOME ?? process.env.USERPROFILE ?? ''
const PYTHON = process.env.DSH_REAL_PYTHON ?? '/usr/bin/python3'
const TIMEOUT_MS = Number(process.env.DSH_REAL_PYRIGHT_TIMEOUT_MS ?? 60_000)

/** 候选 `pyright-langserver` 路径（env 优先）。 */
function serverCandidates() {
  return [
    process.env.DSH_REAL_PYRIGHT_PATH,
    `${HOME}/.dsh/dshIDE/language-servers/python/1.1.414/node_modules/.bin/pyright-langserver`,
    `${HOME}/.dsh/dshIDE/language-servers/node_modules/.bin/pyright-langserver`,
    `${HOME}/.dsh/dshIDE/language-services/node_modules/.bin/pyright-langserver`,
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

/** 等待进程真正退出（ESRCH）。 */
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
 * 语义与 `packages/base/dsh-ide-languages/test/fixtures/execution-port.mjs` 等价：
 * start 的句柄具备 result/write/close/cancel/onStdout/onStderr，供 `LspSession` 使用。
 */
function createChildProcessExecutionPort() {
  const starts = []
  const execs = []

  const port = {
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
        const signal = request.signal
        const onAbort = () => child.kill('SIGKILL')
        if (signal !== undefined) {
          if (signal.aborted) child.kill('SIGKILL')
          else signal.addEventListener('abort', onAbort, { once: true })
        }
        let settled = false
        const finish = (exitCode, exitSignal, extraError) => {
          if (settled) return
          settled = true
          if (signal !== undefined) signal.removeEventListener('abort', onAbort)
          resolve({
            exitCode,
            ...(exitSignal ? { signal: exitSignal } : {}),
            stdout: Buffer.concat(out).toString('utf8'),
            stderr: `${Buffer.concat(err).toString('utf8')}${extraError === undefined ? '' : String(extraError)}`,
            durationMs: Date.now() - startedAt,
            ...(signal?.aborted ? { cancelled: true } : {}),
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
  }

  return { port, starts, execs }
}

/** 真实设置端口：server 走手动路径，解释器手动指向已知可用的 Python。 */
function settingsPortOf(serverPath) {
  return {
    effective: async () => ({
      path: { value: serverPath, source: 'global' },
      version: { value: '', source: 'builtin' },
      installPolicy: { value: 'manual', source: 'builtin' },
      trace: { value: 'off', source: 'builtin' },
    }),
    artifact: async (_serviceId, _root, artifactId) =>
      artifactId === 'server'
        ? { mode: { value: 'manual', source: 'global' }, path: { value: serverPath, source: 'global' } }
        : { mode: { value: 'manual', source: 'global' }, path: { value: PYTHON, source: 'global' } },
  }
}

const FILES = {
  'pyrightconfig.json': JSON.stringify({
    include: ['**/*.py'],
    exclude: ['venv'],
    venvPath: '.',
    venv: 'venv',
    pythonVersion: '3.11',
    typeCheckingMode: 'strict',
  }),
  'lib.py': `def add(a: int, b: int) -> int:
    """Add two integers."""
    return a + b


def loose(x):
    return x
`,
  'main.py': `from lib import add, loose

result: int = add(1, 2)
broken: int = "not an int"
unknown = loose(1)
`,
  'completion_demo.py': `s = "abc"
s.
`,
  'call_hierarchy.py': `def inner(x: int) -> int:
    return x + 1


def middle(x: int) -> int:
    return inner(x) + 1


def outer() -> int:
    return middle(1)
`,
  'classes.py': `class Base:
    pass


class Child(Base):
    pass
`,
  // reportMissingTypeStubs 的真实触发点：venv 里有一个缺 .pyi 的第三方包 stubless。
  'stub_user.py': `import stubless

value = stubless.thing + 1
`,
  'venv/lib/python3.11/site-packages/stubless/__init__.py': 'thing = 1\n',
}

test(
  '★ 真实 pyright v2 冒烟：registerPythonV2 → LanguagePlatform → attachLspEngine → 真 pyright-langserver，握手/收窄与真实 feature 输出',
  { skip: ENABLED ? false : 'set DSH_REAL_PYRIGHT=1 to run the real pyright v2 acceptance' },
  async (t) => {
    const serverPath = await firstExisting(serverCandidates())
    if (serverPath === undefined) {
      t.skip('no real pyright-langserver found (set DSH_REAL_PYRIGHT_PATH)')
      return
    }
    try {
      await access(PYTHON)
    } catch {
      t.skip(`no python interpreter at ${PYTHON} (set DSH_REAL_PYTHON)`)
      return
    }

    const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
    const { attachLspEngine } = await import('../../../base/dsh-ide-languages/lib/host/lsp/index.js')
    const { lspDocumentSourceFromNode, createNodePorts } = await import(
      '../../../base/dsh-ide-languages/lib/host/ports.js'
    )
    const { registerPythonV2 } = await import('../lib/v2/register.js')
    const { PythonLanguageServiceHost } = await import('../lib/language-service/definition.js')

    const root = await mkdtemp(join(tmpdir(), 'dsh-v2-real-pyright-'))
    for (const [relative, text] of Object.entries(FILES)) {
      const absolute = join(root, relative)
      await mkdir(dirname(absolute), { recursive: true })
      await writeFile(absolute, text)
    }

    const settingsPort = settingsPortOf(serverPath)
    const host = new PythonLanguageServiceHost({ settings: () => settingsPort })
    const execution = createChildProcessExecutionPort()
    const ports = createNodePorts({ execution: execution.port, readRoot: root })
    const platform = new LanguagePlatform({ ports })
    const registration = registerPythonV2(platform, { host })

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

    const feature = (name, request, extra = {}) =>
      platform.requestFeature({
        root,
        feature: name,
        languageId: 'python',
        request,
        signal: extra.signal ?? new AbortController().signal,
        ...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }),
      })

    // 1) 注册与解析：不启动进程时 pyright 就是定义/悬停等 feature 的候选。
    assert.equal(platform.reconcile('python').ok, true)
    const declared = platform.provider('python#pyright').descriptor.features.map((ref) => ref.id)
    for (const name of [
      'definition',
      'hover',
      'completion',
      'documentSymbols',
      'workspaceSymbols',
      'diagnostics',
      'callHierarchyPrepare',
      'callHierarchyIncomingCalls',
      'callHierarchyOutgoingCalls',
    ]) {
      assert.ok(declared.includes(name), `manifest declares ${name}`)
    }
    for (const name of ['typeHierarchyPrepare', 'typeHierarchySupertypes', 'typeHierarchySubtypes']) {
      assert.equal(declared.includes(name), false, `pyright must not declare ${name}`)
      assert.deepEqual(platform.resolveFeatureProviders(name, 1, 'python'), ['python#type-hierarchy'])
    }
    assert.deepEqual(platform.resolveFeatureProviders('callHierarchyPrepare', 1, 'python'), ['python#pyright'])
    assert.deepEqual(platform.resolveFeatureProviders('callHierarchyIncomingCalls', 1, 'python'), ['python#pyright'])
    assert.deepEqual(platform.resolveFeatureProviders('callHierarchyOutgoingCalls', 1, 'python'), ['python#pyright'])
    assert.deepEqual(platform.resolveFeatureProviders('definition', 1, 'python'), ['python#pyright'])
    assert.deepEqual(platform.resolveFeatureProviders('hover', 1, 'python'), ['python#pyright'])
    assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'python'), [
      'python#pyright',
      'python#ruff-lint',
    ])
    assert.equal(execution.starts.length, 0, 'registration is lazy: no process yet')
    assert.equal(engine.sessionStatus('python#pyright'), undefined)

    // 诊断断言只针对 pyright：禁用 ruff-lint，避免聚合对 PATH 中 ruff 的依赖。
    platform.setProviderEnabled('python#ruff-lint', false)
    // codeActions 的真实 pyright 能力在末尾单独验证（先禁用内置 companion，避免进程计数串线）。
    platform.setProviderEnabled('python#refactor', false)

    // 2) 首个真实请求：definition（跨文件 add(1,2) → lib.py 的 def add）。
    const definition = await eventually(
      async () => {
        const result = await feature('definition', {
          uri: 'main.py',
          position: { line: 2, character: 15 },
        })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.length > 0 ? result : undefined
      },
      { label: 'definition of add(1, 2)' },
    )
    assert.equal(definition.providers[0], 'python#pyright')
    assert.equal(definition.value[0].uri, 'lib.py')
    assert.equal(definition.value[0].range.start.line, 0)
    assert.ok(definition.value[0].range.start.character <= 6, JSON.stringify(definition.value[0]))
    assert.equal(execution.starts.length, 1, 'one process per root')

    // 3) 握手与能力收窄：attachLspEngine 已上报健康，effective 为 provider ∩ 服务端能力。
    assert.equal(capabilityReports.length, 1)
    assert.equal(capabilityReports[0].providerId, 'python#pyright')
    assert.ok(capabilityReports[0].serverCapabilities.hoverProvider)
    assert.ok(capabilityReports[0].serverCapabilities.definitionProvider)
    assert.equal(capabilityReports[0].serverCapabilities.callHierarchyProvider, true)
    assert.equal(capabilityReports[0].serverCapabilities.typeHierarchyProvider, undefined)
    const status = platform.providerStatus('python#pyright')
    assert.equal(status.healthy, true, JSON.stringify(status.lastError))
    assert.equal(status.state, 'ready')
    assert.deepEqual(status.effectiveFeatures, capabilityReports[0].effective)
    assert.ok(status.effectiveFeatures.length > 0)
    assert.ok(status.effectiveFeatures.some((ref) => ref.id === 'hover'))
    for (const name of ['callHierarchyPrepare', 'callHierarchyIncomingCalls', 'callHierarchyOutgoingCalls']) {
      assert.ok(status.effectiveFeatures.some((ref) => ref.id === name), `effective feature ${name}`)
      assert.deepEqual(platform.resolveFeatureProviders(name, 1, 'python'), ['python#pyright'])
    }
    const effectiveIds = new Set(status.effectiveFeatures.map((ref) => ref.id))
    const narrowed = declared.filter((id) => !effectiveIds.has(id))
    for (const id of narrowed) {
      assert.ok(
        !platform.resolveFeatureProviders(id, 1, 'python').includes('python#pyright'),
        `narrowed feature "${id}" must not be resolved to python#pyright after handshake`,
      )
    }
    const session = engine.sessionStatus('python#pyright', root)
    assert.ok(session !== undefined)
    assert.equal(session.state, 'ready')
    assert.equal(typeof session.pid, 'number')
    assert.equal(session.pid, execution.starts[0].pid)
    t.diagnostic(
      `pyright effective ${status.effectiveFeatures.length}/${declared.length}; narrowed=[${narrowed.join(',')}]`,
    )

    // 4) hover：真实 markdown 内容包含函数签名（int/add）。
    const hover = await eventually(
      async () => {
        const result = await feature('hover', {
          uri: 'main.py',
          position: { line: 2, character: 15 },
        })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value !== null ? result : undefined
      },
      { label: 'hover on add(1, 2)' },
    )
    const hoverText = JSON.stringify(hover.value)
    assert.match(hoverText, /add/u)
    assert.match(hoverText, /int/u)

    // 5) completion：`s.` 的真实候选里有字符串方法（upper/lower 等）。
    const completion = await eventually(
      async () => {
        const result = await feature('completion', {
          uri: 'completion_demo.py',
          position: { line: 1, character: 2 },
        })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.items.length > 0 ? result : undefined
      },
      { label: 'completion after s.' },
    )
    const labels = completion.value.items.map((item) => item.label)
    assert.ok(
      labels.some((label) => /^(upper|lower|strip|startswith)/u.test(label)),
      `expected string methods in completion, got ${JSON.stringify(labels.slice(0, 20))}`,
    )

    // 6) documentSymbols：lib.py 的 add / loose 都在大纲里。
    const documentSymbols = await feature('documentSymbols', { uri: 'lib.py' })
    assert.equal(documentSymbols.ok, true, JSON.stringify(documentSymbols.ok ? {} : documentSymbols.failure))
    const symbolNames = documentSymbols.value.map((symbol) => symbol.name)
    assert.ok(symbolNames.includes('add'), JSON.stringify(symbolNames))
    assert.ok(symbolNames.includes('loose'), JSON.stringify(symbolNames))
    const addSymbol = documentSymbols.value.find((symbol) => symbol.name === 'add')
    assert.equal(addSymbol.kind, 'function')

    // 7) workspaceSymbols：pyright 服务端若支持则应有真实候选；不支持则必须由能力收窄
    //    排除（请求被内核按 unsupported 拒绝，不能伪造空结果）。
    if (effectiveIds.has('workspaceSymbols')) {
      const workspaceSymbols = await eventually(
        async () => {
          const result = await feature('workspaceSymbols', { query: 'add' })
          assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
          return result.value.length > 0 ? result : undefined
        },
        { label: 'workspace symbols for add' },
      )
      assert.ok(
        workspaceSymbols.value.some((symbol) => symbol.name.includes('add') || symbol.name.includes('loose')),
        JSON.stringify(workspaceSymbols.value),
      )
    } else {
      const unsupported = await feature('workspaceSymbols', { query: 'add' })
      assert.equal(unsupported.ok, false)
      assert.equal(unsupported.failure.code, 'unsupported')
      t.diagnostic('pyright 1.1.414 server does not advertise workspaceSymbolProvider; feature honestly unsupported')
    }

    // 8) diagnostics（push 缓存）：轮询直到 pyright 发布诊断，并含 strict 类型错误。
    const diagnostics = await eventually(
      async () => {
        const result = await feature('diagnostics', { uri: 'main.py' })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.length > 0 ? result : undefined
      },
      { label: 'pyright diagnostics for main.py' },
    )
    assert.deepEqual(diagnostics.providers, ['python#pyright'])
    assert.ok(diagnostics.value.every((item) => item.uri === 'main.py'))
    const messages = diagnostics.value.map((item) => item.message)
    assert.ok(
      messages.some((message) => /not.{0,20}assignable|Literal\["?not an int|is not assignable/u.test(message)),
      `expected assignment type error, got: ${JSON.stringify(messages)}`,
    )
    assert.ok(
      diagnostics.value.some((item) => item.severity === 'error'),
      JSON.stringify(diagnostics.value),
    )
    t.diagnostic(`pyright diagnostics: ${diagnostics.value.length} (${messages.slice(0, 3).join(' | ')})`)

    // 9) 再次复用同一进程（不会每个请求起一个）。
    const hoverAgain = await feature('hover', {
      uri: 'lib.py',
      position: { line: 0, character: 5 },
    })
    assert.equal(hoverAgain.ok, true, JSON.stringify(hoverAgain.ok ? {} : hoverAgain.failure))
    assert.equal(execution.starts.length, 1, 'all requests share the single session process')

    // 10) 取消：已中止的 signal 在一次请求中也返回 cancelled（不换源、不伪造值）。
    const aborted = new AbortController()
    aborted.abort()
    const cancelled = await feature(
      'hover',
      { uri: 'main.py', position: { line: 2, character: 15 } },
      { signal: aborted.signal },
    )
    assert.equal(cancelled.ok, false)
    assert.equal(cancelled.failure.code, 'cancelled')

    // 11) 退出清理：disposeProvider 关闭这个 provider 的会话并杀掉真实进程；之后可重新懒启动。
    //      （disposeAll 是引擎卸载，不再允许后续请求——生产里重启用的是 disposeProvider。）
    const firstPid = session.pid
    await engine.disposeProvider('python#pyright', root)
    assert.equal(engine.sessionStatus('python#pyright', root), undefined)
    assert.equal(
      await waitForExit(firstPid),
      true,
      `pyright process ${String(firstPid)} should exit after disposeProvider`,
    )
    const restarted = await eventually(
      async () => {
        const result = await feature('hover', { uri: 'lib.py', position: { line: 0, character: 5 } })
        return result.ok && result.value !== null ? result : undefined
      },
      { label: 'hover after session disposal (relaunch)' },
    )
    assert.equal(restarted.ok, true)
    assert.equal(execution.starts.length, 2, 'disposed session is re-launched lazily on next request')
    assert.notEqual(execution.starts[1].pid, firstPid)
    assert.equal(capabilityReports.length, 2, 'new session performs a fresh real handshake')
    await engine.disposeProvider('python#pyright', root)
    assert.equal(
      await waitForExit(execution.starts[1].pid),
      true,
      'second pyright process should exit after disposeProvider',
    )
    assert.equal(engine.sessionStatus('python#pyright'), undefined)

    // 12) 真实 pyright 1.1.414 的 codeActions 能力边界：
    //     - codeActionProvider 只声明 quickfix / source.organizeImports；
    //     - only=refactor / refactor.extract / source.organizeImports 都返回 []；
    //     - 只有缺 stub 的 quickfix 返回 Create Type Stub（纯 command，无 edit）；
    //     - codeAction/resolve 未实现（server 没有 resolveProvider）；
    //     - executeCommandProvider.commands 为 []，v2 引擎拒绝未 advertise 的命令。
    const stubRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 15 } }
    for (const only of [['refactor'], ['refactor.extract'], ['source.organizeImports']]) {
      const empty = await feature('codeActions', {
        uri: 'main.py',
        range: { start: { line: 2, character: 14 }, end: { line: 2, character: 23 } },
        context: { diagnostics: [], triggerKind: 'invoked', only },
      })
      assert.equal(empty.ok, true, JSON.stringify(empty.ok ? {} : empty.failure))
      assert.deepEqual(empty.providers, ['python#pyright'])
      assert.deepEqual(empty.value, [], `pyright 1.1.414 returns no ${only.join(',')} actions`)
    }

    const firstSessionCapabilities = capabilityReports[0].serverCapabilities
    assert.deepEqual(firstSessionCapabilities.codeActionProvider.codeActionKinds, [
      'quickfix',
      'source.organizeImports',
    ])
    assert.deepEqual(firstSessionCapabilities.executeCommandProvider.commands, [])
    assert.equal(firstSessionCapabilities.codeActionProvider.resolveProvider, undefined)

    // 先经一个位置请求让 pyright 打开并分析 stub_user.py（编辑器里通常已由诊断轮询
    // 触发）；仅发 codeAction 时 pyright 1.1.414 不会主动触发该文件的类型分析。
    const stubOpen = await feature('hover', {
      uri: 'stub_user.py',
      position: { line: 0, character: 8 },
    })
    assert.equal(stubOpen.ok, true, JSON.stringify(stubOpen.ok ? {} : stubOpen.failure))
    const quickfix = await eventually(
      async () => {
        const result = await feature('codeActions', {
          uri: 'stub_user.py',
          range: stubRange,
          context: { diagnostics: [], triggerKind: 'invoked', only: ['quickfix'] },
        })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.length > 0 ? result : undefined
      },
      { label: 'pyright quickfix Create Type Stub' },
    )
    assert.deepEqual(quickfix.providers, ['python#pyright'])
    const stubAction = quickfix.value[0]
    assert.ok(stubAction)
    assert.equal(stubAction.kind, 'quickfix')
    assert.equal(stubAction.title, 'Create Type Stub For "stubless"')
    assert.equal(stubAction.providerId, 'python#pyright')
    assert.equal(stubAction.edit, undefined)
    assert.equal(stubAction.command?.command, 'pyright.createtypestub')
    assert.deepEqual(stubAction.command?.arguments?.[1], 'stubless')
    t.diagnostic(`pyright quickfix: ${JSON.stringify(quickfix.value)}`)

    const resolveAttempt = await feature('codeActions', {
      uri: 'stub_user.py',
      range: stubRange,
      context: { diagnostics: [], triggerKind: 'invoked' },
      resolve: { title: stubAction.title, kind: stubAction.kind, data: {} },
    })
    assert.equal(resolveAttempt.ok, false)
    assert.equal(resolveAttempt.failure.code, 'unsupported')
    assert.match(resolveAttempt.failure.message, /does not support codeAction\/resolve/u)

    const pyrightImplementation = platform.provider('python#pyright').implementation
    const commandFailure = await engine
      .executeCommand(
        pyrightImplementation,
        stubAction.command.command,
        stubAction.command.arguments ?? [],
        {
          root,
          languageId: 'python',
          providerId: 'python#pyright',
          signal: new AbortController().signal,
          log: () => {},
        },
      )
      .then(
        () => undefined,
        (error) => error?.failure ?? { message: String(error) },
      )
    assert.equal(commandFailure.code, 'unsupported')
    assert.match(commandFailure.message, /does not advertise command "pyright\.createtypestub"/u)

    // 13) 启用内置 companion 后，同一 codeActions（aggregate）请求里两个 providerId
    //     行为独立、不串线：pyright 对 only=refactor 仍为 []，python#refactor 返回
    //     基于未保存 overlay 文本的 Extract Variable（真实 edit，不是 command）。
    platform.setProviderEnabled('python#refactor', true)
    const overlayText = 'result = compute(4, 5) + 1\n'
    const startChar = overlayText.indexOf('compute(4, 5)')
    const aggregate = await platform.requestFeature({
      root,
      feature: 'codeActions',
      languageId: 'python',
      request: {
        uri: 'main.py',
        range: {
          start: { line: 0, character: startChar },
          end: { line: 0, character: startChar + 'compute(4, 5)'.length },
        },
        context: { diagnostics: [], triggerKind: 'invoked', only: ['refactor'] },
      },
      document: { uri: 'main.py', text: overlayText },
      signal: new AbortController().signal,
    })
    assert.equal(aggregate.ok, true, JSON.stringify(aggregate.ok ? {} : aggregate.failure))
    assert.deepEqual(aggregate.providers, ['python#pyright', 'python#refactor'])
    const pyrightPart = aggregate.byProvider.find((entry) => entry.providerId === 'python#pyright')
    const refactorPart = aggregate.byProvider.find((entry) => entry.providerId === 'python#refactor')
    assert.deepEqual(pyrightPart?.value, [], 'companion must not fabricate pyright refactor actions')
    assert.equal(refactorPart?.value.length, 1)
    const localAction = aggregate.value.find((action) => action.providerId === 'python#refactor')
    assert.ok(localAction)
    assert.equal(localAction.title, 'Extract variable')
    assert.equal(localAction.kind, 'refactor.extract')
    assert.deepEqual(localAction.edit?.changes.map((change) => change.uri), ['main.py'])
    assert.equal(localAction.command, undefined)
    assert.equal(aggregate.value.some((action) => action.providerId === 'python#pyright'), false)
    const companionStarts = execution.starts.filter((entry) =>
      String(entry.request.args?.[0] ?? '').endsWith('refactor-server.js'),
    )
    assert.equal(companionStarts.length, 1, 'companion LSP is started lazily via ExecutionPort')
    assert.equal(engine.sessionStatus('python#refactor')?.state, 'ready')
    await engine.disposeProvider('python#refactor', root)
    assert.equal(await waitForExit(companionStarts[0].pid), true)

    // 14) 真实 pyright 调用层次：prepare → incomingCalls / outgoingCalls 均走真实
    //     LSP 方法并回传 fromRanges；握手后 callHierarchy 三个 feature 保持解析到
    //     python#pyright，typeHierarchy 三个 feature 始终解析到 native provider，
    //     互不被对方不支持的握手能力挡住。
    const callWarmup = await eventually(
      async () => {
        const result = await feature('hover', {
          uri: 'call_hierarchy.py',
          position: { line: 4, character: 6 },
        })
        return result.ok ? result : undefined
      },
      { label: 'hover warmup for call_hierarchy.py' },
    )
    assert.equal(callWarmup.ok, true)
    const callPrepared = await eventually(
      async () => {
        const result = await feature('callHierarchyPrepare', {
          uri: 'call_hierarchy.py',
          position: { line: 4, character: 6 },
        })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.length > 0 ? result : undefined
      },
      { label: 'call hierarchy prepare middle' },
    )
    assert.deepEqual(callPrepared.providers, ['python#pyright'])
    const middleItem = callPrepared.value[0]
    assert.ok(middleItem)
    assert.equal(middleItem.name, 'middle')
    assert.equal(middleItem.kind, 'function')
    assert.equal(middleItem.uri, 'call_hierarchy.py')
    assert.deepEqual(middleItem.selectionRange, {
      start: { line: 4, character: 4 },
      end: { line: 4, character: 10 },
    })

    const incoming = await feature('callHierarchyIncomingCalls', { item: middleItem })
    assert.equal(incoming.ok, true, JSON.stringify(incoming.ok ? {} : incoming.failure))
    assert.deepEqual(incoming.providers, ['python#pyright'])
    const outerCall = incoming.value.find((call) => call.from.name === 'outer')
    assert.ok(outerCall, JSON.stringify(incoming.value))
    assert.equal(outerCall.from.kind, 'function')
    assert.equal(outerCall.from.uri, 'call_hierarchy.py')
    assert.ok(
      outerCall.fromRanges.some(
        (range) => range.start.line === 9 && range.start.character === 11,
      ),
      JSON.stringify(outerCall.fromRanges),
    )

    const outgoing = await feature('callHierarchyOutgoingCalls', { item: middleItem })
    assert.equal(outgoing.ok, true, JSON.stringify(outgoing.ok ? {} : outgoing.failure))
    assert.deepEqual(outgoing.providers, ['python#pyright'])
    const innerCall = outgoing.value.find((call) => call.to.name === 'inner')
    assert.ok(innerCall, JSON.stringify(outgoing.value))
    assert.equal(innerCall.to.kind, 'function')
    assert.equal(innerCall.to.uri, 'call_hierarchy.py')
    assert.ok(
      innerCall.fromRanges.some(
        (range) => range.start.line === 5 && range.start.character === 11,
      ),
      JSON.stringify(innerCall.fromRanges),
    )

    // 类型层次：pyright 握手没有 typeHierarchyProvider，但 native-semantic provider
    // 仍独立解析（classes.py 的真实类继承 fixture），不显示任何 pyright 伪造条目。
    assert.deepEqual(platform.resolveFeatureProviders('typeHierarchyPrepare', 1, 'python'), [
      'python#type-hierarchy',
    ])
    const typePrepared = await platform.requestFeature({
      root,
      feature: 'typeHierarchyPrepare',
      languageId: 'python',
      request: { uri: 'classes.py', position: { line: 4, character: 6 } },
      signal: new AbortController().signal,
    })
    assert.equal(typePrepared.ok, true, JSON.stringify(typePrepared.ok ? {} : typePrepared.failure))
    assert.deepEqual(typePrepared.providers, ['python#type-hierarchy'])
    const childClass = typePrepared.value[0]
    assert.ok(childClass)
    assert.equal(childClass.name, 'Child')
    assert.equal(childClass.kind, 'class')
    assert.equal(childClass.uri, 'classes.py')
    const classSupers = await platform.requestFeature({
      root,
      feature: 'typeHierarchySupertypes',
      languageId: 'python',
      request: { item: childClass },
      signal: new AbortController().signal,
    })
    assert.equal(classSupers.ok, true, JSON.stringify(classSupers.ok ? {} : classSupers.failure))
    assert.deepEqual(classSupers.value.map((item) => [item.name, item.uri]), [['Base', 'classes.py']])
    const classSubs = await platform.requestFeature({
      root,
      feature: 'typeHierarchySubtypes',
      languageId: 'python',
      request: { item: classSupers.value[0] },
      signal: new AbortController().signal,
    })
    assert.equal(classSubs.ok, true, JSON.stringify(classSubs.ok ? {} : classSubs.failure))
    assert.deepEqual(classSubs.value.map((item) => [item.name, item.uri]), [['Child', 'classes.py']])
  },
)
