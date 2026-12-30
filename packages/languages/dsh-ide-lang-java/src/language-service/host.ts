/**
 * **Java 语言服务宿主**（v2-only）：生产 jdtls 适配器定义。
 *
 * `definition()` 给出 v2 `language-server` provider 需要的业务事实：locate jdtls
 * 与托管 JDK、`resolveServer` / `inspect` / `settingsFor`、产物声明与启动失败
 * 自愈（Buildship 死锁时清理可丢弃的 `.metadata` 缓存）。旧 `java*` 兼容端点与
 * 语言服务管理器已随 W7 删除。
 */
import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import { ideHomeDirOf } from '@zhangzhian/dsh-ide-shared/ide-home'
import type { DevtoolsLog } from '@zhangzhian/dsh-ide-shared/log'
import {
  artifactSizeLabelOf,
  type ArtifactCandidate,
  type LanguageServiceArtifactFact,
  type JavaLanguageServiceAdapter,
  type LanguageServiceEnv,
  type LanguageServiceFailure,
  type LanguageServiceInspection,
  type LanguageServiceInstallProbe,
  type LanguageServiceStartupRecoveryContext,
  type LspResolveContext,
  type LspServerSpec,
} from '../contracts.js'
import { JDT_EXTENDED_CLIENT_CAPABILITIES } from './class-file.js'
import { hasBuildshipActivationDeadlock, readFileTail } from './failure.js'
import { configurationRuntimesOf, type JdkRuntime } from './configuration-runtimes.js'
import { JDTLS_DOWNLOAD_HINT, homeDir, javaExecutableIn, javaMajorOf, javaVersionOfHome, jdtlsArgv, jdtlsCacheRoot, jdtlsDataDirOf, jdtlsLegacyRoot, jdtlsSettings, jdkHomeOf, languageServicesLegacyRoot, locateJdtls, type JdtlsLookup, type ProbeFs } from './locate.js'
import { JDTLS_PIN, jdtlsArtifactCandidates } from './manifest.js'
import {
  TEMURIN_JDK_PIN,
  TEMURIN_RUNTIME_ID,
  temurinInstallCandidates,
  temurinRuntimeRootOf,
} from './temurin.js'
import type { LanguageServiceSettingsPort } from './ports.js'

// ─────────────────────────── 宿主配置 ───────────────────────────

/**
 * Java 语言服务的宿主级设置（0.6 `RunsConfig` 的 Java 字段 + 历史默认值）。
 *
 * 票 05 起这些字段里只剩 `enabled/maxHeapMb/downloadUrl/sha256` 还参与适配器行为：
 * 服务本体 / JDK 的**来源**由产物设置键（`<serviceId>.server|jdk.mode|path`）决定，
 * 这里不再读环境 / 全局 JDK。
 */
export interface JavaServiceSettings {
  /** 总开关；关掉后语言能力整份不可用。 */
  readonly enabled: boolean
  /**
   * jdtls 安装根 / launcher jar 路径（**旧宿主兼容字段，不再参与解析**）。
   *
   * 票 05 起服务本体的来源只由 `<serviceId>.server.mode|path`（回退既有
   * `<serviceId>.path`）决定（spec §2 / §5.2）；运行配置的 `jdtlsPath` 保留在
   * 宿主注入形状与 runs 配置 schema 里（旧宿主照常推），但适配器**不读**它 ——
   * 多一个手动路径来源就多一条 spec 没定义的回退链。
   */
  readonly path: string
  /** jdtls 的 `-Xmx` 上限（MB）。 */
  readonly maxHeapMb: number
  /**
   * 发行包 URL 覆盖（内网镜像）。
   *
   * 票 04 的「覆盖项保留」：非空时替换 `manifest.ts` 选中候选的 `url`，版本仍由
   * pin 清单决定。核心安装器读不到适配器设置，所以覆盖必须在这里落到候选上。
   */
  readonly downloadUrl: string
  /**
   * 发行包 sha256 覆盖。
   *
   * 非空时替换选中候选的哈希 —— **会绕过 pin 清单的校验**，是用户为内网镜像显式
   * 承担的风险；默认（空）永远用清单里的哈希。
   */
  readonly sha256: string
}

/** 0.6 的默认值（与 core `RunsConfig` 的 schema `.default()` 一致）。 */
export const JAVA_SERVICE_DEFAULTS: JavaServiceSettings = Object.freeze({
  enabled: true,
  path: '',
  maxHeapMb: 1024,
  downloadUrl: '',
  sha256: '',
})

