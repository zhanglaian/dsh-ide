// 宿主常驻声明索引（`lib/search/declaration-index.js`）的单测。
//
// 这一层是**纯宿主模块**：它的两个依赖（列目录 / 读正文）都以结构类型收进来，
// 所以这里用一个内存假工作区，不起 HTTP、不碰真磁盘。路由怎么用它（快照、
// `since`、围栏）在 `declarations-route.test.mjs` 里测。
//
// 这里是**后台任务**的语义，不是一次遍历的语义，所以断言都是"状态机"视角：
//   · cold → building → warm，请求侧同步拿快照、永不等待；
//   · 构建期间按节流推进 version（每 200 个文件或 500ms），scanned 实时更新；
//   · warm 之后不再列任何目录（pure memory）；
//   · LRU 最多 4 个 root；
//   · 三条上限（512KB / 200 条 / 20000 条）与 truncated 的语义。
//
// 时间用注入的假时钟（`createDeclarationIndex({ now })`）而不是改全局
// `Date.now`：构建是后台跑的，"测试结束时还挂着一个用旧时钟的构建"比遍历器
// 那种一次性的调用更容易串味。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createDeclarationIndex,
  DECLARATION_INDEX_MAX_ROOTS,
} from '../lib/search/declaration-index.js'

/** 假工作区根。 */
const ROOT_KEY = '/ws'

/**
 * 造一个内存工作区。
 *
 * 只实现索引真的会碰的成员（`fs.listDir` / `fs.readText`），形状与宿主
 * `ctx.fs` 对齐；条目按名字排序，和真实后端的稳定顺序一致。
 *
 * 目录结构是**每次 `listDir` 现算**的，正文 / 版本都直接读调用方给的对象 ——
 * 这样测试可以像改磁盘一样改 `contents`（外部变更、删除），而不用重建工作区。
 *
 * @param contents - 工作区相对路径 → 文件正文（调用方可变）。
 * @param options - 行为开关：`root`（工作区根，默认 `/ws`）、`versions`
 *   （相对路径 → 后端报告的 `FsVersion`，可缺省表示"后端报不出来"）、
 *   `hangListDir`（列目录永不返回）、`failRead`（读失败）。
 * @returns `{ source, root, listDirCalls, readTextCalls, targetOf }`。
 */
function memorySource(contents, options = {}) {
  const rootKey = options.root ?? ROOT_KEY
  const versions = options.versions ?? {}
  const listDirCalls = []
  const readTextCalls = []
  const root = { targetKey: rootKey, displayPath: rootKey }
  const targetOf = (rel) => ({ targetKey: `${rootKey}/${rel}`, displayPath: `${rootKey}/${rel}` })

  /** 现算某一层的直接子项：目录名与文件名分开，各自排序。 */
  const childrenOf = (rel) => {
    const prefix = rel === '' ? '' : `${rel}/`
    const directories = new Set()
    const files = new Set()
    for (const key of Object.keys(contents)) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      const slash = rest.indexOf('/')
      if (slash === -1) files.add(rest)
      else directories.add(rest.slice(0, slash))
    }
    return { directories: [...directories].sort(), files: [...files].sort() }
  }

  const source = {
    fs: {
      async listDir(target) {
        listDirCalls.push(target.targetKey)
        if (options.hangListDir === true) return new Promise(() => {})
        const rel = target.targetKey === rootKey ? '' : target.targetKey.slice(rootKey.length + 1)
        const { directories, files } = childrenOf(rel)
        return [
          ...directories.map((name) => {
            const child = rel === '' ? name : `${rel}/${name}`
            return { name, type: 'directory', target: targetOf(child) }
          }),
          ...files.map((name) => {
            const child = rel === '' ? name : `${rel}/${name}`
            return {
              name,
              type: 'file',
              target: targetOf(child),
              size: Buffer.byteLength(contents[child] ?? ''),
              ...(versions[child] === undefined ? {} : { version: versions[child] }),
            }
          }),
        ].sort((left, right) => left.name.localeCompare(right.name))
      },
      async readText(target) {
        readTextCalls.push(target.targetKey)
        const rel = target.targetKey.slice(rootKey.length + 1)
        if (options.failRead?.has(rel) === true) throw new Error('EACCES: permission denied')
        const text = contents[rel]
        if (text === undefined) throw new Error('ENOENT: no such file')
        return text
      },
    },
  }
  return { source, root, listDirCalls, readTextCalls, targetOf }
}

