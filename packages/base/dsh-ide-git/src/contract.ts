/**
 * host 与客户端共享的 git 结果类型。
 *
 * 单独成文件是为了**客户端能安全地 `import type`**：这里只依赖同样零依赖的
 * `status.ts` / `diff.ts` / `repos.ts` / `failures.ts`，不会把 host 侧的
 * `cordis` / `typert` 拖进客户端 bundle 的类型图里。
 *
 * ★ 阶段 7 起这里的每个"操作"类型都带 `repo`：一个工作区里可能有**多个**
 * git 仓库（VSCode 的 SCM 面板就是这么显示的），所有端点因此都要说明
 * "这是哪个仓库的操作"。`repo` 是仓库相对工作区根的路径，工作区根本身是仓库时
 * 是空串（见 `repos.ts` 的 `RepoDiscovery.id`）。
 */
import type { GitStatusSnapshot, GitStatusGroups } from './status.js'
import type { DiffHunk } from './diff.js'
import type { GitScanInfo, RepoDiscovery } from './repos.js'
import type { GitFailure, GitFailureKind, GitAuthRequest } from './failures.js'

export type {
  GitStatusSnapshot,
  GitStatusGroups,
  GitFileStatus,
  GitBranchInfo,
  GitChangeCode,
} from './status.js'
export type { DiffHunk, DiffLine, DiffLineKind } from './diff.js'
export type { GitScanInfo, RepoDiscovery } from './repos.js'
export type { GitFailure, GitFailureKind, GitAuthRequest } from './failures.js'

/** 一次 diff 查询的结果。 */
export interface GitFileDiff {
  /** 仓库相对路径。 */
  readonly path: string
  /** 取的是暂存侧还是工作区侧。 */
  readonly staged: boolean
  /** 未跟踪文件走的是"读文件再全标新增"的路径，不是 git diff。 */
  readonly synthesized: boolean
  readonly binary: boolean
  readonly added: boolean
  readonly deleted: boolean
  readonly hunks: readonly DiffHunk[]
  /**
   * 第一个 hunk 之前的原始文件头（`diff --git` / `index` / `---` / `+++` / mode 行）。
   *
   * 客户端拼"只应用第 N 个 hunk"的补丁时逐字用回去 —— 少了 `new file mode`
   * 这类行，`git apply` 对新建文件的处理会不一样。
   */
  readonly header: readonly string[]
  readonly totals: { readonly added: number; readonly removed: number }
  /** 输出被截断（超出 maxBytes）。 */
  readonly truncated: boolean
  /**
   * 逐行 diff 表达不了时，直接给文件原文。
   *
   * 目前两个来源：
   * - **冲突文件**：`git diff -- <path>` 对未合并路径**输出为空**（索引里没有
   *   可比的一方），所以读工作区文件，把带 `<<<<<<<` 标记的原文摊开 ——
   *   这才是开发者要看的。
   * - `git diff` 真的没输出、但文件有变化（权限位、换行符等）。
   */
  readonly raw?: string
  /** `raw` 的来源，供界面写标题。 */
  readonly rawReason?: 'conflict' | 'empty-diff'
  /**
   * 逐 hunk 操作（暂存 / 取消暂存）能不能用。
   *
   * 冲突文件、未跟踪文件、二进制文件都没有可应用的补丁 —— 界面据此隐藏
   * hunk 上的按钮，而不是点了之后报一句 git 的英文错。
   */
  readonly hunkPatchable: boolean
}

