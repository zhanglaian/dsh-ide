/**
 * **Java dev loop：项目模型与 classpath 组装**（票 13b 从 core 整体迁入）。
 *
 * ## 和 `spring-boot:run` 的区别
 *
 * `spring-boot:run` 的 classpath 里，兄弟模块是**本地仓库里的 jar**；改源码
 * 不 `install` 就不会变。开发模式反过来：**boot 模块依赖到的模块**都用
 * `target/classes` 目录进 classpath，它们自己的仓库 jar 从依赖列表里剔掉。这样：
 *
 * - DevTools 看到的每个模块都是"目录"，都会进 restart classloader；
 * - 改 `ruoyi-common` 也能触发 `ruoyi-admin` 的热更；
 * - 不需要 `mvn install`。
 *
 * ## 单一事实源：reactor 图（2026-11，IDEA 化）
 *
 * 「哪些模块用目录」「哪些 jar 该剔」必须来自**同一张图** —— 工作区 pom 声明出来的
 * 依赖边，从 boot 模块做可达性分析（`reactor-graph.ts`）。旧实现让目录来自
 * `dependency:tree`、剔除按"工作区所有模块"算，两边一不一致就会有模块整块消失。
 * 现在图是唯一来源，所以两边不可能不一致，也不再需要 `dependency:tree`。
 *
 * ## 唯一的不变量：一个模块在 classpath 上恰好一次
 *
 * 每个工作区模块要么以 `target/classes` 出现、要么以仓库 jar 出现，**不能两次、
 * 也不能零次**。零次是最坏的一种：类在编译期可见、运行期整块消失，报出来的是
 * 某个父类 `.class` 打不开（`FileNotFoundException: class path resource
 * [...AbstractMapperHander.class]`），看起来像注解问题，实际上是模块没了。
 * 所以剔 jar 的集合必须**由「已经覆盖了哪些模块」算出来**（`covered`），而不是
 * 由"工作区所有模块"算出来。认不出归属的 reactor jar 一律保留。
 *
 * ## system scope
 *
 * system 依赖不传递、Spring Boot 插件默认忽略。这里扫**所有模块**的 pom，
 * 把 `<systemPath>` 解析成绝对路径，显式塞进 classpath —— 两个坑一起绕开。
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { DevSettings, DevStartRequest, DevToolchain, DevWarning } from '../../contracts.js'
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import { readMavenModules } from '@zhangzhian/dsh-ide-shared/maven'
import { absDir, insideWorkspace } from '../paths.js'
import { hasClassFile } from '../compile-files.js'
import { runCommand, type CommandHost } from '../../dev/commands.js'
import { utf8ToolArgs } from '../../dev/jvm-args.js'
import {
  cachedClasspath,
  classpathCacheDir,
  classpathCacheFileName,
  readFileStamp,
  type ClasspathCacheKeyParts,
  type ClasspathCacheStamp,
} from './classpath-cache.js'
import {
  declaredDependencies,
  parentArtifactId,
  projectArtifactId,
  projectPackaging,
  resolveSystemPath,
  springBootVersion,
  systemDependencies,
  type PomSummary,
} from './system-deps.js'
import { isRuntimeDependency, reactorClosure } from './reactor-graph.js'

/*
 * 兼容出口（票 11）：通用 JVM 助手已搬到中立模块，但 `classpath.ts` 仍是 Maven
 * 适配器与既有测试的稳定入口 —— 这里原样转出，行为与搬前一致。
 */
export { absDir, insideWorkspace } from '../paths.js'
export { hasClassFile } from '../compile-files.js'
export { runCommand, type CommandHost } from '../../dev/commands.js'
export { javaCommand, javacCommand } from '../../dev/jvm-commands.js'

/**
 * classpath 组装用到的配置子集。
 *
 * 适配器没有插件设置（`devMavenCommand` 等由核心 dev 配置提供，票 14 才搬），
 * 用这里的默认值跑同一条命令；`DevSettings` 天然满足这个子集。
 */
export type ClasspathSettings = Pick<
  DevSettings,
  'devMavenCommand' | 'devCompileTimeoutMs' | 'devAllowOnline' | 'devExtraClasspath'
>

/**
 * 让 Maven / javac 用 UTF-8 说话。
 *
 * 参数本身在 `jvm-args.ts`（普通运行 / 调试 / 热更新共用同一份）；这里只负责
 * 把它们拼进 `MAVEN_OPTS`。Windows 控制台默认 CP936，DSH 按 UTF-8 收字节，
 * 不强制的话中文编译错误就是乱码。
 * @returns 追加到 Maven 的环境变量。
 */
export function mavenEnv(extra?: Readonly<Record<string, string>>): Record<string, string> {
  const existing = process.env.MAVEN_OPTS ?? ''
  const flags = utf8ToolArgs()
  return {
    // 工具链 env 后写：它带着 JAVA_HOME 与前置 PATH，必须盖过宿主环境
    ...(extra ?? {}),
    MAVEN_OPTS: [existing, ...flags].filter((value) => value !== '').join(' '),
  }
}



/** 工作区相对目录 → Maven `-pl` 参数（Windows 上换成反斜杠）。 */
export function moduleArg(module: string): string {
  if (module === '') return '.'
  return process.platform === 'win32' ? module.replaceAll('/', '\\') : module
}

