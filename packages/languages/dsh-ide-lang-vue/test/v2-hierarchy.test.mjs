/**
 * Vue 语言包 v2 —— `vue#hierarchy`（native-semantic 层级回退）单测。
 *
 * 覆盖：
 * - manifest / dsh-pack / descriptor：role native-semantic、6 个层级 FeatureId、
 *   priority -10、provider↔manifest 对账；
 * - provider 选择：当前 Volar 未声明 → 6 个 feature 都选 `vue#hierarchy`；模拟未来
 *   语言服务声明并握手确认部分能力时优先语言服务、未确认的仍回退 native；
 * - 真实 TypeScript 编译器 API + fake WorkspaceReadPort（不直接读盘）解析临时工作区
 *   源码：`<script>` / `<script setup>` 函数/方法/箭头函数/对象方法/构造函数的
 *   prepare、incoming / outgoing 跨文件调用（`.vue` ↔ `.ts` ↔ `.vue` import）、
 *   类/接口 prepare、supertypes / subtypes（extends / implements / 跨文件）、
 *   模板位置不伪造、未知位置/未知条目返回空；
 * - 条目 `data` 原样回传 / 去掉 data 按 selectionRange 重定位；URI 相对、range 0 基；
 * - 权限（缺 workspace 端口）、取消（signal 已中止）、未知 feature / 版本错误。
 *
 * 依赖本包编译产物 `../lib/` 与宿主已安装的 `typescript`（仓库根 devDependency）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const LIB = process.env.VUE_V2_LIB ?? '../lib'
const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))
const ROOT = '/ws'
const PROVIDER_ID = 'vue#hierarchy'

const {
  ProviderError,
  providerDescriptorProblem,
  providerMatchesManifest,
  validateManifest,
} = await import('@zhangzhian/dsh-ide-shared/language-v2')
const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
const v2 = await import(`${LIB}/v2/index.js`)
const { VUE_HIERARCHY_FEATURES, VUE_V2_MANIFEST } = await import(`${LIB}/v2/manifest.js`)
const {
  VUE_HIERARCHY_PROVIDER_LOCAL_ID,
  createVueHierarchyProvider,
  paddedScriptTextOf,
} = await import(`${LIB}/v2/hierarchy.js`)
const { registerVueV2 } = await import(`${LIB}/v2/register.js`)

const HIERARCHY_FEATURE_IDS = [
  'callHierarchyPrepare',
  'callHierarchyIncomingCalls',
  'callHierarchyOutgoingCalls',
  'typeHierarchyPrepare',
  'typeHierarchySupertypes',
  'typeHierarchySubtypes',
]

// ─────────────────────────── 夹具 ───────────────────────────

const FILES = {
  'src/helper.ts': `export interface Greeter { greet(name: string): string }
export class Base { run(): number { return 1 } }
export class Derived extends Base implements Greeter { greet(name: string) { return 'hi ' + name } }
export function greet(name: string): string { return 'hi ' + name }
export function helperOnly(): number { return 1 }
`,
  'src/deep.ts': `import { Derived, helperOnly } from './helper'
export class DeepDerived extends Derived {}
export function deepCall() { return helperOnly() }
`,
  'src/util.vue': `<script lang="ts">
export function sfcHelper() { return 2 }
</script>
<template><div /></template>
`,
  'src/App.vue': `<script setup lang="ts">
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
`,
}

/** 内存 WorkspaceReadPort（记录 list/readFile 调用）。 */
function fakeWorkspace(files = FILES) {
  const calls = []
  return {
    calls,
    readFiles: () => calls.filter(([kind]) => kind === 'readFile').map(([, uri]) => uri),
    port: {
      async list(uri) {
        calls.push(['list', uri])
        const prefix = uri === '' ? '' : `${uri}/`
        const entries = new Map()
        for (const path of Object.keys(files)) {
          if (!path.startsWith(prefix)) continue
          const rest = path.slice(prefix.length)
          if (rest === '') continue
          const name = rest.split('/')[0]
          const full = prefix === '' ? name : `${prefix}${name}`
          if (!entries.has(full)) {
            entries.set(full, {
              uri: full,
              name,
              kind: rest.includes('/') ? 'directory' : 'file',
            })
          }
        }
        return [...entries.values()]
      },
      async readFile(uri) {
        calls.push(['readFile', uri])
        return files[uri]
      },
      async exists(uri) {
        return uri in files || Object.keys(files).some((path) => path.startsWith(`${uri}/`))
      },
      async search() {
        return []
      },
    },
  }
}

