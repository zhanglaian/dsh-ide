// **Python 工作区的类搜索回归**（票 03 的核心验收）。
//
// 背景：Classes 页签对 Java 达标的全部原因是 L1（文件名 = 类名）+ L2（声明索引）。
// Python 没有 L1（`orders.py` 里可能叫 `OrderService`，也可能有三个类），所以
// 「Ctrl+N 输入 Order 能看到 OrderService」这件事**只能**由声明索引（L2）扛。
// 而客户端在此之前一条 Python 覆盖都没有 —— 本文件就是那条底线：
//
//   假声明索引里有 `class OrderService`（`app/services/orders.py`，第 12 行）
//   → Classes 数据源出结果，且 id / 目标路径 / 行号 / 副标题都对得上。
//
// 只用公开入口：`createDeclarationsSource({ fetch })`（假宿主）+ 数据源
// `createClassesContributor`（Classes 页签背后的东西）。不起真 HTTP。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()

const declarations = await import('../../.scratch/client/client/search/declarations.js')
const classes = await import('../../.scratch/client/client/search/contributors/classes.js')
const files = await import('../../.scratch/client/client/search/contributors/files.js')
const { installLocale, zh: zhDictionary, t } = await import('../../.scratch/client/client/locale/index.js')

/** 装一个最小的 locale 服务（`{param}` 插值要走真模板，否则断言只能对着模板串看）。 */
installLocale({
  bind: () => (key, params = {}) =>
    String(zhDictionary[key] ?? key).replace(/\{(\w+)\}/gu, (match, name) =>
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
    ),
})

