// 工作区遍历器的**单测** —— 纯宿主模块，不需要起 HTTP server。
//
// 这个文件守的是遍历骨架的几条不变量（调用方 `/search` 与将来的 `/declarations`
// 都依赖它们）：
//
//   · 跳过集合：`node_modules` / `.git` / `dist` 这些目录**连列都不列**；
//   · 软链接：遍历器从不自己解析条目，后端报成 `other` 的软链接整条跳过；
//     `targetKey` 去环，所以「两条路径指向同一目录」只扫一次；
//   · 总时限：到点返回 `complete: false`，已经处理完的文件保留；
//   · `shouldReadFile`：业务过滤（扩展名 / 尺寸）由调用方给，被挡掉的不计入
//     `scanned`；
//   · `onFile` 抛错：该文件静默跳过（二进制 / 读失败），遍历继续；
//   · `onFile` 返回 `false`：调用方撞上限，`stopped: 'limit'` 但 `complete: true`。
//
// 假 ctx 只实现遍历器真正用到的 `fs.listDir`（照 `routes.test.mjs` 的
// `fakeContext` 造法：多实现一个成员就多一处"测试通过但真实环境不同"的风险）。
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, realpath, readdir, lstat, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { walkWorkspace } from '../lib/search/walker.js'

/**
 * 造一个只实现 `fs.listDir` 的假 ctx。
 *
 * 默认按 **lstat 语义**报条目：软链接一律 `'other'`（不跟随）—— 遍历器只信
 * 后端给的分类，所以这种后端下软链接整条跳过。`followSymlinks: true` 时改成
 * 跟随语义（`realpath` 当身份），用来验证 `targetKey` 去环。
 *
 * @param root - 工作区根绝对路径。
 * @param options - 行为开关。
 * @returns `{ ctx, listed }`；`listed` 记录真正被列过的目录（断言"连列都没列"）。
 */
function fakeContext(root, options = {}) {
  const listed = []
  const ctx = {
    fs: {
      async listDir(target) {
        listed.push(target.targetKey)
        // 假时钟：在列目录过程中推进时间，用来确定性地触发总时限。
        if (options.advanceOnList !== undefined) options.advanceOnList(target.targetKey)
        if (options.failOn?.has(target.targetKey) === true) {
          throw new Error('EACCES: permission denied')
        }
        const names = (await readdir(target.targetKey)).sort((left, right) => left.localeCompare(right))
        const entries = []
        for (const name of names) {
          const absolute = join(target.targetKey, name)
          const info = await lstat(absolute)
          let type = info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other'
          let childKey = absolute
          if (info.isSymbolicLink()) {
            if (options.followSymlinks === true) {
              // 跟随语义的后端：目标身份是 realpath，类型取跟随之后的结果。
              childKey = await realpath(absolute)
              const followed = await stat(absolute)
              type = followed.isDirectory() ? 'directory' : followed.isFile() ? 'file' : 'other'
            } else {
              type = 'other'
            }
          }
          /** @type {{ name: string, type: string, target: { targetKey: string, displayPath: string }, size?: number }} */
          const entry = {
            name,
            type,
            target: { targetKey: childKey, displayPath: absolute },
          }
          if (type === 'file') {
            entry.size = (await stat(absolute)).size
          }
          entries.push(entry)
        }
        return entries
      },
    },
  }
  return { ctx, listed }
}

/** 工作区根目标。 */
function targetOf(root) {
  return { targetKey: root, displayPath: root }
}

/**
 * 建一个临时工作区，跑一段测试，然后删掉。
 *
 * 和 `routes.test.mjs` 一样把 `realpath` 之后的形式交给测试体：macOS 的
 * `mkdtemp` 给的是 `/var/folders/...`（`/private/var/...` 的软链接），
 * 不归一的话「我们算的绝对路径」和「listDir 返回的 targetKey」对不上。
 *
 * @param files - 相对路径 → 内容。
 * @param run - 收到根路径。
 */
