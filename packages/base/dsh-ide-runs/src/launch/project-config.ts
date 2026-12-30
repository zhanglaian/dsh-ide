/**
 * 项目配置（`.dshremote/project.json`）：**按工作区存本机**。
 *
 * ## 为什么是文件而不是宿主 storage
 *
 * 见 ADR-0004：工具链路径是**机器相关**的，提交进仓库会互相踩；而 DSH 的
 * storageDomain 没有工作区维度（只有 `ws_<hash>` 这种按会话/路径哈希的隔离）。
 * 放工作区里的 `.dshremote/` 和 `.idea/` 同一个心智模型：跟着项目目录走、
 * 换机器重新配、不污染 git。
 *
 * ## 这个模块只做三件事
 *
 * 1. **读**：任何失败都返回**可判别诊断**，绝不抛 —— 一段坏 JSON 不能让整个
 *    runs 插件加载失败（见 `test/project-config.test.mjs` 的"坏 JSON 不抛"）。
 * 2. **写**：走 `ctx.fs.writeText`。`dsh-fs` 的写契约本身就是**原子发布**
 *    （临时目录 → fsync → rename，见本地后端 `writeFileAtomic`），所以这里
 *    不需要自己拼 tmp + rename；一次 `writeText` 就是"要么旧文件、要么新文件"。
 * 3. **校验**：写之前把非法的环境变量名 / 非字符串值变成**能看懂的错误**；
 *    读的时候把坏字段丢掉并留诊断 —— 两者都不静默。
 *
 * ## 诊断 vs 抛异常
 *
 * 读 = 诊断（配置是用户手改的，坏了还要能进插件、能修）。
 * 写 = 抛异常（是程序/弹窗发起的动作，错了必须让调用方看见，不能假装保存）。
 *
 * ## 优先级
 *
 * 项目配置只是解析链的一环：运行配置 > **项目配置** > 全局设置（`toolchain-explicit`
 * 决策 2：环境变量与系统探测已从解析里删除）。解析在 `toolchain.ts` 的
 * `workspaceToolchain()`，这里只管"读出干干净净的配置"。
 * 显式覆盖但路径不存在的值**保留并给 `missing-path` 诊断**：它不是「未设置」，
 * 不能静默退回全局；运行/构建用到该工具时由启动校验拒绝。只有清除覆盖才继承全局。
 */
import { jdkHomeOf, type EnvLike } from './toolchain.js'
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import type {
  ProjectConfig,
  ProjectConfigDiagnostic,
  ProjectRunDefaults,
  ProjectToolchainConfig,
} from './contract.js'
/** 诊断分类（从契约的联合类型取，避免两处各写一份）。 */
type ProjectConfigDiagnosticCode = ProjectConfigDiagnostic['code']

/** `run.port` 的归一形状（= `LaunchPortPolicy`，非空取法）。 */
type RunPortShape = NonNullable<ProjectRunDefaults['port']>

/** 目录名：与 `.idea` 同级的本机缓存/配置目录（不进 git）。 */
export const PROJECT_CONFIG_DIR = '.dshremote'
/** 相对工作区根的文件路径。 */
export const PROJECT_CONFIG_FILE = `${PROJECT_CONFIG_DIR}/project.json`
/** 文件格式版本（加字段是加法，删/改字段才需要 +1）。 */
export const PROJECT_CONFIG_VERSION = 1

export type { ProjectConfig, ProjectConfigDiagnostic, ProjectToolchainConfig } from './contract.js'

/** 一次读的结果（**不抛**）。 */
export interface ProjectConfigRead {
  /** 工作区根（绝对路径，原样带回）。 */
  readonly root: string
  /** `.dshremote/project.json` 的绝对路径（给人看/日志用）。 */
  readonly path: string
  /** 文件在不在。false = 用全局设置（不是错误）。 */
  readonly exists: boolean
  /** 读出来的配置；类型/结构坏的字段已剔除，显式工具链路径覆盖保留（可带诊断）。 */
  readonly config: ProjectConfig
  /** 读/校验过程中发现的问题（空数组 = 干净）。 */
  readonly diagnostics: readonly ProjectConfigDiagnostic[]
}

