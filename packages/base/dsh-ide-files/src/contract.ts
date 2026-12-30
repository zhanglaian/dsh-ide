/**
 * host 与 client 共用的线上契约。
 *
 * 这个文件**两端都会 import**，所以只放类型、常量和纯函数 —— 不能碰 node:，
 * 也不能碰浏览器 API。客户端 bundle 会把常量内联进去（两边必须逐字一致，
 * 见 `WRITE_BODY_MAX_BYTES` 那一组）。
 */

// 只为拉进模块增强：下面 `declare module` 的 `RemoteErrorDetailsMap` 必须挂在
// 已经 import 过的模块上，否则 TypeScript 会当成"新声明一个模块"而不是"扩充"。
import type {} from '@deepseek-ai/dsh-typert-protocol'
// 纯类型导入（编译后消失）：声明档位的取值来自 shared 的语言规则表 ——
// 宿主扫描、客户端展示、规则数据必须用同一个联合类型，否则三处迟早各写一套。
import type { DeclarationKind } from '@zhangzhian/dsh-ide-shared/search'

/**
 * 本组件自己的失败码。
 *
 * 判别**永远按 `code`**，不按 instanceof —— 错误会跨 realm 重建
 * （`remoteErrorOf` 那套结构标记就是为这个存在的）。
 */
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** 目标不存在。 */
    'devtools-files/not-found': { path: string }
    /** 期望目录却是别的类型。 */
    'devtools-files/not-a-directory': { path: string }
    /** 期望普通文件却是别的类型。 */
    'devtools-files/not-a-file': { path: string }
    /** 解析后的真实路径落在工作区外（软链接逃逸）。 */
    'devtools-files/outside-workspace': { path: string }
    /** 拒绝把工作区根本身当成删除/覆盖目标。 */
    'devtools-files/workspace-root': { path: string }
    /** 磁盘版本与编辑器持有的版本不一致 —— 别人改过了。 */
    'devtools-files/stale-version': { path: string; expected: string; actual: string }
    /** 目标已存在（新建时用）。 */
    'devtools-files/exists': { path: string }
    /** 路径形状非法（空段、`..`、绝对路径、分隔符混用）。 */
    'devtools-files/invalid-path': { path: string; reason: string }
    /** 超过本组件愿意搬运的体积。 */
    'devtools-files/too-large': { path: string; limit: number }
    /** 底层 IO 失败，原样带上来。 */
    'devtools-files/io': { path: string; reason: string }
    /** 本地历史快照不存在（从未记录，或已被裁剪 / 清理）。 */
    'devtools-files/history-not-found': { path: string; historyId: string }
    /** 本地历史快照损坏（元数据/内容文件缺失或校验失败）。 */
    'devtools-files/history-corrupt': { path: string; historyId: string; reason: string }
  }
}

// ─────────────────────────────── 体积上限 ───────────────────────────────

/**
 * 单次写入请求体上限（8 MiB）。
 *
 * 编辑器的 `MAX_EDITABLE_BYTES` 是 5 MiB，留 3 MiB 余量给 JSON 转义和
 * 非 ASCII 膨胀 —— 超了就是客户端算错了，不是用户操作。
 */
export const WRITE_BODY_MAX_BYTES = 8 * 1024 * 1024

/** 单次上传上限（512 MiB）。再大就该用 `scp`，不该走浏览器。 */
export const UPLOAD_MAX_BYTES = 512 * 1024 * 1024

/** 编辑器愿意打开的文件上限（5 MiB）；超过走分页预览。 */
export const MAX_EDITABLE_BYTES = 5 * 1024 * 1024

/** 分页预览每页的字节数（128 KiB）。 */
export const PAGE_BYTES = 128 * 1024

/** 一次文件操作请求里最多几个路径。客户端超了要自己分块。 */
export const OPS_MAX_PATHS = 64

/**
 * "无条件覆盖"哨兵 —— `writeText` 的 `expectedVersion` 取这个值时的含义。
 *
 * 三个值各有明确语义，**不能合并**：
 *
 * | 值 | host 侧的写意图 | 什么时候用 |
 * |---|---|---|
 * | `null` | `createIfAbsent` | 新建。目标已存在就拒绝（`FS_NOT_OBSERVED`） |
 * | `'*'` | 无意图（无条件） | 用户在冲突对话框里显式选了"仍然覆盖" |
 * | 版本串 | `replaceIfVersion` | 正常保存。版本不一致就 `FS_STALE_VERSION` |
 *
 * 没有 `'*'` 的话"仍然覆盖"就实现不了：传 `null` 会被 `createIfAbsent`
 * 挡回来，传旧版本会被守卫挡回来 —— 用户点了按钮却什么都没发生。
 */
export const FORCE_WRITE = '*'

// ─────────────────────────────── 配置下发 ───────────────────────────────

/**
 * host 配置里**客户端也要知道**的那一部分。
 *
 * 客户端从 `effectiveConfig()` 拉一次，用来决定：多大文件进编辑器、
 * 预览每页多少字节、上传上限提示、默认用编辑器还是预览打开。
 *
 * ⚠️ 这份形状同时出现在 `config.ts`（宿主配置）和客户端状态里，
 * 所以它住在 contract 里 —— 两边都 import 得到的唯一位置。
 */