async function withWorkspace(files, run) {
  const created = await mkdtemp(join(tmpdir(), 'dsh-walker-'))
  for (const [rel, body] of Object.entries(files)) {
    const absolute = join(created, rel)
    await mkdir(resolve(absolute, '..'), { recursive: true })
    await writeFile(absolute, body)
  }
  const root = await realpath(created)
  try {
    await run(root)
  } finally {
    await rm(created, { recursive: true, force: true })
  }
}

/**
 * 用可控的假时钟跑一段测试，结束后恢复 `Date.now`。
 *
 * 遍历器的时限判定只看 `Date.now()`；用真实时间去测 4 秒/几毫秒的边界必然
 * 依赖机器快慢。这里让假 ctx 在列目录时推进时钟，边界就成了确定的。
 *
 * @param run - 收到 `{ now }`（直接改它来推进时间）。
 */
async function withFakeClock(run) {
  const realNow = Date.now
  const clock = { now: 1_000_000 }
  Date.now = () => clock.now
  try {
    await run(clock)
  } finally {
    Date.now = realNow
  }
}

/**
 * 造软链接。Windows 上创建符号链接要 SeCreateSymbolicLinkPrivilege（管理员或
 * 开发者模式），普通账号是 EPERM —— 真造不出来就把测试标成跳过并说明原因，
 * 别让一条环境限制把测试套件染红。
 *
 * @param t - 测试上下文（跳过标记用）。
 * @param pairs - `[目标, 软链接路径]`。
 * @returns 全部建成功时为 `true`。
 */
async function symlinksOrSkip(t, pairs) {
  try {
    for (const [target, path] of pairs) await symlink(target, path)
    return true
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error
    t.skip('这台 Windows 没有创建符号链接的权限（EPERM），跳过软链接相关断言')
    return false
  }
}

test('跳过集合：node_modules / .git / dist 里的文件不出现，目录连列都不列', async () => {
  await withWorkspace(
    {
      'node_modules/pkg/hit.txt': 'dependency',
      '.git/HEAD': 'ref: refs/heads/main',
      'dist/out.txt': 'artifact',
      'src/keep.txt': 'keep',
      'top.txt': 'top',
    },
    async (root) => {
      const { ctx, listed } = fakeContext(root)
      const seen = []
      const result = await walkWorkspace(ctx, targetOf(root), {
        deadlineMs: 10_000,
        onFile: (_entry, rel) => {
          seen.push(rel)
        },
      })
      assert.deepEqual(seen.sort(), ['src/keep.txt', 'top.txt'], '跳过的目录里不该有文件被处理')
      assert.deepEqual(
        listed,
        [root, join(root, 'src')],
        'node_modules / .git / dist 应该被跳过 —— 连列一次都不该列',
      )
      assert.deepEqual(result, { complete: true, scanned: 2, stopped: undefined })
    },
  )
})

test('★ 软链接不跟随：后端报成 other 的条目整条跳过，不列它的目标', async (t) => {
  await withWorkspace({ 'real/inside.txt': 'inside' }, async (root) => {
    const linked = await symlinksOrSkip(t, [
      [join(root, 'real'), join(root, 'link-dir')],
      [join(root, 'real', 'inside.txt'), join(root, 'link-file')],
    ])
    if (!linked) return
    const { ctx, listed } = fakeContext(root)
    const seen = []
    const result = await walkWorkspace(ctx, targetOf(root), {
      deadlineMs: 10_000,
      onFile: (_entry, rel) => {
        seen.push(rel)
      },
    })
    // 软链接本身不是 file / directory：不读内容、也不往下走。
    assert.deepEqual(seen, ['real/inside.txt'], '只该处理真实目录里的文件')
    assert.deepEqual(listed, [root, join(root, 'real')], '不该对软链接目标调 listDir')
    assert.equal(result.scanned, 1)
    assert.equal(result.complete, true)
  })
})

