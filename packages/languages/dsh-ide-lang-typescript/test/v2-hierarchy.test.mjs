/**
 * TypeScript / JavaScript 原生层级 provider（`typescript#hierarchy`）测试。
 *
 * 使用**真实的 TypeScript compiler API**（仓库 devDependency）在内存 CompilerHost 上
 * 解析 fixture 源码（不 mock 符号解析）；覆盖：
 * - manifest / dsh-pack / descriptor / feature 解析：6 个层级 feature 只由
 *   native-semantic provider 提供（language-server 不声明，避免服务器不握手时无候选）；
 * - callHierarchyPrepare：函数声明 / 方法 / 箭头变量 / 调用点 / JS；跨文件相对 import；
 * - incoming / outgoing：调用者、被调用者、fromRanges（0-based 行列）、方法接收者类型、
 *   发现重复调用合并、外部调用省略、条目 JSON 往返后再请求；
 * - typeHierarchyPrepare / supertypes / subtypes：class / interface、extends / implements、
 *   跨文件（含 `./x` 与 `./x.js` 形态）、JS class；
 * - 权限 / 缺 TS API / 取消 / 不支持 feature 的可读失败；
 * - 真实 `LanguagePlatform` + `createNodePorts` + `registerTypeScriptV2` 在临时目录
 *   真实 TS/JS 文件上的端到端 `requestFeature`（默认 SDK loader 接线）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const LIB = process.env.TYPESCRIPT_V2_LIB ?? '../lib'
const ROOT = '/work/app'
const PROVIDER_ID = 'typescript#hierarchy'

const tsModule = await import('typescript')
const ts = tsModule.default ?? tsModule
const v2 = await import(`${LIB}/v2/index.js`)

const MATH_TS = `export function add(a: number, b: number): number {
  return a + b
}

export function usesAdd(): number {
  return add(1, 2)
}

export class Base {
  greet(): string {
    return 'hi'
  }
}

export interface Greeter {
  greet(): string
}

export class Derived extends Base implements Greeter {
  run(): string {
    return this.greet()
  }
}

// top-level comment
`

const API_TS = `export const arrow = (x: number): number => x + 1
`

const OTHER_TS = `import { add, Base, Derived, type Greeter } from './math'
import { arrow } from './api'

export function compute(): number {
  return add(2, 3)
}

export function callsCompute(): number {
  return compute()
}

export function callsArrow(): number {
  return arrow(10)
}

export class Outer extends Derived {}

export interface SpecialGreeter extends Greeter {}
`

const SUB_TS = `import { Outer } from './other'

export class Deep extends Outer {
  ping(): string {
    return 'pong'
  }
}
`

const JS_UTIL = `export function double(x) {
  return x * 2
}
`

const JS_APP = `import { double } from './util.js'

export function run() {
  return double(3)
}

export class JsBase {}
export class JsChild extends JsBase {}
`

const FILES = {
  'src/math.ts': MATH_TS,
  'src/api.ts': API_TS,
  'src/other.ts': OTHER_TS,
  'src/sub.ts': SUB_TS,
  'js/util.js': JS_UTIL,
  'js/app.js': JS_APP,
}

/** 内存工作区端口。 */
function workspaceOf(files) {
  const map = new Map(Object.entries(files))
  const isDir = (uri) => [...map.keys()].some((key) => key.startsWith(`${uri}/`))
  return {
    async list(uri) {
      const prefix = uri === '' ? '' : `${uri}/`
      const children = new Map()
      for (const key of map.keys()) {
        if (!key.startsWith(prefix)) continue
        const rest = key.slice(prefix.length)
        const [first, ...remaining] = rest.split('/')
        if (first === undefined || first === '') continue
        const childUri = prefix === '' ? first : `${prefix}${first}`
        children.set(childUri, {
          uri: childUri,
          name: first,
          kind: remaining.length > 0 ? 'directory' : 'file',
        })
      }
      return [...children.values()]
    },
    async readFile(uri) {
      return map.get(uri)
    },
    async exists(uri) {
      return map.has(uri) || isDir(uri)
    },
    async search() {
      return []
    },
  }
}

function providerWith({ files = FILES, loader = async () => ts } = {}) {
  const workspace = workspaceOf(files)
  const provider = v2.createTypeScriptHierarchyProvider({
    ports: () => ({ workspace }),
    ...(loader === undefined ? {} : { loadTypeScript: loader }),
  })
  return { provider, workspace }
}

