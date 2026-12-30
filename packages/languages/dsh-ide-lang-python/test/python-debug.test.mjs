// Python 调试适配器（debugpy；票 06）的行为回归。
//
// 只断言适配器公开行为：九项能力位、resolveAdapter 可用/缺失、inspect 的
// 版本与可复制安装命令、debug 启动的 argv、注册后 debuggable。
// debugpy 探测一律用假 probe（不 spawn python、不要求本机装 debugpy）；
// 真机冒烟只在 DSH_TEST_DEBUGPY=1 时跑，缺 debugpy 显式 skip。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createPythonDebugRuntime, debugpyArgv, probeDebugpy } from '../lib/debugpy.js'
import { debugpyInstallCommand } from '../lib/debugpy-runtime.js'
import { createPythonRunDomainContributions, materializePythonAnchor } from '../lib/run.js'

/** 票面固定的九能力位。 */
const CAPABILITIES = {
  attach: true,
  launch: true,
  conditionalBreakpoints: true,
  hitCondition: true,
  logPoints: true,
  evaluate: true,
  setVariable: false,
  exceptionBreakpoints: false,
  hotSwap: false,
}

/** 适配器解析上下文（端点默认 = 宿主给的回环端口）。 */
function context(overrides = {}) {
  return {
    root: '/w',
    platform: 'linux',
    mode: 'attach',
    endpoint: { transport: 'tcp', host: '127.0.0.1', port: 5678 },
    ...overrides,
  }
}

/**
 * 假 debugpy 探测：记录被问到的解释器，按给定事实回答。
 * @param {{ available?: boolean, version?: string }} [facts] - 机器事实。
 */
function fakeProbe(facts = {}) {
  const { available = true, version = '1.8.12' } = facts
  const calls = []
  const probe = (python) => {
    calls.push(python)
    return available
      ? { available: true, version }
      : {
          available: false,
          reason: `debugpy is not installed for ${python}`,
          command: `${python} -m pip install debugpy`,
        }
  }
  return { calls, probe }
}

/** 一个 Python 源的 gutter 锚点配置（argv 启动时算）。 */
function anchorConfig() {
  const materialized = materializePythonAnchor({
    root: '/w',
    file: 'app/main.py',
    want: 'python',
    text: '',
    platform: 'linux',
    now: 0,
  })
  assert.equal(materialized.ok, true)
  return materialized.config
}

test('适配器：九项能力位按票面固定；外部 DAP 形态（只声明 resolveAdapter）', () => {
  const fake = fakeProbe()
  const runtime = createPythonDebugRuntime({
    probe: fake.probe,
    fallbackInterpreter: () => '/w/.venv/bin/python',
  })
  assert.equal(runtime.adapter.id, 'python-debugpy')
  assert.deepEqual([...runtime.adapter.languageIds], ['python'])
  assert.deepEqual(runtime.adapter.capabilities, CAPABILITIES)
  assert.equal(typeof runtime.adapter.resolveAdapter, 'function')
  assert.equal(runtime.adapter.createBackend, undefined, 'debugpy 是外部 DAP 适配器，不走同进程后端')
})

test('resolveAdapter：attach 用宿主给的 host/port（不探测本机）；launch 才探测本机 debugpy', () => {
  const fake = fakeProbe()
  const runtime = createPythonDebugRuntime({
    probe: fake.probe,
    fallbackInterpreter: () => '/w/.venv/bin/python',
  })
  // attach：端点已经是一个跑着的 debugpy（用户自己开的监听 / 容器里的目标）。
  // 本机装没装 debugpy 与这个端点能不能连无关 —— 拿本地探测当闸门会挡掉可用端点。
  assert.deepEqual(runtime.adapter.resolveAdapter(context({ mode: 'attach' })), {
    transport: 'tcp',
    host: '127.0.0.1',
    port: 5678,
  })
  assert.deepEqual(fake.calls, [], 'attach 不该碰本机解释器')
  assert.deepEqual(
    runtime.adapter.resolveAdapter(context({ mode: 'attach', endpoint: { transport: 'tcp', host: '127.0.0.2', port: 5678 } })),
    { transport: 'tcp', host: '127.0.0.2', port: 5678 },
    '端点声明的 host 原样交回（不是写死本机回环）',
  )
  assert.deepEqual(fake.calls, [], '换 host 也仍然不探测')

  // launch：我们要在本机起 debugpy —— 这时本机探测才有意义。
  assert.deepEqual(runtime.adapter.resolveAdapter(context({ mode: 'launch' })), {
    transport: 'tcp',
    host: '127.0.0.1',
    port: 5678,
  })
  assert.deepEqual(fake.calls, ['/w/.venv/bin/python'], '探测用的是定位到的解释器')
})