/** 读写项目配置需要的最小文件系统能力（`ctx.fs` 直接满足）。 */
export interface ProjectConfigFs<T = unknown> extends FsLike<T> {
  /** `dsh-fs` 的契约：原子发布整份文本。 */
  writeText(target: T, content: string): Promise<unknown>
}

/** 读选项。 */
export interface ReadProjectConfigOptions {
  /**
   * 探测一个**工作区之外的绝对路径**是否存在（工具链路径诊断用）。
   *
   * 省略 = 不探测（单测 / 没有 fs 探测能力的调用方）：配置原样保留。
   */
  readonly pathExists?: (absolutePath: string) => Promise<boolean>
  /** 平台（决定 `bin/java` 与 `bin\java.exe` 的写法）。 */
  readonly platform?: string
}

/**
 * 项目配置文件的绝对路径。
 * @param root - 工作区根。
 * @returns `${root}/.dshremote/project.json`（尾斜杠归一）。
 */
export function projectConfigPath(root: string): string {
  return `${root.replace(/[/\\]+$/u, '')}/${PROJECT_CONFIG_FILE}`
}

/** `bin` 分隔符（读诊断用，不参与执行）。 */
function pathSeparatorOf(platform: string): '/' | '\\' {
  return platform === 'win32' ? '\\' : '/'
}

/** 路径是否有分隔符（= 不是 PATH 上的命令名）。 */
function looksLikePath(value: string): boolean {
  return /[/\\]/u.test(value)
}

/**
 * 一个工具链值可能是的路径（探存在性用）。
 *
 * 用户给 `C:\env\jdk21`、`.../bin`、`.../bin/java` 三种都不能算错 —— 这是
 * `jdkHomeOf` 存在的理由，这里把候选都列出来，任一存在即通过。
 * @param kind - 种类。
 * @param raw - 用户写的值。
 * @param platform - 平台。
 * @returns 候选绝对路径（按"最可能"排序）。
 */
export function toolchainPathCandidates(
  kind: 'jdk' | 'maven' | 'gradle' | 'node',
  raw: string,
  platform: string,
): string[] {
  const trimmed = raw.trim().replace(/[/\\]+$/u, '')
  if (trimmed === '') return []
  const sep = pathSeparatorOf(platform)
  const exe = (name: string): string => `${trimmed}${sep}bin${sep}${name}`
  if (kind === 'jdk') {
    const home = jdkHomeOf(trimmed, platform)
    const javaName = platform === 'win32' ? 'java.exe' : 'java'
    // macOS 的 JDK 是 bundle：用户可能填 bundle 根 / `.jdk` 目录 / `Contents/Home`
    // 三种写法，都要能通过存在性诊断（否则"明明装了却说路径不存在"）。
    const bundleHome = `${trimmed}${sep}Contents${sep}Home`
    return [
      trimmed,
      home,
      bundleHome,
      `${bundleHome}${sep}bin`,
      `${bundleHome}${sep}bin${sep}${javaName}`,
      `${home}${sep}bin`,
      `${home}${sep}bin${sep}${javaName}`,
    ]
  }
  if (kind === 'maven') {
    return [trimmed, `${trimmed}${sep}bin${sep}mvn`, `${trimmed}${sep}bin${sep}mvn.cmd`, exe('mvn')]
  }
  if (kind === 'gradle') {
    return [
      trimmed,
      `${trimmed}${sep}bin${sep}gradle`,
      `${trimmed}${sep}bin${sep}gradle.bat`,
      `${trimmed}${sep}gradlew`,
      `${trimmed}${sep}gradlew.bat`,
    ]
  }
  return [trimmed, exe('node'), exe('node.exe'), `${trimmed}${sep}node`]
}

/** 拼一条诊断。 */
function diagnostic(code: ProjectConfigDiagnosticCode, message: string): ProjectConfigDiagnostic {
  return { code, message }
}

/**
 * 从 JSON 值里挑出**能用的**项目配置（纯函数）。
 *
 * 原则：**好的留下、坏的丢掉并说明**。少一个 `env` 不该让整份配置消失
 * （对照 `launch/store.ts` 的 `reviveFile` 同一套取舍）。
 * @param value - `JSON.parse` 的结果。
 * @param displayPath - 诊断里显示的文件路径。
 * @returns 配置 + 诊断。
 */