function makeCtx(overrides = {}) {
  return {
    root: ROOT,
    languageId: 'vue',
    providerId: PROVIDER_ID,
    signal: new AbortController().signal,
    log: () => {},
    ...overrides,
  }
}

function providerWith(files = FILES) {
  const workspace = fakeWorkspace(files)
  return { workspace, provider: createVueHierarchyProvider({ ports: () => ({ workspace: workspace.port }) }) }
}

function posOf(text, needle, offset = 0) {
  const index = text.indexOf(needle)
  assert.notEqual(index, -1, `fixture is missing ${JSON.stringify(needle)}`)
  const before = text.slice(0, index + offset).split('\n')
  return { line: before.length - 1, character: before[before.length - 1].length }
}

function packFile() {
  return JSON.parse(readFileSync(new URL('../dsh-pack.json', import.meta.url), 'utf8'))
}

const APP = FILES['src/App.vue']
const HELPER = FILES['src/helper.ts']
const DEEP = FILES['src/deep.ts']
const UTIL = FILES['src/util.vue']

async function rejectionOf(promise) {
  let caught
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof Error, `expected rejection, got ${String(caught)}`)
  return caught
}

function callAt(provider, uri, position, ctx = makeCtx()) {
  return provider.handle('callHierarchyPrepare', 1, { uri, position }, ctx)
}
function typeAt(provider, uri, position, ctx = makeCtx()) {
  return provider.handle('typeHierarchyPrepare', 1, { uri, position }, ctx)
}

// ─────────────────────────── manifest / 选择 ───────────────────────────

test('manifest: vue#hierarchy native-semantic provider declares the 6 hierarchy features', () => {
  const manifest = packFile()
  assert.deepEqual(manifest, VUE_V2_MANIFEST)
  assert.equal(validateManifest(manifest).ok, true)
  const entry = manifest.providers.find((provider) => provider.id === 'hierarchy')
  assert.deepEqual(entry, {
    id: 'hierarchy',
    name: 'Vue hierarchy (native TypeScript)',
    role: 'native-semantic',
    scope: 'language',
    languages: ['vue'],
    features: [
      { id: 'callHierarchyPrepare', version: 1 },
      { id: 'callHierarchyIncomingCalls', version: 1 },
      { id: 'callHierarchyOutgoingCalls', version: 1 },
      { id: 'typeHierarchyPrepare', version: 1 },
      { id: 'typeHierarchySupertypes', version: 1 },
      { id: 'typeHierarchySubtypes', version: 1 },
    ],
    availability: 'auto',
    priority: -10,
  })
  assert.deepEqual(VUE_HIERARCHY_FEATURES, entry.features)
  assert.equal(VUE_HIERARCHY_PROVIDER_LOCAL_ID, 'hierarchy')

  const provider = createVueHierarchyProvider()
  assert.equal(provider.id, PROVIDER_ID)
  assert.equal(provider.role, 'native-semantic')
  assert.equal(provider.name, 'Vue hierarchy (native TypeScript)')
  assert.equal(provider.scope, 'language')
  assert.deepEqual(provider.languages, ['vue'])
  assert.deepEqual(provider.features, VUE_HIERARCHY_FEATURES)
  assert.equal(provider.availability, 'auto')
  assert.equal(provider.priority, -10)
  assert.equal(providerDescriptorProblem(provider), undefined)
  assert.equal(providerMatchesManifest(VUE_V2_MANIFEST, provider), undefined)
  assert.equal(typeof provider.handle, 'function')

  const custom = createVueHierarchyProvider({ packId: 'custom' })
  assert.equal(custom.id, 'custom#hierarchy')

  // language-server 不声明层级 feature（不虚报 Volar 不支持的能力）。
  const languageServer = manifest.providers.find((provider) => provider.id === 'language-server')
  assert.equal(
    languageServer.features.some((feature) => String(feature.id).toLowerCase().includes('hierarchy')),
    false,
  )
  assert.equal(v2.createVueHierarchyProvider, createVueHierarchyProvider)
  assert.equal(v2.VUE_HIERARCHY_FEATURES, VUE_HIERARCHY_FEATURES)
})

