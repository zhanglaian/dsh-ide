/**
 * Vue 语言包 Language Platform v2 —— 测试提供者（`vue#test`，Vitest）单测。
 *
 * 覆盖：
 * - manifest / descriptor / 设置 Schema 与 shared 的 test 角色能力词表一致，schema
 *   文件与常量逐字一致；
 * - 纯解析函数：`vitest list --json --staticParse --includeTaskLocation` → suite/test 树
 *   （相对路径、去重、location 换算为 0 基零宽 range）；`--reporter=json` → `TestResult`（状态映射、消息、耗时、
 *   location、重复 id 合并）；`request.items` → 文件 / 测试选择与参数注入防护；
 * - 真实 `LanguagePlatform` + `RoleGateway` + fake ExecutionPort 的端到端：
 *   发现 / 运行的 argv（runner 前缀、子命令、位置过滤、`-t` 转义、extraArgs）、
 *   自动回退 npx、单项 / 文件 / 全部 / rerunFailed 语义、缺失项补 failed、
 *   空测试、工具级失败（非 0 无失败项 / 非 JSON / 超时 / 执行器异常）、取消；
 * - 权限（缺 execution / manifest 未授予 process.exec）；
 * - 设置默认 / 覆盖 / 非法字段回退 + issues；
 * - 注册（provider 顺序、角色解析、settingsSchema、dispose 与冲突回滚）。
 *
 * 依赖编译产物：`../lib/`（本包 `pnpm build` 或 test 脚本的 tsc 步骤）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const LIB = process.env.VUE_V2_LIB ?? '../lib'
const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))
const ROOT = '/ws'
const PROVIDER_ID = 'vue#test'

const {
  ProviderError,
  ROLE_CAPABILITIES,
  providerDescriptorProblem,
  providerMatchesManifest,
  validateManifest,
  validateSettingsSchema,
} = await import('@zhangzhian/dsh-ide-shared/language-v2')
const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
const { RoleGateway } = await import('../../../base/dsh-ide-languages/lib/host/role-gateway.js')
const v2 = await import(`${LIB}/v2/index.js`)
const { VUE_V2_MANIFEST } = await import(`${LIB}/v2/manifest.js`)
const {
  DEFAULT_TEST_SETTINGS_SCHEMA,
  VITEST_SUMMARY_RESULT_ID,
  VUE_TEST_DISCOVER_ARGS,
  VUE_TEST_NPX_RUNNER,
  VUE_TEST_OUTPUT_TAIL_CHARS,
  VUE_TEST_RUNNER,
  VUE_TEST_RUN_ARGS,
  VUE_TEST_TIMEOUT_MS,
  buildVitestTestItems,
  createVueTestProvider,
  parseVitestCollectedItems,
  parseVitestReport,
  parseVitestTestResults,
  readVitestListEntries,
  resolveVitestSelection,
  vitestDiscoverArgvOf,
  vitestNamePatternOf,
  vitestRunArgvOf,
  vitestRunNameOf,
  vitestTestId,
} = await import(`${LIB}/v2/test-provider.js`)
const { registerVueV2 } = await import(`${LIB}/v2/register.js`)

// ─────────────────────────── 夹具 ───────────────────────────

const LIST_OUTPUT = JSON.stringify(
  [
    {
      name: 'Hello.vue > renders the name',
      file: '/ws/tests/hello.spec.ts',
      location: { line: 5, column: 2 },
    },
    {
      name: 'Hello.vue > fails on purpose',
      file: '/ws/tests/hello.spec.ts',
      location: { line: 10, column: 2 },
    },
    { name: 'math > adds', file: '/ws/tests/math.spec.ts' },
    // 重复 id 被忽略（保留首次出现，location 也取首次）。
    { name: 'Hello.vue > renders the name', file: '/ws/tests/hello.spec.ts' },
    // 缺字段的脏条目被跳过。
    { name: '', file: '/ws/tests/hello.spec.ts' },
    { name: 'no file' },
  ],
  null,
  2,
)

const REPORT = {
  numTotalTestSuites: 4,
  numTotalTests: 6,
  success: false,
  testResults: [
    {
      name: '/ws/tests/hello.spec.ts',
      status: 'failed',
      message: '',
      assertionResults: [
        {
          ancestorTitles: ['Hello.vue'],
          fullName: 'Hello.vue renders the name',
          title: 'renders the name',
          status: 'passed',
          duration: 3.6,
          failureMessages: [],
          location: { line: 6, column: 3 },
        },
        {
          ancestorTitles: ['Hello.vue'],
          fullName: 'Hello.vue fails on purpose',
          title: 'fails on purpose',
          status: 'failed',
          duration: 1.4,
          failureMessages: ['AssertionError: expected 2 to be 3', '    at tests/hello.spec.ts:12:19'],
          location: { line: 11, column: 3 },
        },
        {
          ancestorTitles: ['Hello.vue'],
          fullName: 'Hello.vue skipped case',
          title: 'skipped case',
          status: 'skipped',
          failureMessages: [],
        },
        {
          ancestorTitles: ['Hello.vue'],
          fullName: 'Hello.vue todo case',
          title: 'todo case',
          status: 'todo',
          failureMessages: [],
        },
        {
          ancestorTitles: ['Hello.vue'],
          fullName: 'Hello.vue pending case',
          title: 'pending case',
          status: 'pending',
          failureMessages: [],
        },
      ],
    },
    {
      name: '/ws/tests/math.spec.ts',
      status: 'passed',
      message: '',
      assertionResults: [
        {
          ancestorTitles: ['math'],
          fullName: 'math adds',
          title: 'adds',
          status: 'passed',
          duration: 0.4,
          failureMessages: [],
        },
      ],
    },
  ],
}

const REPORT_OUTPUT = JSON.stringify(REPORT)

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

/** 注册整个 Vue v2 包（真实 LanguagePlatform）并构造 RoleGateway。 */
function setup(execution) {
  const platform = new LanguagePlatform({
    ports: execution === undefined ? {} : { execution: execution.port },
  })
  const registration = registerVueV2(platform, { manifestRoot: PACKAGE_ROOT })
  const gateway = new RoleGateway(platform)
  return { platform, gateway, registration }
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
  assert.ok(caught instanceof Error, `expected rejection, got ${String(caught)}`)
  return caught
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

function packFile() {
  return JSON.parse(readFileSync(new URL('../dsh-pack.json', import.meta.url), 'utf8'))
}

function schemaFile() {
  return JSON.parse(readFileSync(new URL('../settings/test.schema.json', import.meta.url), 'utf8'))
}

// ─────────────────────────── manifest / descriptor / schema ───────────────────────────

test('manifest and factory expose vue#test with shared test capabilities', () => {
  const manifest = packFile()
  assert.deepEqual(manifest, VUE_V2_MANIFEST)
  assert.equal(validateManifest(manifest).ok, true)
  assert.deepEqual([...ROLE_CAPABILITIES.test], ['discover', 'run', 'rerunFailed'])

  const entry = manifest.providers.find((provider) => provider.id === 'test')
  assert.deepEqual(entry, {
    id: 'test',
    name: 'Vue tests (Vitest)',
    role: 'test',
    scope: 'language',
    languages: ['vue'],
    capabilities: ['discover', 'run', 'rerunFailed'],
    availability: 'auto',
    settingsSchema: 'settings/test.schema.json',
  })

  const provider = createVueTestProvider()
  assert.equal(provider.id, 'vue#test')
  assert.equal(provider.role, 'test')
  assert.equal(provider.name, 'Vue tests (Vitest)')
  assert.equal(provider.scope, 'language')
  assert.deepEqual(provider.languages, ['vue'])
  assert.deepEqual(provider.capabilities, ['discover', 'run', 'rerunFailed'])
  assert.equal(provider.availability, 'auto')
  assert.equal(Object.hasOwn(provider, 'priority'), false)
  assert.equal(providerDescriptorProblem(provider), undefined)
  assert.equal(providerMatchesManifest(VUE_V2_MANIFEST, provider), undefined)
  assert.equal(typeof provider.discover, 'function')
  assert.equal(typeof provider.run, 'function')

  const custom = createVueTestProvider({ packId: 'custom' })
  assert.equal(custom.id, 'custom#test')
  assert.equal(custom.role, 'test')
  assert.equal(custom.name, 'Vue tests (Vitest)')
  assert.deepEqual(custom.capabilities, ['discover', 'run', 'rerunFailed'])

  // v2/index.ts 重新导出解析函数 / 常量 / 工厂。
  assert.equal(v2.createVueTestProvider, createVueTestProvider)
  assert.equal(v2.DEFAULT_TEST_SETTINGS_SCHEMA, DEFAULT_TEST_SETTINGS_SCHEMA)
  assert.equal(v2.parseVitestCollectedItems, parseVitestCollectedItems)
  assert.equal(v2.parseVitestTestResults, parseVitestTestResults)
})

test('DEFAULT_TEST_SETTINGS_SCHEMA equals settings/test.schema.json and documents defaults', () => {
  assert.deepEqual(validateSettingsSchema(DEFAULT_TEST_SETTINGS_SCHEMA), [])
  assert.deepEqual(schemaFile(), DEFAULT_TEST_SETTINGS_SCHEMA)
  assert.equal(DEFAULT_TEST_SETTINGS_SCHEMA.type, 'object')
  assert.equal(DEFAULT_TEST_SETTINGS_SCHEMA.additionalProperties, false)
  assert.deepEqual(Object.keys(DEFAULT_TEST_SETTINGS_SCHEMA.properties), [
    'runner',
    'discoverArgs',
    'runArgs',
    'extraArgs',
    'timeoutMs',
  ])
  const props = DEFAULT_TEST_SETTINGS_SCHEMA.properties
  assert.equal(props.runner.type, 'array')
  assert.equal(props.runner.items.type, 'string')
  assert.deepEqual(props.runner.default, ['node', 'node_modules/vitest/vitest.mjs'])
  assert.deepEqual(props.discoverArgs.default, ['list', '--json', '--staticParse', '--includeTaskLocation'])
  assert.deepEqual(props.runArgs.default, ['run', '--reporter=json', '--includeTaskLocation'])
  assert.deepEqual(props.extraArgs.default, [])
  assert.equal(props.timeoutMs.type, 'number')
  assert.equal(props.timeoutMs.default, 120_000)

  assert.deepEqual([...VUE_TEST_RUNNER], ['node', 'node_modules/vitest/vitest.mjs'])
  assert.deepEqual([...VUE_TEST_NPX_RUNNER], ['npx', '--no-install', 'vitest'])
  assert.deepEqual([...VUE_TEST_DISCOVER_ARGS], ['list', '--json', '--staticParse', '--includeTaskLocation'])
  assert.deepEqual([...VUE_TEST_RUN_ARGS], ['run', '--reporter=json', '--includeTaskLocation'])
  assert.equal(VUE_TEST_TIMEOUT_MS, 120_000)
  assert.equal(VUE_TEST_OUTPUT_TAIL_CHARS, 4096)
  assert.equal(VITEST_SUMMARY_RESULT_ID, '__vitest__')
})

// ─────────────────────────── 纯解析函数 ───────────────────────────

test('readVitestListEntries / parseVitestCollectedItems: JSON list, grouping, relative paths, range, dedupe', () => {
  const entries = readVitestListEntries(`[vitest] starting up\n${LIST_OUTPUT}\n`)
  assert.notEqual(entries, undefined)
  assert.equal(entries.length, 4)
  assert.deepEqual(entries[0], {
    name: 'Hello.vue > renders the name',
    file: '/ws/tests/hello.spec.ts',
    location: { line: 5, character: 2 },
  })
  assert.equal(readVitestListEntries(''), undefined)
  assert.equal(readVitestListEntries('not json'), undefined)
  assert.equal(readVitestListEntries('{ "testResults": [] }'), undefined)
  assert.deepEqual(readVitestListEntries('[]'), [])

  const items = parseVitestCollectedItems(LIST_OUTPUT, '/ws/')
  assert.deepEqual(
    items.map((item) => [item.id, item.label, item.kind, item.uri, item.children.length]),
    [
      ['tests/hello.spec.ts', 'hello.spec.ts', 'suite', 'tests/hello.spec.ts', 2],
      ['tests/math.spec.ts', 'math.spec.ts', 'suite', 'tests/math.spec.ts', 1],
    ],
  )
  const first = items[0].children[0]
  assert.equal(first.id, vitestTestId('tests/hello.spec.ts', 'Hello.vue > renders the name'))
  assert.equal(first.id, 'tests/hello.spec.ts::Hello.vue > renders the name')
  assert.equal(first.label, 'Hello.vue > renders the name')
  assert.equal(first.kind, 'test')
  assert.equal(first.uri, 'tests/hello.spec.ts')
  assert.deepEqual(first.range, {
    start: { line: 4, character: 2 },
    end: { line: 4, character: 2 },
  })
  assert.equal('range' in items[1].children[0], false)
  assert.equal('children' in first, false)
  assert.equal(parseVitestCollectedItems('not json', '/ws'), undefined)

  // 绝对路径不在 root 下 / 相对路径：保持规范 POSIX 形态，不编造 range。
  const mixed = buildVitestTestItems(
    [
      { name: 'a', file: '/other/proj/tests/a.spec.ts' },
      { name: 'b', file: './tests\\win.spec.ts' },
      { name: 'c', file: '/ws/tests/c.spec.ts', location: { line: 1, character: 1 } },
    ],
    '/ws',
  )
  assert.deepEqual(
    mixed.map((item) => item.id),
    ['/other/proj/tests/a.spec.ts', 'tests/win.spec.ts', 'tests/c.spec.ts'],
  )
  assert.equal(vitestRunNameOf('Hello.vue > renders the name'), 'Hello.vue renders the name')
  assert.equal(
    vitestNamePatternOf(['math adds', 'Hello.vue > renders (the) name?']),
    '^(?:math adds|Hello\\.vue > renders \\(the\\) name\\?)$',
  )
  assert.equal(vitestNamePatternOf([]), undefined)
})

test('parseVitestReport / parseVitestTestResults: statuses, messages, durations, locations, duplicate merge', () => {
  const report = parseVitestReport(REPORT_OUTPUT)
  assert.notEqual(report, undefined)
  assert.equal(report.numTotalTests, 6)
  assert.equal(report.success, false)
  assert.equal(report.files.length, 2)
  assert.deepEqual(
    report.files[0].assertions.map((assertion) => [assertion.fullName, assertion.status]),
    [
      ['Hello.vue > renders the name', 'passed'],
      ['Hello.vue > fails on purpose', 'failed'],
      ['Hello.vue > skipped case', 'skipped'],
      ['Hello.vue > todo case', 'skipped'],
      ['Hello.vue > pending case', 'skipped'],
    ],
  )
  assert.equal(report.files[1].status, 'passed')

  const results = parseVitestTestResults(REPORT_OUTPUT, '/ws')
  assert.deepEqual(
    results.map((result) => [result.id, result.status]),
    [
      ['tests/hello.spec.ts::Hello.vue > renders the name', 'passed'],
      ['tests/hello.spec.ts::Hello.vue > fails on purpose', 'failed'],
      ['tests/hello.spec.ts::Hello.vue > skipped case', 'skipped'],
      ['tests/hello.spec.ts::Hello.vue > todo case', 'skipped'],
      ['tests/hello.spec.ts::Hello.vue > pending case', 'skipped'],
      ['tests/math.spec.ts::math > adds', 'passed'],
    ],
  )
  const failed = results[1]
  assert.equal(failed.durationMs, 1)
  assert.match(failed.message, /AssertionError: expected 2 to be 3/u)
  assert.match(failed.message, /at tests\/hello\.spec\.ts:12:19/u)
  assert.equal(failed.outputTail, failed.message)
  assert.deepEqual(failed.location, {
    uri: 'tests/hello.spec.ts',
    range: { start: { line: 11, character: 3 }, end: { line: 11, character: 3 } },
  })
  assert.equal(results[0].durationMs, 4, 'duration rounded to integer ms')
  assert.equal('message' in results[0], false)
  assert.equal('message' in results[2], false)

  // 同一 id 多行按 failed > passed > skipped 合并；后出现的 failed 消息保留。
  const merged = parseVitestTestResults(
    JSON.stringify({
      numTotalTests: 3,
      testResults: [
        {
          name: '/ws/tests/a.spec.ts',
          status: 'passed',
          assertionResults: [
            {
              ancestorTitles: ['suite'],
              fullName: 'suite t',
              title: 't',
              status: 'passed',
              failureMessages: [],
            },
          ],
        },
        {
          name: '/ws/tests/a.spec.ts',
          status: 'failed',
          assertionResults: [
            {
              ancestorTitles: ['suite'],
              fullName: 'suite t',
              title: 't',
              status: 'failed',
              failureMessages: ['teardown exploded'],
            },
          ],
        },
      ],
    }),
    '/ws',
  )
  assert.equal(merged.length, 1)
  assert.equal(merged[0].status, 'failed')
  assert.equal(merged[0].message, 'teardown exploded')

  assert.equal(parseVitestReport(''), undefined)
  assert.equal(parseVitestReport('{}'), undefined)
  assert.equal(parseVitestReport('[]'), undefined)
  assert.deepEqual(parseVitestTestResults('nope', '/ws'), [])
})

test('resolveVitestSelection parses file / test ids and rejects malformed or escaping ids', () => {
  const selection = resolveVitestSelection(
    [
      'tests/hello.spec.ts::Hello.vue > renders the name',
      'tests/math.spec.ts',
      '/ws/tests/extra.spec.ts',
      'tests/hello.spec.ts::Hello.vue > renders the name',
      'tests/colon.spec.ts::suite > a::b',
    ],
    ROOT,
  )
  assert.equal(selection.ok, true)
  assert.deepEqual(selection.files, ['tests/math.spec.ts', 'tests/extra.spec.ts'])
  assert.deepEqual(selection.tests, [
    {
      id: 'tests/hello.spec.ts::Hello.vue > renders the name',
      file: 'tests/hello.spec.ts',
      name: 'Hello.vue > renders the name',
      runName: 'Hello.vue renders the name',
    },
    {
      id: 'tests/colon.spec.ts::suite > a::b',
      file: 'tests/colon.spec.ts',
      name: 'suite > a::b',
      runName: 'suite a::b',
    },
  ])
  assert.deepEqual([...selection.order.entries()], [
    ['tests/hello.spec.ts::Hello.vue > renders the name', 0],
    ['tests/math.spec.ts', 1],
    ['tests/extra.spec.ts', 2],
    ['tests/colon.spec.ts::suite > a::b', 4],
  ])

  const empty = resolveVitestSelection([], ROOT)
  assert.equal(empty.ok, true)
  assert.deepEqual(empty.files, [])
  assert.deepEqual(empty.tests, [])

  for (const badItems of [
    [''],
    ['   '],
    [7],
    ['../outside.spec.ts'],
    ['tests/../../outside.spec.ts'],
    ['/outside/proj/tests/a.spec.ts'],
    ['tests/a.spec.ts::'],
    ['tests/a.spec.ts::   '],
    ['/ws/tests/a.spec.ts::ok'],
  ]) {
    const bad = resolveVitestSelection(badItems, ROOT)
    if (badItems[0] === '/ws/tests/a.spec.ts::ok') {
      // 绝对路径在 root 内是合法的（发现树里是相对路径，这里接受规范化输入）。
      assert.equal(bad.ok, true)
      assert.equal(bad.tests[0].id, 'tests/a.spec.ts::ok')
      continue
    }
    assert.equal(bad.ok, false, JSON.stringify(badItems))
    assert.match(bad.message, /item|id|strings|non-empty|workspace-relative|recognised/u)
  }
  assert.equal(resolveVitestSelection('nope', ROOT).ok, false)
})

test('argv builders: runner prefix, subcommand placement, dash-target safety, -t escaping', () => {
  const config = {
    discoverArgs: VUE_TEST_DISCOVER_ARGS,
    runArgs: VUE_TEST_RUN_ARGS,
    extraArgs: ['--silent'],
  }
  assert.deepEqual(vitestDiscoverArgvOf(config, [], '/ws'), [
    'list',
    '--json',
    '--staticParse',
    '--includeTaskLocation',
    '--silent',
  ])
  assert.deepEqual(vitestDiscoverArgvOf(config, ['tests/a.spec.ts', '-weird/b.spec.ts'], '/ws'), [
    'list',
    'tests/a.spec.ts',
    '/ws/-weird/b.spec.ts',
    '--json',
    '--staticParse',
    '--includeTaskLocation',
    '--silent',
  ])
  assert.deepEqual(vitestDiscoverArgvOf(config, ['  '], '/ws'), [
    'list',
    '--json',
    '--staticParse',
    '--includeTaskLocation',
    '--silent',
  ])
  assert.deepEqual(vitestRunArgvOf(config, ['tests/a.spec.ts'], '^(?:a)$', '/ws'), [
    'run',
    '--reporter=json',
    '--includeTaskLocation',
    '--silent',
    '-t',
    '^(?:a)$',
    'tests/a.spec.ts',
  ])
  assert.deepEqual(vitestRunArgvOf(config, ['-odd.spec.ts'], undefined, '/ws'), [
    'run',
    '--reporter=json',
    '--includeTaskLocation',
    '--silent',
    '/ws/-odd.spec.ts',
  ])
  assert.deepEqual(vitestRunArgvOf(config, [], undefined, '/ws'), [
    'run',
    '--reporter=json',
    '--includeTaskLocation',
    '--silent',
  ])
})

// ─────────────────────────── 发现：端到端 ───────────────────────────

test('gateway.testDiscover parses vitest list JSON, sends default argv and reports per-provider items', async () => {
  const execution = executionOf({ exitCode: 0, stdout: LIST_OUTPUT, stderr: '' })
  const { platform, gateway, registration } = setup(execution)
  try {
    assert.equal(platform.reconcile('vue').ok, true)
    assert.deepEqual(platform.resolveRoleProviders('test', { languageId: 'vue' }), [PROVIDER_ID])
    const found = await gateway.testDiscover({ root: ROOT, languageId: 'vue' })
    assert.deepEqual(found.issues, [])
    assert.equal(found.items.length, 1)
    assert.equal(found.items[0].providerId, PROVIDER_ID)
    assert.deepEqual(
      found.items[0].items.map((item) => [item.id, item.label, item.children.length]),
      [
        ['tests/hello.spec.ts', 'hello.spec.ts', 2],
        ['tests/math.spec.ts', 'math.spec.ts', 1],
      ],
    )
    assert.equal(execution.requests.length, 1)
    const request = execution.requests[0]
    assert.equal(request.providerId, PROVIDER_ID)
    assert.equal(request.command, 'node')
    assert.deepEqual(request.args, [
      'node_modules/vitest/vitest.mjs',
      'list',
      '--json',
      '--staticParse',
      '--includeTaskLocation',
    ])
    assert.equal(request.cwd, ROOT)
    assert.equal(request.timeoutMs, 120_000)
    assert.equal(request.purpose, 'Vitest test discovery')
    assert.equal(request.signal instanceof AbortSignal, true)
  } finally {
    registration.dispose()
  }
})

test('discover 快速门：非测试文件 / 目录 uri 直接返回 []，不启动进程、不需要执行端口', async () => {
  const execution = executionOf({ exitCode: 0, stdout: LIST_OUTPUT })
  const provider = createVueTestProvider({
    ports: () => ({ execution: execution.port }),
    settings: () => ({}),
  })
  const rejectedUris = [
    'src/App.vue',
    'src/main.ts',
    'src/App.spec.vue',
    'tests',
    'tests/hello.txt',
    'package.json',
    '/ws/src/App.vue',
  ]
  for (const uri of rejectedUris) {
    assert.deepEqual(await provider.discover({ root: ROOT, uri }, makeCtx()), [], uri)
  }
  assert.equal(execution.requests.length, 0, 'non-test uris must not spawn Vitest')

  // 缺 execution 端口 / 设置 getter 抛错也不影响非测试文件的安静返回。
  const noExecution = createVueTestProvider({ ports: () => ({}) })
  assert.deepEqual(
    await noExecution.discover({ root: ROOT, uri: 'src/App.vue' }, makeCtx()),
    [],
  )
  const throwingSettings = createVueTestProvider({
    ports: () => ({}),
    settings: () => {
      throw new Error('settings exploded')
    },
  })
  assert.deepEqual(
    await throwingSettings.discover({ root: ROOT, uri: 'src/App.vue' }, makeCtx()),
    [],
  )

  // 默认识别 *.test.* / *.spec.* 的文件命名，并仍把目标作为位置过滤传给 Vitest。
  const allowed = executionOf({ exitCode: 0, stdout: '[]' })
  const allowedProvider = createVueTestProvider({
    ports: () => ({ execution: allowed.port }),
  })
  for (const uri of ['tests/hello.test.tsx', '/ws/tests/hello.spec.ts']) {
    assert.deepEqual(await allowedProvider.discover({ root: ROOT, uri }, makeCtx()), [])
  }
  assert.equal(allowed.requests.length, 2)
  assert.deepEqual(allowed.requests[0].args.slice(0, 3), [
    'node_modules/vitest/vitest.mjs',
    'list',
    'tests/hello.test.tsx',
  ])
  assert.deepEqual(allowed.requests[1].args.slice(0, 3), [
    'node_modules/vitest/vitest.mjs',
    'list',
    'tests/hello.spec.ts',
  ])
})

test('discover range：叶子 test 项带 0 基零宽 range（staticParse / runtime 两种 location 基准）', async () => {
  // 默认 staticParse：location.line 为 1 基、column 为 0 基 → line-1、column 不变。
  const staticExecution = executionOf({ exitCode: 0, stdout: LIST_OUTPUT })
  const staticProvider = createVueTestProvider({
    ports: () => ({ execution: staticExecution.port }),
  })
  const staticItems = await staticProvider.discover({ root: ROOT }, makeCtx())
  const hello = staticItems.find((item) => item.id === 'tests/hello.spec.ts')
  assert.equal(hello.children.length, 2)
  assert.deepEqual(hello.children[0].range, {
    start: { line: 4, character: 2 },
    end: { line: 4, character: 2 },
  })
  assert.deepEqual(hello.children[1].range, {
    start: { line: 9, character: 2 },
    end: { line: 9, character: 2 },
  })
  const math = staticItems.find((item) => item.id === 'tests/math.spec.ts')
  assert.equal('range' in math.children[0], false, 'missing location must not fabricate a range')

  // 非 staticParse（--includeTaskLocation 经调用栈）：line / column 均 1 基 → 各减 1。
  const runtimeExecution = executionOf({
    exitCode: 0,
    stdout: JSON.stringify([
      { name: 'math > adds', file: '/ws/tests/math.spec.ts', location: { line: 5, column: 3 } },
    ]),
  })
  const runtimeProvider = createVueTestProvider({
    ports: () => ({ execution: runtimeExecution.port }),
    settings: () => ({ discoverArgs: ['list', '--json', '--includeTaskLocation'] }),
  })
  const runtimeItems = await runtimeProvider.discover({ root: ROOT }, makeCtx())
  assert.deepEqual(runtimeItems[0].children[0].range, {
    start: { line: 4, character: 2 },
    end: { line: 4, character: 2 },
  })

  // 纯函数也可显式选择基准。
  const built = buildVitestTestItems(
    [{ name: 'math > adds', file: '/ws/tests/math.spec.ts', location: { line: 5, character: 3 } }],
    '/ws',
    { locationMode: 'runtime' },
  )
  assert.deepEqual(built[0].children[0].range, {
    start: { line: 4, character: 2 },
    end: { line: 4, character: 2 },
  })
})

test('discover inserts the requested uri after the subcommand (before flags) and honors settings', async () => {
  const execution = executionOf({ exitCode: 0, stdout: LIST_OUTPUT })
  const { platform, gateway, registration } = setup(execution)
  try {
    let found = await gateway.testDiscover({
      root: ROOT,
      languageId: 'vue',
      uri: '/ws/tests/hello.spec.ts',
    })
    assert.deepEqual(found.issues, [])
    assert.deepEqual(execution.requests[0].args, [
      'node_modules/vitest/vitest.mjs',
      'list',
      'tests/hello.spec.ts',
      '--json',
      '--staticParse',
      '--includeTaskLocation',
    ])

    platform.setSettings(PROVIDER_ID, 'global', {
      runner: ['pnpm', 'exec', 'vitest'],
      discoverArgs: ['list', '--json'],
      extraArgs: ['--silent', '--passWithNoTests'],
      timeoutMs: 4321,
    })
    found = await gateway.testDiscover({ root: ROOT, languageId: 'vue', uri: './tests/math.spec.ts' })
    assert.deepEqual(found.issues, [])
    const request = execution.requests[1]
    assert.equal(request.command, 'pnpm')
    assert.deepEqual(request.args, [
      'exec',
      'vitest',
      'list',
      'tests/math.spec.ts',
      '--json',
      '--silent',
      '--passWithNoTests',
    ])
    assert.equal(request.timeoutMs, 4321)
  } finally {
    registration.dispose()
  }
})

test('discover reports readable discovery-failed issues for non-zero exits and unparseable output', async () => {
  // 非 0 退出：issue 带 providerId / discovery-failed 与输出尾（截断到 4096）。
  const noisy = `x`.repeat(5_000)
  const failing = executionOf({
    exitCode: 1,
    stdout: `${noisy}tail-out`,
    stderr: 'config load failed',
  })
  let current = setup(failing)
  try {
    const found = await current.gateway.testDiscover({ root: ROOT, languageId: 'vue' })
    assert.deepEqual(found.items, [])
    assert.equal(found.issues.length, 1)
    assert.equal(found.issues[0].providerId, PROVIDER_ID)
    assert.equal(found.issues[0].code, 'discovery-failed')
    assert.match(found.issues[0].message, /Vitest discovery failed \(exit code 1\)/u)
    assert.match(found.issues[0].message, /config load failed/u)
    assert.match(found.issues[0].message, /tail-out/u)
    assert.ok(found.issues[0].message.length < 5_000)
  } finally {
    current.registration.dispose()
  }

  // exit 0 但 stdout 不是 JSON（收集出错时 Vitest list 可能 exit 0 + 空输出）。
  const emptyStdout = executionOf({ exitCode: 0, stdout: '', stderr: "{ name: 'Error', message: undefined }" })
  current = setup(emptyStdout)
  try {
    const found = await current.gateway.testDiscover({ root: ROOT, languageId: 'vue' })
    assert.equal(found.items.length, 0)
    assert.equal(found.issues.length, 1)
    assert.equal(found.issues[0].code, 'discovery-failed')
    assert.match(found.issues[0].message, /parseable JSON test list/u)
    assert.match(found.issues[0].message, /Error/u)
  } finally {
    current.registration.dispose()
  }

  // 合法空数组 → 空结果，不是错误。
  const empty = executionOf({ exitCode: 0, stdout: '[]' })
  current = setup(empty)
  try {
    const found = await current.gateway.testDiscover({ root: ROOT, languageId: 'vue' })
    assert.deepEqual(found.issues, [])
    assert.deepEqual(found.items, [{ providerId: PROVIDER_ID, items: [] }])
  } finally {
    current.registration.dispose()
  }
})

test('discover maps executor timeout, cancellation and abort to ProviderError', async () => {
  const timedOut = executionOf({
    exitCode: null,
    stdout: '',
    stderr: 'killed by timeout',
    durationMs: 50,
    timedOut: true,
  })
  let provider = createVueTestProvider({ ports: () => ({ execution: timedOut.port }) })
  let error = await rejectionOf(provider.discover({ root: ROOT }, makeCtx()))
  assert.equal(error.failure.providerId, PROVIDER_ID)
  assert.equal(error.failure.domain, 'execution')
  assert.equal(error.failure.code, 'timeout')
  assert.match(error.failure.message, /120000ms/u)
  assert.match(error.failure.logTail, /killed by timeout/u)

  const cancelled = executionOf({ exitCode: null, stdin: '', stdout: '', stderr: '', cancelled: true })
  provider = createVueTestProvider({ ports: () => ({ execution: cancelled.port }) })
  error = await rejectionOf(provider.discover({ root: ROOT }, makeCtx()))
  assert.equal(error.failure.domain, 'execution')
  assert.equal(error.failure.code, 'cancelled')

  const throttled = fakeExecution(() => {
    throw new Error('must not be invoked after abort')
  })
  provider = createVueTestProvider({ ports: () => ({ execution: throttled.port }) })
  const controller = new AbortController()
  controller.abort()
  error = await rejectionOf(
    provider.discover({ root: ROOT }, makeCtx({ signal: controller.signal })),
  )
  assert.equal(error.failure.code, 'cancelled')
  assert.equal(throttled.requests.length, 0)

  const throwing = fakeExecution(() => {
    throw new Error('spawn node ENOENT')
  })
  provider = createVueTestProvider({ ports: () => ({ execution: throwing.port }) })
  error = await rejectionOf(provider.discover({ root: ROOT }, makeCtx()))
  assert.equal(error.failure.domain, 'execution')
  assert.equal(error.failure.code, 'execution-failed')
  assert.match(error.failure.message, /spawn node ENOENT/u)
})

// ─────────────────────────── 自动回退 npx ───────────────────────────

test('default runner falls back once to npx --no-install vitest when local vitest.mjs is missing', async () => {
  const missing = {
    exitCode: 1,
    stdout: '',
    stderr:
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/ws/node_modules/vitest/vitest.mjs' imported from /ws/",
    durationMs: 12,
  }
  const discovery = fakeExecution((_request, count) =>
    count === 1
      ? missing
      : { exitCode: 0, stdout: LIST_OUTPUT, stderr: '', durationMs: 30 },
  )
  let current = setup(discovery)
  try {
    const found = await current.gateway.testDiscover({ root: ROOT, languageId: 'vue' })
    assert.deepEqual(found.issues, [])
    assert.equal(found.items[0].items.length, 2)
    assert.deepEqual(
      discovery.requests.map((request) => [request.command, ...request.args]),
      [
        ['node', 'node_modules/vitest/vitest.mjs', 'list', '--json', '--staticParse', '--includeTaskLocation'],
        ['npx', '--no-install', 'vitest', 'list', '--json', '--staticParse', '--includeTaskLocation'],
      ],
    )
  } finally {
    current.registration.dispose()
  }

  const running = fakeExecution((request, count) =>
    count === 1
      ? {
          exitCode: 1,
          stdout: '',
          stderr:
            "Error: Cannot find module '/ws/node_modules/vitest/vitest.mjs'\nRequire stack:\n- /ws/noop.js",
          durationMs: 12,
        }
      : { exitCode: 0, stdout: REPORT_OUTPUT, stderr: '', durationMs: 30 },
  )
  current = setup(running)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'failed')
    assert.equal(result.results.length, 6)
    assert.deepEqual(running.requests.map((request) => request.command), ['node', 'npx'])
    assert.deepEqual(running.requests[1].args.slice(0, 7), [
      '--no-install',
      'vitest',
      'run',
      '--reporter=json',
      '--includeTaskLocation',
    ])
  } finally {
    current.registration.dispose()
  }

  // 项目测试代码缺的是别的模块（不是本地 vitest 入口）→ 不回退。
  const projectMissingModule = fakeExecution({
    exitCode: 1,
    stdout: JSON.stringify({
      numTotalTests: 1,
      testResults: [
        {
          name: '/ws/tests/a.spec.ts',
          status: 'failed',
          message: "Cannot find module './missing'",
          assertionResults: [],
        },
      ],
    }),
    stderr: '',
    durationMs: 9,
  })
  current = setup(projectMissingModule)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(projectMissingModule.requests.length, 1)
    assert.equal(result.status, 'failed')
    assert.equal(result.failure.code, 'execution-failed')
    assert.match(result.failure.message, /Cannot find module '\.\/missing'/u)
  } finally {
    current.registration.dispose()
  }

  // 自定义 runner 永远不回退。
  const custom = executionOf({
    exitCode: 1,
    stdout: '',
    stderr: "Error: Cannot find module '/ws/node_modules/vitest/vitest.mjs'",
  })
  current = setup(custom)
  try {
    current.platform.setSettings(PROVIDER_ID, 'global', { runner: ['bunx', 'vitest'] })
    const found = await current.gateway.testDiscover({ root: ROOT, languageId: 'vue' })
    assert.equal(found.issues.length, 1)
    assert.equal(found.issues[0].code, 'discovery-failed')
    assert.equal(custom.requests.length, 1)
    assert.deepEqual(custom.requests[0].args.slice(0, 4), ['vitest', 'list', '--json', '--staticParse'])
  } finally {
    current.registration.dispose()
  }
})

