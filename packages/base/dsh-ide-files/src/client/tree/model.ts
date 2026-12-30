/**
 * 文件树的**纯函数模型**：目录清单 → 可见行列表。
 *
 * ## 为什么把树拍平成行列表
 *
 * 嵌套渲染（每个目录一个 `<ul>`）有两个问题：
 *
 * 1. 展开/折叠会让整棵子树重新挂载 —— 里面的滚动位置、焦点、`IntersectionObserver`
 *    全部重来。拍平之后每行是独立的，React 按 `path` 复用。
 * 2. 键盘导航（上下键在可见行之间走）在嵌套结构里要写递归，在行列表里就是
 *    `index ± 1`。
 *
 * ## 缓存失效
 *
 * `listings` 是"路径 → 那一层的清单"。**任何写操作之后都必须显式失效**：
 * 新建文件 → 父目录；重命名 → 旧父 + 新父；删除 → 每个被删路径的父目录。
 * 不失效的话用户会看到"新建了但树里没有"，只能手动刷新 —— 这是参考实现踩过的坑
 * （它后来加了显式的 `invalidate` 调用点）。
 */
import type { FilesEntry } from '../../contract.js'
import type { GitMark } from './git-status.js'

/**
 * 树上的一条条目。
 *
 * 宿主的 `FilesEntry` 只有 `{name, type, size}` —— **没有路径**（它是相对某一层
 * 的名字）。树要的是工作区相对路径（页签 id、写操作、面包屑都用它），
 * 所以由 {@link treeEntries} 用父目录拼出来。
 */
export interface TreeEntry {
  /** 工作区相对路径。 */
  readonly path: string
  readonly name: string
  /** `other`（管道、设备…）按文件处理：能点开、能下载，只是不可编辑。 */
  readonly kind: 'file' | 'directory'
  readonly size: number | undefined
}

/**
 * 把宿主的一层清单补上路径。
 *
 * @param parent - 这一层的目录（`''` = 工作区根）。
 * @param entries - 宿主条目。
 * @returns 带路径的条目（已排序：目录在前，再按名字自然序）。
 */
export function treeEntries(parent: string, entries: readonly FilesEntry[]): TreeEntry[] {
  const out = entries.map((entry) => ({
    path: parent === '' ? entry.name : `${parent}/${entry.name}`,
    name: entry.name,
    kind: (entry.type === 'directory' ? 'directory' : 'file') as 'file' | 'directory',
    size: entry.size,
  }))
  return out.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  })
}

/** 一层目录的清单状态。 */
export interface Listing {
  readonly path: string
  readonly entries: readonly TreeEntry[]
  readonly truncated: boolean
  readonly loading: boolean
  readonly error: string | undefined
}

/** 拍平后的一行。 */
export interface FlatRow {
  readonly path: string
  readonly name: string
  readonly kind: 'file' | 'directory'
  readonly depth: number
  readonly expanded: boolean
  readonly loading: boolean
  readonly error: string | undefined
  readonly git: GitMark | undefined
}

/** 拍平结果。 */
export interface FlattenResult {
  readonly rows: readonly FlatRow[]
  /** 行数撞到上限了（下面还有内容没渲染）。 */
  readonly truncated: boolean
}

/** 行数上限：超过就不再往下渲染（`node_modules` 展开时很常见）。 */
export const ROW_CAP = 4000

/**
 * 「全部展开」的预算。
 *
 * 一个 `node_modules` 就有上万个目录。旧实现只卡"最多 1200 个目录"，而且每读回
 * 一个目录就把整棵树重拍一遍 —— 用户实拍"点一下卡死"。
 *
 * 所以按三个口径同时卡，谁先到就停：目录数（工作量）、行数（渲染量，留出
 * {@link ROW_CAP} 的余量）、时间（宿主慢的时候别让人干等）。
 */
export const EXPAND_ALL_LIMITS = { dirs: 300, rows: 3000, ms: 1500 } as const

/** 撞上哪条预算才会停。 */
export type ExpandStopReason = 'dirs' | 'rows' | 'time'

/**
 * 「全部展开」该不该停（纯函数，单测直接喂数字）。
 *
 * @param state - 已展开的目录数 / 当前行数 / 已经跑了多久。
 * @param limits - 预算；默认 {@link EXPAND_ALL_LIMITS}。
 * @returns 停下的原因；`undefined` = 还能继续。
 */
export function expandStopReason(
  state: { readonly dirs: number; readonly rows: number; readonly elapsed: number },
  limits: { readonly dirs: number; readonly rows: number; readonly ms: number } = EXPAND_ALL_LIMITS,
): ExpandStopReason | undefined {
  if (state.dirs >= limits.dirs) return 'dirs'
  if (state.rows >= limits.rows) return 'rows'
  if (state.elapsed >= limits.ms) return 'time'
  return undefined
}

/**
 * 把树拍平成可见行。
 *
 * @param listings - 已加载的目录清单（路径 → 清单）。
 * @param expanded - 展开的目录集合。
 * @param marks - git 状态（工作区相对路径 → 标记）。
 * @param cap - 行数上限。
 * @returns 行列表与"是否被截断"。
 */