/**
 * 找 Maven 可执行文件。
 *
 * 优先用配置；否则 `mvn`（Windows 上 dev host 会包一层 cmd.exe，交给
 * PATH/PATHEXT 解析 —— Node 的 CreateProcess 自己找不到 `mvn.cmd`）。
 * 没有 mvnw 的特殊处理 —— Windows 上 `./mvnw` 不是可执行文件，
 * 而项目里通常也装了全局 Maven。
 * @param config - 生效配置。
 * @returns 可执行文件名。
 */
export function mavenCommand(settings: Pick<DevSettings, 'devMavenCommand'>, toolchain?: DevToolchain): string {
  // 工作区解析出的构建工具优先于全局设置（项目配置 > 全局）
  if (toolchain?.buildTool !== undefined && toolchain.buildTool !== '') return toolchain.buildTool
  const configured = settings.devMavenCommand?.trim() ?? ''
  return configured === '' ? 'mvn' : configured
}

/**
 * 收集工作区里的 Maven 模块与 pom 摘要。
 *
 * 先走现有的 `readMavenModules`（处理 `<modules>` 递归、父在前子在后）；
 * 它失败或没扫到请求的模块时，至少把请求模块自己补进来 —— 开发模式不能
 * 因为"根 pom 不存在"就完全不工作。
 * @param ctx - 上下文（要 `ctx.fs`）。
 * @param root - 工作区根。
 * @param requestModule - 请求的 boot 模块（工作区相对）。
 * @param warnings - 收集警告。
 * @returns pom 摘要，boot 模块在前。
 */
async function readPoms(
  fsLike: FsLike<unknown> | undefined,
  root: string,
  requestModule: string,
  warnings: DevWarning[],
): Promise<{ summaries: PomSummary[]; fingerprint: string }> {
  let dirs: string[] = []
  try {
    if (fsLike === undefined) throw new Error('the fs service is not available')
    const modules = await readMavenModules(fsLike, root, '')
    dirs = modules.map((module) => module.dir)
  } catch (cause) {
    warnings.push({ code: 'maven-modules', message: `Could not read Maven modules: ${String(cause)}` })
  }
  for (const dir of [requestModule, '']) {
    if (!dirs.includes(dir)) dirs.push(dir)
  }

  const summaries: PomSummary[] = []
  const fingerprintParts: string[] = []
  for (const dir of dirs) {
    const abs = absDir(root, dir)
    const pomPath = path.join(abs, 'pom.xml')
    let pom: string
    try {
      pom = await fs.readFile(pomPath, 'utf8')
    } catch {
      continue
    }
    // ★ 缓存失效依据：**pom 内容**（不是 mtime —— checkout 会刷新 mtime 但内容没变）。
    fingerprintParts.push(`${dir}\u0000${pom}`)
    const artifactId = projectArtifactId(pom)
    const parentId = parentArtifactId(pom)
    const bootVersion = springBootVersion(pom)
    summaries.push({
      dir,
      pom,
      ...(artifactId === undefined ? {} : { artifactId }),
      ...(parentId === undefined ? {} : { parentArtifactId: parentId }),
      dependencies: declaredDependencies(pom),
      system: systemDependencies(pom),
      packaging: projectPackaging(pom),
      ...(bootVersion === undefined ? {} : { bootVersion }),
    })
  }
  // boot 模块放最前面：classpath 里它的 target/classes 优先级最高
  summaries.sort((a, b) => (a.dir === requestModule ? -1 : b.dir === requestModule ? 1 : 0))
  return { summaries, fingerprint: createHash('sha1').update(fingerprintParts.join('\u0001')).digest('hex') }
}

/** 一个候选 devtools（仓库 + 版本；版本选择要跨仓库比较）。 */
interface DevtoolsCandidate {
  readonly repository: string
  readonly version: string
}

/**
 * 在本地 Maven 仓库里找 devtools jar。
 *
 * 版本优先完全匹配，其次同 major.minor 的最高版本。项目声明了 Spring Boot 版本、
 * 仓库里却没有兼容版本时**不注入**（宁可退回 JDI 热替换，也不把 3.3.5 的 agent
 * 塞进 3.5.9 的应用里 —— 那是另一个更难查的启动失败）。版本未知时才取最新。
 *
 * 仓库是**列表**：Maven 安装自己的本地仓库优先，`~/.m2/repository` 兜底 ——
 * 两者都有时按版本兼容挑，位置本身不影响 jar 能不能用。
 * @param repositories - 本地仓库根目录（按优先级；由 {@link mavenLocalRepositoryOf} 给出第一个）。
 * @param bootVersion - 项目的 Spring Boot 版本（可能 undefined）。
 * @returns jar 绝对路径；没有可用版本时 undefined。
 */
export async function findDevtoolsJar(
  repositories: readonly string[],
  bootVersion: string | undefined,
): Promise<string | undefined> {
  const seen = new Set<string>()
  const candidates: DevtoolsCandidate[] = []
  for (const repository of repositories) {
    const key = path.normalize(repository).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const base = path.join(repository, 'org', 'springframework', 'boot', 'spring-boot-devtools')
    let versions: string[]
    try {
      versions = await fs.readdir(base)
    } catch {
      continue
    }
    for (const version of versions.filter((entry) => /^\d+\.\d+\.\d+/.test(entry))) {
      candidates.push({ repository, version })
    }
  }
  if (candidates.length === 0) return undefined

  const newest = [...candidates].sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))
  const minor = bootVersion?.split('.').slice(0, 2).join('.')
  const chosen =
    bootVersion === undefined
      ? newest[0]
      : (newest.find((candidate) => candidate.version === bootVersion) ??
        (minor === undefined ? undefined : newest.find((candidate) => candidate.version.startsWith(`${minor}.`))))
  if (chosen === undefined) return undefined
  const base = path.join(chosen.repository, 'org', 'springframework', 'boot', 'spring-boot-devtools', chosen.version)
  const jar = (await fs.readdir(base).catch(() => [])).find((name) => name.endsWith('.jar') && !name.endsWith('-sources.jar'))
  return jar === undefined ? undefined : path.join(base, jar)
}

