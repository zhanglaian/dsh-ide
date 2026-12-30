// 票 05：**限定名查询 + 副标题数据化**（Classes 三级结果共用一套规则）。
//
// 背景：Java 的包名是唯一「限定名」来源时，副标题一律是点分路径（`internal.orders`
// 这种 Java 味的东西在 Go 里根本不存在）；查询里的 `.` 也只能靠 matchText 当地
// 普通字符匹配。本文件钉住：
//
//   ① 副标题按语言给限定名（Java 包名 / Python 模块路径 / Go 目录末段 / TS 相对
//      目录），L1 / L2 / L3 三条路径一致 —— 同名不同限定名仍可区分；
//   ② 查询含 `.` 时按**最后一个** `.` 拆成 (qualifier, name)：name 走现有
//      matchText，命中后 qualifier 做大小写不敏感的**后缀**过滤；
//   ③ 没有 `.` 的查询逐字不变（限定名逻辑不参与，结果与今天完全一致）。
//
// 被测代码是 `tsc` 编译到 `.scratch/client/` 的产物（和其它客户端测试一致）；
// 这里只调数据源导出的纯函数，不起 HTTP、不连语言服务。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()

const classes = await import('../../.scratch/client/client/search/contributors/classes.js')

/** 一条名字索引条目。 */
function entry(name, path, kind = 'file', depth = 1) {
  return { name, path, kind, depth }
}

/** 一条声明（宿主 `/declarations` 响应的元素）。 */
function declaration(overrides = {}) {
  return {
    name: 'Order',
    kind: 'class',
    path: 'a/Order.java',
    line: 1,
    language: 'java',
    ...overrides,
  }
}

/** 一条语言服务工作区符号。 */
function symbol(overrides = {}) {
  return { name: 'Order', kind: 5, uri: 'file:///x', line: 0, character: 0, ...overrides }
}

// ─────────────────── ① 副标题：按语言给限定名 ───────────────────

test('★ L2 副标题：Python 模块路径 / Go 目录末段 / TS 相对目录 / Java 包名', () => {
  const declarations = [
    declaration({ name: 'Order', path: 'app/services/orders.py', line: 1, language: 'py' }),
    declaration({ name: 'Order', path: 'internal/orders/service.go', line: 3, language: 'go' }),
    declaration({ name: 'Order', path: 'src/app/order.ts', line: 1, language: 'ts' }),
    declaration({ name: 'Order', path: 'src/main/java/com/shop/Order.java', line: 1, language: 'java' }),
  ]
  const hits = classes.declarationSearchHits(declarations, 'Order', 10)
  const subtitleOf = (path) => hits.find((hit) => hit.target.path === path)?.subtitle

  assert.equal(subtitleOf('app/services/orders.py'), 'app.services.orders', 'Python 副标题应是模块路径')
  assert.equal(
    subtitleOf('internal/orders/service.go'),
    'orders',
    'Go 副标题应是目录末段（不是 Java 味的 internal.orders）',
  )
  assert.equal(subtitleOf('src/app/order.ts'), 'src/app', 'TS 副标题应保留相对目录里的 /')
  assert.equal(subtitleOf('src/main/java/com/shop/Order.java'), 'com.shop', 'Java 仍是包名（逐字不变）')

  // 同名不同限定名必须能靠副标题区分 —— 这正是副标题存在的理由。
  assert.equal(new Set(hits.map((hit) => hit.subtitle)).size, 4)
})

test('★ L1 副标题也走 qualifierOf：Java 包名逐字不变', () => {
  const candidates = classes.classCandidatesOf([
    entry('OrderService.java', 'src/main/java/com/shop/order/OrderService.java'),
    entry('Shop.scala', 'app/scala/Shop.scala'),
    entry('Money.cs', 'lib/models/Money.cs'),
  ])
  assert.deepEqual(
    candidates.map((candidate) => candidate.qualifier),
    ['com.shop.order', 'app.scala', 'lib.models'],
  )
})