/** 环境自检：回答"这台机器上 git 为什么能用/不能用"。 */
export interface GitDiagnostics {
  /** session 解析出的 workspace root。 */
  readonly root: string
  /** `git --version` 的输出。 */
  readonly version: string
  /** workspace root 是不是在某个 worktree 内部。 */
  readonly insideWorkTree: boolean
  /** `git rev-parse --show-toplevel`：真正的仓库根，可能高于 workspace root。 */
  readonly toplevel?: string
  /** ★ §3.2 验证 1：`SSH_AUTH_SOCK` 是否活过了 DSH 的环境清洗。 */
  readonly hasSshAgent: boolean
  /** 该变量的值（socket 路径，不是凭据）。 */
  readonly sshAuthSock?: string
  /** 子进程实际收到的环境变量个数。 */
  readonly envKeyCount: number
  /** 与 git 有关、但**没有**传进子进程的变量名。 */
  readonly missingGitEnv: readonly string[]
  /** 全局 `credential.helper`；空串表示没配（存凭据前必须先设一个）。 */
  readonly credentialHelper: string
  /**
   * 未跟踪文件怎么显示（对齐 VSCode 的 `git.untrackedChanges`）。
   * - `mixed`（默认）：混在「更改」里，角标 `U`
   * - `separate`：单独一个「未跟踪的更改」分组
   * - `hidden`：不显示
   */
  readonly untrackedChanges: 'mixed' | 'separate' | 'hidden'
  /** 全局 `user.name`。 */
  readonly userName?: string
  /** 全局 `user.email`。 */
  readonly userEmail?: string
}

/** 状态流的帧：整份快照替换，不做增量。 */
export interface GitStatusFrame {
  readonly snapshot: GitStatusSnapshot
  readonly groups: GitStatusGroups
}

/**
 * 一个仓库在某一刻的全部状态。
 *
 * 多仓库之后，面板要的是"每个仓库各自一份快照 + 各自一句错误"，
 * 而不是把 N 个仓库的改动混进一张文件表。
 */
export interface GitRepoFrame {
  /** 仓库身份与展示名。 */
  readonly repo: RepoDiscovery
  /** 状态快照；读失败时为 undefined（错误在 `error` 里）。 */
  readonly frame?: GitStatusFrame
  /** 这个仓库自己的读失败原因（**中文摘要**，不是 git 的原始英文）。 */
  readonly error?: string
  /** 失败时 git 的原始输出，供展开查看。 */
  readonly detail?: string
  /** 这个仓库自己的分支与上游（未取到快照时也能显示分支名）。 */
  readonly branch?: GitBranchSummary
  /** 是否有未收尾的合并/变基/cherry-pick。 */
  readonly state?: GitRepoState
}

/** 面板顶部要显示的分支摘要：名字、上游、ahead/behind、是否 detached。 */
export interface GitBranchSummary {
  readonly name: string
  readonly detached: boolean
  readonly upstream?: string
  readonly ahead: number
  readonly behind: number
  /** 上游分支已经被删掉（`[gone]`）。 */
  readonly gone: boolean
}

/**
 * 仓库当前处在哪种"未收尾操作"里。
 *
 * 合并、变基、cherry-pick 都可能停在冲突上等用户处理；VSCode 的 SCM 面板
 * 这时会在顶部给「继续 / 中止」按钮，而不是让用户去终端里敲。
 */
export interface GitRepoState {
  readonly merging: boolean
  readonly rebasing: boolean
  readonly cherryPicking: boolean
  readonly reverting: boolean
  /** 有任何一个未收尾操作。 */
  readonly busy: boolean
}

/**
 * 工作区级状态帧：仓库列表 + 每个仓库的快照。
 *
 * 这是 `workspace` / `workspaceStream` 的返回类型。空数组 = 「当前打开的文件夹中
 * 没有 Git 存储库」，界面据此出空状态卡（而不是把 git 的 128 退出码糊在脸上）。
 */
export interface GitWorkspaceFrame {
  /** 工作区根（绝对路径）。 */
  readonly root: string
  readonly repos: readonly GitRepoFrame[]
  /** 扫描元信息。 */
  readonly scan: GitScanInfo
  /**
   * 扫不到任何仓库。
   *
   * ★ 界面靠它区分「空状态卡」和「仓库列表为空但扫描还没跑完」——
   * 前者要出「初始化仓库」按钮，后者只能显示"正在读取"。
   */
  readonly empty: boolean
  /** 整体级失败（git 装不上、workspace root 读不了）。 */
  readonly error?: string
  readonly detail?: string
}

