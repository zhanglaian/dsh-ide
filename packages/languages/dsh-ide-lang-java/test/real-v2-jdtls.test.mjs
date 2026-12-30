/**
 * **Language Platform v2 真实 jdtls 冒烟（env-gated）**。
 *
 * 真实链路：真实 `LanguagePlatform` + 真实 `LanguageServerEngine`（`attachLspEngine`）
 * + 真实 child_process `ExecutionPort` + 真实 `jdtls`（启动用真实 JDK），经
 * `registerJavaV2` 注册的 `java#jdtls` provider 走 `platform.requestFeature`。
 *
 * 覆盖：
 * - 临时普通 Java 项目（`src/main/java/demo/App.java` + `Util.java`，含方法调用、
 *   跨文件调用、故意类型错误 `String broken = sum;`、待补全前缀 `Lis`）；
 * - 真实 `initialize` 握手（`onCapabilities` 收到服务端 capabilities）、
 *   `attachLspEngine` 上报健康且 `platform.resolveFeatureProviders` 随能力收窄；
 * - 真实 `hover` / `definition`（同文件 + 跨文件 Util.java）/ `completion`（`Lis`
 *   → JDK 类型候选）/ `diagnostics`（含类型错误）；jdtls 启动与索引较慢，全部轮询
 *   到真实结果（测试超时 300s）；
 * - 已中止 signal 的请求返回 `cancelled`；`engine.disposeAll()` 关闭真实 jdtls 进程。
 *
 * 依赖：本测试的 diagnostics 断言要求 kernel `host/lsp` 的 LSP 文档版本修复已构建进
 * `packages/base/dsh-ide-languages/lib/`（`session.ts` 用会话本地单调 int32 计数、
 * `ports.ts` 的 `versionOf` 返回 epoch 秒）。旧 lib 会把 mtime 毫秒发给 jdtls，Gson
 * 解析 int32 失败并丢弃 didOpen，导致 diagnostics 恒为空（已由 w3-overlay-commands 修复）。
 * 另外测试根目录取 `realpath(tmpdir())`：jdtls 会把文件 URI 规范到 canonical 路径，
 * 避免 `/var` → `/private/var` 造成 v2 相对 URI 映射失配。
 *
 * 沙箱内隔离：jdtls 的 data 目录放在独立临时目录（通过 `JavaLanguageServiceHost`
 * 的 `paths.dataDirOf` 注入），不写用户全局 jdtls 缓存。
 *
 * ## 环境变量与默认候选路径
 *
 * - `DSH_REAL_JDTLS=1`（必需）：未设置时整个测试 skip，不假报 PASS；
 * - `DSH_JDTLS_PATH`（可选）：jdtls 安装根（含 `plugins/` 与 `config_mac*`）；
 *   未设置时依次尝试：
 *   1. `$HOME/.dsh/dshIDE/jdtls/1.54.0-202511200503`
 *   2. `$HOME/.dsh/dshIDE/jdtls/` 下按版本目录倒序，取第一个结构完整的安装根；
 * - `DSH_REAL_JAVA_HOME`（可选）：JDK home；未设置时依次尝试：
 *   1. `$HOME/.dsh/toolchains/jdk-21/Contents/Home`（本机安装布局）
 *   2. `$HOME/.dsh/toolchains/jdk-21`
 *   3. `~/.dsh/dshIDE/settings.json` 的 `values["jdk.path"]`
 *   4. `JAVA_HOME`
 * - `DSH_REAL_JDTLS_TIMEOUT_MS`（可选）：等待上限，默认 180000（测试总超时 300000）。
 *
 * 跑法（仓库根目录）：
 *
 * ```bash
 * DSH_REAL_JDTLS=1 node --test packages/languages/dsh-ide-lang-java/test/real-v2-jdtls.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import test from 'node:test'

const ENABLED = process.env.DSH_REAL_JDTLS === '1'
const HOME = process.env.HOME ?? process.env.USERPROFILE ?? ''
const TIMEOUT_MS = Number(process.env.DSH_REAL_JDTLS_TIMEOUT_MS ?? 180_000)

async function isFile(path) {
  try {
    const info = await access(path)
    void info
    return true
  } catch {
    return false
  }
}

/** jdtls 安装根（含 plugins/ 与 config_mac*）候选。 */
async function jdtlsRootOf() {
  const explicit = process.env.DSH_JDTLS_PATH
  const candidates = []
  if (typeof explicit === 'string' && explicit !== '') candidates.push(explicit)
  candidates.push(`${HOME}/.dsh/dshIDE/jdtls/1.54.0-202511200503`)
  const base = `${HOME}/.dsh/dshIDE/jdtls`
  try {
    const versions = (await readdir(base)).sort().reverse()
    for (const version of versions) candidates.push(`${base}/${version}`)
  } catch {
    // 目录不存在：只用显式候选
  }
  for (const candidate of candidates) {
    try {
      const entries = await readdir(candidate)
      if (entries.includes('plugins') && entries.some((name) => /^config_mac/u.test(name) || /^config_linux/u.test(name))) {
        return candidate
      }
    } catch {
      // 试下一个
    }
  }
  return undefined
}

