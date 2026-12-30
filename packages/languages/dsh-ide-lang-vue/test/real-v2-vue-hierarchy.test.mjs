/**
 * **真实 Volar 2.x + 真实工作区文件的层级回退验收（env-gated）**。
 *
 * 链路：临时 Vue SFC / TS 工作区（真实文件，经 createNodePorts 的
 * WorkspaceReadPort 读取）→ 真实 `LanguagePlatform` → `registerVueV2` →
 * `attachLspEngine` 启动真实 `vue-language-server` 2.x 完成握手。
 *
 * 实测 Volar 2.2.12（现行 LSP 宿主客户端能力，声明了 callHierarchy/typeHierarchy）：
 * - `typeHierarchyProvider` 未声明（`textDocument/prepareTypeHierarchy` 返回
 *   `-32601 Unhandled method`）；
 * - `callHierarchyProvider: true`，`textDocument/prepareCallHierarchy` 能返回条目，
 *   但 `callHierarchy/incomingCalls` 与 `outgoingCalls` 均返回 `[]`（未实现完整能力）。
 * 因此本包不把任何层级 feature 声明到 `vue#language-server` 上，6 个层级 feature 统一由
 * `vue#hierarchy`（native-semantic，priority -10）真实解析；将来若语言服务 manifest
 * 声明并握手确认了某个层级 feature，resolver 会优先选语言服务（见 v2-hierarchy 单测）。
 *
 * - 调用层次：`<script setup>` 的 `outer` 调 `LocalChild.exec` + `util.vue` 导入的
 *   `sfcHelper`；`LocalChild.exec` 调 `helper.ts` 的 `greet` / `Base.run`、
 *   `deep.ts` 的 `deepCall`、`helperOnly`；`incoming greet` 包含 exec / arrow / work；
 *   条目带 data，原样回传与去掉 data 都能继续查询；
 * - 类型层次：`Derived extends Base implements Greeter`（helper.ts）→ supertypes
 *   Base + Greeter；`Base` subtypes 含 `LocalChild`（App.vue）与 `Derived`；
 *   `Derived` subtypes 含 `DeepDerived`（deep.ts）；
 * - 层级请求不触发新的 Volar 进程（握手后仍只有 1 个进程）；Volar 仍正常服务
 *   definition，且 `resolveFeatureProviders` 对 6 个层级 feature 始终只选 native。
 *
 * 环境变量：`DSH_REAL_VUE=1`（必需；未设置时整条用例 skip）、`DSH_REAL_VUE_PATH`
 * （可选 2.x server 路径）、`DSH_REAL_VUE_TIMEOUT_MS`（可选，默认 60000）。
 *
 * 跑法（仓库根目录）：
 *
 * ```bash
 * DSH_REAL_VUE=1 node --test packages/languages/dsh-ide-lang-vue/test/real-v2-vue-hierarchy.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ENABLED = process.env.DSH_REAL_VUE === '1'
const HOME = process.env.HOME ?? process.env.USERPROFILE ?? ''
const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const TIMEOUT_MS = Number(process.env.DSH_REAL_VUE_TIMEOUT_MS ?? 60_000)

function serverCandidates() {
  return [
    process.env.DSH_REAL_VUE_PATH,
    `${HOME}/.dsh/dshIDE/language-servers-vue2/node_modules/.bin/vue-language-server`,
    `${HOME}/.dsh/dshIDE/language-servers/node_modules/.bin/vue-language-server`,
    `${HOME}/.dsh/dshIDE/language-services/node_modules/.bin/vue-language-server`,
  ].filter((path) => typeof path === 'string' && path !== '')
}

function versionOf(command) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (text) => {
      if (settled) return
      settled = true
      resolve(text)
    }
    const child = spawn(command, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] })
    const out = []
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => out.push(chunk))
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // 已退出
      }
      finish('')
    }, 5_000)
    timer.unref?.()
    child.on('error', () => {
      clearTimeout(timer)
      finish('')
    })
    child.on('close', () => {
      clearTimeout(timer)
      finish(Buffer.concat(out).toString('utf8'))
    })
  })
}

async function locateVue2Server() {
  for (const candidate of serverCandidates()) {
    try {
      await access(candidate)
    } catch {
      continue
    }
    if (/^2\./mu.test(await versionOf(candidate))) return candidate
  }
  return undefined
}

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
          (lastError === undefined
            ? ''
            : `; last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`),
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
}

function settingsPortOf(path) {
  return {
    effective: async () => ({
      path: { value: path, source: 'global' },
      version: { value: '', source: 'builtin' },
      installPolicy: { value: 'manual', source: 'builtin' },
      trace: { value: 'off', source: 'builtin' },
    }),
    artifact: async (_serviceId, _root, artifactId) =>
      artifactId === 'server'
        ? { mode: { value: 'manual', source: 'global' }, path: { value: path, source: 'global' } }
        : { mode: { value: 'auto', source: 'builtin' }, path: { value: '', source: 'builtin' } },
  }
}

function posOf(text, needle, offset = 0) {
  const index = text.indexOf(needle)
  if (index === -1) throw new Error(`fixture is missing ${JSON.stringify(needle)}`)
  const before = text.slice(0, index + offset).split('\n')
  return { line: before.length - 1, character: before[before.length - 1].length }
}

const TSCONFIG = JSON.stringify(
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

const HELPER_TS = `export interface Greeter { greet(name: string): string }
export class Base { run(): number { return 1 } }
export class Derived extends Base implements Greeter { greet(name: string) { return 'hi ' + name } }
export function greet(name: string): string { return 'hi ' + name }
export function helperOnly(): number { return 1 }
`

const DEEP_TS = `import { Derived, helperOnly } from './helper'
export class DeepDerived extends Derived {}
export function deepCall() { return helperOnly() }
`

const UTIL_VUE = `<script lang="ts">
export function sfcHelper() { return 2 }
</script>
<template><div /></template>
`

const APP_VUE = `<script setup lang="ts">
import { greet, Base, helperOnly } from './helper'
import { deepCall } from './deep'
import { sfcHelper } from './util.vue'
class LocalChild extends Base {
  exec() { return greet('ada') + this.run() + deepCall() + helperOnly() }
}
const arrow = () => greet('x')
const obj = { work() { return greet('obj') } }
function outer() { return new LocalChild().exec() + sfcHelper() }
function unused() { return 0 }
</script>
<template><div>{{ outer() }}</div></template>
`

const HIERARCHY_FEATURES = [
  'callHierarchyPrepare',
  'callHierarchyIncomingCalls',
  'callHierarchyOutgoingCalls',
  'typeHierarchyPrepare',
  'typeHierarchySupertypes',
  'typeHierarchySubtypes',
]

test(
  '★ 真实 Volar 2.x（typeHierarchy 未声明、callHierarchy incoming/outgoing 为空）→ vue#hierarchy 真实文件调用图/继承图（definition 仍由 Volar 真实工作）',
  { skip: ENABLED ? false : 'set DSH_REAL_VUE=1 to run the real Volar hierarchy acceptance' },
  async (t) => {
    const serverPath = await locateVue2Server()
    if (serverPath === undefined) {
      t.skip('no real vue-language-server 2.x found (set DSH_REAL_VUE_PATH)')
      return
    }
    const repoTs = join(REPO_ROOT, 'node_modules', 'typescript')
    try {
      await access(join(repoTs, 'lib', 'tsserver.js'))
    } catch {
      t.skip('repo node_modules/typescript/lib/tsserver.js is not available')
      return
    }

    const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
    const { attachLspEngine } = await import('../../../base/dsh-ide-languages/lib/host/lsp/index.js')
    const { lspDocumentSourceFromNode, createNodePorts } = await import(
      '../../../base/dsh-ide-languages/lib/host/ports.js'
    )
    const { createChildProcessExecutionPort } = await import(
      '../../../base/dsh-ide-languages/test/fixtures/execution-port.mjs'
    )
    const { registerVueV2 } = await import('../lib/v2/register.js')
    const { VueLanguageServiceHost } = await import('../lib/language-service/definition.js')

    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-v2-real-vue-hierarchy-')))
    for (const [relative, text] of Object.entries({
      'tsconfig.json': TSCONFIG,
      'src/helper.ts': HELPER_TS,
      'src/deep.ts': DEEP_TS,
      'src/util.vue': UTIL_VUE,
      'src/App.vue': APP_VUE,
    })) {
      const absolute = join(root, relative)
      await mkdir(dirname(absolute), { recursive: true })
      await writeFile(absolute, text)
    }
    await mkdir(join(root, 'node_modules'), { recursive: true })
    await symlink(repoTs, join(root, 'node_modules', 'typescript'), 'dir')

    const host = new VueLanguageServiceHost({ settings: () => settingsPortOf(serverPath) })
    const execution = createChildProcessExecutionPort()
    const platform = new LanguagePlatform({
      ports: createNodePorts({ execution: execution.port, readRoot: root }),
    })
    const registration = registerVueV2(platform, { host })
    const capabilityReports = []
    const engine = attachLspEngine(platform, {
      execution: execution.port,
      documents: lspDocumentSourceFromNode(root),
      requestTimeoutMs: 60_000,
      onCapabilities: (providerId, effective, serverCapabilities) => {
        capabilityReports.push({ providerId, effective, serverCapabilities })
      },
    })
    t.after(async () => {
      await engine.disposeAll()
      registration.dispose()
      platform.dispose()
      await rm(root, { recursive: true, force: true })
    })

    const feature = (name, request) =>
      platform.requestFeature({
        root,
        feature: name,
        languageId: 'vue',
        request,
        signal: new AbortController().signal,
      })

    // 0) 握手前：6 个层级 feature 已由 native provider 选中（language-server 未声明）。
    assert.equal(platform.reconcile('vue').ok, true)
    for (const hierarchyFeature of HIERARCHY_FEATURES) {
      assert.deepEqual(
        platform.resolveFeatureProviders(hierarchyFeature, 1, 'vue'),
        ['vue#hierarchy'],
        hierarchyFeature,
      )
    }
    assert.deepEqual(platform.resolveFeatureProviders('definition', 1, 'vue'), [
      'vue#language-server',
    ])

    // 1) 真实 Volar 握手（用 Volar 的 definition 触发，确认它仍正常服务）。
    const greetPos = posOf(APP_VUE, "greet('ada')", 0)
    const definition = await eventually(
      async () => {
        const result = await feature('definition', { uri: 'src/App.vue', position: greetPos })
        assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
        return result.value.some((location) => location.uri === 'src/helper.ts')
          ? result
          : undefined
      },
      { label: 'Volar definition on greet() in App.vue' },
    )
    assert.equal(definition.providers[0], 'vue#language-server')
    assert.equal(capabilityReports.length, 1)
    const serverCapabilities = capabilityReports[0].serverCapabilities
    // 真实能力事实（2.2.12）：typeHierarchyProvider 缺失；callHierarchyProvider 在客户端
    // 声明 callHierarchy 时为 true，但 prepare 能出条目而 incoming/outgoing 返回 []。
    // 因此 language-server manifest 不声明任何层级 feature，统一由 native 回退处理。
    assert.equal(serverCapabilities.typeHierarchyProvider, undefined)
    assert.equal(
      capabilityReports[0].effective.some((ref) => String(ref.id).toLowerCase().includes('hierarchy')),
      false,
    )
    t.diagnostic(
      `Volar handshake: callHierarchyProvider=${String(serverCapabilities.callHierarchyProvider)}, typeHierarchyProvider=${String(serverCapabilities.typeHierarchyProvider)} (typeHierarchy absent; all 6 hierarchy features stay on vue#hierarchy)`,
    )
    // 握手收窄后仍选中 native（且 language-server 未声明层级 feature，不会重复）。
    for (const hierarchyFeature of HIERARCHY_FEATURES) {
      assert.deepEqual(
        platform.resolveFeatureProviders(hierarchyFeature, 1, 'vue'),
        ['vue#hierarchy'],
        hierarchyFeature,
      )
    }
    const session = engine.sessionStatus('vue#language-server', root)
    assert.ok(session !== undefined)
    const pid = session.pid

    // 2) 调用层次：真实文件 + WorkspaceReadPort。
    const outerPrep = await feature('callHierarchyPrepare', {
      uri: 'src/App.vue',
      position: posOf(APP_VUE, 'function outer', 'function '.length),
    })
    assert.equal(outerPrep.ok, true, JSON.stringify(outerPrep.ok ? {} : outerPrep.failure))
    assert.deepEqual(outerPrep.providers, ['vue#hierarchy'])
    assert.equal(outerPrep.value.length, 1)
    const outer = outerPrep.value[0]
    assert.equal(outer.name, 'outer')
    assert.equal(outer.uri, 'src/App.vue')
    assert.equal(outer.kind, 'function')

    const outerOutgoing = await feature('callHierarchyOutgoingCalls', { item: outer })
    assert.equal(outerOutgoing.ok, true, JSON.stringify(outerOutgoing.ok ? {} : outerOutgoing.failure))
    assert.deepEqual(outerOutgoing.providers, ['vue#hierarchy'])
    assert.deepEqual(
      outerOutgoing.value.map((entry) => [entry.to.name, entry.to.uri]),
      [
        ['exec', 'src/App.vue'],
        ['sfcHelper', 'src/util.vue'],
      ],
    )

    const execItem = await feature('callHierarchyPrepare', {
      uri: 'src/App.vue',
      position: posOf(APP_VUE, '  exec()', 2),
    })
    assert.equal(execItem.ok, true, JSON.stringify(execItem.ok ? {} : execItem.failure))
    assert.equal(execItem.value[0].name, 'exec')
    assert.equal(execItem.value[0].detail, 'LocalChild')
    const execOutgoing = await feature('callHierarchyOutgoingCalls', {
      item: execItem.value[0],
    })
    assert.equal(execOutgoing.ok, true, JSON.stringify(execOutgoing.ok ? {} : execOutgoing.failure))
    assert.deepEqual(
      execOutgoing.value.map((entry) => [entry.to.name, entry.to.uri]),
      [
        ['deepCall', 'src/deep.ts'],
        ['run', 'src/helper.ts'],
        ['greet', 'src/helper.ts'],
        ['helperOnly', 'src/helper.ts'],
      ],
    )

    const greetItem = await feature('callHierarchyPrepare', {
      uri: 'src/App.vue',
      position: greetPos,
    })
    assert.equal(greetItem.ok, true, JSON.stringify(greetItem.ok ? {} : greetItem.failure))
    assert.equal(greetItem.value[0].name, 'greet')
    assert.equal(greetItem.value[0].uri, 'src/helper.ts')
    const greetIncoming = await feature('callHierarchyIncomingCalls', {
      item: greetItem.value[0],
    })
    assert.equal(greetIncoming.ok, true, JSON.stringify(greetIncoming.ok ? {} : greetIncoming.failure))
    assert.deepEqual(
      greetIncoming.value.map((entry) => [entry.from.name, entry.from.uri]),
      [
        ['exec', 'src/App.vue'],
        ['arrow', 'src/App.vue'],
        ['work', 'src/App.vue'],
      ],
    )
    // 条目原样回传（含 data）与 JSON 序列化后的条目都有效。
    const roundTripped = await feature('callHierarchyIncomingCalls', {
      item: JSON.parse(JSON.stringify(greetItem.value[0])),
    })
    assert.equal(roundTripped.ok, true, JSON.stringify(roundTripped.ok ? {} : roundTripped.failure))
    assert.deepEqual(
      roundTripped.value.map((entry) => entry.from.name),
      ['exec', 'arrow', 'work'],
    )

    // 3) 类型层次：真实继承图（extends / implements / 跨文件）。
    const derivedPrep = await feature('typeHierarchyPrepare', {
      uri: 'src/helper.ts',
      position: posOf(HELPER_TS, 'Derived extends', 0),
    })
    assert.equal(derivedPrep.ok, true, JSON.stringify(derivedPrep.ok ? {} : derivedPrep.failure))
    assert.deepEqual(derivedPrep.providers, ['vue#hierarchy'])
    const derived = derivedPrep.value[0]
    assert.equal(derived.name, 'Derived')
    assert.equal(derived.kind, 'class')
    const derivedSupers = await feature('typeHierarchySupertypes', { item: derived })
    assert.equal(derivedSupers.ok, true, JSON.stringify(derivedSupers.ok ? {} : derivedSupers.failure))
    assert.deepEqual(
      derivedSupers.value.map((entry) => [entry.name, entry.kind, entry.uri]),
      [
        ['Base', 'class', 'src/helper.ts'],
        ['Greeter', 'interface', 'src/helper.ts'],
      ],
    )
    const basePrep = await feature('typeHierarchyPrepare', {
      uri: 'src/helper.ts',
      position: posOf(HELPER_TS, 'Base {', 0),
    })
    assert.equal(basePrep.ok, true, JSON.stringify(basePrep.ok ? {} : basePrep.failure))
    const baseSubs = await feature('typeHierarchySubtypes', { item: basePrep.value[0] })
    assert.equal(baseSubs.ok, true, JSON.stringify(baseSubs.ok ? {} : baseSubs.failure))
    assert.deepEqual(
      baseSubs.value.map((entry) => [entry.name, entry.kind, entry.uri]),
      [
        ['LocalChild', 'class', 'src/App.vue'],
        ['Derived', 'class', 'src/helper.ts'],
      ],
    )
    const derivedSubs = await feature('typeHierarchySubtypes', { item: derived })
    assert.equal(derivedSubs.ok, true, JSON.stringify(derivedSubs.ok ? {} : derivedSubs.failure))
    assert.deepEqual(
      derivedSubs.value.map((entry) => [entry.name, entry.kind, entry.uri]),
      [['DeepDerived', 'class', 'src/deep.ts']],
    )
    // 去掉 data 的条目按 uri + selectionRange 重定位仍工作。
    const withoutData = JSON.parse(JSON.stringify(derived))
    delete withoutData.data
    const supersNoData = await feature('typeHierarchySupertypes', { item: withoutData })
    assert.equal(supersNoData.ok, true, JSON.stringify(supersNoData.ok ? {} : supersNoData.failure))
    assert.deepEqual(supersNoData.value.map((entry) => entry.name), ['Base', 'Greeter'])

    // 4) 层级请求没有启动新的 Volar 进程；会话仍是同一个 pid。
    assert.equal(capabilityReports.length, 1)
    assert.equal(engine.sessionStatus('vue#language-server', root)?.pid, pid)
    t.diagnostic('Volar stayed a single definition session; hierarchy requests were served natively')
  },
)