test('provider selection: native fallback when Volar lacks the feature; declared + handshake-confirmed wins', () => {
  const platform = new LanguagePlatform({ ports: {} })
  const registration = registerVueV2(platform, { manifestRoot: PACKAGE_ROOT })
  try {
    assert.deepEqual(
      platform.providers().map((entry) => entry.descriptor.id),
      ['vue#language-server', 'vue#hierarchy', 'vue#test', 'vue#run', 'vue#vue-debugger'],
    )
    assert.equal(platform.reconcile('vue').ok, true)
    for (const feature of HIERARCHY_FEATURE_IDS) {
      assert.deepEqual(platform.resolveFeatureProviders(feature, 1, 'vue'), [PROVIDER_ID], feature)
      assert.deepEqual(platform.resolveFeatureProviders(feature, 1, 'typescript'), [], feature)
    }
    // 其它 feature 仍由语言服务提供，未被 native provider 抢占。
    assert.deepEqual(platform.resolveFeatureProviders('definition', 1, 'vue'), ['vue#language-server'])

    // 模拟未来的语言服务 provider 声明全部层级 feature（priority 0 > native -10）。
    const futureFeatures = HIERARCHY_FEATURE_IDS.map((id) => ({ id, version: 1 }))
    const future = {
      id: 'vue#future-lsp',
      role: 'language-server',
      name: 'Future Volar',
      scope: 'language',
      languages: ['vue'],
      features: futureFeatures,
      availability: 'auto',
      resolveServer: async () => undefined,
    }
    platform.registerProvider({
      descriptor: future,
      implementation: future,
      packId: 'vue',
    })
    for (const feature of HIERARCHY_FEATURE_IDS) {
      // 已声明但尚未握手确认（effectiveFeatures 未限定）：按 priority 语言服务先选。
      assert.deepEqual(
        platform.resolveFeatureProviders(feature, 1, 'vue'),
        ['vue#future-lsp'],
        `${feature} (declared)`,
      )
    }
    // 握手只确认了 callHierarchyPrepare：该 feature 走语言服务，其余回退 native。
    platform.reportProviderHealth('vue#future-lsp', {
      healthy: true,
      effectiveFeatures: [{ id: 'callHierarchyPrepare', version: 1 }],
    })
    assert.deepEqual(platform.resolveFeatureProviders('callHierarchyPrepare', 1, 'vue'), [
      'vue#future-lsp',
    ])
    for (const feature of HIERARCHY_FEATURE_IDS.filter((id) => id !== 'callHierarchyPrepare')) {
      assert.deepEqual(platform.resolveFeatureProviders(feature, 1, 'vue'), [PROVIDER_ID], feature)
    }
    // 握手未声明任何层级能力（Volar 2.2.12 现状）：全部回退 native。
    platform.reportProviderHealth('vue#future-lsp', { healthy: true, effectiveFeatures: [] })
    for (const feature of HIERARCHY_FEATURE_IDS) {
      assert.deepEqual(platform.resolveFeatureProviders(feature, 1, 'vue'), [PROVIDER_ID], feature)
    }
  } finally {
    registration.dispose()
  }
})

// ─────────────────────────── 脚本 / 调用层次 ───────────────────────────

test('paddedScriptTextOf keeps <script>/<script setup> content at original offsets and strips template', () => {
  const app = paddedScriptTextOf(APP)
  assert.equal(app.text.length, APP.length)
  assert.equal(app.jsx, false)
  assert.equal(app.text.split('\n').length, APP.split('\n').length)
  assert.equal(app.text.includes('console'), false)
  assert.equal(app.text.includes('function outer()'), true)
  assert.equal(app.text.includes('<template>'), false)
  // 模板区域字符被替换为空格但不换行。
  const templateLine = 'function unused() { return 0 }'.length
  assert.equal(app.text.slice(0, APP.indexOf('<script')).trim(), '')
  assert.equal(app.text.slice(APP.indexOf('</script>')).trim(), '')
  // 单独验证 <script>（非 setup）与 tsx 标记。
  const normal = paddedScriptTextOf(FILES['src/util.vue'])
  assert.equal(normal.text.length, FILES['src/util.vue'].length)
  assert.equal(normal.text.includes('export function sfcHelper()'), true)
  assert.equal(normal.jsx, false)
  const tsx = paddedScriptTextOf('<script setup lang="tsx">\nconst v = <div>hi</div>\n</script>\n<template/>')
  assert.equal(tsx.jsx, true)
  assert.equal(tsx.text.includes('const v = <div>hi</div>'), true)
  // script 首行本身保持空行/长度：脚本正文的行号与原文件一致。
  assert.equal(app.text.split('\n').indexOf('function outer() { return new LocalChild().exec() + sfcHelper() }'),
    APP.split('\n').indexOf('function outer() { return new LocalChild().exec() + sfcHelper() }'))
})

