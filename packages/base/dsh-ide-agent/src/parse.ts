/**
 * `/ide` 命令语法解析（纯函数，无副作用）。
 *
 * 语法：
 *   /ide [help]
 *   /ide status
 *   /ide problems [path]
 *   /ide lsp status
 *   /ide lsp logs <providerId> [lines]
 *   /ide lsp restart <providerId>
 *   /ide lsp stop <providerId>
 *   /ide build [modules] [path]
 *   /ide build modules [path]
 *   /ide build classpath [--unit <unit> | --path <path>]
 *   /ide build compile [--unit <unit> | --path <path>]
 *   /ide build status <buildId>
 *   /ide build cancel <buildId>
 *   /ide test list [path] [languageId]
 *   /ide test list [--path <path>] [--language <languageId>]
 *   /ide test run <providerId> [items...]
 *   /ide test result <runId>
 *   /ide test cancel <runId>
 *
 * 参数按空白切分，支持单/双引号包围含空格的路径；不处理反斜杠转义
 * （Windows 路径里的 `\` 原样保留，由 `workspaceRelativeOf` 归一）。
 */

/** 命令名（不带前导斜杠）。 */
export const IDE_COMMAND_NAME = 'ide'

/** 命令发现描述（英文，宿主 UI 展示）。 */
export const IDE_COMMAND_DESCRIPTION = 'Inspect IDE diagnostics, language servers, builds, and tests'

/** 输入提示（宿主输入框占位）。 */
export const IDE_COMMAND_HINT =
  'status | problems [path] | lsp status|logs|restart|stop ... | build ... | test ... | help'

/** `lsp logs` 默认显示的行数。 */
export const IDE_LOG_LINES_DEFAULT = 40

/** `lsp logs` 允许的最大行数。 */
export const IDE_LOG_LINES_MAX = 200

/** 解析后的 `/ide` 子命令。 */
export type IdeParsedCommand =
  | { readonly kind: 'help' }
  | { readonly kind: 'status' }
  | { readonly kind: 'problems'; readonly path?: string | undefined }
  | { readonly kind: 'lsp-status' }
  | { readonly kind: 'lsp-logs'; readonly providerId: string; readonly lines: number }
  | { readonly kind: 'lsp-restart'; readonly providerId: string }
  | { readonly kind: 'lsp-stop'; readonly providerId: string }
  | { readonly kind: 'build-modules'; readonly path?: string | undefined }
  | { readonly kind: 'build-classpath'; readonly unit?: string | undefined; readonly path?: string | undefined }
  | { readonly kind: 'build-compile'; readonly unit?: string | undefined; readonly path?: string | undefined }
  | { readonly kind: 'build-status'; readonly buildId: string }
  | { readonly kind: 'build-cancel'; readonly buildId: string }
  | { readonly kind: 'test-list'; readonly path?: string | undefined; readonly languageId?: string | undefined }
  | { readonly kind: 'test-run'; readonly providerId: string; readonly items: readonly string[] }
  | { readonly kind: 'test-result'; readonly runId: string }
  | { readonly kind: 'test-cancel'; readonly runId: string }

/** 解析结果。 */
export type IdeParseResult =
  | { readonly ok: true; readonly command: IdeParsedCommand }
  | { readonly ok: false; readonly message: string }

/** 词法拆分结果。 */
export type IdeTokenizeResult =
  | { readonly ok: true; readonly tokens: string[] }
  | { readonly ok: false; readonly message: string }

/**
 * 把 `rawInput` 拆成参数 token（支持引号）。
 * @param rawInput - 命令名之后的原始输入。
 * @returns token 列表或未闭合引号的错误。
 */
export function tokenizeIdeInput(rawInput: string): IdeTokenizeResult {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | undefined
  let started = false
  for (let index = 0; index < rawInput.length; index += 1) {
    const char = rawInput.charAt(index)
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined
        continue
      }
      current += char
      started = true
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (/\s/u.test(char)) {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += char
    started = true
  }
  if (quote !== undefined) return { ok: false, message: 'Unclosed quote in /ide arguments.' }
  if (started) tokens.push(current)
  return { ok: true, tokens }
}

/**
 * 解析 `/ide` 的原始输入。
 * @param rawInput - `ide` 之后的原始输入（可含前导空白）。
 * @returns 子命令或可读的用法错误。
 */
