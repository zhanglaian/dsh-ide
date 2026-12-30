// 工作区根（相对路径 `''`）的解析：**根级新建/重命名/建目录**都会走到这里。
//
// 踩过的坑：`resolveTarget` 把空相对路径直接 `ctx.fs.resolve('')`，宿主后端
// 会报 `file_path must be a non-empty string` —— 用户点面板头部的「新建文件」
// 就弹一句 `gateway/internal: ...`，文件根本没建出来。根不需要"相对解析"，
// 直接把绝对根交给后端即可；这里钉住"空路径 → 绝对根 + 仍然过 contains 校验"。
import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveTarget } from '../lib/guard.js'

/** 造一个够用的假 ctx（只实现 resolveTarget 会调的 resolve / contains）。 */
function fakeContext() {
  const calls = []
  const ctx = {
    fs: {
      resolve: async (path, options) => {
        calls.push({ path, options })
        return { path }
      },
      contains: () => true,
    },
  }
  return { ctx, calls }
}

const paths = { rootPath: '/repo', root: { path: '/repo' } }

test('★ 空相对路径解析成工作区根，而不是 ctx.fs.resolve("")', async () => {
  const { ctx, calls } = fakeContext()
  const target = await resolveTarget(ctx, paths, '')
  assert.deepEqual(target, { path: '/repo' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, '/repo', '根路径不是绝对根（空串会让后端报 file_path must be non-empty）')
})

test('★ 普通相对路径仍按工作区根做 cwd 解析', async () => {
  const { ctx, calls } = fakeContext()
  await resolveTarget(ctx, paths, 'docs/a.md')
  assert.deepEqual(calls, [{ path: 'docs/a.md', options: { cwd: '/repo' } }])
})

test('★ 根解析也要过围栏：contains 说不合法就抛 outside-workspace', async () => {
  const { ctx } = fakeContext()
  ctx.fs.contains = () => false
  await assert.rejects(() => resolveTarget(ctx, paths, ''), /工作区外/)
})