/** 等若干轮事件循环，让后台请求 / 索引的微任务都落定。 */
async function settle() {
  for (let index = 0; index < 3; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/**
 * 一条 Python 声明。
 *
 * @param overrides - 覆盖字段。
 * @returns DeclarationHit。
 */
function declaration(overrides = {}) {
  return { name: 'OrderService', kind: 'class', path: 'app/services/orders.py', line: 12, language: 'py', ...overrides }
}

/**
 * 造一份 `/devtools-files/declarations` 响应。
 *
 * @param overrides - 覆盖字段。
 * @returns DeclarationsPayload。
 */
function payload(overrides = {}) {
  return { declarations: [], truncated: false, complete: true, scanned: 3, ...overrides }
}

/**
 * 造一个假 fetch：返回响应并记录调用。
 *
 * @param handler - `(callIndex, input) => Response`。
 * @returns 带 `calls` 的 fetch。
 */
function fakeFetch(handler) {
  const calls = []
  const fetchImpl = async (input, init) => {
    calls.push({ input: String(input), init })
    return handler(calls.length - 1, String(input))
  }
  fetchImpl.calls = calls
  return fetchImpl
}

/**
 * 一个成功响应。
 *
 * @param body - JSON 体。
 * @returns Response。
 */
function ok(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

/**
 * 造一份查询上下文。
 *
 * @param sessionId - 会话 id。
 * @returns SearchContext。
 */
function context(sessionId = 'py-1') {
  return { sessionId, limit: 100, signal: new AbortController().signal }
}

/**
 * 预热文件名索引：让 `index.building` 先落定，测试才能干净地看 L2 的 retryable。
 *
 * 测试环境没有 Remote 读面，扫描会很快失败（`complete` / `error` 落定）——
 * 这正好是「索引已结束」的状态。Python 本来也没有 L1（`.py` 不在 CLASS_EXTENSIONS），
 * 所以这里不期待任何文件名命中，结果**全部**来自声明索引。
 *
 * @param sessionId - 会话 id。
 */
async function warmNameIndex(sessionId) {
  files.ensureNameIndexSnapshot(sessionId)
  await settle()
}

test('★ Python：声明索引里的 class OrderService → Classes 页签出结果（id / 行号 / 路径都对）', async () => {
  const fetcher = fakeFetch(() =>
    ok(
      payload({
        declarations: [
          declaration(),
          // 同一个文件里的第二个类型：Python 一个模块多个类很常见。
          declaration({ name: 'OrderRepository', line: 31 }),
          // 别的文件（模块路径不同 → 副标题应该不同）。
          declaration({ name: 'OrderDraft', path: 'app/models/drafts.py', line: 5 }),
        ],
        version: 3,
        phase: 'warm',
        building: false,
        scanned: 7,
      }),
    ),
  )
  const source = declarations.createDeclarationsSource({ fetch: fetcher })
  const contributor = classes.createClassesContributor({ declarations: source })
  await warmNameIndex('py-1')

  // 第一次查询触发预取（弹窗一打开索引就在建），第二次才拿得到 L2。
  await contributor.search('Order', context('py-1'))
  await settle()
  const batch = await contributor.search('Order', context('py-1'))

  assert.equal(batch.retryable, undefined, '索引就绪后不该再让壳重查')
  assert.equal(batch.complete, true)
  assert.equal(batch.hits.length, 3, `Python 结果没出来：${JSON.stringify(batch.hits.map((hit) => hit.title))}`)

  const orderService = batch.hits.find((hit) => hit.title === 'OrderService')
  assert.ok(orderService !== undefined, '没有 OrderService —— 声明索引没进 Classes')
  assert.equal(orderService.id, 'class:app/services/orders.py:12', 'id 没带声明行号（选中态会不稳）')
  assert.deepEqual(
    orderService.target,
    { type: 'class', path: 'app/services/orders.py', line: 12 },
    '打开目标不是「app/services/orders.py 第 12 行」—— 点开跳不到 class 那一行',
  )
  assert.equal(orderService.subtitle, 'app.services.orders', '副标题是 Python 模块路径（含文件 stem，票 05）')
  assert.equal(orderService.kind, 'class')
  assert.equal(orderService.origin, 'local')

  // 同一个文件里的另一个类也在，行号各不相同（一个文件多个类型是 Python 的常态）。
  const repository = batch.hits.find((hit) => hit.title === 'OrderRepository')
  assert.equal(repository.target.path, 'app/services/orders.py')
  assert.equal(repository.target.line, 31)

  const draft = batch.hits.find((hit) => hit.title === 'OrderDraft')
  assert.equal(draft.subtitle, 'app.models.drafts', '不同模块的同名前缀类副标题要分开')

  // 驼峰缩写与大小写不敏感（和 Java 同一套 matchText）。
  const acronym = await contributor.search('OS', context('py-1'))
  assert.ok(
    acronym.hits.some((hit) => hit.title === 'OrderService'),
    `\`OS\` 没命中 OrderService（驼峰缩写失效）：${JSON.stringify(acronym.hits.map((hit) => hit.title))}`,
  )
  const lower = await contributor.search('orderservice', context('py-1'))
  assert.equal(lower.hits.length, 1, '大小写不敏感失效')
})

test('★ Python：构建中的进度行与就绪后的结果（占位行 → 真实结果，无闪烁）', async () => {
  /** 假时钟：轮询有 400ms 最小间隔，推进一格才会发出下一单。 */
  let now = 1_000
  const host = { version: 1, phase: 'building', scanned: 5 }
  const fetcher = fakeFetch(() =>
    ok(
      payload({
        declarations: host.phase === 'warm' ? [declaration()] : [],
        ...host,
        building: host.phase === 'building',
        complete: host.phase === 'warm',
      }),
    ),
  )
  const source = declarations.createDeclarationsSource({ fetch: fetcher, now: () => now })
  const contributor = classes.createClassesContributor({ declarations: source })
  await warmNameIndex('py-2')

  await contributor.search('Order', context('py-2'))
  await settle()
  const building = await contributor.search('Order', context('py-2'))
  assert.equal(building.retryable, true, '构建中要让壳退避重查（不然 Python 会一直空白）')
  assert.deepEqual(building.hits, [], '空索引时不该编造结果')
  assert.ok(
    (building.note ?? '').includes(t('search.building.declarationProgress', { count: 5 })),
    `构建中应给「已扫描 5 个文件」的进度：${building.note ?? ''}`,
  )
  await settle()

  host.version = 2
  host.phase = 'warm'
  host.scanned = 9
  now += declarations.DECLARATIONS_POLL_INTERVAL_MS
  await contributor.search('Order', context('py-2'))
  await settle()
  const warm = await contributor.search('Order', context('py-2'))
  assert.equal(warm.retryable, undefined)
  assert.deepEqual(
    warm.hits.map((hit) => hit.id),
    ['class:app/services/orders.py:12'],
    '构建完成后没有自动换成真实结果',
  )
  assert.ok(
    !(warm.note ?? '').includes(t('search.building.declarationTitle')),
    `就绪之后还在说「正在建立声明索引」：${warm.note ?? ''}`,
  )
})

test('★ Python：写后下一次查询能看到新类（宿主 patch 自增版本，客户端下一次 since 轮询发现）', async () => {
  /** 假时钟：轮询有 400ms 最小间隔，推进一格才会发出下一单。 */
  let now = 1_000
  /** 宿主快照（写操作就地 patch 它，不重扫仓库）。 */
  const host = {
    version: 10,
    declarations: [declaration({ name: 'OrderService', line: 12 })],
  }
  const fetcher = fakeFetch((_callIndex, input) => {
    const since = /[?&]since=(\d+)/u.exec(input)?.[1]
    if (since !== undefined && Number(since) === host.version) {
      // 版本命中：空体（客户端不重渲染）。
      return ok({ version: host.version, phase: 'warm', building: false, truncated: false, complete: true, scanned: 7, byLanguage: {} })
    }
    return ok(payload({ declarations: host.declarations, version: host.version, phase: 'warm', building: false }))
  })
  const source = declarations.createDeclarationsSource({ fetch: fetcher, now: () => now })
  const contributor = classes.createClassesContributor({ declarations: source })
  await warmNameIndex('py-3')

  await contributor.search('Order', context('py-3'))
  await settle()
  const before = await contributor.search('OrderSe', context('py-3'))
  assert.deepEqual(
    before.hits.map((hit) => hit.title),
    ['OrderService'],
  )
  await settle()

  // 用户在编辑器里新建了一个类 → 宿主 patch 单文件、version +1。
  host.declarations = [...host.declarations, declaration({ name: 'OrderSettlement', line: 44 })]
  host.version = 11
  source.invalidateDeclarations('py-3') // FilesPanel 的写后兜底调用

  // 壳的下一拍：先给旧结果 + retryable（不闪），再一拍就是新结果。
  const during = await contributor.search('OrderSe', context('py-3'))
  assert.equal(during.hits.length, 1, '失效后不该把已有结果丢掉')
  assert.equal(during.retryable, true, '兜底重取在途时要让壳再查一次（否则新类要等下一次按键）')
  await settle()

  const after = await contributor.search('OrderSe', context('py-3'))
  assert.deepEqual(
    after.hits.map((hit) => [hit.title, hit.target.line]),
    [
      ['OrderService', 12],
      ['OrderSettlement', 44],
    ],
    '写后新类没出现（一次按键内可见是验收项）',
  )
  assert.equal(after.retryable, undefined)

  // 之后恢复成纯版本轮询：不再 retryable、不再重复请求全量。
  // 轮询受 400ms 最小间隔约束，推进一格后这一拍才是轻量轮询。
  await settle()
  now += declarations.DECLARATIONS_POLL_INTERVAL_MS
  const calls = fetcher.calls.length
  await contributor.search('OrderSe', context('py-3'))
  await settle()
  assert.equal(fetcher.calls.length, calls + 1, '每拍一次轻量轮询即可')
  assert.ok(fetcher.calls.at(-1).input.includes('since=11'), '常规查询应该带 since 轮询，而不是全量')
})
