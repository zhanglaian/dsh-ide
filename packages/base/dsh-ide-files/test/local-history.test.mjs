// **本地历史（Local History）** 的宿主侧端到端回归。
//
// 覆盖：
// - 保存文本（编辑器 / API 共用的 writeText）且内容变化后，旧版本落到 IDE 数据根
//   下的 local-history 目录（严格按 DSH_IDE_HOME 覆盖，不写旧目录）；
// - 元数据含来源工作区、相对路径、时间、大小、SHA-256、原因；正文独立存储；
// - 跨重启（新服务实例 + 同一数据根）仍可列出 / 读取；
// - 列表按时间倒序、内容不变不重复、单文件条数 / 工作区总量 / 单条大小 / 二进制裁剪；
// - 恢复写回文件、保留行尾、先把当前版本记为 before-restore、再经正常写链路刷新；
// - 缺快照 / 损坏 / 缺失内容文件 / 跨工作区 / 路径越界（..、绝对路径、软链接逃逸）
//   都有可读错误，且不会改动目标文件；
// - 历史存储失败或写盘失败都不改变保存的成功 / 失败语义。
import assert from 'node:assert/strict'
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import {
  FORCE_WRITE,
  HISTORY_MAX_ENTRIES_PER_FILE,
  HISTORY_MAX_SNAPSHOT_BYTES,
  HISTORY_MAX_WORKSPACE_BYTES,
  HISTORY_MAX_WORKSPACE_ENTRIES,
} from '../lib/contract.js'
import { LocalHistoryStore } from '../lib/local-history.js'
import { DevtoolsFilesService } from '../lib/service.js'

/** 等一个同步条件成立（让出事件循环）。 */
async function waitFor(predicate, label = '条件') {
  const deadline = Date.now() + 10_000
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await new Promise((done) => setTimeout(done, 5))
  }
}

/** 版本令牌（与假 fs 的 stat 保持一致）。 */
function versionOf(info) {
  return `v${String(info.mtimeMs)}`
}

/** 递归列出目录下所有文件（不存在的目录返回空）。 */
async function filesUnder(directory) {
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const entry of entries) {
    const full = join(directory, entry.name)
    if (entry.isDirectory()) out.push(...(await filesUnder(full)))
    else if (entry.isFile()) out.push(full)
  }
  return out
}

/** 造一个尽量贴近真实契约的假 fs（真实落盘 + 版本守卫 + before/after 文本）。 */
function makeFs(root, options = {}) {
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
        const type = info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other'
        return { version: versionOf(info), type, size: info.size }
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
      const bytes = await readFile(target.targetKey)
      if (bytes.includes(0)) {
        const error = new Error('not text (NUL)')
        error.code = 'FS_NOT_TEXT'
        throw error
      }
      return bytes.toString('utf8')
    },
    async writeText(target, content, intent) {
      if (options.writeError !== undefined) throw options.writeError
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
      let before = null
      if (existing !== undefined) {
        const previous = await readFile(target.targetKey)
        if (
          !previous.includes(0) &&
          previous.length <= HISTORY_MAX_SNAPSHOT_BYTES &&
          Buffer.byteLength(content, 'utf8') <= HISTORY_MAX_SNAPSHOT_BYTES
        ) {
          before = previous.toString('utf8').replace(/\r\n?/g, '\n')
        }
      }
      await mkdir(dirname(target.targetKey), { recursive: true })
      await writeFile(target.targetKey, content)
      const after = await stat(target.targetKey)
      return {
        operation: existing === undefined ? 'create' : 'update',
        version: versionOf(after),
        before,
        after: content.replace(/\r\n?/g, '\n'),
      }
    },
  }
  return fs
}

/** 起一个真实的 DevtoolsFilesService + 临时工作区。 */
async function makeService(root, options = {}) {
  const ctx = new Context()
  ctx.provide('typert', {})
  ctx.provide('fs', makeFs(root, options))
  ctx.provide('sessions', { get: () => undefined })
  ctx.provide('sandboxPolicy', { resolve: () => ({}) })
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
    ...options.config,
  })
  await waitFor(() => ctx.get('devtoolsFiles') !== undefined, '文件服务就绪')
  return { ctx, service: ctx.get('devtoolsFiles') }
}

/** 会话的工作区作用域。 */
function scopeOf(root, sessionId = 'sess-history-1') {
  return { sessionId, workspaceRoot: root }
}

