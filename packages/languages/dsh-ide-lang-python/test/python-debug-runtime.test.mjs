// 票 10：零安装 Python 调试（托管 debugpy + PYTHONPATH 注入）的行为回归。
//
// 全部断言都走注入的**假 runner / 假文件系统**：不联网、不跑 pip、不碰用户环境。
// 覆盖票面的三条探测路径（解释器自带 / 托管已有 / 自动安装）、安装失败分型、
// 只读 inspect、以及 debug 启动时 PYTHONPATH 的前置注入。
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  autoInstallAllowedOf,
  createDebugpyInstaller,
  debugpyInstallArgv,
  debugpyInstallCommand,
  managedDebugpyDirOf,
} from '../lib/debugpy-runtime.js'
import { createPythonDebugRuntime } from '../lib/debugpy.js'
import { createPythonRunDomainContributions, materializePythonAnchor } from '../lib/run.js'

const HOME = '/home/u'
const PYTHON = '/usr/bin/python3'
const PYTHON_VERSION = '3.11'
const SITE = `${HOME}/.dsh/dshIDE/python-debug/${PYTHON_VERSION}`
const VERSION_RANGE = 'debugpy>=1.8,<2'

/** 安静日志面（日志内容另有断言，不需要打印）。 */
function memoryLog() {
  const lines = []
  return {
    lines,
    log: {
      info: (message) => lines.push(message),
      warn: (message) => lines.push(message),
    },
  }
}

/** 假文件系统：一个路径集合 + 记录 mkdir 调用（递归建出父目录）。 */
function memoryFs(seed = []) {
  const entries = new Set(seed)
  const mkdirs = []
  return {
    entries,
    mkdirs,
    fs: {
      exists: (path) => entries.has(path),
      mkdir: (path) => {
        mkdirs.push(path)
        const parts = path.split('/')
        for (let index = 2; index <= parts.length; index += 1) {
          entries.add(parts.slice(0, index).join('/'))
        }
      },
    },
  }
}

/**
 * 假探测：记录被问到的解释器；缺失时也报解释器版本（托管目录按它分）。
 * @param {{ available?: boolean, version?: string, pythonVersion?: string }} [facts] - 机器事实。
 */
function fakeProbe(facts = {}) {
  const { available = false, version = '1.8.12', pythonVersion = PYTHON_VERSION } = facts
  const calls = []
  return {
    calls,
    probe: (python) => {
      calls.push(python)
      return available ? { available: true, version, pythonVersion } : { available: false, pythonVersion }
    },
  }
}

/**
 * 假 runner：记录 argv；成功时模拟 pip 把 `debugpy/` 写进 `--target` 目录。
 * @param {{ entries: Set<string> }} fsState - 假文件系统状态。
 * @param {{ code?: number | null, out?: string, err?: string }} [result] - 子进程结果。
 */
function installingRunner(fsState, result = {}) {
  const { code = 0, out = '', err = '' } = result
  const calls = []
  return {
    calls,
    run: async (argv) => {
      calls.push(argv)
      if (code === 0) {
        const target = argv[argv.indexOf('--target') + 1]
        fsState.entries.add(`${target}/debugpy`)
      }
      return { code, out, err }
    },
  }
}

/** 一条 Python 源的 gutter 锚点配置（argv 启动时算）。 */
function anchorConfig(overrides = {}) {
  const materialized = materializePythonAnchor({
    root: '/w',
    file: 'app/main.py',
    want: 'python',
    text: '',
    platform: 'linux',
    now: 0,
  })
  assert.equal(materialized.ok, true)
  return { ...materialized.config, ...overrides }
}

/**
 * 走运行贡献的 debug 启动路径（宿主传工具链解释器 + 调试端口）。
 * @param {object} runtime - PythonDebugRuntime。
 * @param {object} [options] - 覆盖输入。
 * @returns {Promise<object>} `LaunchArgvResolution`。
 */
async function debugResolve(runtime, options = {}) {
  const {
    toolchain = { runtime: PYTHON },
    config = anchorConfig(),
    platform = 'linux',
    mode = 'debug',
    debugPort = 5678,
  } = options
  const runType = createPythonRunDomainContributions({ debug: runtime }).runTypes[0]
  return runType.resolveArgv({
    root: '/w',
    config,
    toolchain,
    platform,
    mode,
    ...(debugPort === undefined ? {} : { debugPort }),
  })
}