/**
 * 一次写操作的结果。
 *
 * **为什么不抛异常**：git 的写命令有大量"正常的失败" —— 没东西可提交、
 * 有冲突没解决、工作区脏不让切分支。这些都是**要显示给用户看的信息**，
 * 不是程序错误。所以统一回一个结果对象，界面直接读 `summary`。
 */
export interface GitCommandOutcome {
  readonly ok: boolean
  /** git 的退出码；spawn 层面失败时为 -1。 */
  readonly code: number
  /** 一句话结论，界面直接显示（成功和失败都有）。 */
  readonly summary: string
  /** 失败时的完整 stderr/stdout，供展开查看。 */
  readonly detail?: string
  /** 提交成功后的新 HEAD 短 sha。 */
  readonly head?: string
  /**
   * 结构化的失败类别。
   *
   * ★ 界面靠它决定"下一步给什么"：`auth-required` 弹凭据框、
   * `non-fast-forward` 给「先拉取」按钮、`conflict` 跳到冲突文件列表。
   * 只看 `summary` 的话这些都得靠中文串匹配 —— 那是会烂掉的写法。
   */
  readonly failure?: GitFailureKind
  /** 需要凭据时，去哪儿要、要什么。 */
  readonly auth?: GitAuthRequest
  /** 失败后的建议动作（中文，直接显示在错误块里）。 */
  readonly hint?: string
  /** 冲突文件列表（合并/变基/切换失败后 git 报的那些路径）。 */
  readonly conflicts?: readonly string[]
  /**
   * 多步操作的每一步。
   *
   * 「同步」= pull + push，两步可能一步成功一步失败 —— 只给最后一句
   * 会把"拉下来了但推不上去"说成"同步失败"。
   */
  readonly steps?: readonly GitStepOutcome[]
  /** 操作完成后的分支摘要（切分支/拉取之后 ahead/behind 会变）。 */
  readonly branch?: GitBranchSummary
  /** 工作区是否干净（操作前），界面用它做"你还有未提交改动"的预检提示。 */
  readonly dirty?: boolean
}

/** 多步操作里的一步。 */
export interface GitStepOutcome {
  readonly label: string
  readonly ok: boolean
  readonly summary: string
  readonly detail?: string
  readonly failure?: GitFailureKind
  readonly auth?: GitAuthRequest
}

/** 分支列表里的一项。 */
export interface GitBranch {
  readonly name: string
  readonly current: boolean
  /** 上游的短名，如 `origin/main`。 */
  readonly upstream?: string
  readonly ahead: number
  readonly behind: number
  /** 分支顶端那次提交的标题 —— 比 sha 好认。 */
  readonly subject: string
  /** 远端分支（`refs/remotes/...`），界面里排在本地分支之后。 */
  readonly remote: boolean
  /** 上游分支已被删除。 */
  readonly gone: boolean
}

/** 一个 remote。 */
export interface GitRemote {
  readonly name: string
  /** fetch URL。 */
  readonly url: string
  /** push URL（与 fetch 不同才有值，比如 `pushInsteadOf` 场景）。 */
  readonly pushUrl?: string
  /** 从 URL 里解出来的主机名，凭据对话框用它。 */
  readonly host?: string
  /** 协议：https / ssh / git / file / 其它。 */
  readonly protocol: string
}

/** stash 列表里的一项。 */
export interface GitStashEntry {
  /** `stash@{0}` 里的序号。 */
  readonly index: number
  readonly ref: string
  /** 原始消息，形如 `WIP on main: 1a2b3c4 提交标题`。 */
  readonly message: string
  /** 从消息里剥出的分支名。 */
  readonly branch?: string
}