export function parseIdeCommand(rawInput: string): IdeParseResult {
  const tokenized = tokenizeIdeInput(rawInput)
  if (!tokenized.ok) return { ok: false, message: `${tokenized.message} Run /ide help for usage.` }
  const tokens = tokenized.tokens
  const head = tokens[0]
  if (head === undefined || head === 'help') return { ok: true, command: { kind: 'help' } }
  const rest = tokens.slice(1)
  if (head === 'status') {
    const bad = expectNoArgs('status', rest)
    if (bad !== undefined) return bad
    return { ok: true, command: { kind: 'status' } }
  }
  if (head === 'problems') {
    if (rest.length > 1) {
      return usageError('Too many arguments for /ide problems. Usage: /ide problems [path].')
    }
    const path = rest[0]
    return {
      ok: true,
      command: path === undefined ? { kind: 'problems' } : { kind: 'problems', path },
    }
  }
  if (head === 'lsp') return parseLsp(rest)
  if (head === 'build') return parseBuild(rest)
  if (head === 'test') return parseTest(rest)
  return usageError(`Unknown /ide subcommand "${head}". Run /ide help for usage.`)
}

/**
 * 解析 `lsp` 子命令。
 * @param rest - `lsp` 之后的 token。
 * @returns 解析结果。
 */
function parseLsp(rest: readonly string[]): IdeParseResult {
  const sub = rest[0]
  if (sub === undefined) {
    return usageError(
      'Missing /ide lsp subcommand. Use: /ide lsp status | logs <providerId> [lines] | restart <providerId> | stop <providerId>.',
    )
  }
  const args = rest.slice(1)
  if (sub === 'status') {
    const bad = expectNoArgs('lsp status', args)
    if (bad !== undefined) return bad
    return { ok: true, command: { kind: 'lsp-status' } }
  }
  if (sub === 'logs') {
    const providerId = args[0]
    if (providerId === undefined || providerId.trim() === '') {
      return usageError('Usage: /ide lsp logs <providerId> [lines].')
    }
    if (args.length > 2) {
      return usageError('Too many arguments for /ide lsp logs. Usage: /ide lsp logs <providerId> [lines].')
    }
    const rawLines = args[1]
    let lines = IDE_LOG_LINES_DEFAULT
    if (rawLines !== undefined) {
      if (!/^\d+$/u.test(rawLines)) {
        return usageError(
          `Log line count must be an integer between 1 and ${String(IDE_LOG_LINES_MAX)}: "${rawLines}".`,
        )
      }
      lines = Number(rawLines)
      if (!Number.isSafeInteger(lines) || lines < 1 || lines > IDE_LOG_LINES_MAX) {
        return usageError(`Log line count must be an integer between 1 and ${String(IDE_LOG_LINES_MAX)}.`)
      }
    }
    return { ok: true, command: { kind: 'lsp-logs', providerId, lines } }
  }
  if (sub === 'restart' || sub === 'stop') {
    const providerId = args[0]
    if (providerId === undefined || providerId.trim() === '') {
      return usageError(`Usage: /ide lsp ${sub} <providerId>.`)
    }
    if (args.length > 1) {
      return usageError(`Too many arguments for /ide lsp ${sub}. Usage: /ide lsp ${sub} <providerId>.`)
    }
    return {
      ok: true,
      command: sub === 'restart' ? { kind: 'lsp-restart', providerId } : { kind: 'lsp-stop', providerId },
    }
  }
  return usageError(
    `Unknown /ide lsp subcommand "${sub}". Use: /ide lsp status | logs <providerId> [lines] | restart <providerId> | stop <providerId>.`,
  )
}

/** `/ide build` 的用法摘要（解析错误复用）。 */
const BUILD_USAGE =
  '/ide build [modules [path]] | classpath [--unit <unit> | --path <path>] | compile [--unit <unit> | --path <path>] | status <buildId> | cancel <buildId>.'

/** `/ide test` 的用法摘要（解析错误复用）。 */
const TEST_USAGE =
  '/ide test list [path] [languageId] | run <providerId> [items...] | result <runId> | cancel <runId>.'

/**
 * 解析 `build` 子命令。
 * @param rest - `build` 之后的 token。
 * @returns 解析结果。
 */
