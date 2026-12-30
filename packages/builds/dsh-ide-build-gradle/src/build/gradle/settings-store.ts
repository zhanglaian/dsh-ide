/**
 * **Gradle 工具窗的工作区设置**：`<root>/.dshremote/gradle/settings.json`。
 *
 * 目前只有一项 `offline` —— 工具窗工具栏上的「离线模式」开关（IDEA 的
 * Toggle Offline Mode）。它是**这个工作区**的开关（同一个工程离线、别的工程在线
 * 是合法状态），所以跟工作区走，而不是全局偏好。
 *
 * 读容错（缺文件 / 坏 JSON / 字段类型不对 → 默认值）、写原子（tmp + rename）：
 * 开关本身不该因为一个坏文件变成"点不动"。
 */
import { promises as nodeFs } from 'node:fs'
import path from 'node:path'

/** 设置文件名（工作区相对）。 */
export const GRADLE_SETTINGS_FILE = 'settings.json'
/** 设置目录（工作区相对）。 */
export const GRADLE_SETTINGS_DIR = '.dshremote/gradle'

/** 需要的最小文件 I/O 能力（`node:fs/promises` 天然满足；测试注入内存实现）。 */
export interface GradleSettingsFs {
  readFile(file: string, encoding: 'utf8'): Promise<string>
  writeFile(file: string, data: string, encoding: 'utf8'): Promise<void>
  mkdir(directory: string, options: { recursive: true }): Promise<unknown>
  rename(from: string, to: string): Promise<void>
}

/** 默认实现：`node:fs/promises`。 */
const NODE_FS: GradleSettingsFs = {
  readFile: (file, encoding) => nodeFs.readFile(file, encoding),
  writeFile: async (file, data, encoding) => {
    await nodeFs.writeFile(file, data, encoding)
  },
  mkdir: async (directory, options) => {
    await nodeFs.mkdir(directory, options)
  },
  rename: (from, to) => nodeFs.rename(from, to),
}

/** 工作区级设置（缺省 = 全部关闭）。 */
export interface GradleWorkspaceSettings {
  /** 离线模式：所有 Gradle 命令都带 `--offline`。 */
  readonly offline: boolean
}

/** 设置文件路径。 */
export function gradleSettingsFile(root: string): string {
  return path.join(root, GRADLE_SETTINGS_DIR, GRADLE_SETTINGS_FILE)
}

/**
 * 把任意值规范化成工作区设置（未知字段丢掉；类型不对当默认值）。
 * @param value - 解析出来的 JSON。
 * @returns 设置。
 */
export function normalizeGradleWorkspaceSettings(value: unknown): GradleWorkspaceSettings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { offline: false }
  const record = value as Record<string, unknown>
  return { offline: record.offline === true }
}

/**
 * 读工作区设置（文件不存在 / 坏 JSON → 默认值，不抛）。
 * @param input - 工作区根 / 文件 I/O（测试注入）。
 * @returns 设置。
 */
export async function readGradleWorkspaceSettings(input: {
  readonly root: string
  readonly fs?: GradleSettingsFs
}): Promise<GradleWorkspaceSettings> {
  const fs = input.fs ?? NODE_FS
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(gradleSettingsFile(input.root), 'utf8'))
    return normalizeGradleWorkspaceSettings(parsed)
  } catch {
    return { offline: false }
  }
}

/**
 * 写工作区设置（原子写；失败向上抛 —— 开关是显式动作，用户要知道没写进去）。
 * @param input - 工作区根 / 设置 / 文件 I/O。
 */
export async function writeGradleWorkspaceSettings(input: {
  readonly root: string
  readonly settings: GradleWorkspaceSettings
  readonly fs?: GradleSettingsFs
}): Promise<GradleWorkspaceSettings> {
  const fs = input.fs ?? NODE_FS
  const normalized = normalizeGradleWorkspaceSettings(input.settings)
  const file = gradleSettingsFile(input.root)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  await fs.writeFile(tmp, JSON.stringify(normalized, null, 2), 'utf8')
  await fs.rename(tmp, file)
  return normalized
}
