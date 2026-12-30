/**
 * **Language Platform v2 真实 ruff 冒烟（env-gated）**。
 *
 * 真实链路：真实 `LanguagePlatform`（`createNodePorts` 的真实 workspace 端口 +
 * 真实 child_process `ExecutionPort`）→ `registerPythonV2` → `platform.requestFeature`
 * → `python#ruff-format` / `python#ruff-lint` → 真实 `ruff` 进程。
 *
 * 覆盖：
 * - `formatting`：真实 `ruff format --stdin-filename <uri> -` 返回的 `TextEdit` 应用到
 *   原文后，与直接运行真实 `ruff format` 得到的格式化文本逐字一致；
 * - `diagnostics`：禁用 pyright 后由 `python#ruff-lint` 单独聚合，真实
 *   `ruff check --output-format=json` 的结构化诊断（code/range/message/source）非空，
 *   含 F401；
 * - 设置 `enabled:false`（平台设置层）时不调用执行端口、返回空结果；
 * - 每次真实执行都经注入的 `ExecutionPort.exec`（生产代码不 spawn）。
 *
 * ## 环境变量与默认候选路径
 *
 * - `DSH_REAL_RUFF=1`（必需）：未设置时整个测试 skip，不假报 PASS；
 * - `DSH_REAL_RUFF_PATH`（可选）：显式指定 ruff 可执行文件；未设置时依次尝试：
 *   1. `$HOME/Library/Python/3.9/bin/ruff`（`pip --user` 安装的 pytest/ruff 位置）
 *   2. `$HOME/.local/bin/ruff`
 *   3. `/opt/homebrew/bin/ruff`
 *   4. `/usr/local/bin/ruff`
 *   5. `PATH` 中的 `ruff`
 *
 * 跑法（仓库根目录）：
 *
 * ```bash
 * DSH_REAL_RUFF=1 node --test packages/languages/dsh-ide-lang-python/test/real-v2-ruff.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, constants, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'

const ENABLED = process.env.DSH_REAL_RUFF === '1'
const HOME = process.env.HOME ?? process.env.USERPROFILE ?? ''

/** 在 PATH 里找一个可执行文件（不读 shell 配置）。 */
async function findOnPath(name) {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue
    const candidate = join(dir, name)
    try {
      await access(candidate, constants.X_OK)
      return candidate
    } catch {
      // 试下一个
    }
  }
  return undefined
}

async function ruffPathOf() {
  const explicit = process.env.DSH_REAL_RUFF_PATH
  if (typeof explicit === 'string' && explicit !== '') {
    try {
      await access(explicit, constants.X_OK)
      return explicit
    } catch {
      return undefined
    }
  }
  for (const candidate of [
    `${HOME}/Library/Python/3.9/bin/ruff`,
    `${HOME}/.local/bin/ruff`,
    '/opt/homebrew/bin/ruff',
    '/usr/local/bin/ruff',
  ]) {
    try {
      await access(candidate, constants.X_OK)
      return candidate
    } catch {
      // 试下一个
    }
  }
  return await findOnPath('ruff')
}

/** 直接运行真实命令（仅用于取"标准答案"对照，不经过被测 provider）。 */
function runProcess(command, args, input) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const out = []
    const err = []
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => err.push(chunk))
    child.on('error', (error) => resolve({ code: null, stdout: '', stderr: String(error) }))
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      })
    })
    if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

/**
 * 测试用最小 `ExecutionPort`（仅测试使用 node:child_process；生产代码不 spawn）。
 * 记录每次 exec 的请求，供断言命令与 stdin；start 不被本测试使用（抛错可读）。
 */
