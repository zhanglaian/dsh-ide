/**
 * **Maven 工具链规格**（票 14）：核心不再内置 Maven 这一工具链种类，解析、安装、
 * 环境变量注入全部由本适配器通过 `ToolchainSpec` 提供。
 *
 * ## 解析（只剩显式三层；`toolchain-explicit` 决策 2）
 *
 * ```
 * 项目配置 toolchain.maven          （用户显式选择，最高）
 *   → 项目自带 mvnw / mvnw.cmd      （工作区事实，存在即视为已配置；ADR-0008）
 *   → 全局设置 maven.command        （ADR-0021）
 *   → 插件旧配置 Config.mavenCommand（旧 devMavenCommand 的兜底，票 04 迁移）
 * ```
 *
 * 不读 `MAVEN_HOME` / `M2_HOME` / PATH、不扫系统安装位、不枚举产品下载目录：
 * 用户没填就是没有，运行期那句话才永远指向设置里的那一行。
 */
import { existsAsFile, type FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import type {
  ToolchainInstallContext,
  ToolchainInstallOptions,
  ToolchainInstallResult,
  ToolchainResolveContext,
  ToolchainResolvedPath,
  ToolchainSpec,
} from '../../../contracts.js'
import type { BuildSubprocess } from '../subprocess.js'
import { mavenProbeExecOf, mavenInstallDepsOf } from './host.js'
import { installMaven } from './install.js'
import { parseMavenVersion } from './maven.js'

/** Maven 工具链种类（与构建工具 / 运行配置里的 via id 同名，便于核心按 kind 找规格）。 */
export const MAVEN_TOOLCHAIN_KIND = 'maven'

/** 适配器依赖：插件入口注入的宿主能力（取值函数，调用时才取服务）。 */
export interface MavenToolchainSpecDeps {
  /** 插件 ctx 的文件系统（`ctx.get('fs')`）。 */
  readonly fs: () => FsLike<unknown> | undefined
  /** 插件 ctx 的子进程能力（安装自检 / 解压 / 版本探测）。 */
  readonly subprocess: () => BuildSubprocess | undefined
  /**
   * 插件自己的全局覆盖（lang-java 的 `Config.mavenCommand`）。
   *
   * 语义 = 旧核心 `RunsConfig.devMavenCommand`：空串 / undefined = 没设置。
   */
  readonly command: () => string | undefined
  /** 用户主目录（缺省 `HOME` / `USERPROFILE`，与旧核心 `homeDir()` 同一口径）。 */
  readonly home?: () => string
  /** 当前时间（测试固定；缓存与临时目录后缀用）。 */
  readonly now?: () => number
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
 * 一个路径是不是**项目自带的 Maven wrapper**（`mvnw` / `mvnw.cmd`）。
 * @param raw - 路径。
 * @returns 是 wrapper 则 true。
 */
export function isMavenWrapperPath(raw: string): boolean {
  return /[/\\]mvnw(?:\.cmd)?$/iu.test(raw.trim().replace(/[/\\]+$/u, ''))
}

/**
 * 一个「配置里的 Maven 路径」→ 可执行文件（与旧核心 `mavenExecutableOf` 同语义）。
 *
 * 四种写法都要能用（`mvn` 命令名 / 安装目录 / `bin/mvn` / 项目 `mvnw`）：命令名
 * （PATH 上的 `mvn`）返回 undefined —— 交给 PATH 解析，不自己猜安装目录。
 * wrapper 本身就是可执行入口，不要再拼 `/bin/mvn`。
 * @param raw - 配置值。
 * @param platform - 平台。
 * @returns 可执行文件绝对路径或 undefined。
 */
export function mavenExecutableFrom(raw: string, platform: string): string | undefined {
  const value = raw.trim()
  if (value === '' || !/[/\\]/u.test(value)) return undefined
  const trimmed = value.replace(/[/\\]+$/u, '')
  if (isMavenWrapperPath(trimmed)) return trimmed
  if (/[/\\]mvn(?:\.cmd|\.bat|\.exe)?$/iu.test(trimmed)) return trimmed
  const sep = separatorOf(platform)
  return `${trimmed}${sep}bin${sep}${platform === 'win32' ? 'mvn.cmd' : 'mvn'}`
}

/** 环境变量快照 → 字符串表（丢掉 undefined 项）。 */
function stringEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) out[key] = value
  }
  return out
}

/**
 * 造 Maven 工具链规格。
 *
 * @param deps - 宿主能力与插件全局覆盖（插件入口注入；单测注入假实现）。
 * @returns 包内工具链规格（v2 toolchain provider 直接消费）。
 */
