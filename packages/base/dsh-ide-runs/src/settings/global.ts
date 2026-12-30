/**
 * **用户级全局设置**（ADR-0021 / 票 02）：跨工作区共享的工具链默认值与插件设置。
 *
 * ## 为什么不是项目配置
 *
 * `.dshremote/project.json` 是**每工作区**的用户选择；「这台机器默认用哪个 JDK」
 * 必须跨工作区共享，否则每开一个新项目都要重配。全局设置是项目配置的下层：
 *
 * ```
 * 运行配置 > 项目配置 > 全局设置 > 环境变量 > 系统探测 > 产品安装
 * ```
 *
 * ## 形状与安全边界
 *
 * ```json
 * { "version": 1, "values": { "jdk.path": "/path/to/jdk" } }
 * ```
 *
 * - **单写者**：只有 `RunsService` 调 {@link writeGlobalSettings}，插件不碰文件；
 * - **原子写**：临时文件 + rename，半截文件不会成为下一次读取的输入；
 * - **未知键保留**：旧版本/被禁用的插件写的键，新版本读不懂也要原样留下；
 * - **有界**：键与值都有长度上限，避免异常请求把文件撑大；
 * - **损坏降级**：JSON 坏 / 结构不对 → 空表 + 诊断，设置页可读，不白屏；
 * - **密钥不进这里**：`secret` 字段由后续的凭据存储承接，本模块不认识密钥。
 *
 * 本模块是纯文件/纯函数，不依赖 cordis，便于单测与服务复用。
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { defaultIdeHomeDir } from '@zhangzhian/dsh-ide-shared/ide-home'
import type { GlobalSettingsPatch, GlobalSettingsView } from './contract.js'

/** 全局设置文件的结构版本。 */
export const GLOBAL_SETTINGS_VERSION = 1

/** 默认落点（与其它 devtools 机器级缓存同目录）。 */
export const GLOBAL_SETTINGS_FILE = join(defaultIdeHomeDir(), 'settings.json')

/** 一个键的最大长度。 */
export const MAX_KEY_CHARS = 128

/** 一个值的最大长度（路径 / 命令 / 枚举值足够）。 */
export const MAX_VALUE_CHARS = 4096

/** 全局设置文件本体。 */
export interface GlobalSettingsFile {
  readonly version: typeof GLOBAL_SETTINGS_VERSION
  readonly values: Readonly<Record<string, string>>
}

/** 读取结果（文件不存在 = 空表 + exists=false）。 */
export interface GlobalSettingsRead {
  readonly file: GlobalSettingsFile
  readonly exists: boolean
  readonly diagnostics: readonly string[]
}

/** 空设置。 */
export const EMPTY_GLOBAL_SETTINGS: GlobalSettingsFile = Object.freeze({
  version: GLOBAL_SETTINGS_VERSION,
  values: Object.freeze({}),
})

/**
 * 键是否合法。
 *
 * 允许 `jdk.path` / `python.packageManager` 这类小写开头、点分段、段内字母数字的键；
 * 不允许空白、`..`、斜杠等文件/路径语义字符。
 * @param key - 候选键。
 * @returns 合法时 true。
 */
export function isGlobalSettingsKey(key: string): boolean {
  return key.length > 0 && key.length <= MAX_KEY_CHARS && /^[a-z][a-zA-Z0-9-]*(?:\.[a-zA-Z0-9-]+)*$/u.test(key)
}

/**
 * 归一化一个任意 JSON 值。
 *
 * 只做三件事：版本认不出就按当前版本读；`values` 里非字符串或非法键丢弃并记诊断；
 * 合法键值原样保留（未知键也保留，这是跨版本兼容的边界）。
 * @param value - 文件解析后的值。
 * @returns 归一化结果 + 诊断。
 */
export function normalizeGlobalSettings(value: unknown): {
  readonly file: GlobalSettingsFile
  readonly diagnostics: readonly string[]
} {
  const diagnostics: string[] = []
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { file: EMPTY_GLOBAL_SETTINGS, diagnostics: ['invalid-structure'] }
  }
  const raw = value as { readonly version?: unknown; readonly values?: unknown }
  if (raw.version !== undefined && raw.version !== GLOBAL_SETTINGS_VERSION) {
    diagnostics.push('unknown-version')
  }
  if (raw.values === null || typeof raw.values !== 'object' || Array.isArray(raw.values)) {
    return { file: EMPTY_GLOBAL_SETTINGS, diagnostics: [...diagnostics, 'invalid-values'] }
  }
  const values: Record<string, string> = {}
  for (const [key, entry] of Object.entries(raw.values as Record<string, unknown>)) {
    if (!isGlobalSettingsKey(key)) {
      diagnostics.push(`invalid-key:${key}`)
      continue
    }
    if (typeof entry !== 'string') {
      diagnostics.push(`invalid-value:${key}`)
      continue
    }
    if (entry.length > MAX_VALUE_CHARS) {
      diagnostics.push(`value-too-long:${key}`)
      continue
    }
    values[key] = entry
  }
  return { file: { version: GLOBAL_SETTINGS_VERSION, values }, diagnostics }
}