test('callHierarchyPrepare: functions, methods, arrows, object methods, call sites and enclosing scope', async () => {
  const { provider, workspace } = providerWith()
  const outerItem = (await callAt(provider, 'src/App.vue', posOf(APP, 'function outer', 'function '.length)))[0]
  assert.equal(outerItem.name, 'outer')
  assert.equal(outerItem.kind, 'function')
  assert.equal(outerItem.uri, 'src/App.vue')
  assert.deepEqual(outerItem.selectionRange, {
    start: posOf(APP, 'function outer', 'function '.length),
    end: posOf(APP, 'function outer', 'function '.length + 'outer'.length),
  })
  const outerStart = posOf(APP, 'function outer')
  const outerEnd = posOf(APP, 'function outer() { return new LocalChild().exec() + sfcHelper() }', 'function outer() { return new LocalChild().exec() + sfcHelper() }'.length)
  assert.deepEqual(outerItem.range, { start: outerStart, end: outerEnd })
  assert.equal(outerItem.data.schema, 'dsh.vue.hierarchy.v1')
  assert.equal(outerItem.data.type, 'call')
  assert.equal(outerItem.data.uri, 'src/App.vue')
  assert.equal(outerItem.data.name, 'outer')

  // 点调用点（符号解析）→ 返回被调函数声明（跨文件到 helper.ts）。
  const greetFromCall = (await callAt(provider, 'src/App.vue', posOf(APP, "greet('ada')", 0)))[0]
  assert.equal(greetFromCall.name, 'greet')
  assert.equal(greetFromCall.uri, 'src/helper.ts')
  assert.equal(greetFromCall.kind, 'function')

  // 光标在函数体空白/关键字里 → 最近的具名函数。
  const insideOuter = (await callAt(provider, 'src/App.vue', posOf(APP, 'function outer', 'function outer() { '.length)))[0]
  assert.equal(insideOuter.name, 'outer')
  assert.equal(insideOuter.uri, 'src/App.vue')

  // 类方法。
  const execItem = (await callAt(provider, 'src/App.vue', posOf(APP, '  exec()', 2)))[0]
  assert.equal(execItem.name, 'exec')
  assert.equal(execItem.kind, 'method')
  assert.equal(execItem.detail, 'LocalChild')
  assert.equal(execItem.uri, 'src/App.vue')

  // 箭头函数变量。
  const arrowItem = (await callAt(provider, 'src/App.vue', posOf(APP, 'const arrow', 'const '.length)))[0]
  assert.equal(arrowItem.name, 'arrow')
  assert.equal(arrowItem.kind, 'function')
  assert.equal(arrowItem.uri, 'src/App.vue')
  assert.equal(arrowItem.data.name, 'arrow')

  // 对象字面量方法（对象变量名作为 detail）。
  const workItem = (await callAt(provider, 'src/App.vue', posOf(APP, 'work()', 0)))[0]
  assert.equal(workItem.name, 'work')
  assert.equal(workItem.kind, 'method')
  assert.equal(workItem.detail, 'obj')
  assert.equal(workItem.uri, 'src/App.vue')

  // 模板位置：脚本解析不覆盖模板，返回空（不伪造位置）。
  const templatePos = posOf(APP, '{{ outer() }}', '{{ '.length)
  assert.deepEqual(await callAt(provider, 'src/App.vue', templatePos), [])
  // 顶层普通变量位置 / 越界位置 → 空。
  assert.deepEqual(await callAt(provider, 'src/App.vue', { line: 0, character: 0 }), [])
  assert.deepEqual(await callAt(provider, 'src/App.vue', { line: 9999, character: 0 }), [])
  assert.deepEqual(await callAt(provider, 'src/missing.vue', { line: 0, character: 0 }), [])
  // 越界 uri（.. / 工作区外绝对路径）→ 空。
  assert.deepEqual(await callAt(provider, '../outside.vue', { line: 0, character: 0 }), [])
  assert.deepEqual(await callAt(provider, '/outside/out.vue', { line: 0, character: 0 }), [])

  // 读取只经 workspace 端口，且包含跨文件源码（.vue / .ts）。
  assert.ok(workspace.readFiles().includes('src/App.vue'))
  assert.ok(workspace.readFiles().includes('src/helper.ts'))
  assert.ok(workspace.readFiles().includes('src/util.vue'))
  assert.ok(workspace.calls.some(([kind]) => kind === 'list'))
})

