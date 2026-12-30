/**
 * Python 知识 provider（W6）测试。
 *
 * 覆盖：descriptor 元数据 / packId、官方文档条目的来源与时间戳、query 关键词过滤与 limit、
 * 上下文解析（模块 docstring 首段、顶层 def / async def / class 与 0-based 行范围）、
 * position 命中优先级、缺失 workspace / uri / 文件与读取异常的安静降级。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { createPythonKnowledgeProvider } = await import('../lib/knowledge.js')

const NOW = 1_700_000_000_000
const ISO = new Date(NOW).toISOString()

function makeCtx(providerId = 'python#knowledge', logs = []) {
  return {
    root: '/workspace',
    languageId: 'python',
    providerId,
    signal: new AbortController().signal,
    log(level, message) {
      logs.push({ level, message })
    },
  }
}

/**
 * 只实现 readFile 行为的内存 workspace（其余方法满足端口形状）。
 *
 * `byRoot` 给出时按 `readFile(uri, root)` 选择根下的文件；记录 reads / roots 便于
 * 断言多根工作区把请求 root 传到端口。
 */
function memoryWorkspace(files, { byRoot } = {}) {
  const reads = []
  const roots = []
  return {
    reads,
    roots,
    port: {
      async list() {
        return []
      },
      async readFile(uri, root) {
        reads.push(uri)
        roots.push(root)
        return byRoot !== undefined ? byRoot[root]?.[uri] : files[uri]
      },
      async exists(uri, root) {
        return byRoot !== undefined ? uri in (byRoot[root] ?? {}) : uri in files
      },
      async search() {
        return []
      },
    },
  }
}

const SAMPLE_LINES = [
  '#!/usr/bin/env python3',
  '"""Module summary line one',
  'continues on line two.',
  '',
  'Second paragraph ignored.',
  '"""',
  'import os',
  '',
  'def greet(name):',
  '    """Say hello."""',
  '    return f"hello {name}"',
  '',
  '@decorator',
  'class Greeter:',
  '    def hello(self):',
  '        return "hi"',
  '',
  'async def main():',
  '    return 1',
  '',
  'value = 42',
]
const SAMPLE = SAMPLE_LINES.join('\n')

