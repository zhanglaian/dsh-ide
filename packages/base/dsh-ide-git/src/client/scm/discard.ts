/**
 * 「放弃全部更改」的三分支计划。
 *
 * ## 为什么不能一锅端
 *
 * 面板上"放弃所有更改"这一颗按钮要处理的文件混着三种完全不同的东西，对应的 git
 * 端点是**三个**：
 *
 * | 文件状态 | 端点 | 原因 |
 * | --- | --- | --- |
 * | 未跟踪（`?`） | `deleteUntracked`（`git clean -f`） | 从没进过 git，没有"还原"可言，只能删 |
 * | 已暂存的新增（`X = A`） | 先 `unstage` 再 `deleteUntracked` | 取消暂存后它就变成未跟踪；`git restore --` 对未跟踪路径会被端点拒绝 |
 * | 其余（`M/D/R/C/T`） | 先 `unstage`（如果在索引里）再 `discard`（`git restore --`） | 索引里那份要撤，工作区要还原 |
 *
 * **一锅端地把三类路径都传给 `discard`** 会被宿主拒绝：
 *
 *     N paths cannot be discarded this way (untracked or conflicted)
 *
 * 用户看到的就是一条莫名其妙的英文报错，而且**什么都没被放弃**。默认
 * `git.untrackedChanges = mixed` 时未跟踪文件就混在「更改」分组里，所以只要工作区
 * 里有一个新文件，点分组头上的「放弃所有更改」就必然踩中。
 *
 * 这里把"怎么分"抽成纯函数（{@link planDiscard}），执行顺序也由
 * {@link applyDiscardPlan} 固定下来：**先取消暂存，再还原，最后删** —— 顺序反了
 * 的话，"暂存新增"那类文件会在还留在索引里时被 `git clean` 跳过（那正是 bug 2 的
 * 另一种表现：报错之后索引被取消暂存、文件却还躺在磁盘上）。
 */

import type { GitFileStatus } from '../../contract.js'

/** 一次"放弃全部"要跑的三类端点（顺序即执行顺序）。 */
export interface DiscardPlan {
  /** 需要先 `git restore --staged` 的路径（所有 staged 文件）。 */
  readonly unstage: readonly string[]
  /** 需要 `git restore --`（工作区还原）的已跟踪路径。 */
  readonly restore: readonly string[]
  /** 需要 `git clean -f` 的未跟踪路径（含"暂存新增"取消暂存后的那些）。 */
  readonly remove: readonly string[]
}

/** 去重但保留第一次出现的顺序（同一路径可能同时出现在两个分组里，如 `MM`）。 */
function unique(paths: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const path of paths) {
    if (seen.has(path)) continue
    seen.add(path)
    result.push(path)
  }
  return result
}

/**
 * 把一批改动分成"取消暂存 / 还原 / 删除"三类。
 *
 * 纯函数：只看文件状态，不碰 git —— 所以有独立单测（`test/client/discard.test.mjs`），
 * 不用起浏览器或真仓库。
 * @param files - 这次"放弃全部"作用的文件（来自一个分组或一次多选）。
 * @returns 三类路径；空数组表示那一步不用跑。
 */
export function planDiscard(files: readonly GitFileStatus[]): DiscardPlan {
  const unstage: string[] = []
  const restore: string[] = []
  const remove: string[] = []
  for (const file of files) {
    // ① 只要在索引里，先取消暂存 —— 后面两步都以"索引里没有它"为前提。
    if (file.staged) unstage.push(file.path)
    // ② 未跟踪：只能删。
    if (file.untracked) {
      remove.push(file.path)
      continue
    }
    // ③ 已暂存的新增：取消暂存之后也是未跟踪，只能删。
    if (file.staged && file.index === 'A') {
      remove.push(file.path)
      continue
    }
    // ④ 已跟踪：cancel staged（如有）之后还原工作区。
    restore.push(file.path)
  }
  return {
    unstage: unique(unstage),
    restore: unique(restore),
    remove: unique(remove),
  }
}

/** {@link applyDiscardPlan} 的三个执行回调（由调用方绑到对应的 remote 端点）。 */
export interface DiscardIo {
  /** `git restore --staged -- …` */
  unstage(paths: readonly string[]): Promise<boolean>
  /** `git restore -- …` */
  restore(paths: readonly string[]): Promise<boolean>
  /** `git clean -f -- …` */
  remove(paths: readonly string[]): Promise<boolean>
}

/**
 * 按 {@link DiscardPlan} 的顺序执行。
 *
 * - **取消暂存失败就停**：后面两步都以"索引已清干净"为前提，硬跑只会再报一次错，
 *   把第一条真正的失败盖掉；
 * - 还原 / 删除失败**不阻断**另一类：一类失败（比如文件被外部删除）不该让另一类
 *   也跟着不做 —— 用户点的是"全部放弃"。
 * @param plan - {@link planDiscard} 的结果。
 * @param io - 三个端点。
 * @returns 三类是否全部成功（空的那类算成功）。
 */
export async function applyDiscardPlan(plan: DiscardPlan, io: DiscardIo): Promise<boolean> {
  if (plan.unstage.length > 0 && !(await io.unstage(plan.unstage))) return false
  let ok = true
  if (plan.restore.length > 0) ok = (await io.restore(plan.restore)) && ok
  if (plan.remove.length > 0) ok = (await io.remove(plan.remove)) && ok
  return ok
}
