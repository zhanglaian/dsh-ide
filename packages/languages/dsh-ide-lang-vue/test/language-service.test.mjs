/**
 * **Vue 语言服务适配器纯函数单测**（Tax-04 / 票 06；ADR-0032 产物声明）。
 *
 * 覆盖票面判据：
 * - 两件产物声明：`server`（@vue/language-server 2.2.12）+ 共享 runtime
 *   `typescript`（与 TS 插件同一 id / 同一 pin / 同一哈希）；没有旧 `installPlan` 并存；
 * - 自动模式**只认托管**：服务本体只来自托管 `language-servers/` 新布局 / 旧安装根
 *   （2.x 门槛保留），不读项目 `node_modules` / `PATH`（投毒证明）；
 * - 「项目内容例外」：自动模式项目自带 `<root>/node_modules/typescript` 优先
 *   （source `project`，不触发托管下载），没有才用托管 `runtimes/typescript/<pin>/`；
 * - 手动模式零校验：`vue.server.path` / `vue.typescript.path` 原样使用（tsdk 三种写法）；
 * - 缺 TS 时 `inspect` 原因可读（指向项目 / 托管两处候选，不再是永久的「缺 tsdk」）；
 * - `resolveServer`：argv `--stdio`、`initializationOptions.typescript.tsdk` +
 *   `vue.hybridMode:false`、spawn env；旧安装根识别保持；
 * - `settingsFor`：tsdk 与 tsconfig 事实（Volar 自己读项目配置，不重复喂）；
 * - tsconfig 容错解析（注释/尾逗号/vueCompilerOptions/extends）。
 *
 * 跑法：本包 `npm test`（先 tsc 出 `lib/`）。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const lib =
  process.env.VUE_V2_LIB === undefined
    ? new URL('../lib/', import.meta.url).pathname
    : `${process.env.VUE_V2_LIB.replace(/\/+$/u, '')}/`
const {
  MISSING_TYPESCRIPT_HINT,
  MISSING_TYPESCRIPT_REASON,
  MISSING_VUE_SERVER_HINT,
  MISSING_VUE_SERVER_REASON,
  TYPESCRIPT_RUNTIME_ID,
  TYPESCRIPT_RUNTIME_INSTALL_PLAN,
  TYPESCRIPT_RUNTIME_PIN,
  VUE_INSTALL_PLAN,
  VUE_LANGUAGE_SERVER,
  VUE_LANGUAGE_SERVER_PACKAGE,
  VUE_SERVICE_ID,
  VUE_STATUS_LABEL_KEY,
  incompatibleServerReasonOf,
  isSupportedServerVersion,
  locateManagedServer,
  locateTypeScriptSdk,
  managedServerCandidatesOf,
  managedTypeScriptSdkRootOf,
  packageRootCandidatesOf,
  parseJsonConfig,
  projectConfigFactsOf,
  serverBinaryNamesOf,
  serverMajorOf,
  serverVersionOf,
  typeScriptTsdkOfConfiguredPath,
} = await import(`${lib}language-service/locate.js`)
const { BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS } = await import(`${lib}language-service/ports.js`)
const { VUE_LANGUAGE_SERVICE_CAPABILITIES, VueLanguageServiceHost } = await import(
  `${lib}language-service/definition.js`
)
const { globalLanguageServersRoots } = await import(`${lib}language-service/locate-shared.js`)

// ─────────────────────────── 夹具 ───────────────────────────

/**
 * 内存 fs：tree 是「绝对路径 → 文本」；目录用 `dirs` 集合（`stat` 用）。
 *
 * @param {Record<string, string>} tree - 文件内容表。
 * @param {Set<string>} [dirs] - 目录集合（可选）。
 * @returns {object} `ProbeFs`。
 */