/**
 * 工作区根的解析结果。
 *
 * 客户端**没法自己算出绝对根**：`workspaceFiles.stat` 报的是"一个普通文件的
 * 身份"，目录（工作区根本身）它不接受。所以根由宿主给 —— 网关已经把 session id
 * 换成了 `{ sessionId, workspaceRoot }`，宿主只要把它规范化后回传。
 */
export interface FilesRootInfo {
  /** 工作区根的绝对路径。 */
  readonly root: string
}

export interface FilesCaps {
  /** 超过这个字节数的文件不进编辑器（走分页预览）。 */
  readonly maxEditableBytes: number
  /** 分页预览每页字节数。 */
  readonly pageBytes: number
  /** 单次上传上限。 */
  readonly uploadMaxBytes: number
  /** HTML 预览开关（关掉就不给"在沙箱里打开"的入口）。 */
  readonly htmlPreview: boolean
  /** 编辑器默认是否软换行。 */
  readonly wordWrap: boolean
  /**
   * 打开文件的默认方式。
   *
   * - `auto`：文本进编辑器，图片/媒体/HTML 进预览（对齐 VSCode）
   * - `editor`：一律先试编辑器
   * - `preview`：一律先试预览
   */
  readonly previewMode: 'auto' | 'editor' | 'preview'
}

// ─────────────────────────── Inline Assistant（选区改写） ───────────────────────────

/** Inline Assistant 指令最大字符数（trim 后）。 */
export const INLINE_ASSIST_MAX_INSTRUCTION_CHARS = 4000

/** Inline Assistant 单次生成最大输出 token。 */
export const INLINE_ASSIST_MAX_OUTPUT_TOKENS = 4096

/** Inline Assistant 一次生成的默认超时（毫秒）。 */
export const INLINE_ASSIST_TIMEOUT_MS = 90_000

/** 目标选区（必须逐字进入 prompt、绝不截断）的字节预算上下限。 */
export const INLINE_ASSIST_TARGET_MIN_BYTES = 32 * 1024
export const INLINE_ASSIST_TARGET_MAX_BYTES = 96 * 1024

/** 拿不到模型上下文窗口时使用的保守预算。 */
export const INLINE_ASSIST_DEFAULT_BUDGET_BYTES = 64 * 1024

/** 选区前后上下文窗口：每侧最多行数与字节数。 */
export const INLINE_ASSIST_CONTEXT_MAX_LINES = 40
export const INLINE_ASSIST_CONTEXT_MAX_BYTES = 8 * 1024

/** Inline Assistant 请求（客户端在触发时抓取的编辑器快照）。 */
export interface FilesInlineAssistRequest {
  /** 用户自然语言指令（服务端再 trim/限长）。 */
  readonly instruction: string
  /** 编辑器当前全文（LF）；用于定位选区与窗口化上下文。 */
  readonly document: string
  /** 当前选区（UTF-16 偏移；空选区已由客户端扩成当前行）。 */
  readonly selection: { readonly from: number; readonly to: number }
  /** 当前文件语言 id（可选）。 */
  readonly languageId?: string
}

/** Inline Assistant 使用的模型路由（成功时回传，便于界面解释来源）。 */
export interface FilesInlineAssistRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string | undefined
}

/** Inline Assistant 失败/降级码。 */
export type FilesInlineAssistCode =
  | 'no-model'
  | 'disabled'
  | 'no-route'
  | 'empty-output'
  | 'too-large'
  | 'canceled'
  | 'timeout'
  | 'provider-error'
  | 'truncated-output'
  | 'invalid-input'

/** Inline Assistant 生成结果；失败不抛到 Remote 层（路径/参数校验除外）。 */
export interface FilesInlineAssistResult {
  readonly ok: boolean
  /** 仅成功：替换选区（from..to）的文本。 */
  readonly replacement?: string
  readonly route?: FilesInlineAssistRoute
  readonly routeSource?: 'configured' | 'session' | 'default'
  readonly code?: FilesInlineAssistCode
  /** 可直接展示的一句话（英文兜底；界面按 code 本地化）。 */
  readonly message?: string
  /** 供诊断/界面展示的原始错误（已限长）。 */
  readonly detail?: string
}

/** Inline Assistant 可用性（工具栏据此禁用/提示）。 */
export interface FilesInlineAssistStatus {
  readonly enabled: boolean
  /** host 是否挂载了 ctx.llm。 */
  readonly available: boolean
}

// ─────────────────────────────── 线上类型 ───────────────────────────────

/** 写入结果。 */
export interface FilesWriteResult {
  /** 写完之后的**新**版本令牌；客户端拿它当下一轮的期望值。 */
  readonly version: string
  /** 是新建还是覆盖。 */
  readonly operation: 'create' | 'update'
  /** 落盘字节数（已含 EOL 还原）。 */
  readonly bytes: number
  /** 实际使用的行尾，供编辑器状态栏显示。 */
  readonly eol: FilesEol
}

// ─────────────────────────── 本地历史（Local History） ───────────────────────────

