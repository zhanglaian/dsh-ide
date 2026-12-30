// **本地历史** 的客户端纯函数 + SSR 回归。
//
// 被测代码是 `tsc` 编译到 `.scratch/client/` 的产物：
//   · `computeLineDiff`：替换 / 新增 / 删除 / 上下文 / 截断 / 行号；
//   · 时间 / 字节格式化与错误码 → 本地化文案映射；
//   · `LocalHistoryView` 的 SSR：空态、加载、错误、列表、差异、只读预览、
//     恢复确认、恢复中 / 成功 / 失败；
//   · 客户端 API 把 listHistory / readHistory / restoreHistory 正确转发给 Remote；
//   · 八套 locale 都有新增文案；FileViewer 工具栏与恢复后刷新接线。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { register } from 'node:module'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// SSR 只依赖 primitives 的导出名存在：桩掉图标模块（否则会拉起平台依赖图）。
register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function resolve(specifier, context, nextResolve) {\n' +
        "  if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {\n" +
        "    return { url: 'data:text/javascript,' + encodeURIComponent('export const IconClockOutlineMedium = () => null; export const IconCloseOutlineMedium = () => null'), shortCircuit: true }\n" +
        '  }\n' +
        '  return nextResolve(specifier, context)\n' +
        '}\n',
    ),
)

const helper = await import('../../.scratch/client/client/view/local-history.js')
const dialog = await import('../../.scratch/client/client/view/LocalHistoryDialog.js')
const api = await import('../../.scratch/client/client/api.js')
const remote = await import('../../.scratch/client/client/remote.js')
const locale = await import('../../.scratch/client/client/locale/index.js')

// 测试里装一个最小的 locale 运行时：把 `{param}` 模板插值走通（真实浏览器里由宿主做）。
locale.installLocale({
  bind() {
    return (key, params) => {
      const template = locale.zh[key] ?? key
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/gu, (_match, name) => String(params[name] ?? ''))
    }
  },
})

const readSource = (relative) =>
  readFileSync(new URL(`../../src/client/${relative}`, import.meta.url), 'utf8')

// ─────────────────────────── 纯函数：行级差异 ───────────────────────────

test('computeLineDiff：相同内容为空差异', () => {
  const diff = helper.computeLineDiff('a\nb\n', 'a\nb\n')
  assert.deepEqual(diff, { rows: [], added: 0, removed: 0, truncated: false, totalRows: 0 })
  assert.deepEqual(helper.computeLineDiff('', ''), {
    rows: [],
    added: 0,
    removed: 0,
    truncated: false,
    totalRows: 0,
  })
})

test('computeLineDiff：替换一行 → 删除 + 新增，行号与符号侧正确', () => {
  const diff = helper.computeLineDiff('a\nold\nc\n', 'a\nnew\nc\n')
  assert.equal(diff.added, 1)
  assert.equal(diff.removed, 1)
  assert.equal(diff.truncated, false)
  assert.deepEqual(
    diff.rows.map((row) => [row.kind, row.text]),
    [
      ['same', 'a'],
      ['removed', 'old'],
      ['added', 'new'],
      ['same', 'c'],
    ],
  )
  assert.deepEqual(
    diff.rows.map((row) => [row.oldLine, row.newLine]),
    [
      [1, 1],
      [2, undefined],
      [undefined, 2],
      [3, 3],
    ],
  )
})

test('computeLineDiff：新增 / 删除多行、末尾换行与 CRLF 归一', () => {
  const inserted = helper.computeLineDiff('a\nb\n', 'a\nx\ny\nb\n')
  assert.equal(inserted.added, 2)
  assert.equal(inserted.removed, 0)
  assert.deepEqual(
    inserted.rows.filter((row) => row.kind === 'added').map((row) => [row.text, row.newLine]),
    [
      ['x', 2],
      ['y', 3],
    ],
  )
  const deleted = helper.computeLineDiff('a\nx\ny\nb\n', 'a\nb\n')
  assert.equal(deleted.removed, 2)
  assert.equal(deleted.added, 0)
  // 末尾是否带换行不额外制造空行；CRLF 与 LF 视为同一份文本。
  assert.deepEqual(helper.computeLineDiff('a\r\nb\r\n', 'a\nb').rows, [])
  assert.deepEqual(helper.computeLineDiff('a\n', 'a').rows, [])
})

