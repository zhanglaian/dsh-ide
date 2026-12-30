/**
 * `/ide` 输出的英文格式化（有界、可读）。
 *
 * 所有列表都有上限；日志只回尾部并按请求行数截取；超长行/消息被裁剪并带 `…`。
 * 位置按 1-based `行:列` 展示给人类（数据源是 0-based LSP 位置）。
 */
import { workspaceRelativeOf } from '@zhangzhian/dsh-ide-shared/path-link'
import { IDE_LOG_LINES_MAX } from './parse.js'
import type {
  IdeBuildClasspathResult,
  IdeBuildCompileCancelResult,
  IdeBuildCompileStartResult,
  IdeBuildCompileStatusResult,
  IdeBuildModulesResult,
  IdeBuildWarning,
  IdeDiagnosticsResult,
  IdeListServersResult,
  IdeServerActionResult,
  IdeServerLogsResult,
  IdeServerStatus,
  IdeTestCancelValue,
  IdeTestDiscoveryView,
  IdeTestRunStartValue,
  IdeTestRunValue,
} from './types.js'

/** `/ide problems` 最多展示的诊断条数。 */
export const IDE_MAX_PROBLEMS_SHOWN = 20

/** `/ide status` 最多展示的服务条数。 */
export const IDE_MAX_SERVERS_SHOWN = 20

/** 单行日志/消息展示上限。 */
export const IDE_MAX_MESSAGE_CHARS = 300

/** 单行日志展示上限字符数。 */
export const IDE_MAX_LOG_LINE_CHARS = 300

/** `/ide build` 最多展示的构建单元条数。 */
export const IDE_MAX_BUILD_UNITS_SHOWN = 20

/** `/ide build` 最多展示的 warning 条数。 */
export const IDE_MAX_BUILD_WARNINGS_SHOWN = 5

/** `/ide build classpath` 最多展示的 entries 条数。 */
export const IDE_MAX_CLASSPATH_ENTRIES_SHOWN = 20

/** `/ide build classpath` 最多展示的 systemEntries 条数。 */
export const IDE_MAX_CLASSPATH_SYSTEM_ENTRIES_SHOWN = 10

/** `/ide build classpath` 单条 entry 最大字符数。 */
export const IDE_MAX_CLASSPATH_ENTRY_CHARS = 500

/** `/ide build status` 最多展示的编译诊断条数。 */
export const IDE_MAX_BUILD_DIAGNOSTICS_SHOWN = 10

/** `/ide build status` 展示的编译输出尾部最大字符数。 */
export const IDE_MAX_BUILD_OUTPUT_CHARS = 2000

/** `/ide build status` 展示的编译输出尾部最大行数。 */
export const IDE_MAX_BUILD_OUTPUT_LINES = 40

/** `/ide build status` 展示的 initialLog 尾部最大字符数。 */
export const IDE_MAX_BUILD_INITIAL_LOG_CHARS = 1000

/** `/ide build status` 展示的 initialLog 尾部最大行数。 */
export const IDE_MAX_BUILD_INITIAL_LOG_LINES = 30

/** `/ide build status` 展示的命令参数个数上限。 */
export const IDE_MAX_BUILD_COMMAND_ARGS = 20

/** `/ide test list` 最多展示的 provider 数。 */
export const IDE_MAX_TEST_PROVIDERS_SHOWN = 20

/** `/ide test list` 每个 provider 最多展示的树节点数。 */
export const IDE_MAX_TEST_NODES_PER_PROVIDER = 100

/** `/ide test list` 最大展示深度。 */
export const IDE_MAX_TEST_DEPTH = 8

/** `/ide test list` 最多展示的 issue 条数。 */
export const IDE_MAX_TEST_ISSUES_SHOWN = 20

/** `/ide test result` 单条失败项 outputTail 最大行数。 */
export const IDE_MAX_TEST_FAILURE_OUTPUT_LINES = 10

/** `/ide test result` 整体 outputTail 最大行数。 */
export const IDE_MAX_TEST_OUTPUT_LINES = 40

/** 人类命令输出总预算（字符）。 */
export const IDE_MAX_COMMAND_OUTPUT_CHARS = 6000

/**
 * 把多行文本压成单行并裁剪到上限。
 * @param text - 原始文本。
 * @param max - 最大字符数。
 * @returns 压缩/裁剪后的文本。
 */
export function clipText(text: string, max: number): string {
  const compact = text.replace(/\s+/gu, ' ').trim()
  if (compact.length <= max) return compact
  return `${compact.slice(0, Math.max(0, max - 1))}…`
}

/**
 * 裁剪一行日志（保留行首空白，去掉尾随空白与 CR）。
 * @param line - 原始日志行。
 * @returns 处理后的行。
 */
function clipLogLine(line: string): string {
  const clean = line.replace(/\r/gu, '').trimEnd()
  if (clean.length <= IDE_MAX_LOG_LINE_CHARS) return clean
  return `${clean.slice(0, IDE_MAX_LOG_LINE_CHARS - 1)}…`
}

/**
 * 裁剪单行文本到指定长度（保留行首空白，去掉尾随空白与 CR）。
 * @param line - 原始行。
 * @param max - 最大字符数。
 * @returns 处理后的行。
 */
function clipLine(line: string, max: number): string {
  const clean = line.replace(/\r/gu, '').trimEnd()
  if (clean.length <= max) return clean
  return `${clean.slice(0, Math.max(0, max - 1))}…`
}

/**
 * 把多行摘要按字符预算截断；超出时追加一句说明，避免整段倾倒给人类。
 * @param lines - 逐行文本。
 * @param maxChars - 预算（字符）。
 * @param note - 超出预算时追加的说明。
 * @returns 拼接后的文本。
 */
