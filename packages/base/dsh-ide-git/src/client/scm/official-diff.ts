/**
 * 官方「代码审查和变更」那套本地 diff —— 能在新版 DSH 上复用多少就复用多少。
 *
 * ## 用户要求（2026-11-07）
 *
 * 「dsh 更新了新版本，出现了『代码审查和变更』插件……我点击 git 里面文件预览出现的
 * 中间预览，我希望你使用官方的。我自己的也先不要删除，作为保底（因为老用户可能
 * 没有升级）。」
 *
 * 官方那套在右栏；用户要的是**中间内容区**（我们现在这套）展示同样的东西。
 *
 * ## 先量过界：官方界面**拿不到**，官方数据**拿得到**
 *
 * - `@deepseek-ai/dsh-experimental-client-ui-forge` 的 `./client` 只导出
 *   `apply` / `inject`；`ChangesTab` 只存在于 `.d.ts` 的类型里，运行时拿不到组件。
 * - 就算拿到，它的正文挂在 `sidebar.right.pane.tab` 这个**右栏页签槽**上，
 *   正文里的 `useTabInfo` 要读**右栏已提交的页签记录**（读不到会直接 throw，
 *   见 `tabInfoFactory`）。把它塞进 `conversation.view` 等于伪造右栏页签，
 *   官方那边（评论、资源保留、可见性刷新）全都会跟着错。这条路不走。
 * - 能复用的是**数据**：官方宿主 Remote `remote.forgePanel.localDiff(sessionId,
 *   scope, signal)`。它跑的是官方自己的 git 调用（`--no-ext-diff --no-textconv
 *   --ignore-submodules=dirty -M`、filter 覆盖、未跟踪文件按新文件读入、
 *   宿主用 jsdiff 把补丁解析成 hunk —— 浏览器收不到原始补丁），返回的正是官方
 *   变更视图画的东西。中间页签用这份数据 + 官方 `DiffBlock` 渲染，算出来的
 *   改动和官方面板里看到的**是同一份**。
 *
 * 所以本模块的职责就一句话：**把官方算好的单文件 diff 翻成我们面板的数据形状**。
 *
 * ## 什么时候用官方、什么时候用自己那套
 *
 * - `remote.forgePanel` 不在（老版本 DSH / 没启用 forge 套件）→ 返回 `undefined`，
 *   调用方走原来的 `remote.git.diff`（"保底"这条路，行为一字未变）。
 * - 官方在、但这次读失败（不是 git 检出、`git diff` 太大、没有分叉点……）→ 同样
 *   返回 `undefined` 让调用方退回自研，**不要把用户卡在一条读不出来的路径上**。
 * - 官方在、也读到了，但这个文件不在官方那份 diff 里（嵌套仓库 / 历史提交版本 /
 *   冲突文件这类官方 scope 表达不了的）→ 一样退回去。
 *
 * ## 作用域映射（我们只有两侧，官方也是一一对应）
 *
 * 面板里的文件行只有"已暂存 / 未暂存"两种情况，提交图里的历史版本没有官方 scope
 * （走自研）。对应关系：
 *
 * | 我们的目标 | 官方 scope | 官方怎么算 |
 * |---|---|---|
 * | `staged: false`（工作区） | `unstaged` | `git diff`（工作区 vs 索引）+ 未跟踪文件 |
 * | `staged: true`（暂存） | `staged` | `git diff --cached HEAD`（索引 vs HEAD） |
 *
 * 两者的 `git diff` 参数与我们的 `diff.ts` 完全同源，所以行数、状态、二进制判定
 * 不会出现"同一份改动两个界面数字不一样"。
 */
import type { DiffHunk, DiffLine, GitFileDiff } from '../../contract.js'

/** 能按名字取服务的最小上下文形状（cordis `ctx.get`）。 */
interface ServiceLookup {
  get(name: string): unknown
}

/** 官方 Remote 在客户端服务表里的键。 */
const FORGE_REMOTE_KEY = 'remote.forgePanel'

// ───────────────────────── 官方数据的结构化形状 ─────────────────────────
//
// ⚠️ **不 import 官方包的类型**：
//   1. 那是个 experimental 包，老版本 DSH 根本没有它的 `.d.ts` —— 真 import 会让
//      本包在老版本里编译不过（本仓库的兼容底线就是"老 DSH 也要能装"）。
//   2. 客户端 bundle 里只允许出现平台种子模块，多一个裸导入就炸。
//   这里只声明**我们真正读到的字段**；官方加字段/改字段时，读不到的那部分自然
//   退化成"没有官方数据"，不会把面板搞崩。