// ─────────────────────────── 权限 ───────────────────────────

test('missing execution port or missing process.exec permission yields permission-denied', async () => {
  // 平台没有注入 execution 端口。
  const platform = new LanguagePlatform({ ports: {} })
  const registration = registerVueV2(platform, { manifestRoot: PACKAGE_ROOT })
  try {
    const gateway = new RoleGateway(platform)
    const discovered = await gateway.testDiscover({ root: ROOT, languageId: 'vue' })
    assert.deepEqual(discovered.items, [])
    assert.equal(discovered.issues.length, 1)
    assert.equal(discovered.issues[0].providerId, PROVIDER_ID)
    assert.equal(discovered.issues[0].code, 'permission-denied')
    assert.match(discovered.issues[0].message, /process\.exec/u)
    const error = await rejectionOf(
      gateway.testRun(PROVIDER_ID, runRequest({ items: ['tests/math.spec.ts'] })),
    )
    assert.equal(error.failure.providerId, PROVIDER_ID)
    assert.equal(error.failure.domain, 'permission')
    assert.equal(error.failure.code, 'permission-denied')
  } finally {
    registration.dispose()
  }

  // 平台有 execution 端口，但 manifest 未授予 process.exec：平台按权限裁剪。
  const execution = executionOf({ exitCode: 0, stdout: '[]' })
  const manifest = { ...VUE_V2_MANIFEST, permissions: ['project.read'] }
  const restrictedPlatform = new LanguagePlatform({ ports: { execution: execution.port } })
  const restricted = registerVueV2(restrictedPlatform, { manifest, manifestRoot: PACKAGE_ROOT })
  try {
    assert.equal(restrictedPlatform.portsFor(PROVIDER_ID).execution, undefined)
    const gateway = new RoleGateway(restrictedPlatform)
    const { issues } = await gateway.testDiscover({ root: ROOT, languageId: 'vue' })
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
  const direct = createVueTestProvider({ ports: () => ({}) })
  let error = await rejectionOf(direct.discover({ root: ROOT }, makeCtx()))
  assert.equal(error.failure.providerId, PROVIDER_ID)
  assert.equal(error.failure.domain, 'permission')
  assert.equal(error.failure.code, 'permission-denied')
  assert.match(error.failure.message, /process\.exec/u)
  error = await rejectionOf(direct.run(runRequest(), makeCtx()))
  assert.equal(error.failure.domain, 'permission')
  assert.equal(error.failure.code, 'permission-denied')
})

// ─────────────────────────── 运行：端到端 ───────────────────────────

test('gateway.testRun maps the JSON report to TestRunResult without a runner failure', async () => {
  const execution = executionOf({ exitCode: 1, stdout: REPORT_OUTPUT, stderr: '', durationMs: 25 })
  const { gateway, registration } = setup(execution)
  try {
    const { providerId, result } = await gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(providerId, PROVIDER_ID)
    assert.equal(result.status, 'failed')
    assert.equal(result.durationMs, 25)
    assert.equal(result.outputTail, REPORT_OUTPUT)
    assert.equal(Object.hasOwn(result, 'failure'), false)
    assert.equal(result.results.length, 6)
    assert.deepEqual(
      result.results.map((entry) => [entry.id, entry.status]),
      [
        ['tests/hello.spec.ts::Hello.vue > renders the name', 'passed'],
        ['tests/hello.spec.ts::Hello.vue > fails on purpose', 'failed'],
        ['tests/hello.spec.ts::Hello.vue > skipped case', 'skipped'],
        ['tests/hello.spec.ts::Hello.vue > todo case', 'skipped'],
        ['tests/hello.spec.ts::Hello.vue > pending case', 'skipped'],
        ['tests/math.spec.ts::math > adds', 'passed'],
      ],
    )
    assert.equal(execution.requests.length, 1)
    const request = execution.requests[0]
    assert.equal(request.providerId, PROVIDER_ID)
    assert.equal(request.command, 'node')
    assert.deepEqual(request.args, [
      'node_modules/vitest/vitest.mjs',
      'run',
      '--reporter=json',
      '--includeTaskLocation',
    ])
    assert.equal(request.cwd, ROOT)
    assert.equal(request.timeoutMs, 120_000)
    assert.equal(request.purpose, 'Vitest test run')
  } finally {
    registration.dispose()
  }

  // 全通过 / 全跳过。
  const allPassed = executionOf({
    exitCode: 0,
    stdout: JSON.stringify({
      numTotalTests: 1,
      success: true,
      testResults: [
        {
          name: '/ws/tests/math.spec.ts',
          status: 'passed',
          assertionResults: [
            { ancestorTitles: ['math'], fullName: 'math adds', title: 'adds', status: 'passed' },
          ],
        },
      ],
    }),
  })
  let current = setup(allPassed)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'passed')
    assert.deepEqual(result.results, [{ id: 'tests/math.spec.ts::math > adds', status: 'passed' }])
  } finally {
    current.registration.dispose()
  }
  const allSkipped = executionOf({
    exitCode: 0,
    stdout: JSON.stringify({
      numTotalTests: 1,
      success: true,
      testResults: [
        {
          name: '/ws/tests/math.spec.ts',
          status: 'passed',
          assertionResults: [
            { ancestorTitles: ['math'], fullName: 'math adds', title: 'adds', status: 'skipped' },
          ],
        },
      ],
    }),
  })
  current = setup(allSkipped)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'skipped')
    assert.deepEqual(result.results, [{ id: 'tests/math.spec.ts::math > adds', status: 'skipped' }])
  } finally {
    current.registration.dispose()
  }
})

