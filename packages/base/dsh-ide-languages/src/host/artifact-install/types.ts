/**
 * 受管语言服务器产物安装器的本地类型（W8）。
 *
 * 这里**刻意不** import 已删除的 `@zhangzhian/dsh-ide-shared/language-service`：
 * 旧 v1 安装计划的形状（artifact / package 两种 kind、候选与包管理器字段）原样
 * 本地化，只有 v2 声明 `ArtifactInstallSpec` 继续复用 shared 的 `language-v2`。
 * 安装策略 / 审批 / 语言服务注册都与本目录无关 —— 这里只保留执行能力。
 */
import type { ArtifactInstallSpec } from '@zhangzhian/dsh-ide-shared/language-v2'

/** 与子进程 / 候选探测共用的环境快照（值允许缺席）。 */
export type ManagedArtifactEnv = Readonly<Record<string, string | undefined>>

/** v2 provider 声明的安装规格（shared `language-v2` 的 `ArtifactInstallSpec`）。 */
export type ManagedArtifactInstallSpec = ArtifactInstallSpec

/**
 * 一次安装的目标槽位（一个执行者、两个槽位）。
 *
 * - `server`：服务本体，落 `<ideHome>/language-servers/<serviceId>/<version>/`；
 * - `runtime`：运行环境，落 `<ideHome>/runtimes/<artifactId>/<version>/`。
 */
export type ManagedArtifactSlot =
  | { readonly scope: 'server'; readonly serviceId: string }
  | { readonly scope: 'runtime'; readonly artifactId: string }

/** 候选选择探测的输入（纯读；候选函数不得写盘 / 联网）。 */
export interface ManagedArtifactInstallProbe {
  /** 工作区根（channels 传进来的 root；安装根永远在 IDE 数据根下）。 */
  readonly root: string
  /** 与安装子进程同一份环境快照。 */
  readonly env: ManagedArtifactEnv
  /** 宿主平台（`process.platform` 的取值）。 */
  readonly platform: string
  /** 宿主架构（`process.arch` 的取值）。 */
  readonly arch: string
}

/** 一条归档安装候选（pin 清单里的精确版本 / URL / sha256 / 归档格式）。 */
export interface ManagedArtifactCandidate {
  /** 精确版本（写进版本目录名、回执与台账）。 */
  readonly version: string
  /** 整包下载地址（http/https）。 */
  readonly url: string
  /** 整包 sha256（64 位 hex；下载完成后再按文件重算）。 */
  readonly sha256: string
  /** 归档格式；`none` 表示下载物本身就是产物文件。 */
  readonly archive: 'tar.gz' | 'zip' | 'none'
  /** 同一字节内容的备选源（顺序即回退顺序；`url` 仍是首选源）。 */
  readonly mirrors?: readonly string[]
  /** 解包后可执行文件的相对路径（必须在版本目录内；省略 = 不额外复核）。 */
  readonly executable?: string
  /** 有值时跳过该候选；全部跳过时把第一条的 reason 给用户。 */
  readonly requires?: string
  /** 下载体积（pin 元数据；安装器原样透传）。 */
  readonly sizeBytes?: number
  /** 解包后剥掉顶层目录的层数（省略 = 不剥）。 */
  readonly stripComponents?: number
  /** 发行包许可（pin 元数据；写进 runtime 槽位的 `runtime.json`）。 */
  readonly license?: string
}

/** 归档安装计划（整包分发、自带固定哈希）。 */
export interface ManagedArtifactArchivePlan {
  readonly kind: 'artifact'
  readonly verification: 'sha256'
  readonly candidates: (
    probe: ManagedArtifactInstallProbe,
  ) => Promise<readonly ManagedArtifactCandidate[]>
}

/** 包管理器安装计划支持的包管理器名字（运行时 allow-list 在 package-manager.ts）。 */
export type ManagedArtifactPackageManager = string

/** 声明式 npm `overrides`（包名 → 精确 registry 版本 + 必填理由）。 */
export interface ManagedArtifactPackageOverrides {
  readonly packages: Readonly<Record<string, string>>
  readonly reason: string
}

