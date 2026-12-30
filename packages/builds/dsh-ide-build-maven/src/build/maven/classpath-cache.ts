/**
 * **dev classpath 解析结果的磁盘缓存**（票 09 / ADR-0002）。
 *
 * 首次 `mvn dependency:build-classpath` 要几秒到几十秒（多模块 + 大量依赖）；
 * 同一工作区的第二次启动不该再等一遍。缓存分两层设计：
 *
 * 1. **纯 key**：`classpathCacheFileName(parts)` —— 工作区 + boot 模块 + 所有 pom 的
 *    **内容**指纹 + 工具链（maven + JAVA_HOME）。纯函数，可单测「同输入稳定 /
 *    pom 变化换 key / JDK 变化换 key」。
 * 2. **IO 薄层**：`readClasspathCache` / `writeClasspathCache` + `classpathCacheDir()`
 *    （测试用 `DSH_DEVTOOLS_CLASSPATH_CACHE` 指向临时目录，不污染用户缓存）。
 *
 * 为什么用**内容**指纹而不是 mtime/size：`git checkout` 会把 mtime 全刷新但内容没变
 * （会白丢缓存）；反过来"内容改了但 mtime 没变"（某些构建工具写文件）会拿到过期
 * classpath —— 后者是正确性问题，只能靠内容 hash。
 *
 * ## 为什么还要在缓存里存 stamp（方案 B，2026-11-20）
 *
 * 光有 key 还不够：`mvn -pl <boot> dependency:build-classpath` 解析时，**兄弟模块的
 * 依赖是从本地仓库里 install 出来的 POM 读的**，而 `mvn install` 会改写这些 POM/JAR，
 * 工作区 pom 却一个字都没变。只按 pom 内容做 key，install 之后缓存照旧命中，
 * classpath 保持旧状态。真实事故：钉钉模块的仓库 POM 修好后重新 install，devtools
 * 仍复用"缺 `com.aliyun:tea`"的旧清单，启动直接
 * `NoClassDefFoundError: com/aliyun/tea/TeaException`。
 *
 * 所以解析成功后，把**用到的 reactor jar / 同名 `.pom` 的 mtime + size** 一起写进缓存
 * （`ClasspathCacheStamp`）；读缓存时逐个 stat 校验，任何一项变了（install 重写）
 * 就当作未命中、重新解析。校验成本是几十次 stat（毫秒级），远低于重跑一次 Maven
 * （本机实测约 5s）。
 *
 * ## 缓存版本
 *
 * `CACHE_VERSION` 是结构版本：旧版本文件一律视为未命中（只多花一次解析），
 * 不做迁移。v3 起「记录里没有 stamps」也算未命中 —— 无法校验的清单不能信任。
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { ideCacheDirOf } from '@zhangzhian/dsh-ide-shared/ide-home'

/** 缓存格式版本：换结构时改它（旧文件自然失效，不需要迁移）。 */
const CACHE_VERSION = 3

/** 一份 classpath 缓存的身份。 */
export interface ClasspathCacheKeyParts {
  /** 工作区根（绝对路径）。 */
  readonly root: string
  /** boot 模块（工作区相对；根模块空串）。 */
  readonly module: string
  /** 所有相关 pom 的**内容**指纹（由 `readPoms` 哈希出来）。 */
  readonly fingerprint: string
  /** 工具链指纹（maven + JAVA_HOME；换 JDK/Maven 必须重新解析）。 */
  readonly toolchainKey: string
}

/**
 * 解析输入的文件状态：`mvn install` 改写这些文件后，缓存必须失效。
 *
 * 只记录 **reactor 模块**在本地仓库里的 jar 与同名 `.pom`（第三方 jar 的路径
 * 由 pom 版本决定，已经进 key 了；SNAPSHOT 原地更新不影响清单）。
 */
export interface ClasspathCacheStamp {
  /** 文件绝对路径。 */
  readonly path: string
  /** 修改时间（毫秒，取整避免浮点漂移）。 */
  readonly mtimeMs: number
  /** 文件字节数。 */
  readonly size: number
}

/** 缓存文件的磁盘结构。 */
interface ClasspathCacheRecord {
  readonly version: number
  readonly entries: readonly string[]
  readonly stamps?: readonly ClasspathCacheStamp[]
}

/** 命中/未命中计数（排查"为什么又慢"、也给测试断言用）。 */
export const classpathCacheStats = { hits: 0, misses: 0 }

/**
 * classpath 缓存目录。
 * @returns 绝对目录（可用 `DSH_DEVTOOLS_CLASSPATH_CACHE` 覆盖）。
 */
export function classpathCacheDir(): string {
  return process.env.DSH_DEVTOOLS_CLASSPATH_CACHE ?? path.join(ideCacheDirOf(os.homedir()), 'classpath')
}

/**
 * 缓存 key（**纯函数**）。
 * @param parts - 身份字段。
 * @returns sha1 摘要（不含版本号，版本只在文件名里）。
 */
export function classpathCacheKey(parts: ClasspathCacheKeyParts): string {
  const payload = `${parts.root}|${parts.module}|${parts.fingerprint}|${parts.toolchainKey}`
  return createHash('sha1').update(payload).digest('hex')
}

/**
 * 缓存文件名（**纯函数**）。
 * @param parts - 身份字段。
 * @returns 文件名。
 */
export function classpathCacheFileName(parts: ClasspathCacheKeyParts): string {
  return `v${String(CACHE_VERSION)}-${classpathCacheKey(parts)}.json`
}

