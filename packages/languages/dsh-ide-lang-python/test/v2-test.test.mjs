/**
 * Python 语言包 Language Platform v2 —— W4 测试提供者（`python#test`）测试。
 *
 * 覆盖：
 * - manifest / descriptor / 设置 Schema 与 shared 的 test 角色能力词表一致；
 * - 纯解析函数：pytest `--collect-only -q` 输出 → suite/test 树；verbose / `-rA`
 *   结果行 → `TestResult`（相对路径、去重、状态合并、` - message`）；
 * - 真实 `LanguagePlatform` + `RoleGateway` + fake ExecutionPort 的端到端：
 *   `gateway.testDiscover` 的请求字段（providerId/command/args/cwd/signal/timeoutMs）、
 *   suite 分组、exit 5、`discovery-failed` issue 与输出尾截断；
 *   `gateway.testRun` 的结果映射、`rerunFailed` 语义（items → 位置参数）、
 *   exit 5 约定、汇总 `__pytest__`、全部通过/全部跳过、超时、取消、执行器异常；
 * - 权限：平台无 execution 端口 / manifest 未授予 `process.exec` → `permission-denied`；
 * - 设置：`platform.settingsOf('python#test')` 默认 / 覆盖 / 非法 issues；非法值运行时回退；
 * - `rerunFailed`/参数注入防护：每个 item 是独立 argv 元素，`-` 开头的目标前插入 `--`；
 * - `resolveRoleProviders('test', ...)`、`reconcile('python').ok`、dispose 与冲突回滚。
 *
 * 依赖编译产物：
 * - 宿主侧：`../lib/`（lead 统一构建；本地验证可用 `PYTHON_V2_LIB=../.scratch/lib`）；
 * - `dsh-ide-languages`：`../../../base/dsh-ide-languages/lib/`（可用
 *   `DSH_IDE_LANGUAGES_LIB` 指向临时编译目录）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const LIB = process.env.PYTHON_V2_LIB ?? '../lib'

const DSH_LIB = (() => {
  const raw = process.env.DSH_IDE_LANGUAGES_LIB
  if (raw === undefined || raw === '') {
    return new URL('../../../base/dsh-ide-languages/lib/', import.meta.url).href
  }
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  const absolute = path.resolve(raw.endsWith('/') ? raw : `${raw}/`)
  return pathToFileURL(absolute.endsWith('/') ? absolute : `${absolute}/`).href
})()

const {
  ProviderError,
  ROLE_CAPABILITIES,
  providerDescriptorProblem,
  providerMatchesManifest,
  validateManifest,
  validateSettingsSchema,
} = await import('@zhangzhian/dsh-ide-shared/language-v2')
const { PYTHON_V2_MANIFEST } = await import(`${LIB}/v2/manifest.js`)
const { PYTHON_V2_PROVIDER_IDS } = await import(`${LIB}/v2/providers.js`)
const {
  DEFAULT_TEST_SETTINGS_SCHEMA,
  PYTHON_TEST_COMMAND,
  PYTHON_TEST_DISCOVER_ARGS,
  PYTHON_TEST_OUTPUT_TAIL_CHARS,
  PYTHON_TEST_RUN_ARGS,
  PYTHON_TEST_TIMEOUT_MS,
  PYTEST_SUMMARY_RESULT_ID,
  createPythonTestProvider,
  isPytestTestFile,
  parsePythonTestDefinitionRanges,
  parsePytestCollectedItems,
  parsePytestTestResults,
  pythonTestDefinitionRange,
  pythonTestNodePath,
} = await import(`${LIB}/v2/test-provider.js`)
const { registerPythonV2 } = await import(`${LIB}/v2/register.js`)
const v2Index = await import(`${LIB}/v2/index.js`)
const { LanguagePlatform } = await import(`${DSH_LIB}host/kernel.js`)
const { RoleGateway } = await import(`${DSH_LIB}host/role-gateway.js`)

// ─────────────────────────── 夹具 ───────────────────────────

const ROOT = '/ws'
const PROVIDER_ID = 'python#test'

/** fake ExecutionPort：记录每次 exec 请求，handler 可返回固定结果 / Promise。 */
function fakeExecution(handler) {
  const requests = []
  return {
    requests,
    port: {
      async exec(request) {
        requests.push(request)
        return typeof handler === 'function' ? await handler(request, requests.length) : handler
      },
      async start() {
        throw new Error('fake ExecutionPort.start must not be called by the test provider')
      },
    },
  }
}

function executionOf(result) {
  return fakeExecution(() => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 7, ...result }))
}

function fakeWorkspace(files = {}) {
  const calls = []
  return {
    calls,
    port: {
      async list(uri, root) {
        calls.push(['list', uri, root])
        return []
      },
      async readFile(uri, root) {
        calls.push(['readFile', uri, root])
        if (typeof files === 'function') return await files(uri, root)
        return typeof files === 'object' && files !== null ? files[uri] : undefined
      },
      async exists(uri, root) {
        calls.push(['exists', uri, root])
        return false
      },
      async search(query, root) {
        calls.push(['search', query, root])
        return []
      },
    },
  }
}

/** 注册整个 Python v2 包（真实 LanguagePlatform）并构造 RoleGateway。 */
function setup(execution, workspace = fakeWorkspace()) {
  const platform = new LanguagePlatform({
    ports: {
      ...(execution === undefined ? {} : { execution: execution.port }),
      workspace: workspace.port,
    },
  })
  const registration = registerPythonV2(platform)
  const gateway = new RoleGateway(platform)
  return { platform, gateway, registration, workspace }
}

function makeCtx(overrides = {}) {
  return {
    root: ROOT,
    languageId: 'python',
    providerId: PROVIDER_ID,
    signal: new AbortController().signal,
    log: () => {},
    ...overrides,
  }
}

function makeRunCtx(execution, overrides = {}) {
  return {
    ...makeCtx(),
    ...(execution === undefined ? {} : { execution }),
    ...overrides,
  }
}

function runRequest(overrides = {}) {
  return { root: ROOT, items: [], ...overrides }
}

async function rejectionOf(promise) {
  let caught
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof ProviderError, `expected ProviderError, got ${String(caught)}`)
  return caught
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

/** Python 测试源码夹具（行号与测试断言中的 0-based 行号一致）。 */
const PYTHON_TEST_SOURCE = [
  'import pytest', // 0
  '', // 1
  '@pytest.mark.parametrize("value", [1, 2])', // 2
  'def test_param(value):', // 3
  '    assert value', // 4
  '', // 5
  '@decorator', // 6
  '@another_decorator', // 7
  'async def test_async_decorated():', // 8
  '    pass', // 9
  '', // 10
  'class TestMath:', // 11
  '    def test_add(self):', // 12
  '        pass', // 13
  '', // 14
  '    @pytest.mark.skip', // 15
  '    async def test_async_method(self):', // 16
  '        pass', // 17
  '', // 18
  '    class TestInner:', // 19
  '        @decorator', // 20
  '        def test_nested(self):', // 21
  '            pass', // 22
  '', // 23
  'def test_top():', // 24
  '    def test_not_collected():', // 25
  '        pass', // 26
].join('\n')

// ─────────────────────────── manifest / descriptor / schema ───────────────────────────

test('manifest and factory expose python#test with the shared test capabilities', () => {
  const ids = PYTHON_V2_MANIFEST.providers.map((provider) => provider.id)
  assert.ok(ids.includes('test'))
  assert.equal(PYTHON_V2_PROVIDER_IDS.test, 'python#test')
  assert.equal(validateManifest(PYTHON_V2_MANIFEST).ok, true)
  assert.deepEqual([...ROLE_CAPABILITIES.test], ['discover', 'run', 'rerunFailed'])

  const entry = PYTHON_V2_MANIFEST.providers.find((provider) => provider.id === 'test')
  assert.deepEqual(entry, {
    id: 'test',
    role: 'test',
    name: 'Python tests',
    scope: 'language',
    languages: ['python'],
    capabilities: ['discover', 'run', 'rerunFailed'],
    availability: 'auto',
    settingsSchema: 'settings/test.schema.json',
  })

  const provider = createPythonTestProvider()
  assert.equal(provider.id, 'python#test')
  assert.equal(provider.role, 'test')
  assert.equal(provider.name, 'Python tests')
  assert.equal(provider.scope, 'language')
  assert.deepEqual(provider.languages, ['python'])
  assert.deepEqual(provider.capabilities, ['discover', 'run', 'rerunFailed'])
  assert.equal(provider.availability, 'auto')
  assert.equal(Object.hasOwn(provider, 'priority'), false)
  assert.equal(providerDescriptorProblem(provider), undefined)
  assert.equal(providerMatchesManifest(PYTHON_V2_MANIFEST, provider), undefined)
  assert.equal(typeof provider.discover, 'function')
  assert.equal(typeof provider.run, 'function')

  // packId 覆盖只影响 canonical id 前缀；原生 manifest 提供其余元数据。
  const custom = createPythonTestProvider({ packId: 'custom' })
  assert.equal(custom.id, 'custom#test')
  assert.equal(custom.role, 'test')
  assert.equal(custom.name, 'Python tests')
  assert.deepEqual(custom.capabilities, ['discover', 'run', 'rerunFailed'])

  // index.ts 重新导出。
  assert.equal(v2Index.createPythonTestProvider, createPythonTestProvider)
  assert.equal(v2Index.DEFAULT_TEST_SETTINGS_SCHEMA, DEFAULT_TEST_SETTINGS_SCHEMA)
  assert.equal(v2Index.parsePytestCollectedItems, parsePytestCollectedItems)
  assert.equal(v2Index.parsePytestTestResults, parsePytestTestResults)
})

