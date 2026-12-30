/**
 * **RunFailure 契约**（run-failure-and-diagnostics 票 02；spec §4.2 / D2）。
 *
 * 这份测试钉住「启动失败的结构化事实」这一层的**形状与归一化语义**：
 *
 * 1. 阶段闭集与核心码闭集是**冻结清单**（顺序即 UI 兜底顺序，不得漂移）；
 * 2. `normalizeRunFailure()` 是 5 个接缝共用的**唯一**兜底出口：
 *    - 旧插件只给 `reason` → phase/code 由接缝的 fallback 补齐（不出现空 phase）；
 *    - 旧插件只给 `issue`（工具链缺口）→ 进 `failure.issue`，文案由客户端按 code 拼；
 *    - 结构化数据里的坏值（未知 phase / 空 code / 坏诊断条目）不能穿透到 UI；
 * 3. 插件自定义码（`compile-failed`）原样保留：核心不枚举它、不给本地化，
 *    UI 用 `message` 兜底（8 语字典只覆盖核心闭集）。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-shared test`（脚本先 tsc，再跑本文件）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const runFailure = await import('../lib/run-failure.js')

// ───────────────────────── 闭集（冻结清单） ─────────────────────────

test('★ 阶段闭集固定 6 个（configuration/toolchain/prepare/spawn/attach/runtime）', () => {
  assert.deepEqual(runFailure.RUN_FAILURE_PHASES, [
    'configuration',
    'toolchain',
    'prepare',
    'spawn',
    'attach',
    'runtime',
  ])
})

test('★ 核心码闭集固定 6 个，且每个阶段有唯一兜底码', () => {
  assert.deepEqual(runFailure.RUN_FAILURE_CORE_CODES, [
    'configuration-invalid',
    'toolchain-missing',
    'prepare-failed',
    'spawn-failed',
    'attach-failed',
    'runtime-exited',
  ])
  // 阶段 → 兜底码必须是一个**1:1** 映射（旧数据只有 reason 时按接缝阶段补码）。
  for (const phase of runFailure.RUN_FAILURE_PHASES) {
    assert.ok(
      runFailure.isRunFailureCoreCode(runFailure.runFailureCoreCodeOf(phase)),
      `${phase} 的兜底码不是核心闭集成员`,
    )
  }
  assert.equal(runFailure.runFailureCoreCodeOf('prepare'), 'prepare-failed')
  assert.equal(runFailure.runFailureCoreCodeOf('toolchain'), 'toolchain-missing')
  // 插件自定义码不是核心码（不参与 8 语文案）。
  assert.equal(runFailure.isRunFailureCoreCode('compile-failed'), false)
  assert.equal(runFailure.isRunFailureCoreCode('prepare-failed'), true)
})

// ───────────────────────── normalizeRunFailure：旧数据兜底 ─────────────────────────

/** 一个最小工具链缺口（与 shared/toolchain 的 `ToolchainIssue` 同形）。 */
const ISSUE = Object.freeze({
  kind: 'jdk',
  code: 'toolchain.missing',
  expected: '21',
  fix: { kind: 'open-settings', section: 'toolchain', target: 'jdk' },
})

test('★ 只有 reason 的旧插件失败：phase/code 用接缝 fallback 补齐，message 取 reason', () => {
  const failure = runFailure.normalizeRunFailure(
    { reason: 'Build failed: cannot find symbol' },
    { phase: 'prepare', code: 'prepare-failed' },
  )
  assert.equal(failure.phase, 'prepare')
  assert.equal(failure.code, 'prepare-failed')
  assert.equal(failure.message, 'Build failed: cannot find symbol')
  // 没有信息就不该凭空造可选字段（JSON 里不该出现 undefined 键）。
  assert.equal('command' in failure, false)
  assert.equal('logTail' in failure, false)
  assert.equal('diagnostics' in failure, false)
  assert.equal('issue' in failure, false)
})

test('★ 只有 issue 的旧插件失败：缺口进 failure.issue，message 退到稳定码（不空着）', () => {
  const failure = runFailure.normalizeRunFailure(
    { issue: ISSUE },
    { phase: 'toolchain', code: 'toolchain-missing' },
  )
  assert.equal(failure.phase, 'toolchain')
  assert.equal(failure.code, 'toolchain-missing')
  assert.deepEqual(failure.issue, ISSUE)
  // 宿主 reason 缺席时 message 不能是空串（UI / 日志 / AI 都读它）。
  assert.equal(failure.message, 'toolchain.missing')
})

test('★ 结构化 failure 原样透传（含插件自定义码），fallback 只在缺字段时生效', () => {
  const original = {
    phase: 'prepare',
    code: 'compile-failed',
    message: 'Compilation failed (2 errors)',
    command: {
      label: './gradlew :classes',
      argv: ['./gradlew', ':classes'],
      cwd: '',
      exitCode: 1,
    },
    logTail: ['> Task :compileJava FAILED', '2 errors'],
    diagnostics: [
      { path: 'src/main/java/demo/DemoApplication.java', line: 12, character: 8, severity: 'error', message: 'cannot find symbol' },
    ],
  }
  const failure = runFailure.normalizeRunFailure(
    { failure: original, reason: 'host reason must not override the structured message' },
    { phase: 'configuration', code: 'configuration-invalid' },
  )
  assert.deepEqual(failure, original)
})

