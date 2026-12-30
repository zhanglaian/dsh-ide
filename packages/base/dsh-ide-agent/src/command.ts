/**
 * `/ide` 命令处理器：解析子命令 → 调用对应 Host 服务 → 返回文本结果。
 *
 * 约定：
 * - 直接调用 Host 服务（与各领域 Agent 工具同源），**不产生模型消息**；
 * - 服务通过 `ctx.get(...)` 惰性获取：语言 `devtoolsLanguageAgent`、构建
 *   `devtoolsBuildAgent`、测试 `runs`；缺失时返回可读错误，不抛；
 * - 会话根优先 `workingDirectory.ensure(agent, signal)`，回退 `session.header.cwd`；
 * - 所有输出英文、有界；错误带下一步提示。
 */
import { workspaceRelativeOf } from '@zhangzhian/dsh-ide-shared/path-link'
import { workspaceFileScopeOf } from '@zhangzhian/dsh-ide-shared/workspace-scope'
import {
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
} from './format.js'
import { parseIdeCommand } from './parse.js'
import { resolveSessionRoot } from './session.js'
import { IdeTestRunStore } from './test-runs.js'
import type { IdeParsedCommand } from './parse.js'
import type {
  IdeBuildAgentApi,
  IdeCommandOutcome,
  IdeCommandRequest,
  IdeLanguageAgentApi,
  IdeServiceReader,
  IdeTestRunStoreLike,
  IdeTestService,
  IdeWorkspaceScope,
} from './types.js'

/** `dsh-ide-languages` 暴露的语言公共 Host 服务名。 */
export const IDE_SERVICE_NAME = 'devtoolsLanguageAgent'

/** `dsh-ide-languages` 暴露的构建公共 Host 服务名。 */
export const IDE_BUILD_SERVICE_NAME = 'devtoolsBuildAgent'

/** `dsh-ide-runs` 暴露的测试服务名。 */
export const IDE_TEST_SERVICE_NAME = 'runs'

/** 语言服务缺失时的可读错误。 */
export const IDE_SERVICE_MISSING_MESSAGE =
  'The IDE language service is unavailable. Install or enable @zhangzhian/dsh-ide-languages (included in @zhangzhian/dsh-ide), then retry /ide.'

/** 构建服务缺失时的可读错误。 */
export const IDE_BUILD_SERVICE_MISSING_MESSAGE =
  'The IDE build service is unavailable. Install or enable @zhangzhian/dsh-ide-languages (included in @zhangzhian/dsh-ide), then retry /ide build.'

/** 测试服务缺失时的可读错误。 */
export const IDE_TEST_SERVICE_MISSING_MESSAGE =
  'The IDE test service is unavailable. Install or enable @zhangzhian/dsh-ide-runs (included in @zhangzhian/dsh-ide), then retry /ide test.'

/** 测试句柄需要会话 id 时的可读错误。 */
export const IDE_TEST_SESSION_MISSING_MESSAGE =
  'Test-run handles need a session id so they can be isolated per session, but the current agent session has none. Retry /ide test from a normal session.'

/** `/ide` 的帮助文本。 */
export const IDE_HELP_TEXT = [
  '/ide — inspect IDE diagnostics, language servers, builds, and tests (no model message is created).',
  '',
  'Usage:',
  '  /ide status                                         Show the workspace root and language-server status',
  '  /ide problems [path]                                Show diagnostics for the workspace, a directory, or a file',
  '  /ide lsp status                                     Show language-server status',
  '  /ide lsp logs <providerId> [lines]                  Show the last log lines (default 40, max 200)',
  '  /ide lsp restart <providerId>                       Restart a language server in this workspace',
  '  /ide lsp stop <providerId>                          Stop a language server in this workspace',
  '  /ide build [modules [path]]                         Show build provider, units, and warnings (path marks its unit)',
  '  /ide build classpath [--unit <unit> | --path <path>]   Show a unit\'s classpath',
  '  /ide build compile [--unit <unit> | --path <path>]     Start an async compile and print its buildId',
  '  /ide build status <buildId>                         Show compile status and bounded result',
  '  /ide build cancel <buildId>                         Request cancellation of a running compile',
  '  /ide test list [path] [languageId]                  Discover tests (or use --path <path> / --language <languageId>)',
  '  /ide test run <providerId> [items...]               Start tests asynchronously; items are space/comma-separated item ids',
  '                                                      (omit items to run the whole provider)',
  '  /ide test result <runId>                            Show test-run status and bounded failures/output',
  '  /ide test cancel <runId>                            Cancel an in-flight test run',
  '  /ide help                                           Show this help',
  '',
  'Paths must be workspace-relative. Build and test commands return handles: poll status/result and cancel by handle.',
  'Output is bounded and returned only to the UI.',
].join('\n')

