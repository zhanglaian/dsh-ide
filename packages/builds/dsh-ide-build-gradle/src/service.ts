/**
 * **Gradle 工具窗（数据端点）** —— 票 03。与 Maven 的 `MavenService` 同构，
 * Remote 命名空间 `devtoolsGradle`。
 *
 * | 方法 | 干什么 |
 * |---|---|
 * | `gradleDetect` | 是不是 Gradle 工程（根构建文件）+ 命令来自哪一层（wrapper / 配置 / 自装 / 无） |
 * | `gradleModel` | 真跑一次 init script 取项目 / 任务 / configuration（带缓存） |
 * | `gradleDependencies` | 真跑一次依赖解析（可取消） |
 * | `gradleRun` | 双击任务 → 走 core `start()` 起一次 run（`origin.source='gradle'`） |
 * | `gradleInstall` | 委派 core 的 `toolchainInstall('gradle')`（规格自己下载 / 校验 / 自检） |
 * | `gradleResolve` | 刷新时解析四个 classpath（把新依赖真的下载下来） |
 * | `gradleOffline(Save)` | 工作区级离线开关（工具栏的「离线模式」） |
 * | `gradleDaemon` | `gradle --status` / `--stop`（守护进程状态 / 停止） |
 *
 * ## 与 core 的边界（ADR-0018）
 *
 * - **命令解析**：工具链规格由本服务直接持有（`createGradleToolchainSpec`，与 v2
 *   toolchain provider 同一份实现），按内核给的项目配置 / 全局设置跑规格的 `resolve`；
 * - **环境变量**：`runs.workspaceEnvironment(scope)`（一处解析，处处注入）；
 * - **起进程**：`gradleRun` 只构造 argv，队列 / 日志 / 窗口 / 停止都是 core 的事；
 * - **安装**：核心按工作区构造 `ToolchainInstallContext`（项目配置 / env / 工具链目录）
 *   并调用规格的 `install` —— 本服务不复制那套上下文构造。
 *
 * ## 为什么端点叫 `gradleXxx` 而不是塞回 `runs`
 *
 * 一个 Remote 命名空间对应一个 host 服务键；Gradle 的词汇不该出现在 core。
 * 客户端描述符在 `src/client/remote.ts`，两边由 `test/client/remote-parity.test.mjs` 钉住。
 */