/**
 * 等一个同步条件成立（每轮让出一次事件循环，让后台构建推进）。
 *
 * @param predicate - 返回真值即完成；返回值会原样返回。
 * @param label - 超时时的报错信息。
 * @returns `predicate` 的真值。
 */
async function waitFor(predicate, label = '条件') {
  for (let round = 0; round < 500; round++) {
    const value = predicate()
    if (value) return value
    await new Promise((done) => setImmediate(done))
  }
  throw new Error(`等待超时：${label}`)
}

/** 一张小工作区：三个语言各一个类。 */
const SMALL = {
  'a.java': 'class Alpha {}\n',
  'src/b.py': 'class Beta:\n    pass\n',
  'src/web/c.ts': 'export interface Gamma {\n  id: string\n}\n',
  'notes.txt': 'class NotSource {}\n',
}

test('★ 状态机：ensure 同步返回快照、后台建完 → warm；同一个 root 不再列目录', async () => {
  const { source, root, listDirCalls } = memorySource(SMALL)
  const index = createDeclarationIndex()

  const cold = index.ensure(ROOT_KEY, root, source)
  assert.equal(cold.phase, 'building', 'cold 请求要顺手把构建启动起来，并告诉调用方"正在建"')
  assert.deepEqual(cold.items, [], 'ensure 不能等遍历：返回的必须是"此刻"的快照')
  assert.equal(cold.complete, false)
  assert.equal(cold.scanned, 0)

  const warm = await waitFor(() => {
    const snapshot = index.ensure(ROOT_KEY, root, source)
    return snapshot.phase === 'warm' ? snapshot : undefined
  }, '索引进入 warm')
  assert.deepEqual(
    warm.items.map((item) => item.name).sort(),
    ['Alpha', 'Beta', 'Gamma'],
    '三个语言的声明都要进索引',
  )
  assert.equal(warm.complete, true)
  assert.equal(warm.scanned, 3, 'notes.txt 不在白名单，连读都不读')
  assert.equal(warm.truncated, false)
  assert.deepEqual({ ...warm.byLanguage }, { java: 1, py: 1, ts: 1 })
  assert.ok(warm.version > cold.version, '构建推进必须伴随版本自增，客户端才看得见变化')

  const listed = listDirCalls.length
  const again = index.ensure(ROOT_KEY, root, source)
  assert.equal(again.phase, 'warm')
  assert.equal(listDirCalls.length, listed, 'warm 之后再请求必须是纯内存，不许再列一个目录')
  assert.deepEqual(again.items, warm.items)
})

test('★ 版本节流：每 200 个文件推一次；不足 200 个就只在收尾推一次', async () => {
  const make = (count) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [`f${String(index)}.java`, `class C${String(index)} {}\n`]),
    )

  // 冻结时钟：只剩"每 200 个文件"那条分支能触发，结果与机器快慢无关。
  const frozen = () => createDeclarationIndex({ now: () => 0 })

  // 250 个文件：起始 1 次 + 第 200 个文件 1 次 + 收尾 1 次 = 3。
  const twoFifty = memorySource(make(250))
  const a = frozen()
  const warmA = await waitFor(() => {
    const snapshot = a.ensure(ROOT_KEY, twoFifty.root, twoFifty.source)
    return snapshot.phase === 'warm' ? snapshot : undefined
  }, '250 个文件建完')
  assert.equal(warmA.version, 3, '构建期间必须按文件数推进版本，客户端才看得见"边建边出"')

  // 199 个文件：没到节流点，只有起始 + 收尾。
  const oneN99 = memorySource(make(199))
  const b = frozen()
  const warmB = await waitFor(() => {
    const snapshot = b.ensure(ROOT_KEY, oneN99.root, oneN99.source)
    return snapshot.phase === 'warm' ? snapshot : undefined
  }, '199 个文件建完')
  assert.equal(warmB.version, 2, '没到 200 个文件就不该中途推版本')
})