function createRecordingExecutionPort() {
  const execs = []
  return {
    execs,
    port: {
      async exec(request) {
        execs.push(request)
        return await new Promise((resolve) => {
          const startedAt = Date.now()
          const child = spawn(request.command, request.args ?? [], {
            cwd: request.cwd,
            env: { ...process.env, ...(request.env ?? {}) },
            stdio: ['pipe', 'pipe', 'pipe'],
          })
          const out = []
          const err = []
          let timedOut = false
          child.stdout.on('data', (chunk) => out.push(chunk))
          child.stderr.on('data', (chunk) => err.push(chunk))
          const signal = request.signal
          const onAbort = () => child.kill('SIGKILL')
          if (signal !== undefined) {
            if (signal.aborted) child.kill('SIGKILL')
            else signal.addEventListener('abort', onAbort, { once: true })
          }
          const timer =
            typeof request.timeoutMs === 'number' && Number.isFinite(request.timeoutMs) && request.timeoutMs > 0
              ? setTimeout(() => {
                  timedOut = true
                  child.kill('SIGKILL')
                }, request.timeoutMs)
              : undefined
          if (request.stdin !== undefined) child.stdin.end(request.stdin)
          else child.stdin.end()
          let settled = false
          const finish = (exitCode, exitSignal, extraError) => {
            if (settled) return
            settled = true
            if (timer !== undefined) clearTimeout(timer)
            if (signal !== undefined) signal.removeEventListener('abort', onAbort)
            resolve({
              exitCode,
              ...(exitSignal ? { signal: exitSignal } : {}),
              stdout: Buffer.concat(out).toString('utf8'),
              stderr: `${Buffer.concat(err).toString('utf8')}${extraError === undefined ? '' : String(extraError)}`,
              durationMs: Date.now() - startedAt,
              ...(timedOut ? { timedOut: true } : {}),
              ...(signal?.aborted ? { cancelled: true } : {}),
            })
          }
          child.on('error', (error) => finish(1, undefined, error))
          child.on('close', (code, exitSignal) => finish(code, exitSignal))
        })
      },
      async start() {
        throw new Error('start() is not used by the ruff providers')
      },
    },
  }
}

/** 文档位置（0-based）→ 字符串偏移。 */
function offsetAt(text, position) {
  const lines = text.split('\n')
  let offset = 0
  for (let index = 0; index < position.line; index += 1) {
    offset += (lines[index] ?? '').length + 1
  }
  return offset + position.character
}

/** 应用 v2 TextEdit[]（从后往前替换，偏移基于原文）。 */
function applyTextEdits(text, edits) {
  const ordered = [...edits].sort((a, b) => offsetAt(text, b.range.start) - offsetAt(text, a.range.start))
  let out = text
  for (const edit of ordered) {
    out = out.slice(0, offsetAt(text, edit.range.start)) + edit.newText + out.slice(offsetAt(text, edit.range.end))
  }
  return out
}

const UNFORMATTED = 'x=1+2\n'
const LINT_SOURCE = 'import os\n\nprint("ok")\n'

