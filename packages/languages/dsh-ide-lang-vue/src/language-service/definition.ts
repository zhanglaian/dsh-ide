/**
 * **Vue 单文件组件（SFC）语言服务宿主**（Tax-04 / 票 06；ADR-0023 适配器标准、
 * ADR-0032 产物声明）。
 *
 * ## 两件产物（ADR-0032）
 *
 * | 产物 | role | 自动模式来源 | 手动模式来源 |
 * |---|---|---|---|
 * | `server`（@vue/language-server `2.2.12`） | server | 托管 `language-servers/` 新根 / 旧安装根（2.x 自托管线） | `vue.server.path`（旧 `.path` 兜底） |
 * | `typescript`（共享运行环境，`typescript@5.9.3`） | runtime | **项目自带优先**（`<root>/node_modules/typescript`，source `project`）→ 托管 `runtimes/typescript/<pin>/`（source `managed`） | `vue.typescript.path`（三种写法、零校验） |
 *
 * 服务本体**不享受**「项目内容例外」：自动模式不读项目 `node_modules` / `PATH` /
 * 全局前缀（spec §5.1 —— 跑项目里的服务 = 执行项目内容）。运行环境享受例外
 * （spec §5.4：项目自带 TypeScript 是项目事实，任何机器结论相同，且不触发托管下载）。
 *
 * ## 这一层负责什么
 *
 * | 钩子 | 回答 |
 * |---|---|
 * | `resolveServer` | 用哪个 `vue-language-server`、哪些 argv、spawn env、`initialize` 扩展参数（`typescript.tsdk`） |
 * | `inspect` | 服务级聚合可用性/版本/来源/可读拒绝原因（内部读两件产物的事实） |
 * | `artifacts` | 两件产物的声明 + `inspect`（配置页/自动执行器共用；纯探测） |
 * | `settingsFor` | `workspace/configuration` 的应答：`typescript` 段的 tsdk/tsconfig 事实（Volar 自己读项目配置，不重复喂） |
 * | `capabilities` | 真实握手证明的 9 位 |
 *
 * ## 自托管 2.x 的启动契约（本票实测）
 *
 * `vue-language-server --stdio` 在 **2.x 自托管线**下是普通 LSP server；它把
 * `initializationOptions.typescript.tsdk`（必须指向 TypeScript 的 `lib` 目录）在
 * initialize 时 `require` 进来当 TS 引擎，`initializationOptions.vue.hybridMode =
 * false` 关掉 hybrid 模式。**缺两件产物任一件都起不来** —— 所以 `resolveServer`
 * 在任一缺失时返回 undefined（核心按 `not-installed` 降级），不 produce 一个注定
 * 失败的进程。
 *
 * 3.x 的 `tsserver/request` 隧道见 `locate.ts` 文件头：自动模式在定位层就挡掉了，
 * 本层不会看到 3.x（手动模式不设门槛，spec §5.2 责任自负）。
 *
 * ## 边界
 *
 * - 本适配器不做运行 / 调试 / 构建（这些属于运行贡献与锚点 provider；Vue 项目的
 *   package.json dev 脚本入口由 `run-anchor.ts` + 客户端 detector 提供，编辑器
 *   能力位 `runAnchors: true`）；
 * - 不解析 `vueCompilerOptions` 的语义、也不把解析结果喂回 `settingsFor`：Volar 自己
 *   读 tsconfig/jsconfig（包括 `vueCompilerOptions`），这里只把「有没有/键有哪些」
 *   当**事实**报告给 `inspect`；
 * - 不消费 `trace`（server 没有日志级别 CLI），见 `ports.ts`。
 */