test('★ L3 副标题也走 qualifierOf：Go 的 internal/orders 显示成 orders', () => {
  const symbols = [
    symbol({ name: 'Order', path: 'internal/orders/service.go', uri: 'file:///repo/internal/orders/service.go' }),
    symbol({ name: 'Order', path: 'app/services/orders.py', uri: 'file:///repo/app/services/orders.py' }),
  ]
  const hits = classes.languageClassSearchHits(symbols, 'Order', 10)
  assert.deepEqual(
    hits.map((hit) => hit.subtitle),
    ['app.services.orders', 'orders'],
  )
})

// ─────────────────── ② 限定名查询：拆 + 后缀过滤 ───────────────────

test('★ 同名不同限定名：orders.Order 与 billing.Order 互相区分（大小写不敏感）', () => {
  const declarations = [
    declaration({ name: 'Order', path: 'internal/orders/service.go', language: 'go' }),
    declaration({ name: 'Order', path: 'internal/billing/service.go', language: 'go' }),
  ]
  const all = classes.declarationSearchHits(declarations, 'Order', 10)
  assert.equal(all.length, 2, '没有限定名时两条都要在')

  const orders = classes.declarationSearchHits(declarations, 'orders.Order', 10)
  assert.deepEqual(
    orders.map((hit) => hit.target.path),
    ['internal/orders/service.go'],
    'orders.Order 只该命中 orders 包',
  )
  const upper = classes.declarationSearchHits(declarations, 'ORDERS.order', 10)
  assert.equal(upper.length, 1, '限定名 / 类名都必须大小写不敏感')

  const billing = classes.declarationSearchHits(declarations, 'billing.Order', 10)
  assert.deepEqual(
    billing.map((hit) => hit.target.path),
    ['internal/billing/service.go'],
  )
})

test('★ 限定名加权：精确限定名排在段后缀命中前面（同名同类）', () => {
  const declarations = [
    declaration({ name: 'Order', path: 'com/shop/orders/Order.java', line: 1 }),
    declaration({ name: 'Order', path: 'orders/Order.java', line: 2 }),
  ]
  const hits = classes.declarationSearchHits(declarations, 'orders.Order', 10)
  assert.deepEqual(
    hits.map((hit) => hit.target.path),
    ['orders/Order.java', 'com/shop/orders/Order.java'],
    '精确限定名（orders）应排在段后缀（com.shop.orders）前面',
  )
  assert.ok(
    hits[0].score > hits[1].score,
    `限定名加权没进分数：${hits.map((hit) => hit.score).join(' / ')}`,
  )
})

test('★ 限定名加权只在用户输了限定名时生效：只输 Order 时分数 / 顺序与改动前一致', () => {
  const declarations = [
    declaration({ name: 'Order', path: 'app/orders/Order.java', line: 1 }),
    declaration({ name: 'Order', path: 'app/services/orders/Order.java', line: 2 }),
  ]
  // 输了限定名：只有限定名吻合的那条（过滤仍然生效），且精确命中排前。
  assert.deepEqual(
    classes.declarationSearchHits(declarations, 'app.services.orders.Order', 10).map(
      (hit) => hit.target.path,
    ),
    ['app/services/orders/Order.java'],
  )
  // 没输限定名：分数完全来自 matchText，顺序与改动前一致（同名按路径）。
  assert.deepEqual(
    classes.declarationSearchHits(declarations, 'Order', 10).map((hit) => [hit.score, hit.target.path]),
    [
      [100, 'app/orders/Order.java'],
      [100, 'app/services/orders/Order.java'],
    ],
  )
})

test('★ Python：app.services.Order 命中包（__init__），模块全名 / 末段都能过滤', () => {
  const declarations = [
    declaration({ name: 'Order', path: 'app/services/__init__.py', language: 'py' }),
    declaration({ name: 'Order', path: 'app/services/orders.py', language: 'py' }),
    declaration({ name: 'Order', path: 'app/billing/orders.py', language: 'py' }),
  ]
  // `__init__.py` 的限定名就是它所在的包，所以 `app.services.Order` 命中它。
  assert.deepEqual(
    classes.declarationSearchHits(declarations, 'app.services.Order', 10).map((hit) => hit.target.path),
    ['app/services/__init__.py'],
  )
  // 模块路径全名精确命中。
  assert.deepEqual(
    classes.declarationSearchHits(declarations, 'app.billing.orders.Order', 10).map((hit) => hit.target.path),
    ['app/billing/orders.py'],
  )
  // 末段后缀：`orders` 命中两个 orders 模块，`services` 不是它们的末段，不该混进来。
  assert.deepEqual(
    classes.declarationSearchHits(declarations, 'orders.Order', 10).map((hit) => hit.target.path),
    ['app/billing/orders.py', 'app/services/orders.py'],
  )
  // 类名不命中时，限定名再对也不出结果。
  assert.deepEqual(classes.declarationSearchHits(declarations, 'app.services.Nope', 10), [])
})

