/**
 * `ctx.git` —— git 服务（阶段 7：多仓库 + 远程 + 完整图形化操作）。
 *
 * **workspace root 从哪来**：不用 `process.cwd()`（设计文档第 17 条禁掉）。
 * 每个 Remote 端点的第一个参数都叫 `workspaceFileScope`，网关的 SRC 回退会按名字
 * 命中 `dsh-api-workspace-files` 注册的 lookup（`parameter: 'workspaceFileScope'`,
 * `wire: 'workspaceFileScopeId'`），把线上的 session id 换成
 * `{ sessionId, workspaceRoot }`。客户端只需要把 session id 传上来。
 *
 * ⚠️ 参数名是**线上契约**：SRC 回退从函数源码里抠参数名，改名即断链。
 * 阶段 7 起每个端点多了第二个参数 `repo` —— 仓库相对工作区根的路径
 * （工作区根本身是仓库时是空串）。它同样是线上契约。
 *
 * ## 这一层要守的纪律（阶段 2 定下，阶段 7 继续）
 *
 * 1. **argv 数组，永不经过 shell** —— 路径与分支名原样传给 git
 * 2. **每个路径前面先垫 `--`** —— 否则叫 `-f` 的文件会被当成选项
 * 3. **写之前先拿一次快照做分类** —— `discard` 拒绝未跟踪文件、
 *    `deleteUntracked` 拒绝已跟踪文件，客户端点错了也伤不到数据
 * 4. **所有写操作串行** —— 并发 `git add` 会抢 `.git/index.lock`
 * 5. **引用名先过 `assertRef`** —— `git switch -- --foo` 这种分隔不存在，
 *    以 `-` 开头的引用名只能提前挡掉
 *
 * ## 凭据（阶段 7 新增）
 *
 * git 子进程没有终端，`GIT_TERMINAL_PROMPT=0` 让它**立刻失败**而不是卡住，
 * 失败被 `classifyGitFailure` 认成 `auth-required` / `auth-failed`，
 * 客户端弹凭据框。填完之后有两条路：
 *
 * - **只记这次会话**：凭据留在 `sessionCredentials` 里，后续网络命令用
 *   `-c credential.helper=` + 一个内联 helper 从环境变量读 —— 不落盘、不改配置
 * - **记住**：`git credential approve` 交给系统的凭据管理器（macOS 是
 *   `osxkeychain`）。没配 helper 时我们会先设一个，并在结果里说清楚
 */
import { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-fs'
// ── 只为拉进模块增强（纯类型，运行时不留导入）：
//    `llm` / `sessions` / `sessionProjections` / `agentDefaultModel` 挂到 Context 上，
//    以及 `modelSelection` 这个 projection key 的类型（由 api-session-controller 声明）。
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { GitConfig } from './config.js'
import { createDevtoolsLog, type DevtoolsLog } from '@zhangzhian/dsh-ide-shared/log'
import { createWake } from '@zhangzhian/dsh-ide-shared/wake'
import { workspaceRootOf } from '@zhangzhian/dsh-ide-shared/workspace-scope'
import { oneShotText as generateOneShotText, sessionModelRoutesFromHost } from '@zhangzhian/dsh-ide-shared/llm'
import { GitRunner, GitError, type GitRunRecord, type GitRunResult } from './runner.js'
import { invalidRepoPaths } from '@zhangzhian/dsh-ide-shared/repo-paths'
import { commitSteps, type GitCommitFlags } from './commit.js'
import {
  DEFAULT_COMMIT_MESSAGE_PROMPT,
  buildCommitMessagePrompt,
  formatStatLine,
  formatStatTotal,
  formatStatusFile,
  normalizeCommitMessage,
  numstatTarget,
  parseNumstat,
  pickModelRoute,
  renderDiffSection,
  resolveCommitDiffBudget,
  resolveCommitPrompt,
  type AiModelRoute,
  type CommitMessageContext,
} from './commit-message.js'
import {
  openCommitMessageStore,
  reviveCommitMessageSettings,
  type CommitMessageStore,
  type StoredCommitMessageSettings,
} from './commit-message-store.js'
import { openGitPathStore, type GitPathStore } from './git-path-store.js'
import { discoverRepos, baseName, type RepoDiscovery } from './repos.js'
import {
  parseStatusV2,
  groupStatus,
  type GitStatusSnapshot,
  type GitStatusGroups,
  type GitFileStatus,
} from './status.js'
import { parseUnifiedDiff, parseNameStatus, diffTotals, synthesizeAddedFile } from './diff.js'
import { classifyGitFailure, isIndexLockFailure, knownFailure, parseRemoteUrl, pushRejectedHint, type FailureContext, type RemoteHint } from './failures.js'
import type {
  GitFileDiff,
  GitDiagnostics,
  GitStatusFrame,
  GitCommandOutcome,
  GitBranch,
  GitBranchSummary,
  GitRepoFrame,
  GitRepoState,
  GitWorkspaceFrame,
  GitRemote,
  GitStashEntry,
  GitTag,
  GitCommit,
  GitCommitFile,
  GitCommandLogEntry,
  GitIdentity,
  GitPullMode,
  GitPatchDirection,
  GitStepOutcome,
  GitFailureKind,
  GitAuthRequest,
  GitCommitMessageRequest,
  GitCommitMessageResult,
  GitCommitMessageSettings,
  GitCommitMessageSettingsKey,
  GitCommitMessageSettingsPatch,
  GitCommitMessageCatalog,
  GitCommitMessageProvider,
  GitCommitMessageModel,
  GitCommitMessageReasoning,
  GitCommitMessageEffort,
  GitCommitMessageRoute,
  GitPathSettings,
  GitPathSettingsPatch,
} from './contract.js'

export type {
  GitFileDiff,
  GitDiagnostics,
  GitStatusFrame,
  GitCommandOutcome,
  GitBranch,
  GitBranchSummary,
  GitRepoFrame,
  GitRepoState,
  GitWorkspaceFrame,
  GitRemote,
  GitStashEntry,
  GitTag,
  GitCommit,
  GitCommitFile,
  GitCommandLogEntry,
  GitIdentity,
  GitPullMode,
  GitPatchDirection,
  GitCommitMessageRequest,
  GitCommitMessageResult,
  GitCommitMessageSettings,
  GitCommitMessageSettingsKey,
  GitCommitMessageSettingsPatch,
  GitCommitMessageCatalog,
  GitCommitMessageRoute,
  GitCommitMessageRouteSource,
  GitCommitMessageReasoning,
  GitCommitMessageEffort,
  GitPathSettings,
  GitPathSettingsPatch,
} from './contract.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** git 能力（读写 + 多仓库 + 远程）。 */
    git: GitService
  }
}

/** 与 git 有关、值得报告"有没有被清洗掉"的环境变量。 */
const GIT_RELEVANT_ENV = [
  'SSH_AUTH_SOCK',
  'GIT_SSH_COMMAND',
  'GIT_ASKPASS',
  'GIT_CONFIG_GLOBAL',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
] as const

/** 「Git 输出」保留多少条命令记录。 */
const COMMAND_LOG_LIMIT = 200

/** 用户层能覆盖的键，按界面顺序（`customizedKeys` 的顺序稳定）。 */
const COMMIT_MESSAGE_SETTING_KEYS = ['enabled', 'provider', 'model', 'reasoningEffort', 'prompt'] as const

/**
 * 用户层补丁里实际有覆盖的键。
 *
 * 只看记录里**有没有这个键**，不看值是否等于 loader 默认：存过 = 覆盖。
 *
 * @param stored - 用户层补丁；没存过时 undefined。
 * @returns 有序的键列表。
 */
function customizedKeysOf(stored: StoredCommitMessageSettings | undefined): GitCommitMessageSettingsKey[] {
  if (stored === undefined) return []
  return COMMIT_MESSAGE_SETTING_KEYS.filter((key) => stored[key] !== undefined)
}

/**
 * 写命令撞上 `.git/index.lock` 时最多再试几次。
 *
 * 撞锁有两个来源：
 * 1. **外部进程**（终端 / IDE / 另一个工具）正在写同一个仓库 —— 等几十毫秒就好；
 * 2. 我们自己的读刷新（`git status`）曾经会写回索引 —— 现在 `GitRunner` 用
 *    `GIT_OPTIONAL_LOCKS=0` 从根上关掉了这条路径，但用户的 git 可能是旧版本、
 *    或者有 hook 在跑，所以重试仍值得留。
 *
 * 重试是安全的：index.lock 建不出来时命令**还没开始跑**，不会出现"其实已经提交了
 * 又重试一次"。
 */
const LOCK_RETRY_ATTEMPTS = 3
/** 每次重试前的退避（毫秒）：60 → 160，再加一点抖动避免两个写操作同步重试。 */
const LOCK_RETRY_DELAYS_MS = [60, 160] as const

/** 一次会话凭据。 */
interface SessionCredential {
  readonly username: string
  readonly password: string
}

/**
 * 单次读取一个文件补丁的内存上限。
 *
 * 与**预算**（`resolveCommitDiffBudget`）是两回事：预算决定"进不进提示词"，
 * 这个决定"读不读得完"。读不完（超过 512 KiB 的单个文件）时连片段都不给 ——
 * 宿主保留的是流的**尾部**，半个 hunk 会让模型以为那就是全部改动，比明说
 * "这个文件没给"更糟。512 KiB > 预算上限（384 KiB），所以"能进提示词的文件"
 * 一定读得完整，不会被这条内存上限误伤。
 */
const COMMIT_MESSAGE_MAX_FILE_READ_BYTES = 512 * 1024

/**
 * 问适配器"这个模型的上下文窗口多大"的超时（毫秒）。
 *
 * 绝大多数适配器是本地查表（微秒级），但有的会联网发现模型 —— 那次查询**绝不能**
 * 拖着生成不放。超时/失败都按"窗口未知"处理（回落到固定的兜底预算），提示词照发。
 */
const COMMIT_MESSAGE_MODEL_INFO_TIMEOUT_MS = 3000

/**
 * 先整份读 diff 时的内存上限。
 *
 * 一次提交的 diff 通常远小于它；只有真的这么大时才退回"逐文件取"。
 */
const COMMIT_MESSAGE_MAX_READ_BYTES = 4 * 1024 * 1024

/** 改动统计最多列多少个文件（再多就只报总数 —— 统计本身也不能撑爆提示词）。 */
const COMMIT_MESSAGE_MAX_STAT_FILES = 200

/**
 * 生成提交信息时最多带几个未跟踪文件的正文（它们是"全部提交"的一部分）。
 *
 * 每带一个就要单独跑一次 `git diff --no-index`（未跟踪文件不在 `git diff` 里），
 * 所以留一条"最多跑几次"的线；但 20 太紧 —— 大改动时十个新文件 + 十处改动就会
 * 撞上，界面又变成"只带了一部分"。真正管总量的是字节预算（循环里随时会因为
 * `used >= 预算` 收工）。
 */
const COMMIT_MESSAGE_MAX_UNTRACKED_FILES = 100

/** 生成提交信息时最多带几条历史提交标题（只用于对齐语言与风格）。 */
const COMMIT_MESSAGE_HISTORY_COUNT = 10

/**
 * 生成提交信息的输出上限（token）。
 *
 * ⚠️ **别按"提交信息很短"往下调**：推理型适配器把思考 token 也算在这个额度里，
 * 1200 会被思考吃掉一大半，正文写到一半就断 —— 那正是用户看到的"内容不全被截取"。
 * 4096 在大改动（几十条要点）时仍可能被思考和正文一起吃满，所以给到 8192 ——
 * 这只是**上限**，不会让模型多写一个字，只有真的写到那儿才会用上。
 * 啰嗦与否由提示词管（默认提示词明确禁止多余输出），这里只负责"别让正文被挤掉"。
 */
const COMMIT_MESSAGE_MAX_OUTPUT_TOKENS = 8192

/** 生成提交信息的超时（毫秒）。模型卡住时必须能自己收场，不能永远占着按钮。 */
const COMMIT_MESSAGE_TIMEOUT_MS = 90_000

/**
 * 把一段补丁裁到 `maxBytes` 以内，**保留头部**。
 *
 * ⚠️ 必须留头部：`diff --git` / `index` / `---` / `+++` / `@@` 全在前面，砍掉之后
 * 剩下的对模型就是一堆无主文本。宿主自己的流上限保留的是**尾部**，所以这里绝不把
 * "读到的片段"直接当补丁用 —— 要么完整给，要么自己按行裁并说清裁了多少。
 *
 * @param text - 完整补丁文本。
 * @param maxBytes - 预算（UTF-8 字节）。
 * @returns 裁过的文本、保留的行数与被砍掉的行数。
 */
function clipPatch(
  text: string,
  maxBytes: number,
): { text: string; keptLines: number; clippedLines: number } {
  const lines = text.split('\n')
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, keptLines: lines.length, clippedLines: 0 }
  }
  const kept: string[] = []
  let used = 0
  for (const line of lines) {
    const size = Buffer.byteLength(line, 'utf8') + 1
    if (used + size > maxBytes) break
    kept.push(line)
    used += size
  }
  return { text: kept.join('\n'), keptLines: kept.length, clippedLines: lines.length - kept.length }
}

/** 状态比较用的签名：分支 + ahead/behind + 每个文件的两位状态与路径。 */
function signatureOf(snapshot: GitStatusSnapshot): string {
  const files = snapshot.files
    .map((file) => `${file.index}${file.worktree}\u0000${file.path}\u0000${file.origPath ?? ''}`)
    .join('\u0001')
  const { head, upstream, ahead, behind, oid } = snapshot.branch
  return [oid ?? '', head ?? '', upstream ?? '', String(ahead), String(behind), files].join('\u0002')
}

/** 整个工作区的签名：仓库列表 + 每个仓库的状态签名 + 未收尾操作。 */
function workspaceSignature(frame: GitWorkspaceFrame): string {
  return frame.repos
    .map((entry) => {
      const state = entry.state
      const stateKey =
        state === undefined
          ? ''
          : `${String(state.merging)}${String(state.rebasing)}${String(state.cherryPicking)}`
      return [
        entry.repo.id,
        entry.error ?? '',
        entry.frame === undefined ? '' : signatureOf(entry.frame.snapshot),
        stateKey,
      ].join('\u0003')
    })
    .join('\u0004')
}

/**
 * 限流并发 `map`：结果顺序与输入一致，同时最多 `limit` 个任务在跑。
 *
 * 为什么不用 `Promise.all(items.map(...))`：多仓库工作区里每个仓库要跑
 * `git status` + `git rev-parse`，一次全放出去会瞬间 fork 出几十个 git 进程。
 * 也不用串行 for-await：7 个仓库就是 7 倍延迟，面板打开那一下肉眼可见地慢。
 * @param items - 输入。
 * @param limit - 并发上限（≤0 视作 1）。
 * @param task - 单个任务。
 * @returns 与输入同序的结果数组。
 */
async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from(
    { length: Math.max(1, Math.min(Math.max(1, limit), items.length)) },
    async () => {
      for (;;) {
        const index = cursor
        cursor += 1
        if (index >= items.length) return
        const item = items[index]
        if (item === undefined) continue
        results[index] = await task(item)
      }
    },
  )
  await Promise.all(workers)
  return results
}

/**
 * 从 `%(upstream:track)` 里读一个计数。
 *
 * 格式是 `[ahead 1, behind 2]`、`[gone]` 或空串；`ahead`/`behind` 可能只出现一个。
 * @param track - for-each-ref 给出的 track 串。
 * @param key - `ahead` 或 `behind`。
 * @returns 数字；没有该段时为 0。
 */
function readTrack(track: string, key: 'ahead' | 'behind'): number {
  const match = new RegExp(`${key} (\\d+)`).exec(track)
  return match === null ? 0 : Number(match[1])
}

/**
 * 把一个命令结果折成多步操作里的一步。
 *
 * `steps` 只回答"这一步怎么样"，但 `detail` / `failure` / `auth` 一个都不能丢：
 * 界面靠 `failure` 决定错误块里给哪个下一步按钮，靠 `detail` 展开 git 的原始输出。
 * @param label - 步骤名（`Fetch` / `Pull` / `Push`）。
 * @param outcome - 该步骤的结果。
 * @returns 步骤结论。
 */
function toStep(label: string, outcome: GitCommandOutcome): GitStepOutcome {
  return {
    label,
    ok: outcome.ok,
    summary: outcome.summary,
    ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
    ...(outcome.failure === undefined ? {} : { failure: outcome.failure }),
    ...(outcome.auth === undefined ? {} : { auth: outcome.auth }),
  }
}

/**
 * 引用名 / 分支名 / 远端名的合法性检查。
 *
 * `git switch -- <name>` 这种"用 `--` 分隔"的写法在 switch / branch / merge 上
 * **不存在**，所以以 `-` 开头的名字会被 git 当成选项。合法的引用名本来也不该
 * 这么起（`git check-ref-format` 也拒绝），所以直接挡掉。
 * @param value - 待检名字。
 * @param label - 出错时的中文标签。
 * @returns 拒绝原因；合法时 undefined。
 */
function assertRef(value: string, label: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed === '') return `${label} cannot be empty`
  if (trimmed.startsWith('-')) return `${label} cannot start with -`
  if (trimmed.includes('..')) return `${label} cannot contain ..`
  if (/[\s~^:?*[\\]/.test(trimmed)) return `${label} contains characters git does not allow`
  if (trimmed.endsWith('.lock')) return `${label} cannot end with .lock`
  return undefined
}

/**
 * git 服务。
 *
 * 读：`diagnostics` / `workspace` / `workspaceStream` / `diff` / `branches` /
 * `remotes` / `stashList` / `tags` / `history` / `commandLog` / `identity`。
 * 写：暂存、提交、分支、远程、合并、变基、stash、tag、凭据、初始化。
 */
