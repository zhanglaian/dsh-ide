/**
 * TypeScript / JavaScript 测试 provider（`typescript#test`）单元与链路测试。
 *
 * 覆盖：
 * - manifest / `dsh-pack.json` / settings schema / descriptor 一致性（默认注册后
 *   `platform.settingsOf('typescript#test')` 有默认值与空 issues）；
 * - node --test 静态发现（file / suite / test / range / uri 过滤 / 不执行进程）；
 * - Vitest `list --json` 发现（本机 5.1.2 真实输出形状、位置换算、旧版开关回退、
 *   解析失败可读）；
 * - runner 自动检测与设置覆盖（package.json / node_modules / 显式 runner）；
 * - 真实 JUnit / TAP 输出形状的逐项映射、整体状态、失败消息、发现树外的动态用例、
 *   `.d` 位置、重跑失败 / 单个 / 套件选择 / 参数转义；
 * - 工具级失败：无端口 / 设置读取抛错 / 执行器抛错 / 超时 / 取消 / 非 0 退出无结果 /
 *   选中项没有任何输出 / 非法 items 不启动进程；
 * - 全部执行只经注入的 `ExecutionPort.exec`（记录并断言 argv / cwd / timeoutMs）。
 *
 * 这里**不**证明真实 runner 能跑：真实 node --test / Vitest 验收在
 * `real-v2-node-test.test.mjs`（env-gated）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const LIB = process.env.TYPESCRIPT_V2_LIB ?? '../lib'
const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))
const ROOT = '/work/app'
const PROVIDER_ID = 'typescript#test'

const v2 = await import(`${LIB}/v2/index.js`)
const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
const { validateManifest, validateSettingsSchema } = await import('@zhangzhian/dsh-ide-shared/language-v2')

/** 内存工作区端口（文件 uri → 文本；list 返回直接子项）。 */
function workspaceOf(files) {
  const map = new Map(Object.entries(files))
  const lists = []
  const reads = []
  const isDir = (uri) => [...map.keys()].some((key) => key.startsWith(`${uri}/`))
  return {
    files: map,
    lists,
    reads,
    async list(uri) {
      lists.push(uri)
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
      reads.push(uri)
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

/** 队列式假执行端口：每次 exec 消费一个响应（对象 / 函数 / Error）。 */
function scriptedExecution(responses = []) {
  const queue = [...responses]
  const execs = []
  const port = {
    async exec(request) {
      execs.push(request)
      const next = queue.shift()
      if (next === undefined) throw new Error(`unexpected exec: ${request.command} ${JSON.stringify(request.args ?? [])}`)
      if (next instanceof Error) throw next
      if (typeof next === 'function') return await next(request)
      return next
    },
    async start() {
      throw new Error('start() is not used by the TypeScript test provider')
    },
  }
  return {
    execs,
    port,
    push(...items) {
      queue.push(...items)
    },
  }
}

function execResult(overrides = {}) {
  return { exitCode: 0, stdout: '', stderr: '', durationMs: 5, ...overrides }
}

function callCtx(providerId = PROVIDER_ID, root = ROOT) {
  return { root, providerId, signal: new AbortController().signal, log: () => {} }
}

function runCtx(execution, providerId = PROVIDER_ID, root = ROOT, extra = {}) {
  return {
    root,
    providerId,
    signal: extra.signal ?? new AbortController().signal,
    log: () => {},
    ...(execution === undefined ? {} : { execution }),
  }
}

function providerWith({ files, responses, settings = {}, ports = {} } = {}) {
  const workspace = workspaceOf(files ?? {})
  const execution = responses === undefined ? undefined : scriptedExecution(responses)
  const provider = v2.createTypeScriptTestProvider({
    ports: () => ({
      workspace,
      ...(execution === undefined ? {} : { execution: execution.port }),
      ...ports,
    }),
    settings: () => settings,
  })
  return { provider, workspace, execution }
}

const MATH_TS = `import { describe, it, test } from 'node:test'
import assert from 'node:assert/strict'

describe('math', () => {
  it('adds numbers', () => {
    assert.equal(1 + 1, 2)
  })
  it.skip('is skipped', () => {})
  test('fails intentionally', () => {
    assert.equal(1 + 1, 3)
  })
  describe('inner', () => {
    it('deep test', () => {})
  })
})

test('plain passes', () => {})
`

const PLAIN_JS = `import test from 'node:test'
import assert from 'node:assert/strict'

test('js works', () => {
  assert.ok(true)
})
`

const NODE_WORKSPACE = {
  'package.json': JSON.stringify({ name: 'fixture', private: true, type: 'module' }),
  'tests/math.test.ts': MATH_TS,
  'tests/plain.test.js': PLAIN_JS,
}

const NODE_JUNIT_ALL = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="math" time="0.002" tests="4" failures="1" skipped="1">
    <testcase name="adds numbers" time="0.0002" classname="math" file="/private/work/app/tests/math.test.ts"/>
    <testcase name="is skipped" time="0.0001" classname="math" file="/private/work/app/tests/math.test.ts"><skipped type="skipped" message="true"/></testcase>
    <testcase name="fails intentionally" time="0.001" classname="math" file="/private/work/app/tests/math.test.ts" failure="Expected 3 to be 4">
      <failure type="testCodeFailure" message="Expected 3 to be 4">Error [ERR_ASSERTION]: Expected 3 to be 4</failure>
    </testcase>
    <testsuite name="inner" time="0.0004" tests="1" failures="0" skipped="0">
      <testcase name="deep test" time="0.0001" classname="math.inner" file="/private/work/app/tests/math.test.ts"/>
    </testsuite>
  </testsuite>
  <testcase name="plain passes" time="0.0001" classname="test" file="/private/work/app/tests/math.test.ts"/>
  <testcase name="js works" time="0.0001" classname="test" file="/private/work/app/tests/plain.test.js"/>
</testsuites>
`

const VITEST_LIST_JSON = JSON.stringify(
  [
    { name: 'other passes', file: '/work/app/tests/plain.test.js', location: { line: 2, column: 1 } },
    { name: 'math > adds numbers', file: '/work/app/tests/math.test.ts', location: { line: 5, column: 3 } },
    { name: 'math > fails intentionally', file: '/work/app/tests/math.test.ts', location: { line: 6, column: 3 } },
    { name: 'math > inner > deep test', file: '/work/app/tests/math.test.ts', location: { line: 12, column: 5 } },
  ],
  null,
  2,
)

const VITEST_TAP_ALL = `TAP version 13
1..2
ok 1 - tests/plain.test.js # time=0.88ms {
    1..1
    ok 1 - other passes # time=0.49ms
}
not ok 2 - tests/math.test.ts # time=2.77ms {
    1..4
    not ok 1 - math # time=2.40ms {
        1..4
        ok 1 - adds numbers # time=0.49ms
        not ok 2 - fails intentionally # time=1.74ms
            ---
            error:
                name: "AssertionError"
                message: "expected 3 to be 4 // Object.is equality"
            ...
        ok 3 - is skipped # SKIP
        ok 4 - inner # time=0.08ms {
            1..1
            ok 1 - deep test # time=0.06ms
        }
    }
}
`

const VITEST_TAP_FILTERED = `TAP version 13
1..1
not ok 1 - tests/math.test.ts # time=2.44ms {
    1..1
    not ok 1 - math # time=2.17ms {
        1..4
        ok 1 - adds numbers # SKIP
        not ok 2 - fails intentionally # time=2.01ms
            ---
            error:
                name: "AssertionError"
                message: "expected 3 to be 4 // Object.is equality"
            ...
        ok 3 - is skipped # SKIP
        ok 4 - inner # SKIP {
            1..1
            ok 1 - deep test # SKIP
        }
    }
}
`

const VITEST_TAP_ADD_ONLY = `TAP version 13
1..1
ok 1 - tests/math.test.ts # time=0.90ms {
    1..1
    ok 1 - math # time=0.70ms {
        1..4
        ok 1 - adds numbers # time=0.45ms
        ok 2 - fails intentionally # SKIP
        ok 3 - is skipped # SKIP
        ok 4 - inner # SKIP {
            1..1
            ok 1 - deep test # SKIP
        }
    }
}
`

const VITEST_WORKSPACE = {
  'package.json': JSON.stringify({ name: 'fixture', private: true, type: 'module', devDependencies: { vitest: '^5.1.2' } }),
  'node_modules/vitest/package.json': JSON.stringify({ name: 'vitest', version: '5.1.2' }),
  'node_modules/vitest/vitest.mjs': '#!/usr/bin/env node\n',
  'tests/math.test.ts': MATH_TS,
  'tests/plain.test.js': PLAIN_JS,
}

// ─────────────────────────── manifest / schema / 注册 ───────────────────────────

test('★ manifest：dsh-pack.json 与常量一致、test provider 声明与 settings schema / 默认注册一致', async () => {
  const pack = JSON.parse(readFileSync(new URL('../dsh-pack.json', import.meta.url), 'utf8'))
  assert.deepEqual(v2.TYPESCRIPT_V2_MANIFEST, pack)
  assert.equal(validateManifest(pack).ok, true)
  assert.equal(validateManifest(v2.TYPESCRIPT_V2_MANIFEST).ok, true)

  const testProvider = pack.providers.find((provider) => provider.id === 'test')
  assert.deepEqual(testProvider, {
    id: 'test',
    name: 'TypeScript tests',
    role: 'test',
    scope: 'language',
    languages: ['javascript', 'typescript'],
    capabilities: ['discover', 'run', 'rerunFailed'],
    availability: 'auto',
    settingsSchema: 'settings/test.schema.json',
  })
  const server = pack.providers.find((provider) => provider.id === 'language-server')
  assert.ok(server.features.some((feature) => feature.id === 'codeActions'), 'manifest 应声明 codeActions')

  const schema = JSON.parse(readFileSync(new URL('../settings/test.schema.json', import.meta.url), 'utf8'))
  assert.deepEqual(schema, v2.DEFAULT_TEST_SETTINGS_SCHEMA)
  assert.deepEqual(validateSettingsSchema(schema), [])
  assert.deepEqual(schema.properties.runner.default, 'auto')
  assert.deepEqual(schema.properties.extraArgs.default, [])
  assert.equal(schema.properties.timeoutMs.default, 120_000)
  assert.equal(schema.additionalProperties, false)

  const descriptor = v2.typescriptProviderDescriptor('test')
  assert.equal(descriptor.id, 'typescript#test')
  assert.equal(descriptor.role, 'test')
  assert.equal(descriptor.name, 'TypeScript tests')
  assert.deepEqual(descriptor.capabilities, ['discover', 'run', 'rerunFailed'])
  assert.deepEqual(descriptor.languages, ['javascript', 'typescript'])
  assert.equal(descriptor.settingsSchema, 'settings/test.schema.json')

  const provider = v2.createTypeScriptTestProvider()
  assert.equal(provider.id, 'typescript#test')
  assert.equal(provider.role, 'test')
  assert.deepEqual(provider.languages, ['javascript', 'typescript'])
  assert.deepEqual(provider.capabilities, ['discover', 'run', 'rerunFailed'])
  assert.equal(provider.availability, 'auto')

  // 真实平台注册后 settingsOf 得到 schema 默认值（schema 文件已被 manifest 加载）。
  const platform = new LanguagePlatform()
  const registration = v2.registerTypeScriptV2(platform)
  try {
    assert.equal(platform.reconcile('typescript').ok, true)
    assert.ok(platform.providers().some((entry) => entry.descriptor.id === 'typescript#test'))
    const settings = platform.settingsOf('typescript#test')
    assert.deepEqual(settings.issues, [])
    assert.equal(settings.value.runner, 'auto')
    assert.equal(settings.value.nodeCommand, '')
    assert.equal(settings.value.vitestCommand, '')
    assert.deepEqual(settings.value.extraArgs, [])
    assert.equal(settings.value.timeoutMs, 120_000)
    assert.deepEqual(
      platform.resolveRoleProviders('test', { languageId: 'typescript', capability: 'discover' }),
      ['typescript#test'],
    )
  } finally {
    registration.dispose()
    platform.dispose()
  }
})

// ─────────────────────────── node --test 静态发现 ───────────────────────────

test('★ node-test 发现：静态解析 file / suite / test / range，不调用执行端口；uri 过滤', async () => {
  const { provider, execution } = providerWith({ files: NODE_WORKSPACE, settings: { runner: 'node-test' } })
  const items = await provider.discover({ root: ROOT }, callCtx())
  assert.equal(execution, undefined)

  assert.deepEqual(items.map((item) => [item.id, item.kind, item.label]), [
    ['tests/math.test.ts', 'file', 'math.test.ts'],
    ['tests/plain.test.js', 'file', 'plain.test.js'],
  ])
  const math = items[0]
  assert.equal(math.uri, 'tests/math.test.ts')
  assert.deepEqual(math.children.map((item) => [item.id, item.kind, item.label]), [
    ['tests/math.test.ts#test:plain passes', 'test', 'plain passes'],
    ['tests/math.test.ts#suite:math', 'suite', 'math'],
  ])
  const plainTest = math.children[0]
  assert.deepEqual(plainTest.range, {
    start: { line: 16, character: 5 },
    end: { line: 16, character: 19 },
  })
  const mathSuite = math.children[1]
  assert.equal(mathSuite.uri, 'tests/math.test.ts')
  assert.deepEqual(mathSuite.children.map((item) => item.id), [
    'tests/math.test.ts#test:math > adds numbers',
    'tests/math.test.ts#test:math > is skipped',
    'tests/math.test.ts#test:math > fails intentionally',
    'tests/math.test.ts#suite:math > inner',
  ])
  const nested = mathSuite.children[3]
  assert.deepEqual(nested.children.map((item) => item.id), [
    'tests/math.test.ts#test:math > inner > deep test',
  ])
  // 位置来自真实字符串字面量（0-based 行列，不伪造）。
  const adds = mathSuite.children[0]
  assert.deepEqual(adds.range.start, { line: 4, character: 5 })
  const plain = items[1]
  assert.deepEqual(plain.children.map((item) => item.id), ['tests/plain.test.js#test:js works'])

  const onlyPlain = await provider.discover({ root: ROOT, uri: 'tests/plain.test.js' }, callCtx())
  assert.deepEqual(onlyPlain.map((item) => item.id), ['tests/plain.test.js'])
  const onlyTests = await provider.discover({ root: ROOT, uri: 'tests' }, callCtx())
  assert.deepEqual(onlyTests.map((item) => item.id), ['tests/math.test.ts', 'tests/plain.test.js'])
  const outside = await provider.discover({ root: ROOT, uri: '../outside.test.ts' }, callCtx())
  assert.deepEqual(outside, [])
})

test('★ node-test 静态解析边界：循环 / test.each / 注释里的调用不虚报；同名重复用例 id 追加 ~2', async () => {
  const files = {
    'tests/edge.test.ts': `import { test, describe } from 'node:test'
