/**
 * **Maven 构建工具适配器**（票 12）：把 Maven 独占的项目模型、模块解析、classpath、
 * 编译与检测收成一个完整的 `BuildToolContribution`，由插件入口注册到构建工具面。
 *
 * ## 边界（ADR-0018 第 3/4/6 条）
 *
 * - 只描述**构建**：`detect` / `projectModel` / `unitForFile` / `classpath` / `compile`
 *   （`lspSettings` 留到票 14 迁 settings.xml 提供逻辑）。环境检查、运行贡献、
 *   工具链安装都不在这里，各有自己的注册面。
 * - 语言层只认端口：本文件是 Maven 知识在语言插件里的**唯一出口**；消费方拿到的
 *   `JvmBuildPort` 就是这份贡献的结构子集，核心不写适配器。
 * - 不拿 cordis：宿主能力（`fs` / `subprocess`）由插件入口注入，
 *   `BuildToolContext` 由核心在调用时给（工作区根 / 平台 / env / 工具链 / 取消信号）。
 *
 * ## 行为与今天一致
 *
 * classpath 与编译**没有第二份实现**：它们分别调用搬进 `build/maven/` 的
 * `unitClasspath`（dev loop 的同一套组装）与 `compileModule`（启动前编译的同一套
 * 命令与重试策略）。适配器只是把「Maven 命令从哪来」换成 `ctx.toolchain`，
 * 把「怎么跑命令」换成注入的 `subprocess`。
 *
 * 项目模型用共享的 `readMavenModules` 投影：每个 `<modules>` 条目一个构建单元，
 * 根聚合模块的 `dir` 是空串；`unitForFile` 的「最长前缀模块、根模块兜底」与
 * `materialize.ts` 的 `moduleOf` 同一语义（票 10 才把它切到端口）。
 */
