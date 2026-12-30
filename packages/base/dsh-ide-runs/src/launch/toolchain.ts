/**
 * 工作区工具链：**一处解析，处处注入**。
 *
 * ## 为什么要有这一层
 *
 * v2 里 JDK / Maven 散在 `devJavaPath` / `devMavenCommand` 两个全局设置里，
 * 运行、开发模式、终端各读一次。后果是"运行用 JDK 21、终端用 JDK 17"这类
 * **漂移** —— 用户看到的是"同样的代码，命令行能跑，点运行报 UnsupportedClassVersion"。
 *
 * 解析只剩显式三层（`toolchain-explicit` 决策 2）：
 *
 * ```
 * 运行配置 toolchain  >  项目配置  >  全局设置
 * ```
 *
 * 解析结果**只在这里产出一次**，然后同一份 env 交给 spawn、终端、将来的 jdtls。
 * 不读 `JAVA_HOME` / PATH、不扫盘、不探测：用户没填就是没有。
 *
 * ## 为什么"引用 id 而不是路径"
 *
 * 路径属于机器，id 属于配置。换一台机器重新填、按 id 匹配，配置不用改。
 */
import { stableHash } from './materialize.js'
import type { LaunchToolchainRef } from './contract.js'
import type { ProjectConfig } from './contract.js'

/** 工具链种类。 */
export type ToolchainKind = 'jdk' | 'maven' | 'gradle' | 'node' | 'go' | 'docker'

/** 登记表里的一项。 */
export interface ToolchainEntry {
  /** `jdk_<hash>` / `maven_<hash>` …（由路径哈希而来，稳定且可重建）。 */
  readonly id: string
  readonly kind: ToolchainKind
  /** 安装目录或可执行文件（绝对路径，或 PATH 上的命令名）。 */
  readonly path: string
  /** 谁放进来的（`project` = 工作区自带的可执行入口，例如项目里的 wrapper）。 */
  readonly source: 'detected' | 'manual'
  /** 用户备注（"公司 JDK8"）或来源说明（`~/java` / `PATH`）。 */
  readonly label?: string
  /** 读到 / 探测到的版本（`21.0.12` / `3.9.9`；读不出来时省略）。 */
  readonly version?: string
  /** 是不是工作区自带的可执行入口（wrapper）：运行期据此区分"项目给的答案"。 */
  readonly wrapper?: boolean
}

/** 解析结果：每一类最多一个。 */
export interface ResolvedToolchain {
  readonly jdk?: ToolchainEntry
  readonly maven?: ToolchainEntry
  readonly gradle?: ToolchainEntry
  readonly node?: ToolchainEntry
  readonly packageManager?: 'npm' | 'pnpm' | 'yarn'
}

/** 环境变量表的宽松形状（`process.env` 天然满足）。 */
export type EnvLike = Readonly<Record<string, string | undefined>>

/**
 * 由路径算一个稳定的工具链 id。
 * @param kind - 种类。
 * @param path - 路径/命令。
 * @returns id。
 */
export function toolchainId(kind: ToolchainKind, path: string): string {
  return `${kind}_${stableHash(`${kind}:${path}`)}`
}

/**
 * 目录分隔符（PATH 用）。
 * @param platform - 平台。
 * @returns 分隔符。
 */
export function pathSeparator(platform: string): string {
  return platform === 'win32' ? ';' : ':'
}

/**
 * 把一个 JDK 路径归一成 `JAVA_HOME`。
 *
 * 用户可能给的是 `C:\env\jdk21`、`C:\env\jdk21\bin`、`/usr/lib/jvm/java-21/bin/java`
 * —— 三种都要能用，否则"设置了却还是用错 JDK"会非常难查。
 * @param raw - 用户给的路径。
 * @param platform - 平台。
 * @returns 归一后的 JAVA_HOME。
 */