test('★ targetKey 去环：两条路径指向同一目录时只列一次', async (t) => {
  await withWorkspace({ 'real/inside.txt': 'inside' }, async (root) => {
    const linked = await symlinksOrSkip(t, [[join(root, 'real'), join(root, 'link-dir')]])
    if (!linked) return
    // 跟随语义的后端：link-dir 的 targetKey 会被解析成 real 的 realpath。
    const { ctx, listed } = fakeContext(root, { followSymlinks: true })
    const seen = []
    const result = await walkWorkspace(ctx, targetOf(root), {
      deadlineMs: 10_000,
      onFile: (_entry, rel) => {
        seen.push(rel)
      },
    })
    // 两条路径（link-dir 与 real）身份相同，BFS 先出队的是 link-dir —— 文件只处理
    // 一次，相对路径沿用先到的那条。关键是**不重复**，不是走哪条名字。
    assert.equal(seen.length, 1, '同一个目录里的文件不该被处理两次')
    assert.ok(seen[0].endsWith('/inside.txt'))
    assert.equal(listed.filter((key) => key === join(root, 'real')).length, 1, 'targetKey 相同应该只列一次')
    assert.equal(result.scanned, 1)
    assert.equal(result.complete, true)
  })
})

test('★ 总时限：到点停下，complete=false，已处理的文件保留', async () => {
  await withFakeClock(async (clock) => {
    await withWorkspace({ 'a.txt': 'a', 'slow/b.txt': 'b' }, async (root) => {
      const slow = join(root, 'slow')
      const { ctx } = fakeContext(root, {
        // 列 slow 之前一切正常；列它的时候时钟前进 10ms，超过 4ms 时限。
        advanceOnList: (targetKey) => {
          if (targetKey === slow) clock.now += 10
        },
      })
      const seen = []
      const result = await walkWorkspace(ctx, targetOf(root), {
        deadlineMs: 4,
        onFile: (_entry, rel) => {
          seen.push(rel)
        },
      })
      assert.equal(result.complete, false, '撞时限了却报告 complete —— 客户端会把部分结果当全量')
      assert.equal(result.stopped, 'deadline')
      assert.deepEqual(seen, ['a.txt'], '时限之前已经处理的文件应该保留')
      assert.equal(result.scanned, 1)
    })
  })
})

test('shouldReadFile：按扩展名过滤，挡掉的文件不计入 scanned', async () => {
  await withWorkspace({ 'alpha.ts': 'a', 'beta.md': 'b', 'nested/gamma.ts': 'c' }, async (root) => {
    const { ctx } = fakeContext(root)
    const seen = []
    const result = await walkWorkspace(ctx, targetOf(root), {
      deadlineMs: 10_000,
      shouldReadFile: (entry) => entry.name.endsWith('.ts'),
      onFile: (_entry, rel) => {
        seen.push(rel)
      },
    })
    assert.deepEqual(seen.sort(), ['alpha.ts', 'nested/gamma.ts'])
    assert.equal(result.scanned, 2)
    assert.equal(result.complete, true)
  })
})

test('shouldReadFile：按尺寸过滤（/search 的单文件 512KB 上限就是这么用的）', async () => {
  await withWorkspace({ 'small.txt': 'aaaa', 'large.txt': 'aaaaaaaaaa' }, async (root) => {
    const { ctx } = fakeContext(root)
    const seen = []
    const result = await walkWorkspace(ctx, targetOf(root), {
      deadlineMs: 10_000,
      shouldReadFile: (entry) => (entry.size ?? 0) <= 4,
      onFile: (_entry, rel) => {
        seen.push(rel)
      },
    })
    assert.deepEqual(seen, ['small.txt'])
    assert.equal(result.scanned, 1)
  })
})

