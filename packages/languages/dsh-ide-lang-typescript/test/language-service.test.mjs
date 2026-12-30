/**
 * **TS/JS 语言服务适配器**单测（票 06 / ADR-0032）。
 *
 * 覆盖票面要求的事实（全部纯 fs / 纯函数，不起进程、不联网）：
 *
 * 1. **两件产物声明**：`server`（typescript-language-server 6.1.0）+ 共享 runtime
 *    `typescript`（精确 pin + 根包 sha256 + 体积）；没有旧 `installPlan` 并存；
 * 2. **自动模式只认托管**：服务本体只来自托管 `language-servers/` 新布局 / 旧安装根，
 *    不读项目 `node_modules` / `PATH`（投毒证明）；
 * 3. **项目内容例外**：自动模式下项目自带 `<root>/node_modules/typescript` 优先
 *    （source `project`、不触发托管下载），没有项目自带才用托管
 *    `runtimes/typescript/<pin>/`（source `managed`）；
 * 4. **手动模式零校验**：`typescript.server.path` / `typescript.typescript.path`
 *    原样透传到 `tsserver.path`（三种写法都接受，不检查存在性/版本）；
 * 5. **旧安装根识别保持**：`language-services/node_modules/.bin` 仍被识别为 managed
 *    （附 reason `legacy install root`）；
 * 6. 服务级 `inspect` 聚合两件产物事实；`sourceRoots` / `settingsFor` 形状不变。
 *
 * 测试缝：fs 与设置端口都是注入的纯对象（`ProbeFs` / `LanguageServiceSettingsPort`），
 * 与生产实现同一判据；真实 stdio 的端到端在仓库根 `test/lang-typescript-e2e.test.mjs`。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const lib = `${process.env.TYPESCRIPT_V2_LIB ?? '../lib'}/`
const { TypeScriptLanguageServiceHost } = await import(`${lib}language-service/definition.js`)
const {
  MISSING_SERVER_REASON,
  MISSING_TYPESCRIPT_HINT,
  MISSING_TYPESCRIPT_REASON,
  TYPESCRIPT_INSTALL_PLAN,
  TYPESCRIPT_RUNTIME_ID,
  TYPESCRIPT_RUNTIME_INSTALL_PLAN,
  TYPESCRIPT_RUNTIME_PIN,
  TYPESCRIPT_SERVICE_ID,
  TYPESCRIPT_STATUS_LABEL_KEY,
  locateManagedServer,
  locateTypeScriptSdk,
  logLevelOfTrace,
  managedTypeScriptSdkRootOf,
  packageRootCandidatesOf,
  serverVersionOf,
  typeScriptSdkOfConfiguredPath,
} = await import(`${lib}language-service/locate.js`)
const { BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS } = await import(`${lib}language-service/ports.js`)
const { globalLanguageServersRoots } = await import(
  `${lib}language-service/locate-shared.js`
)

// ─────────────────────────── 夹具 ───────────────────────────

/**
 * 内存假 fs：`{ '/abs/path': 'text' }` → 文件集合 + 自动补父目录。
 *
 * @param {Record<string, string>} tree - 工作区里的文件（绝对路径）。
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

/** 内置（默认）四字段设置。 */
function builtinSettings() {
  return {
    path: { value: '', source: 'builtin' },
    version: { value: '', source: 'builtin' },
    installPolicy: { value: 'manual', source: 'builtin' },
    trace: { value: 'off', source: 'builtin' },
  }
}

/** 内置（默认）产物设置：auto / 空路径。 */
function builtinArtifact() {
  return {
    mode: { value: 'auto', source: 'builtin' },
    path: { value: '', source: 'builtin' },
  }
}

/**
 * 造一个设置端口（默认内置；`effective` / `artifacts` 覆盖）。
 *
 * @param {{effective?: object, artifacts?: Record<string, object>, withArtifact?: boolean}} [options] - 覆盖项。
 * @returns {object} `LanguageServiceSettingsPort`。
 */
function settingsPort(options = {}) {
  const calls = { effective: [], artifact: [] }
  const port = {
    calls,
    async effective(serviceId, root) {
      calls.effective.push({ serviceId, root })
      return { ...builtinSettings(), ...(options.effective ?? {}) }
    },
  }
  if (options.withArtifact !== false) {
    port.artifact = async (serviceId, root, artifactId) => {
      calls.artifact.push({ serviceId, root, artifactId })
      return options.artifacts?.[artifactId] ?? builtinArtifact()
    }
  }
  return port
}

/** 一件产物的声明（按 id 找；找不到就响亮失败）。 */
function artifactOf(definition, id) {
  const artifact = (definition.artifacts ?? []).find((candidate) => candidate.id === id)
  assert.ok(artifact !== undefined, `定义里缺少产物 ${id}`)
  return artifact
}

/** 测试用工作区根 / 主目录 / 平台（路径全是 POSIX，macOS/Linux 同一判据）。 */
const ROOT = '/work/app'
const HOME = '/home/dev'
const PLATFORM = 'darwin'

