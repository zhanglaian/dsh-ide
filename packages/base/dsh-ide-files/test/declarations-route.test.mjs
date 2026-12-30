// 声明索引路由（`GET /devtools-files/declarations`）的测试。
//
// 两类断言分开放：
//
//   · 路由层（真起 http server + 假 ctx，照 `routes.test.mjs` 的造法）：契约、
//     围栏（回环 Host / GET-only / 会话 404）、白名单与跳过目录、读失败静默、
//     limit 截断标记、空工作区；
//   · 薄封装（`lib/search/declarations.js` 的纯函数）：512KB 门槛、扩展名白名单、
//     单文件 200 条上限、limit 规整与线上映射 —— 这些边界不用靠真实文件去撞。
//
// 这里**不**重复测遍历骨架本身（跳过集合、时限、去环）—— 那是
// `search-walker.test.mjs` 的职责；本文件只钉「声明索引怎么用遍历器」。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, writeFile, rm, realpath, readdir, stat as statReal } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, relative, isAbsolute } from 'node:path'
import test from 'node:test'
import { DECLARATIONS_ROUTE } from '../lib/contract.js'
import {
  DECLARATIONS_LANGUAGE_QUOTA,
  registerRoutes,
  sliceDeclarationsWithQuota,
} from '../lib/routes.js'
import { createDeclarationIndex } from '../lib/search/declaration-index.js'
import {
  DECLARATIONS_MAX_FILE_BYTES,
  DECLARATIONS_MAX_PER_FILE,
  DECLARATIONS_MAX_TOTAL,
  declarationHitsOf,
  declarationLimitOf,
  declarationSinceOf,
  isDeclarationSource,
  toDeclarationHit,
} from '../lib/search/declarations.js'

/** 一个会话的假 header。 */
const SESSION = 'sess-1'

/**
 * 造一个够用的假 ctx。
 *
 * 只实现路由真的会碰的成员；`readText` 的行为和真实 `ctx.fs.readText` 对齐：
 * 含 NUL 的文件按二进制拒绝，`failRead` 里的路径模拟读不出来（权限 / 已删）。
 *
 * @param root - 工作区根绝对路径。
 * @param options - 可选行为开关。
 * @returns `{ ctx, registered }`。
 */
function fakeContext(root, options = {}) {
  const registered = []
  /** 每次 `listDir` 的目录（断言"纯内存"用：warm 之后不该再增长）。 */
  const listDirCalls = []
  const ctx = {
    webServer: {
      host: options.host ?? '127.0.0.1',
      register(entry) {
        registered.push(entry)
        return () => {
          const at = registered.indexOf(entry)
          if (at !== -1) registered.splice(at, 1)
        }
      },
    },
    fs: {
      async resolve(path, opts) {
        const base = opts?.cwd ?? root
        const absolute = resolve(base, path)
        try {
          return { targetKey: await realpath(absolute), displayPath: absolute }
        } catch {
          return { targetKey: absolute, displayPath: absolute }
        }
      },
      processPath: (target) => target.targetKey,
      contains(parent, child) {
        const rel = relative(parent.targetKey, child.targetKey)
        return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
      },
      async stat(target) {
        try {
          const info = await statReal(target.targetKey)
          const type = info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other'
          return { version: 'v1', type, size: info.size }
        } catch {
          return undefined
        }
      },
      async readText(target) {
        // 模拟真实后端的拒绝：权限 / 文件消失。
        if (options.failRead?.has(target.targetKey) === true) throw new Error('EACCES: permission denied')
        const { readFile } = await import('node:fs/promises')
        const text = await readFile(target.targetKey, 'utf8')
        // 和真实 `ctx.fs.readText` 一致：含 NUL 的文件按二进制拒绝。
        if (text.includes('\u0000')) throw new Error('FS_NOT_TEXT: binary')
        return text
      },
      async listDir(target) {
        listDirCalls.push(target.targetKey)
        // 挂死的后端：用来证明请求不挂在遍历上。
        if (options.hangListDir === true) return new Promise(() => {})
        // 卡住遍历直到测试放行：用来观察"先 building、后 warm"。
        if (options.gate !== undefined) await options.gate
        const names = await readdir(target.targetKey)
        const entries = []
        for (const name of names) {
          const absolute = join(target.targetKey, name)
          const info = await statReal(absolute)
          const type = info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other'
          entries.push({
            name,
            type,
            target: { targetKey: absolute, displayPath: absolute },
            size: info.size,
          })
        }
        return entries.sort((left, right) => left.name.localeCompare(right.name))
      },
    },
    sessions: {
      get(id) {
        return id === SESSION ? { header: { cwd: root } } : undefined
      },
    },
    sandboxPolicy: { workspaceRoot: root },
    get() {
      return undefined
    },
  }
  return { ctx, registered, listDirCalls }
}

