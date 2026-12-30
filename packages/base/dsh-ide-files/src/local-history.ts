/**
 * **本地历史（Local History）** 的持久化存储。
 *
 * ## 存在哪里
 *
 * `<IDE 数据根>/local-history/v1/workspaces/<工作区哈希>/files/<路径哈希>/`
 *
 * IDE 数据根来自 shared 的 `defaultIdeHomeDir()`（`DSH_IDE_HOME` 可覆盖；默认
 * `~/.dsh/dshIDE`），**不写旧目录**。工作区哈希取 `FsTarget.targetKey`（宿主
 * 规范化后的真实身份），路径哈希取归一化后的相对路径。两级都用 SHA-256：
 * 用户给的路径、工作区根都不直接进入目录名，所以不存在路径拼接穿越的机会；
 * 同一工作区的不同会话共享历史，不同工作区彼此隔离。
 *
 * 每个快照拆成两个文件：
 *
 * - `<id>.json` —— 元数据（时间、来源工作区、相对路径、原因、大小、SHA-256）；
 * - `<id>.content` —— LF 归一后的正文（UTF-8）。
 *
 * 两个文件都是"同目录临时文件 + rename"原子发布：先写 `.content`，再写
 * `.json`；列表只认 `.json`，所以读者不会看到只有元数据、没有正文的半成品。
 * 元数据损坏时列表跳过它，按 id 直接读取/恢复则报可读的损坏错误。
 *
 * ## 裁剪
 *
 * 单文件保留最近 {@link HISTORY_MAX_ENTRIES_PER_FILE} 条；单个工作区保留最近
 * {@link HISTORY_MAX_WORKSPACE_ENTRIES} 条且总量不超过
 * {@link HISTORY_MAX_WORKSPACE_BYTES}。写入、裁剪按 store 实例串行化，避免
 * 并发保存互相删掉刚写下的条目。超过单条上限、含 NUL 的二进制旧内容、
 * 或后端读不出的旧内容都**跳过**，不影响保存本身。
 *
 * 写历史失败由调用方（`service.ts`）吞掉：本地历史是附加便利，永远不能改变
 * 保存成功 / 失败的语义。
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defaultIdeHomeDir } from '@zhangzhian/dsh-ide-shared/ide-home'
import {
  HISTORY_MAX_ENTRIES_PER_FILE,
  HISTORY_MAX_SNAPSHOT_BYTES,
  HISTORY_MAX_WORKSPACE_BYTES,
  HISTORY_MAX_WORKSPACE_ENTRIES,
  joinRelativePath,
  normalizeEol,
  splitRelativePath,
  type FilesHistoryEntry,
  type FilesHistoryReason,
  type FilesHistorySnapshot,
} from './contract.js'

/** 存储层失败码；`service.ts` 会把它们翻译成同名 RemoteError。 */
export type HistoryStoreErrorCode = 'history-not-found' | 'history-corrupt'

/** 存储层可预期的失败（缺快照 / 过期 / 损坏）。 */
export class HistoryStoreError extends Error {
  /** `history-not-found` 或 `history-corrupt`。 */
  readonly code: HistoryStoreErrorCode

  /**
   * @param code - 失败码。
   * @param message - 人读消息。
   */
  constructor(code: HistoryStoreErrorCode, message: string) {
    super(message)
    this.name = 'HistoryStoreError'
    this.code = code
  }
}

/** 历史存储的可调参数（生产用默认值；单测可缩小上限）。 */
export interface LocalHistoryOptions {
  /** IDE 数据根；缺省 `defaultIdeHomeDir()`（每次操作现取，支持 `DSH_IDE_HOME`）。 */
  readonly ideHome?: () => string
  /** 当前时间（毫秒）；缺省 `Date.now`。 */
  readonly now?: () => number
  readonly maxEntriesPerFile?: number
  readonly maxSnapshotBytes?: number
  readonly maxWorkspaceBytes?: number
  readonly maxWorkspaceEntries?: number
}

/** 定位一个工作区里的相对路径。 */
export interface HistoryLocation {
  /** 工作区的规范身份（`FsTarget.targetKey`），用于目录隔离。 */
  readonly workspaceKey: string
  /** 相对路径（`/` 分隔，不能是根、不能含 `..`）。 */
  readonly path: string
}

