/**
 * `dsh-ide-git` 组件的配置：手写 interface + `z<GitConfig>`。
 *
 * 这是 DSH 里函数入口插件的标准写法（对照 `@deepseek-ai/dsh-agent-tool-presentation`）：
 * schemastery 没有 `z.infer`，`z<T>` 就是 `Schema<T, T>`。
 *
 * ⚠️ 拆包之前这里是整包的 `DevtoolsConfig`（`git` + `runs` + `logLevel` 三段）。
 * 拆成两个组件包之后每个包只认自己那一段 —— loader 是把**这一行**的
 * `config:` 段喂给这一行的 `Config` 校验的，跨包共享配置没有意义。
 */
import z from '@deepseek-ai/schemastery'
import { DEFAULT_COMMIT_MESSAGE_PROMPT } from './commit-message.js'

/** 生效配置。 */
export interface GitConfig {
  /** 本组件的日志级别。 */
  readonly logLevel: 'silent' | 'info' | 'debug'
  readonly enabled: boolean
  /** ★ 官方出面板就关这个。 */
  readonly panel: boolean
  /** ★ 官方出工具就关这个。 */
  readonly tools: boolean
  /** `git status` 输出的内存上限（字节）。 */
  readonly maxStatusBytes: number
  /** `git diff` 输出的内存上限（字节）。 */
  readonly maxDiffBytes: number
  /** 变更事件的合并窗口（毫秒）：`git add` 会连写多个文件，不能每次都跑 git。 */
  readonly debounceMs: number
  /**
   * 轮询兜底间隔（毫秒），`0` 关闭。
   *
   * `ctx.fs.watch` 只看**直属条目**，子目录里的改动它看不见（见实施方案 §3.9）。
   * 想要"任何位置改文件都自动刷新"就必须留一条轮询；默认 3000ms。
   */
  readonly pollMs: number
  /**
   * 写命令（`add` / `restore` / `commit` / `switch`）的超时（毫秒）。
   *
   * 写命令比只读命令危险得多：卡住的 `git commit` 会一直攥着 `.git/index.lock`，
   * 后续所有 git 操作都会失败。给一个上限，超时走 provider 的终止流程。
   */
  readonly mutateTimeoutMs: number
  /**
   * 仓库发现深度（对齐 VSCode 的 `git.repositoryScanMaxDepth`）。
   *
   * 默认 **1**：只看工作区的直属子目录。打开 `~/codes` 这种"装了一堆仓库"的
   * 目录时，VSCode 会把每个子目录里的仓库都列出来，本插件照做。
   * `-1` 表示不限深度。
   */
  readonly repositoryScanMaxDepth: number
  /** 发现仓库时整棵跳过的目录名（对齐 VSCode 的 `git.repositoryScanIgnoredFolders`）。 */
  readonly repositoryScanIgnoredFolders: string[]
  /**
   * 拉取策略（对齐 VSCode 的 `git.pullRebase`）。
   *
   * - `merge`：`git pull --no-rebase`（默认）
   * - `rebase`：`git pull --rebase`
   * - `ff-only`：`git pull --ff-only`，只接受快进
   *
   * ⚠️ 三个值都**显式传参**，不裸跑 `git pull`：git 2.27+ 在"分支已分叉、用户又
   * 没配 `pull.rebase` / `pull.ff`"时会直接 fatal（`Need to specify how to
   * reconcile divergent branches`）。新克隆的仓库默认就是这个状态 —— 裸跑会让
   * 「拉取」和推送自动同步在大多数机器上第一次就卡住。显式传参也顺带把"这一次
   * 用哪种整合方式"钉成插件配置说了算（与 VSCode 的 `pullRebase` 一致）。
   */
  readonly pullMode: 'merge' | 'rebase' | 'ff-only'
  /**
   * 「同步」时用变基整合（对齐 VSCode 的 `git.rebaseWhenSync`，默认 **false**）。
   *
   * 默认合并：变基会改写本地提交的 sha，团队里有人已经拉过就会撞车，
   * 所以 VSCode 把它做成"要么配置、要么这一次显式选"（菜单里的「同步（变基）」）。
   */
  readonly rebaseWhenSync: boolean
  /**
   * 推送被 `non-fast-forward` 拒绝时，自动 `fetch` → `pull` → 重推一次（默认 **true**）。
   *
   * 对齐 VSCode 的体验：远端在你提交期间又动了，没有冲突时不该让用户自己点一遍
   * 「拉取」再点「推送」。这里代劳的就是那一步 —— 顺手把远端提交整合进来再推。
   *
   * 三条边界（写清楚是因为"自动改写历史"很容易被配置成灾难）：
   * - 只在 `force = false` 时生效：强推路径永远不自动合并；
   * - 只尝试**一次**，第二次再被拒就走普通的"推送被拒"提示，不再套娃；
   * - 整合走 `pullMode` / `rebaseWhenSync`（默认合并）。有冲突就停在 Pull 的
   *   冲突上，把冲突文件交给用户 —— 替用户猜一个方向比直接报错更糟。
   *
   * 关掉它（`false`）＝ 回到旧行为：被拒后只报 `non-fast-forward`，由用户自己拉取。
   */
  readonly pushAutoSync: boolean
  /**
   * 是否允许强制推送（对齐 VSCode 的 `git.allowForcePush`，默认 **false**）。
   *
   * 关着时：菜单里不出现「推送（强制）」，宿主也会拒绝 `force = true` 的调用 ——
   * 两道门，因为强推会覆盖别人的提交。
   */
  readonly allowForcePush: boolean
  /** 强推前弹确认框（对齐 VSCode 的 `git.confirmForcePush`，默认 true）。 */
  readonly confirmForcePush: boolean
  /**
   * 强推 argv 带 `--force-if-includes`（对齐 VSCode 的 `git.useForcePushIfIncludes`）。
   *
   * 默认 true：比裸的 `--force-with-lease` 更严 —— 远端在你**上次 fetch 之后**
   * 又动过也会拒绝。
   */
  readonly useForcePushIfIncludes: boolean
  /**
   * 每次提交都带 `--signoff`（对齐 VSCode 的 `git.alwaysSignOff`，默认 false）。
   *
   * 有些项目（Linux 内核那一系）要求每个提交都有 `Signed-off-by:`，
   * 与其每次手动勾，不如一次配置。
   */
  readonly alwaysSignOff: boolean
  /**
   * 是否允许 `--no-verify`（对齐 VSCode 的 `git.allowNoVerifyCommit`，默认 **false**）。
   *
   * 跳过的是团队的 pre-commit / commit-msg 钩子（格式化、lint、提交信息校验）。
   */
  readonly allowNoVerifyCommit: boolean
  /** 建空提交前弹确认框（对齐 VSCode 的 `git.confirmEmptyCommits`，默认 true）。 */
  readonly confirmEmptyCommits: boolean
  /**
   * 未跟踪文件怎么显示（对齐 VSCode 的 `git.untrackedChanges`，默认 `mixed`）。
   *
   * ⚠️ 默认必须是 `mixed`：VSCode 的默认行为就是"未跟踪文件混在「更改」里、
   * 角标 U"，只有 `separate` 才单独成组。这里跟默认走，用户才不会觉得"和
   * VSCode 不一样"。
   */
  readonly untrackedChanges: 'mixed' | 'separate' | 'hidden'
  /**
   * 没配 `credential.helper` 时，勾了「记住凭据」要设成什么。
   *
   * 空串 = **不设**，只把凭据留在本次会话里（不偷偷改用户的全局 git 配置）。
   * macOS 默认 `osxkeychain`，其它平台默认 `store`（`~/.git-credentials`）。
   */
  readonly credentialHelper: string
  /**
   * AI 写提交信息：提交框里那颗 ✨ 按钮的开关。
   *
   * 关掉 = 界面上不出现生成按钮（不想让模型碰提交信息时用）。
   */
  readonly commitMessageEnabled: boolean
  /**
   * AI 写提交信息用的 provider（空串 = 跟随会话当前选中的模型）。
   *
   * ⚠️ 和 `commitMessageModel` 是**一对**：只填一个视为没填。
   */
  readonly commitMessageProvider: string
  /** AI 写提交信息用的 model id（空串 = 跟随会话当前选中的模型）。 */
  readonly commitMessageModel: string
  /**
   * 推理等级（适配器自己的 id，空串 = 不给，用适配器默认）。
   *
   * ⚠️ **只有 `commitMessageProvider` / `commitMessageModel` 都填了才生效**：
   * 等级是模型自己的（同一个 `high` 在不同模型上含义甚至存在性都不同），
   * 路由跟着会话走时不能把这里的等级套到别的模型上。
   */
  readonly commitMessageReasoningEffort: string
  /**
   * 默认提示词模板（用户可以在设置页改；改了存进 storageDomain，覆盖这里的值）。
   *
   * 认识的占位符见 `commit-message.ts`：`{{diff}}` / `{{stat}}` / `{{files}}` /
   * `{{repo}}` / `{{branch}}` / `{{history}}` / `{{hint}}`。模板里既没有 `{{diff}}`
   * 也没有 `{{files}}` 时，统计与改动内容会自动补在末尾（防止模型凭空编造）。
   *
   * ⚠️ 改这里的默认值（`DEFAULT_COMMIT_MESSAGE_PROMPT`）时，记得把被替换掉的那一份
   * 追加进 `LEGACY_DEFAULT_COMMIT_MESSAGE_PROMPTS` —— 否则改过设置的用户会被永久
   * 钉在旧提示词上（他存的那份是旧默认的拷贝）。
   */
  readonly commitMessagePrompt: string
}

