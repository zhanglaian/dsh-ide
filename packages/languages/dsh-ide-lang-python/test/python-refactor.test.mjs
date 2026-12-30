/**
 * Python 本地重构（Extract Variable）与 companion LSP 测试。
 *
 * 覆盖：
 * - 纯逻辑 `extractVariableAt`：真实 Lezer Python 语法树上的安全提取、命名去重、
 *   缩进 / CRLF、拒绝列表（语法错误、推导式/lambda/f-string 内部、注解、赋值目标、
 *   增强赋值、if/while 条件、单行 suite、分号语句组等）；
 * - `python#refactor` provider：manifest 对账、descriptor、resolveServer（只返回
 *   `node refactor-server.js` 启动规格，不自行 spawn）；
 * - 真实 LSP 集成：真实 `LanguagePlatform` + `attachLspEngine` + 测试侧
 *   child_process ExecutionPort → companion `refactor-server.js` 的
 *   initialize → didOpen/didChange → textDocument/codeAction → WorkspaceEdit；
 *   经 `WorkspaceEditGateway` 真实改盘后用 Python 执行校验语义与原文一致；
 * - 文档 overlay（未保存文本）优先于磁盘、only 过滤（quickfix / organizeImports
 *   不返回本地动作）、无安全动作时如实空数组；
 * - pyright 的 codeActions 独立保留由 `real-v2-pyright.test.mjs` 真实验证。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const LIB = process.env.PYTHON_V2_LIB ?? '../lib'

const {
  PYTHON_EXTRACT_VARIABLE_KIND,
  PYTHON_EXTRACT_VARIABLE_TITLE,
  extractVariableAt,
  freshPythonVariableName,
} = await import(`${LIB}/v2/python-refactor.js`)
const {
  PYTHON_V2_PROVIDER_IDS,
  createPythonRefactorProvider,
} = await import(`${LIB}/v2/providers.js`)
const { PYTHON_V2_MANIFEST } = await import(`${LIB}/v2/manifest.js`)
const { registerPythonV2 } = await import(`${LIB}/v2/register.js`)
const { providerMatchesManifest, providerDescriptorProblem } = await import(
  '@zhangzhian/dsh-ide-shared/language-v2'
)
const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
const { attachLspEngine } = await import('../../../base/dsh-ide-languages/lib/host/lsp/index.js')
const { lspDocumentSourceFromNode, createNodePorts } = await import(
  '../../../base/dsh-ide-languages/lib/host/ports.js'
)
const { WorkspaceEditGateway } = await import(
  '../../../base/dsh-ide-languages/lib/host/workspace-edit-gateway.js'
)
const { createNodeWorkspaceEditHost } = await import(
  '../../../base/dsh-ide-languages/lib/host/remote.js'
)
const { createChildProcessExecutionPort } = await import(
  '../../../base/dsh-ide-languages/test/fixtures/execution-port.mjs'
)

// ─────────────────────────── 测试小工具 ───────────────────────────

function lineStartsOf(text) {
  const starts = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1)
  }
  return starts
}

function positionOfOffset(text, starts, offset) {
  let line = 0
  for (let index = 0; index < starts.length; index += 1) {
    if ((starts[index] ?? 0) <= offset) line = index
    else break
  }
  return { line, character: offset - (starts[line] ?? 0) }
}

function rangeOfNeedle(text, needle, occurrence = 0) {
  let index = -1
  let from = 0
  for (let count = 0; count <= occurrence; count += 1) {
    index = text.indexOf(needle, from)
    if (index < 0) throw new Error(`fixture is missing "${needle}" (#${String(occurrence)})`)
    from = index + 1
  }
  const starts = lineStartsOf(text)
  return {
    start: positionOfOffset(text, starts, index),
    end: positionOfOffset(text, starts, index + needle.length),
  }
}

function cursorAtNeedle(text, needle, innerOffset = 0, occurrence = 0) {
  let index = -1
  let from = 0
  for (let count = 0; count <= occurrence; count += 1) {
    index = text.indexOf(needle, from)
    from = index + 1
  }
  const position = positionOfOffset(text, lineStartsOf(text), index + innerOffset)
  // 只用于空选区。
  return { start: position, end: position }
}

/** 应用 v2 TextEdit[]（按 from 降序）到文本，等价于编辑器单文件本地 dispatch。 */
function applyTextEdits(text, edits) {
  const starts = lineStartsOf(text)
  const toOffset = (position) => {
    const lineStart = starts[position.line]
    if (lineStart === undefined) throw new Error(`line ${String(position.line)} out of range`)
    return lineStart + position.character
  }
  const resolved = edits.map((edit) => ({
    from: toOffset(edit.range.start),
    to: toOffset(edit.range.end),
    insert: edit.newText,
  }))
  resolved.sort((left, right) => left.from - right.from || left.to - right.to)
  for (let index = 1; index < resolved.length; index += 1) {
    assert.ok(resolved[index - 1].to <= resolved[index].from, 'edits must not overlap')
  }
  let next = text
  for (let index = resolved.length - 1; index >= 0; index -= 1) {
    const change = resolved[index]
    next = next.slice(0, change.from) + change.insert + next.slice(change.to)
  }
  return next
}

