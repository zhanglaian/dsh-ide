/**
 * 「推送被拒 → 自动 fetch + pull（无冲突时合并）→ 重推一次」的宿主集成测试。
 *
 * 用户报的原话：「如果我 push 了，现在有可能会失败，因为版本有版本没有同步。
 * 这个你要优化，vscode 那边好像会合并（没有冲突时）。」
 *
 * 所以这一块**拿真 git 跑**：bare remote + 两个 clone，一个扮演"别人先推了"。
 * 不打桩任何 git 行为 —— 要验的恰恰是"真被拒之后真 git 能不能合并成功"，
 * 打桩只会证明我们自己的 if 写得对（`git-failures.test.mjs` 已经验过分类）。
 * 只把 `subprocess` 换成直通 `node:child_process` 的替身（照抄
 * `test/commit-message-service.test.mjs`），被测的仍是编译产物 `lib/service.js`。
 *
 * 覆盖三条：
 *   ① 远端领先、改动不重叠 → 自动合并并推成功，远端同时有双方提交；
 *   ② 同一文件同一行 → 停在 Pull 的冲突，failure=conflict，远端/本地 HEAD 都不动；
 *   ③ pushAutoSync=false → 维持旧的 non-fast-forward 失败，远端不动。
 *
 * 跑法：`node test/git-push-autosync.test.mjs`（或挂进 package.json 的 test 链）
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { GitService } from '../lib/service.js'
import { Config } from '../lib/config.js'

let failed = 0
let passed = 0

/**
 * 断言相等。
 * @param actual - 实际值。
 * @param expected - 期望值。
 * @param label - 断言说明。
 */
function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a === b) {
    passed += 1
    console.log(`  ✓ ${label}`)
  } else {
    failed += 1
    console.log(`  ✗ ${label}\n      实际 ${a}\n      期望 ${b}`)
  }
}

/**
 * 断言为真。
 * @param value - 条件。
 * @param label - 断言说明。
 */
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
 * 断言字符串包含子串。
 * @param haystack - 被查文本。
 * @param needle - 子串。
 * @param label - 断言说明。
 */
function has(haystack, needle, label) {
  ok(typeof haystack === 'string' && haystack.includes(needle), label)
}

/**
 * 跑一条 git 命令（测试自己搭仓库用，不走被测代码）。
 * @param cwd - 目录。
 * @param args - 参数。
 * @returns stdout。
 */
function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    // stderr 显式接住：默认会直接倒进父进程终端，把 ✗ 的上下文冲散。
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}

/**
 * `ctx.subprocess` 的替身：argv 直通 `node:child_process`（不开 shell）。
 * @returns 形状够用的 subprocess 服务。
 */
function fakeSubprocess() {
  return {
    /**
     * 解析可执行文件。
     * @param command - 命令名。
     * @returns 原样返回（PATH 里有 git）。
     */
    resolveExecutable: (command) => Promise.resolve(command),
    /**
     * 起一个子进程。
     * @param spec - 与真服务同形（只用到 argv/cwd/env/stdio/signal）。
     * @returns handle。
     */
    spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: { ...process.env, ...spec.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const chunks = { stdout: [], stderr: [] }
      child.stdout.on('data', (chunk) => chunks.stdout.push(chunk))
      child.stderr.on('data', (chunk) => chunks.stderr.push(chunk))
      spec.signal?.addEventListener('abort', () => child.kill('SIGKILL'), { once: true })
      const reader = (key) => ({
        readFrom: () => ({
          text: Buffer.concat(chunks[key]).toString('utf8'),
          nextOffset: 0,
          lossy: false,
        }),
      })
      return {
        stdin: spec.stdio.stdin === 'pipe' ? child.stdin : undefined,
        stdout: undefined,
        stderr: undefined,
        control: undefined,
        collected: { stdout: reader('stdout'), stderr: reader('stderr') },
        done: new Promise((resolve) => {
          child.on('close', (code, signal) => resolve({ exitCode: code, signal: signal ?? null }))
        }),
        terminate: () => child.kill('SIGTERM'),
        waitForExit: () => Promise.resolve(true),
      }
    },
  }
}

