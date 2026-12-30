/**
 * **Maven 工具窗（数据端点）** —— 票 14 从核心 `dsh-ide-runs` 整体搬进
 * Java 语言插件；核心不再解析 pom、不再提供 Maven 端点。
 *
 * ## 端点（Remote 命名空间 `devtoolsMaven`）
 *
 * | 方法 | 干什么 | 谁调 |
 * |---|---|---|
 * | `mavenTree` | 读 pom 文本 → 五段的静态数据（模块/profiles/plugins/repositories + 生命周期） | 面板打开 |
 * | `mavenDependencies` | 真跑一次 `mvn dependency:tree`（按需、Reload 才重跑） | 展开 Dependencies |
 * | `mavenRun` | 双击 phase/插件目标 → 起一次 run（走 core 的 RunRegistry） | Lifecycle / Plugins |
 *
 * ## 与 core 的边界
 *
 * - **工具链 / 环境变量**：core 的 `RunsService` 提供通用能力
 *   `workspaceEnvironment(scope)`（票 03 的按工作区解析），本服务只消费，不复制
 *   解析逻辑 —— 这是「一处解析，处处注入」的那条线。
 * - **起进程**：`mavenRun` 走 core 的 `start()`（队列 / 日志窗口 / 端口 / 停止都
 *   是同一套），语言插件不自己 spawn run。
 * - **读 pom / dependency:tree 的 spawn** 是 Maven 自己的事（本包 `ctx.fs` /
 *   `ctx.subprocess`），core 不再出现 Maven 词汇。
 *
 * ## 为什么 typert 的命名空间是 `devtoolsMaven` 而不是 `runs`
 *
 * 一个 Remote 命名空间对应一个 host 服务键。工具窗搬走后 `runs` 里就不该再有
 * Maven 方法（否则又变成"core 提供 Maven 端点"）；客户端描述符也在本包的 client
 * 半（`src/client/remote.ts`），两边由 `test/client/remote-parity.test.mjs` 钉住。
 */