export function normalizeProjectConfig(
  value: unknown,
  displayPath: string = PROJECT_CONFIG_FILE,
): { config: ProjectConfig; diagnostics: ProjectConfigDiagnostic[] } {
  const diagnostics: ProjectConfigDiagnostic[] = []
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    diagnostics.push(diagnostic('invalid-field', `${displayPath}: the root value must be a JSON object; using global settings.`))
    return { config: {}, diagnostics }
  }
  const raw = value as { toolchain?: unknown; env?: unknown; run?: unknown }

  let toolchain: ProjectToolchainConfig | undefined
  if (raw.toolchain !== undefined) {
    if (typeof raw.toolchain !== 'object' || raw.toolchain === null || Array.isArray(raw.toolchain)) {
      diagnostics.push(
        diagnostic('invalid-field', `${displayPath}: "toolchain" must be an object; ignoring it and using global settings.`),
      )
    } else {
      const cleaned: Record<string, string> = {}
      for (const [kind, candidate] of Object.entries(raw.toolchain as Record<string, unknown>)) {
        if (candidate === undefined) continue
        if (!/^[a-z][a-zA-Z0-9_-]*$/u.test(kind)) {
          diagnostics.push(
            diagnostic('invalid-field', `${displayPath}: toolchain.${kind} is not a valid kind id; ignoring it.`),
          )
          continue
        }
        if (typeof candidate !== 'string') {
          diagnostics.push(
            diagnostic('invalid-field', `${displayPath}: toolchain.${kind} must be a string; ignoring it.`),
          )
          continue
        }
        const text = candidate.trim()
        if (text === '') continue
        cleaned[kind] = text
      }
      if (Object.keys(cleaned).length > 0) toolchain = cleaned
    }
  }

  let env: Record<string, string> | undefined
  if (raw.env !== undefined) {
    if (typeof raw.env !== 'object' || raw.env === null || Array.isArray(raw.env)) {
      diagnostics.push(diagnostic('invalid-field', `${displayPath}: "env" must be an object; ignoring it.`))
    } else {
      const cleaned: Record<string, string> = {}
      for (const [key, item] of Object.entries(raw.env as Record<string, unknown>)) {
        if (typeof item !== 'string') {
          diagnostics.push(diagnostic('invalid-field', `${displayPath}: env.${key} must be a string; ignoring it.`))
          continue
        }
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
          diagnostics.push(
            diagnostic('invalid-field', `${displayPath}: env.${key} is not a valid environment variable name; ignoring it.`),
          )
          continue
        }
        cleaned[key] = item
      }
      if (Object.keys(cleaned).length > 0) env = cleaned
    }
  }

  const run = normalizeRunDefaults(raw.run, displayPath, diagnostics)
  return {
    config: {
      ...(toolchain === undefined ? {} : { toolchain }),
      ...(env === undefined ? {} : { env }),
      ...(run === undefined ? {} : { run }),
    },
    diagnostics,
  }
}

/** 端口是否一个合法端口号。 */
function isPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65_535
}

/**
 * 归一化项目级运行默认值（坏的逐项丢掉并留诊断）。
 * @param value - `JSON.parse` 出来的 `run`。
 * @param displayPath - 诊断里的文件路径。
 * @param diagnostics - 收集诊断（原地追加）。
 * @returns 干净的 run；全空时 undefined。
 */