test('DEFAULT_TEST_SETTINGS_SCHEMA is valid and documents defaults and strictness', () => {
  assert.deepEqual(validateSettingsSchema(DEFAULT_TEST_SETTINGS_SCHEMA), [])
  // W4：manifest 声明的 settings/test.schema.json 是同一份 schema（注册时由
  // loadManifestSettingsSchemasSync 读取；不再经 registerProvider 内联传入）。
  assert.deepEqual(
    JSON.parse(readFileSync(new URL('../settings/test.schema.json', import.meta.url), 'utf8')),
    DEFAULT_TEST_SETTINGS_SCHEMA,
  )
  assert.equal(DEFAULT_TEST_SETTINGS_SCHEMA.type, 'object')
  assert.equal(DEFAULT_TEST_SETTINGS_SCHEMA.additionalProperties, false)
  assert.deepEqual(Object.keys(DEFAULT_TEST_SETTINGS_SCHEMA.properties), [
    'command',
    'discoverArgs',
    'runArgs',
    'extraArgs',
    'timeoutMs',
  ])
  const props = DEFAULT_TEST_SETTINGS_SCHEMA.properties
  assert.equal(props.command.type, 'string')
  assert.equal(props.command.default, PYTHON_TEST_COMMAND)
  assert.equal(props.discoverArgs.type, 'array')
  assert.equal(props.discoverArgs.items.type, 'string')
  assert.deepEqual(props.discoverArgs.default, ['-m', 'pytest', '--collect-only', '-q'])
  assert.equal(props.runArgs.type, 'array')
  assert.equal(props.runArgs.items.type, 'string')
  assert.deepEqual(props.runArgs.default, ['-m', 'pytest', '-v', '--tb=short'])
  assert.deepEqual(props.extraArgs.default, [])
  assert.equal(props.timeoutMs.type, 'number')
  assert.equal(props.timeoutMs.default, 120_000)

  assert.equal(PYTHON_TEST_COMMAND, 'python')
  assert.deepEqual([...PYTHON_TEST_DISCOVER_ARGS], ['-m', 'pytest', '--collect-only', '-q'])
  assert.deepEqual([...PYTHON_TEST_RUN_ARGS], ['-m', 'pytest', '-v', '--tb=short'])
  assert.equal(PYTHON_TEST_TIMEOUT_MS, 120_000)
  assert.equal(PYTHON_TEST_OUTPUT_TAIL_CHARS, 4096)
  assert.equal(PYTEST_SUMMARY_RESULT_ID, '__pytest__')
})

// ─────────────────────────── 纯解析函数 ───────────────────────────

test('parsePytestCollectedItems groups by file, dedupes, preserves order and relativizes absolute paths', () => {
  const stdout = [
    'tests/a.py::test_1',
    'tests/b.py::test_2',
    'tests/a.py::test_1',
    'tests/a.py::test_3',
    '/ws/tests/c.py::test_4',
    '/outside/elsewhere.py::test_5',
    'tests\\win\\test_w.py::test_6',
    'tests/a.py::test_param[a::b c]',
    '',
    '============================= warnings summary =============================',
    '/usr/lib/python3.11/site-packages/foo.py:10: DeprecationWarning: blah',
    '3 tests collected in 0.02s',
    'no tests ran in 0.01s',
  ].join('\n')
  const items = parsePytestCollectedItems(stdout, '/ws/')
  assert.deepEqual(
    items.map((suite) => [suite.id, suite.label, suite.kind, suite.uri]),
    [
      ['tests/a.py', 'a.py', 'suite', 'tests/a.py'],
      ['tests/b.py', 'b.py', 'suite', 'tests/b.py'],
      ['tests/c.py', 'c.py', 'suite', 'tests/c.py'],
      ['/outside/elsewhere.py', 'elsewhere.py', 'suite', '/outside/elsewhere.py'],
      ['tests/win/test_w.py', 'test_w.py', 'suite', 'tests/win/test_w.py'],
    ],
  )
  assert.deepEqual(
    items[0].children.map((child) => [child.id, child.label, child.kind, child.uri]),
    [
      ['tests/a.py::test_1', 'test_1', 'test', 'tests/a.py'],
      ['tests/a.py::test_3', 'test_3', 'test', 'tests/a.py'],
      ['tests/a.py::test_param[a::b c]', 'test_param[a::b c]', 'test', 'tests/a.py'],
    ],
  )
  assert.deepEqual(
    items[1].children.map((child) => child.id),
    ['tests/b.py::test_2'],
  )
  assert.deepEqual(
    items[2].children.map((child) => child.id),
    ['tests/c.py::test_4'],
  )
  assert.deepEqual(
    items[3].children.map((child) => child.id),
    ['/outside/elsewhere.py::test_5'],
  )
  // 不伪造 range / title。
  for (const suite of items) {
    assert.equal(Object.hasOwn(suite, 'range'), false)
    assert.equal(Object.hasOwn(suite, 'title'), false)
    for (const child of suite.children) {
      assert.equal(Object.hasOwn(child, 'range'), false)
      assert.equal(Object.hasOwn(child, 'title'), false)
    }
  }
  // 空输出 / 纯噪声 → []。
  assert.deepEqual(parsePytestCollectedItems('', '/ws'), [])
  assert.deepEqual(parsePytestCollectedItems('no tests ran in 0.01s\n', '/ws'), [])
})

test('pythonTestNodePath strips file prefix and parameter suffix without splitting inside brackets', () => {
  assert.deepEqual(pythonTestNodePath('tests/test_a.py::test_x'), ['test_x'])
  assert.deepEqual(pythonTestNodePath('tests/test_a.py::test_x[param]'), ['test_x'])
  assert.deepEqual(pythonTestNodePath('tests/test_a.py::TestClass::test_x[a::b c]'), [
    'TestClass',
    'test_x',
  ])
  assert.deepEqual(
    pythonTestNodePath('tests\\win\\test_a.py::TestOuter::TestInner::test_x[1][a::b]'),
    ['TestOuter', 'TestInner', 'test_x'],
  )
  assert.equal(pythonTestNodePath('tests/test_a.py'), undefined)
  assert.equal(pythonTestNodePath('tests/test_a.py::'), undefined)
  assert.equal(pythonTestNodePath('tests/test_a.py::[param]'), undefined)
  assert.equal(pythonTestNodePath('::test_x'), undefined)
  assert.equal(pythonTestNodePath(''), undefined)
})

test('parsePythonTestDefinitionRanges maps top-level, async, decorated, class and nested-class definitions to def lines', () => {
  const index = parsePythonTestDefinitionRanges(PYTHON_TEST_SOURCE)
  assert.deepEqual(
    [...index.keys()].sort(),
    [
      'TestMath::TestInner::test_nested',
      'TestMath::test_add',
      'TestMath::test_async_method',
      'test_async_decorated',
      'test_param',
      'test_top',
    ],
  )
  // 装饰器的行不算：range 落在 def / async def 所在行（函数名 token）。
  assert.deepEqual(index.get('test_param'), {
    start: { line: 3, character: 4 },
    end: { line: 3, character: 14 },
  })
  assert.deepEqual(index.get('test_async_decorated'), {
    start: { line: 8, character: 10 },
    end: { line: 8, character: 30 },
  })
  assert.deepEqual(index.get('TestMath::test_add'), {
    start: { line: 12, character: 8 },
    end: { line: 12, character: 16 },
  })
  assert.deepEqual(index.get('TestMath::test_async_method'), {
    start: { line: 16, character: 14 },
    end: { line: 16, character: 31 },
  })
  assert.deepEqual(index.get('TestMath::TestInner::test_nested'), {
    start: { line: 21, character: 12 },
    end: { line: 21, character: 23 },
  })
  assert.deepEqual(index.get('test_top'), {
    start: { line: 24, character: 4 },
    end: { line: 24, character: 12 },
  })
  // 函数体内的嵌套函数不是独立的 pytest 测试项。
  assert.equal(index.has('test_not_collected'), false)
  assert.equal(index.has('test_missing'), false)
  // 不伪造位置：非源码文本返回空映射。
  assert.equal(parsePythonTestDefinitionRanges('').size, 0)
  // 装饰器包住的类、嵌套类与多行签名同样落到 def 行。
  const decoratedClass = [
    '@register',
    '@class_decorator',
    'class TestOuter:',
    '    class TestInner:',
    '        @decorator',
    '        def test_deep(',
    '            self,',
    '        ):',
    '            pass',
  ].join('\n')
  assert.deepEqual(
    parsePythonTestDefinitionRanges(decoratedClass).get('TestOuter::TestInner::test_deep'),
    { start: { line: 5, character: 12 }, end: { line: 5, character: 21 } },
  )
})

