/**
 * git 失败的结构化分类。
 *
 * **为什么值得单独一个文件**：git 的失败信息是给人看的英文散文，而界面需要的是
 * "接下来该干什么"。VSCode 的 git 插件里对应的是 `GitError` 那一堆
 * `if (stderr.includes(...))`，只是它散在十几个命令处理器里。
 *
 * 分类结果直接驱动 UI：
 * - `auth-required` / `auth-failed` → 弹凭据对话框，填完自动重试原操作
 * - `non-fast-forward` → 错误块里给「先拉取」按钮
 * - `conflict` → 跳到「合并更改」分组
 * - `identity-missing` → 弹 user.name / user.email 表单
 * - `no-upstream` → 给「发布分支」按钮
 *
 * 纯函数（只吃 stderr 文本 + 一点上下文），所以有独立单测
 * （`test/git-failures.test.mjs`）。**不要**在这里读 git 或碰文件系统。
 */

/** 失败类别。 */
export type GitFailureKind =
  /** 需要凭据，但 git 在无终端环境里问不出来。 */
  | 'auth-required'
  /** 凭据被远端拒绝。 */
  | 'auth-failed'
  /** SSH 公钥不被接受。 */
  | 'ssh-key'
  /** SSH 主机指纹没被信任。 */
  | 'ssh-host-key'
  /** 当前分支没有上游，推不出去。 */
  | 'no-upstream'
  /** 推送被拒：远端有本地没有的提交。 */
  | 'non-fast-forward'
  /**
   * 强制推送被拒：`--force-with-lease` 的保护生效了。
   *
   * 远端在你上次抓取之后又变了（`stale info`），或者变了之后你已经 fetch 过
   * （`remote ref updated since checkout`）。这不是"推不上去"的技术故障，
   * 而是**有人在你背后推了东西**——所以提示里必须让用户先去看清远端现在是什么，
   * 而不是让他换个姿势再强推一次。
   */
  | 'force-push-stale'
  /** 强制推送被配置关着（`allowForcePush = false`）。 */
  | 'force-push-disabled'
  /** `--no-verify` 被配置关着（`allowNoVerifyCommit = false`）。 */
  | 'no-verify-disabled'
  /** 没有可提交的内容。 */
  | 'nothing-to-commit'
  /** 合并 / 变基 / 切换产生了冲突。 */
  | 'conflict'
  /** 工作区有未提交改动，挡住了这次操作。 */
  | 'dirty-worktree'
  /** git 不知道你是谁。 */
  | 'identity-missing'
  /** 目录不是 git 仓库。 */
  | 'not-a-repo'
  /** 没有远端 / 远端不存在。 */
  | 'no-remote'
  /** 分支已存在。 */
  | 'branch-exists'
  /** 引用（分支 / 提交）不存在。 */
  | 'bad-ref'
  /** 两个仓库没有共同历史。 */
  | 'unrelated-histories'
  /** 没有 stash 可弹。 */
  | 'no-stash'
  /** 合并 / 变基进行中，先收尾。 */
  | 'operation-in-progress'
  /**
   * 索引锁被占：`.git/index.lock` 建不出来。
   *
   * 最典型的来源是**读命令在写回索引**：`git status` 在索引的 stat 缓存过期时
   * 会顺手刷新索引（optional lock），和同一时刻的 `git add -A` / `git commit`
   * 抢同一把锁。宿主已经用 `GIT_OPTIONAL_LOCKS=0` 让读命令不再写索引，并且对写
   * 命令做了有限重试 —— 所以这个分类只在"外部 git 进程（终端 / IDE）正握着锁"时
   * 才该露出来，提示用户等一等或清掉残留锁。
   */
  | 'index-locked'
  /**
   * 工作区里有**还没有任何提交**的嵌套 Git 仓库。
   *
   * `git add -A` 会把它当成 embedded repository 加 gitlink，但它的 HEAD 还指不到
   * 任何提交，git 直接失败：`error: 'sub/' does not have a commit checked out`
   * → `fatal: adding files failed`。这不是参数问题，是工作区结构问题，得告诉
   * 用户去那个目录先提交一次（或把它加进 `.gitignore`）。
   */
  | 'embedded-repo'
  /** 想把未跟踪文件当"放弃更改"还原（端点拒绝，只能用删除）。 */
  | 'discard-untracked'
  /** 什么都没识别出来。 */
  | 'unknown'

