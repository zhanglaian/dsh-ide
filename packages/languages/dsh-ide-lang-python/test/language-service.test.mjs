/**
 * **Python 语言服务适配器**单测（票 07 / 08）。
 *
 * 覆盖票面要求的几类事实（全部纯 fs / 纯 env，不起进程）：
 *
 * 1. **服务本体模式**（票 07 / spec §5.1 / §5.2）：自动只认全局托管目录
 *    （`language-servers/python/<version>/` + 只读旧布局），项目 `node_modules` /
 *    项目 venv / PATH 一律不用（投毒环境证明）；手动只认配置路径、原样使用，
 *    解释器形状的路径不当服务本体。版本从 package.json 读（不 spawn）。
 * 2. **解释器 discover**（spec §5.3）：项目 `.venv`（`project`）→ `VIRTUAL_ENV` /
 *    `CONDA_PREFIX` → PATH（`discovered`）→ 没有（`missing`，不判失败）；手动路径
 *    原样透传（不校验）。解释器/venv 仍从 0.6 工具链产出的合并 env 派生
 *    （用**真的** `createPythonToolchainSpec()` + `envOf()` 断言同源）。
 * 3. **产物声明**：server（pyright managed）/ python（discover，`requiredForStartup:
 *    false`，带理由）；旧 `installPlan` 不得并存；discover 没有安装计划（永远不会
 *    交给安装器）。
 * 4. **检测/配置**：`inspect` 的 available/version/source/hint（解释器、坏 venv、
 *    pyrightconfig/pyproject 事实）、`settingsFor` 的 `python` 段（缺失时不下发
 *    `pythonPath`）、缺 server 时 `resolveServer` 返回 undefined。
 *
 * W7 起 v1 语言服务管理器 / 端到端测试已删除；真实 pyright 验收在
 * `test/real-v2-pyright.test.mjs`（v2 LanguagePlatform + 真实 pyright-langserver）
 * （env-gated）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const lib = '../lib/'
const { PythonLanguageServiceHost, nodeProbeFs } = await import(`${lib}language-service/definition.js`)
const {
  MISSING_PYRIGHT_HINT,
  PYRIGHT_INSTALL_PLAN,
  PYRIGHT_LANGUAGE_SERVER,
  PYTHON_SERVICE_ID,
  configuredInterpreterOf,
  configuredServerCandidatesOf,
  discoverInterpreter,
  locateInterpreter,
  looksLikePythonInterpreter,
  projectConfigFactsOf,
  pyprojectPyrightFactsOf,
  pyrightAnalysisFactsOf,
  serverVersionOf,
  venvInterpreterOf,
  venvRootOfInterpreter,
} = await import(`${lib}language-service/locate.js`)
const { createPythonRunAnchor } = await import(`${lib}capabilities.js`)
const { createPythonToolchainSpec } = await import(`${lib}toolchain.js`)
const { RunAnchorRegistry } = await import('../../../base/dsh-ide-shared/lib/run-anchor.js')

// ─────────────────────────── 夹具 ───────────────────────────

/**
 * 内存假 fs：`{ '/abs/path': 'text' }` → 文件集合 + 自动补父目录。
 *
 * @param {Record<string, string>} tree - 工作区里的文件（绝对路径；空串 = 空文件）。
 * @returns {object} `ProbeFs` 形状的探测面。
 */
function probeFsOf(tree) {
  const files = new Map(Object.entries(tree))
  const dirs = new Set(['/'])
  /**
   * 把路径的每一级父目录都登记进 dirs。
   * @param {string} path - 绝对路径。
   */
  const addParents = (path) => {
    const parts = path.split('/').filter((part) => part !== '')
    for (let index = 1; index < parts.length; index += 1) {
      dirs.add(`/${parts.slice(0, index).join('/')}`)
    }
  }
  for (const path of files.keys()) addParents(path)
  return {
    files,
    dirs,
    exists: async (path) => files.has(path) || dirs.has(path),
    readText: async (path) => files.get(path),
    stat: async (path) =>
      files.has(path) ? { type: 'file' } : dirs.has(path) ? { type: 'directory' } : undefined,
    readDir: async (path) => {
      const prefix = `${String(path).replace(/\/+$/u, '')}/`
      const names = new Set()
      for (const key of [...files.keys(), ...dirs]) {
        if (!key.startsWith(prefix)) continue
        const [name] = key.slice(prefix.length).split('/')
        if (name !== undefined && name !== '') names.add(name)
      }
      return [...names]
    },
  }
}

/**
 * 同一棵文本树 → 0.6 工具链规格要的 `FsLike`（与 `ProbeFs` 共享文件集合）。
 *
 * @param {Record<string, string>} tree - 文件树。
 * @returns {object} `FsLike` 子集。
 */
function fsLikeOf(tree) {
  const files = new Map(Object.entries(tree))
  return {
    async resolve(path, opts = {}) {
      if (path.startsWith('/')) return path
      const cwd = (opts.cwd ?? '').replace(/\/+$/u, '')
      return cwd === '' ? path : `${cwd}/${path}`
    },
    async stat(target) {
      const key = String(target).replace(/\/+$/u, '')
      if (files.has(key)) return { type: 'file' }
      if ([...files.keys()].some((path) => path.startsWith(`${key}/`))) return { type: 'directory' }
      return undefined
    },
    async readText(target) {
      const text = files.get(target)
      if (text === undefined) throw new Error(`ENOENT ${target}`)
      return text
    },
    async listDir() {
      return []
    },
  }
}

/** 内置（默认）设置。 */
function builtinSettings() {
  return {
    path: { value: '', source: 'builtin' },
    version: { value: '', source: 'builtin' },
    installPolicy: { value: 'manual', source: 'builtin' },
    trace: { value: 'off', source: 'builtin' },
  }
}

/** 内置（默认）产物设置：自动模式 + 空路径（与票 03 的 builtin 口径逐字一致）。 */
function builtinArtifactSettings() {
  return {
    mode: { value: 'auto', source: 'builtin' },
    path: { value: '', source: 'builtin' },
  }
}

/**
 * 造一件产物的生效设置（`mode` / `path`）。
 *
 * @param {'auto'|'manual'} [mode] - 生效模式。
 * @param {string} [path] - 手动路径（`manual` 才有意义）。
 * @returns {object} `LanguageServiceArtifactSettings`。
 */
function artifactSettingsOf(mode = 'auto', path = '') {
  return {
    mode: { value: mode, source: mode === 'auto' ? 'builtin' : 'global' },
    path: path === '' ? { value: '', source: 'builtin' } : { value: path, source: 'global' },
  }
}

/**
 * 造一个设置端口（默认内置；`overrides` 覆盖四字段，`artifactOverrides` 覆盖产物设置）。
 *
 * @param {object} [overrides] - 四字段覆盖。
 * @param {Record<string, object>} [artifactOverrides] - 按产物 id 的产物设置覆盖。
 * @returns {object} `LanguageServiceSettingsPort`。
 */
