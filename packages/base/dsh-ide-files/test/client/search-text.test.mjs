// 文本数据源（Text 页签 + All 兜底）的**行为**回归。
//
// 断言只看外部行为：给什么查询、假的 `/search` 响应，得到什么 `SearchBatch`。
// 不碰私有函数，也不起真 HTTP —— 真实请求通过 `createTextContributor({ searchText })`
// 注入假实现（被测代码是 `tsc` 编译到 `.scratch/client/` 的产物，和其它客户端测试一致）。
//
// 覆盖：
//   ① 元数据（页签 / 顺序 / fallback / 默认实例）；
//   ② 空查询与无会话**不发请求**；
//   ③ 250ms 防抖：连续输入只发最后一次，换词时旧的一单被中止；
//   ④ 中止：防抖窗口内清定时器、在途请求不当作失败；
//   ⑤ 命中映射：title / subtitle / target / ranges（smart case）/ origin；
//   ⑥ 截断与未扫完的说明（分开 + 同时）；
//   ⑦ 失败降级（空结果 + 中性说明，不抛）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()

const textModule = await import('../../.scratch/client/client/search/contributors/text.js')
const { createTextContributor, textContributor, TEXT_CONTRIBUTOR_ID, TEXT_CONTRIBUTOR_ORDER, TEXT_DEBOUNCE_MS, TEXT_MAX_HITS } =
  textModule
const { t } = await import('../../.scratch/client/client/locale/index.js')

/**
 * 造一份查询上下文。
 *
 * @param sessionId - 会话 id（传 `undefined` 模拟没有会话）。
 * @param overrides - 覆盖字段（signal / limit）。
 * @returns SearchContext。
 */
function context(sessionId = 'session-1', overrides = {}) {
  return {
    sessionId,
    limit: 200,
    signal: new AbortController().signal,
    ...overrides,
  }
}

/**
 * 造一份 `/devtools-files/search` 响应。
 *
 * @param overrides - 覆盖字段。
 * @returns FilesSearchPayload。
 */
function payload(overrides = {}) {
  return { matches: [], truncated: false, complete: true, scanned: 3, ...overrides }
}

/**
 * 造一条宿主命中。
 *
 * @param overrides - 覆盖字段。
 * @returns FilesSearchHit。
 */
function match(overrides = {}) {
  return { path: 'src/app.ts', line: 12, column: 5, preview: 'return orderService', ...overrides }
}

/**
 * 造一个注入了假请求的数据源。
 *
 * @param searchText - 假实现。
 * @param extra - 额外依赖（例如 debounceMs）。
 * @returns SearchContributor。
 */
function makeContributor(searchText, extra = {}) {
  return createTextContributor({ searchText, ...extra })
}

// ───────────────────────── ① 元数据与默认实例 ─────────────────────────

test('★ 数据源元数据：id text / order 30 / inAll fallback / 默认实例可直接注册', () => {
  assert.equal(TEXT_CONTRIBUTOR_ID, 'text')
  assert.equal(TEXT_CONTRIBUTOR_ORDER, 30)
  assert.equal(TEXT_DEBOUNCE_MS, 250, '防抖时长应为设计文档的 250ms')
  assert.equal(TEXT_MAX_HITS, 200, '宿主 /search 的命中上限是 200')

  assert.equal(textContributor.id, 'text')
  assert.equal(textContributor.titleKey, 'search.tab.text')
  assert.equal(textContributor.order, 30)
  assert.equal(textContributor.inAll, 'fallback', 'Text 在 All 里必须是兜底组（永远排最后）')
  assert.equal(typeof textContributor.search, 'function')

  // 工厂每次给新对象（单测互不污染），形状与默认实例一致。
  const created = createTextContributor()
  assert.notEqual(created, textContributor)
  assert.equal(created.id, textContributor.id)
  assert.equal(created.inAll, textContributor.inAll)
})

// ───────────────────────── ② 空查询 / 无会话不发请求 ─────────────────────────

test('★ 空查询不发请求（All 打开时同样会枚举到 fallback 数据源，不能白扫一遍）', async () => {
  let calls = 0
  const contributor = makeContributor(async () => {
    calls += 1
    return payload()
  })
  for (const query of ['', '   ', '\n\t ']) {
    const batch = await contributor.search(query, context())
    assert.deepEqual(batch, { hits: [], complete: true })
  }
  assert.equal(calls, 0, '空查询仍然发了请求')
})

test('★ 没有会话：不请求 + 中性说明（不是错误红字）', async () => {
  let calls = 0
  const contributor = makeContributor(async () => {
    calls += 1
    return payload()
  })
  const batch = await contributor.search('order', context('session-1', { sessionId: undefined }))
  assert.deepEqual(batch.hits, [])
  assert.equal(batch.note, t('search.status.noSession'))
  assert.equal(calls, 0, '没有会话还发了注定 404 的请求')
})

// ───────────────────────── ③ 防抖 ─────────────────────────

