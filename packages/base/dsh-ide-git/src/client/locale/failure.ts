/**
 * 「git 操作失败」的文案 —— **host 侧下发的语义化 key 在客户端的落点**。
 *
 * ## host 侧下发方案（这是本仓库的 host i18n 设计）
 *
 * host 半（Node）**够不着** `ctx.locale` —— `dsh-client-locale` 的字典 API 只在
 * 浏览器客户端。所以本插件的方案是：
 *
 *   1. **host 发语义化 key + 参数**，不发"给人看的句子"。
 *      git 失败这一类天然已经有 key：`GitFailureKind`（`auth-required` /
 *      `non-fast-forward` / …）。它本来就随 `GitCommandOutcome.failure` 过线，
 *      客户端拿得到，所以**不用改协议**。
 *   2. **host 的 `summary` / `hint` 字段保留，但改成英文**，作为
 *      "key 客户端不认识时的兜底" —— 也是工具结果（模型看到的那份）的语言，
 *      对齐平台惯例（`dsh-tool-*` 的工具输出都是英文）。
 *   3. **客户端优先用字典**：`failureSummary()` / `failureHint()` 拿 `failure`
 *      这个 kind 去查本文件；查不到才回落到 host 的英文句子。
 *
 * 于是：中文用户看到中文，英文用户看到英文，模型看到英文，协议没变。
 *
 * ⚠️ `failure.ts`（host 的 `COPY`）与本文件的键位**必须同步**：加了新 kind
 *    就在两边都加。host 侧的 `COPY` 是 `Record<GitFailureKind, …>`，漏了编译不过。
 *
 * 键前缀 `failure.`；本文件由 `locale/index.ts` 摊平进命名空间 `devtools-git`。
 */

