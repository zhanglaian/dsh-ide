/**
 * **启动失败（Run Failure）的结构化契约**（run-failure-and-diagnostics 票 02；spec §4.2 / D2 / D3）。
 *
 * ## 为什么需要它
 *
 * 启动失败过去只有一句 `reason: string`（5 个接缝各带一句英文 / 甚至把整段
 * argv + cwd + 日志塞进同一句）。用户看到的是「启动失败」+ 一段看不懂的英文，
 * 编辑器 / Problems 也拿不到编译错误 —— 因为**数据形状不够**，不是 UI 不够努力。
 *
 * 本模块把「哪一步失败、稳定码、命令、退出码、诊断、日志尾、工具链缺口」定成
 * 一份纯数据契约。它只在**内存**里流转（`launchRun` 返回体 → 客户端启动尝试），
 * 不落盘、不进 `RunRecord`（ADR-0010 的「实例 = 进程组」不变）。
 *
 * ## 加法式兼容（D2）
 *
 * 社区语言插件不必同步升级：所有接缝都是 `failure?: RunFailure`，旧插件继续返回
 * `reason`（和可选的 `issue`）。5 个接缝共用 {@link normalizeRunFailure} 这一个
 * 归一化出口，phase / code 由**知道接缝语义的调用方**给 fallback —— 于是旧插件
 * 也能得到「正确的窗口 + 可读文本 + 不空的 phase」。
 *
 * ## 核心码 vs 插件自定义码
 *
 * {@link RUN_FAILURE_CORE_CODES} 是**核心闭集**：核心产生的失败只用这 6 个码，
 * 8 语文案按码本地化（`launch.code.<code>`）。插件可以给自定义码（`compile-failed`）
 * 描述更具体的失败 —— 核心只透传，**不**给它们加字典键；UI 一律用 `message`
 * 兜底。这样加一门语言 / 一种构建工具不必逼 8 份字典枚举所有错误。
 *
 * ## 纯契约的边界
 *
 * 本模块只做纯数据变换：相对路径 import（`./language.js` / `./toolchain.js` 的
 * 类型）、没有 I/O、没有进程、没有 cordis。宿主、客户端半、纯函数测试与未来
 * 远程客户端 import 同一份。
 */
import { commandLabelOf } from './command-line.js'
import { normalizeEditorDiagnostic, type EditorDiagnostic } from './diagnostics.js'
import type { ToolchainIssue } from './toolchain.js'

// ─────────────────────────── 阶段（固定 6 个） ───────────────────────────

/**
 * 启动失败的阶段（spec §4.2；顺序即 UI 兜底顺序 / 文档顺序，**不得漂移**）。
 *
 * - `configuration`：配置非法（所有语言；`buildLaunch` 校验、能力闸门都在这一步）；
 * - `toolchain`：缺解释器 / 工具链（复用 {@link ToolchainIssue}）；
 * - `prepare`：启动前任务（`BeforeRunTask`：编译 / `npm ci` / `pip install` …）；
 * - `spawn`：进程起不来（核心 spawn 失败）；
 * - `attach`：调试附加失败（所有可调试运行时）；
 * - `runtime`：进程非零退出（核心；v1 只作未来预留，`RunRecord.failure` 不改）。
 */
export const RUN_FAILURE_PHASES = [
  'configuration',
  'toolchain',
  'prepare',
  'spawn',
  'attach',
  'runtime',
] as const

/** 一个启动失败阶段。 */
export type RunFailurePhase = (typeof RUN_FAILURE_PHASES)[number]

/**
 * 判定一个字符串是不是合法阶段（来自旧插件 / 线上的值不可信）。
 * @param value - 待判定值。
 * @returns 是阶段时为 true。
 */
export function isRunFailurePhase(value: unknown): value is RunFailurePhase {
  return typeof value === 'string' && (RUN_FAILURE_PHASES as readonly string[]).includes(value)
}

// ─────────────────────────── 核心码（固定 6 个） ───────────────────────────