export function createMavenToolchainSpec(deps: MavenToolchainSpecDeps): ToolchainSpec {
  const homeOf = (): string => trimTrailingSeparators(deps.home?.() ?? process.env.HOME ?? process.env.USERPROFILE ?? '.')
  const nowOf = (): number => (deps.now ?? (() => Date.now()))()

  /** 项目自带的 wrapper 路径（工作区事实：`<root>/mvnw` / `<root>/mvnw.cmd`）。 */
  const wrapperOf = async (ctx: ToolchainResolveContext): Promise<string | undefined> => {
    const fs = deps.fs()
    if (fs === undefined) return undefined
    const name = ctx.platform === 'win32' ? 'mvnw.cmd' : 'mvnw'
    try {
      if (await existsAsFile(fs, ctx.root, name)) {
        return `${trimTrailingSeparators(ctx.root)}${separatorOf(ctx.platform)}${name}`
      }
    } catch {
      /* 探测失败 = 没有 wrapper */
    }
    return undefined
  }

  /**
   * 一个配置值 → 解析结果（目录 → `bin/mvn`；命令名 / wrapper 原样）。
   *
   * 裸命令名（`mvn`）保留原值：它靠用户声明的 PATH 跑，核心按"声明即可用"处理。
   */
  const pathOf = (raw: string, source: 'project' | 'global', platform: string): ToolchainResolvedPath => {
    const executable = mavenExecutableFrom(raw, platform)
    return { path: executable ?? raw.trim(), source }
  }

  return {
    kind: MAVEN_TOOLCHAIN_KIND,
    label: 'Maven',
    // IDE 配置（票 03 / 05：Java 域字面量与 runs / lang-java / workbench 逐字一致）。
    domain: { id: 'java', order: 10, label: 'domain.java', description: 'domain.java.description' },
    owner: 'dsh-ide-build-maven',
    sectionOrder: 20,
    settings: [{ key: 'command', label: 'toolchain.maven.command', type: 'path' }],
    legacySettings: () => {
      const legacy = deps.command()?.trim() ?? ''
      return legacy === '' ? {} : { command: legacy }
    },
    normalizePath: (raw, platform) => {
      const trimmed = trimTrailingSeparators(raw.trim())
      if (platform === 'win32') return trimmed.replaceAll('/', '\\')
      return trimmed.replaceAll('\\', '/')
    },
    probeVersion: async (path) => {
      const platform = process.platform
      const executable = mavenExecutableFrom(path, platform) ?? (path.trim() === '' ? undefined : path.trim())
      if (executable === undefined) return undefined
      const exec = mavenProbeExecOf(deps.subprocess(), platform, homeOf())
      if (exec === undefined) return undefined
      try {
        const result = await exec.run([executable, '-v'], {})
        return parseMavenVersion(`${result.out}\n${result.err}`)
      } catch {
        return undefined
      }
    },
    resolve: async (ctx: ToolchainResolveContext): Promise<ToolchainResolvedPath | undefined> => {
      // ① 项目配置里显式选的（用户意图最具体）
      const project = (ctx.projectToolchain[MAVEN_TOOLCHAIN_KIND] ?? '').trim()
      if (project !== '') return pathOf(project, 'project', ctx.platform)
      // ② 项目自带的 wrapper（工作区事实，不是探测）
      const wrapper = await wrapperOf(ctx)
      if (wrapper !== undefined) return { path: wrapper, source: 'project', wrapper: true }
      // ③ 全局设置（ADR-0021）
      const globalCommand = (ctx.settings?.command ?? '').trim()
      if (globalCommand !== '') return pathOf(globalCommand, 'global', ctx.platform)
      // ④ 插件旧配置（旧 devMavenCommand；票 04 迁移后的兜底）
      const legacy = deps.command()?.trim() ?? ''
      if (legacy !== '') return pathOf(legacy, 'global', ctx.platform)
      // 三层都没有值 = 没有（不读环境变量、不扫系统安装位）
      return undefined
    },
    install: async (
      options: ToolchainInstallOptions,
      ctx: ToolchainInstallContext,
      signal?: AbortSignal,
    ): Promise<ToolchainInstallResult> => {
      const env = stringEnv(ctx.env)
      const result = await installMaven(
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
        mavenInstallDepsOf({
          fs: deps.fs,
          subprocess: deps.subprocess,
          platform: ctx.platform,
          home: homeOf(),
          now: nowOf,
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
        reason: result.reason ?? 'Could not install Maven.',
        ...(result.hint === undefined ? {} : { hint: result.hint }),
        ...(result.stage === undefined ? {} : { stage: result.stage }),
        ...(result.cancelled === undefined ? {} : { cancelled: result.cancelled }),
        details: result as unknown as Readonly<Record<string, unknown>>,
      }
    },
    envOf: (resolved, base, platform) => {
      const out: Record<string, string> = { ...base }
      const raw = resolved.path.trim()
      if (raw === '' || !/[/\\]/u.test(raw) || isMavenWrapperPath(raw)) return out
      const home = raw.replace(/[/\\](bin)?([/\\][^/\\]+)?$/u, '')
      const sep = separatorOf(platform)
      out.MAVEN_HOME = home
      const bin = `${home}${sep}bin`
      const current = out.PATH ?? out.Path ?? ''
      out.PATH = current === '' ? bin : `${bin}${platform === 'win32' ? ';' : ':'}${current}`
      return out
    },
  }
}