/** 官方 scope 的两个取值（我们只会用这两个）。 */
type OfficialScope = { readonly kind: 'staged' | 'unstaged' }

/** 官方解析好的一条 hunk（`lines` 带 `+` / `-` / 空格 / `\` 行首标记）。 */
interface OfficialHunk {
  readonly oldStart: number
  readonly oldLines: number
  readonly newStart: number
  readonly newLines: number
  readonly lines: readonly string[]
}

/** 官方解析好的一个文件。 */
interface OfficialFile {
  readonly path: string
  readonly previousPath: string | null
  readonly status: 'added' | 'deleted' | 'modified' | 'renamed'
  readonly binary: boolean
  readonly oversized: boolean
  readonly untracked: boolean
  readonly additions: number
  readonly deletions: number
  readonly hunks: readonly OfficialHunk[]
}

/** 官方一份本地 diff（一个 scope）。 */
interface OfficialLocalDiff {
  readonly base: string | null
  readonly files: readonly OfficialFile[]
  readonly omitted: number
}

/** 官方 Remote 的返回值（`RemoteResult` 的结构化形状）。 */
type OfficialResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }

/** 我们用到的那一个官方 Remote 方法。 */
interface OfficialRemote {
  localDiff(sessionId: string, scope: OfficialScope, signal?: AbortSignal): Promise<OfficialResult<OfficialLocalDiff>>
}

/** 可选注入点（`installOfficialDiff` 收到的东西）。 */
let lookup: ServiceLookup | undefined

/**
 * 装上"取官方服务"的入口。
 *
 * @param input.lookup - 用 `get()` 可选读 `remote.forgePanel` 的最小上下文。
 */
export function installOfficialDiff(input: { lookup: ServiceLookup }): void {
  lookup = input.lookup
}

/** 摘掉入口（单测 / HMR 收尾用）。 */
export function uninstallOfficialDiff(): void {
  lookup = undefined
}

/**
 * 官方 diff 现在可用吗。
 *
 * ★ 每次**现取**、不缓存 `undefined`：forge 套件可能比我们晚加载（用户刚启用插件、
 *   或者插件加载顺序不同），缓存住"没有"会让我们永远走自研那条路。
 * @returns 官方 Remote 在且长得对时为 `true`。
 */
export function officialDiffAvailable(): boolean {
  return officialRemote() !== undefined
}

/**
 * 官方 scope：我们只有"已暂存 / 未暂存"两侧。
 *
 * @param staged - `true` = 暂存侧（索引 vs HEAD）。
 * @returns 官方 scope 对象。
 */
export function officialScope(staged: boolean): OfficialScope {
  return { kind: staged ? 'staged' : 'unstaged' }
}

/**
 * 官方解析好的一个文件 → 我们面板的 `GitFileDiff`。
 *
 * 字段对应：
 * - `synthesized` = 官方说的"未跟踪"（我们这边也是"读文件当全新增"的意思）；
 * - `added` / `deleted` 来自官方 status（改名也算 modified，和 git 一致）；
 * - `totals` 直接用官方的 additions / deletions —— 和官方卡片上的 `+N −M` 同源。
 *
 * hunk 逐行翻：官方给的是**带标记的原始行**，我们这边要带行号的结构
 * （`DiffBlock` 的渲染只看 `kind` / `text`，行号是 `diffToText` 和测试在用）。
 *
 * @param file - 官方的一个文件。
 * @param staged - 这个文件是暂存侧还是工作区侧。
 * @returns 面板用的 diff（`header` 为空：官方不提供原始文件头）。
 */
export function toGitFileDiff(file: OfficialFile, staged: boolean): GitFileDiff {
  return {
    path: file.path,
    staged,
    synthesized: file.untracked,
    binary: file.binary,
    added: file.status === 'added',
    deleted: file.status === 'deleted',
    hunks: file.hunks.map(toDiffHunk),
    /*
     * 官方只给解析好的 hunk，不给 `diff --git` / `index` 那几行。
     * 客户端目前只有"复制 diff 原文"会用到它，而那条路自己会拼 `---/+++`
     * （见 `diff-view.tsx` 的 `diffToText`），空数组是安全的。
     */
    header: [],
    totals: { added: file.additions, removed: file.deletions },
    truncated: false,
    /*
     * 逐 hunk 的「暂存 / 取消暂存」只在我们自己拼得出原始补丁时才可用
     * （官方只给解析后的 hunk，不给 `diff --git` / `index` 头），所以这里如实标 false。
     * 二进制 / 未跟踪 / 冲突本来也都是 false。
     */
    hunkPatchable: false,
  }
}