/** 建临时目录、设 DSH_IDE_HOME、跑测试、清干净。 */
async function withWorkspace(files, run, options = {}) {
  const base = await mkdtemp(join(tmpdir(), 'dsh-local-history-'))
  const root = join(base, 'ws')
  const ide = options.ideHome ?? join(base, 'ide-home')
  await mkdir(root, { recursive: true })
  await mkdir(ide, { recursive: true })
  for (const [rel, body] of Object.entries(files)) {
    const absolute = join(root, rel)
    await mkdir(dirname(absolute), { recursive: true })
    await writeFile(absolute, body)
  }
  const previous = process.env.DSH_IDE_HOME
  process.env.DSH_IDE_HOME = ide
  try {
    await run({ base, root: await realpath(root), ide })
  } finally {
    if (previous === undefined) delete process.env.DSH_IDE_HOME
    else process.env.DSH_IDE_HOME = previous
    await rm(base, { recursive: true, force: true })
  }
}

/** 断言被拒的是一个带稳定码和可读消息的 RemoteError。 */
async function expectCode(promise, code, messagePattern) {
  await assert.rejects(promise, (error) => {
    assert.equal(error?.code, code, `期望错误码 ${code}，实际 ${String(error?.code)}：${String(error?.message)}`)
    if (messagePattern !== undefined) assert.match(String(error?.message), messagePattern)
    assert.ok(String(error?.message).length > 0, '错误消息不能为空')
    return true
  })
}

test('★ 保存内容变化时记录旧版本：元数据、正文、IDE 数据根与跨重启持久化', async () => {
  await withWorkspace({ 'notes.txt': 'v1\n' }, async ({ root, ide }) => {
    const first = await makeService(root)
    const scope = scopeOf(root)

    // 新建文件没有旧版本可记。
    await first.service.writeText(scope, 'fresh.txt', 'hello\n', null)
    assert.deepEqual((await first.service.listHistory(scope, 'fresh.txt')).entries, [])

    const written = await first.service.writeText(scope, 'notes.txt', 'v2\n', FORCE_WRITE)
    assert.equal(written.operation, 'update')
    let list = await first.service.listHistory(scope, 'notes.txt')
    assert.equal(list.path, 'notes.txt')
    assert.equal(list.entries.length, 1)
    const entry = list.entries[0]
    assert.equal(entry.path, 'notes.txt')
    assert.equal(entry.workspaceRoot, root, '元数据要记录来源工作区')
    assert.equal(entry.reason, 'save')
    assert.equal(entry.bytes, Buffer.byteLength('v1\n', 'utf8'))
    assert.match(entry.sha256, /^[a-f0-9]{64}$/u)
    assert.ok(!Number.isNaN(Date.parse(entry.recordedAt)), 'recordedAt 要是可解析的时间')
    const snapshot = await first.service.readHistory(scope, 'notes.txt', entry.id)
    assert.equal(snapshot.content, 'v1\n')
    assert.equal(snapshot.sha256, entry.sha256)

    // 内容没变化的保存不制造重复条目。
    await first.service.writeText(scope, 'notes.txt', 'v2\n', FORCE_WRITE)
    assert.equal((await first.service.listHistory(scope, 'notes.txt')).entries.length, 1)

    // 再存一版：列表从新到旧。
    await first.service.writeText(scope, 'notes.txt', 'v3\n', FORCE_WRITE)
    list = await first.service.listHistory(scope, 'notes.txt')
    assert.deepEqual(
      await Promise.all(
        list.entries.map(async (item) => (await first.service.readHistory(scope, 'notes.txt', item.id)).content),
      ),
      ['v2\n', 'v1\n'],
    )

    // 文件确实落在 DSH_IDE_HOME 下的 local-history 目录里（不是旧目录）。
    const stored = await filesUnder(join(ide, 'local-history'))
    assert.ok(stored.some((file) => file.endsWith('.json')), '应有元数据文件')
    assert.ok(stored.some((file) => file.endsWith('.content')), '应有正文文件')
    assert.ok(stored.every((file) => file.startsWith(join(ide, 'local-history', 'v1', 'workspaces', ''))))
    assert.deepEqual(
      stored.filter((file) => file.includes('.tmp-')),
      [],
      '原子写完后不应残留临时文件',
    )

    // 新服务实例（跨重启）仍读得到同一份历史。
    const restarted = await makeService(root)
    const persisted = await restarted.service.listHistory(scope, 'notes.txt')
    assert.equal(persisted.entries.length, 2)
    const old = await restarted.service.readHistory(scope, 'notes.txt', persisted.entries[1].id)
    assert.equal(old.content, 'v1\n')
  })
})