function settingsPort(overrides = {}, artifactOverrides = {}) {
  const calls = []
  const artifactCalls = []
  return {
    calls,
    artifactCalls,
    async effective(serviceId, root) {
      calls.push({ serviceId, root })
      return { ...builtinSettings(), ...overrides }
    },
    async artifact(serviceId, root, artifactId) {
      artifactCalls.push({ serviceId, root, artifactId })
      return artifactOverrides[artifactId] ?? builtinArtifactSettings()
    },
  }
}

/** 测试用工作区根 / 主目录 / 平台（POSIX 路径，macOS/Linux 同一判据）。 */
const ROOT = '/work/app'
const HOME = '/home/dev'
const PLATFORM = 'darwin'

/** 一个真实 pyright 1.1.414 安装的 package.json。 */
const PYRIGHT_PACKAGE_JSON = JSON.stringify({ name: 'pyright', version: '1.1.414' })
/** 全局安装根（`language-servers`）。 */
const GLOBAL_ROOT = `${HOME}/.dsh/dshIDE/language-servers`
/** 核心装 pyright 1.1.414 的版本目录（新布局）。 */
const GLOBAL_INSTALL = `${GLOBAL_ROOT}/python/1.1.414`

/**
 * 造一台被测宿主。
 *
 * @param {object} fsProbe - `probeFsOf()` 的结果。
 * @param {object} [options] - 设置端口 / 平台 / 主目录覆盖。
 * @returns {object} 宿主。
 */
function makeHost(fsProbe, options = {}) {
  return new PythonLanguageServiceHost({
    fs: () => fsProbe,
    settings: () => options.settings,
    home: () => options.home ?? HOME,
    platform: () => options.platform ?? PLATFORM,
  })
}

/** 全局安装根（新布局）里装好 pyright 的文件树。 */
function globalTree(extra = {}) {
  return probeFsOf({
    [`${GLOBAL_INSTALL}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`]: '',
    [`${GLOBAL_INSTALL}/node_modules/pyright/package.json`]: PYRIGHT_PACKAGE_JSON,
    ...extra,
  })
}

/** 旧平坦布局（`<根>/node_modules/.bin`）：升级前的安装要继续可用（只读兼容）。 */
function flatGlobalTree(extra = {}) {
  return probeFsOf({
    [`${GLOBAL_ROOT}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`]: '',
    [`${GLOBAL_ROOT}/node_modules/pyright/package.json`]: PYRIGHT_PACKAGE_JSON,
    ...extra,
  })
}

/** 一个在 venv 里的解释器（POSIX）。 */
function venvTree(venvRoot, extra = {}) {
  return {
    [`${venvRoot}/bin/python`]: '',
    ...extra,
  }
}

// ─────────────────────────── 定位（自动只认托管 / 手动只认配置） ───────────────────────────
//
// 票 07 的两条边界（spec §5.1 / §5.2）：
// - 自动模式的服务本体**只**来自全局安装根（托管新布局 + 只读旧布局）；项目
//   `node_modules`、项目 venv、`PATH` 都不是候选 —— 执行项目里的服务 = 执行项目内容。
// - 手动模式只认配置路径（`<serviceId>.server.path`，回退既有 `.path`），原样使用、
//   不校验；解释器形状的路径仍被拒绝（那是工具链设置，不是服务本体）。

test('定位（自动）：只认全局托管目录；项目 node_modules / PATH 里的假 pyright 一律不用', async () => {
  const tree = probeFsOf({
    [`${ROOT}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`]: '',
    [`${ROOT}/node_modules/pyright/package.json`]: JSON.stringify({ name: 'pyright', version: '9.9.9' }),
    ['/usr/local/bin/pyright-langserver']: '',
    [`${GLOBAL_INSTALL}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`]: '',
    [`${GLOBAL_INSTALL}/node_modules/pyright/package.json`]: PYRIGHT_PACKAGE_JSON,
  })
  const host = makeHost(tree)
  const resolution = await host.resolution({ root: ROOT, env: { PATH: '/usr/local/bin:/usr/bin' } })
  assert.equal(resolution.server.command, `${GLOBAL_INSTALL}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`)
  assert.equal(resolution.server.source, 'global')
  assert.equal(await serverVersionOf(resolution.server.command, tree), '1.1.414')
})

test('定位（自动）：投毒环境（项目 / PATH 有假 pyright、托管目录没有）→ 仍判未安装，不 spawn 假服务', async () => {
  const poisoned = probeFsOf({
    [`${ROOT}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`]: '',
    [`${ROOT}/node_modules/pyright/package.json`]: PYRIGHT_PACKAGE_JSON,
    ['/usr/local/bin/pyright-langserver']: '',
  })
  const host = makeHost(poisoned, {
    settings: settingsPort({ path: { value: '/usr/local/bin/pyright-langserver', source: 'global' } }),
  })
  assert.equal(await host.resolveServer({ root: ROOT, env: { PATH: '/usr/local/bin:/usr/bin' } }), undefined)
  const inspection = await host.inspect({ root: ROOT, env: { PATH: '/usr/local/bin:/usr/bin' } })
  assert.equal(inspection.available, false)
  assert.match(inspection.reason, /not installed or could not be found in the global language-servers directory/u)
  assert.doesNotMatch(inspection.reason, /project node_modules/u, '自动模式不再把项目候选写进原因（那是旧行为）')
})

test('定位（自动）：托管根的新布局优先，旧 language-services 目录仍兜底', async () => {
  const host = makeHost(globalTree())
  const resolution = await host.resolution({ root: ROOT, env: {} })
  assert.equal(resolution.server.source, 'global')
  assert.equal(resolution.server.command, `${GLOBAL_INSTALL}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`)

  const second = `${HOME}/.dsh/dshIDE/language-services`
  const host2 = makeHost(
    probeFsOf({
      [`${second}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`]: '',
      [`${second}/node_modules/pyright/package.json`]: PYRIGHT_PACKAGE_JSON,
    }),
  )
  const resolution2 = await host2.resolution({ root: ROOT, env: {} })
  assert.equal(resolution2.server.command, `${second}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`)
  assert.equal(resolution2.server.source, 'global')
  /*
   * 旧安装根也是 managed，但产物事实要附 reason「legacy install root」（spec §3；
   * 与 Java / TS / Vue 同一句话）—— 用户要知道这是升级前的老位置、不会迁移。
   */
  assert.equal(resolution2.server.legacyRoot, true)
  const serverArtifact = host2.definition().artifacts.find((artifact) => artifact.id === 'server')
  const legacyFact = await serverArtifact.inspect({ root: ROOT, env: {} })
  assert.equal(legacyFact.available, true)
  assert.equal(legacyFact.source, 'managed')
  assert.equal(legacyFact.reason, 'legacy install root')

  // 新托管布局不是旧根：reason 保持省略。
  const newServer = host.definition().artifacts.find((artifact) => artifact.id === 'server')
  const newFact = await newServer.inspect({ root: ROOT, env: {} })
  assert.equal(newFact.reason, undefined)
  assert.equal(newFact.source, 'managed')
})