export function joinCappedLines(lines: readonly string[], maxChars: number, note: string): string {
  let out = ''
  let omitted = false
  for (const line of lines) {
    const next = out === '' ? line : `${out}\n${line}`
    if (next.length > maxChars) {
      omitted = true
      break
    }
    out = next
  }
  if (omitted) out = out === '' ? note : `${out}\n${note}`
  return out
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * 把服务返回的失败形状格式化成一行可读文案。
 * @param prefix - 动作前缀。
 * @param failure - 可选 `{ code, message }`。
 * @returns 例如 `Could not list build units [no-build-provider]: ...`。
 */
function formatFailureDetail(
  prefix: string,
  failure: { readonly code?: unknown; readonly message?: unknown } | undefined,
): string {
  const code =
    typeof failure?.code === 'string' && failure.code !== ''
      ? ` [${clipText(failure.code, 80)}]`
      : ''
  const message =
    typeof failure?.message === 'string' && failure.message !== ''
      ? clipText(failure.message, 500)
      : 'unknown error'
  return `${prefix}${code}: ${message}`
}

/**
 * 英文数量词。
 * @param count - 数量。
 * @param singular - 单数名词。
 * @returns 例如 `2 warnings`。
 */
function plural(count: number, singular: string): string {
  return `${String(count)} ${singular}${count === 1 ? '' : 's'}`
}

/**
 * 把诊断的 URI 落到可展示路径（能落到工作区内就显示工作区相对路径）。
 * @param root - 当前会话工作区根。
 * @param uri - 诊断 URI（通常是 `file://…`）。
 * @returns 展示用路径。
 */
export function diagnosticDisplayPath(root: string, uri: string): string {
  if (!uri.startsWith('file://')) return uri
  try {
    const url = new URL(uri)
    let absolute = decodeURIComponent(url.pathname)
    if (/^\/[A-Za-z]:\//u.test(absolute)) absolute = absolute.slice(1)
    const relative = workspaceRelativeOf(root, absolute)
    if (relative !== undefined && relative !== '') return relative
    return absolute
  } catch {
    return uri
  }
}

/**
 * 格式化 `/ide problems [path]` 的输出。
 * @param root - 当前会话工作区根。
 * @param result - `devtoolsLanguageAgent.diagnostics()` 结果。
 * @returns 有界的英文文本。
 */
export function formatDiagnostics(root: string, result: IdeDiagnosticsResult): string {
  const lines: string[] = [`Workspace root: ${root}`]
  if (!result.ok) {
    const code = result.failure.code === '' ? '' : ` [${clipText(result.failure.code, 80)}]`
    lines.push(`Could not collect diagnostics${code}: ${clipText(result.failure.message, 500)}`)
    lines.push('Check that the path is inside the workspace and that the language service is installed; run /ide lsp status.')
    return lines.join('\n')
  }
  const counts = result.counts
  lines.push(
    `Diagnostics (${result.scope}): ${plural(counts.error, 'error')}, ${plural(counts.warning, 'warning')}, ${String(counts.information)} info, ${plural(counts.hint, 'hint')}; ` +
      `${String(counts.total)} total across ${plural(result.filesScanned, 'file')} scanned (${String(result.filesWithDiagnostics)} with diagnostics).`,
  )
  const shown = result.diagnostics.slice(0, IDE_MAX_PROBLEMS_SHOWN)
  if (shown.length === 0) lines.push('No diagnostics reported.')
  for (let index = 0; index < shown.length; index += 1) {
    const item = shown[index]
    if (item === undefined) continue
    const location = diagnosticDisplayPath(root, item.uri)
    const line = item.range.start.line + 1
    const column = item.range.start.character + 1
    const tags: string[] = []
    if (item.source !== undefined && item.source !== '') tags.push(item.source)
    if (item.code !== undefined && String(item.code) !== '') tags.push(String(item.code))
    if (item.providerId !== undefined && item.providerId !== '') tags.push(item.providerId)
    const suffix = tags.length > 0 ? ` (${tags.join(' ')})` : ''
    lines.push(
      `${String(index + 1)}. ${location}:${String(line)}:${String(column)} ${item.severity}: ${clipText(item.message, IDE_MAX_MESSAGE_CHARS)}${suffix}`,
    )
  }
  const hidden = result.diagnostics.length - shown.length
  if (hidden > 0) {
    lines.push(`... ${String(hidden)} more diagnostic(s) in this response were not shown; narrow the scope with /ide problems <path>.`)
  }
  const omitted = counts.total - result.diagnostics.length
  if (omitted > 0) {
    lines.push(`... ${String(omitted)} diagnostic(s) were omitted by the language service; pass a narrower path to /ide problems <path>.`)
  }
  if (result.truncated) lines.push('Note: the language service reported truncated results.')
  if (result.skipped !== undefined && result.skipped.length > 0) {
    const skipped = result.skipped.slice(0, 5).map((item) => clipText(item, 120))
    const more = result.skipped.length - skipped.length
    lines.push(`Skipped: ${skipped.join(', ')}${more > 0 ? ` (+${String(more)} more)` : ''}`)
  }
  return lines.join('\n')
}

/**
 * 格式化单个语言服务状态行。
 * @param server - 服务状态。
 * @returns 多行文本（状态 + 可选 message 行）。
 */
function formatOneServer(server: IdeServerStatus): string {
  const flags = [`state=${server.state}`, `healthy=${server.healthy ? 'yes' : 'no'}`]
  if (server.projectDisabled === true) flags.push('project-disabled=yes')
  if (server.languageId !== undefined) flags.push(`language=${server.languageId}`)
  if (server.pid !== undefined) flags.push(`pid=${String(server.pid)}`)
  let text = `- ${server.providerId} [${flags.join(', ')}]`
  if (server.root !== undefined) text += ` root=${clipText(server.root, 240)}`
  const message = server.message === undefined ? '' : clipText(server.message, IDE_MAX_MESSAGE_CHARS)
  if (message !== '' || server.code !== undefined) {
    const code = server.code === undefined ? '' : `[${clipText(server.code, 80)}]`
    text += `\n  ${message}${message !== '' && code !== '' ? ' ' : ''}${code}`
  }
  return text
}

/**
 * 格式化 `/ide status` 与 `/ide lsp status` 的输出。
 * @param root - 当前会话工作区根。
 * @param result - `devtoolsLanguageAgent.listServers()` 结果。
 * @returns 有界的英文文本。
 */
export function formatServerStatus(root: string, result: IdeListServersResult): string {
  const lines: string[] = [`Workspace root: ${root}`]
  if (!result.ok) {
    lines.push(`Could not list language servers: ${clipText(result.message, 500)}`)
    lines.push('Check that @zhangzhian/dsh-ide-languages is installed and enabled, then retry /ide lsp status.')
    return lines.join('\n')
  }
  const servers = result.servers
  lines.push(`Language servers: ${String(servers.length)}`)
  if (servers.length === 0) {
    lines.push('No language servers are reported for this workspace. Install or enable a language bundle if this project needs one, then retry /ide lsp status.')
    return lines.join('\n')
  }
  for (const server of servers.slice(0, IDE_MAX_SERVERS_SHOWN)) lines.push(formatOneServer(server))
  if (servers.length > IDE_MAX_SERVERS_SHOWN) {
    lines.push(`... ${String(servers.length - IDE_MAX_SERVERS_SHOWN)} more server(s) not shown.`)
  }
  lines.push('Next: /ide lsp logs <providerId> for logs; /ide lsp restart <providerId> or /ide lsp stop <providerId> to manage a server.')
  return lines.join('\n')
}

/**
 * 格式化 `/ide lsp logs` 的输出（尾部 N 行，长行裁剪）。
 * @param root - 当前会话工作区根。
 * @param result - `devtoolsLanguageAgent.serverLogs()` 结果。
 * @param requestedLines - 本次请求的尾部行数（1..200）。
 * @returns 有界的英文文本。
 */
export function formatServerLogs(
  root: string,
  result: IdeServerLogsResult,
  requestedLines: number,
): string {
  if (!result.ok) {
    return [
      `Workspace root: ${root}`,
      `Could not read language-server logs: ${clipText(result.message, 500)}`,
      'Check the provider id with /ide lsp status and retry.',
    ].join('\n')
  }
  const all = result.lines
  const tail = all.slice(Math.max(0, all.length - requestedLines))
  const lines: string[] = [
    `Workspace root: ${root}`,
    `Logs for ${result.providerId} (last ${String(tail.length)} of ${String(all.length)} line(s)):`,
  ]
  if (tail.length === 0) lines.push('(no log lines available)')
  for (const line of tail) lines.push(clipLogLine(line))
  if (all.length > tail.length) {
    const hint =
      requestedLines < IDE_LOG_LINES_MAX
        ? ` Pass a larger line count (max ${String(IDE_LOG_LINES_MAX)}) to see more of the tail.`
        : ''
    lines.push(`... ${String(all.length - tail.length)} earlier line(s) not shown.${hint}`)
  }
  return lines.join('\n')
}

/**
 * 格式化语言服务动作成功文案。
 * @param action - `restart` 或 `stop`。
 * @param providerId - provider id。
 * @param root - 当前会话工作区根。
 * @returns 成功文本。
 */
export function formatServerActionSuccess(
  action: 'restart' | 'stop',
  providerId: string,
  root: string,
): string {
  return `${action === 'restart' ? 'Restarted' : 'Stopped'} language server "${providerId}" for workspace ${root}.`
}

/**
 * 格式化语言服务动作失败文案。
 * @param action - `restart` 或 `stop`。
 * @param providerId - provider id。
 * @param result - 动作结果或异常消息。
 * @returns 可读错误（含下一步）。
 */
export function formatServerActionFailure(
  action: 'restart' | 'stop',
  providerId: string,
  result: Extract<IdeServerActionResult, { ok: false }> | string,
): string {
  const message = typeof result === 'string' ? result : result.message
  const verb = action === 'restart' ? 'restart' : 'stop'
  return [
    `Could not ${verb} language server "${providerId}": ${clipText(message, 500)}`,
    'Run /ide lsp status to inspect the server, or /ide lsp logs <providerId> for details.',
  ].join('\n')
}

// ───────────────────────────── /ide build ─────────────────────────────

/**
 * 渲染构建 warning 列表（有界）。
 * @param lines - 输出行缓冲区。
 * @param warnings - warning 列表。
 */
function formatBuildWarnings(lines: string[], warnings: readonly IdeBuildWarning[]): void {
  if (!Array.isArray(warnings) || warnings.length === 0) return
  const shown = warnings.slice(0, IDE_MAX_BUILD_WARNINGS_SHOWN)
  lines.push(`Warnings (${String(warnings.length)}):`)
  for (const raw of shown) {
    if (!isRecord(raw)) continue
    const code =
      typeof raw['code'] === 'string' && raw['code'] !== ''
        ? clipText(raw['code'], 80)
        : 'warning'
    const message = clipText(
      typeof raw['message'] === 'string' ? raw['message'] : '',
      IDE_MAX_MESSAGE_CHARS,
    )
    const unit =
      typeof raw['unit'] === 'string' && raw['unit'] !== ''
        ? ` [unit ${clipText(raw['unit'], 120)}]`
        : ''
    lines.push(`  - ${code}: ${message}${unit}`)
  }
  if (warnings.length > shown.length) {
    lines.push(`  ... ${String(warnings.length - shown.length)} more warning(s) not shown.`)
  }
}

/**
 * 格式化 `/ide build` / `/ide build modules [path]` 的输出。
 * @param root - 当前会话工作区根。
 * @param result - `devtoolsBuildAgent.modules()` 结果。
 * @returns 有界的英文文本。
 */
export function formatBuildModules(root: string, result: IdeBuildModulesResult): string {
  const lines: string[] = [`Workspace root: ${root}`]
  if (!result.ok) {
    lines.push(formatFailureDetail('Could not list build units', result.failure))
    lines.push(
      'Check that a build provider is installed and enabled for this project type, then retry /ide build; ' +
        'pass a workspace-relative file path with /ide build modules <path> to mark the owning unit.',
    )
    return lines.join('\n')
  }
  const rawResult: unknown = result
  const unitsRaw =
    isRecord(rawResult) && Array.isArray(rawResult['units']) ? rawResult['units'] : []
  const total =
    typeof result.total === 'number' && Number.isFinite(result.total)
      ? result.total
      : unitsRaw.length
  lines.push(
    `Build provider: ${clipText(String(result.providerId ?? 'unknown'), 120)}; ` +
      `units: ${String(unitsRaw.length)} of ${String(total)}${result.truncated === true ? ' (truncated)' : ''}.`,
  )
  if (typeof result.matchedUnitId === 'string' && result.matchedUnitId !== '') {
    lines.push(`Matched unit for path: ${clipText(result.matchedUnitId, 200)}`)
  }
  if (unitsRaw.length === 0) {
    lines.push('No build units were reported for this workspace.')
  } else {
    const shown = unitsRaw.slice(0, IDE_MAX_BUILD_UNITS_SHOWN)
    for (const raw of shown) {
      if (!isRecord(raw)) continue
      const id = clipText(typeof raw['id'] === 'string' ? raw['id'] : '?', 160)
      const name = typeof raw['name'] === 'string' ? clipText(raw['name'], 120) : ''
      const dir = clipLine(
        typeof raw['dir'] === 'string' && raw['dir'] !== '' ? raw['dir'] : '.',
        240,
      )
      const kind =
        typeof raw['kind'] === 'string' && raw['kind'] !== '' ? clipText(raw['kind'], 40) : 'unit'
      const sourceRoots = Array.isArray(raw['sourceRoots']) ? raw['sourceRoots'].length : 0
      const outputDirs = Array.isArray(raw['outputDirs']) ? raw['outputDirs'].length : 0
      lines.push(
        `- ${id} (${kind}) name=${JSON.stringify(name)} dir=${dir} ` +
          `sourceRoots=${String(sourceRoots)} outputDirs=${String(outputDirs)}`,
      )
    }
    if (unitsRaw.length > shown.length) {
      lines.push(`... ${String(unitsRaw.length - shown.length)} more unit(s) in this response not shown.`)
    }
  }
  formatBuildWarnings(lines, Array.isArray(result.warnings) ? result.warnings : [])
  if (result.truncated === true) lines.push('Note: the build provider reported truncated results.')
  lines.push(
    'Next: /ide build classpath --unit <unit> | --path <path>, or /ide build compile --unit <unit> | --path <path>.',
  )
  return joinCappedLines(
    lines,
    IDE_MAX_COMMAND_OUTPUT_CHARS,
    '... (summary shortened; use a narrower request to see more)',
  )
}

/**
 * 格式化 `/ide build classpath` 的输出（entries / systemEntries / warnings 均有界）。
 * @param root - 当前会话工作区根。
 * @param result - `devtoolsBuildAgent.classpath()` 结果。
 * @returns 有界的英文文本。
 */
export function formatBuildClasspath(root: string, result: IdeBuildClasspathResult): string {
  const lines: string[] = [`Workspace root: ${root}`]
  if (!result.ok) {
    lines.push(formatFailureDetail('Could not read the build classpath', result.failure))
    lines.push('Check the unit id or workspace-relative path, and run /ide build modules to list build units.')
    return lines.join('\n')
  }
  const unit: Record<string, unknown> = isRecord(result.unit) ? result.unit : {}
  const entries = Array.isArray(result.entries)
    ? result.entries.filter((entry): entry is string => typeof entry === 'string')
    : []
  const total =
    typeof result.total === 'number' && Number.isFinite(result.total) ? result.total : entries.length
  const shownEntries = entries.slice(0, IDE_MAX_CLASSPATH_ENTRIES_SHOWN)
  lines.push(
    `Classpath for unit ${clipText(String(unit['id'] ?? '?'), 160)} ` +
      `(name=${clipText(String(unit['name'] ?? ''), 120)}, dir=${clipText(String(unit['dir'] ?? '.'), 240)}) ` +
      `from ${clipText(String(result.providerId ?? 'unknown'), 120)}: ` +
      `${String(entries.length)} of ${String(total)}${result.truncated === true ? ' (truncated)' : ''}.`,
  )
  for (const entry of shownEntries) lines.push(`  ${clipLine(entry, IDE_MAX_CLASSPATH_ENTRY_CHARS)}`)
  if (entries.length > shownEntries.length) {
    lines.push(`  ... ${String(entries.length - shownEntries.length)} more entry(s) in this response not shown.`)
  }
  const systemEntries = Array.isArray(result.systemEntries)
    ? result.systemEntries.filter((entry): entry is string => typeof entry === 'string')
    : []
  if (systemEntries.length > 0) {
    const systemTotal =
      typeof result.systemTotal === 'number' && Number.isFinite(result.systemTotal)
        ? result.systemTotal
        : systemEntries.length
    const shownSystem = systemEntries.slice(0, IDE_MAX_CLASSPATH_SYSTEM_ENTRIES_SHOWN)
    lines.push(
      `System entries: ${String(systemEntries.length)} of ${String(systemTotal)}` +
        `${systemEntries.length > shownSystem.length ? ` (first ${String(shownSystem.length)} shown)` : ''}`,
    )
    for (const entry of shownSystem) lines.push(`  ${clipLine(entry, IDE_MAX_CLASSPATH_ENTRY_CHARS)}`)
    if (systemEntries.length > shownSystem.length) {
      lines.push(
        `  ... ${String(systemEntries.length - shownSystem.length)} more system entry(s) in this response not shown.`,
      )
    }
  }
  formatBuildWarnings(lines, Array.isArray(result.warnings) ? result.warnings : [])
  if (result.truncated === true) lines.push('Note: the build provider reported truncated results.')
  return joinCappedLines(
    lines,
    IDE_MAX_COMMAND_OUTPUT_CHARS,
    '... (summary shortened; use a narrower request to see more)',
  )
}

/**
 * 格式化 `/ide build compile` 的启动结果（含 buildId 与后续查询/取消提示）。
 * @param root - 当前会话工作区根。
 * @param result - `devtoolsBuildAgent.compile()` 结果。
 * @returns 有界的英文文本。
 */
export function formatBuildCompileStart(root: string, result: IdeBuildCompileStartResult): string {
  const lines: string[] = [`Workspace root: ${root}`]
  if (!result.ok) {
    lines.push(formatFailureDetail('Could not start a build compile', result.failure))
    lines.push('Check the unit id or workspace-relative path; run /ide build modules to list build units.')
    return lines.join('\n')
  }
  const unit: Record<string, unknown> = isRecord(result.unit) ? result.unit : {}
  const buildId = clipText(String(result.buildId ?? '?'), 160)
  lines.push(
    `Compile started: buildId=${buildId} (provider=${clipText(String(result.providerId ?? 'unknown'), 120)}, ` +
      `unit=${clipText(String(unit['id'] ?? '?'), 160)}, dir=${clipText(String(unit['dir'] ?? '.'), 240)}, ` +
      `status=${String(result.status ?? 'running')}).`,
  )
  lines.push(
    `The build runs in the background. Check with /ide build status ${buildId}, or cancel with /ide build cancel ${buildId}.`,
  )
  return lines.join('\n')
}

/**
 * 格式化编译输出块（保留换行、取尾部并限制字符/行数）。
 * @param lines - 输出行缓冲区。
 * @param label - 块标题。
 * @param raw - 原始输出。
 * @param maxChars - 最大字符数。
 * @param maxLines - 最大行数。
 */
function formatCompileOutput(
  lines: string[],
  label: string,
  raw: string | undefined,
  maxChars: number,
  maxLines: number,
): void {
  if (raw === undefined) return
  const normalized = raw.replace(/\r\n?/gu, '\n').trimEnd()
  if (normalized === '') return
  const clipped =
    normalized.length > maxChars
      ? { text: normalized.slice(normalized.length - maxChars), clipped: true }
      : { text: normalized, clipped: false }
  let allLines = clipped.text.split('\n')
  let omittedLines = 0
  if (allLines.length > maxLines) {
    omittedLines = allLines.length - maxLines
    allLines = allLines.slice(allLines.length - maxLines)
  }
  const notes: string[] = []
  if (clipped.clipped) notes.push(`last ${String(maxChars)} chars`)
  if (omittedLines > 0) notes.push(`last ${String(maxLines)} lines`)
  lines.push(`${label}${notes.length > 0 ? ` (${notes.join(', ')})` : ''}:`)
  // 整个块已按字符 / 行数裁剪，这里保留行内容（仅去尾部 CR）。
  for (const line of allLines) lines.push(`  ${line.replace(/\r/gu, '').trimEnd()}`)
  if (omittedLines > 0) lines.push(`  ... ${String(omittedLines)} earlier line(s) not shown`)
}

/**
 * 格式化 `/ide build status <buildId>` 的输出（状态、结果、诊断与输出均有界）。
 * @param root - 当前会话工作区根。
 * @param result - `devtoolsBuildAgent.compileStatus()` 结果。
 * @returns 有界的英文文本。
 */
export function formatBuildStatus(root: string, result: IdeBuildCompileStatusResult): string {
  const lines: string[] = [`Workspace root: ${root}`]
  if (!result.ok) {
    lines.push(formatFailureDetail('Could not read build status', result.failure))
    lines.push(
      'Build handles belong to the session and workspace root that started them and may be evicted after completion. ' +
        'Start a build with /ide build compile ... and use the printed buildId.',
    )
    return lines.join('\n')
  }
  const unit: Record<string, unknown> = isRecord(result.unit) ? result.unit : {}
  const buildId = clipText(String(result.buildId ?? '?'), 160)
  lines.push(
    `Build ${buildId}: status=${String(result.status ?? 'unknown')} ` +
      `(provider=${clipText(String(result.providerId ?? 'unknown'), 120)}, ` +
      `unit=${clipText(String(unit['id'] ?? '?'), 160)}, dir=${clipText(String(unit['dir'] ?? '.'), 240)})`,
  )
  const resultView = isRecord(result.result) ? result.result : undefined
  if (resultView === undefined) {
    if (result.status === 'running') {
      lines.push(
        `The build is still running; check again with /ide build status ${buildId} or cancel with /ide build cancel ${buildId}.`,
      )
    } else {
      lines.push(`No result is available for this build (status=${String(result.status ?? 'unknown')}).`)
    }
    return lines.join('\n')
  }
  const bits: string[] = [`ok=${resultView['ok'] === true ? 'true' : 'false'}`]
  if (typeof resultView['ms'] === 'number' && Number.isFinite(resultView['ms'])) {
    bits.push(`ms=${String(resultView['ms'])}`)
  }
  if (resultView['truncated'] === true) bits.push('truncated')
  lines.push(`Result: ${bits.join(', ')}`)
  const command = isRecord(resultView['command']) ? resultView['command'] : undefined
  if (command !== undefined) {
    const label = typeof command['label'] === 'string' ? clipText(command['label'], 200) : 'command'
    const argvRaw = Array.isArray(command['argv']) ? command['argv'] : []
    const argvShown = argvRaw
      .slice(0, IDE_MAX_BUILD_COMMAND_ARGS)
      .map((arg) => clipText(String(arg), 160))
    const argv = clipText(argvShown.join(' '), 500)
    const exitCode =
      typeof command['exitCode'] === 'number' && Number.isFinite(command['exitCode'])
        ? ` exitCode=${String(command['exitCode'])}`
        : ''
    lines.push(
      `Command: ${label}${argv === '' ? '' : ` [${argv}${argvRaw.length > argvShown.length ? ', …' : ''}]`}${exitCode}`,
    )
  }
  if (typeof resultView['reason'] === 'string' && resultView['reason'] !== '') {
    lines.push(`Reason: ${clipText(resultView['reason'], 500)}`)
  }
  const diagnostics = Array.isArray(resultView['diagnostics']) ? resultView['diagnostics'] : []
  if (diagnostics.length > 0) {
    const shownDiagnostics = diagnostics.slice(0, IDE_MAX_BUILD_DIAGNOSTICS_SHOWN)
    lines.push(
      `Diagnostics (${String(diagnostics.length)}` +
        `${diagnostics.length > shownDiagnostics.length ? `, first ${String(shownDiagnostics.length)} shown` : ''}; 1-based positions):`,
    )
    for (let index = 0; index < shownDiagnostics.length; index += 1) {
      const raw = shownDiagnostics[index]
      if (!isRecord(raw)) continue
      const uri = typeof raw['uri'] === 'string' ? raw['uri'] : '?'
      const location = diagnosticDisplayPath(root, uri)
      const range = isRecord(raw['range']) ? raw['range'] : {}
      const start = isRecord(range['start']) ? range['start'] : {}
      const line =
        typeof start['line'] === 'number' && Number.isFinite(start['line']) ? start['line'] + 1 : 1
      const column =
        typeof start['character'] === 'number' && Number.isFinite(start['character'])
          ? start['character'] + 1
          : 1
      const severity = typeof raw['severity'] === 'string' ? raw['severity'] : 'error'
      const message = clipText(
        typeof raw['message'] === 'string' ? raw['message'] : '',
        IDE_MAX_MESSAGE_CHARS,
      )
      const tags: string[] = []
      if (typeof raw['source'] === 'string' && raw['source'] !== '') tags.push(raw['source'])
      if (typeof raw['code'] === 'string' || typeof raw['code'] === 'number') {
        tags.push(String(raw['code']))
      }
      if (typeof raw['providerId'] === 'string' && raw['providerId'] !== '') {
        tags.push(raw['providerId'])
      }
      const suffix = tags.length > 0 ? ` (${clipText(tags.join(' '), 120)})` : ''
      lines.push(
        `${String(index + 1)}. ${location}:${String(line)}:${String(column)} ${severity}: ${message}${suffix}`,
      )
    }
    if (diagnostics.length > shownDiagnostics.length) {
      lines.push(`... ${String(diagnostics.length - shownDiagnostics.length)} more diagnostic(s) not shown.`)
    }
  }
  formatCompileOutput(
    lines,
    'Initial log',
    typeof resultView['initialLog'] === 'string' ? resultView['initialLog'] : undefined,
    IDE_MAX_BUILD_INITIAL_LOG_CHARS,
    IDE_MAX_BUILD_INITIAL_LOG_LINES,
  )
  formatCompileOutput(
    lines,
    'Output',
    typeof resultView['output'] === 'string' ? resultView['output'] : undefined,
    IDE_MAX_BUILD_OUTPUT_CHARS,
    IDE_MAX_BUILD_OUTPUT_LINES,
  )
  const truncatedFields = Array.isArray(resultView['truncatedFields'])
    ? resultView['truncatedFields'].filter((field): field is string => typeof field === 'string')
    : []
  if (truncatedFields.length > 0) {
    lines.push(`Truncated fields: ${clipText(truncatedFields.slice(0, 20).join(', '), 300)}`)
  }
  return joinCappedLines(
    lines,
    IDE_MAX_COMMAND_OUTPUT_CHARS,
    '... (summary shortened; read the build result with fewer diagnostics or a narrower request)',
  )
}

/**
 * 格式化 `/ide build cancel <buildId>` 的输出。
 * @param root - 当前会话工作区根。
 * @param buildId - 用户提供的 buildId。
 * @param result - `devtoolsBuildAgent.compileCancel()` 结果。
 * @returns 有界的英文文本。
 */
export function formatBuildCancel(
  root: string,
  buildId: string,
  result: IdeBuildCompileCancelResult,
): string {
  const lines: string[] = [`Workspace root: ${root}`]
  const displayId = clipText(buildId === '' ? '?' : buildId, 160)
  if (!result.ok) {
    lines.push(formatFailureDetail(`Could not cancel build ${displayId}`, result.failure))
    lines.push(
      `Check /ide build status ${displayId} to see whether the build is still running, or start a build with /ide build compile ...`,
    )
    return lines.join('\n')
  }
  if (result.cancelled) {
    lines.push(
      `Cancellation requested for build ${displayId}. The build may still finish as done or failed if the adapter ignores cancellation; ` +
        `check /ide build status ${displayId} for the final status.`,
    )
  } else {
    lines.push(
      `Build ${displayId} was not running (already finished or cancelled); nothing was cancelled. ` +
        `Check /ide build status ${displayId} for the final result.`,
    )
  }
  return lines.join('\n')
}

// ───────────────────────────── /ide test ─────────────────────────────

interface TestTreeState {
  nodes: number
  truncated: boolean
  seen: Set<object>
}

/**
 * 递归渲染测试树（有界节点数 / 深度，防循环引用）。
 * @param lines - 输出行缓冲区。
 * @param rawItems - 子节点数组（未知形状容错）。
 * @param depth - 当前深度（0 = provider 的顶层项）。
 * @param state - 节点预算与 seen 集合。
 */
function appendTestItemLines(
  lines: string[],
  rawItems: unknown,
  depth: number,
  state: TestTreeState,
): void {
  if (!Array.isArray(rawItems)) return
  for (const entry of rawItems) {
    if (state.nodes >= IDE_MAX_TEST_NODES_PER_PROVIDER) {
      state.truncated = true
      break
    }
    if (!isRecord(entry)) continue
    if (state.seen.has(entry)) {
      state.truncated = true
      continue
    }
    if (depth > IDE_MAX_TEST_DEPTH) {
      state.truncated = true
      continue
    }
    state.seen.add(entry)
    const idRaw = textOf(entry['id'])
    if (idRaw === undefined || idRaw.trim() === '') continue
    state.nodes += 1
    const id = clipText(idRaw, 500)
    const labelRaw = textOf(entry['label'])
    const label = labelRaw !== undefined && labelRaw !== '' ? clipText(labelRaw, 200) : id
    const kindRaw = textOf(entry['kind'])
    const kind = kindRaw !== undefined && kindRaw !== '' ? clipText(kindRaw, 50) : 'item'
    const idSuffix = id === label ? '' : ` [id: ${id}]`
    const uriRaw = textOf(entry['uri'])
    const uri = uriRaw !== undefined && uriRaw !== '' ? ` (${clipText(uriRaw, 300)})` : ''
    const debug = entry['debug'] === true ? ' [debug]' : ''
    lines.push(`${'  '.repeat(depth + 1)}- ${kind}: ${label}${idSuffix}${uri}${debug}`)
    const children = entry['children']
    if (Array.isArray(children) && children.length > 0) {
      if (depth >= IDE_MAX_TEST_DEPTH) state.truncated = true
      else appendTestItemLines(lines, children, depth + 1, state)
    }
  }
}

/**
 * 格式化 `/ide test list` 的输出（provider / 测试树 / issues 均有界）。
 * @param root - 当前会话工作区根。
 * @param view - `runs.testDiscover()` 返回的发现视图。
 * @param filter - 本次查询过滤条件（仅用于展示）。
 * @returns 有界的英文文本。
 */
export function formatTestDiscovery(
  root: string,
  view: IdeTestDiscoveryView,
  filter: { readonly path?: string | undefined; readonly languageId?: string | undefined } = {},
): string {
  const rawView: unknown = view
  const providersRaw =
    isRecord(rawView) && Array.isArray(rawView['providers']) ? rawView['providers'] : []
  const issuesRaw = isRecord(rawView) && Array.isArray(rawView['issues']) ? rawView['issues'] : []
  const lines: string[] = [`Workspace root: ${root}`]
  const filterBits: string[] = []
  if (filter.path !== undefined && filter.path !== '') {
    filterBits.push(`path "${clipText(filter.path, 240)}"`)
  }
  if (filter.languageId !== undefined && filter.languageId !== '') {
    filterBits.push(`language "${clipText(filter.languageId, 80)}"`)
  }
  lines.push(
    `Test discovery${filterBits.length > 0 ? ` (${filterBits.join(', ')})` : ''}: ${String(providersRaw.length)} provider(s).`,
  )
  if (providersRaw.length === 0 && issuesRaw.length === 0) {
    lines.push(
      'No test providers were discovered for this workspace. Install or enable a language plugin that provides tests, ' +
        'or pass a different path/languageId.',
    )
  } else {
    let truncated = false
    const shownProviders = providersRaw.slice(0, IDE_MAX_TEST_PROVIDERS_SHOWN)
    if (providersRaw.length > shownProviders.length) truncated = true
    for (const rawProvider of shownProviders) {
      if (!isRecord(rawProvider)) continue
      const providerIdRaw = textOf(rawProvider['providerId'])
      if (providerIdRaw === undefined || providerIdRaw.trim() === '') continue
      const providerId = clipText(providerIdRaw.trim(), 200)
      const labelRaw = textOf(rawProvider['label'])
      const label =
        labelRaw !== undefined && labelRaw !== '' && labelRaw !== providerIdRaw
          ? ` (${clipText(labelRaw, 200)})`
          : ''
      const itemsRaw = Array.isArray(rawProvider['items']) ? rawProvider['items'] : []
      lines.push(`Provider ${providerId}${label}: ${String(itemsRaw.length)} top-level item(s)`)
      if (itemsRaw.length === 0) {
        lines.push('  (no tests discovered)')
      } else {
        const state: TestTreeState = { nodes: 0, truncated: false, seen: new Set<object>() }
        appendTestItemLines(lines, itemsRaw, 0, state)
        if (state.truncated) truncated = true
      }
    }
    if (issuesRaw.length > 0) {
      const shownIssues = issuesRaw.slice(0, IDE_MAX_TEST_ISSUES_SHOWN)
      if (issuesRaw.length > shownIssues.length) truncated = true
      lines.push(
        `Issues (${String(issuesRaw.length)}${issuesRaw.length > shownIssues.length ? `, first ${String(shownIssues.length)} shown` : ''}):`,
      )
      for (const rawIssue of shownIssues) {
        if (!isRecord(rawIssue)) continue
        const codeRaw = textOf(rawIssue['code'])
        const code = codeRaw !== undefined && codeRaw !== '' ? clipText(codeRaw, 100) : 'issue'
        const message = clipText(textOf(rawIssue['message']) ?? '', IDE_MAX_MESSAGE_CHARS)
        const providerRaw = textOf(rawIssue['providerId'])
        const providerPrefix =
          providerRaw !== undefined && providerRaw !== '' ? `${clipText(providerRaw, 200)} ` : ''
        lines.push(`- ${providerPrefix}${code}: ${message}`)
      }
    }
    if (truncated) lines.push('Output was truncated; narrow with a path or languageId to see more.')
  }
  lines.push('Next: /ide test run <providerId> [items...] (omit items to run the whole provider).')
  return joinCappedLines(
    lines,
    IDE_MAX_COMMAND_OUTPUT_CHARS,
    '... (summary shortened; narrow the request to see more)',
  )
}

/**
 * 格式化 `/ide test run <providerId> [items...]` 的启动结果。
 * @param root - 当前会话工作区根。
 * @param value - `IdeTestRunStore.start()` 的返回值。
 * @returns 有界的英文文本。
 */
export function formatTestRunStart(root: string, value: IdeTestRunStartValue): string {
  const lines: string[] = [`Workspace root: ${root}`]
  if (!value.ok) {
    lines.push(formatFailureDetail('Could not start test run', value.failure))
    lines.push('Run /ide test list to check available providers, then retry /ide test run <providerId> [items...].')
    return lines.join('\n')
  }
  const runId = value.runId === undefined || value.runId === '' ? '?' : clipText(value.runId, 200)
  const providerId =
    value.providerId === undefined || value.providerId === ''
      ? '?'
      : clipText(value.providerId, 200)
  const target =
    value.itemCount === undefined || value.itemCount === 0
      ? 'all tests for the provider'
      : `${String(value.itemCount)} item(s)`
  lines.push(
    `Started test run ${runId} (provider ${providerId}, target: ${target}, status ${value.status ?? 'running'}).`,
  )
  lines.push(
    `The tests run in the background. Check progress and bounded results with /ide test result ${runId}, ` +
      `or cancel with /ide test cancel ${runId}.`,
  )
  return lines.join('\n')
}

/**
 * 把多行输出尾巴按行数上限渲染到输出行中。
 * @param lines - 输出行缓冲区。
 * @param raw - 原始多行文本。
 * @param label - 标题行（可选）。
 * @param indent - 每行前缀。
 * @param maxLines - 最多展示的行数（保留尾部）。
 */
function appendBoundedBlockLines(
  lines: string[],
  raw: string,
  label: string | undefined,
  indent: string,
  maxLines: number,
): void {
  const normalized = raw.replace(/\r\n?/gu, '\n').trimEnd()
  if (normalized === '') return
  let split = normalized.split('\n')
  let omitted = 0
  if (split.length > maxLines) {
    omitted = split.length - maxLines
    split = split.slice(split.length - maxLines)
  }
  if (label !== undefined) lines.push(label)
  // 调用方已限制整块字符数 / 行数，这里保留行内容（仅去尾部 CR）。
  for (const line of split) lines.push(`${indent}${line.replace(/\r/gu, '').trimEnd()}`)
  if (omitted > 0) lines.push(`${indent}... ${String(omitted)} earlier line(s) not shown`)
}

/**
 * 格式化 `/ide test result <runId>` 的输出（计数、前几条失败、输出尾巴均有界）。
 * @param root - 当前会话工作区根。
 * @param value - `IdeTestRunStore.result()` 的返回值。
 * @returns 有界的英文文本。
 */
export function formatTestResult(root: string, value: IdeTestRunValue): string {
  const lines: string[] = [`Workspace root: ${root}`]
  const displayRunId = clipText(value.runId === '' ? '?' : value.runId, 200)
  if (!value.ok) {
    lines.push(formatFailureDetail(`Could not read test run ${displayRunId}`, value.failure))
    lines.push(
      'Start a run with /ide test run <providerId> [items...]; handles are only visible in the session that started them.',
    )
    return lines.join('\n')
  }
  const providerId =
    value.providerId === undefined || value.providerId === ''
      ? '?'
      : clipText(value.providerId, 200)
  if (value.status === 'running') {
    lines.push(
      `Test run ${displayRunId} (provider ${providerId}) is still running. ` +
        `Check again with /ide test result ${displayRunId}, or cancel with /ide test cancel ${displayRunId}.`,
    )
    return lines.join('\n')
  }
  lines.push(`Test run ${displayRunId} (provider ${providerId}): ${value.status ?? 'done'}.`)
  if (value.counts !== undefined) {
    const counts = value.counts
    const duration =
      value.durationMs === undefined ? '' : ` Duration: ${String(Math.round(value.durationMs))} ms.`
    lines.push(
      `Counts: passed ${String(counts.passed)}, failed ${String(counts.failed)}, ` +
        `skipped ${String(counts.skipped)}, cancelled ${String(counts.cancelled)}, total ${String(counts.total)}.${duration}`,
    )
  }
  if (value.failure !== undefined) {
    const code =
      value.failure.code !== undefined && value.failure.code !== ''
        ? clipText(value.failure.code, 100)
        : 'error'
    const message =
      value.failure.message !== undefined && value.failure.message !== ''
        ? clipText(value.failure.message, 500)
        : 'unknown error'
    lines.push(`Run failure (${code}): ${message}`)
  }
  if (value.truncated === true) {
    lines.push('(Output was truncated; counts cover all test results, only summarized details are shown.)')
  }
  const failures = Array.isArray(value.failures) ? value.failures : []
  if (failures.length > 0) {
    const header =
      value.failuresTruncated === true
        ? `Failures (first ${String(failures.length)}; more omitted):`
        : `Failures (${String(failures.length)}):`
    lines.push(header)
    for (const failure of failures) {
      if (!isRecord(failure)) continue
      const idRaw = textOf(failure['id'])
      const id = idRaw !== undefined && idRaw !== '' ? clipText(idRaw, 500) : 'unknown'
      const failureRecord = isRecord(failure['failure']) ? failure['failure'] : undefined
      const failureMessage =
        failureRecord !== undefined ? textOf(failureRecord['message']) : undefined
      const message = failureMessage ?? textOf(failure['message'])
      lines.push(
        `- ${id}${message === undefined || message === '' ? '' : `: ${clipText(message, IDE_MAX_MESSAGE_CHARS)}`}`,
      )
      const outputTail = textOf(failure['outputTail'])
      if (outputTail !== undefined && outputTail !== '') {
        appendBoundedBlockLines(
          lines,
          outputTail,
          '  output tail:',
          '  ',
          IDE_MAX_TEST_FAILURE_OUTPUT_LINES,
        )
      }
    }
  }
  const outputTail = textOf(value.outputTail)
  if (outputTail !== undefined && outputTail !== '') {
    const note = value.outputTailTruncated === true ? ' (truncated)' : ''
    appendBoundedBlockLines(
      lines,
      outputTail,
      `Output tail${note}:`,
      '  ',
      IDE_MAX_TEST_OUTPUT_LINES,
    )
  }
  return joinCappedLines(
    lines,
    IDE_MAX_COMMAND_OUTPUT_CHARS,
    '... (summary shortened; rerun narrower items to see more)',
  )
}

/**
 * 格式化 `/ide test cancel <runId>` 的输出。
 * @param root - 当前会话工作区根。
 * @param runId - 用户提供的 runId。
 * @param value - `IdeTestRunStore.cancel()` 的返回值。
 * @returns 有界的英文文本。
 */
export function formatTestCancel(root: string, runId: string, value: IdeTestCancelValue): string {
  const lines: string[] = [`Workspace root: ${root}`]
  const displayRunId = clipText(runId === '' ? '?' : runId, 200)
  if (!value.ok) {
    lines.push(formatFailureDetail(`Could not cancel test run ${displayRunId}`, value.failure))
    lines.push(
      `Check /ide test result ${displayRunId} for runs started in this session, or start a run with /ide test run <providerId> [items...].`,
    )
    return lines.join('\n')
  }
  if (value.cancelled) {
    lines.push(
      `Cancellation requested for test run ${displayRunId}. Check /ide test result ${displayRunId} to confirm the final status.`,
    )
    return lines.join('\n')
  }
  if (value.status !== undefined && value.status !== 'running') {
    lines.push(
      `Test run ${displayRunId} is not running (status: ${value.status}); nothing was cancelled. ` +
        `Read the result with /ide test result ${displayRunId}.`,
    )
    return lines.join('\n')
  }
  lines.push(
    `No active test run ${displayRunId} was cancelled — it may have just finished. ` +
      `Check /ide test result ${displayRunId} for the final status.`,
  )
  return lines.join('\n')
}