/**
 * 核心失败码闭集（spec §4.2；**冻结清单**）。
 *
 * 只有这 6 个码进 8 语文案（`launch.code.<code>`）；插件自定义码不进 —— 见
 * 文件头「核心码 vs 插件自定义码」。新核心失败类别要新增码时走 ADR 修订，不在
 * 插件或 UI 里私造。
 */
export const RUN_FAILURE_CORE_CODES = [
  'configuration-invalid',
  'toolchain-missing',
  'prepare-failed',
  'spawn-failed',
  'attach-failed',
  'runtime-exited',
] as const

/** 一个核心失败码。 */
export type RunFailureCoreCode = (typeof RUN_FAILURE_CORE_CODES)[number]

/**
 * 判定一个字符串是不是核心失败码。
 * @param value - 待判定值。
 * @returns 是核心码时为 true。
 */
export function isRunFailureCoreCode(value: string): value is RunFailureCoreCode {
  return (RUN_FAILURE_CORE_CODES as readonly string[]).includes(value)
}

/** 阶段 → 兜底核心码（1:1；旧数据只有 `reason` 时按接缝阶段补码）。 */
const CORE_CODE_BY_PHASE: Readonly<Record<RunFailurePhase, RunFailureCoreCode>> = Object.freeze({
  configuration: 'configuration-invalid',
  toolchain: 'toolchain-missing',
  prepare: 'prepare-failed',
  spawn: 'spawn-failed',
  attach: 'attach-failed',
  runtime: 'runtime-exited',
})

/**
 * 某个阶段的兜底核心码。
 * @param phase - 失败阶段。
 * @returns 对应的核心码。
 */
export function runFailureCoreCodeOf(phase: RunFailurePhase): RunFailureCoreCode {
  return CORE_CODE_BY_PHASE[phase]
}

// ─────────────────────────── 结构 ───────────────────────────

/**
 * 一次失败执行的命令（可复制展示用；插件给，核心只透传）。
 *
 * 为什么 `label` 与 `argv` 都留：`label` 是给人看 / 复制的**展示形式**
 * （`./gradlew :classes` 这类不带 wrapper 缓存绝对路径的形状），`argv` 是事实
 * （AI / 未来的「重新执行」按钮用）。两者由插件保证一致，核心不重新拼命令。
 */
export interface RunFailureCommand {
  /** 可复制的展示命令（如 `./gradlew :classes` / `npm ci` / `pip install`）。 */
  readonly label: string
  /** 真实 argv（不含 shell 包装）。 */
  readonly argv: readonly string[]
  /** 执行目录（插件给的展示形式；空串 = 工作区根）。 */
  readonly cwd: string
  /** 退出码；`null` = 进程没起来 / 没有退出码（可省略）。 */
  readonly exitCode?: number | null
}

/**
 * 一次启动失败的可观测事实（spec §4.2；客户端 / AI / 未来远程客户端同一份）。
 *
 * 只存在于 `launchRun` 的返回体与客户端启动尝试的内存里，**不落盘**（无 schema
 * 迁移）。`reason: string` 在所有接缝上永久保留：它是社区语言包不升级也能用的兜底。
 */
export interface RunFailure {
  /** 失败发生在哪一步。 */
  readonly phase: RunFailurePhase
  /**
   * 稳定码。
   *
   * - **核心闭集**（{@link RUN_FAILURE_CORE_CODES}）：8 语文案按码本地化；
   * - **插件自定义码**（如 `compile-failed`）：只给日志 / AI / 测试看，不参与 UI
   *   本地化 —— UI 一律用 {@link RunFailure.message}。
   */
  readonly code: string
  /** 插件给的一句话（细节原文放 `logTail`；核心不认识具体语言，只透传）。 */
  readonly message: string
  /** 失败那次执行的命令（可复制命令块）。 */
  readonly command?: RunFailureCommand
  /**
   * 有限日志尾（核心截断 / 脱敏；控制台「完整日志」区）。
   *
   * 上限 {@link RUN_FAILURE_LOG_TAIL_LIMIT} 行，保留**尾部**（最新的行）。
   */
  readonly logTail?: readonly string[]
  /**
   * ★ 与 LSP / tsc **同一个 DTO**：直接进 Problems 与编辑器。
   *
   * 语言插件只填数据（javac / tsc 解析结果），核心诊断管道负责合并去重与展示。
   */
  readonly diagnostics?: readonly EditorDiagnostic[]
  /** 工具链缺口（复用 {@link ToolchainIssue}；客户端给「打开环境设置」）。 */
  readonly issue?: ToolchainIssue
}