test('single file / single test selection: argv filters, -t escaping, filtering and rerunFailed', async () => {
  // 文件 id：只追加文件位置过滤，不带 -t；结果只保留该文件。
  const fileRun = executionOf({ exitCode: 1, stdout: REPORT_OUTPUT })
  let current = setup(fileRun)
  try {
    const { result } = await current.gateway.testRun(
      PROVIDER_ID,
      runRequest({ items: ['tests/hello.spec.ts'] }),
    )
    assert.equal(result.status, 'failed')
    assert.deepEqual(result.results.map((entry) => entry.id.split('::')[0]), Array(5).fill('tests/hello.spec.ts'))
    assert.deepEqual(fileRun.requests[0].args, [
      'node_modules/vitest/vitest.mjs',
      'run',
      '--reporter=json',
      '--includeTaskLocation',
      'tests/hello.spec.ts',
    ])
  } finally {
    current.registration.dispose()
  }

  // 单项：-t 锚定、正则转义；只保留选中的 id（其余 skipped 不入结果）。
  const singleOutput = JSON.stringify({
    numTotalTests: 3,
    success: true,
    testResults: [
      {
        name: '/ws/tests/math.spec.ts',
        status: 'passed',
        assertionResults: [
          {
            ancestorTitles: ['math'],
            fullName: 'math adds (x)?',
            title: 'adds (x)?',
            status: 'passed',
            duration: 2.2,
          },
          { ancestorTitles: ['math'], fullName: 'math subtracts', title: 'subtracts', status: 'skipped' },
          { ancestorTitles: ['math'], fullName: 'math adds (x)?', title: 'adds (x)?', status: 'skipped' },
        ],
      },
    ],
  })
  const singleRun = executionOf({ exitCode: 0, stdout: singleOutput })
  current = setup(singleRun)
  try {
    const { result } = await current.gateway.testRun(
      PROVIDER_ID,
      runRequest({ items: ['tests/math.spec.ts::math > adds (x)?'] }),
    )
    assert.equal(result.status, 'passed')
    assert.deepEqual(result.results, [
      { id: 'tests/math.spec.ts::math > adds (x)?', status: 'passed', durationMs: 2 },
    ])
    assert.deepEqual(singleRun.requests[0].args, [
      'node_modules/vitest/vitest.mjs',
      'run',
      '--reporter=json',
      '--includeTaskLocation',
      '-t',
      '^(?:math adds \\(x\\)\\?)$',
      'tests/math.spec.ts',
    ])
  } finally {
    current.registration.dispose()
  }

  // 多个测试 id（跨文件）：合并 alternation；结果按请求顺序排序。
  const multiOutput = JSON.stringify({
    numTotalTests: 2,
    success: true,
    testResults: [
      {
        name: '/ws/tests/hello.spec.ts',
        status: 'passed',
        assertionResults: [
          { ancestorTitles: ['Hello.vue'], fullName: 'Hello.vue renders the name', title: 'renders the name', status: 'passed' },
        ],
      },
      {
        name: '/ws/tests/math.spec.ts',
        status: 'passed',
        assertionResults: [{ ancestorTitles: ['math'], fullName: 'math adds', title: 'adds', status: 'passed' }],
      },
    ],
  })
  const multiRun = executionOf({ exitCode: 0, stdout: multiOutput })
  current = setup(multiRun)
  try {
    const items = [
      'tests/math.spec.ts::math > adds',
      'tests/hello.spec.ts::Hello.vue > renders the name',
    ]
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest({ items }))
    assert.equal(result.status, 'passed')
    assert.deepEqual(result.results.map((entry) => entry.id), items)
    assert.deepEqual(multiRun.requests[0].args.slice(-4), [
      '-t',
      '^(?:math adds|Hello\\.vue renders the name)$',
      'tests/math.spec.ts',
      'tests/hello.spec.ts',
    ])
  } finally {
    current.registration.dispose()
  }

  // rerunFailed 语义：把失败项 id 作为 items 传入，只重跑该项。
  const rerun = executionOf({
    exitCode: 1,
    stdout: JSON.stringify({
      numTotalTests: 4,
      success: false,
      testResults: [
        {
          name: '/ws/tests/hello.spec.ts',
          status: 'failed',
          assertionResults: [
            { ancestorTitles: ['Hello.vue'], fullName: 'Hello.vue renders the name', title: 'renders the name', status: 'skipped' },
            {
              ancestorTitles: ['Hello.vue'],
              fullName: 'Hello.vue fails on purpose',
              title: 'fails on purpose',
              status: 'failed',
              failureMessages: ['expected 2 to be 3'],
            },
          ],
        },
      ],
    }),
  })
  current = setup(rerun)
  try {
    const failedIds = ['tests/hello.spec.ts::Hello.vue > fails on purpose']
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest({ items: failedIds }))
    assert.equal(result.status, 'failed')
    assert.deepEqual(result.results.map((entry) => entry.id), failedIds)
    assert.equal(result.results[0].message, 'expected 2 to be 3')
    assert.deepEqual(rerun.requests[0].args.slice(-3), [
      '-t',
      '^(?:Hello\\.vue fails on purpose)$',
      'tests/hello.spec.ts',
    ])
  } finally {
    current.registration.dispose()
  }
})

