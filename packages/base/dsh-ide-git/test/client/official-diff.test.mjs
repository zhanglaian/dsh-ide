/**
 * 官方「代码审查和变更」本地 diff 的复用层（`official-diff.ts`）。
 *
 * 这一块的设计目标是**两边都不出错**：
 *   · 新版 DSH（forge 套件在）→ 中间 diff 用官方算的那份（同一份改动、同一个数字）；
 *   · 老版本 / 没启用 forge → 返回 `undefined`，调用方退回自研的 `remote.git.diff`。
 *
 * 所以测试钉两件事：
 *   1. **转换正确**：官方的"带标记原始行"翻成我们的 DiffHunk 后，行号 / 增删 / meta 行
 *      和 `diff.ts` 自己解析出来的完全一致（不然同一份改动两个界面数字不一样）；
 *   2. **该退就退**：任何"官方表达不了 / 读不出来"的情况都必须返回 `undefined`，
 *      不能让中间页签空着，也不能抛异常把面板打崩。
 *
 * 被测代码是 `tsc` 编译到 `.scratch/client/` 的产物（见 package.json 的 test 脚本）。
 */
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

const mod = await import('../../.scratch/client/client/scm/official-diff.js')
const {
  installOfficialDiff,
  uninstallOfficialDiff,
  officialDiffAvailable,
  officialScope,
  toGitFileDiff,
  readOfficialFileDiff,
} = mod

/** 每个用例之后都把注入点摘掉（模块级单例，串味会互相影响）。 */
afterEach(() => {
  uninstallOfficialDiff()
})

/**
 * 造一个官方 hunk。
 *
 * @param lines - 带 `+` / `-` / 空格 / `\` 行首标记的原始行。
 * @param numbers - 覆盖 hunk 头的行号（默认从 1 开始）。
 * @returns 官方形状的 hunk。
 */
function hunk(lines, numbers = {}) {
  const oldLines = lines.filter((line) => line.startsWith(' ') || line.startsWith('-')).length
  const newLines = lines.filter((line) => line.startsWith(' ') || line.startsWith('+')).length
  return {
    oldStart: numbers.oldStart ?? 1,
    oldLines: numbers.oldLines ?? oldLines,
    newStart: numbers.newStart ?? 1,
    newLines: numbers.newLines ?? newLines,
    lines,
  }
}

/**
 * 造一个官方文件。
 *
 * @param path - 仓库相对路径。
 * @param overrides - 覆盖字段。
 * @returns 官方形状的文件。
 */
function officialFile(path, overrides = {}) {
  return {
    path,
    previousPath: null,
    status: 'modified',
    binary: false,
    oversized: false,
    untracked: false,
    additions: 1,
    deletions: 1,
    hunks: [hunk(['-old', '+new'])],
    ...overrides,
  }
}

/**
 * 造一个官方 Remote。
 *
 * @param files - 这份 diff 里的文件。
 * @param options - 覆盖字段（`result` 可以换成一整份返回值，比如错误分支）。
 * @returns `{ calls, remote }`：调用记录 + 服务对象。
 */
function fakeRemote(files, options = {}) {
  const calls = []
  const remote = {
    localDiff: (sessionId, scope, signal) => {
      calls.push({ sessionId, scope, signal })
      if (options.reject !== undefined) return Promise.reject(options.reject)
      return Promise.resolve(options.result ?? { ok: true, value: { base: null, files, omitted: 0 } })
    },
  }
  return { calls, remote }
}

/** 一个返回给定服务的 lookup。 */
function lookupOf(value) {
  return {
    get: (name) => {
      if (name !== 'remote.forgePanel') throw new Error(`unexpected service ${name}`)
      return value
    },
  }
}

test('scope 映射：暂存侧 ↔ staged，工作区侧 ↔ unstaged', () => {
  assert.deepEqual(officialScope(true), { kind: 'staged' })
  assert.deepEqual(officialScope(false), { kind: 'unstaged' })
})