test('定位（自动）：旧平坦布局仍然命中（升级前装好的 pyright 不被静默丢弃）', async () => {
  const host = makeHost(flatGlobalTree())
  const resolution = await host.resolution({ root: ROOT, env: {} })
  assert.equal(resolution.server.source, 'global')
  assert.equal(resolution.server.command, `${GLOBAL_ROOT}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`)
})

test('定位（自动）：全局根下两个版本目录时选较新的那个（数字段按数值比，不是字符串序）', async () => {
  const older = `${GLOBAL_ROOT}/python/1.1.99`
  const newer = `${GLOBAL_ROOT}/python/1.1.414`
  const host = makeHost(
    probeFsOf({
      [`${older}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`]: '',
      [`${newer}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`]: '',
    }),
  )
  const resolution = await host.resolution({ root: ROOT, env: {} })
  assert.equal(resolution.server.command, `${newer}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`)
})

test('★ 定位（手动）：只认配置路径，原样使用（不校验存在、不回退托管）', async () => {
  const configured = '/opt/tools/pyright-langserver'
  const tree = probeFsOf({
    [`${configured}`]: '',
    [`${GLOBAL_ROOT}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`]: '',
    [`${GLOBAL_ROOT}/node_modules/pyright/package.json`]: PYRIGHT_PACKAGE_JSON,
  })
  const host = makeHost(tree, {
    settings: settingsPort({}, { server: artifactSettingsOf('manual', configured) }),
  })
  const resolution = await host.resolution({ root: ROOT, env: {} })
  assert.equal(resolution.server.command, configured)
  assert.equal(resolution.server.source, 'configured', '手动模式不许换成托管那份')

  // 手动路径不存在也照用：让服务自己失败（stderr/退出码 + 当前路径），不偷偷回退。
  const missingHost = makeHost(probeFsOf({}), {
    settings: settingsPort({}, { server: artifactSettingsOf('manual', '/missing/pyright-langserver') }),
  })
  const spec = await missingHost.resolveServer({ root: ROOT, env: {} })
  assert.equal(spec?.command, '/missing/pyright-langserver', '手动坏路径交给子进程失败，不判「未安装」')
  assert.equal(spec?.args[0], '--stdio')
})

test('定位（手动）：空路径 = 未给出（undefined，不安装也不回退自动）', async () => {
  const host = makeHost(globalTree(), {
    settings: settingsPort({}, { server: artifactSettingsOf('manual', '') }),
  })
  assert.equal(await host.resolveServer({ root: ROOT, env: {} }), undefined, '手动 + 空路径 → 不可用，即便托管已装')
})

test('定位（手动）：解释器形状的路径不当服务本体（否则 spawn python --stdio）', async () => {
  const host = makeHost(
    probeFsOf({ '/usr/bin/python3': '', [`${GLOBAL_ROOT}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`]: '' }),
    { settings: settingsPort({}, { server: artifactSettingsOf('manual', '/usr/bin/python3') }) },
  )
  assert.equal(await host.resolveServer({ root: ROOT, env: {} }), undefined)
  assert.deepEqual(configuredServerCandidatesOf('/usr/bin/python3', 'darwin'), [])
})

test('定位（自动）：自动模式不读配置路径（`python.path` 是工具链解释器，不是服务本体）', async () => {
  const host = makeHost(
    probeFsOf({ '/usr/bin/python3': '', '/opt/tools/pyright-langserver': '' }),
    { settings: settingsPort({ path: { value: '/opt/tools/pyright-langserver', source: 'global' } }) },
  )
  assert.equal(
    await host.resolveServer({ root: ROOT, env: { PATH: '/usr/bin' } }),
    undefined,
    '自动模式的服务本体只来自托管目录；旧 python.path 设置不再兜底',
  )
  assert.deepEqual(host.definition().artifacts.map((artifact) => artifact.id), ['server', 'python'])
})

test('版本：真 pyright package.json 的版本；同名不同包不误报', async () => {
  const tree = probeFsOf({
    [`${GLOBAL_ROOT}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`]: '',
    [`${GLOBAL_ROOT}/node_modules/pyright/package.json`]: JSON.stringify({ name: 'not-pyright', version: '9.9.9' }),
  })
  assert.equal(await serverVersionOf(`${GLOBAL_ROOT}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`, tree), undefined)
  const real = probeFsOf({
    [`${GLOBAL_ROOT}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`]: '',
    [`${GLOBAL_ROOT}/node_modules/pyright/package.json`]: PYRIGHT_PACKAGE_JSON,
  })
  assert.equal(await serverVersionOf(`${GLOBAL_ROOT}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`, real), '1.1.414')
})

// ─────────────────────────── 解释器/venv 同源 ───────────────────────────

test('解释器：venv 解释器路径与 venv 根推导（镜像 toolchain envOf 启发式）', () => {
  assert.equal(venvInterpreterOf('/venvs/app', 'darwin'), '/venvs/app/bin/python')
  assert.equal(venvInterpreterOf('C:\\venvs\\app', 'win32'), 'C:\\venvs\\app/Scripts/python.exe')
  assert.equal(venvRootOfInterpreter('/venvs/app/bin/python'), '/venvs/app')
  assert.equal(venvRootOfInterpreter('/usr/bin/python3'), undefined)
  assert.equal(venvRootOfInterpreter('/usr/local/bin/python3'), undefined)
  assert.equal(venvRootOfInterpreter('/opt/app/bin/python3'), '/opt/app')
})