test('★ 恢复：先把当前磁盘版本记为 before-restore，再写回旧版本并保留行尾', async () => {
  await withWorkspace({ 'doc.txt': 'v1\nline2\n', 'crlf.txt': 'one\r\ntwo\r\n' }, async ({ root }) => {
    const { service } = await makeService(root)
    const scope = scopeOf(root)

    await service.writeText(scope, 'doc.txt', 'v2\nline2\n', FORCE_WRITE)
    await service.writeText(scope, 'doc.txt', 'v3\nline2\n', FORCE_WRITE)
    let entries = (await service.listHistory(scope, 'doc.txt')).entries
    const v1 = entries[1]
    assert.equal(v1.reason, 'save')
    assert.equal(entries[0].reason, 'save')

    // 模拟服务之外把当前磁盘内容改成 v3 之外的内容：恢复仍要记录"当前"。
    await writeFile(join(root, 'doc.txt'), 'external\nline2\n')
    const restored = await service.restoreHistory(scope, 'doc.txt', v1.id)
    assert.equal(restored.snapshotId, v1.id)
    assert.equal(restored.operation, 'update')
    assert.equal(restored.eol, 'lf')
    assert.equal(restored.bytes, Buffer.byteLength('v1\nline2\n', 'utf8'))
    assert.equal(await readFile(join(root, 'doc.txt'), 'utf8'), 'v1\nline2\n')

    entries = (await service.listHistory(scope, 'doc.txt')).entries
    assert.equal(entries.length, 3, '恢复前要把当前磁盘版本备份成一条新历史')
    assert.equal(entries[0].reason, 'before-restore')
    assert.equal(entries[0].workspaceRoot, root)
    const backup = await service.readHistory(scope, 'doc.txt', entries[0].id)
    assert.equal(backup.content, 'external\nline2\n')
    assert.equal(entries.some((entry) => entry.id === v1.id), true, '被恢复的快照仍保留在历史里')

    // 恢复后继续正常保存：记录恢复后的版本，不破坏保存链路。
    await service.writeText(scope, 'doc.txt', 'v4\nline2\n', FORCE_WRITE)
    entries = (await service.listHistory(scope, 'doc.txt')).entries
    assert.equal(entries[0].reason, 'save')
    assert.equal((await service.readHistory(scope, 'doc.txt', entries[0].id)).content, 'v1\nline2\n')
    assert.equal(await readFile(join(root, 'doc.txt'), 'utf8'), 'v4\nline2\n')

    // CRLF 文件：旧版本快照按 LF 存，恢复时仍按当前文件行尾写回 CRLF。
    await service.writeText(scope, 'crlf.txt', 'one\ntwo\nthree\n', FORCE_WRITE)
    const crlfEntries = (await service.listHistory(scope, 'crlf.txt')).entries
    assert.equal(crlfEntries.length, 1)
    const crlfSnapshot = await service.readHistory(scope, 'crlf.txt', crlfEntries[0].id)
    assert.equal(crlfSnapshot.content, 'one\ntwo\n')
    await service.restoreHistory(scope, 'crlf.txt', crlfEntries[0].id)
    assert.equal(await readFile(join(root, 'crlf.txt'), 'utf8'), 'one\r\ntwo\r\n')

    // 文件被删后也能从历史恢复（走正常写链路的 create 分支）。
    await rm(join(root, 'crlf.txt'))
    const recreated = await service.restoreHistory(scope, 'crlf.txt', crlfEntries[0].id)
    assert.equal(recreated.operation, 'create')
    // 文件已不存在 → 探测不到原行尾，按保存链路的默认 LF 落盘。
    assert.equal(await readFile(join(root, 'crlf.txt'), 'utf8'), 'one\ntwo\n')
  })
})