// test('commented out', () => {})
const cases = ['a', 'b']
for (const value of cases) {
  test(\`loop \${value}\`, () => {})
}
test.each(cases)('each %s', () => {})
describe('group', () => {
  test('same', () => {})
  test('same', () => {})
})
`,
  }
  const { provider } = providerWith({ files, settings: { runner: 'node-test' } })
  const items = await provider.discover({ root: ROOT }, callCtx())
  const file = items[0]
  assert.deepEqual(file.children.map((item) => item.id), [
    'tests/edge.test.ts#suite:group',
  ])
  assert.deepEqual(file.children[0].children.map((item) => item.id), [
    'tests/edge.test.ts#test:group > same',
    'tests/edge.test.ts#test:group > same~2',
  ])
  for (const leaf of file.children[0].children) {
    assert.equal(leaf.kind, 'test')
    assert.ok(leaf.range !== undefined, `${leaf.id} should carry a range`)
    assert.ok(leaf.range.start.line >= 0)
  }
})

test('★ 叶子 test 带 0-based range；文件级 uri 只遍历目标路径；非测试文件请求不读文件 / 不启动进程', async () => {
  const files = {
    ...NODE_WORKSPACE,
    'src/app.ts': "import { test } from 'node:test'\ntest('not a test file', () => {})\n",
    'other/other.test.ts': "import { test } from 'node:test'\ntest('other', () => {})\n",
  }
  const { provider, workspace, execution } = providerWith({ files, settings: { runner: 'node-test' } })
  const items = await provider.discover({ root: ROOT }, callCtx())
  assert.equal(execution, undefined)
  assert.deepEqual(items.map((item) => item.id), [
    'other/other.test.ts',
    'tests/math.test.ts',
    'tests/plain.test.js',
  ])
  const leaves = []
  const walk = (entries) => {
    for (const entry of entries) {
      if (entry.kind === 'test') leaves.push(entry)
      else walk(entry.children ?? [])
    }
  }
  walk(items)
  assert.ok(leaves.length > 0)
  for (const leaf of leaves) {
    assert.equal(leaf.kind, 'test')
    assert.ok(leaf.uri !== '' && leaf.uri !== undefined)
    assert.ok(leaf.range !== undefined, `${leaf.id} should carry a range`)
    assert.ok(leaf.range.start.line >= 0)
    assert.ok(leaf.range.start.character >= 0)
    assert.ok(leaf.range.end.line >= leaf.range.start.line)
  }

  // 文件级请求只列 root 与目标目录，不遍历其它目录（other / src）。
  workspace.lists.length = 0
  workspace.reads.length = 0
  const onlyMath = await provider.discover({ root: ROOT, uri: 'tests/math.test.ts' }, callCtx())
  assert.deepEqual(onlyMath.map((item) => item.id), ['tests/math.test.ts'])
  assert.deepEqual(workspace.lists, ['', 'tests'])
  assert.deepEqual(workspace.reads, ['tests/math.test.ts'])

  // 普通源码文件：直接返回 []，不读文件（也不进入静态解析）。
  workspace.lists.length = 0
  workspace.reads.length = 0
  const source = await provider.discover({ root: ROOT, uri: 'src/app.ts' }, callCtx())
  assert.deepEqual(source, [])
  assert.deepEqual(workspace.lists, ['src/app.ts'])
  assert.deepEqual(workspace.reads, [])
  assert.equal(execution, undefined)

  // Vitest 项目里的普通源码文件也不得启动 `vitest list`。
  const vitest = providerWith({
    files: {
      ...VITEST_WORKSPACE,
      'src/app.ts': "import { test } from 'vitest'\ntest('not a test file', () => {})\n",
    },
    responses: [],
    settings: {},
  })
  const vitestItems = await vitest.provider.discover({ root: ROOT, uri: 'src/app.ts' }, callCtx())
  assert.deepEqual(vitestItems, [])
  assert.equal(vitest.execution.execs.length, 0)

  // 即使没有 execution 端口，非测试文件请求也安静返回 []（不报 permission-denied）。
  const noExecution = providerWith({
    files: { ...VITEST_WORKSPACE, 'src/app.ts': '' },
    settings: {},
  })
  const quiet = await noExecution.provider.discover({ root: ROOT, uri: 'src/app.ts' }, callCtx())
  assert.deepEqual(quiet, [])
})