test('解释器：VIRTUAL_ENV / CONDA_PREFIX / PATH 的解析顺序与坏 venv 的可读原因', async () => {
  const venv = '/venvs/app'
  const tree = probeFsOf({ ...venvTree(venv) })
  // PATH 命中优先（合并 env 里 envOf 把解析结果前置了）。
  const fromPath = await locateInterpreter({
    env: { PATH: `${venv}/bin:/usr/bin`, VIRTUAL_ENV: venv },
    platform: 'darwin',
    fs: probeFsOf({ ...venvTree(venv), '/usr/bin/python3': '' }),
  })
  assert.equal(fromPath.interpreter.path, `${venv}/bin/python`)
  assert.equal(fromPath.interpreter.venvRoot, venv)
  assert.equal(fromPath.interpreter.source, 'virtualenv')

  // PATH 没有标准名时，VIRTUAL_ENV 兜底（自定义文件名/精简 PATH 的少见情形）。
  const fromVenv = await locateInterpreter({
    env: { PATH: '/nowhere', VIRTUAL_ENV: venv },
    platform: 'darwin',
    fs: tree,
  })
  assert.equal(fromVenv.interpreter.path, `${venv}/bin/python`)
  assert.equal(fromVenv.interpreter.venvRoot, venv)

  // CONDA_PREFIX。
  const condaTree = probeFsOf({ '/opt/conda/bin/python': '' })
  const fromConda = await locateInterpreter({
    env: { PATH: '/nowhere', CONDA_PREFIX: '/opt/conda' },
    platform: 'darwin',
    fs: condaTree,
  })
  assert.equal(fromConda.interpreter.path, '/opt/conda/bin/python')

  // 坏 venv：变量指向的解释器不存在 → 可读 reason（inspect 会展示 + 动作）。
  const broken = await locateInterpreter({
    env: { PATH: '/nowhere', VIRTUAL_ENV: '/gone/venv' },
    platform: 'darwin',
    fs: tree,
  })
  assert.equal(broken.interpreter, undefined)
  assert.equal(broken.invalidVenv.variable, 'VIRTUAL_ENV')
  assert.equal(broken.invalidVenv.interpreterPath, '/gone/venv/bin/python')
  assert.match(broken.invalidVenv.reason, /does not exist or is not a file/u)

  // 坏 venv + PATH 有可用解释器：解释器照用，坏 venv 事实保留（如实报告）。
  const mixed = await locateInterpreter({
    env: { PATH: '/usr/bin', VIRTUAL_ENV: '/gone/venv' },
    platform: 'darwin',
    fs: probeFsOf({ '/usr/bin/python3': '' }),
  })
  assert.equal(mixed.interpreter.path, '/usr/bin/python3')
  assert.equal(mixed.interpreter.source, 'path')
  assert.equal(mixed.invalidVenv.variable, 'VIRTUAL_ENV')

  // 系统解释器不算 venv（/usr/bin 不伪造 VIRTUAL_ENV）。
  assert.equal(venvRootOfInterpreter('/usr/bin/python3'), undefined)
})

test('★ 解释器同源：适配器结论 = 工具链规格 resolve() 的结论（表驱动，只有显式三层）', async () => {
  /*
   * 每一行：工具链解析上下文（项目配置 / 全局设置）+ 文件树。
   * 步骤与真实宿主一致：spec.resolve(ctx) → spec.envOf(resolved, base) → 适配器
   * locateInterpreter(合并 env)。适配器**只读这份 env**，所以结论必须逐字一致。
   * VIRTUAL_ENV / PATH 不再是解析输入（toolchain-explicit 决策 2），所以没有那两行。
   */
  const baseEnv = { PATH: '/usr/local/bin:/usr/bin' }
  const cases = [
    {
      name: '项目配置目录（venv）',
      projectToolchain: { python: '/work/app/.venv' },
      extraTree: venvTree('/work/app/.venv'),
    },
    {
      name: '项目配置解释器文件（自定义目录）',
      projectToolchain: { python: '/opt/py311/bin/python' },
      extraTree: { '/opt/py311/bin/python': '' },
    },
    {
      name: '全局设置 path（解释器文件）',
      settings: { path: '/opt/py311/bin/python' },
      extraTree: { '/opt/py311/bin/python': '' },
    },
    {
      name: '全局设置 venv 目录',
      settings: { venv: '/venvs/from-settings' },
      extraTree: venvTree('/venvs/from-settings'),
    },
    {
      name: '什么都没有',
      extraTree: {},
      expectMissing: true,
    },
  ]
  for (const item of cases) {
    const spec = createPythonToolchainSpec({ fs: () => fsLikeOf(item.extraTree) })
    const ctx = {
      root: '/work/app',
      platform: 'linux',
      env: item.env ?? baseEnv,
      projectToolchain: item.projectToolchain ?? {},
      settings: item.settings ?? {},
    }
    const resolved = await spec.resolve(ctx)
    if (item.expectMissing === true) {
      assert.equal(resolved, undefined, `${item.name}: 0.6 工具链应解析不到解释器`)
      const adapter = await locateInterpreter({
        env: baseEnv,
        platform: 'linux',
        fs: probeFsOf(item.extraTree),
      })
      assert.equal(adapter.interpreter, undefined, `${item.name}: 适配器也不该假装有解释器`)
      continue
    }
    assert.ok(resolved !== undefined, `${item.name}: 0.6 工具链应解析到解释器`)
    const mergedEnv = spec.envOf(resolved, baseEnv, 'linux')
    const adapter = await locateInterpreter({
      env: mergedEnv,
      platform: 'linux',
      fs: probeFsOf(item.extraTree),
    })
    assert.ok(adapter.interpreter !== undefined, `${item.name}: 适配器应从工具链 env 推出解释器`)
    assert.equal(adapter.interpreter.path, resolved.path, `${item.name}: 解释器路径同源`)
    assert.equal(adapter.interpreter.venvRoot, mergedEnv.VIRTUAL_ENV, `${item.name}: venv 根同源`)
  }
})

// ─────────────────────────── 解释器发现（discover：spec §5.3） ───────────────────────────
//
// 顺序：项目 `.venv`（项目内容例外 → source `project`）→ `VIRTUAL_ENV` /
// `CONDA_PREFIX` → `PATH`（source `discovered`）→ 没有（source `missing`）。
// 缺失**不**判失败：pyright 仍能启动，只是第三方库解析不出来。

test('★ discover：项目 `.venv` 存在 → source `project`（优先于环境变量）', async () => {
  const otherVenv = '/venvs/other'
  const tree = probeFsOf({
    [`${ROOT}/.venv/bin/python`]: '',
    [`${otherVenv}/bin/python`]: '',
  })
  const found = await discoverInterpreter({
    root: ROOT,
    env: { PATH: `${otherVenv}/bin:/usr/bin`, VIRTUAL_ENV: otherVenv },
    platform: 'darwin',
    fs: tree,
  })
  assert.equal(found.source, 'project')
  assert.equal(found.interpreter.path, `${ROOT}/.venv/bin/python`)
  assert.equal(found.interpreter.venvRoot, `${ROOT}/.venv`)
})

test('★ discover：只有 `VIRTUAL_ENV` → source `discovered`', async () => {
  const venv = '/venvs/only'
  const found = await discoverInterpreter({
    root: ROOT,
    env: { PATH: `${venv}/bin:/usr/bin`, VIRTUAL_ENV: venv },
    platform: 'darwin',
    fs: probeFsOf({ [`${venv}/bin/python`]: '' }),
  })
  assert.equal(found.source, 'discovered')
  assert.equal(found.interpreter.path, `${venv}/bin/python`)
})

test('★ discover：PATH 命中（非 venv）→ source `discovered`；CONDA_PREFIX 同样算发现', async () => {
  const fromPath = await discoverInterpreter({
    root: ROOT,
    env: { PATH: '/usr/local/bin:/usr/bin' },
    platform: 'darwin',
    fs: probeFsOf({ '/usr/local/bin/python3': '' }),
  })
  assert.equal(fromPath.source, 'discovered')
  assert.equal(fromPath.interpreter.path, '/usr/local/bin/python3')
  assert.equal(fromPath.interpreter.venvRoot, undefined)

  const fromConda = await discoverInterpreter({
    root: ROOT,
    env: { PATH: '/nowhere', CONDA_PREFIX: '/opt/conda' },
    platform: 'darwin',
    fs: probeFsOf({ '/opt/conda/bin/python': '' }),
  })
  assert.equal(fromConda.source, 'discovered')
  assert.equal(fromConda.interpreter.path, '/opt/conda/bin/python')
})

