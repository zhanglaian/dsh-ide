// 文件名搜索的**索引与排序** —— 这是用户实拍里"搜出来的东西不对 + 很慢"的根因层。
//
// 旧实现每次按键都重跑一遍"边遍历边匹配"的有界 BFS（每目录一次 Remote 调用），
// 所以又慢、顺序又是遍历顺序。现在拆成两半，分别钉住：
//
//   ① `scanWorkspace`（索引构建）：只遍历一次；忽略目录既不下钻也不进索引；
//      根目录失败要抛、其余目录失败只计数；目录数/条目数上限要标 truncated；
//      取消要立刻停。
//   ② `rankCandidates`（内存过滤）：精确 > 前缀 > 词头 > 子串 > 子序列；
//      目录/隐藏项/深层/长名字靠后；命中总数要能告诉 UI "只显示前 N 个"。
//
// 遍历测试把 `list` 换成假目录树，所以不需要宿主、不需要浏览器。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()
const { isIgnoredDirectory, matchName, normalizeNeedle, rankCandidates, rankEntry } = await import(
  '../../.scratch/client/client/tree/search-rank.js'
)
const { IGNORED_DIRECTORIES } = await import('../../.scratch/client/client/tree/search-rank.js')
const { WORKSPACE_SKIP_DIRS_DEFAULT } = await import('@zhangzhian/dsh-ide-shared/search')
const { scanWorkspace, DEFAULT_INDEX_SCAN } = await import('../../.scratch/client/client/tree/name-index.js')

/**
 * 造一棵假目录树，返回注入用的 `list`。
 *
 * @param tree - `{ '目录路径': [条目名或 {name,type}] }`。
 * @returns `{ list, visited }`。
 */
function fakeTree(tree) {
  const visited = []
  const list = async (_sessionId, path) => {
    visited.push(path)
    const entries = tree[path]
    if (entries === undefined) throw new Error(`没有这个目录：${path}`)
    return {
      path,
      root: '/repo',
      truncated: false,
      entries: entries.map((entry) => (typeof entry === 'string' ? { name: entry, type: 'file' } : entry)),
    }
  }
  return { list, visited }
}

const dir = (name) => ({ name, type: 'directory' })

/**
 * 跑一次完整索引扫描。
 *
 * @param tree - 假目录树。
 * @param overrides - 覆盖扫描选项。
 * @returns 批次、访问过的目录、全部条目。
 */
async function scan(tree, overrides = {}) {
  const { list, visited } = fakeTree(tree)
  const controller = new AbortController()
  const batches = []
  for await (const batch of scanWorkspace('s1', '/repo', {
    ...DEFAULT_INDEX_SCAN,
    ...overrides,
    ...(overrides.signal === undefined ? { signal: controller.signal } : {}),
    list,
  })) {
    batches.push(batch)
  }
  return { batches, visited, entries: batches.flatMap((batch) => batch.entries) }
}

// ─────────────────────────── 索引构建 ───────────────────────────

test('★ 索引只遍历一次：忽略目录既不下钻、也不进索引', async () => {
  const { entries, visited, batches } = await scan({
    '': [dir('node_modules'), dir('docs'), 'dev.patch.yml'],
    docs: ['deep.md'],
    node_modules: ['debug.js'],
  })
  const paths = entries.map((entry) => entry.path)
  assert.deepEqual(paths, ['docs', 'dev.patch.yml', 'docs/deep.md'])
  assert.ok(!visited.includes('node_modules'), '忽略目录被下钻了')
  assert.deepEqual(visited, ['', 'docs'])
  assert.equal(batches.at(-1)?.done, true)
  assert.equal(batches.at(-1)?.truncated, false)
})

test('★ 根目录读失败要抛（整个索引没有意义），其余目录失败只计数', async () => {
  await assert.rejects(
    () => scan({}),
    /没有这个目录/,
    '根目录失败没有抛出去',
  )
  const { entries, batches } = await scan({ '': ['readme.md', dir('docs')] })
  const last = batches.at(-1)
  assert.equal(last?.failedDirs, 1)
  // 同一层里目录排在文件前（`treeEntries` 的顺序）。
  assert.deepEqual(
    entries.map((entry) => entry.path),
    ['docs', 'readme.md'],
  )
})

test('★ 目录数上限：停下并标 truncated', async () => {
  const { entries, batches } = await scan(
    { '': ['a.ts', dir('one'), dir('two'), dir('three')], one: ['readme.md'], two: ['readme.md'], three: ['readme.md'] },
    { maxDirs: 1 },
  )
  // 同一层里 `treeEntries` 把目录排在文件前（和文件树的顺序一致）。
  assert.deepEqual(
    entries.map((entry) => entry.path),
    ['one', 'three', 'two', 'a.ts'],
    'maxDirs=1 时只该扫根目录',
  )
  assert.equal(batches.at(-1)?.truncated, true)
  assert.equal(batches.at(-1)?.done, true)
})