test('pythonTestDefinitionRange maps parameterized node ids and leaves unknown mappings undefined', () => {
  const rangeOf = (nodeId) => pythonTestDefinitionRange(PYTHON_TEST_SOURCE, nodeId)
  assert.deepEqual(rangeOf('tests/test_a.py::test_param'), {
    start: { line: 3, character: 4 },
    end: { line: 3, character: 14 },
  })
  assert.deepEqual(rangeOf('tests/test_a.py::test_param[1]'), {
    start: { line: 3, character: 4 },
    end: { line: 3, character: 14 },
  })
  // 参数 id 里的 `::` / 空格不会破坏类路径解析。
  assert.deepEqual(rangeOf('tests/test_a.py::TestMath::test_add[a::b c]'), {
    start: { line: 12, character: 8 },
    end: { line: 12, character: 16 },
  })
  assert.deepEqual(rangeOf('tests/test_a.py::TestMath::TestInner::test_nested[2]'), {
    start: { line: 21, character: 12 },
    end: { line: 21, character: 23 },
  })
  assert.deepEqual(rangeOf('tests/test_a.py::test_async_decorated'), {
    start: { line: 8, character: 10 },
    end: { line: 8, character: 30 },
  })
  assert.deepEqual(rangeOf('tests\\win\\test_a.py::test_top'), {
    start: { line: 24, character: 4 },
    end: { line: 24, character: 12 },
  })
  // 未知 / 错位映射不产生 range。
  assert.equal(rangeOf('tests/test_a.py::test_missing'), undefined)
  assert.equal(rangeOf('tests/test_a.py::TestMath::test_missing'), undefined)
  assert.equal(rangeOf('tests/test_a.py::TestOther::test_add'), undefined)
  assert.equal(rangeOf('tests/test_a.py::test_not_collected'), undefined)
  assert.equal(rangeOf('tests/test_a.py'), undefined)
  assert.equal(rangeOf(''), undefined)
  // 没有行为回归：纯收集解析仍不填 range。
  for (const suite of parsePytestCollectedItems('tests/test_a.py::test_param[1]\n', '/ws')) {
    assert.equal(Object.hasOwn(suite, 'range'), false)
    for (const child of suite.children) assert.equal(Object.hasOwn(child, 'range'), false)
  }
})

test('isPytestTestFile matches pytest default test file naming', () => {
  for (const uri of [
    'test_a.py',
    'tests/test_a.py',
    'tests/a b/test_math.py',
    'tests\\win\\test_w.py',
    'tests/a_test.py',
    'tests/_test.py',
    'test_.py',
  ]) {
    assert.equal(isPytestTestFile(uri), true, uri)
  }
  for (const uri of [
    'tests/helper.py',
    'tests/conftest.py',
    'tests/test_a.pyi',
    'tests/test_a.txt',
    'tests/test_data.json',
    'tests',
    'tests/test_dir/',
    'README.md',
    'tests/test_a.py::test_x',
    '',
  ]) {
    assert.equal(isPytestTestFile(uri), false, uri)
  }
})

test('parsePytestTestResults merges verbose lines and -rA summary messages', () => {
  const stdout = [
    'tests/a.py::test_pass PASSED [ 20%]',
    'tests/a.py::test_fail FAILED [ 40%]',
    'tests/a.py::test_skip SKIPPED (reason here) [ 60%]',
    'tests/a.py::test_xfail XFAIL (expected) [ 80%]',
    'tests/a.py::test_xpass XPASS [ 90%]',
    '/ws/tests/b.py::test_abs PASSED [100%]',
    'tests/a.py::test_param[a - b] FAILED [ 95%]',
    '',
    '=========================== short test summary info ============================',
    'PASSED tests/a.py::test_pass',
    'FAILED tests/a.py::test_fail - AssertionError: assert 1 == 2',
    'XFAIL tests/a.py::test_xfail - expected',
    'FAILED tests/b.py::test_abs - AssertionError: abs failed',
    'FAILED tests/a.py::test_param[a - b] - AssertionError: spaced param failed',
    'ERROR tests/c.py - ImportError: cannot import name x',
    'SKIPPED [1] tests/a.py:5: reason here',
    '1 failed, 1 passed, 1 skipped, 1 xfailed, 1 xpassed in 0.12s',
  ].join('\n')
  assert.deepEqual(parsePytestTestResults(stdout, '/ws'), [
    { id: 'tests/a.py::test_pass', status: 'passed' },
    { id: 'tests/a.py::test_fail', status: 'failed', message: 'AssertionError: assert 1 == 2' },
    { id: 'tests/a.py::test_skip', status: 'skipped', message: 'reason here' },
    { id: 'tests/a.py::test_xfail', status: 'skipped', message: 'expected' },
    { id: 'tests/a.py::test_xpass', status: 'passed' },
    // 同一 id 先 PASSED 后摘要 FAILED：状态升级为 failed，并补上摘要 message。
    { id: 'tests/b.py::test_abs', status: 'failed', message: 'AssertionError: abs failed' },
    // 参数化 id 里的 ` - ` 不会被误当作 node id 与 message 的分隔符。
    {
      id: 'tests/a.py::test_param[a - b]',
      status: 'failed',
      message: 'AssertionError: spaced param failed',
    },
    // 文件级 ERROR（collection error）没有 node id，id 为文件路径。
    { id: 'tests/c.py', status: 'failed', message: 'ImportError: cannot import name x' },
  ])

  // 无百分比 / 无摘要的 classic verbose 行。
  assert.deepEqual(
    parsePytestTestResults(
      'tests/a.py::test_plain PASSED\ntests/a.py::test_plain_fail FAILED\n',
    ),
    [
      { id: 'tests/a.py::test_plain', status: 'passed' },
      { id: 'tests/a.py::test_plain_fail', status: 'failed' },
    ],
  )

  // 重复的 verbose 行按 failed > passed > skipped 合并（teardown ERROR 覆盖 PASSED）。
  assert.deepEqual(
    parsePytestTestResults(
      [
        'tests/a.py::test_teardown PASSED [ 50%]',
        'tests/a.py::test_teardown ERROR [ 50%]',
        'tests/a.py::test_param[a b] SKIPPED (why) [100%]',
      ].join('\n'),
    ),
    [
      { id: 'tests/a.py::test_teardown', status: 'failed' },
      { id: 'tests/a.py::test_param[a b]', status: 'skipped', message: 'why' },
    ],
  )
})

// ─────────────────────────── 发现：端到端 ───────────────────────────

test('gateway.testDiscover parses collection output into per-file suites with attribution', async () => {
  const execution = executionOf({
    exitCode: 0,
    stdout: [
      'tests/test_a.py::test_one',
      'tests/test_a.py::TestClass::test_two',
      'tests/test_b.py::test_param[a b]',
      'WARNING: something unrelated',
      '',
      '3 tests collected in 0.02s',
    ].join('\n'),
    durationMs: 12,
  })
  const { gateway, registration } = setup(execution)
  try {
    const { items, issues } = await gateway.testDiscover({ root: ROOT, languageId: 'python' })
    assert.deepEqual(issues, [])
    assert.equal(items.length, 1)
    assert.equal(items[0].providerId, PROVIDER_ID)
    assert.deepEqual(items[0].items, [
      {
        id: 'tests/test_a.py',
        label: 'test_a.py',
        kind: 'suite',
        uri: 'tests/test_a.py',
        children: [
          {
            id: 'tests/test_a.py::test_one',
            label: 'test_one',
            kind: 'test',
            uri: 'tests/test_a.py',
          },
          {
            id: 'tests/test_a.py::TestClass::test_two',
            label: 'TestClass::test_two',
            kind: 'test',
            uri: 'tests/test_a.py',
          },
        ],
      },
      {
        id: 'tests/test_b.py',
        label: 'test_b.py',
        kind: 'suite',
        uri: 'tests/test_b.py',
        children: [
          {
            id: 'tests/test_b.py::test_param[a b]',
            label: 'test_param[a b]',
            kind: 'test',
            uri: 'tests/test_b.py',
          },
        ],
      },
    ])
    assert.equal(execution.requests.length, 1)
    const request = execution.requests[0]
    assert.equal(request.providerId, PROVIDER_ID)
    assert.equal(request.command, PYTHON_TEST_COMMAND)
    assert.deepEqual(request.args, ['-m', 'pytest', '--collect-only', '-q'])
    assert.equal(request.cwd, ROOT)
    assert.equal(request.timeoutMs, PYTHON_TEST_TIMEOUT_MS)
    assert.equal(request.signal instanceof AbortSignal, true)
    assert.equal(request.signal.aborted, false)
  } finally {
    registration.dispose()
  }
})

