/**
 * **TypeScript / JavaScript 语言服务宿主**（票 06 / ADR-0032）：ADR-0023 的
 * `TypeScriptLanguageServiceAdapter` 实现（适配器）。
 *
 * ## 一个定义，两个语言 id
 *
 * `languageIds: ['javascript', 'typescript']`：核心管理器按
 * （工作区根, 服务 id `typescript`）复用进程 —— 一个 root 只起**一个**
 * `typescript-language-server`，JS 与 TS 文件共享同一个 tsserver 会话（spec 的
 * 显式要求）。语言 id 与扩展名所有权在 `capabilities.ts` 的 `LanguageRegistration`
 * 里声明，本文件不重复扩展名。
 *
 * ## 两件产物（ADR-0032）
 *
 * | 产物 | role | 自动模式来源 | 手动模式来源 |
 * |---|---|---|---|
 * | `server`（typescript-language-server `6.1.0`） | server | 托管 `language-servers/` 新根 / 旧安装根 | `typescript.server.path`（旧 `.path` 兜底） |
 * | `typescript`（共享运行环境，`typescript@5.9.3`） | runtime | **项目自带优先**（`<root>/node_modules/typescript`，source `project`）→ 托管 `runtimes/typescript/<pin>/`（source `managed`） | `typescript.typescript.path`（三种写法、零校验） |
 *
 * 服务本体**不享受**「项目内容例外」：自动模式不读项目 `node_modules` / `PATH` /
 * 全局前缀（spec §5.1 —— 跑项目里的服务 = 执行项目内容）。运行环境享受例外
 * （spec §5.4：项目自带 TypeScript 是项目事实，任何机器结论相同，且不触发托管下载）。
 *
 * ## 这一层负责什么
 *
 * | 钩子 | 回答 |
 * |---|---|
 * | `resolveServer` | 用哪个二进制、哪些 argv、`initialize` 的 `initializationOptions`（含 `tsserver.path`） |
 * | `inspect` | 服务级聚合可用性/版本/来源（内部读两件产物的事实） |
 * | `artifacts` | 两件产物的声明 + `inspect`（配置页/自动执行器共用；纯探测） |
 * | `settingsFor` | `workspace/configuration` 的应答（项目 tsconfig 事实、TLS 偏好、诊断开关） |
 * | `capabilities` | 固定 11 位全覆盖（含 rename：tsserver 的 `textDocument/rename`） |
 *
 * ## 与票 07 的边界
 *
 * 本文件不做 `.ts` 运行 / 完整项目模型：只读工作区根有没有
 * `tsconfig.json` / `jsconfig.json` 并如实报告。monorepo / project references /
 * 每文件最近的 tsconfig 由票 07 扩展（tsserver 自己按文件发现，适配器无需指路）。
 */
import { access, readFile, readdir, stat } from 'node:fs/promises'
import type {
  LanguageServiceArtifactFact,
  TypeScriptLanguageServiceAdapter,
  LanguageServiceEnv,
  LanguageServiceInspection,
  LanguageServiceSettings,
  LanguageServiceSourceRoot,
  LspResolveContext,
  LspServerSpec,
} from './types.js'
import { createSourceRootCollector, serverPackageRootOf } from './types.js'
import { homeDir } from './locate-shared.js'
import type { DevtoolsLog } from '@zhangzhian/dsh-ide-shared/log'
import {
  MISSING_SERVER_HINT,
  MISSING_SERVER_REASON,
  MISSING_TYPESCRIPT_HINT,
  MISSING_TYPESCRIPT_REASON,
  NO_PROJECT_CONFIG_HINT,
  TYPESCRIPT_INSTALL_PLAN,
  TYPESCRIPT_RUNTIME_ID,
  TYPESCRIPT_RUNTIME_INSTALL_PLAN,
  TYPESCRIPT_SERVICE_ID,
  TYPESCRIPT_STATUS_LABEL_KEY,
  locateConfiguredTypeScriptSdk,
  locateManagedServer,
  locateManualServer,
  locateTypeScriptSdk,
  logLevelOfTrace,
  managedTypeScriptSdkRootOf,
  packageRootCandidatesOf,
  projectConfigFactsOf,
  serverSourceLabel,
  typeScriptSourceLabel,
  type ProjectConfigFacts,
  type ProbeFs,
  type ServerLocation,
  type TypeScriptLocation,
} from './locate.js'
import type {
  LanguageServiceArtifactSettings,
  LanguageServiceEffectiveSettings,
  LanguageServiceSettingsPort,
} from './ports.js'
import {
  BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS,
  BUILTIN_LANGUAGE_SERVICE_SETTINGS,
} from './ports.js'