import type {
  BuildToolContext,
  BuildToolAdapter,
  BuildUnit,
  BuildWarning,
  Classpath,
  CompileResult,
  ProjectModel,
} from '../../contracts.js'
import type { DevToolchain, DevWarning } from '../../contracts.js'
import { existsAsFile, type FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import { hasMavenProject, readMavenModules, type MavenModule } from '@zhangzhian/dsh-ide-shared/maven'
import path from 'node:path'
import { readProjectJavaTarget, type JavaTargetFact } from './java-target.js'
import { findLombokJar, readProjectLombok } from './lombok.js'
import {
  mavenLocalRepositoryOf,
  unitClasspath,
  type ClasspathSettings,
  type CommandHost,
} from './classpath.js'
import { compileModule, type CompileHost, type CompileSettings } from './compiler.js'
import { runBuildCommand, type BuildSubprocess } from './subprocess.js'

/** Maven 的构建工具 id（注册面按它解析当前工作区用哪一个）。 */
export const MAVEN_BUILD_TOOL_ID = 'maven'

/** Maven 的显示名。 */
export const MAVEN_BUILD_TOOL_LABEL = 'Maven'

/** 标志文件（工作区相对）：出现即说明工作区可能归 Maven 管。 */
const BUILD_FILES = ['pom.xml'] as const

/**
 * 适配器默认的编译超时（毫秒）。
 *
 * 与 core dev 配置的默认值（300_000）一致：适配器没有插件设置，票 14 接 settings
 * 之前先用同一份默认值，保证「设置没接」时命令行行为不变。
 */
const DEFAULT_COMPILE_TIMEOUT_MS = 300_000

/**
 * 适配器跑 Maven 命令用的配置子集。
 *
 * 没有插件设置可读（`devMavenCommand` 由核心 dev 配置提供）；命令拼法与 dev loop
 * 完全一致，只在「没有全局设置」时退回命令名 + PATH。
 */
/**
 * 适配器跑命令用的配置。
 *
 * ★ 票 14：`devMavenCommand` 已从核心配置移除，改由插件自己的 `Config.mavenCommand`
 *   兜底（非空时等价于旧全局设置）。工具链解析出的 buildTool 仍优先（见
 *   `classpath.ts` 的 `mavenCommand`）。
 * @param deps - 适配器依赖。
 * @returns 兼容既有命令拼法的设置快照。
 */
function commandSettingsOf(deps: MavenBuildToolDeps): ClasspathSettings & CompileSettings {
  return {
    devMavenCommand: deps.mavenCommand?.().trim() ?? '',
    devCompileTimeoutMs: DEFAULT_COMPILE_TIMEOUT_MS,
    devAllowOnline: true,
    devExtraClasspath: [],
  }
}

/**
 * 适配器依赖：插件入口注入的宿主能力。
 *
 * 都是**取值函数**而不是值本身：插件加载时服务可能还没就绪（或是被禁用的），
 * 调用时再取；拿不到时端口给可读告警而不是拖垮注册。
 */
export interface MavenBuildToolDeps {
  /** 插件 ctx 的文件系统（`ctx.get('fs')`；缺省时 detect 为 false、模型为空）。 */
  readonly fs: () => FsLike<unknown> | undefined
  /** 插件 ctx 的子进程能力（`ctx.get('subprocess')` 的结构子集）。 */
  readonly subprocess: () => BuildSubprocess | undefined
  /** 插件自己的 Maven 全局覆盖（`Config.mavenCommand`；票 14 从核心 dev 配置搬来）。 */
  readonly mavenCommand?: () => string
}

/** 造一条可读告警。 */
function warning(code: string, message: string): BuildWarning {
  return { code, message }
}

/** 把 dev 侧的告警投影成构建契约的告警（字段同名同义，只是不带内部类型）。 */
function fromDevWarnings(warnings: readonly DevWarning[]): BuildWarning[] {
  return warnings.map((item) => warning(item.code, item.message))
}

/** 把异常压成一行可读原因（只进告警，不给栈）。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 用户主目录（跨平台；与核心 jdtls 侧的 `homeDir()` 同一口径）。
 * @returns 主目录（绝对路径或 `.`）。
 */
function homeDirOf(): string {
  return process.env.HOME ?? process.env.USERPROFILE ?? '.'
}

/**
 * 交给语言服务的 Maven 构建配置（票 14）：`~/.m2/settings.xml` 存在才给路径。
 *
 * 与搬家前核心 `locateJavaCore` 的判据一致（存在性只在调用这一刻现探）；
 * settings.xml 的解析 / 代理细节不在这一层 —— 它只是把「用户级 settings 在哪」
 * 这个事实交给 jdtls，由 jdtls 自己读。
 * 还附带项目 Lombok 的本地 jar 路径（`lombokJar`），给 Java 语言服务挂
 * `-javaagent`；项目没声明 Lombok 或本地没有 jar 时不出现该字段。
 * @param ctx - 构建工具上下文。
 * @param deps - 适配器依赖（子进程 / 文件系统）。
 * @param fs - 插件文件系统（没有时给不出事实，返回 undefined）。
 * @returns 可交给语言服务的设置（没有事实时 undefined）。
 */
async function lspSettingsOf(
  ctx: BuildToolContext,
  deps: MavenBuildToolDeps,
  fs: FsLike<unknown> | undefined,
): Promise<Record<string, unknown> | undefined> {
  if (fs === undefined) return undefined
  const root = typeof ctx.root === 'string' ? ctx.root : ''
  const signal = ctx.signal
  let mavenUserSettings: string | undefined
  try {
    if (await existsAsFile(fs, homeDirOf(), '.m2/settings.xml')) {
      mavenUserSettings = `${homeDirOf()}/.m2/settings.xml`
    }
  } catch {
    mavenUserSettings = undefined
  }
  /*
   * 项目目标 Java 版本：交给 jdtls 选版本、也交给设置页显示。
   * 读不到（没有 pom / fs 不可用 / 认不出写法）就是「没有事实」，不瞎猜。
   */
  const javaTarget: JavaTargetFact | undefined =
    root === '' ? undefined : await readProjectJavaTarget(fs, root, signal).catch(() => undefined)
  const lombokJar = root === '' ? undefined : await lombokJarOf(ctx, deps, fs, root).catch(() => undefined)
  if (mavenUserSettings === undefined && javaTarget === undefined && lombokJar === undefined) return undefined
  return {
    ...(mavenUserSettings === undefined ? {} : { mavenUserSettings }),
    ...(javaTarget === undefined ? {} : { javaTarget }),
    ...(lombokJar === undefined ? {} : { lombokJar }),
  }
}

/**
 * 项目 Lombok 的 jar 路径：先确认工作区确实声明了它，再问当前 Maven 工具链的
 * 本地仓库（解析失败/没有子进程时退回 `~/.m2/repository`）。
 * @param ctx - 构建工具上下文。
 * @param deps - 适配器依赖。
 * @param fs - 插件文件系统。
 * @param root - 工作区根。
 * @returns jar 绝对路径；不存在时 undefined。
 */
async function lombokJarOf(
  ctx: BuildToolContext,
  deps: MavenBuildToolDeps,
  fs: FsLike<unknown>,
  root: string,
): Promise<string | undefined> {
  const fact = await readProjectLombok(fs, root, ctx.signal)
  if (!fact.declared) return undefined
  const fallback = path.join(homeDirOf(), '.m2', 'repository')
  const repositories: string[] = []
  const subprocess = deps.subprocess()
  if (subprocess !== undefined && typeof ctx.platform === 'string' && ctx.toolchain !== undefined) {
    try {
      const host = commandHostOf(ctx, subprocess)
      const toolchain = await toolchainOf(ctx)
      const resolved = await mavenLocalRepositoryOf(host, commandSettingsOf(deps), root, toolchain)
      if (resolved !== '') repositories.push(resolved)
    } catch {
      // 本地仓库解析失败不拖垮语言服务：下面还有默认仓库兜底。
    }
  }
  if (!repositories.includes(fallback)) repositories.push(fallback)
  return findLombokJar(fs, repositories, fact.version, ctx.signal)
}

/**
 * 当前 reactor 的模块目录列表（工作区相对）。
 *
 * 编译端口用它决定「`-pl` 还是 `-f` 兜底」（模块离开 reactor 时不发一条注定失败
 * 的 `-pl`）。拿不到清单（fs 不可用 / 解析抛错）时返回 `undefined`：维持 `-pl`，
 * 不能拿"没校验成功"当"不匹配"去做无依据的降级。
 * @param fsLike - 插件文件系统。
 * @param root - 工作区根。
 * @returns 模块目录；无法解析时为 undefined。
 */
async function reactorDirsOf(fsLike: FsLike<unknown> | undefined, root: string): Promise<readonly string[] | undefined> {
  if (fsLike === undefined) return undefined
  try {
    return (await readMavenModules(fsLike, root, '')).map((module) => module.dir)
  } catch {
    return undefined
  }
}

/** 工作区相对目录归一：`/` 分隔、无首尾斜杠。根模块是空串。 */
function normalizeDir(dir: string): string {
  return dir.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
}

/** 工作区相对路径拼接（根模块空串时直接用子路径）。 */
function joinRelative(dir: string, child: string): string {
  return dir === '' ? child : `${dir}/${child}`
}

/**
 * 一个 Maven 模块 → 构建单元。
 *
 * 源根 / 输出目录 / 资源目录按 Maven 约定给（与项目里实际用的路径一致）：
 * `src/main/java`、`target/classes`、`src/main/resources`。GAV 与 Spring Boot 插件
 * 事实放 `metadata`（核心不解释，留给以后按需扩展）。
 * @param module - `readMavenModules` 的一条模块。
 * @returns 构建契约里的构建单元。
 */
function unitOf(module: MavenModule): BuildUnit {
  const dir = normalizeDir(module.dir)
  return {
    // 目录是稳定的：同一份工作区里唯一，GAV 可能缺字段 / 跨模块重复。
    id: `maven:${dir}`,
    dir,
    // artifactId 是用户认得的名字；没有（`<modules>` 里声明但 pom 缺失）时退回目录。
    name: module.artifactId ?? (dir === '' ? 'root' : dir),
    kind: dir === '' ? 'project' : 'module',
    sourceRoots: [joinRelative(dir, 'src/main/java')],
    outputDirs: [joinRelative(dir, 'target/classes')],
    resourceDirs: [joinRelative(dir, 'src/main/resources')],
    metadata: {
      ...(module.artifactId === undefined ? {} : { artifactId: module.artifactId }),
      ...(module.packaging === undefined ? {} : { packaging: module.packaging }),
      ...(module.parentArtifactId === undefined ? {} : { parentArtifactId: module.parentArtifactId }),
      hasBootPlugin: module.hasBootPlugin,
      managedOnly: module.managedOnly,
      declared: module.declared,
    },
  }
}

/** 一个工作区相对路径所在目录（根目录是空串）。 */
function dirOf(relative: string): string {
  const cut = relative.lastIndexOf('/')
  return cut < 0 ? '' : relative.slice(0, cut)
}

/**
 * 含这个文件的最内层构建单元。
 *
 * 必须取**最长**前缀：根单元能覆盖工作区里的任何文件，模块单元才是更精确的答案；
 * 根单元只做兜底（与 `materialize.ts` 的 `moduleOf` 同一语义）。
 * @param units - 项目模型里的构建单元。
 * @param dir - 文件所在目录（工作区相对）。
 * @returns 命中的单元；一个都不覆盖时 undefined。
 */
function unitOfDir(units: readonly BuildUnit[], dir: string): BuildUnit | undefined {
  let best: BuildUnit | undefined
  for (const unit of units) {
    const normalized = normalizeDir(unit.dir)
    if (normalized === '') {
      // 根单元：先记下来，被更长的前缀覆盖掉。
      best ??= unit
      continue
    }
    if (dir === normalized || dir.startsWith(`${normalized}/`)) {
      if (best === undefined || normalized.length > normalizeDir(best.dir).length) best = unit
    }
  }
  return best
}

/**
 * 客户端给的路径 → 工作区相对路径。
 *
 * 接受相对路径与「工作区根开头的绝对路径」；`..` 逃出工作区、以及工作区外的绝对
 * 路径返回 undefined（不属于任何构建单元是合法状态，不能误判成根单元）。
 * @param ctx - 构建工具上下文（要 `root`）。
 * @param file - 客户端给的路径。
 * @returns 工作区相对路径；工作区外为 undefined。
 */
function workspaceRelative(ctx: BuildToolContext, file: string): string | undefined {
  const root = ctx.root.replaceAll('\\', '/').replace(/\/+$/g, '')
  let relative = file.replaceAll('\\', '/')
  if (relative === root) return ''
  if (relative.startsWith(`${root}/`)) relative = relative.slice(root.length + 1)
  else if (relative.startsWith('/') || /^[A-Za-z]:\//.test(relative)) return undefined
  const parts: string[] = []
  for (const segment of relative.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (parts.length === 0) return undefined
      parts.pop()
      continue
    }
    parts.push(segment)
  }
  return parts.join('/')
}

/**
 * 读这个工作区的项目模型。
 *
 * 只有根 `pom.xml` 存在才会被 `detect` 选中；读不到 fs 或解析失败时返回空模型 +
 * 可读告警（模型不完整也要给可用部分，不抛）。
 * @param ctx - 构建工具上下文。
 * @param deps - 注入的宿主能力。
 * @returns 项目模型。
 */
async function projectModelOf(ctx: BuildToolContext, deps: MavenBuildToolDeps): Promise<ProjectModel> {
  const fs = deps.fs()
  if (fs === undefined) {
    return {
      units: [],
      warnings: [warning('fs-unavailable', 'the host filesystem service is unavailable; the build model cannot be read')],
    }
  }
  try {
    const modules = await readMavenModules(fs, ctx.root, '', ctx.signal)
    return { units: modules.map(unitOf), warnings: [] }
  } catch (cause) {
    return {
      units: [],
      warnings: [warning('maven-model', `Could not read the build model: ${describeError(cause)}`)],
    }
  }
}

/** 工作区环境变量快照 → 工具链 env（丢掉 undefined 项）。 */
function envOf(ctx: BuildToolContext): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(ctx.env)) {
    if (value !== undefined) env[key] = value
  }
  return env
}