// ─────────────────────────── Vitest 发现 / 自动检测 ───────────────────────────

test('★ vitest 发现：自动检测 package.json / node_modules，`list --json --includeTaskLocation` 真实输出形状映射', async () => {
  const { provider, execution } = providerWith({
    files: VITEST_WORKSPACE,
    responses: [execResult({ stdout: VITEST_LIST_JSON, durationMs: 120 })],
    settings: {},
  })
  const items = await provider.discover({ root: ROOT }, callCtx())
  assert.equal(execution.execs.length, 1)
  const request = execution.execs[0]
  assert.equal(request.command, process.execPath)
  assert.equal(request.providerId, PROVIDER_ID)
  assert.equal(request.cwd, ROOT)
  assert.equal(request.args[0], `${ROOT}/node_modules/vitest/vitest.mjs`)
  assert.deepEqual(request.args.slice(1), ['list', '--json', '--includeTaskLocation'])
  assert.equal(request.timeoutMs, 120_000)

  assert.deepEqual(items.map((item) => [item.id, item.kind, item.label]), [
    ['tests/plain.test.js', 'file', 'plain.test.js'],
    ['tests/math.test.ts', 'file', 'math.test.ts'],
  ])
  const math = items[1]
  assert.deepEqual(math.children.map((item) => item.id), [
    'tests/math.test.ts#suite:math',
  ])
  const suite = math.children[0]
  assert.equal(suite.label, 'math')
  assert.deepEqual(suite.children.map((item) => [item.id, item.kind, item.label]), [
    ['tests/math.test.ts#test:math > adds numbers', 'test', 'adds numbers'],
    ['tests/math.test.ts#test:math > fails intentionally', 'test', 'fails intentionally'],
    ['tests/math.test.ts#suite:math > inner', 'suite', 'inner'],
  ])
  const adds = suite.children[0]
  assert.deepEqual(adds.range, {
    start: { line: 4, character: 2 },
    end: { line: 4, character: 2 },
  })
  assert.deepEqual(suite.children[2].children.map((item) => item.id), [
    'tests/math.test.ts#test:math > inner > deep test',
  ])
  const vitestLeaves = []
  const walkVitest = (entries) => {
    for (const entry of entries) {
      if (entry.kind === 'test') vitestLeaves.push(entry)
      else walkVitest(entry.children ?? [])
    }
  }
  walkVitest(items)
  for (const leaf of vitestLeaves) {
    assert.ok(leaf.range !== undefined, `${leaf.id} should carry a range`)
    assert.ok(leaf.range.start.line >= 0)
    assert.ok(leaf.range.start.character >= 0)
  }

  execution.push(execResult({ stdout: VITEST_LIST_JSON }))
  const filtered = await provider.discover({ root: ROOT, uri: 'tests/plain.test.js' }, callCtx())
  assert.deepEqual(filtered.map((item) => item.id), ['tests/plain.test.js'])
  assert.equal(execution.execs.length, 2)
  assert.deepEqual(execution.execs[1].args, [
    `${ROOT}/node_modules/vitest/vitest.mjs`,
    'list',
    'tests/plain.test.js',
    '--json',
    '--includeTaskLocation',
  ])
})