/** 记录一条快照的输入。 */
export interface HistoryRecordInput extends HistoryLocation {
  /** 来源工作区的可读绝对根（写进元数据，供审计/展示）。 */
  readonly workspaceRoot: string
  /** 旧版本的完整正文（任意行尾；存储前归一成 LF）。 */
  readonly text: string
  /** 记录原因。 */
  readonly reason: FilesHistoryReason
}

/** 读取一条快照的输入。 */
export interface HistoryReadInput extends HistoryLocation {
  /** 快照 id。 */
  readonly historyId: string
}

/** 磁盘元数据形状（版本号用于以后兼容迁移）。 */
interface HistoryMetaFile {
  readonly v: 1
  readonly id: string
  readonly path: string
  readonly workspaceRoot: string
  readonly recordedAt: string
  readonly bytes: number
  readonly sha256: string
  readonly reason: FilesHistoryReason
}

/** 快照 id：只允许安全字符，不能是 `.`/`..` 或包含路径分隔符。 */
const HISTORY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/

/** SHA-256（小写十六进制，UTF-8 输入）。 */
function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** 取错误码（不依赖跨模块的 Error 类）。 */
function errorCodeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return ''
}

/** 错误是否表示"文件/目录不存在"。 */
function isMissing(error: unknown): boolean {
  return errorCodeOf(error) === 'ENOENT'
}

/** 人类可读的错误消息。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 归一化历史路径：只接受工作区内的非空相对路径（`/` 分隔）。
 *
 * @param path - 相对路径。
 * @returns 归一化路径（去掉空段 / `.`）。
 * @throws {Error} 非法路径（空、绝对、含 `..`）。
 */
export function normalizeHistoryPath(path: string): string {
  const parts = splitRelativePath(path)
  if (parts === null || parts.length === 0) {
    throw new Error(`非法的本地历史路径：${path}`)
  }
  return joinRelativePath(parts)
}

/** 元数据文件 → 对外摘要。 */
function entryOf(meta: HistoryMetaFile): FilesHistoryEntry {
  return {
    id: meta.id,
    path: meta.path,
    recordedAt: meta.recordedAt,
    bytes: meta.bytes,
    sha256: meta.sha256,
    reason: meta.reason,
    workspaceRoot: meta.workspaceRoot,
  }
}

/**
 * 校验一份元数据。
 *
 * @param raw - `JSON.parse` 后的值。
 * @param expectedId - 文件名里的 id。
 * @param expectedPath - 若给出，则要求 `path` 与之相等。
 * @returns 校验通过的元数据；格式不对时为 `undefined`。
 */
function validateMeta(raw: unknown, expectedId: string, expectedPath?: string): HistoryMetaFile | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  const reason = value.reason
  if (
    value.v !== 1 ||
    value.id !== expectedId ||
    !HISTORY_ID_PATTERN.test(expectedId) ||
    typeof value.path !== 'string' ||
    value.path === '' ||
    (expectedPath !== undefined && value.path !== expectedPath) ||
    typeof value.workspaceRoot !== 'string' ||
    value.workspaceRoot === '' ||
    typeof value.recordedAt !== 'string' ||
    Number.isNaN(Date.parse(value.recordedAt)) ||
    typeof value.bytes !== 'number' ||
    !Number.isInteger(value.bytes) ||
    value.bytes < 0 ||
    typeof value.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.sha256) ||
    (reason !== 'save' && reason !== 'before-restore')
  ) {
    return undefined
  }
  return {
    v: 1,
    id: value.id,
    path: value.path,
    workspaceRoot: value.workspaceRoot,
    recordedAt: value.recordedAt,
    bytes: value.bytes,
    sha256: value.sha256,
    reason,
  }
}

/** 同目录临时文件 + rename：进程崩溃也不会留下写了一半的目标文件。 */
async function atomicWrite(target: string, text: string): Promise<void> {
  const temporary = `${target}.tmp-${randomBytes(6).toString('hex')}`
  try {
    await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, target)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

/** 删掉一条快照的元数据与正文（都带 force，已缺失不算错误）。 */
async function removeEntryFiles(directory: string, id: string): Promise<void> {
  if (!HISTORY_ID_PATTERN.test(id)) return
  await Promise.all([
    rm(join(directory, `${id}.json`), { force: true }),
    rm(join(directory, `${id}.content`), { force: true }),
  ])
}

/** 取文件大小；不存在时为 `undefined`（其他IO错误视为 `undefined`，由后续操作报错）。 */
async function sizeOf(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).size
  } catch {
    return undefined
  }
}

