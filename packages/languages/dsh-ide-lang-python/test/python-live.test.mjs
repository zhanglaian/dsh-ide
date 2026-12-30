// Python 真实验收（票 09）：真实 `python3` + 真实子进程 + 真实项目夹具。
//
// 这层不 mock 解释器：找不到 `python3` 时显式 SKIP（不静默通过）；环境满足时
// 必须真的解析、探测版本、拼 argv 并跑出输出。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createPythonToolchainSpec } from '../lib/toolchain.js'
import { inspectPythonProject, pythonArgvOf } from '../lib/package-manager.js'
import { createPythonRunDomainContributions, materializePythonAnchor } from '../lib/run.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const FIXTURE = path.join(ROOT, '.fixtures/python-real')
const PYTHON = ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3'].find((item) => existsSync(item))

/** 真 fs 适配器（FsLike 子集）。 */
const realFs = {
  async resolve(target, options = {}) {
    if (target.startsWith('/')) return target
    return path.resolve(options.cwd ?? ROOT, target)
  },
  async stat(target) {
    try {
      const info = await stat(target)
      return { type: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other', size: info.size }
    } catch {
      return undefined
    }
  },
  readText: (target) => readFile(target, 'utf8'),
  async listDir(target) {
    return (await readdir(target, { withFileTypes: true })).map((entry) => ({ name: entry.name }))
  },
}

/** 真实子进程。 */
const run = async (argv, options) => {
  const result = spawnSync(argv[0], argv.slice(1), { cwd: options.cwd, encoding: 'utf8', timeout: 10_000 })
  return { code: result.status, out: result.stdout ?? '', err: result.stderr ?? '' }
}

test('Python 真实验收：真实解释器 + 夹具项目 + 真实运行', { skip: PYTHON === undefined ? '本机没有 python3' : false }, async () => {
  // 1. 项目模型：pyproject / .python-version / requirements.txt
  const facts = await inspectPythonProject(realFs, FIXTURE, process.platform)
  assert.equal(facts.hasPyproject, true)
  assert.equal(facts.requiresPython, '>=3.9')
  assert.equal(facts.pythonVersion, '3.9')
  assert.equal(facts.packageManager, 'pip')

  // 2. 工具链：显式配置（全局设置 path）+ 真实 `--version` 探测
  const spec = createPythonToolchainSpec({ fs: () => realFs, run })
  const resolved = await spec.resolve({
    root: FIXTURE,
    platform: process.platform,
    projectToolchain: {},
    settings: { path: PYTHON },
  })
  assert.equal(resolved.path, PYTHON)
  assert.equal(resolved.source, 'global')
  const version = await spec.probeVersion(PYTHON)
  assert.match(version ?? '', /^3\.\d+(?:\.\d+)?$/u)

  // 3. 运行：真实 `python3 app/hello.py` 输出
  const runType = createPythonRunDomainContributions().runTypes[0]
  const materialized = materializePythonAnchor({ root: FIXTURE, file: 'app/hello.py', want: 'python', text: '', platform: process.platform, now: 0 })
  assert.equal(materialized.ok, true)
  const resolvedArgv = await runType.resolveArgv({
    root: FIXTURE,
    config: materialized.config,
    toolchain: { runtime: PYTHON },
    platform: process.platform,
  })
  assert.equal(resolvedArgv.ok, true)
  const output = spawnSync(resolvedArgv.argv[0], resolvedArgv.argv.slice(1), {
    cwd: path.join(FIXTURE, resolvedArgv.cwd ?? ''),
    encoding: 'utf8',
  })
  assert.equal(output.status, 0)
  assert.match(output.stdout, /python-shop hello/u)

  // 5. argv 生成器：直接解释器与包管理器前缀
  assert.deepEqual(pythonArgvOf({ interpreter: PYTHON, file: 'app/hello.py' }), [PYTHON, 'app/hello.py'])
})