test('★ 结构化 failure 的坏值被收口：未知 phase / 空码回退，空 message 回退到 reason', () => {
  const failure = runFailure.normalizeRunFailure(
    {
      failure: { phase: 'nonsense', code: '   ', message: '   ' },
      reason: 'the host said why',
    },
    { phase: 'spawn', code: 'spawn-failed' },
  )
  assert.equal(failure.phase, 'spawn', '未知 phase 不得穿透到 UI')
  assert.equal(failure.code, 'spawn-failed')
  assert.equal(failure.message, 'the host said why')

  // 结构化 failure 自己的 message 优先于 reason。
  const kept = runFailure.normalizeRunFailure(
    { failure: { phase: 'attach', code: 'attach-failed', message: 'JDWP connect refused' }, reason: 'ignored' },
    { phase: 'prepare', code: 'prepare-failed' },
  )
  assert.deepEqual(kept, { phase: 'attach', code: 'attach-failed', message: 'JDWP connect refused' })
})

test('★ 接缝 fallback 也带着结构化 failure 的 code 时保留插件 code（自定义码不被改写）', () => {
  const failure = runFailure.normalizeRunFailure(
    { failure: { phase: 'prepare', code: 'compile-failed', message: 'javac failed' } },
    { phase: 'prepare', code: 'prepare-failed' },
  )
  assert.equal(failure.code, 'compile-failed')
  assert.equal(failure.phase, 'prepare')
})

// ───────────────────────── normalizeRunFailure：不可信数据过滤 ─────────────────────────

test('★ command 归一：空 label 用 argv 兜底、非字符串 argv 被过滤、坏 exitCode 省略', () => {
  const shown = runFailure.normalizeRunFailure(
    {
      failure: {
        phase: 'prepare',
        code: 'compile-failed',
        message: 'failed',
        command: { label: '  ', argv: ['./gradlew', 42, ':classes'], cwd: 'app', exitCode: 2 },
      },
    },
    { phase: 'prepare', code: 'prepare-failed' },
  )
  assert.deepEqual(shown.command, { label: './gradlew :classes', argv: ['./gradlew', ':classes'], cwd: 'app', exitCode: 2 })

  const noLabelNoArgv = runFailure.normalizeRunFailure(
    {
      failure: {
        phase: 'prepare',
        code: 'compile-failed',
        message: 'failed',
        command: { label: '', argv: [], cwd: '' },
      },
    },
    { phase: 'prepare', code: 'prepare-failed' },
  )
  assert.equal('command' in noLabelNoArgv, false, '没有可展示命令时整块 command 省略（不画空块）')

  const badExit = runFailure.normalizeRunFailure(
    {
      failure: {
        phase: 'prepare',
        code: 'compile-failed',
        message: 'failed',
        command: { label: 'npm ci', argv: ['npm', 'ci'], cwd: '', exitCode: 'oops' },
      },
    },
    { phase: 'prepare', code: 'prepare-failed' },
  )
  assert.deepEqual(badExit.command, { label: 'npm ci', argv: ['npm', 'ci'], cwd: '' })
})

test('★ logTail / diagnostics 上限与坏条目过滤（插件数据不可信）', () => {
  const many = Array.from({ length: runFailure.RUN_FAILURE_LOG_TAIL_LIMIT + 20 }, (_, index) => `line ${String(index)}`)
  const failure = runFailure.normalizeRunFailure(
    {
      failure: {
        phase: 'prepare',
        code: 'compile-failed',
        message: 'failed',
        logTail: [...many, 7],
        diagnostics: [
          { path: 'src/a.java', line: 0, character: 4, severity: 'error', message: 'bad symbol' },
          { path: '', line: 0, character: 0, severity: 'error', message: 'no path' },
          { path: 'src/b.java', line: -1, character: 0, severity: 'error', message: 'bad line' },
          { path: 'src/c.java', line: 1, character: 0, severity: 'nope', message: 'bad severity' },
          { path: 'src/d.java', line: 2, character: 1, severity: 'warning', message: 'kept', source: 'javac' },
        ],
      },
    },
    { phase: 'prepare', code: 'prepare-failed' },
  )
  assert.equal(failure.logTail.length, runFailure.RUN_FAILURE_LOG_TAIL_LIMIT, '日志尾必须有上限（最后 N 行）')
  assert.equal(failure.logTail.at(-1), `line ${String(many.length - 1)}`, '截断保留尾部（最新的行）')
  assert.deepEqual(failure.diagnostics, [
    { path: 'src/a.java', line: 0, character: 4, severity: 'error', message: 'bad symbol' },
    { path: 'src/d.java', line: 2, character: 1, severity: 'warning', message: 'kept', source: 'javac' },
  ])
})

// ───────────────────────── 与「客户端本地化」的边界 ─────────────────────────

test('★ 核心闭集才对应 8 语文案键；自定义码只给日志/AI 看', () => {
  // UI 的契约：认不认识一个码，只看它是不是核心闭集成员。
  const keys = runFailure.RUN_FAILURE_CORE_CODES.map((code) => `launch.code.${code}`)
  assert.deepEqual(keys, [
    'launch.code.configuration-invalid',
    'launch.code.toolchain-missing',
    'launch.code.prepare-failed',
    'launch.code.spawn-failed',
    'launch.code.attach-failed',
    'launch.code.runtime-exited',
  ])
})
