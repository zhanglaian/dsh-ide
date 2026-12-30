// 共享匹配内核（`shared/src/search/match.ts`）的回归。
//
// 两块，各自钉住一件不能坏的事：
//
//   ① **五档语义**：exact / prefix / boundary（连续边界 + 驼峰首字母两种形态）/
//      substring / subsequence；子序列 3 字符门槛；高亮区间相邻合并；0..100 归一。
//   ② **行为冻结差分**：把提炼前 `tree/search-rank.ts` 的 matchName 原样冻结成
//      下面的 `legacyMatchName` 金标准，用同一批输入逐条比对。文件搜索调用的是
//      共享的 `matchName`，所以这条差分就是「提炼没有改变文件搜索任何结果」的证明。
//
// 驼峰首字母（`OS` → `OrderService`）是 `matchText` 才有的 boundary 第二形态，
// 文件搜索不用它（`matchName` 没有），差分里会明确覆盖这一点。
import assert from 'node:assert/strict'
import test from 'node:test'

const {
  KIND_SCORE,
  isBoundaryAt,
  matchHumpInitials,
  matchName,
  matchText,
  mergePositions,
  scoreToHundred,
  subsequencePositions,
} = await import('../lib/search/index.js')

// ─────────────────────── 冻结的旧实现（差分金标准） ───────────────────────

/** 提炼前 `search-rank.ts` 的 KIND_SCORE，逐字保留。 */
const LEGACY_KIND_SCORE = Object.freeze({
  exact: 1000,
  prefix: 820,
  boundary: 660,
  substring: 500,
  subsequence: 300,
})

/**
 * 提炼前 `isBoundaryAt` 的逐字副本。
 * @param {string} name - 原串。
 * @param {number} index - 位置。
 * @returns {boolean} 是否词头。
 */
function legacyIsBoundaryAt(name, index) {
  if (index === 0) return true
  const previous = name[index - 1]
  const current = name[index]
  if (previous === undefined || current === undefined) return false
  if (!/[A-Za-z0-9]/u.test(previous)) return true
  return /[A-Z]/u.test(current) && /[a-z]/u.test(previous)
}

/**
 * 提炼前 `subsequencePositions` 的逐字副本。
 * @param {string} lowerName - 小写文本。
 * @param {string} needle - 小写关键词。
 * @returns {number[] | undefined} 位置或 undefined。
 */
function legacySubsequencePositions(lowerName, needle) {
  const positions = []
  let from = 0
  for (const character of needle) {
    const found = lowerName.indexOf(character, from)
    if (found === -1) return undefined
    positions.push(found)
    from = found + 1
  }
  return positions
}

/**
 * 提炼前 `mergePositions` 的逐字副本。
 * @param {readonly number[]} positions - 递增位置。
 * @returns {{start: number, end: number}[]} 合并后的区间。
 */
function legacyMergePositions(positions) {
  const ranges = []
  for (const position of positions) {
    const last = ranges[ranges.length - 1]
    if (last !== undefined && position === last.end) {
      ranges[ranges.length - 1] = { start: last.start, end: position + 1 }
    } else {
      ranges.push({ start: position, end: position + 1 })
    }
  }
  return ranges
}

/**
 * 提炼前 `matchName` 的逐字副本 —— 差分基准。
 * @param {string} name - 文件名。
 * @param {string} needle - 关键词。
 * @returns {object | undefined} 命中或 undefined。
 */
function legacyMatchName(name, needle) {
  const key = needle.toLowerCase()
  if (key === '' || name === '') return undefined
  const lowerName = name.toLowerCase()
  const index = lowerName.indexOf(key)
  if (index !== -1) {
    let kind
    if (lowerName === key) kind = 'exact'
    else if (index === 0) kind = 'prefix'
    else if (legacyIsBoundaryAt(name, index)) kind = 'boundary'
    else kind = 'substring'
    return { kind, score: LEGACY_KIND_SCORE[kind], ranges: [{ start: index, end: index + key.length }] }
  }
  if (key.length < 3) return undefined
  const positions = legacySubsequencePositions(lowerName, key)
  if (positions === undefined) return undefined
  const ranges = legacyMergePositions(positions)
  const first = ranges[0]
  const last = ranges[ranges.length - 1]
  const span = first === undefined || last === undefined ? key.length : last.end - first.start
  const gaps = Math.max(0, span - key.length)
  return { kind: 'subsequence', score: LEGACY_KIND_SCORE.subsequence - gaps * 6, ranges }
}

