/**
 * 真实首用自动安装验收 worker（被 `test/real-auto-install.test.mjs` 以独立进程启动）。
 *
 * 每个进程只用**一个**语言包 + 一个全新临时 `DSH_IDE_HOME` + 一个临时工作区，装配与
 * 生产 `src/index.ts` 相同的宿主组件：
 *   LanguagePlatform + attachLspEngine(autoInstall → AutoInstallOrchestrator.ensure)
 *   → ArtifactEndpoint（缺省真实 installer / 真实网络 / 真实 npm、tar）
 *   → AutoInstallPreference（默认开启）+ ServerStatusEndpoint（/servers installing 行）
 *
 * 第一次 `platform.requestFeature` 必须自己触发自动安装、等安装完成、重新
 * resolveServer、spawn 真实语言服务器并完成 initialize；worker 不手工调用 installer。
 *
 * 用法：node real-auto-install-worker.mjs <java|python|typescript|vue>
 * env：DSH_IDE_HOME（全新临时 IDE 数据根）、AUTO_INSTALL_WORKSPACE（临时工作区）、
 *      AUTO_INSTALL_RESULT（结果 JSON 落盘路径，可选）、AUTO_INSTALL_DEADLINE_MS。
 */
import assert from 'node:assert/strict'
import { access, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const LANGUAGE = process.argv[2]
const IDE_HOME = process.env.DSH_IDE_HOME ?? ''
const WORKSPACE = process.env.AUTO_INSTALL_WORKSPACE ?? ''
const RESULT_PATH = process.argv[3] ?? process.env.AUTO_INSTALL_RESULT ?? ''
const DEADLINE_MS = Number(process.env.AUTO_INSTALL_DEADLINE_MS ?? 1_140_000)

const HOST_LIB = new URL('../../lib/', import.meta.url)
const LANG_LIB = new URL(`../../../../languages/dsh-ide-lang-${LANGUAGE}/lib/`, import.meta.url)

const startedAt = Date.now()
const evidence = {
  language: LANGUAGE,
  startedAt: new Date(startedAt).toISOString(),
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  ideHome: IDE_HOME,
  workspace: WORKSPACE,
  stages: [],
  registry: [],
  launch: undefined,
}

function log(...parts) {
  process.stdout.write(
    `[auto-install][${LANGUAGE}][+${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${parts.join(' ')}\n`,
  )
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function stage(name, detail) {
  evidence.stages.push({ name, atMs: Date.now() - startedAt, ...(detail === undefined ? {} : { detail }) })
  log('stage', name, ...(detail === undefined ? [] : [typeof detail === 'string' ? detail : JSON.stringify(detail)]))
}

function positionOf(text, needle, offset = 0) {
  const index = text.indexOf(needle)
  if (index === -1) throw new Error(`fixture is missing "${needle}"`)
  const before = text.slice(0, index + offset).split('\n')
  return { line: before.length - 1, character: before[before.length - 1].length }
}

// ─────────────────────────────── 固定 pin  oracle（与各语言清单独立对账） ───────────────────────────────

const EXPECTED = {
  java: [
    {
      scope: 'runtime',
      ownerId: 'jdk',
      version: '21.0.13.1+2',
      sha256: '48067f2b7c958ed104a9d8a5749be7d25220b0a356b4d2d1bcfaab3e16ad0b14',
      package: null,
      bin: null,
      sourceUrls: [
        'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_aarch64_mac_hotspot_21.0.13.1_2.tar.gz',
        'https://mirrors.nju.edu.cn/adoptium/21/jdk/aarch64/mac/OpenJDK21U-jdk_aarch64_mac_hotspot_21.0.13.1_2.tar.gz',
      ],
    },
    {
      scope: 'server',
      ownerId: 'java',
      version: '1.54.0-202511200503',
      sha256: 'e0a31329eb402cc2f8f754983f4f06e0b96d588fdd476e134ce85582a42aba1c',
      package: null,
      bin: null,
      sourceUrls: [
        'https://download.eclipse.org/jdtls/snapshots/jdt-language-server-1.54.0-202511200503.tar.gz',
      ],
    },
  ],
  python: [
    {
      scope: 'server',
      ownerId: 'python',
      version: '1.1.414',
      sha256: 'bf5f473f6167c0d14175492c3263d783b4489a6956e1c06c18e15228e3a3fa42',
      package: 'pyright',
      bin: 'pyright-langserver',
      sourceUrls: ['https://registry.npmjs.org/pyright/-/pyright-1.1.414.tgz'],
    },
  ],
  typescript: [
    {
      scope: 'runtime',
      ownerId: 'typescript',
      version: '5.9.3',
      sha256: '10e108c9cf7d5f2879053dff18515fb405abf2ccef63eaaf017d9c571687a1d3',
      package: 'typescript',
      bin: 'tsc',
      sourceUrls: ['https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz'],
    },
    {
      scope: 'server',
      ownerId: 'typescript',
      version: '6.1.0',
      sha256: '7e32f3958f4ce9f6e5d7169dd091602456896d2768a62a32b5abc62ea51767b0',
      package: 'typescript-language-server',
      bin: 'typescript-language-server',
      sourceUrls: ['https://registry.npmjs.org/typescript-language-server/-/typescript-language-server-6.1.0.tgz'],
    },
  ],
  vue: [
    {
      scope: 'runtime',
      ownerId: 'typescript',
      version: '5.9.3',
      sha256: '10e108c9cf7d5f2879053dff18515fb405abf2ccef63eaaf017d9c571687a1d3',
      package: 'typescript',
      bin: 'tsc',
      sourceUrls: ['https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz'],
    },
    {
      scope: 'server',
      ownerId: 'vue',
      version: '2.2.12',
      sha256: 'd12e972aee1fdcdd7fac69c9b50599af624e09e08a2995da0d9959f2b66f84e3',
      package: '@vue/language-server',
      bin: 'vue-language-server',
      sourceUrls: ['https://registry.npmjs.org/@vue/language-server/-/language-server-2.2.12.tgz'],
    },
  ],
}

// ─────────────────────────────── 各语言最小真实工作区与首用请求 ───────────────────────────────

const TSCONFIG_TS = JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      strict: true,
      noEmit: true,
      skipLibCheck: true,
    },
    include: ['src/**/*.ts'],
  },
  null,
  2,
)

