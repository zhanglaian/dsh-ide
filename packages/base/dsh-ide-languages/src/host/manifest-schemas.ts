/**
 * Language Platform v2 —— manifest `providers[].settingsSchema` 相对路径加载（W4）。
 *
 * ## 约定
 *
 * - 输入：已通过（或至少结构上像）`DshPackManifest` 的 manifest + pack 根目录
 *   （**绝对路径**；调用方给学生成 `fileURLToPath(new URL('../..', import.meta.url))`
 *   或宿主注入的根）。
 * - 每个声明了 `settingsSchema` 的 provider 独立加载：读 JSON → `JSON.parse` →
 *   shared `validateSettingsSchema`。**单个 provider 坏 schema 只影响该 provider**
 *   （不放入 `schemas`，即该 provider 不注册 schema；settings 仍可按层原样读写），
 *   其余 provider 与 manifest 注册不受影响。
 * - 路径安全：`settingsSchema` 必须是 shared `isSafeRelativePath` 认可的路径；
 *   再经词法根内检查 + realpath 根内检查（防 `..`、绝对路径、符号链接逃逸）。
 *   文件必须是普通文件且不超过 {@link MAX_SETTINGS_SCHEMA_BYTES}（256 KiB）。
 * - 所有失败都返回带 `providerId` / `localId` / `path` 的可读 issue，不抛异常栈。
 * - `schemas` 的 key 是 canonical `ProviderId`（`<pack id>#<local id>`），与
 *   `platform.settingsOf('pack#provider')` 寻址一致。
 *
 * 同时提供异步版本（宿主入口 / `registerManifestFromDirectory`）与同步版本
 * （语言包 `register*V2` 同步注册时使用，`src/v2/register.ts` 直接调用）。两者共享
 * 同一套路径检查与 schema 校验逻辑，行为一致。
 */
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import type {
  DshPackManifest,
  ManifestProvider,
  ProviderId,
  SettingsSchema,
  SettingsSchemaIssue,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  isSafeRelativePath,
  makeProviderId,
  validateSettingsSchema,
} from '@zhangzhian/dsh-ide-shared/language-v2'

/** 单个 settingsSchema 文件的最大字节数（256 KiB）。 */
export const MAX_SETTINGS_SCHEMA_BYTES = 256 * 1024

/** 加载 manifest settingsSchema 时可能的 issue code。 */
export type ManifestSettingsSchemaIssueCode =
  | 'invalid-root'
  | 'invalid-path'
  | 'path-escape'
  | 'schema-not-found'
  | 'schema-unreadable'
  | 'schema-not-regular-file'
  | 'schema-too-large'
  | 'schema-invalid-json'
  | 'schema-invalid'

/** 一个 provider 的 settingsSchema 加载 issue（可读、无堆栈）。 */
export interface ManifestSettingsSchemaIssue {
  readonly providerId: ProviderId
  readonly localId: string
  /** manifest 里声明的相对路径（未声明 / 非法时是原始值的字符串化）。 */
  readonly path: string
  readonly code: ManifestSettingsSchemaIssueCode
  readonly message: string
  /** `schema-invalid` 时 shared 校验给出的逐路径问题。 */
  readonly validationIssues?: readonly SettingsSchemaIssue[]
}

/** 加载结果：已通过校验的 schema Map（canonical ProviderId → schema）+ issues。 */
export interface ManifestSettingsSchemaLoadResult {
  readonly schemas: ReadonlyMap<ProviderId, SettingsSchema>
  readonly issues: readonly ManifestSettingsSchemaIssue[]
}

/** 加载选项。 */
export interface LoadManifestSettingsSchemasOptions {
  /** 单个 schema 文件上限（默认 256 KiB；测试可调小）。 */
  readonly maxBytes?: number
}