/** 包管理器安装计划的公共字段。 */
interface ManagedArtifactPackagePlanCommon {
  readonly kind: 'package'
  readonly manager: ManagedArtifactPackageManager
  readonly package: string
  readonly version: string
  readonly bin: string
  readonly sizeBytes?: number
  readonly license?: string
  readonly overrides?: ManagedArtifactPackageOverrides
}

/**
 * 包管理器安装计划（与旧 v1 安装计划的两种校验档逐字段一致）：
 * - `root-sha256`：安装器自己下根包 tarball、校验后再交给包管理器；
 * - `manager`：只做精确版本 + `--ignore-scripts` + 装完读回校验，必须留理由。
 */
export type ManagedArtifactPackagePlan =
  | (ManagedArtifactPackagePlanCommon & {
      readonly verification: 'root-sha256'
      readonly integrity: { readonly url: string; readonly sha256: string }
      readonly reason?: never
    })
  | (ManagedArtifactPackagePlanCommon & {
      readonly verification: 'manager'
      readonly reason: string
      readonly integrity?: never
    })

/** 一条可被执行的本地安装计划。 */
export type ManagedArtifactInstallPlan = ManagedArtifactArchivePlan | ManagedArtifactPackagePlan

/** 安装进度（UI 可选消费；字段与旧安装进度兼容并补充 `phase`）。 */
export interface ManagedArtifactInstallProgress {
  /** 当前阶段（`downloading` / `extracting` / `installing` / `done`）。 */
  readonly phase?: string
  /** 0–100；没有 Content-Length 时省略。 */
  readonly percent?: number
  /** 已接收字节。 */
  readonly receivedBytes?: number
  /** 总字节（服务端给了 Content-Length 才有）。 */
  readonly totalBytes?: number
  /** 当前动作的人话（英文，核心消息）。 */
  readonly message?: string
  /** 正在装哪件产物（仅 runtime 槽位自动带；server 槽位保持旧形状）。 */
  readonly artifactId?: string
}

/** 一次安装请求。 */
export interface ManagedArtifactInstallRequest {
  /** 装到哪个槽位（决定落位根、锁与 `runtime.json` 回执）。 */
  readonly slot: ManagedArtifactSlot
  /** 工作区根（只用于候选探测；安装根永远在 IDE 数据根下，绝不写项目目录）。 */
  readonly root: string
  /** 与子进程同一份环境（脱敏与候选探测都用它）；`DSH_IDE_HOME` 可覆盖数据根。 */
  readonly env: ManagedArtifactEnv
  /** v2 `LanguageServerArtifact.auto.install` 的声明。 */
  readonly install: ManagedArtifactInstallSpec
  /** 取消信号（贯穿等锁、下载与子进程）。 */
  readonly signal?: AbortSignal
  /** 进度回调（安装器不抛：失败都走 outcome）。 */
  readonly onProgress?: (progress: ManagedArtifactInstallProgress) => void
}

/** 安装结果（不抛；失败给可读 message，取消走 `cancelled` 独立分支）。 */
export interface ManagedArtifactInstallOutcome {
  readonly ok: boolean
  /** 固定失败码；取消没有 code（取消不是安装失败）。 */
  readonly code?: 'install-failed' | 'not-installed'
  readonly message?: string
  readonly version?: string
  readonly source?: string
  readonly sha256?: string
  /** 同一槽位 / 版本已装好：走快速路径，没有下载 / 落盘 / 重写台账。 */
  readonly alreadyInstalled?: boolean
  /** 安装根里的版本目录（成功或已安装时给）。 */
  readonly path?: string
  /** 用户取消（不写台账、不写回执、不动旧版本）。 */
  readonly cancelled?: boolean
}

/** 日志端口（与 shared 的 `DevtoolsLog` 同形；默认静默）。 */
export interface ManagedArtifactLogPort {
  info(message: string): void
  warn(message: string): void
  debug(message: string): void
}

/** 安装后复核用的只读文件系统探测面（注入便于单测）。 */
export interface ManagedArtifactProbeFs {
  exists(path: string): Promise<boolean>
  /** 读文本文件；读不到（不存在 / 权限 / 编码）返回 undefined。 */
  readText(path: string): Promise<string | undefined>
}