/** tag 列表里的一项。 */
export interface GitTag {
  readonly name: string
  /** 指向的提交短 sha。 */
  readonly sha: string
  readonly subject: string
  /** 附注标签的消息（轻量标签没有）。 */
  readonly annotation?: string
}

/** 历史里的一次提交（"签出到…"、cherry-pick 的目标选择用）。 */
export interface GitCommit {
  readonly sha: string
  readonly short: string
  readonly subject: string
  readonly author: string
  /** ISO 时间。 */
  readonly date: string
  /** `%D` 装饰：`HEAD -> main, origin/main`。 */
  readonly refs: readonly string[]
  readonly parents: readonly string[]
}

/** 一次提交改动的一个文件（提交图里展开某条提交时列出来）。 */
export interface GitCommitFile {
  /** 仓库相对路径（重命名时是**新**路径）。 */
  readonly path: string
  /**
   * 单字母状态：`A` 新增 / `M` 修改 / `D` 删除 / `R` 重命名 / `C` 复制 /
   * `T` 类型变化（`R100` 这种带相似度分数的已截成首字母）。
   */
  readonly status: string
  /** 重命名 / 复制时的**原**路径。 */
  readonly from?: string
}

/** 一条 git 命令的执行记录（「Git 输出」视图）。 */
export interface GitCommandLogEntry {
  readonly seq: number
  readonly ts: number
  /** 展示用命令行（已经加过引号）。 */
  readonly command: string
  readonly cwd: string
  readonly exitCode: number
  readonly durationMs: number
  /** 失败时的前几行 stderr。 */
  readonly error?: string
}

/** 一次 fetch/pull 的结果汇总，面板用它刷新 ahead/behind。 */
export interface GitRemoteStatus {
  readonly remote: string
  readonly url: string
  readonly branch?: string
  readonly upstream?: string
  readonly ahead: number
  readonly behind: number
}

/** 身份与凭据设置（提交前 git 要求的 user.name / user.email）。 */
export interface GitIdentity {
  readonly userName?: string
  readonly userEmail?: string
  /** 取自 `--global` 还是仓库级。 */
  readonly scope: 'global' | 'local' | 'missing'
  readonly credentialHelper: string
}

/** 丢弃操作的对象类别，决定用 `git restore` 还是 `git clean`。 */
export type GitDiscardKind = 'tracked' | 'untracked'

/** 拉取策略（对齐 VSCode 的 `git.pullRebase` / `git.pullBeforeCheckout`）。 */
export type GitPullMode = 'merge' | 'rebase' | 'ff-only'

/** 逐 hunk 补丁操作的方向。 */
export type GitPatchDirection = 'stage' | 'unstage' | 'discard'

// ───────────────────────── Git 路径（IDE 配置） ─────────────────────────

/**
 * IDE 配置「Git 路径」节读到的设置。
 *
 * `path` 空串 = 自动查找 PATH / 常见安装位置；非空时是用户填写的可执行文件
 * 或安装目录。
 */
export interface GitPathSettings {
  readonly path: string
  /** 设置能不能落盘（false = 存储不可用，改完重启就没了）。 */
  readonly persistent: boolean
}

/** 保存 Git 路径的补丁。 */
export interface GitPathSettingsPatch {
  /** 手动指定的路径；undefined / 空串 = 回到自动查找。 */
  readonly path?: string
  /** `true` = 删掉手动设置、回到自动查找（其余字段忽略）。 */
  readonly reset?: boolean
}

// ───────────────────────── AI 写提交信息 ─────────────────────────

/**
 * 一次「让 AI 写提交信息」的请求。
 *
 * 单独一个对象参数（而不是三个位置参数）是刻意的：以后要加"用什么语言写"
 * 这类选项时，不用再改线上的参数个数 —— 参数个数是 SRC 的契约，加一个就是
 * 一次不兼容的改动。
 */