test('callHierarchy incoming/outgoing: cross-file call graph, fromRanges, data round-trip and data-less fallback', async () => {
  const { provider } = providerWith()
  const ctx = makeCtx()
  const outer = (await callAt(provider, 'src/App.vue', posOf(APP, 'function outer', 'function '.length)))[0]
  const exec = (await callAt(provider, 'src/App.vue', posOf(APP, '  exec()', 2)))[0]
  const greet = (await callAt(provider, 'src/App.vue', posOf(APP, "greet('ada')", 0)))[0]
  const arrow = (await callAt(provider, 'src/App.vue', posOf(APP, 'const arrow', 'const '.length)))[0]
  const work = (await callAt(provider, 'src/App.vue', posOf(APP, 'work()', 0)))[0]
  const deepCall = (await callAt(provider, 'src/App.vue', posOf(APP, 'deepCall()', 0)))[0]
  assert.equal(deepCall.name, 'deepCall')
  assert.equal(deepCall.uri, 'src/deep.ts')

  // outgoing outer → LocalChild.exec + util.vue 的 sfcHelper（跨 .vue import）。
  const outerOutgoing = await provider.handle('callHierarchyOutgoingCalls', 1, { item: outer }, ctx)
  assert.deepEqual(
    outerOutgoing.map((entry) => [entry.to.name, entry.to.uri]),
    [
      ['exec', 'src/App.vue'],
      ['sfcHelper', 'src/util.vue'],
    ],
  )
  const execEdge = outerOutgoing.find((entry) => entry.to.name === 'exec')
  const execCallPos = posOf(APP, 'new LocalChild().exec()', 'new LocalChild().'.length)
  assert.deepEqual(execEdge.fromRanges, [
    {
      start: execCallPos,
      end: { line: execCallPos.line, character: execCallPos.character + 'exec'.length },
    },
  ])
  const sfcEdge = outerOutgoing.find((entry) => entry.to.name === 'sfcHelper')
  const sfcCallPos = posOf(APP, 'sfcHelper()', 0)
  assert.deepEqual(sfcEdge.fromRanges, [
    {
      start: sfcCallPos,
      end: { line: sfcCallPos.line, character: sfcCallPos.character + 'sfcHelper'.length },
    },
  ])

  // outgoing exec（LocalChild 方法）→ greet / Base.run / deepCall / helperOnly（跨文件）。
  const execOutgoing = await provider.handle('callHierarchyOutgoingCalls', 1, { item: exec }, ctx)
  assert.deepEqual(
    execOutgoing.map((entry) => [entry.to.name, entry.to.uri]),
    [
      ['deepCall', 'src/deep.ts'],
      ['run', 'src/helper.ts'],
      ['greet', 'src/helper.ts'],
      ['helperOnly', 'src/helper.ts'],
    ],
  )
  const runEdge = execOutgoing.find((entry) => entry.to.name === 'run')
  assert.equal(runEdge.to.kind, 'method')
  assert.equal(runEdge.to.detail, 'Base')
  assert.equal(execOutgoing.every((entry) => entry.fromRanges.length >= 1), true)

  // outgoing arrow → greet（跨文件）。
  const arrowOutgoing = await provider.handle('callHierarchyOutgoingCalls', 1, { item: arrow }, ctx)
  assert.deepEqual(
    arrowOutgoing.map((entry) => [entry.to.name, entry.to.uri]),
    [['greet', 'src/helper.ts']],
  )
  // outgoing work → greet。
  const workOutgoing = await provider.handle('callHierarchyOutgoingCalls', 1, { item: work }, ctx)
  assert.deepEqual(
    workOutgoing.map((entry) => [entry.to.name, entry.to.uri]),
    [['greet', 'src/helper.ts']],
  )

  // incoming greet ← LocalChild.exec / arrow / work（同文件不同函数，fromRanges 指向调用点）。
  const greetIncoming = await provider.handle('callHierarchyIncomingCalls', 1, { item: greet }, ctx)
  assert.deepEqual(
    greetIncoming.map((entry) => [entry.from.name, entry.from.uri, entry.from.kind]),
    [
      ['exec', 'src/App.vue', 'method'],
      ['arrow', 'src/App.vue', 'function'],
      ['work', 'src/App.vue', 'method'],
    ],
  )
  const execIncomingEdge = greetIncoming.find((entry) => entry.from.name === 'exec')
  const greetCallPos = posOf(APP, "greet('ada')", 0)
  assert.deepEqual(execIncomingEdge.fromRanges[0].start, greetCallPos)

  // incoming sfcHelper ← outer（util.vue 是 .vue 的普通 <script> 导出）。
  const utilItem = (await callAt(provider, 'src/util.vue', posOf(UTIL, 'sfcHelper', 0)))[0]
  assert.equal(utilItem.name, 'sfcHelper')
  assert.equal(utilItem.uri, 'src/util.vue')
  const sfcIncoming = await provider.handle('callHierarchyIncomingCalls', 1, { item: utilItem }, ctx)
  assert.deepEqual(
    sfcIncoming.map((entry) => [entry.from.name, entry.from.uri]),
    [['outer', 'src/App.vue']],
  )

  // incoming helperOnly ← exec（App.vue）+ deepCall（deep.ts，跨 .ts）。
  const helperOnly = (await callAt(provider, 'src/helper.ts', posOf(HELPER, 'helperOnly', 0)))[0]
  const helperIncoming = await provider.handle('callHierarchyIncomingCalls', 1, { item: helperOnly }, ctx)
  assert.deepEqual(
    helperIncoming.map((entry) => [entry.from.name, entry.from.uri]),
    [
      ['exec', 'src/App.vue'],
      ['deepCall', 'src/deep.ts'],
    ],
  )

  // 条目原样回传（JSON clone 保留 data）与去掉 data 后的重定位都工作。
  const cloned = JSON.parse(JSON.stringify(outer))
  const viaClone = await provider.handle('callHierarchyOutgoingCalls', 1, { item: cloned }, ctx)
  assert.deepEqual(viaClone.map((entry) => entry.to.name), ['exec', 'sfcHelper'])
  const withoutData = JSON.parse(JSON.stringify(outer))
  delete withoutData.data
  const viaNoData = await provider.handle('callHierarchyOutgoingCalls', 1, { item: withoutData }, ctx)
  assert.deepEqual(viaNoData.map((entry) => entry.to.name), ['exec', 'sfcHelper'])
  // data 与范围不符时也按 uri + selectionRange 重新定位。
  const wrongData = { ...JSON.parse(JSON.stringify(exec)), data: { schema: 'dsh.vue.hierarchy.v1', type: 'call', key: 'nope', uri: 'x', name: 'x' } }
  const viaWrongData = await provider.handle('callHierarchyOutgoingCalls', 1, { item: wrongData }, ctx)
  assert.deepEqual(viaWrongData.map((entry) => entry.to.name).sort(), ['deepCall', 'greet', 'helperOnly', 'run'])

  // 未知条目 / 外部 URI / 缺失项 → 空数组（不伪造、不抛）。
  assert.deepEqual(
    await provider.handle('callHierarchyIncomingCalls', 1, { item: { ...outer, uri: 'src/none.vue', data: undefined } }, ctx),
    [],
  )
  assert.deepEqual(
    await provider.handle('callHierarchyOutgoingCalls', 1, { item: { ...outer, uri: '../x.vue' } }, ctx),
    [],
  )
})

