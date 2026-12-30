// 票 08：**Classes 的 L3 语言服务增强 + jdt:// 只读类源码**。
//
// 断言只看外部行为：喂什么工作区符号 / 语言表，Classes 数据源给什么批次；点开
// `jdt://` 目标之后页签里是什么。不起真 HTTP、不连真语言服务 —— 声明索引用假
// `fetch` 注入，语言服务面用 `createClassesContributor({ getEditorLanguageApi })`
// 注入（被测代码是 `tsc` 编译到 `.scratch/client/` 的产物，和其它客户端测试一致）。
//
// 覆盖：
//   ① kind 过滤：只留类型类（5/10/11/19/23），方法 / 字段 / 构造器 / 变量丢掉；
//   ② jdt:// 符号映射：库类保留、标题是类名、副标题是来源（JDK / jar）、行号 1-based；
//   ③ 合并：L3 > L2 > L1，同名不同路径都保留，排序稳定；
//   ④ 数据源接线：语言服务与本地结果合并后不重复（同名同路径一行）、方法被丢；
//   ⑤ 降级：没装语言服务时批次与旧行为完全一致（含无 note 差异）；
//      报错 / 超时给中性说明、不抛；未就绪（索引中）只给「正在索引」；abort 不报错；
//   ⑥ 打开：jdt:// → 只读类源码页签（openClassAt）；坏 URI / 非 jdt URI 给可读 note。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()

const classes = await import('../../.scratch/client/client/search/contributors/classes.js')
const declarations = await import('../../.scratch/client/client/search/declarations.js')
const files = await import('../../.scratch/client/client/search/contributors/files.js')
const open = await import('../../.scratch/client/client/search/open.js')
const tabs = await import('../../.scratch/client/client/tabs/store.js')
const filesApi = await import('../../.scratch/client/client/api.js')
const filesRemote = await import('../../.scratch/client/client/remote.js')
const { installLocale, zh: zhDictionary, t } = await import('../../.scratch/client/client/locale/index.js')

/*
 * 装一个**最小的 locale 服务**（和 search-classes.test.mjs 同一套）：不装的话
 * `t()` 退回 zh 原文案但不做 `{param}` 插值；这里断言的是整句文案，装上更接近真机。
 */
installLocale({
  bind: () => (key, params = {}) =>
    String(zhDictionary[key] ?? key).replace(/\{(\w+)\}/gu, (match, name) =>
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
    ),
})

/** 一条工作区内的类路径（L2 / L3 合并用的同一个键）。 */
const ORDER_PATH = 'src/main/java/com/shop/order/OrderService.java'

/** JDK 里的类（jdt:// 只读源码目标）。 */
const JDK_URI = 'jdt://contents/java.base/java.lang/String.class'

/** 依赖 jar 里的类（jdt:// 只读源码目标）。 */
const JAR_URI = 'jdt://contents/commons-lang3-3.12.0.jar/org/apache/commons/lang3/StringUtils.class'