/**
 * 配置 schema。
 *
 * `panel` / `tools` 这两个开关是「官方出面板就关这个」逃生门：官方一旦自己出
 * Git 面板或 Git 工具，用户不必卸载本插件，改配置即可。
 */
export const Config: z<GitConfig> = z.object({
  logLevel: z.union(['silent', 'info', 'debug']).default('info'),
  enabled: z.boolean().default(true),
  panel: z.boolean().default(true),
  tools: z.boolean().default(true),
  maxStatusBytes: z.number().default(4 * 1024 * 1024),
  maxDiffBytes: z.number().default(2 * 1024 * 1024),
  debounceMs: z.number().default(150),
  pollMs: z.number().default(3000),
  mutateTimeoutMs: z.number().default(30000),
  repositoryScanMaxDepth: z.number().default(1),
  repositoryScanIgnoredFolders: z.array(z.string()).default(['node_modules']),
  pullMode: z.union(['merge', 'rebase', 'ff-only']).default('merge'),
  /*
   * ── 下面这几个开关是**对着 VSCode 的 `git.*` 抄的**（键名同名、默认值同值），
   *    因为它们改的是"危险动作给不给入口"和"提交要不要带团队规范件"：
   *
   *    - `rebaseWhenSync`：VSCode 默认 false —— 「同步」默认合并，变基要显式选。
   *    - `allowForcePush`：VSCode 默认 **false**。默认不给强推入口，不是小气：
   *      强推会覆盖别人的提交，而"我这次真的确定"应该是一次显式选择。
   *    - `confirmForcePush`：默认 true，弹一次"这可能是破坏性的"确认。
   *    - `useForcePushIfIncludes`：默认 true，argv 用
   *      `--force-with-lease --force-if-includes`（比裸的 `--force-with-lease`
   *      更严：远端在你 fetch 之后又动过就拒绝）。
   *    - `alwaysSignOff`：默认 false，每次提交都带 `--signoff`。
   *    - `allowNoVerifyCommit`：默认 false，`--no-verify` 要显式开。
   *    - `confirmEmptyCommits`：默认 true，空提交前问一句。
   *    - `pushAutoSync`：不是 VSCode 的配置键而是**它的默认行为**（推送被拒就顺手
   *      合并再推）—— 这里做成可关，是因为"自动 merge"在某些团队里不合规。
   */
  rebaseWhenSync: z.boolean().default(false),
  pushAutoSync: z.boolean().default(true),
  allowForcePush: z.boolean().default(false),
  confirmForcePush: z.boolean().default(true),
  useForcePushIfIncludes: z.boolean().default(true),
  alwaysSignOff: z.boolean().default(false),
  allowNoVerifyCommit: z.boolean().default(false),
  confirmEmptyCommits: z.boolean().default(true),
  untrackedChanges: z.union(['mixed', 'separate', 'hidden']).default('mixed'),
  credentialHelper: z.string().default(process.platform === 'darwin' ? 'osxkeychain' : 'store'),
  commitMessageEnabled: z.boolean().default(true),
  commitMessageProvider: z.string().default(''),
  commitMessageModel: z.string().default(''),
  commitMessageReasoningEffort: z.string().default(''),
  commitMessagePrompt: z.string().default(DEFAULT_COMMIT_MESSAGE_PROMPT),
})