export function jdkHomeOf(raw: string, platform: string): string {
  const trimmed = raw.replace(/[/\\]+$/, '')
  const slash = trimmed.replaceAll('\\', '/')
  const isExe = platform === 'win32' ? /\/java\.exe$/i.test(slash) : /\/java$/.test(slash)
  if (isExe) return trimmed.replace(/[/\\][^/\\]+$/, '').replace(/[/\\]bin$/, '')
  if (/[/\\]bin$/.test(slash)) return trimmed.replace(/[/\\]bin$/, '')
  return trimmed
}

/**
 * 工具链登记表（内存；由 service 持有）。
 */
export class ToolchainRegistry {
  private readonly entries = new Map<string, ToolchainEntry>()

  /**
   * 登记一项（同 id 覆盖：后登记的赢，因为它是用户后来显式选的）。
   * @param entry - 条目。
   * @returns 登记后的条目。
   */
  register(entry: ToolchainEntry): ToolchainEntry {
    this.entries.set(entry.id, entry)
    return entry
  }

  /**
   * 按 id 取。
   * @param id - 条目 id。
   * @returns 条目或 undefined。
   */
  get(id: string): ToolchainEntry | undefined {
    return this.entries.get(id)
  }

  /**
   * 按种类列。
   * @param kind - 种类（省略 = 全部）。
   * @returns 条目列表。
   */
  list(kind?: ToolchainKind): ToolchainEntry[] {
    const all = [...this.entries.values()]
    return kind === undefined ? all : all.filter((entry) => entry.kind === kind)
  }

  /**
   * 用"项目配置 + 全局设置里显式给的路径"播种。
   *
   * 顺序即优先级：**项目配置 > 全局设置**（运行配置的 ref 在
   * `resolveToolchain` 里更前面）。不读 `JAVA_HOME` / PATH、不扫盘。
   * ★ 插件拥有的种类（Maven / Gradle / Python …）不在这里播种 —— 由
   *   `workspaceToolchain` 的 `extraEntries` 按注册规格的解析结果登记。
   * @param paths - 全局设置里的路径（空串 = 没设置）。
   * @param project - 项目配置里的工具链路径（省略 = 该工作区没配）。
   * @returns 新登记的数量。
   */
  seed(
    paths: { readonly jdkPath?: string | undefined; readonly nodePath?: string | undefined },
    project?: { readonly jdk?: string; readonly node?: string },
  ): number {
    let added = 0
    const put = (kind: ToolchainKind, path: string, source: 'detected' | 'manual', label?: string): void => {
      if (path.trim() === '') return
      const id = toolchainId(kind, path)
      if (this.entries.has(id)) return
      this.entries.set(id, {
        id,
        kind,
        path,
        source,
        ...(label === undefined ? {} : { label }),
      })
      added += 1
    }

    /*
     * 登记顺序 = 优先级顺序（`resolveToolchain` 的兜底取**第一个**）：
     * 项目配置排最前 —— 它就是这个工作区的用户意图，比全局设置更具体。
     */
    put('jdk', project?.jdk ?? '', 'manual', 'project config')
    put('node', project?.node ?? '', 'manual', 'project config')

    put('jdk', paths.jdkPath ?? '', 'manual')
    put('node', paths.nodePath ?? '', 'manual')
    return added
  }

  /**
   * 默认引用：每一类取**最先登记的那个**（登记顺序 = 优先级，见 {@link seed}）。
   * @returns 默认引用。
   */
  defaults(): LaunchToolchainRef {
    const pick = (kind: ToolchainKind): string | undefined => this.list(kind).at(0)?.id
    const jdk = pick('jdk')
    const maven = pick('maven')
    const gradle = pick('gradle')
    const node = pick('node')
    return {
      ...(jdk === undefined ? {} : { jdk }),
      ...(maven === undefined ? {} : { maven }),
      ...(gradle === undefined ? {} : { gradle }),
      ...(node === undefined ? {} : { node }),
    }
  }
}