/** 中文文案。 */
export const zh = {
  'failure.auth-required.summary': '需要登录凭据',
  'failure.auth-required.hint':
    '填写用户名与密码（或访问令牌）后会自动重试；勾选"记住"会存进系统的凭据管理器。',
  'failure.auth-failed.summary': '无法对 Git 远程进行身份验证。',
  'failure.auth-failed.hint': '口令/令牌可能已失效，或该账号没有这个仓库的权限。重新填写后重试。',
  'failure.ssh-key.summary': 'SSH 公钥不被接受',
  'failure.ssh-key.hint': '确认 ssh-agent 里有可用的私钥（`ssh-add -l`），或把公钥加到远端账号。',
  'failure.ssh-host-key.summary': 'SSH 主机指纹未被信任',
  'failure.ssh-host-key.hint': '先在终端里 `ssh -T git@<host>` 接受一次主机指纹，再回来重试。',
  'failure.no-upstream.summary': '请签出一个分支以推送到远程。',
  'failure.no-upstream.hint': '当前分支还没有上游；用「发布分支」推到远端并建立跟踪关系。',
  'failure.non-fast-forward.summary': '无法推送 refs 到远端。您可以试着运行"拉取"功能，整合您的更改。',
  'failure.non-fast-forward.hint':
    '远端有你本地没有的提交；先「拉取」再推送（面板上的「拉取并推送」一步做完这两件事）。',
  'failure.force-push-stale.summary': '无法强制推送：远端在你上次抓取之后又更新了。',
  'failure.force-push-stale.hint':
    '先「抓取」看清远端现在是什么，再决定要不要覆盖它——`--force-with-lease` 拒绝这一下，正是为了不让你误删别人的提交。',
  'failure.force-push-disabled.summary': '强制推送未开启（allowForcePush = false）',
  'failure.force-push-disabled.hint':
    '强推会覆盖远端的提交；确实要用就先把 allowForcePush 打开，或者改用「拉取并推送」把远端提交整合进来。',
  'failure.no-verify-disabled.summary': '跳过提交钩子未开启（allowNoVerifyCommit = false）',
  'failure.no-verify-disabled.hint':
    '钩子通常在做格式化 / lint / 提交信息校验；确实要跳过就先把 allowNoVerifyCommit 打开。',
  'failure.nothing-to-commit.summary': '没有可提交的内容',
  'failure.nothing-to-commit.hint':
    '暂存区是空的：先「暂存」要提交的文件，或者直接点「提交」——它会先把全部改动（含未跟踪文件）暂存起来再提交。',
  'failure.conflict.summary': '有合并冲突。请在提交更改之前解决它们。',
  'failure.conflict.hint': '在「合并更改」分组里逐个解决，解决完「暂存」标记，然后继续/提交。',
  'failure.dirty-worktree.summary': '在签出前，请清理仓库工作树。',
  'failure.dirty-worktree.hint': '先提交或储藏这些改动，再重试这次操作。',
  'failure.identity-missing.summary': '请确保在 git 中配置 "user.name" 和 "user.email"。',
  'failure.identity-missing.hint': '填一次就能一直用；可以写进全局配置。',
  'failure.not-a-repo.summary': '这个目录不是 git 仓库',
  'failure.not-a-repo.hint': '在工作区里初始化一个仓库，或换一个目录。',
  'failure.no-remote.summary': '您的仓库没有远程仓库。',
  'failure.no-remote.hint': '先添加一个 remote（名字 + URL），再拉取/推送。',
  'failure.branch-exists.summary': '同名分支已经存在',
  'failure.bad-ref.summary': '找不到这个分支或提交',
  'failure.unrelated-histories.summary': '两个仓库没有共同历史',
  'failure.unrelated-histories.hint':
    '确认远端仓库是不是同一个项目；确实要合并的话得用 --allow-unrelated-histories。',
  'failure.no-stash.summary': '没有可用的 stash 记录',
  'failure.operation-in-progress.summary': '有一个未收尾的合并/变基',
  'failure.operation-in-progress.hint': '先「继续」或「中止」当前操作，再做别的。',
  'failure.index-locked.summary': '另一个 git 进程正在写索引',
  'failure.index-locked.hint':
    '插件已经自动重试过几次。稍等片刻再点一次；如果一直这样，检查是否有卡住的 git 进程，或残留的 `.git/index.lock`。',
  'failure.embedded-repo.summary': '工作区里有还没提交过的嵌套 Git 仓库',
  'failure.embedded-repo.hint':
    '先在那个子目录里做一次提交，或者把它加进 `.gitignore`，再回来提交这个仓库。',
  'failure.discard-untracked.summary': '未跟踪的文件不能这样放弃',
  'failure.discard-untracked.hint':
    '未跟踪的文件从没进过 git，只能删除（「放弃所有更改」会自动把它分到删除那一步）。刷新面板后重试。',
  'failure.unknown.summary': 'git 命令失败',
  // 「推送被拒」那一句要拼计数（远端差几个、本地差几个），所以拆成几段：
  // 每段自带句末标点，客户端按顺序拼起来就是完整的一句。中英标点不同，
  // 所以**不能**在客户端写死「；」「。」。
  'failure.push-rejected.behind': '远端「{remote}」有 {behind} 个提交你本地没有。',
  'failure.push-rejected.behindPlain': '远端有 {behind} 个提交你本地没有。',
  'failure.push-rejected.ahead': '你本地有 {ahead} 个提交还没推上去。',
  'failure.push-rejected.tail':
    '先「拉取」把远端提交整合进来再推送；面板上的「拉取并推送」一步做完这两件事。',
} as const

