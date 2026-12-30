// 声明索引的**增量更新**：外部变更怎么被拾起，以及写入口怎么把变更推进索引。
//
// 两个数据源要分开看，因为它们的失败模式完全不同：
//
//   · `ctx.fs.watch` 可用 —— 订阅 root，回调 debounce 之后跑一轮校验；
//   · 不可用（平台没实现 / 后端不支持 / 运行中被降级）—— 在读路径上用 TTL
//     兜底，请求照旧立刻返回旧快照。
//
// 校验本身在 `declaration-index.test.mjs` 里按"对齐磁盘"的语义测过了；本文件
// 测的是**谁在什么时候触发它**，以及触发失败时索引还能不能用。
//
// 最后一组是写路径接线：`DevtoolsFilesService` 的四个写入口成功后要把变更推给
// **同一个**索引实例（就是路由在用的那个），否则"保存完立刻搜得到"就断了。
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile, rename as renameReal } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, relative, isAbsolute } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createDeclarationIndex } from '../lib/search/declaration-index.js'
import { DevtoolsFilesService } from '../lib/service.js'

/** 假工作区根。 */
const ROOT_KEY = '/ws'

/**
 * 等一个同步条件成立（每轮让出一次事件循环，让后台任务推进）。
 *
 * @param predicate - 返回真值即完成；返回值会原样返回。
 * @param label - 超时时的报错信息。
 * @returns `predicate` 的真值。
 */
async function waitFor(predicate, label = '条件') {
  const deadline = Date.now() + 10_000
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await new Promise((done) => setTimeout(done, 5))
  }
}

/** 快照里的声明名，排序后便于断言。 */
function names(snapshot) {
  return snapshot.items.map((item) => item.name).sort()
}

/**
 * 造一个内存工作区，**带 watch**。
 *
 * 正文 / 版本直接读调用方给的对象，所以测试可以像改磁盘一样改 `contents`
 * 而不必重建工作区；`watch` 只登记参数，由测试手动触发回调。
 *
 * @param contents - 工作区相对路径 → 文件正文（调用方可变）。
 * @param options - `versions`（相对路径 → FsVersion）、`watchFails`（订阅就抛）、
 *   `root`（工作区根，默认 `ROOT_KEY`）。
 * @returns `{ source, root, watchers, readTextCalls }`。
 */
function watchedSource(contents, options = {}) {
  const rootKey = options.root ?? ROOT_KEY
  const versions = options.versions ?? {}
  const watchers = []
  const readTextCalls = []
  const root = { targetKey: rootKey, displayPath: rootKey }
  const targetOf = (rel) => ({ targetKey: `${rootKey}/${rel}`, displayPath: `${rootKey}/${rel}` })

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
        const text = contents[target.targetKey.slice(rootKey.length + 1)]
        if (text === undefined) throw new Error('ENOENT: no such file')
        return text
      },
      async watch(target, changed, signal) {
        const watcher = { target, changed, signal, closed: 0 }
        watchers.push(watcher)
        // 平台不支持 watch 的形态就是**订阅本身就抛**。
        if (options.watchFails === true) throw new Error('FS_WATCH_UNSUPPORTED: not implemented')
        return async () => {
          watcher.closed += 1
        }
      },
    },
  }
  return { source, root, watchers, readTextCalls }
}

/**
 * 起一个索引并等到 warm。
 *
 * root 键取 `root.targetKey` —— 和 `registerRoutes` / `service.ts` 用同一个
 * 规范化键，内存假工作区与真实临时目录都是这样。
 *
 * @param index - 索引。
 * @param root - 工作区根目标。
 * @param source - 列目录 / 读正文 / 订阅的能力。
 * @returns warm 快照。
 */
async function warmIndex(index, root, source) {
  return waitFor(() => {
    const snapshot = index.ensure(root.targetKey, root, source)
    return snapshot.phase === 'warm' ? snapshot : undefined
  }, '索引进入 warm')
}

// ─────────────────────── watch 可用：事件驱动 ───────────────────────

