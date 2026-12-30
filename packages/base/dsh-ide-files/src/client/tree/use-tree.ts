/**
 * 文件树的**数据控制器**：目录清单、展开状态、选中、失效。
 *
 * ## 四条不变量
 *
 * ### ① 展开 = 加载
 *
 * `expanded` 和 `listings` 是**同一个动作的两半**：展开一个目录就立刻去读它。
 * 没读到的目录在 `flatten` 里就是"空的"，用户会看到一个展开后什么都没有的
 * 目录 —— 所以 `toggle` 里必须 `await loadDir`（不是 fire-and-forget 到别处）。
 *
 * ### ② 写操作之后**显式失效**
 *
 * 见 `model.ts` 的文件头。这里是那个失效的**唯一执行点**：
 * {@link TreeController.invalidate} 删掉清单，如果目录还展开着就重新读。
 * 所有写操作（新建/重命名/删除/上传）都必须走它。
 *
 * ### ③ 并发去重
 *
 * `inflight` 是 `Set<string>`：同一个目录不会同时读两遍（用户快速点开又点开、
 * 或者失效后紧接着又读）。
 *
 * ### ④ 卸载即取消
 *
 * 每个 `listDirectory` 带一个 `AbortController`。切换会话时全部 abort ——
 * 否则旧会话的响应会写进新会话的清单（**跨会话串数据**，参考实现踩过）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { listDirectory, workspaceRootOf } from '../api.js'
import { describe } from '../view/document.js'
import {
  EXPAND_ALL_LIMITS,
  expandStopReason,
  flatten,
  parentOf,
  planInvalidate,
  treeEntries,
  type FlatRow,
  type Listing,
} from './model.js'
import { loadTreeState, saveTreeState } from '../persist.js'
import { useGitMarks } from './git-status.js'

/** 「全部展开」的结果。 */
export interface ExpandAllResult {
  /** 这次新展开了多少个目录。 */
  readonly dirs: number
  /** 展开后大约有多少可见行。 */
  readonly rows: number
  /** 为什么提前停下；`undefined` = 展开完了。 */
  readonly stopped?: 'dirs' | 'rows' | 'time' | 'cancelled' | undefined
}

/** 树控制器。 */
export interface TreeController {
  /** 工作区根绝对路径；还没解析出来时 `undefined`。 */
  readonly root: string | undefined
  readonly rows: readonly FlatRow[]
  /** 行数撞到上限了。 */
  readonly truncated: boolean
  readonly expanded: ReadonlySet<string>
  readonly selected: ReadonlySet<string>
  readonly focused: string | undefined
  /** 根目录还没读出来。 */
  readonly loading: boolean
  /** 根目录读失败。 */
  readonly error: string | undefined
  /** 展开/折叠一个目录。 */
  readonly toggle: (path: string) => void
  /** 重新读根目录（刷新按钮）。 */
  readonly refresh: () => void
  /** 让若干目录的清单失效并重读。 */
  readonly invalidate: (paths: readonly string[]) => void
  /** 选中（`additive` = Shift/Ctrl 追加）。 */
  readonly select: (path: string, additive: boolean) => void
  /** 直接设置整个选区（Shift 区间用）。 */
  readonly selectMany: (paths: readonly string[]) => void
  /** 移动键盘焦点。 */
  readonly focus: (path: string | undefined) => void
  /** 展开到某个路径并选中它。 */
  readonly reveal: (path: string) => void
  /**
   * 全部展开（有预算：目录数 / 行数 / 时间，撞到就停）。
   *
   * @returns 展开了多少、为什么停下。
   */
  readonly expandAll: () => Promise<ExpandAllResult>
  /** 全部折叠（不重新加载，只是清空展开集合）。 */
  readonly collapseAll: () => void
  /** 清空选中。 */
  readonly clearSelection: () => void
}

/**
 * 管理一棵文件树。
 *
 * @param sessionId - 会话；`undefined` 时树是空的。
 * @returns 控制器。
 */