test('缺快照 / 过期 / 损坏 / 缺失内容文件 / 非法 id 都有可读错误，且不覆盖目标', async () => {
  await withWorkspace({ 'a.txt': 'old\n' }, async ({ root, ide }) => {
    const { service } = await makeService(root)
    const scope = scopeOf(root)
    await service.writeText(scope, 'a.txt', 'new\n', FORCE_WRITE)
    const [entry] = (await service.listHistory(scope, 'a.txt')).entries
    assert.ok(entry)

    // 不存在的快照 / 明显非法的 id（不能靠拼接读工作区外）。
    await expectCode(service.readHistory(scope, 'a.txt', 'missing-snapshot-id'), 'devtools-files/history-not-found', /过期|不存在/u)
    await expectCode(service.readHistory(scope, 'a.txt', '../outside'), 'devtools-files/history-not-found', /过期|不存在/u)
    await expectCode(service.restoreHistory(scope, 'a.txt', 'missing-snapshot-id'), 'devtools-files/history-not-found', /过期|不存在/u)
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'new\n')

    const stored = await filesUnder(join(ide, 'local-history'))
    const meta = stored.find((file) => file.endsWith(`${entry.id}.json`))
    const content = stored.find((file) => file.endsWith(`${entry.id}.content`))
    assert.ok(meta && content, '应当找到元数据与正文文件')

    // ① 正文被篡改：哈希校验失败，恢复在写盘之前就拒绝。
    const originalContent = await readFile(content, 'utf8')
    await writeFile(content, 'tampered\n')
    await expectCode(service.readHistory(scope, 'a.txt', entry.id), 'devtools-files/history-corrupt', /损坏/u)
    await expectCode(service.restoreHistory(scope, 'a.txt', entry.id), 'devtools-files/history-corrupt', /损坏/u)
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'new\n', '损坏快照不得覆盖当前文件')

    // ② 正文文件缺失。
    await rm(content)
    await expectCode(service.readHistory(scope, 'a.txt', entry.id), 'devtools-files/history-corrupt', /缺失|缺少/u)
    await expectCode(service.restoreHistory(scope, 'a.txt', entry.id), 'devtools-files/history-corrupt', /缺失|缺少/u)
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'new\n')

    // 恢复正文后列表仍能看到它；再篡改元数据：列表跳过损坏条目，按 id 读取报损坏。
    await writeFile(content, originalContent)
    assert.equal((await service.listHistory(scope, 'a.txt')).entries.length, 1)
    const originalMeta = await readFile(meta, 'utf8')
    await writeFile(meta, '{not-json')
    assert.deepEqual((await service.listHistory(scope, 'a.txt')).entries, [])
    await expectCode(service.readHistory(scope, 'a.txt', entry.id), 'devtools-files/history-corrupt', /损坏/u)
    await writeFile(meta, originalMeta)
    assert.equal((await service.listHistory(scope, 'a.txt')).entries.length, 1)
  })
})

test('★ 工作区隔离与路径围栏：跨工作区 / .. / 绝对路径 / 软链接逃逸都读不到', async () => {
  await withWorkspace({ 'same.txt': 'ws1-old\n' }, async ({ base, root }) => {
    const ws2 = join(base, 'ws2')
    await mkdir(ws2, { recursive: true })
    const outside = join(base, 'outside.txt')
    await writeFile(outside, 'outside-secret\n')
    await writeFile(join(ws2, 'same.txt'), 'ws2-old\n')
    await symlink(outside, join(root, 'escape.txt'))

    const first = await makeService(root)
    const second = await makeService(await realpath(ws2))
    const scope1 = scopeOf(root)
    const scope2 = scopeOf(await realpath(ws2))

    await first.service.writeText(scope1, 'same.txt', 'ws1-new\n', FORCE_WRITE)
    await second.service.writeText(scope2, 'same.txt', 'ws2-new\n', FORCE_WRITE)
    const ws1Entries = (await first.service.listHistory(scope1, 'same.txt')).entries
    const ws2Entries = (await second.service.listHistory(scope2, 'same.txt')).entries
    assert.equal(ws1Entries.length, 1)
    assert.equal(ws2Entries.length, 1)
    assert.notEqual(ws1Entries[0].id, ws2Entries[0].id)
    assert.equal((await first.service.readHistory(scope1, 'same.txt', ws1Entries[0].id)).content, 'ws1-old\n')
    assert.equal((await second.service.readHistory(scope2, 'same.txt', ws2Entries[0].id)).content, 'ws2-old\n')

    // 拿工作区 1 的快照 id 到工作区 2 读 / 恢复：查不到，且工作区 2 的文件不受影响。
    await expectCode(second.service.readHistory(scope2, 'same.txt', ws1Entries[0].id), 'devtools-files/history-not-found')
    await expectCode(second.service.restoreHistory(scope2, 'same.txt', ws1Entries[0].id), 'devtools-files/history-not-found')
    assert.equal(await readFile(join(root, 'same.txt'), 'utf8'), 'ws1-new\n')
    assert.equal(await readFile(join(ws2, 'same.txt'), 'utf8'), 'ws2-new\n')

    // 路径围栏：相对路径越界 / 绝对路径 / 软链接逃逸。
    for (const path of ['../outside.txt', '/etc/passwd', join(base, 'outside.txt')]) {
      await assert.rejects(first.service.listHistory(scope1, path), (error) => {
        assert.ok(String(error?.code).startsWith('devtools-files/'), `应为路径类错误码：${String(error?.code)}`)
        return true
      })
      await assert.rejects(first.service.readHistory(scope1, path, ws1Entries[0].id))
      await assert.rejects(first.service.restoreHistory(scope1, path, ws1Entries[0].id))
    }
    await expectCode(first.service.listHistory(scope1, 'escape.txt'), 'devtools-files/outside-workspace')
    await expectCode(first.service.readHistory(scope1, 'escape.txt', ws1Entries[0].id), 'devtools-files/outside-workspace')
    await expectCode(first.service.restoreHistory(scope1, 'escape.txt', ws1Entries[0].id), 'devtools-files/outside-workspace')
    assert.equal(await readFile(outside, 'utf8'), 'outside-secret\n')
  })
})

