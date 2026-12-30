// 票 06：**对标 Java 的类搜索验收**（Python / TypeScript / Go，关掉语言服务）。
//
// 这不是又一个「纯函数单测」：数据来自真实夹具（`.fixtures/python-real`、
// `.fixtures/go-real`、`.fixtures/node-app`），用 shared 的 `parseFileDeclarations`
// 抽出声明，再走**真实的客户端链路**（`createDeclarationsSource` → 缓存 →
// `createClassesContributor` → 合并后的结果）。
//
// 为什么**不注入 `getEditorLanguageApi`**：spec 的可验收目标第 8 条是「未装任何
// 语言服务，全流程可用」。默认 getter 在没有 runs 注册语言服务时就是
// `undefined`，所以这一整份文件跑的就是「没装 jdtls / pyright / tsserver」的链路；
// 断言所有结果 `origin === 'local'` 就是「language 层为空」的外部证据。
//
// Java 的逐字回归不在这里重写断言：既有 `search-classes.test.mjs` 一条没改，
// 它继续钉 L1 白名单 / 合并优先级 / 排序 / 空查询。本文件只负责新语言的对标。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { installDom } from './dom.mjs'

installDom()

const shared = await import('@zhangzhian/dsh-ide-shared/search')
const declarationsModule = await import('../../.scratch/client/client/search/declarations.js')
const classes = await import('../../.scratch/client/client/search/contributors/classes.js')
const filesContributor = await import('../../.scratch/client/client/search/contributors/files.js')
const editorLanguage = await import('../../.scratch/client/client/editor/editor-language.js')

/** 仓库根下的 `.fixtures/`。 */
const FIXTURES = fileURLToPath(new URL('../../../../../.fixtures/', import.meta.url))

/** 三份夹具在「虚拟工作区」里的相对路径（限定名由它推导）。 */
const PYTHON_PATH = 'app/models.py'
const GO_PATH = 'internal/model/model.go'
const TYPESCRIPT_PATH = 'src/types.ts'

/**
 * 读一份夹具，用 shared 的真实解析器抽声明。
 *
 * @param fixture - `.fixtures/` 下的相对路径。
 * @param path - 这份文件在虚拟工作区里的相对路径。
 * @returns `DeclarationHit[]`（与宿主 `/declarations` 线上形状一致）。
 */
function declarationsOf(fixture, path) {
  const text = readFileSync(join(FIXTURES, fixture), 'utf8')
  const extension = shared.extensionOfPath(path)
  assert.ok(extension !== undefined, `夹具路径没有扩展名：${path}`)
  return shared.parseFileDeclarations(path, text).map((declaration) => ({
    name: declaration.name,
    kind: declaration.kind,
    path,
    line: declaration.line,
    language: extension.slice(1),
    ...(declaration.container === undefined ? {} : { container: declaration.container }),
  }))
}

const PYTHON = declarationsOf('python-real/app/models.py', PYTHON_PATH)
const GO = declarationsOf('go-real/internal/model/model.go', GO_PATH)
const TYPESCRIPT = declarationsOf('node-app/src/types.ts', TYPESCRIPT_PATH)

/**
 * 造一份宿主 `/declarations` 响应（索引已经 warm）。
 *
 * @param declarations - 声明列表。
 * @param overrides - 覆盖字段。
 * @returns DeclarationsPayload。
 */
function payloadOf(declarations, overrides = {}) {
  const byLanguage = {}
  for (const declaration of declarations) {
    byLanguage[declaration.language] = (byLanguage[declaration.language] ?? 0) + 1
  }
  return {
    declarations,
    version: 1,
    phase: 'warm',
    building: false,
    truncated: false,
    complete: true,
    scanned: declarations.length,
    byLanguage,
    ...overrides,
  }
}

/**
 * 造一个已经预取完成的声明索引缓存（假 fetch，不起 HTTP）。
 *
 * @param sessionId - 会话 id。
 * @param declarations - 这份「宿主索引」里的声明。
 * @returns `DeclarationsSource`。
 */