/** 需要凭据时给界面的信息。 */
export interface GitAuthRequest {
  /** `https` 或 `ssh`。 */
  readonly kind: 'https' | 'ssh'
  /** remote 名，如 `origin`；识别不出来时是空串。 */
  readonly remote: string
  /** 远端 URL（原样，可能带用户名）。 */
  readonly url: string
  /** 主机名，如 `github.com`。 */
  readonly host: string
  /** git 从 URL 里带出来的用户名（https://user@host/…）。 */
  readonly username?: string
  /** 是"没给过凭据"还是"给过的被拒了"。 */
  readonly reason: 'required' | 'rejected'
  /** 远端协议。 */
  readonly protocol: string
}

/**
 * 这段失败原文是不是「索引锁被占」。
 *
 * 单独导出，因为 `GitService.mutate()` 也要用它做重试判断 —— 分类和重试必须认
 * 同一句话，否则会出现"重试没触发、但界面文案说它在重试"的错位。
 * @param text - git 的 stderr（或 stdout）原文。
 * @returns 是否属于 `.git/index.lock` 争用。
 */
export function isIndexLockFailure(text: string): boolean {
  return (
    /Unable to create '[^']*index\.lock'/i.test(text) ||
    /Another git process seems to be running/i.test(text) ||
    /index\.lock':?\s*File exists/i.test(text) ||
    /Unable to create '[^']*\.lock': File exists/i.test(text)
  )
}

/** 分类结果。 */
export interface GitFailure {
  readonly kind: GitFailureKind
  /**
   * 一句话结论（**英文**）。
   *
   * host 发它当"英文兜底 + 工具结果的语言"；界面显示的那一份由客户端按
   * {@link GitFailure.kind} 查自己的字典（见 `client/locale/failure.ts`）。
   */
  readonly summary: string
  /** git 的原始输出（多行），供展开查看。 */
  readonly detail: string
  /** 需要凭据时才有。 */
  readonly auth?: GitAuthRequest
  /** 下一步建议（英文；界面上的那份同样由客户端按 `kind` 本地化）。 */
  readonly hint?: string
  /** 冲突文件路径（从 `CONFLICT (content): Merge conflict in <path>` 之类里抠）。 */
  readonly conflicts?: readonly string[]
}

/** 远端信息：分类时用来填 `auth`。 */
export interface RemoteHint {
  readonly name: string
  readonly url: string
}

/** 分类上下文。 */
export interface FailureContext {
  /** 本次操作涉及的 remote（按 push/pull/fetch 的目标顺序）。 */
  readonly remotes?: readonly RemoteHint[]
  /** 当前分支名，用于 `no-upstream` 的文案。 */
  readonly branch?: string
  /** 动作名（`push`、`pull`…，**英文**），只在 `unknown` 时拼进摘要。 */
  readonly action?: string
}

/**
 * 每种失败的英文摘要与建议。
 *
 * ⚠️ **这里是英文，不是中文** —— 这是本插件的 host i18n 设计的一半：
 *
 *   host 半（Node）够不着 `ctx.locale`（`dsh-client-locale` 的字典 API 只在浏览器
 *   客户端），所以 host **发语义化 key + 英文兜底**，不发"给人看的中文句子"。
 *   失败这一类的 key 天然就是 `kind`（它随 `GitCommandOutcome.failure` 过线），
 *   客户端拿它去查自己的字典（`client/locale/failure.ts`）。
 *
 *   于是这三份文本各司其职：
 *   - 这里（英文）：工具结果 / 日志 / 模型看到的那份，也是客户端字典查不到时的兜底；
 *   - `client/locale/failure.ts` 的 `zh` / `en`：界面上的那一份，跟 DSH 的语言走。
 *
 * ⚠️ 加了新 `GitFailureKind` 就要在客户端字典里同步加 `failure.<kind>.summary`
 *    （带 hint 的再加 `.hint`）；两边键位不一致时界面会退回英文，不会报错。
 */