test('跳过二进制 / 过大旧版本；历史存储失败不影响保存，写盘失败不产生历史', async () => {
  await withWorkspace(
    {
      'binary.dat': Buffer.from([0x61, 0x00, 0x62, 0x63]),
      'huge.txt': 'x'.repeat(HISTORY_MAX_SNAPSHOT_BYTES + 10),
      'ok.txt': 'before\n',
      'fail.txt': 'unchanged\n',
    },
    async ({ root }) => {
      const { service } = await makeService(root)
      const scope = scopeOf(root)

      await service.writeText(scope, 'binary.dat', 'now text\n', FORCE_WRITE)
      assert.deepEqual((await service.listHistory(scope, 'binary.dat')).entries, [], '二进制旧版本要跳过')
      await service.writeText(scope, 'huge.txt', 'small now\n', FORCE_WRITE)
      assert.deepEqual((await service.listHistory(scope, 'huge.txt')).entries, [], '超过单条上限的旧版本要跳过')

      // 写盘失败：writeText 的失败语义不变，也不能记下一条不存在的旧版本。
      const failing = await makeService(root, {
        writeError: Object.assign(new Error('disk full'), { code: 'EIO' }),
      })
      await expectCode(failing.service.writeText(scope, 'fail.txt', 'new\n', FORCE_WRITE), 'devtools-files/io', /写入失败/u)
      assert.deepEqual((await service.listHistory(scope, 'fail.txt')).entries, [])
      assert.equal(await readFile(join(root, 'fail.txt'), 'utf8'), 'unchanged\n')
    },
  )

  // IDE 数据目录不可用（local-history 被普通文件占住）：保存仍成功，历史列表给可读 IO 错误。
  await withWorkspace({ 'keep.txt': 'old\n' }, async ({ root, ide }) => {
    await writeFile(join(ide, 'local-history'), 'blocker')
    const { service } = await makeService(root)
    const scope = scopeOf(root)
    const written = await service.writeText(scope, 'keep.txt', 'new\n', FORCE_WRITE)
    assert.equal(written.operation, 'update')
    assert.equal(await readFile(join(root, 'keep.txt'), 'utf8'), 'new\n')
    await expectCode(service.listHistory(scope, 'keep.txt'), 'devtools-files/io', /读取本地历史失败/u)
  })
})

