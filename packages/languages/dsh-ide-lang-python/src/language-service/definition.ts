/**
 * **Python 语言服务宿主**（票 08 / W7）：pyright 定位 / 探测 / 安装计划的纯适配器。
 *
 * W7 起返回的是包内本地适配器形状（`PythonLanguageServiceAdapter`），只供 v2
 * `language-server` provider 复用；v1 `LanguageServiceDefinition` 注册面已删除。
 *
 * ## 这一层负责什么
 *
 * | 钩子 | 回答 |
 * |---|---|
 * | `resolveServer` | 用哪个 `pyright-langserver`、哪些 argv、spawn env、`initialize` 扩展参数 |
 * | `inspect` | 有没有装、服务版本、来源、解释器/venv 事实（含坏 venv 的可读原因）、pyright 项目配置 |
 * | `settingsFor` | `workspace/configuration` 的应答：pyright `python` 段的解释器/venv（0.6 同源） |
 * | `artifacts` | 产物声明：`server`（pyright，managed，npm + 精确版本 + 根包 sha256）与 `python`（解释器，**discover**，缺失不阻断启动） |
 * | `capabilities` | 全部 11 位（真实握手 + declaration/implementation 的 definition 等价回退 + rename） |
 *
 * ## 解释器/venv 与其他配置的边界（重要）
 *
 * - **解释器/venv**：从核心合好的工具链 env 派生（`locate.ts` 文件头有完整论证），
 *   与 Python 运行/环境检查用同一份 0.6 事实（用户故事 38）；
 * - **pyrightconfig.json / pyproject.toml `[tool.pyright]`**：pyright 语言服务**自己**
 *   会读工作区根的项目配置（真实 handshake 已验证：strict 模式、include 都生效）。
 *   本包只把它们当**事实**报告给 `inspect`，**不**把解析结果再塞进 `settingsFor` ——
 *   否则就是第二套配置解析，还会用客户端的值覆盖文件里的真实设置（pyright 的
 *   `python.analysis` 段优先级高于文件）。所以 `settingsFor` 只回答 pyright 从文件
 *   里读不到、只有宿主知道的东西：项目解释器/venv。
 * - `pyrightconfig.json` 与 `pyproject.toml` 同时存在时 pyright 用前者；`inspect`
 *   按同样口径报 `activeConfigPath`。
 *
 * ## 一个 root 一个进程
 *
 * `languageIds: ['python']`（`.py/.pyi` 都路由到同一个语言 id），核心按
 * （工作区根, 服务 id `python`）复用进程 —— 一个 root 只起一个 pyright。
 */
import { access, readFile, readdir, stat } from 'node:fs/promises'
import type {
  LanguageServiceArtifact,
  LanguageServiceArtifactFact,
  LanguageServiceEnv,
  LanguageServiceInspection,
  LanguageServiceSettings,
  LanguageServiceSourceRoot,
  LspResolveContext,
  LspServerSpec,
  PythonLanguageServiceAdapter,
} from '../contracts.js'
import {
  createSourceRootCollector,
  serverPackageRootOf,
  homeDir,
} from './support.js'
import type { DevtoolsLog } from '@zhangzhian/dsh-ide-shared/log'
import {
  MISSING_PYRIGHT_HINT,
  PYRIGHT_INSTALL_PLAN,
  PYTHON_SERVICE_ID,
  configuredInterpreterOf,
  discoverInterpreter,
  locateServer,
  missingInterpreterHint,
  packageRootCandidatesOf,
  projectConfigFactsOf,
  serverVersionOf,
  type InterpreterResolution,
  type InvalidVirtualEnvironment,
  type ProbeFs,
  type PyrightProjectFacts,
  type PythonInterpreter,
  type ServerLocation,
} from './locate.js'
import {
  BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS,
  BUILTIN_LANGUAGE_SERVICE_SETTINGS,
  type LanguageServiceArtifactMode,
  type LanguageServiceArtifactSettings,
  type LanguageServiceEffectiveSettings,
  type LanguageServiceSettingsPort,
} from './ports.js'