test('★ 条目数上限：只收前 N 个并标 truncated', async () => {
  const names = Array.from({ length: 10 }, (_, index) => `f${String(index)}.ts`)
  const { entries, batches } = await scan({ '': names }, { maxEntries: 3 })
  assert.deepEqual(
    entries.map((entry) => entry.path),
    ['f0.ts', 'f1.ts', 'f2.ts'],
  )
  assert.equal(batches.at(-1)?.truncated, true)
})

test('★ 取消后立刻停：不再访问新目录', async () => {
  const controller = new AbortController()
  controller.abort()
  const { entries, visited } = await scan(
    { '': ['a.ts', dir('docs')], docs: ['readme.md'] },
    { signal: controller.signal },
  )
  assert.deepEqual(entries, [])
  assert.deepEqual(visited, [])
})

// ─────────────────────────── 匹配分档 ───────────────────────────

test('★ 命中分档：精确 > 前缀 > 词头 > 子串', () => {
  const exact = matchName('read', 'read')
  const prefix = matchName('README.md', 'read')
  const boundary = matchName('my-read.md', 'read')
  const camel = matchName('someRead.md', 'read')
  const substring = matchName('thread.md', 'read')

  assert.equal(exact.kind, 'exact')
  assert.equal(prefix.kind, 'prefix')
  assert.equal(boundary.kind, 'boundary')
  assert.equal(camel.kind, 'boundary', '驼峰边界没认出来')
  assert.equal(substring.kind, 'substring')
  assert.ok(exact.score > prefix.score)
  assert.ok(prefix.score > boundary.score)
  assert.ok(boundary.score > substring.score)
})

test('★ 命中区间就是高亮区间：子串是单段，子序列是多段', () => {
  assert.deepEqual(matchName('README.md', 'README').ranges, [{ start: 0, end: 6 }])
  assert.deepEqual(matchName('my-read.md', 'read').ranges, [{ start: 3, end: 7 }])
  const fuzzy = matchName('README.md', 'rdme')
  assert.equal(fuzzy.kind, 'subsequence')
  assert.deepEqual(fuzzy.ranges, [
    { start: 0, end: 1 },
    { start: 3, end: 6 },
  ])
})

test('★ 2 个字符不做子序列模糊（否则半个仓库都算命中）', () => {
  assert.equal(matchName('README.md', 'rm'), undefined)
  assert.equal(matchName('README.md', 'rdm').kind, 'subsequence')
  assert.ok(matchName('README.md', 'rdm').score < matchName('README.md', 'read').score)
})

test('★ 空关键词/空名字不算命中', () => {
  assert.equal(matchName('a.md', ''), undefined)
  assert.equal(matchName('', 'a'), undefined)
  assert.equal(normalizeNeedle('  ReadMe  '), 'readme')
})

// ─────────────────────────── 排序惩罚 ───────────────────────────

test('★ 同档位时文件排在目录前；隐藏项靠后（打 "." 时不罚）', () => {
  const file = rankEntry({ name: 'docs', kind: 'file', depth: 1 }, 'docs')
  const folder = rankEntry({ name: 'docs', kind: 'directory', depth: 1 }, 'docs')
  assert.ok(file.rank > folder.rank, '目录没有比文件靠后')

  const hidden = rankEntry({ name: '.DS_Store', kind: 'file', depth: 1 }, 'd')
  const shown = rankEntry({ name: 'dev.patch.yml', kind: 'file', depth: 1 }, 'd')
  assert.ok(shown.rank > hidden.rank, '隐藏项排到前面了')

  assert.ok(rankEntry({ name: '.env', kind: 'file', depth: 1 }, '.env') !== undefined)
  assert.equal(rankEntry({ name: 'env', kind: 'file', depth: 1 }, '.env'), undefined)
})

test('★ 浅层、短名字优先', () => {
  const shallow = rankEntry({ name: 'read.ts', kind: 'file', depth: 1 }, 'read')
  const deep = rankEntry({ name: 'read.ts', kind: 'file', depth: 6 }, 'read')
  assert.ok(shallow.rank > deep.rank)

  const short = rankEntry({ name: 'read.ts', kind: 'file', depth: 1 }, 'read')
  const long = rankEntry({ name: 'read-very-long-file-name.ts', kind: 'file', depth: 1 }, 'read')
  assert.ok(short.rank > long.rank)
})

test('★ 忽略目录清单是共享的（遍历与命中判断不能漂成两份）', () => {
  assert.equal(isIgnoredDirectory('node_modules'), true)
  assert.equal(isIgnoredDirectory('.git'), true)
  assert.equal(isIgnoredDirectory('docs'), false)
})