// ───────────────────────── 托管目录与安装命令 ─────────────────────────

test('托管目录：<home>/.dsh/dshIDE/python-debug/<major.minor>（主目录/版本缺失时不给路径）', () => {
  assert.equal(managedDebugpyDirOf(HOME, PYTHON_VERSION), SITE)
  assert.equal(managedDebugpyDirOf(`${HOME}/`, '3.9.6'), `${HOME}/.dsh/dshIDE/python-debug/3.9`, '取 major.minor')
  assert.equal(managedDebugpyDirOf('  ', PYTHON_VERSION), undefined)
  assert.equal(managedDebugpyDirOf(HOME, undefined), undefined)
})

test('安装命令行：`-m pip install --target <托管目录>` + 版本范围；可复制版本带引号', () => {
  assert.deepEqual(debugpyInstallArgv(PYTHON, SITE), [
    PYTHON,
    '-m',
    'pip',
    'install',
    '--disable-pip-version-check',
    '--target',
    SITE,
    '--upgrade',
    VERSION_RANGE,
  ])
  assert.equal(
    debugpyInstallCommand(PYTHON, SITE),
    `${PYTHON} -m pip install --disable-pip-version-check --target ${SITE} --upgrade "${VERSION_RANGE}"`,
  )
  assert.equal(
    debugpyInstallCommand('/Applications/My App/python', '/home/u/My Tools/site'),
    `"/Applications/My App/python" -m pip install --disable-pip-version-check --target "/home/u/My Tools/site" --upgrade "${VERSION_RANGE}"`,
  )
})

test('安装策略：DSH_PYTHON_DEBUG_INSTALL=manual 关掉自动安装（大小写/空白无关，其余值保持自动）', () => {
  assert.equal(autoInstallAllowedOf(undefined), true)
  assert.equal(autoInstallAllowedOf(''), true)
  assert.equal(autoInstallAllowedOf('auto'), true)
  assert.equal(autoInstallAllowedOf('manual'), false)
  assert.equal(autoInstallAllowedOf(' MANUAL '), false)
})

// ───────────────────────── 三条探测路径 ─────────────────────────

test('解释器自带 debugpy → interpreter：不建目录、不跑 pip', async () => {
  const probe = fakeProbe({ available: true })
  const fsState = memoryFs()
  const runner = installingRunner(fsState)
  const installer = createDebugpyInstaller({ probe: probe.probe, run: runner.run, fs: fsState.fs, home: () => HOME })

  assert.deepEqual(await installer.ensure(PYTHON), { kind: 'interpreter', version: '1.8.12' })
  assert.deepEqual(fsState.mkdirs, [], '自带 debugpy 不建托管目录')
  assert.deepEqual(runner.calls, [], '自带 debugpy 不跑 pip')
})

test('托管目录已有 debugpy → managed（带 site）：不跑 pip；inspect 也认这条', async () => {
  const fsState = memoryFs([`${SITE}/debugpy`])
  const runner = installingRunner(fsState)
  const installer = createDebugpyInstaller({
    probe: fakeProbe().probe,
    run: runner.run,
    fs: fsState.fs,
    home: () => HOME,
  })

  assert.deepEqual(await installer.ensure(PYTHON), { kind: 'managed', site: SITE })
  assert.deepEqual(installer.inspect(PYTHON), { kind: 'managed', site: SITE })
  assert.deepEqual(runner.calls, [], '已有托管副本就不再装')
})

test('自动安装 → 断言 pip argv、先建托管目录、成功后返回 managed', async () => {
  const fsState = memoryFs()
  const runner = installingRunner(fsState)
  const { lines, log } = memoryLog()
  const installer = createDebugpyInstaller({
    probe: fakeProbe().probe,
    run: runner.run,
    fs: fsState.fs,
    home: () => HOME,
    log,
  })

  assert.deepEqual(await installer.ensure(PYTHON), { kind: 'managed', site: SITE })
  assert.deepEqual(runner.calls, [debugpyInstallArgv(PYTHON, SITE)])
  assert.deepEqual(fsState.mkdirs, [SITE], '安装前先把托管目录建出来')
  assert.equal(fsState.entries.has(`${SITE}/debugpy`), true)
  assert.ok(
    lines.some((line) => line.includes(PYTHON) && line.includes(SITE) && line.includes(VERSION_RANGE)),
    `安装开始要写一行宿主日志（解释器、目录、版本范围）：${lines.join(' | ')}`,
  )
  assert.ok(
    lines.some((line) => line.includes('installed') && line.includes(SITE)),
    `安装结束要写结果：${lines.join(' | ')}`,
  )
})