test('mixed file + test selection runs two groups, merges results in request order', async () => {
  const execution = fakeExecution((request) => {
    const hasPattern = request.args.includes('-t')
    if (!hasPattern) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          numTotalTests: 1,
          success: true,
          testResults: [
            {
              name: '/ws/tests/math.spec.ts',
              status: 'passed',
              assertionResults: [
                { ancestorTitles: ['math'], fullName: 'math adds', title: 'adds', status: 'passed' },
              ],
            },
          ],
        }),
        stderr: '',
        durationMs: 11,
      }
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        numTotalTests: 1,
        success: true,
        testResults: [
          {
            name: '/ws/tests/hello.spec.ts',
            status: 'passed',
            assertionResults: [
              { ancestorTitles: ['Hello.vue'], fullName: 'Hello.vue renders the name', title: 'renders the name', status: 'passed' },
            ],
          },
        ],
      }),
      stderr: '',
      durationMs: 13,
    }
  })
  const { gateway, registration } = setup(execution)
  try {
    const items = [
      'tests/hello.spec.ts::Hello.vue > renders the name',
      'tests/math.spec.ts',
    ]
    const { result } = await gateway.testRun(PROVIDER_ID, runRequest({ items }))
    assert.equal(result.status, 'passed')
    assert.deepEqual(result.results.map((entry) => entry.id), [
      'tests/hello.spec.ts::Hello.vue > renders the name',
      'tests/math.spec.ts::math > adds',
    ])
    assert.equal(result.durationMs, 24)
    assert.equal(execution.requests.length, 2)
    assert.equal(execution.requests[0].args.at(-1), 'tests/math.spec.ts')
    assert.equal(execution.requests[0].args.includes('-t'), false)
    assert.equal(execution.requests[1].args.includes('-t'), true)
    assert.ok(execution.requests[1].args.includes('tests/hello.spec.ts'))
  } finally {
    registration.dispose()
  }
})