/** 可注入的落盘路径（单测用：把 jdtls 安装/索引/托管运行环境目录换到临时目录）。 */
export interface JavaLanguageServicePaths {
  /** jdtls 全局安装根（默认 `~/.dsh/dshIDE/language-servers/java`）。 */
  readonly cacheRoot?: () => string
  /** 托管运行环境根（默认 `~/.dsh/dshIDE/runtimes`；JDK 落在 `<它>/jdk/<pin>/`）。 */
  readonly runtimesRoot?: () => string
  /** 每个工作区的 jdtls 索引目录（默认 `~/.dsh/dshIDE/cache/jdtls/ws_xxx`）。 */
  readonly dataDirOf?: (root: string) => string
}

/** 宿主构造参数（`fs`/`manager` 用 getter：插件重载后拿到的是新实例）。 */
export interface JavaLanguageServiceHostOptions {
  /**
   * 文件系统探测面（`ctx.fs`；缺省时用 Node fs —— jdtls 的路径都是本机绝对路径）。
   *
   * 也接受现成的 `ProbeFs`（单测注入内存 fs 用：有 `exists` 方法的对象直接当探测面）。
   */
  readonly fs?: (() => FsLike<unknown> | ProbeFs | undefined) | undefined
  /** 日志面（缺省 = 不输出）。 */
  readonly log?: DevtoolsLog | undefined
  /** 插件自己的 Java 设置（core 还没推之前 / 单测直接用）。 */
  readonly settings?: Partial<JavaServiceSettings> | undefined
  /**
   * 按工作区根解析的运行时设置 getter（v2 入口注入：根感知的 `enabled` /
   * `maxHeapMb` 等）。缺省时所有根都用静态 `settings`；返回值覆盖静态设置。
   */
  readonly runtimeSettings?: ((root: string) => Partial<JavaServiceSettings>) | undefined
  /**
   * 可注入的产物设置端口（`<serviceId>.<artifactId>.mode|path`；单测可注入）。
   *
   * v2 入口不注册宿主设置端口，缺省时适配器按 builtin 默认（`auto` / 空路径）降级。
   */
  readonly artifactSettings?: (() => LanguageServiceSettingsPort | undefined) | undefined
  /** 构建工具贡献的 LSP 设置（avg 遗留接缝：单测 / 兼容接线可注入；v2 默认无）。 */
  readonly buildSettingsFor?:
    | ((root: string) => Promise<Readonly<Record<string, unknown>> | undefined>)
    | undefined
  /** 可注入落盘路径（默认产品路径；单测换成临时目录）。 */
  readonly paths?: JavaLanguageServicePaths | undefined
}

/** 一件产物的生效设置（`artifact()` 端口的窄消费形状）。 */
interface ResolvedArtifactSettings {
  /** `auto` = 用自动来源（托管安装）；`manual` = 只用配置路径。 */
  readonly mode: 'auto' | 'manual'
  /** 手动模式的路径（已 trim；空串 = 未给出）。 */
  readonly path: string
}

/** 启动 jdtls 用的 JDK 事实（来自 `jdk` 产物 inspect；**不看 env**）。 */
interface JavaRuntimeFacts {
  /** `java` 可执行文件绝对路径（`<home>/bin/java[.exe]`）。 */
  readonly path: string
  /** JDK home（无尾斜杠）。 */
  readonly home: string
  /** `release` 文件里的完整版本（读得到才有；信息用，不是门槛）。 */
  readonly version?: string
  /** 主版本（从 version 解析；读不到就没有）。 */
  readonly major?: number
}

/** 关掉开关时的文案（与 0.6 一致）。 */
const DISABLED_MESSAGE = 'The Java language service is disabled in the devtools settings.'

/** 类文件源码请求的超时（与 0.6 一致：冷启动反编译一次要几秒）。 */
const CLASS_FILE_TIMEOUT_MS = 15_000

/** 类文件结构兜底（`documentSymbol`）的超时（与 0.6 一致）。 */
const CLASS_OUTLINE_TIMEOUT_MS = 10_000

/** 服务 id（产物设置键、状态字段都按它寻址）。 */
const SERVICE_ID = 'java'

/** 服务本体产物 id（spec §1：固定 `'server'`）。 */
const SERVER_ARTIFACT_ID = 'server'

/** 手动模式没有给出路径时的可读原因（配置页行 + not-installed 失败文案）。 */
const MANUAL_SERVER_MISSING =
  'manual mode: no jdtls path is configured (set the jdtls artifact path in the language service settings)'

/** 手动模式没有给出 JDK 路径时的可读原因。 */
const MANUAL_JDK_MISSING =
  'manual mode: no JDK path is configured (set the JDK artifact path in the language service settings)'

/**
 * 本机可下载的托管 JDK 体积（配置页「未安装（207.9 MB）」）。
 *
 * 走 shared 的**唯一**体积格式化实现（与生成文档表 / 前端行同一口径）；不认识的
 * 平台没有 pin 体积就返回 undefined —— **不知道的不编数字**（不再回退「约 190 MB」）。
 */
function managedJdkSizeLabel(): string | undefined {
  const candidate = temurinInstallCandidates({ platform: process.platform, arch: process.arch })[0]
  return artifactSizeLabelOf(candidate?.sizeBytes)
}