const COPY: Record<GitFailureKind, { summary: string; hint?: string }> = {
  'auth-required': {
    summary: 'Credentials required',
    hint: 'Enter a username and password (or access token) and the operation retries automatically; ticking "remember" stores them in the system credential manager.',
  },
  'auth-failed': {
    summary: 'Unable to authenticate to the Git remote.',
    hint: 'The password or token may have expired, or the account may lack access to this repository. Enter it again and retry.',
  },
  'ssh-key': {
    summary: 'SSH public key rejected',
    hint: 'Check that ssh-agent holds a usable private key (`ssh-add -l`), or add the public key to the remote account.',
  },
  'ssh-host-key': {
    summary: 'SSH host key not trusted',
    hint: 'Run `ssh -T git@<host>` once in a terminal to accept the host key, then retry.',
  },
  'no-upstream': {
    summary: 'Please check out a branch to push to a remote.',
    hint: 'This branch has no upstream yet; use "Publish branch" to push it and set up tracking.',
  },
  'non-fast-forward': {
    summary: 'Cannot push refs to the remote. Try running "Pull" to integrate your changes.',
    hint: 'The remote has commits you do not have locally; pull first, then push (the panel\'s "Pull and push" does both in one step).',
  },
  'force-push-stale': {
    summary: 'Cannot force push: the remote changed since your last fetch.',
    hint: 'Fetch first to see what the remote looks like now, then decide whether to overwrite it — `--force-with-lease` refused here precisely so you do not drop someone else\'s commits.',
  },
  'force-push-disabled': {
    summary: 'Force push is disabled (allowForcePush = false)',
    hint: 'Force pushing overwrites remote commits; turn allowForcePush on if you really need it, or use "Pull and push" to integrate the remote commits instead.',
  },
  'no-verify-disabled': {
    summary: 'Skipping commit hooks is disabled (allowNoVerifyCommit = false)',
    hint: 'Hooks usually run formatting, lint, or commit-message checks; turn allowNoVerifyCommit on if you really need to skip them.',
  },
  'nothing-to-commit': {
    summary: 'Nothing to commit',
    hint: 'The index is empty: stage the files you want to commit first, or use "Commit all" — it stages untracked files too.',
  },
  conflict: {
    summary: 'There are merge conflicts. Resolve them before committing.',
    hint: 'Resolve them one by one in the "Merge changes" group, stage each resolved file, then continue or commit.',
  },
  'dirty-worktree': {
    summary: 'Please clean the working tree before checking out.',
    hint: 'Commit or stash these changes first, then retry the operation.',
  },
  'identity-missing': {
    summary: 'Make sure "user.name" and "user.email" are configured in git.',
    hint: 'Set it once and it keeps working; it can go into the global configuration.',
  },
  'not-a-repo': {
    summary: 'This directory is not a git repository',
    hint: 'Initialize a repository in the workspace, or pick another directory.',
  },
  'no-remote': {
    summary: 'Your repository has no remote.',
    hint: 'Add a remote (name + URL) first, then pull or push.',
  },
  'branch-exists': { summary: 'A branch with that name already exists' },
  'bad-ref': { summary: 'No such branch or commit' },
  'unrelated-histories': {
    summary: 'The two repositories have no common history',
    hint: 'Check whether the remote is the same project; merging anyway requires --allow-unrelated-histories.',
  },
  'no-stash': { summary: 'No stash entries available' },
  'operation-in-progress': {
    summary: 'An unfinished merge or rebase is in progress',
    hint: 'Continue or abort the current operation before doing anything else.',
  },
  'index-locked': {
    summary: 'Another git process is writing the index right now',
    hint: 'The plugin already retried a few times. If this keeps happening, wait a moment and retry; if it persists, look for a leftover `.git/index.lock` or a stuck git process.',
  },
  'embedded-repo': {
    summary: 'A nested Git repository has no commits yet',
    hint: 'Commit something inside that nested repository first, or add it to .gitignore, then commit this repository again.',
  },
  'discard-untracked': {
    summary: 'Untracked files cannot be discarded this way',
    hint: 'Untracked files can only be removed (they were never in git). Refresh the panel and retry.',
  },
  unknown: { summary: 'The git command failed' },
}