// 差分用的输入矩阵：覆盖大小写、分隔符、驼峰、扩展名、隐藏文件、非 ASCII、
// 空串、超长名字，以及 1/2/3+ 字符的查询（含 2 字符不该命中的场景）。
const NAMES = [
  'read',
  'README.md',
  'readme',
  'some-read.ts',
  'someRead.ts',
  'thread.md',
  'spread.ts',
  '.DS_Store',
  '.env',
  'dev.patch.yml',
  'OrderService.java',
  'order-service.ts',
  'orderservice',
  'A',
  'ab',
  'a-b',
  'a_b',
  'a.b',
  'fooBarBaz.ts',
  'FooBarBaz.ts',
  '__tests__',
  'node_modules',
  'Makefile',
  'MAIN.TS',
  'index.d.ts',
  'x'.repeat(120),
  'some.Read.md',
  '文档-Read.MD',
  'café.md',
  'r',
  'rd',
  'rdme',
  'readme.md.bak',
]

const QUERIES = [
  '',
  ' ',
  '  read  ',
  'r',
  'd',
  'rd',
  'rm',
  'os',
  'OS',
  'read',
  'Read',
  'README',
  'readme',
  'me',
  'md',
  'yml',
  '.env',
  '.',
  'ds',
  'DS',
  'patch',
  'dev',
  'order',
  'orderservice',
  'service',
  'odr',
  'rdm',
  'rdme',
  'fb',
  'fbb',
  '---',
  'a',
  'ab',
  'z',
  '不存在',
]

// ─────────────────────── 五档语义 ───────────────────────

test('★ 五档：exact / prefix / boundary / substring / subsequence，分数单调递减', () => {
  const exact = matchName('read', 'read')
  assert.equal(exact.kind, 'exact')
  assert.equal(exact.score, KIND_SCORE.exact)
  assert.deepEqual(exact.ranges, [{ start: 0, end: 4 }])

  const prefix = matchName('README.md', 'read')
  assert.equal(prefix.kind, 'prefix')
  assert.equal(prefix.score, KIND_SCORE.prefix)
  assert.deepEqual(prefix.ranges, [{ start: 0, end: 4 }])

  const boundarySeparator = matchName('some-read.ts', 'read')
  assert.equal(boundarySeparator.kind, 'boundary')
  assert.deepEqual(boundarySeparator.ranges, [{ start: 5, end: 9 }])

  const boundaryCamel = matchName('someRead.ts', 'read')
  assert.equal(boundaryCamel.kind, 'boundary')
  assert.deepEqual(boundaryCamel.ranges, [{ start: 4, end: 8 }])

  const substring = matchName('thread.md', 'read')
  assert.equal(substring.kind, 'substring')
  assert.deepEqual(substring.ranges, [{ start: 2, end: 6 }])

  const subsequence = matchName('README.md', 'rdme')
  assert.equal(subsequence.kind, 'subsequence')
  assert.deepEqual(subsequence.ranges, [{ start: 0, end: 1 }, { start: 3, end: 6 }])

  const scores = [exact, prefix, boundarySeparator, substring, subsequence].map((hit) => hit.score)
  for (let index = 1; index < scores.length; index += 1) {
    assert.ok(scores[index - 1] > scores[index], `第 ${index} 档分数没有严格递减：${scores.join(' > ')}`)
  }
})

test('★ boundary 的驼峰判断必须拿原串（someRead ≠ someread）', () => {
  assert.equal(matchName('someRead.ts', 'read').kind, 'boundary')
  assert.equal(matchName('someread.ts', 'read').kind, 'substring')
  assert.equal(matchName('some-read.ts', 'read').kind, 'boundary')
  assert.equal(isBoundaryAt('someRead', 4), true)
  assert.equal(isBoundaryAt('someread', 4), false)
  assert.equal(isBoundaryAt('someRead', 0), true)
})