test('★ 忽略目录清单 = shared 默认表 + 客户端自有条目，且老条目一个都不能少', () => {
  // 改动前的字面量：文件树搜索的行为基线。任何一条被取消忽略，用户就会在
  // 文件搜索结果里突然看到以前没有的东西 —— 这比"多跳几个构建目录"危险得多。
  const previous = [
    'node_modules',
    '.git',
    '.hg',
    '.svn',
    'dist',
    'build',
    'out',
    'target',
    '.next',
    '.nuxt',
    '.turbo',
    '.cache',
    '__pycache__',
    '.venv',
    'venv',
    '.mypy_cache',
    '.pytest_cache',
    'coverage',
    '.idea',
    '.vscode-test',
  ]
  for (const name of previous) {
    assert.equal(isIgnoredDirectory(name), true, `${name} 被取消了忽略`)
  }
  // 收敛到 shared 默认表后**新增**的跳过项：全是宿主全文查找早就在跳的构建 /
  // 工具缓存目录。逐个钉住，防止组合逻辑将来无意中多跳或漏跳。
  assert.deepEqual(
    [...IGNORED_DIRECTORIES].filter((name) => !previous.includes(name)).sort(),
    ['.dsh', '.gradle', '.output', '.pnpm-store'],
  )
  // 客户端在默认表之上的自有条目：文件树搜索另有取舍（.turbo / .vscode-test），
  // 外加两个 Python 缓存目录 —— 它们不在默认表里，但客户端一直跳。
  assert.deepEqual(
    [...IGNORED_DIRECTORIES].filter((name) => !WORKSPACE_SKIP_DIRS_DEFAULT.has(name)).sort(),
    ['.mypy_cache', '.pytest_cache', '.turbo', '.vscode-test'],
  )
  // 默认表每一条都进了客户端集合：漏一条就是两张表又开始漂。
  for (const name of WORKSPACE_SKIP_DIRS_DEFAULT) {
    assert.equal(IGNORED_DIRECTORIES.has(name), true, `${name} 没进客户端忽略清单`)
  }
})

// ─────────────────────────── 内存过滤（rankCandidates） ───────────────────────────

test('★ rankCandidates：前缀命中排第一，且返回命中总数', () => {
  const entries = [
    { path: 'thread.md', name: 'thread.md', kind: 'file', depth: 1 },
    { path: 'my-readme.md', name: 'my-readme.md', kind: 'file', depth: 1 },
    { path: 'README.md', name: 'README.md', kind: 'file', depth: 1 },
    { path: 'read', name: 'read', kind: 'file', depth: 1 },
    { path: 'docs', name: 'docs', kind: 'directory', depth: 1 },
  ]
  const { hits, total } = rankCandidates(entries, 'read', { maxHits: 10 })
  assert.equal(total, 4, '命中总数不对（docs 不该命中 read）')
  assert.deepEqual(
    hits.map((hit) => hit.path),
    ['read', 'README.md', 'my-readme.md', 'thread.md'],
  )
})

test('★ rankCandidates：maxHits 截断但 total 保留（UI 用它提示"只显示前 N 个"）', () => {
  const entries = Array.from({ length: 40 }, (_, index) => ({
    path: `readme-${String(index)}.md`,
    name: `readme-${String(index)}.md`,
    kind: 'file',
    depth: 1,
  }))
  const { hits, total } = rankCandidates(entries, 'readme', { maxHits: 3 })
  assert.equal(hits.length, 3)
  assert.equal(total, 40)
  assert.deepEqual(
    hits.map((hit) => hit.path),
    ['readme-0.md', 'readme-1.md', 'readme-2.md'],
  )
})

test('★ 索引 + 过滤 = 搜索结果（忽略目录不会出现在结果里）', async () => {
  const { entries } = await scan({
    '': [dir('node_modules'), dir('docs'), 'dev.patch.yml', '.DS_Store'],
    node_modules: ['debug.js'],
    docs: ['readme-deep.md'],
  })
  const { hits } = rankCandidates(entries, 'd', { maxHits: 10 })
  const paths = hits.map((hit) => hit.path)
  assert.ok(!paths.some((path) => path === 'node_modules' || path.startsWith('node_modules/')), `忽略目录混进结果：${paths.join(',')}`)
  assert.equal(paths[0], 'dev.patch.yml', '前缀命中没有排第一')
  assert.ok(paths.includes('.DS_Store'), '隐藏文件本身仍应可被搜到（只是排后）')
})

test('★ 每次扫描都从根重建，条目不会重复（重复重建 = 每个文件出现 2~3 次）', async () => {
  const tree = {
    '': [dir('docs'), 'README.md'],
    docs: ['deep.md'],
  }
  const first = await scan(tree)
  const second = await scan(tree)
  for (const run of [first, second]) {
    const paths = run.entries.map((entry) => entry.path)
    assert.equal(new Set(paths).size, paths.length, `索引里出现重复路径：${paths.join(',')}`)
    assert.deepEqual(paths, ['docs', 'README.md', 'docs/deep.md'])
  }
})

test('★ 空关键词不返回任何命中（UI 显示文件树）', () => {
  const { hits, total } = rankCandidates([{ path: 'a.ts', name: 'a.ts', kind: 'file', depth: 1 }], '   ', { maxHits: 10 })
  assert.deepEqual(hits, [])
  assert.equal(total, 0)
})
