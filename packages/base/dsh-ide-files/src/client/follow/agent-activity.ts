/**
 * 把 Session 日志里的**文件工具调用**解析成「Agent 动了哪个文件」 —— Follow Agent
 * 的纯函数层。
 *
 * ## 只看白名单里的工具
 *
 * 根调用（`tool/call`）与 `run_code` 的 PTC 子调用（`tool/ptc-dispatch-start` /
 * `tool/ptc-dispatch`）共用同一套规则：
 *
 * | 工具 | 参数 | 活动 |
 * |---|---|---|
 * | `read` | `file_path`，可选 `offset`（1 起行号） | 读 |
 * | `write` / `edit` | `file_path` | 写 |
 * | `apply_patch` | `input`（补丁文本：`*** Add/Update/Delete File:`、`*** Move to:`） | 写（可多文件） |
 * | `str_replace_editor` | `path` + `command`（`view` 读；`create`/`str_replace`/`insert` 写） | 读 / 写 |
 *
 * 其它工具（`bash`、`glob`、`grep`、未知工具…）**一律忽略** —— 不把任意带
 * `path` 字段的参数猜成文件操作。shell 里对文件的读写本来也没有结构化路径，
 * 这是 G0 明确的边界。
 *
 * ## 根调用 vs PTC 调用的参数形状
 *
 * - 根 `tool/call.arguments` 是**模型原始 JSON 字符串**（未解析）→ 这里容错 `JSON.parse`；
 * - PTC 的 `arguments` 是**已归一化的 JSON 值**（通常是对象）。
 *
 * ## 结果元数据（`tool/result.meta` / `tool/ptc-dispatch.meta`）
 *
 * `read` / `write` / `edit` 的 `meta.path` 是 canonical 绝对路径；`write` / `edit` /
 * `apply_patch` 的 `meta.diffs[].path` 是实际改到的文件（`apply_patch` 可多文件）。
 * 解析结果时**优先用 meta 的路径**做纠正 / 补全（相对路径或移动后的目标都能收敛）。
 *
 * ⚠️ `read.meta.lines` 可能有上千行、`diffs` 带全文：这里只抽取路径字符串，
 * **不保留 meta 引用**，避免把大对象留在 pending 表里。
 */
/** 文件活动种类：读（只读打开）/ 写（完成后刷新）。 */
export type FollowFileKind = 'read' | 'write'

/** 一次工具调用涉及的单个文件。 */
export interface ToolFileTarget {
  /** 工具名（白名单之一）。 */
  readonly tool: string
  /** 工具参数或结果 meta 里的路径（可能是绝对或相对）。 */
  readonly path: string
  /** 读 / 写。 */
  readonly kind: FollowFileKind
  /** 1 起的行号（`read` 的 `offset`）；没有时省略。 */
  readonly line?: number | undefined
}

/** 工具调用参数（容错解析后的对象）。 */
export type ToolArguments = Readonly<Record<string, unknown>>

/**
 * 解析工具参数：根调用传 JSON 字符串，PTC 传已归一化的值。
 *
 * @param raw - `tool/call.arguments` 或 PTC 的 `arguments`。
 * @returns 普通对象；解析失败 / 不是对象时为 `undefined`（调用方直接忽略）。
 */
export function parseToolArguments(raw: unknown): ToolArguments | undefined {
  let value: unknown = raw
  if (typeof raw === 'string') {
    if (raw.trim() === '') return undefined
    try {
      value = JSON.parse(raw) as unknown
    } catch {
      return undefined
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as ToolArguments
}

/** 路径字段：非空字符串，去掉首尾空白。 */
function pathOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** 1 起的正整数行号；其它值是 undefined。 */
function positiveInteger(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const rounded = Math.trunc(value)
  return rounded > 0 ? rounded : undefined
}

/**
 * 解析 `apply_patch` 的补丁文本里的文件指令。
 *
 * 只认行首的 `*** Add File:` / `*** Update File:` / `*** Delete File:` /
 * `*** Move to:`（移动后的目标文件也算被写的文件）；解析不到就返回空数组，
 * 绝不猜测。
 *
 * @param input - 补丁文本。
 * @returns 按出现顺序去重后的路径（原样，未经工作区解析）。
 */
export function parseApplyPatchPaths(input: string): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  const header = /^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.*?)\s*$/u
  for (const rawLine of input.split(/\r?\n/u)) {
    const match = header.exec(rawLine)
    if (match === null) continue
    const path = pathOf(match[1])
    if (path === undefined || seen.has(path)) continue
    seen.add(path)
    paths.push(path)
  }
  return paths
}

