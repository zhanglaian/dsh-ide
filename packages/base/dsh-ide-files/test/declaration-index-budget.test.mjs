// 票 06：**声明索引的性能与多语言配额验收**（宿主侧）。
//
// 性能断言用内存假工作区，不碰真磁盘：
//   · 2000 个源码文件从 `ensure` 到 `warm` 的墙钟时间 < 3s（宽松上限，防 CI 抖动；
//     方案预算见 spec「预算」表：2000 文件 ≤ 3s）；
//   · warm 之后再 `ensure` 必须是纯内存 —— 一次 `listDir` 都不许再发生。
//
// 配额断言是端到端的：先让真实索引扫出一份「TS 很多、Go 很少」的快照，再用路由
// 的切片函数按 limit=10 取一单，证明 `byLanguage` 里两种语言都在（票 05 的
// 「大前端不能把小后端挤成 0 条」）。纯函数边界另有 `declarations-route.test.mjs`。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createDeclarationIndex } from '../lib/search/declaration-index.js'
import { sliceDeclarationsWithQuota } from '../lib/routes.js'

/** 假工作区根。 */
const ROOT_KEY = '/budget-ws'

/**
 * 造一个内存工作区（只实现索引真的会碰的两个成员）。
 *
 * 目录结构每次 `listDir` 现算，正文直接读 `contents` —— 和真实后端的
 * 「稳定顺序 + 只读」对齐，也方便断言「warm 之后不再列目录」。
 *
 * @param contents - 工作区相对路径 → 文件正文。
 * @returns `{ source, root, listDirCalls }`。
 */
function memorySource(contents) {
  const listDirCalls = []
  const root = { targetKey: ROOT_KEY, displayPath: ROOT_KEY }
  const targetOf = (rel) => ({ targetKey: `${ROOT_KEY}/${rel}`, displayPath: `${ROOT_KEY}/${rel}` })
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
        const rel = target.targetKey === ROOT_KEY ? '' : target.targetKey.slice(ROOT_KEY.length + 1)
        const { directories, files } = childrenOf(rel)
        return [
          ...directories.map((name) => ({
            name,
            type: 'directory',
            target: targetOf(rel === '' ? name : `${rel}/${name}`),
          })),
          ...files.map((name) => {
            const child = rel === '' ? name : `${rel}/${name}`
            return {
              name,
              type: 'file',
              target: targetOf(child),
              size: Buffer.byteLength(contents[child] ?? ''),
            }
          }),
        ].sort((left, right) => left.name.localeCompare(right.name))
      },
      async readText(target) {
        const rel = target.targetKey.slice(ROOT_KEY.length + 1)
        const text = contents[rel]
        if (text === undefined) throw new Error('ENOENT: no such file')
        return text
      },
    },
  }
  return { source, root, listDirCalls }
}

/**
 * 等索引进入 warm（每轮让出一次事件循环，让后台构建推进）。
 *
 * @param index - 索引实例。
 * @param root - 工作区根。
 * @param source - 内存工作区。
 * @returns warm 快照。
 */