// ─────────────────────────── 归一化（5 个接缝共用） ───────────────────────────

/** 日志尾最多保留的行数（spec §4.2「有限日志尾」）。 */
export const RUN_FAILURE_LOG_TAIL_LIMIT = 200

/** 失败携带的诊断上限（与外部诊断 provider 的 2000 条同一口径）。 */
export const RUN_FAILURE_DIAGNOSTICS_LIMIT = 2000

/** 接缝上能拿到的旧数据形状（`failure` 是新增字段，`reason` / `issue` 是旧字段）。 */
export interface RunFailureInput {
  /** 新插件 / 新代码给的结构化失败。 */
  readonly failure?: RunFailure | undefined
  /** 旧插件 / 旧记录给的一句话原因。 */
  readonly reason?: string | undefined
  /** 旧插件 / 当前宿主给的结构化工具链缺口。 */
  readonly issue?: ToolchainIssue | undefined
}

/** 接缝的兜底事实（调用方**知道**自己处在哪个阶段）。 */
export interface RunFailureFallback {
  /** 没有结构化 phase 时用的阶段。 */
  readonly phase: RunFailurePhase
  /** 没有结构化 code 时用的码（空串回退到该阶段的核心码）。 */
  readonly code: string
}

/**
 * 归一化一条 `RunFailureCommand`（插件数据不可信）。
 *
 * 空 `label` 用 `argv` 拼一个可复制形式（旧 / 简化插件只给了 argv）；两者都空
 * 就整块省略（UI 不画空命令块）。
 *
 * @param value - 插件给的命令。
 * @returns 合法命令；没有可展示命令时 undefined。
 */
function normalizeCommand(value: unknown): RunFailureCommand | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const rawArgv = record['argv']
  const argv = Array.isArray(rawArgv) ? rawArgv.filter((item): item is string => typeof item === 'string') : []
  const rawLabel = record['label']
  const label = typeof rawLabel === 'string' ? rawLabel.trim() : ''
  // 兜底展示与构建工具 / 外部检查共用同一个 helper（引号与截断口径一致）。
  const display = label !== '' ? label : commandLabelOf(argv).trim()
  if (display === '') return undefined
  const rawCwd = record['cwd']
  const cwd = typeof rawCwd === 'string' ? rawCwd : ''
  const rawExit = record['exitCode']
  const exitCode =
    typeof rawExit === 'number' && Number.isInteger(rawExit) ? rawExit : rawExit === null ? null : undefined
  return {
    label: display,
    argv,
    cwd,
    ...(exitCode === undefined ? {} : { exitCode }),
  }
}

/** 工具链缺口码闭集（与 `shared/toolchain` 的 `ToolchainIssueCode` 同步）。 */
const TOOLCHAIN_ISSUE_CODES: ReadonlySet<string> = new Set([
  'toolchain.missing',
  'toolchain.pathInvalid',
  'toolchain.versionMismatch',
])

/**
 * 归一化一个工具链缺口（插件 / 旧宿主给的值不可信）。
 *
 * `fix` 是客户端「打开环境设置」的唯一入口；形状不完整时整块丢弃（宁可不给按钮，
 * 也不让「点一下没反应」）。
 *
 * @param value - 候选缺口。
 * @returns 合法缺口；不完整时 undefined。
 */