export class GitService extends TypertRemoteService {
  static inject = ['typert', 'subprocess', 'fs']

  /**
   * 当前活着的状态流条数。
   *
   * 面板每次挂载都会开一条流，页签关掉/页面刷新时应该关掉。这个计数是为了让
   * "流泄漏"这件事在终端上**看得见** —— 泄漏的表现只是每 3 秒白跑一次
   * `git status`，不看这个数根本发现不了。
   */
  private static activeStreams = 0

  private readonly runner: GitRunner
  private readonly log: DevtoolsLog

  /** 写操作的串行链：并发写会抢 `.git/index.lock`。 */
  private queue: Promise<unknown> = Promise.resolve()

  /** 命令记录（「Git 输出」视图）。最新的在最后。 */
  private readonly commands: GitCommandLogEntry[] = []
  private commandSeq = 0

  /** 只在本进程内存里活着的凭据，key = `protocol://host`。 */
  private readonly sessionCredentials = new Map<string, SessionCredential>()

  /** AI 提交信息的用户设置存储；`storageDomain` 不可用时是 undefined（退回纯内存）。 */
  private commitMessageStore: CommitMessageStore | undefined

  /** 用户保存过的 AI 设置；undefined = 用 loader 配置里的默认值。 */
  private commitMessageOverride: StoredCommitMessageSettings | undefined

  /** Git 路径的用户设置存储；`storageDomain` 不可用时是 undefined（退回纯内存）。 */
  private gitPathStore: GitPathStore | undefined

  /** 用户保存过的 Git 路径；undefined = 自动查找。 */
  private gitPathOverride: string | undefined

  /**
   * @param ctx - 承载 subprocess / fs 的 host 上下文。
   * @param config - 插件配置。
   */
  constructor(
    ctx: Context,
    private readonly config: GitConfig,
  ) {
    super(ctx, 'git', { namespace: 'git' })
    this.runner = new GitRunner(ctx, (record) => {
      this.recordCommand(record)
    })
    this.log = createDevtoolsLog(ctx, config.logLevel)

    // AI 设置的持久化是**可选**的：打不开就纯内存跑（改完重启就没了），
    // 不能因为存储挂了整个插件不能用。`storageDomain` 不在 static inject 里 ——
    // 它可能整个不存在，所以用动态 inject（对照 dsh-ide-runs 的 openRunStore）。
    ctx.inject(['storageDomain'], (scope) => {
      let closed = false
      void openCommitMessageStore(scope).then(
        (store) => {
          if (store === undefined) return
          if (closed) {
            void store.close()
            return
          }
          this.commitMessageStore = store
          this.commitMessageOverride = reviveCommitMessageSettings(store.read())
          this.debug(
            `commitMessage: storage attached (${this.commitMessageOverride === undefined ? 'defaults' : 'user settings'})`,
          )
        },
        (cause: unknown) => {
          this.debug(`commitMessage: storage unavailable, in-memory only: ${String(cause)}`)
        },
      )
      return () => {
        closed = true
        const store = this.commitMessageStore
        this.commitMessageStore = undefined
        void store?.close()
      }
    })

    // Git 路径同样可选持久化：打不开就纯内存，用户仍能在本次运行里手动指定。
    ctx.inject(['storageDomain'], (scope) => {
      let closed = false
      void openGitPathStore(scope).then(
        (store) => {
          if (store === undefined) return
          if (closed) {
            void store.close()
            return
          }
          this.gitPathStore = store
          this.gitPathOverride = store.read()
          this.runner.setConfiguredPath(this.gitPathOverride)
          this.debug(
            `gitPath: storage attached (${this.gitPathOverride === undefined ? 'auto' : 'user path'})`,
          )
        },
        (cause: unknown) => {
          this.debug(`gitPath: storage unavailable, in-memory only: ${String(cause)}`)
        },
      )
      return () => {
        closed = true
        const store = this.gitPathStore
        this.gitPathStore = undefined
        void store?.close()
      }
    })
  }

  // ───────────────────────── 读：生效配置 ─────────────────────────

  /**
   * 把这一行 loader 喂进来的生效配置原样交出去。
   *
   * 设置页要摊开"到底生效了什么"。配置住在 host 侧（loader 校验并填默认值），
   * 客户端拿不到，所以得开一个只读端点。**不叫 `config`** —— 那样会和
   * 构造器里那个 `private readonly config` 成员重名。
   * @returns 生效配置（全是 JSON 值）。
   */
  @Remote
  effectiveConfig(): GitConfig {
    return this.config
  }

  // ───────────────────────── 读：环境与工作区 ─────────────────────────

  /**
   * 环境自检。
   * @param workspaceFileScope - 网关按 session id 解析出的 workspace root。
   * @returns git 版本、仓库归属、关键环境变量与凭据配置。
   */
  @Remote
  async diagnostics(workspaceFileScope: WorkspaceFileScope): Promise<GitDiagnostics> {
    const root = workspaceRootOf(workspaceFileScope)
    this.debug(`diagnostics session=${workspaceFileScope.sessionId} root=${root}`)

    const version = await this.runner.run(['--version'], { cwd: root })
    const inside = await this.runner.run(['rev-parse', '--is-inside-work-tree'], { cwd: root })
    const toplevel = await this.runner.run(['rev-parse', '--show-toplevel'], { cwd: root })
    const env = await this.childEnvironment(root)
    const helper = await this.configValue(root, 'credential.helper')
    const userName = await this.configValue(root, 'user.name')
    const userEmail = await this.configValue(root, 'user.email')

    const missing = GIT_RELEVANT_ENV.filter((name) => !env.has(name))
    // §3.2 验证 1 要求"打印所有变量"：完整清单只在 debug 档落到终端，
    // 不往浏览器里倒（面板只需要结论）。
    this.debug(`child env keys (${String(env.size)}): ${[...env.keys()].sort().join(' ')}`)
    this.debug(`missing git-relevant env: ${missing.join(', ') || '(none)'}`)

    return {
      root,
      version: version.stdout.trim() === '' ? version.stderr.trim() : version.stdout.trim(),
      insideWorkTree: inside.stdout.trim() === 'true',
      ...(toplevel.exitCode === 0 ? { toplevel: toplevel.stdout.trim() } : {}),
      hasSshAgent: env.has('SSH_AUTH_SOCK'),
      ...(env.get('SSH_AUTH_SOCK') === undefined
        ? {}
        : { sshAuthSock: env.get('SSH_AUTH_SOCK') as string }),
      envKeyCount: env.size,
      missingGitEnv: missing,
      credentialHelper: helper,
      untrackedChanges: this.config.untrackedChanges,
      ...(userName === '' ? {} : { userName }),
      ...(userEmail === '' ? {} : { userEmail }),
    }
  }

  /**
   * 取一次工作区级快照（仓库列表 + 每个仓库的状态）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @returns 多仓库帧。
   */
  @Remote
  async workspace(workspaceFileScope: WorkspaceFileScope): Promise<GitWorkspaceFrame> {
    const frame = await this.workspaceFrame(workspaceRootOf(workspaceFileScope))
    this.debug(
      `workspace repos=${String(frame.repos.length)} empty=${String(frame.empty)} ` +
        `files=${String(frame.repos.reduce((sum, r) => sum + (r.frame?.snapshot.files.length ?? 0), 0))}`,
    )
    return frame
  }

  /**
   * 工作区状态流：先给一份快照，之后每次变化再给一份。
   *
   * 整份替换而不是增量 —— 状态本来就是"全量真相"，增量协议只会带来不一致。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param signal - 取消；面板关闭时触发。
   * @yields 多仓库快照。
   */
  @Remote({ mode: 'stream' })
  async *workspaceStream(
    workspaceFileScope: WorkspaceFileScope,
    signal: AbortSignal,
  ): AsyncIterable<GitWorkspaceFrame> {
    const root = workspaceRootOf(workspaceFileScope)
    GitService.activeStreams += 1
    this.debug(`workspaceStream open (active=${String(GitService.activeStreams)}) root=${root}`)

    let last = await this.workspaceFrame(root)
    yield last

    const wake = createWake()
    let debounce: ReturnType<typeof setTimeout> | undefined
    const onFsEvent = (): void => {
      // `git add` 会连着写好几个文件；合并窗口内只跑一次 git。
      if (debounce !== undefined) clearTimeout(debounce)
      debounce = setTimeout(() => {
        debounce = undefined
        wake.notify()
      }, this.config.debounceMs)
    }

    const closes = await this.openWatchers(root, last.repos, onFsEvent, signal)
    const pollMs = this.config.pollMs
    this.debug(`workspaceStream watching=${String(closes.length)} pollMs=${String(pollMs)}`)

    try {
      while (!signal.aborted) {
        const fired = await wake.wait(signal, pollMs)
        if (!fired) break
        try {
          const next = await this.workspaceFrame(root)
          if (workspaceSignature(next) === workspaceSignature(last)) continue
          last = next
          this.debug(
            `workspaceStream push repos=${String(next.repos.length)} ` +
              `files=${String(next.repos.reduce((sum, r) => sum + (r.frame?.snapshot.files.length ?? 0), 0))}`,
          )
          yield next
        } catch (cause) {
          // 一次刷新失败不该杀掉整条流（比如仓库正在被 rebase）。
          this.debug(`workspaceStream refresh failed: ${String(cause)}`)
        }
      }
    } finally {
      if (debounce !== undefined) clearTimeout(debounce)
      // ⚠️ 顺序很重要：**先**记账再关 watcher。
      //    反过来的话，只要有一个 `close()` 不结算，`activeStreams` 就永远不减、
      //    `closed` 那行也永远不打 —— 一个**假的**泄漏报告，比没有报告更糟。
      GitService.activeStreams -= 1
      this.debug(`workspaceStream closed (active=${String(GitService.activeStreams)})`)
      for (const close of closes) await close().catch(() => undefined)
    }
  }

  /**
   * 取一个文件的 diff。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径（空串 = 工作区根本身）。
   * @param path - 仓库相对路径。
   * @param staged - `true` 取暂存侧（`git diff --cached`），`false` 取工作区侧。
   * @returns 解析好的 hunk 列表。
   */
  @Remote
  async diff(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    path: string,
    staged: boolean,
  ): Promise<GitFileDiff> {
    const target = await this.repoPath(workspaceRootOf(workspaceFileScope), repo)
    const root = target.path
    this.debug(`diff repo=${repo === '' ? '.' : repo} ${staged ? 'cached' : 'worktree'} ${path}`)

    const snapshot = await this.snapshot(root)
    const entry = snapshot.files.find((file) => file.path === path)

    // 未跟踪文件 `git diff` 看不见，直接读文件再全标新增 —— 面板因此只需要一套渲染。
    if (entry?.untracked === true) {
      const text = await this.readWorkspaceFile(root, path)
      const parsed = synthesizeAddedFile(path, text)
      return {
        path,
        staged: false,
        synthesized: true,
        binary: parsed.binary,
        added: true,
        deleted: false,
        hunks: parsed.hunks,
        header: parsed.header,
        totals: diffTotals(parsed.hunks),
        truncated: false,
        // 未跟踪文件没有"原版本"，逐 hunk 暂存没有意义（整份 add 才对）。
        hunkPatchable: false,
      }
    }

    // 冲突文件：`git diff -- <path>` 对未合并路径**输出为空**（索引里没有可比的
    // 一方，git 要 `--cc` 或 stage 编号才肯说）。与其显示"无差异"，不如把工作区
    // 文件原文摊开 —— 带 `<<<<<<<` 标记的那份才是开发者要看的。
    if (entry?.conflicted === true) {
      const text = await this.readWorkspaceFile(root, path)
      return {
        path,
        staged: false,
        synthesized: false,
        binary: false,
        added: false,
        deleted: false,
        hunks: [],
        header: [],
        totals: { added: 0, removed: 0 },
        truncated: false,
        raw: text,
        rawReason: 'conflict',
        hunkPatchable: false,
      }
    }

    const result = await this.runner.runOrThrow(
      [
        'diff',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        ...(staged ? ['--cached'] : []),
        '--',
        path,
      ],
      { cwd: root, maxBytes: this.config.maxDiffBytes },
    )
    const parsed = parseUnifiedDiff(result.stdout)
    // 兜底：git 说没差异，但文件确实在状态表里 —— 比如只有权限位或换行符变化。
    // 这种时候给原文比给"无差异"有用。
    const fallback =
      parsed.hunks.length === 0 && !parsed.binary && entry !== undefined && !parsed.added && !parsed.deleted
        ? await this.readWorkspaceFile(root, path).catch(() => undefined)
        : undefined
    return {
      path,
      staged,
      synthesized: false,
      binary: parsed.binary,
      added: parsed.added,
      deleted: parsed.deleted,
      hunks: parsed.hunks,
      header: parsed.header,
      totals: diffTotals(parsed.hunks),
      truncated: result.truncated,
      ...(fallback === undefined ? {} : { raw: fallback, rawReason: 'empty-diff' as const }),
      // 二进制 / 纯模式位变化没有可应用的补丁；其余都能逐块暂存。
      hunkPatchable: !parsed.binary && parsed.hunks.length > 0 && !parsed.deleted,
    }
  }

