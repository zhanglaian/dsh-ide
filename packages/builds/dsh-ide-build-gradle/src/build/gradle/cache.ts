/**
 * **Gradle 模型缓存**（票 03）：`<root>/.dshremote/gradle/model.json`。
 *
 * 为什么要缓存：`gradleModel` 一次冷启动几秒、热 daemon 0.3s；面板每次打开/切回
 * 都跑一遍没有意义。缓存键是**内容指纹**而不是 mtime —— `git checkout` 会刷新
 * mtime 但内容没变（那是假失效），而内容改了 mtime 没变时必须失效。
 *
 * 缓存只是加速项：读不到 / 坏 JSON / 写失败都静默退化成"重新跑一次"，
 * 绝不能因为缓存文件坏掉就让面板打不开。
 */
import { createHash } from 'node:crypto'
import { promises as nodeFs } from 'node:fs'
import path from 'node:path'
import { readFileIfPresent, type FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import { projectPathsOfSettings } from '../../project-paths.js'
import type { GradleModel } from '../../contract.js'

/** 缓存文件格式版本（形状变了就换版本号，旧文件自然失效）。 */
export const GRADLE_CACHE_VERSION = 3
/** 缓存目录（工作区相对）。 */
export const GRADLE_CACHE_DIR = '.dshremote/gradle'
/** 模型缓存文件名。 */
export const GRADLE_CACHE_FILE = 'model.json'

/** 一份影响模型解析的构建文件（相对路径 + 内容）。 */
export interface GradleBuildFileInput {
  readonly path: string
  readonly text: string
}

/** 指纹输入。 */
export interface GradleFingerprintInput {
  readonly files: readonly GradleBuildFileInput[]
  readonly command: string
  /** 离线模式影响「能不能解析出同样的模型」，进指纹（在线/离线各一份缓存）。 */
  readonly offline?: boolean
}

/**
 * 模型缓存文件路径。
 * @param root - 工作区根。
 * @returns 绝对路径。
 */
export function gradleCacheFile(root: string): string {
  return path.join(root, GRADLE_CACHE_DIR, GRADLE_CACHE_FILE)
}

/**
 * 内容指纹：构建文件（路径 + 内容）+ 命令。
 *
 * 文件集合按路径排序后一起哈希：同一组文件的遍历顺序可能变（模块发现顺序），
 * 但指纹不该因为这个抖动。
 * @param input - 构建文件与命令。
 * @returns sha256 十六进制。
 */
export function fingerprintOf(input: GradleFingerprintInput): string {
  const hash = createHash('sha256')
  hash.update(`gradle-model-v${String(GRADLE_CACHE_VERSION)}\u0000`)
  const files = [...input.files].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  for (const file of files) hash.update(`${file.path}\u0000${file.text}\u0000`)
  hash.update(`command=${input.command}\u0000`)
  hash.update(`offline=${input.offline === true ? '1' : '0'}\u0000`)
  return hash.digest('hex')
}

/** 根项目与所有 include 出来的模块的构建文件（只读存在的；缺文件不是错误）。 */
const ROOT_BUILD_FILES = [
  'settings.gradle',
  'settings.gradle.kts',
  'build.gradle',
  'build.gradle.kts',
  'gradle.properties',
  'gradle/wrapper/gradle-wrapper.properties',
  'gradle/libs.versions.toml',
] as const

/**
 * 收集指纹输入：根构建文件 + `include` 出来的模块 build 文件。
 * @param root - 工作区根。
 * @param fs - 工作区文件系统。
 * @param signal - 取消信号。
 * @returns 存在且可读的构建文件（相对路径 + 文本）。
 */
export async function buildFileInputsOf<T>(
  root: string,
  fs: FsLike<T>,
  signal?: AbortSignal,
): Promise<GradleBuildFileInput[]> {
  const candidates: string[] = [...ROOT_BUILD_FILES]
  for (const settingsFile of ['settings.gradle', 'settings.gradle.kts']) {
    const text = await readFileIfPresent(fs, root, settingsFile, signal)
    if (text === undefined) continue
    for (const project of projectPathsOfSettings(text)) {
      if (project.dir === '') continue
      candidates.push(`${project.dir}/build.gradle`, `${project.dir}/build.gradle.kts`)
    }
    break
  }
  const inputs: GradleBuildFileInput[] = []
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue
    seen.add(candidate)
    const text = await readFileIfPresent(fs, root, candidate, signal)
    if (text !== undefined) inputs.push({ path: candidate, text })
  }
  return inputs
}

/** 缓存文件需要的最小 I/O 能力（`node:fs/promises` 天然满足；测试注入内存实现）。 */
export interface GradleCacheFs {
  readFile(file: string, encoding: 'utf8'): Promise<string>
  writeFile(file: string, data: string, encoding: 'utf8'): Promise<void>
  mkdir(directory: string, options: { recursive: true }): Promise<unknown>
  rename(from: string, to: string): Promise<void>
}

/** 默认实现：`node:fs/promises`。 */
const NODE_FS: GradleCacheFs = {
  readFile: (file, encoding) => nodeFs.readFile(file, encoding),
  writeFile: async (file, data, encoding) => {
    await nodeFs.writeFile(file, data, encoding)
  },
  mkdir: async (directory, options) => {
    await nodeFs.mkdir(directory, options)
  },
  rename: (from, to) => nodeFs.rename(from, to),
}

/** 缓存读写面。 */
export interface GradleModelCache {
  /** 生效的缓存文件路径。 */
  readonly file: string
  /** 读（指纹不匹配 / 文件坏 / 读失败 → undefined）。 */
  read(fingerprint: string): Promise<GradleModel | undefined>
  /** 原子写（失败静默：缓存不阻塞面板）。 */
  write(fingerprint: string, model: GradleModel): Promise<void>
}

/** 缓存条目 JSON 形状。 */
interface GradleCacheEntry {
  readonly version: number
  readonly fingerprint: string
  readonly model: GradleModel
}

/** 是不是一个可信的模型对象（字段类型抽检；缺字段当坏缓存）。 */
function isGradleModel(value: unknown): value is GradleModel {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    Array.isArray(record.projects) &&
    Array.isArray(record.configurations) &&
    Array.isArray(record.warnings) &&
    typeof record.commandSource === 'string' &&
    typeof record.commandLabel === 'string' &&
    typeof record.fetchedAt === 'number'
  )
}

/**
 * 造模型缓存读写面。
 * @param options - 文件路径 / 文件 I/O（默认生产路径与 node:fs）。
 * @returns 读写面。
 */
export function createGradleModelCache(options: {
  readonly file: string
  readonly fs?: GradleCacheFs
}): GradleModelCache {
  const fs = options.fs ?? NODE_FS
  return {
    file: options.file,
    async read(fingerprint) {
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(options.file, 'utf8'))
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
        const entry = parsed as Partial<GradleCacheEntry>
        if (entry.version !== GRADLE_CACHE_VERSION) return undefined
        if (entry.fingerprint !== fingerprint) return undefined
        return isGradleModel(entry.model) ? entry.model : undefined
      } catch {
        return undefined
      }
    },
    async write(fingerprint, model) {
      try {
        await fs.mkdir(path.dirname(options.file), { recursive: true })
        const entry: GradleCacheEntry = { version: GRADLE_CACHE_VERSION, fingerprint, model }
        const tmp = `${options.file}.tmp`
        await fs.writeFile(tmp, JSON.stringify(entry), 'utf8')
        await fs.rename(tmp, options.file)
      } catch {
        // 磁盘满 / 只读工作区 / 并发写：缓存没写成不影响下次重新跑。
      }
    },
  }
}
