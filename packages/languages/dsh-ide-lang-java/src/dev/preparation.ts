/**
 * **Java 的「启动前编译」**：判断要不要编译 + 通过**构建端口**编译。
 *
 * ## 为什么抽出来
 *
 * 以前 `loop.ts` 的 `start` 与 `startPlain` **各自**拼一遍「要不要编译 + 编译哪个
 * 模块」（两份判断）。Node 要加 `npm ci`、Python 要加 `pip install` 时只能再抄
 * 第三份 —— 所以核心有了 `RunContributor.preparations` 这个与语言无关的运行贡献
 * 契约。本文件是 Java 侧的唯一实现：核心的 `jvm-build` 准备项与 dev loop 复用
 * 同两个函数。
 *
 * ## 票 11：构建工具知识全部经端口
 *
 * 改前这里直接读构建文件（有没有构建体系 / reactor 模块清单）并调构建工具编译。
 * 现在：
 * - 「工作区有没有构建工具」= 端口在不在（`context.build`）；没有端口 = 没有可
 *   构建的东西，跳过编译（单文件直跑由 `java` 自己编译）；
 * - 「要不要编译」`needsBuildUnitCompile`：按端口给的输出目录 / 源根 / 资源目录
 *   与文件时间判定（ADR-0018 第 4 条）；
 * - 「怎么编译」`build.compile(unit)`；命令、`-pl` / `-f` 兜底、重试策略都在
 *   构建工具适配器里。
 *
 * ## 什么时候不编译
 *
 * 1. **没有主类**（`java Foo.java` 单文件直跑）：没有可定位的 boot class；
 * 2. **没有构建端口**（工作区没有构建工具认领）：没有可构建的东西；
 * 3. 主类 `.class` 存在且比源码 / 构建描述新（避免每次启动都等构建工具）。
 *
 * ## 票 06：准备项不再是占位
 *
 * 票 11 时核心还没把构建端口交给准备项（`RunPreparationInput` 只有 root / 模块 /
 * 主类 / 环境），所以 `jvm-build` 只能是 `needed:false` 占位，真正的编译只在 dev
 * loop 内部发生。票 06 给输入加了 `build`（窄端口 + 核心绑好的上下文）：
 * `jvmBuildPreparation()` 的 `needed` / `run` 现在直接复用本文件的
 * `jvmBuildNeeded` / `compileBeforeLaunch`，失败经 `compileRunFailureOf` 包装 ——
 * **与 dev / plain 两条启动路径同一份实现、同一个 `RunFailure` 形状**。
 * 旧宿主不注入端口时安静降级（`needed=false`、`run` 直接成功、不抛）。
 */
import type {
  RunPreparationInput,
  RunPreparationRegistration,
  RunPreparationResult,
} from '../contracts.js'
import { compileOutputTail } from '../contracts.js'
import type { CompileResult } from '../contracts.js'
import type { RunFailure } from '../contracts.js'
import type { JvmBuildInvocation } from './build-port.js'
import { needsBuildUnitCompile, resolveBuildUnit } from './plan.js'
import { parseJavacDiagnostics } from './javac-diagnostics.js'

/**
 * 准备项的稳定 id（核心日志 / 未来「启动前任务」列表用）。
 *
 * 全注册表唯一：重复注册会被 `RunContributionRegistry` 直接拒掉。
 */
export const JVM_BUILD_PREPARATION_ID = 'jvm-build'

/** 一次「启动前编译」需要的事实（core 的 `RunPreparationInput` 与 dev loop 都归一到它）。 */
export interface JvmBuildFacts {
  /** 工作区根（绝对）。 */
  readonly root: string
  /** 要编译的 boot 模块（工作区相对；根模块空串）。 */
  readonly module: string
  /** 主类全名；没有时说明这次启动没有可定位的 boot class（不编译）。 */
  readonly entryPoint: string | undefined
  /** 写宿主日志（排查"为什么编译/为什么没编译"）。 */
  readonly log: (level: 'info' | 'warn', message: string) => void
}

/**
 * 这次启动要不要先编译（**纯判断，不 spawn**）。
 *
 * 没有构建调用面（没有构建端口）时返回 false：没有构建工具的工作区没有可构建
 * 的东西，单文件直跑由 `java` 自己编译。
 * @param call - 构建调用面（端口 + 上下文 + 工具链）；缺省 = 没有构建工具。
 * @param facts - 启动事实。
 * @returns 需要编译时为 true。
 */
