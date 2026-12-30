/**
 * Language Platform v2 —— Provider 设置持久化端口与文件后备实现（W4）。
 *
 * ## 为什么是独立文件（而不是现有全局设置 / storageDomain）
 *
 * - `~/.dsh/dshIDE/settings.json` 是 `dsh-ide-runs` 的**单写者**全局设置文件
 *   （ADR-0021）；本包不拥有它，直接写会破坏「未知键保留 / 唯一写者」约定。
 * - `ctx.storageDomain`（`@deepseek-ai/dsh-storage-domain`）是 profile 级 KV 域
 *   （`~/.dsh/storages/<domain>.json`），适合 profile 内状态；本包没有该服务的
 *   依赖（peer 只声明 cordis / dsh-tools），且 workspace 项目层不是它的强项。
 * - 因此默认用**本包自己的**文件：`~/.dsh/dshIDE/language-platform-settings.json`。
 *   入口只在环境里能解析 home（或显式覆盖）时创建 store；不主动创建文件，
 *   第一次成功保存才落盘。真实宿主将来可以注入其它 `SettingsStore` 实现，
 *   端点 / 内核不感知文件布局。
 *
 * ## 文件格式（version 1）
 *
 * ```json
 * {
 *   "version": 1,
 *   "global": { "<canonical providerId>": { ...values } },
 *   "project": { "<absolute workspace root>": { "<canonical providerId>": { ...values } } }
 * }
 * ```
 *
 * - 只存**用户覆盖层**（不存默认值 / 不存生效值）；`{}` 表示清除覆盖，不落文件。
 * - 未知 provider / 未知键原样保留（跨版本 / 临时禁用插件时不丢设置）。
 * - 读：文件不存在 = 空快照；坏 JSON / 结构不对 / 超限 = 空快照 + `issues`（不抛，
 *   下一次保存会用新快照覆盖坏文件）。
 * - 写：临时文件 + rename 原子替换；写入串行化（先来的先写，最后状态 = 调用顺序）；
 *   失败向上抛（调用方不能谎报成功）。
 * - 权限：目录 `0700`（已存在不动），新文件 `0600`；不写仓库 / 测试目录，路径由入口 /
 *   调用方决定；`DSH_LANGUAGE_PLATFORM_SETTINGS` 可覆盖。
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ideHomeDirOf } from '@zhangzhian/dsh-ide-shared/ide-home'

/** 设置文件结构版本。 */
export const SETTINGS_STORE_VERSION = 1

/** 覆盖设置文件路径的环境变量（空串视为未设置）。 */
export const SETTINGS_FILE_ENV = 'DSH_LANGUAGE_PLATFORM_SETTINGS'

/** 覆盖当前工作区项目根的環境变量（空串视为未设置）。 */
export const PROJECT_ROOT_ENV = 'DSH_LANGUAGE_PLATFORM_PROJECT_ROOT'

/** 默认文件名（住在 `~/.dsh/dshIDE/`）。 */
export const SETTINGS_FILE_NAME = 'language-platform-settings.json'

/** 读入设置文件的最大字节数（防御性上限；单次 HTTP 写入另有 1 MiB 限制）。 */
export const MAX_SETTINGS_STORE_BYTES = 4 * 1024 * 1024

/** 设置层（与 `settings-endpoint.ts` 一致；后者 re-export 本类型）。 */
export type ProviderSettingsLayer = 'global' | 'project'

/** 一层的值（整层替换语义；providerId 由外部 key 指定）。 */
export type StoredProviderSettings = Readonly<Record<string, unknown>>

/** 读出的设置快照（global + 按工作区根分组的 project）。 */
export interface SettingsStoreSnapshot {
  readonly global: Readonly<Record<string, StoredProviderSettings>>
  readonly project: Readonly<
    Record<string, Readonly<Record<string, StoredProviderSettings>>>
  >
}

/** 读取设置时的可读 issue（不阻断加载）。 */
export interface SettingsStoreIssue {
  readonly code: string
  readonly message: string
  /** 出问题的 provider（若可定位）。 */
  readonly providerId?: string
  /** 出问题的 project 工作区根（若可定位）。 */
  readonly root?: string
}