/**
 * 本地历史保留上限 —— host 与测试共用这里的常量。
 *
 * - 单文件最多 {@link HISTORY_MAX_ENTRIES_PER_FILE} 条（按时间从旧到新裁剪）；
 * - 单条快照最多 {@link HISTORY_MAX_SNAPSHOT_BYTES} 字节（超大的旧文件跳过）；
 * - 单个工作区最多 {@link HISTORY_MAX_WORKSPACE_BYTES} 字节 /
 *   {@link HISTORY_MAX_WORKSPACE_ENTRIES} 条（跨文件按时间裁剪）。
 *
 * 这些是"本地便利"而非备份：体积上限故意远小于编辑器可打开的 5 MiB 文件，
 * 避免把整个 IDE 数据目录拖成第二份工作区副本。
 */
export const HISTORY_MAX_ENTRIES_PER_FILE = 30
/** 单条快照上限（512 KiB）。超过的旧版本在保存时静默跳过。 */
export const HISTORY_MAX_SNAPSHOT_BYTES = 512 * 1024
/** 单个工作区历史总量上限（20 MiB）。 */
export const HISTORY_MAX_WORKSPACE_BYTES = 20 * 1024 * 1024
/** 单个工作区历史总条数上限（防止小文件无限积累）。 */
export const HISTORY_MAX_WORKSPACE_ENTRIES = 400

/**
 * 这条旧版本是在什么动作之前记录的。
 *
 * - `save`：普通保存（编辑器/API）覆盖前留下的旧版本；
 * - `before-restore`：从本地历史恢复前，先把当时磁盘上的版本备份下来。
 */
export type FilesHistoryReason = 'save' | 'before-restore'

/**
 * 一条本地历史摘要（不含正文，列表接口返回）。
 *
 * 正文存放在同目录的 `.content` 文件里；元数据保存路径、来源工作区、时间、
 * 字节数、SHA-256 与原因，用于列表展示、校验与按工作区/路径隔离。
 */
export interface FilesHistoryEntry {
  /** 历史快照 id（只由服务端生成；仅用于本工作区、本路径）。 */
  readonly id: string
  /** 工作区相对路径（`/` 分隔，已归一化）。 */
  readonly path: string
  /** 记录时刻（ISO 8601）。 */
  readonly recordedAt: string
  /** 快照正文的 UTF-8 字节数（LF 归一后）。 */
  readonly bytes: number
  /** 快照正文的 SHA-256（小写十六进制）。 */
  readonly sha256: string
  /** 记录原因。 */
  readonly reason: FilesHistoryReason
  /** 来源工作区（宿主规范化后的绝对根路径）。 */
  readonly workspaceRoot: string
}

/** 一个文件的本地历史列表（按时间从新到旧）。 */
export interface FilesHistoryList {
  /** 归一化后的相对路径。 */
  readonly path: string
  readonly entries: readonly FilesHistoryEntry[]
}

/** 一条历史快照的完整内容（读取接口 / 预览用）。 */
export interface FilesHistorySnapshot extends FilesHistoryEntry {
  /** 快照正文（LF）。 */
  readonly content: string
}

/** 恢复历史版本的结果。 */
export interface FilesHistoryRestoreResult extends FilesWriteResult {
  /** 被恢复到磁盘的快照 id。 */
  readonly snapshotId: string
}

/** 行尾风格。 */
export type FilesEol = 'lf' | 'crlf'

/** 新建/重命名/建目录的结果。 */
export interface FilesOpResult {
  /** 相对工作区根的路径。 */
  readonly path: string
}

/** 批量删除里失败的那一条。 */
export interface FilesRemoveFailure {
  readonly path: string
  readonly code: string
  readonly message: string
}

/** 批量删除结果：能删的都删了，删不掉的逐条报回来。 */
export interface FilesRemoveResult {
  readonly removed: readonly string[]
  readonly failed: readonly FilesRemoveFailure[]
}

/** 目录项（比宿主 `list` 多带一个"是不是软链接"）。 */
export interface FilesEntry {
  readonly name: string
  readonly type: 'file' | 'directory' | 'other'
  readonly size?: number
}

/** 一次列目录的结果。 */
export interface FilesListing {
  /** 相对工作区根的目录路径（工作区根是空串）。 */
  readonly path: string
  /** 工作区根的绝对路径 —— 客户端拿它拼面包屑和"在终端打开"。 */
  readonly root: string
  readonly entries: readonly FilesEntry[]
  readonly truncated: boolean
}

/**
 * 路径分段规则 —— host 与 client **共用同一个实现**。
 *
 * 不共用的话两边对"什么算非法路径"的判断迟早分叉，而分叉的后果是
 * host 拒绝、client 以为成功（或者反过来）。
 *
 * @param path - 相对工作区根的路径（`''` = 工作区根）。
 * @returns 去掉空段之后的分段；`null` 表示非法。
 */
export function splitRelativePath(path: string): string[] | null {
  if (path === '' || path === '.') return []
  // 绝对路径一律拒绝：工作区内的相对路径才是我们的契约。
  if (path.startsWith('/') || path.startsWith('\\')) return null
  // Windows 盘符。
  if (/^[A-Za-z]:/.test(path)) return null
  const parts = path.split(/[/\\]/)
  const out: string[] = []
  for (const part of parts) {
    if (part === '') continue // `a//b` 容忍
    if (part === '.') continue
    if (part === '..') return null // 逃逸尝试：直接拒，不规范化
    if (part.includes('\0')) return null
    out.push(part)
  }
  return out
}