/** 本地仓库解析结果的进程内缓存（5 分钟；`help:evaluate` 一次要 1–3 秒）。 */
const localRepositories = new Map<string, { readonly at: number; readonly path: string }>()
/** 本地仓库缓存 TTL。 */
const LOCAL_REPOSITORY_TTL_MS = 5 * 60_000

/**
 * 解析这套工具链**真正在用**的本地 Maven 仓库。
 *
 * 不能写死 `~/.m2/repository`：本地仓库由 Maven 安装的 `conf/settings.xml` /
 * 用户 `settings.xml` / `-Dmaven.repo.local` 决定。真机上就撞过：项目用的是
 * `D:\env\apache-maven-3.9.8\repository`，而 `~/.m2` 里躺着一个 3.3.5 的 devtools，
 * 于是给 3.5.9 的应用注入了错版本 —— 还得先知道仓库在哪，版本匹配才有意义。
 *
 * 顺序：问 Maven（`help:evaluate`，离线优先）→ 上一个成功值 / `~/.m2/repository`。
 * @param host - 跑命令的窄面。
 * @param settings - 配置子集（命令、超时、是否允许联网）。
 * @param root - 工作区根（命令 cwd）。
 * @param toolchain - 工具链（mvn + JAVA_HOME）。
 * @returns 本地仓库绝对路径。
 */
export async function mavenLocalRepositoryOf(
  host: CommandHost,
  settings: ClasspathSettings,
  root: string,
  toolchain?: DevToolchain,
): Promise<string> {
  const command = mavenCommand(settings, toolchain)
  const key = `${command}\u0000${toolchain?.env?.JAVA_HOME ?? ''}`
  const cached = localRepositories.get(key)
  if (cached !== undefined && Date.now() - cached.at < LOCAL_REPOSITORY_TTL_MS) return cached.path

  const fallback = path.join(os.homedir(), '.m2', 'repository')
  const argv = (offline: boolean): string[] => [
    command,
    '-q',
    ...(offline ? ['-o'] : []),
    'help:evaluate',
    '-Dexpression=settings.localRepository',
    '-DforceStdout',
  ]
  const evaluate = async (offline: boolean): Promise<string | undefined> => {
    const result = await runCommand(host, argv(offline), root, Math.min(settings.devCompileTimeoutMs, 60_000), mavenEnv(toolchain?.env))
    if (result.code !== 0) return undefined
    const value = result.out
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .at(-1)
    return value !== undefined && path.isAbsolute(value) ? path.normalize(value) : undefined
  }
  let resolved = await evaluate(true).catch(() => undefined)
  if (resolved === undefined && settings.devAllowOnline) {
    resolved = await evaluate(false).catch(() => undefined)
  }
  const value = resolved ?? cached?.path ?? fallback
  localRepositories.set(key, { at: Date.now(), path: value })
  return value
}

/**
 * 工具链指纹（换 JDK/Maven 必须重新解析 classpath）。
 * @param toolchain - 工作区工具链。
 * @returns 指纹串。
 */
function toolchainCacheKey(toolchain?: DevToolchain): string {
  return `${toolchain?.buildTool ?? ''}|${toolchain?.env?.JAVA_HOME ?? ''}`
}

/**
 * 某次解析的缓存文件路径（纯 key 计算在 `classpath-cache.ts` 里，有单测）。
 * @param root - 工作区根。
 * @param module - boot 模块。
 * @param fingerprint - pom 内容指纹。
 * @param toolchain - 工具链。
 * @returns 缓存文件绝对路径。
 */
function classpathCacheFile(root: string, module: string, fingerprint: string, toolchain?: DevToolchain): string {
  const parts: ClasspathCacheKeyParts = { root, module, fingerprint, toolchainKey: toolchainCacheKey(toolchain) }
  return path.join(classpathCacheDir(), classpathCacheFileName(parts))
}

/**
 * 从 Maven 解析运行时依赖 classpath。
 *
 * 先离线（快、不联网）；失败且允许时联网重试一次。输出写到临时文件，
 * 避免 Maven 的 ASCII 进度条混进 classpath。
 *
 * ★ 缓存里额外存 reactor jar/仓库 pom 的 stamp：`-pl` 解析时兄弟模块的依赖
 * 读的是**本地仓库里 install 出来的 POM**，install 会改写它们而工作区 pom
 * 不变；只按 pom 内容做 key 会让旧清单一直命中（TeaException 事故的根因）。
 * @param ctx - 上下文。
 * @param config - 配置。
 * @param root - 工作区根。
 * @param bootModule - boot 模块（工作区相对）。
 * @param warnings - 收集警告。
 * @param toolchain - 工具链。
 * @param fingerprint - 工作区 pom 内容指纹。
 * @param artifactIds - 工作区所有模块的 artifactId（用来识别 reactor 产物）。
 * @returns 依赖 jar 列表（已按平台分隔符拆开）。
 */