import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
import type { Context } from '@deepseek-ai/cordis'
// 类型副作用：`ctx.get('subprocess')` 的服务键由这个包声明。
import type {} from '@deepseek-ai/dsh-subprocess'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import { createDevtoolsLog } from '@zhangzhian/dsh-ide-shared/log'
import { workspaceFileScopeOf, workspaceRootOf } from '@zhangzhian/dsh-ide-shared/workspace-scope'
import { existsAsFile, readFileIfPresent, type FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import type {
  ToolchainInstallOptions,
  ToolchainInstallResult,
  ToolchainSpec,
} from './contracts.js'
import type {
  GradleDaemonResult,
  GradleDependencyView,
  GradleInstallResult,
  GradleModel,
  GradleOfflineState,
  GradleProbe,
  GradleResolveResult,
  GradleReveal,
  GradleRunRequest,
  GradleRunResult,
  GradleWarning,
} from './contract.js'
import { createGradleController, type GradleController } from './build/gradle/controller.js'
import { gradleBuildFileCandidates, gradleDependencyLine } from './build/gradle/reveal.js'
import { GRADLE_BUILD_FILES } from './build-tool.js'
import { resolveGradleToolchainCommand, type GradleResolvedCommand } from './build/gradle/toolchain-command.js'
import {
  readGradleWorkspaceSettings,
  writeGradleWorkspaceSettings,
} from './build/gradle/settings-store.js'
import { createGradleToolchainSpec, gradleToolchainRootOf } from './toolchain/spec.js'
import { GRADLE_MODEL_TIMEOUT_MS } from './timeouts.js'
import type { BuildSubprocess } from './subprocess.js'

/**
 * 跨包转发的作用域形状：直接沿用平台的 `WorkspaceFileScope`。
 *
 * DSH 0.4.0-alpha.2 起作用域不再有 `workspaceRoot`（改为 `roots` 绑定），
 * 本服务只是把网关构造的 scope 原样转给 core runs，不自己读根；读根统一走
 * `workspaceRootOf`。
 */
type WorkspaceScopeLike = WorkspaceFileScope

/** core `RunsService` 的**结构化子集**（不 import runs 包，跨包只靠运行时能力面）。 */
interface RunsCoreFace {
  /** 这个工作区的工具链环境（JAVA_HOME / PATH 前置 / 项目 env）。 */
  workspaceEnvironment(
    scope: WorkspaceScopeLike,
    overrides?: Readonly<Record<string, string>>,
  ): Promise<Record<string, string>>
  /** 起一次普通 run（队列 / 日志 / 窗口 / 停止都走 core）。 */
  start(
    scope: WorkspaceScopeLike,
    request: {
      readonly key?: string
      readonly label: string
      readonly kind: string
      readonly module: string
      readonly argv: readonly string[]
      readonly cwd: string
      readonly origin?: { readonly source: 'gradle'; readonly label: string }
    },
  ): Promise<GradleRunResult>
  /** 项目配置（取 `toolchain.gradle`；README/诊断字段不需要）。 */
  projectConfig(scope: WorkspaceScopeLike): Promise<{
    readonly config: { readonly toolchain?: Readonly<Record<string, string>> }
  }>
  /** 全局设置原表（取 `gradle.command`；ADR-0021）。 */
  globalSettings(): Promise<{ readonly values: Readonly<Record<string, string>> }>
  /** 通用工具链安装（票 01；核心构造 `ToolchainInstallContext`）。 */
  toolchainInstall?(
    scope: WorkspaceScopeLike,
    kind: string,
    options?: ToolchainInstallOptions,
    signal?: AbortSignal,
  ): Promise<ToolchainInstallResult>
}

/** 工具窗里可执行任务的合法字符（段级）。 */
const TASK_SEGMENT = /^[A-Za-z0-9_.-]+$/u

/** 未配置 Gradle 时给面板的一句话（文案在客户端 04 补；message 只作诊断兜底）。 */
const NOT_CONFIGURED_MESSAGE =
  'No Gradle command is configured for this workspace: set toolchain.gradle, add a gradlew wrapper, or download Gradle in the project settings.'

/**
 * 项目路径归一 + 校验（`''` 根 / `:a:b`）。
 * @param raw - 客户端给的项目路径。
 * @returns 归一后的路径，或可读错误。
 */
function normalizeProjectPath(raw: string): { readonly path: string } | { readonly error: string } {
  const value = raw.trim()
  if (value === '' || value === ':') return { path: '' }
  if (value.startsWith('/') || /^[a-zA-Z]:\//u.test(value)) {
    return { error: 'the Gradle project path must be workspace-relative, not absolute' }
  }
  const segments = value.replace(/^:+/u, '').replaceAll('/', ':').split(':')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return { error: 'the Gradle project path must not climb out of the workspace' }
  }
  if (segments.some((segment) => !TASK_SEGMENT.test(segment))) {
    return { error: `invalid Gradle project path: ${raw}` }
  }
  return { path: `:${segments.join(':')}` }
}

/**
 * 项目目录归一 + 校验（工作区相对；根 = 空串）。
 * @param raw - 客户端给的目录。
 * @returns 归一后的目录，或可读错误。
 */
function normalizeProjectDir(raw: string): { readonly dir: string } | { readonly error: string } {
  const normalized = raw.trim().replaceAll('\\', '/')
  if (normalized === '' || normalized === '.') return { dir: '' }
  if (normalized.startsWith('/') || /^[a-zA-Z]:\//u.test(normalized)) {
    return { error: 'the Gradle project directory must be workspace-relative, not absolute' }
  }
  const segments = normalized.replace(/\/+$/u, '').split('/')
  if (segments.some((segment) => segment === '..' || segment === '.')) {
    return { error: 'the Gradle project directory must not climb out of the workspace' }
  }
  return { dir: segments.join('/') }
}

/**
 * 任务名 → 从根执行的完整任务路径。
 * @param projectPath - 归一后的项目路径。
 * @param task - 用户给的任务名（可自带项目前缀或前导冒号）。
 * @returns 完整任务路径；非法时 undefined。
 */
