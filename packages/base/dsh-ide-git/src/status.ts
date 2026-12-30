/**
 * `git status --porcelain=v2 --branch -z` 的解析。
 *
 * 为什么是 v2 + `-z`：
 * - v1 的路径会被引号转义，中文/空格/特殊字符难还原
 * - `-z` 用 NUL 分隔，**路径原样输出**（`sub/renamed 文件.txt` 直接可读）
 * - `--branch` 附带分支与 ahead/behind，省一次 `git branch` 调用
 *
 * 记录格式（`-z` 下 `2` 类记录的重命名路径是**另一条 NUL 字段**，不是 `<sep>` 分隔）：
 *
 * ```
 * # branch.oid <sha>
 * # branch.head <name>
 * # branch.upstream <name>
 * # branch.ab +N -M
 * 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
 * 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path> \0 <origPath>
 * u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
 * ? <path>
 * ! <path>
 * ```
 *
 * `XY` 两位：`X` = 暂存区相对 HEAD，`Y` = 工作区相对暂存区，`.` 表示无变化。
 * **同一个文件可以同时属于"已暂存"和"未暂存"两组**（如 `MM`）—— 这是 git 的正确语义。
 */

/** 单个文件在某一侧的变化字母。 */
export type GitChangeCode = 'M' | 'A' | 'D' | 'R' | 'C' | 'T' | 'U' | '?' | '!'

/** 一个文件的状态。 */
export interface GitFileStatus {
  /** 相对仓库根的路径。 */
  readonly path: string
  /** 重命名/复制的原路径。 */
  readonly origPath?: string
  /** 暂存侧字母（`X`），`.` 归一为空格。 */
  readonly index: string
  /** 工作区侧字母（`Y`），`.` 归一为空格。 */
  readonly worktree: string
  /** 展示用的状态字母。 */
  readonly code: GitChangeCode
  /** 有暂存侧变化（`X` 非 `.`）。 */
  readonly staged: boolean
  /** 有工作区侧变化（`Y` 非 `.`）。 */
  readonly unstaged: boolean
  /** 未跟踪。 */
  readonly untracked: boolean
  /** 被忽略（需要 `--ignored` 才会出现）。 */
  readonly ignored: boolean
  /** 合并冲突。 */
  readonly conflicted: boolean
  /** 子模块状态位（`<sub>`）。 */
  readonly submodule: string
  /** 重命名/复制的相似度（如 `R100` 的 `100`）。 */
  readonly score?: string
}

/** 分支与跟踪信息。 */
export interface GitBranchInfo {
  /** HEAD 的 commit sha。 */
  readonly oid?: string
  /** 分支名，detached 时是 `(detached)`。 */
  readonly head?: string
  /** 上游分支短名。 */
  readonly upstream?: string
  /** 相对上游领先的提交数。 */
  readonly ahead: number
  /** 相对上游落后的提交数。 */
  readonly behind: number
}

/** 一次状态快照。 */
export interface GitStatusSnapshot {
  /** 仓库根绝对路径（`git rev-parse --show-toplevel` 的结果）。 */
  readonly root: string
  readonly branch: GitBranchInfo
  readonly files: readonly GitFileStatus[]
  /** 生成这份快照的时刻。 */
  readonly ts: number
}

/** 把 `.` 归一成空格，便于直接显示。 */
function sideLetter(raw: string | undefined): string {
  if (raw === undefined || raw === '.' || raw === '') return ' '
  return raw
}

/**
 * 从 `XY` 推导展示字母。
 *
 * 冲突（`u` 记录）与未跟踪/忽略走各自的分支；其余优先看工作区侧，再看暂存侧 ——
 * 这样 `MM` 显示 `M`、`A ` 显示 `A`、` M` 显示 `M`、`D ` 显示 `D`。
 */
function codeOf(x: string, y: string): GitChangeCode {
  const worktree = sideLetter(y).trim()
  const index = sideLetter(x).trim()
  const pick = worktree === '' ? index : worktree
  switch (pick) {
    case 'M':
    case 'A':
    case 'D':
    case 'R':
    case 'C':
    case 'T':
      return pick
    default:
      return 'M'
  }
}

/**
 * 解析 porcelain v2 输出。
 * @param raw - `git status --porcelain=v2 --branch -z` 的原始 stdout（含 NUL）。
 * @param root - 仓库根绝对路径，原样带进快照。
 * @returns 分支信息与文件列表。
 */