test('★ vitest 发现：旧版不认 --includeTaskLocation 时去掉重试一次；显式 runner / 命令覆盖', async () => {
  const legacy = providerWith({
    files: {
      'vitest.config.ts': '',
      'tests/a.test.ts': "import { test } from 'vitest'\ntest('a', () => {})\n",
    },
    responses: [
      execResult({ exitCode: 1, stderr: "error: unknown option '--includeTaskLocation'\n" }),
      execResult({
        stdout: JSON.stringify([{ name: 'a', file: '/work/app/tests/a.test.ts' }]),
      }),
    ],
    settings: {},
  })
  const items = await legacy.provider.discover({ root: ROOT }, callCtx())
  assert.equal(legacy.execution.execs.length, 2)
  assert.ok(legacy.execution.execs[0].args.includes('--includeTaskLocation'))
  assert.ok(!legacy.execution.execs[1].args.includes('--includeTaskLocation'))
  assert.deepEqual(items[0].children.map((item) => item.id), ['tests/a.test.ts#test:a'])
  assert.equal(items[0].children[0].range, undefined)

  // 显式 runner 覆盖检测：有 vitest 标记但强制 node-test 时不执行。
  const forcedNode = providerWith({
    files: VITEST_WORKSPACE,
    settings: { runner: 'node-test' },
  })
  const nodeItems = await forcedNode.provider.discover({ root: ROOT }, callCtx())
  assert.equal(forcedNode.execution, undefined)
  assert.deepEqual(nodeItems.map((item) => item.id), ['tests/math.test.ts', 'tests/plain.test.js'])

  // 显式 vitest（无 node_modules）：回退 PATH 上的 vitest；自定义 vitestCommand 优先。
  const pathVitest = providerWith({
    files: { 'tests/a.test.ts': "test('a', () => {})\n" },
    responses: [execResult({ stdout: JSON.stringify([{ name: 'a', file: '/work/app/tests/a.test.ts' }]) })],
    settings: { runner: 'vitest' },
  })
  await pathVitest.provider.discover({ root: ROOT }, callCtx())
  assert.equal(pathVitest.execution.execs[0].command, 'vitest')

  const custom = providerWith({
    files: { 'tests/a.test.ts': "test('a', () => {})\n" },
    responses: [
      execResult({
        stdout: JSON.stringify([{ name: 'a', file: '/work/app/tests/a.test.ts' }]),
      }),
    ],
    settings: {
      runner: 'vitest',
      vitestCommand: '/opt/vitest/bin/vitest.mjs',
      nodeCommand: '/opt/node/bin/node',
      extraArgs: ['--silent', '--no-file-parallelism'],
      timeoutMs: 9000,
    },
  })
  await custom.provider.discover({ root: ROOT }, callCtx())
  const customRequest = custom.execution.execs[0]
  assert.equal(customRequest.command, '/opt/node/bin/node')
  assert.deepEqual(customRequest.args.slice(0, 3), ['/opt/vitest/bin/vitest.mjs', 'list', '--json'])
  assert.ok(customRequest.args.includes('--silent'))
  assert.equal(customRequest.timeoutMs, 9000)

  // 非法设置字段在运行时回退（runner 非法 → auto；timeout 非正 → 默认）。
  const fallback = providerWith({
    files: { 'tests/a.test.ts': "test('a', () => {})\n" },
    settings: { runner: 'nope', timeoutMs: -1, extraArgs: 'bad' },
  })
  await fallback.provider.discover({ root: ROOT }, callCtx())
  assert.equal(fallback.execution, undefined)

  // 发现 JSON 不是列表 → 可读 discovery-failed（带 logTail）。
  const bad = providerWith({
    files: { 'vitest.config.ts': '' },
    responses: [execResult({ stdout: 'Vite warning…\nnot json\n' })],
    settings: {},
  })
  await assert.rejects(
    bad.provider.discover({ root: ROOT }, callCtx()),
    (error) => {
      assert.equal(error.failure.domain, 'test')
      assert.equal(error.failure.code, 'discovery-failed')
      assert.equal(error.failure.providerId, PROVIDER_ID)
      assert.match(error.failure.message, /did not print a JSON test list/u)
      assert.match(error.failure.logTail, /not json/u)
      return true
    },
  )
  // vitest list 非 0 且不是开关兼容问题 → 可读 discovery-failed。
  const failing = providerWith({
    files: { 'vitest.config.ts': '' },
    responses: [
      execResult({ exitCode: 1, stderr: 'failed to load vitest.config.ts: boom\n', durationMs: 20 }),
    ],
    settings: {},
  })
  await assert.rejects(
    failing.provider.discover({ root: ROOT }, callCtx()),
    (error) => {
      assert.equal(error.failure.code, 'discovery-failed')
      assert.match(error.failure.message, /exited with code 1/u)
      assert.match(error.failure.logTail, /failed to load vitest\.config/u)
      return true
    },
  )
})