/**
 * 适配器用的工具链：Maven 可执行文件从 `ctx.toolchain` 解析，env 用 `ctx.env`。
 *
 * 解析不到（没配 / 探测失败）时省略 `buildTool`，命令退回 `mvn`（PATH）——
 * 与 dev loop 的 `mavenCommand` 兜底一致，不在这里猜安装目录。
 * @param ctx - 构建工具上下文。
 * @returns 兼容既有命令拼法的工具链快照。
 */
async function toolchainOf(ctx: BuildToolContext): Promise<DevToolchain> {
  let resolved: { readonly path: string; readonly version?: string } | undefined
  try {
    resolved = await ctx.toolchain.resolve('maven')
  } catch {
    // 工具链解析失败只影响「用哪个命令」；退回 PATH 上的命令，不拖垮端口。
    resolved = undefined
  }
  const env = envOf(ctx)
  return {
    ...(resolved === undefined ? {} : { buildTool: resolved.path }),
    ...(Object.keys(env).length === 0 ? {} : { env }),
  }
}

/**
 * 造「跑命令 + 日志」的窄面：classpath 组装与编译只用这两个成员。
 * @param ctx - 构建工具上下文（显式平台与日志）。
 * @param subprocess - 注入的子进程能力。
 * @returns classpath / 编译共用的 host 窄面。
 */