/** 服务宿主构造参数（getter 形式：插件重载后拿到新实例）。 */
export interface PythonLanguageServiceHostOptions {
  /** fs 探测面（缺省 = Node fs；单测注入内存 fs）。 */
  readonly fs?: (() => ProbeFs | undefined) | undefined
  /** 可选本地设置端口（不再读 v1 Cordis 服务；缺失 = 内置默认值）。 */
  readonly settings?: (() => LanguageServiceSettingsPort | undefined) | undefined
  /** 用户主目录（全局安装根相对它定位；单测注入）。 */
  readonly home?: (() => string) | undefined
  /** 平台（`win32` 决定候选名；单测注入）。 */
  readonly platform?: (() => string) | undefined
  /** 日志面（缺省 = 不输出）。 */
  readonly log?: DevtoolsLog | undefined
}

/**
 * 一次解析的完整事实（适配器内部 + 单测用）。
 *
 * 为什么不只返回 `LspServerSpec`：`inspect` 要"服务版本 + 来源 + 解释器 + 项目
 * 配置"；在 `resolveServer` 里算一次、`inspect` 里复用，避免两条路径各读一遍磁盘
 * （也很难保证两边口径一致）。
 */
export interface PythonResolution {
  /** 命中的 server 二进制；自动模式没装 / 手动模式没给时 undefined。 */
  readonly server?: ServerLocation
  /** 解释器/venv 解析结果（可能只有坏 venv 事实）。 */
  readonly interpreter: InterpreterResolution
  /** pyright 项目配置事实（pyrightconfig.json / pyproject.toml）。 */
  readonly project: PyrightProjectFacts
  /** 四字段生效设置（票 05 的端口；缺失时是 builtin 默认值）。 */
  readonly settings: LanguageServiceEffectiveSettings
  /** 服务本体的生效模式（`auto` = 托管目录；`manual` = 配置路径）。 */
  readonly serverMode: LanguageServiceArtifactMode
  /** 服务本体手动模式的生效路径（空串 = 未给出）。 */
  readonly serverConfiguredPath: string
  /** 解释器产物的生效模式（`auto` = discover；`manual` = 配置路径）。 */
  readonly interpreterMode: LanguageServiceArtifactMode
  /** 解释器手动模式的生效路径（空串 = 未给出）。 */
  readonly interpreterConfiguredPath: string
  /** 解释器产物的发现来源（`project` / `discovered` / `configured` / `missing`）。 */
  readonly interpreterSource: 'project' | 'discovered' | 'configured' | 'missing'
}

/**
 * Node fs 探测面（生产实现）。
 *
 * 所有失败都折成"不存在/读不到"：语言服务定位不该因为一个 EACCES/EISDIR 抛到
 * 管理器（那会被归类成 spawn-failed，把可读的"没装"变成吓人的"启动失败"）。
 *
 * @returns `ProbeFs` 的 Node 实现（只读）。
 */
export function nodeProbeFs(): ProbeFs {
  return {
    exists: async (path) => {
      try {
        await access(path)
        return true
      } catch {
        return false
      }
    },
    readText: async (path) => {
      try {
        return await readFile(path, 'utf8')
      } catch {
        return undefined
      }
    },
    stat: async (path) => {
      try {
        const info = await stat(path)
        return { type: info.isDirectory() ? 'directory' : 'file' }
      } catch {
        return undefined
      }
    },
    readDir: async (path) => {
      try {
        return await readdir(path)
      } catch {
        return []
      }
    },
  }
}

/** 缺省日志面（没注入 logger 时静默）。 */
const QUIET_LOG: DevtoolsLog = {
  info: () => undefined,
  warn: () => undefined,
  debug: () => undefined,
}

/** 父目录（POSIX/Windows 分隔符都归一）。 */
function parentDirectoryOf(path: string): string {
  const normalized = path.replaceAll('\\', '/')
  const slash = normalized.lastIndexOf('/')
  return slash <= 0 ? '' : normalized.slice(0, slash)
}

// ───────────────────────── 产物声明常量（票 07 / ADR-0032） ─────────────────────────

/** 服务本体的固定产物 id（契约冻结：`role: 'server'` 的 id 固定 `'server'`）。 */
const SERVER_ARTIFACT_ID = 'server'

/** 旧安装根的 reason（spec §3；与 Java / TS / Vue 用同一句话）。 */
const LEGACY_INSTALL_ROOT_REASON = 'legacy install root'

/** 解释器 runtime 的共享产物 id（跨语言唯一；同时是托管目录名 / 设置键中间段）。 */
const PYTHON_ARTIFACT_ID = 'python'