test('computeLineDiff：context 折叠成 gap，maxRows 截断并保留完整计数', () => {
  const before = ['1', '2', '3', '4', '5', '6', '7', '8', '9'].join('\n')
  const after = ['one', '2', '3', '4', '5', '6', '7', '8', 'nine'].join('\n')
  const diff = helper.computeLineDiff(before, after, { context: 1 })
  assert.equal(diff.added, 2)
  assert.equal(diff.removed, 2)
  assert.ok(diff.rows.some((row) => row.kind === 'gap'), '两处改动之间的上下文应折叠为 gap')
  assert.deepEqual(
    diff.rows.filter((row) => row.kind !== 'same' && row.kind !== 'gap').map((row) => [row.kind, row.text]),
    [
      ['removed', '1'],
      ['added', 'one'],
      ['removed', '9'],
      ['added', 'nine'],
    ],
  )
  assert.equal(diff.rows[0].kind, 'removed', '第一处改动靠近开头，不需要前导 gap')
  const limited = helper.computeLineDiff(before, after, { context: 1, maxRows: 3 })
  assert.equal(limited.truncated, true)
  assert.equal(limited.rows.length, 3)
  assert.ok(limited.totalRows > 3)
  assert.equal(limited.added, 2, '截断不影响完整差异计数')
  assert.equal(limited.removed, 2)
})

test('computeLineDiff：超大差异退化为整段删除 + 整段新增（不爆内存）', () => {
  const before = Array.from({ length: 1200 }, (_, index) => `old-${String(index)}`).join('\n')
  const after = Array.from({ length: 1200 }, (_, index) => `new-${String(index)}`).join('\n')
  const diff = helper.computeLineDiff(before, after, { context: 0 })
  assert.equal(diff.added, 1200)
  assert.equal(diff.removed, 1200)
  assert.ok(diff.rows.length > 0)
})

test('格式化与错误文案：时间、字节、历史错误码', () => {
  const formatted = helper.formatHistoryTime('2026-01-02T03:04:05.000Z', 'en-US', 'UTC')
  assert.match(formatted, /2026/u)
  assert.match(formatted, /03:04:05/u)
  assert.equal(helper.formatHistoryTime('not-a-date'), 'not-a-date')
  assert.equal(helper.formatHistoryBytes(0), '0 B')
  assert.equal(helper.formatHistoryBytes(1536), '1.5 KiB')
  assert.equal(helper.formatHistoryBytes(2 * 1024 * 1024), '2.0 MiB')
  assert.equal(helper.historyReasonLabel('save'), locale.zh['history.entry.reason.save'])
  assert.equal(helper.historyReasonLabel('before-restore'), locale.zh['history.entry.reason.restore'])

  const expired = new api.FilesApiError('devtools-files/history-not-found', 'gone')
  assert.equal(helper.historyLoadError(expired), locale.zh['history.error.expired'])
  assert.equal(helper.historyRestoreError(expired), locale.zh['history.error.expired'])
  const corrupt = new api.FilesApiError('devtools-files/history-corrupt', 'bad hash')
  assert.equal(helper.historyLoadError(corrupt), locale.zh['history.error.corrupt'])
  assert.equal(helper.historyRestoreError(corrupt), locale.zh['history.error.corrupt'])
  const unavailable = new api.FilesApiError('devtools-files/not-mounted', 'not mounted')
  assert.equal(helper.historyLoadError(unavailable), locale.zh['history.error.unavailable'])
  const other = new api.FilesApiError('devtools-files/io', 'disk full')
  assert.equal(helper.historyLoadError(other), '读取本地历史失败：disk full')
  assert.equal(helper.historyRestoreError(other), '恢复历史版本失败：disk full')
  assert.equal(helper.historyRestoreError(new Error('boom')), '恢复历史版本失败：boom')
})

