/**
 * 「提交」命令序列的测试。
 *
 * 跑法：`pnpm --filter dsh-ide test`
 *
 * 这一块是**用户报过的 bug**（"这个 git 提交插件有问题"）：面板上填了消息、
 * 点了提交、弹了 `nothing added to commit but untracked files present`。
 * 根因是 `all` 走的是 `git commit -a`，而 `-a` **只覆盖已跟踪文件** ——
 * 工作区里全是新写的脚本 / 新加的配置（未跟踪）时，它一个都不带。
 *
 * ⚠️ 这个 bug 的性质是"静默少提交"，光看命令拼得对不对很容易漏掉，所以这里
 * **拿真 git 仓库跑一遍计划**：`commitSteps()` 给什么，就照着跑什么。
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commitSteps } from '../lib/commit.js'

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
 * 建一个空仓库（用真实磁盘：这一块被测的就是 git 本身的行为）。
 * @returns 仓库根。
 */
function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-commit-'))
  git(root, ['init', '-q', '.'])
  git(root, ['config', 'user.email', 'dev@example.com'])
  git(root, ['config', 'user.name', 'dev'])
  // 全局开了 gpgsign 的机器上，测试会卡在签名上。
  git(root, ['config', 'commit.gpgsign', 'false'])
  return root
}

/**
 * 在仓库里跑一条 git。
 * @param cwd - 仓库根。
 * @param args - 不含 `git` 本身的参数。
 * @param stdin - 写进 stdin 的内容。
 * @returns stdout。
 */
function git(cwd, args, stdin) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    // ⚠️ stderr 必须显式接住：默认它会被直接倒进父进程的 stderr，
    //    抛出来的 error 上就没有 `stderr` 了（下面要断言失败原因）。
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(stdin === undefined ? {} : { input: stdin }),
  })
}

/**
 * 照 `commitSteps()` 的计划跑一遍 —— 服务里的循环就是这个语义
 * （`stdin` 标记的那一步把消息写进 stdin）。
 * @param root - 仓库根。
 * @param all - 是否全量暂存。
 * @param amend - 是否改写 HEAD。
 * @param message - 提交消息。
 */
function runPlan(root, all, amend, message, flags) {
  for (const step of commitSteps(all, amend, flags)) {
    git(root, [...step.args], step.stdin === undefined ? undefined : message)
  }
}