export function flatten(
  listings: ReadonlyMap<string, Listing>,
  expanded: ReadonlySet<string>,
  marks: ReadonlyMap<string, GitMark>,
  cap: number = ROW_CAP,
): FlattenResult {
  const rows: FlatRow[] = []
  let truncated = false

  /**
   * 递归展开。
   *
   * @param dir - 目录路径（`''` = 工作区根）。
   * @param depth - 缩进层级。
   */
  const walk = (dir: string, depth: number): void => {
    if (truncated) return
    const listing = listings.get(dir)
    if (listing === undefined) return
    for (const entry of listing.entries) {
      if (rows.length >= cap) {
        truncated = true
        return
      }
      const isDir = entry.kind === 'directory'
      const isOpen = isDir && expanded.has(entry.path)
      rows.push({
        path: entry.path,
        name: entry.name,
        kind: isDir ? 'directory' : 'file',
        depth,
        expanded: isOpen,
        loading: listings.get(entry.path)?.loading === true,
        error: listings.get(entry.path)?.error,
        git: marks.get(entry.path),
      })
      if (isOpen) walk(entry.path, depth + 1)
    }
  }

  walk('', 0)
  return { rows, truncated }
}

/**
 * 取一个路径的所有祖先目录（从根往下）。
 *
 * @param path - 文件或目录的工作区相对路径。
 * @returns 祖先目录列表，例如 `a/b/c.txt` → `['', 'a', 'a/b']`。
 */
export function ancestorsOf(path: string): string[] {
  const parts = path.split('/').filter((part) => part !== '')
  const out: string[] = ['']
  let accumulated = ''
  for (let index = 0; index < parts.length - 1; index++) {
    accumulated = accumulated === '' ? (parts[index] as string) : `${accumulated}/${parts[index] as string}`
    out.push(accumulated)
  }
  return out
}

/**
 * 取一个路径的父目录。
 *
 * @param path - 路径。
 * @returns 父目录（`''` = 根）。
 */
export function parentOf(path: string): string {
  const index = path.lastIndexOf('/')
  return index === -1 ? '' : path.slice(0, index)
}

/**
 * 一个路径是不是另一个路径的后代。
 *
 * @param parent - 候选祖先（`''` = 根，永远是祖先）。
 * @param child - 候选后代。
 * @returns 是后代时为 `true`。
 */
export function isDescendant(parent: string, child: string): boolean {
  if (parent === '') return true
  return child === parent || child.startsWith(`${parent}/`)
}

/**
 * 取 Shift 区间：`from` 到 `to` 之间**可见行**上的全部路径（含两端）。
 *
 * ## 为什么在**可见行**上取区间
 *
 * 用户按下 Shift 时看的是屏幕。如果按"目录树里同一层级的兄弟"取区间，折叠着
 * 的目录里面的文件会被一起选上 —— 选区里出现一堆看不见的东西，接下来按删除
 * 就是一场灾难。VSCode 也是在可见行上取。
 *
 * `from` 不在当前可见行里时（比如它所在的目录被折叠了）退化成"只选 `to`"：
 * 不猜，也不选一片用户没看过的东西。
 *
 * @param rows - 当前可见行。
 * @param from - 锚点路径（上次点击的行）。
 * @param to - 本次点击的路径。
 * @returns 区间内的路径（`to` 永远在里面）。
 */
export function rangeBetween(rows: readonly FlatRow[], from: string, to: string): string[] {
  const start = rows.findIndex((row) => row.path === from)
  const end = rows.findIndex((row) => row.path === to)
  if (start < 0 || end < 0) return [to]
  const low = Math.min(start, end)
  const high = Math.max(start, end)
  return rows.slice(low, high + 1).map((row) => row.path)
}

/**
 * 写操作之后，一组失效路径各该怎么处理。
 *
 * ## 为什么不是"全删了再读"
 *
 * 旧实现是 `listings.delete(path)` 之后再 `loadDir(path, force)`。删掉清单的
 * 那一帧 `flatten` 少了一整棵子树 —— 屏幕上的行**先消失、再出现**。写根目录
 * （拖拽上传到工作区根）时更是整棵树闪一下，用户实拍"会闪烁、会抖动"。
 *
 * 所以分两类：
 *
 * - **现在就在屏幕上**（根目录、以及展开着的目录）：**保留旧清单**直接强制重读。
 *   `loadDir(force)` 自己会用"旧条目 + loading"过渡，新数据到了整块替换 ——
 *   中间不空一帧。
 * - **不在屏幕上**（折叠着的目录）：删掉缓存，等用户展开时再读（否则会显示旧内容）。
 *
 * @param paths - 要失效的目录。
 * @param expanded - 当前展开着的目录集合。
 * @returns `reload` = 保留旧清单重读；`drop` = 直接丢缓存。
 */
export function planInvalidate(
  paths: readonly string[],
  expanded: ReadonlySet<string>,
): { readonly reload: readonly string[]; readonly drop: readonly string[] } {
  const reload: string[] = []
  const drop: string[] = []
  for (const path of paths) {
    if (path === '' || expanded.has(path)) reload.push(path)
    else drop.push(path)
  }
  return { reload, drop }
}
