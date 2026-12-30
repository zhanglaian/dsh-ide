/**
 * **Gradle 工具链规格**（票 01）：解析四层、版本探测、环境变量映射、可选安装。
 *
 * ```
 * 项目配置 toolchain.gradle
 *   → 工作区 gradlew / gradlew.bat（工作区事实，不是探测）
 *   → 全局设置 gradle.command（ADR-0021）
 *   → 产品自装目录 <toolchainRoot>/gradle/<最高合法版本>/bin/gradle
 * ```
 *
 * 最后一层是**产品自己的目录**（Maven 的 `<toolchainRoot>/maven/<version>` 同口径），
 * 不是扫盘：不读 `GRADLE_HOME` / PATH，也不看 `~/.gradle/wrapper/dists`。
 */
import { join } from 'node:path'
import { existsAsFile, listDirIfPresent, type FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import { ideHomeDirOf } from '@zhangzhian/dsh-ide-shared/ide-home'
import { windowsCommandArgv } from '@zhangzhian/dsh-ide-shared/subprocess'
import type {
  ToolchainInstallContext,
  ToolchainInstallOptions,
  ToolchainInstallResult,
  ToolchainResolveContext,
  ToolchainResolvedPath,
  ToolchainSpec,
} from '../contracts.js'
import type { BuildSubprocess } from '../subprocess.js'
import { gradleInstallDepsOf, installGradle } from './install.js'
import {
  GRADLE_TOOLCHAIN_DIR,
  compareGradleVersions,
  gradleExecutableOfHome,
  gradleHomeOf,
  isSupportedGradleVersion,
  parseGradleVersion,
} from './versions.js'

/** Gradle 工具链种类（与构建工具 / 运行配置里的 via id 同名）。 */
export const GRADLE_TOOLCHAIN_KIND = 'gradle'

/** 版本探测超时（探测失败不让设置页保存失败）。 */
const VERSION_TIMEOUT_MS = 3_000

/** 规格依赖：宿主能力全部注入（单测给假实现，不碰进程与磁盘）。 */
export interface GradleToolchainSpecDeps {
  /** 插件 ctx 的文件系统（`ctx.get('fs')`）。 */
  readonly fs: () => FsLike<unknown> | undefined
  /** 插件 ctx 的子进程能力（版本探测 / 安装自检 / 解压）。 */
  readonly subprocess: () => BuildSubprocess | undefined
  /** 全局工具链目录（产品自装 Gradle 的落地位置）。 */
  readonly toolchainRoot: () => string
  /** 用户主目录（缺省 `HOME` / `USERPROFILE`；探测子进程的 cwd 用）。 */
  readonly home?: () => string
  /** 当前平台（缺省 `process.platform`；探测 argv 的平台分支测试可注入）。 */
  readonly platform?: () => string
  /** 当前时间（临时目录后缀；测试固定）。 */
  readonly now?: () => number
}

/** 跑一条命令读版本的执行能力（注入点）。 */
export interface GradleVersionExec {
  run(
    argv: readonly string[],
    options: { readonly cwd?: string; readonly timeoutMs?: number },
  ): Promise<{ readonly code: number | null; readonly out: string; readonly err: string }>
}

/** 去尾分隔符。 */
function trimTrailingSeparators(value: string): string {
  return value.replace(/[/\\]+$/u, '')
}

/** 平台分隔符。 */
function separatorOf(platform: string): string {
  return platform === 'win32' ? '\\' : '/'
}

/**
 * 全局工具链目录（产品下载的 Gradle 装在这里；**跨工作区共享**）。
 *
 * 与核心 `toolchainRoot()` 同口径：默认 `~/.dsh/dshIDE/toolchains`，
 * `DSH_DEVTOOLS_TOOLCHAINS` 可改成别的可写目录。
 * @param env - 环境变量快照。
 * @param home - 用户主目录。
 * @returns 工具链根目录（绝对路径）。
 */
export function gradleToolchainRootOf(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string {
  const configured = env.DSH_DEVTOOLS_TOOLCHAINS?.trim() ?? ''
  return configured === '' ? join(ideHomeDirOf(home), 'toolchains') : configured
}

/**
 * 一个路径是不是**项目自带的 Gradle wrapper**（`gradlew` / `gradlew.bat`）。
 * @param raw - 路径。
 * @returns 是 wrapper 则 true。
 */
export function isGradleWrapperPath(raw: string): boolean {
  return /[/\\]gradlew(?:\.(?:bat|cmd))?$/iu.test(raw.trim().replace(/[/\\]+$/u, ''))
}

/**
 * 一个「配置里的 Gradle 路径」→ 可执行文件。
 *
 * 四种写法都要能用（`gradle` 命令名 / 安装目录 / `bin/gradle` / 项目 `gradlew`）：
 * 命令名返回 undefined（交给 PATH，不自己猜安装目录）；wrapper 原样返回。
 * @param raw - 配置值。
 * @param platform - 平台。
 * @returns 可执行文件绝对路径或 undefined。
 */
export function gradleExecutableFrom(raw: string, platform: string): string | undefined {
  const value = raw.trim()
  if (value === '' || !/[/\\]/u.test(value)) return undefined
  const trimmed = value.replace(/[/\\]+$/u, '')
  if (isGradleWrapperPath(trimmed)) return trimmed
  // `.../bin/gradle` 或带扩展名的可执行文件；裸 `.../gradle` 更可能是安装目录。
  if (/[/\\]bin[/\\]gradle(?:\.(?:bat|cmd|exe))?$/iu.test(trimmed)) return trimmed
  if (/[/\\]gradle\.(?:bat|cmd|exe)$/iu.test(trimmed)) return trimmed
  const sep = separatorOf(platform)
  return `${trimmed}${sep}bin${sep}${platform === 'win32' ? 'gradle.bat' : 'gradle'}`
}

/** 一个已解析的安装路径 → Gradle home（`.../bin/gradle` 取上一层，目录原样）。 */
function installedHomeOf(raw: string): string {
  const value = trimTrailingSeparators(raw)
  const executable = /^(.*)[/\\]bin[/\\]gradle(?:\.(?:bat|cmd|exe))?$/iu.exec(value)
  if (executable?.[1] !== undefined) return executable[1]
  if (/[/\\]bin$/iu.test(value)) return value.replace(/[/\\]bin$/u, '')
  return value
}

/**
 * `ctx.subprocess` → 版本探测用 exec（短超时、收集输出、失败不抛）。
 * @param subprocess - 宿主子进程能力。
 * @param platform - 目标平台（Windows 上 `gradle.bat` 要经 cmd 壳）。
 * @param home - 工作目录兜底。
 * @returns 注入用 exec；没有子进程能力时 undefined。
 */
export function gradleProbeExecOf(
  subprocess: BuildSubprocess | undefined,
  platform: string,
  home: string,
): GradleVersionExec | undefined {
  if (subprocess === undefined) return undefined
  return {
    async run(argv, options) {
      let handle
      try {
        handle = subprocess.spawn({
          argv: windowsCommandArgv(argv, platform),
          cwd: options.cwd ?? home,
          stdio: {
            stdin: 'ignore',
            stdout: { maxBytes: 256 * 1024 },
            stderr: { maxBytes: 256 * 1024 },
          },
          graceMs: 1_000,
        })
      } catch (cause) {
        return { code: null, out: '', err: cause instanceof Error ? cause.message : String(cause) }
      }
      const timer = setTimeout(() => handle.terminate(), options.timeoutMs ?? VERSION_TIMEOUT_MS)
      let code: number | null = null
      try {
        code = (await handle.done).exitCode
      } catch {
        code = null
      } finally {
        clearTimeout(timer)
      }
      await handle.waitForExit().catch(() => false)
      return {
        code,
        out: handle.collected.stdout?.readFrom(0).text ?? '',
        err: handle.collected.stderr?.readFrom(0).text ?? '',
      }
    },
  }
}

/**
 * 造 Gradle 工具链规格。
 * @param deps - 宿主能力（插件入口注入；单测注入假实现）。
 * @returns 包内工具链规格（v2 toolchain provider / GradleService 直接消费）。
 */
export function createGradleToolchainSpec(deps: GradleToolchainSpecDeps): ToolchainSpec {
  const homeOf = (): string =>
    trimTrailingSeparators(deps.home?.() ?? process.env.HOME ?? process.env.USERPROFILE ?? '.')
  const platformOf = (): string => deps.platform?.() ?? process.platform

  /** 项目自带的 wrapper 路径（工作区事实：`<root>/gradlew` / `<root>/gradlew.bat`）。 */
  const wrapperOf = async (ctx: ToolchainResolveContext): Promise<string | undefined> => {
    const fs = deps.fs()
    if (fs === undefined) return undefined
    const name = ctx.platform === 'win32' ? 'gradlew.bat' : 'gradlew'
    if (await existsAsFile(fs, ctx.root, name)) {
      return `${trimTrailingSeparators(ctx.root)}${separatorOf(ctx.platform)}${name}`
    }
    return undefined
  }

  /**
   * 产品自装目录里最高的一套：只认合法 8.x 目录名（临时目录以 `.` 开头，天然被挡掉）。
   * 版本从目录名读，不跑 `gradle --version` —— 这是解析链上的热路径。
   */
  const installedGradleOf = async (ctx: ToolchainResolveContext): Promise<string | undefined> => {
    const fs = deps.fs()
    if (fs === undefined) return undefined
    const root = deps.toolchainRoot()
    const entries = await listDirIfPresent(fs, root, GRADLE_TOOLCHAIN_DIR)
    const versions = entries
      .filter((entry) => entry.type === 'directory' && isSupportedGradleVersion(entry.name))
      .map((entry) => entry.name)
    versions.sort((left, right) => compareGradleVersions(right, left))
    const executableName = ctx.platform === 'win32' ? 'gradle.bat' : 'gradle'
    for (const version of versions) {
      if (await existsAsFile(fs, root, `${GRADLE_TOOLCHAIN_DIR}/${version}/bin/${executableName}`)) {
        return gradleExecutableOfHome(gradleHomeOf(root, version), ctx.platform)
      }
    }
    return undefined
  }

  /**
   * 一个配置值 → 解析结果（目录 → `bin/gradle`；命令名 / wrapper 原样）。
   *
   * 裸命令名（`gradle`）保留原值：它靠用户声明的 PATH 跑，核心按"声明即可用"处理。
   */
  const pathOf = (
    raw: string,
    source: 'project' | 'global',
    platform: string,
  ): ToolchainResolvedPath => {
    const executable = gradleExecutableFrom(raw, platform)
    return { path: executable ?? raw.trim(), source }
  }

  return {
    kind: GRADLE_TOOLCHAIN_KIND,
    label: 'Gradle',
    // IDE 配置（票 03 / 05：Java 域字面量与 runs / lang-java / workbench 逐字一致）。
    domain: { id: 'java', order: 10, label: 'domain.java', description: 'domain.java.description' },
    owner: 'dsh-ide-build-gradle',
    sectionOrder: 30,
    settings: [{ key: 'command', label: 'toolchain.gradle.command', type: 'path' }],
    normalizePath: (raw, platform) => {
      const trimmed = trimTrailingSeparators(raw.trim())
      if (platform === 'win32') return trimmed.replaceAll('/', '\\')
      return trimmed.replaceAll('\\', '/')
    },
    probeVersion: async (path) => {
      const platform = platformOf()
      const executable = gradleExecutableFrom(path, platform) ?? (path.trim() === '' ? undefined : path.trim())
      if (executable === undefined) return undefined
      const exec = gradleProbeExecOf(deps.subprocess(), platform, homeOf())
      if (exec === undefined) return undefined
      try {
        const result = await exec.run([executable, '--version'], {})
        return parseGradleVersion(`${result.out}\n${result.err}`)
      } catch {
        return undefined
      }
    },
    resolve: async (ctx: ToolchainResolveContext): Promise<ToolchainResolvedPath | undefined> => {
      // ① 项目配置里显式选的（用户意图最具体）
      const project = (ctx.projectToolchain[GRADLE_TOOLCHAIN_KIND] ?? '').trim()
      if (project !== '') return pathOf(project, 'project', ctx.platform)
      // ② 项目自带的 wrapper（工作区事实，不是探测）
      const wrapper = await wrapperOf(ctx)
      if (wrapper !== undefined) return { path: wrapper, source: 'project', wrapper: true }
      // ③ 全局设置（ADR-0021）
      const globalCommand = (ctx.settings?.command ?? '').trim()
      if (globalCommand !== '') return pathOf(globalCommand, 'global', ctx.platform)
      // ④ 产品自装目录（只认 `<toolchainRoot>/gradle/<version>`，不扫系统目录）
      const installed = await installedGradleOf(ctx)
      if (installed !== undefined) return { path: installed, source: 'global' }
      return undefined
    },
    install: async (
      options: ToolchainInstallOptions,
      ctx: ToolchainInstallContext,
      signal?: AbortSignal,
    ): Promise<ToolchainInstallResult> => {
      const env: Record<string, string> = {}
      for (const [key, value] of Object.entries(ctx.env)) {
        if (value !== undefined) env[key] = value
      }
      const result = await installGradle(
        {
          toolchainRoot: ctx.toolchainRoot,
          platform: ctx.platform,
          env,
          options: {
            ...(options.version === undefined ? {} : { version: options.version }),
            force: options.force === true,
          },
          ...(signal === undefined ? {} : { signal }),
        },
        gradleInstallDepsOf({
          fs: deps.fs,
          subprocess: deps.subprocess,
          platform: ctx.platform,
          home: homeOf(),
          now: deps.now ?? (() => Date.now()),
        }),
      )
      if (result.ok) {
        return {
          ok: true,
          ...(result.root === undefined ? {} : { value: result.root }),
          ...(result.version === undefined ? {} : { version: result.version }),
          details: result as unknown as Readonly<Record<string, unknown>>,
        }
      }
      return {
        ok: false,
        reason: result.reason ?? 'Could not install Gradle.',
        ...(result.hint === undefined ? {} : { hint: result.hint }),
        ...(result.stage === undefined ? {} : { stage: result.stage }),
        ...(result.cancelled === undefined ? {} : { cancelled: result.cancelled }),
        details: result as unknown as Readonly<Record<string, unknown>>,
      }
    },
    envOf: (resolved, base, platform) => {
      const out: Record<string, string> = { ...base }
      const raw = resolved.path.trim()
      // wrapper / 裸命令 / 空值：环境由项目或 PATH 自己决定，改了反而会让 Gradle 找错 JDK。
      if (raw === '' || !/[/\\]/u.test(raw) || isGradleWrapperPath(raw)) return out
      const home = installedHomeOf(raw)
      out.GRADLE_HOME = home
      const bin = `${home}${separatorOf(platform)}bin`
      const current = out.PATH ?? out.Path ?? ''
      out.PATH = current === '' ? bin : `${bin}${platform === 'win32' ? ';' : ':'}${current}`
      return out
    },
  }
}