function callCtx(providerId = PROVIDER_ID, root = ROOT, extra = {}) {
  return {
    root,
    providerId,
    signal: extra.signal ?? new AbortController().signal,
    log: () => {},
  }
}

/** 在文本里定位 needle（可再定位 anchor 内的 target）→ 0-based Position。 */
function positionOf(text, anchor, target = anchor) {
  const anchorIndex = text.indexOf(anchor)
  if (anchorIndex === -1) throw new Error(`fixture missing anchor "${anchor}"`)
  const offsetInAnchor = anchor.indexOf(target)
  if (offsetInAnchor === -1) throw new Error(`anchor "${anchor}" does not contain "${target}"`)
  const index = anchorIndex + offsetInAnchor
  const before = text.slice(0, index).split('\n')
  return { line: before.length - 1, character: before[before.length - 1].length }
}

function lineOf(text, needle) {
  const index = text.indexOf(needle)
  if (index === -1) throw new Error(`fixture missing "${needle}"`)
  return text.slice(0, index).split('\n').length - 1
}

async function callHierarchy(provider, feature, root, request) {
  return await provider.handle(
    feature,
    1,
    request,
    callCtx(PROVIDER_ID, root),
  )
}

// ─────────────────────────── manifest / 解析 / 注册 ───────────────────────────

test('★ manifest & 注册：6 个层级 feature 由 typescript#hierarchy（native-semantic）提供，language-server 不声明', async () => {
  const pack = JSON.parse(readFileSync(new URL('../dsh-pack.json', import.meta.url), 'utf8'))
  assert.deepEqual(v2.TYPESCRIPT_V2_MANIFEST, pack)
  const hierarchy = pack.providers.find((provider) => provider.id === 'hierarchy')
  assert.deepEqual(hierarchy, {
    id: 'hierarchy',
    name: 'TypeScript hierarchy',
    role: 'native-semantic',
    scope: 'language',
    languages: ['javascript', 'typescript'],
    features: [
      { id: 'callHierarchyPrepare', version: 1 },
      { id: 'callHierarchyIncomingCalls', version: 1 },
      { id: 'callHierarchyOutgoingCalls', version: 1 },
      { id: 'typeHierarchyPrepare', version: 1 },
      { id: 'typeHierarchySupertypes', version: 1 },
      { id: 'typeHierarchySubtypes', version: 1 },
    ],
    availability: 'auto',
  })
  assert.deepEqual(v2.TYPESCRIPT_HIERARCHY_FEATURES, hierarchy.features)
  for (const feature of hierarchy.features) {
    assert.equal(v2.hierarchyFeaturesInclude(feature.id, 1), true)
  }
  assert.equal(v2.hierarchyFeaturesInclude('hover', 1), false)

  // language-server 的真实握手（本机 typescript-language-server 6.1.0）不含层级能力位，
  // 所以它不声明这 6 项；原生 provider 是唯一候选。
  const server = pack.providers.find((provider) => provider.id === 'language-server')
  const serverFeatureIds = server.features.map((feature) => feature.id)
  for (const feature of hierarchy.features) {
    assert.ok(!serverFeatureIds.includes(feature.id), `language-server 不应声明 ${feature.id}`)
  }

  const descriptor = v2.typescriptProviderDescriptor('hierarchy')
  assert.equal(descriptor.id, PROVIDER_ID)
  assert.equal(descriptor.role, 'native-semantic')
  assert.equal(descriptor.name, 'TypeScript hierarchy')
  assert.deepEqual(descriptor.languages, ['javascript', 'typescript'])
  assert.deepEqual(descriptor.features, hierarchy.features)
  assert.equal(descriptor.availability, 'auto')

  const provider = v2.createTypeScriptHierarchyProvider()
  assert.equal(provider.id, PROVIDER_ID)
  assert.equal(provider.role, 'native-semantic')
  assert.deepEqual(provider.features, hierarchy.features)
  assert.equal(typeof provider.handle, 'function')

  const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
  const platform = new LanguagePlatform()
  const registration = v2.registerTypeScriptV2(platform)
  try {
    assert.equal(platform.reconcile('typescript').ok, true)
    assert.ok(platform.providers().some((entry) => entry.descriptor.id === PROVIDER_ID))
    for (const languageId of ['typescript', 'javascript']) {
      for (const feature of hierarchy.features) {
        assert.deepEqual(
          platform.resolveFeatureProviders(feature.id, 1, languageId),
          [PROVIDER_ID],
          `${feature.id} @ ${languageId}`,
        )
      }
    }
    // 其它 feature 仍归 language-server / test 角色，未被层级 provider 抢走。
    assert.deepEqual(platform.resolveFeatureProviders('definition', 1, 'typescript'), [
      'typescript#language-server',
    ])
    assert.deepEqual(platform.resolveFeatureProviders('codeActions', 1, 'typescript'), [
      'typescript#language-server',
    ])
    assert.deepEqual(
      platform.resolveRoleProviders('test', { languageId: 'typescript', capability: 'discover' }),
      ['typescript#test'],
    )
  } finally {
    registration.dispose()
    platform.dispose()
  }
})