/** 英文文案；键位与 {@link zh} 一一对应。 */
export const en: Record<keyof typeof zh, string> = {
  'failure.auth-required.summary': 'Credentials required',
  'failure.auth-required.hint':
    'Enter a username and password (or access token) and the operation retries automatically; ticking "remember" stores them in the system credential manager.',
  'failure.auth-failed.summary': 'Unable to authenticate to the Git remote.',
  'failure.auth-failed.hint':
    'The password or token may have expired, or the account may lack access to this repository. Enter it again and retry.',
  'failure.ssh-key.summary': 'SSH public key rejected',
  'failure.ssh-key.hint':
    'Check that ssh-agent holds a usable private key (`ssh-add -l`), or add the public key to the remote account.',
  'failure.ssh-host-key.summary': 'SSH host key not trusted',
  'failure.ssh-host-key.hint':
    'Run `ssh -T git@<host>` once in a terminal to accept the host key, then retry.',
  'failure.no-upstream.summary': 'Please check out a branch to push to a remote.',
  'failure.no-upstream.hint':
    'This branch has no upstream yet; use "Publish branch" to push it and set up tracking.',
  'failure.non-fast-forward.summary':
    'Cannot push refs to the remote. Try running "Pull" to integrate your changes.',
  'failure.non-fast-forward.hint':
    'The remote has commits you do not have locally; pull first, then push (the panel\'s "Pull and push" does both in one step).',
  'failure.force-push-stale.summary':
    'Cannot force push: the remote changed since your last fetch.',
  'failure.force-push-stale.hint':
    'Fetch first to see what the remote looks like now, then decide whether to overwrite it — `--force-with-lease` refused here precisely so you do not drop someone else\'s commits.',
  'failure.force-push-disabled.summary': 'Force push is disabled (allowForcePush = false)',
  'failure.force-push-disabled.hint':
    'Force pushing overwrites remote commits; turn allowForcePush on if you really need it, or use "Pull and push" to integrate the remote commits instead.',
  'failure.no-verify-disabled.summary':
    'Skipping commit hooks is disabled (allowNoVerifyCommit = false)',
  'failure.no-verify-disabled.hint':
    'Hooks usually run formatting, lint, or commit-message checks; turn allowNoVerifyCommit on if you really need to skip them.',
  'failure.nothing-to-commit.summary': 'Nothing to commit',
  'failure.nothing-to-commit.hint':
    'The index is empty: stage the files you want to commit first, or just click "Commit" — it stages every change (untracked files included) before committing.',
  'failure.conflict.summary': 'There are merge conflicts. Resolve them before committing.',
  'failure.conflict.hint':
    'Resolve them one by one in the "Merge changes" group, stage each resolved file, then continue or commit.',
  'failure.dirty-worktree.summary': 'Please clean the working tree before checking out.',
  'failure.dirty-worktree.hint': 'Commit or stash these changes first, then retry the operation.',
  'failure.identity-missing.summary': 'Make sure "user.name" and "user.email" are configured in git.',
  'failure.identity-missing.hint':
    'Set it once and it keeps working; it can go into the global configuration.',
  'failure.not-a-repo.summary': 'This directory is not a git repository',
  'failure.not-a-repo.hint': 'Initialize a repository in the workspace, or pick another directory.',
  'failure.no-remote.summary': 'Your repository has no remote.',
  'failure.no-remote.hint': 'Add a remote (name + URL) first, then pull or push.',
  'failure.branch-exists.summary': 'A branch with that name already exists',
  'failure.bad-ref.summary': 'No such branch or commit',
  'failure.unrelated-histories.summary': 'The two repositories have no common history',
  'failure.unrelated-histories.hint':
    'Check whether the remote is the same project; merging anyway requires --allow-unrelated-histories.',
  'failure.no-stash.summary': 'No stash entries available',
  'failure.operation-in-progress.summary': 'An unfinished merge or rebase is in progress',
  'failure.operation-in-progress.hint':
    'Continue or abort the current operation before doing anything else.',
  'failure.index-locked.summary': 'Another git process is writing the index',
  'failure.index-locked.hint':
    'The plugin already retried automatically. Wait a moment and retry; if it persists, look for a stuck git process or a leftover `.git/index.lock`.',
  'failure.embedded-repo.summary': 'A nested Git repository has no commits yet',
  'failure.embedded-repo.hint':
    'Commit something inside that subdirectory first, or add it to `.gitignore`, then commit this repository again.',
  'failure.discard-untracked.summary': 'Untracked files cannot be discarded this way',
  'failure.discard-untracked.hint':
    'Untracked files were never in git, so they can only be deleted ("Discard all changes" routes them to the delete step automatically). Refresh the panel and retry.',
  'failure.unknown.summary': 'The git command failed',
  'failure.push-rejected.behind':
    'The remote "{remote}" has {behind} commits you do not have locally. ',
  'failure.push-rejected.behindPlain': 'The remote has {behind} commits you do not have locally. ',
  'failure.push-rejected.ahead': 'You have {ahead} commits that are not pushed yet. ',
  'failure.push-rejected.tail':
    'Pull first to integrate the remote commits, then push; the panel\'s "Pull and push" does both in one step.',
}