// ─────────────────────────── SSR：LocalHistoryView ───────────────────────────

const ENTRY_A = {
  id: '20261226T100000000Z-aaaaaaaa',
  path: 'src/说明.txt',
  recordedAt: '2026-12-26T10:00:00.000Z',
  bytes: 9,
  sha256: 'a'.repeat(64),
  reason: 'save',
  workspaceRoot: '/tmp/workspace',
}
const ENTRY_B = {
  ...ENTRY_A,
  id: '20261226T090000000Z-bbbbbbbb',
  recordedAt: '2026-12-26T09:00:00.000Z',
  bytes: 1280,
  sha256: 'b'.repeat(64),
  reason: 'before-restore',
}
const SNAPSHOT = {
  ...ENTRY_A,
  content: 'first\nold line\nlast\n',
}

function viewProps(overrides = {}) {
  return {
    path: 'src/说明.txt',
    currentText: 'first\nnew line\nlast\n',
    entries: [ENTRY_A, ENTRY_B],
    listStatus: 'ready',
    listError: undefined,
    selectedId: ENTRY_A.id,
    snapshot: SNAPSHOT,
    snapshotStatus: 'ready',
    snapshotError: undefined,
    detailTab: 'diff',
    confirming: false,
    restoring: false,
    restoreError: undefined,
    restored: false,
    titleId: 'history-title',
    onClose() {},
    onRetryList() {},
    onSelect() {},
    onDetailTab() {},
    onRetrySnapshot() {},
    onRequestRestore() {},
    onConfirmRestore() {},
    onCancelRestore() {},
    ...overrides,
  }
}

const renderView = (overrides = {}) =>
  renderToStaticMarkup(createElement(dialog.LocalHistoryView, viewProps(overrides)))

test('SSR：无历史时是安静空态（无列表、无恢复按钮、无报错）', () => {
  const html = renderView({ entries: [], selectedId: undefined, snapshot: undefined, snapshotStatus: 'idle' })
  assert.match(html, /data-files-history-state="empty"/u)
  assert.match(html, /这个文件还没有本地历史版本/u)
  assert.match(html, /保存修改后，旧版本会保留在这里/u)
  assert.doesNotMatch(html, /data-history-id=/u)
  assert.doesNotMatch(html, /data-history-restore/u)
  assert.doesNotMatch(html, /role="alert"/u)
  assert.match(html, /role="dialog"/u)
  assert.match(html, /aria-modal="true"/u)
})

test('SSR：加载中与列表 / 快照错误态都有可读文案和重试入口', () => {
  const loading = renderView({ listStatus: 'loading' })
  assert.match(loading, /data-files-history-state="loading"/u)
  assert.match(loading, /正在读取本地历史/u)
  const listError = renderView({ listStatus: 'error', listError: '读取本地历史失败：disk full' })
  assert.match(listError, /role="alert"/u)
  assert.match(listError, /读取本地历史失败：disk full/u)
  assert.match(listError, /重试/u)

  const snapshotError = renderView({
    snapshot: undefined,
    snapshotStatus: 'error',
    snapshotError: '该历史快照已损坏或缺少内容文件，无法读取或恢复。',
  })
  assert.match(snapshotError, /data-files-history-detail="error"/u)
  assert.match(snapshotError, /该历史快照已损坏或缺少内容文件/u)
  assert.match(snapshotError, /重试/u)
})