// ─────────────────────────── 调用层次 ───────────────────────────

test('★ callHierarchy：函数 / 方法 / 箭头 / JS 的 prepare → incoming / outgoing（跨文件相对 import、0-based range）', async () => {
  const { provider } = providerWith()

  // 1) 光标在调用点 add(2, 3) → 解析到 src/math.ts 的 add 声明。
  const addAtCall = positionOf(OTHER_TS, 'add(2, 3)', 'add')
  const addItems = await callHierarchy(provider, 'callHierarchyPrepare', ROOT, {
    uri: 'src/other.ts',
    position: addAtCall,
  })
  assert.equal(addItems.length, 1)
  const addItem = addItems[0]
  assert.equal(addItem.name, 'add')
  assert.equal(addItem.kind, 'function')
  assert.equal(addItem.uri, 'src/math.ts')
  assert.deepEqual(addItem.selectionRange, {
    start: positionOf(MATH_TS, 'export function add', 'add'),
    end: {
      line: lineOf(MATH_TS, 'export function add'),
      character: positionOf(MATH_TS, 'export function add', 'add').character + 'add'.length,
    },
  })
  assert.equal(addItem.range.start.line, lineOf(MATH_TS, 'export function add'))
  assert.equal(addItem.data, undefined)

  // 声明名上 prepare 得到同一 item。
  const addItemsAtDecl = await callHierarchy(provider, 'callHierarchyPrepare', ROOT, {
    uri: 'src/math.ts',
    position: positionOf(MATH_TS, 'export function add', 'add'),
  })
  assert.deepEqual(addItemsAtDecl, [addItem])

  // 2) incoming(add)：usesAdd（同文件） + compute（跨文件 import），fromRanges 是真实调用点。
  const addIncoming = await callHierarchy(provider, 'callHierarchyIncomingCalls', ROOT, { item: addItem })
  assert.deepEqual(addIncoming.map((call) => call.from.name).sort(), ['compute', 'usesAdd'])
  const fromUsesAdd = addIncoming.find((call) => call.from.name === 'usesAdd')
  const fromCompute = addIncoming.find((call) => call.from.name === 'compute')
  assert.equal(fromUsesAdd.from.uri, 'src/math.ts')
  assert.equal(fromCompute.from.uri, 'src/other.ts')
  assert.deepEqual(fromUsesAdd.fromRanges, [
    {
      start: positionOf(MATH_TS, 'return add(1, 2)', 'add'),
      end: {
        line: lineOf(MATH_TS, 'return add(1, 2)'),
        character: positionOf(MATH_TS, 'return add(1, 2)', 'add').character + 'add'.length,
      },
    },
  ])
  assert.deepEqual(fromCompute.fromRanges, [
    {
      start: positionOf(OTHER_TS, 'return add(2, 3)', 'add'),
      end: {
        line: lineOf(OTHER_TS, 'return add(2, 3)'),
        character: positionOf(OTHER_TS, 'return add(2, 3)', 'add').character + 'add'.length,
      },
    },
  ])

  // 3) outgoing(compute)：compute 调用 add；callsCompute 调用 compute（间接调用不在 outgoing 里）。
  const computeItem = await callHierarchy(provider, 'callHierarchyPrepare', ROOT, {
    uri: 'src/other.ts',
    position: positionOf(OTHER_TS, 'return compute()', 'compute'),
  })
  assert.equal(computeItem.length, 1)
  assert.equal(computeItem[0].name, 'compute')
  const computeOutgoing = await callHierarchy(provider, 'callHierarchyOutgoingCalls', ROOT, {
    item: computeItem[0],
  })
  assert.deepEqual(computeOutgoing.map((call) => call.to.name), ['add'])
  assert.equal(computeOutgoing[0].to.uri, 'src/math.ts')
  assert.deepEqual(computeOutgoing[0].fromRanges, [
    {
      start: positionOf(OTHER_TS, 'return add(2, 3)', 'add'),
      end: {
        line: lineOf(OTHER_TS, 'return add(2, 3)'),
        character: positionOf(OTHER_TS, 'return add(2, 3)', 'add').character + 'add'.length,
      },
    },
  ])
  const addOutgoing = await callHierarchy(provider, 'callHierarchyOutgoingCalls', ROOT, { item: addItem })
  assert.deepEqual(addOutgoing, [], 'add body has no workspace calls')

  // 4) 方法：光标在 this.greet() → Base.greet（method, detail Base）；incoming 来自 Derived.run；outgoing(Derived.run) → greet。
  const greetAtCall = await callHierarchy(provider, 'callHierarchyPrepare', ROOT, {
    uri: 'src/math.ts',
    position: positionOf(MATH_TS, 'return this.greet()', 'greet'),
  })
  assert.equal(greetAtCall.length, 1)
  const greetItem = greetAtCall[0]
  assert.equal(greetItem.name, 'greet')
  assert.equal(greetItem.kind, 'method')
  assert.equal(greetItem.detail, 'Base')
  assert.equal(greetItem.uri, 'src/math.ts')
  const greetIncoming = await callHierarchy(provider, 'callHierarchyIncomingCalls', ROOT, { item: greetItem })
  assert.deepEqual(greetIncoming.map((call) => [call.from.name, call.from.detail, call.from.uri]), [
    ['run', 'Derived', 'src/math.ts'],
  ])
  assert.equal(greetIncoming[0].fromRanges.length, 1)
  assert.equal(greetIncoming[0].fromRanges[0].start.line, lineOf(MATH_TS, 'return this.greet()'))

  const runItem = await callHierarchy(provider, 'callHierarchyPrepare', ROOT, {
    uri: 'src/math.ts',
    position: positionOf(MATH_TS, 'run(): string', 'run'),
  })
  assert.equal(runItem[0].name, 'run')
  assert.equal(runItem[0].detail, 'Derived')
  const runOutgoing = await callHierarchy(provider, 'callHierarchyOutgoingCalls', ROOT, { item: runItem[0] })
  assert.deepEqual(runOutgoing.map((call) => [call.to.name, call.to.detail]), [['greet', 'Base']])
  assert.equal(runOutgoing[0].fromRanges[0].start.line, lineOf(MATH_TS, 'return this.greet()'))

  // 5) 箭头函数变量（跨文件 import from './api'）。
  const arrowItem = await callHierarchy(provider, 'callHierarchyPrepare', ROOT, {
    uri: 'src/other.ts',
    position: positionOf(OTHER_TS, 'return arrow(10)', 'arrow'),
  })
  assert.equal(arrowItem.length, 1)
  assert.equal(arrowItem[0].name, 'arrow')
  assert.equal(arrowItem[0].kind, 'function')
  assert.equal(arrowItem[0].uri, 'src/api.ts')
  const arrowIncoming = await callHierarchy(provider, 'callHierarchyIncomingCalls', ROOT, { item: arrowItem[0] })
  assert.deepEqual(arrowIncoming.map((call) => call.from.name), ['callsArrow'])
  assert.equal(arrowIncoming[0].from.uri, 'src/other.ts')

  // 6) JavaScript 项目（ESM + './util.js' 相对 import）。
  const doubleItem = await callHierarchy(provider, 'callHierarchyPrepare', ROOT, {
    uri: 'js/app.js',
    position: positionOf(JS_APP, 'return double(3)', 'double'),
  })
  assert.equal(doubleItem.length, 1)
  assert.equal(doubleItem[0].name, 'double')
  assert.equal(doubleItem[0].kind, 'function')
  assert.equal(doubleItem[0].uri, 'js/util.js')
  const doubleIncoming = await callHierarchy(provider, 'callHierarchyIncomingCalls', ROOT, { item: doubleItem[0] })
  assert.deepEqual(doubleIncoming.map((call) => call.from.name), ['run'])
  assert.equal(doubleIncoming[0].from.uri, 'js/app.js')
  const jsRun = await callHierarchy(provider, 'callHierarchyPrepare', ROOT, {
    uri: 'js/app.js',
    position: positionOf(JS_APP, 'export function run', 'run'),
  })
  const jsRunOutgoing = await callHierarchy(provider, 'callHierarchyOutgoingCalls', ROOT, { item: jsRun[0] })
  assert.deepEqual(jsRunOutgoing.map((call) => call.to.name), ['double'])

  // 7) JSON 往返（客户端原样回传 item）后结果不变。
  const roundTripped = JSON.parse(JSON.stringify(addItem))
  const addIncomingAgain = await callHierarchy(provider, 'callHierarchyIncomingCalls', ROOT, {
    item: roundTripped,
  })
  assert.deepEqual(addIncomingAgain, addIncoming)

  // 8) 没有可命名函数的位置 → []（不伪造条目）。
  const none = await callHierarchy(provider, 'callHierarchyPrepare', ROOT, {
    uri: 'src/math.ts',
    position: positionOf(MATH_TS, '// top-level comment', 'top-level'),
  })
  assert.deepEqual(none, [])
})