/** 产物名文案键（插件 8 语言字典：`languageService.python.artifact.<id>.label`）。 */
const SERVER_LABEL_KEY = 'languageService.python.artifact.server.label'
const PYTHON_LABEL_KEY = 'languageService.python.artifact.python.label'

/**
 * 服务本体要求的 Node 主版本。
 *
 * 出处：pyright 1.1.414 npm 包的 `package.json` → `engines.node = ">=14.0.0"`
 * （本次实现核对了实际安装的包）。
 *
 * **只作文档 / 提示**，不参与任何判断（spec §1：`minVersion` 不参与判断）。托管
 * Node 留作后续票，本期用宿主自带的 `process.execPath`。
 */
const PYRIGHT_MIN_NODE_VERSION = '14'

/** 一个产物生效设置的模式归一（脏值 / 旧宿主按内置 `auto` 降级）。 */
function artifactModeOf(settings: LanguageServiceArtifactSettings): LanguageServiceArtifactMode {
  return settings.mode.value === 'manual' ? 'manual' : 'auto'
}

/**
 * **Python 语言服务宿主**（pyright 适配器）。
 *
 * 一个插件实例一个宿主；它不做 I/O 调度（会话/进程在核心管理器里），只回答
 * "服务在哪、怎么起、怎么配、缺哪件产物"。
 */
export class PythonLanguageServiceHost {
  private readonly options: PythonLanguageServiceHostOptions
  private readonly log: DevtoolsLog
  /** 真实 fs 探测面只建一次（每次 resolveServer 都 new 一个没意义）。 */
  private probeFsValue: ProbeFs | undefined
  /** 适配器定义（懒建，只建一次：注册表按身份去重/注销）。 */
  private definitionValue: PythonLanguageServiceAdapter | undefined

  /**
   * @param options - fs/设置 getter、主目录、平台与日志。
   */
  constructor(options: PythonLanguageServiceHostOptions = {}) {
    this.options = options
    this.log = options.log ?? QUIET_LOG
  }

  // ───────────────────────── 适配器定义 ─────────────────────────

  /**
   * 包内语言服务适配器（v2 pyright provider 的事实来源）。
   *
   * @returns 适配器定义（id `python`）。
   */
  definition(): PythonLanguageServiceAdapter {
    if (this.definitionValue !== undefined) return this.definitionValue
    this.definitionValue = {
      id: PYTHON_SERVICE_ID,
      label: 'Python',
      // IDE 配置（票 03）：归 Python 域；节内 order = 20（spec「域与节的分配」）。
      domain: { id: 'python', order: 30, label: 'domain.python', description: 'domain.python.description' },
      owner: 'dsh-ide-lang-python',
      sectionOrder: 20,
      // 8 语言字典键前缀；设置页/状态页按它本地化（票 09 补文案，本包不硬编码句子）。
      statusLabelKey: 'languageService.python',
      logLabel: 'pyright',
      languageIds: ['python'],
      capabilities: [
        // 大部分位都有 **真实 pyright 1.1.414 握手证据**（initialize 的
        // serverCapabilities）；v2 端到端真实请求见 test/real-v2-pyright.test.mjs。
        'definition',
        'declaration',
        'typeDefinition',
        'references',
        // pyright 1.1.414 没有 implementationProvider；适配器声明后，核心在
        // 服务端有 definitionProvider 时按 definition 等价回退（能力位保持可用）。
        'implementation',
        'hover',
        'completion',
        'documentSymbols',
        'workspaceSymbols',
        // push 诊断：LSP 没有"声明支持 push"的握手位，但真实 pyright 会推
        // `textDocument/publishDiagnostics`（见真机 smoke 的 diagnostics 断言）。
        'diagnostics',
        // pyright 1.1.414 握手有 renameProvider，声明后走 languageServiceRename。
        'rename',
      ],
      resolveServer: (context) => this.resolveServer(context),
      inspect: (context) => this.inspect(context),
      sourceRoots: (context) => this.sourceRoots(context),
      settingsFor: (root, env) => this.settingsFor(root, env),
      // 票 07：产物声明取代旧 installPlan（一个清单，不是两个）——
      // server 的 auto.install 就是过去那份 pin 清单；解释器是 discover 产物。
      artifacts: [
        {
          id: SERVER_ARTIFACT_ID,
          role: 'server',
          // 核心英文消息 / 日志用；UI 用 labelKey（插件 8 语言字典）。
          label: 'pyright language server',
          labelKey: SERVER_LABEL_KEY,
          auto: { kind: 'managed', install: PYRIGHT_INSTALL_PLAN },
          minVersion: PYRIGHT_MIN_NODE_VERSION,
          inspect: (context) => this.serverArtifactFact(context),
        } satisfies LanguageServiceArtifact,
        {
          id: PYTHON_ARTIFACT_ID,
          role: 'runtime',
          label: 'Python interpreter',
          labelKey: PYTHON_LABEL_KEY,
          auto: {
            kind: 'discover',
            // 全仓唯一一条 discover（守卫会验证）：解释器必须跟项目的版本 / venv 走，
            // 无法托管——装到我们自己的目录里既不是项目的解释器，也不该替用户管理 Python。
            reason:
              'the interpreter must match the project Python version and virtual environment; ' +
              'it cannot be managed or installed by the host',
          },
          // 缺解释器不判失败：pyright 仍能启动，只是第三方库解析不出来（spec §5.3）。
          requiredForStartup: false,
          inspect: (context) => this.pythonArtifactFact(context),
        } satisfies LanguageServiceArtifact,
      ],
    }
    return this.definitionValue
  }