function extract(text, range) {
  const result = extractVariableAt(text, range)
  assert.ok(result !== undefined, `expected an Extract Variable action for ${JSON.stringify(range)}`)
  return result
}

// ─────────────────────────── 纯逻辑：Extract Variable ───────────────────────────

test('Extract Variable：赋值右侧表达式 → 插入赋值 + 替换引用（保留缩进）', () => {
  const source = [
    'def total(items):',
    '    result = compute(items, len(items) + 1)',
    '    return result',
    '',
  ].join('\n')
  const result = extract(source, rangeOfNeedle(source, 'compute(items, len(items) + 1)'))
  assert.equal(result.title, PYTHON_EXTRACT_VARIABLE_TITLE)
  assert.equal(result.title, 'Extract variable')
  assert.equal(result.kind, PYTHON_EXTRACT_VARIABLE_KIND)
  assert.equal(result.kind, 'refactor.extract')
  assert.equal(result.name, 'extracted')
  assert.equal(result.expression, 'compute(items, len(items) + 1)')
  assert.deepEqual(result.edits, [
    {
      range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } },
      newText: '    extracted = compute(items, len(items) + 1)\n',
    },
    {
      range: { start: { line: 1, character: 13 }, end: { line: 1, character: 43 } },
      newText: 'extracted',
    },
  ])
  assert.equal(
    applyTextEdits(source, result.edits),
    [
      'def total(items):',
      '    extracted = compute(items, len(items) + 1)',
      '    result = extracted',
      '    return result',
      '',
    ].join('\n'),
  )
})

test('Extract Variable：嵌套块中的 return 表达式在 return 前同缩进插入', () => {
  const source = 'def f(a, b):\n    if a > 0:\n        return a + b\n    return 0\n'
  const result = extract(source, rangeOfNeedle(source, 'a + b'))
  assert.equal(result.expression, 'a + b')
  assert.deepEqual(result.edits[0], {
    range: { start: { line: 2, character: 0 }, end: { line: 2, character: 0 } },
    newText: '        extracted = a + b\n',
  })
  assert.equal(
    applyTextEdits(source, result.edits),
    'def f(a, b):\n    if a > 0:\n        extracted = a + b\n        return extracted\n    return 0\n',
  )
})

test('Extract Variable：空选区（光标）跳过裸变量，取最小有意义子表达式', () => {
  const source = 'result = compute(items, len(items) + 1)\n'
  // 光标在 len 上：最小节点是 VariableName（跳过），最小可提取表达式是 CallExpression len(items)。
  const result = extract(source, cursorAtNeedle(source, 'len(items)', 1))
  assert.equal(result.expression, 'len(items)')
  assert.equal(
    applyTextEdits(source, result.edits),
    'extracted = len(items)\nresult = compute(items, extracted + 1)\n',
  )

  // 光标在 a 上：跳过裸变量 a，提取 a + b。
  const binary = 'x = a + b\n'
  const fromAtom = extract(binary, cursorAtNeedle(binary, 'a', 0))
  assert.equal(fromAtom.expression, 'a + b')
  assert.equal(applyTextEdits(binary, fromAtom.edits), 'extracted = a + b\nx = extracted\n')
})