// ─────────────────────────── 类型层次 ───────────────────────────

test('typeHierarchy: prepare, supertypes and direct subtypes across files (extends / implements)', async () => {
  const { provider } = providerWith()
  const ctx = makeCtx()
  const derived = (await typeAt(provider, 'src/helper.ts', posOf(HELPER, 'Derived extends', 0)))[0]
  assert.equal(derived.name, 'Derived')
  assert.equal(derived.kind, 'class')
  assert.equal(derived.uri, 'src/helper.ts')
  assert.equal(derived.data.schema, 'dsh.vue.hierarchy.v1')
  assert.equal(derived.data.type, 'type')
  assert.deepEqual(derived.selectionRange, {
    start: posOf(HELPER, 'Derived extends', 0),
    end: { line: posOf(HELPER, 'Derived extends', 0).line, character: posOf(HELPER, 'Derived extends', 0).character + 'Derived'.length },
  })

  const supers = await provider.handle('typeHierarchySupertypes', 1, { item: derived }, ctx)
  assert.deepEqual(
    supers.map((entry) => [entry.name, entry.kind, entry.uri]),
    [
      ['Base', 'class', 'src/helper.ts'],
      ['Greeter', 'interface', 'src/helper.ts'],
    ],
  )

  // subtypes(Base)：直接继承的 Derived（helper.ts）与 LocalChild（App.vue）。
  const base = (await typeAt(provider, 'src/helper.ts', posOf(HELPER, 'Base {', 0)))[0]
  assert.equal(base.name, 'Base')
  const baseSubs = await provider.handle('typeHierarchySubtypes', 1, { item: base }, ctx)
  assert.deepEqual(
    baseSubs.map((entry) => [entry.name, entry.kind, entry.uri]),
    [
      ['LocalChild', 'class', 'src/App.vue'],
      ['Derived', 'class', 'src/helper.ts'],
    ],
  )
  // subtypes(Derived)：DeepDerived（deep.ts 跨文件）。
  const derivedSubs = await provider.handle('typeHierarchySubtypes', 1, { item: derived }, ctx)
  assert.deepEqual(
    derivedSubs.map((entry) => [entry.name, entry.kind, entry.uri]),
    [['DeepDerived', 'class', 'src/deep.ts']],
  )
  // Greeter interface 被 Derived implement。
  const greeter = (await typeAt(provider, 'src/helper.ts', posOf(HELPER, 'Greeter {', 0)))[0]
  assert.equal(greeter.kind, 'interface')
  const greeterSubs = await provider.handle('typeHierarchySubtypes', 1, { item: greeter }, ctx)
  assert.deepEqual(
    greeterSubs.map((entry) => [entry.name, entry.kind, entry.uri]),
    [['Derived', 'class', 'src/helper.ts']],
  )

  // 光标在 extends Base 的引用处 → 解析到 Base 声明；supertypes 为空；subtypes 为 Derived/LocalChild。
  const baseRef = (await typeAt(provider, 'src/App.vue', posOf(APP, 'class LocalChild extends Base', 'class LocalChild extends '.length)))[0]
  assert.equal(baseRef.name, 'Base')
  assert.equal(baseRef.uri, 'src/helper.ts')
  assert.deepEqual(await provider.handle('typeHierarchySupertypes', 1, { item: baseRef }, ctx), [])
  assert.deepEqual(
    (await provider.handle('typeHierarchySubtypes', 1, { item: baseRef }, ctx)).map((entry) => entry.name),
    ['LocalChild', 'Derived'],
  )

  // 条目原样回传 / 去掉 data 后按 selectionRange 重定位。
  const clone = JSON.parse(JSON.stringify(derived))
  assert.deepEqual(
    (await provider.handle('typeHierarchySupertypes', 1, { item: clone }, ctx)).map((entry) => entry.name),
    ['Base', 'Greeter'],
  )
  delete clone.data
  assert.deepEqual(
    (await provider.handle('typeHierarchySupertypes', 1, { item: clone }, ctx)).map((entry) => entry.name),
    ['Base', 'Greeter'],
  )

  // 模板位置 / 普通变量位置 / 未知条目 → 空（不伪造）。
  assert.deepEqual(await typeAt(provider, 'src/App.vue', posOf(APP, '{{ outer() }}', '{{ '.length)), [])
  assert.deepEqual(await typeAt(provider, 'src/App.vue', posOf(APP, 'const arrow', 'const '.length)), [])
  assert.deepEqual(
    await provider.handle('typeHierarchySupertypes', 1, { item: { ...derived, uri: 'src/missing.vue', data: undefined } }, ctx),
    [],
  )
  assert.deepEqual(
    await provider.handle('typeHierarchySubtypes', 1, { item: { ...derived, uri: '../x.vue' } }, ctx),
    [],
  )
})