// ─────────────────────────── node --test 运行 ───────────────────────────

test('★ node-test 运行：JUnit 映射 passed/failed/skipped/嵌套 suite、输出尾；单测失败不填整体 failure', async () => {
  const { provider, execution } = providerWith({
    files: NODE_WORKSPACE,
    settings: { runner: 'node-test' },
    responses: [
      execResult({
        exitCode: 1,
        stdout: NODE_JUNIT_ALL,
        stderr: 'run summary line',
        durationMs: 42,
      }),
    ],
  })
  const result = await provider.run({ root: ROOT, items: [] }, runCtx(execution.port))
  assert.equal(execution.execs.length, 1)
  const request = execution.execs[0]
  assert.equal(request.command, process.execPath)
  assert.deepEqual(request.args.slice(0, 2), ['--test', '--test-reporter=junit'])
  assert.deepEqual(request.args.slice(-2), ['tests/math.test.ts', 'tests/plain.test.js'])
  assert.equal(request.cwd, ROOT)

  assert.equal(result.status, 'failed')
  assert.equal(result.failure, undefined, 'per-test failures must not populate the tool-level failure')
  assert.equal(result.durationMs, 42)
  assert.match(result.outputTail, /run summary line/u)
  const byId = new Map(result.results.map((item) => [item.id, item]))
  assert.deepEqual([...byId.keys()], [
    'tests/math.test.ts#test:math > adds numbers',
    'tests/math.test.ts#test:math > is skipped',
    'tests/math.test.ts#test:math > fails intentionally',
    'tests/math.test.ts#test:math > inner > deep test',
    'tests/math.test.ts#test:plain passes',
    'tests/plain.test.js#test:js works',
  ])
  assert.equal(byId.get('tests/math.test.ts#test:math > adds numbers').status, 'passed')
  assert.equal(byId.get('tests/math.test.ts#test:math > adds numbers').durationMs, 0)
  assert.deepEqual(byId.get('tests/math.test.ts#test:math > adds numbers').location, {
    uri: 'tests/math.test.ts',
    range: { start: { line: 4, character: 5 }, end: { line: 4, character: 19 } },
  })
  assert.equal(byId.get('tests/math.test.ts#test:math > is skipped').status, 'skipped')
  const failed = byId.get('tests/math.test.ts#test:math > fails intentionally')
  assert.equal(failed.status, 'failed')
  assert.match(failed.message, /Expected 3 to be 4/u)
  assert.equal(byId.get('tests/math.test.ts#test:math > inner > deep test').status, 'passed')
  assert.equal(byId.get('tests/math.test.ts#test:plain passes').status, 'passed')
  assert.equal(byId.get('tests/plain.test.js#test:js works').status, 'passed')
})

test('★ node-test 选择：失败重跑 / 单项 / 套件只传对应文件与锚定 --test-name-pattern，结果按选择过滤', async () => {
  const failedId = 'tests/math.test.ts#test:math > fails intentionally'
  const rerun = providerWith({
    files: NODE_WORKSPACE,
    settings: { runner: 'node-test' },
    responses: [
      execResult({
        exitCode: 1,
        stdout: `<testsuites><testsuite name="math"><testcase name="fails intentionally" time="0.001" file="/private/work/app/tests/math.test.ts" failure="Expected 3 to be 4"><failure message="Expected 3 to be 4">boom</failure></testcase></testsuite></testsuites>`,
      }),
    ],
  })
  const rerunResult = await rerun.provider.run({ root: ROOT, items: [failedId] }, runCtx(rerun.execution.port))
  assert.deepEqual(rerun.execution.execs[0].args.slice(-2), [
    '--test-name-pattern=^math fails intentionally$',
    'tests/math.test.ts',
  ])
  assert.equal(rerunResult.status, 'failed')
  assert.deepEqual(rerunResult.results.map((item) => [item.id, item.status]), [[failedId, 'failed']])
  assert.match(rerunResult.results[0].message, /Expected 3 to be 4/u)

  // 单项通过（文件里其它用例即使出现在输出里也被过滤掉）。
  const single = providerWith({
    files: NODE_WORKSPACE,
    settings: { runner: 'node-test' },
    responses: [
      execResult({
        stdout: NODE_JUNIT_ALL,
      }),
    ],
  })
  const singleResult = await single.provider.run(
    { root: ROOT, items: ['tests/math.test.ts#test:plain passes'] },
    runCtx(single.execution.port),
  )
  assert.deepEqual(single.execution.execs[0].args.slice(-2), [
    '--test-name-pattern=^plain passes$',
    'tests/math.test.ts',
  ])
  assert.deepEqual(singleResult.results.map((item) => [item.id, item.status]), [
    ['tests/math.test.ts#test:plain passes', 'passed'],
  ])
  assert.equal(singleResult.status, 'passed')

  // 套件选择：prefix 锚定，并过滤掉套件外的结果。
  const suite = providerWith({
    files: NODE_WORKSPACE,
    settings: { runner: 'node-test' },
    responses: [execResult({ exitCode: 1, stdout: NODE_JUNIT_ALL })],
  })
  const suiteResult = await suite.provider.run(
    { root: ROOT, items: ['tests/math.test.ts#suite:math'] },
    runCtx(suite.execution.port),
  )
  assert.deepEqual(suite.execution.execs[0].args.slice(-2), [
    '--test-name-pattern=^math$',
    'tests/math.test.ts',
  ])
  assert.deepEqual([...new Set(suiteResult.results.map((item) => item.id))], [
    'tests/math.test.ts#test:math > adds numbers',
    'tests/math.test.ts#test:math > is skipped',
    'tests/math.test.ts#test:math > fails intentionally',
    'tests/math.test.ts#test:math > inner > deep test',
  ])
  assert.ok(!suiteResult.results.some((item) => item.id.endsWith('plain passes')))

  // 正则元字符转义。
  const specialFile = {
    'tests/special.test.ts': `import { test } from 'node:test'\ntest('handles (a + b) [x]?', () => {})\n`,
  }
  const special = providerWith({
    files: specialFile,
    settings: { runner: 'node-test' },
    responses: [execResult({ stdout: `<testsuites><testcase name="handles (a + b) [x]?" file="/work/app/tests/special.test.ts"/></testsuites>` })],
  })
  await special.provider.run(
    { root: ROOT, items: ['tests/special.test.ts#test:handles (a + b) [x]?'] },
    runCtx(special.execution.port),
  )
  assert.equal(
    special.execution.execs[0].args.at(-2),
    '--test-name-pattern=^handles \\(a \\+ b\\) \\[x\\]\\?$',
  )
})