export async function jvmBuildNeeded(
  call: JvmBuildInvocation | undefined,
  facts: JvmBuildFacts,
): Promise<boolean> {
  if (call === undefined) return false
  return needsBuildUnitCompile(call, facts)
}

/**
 * 跑「启动前编译」（**唯一的编译实现**，核心准备项与 dev loop 共用）。
 *
 * 成功时 `initialLog` 是编译日志块，调用方原样交给宿主种进实例日志开头。
 *
 * ★ run-failure-and-diagnostics 票 03：失败时在这里顺手把 javac 输出解析成
 * `diagnostics`（语言专属解析只在本包；构建工具不解析编译器输出）。调用方再把它
 * 包进 `RunFailure`（{@link compileRunFailureOf}）交给核心 —— dev / plain 两条
 * 启动路径共用同一个结果对象，不各解析一遍。
 * @param call - 构建调用面。
 * @param facts - 启动事实。
 * @returns 构建工具契约的编译结果（失败时带诊断；`reason` 仍是可读原文）。
 */
export async function compileBeforeLaunch(call: JvmBuildInvocation, facts: JvmBuildFacts): Promise<CompileResult> {
  const unit = await resolveBuildUnit(call, facts.module)
  facts.log(
    'info',
    `compiling module=${facts.module === '' ? '(root)' : facts.module} main=${facts.entryPoint ?? '(none)'}`,
  )
  const built = await call.build.compile(call.context, unit)
  /*
   * 只解析**失败**的输出：成功的编译没有「编译错误」要进诊断管道（警告的归宿是
   * 编译日志块），而且大多数启动是成功的，不该每次都扫一遍完整构建日志。
   * 构建工具已经给了结构化诊断（未来适配器 / 别的语言路径）就尊重它，不覆盖。
   */
  if (built.ok || built.diagnostics !== undefined) return built
  const output = built.output ?? ''
  if (output.trim() === '') return built
  const diagnostics = parseJavacDiagnostics(output, facts.root)
  return diagnostics.length === 0 ? built : { ...built, diagnostics }
}

/**
 * 一次编译失败的输出尾部（`RunFailure.logTail` 的原料）。
 *
 * 诊断是**附加结构**，构建失败原文必须原样保留：截断沿用编译日志块的同一套界
 * （行数 / 字符双上限），既不丢关键行，也不让一条失败事实把整份构建日志搬进内存。
 * @param output - `CompileResult.output`（stdout + stderr）。
 * @returns 非空行组成的有限尾部；没有输出时为空数组。
 */
function compileFailureLogTailOf(output: string | undefined): readonly string[] {
  if (output === undefined || output.trim() === '') return []
  const tail = compileOutputTail(output)
  return tail === '' ? [] : tail.split('\n')
}

/**
 * 把失败的编译结果包成 {@link RunFailure}（**dev 与 plain 两条启动路径共用**）。
 *
 * - `phase: 'prepare'`：编译是启动前任务，不是进程失败；
 * - `code: 'compile-failed'`：插件自定义码（核心只透传，UI 用 `message` 兜底）；
 * - `command`：构建工具算出的可复制命令事实（没有就不伪造）；
 * - `logTail`：构建输出尾部（原文兜底）；
 * - `diagnostics`：javac 诊断（进 Problems / 编辑器，核心统一管道）。
 *
 * @param built - 失败的编译结果。
 * @returns 交给 `DevLoopStartResult.failure` / `RunPreparationResult.failure` 的结构。
 */
export function compileRunFailureOf(built: CompileResult): RunFailure {
  const diagnostics = built.diagnostics ?? []
  const errors = diagnostics.filter((diagnostic) => diagnostic.severity === 'error').length
  const message = errors > 0 ? `Compilation failed (${String(errors)} error${errors === 1 ? '' : 's'})` : 'Compilation failed'
  const logTail = compileFailureLogTailOf(built.output)
  return {
    phase: 'prepare',
    code: 'compile-failed',
    message,
    ...(built.command === undefined ? {} : { command: built.command }),
    ...(logTail.length === 0 ? {} : { logTail }),
    ...(diagnostics.length === 0 ? {} : { diagnostics }),
  }
}

/**
 * 失败原因（**用户可执行**）：先说「启动前构建失败、修编译错误再试」，再附
 * 诊断三件套（实际命令 / cwd / 选择方式）与输出尾部 —— 不允许只丢一句工具链原文。
 * @param built - 失败的编译结果。
 * @returns 给用户看的原因。
 */