import { access, readFile, readdir, stat } from 'node:fs/promises'
import type {
  LanguageServiceArtifactFact,
  LanguageServiceCapability,
  VueLanguageServiceAdapter,
  LanguageServiceEnv,
  LanguageServiceInspection,
  LanguageServiceSettings,
  LspResolveContext,
  LspServerSpec,
} from './types.js'
import { homeDir } from './locate-shared.js'
import type { DevtoolsLog } from '@zhangzhian/dsh-ide-shared/log'
import {
  MISSING_TYPESCRIPT_HINT,
  MISSING_TYPESCRIPT_REASON,
  MISSING_VUE_SERVER_HINT,
  MISSING_VUE_SERVER_REASON,
  SERVER_ARTIFACT_ID,
  TYPESCRIPT_RUNTIME_ID,
  TYPESCRIPT_RUNTIME_INSTALL_PLAN,
  VUE_INSTALL_PLAN,
  VUE_LANGUAGE_SERVER,
  VUE_SERVICE_ID,
  VUE_STATUS_LABEL_KEY,
  incompatibleServerReasonOf,
  locateConfiguredTypeScriptSdk,
  locateManagedServer,
  locateManualServer,
  locateTypeScriptSdk,
  managedTypeScriptSdkRootOf,
  projectConfigFactsOf,
  projectFactOf,
  typeScriptFactOf,
  type IncompatibleServer,
  type ProbeFs,
  type ServerLocation,
  type ServerResolution,
  type TypeScriptLocation,
  type VueProjectFacts,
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

/** 服务宿主构造参数（getter 形式：插件重载后拿到新实例）。 */
export interface VueLanguageServiceHostOptions {
  /** fs 探测面（缺省 = Node fs；单测注入内存 fs）。 */
  readonly fs?: (() => ProbeFs | undefined) | undefined
  /** 宿主注入的设置端口（可选；缺失 = 内置默认值）。 */
  readonly settings?: (() => LanguageServiceSettingsPort | undefined) | undefined
  /** 用户主目录（全局安装根相对它定位；单测注入）。 */
  readonly home?: (() => string) | undefined
  /** 平台（决定 `.cmd` 候选；单测注入）。 */
  readonly platform?: (() => string) | undefined
  /** 日志面（缺省静默）。 */
  readonly log?: DevtoolsLog | undefined
}

/** 两件产物的生效设置（模式 + 手动路径；旧宿主/读失败 = builtin 默认）。 */
export interface VueArtifactSettings {
  readonly server: LanguageServiceArtifactSettings
  readonly typescript: LanguageServiceArtifactSettings
}

/** 一次解析的完整事实（各字段可缺失）。 */
export interface VueResolution {
  /** 版本受支持（2.x）的 server（自动 = 托管/旧根；手动 = 配置路径）。 */
  readonly server?: ServerLocation
  /** 找到但自动模式不能用的 server（3.x / 版本无法确认；`inspect` 用它给可读原因）。 */
  readonly incompatible?: IncompatibleServer
  /** TypeScript SDK（Volar 的 peer；缺失 = 不可用）。 */
  readonly typescript?: TypeScriptLocation
  /** 项目配置事实（Volar 自己读，这里只报告）。 */
  readonly project: VueProjectFacts
  /** 四字段生效设置（`<serviceId>.path` 等）。 */
  readonly settings: LanguageServiceEffectiveSettings
  /** 两件产物的生效设置（自动/手动 + 路径）。 */
  readonly artifacts: VueArtifactSettings
}

/**
 * 真实握手证明的能力位（v1 声明；顺序按 ADR-0023 固定枚举）。
 *
 * 实测（Volar 2.2.12 自托管 initialize 的 `capabilities` + 每条请求的真实结果）：
 * - 有：definitionProvider / typeDefinitionProvider / referencesProvider /
 *   implementationProvider / hoverProvider / completionProvider /
 *   documentSymbolProvider / workspaceSymbolProvider；诊断走 push；
 * - 没有：`declarationProvider`，但握手有 `definitionProvider`；适配器声明
 *   `declaration` 后由核心按等价回退走 `textDocument/definition`；
 * - `renameProvider` 握手为真，适配器声明 `rename` 后走 `languageServiceRename`。
 */
export const VUE_LANGUAGE_SERVICE_CAPABILITIES: readonly LanguageServiceCapability[] = Object.freeze([
  'definition',
  'declaration',
  'typeDefinition',
  'references',
  'implementation',
  'hover',
  'completion',
  'documentSymbols',
  'workspaceSymbols',
  // push 诊断：LSP 没有"声明支持 push"的握手位，但真实 Volar 会推
  // `textDocument/publishDiagnostics`（见 test/real-vue-smoke.test.mjs）。
  'diagnostics',
  'rename',
])

/** 缺省日志面（没注入 logger 时静默）。 */
const QUIET_LOG: DevtoolsLog = {
  info: () => undefined,
  warn: () => undefined,
  debug: () => undefined,
}

/** 手动模式没填路径时的可读原因（不校验路径本身，只如实说缺什么）。 */
const MISSING_CONFIGURED_SERVER_REASON =
  'the server row is set to manual, but no vue.server.path is configured'

/** 手动模式没填 TypeScript SDK 路径时的可读原因。 */
const MISSING_CONFIGURED_TYPESCRIPT_REASON =
  'the TypeScript runtime row is set to manual, but no vue.typescript.path is configured'

/** 旧安装根的来源说明（spec §3：识别为 managed，附 reason，不迁移不删除）。 */
const LEGACY_INSTALL_ROOT_REASON = 'legacy install root'

/**
 * 从合并环境里提取要交给 server 子进程的最小增量环境。
 *
 * 只给 `PATH`：Volar 的 TypeScript SDK 由 `typescript.tsdk` 显式指定，不靠 PATH；
 * 但 server 可能自己 spawn 进程（例如未来版本），给同一份 PATH 才和运行/终端同源。
 *
 * @param env - 核心合好的工具链 env。
 * @returns 只含非空 PATH 的对象。
 */
export function vueSpawnEnvOf(
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  const path = env['PATH'] ?? env['Path']
  return path === undefined || path === '' ? {} : { PATH: path }
}

/**
 * 本机 fs 的只读探测面（Node 实现）。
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

/**
 * **Vue 语言服务宿主**（Volar 适配器）。
 *
 * 一个插件实例一个宿主；它不做 I/O 调度（会话/进程在核心管理器里），只回答
 * "服务在哪、怎么起、怎么配"。
 */
export class VueLanguageServiceHost {
  private readonly options: VueLanguageServiceHostOptions
  private readonly log: DevtoolsLog
  /** 真实 fs 探测面只建一次（每次 resolveServer 都 new 一个没意义）。 */
  private probeFsValue: ProbeFs | undefined
  /** 适配器定义（懒建，只建一次：注册表按身份去重/注销）。 */
  private definitionValue: VueLanguageServiceAdapter | undefined

  /**
   * @param options - fs/设置 getter、主目录、平台与日志。
   */
  constructor(options: VueLanguageServiceHostOptions = {}) {
    this.options = options
    this.log = options.log ?? QUIET_LOG
  }

  // ───────────────────────── 适配器定义 ─────────────────────────

  /**
   * `VueLanguageServiceAdapter`（`LanguageRegistration.service` 的唯一来源）。
   *
   * @returns ADR-0023 的适配器定义（id `vue`）。
   */
  definition(): VueLanguageServiceAdapter {
    if (this.definitionValue !== undefined) return this.definitionValue
    this.definitionValue = {
      id: VUE_SERVICE_ID,
      // 展示名：文件语言口径，不叫「Vue 编程语言」。
      label: 'Vue SFC',
      // IDE 配置（票 03）：归 Vue 域；节内 order = 10（spec「域与节的分配」）。
      domain: { id: 'vue', order: 40, label: 'domain.vue', description: 'domain.vue.description' },
      owner: 'dsh-ide-lang-vue',
      sectionOrder: 10,
      // 8 语言字典键前缀；设置页/状态页按它本地化。
      statusLabelKey: VUE_STATUS_LABEL_KEY,
      logLabel: VUE_LANGUAGE_SERVER,
      languageIds: ['vue'],
      capabilities: [...VUE_LANGUAGE_SERVICE_CAPABILITIES],
      resolveServer: (context) => this.resolveServer(context),
      inspect: (context) => this.inspect(context),
      settingsFor: (root, env) => this.settingsFor(root, env),
      artifacts: [
        {
          id: SERVER_ARTIFACT_ID,
          role: 'server',
          label: '@vue/language-server',
          labelKey: `${VUE_STATUS_LABEL_KEY}.artifact.${SERVER_ARTIFACT_ID}.label`,
          auto: { kind: 'managed', install: VUE_INSTALL_PLAN },
          inspect: (context) => this.inspectServerArtifact(context),
        },
        {
          id: TYPESCRIPT_RUNTIME_ID,
          role: 'runtime',
          label: 'TypeScript SDK',
          labelKey: `${VUE_STATUS_LABEL_KEY}.artifact.${TYPESCRIPT_RUNTIME_ID}.label`,
          auto: { kind: 'managed', install: TYPESCRIPT_RUNTIME_INSTALL_PLAN },
          /*
           * 共享设置（IDE 配置票 08 / spec「共享设置」）：TypeScript SDK 的主域是
           * TypeScript / JavaScript —— 可编辑入口只在那里。Vue 域只显示只读依赖行
           * （路径 / 版本 / 来源）+ 去主域配置的链接，不复制可编辑控件。
           */
          shared: {
            domain: { id: 'typescript', order: 20, label: 'domain.typescript', description: 'domain.typescript.description' },
            serviceId: 'typescript',
          },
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
   * 两件产物都到位才能起：server（自动 = 托管/旧根、2.x 门槛；手动 = 配置路径）
   * + TypeScript SDK（自动 = 项目优先/托管；手动 = 配置路径）。缺任何一件返回
   * undefined（核心按 `not-installed` 降级），**不** produce 一个注定 hang /
   * initialize 失败的进程。
   *
   * @param context - 工作区根 + 已合并的工具链 env。
   * @returns 启动规格；不可用时 undefined。
   */
  async resolveServer(context: LspResolveContext): Promise<LspServerSpec | undefined> {
    const resolution = await this.resolution(context)
    if (resolution.server === undefined) {
      const reason =
        resolution.artifacts.server.mode.value === 'manual'
          ? MISSING_CONFIGURED_SERVER_REASON
          : resolution.incompatible === undefined
            ? MISSING_VUE_SERVER_REASON
            : incompatibleServerReasonOf(resolution.incompatible)
      this.log.debug(`vue: language service unavailable: ${reason}`)
      return undefined
    }
    if (resolution.typescript === undefined) {
      this.log.debug(
        resolution.artifacts.typescript.mode.value === 'manual'
          ? `vue: language service unavailable: ${MISSING_CONFIGURED_TYPESCRIPT_REASON}`
          : `vue: language service unavailable: ${MISSING_TYPESCRIPT_REASON}`,
      )
      return undefined
    }
    /*
     * argv 只有 `--stdio`：
     * - 通用管理器只支持 stdio 传输（ADR-0023 第 1 条）；
     * - 自托管 2.x 的 `--stdio` 是官方用法（bin 入口本身不解析别的参数，写出来是
     *   契约自证）；
     * - TypeScript SDK 走 `initializationOptions.typescript.tsdk`（2.x 自托管的
     *   initialize 契约），**不用** `--tsdk=`：后者只是 3.x README 的 CLI 形态，而
     *   且初始化参数有类型检查兜底。
     */
    return {
      command: resolution.server.command,
      args: ['--stdio'],
      env: vueSpawnEnvOf(context.env),
      initializationOptions: {
        typescript: { tsdk: resolution.typescript.tsdk },
        // 关掉 hybrid 模式（默认 true）：hybrid 需要客户端托管 tsserver 隧道，
        // 自托管（false）才是普通单进程 LSP server。
        vue: { hybridMode: false },
      },
      settings: this.workspaceSettingsOf(resolution),
    }
  }

  /**
   * 可用性/版本/来源/TypeScript/项目配置检测（设置页「检测」、统一环境检查消费；
   * 不起进程）。
   *
   * 内部读两件产物的事实并聚合；自动模式下 3.x 的拒绝原因在这里**如实**给出
   * （版本读到了但 major 不受支持），不会 spawn。
   *
   * @param context - 工作区根（设置页检测时为空串）+ env。
   * @returns 检测结果（不抛；缺失给可读 reason + 可操作的 hint）。
   */
  async inspect(context: LspResolveContext): Promise<LanguageServiceInspection> {
    const resolution = await this.resolution(context)
    const { server } = resolution
    if (server === undefined) {
      if (resolution.artifacts.server.mode.value === 'manual') {
        return { available: false, reason: MISSING_CONFIGURED_SERVER_REASON, hint: MISSING_VUE_SERVER_HINT }
      }
      if (resolution.incompatible !== undefined) {
        return {
          available: false,
          reason: incompatibleServerReasonOf(resolution.incompatible),
          hint: MISSING_VUE_SERVER_HINT,
        }
      }
      return { available: false, reason: MISSING_VUE_SERVER_REASON, hint: MISSING_VUE_SERVER_HINT }
    }
    if (resolution.typescript === undefined) {
      return {
        available: false,
        ...(server.version === undefined ? {} : { version: server.version }),
        source: server.source,
        reason:
          resolution.artifacts.typescript.mode.value === 'manual'
            ? MISSING_CONFIGURED_TYPESCRIPT_REASON
            : `${MISSING_TYPESCRIPT_REASON} (found ${VUE_LANGUAGE_SERVER}${server.version === undefined ? '' : `@${server.version}`} at ${server.command})`,
        hint: MISSING_TYPESCRIPT_HINT,
      }
    }
    const facts = [typeScriptFactOf(resolution.typescript), projectFactOf(resolution.project)]
    return {
      available: true,
      ...(server.version === undefined ? {} : { version: server.version }),
      source: server.source,
      hint: facts.join('; '),
    }
  }

  /**
   * `workspace/configuration` 的应答（按 section 取值由核心负责）。
   *
   * Volar 会请求 `typescript.preferences` / `typescript.validate.enable` /
   * `vue.*` / `html.*` / `emmet` 等 section（真实握手证据）。这里只回答 `typescript`
   * 段里的 **tsdk 与 tsconfig 事实**：
   *
   * - `tsdk`：这次启动实际交给 Volar 的 SDK（`initializationOptions.typescript.tsdk`
   *   的同一份值）；
   * - `tsconfigPath`：工作区根的项目配置路径（存在时；Volar 自己读内容）；
   *
   * **不**回答 `vueCompilerOptions` / `typescript.preferences`：Volar 自己读
   * tsconfig/jsconfig，客户端配置优先级更高，重复喂会把用户文件里的真实设置覆盖
   * 掉（与 lang-python 对 pyrightconfig 的边界同一条理由）。
   *
   * @param root - 工作区根。
   * @param env - 与 spawn 同一份环境（核心已合并工具链 env）。
   * @returns 配置对象（section → 值）。
   */
  async settingsFor(root: string, env: LanguageServiceEnv): Promise<LanguageServiceSettings> {
    return this.workspaceSettingsOf(await this.resolution({ root, env }))
  }

  // ───────────────────────── 产物探测（配置页与自动执行器共用） ─────────────────────────

  /**
   * 服务本体产物的状态事实（纯探测；不起进程、不联网、不写盘）。
   *
   * 自动模式：只认托管新根 / 旧安装根，并过 2.x 自托管门槛（3.x 附可读 reason）。
   * 手动模式：配置路径原样使用（**不校验**存在性/版本，空路径 = 未填写）。
   *
   * @param context - 工作区根 + env（env 不参与探测）。
   * @returns 产物事实。
   */
  private async inspectServerArtifact(context: LspResolveContext): Promise<LanguageServiceArtifactFact> {
    const root = context.root.trim()
    const artifacts = await this.artifactSettings(root)
    const manual = artifacts.server.mode.value === 'manual'
    const located = await this.serverLocationOf(artifacts)
    if (located.server === undefined) {
      return {
        available: false,
        source: 'missing',
        reason: manual
          ? MISSING_CONFIGURED_SERVER_REASON
          : located.incompatible === undefined
            ? MISSING_VUE_SERVER_REASON
            : incompatibleServerReasonOf(located.incompatible),
      }
    }
    const server = located.server
    return {
      available: true,
      path: server.command,
      source: server.source,
      ...(server.version === undefined ? {} : { version: server.version }),
      ...(server.legacyRoot === true ? { reason: LEGACY_INSTALL_ROOT_REASON } : {}),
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
   * @returns 产物事实（`path` = 实际交给 Volar 的 `lib` 目录绝对路径）。
   */
  private async inspectTypeScriptArtifact(
    context: LspResolveContext,
  ): Promise<LanguageServiceArtifactFact> {
    const root = context.root.trim()
    const artifacts = await this.artifactSettings(root)
    const manual = artifacts.typescript.mode.value === 'manual'
    const located = await this.typeScriptLocationOf(root, artifacts)
    if (located === undefined) {
      return {
        available: false,
        source: 'missing',
        reason: manual ? MISSING_CONFIGURED_TYPESCRIPT_REASON : missingManagedTypeScriptReasonOf(root, this.home()),
      }
    }
    return {
      available: true,
      path: located.tsdk,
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
  async resolution(context: LspResolveContext): Promise<VueResolution> {
    const root = context.root.trim()
    const artifacts = await this.artifactSettings(root)
    const located = await this.serverLocationOf(artifacts)
    const typescript = await this.typeScriptLocationOf(root, artifacts)
    const project = await projectConfigFactsOf(root, this.fs())
    const settings = await this.effectiveSettings(root)
    return {
      ...(located.server === undefined ? {} : { server: located.server }),
      ...(located.incompatible === undefined ? {} : { incompatible: located.incompatible }),
      ...(typescript === undefined ? {} : { typescript }),
      project,
      settings,
      artifacts,
    }
  }

  /**
   * 服务本体位置：自动只认托管（含旧安装根、2.x 门槛）；手动只用配置路径（原样）。
   *
   * @param artifacts - 两件产物的生效设置。
   * @returns 定位结论（手动模式只有 server 字段；门槛不适用）。
   */
  private async serverLocationOf(artifacts: VueArtifactSettings): Promise<ServerResolution> {
    if (artifacts.server.mode.value === 'manual') {
      const server = await locateManualServer({
        configuredPath: artifacts.server.path.value,
        fs: this.fs(),
      })
      return server === undefined ? {} : { server }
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
    artifacts: VueArtifactSettings,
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
   * 读 `<serviceId>.<field>` 的生效设置（票 05 的端口；缺失/失败 = 内置默认值）。
   *
   * @param root - 工作区根（空串 = 没有工作区作用域）。
   * @returns 四字段生效值。
   */
  async effectiveSettings(root: string): Promise<LanguageServiceEffectiveSettings> {
    const port = this.options.settings?.()
    if (port === undefined) return BUILTIN_LANGUAGE_SERVICE_SETTINGS
    try {
      return await port.effective(VUE_SERVICE_ID, root)
    } catch (cause) {
      this.log.warn(
        'vue: reading the language service settings failed, using builtin defaults: ' +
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
  async artifactSettings(root: string): Promise<VueArtifactSettings> {
    const builtin: VueArtifactSettings = {
      server: BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS,
      typescript: BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS,
    }
    const port = this.options.settings?.()
    if (port?.artifact === undefined) return builtin
    try {
      const [server, typescript] = await Promise.all([
        port.artifact(VUE_SERVICE_ID, root, SERVER_ARTIFACT_ID),
        port.artifact(VUE_SERVICE_ID, root, TYPESCRIPT_RUNTIME_ID),
      ])
      return { server, typescript }
    } catch (cause) {
      this.log.warn(
        'vue: reading the artifact settings failed, using builtin defaults: ' +
          (cause instanceof Error ? cause.message : String(cause)),
      )
      return builtin
    }
  }

  /**
   * `workspace/configuration` / `spec.settings` 共用的 `typescript` 段。
   *
   * @param resolution - 一次解析的事实。
   * @returns Volar 配置对象（形状见 `volar-service-typescript` 的 getConfiguration）。
   */
  private workspaceSettingsOf(resolution: VueResolution): LanguageServiceSettings {
    const typescript = resolution.typescript
    if (typescript === undefined) return {}
    return {
      typescript: {
        tsdk: typescript.tsdk,
        ...(typescript.version === undefined ? {} : { tsdkVersion: typescript.version }),
        tsdkSource: typescript.source,
        ...(resolution.project.tsconfigPath === undefined
          ? {}
          : { tsconfigPath: resolution.project.tsconfigPath }),
        ...(resolution.project.jsconfigPath === undefined
          ? {}
          : { jsconfigPath: resolution.project.jsconfigPath }),
      },
    }
  }
}

/**
 * 自动模式缺托管 TypeScript 时的可读原因（含项目与托管两处候选，便于排障）。
 *
 * @param root - 已归一的工作区根（空串 = 没有工作区作用域）。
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