/** HEAD 里有哪些路径。 */
function headPaths(root) {
  return git(root, ['ls-tree', '-r', '--name-only', 'HEAD']).trim().split('\n').filter(Boolean).sort()
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 计划本身 ──')
{
  eq(
    commitSteps(false, false).map((step) => step.args),
    [['commit', '-F', '-']],
    '普通提交：只有一步 commit',
  )
  eq(
    commitSteps(true, false).map((step) => step.args),
    [
      ['add', '-A'],
      ['commit', '-F', '-'],
    ],
    '全部提交：先 add -A 再 commit',
  )
  eq(
    commitSteps(false, true).map((step) => step.args),
    [['commit', '-F', '-', '--amend']],
    '改写提交：--amend',
  )
  eq(commitSteps(true, false)[1].stdin, 'message', '提交那一步从 stdin 读消息（-F -）')

  // ★ 回归闸：`-a` 带不上未跟踪文件，任何一种组合都不许再出现。
  const flat = [false, true].flatMap((all) => [false, true].flatMap((amend) => commitSteps(all, amend)))
  ok(
    flat.every((step) => !step.args.includes('-a')),
    '任何组合都不再用 git commit -a（它只覆盖已跟踪文件）',
  )

  /*
   * 团队规范件（VSCode 的 `git.commitSigned` / `commitNoVerify` / `commitEmpty`）。
   * argv 逐字断言 —— 顺序变了这里会红，是故意的（顺序只在人眼里有意义，
   * 但"多传/少传一个 flag"必须看得见）。
   */
  eq(
    commitSteps(false, false, { signoff: true })[0].args,
    ['commit', '-F', '-', '--signoff'],
    '署名提交：--signoff',
  )
  eq(
    commitSteps(false, true, { signoff: true, noVerify: true, allowEmpty: true })[0].args,
    ['commit', '-F', '-', '--amend', '--signoff', '--no-verify', '--allow-empty'],
    '三个规范件可以叠加，顺序固定',
  )
  eq(
    commitSteps(true, false, { noVerify: true }).map((step) => step.args),
    [
      ['add', '-A'],
      ['commit', '-F', '-', '--no-verify'],
    ],
    '全部提交 + 跳过钩子：add -A 那一步不带规范件',
  )
  eq(commitSteps(false, false)[0].args, ['commit', '-F', '-'], '不传 flags 时 argv 与以前逐字相同')
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 真仓库：只有未跟踪文件 ──')
{
  const root = makeRepo()
  try {
    writeFileSync(join(root, 'deploy.sh'), '#!/bin/sh\necho hi\n')
    writeFileSync(join(root, 'note.md'), '# 新文档\n')

    // 先钉住"老写法为什么坏"：`-a` 在这里必然失败。
    let oldOutput = ''
    try {
      git(root, ['commit', '-a', '-F', '-'], 'chore: 老写法\n')
    } catch (error) {
      // ⚠️ 这句话 git 写在 **stdout** 上（不是 stderr）—— 顺手记一笔：
      //    失败分类只读 stderr 的话会漏掉它（服务里读的是两者）。
      oldOutput = `${String(error.stdout ?? '')}${String(error.stderr ?? '')}`
    }
    ok(oldOutput.includes('nothing added to commit'), 'git commit -a 对未跟踪文件确实失败（这就是 bug）')

    runPlan(root, true, false, 'chore: 新脚本与新文档\n')
    eq(git(root, ['log', '--format=%s', '-1']).trim(), 'chore: 新脚本与新文档', '提交消息原样进去')
    eq(headPaths(root), ['deploy.sh', 'note.md'], '两个未跟踪文件都进了提交')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 真仓库：改动 + 新增 + 删除 + .gitignore ──')
{
  const root = makeRepo()
  try {
    writeFileSync(join(root, 'a.txt'), 'v1\n')
    writeFileSync(join(root, 'gone.txt'), 'bye\n')
    git(root, ['add', '-A'])
    git(root, ['commit', '-q', '-m', 'init'])

    writeFileSync(join(root, 'a.txt'), 'v2\n') // 已跟踪：改
    writeFileSync(join(root, 'b.txt'), 'new\n') // 未跟踪：新增
    rmSync(join(root, 'gone.txt')) // 已跟踪：删
    writeFileSync(join(root, '.gitignore'), 'secret.txt\n')
    writeFileSync(join(root, 'secret.txt'), 'token\n') // 被 ignore，绝不能进去

    runPlan(root, true, false, 'feat: 一起提交\n')
    eq(headPaths(root), ['.gitignore', 'a.txt', 'b.txt'], '改/增/删都进了提交，被 ignore 的没进')
    eq(git(root, ['status', '--porcelain', '--untracked-files=all']).trim(), '', '提交后工作区干净')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 真仓库：改写提交 ──')
{
  const root = makeRepo()
  try {
    writeFileSync(join(root, 'a.txt'), 'v1\n')
    git(root, ['add', '-A'])
    git(root, ['commit', '-q', '-m', '初稿'])
    runPlan(root, false, true, '定稿\n')
    eq(git(root, ['log', '--format=%s']).trim(), '定稿', '--amend 改写而不是新增')
    eq(git(root, ['rev-list', '--count', 'HEAD']).trim(), '1', '仍然只有一个提交')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 真仓库：署名 / 跳过钩子 / 空提交 ──')
{
  const root = makeRepo()
  try {
    // ① `--signoff` 真的会在消息尾部加 trailer。
    writeFileSync(join(root, 'a.txt'), 'v1\n')
    git(root, ['add', '-A'])
    runPlan(root, false, false, 'feat: 署名提交\n', { signoff: true })
    const body = git(root, ['log', '-1', '--format=%B'])
    ok(body.includes('Signed-off-by: dev <dev@example.com>'), '--signoff 写进 Signed-off-by（用的是仓库里的身份）')

    // ② `--no-verify` 真的会跳过 pre-commit 钩子。
    //    先钉住"钩子确实会拦"：同一个仓库里不传 --no-verify 时提交必须失败。
    const hook = join(root, '.git', 'hooks', 'pre-commit')
    writeFileSync(hook, '#!/bin/sh\necho "钩子拦下了这次提交" >&2\nexit 1\n')
    chmodSync(hook, 0o755)
    writeFileSync(join(root, 'a.txt'), 'v2\n')
    git(root, ['add', '-A'])
    let blocked = ''
    try {
      git(root, ['commit', '-F', '-'], 'feat: 会被钩子拦下\n')
    } catch (error) {
      blocked = String(error.stderr ?? '')
    }
    ok(blocked.includes('钩子拦下了这次提交'), '不传 --no-verify 时 pre-commit 钩子会拦下提交（这就是它存在的意义）')

    runPlan(root, false, false, 'feat: 跳过钩子\n', { noVerify: true })
    eq(git(root, ['log', '--format=%s', '-1']).trim(), 'feat: 跳过钩子', '--no-verify 之后提交成功')
    eq(git(root, ['rev-list', '--count', 'HEAD']).trim(), '2', '钩子拦下的那次没有产生提交')

    // ③ `--allow-empty`：没有任何改动也能建提交。
    //    先把钩子摘掉 —— 否则拦下的是钩子，测不到"没有改动"这条路径。
    rmSync(hook)
    let emptyBlocked = ''
    try {
      git(root, ['commit', '-F', '-'], 'chore: 空提交（不许）\n')
    } catch (error) {
      // 这句话 git 写在 stdout 上（`nothing to commit`），和前面那条坑一样。
      emptyBlocked = `${String(error.stdout ?? '')}${String(error.stderr ?? '')}`
    }
    ok(emptyBlocked.includes('nothing to commit'), '没有改动时普通提交会被 git 拒绝')
    runPlan(root, false, false, 'chore: 空提交\n', { allowEmpty: true })
    eq(git(root, ['log', '--format=%s', '-1']).trim(), 'chore: 空提交', '--allow-empty 建出了空提交')
    eq(git(root, ['rev-list', '--count', 'HEAD']).trim(), '3', '空提交也是一次提交')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 真仓库：GIT_OPTIONAL_LOCKS=0 让读命令不再写索引（撞锁的来源）──')
{
  /*
   * 用户报的「第一次提交会报错」：面板的读刷新（`git status`，150ms debounce /
   * 3s poll）在索引的 stat 缓存过期时会**写回索引**，和 `git add -A` / `git commit`
   * 抢 `.git/index.lock`，git 写命令直接失败（`Unable to create index.lock`）。
   *
   * 修法是 `GitRunner` 给所有 git 命令注入 `GIT_OPTIONAL_LOCKS=0`（见
   * `src/runner.ts` 的 BASE_ENV）。这里在 git 层钉住这个机制本身：
   *   · 不带 env：status 会改写 `.git/index`（mtime 变）→ 有锁窗口；
   *   · 带 env=0：status 一个字节都不写 → 不会和写命令抢锁。
   */
  const root = makeRepo()
  try {
    writeFileSync(join(root, 'a.txt'), 'v1\n')
    git(root, ['add', '-A'])
    git(root, ['commit', '-q', '-m', 'init'])
    const index = join(root, '.git', 'index')
    /** 把工作区文件的 mtime 改到过去，制造"索引 stat 缓存过期"。 */
    const staleStat = () => {
      const old = new Date('2020-01-01T00:00:00Z')
      utimesSync(join(root, 'a.txt'), old, old)
    }

    staleStat()
    const before = statSync(index).mtimeMs
    execFileSync('git', ['status', '--porcelain'], {
      cwd: root,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '1' },
    })
    const afterPlain = statSync(index).mtimeMs
    ok(afterPlain !== before, '不带 GIT_OPTIONAL_LOCKS 的 status 会写回索引（这就是撞锁窗口）')

    staleStat()
    const beforeOptional = statSync(index).mtimeMs
    execFileSync('git', ['status', '--porcelain'], {
      cwd: root,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    })
    const afterOptional = statSync(index).mtimeMs
    ok(
      afterOptional === beforeOptional,
      '★ GIT_OPTIONAL_LOCKS=0 的 status 不写索引（读刷新不再和 add/commit 抢 index.lock）',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log(
  failed === 0 ? `\n全部通过（${passed} 项断言）` : `\n${passed} 项通过，${failed} 项失败`,
)
process.exit(failed === 0 ? 0 : 1)