test('resolveAdapter：launch 缺 debugpy → undefined；attach 有端点就算可用；端点不是可连的 tcp 一律 undefined', () => {
  const missing = createPythonDebugRuntime({
    probe: fakeProbe({ available: false }).probe,
    fallbackInterpreter: () => '/w/.venv/bin/python',
  })
  assert.equal(missing.adapter.resolveAdapter(context({ mode: 'launch' })), undefined, 'launch 要本机起 debugpy')
  assert.deepEqual(
    missing.adapter.resolveAdapter(context({ mode: 'attach' })),
    { transport: 'tcp', host: '127.0.0.1', port: 5678 },
    'attach 不因本机缺 debugpy 被挡（目标可能不在本机）',
  )

  const available = createPythonDebugRuntime({
    probe: fakeProbe().probe,
    fallbackInterpreter: () => '/w/.venv/bin/python',
  })
  assert.equal(available.adapter.resolveAdapter(context({ endpoint: undefined })), undefined)
  assert.equal(available.adapter.resolveAdapter(context({ endpoint: { transport: 'stdio' } })), undefined)
  assert.equal(
    available.adapter.resolveAdapter(context({ endpoint: { transport: 'tcp', port: undefined } })),
    undefined,
    '没有端口的 tcp 端点不能拿来连',
  )
})

test('inspect：装了给版本；缺失给可复制的安装命令（针对同一个解释器）', () => {
  const available = createPythonDebugRuntime({
    probe: fakeProbe().probe,
    fallbackInterpreter: () => '/w/.venv/bin/python',
  })
  assert.deepEqual(available.adapter.inspect(context()), { available: true, version: '1.8.12' })

  const missingProbe = (python) => ({
    available: false,
    reason: `debugpy is not installed for ${python}`,
    command: `${python} -m pip install debugpy`,
  })
  const missing = createPythonDebugRuntime({
    probe: missingProbe,
    fallbackInterpreter: () => '/w/.venv/bin/python',
  })
  assert.deepEqual(missing.adapter.inspect(context()), {
    available: false,
    reason: 'debugpy is not installed for /w/.venv/bin/python',
    command: '/w/.venv/bin/python -m pip install --disable-pip-version-check --upgrade "debugpy>=1.8,<2"',
  })
})

test('安装命令：永远是完整可复制的一条；解释器路径带空格时加引号', () => {
  assert.equal(
    debugpyInstallCommand('/w/.venv/bin/python'),
    '/w/.venv/bin/python -m pip install --disable-pip-version-check --upgrade "debugpy>=1.8,<2"',
  )
  assert.equal(
    debugpyInstallCommand('/Applications/My App/python'),
    '"/Applications/My App/python" -m pip install --disable-pip-version-check --upgrade "debugpy>=1.8,<2"',
  )
})

test('解释器事实：运行侧解析出的工具链 runtime 会被适配器复用（不是第二套解析）', () => {
  const fake = fakeProbe()
  const runtime = createPythonDebugRuntime({
    probe: fake.probe,
    fallbackInterpreter: () => '/fallback/python',
  })
  assert.equal(runtime.adapter.inspect(context()).available, true)
  assert.deepEqual(fake.calls, ['/fallback/python'])

  runtime.rememberInterpreter('/w', '/w/.venv/bin/python')
  assert.equal(runtime.adapter.inspect(context()).available, true)
  assert.deepEqual(
    fake.calls,
    ['/fallback/python', '/w/.venv/bin/python'],
    '工具链解析出的解释器优先于兜底值（同一个 workspace 事实）',
  )
})