function normalizeIssue(value: unknown): ToolchainIssue | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const kind = typeof record['kind'] === 'string' ? record['kind'].trim() : ''
  const code = record['code']
  if (kind === '' || typeof code !== 'string' || !TOOLCHAIN_ISSUE_CODES.has(code)) return undefined
  const fixRaw = record['fix']
  if (typeof fixRaw !== 'object' || fixRaw === null) return undefined
  const fix = fixRaw as Record<string, unknown>
  if (fix['kind'] !== 'open-settings') return undefined
  const section = typeof fix['section'] === 'string' ? fix['section'].trim() : ''
  if (section === '') return undefined
  const target = typeof fix['target'] === 'string' && fix['target'].trim() !== '' ? (fix['target'] as string) : undefined
  const expected = typeof record['expected'] === 'string' && record['expected'] !== '' ? (record['expected'] as string) : undefined
  const found = typeof record['found'] === 'string' && record['found'] !== '' ? (record['found'] as string) : undefined
  return {
    kind,
    code: code as ToolchainIssue['code'],
    ...(expected === undefined ? {} : { expected }),
    ...(found === undefined ? {} : { found }),
    fix: {
      kind: 'open-settings',
      section,
      ...(target === undefined ? {} : { target }),
    },
  }
}

/**
 * 把任意旧数据 / 插件数据归一成 {@link RunFailure}（**5 个接缝共用的唯一出口**）。
 *
 * 语义：
 * 1. 有结构化 `failure` 时以它为准（插件自定义码 / 诊断 / 命令原样保留）；
 * 2. 缺字段时按调用方给的 `fallback` 补 phase / code —— 旧插件只有 `reason` 也能
 *    得到「不空 phase」的失败事实；
 * 3. `reason` 是 message 的兜底；`issue` 是工具链缺口的兜底（结构化为
 *    `failure.issue`，旧字段继续留在接缝上给旧客户端）；
 * 4. 插件数据里的坏值（未知 phase、空码、坏命令、坏诊断）在这里收口，**不**穿透
 *    到 UI / Problems / AI。
 *
 * @param input - 接缝上的原始数据（新结构 + 旧字符串兜底）。
 * @param fallback - 调用方知道接缝语义时给的事实（`ready` / `prepare` / `toolchain`…）。
 * @returns 保证 phase 合法、code / message 非空的失败事实。
 */
export function normalizeRunFailure(input: RunFailureInput, fallback: RunFailureFallback): RunFailure {
  const structured = (input.failure === undefined || input.failure === null ? undefined : input.failure) as
    | (Partial<RunFailure> & { readonly [key: string]: unknown })
    | undefined
  const phase = isRunFailurePhase(structured?.phase) ? structured.phase : fallback.phase
  const fallbackCode = fallback.code.trim() === '' ? runFailureCoreCodeOf(fallback.phase) : fallback.code.trim()
  const rawCode = typeof structured?.code === 'string' ? structured.code.trim() : ''
  const code = rawCode !== '' ? rawCode : fallbackCode

  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  const rawMessage = typeof structured?.message === 'string' ? structured.message.trim() : ''
  const issue = normalizeIssue(structured?.issue) ?? normalizeIssue(input.issue)
  /*
   * message 的兜底顺序：插件原文 → 宿主旧 `reason` → issue 的稳定码 → 核心码。
   * 后两级是「技术兜底」：保证 UI / AI 永远拿到非空字符串，且一眼能看出缺了人话。
   */
  const message =
    rawMessage !== '' ? rawMessage : reason !== '' ? reason : issue !== undefined ? issue.code : code

  const rawLogTail = structured?.logTail
  const logTail = Array.isArray(rawLogTail)
    ? rawLogTail
        .filter((line): line is string => typeof line === 'string')
        .slice(-RUN_FAILURE_LOG_TAIL_LIMIT)
    : undefined

  const rawDiagnostics = structured?.diagnostics
  const diagnostics = Array.isArray(rawDiagnostics)
    ? rawDiagnostics
        // 票 08：校验 / 路径归一收进 shared（与外部检查 provider 同一个口径）。
        .map((item) => normalizeEditorDiagnostic(item))
        .filter((item): item is EditorDiagnostic => item !== undefined)
        .slice(0, RUN_FAILURE_DIAGNOSTICS_LIMIT)
    : undefined

  const command = normalizeCommand(structured?.command)

  return {
    phase,
    code,
    message,
    ...(command === undefined ? {} : { command }),
    ...(logTail === undefined || logTail.length === 0 ? {} : { logTail }),
    ...(diagnostics === undefined || diagnostics.length === 0 ? {} : { diagnostics }),
    ...(issue === undefined ? {} : { issue }),
  }
}