/** 冲突路径的几种报法。 */
const CONFLICT_PATTERNS: readonly RegExp[] = [
  /^CONFLICT \([^)]*\): (?:Merge|Rebase)? ?conflict in (.+)$/gm,
  /^CONFLICT \([^)]*\): (.+) deleted in .+$/gm,
  /^error: could not apply .*$/gm,
  /^Auto-merging (.+)$/gm,
]

/**
 * 从 stderr 里抠出冲突文件路径。
 * @param detail - git 的原始输出。
 * @returns 去重后的路径列表（可能为空）。
 */
export function extractConflicts(detail: string): string[] {
  const found = new Set<string>()
  for (const pattern of CONFLICT_PATTERNS) {
    // 每个正则都带 g，所以要每次重置 lastIndex（同一个正则对象被复用）。
    pattern.lastIndex = 0
    let match = pattern.exec(detail)
    while (match !== null) {
      const path = (match[1] ?? '').trim()
      // `error: could not apply …` 那类没有捕获组，抠不出路径就跳过。
      if (path !== '' && !path.startsWith('could not')) found.add(path)
      match = pattern.exec(detail)
    }
  }
  return [...found]
}

/**
 * 推送被拒时的提示：把「到底差几个提交」写进去。
 *
 * 为什么值得单独一个纯函数：这句话的内容直接决定用户下一步做什么，而它的输入
 * （ahead/behind/上游名）来自 git，只能靠读一次分支摘要拿到 —— 逻辑抽出来才能
 * 用单测钉住"远端有 3 个你本地没有"这种具体说法，而不是只测"函数被调用了"。
 *
 * VSCode 在这里只给一句 `Can't push refs to remote. Try running "Pull" first`，
 * 因为它状态栏一直挂着 `↓3 ↑2`；我们这个面板的失败块在滚动区里，那行经常不在
 * 同一屏，所以把计数写进提示本身。
 * @param branch - 失败那一刻的分支摘要（`behind` = 远端比你多几个提交）。
 * @returns 一句英文提示（永远非空；界面上的中文版在
 *   `client/locale/failure.ts` 的 `failure.push-rejected.*`）。
 */
export function pushRejectedHint(branch: {
  readonly upstream?: string
  readonly ahead: number
  readonly behind: number
}): string {
  const parts: string[] = []
  if (branch.behind > 0) {
    const where = branch.upstream === undefined ? 'The remote' : `The remote "${branch.upstream}"`
    parts.push(`${where} has ${String(branch.behind)} commits you do not have locally. `)
  }
  if (branch.ahead > 0) {
    parts.push(`You have ${String(branch.ahead)} commits that are not pushed yet. `)
  }
  return `${parts.join('')}Pull first to integrate the remote commits, then push; the panel's "Pull and push" does both in one step.`
}