/**
 * 把分段拼回相对路径。
 * @param parts - 分段。
 * @returns 以 `/` 连接的相对路径（空数组 → `''`）。
 */
export function joinRelativePath(parts: readonly string[]): string {
  return parts.join('/')
}

/**
 * 取父目录 + 末段。
 * @param path - 相对路径。
 * @returns 父路径与末段；根路径返回 `null`。
 */
export function splitParent(path: string): { parent: string; base: string } | null {
  const parts = splitRelativePath(path)
  if (parts === null || parts.length === 0) return null
  const base = parts[parts.length - 1] as string
  return { parent: joinRelativePath(parts.slice(0, -1)), base }
}

/**
 * 取路径末段（页签标题、树节点标签用）。
 * @param path - 相对路径。
 * @returns 末段；根路径返回工作区目录名由调用方补。
 */
export function baseName(path: string): string {
  const parts = splitRelativePath(path)
  if (parts === null || parts.length === 0) return ''
  return parts[parts.length - 1] as string
}

/** 目录名（面包屑）。 */
export function dirName(path: string): string {
  const parts = splitRelativePath(path)
  if (parts === null || parts.length <= 1) return ''
  return joinRelativePath(parts.slice(0, -1))
}

/**
 * 把任意行尾归一成 LF。
 *
 * ## 为什么这件事必须在**进入文档状态之前**做完
 *
 * 编辑器的文档模型只有 LF：CodeMirror 的 `Text` 按行存，`doc.toString()` 一律用
 * `\n` 拼回来 —— 也就是 `'a\r\nb'` 进去、`'a\nb'` 出来（实测 35 → 32 个字符）。
 *
 * 而宿主的 `read` 是按 `\n` 切行、`\r` 原样留在行尾的（Windows 上 `core.autocrlf`
 * 检出即 CRLF），所以**不归一**的话，文档状态里是 CRLF、编辑器里是 LF，两边
 * 永远对不上：
 *
 *   · `CodeEditor` 的"外部文本变更"同步会以为内容变了 → 全文 dispatch；
 *   · 这次 dispatch 在 CodeMirror 眼里就是 `docChanged`（它只看 changes 是否为空）
 *     → 被当成**用户改动** → 预览页签立刻被固定、`dirty` 变 true。
 *
 * 用户看到的就是"单击另一个文件不替换预览、反而多一个页签，而且刚打开就显示
 * 未保存"。所以 LF 是文档状态的**唯一**行尾，落盘时由 `applyEol` 按磁盘原来的
 * 风格还原。
 *
 * @param text - 任意行尾的文本（CRLF / CR / LF 混着也行）。
 * @returns 一律 LF 的文本。
 */
export function normalizeEol(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/**
 * 两段文本**除行尾之外**是否一致。
 *
 * 编辑器拿到的文本和文档状态里的文本只可能差在行尾（见 {@link normalizeEol}）——
 * 那种差异对用户不可见，**不能**算作一次改动。
 *
 * @param a - 文本。
 * @param b - 文本。
 * @returns 一致（忽略行尾风格）时为 `true`。
 */
export function sameTextIgnoringEol(a: string, b: string): boolean {
  return a === b || normalizeEol(a) === normalizeEol(b)
}

/**
 * 按扩展名猜一个 MIME —— 只用于 `GET /devtools-files/file` 的响应头。
 *
 * 故意短：这是一张**显示用**的表，不是权威判定。认不出来一律
 * `application/octet-stream`（浏览器会下载而不是内联渲染，最安全）。
 *
 * @param name - 文件名（或任意路径，只看扩展名）。
 * @returns MIME 字符串。
 */
export function mimeOf(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot === -1) return 'application/octet-stream'
  const ext = name.slice(dot + 1).toLowerCase()
  return MIME_TABLE[ext] ?? 'application/octet-stream'
}

/** 扩展名 → MIME。只列我们真的会在预览里用到的那批。 */
const MIME_TABLE: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  xml: 'text/xml; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  yaml: 'text/yaml; charset=utf-8',
  yml: 'text/yaml; charset=utf-8',
  toml: 'text/plain; charset=utf-8',
  wasm: 'application/wasm',
  zip: 'application/zip',
}

/**
 * 是不是"能直接内联渲染"的图片/媒体。
 *
 * SVG 例外：它是**可执行**的 XML，必须走沙箱响应头，所以单独判。
 *
 * @param name - 文件名。
 * @returns 可直接内联时的 `true`。
 */
export function isInlineMedia(name: string): boolean {
  const mime = mimeOf(name)
  return (
    mime.startsWith('image/') ||
    mime.startsWith('video/') ||
    mime.startsWith('audio/') ||
    mime === 'application/pdf'
  )
}

/**
 * 是不是 HTML 家族（预览要开沙箱 iframe）。
 * @param name - 文件名。
 * @returns 是 HTML 时为 `true`。
 */
export function isHtml(name: string): boolean {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  return ext === 'html' || ext === 'htm'
}