async function warmDeclarations(sessionId, declarations) {
  const body = JSON.stringify(payloadOf(declarations))
  const source = declarationsModule.createDeclarationsSource({
    fetch: async () =>
      new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
  })
  // 预取：会话就绪 / 文件面板挂载时就是这么先把索引建起来的。
  source.ensureDeclarations(sessionId)
  await settle()
  assert.equal(source.ensureDeclarations(sessionId).status, 'ready', '声明索引没有预取成功')
  return source
}

/** 等若干轮事件循环，让后台 fetch / 扫描的微任务都落定。 */
async function settle() {
  for (let index = 0; index < 4; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/**
 * 预热文件名索引：测试环境没有 Remote 读面，扫描会很快以「错误快照」结束。
 * 这和真实工作区里「索引已结束」同态，不会让数据源一直 `retryable`。
 *
 * @param sessionId - 会话 id。
 */
async function warmNameIndex(sessionId) {
  filesContributor.ensureNameIndexSnapshot(sessionId)
  await settle()
}

/** 一个查询上下文。 */
function context(sessionId) {
  return { sessionId, limit: 100, signal: new AbortController().signal }
}

/**
 * 在结果里按主标题找一条（找不到时给出可读的失败信息）。
 *
 * @param batch - 一次搜索的批次。
 * @param title - 类名。
 * @returns 命中的结果。
 */
function hitNamed(batch, title) {
  const hit = batch.hits.find((entry) => entry.title === title)
  assert.ok(hit !== undefined, `结果里没有「${title}」：${batch.hits.map((entry) => entry.title).join(', ')}`)
  return hit
}

// ─────────────────────────── Python：class 声明 ───────────────────────────

test('★ Python：Order 命中 class Order，行号 = 声明行，副标题 = 模块路径', async () => {
  const sessionId = 'parity-python'
  const source = await warmDeclarations(sessionId, PYTHON)
  await warmNameIndex(sessionId)
  const contributor = classes.createClassesContributor({ declarations: source })

  // 前置：夹具里 Order 确实是 class 声明（不是文件名层碰巧命中）。
  assert.equal(PYTHON.find((entry) => entry.name === 'Order')?.kind, 'class')

  const batch = await contributor.search('Order', context(sessionId))
  const hit = hitNamed(batch, 'Order')
  assert.equal(hit.target.type, 'class')
  assert.equal(hit.target.path, PYTHON_PATH)
  assert.equal(hit.target.line, 15, '行号必须落在 class Order 那一行（夹具第 15 行）')
  assert.equal(hit.subtitle, 'app.models', 'Python 副标题应是模块路径 app.models')
  assert.equal(hit.origin, 'local', '没有语言服务时结果必须来自本地索引')
  assert.match(hit.id, /^class:app\/models\.py:15$/u, 'id 要带声明行，一个文件多个类型才唯一')

  // 大小写不敏感：查询词本身不该影响命中。
  assert.equal(hitNamed(await contributor.search('order', context(sessionId)), 'Order').target.line, 15)

  // 一个文件多个类型都出现：Order / Line / Total 同在 models.py，行号各不相同。
  const lineHit = hitNamed(await contributor.search('Line', context(sessionId)), 'Line')
  const totalHit = hitNamed(await contributor.search('Total', context(sessionId)), 'Total')
  assert.deepEqual(
    [lineHit.target.path, lineHit.target.line, totalHit.target.path, totalHit.target.line],
    [PYTHON_PATH, 18, PYTHON_PATH, 21],
    '同一文件的多个类要么漏、要么行号串了',
  )

  // 驼峰首字母（对标 Java 的 OS → OrderService）：AM → AuditMixin。
  assert.equal(hitNamed(await contributor.search('AM', context(sessionId)), 'AuditMixin').target.line, 8)

  // 限定名查询：app.models.Order 只该命中这一个模块里的 Order。
  const qualified = await contributor.search('app.models.Order', context(sessionId))
  assert.deepEqual(
    qualified.hits.map((entry) => entry.target.path),
    [PYTHON_PATH],
    '限定名过滤没有收敛到 Python 模块路径',
  )
})

// ─────────────────────────── TypeScript：interface / type ───────────────────────────

test('★ TypeScript：Order / OrderId 命中 interface / type，副标题是相对目录', async () => {
  const sessionId = 'parity-typescript'
  const source = await warmDeclarations(sessionId, TYPESCRIPT)
  await warmNameIndex(sessionId)
  const contributor = classes.createClassesContributor({ declarations: source })

  // 前置：这两个名字都不是 `class Foo`，文件名层（types.ts）根本帮不上忙。
  assert.equal(TYPESCRIPT.find((entry) => entry.name === 'Order')?.kind, 'interface')
  assert.equal(TYPESCRIPT.find((entry) => entry.name === 'OrderId')?.kind, 'type')

  const order = hitNamed(await contributor.search('Order', context(sessionId)), 'Order')
  assert.equal(order.target.path, TYPESCRIPT_PATH)
  assert.equal(order.target.line, 6, 'interface Order 在夹具第 6 行')
  assert.equal(order.subtitle, 'src')

  const orderId = hitNamed(await contributor.search('OrderId', context(sessionId)), 'OrderId')
  assert.equal(orderId.target.line, 10, 'type OrderId 在夹具第 10 行')
  assert.equal(orderId.subtitle, 'src')

  // 命名空间 / 环境模块里的类型也进索引（正则规则的数据行覆盖到了）。
  assert.equal(hitNamed(await contributor.search('Settings', context(sessionId)), 'Settings').target.line, 13)
  assert.equal(
    hitNamed(await contributor.search('RuntimeConfig', context(sessionId)), 'RuntimeConfig').target.line,
    19,
  )

  // 类表达式按绑定名进 Classes（不是内部类名）。
  assert.equal(hitNamed(await contributor.search('OrderFactory', context(sessionId)), 'OrderFactory').target.line, 24)

  // 限定名：src 是相对目录。
  assert.deepEqual(
    (await contributor.search('src.OrderId', context(sessionId))).hits.map((entry) => entry.target.path),
    [TYPESCRIPT_PATH],
  )
})

// ─────────────────────────── Go：泛型 / 分组声明 / 包名 ───────────────────────────

test('★ Go：泛型 Set 与分组声明里的类型命中，副标题是包名（目录末段）', async () => {
  const sessionId = 'parity-go'
  const source = await warmDeclarations(sessionId, GO)
  await warmNameIndex(sessionId)
  const contributor = classes.createClassesContributor({ declarations: source })

  // 前置：Set 是带类型参数的泛型 struct，Line / Saver 在 `type ( … )` 分组里。
  assert.equal(GO.find((entry) => entry.name === 'Set')?.kind, 'struct')
  assert.equal(GO.find((entry) => entry.name === 'Line')?.kind, 'struct')
  assert.equal(GO.find((entry) => entry.name === 'Saver')?.kind, 'interface')

  const set = hitNamed(await contributor.search('Set', context(sessionId)), 'Set')
  assert.equal(set.target.path, GO_PATH)
  assert.equal(set.target.line, 15, '泛型 Set 的声明行是夹具第 15 行')
  assert.equal(set.subtitle, 'model', 'Go 副标题应是包名（目录末段）')

  const line = hitNamed(await contributor.search('Line', context(sessionId)), 'Line')
  assert.equal(line.target.line, 25, '分组声明里的 Line 在夹具第 25 行')
  assert.equal(line.subtitle, 'model')

  const saver = hitNamed(await contributor.search('Saver', context(sessionId)), 'Saver')
  assert.equal(saver.target.line, 29)
  assert.equal(saver.subtitle, 'model')

  // 分组里的泛型别名 / 函数类型同样是用户会跳过去的类型名。
  for (const [name, expectedLine] of [
    ['Pair', 33],
    ['Middleware', 35],
  ]) {
    const hit = hitNamed(await contributor.search(name, context(sessionId)), name)
    assert.equal(hit.target.line, expectedLine)
  }

  // 限定名：model 是目录末段，不是 internal.model。
  assert.deepEqual(
    (await contributor.search('model.Set', context(sessionId))).hits.map((entry) => entry.target.path),
    [GO_PATH],
  )
})

// ─────────────────────────── 多语言工作区：互不挤掉 ───────────────────────────

test('★ 三语言混在一个工作区：Order / Line 的每份声明都出现，不互相挤掉', async () => {
  const sessionId = 'parity-mixed'
  const all = [...PYTHON, ...GO, ...TYPESCRIPT]
  const source = await warmDeclarations(sessionId, all)
  await warmNameIndex(sessionId)
  const contributor = classes.createClassesContributor({ declarations: source })

  const orders = await contributor.search('Order', context(sessionId))
  const orderPaths = orders.hits
    .filter((hit) => hit.title === 'Order')
    .map((hit) => hit.target.path)
    .sort()
  assert.deepEqual(
    orderPaths,
    [PYTHON_PATH, GO_PATH, TYPESCRIPT_PATH].sort(),
    '三语言里的 Order 没有全部出现（被大语言挤掉了）',
  )
  assert.equal(new Set(orders.hits.map((hit) => hit.id)).size, orders.hits.length, '结果 id 必须唯一')

  // 同名的 Line 在 Python（嵌套类）与 Go（分组声明）里都有，两份都要保留。
  const lines = (await contributor.search('Line', context(sessionId))).hits
    .filter((hit) => hit.title === 'Line')
    .map((hit) => `${hit.target.path}:${String(hit.target.line)}`)
    .sort()
  assert.deepEqual(lines, [`${PYTHON_PATH}:18`, `${GO_PATH}:25`].sort())

  // 副标题按语言各自成立，同一个列表里可以混着三种写法。
  const subtitles = new Map(
    orders.hits.filter((hit) => hit.title === 'Order').map((hit) => [hit.target.path, hit.subtitle]),
  )
  assert.equal(subtitles.get(PYTHON_PATH), 'app.models')
  assert.equal(subtitles.get(GO_PATH), 'model')
  assert.equal(subtitles.get(TYPESCRIPT_PATH), 'src')
})

// ─────────────────────────── 关掉语言服务 ───────────────────────────

test('★ 没有语言服务：language 层为空（没有 language-service 结果），三种语言的结果仍非空', async () => {
  // 这就是「不装 provider 也能搜类」：v2 注册表 / provider 目录为空，API 实例仍在但安静降级。
  assert.ok(editorLanguage.getEditorLanguageApi() !== undefined, 'v2 编辑器 API 实例始终可用')
  assert.deepEqual([...editorLanguage.getEditorLanguages()], [], '测试进程里不该有语言声明')
  assert.equal(
    (await editorLanguage.getEditorLanguageApi().status('s-1', 'src/A.java')).phase,
    'stopped',
    '没有 provider 时状态为 stopped',
  )

  const sessionId = 'parity-no-language-service'
  const source = await warmDeclarations(sessionId, [...PYTHON, ...GO, ...TYPESCRIPT])
  await warmNameIndex(sessionId)
  const contributor = classes.createClassesContributor({ declarations: source })

  for (const [query, title] of [
    ['Customer', 'Customer'],
    ['OrderId', 'OrderId'],
    ['Set', 'Set'],
  ]) {
    const batch = await contributor.search(query, context(sessionId))
    const hit = hitNamed(batch, title)
    assert.equal(hit.origin, 'local', '没有语言服务时出现了语言服务结果')
    assert.equal(
      batch.hits.some((entry) => entry.origin === 'language-service'),
      false,
      'language 层不该有结果（那说明语言服务被意外注册了）',
    )
    assert.doesNotMatch(batch.note ?? '', /语言服务/u, '没有语言服务时不该出现语言服务相关的提示')
  }
})