test('discover appends uri as one argv element, honors settings and falls back on invalid settings', async () => {
  const execution = executionOf({ exitCode: 0, stdout: 'tests/a.py::test_one\n' })
  const { platform, gateway, registration } = setup(execution)
  try {
    platform.setSettings(PROVIDER_ID, 'global', {
      command: 'python3.12',
      discoverArgs: ['-m', 'pytest', '--collect-only', '-qq'],
      extraArgs: ['-p', 'no:cacheprovider'],
      timeoutMs: 4321,
    })
    const { issues } = await gateway.testDiscover({
      root: ROOT,
      languageId: 'python',
      uri: 'tests/a b/test_a.py',
    })
    assert.deepEqual(issues, [])
    const request = execution.requests[0]
    assert.equal(request.command, 'python3.12')
    assert.deepEqual(request.args, [
      '-m',
      'pytest',
      '--collect-only',
      '-qq',
      '-p',
      'no:cacheprovider',
      'tests/a b/test_a.py',
    ])
    assert.equal(request.timeoutMs, 4321)
  } finally {
    registration.dispose()
  }

  // 非法设置值：schema 报 issues，但运行时按字段回退到内置默认值。
  const execution2 = executionOf({ exitCode: 0, stdout: 'tests/a.py::test_one\n' })
  const second = setup(execution2)
  try {
    second.platform.setSettings(PROVIDER_ID, 'global', {
      command: '',
      discoverArgs: ['-m', 5],
      extraArgs: 'not-an-array',
      timeoutMs: 0,
    })
    const { issues } = await second.gateway.testDiscover({
      root: ROOT,
      languageId: 'python',
      uri: 'tests/test_invalid.py',
    })
    assert.deepEqual(issues, [])
    const request = execution2.requests[0]
    assert.equal(request.command, PYTHON_TEST_COMMAND)
    assert.deepEqual(request.args, ['-m', 'pytest', '--collect-only', '-q', 'tests/test_invalid.py'])
    assert.equal(request.timeoutMs, 120_000)
    // command '' / timeoutMs 0 在 schema 里类型合法（仅运行时回退）；数组元素类型不合法会报 issue。
    assert.ok(second.platform.settingsOf(PROVIDER_ID).issues.length >= 2)
  } finally {
    second.registration.dispose()
  }
})

test('discover reads related py sources through workspace and writes def-line ranges onto leaf items', async () => {
  const execution = executionOf({
    exitCode: 0,
    stdout: [
      'tests/test_math.py::test_param[1]',
      'tests/test_math.py::test_param[2]',
      'tests/test_math.py::TestMath::test_add',
      'tests/test_math.py::TestMath::test_async_method',
      'tests/test_math.py::TestMath::TestInner::test_nested',
      'tests/test_math.py::TestMath::test_missing',
      'tests/test_math.py::test_top',
      'tests/test_other.py::test_other',
    ].join('\n'),
  })
  const workspace = fakeWorkspace({
    'tests/test_math.py': PYTHON_TEST_SOURCE,
    // tests/test_other.py 不提供源码：读文件返回 undefined，安静降级为无 range。
  })
  const { gateway, registration } = setup(execution, workspace)
  try {
    const { items, issues } = await gateway.testDiscover({ root: ROOT, languageId: 'python' })
    assert.deepEqual(issues, [])
    assert.equal(items.length, 1)
    const suites = items[0].items
    assert.equal(suites.length, 2)
    const mathSuite = suites.find((suite) => suite.uri === 'tests/test_math.py')
    const otherSuite = suites.find((suite) => suite.uri === 'tests/test_other.py')
    assert.ok(mathSuite !== undefined && otherSuite !== undefined)
    // suite / 文件组保持无 range。
    assert.equal(Object.hasOwn(mathSuite, 'range'), false)
    assert.equal(Object.hasOwn(otherSuite, 'range'), false)

    const byLabel = new Map(mathSuite.children.map((child) => [child.label, child]))
    const expectedParamRange = {
      start: { line: 3, character: 4 },
      end: { line: 3, character: 14 },
    }
    assert.deepEqual(byLabel.get('test_param[1]').range, expectedParamRange)
    assert.deepEqual(byLabel.get('test_param[2]').range, expectedParamRange)
    assert.deepEqual(byLabel.get('TestMath::test_add').range, {
      start: { line: 12, character: 8 },
      end: { line: 12, character: 16 },
    })
    assert.deepEqual(byLabel.get('TestMath::test_async_method').range, {
      start: { line: 16, character: 14 },
      end: { line: 16, character: 31 },
    })
    assert.deepEqual(byLabel.get('TestMath::TestInner::test_nested').range, {
      start: { line: 21, character: 12 },
      end: { line: 21, character: 23 },
    })
    assert.deepEqual(byLabel.get('test_top').range, {
      start: { line: 24, character: 4 },
      end: { line: 24, character: 12 },
    })
    // 未知映射不伪造 range；无法读取源码的文件同样无 range。
    assert.equal(Object.hasOwn(byLabel.get('TestMath::test_missing'), 'range'), false)
    assert.equal(Object.hasOwn(otherSuite.children[0], 'range'), false)

    // 每个相关 .py 文件经 workspace 只读一次（带请求 root），uri 交给 pytest 不变。
    assert.deepEqual(
      workspace.calls.filter((call) => call[0] === 'readFile'),
      [
        ['readFile', 'tests/test_math.py', ROOT],
        ['readFile', 'tests/test_other.py', ROOT],
      ],
    )
    assert.equal(execution.requests.length, 1)
    assert.deepEqual(execution.requests[0].args, ['-m', 'pytest', '--collect-only', '-q'])
  } finally {
    registration.dispose()
  }
})

test('discover degrades to no range without workspace or when reading fails, and resolves ports lazily per call', async () => {
  const stdout = 'tests/test_math.py::test_param[1]\n'

  // 没有 workspace 端口（只授予 process.exec）：叶子项无 range，发现本身正常。
  const noWorkspaceExec = executionOf({ exitCode: 0, stdout })
  const provider = createPythonTestProvider({ ports: () => ({ execution: noWorkspaceExec.port }) })
  const noWorkspace = await provider.discover({ root: ROOT }, makeCtx())
  assert.equal(noWorkspace.length, 1)
  assert.equal(Object.hasOwn(noWorkspace[0], 'range'), false)
  assert.deepEqual(noWorkspace[0].children.map((child) => child.id), [
    'tests/test_math.py::test_param[1]',
  ])
  assert.equal(Object.hasOwn(noWorkspace[0].children[0], 'range'), false)

  // workspace.readFile 抛错：安静降级为无 range，不使发现失败。
  const throwingWorkspace = fakeWorkspace(() => {
    throw new Error('read failed')
  })
  const throwingExec = executionOf({ exitCode: 0, stdout })
  const throwingProvider = createPythonTestProvider({
    ports: () => ({ execution: throwingExec.port, workspace: throwingWorkspace.port }),
  })
  const degraded = await throwingProvider.discover({ root: ROOT }, makeCtx())
  assert.equal(degraded.length, 1)
  assert.equal(Object.hasOwn(degraded[0], 'range'), false)
  assert.equal(Object.hasOwn(degraded[0].children[0], 'range'), false)
  assert.equal(throwingWorkspace.calls.filter((call) => call[0] === 'readFile').length, 1)

  // 端口每次发现懒读、不缓存：第一次无 workspace，第二次注入带源码的 workspace 后
  // 同一 provider 立即拿到 range。
  const exec = executionOf({ exitCode: 0, stdout })
  let portCalls = 0
  let currentWorkspace
  const lazyProvider = createPythonTestProvider({
    ports: () => {
      portCalls += 1
      return {
        execution: exec.port,
        ...(currentWorkspace === undefined ? {} : { workspace: currentWorkspace }),
      }
    },
  })
  const first = await lazyProvider.discover({ root: ROOT }, makeCtx())
  assert.equal(Object.hasOwn(first[0].children[0], 'range'), false)
  currentWorkspace = fakeWorkspace({ 'tests/test_math.py': PYTHON_TEST_SOURCE }).port
  const second = await lazyProvider.discover({ root: ROOT }, makeCtx())
  assert.deepEqual(second[0].children[0].range, {
    start: { line: 3, character: 4 },
    end: { line: 3, character: 14 },
  })
  assert.equal(portCalls, 2)
})

test('file-level discovery gate returns [] without spawning pytest for non-py or non-pytest-named uris', async () => {
  const execution = fakeExecution(() => {
    throw new Error('pytest must not be spawned for rejected file uris')
  })
  const workspace = fakeWorkspace({
    'tests/helper.py': 'def test_hidden():\n    pass\n',
  })
  let portCalls = 0
  const provider = createPythonTestProvider({
    ports: () => {
      portCalls += 1
      return { execution: execution.port, workspace: workspace.port }
    },
  })
  for (const uri of [
    'tests/helper.py',
    'tests/conftest.py',
    'tests/test_data.txt',
    'tests/test_a.pyi',
    'tests',
    'tests/test_dir/',
    'tests/test_a.py::test_x',
    'README.md',
  ]) {
    assert.deepEqual(await provider.discover({ root: ROOT, uri }, makeCtx()), [], uri)
  }
  assert.equal(execution.requests.length, 0)
  assert.equal(workspace.calls.length, 0)
  // 快速门在读取设置 / 端口之前就返回，不触发端口 getter。
  assert.equal(portCalls, 0)

  // 命名匹配的文件仍交给 pytest 作为发现权威；无 uri 的全量发现保持原有行为。
  const allowed = fakeExecution(() => ({
    exitCode: 5,
    stdout: 'no tests ran in 0.01s\n',
    stderr: '',
    durationMs: 1,
  }))
  const allowedProvider = createPythonTestProvider({ ports: () => ({ execution: allowed.port }) })
  for (const uri of ['tests/test_a.py', 'tests/a_test.py', 'pkg/test_utils.py', 'test_top.py']) {
    assert.deepEqual(await allowedProvider.discover({ root: ROOT, uri }, makeCtx()), [])
  }
  assert.equal(allowed.requests.length, 4)
  assert.deepEqual(
    allowed.requests.map((request) => request.args[request.args.length - 1]),
    ['tests/test_a.py', 'tests/a_test.py', 'pkg/test_utils.py', 'test_top.py'],
  )
  assert.deepEqual(await allowedProvider.discover({ root: ROOT }, makeCtx()), [])
  assert.equal(allowed.requests.length, 5)
  assert.deepEqual(allowed.requests[4].args, ['-m', 'pytest', '--collect-only', '-q'])
})