test('createPythonKnowledgeProvider exposes the Python knowledge descriptor', () => {
  const provider = createPythonKnowledgeProvider()
  assert.equal(provider.id, 'python#knowledge')
  assert.equal(provider.role, 'knowledge')
  assert.equal(provider.name, 'Python knowledge')
  assert.equal(provider.scope, 'language')
  assert.deepEqual(provider.languages, ['python'])
  assert.deepEqual(provider.capabilities, ['docs', 'context'])
  assert.equal(typeof provider.docs, 'function')
  assert.equal(typeof provider.context, 'function')
  assert.equal(createPythonKnowledgeProvider({ packId: 'pack-x' }).id, 'pack-x#knowledge')
  assert.throws(() => createPythonKnowledgeProvider({ packId: 'bad#id' }), /#/)
})

test('docs returns official-doc entries with external sources, timestamps and query filtering', async () => {
  const logs = []
  const provider = createPythonKnowledgeProvider({ now: () => NOW })
  const ctx = makeCtx(provider.id, logs)
  const all = await provider.docs({ root: '/w', languageId: 'python' }, ctx)
  assert.equal(all.length, 12)
  for (const item of all) {
    assert.equal(item.providerId, 'python#knowledge')
    assert.equal(item.languageId, 'python')
    assert.equal(item.scope, 'python')
    assert.equal(item.kind, 'doc')
    assert.equal(item.timestamp, ISO)
    assert.equal(item.source.kind, 'external')
    assert.match(item.source.url, /^https:\/\/docs\.python\.org\/3\//)
    assert.ok(item.title.length > 0)
    assert.ok(item.content.length > 0)
  }
  assert.equal(new Set(all.map((item) => item.title)).size, all.length)
  assert.equal(new Set(all.map((item) => item.source.url)).size, all.length)

  // 单关键词（中 / 英）
  const chinese = await provider.docs({ root: '/w', languageId: 'python', query: '调试' }, ctx)
  assert.deepEqual(chinese.map((item) => item.source.url), ['https://docs.python.org/3/library/pdb.html'])
  const pdb = await provider.docs({ root: '/w', languageId: 'python', query: 'pdb' }, ctx)
  assert.deepEqual(pdb.map((item) => item.source.url), ['https://docs.python.org/3/library/pdb.html'])
  const stdlib = await provider.docs({ root: '/w', languageId: 'python', query: 'standard library' }, ctx)
  assert.deepEqual(stdlib.map((item) => item.source.url), [
    'https://docs.python.org/3/library/index.html',
  ])
  // 多词按 AND 过滤
  const multi = await provider.docs({ root: '/w', languageId: 'python', query: 'python 调试' }, ctx)
  assert.equal(multi.length, 1)
  assert.equal(multi[0].source.url, 'https://docs.python.org/3/library/pdb.html')
  assert.deepEqual(
    await provider.docs({ root: '/w', languageId: 'python', query: 'pdb 标准库参考' }, ctx),
    [],
  )
  assert.deepEqual(
    await provider.docs({ root: '/w', languageId: 'python', query: 'no-such-topic-xyz' }, ctx),
    [],
  )

  // limit
  assert.equal((await provider.docs({ root: '/w', languageId: 'python', limit: 3 }, ctx)).length, 3)
  assert.deepEqual(await provider.docs({ root: '/w', languageId: 'python', limit: 0 }, ctx), [])
  assert.equal((await provider.docs({ root: '/w', languageId: 'python', limit: 100 }, ctx)).length, 12)
  // 语言不匹配时不返回内容
  assert.deepEqual(await provider.docs({ root: '/w', languageId: 'other' }, ctx), [])
  assert.ok(logs.some((line) => line.level === 'debug' && line.message.includes('docs:')))

  const epoch = createPythonKnowledgeProvider({ now: () => 0 })
  const epochEntries = await epoch.docs({ root: '/w', languageId: 'python', limit: 1 }, ctx)
  assert.equal(epochEntries[0].timestamp, '1970-01-01T00:00:00.000Z')
})

test('context parses module docstring and top-level defs/classes with 0-based ranges', async () => {
  const workspace = memoryWorkspace({ 'src/sample.py': SAMPLE })
  const logs = []
  const provider = createPythonKnowledgeProvider({ now: () => NOW, workspace: workspace.port })
  const ctx = makeCtx(provider.id, logs)
  const entries = await provider.context(
    { root: '/w', languageId: 'python', uri: 'src/sample.py' },
    ctx,
  )
  assert.deepEqual(
    entries.map((item) => item.title),
    ['module docstring', 'def greet', 'class Greeter', 'async def main'],
  )
  for (const item of entries) {
    assert.equal(item.providerId, 'python#knowledge')
    assert.equal(item.source.kind, 'file')
    assert.equal(item.source.uri, 'src/sample.py')
    assert.equal(item.languageId, 'python')
    assert.equal(item.scope, 'python')
    assert.equal(item.kind, 'context')
    assert.equal(item.uri, 'src/sample.py')
    assert.equal(item.timestamp, ISO)
  }
  const [moduleEntry, greet, greeter, main] = entries
  assert.equal(moduleEntry.content, 'Module summary line one continues on line two.')
  assert.deepEqual(moduleEntry.range, {
    start: { line: 1, character: 0 },
    end: { line: 5, character: 3 },
  })
  assert.equal(greet.content, 'def greet(name):')
  assert.deepEqual(greet.range, {
    start: { line: 8, character: 0 },
    end: { line: 10, character: SAMPLE_LINES[10].length },
  })
  assert.equal(greeter.content, 'class Greeter:')
  assert.deepEqual(greeter.range, {
    start: { line: 13, character: 0 },
    end: { line: 15, character: SAMPLE_LINES[15].length },
  })
  assert.equal(main.title, 'async def main')
  assert.equal(main.content, 'async def main():')
  assert.deepEqual(main.range, {
    start: { line: 17, character: 0 },
    end: { line: 18, character: SAMPLE_LINES[18].length },
  })
  assert.deepEqual(workspace.reads, ['src/sample.py'])
  assert.deepEqual(workspace.roots, ['/workspace'], 'readFile receives ctx.root')
  assert.ok(logs.some((line) => line.level === 'debug' && line.message.includes('context:')))
})

test('multi-root context: reads the same URI from ctx.root (falling back to request.root)', async () => {
  const byRoot = {
    '/ws/a': { 'src/x.py': '"""Alpha module."""\n\ndef alpha():\n    return 1\n' },
    '/ws/b': { 'src/x.py': '"""Beta module."""\n\ndef beta():\n    return 2\n' },
  }
  const workspace = memoryWorkspace({}, { byRoot })
  const provider = createPythonKnowledgeProvider({ now: () => NOW, workspace: workspace.port })
  const ctxA = { ...makeCtx(provider.id), root: '/ws/a' }
  const ctxB = { ...makeCtx(provider.id), root: '/ws/b' }
  const a = await provider.context(
    { root: '/ws/a', languageId: 'python', uri: 'src/x.py' },
    ctxA,
  )
  const b = await provider.context(
    { root: '/ws/b', languageId: 'python', uri: 'src/x.py' },
    ctxB,
  )
  assert.deepEqual(a.map((entry) => entry.title), ['module docstring', 'def alpha'])
  assert.equal(a[0].content, 'Alpha module.')
  assert.deepEqual(b.map((entry) => entry.title), ['module docstring', 'def beta'])
  assert.equal(b[0].content, 'Beta module.')
  assert.deepEqual(workspace.roots, ['/ws/a', '/ws/b'])
  assert.deepEqual(workspace.reads, ['src/x.py', 'src/x.py'])

  // ctx.root 缺失 / 空串时退回 request.root（旧直接调用 / 最小上下文兼容）。
  const fallback = await provider.context(
    { root: '/ws/a', languageId: 'python', uri: 'src/x.py' },
    { ...ctxA, root: '' },
  )
  assert.equal(fallback[0].content, 'Alpha module.')
  assert.equal(workspace.roots.at(-1), '/ws/a')
})

test('context orders the position hit first, then the module entry, then the rest', async () => {
  const workspace = memoryWorkspace({ 'src/sample.py': SAMPLE })
  const provider = createPythonKnowledgeProvider({ now: () => NOW, workspace: workspace.port })
  const ctx = makeCtx(provider.id)
  const request = { root: '/w', languageId: 'python', uri: 'src/sample.py' }

  const inClass = await provider.context(
    { ...request, position: { line: 14, character: 8 } },
    ctx,
  )
  assert.deepEqual(
    inClass.map((item) => item.title),
    ['class Greeter', 'module docstring', 'def greet', 'async def main'],
  )
  const inFunction = await provider.context(
    { ...request, position: { line: 9, character: 4 } },
    ctx,
  )
  assert.deepEqual(
    inFunction.map((item) => item.title),
    ['def greet', 'module docstring', 'class Greeter', 'async def main'],
  )
  // 位置在模块 docstring 内：没有 def/class 命中，模块条目仍在最前
  const inDocstring = await provider.context(
    { ...request, position: { line: 2, character: 0 } },
    ctx,
  )
  assert.deepEqual(
    inDocstring.map((item) => item.title),
    ['module docstring', 'def greet', 'class Greeter', 'async def main'],
  )
  const inTopLevelCode = await provider.context(
    { ...request, position: { line: 20, character: 2 } },
    ctx,
  )
  assert.deepEqual(
    inTopLevelCode.map((item) => item.title),
    ['module docstring', 'def greet', 'class Greeter', 'async def main'],
  )
  const limited = await provider.context(
    { ...request, position: { line: 14, character: 8 }, limit: 2 },
    ctx,
  )
  assert.deepEqual(limited.map((item) => item.title), ['class Greeter', 'module docstring'])
  const limitedNoPosition = await provider.context({ ...request, limit: 1 }, ctx)
  assert.deepEqual(limitedNoPosition.map((item) => item.title), ['module docstring'])
  assert.deepEqual(await provider.context({ ...request, limit: 0 }, ctx), [])
})

test('context quietly degrades for missing workspace, missing uri/file and read errors', async () => {
  const ctx = makeCtx()
  const noWorkspace = createPythonKnowledgeProvider({ now: () => NOW })
  assert.deepEqual(
    await noWorkspace.context({ root: '/w', languageId: 'python', uri: 'src/sample.py' }, ctx),
    [],
  )

  const workspace = memoryWorkspace({ 'src/sample.py': SAMPLE })
  const provider = createPythonKnowledgeProvider({ now: () => NOW, workspace: workspace.port })
  assert.deepEqual(
    await provider.context({ root: '/w', languageId: 'python', uri: 'src/missing.py' }, ctx),
    [],
  )
  assert.deepEqual(await provider.context({ root: '/w', languageId: 'python' }, ctx), [])
  assert.deepEqual(
    await provider.context({ root: '/w', languageId: 'other', uri: 'src/sample.py' }, ctx),
    [],
  )

  const logs = []
  const failingWorkspace = {
    async list() {
      return []
    },
    async readFile() {
      throw new Error('denied')
    },
    async exists() {
      return true
    },
    async search() {
      return []
    },
  }
  const failing = createPythonKnowledgeProvider({ now: () => NOW, workspace: failingWorkspace })
  assert.deepEqual(
    await failing.context(
      { root: '/w', languageId: 'python', uri: 'src/sample.py' },
      makeCtx('python#knowledge', logs),
    ),
    [],
  )
  assert.ok(logs.some((line) => line.level === 'warn' && line.message.includes('denied')))
})

test('context ignores top-level-looking lines inside triple-quoted strings and handles missing docstrings', async () => {
  const tricky = [
    'def outer():',
    '    text = """',
    'def fake():',
    '    pass',
    '"""',
    '    return text',
    '',
    'def after():',
    '    pass',
  ].join('\n')
  const workspace = memoryWorkspace({ 'src/tricky.py': tricky })
  const provider = createPythonKnowledgeProvider({ now: () => NOW, workspace: workspace.port })
  const ctx = makeCtx(provider.id)
  const trickyEntries = await provider.context(
    { root: '/w', languageId: 'python', uri: 'src/tricky.py' },
    ctx,
  )
  assert.deepEqual(
    trickyEntries.map((item) => item.title),
    ['def outer', 'def after'],
  )
  assert.deepEqual(trickyEntries[0].range, {
    start: { line: 0, character: 0 },
    end: { line: 5, character: '    return text'.length },
  })
  assert.deepEqual(trickyEntries[1].range, {
    start: { line: 7, character: 0 },
    end: { line: 8, character: '    pass'.length },
  })

  const noDoc = ['import os', '', 'def run():', '    return 1'].join('\n')
  const singleDocLines = ["'''Single line summary.'''", 'def run():', '    return 1']
  const singleDoc = singleDocLines.join('\n')
  const emptyDoc = ['"""   """', 'def run():', '    return 1'].join('\n')
  const workspace2 = memoryWorkspace({
    'src/nodoc.py': noDoc,
    'src/single.py': singleDoc,
    'src/emptydoc.py': emptyDoc,
  })
  const provider2 = createPythonKnowledgeProvider({ now: () => NOW, workspace: workspace2.port })

  const noDocEntries = await provider2.context(
    { root: '/w', languageId: 'python', uri: 'src/nodoc.py' },
    ctx,
  )
  assert.deepEqual(noDocEntries.map((item) => item.title), ['def run'])
  assert.equal(noDocEntries[0].range.start.line, 2)

  const singleEntries = await provider2.context(
    { root: '/w', languageId: 'python', uri: 'src/single.py' },
    ctx,
  )
  assert.deepEqual(singleEntries.map((item) => item.title), ['module docstring', 'def run'])
  assert.equal(singleEntries[0].content, 'Single line summary.')
  assert.deepEqual(singleEntries[0].range, {
    start: { line: 0, character: 0 },
    end: { line: 0, character: singleDocLines[0].length },
  })

  const emptyEntries = await provider2.context(
    { root: '/w', languageId: 'python', uri: 'src/emptydoc.py' },
    ctx,
  )
  assert.deepEqual(emptyEntries.map((item) => item.title), ['def run'])
})

test('context supports multi-line signatures and nested methods stay inside the class range', async () => {
  const source = [
    'def multi(',
    '    first,',
    '    second,',
    '):',
    '    return first',
    '',
    'class Box:',
    '    def method(self):',
    '        return 1',
    '',
    'tail = 1',
  ].join('\n')
  const workspace = memoryWorkspace({ 'src/forms.py': source })
  const provider = createPythonKnowledgeProvider({ now: () => NOW, workspace: workspace.port })
  const entries = await provider.context(
    { root: '/w', languageId: 'python', uri: 'src/forms.py' },
    makeCtx(provider.id),
  )
  assert.deepEqual(entries.map((item) => item.title), ['def multi', 'class Box'])
  assert.equal(entries[0].content, 'def multi(')
  assert.deepEqual(entries[0].range, {
    start: { line: 0, character: 0 },
    end: { line: 4, character: '    return first'.length },
  })
  assert.deepEqual(entries[1].range, {
    start: { line: 6, character: 0 },
    end: { line: 8, character: '        return 1'.length },
  })
})