interface SchemaTarget {
  readonly providerId: ProviderId
  readonly localId: string
  readonly path: string
  readonly absPath: string
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function providerIdOf(manifest: DshPackManifest, provider: ManifestProvider): ProviderId {
  return makeProviderId(String(manifest.id), String(provider.id))
}

function declaredPathOf(provider: ManifestProvider): string {
  const raw: unknown = provider.settingsSchema
  return typeof raw === 'string' ? raw : String(raw)
}

/** 词法检查：`candidate` 必须严格位于 `root` 内（不是根本身）。 */
function isStrictlyInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * 收集需要加载的目标；非法路径 / 非法根在此直接产出 issue。
 *
 * @returns 通过词法检查的目标（还未 realpath）。
 */
function collectTargets(
  manifest: DshPackManifest,
  packRoot: string,
  issues: ManifestSettingsSchemaIssue[],
): { readonly root: string | undefined; readonly targets: readonly SchemaTarget[] } {
  const targets: SchemaTarget[] = []
  let root: string | undefined =
    typeof packRoot === 'string' && packRoot.trim() !== '' && isAbsolute(packRoot)
      ? resolve(packRoot)
      : undefined
  const providers: readonly ManifestProvider[] = Array.isArray(manifest.providers)
    ? manifest.providers
    : []
  for (const provider of providers) {
    if (provider === null || typeof provider !== 'object') continue
    if (provider.settingsSchema === undefined) continue
    const providerId = providerIdOf(manifest, provider)
    const localId = String(provider.id)
    const path = declaredPathOf(provider)
    if (typeof provider.settingsSchema !== 'string' || !isSafeRelativePath(provider.settingsSchema)) {
      issues.push({
        providerId,
        localId,
        path,
        code: 'invalid-path',
        message: `provider "${providerId}" settingsSchema ${JSON.stringify(path)} must be a safe relative path`,
      })
      continue
    }
    if (root === undefined) {
      issues.push({
        providerId,
        localId,
        path,
        code: 'invalid-root',
        message: `provider "${providerId}" settingsSchema "${path}" cannot be loaded: pack root ${JSON.stringify(packRoot)} must be an absolute path`,
      })
      continue
    }
    const absPath = resolve(root, provider.settingsSchema)
    if (!isStrictlyInside(root, absPath)) {
      issues.push({
        providerId,
        localId,
        path,
        code: 'path-escape',
        message: `provider "${providerId}" settingsSchema "${path}" escapes the pack root`,
      })
      continue
    }
    targets.push({ providerId, localId, path, absPath })
  }
  return { root, targets }
}

function jsonIssueOf(
  target: SchemaTarget,
  buffer: Buffer,
  maxBytes: number,
  issues: ManifestSettingsSchemaIssue[],
): SettingsSchema | undefined {
  if (buffer.byteLength > maxBytes) {
    issues.push({
      providerId: target.providerId,
      localId: target.localId,
      path: target.path,
      code: 'schema-too-large',
      message: `provider "${target.providerId}" settingsSchema "${target.path}" exceeds ${String(maxBytes)} bytes (${String(buffer.byteLength)} bytes)`,
    })
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(buffer.toString('utf8'))
  } catch (error) {
    issues.push({
      providerId: target.providerId,
      localId: target.localId,
      path: target.path,
      code: 'schema-invalid-json',
      message: `provider "${target.providerId}" settingsSchema "${target.path}" is not valid JSON: ${messageOf(error)}`,
    })
    return undefined
  }
  const validation = validateSettingsSchema(parsed)
  if (validation.length > 0) {
    const detail = validation
      .map((issue) => `${issue.path === '' ? '$' : issue.path}: ${issue.message}`)
      .join('; ')
    issues.push({
      providerId: target.providerId,
      localId: target.localId,
      path: target.path,
      code: 'schema-invalid',
      message: `provider "${target.providerId}" settingsSchema "${target.path}" is not a supported settings schema: ${detail}`,
      validationIssues: validation,
    })
    return undefined
  }
  return parsed as SettingsSchema
}

function pathIssueOf(
  target: SchemaTarget,
  error: unknown,
  issues: ManifestSettingsSchemaIssue[],
): void {
  const missing = errorCodeOf(error) === 'ENOENT' || errorCodeOf(error) === 'ENOTDIR'
  issues.push({
    providerId: target.providerId,
    localId: target.localId,
    path: target.path,
    code: missing ? 'schema-not-found' : 'schema-unreadable',
    message: missing
      ? `provider "${target.providerId}" settingsSchema "${target.path}" was not found in the pack`
      : `provider "${target.providerId}" settingsSchema "${target.path}" could not be read: ${messageOf(error)}`,
  })
}

/**
 * 异步加载 manifest 声明的全部 settingsSchema（宿主的推荐入口）。
 *
 * 单个 provider 的加载 / 校验失败只记录 issue、不放入 `schemas`；整体不抛（除非参数
 * 不是对象之类的编程错误 —— 这里也防御为 issue）。
 *
 * @param manifest - DshPackManifest。
 * @param packRoot - pack 根目录（绝对路径）。
 * @param options - `maxBytes`。
 * @returns `{ schemas, issues }`。
 */
export async function loadManifestSettingsSchemas(
  manifest: DshPackManifest,
  packRoot: string,
  options: LoadManifestSettingsSchemasOptions = {},
): Promise<ManifestSettingsSchemaLoadResult> {
  const issues: ManifestSettingsSchemaIssue[] = []
  const schemas = new Map<ProviderId, SettingsSchema>()
  if (manifest === null || typeof manifest !== 'object') {
    return { schemas, issues }
  }
  const maxBytes = options.maxBytes ?? MAX_SETTINGS_SCHEMA_BYTES
  const { root, targets } = collectTargets(manifest, packRoot, issues)
  if (root === undefined || targets.length === 0) return { schemas, issues }

  let realRoot: string
  try {
    realRoot = await realpath(root)
  } catch (error) {
    for (const target of targets) {
      issues.push({
        providerId: target.providerId,
        localId: target.localId,
        path: target.path,
        code: 'invalid-root',
        message: `provider "${target.providerId}" settingsSchema "${target.path}" cannot be loaded: pack root "${packRoot}" is not accessible (${messageOf(error)})`,
      })
    }
    return { schemas, issues }
  }

  for (const target of targets) {
    let realFile: string
    try {
      realFile = await realpath(target.absPath)
    } catch (error) {
      pathIssueOf(target, error, issues)
      continue
    }
    if (!isStrictlyInside(realRoot, realFile)) {
      issues.push({
        providerId: target.providerId,
        localId: target.localId,
        path: target.path,
        code: 'path-escape',
        message: `provider "${target.providerId}" settingsSchema "${target.path}" resolves outside the pack root`,
      })
      continue
    }
    let info: Awaited<ReturnType<typeof stat>>
    try {
      info = await stat(realFile)
    } catch (error) {
      pathIssueOf(target, error, issues)
      continue
    }
    if (!info.isFile()) {
      issues.push({
        providerId: target.providerId,
        localId: target.localId,
        path: target.path,
        code: 'schema-not-regular-file',
        message: `provider "${target.providerId}" settingsSchema "${target.path}" must be a regular file`,
      })
      continue
    }
    if (info.size > maxBytes) {
      issues.push({
        providerId: target.providerId,
        localId: target.localId,
        path: target.path,
        code: 'schema-too-large',
        message: `provider "${target.providerId}" settingsSchema "${target.path}" exceeds ${String(maxBytes)} bytes (${String(info.size)} bytes)`,
      })
      continue
    }
    let buffer: Buffer
    try {
      buffer = await readFile(realFile)
    } catch (error) {
      pathIssueOf(target, error, issues)
      continue
    }
    const schema = jsonIssueOf(target, buffer, maxBytes, issues)
    if (schema !== undefined) schemas.set(target.providerId, schema)
  }
  return { schemas, issues }
}

/**
 * 同步版本的 manifest settingsSchema 加载（语言包同步 `register*V2` 用）。
 *
 * 与 {@link loadManifestSettingsSchemas} 相同的路径安全 / 大小 / 校验规则；只把 IO
 * 换成同步调用（schema 文件 ≤ 256 KiB，注册期一次性读取）。
 */
export function loadManifestSettingsSchemasSync(
  manifest: DshPackManifest,
  packRoot: string,
  options: LoadManifestSettingsSchemasOptions = {},
): ManifestSettingsSchemaLoadResult {
  const issues: ManifestSettingsSchemaIssue[] = []
  const schemas = new Map<ProviderId, SettingsSchema>()
  if (manifest === null || typeof manifest !== 'object') {
    return { schemas, issues }
  }
  const maxBytes = options.maxBytes ?? MAX_SETTINGS_SCHEMA_BYTES
  const { root, targets } = collectTargets(manifest, packRoot, issues)
  if (root === undefined || targets.length === 0) return { schemas, issues }

  let realRoot: string
  try {
    realRoot = realpathSync(root)
  } catch (error) {
    for (const target of targets) {
      issues.push({
        providerId: target.providerId,
        localId: target.localId,
        path: target.path,
        code: 'invalid-root',
        message: `provider "${target.providerId}" settingsSchema "${target.path}" cannot be loaded: pack root "${packRoot}" is not accessible (${messageOf(error)})`,
      })
    }
    return { schemas, issues }
  }

  for (const target of targets) {
    let realFile: string
    try {
      realFile = realpathSync(target.absPath)
    } catch (error) {
      pathIssueOf(target, error, issues)
      continue
    }
    if (!isStrictlyInside(realRoot, realFile)) {
      issues.push({
        providerId: target.providerId,
        localId: target.localId,
        path: target.path,
        code: 'path-escape',
        message: `provider "${target.providerId}" settingsSchema "${target.path}" resolves outside the pack root`,
      })
      continue
    }
    let info: ReturnType<typeof statSync>
    try {
      info = statSync(realFile)
    } catch (error) {
      pathIssueOf(target, error, issues)
      continue
    }
    if (!info.isFile()) {
      issues.push({
        providerId: target.providerId,
        localId: target.localId,
        path: target.path,
        code: 'schema-not-regular-file',
        message: `provider "${target.providerId}" settingsSchema "${target.path}" must be a regular file`,
      })
      continue
    }
    if (info.size > maxBytes) {
      issues.push({
        providerId: target.providerId,
        localId: target.localId,
        path: target.path,
        code: 'schema-too-large',
        message: `provider "${target.providerId}" settingsSchema "${target.path}" exceeds ${String(maxBytes)} bytes (${String(info.size)} bytes)`,
      })
      continue
    }
    let buffer: Buffer
    try {
      buffer = readFileSync(realFile)
    } catch (error) {
      pathIssueOf(target, error, issues)
      continue
    }
    const schema = jsonIssueOf(target, buffer, maxBytes, issues)
    if (schema !== undefined) schemas.set(target.providerId, schema)
  }
  return { schemas, issues }
}