test('★ 版本节流：500ms 到点也推，哪怕一个节流周期只扫了几个文件', async () => {
  // 假时钟每次读表前进 600ms：文件数远不到 200，但每次都过了 500ms 那道门。
  let clock = 0
  const index = createDeclarationIndex({ now: () => (clock += 600) })
  const { source, root } = memorySource({
    'a.java': 'class A {}\n',
    'b.java': 'class B {}\n',
    'c.java': 'class C {}\n',
  })
  const warm = await waitFor(() => {
    const snapshot = index.ensure(ROOT_KEY, root, source)
    return snapshot.phase === 'warm' ? snapshot : undefined
  }, '3 个文件建完')
  // 起始 1 次 + 3 个文件各 1 次 + 收尾 1 次 = 5。
  assert.equal(warm.version, 5, '时间到点必须推版本，"先到者"里的另一条分支')
})

test('★ LRU：最多常驻 4 个 root，第 5 个进来最久没用的被淘汰（再来要重建）', async () => {
  assert.equal(DECLARATION_INDEX_MAX_ROOTS, 4)
  const index = createDeclarationIndex()
  const workspaces = Array.from({ length: 5 }, (_, at) => {
    const key = `/ws${String(at)}`
    const made = memorySource({ 'a.java': `class C${String(at)} {}\n` }, { root: key })
    made.rootKey = key
    return made
  })

  for (const workspace of workspaces) {
    await waitFor(() => {
      const snapshot = index.ensure(workspace.rootKey, workspace.root, workspace.source)
      return snapshot.phase === 'warm' ? snapshot : undefined
    }, `${workspace.rootKey} 建完`)
  }
  const listedFirst = workspaces[0].listDirCalls.length

  // 4 个 root 都在：最老的 ws0 已被淘汰，再来一次必须重新建。
  const rebuilt = index.ensure(workspaces[0].rootKey, workspaces[0].root, workspaces[0].source)
  assert.equal(rebuilt.phase, 'building', 'ws0 应该已经被 LRU 淘汰，需要重建')
  assert.deepEqual(rebuilt.items, [], '重建意味着从空快照开始')
  await waitFor(
    () => workspaces[0].listDirCalls.length > listedFirst,
    'ws0 重建时重新列目录',
  )

  // 刚用过的 ws4 还在（它比 ws0 新）。
  const kept = index.ensure(workspaces[4].rootKey, workspaces[4].root, workspaces[4].source)
  assert.equal(kept.phase, 'warm', '第 5 个 root 进来只该淘汰最老的那一个')
})

test('★ 三条上限：512KB 不读、单文件 200 条、总量 20000 条 → truncated', async () => {
  // 一个 513KB 的源文件（超 512KB 连读都不读）。
  const giant = `class Giant {}\n${'x'.repeat(513 * 1024)}`
  const many = Array.from({ length: 250 }, (_, index) => `class C${String(index)} {}`).join('\n')
  const { source, root, readTextCalls } = memorySource({
    'giant.java': giant,
    'many.java': `${many}\n`,
  })
  const index = createDeclarationIndex()
  const warm = await waitFor(() => {
    const snapshot = index.ensure(ROOT_KEY, root, source)
    return snapshot.phase === 'warm' ? snapshot : undefined
  }, '建完')
  assert.equal(warm.items.every((item) => item.path !== 'giant.java'), true, '512KB 以上的文件不进索引')
  assert.equal(
    readTextCalls.includes(`${ROOT_KEY}/giant.java`),
    false,
    '超过 512KB 的文件连读都不该读（挡在 shouldReadFile 那一层）',
  )
  assert.equal(warm.items.length, 200, '单文件最多 200 条')
  assert.equal(warm.truncated, false, '单文件截断由 shared 规则表负责，不算整个索引被截断')

  // 总量上限：101 个文件 × 200 条 = 20200 条，撞 20000 就停。
  const wide = Object.fromEntries(
    Array.from({ length: 101 }, (_, file) => [
      `f${String(file)}.java`,
      Array.from({ length: 200 }, (_, at) => `class F${String(file)}C${String(at)} {}`).join('\n'),
    ]),
  )
  const big = memorySource(wide, { root: '/big' })
  const second = createDeclarationIndex()
  const capped = await waitFor(() => {
    const snapshot = second.ensure('/big', big.root, big.source)
    return snapshot.phase === 'warm' ? snapshot : undefined
  }, '大工作区建完')
  assert.equal(capped.items.length, 20000, '总量上限 20000 条')
  assert.equal(capped.truncated, true, '撞总量上限必须标 truncated —— 客户端要提示索引不完整')
  assert.equal(capped.complete, true, '撞上限不是"没扫完"，complete 与 truncated 各说各的')
  assert.equal(capped.scanned, 100, '已经收满 20000 条之后不该再去读文件')
})