const TSCONFIG_VUE = JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      jsx: 'preserve',
    },
    include: ['src/**/*.ts', 'src/**/*.vue'],
  },
  null,
  2,
)

const APP_SOURCE = `package demo;

public class App {
    private static int add(int a, int b) {
        return a + b;
    }

    public static void main(String[] args) {
        int sum = add(1, 2);
        int doubled = Util.doubleValue(3);
        String broken = sum;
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

const PY_FILES = {
  'pyrightconfig.json': JSON.stringify(
    {
      include: ['**/*.py'],
      exclude: ['venv'],
      venvPath: '.',
      venv: 'venv',
      pythonVersion: '3.11',
      typeCheckingMode: 'strict',
    },
    null,
    2,
  ),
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
  'venv/lib/python3.11/site-packages/stubless/__init__.py': 'thing = 1\n',
}

const MATH_TS = `export interface Point {
  x: number
  y: number
}

export function add(a: number, b: number): number {
  return a + b
}
`

const MAIN_TS = `import { add } from './lib/math'
import type { Point } from './lib/math'

export function greet(name: string): string {
  return \`hi \${name}\`
}

const p: Point = { x: 1, y: 2 }
const total: number = add(1, 2)
const broken: number = 'not a number'
export { total, broken, p }
`

const HELPER_TS = `export interface User {
  name: string
  age: number
}

export function greet(user: User): string {
  return 'Hello ' + user.name
}
`

const APP_VUE = `<script setup lang="ts">
import { greet, type User } from './helper'

const user: User = { name: 'Ada', age: 36 }
const broken: number = 'not a number'
const message = greet(user)
</script>

<template>
  <div>{{ message }}</div>
  <p>{{ user.age.toUpperCase() }}</p>
</template>
`

const FIXTURES = {
  java: {
    'src/main/java/demo/App.java': APP_SOURCE,
    'src/main/java/demo/Util.java': UTIL_SOURCE,
  },
  python: PY_FILES,
  typescript: {
    'tsconfig.json': TSCONFIG_TS,
    'src/lib/math.ts': MATH_TS,
    'src/main.ts': MAIN_TS,
  },
  vue: {
    'tsconfig.json': TSCONFIG_VUE,
    'src/helper.ts': HELPER_TS,
    'src/App.vue': APP_VUE,
  },
}

const CLI = {
  java: {
    providerId: 'java#jdtls',
    languageId: 'java',
    feature: 'definition',
    file: 'src/main/java/demo/App.java',
    fixture: APP_SOURCE,
    needle: 'add(1, 2)',
    offset: 1,
    expectInstallingArtifacts: ['jdk', 'server'],
    accept(result, payload) {
      const line = APP_SOURCE.split('\n').findIndex((text) => text.includes('private static int add'))
      return (
        Array.isArray(payload) &&
        payload.some((location) => location.uri === 'src/main/java/demo/App.java' && location.range.start.line === line)
      )
    },
  },
  python: {
    providerId: 'python#pyright',
    languageId: 'python',
    feature: 'hover',
    file: 'main.py',
    fixture: PY_FILES['main.py'],
    needle: 'add(1, 2)',
    offset: 1,
    expectInstallingArtifacts: ['server'],
    accept(_result, payload) {
      const text = JSON.stringify(payload)
      return payload !== null && /add/u.test(text) && /int/u.test(text)
    },
  },
  typescript: {
    providerId: 'typescript#language-server',
    languageId: 'typescript',
    feature: 'definition',
    file: 'src/main.ts',
    fixture: MAIN_TS,
    needle: 'add(1, 2)',
    offset: 1,
    expectInstallingArtifacts: ['typescript', 'server'],
    accept(_result, payload) {
      return Array.isArray(payload) && payload.some((location) => location.uri === 'src/lib/math.ts')
    },
  },
  vue: {
    providerId: 'vue#language-server',
    languageId: 'vue',
    feature: 'definition',
    file: 'src/App.vue',
    fixture: APP_VUE,
    needle: 'greet(user)',
    offset: 1,
    expectInstallingArtifacts: ['typescript', 'server'],
    accept(_result, payload) {
      return Array.isArray(payload) && payload.some((location) => location.uri === 'src/helper.ts')
    },
  },
}

// ─────────────────────────────── 清理登记 ───────────────────────────────

let engineRef
let orchestratorRef
let registrationRef
let platformRef
let pollerRef
let stopPolling = false

async function cleanup() {
  stopPolling = true
  if (pollerRef !== undefined) {
    await pollerRef.catch(() => undefined)
    pollerRef = undefined
  }
  if (engineRef !== undefined) {
    await engineRef.disposeAll().catch((error) => log('warn', 'engine cleanup failed', String(error)))
    engineRef = undefined
  }
  if (registrationRef !== undefined) {
    try {
      registrationRef.dispose()
    } catch (error) {
      log('warn', 'registration cleanup failed', String(error))
    }
    registrationRef = undefined
  }
  if (platformRef !== undefined) {
    try {
      platformRef.dispose()
    } catch (error) {
      log('warn', 'platform cleanup failed', String(error))
    }
    platformRef = undefined
  }
}

async function writeResult(result) {
  if (RESULT_PATH === '') return
  await mkdir(dirname(RESULT_PATH), { recursive: true })
  await writeFile(RESULT_PATH, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
}

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function verifyExpectedRegistry(entries) {
  for (const expected of EXPECTED[LANGUAGE]) {
    const matches = entries.filter(
      (entry) =>
        entry.scope === expected.scope &&
        entry.ownerId === expected.ownerId &&
        entry.version === expected.version &&
        entry.ok === true,
    )
    assert.ok(
      matches.length > 0,
      `registry.json lacks ok record ${expected.scope}/${expected.ownerId}@${expected.version}; entries=${JSON.stringify(entries)}`,
    )
    const record = matches.at(-1)
    assert.equal(record.sha256, expected.sha256, `sha256 mismatch for ${expected.scope}/${expected.ownerId}`)
    assert.ok(
      expected.sourceUrls.includes(record.source),
      `unexpected source for ${expected.scope}/${expected.ownerId}: ${record.source}`,
    )
    evidence.registry.push({
      scope: record.scope,
      ownerId: record.ownerId,
      version: record.version,
      sha256: record.sha256,
      source: record.source,
      ok: record.ok,
    })
  }
  assert.ok(
    entries.every((entry) => entry.ok === true),
    `registry.json contains failed install records: ${JSON.stringify(entries.filter((entry) => entry.ok !== true))}`,
  )
  const expectedRuntime = EXPECTED[LANGUAGE].find((entry) => entry.scope === 'runtime')
  const expectedServer = EXPECTED[LANGUAGE].find((entry) => entry.scope === 'server')
  if (expectedRuntime !== undefined && expectedServer !== undefined) {
    const runtimeIndex = entries.findIndex(
      (entry) =>
        entry.scope === 'runtime' && entry.ownerId === expectedRuntime.ownerId && entry.version === expectedRuntime.version,
    )
    const serverIndex = entries.findIndex(
      (entry) =>
        entry.scope === 'server' && entry.ownerId === expectedServer.ownerId && entry.version === expectedServer.version,
    )
    assert.ok(runtimeIndex !== -1 && serverIndex !== -1, 'both runtime and server records should exist')
    assert.ok(runtimeIndex < serverIndex, 'runtime artifact must be recorded before server artifact')
  }
}

async function verifyDiskArtifacts() {
  for (const expected of EXPECTED[LANGUAGE]) {
    const versionDir =
      expected.scope === 'runtime'
        ? join(IDE_HOME, 'runtimes', expected.ownerId, expected.version)
        : join(IDE_HOME, 'language-servers', expected.ownerId, expected.version)
    assert.ok(await exists(versionDir), `missing installed version dir ${versionDir}`)

    if (expected.scope === 'runtime') {
      const receiptPath = join(versionDir, 'runtime.json')
      const receipt = JSON.parse(await readFile(receiptPath, 'utf8'))
      assert.equal(receipt.artifactId, expected.ownerId)
      assert.equal(receipt.version, expected.version)
      assert.equal(receipt.sha256, expected.sha256)
      assert.equal(typeof receipt.at, 'number')
      if (expected.package !== null) {
        assert.equal(receipt.manager, 'npm')
        assert.equal(receipt.package, expected.package)
      }
      evidence.stages.push({ name: `receipt:${expected.ownerId}`, receipt })
    }

    if (expected.package !== null) {
      const packageJsonPath = join(versionDir, 'node_modules', expected.package, 'package.json')
      const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8'))
      assert.equal(packageJson.version, expected.version, `${expected.package} installed version mismatch`)
      const binPath = join(versionDir, 'node_modules', '.bin', expected.bin)
      assert.ok(await exists(binPath), `missing installed bin ${binPath}`)
      log('verified package', `${expected.package}@${expected.version}`, 'bin', binPath)
    }

    if (LANGUAGE === 'java' && expected.scope === 'runtime') {
      const candidates = [join(versionDir, 'bin', 'java'), join(versionDir, 'Contents', 'Home', 'bin', 'java')]
      let found = false
      for (const candidate of candidates) {
        if (await exists(candidate)) {
          found = true
          log('verified jdk java executable', candidate)
          break
        }
      }
      assert.ok(found, `managed JDK has no bin/java under ${versionDir}`)
    }

    if (LANGUAGE === 'java' && expected.scope === 'server') {
      const pluginsDir = join(versionDir, 'plugins')
      const plugins = await readdir(pluginsDir)
      const launcher = plugins.find((name) => /^org\.eclipse\.equinox\.launcher_.+\.jar$/u.test(name))
      assert.ok(launcher !== undefined, `jdtls plugins dir has no equinox launcher: ${plugins.slice(0, 10).join(', ')}`)
      let configFound = false
      for (const name of ['config_mac_arm64', 'config_mac', 'config_mac_arm', 'config_linux', 'config_win']) {
        if (await exists(join(versionDir, name))) {
          configFound = true
          break
        }
      }
      assert.ok(configFound, `jdtls version dir has no config_* directory under ${versionDir}`)
      log('verified jdtls launcher', launcher)
    }
  }

  if (LANGUAGE === 'typescript') {
    const tsserver = join(IDE_HOME, 'runtimes', 'typescript', '5.9.3', 'node_modules', 'typescript', 'lib', 'tsserver.js')
    assert.ok(await exists(tsserver), `managed TypeScript SDK missing lib/tsserver.js at ${tsserver}`)
  }
}

async function run() {
  assert.ok(['java', 'python', 'typescript', 'vue'].includes(LANGUAGE), `unknown language "${LANGUAGE}"`)
  assert.ok(IDE_HOME !== '', 'DSH_IDE_HOME must be a fresh isolated temp dir')
  assert.ok(WORKSPACE !== '', 'AUTO_INSTALL_WORKSPACE must be set')
  const cli = CLI[LANGUAGE]

  stage('import-host-and-language')
  const { LanguagePlatform } = await import(new URL('host/kernel.js', HOST_LIB).href)
  const { attachLspEngine } = await import(new URL('host/lsp/index.js', HOST_LIB).href)
  const { createNodePorts, lspDocumentSourceFromNode } = await import(new URL('host/ports.js', HOST_LIB).href)
  const { ArtifactEndpoint } = await import(new URL('host/artifact-endpoint.js', HOST_LIB).href)
  const { AutoInstallOrchestrator, AutoInstallPreference } = await import(
    new URL('host/auto-install.js', HOST_LIB).href
  )
  const { ServerStatusEndpoint } = await import(new URL('host/server-status-endpoint.js', HOST_LIB).href)
  const { createChildProcessExecutionPort } = await import(new URL('./execution-port.mjs', import.meta.url).href)

  // 写入临时工作区（不含任何 node_modules —— 必须走受管产物，而不是仓库/项目依赖）。
  stage('write-fixtures')
  for (const [relative, text] of Object.entries(FIXTURES[LANGUAGE])) {
    const target = join(WORKSPACE, relative)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, text, 'utf8')
  }

  stage('wire-host')
  const execution = createChildProcessExecutionPort()
  const platform = new LanguagePlatform({
    ports: createNodePorts({ execution: execution.port, readRoot: WORKSPACE }),
  })
  platformRef = platform

  if (LANGUAGE === 'java') {
    const { JavaLanguageServiceHost } = await import(new URL('language-service/host.js', LANG_LIB).href)
    const { createJavaV2SettingsAdapter, registerJavaV2 } = await import(new URL('v2/index.js', LANG_LIB).href)
    const settingsAdapter = createJavaV2SettingsAdapter({ platform })
    const host = new JavaLanguageServiceHost({
      runtimeSettings: (root) => settingsAdapter.settingsOf(root),
      artifactSettings: settingsAdapter.artifactSettings,
    })
    registrationRef = {
      dispose: registerJavaV2(platform, { service: host.definition() }),
    }
  } else if (LANGUAGE === 'python') {
    const { registerPythonV2 } = await import(new URL('v2/register.js', LANG_LIB).href)
    registrationRef = registerPythonV2(platform)
  } else if (LANGUAGE === 'typescript') {
    const { registerTypeScriptV2 } = await import(new URL('v2/register.js', LANG_LIB).href)
    registrationRef = registerTypeScriptV2(platform)
  } else {
    const { registerVueV2 } = await import(new URL('v2/register.js', LANG_LIB).href)
    registrationRef = registerVueV2(platform)
  }

  const providerId = cli.providerId
  const providerView = platform.provider(providerId)
  assert.ok(providerView !== undefined, `provider ${providerId} should be registered`)

  let engine
  const artifactEndpoint = new ArtifactEndpoint({
    platform: () => platform,
    defaultRoot: () => WORKSPACE,
    // 与生产 src/index.ts 相同；自动安装走 notifyInstalled=false，不拆正在启动的会话。
    onInstalled: async (installedProviderId, root) => {
      orchestrator.forget(installedProviderId, root)
      await engine.disposeProvider(installedProviderId, root)
      engine.clearFailure(installedProviderId, root)
    },
    log: {
      info: (message) => log('installer-info', message),
      warn: (message) => log('installer-warn', message),
      debug: (message) => log('installer-debug', message),
    },
  })
  // 不传 filePath：默认路径必须由隔离的 DSH_IDE_HOME 决定（且缺文件 = 开启）。
  const preference = new AutoInstallPreference({ log: (message) => log('preference-warn', message) })
  const orchestrator = new AutoInstallOrchestrator({
    artifacts: artifactEndpoint,
    enabled: () => preference.getEnabled(),
    log: (level, message) => log('orchestrator', level, message),
    pollMs: 40,
  })
  orchestratorRef = orchestrator

  const capabilityReports = []
  const engineRefObj = attachLspEngine(platform, {
    execution: execution.port,
    documents: lspDocumentSourceFromNode(WORKSPACE),
    snippetSupport: true,
    requestTimeoutMs: 180_000,
    settingsFor: async (provider, root) => platform.settingsOf(provider.id, root).value,
    autoInstall: async (provider, context) => await orchestrator.ensure(provider, context),
    onCapabilities: (capabilityProviderId, effective, serverCapabilities) => {
      capabilityReports.push({ providerId: capabilityProviderId, effective, serverCapabilities })
    },
  })
  engine = engineRefObj
  engineRef = engine

  const serverStatus = new ServerStatusEndpoint({
    platform: () => platform,
    engine: () => engine,
    installStates: () => orchestrator.listActive(),
  })

  // ── 初始状态：真实缺失、开关默认开启、没有任何进程/会话 ──
  stage('verify-initial-missing')
  assert.equal(await preference.getEnabled(), true, 'auto-install switch must default on for a fresh IDE home')
  assert.equal(await exists(join(IDE_HOME, 'registry.json')), false, 'fresh IDE home must start without a registry')
  const beforeList = await artifactEndpoint.listArtifacts({ providerId, root: WORKSPACE })
  assert.equal(beforeList.ok, true, JSON.stringify(beforeList))
  evidence.initialArtifacts = beforeList.artifacts.map((artifact) => ({
    artifactId: artifact.artifactId,
    role: artifact.role,
    autoKind: artifact.autoKind,
    installable: artifact.installable,
    state: artifact.state,
    installed: artifact.installed,
    requiredForStartup: artifact.requiredForStartup,
  }))
  for (const artifact of beforeList.artifacts) {
    if (artifact.autoKind === 'discover') {
      assert.equal(artifact.installable, false, `${artifact.artifactId} discover artifact must not be installable`)
    } else if (artifact.requiredForStartup !== false) {
      assert.equal(artifact.state, 'missing', `${artifact.artifactId} should start missing`)
      assert.equal(artifact.installed, false)
    }
  }
  assert.equal(engine.sessionStatus(providerId), undefined, 'no language server session before first use')
  assert.equal(execution.starts.length, 0, 'no language server process before first use')
  assert.deepEqual(orchestrator.listActive(), [], 'no active install before first use')

  const resolveContext = () => ({
    root: WORKSPACE,
    languageId: cli.languageId,
    providerId,
    signal: new AbortController().signal,
    log: (level, message) => log('provider-log', level, message),
    platform: process.platform,
    env: process.env,
    settings: platform.settingsOf(providerId, WORKSPACE).value,
  })
  const beforeLaunch = await providerView.implementation.resolveServer(resolveContext())
  assert.equal(beforeLaunch, undefined, 'resolveServer must be unavailable before auto-install')
  evidence.beforeLaunch = 'undefined'

  // ── 首用：并行轮询 /servers（installing 行）与 orchestrator 进度 ──
  const poll = {
    serverInstalling: [],
    active: [],
    seenArtifacts: new Set(),
    signatures: new Set(),
  }
  let lastSignature = ''
  const pollStartedAt = Date.now()
  stopPolling = false
  pollerRef = (async () => {
    while (!stopPolling) {
      try {
        const active = orchestrator.listActive()
        const listed = serverStatus.listServers({ root: WORKSPACE })
        const installingRows = listed.ok
          ? listed.servers.filter((row) => row.state === 'installing' && row.providerId === providerId)
          : []
        const signature = JSON.stringify({ active, installingRows })
        if (signature !== lastSignature) {
          lastSignature = signature
          const atMs = Date.now() - pollStartedAt
          for (const item of active) {
            poll.active.push({ atMs, providerId: item.providerId, root: item.root, progress: item.progress })
            if (item.progress?.artifactId !== undefined) poll.seenArtifacts.add(item.progress.artifactId)
          }
          for (const row of installingRows) {
            poll.serverInstalling.push({ atMs, row })
            if (row.progress?.artifactId !== undefined) poll.seenArtifacts.add(row.progress.artifactId)
          }
          if (poll.serverInstalling.length > 80) poll.serverInstalling.splice(0, poll.serverInstalling.length - 80)
          if (poll.active.length > 80) poll.active.splice(0, poll.active.length - 80)
        }
      } catch (error) {
        log('poll-warn', error instanceof Error ? error.message : String(error))
      }
      await sleep(20)
    }
  })()

  const featureDeadline = Date.now() + DEADLINE_MS
  async function requestFeatureUntilAccepted(label) {
    const attemptStarted = Date.now()
    let attempts = 0
    let lastResult
    for (;;) {
      const remaining = featureDeadline - Date.now()
      if (remaining <= 0) {
        throw new Error(
          `timed out after ${String(DEADLINE_MS)}ms waiting for ${label}; last=${JSON.stringify(lastResult)?.slice(0, 2000)}`,
        )
      }
      attempts += 1
      const result = await platform.requestFeature({
        root: WORKSPACE,
        feature: cli.feature,
        languageId: cli.languageId,
        request: {
          uri: cli.file,
          position: positionOf(cli.fixture, cli.needle, cli.offset),
        },
        signal: AbortSignal.timeout(remaining),
        timeoutMs: remaining,
      })
      lastResult = result
      if (!result.ok) {
        throw new Error(
          `${label}: feature "${cli.feature}" failed after ${String(attempts)} attempt(s): ` +
            `[${result.failure.code}] ${result.failure.message}`,
        )
      }
      if (cli.accept(result, result.value)) {
        return { result, attempts, durationMs: Date.now() - attemptStarted }
      }
      log('feature-attempt', `${label} attempt ${String(attempts)} returned no acceptable semantic result yet`)
      await sleep(300)
    }
  }

  stage('first-real-use-request', {
    providerId,
    feature: cli.feature,
    file: cli.file,
    switchEnabled: await preference.getEnabled(),
  })
  const firstUseStartedAt = Date.now()
  const first = await requestFeatureUntilAccepted('first real use')
  const firstUseMs = Date.now() - firstUseStartedAt

  stopPolling = true
  await pollerRef
  pollerRef = undefined

  evidence.firstUse = {
    feature: cli.feature,
    file: cli.file,
    attempts: first.attempts,
    durationMs: firstUseMs,
    resultSummary: JSON.stringify(first.result.value).slice(0, 1200),
    providers: first.result.providers,
  }
  log('first use accepted', `attempts=${first.attempts}`, `duration=${(firstUseMs / 1000).toFixed(1)}s`)

  // ── 安装进度证据：/servers installing 行 + orchestrator active 进度 ──
  stage('verify-progress-observed')
  const installedArtifactIds = [...poll.seenArtifacts]
  evidence.installing = {
    serverInstallingSamples: poll.serverInstalling.slice(0, 10).map((entry) => ({
      atMs: entry.atMs,
      state: entry.row.state,
      progress: entry.row.progress,
      providerId: entry.row.providerId,
    })),
    activeSamples: poll.active.slice(0, 10).map((entry) => ({
      atMs: entry.atMs,
      progress: entry.progress,
    })),
    seenArtifactIds: installedArtifactIds,
  }
  assert.ok(
    poll.serverInstalling.length > 0,
    'expected /servers to expose at least one installing row during first use',
  )
  const sampleWithProgress = poll.serverInstalling.find(
    (entry) =>
      entry.row.progress !== undefined &&
      (entry.row.progress.artifactId !== undefined ||
        entry.row.progress.percent !== undefined ||
        typeof entry.row.progress.message === 'string'),
  )
  assert.ok(sampleWithProgress !== undefined, 'installing row must carry progress (artifactId / percent / message)')
  assert.ok(poll.active.length > 0, 'orchestrator.listActive() should expose active install progress')
  for (const artifactId of cli.expectInstallingArtifacts) {
    assert.ok(
      installedArtifactIds.includes(artifactId) || poll.active.some((entry) => entry.progress.artifactId === artifactId),
      `no installing progress observed for artifact "${artifactId}"; saw ${JSON.stringify(installedArtifactIds)}`,
    )
  }
  assert.deepEqual(orchestrator.listActive(), [], 'orchestrator should have no active installs after completion')

  // ── 安装后产物事实 / 文件 / 台账 / registry ──
  stage('verify-installed-state')
  const afterList = await artifactEndpoint.listArtifacts({ providerId, root: WORKSPACE })
  assert.equal(afterList.ok, true, JSON.stringify(afterList))
  evidence.installedArtifacts = afterList.artifacts.map((artifact) => ({
    artifactId: artifact.artifactId,
    role: artifact.role,
    autoKind: artifact.autoKind,
    installable: artifact.installable,
    state: artifact.state,
    installed: artifact.installed,
    requiredForStartup: artifact.requiredForStartup,
    fact: artifact.fact,
    job: artifact.job,
  }))
  for (const artifact of afterList.artifacts) {
    if (artifact.autoKind === 'discover') {
      assert.equal(artifact.installable, false)
      continue
    }
    if (artifact.requiredForStartup === false) continue
    assert.equal(artifact.state, 'installed', `${artifact.artifactId} should be installed: ${JSON.stringify(artifact)}`)
    assert.equal(artifact.installed, true)
    assert.equal(artifact.fact?.present, true)
    assert.ok(artifact.fact?.path?.startsWith(IDE_HOME), `fact.path must be inside isolated IDE home: ${artifact.fact?.path}`)
  }
  const installedManaged = afterList.artifacts.filter((artifact) => artifact.autoKind === 'managed')
  assert.ok(installedManaged.length >= EXPECTED[LANGUAGE].length)

  const registryPath = join(IDE_HOME, 'registry.json')
  assert.ok(await exists(registryPath), 'installer should write registry.json under isolated IDE home')
  const registry = JSON.parse(await readFile(registryPath, 'utf8'))
  assert.ok(Array.isArray(registry.entries), 'registry.json must contain entries[]')
  await verifyExpectedRegistry(registry.entries)
  await verifyDiskArtifacts()

  // ── 重新 resolveServer：启动规格必须指向隔离受管产物 ──
  stage('verify-resolve-server-and-session')
  const afterLaunch = await providerView.implementation.resolveServer(resolveContext())
  assert.ok(afterLaunch !== undefined, 'resolveServer should return a launch spec after auto-install')
  assert.equal(typeof afterLaunch.command, 'string')
  assert.ok(afterLaunch.command.startsWith(IDE_HOME), `launch command must be under IDE home: ${afterLaunch.command}`)
  const argsText = JSON.stringify(afterLaunch.args ?? [])
  const initText = JSON.stringify(afterLaunch.initializationOptions ?? {})
  if (LANGUAGE === 'java') {
    assert.ok(argsText.includes(IDE_HOME), `jdtls launch args must reference managed jdtls under IDE home: ${argsText}`)
  }
  if (LANGUAGE === 'typescript' || LANGUAGE === 'vue') {
    assert.ok(
      initText.includes(IDE_HOME),
      `${LANGUAGE} initializationOptions must point at managed TypeScript SDK under IDE home: ${initText.slice(0, 400)}`,
    )
  }
  evidence.launch = {
    command: afterLaunch.command.replaceAll(IDE_HOME, '<IDE_HOME>'),
    args: (afterLaunch.args ?? []).map((arg) => String(arg).replaceAll(IDE_HOME, '<IDE_HOME>')),
    initializationOptionsHasIdeHome: initText.includes(IDE_HOME),
  }

  const status = platform.providerStatus(providerId)
  assert.ok(status !== undefined)
  assert.equal(status.state, 'ready', `provider should be ready after auto-install: ${JSON.stringify(status.lastError)}`)
  assert.equal(status.healthy, true, JSON.stringify(status.lastError))
  const session = engine.sessionStatus(providerId, WORKSPACE)
  assert.ok(session !== undefined, 'engine should have a live session after first use')
  assert.equal(session.pid, execution.starts[0]?.pid)
  assert.equal(execution.starts.length, 1, 'exactly one language server process per root should have started')
  assert.ok(capabilityReports.length >= 1, 'initialize capabilities should have been reported')
  assert.ok(
    capabilityReports.some((report) =>
      report.effective.some((ref) => ref.id === cli.feature),
    ),
    `effective capabilities should include ${cli.feature}`,
  )
  evidence.session = {
    state: status.state,
    healthy: status.healthy,
    effectiveFeatures: status.effectiveFeatures.map((ref) => ref.id),
    pid: session.pid,
    starts: execution.starts.length,
  }
  log('session ready', `pid=${String(session.pid)}`, `effective=${status.effectiveFeatures.length}`)

  // ── 第二次使用：会话重建但不得重新安装 / 重写台账 ──
  stage('second-use-no-reinstall')
  const recordsBefore = registry.entries.length
  const disposed = await engine.disposeProvider(providerId, WORKSPACE)
  assert.equal(disposed, 1, 'disposeProvider should tear down the live session')
  const second = await requestFeatureUntilAccepted('second real use (after dispose)')
  assert.equal(execution.starts.length, 2, 'second use should lazily start a new server process')
  const registryAfter = JSON.parse(await readFile(registryPath, 'utf8'))
  assert.equal(registryAfter.entries.length, recordsBefore, 'second use must not add install records')
  evidence.secondUse = {
    attempts: second.attempts,
    durationMs: second.durationMs,
    starts: execution.starts.length,
    registryEntriesBefore: recordsBefore,
    registryEntriesAfter: registryAfter.entries.length,
  }

  // ── 收尾：dispose 后真实进程退出 ──
  const pids = execution.starts.map((entry) => entry.pid).filter((pid) => typeof pid === 'number')
  await engine.disposeAll()
  engineRef = undefined
  await sleep(200)
  let allExited = true
  for (const pid of pids) {
    const deadline = Date.now() + 10_000
    let alive = true
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0)
        await sleep(100)
      } catch {
        alive = false
        break
      }
    }
    if (alive) allExited = false
  }
  evidence.processes = { pids, allExitedAfterDispose: allExited }
  assert.ok(allExited, `language server process(es) did not exit after disposeAll: ${JSON.stringify(pids)}`)

  evidence.finishedAt = new Date().toISOString()
  evidence.durationMs = Date.now() - startedAt
  return evidence
}

let result
try {
  const runEvidence = await run()
  result = { ok: true, ...runEvidence }
} catch (error) {
  log('error', error instanceof Error ? (error.stack ?? error.message) : String(error))
  result = {
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
    evidence,
  }
} finally {
  await cleanup()
}

if (RESULT_PATH !== '') await writeResult(result)
if (!result.ok) process.exitCode = 1
