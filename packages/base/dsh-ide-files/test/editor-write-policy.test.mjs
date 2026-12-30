/**
 * 人工编辑器写入与智能体会话只读沙箱解耦的宿主回归。
 *
 * 模拟 DSH 的真实契约：`sandboxPolicy.resolve()` 在 read-only 会话返回
 * `read-only`，只有显式请求 `workspace-write` 才放行；假 fs 在 read-only 下
 * 直接抛 `FS_SANDBOX_DENIED`。覆盖保存、恢复历史与工作区围栏。
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { FORCE_WRITE } from '../lib/contract.js'
import { DevtoolsFilesService } from '../lib/service.js'

async function waitFor(predicate, label = '条件') {
  const deadline = Date.now() + 10_000
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await new Promise((done) => setTimeout(done, 5))
  }
}

/** 模拟 DSH 文件沙箱：read-only 拒绝写入，workspace-write 限定在根内。 */
function makeFs(root, state) {
  const versionOf = (info) => `v${String(info.mtimeMs)}`
  const fs = {
    async resolve(path, opts) {
      const base = opts?.cwd ?? root
      const absolute = resolve(base, path)
      try {
        return { targetKey: await realpath(absolute), displayPath: absolute }
      } catch {
        return { targetKey: absolute, displayPath: absolute }
      }
    },
    processPath: (target) => target.targetKey,
    contains(parent, child) {
      const rel = relative(parent.targetKey, child.targetKey)
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
    },
    async stat(target) {
      try {
        const info = await stat(target.targetKey)
        return {
          version: versionOf(info),
          type: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other',
          size: info.size,
        }
      } catch {
        return undefined
      }
    },
    async readByteRange(target, range) {
      const bytes = await readFile(target.targetKey)
      const offset = range?.offset ?? 0
      const length = range?.length ?? bytes.length
      return bytes.subarray(offset, offset + length)
    },
    async readText(target) {
      return readFile(target.targetKey, 'utf8')
    },
    async writeText(target, content, intent, _signal, policy) {
      state.policies.push(policy)
      if (policy === undefined || policy.mode === 'read-only') {
        const error = new Error('file access denied under read-only mode')
        error.code = 'FS_SANDBOX_DENIED'
        throw error
      }
      if (policy.mode === 'workspace-write') {
        const rel = relative(policy.workspaceRoot, target.targetKey)
        if (rel.startsWith('..') || isAbsolute(rel)) {
          const error = new Error('file access denied under workspace-write mode')
          error.code = 'FS_SANDBOX_DENIED'
          throw error
        }
      }
      const existing = await fs.stat(target)
      if (intent?.kind === 'createIfAbsent' && existing !== undefined) {
        const error = new Error('exists')
        error.code = 'FS_NOT_OBSERVED'
        throw error
      }
      if (intent?.kind === 'replaceIfVersion') {
        if (existing === undefined || versionOf(existing) !== String(intent.version)) {
          const error = new Error('stale')
          error.code = 'FS_STALE_VERSION'
          throw error
        }
      }
      const before = existing === undefined ? undefined : await readFile(target.targetKey, 'utf8')
      await mkdir(resolve(target.targetKey, '..'), { recursive: true })
      await writeFile(target.targetKey, content)
      const after = await stat(target.targetKey)
      return {
        operation: existing === undefined ? 'create' : 'update',
        version: versionOf(after),
        ...(before === undefined ? {} : { before }),
        after: content,
      }
    },
  }
  return fs
}

async function withService(files, run) {
  const base = await mkdtemp(join(tmpdir(), 'dsh-editor-write-'))
  const root = join(base, 'ws')
  const ide = join(base, 'ide-home')
  await mkdir(root, { recursive: true })
  await mkdir(ide, { recursive: true })
  for (const [rel, body] of Object.entries(files)) {
    const absolute = join(root, rel)
    await mkdir(resolve(absolute, '..'), { recursive: true })
    await writeFile(absolute, body)
  }
  const previous = process.env.DSH_IDE_HOME
  process.env.DSH_IDE_HOME = ide
  const realRoot = await realpath(root)
  const state = { policies: [], resolveRequests: [] }
  const ctx = new Context()
  ctx.provide('typert', {})
  ctx.provide('fs', makeFs(realRoot, state))
  // 会话是 read-only；没有显式 workspace-write 覆盖时 resolve 返回 read-only。
  ctx.provide('sessions', {
    get: () => ({ id: 'sess-read-only', header: { cwd: realRoot } }),
  })
  ctx.provide('sandboxPolicy', {
    resolve(request = {}) {
      state.resolveRequests.push(request)
      return { mode: request.mode ?? 'read-only', workspaceRoot: realRoot }
    },
  })
  ctx.plugin(DevtoolsFilesService, {
    logLevel: 'silent',
    enabled: true,
    panel: true,
    maxEditableBytes: 5 * 1024 * 1024,
    pageBytes: 128 * 1024,
    uploadMaxBytes: 512 * 1024 * 1024,
    htmlPreview: true,
    wordWrap: true,
    previewMode: 'auto',
  })
  try {
    await waitFor(() => ctx.get('devtoolsFiles') !== undefined, '文件服务就绪')
    await run({
      root: realRoot,
      service: ctx.get('devtoolsFiles'),
      state,
      scope: { sessionId: 'sess-read-only', workspaceRoot: realRoot },
    })
  } finally {
    if (previous === undefined) delete process.env.DSH_IDE_HOME
    else process.env.DSH_IDE_HOME = previous
    await rm(base, { recursive: true, force: true })
  }
}

test('只读会话下人工编辑器保存仍成功：写入使用 workspace-write，不继承会话 read-only', async () => {
  await withService({ 'demo.py': 'print("old")\n' }, async ({ root, service, state, scope }) => {
    await service.writeText(scope, 'demo.py', 'print("new")\n', FORCE_WRITE)
    assert.equal(await readFile(join(root, 'demo.py'), 'utf8'), 'print("new")\n')
    assert.equal(state.policies.length, 1)
    assert.equal(state.policies[0].mode, 'workspace-write')
    assert.equal(state.policies[0].workspaceRoot, root)
    assert.deepEqual(state.resolveRequests, [{ mode: 'workspace-write' }], '不能用会话身份覆盖成只读')
  })
})

test('只读会话下人工编辑器恢复历史版本仍成功（恢复走同一编辑器写入策略）', async () => {
  await withService({ 'notes.txt': 'v1\n' }, async ({ root, service, state, scope }) => {
    await service.writeText(scope, 'notes.txt', 'v2\n', FORCE_WRITE)
    const listed = await service.listHistory(scope, 'notes.txt')
    assert.equal(listed.entries.length, 1)
    const restored = await service.restoreHistory(scope, 'notes.txt', listed.entries[0].id)
    assert.equal(restored.snapshotId, listed.entries[0].id)
    assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), 'v1\n')
    assert.ok(state.policies.length >= 2)
    assert.ok(state.policies.every((policy) => policy.mode === 'workspace-write'))
  })
})

test('解绑只读不等于放开工作区：工作区外写入仍在进入 fs 前被拒绝', async () => {
  await withService({ 'demo.py': 'print("old")\n' }, async ({ service, state, scope }) => {
    await assert.rejects(
      service.writeText(scope, '../outside.py', 'nope\n', FORCE_WRITE),
      (error) => typeof error?.message === 'string' && error.message.length > 0,
    )
    assert.equal(state.policies.length, 0, '工作区外路径不能到达文件沙箱写入')
  })
})