// ─────────────────────── 驼峰首字母（matchText 的 boundary 第二形态） ───────────────────────

test('★ 驼峰首字母：OS → OrderService（显式实现，kind 仍是 boundary）', () => {
  const hit = matchText('OrderService', 'OS')
  assert.equal(hit.kind, 'boundary')
  // 高亮多段：O 与 S 各自在驼峰上，不能拼成一段。
  assert.deepEqual(hit.ranges, [{ start: 0, end: 1 }, { start: 5, end: 6 }])
  // 跨度 6 - 关键词 2 = 4 个断档，每档扣 6 分。
  assert.equal(hit.score, KIND_SCORE.boundary - 4 * 6)

  // 大小写不敏感；显式函数与 matchText 结果一致。
  assert.deepEqual(matchText('OrderService', 'os'), hit)
  assert.deepEqual(matchHumpInitials('OrderService', 'OS'), hit)

  // 三段缩写：FooServiceBar → FSB。
  const three = matchText('FooServiceBar', 'FSB')
  assert.equal(three.kind, 'boundary')
  assert.deepEqual(three.ranges, [{ start: 0, end: 1 }, { start: 3, end: 4 }, { start: 10, end: 11 }])

  // 首字母形态优先于普通子序列：MyFooBar 的 mfb 应算 boundary 而不是 subsequence。
  assert.equal(matchName('MyFooBar', 'mfb').kind, 'subsequence')
  assert.equal(matchText('MyFooBar', 'mfb').kind, 'boundary')
})

test('★ 驼峰首字母只属于 matchText：matchName 行为冻结（OS 仍不命中）', () => {
  assert.equal(matchName('OrderService', 'OS'), undefined)
  assert.equal(matchName('OrderService', 'os'), undefined)
  assert.equal(matchText('OrderService', 'OS').kind, 'boundary')
})

test('★ 连续驼峰与分隔符仍走原有 boundary 形态（matchText 不改变它们）', () => {
  const cases = [
    ['someRead.ts', 'read'],
    ['some-read.ts', 'read'],
    ['my-order-service.ts', 'order'],
  ]
  for (const [name, query] of cases) {
    assert.equal(matchText(name, query).kind, 'boundary', `${name} / ${query}`)
    assert.deepEqual(matchText(name, query), matchName(name, query), `${name} / ${query}`)
  }
})

// ─────────────────────── 子序列门槛 ───────────────────────

test('★ 子序列门槛：1、2 个字符不做子序列（旧的 rd / rm 仍不命中）', () => {
  // 连续命中不受门槛影响（1 个字符照样 prefix/substring）；门槛只针对「散落」。
  assert.equal(matchName('README.md', 'r').kind, 'prefix')
  for (const query of ['rd', 'rm', 'os', 'ae']) {
    assert.equal(matchName('README.md', query), undefined, `matchName 不该用 ${query} 命中了`)
  }
  // 驼峰首字母是显式档位，2 字符只在「每个字符都落在词头」时才命中；
  // 名字内部的散落字符依旧不命中，不能被当成子序列。
  assert.equal(matchText('README.md', 'rd'), undefined)
  assert.equal(matchText('thread.md', 'rd'), undefined)
  assert.equal(matchText('orderservice', 'os'), undefined)
  // 3 个字符才开放子序列，且 kind 是 subsequence（不是 boundary）。
  assert.equal(matchName('README.md', 'rdm')?.kind, 'subsequence')
})

// ─────────────────────── 区间合并 ───────────────────────