test('★ 存储裁剪：单文件条数、工作区总条数 / 总字节、超大与 NUL 跳过、去重、并发安全', async () => {
  await withWorkspace({}, async ({ base }) => {
    let clock = 1_000_000
    const store = new LocalHistoryStore({
      ideHome: () => join(base, 'store-ide'),
      now: () => (clock += 1000),
      maxEntriesPerFile: 3,
      maxSnapshotBytes: 128,
      maxWorkspaceBytes: 1_000_000,
      maxWorkspaceEntries: 100,
    })
    const loc = (path) => ({ workspaceKey: 'workspace-key', path })
    const input = (path, text) => ({
      ...loc(path),
      workspaceRoot: '/workspace/root',
      text,
      reason: 'save',
    })

    assert.equal(await store.record(input('a.txt', 'x'.repeat(129))), undefined, '超过单条上限跳过')
    assert.equal(await store.record(input('a.txt', 'a\u0000b')), undefined, 'NUL 跳过')
    assert.ok(await store.record(input('a.txt', 'first')))
    // 第二次相同内容去重返回 undefined。
    assert.equal(await store.record(input('a.txt', 'first')), undefined)
    assert.equal((await store.list(loc('a.txt'))).length, 1)

    const recorded = []
    for (let index = 0; index < 5; index += 1) {
      const entry = await store.record(input('a.txt', `version-${String(index)}`))
      if (entry !== undefined) recorded.push(entry)
    }
    const listed = await store.list(loc('a.txt'))
    assert.equal(listed.length, 3, '单文件最多保留 3 条')
    assert.deepEqual(
      await Promise.all(listed.map(async (entry) => (await store.read({ ...loc('a.txt'), historyId: entry.id })).content)),
      ['version-4', 'version-3', 'version-2'],
    )
    await assert.rejects(
      store.read({ ...loc('a.txt'), historyId: recorded[0].id }),
      (error) => error?.code === 'history-not-found' && /过期|不存在/u.test(error.message),
    )

    // 并发记录（不同路径）：都成功且没有临时文件残留。
    await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        store.record(input(`concurrent-${String(index)}.txt`, `body ${String(index)}`)),
      ),
    )
    for (let index = 0; index < 6; index += 1) {
      assert.equal((await store.list(loc(`concurrent-${String(index)}.txt`))).length, 1)
    }
    const files = await filesUnder(join(base, 'store-ide', 'local-history'))
    assert.deepEqual(
      files.filter((file) => file.includes('.tmp-')),
      [],
      '原子写不应残留临时文件',
    )

    // 工作区总条数上限：保留最近的 4 条（跨不同文件）。
    const countStore = new LocalHistoryStore({
      ideHome: () => join(base, 'count-ide'),
      now: () => (clock += 1000),
      maxEntriesPerFile: 10,
      maxSnapshotBytes: 128,
      maxWorkspaceBytes: 1_000_000,
      maxWorkspaceEntries: 4,
    })
    for (let index = 0; index < 6; index += 1) {
      await countStore.record(input(`f${String(index % 2)}.txt`, `count-${String(index)}`))
    }
    let remaining = 0
    for (const name of ['f0.txt', 'f1.txt']) {
      remaining += (await countStore.list(loc(name))).length
    }
    assert.equal(remaining, 4, '工作区总条数要按上限裁剪')

    // 工作区总字节上限：跨文件裁剪，磁盘总量不超过上限。
    const bytesIde = join(base, 'bytes-ide')
    const bytesStore = new LocalHistoryStore({
      ideHome: () => bytesIde,
      now: () => (clock += 1000),
      maxEntriesPerFile: 10,
      maxSnapshotBytes: 128,
      maxWorkspaceBytes: 800,
      maxWorkspaceEntries: 100,
    })
    for (let index = 0; index < 6; index += 1) {
      await bytesStore.record(input(`b${String(index % 2)}.txt`, `bytes-${String(index)}-${'z'.repeat(30)}`))
    }
    const byteFiles = await filesUnder(join(bytesIde, 'local-history'))
    let total = 0
    for (const file of byteFiles) total += (await stat(file)).size
    assert.ok(byteFiles.length > 0, '至少应保留最新一条')
    assert.ok(total <= 800, `工作区历史总量应 <= 800，实际 ${String(total)}`)
    const bytesList = [
      ...(await bytesStore.list(loc('b0.txt'))),
      ...(await bytesStore.list(loc('b1.txt'))),
    ]
    assert.ok(bytesList.some((entry) => entry.sha256 !== undefined))
  })
})

test('存储默认上限常量是合理且明确的值', () => {
  assert.equal(HISTORY_MAX_ENTRIES_PER_FILE, 30)
  assert.equal(HISTORY_MAX_SNAPSHOT_BYTES, 512 * 1024)
  assert.equal(HISTORY_MAX_WORKSPACE_BYTES, 20 * 1024 * 1024)
  assert.equal(HISTORY_MAX_WORKSPACE_ENTRIES, 400)
})