async function mavenDeps(
  host: CommandHost,
  settings: ClasspathSettings,
  root: string,
  bootModule: string,
  warnings: DevWarning[],
  toolchain?: DevToolchain,
  fingerprint = '',
  artifactIds: ReadonlySet<string> = new Set<string>(),
): Promise<string[]> {
  const cacheFile = classpathCacheFile(root, bootModule, fingerprint, toolchain)
  /*
   * stamp 一定要**写**（哪怕是空数组）：读缓存时「没有 stamps」会被当成不可校验、
   * 一律重新解析（见 `classpath-cache.ts`）。老实现按 `artifactIds.size === 0`
   * 直接省略 stamp，写出来的记录就永远命中、永远不失效。
   */
  const stampEntries = async (entries: readonly string[]): Promise<readonly ClasspathCacheStamp[]> =>
    artifactIds.size === 0 ? [] : reactorStamps(entries, artifactIds)
  return cachedClasspath(
    cacheFile,
    () => resolveMavenClasspath(host, settings, root, bootModule, warnings, toolchain),
    stampEntries,
  )
}

/**
 * classpath 条目属于**工作区哪个模块**。
 *
 * 只看 basename 的 `<artifactId>-<version>…` 形状，并且**要求版本号以数字开头**：
 * artifactId 之间可能互为前缀（`ruoyi-common-iotdb` / `ruoyi-common-iotdb-config`），
 * 只做 `startsWith` 会把别人的 jar 当成自己的剔掉（模块整块消失）或记错 stamp。
 * 与 IDEA 的坐标匹配一样，边界必须落在「artifactId + 版本」之间。
 * @param entry - classpath 条目。
 * @param artifactIds - 工作区所有模块的 artifactId。
 * @returns 匹配到的 artifactId；不是 reactor 产物时 undefined。
 */
function reactorArtifactOf(entry: string, artifactIds: ReadonlySet<string>): string | undefined {
  const basename = path.basename(entry)
  if (!basename.endsWith('.jar') || basename.endsWith('-sources.jar')) return undefined
  const stem = basename.slice(0, -'.jar'.length)
  let matched: string | undefined
  for (const artifactId of artifactIds) {
    if (!stem.startsWith(`${artifactId}-`)) continue
    if (!/^\d/u.test(stem.slice(artifactId.length + 1))) continue
    // 互为前缀时取更具体的那个：`a-b` / `a-b-c` 同时存在时 `a-b-c-x.jar` 归 `a-b-c`
    if (matched === undefined || artifactId.length > matched.length) matched = artifactId
  }
  return matched
}

/**
 * 收集"解析输入"的文件状态：reactor jar 及其同名 `.pom`。
 *
 * 为什么 jar 和 pom 都要记：`mvn install` 会同时重写两者；仓库 POM 一旦变
 * （例如去掉 `<scope>system</scope>`），同一份 `-pl` 解析出来的传递依赖就会变，
 * 只记 jar 会漏掉"只改了 POM 元数据"的场景。
 * @param entries - 解析出的 classpath 条目。
 * @param artifactIds - 工作区所有模块的 artifactId。
 * @returns 文件状态列表（拿不到 stat 的条目跳过）。
 */
async function reactorStamps(
  entries: readonly string[],
  artifactIds: ReadonlySet<string>,
): Promise<readonly ClasspathCacheStamp[]> {
  const stamps: ClasspathCacheStamp[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    if (reactorArtifactOf(entry, artifactIds) === undefined) continue
    for (const candidate of [entry, `${entry.slice(0, -'.jar'.length)}.pom`]) {
      if (seen.has(candidate)) continue
      seen.add(candidate)
      const stamp = await readFileStamp(candidate)
      if (stamp !== undefined) stamps.push(stamp)
    }
  }
  return stamps
}

/**
 * 真正跑一次 `mvn dependency:build-classpath`（未命中缓存时）。
 * @param ctx - 上下文。
 * @param config - 配置。
 * @param root - 工作区根。
 * @param bootModule - boot 模块。
 * @param warnings - 收集警告。
 * @param toolchain - 工具链。
 * @returns 依赖 jar 列表；失败时 undefined（不写缓存）。
 */
async function resolveMavenClasspath(
  host: CommandHost,
  settings: ClasspathSettings,
  root: string,
  bootModule: string,
  warnings: DevWarning[],
  toolchain?: DevToolchain,
): Promise<string[] | undefined> {
  const outFile = path.join(
    os.tmpdir(),
    `dsh-devtools-cp-${createHash('sha1').update(`${root}|${bootModule}`).digest('hex').slice(0, 12)}.txt`,
  )
  await fs.rm(outFile, { force: true }).catch(() => undefined)

  const argv = (offline: boolean): string[] => [
    mavenCommand(settings, toolchain),
    '-q',
    ...(offline ? ['-o'] : []),
    '-pl',
    moduleArg(bootModule),
    'dependency:build-classpath',
    `-Dmdep.outputFile=${outFile}`,
    '-Dmdep.includeScope=runtime',
  ]

  let result = await runCommand(host, argv(true), root, settings.devCompileTimeoutMs, mavenEnv(toolchain?.env))
  if (result.code !== 0 && settings.devAllowOnline) {
    warnings.push({
      code: 'maven-offline',
      message: `Offline dependency resolution failed; retried online once${result.timedOut ? ' (timed out)' : ''}.`,
    })
    result = await runCommand(host, argv(false), root, settings.devCompileTimeoutMs, mavenEnv(toolchain?.env))
  }
  if (result.code !== 0) {
    warnings.push({
      code: 'maven-classpath',
      message:
        `Could not build the Maven classpath (${result.timedOut ? 'timed out' : `exit ${String(result.code)}`}): ` +
        `${tail(result.err || result.out)}. Next steps: check that the module pom is valid, that the workspace ` +
        'JDK/Maven toolchain is configured (project configuration), and that dependency downloads are allowed.',
    })
    return []
  }

  let text: string
  try {
    text = await fs.readFile(outFile, 'utf8')
  } catch {
    warnings.push({ code: 'maven-classpath', message: 'Maven did not write the classpath file.' })
    return []
  }
  return text
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
}

