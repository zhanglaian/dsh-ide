/**
 * **启动失败的结构化展示文本**（run-failure-and-diagnostics 票 02；spec §4.5 / §4.8）。
 *
 * T1 的失败只给一句宿主 `reason`；T2 起失败是结构化事实（phase / code / command
 * / exitCode / logTail / diagnostics / issue）。展示规则必须只有一处实现，否则四个
 * 窗口（运行 / 调试 / 构建 / 服务）迟早各说一套：
 *
 * - **标题**：`failure.phase` → `launch.phase.<phase>`（8 语本地化）。旧数据没有
 *   `failure` 时由调用方退回通用 `launch.failed.title` —— T1 行为不变；
 * - **摘要**：核心闭集 code → `launch.code.<code>`（短句，适合控制台一行）；
 *   插件自定义 code（`compile-failed`）→ `failure.message`。8 语字典只覆盖核心
 *   闭集，不逼所有语言插件枚举自己的所有错误；
 * - **控制台正文**：阶段标题 + 摘要 + 详情 `message` + 命令块（label/cwd/exitCode）
 *   + 日志尾 + 诊断 `path:line:col message`（与 Problems 的 1-based 展示一致，
 *   `logs.tsx` 的 `fileLinksIn` 会把它渲染成可点击跳转）。
 *
 * 纯函数（不碰 React / DOM），`node:test` 直接打。
 */
import { commandLabelOf } from '@zhangzhian/dsh-ide-shared/command-line'
import type { EditorDiagnostic } from '../domain/contracts.js'
import type { ToolchainIssue } from '@zhangzhian/dsh-ide-shared/toolchain'
import {
  isRunFailureCoreCode,
  type RunFailure,
  type RunFailureCommand,
  type RunFailureCoreCode,
  type RunFailurePhase,
} from '@zhangzhian/dsh-ide-shared/run-failure'
import type { RunsLocaleKey } from './locale/index.js'

/** 这个模块用到的翻译函数形状（与 locale 的 `t` 同构）。 */
export type Translate = (key: RunsLocaleKey, params?: Record<string, unknown>) => string

/** 阶段 → 标题键（`launch.phase.*` 由 T1 建好；这里只做类型安全映射）。 */
const PHASE_KEYS = {
  configuration: 'launch.phase.configuration',
  toolchain: 'launch.phase.toolchain',
  prepare: 'launch.phase.prepare',
  spawn: 'launch.phase.spawn',
  attach: 'launch.phase.attach',
  runtime: 'launch.phase.runtime',
} as const satisfies Readonly<Record<RunFailurePhase, RunsLocaleKey>>

/** 核心码 → 摘要键（只有核心闭集有 8 语文案）。 */
const CORE_CODE_KEYS = {
  'configuration-invalid': 'launch.code.configuration-invalid',
  'toolchain-missing': 'launch.code.toolchain-missing',
  'prepare-failed': 'launch.code.prepare-failed',
  'spawn-failed': 'launch.code.spawn-failed',
  'attach-failed': 'launch.code.attach-failed',
  'runtime-exited': 'launch.code.runtime-exited',
} as const satisfies Readonly<Record<RunFailureCoreCode, RunsLocaleKey>>

/**
 * 失败阶段的本地化标题键。
 * @param phase - 失败阶段。
 * @returns 字典键（`launch.phase.<phase>`）。
 */
export function failureTitleKeyOf(phase: RunFailurePhase): RunsLocaleKey {
  return PHASE_KEYS[phase]
}

/**
 * 失败阶段的本地化标题（"启动前任务失败"这类）。
 * @param failure - 失败事实。
 * @param t - 翻译函数。
 * @returns 标题。
 */
export function failureTitleOf(failure: RunFailure, t: Translate): string {
  return t(failureTitleKeyOf(failure.phase))
}

/**
 * 失败控制台里的一行摘要。
 *
 * 核心闭集码 → 本地化短句；插件自定义码 → `message`（核心不认识它，也不给它
 * 加字典键）。
 * @param failure - 失败事实。
 * @param t - 翻译函数。
 * @returns 摘要。
 */
export function failureSummaryOf(failure: RunFailure, t: Translate): string {
  if (isRunFailureCoreCode(failure.code)) return t(CORE_CODE_KEYS[failure.code])
  const message = failure.message.trim()
  // 归一化保证 message 非空；直接喂进来的测试 / 旧数据可能空 —— 退回阶段标题。
  return message === '' ? failureTitleOf(failure, t) : message
}

/**
 * 可复制的展示命令（优先插件给的 `label`，没有就用 argv 拼）。
 * @param command - 失败命令。
 * @returns 可复制文本。
 */
export function failureCommandTextOf(command: RunFailureCommand): string {
  const label = command.label.trim()
  if (label !== '') return label
  // 兜底与构建工具日志块 / 外部检查同一份展示规则（控制台文本 = 复制命令）。
  return commandLabelOf(command.argv).trim()
}

/**
 * 一条诊断的可点击行（`path:line:col message`；1-based，与 Problems 一致）。
 * @param diagnostic - 诊断。
 * @returns 一行文本。
 */
export function diagnosticLineOf(diagnostic: EditorDiagnostic): string {
  return `${diagnostic.path}:${String(diagnostic.line + 1)}:${String(diagnostic.character + 1)} ${diagnostic.message}`
}

/**
 * 失败对应的工具链缺口（T2 优先 `failure.issue`，旧字段 `issue` 留一个版本）。
 * @param input - 尝试 / 宿主返回体里的两个候选字段。
 * @returns 缺口；都没有时 undefined。
 */
export function failureIssueOf(input: {
  readonly failure?: RunFailure | undefined
  readonly issue?: ToolchainIssue | undefined
}): ToolchainIssue | undefined {
  return input.failure?.issue ?? input.issue
}

/**
 * 失败控制台正文（`ConsoleSlot` 的本地行；可滚动 / 复制）。
 *
 * 顺序即用户排障顺序：阶段 → 摘要 → 详情 → 命令（怎么复现）→ 日志（工具说了什么）
 * → 诊断（源码哪里错）。没有的字段不产生空行。
 *
 * @param failure - 失败事实。
 * @param t - 翻译函数。
 * @returns 逐行文本。
 */
export function failureConsoleLinesOf(failure: RunFailure, t: Translate): readonly string[] {
  const lines: string[] = [`[${failureTitleOf(failure, t)}]`]
  const summary = failureSummaryOf(failure, t)
  lines.push(summary)
  const message = failure.message.trim()
  if (message !== '' && message !== summary) lines.push(message)
  const command = failure.command
  if (command !== undefined) {
    lines.push(`${t('launch.failed.commandLabel')}: ${failureCommandTextOf(command)}`)
    const cwd = command.cwd.trim()
    if (cwd !== '') lines.push(`${t('launch.failed.cwd')}: ${cwd}`)
    if (command.exitCode !== undefined && command.exitCode !== null) {
      lines.push(`${t('launch.failed.exitCode')}: ${String(command.exitCode)}`)
    }
  }
  for (const line of failure.logTail ?? []) lines.push(line)
  for (const diagnostic of failure.diagnostics ?? []) lines.push(diagnosticLineOf(diagnostic))
  return lines
}