test('★ discover：项目 / 环境 / PATH 都没有 → source `missing`（可读原因，不抛）', async () => {
  const found = await discoverInterpreter({
    root: ROOT,
    env: { PATH: '/nowhere' },
    platform: 'darwin',
    fs: probeFsOf({}),
  })
  assert.equal(found.source, 'missing')
  assert.equal(found.interpreter, undefined)
})

test('手动解释器：路径原样使用（不校验存在、不检查 --version、空路径 = 未给出）', () => {
  assert.equal(configuredInterpreterOf('', 'darwin'), undefined)
  const raw = '/does/not/exist/python-custom'
  const interpreter = configuredInterpreterOf(raw, 'darwin')
  assert.equal(interpreter.path, raw, '用户给什么就是什么')
  assert.equal(interpreter.venvRoot, undefined)
  const venvLike = configuredInterpreterOf('/custom/venvs/app/bin/python', 'darwin')
  assert.equal(venvLike.path, '/custom/venvs/app/bin/python')
  assert.equal(venvLike.venvRoot, '/custom/venvs/app')
})

// ─────────────────────────── 项目配置事实 ───────────────────────────

/** 一份 pyrightconfig.json（strict + include + venvPath）。 */
const PYRIGHT_CONFIG = JSON.stringify({
  include: ['src'],
  typeCheckingMode: 'strict',
  venvPath: '.venvs',
  venv: 'app',
})

/** 一份 pyproject.toml（`[tool.pyright]` + 其它段）。 */
const PYPROJECT = [
  '[project]',
  'name = "app"',
  'version = "0.1.0"',
  '',
  '[tool.pyright]',
  'include = ["src", "scripts"]',
  'typeCheckingMode = "basic"',
  'venvPath = ".venvs"',
  'venv = "app"',
  '',
  '[tool.ruff]',
  'line-length = 100',
  '',
].join('\n')

test('项目配置：pyrightconfig.json 被识别（strict/include/venv），并作为 activeConfig', async () => {
  const tree = probeFsOf({ [`${ROOT}/pyrightconfig.json`]: PYRIGHT_CONFIG })
  const facts = await projectConfigFactsOf(ROOT, 'darwin', tree)
  assert.equal(facts.pyrightConfigPath, `${ROOT}/pyrightconfig.json`)
  assert.equal(facts.activeConfigKind, 'pyrightconfig')
  assert.equal(facts.pyrightConfig.typeCheckingMode, 'strict')
  assert.equal(facts.pyrightConfig.includeCount, 1)
  assert.equal(facts.pyrightConfig.venvPath, '.venvs')
  assert.equal(facts.pyrightConfig.venv, 'app')
})

test('项目配置：pyproject.toml [tool.pyright] 被粗读（不误读其它段）', async () => {
  const facts = pyprojectPyrightFactsOf(PYPROJECT)
  assert.equal(facts.typeCheckingMode, 'basic')
  assert.equal(facts.includeCount, 2)
  assert.equal(facts.venv, 'app')
  assert.equal(pyprojectPyrightFactsOf('[project]\nname = "x"\n'), undefined, '没有 [tool.pyright] 段 = 没有事实')

  const tree = probeFsOf({ [`${ROOT}/pyproject.toml`]: PYPROJECT })
  const project = await projectConfigFactsOf(ROOT, 'darwin', tree)
  assert.equal(project.activeConfigPath, `${ROOT}/pyproject.toml`)
  assert.equal(project.activeConfigKind, 'pyproject')
  assert.equal(project.pyproject.typeCheckingMode, 'basic')
})

test('项目配置：两者都有时 pyrightconfig.json 优先（pyright 的真实口径）', async () => {
  const tree = probeFsOf({
    [`${ROOT}/pyrightconfig.json`]: PYRIGHT_CONFIG,
    [`${ROOT}/pyproject.toml`]: PYPROJECT,
  })
  const facts = await projectConfigFactsOf(ROOT, 'darwin', tree)
  assert.equal(facts.activeConfigPath, `${ROOT}/pyrightconfig.json`)
  assert.equal(facts.activeConfigKind, 'pyrightconfig')
  assert.equal(facts.pyrightConfig.typeCheckingMode, 'strict')
  assert.equal(facts.pyproject.typeCheckingMode, 'basic')
})

test('项目配置：坏 JSON 降级为"路径存在、字段为空"（不抛）；项目 .venv 只作事实', async () => {
  const tree = probeFsOf({
    [`${ROOT}/pyrightconfig.json`]: '{ not json',
    [`${ROOT}/.venv/bin/python`]: '',
  })
  const facts = await projectConfigFactsOf(ROOT, 'darwin', tree)
  assert.equal(facts.pyrightConfigPath, `${ROOT}/pyrightconfig.json`)
  assert.deepEqual(facts.pyrightConfig, {})
  assert.equal(facts.projectVenvInterpreter, `${ROOT}/.venv/bin/python`)

  assert.deepEqual(pyrightAnalysisFactsOf({ typeCheckingMode: 42, include: 'x' }), {}, '脏字段忽略')
})

// ─────────────────────────── resolveServer / settingsFor / inspect ───────────────────────────

test('resolveServer：pyright-langserver --stdio + 解释器/venv 配置 + spawn env', async () => {
  const venv = '/venvs/app'
  const tree = globalTree({
    [`${venv}/bin/python`]: '',
    [`${ROOT}/pyrightconfig.json`]: PYRIGHT_CONFIG,
  })
  const host = makeHost(tree)
  const env = { PATH: `${venv}/bin:/usr/local/bin`, VIRTUAL_ENV: venv, HOME: '/home/dev' }
  const spec = await host.resolveServer({ root: ROOT, env })
  assert.equal(spec.command, `${GLOBAL_INSTALL}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`)
  assert.deepEqual(spec.args, ['--stdio'])
  assert.deepEqual(spec.initializationOptions, { disablePullDiagnostics: true })
  assert.equal(spec.env.PATH, env.PATH)
  assert.equal(spec.env.VIRTUAL_ENV, venv)
  assert.equal(spec.env.HOME, undefined, 'spawn env 只带 PATH/venv，不整份复制')
  assert.equal(spec.languageIdMap, undefined, 'python 的线上 languageId 同名')
  assert.deepEqual(spec.settings, {
    python: { pythonPath: `${venv}/bin/python`, venvPath: '/venvs' },
  })
  // 设置端口缺失时是内置默认值（path 空 → 自动探测）。
  assert.equal((await host.effectiveSettings(ROOT)).path.value, '')
})