function beforeLaunchFailureReason(built: CompileResult): string {
  const detail = built.reason ?? (built.output === undefined || built.output.trim() === '' ? 'the build failed' : built.output.trim())
  return `The project could not be compiled before launch. Fix the compile errors and run again — ${detail}`
}

/** 把 core 的输入投影成 Java 侧的事实。 */
function factsOf(input: RunPreparationInput): JvmBuildFacts {
  return {
    root: input.root,
    module: input.config.module,
    entryPoint: input.config.entryPoint,
    log: input.log,
  }
}

/**
 * 把 core 的输入投影成「只问构建端口」的调用面。
 *
 * `input.build` 由核心按工作区解析后注入（窄端口 + 已绑定上下文，见
 * `RunPreparationBuildCall`）；旧宿主 / 没有构建工具时字段缺席 —— 返回 undefined
 * 并让调用方按「没有可构建的东西」安静降级。
 * @param input - 准备项输入。
 * @returns 构建调用面；没有注入时为 undefined。
 */
function buildInvocationOf(input: RunPreparationInput): JvmBuildInvocation | undefined {
  const build = input.build
  if (build === undefined) return undefined
  return { build: build.port, context: build.context }
}

/**
 * 造「启动前编译」准备项（注册到 `RunContributor.preparations`）。
 *
 * ★ run-failure-and-diagnostics 票 06：核心按工作区解析构建工具，把窄端口 + 上下文
 * 放进 `RunPreparationInput.build` —— 关闭了票 11 留下的接缝。这里的 `needed` /
 * `run` 直接复用 `jvmBuildNeeded` / `compileBeforeLaunch`，与 dev loop 的
 * `start` / `startPlain` 是**同一份实现**；失败经 `compileRunFailureOf` 包装，
 * 与 `DevLoopStartResult.failure` 是**同一个** `RunFailure` 形状（UI 无需分支）。
 *
 * 没有构建端口（旧宿主 / 无构建工具的工作区）：`needed=false`；即使被直接调用
 * `run`，也只记一条宿主日志并成功返回 —— 旧宿主行为逐字节不变。
 *
 * 可达场景：`java-application` 配置勾选「兜底模式」后 via 变成构建工具执行策略
 * （spawn 分支）—— 核心的 spawn 准备通道按 `config.kind` 调到本准备项，先编译
 * 再跑构建工具的 run 目标。默认 `via: 'java'` 仍走 dev loop（loop 内部用同一个
 * `compileBeforeLaunch` 编译，深度统一留后续票）。
 * @returns 可注册的准备项。
 */
export function jvmBuildPreparation(): RunPreparationRegistration {
  return {
    id: JVM_BUILD_PREPARATION_ID,
    label: 'Build',
    runTypes: ['java-application'],
    needed: async (input: RunPreparationInput): Promise<boolean> => {
      const call = buildInvocationOf(input)
      if (call === undefined) {
        // 旧宿主 / 没有构建工具：没有可构建的东西（单文件直跑由 java 自己编译）。
        input.log('info', 'no build tool port from the host; skipping the before-launch build')
        return false
      }
      return jvmBuildNeeded(call, factsOf(input))
    },
    run: async (input: RunPreparationInput): Promise<RunPreparationResult> => {
      const call = buildInvocationOf(input)
      const facts = factsOf(input)
      if (call === undefined) {
        // 防御性：`needed=false` 时核心不会调用 `run`；旧宿主直接调用也要安静降级。
        facts.log('info', 'no build tool port from the host; skipping the before-launch build')
        return { ok: true }
      }
      const built = await compileBeforeLaunch(call, facts)
      if (!built.ok) {
        return {
          ok: false,
          reason: beforeLaunchFailureReason(built),
          ...(built.initialLog === undefined || built.initialLog === '' ? {} : { initialLog: built.initialLog }),
          // ★ 票 02 / 06：与 dev / plain 启动路径同一个包装 —— 阶段 / 命令 / 日志尾 /
          //   诊断（进 Problems 与编辑器）都走同一个 RunFailure 事实。
          failure: compileRunFailureOf(built),
        }
      }
      return {
        ok: true,
        ...(built.initialLog === undefined || built.initialLog === '' ? {} : { initialLog: built.initialLog }),
        ms: built.ms,
      }
    },
  }
}