/** 托管安装根（新布局：`<根>/<serviceId>/<version>/node_modules`）。 */
const GLOBAL_ROOT = `${HOME}/.dsh/dshIDE/language-servers`
/** 托管 typescript-language-server 6.1.0 的版本目录。 */
const GLOBAL_INSTALL = `${GLOBAL_ROOT}/typescript/6.1.0`
/** 旧安装根（升级前装好的平坦布局，只读兼容）。 */
const LEGACY_ROOT = `${HOME}/.dsh/dshIDE/language-services`
/** 托管运行环境根（ADR-0032 的 runtime 槽位）。 */
const RUNTIMES_ROOT = `${HOME}/.dsh/dshIDE/runtimes`
/** pin 命中的托管 TypeScript SDK 包根。 */
const MANAGED_TS_ROOT = `${RUNTIMES_ROOT}/typescript/5.9.3/node_modules/typescript`

/** 一个 tls 6.1.0 的 package.json（托管/旧根 fixture 用）。 */
const TLS_PACKAGE_JSON = JSON.stringify({ name: 'typescript-language-server', version: '6.1.0' })
/** 一个 TypeScript 5.9.3 的 package.json。 */
const TS_PACKAGE_JSON = JSON.stringify({ name: 'typescript', version: '5.9.3' })

/**
 * 造一台被测宿主。
 *
 * @param {object} fsProbe - `probeFsOf()` 的结果。
 * @param {object} [options] - 设置端口 / 平台 / 主目录覆盖。
 * @returns {object} 宿主。
 */
function makeHost(fsProbe, options = {}) {
  return new TypeScriptLanguageServiceHost({
    fs: () => fsProbe,
    settings: () => options.settings,
    home: () => options.home ?? HOME,
    platform: () => options.platform ?? PLATFORM,
  })
}

/** 托管安装根（新布局）里装好 server 的文件树。 */
function managedServerTree(extra = {}) {
  return {
    [`${GLOBAL_INSTALL}/node_modules/.bin/typescript-language-server`]: '',
    [`${GLOBAL_INSTALL}/node_modules/typescript-language-server/package.json`]: TLS_PACKAGE_JSON,
    ...extra,
  }
}

/** 旧安装根（`language-services/node_modules/.bin`）里装好 server 的文件树。 */
function legacyServerTree(extra = {}) {
  return {
    [`${LEGACY_ROOT}/node_modules/.bin/typescript-language-server`]: '',
    [`${LEGACY_ROOT}/node_modules/typescript-language-server/package.json`]: TLS_PACKAGE_JSON,
    ...extra,
  }
}

/** 托管运行环境里的 TypeScript SDK 文件树。 */
function managedTypeScriptTree(extra = {}) {
  return {
    [`${MANAGED_TS_ROOT}/lib/tsserver.js`]: '',
    [`${MANAGED_TS_ROOT}/package.json`]: TS_PACKAGE_JSON,
    ...extra,
  }
}

/** 项目自带的 TypeScript 文件树。 */
function projectTypeScriptTree(extra = {}) {
  return {
    [`${ROOT}/node_modules/typescript/lib/tsserver.js`]: '',
    [`${ROOT}/node_modules/typescript/package.json`]: TS_PACKAGE_JSON,
    ...extra,
  }
}

/** 项目里被投毒的假 server（自动模式绝不能读它）。 */
function poisonedProjectServerTree(extra = {}) {
  return {
    [`${ROOT}/node_modules/.bin/typescript-language-server`]: '',
    [`${ROOT}/node_modules/typescript-language-server/package.json`]: TLS_PACKAGE_JSON,
    ...extra,
  }
}

/** 合并若干路径表。 */
function treeOf(...parts) {
  return Object.assign({}, ...parts)
}

// ─────────────────────────── 产物 pin / 声明形状 ───────────────────────────

test('runtime pin：typescript@5.9.3 精确版本 + 根包 sha256 + 体积（出处见 locate.ts 注释）', () => {
  assert.deepEqual(TYPESCRIPT_RUNTIME_PIN, {
    package: 'typescript',
    version: '5.9.3',
    url: 'https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz',
    sha256: '10e108c9cf7d5f2879053dff18515fb405abf2ccef63eaaf017d9c571687a1d3',
    sizeBytes: 4377468,
  })
  assert.equal(Object.isFrozen(TYPESCRIPT_RUNTIME_PIN), true)

  assert.deepEqual(TYPESCRIPT_RUNTIME_INSTALL_PLAN, {
    kind: 'package',
    manager: 'npm',
    package: 'typescript',
    version: '5.9.3',
    integrity: {
      url: 'https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz',
      sha256: '10e108c9cf7d5f2879053dff18515fb405abf2ccef63eaaf017d9c571687a1d3',
    },
    bin: 'tsc',
    verification: 'root-sha256',
    sizeBytes: 4377468,
    // 许可 = pin 元数据（npm registry 的 package.json `license`，运行时写进 runtime.json）。
    license: 'Apache-2.0',
  })
  assert.equal(Object.isFrozen(TYPESCRIPT_RUNTIME_INSTALL_PLAN), true)
  assert.equal(TYPESCRIPT_RUNTIME_ID, 'typescript', 'runtime id 与 Vue 共用同一个共享目录名')

  // server 的 pin 沿用既有 package plan（精确 6.1.0 + 根包 sha256）。
  assert.deepEqual(TYPESCRIPT_INSTALL_PLAN, {
    kind: 'package',
    manager: 'npm',
    package: 'typescript-language-server',
    version: '6.1.0',
    integrity: {
      url: 'https://registry.npmjs.org/typescript-language-server/-/typescript-language-server-6.1.0.tgz',
      sha256: '7e32f3958f4ce9f6e5d7169dd091602456896d2768a62a32b5abc62ea51767b0',
    },
    bin: 'typescript-language-server',
    verification: 'root-sha256',
    license: 'Apache-2.0',
  })
})