test('★ watch：订阅 root、回调 debounce 之后跑一轮校验（不靠 TTL）', async () => {
  const contents = { 'a.py': 'class Alpha:\n    pass\n' }
  const versions = { 'a.py': 'v1' }
  const { source, root, watchers } = watchedSource(contents, { versions })
  // 时钟冻死 + TTL 极长：这一轮校验只可能是 watch 触发的。
  const index = createDeclarationIndex({ now: () => 0, verifyTtlMs: 10_000_000, watchDebounceMs: 1 })
  const warm = await warmIndex(index, root, source)
  assert.deepEqual(names(warm), ['Alpha'])
  assert.equal(watchers.length, 1, '每个 root 订阅一次')
  assert.equal(watchers[0].target.targetKey, ROOT_KEY, '订阅的是工作区根，不是某个子目录')
  assert.equal(watchers[0].signal.aborted, false)

  // 外部改了工作区（git checkout / 另一个编辑器）：版本与内容都变。
  contents['b.py'] = 'class Beta:\n    pass\n'
  versions['b.py'] = 'v1'
  watchers[0].changed()
  // 同一阵抖动里连着来几个事件：debounce 之后只该跑一轮校验。
  watchers[0].changed()
  watchers[0].changed()

  const patched = await waitFor(() => {
    const snapshot = index.ensure(ROOT_KEY, root, source)
    return snapshot.items.some((item) => item.name === 'Beta') ? snapshot : undefined
  }, 'watch 触发校验拾起新文件')
  assert.deepEqual(names(patched), ['Alpha', 'Beta'])
  assert.ok(patched.version > warm.version)

  index.dispose()
})

test('★ watch：dispose 之后订阅被关掉，回调不再触发校验', async () => {
  const contents = { 'a.py': 'class Alpha:\n    pass\n' }
  const versions = { 'a.py': 'v1' }
  const { source, root, watchers } = watchedSource(contents, { versions })
  const index = createDeclarationIndex({ now: () => 0, watchDebounceMs: 1 })
  await warmIndex(index, root, source)

  index.dispose()
  await waitFor(() => watchers[0].closed === 1, 'dispose 关掉订阅')
  // 关掉之后即使有人还在回调里推事件，索引也不该再干活（更不该抛错）。
  watchers[0].changed()
  await new Promise((done) => setTimeout(done, 10))
  assert.equal(watchers[0].closed, 1, '关闭只做一次')
})

test('★ LRU 淘汰时退订：被挤掉的 root 不再收事件（否则是个一直排校验的孤儿）', async () => {
  const workspaces = Array.from({ length: 5 }, (_, at) => {
    const key = `/ws${String(at)}`
    return {
      key,
      ...watchedSource(
        { 'a.py': `class C${String(at)}:\n    pass\n` },
        { versions: { 'a.py': 'v1' }, root: key },
      ),
    }
  })
  const index = createDeclarationIndex({ now: () => 0, watchDebounceMs: 1 })
  for (const workspace of workspaces) await warmIndex(index, workspace.root, workspace.source)
  assert.equal(workspaces.every((workspace) => workspace.watchers.length === 1), true, '每个 root 订阅一次')

  // 第 5 个进来把最老的 ws0 挤掉：它的订阅必须一起关掉。
  await waitFor(() => workspaces[0].watchers[0].closed === 1, '被淘汰的 root 退订')
  assert.equal(workspaces[4].watchers[0].closed, 0, '还在的 root 不该被误退订')

  index.dispose()
  await waitFor(
    () => workspaces.slice(1).every((workspace) => workspace.watchers[0].closed === 1),
    'dispose 把剩下的全退订',
  )
})

// ─────────────────────── watch 不可用：自动降级 ───────────────────────