/**
 * 本地历史存储。
 *
 * 无状态调用面 + 内部串行队列；每个插件实例建一个即可。若同一数据目录被多个
 * 插件实例同时写，单个文件的原子 rename 仍能避免半成品，裁剪竞争是尽力而为。
 */
export class LocalHistoryStore {
  private readonly ideHome: () => string
  private readonly now: () => number
  private readonly maxEntriesPerFile: number
  private readonly maxSnapshotBytes: number
  private readonly maxWorkspaceBytes: number
  private readonly maxWorkspaceEntries: number
  private queue: Promise<unknown> = Promise.resolve()

  /**
   * @param options - 可调上限 / 时钟 / 数据根（测试用）。
   */
  constructor(options: LocalHistoryOptions = {}) {
    this.ideHome = options.ideHome ?? (() => defaultIdeHomeDir())
    this.now = options.now ?? (() => Date.now())
    this.maxEntriesPerFile = options.maxEntriesPerFile ?? HISTORY_MAX_ENTRIES_PER_FILE
    this.maxSnapshotBytes = options.maxSnapshotBytes ?? HISTORY_MAX_SNAPSHOT_BYTES
    this.maxWorkspaceBytes = options.maxWorkspaceBytes ?? HISTORY_MAX_WORKSPACE_BYTES
    this.maxWorkspaceEntries = options.maxWorkspaceEntries ?? HISTORY_MAX_WORKSPACE_ENTRIES
  }

  /** 版本目录（以后换布局只改这里）。 */
  private rootDir(): string {
    return join(this.ideHome(), 'local-history', 'v1')
  }

  /** 单个工作区的目录。 */
  private workspaceDir(workspaceKey: string): string {
    return join(this.rootDir(), 'workspaces', sha256Hex(workspaceKey))
  }

  /** 单个文件的目录（工作区 + 归一化相对路径双哈希）。 */
  private fileDir(location: HistoryLocation): string {
    const path = normalizeHistoryPath(location.path)
    return join(this.workspaceDir(location.workspaceKey), 'files', sha256Hex(path))
  }