test('discover returns [] for pytest exit 5 and reports readable discovery-failed issues', async () => {
  const noTests = executionOf({
    exitCode: 5,
    stdout: 'no tests ran in 0.01s\n',
    durationMs: 3,
  })
  const first = setup(noTests)
  try {
    const { items, issues } = await first.gateway.testDiscover({
      root: ROOT,
      languageId: 'python',
    })
    // gateway 聚合结果是 { providerId, items } 条目；provider 的 items 为空。
    assert.deepEqual(issues, [])
    assert.equal(items.length, 1)
    assert.equal(items[0].providerId, PROVIDER_ID)
    assert.deepEqual(items[0].items, [])
  } finally {
    first.registration.dispose()
  }

  const failedExecution = executionOf({
    exitCode: 2,
    stdout: 'ImportError: No module named pytest\n',
    stderr: 'collecting failed\n',
    durationMs: 4,
  })
  const second = setup(failedExecution)
  try {
    const { items, issues } = await second.gateway.testDiscover({
      root: ROOT,
      languageId: 'python',
    })
    assert.deepEqual(items, [])
    assert.equal(issues.length, 1)
    assert.equal(issues[0].providerId, PROVIDER_ID)
    assert.equal(issues[0].code, 'discovery-failed')
    assert.match(issues[0].message, /exit code 2/)
    assert.match(issues[0].message, /ImportError: No module named pytest/)
    assert.match(issues[0].message, /collecting failed/)
  } finally {
    second.registration.dispose()
  }

  // 直接调用 provider：domain 'test'、带 logTail，message / logTail 只保留最后 4096 字符。
  const hugeOutput = `${'x'.repeat(9_000)}TAIL-MARK`
  const hugeExecution = executionOf({ exitCode: 1, stdout: hugeOutput, stderr: '', durationMs: 1 })
  const provider = createPythonTestProvider({ ports: () => ({ execution: hugeExecution.port }) })
  const error = await rejectionOf(provider.discover({ root: ROOT }, makeCtx()))
  assert.equal(error.failure.providerId, PROVIDER_ID)
  assert.equal(error.failure.domain, 'test')
  assert.equal(error.failure.code, 'discovery-failed')
  assert.match(error.failure.message, /exit code 1/)
  assert.match(error.failure.message, /TAIL-MARK$/)
  assert.equal(error.failure.logTail.endsWith('TAIL-MARK'), true)
  assert.equal(error.failure.logTail.length, PYTHON_TEST_OUTPUT_TAIL_CHARS)
  assert.equal(error.failure.message.length < PYTHON_TEST_OUTPUT_TAIL_CHARS + 200, true)
})

test('discover maps executor timeout, cancellation and abort to ProviderError', async () => {
  const timedOut = executionOf({
    exitCode: null,
    stdout: '',
    stderr: 'killed by timeout',
    durationMs: 50,
    timedOut: true,
  })
  let provider = createPythonTestProvider({ ports: () => ({ execution: timedOut.port }) })
  let error = await rejectionOf(provider.discover({ root: ROOT }, makeCtx()))
  assert.equal(error.failure.providerId, PROVIDER_ID)
  assert.equal(error.failure.domain, 'execution')
  assert.equal(error.failure.code, 'timeout')
  assert.match(error.failure.message, /120000ms/)
  assert.match(error.failure.logTail, /killed by timeout/)

  const cancelled = executionOf({
    exitCode: null,
    stdout: '',
    stderr: '',
    durationMs: 10,
    cancelled: true,
  })
  provider = createPythonTestProvider({ ports: () => ({ execution: cancelled.port }) })
  error = await rejectionOf(provider.discover({ root: ROOT }, makeCtx()))
  assert.equal(error.failure.domain, 'execution')
  assert.equal(error.failure.code, 'cancelled')

  const throttled = fakeExecution(() => {
    throw new Error('must not be invoked after abort')
  })
  provider = createPythonTestProvider({ ports: () => ({ execution: throttled.port }) })
  const controller = new AbortController()
  controller.abort()
  error = await rejectionOf(
    provider.discover({ root: ROOT }, makeCtx({ signal: controller.signal })),
  )
  assert.equal(error.failure.code, 'cancelled')
  assert.equal(throttled.requests.length, 0)

  const throwing = fakeExecution(() => {
    throw new Error('spawn python ENOENT')
  })
  provider = createPythonTestProvider({ ports: () => ({ execution: throwing.port }) })
  error = await rejectionOf(provider.discover({ root: ROOT }, makeCtx()))
  assert.equal(error.failure.domain, 'execution')
  assert.equal(error.failure.code, 'execution-failed')
  assert.match(error.failure.message, /spawn python ENOENT/)
})

// ─────────────────────────── 权限 ───────────────────────────

test('missing execution port or missing process.exec permission yields permission-denied', async () => {
  // 平台没有注入 execution 端口。
  const platform = new LanguagePlatform({ ports: {} })
  const registration = registerPythonV2(platform)
  try {
    const gateway = new RoleGateway(platform)
    const discovered = await gateway.testDiscover({ root: ROOT, languageId: 'python' })
    assert.deepEqual(discovered.items, [])
    assert.equal(discovered.issues.length, 1)
    assert.equal(discovered.issues[0].providerId, PROVIDER_ID)
    assert.equal(discovered.issues[0].code, 'permission-denied')
    assert.match(discovered.issues[0].message, /process\.exec/)
    const error = await rejectionOf(
      gateway.testRun(PROVIDER_ID, runRequest({ items: ['tests/test_a.py::test_one'] })),
    )
    assert.equal(error.failure.providerId, PROVIDER_ID)
    assert.equal(error.failure.domain, 'permission')
    assert.equal(error.failure.code, 'permission-denied')
  } finally {
    registration.dispose()
  }

  // 平台有 execution 端口，但 manifest 未授予 process.exec：平台按权限裁剪，provider 仍拿不到端口。
  const execution = executionOf({ exitCode: 0, stdout: 'tests/test_a.py::test_one\n' })
  const manifest = { ...PYTHON_V2_MANIFEST, permissions: ['project.read'] }
  const restrictedPlatform = new LanguagePlatform({ ports: { execution: execution.port } })
  const restricted = registerPythonV2(restrictedPlatform, { manifest })
  try {
    assert.equal(restrictedPlatform.portsFor(PROVIDER_ID).execution, undefined)
    const gateway = new RoleGateway(restrictedPlatform)
    const { issues } = await gateway.testDiscover({ root: ROOT, languageId: 'python' })
    assert.equal(issues.length, 1)
    assert.equal(issues[0].code, 'permission-denied')
    assert.equal(issues[0].providerId, PROVIDER_ID)
    const error = await rejectionOf(gateway.testRun(PROVIDER_ID, runRequest()))
    assert.equal(error.failure.code, 'permission-denied')
    assert.equal(execution.requests.length, 0)
  } finally {
    restricted.dispose()
  }

  // 直接调用 provider 且没有 ctx.execution / ports.execution → 抛 permission-denied。
  const direct = createPythonTestProvider({ ports: () => ({}) })
  let error = await rejectionOf(direct.discover({ root: ROOT }, makeCtx()))
  assert.equal(error.failure.providerId, PROVIDER_ID)
  assert.equal(error.failure.domain, 'permission')
  assert.equal(error.failure.code, 'permission-denied')
  assert.match(error.failure.message, /process\.exec/)
  error = await rejectionOf(direct.run(runRequest(), makeCtx()))
  assert.equal(error.failure.domain, 'permission')
  assert.equal(error.failure.code, 'permission-denied')
})

// ─────────────────────────── 运行：端到端 ───────────────────────────

