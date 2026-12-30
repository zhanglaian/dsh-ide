// 票 05 客户端半边：**声明索引（L2）缓存 + Classes 合并声明结果**。
//
// 断言只看外部行为：给什么假 `/devtools-files/declarations` 响应，`ensureDeclarations`
// 返回什么状态、`Classes` 数据源给什么批次。不起真 HTTP —— 假 `fetch` 通过
// `createDeclarationsSource({ fetch })` 注入（被测代码是 `tsc` 编译到
// `.scratch/client/` 的产物，和其它客户端测试一致）。
//
// 覆盖：
//   ① 请求契约：URL 带 session、accept json；404 → unsupported（旧宿主），
//      网络失败 / 非 2xx / 非 JSON → failed；
//   ② 缓存：命中不重复请求；TTL 5 分钟到期重取；并发只发一单；
//   ③ 失效：写操作后重取；在途的旧响应被丢弃；
//   ④ 无会话：不发请求、不抛；
//   ⑤ Classes 合并：L1 + L2 按「名称+路径」去重、声明优先（行号精确）、
//      副标题包名、id 稳定；没有就绪时先给 L1 + retryable + 中性 note；
//   ⑥ 状态行：loading → ready 后 retryable 变 false；截断 / 旧宿主（只提示一次）/
//      失败各自的 note；空查询只给最近类但照样触发预取。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()

const declarations = await import('../../.scratch/client/client/search/declarations.js')
const classes = await import('../../.scratch/client/client/search/contributors/classes.js')
const files = await import('../../.scratch/client/client/search/contributors/files.js')
const contract = await import('../../.scratch/client/contract.js')
const { installLocale, zh: zhDictionary, t } = await import('../../.scratch/client/client/locale/index.js')

/*
 * 装一个**最小的 locale 服务**（和 search-classes.test.mjs 同一套）：不装的话
 * `t()` 退回 zh 原文案但不做 `{param}` 插值 —— 截断 note 里的 `{count}` 不会
 * 被替换，断言只能对着模板串看。
 */
installLocale({
  bind: () => (key, params = {}) =>
    String(zhDictionary[key] ?? key).replace(/\{(\w+)\}/gu, (match, name) =>
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
    ),
})

const {
  DECLARATIONS_CACHE_TTL_MS,
  DeclarationsFetchError,
  createDeclarationsSource,
  ensureDeclarations,
} = declarations