test('★ 语言保底：30000 个 TS 之后仍收得到 Go 的类（总量之外每语言保底）', async () => {
  // 扫描顺序：根目录是 30000 个 TS，Go 在最后才被走到的子目录里 —— 前两万条
  // 全是 TS 是必然的，切片函数再聪明也变不出 Go 的条目。
  const contents = {}
  for (let file = 0; file < 30_000; file += 1) {
    const name = `t${String(file).padStart(5, '0')}.ts`
    contents[name] = `export interface T${String(file)} {\n  id: string\n}\n`
  }
  contents['zz/order.go'] = 'package zz\n\ntype Order struct {\n\tid int\n}\n'
  contents['zz/repo.go'] = 'package zz\n\ntype Repository interface {\n\tFind() error\n}\n'

  const { source, root } = memorySource(contents)
  const index = createDeclarationIndex({ now: () => 0 })
  const warm = await waitFor(() => {
    const snapshot = index.ensure(ROOT_KEY, root, source)
    return snapshot.phase === 'warm' ? snapshot : undefined
  }, '30000 个文件建完')

  const goNames = warm.items
    .filter((item) => item.language === 'go')
    .map((item) => item.name)
    .sort()
  assert.deepEqual(goNames, ['Order', 'Repository'], '大 TS 前端不能把 Go 后端的类型挤成 0 条')
  assert.equal(warm.byLanguage.ts, 20_000, 'TS 仍是总量那一份：保底不能反过来放大它')
  assert.equal(warm.truncated, true, '收不下的条目必须标 truncated —— 客户端要提示索引不完整')
  assert.equal(warm.complete, true, '继续走完整棵树才能找到后面的语言，complete 与 truncated 各说各的')
  assert.ok(
    warm.items.length <= 20_000 + 2000 * Object.keys(warm.byLanguage).length,
    '内存上界 = 总量 + 每种语言保底',
  )
  index.dispose()
})

test('★ 语言保底不放大总量：单语言 30000 个文件仍是 20000 条', async () => {
  const contents = {}
  for (let file = 0; file < 30_000; file += 1) {
    const name = `t${String(file).padStart(5, '0')}.ts`
    contents[name] = `export interface T${String(file)} {\n  id: string\n}\n`
  }
  const { source, root } = memorySource(contents)
  const index = createDeclarationIndex({ now: () => 0 })
  const warm = await waitFor(() => {
    const snapshot = index.ensure(ROOT_KEY, root, source)
    return snapshot.phase === 'warm' ? snapshot : undefined
  }, '30000 个 TS 建完')

  assert.equal(warm.items.length, 20_000, '保底是"总量之外给小语言的名额"，不是把总量撑大')
  assert.deepEqual({ ...warm.byLanguage }, { ts: 20_000 })
  assert.equal(warm.truncated, true)
  assert.equal(warm.complete, true)
  index.dispose()
})