test('selected items missing from the report become readable failed results; empty run-all passes empty', async () => {
  // 单项选择但 -t 没匹配（exit 0，报告只有别的不相关 skipped 项）。
  const noMatch = executionOf({
    exitCode: 0,
    stdout: JSON.stringify({
      numTotalTests: 2,
      success: true,
      testResults: [
        {
          name: '/ws/tests/math.spec.ts',
          status: 'passed',
          assertionResults: [
            { ancestorTitles: ['math'], fullName: 'math adds', title: 'adds', status: 'skipped' },
            { ancestorTitles: ['math'], fullName: 'math subtracts', title: 'subtracts', status: 'skipped' },
          ],
        },
      ],
    }),
  })
  let current = setup(noMatch)
  try {
    const { result } = await current.gateway.testRun(
      PROVIDER_ID,
      runRequest({ items: ['tests/math.spec.ts::math > renamed'] }),
    )
    assert.equal(result.status, 'failed')
    assert.equal(result.results.length, 1)
    assert.equal(result.results[0].id, 'tests/math.spec.ts::math > renamed')
    assert.equal(result.results[0].status, 'failed')
    assert.match(result.results[0].message, /reported no result for test/u)
    assert.equal(Object.hasOwn(result, 'failure'), false)
  } finally {
    current.registration.dispose()
  }

  // 文件选择但该文件没有结果。
  const noFile = executionOf({
    exitCode: 1,
    stdout: JSON.stringify({ numTotalTests: 0, success: false, testResults: [] }),
  })
  current = setup(noFile)
  try {
    const { result } = await current.gateway.testRun(
      PROVIDER_ID,
      runRequest({ items: ['tests/gone.spec.ts'] }),
    )
    assert.equal(result.status, 'failed')
    assert.equal(result.results.length, 1)
    assert.equal(result.results[0].id, 'tests/gone.spec.ts')
    assert.equal(result.results[0].status, 'failed')
    assert.match(result.results[0].message, /reported no test results/u)
  } finally {
    current.registration.dispose()
  }

  // 运行全部 + Vitest 报告空（没有测试文件 / 默认 exit 1）→ 通过且空结果。
  const empty = executionOf({
    exitCode: 1,
    stdout: JSON.stringify({ numTotalTestSuites: 0, numTotalTests: 0, success: false, testResults: [] }),
    stderr: '',
  })
  current = setup(empty)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'passed')
    assert.deepEqual(result.results, [])
    assert.equal(Object.hasOwn(result, 'failure'), false)
  } finally {
    current.registration.dispose()
  }
})