/**
 * 从某个模块自己的 pom 解析它**自己的**运行时 classpath。
 *
 * ## 为什么需要按模块再来一遍
 *
 * 项目里用了 `<scope>system</scope>` 的模块，`mvn install` 出来的 POM 会把
 * `${project.basedir}` 原样写进仓库；`ruoyi-admin` 从本地仓库解析时，
 * 这个相对路径指向仓库目录，Maven 判 POM 非法 —— **该模块的所有传递依赖
 * 都被静默丢掉**。实测：`ruoyi-common-dingtalk` 的 `com.aliyun:dingtalk`
 * 及其 tea/* 全部消失，主应用一启动就 `NoClassDefFoundError: TeaException`。
 *
 * 从模块目录直接 `-f module/pom.xml` 跑时，`project.basedir` 是模块自己的
 * 绝对路径，POM 合法，传递依赖就能解析出来。只对**带 system 依赖的模块**
 * 跑这一步，通常 1–2 个模块，成本可接受。
 * @param ctx - 上下文。
 * @param config - 配置。
 * @param root - 工作区根。
 * @param moduleDir - 模块目录（工作区相对）。
 * @param warnings - 收集警告。
 * @returns 该模块的依赖 jar。
 */
async function moduleDeps(
  host: CommandHost,
  settings: ClasspathSettings,
  root: string,
  moduleDir: string,
  warnings: DevWarning[],
  toolchain?: DevToolchain,
  fingerprint = '',
  artifactIds: ReadonlySet<string> = new Set<string>(),
): Promise<string[]> {
  const cacheFile = classpathCacheFile(root, `module:${moduleDir}`, fingerprint, toolchain)
  const stampEntries = async (entries: readonly string[]): Promise<readonly ClasspathCacheStamp[]> =>
    artifactIds.size === 0 ? [] : reactorStamps(entries, artifactIds)
  return cachedClasspath(
    cacheFile,
    () => resolveModuleClasspath(host, settings, root, moduleDir, warnings, toolchain),
    stampEntries,
  )
}

/**
 * 真正跑一次某模块自己的 `dependency:build-classpath`（未命中缓存时）。
 * @param ctx - 上下文。
 * @param config - 配置。
 * @param root - 工作区根。
 * @param moduleDir - 模块目录。
 * @param warnings - 收集警告。
 * @param toolchain - 工具链。
 * @returns 依赖 jar；失败时 undefined。
 */
async function resolveModuleClasspath(
  host: CommandHost,
  settings: ClasspathSettings,
  root: string,
  moduleDir: string,
  warnings: DevWarning[],
  toolchain?: DevToolchain,
): Promise<string[] | undefined> {
  const moduleAbs = absDir(root, moduleDir)
  const outFile = path.join(
    os.tmpdir(),
    `dsh-devtools-module-cp-${createHash('sha1').update(`${root}|${moduleDir}`).digest('hex').slice(0, 12)}.txt`,
  )
  await fs.rm(outFile, { force: true }).catch(() => undefined)
  const argv = (offline: boolean): string[] => [
    mavenCommand(settings, toolchain),
    '-q',
    ...(offline ? ['-o'] : []),
    '-f',
    path.join(moduleAbs, 'pom.xml'),
    'dependency:build-classpath',
    `-Dmdep.outputFile=${outFile}`,
    '-Dmdep.includeScope=runtime',
  ]

  let result = await runCommand(host, argv(true), moduleAbs, settings.devCompileTimeoutMs, mavenEnv(toolchain?.env))
  if (result.code !== 0 && settings.devAllowOnline) {
    result = await runCommand(host, argv(false), moduleAbs, settings.devCompileTimeoutMs, mavenEnv(toolchain?.env))
  }
  if (result.code !== 0) {
    warnings.push({
      code: 'maven-module-classpath',
      message: `Could not build the classpath of module ${moduleDir === '' ? '(root)' : moduleDir}: ${tail(result.err || result.out)}`,
    })
    return []
  }
  try {
    const text = await fs.readFile(outFile, 'utf8')
    return text
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '')
  } catch {
    return []
  }
}

/** 取输出尾部，给 warning 用。 */
function tail(text: string, max = 600): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : trimmed.slice(trimmed.length - max)
}