test('安装失败 → missing：reason 带 pip 尾巴、command 可复制、attempted=true', async () => {
  const fsState = memoryFs()
  const tail = 'ERROR: Could not find a version that satisfies the requirement debugpy (from versions: none)'
  const runner = installingRunner(fsState, { code: 1, err: `${tail}\nERROR: No matching distribution found for debugpy` })
  const { lines, log } = memoryLog()
  const installer = createDebugpyInstaller({
    probe: fakeProbe().probe,
    run: runner.run,
    fs: fsState.fs,
    home: () => HOME,
    log,
  })

  const resolution = await installer.ensure(PYTHON)
  assert.equal(resolution.kind, 'missing')
  assert.equal(resolution.attempted, true)
  assert.match(resolution.reason, /Could not find a version that satisfies the requirement debugpy/u)
  assert.equal(resolution.command, debugpyInstallCommand(PYTHON, SITE), '命令可直接复制（含 --target）')
  assert.ok(
    lines.some((line) => line.includes('Could not find a version')),
    `失败日志要带 pip 输出的尾巴：${lines.join(' | ')}`,
  )
})

test('manual 策略 → 不调用 runner；missing 说明是环境变量关掉的', async () => {
  const fsState = memoryFs()
  const runner = installingRunner(fsState)
  const installer = createDebugpyInstaller({
    probe: fakeProbe().probe,
    run: runner.run,
    fs: fsState.fs,
    home: () => HOME,
    autoInstall: () => autoInstallAllowedOf('manual'),
  })

  const resolution = await installer.ensure(PYTHON)
  assert.equal(resolution.kind, 'missing')
  assert.equal(resolution.attempted, false)
  assert.match(resolution.reason, /DSH_PYTHON_DEBUG_INSTALL=manual/u)
  assert.equal(resolution.command, debugpyInstallCommand(PYTHON, SITE))
  assert.deepEqual(runner.calls, [])
})

test('inspect 只读：缺失时只报命令，绝不触发安装', async () => {
  const fsState = memoryFs()
  const runner = installingRunner(fsState)
  const installer = createDebugpyInstaller({ probe: fakeProbe().probe, run: runner.run, fs: fsState.fs, home: () => HOME })

  const status = installer.inspect(PYTHON)
  assert.equal(status.kind, 'missing')
  assert.equal(status.attempted, false)
  assert.equal(status.command, debugpyInstallCommand(PYTHON, SITE))
  assert.deepEqual(runner.calls, [])
  assert.deepEqual(fsState.mkdirs, [])
})

test('适配器 inspect：托管副本可用 → available，且仍然只读', () => {
  const fsState = memoryFs([`${SITE}/debugpy`])
  const runner = installingRunner(fsState)
  const installer = createDebugpyInstaller({ probe: fakeProbe().probe, run: runner.run, fs: fsState.fs, home: () => HOME })
  const runtime = createPythonDebugRuntime({ installer, fallbackInterpreter: () => PYTHON })
  assert.deepEqual(runtime.adapter.inspect({ root: '/w', platform: 'linux', mode: 'attach' }), {
    available: true,
  })
  assert.deepEqual(runner.calls, [])
  assert.deepEqual(fsState.mkdirs, [])
})

test('适配器 inspect：缺失 → 原因 + 可复制命令（指向托管目录）', () => {
  const fsState = memoryFs()
  const installer = createDebugpyInstaller({
    probe: fakeProbe().probe,
    run: installingRunner(fsState).run,
    fs: fsState.fs,
    home: () => HOME,
  })
  const runtime = createPythonDebugRuntime({ installer, fallbackInterpreter: () => PYTHON })
  assert.deepEqual(runtime.adapter.inspect({ root: '/w', platform: 'linux', mode: 'attach' }), {
    available: false,
    reason: `debugpy is not installed for ${PYTHON}`,
    command: debugpyInstallCommand(PYTHON, SITE),
  })
})

// ───────────────────────── debug 启动：PYTHONPATH 注入 / 失败分型 ─────────────────────────