type IdeLanguageCommand = Extract<
  IdeParsedCommand,
  { kind: 'status' | 'problems' | 'lsp-status' | 'lsp-logs' | 'lsp-restart' | 'lsp-stop' }
>
type IdeBuildCommand = Extract<
  IdeParsedCommand,
  { kind: 'build-modules' | 'build-classpath' | 'build-compile' | 'build-status' | 'build-cancel' }
>
type IdeTestCommand = Extract<
  IdeParsedCommand,
  { kind: 'test-list' | 'test-run' | 'test-result' | 'test-cancel' }
>

/** 直接调用 `runIdeCommand()`（未传 `testRuns`）时的进程级有界默认存储。 */
const defaultTestRunStore = new IdeTestRunStore()

/**
 * 执行一条 `/ide` 命令（不抛错，总是返回 success/error 文本）。
 * @param request - 原始输入、Agent、取消信号、服务读取面与可选测试运行记录。
 * @returns 命令结果。
 */
export async function runIdeCommand(request: IdeCommandRequest): Promise<IdeCommandOutcome> {
  try {
    return await executeIdeCommand(request)
  } catch (error) {
    return failure(`The /ide command failed: ${messageOf(error)}`)
  }
}

/**
 * 内部执行流程。
 * @param request - 命令请求。
 * @returns 命令结果。
 */
async function executeIdeCommand(request: IdeCommandRequest): Promise<IdeCommandOutcome> {
  const parsed = parseIdeCommand(request.rawInput)
  if (!parsed.ok) return failure(parsed.message)
  const command = parsed.command
  if (command.kind === 'help') return success(IDE_HELP_TEXT)
  if (request.signal?.aborted === true) return failure('The /ide command was cancelled.')

  if (isLanguageCommand(command)) return executeLanguageCommand(request, command)
  if (isBuildCommand(command)) return executeBuildCommand(request, command)
  if (isTestCommand(command)) return executeTestCommand(request, command)
  return failure('Unknown /ide subcommand. Run /ide help for usage.')
}

function isLanguageCommand(command: IdeParsedCommand): command is IdeLanguageCommand {
  return (
    command.kind === 'status' ||
    command.kind === 'problems' ||
    command.kind === 'lsp-status' ||
    command.kind === 'lsp-logs' ||
    command.kind === 'lsp-restart' ||
    command.kind === 'lsp-stop'
  )
}

function isBuildCommand(command: IdeParsedCommand): command is IdeBuildCommand {
  return (
    command.kind === 'build-modules' ||
    command.kind === 'build-classpath' ||
    command.kind === 'build-compile' ||
    command.kind === 'build-status' ||
    command.kind === 'build-cancel'
  )
}

function isTestCommand(command: IdeParsedCommand): command is IdeTestCommand {
  return (
    command.kind === 'test-list' ||
    command.kind === 'test-run' ||
    command.kind === 'test-result' ||
    command.kind === 'test-cancel'
  )
}

/** 已解析的会话作用域或可读错误。 */
type ResolvedCommandScope =
  | { readonly ok: true; readonly root: string; readonly sessionId?: string | undefined }
  | { readonly ok: false; readonly message: string }

/**
 * 解析当前会话的工作区根与会话 id。
 * @param request - 命令请求。
 * @returns 作用域或可读错误。
 */