function taskPathOfRequest(projectPath: string, task: string): string | undefined {
  const raw = task.trim()
  if (raw === '' || raw.startsWith('-')) return undefined
  const body = raw.startsWith(':')
    ? raw.replace(/^:+/u, '')
    : [projectPath.replace(/^:+/u, ''), raw].filter((segment) => segment !== '').join(':')
  const segments = body.split(':')
  if (segments.some((segment) => !TASK_SEGMENT.test(segment))) return undefined
  return `:${segments.join(':')}`
}

/** 未配置命令时的空模型（契约的 `commandSource` 是必填；这里如实标 configured + 空 label）。 */
function notConfiguredModel(): GradleModel {
  return {
    projects: [],
    configurations: [],
    commandSource: 'configured',
    commandLabel: '',
    warnings: [{ code: 'gradle.not-configured', message: NOT_CONFIGURED_MESSAGE }],
    fetchedAt: Date.now(),
  }
}

/** 安装结果投影成工具窗认识的字段（不丢阶段 / 取消 / 下一步）。 */
function installResultOf(result: ToolchainInstallResult): GradleInstallResult {
  if (result.ok) {
    return {
      ok: true,
      ...(result.version === undefined ? {} : { version: result.version }),
      ...(result.value === undefined ? {} : { root: result.value }),
    }
  }
  return {
    ok: false,
    reason: result.reason,
    ...(result.hint === undefined ? {} : { hint: result.hint }),
    ...(result.stage === undefined ? {} : { stage: result.stage }),
    ...(result.cancelled === undefined ? {} : { cancelled: result.cancelled }),
  }
}

/**
 * Gradle 工具窗服务。
 *
 * 静态 inject：`typert`（Remote 注册）、`fs`（init script / 缓存）、`subprocess`
 * （跑 Gradle）、`runs`（工作区环境 / 项目配置 / 安装 / 起 run）。runs 没装时
 * 插件一直等 —— 没有调度核心时这些端点本来也没有意义。
 */
export class GradleService extends TypertRemoteService {
  /** 见类注释。 */
  static inject = ['typert', 'fs', 'subprocess', 'runs']

  private readonly log
  /** 命令执行面（模型 / 依赖；宿主能力在调用时从 ctx 取）。 */
  private readonly controller: GradleController = createGradleController({
    fs: () => this.ctx.get('fs') as FsLike<unknown> | undefined,
    subprocess: () => this.ctx.get('subprocess') as BuildSubprocess | undefined,
    envOf: (root) => this.runsCore().workspaceEnvironment(workspaceFileScopeOf('', root)),
    platform: process.platform,
  })

  /**
   * @param ctx - 插件作用域（typert 运行时就绪后）。
   */
  constructor(ctx: Context) {
    super(ctx, 'devtoolsGradle')
    this.log = createDevtoolsLog(ctx, 'info')
  }

  /**
   * 这个工作区是不是 Gradle 工程，以及命令来自哪一层（面板 gate / 空态用）。
   *
   * `gradle` 只看根有没有构建文件（与构建工具 `detect` 同一组文件）：工具窗的
   * 挂载判据是「工程类型」，不是「命令解析出来了没有」—— 没装 Gradle 的 Gradle
   * 工程必须保留页面（空态里的下载 / 选路径是唯一的自救入口）。
   * `source` 才是命令来源；解析不出时是 `none`。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @returns 探针结果（非 Gradle 工程不解析命令，省一次设置读取）。
   */
  @Remote
  async gradleDetect(workspaceFileScope: WorkspaceFileScope): Promise<GradleProbe> {
    const root = workspaceRootOf(workspaceFileScope)
    const fs = this.ctx.get('fs') as FsLike<unknown> | undefined
    let gradle = false
    if (fs !== undefined) {
      for (const file of GRADLE_BUILD_FILES) {
        if (await existsAsFile(fs, root, file)) {
          gradle = true
          break
        }
      }
    }
    if (!gradle) return { gradle: false, source: 'none' }
    const command = await this.commandOf(root)
    return { gradle: true, source: command?.source ?? 'none' }
  }

  /**
   * 项目模型（真跑一次 init script；带内容指纹缓存，`refresh` 强制重跑）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param refresh - 跳过缓存（面板 Reload）。
   * @returns 模型；未配置时是空模型 + `gradle.not-configured`。
   */
  @Remote
  async gradleModel(workspaceFileScope: WorkspaceFileScope, refresh?: boolean): Promise<GradleModel> {
    const root = workspaceRootOf(workspaceFileScope)
    const command = await this.commandOf(root)
    if (command === undefined) return notConfiguredModel()
    const offline = (await readGradleWorkspaceSettings({ root })).offline
    const run = await this.controller.runModel({
      root,
      command: command.command,
      source: command.source,
      label: command.label,
      ...(refresh === true ? { refresh: true } : {}),
      ...(offline ? { offline: true } : {}),
    })
    this.log.debug(`gradle: model projects=${String(run.model.projects.length)} cached=${String(run.fromCache)} (${root})`)
    return run.model
  }