/** 服务本体产物的固定 id（ADR-0032：恰好一件、id `'server'`）。 */
export const SERVER_ARTIFACT_ID = 'server'

/** 服务宿主构造参数（getter 形式：插件重载后拿到新实例）。 */
export interface TypeScriptLanguageServiceHostOptions {
  /** fs 探测面（缺省 = Node fs；单测注入内存 fs）。 */
  readonly fs?: (() => ProbeFs | undefined) | undefined
  /** 宿主注入的设置端口（可选；缺失 = 内置默认值）。 */
  readonly settings?: (() => LanguageServiceSettingsPort | undefined) | undefined
  /** 用户主目录（全局安装根相对它定位；单测注入）。 */
  readonly home?: (() => string) | undefined
  /** 平台（`win32` 决定 `.cmd` 候选；单测注入）。 */
  readonly platform?: (() => string) | undefined
  /** 日志面（缺省 = 不输出）。 */
  readonly log?: DevtoolsLog | undefined
}

/** 两件产物的生效设置（模式 + 手动路径；旧宿主/读失败 = builtin 默认）。 */
export interface TypeScriptArtifactSettings {
  readonly server: LanguageServiceArtifactSettings
  readonly typescript: LanguageServiceArtifactSettings
}

/**
 * 一次解析的完整事实（适配器内部 + 单测用）。
 *
 * 为什么不只返回 `LspServerSpec`：`inspect` 要"服务版本 + TypeScript 版本 + 来源 +
 * 项目配置"；把这些事实在 `resolveServer` 里算一次、`inspect` 里复用，避免两条路径
 * 各读一遍磁盘（也很难保证两边口径一致）。
 */
export interface TypeScriptResolution {
  /** 命中的 server（自动 = 托管/旧根；手动 = 配置路径）；没装时 undefined。 */
  readonly server?: ServerLocation
  /** 命中的 TypeScript SDK（自动 = 项目优先/托管；手动 = 配置路径）；没有时 undefined。 */
  readonly typescript?: TypeScriptLocation
  /** 工作区根的 tsconfig / jsconfig 事实。 */
  readonly project: ProjectConfigFacts
  /** 四字段生效设置（票 05 的端口；缺失时是 builtin 默认值）。 */
  readonly settings: LanguageServiceEffectiveSettings
  /** 两件产物的生效设置（自动/手动 + 路径）。 */
  readonly artifacts: TypeScriptArtifactSettings
}

/**
 * Node fs 探测面（生产实现）。
 *
 * 所有失败都折成"不存在/读不到"：语言服务定位不该因为一个 EACCES/EISDIR 抛到
 * 管理器（那会被归类成 spawn-failed，把可读的"没装"变成吓人的"启动失败"）。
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

/** 手动模式没填路径时的可读原因（不校验路径本身，只如实说缺什么）。 */
const MISSING_CONFIGURED_SERVER_REASON =
  'the server row is set to manual, but no typescript.server.path is configured'

/** 手动模式没填 TypeScript SDK 路径时的可读原因。 */
const MISSING_CONFIGURED_TYPESCRIPT_REASON =
  'the TypeScript runtime row is set to manual, but no typescript.typescript.path is configured'

/** 旧安装根的来源说明（spec §3：识别为 managed，附 reason，不迁移不删除）。 */
const LEGACY_INSTALL_ROOT_REASON = 'legacy install root'

/**
 * **TypeScript/JavaScript 语言服务宿主**（适配器）。
 *
 * 一个插件实例一个宿主；它不做 I/O 调度（会话/进程在核心管理器里），只回答
 * "服务在哪、怎么起、怎么配"。
 */
export class TypeScriptLanguageServiceHost {
  private readonly options: TypeScriptLanguageServiceHostOptions
  private readonly log: DevtoolsLog
  /** 真实 fs 探测面只建一次（每次 resolveServer 都 new 一个没意义）。 */
  private probeFsValue: ProbeFs | undefined
  /** 适配器定义（懒建，只建一次：注册表按身份去重/注销）。 */
  private definitionValue: TypeScriptLanguageServiceAdapter | undefined