export function parseStatusV2(raw: string, root: string): GitStatusSnapshot {
  const fields = raw.split('\0')
  const files: GitFileStatus[] = []
  const branch: {
    oid?: string
    head?: string
    upstream?: string
    ahead: number
    behind: number
  } = { ahead: 0, behind: 0 }

  let cursor = 0
  while (cursor < fields.length) {
    const line = fields[cursor++] ?? ''
    if (line === '') continue

    const kind = line[0]
    if (kind === '#') {
      const body = line.slice(2)
      const space = body.indexOf(' ')
      const key = space === -1 ? body : body.slice(0, space)
      const value = space === -1 ? '' : body.slice(space + 1)
      if (key === 'branch.oid') branch.oid = value
      else if (key === 'branch.head') branch.head = value
      else if (key === 'branch.upstream') branch.upstream = value
      else if (key === 'branch.ab') {
        const match = /^\+(\d+)\s+-(\d+)$/.exec(value)
        if (match !== null) {
          branch.ahead = Number(match[1])
          branch.behind = Number(match[2])
        }
      }
      continue
    }

    if (kind === '1' || kind === '2') {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path> \0 <origPath>
      // 注意 `2` 比 `1` 多一个 `<X><score>` 字段，所以路径从下标 9 开始。
      const parts = line.split(' ')
      const xy = parts[1] ?? '..'
      const sub = parts[2] ?? ''
      const x = xy[0] ?? '.'
      const y = xy[1] ?? '.'
      const pathStart = kind === '2' ? 9 : 8
      const path = parts.slice(pathStart).join(' ')
      let origPath: string | undefined
      if (kind === '2') {
        // 重命名：原路径是紧随其后的另一条 NUL 字段。
        const next = fields[cursor]
        if (next !== undefined) {
          origPath = next
          cursor += 1
        }
      }
      files.push({
        path,
        ...(origPath === undefined ? {} : { origPath }),
        index: sideLetter(x),
        worktree: sideLetter(y),
        code: codeOf(x, y),
        staged: x !== '.',
        unstaged: y !== '.',
        untracked: false,
        ignored: false,
        conflicted: false,
        submodule: sub,
        ...(kind === '2' ? { score: (parts[8] ?? '').slice(1) } : {}),
      })
      continue
    }

    if (kind === 'u') {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const parts = line.split(' ')
      const xy = parts[1] ?? 'UU'
      const path = parts.slice(10).join(' ')
      files.push({
        path,
        index: sideLetter(xy[0]),
        worktree: sideLetter(xy[1]),
        code: 'U',
        staged: false,
        unstaged: true,
        untracked: false,
        ignored: false,
        conflicted: true,
        submodule: parts[2] ?? '',
      })
      continue
    }

    if (kind === '?') {
      const path = line.slice(2)
      files.push({
        path,
        index: ' ',
        worktree: '?',
        code: '?',
        staged: false,
        unstaged: true,
        untracked: true,
        ignored: false,
        conflicted: false,
        submodule: '',
      })
      continue
    }

    if (kind === '!') {
      const path = line.slice(2)
      files.push({
        path,
        index: ' ',
        worktree: '!',
        code: '!',
        staged: false,
        unstaged: false,
        untracked: false,
        ignored: true,
        conflicted: false,
        submodule: '',
      })
    }
  }

  return { root, branch, files, ts: Date.now() }
}

/** 面板分组：一个文件可能同时出现在"已暂存"和"未暂存"里（`MM` 就是这样）。 */
export interface GitStatusGroups {
  readonly conflicted: readonly GitFileStatus[]
  readonly staged: readonly GitFileStatus[]
  readonly unstaged: readonly GitFileStatus[]
  readonly untracked: readonly GitFileStatus[]
}

/**
 * 按面板的四个分组切分文件列表。
 *
 * **刻意不做去重**：`MM` 的文件既在 `staged` 也在 `unstaged`，这是 git 的语义，
 * 不是重复计数。
 * @param files - 快照里的文件列表。
 * @returns 四个分组。
 */
export function groupStatus(
  files: readonly GitFileStatus[],
  untrackedChanges: 'mixed' | 'separate' | 'hidden' = 'mixed',
): GitStatusGroups {
  const untracked = files.filter((file) => file.untracked)
  return {
    conflicted: files.filter((file) => file.conflicted),
    staged: files.filter((file) => file.staged && !file.conflicted),
    // `mixed` 是 VSCode 的默认行为：未跟踪文件混在「更改」里，角标 `U`。
    // 只有 `separate` 才单独成组；`hidden` 干脆不列。
    unstaged: files.filter(
      (file) => file.unstaged && !file.conflicted && (untrackedChanges === 'mixed' || !file.untracked),
    ),
    untracked: untrackedChanges === 'separate' ? untracked : [],
  }
}

/**
 * 解析 `git branch --format=...` 的一行。
 * @param raw - 制表符分隔的 `short<TAB>upstream` 文本。
 * @returns 分支短名与上游短名。
 */
export function parseBranchLine(raw: string): { name: string; upstream?: string } {
  const tab = raw.indexOf('\t')
  if (tab === -1) return { name: raw.trim() }
  return { name: raw.slice(0, tab).trim(), upstream: raw.slice(tab + 1).trim() }
}