test('Extract Variable：整体推导式 / 容器 / f-string / parenthesized 可提取', () => {
  const comprehension = 'values = [x * 2 for x in items]\n'
  const whole = extract(comprehension, rangeOfNeedle(comprehension, '[x * 2 for x in items]'))
  assert.equal(whole.expression, '[x * 2 for x in items]')
  assert.equal(
    applyTextEdits(comprehension, whole.edits),
    'extracted = [x * 2 for x in items]\nvalues = extracted\n',
  )

  // 整个含生成器实参的调用作为整体提取是安全的（不会把生成器内部变量提出来）。
  const generatorCall = 'total = sum(x * 2 for x in items)\n'
  const call = extract(generatorCall, rangeOfNeedle(generatorCall, 'sum(x * 2 for x in items)'))
  assert.equal(call.expression, 'sum(x * 2 for x in items)')

  const formatString = 'message = f"value={a + b}"\n'
  const formatted = extract(formatString, rangeOfNeedle(formatString, 'f"value={a + b}"'))
  assert.equal(formatted.expression, 'f"value={a + b}"')
  assert.equal(
    applyTextEdits(formatString, formatted.edits),
    'extracted = f"value={a + b}"\nmessage = extracted\n',
  )

  const parenthesized = 'x = (a + b) * 2\n'
  const inner = extract(parenthesized, rangeOfNeedle(parenthesized, 'a + b'))
  assert.equal(inner.expression, 'a + b')
  assert.equal(
    applyTextEdits(parenthesized, inner.edits),
    'extracted = a + b\nx = (extracted) * 2\n',
  )
})

test('Extract Variable：新变量名扫描全文标识符并去重', () => {
  assert.equal(freshPythonVariableName('x = 1\n'), 'extracted')
  assert.equal(freshPythonVariableName('extracted = 1\n'), 'extracted_2')
  assert.equal(freshPythonVariableName('extracted = 1\nextracted_2 = 2\n'), 'extracted_3')

  const source = 'extracted = compute(a)\nextracted_2 = 1\nresult = compute(b)\n'
  const result = extract(source, rangeOfNeedle(source, 'compute(b)'))
  assert.equal(result.name, 'extracted_3')
  assert.equal(
    applyTextEdits(source, result.edits).split('\n')[2],
    'extracted_3 = compute(b)',
  )
})

test('Extract Variable：CRLF 文档保留换行风格', () => {
  const source = 'a = 1\r\nresult = compute(a)\r\n'
  const result = extract(source, rangeOfNeedle(source, 'compute(a)'))
  assert.equal(result.edits[0].newText, 'extracted = compute(a)\r\n')
  assert.equal(applyTextEdits(source, result.edits), 'a = 1\r\nextracted = compute(a)\r\nresult = extracted\r\n')
})