  /**
   * @param options - fs/设置 getter、主目录、平台与日志。
   */
  constructor(options: TypeScriptLanguageServiceHostOptions = {}) {
    this.options = options
    this.log = options.log ?? QUIET_LOG
  }

  // ───────────────────────── 适配器定义 ─────────────────────────

  /**
   * `TypeScriptLanguageServiceAdapter`（`LanguageRegistration.service` 的唯一来源）。
   *
   * @returns ADR-0023 的适配器定义（id `typescript`，服务 `javascript` + `typescript`）。
   */
  definition(): TypeScriptLanguageServiceAdapter {
    if (this.definitionValue !== undefined) return this.definitionValue
    this.definitionValue = {
      id: TYPESCRIPT_SERVICE_ID,
      label: 'TypeScript',
      // IDE 配置（票 03）：归 TypeScript / JavaScript 域；节内 order = 20。
      domain: { id: 'typescript', order: 20, label: 'domain.typescript', description: 'domain.typescript.description' },
      owner: 'dsh-ide-lang-typescript',
      sectionOrder: 20,
      // 8 语言字典键前缀；设置页/状态页按它本地化（客户端字典在 client/locale）。
      statusLabelKey: TYPESCRIPT_STATUS_LABEL_KEY,
      logLabel: 'tsserver',
      languageIds: ['javascript', 'typescript'],
      capabilities: [
        'definition',
        'declaration',
        'typeDefinition',
        'references',
        'implementation',
        'hover',
        'completion',
        'documentSymbols',
        'workspaceSymbols',
        'diagnostics',
        'rename',
      ],
      resolveServer: (context) => this.resolveServer(context),
      inspect: (context) => this.inspect(context),
      sourceRoots: (context) => this.sourceRoots(context),
      settingsFor: (root, env) => this.settingsFor(root, env),
      artifacts: [
        {
          id: SERVER_ARTIFACT_ID,
          role: 'server',
          label: 'typescript-language-server',
          labelKey: `${TYPESCRIPT_STATUS_LABEL_KEY}.artifact.${SERVER_ARTIFACT_ID}.label`,
          auto: { kind: 'managed', install: TYPESCRIPT_INSTALL_PLAN },
          inspect: (context) => this.inspectServerArtifact(context),
        },
        {
          id: TYPESCRIPT_RUNTIME_ID,
          role: 'runtime',
          label: 'TypeScript SDK',
          labelKey: `${TYPESCRIPT_STATUS_LABEL_KEY}.artifact.${TYPESCRIPT_RUNTIME_ID}.label`,
          auto: { kind: 'managed', install: TYPESCRIPT_RUNTIME_INSTALL_PLAN },
          inspect: (context) => this.inspectTypeScriptArtifact(context),
        },
      ],
    }
    return this.definitionValue
  }

  // ───────────────────────── 适配器钩子 ─────────────────────────

