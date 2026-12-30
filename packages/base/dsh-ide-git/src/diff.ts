/**
 * unified diff 解析。
 *
 * **不能复用 `dsh-workspace-changes` 的 `WorkspaceDiffHunk`** —— 那是它自己的行比较
 * 产物，不是 git diff 的输出格式。
 *
 * 这里刻意保持"薄"：只做行分类与 hunk 切分，不做行内高亮、不做 hunk 合并 ——
 * 渲染交给客户端自己的 `GitDiffView`。
 *
 * ★ 阶段 7 多了一件事：**保留原文**。VSCode 的 diff 编辑器可以在 hunk 上直接
 * 「暂存此块」，那需要把单个 hunk 原样拼回一份补丁喂给 `git apply --cached`。
 * 逐行重新拼（`+` + text）在多数情况下也能work，但只要遇到
 * `\ No newline at end of file` 这类元行、或者行尾空白，重拼就会走样 ——
 * 所以解析时把**原始行**留着，拼补丁时逐字用回去。
 */

/** 一行的类别。 */
export type DiffLineKind = 'context' | 'add' | 'del' | 'meta'

/** diff 里的一行。 */
export interface DiffLine {
  readonly kind: DiffLineKind
  /** 不含行首标记符的正文。 */
  readonly text: string
  /**
   * 这一行在**旧文件**里的行号（1 起）。
   *
   * 新增行没有旧行号，`meta` 行（`\ No newline at end of file`）两边都没有 ——
   * 三种情况都是 `undefined`，渲染时留空。
   */
  readonly oldNo?: number
  /** 这一行在**新文件**里的行号（1 起）。 */
  readonly newNo?: number
}

/** 一个 hunk。 */
export interface DiffHunk {
  readonly oldStart: number
  readonly oldLines: number
  readonly newStart: number
  readonly newLines: number
  /** `@@ … @@` 之后的函数上下文，git 会附在 hunk 头上。 */
  readonly header: string
  readonly lines: readonly DiffLine[]
  /** `@@ -a,b +c,d @@ tail` 那一行的原文。 */
  readonly headerLine: string
  /** hunk 正文的**原始行**（含 `+`/`-`/空格 标记），逐字保留。 */
  readonly raw: readonly string[]
}

/** 一次 diff 的解析结果。 */
export interface ParsedDiff {
  /** 旧文件路径（`a/` 已剥掉）；新建文件时是 `/dev/null`。 */
  readonly oldPath?: string
  /** 新文件路径（`b/` 已剥掉）；删除文件时是 `/dev/null`。 */
  readonly newPath?: string
  /** 是否二进制（`Binary files … differ`）。 */
  readonly binary: boolean
  /** 是否是"新文件"（`new file mode`）。 */
  readonly added: boolean
  /** 是否是"删除文件"（`deleted file mode`）。 */
  readonly deleted: boolean
  readonly hunks: readonly DiffHunk[]
  /** 第一个 hunk 之前的原始头行（`diff --git` / `index` / `---` / `+++` / mode 行）。 */
  readonly header: readonly string[]
}

/** `@@ -a,b +c,d @@ tail` */
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/

/** 头行里这些前缀不算"文件头结束"，其余（`@@`）才结束。 */
function isHeaderLine(line: string): boolean {
  return (
    line.startsWith('diff --git ') ||
    line.startsWith('index ') ||
    line.startsWith('--- ') ||
    line.startsWith('+++ ') ||
    line.startsWith('old mode ') ||
    line.startsWith('new mode ') ||
    line.startsWith('new file mode ') ||
    line.startsWith('deleted file mode ') ||
    line.startsWith('similarity index ') ||
    line.startsWith('rename from ') ||
    line.startsWith('rename to ') ||
    line.startsWith('copy from ') ||
    line.startsWith('copy to ') ||
    line.startsWith('Binary files ') ||
    line.startsWith('GIT binary patch')
  )
}

/**
 * 解析 `git diff` 的输出。
 * @param raw - 原始 unified diff 文本。
 * @returns 文件头信息与 hunk 列表。
 */