test('★ 结果映射：发现树外动态用例补 id 并可重跑；整文件选择不传 pattern', async () => {
  const dynamicId = 'tests/math.test.ts#test:math > dynamically generated'
  const dynamic = providerWith({
    files: NODE_WORKSPACE,
    settings: { runner: 'node-test' },
    responses: [
      execResult({
        stdout: `<testsuites><testsuite name="math"><testcase name="dynamically generated" file="/work/app/tests/math.test.ts"/></testsuite></testsuites>`,
      }),
    ],
  })
  const result = await dynamic.provider.run({ root: ROOT, items: [] }, runCtx(dynamic.execution.port))
  assert.deepEqual(result.results.map((item) => [item.id, item.status]), [[dynamicId, 'passed']])
  assert.equal(result.results[0].location, undefined, 'undiscovered tests have no fabricated location')

  // 动态用例 id 可被重跑（文件存在即可，不要求在发现树里）。
  dynamic.execution.push(
    execResult({
      stdout: `<testsuites><testsuite name="math"><testcase name="dynamically generated" file="/work/app/tests/math.test.ts"/></testsuite></testsuites>`,
    }),
  )
  const rerun = await dynamic.provider.run({ root: ROOT, items: [dynamicId] }, runCtx(dynamic.execution.port))
  assert.equal(dynamic.execution.execs.at(-1).args.at(-2), '--test-name-pattern=^math dynamically generated$')
  assert.deepEqual(rerun.results.map((item) => item.id), [dynamicId])
  assert.equal(rerun.status, 'passed')

  // 整文件选择：不带 pattern，运行该文件全部用例。
  const whole = providerWith({
    files: NODE_WORKSPACE,
    settings: { runner: 'node-test' },
    responses: [execResult({ stdout: NODE_JUNIT_ALL })],
  })
  const wholeResult = await whole.provider.run(
    { root: ROOT, items: ['tests/plain.test.js'] },
    runCtx(whole.execution.port),
  )
  assert.ok(!whole.execution.execs[0].args.some((arg) => arg.startsWith('--test-name-pattern=')))
  assert.deepEqual(whole.execution.execs[0].args.slice(-1), ['tests/plain.test.js'])
  assert.deepEqual(wholeResult.results.map((item) => item.id), ['tests/plain.test.js#test:js works'])
})

test('★ 同名重复用例：全部运行按声明顺序得到 base / ~2 id；只重跑 ~2 时结果 id 保持 ~2', async () => {
  const duplicateFiles = {
    'tests/dup.test.ts': `import { describe, test } from 'node:test'
describe('group', () => {
  test('same', () => {})
  test('same', () => {})
})
`,
  }
  const duplicate = providerWith({
    files: duplicateFiles,
    settings: { runner: 'node-test' },
    responses: [
      execResult({
        exitCode: 1,
        stdout: `<testsuites><testsuite name="group"><testcase name="same" file="/work/app/tests/dup.test.ts"/><testcase name="same" file="/work/app/tests/dup.test.ts" failure="boom"><failure message="boom">boom</failure></testcase></testsuite></testsuites>`,
      }),
    ],
  })
  const all = await duplicate.provider.run({ root: ROOT, items: [] }, runCtx(duplicate.execution.port))
  assert.deepEqual(all.results.map((item) => [item.id, item.status]), [
    ['tests/dup.test.ts#test:group > same', 'passed'],
    ['tests/dup.test.ts#test:group > same~2', 'failed'],
  ])
  duplicate.execution.push(
    execResult({
      exitCode: 1,
      stdout: `<testsuites><testsuite name="group"><testcase name="same" file="/work/app/tests/dup.test.ts" failure="boom"><failure message="boom">boom</failure></testcase></testsuite></testsuites>`,
    }),
  )
  const rerun = await duplicate.provider.run(
    { root: ROOT, items: ['tests/dup.test.ts#test:group > same~2'] },
    runCtx(duplicate.execution.port),
  )
  assert.deepEqual(duplicate.execution.execs.at(-1).args.slice(-2), [
    '--test-name-pattern=^group same$',
    'tests/dup.test.ts',
  ])
  assert.deepEqual(rerun.results.map((item) => [item.id, item.status]), [
    ['tests/dup.test.ts#test:group > same~2', 'failed'],
  ])
  assert.equal(rerun.status, 'failed')
})

// ─────────────────────────── Vitest 运行 ───────────────────────────

test('★ Vitest 运行：list + TAP 映射 passed/failed/skipped/嵌套；失败消息与整体状态；失败重跑只跑选中项', async () => {
  const failedId = 'tests/math.test.ts#test:math > fails intentionally'
  const { provider, execution } = providerWith({
    files: VITEST_WORKSPACE,
    settings: {},
    responses: [
      execResult({ stdout: VITEST_LIST_JSON }),
      execResult({ exitCode: 1, stdout: VITEST_TAP_ALL, stderr: 'vitest summary', durationMs: 230 }),
    ],
  })
  const result = await provider.run({ root: ROOT, items: [] }, runCtx(execution.port))
  assert.equal(execution.execs.length, 2)
  assert.equal(execution.execs[0].args[1], 'list')
  const runRequest = execution.execs[1]
  assert.equal(runRequest.command, process.execPath)
  assert.equal(runRequest.args[0], `${ROOT}/node_modules/vitest/vitest.mjs`)
  assert.deepEqual(runRequest.args.slice(1, 3), ['run', '--reporter=tap'])
  assert.deepEqual(runRequest.args.slice(3), ['tests/plain.test.js', 'tests/math.test.ts'])
  assert.equal(runRequest.purpose, 'TypeScript tests (vitest)')

  assert.equal(result.status, 'failed')
  assert.equal(result.failure, undefined)
  assert.equal(result.durationMs, 230)
  assert.match(result.outputTail, /vitest summary/u)
  const byId = new Map(result.results.map((item) => [item.id, item]))
  assert.deepEqual([...byId.keys()], [
    'tests/plain.test.js#test:other passes',
    'tests/math.test.ts#test:math > adds numbers',
    'tests/math.test.ts#test:math > fails intentionally',
    'tests/math.test.ts#test:math > is skipped',
    'tests/math.test.ts#test:math > inner > deep test',
  ])
  assert.equal(byId.get('tests/plain.test.js#test:other passes').status, 'passed')
  assert.equal(byId.get('tests/math.test.ts#test:math > adds numbers').status, 'passed')
  assert.equal(byId.get('tests/math.test.ts#test:math > is skipped').status, 'skipped')
  const failed = byId.get(failedId)
  assert.equal(failed.status, 'failed')
  assert.match(failed.message, /expected 3 to be 4/u)
  assert.equal(byId.get('tests/math.test.ts#test:math > inner > deep test').status, 'passed')
  assert.equal(failed.durationMs, 2)
  assert.deepEqual(failed.location, {
    uri: 'tests/math.test.ts',
    range: { start: { line: 5, character: 2 }, end: { line: 5, character: 2 } },
  })

  // 重跑失败：runner 用 -t 锚定完整标题，TAP 里被跳过的兄弟用例不进入结果。
  execution.push(
    execResult({ stdout: VITEST_LIST_JSON }),
    execResult({ exitCode: 1, stdout: VITEST_TAP_FILTERED }),
  )
  const rerun = await provider.run({ root: ROOT, items: [failedId] }, runCtx(execution.port))
  const rerunRequest = execution.execs.at(-1)
  assert.deepEqual(rerunRequest.args.slice(-3), ['tests/math.test.ts', '-t', '^math > fails intentionally$'])
  assert.equal(rerun.status, 'failed')
  assert.deepEqual(rerun.results.map((item) => [item.id, item.status]), [[failedId, 'failed']])
})