test('Extract Variable：安全规则拒绝清单（语法错误 / 作用域 / 赋值目标 / 非独立语句等）', () => {
  const rejected = [
    ['syntax error', () => {
      const source = 'x = (a + b\n'
      return [source, rangeOfNeedle(source, 'a + b')]
    }],
    ['bare variable selection', () => {
      const source = 'x = a + b\n'
      return [source, rangeOfNeedle(source, 'a')]
    }],
    ['whitespace / indentation cursor', () => ['    x = a + b\n', { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } }]],
    ['inside list comprehension', () => {
      const source = 'values = [x * 2 for x in items]\n'
      return [source, rangeOfNeedle(source, 'x * 2')]
    }],
    ['inside generator expression', () => {
      const source = 'total = sum(x * 2 for x in items)\n'
      return [source, rangeOfNeedle(source, 'x * 2')]
    }],
    ['inside lambda body', () => {
      const source = 'f = lambda y: y + 1\n'
      return [source, rangeOfNeedle(source, 'y + 1')]
    }],
    ['inside f-string interpolation', () => {
      const source = 'message = f"value={a + b}"\n'
      return [source, rangeOfNeedle(source, 'a + b')]
    }],
    ['annotation/type expression', () => {
      const source = 'x: list[int] = values\n'
      return [source, rangeOfNeedle(source, 'list[int]')]
    }],
    ['function default parameter', () => {
      const source = 'def f(a: int = 2 * 3):\n    return a\n'
      return [source, rangeOfNeedle(source, '2 * 3')]
    }],
    ['decorator argument', () => {
      const source = '@decorator(x + 1)\ndef f():\n    return 1\n'
      return [source, rangeOfNeedle(source, 'x + 1')]
    }],
    ['assignment target attribute', () => {
      const source = 'obj.attr = a + b\n'
      return [source, rangeOfNeedle(source, 'obj.attr')]
    }],
    ['assignment target subscript index', () => {
      const source = 'items[index + 1] = value\n'
      return [source, rangeOfNeedle(source, 'index + 1')]
    }],
    ['augmented assignment RHS', () => {
      const source = 'x += a * b\n'
      return [source, rangeOfNeedle(source, 'a * b')]
    }],
    ['if condition', () => {
      const source = 'if a + b > 0:\n    x = 1\n'
      return [source, rangeOfNeedle(source, 'a + b')]
    }],
    ['while condition', () => {
      const source = 'while a + b > 0:\n    x = 1\n'
      return [source, rangeOfNeedle(source, 'a + b')]
    }],
    ['for iterable header', () => {
      const source = 'for item in items + more:\n    pass\n'
      return [source, rangeOfNeedle(source, 'items + more')]
    }],
    ['with header call', () => {
      const source = 'with open(path) as handle:\n    pass\n'
      return [source, rangeOfNeedle(source, 'open(path)')]
    }],
    ['one-line if suite', () => {
      const source = 'if a: x = b + c\n'
      return [source, rangeOfNeedle(source, 'b + c')]
    }],
    ['semicolon statement group', () => {
      const source = 'x = 1; y = a + b\n'
      return [source, rangeOfNeedle(source, 'a + b')]
    }],
    ['assert message', () => {
      const source = 'assert a > 0, "bad " + str(a)\n'
      return [source, rangeOfNeedle(source, '"bad " + str(a)')]
    }],
    ['raise expression', () => {
      const source = 'raise ValueError(a + b)\n'
      return [source, rangeOfNeedle(source, 'a + b')]
    }],
    ['regression: selection across statements', () => {
      const source = 'x = a + b\ny = c + d\n'
      return [source, { start: { line: 0, character: 6 }, end: { line: 1, character: 6 } }]
    }],
    ['range out of document', () => ['x = a + b\n', { start: { line: 5, character: 0 }, end: { line: 5, character: 1 } }]],
  ]
  for (const [label, build] of rejected) {
    const [source, range] = build()
    assert.equal(extractVariableAt(source, range), undefined, label)
  }
})

test('Extract Variable：await / 条件表达式 / 调用参数中的子表达式可提取', () => {
  const asyncSource = 'async def f():\n    x = await compute(a)\n    return x\n'
  const awaited = extract(asyncSource, rangeOfNeedle(asyncSource, 'await compute(a)'))
  assert.equal(awaited.expression, 'await compute(a)')

  const conditional = 'x = a + b if flag else 0\n'
  const branch = extract(conditional, rangeOfNeedle(conditional, 'a + b'))
  assert.equal(branch.expression, 'a + b')
  assert.equal(
    applyTextEdits(conditional, branch.edits),
    'extracted = a + b\nx = extracted if flag else 0\n',
  )

  const call = 'result = compute(a + b, scale=c * 2)\n'
  const keywordValue = extract(call, rangeOfNeedle(call, 'c * 2'))
  assert.equal(
    applyTextEdits(call, keywordValue.edits),
    'extracted = c * 2\nresult = compute(a + b, scale=extracted)\n',
  )
})

// ─────────────────────────── provider / manifest 对账 ───────────────────────────

test('python#refactor provider descriptor matches manifest and is a real companion LSP server', async () => {
  const provider = createPythonRefactorProvider()
  assert.equal(PYTHON_V2_PROVIDER_IDS.refactor, 'python#refactor')
  assert.equal(providerDescriptorProblem(provider), undefined)
  assert.equal(providerMatchesManifest(PYTHON_V2_MANIFEST, provider), undefined)
  assert.equal(provider.id, 'python#refactor')
  assert.equal(provider.role, 'language-server')
  assert.deepEqual(provider.languages, ['python'])
  assert.deepEqual(provider.features, [{ id: 'codeActions', version: 1 }])
  assert.deepEqual(
    PYTHON_V2_MANIFEST.providers.find((entry) => entry.id === 'refactor'),
    {
      id: 'refactor',
      role: 'language-server',
      name: 'Python refactorings',
      scope: 'language',
      languages: ['python'],
      features: [{ id: 'codeActions', version: 1 }],
    },
  )

  const launch = await provider.resolveServer({
    root: '/workspace',
    languageId: 'python',
    providerId: 'python#refactor',
    platform: process.platform,
    env: {},
    settings: {},
    signal: new AbortController().signal,
    log: () => {},
  })
  assert.ok(launch)
  assert.equal(launch.command, process.execPath)
  assert.equal(launch.transport, 'stdio')
  assert.equal(launch.args?.length, 1)
  assert.match(launch.args?.[0] ?? '', /refactor-server\.js$/u)
  await access(launch.args?.[0] ?? '')
  assert.equal(launch.env, undefined)
  assert.equal(launch.initializationOptions, undefined)

  const inspection = await provider.inspect({
    root: '/workspace',
    languageId: 'python',
    providerId: 'python#refactor',
    platform: process.platform,
    env: {},
    settings: {},
    signal: new AbortController().signal,
    log: () => {},
  })
  assert.deepEqual(inspection, { available: true, version: '1.0.0', source: 'builtin' })
})