test('★ stamps：只记读过内容的文件，带后端给的版本与尺寸', async () => {
  const { source, root } = memorySource(
    {
      'a.java': 'class A {}\n',
      'skip.txt': 'not a source\n',
      'denied.py': 'class Denied:\n    pass\n',
    },
    { failRead: new Set(['denied.py']) },
  )
  const index = createDeclarationIndex()
  const warm = await waitFor(() => {
    const snapshot = index.ensure(ROOT_KEY, root, source)
    return snapshot.phase === 'warm' ? snapshot : undefined
  }, '建完')

  assert.deepEqual([...warm.stamps.keys()], ['a.java'], '只有读成功且在白名单里的文件才有印记')
  assert.deepEqual(
    warm.stamps.get('a.java'),
    { version: undefined, size: Buffer.byteLength('class A {}\n') },
    '后端报不出 FsVersion 时记 undefined，尺寸照记',
  )
})

test('★ 不阻塞：listDir 挂死时 ensure 照样立刻返回 building 快照', async () => {
  const { source, root } = memorySource(SMALL, { hangListDir: true })
  const index = createDeclarationIndex()
  const startedAt = performance.now()
  const snapshot = index.ensure(ROOT_KEY, root, source)
  const elapsed = performance.now() - startedAt
  assert.equal(snapshot.phase, 'building')
  assert.deepEqual(snapshot.items, [])
  assert.ok(elapsed < 10, `ensure 不该等遍历（实测 ${elapsed.toFixed(2)}ms）`)
  index.dispose()
})

// ─────────────────────────── 写路径 patch ───────────────────────────
//
// 写路径（保存 / 删除 / 改名 / 上传）**不等下一轮校验**：调用方手上就有新正文，
// 直接重解析这一个文件即可。这一组测的就是「patch 之后同一个 root 的快照立刻
// 反映新内容」，以及「patch 不许读盘」（写路径已经付过一次 I/O 了）。

/** 快照里的声明名，排序后便于断言（遍历顺序不是契约）。 */
function names(snapshot) {
  return snapshot.items.map((item) => item.name).sort()
}

test('★ applyWrite(write)：同一 root 的快照立刻看得见新类，且不重新读盘', async () => {
  const { source, root, readTextCalls } = memorySource({
    'src/a.py': 'class Alpha:\n    pass\n',
  })
  const index = createDeclarationIndex()
  const warm = await waitFor(() => {
    const snapshot = index.ensure(ROOT_KEY, root, source)
    return snapshot.phase === 'warm' ? snapshot : undefined
  }, '建完')
  assert.deepEqual(names(warm), ['Alpha'])

  const readsBefore = readTextCalls.length
  await index.applyWrite(ROOT_KEY, {
    kind: 'write',
    path: 'src/a.py',
    text: 'class Beta:\n    pass\n',
    size: Buffer.byteLength('class Beta:\n    pass\n'),
    version: 'v2',
  })

  const patched = index.ensure(ROOT_KEY, root, source)
  assert.deepEqual(names(patched), ['Beta'], '旧声明要被新内容整个替换，不是追加')
  assert.equal(patched.phase, 'warm', 'patch 不该让索引退回 building')
  assert.ok(patched.version > warm.version, '每次写都要推版本号 —— 客户端靠它发现"有新东西"')
  assert.equal(readTextCalls.length, readsBefore, '写路径手上就有正文，patch 不许再读一次盘')
  assert.deepEqual(
    patched.stamps.get('src/a.py'),
    { version: 'v2', size: 21 },
    '印记要换成新内容的，否则下一轮校验会把没变的文件再读一遍',
  )
})