async function resolveCommandScope(request: IdeCommandRequest): Promise<ResolvedCommandScope> {
  try {
    const scope = await resolveSessionRoot(request.ctx, request.agent, request.signal)
    return { ok: true, root: scope.root, ...(scope.sessionId === undefined ? {} : { sessionId: scope.sessionId }) }
  } catch (error) {
    return {
      ok: false,
      message: `Could not resolve the current session workspace: ${messageOf(error)}. Open a workspace and retry /ide.`,
    }
  }
}

/**
 * 执行语言服务类子命令（status / problems / lsp ...）。
 * @param request - 命令请求。
 * @param command - 已解析子命令。
 * @returns 命令结果。
 */
async function executeLanguageCommand(
  request: IdeCommandRequest,
  command: IdeLanguageCommand,
): Promise<IdeCommandOutcome> {
  const service = readLanguageAgent(request.ctx)
  if (service === undefined) return failure(IDE_SERVICE_MISSING_MESSAGE)

  const resolved = await resolveCommandScope(request)
  if (!resolved.ok) return failure(resolved.message)
  const root = resolved.root
  const sessionId = resolved.sessionId
  const scopeFields = sessionId === undefined ? { root } : { root, sessionId }

  switch (command.kind) {
    case 'status':
    case 'lsp-status': {
      try {
        const result = service.listServers(scopeFields)
        const text = formatServerStatus(root, result)
        return result.ok ? success(text) : failure(text)
      } catch (error) {
        return failure(`Could not list language servers: ${messageOf(error)}`)
      }
    }
    case 'problems': {
      const target = validateProblemsPath(root, command.path)
      if (!target.ok) return failure(target.message)
      try {
        const input = target.path === undefined ? scopeFields : { ...scopeFields, path: target.path }
        const result = await service.diagnostics(input)
        const text = formatDiagnostics(root, result)
        return result.ok ? success(text) : failure(text)
      } catch (error) {
        return failure(`Could not collect diagnostics: ${messageOf(error)}`)
      }
    }
    case 'lsp-logs': {
      try {
        const result = service.serverLogs({ ...scopeFields, providerId: command.providerId })
        const text = formatServerLogs(root, result, command.lines)
        return result.ok ? success(text) : failure(text)
      } catch (error) {
        return failure(`Could not read language-server logs for "${command.providerId}": ${messageOf(error)}`)
      }
    }
    case 'lsp-restart':
    case 'lsp-stop': {
      const action = command.kind === 'lsp-restart' ? 'restart' : 'stop'
      try {
        const result = await service.serverAction({
          ...scopeFields,
          action,
          providerId: command.providerId,
        })
        if (result.ok) return success(formatServerActionSuccess(action, command.providerId, root))
        return failure(formatServerActionFailure(action, command.providerId, result))
      } catch (error) {
        return failure(formatServerActionFailure(action, command.providerId, messageOf(error)))
      }
    }
    default:
      return failure('Unknown /ide subcommand. Run /ide help for usage.')
  }
}

/**
 * 执行构建类子命令（/ide build ...），复用 `devtoolsBuildAgent`。
 * @param request - 命令请求。
 * @param command - 已解析子命令。
 * @returns 命令结果。
 */