/**
 * 是不是 Markdown。
 * @param name - 文件名。
 * @returns 是 Markdown 时为 `true`。
 */
export function isMarkdown(name: string): boolean {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  return ext === 'md' || ext === 'markdown' || ext === 'mdx'
}

/**
 * 是不是 Mermaid 图。
 * @param name - 文件名。
 * @returns 是 Mermaid 时为 `true`。
 */
export function isMermaid(name: string): boolean {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  return ext === 'mmd' || ext === 'mermaid'
}

/**
 * 是不是 JSONL / NDJSON（一行一个 JSON —— DSH 的轨迹日志就是这个格式）。
 * @param name - 文件名。
 * @returns 是 JSONL 时为 `true`。
 */
export function isJsonl(name: string): boolean {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  return ext === 'jsonl' || ext === 'ndjson'
}

/**
 * 预览类型 —— 本插件会**特殊渲染**的全部类型，别的都是纯文本。
 *
 * ## 为什么只有这几种（用户要求："可以预览哪些文件最好不要脱离官方太远"）
 *
 * 判据是**官方自己已经会渲染的格式**才给特殊预览：
 *
 * | 类型 | 依据 |
 * |---|---|
 * | `markdown` | 对话区本来就在渲染 markdown |
 * | `mermaid` | 对话区本来就在渲染 mermaid 代码块 |
 * | `jsonl` | 对话区本来就在渲染 JSONL 卡片（轨迹就是） |
 * | `html` | 沙箱 iframe 预览，官方预览 HTML 附件也是这个做法 |
 * | `media` | 图片 / 音视频 / PDF —— 交给浏览器原生能力，不自己造轮子 |
 * | `sheet` | `.xlsx` / `.xlsm` —— **浏览器里解析成表格**，和官方 Excel 预览同一条路（见 `client/view/SheetPreview.tsx`） |
 * | `office` | Word / PowerPoint —— 平台转成 PDF 后交给浏览器原生阅读器（见 `client/view/OfficePreview.tsx`） |
 * | `text` | **兜底**：纯文本编辑器 |
 *
 * ★ `sheet` 和 `office` 必须分开：这两类的官方做法**不一样**。
 *
 *   官方 `@deepseek-ai/dsh-client-ui-sidebar-documentpreview` 对表格是在浏览器里
 *   解析（`xlsx` / `exceljs` / FortuneSheet），**不调用** Office 转换服务；只有
 *   Word / PowerPoint 才转 PDF。第一版把 `.xlsx` 也丢给转换器，用户打开 6.7 KB
 *   的清单看到的是一张 54% 的"纸"，于是有了这条要求：
 *
 *   > "excel 格式的打开预览不支持，官方不是这样的，修复。还是 ppt 官方应该也是支持的，
 *   >  你都要按官方的来兼容。"
 *
 *   所以判定必须在这个入口就分开，而不是等到渲染器里再猜。
 *
 * 反过来，这里**刻意不**加"某某框架的某某文件"这类花哨预览：
 * 官方以后支持了新格式，我们的行为最多是"少一个花哨预览"，绝不会两套渲染器
 * 抢同一块地方。所以判定只有 {@link previewKindOf} 这一个入口。
 */
export type PreviewKind = 'markdown' | 'mermaid' | 'jsonl' | 'html' | 'media' | 'sheet' | 'office' | 'text'

/**
 * 取一个文件的预览类型。
 *
 * ⚠️ 判定顺序有意义：HTML 必须先于 media 判（`.svg` 是可执行 XML，走沙箱那条路）。
 *
 * @param name - 文件名（或路径，只看最后一段的扩展名）。
 * @returns 预览类型；不认识的类型一律 `'text'`。
 */
export function previewKindOf(name: string): PreviewKind {
  if (isHtml(name)) return 'html'
  if (isInlineMedia(name)) return 'media'
  // 表格排在这里：`.xlsx` 不是 media（不归 `isInlineMedia`），也不该落到 `text`
  // —— 落到 `text` 就会去读字节、读不出来再变成「二进制文件 + 下载」。
  if (isSpreadsheet(name)) return 'sheet'
  // Office 排在这里：`.docx` 不是 media，同样不该落到 `text`。
  if (isOfficeDocument(name)) return 'office'
  if (isMarkdown(name)) return 'markdown'
  if (isMermaid(name)) return 'mermaid'
  if (isJsonl(name)) return 'jsonl'
  return 'text'
}

/**
 * 走"浏览器里解析成表格"的后缀（官方 Excel 预览的同一条路）。
 *
 * 只有 OOXML 表格：`.xlsx`（普通工作簿）与 `.xlsm`（带宏的工作簿，包结构相同，
 * 宏内容不解析、不执行）。`.csv` / `.tsv` **不在这里** —— 它们是文本，本插件
 * 继续用编辑器打开（官方默认给表格，但也可以在表格/文本之间切；我们只提供文本，
 * 少一个花哨视图，不会抢编辑功能）。
 */
export const SHEET_EXTENSIONS: readonly string[] = ['xlsx', 'xlsm']

/**
 * 是不是浏览器里能直接解析的表格（只看后缀）。
 *
 * @param name - 文件名或路径。
 * @returns 是表格时为 `true`。
 */