  /**
   * 解析服务启动规格。
   *
   * 两件产物都到位才能起：server（自动 = 托管/旧根；手动 = 配置路径）
   * + TypeScript SDK（自动 = 项目优先/托管；手动 = 配置路径）。缺任何一件返回
   * undefined（核心按 `not-installed` 降级，**不** spawn 一个注定失败的进程）。
   *
   * @param context - 工作区根 + 已合并的工具链 env。
   * @returns 启动规格；不可用时 undefined。
   */
  async resolveServer(context: LspResolveContext): Promise<LspServerSpec | undefined> {
    const resolution = await this.resolution(context)
    if (resolution.server === undefined) {
      this.log.debug(
        resolution.artifacts.server.mode.value === 'manual'
          ? `typescript: language service unavailable: ${MISSING_CONFIGURED_SERVER_REASON}`
          : `typescript: language service unavailable: ${MISSING_SERVER_REASON}`,
      )
      return undefined
    }
    if (resolution.typescript === undefined) {
      this.log.debug(
        resolution.artifacts.typescript.mode.value === 'manual'
          ? `typescript: language service unavailable: ${MISSING_CONFIGURED_TYPESCRIPT_REASON}`
          : `typescript: language service unavailable: ${MISSING_TYPESCRIPT_REASON}`,
      )
      return undefined
    }
    const trace = resolution.settings.trace.value
    /*
     * argv 刻意只有固定两项 + 日志级别：
     * - `--stdio` 是通用管理器 spawn 的唯一传输方式（ADR-0023 第 1 条）；
     * - `--log-level 2/3/4` 把票 05 的 trace 设置映射到 tls 自己的日志级别
     *   （off=2 默认，messages=3，verbose=4）。**不**加 `--tsserver-path`
     *   （tls 6 已移除该参数；版本 pin 走 initializationOptions.tsserver.path）。
     */
    const args = ['--stdio', '--log-level', String(logLevelOfTrace(trace))]
    const settings = this.workspaceSettingsOf(resolution)
    return {
      command: resolution.server.command,
      args,
      initializationOptions: {
        hostInfo: 'dsh-ide-lang-typescript',
        // 不从网络自动下载 @types 包（语言服务只读工作区；离线/不可信仓库更安全）。
        disableAutomaticTypingAcquisition: true,
        tsserver: { path: this.nativePathOf(resolution.typescript.tsserverPath) },
        preferences: {
          includeCompletionsForModuleExports: true,
          includeCompletionsForImportStatements: true,
        },
      },
      // `settingsFor` 是主应答源；这里给一份静态兜底（服务握手前就要配置时用）。
      settings,
    }
  }

  /**
   * 可用性/版本/来源检测（设置页「检测」、统一环境检查消费；不起进程）。
   *
   * 内部读两件产物的事实并聚合：服务级 `available` = 两件都可用（缺任何一件都起
   * 不来）；`reason` 说清缺哪件、为什么读不到。
   *
   * @param context - 工作区根（设置页检测时为空串）+ env。
   * @returns 检测结果（不抛；缺失给可读 reason + 可操作的 hint）。
   */
  async inspect(context: LspResolveContext): Promise<LanguageServiceInspection> {
    const resolution = await this.resolution(context)
    const { server, typescript } = resolution
    if (server === undefined) {
      return {
        available: false,
        reason:
          resolution.artifacts.server.mode.value === 'manual'
            ? MISSING_CONFIGURED_SERVER_REASON
            : MISSING_SERVER_REASON,
        hint: MISSING_SERVER_HINT,
      }
    }
    const serverVersion = server.version
    if (typescript === undefined) {
      return {
        available: false,
        ...(serverVersion === undefined ? {} : { version: serverVersion }),
        source: server.source,
        reason:
          resolution.artifacts.typescript.mode.value === 'manual'
            ? MISSING_CONFIGURED_TYPESCRIPT_REASON
            : MISSING_TYPESCRIPT_REASON,
        hint: MISSING_TYPESCRIPT_HINT,
      }
    }
    const tsFacts =
      `TypeScript ${typescript.version ?? 'unknown version'} will be used ` +
      `(source: ${typeScriptSourceLabel(typescript.source)}); server from ${serverSourceLabel(server)}`
    const configFacts = projectConfigHintOf(resolution.project)
    return {
      available: true,
      ...(serverVersion === undefined ? {} : { version: serverVersion }),
      // `source` 是"当前生效来源"的机制名（设置页/检查显示用）。
      source: server.source,
      hint: `${tsFacts}; ${configFacts}`,
    }
  }

  /**
   * 外部只读文档的可信根（ADR-0028 许可清单的来源二）。
   *
   * 回答 TypeScript SDK 包根（`lib.*.d.ts` 就在里面）与服务安装根。工作区里的
   * 项目版 TypeScript 本来就在区内，不需要在这里报。
   *
   * @param context - 工作区根 + 合并后的工具链 env。
   * @returns 可信根（去重；缺失的根直接省略）。
   */
  async sourceRoots(context: LspResolveContext): Promise<readonly LanguageServiceSourceRoot[]> {
    const resolution = await this.resolution(context)
    const collector = createSourceRootCollector()
    const fs = this.fs()
    if (resolution.typescript !== undefined) {
      collector.add(resolution.typescript.packageRoot, 'server', 'TypeScript')
    }
    if (resolution.server !== undefined) {
      const packageRoot = await serverPackageRootOf(
        packageRootCandidatesOf(resolution.server.command),
        (path) => fs.exists(path),
      )
      if (packageRoot !== undefined) collector.add(packageRoot, 'server', 'typescript-language-server')
    }
    return collector.roots()
  }

