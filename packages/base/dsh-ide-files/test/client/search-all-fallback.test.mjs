// All 兜底接线（票 06b 的回归）—— 阈值 / 空闲 300ms / 最多 3 条 / fallback 渲染与计数 /
// `retryable` 自动重查。
//
// 判定与等待都是纯逻辑（overlay 导出），这里直接喂数字，不渲染整个 shell、不起真 HTTP。
// files 的 `retryable` 用**真实数据源**在「索引刚开建」的第一帧验证：`search()` 从
// `ensureIndex()` 返回到组装批次之间没有 await，所以拿到的必然是 building 快照。
import assert from 'node:assert/strict'
import test from 'node:test'
import { register } from 'node:module'
import { installDom } from './dom.mjs'

installDom()

/*
 * 平台 `dsh-client-ui-primitives` 在浏览器里是**种子模块**；本机 `node_modules`
 * 里那份只有产物、不带自己的传递依赖，裸 Node import 会 ERR_MODULE_NOT_FOUND。
 * 这里和 `search-overlay.test.mjs` 用同一套桩：只桩导出名。
 */
register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function resolve(specifier, context, nextResolve) {\n' +
        "  if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {\n" +
        "    return { url: 'data:text/javascript,' + encodeURIComponent('export const FileTypeIcon = () => null; export const IconSearchOutlineRegular = () => null'), shortCircuit: true }\n" +
        '  }\n' +
        '  return nextResolve(specifier, context)\n' +
        '}\n',
    ),
)

const overlay = await import('../../.scratch/client/client/search/overlay.js')
const files = await import('../../.scratch/client/client/search/contributors/files.js')

/**
 * 造一个最小数据源（只为验证参与集合，不真查）。
 *
 * @param id - 数据源 id / 页签 id。
 * @param order - 排序。
 * @param inAll - All 里的参与方式。
 * @returns SearchContributor。
 */
function contributor(id, order, inAll) {
  return {
    id,
    titleKey: `search.tab.${id}`,
    order,
    inAll,
    async search() {
      return { hits: [], complete: true }
    },
  }
}

/**
 * 造一条结果。
 *
 * @param id - 稳定 id。
 * @param title - 主标题。
 * @param kind - 结果类型。
 * @returns SearchHit。
 */
function hit(id, title, kind = 'file') {
  return {
    id,
    kind,
    title,
    score: 80,
    ranges: [],
    target: { type: 'file', path: title },
    origin: 'local',
  }
}

// ───────────────────────── ① 兜底阈值 ─────────────────────────

test('★ 兜底阈值：其它组命中 < 5 才跑；≥5 / 空查询 / 没有 fallback 数据源都不跑', () => {
  const plan = overlay.planFallback

  assert.deepEqual(plan('order', 0, 1), { run: true, idleMs: 300, limit: 3 })
  assert.deepEqual(plan('order', 4, 1), { run: true, idleMs: 300, limit: 3 }, '其它组只有 4 条时兜底该跑')
  assert.equal(plan('order', 5, 1).run, false, '其它组已经 ≥5 条还跑兜底（All 会被文本淹没）')
  assert.equal(plan('order', 12, 1).run, false)
  assert.equal(plan('   ', 0, 1).run, false, '空查询不该扫内容（给的是最近记录）')
  assert.equal(plan('', 0, 1).run, false)
  assert.equal(plan('order', 0, 0).run, false, '没注册 fallback 数据源也跑了兜底')
})

test('★ 兜底参数：空闲 300ms、最多 3 条（不是第二个 Text 页签）', () => {
  const plan = overlay.planFallback('order', 0, 1)
  assert.equal(plan.idleMs, 300)
  assert.equal(plan.limit, 3)
})

// ───────────────────────── ② 空闲等待（可中止） ─────────────────────────

test('★ 空闲等待：到点返回 true；已中止 / 等待中中止都立刻返回 false 且清掉定时器', async () => {
  const startedAt = Date.now()
  assert.equal(await overlay.waitForIdle(25, new AbortController().signal), true)
  assert.ok(Date.now() - startedAt >= 20, '空闲等待没到点就返回了')

  // 已经 aborted：立即可用（不用等满时长）。
  const preAborted = new AbortController()
  preAborted.abort()
  assert.equal(await overlay.waitForIdle(5_000, preAborted.signal), false)

  /*
   * 等待中途 abort：必须立刻返回。用 5s 的定时器顺带验证它确实被清掉 —— 如果
   * 漏了 clearTimeout，这个测试进程会被幽灵定时器拖住约 5s（duration 会露馅）。
   */
  const controller = new AbortController()
  const pending = overlay.waitForIdle(5_000, controller.signal)
  const abortAt = Date.now()
  controller.abort()
  assert.equal(await pending, false)
  assert.ok(Date.now() - abortAt < 100, '中止没有立刻返回（定时器没清）')
})