/**
 * 判断一个 JSON 值是不是合法的 stamp。
 * @param value - 待检查的值。
 * @returns 是 stamp 时为 true。
 */
function isStamp(value: unknown): value is ClasspathCacheStamp {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.path === 'string' &&
    typeof record.mtimeMs === 'number' &&
    Number.isFinite(record.mtimeMs) &&
    typeof record.size === 'number' &&
    Number.isFinite(record.size)
  )
}

/**
 * 读取一个文件当前的 stamp。
 *
 * 文件不存在（或不是普通文件）时返回 undefined —— 调用方据此判断"这一项不可校验"，
 * 与"校验失败"要分开：写缓存时拿不到 stamp 只是少一条，读缓存时 stamp 对应的文件
 * 消失则说明 install/清理动过仓库，必须重算。
 * @param target - 文件绝对路径。
 * @returns stamp 或 undefined。
 */
export async function readFileStamp(target: string): Promise<ClasspathCacheStamp | undefined> {
  try {
    const info = await fs.stat(target)
    if (!info.isFile()) return undefined
    return { path: target, mtimeMs: Math.round(info.mtimeMs), size: info.size }
  } catch {
    return undefined
  }
}

/**
 * 校验所有 stamp 是否仍与磁盘一致。
 * @param stamps - 缓存里记录的状态。
 * @returns 全部一致时为 true；任一文件消失/变化为 false。
 */
async function stampsMatch(stamps: readonly ClasspathCacheStamp[]): Promise<boolean> {
  for (const stamp of stamps) {
    const current = await readFileStamp(stamp.path)
    if (current === undefined) return false
    if (current.mtimeMs !== stamp.mtimeMs || current.size !== stamp.size) return false
  }
  return true
}

/**
 * 读缓存。
 *
 * 版本不符、结构损坏、或 stamp 校验失败都返回 undefined（= 未命中）。
 * @param file - 缓存文件绝对路径。
 * @returns 条目；没有/坏了/输入变了返回 undefined。
 */
export async function readClasspathCache(file: string): Promise<string[] | undefined> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const record = parsed as { version?: unknown; entries?: unknown; stamps?: unknown }
    if (record.version !== CACHE_VERSION) return undefined
    if (!Array.isArray(record.entries) || record.entries.some((entry) => typeof entry !== 'string')) return undefined
    /*
     * ★ 「没有 stamps」= 不可校验 = 未命中。
     *
     * v2 早期的写入路径按 `artifactIds.size === 0` 直接省略 stamps，写出来的记录
     * 永远命中、永远不失效（真机上就躺着一条 word2pdf 的 6 个月旧清单）。一个
     * 无法校验的 classpath 清单比重新解析贵得多：它会让"模块整块消失"这种故障
     * 反复出现，而重算只要几秒。所以这里宁可当未命中。
     */
    if (record.stamps === undefined) return undefined
    if (!Array.isArray(record.stamps) || !record.stamps.every(isStamp)) return undefined
    // ★ 方案 B 的核心：install 改写过 reactor jar/pom 就当作未命中。
    if (!(await stampsMatch(record.stamps))) return undefined
    return record.entries as string[]
  } catch {
    return undefined
  }
}

/**
 * 写缓存（失败不阻塞启动：缓存是加速项，不是正确性前提）。
 * @param file - 缓存文件绝对路径。
 * @param entries - classpath 条目。
 * @param stamps - 解析输入的文件状态；省略时写成「无 stamp」，读回时按未命中处理
 *   （v3 语义：不可校验 = 不可复用）。
 */
export async function writeClasspathCache(
  file: string,
  entries: readonly string[],
  stamps?: readonly ClasspathCacheStamp[],
): Promise<void> {
  try {
    await fs.mkdir(path.dirname(file), { recursive: true })
    const record: ClasspathCacheRecord = {
      version: CACHE_VERSION,
      entries: [...entries],
      ...(stamps === undefined ? {} : { stamps: [...stamps] }),
    }
    await fs.writeFile(file, JSON.stringify(record), 'utf8')
  } catch {
    /* 缓存不可写只影响下次启动速度 */
  }
}

/**
 * 「命中就返回、没有就解析并写回」的通用包装。
 *
 * @param file - 缓存文件绝对路径。
 * @param compute - 未命中时的解析函数（返回条目；返回 undefined 表示解析失败、不写缓存）。
 * @param stampEntries - 解析成功后生成 stamp（校验输入文件状态）；省略时只按版本/key 命中。
 * @returns classpath 条目。
 */
export async function cachedClasspath(
  file: string,
  compute: () => Promise<string[] | undefined>,
  stampEntries?: (entries: readonly string[]) => Promise<readonly ClasspathCacheStamp[]>,
): Promise<string[]> {
  const cached = await readClasspathCache(file)
  if (cached !== undefined) {
    classpathCacheStats.hits += 1
    return cached
  }
  classpathCacheStats.misses += 1
  const entries = await compute()
  /*
   * 解析失败（Maven 报错后返回空数组）不写缓存：写进去等于把"空清单"钉死，
   * 之后每次启动都命中它、再也不重算。宁可下次再花几秒。
   */
  if (entries === undefined || entries.length === 0) return entries ?? []
  const stamps = stampEntries === undefined ? undefined : await stampEntries(entries).catch(() => undefined)
  await writeClasspathCache(file, entries, stamps)
  return entries
}