/**
 * 按覆盖链解析。
 *
 * `单配置 > 工作区 > 全局 > 探测到的第一个`：从右往左取第一个非空值。
 * @param registry - 登记表。
 * @param refs - 按优先级从高到低的引用（后面的只在前面的缺项时生效）。
 * @returns 解析结果。
 */
export function resolveToolchain(
  registry: ToolchainRegistry,
  ...refs: readonly (LaunchToolchainRef | undefined)[]
): ResolvedToolchain {
  const pick = (key: 'jdk' | 'maven' | 'gradle' | 'node'): ToolchainEntry | undefined => {
    for (const ref of refs) {
      const id = ref?.[key]
      if (id === undefined) continue
      const entry = registry.get(id)
      if (entry !== undefined) return entry
      // 引用了一个本机不存在的 id（换机器了）：继续往下找，别让运行直接失败
    }
    return registry.list(key).at(0)
  }

  let packageManager: 'npm' | 'pnpm' | 'yarn' | undefined
  for (const ref of refs) {
    if (ref?.packageManager !== undefined) {
      packageManager = ref.packageManager
      break
    }
  }

  const jdk = pick('jdk')
  const maven = pick('maven')
  const gradle = pick('gradle')
  const node = pick('node')
  return {
    ...(jdk === undefined ? {} : { jdk }),
    ...(maven === undefined ? {} : { maven }),
    ...(gradle === undefined ? {} : { gradle }),
    ...(node === undefined ? {} : { node }),
    ...(packageManager === undefined ? {} : { packageManager }),
  }
}

/**
 * 解析结果 → 要注入子进程的环境变量。
 *
 * ★ 只**增改**这几个键，其余原样保留（PATH 是**前置**而不是替换 —— 替换掉
 * PATH 会让子进程找不到 git / docker）。
 * @param resolved - 解析结果。
 * @param base - 基础环境变量（通常是 `process.env`）。
 * @param platform - 平台。
 * @returns 合并后的环境变量（新对象）。
 */
export function toolchainEnv(
  resolved: ResolvedToolchain,
  base: EnvLike,
  platform: string,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) out[key] = value
  }
  const sep = pathSeparator(platform)
  const slash = platform === 'win32' ? '\\' : '/'
  /**
   * 要前置进 PATH 的目录（顺序即从左到右）。
   *
   * ⚠️ 先收集再一次性拼接，而不是 `prepend()` 三次：每次 prepend 都把上一次的
   * 结果推到右边，最终顺序取决于**代码顺序**（实测写成三段 prepend 时，
   * maven 会跑到 JDK 前面 —— 而 JDK 的 `java` 必须优先）。
   */
  const dirs: string[] = []

  if (resolved.jdk !== undefined) {
    const home = jdkHomeOf(resolved.jdk.path, platform)
    out.JAVA_HOME = home
    dirs.push(`${home}${slash}bin`)
  }
  if (resolved.node !== undefined) {
    const raw = resolved.node.path
    if (/[/\\]/.test(raw)) dirs.push(raw.replace(/[/\\][^/\\]+$/, ''))
  }

  if (dirs.length > 0) {
    const current = out.PATH ?? out.Path ?? ''
    out.PATH = current === '' ? dirs.join(sep) : `${dirs.join(sep)}${sep}${current}`
  }
  return out
}

/**
 * 运行日志头里那一行"用的是哪套环境"。
 *
 * 出问题第一眼能看到的东西，比"设置里写着 JDK 21"有用得多。
 * @param resolved - 解析结果。
 * @returns 形如 `JDK java-21 · Maven maven-3.9.8`；什么都没解析到时是空串。
 */