/**
 * 把注册的路由挂到一个真的 http server 上。
 *
 * 和 `routes.test.mjs` 一样刻意重写一遍 exact / prefix 分发：测的是我们的
 * handler，不是平台的 router。
 *
 * @param registered - `webServer.register` 收到的条目。
 * @returns `{ url, close }`。
 */
async function serve(registered) {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    for (const entry of registered) {
      if (entry.kind === 'exact' && entry.path === pathname) {
        void entry.handler(req, res)
        return
      }
      if (entry.kind === 'prefix' && pathname.startsWith(entry.path)) {
        void entry.handler(req, res)
        return
      }
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('no route')
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${String(port)}`,
    close: () =>
      new Promise((done) => {
        // 必须先掐掉 keep-alive 连接，否则 `server.close()` 会一直等。
        server.closeAllConnections()
        server.close(() => done())
      }),
  }
}

/**
 * 建一个临时工作区，跑一段测试，然后删掉。
 *
 * 和 `routes.test.mjs` 一样把 `realpath` 之后的形式交给测试体：macOS 的
 * `mkdtemp` 给的是 `/var/folders/...`（`/private/var/...` 的软链接）。
 *
 * @param files - 相对路径 → 内容。
 * @param run - 收到根路径。
 */
async function withWorkspace(files, run) {
  const created = await mkdtemp(join(tmpdir(), 'dsh-declarations-'))
  for (const [rel, body] of Object.entries(files)) {
    const absolute = join(created, rel)
    await mkdir(resolve(absolute, '..'), { recursive: true })
    await writeFile(absolute, body)
  }
  const root = await realpath(created)
  try {
    await run(root)
  } finally {
    await rm(created, { recursive: true, force: true })
  }
}

/**
 * 起服务 + 跑一段测试 + 收摊。
 *
 * 索引由**调用方建好**传进来（生产里是 `apply()` 建的、写面也拿同一个），
 * 路由只读它 —— 所以这里也把索引交给测试体，用来钉"路由与写面共用一份"。
 */
async function withRoutes(root, options, run) {
  const { ctx, registered, listDirCalls } = fakeContext(root, options)
  const declarations = createDeclarationIndex()
  const dispose = registerRoutes(ctx, declarations)
  const server = await serve(registered)
  try {
    await run(server.url, { listDirCalls, declarations })
  } finally {
    await server.close()
    dispose()
    declarations.dispose()
  }
}

/**
 * 发一个原始请求，只取状态码（`fetch` 不允许改 `Host`）。
 *
 * @param url - 完整 URL。
 * @param options - 覆盖项。
 * @returns 状态码。
 */
async function rawStatus(url, options = {}) {
  const { request } = await import('node:http')
  return new Promise((done, fail) => {
    const req = request(url, { method: options.method ?? 'GET', headers: options.headers ?? {} }, (res) => {
      res.resume()
      res.on('end', () => done(res.statusCode ?? 0))
    })
    req.on('error', fail)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

/**
 * 发一次声明索引请求并解析响应（状态码必须是 200）。
 *
 * @param base - 服务根 URL。
 * @param query - 追加的查询串（`&limit=…` / `&since=…`）。
 * @returns 解析后的响应体。
 */
async function fetchDeclarations(base, query = '') {
  const response = await fetch(`${base}${DECLARATIONS_ROUTE}?session=${SESSION}${query}`)
  assert.equal(response.status, 200)
  return response.json()
}

/**
 * 请求到索引 `warm` 为止。
 *
 * 索引现在是**后台建**的：第一次请求只会拿到 `phase: 'building'` 的空快照。
 * 本文件的断言都是"建好之后语义不变"，所以先轮询到 warm 再断言。
 *
 * @param base - 服务根 URL。
 * @returns warm 的响应体。
 */
async function waitWarm(base) {
  for (let round = 0; round < 400; round++) {
    const payload = await fetchDeclarations(base)
    if (payload.phase === 'warm') return payload
    await new Promise((done) => setTimeout(done, 5))
  }
  throw new Error('声明索引一直没到 warm')
}

/** 按名字建索引（顺序不是本路由的契约，断言内容时别依赖遍历顺序）。 */
function byName(declarations) {
  const index = new Map()
  for (const declaration of declarations) index.set(`${declaration.name}\u0000${declaration.path}`, declaration)
  return index
}

// ─────────────────────────── 薄封装（纯函数） ───────────────────────────

test('契约：路由路径与三条上限的数值被钉死（客户端与文档按这些数写）', () => {
  assert.equal(DECLARATIONS_ROUTE, '/devtools-files/declarations')
  assert.equal(DECLARATIONS_MAX_FILE_BYTES, 512 * 1024, '单文件 512KB —— 方案 §5.2 / 附录 B')
  assert.equal(DECLARATIONS_MAX_PER_FILE, 200, '单文件 200 条 —— 方案附录 B')
  assert.equal(DECLARATIONS_MAX_TOTAL, 20_000, '总量 20000 条 —— 方案 §5.2')
})

test('isDeclarationSource：只认共享规则表白名单，单文件 512KB 是闭区间', () => {
  assert.equal(isDeclarationSource({ name: 'A.java', size: 10 }), true)
  assert.equal(isDeclarationSource({ name: 'b.PY', size: 10 }), true, '扩展名大小写不敏感')
  assert.equal(isDeclarationSource({ name: 'c.tsx', size: 10 }), true)
  assert.equal(isDeclarationSource({ name: 'notes.txt', size: 10 }), false, '不在白名单的扩展名连读都不该读')
  assert.equal(isDeclarationSource({ name: 'Makefile' }), false, '没有扩展名')
  assert.equal(isDeclarationSource({ name: 'A.java' }), true, '后端报不出大小时按 0 处理（有总时限兜底）')
  assert.equal(isDeclarationSource({ name: 'A.java', size: DECLARATIONS_MAX_FILE_BYTES }), true, '正好 512KB 仍可读')
  assert.equal(isDeclarationSource({ name: 'A.java', size: DECLARATIONS_MAX_FILE_BYTES + 1 }), false, '超过 512KB 跳过')
})

test('declarationHitsOf：行号 1-based、语言取扩展名、container 只给嵌套声明', () => {
  assert.deepEqual(declarationHitsOf('src/a/B.java', 'package x;\n\npublic class B {}\n'), [
    { name: 'B', kind: 'class', path: 'src/a/B.java', line: 3, language: 'java' },
  ])
  assert.deepEqual(declarationHitsOf('src/N.java', 'class Outer {\n  interface Inner {}\n}\n'), [
    { name: 'Outer', kind: 'class', path: 'src/N.java', line: 1, language: 'java' },
    { name: 'Inner', kind: 'interface', path: 'src/N.java', line: 2, language: 'java', container: 'Outer' },
  ])
  // TypeScript 的 interface / type 是文件名搜不到的那半边 —— 声明索引的意义所在。
  assert.deepEqual(
    declarationHitsOf(
      'src/order.ts',
      'export interface Order {\n  id: string\n}\n\nexport type OrderId = string\n',
    ),
    [
      { name: 'Order', kind: 'interface', path: 'src/order.ts', line: 1, language: 'ts' },
      { name: 'OrderId', kind: 'type', path: 'src/order.ts', line: 5, language: 'ts' },
    ],
  )
  // 注释行不参与匹配（shared 规则），module-info / package-info 不产出声明。
  assert.deepEqual(declarationHitsOf('m.py', '# class Fake\nclass Real:\n    pass\n'), [
    { name: 'Real', kind: 'class', path: 'm.py', line: 2, language: 'py' },
  ])
  assert.deepEqual(declarationHitsOf('src/module-info.java', 'class Bogus {}'), [])
  assert.deepEqual(declarationHitsOf('com/acme/package-info.java', 'class Bogus {}'), [])
  assert.deepEqual(declarationHitsOf('notes.txt', 'class Bogus {}'), [], '不在白名单的扩展名不产出')
})

test('declarationHitsOf：单文件最多 200 条（超出部分由 shared 截断）', () => {
  const text = Array.from({ length: 250 }, (_, index) => `class C${String(index)}:`).join('\n')
  const hits = declarationHitsOf('many.py', text)
  assert.equal(hits.length, DECLARATIONS_MAX_PER_FILE)
  assert.equal(hits[0].name, 'C0')
  assert.equal(hits[DECLARATIONS_MAX_PER_FILE - 1].name, 'C199')
})

test('toDeclarationHit：没有 container 时整键省略（exactOptionalPropertyTypes 契约）', () => {
  const hit = toDeclarationHit('a/b.java', { name: 'X', kind: 'class', line: 3 })
  assert.deepEqual(hit, { name: 'X', kind: 'class', path: 'a/b.java', line: 3, language: 'java' })
  assert.equal('container' in hit, false)
})

test('declarationLimitOf：limit 只能收窄、不能放大；非法值回落到总量上限', () => {
  assert.equal(declarationLimitOf('7'), 7)
  assert.equal(declarationLimitOf(null), DECLARATIONS_MAX_TOTAL, '缺省 = 20000')
  assert.equal(declarationLimitOf(''), DECLARATIONS_MAX_TOTAL)
  assert.equal(declarationLimitOf('0'), DECLARATIONS_MAX_TOTAL, '0 不是合法上限')
  assert.equal(declarationLimitOf('-3'), DECLARATIONS_MAX_TOTAL)
  assert.equal(declarationLimitOf('1.5'), DECLARATIONS_MAX_TOTAL, '非整数')
  assert.equal(declarationLimitOf('abc'), DECLARATIONS_MAX_TOTAL)
  assert.equal(declarationLimitOf('999999'), DECLARATIONS_MAX_TOTAL, 'limit 不能绕过服务端总量上限')
})

test('declarationSinceOf：缺省 / 畸形一律当"没传"，非负整数才算数', () => {
  assert.equal(declarationSinceOf(null), undefined, '不传 = 旧客户端，拿全量')
  assert.equal(declarationSinceOf(''), undefined, '空串 = 没传（不是第 0 版）')
  assert.equal(declarationSinceOf('7'), 7)
  assert.equal(declarationSinceOf('0'), 0)
  for (const raw of ['abc', '1.5', '-1', 'NaN', 'Infinity']) {
    assert.equal(declarationSinceOf(raw), undefined, `畸形 since（${raw}）必须当没传，否则客户端会误以为是最新的`)
  }
})

// ─────────────────────────── 多语言配额（纯函数） ───────────────────────────

/** 造一批同语言条目（只关心 `language`，其它字段按契约形状补齐）。 */
function quotaItems(language, count, prefix) {
  return Array.from({ length: count }, (_, index) => ({
    name: `${prefix}${String(index + 1)}`,
    kind: 'class',
    path: `${language}/${prefix}${String(index + 1)}.x`,
    line: index + 1,
    language,
  }))
}

test('契约：每种语言的保底条数是 2000（方案决策 11，客户端按这个数讲截断说明）', () => {
  assert.equal(DECLARATIONS_LANGUAGE_QUOTA, 2000)
})

test('★ 配额：小语言不会被大语言挤成 0 条，剩余按扫描顺序填满，条目保持原顺序', () => {
  // 扫描顺序是大 TS 前端在前、小 Go 后端在后 —— 朴素 slice 会把 Go 整个挤掉。
  const items = [...quotaItems('ts', 20, 'Ts'), ...quotaItems('go', 2, 'Go')]
  const sliced = sliceDeclarationsWithQuota(items, 10)

  assert.equal(sliced.items.length, 10, '总数仍是 limit')
  assert.deepEqual(sliced.byLanguage, { ts: 8, go: 2 }, '每种语言都要有保底，byLanguage 是切片之后的计数')
  assert.deepEqual(
    sliced.items.map((item) => item.name),
    ['Ts1', 'Ts2', 'Ts3', 'Ts4', 'Ts5', 'Ts6', 'Ts7', 'Ts8', 'Go1', 'Go2'],
    '保底先各取一段，剩余按扫描顺序补，输出保持原顺序',
  )
})

test('★ 配额：没撞上限时一条不动，byLanguage 就是全量计数', () => {
  const items = [...quotaItems('ts', 3, 'Ts'), ...quotaItems('go', 2, 'Go')]
  const sliced = sliceDeclarationsWithQuota(items, 10)
  assert.equal(sliced.items.length, 5)
  assert.deepEqual(sliced.byLanguage, { ts: 3, go: 2 })
  assert.equal(sliced.items[0], items[0], '没截断时必须原样返回（引用都不变）')
})

test('★ 配额：大仓里每门语言最多保底 2000，剩余全给扫描顺序靠前的语言', () => {
  // 25000 条 TS 在前、10 条 Go 在后：总量上限 20000 时 Go 不能被挤没，但也不能
  // 反过来把 2000/语言的上限撑破。
  const items = [...quotaItems('ts', 25_000, 'Ts'), ...quotaItems('go', 10, 'Go')]
  const sliced = sliceDeclarationsWithQuota(items, DECLARATIONS_MAX_TOTAL)

  assert.equal(sliced.items.length, DECLARATIONS_MAX_TOTAL)
  assert.equal(sliced.byLanguage.go, 10, '小语言一条都不能丢')
  assert.equal(sliced.byLanguage.ts, DECLARATIONS_MAX_TOTAL - 10, '剩余按扫描顺序填满')
  assert.equal(sliced.items.at(-1).language, 'go', '输出保持扫描顺序（Go 在最后）')
})

test('配额：只有一门语言时按 limit 直数，不做均分', () => {
  const sliced = sliceDeclarationsWithQuota(quotaItems('ts', 20, 'Ts'), 7)
  assert.equal(sliced.items.length, 7)
  assert.deepEqual(sliced.byLanguage, { ts: 7 })
})

// ─────────────────────────── 路由（集成） ───────────────────────────

test('★ 声明索引：抽出 Java/Python/TS 声明，跳过 node_modules 与非源码文件', async () => {
  await withWorkspace(
    {
      'src/main/java/com/acme/OrderService.java':
        'package com.acme;\n\npublic class OrderService {\n  static class Nested {}\n}\n',
      'src/app/models.py': '# class FakeInComment:\nclass Order:\n    pass\n\nclass OrderId:\n    pass\n',
      'src/web/order.ts':
        'export interface Order {\n  id: string\n}\n\nexport type OrderId = string\n',
      // 特殊文件：正则能命中，但按 shared 规则不该产出声明。
      'src/module-info.java': 'class BogusModuleInfo {}\n',
      // 跳过目录：里面的类不该出现（连文件都不该读）。
      'node_modules/pkg/index.js': 'class DependencyClass {}\n',
      // 非白名单扩展名：内容里有 class 也不是声明。
      'docs/notes.txt': 'class NotASource {}\n',
    },
    async (root) => {
      await withRoutes(root, {}, async (base) => {
        const response = await fetch(`${base}${DECLARATIONS_ROUTE}?session=${SESSION}`)
        assert.equal(response.status, 200)
        assert.match(response.headers.get('content-type') ?? '', /^application\/json/)
        assert.equal(response.headers.get('cache-control'), 'no-store', '索引随工作区变，不能缓存')

        // 索引后台建：第一次请求最多只是"开始建"，语义断言等 warm。
        const payload = await waitWarm(base)
        assert.equal(payload.complete, true, '工作区很小，必须完整走完')
        assert.equal(payload.truncated, false, '条数远没到上限，不该标截断')
        // 读过内容的文件：3 个源码 + module-info.java（特殊文件读进来后由 shared 挡掉）。
        assert.equal(payload.scanned, 4)
        assert.equal(payload.declarations.length, 6, '三条 Java/Python/TS 各 2 条')

        const hits = byName(payload.declarations)
        assert.deepEqual(hits.get('OrderService\u0000src/main/java/com/acme/OrderService.java'), {
          name: 'OrderService',
          kind: 'class',
          path: 'src/main/java/com/acme/OrderService.java',
          line: 3,
          language: 'java',
        })
        // 嵌套类型：container 是外层名字，同一文件里的多个类型都要出现。
        assert.deepEqual(hits.get('Nested\u0000src/main/java/com/acme/OrderService.java'), {
          name: 'Nested',
          kind: 'class',
          path: 'src/main/java/com/acme/OrderService.java',
          line: 4,
          language: 'java',
          container: 'OrderService',
        })
        // Python：`class` 声明文件名搜不到 —— 这是本路由存在的理由。
        assert.deepEqual(hits.get('Order\u0000src/app/models.py'), {
          name: 'Order',
          kind: 'class',
          path: 'src/app/models.py',
          line: 2,
          language: 'py',
        })
        assert.equal(hits.get('OrderId\u0000src/app/models.py')?.line, 5)
        // TypeScript：interface / type 都能搜到。
        assert.deepEqual(hits.get('Order\u0000src/web/order.ts'), {
          name: 'Order',
          kind: 'interface',
          path: 'src/web/order.ts',
          line: 1,
          language: 'ts',
        })
        assert.deepEqual(hits.get('OrderId\u0000src/web/order.ts'), {
          name: 'OrderId',
          kind: 'type',
          path: 'src/web/order.ts',
          line: 5,
          language: 'ts',
        })

        const paths = payload.declarations.map((declaration) => declaration.path)
        assert.ok(!paths.some((path) => path.startsWith('node_modules/')), 'node_modules 没被跳过')
        assert.ok(!paths.includes('docs/notes.txt'), '非白名单扩展名不该进结果')
        assert.ok(
          !payload.declarations.some((declaration) => declaration.name === 'BogusModuleInfo'),
          'module-info.java 不该产出声明',
        )

        // 新字段：老客户端不看它们，新客户端靠它们讲"索引建到哪了"。
        assert.equal(payload.phase, 'warm')
        assert.equal(payload.building, false)
        assert.equal(typeof payload.version, 'number', 'version 必须是数字，客户端拿它做 since 轮询')
        assert.deepEqual(payload.byLanguage, { java: 2, py: 2, ts: 2 }, '按语言给条数，大仓截断时要按语言说明')
      })
    },
  )
})

test('★ limit 截断：条数到上限 → truncated=true，但 complete 仍为 true（不是扫漏）', async () => {
  await withWorkspace(
    {
      'a.java': 'class Alpha {}\nclass Beta {}\nclass Gamma {}\n',
      'b.py': 'class Delta:\n    pass\n',
    },
    async (root) => {
      await withRoutes(root, {}, async (base) => {
        await waitWarm(base)
        const one = await fetchDeclarations(base, '&limit=1')
        assert.equal(one.declarations.length, 1)
        assert.equal(one.truncated, true, '撞条数上限必须标 truncated —— 客户端要提示索引不完整')
        assert.equal(one.complete, true, '撞上限不是「没扫完」，complete 保持 true（与 /search 语义一致）')

        // limit 只能收窄：传得再小结果就再少；传得比总量还大就当没传。
        const all = await fetchDeclarations(base, '&limit=999999')
        assert.equal(all.declarations.length, 4)
        assert.equal(all.truncated, false)

        // 非法 limit 回落到默认上限，不影响结果完整性。
        for (const raw of ['0', '-1', 'abc', '1.5']) {
          const fallback = await fetchDeclarations(base, `&limit=${raw}`)
          assert.equal(fallback.declarations.length, 4, `limit=${raw} 应该回落到默认上限`)
          assert.equal(fallback.truncated, false)
        }
      })
    },
  )
})

test('★ 多语言配额：大 TS 前端不会把小 Go 后端挤成 0 条（limit=10 时两门语言都在）', async () => {
  const tsBody = Array.from({ length: 20 }, (_, index) => `export interface Ts${String(index + 1)} { id: string }`).join(
    '\n',
  )
  await withWorkspace(
    {
      // 扫描顺序：a.ts 在 z.go 之前 —— 朴素 slice(0, limit) 只会留下 TS。
      'a.ts': `${tsBody}\n`,
      'z.go': 'package main\n\ntype Go1 struct{}\ntype Go2 struct{}\n',
    },
    async (root) => {
      await withRoutes(root, {}, async (base) => {
        await waitWarm(base)
        const payload = await fetchDeclarations(base, '&limit=10')

        assert.equal(payload.declarations.length, 10, '总数仍是 limit')
        assert.equal(payload.truncated, true, '真的丢了条目，truncated 必须为 true')
        assert.equal(payload.complete, true, '配额切片不是「没扫完」')
        assert.deepEqual(
          payload.byLanguage,
          { ts: 8, go: 2 },
          'byLanguage 必须是切片之后的计数（不是切片前的 20 / 2）',
        )
        assert.deepEqual(
          [...new Set(payload.declarations.map((declaration) => declaration.language))].sort(),
          ['go', 'ts'],
          '每门语言都要有保底条数',
        )
        assert.deepEqual(
          payload.declarations.map((declaration) => declaration.name),
          ['Ts1', 'Ts2', 'Ts3', 'Ts4', 'Ts5', 'Ts6', 'Ts7', 'Ts8', 'Go1', 'Go2'],
          '保底先各取一段、剩余按扫描顺序补，输出保持扫描顺序',
        )
      })
    },
  )
})

test('★ 读失败 / 二进制静默跳过，不打断后面的文件，也不计入 scanned', async () => {
  await withWorkspace(
    {
      'a.java': 'class A {}\n',
      'binary.py': 'class Hidden\u0000end\n',
      'denied.java': 'class Denied {}\n',
      'z.java': 'class Z {}\n',
    },
    async (root) => {
      await withRoutes(root, { failRead: new Set([join(root, 'denied.java')]) }, async (base) => {
        const payload = await waitWarm(base)
        assert.deepEqual(
          payload.declarations.map((declaration) => declaration.name),
          ['A', 'Z'],
          '二进制 / 读失败的文件应静默跳过，后面的文件照常处理',
        )
        assert.equal(payload.scanned, 2, '读失败的文件（含二进制）不该计入 scanned')
        assert.equal(payload.complete, true)
      })
    },
  )
})

test('空工作区：返回空数组 + complete=true + scanned=0（不是 404，也不是错误）', async () => {
  await withWorkspace({}, async (root) => {
    await withRoutes(root, {}, async (base) => {
      const payload = await waitWarm(base)
      assert.deepEqual(payload, {
        version: payload.version,
        phase: 'warm',
        building: false,
        declarations: [],
        truncated: false,
        complete: true,
        scanned: 0,
        byLanguage: {},
      })
    })
  })
})

test('★ 同一实例：写路径 patch 之后路由下一轮就返回新类（不重建、不等校验）', async () => {
  await withWorkspace({ 'a.java': 'class Alpha {}\n' }, async (root) => {
    await withRoutes(root, {}, async (base, { listDirCalls, declarations }) => {
      const warm = await waitWarm(base)
      assert.deepEqual(warm.declarations.map((item) => item.name), ['Alpha'])
      const listed = listDirCalls.length

      /*
       * 写入口（`service.ts`）成功之后会把变更推到**同一个**索引实例上。
       * 这里直接调那个实例，证明路由读的就是它 —— 两边各建一个的话，
       * 这一步对路由完全不可见，"保存完立刻搜得到"就断在这里。
       */
      await declarations.applyWrite(root, {
        kind: 'write',
        path: 'a.java',
        text: 'class Beta {}\n',
        size: Buffer.byteLength('class Beta {}\n'),
        version: 'v9',
      })

      const patched = await fetchDeclarations(base)
      assert.deepEqual(patched.declarations.map((item) => item.name), ['Beta'])
      assert.ok(patched.version > warm.version, '版本要前进，客户端才知道该重取')
      assert.equal(listDirCalls.length, listed, 'patch 是纯内存的：既不重建也不列目录')

      // patch 之后 `since` 语义不变：版本命中仍然省掉响应体。
      const fresh = await fetchDeclarations(base, `&since=${String(patched.version)}`)
      assert.equal('declarations' in fresh, false)
    })
  })
})

test('★ 围栏：缺 session 400 / 未知会话 404 / 非 GET 405 / 非回环 Host 403', async () => {
  await withWorkspace({ 'a.java': 'class A {}\n' }, async (root) => {
    await withRoutes(root, {}, async (base) => {
      const url = `${base}${DECLARATIONS_ROUTE}`
      assert.equal(await rawStatus(url), 400, '缺 session')
      assert.equal(await rawStatus(`${url}?session=nope`), 404, '会话不存在')
      assert.equal(await rawStatus(`${url}?session=${SESSION}`, { method: 'POST' }), 405, '只读路由不接受写方法')

      // DNS rebinding 围栏：Host 不是回环就 403 —— 和 /search、/file 同一道。
      const port = new URL(base).port
      assert.equal(
        await rawStatus(`${url}?session=${SESSION}`, { headers: { host: `evil.example.com:${port}` } }),
        403,
      )
      // 绑定 0.0.0.0 时放行（用户显式选了 LAN 暴露）。
      await withRoutes(root, { host: '0.0.0.0' }, async (lan) => {
        const lanPort = new URL(lan).port
        assert.equal(
          await rawStatus(`${lan}${DECLARATIONS_ROUTE}?session=${SESSION}`, {
            headers: { host: `evil.example.com:${lanPort}` },
          }),
          200,
        )
      })
    })
  })
})

test('★ 请求永不阻塞：listDir 挂死时也立刻返回 building 快照', async () => {
  await withWorkspace({ 'a.java': 'class A {}\n' }, async (root) => {
    await withRoutes(root, { hangListDir: true }, async (base) => {
      // 列表永远不返回 —— 如果路由还在等遍历，这个请求会一直挂着（测试会超时）。
      const startedAt = performance.now()
      const payload = await fetchDeclarations(base)
      const elapsed = performance.now() - startedAt
      assert.equal(payload.phase, 'building', '构建没完成也必须给快照，而不是等')
      assert.equal(payload.building, true)
      assert.deepEqual(payload.declarations, [], '还没扫到东西时是空数组，不是 null')
      assert.equal(payload.complete, false, '没走完整棵树就别说 complete')
      assert.equal(payload.scanned, 0)
      assert.ok(payload.version >= 1, '构建一开始就要有一个版本号，客户端才轮询得起来')
      // 票上的口径是 10ms；这里给到 50ms 余量 —— 走的是真 HTTP + undici，
      // 真正要证明的是"不挂在 listDir 上"（挂死的话根本不会返回）。
      assert.ok(elapsed < 50, `请求必须立刻返回（实测 ${elapsed.toFixed(2)}ms）`)
    })
  })
})

test('★ since 命中当前版本 → 空体（不含 declarations）；旧版本 / 不传 since → 全量', async () => {
  await withWorkspace(
    { 'a.java': 'class Alpha {}\n', 'b.py': 'class Beta:\n    pass\n' },
    async (root) => {
      await withRoutes(root, {}, async (base) => {
        const warm = await waitWarm(base)
        assert.ok(Array.isArray(warm.declarations), '不传 since 的旧客户端拿到的仍是全量（逐字兼容）')
        assert.equal(warm.declarations.length, 2)

        const fresh = await fetchDeclarations(base, `&since=${String(warm.version)}`)
        assert.equal('declarations' in fresh, false, '版本命中必须省掉 declarations —— 客户端据此不重渲染')
        /*
         * `since` 命中的全部价值就是"没变化时客户端一个字节都不用收"：空体还要
         * 足够小，否则版本轮询本身就成了带宽与解析开销。200 bytes 是方案「预算」
         * 表里的验收线。
         */
        const freshResponse = await fetch(
          `${base}${DECLARATIONS_ROUTE}?session=${SESSION}&since=${String(warm.version)}`,
        )
        const freshBody = await freshResponse.text()
        assert.ok(
          Buffer.byteLength(freshBody, 'utf8') <= 200,
          `since 命中时响应体必须 ≤ 200 bytes（实测 ${String(Buffer.byteLength(freshBody, 'utf8'))}）`,
        )
        assert.equal(fresh.version, warm.version)
        assert.equal(fresh.phase, 'warm', '空体也要带进度字段，客户端要靠它看见 building → warm')
        assert.equal(fresh.building, false)
        assert.equal(fresh.complete, true)
        assert.equal(fresh.scanned, 2)
        assert.deepEqual(fresh.byLanguage, { java: 1, py: 1 })

        const stale = await fetchDeclarations(base, `&since=${String(warm.version - 1)}`)
        assert.equal(stale.declarations.length, 2, '版本对不上就要给全量')

        // 畸形 since 当没传：不能因为一个坏参数让客户端永远看不到结果。
        for (const raw of ['', 'abc', '1.5', '-2']) {
          const fallback = await fetchDeclarations(base, `&since=${raw}`)
          assert.equal(fallback.declarations.length, 2, `since=${raw} 应该回落到全量`)
        }
      })
    },
  )
})

test('★ 纯内存：warm 之后的请求不再列任何目录', async () => {
  await withWorkspace({ 'a.java': 'class Alpha {}\n' }, async (root) => {
    await withRoutes(root, {}, async (base, { listDirCalls }) => {
      const warm = await waitWarm(base)
      const listed = listDirCalls.length
      assert.ok(listed >= 1, '第一轮构建至少列过一次工作区根')

      for (let round = 0; round < 3; round++) {
        const payload = await fetchDeclarations(base)
        assert.equal(payload.version, warm.version, '没有文件变更，版本不该乱跳')
        assert.equal(payload.declarations.length, 1)
      }
      assert.equal(listDirCalls.length, listed, 'warm 之后必须是纯内存命中，再列目录就是把交互延迟又请回来了')
    })
  })
})

test('★ 先 building、后 warm：没建完时拿部分快照，建完后条数长起来', async () => {
  await withWorkspace(
    { 'a.java': 'class Alpha {}\n', 'b.py': 'class Beta:\n    pass\n' },
    async (root) => {
      /** @type {() => void} */
      let release = () => {}
      const gate = new Promise((done) => {
        release = () => done(undefined)
      })
      await withRoutes(root, { gate }, async (base) => {
        // 遍历被卡住：此刻只可能是 building，而且一条都还没抽到。
        const building = await fetchDeclarations(base)
        assert.equal(building.phase, 'building')
        assert.deepEqual(building.declarations, [], 'building 时给空数组，不是错误')
        assert.equal(building.scanned, 0)

        release()
        const warm = await waitWarm(base)
        assert.equal(warm.declarations.length, 2, '建完之后条数从 0 长到 2')
        assert.ok(warm.version > building.version, '版本必须前进，客户端才敢重渲染')
      })
    },
  )
})