  /** 串行执行写入/裁剪；队首失败不污染后续任务。 */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * 读目录里格式合法的元数据（损坏的条目在列表里静默跳过）。
   *
   * @param directory - 文件历史目录。
   * @param expectedPath - 期望的相对路径。
   * @returns 元数据数组（未排序）。
   */
  private async readValidMetas(directory: string, expectedPath: string): Promise<HistoryMetaFile[]> {
    let names: string[]
    try {
      names = await readdir(directory)
    } catch (error) {
      if (isMissing(error)) return []
      throw error
    }
    const metas: HistoryMetaFile[] = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -5)
      if (!HISTORY_ID_PATTERN.test(id)) continue
      try {
        const raw = await readFile(join(directory, name), 'utf8')
        const meta = validateMeta(JSON.parse(raw) as unknown, id, expectedPath)
        if (meta !== undefined) metas.push(meta)
      } catch {
        // 损坏 / 被并发裁剪掉的条目：列表跳过；按 id 读取时另有可读错误。
      }
    }
    return metas
  }

  /**
   * 记录一条历史快照（旧版本内容）。
   *
   * 跳过：含 NUL、超过单条上限、或与当前最新一条内容相同（避免恢复同一版本时
   * 反复堆重复条目）。写入后立即按单文件 / 工作区上限裁剪。
   *
   * @param input - 位置、来源、旧正文。
   * @returns 新条目；被跳过时为 `undefined`。
   */
  record(input: HistoryRecordInput): Promise<FilesHistoryEntry | undefined> {
    const path = normalizeHistoryPath(input.path)
    const text = normalizeEol(input.text)
    if (text.includes('\u0000')) return Promise.resolve(undefined)
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > this.maxSnapshotBytes) return Promise.resolve(undefined)
    const digest = sha256Hex(text)
    const location: HistoryLocation = { workspaceKey: input.workspaceKey, path }
    return this.serial(async () => {
      const directory = this.fileDir(location)
      const existing = await this.readValidMetas(directory, path)
      const newest = existing.sort(compareNewest)[0]
      if (newest !== undefined && newest.sha256 === digest) {
        if ((await sizeOf(join(directory, `${newest.id}.content`))) !== undefined) return undefined
      }
      const recordedAt = new Date(this.now()).toISOString()
      const id = `${recordedAt.replace(/[-:.]/g, '')}-${randomBytes(6).toString('hex')}`
      const meta: HistoryMetaFile = {
        v: 1,
        id,
        path,
        workspaceRoot: input.workspaceRoot,
        recordedAt,
        bytes,
        sha256: digest,
        reason: input.reason,
      }
      const metaText = JSON.stringify(meta)
      // 一条快照本身都超过工作区总量上限：不写，避免刚写就被自己的裁剪删掉。
      if (Buffer.byteLength(metaText, 'utf8') + bytes > this.maxWorkspaceBytes) return undefined
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const contentPath = join(directory, `${id}.content`)
      const metaPath = join(directory, `${id}.json`)
      await atomicWrite(contentPath, text)
      try {
        await atomicWrite(metaPath, metaText)
      } catch (error) {
        await rm(contentPath, { force: true }).catch(() => undefined)
        throw error
      }
      await this.trimFile(directory)
      await this.trimWorkspace(this.workspaceDir(input.workspaceKey))
      return entryOf(meta)
    })
  }

  /**
   * 列出一个文件的历史（从新到旧；只含元数据合法的条目）。
   *
   * @param location - 工作区与相对路径。
   * @returns 历史摘要数组。
   */
  async list(location: HistoryLocation): Promise<FilesHistoryEntry[]> {
    const path = normalizeHistoryPath(location.path)
    const metas = await this.readValidMetas(this.fileDir({ workspaceKey: location.workspaceKey, path }), path)
    return metas.sort(compareNewest).map(entryOf)
  }

  /**
   * 读取一条历史快照的完整正文（校验大小与 SHA-256）。
   *
   * @param input - 工作区、路径、快照 id。
   * @returns 校验通过的快照。
   * @throws {HistoryStoreError} `history-not-found`（缺失/过期）或 `history-corrupt`（损坏）。
   */
  async read(input: HistoryReadInput): Promise<FilesHistorySnapshot> {
    const path = normalizeHistoryPath(input.path)
    const historyId = input.historyId
    if (!HISTORY_ID_PATTERN.test(historyId)) {
      throw new HistoryStoreError('history-not-found', `历史版本不存在或已过期：${historyId}`)
    }
    const directory = this.fileDir({ workspaceKey: input.workspaceKey, path })
    const metaPath = join(directory, `${historyId}.json`)
    const contentPath = join(directory, `${historyId}.content`)
    let raw: string
    try {
      raw = await readFile(metaPath, 'utf8')
    } catch (error) {
      if (isMissing(error)) {
        throw new HistoryStoreError('history-not-found', `历史版本不存在或已过期：${historyId}`)
      }
      throw new HistoryStoreError(
        'history-corrupt',
        `历史快照已损坏（读不出元数据：${messageOf(error)}）：${historyId}`,
      )
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      throw new HistoryStoreError('history-corrupt', `历史快照已损坏（元数据不是合法 JSON）：${historyId}`)
    }
    const meta = validateMeta(parsed, historyId, path)
    if (meta === undefined) {
      throw new HistoryStoreError('history-corrupt', `历史快照已损坏（元数据格式不正确）：${historyId}`)
    }
    let content: string
    try {
      content = await readFile(contentPath, 'utf8')
    } catch (error) {
      if (isMissing(error)) {
        throw new HistoryStoreError('history-corrupt', `历史快照已损坏（缺少内容文件）：${historyId}`)
      }
      throw new HistoryStoreError(
        'history-corrupt',
        `历史快照已损坏（读不出内容：${messageOf(error)}）：${historyId}`,
      )
    }
    if (Buffer.byteLength(content, 'utf8') !== meta.bytes || sha256Hex(content) !== meta.sha256) {
      throw new HistoryStoreError('history-corrupt', `历史快照已损坏（内容与元数据校验不一致）：${historyId}`)
    }
    return { ...entryOf(meta), content }
  }

  /**
   * 单文件裁剪：超过条数上限时删最旧的。
   *
   * @param directory - 文件历史目录。
   */
  private async trimFile(directory: string): Promise<void> {
    let names: string[]
    try {
      names = await readdir(directory)
    } catch (error) {
      if (isMissing(error)) return
      throw error
    }
    const ids = new Set<string>()
    for (const name of names) {
      if (name.endsWith('.json')) ids.add(name.slice(0, -5))
      else if (name.endsWith('.content')) ids.add(name.slice(0, -8))
    }
    const entries: { readonly id: string; readonly recordedAt: number }[] = []
    for (const id of ids) {
      if (!HISTORY_ID_PATTERN.test(id)) continue
      let recordedAt = 0
      try {
        const raw = await readFile(join(directory, `${id}.json`), 'utf8')
        const meta = validateMeta(JSON.parse(raw) as unknown, id)
        if (meta !== undefined) recordedAt = Date.parse(meta.recordedAt)
      } catch {
        // 损坏的条目按最旧处理，先被裁掉。
      }
      entries.push({ id, recordedAt })
    }
    entries.sort((left, right) => left.recordedAt - right.recordedAt || left.id.localeCompare(right.id))
    const excess = entries.length - this.maxEntriesPerFile
    for (let index = 0; index < excess; index++) {
      const victim = entries[index]
      if (victim !== undefined) await removeEntryFiles(directory, victim.id)
    }
  }

  /**
   * 工作区裁剪：跨文件保留最近条目，并压到总量 / 总条数上限内。
   *
   * @param workspaceDirectory - 该工作区的历史目录。
   */
  private async trimWorkspace(workspaceDirectory: string): Promise<void> {
    const filesRoot = join(workspaceDirectory, 'files')
    let directories
    try {
      directories = await readdir(filesRoot, { withFileTypes: true })
    } catch (error) {
      if (isMissing(error)) return
      throw error
    }
    const entries: { readonly dir: string; readonly id: string; readonly recordedAt: number; readonly size: number }[] = []
    for (const directoryEntry of directories) {
      if (!directoryEntry.isDirectory()) continue
      const directory = join(filesRoot, directoryEntry.name)
      let names: string[]
      try {
        names = await readdir(directory)
      } catch {
        continue
      }
      const ids = new Set<string>()
      for (const name of names) {
        if (name.endsWith('.json')) ids.add(name.slice(0, -5))
        else if (name.endsWith('.content')) ids.add(name.slice(0, -8))
      }
      for (const id of ids) {
        if (!HISTORY_ID_PATTERN.test(id)) continue
        const metaSize = await sizeOf(join(directory, `${id}.json`))
        const contentSize = await sizeOf(join(directory, `${id}.content`))
        if (metaSize === undefined && contentSize === undefined) continue
        let recordedAt = 0
        if (metaSize !== undefined) {
          try {
            const raw = await readFile(join(directory, `${id}.json`), 'utf8')
            const meta = validateMeta(JSON.parse(raw) as unknown, id)
            if (meta !== undefined) recordedAt = Date.parse(meta.recordedAt)
          } catch {
            // 损坏条目按最旧处理。
          }
        }
        entries.push({ dir: directory, id, recordedAt, size: (metaSize ?? 0) + (contentSize ?? 0) })
      }
    }
    entries.sort((left, right) => left.recordedAt - right.recordedAt || left.id.localeCompare(right.id))
    let totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0)
    let totalEntries = entries.length
    for (const entry of entries) {
      if (totalBytes <= this.maxWorkspaceBytes && totalEntries <= this.maxWorkspaceEntries) break
      await removeEntryFiles(entry.dir, entry.id)
      totalBytes -= entry.size
      totalEntries -= 1
    }
  }
}

/** 新的在前；时间相同按 id 倒序（id 以时间戳开头，稳定可复现）。 */
function compareNewest(left: HistoryMetaFile, right: HistoryMetaFile): number {
  const byTime = Date.parse(right.recordedAt) - Date.parse(left.recordedAt)
  if (byTime !== 0) return byTime
  return right.id.localeCompare(left.id)
}