  // ───────────────────────── 适配器钩子 ─────────────────────────

  /**
   * 解析服务启动规格。
   *
   * 服务本体（票 07 / spec §5.1 / §5.2）：
   * - 自动模式只看全局安装根（托管新布局 + 只读旧布局），项目 / PATH 不是候选；
   * - 手动模式只认 `<serviceId>.server.path`（回退既有 `.path`），原样使用、不校验。
   *
   * 缺 pyright 时返回 undefined（核心按 `not-installed` 降级 / 走自动安装），**不**
   * produce 一个注定 spawn 失败的进程；解释器缺失**不**影响返回（只是不下发
   * `pythonPath`，pyright 照常启动）。
   *
   * @param context - 工作区根 + 已合并的工具链 env。
   * @returns 启动规格；server 缺失时 undefined。
   */
  async resolveServer(context: LspResolveContext): Promise<LspServerSpec | undefined> {
    const resolution = await this.resolution(context)
    if (resolution.server === undefined) {
      this.log.debug('python: language service unavailable: pyright-langserver was not found')
      return undefined
    }
    /*
     * argv 刻意只有 `--stdio`：
     * - 通用管理器只支持 stdio 传输（ADR-0023 第 1 条）；
     * - pyright-langserver 的其它传输（--node-ipc/--socket）不用；
     * - 日志级别没有等价 CLI 参数（trace 设置不映射，核心日志面统一收 stderr/窗口日志）。
     */
    const args = ['--stdio']
    const settings = this.workspaceSettingsOf(resolution)
    return {
      command: resolution.server.command,
      args,
      /*
       * spawn env：把**同一份合并工具链 env** 的 PATH / venv 变量交给 pyright。
       *
       * 为什么只这三项而不是整份 env：管理器已经把工作区 env 交给适配器，但
       * spawn 时只合并 `spec.env`（不整份替换进程环境）。pyright 可能自己 spawn
       * 解释器/查找 `python3` —— 给它同一份 PATH，才和运行/环境检查"同源"。
       */
      env: pythonSpawnEnvOf(context.env),
      initializationOptions: {
        /*
         * v1 诊断走 push（`publishDiagnostics`）：核心的固定客户端能力没有声明
         * `textDocument.diagnostic`，这里显式关掉 pull（pyright 的开关名，真实
         * 握手验证过该字段被读取；不传也不会开，但显式更清楚）。
         */
        disablePullDiagnostics: true,
      },
      // `settingsFor` 是主应答源；这里给一份静态兜底（握手前就要配置时用）。
      settings,
    }
  }