test('★ resolveServer：解释器缺失不判失败 —— 仍返回可用的 pyright 规格，只是不下发 pythonPath', async () => {
  const host = makeHost(globalTree())
  const spec = await host.resolveServer({ root: ROOT, env: { PATH: '/nowhere' } })
  assert.notEqual(spec, undefined, '缺解释器不能阻断 pyright 启动')
  assert.equal(spec.command, `${GLOBAL_INSTALL}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`)
  assert.deepEqual(spec.settings, { python: {} }, '没有解释器时不下发/不伪造 pythonPath')
  assert.deepEqual(await host.settingsFor(ROOT, { PATH: '/nowhere' }), { python: {} })

  const inspection = await host.inspect({ root: ROOT, env: { PATH: '/nowhere' } })
  assert.equal(inspection.available, true, 'pyright 可用就算 available（解释器缺失只是提示）')
  assert.match(inspection.hint, /no Python interpreter was found/u)
  assert.match(inspection.hint, /will start without a project interpreter/u)
})

test('★ settingsFor：项目 `.venv` 优先（source project）→ pythonPath / venvPath 指向项目解释器', async () => {
  const tree = globalTree({ [`${ROOT}/.venv/bin/python`]: '' })
  const host = makeHost(tree)
  const settings = await host.settingsFor(ROOT, { PATH: '/usr/bin', VIRTUAL_ENV: '/venvs/other' })
  assert.deepEqual(settings, { python: { pythonPath: `${ROOT}/.venv/bin/python`, venvPath: ROOT } })
  const fact = await host.definition().artifacts[1].inspect({ root: ROOT, env: { PATH: '/usr/bin' } })
  assert.equal(fact.source, 'project')
  assert.equal(fact.available, true)
  assert.equal(fact.path, `${ROOT}/.venv/bin/python`)
})

test('settingsFor：只有 VIRTUAL_ENV 时用环境解释器（discovered）；系统解释器不伪造 venvPath', async () => {
  const venv = '/venvs/app'
  const tree = globalTree({ [`${venv}/bin/python`]: '' })
  const host = makeHost(tree)
  const settings = await host.settingsFor(ROOT, { PATH: `${venv}/bin:/usr/bin`, VIRTUAL_ENV: venv })
  assert.deepEqual(settings, { python: { pythonPath: `${venv}/bin/python`, venvPath: '/venvs' } })

  const empty = await host.settingsFor(ROOT, { PATH: '/usr/bin' })
  assert.deepEqual(empty, { python: {} }, '没有解释器时不伪造 pythonPath')

  // 系统解释器（非 venv）：只给 pythonPath，不伪造 venvPath。
  const systemTree = globalTree({ '/usr/bin/python3': '' })
  const system = await makeHost(systemTree).settingsFor(ROOT, { PATH: '/usr/bin' })
  assert.deepEqual(system, { python: { pythonPath: '/usr/bin/python3' } })
  const fact = await makeHost(systemTree).definition().artifacts[1].inspect({ root: ROOT, env: { PATH: '/usr/bin' } })
  assert.equal(fact.source, 'discovered')
})

test('★ 手动解释器：路径原样透传到 pythonPath（不校验存在、不检查 --version、不回退自动）', async () => {
  const manualPath = '/custom/tools/python3.11'
  const host = makeHost(globalTree(), {
    settings: settingsPort({}, { python: artifactSettingsOf('manual', manualPath) }),
  })
  const spec = await host.resolveServer({ root: ROOT, env: { PATH: '/usr/bin' } })
  assert.notEqual(spec, undefined, '手动变解释器坏路径不影响 pyright 启动')
  assert.deepEqual(spec.settings, { python: { pythonPath: manualPath } })
  assert.deepEqual(await host.settingsFor(ROOT, { PATH: '/usr/bin' }), {
    python: { pythonPath: manualPath },
  })
  const fact = await host.definition().artifacts[1].inspect({ root: ROOT, env: { PATH: '/usr/bin' } })
  assert.deepEqual(
    { available: fact.available, path: fact.path, source: fact.source },
    { available: true, path: manualPath, source: 'configured' },
    '手动模式只报「用户给了什么」，不探测、不校验',
  )
})

test('inspect：可用/版本/来源 + 解释器与 pyright 项目配置事实', async () => {
  const venv = '/venvs/app'
  const tree = globalTree({
    [`${venv}/bin/python`]: '',
    [`${ROOT}/pyrightconfig.json`]: PYRIGHT_CONFIG,
  })
  const host = makeHost(tree)
  const inspection = await host.inspect({
    root: ROOT,
    env: { PATH: `${venv}/bin:/usr/bin`, VIRTUAL_ENV: venv },
  })
  assert.equal(inspection.available, true)
  assert.equal(inspection.version, '1.1.414')
  assert.equal(inspection.source, 'global')
  assert.match(inspection.hint, /Python interpreter: \/venvs\/app\/bin\/python/u)
  assert.match(inspection.hint, /virtual environment: \/venvs\/app/u)
  assert.match(inspection.hint, /project config: \/work\/app\/pyrightconfig\.json/u)
  assert.match(inspection.hint, /typeCheckingMode=strict/u)
})

test('inspect：坏 venv 给可读原因 + 动作；没有解释器给可操作 hint（仍 available）', async () => {
  const host = makeHost(globalTree())
  const broken = await host.inspect({ root: ROOT, env: { PATH: '/usr/bin', VIRTUAL_ENV: '/gone/venv' } })
  assert.equal(broken.available, true, 'server 装了就算 available；解释器问题如实提示')
  assert.match(broken.hint, /VIRTUAL_ENV points to "\/gone\/venv"/u)
  assert.match(broken.hint, /fix or unset VIRTUAL_ENV/u)

  const noInterpreter = await host.inspect({ root: ROOT, env: { PATH: '/nowhere' } })
  assert.equal(noInterpreter.available, true)
  assert.match(noInterpreter.hint, /no Python interpreter was found/u)
  assert.match(noInterpreter.hint, /project \.venv/u)
  assert.match(noInterpreter.hint, /only affects library resolution/u)
  assert.match(noInterpreter.hint, /no pyrightconfig\.json or pyproject\.toml/u)
})

test('inspect：自动模式缺 pyright 的可读原因只提托管目录（不再列项目 / PATH 候选）', async () => {
  const host = makeHost(probeFsOf({}))
  const inspection = await host.inspect({ root: ROOT, env: { PATH: '/usr/bin' } })
  assert.equal(inspection.available, false)
  assert.match(inspection.reason, /not installed or could not be found in the global language-servers directory/u)
  assert.equal(inspection.hint, MISSING_PYRIGHT_HINT)
})