test('★ watch 抛错 → 自动降级到 TTL 校验，索引照旧可用', async () => {
  const contents = { 'a.py': 'class Alpha:\n    pass\n' }
  const versions = { 'a.py': 'v1' }
  const { source, root, watchers } = watchedSource(contents, { versions, watchFails: true })
  let clock = 0
  const index = createDeclarationIndex({
    now: () => clock,
    verifyTtlMs: 1_000,
    watchDebounceMs: 1,
  })
  const warm = await warmIndex(index, root, source)
  assert.deepEqual(names(warm), ['Alpha'], '订阅失败不能影响建索引本身')
  assert.equal(watchers.length, 1, '只试一次，不到处重试')

  // 降级之后靠 TTL：先证明没到点不干活，再证明到点会被拾起。
  contents['b.py'] = 'class Beta:\n    pass\n'
  versions['b.py'] = 'v1'
  const unchanged = index.ensure(ROOT_KEY, root, source)
  assert.deepEqual(names(unchanged), ['Alpha'], 'TTL 没到就只读快照')

  clock += 1_001
  index.ensure(ROOT_KEY, root, source)
  const patched = await waitFor(() => {
    const snapshot = index.ensure(ROOT_KEY, root, source)
    return snapshot.items.some((item) => item.name === 'Beta') ? snapshot : undefined
  }, 'TTL 校验拾起外部变更')
  assert.deepEqual(names(patched), ['Alpha', 'Beta'])

  index.dispose()
})

test('★ 校验失败只记日志：listDir 抛错时快照保持可用，不抛未处理 rejection', async () => {
  const contents = { 'a.py': 'class Alpha:\n    pass\n' }
  const versions = { 'a.py': 'v1' }
  const { source, root, watchers } = watchedSource(contents, { versions })
  const index = createDeclarationIndex({ now: () => 0, watchDebounceMs: 1 })
  const warm = await warmIndex(index, root, source)
  assert.deepEqual(names(warm), ['Alpha'])

  // 校验轮里列目录全线失败：模拟工作区被挂断 / 权限被收走。
  source.fs.listDir = async () => {
    throw new Error('EIO: disk on fire')
  }
  // 真的让一轮校验跑起来（走 watch，而不是靠一个永远不会到的 TTL）。
  watchers[0].changed()
  await new Promise((done) => setTimeout(done, 20))

  const after = index.ensure(ROOT_KEY, root, source)
  assert.deepEqual(names(after), ['Alpha'], '校验失败不许清空快照 —— 那等于把搜索变成空白')
  assert.equal(after.phase, 'warm')

  index.dispose()
})

/**
 * 造一个假定时器调度器。
 *
 * 后台 TTL 校验是**时间相关**的行为：真等 30 秒不可接受，只看"有没有副作用"
 * 又证明不了定时器挂对了。注入之后既能断言挂了几只、间隔多少，也能手动让它们
 * 到点 —— 和注入 `now` 是同一个理由。
 *
 * @returns `{ timers, setInterval, clearInterval }`。
 */
function fakeScheduler() {
  const timers = []
  return {
    timers,
    setInterval(handler, ms) {
      const timer = {
        handler,
        ms,
        cleared: 0,
        unrefed: false,
        unref() {
          this.unrefed = true
        },
      }
      timers.push(timer)
      return timer
    },
    clearInterval(timer) {
      timer.cleared += 1
    },
  }
}

test('★ 后台 TTL：watch 不可用时每 30s 校验一轮，不需要任何请求', async () => {
  const contents = {
    'a.py': 'class Alpha:\n    pass\n',
    'b.py': 'class Beta:\n    pass\n',
  }
  const versions = { 'a.py': 'v1', 'b.py': 'v1' }
  const { source, root, readTextCalls } = watchedSource(contents, { versions })
  // 平台根本没实现 watch：这才是"必须靠后台定时器"的场景。
  delete source.fs.watch

  const scheduler = fakeScheduler()
  let clock = 1_000
  const index = createDeclarationIndex({
    now: () => clock,
    verifyTtlMs: 30_000,
    setInterval: scheduler.setInterval,
    clearInterval: scheduler.clearInterval,
  })
  const warm = await warmIndex(index, root, source)
  assert.deepEqual(names(warm), ['Alpha', 'Beta'])
  assert.equal(scheduler.timers.length, 1, 'watch 不可用时 warm 之后必须挂一个后台校验定时器')
  assert.equal(scheduler.timers[0].ms, 30_000, '间隔就是 TTL')
  assert.equal(scheduler.timers[0].unrefed, true, '后台定时器不能把进程吊着')

  // 外部改了 a.py（b.py 没动）。注意：**一次 ensure 都不调**。
  contents['a.py'] = 'class Alpha:\n    pass\n\nclass Gamma:\n    pass\n'
  versions['a.py'] = 'v2'
  const readsBefore = readTextCalls.length
  clock += 30_000
  scheduler.timers[0].handler()

  await waitFor(() => readTextCalls.length > readsBefore, '定时器到点后重读变了的文件')
  assert.equal(
    readTextCalls.length - readsBefore,
    1,
    '定时校验只该重读变了的 a.py，没变的 b.py 一次都不许读',
  )

  const patched = index.ensure(ROOT_KEY, root, source)
  assert.deepEqual(names(patched), ['Alpha', 'Beta', 'Gamma'], '没有任何请求也要把外部变更拾起来')

  index.dispose()
  assert.equal(scheduler.timers[0].cleared, 1, 'dispose 要清掉定时器')
})