  /**
   * 外部只读文档的可信根（ADR-0028 许可清单的来源二）。
   *
   * 回答三种根：服务安装根（包根，typeshed 在它下面）、解释器前缀（stdlib）、
   * venv 根（项目第三方包）。全部来自 `resolveServer` / 解释器解析**同一份事实**，
   * 不另读一遍磁盘。
   *
   * @param context - 工作区根 + 合并后的工具链 env。
   * @returns 可信根（去重；缺失的根直接省略）。
   */
  async sourceRoots(context: LspResolveContext): Promise<readonly LanguageServiceSourceRoot[]> {
    const resolution = await this.resolution(context)
    const collector = createSourceRootCollector()
    const fs = this.fs()
    if (resolution.server !== undefined) {
      const packageRoot = await serverPackageRootOf(
        packageRootCandidatesOf(resolution.server.command),
        (path) => fs.exists(path),
      )
      if (packageRoot !== undefined) collector.add(packageRoot, 'server', 'pyright · typeshed')
    }
    const interpreter = resolution.interpreter.interpreter
    if (interpreter !== undefined) {
      if (interpreter.venvRoot !== undefined) {
        collector.add(interpreter.venvRoot, 'dependency', 'Python virtual environment')
      }
      // sys.prefix = `<bin>/..`：stdlib（`lib/pythonX.Y/os.py`）在它下面。
      collector.add(parentDirectoryOf(parentDirectoryOf(interpreter.path)), 'toolchain', 'Python interpreter')
    }
    return collector.roots()
  }

  /**
   * 可用性/版本/来源/解释器/项目配置检测（设置页「检测」、统一环境检查消费；
   * 不起进程）。
   *
   * @param context - 工作区根（设置页检测时为空串）+ env。
   * @returns 检测结果（不抛；缺失给可读 reason + 可操作的 hint）。
   */
  async inspect(context: LspResolveContext): Promise<LanguageServiceInspection> {
    const resolution = await this.resolution(context)
    const serverFact = await this.serverFactOf(resolution)
    if (!serverFact.available) {
      return {
        available: false,
        reason:
          serverFact.reason ??
          'pyright-langserver is not available (auto mode only uses the managed install in the ' +
            'global language-servers directory; switch the server artifact to manual to use a path)',
        hint: MISSING_PYRIGHT_HINT,
      }
    }
    const { interpreter, project } = resolution
    const facts = [
      interpreterFactOf(interpreter, context.root, resolution.interpreterSource),
      invalidVenvFactOf(interpreter.invalidVenv),
      projectFactOf(project),
    ].filter((part): part is string => part !== undefined)
    return {
      available: true,
      ...(serverFact.version === undefined ? {} : { version: serverFact.version }),
      // `source` 是"当前生效来源"的机制名（设置页/检查显示用）。
      source: resolution.serverMode === 'manual' ? 'configured' : 'global',
      hint: facts.join('; '),
    }
  }

  // ───────────────────────── 产物 inspect（票 07） ─────────────────────────

  /**
   * `server` 产物的事实（纯探测；不抛）。
   *
   * - 自动：只认全局安装根（托管 / 旧安装根只读）→ `managed`；没有 → `missing`。
   * - 手动：只认配置路径 → `configured`（不校验存在 / 版本；路径不像 pyright 时
   *   报 `missing` + 可读原因，交给用户改回自动或填对路径）。
   *
   * @param context - 工作区根 + 合并 env。
   * @returns 产物事实。
   */
  private async serverArtifactFact(context: LspResolveContext): Promise<LanguageServiceArtifactFact> {
    return this.serverFactOf(await this.resolution(context))
  }

  /**
   * `python` runtime 产物的事实（discover；纯探测；不抛）。
   *
   * - 手动：用户路径原样 → `configured`（不校验）；空路径 → `missing`。
   * - 自动：项目 `.venv` → `project`；`VIRTUAL_ENV`/`CONDA_PREFIX`/`PATH` →
   *   `discovered`；都没有 → `missing`（原因写明**不阻断启动**）。
   *
   * @param context - 工作区根 + 合并 env。
   * @returns 产物事实。
   */
  private async pythonArtifactFact(context: LspResolveContext): Promise<LanguageServiceArtifactFact> {
    return this.pythonFactOf(await this.resolution(context))
  }