/** 一次性安装子进程的最小句柄形状。 */
export interface ManagedArtifactInstallProcessHandle {
  readonly done: Promise<{
    readonly exitCode: number | null
    readonly signal?: string | null
  }>
  readonly collected?: {
    readonly stdout?: { readFrom(offset: number): { readonly text: string } }
    readonly stderr?: { readFrom(offset: number): { readonly text: string } }
  }
  terminate(): void
}

/** 安装子进程 spawn 的参数（argv 数组、绝不经 shell；env 为本次请求的完整环境）。 */
export interface ManagedArtifactInstallSpawnSpec {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly stdio: {
    readonly stdin: 'ignore'
    readonly stdout: { readonly maxBytes: number }
    readonly stderr: { readonly maxBytes: number }
  }
  readonly graceMs: number
  /** 本次子进程环境（可选：旧形状的端口实现可以忽略）。 */
  readonly env?: ManagedArtifactEnv
}

/** 一次性安装子进程端口（包管理器 / 平台 tar 用）。 */
export interface ManagedArtifactInstallSubprocessPort {
  spawn(spec: ManagedArtifactInstallSpawnSpec): ManagedArtifactInstallProcessHandle
}

/** 安装器依赖（全部可注入；缺省用 Node 默认实现，测试全部可替换）。 */
export interface ManagedArtifactInstallerDeps {
  /** 包管理器 / 解包子进程端口；缺省 = Node `child_process.spawn` 实现。 */
  readonly subprocess?: ManagedArtifactInstallSubprocessPort
  /** 日志（锁接管、记录写失败这类不该打断安装的事实）；缺省静默。 */
  readonly log?: ManagedArtifactLogPort
  /** 注入的 fetch（测试用；默认全局 fetch）。 */
  readonly fetchImpl?: typeof fetch
  /** 装完复核用的文件系统探测面；缺省真实文件系统。 */
  readonly fs?: ManagedArtifactProbeFs
  /** 用户主目录（默认 `homedir()`；测试注入临时目录）。 */
  readonly homeDir?: string
  /**
   * 与 `request.env` 叠加为本次安装的有效环境（本项优先）：决定 IDE 数据根
   * （`DSH_IDE_HOME` 可覆盖 `<home>/.dsh/dshIDE`），也用于候选探测、子进程与脱敏。
   *
   * 两者都没有 `DSH_IDE_HOME` 时用 `<home>/.dsh/dshIDE`。测试固定数据根可只给这一项。
   */
  readonly env?: ManagedArtifactEnv
  /** 时钟（安装记录的时间戳与锁的过期判定）。 */
  readonly now?: () => number
  /** 等锁上限（默认 5 分钟）。 */
  readonly lockTimeoutMs?: number
  /** 超过这个时长视为残留锁（默认 30 分钟；测试可注入）。 */
  readonly staleLockMs?: number
  /** 等锁轮询间隔（默认 50ms；测试可缩短）。 */
  readonly lockPollMs?: number
  /** 内置 zip 解包的解压体积上限（默认 2 GiB；测试可压小以验证防炸弹）。 */
  readonly maxUncompressedArchiveBytes?: number
}

/** 安装器（`createManagedArtifactInstaller` 的返回值）。 */
export interface ManagedArtifactInstaller {
  install(request: ManagedArtifactInstallRequest): Promise<ManagedArtifactInstallOutcome>
}

/**
 * 运行环境回执（`runtimes/<artifactId>/<version>/runtime.json`）。
 *
 * 写在暂存目录里、整个目录原子 `rename` 之后才对读者可见；server 槽位不写。
 * `license` 是 pin 元数据（发行方自己的许可标识），安装器原样写入、不推断。
 */
export interface ManagedArtifactRuntimeReceipt {
  readonly artifactId: string
  readonly version: string
  readonly source: string
  readonly sha256?: string
  readonly at: number
  readonly license?: string
  readonly manager?: string
  readonly package?: string
}

/** 一条安装记录（`<ideHome>/registry.json`；服务与运行环境同账）。 */
export interface ManagedArtifactInstallRecord {
  readonly scope: 'server' | 'runtime'
  readonly ownerId: string
  readonly version: string
  readonly source: string
  readonly sha256?: string
  readonly at: number
  readonly ok: boolean
  readonly message?: string
}