test('codeActions aggregate（mock handler）：pyright quickfix 与 python#refactor 按 providerId 独立、不互相覆盖', async () => {
  const platform = new LanguagePlatform({
    languageServerHandler: {
      async request(provider, feature, _version, request, _ctx, document) {
        assert.equal(feature, 'codeActions')
        const only = request.context?.only
        if (provider.id === 'python#pyright') {
          const wantsQuickfix = only === undefined || only.some((kind) => 'quickfix'.startsWith(kind) || kind.startsWith('quickfix.'))
          return wantsQuickfix
            ? [
                {
                  title: 'Create Type Stub For "stubless"',
                  kind: 'quickfix',
                  command: {
                    title: 'Create Type Stub',
                    command: 'pyright.createtypestub',
                    arguments: ['stubless'],
                  },
                },
              ]
            : []
        }
        if (provider.id === 'python#refactor') {
          if (request.resolve !== undefined) return []
          const wantsRefactor =
            only === undefined ||
            only.length === 0 ||
            only.some((kind) => typeof kind === 'string' && (kind === 'refactor.extract' || 'refactor.extract'.startsWith(`${kind}.`)))
          if (!wantsRefactor) return []
          const extracted = extractVariableAt(document?.text ?? '', request.range)
          if (extracted === undefined) return []
          return [
            {
              title: extracted.title,
              kind: extracted.kind,
              edit: { changes: [{ uri: request.uri, edits: extracted.edits }] },
            },
          ]
        }
        return []
      },
    },
  })
  const registration = registerPythonV2(platform)
  try {
    assert.equal(platform.reconcile('python').ok, true)
    assert.deepEqual(platform.resolveFeatureProviders('codeActions', 1, 'python'), [
      'python#pyright',
      'python#refactor',
    ])
    const text = 'result = compute(1, 2) + 1\n'
    const range = rangeOfNeedle(text, 'compute(1, 2)')
    const request = async (only) => {
      const result = await platform.requestFeature({
        root: '/workspace',
        feature: 'codeActions',
        languageId: 'python',
        request: {
          uri: 'a.py',
          range,
          context: { diagnostics: [], triggerKind: 'invoked', ...(only === undefined ? {} : { only }) },
        },
        document: { uri: 'a.py', text },
        signal: new AbortController().signal,
      })
      assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.failure))
      return result
    }

    const quickfix = await request(['quickfix'])
    assert.deepEqual(quickfix.providers, ['python#pyright', 'python#refactor'])
    assert.deepEqual(
      quickfix.value.map((action) => [action.providerId, action.kind, action.title]),
      [['python#pyright', 'quickfix', 'Create Type Stub For "stubless"']],
    )
    assert.deepEqual(quickfix.byProvider.find((entry) => entry.providerId === 'python#refactor')?.value, [])

    const refactor = await request(['refactor'])
    assert.deepEqual(
      refactor.value.map((action) => [action.providerId, action.kind, action.title]),
      [['python#refactor', 'refactor.extract', 'Extract variable']],
    )
    assert.deepEqual(refactor.byProvider.find((entry) => entry.providerId === 'python#pyright')?.value, [])
    assert.equal(refactor.value[0].edit?.changes[0].uri, 'a.py')

    const both = await request(undefined)
    assert.deepEqual(
      both.value.map((action) => [action.providerId, action.kind]),
      [
        ['python#pyright', 'quickfix'],
        ['python#refactor', 'refactor.extract'],
      ],
    )
  } finally {
    registration.dispose()
    platform.dispose()
  }
})

// ─────────────────────────── 真实 LSP / WorkspaceEdit / 写盘 ───────────────────────────