export function isSpreadsheet(name: string): boolean {
  const dot = name.lastIndexOf('.')
  if (dot === -1) return false
  return SHEET_EXTENSIONS.includes(name.slice(dot + 1).toLowerCase())
}

/**
 * 平台能**转成 PDF** 的 Office 后缀（Word / PowerPoint / 老式 Excel）。
 *
 * 判据不是"我们会不会渲染"，而是**宿主能不能转**：这几个后缀由
 * `dsh-office-to-pdf` + `libreoffice-kit` 在本机用 LibreOffice 转 PDF
 * （见 `client/view/platform.ts`）。所以这张表要和平台注册的扩展名对齐 ——
 * 多写一个只会得到一个"没有可用预览"的空页签。
 *
 * ★ `.xlsx` / `.xlsm` **不在**这里：它们走 {@link isSpreadsheet} 那条"浏览器解析"
 *   的路。留在表里会让表格又变回一张 PDF 纸（就是用户实拍否掉的那个效果）。
 *
 * ★ `.xls`（BIFF 二进制）留在这里是有意的：官方用 SheetJS 解析它，而 BIFF
 *   需要一个完整解析库；本插件不引第三方库，所以退一步用宿主转换 —— 至少能看。
 */
export const OFFICE_EXTENSIONS: readonly string[] = ['doc', 'docx', 'ppt', 'pptx', 'xls']

/**
 * 是不是平台能转成 PDF 的 Office 文档（只看后缀）。
 *
 * @param name - 文件名或路径。
 * @returns 是 Office 文档时为 `true`。
 */
export function isOfficeDocument(name: string): boolean {
  const dot = name.lastIndexOf('.')
  if (dot === -1) return false
  return OFFICE_EXTENSIONS.includes(name.slice(dot + 1).toLowerCase())
}

/**
 * 是不是"打开就该进编辑器"的文本（按扩展名粗判）。
 *
 * 真正的判定权在宿主：`workspaceFiles.read` 对非 UTF-8 会报 `not-text`。
 * 这里只是用来决定"先试编辑器还是先试预览"，判错了也不影响正确性。
 *
 * @param name - 文件名。
 * @returns 认为是文本时为 `true`。
 */
export function looksTextual(name: string): boolean {
  const dot = name.lastIndexOf('.')
  if (dot === -1) return true // 无扩展名（Dockerfile、Makefile、LICENSE）当文本
  const ext = name.slice(dot + 1).toLowerCase()
  return TEXT_EXTENSIONS.has(ext)
}

/** 当文本处理的扩展名。 */
const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'mdx', 'json', 'jsonc', 'json5', 'jsonl', 'ndjson', 'yaml', 'yml',
  'toml', 'ini', 'cfg', 'conf', 'env', 'properties', 'lock', 'log', 'csv', 'tsv',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'mts', 'vue', 'svelte', 'astro',
  'css', 'scss', 'sass', 'less', 'styl', 'html', 'htm', 'xml', 'svg', 'xhtml', 'vue',
  'py', 'pyi', 'rb', 'php', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'swift', 'c', 'h',
  'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs', 'm', 'mm', 'lua', 'pl', 'pm', 'r', 'jl', 'dart',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'sql', 'graphql', 'gql', 'proto',
  'dockerfile', 'makefile', 'cmake', 'gradle', 'gitignore', 'gitattributes', 'editorconfig',
  'diff', 'patch', 'rego', 'tf', 'tfvars', 'hcl', 'nix', 'zig', 'nim', 'ex', 'exs', 'erl',
  'hrl', 'clj', 'cljs', 'edn', 'hs', 'ml', 'mli', 'fs', 'fsx', 'vb', 'asm', 's', 'wat',
])

/**
 * 归一化一个 `list` 帧 —— host 与 client 共用，避免两边对"目录项"的理解分叉。
 *
 * @param entries - 宿主 `list` 的原始项。
 * @param truncated - 宿主是否截断过。
 * @param path - 被列的目录（相对路径）。
 * @param root - 工作区根绝对路径。
 * @returns 客户端树的输入。
 */
export function normalizeListing(
  entries: readonly { name: string; type: string; size?: number }[],
  truncated: boolean,
  path: string,
  root: string,
): FilesListing {
  return {
    path,
    root,
    truncated,
    entries: entries.map((entry) => {
      const type: FilesEntry['type'] =
        entry.type === 'file' ? 'file' : entry.type === 'directory' ? 'directory' : 'other'
      return entry.size === undefined ? { name: entry.name, type } : { name: entry.name, type, size: entry.size }
    }),
  }
}

// ─────────────────────────── 名字规则（跨平台可移植） ───────────────────────────

/**
 * Windows 保留设备名（**取第一个点之前的段**）。
 *
 * `CON.txt` 在 Windows 上同样打不开 —— 保留名比较的是"主名"，不是整个文件名。
 */
const RESERVED_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  ...Array.from({ length: 9 }, (_, index) => `com${String(index + 1)}`),
  ...Array.from({ length: 9 }, (_, index) => `lpt${String(index + 1)}`),
])