test('★ onFile 抛错：该文件静默跳过（读失败 / 二进制），遍历继续', async () => {
  await withWorkspace({ 'a.txt': 'a', 'binary.dat': 'needle\u0000', 'z.txt': 'z' }, async (root) => {
    const { ctx } = fakeContext(root)
    const attempted = []
    const result = await walkWorkspace(ctx, targetOf(root), {
      deadlineMs: 10_000,
      onFile: (_entry, rel) => {
        attempted.push(rel)
        // 模拟 `ctx.fs.readText` 对二进制 / 非 UTF-8 的拒绝。
        if (rel === 'binary.dat') throw new Error('FS_NOT_TEXT: invalid UTF-8 text')
      },
    })
    assert.deepEqual(attempted, ['a.txt', 'binary.dat', 'z.txt'], '读失败的文件不该打断后面的文件')
    assert.equal(result.scanned, 2, '读失败的文件不该计入 scanned')
    assert.equal(result.complete, true)
    assert.equal(result.stopped, undefined)
  })
})

test('onFile 返回 false：调用方上限到了，stopped=limit 但 complete=true', async () => {
  await withWorkspace({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' }, async (root) => {
    const { ctx } = fakeContext(root)
    const seen = []
    const result = await walkWorkspace(ctx, targetOf(root), {
      deadlineMs: 10_000,
      onFile: (_entry, rel) => {
        seen.push(rel)
        return rel !== 'b.txt'
      },
    })
    assert.deepEqual(seen, ['a.txt', 'b.txt'], '返回 false 之后不该再处理文件')
    assert.equal(result.scanned, 2, '撞上限的那一个文件也读过内容，应该计入 scanned')
    assert.equal(result.stopped, 'limit')
    assert.equal(result.complete, true, '撞命中上限不是"没扫完"，complete 必须保持 true')
  })
})

test('读不出的目录（权限 / 已删）静默跳过，不打断整次遍历', async () => {
  await withWorkspace({ 'ok.txt': 'ok', 'denied/inner.txt': 'inner', 'z.txt': 'z' }, async (root) => {
    const { ctx } = fakeContext(root, { failOn: new Set([join(root, 'denied')]) })
    const seen = []
    const result = await walkWorkspace(ctx, targetOf(root), {
      deadlineMs: 10_000,
      onFile: (_entry, rel) => {
        seen.push(rel)
      },
    })
    assert.deepEqual(seen, ['ok.txt', 'z.txt'])
    assert.equal(result.complete, true, '一棵子树读不出来不该让整次遍历报告不完整')
    assert.equal(result.scanned, 2)
  })
})

test('★ skipDirs：调用方可以换一张跳过表；不传时默认表逐字不变', async () => {
  await withWorkspace(
    { 'src/keep.txt': 'keep', 'vendor/dep.txt': 'dep', 'node_modules/pkg/x.txt': 'x' },
    async (root) => {
      // 自定义表：多跳一个 vendor，同时**不**跳 node_modules —— 默认表不该被写死。
      const { ctx, listed } = fakeContext(root)
      const seen = []
      const result = await walkWorkspace(ctx, targetOf(root), {
        deadlineMs: 10_000,
        skipDirs: new Set(['vendor']),
        onFile: (_entry, rel) => {
          seen.push(rel)
        },
      })
      assert.deepEqual(seen.sort(), ['node_modules/pkg/x.txt', 'src/keep.txt'], '自定义表以外的目录照常走')
      assert.ok(!listed.includes(join(root, 'vendor')), '自定义表里的目录连列都不该列')
      assert.equal(result.complete, true)

      // 不传 skipDirs：与改造前完全一样（node_modules 跳过、src 保留）。
      const plain = fakeContext(root)
      const out = []
      await walkWorkspace(plain.ctx, targetOf(root), {
        deadlineMs: 10_000,
        onFile: (_entry, rel) => {
          out.push(rel)
        },
      })
      assert.deepEqual(out.sort(), ['src/keep.txt', 'vendor/dep.txt'], '默认表必须逐字不变')
    },
  )
})