test('constructor call hierarchy: prepare on new/class name, incoming and outgoing edges', async () => {
  const files = {
    'src/master.ts': `export class Service {
  constructor(private readonly name: string) {}
  run() { return this.name }
}
export function start() { return new Service('x').run() }
`,
  }
  const { provider, workspace } = providerWith(files)
  const text = files['src/master.ts']
  const ctx = makeCtx()
  const prepareAtNew = await callAt(provider, 'src/master.ts', posOf(text, "new Service('x')", 'new '.length), ctx)
  assert.equal(prepareAtNew.length, 1)
  assert.equal(prepareAtNew[0].name, 'constructor')
  assert.equal(prepareAtNew[0].kind, 'constructor')
  assert.equal(prepareAtNew[0].detail, 'Service')
  const ctor = prepareAtNew[0]
  const outgoing = await provider.handle('callHierarchyOutgoingCalls', 1, { item: ctor }, ctx)
  assert.deepEqual(outgoing, [])
  const incoming = await provider.handle('callHierarchyIncomingCalls', 1, { item: ctor }, ctx)
  assert.deepEqual(
    incoming.map((entry) => [entry.from.name, entry.from.uri]),
    [['start', 'src/master.ts']],
  )
  const start = (await callAt(provider, 'src/master.ts', posOf(text, 'function start', 'function '.length), ctx))[0]
  const startOutgoing = await provider.handle('callHierarchyOutgoingCalls', 1, { item: start }, ctx)
  assert.deepEqual(
    startOutgoing.map((entry) => [entry.to.name, entry.to.kind]),
    [
      ['constructor', 'constructor'],
      ['run', 'method'],
    ],
  )
  assert.ok(workspace.readFiles().includes('src/master.ts'))
})