/** JDK home 候选。 */
async function jdkHomeOf() {
  const candidates = []
  if (typeof process.env.DSH_REAL_JAVA_HOME === 'string' && process.env.DSH_REAL_JAVA_HOME !== '') {
    candidates.push(process.env.DSH_REAL_JAVA_HOME)
  }
  candidates.push(`${HOME}/.dsh/toolchains/jdk-21/Contents/Home`)
  candidates.push(`${HOME}/.dsh/toolchains/jdk-21`)
  try {
    const parsed = JSON.parse(await readFile(`${HOME}/.dsh/dshIDE/settings.json`, 'utf8'))
    const configured = parsed?.values?.['jdk.path']
    if (typeof configured === 'string' && configured !== '') candidates.push(configured)
  } catch {
    // 没有全局设置文件：继续用其它候选
  }
  if (typeof process.env.JAVA_HOME === 'string' && process.env.JAVA_HOME !== '') {
    candidates.push(process.env.JAVA_HOME)
  }
  for (const candidate of candidates) {
    if (await isFile(join(candidate, 'bin', 'java'))) return candidate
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
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

/** 等待真实子进程退出（ESRCH）。 */
async function waitForExit(pid, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 150))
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
              }, 1_000)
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

/** 产物设置端口：jdtls 安装根与 JDK home 都走 manual（不写/不读用户全局配置）。 */
function artifactSettingsPort(jdtlsRoot, jdkHome) {
  const manual = (path) => ({
    mode: { value: 'manual', source: 'global' },
    path: { value: path, source: 'global' },
  })
  return {
    artifact: async (_serviceId, _root, artifactId) => {
      if (artifactId === 'server') return manual(jdtlsRoot)
      if (artifactId === 'jdk') return manual(jdkHome)
      return { mode: { value: 'auto', source: 'builtin' }, path: { value: '', source: 'builtin' } }
    },
  }
}

/** 在文本里定位一段内容的行列（0-based LSP 位置）。 */
function positionOf(text, needle, offset = 0) {
  const index = text.indexOf(needle)
  if (index === -1) throw new Error(`fixture is missing "${needle}"`)
  const before = text.slice(0, index + offset).split('\n')
  return { line: before.length - 1, character: before[before.length - 1].length }
}

const APP_SOURCE = `package demo;

public class App {
    private static int add(int a, int b) {
        return a + b;
    }

    public static void main(String[] args) {
        int sum = add(1, 2);
        int doubled = Util.doubleValue(3);
        String broken = sum;
        Lis
        System.out.println(sum + doubled + broken);
    }
}
`

const UTIL_SOURCE = `package demo;

public class Util {
    public static int doubleValue(int value) {
        return value * 2;
    }
}
`