test('SSR：列表展示时间与摘要，差异默认视图带 +/- 行与计数', () => {
  const html = renderView()
  assert.match(html, /data-history-id="20261226T100000000Z-aaaaaaaa"/u)
  assert.match(html, /data-history-id="20261226T090000000Z-bbbbbbbb"/u)
  assert.match(html, /aria-selected="true"/u)
  assert.match(html, /9 B/u)
  assert.match(html, /aaaaaaaa/u)
  assert.match(html, /1\.3 KiB/u)
  assert.match(html, /bbbbbbbb/u)
  assert.match(html, /保存前备份/u)
  assert.match(html, /恢复前备份/u)
  assert.match(html, /当前内容相比历史版本：\+1 行新增，-1 行删除/u)
  assert.match(html, /data-history-diff-kind="removed"/u)
  assert.match(html, /data-history-diff-kind="added"/u)
  assert.match(html, /old line/u)
  assert.match(html, /new line/u)
  assert.match(html, /data-history-restore/u)
  assert.match(html, /与当前比较/u)
  assert.match(html, /快照内容/u)
})

test('SSR：只读快照预览、无差异空态、空快照提示与 HTML 转义', () => {
  const contentTab = renderView({ detailTab: 'content' })
  assert.match(contentTab, /class="dsh-files-history-preview"/u)
  assert.match(contentTab, /历史快照（只读）/u)
  assert.match(contentTab, /old line/u)
  assert.doesNotMatch(contentTab, /data-history-diff-kind=/u)

  const same = renderView({ currentText: SNAPSHOT.content })
  assert.match(same, /data-files-history-diff-empty/u)
  assert.match(same, /与当前内容相同，没有差异/u)
  assert.doesNotMatch(same, /data-history-diff-kind=/u)

  const emptySnapshot = renderView({
    detailTab: 'content',
    snapshot: { ...SNAPSHOT, content: '', bytes: 0 },
  })
  assert.match(emptySnapshot, /（空文件）/u)

  const escaped = renderView({
    currentText: '<script>alert(1)</script>',
    snapshot: { ...SNAPSHOT, content: '<b>old</b>\n' },
  })
  assert.doesNotMatch(escaped, /<script>alert/u)
  assert.match(escaped, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/u)
  assert.doesNotMatch(escaped, /<b>old<\/b>/u)
})

test('SSR：恢复前确认、恢复中禁用、恢复成功 / 失败提示', () => {
  const confirming = renderView({ confirming: true })
  assert.match(confirming, /role="alertdialog"/u)
  assert.match(confirming, /确认恢复此历史版本/u)
  assert.match(confirming, /当前文件会被这个历史版本覆盖/u)
  assert.match(confirming, /data-history-confirm-restore/u)
  assert.match(confirming, /data-history-cancel-restore/u)
  assert.match(confirming, /data-history-restore=""[^>]*disabled/u)

  const restoring = renderView({ confirming: true, restoring: true })
  assert.match(restoring, /正在恢复/u)
  assert.match(restoring, /data-history-confirm-restore=""[^>]*disabled/u)
  assert.match(restoring, /disabled=""[^>]*data-history-close/u)

  const failed = renderView({ restoreError: '该历史版本已过期或已被清理，无法读取。' })
  assert.match(failed, /role="alert"/u)
  assert.match(failed, /该历史版本已过期或已被清理/u)
  const done = renderView({ restored: true })
  assert.match(done, /role="status"/u)
  assert.match(done, /已恢复该历史版本/u)
})

test('SSR：未选中 / 读快照中显示占位与加载', () => {
  const idle = renderView({ selectedId: undefined, snapshot: undefined, snapshotStatus: 'idle' })
  assert.match(idle, /data-files-history-detail="placeholder"/u)
  const loading = renderView({ snapshot: undefined, snapshotStatus: 'loading' })
  assert.match(loading, /data-files-history-detail="loading"/u)
  assert.match(loading, /正在读取快照/u)
})

// ─────────────────────────── 客户端 API 转发 ───────────────────────────