test('没有装 forge 时 officialDiffAvailable() 为 false，且读取直接退让', async () => {
  assert.equal(officialDiffAvailable(), false)
  const diff = await readOfficialFileDiff({ sessionId: 's', repo: '', path: 'a.ts', staged: false })
  assert.equal(diff, undefined)
})

test('装了 forge、但服务形状不对时当作不可用（不抛）', () => {
  installOfficialDiff({ lookup: lookupOf({}) })
  assert.equal(officialDiffAvailable(), false)
  installOfficialDiff({ lookup: lookupOf(null) })
  assert.equal(officialDiffAvailable(), false)
  installOfficialDiff({
    lookup: {
      get: () => {
        throw new Error('cordis: no such service')
      },
    },
  })
  assert.equal(officialDiffAvailable(), false)
})

test('officialDiffAvailable() 现取不缓存：forge 比我们晚加载也能看到', () => {
  installOfficialDiff({ lookup: lookupOf({ localDiff: () => Promise.resolve({ ok: true, value: {} }) }) })
  assert.equal(officialDiffAvailable(), true)
})

test('转换：行号 / 增删 / meta 行与 diff.ts 的解析语义一致', () => {
  const file = officialFile('src/a.ts', {
    additions: 2,
    deletions: 1,
    hunks: [
      hunk([' keep', '-old', '+new', '+extra', '\\ No newline at end of file'], {
        oldStart: 10,
        oldLines: 2,
        newStart: 10,
        newLines: 3,
      }),
    ],
  })
  const diff = toGitFileDiff(file, false)
  assert.equal(diff.path, 'src/a.ts')
  assert.equal(diff.staged, false)
  assert.equal(diff.binary, false)
  assert.equal(diff.synthesized, false)
  assert.equal(diff.added, false)
  assert.equal(diff.deleted, false)
  assert.equal(diff.truncated, false)
  assert.equal(diff.hunkPatchable, false, '官方只给解析后的 hunk，拼不出可 apply 的补丁')
  assert.deepEqual(diff.totals, { added: 2, removed: 1 }, '统计用官方的数字（和官方卡片同源）')
  assert.deepEqual(diff.header, [], '官方不提供 diff --git 头')

  const [parsed] = diff.hunks
  assert.equal(parsed.oldStart, 10)
  assert.equal(parsed.newStart, 10)
  assert.equal(parsed.headerLine, '@@ -10,2 +10,3 @@')
  assert.deepEqual(parsed.raw, [' keep', '-old', '+new', '+extra', '\\ No newline at end of file'])
  assert.deepEqual(parsed.lines, [
    { kind: 'context', text: 'keep', oldNo: 10, newNo: 10 },
    { kind: 'del', text: 'old', oldNo: 11 },
    { kind: 'add', text: 'new', newNo: 11 },
    { kind: 'add', text: 'extra', newNo: 12 },
    { kind: 'meta', text: ' No newline at end of file' },
  ])
})

test('转换：新增 / 删除 / 未跟踪 / 二进制、改名后的路径', () => {
  assert.equal(toGitFileDiff(officialFile('a.ts', { status: 'added' }), false).added, true)
  assert.equal(toGitFileDiff(officialFile('a.ts', { status: 'deleted' }), false).deleted, true)
  assert.equal(toGitFileDiff(officialFile('a.ts', { untracked: true }), false).synthesized, true)
  assert.equal(toGitFileDiff(officialFile('a.png', { binary: true, hunks: [] }), false).binary, true)
  const renamed = toGitFileDiff(officialFile('new/name.ts', { status: 'renamed' }), true)
  assert.equal(renamed.path, 'new/name.ts')
  assert.equal(renamed.staged, true)
})