export interface GitCommitMessageRequest {
  /** 用户补的额外要求（可空串）。 */
  readonly hint: string
  /**
   * `true` = 只根据**暂存区**的改动写；`false` = 根据工作区的全部改动写。
   *
   * ★ 第十轮起面板默认提交是"先 `git add -A` 再提交"，所以 AI 生成提交信息固定传
   * `false`（生成的消息必须和"马上要提交的东西"对得上）。`true` 这条路留给
   * 以后"按暂存区生成"的显式入口 —— 传 `true` 但暂存区为空时，host 仍会退回
   * 工作区全部改动（`commitMessageInput()` 的 `useStaged` 判据）。
   */
  readonly staged: boolean
}

/** 一次生成的结果（**不抛异常**，失败也是要给用户看的信息）。 */
export interface GitCommitMessageResult {
  readonly ok: boolean
  /** 一句话结论，界面直接显示。 */
  readonly summary: string
  /** 生成出来的提交信息（成功时才有）。 */
  readonly message?: string
  /** 失败详情（模型的原始报错、超时说明等）。 */
  readonly detail?: string
  /** 实际使用的 provider/model。 */
  readonly route?: GitCommitMessageRoute
  /** 这个路由是怎么定下来的（界面显示"来自设置 / 会话 / 部署默认"）。 */
  readonly routeSource?: GitCommitMessageRouteSource
  /** 喂给模型的 diff 是否被截断（截断时界面要提醒"改动很多"）。 */
  readonly truncated?: boolean
  /**
   * 模型撞到了输出 token 上限：**已经写出来的部分可能不是一条完整的提交信息**。
   *
   * 和 `truncated` 是两件事：那个说的是"喂进去的补丁不全"，这个说的是"吐出来的
   * 提交信息可能被截断"。两个都会让界面加一句提醒（用户反馈过"内容不全被截取"）。
   */
  readonly partialOutput?: boolean
}

/** 生成时用的模型路由。 */
export interface GitCommitMessageRoute {
  readonly provider: string
  readonly model: string
  /**
   * 适配器自己的**推理等级** id（可空 = 不给，用适配器默认）。
   *
   * 等级是**跟着模型走的**：同一个 `high` 在 A 模型上可能是"深思"，在 B 模型上
   * 根本不存在。所以它只和选定的 provider/model 一起生效，不单独跨模型套用。
   */
  readonly reasoningEffort?: string | undefined
}

/** 一个可选的推理等级（适配器声明的，id 是不透明值，原样回传给 `llm.stream`）。 */
export interface GitCommitMessageEffort {
  readonly id: string
  readonly name: string
  /** 适配器给的可选说明（比如"更慢但更准"）。 */
  readonly description?: string
}

/**
 * 某个 provider/model 上可选的推理等级。
 *
 * 等级**不在 `commitMessageCatalog` 里**：目录走 `listModels`（一次拿到全部模型，
 * 但没有等级信息），等级只有 `resolveModelInfo(provider, model)` 才知道。给几十个
 * 模型逐个 resolve 会让设置页变慢（有些适配器要联网发现），所以做成**选中模型后
 * 单独问一次**。
 */
export interface GitCommitMessageReasoning {
  /** 可选等级（适配器没声明时为空数组 —— 那这个模型就没有等级可选）。 */
  readonly efforts: GitCommitMessageEffort[]
  /** 适配器配的默认等级（调用方不给等级时它生效）。 */
  readonly defaultEffort?: string
  /** 查不到时的原因（路由不认识、适配器不支持等），界面照原样显示。 */
  readonly error?: string
}

/** 路由来源：设置里配的 / 会话当前选中的 / 部署默认。 */
export type GitCommitMessageRouteSource = 'configured' | 'session' | 'default'

/** 用户层能覆盖的 AI 设置键。 */
export type GitCommitMessageSettingsKey = 'enabled' | 'provider' | 'model' | 'reasoningEffort' | 'prompt'