/**
 * 造一个服务实例（裸 cordis 上下文 + `subprocess` 替身）。
 * @param config - 覆盖 loader 配置（`logLevel` 固定 silent，免得测试输出被日志淹没）。
 * @returns 服务实例。
 */
function makeService(config = {}) {
  const ctx = new Context()
  ctx.provide('subprocess', fakeSubprocess())
  return new GitService(ctx, Config({ logLevel: 'silent', ...config }))
}

/**
 * 给测试里的仓库配好身份，并关掉签名。
 * @param repo - 仓库路径。
 */
function configure(repo) {
  git(repo, ['config', 'user.email', 'push-autosync@example.com'])
  git(repo, ['config', 'user.name', 'Push Autosync'])
  git(repo, ['config', 'commit.gpgsign', 'false'])
}

/**
 * 写文件 → add → commit。
 * @param repo - 仓库路径。
 * @param file - 仓库相对路径。
 * @param content - 文件正文。
 * @param message - 提交信息。
 */
function commitFile(repo, file, content, message) {
  writeFileSync(join(repo, file), content)
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', message])
}

/**
 * 造一套「bare 远端 + 本地 + 另一个克隆」。
 *
 * ⚠️ 分支名手动钉成 `main`：`init.defaultBranch` 是全局配置，不钉的话有的机器
 * 断言里会冒出 `master`。也**不设** `pull.rebase` —— 那份"什么都没配"的状态
 * 正是大多数用户机器的样子，自动同步必须能在它上面跑（见下面 ① 的注释）。
 * @returns `{ base, remote, local, other }` 四个绝对路径。
 */
function makeWorld() {
  const base = mkdtempSync(join(tmpdir(), 'dsh-git-autosync-'))
  const remote = join(base, 'remote.git')
  git(base, ['init', '--bare', '-q', remote])
  git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
  const local = join(base, 'local')
  git(base, ['clone', '-q', remote, local])
  configure(local)
  commitFile(local, 'README.md', 'base\n', 'base')
  git(local, ['push', '-q', '-u', 'origin', 'main'])
  const other = join(base, 'other')
  git(base, ['clone', '-q', remote, other])
  configure(other)
  return { base, remote, local, other }
}

/** 一次调用要用的 workspace 作用域。 */
const scopeOf = (root) => ({ sessionId: 'sess-push-autosync', workspaceRoot: root })

/** 远端 `main` 的 HEAD sha（bare 仓库直接读）。 */
const remoteHead = (remote) => git(remote, ['rev-parse', 'main']).trim()

/** 某个 ref 上的提交标题列表。 */
const subjects = (cwd, rev) =>
  git(cwd, ['log', '--format=%s', rev]).trim().split('\n').filter(Boolean)

/** 把结果里的 steps 折成 `label:ok` 便于整体断言。 */
const stepShape = (result) => (result.steps ?? []).map((step) => `${step.label}:${step.ok}`)