  /**
   * 一次解析事实 → `server` 产物事实。
   *
   * @param resolution - 一次解析的事实。
   * @returns 产物事实。
   */
  private async serverFactOf(resolution: PythonResolution): Promise<LanguageServiceArtifactFact> {
    const fs = this.fs()
    if (resolution.serverMode === 'manual') {
      const configured = resolution.serverConfiguredPath.trim()
      if (configured === '') {
        return {
          available: false,
          source: 'missing',
          reason:
            'no pyright-langserver path is configured for the server artifact in manual mode; ' +
            'set the path or switch the server artifact back to auto',
        }
      }
      if (resolution.server === undefined) {
        /*
         * 手动模式的**窄例外**（spec §5.2 / ADR-0032 §2）：`python.path` 这个旧键被
         * 工具链当解释器用，也会被 server 行回退读到 —— 解释器形状的路径不能当服务
         * 命令 spawn，属于"拼不出启动命令"的结构解析，不是版本 / 门槛校验。保留拒绝，
         * 但消息带用户填的路径并说清原因。
         */
        return {
          available: false,
          source: 'missing',
          reason:
            `cannot construct a pyright launch command from the configured path "${configured}": ` +
            'it looks like a Python interpreter (that is the toolchain `python.path` field, not a ' +
            'language server executable); set the server path to pyright-langserver or switch the ' +
            'server artifact back to auto',
        }
      }
      const version = await serverVersionOf(resolution.server.command, fs)
      return {
        available: true,
        path: resolution.server.command,
        ...(version === undefined ? {} : { version }),
        source: 'configured',
      }
    }
    if (resolution.server === undefined) {
      return {
        available: false,
        source: 'missing',
        reason:
          'pyright-langserver is not installed or could not be found in the global ' +
          'language-servers directory (auto mode only uses the managed install; the host ' +
          'installs the pinned pyright when auto-install is allowed)',
      }
    }
    const version = await serverVersionOf(resolution.server.command, fs)
    return {
      available: true,
      path: resolution.server.command,
      ...(version === undefined ? {} : { version }),
      source: 'managed',
      // 旧安装根（language-services/）也是 managed，但要让用户知道"这是老位置、
      // 不会迁移"（spec §3：附 reason「legacy install root」，与 Java/TS/Vue 同形）。
      ...(resolution.server.legacyRoot === true ? { reason: LEGACY_INSTALL_ROOT_REASON } : {}),
    }
  }

  /**
   * 一次解析事实 → `python` 产物事实。
   *
   * @param resolution - 一次解析的事实。
   * @returns 产物事实。
   */
  private pythonFactOf(resolution: PythonResolution): LanguageServiceArtifactFact {
    const found = resolution.interpreter.interpreter
    if (resolution.interpreterMode === 'manual') {
      const configured = resolution.interpreterConfiguredPath.trim()
      if (configured === '') {
        return {
          available: false,
          source: 'missing',
          reason:
            'no Python interpreter path is configured for the python artifact in manual mode; ' +
            'set the path or switch the python artifact back to auto discovery',
        }
      }
      return { available: true, path: found?.path ?? configured, source: 'configured' }
    }
    if (found === undefined) {
      return {
        available: false,
        source: 'missing',
        reason:
          'no Python interpreter was discovered (checked the project .venv, ' +
          'VIRTUAL_ENV/CONDA_PREFIX and PATH); this does not block startup — pyright will start ' +
          'without library resolution',
      }
    }
    return {
      available: true,
      path: found.path,
      source: resolution.interpreterSource === 'project' ? 'project' : 'discovered',
    }
  }

  /**
   * `workspace/configuration` 的应答（按 section 取值由核心负责）。
   *
   * pyright 语言服务会按顺序请求 `python` 与 `pyright` 两个 section（真实握手
   * 证据）。本包只回答 **`python` 段里的解释器/venv**：
   *
   * - `pythonPath`：0.6 同源解析出的解释器（第三方库/类型解析靠它）；
   * - `venvPath`：检测到的 venv 的父目录（pyright 的 venv 语义是
   *   `venvPath` + `venv` 名称；语言服务设置通道只支持 venvPath，所以这里只报事实，
   *   不伪造 `venv` 名称）。
   *
   * **不**回答 `python.analysis.*` / `pyright.*`：pyright 会自己读工作区根的
   * `pyrightconfig.json` / `pyproject.toml [tool.pyright]`，客户端配置优先级更高，
   * 重复喂会把文件里用户真正写的设置覆盖掉（见文件头边界）。
   *
   * @param root - 工作区根。
   * @param env - 与 spawn 同一份环境（核心已合并工具链 env）。
   * @returns 配置对象（section → 值）。
   */
  async settingsFor(root: string, env: LanguageServiceEnv): Promise<LanguageServiceSettings> {
    const resolution = await this.resolution({ root, env })
    return this.workspaceSettingsOf(resolution)
  }

  // ───────────────────────── 内部：事实与映射 ─────────────────────────