export function parseUnifiedDiff(raw: string): ParsedDiff {
  let oldPath: string | undefined
  let newPath: string | undefined
  let binary = false
  let added = false
  let deleted = false
  const hunks: DiffHunk[] = []
  const header: string[] = []
  let current:
    | {
        oldStart: number
        oldLines: number
        newStart: number
        newLines: number
        header: string
        headerLine: string
        lines: DiffLine[]
        raw: string[]
        oldCursor: number
        newCursor: number
      }
    | undefined

  const lines = raw.split('\n')
  // 末尾的换行会产生一个空元素，但它不是一行内容。
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      // 新文件段落开始：收尾上一个 hunk。
      if (current !== undefined) hunks.push(current)
      current = undefined
      header.push(line)
      continue
    }
    if (line.startsWith('--- ')) {
      oldPath = stripPrefix(line.slice(4))
      header.push(line)
      continue
    }
    if (line.startsWith('+++ ')) {
      newPath = stripPrefix(line.slice(4))
      header.push(line)
      continue
    }
    if (line.startsWith('new file mode ')) {
      added = true
      header.push(line)
      continue
    }
    if (line.startsWith('deleted file mode ')) {
      deleted = true
      header.push(line)
      continue
    }
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      binary = true
      header.push(line)
      continue
    }
    if (line.startsWith('@@')) {
      if (current !== undefined) hunks.push(current)
      const match = HUNK_HEADER.exec(line)
      if (match === null) {
        current = undefined
        continue
      }
      current = {
        oldStart: Number(match[1]),
        // 省略计数时是 1（`@@ -1 +1 @@`）。
        oldLines: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]),
        newLines: match[4] === undefined ? 1 : Number(match[4]),
        header: match[5] ?? '',
        headerLine: line,
        lines: [],
        raw: [],
        // 行号从 hunk 头算起：`@@ -12,7 +12,9 @@` 的第一行是旧 12 / 新 12。
        oldCursor: Number(match[1]),
        newCursor: Number(match[3]),
      }
      continue
    }
    if (current === undefined) {
      if (isHeaderLine(line)) header.push(line)
      continue
    }

    const marker = line[0]
    current.raw.push(line)
    if (marker === '+') {
      current.lines.push({ kind: 'add', text: line.slice(1), newNo: current.newCursor })
      current.newCursor += 1
    } else if (marker === '-') {
      current.lines.push({ kind: 'del', text: line.slice(1), oldNo: current.oldCursor })
      current.oldCursor += 1
    } else if (marker === ' ') {
      current.lines.push({
        kind: 'context',
        text: line.slice(1),
        oldNo: current.oldCursor,
        newNo: current.newCursor,
      })
      current.oldCursor += 1
      current.newCursor += 1
    } else if (marker === '\\') {
      // `\ No newline at end of file` 跟在某一行后面，它自己**不占**行号。
      current.lines.push({ kind: 'meta', text: line.slice(1) })
    } else {
      current.lines.push({ kind: 'meta', text: line })
    }
  }
  if (current !== undefined) hunks.push(current)

  return {
    ...(oldPath === undefined ? {} : { oldPath }),
    ...(newPath === undefined ? {} : { newPath }),
    binary,
    added,
    deleted,
    hunks,
    header,
  }
}

/**
 * 统计增删行数。
 * @param hunks - 解析出的 hunk 列表。
 * @returns 新增行数与删除行数。
 */
export function diffTotals(hunks: readonly DiffHunk[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'add') added += 1
      else if (line.kind === 'del') removed += 1
    }
  }
  return { added, removed }
}

/**
 * 把"未跟踪文件"的完整内容包装成一份全新增的 diff。
 *
 * 未跟踪文件不走 git（`git diff` 看不见它），直接读文件再把每一行标成新增 ——
 * 这样面板对"未跟踪"和"已修改"能用同一套渲染。
 * @param path - 展示用路径。
 * @param text - 文件内容。
 * @returns 与 {@link parseUnifiedDiff} 同形的结果。
 */