  /**
   * 一个 configuration 的依赖（真跑一次解析；可取消）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param projectPath - 项目路径（`''` 根 / `:app`）。
   * @param configuration - configuration 名（`compileClasspath` / `runtimeClasspath` …）。
   * @param signal - 取消信号（Reload / 面板关闭）。
   * @returns 依赖视图；非法输入 / 未配置时是空列表 + 稳定告警。
   */
  @Remote
  async gradleDependencies(
    workspaceFileScope: WorkspaceFileScope,
    projectPath: string,
    configuration: string,
    signal?: AbortSignal,
  ): Promise<GradleDependencyView> {
    const root = workspaceRootOf(workspaceFileScope)
    const bad = normalizeProjectPath(projectPath)
    if ('error' in bad) {
      return { configuration, dependencies: [], warnings: [{ code: 'gradle.invalid-project', message: bad.error }] }
    }
    if (configuration.trim() === '') {
      return {
        configuration,
        dependencies: [],
        warnings: [{ code: 'gradle.invalid-configuration', message: 'no Gradle configuration was requested' }],
      }
    }
    const command = await this.commandOf(root)
    if (command === undefined) {
      return {
        configuration,
        dependencies: [],
        warnings: [{ code: 'gradle.not-configured', message: NOT_CONFIGURED_MESSAGE }],
      }
    }
    const offline = (await readGradleWorkspaceSettings({ root })).offline
    const view = await this.controller.runDependencies({
      root,
      command: command.command,
      projectPath: bad.path,
      configuration,
      ...(offline ? { offline: true } : {}),
      ...(signal === undefined ? {} : { signal }),
    })
    this.log.debug(
      `gradle: dependencies ${bad.path === '' ? '(root)' : bad.path} ${configuration} rows=${String(view.dependencies.length)}`,
    )
    return view
  }

  /**
   * 在项目实际构建文件里定位一个依赖声明（`Reveal in build.gradle`；票 09）。
   *
   * 构建文件按 Kotlin DSL 优先（`build.gradle.kts` 存在就用它），地址与行号都由
   * host 读文件算 —— 客户端只负责 `openAt`。找不到声明时返回第 1 行（`exact:false`）；
   * 项目里两种构建文件都没有时返回 undefined，面板据此禁用菜单项。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param projectDir - 项目的工作区相对目录（根 = 空串）。
   * @param coordinates - 依赖坐标（`group:name` 或 `group:name:version`）。
   * @returns 构建文件路径与行号；没有构建文件时 undefined。
   */
  @Remote
  async gradleReveal(
    workspaceFileScope: WorkspaceFileScope,
    projectDir: string,
    coordinates: string,
  ): Promise<GradleReveal | undefined> {
    const root = workspaceRootOf(workspaceFileScope)
    const normalized = normalizeProjectDir(projectDir)
    if ('error' in normalized) return undefined
    const fs = this.ctx.get('fs') as FsLike<unknown> | undefined
    if (fs === undefined) return undefined
    for (const candidate of gradleBuildFileCandidates(normalized.dir)) {
      const text = await readFileIfPresent(fs, root, candidate)
      if (text === undefined) continue
      const line = gradleDependencyLine(text, coordinates)
      return line === undefined ? { path: candidate, line: 1, exact: false } : { path: candidate, line, exact: true }
    }
    return undefined
  }