test('★ incoming / outgoing 边界：外部 / 无法解析的调用省略；同名方法按接收者符号区分', async () => {
  const files = {
    'src/a.ts': `export class Alpha {
  ping(): string { return 'a' }
}
export class Beta {
  ping(): string { return 'b' }
}
export function use(alpha: Alpha, beta: Beta, helper: (x: number) => number): string {
  console.log(alpha.ping())
  helper(1)
  return beta.ping()
}
`,
  }
  const { provider } = providerWith({ files })
  const useItem = await callHierarchy(provider, 'callHierarchyPrepare', ROOT, {
    uri: 'src/a.ts',
    position: positionOf(files['src/a.ts'], 'console.log', 'console'),
  })
  // 光标在无法解析到工作区声明的外部符号（console）→ 不返回外部条目，回退到所在的工作区函数。
  assert.equal(useItem.length, 1)
  assert.equal(useItem[0].name, 'use')

  const useDecl = await callHierarchy(provider, 'callHierarchyPrepare', ROOT, {
    uri: 'src/a.ts',
    position: positionOf(files['src/a.ts'], 'export function use', 'use'),
  })
  const outgoing = await callHierarchy(provider, 'callHierarchyOutgoingCalls', ROOT, { item: useDecl[0] })
  assert.deepEqual(
    outgoing.map((call) => [call.to.name, call.to.detail]),
    [['ping', 'Alpha'], ['ping', 'Beta']],
    'console.log / 参数 helper 无法解析到工作区声明，应省略；Alpha.ping 与 Beta.ping 不混',
  )
  const alphaPing = outgoing.find((call) => call.to.detail === 'Alpha')
  assert.equal(alphaPing.to.uri, 'src/a.ts')
  assert.equal(alphaPing.fromRanges.length, 1)
  assert.equal(alphaPing.fromRanges[0].start.line, lineOf(files['src/a.ts'], 'console.log(alpha.ping())'))
  const betaPing = outgoing.find((call) => call.to.detail === 'Beta')
  assert.equal(betaPing.fromRanges[0].start.line, lineOf(files['src/a.ts'], 'return beta.ping()'))

  const alphaIncoming = await callHierarchy(provider, 'callHierarchyIncomingCalls', ROOT, { item: alphaPing.to })
  assert.deepEqual(alphaIncoming.map((call) => call.from.name), ['use'])
  assert.equal(alphaIncoming[0].fromRanges.length, 1)
})

