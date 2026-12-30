/**
 * 提交图的**排版**：把一串提交排成泳道（lane）。
 *
 * 这里是纯函数 —— 没有 React、没有 DOM、没有 git，只有"哪一行画哪条线"。
 * 之所以单独一个文件：这段逻辑是"画错了也看不出来是 bug"的那种（线连错父子
 * 关系、泳道串了色，肉眼只当是"图有点乱"），所以它必须能被单测钉住
 * （`test/git-graph.test.mjs` 直接把它转译出来跑，见那边的注释）。
 *
 * ## 泳道算法（照 git log --graph 的思路，但**不做中间压缩**）
 *
 * 维护一张"每条泳道正在等哪个提交"的表 `lanes`：
 *
 * 1. 提交进来，先看有没有泳道在等它（`lanes.indexOf(sha)`）—— 有就归那条，
 *    没有就开一条（优先复用空槽）。这一条决定"节点画在哪一列"。
 * 2. 把自己的父提交写回泳道：第一个父提交**继承本泳道**（直线向下），
 *    其余父提交（合并）另开泳道（曲线斜过去）。
 * 3. 没有父提交（根提交）→ 本泳道释放。
 *
 * ⚠️ 与 git 的差别：**空出来的泳道不回收重排**。git 会把中间的空列挤掉，
 * 于是同一行里所有泳道都会左移 —— 画出来是"线条左右跳"。这里空槽留着给
 * 后面的新分支复用，泳道索引在整个图里是稳定的，竖线才是笔直的。
 * 代价是列数可能比理论值多一点点，对 200 条提交的窗口无所谓。
 *
 * ## 为什么每条泳道一个颜色
 *
 * VSCode 的源代码管理图表就是这么画的（一条线一个色），不然并排的两条线
 * 在交叉处根本分不清谁是谁。颜色只用**语义令牌**（`--dsw-alias-state-*`），
 * 深浅色主题自动跟随，不写死色值。
 */
import type { GitCommit } from '../../contract.js'

/**
 * 翻一条 `graph.*` 文案的最小接口。
 *
 * ⚠️ 这个文件必须保持**零运行时依赖**：`test/git-graph.test.mjs` 用
 * `transpileModule` 把它转成 ESM 再以 `data:` URL 导入 —— 类型导入会被擦掉，
 * 值导入不会，而 `data:` URL 里的相对说明符是解析不了的（改了会当场报错）。
 * 所以 `t` 只能由**调用方**（`graph-view.tsx`）传进来。
 */
export type GraphTranslate = (
  key: 'graph.justNow' | 'graph.minutesAgo' | 'graph.hoursAgo' | 'graph.daysAgo',
  params?: { p1: string },
) => string

/** 一条泳道占的横向像素（VSCode 的图表列宽也是 12px 一档）。 */
export const LANE_WIDTH = 12

/** 一行提交的高度 —— 和其它列表行一致（22px）。 */
export const ROW_HEIGHT = 22

/**
 * 泳道配色。
 *
 * 只用平台里**真实存在**的语义令牌（写错令牌不会报错，只会静默回退成继承色，
 * 整个图变成一条灰线）。五个颜色够用：git 的图里同时活跃的分支很少超过五条。
 */
export const LANE_COLORS: readonly string[] = [
  'var(--dsw-alias-state-business-primary)',
  'var(--dsw-alias-state-success-primary)',
  'var(--dsw-alias-state-warn-primary)',
  'var(--dsw-alias-state-error-primary)',
  'var(--dsw-alias-state-idle-primary)',
]

/** 一行里的连线：从本行的节点（`from` 泳道）连到下一行的 `to` 泳道。 */
export interface GraphEdge {
  readonly from: number
  readonly to: number
  /** 颜色索引（0..LANE_COLORS.length-1）。 */
  readonly color: number
}

/** 一条"路过"本行的泳道（不经过节点，只是一条竖线穿过去）。 */
export interface GraphLane {
  readonly lane: number
  readonly color: number
}