/** 把异常转成一句可读文本。 */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * **Java 语言服务宿主**（v2 `language-server` provider 的业务事实来源）。
 *
 * 一个插件实例一个宿主；负责 Java 侧的事实（定位/JDK/设置）、启动规格与一次
 * 坏索引自愈。
 */
export class JavaLanguageServiceHost {
  private readonly options: JavaLanguageServiceHostOptions
  private readonly log: DevtoolsLog
  /** 当前设置（core 推送 + 插件配置合并；`configure` 覆盖）。 */
  private settingsValue: JavaServiceSettings
  /** 适配器定义（懒建；闭包读的是本宿主的当前设置）。 */
  private definitionValue: JavaLanguageServiceAdapter | undefined

  /**
   * @param options - fs/manager getter、日志与插件自己的设置。
   */
  constructor(options: JavaLanguageServiceHostOptions = {}) {
    this.options = options
    this.log = options.log ?? { info: () => {}, warn: () => {}, debug: () => {} }
    this.settingsValue = { ...JAVA_SERVICE_DEFAULTS, ...options.settings }
  }

  // ───────────────────────── 设置与适配器定义 ─────────────────────────

  /** 当前生效的 Java 语言服务设置。 */
  settings(): JavaServiceSettings {
    return this.settingsValue
  }

  /**
   * 某工作区根生效的 Java 语言服务设置。
   *
   * `runtimeSettings` 未注入 / 抛错时回退静态设置；静态设置本身兼容旧单测与没有
   * 语言平台设置的宿主。
   *
   * @param root - 工作区根；缺省返回静态设置。
   * @returns 生效设置。
   */
  settingsOf(root?: string): JavaServiceSettings {
    if (root === undefined) return this.settingsValue
    const runtime = this.options.runtimeSettings
    if (runtime === undefined) return this.settingsValue
    try {
      const override = runtime(root)
      return { ...this.settingsValue, ...override }
    } catch (cause) {
      this.log.warn(`java: reading the language service settings for ${root} failed: ${messageOf(cause)}`)
      return this.settingsValue
    }
  }

  /** jdtls 全局安装根（默认 `~/.dsh/dshIDE/language-servers/java`；单测可注入）。 */
  private cacheRoot(): string {
    return this.options.paths?.cacheRoot?.() ?? jdtlsCacheRoot()
  }

  /** 每个工作区的 jdtls 索引目录（默认产品路径；单测可注入）。 */
  private dataDirOf(root: string): string {
    return this.options.paths?.dataDirOf?.(root) ?? jdtlsDataDirOf(root)
  }

  /**
   * 适配器定义（`LanguageRegistration.service` 的唯一来源）。
   *
   * @returns ADR-0023 的 `JavaLanguageServiceAdapter`（id `java`，只服务 `java`）。
   */
  definition(): JavaLanguageServiceAdapter {
    if (this.definitionValue !== undefined) return this.definitionValue
    const definition: JavaLanguageServiceAdapter = {
      id: 'java',
      label: 'Java',
      // IDE 配置（票 03 / 05：Java 域字面量与 runs / 构建工具插件 / workbench 逐字一致）。
      domain: { id: 'java', order: 10, label: 'domain.java', description: 'domain.java.description' },
      owner: 'dsh-ide-lang-java',
      // Java 域内顺序：JDK 10 → 构建工具 20/30 → 语言服务 40 → 调试运行 50 → 高级 90。
      sectionOrder: 40,
      statusLabelKey: 'languageService.java',
      logLabel: 'jdtls',
      languageIds: ['java'],
      /*
       * 能力位（11 位）：jdtls 能提供的导航/悬停/补全/大纲/诊断/重命名。
       *
       * `completion` 0.8 票 06 起声明：jdtls 握手有 `completionProvider`，真实
       * 补全证据见 `packages/base/dsh-ide-runs/test/real-jdtls-smoke.test.mjs`
       * （简单 Java 项目真机候选 + 自动 import 附加编辑）。
       * `rename` 走 `languageServiceRename`（`textDocument/rename`；jdtls 握手声明
       * `renameProvider`）。
       */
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
      // 类源码走 jdtls 的内容协议（`java/classFileContents`），不读磁盘：
      // 这里刻意返回空，外部文档读取器只剩"本会话返回过的 URI"这一条来源。
      sourceRoots: async () => [],
      settingsFor: (root, env) => this.settingsFor(root, env),
      recoverStartupFailure: (context) => this.recoverStartupFailure(context),
      /*
       * ★ 票 05：两件产物（ADR-0032）。
       *
       * - `server`：jdtls（沿用 pin 的 URL / sha256；自动模式只装、不发现）；
       * - `jdk`：Temurin 21（托管运行环境；按平台挑归档、剥掉打头目录）。
       *
       * **不再写旧 `installPlan`**（一个清单，不是两个）：server 的 `auto.install`
       * 就是过去那份计划。
       */
      artifacts: [
        {
          id: SERVER_ARTIFACT_ID,
          role: 'server',
          label: 'jdtls',
          labelKey: 'languageService.java.artifact.server.label',
          // 仅文档/提示：出处是 jdtls bundle 的 `osgi.ee`；**不参与任何判断**
          // （手动模式填 JDK 17 也不拦，见 spec §5.2）。
          minVersion: String(JDTLS_PIN.minJavaMajor),
          auto: {
            kind: 'managed',
            install: {
              kind: 'artifact',
              verification: 'sha256',
              candidates: (probe) => this.installCandidates(probe),
            },
          },
          inspect: (context) => this.serverArtifactFact(context),
        },
        {
          id: TEMURIN_RUNTIME_ID,
          role: 'runtime',
          label: 'JDK runtime',
          labelKey: 'languageService.java.artifact.jdk.label',
          auto: {
            kind: 'managed',
            install: {
              kind: 'artifact',
              verification: 'sha256',
              candidates: async (probe) => this.jdkInstallCandidates(probe),
            },
          },
          inspect: (context) => this.jdkArtifactFact(context),
        },
      ],
    }
    this.definitionValue = definition
    return definition
  }