/** 等若干轮事件循环，让后台 fetch / 扫描的微任务都落定。 */
async function settle() {
  for (let index = 0; index < 3; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/**
 * 等某个会话的文件名索引构建结束（fan-out 要按「工作区实际出现的扩展名」选语言）。
 *
 * @param sessionId - 会话 id。
 * @returns 构建完成的快照。
 */
async function waitForNameIndex(sessionId) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const snapshot = files.ensureNameIndexSnapshot(sessionId)
    if (!snapshot.building) return snapshot
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('文件名索引没有在超时内构建完成')
}

/**
 * 装一棵假工作区目录树 + 假工作区根（供文件名索引扫描用）。
 *
 * 条目是宿主 `list` 的线上形状：`{ name, type: 'file' | 'directory' }`。
 *
 * @param tree - 目录路径 → 条目数组；根目录用空串。
 */
function installWorkspaceTree(tree) {
  filesApi.installWorkspaceFiles({
    list: async (sessionId, location) => {
      const absolute = typeof location === 'string' ? location : location.path
      const key = absolute === '.' || absolute === '' || absolute === '/repo'
        ? ''
        : absolute.replace(/^\/repo\//u, '')
      return { ok: true, value: { entries: tree[key] ?? [], truncated: false } }
    },
    stat: async () => ({ ok: false, error: { code: 'not-used', message: 'not used in this test' } }),
  })
  filesRemote.installFilesClient({
    workspaceRoot: async () => ({ ok: true, value: { root: '/repo' } }),
  })
}

/** 还原工作区读面 / 根 / 文件名索引缓存（用例之间互不影响）。 */
function resetWorkspace() {
  files.resetFilesIndex()
  filesApi.uninstallWorkspaceFiles()
  filesRemote.uninstallFilesClient()
}

/**
 * 造一条语言服务返回的工作区符号。
 *
 * @param overrides - 覆盖字段。
 * @returns EditorLanguageWorkspaceSymbol。
 */
function symbol(overrides = {}) {
  return {
    name: 'OrderService',
    kind: 5,
    uri: `file:///repo/${ORDER_PATH}`,
    path: ORDER_PATH,
    line: 9,
    character: 0,
    ...overrides,
  }
}

/**
 * 造一条类命中（合并纯函数用）。
 *
 * @param overrides - 覆盖字段。
 * @returns SearchHit。
 */
function classHit(overrides = {}) {
  const path = overrides.path ?? ORDER_PATH
  const line = overrides.line ?? 1
  return {
    id: `class:${path}:${line}`,
    kind: 'class',
    title: 'OrderService',
    score: 80,
    ranges: [],
    target: { type: 'class', path, line },
    origin: 'local',
    ...overrides,
  }
}

/**
 * 造一份查询上下文。
 *
 * @param sessionId - 会话 id。
 * @param overrides - 覆盖字段（例如已 abort 的 signal）。
 * @returns SearchContext。
 */
function context(sessionId, overrides = {}) {
  return {
    sessionId,
    limit: 100,
    signal: new AbortController().signal,
    ...overrides,
  }
}

/**
 * 造一份**已就绪**的声明索引（假 fetch 一次性返回全部声明）。
 *
 * @param items - DeclarationHit 列表。
 * @returns DeclarationsSource。
 */
function readyDeclarations(items) {
  return declarations.createDeclarationsSource({
    fetch: async () =>
      new Response(JSON.stringify({ declarations: items, truncated: false, complete: true, scanned: 2 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  })
}

/** 声明索引里的一条 OrderService（L2）。 */
function orderDeclaration(overrides = {}) {
  return {
    name: 'OrderService',
    kind: 'class',
    path: ORDER_PATH,
    line: 10,
    language: 'java',
    ...overrides,
  }
}

/** 一份「有语言服务且声明了 workspaceSymbols」的语言描述。 */
function javaLanguage(overrides = {}) {
  return {
    languageId: 'java',
    extensions: ['.java'],
    hasLanguageService: true,
    capabilities: {
      navigation: true,
      references: true,
      structure: true,
      diagnostics: true,
      runAnchors: true,
      hover: true,
      completion: true,
      declaration: true,
      typeDefinition: true,
      workspaceSymbols: true,
    },
    ...overrides,
  }
}

/** 混在同一个工作区里的第二种语言（TS；能力位齐全、声明 workspaceSymbols）。 */
function typescriptLanguage(overrides = {}) {
  return javaLanguage({ languageId: 'typescript', extensions: ['.ts', '.tsx'], ...overrides })
}

/**
 * 造一个假语言服务面：只实现被测代码会调的 `workspaceSymbols`，并记录调用。
 *
 * @param handler - `(call) => result`；抛异常 = 服务报错 / 超时。
 * @returns `{ workspaceSymbols, calls }`。
 */
function languageApi(handler) {
  const calls = []
  return {
    calls,
    async workspaceSymbols(sessionId, query, limit, signal, languageId) {
      calls.push({ sessionId, query, limit, signal, languageId })
      return handler({ sessionId, query, limit, signal, languageId })
    },
  }
}

/**
 * 建一个数据源并**预热声明索引**（第一次 search 触发拉取，settle 后已就绪）。
 *
 * @param deps - createClassesContributor 的注入依赖。
 * @param sessionId - 会话 id。
 * @returns 预热好的数据源。
 */
async function warmedContributor(deps, sessionId) {
  const contributor = classes.createClassesContributor(deps)
  await contributor.search('Order', context(sessionId))
  await settle()
  return contributor
}

// ───────────────── ① kind 过滤：只留类型类 ─────────────────

test('★ CLASS_SYMBOL_KINDS = 5/10/11/19/23；方法 / 字段 / 构造器 / 变量一律丢掉', () => {
  assert.deepEqual(
    [...classes.CLASS_SYMBOL_KINDS].sort((left, right) => left - right),
    [5, 10, 11, 19, 23],
    'LSP 类型类 kind 集合不对（Class/Enum/Interface/Object/Struct）',
  )
  const symbols = [
    symbol({ name: 'OrderClass', kind: 5 }),
    symbol({ name: 'OrderEnum', kind: 10, path: 'src/main/java/com/shop/order/OrderEnum.java' }),
    symbol({ name: 'OrderInterface', kind: 11, path: 'src/main/java/com/shop/order/OrderInterface.java' }),
    // record 没有独立 SymbolKind：jdtls 报 Class / 少数实现报 Object，这里以服务为准。
    symbol({ name: 'OrderRecord', kind: 19, path: 'src/main/java/com/shop/order/OrderRecord.java' }),
    symbol({ name: 'OrderStruct', kind: 23, path: 'src/main/java/com/shop/order/OrderStruct.java' }),
    // 以下都不是类型：Classes 页签不该出现。
    symbol({ name: 'OrderMethod', kind: 6 }),
    symbol({ name: 'OrderField', kind: 8 }),
    symbol({ name: 'OrderConstructor', kind: 9 }),
    symbol({ name: 'OrderFunction', kind: 12 }),
    symbol({ name: 'OrderVariable', kind: 13 }),
    symbol({ name: 'OrderNoKind', kind: 0 }),
  ]
  const hits = classes.languageClassSearchHits(symbols, 'Order', 100)
  assert.deepEqual(
    [...hits.map((hit) => hit.title)].sort(),
    ['OrderClass', 'OrderEnum', 'OrderInterface', 'OrderRecord', 'OrderStruct'],
    'kind 过滤不对：只应保留 5/10/11/19/23 五种类型类',
  )
  for (const hit of hits) {
    assert.equal(hit.kind, 'class')
    assert.equal(hit.origin, 'language-service')
    assert.ok(hit.score > 0 && hit.score <= 100, `分数没有归一到 0..100：${String(hit.score)}`)
  }
})

test('★ 查询为空 / 不命中：语言服务结果为空（不把整份符号列表倒出来）', () => {
  const symbols = [symbol()]
  assert.deepEqual(classes.languageClassSearchHits(symbols, '', 100), [])
  assert.deepEqual(classes.languageClassSearchHits(symbols, 'Zzz', 100), [])
})

// ───────────────── ② jdt:// 符号映射 ─────────────────

test('★ jdt:// 符号保留：标题是类名、副标题是库来源、行号 1-based、目标是 class+uri', () => {
  const hits = classes.languageClassSearchHits(
    [
      // 内部类：jdt URI 是 Map$Entry.class，标题用 classSourceOf 的简单类名。
      symbol({ name: 'Entry', kind: 5, path: undefined, uri: 'jdt://contents/java.base/java.util/Map$Entry.class', line: 0 }),
    ],
    'E',
    100,
  )
  const entry = hits.find((hit) => hit.title === 'Entry')
  assert.ok(entry !== undefined, '内部类（jdt:// Map$Entry.class）没有保留')
  assert.equal(entry.subtitle, 'JDK · java.base', 'JDK 类副标题应是来源标签')
  assert.equal(entry.origin, 'language-service')
  assert.deepEqual(entry.target, {
    type: 'class',
    uri: 'jdt://contents/java.base/java.util/Map$Entry.class',
    line: 1,
  })

  // 用能同时命中两个类名的查询再验一次 jar 来源与 0-based → 1-based 行号。
  const jars = classes.languageClassSearchHits(
    [symbol({ name: 'StringUtils', kind: 5, path: undefined, uri: JAR_URI, line: 40 })],
    'String',
    100,
  )
  assert.equal(jars.length, 1)
  assert.equal(jars[0].title, 'StringUtils')
  assert.equal(jars[0].subtitle, 'commons-lang3-3.12.0', 'jar 类副标题应是 jar 文件名')
  assert.equal(jars[0].target.line, 41, 'LSP 的 0-based 行号没有换算成 1-based')
})

test('★ jdt:// 解析失败仍保留（标题退回符号名）；无路径且非 jdt:// 的目标丢弃', () => {
  const broken = classes.languageClassSearchHits(
    [
      symbol({
        name: 'BrokenOrder',
        kind: 5,
        path: undefined,
        container: 'com.shop.legacy',
        uri: 'jdt://contents/a.jar/x/Order.java',
      }),
    ],
    'Broken',
    100,
  )
  assert.equal(broken.length, 1, '解析失败但仍是类目标，应保留（打开时给可读提示）')
  assert.equal(broken[0].title, 'BrokenOrder', '解析失败时应退回符号名')
  assert.equal(broken[0].subtitle, 'com.shop.legacy', '解析失败时副标题退回容器名')
  assert.deepEqual(broken[0].target, {
    type: 'class',
    uri: 'jdt://contents/a.jar/x/Order.java',
    line: 10,
  })

  const noPath = classes.languageClassSearchHits(
    [symbol({ name: 'StrayOrder', kind: 5, path: undefined, uri: 'file:///elsewhere/StrayOrder.class' })],
    'Stray',
    100,
  )
  assert.deepEqual(noPath, [], '没有工作区路径、又不是 jdt:// 的目标打不开，不该出现在列表里')
})

// ───────────────── ③ 合并优先级 / 同名不同路径 / 稳定 ─────────────────

test('★ 合并：L3 > L2 > L1 按「名称+路径」去重；同名不同路径都保留；排序稳定', () => {
  const local = [classHit({ line: 1, score: 100, origin: 'local' })]
  const declaration = [classHit({ line: 8, score: 90, origin: 'local' })]
  const language = [classHit({ line: 12, score: 40, origin: 'language-service' })]

  const merged = classes.mergeClassHitLevels(
    { language, declaration, local },
    100,
  )
  assert.equal(merged.length, 1, '同名同路径三级结果没有去重')
  assert.equal(merged[0].target.line, 12, '语言服务没有优先（行号应取 L3 的）')
  assert.equal(merged[0].origin, 'language-service', '同键应保留语言服务结果（即使分数更低）')
  assert.equal(merged[0].score, 40, '合并优先级不该按分数高低来选')

  // 没有 L3 时：L2 > L1（声明行号更准）。
  const withoutLanguage = classes.mergeClassHitLevels({ declaration, local }, 100)
  assert.equal(withoutLanguage.length, 1)
  assert.equal(withoutLanguage[0].target.line, 8, 'L2 没有优先于 L1')

  // 同名不同路径都要保留，并按路径稳定排序。
  const multi = classes.mergeClassHitLevels(
    {
      language: [
        classHit({ title: 'Order', path: 'b/Order.java' }),
        classHit({ title: 'Order', path: 'a/Order.java' }),
      ],
    },
    100,
  )
  assert.deepEqual(
    multi.map((hit) => hit.target.path),
    ['a/Order.java', 'b/Order.java'],
    '同名不同路径没有全部保留 / 排序不稳定',
  )
  // 同一输入两次合并结果一致；limit 生效。
  const twice = classes.mergeClassHitLevels({ language, declaration, local }, 100)
  assert.deepEqual(twice.map((hit) => hit.id), merged.map((hit) => hit.id))
  assert.equal(classes.mergeClassHitLevels({ language, declaration, local }, 1).length, 1)
})

// ───────────────── ④ 数据源接线：与本地 L2 合并 ─────────────────

test('★ 数据源：语言服务结果与 L2 按名称+路径合并（一行）、方法丢弃、jdt:// 库类保留', async () => {
  const sessionId = 'sess-language-merge'
  const source = readyDeclarations([orderDeclaration({ line: 10 })])
  const api = languageApi(() => ({
    supported: true,
    symbols: [
      // 与 L2 同键：语言服务的行号（0-based 4 → 5）应胜出。
      symbol({ name: 'OrderService', kind: 5, path: ORDER_PATH, line: 4 }),
      // 同名不同包：都要保留。
      symbol({
        name: 'OrderService',
        kind: 5,
        path: 'src/main/java/com/shop/web/OrderService.java',
        uri: 'file:///repo/src/main/java/com/shop/web/OrderService.java',
        line: 2,
      }),
      // 方法：必须丢弃。
      symbol({ name: 'OrderServiceHelper', kind: 6, path: ORDER_PATH, line: 30 }),
      // 库类（jdt://）：必须保留并标出来源。
      symbol({ name: 'Order', kind: 5, path: undefined, uri: 'jdt://contents/commons-lang3-3.12.0.jar/org/shop/Order.class', line: 0 }),
    ],
  }))
  const contributor = await warmedContributor(
    {
      declarations: source,
      getEditorLanguageApi: () => api,
      getEditorLanguages: () => [javaLanguage()],
    },
    sessionId,
  )
  const batch = await contributor.search('Order', context(sessionId))

  const paths = batch.hits.filter((hit) => hit.target.type === 'class' && hit.target.path !== undefined)
  const byPath = new Map(paths.map((hit) => [hit.target.path, hit]))
  assert.equal(byPath.size, 2, '同名同路径没有去重，或同名不同路径被误删')
  assert.ok(byPath.has(ORDER_PATH))
  assert.ok(byPath.has('src/main/java/com/shop/web/OrderService.java'))

  const mergedService = byPath.get(ORDER_PATH)
  assert.equal(mergedService.target.line, 5, '与 L2 同键时应采用语言服务的行号')
  assert.equal(mergedService.origin, 'language-service')
  assert.equal(mergedService.subtitle, 'com.shop.order')

  assert.equal(
    batch.hits.some((hit) => hit.title === 'OrderServiceHelper'),
    false,
    '方法级符号混进了 Classes',
  )

  const library = batch.hits.find((hit) => hit.target.type === 'class' && hit.target.uri !== undefined)
  assert.ok(library !== undefined, '没有工作区路径的 jdt:// 库类被过滤掉了')
  assert.equal(library.title, 'Order')
  assert.equal(library.subtitle, 'commons-lang3-3.12.0', '库类没有标出来源')
  assert.equal(library.origin, 'language-service')
  assert.equal(library.target.type, 'class')
  assert.equal(library.target.line, 1, '库类行号应从 LSP 的 0-based 换算成 1-based')

  // signal / limit / 会话都透传给了语言服务（换查询 / 关窗能中止在途请求）。
  assert.ok(api.calls.length >= 1)
  assert.equal(api.calls[0].sessionId, sessionId)
  assert.equal(api.calls[0].limit, 100)
  assert.ok(api.calls[0].signal instanceof AbortSignal, '没有把 ctx.signal 传给 workspaceSymbols')
})

// ───────────────── ⑤ 降级：未装 / 未就绪 / 报错 / abort ─────────────────

test('★ 未装语言服务：批次与只有本地索引时完全一致（无 note 差异）', async () => {
  const sessionId = 'sess-language-absent'
  const source = readyDeclarations([orderDeclaration({ line: 10 })])
  // 旧行为：不接语言服务。
  const baseline = classes.createClassesContributor({ declarations: source })
  // 新行为：显式没有语言服务面（没装 runs 时就是这个状态）。
  const withoutService = classes.createClassesContributor({
    declarations: source,
    getEditorLanguageApi: () => undefined,
    getEditorLanguages: () => [],
  })
  // 预热：声明索引就绪、文件名索引落定，两次查询面对同样的本地状态。
  await baseline.search('Order', context(sessionId))
  await settle()
  const before = await baseline.search('Order', context(sessionId))
  const after = await withoutService.search('Order', context(sessionId))
  assert.deepEqual(after, before, '没有语言服务时结果 / note 与旧行为不一致')
  assert.equal(after.hits.length, 1)
  assert.equal(after.hits[0].target.line, 10, 'L2 结果应原样保留')
  assert.doesNotMatch(after.note ?? '', /语言服务|language service/iu, '没装语言服务不该额外给说明')
})

test('★ 语言服务报错 / 超时：空增强 + 中性 note，本地结果不丢、异常不抛给壳', async () => {
  const sessionId = 'sess-language-error'
  const source = readyDeclarations([orderDeclaration({ line: 10 })])
  const api = languageApi(() => {
    throw new TypeError('language service request timed out')
  })
  const contributor = await warmedContributor(
    {
      declarations: source,
      getEditorLanguageApi: () => api,
      getEditorLanguages: () => [javaLanguage()],
    },
    sessionId,
  )
  const batch = await contributor.search('Order', context(sessionId))
  assert.equal(batch.hits.length, 1, '语言服务报错不该把本地 L2 结果也弄丢')
  assert.equal(batch.hits[0].target.line, 10)
  assert.ok(
    (batch.note ?? '').includes(t('search.status.error')),
    `语言服务报错应给一句中性说明：${batch.note ?? '(无)'}`,
  )
  // 中性说明：不出现「语言服务不可用」这类把责任推给用户的红字。
  assert.doesNotMatch(batch.note ?? '', /语言服务不可用|language service is unavailable/iu)
})

test('★ 语言服务未就绪（索引中）：本地结果照常 + 「正在索引」中性说明', async () => {
  const sessionId = 'sess-language-indexing'
  const source = readyDeclarations([orderDeclaration({ line: 10 })])
  const api = languageApi(() => ({
    symbols: [],
    supported: false,
    phase: 'indexing',
    reason: 'the language service is still indexing',
  }))
  const contributor = await warmedContributor(
    {
      declarations: source,
      getEditorLanguageApi: () => api,
      getEditorLanguages: () => [javaLanguage()],
    },
    sessionId,
  )
  const batch = await contributor.search('Order', context(sessionId))
  assert.equal(batch.hits.length, 1, '未就绪时本地结果应照常')
  assert.ok(
    (batch.note ?? '').includes(t('search.status.languageIndexing')),
    `未就绪时应给「正在索引」说明：${batch.note ?? '(无)'}`,
  )
})

test('★ 语言服务答 supported:false（有服务却失败）：中性 note；没能力声明时安静降级', async () => {
  const sessionId = 'sess-language-unsupported'
  const source = readyDeclarations([orderDeclaration({ line: 10 })])

  // ① 语言表里确实有一路声明了 workspaceSymbols，服务却答 supported:false → 报错说明。
  const failing = languageApi(() => ({ symbols: [], supported: false, reason: 'request timed out' }))
  const withService = await warmedContributor(
    {
      declarations: source,
      getEditorLanguageApi: () => failing,
      getEditorLanguages: () => [javaLanguage()],
    },
    sessionId,
  )
  const failure = await withService.search('Order', context(sessionId))
  assert.equal(failure.hits.length, 1)
  assert.ok((failure.note ?? '').includes(t('search.status.error')))

  // ② 同一次 supported:false，但语言表里没有任何服务声明该能力（= 没装语言服务）→ 不加 note。
  const silent = await warmedContributor(
    {
      declarations: source,
      getEditorLanguageApi: () => failing,
      getEditorLanguages: () => [javaLanguage({ hasLanguageService: false })],
    },
    'sess-language-unsupported-silent',
  )
  const quiet = await silent.search('Order', context('sess-language-unsupported-silent'))
  assert.equal(quiet.hits.length, 1)
  assert.doesNotMatch(quiet.note ?? '', /语言服务|language service/iu, '没装语言服务时不该多一行说明')
})

test('★ 查询已 abort：不发请求、不加 note（关窗 / 换查询不是失败）', async () => {
  const sessionId = 'sess-language-abort'
  const source = readyDeclarations([orderDeclaration({ line: 10 })])
  const api = languageApi(() => ({ symbols: [], supported: true }))
  const contributor = await warmedContributor(
    {
      declarations: source,
      getEditorLanguageApi: () => api,
      getEditorLanguages: () => [javaLanguage()],
    },
    sessionId,
  )
  const callsBefore = api.calls.length
  const controller = new AbortController()
  controller.abort()
  const batch = await contributor.search('Order', context(sessionId, { signal: controller.signal }))
  assert.equal(api.calls.length, callsBefore, '查询已 abort 还在发语言服务请求')
  assert.equal(batch.hits.length, 1, 'abort 只该影响语言服务增强，本地结果照常')
  assert.doesNotMatch(batch.note ?? '', /语言服务|language service/iu, 'abort 不是失败，不该给说明')
})

// ───────────────── ⑤b 票 09：混合仓按语言 fan-out ─────────────────

test('★ 票 09：混合仓（Java + TS）按工作区实际语言 fan-out，两语言结果都出现', async () => {
  const sessionId = 'sess-multilang-mixed'
  try {
    resetWorkspace()
    installWorkspaceTree({
      '': [
        { name: 'OrderService.java', type: 'file' },
        { name: 'OrderModel.ts', type: 'file' },
      ],
    })
    const api = languageApi(({ languageId }) =>
      languageId === 'java'
        ? {
            supported: true,
            symbols: [
              symbol({ name: 'OrderService', path: 'OrderService.java', uri: 'file:///repo/OrderService.java', line: 9 }),
            ],
          }
        : {
            supported: true,
            symbols: [
              symbol({ name: 'OrderModel', kind: 11, path: 'OrderModel.ts', uri: 'file:///repo/OrderModel.ts', line: 2 }),
            ],
          },
    )
    await waitForNameIndex(sessionId)
    const ctx = context(sessionId)
    const contributor = classes.createClassesContributor({
      declarations: readyDeclarations([]),
      getEditorLanguageApi: () => api,
      getEditorLanguages: () => [javaLanguage(), typescriptLanguage()],
    })
    const batch = await contributor.search('Order', ctx)

    assert.deepEqual(
      api.calls.map((call) => call.languageId).sort(),
      ['java', 'typescript'],
      '没有按工作区实际出现的语言分别查询',
    )
    assert.equal(api.calls.length, 2, '混合仓应该每门语言各发一次请求')
    for (const call of api.calls) {
      assert.equal(call.sessionId, sessionId)
      assert.equal(call.query, 'Order')
      assert.equal(call.limit, 100)
      assert.equal(call.signal, ctx.signal, '各语言查询没有共用同一个取消信号')
    }
    const titles = batch.hits.map((hit) => hit.title)
    assert.ok(titles.includes('OrderService'), 'Java 语言服务的结果缺失')
    assert.ok(titles.includes('OrderModel'), 'TS 语言服务的结果缺失')
    // L1（文件名 OrderService.java）与 L3 同键去重：一行，且语言服务优先。
    const merged = batch.hits.filter((hit) => hit.title === 'OrderService')
    assert.equal(merged.length, 1, '同名同路径的 L1 / L3 结果没有去重')
    assert.equal(merged[0].origin, 'language-service')
    assert.doesNotMatch(batch.note ?? '', /语言服务|language service/iu)
  } finally {
    resetWorkspace()
  }
})

test('★ 票 09：单语言工作区只发一次请求（纯 Java 仓不因装了 TS 服务去查它）', async () => {
  const sessionId = 'sess-multilang-single'
  try {
    resetWorkspace()
    installWorkspaceTree({ '': [{ name: 'OrderService.java', type: 'file' }] })
    const api = languageApi(() => ({
      supported: true,
      symbols: [
        symbol({ name: 'OrderService', path: 'OrderService.java', uri: 'file:///repo/OrderService.java', line: 4 }),
      ],
    }))
    await waitForNameIndex(sessionId)
    const contributor = classes.createClassesContributor({
      declarations: readyDeclarations([]),
      getEditorLanguageApi: () => api,
      getEditorLanguages: () => [javaLanguage(), typescriptLanguage()],
    })
    const batch = await contributor.search('Order', context(sessionId))
    assert.equal(api.calls.length, 1, '纯 Java 仓却对多门语言发了请求（把用不上的服务拉起来了）')
    assert.equal(api.calls[0].languageId, 'java', '单语言工作区没有路由到实际存在的语言')
    assert.ok(
      batch.hits.some((hit) => hit.title === 'OrderService' && hit.origin === 'language-service'),
      '单语言工作区的语言服务结果缺失',
    )
  } finally {
    resetWorkspace()
  }
})

test('★ 票 09：某门语言失败只丢自己，其它语言结果照常合并', async () => {
  const sessionId = 'sess-multilang-partial'
  try {
    resetWorkspace()
    installWorkspaceTree({
      '': [
        { name: 'OrderService.java', type: 'file' },
        { name: 'OrderModel.ts', type: 'file' },
      ],
    })
    const api = languageApi(({ languageId }) => {
      if (languageId === 'java') throw new TypeError('java language service timed out')
      return {
        supported: true,
        symbols: [
          symbol({ name: 'OrderModel', kind: 11, path: 'OrderModel.ts', uri: 'file:///repo/OrderModel.ts', line: 2 }),
        ],
      }
    })
    await waitForNameIndex(sessionId)
    const contributor = classes.createClassesContributor({
      declarations: readyDeclarations([]),
      getEditorLanguageApi: () => api,
      getEditorLanguages: () => [javaLanguage(), typescriptLanguage()],
    })
    const batch = await contributor.search('Order', context(sessionId))
    assert.equal(api.calls.length, 2, '混合仓应该两门语言都查')
    assert.ok(
      batch.hits.some((hit) => hit.title === 'OrderModel'),
      'TS 的结果被 Java 的失败连累了',
    )
    // Java 那一路失败只丢增强；L1（文件名）结果照常。
    const localJava = batch.hits.find((hit) => hit.title === 'OrderService')
    assert.ok(localJava !== undefined, '语言服务失败把本地文件名结果也弄丢了')
    assert.equal(localJava.origin, 'local')
    assert.ok((batch.note ?? '').includes(t('search.status.error')), '某一路失败应给一句中性说明')
  } finally {
    resetWorkspace()
  }
})

test('★ 票 09：装了服务但工作区没有该语言文件 / 服务没声明能力 → 安静降级、不发请求', async () => {
  const sessionId = 'sess-multilang-quiet'
  try {
    resetWorkspace()
    installWorkspaceTree({ '': [{ name: 'OrderService.java', type: 'file' }] })
    const api = languageApi(() => {
      throw new Error('没有可查的语言服务时不该被调用')
    })
    await waitForNameIndex(sessionId)
    const contributor = classes.createClassesContributor({
      declarations: readyDeclarations([]),
      getEditorLanguageApi: () => api,
      // java 注册了但没有服务；typescript 有服务、可工作区里没有 .ts 文件。
      getEditorLanguages: () => [javaLanguage({ hasLanguageService: false }), typescriptLanguage()],
    })
    const batch = await contributor.search('Order', context(sessionId))
    assert.equal(api.calls.length, 0, '没有可查的语言服务时不该发请求')
    assert.ok(
      batch.hits.some((hit) => hit.title === 'OrderService' && hit.origin === 'local'),
      '没有语言服务时本地文件名结果应该照常',
    )
    assert.doesNotMatch(batch.note ?? '', /语言服务|language service/iu, '没装语言服务不该多一行说明')
  } finally {
    resetWorkspace()
  }
})

test('★ 票 09：文件名索引还没就绪时保持旧的一次查询（不带 languageId）', async () => {
  const sessionId = 'sess-multilang-legacy'
  try {
    // 故意不装工作区读面：文件名索引立刻失败为空（entries 为空）——无法判断语言。
    resetWorkspace()
    const api = languageApi(() => ({ supported: true, symbols: [symbol()] }))
    const contributor = classes.createClassesContributor({
      declarations: readyDeclarations([]),
      getEditorLanguageApi: () => api,
      getEditorLanguages: () => [javaLanguage(), typescriptLanguage()],
    })
    const batch = await contributor.search('Order', context(sessionId))
    assert.equal(api.calls.length, 1, '无法判断工作区语言时应保持旧的一次查询')
    assert.equal(api.calls[0].languageId, undefined, '旧的一次查询不能带 languageId（旧宿主不认识这个参数）')
    assert.ok(batch.hits.some((hit) => hit.title === 'OrderService'))
  } finally {
    resetWorkspace()
  }
})

// ───────────────── ⑥ 打开：jdt:// 类目标继续走只读类源码页签（v2 文档端点） ─────────────────

test('★ 点开 jdt:// 类目标：打开只读类源码页签（v2 文档端点）', () => {
  tabs.closeAllTabs()
  try {
    const outcome = open.openSearchTarget('sess-open-class', { type: 'class', uri: JDK_URI, line: 3 })
    assert.equal(outcome.ok, true)
    assert.equal(tabs.fileTabsState().pinned.length, 1, '应创建一个 jdt 文档页签')
    assert.equal(tabs.fileTabsState().pinned[0].target.document?.provider, 'jdt')
    assert.equal(tabs.fileTabsState().pinned[0].target.path, JDK_URI)
  } finally {
    tabs.closeAllTabs()
  }
})

test('★ 点不开的类目标给可读 note：坏 jdt URI / 非 jdt URI / 空目标都不静默', () => {
  const broken = open.openSearchTarget('sess-open-bad', {
    type: 'class',
    uri: 'jdt://contents/a.jar/x/Order.java',
    line: 1,
  })
  assert.equal(broken.ok, false)
  assert.ok((broken.note ?? '').length > 0, '坏 jdt:// URI 没有可读原因（点下去会没反应）')

  const nonJdt = open.openSearchTarget('sess-open-bad', {
    type: 'class',
    uri: 'file:///elsewhere/StrayOrder.class',
    line: 1,
  })
  assert.equal(nonJdt.ok, false)
  assert.ok((nonJdt.note ?? '').length > 0, '非 jdt:// 且无工作区路径的类目标没有可读原因')

  const empty = open.openSearchTarget('sess-open-bad', { type: 'class', line: 1 })
  assert.equal(empty.ok, false)
  assert.ok((empty.note ?? '').length > 0, '既没路径也没 URI 的类目标没有可读原因')
})

// 用例之间互相隔离：别把一个测试的页签 / 假工作区带进下一个。
test.after(() => {
  tabs.closeAllTabs()
  resetWorkspace()
})