test('定义形状：两件产物（恰一件 server + 共享 runtime typescript），没有旧 installPlan', () => {
  const definition = makeHost(probeFsOf({})).definition()
  assert.equal(definition.id, 'typescript')
  assert.equal(definition.label, 'TypeScript')
  assert.equal(definition.statusLabelKey, 'languageService.typescript')
  assert.equal(definition.logLabel, 'tsserver')
  assert.deepEqual([...definition.languageIds], ['javascript', 'typescript'])
  assert.deepEqual([...definition.capabilities], [
    'definition',
    'declaration',
    'typeDefinition',
    'references',
    'implementation',
    'hover',
    'completion',
    'documentSymbols',
    'workspaceSymbols',
    'diagnostics',
    'rename',
  ])
  assert.equal(definition.capabilities.includes('rename'), true)
  assert.equal(definition.installPlan, undefined, '有 artifacts 时不得再声明旧 installPlan')

  const artifacts = definition.artifacts ?? []
  assert.equal(artifacts.length, 2)
  const server = artifactOf(definition, 'server')
  assert.equal(server.role, 'server')
  assert.equal(server.labelKey, `${TYPESCRIPT_STATUS_LABEL_KEY}.artifact.server.label`)
  assert.equal(server.auto.kind, 'managed')
  assert.deepEqual(server.auto.install, TYPESCRIPT_INSTALL_PLAN)
  assert.equal(typeof server.inspect, 'function')

  const runtime = artifactOf(definition, TYPESCRIPT_RUNTIME_ID)
  assert.equal(runtime.role, 'runtime')
  assert.equal(runtime.labelKey, `${TYPESCRIPT_STATUS_LABEL_KEY}.artifact.typescript.label`)
  assert.equal(runtime.auto.kind, 'managed')
  assert.deepEqual(runtime.auto.install, TYPESCRIPT_RUNTIME_INSTALL_PLAN)
  assert.equal(typeof runtime.inspect, 'function')
  assert.equal(typeof definition.resolveServer, 'function')
  assert.equal(typeof definition.inspect, 'function')
  assert.equal(typeof definition.settingsFor, 'function')
})

// ─────────────────────────── 服务本体产物：自动只认托管 ───────────────────────────

test('server inspect（自动）：托管新根优先；项目 node_modules / PATH 的假 server 一律不读', async () => {
  const tree = probeFsOf(
    treeOf(
      managedServerTree(),
      poisonedProjectServerTree({ [`${ROOT}/node_modules/typescript/lib/tsserver.js`]: '', [`${ROOT}/node_modules/typescript/package.json`]: TS_PACKAGE_JSON }),
      { '/poison/bin/typescript-language-server': '' },
    ),
  )
  const host = makeHost(tree)
  const definition = host.definition()
  const fact = await artifactOf(definition, 'server').inspect({
    root: ROOT,
    env: { PATH: `/poison/bin:${ROOT}/node_modules/.bin` },
  })
  assert.equal(fact.available, true)
  assert.equal(fact.source, 'managed', '自动模式只认托管产物，项目/node PATH 的假 server 不算')
  assert.equal(fact.path, `${GLOBAL_INSTALL}/node_modules/.bin/typescript-language-server`)
  assert.equal(fact.version, '6.1.0')

  // 服务解析同样只用托管里的那条：项目里那个假 server 不能被 spawn。
  const spec = await definition.resolveServer({ root: ROOT, env: { PATH: `/poison/bin:${ROOT}/node_modules/.bin` } })
  assert.equal(spec.command, `${GLOBAL_INSTALL}/node_modules/.bin/typescript-language-server`)
  // 项目 TS 照常享受「项目内容例外」：tsserver.path 指向项目版本（不触发托管下载）。
  assert.equal(spec.initializationOptions.tsserver.path, `${ROOT}/node_modules/typescript/lib/tsserver.js`)
})