  /**
   * 启动失败的**一次性自愈**：Buildship 激活死锁导致 `initialize` 超时时，删除
   * 该工作区的 jdtls 纯缓存目录，让核心用全新空工作区重试一次。
   *
   * 只有「握手超时 + 最后一个日志会话里确有 Buildship 状态锁死锁证据」才动手；
   * 普通超时、缺日志或别的失败一律不碰缓存。缓存目录只含 Eclipse 元数据/索引，
   * 删除不影响项目源码与用户配置，且按用户要求不保留备份。
   *
   * @param context - 失败事实、工作区根与启动环境。
   * @returns 已删除纯缓存并应重试时 true；否则 false。
   */
  private async recoverStartupFailure(context: LanguageServiceStartupRecoveryContext): Promise<boolean> {
    if (context.failure.code !== 'timeout') return false
    const dataDir = this.dataDirOf(context.root)
    const logPath = `${dataDir.replace(/[/\\]+$/u, '')}/.metadata/.log`
    const logText = await readFileTail(logPath, 4 * 1024 * 1024)
    if (logText === undefined || !hasBuildshipActivationDeadlock(logText)) return false
    try {
      await rm(dataDir, { recursive: true, force: true })
    } catch (cause) {
      this.log.warn(
        `java: could not delete the disposable jdtls workspace cache ${dataDir} after an initialize timeout: ${messageOf(cause)}`,
      )
      return false
    }
    this.log.info(
      `java: deleted the disposable jdtls workspace cache for ${context.root} after a Buildship activation deadlock; retrying with a fresh workspace`,
    )
    return true
  }

  /**
   * 适配器：定位 jdtls + 托管 JDK 并给出启动规格。
   *
   * 票 05 起 JDK 的**唯一来源**是 `jdk` 运行时产物（自动 = 托管 pin 目录；手动 =
   * 用户路径，零校验）：不再读 env `JAVA_HOME` / PATH / 工具链 `jdk.path` / 扫盘，
   * 也没有「需要 JDK 21」的启动前检查（spec §5.1 / §5.2 / §5.5）。
   *
   * @param context - 工作区根 + 已合并环境（env 不再参与 JDK 选择）。
   * @returns 启动规格；关掉 / 服务本体或 JDK 产物不可用时 undefined
   *   （核心按 not-installed 降级，并会按产物自动安装）。
   */
  async resolveServer(context: LspResolveContext): Promise<LspServerSpec | undefined> {
    const settings = this.settingsOf(context.root)
    if (!settings.enabled) return undefined
    const lookup = await this.serverLookupOf(context)
    if (!lookup.ok) {
      this.log.debug(`java: language service unavailable: ${lookup.reason}`)
      return undefined
    }
    const jdk = await this.jdkResolutionOf(context)
    if (jdk.runtime === undefined) {
      this.log.debug(`java: language service unavailable: ${jdk.fact.reason ?? 'the JDK runtime is not available'}`)
      return undefined
    }
    const runtimes = this.runtimesOfJdk(jdk.runtime)
    const buildSettings = await this.buildSettingsFor(context.root)
    const mavenUserSettings =
      typeof buildSettings?.['mavenUserSettings'] === 'string'
        ? (buildSettings['mavenUserSettings'] as string)
        : undefined
    const lombokJar =
      typeof buildSettings?.['lombokJar'] === 'string' ? (buildSettings['lombokJar'] as string).trim() : ''
    const dataDir = this.dataDirOf(context.root)
    const jdtls = jdtlsSettings({
      jdkHome: jdk.runtime.home,
      ...(mavenUserSettings === undefined ? {} : { mavenUserSettings }),
      runtimes,
      root: context.root,
    })
    const argv = jdtlsArgv({
      javaPath: jdk.runtime.path,
      location: lookup.location,
      dataDir,
      maxHeapMb: settings.maxHeapMb,
      ...(lombokJar === '' ? {} : { javaAgents: [lombokJar] }),
    })
    /*
     * 与 0.6 的 initialize 载荷逐字段一致：
     * - `extendedClientCapabilities.classFileContentsSupport`：jdtls 私有类文件方法的开关；
     * - `settings`：jdtls 的 initializationOptions.settings（依赖导入 / autobuild 等）。
     * `spec.settings` 是 `workspace/configuration` 的兜底（有 `settingsFor` 时以它为准）。
     *
     * ★ `JAVA_HOME` 不写入子进程 env（spec §6）：启动只按绝对路径引用 JDK。
     */
    return {
      command: jdk.runtime.path,
      args: argv.slice(1),
      initializationOptions: {
        extendedClientCapabilities: JDT_EXTENDED_CLIENT_CAPABILITIES,
        settings: jdtls,
      },
      settings: jdtls,
    }
  }