test(
  '★ 真实 jdtls v2 冒烟：registerJavaV2 → LanguagePlatform → attachLspEngine → 真 jdtls，hover/definition（含跨文件）/completion/diagnostics 有真实输出',
  { skip: ENABLED ? false : 'set DSH_REAL_JDTLS=1 to run the real jdtls v2 acceptance', timeout: 300_000 },
  async (t) => {
    const jdtlsRoot = await jdtlsRootOf()
    if (jdtlsRoot === undefined) {
      t.skip('no real jdtls install root found (set DSH_JDTLS_PATH)')
      return
    }
    const jdkHome = await jdkHomeOf()
    if (jdkHome === undefined) {
      t.skip('no real JDK found (set DSH_REAL_JAVA_HOME)')
      return
    }

    const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
    const { attachLspEngine } = await import('../../../base/dsh-ide-languages/lib/host/lsp/index.js')
    const { lspDocumentSourceFromNode, createNodePorts } = await import(
      '../../../base/dsh-ide-languages/lib/host/ports.js'
    )
    const { registerJavaV2 } = await import('../lib/v2/register.js')
    const { JavaLanguageServiceHost } = await import('../lib/language-service/host.js')

    // canonical root: jdtls canonicalizes file URIs (/var -> /private/var on macOS)
    const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-v2-real-jdtls-'))
    const dataDir = await mkdtemp(join(tmpdir(), 'dsh-v2-real-jdtls-data-'))
    const appFile = 'src/main/java/demo/App.java'
    const utilFile = 'src/main/java/demo/Util.java'
    for (const [relative, text] of Object.entries({ [appFile]: APP_SOURCE, [utilFile]: UTIL_SOURCE })) {
      const absolute = join(root, relative)
      await mkdir(dirname(absolute), { recursive: true })
      await writeFile(absolute, text)
    }

    const host = new JavaLanguageServiceHost({
      artifactSettings: () => artifactSettingsPort(jdtlsRoot, jdkHome),
      paths: { dataDirOf: () => dataDir },
    })
    const execution = createChildProcessExecutionPort()
    const platform = new LanguagePlatform({
      ports: createNodePorts({ execution: execution.port, readRoot: root }),
    })
    const disposeRegistration = registerJavaV2(platform, { service: host.definition() })
    const capabilityReports = []
    const engine = attachLspEngine(platform, {
      execution: execution.port,
      documents: lspDocumentSourceFromNode(root),
      snippetSupport: true,
      requestTimeoutMs: 180_000,
      env: { ...process.env, JAVA_HOME: jdkHome },
      onCapabilities: (providerId, effective, serverCapabilities) => {
        capabilityReports.push({ providerId, effective, serverCapabilities })
      },
    })
    t.after(async () => {
      await engine.disposeAll()
      disposeRegistration()
      platform.dispose()
      await rm(root, { recursive: true, force: true })
      await rm(dataDir, { recursive: true, force: true })
    })

    const providerId = 'java#jdtls'
    const feature = (name, request, extra = {}) =>
      platform.requestFeature({
        root,
        feature: name,
        languageId: 'java',
        request,
        signal: extra.signal ?? new AbortController().signal,
        ...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }),
      })

    // 1) 注册与解析（不启动进程）。
    assert.equal(platform.reconcile('java').ok, true)
    for (const name of ['hover', 'definition', 'completion', 'diagnostics']) {
      assert.deepEqual(platform.resolveFeatureProviders(name, 1, 'java'), [providerId], name)
    }
    assert.equal(execution.starts.length, 0)
    assert.equal(engine.sessionStatus(providerId), undefined)

    // 2) 同文件 definition：触发 jdtls 启动/初始化/索引，轮询到方法声明。
    const addPosition = positionOf(APP_SOURCE, 'add(1, 2)', 1)
    const definition = await eventually(
      async () => {
        const result = await feature('definition', { uri: appFile, position: addPosition }, { timeoutMs: 180_000 })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.length > 0 ? result : undefined
      },
      { label: 'definition of add(1, 2)', timeoutMs: 240_000 },
    )
    const addDeclarationLine = APP_SOURCE.split('\n').findIndex((line) => line.includes('private static int add'))
    assert.ok(
      definition.value.some((location) => location.uri === appFile && location.range.start.line === addDeclarationLine),
      JSON.stringify(definition.value),
    )
    assert.equal(execution.starts.length, 1, 'one jdtls process per root')

    // 3) 真实握手与能力收窄。
    assert.equal(capabilityReports.length, 1)
    assert.equal(capabilityReports[0].providerId, providerId)
    assert.ok(capabilityReports[0].serverCapabilities.hoverProvider)
    assert.ok(capabilityReports[0].serverCapabilities.definitionProvider)
    assert.ok(capabilityReports[0].serverCapabilities.completionProvider)
    t.diagnostic(`serverCapabilities keys: ${Object.keys(capabilityReports[0].serverCapabilities).join(',')}`)
    assert.equal(
      capabilityReports[0].serverCapabilities.diagnosticProvider,
      undefined,
      'jdtls advertises no diagnosticProvider; diagnostics are publishDiagnostics (push) only',
    )
    const status = platform.providerStatus(providerId)
    assert.equal(status.healthy, true, JSON.stringify(status.lastError))
    assert.equal(status.state, 'ready')
    assert.deepEqual(status.effectiveFeatures, capabilityReports[0].effective)
    const effectiveIds = new Set(status.effectiveFeatures.map((ref) => ref.id))
    for (const id of ['hover', 'definition', 'completion', 'diagnostics']) {
      assert.ok(effectiveIds.has(id), `jdtls effective features should include ${id}`)
    }
    const declared = platform.provider(providerId).descriptor.features.map((ref) => ref.id)
    for (const id of declared.filter((featureId) => !effectiveIds.has(featureId))) {
      assert.ok(!platform.resolveFeatureProviders(id, 1, 'java').includes(providerId))
    }
    const session = engine.sessionStatus(providerId, root)
    assert.ok(session !== undefined)
    assert.equal(session.pid, execution.starts[0].pid)
    t.diagnostic(`java effective ${status.effectiveFeatures.length}/${declared.length}`)

    // 4) hover：真实 jdtls hover 含方法签名。
    const hover = await eventually(
      async () => {
        const result = await feature('hover', { uri: appFile, position: addPosition }, { timeoutMs: 60_000 })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value !== null ? result : undefined
      },
      { label: 'hover on add(1, 2)', timeoutMs: 120_000 },
    )
    const hoverText = JSON.stringify(hover.value)
    assert.match(hoverText, /add/u)
    assert.match(hoverText, /int/u)

    // 5) 跨文件 definition：Util.doubleValue(3) → Util.java 的声明（先让 jdtls 打开/索引 Util.java）。
    const utilSymbols = await feature('documentSymbols', { uri: utilFile }, { timeoutMs: 60_000 })
    assert.equal(utilSymbols.ok, true, JSON.stringify(utilSymbols.ok ? {} : utilSymbols.failure))
    const doubleValuePosition = positionOf(APP_SOURCE, 'Util.doubleValue(3)', 'Util.'.length + 1)
    const crossDefinition = await eventually(
      async () => {
        const result = await feature('definition', { uri: appFile, position: doubleValuePosition }, { timeoutMs: 60_000 })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.some((location) => location.uri === utilFile) ? result : undefined
      },
      { label: 'cross-file definition of Util.doubleValue', timeoutMs: 180_000 },
    )
    const doubleDeclarationLine = UTIL_SOURCE.split('\n').findIndex((line) => line.includes('public static int doubleValue'))
    assert.ok(
      crossDefinition.value.some(
        (location) => location.uri === utilFile && location.range.start.line === doubleDeclarationLine,
      ),
      JSON.stringify(crossDefinition.value),
    )
    t.diagnostic(`cross-file definition: ${JSON.stringify(crossDefinition.value)}`)

    // 6) completion：`Lis` 前缀处返回真实 JDK 类型候选。
    const lisLine = APP_SOURCE.split('\n').findIndex((line) => line.trim() === 'Lis')
    const completionPosition = { line: lisLine, character: APP_SOURCE.split('\n')[lisLine].indexOf('Lis') + 3 }
    const completion = await eventually(
      async () => {
        const result = await feature('completion', { uri: appFile, position: completionPosition }, { timeoutMs: 60_000 })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.items.length > 0 ? result : undefined
      },
      { label: 'completion at Lis prefix', timeoutMs: 180_000 },
    )
    const labels = completion.value.items.map((item) => item.label)
    assert.ok(labels.length > 0)
    assert.ok(
      labels.some((label) => /^(List|String|System|java)/u.test(label) || /List|String/u.test(label)),
      `expected JDK completion candidates, got ${JSON.stringify(labels.slice(0, 20))}`,
    )
    t.diagnostic(`completion: count=${labels.length} first=${JSON.stringify(labels.slice(0, 6))}`)

    // 7) diagnostics：真实 jdtls 发布类型错误（`String broken = sum;`）。
    const brokenLine = APP_SOURCE.split('\n').findIndex((line) => line.includes('String broken = sum'))
    const diagnostics = await eventually(
      async () => {
        const result = await feature('diagnostics', { uri: appFile }, { timeoutMs: 60_000 })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.some(
          (item) => item.uri === appFile && item.severity === 'error' && item.range.start.line === brokenLine,
        )
          ? result
          : undefined
      },
      { label: 'jdtls diagnostics for App.java', timeoutMs: 180_000 },
    )
    assert.deepEqual(diagnostics.providers, [providerId])
    const typeError = diagnostics.value.find(
      (item) => item.range.start.line === brokenLine && item.severity === 'error',
    )
    assert.ok(typeError !== undefined)
    assert.match(typeError.message, /String|int|convert|mismatch/iu)
    t.diagnostic(`diagnostics: ${diagnostics.value.map((item) => `${item.range.start.line}:${item.message}`).join(' | ')}`)

    // 8) 同一会话复用同一个进程；已中止 signal 返回 cancelled。
    assert.equal(execution.starts.length, 1, 'all requests share the single jdtls process')
    const aborted = new AbortController()
    aborted.abort()
    const cancelled = await feature('hover', { uri: appFile, position: addPosition }, { signal: aborted.signal })
    assert.equal(cancelled.ok, false)
    assert.equal(cancelled.failure.code, 'cancelled')

    // 9) disposeAll 关闭真实 jdtls 进程并清会话。
    const pid = session.pid
    await engine.disposeAll()
    assert.equal(engine.sessionStatus(providerId), undefined)
    assert.equal(await waitForExit(pid), true, `jdtls process ${String(pid)} should exit after disposeAll`)
  },
)