test(
  '★ 真实 ruff v2 冒烟：formatting 的 TextEdit 与真实 ruff 输出一致，diagnostics 返回结构化 F401，enabled:false 不执行',
  { skip: ENABLED ? false : 'set DSH_REAL_RUFF=1 to run the real ruff v2 acceptance' },
  async (t) => {
    const ruff = await ruffPathOf()
    if (ruff === undefined) {
      t.skip('no real ruff executable found (set DSH_REAL_RUFF_PATH)')
      return
    }
    const version = await runProcess(ruff, ['--version'])
    assert.equal(version.code, 0, version.stderr)

    const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
    const { createNodePorts } = await import('../../../base/dsh-ide-languages/lib/host/ports.js')
    const { registerPythonV2 } = await import('../lib/v2/register.js')

    const root = await mkdtemp(join(tmpdir(), 'dsh-v2-real-ruff-'))
    await writeFile(join(root, 'x.py'), UNFORMATTED)
    await writeFile(join(root, 'lint.py'), LINT_SOURCE)

    const execution = createRecordingExecutionPort()
    const platform = new LanguagePlatform({
      ports: createNodePorts({ execution: execution.port, readRoot: root }),
    })
    const registration = registerPythonV2(platform)
    t.after(async () => {
      registration.dispose()
      platform.dispose()
      await rm(root, { recursive: true, force: true })
    })

    // 注册与解析：ruff 是 formatting / 独立 diagnostics 的唯一候选。
    assert.equal(platform.reconcile('python').ok, true)
    assert.deepEqual(platform.resolveFeatureProviders('formatting', 1, 'python'), ['python#ruff-format'])
    assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'python'), [
      'python#pyright',
      'python#ruff-lint',
    ])
    // 仅用 ruff-lint 做聚合：禁用 pyright，避免依赖真实 pyright 进程。
    platform.setProviderEnabled('python#pyright', false)
    assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'python'), ['python#ruff-lint'])

    // 通过平台设置层把命令指向真实 ruff（默认命令名是 'ruff'，可能不在 PATH）。
    platform.setSettings('python#ruff-format', 'global', { command: ruff })
    platform.setSettings('python#ruff-lint', 'global', { command: ruff })
    assert.equal(platform.settingsOf('python#ruff-format').value.command, ruff)
    assert.equal(platform.settingsOf('python#ruff-lint').value.command, ruff)

    // ── 1) 真实格式化：TextEdit 应用后 == 真实 `ruff format` 的 stdout ──
    const format = await platform.requestFeature({
      root,
      feature: 'formatting',
      languageId: 'python',
      request: { uri: 'x.py', options: { tabSize: 4, insertSpaces: true } },
    })
    assert.equal(format.ok, true, JSON.stringify(format.ok ? {} : format.failure))
    assert.deepEqual(format.providers, ['python#ruff-format'])
    assert.ok(format.value.length > 0, 'real ruff formatting must return at least one TextEdit')
    assert.equal(execution.execs.length, 1)
    const formatExec = execution.execs[0]
    assert.equal(formatExec.command, ruff)
    assert.deepEqual(formatExec.args, ['format', '--stdin-filename', 'x.py', '-'])
    assert.equal(formatExec.stdin, UNFORMATTED, 'formatter must pass the workspace document text on stdin')
    assert.equal(formatExec.cwd, root)

    const applied = applyTextEdits(UNFORMATTED, format.value)
    const expected = await runProcess(ruff, ['format', '--stdin-filename', 'x.py', '-'], UNFORMATTED)
    assert.equal(expected.code, 0, expected.stderr)
    assert.equal(applied, expected.stdout, 'TextEdit result must equal real `ruff format` output')
    assert.notEqual(applied, UNFORMATTED, 'formatting must actually change x=1+2')
    assert.equal(applied, 'x = 1 + 2\n')
    t.diagnostic(`ruff format: ${JSON.stringify(UNFORMATTED)} -> ${JSON.stringify(applied)}`)

    // ── 2) 真实 lint：结构化的 F401 诊断（code / range / message / source）──
    const lint = await platform.requestFeature({
      root,
      feature: 'diagnostics',
      languageId: 'python',
      request: { uri: 'lint.py' },
    })
    assert.equal(lint.ok, true, JSON.stringify(lint.ok ? {} : lint.failure))
    assert.deepEqual(lint.providers, ['python#ruff-lint'])
    assert.ok(lint.value.length > 0, 'real ruff lint must return diagnostics for unused import')
    const f401 = lint.value.find((item) => item.code === 'F401')
    assert.ok(f401 !== undefined, `expected F401 in ${JSON.stringify(lint.value)}`)
    assert.equal(f401.source, 'ruff')
    assert.equal(f401.uri, 'lint.py')
    assert.equal(f401.severity, 'warning')
    assert.match(f401.message, /os.*imported but unused|imported but unused/u)
    assert.equal(f401.range.start.line, 0, 'unused import is on line 0')
    assert.ok(f401.range.end.character > f401.range.start.character || f401.range.end.line > f401.range.start.line)
    assert.equal(execution.execs.length, 2)
    const lintExec = execution.execs[1]
    assert.equal(lintExec.command, ruff)
    assert.deepEqual(lintExec.args, ['check', '--output-format=json', '--stdin-filename', 'lint.py', '-'])
    assert.equal(lintExec.stdin, LINT_SOURCE)
    t.diagnostic(`ruff lint: ${JSON.stringify(lint.value)}`)

    // ── 3) enabled:false：provider 从候选剔除，不读文档、不调用执行端口（不启动 ruff） ──
    platform.setSettings('python#ruff-format', 'project', { enabled: false })
    assert.equal(platform.settingsOf('python#ruff-format').value.enabled, false)
    const execCountBefore = execution.execs.length
    const disabled = await platform.requestFeature({
      root,
      feature: 'formatting',
      languageId: 'python',
      request: { uri: 'x.py', options: { tabSize: 4, insertSpaces: true } },
    })
    assert.equal(disabled.ok, false, JSON.stringify(disabled.ok ? {} : disabled.failure))
    assert.equal(disabled.failure.code, 'unsupported', 'disabled provider is removed from feature candidates')
    assert.equal(execution.execs.length, execCountBefore, 'enabled:false must not invoke the execution port')

    // 同样验证 linter 的 enabled:false（项目层覆盖）。
    platform.setSettings('python#ruff-lint', 'project', { enabled: false })
    const lintDisabled = await platform.requestFeature({
      root,
      feature: 'diagnostics',
      languageId: 'python',
      request: { uri: 'lint.py' },
    })
    assert.equal(lintDisabled.ok, false, JSON.stringify(lintDisabled.ok ? {} : lintDisabled.failure))
    assert.equal(lintDisabled.failure.code, 'unsupported', 'disabled provider is removed from feature candidates')
    assert.equal(execution.execs.length, execCountBefore, 'disabled linter must not invoke the execution port')
  },
)
