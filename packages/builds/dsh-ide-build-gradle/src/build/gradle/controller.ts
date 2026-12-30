/**
 * **Gradle 命令控制器**（票 03）：模型 / 依赖两种查询的统一执行面。
 *
 * 这一层只做纯编排（argv、cwd、env、超时、取消、错误分类、single-flight），
 * 所有宿主能力（子进程、文件系统、环境解析、临时 init script）都从 deps 注入 ——
 * 单测因此不需要起 cordis、不需要真 Gradle。
 *
 * ## 为什么模型查询要 single-flight
 *
 * 面板打开 / Reload / 切会话都可能在几百毫秒内各发一次 `gradleModel`。不合并的话
 * 同一个工作区会同时起 3 个 Gradle 进程抢同一个 daemon，最坏情况互相把对方等超时。
 * 合并键 = 工作区根 + 命令（不同命令自然不该共享结果）。
 *
 * ## 为什么错误要归到稳定 code
 *
 * 面板要按原因给不同动作（去配置 JAVA_HOME / 去装 wrapper / 重试 / 看输出）。
 * 解析 stderr 的人话只放在 message 里，UI 不解析 message。
 */
import { promises as nodeFs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import type { GradleDependencyView, GradleModel, GradleWarning } from '../../contract.js'
import { runBuildCommand, type BuildSubprocess } from '../../subprocess.js'
import { gradleTimeoutsOf, type GradleTimeouts } from '../../timeouts.js'
import {
  buildFileInputsOf,
  createGradleModelCache,
  fingerprintOf,
  gradleCacheFile,
  type GradleBuildFileInput,
  type GradleModelCache,
} from './cache.js'
import { gradleDependencyViewOf } from './deps.js'
import { gradleInitScript } from './init-script.js'
import { decodeGradleWarnings, gradleModelOf, parseGradleModelPayload } from './model.js'

/** `gradleModel` 的结果（带缓存命中标记，便于面板显示"缓存"）。 */
export interface GradleModelRun {
  readonly model: GradleModel
  readonly fromCache: boolean
  readonly warnings: readonly GradleWarning[]
}

/** 一次模型查询的输入（命令已由 service 按工具链解析）。 */
export interface GradleModelInput {
  readonly root: string
  readonly command: string
  readonly source: 'wrapper' | 'configured' | 'installed'
  readonly label: string
  readonly refresh?: boolean
  /** 离线模式（工具窗开关）：Gradle 命令带 `--offline`。 */
  readonly offline?: boolean
}

/** 一次依赖查询的输入。 */
export interface GradleDependenciesInput {
  readonly root: string
  readonly command: string
  readonly projectPath: string
  readonly configuration: string
  /** 离线模式（工具窗开关）：Gradle 命令带 `--offline`。 */
  readonly offline?: boolean
  readonly signal?: AbortSignal
}

/** 一次「解析并下载依赖」的输入（Reload 用）。 */
export interface GradleResolveInput {
  readonly root: string
  readonly command: string
  readonly offline?: boolean
  readonly signal?: AbortSignal
}

/** 「解析并下载依赖」的结果。 */
export interface GradleResolveRun {
  readonly ok: boolean
  readonly warnings: readonly GradleWarning[]
}

/** 一次命令执行的输入（内部用；暴露给同包 service）。 */
export interface GradleCommandInput {
  readonly root: string
  readonly command: string
  readonly args: readonly string[]
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}

/** 一次命令执行的结果（含分类后的告警）。 */
export interface GradleCommandOutcome {
  readonly ok: boolean
  readonly argv: readonly string[]
  readonly cwd: string
  readonly code: number | null
  readonly out: string
  readonly err: string
  readonly timedOut: boolean
  readonly cancelled: boolean
  readonly warnings: readonly GradleWarning[]
}

/** 控制器的宿主能力（全部注入；默认值只在生产路径用）。 */
export interface GradleControllerDeps {
  readonly fs: () => FsLike<unknown> | undefined
  readonly subprocess: () => BuildSubprocess | undefined
  /** 工作区环境（core 的 `workspaceEnvironment`；JAVA_HOME / 工具链 PATH 都在里面）。 */
  readonly envOf: (root: string) => Promise<Readonly<Record<string, string>>>
  /** 写 init script 并返回路径（测试注入固定路径；默认写 os.tmpdir）。 */
  readonly writeInitScript?: () => Promise<string>
  /** 删除 init script（测试断言清理；默认 `fs.rm`）。 */
  readonly removeInitScript?: (file: string) => Promise<void>
  /** 模型缓存（测试注入内存缓存；默认 `<root>/.dshremote/gradle/model.json`）。 */
  readonly cacheOf?: (root: string) => GradleModelCache
  readonly timeouts?: Partial<GradleTimeouts>
  /** 平台（`process.platform` 的值；显式传入，契约不读进程平台）。 */
  readonly platform?: string
  readonly now?: () => number
}

/** 错误分类的输入（`classifyGradleFailure` 纯函数的入参）。 */
export interface GradleFailureInput {
  readonly code: number | null
  readonly out: string
  readonly err: string
  readonly timedOut: boolean
  readonly cancelled: boolean
  readonly argv: readonly string[]
}

/** 控制器面。 */
export interface GradleController {
  runModel(input: GradleModelInput): Promise<GradleModelRun>
  runDependencies(input: GradleDependenciesInput): Promise<GradleDependencyView>
  runResolve(input: GradleResolveInput): Promise<GradleResolveRun>
  runCommand(input: GradleCommandInput): Promise<GradleCommandOutcome>
}

/** 失败原因里保留的输出尾巴。 */
const FAILURE_TAIL_CHARS = 1_200

/** 输出尾巴：失败原因只取最后一段，避免把整份构建日志塞给用户。 */
function tailOf(text: string): string {
  const trimmed = text.trim()
  return trimmed.length <= FAILURE_TAIL_CHARS ? trimmed : `…${trimmed.slice(-FAILURE_TAIL_CHARS)}`
}

/** 一条分类规则：先命中者赢（插件解析要先于依赖解析，见文件头）。 */
const CLASSIFIERS: readonly { readonly code: string; readonly label: string; readonly pattern: RegExp }[] = [
  {
    code: 'gradle.java-home-missing',
    label: 'JAVA_HOME is not set or does not point to a JDK',
    pattern: /JAVA_HOME|no Java runtime|Unable to locate a Java Runtime|Could not find java|Java home is not set/iu,
  },
  {
    code: 'gradle.jdk-incompatible',
    label: 'The JDK is not compatible with this Gradle version',
    pattern:
      /Unsupported class file major version|requires (?:at least )?Java|Unsupported Java|Could not determine java version|Android Gradle plugin requires Java|Incompatible because this component/iu,
  },
  {
    code: 'gradle.wrapper-broken',
    label: 'The Gradle wrapper could not be used',
    pattern: /gradle-wrapper|wrapper jar|Could not download gradle-|Unable to access .*wrapper|wrapper.*(?:corrupt|not found)/iu,
  },
  {
    code: 'gradle.plugin-resolution',
    label: 'A build plugin could not be resolved',
    pattern:
      /Plugin \[id:|Plugin .* was not found|Could not resolve all files for configuration ':classpath'|Could not apply plugin|Could not find .*plugin/iu,
  },
  {
    code: 'gradle.dependency-resolution',
    label: 'A dependency could not be resolved',
    pattern: /Could not resolve|Could not find [\w.-]+:[\w.-]+|Could not download .*\.jar/iu,
  },
  {
    code: 'gradle.build-script',
    label: 'The build script could not be evaluated',
    pattern:
      /Could not compile build file|startup failed|Could not determine the dependencies|A problem occurred (?:evaluating|configuring)|Could not open settings generic class cache|Could not create service of type|Build file '.*' line/iu,
  },
]

/**
 * 把一次失败归到稳定 code + 可读 message。
 *
 * 顺序：取消 / 超时优先（stderr 里常带噪音），然后命令不存在，再按 stderr 内容。
 * @param result - 一次命令执行的结果。
 * @returns 一条告警（成功时调用方不使用）。
 */
export function classifyGradleFailure(result: GradleFailureInput): GradleWarning {
  if (result.cancelled) return { code: 'gradle.cancelled', message: 'Gradle was canceled' }
  if (result.timedOut) return { code: 'gradle.timeout', message: 'Gradle timed out before it produced a result' }
  const combined = `${result.err}\n${result.out}`
  if (/command not found:|could not start /iu.test(combined)) {
    return { code: 'gradle.command-not-found', message: tailOf(combined) }
  }
  for (const classifier of CLASSIFIERS) {
    if (!classifier.pattern.test(combined)) continue
    const tail = tailOf(combined)
    return { code: classifier.code, message: tail === '' ? classifier.label : `${classifier.label}: ${tail}` }
  }
  const status = result.code === null ? 'Gradle failed' : `Gradle failed with exit code ${String(result.code)}`
  const tail = tailOf(combined)
  return { code: 'gradle.failed', message: tail === '' ? status : `${status}: ${tail}` }
}

/** 默认 init script：写 os.tmpdir（每次一个唯一文件名，不覆盖并发查询）。 */
let initScriptSequence = 0
async function writeTempInitScript(): Promise<string> {
  const file = path.join(
    os.tmpdir(),
    `dsh-gradle-init-${String(process.pid)}-${String(Date.now())}-${String(initScriptSequence++)}.gradle`,
  )
  await nodeFs.writeFile(file, gradleInitScript(), 'utf8')
  return file
}

/** 默认删除：尽力而为（失败不影响结果）。 */
async function removeTempInitScript(file: string): Promise<void> {
  await nodeFs.rm(file, { force: true }).catch(() => undefined)
}

/** 空模型（失败 / 无输出时面板仍有一个完整形状可渲染）。 */
function emptyModel(
  input: Pick<GradleModelInput, 'source' | 'label'>,
  warnings: readonly GradleWarning[],
  fetchedAt: number,
): GradleModel {
  return {
    projects: [],
    configurations: [],
    commandSource: input.source,
    commandLabel: input.label,
    warnings,
    fetchedAt,
  }
}

/**
 * 造一个 Gradle 命令控制器。
 * @param deps - 宿主能力（生产由 `GradleService` 注入；测试给假实现）。
 * @returns 控制器。
 */
export function createGradleController(deps: GradleControllerDeps): GradleController {
  const timeouts = gradleTimeoutsOf(deps.timeouts)
  const platform = deps.platform ?? process.platform
  const now = deps.now ?? (() => Date.now())
  const writeInitScript = deps.writeInitScript ?? writeTempInitScript
  const removeInitScript = deps.removeInitScript ?? removeTempInitScript
  const cacheOf = deps.cacheOf ?? ((root: string) => createGradleModelCache({ file: gradleCacheFile(root) }))
  /** 单工作区模型查询的合并表（见文件头）。 */
  const inFlight = new Map<string, Promise<GradleModelRun>>()

  /**
   * 跑一条 Gradle 命令（临时 init script 的创建/清理在 finally 里做完）。
   * @param input - 工作区 / 命令 / 参数 / 超时 / 取消。
   * @returns 退出码、输出、分类后的告警。
   */
  const runCommand = async (input: GradleCommandInput): Promise<GradleCommandOutcome> => {
    const argv = [
      input.command,
      '--console=plain',
      '--no-configuration-cache',
      '-q',
      '--init-script',
      '', // 占位：写完 init script 后替换，保证失败时 argv 也能读。
      ...input.args,
    ]
    const subprocess = deps.subprocess()
    if (subprocess === undefined) {
      return {
        ok: false,
        argv,
        cwd: input.root,
        code: null,
        out: '',
        err: '',
        timedOut: false,
        cancelled: input.signal?.aborted === true,
        warnings: [{ code: 'gradle.no-subprocess', message: 'the subprocess service is unavailable' }],
      }
    }
    let initScript: string
    try {
      initScript = await writeInitScript()
    } catch (cause) {
      return {
        ok: false,
        argv,
        cwd: input.root,
        code: null,
        out: '',
        err: '',
        timedOut: false,
        cancelled: false,
        warnings: [
          {
            code: 'gradle.init-script',
            message: `could not write the Gradle init script: ${cause instanceof Error ? cause.message : String(cause)}`,
          },
        ],
      }
    }
    // 用真实路径替换占位（argv 的顺序/参数个数保持稳定）。
    argv[5] = initScript
    try {
      let env: Readonly<Record<string, string>>
      try {
        env = await deps.envOf(input.root)
      } catch {
        // 环境解析失败只降级成宿主 env（Gradle 还能用 JAVA_HOME 兜底），不阻断查询。
        env = {}
      }
      const result = await runBuildCommand(subprocess, argv, {
        cwd: input.root,
        timeoutMs: input.timeoutMs,
        platform,
        env,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      const cancelled = result.cancelled || input.signal?.aborted === true
      const timedOut = result.timedOut && !cancelled
      const ok = result.code === 0 && !cancelled && !timedOut
      const warnings = ok
        ? []
        : [classifyGradleFailure({ ...result, timedOut, cancelled, argv: [...argv] })]
      return {
        ok,
        argv: [...argv],
        cwd: input.root,
        code: result.code,
        out: result.out,
        err: result.err,
        timedOut,
        cancelled,
        warnings,
      }
    } finally {
      await removeInitScript(initScript)
    }
  }

  /** 一次模型查询（缓存 → 运行 → 解析 → 落盘）。 */
  const executeModel = async (input: GradleModelInput): Promise<GradleModelRun> => {
    const cache = cacheOf(input.root)
    let inputs: GradleBuildFileInput[] = []
    try {
      const fs = deps.fs()
      if (fs !== undefined) inputs = await buildFileInputsOf(input.root, fs)
    } catch {
      // 构建文件读失败：指纹少几项，宁可多跑一次也不阻塞。
    }
    const fingerprint = fingerprintOf({ files: inputs, command: input.command, offline: input.offline === true })
    if (input.refresh !== true) {
      const cached = await cache.read(fingerprint)
      if (cached !== undefined) return { model: cached, fromCache: true, warnings: cached.warnings }
    }
    const outcome = await runCommand({
      root: input.root,
      command: input.command,
      args: [...(input.offline === true ? ['--offline'] : []), ':dshGradleModel'],
      timeoutMs: timeouts.modelMs,
    })
    if (!outcome.ok) {
      return { model: emptyModel(input, outcome.warnings, now()), fromCache: false, warnings: outcome.warnings }
    }
    const payload = parseGradleModelPayload(outcome.out)
    if (payload === undefined) {
      const warnings: readonly GradleWarning[] = [
        {
          code: 'gradle.no-model-output',
          message: 'Gradle produced no project model payload (the dshGradleModel task may not have run)',
        },
      ]
      return { model: emptyModel(input, warnings, now()), fromCache: false, warnings }
    }
    const warnings: readonly GradleWarning[] = [...outcome.warnings, ...decodeGradleWarnings(outcome.out)]
    const model = gradleModelOf(payload, {
      root: input.root,
      commandSource: input.source,
      commandLabel: input.label,
      fetchedAt: now(),
      warnings,
    })
    await cache.write(fingerprint, model)
    return { model, fromCache: false, warnings }
  }

  const runModel = async (input: GradleModelInput): Promise<GradleModelRun> => {
    const key = `${input.root}\u0000${input.command}`
    const existing = inFlight.get(key)
    if (existing !== undefined) return existing
    const promise = executeModel(input)
      .catch((cause: unknown): GradleModelRun => {
        // 防御：单飞表里的 Promise 一旦 reject，所有等待者都会拿到未处理异常。
        const warnings: readonly GradleWarning[] = [
          { code: 'gradle.failed', message: cause instanceof Error ? cause.message : String(cause) },
        ]
        return { model: emptyModel(input, warnings, now()), fromCache: false, warnings }
      })
      .finally(() => {
        inFlight.delete(key)
      })
    inFlight.set(key, promise)
    return promise
  }

  const runDependencies = async (input: GradleDependenciesInput): Promise<GradleDependencyView> => {
    const outcome = await runCommand({
      root: input.root,
      command: input.command,
      args: [
        ...(input.offline === true ? ['--offline'] : []),
        `-PdshProject=${input.projectPath === '' ? ':' : input.projectPath}`,
        `-PdshConfiguration=${input.configuration}`,
        ':dshGradleDeps',
      ],
      timeoutMs: timeouts.compileMs,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    if (!outcome.ok) {
      // 取消 / 超时 / 失败：不把空输出再解释成"没有依赖"，只给分类后的原因。
      return { configuration: input.configuration, dependencies: [], warnings: outcome.warnings }
    }
    return gradleDependencyViewOf(outcome.out, {
      configuration: input.configuration,
      warnings: outcome.warnings,
    })
  }

  /**
   * 解析并下载依赖（Reload 用）：一次 Gradle 进程把四个 classpath 都解析一遍。
   *
   * 与模型查询分开：模型查询按 ADR-0039 刻意**不解析依赖**（打开面板不能偷偷
   * 下载几百 MB）；这里是用户显式点「刷新」才发生的事。
   * @param input - 工作区根 / 命令 / 离线开关。
   * @returns 是否成功 + 分类后的告警（失败的 configuration 逐条列出）。
   */
  const runResolve = async (input: GradleResolveInput): Promise<GradleResolveRun> => {
    const outcome = await runCommand({
      root: input.root,
      command: input.command,
      args: [...(input.offline === true ? ['--offline'] : []), ':dshGradleResolve'],
      timeoutMs: timeouts.compileMs,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    const warnings: readonly GradleWarning[] = [
      ...outcome.warnings,
      ...decodeGradleWarnings(outcome.out),
    ]
    return { ok: outcome.ok, warnings }
  }

  return { runModel, runDependencies, runResolve, runCommand }
}