  /**
   * 双击任务 → 起一次 run（走 core 的 `start()`）。
   *
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param request - 项目路径 / 任务名。
   * @returns 启动结果（失败时 reason 给面板显示）。
   */
  @Remote
  async gradleRun(
    workspaceFileScope: WorkspaceFileScope,
    request: GradleRunRequest,
  ): Promise<GradleRunResult> {
    const root = workspaceRootOf(workspaceFileScope)
    const bad = normalizeProjectPath(request.projectPath)
    if ('error' in bad) return { ok: false, reason: bad.error }
    if (!Array.isArray(request.tasks) || request.tasks.length === 0) {
      return { ok: false, reason: 'no Gradle tasks were given' }
    }
    const taskPaths: string[] = []
    for (const task of request.tasks) {
      const normalized = taskPathOfRequest(bad.path, task)
      if (normalized === undefined) return { ok: false, reason: `invalid Gradle task name: ${task}` }
      taskPaths.push(normalized)
    }
    const command = await this.commandOf(root)
    if (command === undefined) return { ok: false, reason: NOT_CONFIGURED_MESSAGE }

    const offline = (await readGradleWorkspaceSettings({ root })).offline
    const argv = [command.command, '--console=plain', ...(offline ? ['--offline'] : []), ...taskPaths]
    const projectLabel = bad.path === '' ? 'root' : bad.path
    const originLabel = `${projectLabel} ${request.tasks.join(' ')}`
    const label = `Gradle: ${originLabel}`
    this.log.info(`gradle: run ${label} argv=${argv.join(' ')}`)
    return this.runsCore().start(workspaceFileScope, {
      key: `gradle:${bad.path}:${request.tasks.join(',')}`,
      label,
      kind: 'gradle',
      module: bad.path,
      argv,
      cwd: '',
      origin: { source: 'gradle', label: originLabel },
    })
  }

  /**
   * 安装 Gradle（委派 core 的通用 `toolchainInstall`）。
   *
   * 核心按工作区构造 `ToolchainInstallContext`（项目配置 / 自检环境 / 工具链目录）
   * 再调用本包注册的规格 `install` —— 与 `runs.mavenInstall` 完全同一条路径，
   * 本服务只把结果投影成工具窗字段。
   * @param workspaceFileScope - 网关解析出的 workspace root（自检 JDK 从这里解析）。
   * @param options - 版本 / 强制覆盖。
   * @param signal - 取消信号（下载 / 解压 / 自检都应响应）。
   * @returns 安装结果（成功 / 跳过 / 取消 / 失败都带可读信息）。
   */
  @Remote
  async gradleInstall(
    workspaceFileScope: WorkspaceFileScope,
    options?: ToolchainInstallOptions,
    signal?: AbortSignal,
  ): Promise<GradleInstallResult> {
    const runs = this.runsCore()
    if (runs.toolchainInstall === undefined) {
      return {
        ok: false,
        stage: 'plan',
        reason: 'This runs host cannot install toolchains (the toolchainInstall endpoint is missing).',
        hint: 'Upgrade dsh-ide-runs and retry.',
      }
    }
    const result = await runs.toolchainInstall(workspaceFileScope, 'gradle', options, signal)
    const mapped = installResultOf(result)
    if (mapped.ok) this.log.info(`gradle: install ok version=${mapped.version ?? '?'} root=${mapped.root ?? '?'}`)
    else if (mapped.cancelled === true) this.log.info('gradle: install cancelled')
    else this.log.warn(`gradle: install failed stage=${mapped.stage ?? '?'} reason=${mapped.reason}`)
    return mapped
  }

  /**
   * 刷新时「检查并下载依赖」：一次 Gradle 进程解析四个 classpath。
   *
   * 与 `gradleModel` 分开：模型查询不解析依赖（ADR-0039），这里只在用户显式点
   * 刷新时发生（IDEA 的 Reload 也会在后台解析并下载）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @returns 是否成功 + 失败的 configuration（逐条可读原因）。
   */
  @Remote
  async gradleResolve(workspaceFileScope: WorkspaceFileScope): Promise<GradleResolveResult> {
    const root = workspaceRootOf(workspaceFileScope)
    const command = await this.commandOf(root)
    if (command === undefined) {
      return { ok: false, warnings: [{ code: 'gradle.not-configured', message: NOT_CONFIGURED_MESSAGE }] }
    }
    const offline = (await readGradleWorkspaceSettings({ root })).offline
    const run = await this.controller.runResolve({
      root,
      command: command.command,
      ...(offline ? { offline: true } : {}),
    })
    this.log.info(`gradle: resolve ok=${String(run.ok)} warnings=${String(run.warnings.length)} (${root})`)
    return { ok: run.ok, warnings: run.warnings }
  }