export function synthesizeAddedFile(path: string, text: string): ParsedDiff {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  const lines: DiffLine[] =
    body === ''
      ? []
      : body.split('\n').map((line, index) => ({ kind: 'add' as const, text: line, newNo: index + 1 }))
  const raw = lines.map((line) => `+${line.text}`)
  return {
    oldPath: '/dev/null',
    newPath: path,
    binary: false,
    added: true,
    deleted: false,
    header: [`diff --git a/${path} b/${path}`, 'new file mode 100644', '--- /dev/null', `+++ b/${path}`],
    hunks:
      lines.length === 0
        ? []
        : [
            {
              oldStart: 0,
              oldLines: 0,
              newStart: 1,
              newLines: lines.length,
              header: '',
              headerLine: `@@ -0,0 +1,${String(lines.length)} @@`,
              lines,
              raw,
            },
          ],
  }
}

/**
 * 把单个 hunk 拼回一份可应用的补丁。
 *
 * `git apply --cached` 要的是完整补丁：文件头 + 一个 hunk。头行直接复用解析时
 * 留下的原文，hunk 正文也逐字复用 —— 只有"只应用第 N 个 hunk"这件事是我们做的。
 *
 * ⚠️ 三个 hunk 之外的参数不能少：
 * - `--recount`：hunk 计数由 git 自己按正文重算，切片时差一行也不会报
 *   `corrupt patch`
 * - `--unidiff-zero`：允许上下文为 0 的 hunk（`git diff -U0` 的输出）
 * - `--whitespace=nowarn`：行尾空白差异不该让暂存失败
 * @param parsed - 解析结果（提供文件头）。
 * @param hunk - 要应用的 hunk。
 * @param path - 仓库相对路径（`git apply` 用 `-p1` 剥 `a/` `b/` 前缀，所以这里不带头）。
 * @returns 补丁文本（以换行结尾）。
 */
export function buildHunkPatch(parsed: ParsedDiff, hunk: DiffHunk, path: string): string {
  const header = parsed.header.length > 0 ? [...parsed.header] : []
  if (header.length === 0) {
    header.push(`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`)
  }
  const body = [hunk.headerLine, ...hunk.raw]
  return `${[...header, ...body].join('\n')}\n`
}

/**
 * 解析 `git show --name-status` 的输出（提交图里展开一条提交时的文件列表）。
 *
 * 格式是一行一个文件：
 *
 * ```
 * M<TAB>src/app.ts
 * A<TAB>docs/logo.png
 * R100<TAB>docs/legacy.md<TAB>docs/archive/legacy.md
 * C75<TAB>a.ts<TAB>b.ts
 * ```
 *
 * 状态码带相似度分数（`R100`）—— 面板只画一个字母，所以这里就截掉。
 * 重命名 / 复制是**两个路径**（原、新），取新的那个当 `path`，旧的进 `from`。
 *
 * @param raw - `git show --name-status` 的 stdout。
 * @returns 改动文件列表（git 自己的顺序）。
 */
export function parseNameStatus(raw: string): { path: string; status: string; from?: string }[] {
  const files: { path: string; status: string; from?: string }[] = []
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    const parts = line.split('\t')
    const status = (parts[0] ?? '').trim()
    if (status === '' || parts.length < 2) continue
    const letter = status.slice(0, 1)
    const renamed = letter === 'R' || letter === 'C'
    const path = (renamed ? parts[2] : parts[1]) ?? ''
    const from = renamed ? parts[1] : undefined
    if (path === '') continue
    files.push({ path, status: letter, ...(from === undefined ? {} : { from }) })
  }
  return files
}

/** 剥掉 `a/` / `b/` 前缀，保留 `/dev/null` 原样。 */
function stripPrefix(raw: string): string {
  const value = raw.trim()
  if (value === '/dev/null') return value
  // 带引号的路径（core.quotepath 未关时可能出现）也要能还原。
  const unquoted = value.startsWith('"') && value.endsWith('"') ? unquote(value) : value
  return unquoted.startsWith('a/') || unquoted.startsWith('b/') ? unquoted.slice(2) : unquoted
}

/** 还原 git 的 C 风格引号路径。 */
function unquote(value: string): string {
  const body = value.slice(1, -1)
  return body.replace(/\\(\\|"|t|n|r|[0-7]{3})/g, (whole, escape: string) => {
    if (escape === 't') return '\t'
    if (escape === 'n') return '\n'
    if (escape === 'r') return '\r'
    if (/^[0-7]{3}$/.test(escape)) return String.fromCharCode(Number.parseInt(escape, 8))
    return escape
  })
}