/**
 * 设置页要摊开的 AI 设置全貌。
 *
 * `configured` 是 **loader 配置**里的值（部署默认），`enabled/provider/model/prompt`
 * 是**当前生效**的值（用户存过就是用户那份）。两个都给出来，用户才能分清
 * "我改过" 和 "部署烤进来的"。
 */
export interface GitCommitMessageSettings {
  readonly enabled: boolean
  readonly provider: string
  readonly model: string
  /**
   * 推理等级（空串 = 不给，用适配器默认）。
   *
   * 只有 provider/model **都来自设置**时才会用上 —— 等级是模型自己的，
   * 跟着会话的模型套用一个别的模型的等级，适配器会直接报错。
   */
  readonly reasoningEffort: string
  readonly prompt: string
  /** 内置默认提示词（「恢复默认提示词」按钮用）。 */
  readonly defaultPrompt: string
  /** loader 配置里的部署默认（设置页用它算"这一项被用户改过"，以及"恢复默认"该填什么）。 */
  readonly configured: {
    readonly enabled: boolean
    readonly provider: string
    readonly model: string
    readonly reasoningEffort: string
    readonly prompt: string
  }
  /** 用户在设置页存过（false = 现在生效的是 loader 默认）。 */
  readonly customized: boolean
  /**
   * 用户层里**逐字段**有覆盖的键。
   *
   * 与 `customized` 的区别：那是"有没有存过任何东西"的整包判断；这一份告诉界面
   * 哪几行该标「已覆盖 / 已修改」、单行「恢复默认」该删哪个键。判定只看用户层
   * 有没有这个键，**不看值是否等于部署默认** —— 存过就等于覆盖。
   */
  readonly customizedKeys: readonly GitCommitMessageSettingsKey[]
  /** 设置能不能落盘（false = 存储不可用，改完重启就没了）。 */
  readonly persistent: boolean
  /**
   * 宿主里有没有挂载模型服务（`ctx.llm`）。
   *
   * false 时按钮点了也只会报"没有可用的模型服务"，界面应该直接不显示它 ——
   * 让用户点一个必然失败的按钮是最差的一种"功能存在感"。
   */
  readonly available: boolean
}

/** 保存 AI 设置的补丁（只给要改的字段）。 */
export interface GitCommitMessageSettingsPatch {
  readonly enabled?: boolean
  readonly provider?: string
  readonly model?: string
  /** 推理等级；空串 = 不给等级（用适配器默认）。 */
  readonly reasoningEffort?: string
  readonly prompt?: string
  /**
   * `true` = 删除整个用户层、回到 loader 默认（其余字段忽略）。
   *
   * 用"删除"而不是"写一份默认值"：这样以后改 loader 默认（或升级插件换了
   * 默认提示词）时，没自定义过的用户能跟着走。
   */
  readonly reset?: boolean
  /**
   * 要**从用户层删掉**的键（单行「恢复默认」用）。
   *
   * 与 `reset` 的区别是粒度：`reset: true` 删整份用户设置，这里只删列出的键，
   * 其余保留；删光之后整份记录也会被删掉（等价于 `reset: true`）。
   * 同样不是"写回部署默认"：部署默认以后变了，删过键的这一项要能跟着走。
   */
  readonly unset?: readonly GitCommitMessageSettingsKey[]
}

/** 模型目录里的一项。 */
export interface GitCommitMessageModel {
  readonly id: string
  readonly name: string
}

/** 一个 provider 及其可用模型。 */
export interface GitCommitMessageProvider {
  readonly id: string
  readonly name: string
  readonly models: readonly GitCommitMessageModel[]
}

/**
 * 设置页的模型下拉数据源。
 *
 * `error` 只在**一个 provider 都列不出来**时给（llm 服务没挂、或者注册表为空）——
 * 单个 provider 的 `listModels` 失败只让那个 provider 没有模型，不整体失败。
 */
export interface GitCommitMessageCatalog {
  readonly providers: readonly GitCommitMessageProvider[]
  readonly error?: string
}