test('gateway.testRun maps verbose + summary output to TestRunResult without a runner failure', async () => {
  const stdout = [
    'tests/test_a.py::test_ok PASSED [ 25%]',
    'tests/test_a.py::test_fail FAILED [ 50%]',
    'tests/test_a.py::test_skip SKIPPED (not on this platform) [ 75%]',
    'tests/test_a.py::test_error ERROR [100%]',
    '',
    '=========================== short test summary info ============================',
    'FAILED tests/test_a.py::test_fail - AssertionError: assert 1 == 2',
    'ERROR tests/test_a.py::test_error - RuntimeError: boom',
    '1 failed, 1 passed, 1 skipped, 1 error in 0.12s',
  ].join('\n')
  const execution = executionOf({
    exitCode: 1,
    stdout,
    stderr: 'pytest stderr note',
    durationMs: 123,
  })
  const { gateway, registration } = setup(execution)
  try {
    const items = ['tests/test_a.py::test_fail', 'tests/test_a.py::test_ok']
    const { providerId, result } = await gateway.testRun(
      PROVIDER_ID,
      runRequest({ items }),
    )
    assert.equal(providerId, PROVIDER_ID)
    assert.equal(result.status, 'failed')
    assert.equal(result.cancelled, undefined)
    // 单项失败体现在 results[]；工具级 failure 不设。
    assert.equal(result.failure, undefined)
    assert.equal(result.durationMs, 123)
    assert.equal(result.outputTail, `${stdout}\npytest stderr note`)
    assert.deepEqual(result.results, [
      { id: 'tests/test_a.py::test_ok', status: 'passed' },
      {
        id: 'tests/test_a.py::test_fail',
        status: 'failed',
        message: 'AssertionError: assert 1 == 2',
      },
      {
        id: 'tests/test_a.py::test_skip',
        status: 'skipped',
        message: 'not on this platform',
      },
      {
        id: 'tests/test_a.py::test_error',
        status: 'failed',
        message: 'RuntimeError: boom',
      },
    ])
    assert.equal(execution.requests.length, 1)
    const request = execution.requests[0]
    assert.equal(request.providerId, PROVIDER_ID)
    assert.equal(request.command, PYTHON_TEST_COMMAND)
    // rerunFailed 语义：只传指定的失败/已选 node id，且每个都是独立 argv 元素。
    assert.deepEqual(request.args, [
      '-m',
      'pytest',
      '-v',
      '--tb=short',
      'tests/test_a.py::test_fail',
      'tests/test_a.py::test_ok',
    ])
    assert.equal(request.cwd, ROOT)
    assert.equal(request.timeoutMs, PYTHON_TEST_TIMEOUT_MS)
    assert.equal(request.signal instanceof AbortSignal, true)
    assert.equal(request.signal.aborted, false)
  } finally {
    registration.dispose()
  }
})

test('testRun maps exit codes and parsed results to passed / skipped / failed', async () => {
  // 全部通过（空 items = 运行全部；args 只有基础参数）。
  const passing = executionOf({
    exitCode: 0,
    stdout: [
      'tests/test_a.py::test_ok PASSED [ 50%]',
      'tests/test_a.py::test_two PASSED [100%]',
      '2 passed in 0.05s',
    ].join('\n'),
    durationMs: 11,
  })
  let current = setup(passing)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'passed')
    assert.equal(result.failure, undefined)
    assert.equal(result.durationMs, 11)
    assert.deepEqual(result.results, [
      { id: 'tests/test_a.py::test_ok', status: 'passed' },
      { id: 'tests/test_a.py::test_two', status: 'passed' },
    ])
    assert.deepEqual(passing.requests[0].args, ['-m', 'pytest', '-v', '--tb=short'])
  } finally {
    current.registration.dispose()
  }

  // 全部跳过：整体 skipped。
  const skipped = executionOf({
    exitCode: 0,
    stdout: [
      'tests/test_a.py::test_skip SKIPPED (waiting)',
      'tests/test_a.py::test_xfail XFAIL (known bug)',
    ].join('\n'),
    durationMs: 8,
  })
  current = setup(skipped)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'skipped')
    assert.equal(result.failure, undefined)
    assert.deepEqual(result.results, [
      { id: 'tests/test_a.py::test_skip', status: 'skipped', message: 'waiting' },
      { id: 'tests/test_a.py::test_xfail', status: 'skipped', message: 'known bug' },
    ])
  } finally {
    current.registration.dispose()
  }

  // 退出码 5（未收集到测试）：约定为 passed + results: []（不是错误 / 不是 skipped）。
  const noTests = executionOf({
    exitCode: 5,
    stdout: 'no tests ran in 0.01s\n',
    durationMs: 9,
  })
  current = setup(noTests)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.deepEqual(result, {
      status: 'passed',
      results: [],
      durationMs: 9,
      outputTail: 'no tests ran in 0.01s',
    })
  } finally {
    current.registration.dispose()
  }

  // 退出码 0 但没有任何可解析行 → 汇总结果 __pytest__ passed。
  const summaryPass = executionOf({
    exitCode: 0,
    stdout: 'some plugin output without per-test lines\n',
    durationMs: 5,
  })
  current = setup(summaryPass)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'passed')
    assert.deepEqual(result.results, [{ id: '__pytest__', status: 'passed' }])
  } finally {
    current.registration.dispose()
  }

  // 退出码 1 但没有任何可解析行 → 汇总结果 __pytest__ failed；不设工具级 failure。
  const summaryFail = executionOf({
    exitCode: 1,
    stdout: 'E   AssertionError: boom\n',
    durationMs: 6,
  })
  current = setup(summaryFail)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'failed')
    assert.equal(result.failure, undefined)
    assert.equal(result.results.length, 1)
    assert.equal(result.results[0].id, '__pytest__')
    assert.equal(result.results[0].status, 'failed')
    assert.match(result.results[0].message, /with code 1/)
  } finally {
    current.registration.dispose()
  }

  // 退出码 1 且解析到的项全是 passed（异常组合）：仍为 failed，并追加 __pytest__ failed。
  const inconsistent = executionOf({
    exitCode: 1,
    stdout: 'tests/test_a.py::test_ok PASSED [100%]\n',
    durationMs: 6,
  })
  current = setup(inconsistent)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'failed')
    assert.equal(result.failure, undefined)
    assert.deepEqual(result.results, [
      { id: 'tests/test_a.py::test_ok', status: 'passed' },
      {
        id: '__pytest__',
        status: 'failed',
        message: 'pytest exited with code 1 without reporting a failed test',
      },
    ])
  } finally {
    current.registration.dispose()
  }

  // 退出码 0 但解析到 failed（例如 teardown error）：整体 failed。
  const parsedFail = executionOf({
    exitCode: 0,
    stdout: [
      'tests/test_a.py::test_ok PASSED [ 50%]',
      'tests/test_a.py::test_ok ERROR [ 50%]',
    ].join('\n'),
    durationMs: 6,
  })
  current = setup(parsedFail)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'failed')
    assert.equal(result.failure, undefined)
    assert.deepEqual(result.results, [{ id: 'tests/test_a.py::test_ok', status: 'failed' }])
  } finally {
    current.registration.dispose()
  }
})

test('testRun returns runner-level failure for exec errors, timeouts and abnormal exits', async () => {
  // 执行器抛错 → failed 结果（不抛）。
  const throwing = fakeExecution(() => {
    throw new Error('spawn python ENOENT')
  })
  let current = setup(throwing)
  try {
    const { result } = await current.gateway.testRun(
      PROVIDER_ID,
      runRequest({ items: ['tests/test_a.py::test_one'] }),
    )
    assert.equal(result.status, 'failed')
    assert.deepEqual(result.results, [])
    assert.equal(result.failure.providerId, PROVIDER_ID)
    assert.equal(result.failure.domain, 'test')
    assert.equal(result.failure.code, 'execution-failed')
    assert.match(result.failure.message, /spawn python ENOENT/)
  } finally {
    current.registration.dispose()
  }

  // timedOut → failed + failure timeout；保留已解析项与输出尾。
  const timeoutStdout = 'tests/test_a.py::test_ok PASSED [ 50%]\n'
  const timedOut = executionOf({
    exitCode: null,
    stdout: timeoutStdout,
    stderr: 'hung',
    durationMs: 500,
    timedOut: true,
  })
  current = setup(timedOut)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'failed')
    assert.equal(result.cancelled, undefined)
    assert.equal(result.durationMs, 500)
    assert.equal(result.outputTail, `${timeoutStdout.trimEnd()}\nhung`)
    assert.equal(result.failure.providerId, PROVIDER_ID)
    assert.equal(result.failure.domain, 'test')
    assert.equal(result.failure.code, 'timeout')
    assert.match(result.failure.message, /timed out after 120000ms/)
    assert.equal(result.failure.logTail, result.outputTail)
    assert.deepEqual(result.results, [{ id: 'tests/test_a.py::test_ok', status: 'passed' }])
  } finally {
    current.registration.dispose()
  }

  // 异常退出码（2=interrupted / 3=internal / 4=usage）→ failed + execution-failed。
  const abnormal = executionOf({
    exitCode: 3,
    stdout: 'INTERNALERROR> boom\n',
    stderr: 'traceback tail',
    durationMs: 44,
  })
  current = setup(abnormal)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'failed')
    assert.equal(result.durationMs, 44)
    assert.equal(result.failure.providerId, PROVIDER_ID)
    assert.equal(result.failure.domain, 'test')
    assert.equal(result.failure.code, 'execution-failed')
    assert.match(result.failure.message, /with code 3/)
    assert.equal(result.failure.logTail, 'INTERNALERROR> boom\ntraceback tail')
    assert.deepEqual(result.results, [
      {
        id: '__pytest__',
        status: 'failed',
        message: 'pytest exited with code 3 without reporting a failed test',
      },
    ])
  } finally {
    current.registration.dispose()
  }

  // 输出尾只保留最后 4096 字符（stdout + stderr）。
  const huge = `${'y'.repeat(5_000)}STDOUT-END`
  const hugeStderr = 'STDERR-END'
  const large = executionOf({
    exitCode: 0,
    stdout: `${huge}\n`,
    stderr: `${hugeStderr}\n`,
    durationMs: 2,
  })
  current = setup(large)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'passed')
    assert.equal(result.outputTail.length, PYTHON_TEST_OUTPUT_TAIL_CHARS)
    assert.equal(result.outputTail.endsWith('STDOUT-END\nSTDERR-END'), true)
    assert.equal(result.outputTail.includes('y'.repeat(10)), true)
  } finally {
    current.registration.dispose()
  }
})