// ───────────────────────── ③ 首轮 collect vs 渲染集合 ─────────────────────────

test('★ All 首轮只收 always；渲染集合含 fallback，且文本命中出现在 All 的最后一行组', () => {
  const contributors = [
    contributor('classes', 10, 'always'),
    contributor('files', 20, 'always'),
    contributor('text', 30, 'fallback'),
    contributor('ghost', 40, 'never'),
  ]

  // 收数据：All 首轮不能带 fallback（否则每次按键都扫全仓）。
  assert.deepEqual(
    overlay.collectContributorsFor(contributors, 'all').map((entry) => entry.id),
    ['classes', 'files'],
    'fallback 混进了 All 的首轮',
  )
  // 渲染：already 收集到的兜底组要显示，顺序 = order（文本永远最后）。
  assert.deepEqual(
    overlay.viewContributorsFor(contributors, 'all').map((entry) => entry.id),
    ['classes', 'files', 'text'],
    'All 的渲染集合没有按 order 带上 fallback',
  )
  assert.deepEqual(
    overlay.viewContributorsFor(contributors, 'all').map((entry) => entry.id).includes('ghost'),
    false,
    'inAll: never 的数据源出现在了 All 里',
  )

  // 单页签：收和显示都只看那一个数据源。
  assert.deepEqual(overlay.collectContributorsFor(contributors, 'text').map((entry) => entry.id), ['text'])
  assert.deepEqual(overlay.viewContributorsFor(contributors, 'text').map((entry) => entry.id), ['text'])

  // 兜底组真的会渲染，而且永远排最后。
  const batches = {
    classes: { hits: [hit('class:1', 'OrderService', 'class')], complete: true },
    files: { hits: [hit('file:1', 'order.ts')], complete: true },
    text: {
      hits: [hit('text:1', 'const order = 1', 'text'), hit('text:2', 'order = 2', 'text')],
      complete: true,
    },
  }
  const view = overlay.viewContributorsFor(contributors, 'all')
  const groups = overlay.allGroupViews(view, batches)
  assert.deepEqual(groups.map((group) => group.id), ['classes', 'files', 'text'])
  assert.equal(groups.at(-1).rows.length, 2, '文本命中没有出现在 All 的组里')
  assert.ok(groups.at(-1).rows.every((row) => row.hit.kind === 'text'))
})

// ───────────────────────── ④ 计数与列表一致 ─────────────────────────

test('★ 状态行计数与列表一致：被计数的文本批次必须真的渲染（不再"有数无行"）', () => {
  const contributors = [
    contributor('classes', 10, 'always'),
    contributor('files', 20, 'always'),
    contributor('text', 30, 'fallback'),
  ]
  const batches = {
    classes: { hits: [hit('class:1', 'A', 'class')], complete: true },
    files: { hits: [hit('file:1', 'a.ts')], complete: true },
    text: {
      hits: [hit('text:1', 'a = 1', 'text'), hit('text:2', 'a = 2', 'text'), hit('text:3', 'a = 3', 'text')],
      complete: true,
    },
  }
  const view = overlay.viewContributorsFor(contributors, 'all')
  // 壳里的 resultCount = 渲染集合内各批次 hits 之和；列表行数 = 各组前 5 条。
  const count = view.reduce((sum, entry) => sum + (batches[entry.id]?.hits.length ?? 0), 0)
  const groups = overlay.allGroupViews(view, batches)
  const rendered = groups.reduce((sum, group) => sum + group.rows.length, 0)
  assert.equal(count, 5)
  assert.equal(rendered, count, '状态行计数比列表行多（文本命中被计数却没渲染）')
  assert.ok(groups.some((group) => group.id === 'text'), '兜底组没有进 All')
})

// ───────────────────────── ⑤ files 的 retryable ─────────────────────────

test('★ files 数据源：索引构建中 retryable=true（shell 靠它自动重查）', async () => {
  files.resetFilesIndex()
  try {
    const contributor_ = files.createFilesContributor()
    const batch = await contributor_.search('order', {
      sessionId: 'test-session',
      limit: 100,
      signal: new AbortController().signal,
    })
    // `search()` 从 ensureIndex() 返回到组装批次之间没有 await：拿到的是 building 首帧。
    assert.equal(batch.complete, false, '测试前提不成立：索引不在构建中')
    assert.equal(batch.retryable, true, '索引还在建时没有 retryable，壳不会自动重查')
  } finally {
    files.resetFilesIndex()
  }
})