function normalizeRunDefaults(
  value: unknown,
  displayPath: string,
  diagnostics: ProjectConfigDiagnostic[],
): ProjectRunDefaults | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    diagnostics.push(diagnostic('invalid-field', `${displayPath}: "run" must be an object; ignoring it.`))
    return undefined
  }
  const raw = value as { cwd?: unknown; jvmArgs?: unknown; programArgs?: unknown; port?: unknown }
  const out: { cwd?: string; jvmArgs?: string[]; programArgs?: string[]; port?: RunPortShape } = {}

  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== 'string') {
      diagnostics.push(diagnostic('invalid-field', `${displayPath}: run.cwd must be a string; ignoring it.`))
    } else {
      const text = raw.cwd.trim().replaceAll('\\', '/')
      if (text !== '') out.cwd = text
    }
  }

  for (const key of ['jvmArgs', 'programArgs'] as const) {
    const candidate = raw[key]
    if (candidate === undefined) continue
    if (!Array.isArray(candidate)) {
      diagnostics.push(diagnostic('invalid-field', `${displayPath}: run.${key} must be an array of strings; ignoring it.`))
      continue
    }
    const kept: string[] = []
    for (const item of candidate) {
      if (typeof item !== 'string') {
        diagnostics.push(diagnostic('invalid-field', `${displayPath}: run.${key} must contain only strings; ignoring the bad entry.`))
        continue
      }
      if (/[\r\n\u0000]/u.test(item)) {
        diagnostics.push(
          diagnostic('invalid-field', `${displayPath}: run.${key} entries must not contain line breaks; ignoring the bad entry.`),
        )
        continue
      }
      kept.push(item)
    }
    // 空数组也保留：它表示"没有默认参数"，和"没配置"在语义上等价，但写回时
    // 保留用户显式清空的意图。
    out[key] = kept
  }

  if (raw.port !== undefined) {
    if (typeof raw.port !== 'object' || raw.port === null || Array.isArray(raw.port)) {
      diagnostics.push(diagnostic('invalid-field', `${displayPath}: run.port must be an object; ignoring it.`))
    } else {
      const port = raw.port as { mode?: unknown; expected?: unknown }
      const mode = port.mode === 'off' ? 'off' : port.mode === 'auto' ? 'auto' : undefined
      if (mode === undefined) {
        diagnostics.push(diagnostic('invalid-field', `${displayPath}: run.port.mode must be "auto" or "off"; ignoring it.`))
      } else if (port.expected !== undefined && !isPort(port.expected)) {
        diagnostics.push(
          diagnostic('invalid-field', `${displayPath}: run.port.expected must be an integer between 1 and 65535; ignoring it.`),
        )
        out.port = { mode }
      } else {
        out.port = { mode, ...(port.expected === undefined ? {} : { expected: port.expected as number }) }
      }
    }
  }

  return Object.keys(out).length === 0 ? undefined : out
}

/**
 * 给显式但不可用的项目工具链路径留诊断，**保留用户的选择**。
 *
 * 只探测"看起来是路径"的值：`mvn` 这种 PATH 上的命令名交给子进程的 PATH
 * 解析，不在这里误报。显式覆盖无效不能回退全局——那会让用户以为项目在用
 * 自己的 JDK 17，实际却跑成了全局 21；启动校验会阻止使用，直到修复或清除覆盖。
 * @param config - 已归一化的配置。
 * @param pathExists - 探测函数。
 * @param platform - 平台。
 * @param displayPath - 诊断里的文件路径。
 * @returns 原配置 + 诊断（不修改配置）。
 */
async function diagnoseMissingPaths(
  config: ProjectConfig,
  pathExists: (absolutePath: string) => Promise<boolean>,
  platform: string,
  displayPath: string,
): Promise<{ config: ProjectConfig; diagnostics: ProjectConfigDiagnostic[] }> {
  const toolchain = config.toolchain
  if (toolchain === undefined) return { config, diagnostics: [] }

  const diagnostics: ProjectConfigDiagnostic[] = []
  for (const kind of ['jdk', 'maven', 'gradle', 'node'] as const) {
    const value = toolchain[kind]
    if (value === undefined || !looksLikePath(value)) continue
    const candidates = toolchainPathCandidates(kind, value, platform)
    let found = false
    for (const candidate of candidates) {
      try {
        if (await pathExists(candidate)) {
          found = true
          break
        }
      } catch {
        // 探测失败按"不存在"处理：显式覆盖保留，运行时仍会被启动校验拦住。
      }
    }
    if (found) continue
    diagnostics.push(
      diagnostic(
        'missing-path',
        `${displayPath}: toolchain.${kind} path "${value}" does not exist; project override kept — fix it or clear it to inherit the global setting.`,
      ),
    )
  }
  return { config, diagnostics }
}