async function executeBuildCommand(
  request: IdeCommandRequest,
  command: IdeBuildCommand,
): Promise<IdeCommandOutcome> {
  const service = readBuildAgent(request.ctx)
  if (service === undefined) return failure(IDE_BUILD_SERVICE_MISSING_MESSAGE)

  const resolved = await resolveCommandScope(request)
  if (!resolved.ok) return failure(resolved.message)
  const root = resolved.root
  const sessionId = resolved.sessionId
  const scopeFields = sessionId === undefined ? { root } : { root, sessionId }

  switch (command.kind) {
    case 'build-modules': {
      const target = validateBuildPath(root, command.path)
      if (!target.ok) return failure(target.message)
      try {
        const input = target.path === undefined ? scopeFields : { ...scopeFields, path: target.path }
        const result = await service.modules(input)
        const text = formatBuildModules(root, result)
        return result.ok ? success(text) : failure(text)
      } catch (error) {
        return failure(`Could not list build units: ${messageOf(error)}`)
      }
    }
    case 'build-classpath': {
      const selector = validateBuildSelector(root, command)
      if (!selector.ok) return failure(selector.message)
      try {
        const input = {
          ...scopeFields,
          ...(selector.unit === undefined ? {} : { unit: selector.unit }),
          ...(selector.path === undefined ? {} : { path: selector.path }),
        }
        const result = await service.classpath(input)
        const text = formatBuildClasspath(root, result)
        return result.ok ? success(text) : failure(text)
      } catch (error) {
        return failure(`Could not read the build classpath: ${messageOf(error)}`)
      }
    }
    case 'build-compile': {
      const selector = validateBuildSelector(root, command)
      if (!selector.ok) return failure(selector.message)
      try {
        const input = {
          ...scopeFields,
          ...(selector.unit === undefined ? {} : { unit: selector.unit }),
          ...(selector.path === undefined ? {} : { path: selector.path }),
        }
        const result = await service.compile(input)
        const text = formatBuildCompileStart(root, result)
        return result.ok ? success(text) : failure(text)
      } catch (error) {
        return failure(`Could not start a build compile: ${messageOf(error)}`)
      }
    }
    case 'build-status': {
      try {
        const result = service.compileStatus({
          sessionId: sessionId ?? '',
          root,
          buildId: command.buildId,
        })
        const text = formatBuildStatus(root, result)
        return result.ok ? success(text) : failure(text)
      } catch (error) {
        return failure(`Could not read build status for "${command.buildId}": ${messageOf(error)}`)
      }
    }
    case 'build-cancel': {
      try {
        const result = service.compileCancel({
          sessionId: sessionId ?? '',
          root,
          buildId: command.buildId,
        })
        const text = formatBuildCancel(root, command.buildId, result)
        return result.ok ? success(text) : failure(text)
      } catch (error) {
        return failure(`Could not cancel build "${command.buildId}": ${messageOf(error)}`)
      }
    }
    default:
      return failure('Unknown /ide subcommand. Run /ide help for usage.')
  }
}

/**
 * 执行测试类子命令（/ide test ...），复用 `runs` 的 testDiscover/testRun/testCancel。
 * @param request - 命令请求。
 * @param command - 已解析子命令。
 * @returns 命令结果。
 */
async function executeTestCommand(
  request: IdeCommandRequest,
  command: IdeTestCommand,
): Promise<IdeCommandOutcome> {
  const service = readTestService(request.ctx)
  if (service === undefined) return failure(IDE_TEST_SERVICE_MISSING_MESSAGE)

  const resolved = await resolveCommandScope(request)
  if (!resolved.ok) return failure(resolved.message)
  const root = resolved.root
  const sessionId = resolved.sessionId
  const store: IdeTestRunStoreLike = request.testRuns ?? defaultTestRunStore

  switch (command.kind) {
    case 'test-list': {
      const target = validateTestListPath(root, command.path)
      if (!target.ok) return failure(target.message)
      try {
        const input = {
          ...(target.path === undefined ? {} : { uri: target.path }),
          ...(command.languageId === undefined ? {} : { languageId: command.languageId }),
        }
        const view = await service.testDiscover(testScopeOf(sessionId, root), input)
        const text = formatTestDiscovery(root, view, {
          ...(target.path === undefined ? {} : { path: target.path }),
          ...(command.languageId === undefined ? {} : { languageId: command.languageId }),
        })
        return success(text)
      } catch (error) {
        return failure(`Could not discover tests: ${messageOf(error)}`)
      }
    }
    case 'test-run': {
      if (sessionId === undefined) return failure(IDE_TEST_SESSION_MISSING_MESSAGE)
      const value = store.start(service, testScopeOf(sessionId, root), command.providerId, command.items)
      const text = formatTestRunStart(root, value)
      return value.ok ? success(text) : failure(text)
    }
    case 'test-result': {
      if (sessionId === undefined) return failure(IDE_TEST_SESSION_MISSING_MESSAGE)
      let value
      try {
        value = store.result(sessionId, command.runId)
      } catch (error) {
        return failure(`Could not read test run "${command.runId}": ${messageOf(error)}`)
      }
      const text = formatTestResult(root, value)
      return value.ok ? success(text) : failure(text)
    }
    case 'test-cancel': {
      if (sessionId === undefined) return failure(IDE_TEST_SESSION_MISSING_MESSAGE)
      let value
      try {
        value = await store.cancel(service, sessionId, command.runId)
      } catch (error) {
        return failure(`Could not cancel test run "${command.runId}": ${messageOf(error)}`)
      }
      const text = formatTestCancel(root, command.runId, value)
      return value.ok ? success(text) : failure(text)
    }
    default:
      return failure('Unknown /ide subcommand. Run /ide help for usage.')
  }
}