test('客户端 API：listHistory / readHistory / restoreHistory 原样转发并解包', async () => {
  const calls = []
  remote.installFilesClient({
    async listHistory(sessionId, path) {
      calls.push(['list', sessionId, path])
      return { ok: true, value: { path, entries: [ENTRY_A] } }
    },
    async readHistory(sessionId, path, historyId) {
      calls.push(['read', sessionId, path, historyId])
      return { ok: true, value: SNAPSHOT }
    },
    async restoreHistory(sessionId, path, historyId) {
      calls.push(['restore', sessionId, path, historyId])
      return { ok: true, value: { version: 'v9', operation: 'update', bytes: 20, eol: 'lf', snapshotId: historyId } }
    },
  })
  try {
    assert.equal((await api.listHistory('sess-1', 'src/说明.txt')).entries.length, 1)
    assert.equal((await api.readHistory('sess-1', 'src/说明.txt', ENTRY_A.id)).content, SNAPSHOT.content)
    const restored = await api.restoreHistory('sess-1', 'src/说明.txt', ENTRY_A.id)
    assert.equal(restored.version, 'v9')
    assert.equal(restored.snapshotId, ENTRY_A.id)
    assert.deepEqual(calls, [
      ['list', 'sess-1', 'src/说明.txt'],
      ['read', 'sess-1', 'src/说明.txt', ENTRY_A.id],
      ['restore', 'sess-1', 'src/说明.txt', ENTRY_A.id],
    ])

    remote.installFilesClient({
      async listHistory() {
        return {
          ok: false,
          error: { code: 'devtools-files/history-corrupt', message: '历史快照已损坏：x' },
        }
      },
    })
    await assert.rejects(api.listHistory('sess-1', 'a.txt'), (error) => {
      assert.equal(error instanceof api.FilesApiError, true)
      assert.equal(error.code, 'devtools-files/history-corrupt')
      return true
    })
    remote.uninstallFilesClient()
    await assert.rejects(api.listHistory('sess-1', 'a.txt'), (error) => error.code === 'devtools-files/not-mounted')
  } finally {
    remote.uninstallFilesClient()
  }
})

// ─────────────────────────── 接线与多语言 ───────────────────────────

test('★ FileViewer：工具栏入口在 actionButtons 区，恢复后经 actions.reload 刷新', () => {
  const viewer = readSource('view/FileViewer.tsx')
  assert.match(viewer, /IconClockOutlineMedium/u)
  assert.match(viewer, /t\('editor\.localHistory'\)/u)
  const actionButtons = viewer.slice(viewer.indexOf('const actionButtons = ('), viewer.indexOf('const actionsHost ='))
  assert.match(actionButtons, /t\('editor\.localHistory'\)/u, '本地历史入口必须和「重构」在同一个 actionButtons 区')
  assert.match(actionButtons, /setHistoryOpen\(true\)/u)
  assert.match(actionButtons, /<IconClockOutlineMedium/u)
  assert.match(viewer, /<LocalHistoryDialog/u)
  assert.match(viewer, /onRestored=\{actions\.reload\}/u, '恢复后要经正常读链路重新载入编辑器')
  assert.match(viewer, /currentText=\{state\.text\}/u, '差异要对比当前编辑器文本')
  assert.match(viewer, /historyAvailable/u)
})

test('八套 locale 都有本地历史文案且非空', () => {
  const keys = [
    'editor.localHistory',
    'history.title',
    'history.empty',
    'history.diff.summary',
    'history.restore.confirmTitle',
    'history.error.expired',
    'history.error.corrupt',
    'history.error.load',
  ]
  const dictionaries = [['zh', locale.zh], ['en', locale.en], ...locale.EXTRA_LOCALES]
  for (const [language, dictionary] of dictionaries) {
    for (const key of keys) {
      assert.equal(typeof dictionary[key], 'string', `${language} 缺 ${key}`)
      assert.ok(dictionary[key].length > 0, `${language} 的 ${key} 为空`)
    }
  }
  assert.deepEqual(Object.keys(locale.en).sort(), Object.keys(locale.zh).sort())
})