test('testRun returns readable tool-level failures for file-level errors, non-JSON output and executor errors', async () => {
  // exit 1 但只有文件级错误（加载失败 / 收集错误）→ execution-failed + __vitest__ 汇总。
  const fileFailed = executionOf({
    exitCode: 1,
    stdout: JSON.stringify({
      numTotalTests: 1,
      success: false,
      testResults: [
        {
          name: '/ws/tests/broken.spec.ts',
          status: 'failed',
          message: "Failed to load url ./missing (resolved id: ./missing). Does the file exist?",
          assertionResults: [],
        },
      ],
    }),
    stderr: '',
    durationMs: 17,
  })
  let current = setup(fileFailed)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'failed')
    assert.equal(result.durationMs, 17)
    assert.equal(result.failure.providerId, PROVIDER_ID)
    assert.equal(result.failure.domain, 'test')
    assert.equal(result.failure.code, 'execution-failed')
    assert.match(result.failure.message, /exited with code 1 without reporting a failed test/u)
    assert.match(result.failure.message, /Failed to load url \.\/missing/u)
    assert.equal(result.results.length, 1)
    assert.equal(result.results[0].id, VITEST_SUMMARY_RESULT_ID)
    assert.equal(result.results[0].status, 'failed')
  } finally {
    current.registration.dispose()
  }

  // exit 1 且 stdout 不是 JSON → 工具级失败 + 消息里带输出摘要。
  const nonJson = executionOf({
    exitCode: 1,
    stdout: 'boom from vite config',
    stderr: 'Error: config exploded',
    durationMs: 8,
  })
  current = setup(nonJson)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'failed')
    assert.equal(result.failure.code, 'execution-failed')
    assert.match(result.failure.message, /exited with code 1/u)
    assert.match(result.failure.message, /config exploded/u)
    assert.equal(result.outputTail, 'boom from vite config\nError: config exploded')
    assert.deepEqual(
      result.results.map((entry) => [entry.id, entry.status]),
      [[VITEST_SUMMARY_RESULT_ID, 'failed']],
    )
  } finally {
    current.registration.dispose()
  }

  // exit 0 但输出不可解析 → 工具级失败（不报 passed）。
  const exitZeroBadJson = executionOf({ exitCode: 0, stdout: 'not a report', stderr: '' })
  current = setup(exitZeroBadJson)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'failed')
    assert.equal(result.failure.code, 'execution-failed')
    assert.match(result.failure.message, /parseable JSON report/u)
  } finally {
    current.registration.dispose()
  }

  // 执行器抛错 → failed 结果（不抛）。
  const throwing = fakeExecution(() => {
    throw new Error('spawn node ENOENT')
  })
  current = setup(throwing)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'failed')
    assert.deepEqual(result.results, [])
    assert.equal(result.failure.providerId, PROVIDER_ID)
    assert.equal(result.failure.domain, 'test')
    assert.equal(result.failure.code, 'execution-failed')
    assert.match(result.failure.message, /spawn node ENOENT/u)
  } finally {
    current.registration.dispose()
  }

  // 执行器抛 ProviderError：保留其 domain / code 并补 providerId。
  const providerFailure = fakeExecution(() => {
    throw new ProviderError({
      domain: 'execution',
      code: 'process-limit',
      message: 'too many child processes',
    })
  })
  current = setup(providerFailure)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'failed')
    assert.equal(result.failure.domain, 'execution')
    assert.equal(result.failure.code, 'process-limit')
    assert.equal(result.failure.providerId, PROVIDER_ID)
  } finally {
    current.registration.dispose()
  }
})