  /**
   * 适配器：可用性/版本/失败原因（设置页「检测」、环境检查消费）。
   *
   * 票 05 起只看两件产物：服务本体 + JDK 运行时。手动模式填了低版本 JDK 也**不拦**
   * （没有门槛文案）—— 起不起得来是 jdtls 自己的事（spec §5.2）。
   *
   * @param context - 工作区根（设置页检测时为空串）+ env（不参与判断）。
   * @returns 检测结果（不抛）。
   */
  async inspect(context: LspResolveContext): Promise<LanguageServiceInspection> {
    const settings = this.settingsOf(context.root)
    if (!settings.enabled) return { available: false, reason: DISABLED_MESSAGE }
    const lookup = await this.serverLookupOf(context)
    if (!lookup.ok) {
      return { available: false, reason: lookup.reason, hint: lookup.hint }
    }
    const jdk = await this.jdkResolutionOf(context)
    if (jdk.runtime === undefined) {
      return {
        available: false,
        reason: jdk.fact.reason ?? 'the JDK runtime is not available',
        hint:
          'Install the managed JDK artifact (or switch the JDK artifact to manual and point it at a JDK home), ' +
          'then retry; the project itself can still target an older Java version.',
      }
    }
    const version = versionOfInstallRoot(lookup.location.root)
    return {
      available: true,
      ...(version === undefined ? {} : { version }),
      source: lookup.source,
    }
  }

  /**
   * 适配器：`workspace/configuration` 的应答（jdtls 的 settings 树）。
   *
   * 每次现算：构建工具设置（`settings.xml`）与产物设置可能变；解析失败只降级
   * （返回 settings 的静态部分），不让服务起不来。
   *
   * `java.configuration.runtimes` 只含选中的那一件 JDK（自动 = 托管 / 手动 = 用户），
   * 都标 default（spec §5.5）。
   *
   * @param root - 工作区根。
   * @param env - 与 spawn 同一份环境（票 05 起不读它：JDK 来自产物事实）。
   * @returns jdtls settings 对象。
   */
  async settingsFor(root: string, env: LanguageServiceEnv): Promise<Record<string, unknown>> {
    void env
    const buildSettings = await this.buildSettingsFor(root)
    const mavenUserSettings =
      typeof buildSettings?.['mavenUserSettings'] === 'string'
        ? (buildSettings['mavenUserSettings'] as string)
        : undefined
    const jdk = await this.jdkResolutionOf({ root, env: {} })
    const runtime = jdk.runtime
    return jdtlsSettings({
      ...(runtime === undefined ? {} : { jdkHome: runtime.home }),
      ...(mavenUserSettings === undefined ? {} : { mavenUserSettings }),
      runtimes: runtime === undefined ? [] : this.runtimesOfJdk(runtime),
      root,
    })
  }