test('解释器事实：没有工具链缓存时用项目 .venv（与语言服务同一项目事实），否则裸 python3', () => {
  const project = mkdtempSync(path.join(os.tmpdir(), 'dsh-py-debug-venv-'))
  const empty = mkdtempSync(path.join(os.tmpdir(), 'dsh-py-debug-empty-'))
  try {
    const interpreter =
      process.platform === 'win32'
        ? path.join(project, '.venv', 'Scripts', 'python.exe')
        : path.join(project, '.venv', 'bin', 'python')
    mkdirSync(path.dirname(interpreter), { recursive: true })
    writeFileSync(interpreter, '')

    const venvProbe = fakeProbe()
    createPythonDebugRuntime({ probe: venvProbe.probe }).adapter.inspect({
      root: project,
      platform: process.platform,
      mode: 'attach',
    })
    assert.deepEqual(venvProbe.calls, [interpreter], '项目 .venv 是已有的解释器事实')

    const bareProbe = fakeProbe()
    createPythonDebugRuntime({ probe: bareProbe.probe }).adapter.inspect({
      root: empty,
      platform: 'linux',
      mode: 'attach',
    })
    assert.deepEqual(bareProbe.calls, ['python3'], '没有项目 venv 时退回 PATH 上的解释器名')
  } finally {
    rmSync(project, { recursive: true, force: true })
    rmSync(empty, { recursive: true, force: true })
  }
})

test('debug 启动：resolveArgv 拼 debugpy --listen/--wait-for-client，端口由宿主定死', async () => {
  const fake = fakeProbe()
  const runtime = createPythonDebugRuntime({
    probe: fake.probe,
    fallbackInterpreter: () => '/fallback/python',
  })
  const runType = createPythonRunDomainContributions({ debug: runtime }).runTypes[0]
  assert.equal(runType.debuggable, true, '宿主能力解析据此出现「调试」动作')

  const resolved = await runType.resolveArgv({
    root: '/w',
    config: anchorConfig(),
    toolchain: { runtime: '/w/.venv/bin/python' },
    platform: 'linux',
    mode: 'debug',
    debugPort: 5678,
  })
  assert.equal(resolved.ok, true)
  assert.deepEqual(resolved.argv, [
    '/w/.venv/bin/python',
    '-m',
    'debugpy',
    '--listen',
    '127.0.0.1:5678',
    '--wait-for-client',
    'app/main.py',
  ])
  assert.deepEqual(fake.calls, ['/w/.venv/bin/python'], '用宿主解析出的工具链解释器探测（不是默认 python3）')

  // 启动之后宿主紧接着 openDebugSession：attach 直接用端点，不再探测一遍本机。
  assert.deepEqual(
    runtime.adapter.resolveAdapter(context({ root: '/w' })),
    { transport: 'tcp', host: '127.0.0.1', port: 5678 },
  )
  assert.deepEqual(fake.calls, ['/w/.venv/bin/python'], '启动前已经探测过；attach 不重复探测')
})

test('debug 启动：模块入口与程序参数跟在 --wait-for-client 之后', async () => {
  const runtime = createPythonDebugRuntime({
    probe: fakeProbe().probe,
    fallbackInterpreter: () => '/fallback/python',
  })
  const runType = createPythonRunDomainContributions({ debug: runtime }).runTypes[0]
  const config = anchorConfig()
  const resolved = await runType.resolveArgv({
    root: '/w',
    config: {
      ...config,
      anchor: undefined,
      run: { ...config.run, module: 'app.main' },
      programArgs: ['--verbose'],
    },
    toolchain: { runtime: '/usr/bin/python3' },
    platform: 'linux',
    mode: 'debug',
    debugPort: 6006,
  })
  assert.equal(resolved.ok, true)
  assert.deepEqual(resolved.argv, [
    '/usr/bin/python3',
    '-m',
    'debugpy',
    '--listen',
    '127.0.0.1:6006',
    '--wait-for-client',
    '-m',
    'app.main',
    '--verbose',
  ])
})