/**
 * 应用一次补丁（纯函数，不写盘）。
 *
 * `set` 的值为空串 = 删除；`remove` 里的键也删除。返回新对象，不修改入参。
 * @param current - 当前设置。
 * @param patch - 补丁。
 * @returns 新设置。
 */
export function applyGlobalSettingsPatch(
  current: GlobalSettingsFile,
  patch: GlobalSettingsPatch,
): GlobalSettingsFile {
  const values: Record<string, string> = { ...current.values }
  for (const [key, value] of Object.entries(patch.set ?? {})) {
    if (!isGlobalSettingsKey(key)) continue
    const trimmed = value.trim()
    if (trimmed === '') delete values[key]
    else if (trimmed.length <= MAX_VALUE_CHARS) values[key] = trimmed
  }
  for (const key of patch.remove ?? []) {
    if (isGlobalSettingsKey(key)) delete values[key]
  }
  return { version: GLOBAL_SETTINGS_VERSION, values }
}

/**
 * 旧位置的覆盖值 → 全局键。
 *
 * 本版本只迁移 JDK（`runs.devJavaPath`）。Maven / Gradle 在票 04 接入。
 * 只返回**还没在 values 里**的键；调用方用它与全局值合并做「展示/导入」。
 * @param values - 当前全局值。
 * @param legacy - 旧字段。
 * @returns 待提示的旧键值。
 */
export function legacyGlobalSettingsOf(
  values: Readonly<Record<string, string>>,
  legacy: { readonly devJavaPath?: string | undefined },
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {}
  const jdk = legacy.devJavaPath?.trim() ?? ''
  if (jdk !== '' && (values['jdk.path'] ?? '').trim() === '') out['jdk.path'] = jdk
  return out
}

/**
 * 读设置文件。
 *
 * 文件不存在 → 空表 + `exists: false`（不是错误）；读失败/坏 JSON → 空表 + 诊断。
 * @param file - 设置文件路径（测试可注入临时路径）。
 * @returns 读取结果。
 */
export async function readGlobalSettings(file: string = GLOBAL_SETTINGS_FILE): Promise<GlobalSettingsRead> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (cause) {
    const code = (cause as { readonly code?: string }).code
    if (code === 'ENOENT') return { file: EMPTY_GLOBAL_SETTINGS, exists: false, diagnostics: [] }
    return { file: EMPTY_GLOBAL_SETTINGS, exists: false, diagnostics: ['unreadable'] }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { file: EMPTY_GLOBAL_SETTINGS, exists: true, diagnostics: ['invalid-json'] }
  }
  const normalized = normalizeGlobalSettings(parsed)
  return { file: normalized.file, exists: true, diagnostics: normalized.diagnostics }
}

/**
 * 原子写设置文件。
 *
 * 先写同目录临时文件再 rename；失败时尽力删掉临时文件，原文件不动。
 * @param file - 设置文件路径。
 * @param settings - 要写的设置。
 */
export async function writeGlobalSettings(
  file: string,
  settings: GlobalSettingsFile,
): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`
  const body = `${JSON.stringify({ version: GLOBAL_SETTINGS_VERSION, values: settings.values }, null, 2)}\n`
  try {
    await writeFile(temp, body, { encoding: 'utf8', mode: 0o600 })
    await rename(temp, file)
  } catch (cause) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw cause
  }
}

/**
 * 造一份设置页视图。
 * @param read - 读取结果。
 * @param path - 设置文件路径。
 * @param legacy - 旧字段。
 * @returns 视图。
 */
export function globalSettingsViewOf(
  read: GlobalSettingsRead,
  path: string,
  legacy: { readonly devJavaPath?: string | undefined },
): GlobalSettingsView {
  return {
    path,
    exists: read.exists,
    values: read.file.values,
    legacy: legacyGlobalSettingsOf(read.file.values, legacy),
    diagnostics: read.diagnostics,
  }
}