  /**
   * 适配器：**服务本体**的安装候选（纯探测 —— 不联网、不写盘）。
   *
   * 票 05 起固定用 pin 那一条：不再按探测到的 JDK 主版本 / 项目目标挑（`15664a9`
   * 的选取语义退役）。核心安装器读不到适配器设置，所以设置里的 URL / sha256 覆盖项
   * 仍必须在这里（票 04 的「覆盖项保留」）落到候选上：非空 URL 换下载来源，非空
   * 哈希换校验值。
   *
   * 覆盖 sha256 会绕过清单的 pin 校验（ADR-0027 第 6 条）：这是用户为内网镜像显式
   * 承担的风险，默认路径永远用清单里的哈希。
   *
   * 关掉的服务不该被自动安装：核心只认 `requires`，所以把原因写满每一条候选。
   *
   * @param probe - 安装探测（票 05 起不参与选择；保留签名给核心）。
   * @returns 非空候选表（关闭时每条带 `requires`）。
   */
  private async installCandidates(probe: LanguageServiceInstallProbe): Promise<readonly ArtifactCandidate[]> {
    const candidates = jdtlsArtifactCandidates()
    const settings = this.settingsOf(probe.root)
    if (!settings.enabled) return candidates.map((candidate) => ({ ...candidate, requires: DISABLED_MESSAGE }))
    const downloadUrl = settings.downloadUrl.trim()
    const sha256 = settings.sha256.trim()
    if (downloadUrl === '' && sha256 === '') return candidates
    return candidates.map((candidate) => ({
      ...candidate,
      ...(downloadUrl === '' ? {} : { url: downloadUrl }),
      ...(sha256 === '' ? {} : { sha256 }),
    }))
  }

  /**
   * 适配器：**JDK 运行时**的安装候选（按 `probe.platform` / `probe.arch` 选）。
   *
   * 关掉的服务不该被自动安装：同 server 候选，把原因写满每一条。
   *
   * @param probe - 平台与架构（核心给的事实）。
   * @returns 该平台的一条 Temurin 候选；不认识的平台返回空数组。
   */
  private jdkInstallCandidates(probe: LanguageServiceInstallProbe): readonly ArtifactCandidate[] {
    const candidates = temurinInstallCandidates(probe)
    if (this.settingsOf(probe.root).enabled) return candidates
    return candidates.map((candidate) => ({ ...candidate, requires: DISABLED_MESSAGE }))
  }

  // ───────────────────────── 产物事实（inspect / 解析共用） ─────────────────────────

  /** 托管 JDK 的版本目录（`<runtimesRoot>/jdk/<pin>`；单测可注入根）。 */
  private managedJdkRoot(): string {
    const root = this.options.paths?.runtimesRoot?.() ?? join(ideHomeDirOf(homeDir()), 'runtimes')
    return temurinRuntimeRootOf(root)
  }

  /**
   * 一件产物的生效设置（`artifact()` 端口；旧宿主缺失 = builtin 默认）。
   *
   * 读不到一律降级成自动模式 / 空路径：设置坏掉不该把产物判成「手动」。
   *
   * @param root - 工作区根。
   * @param artifactId - 产物 id。
   * @returns 模式 + 手动路径（已 trim）。
   */
  private async artifactSettingsOf(root: string, artifactId: string): Promise<ResolvedArtifactSettings> {
    const port = this.options.artifactSettings?.()
    if (port === undefined) return { mode: 'auto', path: '' }
    try {
      const settings = await port.artifact(SERVICE_ID, root, artifactId)
      return {
        mode: settings.mode.value === 'manual' ? 'manual' : 'auto',
        path: settings.path.value.trim(),
      }
    } catch (cause) {
      this.log.warn(
        `java: reading the ${artifactId} artifact settings failed, using the builtin defaults: ${messageOf(cause)}`,
      )
      return { mode: 'auto', path: '' }
    }
  }

  /**
   * 选中的 jdtls 安装。
   *
   * - 手动模式：只用产物设置里的配置路径（空 = 未给出 = 不可用；不回退运行配置）；
   * - 自动模式：只扫托管新根 → 旧根（只读），**不读**配置路径（spec §5.1）。
   *
   * @param context - 工作区根（决定项目级设置覆盖）。
   * @returns 定位结果（失败时带可读原因 + hint）。
   */
  private async serverLookupOf(context: LspResolveContext): Promise<JdtlsLookup> {
    const artifact = await this.artifactSettingsOf(context.root, SERVER_ARTIFACT_ID)
    if (artifact.mode === 'manual') {
      /*
       * 手动模式只认产物设置给的那一条路径（`<serviceId>.server.path`，设置端口在它
       * 为空时已回退既有 `<serviceId>.path`）。**不再**回退运行配置的 `jdtlsPath`
       * （spec §2：server 产物只有这两个来源）；空路径 = 未给出，直接判不可用。
       */
      const configured = artifact.path
      if (configured === '') {
        return { ok: false, reason: MANUAL_SERVER_MISSING, hint: JDTLS_DOWNLOAD_HINT }
      }
      return locateJdtls({
        configuredPath: configured,
        cacheRoot: this.cacheRoot(),
        legacyRoots: [],
        platform: process.platform,
        fs: this.probeFs(),
      })
    }
    return locateJdtls({
      configuredPath: '',
      cacheRoot: this.cacheRoot(),
      legacyRoots: [jdtlsLegacyRoot(), languageServicesLegacyRoot()],
      platform: process.platform,
      fs: this.probeFs(),
    })
  }