export function describeToolchain(resolved: ResolvedToolchain): string {
  const parts: string[] = []
  /**
   * 一项怎么显示：**路径的末段在前**（"哪个 JDK"才是重点），来源放括号里
   * （"JDK java-21 (JAVA_HOME)"）—— 只写 "JAVA_HOME" 说不出用的是哪个版本。
   */
  const label = (entry: ToolchainEntry): string => {
    const base = entry.path.replace(/[/\\]+$/, '').split(/[/\\]/).pop() ?? entry.path
    return entry.label === undefined ? base : `${base} (${entry.label})`
  }
  if (resolved.jdk !== undefined) parts.push(`JDK ${label(resolved.jdk)}`)
  if (resolved.maven !== undefined) parts.push(`Maven ${label(resolved.maven)}`)
  if (resolved.gradle !== undefined) {
    // Gradle 的路径末段永远是 `gradle`，版本才是"用的是哪套"，有版本就写版本。
    parts.push(`Gradle ${resolved.gradle.version ?? label(resolved.gradle)}`)
  }
  if (resolved.node !== undefined) parts.push(`Node ${label(resolved.node)}`)
  return parts.join(' · ')
}

// ───────────────────── 按工作区解析（ADR-0004） ─────────────────────
//
// ★ 工具链登记表**不再是进程级单例**。以前 `RunsService` 只 `seed` 一次，
//   后果是"两个工作区共用同一套 JDK"——A 项目选了 21，B 项目跟着变。
//   现在每次解析都按工作区现建一份登记表：项目配置 → 全局设置。
//   建表本身是纯内存操作（项目配置的读盘在 `project-config.ts`），
//   调用点是"启动/终端/jdtls/dev 编译"这几个**动作发生的那一刻**，所以
//   改配置不需要重启宿主。

/**
 * 全局设置里的工具链路径（= `RunsConfig` 的 dev 段）。
 *
 * ★ 票 14：Maven 的全局覆盖已归 lang-java 插件自己的配置（`Config.mavenCommand`），
 *   不再是核心配置项。JDK / Node 仍是核心拥有的（批次 3 再迁）。
 */
export interface GlobalToolchainPaths {
  readonly jdkPath?: string | undefined
  readonly nodePath?: string | undefined
}

/** `workspaceToolchain` 的输入。 */
export interface WorkspaceToolchainInput {
  /** 全局设置里的路径。 */
  readonly global: GlobalToolchainPaths
  /** 这个工作区的项目配置（可空 = 没有 / 读不出来）。 */
  readonly project?: Pick<ProjectConfig, 'toolchain'>
  /**
   * 插件注册规格解析出的工具链条目（顺序即优先级）。
   *
   * ★ 票 14：核心不再播种 Maven；由调用方把注册规格的 `resolve` 结果投影成条目
   *   后从这里登记（包括项目自带的 wrapper）。JDK / Node 仍是核心播种的。
   */
  readonly extraEntries?: readonly ToolchainEntry[]
}

/** 一个工作区的工具链解析结果。 */
export interface WorkspaceToolchain {
  /** 按本工作区优先级播种过的登记表（运行配置的 id 在这上面解析）。 */
  readonly registry: ToolchainRegistry
  /** 没有任何运行配置覆盖时的默认解析结果。 */
  readonly resolved: ResolvedToolchain
}

/**
 * 按工作区解析工具链（**纯内存**；读盘在调用方）。
 *
 * 优先级：项目配置 > 全局设置。运行配置的 ref 更靠前，但那是
 * `resolveToolchain(workspace.registry, config.toolchain)` 的事 —— 这里只负责
 * "把可选项按正确顺序摆好"。
 * @param input - 全局设置、项目配置、插件规格条目。
 * @returns 该工作区的登记表与默认解析。
 */
export function workspaceToolchain(input: WorkspaceToolchainInput): WorkspaceToolchain {
  const registry = new ToolchainRegistry()
  registry.seed(input.global, input.project?.toolchain)
  for (const entry of input.extraEntries ?? []) registry.register(entry)
  return { registry, resolved: resolveToolchain(registry) }
}

