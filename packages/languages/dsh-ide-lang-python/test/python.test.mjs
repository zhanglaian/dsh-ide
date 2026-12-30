// Python 语言插件（票 07/08）的纯函数回归。
//
// 失败方式：解释器优先级错、venv 不被识别、版本要求被忽略、运行 argv 缺解释器、
// 环境检查把「缺」误报成「就绪」。这里用假 fs / 假工具链端口钉住这些外部行为。
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createPythonToolchainSpec,
  pythonExecutableOf,
  pythonVersionOf,
} from '../lib/toolchain.js'
import {
  inspectPythonProject,
  minimumPythonOf,
  packageManagerRunPrefix,
  pyprojectFactsOf,
  pythonArgvOf,
} from '../lib/package-manager.js'
import { createPythonRunDomainContributions, materializePythonAnchor } from '../lib/run.js'

/**
 * 假 fs：tree = 绝对路径 → 文本（'' 表示空文件，目录用 '/' 结尾）。
 * @param {Record<string,string>} tree - 文件树。
 * @param {string} root - 工作区根。
 * @returns {object} FsLike 子集。
 */
function fakeFs(tree, root = '/w') {
  const resolvePath = (rel, cwd) => {
    if (rel.startsWith('/')) return rel
    const base = cwd === undefined || cwd === '' ? root : cwd === '.' ? root : `${cwd.replace(/\/+$/u, '')}/${rel}`
    return base.replace(/\/\.\//gu, '/')
  }
  return {
    async resolve(path, opts = {}) {
      return resolvePath(path, opts.cwd)
    },
    async stat(target) {
      const key = target.replace(/\/+$/u, '')
      if (Object.hasOwn(tree, key)) return { type: 'file' }
      if (Object.keys(tree).some((item) => item.startsWith(`${key}/`))) return { type: 'directory' }
      return undefined
    },
    async readText(target) {
      const text = tree[target]
      if (text === undefined) throw new Error(`ENOENT ${target}`)
      return text
    },
    async listDir() {
      return []
    },
  }
}

/** 解析上下文。 */
function context(overrides = {}) {
  return {
    root: '/w',
    platform: 'linux',
    env: {},
    projectToolchain: {},
    settings: {},
    ...overrides,
  }
}

test('★ Python 工具链：解释器节归 Python 域（域内 order 10）', () => {
  // IDE 配置（票 08）：Python 域 = 解释器节 10 → 语言服务节 20 → 高级 90。
  // Node/TS 的域声明先例见 runtime-node 的 `node.test.mjs`。
  const spec = createPythonToolchainSpec({ fs: () => fakeFs({}) })
  assert.deepEqual(spec.domain, {
    id: 'python',
    order: 30,
    label: 'domain.python',
    description: 'domain.python.description',
  })
  assert.equal(spec.sectionOrder, 10, '解释器节在 Python 域里必须排第一（10）；语言服务是 20')
})

test('Python 工具链：解释器路径归一化与版本解析', () => {
  assert.equal(pythonExecutableOf('/opt/py311', 'linux'), '/opt/py311/bin/python')
  assert.equal(pythonExecutableOf('/opt/venv/bin/python', 'linux'), '/opt/venv/bin/python')
  assert.equal(pythonExecutableOf('python3', 'linux'), 'python3')
  assert.equal(pythonExecutableOf('C:\\Py311', 'win32'), 'C:\\Py311\\Scripts\\python.exe')
  assert.equal(pythonVersionOf('Python 3.9.6'), '3.9.6')
  assert.equal(pythonVersionOf('random'), undefined)
})

test('Python 工具链：resolve 优先级 项目 > 全局（不读 VIRTUAL_ENV / PATH）', async () => {
  const spec = createPythonToolchainSpec({
    fs: () =>
      fakeFs({
        '/usr/bin/python3': '',
        '/project/venv/bin/python': '',
        '/global/py/bin/python': '',
        '/venv/bin/python': '',
      }),
  })
  assert.equal(
    (await spec.resolve(context({ projectToolchain: { python: '/project/venv' }, settings: { path: '/global/py' }, env: { VIRTUAL_ENV: '/venv' } }))).path,
    '/project/venv/bin/python',
  )
  assert.deepEqual(
    await spec.resolve(context({ settings: { path: '/global/py' }, env: { VIRTUAL_ENV: '/venv' } })),
    { path: '/global/py/bin/python', source: 'global' },
  )
  assert.deepEqual(
    await spec.resolve(context({ settings: { venv: '/venv' }, env: { VIRTUAL_ENV: '/venv' } })),
    { path: '/venv/bin/python', source: 'global' },
    '全局设置的 venv 目录也是显式配置',
  )
  assert.equal(
    await spec.resolve(context({ env: { VIRTUAL_ENV: '/venv' } })),
    undefined,
    '只有 VIRTUAL_ENV 不够（环境变量不再是解析输入）',
  )
  assert.equal(
    await spec.resolve(context({ env: { PATH: '/usr/bin' } })),
    undefined,
    '只有 PATH 不够（不扫盘）',
  )
  assert.equal(await spec.resolve(context({ projectToolchain: { python: '/missing/venv' } })), undefined, '显式路径不存在 → 不假装解析到')
  assert.equal(await spec.resolve(context({ env: {} })), undefined, '什么都没有 → undefined（运行期才能报 missing）')
})

test('Python 工具链：没有候选发现面；envOf 前置 PATH / VIRTUAL_ENV', async () => {
  const spec = createPythonToolchainSpec({ fs: () => fakeFs({}) })
  assert.equal('detect' in spec, false, '候选发现已从契约删除')
  assert.equal('envNames' in spec, false, '环境变量名已从契约删除')
  const env = spec.envOf({ path: '/w/.venv/bin/python' }, { PATH: '/usr/bin' }, 'linux')
  assert.equal(env.VIRTUAL_ENV, '/w/.venv')
  assert.match(env.PATH, /^\/w\/\.venv\/bin:/u)
})

test('Python 项目模型：requires-python / .python-version / 锁文件识别 / venv', async () => {
  const fs = fakeFs({
    '/w/pyproject.toml': '[project]\nrequires-python = ">=3.11"\n',
    '/w/.python-version': '3.11\n',
    '/w/uv.lock': '',
    '/w/.venv/bin/python': '',
  })
  const facts = await inspectPythonProject(fs, '/w', 'linux')
  assert.equal(facts.hasPyproject, true)
  assert.equal(facts.requiresPython, '>=3.11')
  assert.equal(facts.pythonVersion, '3.11')
  assert.equal(facts.packageManager, 'uv')
  assert.equal(facts.venvInterpreter, '/w/.venv/bin/python')
  assert.equal(minimumPythonOf('>=3.9'), '3.9')
  assert.deepEqual(pyprojectFactsOf('[tool.poetry]\nname = "x"').packageManager, 'poetry')
  assert.deepEqual(packageManagerRunPrefix('poetry'), ['poetry', 'run'])
  assert.deepEqual(packageManagerRunPrefix('pip'), [])
  assert.deepEqual(pythonArgvOf({ manager: 'uv', interpreter: '/py', file: 'app.py', args: ['--x'] }), [
    'uv',
    'run',
    '/py',
    'app.py',
    '--x',
  ])
})

test('Python 运行：锚点 → 配置；resolveArgv 用工具链 runtime 与文件/模块', async () => {
  const materialized = materializePythonAnchor({ root: '/w', file: 'app/main.py', want: 'python', text: '', platform: 'linux', now: 0 })
  assert.equal(materialized.ok, true)
  assert.equal(materialized.config.kind, 'python')
  assert.equal(materialized.config.anchor.file, 'app/main.py')
  assert.deepEqual(materialized.config.run.argv, [])

  const contributor = createPythonRunDomainContributions()
  const runType = contributor.runTypes[0]
  const fileRun = await runType.resolveArgv({
    root: '/w',
    config: materialized.config,
    toolchain: { runtime: '/w/.venv/bin/python' },
    platform: 'linux',
  })
  assert.equal(fileRun.ok, true)
  assert.deepEqual(fileRun.argv, ['/w/.venv/bin/python', 'app/main.py'])
  assert.equal(fileRun.cwd, '')

  const moduleConfig = { ...materialized.config, anchor: undefined, run: { ...materialized.config.run, module: 'app.main' } }
  const moduleRun = await runType.resolveArgv({
    root: '/w',
    config: moduleConfig,
    toolchain: { runtime: '/usr/bin/python3' },
    platform: 'linux',
  })
  assert.deepEqual(moduleRun.argv, ['/usr/bin/python3', '-m', 'app.main'])

  const bare = await runType.resolveArgv({
    root: '/w',
    config: { ...materialized.config, anchor: undefined },
    toolchain: {},
    platform: 'linux',
  })
  assert.equal(bare.ok, false)

  // 包管理器：识别到 uv 时用 `uv run` 前缀（票 08）
  const uvContributor = createPythonRunDomainContributions({ fs: () => fakeFs({ '/w/uv.lock': '' }) })
  const uvRun = await uvContributor.runTypes[0].resolveArgv({
    root: '/w',
    config: materialized.config,
    toolchain: { runtime: '/usr/bin/python3' },
    platform: 'linux',
  })
  assert.deepEqual(uvRun.argv, ['uv', 'run', '/usr/bin/python3', 'app/main.py'])
})