function commandHostOf(ctx: BuildToolContext, subprocess: BuildSubprocess): CommandHost & CompileHost {
  return {
    runCommand: (argv, options) =>
      runBuildCommand(subprocess, argv, {
        ...options,
        platform: ctx.platform,
      }),
    log: (level, message) => {
      ctx.log(level, message)
    },
  }
}

/** 构建单元的运行时 classpath（包装搬进来的 `unitClasspath`）。 */
async function classpathOf(
  ctx: BuildToolContext,
  unit: BuildUnit,
  deps: MavenBuildToolDeps,
): Promise<Classpath> {
  const subprocess = deps.subprocess()
  if (subprocess === undefined) {
    return {
      entries: [],
      warnings: [warning('subprocess-unavailable', 'the host subprocess service is unavailable; the classpath cannot be resolved')],
    }
  }
  try {
    const resolved = await unitClasspath({
      root: ctx.root,
      module: unit.dir,
      fsLike: deps.fs(),
      host: commandHostOf(ctx, subprocess),
      settings: commandSettingsOf(deps),
      toolchain: await toolchainOf(ctx),
    })
    return {
      entries: resolved.entries,
      systemEntries: resolved.systemEntries,
      warnings: fromDevWarnings(resolved.warnings),
    }
  } catch (cause) {
    return {
      entries: [],
      warnings: [warning('maven-classpath', `Could not resolve the classpath of ${unit.name}: ${describeError(cause)}`)],
    }
  }
}