test('testRun reports cancellation as TestRunResult, while gateway surfaces caller abort', async () => {
  // 执行器报告 cancelled：不抛，返回 cancelled 结果（保留已解析项 / outputTail / durationMs）。
  const stdout = 'tests/test_a.py::test_ok PASSED [ 50%]\n'
  const cancelledExec = executionOf({
    exitCode: null,
    stdout,
    stderr: 'interrupted\n',
    durationMs: 21,
    cancelled: true,
  })
  let current = setup(cancelledExec)
  try {
    const { providerId, result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(providerId, PROVIDER_ID)
    assert.equal(result.status, 'cancelled')
    assert.equal(result.cancelled, true)
    assert.equal(result.durationMs, 21)
    assert.equal(result.outputTail, `${stdout.trimEnd()}\ninterrupted`)
    assert.deepEqual(result.results, [{ id: 'tests/test_a.py::test_ok', status: 'passed' }])
    assert.equal(result.failure.providerId, PROVIDER_ID)
    assert.equal(result.failure.domain, 'test')
    assert.equal(result.failure.code, 'cancelled')
    assert.equal(result.failure.logTail, result.outputTail)
  } finally {
    current.registration.dispose()
  }

  // 直接调用：调用前 signal 已中止 → cancelled 结果，执行器不启动。
  const never = fakeExecution(() => {
    throw new Error('must not run after abort')
  })
  let provider = createPythonTestProvider({ ports: () => ({ execution: never.port }) })
  const preAborted = new AbortController()
  preAborted.abort()
  let direct = await provider.run(
    runRequest(),
    makeRunCtx(never.port, { signal: preAborted.signal }),
  )
  assert.equal(direct.status, 'cancelled')
  assert.equal(direct.cancelled, true)
  assert.deepEqual(direct.results, [])
  assert.equal(direct.failure.code, 'cancelled')
  assert.equal(never.requests.length, 0)

  // 直接调用：运行中 signal 中止，执行器观察中止并返回 cancelled → cancelled 结果。
  const pending = fakeExecution(
    (request) =>
      new Promise((resolve) => {
        request.signal.addEventListener(
          'abort',
          () => resolve({ exitCode: null, stdout: '', stderr: '', durationMs: 6, cancelled: true }),
          { once: true },
        )
      }),
  )
  provider = createPythonTestProvider({ ports: () => ({ execution: pending.port }) })
  const controller = new AbortController()
  const running = provider.run(
    runRequest(),
    makeRunCtx(pending.port, { signal: controller.signal }),
  )
  await tick()
  controller.abort()
  direct = await running
  assert.equal(direct.status, 'cancelled')
  assert.equal(direct.cancelled, true)
  assert.equal(direct.failure.code, 'cancelled')
  assert.equal(pending.requests.length, 1)
  assert.equal(pending.requests[0].signal.aborted, true)

  // 执行器在中止后抛错 → 仍按 cancelled 结果处理（不返回 execution-failed）。
  const abortThenThrow = new AbortController()
  const throwing = fakeExecution(() => {
    abortThenThrow.abort()
    throw new Error('executor aborted')
  })
  provider = createPythonTestProvider({ ports: () => ({ execution: throwing.port }) })
  direct = await provider.run(
    runRequest(),
    makeRunCtx(throwing.port, { signal: abortThenThrow.signal }),
  )
  assert.equal(direct.status, 'cancelled')
  assert.equal(direct.cancelled, true)

  // 经 RoleGateway 调用时，caller 中止会让网关以 ProviderError cancelled 拒绝
  // （provider 自己的 ctx.signal 同步中止）。
  const gatewayExec = fakeExecution(
    (request) =>
      new Promise((resolve) => {
        request.signal.addEventListener(
          'abort',
          () => resolve({ exitCode: null, stdout: '', stderr: '', durationMs: 6, cancelled: true }),
          { once: true },
        )
      }),
  )
  const platform = new LanguagePlatform({ ports: { execution: gatewayExec.port } })
  const registration = registerPythonV2(platform)
  try {
    const gateway = new RoleGateway(platform)
    const caller = new AbortController()
    const outcome = gateway
      .testRun(PROVIDER_ID, runRequest(), { signal: caller.signal })
      .then(
        () => ({ ok: true }),
        (error) => ({ ok: false, error }),
      )
    await tick()
    caller.abort()
    const settled = await outcome
    assert.equal(settled.ok, false)
    assert.equal(settled.error instanceof ProviderError, true)
    assert.equal(settled.error.failure.providerId, PROVIDER_ID)
    assert.equal(settled.error.failure.domain, 'execution')
    assert.equal(settled.error.failure.code, 'cancelled')
    assert.equal(gatewayExec.requests.length, 1)
    assert.equal(gatewayExec.requests[0].signal.aborted, true)
  } finally {
    registration.dispose()
  }
})

// ─────────────────────────── 设置 / 参数 / 直接调用 ───────────────────────────

test('testRun honors settings, extraArgs and sends item ids as separate argv elements', async () => {
  const execution = executionOf({
    exitCode: 0,
    stdout: 'tests/test_a.py::test_one PASSED [100%]\n',
  })
  const { platform, gateway, registration } = setup(execution)
  try {
    platform.setSettings(PROVIDER_ID, 'global', {
      command: 'python3.12',
      runArgs: ['-m', 'pytest', '-rA', '-q'],
      extraArgs: ['-x', '--maxfail=1'],
      timeoutMs: 4321,
    })
    const items = [
      'tests/test_a.py::test_fail',
      'tests/test_a.py::test[with space; and $HOME]',
      '--pdb',
    ]
    const { result } = await gateway.testRun(PROVIDER_ID, runRequest({ items }))
    assert.equal(result.status, 'passed')
    const request = execution.requests[0]
    assert.equal(request.command, 'python3.12')
    assert.equal(request.timeoutMs, 4321)
    assert.equal(request.cwd, ROOT)
    // `-` 开头的目标使位置参数前插入 `--`；其余 item 原样保留（含空格 / `;` / `$`）。
    assert.deepEqual(request.args, [
      '-m',
      'pytest',
      '-rA',
      '-q',
      '-x',
      '--maxfail=1',
      '--',
      'tests/test_a.py::test_fail',
      'tests/test_a.py::test[with space; and $HOME]',
      '--pdb',
    ])
    assert.equal(request.args.at(-2), 'tests/test_a.py::test[with space; and $HOME]')
    // 正常 node id 不插入 `--`（见前一个 test 的精确 args 断言）。
  } finally {
    registration.dispose()
  }

  // 空 / 纯空白 items 被忽略；非法设置字段回退默认值。
  const execution2 = executionOf({
    exitCode: 0,
    stdout: 'tests/a.py::test_x PASSED [100%]\n',
  })
  const second = setup(execution2)
  try {
    second.platform.setSettings(PROVIDER_ID, 'global', {
      command: 7,
      runArgs: '-m pytest',
      extraArgs: [1, 'ok'],
      timeoutMs: -10,
    })
    const { result } = await second.gateway.testRun(
      PROVIDER_ID,
      runRequest({ items: ['', '   ', 'tests/a.py::test_x'] }),
    )
    assert.equal(result.status, 'passed')
    assert.equal(execution2.requests[0].command, PYTHON_TEST_COMMAND)
    assert.deepEqual(execution2.requests[0].args, [
      '-m',
      'pytest',
      '-v',
      '--tb=short',
      'tests/a.py::test_x',
    ])
    assert.equal(execution2.requests[0].timeoutMs, 120_000)
    // command 7 / runArgs / extraArgs[0] 触发 schema issues；timeoutMs -10 是合法 number
    // （非正数由运行时回退）。
    assert.ok(second.platform.settingsOf(PROVIDER_ID).issues.length >= 3)
  } finally {
    second.registration.dispose()
  }
})

test('createPythonTestProvider honors options, async getters and TestRunContext.execution', async () => {
  const exec = executionOf({ exitCode: 0, stdout: 'tests/a.py::test_one\n' })
  const provider = createPythonTestProvider({
    ports: async () => ({ execution: exec.port }),
    settings: async () => ({
      command: 'from-settings',
      timeoutMs: 777,
      extraArgs: ['-o', 'addopts='],
    }),
    command: 'from-options',
    discoverArgs: ['-m', 'pytest', '--collect-only'],
    runArgs: ['-m', 'pytest', '-rA', '-q'],
    extraArgs: ['--tb=line'],
    timeoutMs: 999,
  })
  const discovered = await provider.discover({ root: ROOT }, makeCtx())
  assert.equal(discovered.length, 1)
  assert.equal(exec.requests.length, 1)
  assert.equal(exec.requests[0].command, 'from-settings')
  assert.deepEqual(exec.requests[0].args, [
    '-m',
    'pytest',
    '--collect-only',
    '-o',
    'addopts=',
  ])
  assert.equal(exec.requests[0].timeoutMs, 777)

  // run 使用 ctx.execution（而不是 options.ports getter），并应用设置中的 runArgs。
  const runExec = executionOf({
    exitCode: 0,
    stdout: 'tests/a.py::test_one PASSED [100%]\n',
  })
  const result = await provider.run(
    runRequest({ items: ['tests/a.py::test_one'] }),
    makeRunCtx(runExec.port),
  )
  assert.equal(result.status, 'passed')
  assert.deepEqual(result.results, [{ id: 'tests/a.py::test_one', status: 'passed' }])
  assert.equal(runExec.requests.length, 1)
  assert.equal(runExec.requests[0].command, 'from-settings')
  assert.deepEqual(runExec.requests[0].args, [
    '-m',
    'pytest',
    '-rA',
    '-q',
    '-o',
    'addopts=',
    'tests/a.py::test_one',
  ])
  assert.equal(runExec.requests[0].timeoutMs, 777)
  assert.equal(exec.requests.length, 1, 'run must not use options.ports when ctx.execution is provided')

  // 没有 settings getter 时，options 覆盖默认值。
  const optionExec = executionOf({ exitCode: 0, stdout: '' })
  const optionProvider = createPythonTestProvider({
    ports: async () => ({ execution: optionExec.port }),
    settings: async () => ({}),
    command: 'py',
    timeoutMs: 999,
    extraArgs: ['--tb=line'],
  })
  await optionProvider.discover({ root: ROOT }, makeCtx())
  assert.equal(optionExec.requests[0].command, 'py')
  assert.equal(optionExec.requests[0].timeoutMs, 999)
  assert.deepEqual(optionExec.requests[0].args, [
    '-m',
    'pytest',
    '--collect-only',
    '-q',
    '--tb=line',
  ])

  // 设置 getter 抛错 → ProviderError domain 'settings' code 'invalid-settings'。
  const broken = createPythonTestProvider({
    ports: async () => ({ execution: exec.port }),
    settings: () => {
      throw new Error('settings backend down')
    },
  })
  const error = await rejectionOf(broken.discover({ root: ROOT }, makeCtx()))
  assert.equal(error.failure.providerId, PROVIDER_ID)
  assert.equal(error.failure.domain, 'settings')
  assert.equal(error.failure.code, 'invalid-settings')
  assert.match(error.failure.message, /settings backend down/)
})

// ─────────────────────────── 设置解析 / 注册 / dispose ───────────────────────────

test('platform.settingsOf exposes python#test defaults, merges layers and reports schema issues', () => {
  const execution = executionOf({})
  const { platform, registration } = setup(execution)
  try {
    assert.equal(platform.reconcile('python').ok, true, JSON.stringify(platform.reconcile('python').issues))
    // W4：python#test 的 schema 来自 manifest 的 settings/test.schema.json（不是内联对象，
    // 所以是 deepEqual 而非引用相等）；加载 issue 为空。
    assert.deepEqual(platform.settingsSchemaOf(PROVIDER_ID), DEFAULT_TEST_SETTINGS_SCHEMA)
    assert.deepEqual(platform.manifestSchemaIssuesOf('python'), [])
    const manifestTest = PYTHON_V2_MANIFEST.providers.find((provider) => provider.id === 'test')
    assert.equal(manifestTest.settingsSchema, 'settings/test.schema.json')
    const defaults = platform.settingsOf(PROVIDER_ID)
    assert.deepEqual(defaults.issues, [])
    assert.deepEqual(defaults.value, {
      command: 'python',
      discoverArgs: ['-m', 'pytest', '--collect-only', '-q'],
      runArgs: ['-m', 'pytest', '-v', '--tb=short'],
      extraArgs: [],
      timeoutMs: 120_000,
    })

    platform.setSettings(PROVIDER_ID, 'global', {
      command: 'python3',
      timeoutMs: 5000,
      extraArgs: ['-x'],
    })
    platform.setSettings(PROVIDER_ID, 'project', {
      timeoutMs: 2500,
      runArgs: ['-m', 'pytest', '-rA', '-q'],
    })
    const merged = platform.settingsOf(PROVIDER_ID)
    assert.deepEqual(merged.issues, [])
    assert.deepEqual(merged.value, {
      command: 'python3',
      discoverArgs: ['-m', 'pytest', '--collect-only', '-q'],
      runArgs: ['-m', 'pytest', '-rA', '-q'],
      extraArgs: ['-x'],
      timeoutMs: 2500,
    })

    // 项目层覆盖全局层；非法值/未知键进入 issues（schema 的 additionalProperties:false）。
    platform.setSettings(PROVIDER_ID, 'global', {})
    platform.setSettings(PROVIDER_ID, 'project', {
      command: 42,
      timeoutMs: 'fast',
      extraArgs: ['ok', 7],
      unknownKey: true,
    })
    const invalid = platform.settingsOf(PROVIDER_ID)
    const byPath = new Map(invalid.issues.map((issue) => [issue.path, issue.message]))
    for (const issuePath of ['$.command', '$.timeoutMs', '$.extraArgs[1]', '$.unknownKey']) {
      assert.equal(byPath.has(issuePath), true, `missing issue at ${issuePath}`)
      assert.equal(byPath.get(issuePath).length > 0, true)
    }
  } finally {
    registration.dispose()
  }
})

test('registerPythonV2 resolves python#test for test capabilities, and dispose / rollback clean it up', async () => {
  const execution = executionOf({})
  const { platform, registration } = setup(execution)
  assert.deepEqual(registration.providers.map((provider) => provider.id), [
    'python#pyright',
    'python#refactor',
    'python#type-hierarchy',
    'python#ruff-format',
    'python#ruff-lint',
    'python#test',
    'python#run',
    'python#toolchain',
    'python#debugpy',
    'python#debug-locator',
    'python#knowledge',
  ])
  const registeredTest = registration.providers.find((provider) => provider.id === PROVIDER_ID)
  assert.equal(registeredTest.role, 'test')
  for (const capability of ['discover', 'run', 'rerunFailed']) {
    assert.deepEqual(
      platform.resolveRoleProviders('test', { languageId: 'python', capability }),
      [PROVIDER_ID],
      capability,
    )
  }
  assert.deepEqual(
    platform.resolveRoleProviders('test', { languageId: 'python', capability: 'locate' }),
    [],
  )
  assert.deepEqual(
    platform.resolveRoleProviders('test', { languageId: 'other', capability: 'discover' }),
    [],
  )

  registration.dispose()
  registration.dispose()
  assert.equal(platform.provider(PROVIDER_ID), undefined)
  assert.equal(platform.settingsSchemaOf(PROVIDER_ID), undefined)
  assert.deepEqual(
    platform.resolveRoleProviders('test', { languageId: 'python', capability: 'discover' }),
    [],
  )
  assert.equal(platform.providers().length, 0)
  assert.equal(platform.reconcile('python').ok, false)

  // provider 阶段冲突（python#test）：此前注册的 manifest / language / pyright / ruff 全部回滚。
  const conflictPlatform = new LanguagePlatform({ ports: { execution: executionOf({}).port } })
  const existing = createPythonTestProvider()
  conflictPlatform.registerProvider({
    descriptor: existing,
    implementation: existing,
    packId: 'python',
  })
  assert.throws(() => registerPythonV2(conflictPlatform), /python#test.*already registered/s)
  assert.equal(conflictPlatform.manifestOf('python'), undefined)
  assert.equal(conflictPlatform.language('python'), undefined)
  assert.deepEqual(
    conflictPlatform.providers().map((provider) => provider.descriptor.id),
    [PROVIDER_ID],
  )
})

test(
  'discover / run：默认 python 缺失（ENOENT）时回退 python3 一次并成功',
  { skip: process.platform === 'win32' ? 'Windows 默认 python 不做回退' : false },
  async () => {
    const missingPython = (request, count) =>
      request.command === 'python' && count === 1
        ? { exitCode: null, stdout: '', stderr: 'spawn python ENOENT\n', durationMs: 1 }
        : null

    const discovery = fakeExecution(async (request, count) => {
      const missing = missingPython(request, count)
      if (missing !== null) return missing
      return { exitCode: 0, stdout: 'tests/a.py::test_one\n', stderr: '', durationMs: 7 }
    })
    const first = setup(discovery)
    try {
      const result = await first.gateway.testDiscover({ root: ROOT, languageId: 'python' })
      assert.deepEqual(result.issues, [])
      assert.equal(result.items[0].items[0].children[0].id, 'tests/a.py::test_one')
      assert.deepEqual(discovery.requests.map((request) => request.command), ['python', 'python3'])
    } finally {
      first.registration.dispose()
    }

    const running = fakeExecution(async (request, count) => {
      const missing = missingPython(request, count)
      if (missing !== null) return missing
      return {
        exitCode: 0,
        stdout: 'tests/a.py::test_one PASSED [100%]\n',
        stderr: '',
        durationMs: 7,
      }
    })
    const second = setup(running)
    try {
      const { result } = await second.gateway.testRun(PROVIDER_ID, {
        root: ROOT,
        items: ['tests/a.py::test_one'],
      })
      assert.equal(result.status, 'passed')
      assert.deepEqual(running.requests.map((request) => request.command), ['python', 'python3'])
    } finally {
      second.registration.dispose()
    }
  },
)
