/**
 * **启动失败诊断 overlay**（run-failure-and-diagnostics 票 02；spec §4.6 / D3）。
 *
 * 语言插件在 `RunFailure.diagnostics` 里带回编译诊断（javac / tsc / …），宿主把
 * 「最近一次启动失败携带的诊断」放进内存态 overlay，并在
 * `languageServiceDiagnostics` 里按 **LSP → 失败 overlay** 的顺序合并
 * （精确去重，同文件/位置/严重级/归一化消息只留第一条）。
 *
 * 这份测试钉住 overlay 的**生命周期**与**合并顺序**：
 * - 新失败覆盖、成功清空、无诊断的失败也清空（不能拿旧 Diagnostic 冒充新状态）；
 * - 不同工作区互不影响；
 * - LSP 优先于 overlay；
 * - LSP 不可用时 overlay 照常返回（Problems 在没有语言服务时也看得见）。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-runs test`
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const overlayModule = await import('../lib/diagnostics/failure-overlay.js')

const ROOT = '/work/app'

/**
 * 一条诊断（默认 error）。
 * @param overrides - 覆盖字段。
 * @returns 诊断。
 */
function diagnostic(overrides = {}) {
  return {
    path: 'src/main/java/demo/DemoApplication.java',
    line: 12,
    character: 8,
    severity: 'error',
    message: 'cannot find symbol',
    source: 'javac',
    ...overrides,
  }
}

/**
 * 造一条 RunFailure（只关心 diagnostics；其余字段给最小合法值）。
 * @param overrides - 覆盖字段。
 * @returns 失败事实。
 */
function failureOf(overrides = {}) {
  return { phase: 'prepare', code: 'compile-failed', message: 'Compilation failed', ...overrides }
}

// ─────────────────────────── 生命周期 ───────────────────────────

test('★ 记录 / 读取：按工作区保存最近一次失败携带的诊断 + 时间戳', () => {
  const overlay = new overlayModule.FailureDiagnosticsOverlay()
  const first = [diagnostic()]
  overlay.record(ROOT, failureOf({ diagnostics: first }), 100)
  assert.deepEqual(overlay.diagnostics(ROOT), first)
  assert.deepEqual(overlay.snapshot(ROOT), { diagnostics: first, at: 100 })
  // 没记录过的工作区是空数组（不是 undefined）。
  assert.deepEqual(overlay.diagnostics('/other'), [])
  assert.equal(overlay.snapshot('/other'), undefined)
})

test('★ 新失败覆盖旧诊断；新失败不带诊断时清空（不能拿旧诊断冒充新状态）', () => {
  const overlay = new overlayModule.FailureDiagnosticsOverlay()
  overlay.record(ROOT, failureOf({ diagnostics: [diagnostic()] }), 1)
  const second = [diagnostic({ message: 'different error' })]
  overlay.record(ROOT, failureOf({ diagnostics: second }), 2)
  assert.deepEqual(overlay.diagnostics(ROOT), second)

  // spec §4.6：只保留最近一次失败尝试的诊断 —— 新失败没有诊断 → 清空。
  overlay.record(ROOT, failureOf(), 3)
  assert.deepEqual(overlay.diagnostics(ROOT), [])
  assert.equal(overlay.snapshot(ROOT), undefined)
})

test('★ 成功清空 / 显式 clear / dispose；不同工作区互不影响', () => {
  const overlay = new overlayModule.FailureDiagnosticsOverlay()
  overlay.record(ROOT, failureOf({ diagnostics: [diagnostic()] }), 1)
  overlay.record('/work/other', failureOf({ diagnostics: [diagnostic({ path: 'src/Other.java' })] }), 2)
  assert.equal(overlay.diagnostics(ROOT).length, 1)
  assert.equal(overlay.diagnostics('/work/other').length, 1)

  overlay.clear(ROOT)
  assert.deepEqual(overlay.diagnostics(ROOT), [])
  assert.equal(overlay.diagnostics('/work/other').length, 1, '清一个工作区不影响别的')

  overlay.dispose()
  assert.deepEqual(overlay.diagnostics('/work/other'), [])
})

// ─────────────────────────── 合并顺序 / 去重 ───────────────────────────

test('★★ 合并顺序 LSP → 失败 overlay（同一条只留前面那个）', () => {
  const lsp = diagnostic({ source: 'jdtls' })
  const overlay = [diagnostic()] // 同一条（同文件/位置/严重级/消息）→ 被 LSP 吞掉
  const overlayUnique = [diagnostic({ line: 20, message: 'overlay only' })]
  const merged = overlayModule.mergeFailureDiagnostics(
    { ok: true, value: [lsp], total: 1 },
    [...overlay, ...overlayUnique],
  )
  assert.equal(merged.ok, true)
  assert.deepEqual(
    merged.value.map((item) => `${item.path}:${String(item.line)}:${item.source ?? ''}`),
    [
      'src/main/java/demo/DemoApplication.java:12:jdtls',
      'src/main/java/demo/DemoApplication.java:20:javac',
    ],
    '顺序必须是 LSP → overlay',
  )
  // total 随追加条数增加（与既有口径一致）。
  assert.equal(merged.total, 3)
  // 不改输入。
  assert.equal(lsp.source, 'jdtls')
})

test('★ LSP 不可用（ok:false）：overlay 照常返回，Problems 不依赖语言服务', () => {
  const overlay = [diagnostic()]
  const merged = overlayModule.mergeFailureDiagnostics(
    { ok: false, failure: { code: 'not-installed', message: 'no language service' } },
    overlay,
  )
  assert.equal(merged.ok, true)
  assert.deepEqual(merged.value.map((item) => item.message), ['cannot find symbol'])
})

test('★ 两路都空：原样返回（保留 not-installed 等可读失败，不把失败改成空成功）', () => {
  const outcome = { ok: false, failure: { code: 'not-installed', message: 'no language service' } }
  assert.deepEqual(overlayModule.mergeFailureDiagnostics(outcome, []), outcome)

  const empty = { ok: true, value: [], truncated: false, total: 0, note: 'navigation-only' }
  assert.deepEqual(overlayModule.mergeFailureDiagnostics(empty, []), empty)
})

test('★ 只有 overlay 时也保留 LSP 侧元数据（truncated/total 口径）', () => {
  const merged = overlayModule.mergeFailureDiagnostics(
    { ok: true, value: [], total: 0, truncated: true },
    [diagnostic()],
  )
  assert.equal(merged.truncated, true)
  assert.equal(merged.total, 1)
})