// ─────────────────────────── 类型层次 ───────────────────────────

test('★ typeHierarchy：class / interface 的 prepare → supertypes / subtypes（extends / implements、跨文件、JS）', async () => {
  const { provider } = providerWith()

  // Derived extends Base implements Greeter。
  const derivedItems = await callHierarchy(provider, 'typeHierarchyPrepare', ROOT, {
    uri: 'src/math.ts',
    position: positionOf(MATH_TS, 'class Derived', 'Derived'),
  })
  assert.equal(derivedItems.length, 1)
  const derived = derivedItems[0]
  assert.equal(derived.name, 'Derived')
  assert.equal(derived.kind, 'class')
  assert.equal(derived.uri, 'src/math.ts')
  assert.equal(derived.range.start.line, lineOf(MATH_TS, 'class Derived'))
  assert.equal(derived.data, undefined)

  const derivedSupers = await callHierarchy(provider, 'typeHierarchySupertypes', ROOT, { item: derived })
  assert.deepEqual(
    derivedSupers.map((item) => [item.name, item.kind, item.uri]),
    [
      ['Base', 'class', 'src/math.ts'],
      ['Greeter', 'interface', 'src/math.ts'],
    ],
  )
  assert.deepEqual(derivedSupers[0].selectionRange, {
    start: positionOf(MATH_TS, 'class Base', 'Base'),
    end: {
      line: lineOf(MATH_TS, 'class Base'),
      character: positionOf(MATH_TS, 'class Base', 'Base').character + 'Base'.length,
    },
  })

  // 光标在 extends Derived（other.ts 跨文件 import）→ prepare 到 Derived 声明。
  const derivedViaReference = await callHierarchy(provider, 'typeHierarchyPrepare', ROOT, {
    uri: 'src/other.ts',
    position: positionOf(OTHER_TS, 'extends Derived', 'Derived'),
  })
  assert.equal(derivedViaReference.length, 1)
  assert.deepEqual(derivedViaReference[0], derived)

  // subtypes(Base) → Derived；subtypes(Derived) → Outer（跨文件）；subtypes(Outer) → Deep（跨文件）。
  const baseItems = await callHierarchy(provider, 'typeHierarchyPrepare', ROOT, {
    uri: 'src/math.ts',
    position: positionOf(MATH_TS, 'class Base', 'Base'),
  })
  const baseSubtypes = await callHierarchy(provider, 'typeHierarchySubtypes', ROOT, { item: baseItems[0] })
  assert.deepEqual(baseSubtypes.map((item) => [item.name, item.kind, item.uri]), [
    ['Derived', 'class', 'src/math.ts'],
  ])

  const derivedSubtypes = await callHierarchy(provider, 'typeHierarchySubtypes', ROOT, { item: derived })
  assert.deepEqual(derivedSubtypes.map((item) => [item.name, item.kind, item.uri]), [
    ['Outer', 'class', 'src/other.ts'],
  ])
  const outerSubtypes = await callHierarchy(provider, 'typeHierarchySubtypes', ROOT, {
    item: derivedSubtypes[0],
  })
  assert.deepEqual(outerSubtypes.map((item) => [item.name, item.kind, item.uri]), [
    ['Deep', 'class', 'src/sub.ts'],
  ])

  // Greeter 接口：subtypes 包含 implements 的 Derived 与 extends 的 SpecialGreeter。
  const greeterItems = await callHierarchy(provider, 'typeHierarchyPrepare', ROOT, {
    uri: 'src/math.ts',
    position: positionOf(MATH_TS, 'interface Greeter', 'Greeter'),
  })
  assert.equal(greeterItems[0].kind, 'interface')
  const greeterSubtypes = await callHierarchy(provider, 'typeHierarchySubtypes', ROOT, { item: greeterItems[0] })
  assert.deepEqual(
    greeterSubtypes.map((item) => [item.name, item.kind, item.uri]).sort((left, right) => (left[0] < right[0] ? -1 : 1)),
    [
      ['Derived', 'class', 'src/math.ts'],
      ['SpecialGreeter', 'interface', 'src/other.ts'],
    ],
  )
  const specialGreeter = greeterSubtypes.find((item) => item.name === 'SpecialGreeter')
  const specialSupers = await callHierarchy(provider, 'typeHierarchySupertypes', ROOT, {
    item: JSON.parse(JSON.stringify(specialGreeter)),
  })
  assert.deepEqual(specialSupers.map((item) => [item.name, item.kind]), [['Greeter', 'interface']])

  // JS class 继承。
  const jsChildItems = await callHierarchy(provider, 'typeHierarchyPrepare', ROOT, {
    uri: 'js/app.js',
    position: positionOf(JS_APP, 'class JsChild', 'JsChild'),
  })
  assert.equal(jsChildItems.length, 1)
  assert.equal(jsChildItems[0].kind, 'class')
  const jsBaseItems = await callHierarchy(provider, 'typeHierarchySupertypes', ROOT, { item: jsChildItems[0] })
  assert.deepEqual(jsBaseItems.map((item) => [item.name, item.kind, item.uri]), [
    ['JsBase', 'class', 'js/app.js'],
  ])
  const jsSubtypes = await callHierarchy(provider, 'typeHierarchySubtypes', ROOT, { item: jsBaseItems[0] })
  assert.deepEqual(jsSubtypes.map((item) => item.name), ['JsChild'])

  // 非类型位置 → []。
  const nonType = await callHierarchy(provider, 'typeHierarchyPrepare', ROOT, {
    uri: 'src/math.ts',
    position: positionOf(MATH_TS, 'return a + b', 'a'),
  })
  assert.deepEqual(nonType, [])
})