test('testRun handles timeout and cancellation without throwing (direct + gateway)', async () => {
  // timedOut → failed + failure timeout；保留已解析项与输出尾。
  const timedOut = executionOf({
    exitCode: null,
    stdout: REPORT_OUTPUT,
    stderr: 'hung',
    durationMs: 500,
    timedOut: true,
  })
  let current = setup(timedOut)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'failed')
    assert.equal(result.cancelled, undefined)
    assert.equal(result.durationMs, 500)
    assert.equal(result.results.length, 6)
    assert.equal(result.outputTail.endsWith('\nhung'), true)
    assert.equal(result.failure.providerId, PROVIDER_ID)
    assert.equal(result.failure.domain, 'test')
    assert.equal(result.failure.code, 'timeout')
    assert.match(result.failure.message, /timed out after 120000ms/u)
    assert.equal(result.failure.logTail, result.outputTail)
  } finally {
    current.registration.dispose()
  }

  // 执行器报告 cancelled：不抛，返回 cancelled 结果（保留已解析项 / outputTail / durationMs）。
  const cancelledExec = executionOf({
    exitCode: null,
    stdout: REPORT_OUTPUT,
    stderr: 'interrupted',
    durationMs: 21,
    cancelled: true,
  })
  current = setup(cancelledExec)
  try {
    const { result } = await current.gateway.testRun(PROVIDER_ID, runRequest())
    assert.equal(result.status, 'cancelled')
    assert.equal(result.cancelled, true)
    assert.equal(result.durationMs, 21)
    assert.equal(result.results.length, 6)
    assert.equal(result.outputTail.endsWith('\ninterrupted'), true)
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
  let provider = createVueTestProvider({ ports: () => ({ execution: never.port }) })
  const preAborted = new AbortController()
  preAborted.abort()
  let direct = await provider.run(runRequest(), makeRunCtx(never.port, { signal: preAborted.signal }))
  assert.equal(direct.status, 'cancelled')
  assert.equal(direct.cancelled, true)
  assert.deepEqual(direct.results, [])
  assert.equal(direct.failure.code, 'cancelled')
  assert.equal(never.requests.length, 0)

  // 直接调用：运行中 signal 中止，执行器观察中止并返回 cancelled。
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
  provider = createVueTestProvider({ ports: () => ({ execution: pending.port }) })
  const controller = new AbortController()
  const running = provider.run(runRequest(), makeRunCtx(pending.port, { signal: controller.signal }))
  await tick()
  controller.abort()
  direct = await running
  assert.equal(direct.status, 'cancelled')
  assert.equal(direct.cancelled, true)
  assert.equal(direct.failure.code, 'cancelled')
  assert.equal(pending.requests.length, 1)
  assert.equal(pending.requests[0].signal.aborted, true)

  // 执行器在中止后抛错 → 仍按 cancelled 结果处理。
  const abortThenThrow = new AbortController()
  const throwing = fakeExecution(() => {
    abortThenThrow.abort()
    throw new Error('executor aborted')
  })
  provider = createVueTestProvider({ ports: () => ({ execution: throwing.port }) })
  direct = await provider.run(
    runRequest(),
    makeRunCtx(throwing.port, { signal: abortThenThrow.signal }),
  )
  assert.equal(direct.status, 'cancelled')
  assert.equal(direct.cancelled, true)

  // 经 RoleGateway 调用时，caller 中止会让网关以 ProviderError cancelled 拒绝。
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
  const registration = registerVueV2(platform, { manifestRoot: PACKAGE_ROOT })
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

test('testRun honors settings, extraArgs and keeps item ids as separate argv elements', async () => {
  const emptyReport = JSON.stringify({ numTotalTests: 0, success: true, testResults: [] })
  const execution = executionOf({ exitCode: 0, stdout: emptyReport })
  const { platform, gateway, registration } = setup(execution)
  try {
    platform.setSettings(PROVIDER_ID, 'global', {
      runner: ['pnpm', 'exec', 'vitest'],
      runArgs: ['run', '--reporter=json'],
      extraArgs: ['--silent', '--bail=1'],
      timeoutMs: 4321,
    })
    const { result } = await gateway.testRun(
      PROVIDER_ID,
      runRequest({ items: ['tests/math.spec.ts::math > adds'] }),
    )
    assert.equal(result.status, 'failed', 'selected item had no result in the empty report')
    const request = execution.requests[0]
    assert.equal(request.command, 'pnpm')
    assert.equal(request.timeoutMs, 4321)
    assert.equal(request.cwd, ROOT)
    assert.deepEqual(request.args, [
      'exec',
      'vitest',
      'run',
      '--reporter=json',
      '--silent',
      '--bail=1',
      '-t',
      '^(?:math adds)$',
      'tests/math.spec.ts',
    ])
    // 含空格 / `;` / `$` 的文件名整体作为独立 argv 元素。
    const weirdFile = 'tests/with space; $HOME/a.test.ts'
    await gateway.testRun(PROVIDER_ID, runRequest({ items: [weirdFile] }))
    assert.equal(execution.requests[1].args.at(-1), weirdFile)
    assert.equal(execution.requests[1].args.at(-2), '--bail=1')
  } finally {
    registration.dispose()
  }

  // 非法设置字段回退默认值；schema issues 暴露。
  const execution2 = executionOf({ exitCode: 0, stdout: emptyReport })
  const second = setup(execution2)
  try {
    second.platform.setSettings(PROVIDER_ID, 'global', {
      runner: [],
      discoverArgs: [],
      runArgs: 'run --reporter=json',
      extraArgs: [1, '--ok'],
      timeoutMs: -10,
    })
    const { result } = await second.gateway.testRun(
      PROVIDER_ID,
      runRequest({ items: ['tests/math.spec.ts'] }),
    )
    assert.equal(result.status, 'failed')
    assert.equal(execution2.requests[0].command, 'node')
    assert.deepEqual(execution2.requests[0].args, [
      'node_modules/vitest/vitest.mjs',
      'run',
      '--reporter=json',
      '--includeTaskLocation',
      'tests/math.spec.ts',
    ])
    assert.equal(execution2.requests[0].timeoutMs, 120_000)
    assert.ok(second.platform.settingsOf(PROVIDER_ID).issues.length >= 2)
  } finally {
    second.registration.dispose()
  }
})

test('invalid item ids are rejected before any process starts (invalid-request)', async () => {
  const execution = executionOf({})
  const { gateway, registration } = setup(execution)
  try {
    for (const items of [
      [''],
      ['   '],
      [7],
      ['../outside.spec.ts'],
      ['/outside/proj/tests/a.spec.ts'],
      ['tests/a.spec.ts::'],
    ]) {
      const { result } = await gateway.testRun(PROVIDER_ID, runRequest({ items }))
      assert.equal(result.status, 'failed')
      assert.deepEqual(result.results, [])
      assert.equal(result.failure.providerId, PROVIDER_ID)
      assert.equal(result.failure.domain, 'test')
      assert.equal(result.failure.code, 'invalid-request')
      assert.match(result.failure.message, /item|id|strings|non-empty|workspace-relative|recognised/u)
    }
    assert.equal(execution.requests.length, 0)
  } finally {
    registration.dispose()
  }
})

test('settings / port getters throwing yield invalid-settings / permission-denied ProviderError', async () => {
  const execution = executionOf({})
  let provider = createVueTestProvider({
    ports: () => ({ execution: execution.port }),
    settings: () => {
      throw new Error('settings exploded')
    },
  })
  let error = await rejectionOf(provider.discover({ root: ROOT }, makeCtx()))
  assert.equal(error.failure.providerId, PROVIDER_ID)
  assert.equal(error.failure.domain, 'settings')
  assert.equal(error.failure.code, 'invalid-settings')
  assert.match(error.failure.message, /settings exploded/u)
  error = await rejectionOf(provider.run(runRequest(), makeRunCtx(execution.port)))
  assert.equal(error.failure.domain, 'settings')
  assert.equal(error.failure.code, 'invalid-settings')

  provider = createVueTestProvider({
    ports: () => {
      throw new Error('ports exploded')
    },
  })
  error = await rejectionOf(provider.discover({ root: ROOT }, makeCtx()))
  assert.equal(error.failure.domain, 'permission')
  assert.equal(error.failure.code, 'permission-denied')
  assert.match(error.failure.message, /ports exploded/u)
})

test('createVueTestProvider honors options, async getters and TestRunContext.execution', async () => {
  const exec = executionOf({ exitCode: 0, stdout: LIST_OUTPUT })
  let provider = createVueTestProvider({
    ports: async () => ({ execution: exec.port }),
    settings: async () => ({ discoverArgs: ['list', '--json'], timeoutMs: 9999 }),
    runner: ['node', 'custom/vitest.mjs'],
    extraArgs: ['--extra'],
    packId: 'myvue',
  })
  assert.equal(provider.id, 'myvue#test')
  const items = await provider.discover({ root: ROOT, uri: 'tests/hello.spec.ts' }, makeCtx())
  assert.equal(items.length, 2)
  assert.equal(exec.requests[0].command, 'node')
  assert.deepEqual(exec.requests[0].args, [
    'custom/vitest.mjs',
    'list',
    'tests/hello.spec.ts',
    '--json',
    '--extra',
  ])
  assert.equal(exec.requests[0].timeoutMs, 9999)

  // run 直接调用：没有 ports.execution 时回退 ctx.execution。
  const runExec = executionOf({ exitCode: 0, stdout: REPORT_OUTPUT })
  provider = createVueTestProvider({ settings: async () => ({ timeoutMs: 42 }) })
  const result = await provider.run(runRequest(), makeRunCtx(runExec.port))
  assert.equal(result.status, 'failed')
  assert.equal(runExec.requests[0].timeoutMs, 42)
  assert.deepEqual(runExec.requests[0].args, [
    'node_modules/vitest/vitest.mjs',
    'run',
    '--reporter=json',
    '--includeTaskLocation',
  ])
})

// ─────────────────────────── 设置 / 注册 ───────────────────────────

test('platform.settingsOf exposes vue#test defaults, merges layers and reports schema issues', () => {
  const runtime = setup(executionOf({}))
  try {
    const resolved = runtime.platform.settingsOf(PROVIDER_ID)
    assert.deepEqual(resolved.value, {
      runner: ['node', 'node_modules/vitest/vitest.mjs'],
      discoverArgs: ['list', '--json', '--staticParse', '--includeTaskLocation'],
      runArgs: ['run', '--reporter=json', '--includeTaskLocation'],
      extraArgs: [],
      timeoutMs: 120_000,
    })
    assert.deepEqual(resolved.issues, [])

    runtime.platform.setSettings(PROVIDER_ID, 'global', { timeoutMs: 5000, typo: true })
    runtime.platform.setSettings(PROVIDER_ID, 'project', { runner: ['npx', 'vitest'] })
    const merged = runtime.platform.settingsOf(PROVIDER_ID)
    assert.equal(merged.value.timeoutMs, 5000)
    assert.deepEqual(merged.value.runner, ['npx', 'vitest'])
    assert.ok(merged.issues.some((issue) => issue.path === '$.typo'))

    // 项目层覆盖全局层；非法值 / 未知键进入 issues（additionalProperties:false）。
    runtime.platform.setSettings(PROVIDER_ID, 'global', {})
    runtime.platform.setSettings(PROVIDER_ID, 'project', {
      runner: 'node',
      timeoutMs: 'slow',
      extraArgs: ['ok', 7],
      unknownKey: true,
    })
    const bad = runtime.platform.settingsOf(PROVIDER_ID)
    const byPath = new Map(bad.issues.map((issue) => [issue.path, issue.message]))
    for (const issuePath of ['$.runner', '$.timeoutMs', '$.extraArgs[1]', '$.unknownKey']) {
      assert.equal(byPath.has(issuePath), true, `missing issue at ${issuePath}`)
      assert.equal(byPath.get(issuePath).length > 0, true)
    }
    // 平台 value 保留非法原值（问题由 issues 暴露）；运行时按规则回退默认值，
    // 见 "testRun honors settings..." 的 timeoutMs / runner 断言。
    assert.equal(bad.value.timeoutMs, 'slow')
    assert.equal(bad.value.runner, 'node')
  } finally {
    runtime.registration.dispose()
  }
})

test('registerVueV2 resolves vue#test for test capabilities, and dispose / rollback clean it up', () => {
  const execution = executionOf({})
  const { platform, registration } = setup(execution)
  assert.deepEqual(
    registration.providers.map((provider) => provider.id),
    ['vue#language-server', 'vue#hierarchy', 'vue#test', 'vue#run', 'vue#vue-debugger'],
  )
  const registeredTest = registration.providers.find((provider) => provider.id === PROVIDER_ID)
  assert.equal(registeredTest.role, 'test')
  for (const capability of ['discover', 'run', 'rerunFailed']) {
    assert.deepEqual(
      platform.resolveRoleProviders('test', { languageId: 'vue', capability }),
      [PROVIDER_ID],
      capability,
    )
  }
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: 'vue', capability: 'locate' }), [])
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: 'other', capability: 'discover' }), [])
  assert.equal(platform.settingsSchemaOf(PROVIDER_ID)?.properties?.runner !== undefined, true)

  registration.dispose()
  registration.dispose()
  assert.equal(platform.provider(PROVIDER_ID), undefined)
  assert.equal(platform.settingsSchemaOf(PROVIDER_ID), undefined)
  assert.deepEqual(
    platform.resolveRoleProviders('test', { languageId: 'vue', capability: 'discover' }),
    [],
  )
  assert.equal(platform.providers().length, 0)
  assert.equal(platform.reconcile('vue').ok, false)

  // provider 阶段冲突（vue#test）：此前注册的 manifest / language / language-server 全部回滚。
  const conflictPlatform = new LanguagePlatform({ ports: { execution: executionOf({}).port } })
  const existing = createVueTestProvider()
  conflictPlatform.registerProvider({
    descriptor: existing,
    implementation: existing,
    packId: 'vue',
  })
  assert.throws(
    () => registerVueV2(conflictPlatform, { manifestRoot: PACKAGE_ROOT }),
    /vue#test.*already registered/su,
  )
  assert.equal(conflictPlatform.manifestOf('vue'), undefined)
  assert.equal(conflictPlatform.language('vue'), undefined)
  assert.deepEqual(
    conflictPlatform.providers().map((provider) => provider.descriptor.id),
    [PROVIDER_ID],
  )
})

