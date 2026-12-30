/**
 * **启动失败的结构化展示文本**（run-failure-and-diagnostics 票 02；spec §4.5 / §4.8）。
 *
 * T1 的失败条只有一句宿主 `reason`；T2 起失败是结构化事实（phase / code / command
 * / exitCode / logTail / diagnostics / issue）。展示规则必须只有一处实现：
 *
 * - **标题**：`failure.phase` → `launch.phase.<phase>` 本地化（旧数据没有 failure
 *   时仍用通用 `launch.failed.title`，T1 行为不变）；
 * - **摘要**：核心闭集 code → `launch.code.<code>`；插件自定义 code（`compile-failed`）
 *   → `failure.message`（8 语字典不枚举所有语言的所有错误）；
 * - **控制台正文**：阶段标题 + 摘要 + 详情 message + 命令块（label/cwd/exitCode）
 *   + 日志尾 + 诊断 `path:line:col message`（与 Problems 的 1-based 展示一致）。
 *
 * 纯函数：不碰 React、不碰 DOM，`node:test` 直接打。
 *
 * 跑法：`npm test`（脚本先 tsc 到 `.scratch/client`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const text = await import('../../.scratch/client/client/launch-failure-text.js')

/** 假 `t`：把键原样吐出来（不用 8 语字典也能断言"用了哪条键"）。 */
const t = (key, params) => `zh:${key}`

/** 一条最小失败（prepare / 插件自定义码）。 */
function failureOf(overrides = {}) {
  return { phase: 'prepare', code: 'compile-failed', message: 'Compilation failed (1 error)', ...overrides }
}

// ───────────────────────── 标题 / 摘要 ─────────────────────────

test('★ 标题按 phase 本地化；旧数据（没有 failure）由调用方退回通用标题', () => {
  assert.equal(text.failureTitleKeyOf('prepare'), 'launch.phase.prepare')
  assert.equal(text.failureTitleKeyOf('configuration'), 'launch.phase.configuration')
  assert.equal(text.failureTitleOf(failureOf(), t), 'zh:launch.phase.prepare')
  assert.equal(text.failureTitleOf(failureOf({ phase: 'spawn' }), t), 'zh:launch.phase.spawn')
})

test('★ 摘要：核心闭集码本地化（launch.code.*），插件自定义码用 message', () => {
  // 核心码：忽略 message（本地化短句更适合失败条一行）。
  assert.equal(
    text.failureSummaryOf(failureOf({ code: 'prepare-failed', message: 'host english detail' }), t),
    'zh:launch.code.prepare-failed',
  )
  assert.equal(
    text.failureSummaryOf(failureOf({ phase: 'configuration', code: 'configuration-invalid' }), t),
    'zh:launch.code.configuration-invalid',
  )
  // 插件自定义码：字典没有它，必须显示 message（不能露技术码）。
  assert.equal(
    text.failureSummaryOf(failureOf({ code: 'compile-failed', message: 'Compilation failed (1 error)' }), t),
    'Compilation failed (1 error)',
  )
})

// ───────────────────────── 命令块 ─────────────────────────

test('★ 命令块：可复制文本优先 label；没有 label 用 argv 拼', () => {
  assert.equal(
    text.failureCommandTextOf({ label: './gradlew :classes', argv: ['./gradlew', ':classes'], cwd: '', exitCode: 1 }),
    './gradlew :classes',
  )
  assert.equal(text.failureCommandTextOf({ label: '  npm ci ', argv: ['npm', 'ci'], cwd: '' }), 'npm ci')
  assert.equal(text.failureCommandTextOf({ label: '', argv: ['python', '-m', 'pip', 'install'], cwd: '' }), 'python -m pip install')
})

test('★ 命令块标题行带 cwd / exitCode（只在有值时出现）', () => {
  const lines = text.failureConsoleLinesOf(
    failureOf({
      command: { label: './gradlew :classes', argv: ['./gradlew', ':classes'], cwd: 'server', exitCode: 1 },
    }),
    t,
  )
  assert.deepEqual(lines, [
    '[zh:launch.phase.prepare]',
    'Compilation failed (1 error)',
    'zh:launch.failed.commandLabel: ./gradlew :classes',
    'zh:launch.failed.cwd: server',
    'zh:launch.failed.exitCode: 1',
  ])
})

test('★ exitCode 为 null / 缺省时不出那一行（进程没起来没有退出码）', () => {
  const lines = text.failureConsoleLinesOf(
    failureOf({ command: { label: 'npm ci', argv: ['npm', 'ci'], cwd: '', exitCode: null } }),
    t,
  )
  assert.equal(lines.some((line) => line.includes('launch.failed.exitCode')), false)
  assert.equal(lines.some((line) => line.includes('launch.failed.cwd')), false, 'cwd 空串 = 工作区根，不画')
})

// ───────────────────────── 控制台正文 ─────────────────────────

test('★ 控制台正文：阶段标题 + 摘要 + 详情 + 日志尾 + 诊断（1-based 行号，可点）', () => {
  const failure = failureOf({
    message: 'javac 13: cannot find symbol',
    logTail: ['> Task :compileJava FAILED', '2 errors'],
    diagnostics: [
      { path: 'src/main/java/demo/DemoApplication.java', line: 12, character: 8, severity: 'error', message: 'cannot find symbol' },
    ],
  })
  const lines = text.failureConsoleLinesOf(failure, t)
  assert.deepEqual(lines, [
    '[zh:launch.phase.prepare]',
    'javac 13: cannot find symbol',
    '> Task :compileJava FAILED',
    '2 errors',
    'src/main/java/demo/DemoApplication.java:13:9 cannot find symbol',
  ])
})

test('★ 核心闭集码的详情仍是 message（banner 摘要与 console 详情各司其职）', () => {
  const lines = text.failureConsoleLinesOf(
    failureOf({ code: 'prepare-failed', message: 'host english detail' }),
    t,
  )
  assert.deepEqual(lines, ['[zh:launch.phase.prepare]', 'zh:launch.code.prepare-failed', 'host english detail'])
})

test('★ 没有可选字段时不产生空行（旧数据 / 最小失败只出两行）', () => {
  assert.deepEqual(text.failureConsoleLinesOf(failureOf(), t), [
    '[zh:launch.phase.prepare]',
    'Compilation failed (1 error)',
  ])
})

test('★ 失败对应的工具链缺口：优先 failure.issue，回退 T1 的旧字段', () => {
  const issue = { kind: 'jdk', code: 'toolchain.missing', fix: { kind: 'open-settings', section: 'toolchain' } }
  assert.deepEqual(text.failureIssueOf({ failure: failureOf({ issue }) }), issue)
  assert.deepEqual(text.failureIssueOf({ failure: failureOf(), issue }), issue, '旧字段一个版本内继续读')
  assert.equal(text.failureIssueOf({ failure: failureOf() }), undefined)
})

test('★ 诊断 → 可点击行：path:line:col（与 Problems 同一套 1-based 展示）', () => {
  assert.equal(
    text.diagnosticLineOf({ path: 'a/b/C.java', line: 0, character: 0, severity: 'error', message: 'bad' }),
    'a/b/C.java:1:1 bad',
  )
})
