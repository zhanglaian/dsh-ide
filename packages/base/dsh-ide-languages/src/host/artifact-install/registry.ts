/**
 * **安装记录**（统一台账 `<ideHome>/registry.json`）：装了什么、从哪来、哈希、
 * 什么时候、成不成功。服务本体与运行环境同一本账，只有安装器写。
 *
 * 三条硬约束：
 * - **原子写**：先写同目录的 `.tmp` 再 `rename`，读的人永远看不到半个 JSON；
 * - **去重**：同一 `(scope, ownerId, version)` 只留一条（重装成功就把旧失败记录顶掉）；
 * - **只留最近 10 条**：这不是事件日志，是"我装过什么"的台账。
 *
 * 旧台账只读兼容：升级后的新路径是 `<ideHome>/registry.json`；新文件不存在时读旧
 * `<ideHome>/language-servers/registry.json`（条目是 `serviceId`），归一为
 * `scope: 'server'`。**写**永远只写新文件，不删旧文件。
 *
 * 记录读不出来（手改坏 / 老版本写的）不能让安装失败：记一条 warn，按空台账继续。
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import {
  legacyManagedArtifactRegistryPathOf,
  managedArtifactRegistryPathOf,
} from './paths.js'
import type { ManagedArtifactInstallRecord, ManagedArtifactLogPort } from './types.js'

/** 台账上限。 */
export const MANAGED_ARTIFACT_INSTALL_REGISTRY_LIMIT = 10

/** 写入序号：同一毫秒两次写入不能撞临时文件。 */
let writeCounter = 0

/** 同进程写队列：不同槽位同时完成时，registry 的读改写不能互相把对方顶掉。 */
let writeQueue: Promise<void> = Promise.resolve()

/** 重复键（新台账去重键）。 */
function registryKeyOf(record: Pick<ManagedArtifactInstallRecord, 'scope' | 'ownerId' | 'version'>): string {
  return `${record.scope}\u0000${record.ownerId}\u0000${record.version}`
}

/** 新台账的一条记录形状校验（文件是外部可改的，不能被它坑崩）。 */
function isValidRecord(value: unknown): value is ManagedArtifactInstallRecord {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    (record.scope === 'server' || record.scope === 'runtime') &&
    typeof record.ownerId === 'string' &&
    typeof record.version === 'string' &&
    typeof record.source === 'string' &&
    typeof record.at === 'number' &&
    typeof record.ok === 'boolean' &&
    (record.sha256 === undefined || typeof record.sha256 === 'string') &&
    (record.message === undefined || typeof record.message === 'string')
  )
}

/** 旧台账条目 → 统一记录（`scope: 'server'`、`ownerId = serviceId`）。 */
function normalizeLegacyRecord(value: unknown): ManagedArtifactInstallRecord | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (
    typeof record.serviceId !== 'string' ||
    typeof record.version !== 'string' ||
    typeof record.source !== 'string' ||
    typeof record.at !== 'number' ||
    typeof record.ok !== 'boolean' ||
    (record.sha256 !== undefined && typeof record.sha256 !== 'string') ||
    (record.message !== undefined && typeof record.message !== 'string')
  ) {
    return undefined
  }
  return {
    scope: 'server',
    ownerId: record.serviceId,
    version: record.version,
    source: record.source,
    ...(record.sha256 === undefined ? {} : { sha256: record.sha256 }),
    at: record.at,
    ok: record.ok,
    ...(record.message === undefined ? {} : { message: record.message }),
  }
}

/** 读一个台账文件的结果；`undefined` 表示文件不存在（不是读坏）。 */
type LedgerFileRead = { readonly ok: true; readonly entries: readonly unknown[] } | { readonly ok: false }

/** 读一个台账文件；不存在返回 undefined（区分"文件不在"与"读坏了"）。 */
async function readLedgerFile(path: string, log: ManagedArtifactLogPort): Promise<LedgerFileRead | undefined> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return undefined
    log.warn(
      `artifact install: could not read ${path}: ${String((cause as Error).message ?? cause)}`,
    )
    return { ok: false }
  }
  try {
    const parsed: unknown = JSON.parse(text)
    const entries = (parsed as { readonly entries?: unknown } | null)?.entries
    if (!Array.isArray(entries)) {
      log.warn(`artifact install: ${path} has no "entries" array; starting a fresh registry`)
      return { ok: false }
    }
    return { ok: true, entries }
  } catch {
    log.warn(`artifact install: ${path} is not valid JSON; starting a fresh registry`)
    return { ok: false }
  }
}

/**
 * 读整本台账（从旧到新）。
 *
 * 新文件不存在时回退读旧台账（旧条目归一为 `scope: 'server'`）；两本都没有就是空账。
 *
 * @param ideHome - IDE 数据根（`<home>/.dsh/dshIDE`）。
 * @param log - 读坏了要留痕。
 * @returns 记录数组；文件不存在/不可解析时为空。
 */
export async function readManagedArtifactRegistry(
  ideHome: string,
  log: ManagedArtifactLogPort,
): Promise<readonly ManagedArtifactInstallRecord[]> {
  const read = await readLedgerFile(managedArtifactRegistryPathOf(ideHome), log)
  if (read !== undefined) return read.ok ? read.entries.filter(isValidRecord) : []

  const legacy = await readLedgerFile(legacyManagedArtifactRegistryPathOf(ideHome), log)
  if (legacy === undefined || !legacy.ok) return []
  return legacy.entries
    .map(normalizeLegacyRecord)
    .filter((entry): entry is ManagedArtifactInstallRecord => entry !== undefined)
}

/**
 * 记一条安装（去重 + 上限 + 原子写；永远只写新台账）。
 *
 * @param ideHome - IDE 数据根。
 * @param record - 本次安装的事实。
 * @param log - 写失败只留痕：安装本身已经结束了，不该因为它改判。
 */
export async function recordManagedArtifactInstall(
  ideHome: string,
  record: ManagedArtifactInstallRecord,
  log: ManagedArtifactLogPort,
): Promise<void> {
  const next = writeQueue.then(async () => {
    await recordManagedArtifactInstallNow(ideHome, record, log)
  })
  writeQueue = next.catch(() => undefined)
  await next
}

/** 串行化后的实际读改写（调用方已排进 {@link writeQueue}）。 */
async function recordManagedArtifactInstallNow(
  ideHome: string,
  record: ManagedArtifactInstallRecord,
  log: ManagedArtifactLogPort,
): Promise<void> {
  const path = managedArtifactRegistryPathOf(ideHome)
  const previous = await readManagedArtifactRegistry(ideHome, log)
  const key = registryKeyOf(record)
  const kept = previous.filter((entry) => registryKeyOf(entry) !== key)
  const entries = [...kept, record].slice(-MANAGED_ARTIFACT_INSTALL_REGISTRY_LIMIT)
  writeCounter += 1
  const tmp = `${path}.${String(process.pid)}.${String(writeCounter)}.tmp`
  try {
    await mkdir(ideHome, { recursive: true })
    await writeFile(tmp, `${JSON.stringify({ entries }, null, 2)}\n`, 'utf8')
    await rename(tmp, path)
  } catch (cause) {
    await rm(tmp, { force: true }).catch(() => undefined)
    log.warn(
      `artifact install: could not update ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
}