  /**
   * `workspace/configuration` 的应答（按 section 取值由核心负责）。
   *
   * v1 只给 TLS 需要的 `typescript` 段：项目配置事实（tsconfig/jsconfig 路径）、
   * tsserver 路径与版本、TLS 偏好、诊断开关。**不**提供 `formattingOptions` ——
   * 客户端能力里没有声明 formatting，TLS 不会发格式化请求（"格式化禁用"）。
   *
   * @param root - 工作区根。
   * @param env - 与 spawn 同一份环境（本钩子不用，保留签名一致性）。
   * @returns 配置对象。
   */
  async settingsFor(root: string, env: LanguageServiceEnv): Promise<LanguageServiceSettings> {
    void env
    const resolution = await this.resolution({ root, env })
    return this.workspaceSettingsOf(resolution)
  }

  // ───────────────────────── 产物探测（配置页与自动执行器共用） ─────────────────────────

  /**
   * 服务本体产物的状态事实（纯探测；不起进程、不联网、不写盘）。
   *
   * 自动模式：只认托管新根 / 旧安装根（命中的旧根附 reason）。手动模式：配置路径
   * 原样使用（**不校验**存在性/版本，空路径 = 未填写）。
   *
   * @param context - 工作区根 + env（env 不参与探测）。
   * @returns 产物事实。
   */
  private async inspectServerArtifact(context: LspResolveContext): Promise<LanguageServiceArtifactFact> {
    const artifacts = await this.artifactSettings(context.root.trim())
    const located = await this.serverLocationOf(artifacts)
    if (located === undefined) {
      return {
        available: false,
        source: 'missing',
        reason:
          artifacts.server.mode.value === 'manual'
            ? MISSING_CONFIGURED_SERVER_REASON
            : MISSING_SERVER_REASON,
      }
    }
    return {
      available: true,
      path: located.command,
      source: located.source,
      ...(located.version === undefined ? {} : { version: located.version }),
      ...(located.legacyRoot === true ? { reason: LEGACY_INSTALL_ROOT_REASON } : {}),
    }
  }

  /**
   * TypeScript SDK 运行环境产物的状态事实（纯探测）。
   *
   * 自动模式：项目自带优先（source `project`）→ 托管 `runtimes/typescript/<pin>/`
   * （source `managed`）→ missing。手动模式：配置路径三种写法归一后原样使用
   * （source `configured`，**零校验**）。
   *
   * @param context - 工作区根 + env（env 不参与探测）。
   * @returns 产物事实（`path` = 实际交给 tls 的 `lib/tsserver.js` 绝对路径）。
   */
  private async inspectTypeScriptArtifact(
    context: LspResolveContext,
  ): Promise<LanguageServiceArtifactFact> {
    const root = context.root.trim()
    const artifacts = await this.artifactSettings(root)
    const located = await this.typeScriptLocationOf(root, artifacts)
    if (located === undefined) {
      return {
        available: false,
        source: 'missing',
        reason:
          artifacts.typescript.mode.value === 'manual'
            ? MISSING_CONFIGURED_TYPESCRIPT_REASON
            : missingManagedTypeScriptReasonOf(root, this.home()),
      }
    }
    return {
      available: true,
      path: located.tsserverPath,
      source: located.source,
      ...(located.version === undefined ? {} : { version: located.version }),
    }
  }

  // ───────────────────────── 内部：事实与映射 ─────────────────────────

  /**
   * 一次解析的完整事实（server / TypeScript / 项目配置 / 生效设置 / 产物模式）。
   *
   * @param context - 工作区根 + env。
   * @returns 事实（各字段可缺失）。
   */
  async resolution(context: LspResolveContext): Promise<TypeScriptResolution> {
    const root = context.root.trim()
    const artifacts = await this.artifactSettings(root)
    const server = await this.serverLocationOf(artifacts)
    const typescript = await this.typeScriptLocationOf(root, artifacts)
    const project = await projectConfigFactsOf(root, this.fs())
    const settings = await this.effectiveSettings(root)
    return {
      ...(server === undefined ? {} : { server }),
      ...(typescript === undefined ? {} : { typescript }),
      project,
      settings,
      artifacts,
    }
  }