test('★ 高亮区间合并：相邻的合成一段，不出碎片', () => {
  assert.deepEqual(mergePositions([0, 1, 2, 5, 6, 9]), [
    { start: 0, end: 3 },
    { start: 5, end: 7 },
    { start: 9, end: 10 },
  ])
  assert.deepEqual(mergePositions([]), [])
  assert.deepEqual(mergePositions([3]), [{ start: 3, end: 4 }])
  // 子序列里连续的字符必须合并：rdme 在 README.md 里是 [0] 与 [3,4,5] → 两段。
  assert.deepEqual(matchName('README.md', 'rdme').ranges, [
    { start: 0, end: 1 },
    { start: 3, end: 6 },
  ])
  // 全相邻的子序列合成一整段：rd 在 ... 但 2 字符不做子序列，用 3 字符。
  assert.deepEqual(matchName('abc', 'abc').ranges, [{ start: 0, end: 3 }])
  assert.deepEqual(subsequencePositions('a-b-c', 'abc'), [0, 2, 4])
})

// ─────────────────────── 归一化 0..100 ───────────────────────

test('★ scoreToHundred：内部 0..1000 归一到 0..100，并 clamp 到两端', () => {
  assert.equal(scoreToHundred(KIND_SCORE.exact), 100)
  assert.equal(scoreToHundred(KIND_SCORE.prefix), 82)
  assert.equal(scoreToHundred(KIND_SCORE.boundary), 66)
  assert.equal(scoreToHundred(KIND_SCORE.substring), 50)
  assert.equal(scoreToHundred(KIND_SCORE.subsequence), 30)
  assert.equal(scoreToHundred(0), 0)
  assert.equal(scoreToHundred(-60), 0)
  assert.equal(scoreToHundred(1200), 100)
  assert.equal(scoreToHundred(999), 99.9)
})

// ─────────────────────── 空查询 / 空文本 ───────────────────────

test('空查询、空文本一律不命中', () => {
  assert.equal(matchName('a.md', ''), undefined)
  assert.equal(matchName('', 'a'), undefined)
  assert.equal(matchName('', ''), undefined)
  assert.equal(matchText('a.md', ''), undefined)
  assert.equal(matchText('', 'a'), undefined)
  assert.equal(matchText('', ''), undefined)
  assert.equal(matchHumpInitials('', 'OS'), undefined)
  assert.equal(matchHumpInitials('OrderService', ''), undefined)
})

// ─────────────────────── 行为冻结差分（对旧实现逐条等价） ───────────────────────

test('★ 差分：matchName 与提炼前实现逐条一致（文件搜索行为冻结）', () => {
  let compared = 0
  for (const name of NAMES) {
    for (const query of QUERIES) {
      assert.deepEqual(
        matchName(name, query),
        legacyMatchName(name, query),
        `matchName(${JSON.stringify(name)}, ${JSON.stringify(query)}) 与旧实现不一致`,
      )
      compared += 1
    }
  }
  assert.ok(compared > 1000, `差分输入只有 ${compared} 组，覆盖太少`)
})

test('★ 差分：边界判定 / 子序列 / 区间合并与提炼前实现逐条一致', () => {
  for (const name of NAMES) {
    for (let index = -2; index <= name.length + 1; index += 1) {
      assert.equal(isBoundaryAt(name, index), legacyIsBoundaryAt(name, index), `${JSON.stringify(name)}@${index}`)
    }
  }
  const needles = ['a', 'ab', 'abc', 'read', 'rd', 'x', '', 'aa', 'zz']
  for (const name of NAMES) {
    for (const needle of needles) {
      assert.deepEqual(
        subsequencePositions(name.toLowerCase(), needle),
        legacySubsequencePositions(name.toLowerCase(), needle),
        `subsequencePositions(${JSON.stringify(name)}, ${JSON.stringify(needle)})`,
      )
    }
  }
  const positionSets = [[], [0], [0, 1], [0, 2, 3], [5, 6, 7, 10], [0, 1, 2, 3, 4]]
  for (const positions of positionSets) {
    assert.deepEqual(mergePositions(positions), legacyMergePositions(positions), JSON.stringify(positions))
  }
})

test('★ 差分：matchName 的全部导出分数与旧系数一致', () => {
  assert.deepEqual(KIND_SCORE, LEGACY_KIND_SCORE)
})