/**
 * 构造给 `runs` 测试服务的工作区作用域（兼容新旧 DSH 形状）。
 * @param sessionId - 会话 id（缺失时用空串）。
 * @param root - 当前会话工作区根。
 * @returns 工作区作用域。
 */
function testScopeOf(sessionId: string | undefined, root: string): IdeWorkspaceScope {
  return workspaceFileScopeOf(sessionId ?? '', root)
}

/**
 * 惰性读取 `devtoolsLanguageAgent` 服务（缺服务或形状不完整时返回 undefined）。
 * @param ctx - 服务读取面。
 * @returns 服务实例或 undefined。
 */
function readLanguageAgent(ctx: IdeServiceReader): IdeLanguageAgentApi | undefined {
  const candidate = safeGet(ctx, IDE_SERVICE_NAME)
  if (candidate === null || typeof candidate !== 'object') return undefined
  const value = candidate as Partial<IdeLanguageAgentApi>
  if (
    typeof value.diagnostics !== 'function' ||
    typeof value.listServers !== 'function' ||
    typeof value.serverLogs !== 'function' ||
    typeof value.serverAction !== 'function'
  ) {
    return undefined
  }
  return value as IdeLanguageAgentApi
}

/**
 * 惰性读取 `devtoolsBuildAgent` 服务（缺服务或形状不完整时返回 undefined）。
 * @param ctx - 服务读取面。
 * @returns 服务实例或 undefined。
 */
function readBuildAgent(ctx: IdeServiceReader): IdeBuildAgentApi | undefined {
  const candidate = safeGet(ctx, IDE_BUILD_SERVICE_NAME)
  if (candidate === null || typeof candidate !== 'object') return undefined
  const value = candidate as Partial<IdeBuildAgentApi>
  if (
    typeof value.modules !== 'function' ||
    typeof value.classpath !== 'function' ||
    typeof value.compile !== 'function' ||
    typeof value.compileStatus !== 'function' ||
    typeof value.compileCancel !== 'function'
  ) {
    return undefined
  }
  return value as IdeBuildAgentApi
}

/**
 * 惰性读取 `runs` 服务里的测试面（缺服务或形状不完整时返回 undefined）。
 * @param ctx - 服务读取面。
 * @returns 测试服务实例或 undefined。
 */
export function readTestService(ctx: IdeServiceReader): IdeTestService | undefined {
  const candidate = safeGet(ctx, IDE_TEST_SERVICE_NAME)
  if (candidate === null || typeof candidate !== 'object') return undefined
  const value = candidate as Partial<IdeTestService>
  if (
    typeof value.testDiscover !== 'function' ||
    typeof value.testRun !== 'function' ||
    typeof value.testCancel !== 'function'
  ) {
    return undefined
  }
  return value as IdeTestService
}

/**
 * 安全读取可选服务。
 * @param ctx - 服务读取面。
 * @param name - 服务名。
 * @returns 服务值或 undefined（get 抛错也视为缺席）。
 */
