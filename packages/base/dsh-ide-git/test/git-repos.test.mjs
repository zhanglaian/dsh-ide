/**
 * 阶段 7 的测试（一）：仓库发现 + 失败分类。
 *
 * 跑法：`pnpm --filter dsh-ide test`
 *
 * 这两块是**纯函数**，也是最容易出错、又最不值得用界面验证的部分：
 * - 仓库发现：深度/黑名单/`.git` 是文件还是目录（worktree 的 `.git` 是文件）
 * - 失败分类：把 git 的 stderr 映射成"用户能看懂 + 能补救"的一句话。
 *   分类错了的后果很具体：认证失败会被当成普通错误，用户永远看不到登录框。
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, statSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { discoverRepos, DEFAULT_IGNORED_FOLDERS, DEFAULT_MAX_DIRS } from '../lib/repos.js'
import { pickRepo } from '../lib/pick.js'
import { classifyGitFailure, extractConflicts, knownFailure, parseRemoteUrl } from '../lib/failures.js'

let failed = 0
let passed = 0

/** 断言相等。 */
function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a === b) {
    passed += 1
    console.log(`  ✓ ${label}`)
  } else {
    failed += 1
    console.log(`  ✗ ${label}\n      实际: ${a}\n      期望: ${b}`)
  }
}

/** 断言为真。 */
function ok(value, label) {
  if (value) {
    passed += 1
    console.log(`  ✓ ${label}`)
  } else {
    failed += 1
    console.log(`  ✗ ${label}`)
  }
}

/**
 * 建一个临时目录树；`spec` 的键是相对路径，值是文件内容。
 *
 * 用真实磁盘而不是内存假 fs：这一块的**全部逻辑**就是"怎么看待磁盘上的
 * `.git`"，用假 fs 测等于把被测对象换掉了。
 */
function tree(spec) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-git-'))
  for (const [path, content] of Object.entries(spec)) {
    const full = join(root, path)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  return root
}