test('★ 后台 TTL：watch 可用时不起定时器（事件驱动就够了）', async () => {
  const { source, root } = watchedSource(
    { 'a.py': 'class Alpha:\n    pass\n' },
    { versions: { 'a.py': 'v1' } },
  )
  const scheduler = fakeScheduler()
  const index = createDeclarationIndex({
    now: () => 0,
    setInterval: scheduler.setInterval,
    clearInterval: scheduler.clearInterval,
  })
  await warmIndex(index, root, source)
  assert.equal(scheduler.timers.length, 0, 'watch 订阅成功就不该再叠一层轮询')
  index.dispose()
})

test('★ 后台 TTL：LRU 淘汰被挤掉的 root 时清掉它的定时器', async () => {
  const scheduler = fakeScheduler()
  const index = createDeclarationIndex({
    now: () => 0,
    setInterval: scheduler.setInterval,
    clearInterval: scheduler.clearInterval,
  })
  const workspaces = Array.from({ length: 5 }, (_, at) => {
    const key = `/ttl-ws${String(at)}`
    const { source, root } = watchedSource(
      { 'a.py': `class C${String(at)}:\n    pass\n` },
      { versions: { 'a.py': 'v1' }, root: key },
    )
    delete source.fs.watch
    return { key, source, root }
  })
  for (const workspace of workspaces) await warmIndex(index, workspace.root, workspace.source)

  assert.equal(
    scheduler.timers.filter((timer) => timer.cleared === 0).length,
    4,
    '常驻 4 个 root，所以只留 4 只定时器',
  )
  assert.equal(scheduler.timers[0].cleared, 1, '被挤掉的最老 root 的定时器必须清掉，否则是个孤儿')
  index.dispose()
  assert.equal(
    scheduler.timers.every((timer) => timer.cleared === 1),
    true,
    'dispose 把剩下的全清掉',
  )
})

// ─────────────────── 写路径接线：service ↔ 同一个索引 ───────────────────

/**
 * 造一个够用的假宿主上下文（真 cordis `Context` + 真实临时工作区）。
 *
 * 服务是真的 `DevtoolsFilesService`（写面完整跑一遍），只有宿主的外部依赖
 * 是假的：这样"写完立刻搜得到"是端到端成立的，而不是靠 mock 服务。
 *
 * @param root - 工作区根绝对路径。
 * @param index - 声明索引实例（同时 provide 给 `ctx`，和插件里一样）。
 * @returns 已就绪的上下文。
 */