/** 排版好的一行。 */
export interface GraphRow {
  readonly commit: GitCommit
  /** 节点所在的泳道。 */
  readonly lane: number
  /** 本行节点的颜色索引。 */
  readonly color: number
  /**
   * 这条泳道是**本行才开始**的（上面没有线要接）。
   *
   * 什么时候会发生：`--all` 下每个分支尖端都是一个起点，或者父提交被
   * `--max-count` 截断了。这种行不能画"从上面下来"的那半截竖线。
   */
  readonly start: boolean
  /** 穿过本行、不经过节点的竖线。 */
  readonly through: readonly GraphLane[]
  /** 节点向下的连线（合并提交会有多条）。 */
  readonly edges: readonly GraphEdge[]
  /** 这一行就是 HEAD。 */
  readonly head: boolean
  /**
   * 本行实际占用的列数（至少 1 = 只有节点那一列）。
   *
   * ★ **每行各算各的**，不再是整图统一宽度。原因（用户 2026-10-23）：
   * 「当有多个分支时，图表的文字离前面的链条太远了」—— `--all` 下分支一多，
   * 整图最大列数会把**每一行**的提交信息都推到最右边，哪怕这一行只有左边一条线。
   * 按行算 = 文字紧跟本行最后一条线，和 `git log --graph` 的观感一致。
   * 代价是各行提交信息的起点不再对齐 —— 对齐好看，但"离链条近"是用户要的。
   */
  readonly width: number
}

/** 整张图的排版结果。 */
export interface GraphLayout {
  readonly rows: readonly GraphRow[]
  /**
   * 图里出现过的最大泳道数。
   *
   * ⚠️ 现在**渲染不再用它统一列宽**：每行按 `GraphRow.width` 自己算（见那里的
   * 注释）。这个总数留着给需要"整图有多少条分支"的地方（测试 / 以后做缩略图）。
   */
  readonly lanes: number
}

/**
 * 把提交列表排成泳道。
 *
 * @param commits - 提交列表，**新的在前**（`git log` 的顺序）。
 * @param options.head - HEAD 的 sha（画成空心圆环）；不给就没有环。
 * @returns 每行的泳道信息 + 整图列数。
 */
export function layoutGraph(
  commits: readonly GitCommit[],
  options: { readonly head?: string | undefined } = {},
): GraphLayout {
  /** 每条泳道正在等哪个提交；`undefined` = 空槽，可以复用。 */
  const lanes: (string | undefined)[] = []
  /** 每条泳道的颜色索引（分配泳道时定下来，不随后续行变化）。 */
  const colors: number[] = []
  let nextColor = 0
  const rows: GraphRow[] = []
  let lanesUsed = 0

  for (const commit of commits) {
    // ① 归位：有泳道在等它 → 用它；否则开一条。
    let lane = lanes.indexOf(commit.sha)
    const start = lane < 0
    if (lane < 0) {
      lane = lanes.indexOf(undefined)
      if (lane < 0) {
        lane = lanes.length
        lanes.push(undefined)
      }
      lanes[lane] = commit.sha
      colors[lane] = nextColor % LANE_COLORS.length
      nextColor += 1
    }
    const color = colors[lane] ?? 0

    // ② 上半段：除本行节点外，还有哪些泳道是"活着"的（画成过路竖线）。
    const through: GraphLane[] = []
    for (let index = 0; index < lanes.length; index += 1) {
      if (index !== lane && lanes[index] !== undefined) {
        through.push({ lane: index, color: colors[index] ?? 0 })
      }
    }

    // ③ 父提交落位。
    const parents = commit.parents
    const edges: GraphEdge[] = []
    const first = parents[0]
    if (first === undefined) {
      lanes[lane] = undefined
    } else {
      const waiting = lanes.indexOf(first)
      if (waiting >= 0) {
        // 已经有别的泳道在等这个父提交（两条分支汇进同一个提交）：
        // 本泳道到此为止，画一条斜线并过去。
        edges.push({ from: lane, to: waiting, color })
        lanes[lane] = undefined
      } else {
        lanes[lane] = first
        edges.push({ from: lane, to: lane, color })
      }
      for (const parent of parents.slice(1)) {
        let target = lanes.indexOf(parent)
        if (target < 0) {
          target = lanes.indexOf(undefined)
          if (target < 0) {
            target = lanes.length
            lanes.push(undefined)
          }
          lanes[target] = parent
          colors[target] = nextColor % LANE_COLORS.length
          nextColor += 1
        }
        edges.push({ from: lane, to: target, color })
      }
    }

    // ④ 尾巴上的空泳道可以收掉（中间的留着复用，见文件头）。
    while (lanes.length > 0 && lanes[lanes.length - 1] === undefined) {
      lanes.pop()
      colors.pop()
    }

    let width = lane + 1
    for (const entry of through) width = Math.max(width, entry.lane + 1)
    for (const edge of edges) width = Math.max(width, edge.to + 1)
    lanesUsed = Math.max(lanesUsed, width)

    rows.push({
      commit,
      lane,
      color,
      start,
      through,
      edges,
      head: options.head !== undefined && options.head === commit.sha,
      width,
    })
  }

  return { rows, lanes: lanesUsed }
}