/**
 * 依赖清单里有没有这个 artifactId 的 jar。
 *
 * 与 `reactorArtifactOf` 同一套边界规则：`<artifactId>-<version>`，且版本号以数字
 * 开头 —— 只做 `startsWith` 会把 `ruoyi-common-iotdb-config` 当成
 * `ruoyi-common-iotdb`，把"其实没解析到"误判成"解析到了"。
 * @param entries - Maven 解析出的 jar 列表。
 * @param artifactId - 依赖的 artifactId。
 * @returns 找得到时为 true。
 */
function jarProvidesArtifact(entries: readonly string[], artifactId: string): boolean {
  const prefix = `${artifactId}-`
  return entries.some((entry) => {
    const basename = path.basename(entry)
    return basename.startsWith(prefix) && /^\d/u.test(basename.slice(prefix.length))
  })
}

/**
 * 组装开发模式的 classpath。
 *
 * 顺序（前 → 后）：
 * 1. **boot 模块 + 它在 reactor 图里可达的模块**的 `target/classes`
 *    （不是所有模块：无关的 Spring Boot 应用会被组件扫描到）
 * 2. Maven 依赖 jar（剔除已经被目录替代的 reactor jar）
 * 3. system scope jar（只取这些模块的）
 * 4. 用户额外配置
 *
 * ★ 第 1 步的集合与第 2 步"剔哪些"**来自同一张 reactor 图**（`reactorClosure`），
 * 不再依赖 `dependency:tree`。理由见 `reactor-graph.ts` 的模块注释。
 *
 * @param ctx - 上下文。
 * @param config - 配置。
 * @param root - 工作区根。
 * @param request - 启动请求。
 * @param warnings - 收集警告。
 * @returns classpath、system jar、devtools 与参与的模块。
 */