// ══════════════════════════════════════════════════════════════════
console.log('\n── ① 远端领先、改动不重叠 → 自动合并并推成功 ──')
{
  const world = makeWorld()
  try {
    // 别人先改一个不重叠的文件并推上去（本地还没 fetch，所以本地视角是 0 落后）
    commitFile(world.other, 'other.txt', 'other\n', 'other: 改不重叠的文件')
    git(world.other, ['push', '-q'])
    // 本地也提交 —— 两边分叉，普通 push 一定会被拒
    commitFile(world.local, 'local.txt', 'local\n', 'local: 本地提交')

    const service = makeService()
    eq(service.effectiveConfig().pushAutoSync, true, '生效配置里带 pushAutoSync，默认 true')

    const result = await service.push(scopeOf(world.local), '', false, false, false)
    eq(result.ok, true, '自动整合后推送成功（普通 push 在这里一定会被拒）')
    eq(result.failure, undefined, '成功结果不带 failure')
    eq(
      stepShape(result),
      ['Fetch:true', 'Pull:true', 'Push:true'],
      'steps 按 Fetch → Pull → Push 记账且全部成功',
    )
    has(result.summary, 'automatically integrating the remote commits', 'summary 说明是"自动整合后再推"')
    eq(result.branch?.ahead, 0, '推送后本地 ahead = 0')
    eq(result.branch?.behind, 0, '推送后本地 behind = 0')

    // 远端必须同时有两边的提交与文件（自动合并的结果真的推上去了）
    const remoteSubjects = subjects(world.remote, 'main')
    ok(remoteSubjects.includes('local: 本地提交'), '远端有本地这次提交')
    ok(remoteSubjects.includes('other: 改不重叠的文件'), '远端有别人的提交（被自动合并进来）')
    eq(git(world.remote, ['show', 'main:local.txt']).trim(), 'local', '远端 HEAD 里有本地文件')
    eq(git(world.remote, ['show', 'main:other.txt']).trim(), 'other', '远端 HEAD 里有别人的文件')
    eq(
      git(world.local, ['rev-parse', 'HEAD']).trim(),
      remoteHead(world.remote),
      '本地 HEAD 与远端 HEAD 一致（推的就是合并后的那个提交）',
    )
  } finally {
    rmSync(world.base, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── ② 两边改同一行 → 停在 Pull 的冲突，绝不推 ──')
{
  const world = makeWorld()
  try {
    commitFile(world.other, 'README.md', 'from other\n', 'other: 改同一行')
    git(world.other, ['push', '-q'])
    commitFile(world.local, 'README.md', 'from local\n', 'local: 改同一行')

    const localHeadBefore = git(world.local, ['rev-parse', 'HEAD']).trim()
    const remoteHeadBefore = remoteHead(world.remote)

    const service = makeService()
    const result = await service.push(scopeOf(world.local), '', false, false, false)

    eq(result.ok, false, '有冲突时推送不算成功')
    // ★ 必须是 conflict 而不是 non-fast-forward：界面靠它跳到"解决冲突"，
    //   给"再拉一次"按钮只会让用户原地打转。
    eq(result.failure, 'conflict', 'failure = conflict（下一步是解决冲突，不是再推一次）')
    ok((result.conflicts ?? []).length >= 1, '带上冲突文件列表')
    ok((result.conflicts ?? []).includes('README.md'), '冲突文件是 README.md')
    has(result.summary, 'Push was rejected', 'summary 不吞掉"推送先被拒了"这个事实')
    has(result.summary, 'automatic pull stopped at conflicts', 'summary 说清是自动同步卡在 Pull 的冲突上')
    eq(stepShape(result), ['Fetch:true', 'Pull:false'], 'steps = Fetch ok + Pull 失败（还没有 Push）')
    eq(remoteHead(world.remote), remoteHeadBefore, '远端 HEAD 没动：冲突时绝不推')
    eq(
      git(world.local, ['rev-parse', 'HEAD']).trim(),
      localHeadBefore,
      '本地 HEAD 也没动（冲突不会被自动 commit）',
    )
  } finally {
    rmSync(world.base, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── ③ pushAutoSync=false → 维持旧的 non-fast-forward 失败 ──')
{
  const world = makeWorld()
  try {
    commitFile(world.other, 'other.txt', 'other\n', 'other: 远端领先')
    git(world.other, ['push', '-q'])
    commitFile(world.local, 'local.txt', 'local\n', 'local: 本地提交')

    const remoteHeadBefore = remoteHead(world.remote)
    const localHeadBefore = git(world.local, ['rev-parse', 'HEAD']).trim()

    const service = makeService({ pushAutoSync: false })
    eq(service.effectiveConfig().pushAutoSync, false, '关掉配置后生效值就是 false')

    const result = await service.push(scopeOf(world.local), '', false, false, false)
    eq(result.ok, false, '没开自动同步 → 推送失败')
    eq(result.failure, 'non-fast-forward', '失败类别仍是 non-fast-forward（没有偷偷合并）')
    eq(result.steps, undefined, '没有自动同步，也就没有 Fetch/Pull/Push 步骤')
    eq(remoteHead(world.remote), remoteHeadBefore, '远端 HEAD 不变')
    eq(git(world.local, ['rev-parse', 'HEAD']).trim(), localHeadBefore, '本地 HEAD 不变（没有被自动合并）')
    ok(
      subjects(world.local, 'HEAD').includes('local: 本地提交'),
      '本地 HEAD 仍是自己的提交，没有被 merge commit 顶掉',
    )
  } finally {
    rmSync(world.base, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log(failed === 0 ? `\n全部通过（${passed} 项断言）` : `\n${passed} 项通过，${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