  /**
   * 服务本体产物的状态事实。
   *
   * 自动模式：托管新根 / 旧安装根（只读）→ `managed`（旧根附 reason「legacy install
   * root」）；手动模式：配置路径 → `configured`（坏路径给带路径的可读原因）。
   *
   * @param context - 工作区根 + env（env 不参与）。
   * @returns 产物事实（永不抛）。
   */
  private async serverArtifactFact(context: LspResolveContext): Promise<LanguageServiceArtifactFact> {
    /*
     * 事实描述「磁盘上有没有这件产物」，与总开关无关：关掉服务只影响解析与安装
     * （安装候选会带 disabled 的 requires、`resolveServer` 直接 undefined），
     * 不让配置页把「已装但服务关着」误报成「未安装」。
     */
    const artifact = await this.artifactSettingsOf(context.root, SERVER_ARTIFACT_ID)
    const lookup = await this.serverLookupOf(context)
    if (!lookup.ok) {
      return {
        available: false,
        source: artifact.mode === 'manual' ? 'configured' : 'missing',
        reason: lookup.reason,
      }
    }
    const version = versionOfInstallRoot(lookup.location.root)
    const base: LanguageServiceArtifactFact = {
      available: true,
      path: lookup.location.root,
      ...(version === undefined ? {} : { version }),
      source: 'managed',
    }
    if (artifact.mode === 'manual') return { ...base, source: 'configured' }
    return lookup.source === 'legacy' ? { ...base, reason: 'legacy install root' } : base
  }

  /**
   * JDK 运行时产物的状态事实。
   *
   * - 自动模式：`<runtimes>/jdk/<pin>/`（`bin/java` 存在即可用；macOS 归档是 bundle
   *   形态时认 `<pin>/Contents/Home`；读得出 `release` 就带版本）→ `managed`；缺的时候
   *   reason 里写下载体积（配置页「未安装（… MB）」）。
   * - 手动模式：用户路径原样认（`jdkHomeOf` 只做路径归一，**不校验**存在性 / 版本 /
   *   `bin/java`）→ `configured`；读得到版本就带、读不到留空，**不做门槛**。
   *
   * @param context - 工作区根 + env（env 不参与）。
   * @returns 产物事实（永不抛）。
   */
  private async jdkArtifactFact(context: LspResolveContext): Promise<LanguageServiceArtifactFact> {
    const artifact = await this.artifactSettingsOf(context.root, TEMURIN_RUNTIME_ID)
    if (artifact.mode === 'manual') {
      if (artifact.path === '') return { available: false, source: 'missing', reason: MANUAL_JDK_MISSING }
      const home = jdkHomeOf(artifact.path)
      if (home === '') return { available: false, source: 'missing', reason: `manual mode: the configured JDK path ${artifact.path} is not a usable path` }
      const version = await javaVersionOfHome(home, this.probeFs())
      return {
        available: true,
        path: home,
        ...(version === undefined ? {} : { version }),
        source: 'configured',
      }
    }
    const root = this.managedJdkRoot()
    const fs = this.probeFs()
    const home = await managedJdkHomeIn(root, fs, process.platform)
    if (home === undefined) {
      const size = managedJdkSizeLabel()
      return {
        available: false,
        source: 'missing',
        reason:
          `the managed JDK runtime (Temurin ${TEMURIN_JDK_PIN.version}${size === undefined ? '' : `, ${size} download`}) ` +
          'is not installed; install the JDK artifact of the Java language service',
      }
    }
    const version = await javaVersionOfHome(home, fs)
    return {
      available: true,
      path: home,
      ...(version === undefined ? {} : { version }),
      source: 'managed',
    }
  }

  /**
   * jdk 产物事实 + 启动用的绝对路径（`<home>/bin/java[.exe]`）。
   *
   * **不读 env**：`java` 的路径只由产物事实决定（spec §5.1）；手动模式不检查
   * `bin/java` 是否存在 —— 坏路径交给子进程失败，失败消息里带的就是这个路径。
   *
   * @param context - 工作区根 + env（env 不参与）。
   * @returns 事实 + 运行时（JDK 不可用时只有事实）。
   */
  private async jdkResolutionOf(
    context: LspResolveContext,
  ): Promise<{ readonly fact: LanguageServiceArtifactFact; readonly runtime?: JavaRuntimeFacts }> {
    const fact = await this.jdkArtifactFact(context)
    if (!fact.available || fact.path === undefined) return { fact }
    const home = jdkHomeOf(fact.path)
    if (home === '') return { fact }
    const major = javaMajorOf(fact.version)
    return {
      fact,
      runtime: {
        path: javaExecutableIn(home, process.platform),
        home,
        ...(fact.version === undefined ? {} : { version: fact.version }),
        ...(major === undefined ? {} : { major }),
      },
    }
  }