test('debug 启动：缺 debugpy 时拒绝并给可执行的安装命令（不静默无断点）', async () => {
  const runtime = createPythonDebugRuntime({
    probe: fakeProbe({ available: false }).probe,
    fallbackInterpreter: () => '/fallback/python',
  })
  const runType = createPythonRunDomainContributions({ debug: runtime }).runTypes[0]
  const resolved = await runType.resolveArgv({
    root: '/w',
    config: anchorConfig(),
    toolchain: { runtime: '/w/.venv/bin/python' },
    platform: 'linux',
    mode: 'debug',
    debugPort: 5678,
  })
  assert.equal(resolved.ok, false)
  assert.equal(resolved.kind, 'toolchain', '缺调试组件是工具链阶段，不是配置无效')
  assert.match(resolved.reason, /debugpy is not installed for \/w\/\.venv\/bin\/python/u)
  assert.match(
    resolved.reason,
    /\/w\/\.venv\/bin\/python -m pip install --disable-pip-version-check --upgrade "debugpy>=1\.8,<2"/u,
    '原因里带完整安装命令',
  )
})

test('run 启动不受影响：不探测 debugpy、argv 与 0.6 一致', async () => {
  const fake = fakeProbe({ available: false })
  const runtime = createPythonDebugRuntime({
    probe: fake.probe,
    fallbackInterpreter: () => '/fallback/python',
  })
  const runType = createPythonRunDomainContributions({ debug: runtime }).runTypes[0]
  const resolved = await runType.resolveArgv({
    root: '/w',
    config: anchorConfig(),
    toolchain: { runtime: '/w/.venv/bin/python' },
    platform: 'linux',
  })
  assert.equal(resolved.ok, true)
  assert.deepEqual(resolved.argv, ['/w/.venv/bin/python', 'app/main.py'])
  assert.deepEqual(fake.calls, [], '普通运行不该被 debugpy 缺失挡住')
})

test('debug 启动：缺宿主端口时给可读原因', async () => {
  const runtime = createPythonDebugRuntime({
    probe: fakeProbe().probe,
    fallbackInterpreter: () => '/fallback/python',
  })
  const runType = createPythonRunDomainContributions({ debug: runtime }).runTypes[0]
  const resolved = await runType.resolveArgv({
    root: '/w',
    config: anchorConfig(),
    toolchain: { runtime: '/w/.venv/bin/python' },
    platform: 'linux',
    mode: 'debug',
  })
  assert.equal(resolved.ok, false)
  assert.match(resolved.reason, /debug port/u)
})

test('v2 适配器工厂：runtime.adapter 仍是 debugpy 的同一份运行时事实', () => {
  const runtime = createPythonDebugRuntime({
    probe: fakeProbe().probe,
    fallbackInterpreter: () => '/w/.venv/bin/python',
  })
  assert.equal(runtime.adapter.capabilities.evaluate, true)
  assert.deepEqual(runtime.adapter.languageIds, ['python'])
  assert.equal(runtime.adapter.id, 'python-debugpy')
})

// ─────────────────────────── 真 debugpy 冒烟（env-gated） ───────────────────────────

const REAL_DEBUGPY = process.env.DSH_TEST_DEBUGPY === '1'
const REAL_PYTHON = process.env.DSH_TEST_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3')
const realCheck = REAL_DEBUGPY ? probeDebugpy(REAL_PYTHON) : undefined

/** 找一个空闲回环端口（关闭后再交给 debugpy 监听）。 */
async function freePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** 等端口能连上（debugpy 启动需要一点时间）。 */
async function waitForListener(port, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const connected = await new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port })
      socket.once('connect', () => {
        socket.destroy()
        resolve(true)
      })
      socket.once('error', () => {
        socket.destroy()
        resolve(false)
      })
    })
    if (connected) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return false
}

test(
  '真 debugpy 冒烟：拼出的 argv 能让目标在回环端口上监听（不装 debugpy）',
  {
    skip:
      !REAL_DEBUGPY
        ? 'set DSH_TEST_DEBUGPY=1 to run against a real debugpy (this test never installs it)'
        : realCheck?.available !== true
          ? `debugpy is not installed for ${REAL_PYTHON}: ${realCheck?.reason ?? 'unknown reason'}`
          : false,
  },
  async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-py-debug-smoke-'))
    const script = path.join(root, 'hello.py')
    writeFileSync(script, "print('debugpy smoke')\n")
    const port = await freePort()
    const args = debugpyArgv({ port, file: script })
    const child = spawn(REAL_PYTHON, args, { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] })
    try {
      assert.equal(await waitForListener(port), true, `debugpy never listened on 127.0.0.1:${String(port)}`)
    } finally {
      child.kill('SIGKILL')
      rmSync(root, { recursive: true, force: true })
    }
  },
)