test('设置端口：serviceId/root 传对（四字段 + 产物）；读取失败降级内置默认值', async () => {
  const port = settingsPort()
  const host = makeHost(globalTree(), { settings: port })
  const settings = await host.effectiveSettings(ROOT)
  assert.equal(settings.path.source, 'builtin')
  assert.deepEqual(port.calls, [{ serviceId: PYTHON_SERVICE_ID, root: ROOT }])
  await host.definition().artifacts[0].inspect({ root: ROOT, env: {} })
  // 一次解析会同时读两件产物的设置（模式是各自独立的）；断言 serviceId/root 传对。
  assert.deepEqual(
    new Set(port.artifactCalls.map((call) => call.artifactId)),
    new Set(['server', 'python']),
  )
  for (const call of port.artifactCalls) {
    assert.equal(call.serviceId, PYTHON_SERVICE_ID)
    assert.equal(call.root, ROOT)
  }

  const failing = {
    async effective() {
      throw new Error('settings file is corrupt')
    },
    async artifact() {
      throw new Error('settings file is corrupt')
    },
  }
  const degraded = await makeHost(globalTree(), { settings: failing })
  assert.deepEqual(await degraded.effectiveSettings(ROOT), builtinSettings())
  // 产物设置读坏 → 自动模式 + 空路径（内置默认），不能把产物误判成手动。
  assert.notEqual(await degraded.resolveServer({ root: ROOT, env: {} }), undefined, '读坏 = 自动模式，仍用托管目录')
})

test('定义形状：id/label/文案键/语言 id/能力位/产物声明（server managed + python discover）', async () => {
  const host = makeHost(globalTree())
  const definition = host.definition()
  assert.equal(definition.id, 'python')
  assert.equal(definition.label, 'Python')
  assert.equal(definition.statusLabelKey, 'languageService.python')
  assert.equal(definition.logLabel, 'pyright')
  assert.deepEqual([...definition.languageIds], ['python'])
  assert.deepEqual(
    [...definition.capabilities].sort(),
    [
      'completion',
      'declaration',
      'definition',
      'diagnostics',
      'documentSymbols',
      'hover',
      'implementation',
      'references',
      'rename',
      'typeDefinition',
      'workspaceSymbols',
    ].sort(),
  )
  assert.equal(definition.capabilities.includes('implementation'), true, '缺 implementationProvider 时按 definition 回退')
  assert.equal(definition.capabilities.includes('rename'), true, 'pyright 握手支持 renameProvider')

  // ★ 票 07：旧 installPlan 由 server 产物的 auto.install 取代（一个清单，不是两个）。
  assert.equal(definition.installPlan, undefined, '有 artifacts 时不得再声明旧 installPlan')
  assert.equal(definition.installPlan, undefined, '不得再声明旧 installPlan')
  assert.equal(definition.artifacts.filter((artifact) => artifact.role === 'server').length, 1)
  assert.deepEqual(
    definition.artifacts.map((artifact) => [artifact.id, artifact.role]),
    [
      ['server', 'server'],
      ['python', 'runtime'],
    ],
    '恰好一件 server + 一件 python runtime（声明顺序 = 配置页行顺序）',
  )

  const [server, python] = definition.artifacts
  assert.equal(server.labelKey, 'languageService.python.artifact.server.label')
  assert.equal(server.minVersion, '14', 'minVersion 指 pyright 的 engines.node（只作文档，不参与判断）')
  assert.equal(server.auto.kind, 'managed')
  assert.equal(server.auto.install, PYRIGHT_INSTALL_PLAN, 'server 的安装计划就是过去的 installPlan')
  // 许可 = pin 元数据（npm registry 的 package.json `license`；runtime.json 用它审计）。
  assert.equal(PYRIGHT_INSTALL_PLAN.license, 'MIT')
  assert.equal(server.requiredForStartup, undefined, '服务本体缺失阻断启动（默认 true）')

  assert.equal(python.labelKey, 'languageService.python.artifact.python.label')
  assert.equal(python.auto.kind, 'discover', '解释器全仓唯一一条 discover')
  assert.equal(typeof python.auto.reason, 'string')
  assert.ok(python.auto.reason.trim() !== '', 'discover 必须写理由（无法托管：必须跟项目版本 / venv 走）')
  assert.equal(python.requiredForStartup, false, '缺解释器不阻断启动')
  assert.equal(Object.hasOwn(python.auto, 'install'), false, 'discover 没有安装计划（永远不会交给安装器）')

  // 只有服务本体是可安装（managed）产物：discover 的 runtime 永远不会进自动执行器。
  const installable = definition.artifacts.filter((artifact) => artifact.auto.kind === 'managed')
  assert.deepEqual(installable.map((artifact) => artifact.id), ['server'])
})

test('产物事实：server 自动 → managed；手动 → configured；python 自动三态（project/discovered/missing）', async () => {
  const seen = probeFsOf({
    [`${GLOBAL_INSTALL}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`]: '',
    [`${GLOBAL_INSTALL}/node_modules/pyright/package.json`]: PYRIGHT_PACKAGE_JSON,
    [`${ROOT}/.venv/bin/python`]: '',
  })
  const autoHost = makeHost(seen)
  const [autoServer, autoPython] = autoHost.definition().artifacts
  const serverFact = await autoServer.inspect({ root: ROOT, env: {} })
  assert.deepEqual(
    { available: serverFact.available, path: serverFact.path, source: serverFact.source, version: serverFact.version },
    {
      available: true,
      path: `${GLOBAL_INSTALL}/node_modules/.bin/${PYRIGHT_LANGUAGE_SERVER}`,
      source: 'managed',
      version: '1.1.414',
    },
  )
  const projectFact = await autoPython.inspect({ root: ROOT, env: {} })
  assert.deepEqual({ available: projectFact.available, source: projectFact.source }, { available: true, source: 'project' })

  // 没有项目 .venv、只有环境变量 → discovered；都没有 → missing（项目事实不伪造）。
  const envHost = makeHost(probeFsOf({ '/venvs/app/bin/python': '' }))
  const envFact = await envHost.definition().artifacts[1].inspect({
    root: ROOT,
    env: { PATH: '/usr/bin', VIRTUAL_ENV: '/venvs/app' },
  })
  assert.equal(envFact.source, 'discovered')
  const noProjectHost = makeHost(probeFsOf({}))
  const missingInterpreter = await noProjectHost.definition().artifacts[1].inspect({
    root: ROOT,
    env: { PATH: '/nowhere' },
  })
  assert.equal(missingInterpreter.source, 'missing')

  const missingHost = makeHost(probeFsOf({}))
  const [missingServer, missingPython] = missingHost.definition().artifacts
  const missingServerFact = await missingServer.inspect({ root: ROOT, env: {} })
  assert.equal(missingServerFact.available, false)
  assert.equal(missingServerFact.source, 'missing')
  assert.match(missingServerFact.reason, /not installed/u)
  const missingPythonFact = await missingPython.inspect({ root: ROOT, env: { PATH: '/nowhere' } })
  assert.equal(missingPythonFact.available, false)
  assert.equal(missingPythonFact.source, 'missing')
  assert.match(missingPythonFact.reason, /does not block startup/u, '缺失原因要写明不阻断启动')

  // 手动模式：产物事实只报用户路径（server 回退旧 .path 的语义在设置层，这里只喂生效值）。
  const manualHost = makeHost(probeFsOf({}), {
    settings: settingsPort({}, {
      server: artifactSettingsOf('manual', '/opt/tools/pyright-langserver'),
      python: artifactSettingsOf('manual', '/custom/python'),
    }),
  })
  const [manualServer, manualPython] = manualHost.definition().artifacts
  const manualServerFact = await manualServer.inspect({ root: ROOT, env: {} })
  assert.deepEqual(
    { available: manualServerFact.available, path: manualServerFact.path, source: manualServerFact.source },
    { available: true, path: '/opt/tools/pyright-langserver', source: 'configured' },
  )
  const manualPythonFact = await manualPython.inspect({ root: ROOT, env: {} })
  assert.deepEqual(
    { available: manualPythonFact.available, path: manualPythonFact.path, source: manualPythonFact.source },
    { available: true, path: '/custom/python', source: 'configured' },
  )
})