test('★ Vitest 选择：套件选择用 `^path(?: > |$)`；单测通过；文件级失败映射到文件 id', async () => {
  const { provider, execution } = providerWith({
    files: VITEST_WORKSPACE,
    settings: {},
    responses: [
      execResult({ stdout: VITEST_LIST_JSON }),
      execResult({ stdout: VITEST_TAP_ALL }),
    ],
  })
  const suiteResult = await provider.run(
    { root: ROOT, items: ['tests/math.test.ts#suite:math'] },
    runCtx(execution.port),
  )
  assert.deepEqual(execution.execs.at(-1).args.slice(-3), [
    'tests/math.test.ts',
    '-t',
    '^math(?: > |$)',
  ])
  assert.deepEqual([...new Set(suiteResult.results.map((item) => item.id))], [
    'tests/math.test.ts#test:math > adds numbers',
    'tests/math.test.ts#test:math > fails intentionally',
    'tests/math.test.ts#test:math > is skipped',
    'tests/math.test.ts#test:math > inner > deep test',
  ])
  assert.equal(suiteResult.status, 'failed')
  assert.ok(!suiteResult.results.some((item) => item.id.includes('other passes')))

  // 单项通过：过滤掉 TAP 里因 -t 被 SKIP 的兄弟。
  execution.push(execResult({ stdout: VITEST_LIST_JSON }), execResult({ stdout: VITEST_TAP_ADD_ONLY }))
  const single = await provider.run(
    { root: ROOT, items: ['tests/math.test.ts#test:math > adds numbers'] },
    runCtx(execution.port),
  )
  assert.equal(single.status, 'passed')
  assert.deepEqual(single.results.map((item) => [item.id, item.status]), [
    ['tests/math.test.ts#test:math > adds numbers', 'passed'],
  ])

  // Vitest 文件加载失败（顶层 not ok 且无子项）→ 文件 id 的 failed 结果（带可读消息）。
  const fileFail = providerWith({
    files: {
      ...VITEST_WORKSPACE,
      'tests/broken.test.ts': 'this is not javascript (((\n',
    },
    settings: {},
    responses: [
      execResult({
        stdout: JSON.stringify([{ name: 'math > adds numbers', file: '/work/app/tests/math.test.ts' }]),
      }),
      execResult({
        exitCode: 1,
        stdout: `TAP version 13
1..1
not ok 1 - tests/broken.test.ts
    ---
    error:
        name: "Error"
        message: "No test suite found in file tests/broken.test.ts"
    ...
`,
      }),
    ],
  })
  const brokenResult = await fileFail.provider.run({ root: ROOT, items: [] }, runCtx(fileFail.execution.port))
  assert.equal(brokenResult.status, 'failed')
  assert.equal(brokenResult.results.length, 1)
  assert.equal(brokenResult.results[0].id, 'tests/broken.test.ts')
  assert.equal(brokenResult.results[0].status, 'failed')
  assert.match(brokenResult.results[0].message, /No test suite found/u)
})

// ─────────────────────────── 工具级失败 ───────────────────────────

test('★ 权限 / 设置失败：缺 workspace / execution 端口与 settings getter 抛错都可读且不启动进程', async () => {
  const workspace = workspaceOf(NODE_WORKSPACE)
  const withoutWorkspace = v2.createTypeScriptTestProvider({
    ports: () => ({}),
    settings: () => ({ runner: 'node-test' }),
  })
  await assert.rejects(
    withoutWorkspace.discover({ root: ROOT }, callCtx()),
    (error) => {
      assert.equal(error.failure.domain, 'permission')
      assert.equal(error.failure.code, 'permission-denied')
      assert.match(error.failure.message, /workspace port/u)
      return true
    },
  )

  const withoutExecution = v2.createTypeScriptTestProvider({
    ports: () => ({ workspace }),
    settings: () => ({ runner: 'node-test' }),
  })
  await assert.rejects(
    withoutExecution.run({ root: ROOT, items: [] }, runCtx(undefined)),
    (error) => {
      assert.equal(error.failure.domain, 'permission')
      assert.equal(error.failure.code, 'permission-denied')
      assert.match(error.failure.message, /execution port/u)
      return true
    },
  )

  const vitestNoExecution = v2.createTypeScriptTestProvider({
    ports: () => ({ workspace }),
    settings: () => ({ runner: 'vitest' }),
  })
  await assert.rejects(
    vitestNoExecution.discover({ root: ROOT }, callCtx()),
    (error) => {
      assert.equal(error.failure.domain, 'permission')
      assert.equal(error.failure.code, 'permission-denied')
      assert.match(error.failure.message, /execution port/u)
      return true
    },
  )

  const throwingSettings = v2.createTypeScriptTestProvider({
    ports: () => ({ workspace }),
    settings: () => {
      throw new Error('settings backend down')
    },
  })
  await assert.rejects(
    throwingSettings.discover({ root: ROOT }, callCtx()),
    (error) => {
      assert.equal(error.failure.domain, 'settings')
      assert.equal(error.failure.code, 'invalid-settings')
      assert.match(error.failure.message, /settings backend down/u)
      return true
    },
  )
})