test('server inspect（自动）：旧安装根 language-services/ 仍识别为 managed，附 reason', async () => {
  const host = makeHost(probeFsOf(legacyServerTree()))
  const definition = host.definition()
  const fact = await artifactOf(definition, 'server').inspect({ root: ROOT, env: {} })
  assert.equal(fact.available, true)
  assert.equal(fact.source, 'managed')
  assert.equal(fact.path, `${LEGACY_ROOT}/node_modules/.bin/typescript-language-server`)
  assert.match(fact.reason ?? '', /legacy install root/u)

  const resolution = await host.resolution({ root: ROOT, env: {} })
  assert.equal(resolution.server?.legacyRoot, true)
  assert.equal(resolution.server?.source, 'managed')
})

test('server inspect（自动）：没有托管就 missing —— 项目 node_modules / PATH 的 server 不能兜底', async () => {
  const tree = probeFsOf(
    treeOf(poisonedProjectServerTree(), projectTypeScriptTree(), {
      '/poison/bin/typescript-language-server': '',
    }),
  )
  const host = makeHost(tree)
  const definition = host.definition()
  const fact = await artifactOf(definition, 'server').inspect({
    root: ROOT,
    env: { PATH: `/poison/bin:${ROOT}/node_modules/.bin` },
  })
  assert.equal(fact.available, false)
  assert.equal(fact.source, 'missing')
  assert.equal(fact.reason, MISSING_SERVER_REASON)
  assert.equal(await definition.resolveServer({ root: ROOT, env: { PATH: '/poison/bin' } }), undefined)
})

// ─────────────────────────── 服务本体产物：手动零校验 ───────────────────────────

test('server inspect（手动）：配置路径原样使用（不校验存在性/版本），托管/项目都不看', async () => {
  // 托管与项目都有一套可用的；手动路径故意指向不存在的位置 —— 仍然原样使用。
  const tree = probeFsOf(
    treeOf(
      managedServerTree(),
      projectTypeScriptTree(),
      poisonedProjectServerTree(),
    ),
  )
  const settings = settingsPort({
    artifacts: {
      server: {
        mode: { value: 'manual', source: 'global' },
        path: { value: '/nowhere/custom-tls', source: 'global' },
      },
    },
  })
  const host = makeHost(tree, { settings })
  const definition = host.definition()
  const fact = await artifactOf(definition, 'server').inspect({ root: ROOT, env: {} })
  assert.equal(fact.available, true, '手动路径不校验：不存在也算"用户给了"')
  assert.equal(fact.source, 'configured')
  assert.equal(fact.path, '/nowhere/custom-tls')
  assert.equal(fact.version, undefined, '手动模式不从别处补版本')

  const spec = await definition.resolveServer({ root: ROOT, env: {} })
  assert.equal(spec.command, '/nowhere/custom-tls', '手动路径原样透传（不展开 .bin / 包目录）')

  // 手动行没填路径 = 该件不可用（不回退自动、不偷偷用托管那份）。
  const emptySettings = settingsPort({
    artifacts: {
      server: {
        mode: { value: 'manual', source: 'global' },
        path: { value: '   ', source: 'global' },
      },
    },
  })
  const emptyHost = makeHost(tree, { settings: emptySettings })
  const emptyFact = await artifactOf(emptyHost.definition(), 'server').inspect({ root: ROOT, env: {} })
  assert.equal(emptyFact.available, false)
  assert.match(emptyFact.reason ?? '', /typescript\.server\.path/u)
})

// ─────────────────────────── TypeScript SDK：项目优先 / 托管兜底 ───────────────────────────

test('typescript inspect（自动）：项目 node_modules/typescript 优先（source project，不触发托管下载）', async () => {
  // 托管里放一份旧的 5.9.2：项目自带必须赢；托管那份连 tsserver.js 都不放（更证明没被读）。
  const tree = probeFsOf(
    treeOf(managedServerTree(), projectTypeScriptTree(), {
      [`${MANAGED_TS_ROOT}/package.json`]: JSON.stringify({ name: 'typescript', version: '5.9.2' }),
    }),
  )
  const host = makeHost(tree)
  const definition = host.definition()
  const fact = await artifactOf(definition, TYPESCRIPT_RUNTIME_ID).inspect({ root: ROOT, env: {} })
  assert.equal(fact.available, true)
  assert.equal(fact.source, 'project', '自动执行器据此跳过托管下载')
  assert.equal(fact.path, `${ROOT}/node_modules/typescript/lib/tsserver.js`)
  assert.equal(fact.version, '5.9.3')

  const spec = await definition.resolveServer({ root: ROOT, env: {} })
  assert.equal(spec.initializationOptions.tsserver.path, `${ROOT}/node_modules/typescript/lib/tsserver.js`)

  // 自动模式下即使填了 path 也不生效（mode 才是来源开关）。
  const autoWithPath = makeHost(tree, {
    settings: settingsPort({
      artifacts: {
        [TYPESCRIPT_RUNTIME_ID]: {
          mode: { value: 'auto', source: 'builtin' },
          path: { value: '/ignored/sdk', source: 'global' },
        },
      },
    }),
  })
  const autoFact = await artifactOf(autoWithPath.definition(), TYPESCRIPT_RUNTIME_ID).inspect({ root: ROOT, env: {} })
  assert.equal(autoFact.source, 'project')
})