// ─────────────────────────── 权限 / 取消 / 错误 ───────────────────────────

test('missing workspace port / aborted signal / unknown feature & version give readable ProviderError', async () => {
  const ctx = makeCtx()
  const noPorts = createVueHierarchyProvider({ ports: () => ({}) })
  let error = await rejectionOf(callAt(noPorts, 'src/App.vue', { line: 0, character: 0 }))
  assert.ok(error instanceof ProviderError)
  assert.equal(error.failure.providerId, PROVIDER_ID)
  assert.equal(error.failure.domain, 'permission')
  assert.equal(error.failure.code, 'permission-denied')
  assert.match(error.failure.message, /project\.read/u)

  // ports getter 抛错 → permission-denied 可读信息。
  const throwingPorts = createVueHierarchyProvider({
    ports: () => {
      throw new Error('ports exploded')
    },
  })
  error = await rejectionOf(callAt(throwingPorts, 'src/App.vue', { line: 0, character: 0 }))
  assert.equal(error.failure.domain, 'permission')
  assert.match(error.failure.message, /ports exploded/u)

  // signal 已中止 → cancelled，不读工作区（workspace 不提供端口也不会到权限错误）。
  const { provider, workspace } = providerWith()
  const controller = new AbortController()
  controller.abort()
  error = await rejectionOf(callAt(provider, 'src/App.vue', { line: 1, character: 0 }, makeCtx({ signal: controller.signal })))
  assert.equal(error.failure.providerId, PROVIDER_ID)
  assert.equal(error.failure.code, 'cancelled')
  assert.equal(workspace.calls.length, 0)

  // 非层级 feature / 非 1 版本 → unsupported。
  error = await rejectionOf(provider.handle('hover', 1, {}, ctx))
  assert.equal(error.failure.code, 'unsupported')
  error = await rejectionOf(provider.handle('callHierarchyPrepare', 2, { uri: 'src/App.vue', position: { line: 0, character: 0 } }, ctx))
  assert.equal(error.failure.code, 'unsupported')
})