/**
 * 读**一个文件**的官方 diff。
 *
 * @param input.sessionId - 会话 id（官方按它解析工作目录与权限）。
 * @param input.repo - 仓库相对工作区根的路径（空串 = 工作区根仓库）。
 * @param input.path - 仓库相对路径。
 * @param input.staged - 看暂存侧还是工作区侧。
 * @param input.commit - 有值 = 看历史提交版本；官方没有这个 scope，直接退回自研。
 * @param input.signal - 取消信号（页签关掉 / 换文件时中止）。
 * @returns 官方数据翻成的 diff；官方不可用或这次读不到时为 `undefined`。
 */
export async function readOfficialFileDiff(input: {
  readonly sessionId: string
  readonly repo: string
  readonly path: string
  readonly staged: boolean
  readonly commit?: string
  readonly signal?: AbortSignal
}): Promise<GitFileDiff | undefined> {
  if (input.commit !== undefined) return undefined
  const remote = officialRemote()
  if (remote === undefined) return undefined
  let diff: OfficialLocalDiff
  try {
    const result = await remote.localDiff(input.sessionId, officialScope(input.staged), input.signal)
    if (result.ok !== true) return undefined
    diff = result.value
  } catch {
    // 网络断了、插件被卸载、host 报错——都按"这次没有官方数据"处理，退回自研。
    return undefined
  }
  /*
   * 嵌套仓库（`repo !== ''`）的文件不会出现在官方那份（相对会话工作目录的）diff 里，
   * 所以按路径找不到就退回自研；这里**不**用 repo 提前短路，是因为官方 checkout
   * 的根可能比工作区根更高（工作区是仓库子目录时 repo 仍是空串），提前判断反而会错。
   */
  const file = diff.files.find((item) => item.path === input.path || item.previousPath === input.path)
  if (file === undefined) return undefined
  /*
   * 没有 hunk 又不是二进制的文件，官方那边等价于"只有权限位 / 文件名变化"，
   * 但**冲突文件**也长这样（`git diff` 对未合并路径输出为空）。我们自研那条路
   * 会读工作区原文展示 `<<<<<<<`，比"这个文件没有差异"有用 —— 所以退回自研。
   */
  if (!file.binary && file.hunks.length === 0) return undefined
  return toGitFileDiff(file, input.staged)
}

// ─────────────────────────────── 内部 ───────────────────────────────

/**
 * 取官方 Remote（现取，不缓存）。
 * @returns 形状对得上时返回它；否则 `undefined`。
 */
function officialRemote(): OfficialRemote | undefined {
  if (lookup === undefined) return undefined
  let candidate: unknown
  try {
    candidate = lookup.get(FORGE_REMOTE_KEY)
  } catch {
    return undefined
  }
  if (candidate === null || typeof candidate !== 'object') return undefined
  const face = candidate as { localDiff?: unknown }
  return typeof face.localDiff === 'function' ? (candidate as OfficialRemote) : undefined
}

/**
 * 官方一条 hunk → 我们的 `DiffHunk`。
 *
 * 行号从 hunk 头开始走；`+` 只推进新侧、`-` 只推进旧侧、上下文两侧都推；
 * `\ No newline at end of file` 是 meta 行，两边都不占行号（和 `diff.ts` 的解析一致）。
 *
 * @param hunk - 官方 hunk。
 * @returns 面板用的 hunk。
 */
function toDiffHunk(hunk: OfficialHunk): DiffHunk {
  let oldNo = hunk.oldStart
  let newNo = hunk.newStart
  const lines: DiffLine[] = []
  for (const raw of hunk.lines) {
    const marker = raw.charAt(0)
    if (marker === '+') {
      lines.push({ kind: 'add', text: raw.slice(1), newNo })
      newNo += 1
    } else if (marker === '-') {
      lines.push({ kind: 'del', text: raw.slice(1), oldNo })
      oldNo += 1
    } else if (marker === '\\') {
      lines.push({ kind: 'meta', text: raw.slice(1) })
    } else {
      lines.push({ kind: 'context', text: raw.slice(1), oldNo, newNo })
      oldNo += 1
      newNo += 1
    }
  }
  const headerLine = `@@ -${String(hunk.oldStart)},${String(hunk.oldLines)} +${String(hunk.newStart)},${String(hunk.newLines)} @@`
  return {
    oldStart: hunk.oldStart,
    oldLines: hunk.oldLines,
    newStart: hunk.newStart,
    newLines: hunk.newLines,
    // 官方不带 `@@` 之后的函数上下文，所以 header 和 headerLine 同值（复制时用得上）。
    header: headerLine,
    headerLine,
    lines,
    raw: hunk.lines,
  }
}