// ─────────────────────────── 失败路径 ───────────────────────────

test('★ 失败可读：缺 workspace 端口 / 缺 TS API / 取消 / 不支持 feature 都不伪造数据', async () => {
  const workspace = workspaceOf(FILES)

  const noWorkspace = v2.createTypeScriptHierarchyProvider({
    ports: () => ({}),
    loadTypeScript: async () => ts,
  })
  await assert.rejects(
    noWorkspace.handle('callHierarchyPrepare', 1, { uri: 'src/math.ts', position: { line: 0, character: 0 } }, callCtx()),
    (error) => {
      assert.equal(error.failure.domain, 'permission')
      assert.equal(error.failure.code, 'permission-denied')
      assert.match(error.failure.message, /workspace port/u)
      return true
    },
  )

  const noTypeScript = v2.createTypeScriptHierarchyProvider({
    ports: () => ({ workspace }),
    loadTypeScript: async () => undefined,
  })
  await assert.rejects(
    noTypeScript.handle('callHierarchyPrepare', 1, { uri: 'src/math.ts', position: { line: 0, character: 0 } }, callCtx()),
    (error) => {
      assert.equal(error.failure.domain, 'feature')
      assert.equal(error.failure.code, 'unsupported')
      assert.match(error.failure.message, /TypeScript compiler API/u)
      return true
    },
  )

  const loaderThrows = v2.createTypeScriptHierarchyProvider({
    ports: () => ({ workspace }),
    loadTypeScript: async () => {
      throw new Error('loader exploded')
    },
  })
  await assert.rejects(
    loaderThrows.handle('typeHierarchyPrepare', 1, { uri: 'src/math.ts', position: { line: 0, character: 0 } }, callCtx()),
    (error) => {
      assert.equal(error.failure.code, 'unsupported')
      return true
    },
  )

  const { provider } = providerWith()
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(
    provider.handle(
      'callHierarchyPrepare',
      1,
      { uri: 'src/math.ts', position: { line: 0, character: 0 } },
      callCtx(PROVIDER_ID, ROOT, { signal: aborted.signal }),
    ),
    (error) => {
      assert.equal(error.failure.domain, 'feature')
      assert.equal(error.failure.code, 'cancelled')
      return true
    },
  )
  await assert.rejects(
    provider.handle('callHierarchyPrepare', 2, { uri: 'src/math.ts', position: { line: 0, character: 0 } }, callCtx()),
    (error) => {
      assert.equal(error.failure.code, 'unsupported')
      return true
    },
  )
  await assert.rejects(
    provider.handle('hover', 1, { uri: 'src/math.ts', position: { line: 0, character: 0 } }, callCtx()),
    (error) => {
      assert.equal(error.failure.code, 'unsupported')
      return true
    },
  )

  // 过期 / 无法解析的 item → 空数组，不是异常或伪造结果。
  const stale = await callHierarchy(provider, 'callHierarchyIncomingCalls', ROOT, {
    item: {
      name: 'add',
      kind: 'function',
      uri: 'src/nope.ts',
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    },
  })
  assert.deepEqual(stale, [])
})