test('★ applyWrite(remove)：删目录按前缀摘掉整棵子树，同前缀的兄弟目录不受误伤', async () => {
  const contents = {
    'src/app/order.py': 'class Order:\n    pass\n',
    'src/app/nested/item.py': 'class Item:\n    pass\n',
    'src/app/x.ts': 'export interface Widget {\n  id: string\n}\n',
    'src/app2/other.py': 'class Other:\n    pass\n',
    'src/keep.py': 'class Keep:\n    pass\n',
  }
  const { source, root } = memorySource(contents)
  const index = createDeclarationIndex()
  const warm = await waitFor(() => {
    const snapshot = index.ensure(ROOT_KEY, root, source)
    return snapshot.phase === 'warm' ? snapshot : undefined
  }, '建完')
  assert.deepEqual(names(warm), ['Item', 'Keep', 'Order', 'Other', 'Widget'])

  // 磁盘上真的删掉这棵子树，再走写路径的 patch。
  for (const rel of Object.keys(contents)) if (rel.startsWith('src/app/')) delete contents[rel]
  await index.applyWrite(ROOT_KEY, { kind: 'remove', path: 'src/app' })

  const after = index.ensure(ROOT_KEY, root, source)
  assert.deepEqual(
    names(after),
    ['Keep', 'Other'],
    '整棵子树（含嵌套层与其它语言）都要消失，`src/app2` 不能被前缀误伤',
  )
  assert.equal(after.stamps.has('src/app/order.py'), false, '印记也要一起摘，否则校验会以为它还读过')
  assert.equal(after.stamps.has('src/app/nested/item.py'), false)
  assert.deepEqual({ ...after.byLanguage }, { py: 2 }, '按语言计数要跟着减，不能只摘 items')
  assert.equal(after.scanned, 2)
  assert.ok(after.version > warm.version)
})

/**
 * 把一个内存工作区里的整棵子树换个位置（模拟磁盘上的 `rename`）。
 *
 * @param contents - 可变的工作区正文表。
 * @param from - 原前缀。
 * @param to - 新前缀。
 */
function moveKeys(contents, from, to) {
  for (const rel of Object.keys(contents)) {
    if (rel !== from && !rel.startsWith(`${from}/`)) continue
    const moved = `${to}${rel.slice(from.length)}`
    contents[moved] = contents[rel]
    delete contents[rel]
  }
}

test('★ applyWrite(rename)：摘旧路径 + 解析新路径，文件与目录改名都不留重复条目', async () => {
  const contents = {
    'src/app/order.py': 'class Order:\n    pass\n',
    'src/app/deep/item.py': 'class Item:\n    pass\n',
    'src/keep.py': 'class Keep:\n    pass\n',
  }
  const { source, root, targetOf } = memorySource(contents)
  const index = createDeclarationIndex()
  const warm = await waitFor(() => {
    const snapshot = index.ensure(ROOT_KEY, root, source)
    return snapshot.phase === 'warm' ? snapshot : undefined
  }, '建完')
  assert.deepEqual(names(warm), ['Item', 'Keep', 'Order'])

  // ① 单文件改名：新位置只解析一次，旧路径的条目消失。
  moveKeys(contents, 'src/keep.py', 'src/kept.py')
  await index.applyWrite(ROOT_KEY, {
    kind: 'rename',
    from: 'src/keep.py',
    to: 'src/kept.py',
    target: targetOf('src/kept.py'),
  })
  const afterFile = index.ensure(ROOT_KEY, root, source)
  assert.deepEqual(
    afterFile.items.map((item) => item.path).sort(),
    ['src/app/deep/item.py', 'src/app/order.py', 'src/kept.py'],
    '文件名改了，路径要跟着改，而且旧路径不许留下来',
  )
  assert.equal(afterFile.stamps.has('src/keep.py'), false)

  // ② 目录改名：整棵子树按前缀迁移，条目数与改名之前一致（不翻倍）。
  moveKeys(contents, 'src/app', 'lib/app')
  await index.applyWrite(ROOT_KEY, {
    kind: 'rename',
    from: 'src/app',
    to: 'lib/app',
    target: targetOf('lib/app'),
  })
  const afterDir = index.ensure(ROOT_KEY, root, source)
  assert.deepEqual(afterDir.items.map((item) => item.path).sort(), [
    'lib/app/deep/item.py',
    'lib/app/order.py',
    'src/kept.py',
  ])
  assert.equal(afterDir.items.length, 3, '改名是"搬家"，不是"再复制一份"')
  assert.deepEqual({ ...afterDir.byLanguage }, { py: 3 }, '按语言计数不能翻倍')
  assert.equal(afterDir.scanned, 3, '三个文件各一份印记')
  assert.ok(afterDir.version > warm.version)
})