/** `load()` 的结果：快照 + 读取期 issue（文件不存在时两者皆空）。 */
export interface SettingsStoreLoadResult {
  readonly global: Record<string, StoredProviderSettings>
  readonly project: Record<string, Record<string, StoredProviderSettings>>
  readonly issues: readonly SettingsStoreIssue[]
}

/**
 * 设置持久化端口（可注入；测试可用内存替身）。
 *
 * - `load()` 不抛：坏 / 缺文件优雅降级，问题进 `issues`；
 * - `save(providerId, layer, values, root?)` 写一层覆盖；project 层必须给 `root`；
 *   写失败必须 reject（错误可读）。
 */
export interface SettingsStore {
  load(): Promise<SettingsStoreLoadResult>
  save(
    providerId: string,
    layer: ProviderSettingsLayer,
    values: StoredProviderSettings,
    root?: string,
  ): Promise<void>
}

/** `createFileSettingsStore` 的返回：多一个 `filePath` 与等待在途写刷新的 `flush()`。 */
export interface FileSettingsStore extends SettingsStore {
  readonly filePath: string
  /** 等待所有已排队的写完成（失败的写不吞；返回的 Promise 在它们全部 settle 后 resolve）。 */
  flush(): Promise<void>
}

/** 一个空快照。 */
export function emptySettingsSnapshot(): SettingsStoreLoadResult {
  return { global: {}, project: {}, issues: [] }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** 防止 `__proto__` 之类的 JSON 键污染结果对象。 */
function isSafeKey(key: string): boolean {
  return key !== '__proto__' && key !== 'constructor' && key !== 'prototype'
}

function cloneValues(value: Record<string, unknown>): Record<string, unknown> {
  try {
    return structuredClone(value)
  } catch {
    return { ...value }
  }
}

/**
 * 解析设置文件内容 → 快照 + issues（纯函数，不 IO）。
 *
 * 任何结构问题都只丢弃对应条目并报告，绝不抛；未知字段 / 未知 provider 原样保留。
 */
export function normalizeSettingsStoreFile(
  value: unknown,
  source = '<settings>',
): SettingsStoreLoadResult {
  const issues: SettingsStoreIssue[] = []
  const empty = (): SettingsStoreLoadResult => ({ global: {}, project: {}, issues })
  if (!isPlainObject(value)) {
    issues.push({ code: 'invalid-structure', message: `${source}: settings file must be a JSON object` })
    return empty()
  }
  if (value['version'] !== SETTINGS_STORE_VERSION) {
    issues.push({
      code: 'unsupported-version',
      message: `${source}: unsupported settings file version ${JSON.stringify(value['version'])} (expected ${String(SETTINGS_STORE_VERSION)})`,
    })
    return empty()
  }
  const global: Record<string, StoredProviderSettings> = {}
  const project: Record<string, Record<string, StoredProviderSettings>> = {}

  const readLayer = (
    raw: unknown,
    at: string,
  ): Record<string, StoredProviderSettings> | undefined => {
    if (raw === undefined) return {}
    if (!isPlainObject(raw)) {
      issues.push({ code: 'invalid-structure', message: `${source}: ${at} must be an object` })
      return undefined
    }
    const out: Record<string, StoredProviderSettings> = {}
    for (const [providerId, values] of Object.entries(raw)) {
      if (!isSafeKey(providerId) || providerId.trim() === '') {
        issues.push({ code: 'invalid-entry', message: `${source}: ${at} has an invalid provider id ${JSON.stringify(providerId)}` })
        continue
      }
      if (!isPlainObject(values)) {
        issues.push({
          code: 'invalid-entry',
          providerId,
          message: `${source}: ${at}.${providerId} must be an object of settings values`,
        })
        continue
      }
      out[providerId] = cloneValues(values)
    }
    return out
  }

  const globalLayer = readLayer(value['global'], 'global')
  if (globalLayer !== undefined) Object.assign(global, globalLayer)

  const rawProject = value['project']
  if (rawProject !== undefined) {
    if (!isPlainObject(rawProject)) {
      issues.push({ code: 'invalid-structure', message: `${source}: project must be an object keyed by workspace root` })
    } else {
      for (const [root, rawProviders] of Object.entries(rawProject)) {
        if (!isSafeKey(root) || root.trim() === '') {
          issues.push({ code: 'invalid-entry', message: `${source}: project has an invalid workspace root ${JSON.stringify(root)}` })
          continue
        }
        const providers = readLayer(rawProviders, `project[${JSON.stringify(root)}]`)
        if (providers !== undefined && Object.keys(providers).length > 0) project[root] = providers
      }
    }
  }

  return { global, project, issues }
}

async function readSnapshotFromFile(
  filePath: string,
  maxBytes: number,
): Promise<SettingsStoreLoadResult> {
  let raw: Buffer
  try {
    raw = await readFile(filePath)
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return emptySettingsSnapshot()
    return {
      global: {},
      project: {},
      issues: [
        {
          code: 'read-failed',
          message: `cannot read language platform settings "${filePath}": ${messageOf(error)}`,
        },
      ],
    }
  }
  if (raw.byteLength > maxBytes) {
    return {
      global: {},
      project: {},
      issues: [
        {
          code: 'too-large',
          message: `language platform settings "${filePath}" exceeds ${String(maxBytes)} bytes (${String(raw.byteLength)} bytes); ignoring file`,
        },
      ],
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch (error) {
    return {
      global: {},
      project: {},
      issues: [
        {
          code: 'invalid-json',
          message: `language platform settings "${filePath}" is not valid JSON: ${messageOf(error)}`,
        },
      ],
    }
  }
  return normalizeSettingsStoreFile(parsed, filePath)
}

/** 将快照序列化成可读格式（字段顺序固定：version / global / project）。 */
export function serializeSettingsSnapshot(snapshot: SettingsStoreSnapshot): string {
  const out: {
    version: number
    global: Record<string, StoredProviderSettings>
    project: Record<string, Record<string, StoredProviderSettings>>
  } = { version: SETTINGS_STORE_VERSION, global: {}, project: {} }
  for (const [providerId, values] of Object.entries(snapshot.global)) {
    if (isSafeKey(providerId) && Object.keys(values).length > 0) out.global[providerId] = values
  }
  for (const [root, providers] of Object.entries(snapshot.project)) {
    if (!isSafeKey(root)) continue
    const outProviders: Record<string, StoredProviderSettings> = {}
    for (const [providerId, values] of Object.entries(providers)) {
      if (isSafeKey(providerId) && Object.keys(values).length > 0) outProviders[providerId] = values
    }
    if (Object.keys(outProviders).length > 0) out.project[root] = outProviders
  }
  return `${JSON.stringify(out, null, 2)}\n`
}

function copySnapshot(snapshot: SettingsStoreSnapshot): {
  global: Record<string, StoredProviderSettings>
  project: Record<string, Record<string, StoredProviderSettings>>
} {
  const global: Record<string, StoredProviderSettings> = {}
  for (const [providerId, values] of Object.entries(snapshot.global)) {
    global[providerId] = cloneValues(values as Record<string, unknown>)
  }
  const project: Record<string, Record<string, StoredProviderSettings>> = {}
  for (const [root, providers] of Object.entries(snapshot.project)) {
    const out: Record<string, StoredProviderSettings> = {}
    for (const [providerId, values] of Object.entries(providers)) {
      out[providerId] = cloneValues(values as Record<string, unknown>)
    }
    project[root] = out
  }
  return { global, project }
}

/** 应用一次单层写入到快照（返回新快照，不改入参）。 */
export function applySettingsStoreWrite(
  snapshot: SettingsStoreSnapshot,
  providerId: string,
  layer: ProviderSettingsLayer,
  values: StoredProviderSettings,
  root?: string,
): { readonly global: Record<string, StoredProviderSettings>; readonly project: Record<string, Record<string, StoredProviderSettings>> } {
  const next = copySnapshot(snapshot)
  const empty = Object.keys(values).length === 0
  if (!isSafeKey(providerId)) throw new Error(`invalid provider id ${JSON.stringify(providerId)}`)
  if (layer === 'global') {
    if (empty) delete next.global[providerId]
    else next.global[providerId] = cloneValues(values as Record<string, unknown>)
    return next
  }
  if (typeof root !== 'string' || root.trim() === '') {
    throw new Error('project settings require a non-empty workspace root')
  }
  if (!isSafeKey(root)) throw new Error(`invalid workspace root ${JSON.stringify(root)}`)
  const providers = next.project[root] ?? {}
  if (empty) delete providers[providerId]
  else providers[providerId] = cloneValues(values as Record<string, unknown>)
  if (Object.keys(providers).length === 0) delete next.project[root]
  else next.project[root] = providers
  return next
}

/**
 * 文件后备的 `SettingsStore`。
 *
 * @param filePath - 设置文件路径（绝对 / 相对由调用方决定；默认见
 *   {@link defaultSettingsFilePath}）。
 * @param options - `maxBytes` 读入上限（默认 4 MiB）；`now` 仅用于测试临时文件名。
 */
export function createFileSettingsStore(
  filePath: string,
  options: { readonly maxBytes?: number } = {},
): FileSettingsStore {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new Error('settings store requires a non-empty file path')
  }
  const maxBytes = options.maxBytes ?? MAX_SETTINGS_STORE_BYTES
  let state: SettingsStoreSnapshot | undefined
  let loadingState: Promise<SettingsStoreSnapshot> | undefined
  let chain: Promise<void> = Promise.resolve()
  let tempCounter = 0

  const loadState = async (): Promise<SettingsStoreSnapshot> => {
    if (state !== undefined) return state
    loadingState ??= readSnapshotFromFile(filePath, maxBytes).then((loaded) => {
      state = { global: loaded.global, project: loaded.project }
      return state
    })
    try {
      return await loadingState
    } finally {
      loadingState = undefined
    }
  }

  const writeSnapshot = async (snapshot: SettingsStoreSnapshot): Promise<void> => {
    const body = serializeSettingsSnapshot(snapshot)
    tempCounter += 1
    const tempPath = `${filePath}.${String(process.pid)}.${String(tempCounter)}.${randomBytes(6).toString('hex')}.tmp`
    try {
      await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
      await writeFile(tempPath, body, { encoding: 'utf8', mode: 0o600 })
      await rename(tempPath, filePath)
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined)
      throw new Error(`cannot persist language platform settings to "${filePath}": ${messageOf(error)}`)
    }
  }

  return {
    filePath,
    async load() {
      return readSnapshotFromFile(filePath, maxBytes)
    },
    async save(providerId, layer, values, root) {
      if (typeof providerId !== 'string' || providerId.trim() === '') {
        throw new Error('settings save requires a non-empty provider id')
      }
      if (layer !== 'global' && layer !== 'project') {
        throw new Error(`unknown settings layer ${JSON.stringify(layer)}`)
      }
      if (!isPlainObject(values)) {
        throw new Error('settings save requires a plain object of values')
      }
      // 先在调用时刻做浅拷贝，避免调用方后续修改影响排队中的写入。
      const snapshotValues = cloneValues(values as Record<string, unknown>)
      const run = async (): Promise<void> => {
        const current = await loadState()
        const next = applySettingsStoreWrite(current, providerId, layer, snapshotValues, root)
        await writeSnapshot(next)
        state = { global: next.global, project: next.project }
      }
      const queued = chain.then(run, run)
      chain = queued.then(
        () => undefined,
        () => undefined,
      )
      await queued
    },
    async flush() {
      await chain
    },
  }
}

/**
 * 默认设置文件路径：`DSH_LANGUAGE_PLATFORM_SETTINGS` 覆盖优先；否则
 * `<HOME>/.dsh/dshIDE/language-platform-settings.json`。HOME / USERPROFILE 都缺席
 * 且没有覆盖时返回 undefined（入口据此不创建 store，不猜 home）。
 */
export function defaultSettingsFilePath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const override = env[SETTINGS_FILE_ENV]?.trim()
  if (override !== undefined && override !== '') return override
  const home = env['HOME']?.trim() || env['USERPROFILE']?.trim()
  if (home === undefined || home === '') return undefined
  return join(ideHomeDirOf(home, env), SETTINGS_FILE_NAME)
}