function fakeFs(tree, dirs = new Set()) {
  return {
    exists: async (path) => Object.hasOwn(tree, path) || dirs.has(path),
    readText: async (path) => tree[path],
    stat: async (path) => {
      if (Object.hasOwn(tree, path)) return { type: 'file' }
      if (dirs.has(path)) return { type: 'directory' }
      return undefined
    },
    readDir: async (path) => {
      const prefix = `${String(path).replace(/\/+$/u, '')}/`
      const names = new Set()
      for (const key of [...Object.keys(tree), ...dirs]) {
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
  return { mode: { value: 'auto', source: 'builtin' }, path: { value: '', source: 'builtin' } }
}

/**
 * 造一个设置端口（默认内置；`effective` / `artifacts` 覆盖）。
 *
 * @param {{effective?: object, artifacts?: Record<string, object>, withArtifact?: boolean}} [options] - 覆盖项。
 * @returns {object} `LanguageServiceSettingsPort`。
 */
function settingsPortOf(options = {}) {
  const port = {
    async effective() {
      return { ...builtinSettings(), ...(options.effective ?? {}) }
    },
  }
  if (options.withArtifact !== false) {
    port.artifact = async (serviceId, root, artifactId) =>
      options.artifacts?.[artifactId] ?? builtinArtifact()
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

/** 托管安装根（核心的新布局：`<根>/<serviceId>/<version>/node_modules`）。 */
const GLOBAL_ROOT = `${HOME}/.dsh/dshIDE/language-servers`
/** 核心装 @vue/language-server 2.2.12 的版本目录。 */
const GLOBAL_INSTALL = `${GLOBAL_ROOT}/vue/2.2.12`
/** 旧安装根（升级前装好的平坦布局，只读兼容）。 */
const LEGACY_ROOT = `${HOME}/.dsh/dshIDE/language-services`
/** 托管运行环境根。 */
const RUNTIMES_ROOT = `${HOME}/.dsh/dshIDE/runtimes`
/** pin 命中的托管 TypeScript SDK 包根。 */
const MANAGED_TS_ROOT = `${RUNTIMES_ROOT}/typescript/5.9.3/node_modules/typescript`

/** 造一台被测宿主。 */
function makeHost(tree, options = {}) {
  return new VueLanguageServiceHost({
    fs: () => fakeFs(tree),
    settings: () => options.settings,
    home: () => options.home ?? HOME,
    platform: () => options.platform ?? PLATFORM,
  })
}

/** 一个真实安装布局的路径表（项目 node_modules 里的 server）。 */
function projectServerTree(version = '2.2.12') {
  return {
    [`${ROOT}/node_modules/.bin/${VUE_LANGUAGE_SERVER}`]: '#!/usr/bin/env node\n',
    [`${ROOT}/node_modules/${VUE_LANGUAGE_SERVER_PACKAGE}/package.json`]: JSON.stringify({
      name: VUE_LANGUAGE_SERVER_PACKAGE,
      version,
    }),
  }
}

/** 托管安装根（新布局）里装好 server 的文件树。 */
function managedServerTree(version = '2.2.12', installRoot = GLOBAL_INSTALL) {
  return {
    [`${installRoot}/node_modules/.bin/${VUE_LANGUAGE_SERVER}`]: '',
    [`${installRoot}/node_modules/${VUE_LANGUAGE_SERVER_PACKAGE}/package.json`]: JSON.stringify({
      name: VUE_LANGUAGE_SERVER_PACKAGE,
      version,
    }),
  }
}

/** 旧安装根（`language-services/node_modules/.bin`）里装好 server 的文件树。 */
function legacyServerTree(version = '2.2.12') {
  return {
    [`${LEGACY_ROOT}/node_modules/.bin/${VUE_LANGUAGE_SERVER}`]: '',
    [`${LEGACY_ROOT}/node_modules/${VUE_LANGUAGE_SERVER_PACKAGE}/package.json`]: JSON.stringify({
      name: VUE_LANGUAGE_SERVER_PACKAGE,
      version,
    }),
  }
}

/** 一个真实安装布局的 TypeScript SDK 路径表（项目里）。 */
function projectTypeScriptTree(version = '5.9.3') {
  return {
    [`${ROOT}/node_modules/typescript/lib/typescript.js`]: 'module.exports = {}\n',
    [`${ROOT}/node_modules/typescript/package.json`]: JSON.stringify({ name: 'typescript', version }),
  }
}

/** 托管运行环境里的 TypeScript SDK 路径表。 */
function managedTypeScriptTree(version = '5.9.3') {
  return {
    [`${MANAGED_TS_ROOT}/lib/typescript.js`]: 'module.exports = {}\n',
    [`${MANAGED_TS_ROOT}/package.json`]: JSON.stringify({ name: 'typescript', version }),
  }
}

/** 合并若干路径表。 */
function treeOf(...parts) {
  return Object.assign({}, ...parts)
}

// ─────────────────────────── 能力位 / 文件语言 / 产物声明 ───────────────────────────

test('能力位声明 = 全部 11 位（Volar 真实能力 + declaration/implementation 定义回退 + rename）', () => {
  assert.deepEqual([...VUE_LANGUAGE_SERVICE_CAPABILITIES], [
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
  assert.equal(VUE_LANGUAGE_SERVICE_CAPABILITIES.includes('declaration'), true, '缺 declarationProvider 时按 definition 回退')
  assert.equal(VUE_LANGUAGE_SERVICE_CAPABILITIES.includes('rename'), true, 'Volar 握手支持 renameProvider')
})

test('runtime pin：与 TS 插件同一个 typescript@5.9.3 pin（精确版本 + 根包 sha256 + 体积）', () => {
  // 与 dsh-ide-lang-typescript 的 TYPESCRIPT_RUNTIME_PIN 逐字相同（票 08 守卫对账）。
  assert.deepEqual(TYPESCRIPT_RUNTIME_PIN, {
    package: 'typescript',
    version: '5.9.3',
    url: 'https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz',
    sha256: '10e108c9cf7d5f2879053dff18515fb405abf2ccef63eaaf017d9c571687a1d3',
    sizeBytes: 4377468,
  })
  assert.equal(TYPESCRIPT_RUNTIME_ID, 'typescript')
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
    license: 'Apache-2.0',
  })

  assert.deepEqual(VUE_INSTALL_PLAN, {
    kind: 'package',
    manager: 'npm',
    package: '@vue/language-server',
    version: '2.2.12',
    integrity: {
      url: 'https://registry.npmjs.org/@vue/language-server/-/language-server-2.2.12.tgz',
      sha256: 'd12e972aee1fdcdd7fac69c9b50599af624e09e08a2995da0d9959f2b66f84e3',
    },
    bin: 'vue-language-server',
    verification: 'root-sha256',
    license: 'MIT',
    // 票 09：上游 `volar-service-emmet@0.0.64` 的 GitHub git 传递依赖钉到 registry 精确版本
    // （GitHub git 受限网络里这条依赖会让 A6 必失败）。
    overrides: {
      packages: { '@emmetio/css-parser': '0.4.1' },
      reason: 'volar-service-emmet@0.0.64 pulls @emmetio/css-parser from a GitHub git shorthand',
    },
  })
})

test('★ npm overrides（票 09）：Volar 的 GitHub git 传递依赖钉到 registry 精确版本，理由必填', () => {
  const overrides = VUE_INSTALL_PLAN.overrides
  assert.ok(overrides !== undefined, 'Vue 安装声明必须带 overrides（否则 GitHub 受限网络装不上 Volar）')
  // 值必须是精确 registry 版本：拒绝 git: / ssh: / file: / URL / 范围（守卫与安装器都会校验）。
  assert.deepEqual(overrides.packages, { '@emmetio/css-parser': '0.4.1' })
  assert.match(overrides.packages['@emmetio/css-parser'], /^\d+\.\d+\.\d+$/u)
  assert.equal(typeof overrides.reason, 'string')
  assert.ok(overrides.reason.trim() !== '', '声明式豁免必须写非空理由（与 verification:manager 同一模式）')
  assert.match(overrides.reason, /volar-service-emmet/u, '理由要记录上游出处（为什么需要这个 override）')
  // 理由里要有「上游新版本已改用 registry 精确版本」这一类可审计出处。
  assert.match(overrides.reason, /GitHub git|shorthand/u)
})

test('定义形状：两件产物（server + 共享 runtime typescript），没有旧 installPlan', () => {
  const definition = makeHost({}).definition()
  assert.equal(definition.id, VUE_SERVICE_ID)
  assert.equal(definition.label, 'Vue SFC')
  assert.equal(definition.statusLabelKey, VUE_STATUS_LABEL_KEY)
  assert.deepEqual([...definition.languageIds], ['vue'])
  assert.equal(definition.installPlan, undefined, '有 artifacts 时不得再声明旧 installPlan')

  const artifacts = definition.artifacts ?? []
  assert.equal(artifacts.length, 2)
  const server = artifactOf(definition, 'server')
  assert.equal(server.role, 'server')
  assert.equal(server.labelKey, `${VUE_STATUS_LABEL_KEY}.artifact.server.label`)
  assert.equal(server.auto.kind, 'managed')
  assert.deepEqual(server.auto.install, VUE_INSTALL_PLAN)
  assert.equal(typeof server.inspect, 'function')

  const runtime = artifactOf(definition, TYPESCRIPT_RUNTIME_ID)
  assert.equal(runtime.role, 'runtime')
  assert.equal(runtime.labelKey, `${VUE_STATUS_LABEL_KEY}.artifact.typescript.label`)
  assert.equal(runtime.auto.kind, 'managed')
  assert.deepEqual(runtime.auto.install, TYPESCRIPT_RUNTIME_INSTALL_PLAN)
  assert.equal(typeof runtime.inspect, 'function')
  assert.equal(typeof definition.resolveServer, 'function')
  assert.equal(typeof definition.inspect, 'function')
  assert.equal(typeof definition.settingsFor, 'function')
})

test('版本门槛：只接受自托管 2.x；3.x/4.x/坏值都不行', () => {
  const table = [
    ['2.0.0', true],
    ['2.2.12', true],
    ['v2.2.12', true],
    ['3.0.0', false],
    ['3.3.14', false],
    ['4.0.0-alpha.0', false],
    ['1.8.27', false],
    ['not-a-version', false],
  ]
  for (const [version, wanted] of table) {
    assert.equal(isSupportedServerVersion(version), wanted, `${version} 的兼容性判错了`)
  }
  assert.equal(serverMajorOf('3.3.14'), 3)
  assert.equal(serverMajorOf('v2.2.12'), 2)
  assert.equal(serverMajorOf('garbage'), undefined)
})

// ─────────────────────────── 服务本体：自动只认托管 ───────────────────────────

test('候选表：托管根的新布局版本目录（新→旧）+ 旧安装根；不产生项目/PATH 候选', async () => {
  const older = managedServerTree('2.2.9', `${GLOBAL_ROOT}/vue/2.2.9`)
  const newer = managedServerTree('2.2.12', `${GLOBAL_ROOT}/vue/2.2.12`)
  const candidates = await managedServerCandidatesOf({
    home: HOME,
    platform: 'darwin',
    readDir: fakeFs(treeOf(older, newer, projectServerTree(), legacyServerTree())).readDir,
  })
  const commands = candidates.map((candidate) => candidate.command)
  const newerIndex = commands.indexOf(`${GLOBAL_ROOT}/vue/2.2.12/node_modules/.bin/${VUE_LANGUAGE_SERVER}`)
  const olderIndex = commands.indexOf(`${GLOBAL_ROOT}/vue/2.2.9/node_modules/.bin/${VUE_LANGUAGE_SERVER}`)
  const legacyIndex = commands.indexOf(`${LEGACY_ROOT}/node_modules/.bin/${VUE_LANGUAGE_SERVER}`)
  assert.ok(newerIndex >= 0 && olderIndex >= 0 && legacyIndex >= 0)
  assert.ok(newerIndex < olderIndex, '版本目录从新到旧')
  assert.ok(olderIndex < legacyIndex, '新布局在旧安装根之前')
  assert.equal(
    commands.some((command) => command.startsWith(`${ROOT}/node_modules`)),
    false,
    '自动模式不产生项目 node_modules 候选',
  )
  assert.equal(candidates.find((candidate) => candidate.command === `${LEGACY_ROOT}/node_modules/.bin/${VUE_LANGUAGE_SERVER}`)?.legacyRoot, true)

  // win32：每个来源先试 .cmd / .exe。
  assert.deepEqual(serverBinaryNamesOf('win32'), [
    `${VUE_LANGUAGE_SERVER}.cmd`,
    `${VUE_LANGUAGE_SERVER}.exe`,
    VUE_LANGUAGE_SERVER,
  ])
  assert.deepEqual(serverBinaryNamesOf('darwin'), [VUE_LANGUAGE_SERVER])
})

test('server inspect（自动）：托管新根优先；项目 node_modules / PATH 的假 server 一律不读', async () => {
  const tree = treeOf(
    managedServerTree(),
    projectServerTree('3.3.14'),
    projectTypeScriptTree(),
    { '/poison/bin/vue-language-server': '' },
  )
  const host = makeHost(tree)
  const definition = host.definition()
  const fact = await artifactOf(definition, 'server').inspect({
    root: ROOT,
    env: { PATH: `/poison/bin:${ROOT}/node_modules/.bin` },
  })
  assert.equal(fact.available, true)
  assert.equal(fact.source, 'managed')
  assert.equal(fact.path, `${GLOBAL_INSTALL}/node_modules/.bin/${VUE_LANGUAGE_SERVER}`)
  assert.equal(fact.version, '2.2.12')

  const spec = await definition.resolveServer({ root: ROOT, env: { PATH: `/poison/bin:${ROOT}/node_modules/.bin` } })
  assert.equal(spec.command, `${GLOBAL_INSTALL}/node_modules/.bin/${VUE_LANGUAGE_SERVER}`)
  assert.equal(spec.initializationOptions.typescript.tsdk, `${ROOT}/node_modules/typescript/lib`)
})

test('server inspect（自动）：旧安装根 language-services/ 仍识别为 managed，附 reason', async () => {
  const host = makeHost(treeOf(legacyServerTree(), projectTypeScriptTree()))
  const definition = host.definition()
  const fact = await artifactOf(definition, 'server').inspect({ root: ROOT, env: {} })
  assert.equal(fact.available, true)
  assert.equal(fact.source, 'managed')
  assert.equal(fact.path, `${LEGACY_ROOT}/node_modules/.bin/${VUE_LANGUAGE_SERVER}`)
  assert.match(fact.reason ?? '', /legacy install root/u)

  const resolution = await host.resolution({ root: ROOT, env: {} })
  assert.equal(resolution.server?.legacyRoot, true)
})

test('server inspect（自动）：没有托管就 missing —— 项目 node_modules / PATH 的 server 不能兜底', async () => {
  const tree = treeOf(projectServerTree(), projectTypeScriptTree(), { '/poison/bin/vue-language-server': '' })
  const host = makeHost(tree)
  const definition = host.definition()
  const fact = await artifactOf(definition, 'server').inspect({
    root: ROOT,
    env: { PATH: `/poison/bin:${ROOT}/node_modules/.bin` },
  })
  assert.equal(fact.available, false)
  assert.equal(fact.source, 'missing')
  assert.equal(fact.reason, MISSING_VUE_SERVER_REASON)
  assert.equal(await definition.resolveServer({ root: ROOT, env: { PATH: '/poison/bin' } }), undefined)
})

test('3.x：自动模式被跳过并继续找 2.x；只有 3.x 时给可读 incompatible', async () => {
  const global3 = managedServerTree('3.3.14', `${GLOBAL_ROOT}/vue/3.3.14`)
  const global2 = managedServerTree('2.2.12', `${GLOBAL_ROOT}/vue/2.2.12`)
  const env = { PATH: '/usr/bin' }

  // 3.x 与 2.x 都在托管根：2.x 赢（不让 3.x 挡住能用的）。
  const mixed = await locateManagedServer({
    home: HOME,
    platform: 'darwin',
    fs: fakeFs(treeOf(global3, global2)),
  })
  assert.equal(mixed.server?.version, '2.2.12')
  assert.equal(mixed.incompatible, undefined)

  // 只有 3.x：结论是 incompatible（不带 server），原因可读。
  const host = makeHost(treeOf(global3, projectTypeScriptTree()))
  const fact = await artifactOf(host.definition(), 'server').inspect({ root: ROOT, env })
  assert.equal(fact.available, false)
  assert.equal(fact.source, 'missing')
  assert.match(fact.reason ?? '', /3\.3\.14/u)
  assert.match(fact.reason ?? '', /tsserver\/request/u)
  assert.match(fact.reason ?? '', /managed language-servers directory/iu)
  const inspection = await host.inspect({ root: ROOT, env })
  assert.equal(inspection.available, false)
  assert.match(inspection.reason ?? '', /tsserver\/request/u)
  assert.equal(await host.definition().resolveServer({ root: ROOT, env }), undefined)
})

// ─────────────────────────── 服务本体：手动零校验 ───────────────────────────

test('server inspect（手动）：配置路径原样使用（不校验存在性/版本，3.x 也不拦）', async () => {
  const tree = treeOf(managedServerTree(), projectTypeScriptTree())
  const settings = settingsPortOf({
    artifacts: {
      server: { mode: { value: 'manual', source: 'global' }, path: { value: '/nowhere/custom-vue', source: 'global' } },
    },
  })
  const host = makeHost(tree, { settings })
  const definition = host.definition()
  const fact = await artifactOf(definition, 'server').inspect({ root: ROOT, env: {} })
  assert.equal(fact.available, true, '手动路径不校验：不存在也算"用户给了"')
  assert.equal(fact.source, 'configured')
  assert.equal(fact.path, '/nowhere/custom-vue')
  assert.equal(fact.version, undefined)

  const spec = await definition.resolveServer({ root: ROOT, env: {} })
  assert.equal(spec.command, '/nowhere/custom-vue', '手动路径原样透传（不展开 .bin / 包目录）')

  // 手动填一个 3.x 路径：不做版本门槛（spec §5.2 责任自负），命令照样透传。
  const manual3 = makeHost(tree, {
    settings: settingsPortOf({
      artifacts: {
        server: { mode: { value: 'manual', source: 'global' }, path: { value: '/opt/vue3/bin/vue-language-server', source: 'global' } },
      },
    }),
  })
  const spec3 = await manual3.definition().resolveServer({ root: ROOT, env: {} })
  assert.equal(spec3.command, '/opt/vue3/bin/vue-language-server')

  // 手动行没填路径 = 该件不可用（不回退自动、不偷偷用托管那份）。
  const empty = makeHost(tree, {
    settings: settingsPortOf({
      artifacts: { server: { mode: { value: 'manual', source: 'global' }, path: { value: ' ', source: 'global' } } },
    }),
  })
  const emptyFact = await artifactOf(empty.definition(), 'server').inspect({ root: ROOT, env: {} })
  assert.equal(emptyFact.available, false)
  assert.match(emptyFact.reason ?? '', /vue\.server\.path/u)
})

// ─────────────────────────── TypeScript SDK：项目优先 / 托管兜底 ───────────────────────────

test('typescript inspect（自动）：项目 node_modules/typescript 优先（source project，不触发托管下载）', async () => {
  const tree = treeOf(managedServerTree(), projectTypeScriptTree('5.9.3'), managedTypeScriptTree('6.0.3'))
  const host = makeHost(tree)
  const definition = host.definition()
  const fact = await artifactOf(definition, TYPESCRIPT_RUNTIME_ID).inspect({ root: ROOT, env: {} })
  assert.equal(fact.available, true)
  assert.equal(fact.source, 'project', '自动执行器据此跳过托管下载')
  assert.equal(fact.path, `${ROOT}/node_modules/typescript/lib`)
  assert.equal(fact.version, '5.9.3')

  const spec = await definition.resolveServer({ root: ROOT, env: {} })
  assert.equal(spec.initializationOptions.typescript.tsdk, `${ROOT}/node_modules/typescript/lib`)
})

test('typescript inspect（自动）：没有项目自带 → 托管 runtimes/typescript/<pin>/（source managed）', async () => {
  const tree = treeOf(managedServerTree(), managedTypeScriptTree())
  const host = makeHost(tree)
  const definition = host.definition()
  const fact = await artifactOf(definition, TYPESCRIPT_RUNTIME_ID).inspect({ root: ROOT, env: {} })
  assert.equal(fact.available, true)
  assert.equal(fact.source, 'managed')
  assert.equal(fact.path, `${MANAGED_TS_ROOT}/lib`)
  assert.equal(fact.version, '5.9.3')
  assert.equal(managedTypeScriptSdkRootOf(HOME), MANAGED_TS_ROOT, '托管落位与核心 runtime 槽位一致')

  const spec = await definition.resolveServer({ root: ROOT, env: {} })
  assert.equal(spec.initializationOptions.typescript.tsdk, `${MANAGED_TS_ROOT}/lib`)
})

test('typescript inspect（自动）：两处都没有 → missing（原因可读，指向项目与托管两处）', async () => {
  const host = makeHost(treeOf(managedServerTree()))
  const definition = host.definition()
  const fact = await artifactOf(definition, TYPESCRIPT_RUNTIME_ID).inspect({ root: ROOT, env: {} })
  assert.equal(fact.available, false)
  assert.equal(fact.source, 'missing')
  assert.match(fact.reason ?? '', new RegExp(`${ROOT}/node_modules/typescript`, 'u'))
  assert.match(fact.reason ?? '', /runtimes\/typescript\/5\.9\.3/u)
  assert.match(fact.reason ?? '', /Volar loads `typescript\/lib`/u)
  // 不再是一句永久的「缺 tsdk」：inspect 也给出缺失原因与安装 hint。
  const inspection = await host.inspect({ root: ROOT, env: {} })
  assert.equal(inspection.available, false)
  assert.equal(inspection.hint, MISSING_TYPESCRIPT_HINT)
  assert.ok((inspection.reason ?? '').startsWith(MISSING_TYPESCRIPT_REASON))
  assert.match(inspection.reason ?? '', /found vue-language-server@2\.2\.12/u)
})

test('typescript inspect（手动）：三种写法归一成 tsdk、零校验、原样交付', async () => {
  const tree = treeOf(managedServerTree())
  /** 造一个手动 runtime 设置。 */
  const manualHostOf = (configuredPath) =>
    makeHost(tree, {
      settings: settingsPortOf({
        artifacts: {
          [TYPESCRIPT_RUNTIME_ID]: { mode: { value: 'manual', source: 'global' }, path: { value: configuredPath, source: 'global' } },
        },
      }),
    })

  const table = [
    ['/custom/sdk', '/custom/sdk/lib'],
    ['/custom/sdk/lib', '/custom/sdk/lib'],
    ['/custom/sdk/lib/tsserver.js', '/custom/sdk/lib'],
  ]
  for (const [configured, wanted] of table) {
    const host = manualHostOf(configured)
    const fact = await artifactOf(host.definition(), TYPESCRIPT_RUNTIME_ID).inspect({ root: ROOT, env: {} })
    assert.equal(fact.available, true, `${configured} 应被接受（零校验）`)
    assert.equal(fact.source, 'configured')
    assert.equal(fact.path, wanted)
    const spec = await host.definition().resolveServer({ root: ROOT, env: {} })
    assert.equal(spec.initializationOptions.typescript.tsdk, wanted, `${configured} 的交付形态`)
  }

  // 路径不存在：照样可用（不校验）。
  const unvalidated = await artifactOf(manualHostOf('/definitely/not/here').definition(), TYPESCRIPT_RUNTIME_ID).inspect({
    root: ROOT,
    env: {},
  })
  assert.equal(unvalidated.available, true)
  assert.equal(unvalidated.path, '/definitely/not/here/lib')

  // 手动行没填 = 不可用（不回退自动）。
  const empty = makeHost(tree, {
    settings: settingsPortOf({
      artifacts: { [TYPESCRIPT_RUNTIME_ID]: { mode: { value: 'manual', source: 'global' }, path: { value: '', source: 'global' } } },
    }),
  })
  const emptyFact = await artifactOf(empty.definition(), TYPESCRIPT_RUNTIME_ID).inspect({ root: ROOT, env: {} })
  assert.equal(emptyFact.available, false)
  assert.match(emptyFact.reason ?? '', /vue\.typescript\.path/u)
})

// ─────────────────────────── resolveServer / inspect / settingsFor ───────────────────────────

test('resolveServer：argv --stdio、tsdk initializationOptions、hybridMode off、PATH env', async () => {
  const tree = treeOf(managedServerTree(), projectTypeScriptTree())
  const host = makeHost(tree)
  const spec = await host.definition().resolveServer({ root: ROOT, env: { PATH: '/toolchain/bin:/usr/bin', VIRTUAL_ENV: '/x' } })
  assert.ok(spec !== undefined)
  assert.equal(spec.command, `${GLOBAL_INSTALL}/node_modules/.bin/${VUE_LANGUAGE_SERVER}`)
  assert.deepEqual([...spec.args], ['--stdio'])
  assert.deepEqual(spec.initializationOptions, {
    typescript: { tsdk: `${ROOT}/node_modules/typescript/lib` },
    vue: { hybridMode: false },
  })
  // spawn env 只带 PATH（TS 走显式 tsdk，不靠 PATH）。
  assert.deepEqual(spec.env, { PATH: '/toolchain/bin:/usr/bin' })

  // 没有工作区根（设置页检测）：项目 TS 不可用，退化到托管运行环境。
  const globalHost = makeHost(treeOf(managedServerTree(), managedTypeScriptTree()))
  const globalSpec = await globalHost.definition().resolveServer({ root: '', env: {} })
  assert.equal(globalSpec?.command, `${GLOBAL_INSTALL}/node_modules/.bin/${VUE_LANGUAGE_SERVER}`)
  assert.deepEqual(globalSpec?.initializationOptions, {
    typescript: { tsdk: `${MANAGED_TS_ROOT}/lib` },
    vue: { hybridMode: false },
  })
})

test('inspect：聚合两件产物（可用 / 缺 server / 3.x / 缺 TypeScript / 手动）', async () => {
  const tree = treeOf(
    managedServerTree(),
    projectTypeScriptTree(),
    { [`${ROOT}/tsconfig.json`]: JSON.stringify({ compilerOptions: { strict: true }, vueCompilerOptions: { target: 3 } }) },
  )
  const context = { root: ROOT, env: { PATH: '/usr/bin' } }

  const available = await makeHost(tree).inspect(context)
  assert.equal(available.available, true)
  assert.equal(available.version, '2.2.12')
  assert.equal(available.source, 'managed')
  assert.match(available.hint, /TypeScript 5\.9\.3 \(project\)/u)
  assert.match(available.hint, /project config: \/work\/app\/tsconfig\.json/u)
  assert.match(available.hint, /vueCompilerOptions=target/u)

  // 缺 server：可读原因 + 安装 hint。
  const missing = await makeHost(projectTypeScriptTree()).inspect(context)
  assert.equal(missing.available, false)
  assert.equal(missing.reason, MISSING_VUE_SERVER_REASON)
  assert.equal(missing.hint, MISSING_VUE_SERVER_HINT)

  // 缺 TypeScript：server 在也不可用（Volar 的 initialize 会抛）。
  const noTs = await makeHost(managedServerTree()).inspect(context)
  assert.equal(noTs.available, false)
  assert.ok((noTs.reason ?? '').startsWith(MISSING_TYPESCRIPT_REASON))
  assert.equal(noTs.version, '2.2.12')
  assert.equal(noTs.hint, MISSING_TYPESCRIPT_HINT)
  assert.equal(await makeHost(managedServerTree()).definition().resolveServer(context), undefined)

  // 手动两件都填：不校验、可用、来源 configured。
  const manual = makeHost(tree, {
    settings: settingsPortOf({
      artifacts: {
        server: { mode: { value: 'manual', source: 'global' }, path: { value: '/manual/vue', source: 'global' } },
        [TYPESCRIPT_RUNTIME_ID]: { mode: { value: 'manual', source: 'global' }, path: { value: '/manual/sdk/lib', source: 'global' } },
      },
    }),
  })
  const manualInspection = await manual.inspect(context)
  assert.equal(manualInspection.available, true)
  assert.equal(manualInspection.source, 'configured')
  assert.match(manualInspection.hint, /TypeScript \(configured\) at \/manual\/sdk\/lib/u)
})

test('设置端口降级：旧宿主没有 artifact() → 按 builtin（auto / 空路径）工作；读失败也降级', async () => {
  const tree = treeOf(managedServerTree(), projectTypeScriptTree())
  const host = makeHost(tree, { settings: settingsPortOf({ withArtifact: false }) })
  assert.ok((await host.resolveServer({ root: ROOT, env: {} })) !== undefined, '旧宿主没有 artifact() 时应按 auto 默认继续')
  assert.deepEqual((await host.artifactSettings(ROOT)).server, BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS)

  const failing = makeHost(tree, {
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

test('settingsFor：返回 typescript 段的 tsdk/tsconfig 事实（Volar 自己读项目配置）', async () => {
  const tree = treeOf(
    managedServerTree(),
    projectTypeScriptTree(),
    { [`${ROOT}/tsconfig.json`]: '{\n  // 注释\n  "compilerOptions": { "strict": true, },\n}\n' },
  )
  const host = makeHost(tree)
  const settings = await host.definition().settingsFor?.(ROOT, {})
  assert.deepEqual(settings, {
    typescript: {
      tsdk: `${ROOT}/node_modules/typescript/lib`,
      tsdkVersion: '5.9.3',
      tsdkSource: 'project',
      tsconfigPath: `${ROOT}/tsconfig.json`,
    },
  })
  // 缺 TS：空对象（不伪造 section）。
  assert.deepEqual(await makeHost(managedServerTree()).definition().settingsFor?.(ROOT, {}), {})
})

test('项目配置事实：tsconfig（含注释/尾逗号/extends/vueCompilerOptions）与 jsconfig 兜底', async () => {
  const parsed = parseJsonConfig(`{
    // 官方 tsconfig 允许注释
    "extends": "@vue/tsconfig/tsconfig.dom.json", /* 还有块注释 */
    "compilerOptions": { "paths": { "@/*": ["./src/*"] } },
    "vueCompilerOptions": { "target": 3, "plugins": ["@vue/language-plugin-pug"] },
  }`)
  assert.ok(parsed !== undefined)
  assert.equal(parsed.extends, '@vue/tsconfig/tsconfig.dom.json')
  assert.deepEqual(parsed.vueCompilerOptions, { target: 3, plugins: ['@vue/language-plugin-pug'] })
  // 字符串里的 // 不能被当成注释吃掉（URL / glob）。
  const urls = parseJsonConfig('{ "x": "https://example.com/a//b", "y": "src/*.vue" }')
  assert.deepEqual(urls, { x: 'https://example.com/a//b', y: 'src/*.vue' })
  assert.equal(parseJsonConfig('{ nope }'), undefined)

  const facts = await projectConfigFactsOf('/work', fakeFs({
    '/work/tsconfig.json': '{"extends":"./base.json","vueCompilerOptions":{"target":3}}',
    '/work/jsconfig.json': '{}',
  }))
  assert.deepEqual(facts, {
    tsconfigPath: '/work/tsconfig.json',
    vueCompilerOptionsKeys: ['target'],
    extendsValue: './base.json',
  })
  const js = await projectConfigFactsOf('/work', fakeFs({ '/work/jsconfig.json': '{"compilerOptions":{}}' }))
  assert.deepEqual(js, { jsconfigPath: '/work/jsconfig.json' })
  assert.deepEqual(await projectConfigFactsOf('/work', fakeFs({})), {})
})

test('纯函数：托管落位 / 手动 tsdk 归一 / 全局根 / 版本读取', async () => {
  assert.deepEqual(globalLanguageServersRoots(HOME), [
    `${HOME}/.dsh/dshIDE/language-servers`,
    `${HOME}/.dsh/dshIDE/language-services`,
  ])
  assert.equal(managedTypeScriptSdkRootOf(''), '', '空主目录不产生 /.dsh 根')
  assert.equal(managedTypeScriptSdkRootOf(HOME), MANAGED_TS_ROOT)
  assert.equal(typeScriptTsdkOfConfiguredPath('/x/sdk'), '/x/sdk/lib')
  assert.equal(typeScriptTsdkOfConfiguredPath('/x/sdk/lib/'), '/x/sdk/lib')
  assert.equal(typeScriptTsdkOfConfiguredPath('/x/sdk/lib/tsserver.js'), '/x/sdk/lib')
  assert.equal(typeScriptTsdkOfConfiguredPath('   '), undefined)

  const tree = projectServerTree('2.2.12')
  assert.equal(await serverVersionOf(`${ROOT}/node_modules/.bin/${VUE_LANGUAGE_SERVER}`, fakeFs(tree)), '2.2.12')
  assert.ok(packageRootCandidatesOf(`${ROOT}/node_modules/.bin/${VUE_LANGUAGE_SERVER}`).includes(
    `${ROOT}/node_modules/${VUE_LANGUAGE_SERVER_PACKAGE}`,
  ))

  // locateTypeScriptSdk：项目优先 → 托管兜底。
  const both = fakeFs(treeOf(projectTypeScriptTree(), managedTypeScriptTree('6.0.3')))
  assert.equal((await locateTypeScriptSdk({ root: ROOT, home: HOME, fs: both })).source, 'project')
  const managedOnly = fakeFs(managedTypeScriptTree())
  assert.equal((await locateTypeScriptSdk({ root: '', home: HOME, fs: managedOnly })).tsdk, `${MANAGED_TS_ROOT}/lib`)
})

test('真实 fs 的 nodeProbeFs 能读本机文件（不是空壳实现）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tax04-fs-'))
  try {
    const { nodeProbeFs } = await import(`${lib}language-service/definition.js`)
    const fs = nodeProbeFs()
    assert.equal(await fs.exists(root), true)
    assert.equal(await fs.exists(join(root, 'nope')), false)
    assert.equal((await fs.stat(root))?.type, 'directory')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ───────────────────────── IDE 域（IDE 配置票 03） ─────────────────────────

test('IDE 域：Vue 语言服务定义声明 Vue 域（节内 order 10）', () => {
  const definition = new VueLanguageServiceHost().definition()
  assert.deepEqual(definition.domain, { id: 'vue', order: 40, label: 'domain.vue', description: 'domain.vue.description' })
  assert.equal(definition.sectionOrder, 10)
})

test('共享设置：Vue 的 TypeScript SDK 是只读依赖引用，主域是 TypeScript / JavaScript', () => {
  // spec「共享设置」：Node 运行时与 TypeScript SDK 的主域是 TypeScript / JavaScript；
  // Vue 域只显示只读依赖行 + 去主域配置的链接，不复制可编辑控件。
  const definition = new VueLanguageServiceHost().definition()
  const typescript = definition.artifacts.find((artifact) => artifact.id === TYPESCRIPT_RUNTIME_ID)
  assert.notEqual(typescript, undefined, 'Vue 定义应声明 TypeScript SDK 运行环境产物')
  assert.equal(typescript.role, 'runtime')
  assert.deepEqual(
    typescript.shared,
    {
      domain: { id: 'typescript', order: 20, label: 'domain.typescript', description: 'domain.typescript.description' },
      serviceId: 'typescript',
    },
    'TypeScript SDK 的主域必须是 TypeScript / JavaScript（域声明与 runtime-node / lang-typescript 逐字一致）',
  )
  // 服务本体不可共享。
  const server = definition.artifacts.find((artifact) => artifact.role === 'server')
  assert.equal(Object.hasOwn(server, 'shared'), false, '服务本体不属于任何共享设置')
})
test('IDE 域：Vue 语言服务定义声明 Vue 域（节内 order 10）', () => {
  const definition = new VueLanguageServiceHost().definition()
  assert.deepEqual(definition.domain, { id: 'vue', order: 40, label: 'domain.vue', description: 'domain.vue.description' })
  assert.equal(definition.sectionOrder, 10)
})