function parseBuild(rest: readonly string[]): IdeParseResult {
  const sub = rest[0]
  if (sub === undefined) return { ok: true, command: { kind: 'build-modules' } }
  const args = rest.slice(1)
  if (sub === 'modules') {
    if (args.length > 1) {
      return usageError('Too many arguments for /ide build modules. Usage: /ide build [modules] [path].')
    }
    const rawPath = args[0]
    if (rawPath === undefined) return { ok: true, command: { kind: 'build-modules' } }
    const path = rawPath.trim()
    if (path === '') {
      return usageError('Path must not be empty. Usage: /ide build modules [path].')
    }
    return { ok: true, command: { kind: 'build-modules', path } }
  }
  if (sub === 'classpath' || sub === 'compile') {
    return parseBuildSelector(sub, args)
  }
  if (sub === 'status' || sub === 'cancel') {
    const buildId = args[0]
    if (buildId === undefined || buildId.trim() === '') {
      return usageError(`Usage: /ide build ${sub} <buildId>.`)
    }
    if (args.length > 1) {
      return usageError(`Too many arguments for /ide build ${sub}. Usage: /ide build ${sub} <buildId>.`)
    }
    return {
      ok: true,
      command:
        sub === 'status'
          ? { kind: 'build-status', buildId: buildId.trim() }
          : { kind: 'build-cancel', buildId: buildId.trim() },
    }
  }
  return usageError(`Unknown /ide build subcommand "${sub}". Use: ${BUILD_USAGE}`)
}

/**
 * 解析 `build classpath|compile` 的 `--unit` / `--path` 选择器。
 * @param sub - `classpath` 或 `compile`。
 * @param args - 子命令之后的 token。
 * @returns 解析结果。
 */
function parseBuildSelector(sub: 'classpath' | 'compile', args: readonly string[]): IdeParseResult {
  let unit: string | undefined
  let path: string | undefined
  const usage = `Usage: /ide build ${sub} [--unit <unit> | --path <path>].`
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? ''
    let flag: '--unit' | '--path' | undefined
    let value: string | undefined
    if (token === '--unit' || token === '--path') {
      flag = token
      const next = args[index + 1]
      if (next === undefined || next.startsWith('--')) {
        return usageError(`Missing value for ${token} in /ide build ${sub}. ${usage}`)
      }
      value = next
      index += 1
    } else if (token.startsWith('--unit=')) {
      flag = '--unit'
      value = token.slice('--unit='.length)
    } else if (token.startsWith('--path=')) {
      flag = '--path'
      value = token.slice('--path='.length)
    } else {
      return usageError(`Unexpected argument for /ide build ${sub}: "${token}". ${usage}`)
    }
    const trimmed = value.trim()
    if (trimmed === '') {
      return usageError(`Missing value for ${flag} in /ide build ${sub}. ${usage}`)
    }
    if (flag === '--unit') {
      if (unit !== undefined) return usageError(`Duplicate --unit for /ide build ${sub}. ${usage}`)
      unit = trimmed
    } else {
      if (path !== undefined) return usageError(`Duplicate --path for /ide build ${sub}. ${usage}`)
      path = trimmed
    }
  }
  if (unit !== undefined && path !== undefined) {
    return usageError(`Use either --unit or --path for /ide build ${sub}, not both. ${usage}`)
  }
  const selector = {
    ...(unit === undefined ? {} : { unit }),
    ...(path === undefined ? {} : { path }),
  }
  return {
    ok: true,
    command: sub === 'classpath' ? { kind: 'build-classpath', ...selector } : { kind: 'build-compile', ...selector },
  }
}

/**
 * 解析 `test` 子命令。
 * @param rest - `test` 之后的 token。
 * @returns 解析结果。
 */
function parseTest(rest: readonly string[]): IdeParseResult {
  const sub = rest[0]
  if (sub === undefined) return usageError(`Missing /ide test subcommand. Use: ${TEST_USAGE}`)
  const args = rest.slice(1)
  if (sub === 'list') return parseTestList(args)
  if (sub === 'run') {
    const providerIdRaw = args[0]
    if (providerIdRaw === undefined || providerIdRaw.trim() === '') {
      return usageError('Usage: /ide test run <providerId> [items...].')
    }
    const parsedItems = parseTestItems(args.slice(1))
    if (!parsedItems.ok) return usageError(parsedItems.message)
    return {
      ok: true,
      command: { kind: 'test-run', providerId: providerIdRaw.trim(), items: parsedItems.items },
    }
  }
  if (sub === 'result' || sub === 'cancel') {
    const runId = args[0]
    if (runId === undefined || runId.trim() === '') {
      return usageError(`Usage: /ide test ${sub} <runId>.`)
    }
    if (args.length > 1) {
      return usageError(`Too many arguments for /ide test ${sub}. Usage: /ide test ${sub} <runId>.`)
    }
    return {
      ok: true,
      command:
        sub === 'result'
          ? { kind: 'test-result', runId: runId.trim() }
          : { kind: 'test-cancel', runId: runId.trim() },
    }
  }
  return usageError(`Unknown /ide test subcommand "${sub}". Use: ${TEST_USAGE}`)
}