/** 每展开多少个目录推进一次展开集（逐目录 setState 会把大仓库卡住）。 */
const PAINT_EVERY = 10

export function useTree(sessionId: string | undefined): TreeController {
  const [root, setRoot] = useState<string | undefined>(undefined)
  /**
   * 「全部展开」的轮次。
   *
   * 每次开始/折叠/刷新都 +1；在途的那一轮发现代号变了就立刻收手，并且**不再**
   * 把自己的展开集写回去（否则用户点了折叠，几秒后树又自己展开了）。
   */
  const expandRun = useRef(0)
  const [listings, setListings] = useState<ReadonlyMap<string, Listing>>(new Map())
  /** `listings` 的同步镜像：`expandAll` 要在 `await` 之后**立刻**读清单。 */
  const listingsRef = useRef<ReadonlyMap<string, Listing>>(new Map())
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [focused, setFocused] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | undefined>(undefined)

  /** 正在读的目录。 */
  const inflight = useRef(new Set<string>())
  /** 当前的取消器（切会话时全部 abort）。 */
  const controllers = useRef(new Set<AbortController>())
  /** 最新的会话（异步回调里比对，防止跨会话串数据）。 */
  const active = useRef(sessionId)
  active.current = sessionId

  const marks = useGitMarks(sessionId)

  /**
   * 写一层清单。
   *
   * ★ **ref 同步、state 异步**：`setListings` 的更新函数要等 React 渲染时才跑，
   *   而 `expandAll` 是"读一层 → 展开 → 再读下一层"的循环，必须在 `await` 回来
   *   之后立刻读得到刚写入的清单。所以每次写都先落到 `listingsRef` 再 setState。
   *
   * @param mutate - 在副本上修改清单。
   */
  const commit = useCallback((mutate: (next: Map<string, Listing>) => void): void => {
    const next = new Map(listingsRef.current)
    mutate(next)
    listingsRef.current = next
    setListings(next)
  }, [])

  /** 读一个目录（去重 + 可取消）。 */
  const loadDir = useCallback(
    async (path: string, force = false): Promise<void> => {
      const id = active.current
      if (id === undefined) return
      const key = `${id}\u0000${path}`
      if (inflight.current.has(key)) return
      inflight.current.add(key)
      const controller = new AbortController()
      controllers.current.add(controller)

      const cached = listingsRef.current.get(path)
      if (force || cached === undefined || cached.entries.length === 0) {
        commit((next) => {
          next.set(path, {
            path,
            entries: cached?.entries ?? [],
            truncated: cached?.truncated ?? false,
            loading: true,
            error: undefined,
          })
        })
      }

      try {
        const listing = await listDirectory(id, path, root ?? '', controller.signal)
        if (active.current !== id) return
        commit((next) => {
          next.set(path, {
            path,
            entries: treeEntries(path, listing.entries),
            truncated: listing.truncated,
            loading: false,
            error: undefined,
          })
        })
        if (path === '') setError(undefined)
      } catch (cause) {
        if (active.current !== id) return
        const message = describe(cause)
        commit((next) => {
          const existing = next.get(path)
          next.set(path, {
            path,
            entries: existing?.entries ?? [],
            truncated: existing?.truncated ?? false,
            loading: false,
            error: message,
          })
        })
        if (path === '') setError(message)
      } finally {
        inflight.current.delete(key)
        controllers.current.delete(controller)
      }
    },
    [root, commit],
  )

  // 换会话：重置一切，解析根，读根，恢复展开状态。
  useEffect(() => {
    for (const controller of controllers.current) controller.abort()
    controllers.current.clear()
    inflight.current.clear()
    listingsRef.current = new Map()
    setListings(new Map())
    setSelected(new Set())
    setFocused(undefined)
    setError(undefined)

    if (sessionId === undefined) {
      setRoot(undefined)
      setExpanded(new Set())
      setLoading(false)
      return
    }

    let alive = true
    setLoading(true)
    const restored = loadTreeState(sessionId)
    const restoredExpanded = new Set(restored.expanded)
    const restoredSelected = new Set(restored.selected)
    setExpanded(restoredExpanded)
    setSelected(restoredSelected)

    void workspaceRootOf(sessionId)
      .then((resolved) => {
        if (!alive) return
        setRoot(resolved ?? undefined)
        return resolved
      })
      .catch(() => {
        // 根解析不出来：`loadDir` 会用空 root，宿主侧仍然能按会话解析。
        if (alive) setRoot(undefined)
      })
      .finally(() => {
        if (!alive) return
        // 先把恢复出来的目录都读一遍（顺序无所谓，去重由 inflight 保证）。
        void loadDir('')
        for (const dir of restoredExpanded) void loadDir(dir)
        setLoading(false)
      })

    return () => {
      alive = false
    }
    // `loadDir` 依赖 root，但这里只想在换会话时跑一次；root 变化由下面那个
    // effect 补读。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  // root 到位后，如果根清单还没读成功，补一次。
  useEffect(() => {
    if (sessionId === undefined || root === undefined) return
    if (listings.has('')) return
    void loadDir('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, sessionId])

  // 持久化展开与选中（防抖：拖选时不要每帧写 localStorage）。
  useEffect(() => {
    if (sessionId === undefined) return
    const timer = setTimeout(() => {
      saveTreeState(sessionId, { expanded: [...expanded], selected: [...selected] })
    }, 200)
    return () => {
      clearTimeout(timer)
    }
  }, [sessionId, expanded, selected])

  const toggle = useCallback(
    (path: string) => {
      setExpanded((previous) => {
        const next = new Set(previous)
        if (next.has(path)) next.delete(path)
        else next.add(path)
        return next
      })
      if (!expanded.has(path)) void loadDir(path)
    },
    [expanded, loadDir],
  )

  const refresh = useCallback(() => {
    expandRun.current += 1
    setListings(new Map())
    void loadDir('', true)
    // 展开着的目录也重读。
    for (const dir of expanded) void loadDir(dir, true)
  }, [expanded, loadDir])

  /*
   * ★ 屏幕上正显示着的目录**先别删清单**：删掉的那一帧整棵子树会消失（根目录更是
   *   整棵树），下一帧新数据回来又长出来 —— 用户看到的就是"树闪了一下"。
   *   `loadDir(force)` 会拿旧条目垫着、读到之后整块替换，中间不留空帧。
   *   只有折叠着的目录才丢缓存（它们不在屏幕上，留着就是旧内容）。
   *   见 `planInvalidate` 的注释。
   */
  const invalidate = useCallback(
    (paths: readonly string[]) => {
      if (paths.length === 0) return
      const plan = planInvalidate(paths, expanded)
      if (plan.drop.length > 0) {
        commit((next) => {
          for (const path of plan.drop) next.delete(path)
        })
      }
      for (const path of plan.reload) void loadDir(path, true)
    },
    [expanded, loadDir, commit],
  )

  const select = useCallback((path: string, additive: boolean) => {
    setSelected((previous) => {
      if (!additive) return new Set([path])
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }, [])

  const selectMany = useCallback((paths: readonly string[]) => {
    setSelected(new Set(paths))
  }, [])

  const clearSelection = useCallback(() => {
    setSelected(new Set())
  }, [])

  const reveal = useCallback(
    (path: string) => {
      // 逐级展开并读。
      const parts = path.split('/').filter((part) => part !== '')
      const dirs: string[] = ['']
      let accumulated = ''
      for (let index = 0; index < parts.length - 1; index++) {
        accumulated = accumulated === '' ? (parts[index] as string) : `${accumulated}/${parts[index] as string}`
        dirs.push(accumulated)
      }
      setExpanded((previous) => {
        const next = new Set(previous)
        for (const dir of dirs) if (dir !== '') next.add(dir)
        return next
      })
      for (const dir of dirs) void loadDir(dir)
      setFocused(path)
      setSelected(new Set([path]))
    },
    [loadDir],
  )

  /**
   * 全部展开（**有预算**，见 {@link EXPAND_ALL_LIMITS}）。
   *
   * ## 为什么是 BFS + 逐层 `await`
   *
   * 树是**懒加载**的：没读过的目录即使标成展开也画不出子项。所以必须读一层、
   * 把子目录排进队列、再读下一层。BFS 还有个好处：哪怕撞上预算，展开的也是
   * 靠前的浅层目录，而不是先被某个深层目录吃光。
   *
   * ## 为什么可以中断
   *
   * 折叠全部 / 刷新 / 再点一次全部展开都会把 {@link expandRun} 推进一格，这一轮
   * 立刻收手。旧实现没有这道闸：展开途中点「全部折叠」，它还会在结尾
   * `setExpanded(next)` 把树**重新展开**，用户会以为折叠坏了。
   *
   * ## 为什么要分批 setState
   *
   * 逐目录 setState 会触发逐目录的重渲染；这里每 {@link PAINT_EVERY} 个目录
   * 才推进一次展开集，读完再收尾一次。
   *
   * @returns 展开了多少、为什么停下（调用方负责提示用户）。
   */
  const expandAll = useCallback(async (): Promise<ExpandAllResult> => {
    expandRun.current += 1
    const run = expandRun.current
    const next = new Set(expanded)
    const seen = new Set<string>()
    const queue: string[] = ['']
    /** 游标而不是 `shift()`：队列可能有上万个词条，逐次 shift 是 O(n)。 */
    let cursor = 0
    const startedAt = Date.now()
    /** 当前可见行数的估算：每个展开着的目录贡献它的条目数（和 `flatten` 同口径）。 */
    let rows = 0
    for (const dir of next) rows += listingsRef.current.get(dir)?.entries.length ?? 0
    let dirs = 0
    let painted = 0
    let stopped: ExpandAllResult['stopped']

    for (;;) {
      if (expandRun.current !== run) {
        stopped = 'cancelled'
        break
      }
      if (cursor >= queue.length) break
      // 三条预算（目录数 / 行数 / 时间）谁先到就停，判定在 `expandStopReason`。
      const budget = expandStopReason({ dirs, rows, elapsed: Date.now() - startedAt })
      if (budget !== undefined) {
        stopped = budget
        break
      }
      const dir = queue[cursor++] as string
      if (seen.has(dir)) continue
      seen.add(dir)
      if (!listingsRef.current.has(dir)) {
        await loadDir(dir)
        if (expandRun.current !== run) {
          stopped = 'cancelled'
          break
        }
      }
      const listing = listingsRef.current.get(dir)
      if (listing === undefined) continue
      if (dir !== '') {
        next.add(dir)
        dirs += 1
        rows += listing.entries.length
      }
      for (const entry of listing.entries) {
        if (entry.kind === 'directory') queue.push(entry.path)
      }
      painted += 1
      if (painted % PAINT_EVERY === 0) setExpanded(new Set(next))
    }

    // 被取消时**不要**再把展开集推回去 —— 那正是"点了折叠又自己展开"的来源。
    if (expandRun.current === run) setExpanded(new Set(next))
    return { dirs, rows, stopped }
  }, [expanded, loadDir])

  /** 全部折叠：清空展开集即可，不需要重新加载任何目录（顺带打断在途的全部展开）。 */
  const collapseAll = useCallback(() => {
    expandRun.current += 1
    setExpanded(new Set())
  }, [])

  const flat = useMemo(() => flatten(listings, expanded, marks), [listings, expanded, marks])

  return {
    root,
    rows: flat.rows,
    truncated: flat.truncated,
    expanded,
    selected,
    focused,
    loading,
    error,
    toggle,
    refresh,
    invalidate,
    select,
    selectMany,
    focus: setFocused,
    reveal,
    expandAll,
    collapseAll,
    clearSelection,
  }
}

/**
 * 一个路径的父目录（写操作之后失效用）。
 *
 * @param path - 路径。
 * @returns 父目录。
 */
export function dirOf(path: string): string {
  return parentOf(path)
}