/** 提交上的一个引用标签。 */
export interface RefPill {
  readonly name: string
  /** `head` = 当前分支（`HEAD ->`），`remote` = 远端分支，`tag` = 标签。 */
  readonly kind: 'head' | 'branch' | 'remote' | 'tag'
}

/**
 * 解析 `%D` 的装饰串（`graph` 端点用 `--decorate=full`，所以是**全名**）。
 *
 * 全名（`refs/heads/main`）才能**准确**区分本地分支和远端分支 —— 短名
 * （`origin/main` 和 `feature/login`）都带斜杠，靠猜会把本地分支标成远端。
 * 但短名也认：调用方要是没开 full decorate，就退回按前缀猜。
 *
 * @param refs - `%D` 拆出来的每一项。
 * @returns 标签列表（顺序照 git 给的来）。
 */
export function parseRefs(refs: readonly string[]): RefPill[] {
  const pills: RefPill[] = []
  for (const raw of refs) {
    const ref = raw.trim()
    if (ref === '') continue
    if (ref === 'HEAD') continue // 分离头指针：没有分支可标
    if (ref.startsWith('HEAD -> ')) {
      const target = ref.slice('HEAD -> '.length).trim()
      const name = shortName(target)
      if (name !== '' && !isRemoteHead(target)) pills.push({ name, kind: 'head' })
      continue
    }
    if (ref.startsWith('tag: ')) {
      pills.push({ name: ref.slice('tag: '.length).trim(), kind: 'tag' })
      continue
    }
    if (isRemoteHead(ref)) continue // origin/HEAD 只是个符号引用，别占地方
    if (ref.startsWith('refs/tags/')) {
      pills.push({ name: ref.slice('refs/tags/'.length), kind: 'tag' })
      continue
    }
    if (ref.startsWith('refs/remotes/')) {
      pills.push({ name: ref.slice('refs/remotes/'.length), kind: 'remote' })
      continue
    }
    if (ref.startsWith('refs/heads/')) {
      pills.push({ name: ref.slice('refs/heads/'.length), kind: 'branch' })
      continue
    }
    // 短名兜底：`origin/xxx` 之类按远端算，其余当本地分支。
    pills.push({ name: ref, kind: /^[A-Za-z0-9._-]+\//.test(ref) ? 'remote' : 'branch' })
  }
  return pills
}

/** `refs/heads/main` / `refs/remotes/origin/main` → 短名。 */
function shortName(ref: string): string {
  for (const prefix of ['refs/heads/', 'refs/remotes/', 'refs/tags/']) {
    if (ref.startsWith(prefix)) return ref.slice(prefix.length)
  }
  return ref
}

/** `origin/HEAD` / `refs/remotes/origin/HEAD` 这种符号引用。 */
function isRemoteHead(ref: string): boolean {
  return /^(refs\/remotes\/)?[^/]+\/HEAD$/.test(ref)
}

/**
 * 提交时间的人话（`3 分钟前` / `2 天前` / `2024-05-06`）。
 *
 * 只用在 tooltip 上：列表行里放不下，也没必要 —— VSCode 的图表行同样
 * 只在悬停时才给完整信息。
 *
 * @param iso - `%aI` 的 ISO 时间。
 * @param now - 当前时刻（测试注入用）。
 * @returns 相对时间；超过 30 天就直接给日期。
 */
export function relativeDate(iso: string, t: GraphTranslate, now: number = Date.now()): string {
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return iso
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 60) return t('graph.justNow')
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return t('graph.minutesAgo', { p1: String(minutes) })
  const hours = Math.round(minutes / 60)
  if (hours < 24) return t('graph.hoursAgo', { p1: String(hours) })
  const days = Math.round(hours / 24)
  if (days <= 30) return t('graph.daysAgo', { p1: String(days) })
  return iso.slice(0, 10)
}