  /**
   * 一条提交改了哪些文件（提交图里展开那条提交时用）。
   *
   * 用的是 `git show --name-status`，不是 `diff-tree`：**合并提交**只有
   * `git show` 才肯按第一个父提交给出差异（`diff-tree` 对合并提交默认什么都不输出，
   * 加 `-m` 又会把两个父提交的差异各来一遍、同一个文件出现两次）。
   * `--first-parent` 同时管住了普通提交和合并提交，`--root` 的活它顺手也干了
   * （根提交会列出全部文件为 `A`）。
   *
   * `-M -C` 打开重命名 / 复制检测：重命名在提交图里显示成 `R old → new`
   * 比显示成一删一增有用得多。
   *
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径（空串 = 工作区根本身）。
   * @param sha - 提交 sha（全名或短名都行）。
   * @returns 改动文件列表（git 自己的顺序）。
   */
  @Remote
  async commitFiles(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    sha: string,
  ): Promise<GitCommitFile[]> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    this.debug(`commitFiles ${sha}`)
    const result = await this.runner.run(
      [
        '-c',
        // 路径里的非 ASCII 不要转义成 \344\270\255 那种八进制（面板要原样显示）。
        'core.quotepath=false',
        'show',
        '--no-color',
        '--format=',
        '--name-status',
        '--first-parent',
        '-M',
        '-C',
        sha,
      ],
      { cwd: root, maxBytes: this.config.maxDiffBytes },
    )
    if (result.exitCode !== 0) {
      // 失败原样抛（`GitError` 带 stderr）—— 上层 `@Remote` 会把它变成
      // 结构化错误，面板弹的提示里就能看到 git 自己那句话。
      throw new GitError(
        `git show --name-status ${sha} exited ${String(result.exitCode)}: ${result.stderr.trim()}`,
        result,
      )
    }
    // 解析在 `diff.ts` 里（纯函数、有单测）：`M\tpath` / `R100\told\tnew` 这两种形状。
    return parseNameStatus(result.stdout)
  }

  /**
   * 某条提交里某个文件的 diff（在提交图上点开一个文件）。
   *
   * `git show <sha> -- <path>` 对普通提交、合并提交（配 `--first-parent`）、
   * 根提交都成立 —— 所以不需要在这里分情况。解析复用工作区 diff 那一套
   * （`parseUnifiedDiff`），所以面板的渲染也完全复用。
   *
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param sha - 提交 sha。
   * @param path - 仓库相对路径。
   * @returns 解析好的 hunk 列表（形状与 `diff` 完全一致）。
   */
  @Remote
  async commitDiff(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    sha: string,
    path: string,
  ): Promise<GitFileDiff> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    this.debug(`commitDiff ${sha} ${path}`)
    const result = await this.runner.runOrThrow(
      [
        'show',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--format=',
        '--first-parent',
        sha,
        '--',
        path,
      ],
      { cwd: root, maxBytes: this.config.maxDiffBytes },
    )
    const parsed = parseUnifiedDiff(result.stdout)
    return {
      path,
      // 提交里的版本没有"暂存/工作区"之分；这个字段只影响面板上的标签文案。
      staged: false,
      synthesized: false,
      binary: parsed.binary,
      added: parsed.added,
      deleted: parsed.deleted,
      hunks: parsed.hunks,
      header: parsed.header,
      totals: diffTotals(parsed.hunks),
      truncated: result.truncated,
      hunkPatchable: false,
    }
  }

  /**
   * 列出分支（本地 + 远端跟踪分支）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @returns 分支数组，当前分支在首位。
   */
  @Remote
  async branches(workspaceFileScope: WorkspaceFileScope, repo: string): Promise<GitBranch[]> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    // %(upstream:track) 形如 `[ahead 1, behind 2]`，`[gone]` 表示上游被删了。
    const format =
      '%(refname:short)%09%(HEAD)%09%(upstream:short)%09%(upstream:track)%09%(contents:subject)'
    const result = await this.runner.runOrThrow(
      ['for-each-ref', '--sort=-committerdate', `--format=${format}`, 'refs/heads'],
      { cwd: root },
    )
    const branches: GitBranch[] = []
    for (const line of result.stdout.split('\n')) {
      if (line.trim() === '') continue
      const [name = '', head = '', upstream = '', track = '', subject = ''] = line.split('\t')
      if (name === '') continue
      branches.push({
        name,
        current: head === '*',
        ...(upstream === '' ? {} : { upstream }),
        ahead: readTrack(track, 'ahead'),
        behind: readTrack(track, 'behind'),
        subject,
        remote: false,
        gone: track.includes('gone'),
      })
    }
    // 远端分支：VSCode 的签出列表里也有它们（签出时自动建本地跟踪分支）。
    const remoteResult = await this.runner.run(
      [
        'for-each-ref',
        '--sort=-committerdate',
        `--format=${format}`,
        'refs/remotes',
      ],
      { cwd: root },
    )
    if (remoteResult.exitCode === 0) {
      for (const line of remoteResult.stdout.split('\n')) {
        if (line.trim() === '') continue
        const [name = '', , , , subject = ''] = line.split('\t')
        // `origin/HEAD` 是符号引用，列出来只会让人困惑。
        if (name === '' || name.endsWith('/HEAD')) continue
        branches.push({
          name,
          current: false,
          ahead: 0,
          behind: 0,
          subject,
          remote: true,
          gone: false,
        })
      }
    }
    // ⚠️ 空仓库（`git init` 之后还没提交）里 `refs/heads` 是**空的** ——
    //    `for-each-ref` 和 `git branch` 都不给任何输出，但 `status --branch`
    //    会说 `# branch.head main`。这时候得自己把当前分支补上，否则下拉菜单
    //    里一个分支都没有，用户以为插件坏了。
    if (branches.every((branch) => !branch.remote)) {
      const summary = await this.branchSummary(root)
      if (summary.name !== '' && !summary.detached) {
        branches.unshift({
          name: summary.name,
          current: true,
          ahead: 0,
          behind: 0,
          subject: '(no commits yet)',
          remote: false,
          gone: false,
        })
      }
    }
    // 当前分支排最前，其余保持 for-each-ref 的"最近提交优先"。
    branches.sort((a, b) => Number(b.current) - Number(a.current))
    this.debug(`branches repo=${repo === '' ? '.' : repo} n=${String(branches.length)}`)
    return branches
  }

  /**
   * 列出远端。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @returns 远端数组（含主机名与协议，凭据对话框要用）。
   */
  @Remote
  async remotes(workspaceFileScope: WorkspaceFileScope, repo: string): Promise<GitRemote[]> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    return this.remoteList(root)
  }

  /**
   * 列出 stash。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @returns stash 记录，最新的在前。
   */
  @Remote
  async stashList(workspaceFileScope: WorkspaceFileScope, repo: string): Promise<GitStashEntry[]> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const result = await this.runner.run(['stash', 'list', '--format=%gd%x09%s'], { cwd: root })
    if (result.exitCode !== 0) return []
    const entries: GitStashEntry[] = []
    for (const line of result.stdout.split('\n')) {
      if (line.trim() === '') continue
      const [ref = '', message = ''] = line.split('\t')
      const match = /stash@\{(\d+)\}/.exec(ref)
      if (match === null) continue
      // `WIP on main: 1a2b3c4 提交标题` / `On main: 自定义消息`
      const branch = /^(?:WIP on|On) ([^:]+):/.exec(message)?.[1]
      entries.push({
        index: Number(match[1]),
        ref,
        message,
        ...(branch === undefined ? {} : { branch }),
      })
    }
    return entries
  }

  /**
   * 列出 tag。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @returns tag 数组，按创建时间倒序。
   */
  @Remote
  async tags(workspaceFileScope: WorkspaceFileScope, repo: string): Promise<GitTag[]> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const format = '%(refname:short)%09%(objectname:short)%09%(objecttype)%09%(contents:subject)'
    const result = await this.runner.run(
      ['for-each-ref', '--sort=-creatordate', `--format=${format}`, 'refs/tags'],
      { cwd: root },
    )
    if (result.exitCode !== 0) return []
    const tags: GitTag[] = []
    for (const line of result.stdout.split('\n')) {
      if (line.trim() === '') continue
      const [name = '', sha = '', type = '', subject = ''] = line.split('\t')
      if (name === '') continue
      tags.push({
        name,
        sha,
        subject,
        ...(type === 'tag' ? { annotation: subject } : {}),
      })
    }
    return tags
  }

  /**
   * 提交历史（"签出到…"、cherry-pick、合并目标选择用）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param limit - 最多几条。
   * @returns 提交列表，最新在前。
   */
  @Remote
  async history(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    limit: number,
    all: boolean,
  ): Promise<GitCommit[]> {
    return this.logCommits(workspaceRootOf(workspaceFileScope), repo, limit, all, false)
  }

  /**
   * 提交图（「图表」视图）。和 `history` 只差两处，但两处都是"画图必须"：
   *
   * 1. `--topo-order`：**父子提交挨着出现**。默认的日期序会让并行的两条分支
   *    在列表里来回穿插，画成泳道就是一团乱麻（同一条线反复横跳）。
   *    git 自己的 `log --graph` 默认就是拓扑序，VSCode 的图表也是。
   * 2. `--decorate=full`：`%D` 吐**全名**（`refs/remotes/origin/main`）。
   *    短名里 `origin/main`（远端）和 `feature/login`（本地）长得一样，
   *    靠前缀猜必然把本地分支标成远端 —— 全名才能准确分类标签颜色。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param limit - 最多几条（泳道图窗口）。
   * @param all - `true` = 所有引用上的提交（VSCode 的图表默认就是这个）。
   * @returns 提交列表，拓扑序（新的在前）。
   */
  @Remote
  async graph(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    limit: number,
    all: boolean,
  ): Promise<GitCommit[]> {
    return this.logCommits(workspaceRootOf(workspaceFileScope), repo, limit, all, true)
  }

  /**
   * `git log` 的公共部分（`history` / `graph` 共用）。
   * @param workspaceRoot - 工作区根。
   * @param repo - 仓库相对路径。
   * @param limit - 最多几条。
   * @param all - 是否 `--all`。
   * @param graph - 图表模式：拓扑序 + 全名装饰。
   * @returns 提交列表。
   */
  private async logCommits(
    workspaceRoot: string,
    repo: string,
    limit: number,
    all: boolean,
    graph: boolean,
  ): Promise<GitCommit[]> {
    const root = (await this.repoPath(workspaceRoot, repo)).path
    const count = Math.max(1, Math.min(500, Math.floor(limit)))
    const format = '%H%x09%h%x09%an%x09%aI%x09%D%x09%P%x09%s'
    // `all = true` 时加 `--all`：把**所有引用**上的提交都列出来。
    // 不加的话，"摘取提交 / 签出到某个提交"的选择器里只看得到当前分支的祖先 ——
    // 而想摘取的提交通常恰恰在别的分支上（那正是要摘它的原因）。
    const args = ['log', `--max-count=${String(count)}`, `--format=${format}`]
    if (all) args.push('--all')
    if (graph) args.push('--topo-order', '--decorate=full')
    const result = await this.runner.run(args, { cwd: root })
    // 空仓库（还没有提交）时 `git log` 退出码非 0 —— 那不是错误，就是没历史。
    if (result.exitCode !== 0) return []
    const commits: GitCommit[] = []
    for (const line of result.stdout.split('\n')) {
      if (line.trim() === '') continue
      const [sha = '', short = '', author = '', date = '', refs = '', parents = '', subject = ''] =
        line.split('\t')
      if (sha === '') continue
      commits.push({
        sha,
        short,
        subject,
        author,
        date,
        refs: refs.split(',').map((ref) => ref.trim()).filter((ref) => ref !== ''),
        parents: parents.split(' ').filter((parent) => parent !== ''),
      })
    }
    return commits
  }

  /**
   * 最近的 git 命令记录（「Git 输出」视图）。
   * @param workspaceFileScope - 网关解析出的 workspace root（只用于日志）。
   * @returns 命令记录，最新的在前。
   */
  @Remote
  async commandLog(workspaceFileScope: WorkspaceFileScope): Promise<GitCommandLogEntry[]> {
    this.debug(`commandLog n=${String(this.commands.length)} root=${workspaceRootOf(workspaceFileScope)}`)
    return [...this.commands].reverse()
  }

  /**
   * 读提交身份与凭据配置。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @returns user.name / user.email / credential.helper 及生效范围。
   */
  @Remote
  async identity(workspaceFileScope: WorkspaceFileScope, repo: string): Promise<GitIdentity> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const globalName = await this.configValue(root, 'user.name', true)
    const globalEmail = await this.configValue(root, 'user.email', true)
    const localName = await this.configValue(root, 'user.name')
    const localEmail = await this.configValue(root, 'user.email')
    const helper = await this.configValue(root, 'credential.helper')
    const name = localName === '' ? globalName : localName
    const email = localEmail === '' ? globalEmail : localEmail
    const scope: GitIdentity['scope'] =
      name === '' || email === '' ? 'missing' : localName !== '' || localEmail !== '' ? 'local' : 'global'
    return {
      ...(name === '' ? {} : { userName: name }),
      ...(email === '' ? {} : { userEmail: email }),
      scope,
      credentialHelper: helper === '' ? await this.configValue(root, 'credential.helper', true) : helper,
    }
  }

  // ───────────────────────── 写：初始化与索引 ─────────────────────────

  /**
   * 在工作区里初始化一个仓库。
   *
   * VSCode 的空状态卡就是这一颗按钮：「当前打开的文件夹中没有 Git 存储库。
   * 可初始化一个仓库…」。`dir` 为空串时初始化工作区根。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param dir - 相对工作区根的子目录（空串 = 工作区根）。
   * @returns 命令结果；成功时 `head` 里带新仓库的相对路径。
   */
  @Remote
  async init(workspaceFileScope: WorkspaceFileScope, dir: string): Promise<GitCommandOutcome> {
    const root = workspaceRootOf(workspaceFileScope)
    const bad = dir === '' ? [] : invalidRepoPaths([dir])
    if (bad.length > 0) {
      return { ok: false, code: -1, summary: 'Only workspace-relative paths are accepted', detail: bad.join('\n') }
    }
    const target = dir === '' ? root : `${root}/${dir}`
    if (dir !== '') {
      const info = await this.ctx.fs.stat(await this.ctx.fs.resolve(dir, { cwd: root })).catch(() => undefined)
      if (info === undefined) {
        return { ok: false, code: -1, summary: `Directory does not exist: ${dir}` }
      }
      if (info.type !== 'directory') {
        return { ok: false, code: -1, summary: `Not a directory: ${dir}` }
      }
    }
    this.debug(`init ${target}`)
    const outcome = await this.mutate(target, 'Initialize repository', ['init'], { action: 'Initialize repository' })
    if (!outcome.ok) return outcome
    return {
      ...outcome,
      summary: dir === '' ? 'Initialized a repository at the workspace root' : `Initialized a repository in ${dir}`,
      head: dir,
    }
  }

  /**
   * 暂存若干路径。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param paths - 仓库相对路径。
   * @returns 命令结果。
   */
  @Remote
  async stage(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    paths: string[],
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    return this.mutate(root, 'Stage', ['add', '--', ...paths], { paths, action: 'Stage' })
  }

  /**
   * 取消暂存若干路径。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param paths - 仓库相对路径。
   * @returns 命令结果。
   */
  @Remote
  async unstage(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    paths: string[],
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    // 空仓库（没有 HEAD）里 `restore --staged` 会报 `could not resolve HEAD`，
    // 这时候正确的动作是 `rm --cached`（把索引里的条目撤掉）。
    const hasHead = (await this.runner.run(['rev-parse', '--verify', 'HEAD'], { cwd: root })).exitCode === 0
    const args = hasHead
      ? ['restore', '--staged', '--', ...paths]
      : ['rm', '--cached', '-r', '--', ...paths]
    return this.mutate(root, 'Unstage', args, { paths, action: 'Unstage' })
  }

  /**
   * 丢弃若干**已跟踪**文件的改动（不可撤销）。
   *
   * 冲突路径会在这里被挡掉：`git restore` 对未合并路径直接报
   * `path is unmerged`，让用户看到这句英文不如提前说清楚。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param paths - 仓库相对路径。
   * @returns 命令结果。
   */
  @Remote
  async discard(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    paths: string[],
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const found = await this.classify(root, paths)
    if ('refused' in found) return found.refused
    const blocked = found.entries.filter((entry) => entry.untracked || entry.conflicted)
    if (blocked.length > 0) {
      // 分类成 `discard-untracked`：客户端按 kind 本地化，别把英文散文摆给用户。
      // 正常路径上客户端会先把「未跟踪 / 暂存新增 / 其余」分三类再调端点
      // （`client/scm/discard.ts`），走到这里说明调用方还是"一锅端"的旧逻辑。
      const failure = knownFailure(
        'discard-untracked',
        blocked.map((entry) => `${entry.path}\t${entry.conflicted ? 'unmerged' : 'untracked'}`).join('\n'),
      )
      return {
        ok: false,
        code: -1,
        summary: failure.summary,
        detail: failure.detail,
        failure: failure.kind,
        ...(failure.hint === undefined ? {} : { hint: failure.hint }),
      }
    }
    return this.mutate(root, 'Discard changes', ['restore', '--', ...paths], { paths, action: 'Discard changes' })
  }

  /**
   * 删除若干**未跟踪**文件（不可撤销）。
   *
   * 单独一个端点而不是让 `discard` 自己判断，是为了让"删掉一个从没进过 git 的
   * 文件"在调用处就是一次显式选择 —— 这是整个插件里最接近 `rm` 的操作。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param paths - 仓库相对路径。
   * @returns 命令结果。
   */
  @Remote
  async deleteUntracked(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    paths: string[],
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const found = await this.classify(root, paths)
    if ('refused' in found) return found.refused
    const blocked = found.entries.filter((entry) => !entry.untracked)
    if (blocked.length > 0) {
      return {
        ok: false,
        code: -1,
        summary: `${String(blocked.length)} paths are not untracked files; refusing to delete`,
        detail: blocked.map((entry) => entry.path).join('\n'),
      }
    }
    // `-f` 必需（clean.requireForce 默认开）；**不加 `-d`**，所以目录不会被递归删掉。
    return this.mutate(root, 'Delete files', ['clean', '-f', '--', ...paths], { paths, action: 'Delete files' })
  }

  /**
   * 应用一份补丁到索引或工作区 —— VSCode diff 编辑器里的「暂存此块」。
   *
   * 三个方向：
   * - `stage`：`git apply --cached`（把工作区的改动写进索引）
   * - `unstage`：`git apply --cached --reverse`（把索引里的改动撤回工作区）
   * - `discard`：`git apply --reverse`（把工作区的改动丢掉）
   *
   * ★ **先 `--check` 再真应用**：补丁是客户端拼出来的，万一 hunk 上下文对不上，
   * `--check` 会干净地失败，而不是留下一个半应用的索引。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param path - 补丁作用的文件（只用于校验与日志）。
   * @param direction - 应用方向。
   * @param patch - unified diff 文本（单 hunk 即可）。
   * @returns 命令结果。
   */
  @Remote
  async applyPatch(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    path: string,
    direction: GitPatchDirection,
    patch: string,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const bad = invalidRepoPaths([path])
    if (bad.length > 0) {
      return { ok: false, code: -1, summary: 'Only repository-relative paths are accepted', detail: bad.join('\n') }
    }
    if (patch.trim() === '' || !patch.includes('@@')) {
      return { ok: false, code: -1, summary: 'The patch is empty' }
    }
    if (patch.length > this.config.maxDiffBytes) {
      return { ok: false, code: -1, summary: 'The patch exceeds the size limit' }
    }
    const flags = [
      'apply',
      ...(direction === 'discard' ? [] : ['--cached']),
      ...(direction === 'stage' ? [] : ['--reverse']),
      '--recount',
      '--unidiff-zero',
      '--whitespace=nowarn',
      '-',
    ]
    const check = await this.runner.run(flags, { cwd: root, stdin: patch })
    if (check.exitCode !== 0) {
      const detail = check.stderr.trim() === '' ? check.stdout.trim() : check.stderr.trim()
      const failure = classifyGitFailure(detail, { action: 'Apply patch' })
      return {
        ok: false,
        code: check.exitCode,
        summary: 'The patch cannot be applied (the file may have changed)',
        detail,
        failure: failure.kind,
        ...(failure.hint === undefined ? {} : { hint: failure.hint }),
      }
    }
    // `--check` 之后还要真跑一次：`--check` 不落盘。
    const applied = await this.mutate(
      root,
      direction === 'stage' ? 'Stage hunk' : direction === 'unstage' ? 'Unstage hunk' : 'Discard hunk',
      flags,
      { stdin: patch, action: direction === 'stage' ? 'Stage' : 'Unstage' },
    )
    return applied
  }

  // ───────────────────────── 写：提交 ─────────────────────────

  /**
   * 提交。
   *
   * 消息走 stdin（`-F -`）而不是 `-m`：引号、换行、`$`、以及命令行长度上限
   * 全都不再是问题，消息原样进 git。
   *
   * `all` = **先把所有改动写进索引再提交**（= VSCode 的「暂存所有更改并直接
   * 提交」）。⚠️ 早先这里用的是 `git commit -a`，而 `-a` 只覆盖已跟踪文件 ——
   * 全是未跟踪文件时会直接失败（"nothing added to commit but untracked files
   * present"）。命令序列在 `commit.ts` 里，纯函数，有测试。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param message - 完整提交消息，可多行。
   * @param amend - 是否改写 HEAD 而不是新建提交。
   * @param all - 是否先暂存**所有**改动（含未跟踪文件）再提交。
   * @param flags - `--signoff` / `--no-verify` / `--allow-empty` 规范件（可省）。
   *
   * ⚠️ `flags` 必须是**没有默认值**的可选参数：网关没有 `./typert` 严格清单时
   * 走 SRC 回退，按函数源码里的参数名推导线上字段，而
   * `methodParameterNames()` 只认裸标识符 —— 写成 `flags: GitCommitFlags = {}`
   * 会让整个端点抛 `gateway/signature-invalid`，提交直接不可用。
   * 省略是安全的：SRC 描述符里 `source: 'json'` 的字段允许缺省。
   * @returns 命令结果，成功时带新 HEAD 短 sha。
   */
  @Remote
  async commit(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    message: string,
    amend: boolean,
    all: boolean,
    flags?: GitCommitFlags,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    if (message.trim() === '') {
      return { ok: false, code: -1, summary: 'The commit message cannot be empty' }
    }
    // 先看身份：git 报 "Please tell me who you are" 时用户还得自己去终端配，
    // 不如提前分类成 identity-missing，界面直接给表单。
    const identity = await this.identity(workspaceFileScope, repo)
    if (identity.scope === 'missing') {
      const failure = classifyGitFailure('Please tell me who you are', { action: 'Commit' })
      return {
        ok: false,
        code: -1,
        summary: failure.summary,
        failure: failure.kind,
        ...(failure.hint === undefined ? {} : { hint: failure.hint }),
      }
    }
    // ⚠️ 「全部提交」要先 `git add -A`，而它对**未合并**的路径等于"标记冲突
    // 已解决"：工作区里还留着 `<<<<<<<` 标记时，这一下会把标记一起提交进去。
    // 普通提交时 git 自己是拒绝的（unmerged files），这里保持同样的严格 ——
    // "一键全部提交"不能变成"一键提交冲突标记"。
    if (all) {
      const conflicted = (await this.snapshot(root)).files.filter((file) => file.conflicted)
      if (conflicted.length > 0) {
        const paths = conflicted.map((file) => file.path)
        const failure = knownFailure('conflict')
        return {
          ok: false,
          code: -1,
          summary: failure.summary,
          detail: paths.join('\n'),
          failure: failure.kind,
          conflicts: paths,
          ...(failure.hint === undefined ? {} : { hint: failure.hint }),
        }
      }
    }
    // `--no-verify` 跳过的是团队的 pre-commit / commit-msg 钩子 —— 格式化、lint、
    // 提交信息规范基本都挂在这两个钩子上。VSCode 用 `git.allowNoVerifyCommit`
    // （默认 false）把它关着，这里照做：没显式打开就拒绝，并且说清为什么。
    if (flags?.noVerify === true && !this.config.allowNoVerifyCommit) {
      return {
        ok: false,
        code: -1,
        summary: 'Skipping commit hooks is disabled (allowNoVerifyCommit = false)',
        failure: 'no-verify-disabled',
        hint: 'Hooks usually run formatting / lint / commit-message checks; to skip them for real, turn allowNoVerifyCommit on first.',
      }
    }
    // `alwaysSignOff` 是"这个团队每次提交都要署名"的配置，所以它是**或**关系：
    // 这一次显式要署名，或者配置要求署名。
    const steps = commitSteps(all, amend, {
      signoff: flags?.signoff === true || this.config.alwaysSignOff,
      ...(flags?.noVerify === true ? { noVerify: true } : {}),
      ...(flags?.allowEmpty === true ? { allowEmpty: true } : {}),
    })
    let outcome: GitCommandOutcome | undefined
    for (const step of steps) {
      outcome = await this.mutate(root, step.label, step.args, {
        ...(step.stdin === undefined ? {} : { stdin: message }),
        action: step.action,
      })
      if (!outcome.ok) return outcome
    }
    if (outcome === undefined) return { ok: false, code: -1, summary: 'There is no commit step to run' }
    const head = await this.runner.run(['rev-parse', '--short', 'HEAD'], { cwd: root })
    const branch = await this.branchSummary(root)
    return { ...outcome, head: head.stdout.trim(), branch }
  }

  /**
   * 撤销上一次提交，改动回到暂存区（`git reset --soft HEAD~1`）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @returns 命令结果。
   */
  @Remote
  async undoLastCommit(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const outcome = await this.mutate(root, 'Undo last commit', ['reset', '--soft', 'HEAD~1'], {
      action: 'Undo last commit',
    })
    if (!outcome.ok) return outcome
    const branch = await this.branchSummary(root)
    return { ...outcome, branch }
  }

  // ───────────────────────── 写：分支 ─────────────────────────

  /**
   * 切换分支。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param name - 目标分支名（可以是远端分支，如 `origin/feat`）。
   * @param create - `true` 时新建（`git switch -c`）。
   * @returns 命令结果。
   */
  @Remote
  async switchBranch(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    name: string,
    create: boolean,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const bad = assertRef(name, 'Branch name')
    if (bad !== undefined) return { ok: false, code: -1, summary: bad }
    if (create) {
      return this.mutate(root, 'Create branch', ['switch', '-c', name], { action: 'Create branch' })
    }
    // 远端分支：`git switch origin/feat` 会进 detached HEAD（VSCode 不是这个行为）。
    // 正确做法是用短名建本地跟踪分支。
    const isRemote = await this.isRemoteRef(root, name)
    const args = isRemote
      ? ['switch', '-c', name.slice(name.indexOf('/') + 1), name]
      : ['switch', name]
    const outcome = await this.mutate(root, 'Switch branch', args, { action: 'Switch branch' })
    if (!outcome.ok) return outcome
    return { ...outcome, branch: await this.branchSummary(root) }
  }

  /**
   * 签出到任意引用（提交、tag），进入 detached HEAD。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param ref - 引用名或 sha。
   * @returns 命令结果。
   */
  @Remote
  async checkoutRef(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    ref: string,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const bad = assertRef(ref, 'Ref name')
    if (bad !== undefined) return { ok: false, code: -1, summary: bad }
    const outcome = await this.mutate(root, 'Check out', ['switch', '--detach', ref], { action: 'Check out' })
    if (!outcome.ok) return outcome
    return { ...outcome, branch: await this.branchSummary(root) }
  }

  /**
   * 从指定起点新建并切到新分支。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param name - 新分支名。
   * @param from - 起点引用；空串表示从当前 HEAD。
   * @returns 命令结果。
   */
  @Remote
  async createBranch(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    name: string,
    from: string,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const badName = assertRef(name, 'Branch name')
    if (badName !== undefined) return { ok: false, code: -1, summary: badName }
    if (from !== '') {
      const badFrom = assertRef(from, 'Start point')
      if (badFrom !== undefined) return { ok: false, code: -1, summary: badFrom }
    }
    const outcome = await this.mutate(
      root,
      'Create branch',
      ['switch', '-c', name, ...(from === '' ? [] : [from])],
      { action: 'Create branch' },
    )
    if (!outcome.ok) return outcome
    return { ...outcome, branch: await this.branchSummary(root) }
  }

  /**
   * 重命名分支。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param from - 现名。
   * @param to - 新名。
   * @returns 命令结果。
   */
  @Remote
  async renameBranch(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    from: string,
    to: string,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    for (const [value, label] of [
      [from, 'Current branch name'],
      [to, 'New branch name'],
    ] as const) {
      const bad = assertRef(value, label)
      if (bad !== undefined) return { ok: false, code: -1, summary: bad }
    }
    const outcome = await this.mutate(root, 'Rename branch', ['branch', '-m', from, to], {
      action: 'Rename branch',
    })
    if (!outcome.ok) return outcome
    return { ...outcome, branch: await this.branchSummary(root) }
  }

  /**
   * 删除分支（本地或远端）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param name - 分支名。
   * @param force - `true` 时用 `-D`（未合并也删）。
   * @param remote - 非空时删远端分支（值 = remote 名，如 `origin`）。
   * @returns 命令结果。
   */
  @Remote
  async deleteBranch(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    name: string,
    force: boolean,
    remote: string,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const bad = assertRef(name, 'Branch name')
    if (bad !== undefined) return { ok: false, code: -1, summary: bad }
    if (remote !== '') {
      const badRemote = assertRef(remote, 'Remote name')
      if (badRemote !== undefined) return { ok: false, code: -1, summary: badRemote }
      const remotes = await this.remoteList(root)
      return this.mutate(
        root,
        'Delete remote branch',
        ['push', remote, '--delete', name],
        { action: 'Delete remote branch', remotes, branch: name },
      )
    }
    const outcome = await this.mutate(
      root,
      'Delete branch',
      ['branch', force ? '-D' : '-d', name],
      { action: 'Delete branch' },
    )
    if (!outcome.ok) return outcome
    return { ...outcome, branch: await this.branchSummary(root) }
  }

  /**
   * 给分支设置上游。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param branch - 本地分支。
   * @param upstream - 上游引用，如 `origin/main`。
   * @returns 命令结果。
   */
  @Remote
  async setUpstream(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    branch: string,
    upstream: string,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    for (const [value, label] of [
      [branch, 'Branch name'],
      [upstream, 'Upstream name'],
    ] as const) {
      const bad = assertRef(value, label)
      if (bad !== undefined) return { ok: false, code: -1, summary: bad }
    }
    const outcome = await this.mutate(
      root,
      'Set upstream',
      ['branch', `--set-upstream-to=${upstream}`, branch],
      { action: 'Set upstream' },
    )
    if (!outcome.ok) return outcome
    return { ...outcome, branch: await this.branchSummary(root) }
  }

  // ───────────────────────── 写：合并 / 变基 / cherry-pick ─────────────────────────

  /**
   * 把某个引用合并进当前分支。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param ref - 要合并进来的分支/引用。
   * @returns 命令结果；冲突时 `failure = 'conflict'` 且带冲突文件列表。
   */
  @Remote
  async merge(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    ref: string,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const bad = assertRef(ref, 'Branch name')
    if (bad !== undefined) return { ok: false, code: -1, summary: bad }
    const outcome = await this.mutate(root, 'Merge', ['merge', '--no-edit', ref], { action: 'Merge' })
    if (!outcome.ok) return outcome
    return { ...outcome, branch: await this.branchSummary(root) }
  }

  /**
   * 中止正在进行的合并。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @returns 命令结果。
   */
  @Remote
  async mergeAbort(workspaceFileScope: WorkspaceFileScope, repo: string): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    return this.mutate(root, 'Abort merge', ['merge', '--abort'], { action: 'Abort merge' })
  }

  /**
   * 把当前分支变基到某个引用上。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param ref - 目标引用。
   * @returns 命令结果。
   */
  @Remote
  async rebase(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    ref: string,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const bad = assertRef(ref, 'Branch name')
    if (bad !== undefined) return { ok: false, code: -1, summary: bad }
    const outcome = await this.mutate(root, 'Rebase', ['rebase', ref], { action: 'Rebase' })
    if (!outcome.ok) return outcome
    return { ...outcome, branch: await this.branchSummary(root) }
  }

  /**
   * 中止变基。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @returns 命令结果。
   */
  @Remote
  async rebaseAbort(workspaceFileScope: WorkspaceFileScope, repo: string): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    return this.mutate(root, 'Abort rebase', ['rebase', '--abort'], { action: 'Abort rebase' })
  }

  /**
   * 继续变基（冲突解决完之后）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @returns 命令结果。
   */
  @Remote
  async rebaseContinue(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    return this.mutate(root, 'Continue rebase', ['rebase', '--continue'], { action: 'Continue rebase' })
  }

  /**
   * cherry-pick 一个提交。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param ref - 提交引用。
   * @returns 命令结果。
   */
  @Remote
  async cherryPick(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    ref: string,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const bad = assertRef(ref, 'Ref name')
    if (bad !== undefined) return { ok: false, code: -1, summary: bad }
    return this.mutate(root, 'Cherry-pick', ['cherry-pick', ref], { action: 'Cherry-pick' })
  }

  /**
   * 中止正在进行的 cherry-pick。
   *
   * ⚠️ 不能用 `mergeAbort` 顶替：cherry-pick 冲突时 `.git` 里是
   * `CHERRY_PICK_HEAD` 而不是 `MERGE_HEAD`，`git merge --abort` 会直接报
   * "There is no merge to abort"。两者必须分开。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @returns 命令结果。
   */
  @Remote
  async cherryPickAbort(workspaceFileScope: WorkspaceFileScope, repo: string): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    return this.mutate(root, 'Abort cherry-pick', ['cherry-pick', '--abort'], { action: 'Abort cherry-pick' })
  }

  /**
   * 继续 cherry-pick（冲突解决完之后）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @returns 命令结果。
   */
  @Remote
  async cherryPickContinue(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    return this.mutate(root, 'Continue cherry-pick', ['cherry-pick', '--continue'], { action: 'Continue cherry-pick' })
  }

  // ───────────────────────── 写：远端 ─────────────────────────

  /**
   * 抓取远端更新。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param remote - 指定远端；空串 = 全部远端。
   * @param prune - 是否顺便清理已删除的远端分支。
   * @returns 命令结果。
   */
  @Remote
  async fetch(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    remote: string,
    prune: boolean,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const remotes = await this.remoteList(root)
    if (remotes.length === 0) {
      const failure = classifyGitFailure('No such remote', { action: 'Fetch' })
      return {
        ok: false,
        code: -1,
        summary: failure.summary,
        failure: failure.kind,
        ...(failure.hint === undefined ? {} : { hint: failure.hint }),
      }
    }
    if (remote !== '') {
      const bad = assertRef(remote, 'Remote name')
      if (bad !== undefined) return { ok: false, code: -1, summary: bad }
    }
    const args = ['fetch', ...(remote === '' ? ['--all'] : [remote]), ...(prune ? ['--prune'] : [])]
    const outcome = await this.mutate(root, 'Fetch', args, {
      action: 'Fetch',
      remotes,
      credentialKey: remotes[0] === undefined ? undefined : remotes[0],
    })
    if (!outcome.ok) return outcome
    return { ...outcome, branch: await this.branchSummary(root) }
  }

  /**
   * 拉取当前分支的上游。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param rebase - 用 `--rebase` 而不是合并。
   * @returns 命令结果。
   */
  @Remote
  async pull(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    rebase: boolean,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const remotes = await this.remoteList(root)
    const branch = await this.branchSummary(root)
    if (branch.upstream === undefined) {
      const failure = classifyGitFailure(`fatal: The current branch ${branch.name} has no upstream branch`, {
        action: 'Pull',
        branch: branch.name,
      })
      return {
        ok: false,
        code: -1,
        summary: failure.summary,
        failure: failure.kind,
        ...(failure.hint === undefined ? {} : { hint: failure.hint }),
      }
    }
    const mode: GitPullMode = rebase ? 'rebase' : this.config.pullMode
    // ★ merge 模式必须显式 `--no-rebase`：git 2.27+ 遇到"分支已分叉、用户没配
    //   pull.rebase / pull.ff"时直接 fatal（`Need to specify how to reconcile
    //   divergent branches`）。而新克隆的仓库、没动过配置的机器**恰恰就是**
    //   这个状态 —— 不显式指定，自动同步在大多数机器上第一次跑就卡在 Pull。
    //   `--rebase` / `--ff-only` 本来就显式，命令行优先级最高，也顺带压过全局配置。
    const args = [
      'pull',
      ...(mode === 'rebase' ? ['--rebase'] : mode === 'ff-only' ? ['--ff-only'] : ['--no-rebase']),
    ]
    const outcome = await this.mutate(root, 'Pull', args, {
      action: 'Pull',
      remotes,
      branch: branch.name,
      credentialKey: remotes[0],
    })
    if (!outcome.ok) return outcome
    return { ...outcome, branch: await this.branchSummary(root) }
  }

  /**
   * 推送当前分支。
   *
   * 没有上游时分两种：`setUpstream = false` 直接回 `no-upstream`（界面给
   * 「发布分支」按钮），`true` 就是「发布分支」本身（`git push -u <remote> <branch>`）。
   *
   * ★ 被 `non-fast-forward` 拒绝、且 `pushAutoSync` 开着、且不是强推时，这里会
   *   代劳「fetch → pull → 再推一次」—— 也就是 VSCode 那种"远端领先就顺手合并"。
   *   只在**一次**拒绝后尝试，且重推走裸 `mutate`，不会再进 `push()`（见
   *   {@link GitService.pushAfterAutoSync}）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param setUpstream - 是否顺便建立跟踪关系。
   * @param force - 用 `--force-with-lease`（比 `--force` 安全：远端变了就拒绝）。
   * @param tags - 是否连 tag 一起推。
   * @returns 命令结果。
   */
  @Remote
  async push(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    setUpstream: boolean,
    force: boolean,
    tags: boolean,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const remotes = await this.remoteList(root)
    if (remotes.length === 0) {
      const failure = classifyGitFailure('fatal: No configured push destination', { action: 'Push' })
      return {
        ok: false,
        code: -1,
        summary: failure.summary,
        failure: failure.kind,
        ...(failure.hint === undefined ? {} : { hint: failure.hint }),
      }
    }
    const branch = await this.branchSummary(root)
    const chosen = remotes.find((remote) => remote.name === 'origin') ?? remotes[0]
    // `allowForcePush` 默认 false（与 VSCode 同）：默认不给强推这条路。
    // 界面在配置关着的时候不会显示那个菜单项，这里是**第二道**门 ——
    // 面板、Agent 工具、手写的 remote 调用都得走同一个判断。
    if (force && !this.config.allowForcePush) {
      return {
        ok: false,
        code: -1,
        summary: 'Force push is disabled (allowForcePush = false)',
        failure: 'force-push-disabled',
        hint: 'A force push overwrites the remote commits; to use it, turn allowForcePush on first, or use "Pull and push" to integrate the remote commits.',
      }
    }
    const args = this.pushArgs(branch, chosen, setUpstream, force, tags)
    if (args.length === 0) {
      const failure = classifyGitFailure(`fatal: The current branch ${branch.name} has no upstream branch`, {
        action: 'Push',
        branch: branch.name,
      })
      return {
        ok: false,
        code: -1,
        summary: failure.summary,
        failure: failure.kind,
        ...(failure.hint === undefined ? {} : { hint: failure.hint }),
      }
    }
    const outcome = await this.mutate(root, 'Push', args, {
      action: 'Push',
      remotes,
      branch: branch.name,
      credentialKey: chosen,
    })
    if (outcome.ok) return { ...outcome, branch: await this.branchSummary(root) }
    // ★ 自动同步只对"普通的推不上去"生效：强推被租约拒、凭据失败、没有远端
    //   各有各的下一步 —— 替用户再拉一遍只会把真正的错误压过去。
    if (!force && outcome.failure === 'non-fast-forward' && this.config.pushAutoSync) {
      return this.pushAfterAutoSync(
        workspaceFileScope,
        repo,
        root,
        setUpstream,
        tags,
        remotes,
        chosen,
        outcome,
      )
    }
    return this.withPushRemedy(root, outcome, remotes, chosen)
  }

  /**
   * 拼 push 的 argv（不执行）。
   *
   * 单独抽出来，是因为自动同步的**第二次推送**必须和第一次走同一条拼装逻辑 ——
   * 两处各写一份迟早会分叉（比如 `--tags` 只加了一边）。
   * @param branch - 当前分支摘要（决定有没有上游、是不是 detached）。
   * @param chosen - 首次推送选中的远端（只有 `-u` 那条路用得到）。
   * @param setUpstream - 没有上游时是否 `-u`。
   * @param force - 是否强推（决定租约参数）。
   * @param tags - 是否连 tag 一起推。
   * @returns argv；空数组 = 既没有上游又没打算建上游，调用方报 `no-upstream`。
   */
  private pushArgs(
    branch: GitBranchSummary,
    chosen: GitRemote | undefined,
    setUpstream: boolean,
    force: boolean,
    tags: boolean,
  ): string[] {
    // `--force-if-includes`（VSCode 的 `useForcePushIfIncludes`，默认 true）比裸的
    // `--force-with-lease` 更严：远端在你**上次 fetch 之后**又动过也拒绝。
    const forceArgs = force
      ? this.config.useForcePushIfIncludes
        ? ['--force-with-lease', '--force-if-includes']
        : ['--force-with-lease']
      : []
    return branch.upstream === undefined
      ? setUpstream && chosen !== undefined && branch.name !== '' && !branch.detached
        ? ['push', '-u', chosen.name, branch.name, ...(tags ? ['--tags'] : [])]
        : []
      : ['push', ...forceArgs, ...(tags ? ['--tags'] : [])]
  }

  /**
   * 推送被 `non-fast-forward` 拒绝后的一次性自动整合：fetch → pull → 再推一次。
   *
   * 为什么要有这一步：用户提交完点推送，远端在他提交期间又动了 —— 这时让他自己
   * 点一遍「拉取」再点「推送」纯属仪式。没有冲突就顺手整合再推，是 VSCode 和
   * IDEA 的既有体验（也是这次用户报的原话）。
   *
   * ★ 只有一次：最后那次重推是 `mutate` 裸推送，**不再进入** `push()` —— 否则
   *   远端每动一次就多套一层自动同步，极端情况下能把一次点击拖成一串网络请求。
   *
   * ★ 冲突就停在 Pull：合并结果必须由用户看（尤其是"同一行两边都改了"这种），
   *   替用户猜一个方向比直接报错更糟。返回的 `failure` 是 `conflict` 而不是
   *   `non-fast-forward`：界面上"去解决冲突"和"再拉一次"是两个不同的下一步。
   * @param workspaceFileScope - 网关解析出的 workspace root（pull 复用）。
   * @param repo - 仓库相对路径（pull 复用）。
   * @param root - 仓库根（已经解析过）。
   * @param setUpstream - 原 push 的 `-u` 意图（重推时拼 argv 用）。
   * @param tags - 原 push 的 `--tags` 意图（重推时拼 argv 用）。
   * @param remotes - 已经读好的远端列表（省一次 `git remote -v`）。
   * @param credentialKey - 与当次 push 同一个远端：会话凭据按它取。
   * @param rejected - 第一次 push 的失败结果。**不能吞**：最坏情况下用户要能
   *   从 `detail` / `hint` 里看到"当时是被 non-fast-forward 拒的"。
   * @returns 自动整合后的结果；`steps` 里是 Fetch / Pull / Push 的各自结论。
   */
  private async pushAfterAutoSync(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    root: string,
    setUpstream: boolean,
    tags: boolean,
    remotes: readonly GitRemote[],
    credentialKey: GitRemote | undefined,
    rejected: GitCommandOutcome,
  ): Promise<GitCommandOutcome> {
    const steps: GitStepOutcome[] = []
    // ★ 先 fetch：ahead/behind 读的是 remote-tracking ref，刚被拒的这一刻恰好是
    //   它最旧的时候（本地以为 0 落后，其实远端已经多了几个提交）。抓取是安全的：
    //   push 已经被远端拒了 ⇒ 网络与凭据都是通的。
    const fetched = await this.mutate(root, 'Fetch', ['fetch', '--quiet'], {
      action: 'Fetch',
      remotes,
      credentialKey,
    })
    steps.push(toStep('Fetch', fetched))
    if (!fetched.ok) {
      // 没有新快照就不猜落后多少：退回既有提示（它会再抓一次、给出 ahead/behind
      // 计数）。多一次网络操作，但换来的是完整的"还差几个提交"而不是猜。
      return { ...(await this.withPushRemedy(root, rejected, remotes, credentialKey)), steps }
    }
    const branch = await this.branchSummary(root)
    if (branch.behind === 0) {
      // 抓完还是没落后（远端刚被回滚，或 tracking ref 不可用）：没有可整合的提交，
      // 没必要 pull 一次空合并，直接走既有提示。
      return { ...(await this.withPushRemedy(root, rejected, remotes, credentialKey)), steps }
    }
    // 复用 pull 的既有逻辑：`false` 时按 pullMode，`rebaseWhenSync` 显式 true 才 --rebase。
    const pulled = await this.pull(workspaceFileScope, repo, this.config.rebaseWhenSync)
    steps.push(toStep('Pull', pulled))
    if (!pulled.ok) {
      if (pulled.failure === 'conflict') {
        return {
          ok: false,
          code: pulled.code,
          // 前缀点明"这是自动同步卡住了"，后缀保留 conflict 的原话 —— 用户才知道
          // 不是自己点错了按钮，也不用再推一次。
          summary: `Push was rejected; the automatic pull stopped at conflicts: ${pulled.summary}`,
          ...(pulled.detail === undefined
            ? rejected.detail === undefined
              ? {}
              : { detail: rejected.detail }
            : { detail: pulled.detail }),
          failure: 'conflict',
          ...(pulled.hint === undefined ? {} : { hint: pulled.hint }),
          ...(pulled.conflicts === undefined ? {} : { conflicts: pulled.conflicts }),
          steps,
          branch: await this.branchSummary(root),
        }
      }
      // 其它 pull 失败（凭据、dirty-worktree…）原样带回：这些的下一步和 push 无关，
      // 前缀只负责说明"是自动同步停在了 Pull"，不改变失败类别。
      return {
        ...pulled,
        summary: `Push was rejected; the automatic sync stopped at Pull: ${pulled.summary}`,
        steps,
      }
    }
    // 再推一次。argv 仍按当次的意图拼：一次 pull 不会改变"有没有上游"（能 pull
    // 就说明有上游），也不会改变 `--tags` 的选择。
    const after = await this.branchSummary(root)
    const retryArgs = this.pushArgs(after, credentialKey, setUpstream, false, tags)
    if (retryArgs.length === 0) {
      // 理论上走不到（behind > 0 意味着有上游）；防御一下，别把一次点击变成空跑。
      return { ...(await this.withPushRemedy(root, rejected, remotes, credentialKey)), steps }
    }
    const retried = await this.mutate(root, 'Push', retryArgs, {
      action: 'Push',
      remotes,
      branch: after.name,
      credentialKey,
    })
    steps.push(toStep('Push', retried))
    if (!retried.ok) {
      // 第二次仍失败（比如这期间远端又动了）走既有补救，但**不再**自动同步。
      return { ...(await this.withPushRemedy(root, retried, remotes, credentialKey)), steps }
    }
    return {
      ...retried,
      summary: 'Push succeeded after automatically integrating the remote commits',
      steps,
      branch: await this.branchSummary(root),
    }
  }

  /**
   * 推送被拒时，把「到底差几个提交」补进提示里。
   *
   * 为什么值得单独一步：`non-fast-forward` 的通用提示只说"先拉取再推送"，
   * 用户看不到**差多少** —— 而"远端有 3 个提交你本地没有"和"远端有一百个"
   * 是两种完全不同的处境（前者点一下就完事，后者得先弄清别人改了什么）。
   *
   * ★ 计数前必须先**抓一次**：ahead/behind 读的是 remote-tracking ref，
   * 也就是"上次抓取时的快照"。而刚被拒的这一刻恰恰是这个快照最旧的时候
   * （本地以为 0 落后，其实远端已经多了 3 个）。这里抓取是安全的：
   * push 已经被远端拒了 ⇒ 网络与凭据都是通的，抓取不会卡在认证上。
   * 抓取失败也不影响给提示，只是计数退化成"不知道"。
   *
   * 只对 `non-fast-forward` 生效：其它失败（凭据、主机指纹、没有远端）补计数
   * 没有意义，反而会把真正的下一步挤到后面。文案本身在
   * `failures.ts` 的 `pushRejectedHint()` 里（纯函数，有单测）。
   * @param root - 仓库根。
   * @param outcome - `mutate` 给出的失败结果。
   * @param remotes - 已经读好的远端列表（省一次 `git remote -v`）。
   * @param credentialKey - 用哪个远端取会话凭据（与刚才那次 push 同一个）。
   * @returns 带上计数提示的结果（不是 `non-fast-forward` 时原样返回）。
   */
  private async withPushRemedy(
    root: string,
    outcome: GitCommandOutcome,
    remotes: readonly GitRemote[],
    credentialKey: GitRemote | undefined,
  ): Promise<GitCommandOutcome> {
    if (outcome.failure !== 'non-fast-forward') return outcome
    const fetched = await this.mutate(root, 'Fetch', ['fetch', '--quiet'], {
      action: 'Fetch',
      remotes,
      credentialKey,
    })
    if (!fetched.ok) this.debug('push remedy: the fetch failed, so ahead/behind may be stale')
    const branch = await this.branchSummary(root)
    return {
      ...outcome,
      // ★ 把 ahead/behind/upstream 一起挂在结果上：客户端要按这些数字拼**本地化**的
      //   提示（宿主拿不到 ctx.locale，只能给语义数据 + 英文兜底）。
      branch,
      hint: pushRejectedHint({
        ...(branch.upstream === undefined ? {} : { upstream: branch.upstream }),
        ahead: branch.ahead,
        behind: branch.behind,
      }),
    }
  }

  /**
   * 同步：先拉后推（VSCode 状态栏那颗同步按钮）。
   *
   * 两步分别记账 —— "拉下来了但推不上去"和"根本没拉下来"是两件事，
   * 只给最后一句会把它们说成同一个"同步失败"。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param rebase - 这一次用变基整合（`--rebase`）。传 `false` 时仍然看
   *   `rebaseWhenSync` 配置 —— 对齐 VSCode：默认合并，变基要么是配置、
   *   要么是用户这一次显式选的（菜单里的「同步（变基）」）。
   * @returns 命令结果；`steps` 里是每一步的结论。
   */
  @Remote
  async sync(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    rebase: boolean,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const before = await this.branchSummary(root)
    if (before.upstream === undefined) {
      const failure = classifyGitFailure(`fatal: The current branch ${before.name} has no upstream branch`, {
        action: 'Sync',
        branch: before.name,
      })
      return {
        ok: false,
        code: -1,
        summary: failure.summary,
        failure: failure.kind,
        ...(failure.hint === undefined ? {} : { hint: failure.hint }),
      }
    }
    const steps: GitStepOutcome[] = []
    /**
     * push 自己可能还有子步骤（推送被拒 → 自动 fetch/pull/重推，见
     * `pushAfterAutoSync()`）。同步的 steps 要把它们摊平带出去，否则界面/工具只看到
     * "Push 失败"却看不到"其实自动拉取过、冲突了"。
     */
    let pushSteps: readonly GitStepOutcome[] = []
    if (before.behind > 0) {
      const pulled = await this.pull(workspaceFileScope, repo, rebase || this.config.rebaseWhenSync)
      steps.push(toStep('Pull', pulled))
      if (!pulled.ok) {
        return {
          ok: false,
          code: pulled.code,
          summary: `Sync stopped at Pull: ${pulled.summary}`,
          ...(pulled.detail === undefined ? {} : { detail: pulled.detail }),
          ...(pulled.failure === undefined ? {} : { failure: pulled.failure }),
          ...(pulled.auth === undefined ? {} : { auth: pulled.auth }),
          ...(pulled.hint === undefined ? {} : { hint: pulled.hint }),
          steps,
        }
      }
    }
    const after = await this.branchSummary(root)
    if (after.ahead > 0 || before.ahead > 0) {
      const pushed = await this.push(workspaceFileScope, repo, false, false, false)
      steps.push(toStep('Push', pushed))
      pushSteps = pushed.steps ?? []
      if (!pushed.ok) {
        return {
          ok: false,
          code: pushed.code,
          // 自动同步撞上冲突时，pushed.summary 已经把"推送被拒 + 自动拉取停在冲突"
          // 说全了；再套一句 "Sync stopped at Push:" 会变成自相矛盾的双前缀。
          summary:
            pushed.failure === 'conflict' ? pushed.summary : `Sync stopped at Push: ${pushed.summary}`,
          ...(pushed.detail === undefined ? {} : { detail: pushed.detail }),
          ...(pushed.failure === undefined ? {} : { failure: pushed.failure }),
          ...(pushed.auth === undefined ? {} : { auth: pushed.auth }),
          ...(pushed.hint === undefined ? {} : { hint: pushed.hint }),
          ...(pushed.conflicts === undefined ? {} : { conflicts: pushed.conflicts }),
          steps: [...steps, ...pushSteps],
        }
      }
    }
    const branch = await this.branchSummary(root)
    return {
      ok: true,
      code: 0,
      summary: steps.length === 0 ? 'Already up to date with the remote' : 'Sync complete',
      // 先同步自己的 Pull/Push 记账，再摊平 push 内部的自动整合步骤（如果有）。
      steps: [...steps, ...pushSteps],
      branch,
    }
  }

  /**
   * 添加远端。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param name - 远端名（如 `origin`）。
   * @param url - 远端 URL。
   * @returns 命令结果。
   */
  @Remote
  async addRemote(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    name: string,
    url: string,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const bad = assertRef(name, 'Remote name')
    if (bad !== undefined) return { ok: false, code: -1, summary: bad }
    if (url.trim() === '') return { ok: false, code: -1, summary: 'The remote URL cannot be empty' }
    return this.mutate(root, 'Add remote', ['remote', 'add', name, url.trim()], { action: 'Add remote' })
  }

  /**
   * 删除远端。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param name - 远端名。
   * @returns 命令结果。
   */
  @Remote
  async removeRemote(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    name: string,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const bad = assertRef(name, 'Remote name')
    if (bad !== undefined) return { ok: false, code: -1, summary: bad }
    return this.mutate(root, 'Delete remote', ['remote', 'remove', name], { action: 'Delete remote' })
  }

  /**
   * 改远端 URL。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param name - 远端名。
   * @param url - 新 URL。
   * @param push - `true` 时只改 push URL。
   * @returns 命令结果。
   */
  @Remote
  async setRemoteUrl(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    name: string,
    url: string,
    push: boolean,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const bad = assertRef(name, 'Remote name')
    if (bad !== undefined) return { ok: false, code: -1, summary: bad }
    if (url.trim() === '') return { ok: false, code: -1, summary: 'The remote URL cannot be empty' }
    return this.mutate(
      root,
      'Change remote URL',
      ['remote', 'set-url', ...(push ? ['--push'] : []), name, url.trim()],
      { action: 'Change remote URL' },
    )
  }

  // ───────────────────────── 写：stash / tag / 配置 / 凭据 ─────────────────────────

  /**
   * 存 stash。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param includeUntracked - 连未跟踪文件一起存。
   * @param message - 自定义消息；空串用 git 默认。
   * @param keepIndex - 存完保留暂存区（`--keep-index`）。
   * @returns 命令结果。
   */
  @Remote
  async stashPush(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    includeUntracked: boolean,
    message: string,
    keepIndex: boolean,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    return this.mutate(
      root,
      'Stash',
      [
        'stash',
        'push',
        ...(includeUntracked ? ['-u'] : []),
        ...(keepIndex ? ['--keep-index'] : []),
        ...(message.trim() === '' ? [] : ['-m', message]),
      ],
      { action: 'Stash' },
    )
  }

  /**
   * 应用 / 弹出 stash。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param index - `stash@{index}` 里的序号。
   * @param pop - `true` 用 `pop`（应用后删掉），`false` 用 `apply`。
   * @returns 命令结果。
   */
  @Remote
  async stashApply(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    index: number,
    pop: boolean,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const at = Number.isInteger(index) && index >= 0 ? index : 0
    return this.mutate(root, pop ? 'Pop stash' : 'Apply stash', ['stash', pop ? 'pop' : 'apply', `stash@{${String(at)}}`], {
      action: pop ? 'Pop stash' : 'Apply stash',
    })
  }

  /**
   * 删除一条 stash。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param index - 序号。
   * @returns 命令结果。
   */
  @Remote
  async stashDrop(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    index: number,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const at = Number.isInteger(index) && index >= 0 ? index : 0
    return this.mutate(root, 'Delete stash', ['stash', 'drop', `stash@{${String(at)}}`], { action: 'Delete stash' })
  }

  /**
   * 清空所有 stash（VSCode 的 `git.stashDropAll`）。
   *
   * ⚠️ 这是**不可逆**的：stash 不是提交，删掉之后 `git fsck` 也未必捞得回来
   * （它挂在 `refs/stash` 的 reflog 上，reflog 过期就真没了）。所以界面那边
   * 必须过一次带勾选项的确认框 —— 对齐 VSCode 的 `git.confirmSync` 那类
   * 破坏性操作的默认行为。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @returns 命令结果。
   */
  @Remote
  async stashClear(workspaceFileScope: WorkspaceFileScope, repo: string): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    return this.mutate(root, 'Clear stash', ['stash', 'clear'], { action: 'Clear stash' })
  }

  /**
   * 建 tag。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param name - tag 名。
   * @param ref - 目标引用；空串 = HEAD。
   * @param message - 非空时建**附注标签**（`-a -m`）。
   * @returns 命令结果。
   */
  @Remote
  async createTag(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    name: string,
    ref: string,
    message: string,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const bad = assertRef(name, 'Tag name')
    if (bad !== undefined) return { ok: false, code: -1, summary: bad }
    if (ref !== '') {
      const badRef = assertRef(ref, 'Target ref')
      if (badRef !== undefined) return { ok: false, code: -1, summary: badRef }
    }
    const args = [
      'tag',
      ...(message.trim() === '' ? [] : ['-a', '-m', message]),
      name,
      ...(ref === '' ? [] : [ref]),
    ]
    return this.mutate(root, 'Create tag', args, { action: 'Create tag' })
  }

  /**
   * 删 tag。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param name - tag 名。
   * @returns 命令结果。
   */
  @Remote
  async deleteTag(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    name: string,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    const bad = assertRef(name, 'Tag name')
    if (bad !== undefined) return { ok: false, code: -1, summary: bad }
    return this.mutate(root, 'Delete tag', ['tag', '-d', name], { action: 'Delete tag' })
  }

  /**
   * 写 user.name / user.email。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param userName - 名字；空串 = 不动。
   * @param userEmail - 邮箱；空串 = 不动。
   * @param global - 写进 `--global` 还是当前仓库。
   * @returns 命令结果。
   */
  @Remote
  async setIdentity(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    userName: string,
    userEmail: string,
    global: boolean,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    if (userName.trim() === '' && userEmail.trim() === '') {
      return { ok: false, code: -1, summary: 'Fill in at least a name or an email' }
    }
    const scope = global ? ['--global'] : []
    const steps: GitStepOutcome[] = []
    for (const [key, value] of [
      ['user.name', userName],
      ['user.email', userEmail],
    ] as const) {
      if (value.trim() === '') continue
      const outcome = await this.mutate(root, `Set ${key}`, ['config', ...scope, key, value.trim()], {
        action: `Set ${key}`,
      })
      steps.push({ label: key, ok: outcome.ok, summary: outcome.summary })
      if (!outcome.ok) {
        return { ...outcome, summary: `Failed to set ${key}: ${outcome.summary}`, steps }
      }
    }
    return {
      ok: true,
      code: 0,
      summary: `Set ${steps.map((step) => step.label).join(' / ')}${global ? ' (global)' : ''}`,
      steps,
    }
  }

  /**
   * 保存远端凭据。
   *
   * `persist = true` 走 `git credential approve`，交给系统的凭据管理器
   * （macOS 是 `osxkeychain`）；没配 helper 时先设一个，并在结论里说清楚 ——
   * 悄悄改用户全局配置是不能接受的。
   *
   * `persist = false` 只留在本进程内存里，后续网络命令用一个内联 helper
   * 从环境变量读，**不落盘、不改配置**。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径（只用于找 helper 的作用域）。
   * @param host - 主机名。
   * @param protocol - `https` / `ssh` / 其它。
   * @param username - 用户名。
   * @param password - 口令或访问令牌。
   * @param persist - 是否写进系统凭据管理器。
   * @returns 命令结果。
   */
  @Remote
  async storeCredential(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    host: string,
    protocol: string,
    username: string,
    password: string,
    persist: boolean,
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    if (host.trim() === '') return { ok: false, code: -1, summary: 'The host name is empty' }
    if (username === '' || password === '') {
      return { ok: false, code: -1, summary: 'Both the username and the password are required' }
    }
    const key = `${protocol}://${host}`
    this.sessionCredentials.set(key, { username, password })
    if (!persist) {
      this.debug(`credential stored in session only for ${key}`)
      return { ok: true, code: 0, summary: 'Credentials are held in this process\'s memory (lost on restart)' }
    }

    let helper = await this.configValue(root, 'credential.helper')
    const steps: GitStepOutcome[] = []
    if (helper === '') {
      const wanted = this.config.credentialHelper
      if (wanted === '') {
        return {
          ok: true,
          code: 0,
          summary: 'Credentials last for this session only (no credential.helper configured)',
          hint: 'To remember them for good, run `git config --global credential.helper osxkeychain` first (macOS).',
        }
      }
      const configured = await this.mutate(
        root,
        'Set credential helper',
        ['config', '--global', 'credential.helper', wanted],
        { action: 'Set credential helper' },
      )
      steps.push({ label: 'credential.helper', ok: configured.ok, summary: configured.summary })
      if (!configured.ok) return { ...configured, summary: `Failed to set the credential helper: ${configured.summary}`, steps }
      helper = wanted
    }

    const payload = [
      `protocol=${protocol}`,
      `host=${host}`,
      `username=${username}`,
      `password=${password}`,
      '',
      '',
    ].join('\n')
    const stored = await this.mutate(root, 'Save credentials', ['credential', 'approve'], {
      stdin: payload,
      action: 'Save credentials',
    })
    steps.push({ label: 'credential approve', ok: stored.ok, summary: stored.summary })
    if (!stored.ok) {
      return {
        ...stored,
        summary: `Credentials could not be written to ${helper}: ${stored.summary}`,
        hint: 'The credentials still apply to this process only; expand the raw output in the result to see why.',
        steps,
      }
    }
    return {
      ok: true,
      code: 0,
      summary: `Credentials stored in ${helper} (git in a terminal can use them too)`,
      steps,
    }
  }

  /**
   * 把路径加进 `.gitignore`（VSCode 的 "Add to .gitignore"）。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径。
   * @param paths - 要忽略的仓库相对路径。
   * @returns 命令结果。
   */
  @Remote
  async addToGitignore(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    paths: string[],
  ): Promise<GitCommandOutcome> {
    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    if (paths.length === 0) return { ok: false, code: -1, summary: 'No path is selected' }
    const bad = invalidRepoPaths(paths)
    if (bad.length > 0) {
      return { ok: false, code: -1, summary: 'Only repository-relative paths are accepted', detail: bad.join('\n') }
    }
    const target = await this.ctx.fs.resolve('.gitignore', { cwd: root })
    const existing = (await this.ctx.fs.readText(target).catch(() => '')) || ''
    const lines = new Set(existing.split('\n').map((line) => line.trim()))
    const added: string[] = []
    for (const path of paths) {
      const entry = `/${path}`
      if (lines.has(entry) || lines.has(path)) continue
      lines.add(entry)
      added.push(entry)
    }
    if (added.length === 0) {
      return { ok: true, code: 0, summary: 'These paths are already in .gitignore' }
    }
    const body = existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`
    await this.ctx.fs.writeText(target, `${body}${added.join('\n')}\n`)
    return {
      ok: true,
      code: 0,
      summary: `Ignored ${String(added.length)} entries`,
      detail: added.join('\n'),
    }
  }

  // ───────────────────────── Git 路径（IDE 配置） ─────────────────────────

  /**
   * IDE 配置「Git 路径」节读到的设置。
   * @returns 用户手动设置的路径（空串 = 自动查找）以及是否能落盘。
   */
  @Remote
  gitPathSettings(): GitPathSettings {
    return { path: this.gitPathOverride ?? '', persistent: this.gitPathStore !== undefined }
  }

  /**
   * 保存手动指定的 Git 路径。
   *
   * `reset: true` 或 `path` 为 undefined / 空串 = 清除覆盖、回到自动查找。
   * 路径变更后立即清掉 GitRunner 的缓存，下一次 git 调用就按新路径解析。
   * @param patch - 要写入的路径或重置指令。
   * @returns 保存后的设置。
   */
  @Remote
  async saveGitPathSettings(patch: GitPathSettingsPatch): Promise<GitPathSettings> {
    const raw = patch.reset === true ? undefined : patch.path
    const next = raw?.trim()
    if (next === undefined || next === '') {
      this.gitPathOverride = undefined
      await this.gitPathStore?.reset()
      this.runner.setConfiguredPath(undefined)
      this.debug('gitPath: using auto-detection')
      return this.gitPathSettings()
    }
    this.gitPathOverride = next
    await this.gitPathStore?.write(next)
    this.runner.setConfiguredPath(next)
    this.debug(`gitPath: using configured path ${next}`)
    return this.gitPathSettings()
  }

  // ───────────────────────── AI：写提交信息 ─────────────────────────

  /**
   * 设置页要摊开的 AI 设置。
   *
   * 不做成 `effectiveConfig()` 的一部分：那一份是 loader 配置，这一份还要带
   * 内置默认提示词、用户是否自定义过、存储可不可用 —— 形状完全不同。
   * @returns 当前生效值 + 部署默认 + 几个界面要用的标志位。
   */
  @Remote
  commitMessageSettings(): GitCommitMessageSettings {
    const effective = this.effectiveCommitMessageSettings()
    const customizedKeys = customizedKeysOf(this.commitMessageOverride)
    return {
      enabled: effective.enabled,
      provider: effective.provider,
      model: effective.model,
      reasoningEffort: effective.reasoningEffort,
      prompt: effective.prompt,
      defaultPrompt: DEFAULT_COMMIT_MESSAGE_PROMPT,
      configured: {
        enabled: this.config.commitMessageEnabled,
        provider: this.config.commitMessageProvider,
        model: this.config.commitMessageModel,
        reasoningEffort: this.config.commitMessageReasoningEffort,
        prompt: this.config.commitMessagePrompt,
      },
      customized: customizedKeys.length > 0,
      customizedKeys,
      persistent: this.commitMessageStore !== undefined,
      available: this.ctx.get('llm') !== undefined,
    }
  }

  /**
   * 设置页的模型下拉数据源。
   *
   * 走 `ctx.llm` 的注册表而不是 `sessionController.modelCatalog()`：后者要拉进
   * 整个 Session Remote 栈，而这里只需要"有哪些 provider、各有哪些模型"。
   * 单个 provider 列不出模型不算整体失败（那个 provider 的下拉是空的，别的照常）。
   * @returns provider 分组；一个 provider 都没有时带 `error`。
   */
  @Remote
  async commitMessageCatalog(): Promise<GitCommitMessageCatalog> {
    const llm = this.ctx.get('llm')
    if (llm === undefined) return { providers: [], error: 'The host has no model service mounted (ctx.llm)' }

    const providers: GitCommitMessageProvider[] = []
    for (const info of llm.listProviders()) {
      let models: GitCommitMessageModel[] = []
      try {
        models = (await llm.listModels(info.id)).map((model) => ({ id: model.id, name: model.name }))
      } catch (cause) {
        this.debug(`commitMessage: listModels(${info.id}) failed: ${String(cause)}`)
      }
      providers.push({ id: info.id, name: info.name, models })
    }
    return providers.length === 0
      ? { providers, error: 'No model provider is registered' }
      : { providers }
  }

  /**
   * 某个 provider/model 上可选的推理等级。
   *
   * 等级**不能塞进 `commitMessageCatalog`**：目录走 `listModels`（一次拿全部模型，
   * 但没有等级），等级只有 `resolveModelInfo(provider, model)` 知道 —— 给几十个模型
   * 逐个 resolve 会让设置页变慢（有些适配器要联网发现）。所以做成**选中模型后单独问**。
   *
   * **不抛异常**：路由不认识、适配器不支持都是要显示给用户看的信息。
   *
   * ⚠️ 参数名是**线上契约**（SRC 从源码抠参数名）：`signal` 必须在最后。
   * @param route - 要查的 provider/model。
   * @param signal - 调用方取消（用户改了模型名，上一次查询作废）。
   * @returns 可选等级与适配器默认；查不到时带 `error`。
   */
  @Remote
  async commitMessageReasoning(
    route: GitCommitMessageRoute,
    signal?: AbortSignal,
  ): Promise<GitCommitMessageReasoning> {
    const llm = this.ctx.get('llm')
    if (llm === undefined) return { efforts: [], error: 'The host has no model service mounted (ctx.llm)' }

    const provider = route.provider.trim()
    const model = route.model.trim()
    if (provider === '' || model === '') return { efforts: [] }

    try {
      const info = await llm.resolveModelInfo(provider, model, signal)
      const reasoning = info.reasoning
      if (reasoning === undefined) return { efforts: [] }
      const efforts: GitCommitMessageEffort[] = reasoning.efforts.map((effort) => ({
        id: effort.id,
        name: effort.name,
        ...(effort.description === undefined ? {} : { description: effort.description }),
      }))
      return reasoning.defaultEffort === undefined
        ? { efforts }
        : { efforts, defaultEffort: reasoning.defaultEffort }
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause)
      this.debug(`commitMessage: resolveModelInfo(${provider}/${model}) failed: ${detail}`)
      return { efforts: [], error: detail }
    }
  }

  /**
   * 保存 AI 设置。
   *
   * `reset: true` = 删掉整个用户层、回到 loader 默认；`unset` = 只删列出的键
   * （单行「恢复默认」），其余保留；删光之后记录本身也删掉，回到默认。
   * 补丁里给的字段写进用户层 —— **即使值等于 loader 默认**，也算一次用户覆盖。
   * @param patch - 只给要改的字段。
   * @returns 保存后的设置全貌。
   */
  @Remote
  async saveCommitMessageSettings(patch: GitCommitMessageSettingsPatch): Promise<GitCommitMessageSettings> {
    if (patch.reset === true) {
      this.commitMessageOverride = undefined
      await this.commitMessageStore?.reset()
      this.debug('commitMessage: settings reset to the loader defaults')
      return this.commitMessageSettings()
    }

    const next: {
      enabled?: boolean | undefined
      provider?: string | undefined
      model?: string | undefined
      reasoningEffort?: string | undefined
      prompt?: string | undefined
    } = { ...this.commitMessageOverride }
    if (patch.enabled !== undefined) next.enabled = patch.enabled
    if (patch.provider !== undefined) next.provider = patch.provider
    if (patch.model !== undefined) next.model = patch.model
    if (patch.reasoningEffort !== undefined) next.reasoningEffort = patch.reasoningEffort
    if (patch.prompt !== undefined) next.prompt = patch.prompt
    for (const key of patch.unset ?? []) {
      if (!(COMMIT_MESSAGE_SETTING_KEYS as readonly string[]).includes(key)) continue
      delete next[key]
    }

    if (customizedKeysOf(next).length === 0) {
      // 所有用户键都删光了：记录也没有存在的意义（等价于 reset）。
      this.commitMessageOverride = undefined
      await this.commitMessageStore?.reset()
      this.debug('commitMessage: last user key removed; back to the loader defaults')
      return this.commitMessageSettings()
    }

    this.commitMessageOverride = next
    await this.commitMessageStore?.write(next)
    const effective = this.effectiveCommitMessageSettings()
    this.debug(
      `commitMessage: settings saved (enabled=${String(effective.enabled)} ` +
        `provider=${effective.provider || '(follow session)'} model=${effective.model || '(follow session)'} ` +
        `effort=${effective.reasoningEffort || '(adapter default)'} prompt=${String(effective.prompt.length)} chars)`,
    )
    return this.commitMessageSettings()
  }

  /**
   * 让 AI 写一条提交信息。
   *
   * **不抛异常**：模型超时、没配模型、provider 报错都是要显示给用户看的信息。
   *
   * 模型路由按「设置 → 会话当前选中 → 部署默认」挑（见 `pickModelRoute`）；
   * 改动内容按 `request.staged` 取暂存区或工作区（传 `true` 但暂存区为空时退回
   * 工作区）；面板默认提交会先 `add -A`，所以客户端固定传 `false`。
   *
   * ⚠️ 参数名是**线上契约**（SRC 从源码抠参数名）：`signal` 必须在最后，
   * 客户端描述符里对应 `cancellation: { parameter: 'signal' }`。
   * @param workspaceFileScope - 网关解析出的 workspace root。
   * @param repo - 仓库相对路径（空串 = 工作区根本身）。
   * @param request - 附加要求与"看暂存区还是工作区"。
   * @param signal - 调用方取消（用户关掉面板 / 再点一次）。
   * @returns 生成结果。
   */
  @Remote
  async generateCommitMessage(
    workspaceFileScope: WorkspaceFileScope,
    repo: string,
    request: GitCommitMessageRequest,
    signal?: AbortSignal,
  ): Promise<GitCommitMessageResult> {
    const settings = this.effectiveCommitMessageSettings()
    if (!settings.enabled) {
      return { ok: false, summary: 'AI commit messages are turned off in the settings' }
    }

    const llm = this.ctx.get('llm')
    if (llm === undefined) {
      return { ok: false, summary: 'No model service is available', detail: 'The host has no ctx.llm mounted' }
    }

    const routes = this.sessionModelRoutes(workspaceFileScope.sessionId)
    const picked = pickModelRoute({
      configured: {
        provider: settings.provider,
        model: settings.model,
        reasoningEffort: settings.reasoningEffort,
      },
      session: routes.session,
      fallback: routes.fallback,
    })
    if (picked === undefined) {
      return {
        ok: false,
        summary: 'No model is available',
        detail: 'No provider/model is configured in the settings and the current session has no model selected. Pick one in the settings, or select a model in the session first.',
      }
    }

    const root = (await this.repoPath(workspaceRootOf(workspaceFileScope), repo)).path
    // ★ 预算按**这个模型真实的上下文窗口**算（见 resolveCommitDiffBudget 的注释）：
    //   固定值会让大窗口模型上的大改动每次都报"补丁只带了一部分"。
    const budgetBytes = await this.commitMessageDiffBudget(llm, picked.route, signal)
    const collected = await this.commitMessageInput(root, repo, request, budgetBytes)
    const prompt = buildCommitMessagePrompt(settings.prompt, collected.context)
    this.debug(
      `commitMessage: route=${picked.route.provider}/${picked.route.model} (${picked.source}) ` +
        `budget=${String(budgetBytes)}B files=${String(collected.context.files.length)} ` +
        `stat=${String(collected.context.stat.length)} ` +
        `diff=${String(collected.context.diff.length)}B truncated=${String(collected.truncated)}`,
    )

    try {
      const raw = await this.oneShotText(
        llm,
        picked.route,
        prompt,
        workspaceFileScope.sessionId,
        signal,
      )
      const message = normalizeCommitMessage(raw.text)
      if (message === '') {
        return {
          ok: false,
          summary: 'The model produced no commit message',
          detail: raw.text.slice(0, 500),
          route: picked.route,
          routeSource: picked.source,
        }
      }
      return {
        ok: true,
        summary: `Commit message generated (${picked.route.provider}/${picked.route.model})`,
        message,
        route: picked.route,
        routeSource: picked.source,
        truncated: collected.truncated,
        ...(raw.partial ? { partialOutput: true } : {}),
      }
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause)
      this.debug(`commitMessage: generation failed ${detail}`)
      return {
        ok: false,
        summary: 'Failed to generate the commit message',
        detail,
        route: picked.route,
        routeSource: picked.source,
      }
    }
  }

  /**
   * 这次生成能带多少字节的 diff —— 按模型**真实的**上下文窗口算。
   *
   * 三处刻意的选择：
   * - **只读不写**：`resolveModelInfo` 是纯查询（注册表 + 适配器元数据），不改任何状态。
   * - **失败不算失败**：路由不认识、适配器报不出窗口、查询超时 —— 一律按"窗口未知"
   *   回落到 `resolveCommitDiffBudget(undefined)`（固定 192 KiB）。宁可少带一点 diff，
   *   也不能因为一次元数据查询把"生成提交信息"整条链弄挂。
   * - **自带超时 + 跟着调用方取消**：`resolveModelInfo` 在有些适配器上会联网发现模型，
   *   不能让它拖着生成不放；用户关掉面板时这条查询也该立刻作废。
   * @param llm - 模型服务。
   * @param route - provider / model。
   * @param signal - 调用方取消。
   * @returns 本次的 diff 字节预算。
   */
  private async commitMessageDiffBudget(
    llm: LlmRuntime,
    route: AiModelRoute,
    signal?: AbortSignal,
  ): Promise<number> {
    const deadline = AbortSignal.timeout(COMMIT_MESSAGE_MODEL_INFO_TIMEOUT_MS)
    const probe = signal === undefined ? deadline : AbortSignal.any([signal, deadline])
    try {
      const info = await llm.resolveModelInfo(route.provider, route.model, probe)
      return resolveCommitDiffBudget(info.context?.contextWindow)
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause)
      this.debug(
        `commitMessage: resolveModelInfo(${route.provider}/${route.model}) failed, ` +
          `falling back to the unknown-window budget: ${detail}`,
      )
      return resolveCommitDiffBudget(undefined)
    }
  }

  /**
   * 当前生效的 AI 设置：用户存过就用用户那份，否则用 loader 配置。
   *
   * ⚠️ 提示词多走一层 `resolveCommitPrompt`：用户存的如果**正是历史内置默认提示词**
   * （他当时只是换个模型，顺手把默认提示词一起存了下来），要当成"没自定义过" ——
   * 否则升级默认提示词时他永远看不到新版。
   * @returns 各字段的生效值。
   */
  private effectiveCommitMessageSettings(): {
    enabled: boolean
    provider: string
    model: string
    reasoningEffort: string
    prompt: string
  } {
    const stored = this.commitMessageOverride
    return {
      enabled: stored?.enabled ?? this.config.commitMessageEnabled,
      provider: stored?.provider ?? this.config.commitMessageProvider,
      model: stored?.model ?? this.config.commitMessageModel,
      reasoningEffort: stored?.reasoningEffort ?? this.config.commitMessageReasoningEffort,
      prompt: resolveCommitPrompt(stored?.prompt, this.config.commitMessagePrompt),
    }
  }

  /**
   * 会话当前选中的模型路由。
   *
   * 优先级照抄官方 `ApiSessionAgentController.selectionFor`（`api-session-controller`）：
   * 1. `modelSelection` projection 的 `pending` —— 用户刚在会话头部选的（还没发请求）
   * 2. `session.requestHeader()?.config` —— 上一次真实请求用的路由（权威、持久）
   * 3. `agentDefaultModel.currentSelection()` —— 部署默认
   *
   * 推理等级和 provider/model **同一层一起取**（`ModelSelection` 本来就是一个三元组）。
   *
   * ⚠️ 三个来源全部**可选读**（`ctx.get`）：headless 组装里可能一个都没有。
   * 一个都读不到时返回空对象，由 `pickModelRoute` 报"没有可用的模型"。
   * @param sessionId - 会话 id（网关从 workspaceFileScope 里给的）。
   * @returns `session` = 前两步的结果；`fallback` = 部署默认。
   */
  private sessionModelRoutes(sessionId: SessionId): {
    session?: AiModelRoute
    fallback?: AiModelRoute
  } {
    return sessionModelRoutesFromHost(this.ctx, sessionId)
  }

  /**
   * 收集一次生成要用的上下文（文件列表 + diff + 最近提交）。
   *
   * 「看暂存区还是工作区」的规则和提交按钮一致：`request.staged` 为真**且暂存区
   * 确实有东西**时只取暂存侧；否则退回工作区全部改动（含未跟踪文件 —— 它们也是
   * "全部提交"会带上的东西）。
   *
   * `budgetBytes` 由调用方给（`commitMessageDiffBudget` 按模型窗口算）—— 这一层
   * 不自己决定"能给多少"，只负责**在预算内尽量全**：超了就逐文件取、按行裁头部，
   * 并把"哪些只给了一部分 / 哪些没给"逐个写进提示词。
   * @param root - 仓库根绝对路径。
   * @param repo - 仓库相对路径（只用于展示名）。
   * @param request - 生成的请求参数。
   * @param budgetBytes - 本次最多带多少字节 diff。
   * @returns 提示词上下文与"是否被截断"。
   */
  private async commitMessageInput(
    root: string,
    repo: string,
    request: GitCommitMessageRequest,
    budgetBytes: number,
  ): Promise<{ context: CommitMessageContext; truncated: boolean }> {
    const snapshot = await this.snapshot(root)
    const stagedFiles = snapshot.files.filter((file) => file.staged || file.conflicted)
    const useStaged = request.staged && stagedFiles.length > 0
    const files = useStaged ? stagedFiles : snapshot.files

    const diffFlags = ['diff', '--no-color', '--no-ext-diff', '--no-textconv']
    if (useStaged) diffFlags.push('--cached')

    // ── ① 改动统计：`--numstat` 一次拿全部已跟踪文件的增删行数 ──────────────
    // 它是**完整性保证**：补丁会因为预算被省略几个文件，统计永远不漏文件 ——
    // 模型据此知道"这次一共动了哪些文件、各动了多少"。
    const numstat = await this.runner.run([...diffFlags, '--numstat'], { cwd: root })
    const tracked = parseNumstat(numstat.stdout)
    const untrackedFiles = useStaged ? [] : files.filter((file) => file.untracked)
    const statRows = [
      ...tracked.map((entry) => formatStatLine(entry.path, entry.added, entry.deleted)),
      ...untrackedFiles.map((file) => `${file.path} | untracked new file`),
    ]
    const stat = [
      formatStatTotal({
        files: statRows.length,
        added: tracked.reduce((sum, entry) => sum + (entry.added ?? 0), 0),
        deleted: tracked.reduce((sum, entry) => sum + (entry.deleted ?? 0), 0),
        untracked: untrackedFiles.length,
      }),
      ...statRows.slice(0, COMMIT_MESSAGE_MAX_STAT_FILES),
      ...(statRows.length > COMMIT_MESSAGE_MAX_STAT_FILES
        ? [`…(${String(statRows.length - COMMIT_MESSAGE_MAX_STAT_FILES)} more files not listed)`]
        : []),
    ]

    // ── ② 补丁：先整份试一次（绝大多数提交就这一次调用）──────────────────
    const patches: string[] = []
    const clippedNotes: string[] = []
    const omitted: string[] = []
    let used = 0

    const whole = await this.runner.run(diffFlags, {
      cwd: root,
      maxBytes: COMMIT_MESSAGE_MAX_READ_BYTES,
    })
    const wholeBytes = Buffer.byteLength(whole.stdout, 'utf8')
    if (!whole.truncated && wholeBytes <= budgetBytes) {
      if (whole.stdout.trim() !== '') {
        patches.push(whole.stdout)
        used = wholeBytes
      }
    } else if (tracked.length > 0) {
      // ── ③ 太大：**逐文件**取 ──────────────────────────────────────────
      // 宁可少给几个文件，也不给"半截补丁" —— 宿主截断时保留的是流的尾部，
      // 半个 hunk 会让模型以为那就是全部改动（用户看到的"内容不全"）。
      for (const entry of tracked) {
        if (used >= budgetBytes) {
          omitted.push(`${entry.path} (over this prompt's budget)`)
          continue
        }
        // ⚠️ `entry.path` 可能是 `{old => new}` 这种重命名写法，取补丁要用新路径。
        const one = await this.runner.run([...diffFlags, '--', numstatTarget(entry.path)], {
          cwd: root,
          maxBytes: COMMIT_MESSAGE_MAX_FILE_READ_BYTES,
        })
        if (one.truncated) {
          omitted.push(`${entry.path} (the patch for this file exceeds ${String(COMMIT_MESSAGE_MAX_FILE_READ_BYTES / 1024)} KiB)`)
          continue
        }
        if (one.stdout.trim() === '') continue
        const clipped = clipPatch(one.stdout, budgetBytes - used)
        // 预算刚好卡在这个文件开头时可能一行都留不下 —— 那它就是"没给"，
        // 不能说成"前 0 行已给"（模型会以为看到了开头）。
        if (clipped.keptLines === 0) {
          omitted.push(`${entry.path} (over this prompt's budget)`)
          continue
        }
        if (clipped.clippedLines > 0) {
          clippedNotes.push(
            `${entry.path} (first ${String(clipped.keptLines)} lines included, ${String(clipped.clippedLines)} more omitted)`,
          )
        }
        patches.push(clipped.text)
        used += Buffer.byteLength(clipped.text, 'utf8')
      }
    }

    // 未跟踪文件不在 `git diff` 里。用 `--no-index` 让 git 自己渲染出"新增文件"
    // 的补丁（退出码 1 是"有差异"，不是错误），比我们自己拼 hunk 靠谱。
    if (!useStaged) {
      const untracked = untrackedFiles.slice(0, COMMIT_MESSAGE_MAX_UNTRACKED_FILES)
      for (const file of untracked) {
        if (used >= budgetBytes) {
          omitted.push(`${file.path} (over this prompt's budget)`)
          continue
        }
        const result = await this.runner.run(
          ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-index', '--', '/dev/null', file.path],
          { cwd: root, maxBytes: COMMIT_MESSAGE_MAX_FILE_READ_BYTES },
        )
        if (result.truncated) {
          omitted.push(`${file.path} (the new file exceeds ${String(COMMIT_MESSAGE_MAX_FILE_READ_BYTES / 1024)} KiB)`)
          continue
        }
        if (result.stdout.trim() === '') continue
        const clipped = clipPatch(result.stdout, budgetBytes - used)
        if (clipped.keptLines === 0) {
          omitted.push(`${file.path} (over this prompt's budget)`)
          continue
        }
        if (clipped.clippedLines > 0) {
          clippedNotes.push(
            `${file.path} (first ${String(clipped.keptLines)} lines included, ${String(clipped.clippedLines)} more omitted)`,
          )
        }
        patches.push(clipped.text)
        used += Buffer.byteLength(clipped.text, 'utf8')
      }
      if (untrackedFiles.length > untracked.length) {
        omitted.push(
          `(${String(untrackedFiles.length)} untracked new files; only the first ${String(untracked.length)} were included)`,
        )
      }
    }

    const history = await this.runner.run(
      ['log', `--max-count=${String(COMMIT_MESSAGE_HISTORY_COUNT)}`, '--format=%s'],
      { cwd: root },
    )
    const subjects =
      history.exitCode === 0
        ? history.stdout
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line !== '')
        : []

    const branch = snapshot.branch.head ?? '(unknown)'
    const context: CommitMessageContext = {
      repo: repo === '' ? baseName(root) : repo,
      branch,
      files: files.map((file) => formatStatusFile(file)),
      stat,
      diff: renderDiffSection({ patches, clipped: clippedNotes, omitted }),
      history: subjects,
      ...(request.hint.trim() === '' ? {} : { hint: request.hint.trim() }),
    }
    return { context, truncated: clippedNotes.length > 0 || omitted.length > 0 }
  }

  /**
   * 一次性的文本生成调用。
   *
   * 三处刻意的选择：
   * - **不传 `purpose`**：它是个两值联合（`compaction` / `session-title`），
   *   借用任一个都会让适配器按那个用途改变生成策略（比如把思考关掉）。
   * - **手动收 `text-delta`** 而不是用 `BlockAssembler`：只要文本，不需要块组装，
   *   少一个运行时导入。
   * - **适配器的失败不抛异常**，而是以终态 `finish` 块给出（`error` / `aborted`），
   *   所以必须读 finish，不能只 catch。
   *
   * `sessionId` 照传：官方 `session-title` 就是这么做的，它让
   * `session-checkpoint-policy` 在发请求前先落盘，也让适配器带上会话头。
   * @param llm - 模型服务。
   * @param route - provider / model。
   * @param prompt - 完整提示词（作为 user 消息）。
   * @param sessionId - 会话 id。
   * @param signal - 调用方取消。
   * @returns 模型吐出来的原文（未清洗）+ "是不是撞了输出上限"。
   */
  private async oneShotText(
    llm: LlmRuntime,
    route: AiModelRoute,
    prompt: string,
    sessionId: SessionId,
    signal?: AbortSignal,
  ): Promise<{ text: string; partial: boolean }> {
    return generateOneShotText({
      llm,
      route,
      prompt,
      sessionId,
      ...(signal === undefined ? {} : { signal }),
      timeoutMs: COMMIT_MESSAGE_TIMEOUT_MS,
      maxTokens: COMMIT_MESSAGE_MAX_OUTPUT_TOKENS,
    })
  }

  // ───────────────────────── 内部：工作区快照 ─────────────────────────

  /**
   * 扫仓库 + 取每个仓库的状态。
   * @param root - 工作区根绝对路径。
   * @returns 多仓库帧。
   */
  private async workspaceFrame(root: string): Promise<GitWorkspaceFrame> {
    let discovered: RepoDiscovery[]
    let scan: GitWorkspaceFrame['scan']
    try {
      const result = await discoverRepos(this.ctx.fs, root, {
        maxDepth: this.config.repositoryScanMaxDepth,
        ignoredFolders: this.config.repositoryScanIgnoredFolders,
        maxDirs: 2000,
      })
      discovered = [...result.repos]
      scan = result.scan
    } catch (cause) {
      return {
        root,
        repos: [],
        scan: {
          maxDepth: this.config.repositoryScanMaxDepth,
          visited: 0,
          skipped: [],
          truncated: false,
          nested: 0,
        },
        empty: true,
        error: 'Cannot read the workspace directory',
        detail: String(cause),
      }
    }

    // 工作区根自己不是仓库、也没扫到子仓库时，还有一种情况：**根在某个仓库内部**
    // （比如打开的是 `repo/packages/app`）。VSCode 这时会把外层仓库显示出来。
    if (discovered.length === 0) {
      const inside = await this.runner.run(['rev-parse', '--show-toplevel'], { cwd: root })
      const toplevel = inside.stdout.trim()
      if (inside.exitCode === 0 && toplevel !== '' && toplevel !== root) {
        // ⚠️ 仓库根用 **toplevel** 而不是工作区根：`git status` 的路径是相对 cwd 的，
        //    而界面上的路径必须和 cwd 一致（`ctx.fs.resolve(path, { cwd: repo.root })`
        //    要能打开同一个文件）。用工作区根当 cwd 的话，仓库上层的改动会显示成
        //    `../../README.md` —— 既难看，又会被 `invalidRepoPaths` 挡在写操作之外。
        //    VSCode 也是这个选择：仓库根 = toplevel。
        discovered = [{ id: '', name: baseName(toplevel), root: toplevel, kind: 'root', depth: 0 }]
      }
    }

    // ⚠️ 并发取各仓库的状态，但**限流**：一个工作区里有 7 个仓库（dzprint 就是）
    //    时，串行 `git status` 的延迟是 7 倍；不限流则会一次 fork 出 20+ 个 git，
    //    把开发机的 IO 打满。4 是"够快又不吵"的折中。
    const repos = await mapLimited(discovered, 4, (repo) => this.repoFrame(repo))
    return { root, repos, scan, empty: repos.length === 0 }
  }

  /** 取单个仓库的帧。 */
  private async repoFrame(repo: RepoDiscovery): Promise<GitRepoFrame> {
    try {
      const snapshot = await this.snapshot(repo.root)
      const state = await this.repoState(repo.root)
      return {
        repo,
        frame: { snapshot, groups: groupStatus(snapshot.files, this.config.untrackedChanges) },
        branch: {
          name: snapshot.branch.head ?? '(unknown)',
          detached: snapshot.branch.head === '(detached)',
          ...(snapshot.branch.upstream === undefined ? {} : { upstream: snapshot.branch.upstream }),
          ahead: snapshot.branch.ahead,
          behind: snapshot.branch.behind,
          gone: false,
        },
        state,
      }
    } catch (cause) {
      const detail = cause instanceof GitError ? cause.result.stderr || cause.result.stdout : String(cause)
      const failure = classifyGitFailure(detail, { action: 'Read status' })
      return {
        repo,
        error: failure.summary,
        detail: failure.detail === '' ? String(cause) : failure.detail,
      }
    }
  }

  /** 检测未收尾的合并 / 变基 / cherry-pick。 */
  private async repoState(root: string): Promise<GitRepoState> {
    const probe = await this.runner.run(
      [
        'rev-parse',
        '--git-path',
        'MERGE_HEAD',
        '--git-path',
        'rebase-merge',
        '--git-path',
        'rebase-apply',
        '--git-path',
        'CHERRY_PICK_HEAD',
        '--git-path',
        'REVERT_HEAD',
      ],
      { cwd: root },
    )
    if (probe.exitCode !== 0) {
      return { merging: false, rebasing: false, cherryPicking: false, reverting: false, busy: false }
    }
    const paths = probe.stdout.split('\n').map((line) => line.trim())
    const exists = async (index: number): Promise<boolean> => {
      const relative = paths[index]
      if (relative === undefined || relative === '') return false
      const info = await this.ctx.fs
        .resolve(relative, { cwd: root })
        .then((target) => this.ctx.fs.stat(target))
        .catch(() => undefined)
      return info !== undefined
    }
    const [merging, rebaseMerge, rebaseApply, cherryPicking, reverting] = await Promise.all([
      exists(0),
      exists(1),
      exists(2),
      exists(3),
      exists(4),
    ])
    const rebasing = rebaseMerge || rebaseApply
    return {
      merging,
      rebasing,
      cherryPicking,
      reverting,
      busy: merging || rebasing || cherryPicking || reverting,
    }
  }

  /**
   * 解析并校验 `repo` 参数。
   * @param root - 工作区根。
   * @param repo - 仓库相对路径（空串 = 工作区根）。
   * @returns 绝对路径；不合法时抛。
   */
  private async repoPath(root: string, repo: string): Promise<{ path: string }> {
    if (repo === '') return { path: root }
    const bad = invalidRepoPaths([repo])
    if (bad.length > 0) {
      throw new GitError('Only workspace-relative paths are accepted', {
        exitCode: -1,
        signal: null,
        stdout: '',
        stderr: bad.join('\n'),
        truncated: false,
      })
    }
    return { path: `${root}/${repo}` }
  }

  /** 当前分支摘要（轻量：两次 for-each-ref / rev-parse，不跑 status）。 */
  private async branchSummary(root: string): Promise<GitBranchSummary> {
    const head = await this.runner.run(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root })
    const name = head.stdout.trim()
    if (head.exitCode !== 0 || name === '') {
      // 空仓库：还没有 HEAD，但分支名可以从 status 里读。
      const snapshot = await this.snapshot(root).catch(() => undefined)
      const fallback = snapshot?.branch.head ?? ''
      return {
        name: fallback === '' ? '(unknown)' : fallback,
        detached: fallback === '(detached)',
        ahead: 0,
        behind: 0,
        gone: false,
      }
    }
    if (name === 'HEAD') {
      return { name: '(detached)', detached: true, ahead: 0, behind: 0, gone: false }
    }
    const format = '%(upstream:short)%09%(upstream:track)'
    const ref = await this.runner.run(
      ['for-each-ref', `--format=${format}`, `refs/heads/${name}`],
      { cwd: root },
    )
    const [upstream = '', track = ''] = ref.stdout.trim().split('\t')
    return {
      name,
      detached: false,
      ...(upstream === '' ? {} : { upstream }),
      ahead: readTrack(track, 'ahead'),
      behind: readTrack(track, 'behind'),
      gone: track.includes('gone'),
    }
  }

  /** 远端列表（`git remote -v` 的解析）。 */
  private async remoteList(root: string): Promise<GitRemote[]> {
    const result = await this.runner.run(['remote', '-v'], { cwd: root })
    if (result.exitCode !== 0) return []
    const byName = new Map<string, { url: string; pushUrl?: string }>()
    for (const line of result.stdout.split('\n')) {
      if (line.trim() === '') continue
      const match = /^(\S+)\s+(.*?)\s+\((fetch|push)\)$/.exec(line)
      if (match === null) continue
      const name = match[1] ?? ''
      const url = match[2] ?? ''
      const kind = match[3] ?? ''
      const entry = byName.get(name) ?? { url }
      if (kind === 'push') {
        if (entry.url !== url) entry.pushUrl = url
      } else {
        entry.url = url
      }
      byName.set(name, entry)
    }
    return [...byName.entries()].map(([name, entry]) => {
      const parsed = parseRemoteUrl(entry.url)
      return {
        name,
        url: entry.url,
        ...(entry.pushUrl === undefined ? {} : { pushUrl: entry.pushUrl }),
        ...(parsed.host === '' ? {} : { host: parsed.host }),
        protocol: parsed.protocol,
      }
    })
  }

  /** 这个名字是不是远端跟踪分支。 */
  private async isRemoteRef(root: string, name: string): Promise<boolean> {
    const result = await this.runner.run(
      ['for-each-ref', '--format=%(refname:short)', 'refs/remotes'],
      { cwd: root },
    )
    if (result.exitCode !== 0) return false
    return result.stdout.split('\n').some((line) => line.trim() === name)
  }

  /** 读一个 git 配置项；空串表示没配。 */
  private async configValue(root: string, key: string, global = false): Promise<string> {
    const result = await this.runner.run(['config', ...(global ? ['--global'] : []), '--get', key], {
      cwd: root,
    })
    return result.exitCode === 0 ? result.stdout.trim() : ''
  }

  // ───────────────────────── 内部：写操作 ─────────────────────────

  /**
   * 跑一次写命令，并把结果折成 {@link GitCommandOutcome}。
   *
   * 串行化在这里统一做：并发写会抢 `.git/index.lock`，而用户连点两下
   * 「暂存」是完全正常的行为。
   * @param root - 仓库根绝对路径。
   * @param label - 日志里显示的动作名。
   * @param args - 完整子命令参数。
   * @param opts - 路径、stdin、远端上下文等。
   * @returns 命令结果。
   */
  private async mutate(
    root: string,
    label: string,
    args: readonly string[],
    opts: {
      paths?: readonly string[]
      stdin?: string
      action?: string
      remotes?: readonly GitRemote[]
      branch?: string
      credentialKey?: GitRemote | undefined
      timeoutMs?: number
    } = {},
  ): Promise<GitCommandOutcome> {
    const scope = opts.paths === undefined || opts.paths.length === 0 ? '' : ` ${String(opts.paths.length)} paths`
    const action = opts.action ?? label
    return this.serialize(async () => {
      this.debug(`mutate ${label}${scope}`)
      const env = this.credentialEnv(opts.credentialKey)
      // 会话凭据（用户刚在凭据框里填的）用一个内联 helper 挂上去：
      // `-c` 必须垫在子命令之前，GitRunner 的 BASE_ARGS 之后正好。
      const argv = [...this.credentialArgs(opts.credentialKey), ...args]
      let result: GitRunResult | undefined
      // ★ index.lock 撞车重试：见 LOCK_RETRY_ATTEMPTS 的注释。只对"锁被占"重试，
      //   其他失败立刻返回（重试一个语法错误/权限错误毫无意义，还会拖慢报错）。
      for (let attempt = 0; attempt < LOCK_RETRY_ATTEMPTS; attempt += 1) {
        try {
          result = await this.runner.run(argv, {
            cwd: root,
            maxBytes: this.config.maxStatusBytes,
            timeoutMs: opts.timeoutMs ?? this.config.mutateTimeoutMs,
            ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
            ...(env === undefined ? {} : { env }),
          })
        } catch (cause) {
          this.debug(`mutate ${label} spawn failed: ${String(cause)}`)
          return { ok: false, code: -1, summary: `${label} failed`, detail: String(cause) }
        }
        const attemptDetail = (result.stderr.trim() === '' ? result.stdout : result.stderr).trim()
        if (result.exitCode === 0 || !isIndexLockFailure(attemptDetail)) break
        if (attempt === LOCK_RETRY_ATTEMPTS - 1) break
        const delay = LOCK_RETRY_DELAYS_MS[attempt] ?? 160
        this.debug(
          `mutate ${label} hit index.lock, retry ${String(attempt + 1)}/${String(LOCK_RETRY_ATTEMPTS - 1)} in ${String(delay)}ms`,
        )
        // 抖动：两个写操作（面板 + 外部终端）同时退避时别再来一次同步撞车。
        await new Promise((resolve) => setTimeout(resolve, delay + Math.floor(Math.random() * 40)))
      }
      if (result === undefined) {
        return { ok: false, code: -1, summary: `${label} failed`, detail: 'git never ran' }
      }
      const detail = (result.stderr.trim() === '' ? result.stdout : result.stderr).trim()
      if (result.exitCode === 0) {
        const summary = result.stdout.trim().split('\n')[0] ?? ''
        this.debug(`mutate ${label} ok`)
        return {
          ok: true,
          code: 0,
          summary: summary === '' ? `${label} done` : summary,
          ...(detail === '' ? {} : { detail }),
        }
      }
      this.debug(`mutate ${label} failed code=${String(result.exitCode)}`)
      const context: FailureContext = {
        action,
        ...(opts.remotes === undefined
          ? {}
          : { remotes: opts.remotes.map((remote) => ({ name: remote.name, url: remote.url })) }),
        ...(opts.branch === undefined ? {} : { branch: opts.branch }),
      }
      const failure = classifyGitFailure(detail, context)
      return {
        ok: false,
        code: result.exitCode,
        summary: failure.summary,
        detail: failure.detail === '' ? detail : failure.detail,
        failure: failure.kind,
        ...(failure.auth === undefined ? {} : { auth: failure.auth }),
        ...(failure.hint === undefined ? {} : { hint: failure.hint }),
        ...(failure.conflicts === undefined ? {} : { conflicts: failure.conflicts }),
      }
    })
  }

  /**
   * 需要时给网络命令加一个内联凭据 helper。
   *
   * `-c credential.helper=`（空值）先把继承来的 helper 列表清空，再挂上我们的：
   * 它从环境变量读用户名口令，**不落盘**。这样"只记这次会话"是真的只记这次。
   * @param remote - 目标远端（决定用哪一份凭据）。
   * @returns 环境变量表；没有可用凭据时 undefined。
   */
  private credentialEnv(remote: GitRemote | undefined): Record<string, string> | undefined {
    if (remote === undefined) return undefined
    const parsed = parseRemoteUrl(remote.url)
    const credential = this.sessionCredentials.get(`${parsed.protocol}://${parsed.host}`)
    if (credential === undefined) return undefined
    return {
      GIT_DSH_USERNAME: credential.username,
      GIT_DSH_PASSWORD: credential.password,
    }
  }

  /**
   * 内联凭据 helper 的 `-c` 参数。
   *
   * 只在**确实有会话凭据**时才挂 —— 否则会把用户自己配的 helper 清掉。
   * @param remote - 目标远端。
   * @returns 要垫在子命令前的 `-c` 参数；没有凭据时为空数组。
   */
  private credentialArgs(remote: GitRemote | undefined): string[] {
    if (this.credentialEnv(remote) === undefined) return []
    return [
      '-c',
      'credential.helper=',
      '-c',
      'credential.helper=!f() { if [ "$1" = get ]; then echo username=$GIT_DSH_USERNAME; echo password=$GIT_DSH_PASSWORD; fi; }; f',
    ]
  }

  /**
   * 把路径分成已跟踪 / 未跟踪 / 冲突，并挡掉明显不合法的输入。
   * @param root - 仓库根。
   * @param paths - 待分类路径。
   * @returns 分类结果；输入不合法时给一个现成的失败结果。
   */
  private async classify(
    root: string,
    paths: readonly string[],
  ): Promise<{ entries: GitFileStatus[] } | { refused: GitCommandOutcome }> {
    if (paths.length === 0) {
      return { refused: { ok: false, code: -1, summary: 'No path is selected' } }
    }
    // 只接受仓库相对路径：绝对路径与 `..` 都能跳出 workspace，必须在进 git 之前挡掉。
    // 规则本身在 `paths.ts` 里，是纯函数，有独立测试。
    const bad = invalidRepoPaths(paths)
    if (bad.length > 0) {
      return {
        refused: {
          ok: false,
          code: -1,
          summary: 'Only repository-relative paths are accepted',
          detail: bad.join('\n'),
        },
      }
    }
    const snapshot = await this.snapshot(root)
    const byPath = new Map(snapshot.files.map((file) => [file.path, file]))
    const missing = paths.filter((path) => !byPath.has(path))
    if (missing.length > 0) {
      return {
        refused: {
          ok: false,
          code: -1,
          summary: 'The state changed; refresh and retry',
          detail: missing.join('\n'),
        },
      }
    }
    return { entries: paths.map((path) => byPath.get(path) as GitFileStatus) }
  }

  /**
   * 把写操作排成一条链。
   * @param task - 要串行执行的任务。
   * @returns 任务结果。
   */
  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task)
    // 队列本身不能因为某次失败而断掉，所以吞掉结果里的异常。
    this.queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /** 跑一次 porcelain v2 并解析。 */
  private async snapshot(root: string): Promise<GitStatusSnapshot> {
    const result = await this.runner.runOrThrow(
      ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z'],
      { cwd: root, maxBytes: this.config.maxStatusBytes },
    )
    return parseStatusV2(result.stdout, root)
  }

  /** 读一个 workspace 内的文件（只用于未跟踪文件的预览）。 */
  private async readWorkspaceFile(root: string, path: string): Promise<string> {
    const target = await this.ctx.fs.resolve(path, { cwd: root })
    const info = await this.ctx.fs.stat(target)
    if (info === undefined) {
      throw new GitError(`"${path}" is not readable`, {
        exitCode: -1,
        signal: null,
        stdout: '',
        stderr: '',
        truncated: false,
      })
    }
    return this.ctx.fs.readText(target)
  }

  /**
   * 挂上每个仓库的 `.git` 与仓库根两个 watcher，外加工作区根。
   *
   * 每个仓库都挂是有原因的：`.git` 的直属条目覆盖 index/HEAD（`git add`、`commit`），
   * 仓库根的直属条目覆盖顶层文件的新增与删除。工作区根那一个负责"多了/少了一个
   * 仓库"（在子目录里 `git init`）。
   *
   * **都不是递归的** —— 这正是配置里保留 `pollMs` 轮询兜底的原因。
   */
  private async openWatchers(
    root: string,
    repos: readonly GitRepoFrame[],
    notify: () => void,
    signal: AbortSignal,
  ): Promise<Array<() => Promise<void>>> {
    const closes: Array<() => Promise<void>> = []
    const candidates = new Set<string>(['.'])
    for (const entry of repos) {
      candidates.add(entry.repo.id === '' ? '.' : entry.repo.id)
      candidates.add(entry.repo.id === '' ? '.git' : `${entry.repo.id}/.git`)
    }
    for (const candidate of candidates) {
      try {
        const target = await this.ctx.fs.resolve(candidate, { cwd: root })
        const close = await this.ctx.fs.watch(target, notify, signal)
        closes.push(close)
      } catch (cause) {
        // 没有 `.git`（非仓库）或 provider 不支持 watch，都不该让流失败。
        this.debug(`watch ${candidate} unavailable: ${String(cause)}`)
      }
    }
    return closes
  }

  /** 直接 spawn `env`，取回"子进程真正收到的"环境变量表。 */
  private async childEnvironment(root: string): Promise<Map<string, string>> {
    const exe = await this.ctx.subprocess.resolveExecutable('env')
    const handle = this.ctx.subprocess.spawn({
      argv: [exe],
      cwd: root,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 256 * 1024 }, stderr: { maxBytes: 4096 } },
      graceMs: 5000,
    })
    await handle.done
    const text = handle.collected.stdout?.readFrom(0).text ?? ''
    const entries = new Map<string, string>()
    for (const line of text.split('\n')) {
      const eq = line.indexOf('=')
      if (eq > 0) entries.set(line.slice(0, eq), line.slice(eq + 1))
    }
    return entries
  }

  /** 记一条命令（环形缓冲，最新的在最后）。 */
  private recordCommand(record: GitRunRecord): void {
    this.commandSeq += 1
    this.commands.push({
      seq: this.commandSeq,
      ts: Date.now(),
      command: `git ${record.args.map(quoteArg).join(' ')}`,
      cwd: record.cwd,
      exitCode: record.exitCode,
      durationMs: record.durationMs,
      ...(record.error === undefined ? {} : { error: record.error }),
    })
    if (this.commands.length > COMMAND_LOG_LIMIT) {
      this.commands.splice(0, this.commands.length - COMMAND_LOG_LIMIT)
    }
  }

  /** 走插件自己的日志面。 */
  private debug(message: string): void {
    this.log.debug(message)
  }
}

/** 展示用引号：有空格/引号就包起来。 */
function quoteArg(value: string): string {
  if (value === '') return "''"
  if (/[\s'"$]/.test(value)) return `'${value.replaceAll("'", "'\\''")}'`
  return value
}