async function composeClasspath(
  host: CommandHost,
  settings: ClasspathSettings,
  fsLike: FsLike<unknown> | undefined,
  root: string,
  request: Pick<DevStartRequest, 'module'>,
  warnings: DevWarning[],
  toolchain?: DevToolchain,
): Promise<{ entries: string[]; systemJars: string[]; devtools: boolean; modules: PomSummary[] }> {
  // pom 扫描先跑（它顺便产出 pom 指纹，classpath 缓存按它失效）。
  const { summaries, fingerprint } = await readPoms(fsLike, root, request.module, warnings)
  /*
   * 工作区所有模块的 artifactId。两个用途：
   * ① 识别"仓库里的 reactor jar"（要从 classpath 里剔掉，见下）；
   * ② 给 classpath 缓存生成 stamp —— `mvn install` 会重写这些 jar/pom，
   *    缓存必须因此失效（方案 B，详见 classpath-cache.ts 的注释）。
   */
  const artifactIds = new Set(
    summaries
      .map((summary) => summary.artifactId)
      .filter((artifactId): artifactId is string => artifactId !== undefined),
  )
  const dependencyJars = await mavenDeps(host, settings, root, request.module, warnings, toolchain, fingerprint, artifactIds)
  /*
   * ★ 单一事实源：reactor 图的**可达闭包**（工作区 pom 声明 → boot 模块的运行时依赖）。
   *
   * 这张图同时决定「哪些模块用目录」和「哪些 jar 该剔」，所以不可能出现两边不一致。
   * 它读的是工作区 POM，不是本地仓库里 install 出来的 POM —— 给模块增删依赖之后
   * 不必先 `mvn install` 才能启动。
   */
  const closure = reactorClosure(request.module, summaries)
  const reachable = new Set(closure.dirs)
  // 根聚合模块（''）始终保留：system 依赖/属性常写在根 pom 里。
  const related = summaries.filter(
    (summary) => summary.dir === request.module || summary.dir === '' || reachable.has(summary.dir),
  )
  if (!summaries.some((summary) => summary.dir === request.module)) {
    warnings.push({
      code: 'boot-module-not-in-reactor',
      message:
        `Module ${request.module === '' ? '(root)' : request.module} has no pom in the workspace reactor; ` +
        'only its own output directory is used. Check the run configuration module.',
    })
  }

  /*
   * reactor 模块自己的 jar 必须剔掉：jar 进 base classloader，目录进 restart
   * classloader。两个都在 classpath 里时，谁先加载谁赢 —— 旧 jar 赢了，
   * DevTools 就永远看不到源码变化。
   *
   * ★ 但**剔哪些**必须与「加哪些目录」用同一个集合（下面的 `covered`）：
   * 旧实现「剔 jar 按 artifactIds（工作区所有模块）、加目录按 related（依赖树里的
   * 模块）」，两个集合一旦不一致 —— 依赖树解析失败、模块刚进 POM 还没进依赖树、
   * `-pl` 读到的是过期的仓库 POM —— 就会出现「jar 被剔了、目录又没加」，
   * 整个模块从 classpath 上凭空消失。症状是某个父类打不开：
   * `FileNotFoundException: class path resource [...AbstractMapperHander.class]`。
   * 现在认不出所属模块的 reactor jar 一律留着（等价 `spring-boot:run` 的行为）：
   * 宁可多一个旧 jar，也不要让模块整块消失。
   */
  const artifactOfEntry = (entry: string): string | undefined => reactorArtifactOf(entry, artifactIds)

  // 已安装的 reactor jar：target/classes 缺失时用它兜底。没有这一步的话，
  // 用户只要 clean 过、又不想先 `mvn install`，classpath 里就只剩一个空目录，
  // 启动直接 ClassNotFoundException（实测）。
  const reactorJar = new Map<string, string>()
  for (const jar of dependencyJars) {
    const artifactId = artifactOfEntry(jar)
    if (artifactId === undefined || reactorJar.has(artifactId)) continue
    reactorJar.set(artifactId, jar)
  }

  const entries: string[] = []
  /** 已经用目录 / 兜底 jar 覆盖过的 artifactId —— 它们的仓库 jar 才允许剔掉。 */
  const covered = new Set<string>()
  for (const summary of related) {
    /*
     * 聚合模块（`<packaging>pom</packaging>`）本来就没有 class 产物：不进 classpath、
     * 也不报"缺席"。不跳过它，每次启动都会对根 pom 报一条假告警，真告警会被淹掉。
     */
    if (summary.packaging === 'pom') continue
    const dir = path.join(absDir(root, summary.dir), 'target', 'classes')
    const artifactId = summary.artifactId
    if (await hasClassFile(dir)) {
      entries.push(dir)
      if (artifactId !== undefined) covered.add(artifactId)
      continue
    }
    const jar = artifactId === undefined ? undefined : reactorJar.get(artifactId)
    if (jar !== undefined) {
      entries.push(jar)
      if (artifactId !== undefined) covered.add(artifactId)
      warnings.push({
        code: 'classes-missing',
        message: `Module ${summary.dir === '' ? '(root)' : summary.dir} has no compiled classes; using its installed jar. Build it to enable hot reload for that module.`,
      })
      continue
    }
    /*
     * 既没编译产物、也没有装进仓库的 jar：目录照旧给出去（Java 会忽略不存在的
     * 目录），但必须**当场说清楚**这个模块缺席 —— 否则用户只会在一屏 Spring 栈
     * 之后看到某个父类 `FileNotFoundException`，然后开始怀疑注解。
     */
    entries.push(dir)
    if (artifactId !== undefined) {
      covered.add(artifactId)
      warnings.push({
        code: 'module-not-built',
        message:
          `Module ${summary.dir === '' ? '(root)' : summary.dir} has neither compiled classes ` +
          `(${dir}) nor an installed jar, so its classes are missing from the dev classpath. ` +
          'Build it (or run mvn install) and start again.',
      })
    }
  }
  // 请求模块即使不在 related 里（没有 pom）也给它一个 classes 目录
  if (!related.some((summary) => summary.dir === request.module)) {
    entries.push(path.join(absDir(root, request.module), 'target', 'classes'))
  }

  entries.push(
    ...dependencyJars.filter((entry) => {
      const artifactId = artifactOfEntry(entry)
      return artifactId === undefined || !covered.has(artifactId)
    }),
  )

  // 带 system 依赖的模块，主 classpath 会因为它 POM 在仓库里"非法"而丢掉
  // 全部传递依赖；从模块目录单独解析一遍补回来（见 moduleDeps 的注释）。
  const systemModuleExtras = await Promise.all(
    related
      .filter((summary) => summary.system.length > 0)
      .map((summary) => moduleDeps(host, settings, root, summary.dir, warnings, toolchain, fingerprint, artifactIds)),
  )
  for (const extra of systemModuleExtras) {
    entries.push(
      ...extra.filter((entry) => {
        const artifactId = artifactOfEntry(entry)
        return artifactId === undefined || !covered.has(artifactId)
      }),
    )
  }

  const systemJars: string[] = []
  for (const summary of related) {
    for (const dependency of summary.system) {
      const resolved = resolveSystemPath(dependency.rawPath, absDir(root, summary.dir), root)
      if (resolved === undefined) {
        warnings.push({
          code: 'system-path-unresolved',
          message: `Could not resolve <systemPath> ${dependency.rawPath} (module ${summary.dir === '' ? '(root)' : summary.dir}).`,
        })
        continue
      }
      if (!path.isAbsolute(resolved)) {
        warnings.push({
          code: 'system-path-relative',
          message: `<systemPath> is not absolute: ${dependency.rawPath} (module ${summary.dir === '' ? '(root)' : summary.dir}).`,
        })
        continue
      }
      const normalized = path.normalize(resolved)
      if (!systemJars.includes(normalized)) systemJars.push(normalized)
    }
  }
  entries.push(...systemJars)

  for (const extra of settings.devExtraClasspath) {
    const resolved = path.isAbsolute(extra) ? extra : path.resolve(root, extra)
    entries.push(resolved)
  }

  const unique = [...new Set(entries.map((entry) => path.normalize(entry)))]

  /*
   * 一致性自检：**pom 里声明了、最终 classpath 上却没有**的依赖。
   *
   * 这是 IDEA「改完 pom 自动 re-import」的替代品：DSH 没有模型重导入，而
   * `-pl <boot> dependency:build-classpath` 读的是**本地仓库里 install 出来的**
   * 兄弟模块 POM。工作区加了依赖、却没 install 时，清单就会少东西 —— 以前只能
   * 等启动到一半报 `ClassNotFoundException` / `TeaException`。现在当场说清楚，
   * 最多 3 条（不拿噪音淹掉真告警）。
   *
   * ★ 必须对着**最终条目**校验，而不是只对着 `dependencyJars`：带 system 依赖的
   * 模块（`ruoyi-common-dingtalk` / `word2pdf`）的传递依赖是 `moduleDeps` 单独补
   * 回来的，只查主清单会报两条假警。
   */
  if (dependencyJars.length > 0) {
    const missing = new Set<string>()
    for (const summary of related) {
      for (const dependency of summary.dependencies) {
        if (!isRuntimeDependency(dependency)) continue
        // reactor 模块由目录覆盖，不走 jar 清单。
        if (artifactIds.has(dependency.artifactId)) continue
        if (jarProvidesArtifact(unique, dependency.artifactId)) continue
        const coordinate =
          dependency.groupId === undefined ? dependency.artifactId : `${dependency.groupId}:${dependency.artifactId}`
        missing.add(`${coordinate} (declared by ${summary.dir === '' ? '(root)' : summary.dir})`)
      }
    }
    for (const item of [...missing].slice(0, 3)) {
      warnings.push({
        code: 'classpath-missing-artifact',
        message:
          `Dependency ${item} is declared in the workspace POMs but missing from the resolved classpath. ` +
          'The installed POMs in the local repository are probably older than the workspace POMs: ' +
          'run "mvn install" once, then start again.',
      })
    }
  }

  // 不存在的条目不必让整个启动失败：Java 会忽略不存在的 classpath 目录。
  // 但 system jar 不存在要明确 warning —— 那通常就是运行时 NoClassDefFoundError 的根因。
  for (const jar of systemJars) {
    try {
      await fs.access(jar)
    } catch {
      warnings.push({ code: 'system-jar-missing', message: `System dependency jar does not exist: ${jar}` })
    }
  }

  let devtools = unique.some((entry) => /spring-boot-devtools-[^/\\]+\.jar$/u.test(entry))
  if (!devtools) {
    const bootVersion = related.find((summary) => summary.dir === request.module)?.bootVersion ?? related.find((summary) => summary.bootVersion !== undefined)?.bootVersion
    /*
     * 本地仓库要先问 Maven（每套安装的 settings.xml 可以指向不同目录），不能写死
     * `~/.m2/repository`：真机上就是在那儿找到了一个 3.3.5 的 devtools，注给 3.5.9
     * 的应用。`~/.m2` 作为兜底仓库一起找（很多项目的依赖就在那儿），但版本必须兼容。
     */
    const repository = await mavenLocalRepositoryOf(host, settings, root, toolchain)
    const repositories = [repository, path.join(os.homedir(), '.m2', 'repository')]
    const injected = await findDevtoolsJar(repositories, bootVersion)
    if (injected === undefined) {
      warnings.push({
        code: 'devtools-missing',
        message:
          `spring-boot-devtools is not on the classpath and no version compatible with Spring Boot ` +
          `${bootVersion ?? '(unknown)'} was found in ${repositories.join(' or ')}. Structural changes will ` +
          'fall back to a full process restart.',
      })
    } else {
      unique.push(injected)
      devtools = true
      warnings.push({
        code: 'devtools-injected',
        message: `Injected spring-boot-devtools from the local Maven repository: ${injected}`,
      })
    }
  }

  return { entries: unique, systemJars, devtools, modules: related }
}