/**
 * 读项目配置。**任何失败都变成诊断，不抛**。
 * @param fs - 文件系统（`ctx.fs`）。
 * @param root - 工作区根（绝对路径）。
 * @param options - 路径探测与平台。
 * @returns 读结果（`exists: false` = 没有这个文件，回退全局）。
 */
export async function readProjectConfig<T>(
  fs: ProjectConfigFs<T>,
  root: string,
  options: ReadProjectConfigOptions = {},
): Promise<ProjectConfigRead> {
  const displayPath = projectConfigPath(root)
  const base: ProjectConfigRead = { root, path: displayPath, exists: false, config: {}, diagnostics: [] }

  let target: T
  try {
    target = await fs.resolve(PROJECT_CONFIG_FILE, { cwd: root })
  } catch (error) {
    return {
      ...base,
      diagnostics: [
        diagnostic('unreadable', `${displayPath} could not be resolved: ${messageOf(error)}; global settings apply.`),
      ],
    }
  }

  let info: Awaited<ReturnType<FsLike<T>['stat']>>
  try {
    info = await fs.stat(target)
  } catch (error) {
    return {
      ...base,
      diagnostics: [
        diagnostic('unreadable', `${displayPath} could not be read: ${messageOf(error)}; global settings apply.`),
      ],
    }
  }
  if (info === undefined) return base
  if (info.type !== 'file') {
    return {
      ...base,
      exists: true,
      diagnostics: [
        diagnostic('unreadable', `${displayPath} is not a regular file (${info.type}); global settings apply.`),
      ],
    }
  }

  let text: string
  try {
    text = await fs.readText(target)
  } catch (error) {
    return {
      ...base,
      exists: true,
      diagnostics: [
        diagnostic('unreadable', `${displayPath} could not be read: ${messageOf(error)}; global settings apply.`),
      ],
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return {
      ...base,
      exists: true,
      diagnostics: [
        diagnostic(
          'invalid-json',
          `${displayPath} is not valid JSON (${messageOf(error)}); the project configuration is ignored and global settings apply.`,
        ),
      ],
    }
  }

  const normalized = normalizeProjectConfig(parsed, displayPath)
  const platform = options.platform ?? process.platform
  const checked =
    options.pathExists === undefined
      ? normalized
      : await diagnoseMissingPaths(normalized.config, options.pathExists, platform, displayPath)
  return {
    root,
    path: displayPath,
    exists: true,
    config: checked.config,
    diagnostics: [...normalized.diagnostics, ...checked.diagnostics],
  }
}

/**
 * 校验一份**要写盘**的配置（抛可读错误，不静默丢）。
 * @param config - 调用方给的配置。
 * @returns 归一化后的配置（空白工具链字段丢弃）。
 * @throws {Error} 字段类型/环境变量名非法时。
 */
export function validateProjectConfigForWrite(config: ProjectConfig): ProjectConfig {
  const toolchain = config.toolchain
  const cleanedToolchain: Record<string, string> = {}
  if (toolchain !== undefined) {
    for (const [kind, value] of Object.entries(toolchain)) {
      if (value === undefined) continue
      if (!/^[a-z][a-zA-Z0-9_-]*$/u.test(kind)) {
        throw new Error(`project configuration: toolchain.${kind} is not a valid kind id`)
      }
      if (typeof value !== 'string') {
        throw new Error(`project configuration: toolchain.${kind} must be a string`)
      }
      const text = value.trim()
      if (text !== '') cleanedToolchain[kind] = text
    }
  }

  const cleanedEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(config.env ?? {})) {
    if (typeof value !== 'string') {
      throw new Error(`project configuration: env.${key} must be a string`)
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
      throw new Error(
        `project configuration: "${key}" is not a valid environment variable name (letters, digits and "_" only, and it must not start with a digit)`,
      )
    }
    cleanedEnv[key] = value
  }

  const run = validateRunDefaultsForWrite(config.run)
  return {
    ...(Object.keys(cleanedToolchain).length === 0 ? {} : { toolchain: cleanedToolchain }),
    ...(Object.keys(cleanedEnv).length === 0 ? {} : { env: cleanedEnv }),
    ...(run === undefined ? {} : { run }),
  }
}