test('typescript inspect（自动）：没有项目自带 → 托管 runtimes/typescript/<pin>/（source managed）', async () => {
  const tree = probeFsOf(treeOf(managedServerTree(), managedTypeScriptTree()))
  const host = makeHost(tree)
  const definition = host.definition()
  const fact = await artifactOf(definition, TYPESCRIPT_RUNTIME_ID).inspect({ root: ROOT, env: {} })
  assert.equal(fact.available, true)
  assert.equal(fact.source, 'managed')
  assert.equal(fact.path, `${MANAGED_TS_ROOT}/lib/tsserver.js`)
  assert.equal(fact.version, '5.9.3')
  assert.equal(managedTypeScriptSdkRootOf(HOME), MANAGED_TS_ROOT, '托管落位与核心 runtime 槽位一致')

  const spec = await definition.resolveServer({ root: ROOT, env: {} })
  assert.equal(spec.initializationOptions.tsserver.path, `${MANAGED_TS_ROOT}/lib/tsserver.js`)
})

test('typescript inspect（自动）：两处都没有 → missing（原因含项目与托管两处候选）', async () => {
  const host = makeHost(probeFsOf(managedServerTree()))
  const fact = await artifactOf(host.definition(), TYPESCRIPT_RUNTIME_ID).inspect({ root: ROOT, env: {} })
  assert.equal(fact.available, false)
  assert.equal(fact.source, 'missing')
  assert.match(fact.reason ?? '', new RegExp(`${ROOT}/node_modules/typescript`, 'u'))
  assert.match(fact.reason ?? '', /runtimes\/typescript\/5\.9\.3/u)
  assert.equal(await host.definition().resolveServer({ root: ROOT, env: {} }), undefined)
})

test('typescript inspect（手动）：三种写法都接受、路径原样透传 tsserver.path、零校验', async () => {
  const tree = probeFsOf(managedServerTree())
  /** 造一个手动 runtime 设置。 */
  const manualHostOf = (configuredPath) =>
    makeHost(tree, {
      settings: settingsPort({
        artifacts: {
          [TYPESCRIPT_RUNTIME_ID]: {
            mode: { value: 'manual', source: 'global' },
            path: { value: configuredPath, source: 'global' },
          },
        },
      }),
    })

  const table = [
    ['/custom/sdk', '/custom/sdk/lib/tsserver.js'],
    ['/custom/sdk/lib', '/custom/sdk/lib/tsserver.js'],
    ['/custom/sdk/lib/tsserver.js', '/custom/sdk/lib/tsserver.js'],
  ]
  for (const [configured, wanted] of table) {
    const host = manualHostOf(configured)
    const fact = await artifactOf(host.definition(), TYPESCRIPT_RUNTIME_ID).inspect({ root: ROOT, env: {} })
    assert.equal(fact.available, true, `${configured} 应被接受（零校验）`)
    assert.equal(fact.source, 'configured')
    assert.equal(fact.path, wanted)
    const spec = await host.definition().resolveServer({ root: ROOT, env: {} })
    assert.equal(spec.initializationOptions.tsserver.path, wanted, `${configured} 的交付形态`)
  }

  // 路径不存在 / 版本读不到：照样可用，不校验。
  const unvalidated = await artifactOf(manualHostOf('/definitely/not/here').definition(), TYPESCRIPT_RUNTIME_ID).inspect({
    root: ROOT,
    env: {},
  })
  assert.equal(unvalidated.available, true)
  assert.equal(unvalidated.path, '/definitely/not/here/lib/tsserver.js')

  // 手动行没填 = 不可用（不回退自动）。
  const empty = makeHost(tree, {
    settings: settingsPort({
      artifacts: {
        [TYPESCRIPT_RUNTIME_ID]: {
          mode: { value: 'manual', source: 'global' },
          path: { value: '', source: 'global' },
        },
      },
    }),
  })
  const emptyFact = await artifactOf(empty.definition(), TYPESCRIPT_RUNTIME_ID).inspect({ root: ROOT, env: {} })
  assert.equal(emptyFact.available, false)
  assert.match(emptyFact.reason ?? '', /typescript\.typescript\.path/u)
})

// ─────────────────────────── resolveServer 规格 ───────────────────────────