  /**
   * 服务本体位置：自动只认托管（含旧安装根）；手动只用配置路径（原样）。
   *
   * @param artifacts - 两件产物的生效设置。
   * @returns 位置或 undefined。
   */
  private async serverLocationOf(artifacts: TypeScriptArtifactSettings): Promise<ServerLocation | undefined> {
    if (artifacts.server.mode.value === 'manual') {
      return locateManualServer({ configuredPath: artifacts.server.path.value, fs: this.fs() })
    }
    return locateManagedServer({ home: this.home(), platform: this.platform(), fs: this.fs() })
  }

  /**
   * TypeScript SDK 位置：自动 = 项目自带优先、托管兜底；手动 = 配置路径归一。
   *
   * @param root - 已归一的工作区根（空串 = 没有工作区作用域，跳过项目自带）。
   * @param artifacts - 两件产物的生效设置。
   * @returns SDK 位置或 undefined。
   */
  private async typeScriptLocationOf(
    root: string,
    artifacts: TypeScriptArtifactSettings,
  ): Promise<TypeScriptLocation | undefined> {
    if (artifacts.typescript.mode.value === 'manual') {
      return locateConfiguredTypeScriptSdk({ configuredPath: artifacts.typescript.path.value, fs: this.fs() })
    }
    return locateTypeScriptSdk({ root, home: this.home(), fs: this.fs() })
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

  /** 平台（可注入；决定 `.cmd` 候选）。 */
  private platform(): string {
    return this.options.platform?.() ?? process.platform
  }

  /**
   * 交给 TLS 的路径折成**本地分隔符**。
   *
   * 解析事实里的路径一律用 `/` 拼（跨平台、单测友好），但 TLS 6 的
   * `getTypeScriptVersion()` 是这么解析 `tsserver.path` 的：
   *
   * ```js
   * const p = serverPath.split(path.sep) // Windows 上按 '\' 切
   * if (p.length <= 2) return null       // "less than two path components"
   * ```
   *
   * Windows 上一条 `C:/…/typescript/lib/tsserver.js` 切出来只有 1 段 → 被判成
   * 「无效路径」→ 回退去找工作区自带的 TypeScript → 找不到 → `initialize` 直接
   * 失败（`Could not find a valid TypeScript installation`）并退出。所以给 TLS
   * 的两个入口（`initializationOptions.tsserver.path` 与 `workspace/configuration`
   * 的 `typescript.tsserverPath`）都必须用 `\`；POSIX 原样返回。
   *
   * @param value - 绝对路径（可能来自 `/` 拼接的解析事实）。
   * @returns 可以直接交给 TLS 的路径。
   */
  private nativePathOf(value: string): string {
    return this.platform() === 'win32' ? value.replaceAll('/', '\\') : value
  }

  /**
   * 读 `<serviceId>.<field>` 的生效设置（票 05 的端口；缺失/失败 = 内置默认值）。
   *
   * 适配器只消费 `trace`（映射成 tls 的 `--log-level`）；其余字段归设置页/核心。
   *
   * @param root - 工作区根（空串 = 没有工作区作用域）。
   * @returns 四字段生效值。
   */
  async effectiveSettings(root: string): Promise<LanguageServiceEffectiveSettings> {
    const port = this.options.settings?.()
    if (port === undefined) return BUILTIN_LANGUAGE_SERVICE_SETTINGS
    try {
      return await port.effective(TYPESCRIPT_SERVICE_ID, root)
    } catch (cause) {
      this.log.warn(
        `typescript: reading the language service settings failed, using builtin defaults: ` +
          (cause instanceof Error ? cause.message : String(cause)),
      )
      return BUILTIN_LANGUAGE_SERVICE_SETTINGS
    }
  }

  /**
   * 读两件产物的生效设置（模式 + 手动路径）。
   *
   * 旧宿主没有 `artifact()`（加分式契约之前）时按 builtin 默认（`auto` / 空路径）
   * 降级，不抛；读取失败同样降级 —— 设置坏了不能把语言服务判成"手动 / 不可用"。
   *
   * @param root - 工作区根（空串 = 没有工作区作用域）。
   * @returns 两件产物的生效设置。
   */
  async artifactSettings(root: string): Promise<TypeScriptArtifactSettings> {
    const builtin: TypeScriptArtifactSettings = {
      server: BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS,
      typescript: BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS,
    }
    const port = this.options.settings?.()
    if (port?.artifact === undefined) return builtin
    try {
      const [server, typescript] = await Promise.all([
        port.artifact(TYPESCRIPT_SERVICE_ID, root, SERVER_ARTIFACT_ID),
        port.artifact(TYPESCRIPT_SERVICE_ID, root, TYPESCRIPT_RUNTIME_ID),
      ])
      return { server, typescript }
    } catch (cause) {
      this.log.warn(
        `typescript: reading the artifact settings failed, using builtin defaults: ` +
          (cause instanceof Error ? cause.message : String(cause)),
      )
      return builtin
    }
  }

  /**
   * `workspace/configuration` / `spec.settings` 共用的 `typescript` 段。
   *
   * @param resolution - 一次解析的事实。
   * @returns TLS 配置对象（形状见 `FileConfigurationManager` 的 workspaceConfiguration）。
   */
  private workspaceSettingsOf(resolution: TypeScriptResolution): LanguageServiceSettings {
    const { project, typescript } = resolution
    return {
      typescript: {
        ...(project.activeConfigPath === undefined ? {} : { tsconfigPath: project.activeConfigPath }),
        ...(typescript === undefined
          ? {}
          : {
              tsserverPath: this.nativePathOf(typescript.tsserverPath),
              ...(typescript.version === undefined ? {} : { version: typescript.version }),
              source: typescript.source,
            }),
        preferences: {
          includeCompletionsForModuleExports: true,
          includeCompletionsForImportStatements: true,
        },
        // 诊断偏好：空忽略列表（项目自己的 tsconfig 决定诊断范围；v1 不做去重/忽略配置）。
        diagnostics: { ignoredCodes: [] },
      },
      /*
       * 票 07：项目模型（extends/references 展开后的关键事实）。TLS 不消费它，
       * 但 `workspace/configuration` 的应答是排障/设置页可以读到的事实源 ——
       * 运行 argv、环境检查读同一份模型（唯一事实源）。
       */
      ...(project.model === undefined
        ? {}
        : {
            project: {
              configPath: project.model.configPath,
              projectDir: project.model.projectDir,
              projects: project.projects?.length ?? 1,
              references: project.model.references.map((reference) => reference.raw),
              extendsChain: [...project.model.extendsChain],
              compilerOptions: { ...project.model.compilerOptions },
              ...(project.model.include === undefined ? {} : { include: [...project.model.include] }),
              ...(project.model.exclude === undefined ? {} : { exclude: [...project.model.exclude] }),
              problems: project.model.problems.map((problem) => problem.code),
            },
          }),
    }
  }
}

/**
 * 项目配置事实 → 一句可读说明（inspect hint 用）。
 *
 * @param project - 项目配置事实。
 * @returns 可读句子（没有配置时是「推断项目」说明，不是错误）。
 */
function projectConfigHintOf(project: ProjectConfigFacts): string {
  if (project.activeConfigPath === undefined) return NO_PROJECT_CONFIG_HINT
  if (project.model === undefined || project.model.problems.length === 0) {
    return (
      `project config: ${project.activeConfigPath}` +
      (project.model !== undefined && project.model.references.length > 0
        ? `; ${String(project.model.references.length)} project reference(s)`
        : '')
    )
  }
  return (
    `project config: ${project.activeConfigPath} ` +
    `(${String(project.model.problems.length)} problem(s): ${project.model.problems[0]?.message ?? ''})`
  )
}

/**
 * 自动模式缺托管 TypeScript 时的可读原因（含项目与托管两处候选，便于排障）。
 *
 * @param root - 已归一的工区根（空串 = 没有工作区作用域）。
 * @param home - 用户主目录。
 * @returns 可读原因。
 */
function missingManagedTypeScriptReasonOf(root: string, home: string): string {
  const managedRoot = managedTypeScriptSdkRootOf(home)
  const checked: string[] = []
  if (root !== '') checked.push(`${root}/node_modules/typescript`)
  if (managedRoot !== '') checked.push(managedRoot)
  return `${MISSING_TYPESCRIPT_REASON} (checked ${checked.join(' and ')})`
}