/**
 * 编译一个构建单元（包装搬进来的 `compileModule`）。
 *
 * reactor 模块列表从项目模型来：不在 reactor 里的模块仍走 `-f` 兜底（票 01 语义），
 * 而不是发一条注定失败的 `-pl`。
 */
async function compileOf(
  ctx: BuildToolContext,
  unit: BuildUnit,
  deps: MavenBuildToolDeps,
): Promise<CompileResult> {
  const subprocess = deps.subprocess()
  if (subprocess === undefined) {
    return {
      ok: false,
      ms: 0,
      reason: 'the host subprocess service is unavailable; the build unit cannot be compiled',
    }
  }
  try {
    const built = await compileModule(
      commandHostOf(ctx, subprocess),
      commandSettingsOf(deps),
      ctx.root,
      unit.dir,
      await toolchainOf(ctx),
      // reactor 列表拿不到时传 undefined（维持 -pl）；拿得到才允许 -f 兜底。
      await reactorDirsOf(deps.fs(), ctx.root),
    )
    const output = built.err !== '' ? built.err : built.out
    return {
      ok: built.ok,
      ms: built.ms,
      ...(output.trim() === '' ? {} : { output }),
      ...(built.reason === undefined ? {} : { reason: built.reason }),
      ...(built.initialLog === undefined ? {} : { initialLog: built.initialLog }),
    }
  } catch (cause) {
    return {
      ok: false,
      ms: 0,
      reason: `Could not compile ${unit.name}: ${describeError(cause)}`,
    }
  }
}