test('discover 预检：工作区没有 .vue 源文件时安静返回 [] 且不启动 Vitest；有 Vue 文件才执行', async () => {
  const files = {
    '': [
      { uri: 'src', name: 'src', kind: 'directory' },
      { uri: 'package.json', name: 'package.json', kind: 'file' },
    ],
    src: [{ uri: 'src/main.ts', name: 'main.ts', kind: 'file' }],
  }
  const makeWorkspace = (tree) => ({
    async list(uri) {
      return tree[uri] ?? []
    },
    async readFile() {
      return undefined
    },
    async exists() {
      return false
    },
    async search() {
      return []
    },
  })
  const execution = executionOf({ exitCode: 0, stdout: '[]', stderr: '' })
  const provider = createVueTestProvider({
    ports: () => ({ execution: execution.port, workspace: makeWorkspace(files) }),
  })
  const empty = await provider.discover({ root: ROOT, languageId: 'vue' }, makeCtx())
  assert.deepEqual(empty, [])
  assert.equal(execution.requests.length, 0, 'no .vue sources → must not invoke npx/vitest')

  // 文件级请求同样不能绕过「不是 Vue 工程」的预检：纯 TS Vitest 项目归 typescript#test。
  const fileExecution = executionOf({ exitCode: 0, stdout: '[]', stderr: '' })
  const fileProvider = createVueTestProvider({
    ports: () => ({ execution: fileExecution.port, workspace: makeWorkspace(files) }),
  })
  assert.deepEqual(
    await fileProvider.discover({ root: ROOT, uri: 'tests/hello.spec.ts' }, makeCtx()),
    [],
  )
  assert.equal(fileExecution.requests.length, 0, 'non-Vue workspace file-level discovery must not invoke Vitest')

  const vueTree = {
    '': [{ uri: 'src', name: 'src', kind: 'directory' }],
    src: [{ uri: 'src/App.vue', name: 'App.vue', kind: 'file' }],
  }
  const withVue = executionOf({ exitCode: 0, stdout: '[]', stderr: '' })
  const vueProvider = createVueTestProvider({
    ports: () => ({ execution: withVue.port, workspace: makeWorkspace(vueTree) }),
  })
  const result = await vueProvider.discover({ root: ROOT, languageId: 'vue' }, makeCtx())
  assert.deepEqual(result, [])
  assert.equal(withVue.requests.length, 1, 'a Vue file in the workspace runs Vitest discovery as before')

  const fileVueExecution = executionOf({ exitCode: 0, stdout: '[]', stderr: '' })
  const fileVueProvider = createVueTestProvider({
    ports: () => ({ execution: fileVueExecution.port, workspace: makeWorkspace(vueTree) }),
  })
  assert.deepEqual(
    await fileVueProvider.discover({ root: ROOT, uri: 'tests/hello.spec.ts' }, makeCtx()),
    [],
  )
  assert.equal(fileVueExecution.requests.length, 1, 'a Vue workspace keeps file-level Vitest discovery')
  assert.ok(fileVueExecution.requests[0].args.includes('tests/hello.spec.ts'))
})