const FIXTURE = [
  'def compute(a, b):',
  '    return a * 10 + b',
  '',
  '',
  'result = compute(2, 3) + 1',
  'print(result)',
  '',
].join('\n')

async function python3Of() {
  const candidates = [process.env.DSH_REAL_PYTHON, '/usr/bin/python3', '/usr/local/bin/python3']
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate === '') continue
    try {
      await access(candidate)
      return candidate
    } catch {
      // 试下一个
    }
  }
  return undefined
}

test('★ 真实 companion LSP：initialize → didOpen overlay → codeAction → WorkspaceEditGateway 写盘 → Python 语义一致', async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-python-refactor-'))
  const execution = createChildProcessExecutionPort()
  const platform = new LanguagePlatform({
    ports: createNodePorts({ execution: execution.port, readRoot: root }),
  })
  const registration = registerPythonV2(platform)
  const engine = attachLspEngine(platform, {
    execution: execution.port,
    documents: lspDocumentSourceFromNode(root),
    requestTimeoutMs: 15_000,
  })
  const gateway = new WorkspaceEditGateway(createNodeWorkspaceEditHost(root))
  t.after(async () => {
    await engine.disposeAll()
    registration.dispose()
    platform.dispose()
    await rm(root, { recursive: true, force: true })
  })

  try {
    await writeFile(join(root, 'main.py'), FIXTURE)
    await writeFile(join(root, 'draft.py'), 'result = compute(1, 1)\n')
    // 只验证 companion 自身：禁用 pyright，避免测试环境无 pyright 时 aggregate 失败。
    platform.setProviderEnabled('python#pyright', false)
    platform.setProviderEnabled('python#ruff-lint', false)
    assert.deepEqual(platform.resolveFeatureProviders('codeActions', 1, 'python'), ['python#refactor'])
    assert.equal(execution.starts.length, 0, 'registration / resolveServer are lazy: no process yet')

    const request = (requestRange, extra = {}) =>
      platform.requestFeature({
        root,
        feature: 'codeActions',
        languageId: 'python',
        request: {
          uri: extra.uri ?? 'main.py',
          range: requestRange,
          context: {
            diagnostics: [],
            triggerKind: 'invoked',
            ...(extra.only === undefined ? {} : { only: extra.only }),
          },
        },
        document: { uri: extra.uri ?? 'main.py', text: extra.text ?? FIXTURE },
        signal: new AbortController().signal,
      })

    // 1) only=['refactor']：真实经 LSP initialize → didOpen/didChange → codeAction。
    const actions = await request(rangeOfNeedle(FIXTURE, 'compute(2, 3)'), { only: ['refactor'] })
    assert.equal(actions.ok, true, JSON.stringify(actions.ok ? {} : actions.failure))
    assert.equal(actions.providers[0], 'python#refactor')
    assert.equal(execution.starts.length, 1, 'companion LSP launched lazily via ExecutionPort once')
    assert.equal(execution.starts[0].request.command, process.execPath)
    assert.match(execution.starts[0].request.args[0], /refactor-server\.js$/u)
    assert.equal(engine.sessionStatus('python#refactor')?.state, 'ready')
    const status = platform.providerStatus('python#refactor')
    assert.equal(status.healthy, true, JSON.stringify(status.lastError))
    assert.deepEqual(status.effectiveFeatures, [{ id: 'codeActions', version: 1 }])
    const action = actions.value[0]
    assert.ok(action, `expected Extract Variable action, got ${JSON.stringify(actions.value)}`)
    assert.equal(action.title, 'Extract variable')
    assert.equal(action.kind, 'refactor.extract')
    assert.equal(action.providerId, 'python#refactor')
    assert.equal(action.command, undefined, 'local action is a complete edit, not a command')
    assert.equal(action.data, undefined, 'local action does not need codeAction/resolve')
    assert.deepEqual(action.edit.changes.map((change) => change.uri), ['main.py'])
    assert.equal(action.edit.changes[0].edits.length, 2)

    // 2) 真实 WorkspaceEditGateway 写盘 + 读回，验证磁盘源码确实改变。
    const applied = await gateway.apply(action.edit)
    assert.equal(applied.ok, true, JSON.stringify(applied))
    const after = await readFile(join(root, 'main.py'), 'utf8')
    assert.equal(
      after,
      [
        'def compute(a, b):',
        '    return a * 10 + b',
        '',
        '',
        'extracted = compute(2, 3)',
        'result = extracted + 1',
        'print(result)',
        '',
      ].join('\n'),
    )
    assert.equal(applied.preview.ok, true)
    t.diagnostic(`after:\n${after}`)

    // 若本机有 Python，执行改前/改后文件确认语义等价（同一 stdout）。
    const python = await python3Of()
    if (python === undefined) {
      t.diagnostic('no python3 available: skipped post-edit execution check')
    } else {
      // main.py 此时已是改后源码；把改前原文写到 before.py，分别执行并比较 stdout。
      await writeFile(join(root, 'before.py'), FIXTURE)
      const baseline = spawnSync(python, [join(root, 'before.py')], { encoding: 'utf8' })
      const afterRun = spawnSync(python, [join(root, 'main.py')], { encoding: 'utf8' })
      assert.equal(baseline.status, 0, baseline.stderr)
      assert.equal(afterRun.status, 0, afterRun.stderr)
      assert.equal(afterRun.stdout, baseline.stdout)
      assert.equal(afterRun.stdout.trim(), '24')
    }

    // 3) 复用同一 LSP 会话（didChange 全量同步新文本），不重复起进程。
    const secondSource = 'values = [x * 2 for x in items]\n'
    const second = await request(rangeOfNeedle(secondSource, '[x * 2 for x in items]'), {
      uri: 'main.py',
      text: secondSource,
      only: ['refactor'],
    })
    assert.equal(second.ok, true, JSON.stringify(second.ok ? {} : second.failure))
    assert.equal(second.value[0]?.title, 'Extract variable')
    assert.equal(second.value[0]?.edit.changes[0].edits[0].newText, 'extracted = [x * 2 for x in items]\n')
    assert.equal(execution.starts.length, 1, 'session is reused across requests; didChange updates text')

    // 4) 未保存的 overlay 文本优先于磁盘旧内容：选中的是 overlay 里的 compute(2, 3)。
    const draftOverlay = 'result = compute(2, 3) + 1\n'
    const draft = await request(rangeOfNeedle(draftOverlay, 'compute(2, 3)'), {
      uri: 'draft.py',
      text: draftOverlay,
      only: ['refactor'],
    })
    assert.equal(draft.ok, true, JSON.stringify(draft.ok ? {} : draft.failure))
    const draftAction = draft.value[0]
    assert.ok(draftAction)
    const draftAfter = applyTextEdits(draftOverlay, draftAction.edit.changes[0].edits)
    assert.equal(draftAfter, 'extracted = compute(2, 3)\nresult = extracted + 1\n')
    // 磁盘旧内容未被这次请求修改（真实保存由编辑器在 apply 成功后进行）。
    assert.equal(await readFile(join(root, 'draft.py'), 'utf8'), 'result = compute(1, 1)\n')

    // 5) only 过滤：quickfix / source.organizeImports 不返回本地 refactor 动作。
    for (const only of [['quickfix'], ['source'], ['source.organizeImports']]) {
      const filtered = await request(rangeOfNeedle(FIXTURE, 'compute(2, 3)'), { only })
      assert.equal(filtered.ok, true, JSON.stringify(filtered.ok ? {} : filtered.failure))
      assert.deepEqual(filtered.value, [], `only=${JSON.stringify(only)} must not return Extract variable`)
    }
    const unfiltered = await request(rangeOfNeedle(FIXTURE, 'compute(2, 3)'))
    assert.equal(unfiltered.ok, true, JSON.stringify(unfiltered.ok ? {} : unfiltered.failure))
    assert.equal(unfiltered.value.length, 1, 'no only filter returns the full edit action')

    // 6) 没有安全动作的位置返回如实空数组（且不是 provider 失败）。
    const empty = await request(rangeOfNeedle('values = [x * 2 for x in items]\n', 'x * 2'), {
      uri: 'main.py',
      text: 'values = [x * 2 for x in items]\n',
      only: ['refactor'],
    })
    assert.equal(empty.ok, true, JSON.stringify(empty.ok ? {} : empty.failure))
    assert.deepEqual(empty.value, [])

    // 7) dispose 后真实进程退出，无残留会话。
    await engine.disposeAll()
    assert.equal(engine.sessionStatus('python#refactor'), undefined)
  } finally {
    await engine.disposeAll()
  }
})