/**
 * 给显式解析出来的 JDK 条目**补上版本**（票 01：版本不符才判得出来）。
 *
 * 版本只能由宿主读一次（`<home>/bin/java -version`）：登记表是纯内存的，自己不
 * 起进程。补完后同一个 id 覆盖登记表条目（插入顺序不变，优先级不变）。
 * @param workspace - 解析结果。
 * @param version - 读到的版本；undefined = 不知道（条目原样保留）。
 * @returns 补过版本的解析结果（没有 JDK 时原样返回）。
 */
export function withJdkVersion(workspace: WorkspaceToolchain, version: string | undefined): WorkspaceToolchain {
  const jdk = workspace.resolved.jdk
  if (jdk === undefined || version === undefined || version.trim() === '') return workspace
  if (jdk.version === version) return workspace
  const patched: ToolchainEntry = { ...jdk, version }
  workspace.registry.register(patched)
  return { registry: workspace.registry, resolved: { ...workspace.resolved, jdk: patched } }
}

/** `workspaceEnv` 的输入。 */
export interface WorkspaceEnvInput {
  readonly resolved: ResolvedToolchain
  /** 宿主环境（`process.env`）。 */
  readonly base: EnvLike
  /** 项目配置里的 env（项目赢过宿主 env）。 */
  readonly projectEnv?: Readonly<Record<string, string>>
  /** 运行配置里的 env（**最高优先级**；来自用户显式保存的配置）。 */
  readonly overrides?: Readonly<Record<string, string>>
  readonly platform: string
}

/**
 * 解析结果 + 项目 env + 运行配置 env → **交给子进程的环境变量**。
 *
 * 四个注入路径（spawn / 终端 / jdtls / dev 编译）都用这一份合并顺序，
 * 这样"运行用 21、终端用 17"的漂移在结构上就不可能出现：
 *
 * ```
 * 宿主 env  <  项目 env  <  运行配置 env
 * ```
 * （工具链的 `JAVA_HOME` / `PATH` 由 {@link toolchainEnv} 在宿主 env 之上
 * 覆盖，所以项目里的 `JAVA_HOME` 会被解析结果顶掉 —— 这是刻意的：解析链
 * 已经决定用哪个 JDK，env 只是附加变量。）
 * @param input - 解析结果、基础环境、两层覆盖、平台。
 * @returns 新对象（含 PATH 前置）。
 */
export function workspaceEnv(input: WorkspaceEnvInput): Record<string, string> {
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries(input.base)) {
    if (value !== undefined) merged[key] = value
  }
  for (const [key, value] of Object.entries(input.projectEnv ?? {})) merged[key] = value
  const env = toolchainEnv(input.resolved, merged, input.platform)
  for (const [key, value] of Object.entries(input.overrides ?? {})) env[key] = value
  return env
}

/**
 * 解析结果 → java 可执行文件（jdtls / dev / 调试都该用同一个）。
 * @param resolved - 解析结果。
 * @param platform - 平台。
 * @returns 绝对路径；没有 JDK 时 undefined（调用方退回 `java`）。
 */
export function javaExecutableOf(resolved: ResolvedToolchain, platform: string): string | undefined {
  if (resolved.jdk === undefined) return undefined
  const home = jdkHomeOf(resolved.jdk.path, platform)
  return `${home}${platform === 'win32' ? '\\' : '/'}bin${platform === 'win32' ? '\\' : '/'}${platform === 'win32' ? 'java.exe' : 'java'}`
}

/**
 * 解析结果 → javac（JDI 热替换小工具要用）。
 * @param resolved - 解析结果。
 * @param platform - 平台。
 * @returns 绝对路径；没有 JDK 时 undefined。
 */
export function javacExecutableOf(resolved: ResolvedToolchain, platform: string): string | undefined {
  if (resolved.jdk === undefined) return undefined
  const home = jdkHomeOf(resolved.jdk.path, platform)
  return `${home}${platform === 'win32' ? '\\' : '/'}bin${platform === 'win32' ? '\\' : '/'}${platform === 'win32' ? 'javac.exe' : 'javac'}`
}