import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
import type { Context } from '@deepseek-ai/cordis'
// ★ 空导入只为**加载模块增强**：`ctx.subprocess` 这个属性是 `@deepseek-ai/dsh-subprocess`
//   在 `declare module '@deepseek-ai/cordis'` 里补的，不 import 这个包，本文件的
//   `this.ctx.subprocess` 就是 TS2339（runs 包里的 `import type {} from '@deepseek-ai/dsh-fs'`
//   是同一个道理）。
import type {} from '@deepseek-ai/dsh-subprocess'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import { existsAsFile, readFileIfPresent, type FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import { workspaceRootOf } from '@zhangzhian/dsh-ide-shared/workspace-scope'
import { hasMavenProject, mavenWrapperCommand, readMavenModules } from '@zhangzhian/dsh-ide-shared/maven'
import { windowsCommandArgv } from '@zhangzhian/dsh-ide-shared/subprocess'
import { createDevtoolsLog } from '@zhangzhian/dsh-ide-shared/log'
import { promises as nodeFs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  LIFECYCLE_PHASES,
  annotateDependencyTree,
  dependencyDeclarationLine,
  diagnosePom,
  parseDependencyTree,
  parsePom,
  profilesArgv,
  reconcileProfiles,
} from './build/maven/model.js'
import {
  directDependenciesOf,
  parentChainOf,
  workspacePomFingerprint,
  type PomSource,
} from './build/maven/deps.js'
import {
  dependencyCacheFile,
  dependencyCacheStats,
  readDependencyCache,
  writeDependencyCache,
} from './build/maven/dependency-cache.js'
import {
  createMavenController,
  downloadArtifactArgv,
  effectivePomArgv,
  effectivePomFailureReason,
  type MavenRunsCore,
  type MavenRunOrigin,
} from './build/maven/controller.js'
import { createProfileStore } from './build/maven/profile-store.js'
import type {
  MavenDependencyNode,
  MavenDependencyLocation,
  MavenProbe,
  MavenDiagnostic,
  MavenDownloadResult,
  MavenEffectivePom,
  MavenExecution,
  MavenModuleInfo,
  MavenProfileState,
  MavenProfilesView,
  MavenRunResult,
  MavenTree,
} from './contract.js'

/** core `RunsService` 的**结构化子集**（不 import runs 包，跨包只靠运行时能力面）。 */
interface RunsCoreFace {
  /** 这个工作区解析出的工具链环境（JAVA_HOME / PATH 前置 / 项目 env）。 */
  workspaceEnvironment(
    scope: WorkspaceFileScope,
    overrides?: Readonly<Record<string, string>>,
  ): Promise<Record<string, string>>
  /** 停一条 run（工具窗 Cancel；走 core 通用停止面，不私有杀进程）。 */
  stop(scope: WorkspaceFileScope, runId: string): Promise<{ readonly ok: boolean; readonly reason?: string }>
  /** 运行实例列表（可选；用来把 finished/failed 状态刷新回工具窗）。 */
  list?(scope: WorkspaceFileScope): Promise<readonly { readonly id: string; readonly status: string }[]>
  /** 起一次普通 run（队列 / 日志 / 端口 / 停止都走 core）。 */
  start(
    scope: WorkspaceFileScope,
    request: {
      readonly key?: string
      readonly label: string
      readonly kind: string
      readonly module: string
      readonly argv: readonly string[]
      readonly cwd: string
      readonly env?: Readonly<Record<string, string>>
      /** ADR-0006 / 票 05：来源由控制器显式给（`{ source: 'maven', label }`）。 */
      readonly origin?: MavenRunOrigin
    },
  ): Promise<MavenRunResult>
}

/** `mvn dependency:tree` 的输出上限（与 core 时代一致）。 */
const TREE_OUTPUT_LIMIT = 4 * 1024 * 1024
/** 子进程退出宽限。 */
const GRACE_MS = 5_000

/**
 * Maven 工具窗服务。
 *
 * 静态 inject：`typert`（Remote 注册）、`fs`（读 pom）、`subprocess`（跑 mvn）、
 * `runs`（通用工具链环境 + 起 run）。runs 没装时插件一直等（语言插件在"没有调度
 * 核心"的环境里本来就没有可注册的对象）。
 */
export class MavenService extends TypertRemoteService {
  /** 见类注释。 */
  static inject = ['typert', 'fs', 'subprocess', 'runs']

  private readonly log
  /** Maven 执行控制（可注入 facade；记录 runId、按 core 通用 stop 取消）。 */
  private readonly mavenController = createMavenController({
    workspaceEnvironment: (scope, overrides) => this.runsCore().workspaceEnvironment(scope, overrides),
    start: (scope, request) => this.runsCore().start(scope, request),
    stop: (scope, runId) => this.runsCore().stop(scope, runId),
    list: async (scope) => {
      const core = this.runsCore()
      return core.list === undefined ? [] : core.list(scope)
    },
  })
  /**
   * profile 选择状态的持久化（`~/.dsh/dshIDE/maven-profiles.json`，D-B6-1）。
   *
   * 文件 I/O 抽在 `maven/profile-store.ts`：本类只做「pom 对账 + Remote 声明」，
   * 读不到 / 坏 JSON / 缺字段的容错与原子写在那边单测（fake fs）。
   */
  private readonly profileStore = createProfileStore()

  /**
   * @param ctx - 插件作用域（typert 运行时就绪后）。
   */
  constructor(ctx: Context) {
    super(ctx, 'devtoolsMaven')
    this.log = createDevtoolsLog(ctx, 'info')
  }

  /**
   * 工具窗的静态部分：模块 + 生命周期表（**只读 pom 文本，不跑 mvn**）。
   *
   * 面板打开必须是即时的：几十个模块也只是几十个小文件。devtools-ux-pass 票 03
   * 起每个模块额外带上**直接依赖**（本 pom + 父链的 `<dependencies>`）—— 依赖树
   * 的第一段就靠它，展开 Dependencies 不需要等 Maven。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @returns 模块列表与生命周期。
   */
  @Remote
  async mavenTree(workspaceFileScope: WorkspaceFileScope): Promise<MavenTree> {
    const root = workspaceRootOf(workspaceFileScope)
    const fs = this.ctx.fs as FsLike<unknown>
    const { moduleDirs, poms } = await this.readWorkspacePomSources(root, fs)
    const out: MavenModuleInfo[] = []
    const diagnostics: MavenDiagnostic[] = []
    for (const dir of moduleDirs) {
      const pomPath = dir === '' ? 'pom.xml' : `${dir}/pom.xml`
      const source = poms.get(dir)
      if (source === undefined) {
        diagnostics.push({ path: pomPath, message: 'the pom file could not be read' })
        continue
      }
      // ★ 坏 pom 不再静默丢模块：带行号诊断一起返回（票 15）。
      for (const problem of diagnosePom(source.text)) {
        diagnostics.push({ path: pomPath, line: problem.line, message: problem.message })
      }
      const pom = source.pom
      out.push({
        dir,
        ...(pom.artifactId === undefined ? {} : { artifactId: pom.artifactId }),
        ...(pom.groupId === undefined ? {} : { groupId: pom.groupId }),
        ...(pom.version === undefined ? {} : { version: pom.version }),
        packaging: pom.packaging,
        modules: [...pom.modules],
        profiles: pom.profiles.map((profile) => ({ ...profile })),
        plugins: pom.plugins.map((plugin) => ({ ...plugin })),
        repositories: pom.repositories.map((repo) => ({ ...repo })),
        // ★ 票 03：直接依赖（父链继承 + dependencyManagement 补版本），零 Maven。
        dependencies: directDependenciesOf(parentChainOf(dir, poms)),
      })
    }
    this.log.debug(`lang-java: mavenTree modules=${String(out.length)} diagnostics=${String(diagnostics.length)} (${root})`)
    return { modules: out, lifecycle: [...LIFECYCLE_PHASES], diagnostics }
  }

  /**
   * 当前工作区是不是 Maven 工程（= 根 `pom.xml` 存在）。
   *
   * 客户端用它决定开发面板里挂不挂「Maven」页：非 Maven 工程不该看到一个
   * 只能显示空态的入口。刻意**不复用** `mavenTree` 判定 —— 后者在没有 pom 时
   * 也会把根目录当成一个模块返回（模块树要能显示聚合根），判不出"Maven 工程"。
   * 只 stat 一次根 pom，打开面板时的那次调用是毫秒级的。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @returns `{ maven: boolean }`。
   */
  @Remote
  async mavenDetect(workspaceFileScope: WorkspaceFileScope): Promise<MavenProbe> {
    const root = workspaceRootOf(workspaceFileScope)
    const fs = this.ctx.fs as FsLike<unknown>
    return { maven: await hasMavenProject(fs, root) }
  }

  /**
   * 读工作区的全部 pom（模块清单 → 每份 pom 的原文 + 解析结果）。
   *
   * `mavenTree` 与 `mavenDependencies` 共用：直接依赖要父链、缓存键要**全工作区**
   * pom 的内容指纹，两边都需要「同一份内存 pom 表」作为解析上下文。读不到的 pom
   * 静默跳过（调用方按模块目录补诊断 / 空父链），不让一个坏文件拖垮整个面板。
   * @param root - 工作区根。
   * @param fs - 文件系统。
   * @param signal - 取消信号。
   * @returns 模块目录顺序 + 目录 → pom 表。
   */
  private async readWorkspacePomSources(
    root: string,
    fs: FsLike<unknown>,
    signal?: AbortSignal,
  ): Promise<{ readonly moduleDirs: readonly string[]; readonly poms: ReadonlyMap<string, PomSource> }> {
    const modules = await readMavenModules(fs, root, '', signal)
    const poms = new Map<string, PomSource>()
    for (const module of modules) {
      const pomPath = module.dir === '' ? 'pom.xml' : `${module.dir}/pom.xml`
      const text = await readFileIfPresent(fs, root, pomPath, signal)
      if (text === undefined) continue
      poms.set(module.dir, { dir: module.dir, text, pom: parsePom(text) })
    }
    return { moduleDirs: modules.map((module) => module.dir), poms }
  }

  /**
   * 一个模块的依赖树（**真的跑一次** `mvn dependency:tree`）。
   *
   * devtools-ux-pass 票 03 起：
   * - **磁盘缓存**：key = 工作区根 + 模块目录 + 工作区 pom 的**内容**指纹；
   *   命中直接返回（一次 Maven 都不起）。Reload 只清客户端内存缓存，不删磁盘。
   * - **可取消**：信号直接进 `ctx.subprocess.spawn({ signal })`（provider 的
   *   terminate 过程：SIGTERM → graceMs 后 SIGKILL，杀的是 managed 进程范围，
   *   不是只杀外层 `cmd.exe`）；这里再显式挂一次 `handle.terminate()`，保证
   *   Reload 一定留不下 Maven 进程。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param moduleDir - 工作区相对的模块目录（空串 = 根）。
   * @param signal - 取消信号。
   * @returns 依赖树（按输出顺序）。
   */
  @Remote
  async mavenDependencies(
    workspaceFileScope: WorkspaceFileScope,
    moduleDir: string,
    signal?: AbortSignal,
  ): Promise<MavenDependencyNode[]> {
    const root = workspaceRootOf(workspaceFileScope)
    const bad = unsafeModuleDir(moduleDir)
    if (bad !== undefined) throw new Error(bad)
    signal?.throwIfAborted()

    // ① 缓存键（先把 pom 读出来：读 pom 的路径也要可取消）。
    //
    //    指纹覆盖**整个工作区的 pom 内容**：本模块的依赖树不只取决于自己的 pom
    //    （父链 dependencyManagement / reactor 兄弟版本都会改解析结果），宁可多跑
    //    一次也不给过期答案；与 `build/maven/classpath-cache.ts` 同一口径。
    const fs = this.ctx.fs as FsLike<unknown>
    const { poms } = await this.readWorkspacePomSources(root, fs, signal)
    const cacheFile = dependencyCacheFile({
      root,
      module: moduleDir,
      fingerprint: workspacePomFingerprint(poms),
    })
    const cached = await readDependencyCache(cacheFile)
    if (cached !== undefined) {
      dependencyCacheStats.hits += 1
      this.log.debug(
        `lang-java: dependency:tree cache hit module=${moduleDir === '' ? '(root)' : moduleDir} nodes=${String(cached.length)}`,
      )
      return cached
    }
    dependencyCacheStats.misses += 1
    signal?.throwIfAborted()

    // ② 缓存未命中：真跑一次（与旧实现逐字一致，只多了下面的取消语义）。
    const runs = this.runsCore()
    const wrapper = mavenWrapperCommand(process.platform)
    const hasWrapper = await existsAsFile(this.ctx.fs as FsLike<unknown>, root, wrapper.file)
    // ★ Windows 上 `mvn` / `mvnw.cmd` 不能直接 CreateProcess（见 shared 的
    //   `windowsCommandArgv`）：以前这里原样 spawn，依赖树永远 `spawn mvn ENOENT`。
    const argv = windowsCommandArgv(
      [
        hasWrapper ? wrapper.argv0 : 'mvn',
        ...(moduleDir === '' ? [] : ['-pl', moduleDir]),
        'dependency:tree',
        '-DoutputType=text',
      ],
      process.platform,
    )
    const env = await runs.workspaceEnvironment(workspaceFileScope)
    const startedAt = Date.now()
    const handle = this.ctx.subprocess.spawn({
      argv,
      cwd: root,
      stdio: { stdin: 'ignore', stdout: { maxBytes: TREE_OUTPUT_LIMIT }, stderr: { maxBytes: 256 * 1024 } },
      graceMs: GRACE_MS,
      env,
      ...(signal === undefined ? {} : { signal }),
    })
    // `signal` 已经交给 spawn（provider 会按 manage 范围 terminate）；这里再显式
    // 挂一次，是为了「Reload 真的杀进程」不依赖 provider 的默认行为差异。
    const stopOnAbort = (): void => {
      try {
        handle.terminate()
      } catch {
        /* provider 已清理：terminate 幂等 */
      }
    }
    signal?.addEventListener('abort', stopOnAbort, { once: true })
    let outcome: Awaited<typeof handle.done>
    try {
      outcome = await handle.done
    } catch (cause) {
      if (signal?.aborted === true) throw abortReasonOf(signal)
      throw cause
    } finally {
      signal?.removeEventListener('abort', stopOnAbort)
    }
    // ★ 取消不是失败：让调用方看到 cancelled（而不是一条 exit -1 的错误文本）。
    if (signal?.aborted === true) throw abortReasonOf(signal)
    const stdout = handle.collected.stdout?.readFrom(0).text ?? ''
    const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
    if ((outcome.exitCode ?? -1) !== 0) {
      const tail = (stderr.trim() === '' ? stdout : stderr).trim().split('\n').slice(-6).join('\n')
      this.log.warn(`lang-java: dependency:tree failed for ${moduleDir === '' ? '(root)' : moduleDir}: ${tail}`)
      throw new Error(`mvn dependency:tree failed (exit ${String(outcome.exitCode ?? '?')}): ${tail}`)
    }
    const nodes = annotateDependencyTree(parseDependencyTree(stdout))
    // ③ 落盘（写失败不阻塞返回：缓存只是加速项）。
    await writeDependencyCache(cacheFile, nodes)
    this.log.info(
      `lang-java: dependency:tree module=${moduleDir === '' ? '(root)' : moduleDir} ` +
        `nodes=${String(nodes.length)} ms=${String(Date.now() - startedAt)}`,
    )
    return nodes
  }

  /**
   * 双击一个 phase / 插件目标 → 起一次 Maven 运行（走 core 的 `start()`）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param moduleDir - 工作区相对的模块目录（空串 = 根）。
   * @param goals - 要跑的目标。
   * @param profiles - 要激活的 profile（`-P`）。
   * @returns 启动结果（失败时 `reason` 给面板显示）。
   */
  @Remote
  async mavenRun(
    workspaceFileScope: WorkspaceFileScope,
    moduleDir: string,
    goals: string[],
    profiles: string[],
  ): Promise<MavenRunResult> {
    const root = workspaceRootOf(workspaceFileScope)
    const bad = unsafeModuleDir(moduleDir)
    if (bad !== undefined) return { ok: false, reason: bad }
    if (goals.length === 0) return { ok: false, reason: 'no goals given' }

    const wrapper = mavenWrapperCommand(process.platform)
    const hasWrapper = await existsAsFile(this.ctx.fs as FsLike<unknown>, root, wrapper.file)
    // ★ D-B6-1：profiles 三态（未选/显式启用/显式停用）。停用项来自持久化文件，
    //   只对"当前 run 没勾选"的 activeByDefault 生效（`-P!id`）。
    const persisted = await this.profileStore.read(root)
    const knownDefaults = await this.collectDefaults(root)
    const disabled = persisted.disabled.filter(
      (id) => knownDefaults.includes(id) && !profiles.includes(id),
    )
    const argv = [
      hasWrapper ? wrapper.argv0 : 'mvn',
      ...(moduleDir === '' ? [] : ['-pl', moduleDir]),
      ...goals,
      ...profilesArgv(profiles.filter((profile) => profile.trim() !== ''), disabled),
    ]
    const label = `Maven: ${moduleDir === '' ? 'root' : moduleDir} [${goals.join(' ')}]`
    this.log.info(`lang-java: mavenRun ${label} argv=${argv.join(' ')}`)
    return this.mavenController.startRun(workspaceFileScope, {
      root,
      moduleDir,
      goals,
      profiles,
      label,
      argv,
    })
  }

  /**
   * 工具窗起的执行记录（新 → 旧）；工具栏显示「执行中/最近一次」并给 Cancel。
   * @param workspaceFileScope - 工作区作用域。
   * @returns 执行记录。
   */
  @Remote
  async mavenExecutions(workspaceFileScope: WorkspaceFileScope): Promise<MavenExecution[]> {
    return this.mavenController.refresh(workspaceFileScope)
  }

  /**
   * 取消一次执行（走 core 通用 stop，不是私有 kill）。
   * @param workspaceFileScope - 工作区作用域。
   * @param runId - `mavenExecutions` 给的 run id。
   * @returns 结果。
   */
  @Remote
  async mavenCancel(workspaceFileScope: WorkspaceFileScope, runId: string): Promise<MavenRunResult> {
    const result = await this.mavenController.cancel(workspaceFileScope, runId)
    this.log.info(`lang-java: mavenCancel run=${runId} ok=${String(result.ok)}`)
    return result
  }

  /**
   * Effective POM（`mvn help:effective-pom -Doutput=<tmp>`）——票 15 基础可用：
   * 真跑一次 mvn、有状态、失败有可读原因；深度项（合并父 pom 展示/profiles）留给 16。
   * @param workspaceFileScope - 工作区作用域。
   * @param moduleDir - 工作区相对的模块目录（空串 = 根）。
   * @param signal - 取消信号。
   * @returns pom XML 或失败原因。
   */
  @Remote
  async mavenEffectivePom(
    workspaceFileScope: WorkspaceFileScope,
    moduleDir: string,
    signal?: AbortSignal,
  ): Promise<MavenEffectivePom> {
    const root = workspaceRootOf(workspaceFileScope)
    const bad = unsafeModuleDir(moduleDir)
    if (bad !== undefined) return { ok: false, reason: bad }
    const outFile = path.join(os.tmpdir(), `dsh-maven-effective-${String(process.pid)}-${String(Date.now())}.xml`)
    const wrapper = mavenWrapperCommand(process.platform)
    const hasWrapper = await existsAsFile(this.ctx.fs as FsLike<unknown>, root, wrapper.file)
    // 同 `mavenDependencies`：Windows 上必须经 cmd.exe 才能解析 `mvn`。
    const argv = windowsCommandArgv(
      effectivePomArgv({
        moduleDir,
        maven: hasWrapper ? wrapper.argv0 : 'mvn',
        outputFile: outFile,
      }),
      process.platform,
    )
    const env = await this.runsCore().workspaceEnvironment(workspaceFileScope)
    try {
      const startedAt = Date.now()
      const handle = this.ctx.subprocess.spawn({
        argv,
        cwd: root,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 * 1024 }, stderr: { maxBytes: 256 * 1024 } },
        graceMs: GRACE_MS,
        env,
        ...(signal === undefined ? {} : { signal }),
      })
      const outcome = await handle.done
      if ((outcome.exitCode ?? -1) !== 0) {
        return {
          ok: false,
          reason: effectivePomFailureReason(outcome.exitCode ?? null, handle.collected.stderr?.readFrom(0).text ?? ''),
        }
      }
      const text = await nodeFs.readFile(outFile, 'utf8')
      this.log.info(`lang-java: effective-pom module=${moduleDir === '' ? '(root)' : moduleDir} ms=${String(Date.now() - startedAt)}`)
      return { ok: true, text: text.slice(0, 512 * 1024) }
    } catch (cause) {
      return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
    } finally {
      await nodeFs.rm(outFile, { force: true }).catch(() => undefined)
    }
  }

  /**
   * 当前工程的 profile 状态（持久化 + pom 对账，D-B6-1）。
   * @param workspaceFileScope - 工作区作用域。
   * @returns 选中/停用/默认/已知集合。
   */
  @Remote
  async mavenProfiles(workspaceFileScope: WorkspaceFileScope): Promise<MavenProfilesView> {
    const root = workspaceRootOf(workspaceFileScope)
    const { defaults, known } = await this.collectProfiles(root)
    const stored = await this.profileStore.read(root)
    const state = reconcileProfiles(stored, known, defaults)
    return { ...state, defaults, known, skipTests: stored.skipTests }
  }

  /**
   * 保存 profile 选择（插件自有 host 文件，key = 工作区 root；D-B6-1）。
   * @param workspaceFileScope - 工作区作用域。
   * @param state - 选中/停用集合 + 「跳过测试」开关（省略时沿用已存值）。
   * @returns 对账后的状态。
   */
  @Remote
  async mavenProfilesSave(
    workspaceFileScope: WorkspaceFileScope,
    state: MavenProfileState,
  ): Promise<MavenProfilesView> {
    const root = workspaceRootOf(workspaceFileScope)
    const { defaults, known } = await this.collectProfiles(root)
    const stored = await this.profileStore.read(root)
    const reconciled = reconcileProfiles(state, known, defaults)
    const skipTests = state.skipTests ?? stored.skipTests
    const all = await this.profileStore.readAll()
    all[root] = { ...reconciled, skipTests }
    await this.profileStore.write(all)
    return { ...reconciled, defaults, known, skipTests }
  }

  /**
   * 依赖在 pom 里的声明位置（点击依赖跳 pom；D-B6-2 两级：精确行 / 模块 pom + 提示）。
   * @param workspaceFileScope - 工作区作用域。
   * @param moduleDir - 当前模块目录（空串 = 根）。
   * @param artifactId - 依赖 artifactId。
   * @returns 位置；连模块 pom 都没有时 undefined。
   */
  @Remote
  async mavenDependencyPom(
    workspaceFileScope: WorkspaceFileScope,
    moduleDir: string,
    artifactId: string,
  ): Promise<MavenDependencyLocation | undefined> {
    const root = workspaceRootOf(workspaceFileScope)
    const bad = unsafeModuleDir(moduleDir)
    if (bad !== undefined) return undefined
    const fs = this.ctx.fs as FsLike<unknown>
    const candidates = moduleDir === '' ? ['pom.xml'] : [`${moduleDir}/pom.xml`, 'pom.xml']
    for (const pomPath of candidates) {
      const text = await readFileIfPresent(fs, root, pomPath)
      if (text === undefined) continue
      const line = dependencyDeclarationLine(text, artifactId)
      return line === undefined ? { path: pomPath, exact: false } : { path: pomPath, line, exact: true }
    }
    return undefined
  }

  /**
   * 下载单个依赖的源码/文档（D-B6-2：有动作、有状态、失败可读）。
   * @param workspaceFileScope - 工作区作用域。
   * @param moduleDir - 模块目录（空串 = 根；只影响日志展示）。
   * @param groupId - 依赖 groupId。
   * @param artifactId - 依赖 artifactId。
   * @param version - 依赖 version。
   * @param kind - sources / javadoc。
   * @returns 成功或可读失败原因。
   */
  @Remote
  async mavenDownload(
    workspaceFileScope: WorkspaceFileScope,
    moduleDir: string,
    groupId: string,
    artifactId: string,
    version: string,
    kind: 'sources' | 'javadoc',
  ): Promise<MavenDownloadResult> {
    const root = workspaceRootOf(workspaceFileScope)
    const bad = unsafeModuleDir(moduleDir)
    if (bad !== undefined) return { ok: false, reason: bad }
    const wrapper = mavenWrapperCommand(process.platform)
    const hasWrapper = await existsAsFile(this.ctx.fs as FsLike<unknown>, root, wrapper.file)
    const argv = windowsCommandArgv(
      downloadArtifactArgv({
        maven: hasWrapper ? wrapper.argv0 : 'mvn',
        groupId,
        artifactId,
        version,
        kind,
      }),
      process.platform,
    )
    const env = await this.runsCore().workspaceEnvironment(workspaceFileScope)
    try {
      const handle = this.ctx.subprocess.spawn({
        argv,
        cwd: root,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 256 * 1024 }, stderr: { maxBytes: 256 * 1024 } },
        graceMs: GRACE_MS,
        env,
      })
      const outcome = await handle.done
      if ((outcome.exitCode ?? -1) !== 0) {
        const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
        const tail = stderr.trim().split('\n').slice(-4).join('\n')
        return { ok: false, reason: `mvn dependency:get ${kind} failed (exit ${String(outcome.exitCode ?? '?')})${tail === '' ? '' : `: ${tail}`}` }
      }
      this.log.info(`lang-java: downloaded ${kind} ${groupId}:${artifactId}:${version}`)
      return { ok: true }
    } catch (cause) {
      return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
    }
  }

  /** 当前工程所有 profile：known（并集）+ defaults（activeByDefault 并集）。 */
  private async collectProfiles(root: string): Promise<{ known: string[]; defaults: string[] }> {
    const known = new Set<string>()
    const defaults = new Set<string>()
    const fs = this.ctx.fs as FsLike<unknown>
    const { readMavenModules } = await import('@zhangzhian/dsh-ide-shared/maven')
    for (const module of await readMavenModules(fs, root, '')) {
      const pomPath = module.dir === '' ? 'pom.xml' : `${module.dir}/pom.xml`
      const text = await readFileIfPresent(fs, root, pomPath)
      if (text === undefined) continue
      for (const profile of parsePom(text).profiles) {
        known.add(profile.id)
        if (profile.activeByDefault) defaults.add(profile.id)
      }
    }
    return { known: [...known].sort(), defaults: [...defaults].sort() }
  }

  /** activeByDefault 的并集（run argv 用）。 */
  private async collectDefaults(root: string): Promise<string[]> {
    return (await this.collectProfiles(root)).defaults
  }

  /**
   * 取 core 的通用能力面（静态 inject 保证 `runs` 在）。
   * @returns 结构化调用面。
   */
  private runsCore(): RunsCoreFace {
    return this.ctx.get('runs') as RunsCoreFace
  }
}

/**
 * 模块目录必须是工作区相对路径（`..` / 绝对路径一律拒）。
 * @param moduleDir - 候选目录。
 * @returns 不安全时的可读原因。
 */
function unsafeModuleDir(moduleDir: string): string | undefined {
  if (moduleDir === '') return undefined
  const normalized = moduleDir.replaceAll('\\', '/')
  if (normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized)) {
    return 'the module directory must be workspace-relative, not absolute'
  }
  if (normalized.split('/').includes('..')) return 'the module directory must not climb out of the workspace'
  return undefined
}

/**
 * 把取消信号变成可抛的 `Error`（保留原 reason，网关据此归为 cancelled）。
 *
 * `AbortSignal.throwIfAborted()` 在有的运行时抛 `DOMException`、有的抛自定义
 * reason；本包只承诺"抛一个 Error 让调用方看到取消失败"，不关心具体类型。
 * @param signal - 已 abort 的信号。
 * @returns 要抛的错误。
 */
function abortReasonOf(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  return new Error('mvn dependency:tree canceled')
}