test('★ 250ms 防抖：连续输入只让最后一次发请求；换词时旧的一单被中止', async () => {
  /** 真正发出去的查询（按顺序）。 */
  const calls = []
  const contributor = makeContributor(async (_sessionId, query) => {
    calls.push(query)
    return payload()
  })

  // 模拟两帧内连打两个词：壳每次都会用一个新 signal 重跑数据源。
  const first = new AbortController()
  const second = new AbortController()
  const firstPending = contributor.search('ord', context('s1', { signal: first.signal }))
  const secondPending = contributor.search('order', context('s1', { signal: second.signal }))
  first.abort() // 输入了下一个字符：上一单在防抖窗口里就被取消

  const [firstBatch, secondBatch] = await Promise.all([firstPending, secondPending])
  assert.deepEqual(firstBatch, { hits: [], complete: true }, '被中止的查询不该产出结果，也不该报错')
  assert.equal(secondBatch.complete, true)
  assert.deepEqual(calls, ['order'], '防抖没有生效：发了不止一次请求（或发了被中止的旧词）')
})

test('防抖窗口内还没到点就不请求（用注入的短防抖验证时序）', async () => {
  let calls = 0
  const contributor = makeContributor(
    async () => {
      calls += 1
      return payload()
    },
    { debounceMs: 60 },
  )
  const pending = contributor.search('order', context())
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(calls, 0, '防抖窗口没到就发请求了')
  await pending
  assert.equal(calls, 1)
})

// ───────────────────────── ④ 中止 ─────────────────────────

test('★ 中止在防抖窗口内：定时器被清掉，请求一次都不发', async () => {
  let calls = 0
  const contributor = makeContributor(
    async () => {
      calls += 1
      return payload()
    },
    { debounceMs: 60 },
  )
  const controller = new AbortController()
  const pending = contributor.search('order', context('s1', { signal: controller.signal }))
  controller.abort()
  assert.deepEqual(await pending, { hits: [], complete: true })
  // 再等一段超过防抖时长：如果定时器泄漏，这里就会发出一次请求。
  await new Promise((resolve) => setTimeout(resolve, 90))
  assert.equal(calls, 0, '中止后防抖定时器没有清掉，仍然发了请求')
})

test('★ 中止在请求在途时：空结果、无 note（中止不是失败），不抛异常', async () => {
  /** 假请求已经开跑的信号。 */
  let markStarted
  const started = new Promise((resolve) => {
    markStarted = resolve
  })
  const contributor = makeContributor(
    (_sessionId, _query, options) => {
      markStarted()
      // 模拟 fetch：signal 一 abort 就 reject（AbortError）。
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          { once: true },
        )
      })
    },
    { debounceMs: 0 },
  )
  const controller = new AbortController()
  const pending = contributor.search('order', context('s1', { signal: controller.signal }))
  await started
  controller.abort()
  const batch = await pending
  assert.deepEqual(batch, { hits: [], complete: true }, '中止被当成了失败 / 带出了 note')
})

// ───────────────────────── ⑤ 命中映射 ─────────────────────────

test('★ 命中映射：title=预览行（trim）、subtitle=path:line、target 带行号、ranges 高亮', async () => {
  const contributor = makeContributor(
    async () =>
      payload({
        matches: [
          { path: 'src/shop/order-service.ts', line: 7, column: 3, preview: '  return OrderService.create()  ' },
          { path: 'docs/notes.md', line: 2, column: 1, preview: 'order of operations' },
        ],
        scanned: 12,
      }),
    { debounceMs: 0 },
  )
  const batch = await contributor.search('order', context())
  assert.equal(batch.hits.length, 2)
  assert.equal(batch.complete, true)
  assert.equal(batch.note, undefined)

  const [first, second] = batch.hits
  assert.equal(first.kind, 'text')
  assert.equal(first.title, 'return OrderService.create()', 'title 不是 trim 后的预览行')
  assert.equal(first.subtitle, 'src/shop/order-service.ts:7')
  assert.deepEqual(first.target, { type: 'file', path: 'src/shop/order-service.ts', line: 7 })
  assert.equal(first.origin, 'local')
  assert.ok(typeof first.score === 'number' && first.score >= 0 && first.score <= 100)
  assert.deepEqual(first.ranges, [{ start: 7, end: 12 }], '小写查询应忽略大小写高亮')
  assert.deepEqual(second.ranges, [{ start: 0, end: 5 }])
  assert.match(first.id, /order-service\.ts:7/u)
})

test('同一行多次命中：id 不撞（列号进 id），一行内出现的都高亮', async () => {
  const contributor = makeContributor(
    async () =>
      payload({
        matches: [
          { path: 'a.txt', line: 1, column: 1, preview: 'order then order' },
          { path: 'a.txt', line: 1, column: 12, preview: 'order then order' },
        ],
      }),
    { debounceMs: 0 },
  )
  const batch = await contributor.search('order', context())
  assert.equal(batch.hits.length, 2)
  assert.notEqual(batch.hits[0].id, batch.hits[1].id, '同一行不同列的命中 id 撞了，选中态会串')
  assert.deepEqual(batch.hits[0].ranges, [
    { start: 0, end: 5 },
    { start: 11, end: 16 },
  ])
})