  /**
   * 选中的 JDK → `java.configuration.runtimes`（**只含这一件**，标 default）。
   *
   * @param runtime - 选中的 JDK。
   * @returns jdtls 的 runtimes 数组（版本读不到时为空）。
   */
  private runtimesOfJdk(
    runtime: JavaRuntimeFacts,
  ): readonly { readonly name: string; readonly path: string; readonly default?: true }[] {
    const entry: JdkRuntime = {
      path: runtime.home,
      ...(runtime.major === undefined ? {} : { major: runtime.major }),
      ...(runtime.version === undefined ? {} : { version: runtime.version }),
    }
    return configurationRuntimesOf([entry], runtime.home)
  }

  /** 构建工具贡献的 LSP 设置（core 回调；失败降级 undefined）。 */
  private async buildSettingsFor(root: string): Promise<Readonly<Record<string, unknown>> | undefined> {
    const callback = this.options.buildSettingsFor
    if (callback === undefined) return undefined
    try {
      return await callback(root)
    } catch (cause) {
      this.log.warn(`java: build-tool lspSettings failed for ${root}: ${messageOf(cause)}`)
      return undefined
    }
  }

  /**
   * fs 探测：优先插件 ctx.fs（真实宿主的后端），否则 Node fs（本机绝对路径同样成立）。
   *
   * @returns 探测能力。
   */
  private probeFs(): ProbeFs {
    const provided = this.options.fs?.() as unknown as (FsLike<unknown> & Partial<ProbeFs>) | undefined
    if (provided !== undefined) {
      // 单测直接注入 `ProbeFs`（内存 fs）：形状自足，不需要包 FsLike 适配。
      if (typeof provided.exists === 'function' && typeof provided.listDir === 'function') {
        return provided as ProbeFs
      }
      const fs = provided as FsLike<unknown>
      const resolve = async (path: string): Promise<unknown> => fs.resolve(path, { cwd: homeDir() })
      return {
        exists: async (path: string): Promise<boolean> => {
          try {
            return (await fs.stat(await resolve(path))) !== undefined
          } catch {
            return false
          }
        },
        listDir: async (path: string): Promise<readonly string[]> => {
          try {
            return (await fs.listDir(await resolve(path))).map((entry) => entry.name)
          } catch {
            return []
          }
        },
        readText: async (path: string): Promise<string | undefined> => {
          try {
            return await fs.readText(await resolve(path))
          } catch {
            return undefined
          }
        },
      }
    }
    return {
      exists: async (path: string): Promise<boolean> => {
        try {
          return (await stat(path)) !== undefined
        } catch {
          return false
        }
      },
      listDir: async (path: string): Promise<readonly string[]> => {
        try {
          return await readdir(path)
        } catch {
          return []
        }
      },
      readText: async (path: string): Promise<string | undefined> => {
        try {
          return await readFile(path, 'utf8')
        } catch {
          return undefined
        }
      },
    }
  }
}

/** 工作区根归一（反斜杠 → `/`、去尾斜杠）。 */
function normalizeRoot(root: string): string {
  const normalized = root.replaceAll('\\', '/').replace(/\/+$/u, '')
  return normalized === '' ? '/' : normalized
}

/**
 * 安装根目录名 → jdtls 版本（`1.54.0-202511200503`）。
 *
 * 只认"看起来像版本"的目录名（数字开头）；显式配置成 `/opt/jdtls` 时给 undefined
 * （不猜）。
 * @param root - 安装根。
 * @returns 版本或 undefined。
 */
function versionOfInstallRoot(root: string): string | undefined {
  const name = root.replace(/[/\\]+$/u, '').split(/[/\\]/u).at(-1) ?? ''
  return /^\d/.test(name) ? name : undefined
}

/** 仅供测试/诊断：把定位层需要的探测类型暴露成可注入的类型别名。 */
export type { ProbeFs }

/**
 * 托管 JDK 的 home（归档剥掉顶层目录后的布局因平台而异）。
 *
 * Linux / Windows 的 Temurin 归档剥完是 `<root>/bin/java`；macOS 是 bundle 形态
 * `<root>/Contents/Home/bin/java`。2026-12-09 的真实网络 E2E 抓到过这个 bug：安装
 * 成功但 `inspect` 只按 `<root>/bin/java` 判定 → macOS 上 A1 被判成未安装。
 *
 * @param root - 托管版本目录（`<runtimes>/jdk/<pin>/`）。
 * @param fs - 探测能力。
 * @param platform - 平台（决定可执行文件名）。
 * @returns JDK home（无尾斜杠）；两种布局都没有时 undefined。
 */
async function managedJdkHomeIn(
  root: string,
  fs: ProbeFs,
  platform: string = process.platform,
): Promise<string | undefined> {
  const flat = root.replace(/[/\\]+$/u, '')
  if (await fs.exists(javaExecutableIn(flat, platform))) return flat
  const bundle = `${flat}/Contents/Home`
  if (await fs.exists(javaExecutableIn(bundle, platform))) return bundle
  return undefined
}