async function hostContext(root, index) {
  const ctx = new Context()
  ctx.provide('typert', {})
  ctx.provide('devtoolsDeclarationIndex', index)
  ctx.provide('fs', {
    async resolve(path, opts) {
      const absolute = resolve(opts?.cwd ?? root, path)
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
        const info = await stat(target.targetKey)
        const type = info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other'
        return { version: `v${String(info.mtimeMs)}`, type, size: info.size }
      } catch {
        return undefined
      }
    },
    async readByteRange(target) {
      return readFile(target.targetKey)
    },
    async readText(target) {
      return readFile(target.targetKey, 'utf8')
    },
    async listDir(target) {
      const { readdir } = await import('node:fs/promises')
      const entries = []
      for (const name of await readdir(target.targetKey)) {
        const absolute = join(target.targetKey, name)
        const info = await stat(absolute)
        entries.push({
          name,
          type: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other',
          target: { targetKey: absolute, displayPath: absolute },
          version: `v${String(info.mtimeMs)}`,
          size: info.size,
        })
      }
      return entries.sort((left, right) => left.name.localeCompare(right.name))
    },
    // 写面：真实落盘，版本跟着 mtime 走（与 listDir 报的一致）。
    async writeText(target, content) {
      await writeFile(target.targetKey, content)
      const info = await stat(target.targetKey)
      return { operation: 'update', version: `v${String(info.mtimeMs)}` }
    },
    // 索引用不到，但改名要走它。
    __rename: renameReal,
  })
  ctx.provide('sessions', { get: () => undefined })
  ctx.provide('sandboxPolicy', { resolve: () => ({}) })
  ctx.plugin(DevtoolsFilesService, {
    maxEditableBytes: 1_000_000,
    pageBytes: 1_000_000,
    uploadMaxBytes: 1_000_000,
    htmlPreview: true,
    wordWrap: false,
    previewMode: 'preview',
    logLevel: 'silent',
  })
  await waitFor(() => ctx.get('devtoolsFiles') !== undefined, '文件服务就绪')
  return ctx
}

/**
 * 建一个临时工作区，跑一段测试，然后删掉。
 *
 * @param files - 相对路径 → 内容。
 * @param run - 收到根路径与可用的服务。
 */
async function withHost(files, run) {
  const created = await mkdtemp(join(tmpdir(), 'dsh-decl-watch-'))
  for (const [rel, body] of Object.entries(files)) {
    const absolute = join(created, rel)
    await mkdir(resolve(absolute, '..'), { recursive: true })
    await writeFile(absolute, body)
  }
  const root = await realpath(created)
  const index = createDeclarationIndex()
  try {
    const ctx = await hostContext(root, index)
    await run(root, ctx.get('devtoolsFiles'), index, ctx)
  } finally {
    index.dispose()
    await rm(created, { recursive: true, force: true })
  }
}

/** 一个会话的工作区作用域。 */
function scopeOf(root) {
  return { sessionId: 'sess-1', workspaceRoot: root }
}

test('★ 写路径接线：writeText 之后同一个 root 的快照立刻看得见新类', async () => {
  await withHost({ 'a.java': 'class Alpha {}\n' }, async (root, service, index) => {
    const scope = scopeOf(root)
    const rootTarget = await service.ctx.fs.resolve(root)
    const warm = await warmIndex(index, rootTarget, service.ctx)
    assert.deepEqual(names(warm), ['Alpha'])

    await service.writeText(scope, 'a.java', 'class Beta {}\n', null)

    const patched = index.ensure(rootTarget.targetKey, rootTarget, service.ctx)
    assert.deepEqual(names(patched), ['Beta'], '保存之后必须立刻可见，不能等下一轮校验')
    assert.ok(patched.version > warm.version, '版本要前进，客户端才会重取')
  })
})

test('★ 写路径接线：删目录要整棵子树消失，改名不产生重复条目', async () => {
  await withHost(
    {
      'src/app/order.py': 'class Order:\n    pass\n',
      'src/app/item.py': 'class Item:\n    pass\n',
      'src/keep.py': 'class Keep:\n    pass\n',
    },
    async (root, service, index) => {
      const scope = scopeOf(root)
      const rootTarget = await service.ctx.fs.resolve(root)
      await warmIndex(index, rootTarget, service.ctx)

      // ① 改名目录：旧路径摘掉、新路径解析进来，条目不翻倍。
      // `rename(2)` 不建父目录，现实里用户也是先把目录建出来。
      await mkdir(join(root, 'lib'))
      await service.renameEntry(scope, 'src/app', 'lib/app')
      const renamed = index.ensure(rootTarget.targetKey, rootTarget, service.ctx)
      assert.deepEqual(
        renamed.items.map((item) => item.path).sort(),
        ['lib/app/item.py', 'lib/app/order.py', 'src/keep.py'],
      )
      assert.equal(renamed.items.length, 3)

      // ② 删目录：整棵子树消失。
      await service.removeEntries(scope, ['lib/app'])
      const removed = index.ensure(rootTarget.targetKey, rootTarget, service.ctx)
      assert.deepEqual(names(removed), ['Keep'])
    },
  )
})