// ─────────────────────────── 真实项目 fixture（平台接线） ───────────────────────────

test('★ 真实临时 TS/JS 项目：registerTypeScriptV2 默认接线（SDK artifact loader + workspace 端口）+ platform.requestFeature', async (t) => {
  const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
  const { createNodePorts } = await import('../../../base/dsh-ide-languages/lib/host/ports.js')
  const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
  const repoTypeScript = join(repoRoot, 'node_modules', 'typescript')
  const root = await mkdtemp(join(tmpdir(), 'dsh-v2-real-hierarchy-'))
  for (const [relative, text] of Object.entries(FILES)) {
    const absolute = join(root, relative)
    await mkdir(dirname(absolute), { recursive: true })
    await writeFile(absolute, text)
  }
  await mkdir(join(root, 'node_modules'), { recursive: true })
  await symlink(repoTypeScript, join(root, 'node_modules', 'typescript'), 'dir')

  const platform = new LanguagePlatform({ ports: createNodePorts({ readRoot: root }) })
  const registration = v2.registerTypeScriptV2(platform)
  t.after(async () => {
    registration.dispose()
    platform.dispose()
    await rm(root, { recursive: true, force: true })
  })
  assert.equal(platform.reconcile('typescript').ok, true)
  assert.deepEqual(platform.resolveFeatureProviders('callHierarchyPrepare', 1, 'typescript'), [PROVIDER_ID])

  const signal = new AbortController().signal
  const feature = async (name, request) =>
    await platform.requestFeature({
      root,
      feature: name,
      languageId: 'typescript',
      request,
      signal,
      timeoutMs: 30_000,
    })

  const prepared = await feature('callHierarchyPrepare', {
    uri: 'src/other.ts',
    position: positionOf(OTHER_TS, 'add(2, 3)', 'add'),
  })
  assert.equal(prepared.ok, true, JSON.stringify(prepared.ok ? {} : prepared.failure))
  assert.deepEqual(prepared.providers, [PROVIDER_ID])
  assert.equal(prepared.value.length, 1)
  const addItem = prepared.value[0]
  assert.equal(addItem.name, 'add')
  assert.equal(addItem.uri, 'src/math.ts')

  const incoming = await feature('callHierarchyIncomingCalls', { item: addItem })
  assert.equal(incoming.ok, true, JSON.stringify(incoming.ok ? {} : incoming.failure))
  assert.deepEqual(incoming.providers, [PROVIDER_ID])
  assert.deepEqual(incoming.value.map((call) => call.from.name).sort(), ['compute', 'usesAdd'])

  const outgoing = await feature('callHierarchyOutgoingCalls', { item: incoming.value.find((call) => call.from.name === 'compute').from })
  assert.equal(outgoing.ok, true, JSON.stringify(outgoing.ok ? {} : outgoing.failure))
  assert.deepEqual(outgoing.value.map((call) => call.to.name), ['add'])

  const derived = await feature('typeHierarchyPrepare', {
    uri: 'src/math.ts',
    position: positionOf(MATH_TS, 'class Derived', 'Derived'),
  })
  assert.equal(derived.ok, true, JSON.stringify(derived.ok ? {} : derived.failure))
  const supertypes = await feature('typeHierarchySupertypes', { item: derived.value[0] })
  assert.equal(supertypes.ok, true, JSON.stringify(supertypes.ok ? {} : supertypes.failure))
  assert.deepEqual(supertypes.value.map((item) => item.name), ['Base', 'Greeter'])

  const subtypes = await feature('typeHierarchySubtypes', {
    item: supertypes.value.find((item) => item.name === 'Base'),
  })
  assert.equal(subtypes.ok, true, JSON.stringify(subtypes.ok ? {} : subtypes.failure))
  assert.deepEqual(subtypes.value.map((item) => item.name), ['Derived'])

  // JS 文件通过同一 native provider（javascript 语言 id）。
  const jsPrepared = await platform.requestFeature({
    root,
    feature: 'callHierarchyPrepare',
    languageId: 'javascript',
    request: { uri: 'js/app.js', position: positionOf(JS_APP, 'double(3)', 'double') },
    signal,
    timeoutMs: 30_000,
  })
  assert.equal(jsPrepared.ok, true, JSON.stringify(jsPrepared.ok ? {} : jsPrepared.failure))
  assert.equal(jsPrepared.value[0].uri, 'js/util.js')
  t.diagnostic(`real fixture hierarchy: ${addItem.uri} ← ${incoming.value.map((call) => call.from.name).join(', ')}`)
})