/** 一个最小的真实磁盘 `FsLike`（形状与 `ctx.fs` 一致）。 */
const realFs = {
  async resolve(path, opts = {}) {
    return path.startsWith('/') ? path : join(opts.cwd ?? process.cwd(), path)
  },
  async stat(target) {
    try {
      const info = statSync(target)
      return { type: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other', size: info.size }
    } catch {
      return undefined
    }
  },
  async readText(target) {
    return readFileSync(target, 'utf8')
  },
  async listDir(target) {
    return readdirSync(target, { withFileTypes: true }).map((entry) => ({
      name: entry.name,
      target: join(target, entry.name),
      type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
    }))
  },
}

/** 跑一次扫描（默认参数与线上一致）。 */
function scan(root, maxDepth) {
  return discoverRepos(realFs, root, {
    maxDepth,
    ignoredFolders: DEFAULT_IGNORED_FOLDERS,
    maxDirs: DEFAULT_MAX_DIRS,
  })
}

// ══════════════════════════════════════════════════════════════════
console.log('── 仓库发现 ──')
{
  // ★ 修掉的坑：根目录自己是仓库时，**里面的嵌套仓库照样要报**。
  //
  // 真实例子是 `~/codes/dzprint`：根仓库只管文档（`.gitignore` 里写着"嵌套代码
  // 仓库必须忽略"），六个代码仓库各自带 `.git` 和独立远程挂在它下面。旧规则
  // "根是仓库就到此为止"的结果是面板里只有一个几乎空白的根仓库，用户真正在改
  // 的那六个项目一个都看不见。
  const root = tree({
    '.git/HEAD': 'ref: refs/heads/main\n',
    'README.md': '',
    'server/.git/HEAD': '',
    'web/.git/HEAD': '',
    'docs/note.md': '',
  })
  const result = await scan(root, 1)
  eq(result.repos.map((repo) => repo.id), ['', 'server', 'web'], '根是仓库时也报直属子仓库（根排最前）')
  eq(result.repos.map((repo) => repo.kind), ['root', 'nested', 'nested'], 'kind 区分根仓库与嵌套仓库')
  eq(result.repos.map((repo) => repo.depth), [0, 1, 1], 'depth 从 0 起算（界面按它排由外到内）')
  eq(result.scan.nested, 2, 'scan.nested 报出嵌套仓库个数')
  // ⚠️ 不能用 `root.split('/').pop()`：Windows 的路径是反斜杠，
  // 那样会拿整条绝对路径去比（`C:\...\dsh-git-xxx`），在任何 Windows 机器上红。
  eq(result.repos[0].name, basename(root), '根仓库的展示名 = 工作区目录名')
  rmSync(root, { recursive: true, force: true })
}

{
  // 仓库套仓库：深度允许时继续下钻（submodule、vendored 副本、仓库里的仓库）。
  const root = tree({
    '.git/HEAD': '',
    'a/.git/HEAD': '',
    'a/b/.git/HEAD': '',
    'a/b/c/.git/HEAD': '',
  })
  eq((await scan(root, 1)).repos.map((repo) => repo.id), ['', 'a'], '深度 1：只看到直属子目录')
  eq((await scan(root, 2)).repos.map((repo) => repo.id), ['', 'a', 'a/b'], '深度 2：仓库内部的仓库也认')
  eq(
    (await scan(root, -1)).repos.map((repo) => repo.id),
    ['', 'a', 'a/b', 'a/b/c'],
    '深度 -1：一直往下（顺序按相对路径）',
  )
  rmSync(root, { recursive: true, force: true })
}

{
  // 多个子仓库：深度 1 只认直属子目录。
  const root = tree({
    'a/.git/HEAD': '',
    'b/.git/HEAD': '',
    'deep/c/.git/HEAD': '',
    'plain/file.txt': '',
  })
  const shallow = await scan(root, 1)
  eq(shallow.repos.map((repo) => repo.id).sort(), ['a', 'b'], '深度 1 只发现直属子仓库')
  eq(shallow.repos.map((repo) => repo.kind), ['nested', 'nested'], '根不是仓库时，扫到的都是 nested')
  eq(shallow.scan.nested, 2, 'scan.nested 与列表一致')
  const deep = await scan(root, 2)
  eq(deep.repos.map((repo) => repo.id).sort(), ['a', 'b', 'deep/c'], '深度 2 能发现两层')
  rmSync(root, { recursive: true, force: true })
}

{
  // `.git` 是**文件**（worktree / submodule）也要认；`node_modules` 整棵跳过。
  const root = tree({
    'wt/.git': 'gitdir: /elsewhere/.git/worktrees/wt\n',
    'node_modules/pkg/.git/HEAD': '',
    'ok/.git/HEAD': '',
  })
  const result = await scan(root, 1)
  eq(result.repos.map((repo) => repo.id).sort(), ['ok', 'wt'], '.git 是文件也算仓库；node_modules 被跳过')
  ok(result.scan.skipped.includes('node_modules'), '扫描结果里记下了跳过的目录名')
  rmSync(root, { recursive: true, force: true })
}

{
  // 一个仓库都没有：`empty` 由调用方（service）算，这里只保证 repos 为空。
  const root = tree({ 'src/a.ts': '', 'docs/b.md': '' })
  const result = await scan(root, 1)
  eq(result.repos.length, 0, '没有仓库时返回空列表')
  eq(result.scan.nested, 0, '没有嵌套仓库时 nested = 0')
  ok(result.scan.visited > 0, 'visited 反映了确实扫过')
  rmSync(root, { recursive: true, force: true })
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 工具里的仓库点名 ──')
{
  // 真实形状：dzprint 的根仓库和它里面的代码仓库**同名**，而且嵌套仓库的
  // 相对路径 `dzprint` 又和根仓库的名字撞在一起 —— 三种写法都要落到对的仓库上。
  const dzprint = [
    { id: '', name: 'dzprint', root: '/ws/dzprint' },
    { id: 'dzprint', name: 'dzprint', root: '/ws/dzprint/dzprint' },
    { id: 'dzpod-web', name: 'dzpod-web', root: '/ws/dzprint/dzpod-web' },
  ]
  eq(pickRepo(dzprint, 'dzpod-web'), 'dzpod-web', '按目录名点名（名字唯一时）')
  eq(pickRepo(dzprint, 'dzprint'), 'dzprint', '★ 路径优先于名字：`dzprint` 落到嵌套仓库')
  eq(pickRepo(dzprint, '/ws/dzprint/dzprint'), 'dzprint', '按绝对路径点名（嵌套仓库）')
  eq(pickRepo(dzprint, '/ws/dzprint'), '', '按绝对路径点名（根仓库）')
  eq(pickRepo(dzprint, '.'), '', '根仓库可以显式写 `.`')
  eq(pickRepo([{ id: 'a', name: 'a', root: '/ws/a' }], ''), 'a', '空串视作没给（单个仓库时直接用）')

  // 真·重名（不同目录、同一个目录名）→ 拒绝猜。
  const twins = [
    { id: 'apps/docs', name: 'docs', root: '/ws/apps/docs' },
    { id: 'libs/docs', name: 'docs', root: '/ws/libs/docs' },
  ]
  eq(pickRepo(twins, 'apps/docs'), 'apps/docs', '重名仓库用相对路径点名')
  let ambiguous = ''
  try {
    pickRepo(twins, 'docs')
  } catch (error) {
    ambiguous = String(error.message)
  }
  ok(ambiguous.includes('duplicate names'), '目录名重名时拒绝猜，报"重名"')
  ok(ambiguous.includes('repo=libs/docs'), '错误里给出可照抄的候选')

  let missing = ''
  try {
    pickRepo(dzprint, 'nope')
  } catch (error) {
    missing = String(error.message)
  }
  ok(missing.includes('Available:'), '点名不存在时报错并列出候选')
  ok(missing.includes('/ws/dzprint'), '根仓库的候选写成绝对路径（空路径没法当 repo 传）')

  eq(pickRepo([{ id: 'a', name: 'a', root: '/ws/a' }], undefined), 'a', '只有一个仓库时省略 repo 直接用')
  eq(pickRepo([{ id: '', name: 'root', root: '/ws' }], undefined), '', '只有一个根仓库时返回空串')
  let empty = ''
  try {
    pickRepo([], undefined)
  } catch (error) {
    empty = String(error.message)
  }
  ok(empty.includes('No git repository'), '没有仓库时明确报错')
  let many = ''
  try {
    pickRepo(dzprint, undefined)
  } catch (error) {
    many = String(error.message)
  }
  ok(many.includes('3 repositories'), '多仓库且省略 repo 时报错并说明有几个')
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 失败分类 ──')
{
  // ⚠️ 顺序陷阱：git 在凭据被拒时输出的既有 "Authentication failed" 也有
  //    "could not read Username"，先匹配"被拒"才能给出正确的补救动作
  //    （重新填 vs 首次填）。这条断言就是钉住这个顺序的。
  const rejected = classifyGitFailure(
    "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/foo/bar.git/'",
    { action: '推送' },
  )
  eq(rejected.kind, 'auth-failed', '凭据被拒 → auth-failed')
  ok(rejected.auth !== undefined, '带上了认证请求（面板据此弹凭据框）')
  eq(rejected.auth?.host, 'github.com', '从 URL 里解析出 host')
  eq(rejected.auth?.kind, 'https', '识别为 https')
  eq(rejected.auth?.reason, 'rejected', 'reason = rejected')

  const missing = classifyGitFailure(
    "fatal: could not read Username for 'https://gitlab.com': terminal prompts disabled",
    { action: '拉取' },
  )
  eq(missing.kind, 'auth-required', '缺少凭据 → auth-required')
  eq(missing.auth?.reason, 'required', 'reason = required')
}
{
  const ssh = classifyGitFailure('git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.', { action: '推送' })
  eq(ssh.kind, 'ssh-key', 'SSH 公钥被拒 → ssh-key')
  const host = classifyGitFailure('Host key verification failed.\nfatal: Could not read from remote repository.', {
    action: '抓取',
  })
  eq(host.kind, 'ssh-host-key', '主机指纹未信任 → ssh-host-key')
}
{
  const push = classifyGitFailure(
    '! [rejected]        main -> main (fetch first)\nerror: failed to push some refs to \'origin\'',
    { action: '推送' },
  )
  eq(push.kind, 'non-fast-forward', '推送被拒 → non-fast-forward')
  ok(push.summary.includes('Pull'), '提示里告诉用户去拉取（英文兜底写 "Pull"）')

  const dirty = classifyGitFailure(
    'error: Your local changes to the following files would be overwritten by checkout:\n\tsrc/a.ts',
    { action: '签出' },
  )
  eq(dirty.kind, 'dirty-worktree', '工作区脏 → dirty-worktree')

  const identity = classifyGitFailure(
    '*** Please tell me who you are.\n\nRun\n\n  git config --global user.email "you@example.com"',
    { action: '提交' },
  )
  eq(identity.kind, 'identity-missing', '没配身份 → identity-missing')
  ok(identity.summary.includes('user.name'), '文案里点名 user.name')

  const upstream = classifyGitFailure(
    'fatal: The current branch main has no upstream branch.',
    { action: '推送' },
  )
  eq(upstream.kind, 'no-upstream', '没有上游 → no-upstream')

  const remote = classifyGitFailure('fatal: No configured push destination.', { action: '推送' })
  eq(remote.kind, 'no-remote', '没有远端 → no-remote')

  const unrelated = classifyGitFailure(
    'fatal: refusing to merge unrelated histories',
    { action: '合并' },
  )
  eq(unrelated.kind, 'unrelated-histories', '无共同历史 → unrelated-histories')

  // ⚠️ 用户报过的坑：工作区里**只有未跟踪文件**时，git 报的是
  //    `nothing added to commit but untracked files present`。漏掉这一句的话
  //    用户看到的是一屏英文 status 输出，而不是"下一步该干什么"。
  const untrackedOnly = classifyGitFailure(
    'On branch master\n\nUntracked files:\n\tdeploy.sh\n\nnothing added to commit but untracked files present (use "git add" to track)',
    { action: '提交' },
  )
  eq(untrackedOnly.kind, 'nothing-to-commit', '只有未跟踪文件 → nothing-to-commit')
  ok((untrackedOnly.hint ?? '').includes('Commit all'), '建议里点名 "Commit all"')
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 主动判定的失败（knownFailure）──')
{
  // 「全部提交」在动手前会自己发现未解决的冲突（`git add -A` 会把冲突标记
  // 一起暂存进去），走的是这条路径 —— 文案必须和识别出来的一模一样。
  const conflict = knownFailure('conflict')
  eq(conflict.kind, 'conflict', 'knownFailure 给出类别')
  ok(conflict.summary.includes('conflicts'), '摘要直接可用')
  ok((conflict.hint ?? '').includes('Merge changes'), '带上了"去哪儿解决"的建议')
  eq(
    conflict.summary,
    classifyGitFailure('CONFLICT (content): Merge conflict in src/a.ts', { action: '提交' }).summary,
    '与识别出来的文案一致（界面不用分两套）',
  )
}
{
  // 未知失败也要有兜底文案，而且要把 git 的原文留在 detail 里（否则用户
  // 只看到"git 命令失败"，没有任何线索）。
  const unknown = classifyGitFailure('error: something entirely new', { action: '提交' })
  eq(unknown.kind, 'unknown', '没见过的错误 → unknown')
  ok(unknown.summary.includes('提交'), '兜底文案里带上动作名')
  ok((unknown.detail ?? '').includes('something entirely new'), 'detail 保留 git 原文')
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 冲突与远端地址 ──')
{
  // 输入是 git 的**报错文本**（不是 porcelain 状态行）：冲突文件要从
  // `CONFLICT (content): Merge conflict in …` 这类行里抠出来。
  const conflicts = extractConflicts(
    'Auto-merging src/c.ts\nCONFLICT (content): Merge conflict in src/a.ts\nCONFLICT (modify/delete): src/b.ts deleted in HEAD\n',
  )
  // `Auto-merging` 也算：它列的是 git **动过**的文件，冲突现场通常就在其中，
  // 宁可多提示一个也不要漏（面板只是拿它做提示，不是权威清单）。
  eq(conflicts.sort(), ['src/a.ts', 'src/b.ts', 'src/c.ts'], '从报错文本里抠出冲突文件')
  eq(extractConflicts('error: could not apply 1a2b3c4'), [], '抠不出路径的行被跳过')
}
{
  eq(parseRemoteUrl('https://github.com/foo/bar.git')?.host, 'github.com', 'https 解析 host')
  eq(parseRemoteUrl('https://user@github.com/foo/bar.git')?.username, 'user', 'https 解析用户名')
  eq(parseRemoteUrl('git@github.com:foo/bar.git')?.protocol, 'ssh', 'scp 风格识别为 ssh')
  eq(parseRemoteUrl('git@github.com:foo/bar.git')?.host, 'github.com', 'scp 风格解析 host')
  eq(parseRemoteUrl('ssh://git@example.com:2222/foo/bar.git')?.host, 'example.com', 'ssh:// 解析 host')
  eq(parseRemoteUrl('ssh://git@example.com:2222/foo/bar.git')?.username, 'git', 'ssh:// 解析用户名')
  eq(parseRemoteUrl('/tmp/remote.git')?.protocol, 'file', '本地路径识别为 file')
}

// ══════════════════════════════════════════════════════════════════
console.log(
  failed === 0
    ? `\n全部通过（${passed} 项断言）`
    : `\n${passed} 项通过，${failed} 项失败`,
)
process.exit(failed === 0 ? 0 : 1)