  /**
   * 一次解析的完整事实（server / 解释器 / 项目配置 / 生效设置）。
   *
   * @param context - 工作区根 + env。
   * @returns 事实（各字段可缺失）。
   */
  async resolution(context: LspResolveContext): Promise<PythonResolution> {
    const root = context.root.trim()
    const fs = this.fs()
    const platform = this.platform()
    const settings = await this.effectiveSettings(root)
    const project = await projectConfigFactsOf(root, platform, fs)
    const serverSettings = await this.artifactSettingsOf(root, SERVER_ARTIFACT_ID)
    const interpreterSettings = await this.artifactSettingsOf(root, PYTHON_ARTIFACT_ID)
    const serverMode = artifactModeOf(serverSettings)
    const interpreterMode = artifactModeOf(interpreterSettings)
    /*
     * 解释器（spec §5.3）：
     * - 手动：用户路径原样使用（不校验、不回退自动）；
     * - 自动：项目 .venv → VIRTUAL_ENV/CONDA_PREFIX → PATH（discover，唯一读环境的产物）。
     */
    let interpreter: InterpreterResolution
    let interpreterSource: PythonResolution['interpreterSource']
    if (interpreterMode === 'manual') {
      const configured = configuredInterpreterOf(interpreterSettings.path.value, platform)
      interpreter = configured === undefined ? {} : { interpreter: configured }
      interpreterSource = configured === undefined ? 'missing' : 'configured'
    } else {
      const discovered = await discoverInterpreter({
        root,
        env: context.env,
        platform,
        fs,
        project,
      })
      interpreter = {
        ...(discovered.interpreter === undefined ? {} : { interpreter: discovered.interpreter }),
        ...(discovered.invalidVenv === undefined ? {} : { invalidVenv: discovered.invalidVenv }),
      }
      interpreterSource = discovered.source
    }
    const server = await locateServer({
      mode: serverMode,
      home: this.home(),
      platform,
      configuredPath: serverSettings.path.value,
      fs,
    })
    return {
      ...(server === undefined ? {} : { server }),
      interpreter,
      project,
      settings,
      serverMode,
      serverConfiguredPath: serverSettings.path.value,
      interpreterMode,
      interpreterConfiguredPath: interpreterSettings.path.value,
      interpreterSource,
    }
  }

  /** 当前 fs 探测面（缺省建 Node fs 实现；只建一次）。 */
  private fs(): ProbeFs {
    const injected = this.options.fs?.()
    if (injected !== undefined) return injected
    this.probeFsValue ??= nodeProbeFs()
    return this.probeFsValue
  }

  /** 用户主目录（可注入；设置页检测时也用它找全局安装根）。 */
  private home(): string {
    return this.options.home?.() ?? homeDir()
  }

  /** 平台（可注入；决定 `.cmd`/`Scripts` 候选）。 */
  private platform(): string {
    return this.options.platform?.() ?? process.platform
  }

  /**
   * 读 `<serviceId>.<field>` 的生效设置（票 05 的端口；缺失/失败 = 内置默认值）。
   *
   * @param root - 工作区根（空串 = 没有工作区作用域）。
   * @returns 四字段生效值。
   */
  async effectiveSettings(root: string): Promise<LanguageServiceEffectiveSettings> {
    const port = this.options.settings?.()
    if (port === undefined) return BUILTIN_LANGUAGE_SERVICE_SETTINGS
    try {
      return await port.effective(PYTHON_SERVICE_ID, root)
    } catch (cause) {
      this.log.warn(
        'python: reading the language service settings failed, using builtin defaults: ' +
          (cause instanceof Error ? cause.message : String(cause)),
      )
      return BUILTIN_LANGUAGE_SERVICE_SETTINGS
    }
  }

  /**
   * 读一件产物的生效设置（`mode` + 手动 `path`；票 03 的端口）。
   *
   * 缺失端口 / 旧宿主没有 `artifact()` / 读取失败 → 内置默认值（自动 + 空路径）。
   * 绝不因为设置读坏把产物误判成手动。
   *
   * @param root - 工作区根（空串 = 没有工作区作用域）。
   * @param artifactId - 产物 id（`'server'` / `'python'`）。
   * @returns 产物生效设置。
   */
  private async artifactSettingsOf(
    root: string,
    artifactId: string,
  ): Promise<LanguageServiceArtifactSettings> {
    const port = this.options.settings?.()
    const read = port?.artifact
    if (port === undefined || read === undefined) return BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS
    try {
      return await read.call(port, PYTHON_SERVICE_ID, root, artifactId)
    } catch (cause) {
      this.log.warn(
        'python: reading the language service artifact settings failed, using builtin defaults: ' +
          (cause instanceof Error ? cause.message : String(cause)),
      )
      return BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS
    }
  }