// ─────────────────────────── 注册面（W7：只保留运行锚点） ───────────────────────────

test('注册：运行锚点在独立注册面（want=python，只认 .py）；注销后回收', () => {
  const runAnchors = new RunAnchorRegistry()
  const dispose = runAnchors.register(createPythonRunAnchor())
  const anchor = runAnchors.anchorFor('app/main.py', 'python')
  assert.notEqual(anchor, undefined)
  assert.equal(anchor.id, 'python')
  assert.equal(anchor.matches('app/main.py'), true)
  assert.equal(anchor.matches('app/main.pyi'), false, '类型桩文件没有 gutter ▶')
  assert.equal(runAnchors.anchorFor('app/main.txt', 'python'), undefined)
  dispose()
  assert.equal(runAnchors.anchorFor('app/main.py', 'python'), undefined)
  assert.equal(runAnchors.isEmpty(), true)
})

test('真实 fs 探测面：nodeProbeFs() 对不存在路径不抛、对真实文件能读', async () => {
  const fs = nodeProbeFs()
  assert.equal(await fs.exists('/definitely/not/here'), false)
  assert.equal(await fs.readText('/definitely/not/here'), undefined)
  assert.equal(await fs.stat('/definitely/not/here'), undefined)
  assert.equal(await fs.exists(new URL(import.meta.url).pathname), true)
  const text = await fs.readText(new URL('../package.json', import.meta.url).pathname)
  assert.match(text, /dsh-ide-lang-python/u)
})

// ─────────────────── 外部只读文档的可信根（ADR-0028） ───────────────────

test('definition().sourceRoots：服务包根（typeshed）+ venv 根；解释器前缀去重', async () => {
  const venv = '/venvs/app'
  const tree = globalTree({ [`${venv}/bin/python`]: '' })
  const host = makeHost(tree)
  const roots = await host.definition().sourceRoots({
    root: ROOT,
    env: { PATH: `${venv}/bin:/usr/bin`, VIRTUAL_ENV: venv, HOME: HOME },
  })
  assert.deepEqual(
    roots.map((root) => [root.path, root.kind]),
    [
      [`${GLOBAL_INSTALL}/node_modules/pyright`, 'server'],
      [venv, 'dependency'],
    ],
  )
  assert.equal(roots[0].label, 'pyright · typeshed')
})

test('definition().sourceRoots：PATH 解释器给它的前缀（stdlib 根）', async () => {
  const tree = globalTree({ '/usr/local/bin/python3': '' })
  const host = makeHost(tree)
  const roots = await host.definition().sourceRoots({
    root: ROOT,
    env: { PATH: '/usr/local/bin:/usr/bin', HOME: HOME },
  })
  assert.deepEqual(
    roots.map((root) => [root.path, root.kind]),
    [
      [`${GLOBAL_INSTALL}/node_modules/pyright`, 'server'],
      ['/usr/local', 'toolchain'],
    ],
  )
})

test('★ python.path 指向解释器时不当语言服务（自动模式不读它；手动模式拒绝解释器形状）', async () => {
  /*
   * 回归：`python.path` 是工具链的解释器设置，和语言服务的 `<serviceId>.path` 同键。
   * 设了它而 pyright 没装时，旧实现把解释器当服务器返回 —— 核心拿到 spec 就再也不会
   * 走「找不到 → 自动安装」，用户看到的是一条 11 毫秒的 `exited (exit code 2)`。
   * 票 07 起自动模式的服务本体只来自托管目录，`python.path` 不再参与；手动模式仍用
   * 解释器形状判断拒绝它（那是工具链字段，不是服务本体）。
   */
  const fs = probeFsOf({ '/usr/bin/python3': '' })
  const host = new PythonLanguageServiceHost({
    fs: () => fs,
    home: () => '/home/u',
    platform: () => 'linux',
    // 旧宿主：没有 artifact() → 产物按内置默认（auto / 空路径）。
    settings: () => ({
      effective: async () => ({
        path: { value: '/usr/bin/python3', source: 'global' },
        version: { value: '', source: 'builtin' },
        installPolicy: { value: 'auto', source: 'builtin' },
        trace: { value: '', source: 'builtin' },
      }),
    }),
  })
  const env = { PATH: '/usr/bin:/bin' }

  assert.equal(looksLikePythonInterpreter('/usr/bin/python3'), true)
  assert.equal(looksLikePythonInterpreter('/home/u/.venv/bin/python'), true)
  assert.equal(looksLikePythonInterpreter('/opt/tools/pyright-langserver'), false)
  assert.deepEqual(configuredServerCandidatesOf('/usr/bin/python3', 'linux'), [])

  const spec = await host.resolveServer({ root: '/tmp/project', env })
  assert.equal(spec, undefined, '自动模式不读配置路径 → 未装 = undefined（自动安装才会触发）')
  const inspection = await host.inspect({ root: '/tmp/project', env })
  assert.equal(inspection.available, false)
})

test('手动模式的配置路径指向真正的 pyright-langserver 时生效', async () => {
  const fs = probeFsOf({ '/opt/tools/pyright-langserver': '' })
  const host = new PythonLanguageServiceHost({
    fs: () => fs,
    home: () => '/home/u',
    platform: () => 'linux',
    settings: () => ({
      effective: async () => builtinSettings(),
      artifact: async () => ({
        mode: { value: 'manual', source: 'global' },
        path: { value: '/opt/tools/pyright-langserver', source: 'global' },
      }),
    }),
  })
  const spec = await host.resolveServer({ root: '/tmp/project', env: { PATH: '/usr/bin:/bin' } })
  assert.equal(spec?.command, '/opt/tools/pyright-langserver')
  assert.deepEqual(spec?.args, ['--stdio'])
})

// ───────────────────────── IDE 域（IDE 配置票 03） ─────────────────────────

test('IDE 域：Python 语言服务定义声明 Python 域（节内 order 20）', () => {
  const definition = new PythonLanguageServiceHost({}).definition()
  assert.deepEqual(definition.domain, { id: 'python', order: 30, label: 'domain.python', description: 'domain.python.description' })
  assert.equal(definition.sectionOrder, 20)
})