test('debug 启动：解释器自带 → 不注入 PYTHONPATH', async () => {
  const fsState = memoryFs()
  const installer = createDebugpyInstaller({
    probe: fakeProbe({ available: true }).probe,
    run: installingRunner(fsState).run,
    fs: fsState.fs,
    home: () => HOME,
  })
  const runtime = createPythonDebugRuntime({ installer })
  const resolved = await debugResolve(runtime, {
    toolchain: { runtime: PYTHON, env: { PYTHONPATH: '/user/site' } },
  })
  assert.equal(resolved.ok, true)
  assert.equal(resolved.env, undefined, '解释器自带 debugpy 时原样用它的环境')
})

test('debug 启动：托管模式注入 PYTHONPATH 且原值被**前置**而不是覆盖', async () => {
  const fsState = memoryFs([`${SITE}/debugpy`])
  const installer = createDebugpyInstaller({
    probe: fakeProbe().probe,
    run: installingRunner(fsState).run,
    fs: fsState.fs,
    home: () => HOME,
  })
  const runtime = createPythonDebugRuntime({ installer })

  const fromToolchain = await debugResolve(runtime, {
    toolchain: { runtime: PYTHON, env: { PYTHONPATH: '/user/site' } },
  })
  assert.equal(fromToolchain.ok, true)
  assert.equal(fromToolchain.env.PYTHONPATH, `${SITE}:/user/site`)
  assert.deepEqual(fromToolchain.argv, [
    PYTHON,
    '-m',
    'debugpy',
    '--listen',
    '127.0.0.1:5678',
    '--wait-for-client',
    'app/main.py',
  ])

  const fromConfig = await debugResolve(runtime, {
    config: anchorConfig({ env: { PYTHONPATH: '/cfg/site' } }),
    toolchain: { runtime: PYTHON, env: { PYTHONPATH: '/user/site' } },
  })
  assert.equal(fromConfig.env.PYTHONPATH, `${SITE}:/cfg/site`, '运行配置的 env 优先（与宿主合并顺序一致）')

  const windows = await debugResolve(runtime, { platform: 'win32' })
  assert.equal(windows.env.PYTHONPATH, SITE, '没有原值时只放托管目录')
})

test('debug 启动：自动安装成功后同一次启动就带 PYTHONPATH（用户无感）', async () => {
  const fsState = memoryFs()
  const runner = installingRunner(fsState)
  const installer = createDebugpyInstaller({
    probe: fakeProbe().probe,
    run: runner.run,
    fs: fsState.fs,
    home: () => HOME,
  })
  const runtime = createPythonDebugRuntime({ installer })
  const resolved = await debugResolve(runtime)
  assert.equal(resolved.ok, true)
  assert.deepEqual(runner.calls, [debugpyInstallArgv(PYTHON, SITE)], '第一次点调试就装进托管目录')
  assert.equal(resolved.env.PYTHONPATH, SITE)
})

test('debug 启动：缺 debugpy 且装不上 → ok:false + kind:"toolchain"（不再是配置无效）', async () => {
  const fsState = memoryFs()
  const runner = installingRunner(fsState, { code: 1, err: 'ERROR: No matching distribution found for debugpy' })
  const installer = createDebugpyInstaller({
    probe: fakeProbe().probe,
    run: runner.run,
    fs: fsState.fs,
    home: () => HOME,
  })
  const runtime = createPythonDebugRuntime({ installer })
  const resolved = await debugResolve(runtime)
  assert.equal(resolved.ok, false)
  assert.equal(resolved.kind, 'toolchain')
  assert.match(resolved.reason, /No matching distribution found/u)
  assert.match(resolved.reason, /-m pip install --disable-pip-version-check --target/u, '原因里带可复制命令')
})

test('debug 启动：端口非法 / 无入口的失败仍是 configuration 口径（不误报工具链）', async () => {
  const fsState = memoryFs([`${SITE}/debugpy`])
  const installer = createDebugpyInstaller({
    probe: fakeProbe().probe,
    run: installingRunner(fsState).run,
    fs: fsState.fs,
    home: () => HOME,
  })
  const runtime = createPythonDebugRuntime({ installer })
  const badPort = await debugResolve(runtime, { debugPort: 0 })
  assert.equal(badPort.ok, false)
  assert.equal(badPort.kind, undefined, '宿主没给端口不是缺工具链')
})