test('读取成功：把 session / scope / signal 原样交给官方，再按路径找到文件', async () => {
  const { calls, remote } = fakeRemote([officialFile('src/b.ts'), officialFile('src/a.ts')])
  installOfficialDiff({ lookup: lookupOf(remote) })
  const signal = AbortSignal.timeout(5_000)
  const diff = await readOfficialFileDiff({ sessionId: 'session-1', repo: '', path: 'src/a.ts', staged: true, signal })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 'session-1')
  assert.deepEqual(calls[0].scope, { kind: 'staged' })
  assert.equal(calls[0].signal, signal)
  assert.equal(diff?.path, 'src/a.ts')
  assert.equal(diff?.staged, true)
})

test('改名文件：用旧路径也能找到（目标行给的是改名后路径，但两段都认）', async () => {
  const { remote } = fakeRemote([officialFile('new.ts', { status: 'renamed', previousPath: 'old.ts' })])
  installOfficialDiff({ lookup: lookupOf(remote) })
  const diff = await readOfficialFileDiff({ sessionId: 's', repo: '', path: 'old.ts', staged: false })
  assert.equal(diff?.path, 'new.ts')
})

test('提交图里的历史版本：官方没有这个 scope，不调用远程、直接退让', async () => {
  const { calls, remote } = fakeRemote([officialFile('a.ts')])
  installOfficialDiff({ lookup: lookupOf(remote) })
  const diff = await readOfficialFileDiff({ sessionId: 's', repo: '', path: 'a.ts', staged: false, commit: 'abc1234' })
  assert.equal(diff, undefined)
  assert.equal(calls.length, 0)
})

test('官方报错 / 抛异常：退让，不把面板打崩', async () => {
  installOfficialDiff({ lookup: lookupOf(fakeRemote([officialFile('a.ts')], { result: { ok: false, error: { code: 'forgePanel/diff-too-large' } } }).remote) })
  assert.equal(await readOfficialFileDiff({ sessionId: 's', repo: '', path: 'a.ts', staged: false }), undefined)

  installOfficialDiff({ lookup: lookupOf(fakeRemote([], { reject: new Error('boom') }).remote) })
  assert.equal(await readOfficialFileDiff({ sessionId: 's', repo: '', path: 'a.ts', staged: false }), undefined)
})

test('官方这份 diff 里没有这个文件（嵌套仓库 / 外部文件）：退让', async () => {
  const { remote } = fakeRemote([officialFile('other.ts')])
  installOfficialDiff({ lookup: lookupOf(remote) })
  assert.equal(await readOfficialFileDiff({ sessionId: 's', repo: '', path: 'missing.ts', staged: false }), undefined)
})

test('没有 hunk 的非二进制文件（冲突 / 只剩权限位）：退让给自研那条路', async () => {
  // 冲突文件 `git diff` 输出为空，我们自研会读原文展示 <<<<<<<；官方这边没有 hunk，
  // 照抄会显示成"这个文件没有差异"，比自研那条路差。
  const { remote } = fakeRemote([officialFile('conflict.ts', { hunks: [], additions: 0, deletions: 0 })])
  installOfficialDiff({ lookup: lookupOf(remote) })
  assert.equal(await readOfficialFileDiff({ sessionId: 's', repo: '', path: 'conflict.ts', staged: false }), undefined)

  // 二进制文件没有 hunk 是正常的，要照常返回（界面显示"二进制文件"+ 平台预览入口）
  const binary = fakeRemote([officialFile('logo.png', { binary: true, hunks: [] })])
  installOfficialDiff({ lookup: lookupOf(binary.remote) })
  const diff = await readOfficialFileDiff({ sessionId: 's', repo: '', path: 'logo.png', staged: false })
  assert.equal(diff?.binary, true)
})

test('改名但只有改名没有内容变化（无 hunk）：退让（官方 status 是 renamed 也没有行可看）', async () => {
  const { remote } = fakeRemote([officialFile('b.ts', { status: 'renamed', hunks: [], previousPath: 'a.ts' })])
  installOfficialDiff({ lookup: lookupOf(remote) })
  assert.equal(await readOfficialFileDiff({ sessionId: 's', repo: '', path: 'b.ts', staged: false }), undefined)
})
