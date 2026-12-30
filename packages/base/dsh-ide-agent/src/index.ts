/**
 * `@zhangzhian/dsh-ide-agent` — dsh-ide 的 Agent 入口（**纯宿主包**，没有客户端半）。
 *
 * 只做两件事：
 * 1. 注册全局 `/ide` 人类命令：直接调用 `devtoolsLanguageAgent`（诊断 / 语言服务）、
 *    `devtoolsBuildAgent`（构建 / 编译）与 `runs`（测试发现 / 运行 / 取消）服务，
 *    返回 UI 文本，不创建模型消息；服务缺失时返回可读错误；
 * 2. 注册内嵌 Skill `ide-workflow`：告诉模型何时、按什么顺序使用 IDE 语言工具与命令。
 *
 * 服务与命令都放在 `ctx.inject([...])` 子作用域里：宿主未装配 `commands` / `skills`
 * 时本包照常加载，只是对应能力不出现；不把根入口绑到会抖动的服务实例上。
 *
 * @module @zhangzhian/dsh-ide-agent
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-skill'
import { readTestService, runIdeCommand } from './command.js'
import {
  IDE_COMMAND_DESCRIPTION,
  IDE_COMMAND_HINT,
  IDE_COMMAND_NAME,
} from './parse.js'
import { IDE_SKILL_CONTENT, IDE_SKILL_DESCRIPTION, IDE_SKILL_NAME } from './skill.js'
import { registerIdeContext } from './context.js'
import { IdeTestRunStore } from './test-runs.js'
import type { IdeAgentLike, IdeServiceReader } from './types.js'

/** Cordis 插件名（= 包名短名）。 */
export const name = 'dsh-ide-agent'

/** 根上不声明依赖；`commands` / `skills` 走动态 `inject`，缺失时静默降级。 */
export const inject: string[] = []

/**
 * 挂载 host 半（Cordis 插件入口）。
 * @param ctx - host 根上下文。
 */
export function apply(ctx: Context): void {
  ctx.inject(['commands'], (scope) => {
    const testRuns = new IdeTestRunStore()
    scope.commands.register({
      name: IDE_COMMAND_NAME,
      description: IDE_COMMAND_DESCRIPTION,
      input: { hint: IDE_COMMAND_HINT },
      handler: ({ agent, rawInput, signal }) =>
        runIdeCommand({
          rawInput,
          agent: agent as unknown as IdeAgentLike,
          signal,
          ctx: scope as unknown as IdeServiceReader,
          testRuns,
        }),
    })
    attachCleanup(scope, () => {
      testRuns.dispose(readTestService(scope as unknown as IdeServiceReader))
    })
  })
  ctx.inject(['skills'], (scope) => {
    scope.skills.register({
      name: IDE_SKILL_NAME,
      description: IDE_SKILL_DESCRIPTION,
      source: 'runtime',
      provider: 'dsh-ide-agent',
      content: IDE_SKILL_CONTENT,
    })
  })
  ctx.inject(['systemPrompt'], (scope) => {
    registerIdeContext(scope)
  })
}

/**
 * 把清理函数挂到 Cordis scope 的 effect 上（作用域销毁时调用）。
 * 没有 effect 的测试替身 / 已销毁 scope 安静跳过。
 * @param scope - 注入作用域。
 * @param cleanup - 幂等清理函数。
 */
function attachCleanup(scope: Context, cleanup: () => void): void {
  const effect = (scope as unknown as { effect?: (fn: () => () => void, label?: string) => unknown })
    .effect
  if (typeof effect !== 'function') return
  try {
    effect.call(scope, () => cleanup, 'dsh-ide-agent: test run handles')
  } catch {
    // 特殊 mock / 已销毁 scope：不因清理挂载失败影响命令注册。
  }
}