/**
 * 解析 `test list` 的可选 `path` / `languageId`：支持位置参数，也支持显式
 * `--path <path>` / `--language <languageId>`（`--path=...` 同义）。
 * @param args - `list` 之后的 token。
 * @returns 解析结果。
 */
function parseTestList(args: readonly string[]): IdeParseResult {
  let path: string | undefined
  let languageId: string | undefined
  const usesFlags = args.some((token) => token.startsWith('--'))
  const usage = 'Usage: /ide test list [path] [languageId] (or --path <path> --language <languageId>).'
  if (!usesFlags) {
    if (args.length > 2) return usageError(`Too many arguments for /ide test list. ${usage}`)
    const rawPath = args[0]
    const rawLanguage = args[1]
    if (rawPath !== undefined) {
      if (rawPath.trim() === '') return usageError(`Path must not be empty. ${usage}`)
      path = rawPath
    }
    if (rawLanguage !== undefined) {
      if (rawLanguage.trim() === '') return usageError(`Language id must not be empty. ${usage}`)
      languageId = rawLanguage.trim()
    }
    return {
      ok: true,
      command: {
        kind: 'test-list',
        ...(path === undefined ? {} : { path }),
        ...(languageId === undefined ? {} : { languageId }),
      },
    }
  }
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? ''
    let flag: '--path' | '--language' | undefined
    let value: string | undefined
    if (token === '--path' || token === '--language') {
      flag = token
      const next = args[index + 1]
      if (next === undefined || next.startsWith('--')) {
        return usageError(`Missing value for ${token} in /ide test list. ${usage}`)
      }
      value = next
      index += 1
    } else if (token.startsWith('--path=')) {
      flag = '--path'
      value = token.slice('--path='.length)
    } else if (token.startsWith('--language=')) {
      flag = '--language'
      value = token.slice('--language='.length)
    } else {
      return usageError(
        `Unexpected argument for /ide test list: "${token}". Do not mix positional arguments and --path/--language. ${usage}`,
      )
    }
    const trimmed = value.trim()
    if (trimmed === '') {
      return usageError(`Missing value for ${flag} in /ide test list. ${usage}`)
    }
    if (flag === '--path') {
      if (path !== undefined) return usageError(`Duplicate --path for /ide test list. ${usage}`)
      path = trimmed
    } else {
      if (languageId !== undefined) return usageError(`Duplicate --language for /ide test list. ${usage}`)
      languageId = trimmed
    }
  }
  return {
    ok: true,
    command: {
      kind: 'test-list',
      ...(path === undefined ? {} : { path }),
      ...(languageId === undefined ? {} : { languageId }),
    },
  }
}

/**
 * 解析测试 item 列表：每个参数可以是单个 item id，也可以是逗号分隔的多个 id；
 * 重复项按首次出现去重。空参数 / 只有逗号的参数报用法错误（避免误跑整个 provider）。
 * @param rawItems - item 参数 token。
 * @returns 去重后的 item id 列表或用法错误。
 */
function parseTestItems(
  rawItems: readonly string[],
): { readonly ok: true; readonly items: string[] } | { readonly ok: false; readonly message: string } {
  const items: string[] = []
  const seen = new Set<string>()
  for (const raw of rawItems) {
    let found = false
    for (const segment of raw.split(',')) {
      const id = segment.trim()
      if (id === '') continue
      found = true
      if (!seen.has(id)) {
        seen.add(id)
        items.push(id)
      }
    }
    if (!found) {
      return {
        ok: false,
        message:
          'Test item ids must be non-empty. Pass item ids separated by spaces or commas, or omit items to run the whole provider.',
      }
    }
  }
  return { ok: true, items }
}

/**
 * 拒绝多余参数。
 * @param command - 用于错误文案的子命令名。
 * @param args - 剩余 token。
 * @returns 有参数时返回用法错误。
 */
function expectNoArgs(command: string, args: readonly string[]): IdeParseResult | undefined {
  if (args.length === 0) return undefined
  return usageError(`Unexpected argument for /ide ${command}: ${args.join(' ')}. Run /ide help for usage.`)
}

/**
 * 构造用法错误。
 * @param message - 错误文案。
 * @returns 失败的解析结果。
 */
function usageError(message: string): IdeParseResult {
  return { ok: false, message }
}
