// **依赖树加载器**（devtools-ux-pass 票 03）的行为回归。
//
// 验收口径全部是可观察行为（用**假 host** 数调用次数，不需要真跑 Maven）：
//   · 展开 Dependencies 只显示本地直接依赖 → 零 Maven 调用；
//   · 展开某条直接依赖 → 才发一次；重复点 / 已加载 → 不再发；
//   · 两个模块先后展开 → 第 2 个进 FIFO 队列，前一个结束**自动**开始；
//   · Reload → 在飞请求被 abort（宿主侧据此 kill 进程）、内存缓存与队列清空，
//     Reload 前的结果迟到也不回填；失败可重试。
//
// 状态机在 `src/client/dependency-loader.ts`（不依赖 React），测试直接驱动它。
import assert from 'node:assert/strict'
import test from 'node:test'

const { createDependencyLoader } = await import('../../.scratch/client/client/dependency-loader.js')

/**
 * 等一个宏任务，让 Promise 回调（resolve → then → notify）结算。
 * @returns Promise。
 */
function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * 一个可控的假 host：记录每次 `mavenDependencies` 调用，手动 resolve / reject。
 * @returns `{ calls, fetchTree }`。
 */
function fakeHost() {
  const calls = []
  return {
    calls,
    fetchTree(dir, signal) {
      return new Promise((resolve, reject) => {
        calls.push({ dir, signal, resolve, reject })
      })
    },
  }
}

/**
 * 造一个依赖树（depth 0 = 模块自己）。
 * @param artifactId - 模块 artifactId。
 * @returns 节点数组。
 */
function treeOf(artifactId) {
  return [
    { depth: 0, groupId: 'com.shop', artifactId, version: '1' },
    { depth: 1, groupId: 'com.x', artifactId: `${artifactId}-dep`, version: '2', direct: true },
  ]
}

test('★ 票 03：第一段只显示直接依赖（零 Maven）；展开直接依赖才发一次；已加载命中缓存', async () => {
  const host = fakeHost()
  let changes = 0
  const loader = createDependencyLoader({
    fetchTree: host.fetchTree,
    onChange: () => {
      changes += 1
    },
  })
  assert.deepEqual(loader.deps, {}, '第一段：没有任何模块请求过')
  assert.deepEqual(loader.queue, { pending: [] }, '队列空')
  assert.equal(host.calls.length, 0, '直接依赖路径不触发 Maven（本地 pom 解析）')

  assert.deepEqual(loader.request('order-service'), { kind: 'needs-tree' }, '展开某条直接依赖 → 需要 tree')
  assert.equal(host.calls.length, 1, '展开直接依赖才发一次依赖树请求')
  assert.equal(host.calls[0].dir, 'order-service')

  loader.request('order-service')
  assert.equal(host.calls.length, 1, '本模块在飞：重复展开不重复发')

  host.calls[0].resolve(treeOf('order-service'))
  await tick()
  assert.deepEqual(loader.deps['order-service'], { kind: 'ready', tree: treeOf('order-service') }, '结果落到该模块')
  assert.deepEqual(loader.queue, { pending: [] })

  assert.deepEqual(loader.request('order-service'), { kind: 'cached' }, '已加载 → 命中内存缓存，不再请求')
  assert.equal(host.calls.length, 1, '缓存命中零请求')
  assert.ok(changes >= 2, '状态变化会通知渲染')
})

test('★ 票 03：第二个模块排队（第 N 位）而不是丢弃；前一个结束自动开始', async () => {
  const host = fakeHost()
  const loader = createDependencyLoader({ fetchTree: host.fetchTree, onChange: () => undefined })
  assert.deepEqual(loader.request('a'), { kind: 'needs-tree' })
  assert.deepEqual(loader.request('b'), { kind: 'needs-tree' })
  assert.deepEqual(loader.request('c'), { kind: 'needs-tree' })
  assert.deepEqual(loader.queue, { running: 'a', pending: ['b', 'c'] }, '同一时刻只有一个在跑，其余 FIFO')
  assert.equal(host.calls.length, 1, '只有一个 Maven JVM')

  // 排队中的模块再展开一次：只报告位次，不重复入队。
  assert.deepEqual(loader.request('b'), { kind: 'queued', position: 1 }, '第 1 位 = 下一个')
  assert.deepEqual(loader.request('c'), { kind: 'queued', position: 2 })
  assert.deepEqual(loader.queue, { running: 'a', pending: ['b', 'c'] })

  host.calls[0].resolve(treeOf('a'))
  await tick()
  assert.equal(loader.queue.running, 'b', '前一个结束 → 队列自动前进（无需再点）')
  assert.equal(host.calls.length, 2)

  host.calls[1].resolve(treeOf('b'))
  await tick()
  assert.equal(loader.queue.running, 'c')
  assert.equal(host.calls.length, 3)

  host.calls[2].resolve(treeOf('c'))
  await tick()
  assert.deepEqual(loader.queue, { pending: [] }, '全部跑完队列复位')
  assert.deepEqual(Object.keys(loader.deps).sort(), ['a', 'b', 'c'])
})

test('★ 票 03：Reload 取消在飞请求（abort）、清内存与队列；迟到结果不回填', async () => {
  const host = fakeHost()
  const loader = createDependencyLoader({ fetchTree: host.fetchTree, onChange: () => undefined })
  loader.request('a')
  loader.request('b')
  const inFlight = host.calls[0].signal
  assert.equal(inFlight.aborted, false)

  loader.reset()
  assert.equal(inFlight.aborted, true, 'Reload 真的 abort（宿主侧 signal → kill 进程），不是只丢结果')
  assert.deepEqual(loader.deps, {}, '内存缓存清空（磁盘缓存在宿主侧保留）')
  assert.deepEqual(loader.queue, { pending: [] }, '队列清空：排队的 b 不会被 reset 后偷偷续跑')
  assert.equal(host.calls.length, 1, 'reset 不会启动排队的模块')

  // Reset 之前发出的请求晚到：代次不一致 → 丢弃。
  host.calls[0].resolve(treeOf('a'))
  await tick()
  assert.deepEqual(loader.deps, {}, 'Reload 前的结果迟到不回填')
  assert.deepEqual(loader.queue, { pending: [] })
})

test('★ 票 03：失败可重试；取消不作为错误写回', async () => {
  const host = fakeHost()
  const loader = createDependencyLoader({ fetchTree: host.fetchTree, onChange: () => undefined })
  loader.request('a')
  host.calls[0].reject(new Error('mvn dependency:tree failed (exit 1)'))
  await tick()
  assert.deepEqual(loader.deps.a, { kind: 'error', message: 'mvn dependency:tree failed (exit 1)' })

  assert.deepEqual(loader.request('a'), { kind: 'needs-tree' }, '错误条目允许重试')
  assert.equal(host.calls.length, 2)
  host.calls[1].resolve(treeOf('a'))
  await tick()
  assert.equal(loader.deps.a.kind, 'ready')

  // 取消（非重试路径）：abort 后旧请求 reject → 写回 idle 而不是错误。
  loader.request('b')
  loader.reset()
  const late = host.calls[2]
  late.reject(new Error('aborted'))
  await tick()
  assert.equal(loader.deps.b, undefined, 'reset 丢弃取消请求，不产生 error 条目')
})