  /**
   * `workspace/configuration` / `spec.settings` 共用的 `python` 段。
   *
   * @param resolution - 一次解析的事实。
   * @returns pyright 配置对象（形状见 pyright 的 `getSettings()`）。
   */
  private workspaceSettingsOf(resolution: PythonResolution): LanguageServiceSettings {
    const interpreter = resolution.interpreter.interpreter
    if (interpreter === undefined) return { python: {} }
    const venvRoot = interpreter.venvRoot
    const venvPath = venvRoot === undefined ? undefined : parentDirectoryOf(venvRoot)
    return {
      python: {
        pythonPath: interpreter.path,
        ...(venvPath === undefined || venvPath === '' ? {} : { venvPath }),
      },
    }
  }
}

/**
 * 解释器事实 → 一句可读 hint（inspect 用）。
 *
 * @param interpreter - 解析结果。
 * @param root - 工作区根（没有解释器时用于文案）。
 * @returns 可读句子或 undefined。
 */
export function interpreterFactOf(
  interpreter: InterpreterResolution,
  root: string,
  source?: PythonResolution['interpreterSource'],
): string | undefined {
  const found: PythonInterpreter | undefined = interpreter.interpreter
  if (found === undefined) return missingInterpreterHint(root)
  const venv = found.venvRoot === undefined ? '' : ` (virtual environment: ${found.venvRoot})`
  const from =
    source === 'project'
      ? 'the project .venv'
      : source === 'configured'
        ? 'the configured python.python.path setting'
        : found.source === 'virtualenv'
          ? 'the workspace virtual environment'
          : 'PATH'
  return `Python interpreter: ${found.path}${venv} [from ${from}]`
}

/**
 * 坏 venv 事实 → 一句可读原因/动作（inspect 用）。
 *
 * @param invalid - 坏 venv 事实。
 * @returns 可读句子或 undefined。
 */
export function invalidVenvFactOf(invalid: InvalidVirtualEnvironment | undefined): string | undefined {
  if (invalid === undefined) return undefined
  return (
    `${invalid.reason}; fix or unset ${invalid.variable} (or switch the project interpreter to a valid ` +
    'python.path/python.venv), then the language service will pick it up on the next restart'
  )
}

/**
 * pyright 项目配置事实 → 一句可读 hint（inspect 用）。
 *
 * @param project - 项目配置事实。
 * @returns 可读句子或 undefined。
 */
export function projectFactOf(project: PyrightProjectFacts): string | undefined {
  if (project.activeConfigPath === undefined) {
    return (
      'no pyrightconfig.json or pyproject.toml [tool.pyright] was found in the workspace root; ' +
      'pyright will use its default analysis settings'
    )
  }
  const facts = project.activeConfigKind === 'pyrightconfig' ? project.pyrightConfig : project.pyproject
  const details: string[] = []
  if (facts?.typeCheckingMode !== undefined) details.push(`typeCheckingMode=${facts.typeCheckingMode}`)
  if (facts?.includeCount !== undefined) details.push(`include entries=${String(facts.includeCount)}`)
  if (facts?.venvPath !== undefined) details.push(`venvPath=${facts.venvPath}`)
  if (facts?.venv !== undefined) details.push(`venv=${facts.venv}`)
  const suffix = details.length === 0 ? '' : ` (${details.join(', ')})`
  return `project config: ${project.activeConfigPath}${suffix}`
}

/**
 * 从合并工具链 env 提取要交给 pyright 子进程的最小增量环境。
 *
 * @param env - 核心合好的工具链 env。
 * @returns 只含非空 PATH/VIRTUAL_ENV/CONDA_PREFIX 的对象。
 */
export function pythonSpawnEnvOf(
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {}
  const path = env['PATH'] ?? env['Path']
  if (path !== undefined && path !== '') out.PATH = path
  for (const name of ['VIRTUAL_ENV', 'CONDA_PREFIX'] as const) {
    const value = (env[name] ?? '').trim()
    if (value !== '') out[name] = value
  }
  return out
}
