/**
 * Maven profile 选择状态的 **host 持久化**（D-B6-1）。
 *
 * 从 `service.ts` 抽出来（B10 非阻塞遗留：「16 的 profile 文件 I/O 缺 fake fs
 * 单测」）：`MavenService` 只做 Remote 声明与 pom 对账，文件的读/写/原子替换在这里，
 * 这样单测可以注入内存假 fs 覆盖「空文件 / 坏 JSON / 缺字段 / 写失败」这些
 * **只有 I/O 层才会出**的分支（`test/maven.test.mjs` 的 host I/O 段）。
 *
 * ## 文件形状
 *
 * ```json
 * { "<workspaceRoot>": { "selected": ["dev"], "disabled": ["prod"] } }
 * ```
 *
 * key 是**工作区根**：同一台机器上不同工程各自记一份（D-B6-1）。读的容错口径与
 * 拆分前完全一致：读不到 / 坏 JSON / 不是对象 → 当空（**不许炸面板**）；
 * `selected` / `disabled` 里非字符串的元素丢掉（手改过文件也不能把 UI 弄崩）。
 *
 * ## 为什么留一个测试用的路径 seam
 *
 * 默认路径是用户 home 下的 `~/.dsh/dshIDE/maven-profiles.json`。单测不能碰真实
 * home（会读到开发机上的真实选择、写脏文件），也不该为了测试改服务接口形状 ——
 * 所以只加一个**环境变量**覆盖（`DSH_DEVTOOLS_MAVEN_PROFILES`），与
 * `maven/dependency-cache.ts` 的 `DSH_DEVTOOLS_DEPENDENCY_CACHE` 同一套做法：
 * 生产不设 = 默认行为一字不变。
 */
import { promises as nodeFs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ideHomeDirOf } from '@zhangzhian/dsh-ide-shared/ide-home'

/** 覆盖 profile 文件路径的环境变量（测试 / 隔离 profile 用；生产不设）。 */
export const PROFILE_FILE_ENV = 'DSH_DEVTOOLS_MAVEN_PROFILES'

/** 一个工作区的 Maven 偏好（与 `contract.ts` 的 `MavenProfilesView` 子集同形）。 */
export interface ProfileSelectionState {
  /** 显式启用的 profile id（`-P id`）。 */
  readonly selected: readonly string[]
  /** 显式停用的 profile id（`-P !id`；只对 activeByDefault 的才有意义）。 */
  readonly disabled: readonly string[]
  /** 「跳过测试」开关（执行时追加 `-DskipTests`）。 */
  readonly skipTests: boolean
}

/** 持久化文件里的一整行（key = workspace root）。 */
export type ProfileStateFile = Record<
  string,
  { selected: string[]; disabled: string[]; skipTests?: boolean }
>

/**
 * profile 文件需要的最小文件 I/O 能力。
 *
 * `node:fs/promises` 天然满足；测试注入内存实现。刻意只列本模块用到的四个方法
 * （不抄整个 `typeof nodeFs`）—— 接口越窄，假 fs 越不可能"测过了但真实现不是这样"。
 */
export interface ProfileStoreFs {
  readFile(file: string, encoding: 'utf8'): Promise<string>
  writeFile(file: string, data: string, encoding: 'utf8'): Promise<void>
  mkdir(directory: string, options: { recursive: true }): Promise<unknown>
  rename(from: string, to: string): Promise<void>
}

/** {@link createProfileStore} 的可选项（默认值 = 真实 home + node:fs）。 */
export interface ProfileStoreOptions {
  /** 持久化文件的绝对路径；默认 {@link defaultProfileFilePath}。 */
  readonly file?: string
  /** 文件 I/O；默认 `node:fs/promises`。 */
  readonly fs?: ProfileStoreFs
}

/** profile 状态文件读写面。 */
export interface ProfileStore {
  /** 生效的持久化文件路径。 */
  readonly file: string
  /** 读全量（读不到 / 坏文件 → `{}`，不抛）。 */
  readAll(): Promise<ProfileStateFile>
  /**
   * 读一个工作区的偏好（缺字段 / 非字符串项 → 空/丢弃；缺 `skipTests` → false）。
   * @param root - 工作区根。
   * @returns 选中/停用 + 跳过测试开关。
   */
  read(root: string): Promise<ProfileSelectionState>
  /** 原子写回全量（`mkdir -p` → `.tmp` → `rename`）；失败**向上抛**给 Remote 层。 */
  write(all: ProfileStateFile): Promise<void>
}

/** 默认实现：`node:fs/promises`。 */
const NODE_FS: ProfileStoreFs = {
  readFile: (file, encoding) => nodeFs.readFile(file, encoding),
  writeFile: async (file, data, encoding) => {
    await nodeFs.writeFile(file, data, encoding)
  },
  mkdir: async (directory, options) => {
    await nodeFs.mkdir(directory, options)
  },
  rename: (from, to) => nodeFs.rename(from, to),
}

/**
 * 默认的 profile 持久化文件路径：`~/.dsh/dshIDE/maven-profiles.json`。
 *
 * 环境变量 `DSH_DEVTOOLS_MAVEN_PROFILES` 存在时用它（测试指向临时文件）。
 * @returns 绝对路径。
 */
export function defaultProfileFilePath(): string {
  const override = process.env[PROFILE_FILE_ENV]
  if (override !== undefined && override !== '') return override
  return path.join(ideHomeDirOf(os.homedir()), 'maven-profiles.json')
}

/**
 * 把任意 JSON 值收敛成 `string[]`（非数组 → 空；非字符串项丢掉）。
 * @param value - 原始值。
 * @returns 干净字符串数组。
 */
function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

/**
 * 造一个 profile 状态读写面。
 * @param options - 路径 / fs 注入（默认生产行为）。
 * @returns 读写面。
 */
export function createProfileStore(options: ProfileStoreOptions = {}): ProfileStore {
  const file = options.file ?? defaultProfileFilePath()
  const fs = options.fs ?? NODE_FS
  return {
    file,
    async readAll() {
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf8'))
        // 数组 / null / 原始值都不算状态文件（手改坏了就重新开始，不炸面板）。
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
        return parsed as ProfileStateFile
      } catch {
        return {}
      }
    },
    async read(root) {
      const all = await this.readAll()
      const entry: unknown = all[root]
      const record =
        typeof entry === 'object' && entry !== null && !Array.isArray(entry)
          ? (entry as { selected?: unknown; disabled?: unknown })
          : undefined
      return {
        selected: stringList(record?.selected),
        disabled: stringList(record?.disabled),
        // 旧文件没有这个字段 → false（默认不跳测试）；手改坏的值也按 false。
        skipTests: (record as { skipTests?: unknown } | undefined)?.skipTests === true,
      }
    },
    async write(all) {
      // 原子写：先写同目录 `.tmp` 再 rename。写一半崩掉不会留下半个 JSON
      // （rename 失败时旧文件原样保留，错误向上抛给 Remote 层报「保存失败」）。
      await fs.mkdir(path.dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      await fs.writeFile(tmp, JSON.stringify(all, null, 2), 'utf8')
      await fs.rename(tmp, file)
    },
  }
}