/** Windows 文件名里的非法字符。 */
const ILLEGAL_CHARS = /[<>:"|?*]/

/**
 * 校验一个**条目名**（不是路径）能不能用。
 *
 * ## 为什么在一台 macOS 上也要按 Windows 的规则拦
 *
 * 这些名字在 macOS/Linux 上都能建出来，但一旦提交、同步、或者被 Windows 同事
 * 拉下去，那个文件就**再也签不出来**（git 会直接报错），而且问题出现在别人机器上、
 * 跟"我刚才做了什么"隔了好几天。所以这里**故意比本机操作系统严**：
 * 拦住一个 0.1 秒后就能改名的操作，换掉一次别人半天查不出来的故障。
 *
 * 顺带把几个"两个系统都会坑"的形状一起拦掉：结尾的点和空格（Windows 会悄悄
 * 去掉，于是 `a.` 和 `a` 变成同一个文件）、控制字符、以及 `.` / `..`。
 *
 * @param name - 条目名（单段，不含分隔符）。
 * @returns 不能用时的原因；能用时为 `null`。
 */
export function nameProblem(name: string): string | null {
  if (name === '') return '名字不能为空'
  if (name === '.' || name === '..') return `名字不能是 ${name}`
  if (name.includes('/') || name.includes('\\')) return '名字里不能有路径分隔符'
  // 控制字符：用 `for...of` 迭代**码点**，不用下标（下标会拆坏 astral 字符）。
  for (const character of name) {
    const code = character.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return '名字里不能有控制字符'
  }
  if (ILLEGAL_CHARS.test(name)) return '名字里不能有 < > : " | ? *'
  if (name.endsWith('.') || name.endsWith(' ')) return '名字不能以点或空格结尾'
  const stem = name.split('.')[0]?.toLowerCase() ?? ''
  if (RESERVED_NAMES.has(stem)) return `${stem.toUpperCase()} 是系统保留名，换个名字`
  return null
}

/**
 * 校验一个**相对路径**里每一段的名字。
 *
 * @param relativePath - 工作区相对路径。
 * @returns 不能用时的原因；能用时为 `null`。
 */
export function pathNameProblem(relativePath: string): string | null {
  for (const part of relativePath.split('/')) {
    const problem = nameProblem(part)
    if (problem !== null) return problem
  }
  return null
}

// ─────────────────────────── 符号形状（附 A） ───────────────────────────

// ⚠️ `/devtools-files/symbols` 路由与 `SymbolsPayload` 已随 Rust 扫描器退役删除
//    （ADR-0001，B1b）。这两个类型保留：客户端「同文件 Lezer 兜底」与 jdtls
//    的跳转结果都用同一套形状（`symbol-score.ts` 的打分也读它）。

/**
 * 符号种类。
 *
 * 值的名字跟旧 Rust 扫描器对齐：`ctor` 不是 `constructor`，因为符号索引曾是
 * 跨语言数据，越短越不容易在序列化层分叉（本地兜底与 jdtls 沿用同一套名字）。
 */
export type SymbolKind =
  | 'class'
  | 'interface'
  | 'enum'
  | 'record'
  | 'annotation'
  | 'method'
  | 'ctor'
  | 'field'

/**
 * 一条声明符号。
 *
 * `container` 在同文件 Lezer 兜底里是外层类型链（`UserService.Inner`），
 * jdtls 给的是全限定名 —— 打分只做后缀匹配，所以两种形状都能用
 * （见 `client/editor/symbol-score.ts`）。
 */
export interface SymbolHit {
  readonly kind: SymbolKind
  readonly name: string
  readonly container: string
  /** 工作区相对路径（`/` 分隔，不带 `./`）。 */
  readonly file: string
  /** 声明行（1-based）。 */
  readonly line: number
  /** 参数类型文本，压重载用。 */
  readonly params?: readonly string[]
}

// ─────────────────────────── 附 B：全文查找 ───────────────────────────

/**
 * `GET /devtools-files/search` 的路径。宿主在这里注册，客户端用
 * `searchUrl()` 拼请求。
 *
 * ## 为什么又开一条裸 HTTP 路由
 *
 * 「在文件中查找」（IDEA 的 Ctrl+Shift+F）必须**扫内容**。宿主自带的
 * `workspaceFiles.search` 只匹配**名字/路径**（内部跑 `rg --files`），
 * 匹配不到正文 —— 所以这条能力只能由本插件自己提供。
 *
 * 同理不能做成 Remote 方法：结果是可能几十 KB 的 JSON，而 Remote 面已经
 * 有两层校验；这条路由是**只读**的，和 `/file` 一样走裸 HTTP 更直接。
 *
 * 围栏与 `/file` 完全相同（回环 Host + 工作区 contain），见 `routes.ts`。
 */
export const SEARCH_ROUTE = '/devtools-files/search'

/** 一次全文查找最多返回多少条命中（客户端可以传更小的 `limit`）。 */
export const SEARCH_MAX_HITS = 200

/** 单条命中。 */
export interface FilesSearchHit {
  /** 工作区相对路径（`/` 分隔）。 */
  readonly path: string
  /** 行号（1-based）。 */
  readonly line: number
  /** 列号（1-based）。 */
  readonly column: number
  /** 该行去掉首尾空白后的文本（已截断到 {@link SEARCH_PREVIEW_MAX}）。 */
  readonly preview: string
}

/** 预览行最多保留多少个字符。 */
export const SEARCH_PREVIEW_MAX = 240

/** `GET /devtools-files/search` 的响应。 */
export interface FilesSearchPayload {
  readonly matches: readonly FilesSearchHit[]
  /**
   * 结果被截断（命中数到上限）。客户端据此在状态行提示"只显示前 N 条"。
   */
  readonly truncated: boolean
  /**
   * 扫描是否**完整**跑完（时限内把工作区走完了）。
   *
   * `false` 且 `truncated === false` 表示"扫了一部分就到时限"——结果可能缺，
   * 这是有意的降级：宁可给部分结果，也不要让搜索框卡十秒。
   */
  readonly complete: boolean
  /** 实际扫过（读过内容）的文件数。 */
  readonly scanned: number
}

// ─────────────────────────── 附 C：声明索引 ───────────────────────────

/**
 * `GET /devtools-files/declarations` 的路径 —— 类搜索的 L2 数据源
 * （方案 §5.2：宿主扫描工作区，按语言规则抽出类型声明）。
 *
 * 为什么需要它：文件名只能覆盖「一个文件一个主类型」的 Java 家族；Python 的
 * `class OrderService`、TypeScript 的 `interface Order` / `type OrderId` 光看
 * 文件名搜不到，而「Classes」是高频入口，不能每敲一个字就全量扫磁盘。
 *
 * 只读；围栏（回环 Host）与过滤（工作区 contain、未知会话 404）和
 * `/devtools-files/search` 完全一致。索引由宿主按工作区常驻（后台构建），
 * 请求只读快照，见 {@link DeclarationsPayload} 的 `version` / `phase`。
 */
export const DECLARATIONS_ROUTE = '/devtools-files/declarations'

/** 一条类型声明。 */
export interface DeclarationHit {
  /** 声明名（源码里的标识符，不含泛型参数）。 */
  readonly name: string
  /** 声明种类；取值来自 shared 语言规则表（`class` / `interface` / `enum` …）。 */
  readonly kind: DeclarationKind
  /** 工作区相对路径（`/` 分隔，不带 `./`）。 */
  readonly path: string
  /** 声明所在行号（1-based，可用来跳转定位）。 */
  readonly line: number
  /**
   * 语言标识 = 文件扩展名去掉点、小写（`java` / `py` / `ts` …）。
   *
   * 刻意**不**另建一张「扩展名 → 语言名」的表：按方案 §4.6，语言知识的唯一
   * 落点是 shared 的 `DECLARATION_RULES`，这里再维护一份必然会漂。
   */
  readonly language: string
  /** 嵌套类型的外层名字（花括号语言尽力而为，顶层声明没有这个字段）。 */
  readonly container?: string
}

/** 声明索引的构建阶段（宿主侧按工作区常驻，见 `search/declaration-index.ts`）。 */
export type DeclarationsPhase = 'cold' | 'building' | 'warm'

/** `GET /devtools-files/declarations` 的响应。 */
export interface DeclarationsPayload {
  /** 抽到的声明；顺序是遍历顺序（浅层优先），客户端自己排序。 */
  readonly declarations: readonly DeclarationHit[]
  /**
   * 条数到上限被截断。客户端据此在状态行提示「索引不完整」，
   * **不是**错误 —— 截断的结果仍然可用。
   */
  readonly truncated: boolean
  /**
   * 这一轮构建是否走完了整棵树。
   *
   * `false` 且 `truncated === false` 表示「还在建」：结果是**部分快照**，
   * 这是有意的降级 —— 宁可先给已建好的一部分，也不要让弹窗等着。
   */
  readonly complete: boolean
  /** 实际扫过（读过内容）的文件数。 */
  readonly scanned: number
  /**
   * 快照版本；每次内容推进 +1。
   *
   * 旧宿主没有这个字段，所以是可选的：客户端拿不到就退回"全量重拉"。
   */
  readonly version?: number
  /** 构建阶段。旧宿主没有（按 `complete` 推断）。 */
  readonly phase?: DeclarationsPhase
  /** `phase === 'building'` 的简写，给"只想知道要不要再等"的调用方。 */
  readonly building?: boolean
  /** 每种语言各多少条（`java` / `py` / `ts` …）。旧宿主没有。 */
  readonly byLanguage?: Readonly<Record<string, number>>
}

/**
 * `since` 命中当前版本时的响应体：**没有 `declarations`**。
 *
 * 语义是"你手里的那份还是最新的"，客户端据此不重渲染。进度字段仍然带着 ——
 * 客户端要靠 `phase` 知道从 `building` 变成了 `warm`。
 */
export interface DeclarationsUnchangedPayload {
  readonly version: number
  readonly phase: DeclarationsPhase
  readonly building: boolean
  readonly truncated: boolean
  readonly complete: boolean
  readonly scanned: number
  readonly byLanguage: Readonly<Record<string, number>>
}

/** 声明索引路由的两种响应（全量 / 版本未变）。 */
export type DeclarationsResponse = DeclarationsPayload | DeclarationsUnchangedPayload