/** 从 URL 里解出协议与主机。 */
export function parseRemoteUrl(url: string): { protocol: string; host: string; username?: string } {
  const trimmed = url.trim()
  // scp 风格：git@github.com:owner/repo.git
  const scp = /^(?:([^@/]+)@)?([^:/]+):(?!\/)(.+)$/.exec(trimmed)
  if (scp !== null && !trimmed.includes('://')) {
    return {
      protocol: 'ssh',
      host: scp[2] ?? '',
      ...(scp[1] === undefined ? {} : { username: scp[1] }),
    }
  }
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed)
  const protocol = scheme === null ? 'file' : (scheme[1] ?? 'file').toLowerCase()
  const rest = scheme === null ? trimmed : trimmed.slice(scheme[0].length)
  const authority = rest.split(/[/?#]/)[0] ?? ''
  const at = authority.lastIndexOf('@')
  const userinfo = at === -1 ? '' : authority.slice(0, at)
  const hostPart = at === -1 ? authority : authority.slice(at + 1)
  const host = hostPart.split(':')[0] ?? ''
  const username = userinfo === '' ? undefined : userinfo.split(':')[0]
  return { protocol, host, ...(username === undefined ? {} : { username }) }
}

/** 从报错文本里找 URL。 */
function findUrl(detail: string): string | undefined {
  const match = /'(https?:\/\/[^']+)'/.exec(detail) ?? /'(ssh:\/\/[^']+)'/.exec(detail)
  return match?.[1]
}

/**
 * 拼一个需要凭据的请求。
 * @param detail - git 的原始输出。
 * @param context - 远端上下文。
 * @param reason - 没给过还是被拒了。
 * @returns 凭据请求；远端信息不足时 undefined。
 */
function authRequest(
  detail: string,
  context: FailureContext,
  reason: 'required' | 'rejected',
): GitAuthRequest | undefined {
  const url = findUrl(detail) ?? context.remotes?.[0]?.url
  if (url === undefined) return undefined
  const parsed = parseRemoteUrl(url)
  if (parsed.host === '') return undefined
  return {
    kind: parsed.protocol === 'ssh' ? 'ssh' : 'https',
    remote: context.remotes?.[0]?.name ?? '',
    url,
    host: parsed.host,
    ...(parsed.username === undefined ? {} : { username: parsed.username }),
    reason,
    protocol: parsed.protocol,
  }
}

/**
 * 按类别拼一个失败结果（`classifyGitFailure` 的内部构造器，也是
 * {@link knownFailure} 的实现）。
 * @param kind - 失败类别。
 * @param text - git 的原始输出（可为空）。
 * @param action - 动作名，`unknown` 时拼进摘要。
 * @param extra - 额外的凭据请求 / 冲突清单。
 * @returns 分类结果。
 */
function buildFailure(
  kind: GitFailureKind,
  text: string,
  action: string,
  extra: { auth?: GitAuthRequest; conflicts?: readonly string[] } = {},
): GitFailure {
  const copy = COPY[kind]
  const conflicts = extra.conflicts ?? extractConflicts(text)
  return {
    kind,
    summary: kind === 'unknown' ? `${action} failed` : copy.summary,
    detail: text,
    ...(extra.auth === undefined ? {} : { auth: extra.auth }),
    ...(copy.hint === undefined ? {} : { hint: copy.hint }),
    ...(conflicts.length === 0 ? {} : { conflicts }),
  }
}

/**
 * 用**已知**类别直接拼一个失败结果。
 *
 * 给"调用方自己就能判定、不必真跑一次 git 去拿 stderr"的场景用 —— 比如
 * 「全部提交」在动手前发现还有未解决的冲突（`git add -A` 会把冲突标记一起
 * 暂存进去，必须先拦住）。文案与识别出来的完全一致，界面不用分两套。
 * @param kind - 失败类别。
 * @param detail - 给用户看的原始细节（可为空）。
 * @returns 分类结果。
 */
export function knownFailure(kind: GitFailureKind, detail = ''): GitFailure {
  return buildFailure(kind, detail, 'Operation')
}

/**
 * 把 git 的输出分类。
 *
 * 顺序有讲究：先判"更具体"的特征。比如凭据失败的输出里常常也带
 * `could not read Username`（第一次没凭据 → 第二次被拒），所以要**先**判被拒。
 * @param detail - git 的 stderr（没有 stderr 时给 stdout）。
 * @param context - 远端/分支/动作上下文。
 * @returns 分类结果。
 */
export function classifyGitFailure(detail: string, context: FailureContext = {}): GitFailure {
  const text = detail.trim()
  const action = context.action ?? 'Operation'
  const build = (
    kind: GitFailureKind,
    extra: { auth?: GitAuthRequest; conflicts?: readonly string[] } = {},
  ): GitFailure => buildFailure(kind, text, action, extra)

  // ⓪ 远端明确说"你根本没给凭据"（GitHub 的 `No anonymous write access.`）。
  //
  // ⚠️ 必须排在「凭据被拒」**之前**。这句的语义是"一次都没给过"，而它后面往往
  // 紧跟着 `fatal: Authentication failed` —— 那是 git 对**空凭据**的措辞，不是
  // "上次那份被拒了"。顺序反了的话，凭据框会告诉用户"上一次的凭据失效了，请重新
  // 输入"，而用户一次都没填过；更糟的是这段文本原先**一条规则都不匹配**，整条
  // 失败会掉进 `unknown`，面板只显示"推送失败"——连「登录」按钮都不出现。
  if (/No anonymous write access/i.test(text)) {
    const auth = authRequest(text, context, 'required')
    if (auth !== undefined) return build('auth-required', { auth })
  }
  // ① 凭据被拒（要在"没凭据"之前判：两者输出常常连在一起）。
  if (
    /Authentication failed/i.test(text) ||
    /Invalid username or password/i.test(text) ||
    /HTTP Basic: Access denied/i.test(text) ||
    /Support for password authentication was removed/i.test(text) ||
    /remote: (?:Unauthorized|Forbidden)/i.test(text) ||
    /fatal: could not read Password for/i.test(text) ||
    // GitHub 在"这份凭据是另一个账号 / 没有这个仓库的写权限"时给的是这两句，
    // 都**不带** `Authentication failed`：`remote: Permission to a/b.git denied to
    // someone.` + `fatal: unable to access …: The requested URL returned error: 403`。
    // 漏掉它们同样会掉进 `unknown` —— 而这两种恰恰是"换个账号/换份令牌就能解决"，
    // 正是最该弹凭据框的那一类。
    /Permission to .+ denied to/i.test(text) ||
    /requested URL returned error: 40[13]/i.test(text)
  ) {
    const auth = authRequest(text, context, 'rejected')
    return build(auth === undefined ? 'auth-failed' : 'auth-failed', {
      ...(auth === undefined ? {} : { auth }),
    })
  }
  // ② SSH 主机指纹没被信任。
  //
  // ⚠️ 必须**先于**下面那条 "could not read from remote repository" 兜底判断：
  // 主机指纹失败时 git 后面一定跟着这句话，被兜底吃掉的话用户看到的是
  // "公钥不被接受"，然后跑去折腾 ssh-agent —— 白折腾，真正要做的只是
  // `ssh -T git@host` 接受一次指纹。
  if (/Host key verification failed/i.test(text) || /authenticity of host/i.test(text)) {
    return build('ssh-host-key')
  }
  // ③ 从来没给过凭据（无终端环境下 git 问不出来）。
  if (
    /could not read Username for/i.test(text) ||
    /terminal prompts disabled/i.test(text) ||
    /fatal: could not read from remote repository/i.test(text)
  ) {
    const auth = authRequest(text, context, 'required')
    if (auth !== undefined) return build('auth-required', { auth })
    return build('ssh-key')
  }
  // ④ SSH 公钥不被接受。
  if (/Permission denied \(publickey\)/i.test(text)) return build('ssh-key')
  // ⑥ 没有上游。
  if (/has no upstream branch/i.test(text) || /no upstream configured/i.test(text)) {
    return build('no-upstream')
  }
  // ⑦a 强制推送被租约挡下。
  //
  // ⚠️ 必须排在下面「推送被拒」**之前**：`--force-with-lease` 被拒时 stderr 里
  // 同样带 `failed to push some refs`，顺序反了就会被认成普通的 non-fast-forward，
  // 提示变成"先拉取再推送"——而这里真实发生的是"远端在你背后变了"。
  if (
    /\[rejected\].*\(stale info\)/i.test(text) ||
    /remote ref updated since checkout/i.test(text)
  ) {
    return build('force-push-stale')
  }
  // ⑦ 推送被拒。
  if (
    /\[rejected\].*non-fast-forward/i.test(text) ||
    /Updates were rejected because/i.test(text) ||
    /failed to push some refs/i.test(text) ||
    /\(fetch first\)/i.test(text) ||
    /\[rejected\].*\(fetch first\)/i.test(text)
  ) {
    return build('non-fast-forward')
  }
  // ⑧ 冲突。
  if (
    /Automatic merge failed/i.test(text) ||
    /^CONFLICT \(/m.test(text) ||
    /Fix them up in the work tree/i.test(text) ||
    /Resolve all conflicts manually/i.test(text) ||
    /You have unmerged paths/i.test(text)
  ) {
    return build('conflict')
  }
  // ⑨ 未提交改动挡住了操作。
  if (
    /Your local changes to the following files would be overwritten/i.test(text) ||
    /Please commit your changes or stash them/i.test(text) ||
    /commit your changes or stash them before you (?:can )?(?:merge|switch|pull)/i.test(text) ||
    /Cannot switch branch while/i.test(text) ||
    /error: Your local changes/i.test(text)
  ) {
    return build('dirty-worktree')
  }
  // ⑩ 身份没配。
  if (/Please tell me who you are/i.test(text) || /unable to auto-detect email address/i.test(text)) {
    return build('identity-missing')
  }
  // ⑩b 索引锁被占（读刷新与写命令撞车 / 外部 git 进程）。
  //     ⚠️ 必须早于下面那些「nothing to commit」之类的宽规则：锁失败时 stderr
  //     里可能只有这一句，落到 unknown 的话界面只有"git 命令失败"。
  if (isIndexLockFailure(text)) return build('index-locked')
  // ⑩c 工作区里有还没提交过的嵌套仓库（`git add -A` 会直接失败）。
  if (/does not have a commit checked out/i.test(text)) return build('embedded-repo')
  // ⑪ 没什么可提交。
  // ★ `nothing added to commit but untracked files present` 也要认：工作区里
  //   只有未跟踪文件时（新脚本、新配置），git 报的是这一句。漏掉它的话用户
  //   看到的是一整屏英文 status 输出，而不是"下一步该干什么"。
  if (
    /nothing to commit/i.test(text) ||
    /no changes added to commit/i.test(text) ||
    /nothing added to commit/i.test(text)
  ) {
    return build('nothing-to-commit')
  }
  // ⑩ 目录不是仓库。
  if (/not a git repository/i.test(text)) return build('not-a-repo')
  // ⑪ 远端问题。
  if (
    /No such remote/i.test(text) ||
    /does not appear to be a git repository/i.test(text) ||
    /'[^']+' does not appear to be a git repository/i.test(text) ||
    /No configured push destination/i.test(text) ||
    /fatal: No remote repository specified/i.test(text)
  ) {
    return build('no-remote')
  }
  // ⑫ 分支 / 引用。
  if (/a branch named .* already exists/i.test(text) || /already exists/i.test(text)) {
    return build('branch-exists')
  }
  if (
    /unknown revision or path not in the working tree/i.test(text) ||
    /did not match any file\(s\) known to git/i.test(text) ||
    /invalid reference/i.test(text) ||
    /not a valid object name/i.test(text)
  ) {
    return build('bad-ref')
  }
  if (/refusing to merge unrelated histories/i.test(text)) return build('unrelated-histories')
  // ⑬ stash。
  if (/No stash entries found/i.test(text) || /no stash entries/i.test(text)) return build('no-stash')
  // ⑭ 有未收尾的操作。
  if (
    /a merge is in progress/i.test(text) ||
    /rebase in progress/i.test(text) ||
    /cherry-pick is in progress/i.test(text) ||
    /You have not concluded your merge/i.test(text) ||
    /There is no merge to abort/i.test(text) ||
    /It seems that there is already a rebase-merge directory/i.test(text)
  ) {
    return build('operation-in-progress')
  }
  return build('unknown')
}

/**
 * 取分类结果的默认建议文案。
 * @param kind - 失败类别。
 * @returns 建议，没有则 undefined。
 */
export function hintOf(kind: GitFailureKind): string | undefined {
  return COPY[kind].hint
}