test('resolveServer：托管 server + 项目 TS 的 argv / initializationOptions / settings', async () => {
  const tree = probeFsOf(
    treeOf(managedServerTree(), projectTypeScriptTree(), {
      [`${ROOT}/tsconfig.json`]: '{}',
    }),
  )
  const host = makeHost(tree)
  const spec = await host.resolveServer({ root: ROOT, env: {} })
  assert.ok(spec !== undefined)
  assert.equal(spec.command, `${GLOBAL_INSTALL}/node_modules/.bin/typescript-language-server`)
  assert.deepEqual(spec.args, ['--stdio', '--log-level', '2'])
  assert.equal(spec.initializationOptions.tsserver.path, `${ROOT}/node_modules/typescript/lib/tsserver.js`)
  assert.equal(spec.initializationOptions.disableAutomaticTypingAcquisition, true)
  assert.equal(spec.initializationOptions.hostInfo, 'dsh-ide-lang-typescript')
  assert.equal(spec.initializationOptions.preferences.includeCompletionsForModuleExports, true)
  assert.equal(spec.settings.typescript.tsconfigPath, `${ROOT}/tsconfig.json`)
})

test('resolveServer（win32）：交给 TLS 的 tsserver 路径用本地分隔符（TLS 按 path.sep 解析）', async () => {
  /*
   * TLS 6 的 getTypeScriptVersion() 这样解析 tsserver.path：
   *   const p = serverPath.split(path.sep)   // Windows 上按 '\' 切
   *   if (p.length <= 2) return null         // 判成无效路径
   * 正斜杠串在 Windows 上只切出 1 段 → 认为「装的不是 TypeScript」→ initialize
   * 直接失败（Could not find a valid TypeScript installation）。所以交付给 TLS
   * 的两个入口都必须是本地分隔符，解析事实本身仍保持 `/`。
   */
  const winRoot = 'C:/work/app'
  const tree = probeFsOf(
    treeOf(
      managedServerTree({
        [`${GLOBAL_INSTALL}/node_modules/.bin/typescript-language-server.cmd`]: '',
      }),
      {
        [`${winRoot}/node_modules/typescript/lib/tsserver.js`]: '',
        [`${winRoot}/node_modules/typescript/package.json`]: TS_PACKAGE_JSON,
      },
    ),
  )
  const host = makeHost(tree, { platform: 'win32' })
  const spec = await host.resolveServer({ root: winRoot, env: {} })
  assert.ok(spec !== undefined, 'win32 上两件产物齐备时应能起')

  const native = 'C:\\work\\app\\node_modules\\typescript\\lib\\tsserver.js'
  assert.equal(spec.initializationOptions.tsserver.path, native)
  assert.equal(spec.settings.typescript.tsserverPath, native)
  // 解析事实本身不折：产物探测（设置页/环境检查）仍报 `/` 形态。
  const tsFact = await artifactOf(host.definition(), TYPESCRIPT_RUNTIME_ID).inspect({ root: winRoot, env: {} })
  assert.equal(tsFact.path, `${winRoot}/node_modules/typescript/lib/tsserver.js`)
})

test('trace 设置映射到 tls 的 --log-level（off=2 / messages=3 / verbose=4）', async () => {
  assert.equal(logLevelOfTrace('off'), 2)
  assert.equal(logLevelOfTrace('messages'), 3)
  assert.equal(logLevelOfTrace('verbose'), 4)
  assert.equal(logLevelOfTrace('unknown'), 2, '脏值退回默认，不抛')

  const host = makeHost(probeFsOf(treeOf(managedServerTree(), projectTypeScriptTree())), {
    settings: settingsPort({ effective: { trace: { value: 'verbose', source: 'global' } } }),
  })
  const spec = await host.resolveServer({ root: ROOT, env: {} })
  assert.deepEqual(spec.args, ['--stdio', '--log-level', '4'])
})

test('设置端口降级：旧宿主没有 artifact() → 按 builtin（auto / 空路径）工作', async () => {
  const host = makeHost(probeFsOf(treeOf(managedServerTree(), projectTypeScriptTree())), {
    settings: settingsPort({ withArtifact: false }),
  })
  const spec = await host.resolveServer({ root: ROOT, env: {} })
  assert.ok(spec !== undefined, '旧宿主没有 artifact() 时应按 auto 默认继续')
  assert.equal(
    (await host.artifactSettings(ROOT)).server.mode.value,
    'auto',
  )
  assert.deepEqual((await host.artifactSettings(ROOT)).server, BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS)

  const failing = makeHost(probeFsOf(treeOf(managedServerTree(), projectTypeScriptTree())), {
    settings: {
      effective: async () => builtinSettings(),
      artifact: async () => {
        throw new Error('settings file is corrupt')
      },
    },
  })
  assert.equal((await failing.artifactSettings(ROOT)).typescript.mode.value, 'auto', '读失败降级 auto，不能把产物判成手动')
  assert.ok((await failing.resolveServer({ root: ROOT, env: {} })) !== undefined)
})

// ─────────────────────────── inspect / sourceRoots / settingsFor ───────────────────────────