test('★ 运行工具级失败：执行器抛错 / 超时 / 取消 / 非 0 退出且无失败结果 / tests-not-found / 非法 items', async () => {
  // 执行器抛错 → failed + execution-failed。
  const thrown = providerWith({
    files: NODE_WORKSPACE,
    settings: { runner: 'node-test' },
    responses: [new Error('exec port exploded')],
  })
  const thrownResult = await thrown.provider.run({ root: ROOT, items: [] }, runCtx(thrown.execution.port))
  assert.equal(thrownResult.status, 'failed')
  assert.equal(thrownResult.failure.code, 'execution-failed')
  assert.match(thrownResult.failure.message, /exec port exploded/u)

  // 超时（执行底座报 timedOut）→ failed + timeout，可读消息。
  const timeout = providerWith({
    files: NODE_WORKSPACE,
    settings: { runner: 'node-test', timeoutMs: 200 },
    responses: [execResult({ exitCode: null, stdout: '', stderr: 'still running', timedOut: true, durationMs: 200 })],
  })
  const timeoutResult = await timeout.provider.run({ root: ROOT, items: [] }, runCtx(timeout.execution.port))
  assert.equal(timeoutResult.status, 'failed')
  assert.equal(timeoutResult.failure.code, 'timeout')
  assert.match(timeoutResult.failure.message, /timed out after 200ms/u)
  assert.match(timeoutResult.outputTail, /still running/u)
  assert.equal(timeout.execution.execs[0].timeoutMs, 200)

  // 执行底座报 cancelled → status cancelled / cancelled:true / failure.code cancelled。
  const cancelled = providerWith({
    files: NODE_WORKSPACE,
    settings: { runner: 'node-test' },
    responses: [execResult({ exitCode: null, stdout: '', stderr: '', cancelled: true, durationMs: 8 })],
  })
  const cancelledResult = await cancelled.provider.run({ root: ROOT, items: [] }, runCtx(cancelled.execution.port))
  assert.equal(cancelledResult.status, 'cancelled')
  assert.equal(cancelledResult.cancelled, true)
  assert.equal(cancelledResult.failure.code, 'cancelled')
  assert.equal(cancelledResult.failure.domain, 'test')

  // 已中止的 ctx.signal：run 直接 cancelled，不调用 exec；discover 抛 execution/cancelled。
  const aborted = new AbortController()
  aborted.abort()
  const preAborted = providerWith({
    files: NODE_WORKSPACE,
    settings: { runner: 'node-test' },
    responses: [],
  })
  const preResult = await preAborted.provider.run(
    { root: ROOT, items: [] },
    runCtx(preAborted.execution.port, PROVIDER_ID, ROOT, { signal: aborted.signal }),
  )
  assert.equal(preResult.status, 'cancelled')
  assert.equal(preAborted.execution.execs.length, 0)
  await assert.rejects(
    preAborted.provider.discover({ root: ROOT }, { ...callCtx(), signal: aborted.signal }),
    (error) => {
      assert.equal(error.failure.domain, 'execution')
      assert.equal(error.failure.code, 'cancelled')
      return true
    },
  )

  // 非 0 退出且没有任何失败用例结果（例如 runner 配置错误）→ test-command-failed + 输出尾。
  const nonzero = providerWith({
    files: NODE_WORKSPACE,
    settings: { runner: 'node-test', extraArgs: ['--this-flag-does-not-exist'] },
    responses: [
      execResult({ exitCode: 9, stdout: '', stderr: 'bad option --this-flag-does-not-exist', durationMs: 12 }),
    ],
  })
  const nonzeroResult = await nonzero.provider.run({ root: ROOT, items: [] }, runCtx(nonzero.execution.port))
  assert.equal(nonzeroResult.status, 'failed')
  assert.equal(nonzeroResult.failure.code, 'test-command-failed')
  assert.match(nonzeroResult.failure.message, /non-zero code without reporting failed test results/u)
  assert.match(nonzeroResult.failure.message, /bad option/u)
  assert.match(nonzeroResult.failure.logTail, /bad option/u)
  assert.ok(nonzero.execution.execs[0].args.includes('--this-flag-does-not-exist'))

  // 选中项没有任何结果（Node 对不匹配 pattern 会输出一条合成文件级通过用例）→ tests-not-found。
  const notFound = providerWith({
    files: NODE_WORKSPACE,
    settings: { runner: 'node-test' },
    responses: [
      execResult({
        stdout: `<testsuites><testcase name="math.test.ts" time="0.001" classname="test" file="/work/app/tests/math.test.ts"/></testsuites>`,
      }),
    ],
  })
  const notFoundResult = await notFound.provider.run(
    { root: ROOT, items: ['tests/math.test.ts#test:math > missing'] },
    runCtx(notFound.execution.port),
  )
  assert.equal(notFoundResult.status, 'failed')
  assert.equal(notFoundResult.failure.code, 'tests-not-found')
  assert.deepEqual(notFoundResult.results, [])

  // 全部运行但无任何测试输出 / 退出 0 → passed + 空结果（与 pytest 未收集到测试同精神）。
  const empty = providerWith({
    files: { 'package.json': '{}' },
    settings: { runner: 'node-test' },
    responses: [execResult({ stdout: '<testsuites></testsuites>\n' })],
  })
  const emptyResult = await empty.provider.run({ root: ROOT, items: [] }, runCtx(empty.execution.port))
  assert.equal(emptyResult.status, 'passed')
  assert.deepEqual(emptyResult.results, [])

  // 非法 items：不启动任何进程，返回可读 invalid-request。
  for (const items of [[42], [''], ['   '], ['../outside.test.ts'], ['missing.test.ts'], ['tests/math.test.ts#test:'], ['weird#marker']]) {
    const invalid = providerWith({
      files: NODE_WORKSPACE,
      settings: { runner: 'node-test' },
      responses: [],
    })
    const invalidResult = await invalid.provider.run({ root: ROOT, items }, runCtx(invalid.execution.port))
    assert.equal(invalidResult.status, 'failed', JSON.stringify(items))
    assert.equal(invalidResult.failure.code, 'invalid-request', JSON.stringify(items))
    assert.equal(invalid.execution.execs.length, 0, JSON.stringify(items))
  }
})

test('★ 运行命令：nodeCommand / extraArgs 设置生效；无文件时 node --test 让 runner 自行发现', async () => {
  const custom = providerWith({
    files: NODE_WORKSPACE,
    settings: {
      runner: 'node-test',
      nodeCommand: '/opt/node/bin/node',
      extraArgs: ['--no-warnings', '--experimental-test-coverage'],
      timeoutMs: 7000,
    },
    responses: [execResult({ stdout: '' })],
  })
  const result = await custom.provider.run({ root: ROOT, items: [] }, runCtx(custom.execution.port))
  assert.equal(custom.execution.execs[0].command, '/opt/node/bin/node')
  assert.deepEqual(custom.execution.execs[0].args.slice(0, 4), [
    '--test',
    '--test-reporter=junit',
    '--no-warnings',
    '--experimental-test-coverage',
  ])
  assert.equal(custom.execution.execs[0].timeoutMs, 7000)
  assert.equal(result.status, 'passed')

  // 发现不到测试文件时仍让 node --test 自己发现（不伪造“无测试”结论）。
  const noFiles = providerWith({
    files: { 'package.json': '{}' },
    settings: { runner: 'node-test' },
    responses: [execResult({ stdout: '<testsuites></testsuites>' })],
  })
  await noFiles.provider.run({ root: ROOT, items: [] }, runCtx(noFiles.execution.port))
  assert.deepEqual(noFiles.execution.execs[0].args, ['--test', '--test-reporter=junit'])
})