test('★ TS：src/app.Order 用相对目录过滤（保留 /）', () => {
  const declarations = [
    declaration({ name: 'Order', path: 'src/app/order.ts', language: 'ts' }),
    declaration({ name: 'Order', path: 'src/admin/order.ts', language: 'ts' }),
  ]
  assert.deepEqual(
    classes.declarationSearchHits(declarations, 'src/app.Order', 10).map((hit) => hit.target.path),
    ['src/app/order.ts'],
  )
  assert.deepEqual(
    classes.declarationSearchHits(declarations, 'admin.Order', 10).map((hit) => hit.target.path),
    ['src/admin/order.ts'],
    '限定名按路径段做后缀匹配，admin 不该命中 app',
  )
})

test('★ L1：限定名按包名过滤，根目录下的类在用户输了限定名时被排除', () => {
  const entries = [
    entry('Order.java', 'com/shop/Order.java'),
    entry('Order.java', 'com/billing/Order.java'),
    entry('Order.java', 'Order.java'),
  ]
  assert.deepEqual(
    classes.classSearchHits(entries, 'shop.Order', 10).map((hit) => hit.target.path),
    ['com/shop/Order.java'],
  )
  // 没有限定名：三条都在（根目录的类不能被平白丢掉）。
  assert.equal(classes.classSearchHits(entries, 'Order', 10).length, 3)
})

test('★ L3：限定名过滤同样生效；只有 jdt:// 的库类在用户输限定名时按匹配不上处理', () => {
  const symbols = [
    symbol({
      name: 'Order',
      path: 'internal/orders/service.go',
      uri: 'file:///repo/internal/orders/service.go',
    }),
    symbol({
      name: 'Order',
      path: 'internal/billing/service.go',
      uri: 'file:///repo/internal/billing/service.go',
    }),
    symbol({ name: 'Order', uri: 'jdt://contents/java.base/java/util/Order.class' }),
  ]
  assert.equal(classes.languageClassSearchHits(symbols, 'Order', 10).length, 3, '没限定名时三条都在')
  const filtered = classes.languageClassSearchHits(symbols, 'orders.Order', 10)
  assert.deepEqual(
    filtered.map((hit) => hit.target.path ?? hit.target.uri),
    ['internal/orders/service.go'],
    '有路径的按限定名过滤，jdt:// 没有限定名就保留不了（用户已经输了限定名）',
  )
})

// ─────────────────── ③ 无 `.` 查询逐字不变 ───────────────────

test('★ 没有限定名时结果逐字不变：与拆分逻辑引入前的排序 / 分数 / 高亮一致', () => {
  const declarations = [
    declaration({ name: 'OrderService', path: 'a/OrderService.java' }),
    declaration({ name: 'Order', path: 'b/Order.java' }),
  ]
  const hits = classes.declarationSearchHits(declarations, 'Order', 10)
  assert.deepEqual(
    hits.map((hit) => [hit.title, hit.score, hit.subtitle]),
    [
      ['Order', 100, 'b'],
      ['OrderService', 82, 'a'],
    ],
  )
  // 高亮区间与 matchText 完全一致（精确命中是整段）。
  assert.deepEqual(hits[0].ranges, [{ start: 0, end: 5 }])
})

test('★ 只有尾部 `.`（类名为空）：不出结果，不退回「拿整串当类名」', () => {
  const declarations = [declaration({ name: 'Order', path: 'a/Order.java' })]
  assert.deepEqual(classes.declarationSearchHits(declarations, 'app.services.', 10), [])
  assert.deepEqual(classes.declarationSearchHits(declarations, '.', 10), [])
})