async function waitWarm(index, root, source) {
  for (let round = 0; round < 2000; round += 1) {
    const snapshot = index.ensure(ROOT_KEY, root, source)
    if (snapshot.phase === 'warm') return snapshot
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error('声明索引一直没到 warm')
}

/** 2000 个源码文件：40 个目录 × 50 个 TS 文件，每文件一条声明。 */
function twoThousandFiles() {
  const contents = {}
  for (let directory = 0; directory < 40; directory += 1) {
    for (let file = 0; file < 50; file += 1) {
      contents[`src/d${String(directory)}/C${String(directory)}x${String(file)}.ts`] =
        `export interface C${String(directory)}x${String(file)} {\n  id: string\n}\n`
    }
  }
  return contents
}

/** 10000 个源码文件：100 个目录 × 100 个 TS 文件，每文件一条声明。 */
function tenThousandFiles() {
  const contents = {}
  for (let directory = 0; directory < 100; directory += 1) {
    for (let file = 0; file < 100; file += 1) {
      contents[`src/d${String(directory)}/C${String(directory)}x${String(file)}.ts`] =
        `export interface C${String(directory)}x${String(file)} {\n  id: string\n}\n`
    }
  }
  return contents
}

test('★ 预算：2000 个源码文件 warm < 3s（宽松上限），warm 之后再 ensure 是纯内存', async () => {
  const contents = twoThousandFiles()
  const { source, root, listDirCalls } = memorySource(contents)
  const index = createDeclarationIndex()
  const startedAt = performance.now()
  const warm = await waitWarm(index, root, source)
  const elapsedMs = performance.now() - startedAt

  assert.equal(warm.items.length, 2000, '2000 个文件每个一条声明')
  assert.deepEqual({ ...warm.byLanguage }, { ts: 2000 })
  assert.equal(warm.complete, true)
  assert.ok(elapsedMs < 3000, `2000 个文件 warm 用了 ${elapsedMs.toFixed(0)}ms，超过 3s 预算`)

  // warm 之后：版本轮询 / 再次查询都不该碰磁盘（纯内存）。
  const listedAtWarm = listDirCalls.length
  for (let round = 0; round < 3; round += 1) {
    const again = index.ensure(ROOT_KEY, root, source)
    assert.equal(again.phase, 'warm')
    assert.equal(again.items, warm.items, '快照条目引用不该在 warm 之后重建（会白重渲染）')
  }
  assert.equal(listDirCalls.length, listedAtWarm, 'warm 之后又列了目录：查询不再是纯内存')
})

test('★ 预算：10000 个源码文件冷启动构建 < 15s（方案「预算」表）', async () => {
  const contents = tenThousandFiles()
  const { source, root } = memorySource(contents)
  const index = createDeclarationIndex()
  const startedAt = performance.now()
  const warm = await waitWarm(index, root, source)
  const elapsedMs = performance.now() - startedAt

  assert.equal(warm.items.length, 10_000, '一万个文件每个一条声明')
  assert.equal(warm.complete, true)
  assert.equal(warm.truncated, false, '10000 < 20000，不该标截断')
  assert.ok(
    elapsedMs < 15_000,
    `10000 个文件 warm 用了 ${elapsedMs.toFixed(0)}ms，超过 15s 预算（方案「预算」表）`,
  )
  index.dispose()
})

test('★ 写后可见（一次按键内）：warm 之后 applyWrite 新声明，下一次 ensure 立刻看得到且不重扫', async () => {
  const contents = { 'app/models.py': 'class Order:\n    pass\n' }
  const { source, root, listDirCalls } = memorySource(contents)
  const index = createDeclarationIndex()
  const warm = await waitWarm(index, root, source)
  assert.deepEqual(warm.items.map((entry) => entry.name), ['Order'])
  const listedAtWarm = listDirCalls.length

  // 保存路径：调用方手上已经有新正文，索引就地 patch，不重读盘、不重扫目录。
  await index.applyWrite(ROOT_KEY, {
    kind: 'write',
    path: 'app/models.py',
    text: 'class Order:\n    pass\n\nclass OrderId:\n    pass\n',
    size: 44,
  })
  const after = index.ensure(ROOT_KEY, root, source)
  assert.deepEqual(after.items.map((entry) => entry.name).sort(), ['Order', 'OrderId'])
  assert.ok(after.version > warm.version, '写后版本必须自增，客户端下一次 since 轮询才看得见')
  assert.equal(listDirCalls.length, listedAtWarm, '写后可见不该靠重扫目录')
})

test('★ 多语言配额（端到端）：TS 很多、Go 很少时 limit=10 仍给 Go 保底，byLanguage 两种语言都在', async () => {
  // 扫描顺序是 TS 在前、Go 在最后 —— 朴素 slice 会把 Go 整个挤掉。
  const contents = {}
  for (let file = 0; file < 30; file += 1) {
    contents[`app/Ts${String(file)}.ts`] = `export interface Ts${String(file)} {\n  id: string\n}\n`
  }
  contents['zz/go1.go'] = 'type Go1 struct {\n\tid int\n}\n'
  contents['zz/go2.go'] = 'type Go2 interface {\n\tFind() error\n}\n'

  const { source, root } = memorySource(contents)
  const index = createDeclarationIndex()
  const warm = await waitWarm(index, root, source)
  assert.deepEqual({ ...warm.byLanguage }, { ts: 30, go: 2 }, '索引自身要按语言计数')

  const sliced = sliceDeclarationsWithQuota(warm.items, 10)
  assert.equal(sliced.items.length, 10, '切片总数仍是 limit')
  assert.ok((sliced.byLanguage.ts ?? 0) > 0, `TS 被挤掉了：${JSON.stringify(sliced.byLanguage)}`)
  assert.ok((sliced.byLanguage.go ?? 0) > 0, `Go 被大 TS 前端挤掉了：${JSON.stringify(sliced.byLanguage)}`)
  assert.equal(
    sliced.items.some((entry) => entry.language === 'go'),
    true,
    '结果里一条 Go 都没有',
  )
})