export {
  IDE_COMMAND_DESCRIPTION,
  IDE_COMMAND_HINT,
  IDE_COMMAND_NAME,
  IDE_LOG_LINES_DEFAULT,
  IDE_LOG_LINES_MAX,
  parseIdeCommand,
  tokenizeIdeInput,
} from './parse.js'
export type { IdeParsedCommand, IdeParseResult } from './parse.js'
export {
  IDE_MAX_LOG_LINE_CHARS,
  IDE_MAX_MESSAGE_CHARS,
  IDE_MAX_PROBLEMS_SHOWN,
  IDE_MAX_SERVERS_SHOWN,
  IDE_MAX_BUILD_UNITS_SHOWN,
  IDE_MAX_BUILD_WARNINGS_SHOWN,
  IDE_MAX_CLASSPATH_ENTRIES_SHOWN,
  IDE_MAX_CLASSPATH_SYSTEM_ENTRIES_SHOWN,
  IDE_MAX_CLASSPATH_ENTRY_CHARS,
  IDE_MAX_BUILD_DIAGNOSTICS_SHOWN,
  IDE_MAX_BUILD_OUTPUT_CHARS,
  IDE_MAX_BUILD_OUTPUT_LINES,
  IDE_MAX_BUILD_INITIAL_LOG_CHARS,
  IDE_MAX_BUILD_INITIAL_LOG_LINES,
  IDE_MAX_BUILD_COMMAND_ARGS,
  IDE_MAX_TEST_PROVIDERS_SHOWN,
  IDE_MAX_TEST_NODES_PER_PROVIDER,
  IDE_MAX_TEST_DEPTH,
  IDE_MAX_TEST_ISSUES_SHOWN,
  IDE_MAX_TEST_FAILURE_OUTPUT_LINES,
  IDE_MAX_TEST_OUTPUT_LINES,
  IDE_MAX_COMMAND_OUTPUT_CHARS,
  clipText,
  diagnosticDisplayPath,
  formatBuildCancel,
  formatBuildClasspath,
  formatBuildCompileStart,
  formatBuildModules,
  formatBuildStatus,
  formatDiagnostics,
  formatServerActionFailure,
  formatServerActionSuccess,
  formatServerLogs,
  formatServerStatus,
  formatTestCancel,
  formatTestDiscovery,
  formatTestResult,
  formatTestRunStart,
  joinCappedLines,
} from './format.js'
export {
  IDE_BUILD_SERVICE_MISSING_MESSAGE,
  IDE_BUILD_SERVICE_NAME,
  IDE_HELP_TEXT,
  IDE_SERVICE_MISSING_MESSAGE,
  IDE_SERVICE_NAME,
  IDE_TEST_SERVICE_MISSING_MESSAGE,
  IDE_TEST_SERVICE_NAME,
  IDE_TEST_SESSION_MISSING_MESSAGE,
  runIdeCommand,
} from './command.js'
export {
  IDE_MAX_TEST_FAILURE_CODE_CHARS,
  IDE_MAX_TEST_FAILURE_OUTPUT_CHARS,
  IDE_MAX_TEST_FAILURES_SHOWN,
  IDE_MAX_TEST_ID_CHARS,
  IDE_MAX_TEST_MESSAGE_CHARS,
  IDE_MAX_TEST_OUTPUT_TAIL_CHARS,
  IDE_MAX_TEST_RECORDS_PER_SESSION,
  IdeTestRunStore,
} from './test-runs.js'
export type { IdeTestRunStoreOptions } from './test-runs.js'
export { resolveSessionRoot, sessionIdOf } from './session.js'
export type { IdeSessionScope } from './session.js'
export { IDE_SKILL_CONTENT, IDE_SKILL_DESCRIPTION, IDE_SKILL_NAME } from './skill.js'
export {
  IDE_CONTEXT_NAME,
  IDE_CONTEXT_ORDER,
  IDE_CONTEXT_MAX_CHARS,
  IDE_CONTEXT_REFRESH_TTL_MS,
  IDE_CONTEXT_FAILURE_TTL_MS,
  IDE_CONTEXT_MAX_ENTRIES,
  createIdeContextFacts,
  formatIdeContext,
  registerIdeContext,
} from './context.js'
export type { IdeBuildSummary, IdeContextFacts, IdeContextFactsOptions, IdeContextFactsValue } from './context.js'
export type {
  IdeAgentLike,
  IdeBuildAgentApi,
  IdeBuildClasspathInput,
  IdeBuildClasspathResult,
  IdeBuildCompileCancelResult,
  IdeBuildCompileCommand,
  IdeBuildCompileInput,
  IdeBuildCompileResultView,
  IdeBuildCompileStartResult,
  IdeBuildCompileStatus,
  IdeBuildCompileStatusResult,
  IdeBuildFailure,
  IdeBuildHandleInput,
  IdeBuildModulesInput,
  IdeBuildModulesResult,
  IdeBuildUnit,
  IdeBuildUnitRef,
  IdeBuildWarning,
  IdeCommandOutcome,
  IdeCommandRequest,
  IdeDiagnostic,
  IdeDiagnosticCounts,
  IdeDiagnosticSeverity,
  IdeDiagnosticsInput,
  IdeDiagnosticsResult,
  IdeFailure,
  IdeLanguageAgentApi,
  IdeListServersResult,
  IdePosition,
  IdeRange,
  IdeServerAction,
  IdeServerActionInput,
  IdeServerActionResult,
  IdeServerLogsResult,
  IdeServerStatus,
  IdeServiceReader,
  IdeTestCancelResult,
  IdeTestCancelValue,
  IdeTestCounts,
  IdeTestDiscoverInput,
  IdeTestDiscoveryView,
  IdeTestFailure,
  IdeTestFailureSummary,
  IdeTestIssueView,
  IdeTestItemView,
  IdeTestProviderView,
  IdeTestResultEntry,
  IdeTestRunInput,
  IdeTestRunOutcome,
  IdeTestRunResult,
  IdeTestRunStartValue,
  IdeTestRunStatus,
  IdeTestRunStoreLike,
  IdeTestRunValue,
  IdeTestService,
  IdeWorkspaceScope,
} from './types.js'