/**
 * 一次工具调用（白名单）涉及的文件。
 *
 * @param name - 工具名（事件里的 `name`）。
 * @param rawArguments - 原始参数（字符串或已解析对象）。
 * @returns 文件活动；非白名单工具 / 参数不合法时为空数组。
 */
export function fileTargetsOfToolCall(name: string, rawArguments: unknown): ToolFileTarget[] {
  const args = parseToolArguments(rawArguments)
  if (args === undefined) return []
  switch (name) {
    case 'read': {
      const path = pathOf(args.file_path)
      if (path === undefined) return []
      const line = positiveInteger(args.offset)
      return [{ tool: name, path, kind: 'read', ...(line === undefined ? {} : { line }) }]
    }
    case 'write':
    case 'edit': {
      const path = pathOf(args.file_path)
      if (path === undefined) return []
      return [{ tool: name, path, kind: 'write' }]
    }
    case 'apply_patch': {
      const input = args.input
      if (typeof input !== 'string') return []
      return parseApplyPatchPaths(input).map<ToolFileTarget>((path) => ({ tool: name, path, kind: 'write' }))
    }
    case 'str_replace_editor': {
      const path = pathOf(args.path)
      const command = args.command
      if (path === undefined || typeof command !== 'string') return []
      if (command === 'view') return [{ tool: name, path, kind: 'read' }]
      if (command === 'create' || command === 'str_replace' || command === 'insert') {
        return [{ tool: name, path, kind: 'write' }]
      }
      return []
    }
    default:
      return []
  }
}

/**
 * 用 `tool/result` / `tool/ptc-dispatch` 的 `meta` 纠正 / 补全这次调用的文件路径。
 *
 * - `meta.diffs[].path`（write / edit / apply_patch）是实际写入的文件，优先且可多文件；
 * - `meta.path`（read / write / edit）是 canonical 绝对路径，用于单文件纠正；
 * - 都没有（如 `str_replace_editor` 没有 presentationMeta）时原样沿用参数解析结果；
 * - **不保留** `meta.lines` / diff 文本，只取路径字符串。
 *
 * @param base - 参数解析出的目标（非空）。
 * @param meta - 结果事件里的 `meta`（任意 JSON 值）。
 * @returns 纠正后的目标列表（新数组；不与 meta 共享引用）。
 */
export function fileTargetsFromResultMeta(
  base: readonly ToolFileTarget[],
  meta: unknown,
): ToolFileTarget[] {
  if (base.length === 0) return []
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) return [...base]
  const record = meta as Record<string, unknown>

  const rawDiffs = record.diffs
  if (Array.isArray(rawDiffs) && rawDiffs.length > 0) {
    const tool = base[0]?.tool ?? 'unknown'
    const paths: string[] = []
    const seen = new Set<string>()
    for (const entry of rawDiffs) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
      const path = pathOf((entry as Record<string, unknown>).path)
      if (path === undefined || seen.has(path)) continue
      seen.add(path)
      paths.push(path)
    }
    if (paths.length > 0) {
      return paths.map<ToolFileTarget>((path) => ({ tool, path, kind: 'write' }))
    }
  }

  const metaPath = pathOf(record.path)
  if (metaPath !== undefined && base.length === 1) {
    const primary = base[0]
    if (primary === undefined) return [...base]
    const line = primary.line ?? positiveInteger(record.offset)
    return [
      {
        tool: primary.tool,
        path: metaPath,
        kind: primary.kind,
        ...(line === undefined ? {} : { line }),
      },
    ]
  }
  return [...base]
}