test('ranges 用 smart case：含大写精确匹配；找不到给空数组但结果不丢；正则元字符按字面量处理', async () => {
  /** 拿一条固定预览跑一次查询。 */
  const run = async (query, preview) =>
    makeContributor(async () => payload({ matches: [match({ preview })] }), { debounceMs: 0 }).search(
      query,
      context(),
    )
  /** 取唯一一条命中的 ranges。 */
  const rangesOf = async (query, preview) => (await run(query, preview)).hits[0].ranges

  // 查询有大小写 → 精确：`Order` 匹配，`ORDER` 不匹配。
  assert.deepEqual(await rangesOf('Order', 'return OrderService'), [{ start: 7, end: 12 }])
  assert.deepEqual(await rangesOf('ORDER', 'return OrderService'), [], '含大写的查询被当成了忽略大小写')
  // 查询全小写 → 忽略大小写。
  assert.deepEqual(await rangesOf('orderservice', 'return OrderService'), [{ start: 7, end: 19 }])

  // 查询不在预览里（例如命中落在预览的 240 字符截断之后）：高亮为空，但结果保留。
  const missing = await run('needle', 'a long line without it')
  assert.equal(missing.hits.length, 1)
  assert.deepEqual(missing.hits[0].ranges, [])

  // 查询里的正则元字符按字面量处理（不能把 `.` 当通配符）。
  assert.deepEqual(await rangesOf('a.b', 'call a.b() now'), [{ start: 5, end: 8 }])
  assert.deepEqual(await rangesOf('a.b', 'call axb() now'), [])
})

// ───────────────────────── ⑥ 截断与未扫完 ─────────────────────────

test('★ 截断 / 未扫完的中性说明：两者分开，同时成立时都带上', async () => {
  /** 用一组标记造一次查询。 */
  const run = async (flags) =>
    makeContributor(async () => payload({ matches: [match()], ...flags }), { debounceMs: 0 }).search(
      'order',
      context(),
    )

  const truncated = await run({ truncated: true })
  assert.equal(truncated.truncated, true)
  assert.equal(truncated.complete, true)
  assert.equal(truncated.note, t('search.text.truncated'))

  const incomplete = await run({ complete: false })
  assert.equal(incomplete.complete, false)
  assert.equal(incomplete.truncated, false)
  assert.equal(incomplete.note, t('search.text.incomplete'))

  const both = await run({ truncated: true, complete: false })
  assert.equal(both.complete, false)
  assert.equal(both.truncated, true)
  assert.ok(both.note.includes(t('search.text.truncated')), '同时截断 + 未扫完时漏了截断说明')
  assert.ok(both.note.includes(t('search.text.incomplete')), '同时截断 + 未扫完时漏了未扫完说明')

  const clean = await run({})
  assert.equal(clean.truncated, false)
  assert.equal(clean.complete, true)
  assert.equal(clean.note, undefined)
})

// ───────────────────────── ⑦ 失败降级 ─────────────────────────

test('★ 请求失败：空结果 + 中性说明，不把异常抛给壳（一个数据源坏掉不白屏）', async () => {
  const contributor = makeContributor(
    async () => {
      throw new Error('boom')
    },
    { debounceMs: 0 },
  )
  const batch = await contributor.search('order', context())
  assert.deepEqual(batch.hits, [])
  assert.equal(batch.complete, true)
  assert.equal(batch.note, t('search.status.error'))

  // 非 Error 的拒绝也要接住。
  const stringThrow = makeContributor(
    async () => {
      // eslint-disable-next-line no-throw-literal
      throw 'boom'
    },
    { debounceMs: 0 },
  )
  const stringBatch = await stringThrow.search('order', context())
  assert.deepEqual(stringBatch.hits, [])
  assert.equal(stringBatch.note, t('search.status.error'))
})

// ───────────────────────── ⑧ 请求参数 ─────────────────────────

test('查询 trim 后传给宿主；limit 尊重壳上限但不超过宿主 200', async () => {
  /** 记下每次请求的参数。 */
  const seen = []
  const contributor = makeContributor(
    async (_sessionId, query, options) => {
      seen.push({ query, limit: options.limit, signal: options.signal })
      return payload()
    },
    { debounceMs: 0 },
  )
  const smallContext = context('s1', { limit: 5 })
  await contributor.search('  order  ', smallContext)
  assert.equal(seen[0].query, 'order', '查询没有 trim 就发给了宿主')
  assert.equal(seen[0].limit, 5, '没有尊重壳给的每页签上限')
  assert.equal(seen[0].signal, smallContext.signal, '没有把 ctx.signal 透传给请求')

  await contributor.search('order', context('s1', { limit: 1000 }))
  assert.equal(seen[1].limit, TEXT_MAX_HITS, '请求上限超过了宿主硬上限 200')
})
