/**
 * 「放弃全部更改」三分支计划的测试。
 *
 * 这一块是**用户报过的 bug**（"git 里面有新增文件，我全部回滚会报错"）：
 * 分组头上的「放弃所有更改」把 mixed 分组里的**未跟踪**路径一起传给了
 * `git.discard`，宿主拒绝整批（`N paths cannot be discarded this way`），
 * 结果什么都没放弃、只弹一条英文报错。
 *
 * 修法的核心是一个纯函数 `planDiscard()`：把一批文件分成
 * **取消暂存 / 还原 / 删除** 三类。这里把边界钉死（含"暂存新增"与"同路径出现在
 * 两个分组"这种真实数据），另外用假 io 钉住**执行顺序**与失败短路语义 ——
 * 顺序错了的后果不是报错，而是"取消暂存了、文件却没删"。
 *
 * 被测代码是 `tsc` 编译到 `.scratch/client/` 的产物（见 package.json 的 test
 * 脚本）—— 客户端源码本身不产出可被 node 直接 import 的 JS。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

const { planDiscard, applyDiscardPlan } = await import('../../.scratch/client/client/scm/discard.js')

/**
 * 造一个 `GitFileStatus`。
 *
 * @param path - 仓库相对路径。
 * @param overrides - 覆盖字段（默认：已跟踪、未暂存、已修改）。
 * @returns 文件状态。
 */
function file(path, overrides = {}) {
  return {
    path,
    index: ' ',
    worktree: 'M',
    code: 'M',
    staged: false,
    unstaged: true,
    untracked: false,
    ignored: false,
    conflicted: false,
    submodule: '',
    ...overrides,
  }
}

/** 未跟踪文件。 */
function untracked(path) {
  return file(path, { index: ' ', worktree: '?', code: '?', staged: false, untracked: true })
}

/** 已暂存的新增文件（`X = A`，从未提交过）。 */
function stagedNew(path) {
  return file(path, { index: 'A', worktree: ' ', code: 'A', staged: true, unstaged: false })
}

/** 已暂存的已跟踪修改。 */
function stagedModified(path) {
  return file(path, { index: 'M', worktree: ' ', code: 'M', staged: true, unstaged: false })
}

/** 同一个文件既暂存又改动（`MM`，会同时出现在两个分组里）。 */
function stagedAndModified(path) {
  return file(path, { index: 'M', worktree: 'M', code: 'M', staged: true, unstaged: true })
}

// ══════════════════════════════════════════════════════════════════
test('混合分组：修改的还原、未跟踪的删掉，互不干扰', () => {
  const plan = planDiscard([file('tracked.txt'), untracked('brand-new.txt')])
  assert.deepEqual(plan, {
    unstage: [],
    restore: ['tracked.txt'],
    remove: ['brand-new.txt'],
  })
})

test('已暂存的新增：先取消暂存，再删（不能走 restore —— 取消暂存后它就是未跟踪了）', () => {
  const plan = planDiscard([stagedNew('new.txt')])
  assert.deepEqual(plan.unstage, ['new.txt'])
  assert.deepEqual(plan.restore, [])
  assert.deepEqual(plan.remove, ['new.txt'])
})

test('已暂存的修改：取消暂存 + 还原', () => {
  const plan = planDiscard([stagedModified('a.txt')])
  assert.deepEqual(plan, { unstage: ['a.txt'], restore: ['a.txt'], remove: [] })
})

test('MM（同一文件在两个分组里出现两次）：三类都只出一次', () => {
  const plan = planDiscard([stagedAndModified('a.txt'), stagedAndModified('a.txt')])
  assert.deepEqual(plan, { unstage: ['a.txt'], restore: ['a.txt'], remove: [] })
})

test('三类混在一起：顺序固定为"取消暂存 → 还原 → 删除"', () => {
  const plan = planDiscard([untracked('u.txt'), stagedNew('n.txt'), file('m.txt'), stagedModified('s.txt')])
  assert.deepEqual(plan.unstage, ['n.txt', 's.txt'])
  assert.deepEqual(plan.restore, ['m.txt', 's.txt'])
  assert.deepEqual(plan.remove, ['u.txt', 'n.txt'])
})

test('空输入 = 三步都不跑（"放弃全部"在空分组上不该发命令）', () => {
  assert.deepEqual(planDiscard([]), { unstage: [], restore: [], remove: [] })
})

// ══════════════════════════════════════════════════════════════════
/** 记录调用顺序的假 io。 */
function recorder({ failUnstage = false, failRestore = false, failRemove = false } = {}) {
  const calls = []
  return {
    calls,
    io: {
      unstage: async (paths) => {
        calls.push(['unstage', [...paths]])
        return !failUnstage
      },
      restore: async (paths) => {
        calls.push(['restore', [...paths]])
        return !failRestore
      },
      remove: async (paths) => {
        calls.push(['remove', [...paths]])
        return !failRemove
      },
    },
  }
}

test('applyDiscardPlan：按 unstage → restore → remove 的顺序调端点', async () => {
  const { calls, io } = recorder()
  const ok = await applyDiscardPlan(
    planDiscard([untracked('u.txt'), stagedNew('n.txt'), file('m.txt')]),
    io,
  )
  assert.equal(ok, true)
  assert.deepEqual(calls, [
    ['unstage', ['n.txt']],
    ['restore', ['m.txt']],
    ['remove', ['u.txt', 'n.txt']],
  ])
})

test('applyDiscardPlan：取消暂存失败就停（后面两步的前提不成立）', async () => {
  const { calls, io } = recorder({ failUnstage: true })
  const ok = await applyDiscardPlan(planDiscard([stagedNew('n.txt'), file('m.txt')]), io)
  assert.equal(ok, false)
  assert.deepEqual(calls, [['unstage', ['n.txt']]])
})

test('applyDiscardPlan：还原失败不阻断删除（"全部放弃"不能半途而废）', async () => {
  const { calls, io } = recorder({ failRestore: true })
  const ok = await applyDiscardPlan(planDiscard([file('m.txt'), untracked('u.txt')]), io)
  assert.equal(ok, false)
  assert.deepEqual(calls, [
    ['restore', ['m.txt']],
    ['remove', ['u.txt']],
  ])
})

test('applyDiscardPlan：空计划不发任何命令，直接成功', async () => {
  const { calls, io } = recorder()
  assert.equal(await applyDiscardPlan(planDiscard([]), io), true)
  assert.deepEqual(calls, [])
})