function safeGet(ctx: IdeServiceReader, name: string): unknown {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

/** `problems` / `build` / `test list` 路径校验结果。 */
type PathValidation =
  | { readonly ok: true; readonly path?: string | undefined }
  | { readonly ok: false; readonly message: string }

/**
 * 归一工作区相对路径输入（允许根目录 `''` / `.` 归一为空路径）。
 * @param root - 当前会话工作区根。
 * @param rawPath - 用户输入路径。
 * @returns 归一后的工作区相对路径，或可读错误。
 */
function normalizeWorkspaceInput(root: string, rawPath: string): PathValidation {
  const text = rawPath.trim()
  if (text === '') return { ok: true }
  if (text.includes('\u0000')) {
    return { ok: false, message: 'Path must not contain NUL characters.' }
  }
  if (/^(?:\/|[A-Za-z]:[\\/]|\\\\)/u.test(text)) {
    return { ok: false, message: `Path "${rawPath}" must be workspace-relative, not absolute.` }
  }
  const relative = workspaceRelativeOf(root, text)
  if (relative === undefined) {
    return {
      ok: false,
      message: `Path "${rawPath}" is outside the workspace root (${root}). Use a workspace-relative path.`,
    }
  }
  return relative === '' ? { ok: true } : { ok: true, path: relative }
}

/**
 * 校验 `problems [path]` 的路径参数（允许工作区根）。
 * @param root - 当前会话工作区根。
 * @param rawPath - 用户输入路径（可省略）。
 * @returns 归一后的工作区相对路径，或可读错误。
 */
function validateProblemsPath(root: string, rawPath: string | undefined): PathValidation {
  if (rawPath === undefined) return { ok: true }
  return normalizeWorkspaceInput(root, rawPath)
}

/**
 * 校验构建命令的工作区相对文件路径（拒绝绝对路径、越界与工作区根自身）。
 * @param root - 当前会话工作区根。
 * @param rawPath - 用户输入路径（可省略）。
 * @returns 归一后的工作区相对路径，或可读错误。
 */
function validateBuildPath(root: string, rawPath: string | undefined): PathValidation {
  if (rawPath === undefined) return { ok: true }
  const normalized = normalizeWorkspaceInput(root, rawPath)
  if (!normalized.ok) return normalized
  if (normalized.path === undefined) {
    return {
      ok: false,
      message: `Path "${rawPath}" must point to a file inside the workspace root, not the workspace root itself.`,
    }
  }
  return normalized
}

/**
 * 校验 `test list [path]` 的路径参数（允许工作区根，`''` 表示不限制）。
 * @param root - 当前会话工作区根。
 * @param rawPath - 用户输入路径（可省略）。
 * @returns 归一后的工作区相对路径，或可读错误。
 */
function validateTestListPath(root: string, rawPath: string | undefined): PathValidation {
  if (rawPath === undefined) return { ok: true }
  return normalizeWorkspaceInput(root, rawPath)
}

/** 构建选择器校验结果。 */
type BuildSelectorValidation =
  | { readonly ok: true; readonly unit?: string | undefined; readonly path?: string | undefined }
  | { readonly ok: false; readonly message: string }

/**
 * 校验 `build classpath|compile` 的 `unit` / `path` 选择器。
 * @param root - 当前会话工作区根。
 * @param command - 已解析的选择器。
 * @returns 归一后的选择器，或可读错误。
 */
function validateBuildSelector(
  root: string,
  command: { readonly unit?: string | undefined; readonly path?: string | undefined },
): BuildSelectorValidation {
  if (command.path !== undefined) {
    const normalized = validateBuildPath(root, command.path)
    if (!normalized.ok) return normalized
    return { ok: true, path: normalized.path }
  }
  if (command.unit !== undefined) {
    const unit = command.unit.trim()
    if (unit === '') {
      return {
        ok: false,
        message:
          'Unit must not be empty. Usage: /ide build classpath [--unit <unit> | --path <path>] or /ide build compile [--unit <unit> | --path <path>].',
      }
    }
    return { ok: true, unit }
  }
  return { ok: true }
}

/**
 * 构造成功结果。
 * @param text - 输出文本。
 * @returns success 结果。
 */
function success(text: string): IdeCommandOutcome {
  return { kind: 'success', text }
}

/**
 * 构造错误结果。
 * @param text - 错误文本。
 * @returns error 结果。
 */
function failure(text: string): IdeCommandOutcome {
  return { kind: 'error', text }
}

/**
 * 提取错误消息。
 * @param error - 任意抛出值。
 * @returns 字符串消息。
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