test('★ 外部变更：TTL 到点后台校验一轮 —— 变了的重读、消失的摘掉、新增的解析，没变的读 0 次', async () => {
  const contents = {
    'a.py': 'class Alpha:\n    pass\n',
    'b.py': 'class Beta:\n    pass\n',
    'd.py': 'class Delta:\n    pass\n',
  }
  const versions = { 'a.py': 'v1', 'b.py': 'v1', 'd.py': 'v1' }
  const { source, root, readTextCalls } = memorySource(contents, { versions })
  // 时钟冻结 + 明确给 TTL：否则这条测试要么依赖真实时间，要么永远等不到校验。
  let clock = 1_000
  const index = createDeclarationIndex({ now: () => clock, verifyTtlMs: 30_000 })
  const warm = await waitFor(() => {
    const snapshot = index.ensure(ROOT_KEY, root, source)
    return snapshot.phase === 'warm' ? snapshot : undefined
  }, '建完')
  assert.deepEqual(names(warm), ['Alpha', 'Beta', 'Delta'])

  // 磁盘被外部改了三处（git checkout / 另一个编辑器 / 命令行），`d.py` 没动。
  contents['a.py'] = 'class Alpha:\n    pass\n\nclass Gamma:\n    pass\n'
  versions['a.py'] = 'v2'
  delete contents['b.py']
  contents['c.py'] = 'class Charlie:\n    pass\n'
  versions['c.py'] = 'v1'

  // 还没到 TTL：请求只读快照，一个目录都不列、一个文件都不读。
  const listedBefore = readTextCalls.length
  const beforeTtl = index.ensure(ROOT_KEY, root, source)
  assert.deepEqual(names(beforeTtl), ['Alpha', 'Beta', 'Delta'], 'TTL 没到就不该去碰磁盘')
  assert.equal(readTextCalls.length, listedBefore)

  clock += 30_001
  // 请求侧同步拿到**旧**快照，校验在后台跑（不 await）—— 外部变更不能把请求拖慢。
  const stale = index.ensure(ROOT_KEY, root, source)
  assert.ok(stale !== undefined)
  const patched = await waitFor(() => {
    const snapshot = index.ensure(ROOT_KEY, root, source)
    return snapshot.items.some((item) => item.name === 'Charlie') ? snapshot : undefined
  }, '校验拾起外部变更')

  assert.deepEqual(
    names(patched),
    ['Alpha', 'Charlie', 'Delta', 'Gamma'],
    '变了的（a.py 多出 Gamma）重读、消失的（b.py）摘掉、新增的（c.py）解析进来',
  )
  assert.equal(patched.items.some((item) => item.name === 'Beta'), false, '磁盘上已经删掉的文件不能留在快照里')
  assert.equal(
    readTextCalls.length - listedBefore,
    2,
    '一轮校验只该重读 a.py（变了）与 c.py（新），没变的 d.py 与已消失的 b.py 一次都不许读',
  )
  assert.deepEqual(
    patched.stamps.get('a.py'),
    { version: 'v2', size: Buffer.byteLength(contents['a.py']) },
    '印记换成新版本',
  )
  assert.equal(patched.stamps.has('b.py'), false)
  assert.ok(patched.version > warm.version)
})

test('★ 跳过表：声明索引用激进名单（env / site-packages / vendor 不进扫描）', async () => {
  const { source, root, readTextCalls } = memorySource({
    'app/models.py': 'class Order:\n    pass\n',
    'env/lib/python3.12/site-packages/requests/models.py': 'class Vendored:\n    pass\n',
    'vendor/lib/lib.go': 'package lib\n\ntype Hidden struct{}\n',
  })
  const index = createDeclarationIndex()
  const warm = await waitFor(() => {
    const snapshot = index.ensure(ROOT_KEY, root, source)
    return snapshot.phase === 'warm' ? snapshot : undefined
  }, '建完')

  assert.deepEqual(
    warm.items.map((item) => item.name),
    ['Order'],
    '第三方目录里的类型不该混进声明索引',
  )
  assert.equal(
    readTextCalls.some((path) => path.includes('/env/') || path.includes('/vendor/')),
    false,
    '激进名单里的目录连读都不该读',
  )
})