test('inspect：聚合两件产物（可用 / 缺 server / 缺 TypeScript / 手动三态）', async () => {
  const tree = probeFsOf(
    treeOf(managedServerTree(), projectTypeScriptTree(), {
      [`${ROOT}/tsconfig.json`]: '{}',
    }),
  )
  const host = makeHost(tree)
  const available = await host.inspect({ root: ROOT, env: {} })
  assert.equal(available.available, true)
  assert.equal(available.version, '6.1.0')
  assert.equal(available.source, 'managed')
  assert.match(available.hint, /TypeScript 5\.9\.3 will be used \(source: project\)/u)
  assert.match(available.hint, /server from the managed language-servers directory/u)
  assert.match(available.hint, /project config: \/work\/app\/tsconfig\.json/u)

  const missingServer = await makeHost(probeFsOf(projectTypeScriptTree())).inspect({ root: ROOT, env: {} })
  assert.equal(missingServer.available, false)
  assert.equal(missingServer.reason, MISSING_SERVER_REASON)

  const missingTs = await makeHost(probeFsOf(managedServerTree())).inspect({ root: ROOT, env: {} })
  assert.equal(missingTs.available, false)
  assert.equal(missingTs.reason, MISSING_TYPESCRIPT_REASON)
  assert.equal(missingTs.version, '6.1.0', '服务版本仍如实报告（排障用）')
  assert.equal(missingTs.hint, MISSING_TYPESCRIPT_HINT)

  // 手动两件都填：不校验、可用、来源 configured。
  const manual = makeHost(probeFsOf({}), {
    settings: settingsPort({
      artifacts: {
        server: { mode: { value: 'manual', source: 'global' }, path: { value: '/manual/tls', source: 'global' } },
        [TYPESCRIPT_RUNTIME_ID]: {
          mode: { value: 'manual', source: 'global' },
          path: { value: '/manual/sdk', source: 'global' },
        },
      },
    }),
  })
  const manualInspection = await manual.inspect({ root: ROOT, env: {} })
  assert.equal(manualInspection.available, true)
  assert.equal(manualInspection.source, 'configured')
  assert.match(manualInspection.hint, /the configured typescript\.server\.path setting/u)
  assert.match(manualInspection.hint, /TypeScript unknown version will be used \(source: configured\)/u)
})

test('sourceRoots：TypeScript 包根 + server 安装根（kind/label 不变）', async () => {
  const host = makeHost(probeFsOf(treeOf(managedServerTree(), projectTypeScriptTree())))
  const roots = await host.definition().sourceRoots({ root: ROOT, env: {} })
  assert.deepEqual(
    roots.map((root) => root.path),
    [`${ROOT}/node_modules/typescript`, `${GLOBAL_INSTALL}/node_modules/typescript-language-server`],
  )
  assert.equal(roots[0].label, 'TypeScript')
  assert.equal(roots[1].label, 'typescript-language-server')

  const managedOnly = makeHost(probeFsOf(treeOf(managedServerTree(), managedTypeScriptTree())))
  const managedRoots = await managedOnly.definition().sourceRoots({ root: '/empty', env: {} })
  assert.deepEqual(
    managedRoots.map((root) => root.path),
    [MANAGED_TS_ROOT, `${GLOBAL_INSTALL}/node_modules/typescript-language-server`],
  )
})

test('settingsFor：给 TLS 的 typescript 段（tsconfig 事实 / tsserver / 偏好 / 诊断），不含格式化段', async () => {
  const host = makeHost(probeFsOf(treeOf(managedServerTree(), projectTypeScriptTree(), { [`${ROOT}/tsconfig.json`]: '{}' })))
  const settings = await host.settingsFor(ROOT, {})
  assert.equal(settings.formattingOptions, undefined, '没有声明 formatting 能力 → 不提供格式化配置')
  const typescript = settings.typescript
  assert.equal(typescript.tsconfigPath, `${ROOT}/tsconfig.json`)
  assert.equal(typescript.tsserverPath, `${ROOT}/node_modules/typescript/lib/tsserver.js`)
  assert.equal(typescript.version, '5.9.3')
  assert.equal(typescript.source, 'project')
  assert.equal(typescript.preferences.includeCompletionsForModuleExports, true)
  assert.deepEqual(typescript.diagnostics, { ignoredCodes: [] })

  const noConfig = await makeHost(
    probeFsOf(treeOf(managedServerTree(), projectTypeScriptTree())),
  ).settingsFor(ROOT, {})
  assert.equal(noConfig.typescript.tsconfigPath, undefined)
})

test('项目配置事实：没有 tsconfig 时用推断项目（不是错误）', async () => {
  const host = makeHost(probeFsOf(treeOf(managedServerTree(), projectTypeScriptTree())))
  const inspection = await host.inspect({ root: ROOT, env: {} })
  assert.equal(inspection.available, true)
  assert.match(inspection.hint, /no tsconfig\.json or jsconfig\.json/u)
})

test('设置页没有工作区作用域（root 空串）：跳过项目自带，仍能探测托管', async () => {
  const host = makeHost(probeFsOf(treeOf(managedServerTree(), managedTypeScriptTree())))
  const inspection = await host.inspect({ root: '', env: {} })
  assert.equal(inspection.available, true)
  assert.equal(inspection.source, 'managed')
  assert.match(inspection.hint, /TypeScript 5\.9\.3 will be used \(source: managed\)/u)
})