/**
 * 校验**要写盘**的运行默认值（抛可读错误）。
 * @param run - 调用方给的 run。
 * @returns 归一化后的 run；全空时 undefined。
 * @throws {Error} 字段非法时。
 */
function validateRunDefaultsForWrite(run: ProjectRunDefaults | undefined): ProjectRunDefaults | undefined {
  if (run === undefined) return undefined
  const out: { cwd?: string; jvmArgs?: string[]; programArgs?: string[]; port?: RunPortShape } = {}
  if (run.cwd !== undefined) {
    if (typeof run.cwd !== 'string') throw new Error('project configuration: run.cwd must be a string')
    const text = run.cwd.trim().replaceAll('\\', '/')
    if (text.startsWith('/') || /^[A-Za-z]:\//u.test(text) || text.split('/').includes('..')) {
      throw new Error('project configuration: run.cwd must stay inside the workspace (no absolute paths, no "..")')
    }
    if (text !== '') out.cwd = text
  }
  for (const key of ['jvmArgs', 'programArgs'] as const) {
    const value = run[key]
    if (value === undefined) continue
    if (!Array.isArray(value)) throw new Error(`project configuration: run.${key} must be an array of strings`)
    for (const item of value) {
      if (typeof item !== 'string') throw new Error(`project configuration: run.${key} must contain only strings`)
      if (/[\r\n\u0000]/u.test(item)) {
        throw new Error(`project configuration: run.${key} entries must not contain line breaks or control characters`)
      }
    }
    out[key] = [...value]
  }
  if (run.port !== undefined) {
    if (run.port.mode !== 'auto' && run.port.mode !== 'off') {
      throw new Error('project configuration: run.port.mode must be "auto" or "off"')
    }
    if (run.port.expected !== undefined && !isPort(run.port.expected)) {
      throw new Error('project configuration: run.port.expected must be an integer between 1 and 65535')
    }
    out.port = { mode: run.port.mode, ...(run.port.expected === undefined ? {} : { expected: run.port.expected }) }
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/**
 * 配置 → 磁盘上的文本（2 空格缩进 + 末尾换行：手改也舒服、diff 也干净）。
 * @param config - 已校验的配置。
 * @returns JSON 文本。
 */
export function serializeProjectConfig(config: ProjectConfig): string {
  const body: Record<string, unknown> = { version: PROJECT_CONFIG_VERSION }
  if (config.toolchain !== undefined) body.toolchain = config.toolchain
  if (config.env !== undefined) body.env = config.env
  if (config.run !== undefined) body.run = config.run
  return `${JSON.stringify(body, null, 2)}\n`
}

/**
 * 原子写项目配置（`ctx.fs.writeText` = 临时文件 → fsync → rename）。
 *
 * 写之前校验；写之后**重新读一遍**作为返回值 —— 这样调用方拿到的就是
 * "磁盘上真实生效的那份"（含 `missing-path` 诊断），不是内存里想象的。
 * @param fs - 文件系统。
 * @param root - 工作区根。
 * @param config - 新配置。
 * @param options - 读回时的路径探测与平台。
 * @returns 读回的结果。
 * @throws {Error} 配置非法 / 写失败时（消息可直接显示给用户）。
 */
export async function writeProjectConfig<T>(
  fs: ProjectConfigFs<T>,
  root: string,
  config: ProjectConfig,
  options: ReadProjectConfigOptions = {},
): Promise<ProjectConfigRead> {
  const validated = validateProjectConfigForWrite(config)
  const text = serializeProjectConfig(validated)
  let target: T
  try {
    target = await fs.resolve(PROJECT_CONFIG_FILE, { cwd: root })
  } catch (error) {
    throw new Error(`could not resolve ${projectConfigPath(root)}: ${messageOf(error)}`)
  }
  try {
    await fs.writeText(target, text)
  } catch (error) {
    throw new Error(`could not write ${projectConfigPath(root)}: ${messageOf(error)}`)
  }
  return await readProjectConfig(fs, root, options)
}

/** 异常 → 一句话。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