  /**
   * 工作区级的离线开关（工具栏上的「离线模式」）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @returns 当前状态。
   */
  @Remote
  async gradleOffline(workspaceFileScope: WorkspaceFileScope): Promise<GradleOfflineState> {
    return readGradleWorkspaceSettings({ root: workspaceRootOf(workspaceFileScope) })
  }

  /**
   * 写离线开关（原子写；失败向上抛给面板显示）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param offline - 新状态。
   * @returns 规范化后真正落盘的状态。
   */
  @Remote
  async gradleOfflineSet(
    workspaceFileScope: WorkspaceFileScope,
    offline?: boolean,
  ): Promise<GradleOfflineState> {
    const settings = await writeGradleWorkspaceSettings({
      root: workspaceRootOf(workspaceFileScope),
      settings: { offline: offline === true },
    })
    this.log.info(`gradle: offline=${String(settings.offline)} (${workspaceRootOf(workspaceFileScope)})`)
    return settings
  }

  /**
   * Gradle 守护进程状态 / 停止（`gradle --status` / `gradle --stop`）。
   * @param workspaceFileScope - 网关解析出的 workspace root（命令从这里解析）。
   * @param action - `status` 或 `stop`。
   * @returns 原始输出（面板弹层里显示）。
   */
  @Remote
  async gradleDaemon(
    workspaceFileScope: WorkspaceFileScope,
    action?: string,
  ): Promise<GradleDaemonResult> {
    const root = workspaceRootOf(workspaceFileScope)
    const command = await this.commandOf(root)
    if (command === undefined) {
      return { ok: false, output: '', reason: NOT_CONFIGURED_MESSAGE }
    }
    const stopped = action === 'stop'
    const outcome = await this.controller.runCommand({
      root,
      command: command.command,
      args: [stopped ? '--stop' : '--status'],
      timeoutMs: GRADLE_MODEL_TIMEOUT_MS,
    })
    const output = `${outcome.out}
${outcome.err}`.trim()
    return outcome.ok ? { ok: true, output } : { ok: false, output, reason: `gradle exited with code ${String(outcome.code ?? '?')}` }
  }

  /**
   * 解析这个工作区该用的 Gradle 命令。
   *
   * 规格从注册表取（本包在 `index.ts` 注册的那一份），项目配置与全局设置从 core
   * 读 —— 解析链只有一处实现（工具链规格），这里不做第二遍。
   * @param root - 工作区根。
   * @returns 命令 / 来源 / 标签；解析不出时 undefined。
   */
  private async commandOf(root: string): Promise<GradleResolvedCommand | undefined> {
    const spec = this.gradleSpec()
    const runs = this.runsCore()
    const scope = workspaceFileScopeOf('', root)
    let projectToolchain: Readonly<Record<string, string>> = {}
    let settings: Readonly<Record<string, string>> = {}
    try {
      const [project, global] = await Promise.all([runs.projectConfig(scope), runs.globalSettings()])
      projectToolchain = project.config.toolchain ?? {}
      const slice: Record<string, string> = {}
      for (const [key, value] of Object.entries(global.values ?? {})) {
        if (key.startsWith('gradle.')) slice[key.slice('gradle.'.length)] = value
      }
      settings = slice
    } catch {
      // 项目/全局设置读失败：按"没配置"处理，让面板给可读空态而不是抛穿 Remote。
      return undefined
    }
    return resolveGradleToolchainCommand({
      spec,
      root,
      platform: process.platform,
      projectToolchain,
      settings,
      toolchainRoot: this.toolchainRoot(),
    })
  }

  /** 本包的 Gradle 工具链规格（与 v2 toolchain provider 同一份本地实现）。 */
  private gradleSpec(): ToolchainSpec {
    return createGradleToolchainSpec({
      fs: () => this.ctx.get('fs') as FsLike<unknown> | undefined,
      subprocess: () => this.ctx.get('subprocess') as BuildSubprocess | undefined,
      toolchainRoot: () => this.toolchainRoot(),
    })
  }

  /** 全局工具链目录（与 `index.ts` 注册规格时同一口径）。 */
  private toolchainRoot(): string {
    return gradleToolchainRootOf(process.env, process.env.HOME ?? process.env.USERPROFILE ?? '.')
  }

  /** core 的通用能力面（静态 inject 保证 `runs` 在）。 */
  private runsCore(): RunsCoreFace {
    return this.ctx.get('runs') as RunsCoreFace
  }
}