/**
 * 造 Maven 的完整构建工具贡献。
 *
 * 注册后核心按注册顺序解析：只有工作区根有 `pom.xml` 时 `detect` 才会确认它，
 * 因此没有 pom 的工作区不会被误注册成 Maven 项目。
 * @param deps - 插件入口注入的宿主能力（fs / 子进程）。
 * @returns 包内构建工具适配器（v2 build provider 直接消费）。
 */
export function createMavenBuildTool(deps: MavenBuildToolDeps): BuildToolAdapter {
  return {
    id: MAVEN_BUILD_TOOL_ID,
    label: MAVEN_BUILD_TOOL_LABEL,
    buildFiles: BUILD_FILES,
    /**
     * 工作区根有 `pom.xml` 才算 Maven 工程。
     *
     * `readMavenModules` 在没有 pom 时也会兜底出根模块（模块树要显示聚合根），
     * 所以检测必须单独问「根 pom 在不在」，不能看模块清单。
     */
    detect: async (ctx: BuildToolContext): Promise<boolean> => {
      const fs = deps.fs()
      if (fs === undefined) return false
      try {
        return await hasMavenProject(fs, ctx.root, ctx.signal)
      } catch {
        return false
      }
    },
    projectModel: (ctx: BuildToolContext): Promise<ProjectModel> => projectModelOf(ctx, deps),
    unitForFile: async (ctx: BuildToolContext, file: string): Promise<BuildUnit | undefined> => {
      const relative = workspaceRelative(ctx, file)
      if (relative === undefined) return undefined
      const model = await projectModelOf(ctx, deps)
      return unitOfDir(model.units, dirOf(relative))
    },
    classpath: (ctx: BuildToolContext, unit: BuildUnit): Promise<Classpath> => classpathOf(ctx, unit, deps),
    compile: (ctx: BuildToolContext, unit: BuildUnit): Promise<CompileResult> => compileOf(ctx, unit, deps),
    /**
     * 交给语言服务的构建配置（票 14）：用户级 `settings.xml` 路径、项目 Java
     * 版本、项目 Lombok jar。
     *
     * 没有文件 → undefined（语言服务用默认）；核心把它原样塞进 jdtls 的
     * 设置树，由适配器按 jdtls 协议键（`java.configuration.maven.*`）消费。
     */
    lspSettings: async (ctx: BuildToolContext): Promise<Record<string, unknown> | undefined> =>
      lspSettingsOf(ctx, deps, deps.fs()),
  }
}
