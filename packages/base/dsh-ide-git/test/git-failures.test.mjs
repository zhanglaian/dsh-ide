/**
 * 失败分类 + 「推送被拒」提示的测试。
 *
 * 这一块是**用户报过的 bug**（"本地 git 与远程有 3 个版本落后，你就给我提交不了"）：
 * 推送被拒后面板只显示两行字，没有任何可点的下一步。修法的两半都在这里钉住：
 *
 *   ① 分类：`non-fast-forward` / `force-push-stale` 要能从**真 git 的 stderr**
 *      里认出来 —— 这一层最容易写错，因为匹配器是照着记忆写的，而 git 的文案
 *      分好几种（`fetch first` / `non-fast-forward` / `stale info` / `remote ref
 *      updated since checkout`）。所以下面既喂人造串，也**真起仓库跑一遍**
 *      把真 stderr 喂进去。
 *   ② 文案：`pushRejectedHint()` 要说清"差几个提交"。它是纯函数，直接断言整句。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-git test`
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classifyGitFailure, isIndexLockFailure, pushRejectedHint } from '../lib/failures.js'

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

/** 断言包含子串。 */
function has(text, needle, label) {
  ok(typeof text === 'string' && text.includes(needle), `${label}（找 ${JSON.stringify(needle)}）`)
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 分类：推送被拒的几种文案 ──')
{
  const fetchFirst =
    "To /tmp/origin.git\n ! [rejected]        master -> master (fetch first)\nerror: failed to push some refs to '/tmp/origin.git'\nhint: Updates were rejected because the remote contains work that you do not\nhint: have locally."
  eq(classifyGitFailure(fetchFirst).kind, 'non-fast-forward', '`(fetch first)` → non-fast-forward')

  const nonFF =
    " ! [rejected]        master -> master (non-fast-forward)\nerror: failed to push some refs to 'origin'"
  eq(classifyGitFailure(nonFF).kind, 'non-fast-forward', '`(non-fast-forward)` → non-fast-forward')

  const behind =
    "Updates were rejected because the tip of your current branch is behind its remote counterpart."
  eq(classifyGitFailure(behind).kind, 'non-fast-forward', '`Updates were rejected because` → non-fast-forward')
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 分类：强制推送被租约挡下（不能被认成普通的"推不上去"）──')
{
  /*
   * ⚠️ 这一组的关键是**顺序**：`--force-with-lease` 被拒时 stderr 里同样带
   * `failed to push some refs`，如果 stale 的判断排在 non-fast-forward 后面，
   * 用户看到的提示就变成"先拉取再推送" —— 而真实发生的是"远端在你背后变了"。
   */
  const stale = " ! [rejected]        master -> master (stale info)\nerror: failed to push some refs to 'origin'"
  eq(classifyGitFailure(stale).kind, 'force-push-stale', '`(stale info)` → force-push-stale')

  const sinceCheckout =
    " ! [rejected]        master -> master (remote ref updated since checkout)\nerror: failed to push some refs to 'origin'"
  eq(
    classifyGitFailure(sinceCheckout).kind,
    'force-push-stale',
    '`remote ref updated since checkout` → force-push-stale',
  )

  has(
    classifyGitFailure(stale).hint ?? '',
    'Fetch',
    'force-push-stale 的下一步是 Fetch（先看清远端），不是"再强推一次"',
  )
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 分类：别把其它失败认成推送被拒 ──')
{
  eq(
    classifyGitFailure('fatal: The current branch master has no upstream branch').kind,
    'no-upstream',
    '没有上游 → no-upstream（给「发布分支」，不是「拉取并推送」）',
  )
  const auth = classifyGitFailure(
    "fatal: could not read Username for 'https://codeup.aliyun.com': terminal prompts disabled",
  )
  eq(auth.kind, 'auth-required', '要凭据 → auth-required（弹凭据框）')
  ok(auth.auth !== undefined, 'auth-required 带上"去哪儿要凭据"')
  eq(
    classifyGitFailure("fatal: Authentication failed for 'https://codeup.aliyun.com/x.git/'").kind,
    'auth-failed',
    '认证被拒 → auth-failed',
  )

  /*
   * 下面两条是**真 git 打出来的原文**（本机 `git push` 到 github.com 复现的），
   * 也是"插件里没有地方登入"那次投诉的根因：
   *   * 匿名推送那两行原先一条规则都不匹配 → 整条失败掉进 `unknown`，面板只显示
   *     "推送失败"，失败块里连「登录」按钮都不出现；
   *   * 403 那句更隐蔽 —— 它**不带** `Authentication failed`，而它恰恰是"这份凭据
   *     是另一个账号 / 没有这个仓库的写权限"，最该把人引到凭据框去。
   */
  const anonymous = classifyGitFailure(
    "remote: No anonymous write access.\nfatal: Authentication failed for 'https://github.com/zhanglaian/dsh-remote.git/'",
  )
  eq(anonymous.kind, 'auth-required', 'GitHub 匿名推送 → auth-required（不能是 unknown）')
  eq(anonymous.auth?.host, 'github.com', '匿名推送也要认出是哪台主机要凭据')
  eq(anonymous.auth?.reason, 'required', '一次都没填过 → 说"需要凭据"，不说"上次的失效了"')

  const denied = classifyGitFailure(
    "remote: Permission to zhanglaian/dsh-remote.git denied to someoneelse.\n" +
      "fatal: unable to access 'https://github.com/zhanglaian/dsh-remote.git/': The requested URL returned error: 403",
  )
  eq(denied.kind, 'auth-failed', 'Permission denied / 403 → auth-failed（不能是 unknown）')
  ok(denied.auth !== undefined, '403 也要带上去哪儿重填凭据')
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 提示文案：差几个提交要说清 ──')
{
  eq(
    pushRejectedHint({ upstream: 'origin/master', ahead: 1, behind: 3 }),
    'The remote "origin/master" has 3 commits you do not have locally. You have 1 commits that are not pushed yet. Pull first to integrate the remote commits, then push; the panel\'s "Pull and push" does both in one step.',
    '落后 3、领先 1：两个数都写出来（用户原话就是"落后 3 个版本"）',
  )
  eq(
    pushRejectedHint({ upstream: 'origin/master', ahead: 0, behind: 2 }),
    'The remote "origin/master" has 2 commits you do not have locally. Pull first to integrate the remote commits, then push; the panel\'s "Pull and push" does both in one step.',
    '只落后：不提"本地有 0 个"这种废话',
  )
  has(
    pushRejectedHint({ ahead: 2, behind: 0 }),
    'You have 2 commits that are not pushed yet',
    '没有上游名时也要给出计数（措辞退化成 "The remote"）',
  )
  has(
    pushRejectedHint({ ahead: 0, behind: 0 }),
    'Pull first',
    '计数读不到（抓取失败）时照样给下一步，不留空话',
  )
}

// ══════════════════════════════════════════════════════════════════
/**
 * 建一个裸仓库当 origin。
 * @param base - 临时目录。
 * @returns 裸仓库路径。
 */
function makeOrigin(base) {
  const origin = join(base, 'origin.git')
  mkdirSync(origin)
  git(base, ['init', '--bare', '-q', 'origin.git'])
  // 分支名写死 master：跑测试的机器上 `init.defaultBranch` 可能是 main。
  git(origin, ['symbolic-ref', 'HEAD', 'refs/heads/master'])
  return origin
}

/**
 * 建一个工作仓库（有身份、关签名 —— 全局开了 gpgsign 的机器上会卡住）。
 * @param dir - 目录（已存在）。
 * @param origin - 远端路径；不传就不加远端。
 */
function makeClone(dir, origin) {
  git(dir, ['init', '-q'])
  git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/master'])
  git(dir, ['config', 'user.email', 'dev@example.com'])
  git(dir, ['config', 'user.name', 'dev'])
  git(dir, ['config', 'commit.gpgsign', 'false'])
  if (origin !== undefined) git(dir, ['remote', 'add', 'origin', origin])
}

/**
 * 跑一条 git（成功才返回）。
 * @param cwd - 目录。
 * @param args - 不含 `git` 的参数。
 * @returns stdout。
 */
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

/**
 * 跑一条**预期会失败**的 git，把 mutate() 会喂给分类器的那段文本拿回来。
 *
 * `mutate()` 的取法是：stderr 非空就用 stderr，否则用 stdout。
 * @param cwd - 目录。
 * @param args - 不含 `git` 的参数。
 * @returns `{ code, detail }`。
 */
function gitFail(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  const stderr = (result.stderr ?? '').trim()
  const stdout = (result.stdout ?? '').trim()
  return { code: result.status, detail: stderr === '' ? stdout : stderr }
}

/**
 * 往仓库里加一个提交。
 * @param cwd - 仓库根。
 * @param name - 文件名（内容与名字一致）。
 * @param message - 提交信息。
 */
function commit(cwd, name, message) {
  writeFileSync(join(cwd, name), `${name}\n`)
  git(cwd, ['add', '-A'])
  git(cwd, ['commit', '-q', '-m', message])
}

/**
 * `git rev-list --left-right --count origin/master...master` → `[behind, ahead]`。
 * @param cwd - 仓库根。
 * @returns 两个数（远端比本地多的 / 本地比远端多的）。
 */
function aheadBehind(cwd) {
  const out = git(cwd, ['rev-list', '--left-right', '--count', 'origin/master...master']).trim()
  return out.split(/\s+/).map(Number)
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 真仓库：别人推了 3 个提交之后，我们推不上去 ──')
{
  const base = mkdtempSync(join(tmpdir(), 'dsh-push-'))
  try {
    const origin = makeOrigin(base)
    const mine = join(base, 'mine')
    const theirs = join(base, 'theirs')
    mkdirSync(mine)
    mkdirSync(theirs)
    makeClone(mine, origin)
    makeClone(theirs, origin)

    // 我先把一条提交推上去，建立跟踪关系（面板上就是"有上游"的常态）。
    commit(mine, 'a.txt', 'A1')
    git(mine, ['push', '-q', '-u', 'origin', 'master'])

    // 另一台机器拉下来，推 3 个提交。
    git(theirs, ['fetch', '-q', 'origin'])
    git(theirs, ['checkout', '-q', '-B', 'master', 'origin/master'])
    commit(theirs, 'b1.txt', 'B1')
    commit(theirs, 'b2.txt', 'B2')
    commit(theirs, 'b3.txt', 'B3')
    git(theirs, ['push', '-q', 'origin', 'master'])

    // 我本地再提交一个，然后推送 —— 这就是用户遇到的场景。
    commit(mine, 'c.txt', 'C1')
    const pushed = gitFail(mine, ['push', 'origin', 'master'])
    ok(pushed.code !== 0, '推送被远端拒绝（退出码非 0）')
    eq(
      classifyGitFailure(pushed.detail).kind,
      'non-fast-forward',
      '★ 真 git 的 stderr 分类成 non-fast-forward（不是靠记忆写的匹配器）',
    )

    /*
     * ① 不抓取直接数：读到的是"上次抓取时的快照"，也就是 0 落后 —— 正是
     *    面板上那个会误导人的数。这一条钉住"为什么提示前必须先抓一次"。
     */
    eq(aheadBehind(mine), [0, 1], '不抓取时本地以为"只领先 1、没落后"（快照是旧的）')

    // ② 抓一次（= 修复里 withPushRemedy 的第一步），数就对了。
    git(mine, ['fetch', '--quiet'])
    eq(aheadBehind(mine), [3, 1], '抓取之后：远端多 3 个、本地多 1 个')

    // ③ 于是提示能说清用户那句话里的"3 个版本落后"。
    const [behind, ahead] = aheadBehind(mine)
    has(
      pushRejectedHint({ upstream: 'origin/master', ahead, behind }),
      'The remote "origin/master" has 3 commits you do not have locally',
      '★ 提示里出现真实计数（用户原话："本地与远程有 3 个版本落后"）',
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 真仓库：--force-with-lease 被"远端又变了"挡下 ──')
{
  const base = mkdtempSync(join(tmpdir(), 'dsh-lease-'))
  try {
    const origin = makeOrigin(base)
    const mine = join(base, 'mine')
    const theirs = join(base, 'theirs')
    mkdirSync(mine)
    mkdirSync(theirs)
    makeClone(mine, origin)
    makeClone(theirs, origin)

    commit(mine, 'a.txt', 'A1')
    git(mine, ['push', '-q', '-u', 'origin', 'master'])
    git(mine, ['fetch', '--quiet']) // 租约的基准：此刻的远端

    // 别人又推了一个提交 —— 我这边没抓，租约就"过期"了。
    git(theirs, ['fetch', '-q', 'origin'])
    git(theirs, ['checkout', '-q', '-B', 'master', 'origin/master'])
    commit(theirs, 'b1.txt', 'B1')
    git(theirs, ['push', '-q', 'origin', 'master'])

    // 我要强推（比如刚 amend 过）—— 租约挡下，保护了别人的提交。
    commit(mine, 'c.txt', 'C1')
    const forced = gitFail(mine, ['push', '--force-with-lease', 'origin', 'master'])
    ok(forced.code !== 0, '强制推送被租约拒绝（退出码非 0）')
    eq(
      classifyGitFailure(forced.detail).kind,
      'force-push-stale',
      '★ 真 git 的 stderr 分类成 force-push-stale（先抓取，别绕过保护）',
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 分类：索引锁被占 / 嵌套空仓库（都来自真 git 的原文）──')
{
  /*
   * 两个都是用户报的「第一次提交报错」的真实来源：
   *   ① 面板的读刷新（status）与 `git add -A` 抢 `.git/index.lock`；
   *   ② 工作区里有 `git init` 过但还没有提交的嵌套仓库，`git add -A` 直接失败。
   * 两条原先都落到 `unknown`（界面只有"git 命令失败"），所以把**真 stderr** 喂给
   * 分类器，钉住它们各自有可执行的下一步。
   */
  const base = mkdtempSync(join(tmpdir(), 'dsh-fail-lock-'))
  try {
    const repo = join(base, 'repo')
    mkdirSync(repo)
    makeClone(repo)
    writeFileSync(join(repo, 'a.txt'), 'v1\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'init'])
    writeFileSync(join(repo, 'a.txt'), 'v2\n')
    writeFileSync(join(repo, 'new.txt'), 'new\n')

    // ① 手动造一把索引锁，模拟"另一个 git 进程正在写索引"。
    writeFileSync(join(repo, '.git', 'index.lock'), '')
    const locked = gitFail(repo, ['add', '-A'])
    ok(locked.code !== 0, '有 `.git/index.lock` 时 `git add -A` 必然失败')
    ok(isIndexLockFailure(locked.detail), 'isIndexLockFailure 认出真 git 的 index.lock 原文')
    eq(
      classifyGitFailure(locked.detail, { action: 'Stage' }).kind,
      'index-locked',
      '★ index.lock → index-locked（不能是 unknown，界面要提示"稍后重试"）',
    )
    rmSync(join(repo, '.git', 'index.lock'))

    // ② 嵌套仓库没有任何提交：`git add -A` 把它当 embedded repo，直接失败。
    const subrepo = join(repo, 'subrepo')
    mkdirSync(subrepo)
    git(subrepo, ['init', '-q'])
    writeFileSync(join(subrepo, 'inner.txt'), 'x\n')
    const embedded = gitFail(repo, ['add', '-A'])
    ok(embedded.code !== 0, '工作区里有"没有提交的嵌套仓库"时 `git add -A` 失败')
    eq(
      classifyGitFailure(embedded.detail, { action: 'Stage' }).kind,
      'embedded-repo',
      '★ does not have a commit checked out → embedded-repo（提示先去那个目录提交/加 .gitignore）',
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }

  // 人造串也要认（有些 git 版本把提示写成 `Another git process seems to be running`）。
  ok(
    isIndexLockFailure('fatal: Another git process seems to be running in this repository'),
    '`Another git process seems to be running` 也算锁被占',
  )
  ok(!isIndexLockFailure('fatal: pathspec \'x.txt\' did not match any files'), '普通失败不能被当成锁问题（否则会白重试）')
}

// ══════════════════════════════════════════════════════════════════
console.log(
  failed === 0 ? `\n全部通过（${passed} 项断言）` : `\n${passed} 项通过，${failed} 项失败`,
)
process.exit(failed === 0 ? 0 : 1)