// ─────────────────────────── 纯函数 / 真实磁盘小回归 ───────────────────────────

test('纯函数：托管落位 / 手动路径归一 / 全局根 / 包目录候选', () => {
  assert.deepEqual(globalLanguageServersRoots(HOME), [
    `${HOME}/.dsh/dshIDE/language-servers`,
    `${HOME}/.dsh/dshIDE/language-services`,
  ])
  assert.equal(managedTypeScriptSdkRootOf(''), '', '空主目录不产生 /.dsh 根')
  assert.equal(managedTypeScriptSdkRootOf(HOME), MANAGED_TS_ROOT)
  assert.deepEqual(typeScriptSdkOfConfiguredPath('  /x/sdk/  '), {
    packageRoot: '/x/sdk',
    libDir: '/x/sdk/lib',
    tsserverPath: '/x/sdk/lib/tsserver.js',
  })
  assert.equal(typeScriptSdkOfConfiguredPath('   '), undefined)
  const roots = packageRootCandidatesOf('/x/node_modules/.bin/typescript-language-server')
  assert.ok(roots.includes('/x/node_modules/typescript-language-server'))
  assert.ok(packageRootCandidatesOf('/x/typescript-language-server/lib/cli.mjs').includes('/x/typescript-language-server'))
})

test('locateManagedServer / locateTypeScriptSdk：新根版本目录 + 项目优先/托管兜底', async () => {
  const newer = `${GLOBAL_ROOT}/typescript/6.2.0`
  const older = `${GLOBAL_ROOT}/typescript/6.1.0`
  const fsProbe = probeFsOf({
    [`${older}/node_modules/.bin/typescript-language-server`]: '',
    [`${newer}/node_modules/.bin/typescript-language-server`]: '',
    [`${newer}/node_modules/typescript-language-server/package.json`]: TLS_PACKAGE_JSON,
    ...projectTypeScriptTree(),
    ...managedTypeScriptTree(),
  })
  const server = await locateManagedServer({ home: HOME, platform: PLATFORM, fs: fsProbe })
  assert.equal(server.command, `${newer}/node_modules/.bin/typescript-language-server`, '版本目录从新到旧')

  const project = await locateTypeScriptSdk({ root: ROOT, home: HOME, fs: fsProbe })
  assert.equal(project.source, 'project')
  const managed = await locateTypeScriptSdk({ root: '', home: HOME, fs: fsProbe })
  assert.equal(managed.source, 'managed')
  assert.equal(managed.tsserverPath, `${MANAGED_TS_ROOT}/lib/tsserver.js`)
})

test('serverVersionOf：.bin 符号链接路径也能从包 package.json 读到版本；坏 JSON 不抛', async () => {
  const fsProbe = probeFsOf({
    '/x/node_modules/.bin/typescript-language-server': '',
    '/x/node_modules/typescript-language-server/package.json': TLS_PACKAGE_JSON,
  })
  assert.equal(await serverVersionOf('/x/node_modules/.bin/typescript-language-server', fsProbe), '6.1.0')
  const broken = probeFsOf({
    '/y/node_modules/.bin/typescript-language-server': '',
    '/y/node_modules/typescript-language-server/package.json': '{oops',
  })
  assert.equal(await serverVersionOf('/y/node_modules/.bin/typescript-language-server', broken), undefined)
})

test('真实磁盘：临时项目 node_modules/typescript 能被项目优先探测到（Node fs 与纯函数同判据）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lang-typescript-locate-'))
  try {
    const tsDir = join(root, 'node_modules', 'typescript')
    await mkdir(join(tsDir, 'lib'), { recursive: true })
    await writeFile(join(tsDir, 'package.json'), TS_PACKAGE_JSON)
    await writeFile(join(tsDir, 'lib', 'tsserver.js'), '')
    const host = new TypeScriptLanguageServiceHost({ home: () => HOME, platform: () => PLATFORM })
    const resolution = await host.resolution({ root, env: {} })
    // 解析事实用 `/` 拼，Windows 临时目录本身是 `\` —— 两边都归一后比较，平台无关。
    const asPosix = (value) => value.replaceAll('\\', '/')
    assert.equal(
      asPosix(resolution.typescript.tsserverPath),
      asPosix(join(root, 'node_modules/typescript/lib/tsserver.js')),
    )
    assert.equal(resolution.typescript.source, 'project')
    assert.equal(await readFile(join(tsDir, 'package.json'), 'utf8'), TS_PACKAGE_JSON)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ───────────────────────── IDE 域（IDE 配置票 03） ─────────────────────────

test('IDE 域：TypeScript 语言服务定义声明 TypeScript / JavaScript 域（节内 order 20）', () => {
  const definition = new TypeScriptLanguageServiceHost({}).definition()
  assert.deepEqual(definition.domain, { id: 'typescript', order: 20, label: 'domain.typescript', description: 'domain.typescript.description' })
  assert.equal(definition.sectionOrder, 20)
})