/** 等若干轮事件循环，让后台 fetch / 扫描的微任务都落定。 */
async function settle() {
  for (let index = 0; index < 3; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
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
 * 造一份「版本没变」的响应体：`since` 命中当前版本时宿主**不返回 declarations**，
 * 只给进度字段（客户端据此不重渲染）。
 *
 * @param overrides - 覆盖字段。
 * @returns DeclarationsUnchangedPayload。
 */
function unchanged(overrides = {}) {
  return {
    version: 1,
    phase: 'warm',
    building: false,
    truncated: false,
    complete: true,
    scanned: 3,
    byLanguage: {},
    ...overrides,
  }
}

/**
 * 造一条声明。
 *
 * @param overrides - 覆盖字段。
 * @returns DeclarationHit。
 */
function declaration(overrides = {}) {
  return {
    name: 'OrderService',
    kind: 'class',
    path: 'src/main/java/com/shop/order/OrderService.java',
    line: 10,
    language: 'java',
    ...overrides,
  }
}

/**
 * 造一条名字索引条目。
 *
 * @param name - 文件名（含扩展名）。
 * @param path - 工作区相对路径。
 * @param kind - file / directory。
 * @returns IndexedName。
 */
function entry(name, path, kind = 'file') {
  return { name, path, kind, depth: 1 }
}

/**
 * 造一个假 fetch：返回响应并记录调用。
 *
 * @param handler - `(callIndex, input, init) => Response | Promise<Response>`。
 * @returns 带有 `calls` 的 fetch 函数。
 */
function fakeFetch(handler) {
  const calls = []
  const fetchImpl = async (input, init) => {
    calls.push({ input: String(input), init })
    return handler(calls.length - 1, String(input), init)
  }
  fetchImpl.calls = calls
  return fetchImpl
}

/** 一个成功响应。 */
function ok(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

/**
 * 造一份查询上下文。
 *
 * @param sessionId - 会话 id（`undefined` = 没有会话）。
 * @returns SearchContext。
 */
function context(sessionId = 'session-1', overrides = {}) {
  return {
    sessionId,
    limit: 100,
    signal: new AbortController().signal,
    ...overrides,
  }
}

/**
 * 预热文件名索引：让 `index.building` 先落定，测试 `retryable` 时不受它干扰。
 *
 * 测试环境没有 Remote 读面，扫描会很快失败（`error` 有值、`building false`）——
 * 这正好是「索引已结束」的状态，不影响 L2 的断言。
 *
 * @param sessionId - 会话 id。
 */
async function warmNameIndex(sessionId) {
  files.ensureNameIndexSnapshot(sessionId)
  await settle()
}

// ───────────────── ① 请求契约：URL / 404 与失败区分 ─────────────────

test('★ 请求契约：GET /devtools-files/declarations?session=…，accept json', async () => {
  const fetcher = fakeFetch(() => ok(payload({ declarations: [declaration()] })))
  const source = createDeclarationsSource({ fetch: fetcher })
  assert.equal(source.ensureDeclarations('sess-A').status, 'loading', '第一次拿不到缓存时应该是 loading')
  await settle()
  assert.equal(source.ensureDeclarations('sess-A').status, 'ready')
  assert.equal(fetcher.calls.length, 1)
  const [call] = fetcher.calls
  assert.equal(contract.DECLARATIONS_ROUTE, '/devtools-files/declarations')
  assert.ok(call.input.startsWith(`${contract.DECLARATIONS_ROUTE}?session=sess-A`), `请求 URL 不对：${call.input}`)
  assert.equal(call.init.headers.accept, 'application/json')
})

test('★ 404 = 旧宿主（unsupported）；网络失败 / 5xx / 非 JSON = failed', async () => {
  // 公开的 fetchDeclarations 直接走全局 fetch：临时换掉再恢复。
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response('nope', { status: 404 })
    await assert.rejects(
      () => declarations.fetchDeclarations('s1'),
      (error) => error instanceof DeclarationsFetchError && error.kind === 'unsupported' && error.status === 404,
      '404 应该被区分成「旧宿主不支持」',
    )
    globalThis.fetch = async () => new Response('boom', { status: 500 })
    await assert.rejects(
      () => declarations.fetchDeclarations('s1'),
      (error) => error instanceof DeclarationsFetchError && error.kind === 'failed' && error.status === 500,
      '5xx 应该被区分成「请求失败」',
    )
    globalThis.fetch = async () => {
      throw new TypeError('network down')
    }
    await assert.rejects(
      () => declarations.fetchDeclarations('s1'),
      (error) => error instanceof DeclarationsFetchError && error.kind === 'failed' && error.status === 0,
      '网络层失败应该被区分成「请求失败」',
    )
  } finally {
    globalThis.fetch = originalFetch
  }

  // 非 JSON 响应：同样是 failed，而且 ensure 不抛。
  const badJson = createDeclarationsSource({ fetch: async () => new Response('<html>', { status: 200 }) })
  assert.equal(badJson.ensureDeclarations('s1').status, 'loading')
  await settle()
  const failed = badJson.ensureDeclarations('s1')
  assert.equal(failed.status, 'failed')
  assert.equal(failed.note, t('search.status.error'))
  assert.deepEqual(failed.items, [])
})

test('★ 响应形状漂移：既没有 declarations 也没有 version → 中性 failed（不猜字段）', async () => {
  const source = createDeclarationsSource({
    fetch: async () => ok({ truncated: false, complete: true, scanned: 1 }),
  })
  source.ensureDeclarations('drift')
  await settle()
  const snapshot = source.ensureDeclarations('drift')
  assert.equal(snapshot.status, 'failed', '形状不对不该被当成「版本未变」或「空索引」')
  assert.equal(snapshot.note, t('search.status.error'))
  assert.deepEqual(snapshot.items, [])

  // 非对象 JSON（`null`）同样按中性失败处理，不炸。
  const nullBody = createDeclarationsSource({ fetch: async () => ok(null) })
  nullBody.ensureDeclarations('drift-null')
  await settle()
  assert.equal(nullBody.ensureDeclarations('drift-null').status, 'failed')
})

// ───────────────── ② 缓存 / TTL / 并发合并 ─────────────────

test('★ 缓存命中：同一会话只请求一次，重复 ensure 直接 ready', async () => {
  const fetcher = fakeFetch(() => ok(payload({ declarations: [declaration()] })))
  const source = createDeclarationsSource({ fetch: fetcher })
  source.ensureDeclarations('s1')
  await settle()
  const first = source.ensureDeclarations('s1')
  const second = source.ensureDeclarations('s1')
  assert.equal(first.status, 'ready')
  assert.equal(second.status, 'ready')
  assert.deepEqual(second.items, [declaration()])
  assert.equal(fetcher.calls.length, 1, '缓存命中时不该重复发请求')
  // 两个会话各缓存各的。
  source.ensureDeclarations('s2')
  await settle()
  assert.equal(fetcher.calls.length, 2)
  assert.equal(source.ensureDeclarations('s1').status, 'ready')
  assert.equal(source.ensureDeclarations('s2').status, 'ready')
})

test('★ 并发合并：同一会话的多个请求只发一单', async () => {
  let resolveFetch
  const fetcher = fakeFetch(
    () =>
      new Promise((resolve) => {
        resolveFetch = resolve
      }),
  )
  const source = createDeclarationsSource({ fetch: fetcher })
  assert.equal(source.ensureDeclarations('s1').status, 'loading')
  assert.equal(source.ensureDeclarations('s1').status, 'loading')
  assert.equal(source.ensureDeclarations('s1').status, 'loading')
  assert.equal(fetcher.calls.length, 1, '并发 ensure 没有合并成一个在途请求')
  resolveFetch(ok(payload({ declarations: [declaration()] })))
  await settle()
  assert.equal(source.ensureDeclarations('s1').status, 'ready')
  assert.equal(fetcher.calls.length, 1)
})

test('★ 版本未变：第二次 ensure 带 since=<version>，响应没有 declarations 时复用缓存条目', async () => {
  const version = 7
  const fetcher = fakeFetch((callIndex) => {
    if (callIndex === 0) {
      return ok(payload({ declarations: [declaration()], version, phase: 'warm', building: false }))
    }
    // 宿主说「版本还是 7，你手里那份是最新的」：响应体里**没有 declarations**。
    return ok(unchanged({ version }))
  })
  const source = createDeclarationsSource({ fetch: fetcher })

  assert.equal(source.ensureDeclarations('s1').status, 'loading')
  await settle()

  // 有缓存之后的每次 ensure 都是一次轻量轮询（带 since），但**立刻**用缓存回答。
  const warm = source.ensureDeclarations('s1')
  assert.equal(warm.status, 'ready')
  assert.equal(warm.version, version)
  assert.equal(warm.building, false)
  assert.equal(warm.items.length, 1)
  await settle()

  assert.equal(fetcher.calls.length, 2, '就绪后的下一次查询应该轮询一次版本')
  assert.ok(
    fetcher.calls[1].input.includes(`since=${String(version)}`),
    `轮询必须带 since=<上次 version>：${fetcher.calls[1].input}`,
  )
  const after = source.ensureDeclarations('s1')
  assert.equal(after.items, warm.items, '版本未变时换掉了 items 引用 —— 列表会白重渲染一次')
  assert.deepEqual(after.items, [declaration()])
  assert.equal(after.version, version)
  await settle()
})

test('★ since 轮询有最小间隔（400ms）：连续 ensure 只发一单，过了间隔再发；stale 不受限', async () => {
  assert.equal(declarations.DECLARATIONS_POLL_INTERVAL_MS, 400, '轮询最小间隔应为 400ms')
  let now = 10_000
  const fetcher = fakeFetch((_callIndex, input) =>
    input.includes('since=')
      ? ok(unchanged({ version: 1 }))
      : ok(payload({ declarations: [declaration()], version: 1, phase: 'warm', building: false })),
  )
  const source = createDeclarationsSource({ fetch: fetcher, now: () => now })

  source.ensureDeclarations('throttle')
  await settle()
  assert.equal(fetcher.calls.length, 1, '首单应是全量')

  // 打开搜索窗后每敲一个字都会 ensure：同一个 400ms 窗口里只该发一单轮询。
  for (let keystroke = 0; keystroke < 5; keystroke += 1) {
    assert.equal(source.ensureDeclarations('throttle').status, 'ready')
    await settle()
  }
  assert.equal(fetcher.calls.length, 2, `5 次 ensure 发了 ${fetcher.calls.length - 1} 单轮询（应只发 1 单）`)
  assert.ok(fetcher.calls[1].input.includes('since=1'), `第一单轮询应带 since：${fetcher.calls[1].input}`)

  now += declarations.DECLARATIONS_POLL_INTERVAL_MS
  source.ensureDeclarations('throttle')
  await settle()
  assert.equal(fetcher.calls.length, 3, '过了 400ms 应该再发一单轮询')

  // 写操作后的兜底（stale）不受间隔约束：立即全量，"保存后立刻可见"。
  source.invalidateDeclarations('throttle')
  source.ensureDeclarations('throttle')
  await settle()
  assert.equal(fetcher.calls.length, 4, 'stale 之后应立刻发一单全量')
  assert.equal(
    fetcher.calls[3].input.includes('since='),
    false,
    `stale 之后必须是全量而不是轮询：${fetcher.calls[3].input}`,
  )
})

test('★ 旧宿主（响应没有 version）：退回 TTL 兜底，不每次按键都全量重扫', async () => {
  assert.equal(DECLARATIONS_CACHE_TTL_MS, 5 * 60_000, '兜底 TTL 应为设计文档的 5 分钟')
  let now = 1_000
  let calls = 0
  const source = createDeclarationsSource({
    fetch: async () => {
      calls += 1
      return ok(payload({ declarations: [declaration({ line: calls })] }))
    },
    now: () => now,
  })
  source.ensureDeclarations('s1')
  await settle()
  assert.equal(source.ensureDeclarations('s1').items[0].line, 1)
  await settle()
  assert.equal(calls, 1, '没有 version 的宿主不该被每次 ensure 全量重扫')

  now += DECLARATIONS_CACHE_TTL_MS // 正好到期
  const expired = source.ensureDeclarations('s1')
  assert.equal(expired.status, 'ready', '兜底重取也要先给已有结果（不闪成 L1-only）')
  assert.equal(expired.items[0].line, 1)
  assert.equal(expired.refreshing, true, '兜底重取在途时应让壳再查一次')
  await settle()
  assert.equal(source.ensureDeclarations('s1').items[0].line, 2)
  assert.equal(calls, 2)
})

// ───────────────── ③ 失效（写操作后的兜底） ─────────────────

test('★ 失效是兜底：不清空条目（不闪），下一次 ensure 强制一次全量；只影响该会话', async () => {
  /** 宿主当前的快照（写操作会就地改它，不重新扫仓库）。 */
  let server = { line: 1, version: 1 }
  const fetcher = fakeFetch(() =>
    ok(payload({ declarations: [declaration({ line: server.line })], version: server.version, phase: 'warm' })),
  )
  const source = createDeclarationsSource({ fetch: fetcher })
  source.ensureDeclarations('s1')
  await settle()
  source.ensureDeclarations('s2')
  await settle()
  assert.equal(source.ensureDeclarations('s1').items[0].line, 1)
  assert.equal(source.ensureDeclarations('s2').items[0].line, 1)
  await settle()

  // 写操作之后：FilesPanel 调 invalidate。正常路径上宿主已经 patch 并自增 version，
  // 下一次 since 轮询就能发现；这里是「宿主版本没动」时的兜底。
  server = { line: 9, version: 2 }
  const before = fetcher.calls.length
  source.invalidateDeclarations('s1')
  const stale = source.ensureDeclarations('s1')
  assert.equal(stale.status, 'ready', '失效不该把条目丢掉（丢了下一次查询会闪成 L1-only）')
  assert.equal(stale.items[0].line, 1, '失效后、重取回来之前仍旧给旧结果')
  assert.equal(stale.refreshing, true, '兜底重取在途时应让壳再查一次')
  assert.equal(source.ensureDeclarations('s2').status, 'ready', '别的会话不该被失效')
  await settle()

  const fallback = fetcher.calls.slice(before)
  const fullCalls = fallback.filter((call) => !call.input.includes('since='))
  assert.equal(fullCalls.length, 1, `失效应该只引发一次兜底全量：${JSON.stringify(fallback.map((c) => c.input))}`)
  assert.equal(source.ensureDeclarations('s1').items[0].line, 9, '兜底重取之后要用新结果')

  // 全部失效：两个会话都保留旧条目、都发起兜底全量。
  source.invalidateDeclarations()
  assert.equal(source.ensureDeclarations('s1').status, 'ready')
  assert.equal(source.ensureDeclarations('s2').status, 'ready')
  assert.equal(source.ensureDeclarations('s1').refreshing, true)
  assert.equal(source.ensureDeclarations('s2').refreshing, true)
})

test('★ 失效之后才回来的旧响应被丢弃（不会把旧索引写回缓存）', async () => {
  let resolveStale
  let calls = 0
  const source = createDeclarationsSource({
    fetch: async () => {
      calls += 1
      if (calls === 1) {
        return new Promise((resolve) => {
          resolveStale = resolve
        })
      }
      return ok(payload({ declarations: [declaration({ line: 99 })] }))
    },
  })
  // 第一单在途时失效 → 重新拉第二单。
  source.ensureDeclarations('s1')
  source.invalidateDeclarations('s1')
  source.ensureDeclarations('s1')
  await settle()
  assert.equal(source.ensureDeclarations('s1').items[0].line, 99)
  // 旧的那单现在才回来：必须被丢弃。
  resolveStale(ok(payload({ declarations: [declaration({ line: 1 })] })))
  await settle()
  assert.equal(source.ensureDeclarations('s1').items[0].line, 99, '失效之前的旧响应覆盖了新缓存')
  assert.equal(calls, 2)
})

test('★ 构建中 → warm：进度 note + retryable，建完只自动换一次结果', async () => {
  /** 假时钟：轮询有 400ms 最小间隔，推进一格才会发出下一单。 */
  let now = 1_000
  /** 宿主侧的可变状态（构建中 → warm 的推进）。 */
  const host = { version: 4, phase: 'building', scanned: 12 }
  const fetcher = fakeFetch((_callIndex, input) => {
    const since = /[?&]since=(\d+)/u.exec(input)?.[1]
    if (since !== undefined && Number(since) === host.version) {
      // 版本没动：空体，只有进度字段。
      return ok(unchanged({ ...host, building: host.phase === 'building', complete: host.phase === 'warm' }))
    }
    return ok(
      payload({
        declarations: [declaration({ name: 'OrderService', line: 10 })],
        ...host,
        building: host.phase === 'building',
        complete: host.phase === 'warm',
      }),
    )
  })
  const source = createDeclarationsSource({ fetch: fetcher, now: () => now })
  const contributor = classes.createClassesContributor({ declarations: source })
  await warmNameIndex('py')
  const progress = (count) => t('search.building.declarationProgress', { count })

  const loading = await contributor.search('Order', context('py'))
  assert.equal(loading.retryable, true, '首单在途时壳要退避重查')
  await settle()

  // 壳退避后重查：宿主还在建（版本没动）→ 部分结果照给、继续 retryable。
  // 轮询受 400ms 最小间隔约束，假时钟推进一格才会真的发出下一单。
  now += declarations.DECLARATIONS_POLL_INTERVAL_MS
  const building = await contributor.search('Order', context('py'))
  assert.equal(building.retryable, true, '构建中必须让壳继续退避重查')
  assert.equal(building.complete, false)
  assert.ok(
    (building.note ?? '').includes(progress(12)),
    `构建中应给「已扫描 N 个文件」的进度：${building.note ?? ''}`,
  )
  assert.equal(building.hits.length, 1, '构建中的部分快照也该出结果（不是空白）')
  await settle()

  // 宿主扫完：版本推进 + phase=warm（宿主侧就是这么通知客户端的）。
  host.version = 5
  host.phase = 'warm'
  host.scanned = 40
  now += declarations.DECLARATIONS_POLL_INTERVAL_MS
  const lastBuilding = await contributor.search('Order', context('py'))
  assert.equal(lastBuilding.retryable, true, '这一拍拿到的还是上一份快照（请求刚发出去）')
  await settle()

  const warm = await contributor.search('Order', context('py'))
  assert.equal(warm.retryable, undefined, 'warm 之后不该再让壳重查')
  assert.equal(warm.complete, true)
  assert.ok(
    !(warm.note ?? '').includes(t('search.building.declarationTitle')),
    `warm 之后不该再留「正在建立」说明：${warm.note ?? ''}`,
  )
  assert.deepEqual(
    warm.hits.map((hit) => [hit.title, hit.target.line]),
    [['OrderService', 10]],
  )

  // 「自动替换只发生一次」：之后每一拍都是同一份结果（壳的签名不变 → 不重渲染）。
  const signature = JSON.stringify(warm.hits.map((hit) => hit.id))
  for (let tick = 0; tick < 3; tick += 1) {
    const again = await contributor.search('Order', context('py'))
    assert.equal(again.retryable, undefined)
    assert.ok(!(again.note ?? '').includes(t('search.building.declarationTitle')))
    assert.equal(JSON.stringify(again.hits.map((hit) => hit.id)), signature, 'warm 之后结果又变了')
    await settle()
  }
})

// ───────────────── ③b 预取（会话就绪 / 面板挂载） ─────────────────

test('★ 预取：会话一就绪就在后台建（同会话重复调用只轮询版本，不重建）', async () => {
  // 预取走运行时单例（和面板 / 数据源同一个缓存），所以临时换掉全局 fetch。
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input) => {
    calls.push(String(input))
    // 第一次是全量、之后宿主看到 since 命中会回空体；这里统一回全量也没关系，
    // 断言只看"发了几单、是不是版本轮询"。
    return ok(payload({ declarations: [declaration()], version: 1, phase: 'warm', building: false }))
  }
  try {
    declarations.prefetchDeclarations(undefined)
    assert.equal(calls.length, 0, '没有会话不该发请求')

    declarations.prefetchDeclarations('prefetch-session')
    declarations.prefetchDeclarations('prefetch-session')
    assert.equal(calls.length, 1, '同一会话的预取没有合并成一个在途请求')
    await settle()

    declarations.prefetchDeclarations('prefetch-session')
    assert.equal(calls.length, 2, '就绪之后的预取应该是一次轻量版本轮询')
    assert.ok(calls[1].includes('since='), `就绪后的预取不是版本轮询（等于又全量扫一遍）：${calls[1]}`)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('★ 预取接线：挂在文件面板的 mount effect 上（不是渲染期发请求）', () => {
  const panel = readFileSync(new URL('../../src/client/tree/FilesPanel.tsx', import.meta.url), 'utf8')
  assert.match(
    panel,
    /useEffect\(\(\) => \{\s*prefetchDeclarations\(sessionId\)\s*\}, \[sessionId\]\)/u,
    'FilesPanel 没有在 mount effect 里预取声明索引（用户按 Ctrl+N 前索引就不会开始建）',
  )
})

// ───────────────── ④ 无会话 ─────────────────
test('★ 无会话：ensureDeclarations(undefined) 不发请求、不抛', () => {
  const fetcher = fakeFetch(() => ok(payload()))
  const source = createDeclarationsSource({ fetch: fetcher })
  const snapshot = source.ensureDeclarations(undefined)
  assert.equal(snapshot.status, 'unavailable')
  assert.deepEqual(snapshot.items, [])
  assert.ok(snapshot.note !== undefined && snapshot.note.length > 0, '缺少中性说明')
  assert.equal(fetcher.calls.length, 0, '没有会话不该发请求')
  // 运行时单例同样安全。
  assert.equal(ensureDeclarations(undefined).status, 'unavailable')
})

// ───────────────── ⑤ 合并：L1 + L2 去重 / 行号 / 副标题 / id ─────────────────

test('★ 合并去重：同名+同路径只留一条，声明结果优先（行号用声明的）', () => {
  const entries = [
    entry('OrderService.java', 'src/main/java/com/shop/order/OrderService.java'),
    entry('OrderSummary.java', 'src/main/java/com/shop/order/OrderSummary.java'),
    entry('UserService.java', 'src/main/java/com/shop/user/UserService.java'),
  ]
  const localHits = classes.classSearchHits(entries, 'Order', 100)
  assert.equal(localHits.length, 2, 'L1 应命中 OrderService / OrderSummary')
  const decls = [
    // 与 L1 同键 → 声明优先（行号 10 而不是 1）。
    declaration({ name: 'OrderService', line: 10 }),
    declaration({
      name: 'OrderSummary',
      kind: 'interface',
      path: 'src/main/java/com/shop/order/OrderSummary.java',
      line: 7,
    }),
    // 只有声明索引才有的类（文件名不带类名）。
    declaration({ name: 'Order', kind: 'class', path: 'src/main/java/com/shop/Order.java', line: 3 }),
  ]
  const declarationHits = classes.declarationSearchHits(decls, 'Order', 100)
  const merged = classes.mergeClassHits(localHits, declarationHits, 100)
  assert.equal(merged.length, 3, '同名+同路径没有去重（应剩 OrderService / OrderSummary / Order）')

  const byTitle = new Map(merged.map((hit) => [hit.title, hit]))
  const orderService = byTitle.get('OrderService')
  assert.equal(orderService.target.line, 10, '声明结果没有优先（行号没用声明的）')
  assert.equal(orderService.id, 'class:src/main/java/com/shop/order/OrderService.java:10', 'id 应从路径+行号稳定推导')
  assert.equal(orderService.subtitle, 'com.shop.order', '副标题应推导包名')
  assert.equal(orderService.target.type, 'class')
  assert.equal(byTitle.get('OrderSummary').target.line, 7)
  assert.equal(byTitle.get('Order').target.line, 3, 'L2 独有的类没有出现')
  assert.equal(byTitle.get('Order').subtitle, 'com.shop')
  assert.equal(
    byTitle.get('UserService'),
    undefined,
    '查询不命中的 L1 结果不该被带进来',
  )

  // 稳定：同一输入两次合并结果完全一致。
  const twice = classes.mergeClassHits(
    classes.classSearchHits(entries, 'Order', 100),
    classes.declarationSearchHits(decls, 'Order', 100),
    100,
  )
  assert.deepEqual(twice.map((hit) => hit.id), merged.map((hit) => hit.id))

  // 同名不同路径都保留。
  const sameName = classes.declarationSearchHits(
    [
      declaration({ name: 'Order', path: 'a/Order.java', line: 1 }),
      declaration({ name: 'Order', path: 'b/Order.java', line: 2 }),
    ],
    'Order',
    100,
  )
  assert.deepEqual(
    sameName.map((hit) => hit.target.path),
    ['a/Order.java', 'b/Order.java'],
  )

  // 一个文件里的多个类型都出现，行号各不相同。
  const multi = classes.declarationSearchHits(
    [
      declaration({ name: 'Order', path: 'src/Order.ts', line: 3 }),
      declaration({ name: 'OrderId', path: 'src/Order.ts', line: 8 }),
    ],
    'Order',
    100,
  )
  assert.deepEqual(
    multi.map((hit) => [hit.title, hit.target.line]),
    [
      ['Order', 3],
      ['OrderId', 8],
    ],
  )
  // limit 生效。
  assert.equal(
    classes.mergeClassHits(
      classes.classSearchHits(entries, 'Order', 100),
      classes.declarationSearchHits(decls, 'Order', 100),
      1,
    ).length,
    1,
  )
})

// ───────────────── ⑥ Classes 数据源接 L2 ─────────────────

test('★ retryable 生命周期：loading → ready 后变 false，结果换成合并后的', async () => {
  let resolveFetch
  const fetcher = fakeFetch(
    () =>
      new Promise((resolve) => {
        resolveFetch = resolve
      }),
  )
  const source = createDeclarationsSource({ fetch: fetcher })
  const contributor = classes.createClassesContributor({ declarations: source })
  await warmNameIndex('s1')

  const loadingBatch = await contributor.search('Order', context('s1'))
  assert.equal(loadingBatch.retryable, true, '声明索引在途时应让壳稍后重查')
  assert.match(loadingBatch.note ?? '', /声明索引/u, '在途时应给中性说明')
  assert.equal(loadingBatch.complete, false, '索引在途不算完整')
  assert.equal(fetcher.calls.length, 1, '查一次就应触发预取')

  resolveFetch(
    ok(
      payload({
        declarations: [
          declaration({
            name: 'OrderService',
            path: 'src/main/java/com/shop/order/OrderService.java',
            line: 10,
          }),
        ],
      }),
    ),
  )
  await settle()
  const readyBatch = await contributor.search('Order', context('s1'))
  assert.equal(readyBatch.retryable, undefined, '就绪之后不该再让壳重查')
  assert.equal(readyBatch.complete, true)
  assert.equal(fetcher.calls.length, 1, '就绪后命中缓存，不该再发请求')
  assert.equal(readyBatch.hits.length, 1)
  assert.equal(readyBatch.hits[0].title, 'OrderService')
  assert.equal(readyBatch.hits[0].target.line, 10, '就绪后行号应来自声明')
  assert.equal(readyBatch.hits[0].subtitle, 'com.shop.order')
  assert.equal(readyBatch.hits[0].id, 'class:src/main/java/com/shop/order/OrderService.java:10')
})

test('★ 截断：结果照用，note 说明「只覆盖了前 N 条」', async () => {
  const source = createDeclarationsSource({
    fetch: async () =>
      ok(
        payload({
          declarations: [declaration({ name: 'OrderService' }), declaration({ name: 'OrderSummary', line: 4 })],
          truncated: true,
        }),
      ),
  })
  const contributor = classes.createClassesContributor({ declarations: source })
  await warmNameIndex('s2')
  await contributor.search('Order', context('s2')) // 触发预取
  await settle()
  const batch = await contributor.search('Order', context('s2'))
  assert.equal(batch.hits.length, 2, '截断的结果仍然可用')
  assert.ok(
    (batch.note ?? '').includes(t('search.status.declarationTruncated', { count: 2 })),
    `缺少截断说明：${batch.note ?? ''}`,
  )
  assert.notEqual(batch.retryable, true, '截断不是「还在建」，不该触发自动重查')
})

test('★ 截断说明按语言列出：其中 TypeScript M 条 / Go K 条（ts + tsx 合成一门语言）', async () => {
  const source = createDeclarationsSource({
    fetch: async () =>
      ok(
        payload({
          declarations: [
            declaration({ name: 'Order', path: 'src/app/order.ts', language: 'ts' }),
            declaration({ name: 'OrderSummary', path: 'src/app/summary.tsx', language: 'tsx' }),
            declaration({ name: 'OrderRepo', path: 'internal/orders/service.go', language: 'go' }),
          ],
          truncated: true,
          // byLanguage 是宿主**切片之后**的计数：客户端要照这个数讲。
          byLanguage: { ts: 1, tsx: 1, go: 1 },
        }),
      ),
  })
  const contributor = classes.createClassesContributor({ declarations: source })
  await warmNameIndex('s-quota')
  await contributor.search('Order', context('s-quota')) // 触发预取
  await settle()
  const batch = await contributor.search('Order', context('s-quota'))

  const expected = t('search.status.declarationQuota', {
    count: 3,
    languages: `${t('search.status.declarationQuotaEntry', { language: 'TypeScript', count: 2 })} / ${t(
      'search.status.declarationQuotaEntry',
      { language: 'Go', count: 1 },
    )}`,
  })
  assert.ok((batch.note ?? '').includes(expected), `截断说明没有按语言列出：${batch.note ?? ''}`)
})

test('★ 旧宿主（没有 byLanguage）：截断说明保持旧的笼统文案，不炸也不留空', async () => {
  const source = createDeclarationsSource({
    fetch: async () =>
      ok(payload({ declarations: [declaration({ name: 'OrderService' })], truncated: true })),
  })
  const contributor = classes.createClassesContributor({ declarations: source })
  await warmNameIndex('s-quota-old')
  await contributor.search('Order', context('s-quota-old'))
  await settle()
  const batch = await contributor.search('Order', context('s-quota-old'))
  assert.ok(
    (batch.note ?? '').includes(t('search.status.declarationTruncated', { count: 1 })),
    `旧宿主应保留原来的截断说明：${batch.note ?? ''}`,
  )
})

test('★ 旧宿主（404）：降级 L1，提示一次后不再提示', async () => {
  const source = createDeclarationsSource({
    fetch: async () => new Response('not found', { status: 404 }),
  })
  const contributor = classes.createClassesContributor({ declarations: source })
  await warmNameIndex('s3')
  await contributor.search('Order', context('s3')) // 第一单（loading）
  await settle()

  const first = await contributor.search('Order', context('s3'))
  assert.notEqual(first.retryable, true, '旧宿主不是「还在建」，不该触发自动重查')
  assert.ok(
    (first.note ?? '').includes(t('search.status.declarationUnavailable')),
    `旧宿主应给中性说明：${first.note ?? ''}`,
  )

  // 一次性：之后只在有别的说明时才带 note，不再重复「不支持声明索引」。
  const second = await contributor.search('Order', context('s3'))
  assert.ok(
    !(second.note ?? '').includes(t('search.status.declarationUnavailable')),
    '旧宿主说明应该只提示一次',
  )
})

test('★ 请求失败：note 说明、不抛，L1 照常', async () => {
  const source = createDeclarationsSource({
    fetch: async () => {
      throw new TypeError('network down')
    },
  })
  const contributor = classes.createClassesContributor({ declarations: source })
  await warmNameIndex('s4')
  await contributor.search('Order', context('s4'))
  await settle()
  const batch = await contributor.search('Order', context('s4'))
  assert.equal(batch.hits.length, 0) // 测试环境没有 L1 条目；关键是不抛
  assert.ok(
    (batch.note ?? '').includes(t('search.status.error')),
    `请求失败应给中性说明：${batch.note ?? ''}`,
  )
  assert.notEqual(batch.retryable, true, '请求失败不是「还在建」')
})

test('★ 空查询：不返回任何行，但照样触发预取（弹窗一打开就开始建索引）', async () => {
  const fetcher = fakeFetch(() =>
    ok(
      payload({
        declarations: [
          declaration({ name: 'OrderService', line: 10 }),
          declaration({ name: 'OrderSummary', line: 4 }),
        ],
      }),
    ),
  )
  const source = createDeclarationsSource({ fetch: fetcher })
  const contributor = classes.createClassesContributor({ declarations: source })
  await warmNameIndex('s5')

  const batch = await contributor.search('', context('s5'))
  assert.equal(fetcher.calls.length, 1, '空查询也应触发预取（弹窗一打开就开始建索引）')
  assert.deepEqual(batch.hits, [], '空查询不该返回任何行（不再列最近类，也不倒声明索引）')
  assert.equal(batch.complete, true)

  // 就绪后空查询仍然没有行。
  await settle()
  const ready = await contributor.search('', context('s5'))
  assert.deepEqual(ready.hits, [])
})

test('★ 无会话：Classes 数据源不抛、给中性说明、不发请求', async () => {
  const fetcher = fakeFetch(() => ok(payload()))
  const source = createDeclarationsSource({ fetch: fetcher })
  const contributor = classes.createClassesContributor({ declarations: source })
  const batch = await contributor.search('Order', {
    sessionId: undefined,
    limit: 100,
    signal: new AbortController().signal,
  })
  assert.deepEqual(batch.hits, [])
  assert.ok(batch.note !== undefined && batch.note.length > 0)
  assert.equal(fetcher.calls.length, 0)
})