/** {@link unitClasspath} 的输入。 */
export interface UnitClasspathInput {
  /** 工作区根（绝对）。 */
  readonly root: string
  /** 构建单元目录（工作区相对；根模块空串）。 */
  readonly module: string
  /** 插件 ctx 的文件系统（读模块清单 / pom）；缺省时退化到「只有 boot 模块」。 */
  readonly fsLike: FsLike<unknown> | undefined
  /** 跑构建工具命令的窄面（dev host 或适配器的子进程 shim）。 */
  readonly host: CommandHost
  /** 命令用到的配置子集。 */
  readonly settings: ClasspathSettings
  /** 工作区工具链（构建工具命令 + env）。 */
  readonly toolchain?: DevToolchain
}

/** {@link unitClasspath} 的输出。 */
export interface UnitClasspathResult {
  /** 运行时 classpath（已去重、`path.normalize()` 过）。 */
  readonly entries: string[]
  /** system scope 的 jar（来源可与普通依赖区分）。 */
  readonly systemEntries: string[]
  /** 解析过程中的可读告警。 */
  readonly warnings: DevWarning[]
}

/** 模块目录不在工作区里时的可读原因（不 spawn、不读盘）。 */
const OUTSIDE_WORKSPACE_REASON = 'the build unit must stay inside the workspace'

/**
 * 一个构建单元的运行时 classpath（构建工具适配器的 `classpath` 端口实现）。
 *
 * 与 dev loop 的 `prepareDevPlan` 走**同一套** classpath 组装（`composeClasspath`）：
 * reactor 模块的 `target/classes` 在前、依赖 jar 在后、system jar 显式补回。
 * 区别只在输入受限：适配器没有 `DevRuntimeHost` / 插件设置，用窄面 + 默认值。
 * @param input - 工作区、构建单元、能力面与工具链。
 * @returns classpath 与告警（不抛：越界 / 组装失败都投影成可读告警）。
 */
export async function unitClasspath(input: UnitClasspathInput): Promise<UnitClasspathResult> {
  const warnings: DevWarning[] = []
  if (!insideWorkspace(input.root, absDir(input.root, input.module))) {
    return {
      entries: [],
      systemEntries: [],
      warnings: [{ code: 'outside-workspace', message: OUTSIDE_WORKSPACE_REASON }],
    }
  }
  const { entries, systemJars } = await composeClasspath(
    input.host,
    input.settings,
    input.fsLike,
    input.root,
    { module: input.module },
    warnings,
    input.toolchain,
  )
  return { entries, systemEntries: systemJars, warnings }
}
