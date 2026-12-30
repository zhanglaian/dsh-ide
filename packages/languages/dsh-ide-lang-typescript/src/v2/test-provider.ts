/**
 * TypeScript / JavaScript 测试 provider（`typescript#test`）：
 * Node 内置测试运行器（`node --test`）与 Vitest 的发现 / 运行。
 *
 * ## 边界
 *
 * - 进程只经宿主注入的 `ExecutionPort` 启动（`run` 用 `ctx.execution`；`discover`
 *   的 `ProviderCallContext` 没有 execution 字段，用 `ports.execution`；两者都经
 *   RoleGateway / `platform.portsFor` 按 manifest 的 `process.exec` 权限裁剪）。
 *   本文件不 import `node:child_process`、不直接 spawn、不联网下载工具链。
 * - 文件只经 `WorkspaceReadPort`（`project.read`）读取；发现不写盘。
 * - 两种真实 runner：
 *   - `node-test`（默认，零依赖）：静态读源码发现（`node --test` 没有 collect-only
 *     模式；只识别 `describe/suite/test/it` 的字面量标题，边界见 `test-source.ts`），
 *     运行用 `node --test --test-reporter=junit`，逐项结果来自真实 JUnit 输出。
 *     用例选择用 `--test-name-pattern`（Node 按套件/用例名匹配；锚定的完整标题
 *     由 `' > '` 换成空格）。`node --test` 实际跑 `.ts` 测试需要宿主 Node 的默认
 *     类型擦除（22.18+ / 24；更早版本需 `--experimental-strip-types`，provider 不
 *     自动加参数）；不支持时是运行器可读失败，不谎报通过。
 *   - `vitest`：发现用 `vitest list --json --includeTaskLocation`（既有机器可读输出；
 *     旧版不认该开关时自动去掉重试一次），运行用 `vitest run --reporter=tap` 并解析
 *     TAP 的嵌套 suite/test、`# SKIP` 与失败消息（`vitest list` 不列出 `it.skip`
 *     用例，这是 Vitest 本身行为；运行阶段 TAP 仍会带出 skipped 结果）。Vitest 命令自动从项目
 *     `node_modules/vitest/vitest.mjs` 或 `.bin/vitest` 取，最后回退到 PATH 上的
 *     `vitest`；`vitestCommand` 设置可显式覆盖（`.mjs/.js/.cjs` 用 `nodeCommand` 跑）。
 * - `runner: 'auto'`（默认）检测项目事实：有 `vitest` 依赖 / 脚本、有
 *   `vitest.config.*` 或存在 `node_modules/vitest/package.json` → vitest；否则
 *   node-test。`runner` 设置可强制指定。不虚报：显式 vitest 但缺 CLI 时是
 *   `discovery-failed` / `execution-failed` 的可读失败，不会悄悄换 runner。
 * - 发现树：文件节点 id = 工作区相对 URI（kind `file`）；suite id =
 *   `<uri>#suite:<标题链>`；用例 id = `<uri>#test:<标题链>`，标题链用 `' > '` 连接；
 *   同标题重复出现按顺序追加 `~2`、`~3`（结果映射使用同一规则）。运行输出里出现
 *   发现阶段没见过的动态 / 参数化用例时按同一 id 规则补结果（可被 `run(items)` 重跑）。
 * - 过滤：items 为空 = 全部；文件 id 运行整个文件；suite id 用锚定前缀匹配其下用例
 *   （`-t` / `--test-name-pattern`，随后按选择过滤掉 runner 多跑的用例）；用例 id
 *   精确匹配。未知 / 非法 item（非字符串、空、含 `..` 或文件不存在）不启动进程，
 *   返回 `{ status:'failed', failure:{ domain:'test', code:'invalid-request' } }`。
 * - 失败语义：单测失败只体现在 `results[].status='failed'` + message，不填整体
 *   `failure`；工具级失败（超时 / 取消 / 执行器异常 / runner 崩溃 / 非 0 退出且无
 *   失败用例结果 / 选中项没有任何输出）填 `failure` 并尽量带 `logTail`（4096 字符）。
 *   取消与超时是正常结果形状（`cancelled:true` / `code:'timeout'`），不抛。
 * - 发现 / 设置 / 端口：
 *   - 缺少 workspace 端口 → `ProviderError { domain:'permission', code:'permission-denied' }`；
 *   - Vitest 发现缺 execution 端口同上；设置 getter 抛错 → `domain:'settings',
 *     code:'invalid-settings'`；非法单字段回退选项 / 内置默认；
 *   - 发现阶段被取消抛 `ProviderError { domain:'execution', code:'cancelled' }`；
 *     runner 失败 / 无法解析输出 → `ProviderError { domain:'test', code:'discovery-failed' }`
 *     带输出尾；发现超时 → `domain:'execution', code:'timeout'`。
 * - `languageId` 不参与过滤：本包同时拥有 `javascript` 与 `typescript`，测试树是
 *   两者的完整清单（Tests 工具窗按 provider 去重，若按语言收窄会漏掉另一半）。
 * - 端口 / 设置每次调用懒读（`platform.portsFor(id)` / `platform.settingsOf(id)`）。
 */
import type {
  ExecutionPort,
  ExecutionRequest,
  ExecutionResult,
  ManifestProvider,
  ProviderCallContext,
  ProviderFailure,
  ProviderId,
  ProviderPorts,
  Range,
  SettingsSchema,
  TestDiscoverRequest,
  TestItem,
  TestProvider,
  TestResult,
  TestRunContext,
  TestRunRequest,
  TestRunResult,
  TestStatus,
  WorkspaceReadPort,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  ProviderError,
  isProviderFailure,
  makeProviderId,
  manifestProviderDescriptor,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { TYPESCRIPT_PACK_ID, TYPESCRIPT_V2_MANIFEST } from './manifest.js'
import {
  flattenParsedTestFile,
  parseNodeTestSource,
  type ParsedTestCase,
} from './test-source.js'
import {
  parseNodeJunit,
  parseVitestTap,
  type RawTestResult,
  type RawTestStatus,
} from './test-reports.js'

/** manifest / canonical id 使用的包内 provider key。 */
export const TYPESCRIPT_TEST_PROVIDER_LOCAL_ID = 'test'

/** 默认单次测试执行超时（毫秒）。 */
export const TYPESCRIPT_TEST_DEFAULT_TIMEOUT_MS = 120_000

/** 输出尾 / 失败 logTail 保留的最大字符数。 */
export const TYPESCRIPT_TEST_OUTPUT_TAIL_CHARS = 4_096

/** 发现阶段遍历的目录数上限（防止异常目录树拖死 provider）。 */
export const TYPESCRIPT_TEST_MAX_SCAN_DIRS = 2_500

/** 发现阶段收集的测试文件数上限。 */
export const TYPESCRIPT_TEST_MAX_TEST_FILES = 4_000

/** 发现阶段目录深度上限。 */
export const TYPESCRIPT_TEST_MAX_SCAN_DEPTH = 12

/** 默认设置（与 `settings/test.schema.json` 逐字一致）。 */
export const DEFAULT_TEST_SETTINGS_SCHEMA: SettingsSchema = Object.freeze({
  type: 'object',
  title: 'TypeScript tests',
  description:
    'Settings for the TypeScript / JavaScript test provider. Tests are executed through the host execution port (process.exec) with the Node.js built-in test runner or Vitest.',
  properties: {
    runner: {
      type: 'string',
      enum: ['auto', 'node-test', 'vitest'],
      default: 'auto',
      description:
        'Which test runner to use. "auto" selects Vitest when the project declares vitest (package.json dependency/script, vitest.config.*, or node_modules/vitest), otherwise the Node.js built-in test runner (node --test).',
    },
    nodeCommand: {
      type: 'string',
      default: '',
      description:
        'Node.js executable used for node --test and to launch Vitest. Empty uses the Node.js runtime that hosts the DSH IDE.',
    },
    vitestCommand: {
      type: 'string',
      default: '',
      description:
        'Vitest executable, wrapper or vitest.mjs entry. Empty auto-detects <root>/node_modules/vitest/vitest.mjs, then <root>/node_modules/.bin/vitest, then "vitest" on the execution PATH.',
    },
    extraArgs: {
      type: 'array',
      items: { type: 'string' },
      default: [],
      description:
        'Extra CLI arguments appended to both discovery and run commands (each entry is a separate argv element).',
    },
    timeoutMs: {
      type: 'number',
      default: TYPESCRIPT_TEST_DEFAULT_TIMEOUT_MS,
      description:
        'Execution timeout in milliseconds. Non-positive, non-finite or non-numeric values are ignored at runtime.',
    },
  },
  i18n: {
      "zh": {
        "title": "TypeScript 测试",
        "description": "配置 TypeScript / JavaScript 测试运行器（Node 内置测试或 Vitest）与高级参数。",
        "properties": {
          "runner": {
            "title": "测试运行器",
            "description": "自动：项目声明了 vitest 时使用 Vitest，否则使用 Node.js 内置测试运行器。",
            "enumLabels": {
              "auto": "自动",
              "node-test": "Node 内置测试",
              "vitest": "Vitest"
            }
          },
          "nodeCommand": {
            "title": "Node.js 路径",
            "description": "运行 node --test 或启动 Vitest 的 Node.js 可执行文件。留空时使用宿主 DSH IDE 的 Node.js。"
          },
          "vitestCommand": {
            "title": "Vitest 路径",
            "description": "Vitest 可执行文件、wrapper 或 vitest.mjs 入口。留空时自动查找项目 node_modules 中的 Vitest，再回退到 PATH。"
          },
          "extraArgs": {
            "title": "额外测试参数",
            "description": "同时追加到发现与运行命令，每项一个参数。"
          },
          "timeoutMs": {
            "title": "测试超时（毫秒）",
            "description": "单次测试执行的超时时间（毫秒）；非正数或非法值在运行时忽略。"
          }
        }
      }
  },
  additionalProperties: false,
} satisfies SettingsSchema)

/** 端口来源：对象、同步 getter 或异步 getter（每次调用求值）。 */
export type TypeScriptTestPortsSource = ProviderPorts | (() => ProviderPorts | Promise<ProviderPorts>)

/** 设置来源：对象、同步 getter 或异步 getter（每次调用求值）。 */
export type TypeScriptTestSettingsSource =
  | Readonly<Record<string, unknown>>
  | (() => Readonly<Record<string, unknown>> | Promise<Readonly<Record<string, unknown>>>)

/** 测试运行器。 */
export type TypeScriptTestRunner = 'node-test' | 'vitest'

/** 设置里的运行器选择（含 auto）。 */
export type TypeScriptTestRunnerSetting = 'auto' | TypeScriptTestRunner

/** `createTypeScriptTestProvider` 的选项。 */
export interface TypeScriptTestProviderOptions {
  /** canonical id 前缀；默认 `typescript`（`typescript#test`）。 */
  readonly packId?: string | undefined
  /** 宿主端口 getter（注册函数传 `() => platform.portsFor(providerId)`）；省略 = `{}`。 */
  readonly ports?: TypeScriptTestPortsSource | undefined
  /** 设置 getter（注册函数传 `() => platform.settingsOf(providerId).value`）；省略 = `{}`。 */
  readonly settings?: TypeScriptTestSettingsSource | undefined
  /** 默认覆盖（测试用；设置里的合法值优先）。 */
  readonly runner?: TypeScriptTestRunnerSetting | undefined
  readonly nodeCommand?: string | undefined
  readonly vitestCommand?: string | undefined
  readonly extraArgs?: readonly string[] | undefined
  readonly timeoutMs?: number | undefined
}

/** `createTypeScriptTestProvider` 的返回类型（`TestProvider` 的别名）。 */
export type TypeScriptTestProvider = TestProvider

interface TypeScriptTestConfig {
  readonly runner: TypeScriptTestRunnerSetting
  readonly nodeCommand: string
  readonly vitestCommand: string
  readonly extraArgs: readonly string[]
  readonly timeoutMs: number
}

// ─────────────────────────── 纯辅助 ───────────────────────────

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function stringArrayOf(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  if (!value.every((item): item is string => typeof item === 'string')) return undefined
  return [...value]
}

function positiveTimeoutOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function runnerOf(value: unknown): TypeScriptTestRunnerSetting | undefined {
  return value === 'auto' || value === 'node-test' || value === 'vitest' ? value : undefined
}

function makeFailure(
  providerId: ProviderId,
  domain: ProviderFailure['domain'],
  code: string,
  message: string,
  logTail?: string,
): ProviderFailure {
  return {
    providerId,
    domain,
    code,
    message,
    ...(logTail === undefined || logTail === '' ? {} : { logTail }),
  }
}

function withProviderId(error: ProviderError, providerId: ProviderId): ProviderError {
  if (error.failure.providerId !== undefined) return error
  return new ProviderError({ ...error.failure, providerId })
}

/** 合并 stdout / stderr（各自去掉尾部空白，非空才保留），按 stdout → stderr 排列。 */
function combineOutput(stdout: string, stderr: string): string {
  const parts: string[] = []
  const out = typeof stdout === 'string' ? stdout.trimEnd() : ''
  const err = typeof stderr === 'string' ? stderr.trimEnd() : ''
  if (out !== '') parts.push(out)
  if (err !== '') parts.push(err)
  return parts.join('\n')
}

/** 取文本最后 `limit` 个字符；空文本返回 undefined。 */
function tailText(text: string, limit: number): string | undefined {
  if (text === '') return undefined
  if (text.length <= limit) return text
  return text.slice(text.length - limit)
}

/** 失败消息里的简短输出摘要（保留末尾，压缩连续空行）。 */
function summaryTail(text: string, limit = 1_000): string {
  const trimmed = text.trim()
  if (trimmed === '') return ''
  const compact = trimmed.replace(/\n{3,}/gu, '\n\n')
  return compact.length <= limit ? compact : `…${compact.slice(compact.length - limit)}`
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, '')
}

function posixPathOf(value: string): string {
  return value.replaceAll('\\', '/')
}

function trimTrailingSlashes(value: string): string {
  let out = value
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1)
  return out
}

function joinPath(root: string, name: string): string {
  const base = root.replace(/[/\\]+$/u, '')
  return base === '' ? name : `${base}/${name}`
}

function baseNameOf(uri: string): string {
  const parts = uri.split('/')
  return parts[parts.length - 1] ?? uri
}

function safeRelativeUri(uri: string): boolean {
  if (uri.trim() === '') return false
  if (uri.startsWith('/') || uri.includes('\\')) return false
  if (/^[A-Za-z]:/u.test(uri) || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(uri)) return false
  return !uri.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
}

function stacklessFailureOf(error: unknown, providerId: ProviderId): ProviderFailure {
  if (error instanceof ProviderError) return { ...error.failure, providerId }
  if (isProviderFailure(error)) return { ...error, providerId }
  return makeFailure(
    providerId,
    'test',
    'execution-failed',
    `provider "${providerId}" could not run the test command: ${errorMessage(error)}`,
  )
}

function cancelledRunResult(
  providerId: ProviderId,
  results: readonly TestResult[],
  durationMs: number | undefined,
  outputTail: string | undefined,
): TestRunResult {
  return {
    status: 'cancelled',
    results,
    cancelled: true,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(outputTail === undefined ? {} : { outputTail }),
    failure: makeFailure(
      providerId,
      'test',
      'cancelled',
      `TypeScript test run for provider "${providerId}" was cancelled`,
      outputTail,
    ),
  }
}

function failedRunResult(
  providerId: ProviderId,
  code: string,
  message: string,
  extra: {
    readonly results?: readonly TestResult[]
    readonly durationMs?: number | undefined
    readonly outputTail?: string | undefined
    readonly domain?: ProviderFailure['domain']
  } = {},
): TestRunResult {
  return {
    status: 'failed',
    results: extra.results ?? [],
    ...(extra.durationMs === undefined ? {} : { durationMs: extra.durationMs }),
    ...(extra.outputTail === undefined ? {} : { outputTail: extra.outputTail }),
    failure: makeFailure(providerId, extra.domain ?? 'test', code, message, extra.outputTail),
  }
}

function throwIfAborted(signal: AbortSignal, providerId: ProviderId, what: string): void {
  if (signal.aborted) {
    throw new ProviderError(
      makeFailure(
        providerId,
        'execution',
        'cancelled',
        `TypeScript test ${what} for provider "${providerId}" was cancelled`,
      ),
    )
  }
}

function statusOfResults(results: readonly TestResult[]): TestStatus {
  if (results.some((entry) => entry.status === 'failed')) return 'failed'
  if (results.length > 0 && results.every((entry) => entry.status === 'skipped')) return 'skipped'
  return 'passed'
}

// ─────────────────────────── 设置 / 端口 / 描述符 ───────────────────────────

async function readSettings(
  source: TypeScriptTestSettingsSource | undefined,
  providerId: ProviderId,
): Promise<Readonly<Record<string, unknown>>> {
  if (source === undefined) return {}
  try {
    const value: unknown = typeof source === 'function' ? await source() : source
    return isRecord(value) ? value : {}
  } catch (error) {
    throw new ProviderError({
      providerId,
      domain: 'settings',
      code: 'invalid-settings',
      message: `provider "${providerId}" could not read its settings: ${errorMessage(error)}`,
      ...(error instanceof Error ? { cause: error } : {}),
    })
  }
}

async function resolvePorts(
  source: TypeScriptTestPortsSource | undefined,
  providerId: ProviderId,
): Promise<ProviderPorts> {
  if (source === undefined) return {}
  let value: unknown
  try {
    value = typeof source === 'function' ? await source() : source
  } catch (error) {
    throw new ProviderError({
      providerId,
      domain: 'permission',
      code: 'permission-denied',
      message: `provider "${providerId}" could not resolve its host ports: ${errorMessage(error)}`,
    })
  }
  return isRecord(value) ? (value as ProviderPorts) : {}
}

function resolveConfig(
  settings: Readonly<Record<string, unknown>>,
  options: TypeScriptTestProviderOptions,
): TypeScriptTestConfig {
  return {
    runner: runnerOf(settings['runner']) ?? options.runner ?? 'auto',
    nodeCommand: nonEmptyString(settings['nodeCommand']) ?? nonEmptyString(options.nodeCommand) ?? '',
    vitestCommand: nonEmptyString(settings['vitestCommand']) ?? nonEmptyString(options.vitestCommand) ?? '',
    extraArgs:
      stringArrayOf(settings['extraArgs']) ??
      (options.extraArgs === undefined ? [] : [...options.extraArgs]),
    timeoutMs:
      positiveTimeoutOf(settings['timeoutMs']) ??
      positiveTimeoutOf(options.timeoutMs) ??
      TYPESCRIPT_TEST_DEFAULT_TIMEOUT_MS,
  }
}

function manifestTestEntry(): ManifestProvider {
  const entry = TYPESCRIPT_V2_MANIFEST.providers?.find(
    (provider) => provider.id === TYPESCRIPT_TEST_PROVIDER_LOCAL_ID,
  )
  if (entry === undefined) {
    throw new Error(`TypeScript v2 manifest is missing provider "${TYPESCRIPT_TEST_PROVIDER_LOCAL_ID}"`)
  }
  return entry
}

function testDescriptorBase(packId: string): {
  readonly id: ProviderId
  readonly name: string
  readonly capabilities: readonly string[]
  readonly availability: 'auto' | 'optIn'
  readonly languages: readonly string[]
  readonly scope: 'language'
} {
  const entry = manifestTestEntry()
  const declared = manifestProviderDescriptor(TYPESCRIPT_V2_MANIFEST, entry)
  if (declared.role !== 'test' || !('capabilities' in declared)) {
    throw new Error(
      `TypeScript v2 manifest entry "${TYPESCRIPT_TEST_PROVIDER_LOCAL_ID}" must declare role "test" with capabilities`,
    )
  }
  return {
    id: makeProviderId(packId, TYPESCRIPT_TEST_PROVIDER_LOCAL_ID),
    name: declared.name,
    capabilities: [...declared.capabilities],
    availability: declared.availability ?? 'auto',
    languages: [...(declared.languages ?? ['javascript', 'typescript'])],
    scope: 'language',
  }
}

// ─────────────────────────── 工作区扫描 / runner 检测 ───────────────────────────

const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.vitest',
  '.turbo',
  '.cache',
  '.dsh',
  'target',
  'tmp',
])

async function existsSafe(workspace: WorkspaceReadPort, uri: string, root: string): Promise<boolean> {
  try {
    return await workspace.exists(uri, root)
  } catch {
    return false
  }
}

async function readFileSafe(workspace: WorkspaceReadPort, uri: string, root: string): Promise<string | undefined> {
  try {
    return await workspace.readFile(uri, root)
  } catch {
    return undefined
  }
}

async function listSafe(
  workspace: WorkspaceReadPort,
  uri: string,
  root: string,
): Promise<readonly { readonly uri: string; readonly name: string; readonly kind: string }[]> {
  try {
    return await workspace.list(uri, root)
  } catch {
    return []
  }
}

function joinUri(parent: string, name: string): string {
  return parent === '' ? name : `${parent}/${name}`
}

/** 规范化 `request.uri`：返回 undefined（不过滤）、相对路径或 null（越界 / 非法）。 */
function normalizeUriFilter(uri: unknown, root: string): string | undefined | null {
  if (typeof uri !== 'string') return undefined
  let value = uri.trim().replaceAll('\\', '/')
  if (value === '') return undefined
  while (value.startsWith('./')) value = value.slice(2)
  const rootNorm = trimTrailingSlashes(posixPathOf(root))
  if (value.startsWith('/') || /^[A-Za-z]:\//u.test(value)) {
    if (rootNorm !== '' && (value === rootNorm || value.startsWith(`${rootNorm}/`))) {
      value = value === rootNorm ? '' : value.slice(rootNorm.length + 1)
    } else {
      return null
    }
  }
  value = value.replace(/\/+$/u, '')
  if (value.split('/').some((segment) => segment === '..')) return null
  if (value === '' || value === '.') return undefined
  return value
}

const TEST_FILE_EXTENSIONS = 'js|jsx|mjs|cjs|ts|tsx|mts|cts'
const TEST_FILE_DOTTED = new RegExp(`\\.(?:test|spec)\\.(?:${TEST_FILE_EXTENSIONS})$`, 'u')
const TEST_FILE_HYPHEN = new RegExp(`[-_](?:test|spec)\\.(?:${TEST_FILE_EXTENSIONS})$`, 'u')
const TEST_FILE_PREFIX = new RegExp(`^test[-_].+\\.(?:${TEST_FILE_EXTENSIONS})$`, 'u')
const TEST_FILE_EXACT = new RegExp(`^test\\.(?:${TEST_FILE_EXTENSIONS})$`, 'u')
const SOURCE_FILE_EXT = new RegExp(`\\.(?:${TEST_FILE_EXTENSIONS})$`, 'u')
const DECLARATION_FILE = /\.d\.(?:ts|mts|cts)$/u

function isTestSourceFile(uri: string): boolean {
  const name = baseNameOf(uri)
  if (name.startsWith('.')) return false
  if (DECLARATION_FILE.test(name)) return false
  if (TEST_FILE_DOTTED.test(name) || TEST_FILE_HYPHEN.test(name) || TEST_FILE_PREFIX.test(name) || TEST_FILE_EXACT.test(name)) {
    return true
  }
  if (!SOURCE_FILE_EXT.test(name)) return false
  const segments = uri.split('/')
  return segments.slice(0, -1).some((segment) => segment === 'test' || segment === 'tests' || segment === '__tests__')
}

/** 只读工作区端口收集测试文件（BFS；跳过依赖 / 构建 / 隐藏目录）。 */
async function collectTestFiles(
  workspace: WorkspaceReadPort,
  root: string,
  filter: string | undefined,
  signal: AbortSignal,
): Promise<readonly string[]> {
  const files: string[] = []
  const seen = new Set<string>()
  const queue: { readonly uri: string; readonly depth: number }[] = [{ uri: '', depth: 0 }]
  let visited = 0
  while (queue.length > 0) {
    if (signal.aborted) return []
    const current = queue.shift()!
    visited += 1
    if (visited > TYPESCRIPT_TEST_MAX_SCAN_DIRS) break
    const entries = await listSafe(workspace, current.uri, root)
    for (const entry of entries) {
      if (files.length >= TYPESCRIPT_TEST_MAX_TEST_FILES) break
      const uri = joinUri(current.uri, entry.name)
      if (entry.kind === 'directory') {
        if (SKIPPED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
        if (current.depth >= TYPESCRIPT_TEST_MAX_SCAN_DEPTH) continue
        if (
          filter !== undefined &&
          uri !== filter &&
          !filter.startsWith(`${uri}/`) &&
          !uri.startsWith(`${filter}/`)
        ) {
          // 目录既不包含 filter 也不在 filter 下：剪枝。
          continue
        }
        queue.push({ uri, depth: current.depth + 1 })
        continue
      }
      if (entry.kind !== 'file') continue
      if (!isTestSourceFile(uri)) continue
      if (filter !== undefined && uri !== filter && !uri.startsWith(`${filter}/`)) continue
      if (!seen.has(uri)) {
        seen.add(uri)
        files.push(uri)
      }
    }
  }
  files.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  return files
}

const VITEST_CONFIG_MARKERS = [
  'vitest.config.ts',
  'vitest.config.mts',
  'vitest.config.cts',
  'vitest.config.js',
  'vitest.config.mjs',
  'vitest.config.cjs',
  'vitest.workspace.ts',
  'vitest.workspace.js',
  'vitest.workspace.json',
] as const

async function hasVitestMarkers(workspace: WorkspaceReadPort, root: string): Promise<boolean> {
  for (const marker of VITEST_CONFIG_MARKERS) {
    if (await existsSafe(workspace, marker, root)) return true
  }
  if (await existsSafe(workspace, 'node_modules/vitest/package.json', root)) return true
  const packageText = await readFileSafe(workspace, 'package.json', root)
  if (packageText === undefined) return false
  try {
    const parsed: unknown = JSON.parse(packageText)
    if (!isRecord(parsed)) return false
    for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const dependencies = parsed[key]
      if (isRecord(dependencies) && Object.prototype.hasOwnProperty.call(dependencies, 'vitest')) return true
    }
    const scripts = parsed['scripts']
    if (isRecord(scripts) && typeof scripts['test'] === 'string' && scripts['test'].includes('vitest')) return true
    return false
  } catch {
    return false
  }
}

/** `runner: 'auto'` 的项目事实检测：vitest 标记优先，否则 Node 内置 runner。 */
async function detectRunner(
  workspace: WorkspaceReadPort,
  root: string,
  config: TypeScriptTestConfig,
): Promise<TypeScriptTestRunner> {
  if (config.runner !== 'auto') return config.runner
  return (await hasVitestMarkers(workspace, root)) ? 'vitest' : 'node-test'
}

interface CommandInvocation {
  readonly command: string
  readonly prefixArgs: readonly string[]
}

/**
 * 解析 Vitest 调用（命令 + 前置参数）。显式 `vitestCommand`：
 * `.mjs/.js/.cjs` 入口用 Node 执行，其它按可执行文件 / wrapper 处理。
 */
async function resolveVitestInvocation(
  workspace: WorkspaceReadPort,
  root: string,
  config: TypeScriptTestConfig,
  nodeExecutable: string,
): Promise<CommandInvocation> {
  const explicit = config.vitestCommand
  if (explicit !== '') {
    if (/\.(?:mjs|cjs|js)$/iu.test(explicit)) {
      return { command: nodeExecutable, prefixArgs: [explicit] }
    }
    return { command: explicit, prefixArgs: [] }
  }
  for (const candidate of ['node_modules/vitest/vitest.mjs', 'node_modules/vitest/vitest.js']) {
    if (await existsSafe(workspace, candidate, root)) {
      return { command: nodeExecutable, prefixArgs: [joinPath(root, candidate)] }
    }
  }
  if (await existsSafe(workspace, 'node_modules/.bin/vitest', root)) {
    return { command: joinPath(root, 'node_modules/.bin/vitest'), prefixArgs: [] }
  }
  return { command: 'vitest', prefixArgs: [] }
}

// ─────────────────────────── id 编解码 ───────────────────────────

/** 测试项 id 的解码结果。 */
export type ParsedTestItemId =
  | { readonly kind: 'file'; readonly uri: string }
  | { readonly kind: 'suite'; readonly uri: string; readonly path: string }
  | { readonly kind: 'test'; readonly uri: string; readonly path: string }

/** 去掉重复用例的 `~2` 后缀（只用于 runner 过滤；发现树的 id 原样保留）。 */
function basePathOf(path: string): string {
  return path.replace(/~\d+$/u, '')
}

/** 用例 id：`<uri>#test:<完整标题>`（标题链用 `' > '`）。 */
export function typescriptTestIdOf(uri: string, fullName: string, occurrence = 1): string {
  const base = `${uri}#test:${fullName}`
  return occurrence <= 1 ? base : `${base}~${occurrence}`
}

/** suite id：`<uri>#suite:<标题链>`。 */
export function typescriptSuiteIdOf(uri: string, suitePath: string): string {
  return `${uri}#suite:${suitePath}`
}

/** 解码 file / suite / test id；无法识别返回 undefined。 */
export function parseTypeScriptTestItemId(id: string): ParsedTestItemId | undefined {
  const testMarker = id.indexOf('#test:')
  const suiteMarker = id.indexOf('#suite:')
  if (testMarker !== -1 && (suiteMarker === -1 || testMarker < suiteMarker)) {
    const uri = id.slice(0, testMarker)
    const path = id.slice(testMarker + '#test:'.length)
    return uri === '' || path === '' ? undefined : { kind: 'test', uri, path }
  }
  if (suiteMarker !== -1) {
    const uri = id.slice(0, suiteMarker)
    const path = id.slice(suiteMarker + '#suite:'.length)
    return uri === '' || path === '' ? undefined : { kind: 'suite', uri, path }
  }
  if (id.includes('#') || id.trim() === '') return undefined
  return { kind: 'file', uri: id }
}

// ─────────────────────────── 发现树构建 ───────────────────────────

interface FlatDiscoveredTest {
  readonly uri: string
  readonly suitePath: readonly string[]
  readonly title: string
  readonly range?: Range
}

interface MutableTestItem {
  readonly id: string
  readonly label: string
  readonly kind: 'file' | 'suite' | 'test'
  readonly uri: string
  readonly range?: Range
  readonly children: MutableTestItem[]
}

interface DiscoveryState {
  readonly runner: TypeScriptTestRunner
  readonly files: readonly string[]
  readonly items: readonly TestItem[]
  readonly byId: ReadonlyMap<string, TestItem>
}

function freezeItem(item: MutableTestItem): TestItem {
  return {
    id: item.id,
    label: item.label,
    kind: item.kind,
    uri: item.uri,
    ...(item.range === undefined ? {} : { range: item.range }),
    ...(item.children.length === 0 ? {} : { children: item.children.map(freezeItem) }),
  }
}

/**
 * `flat` 已按声明 / 列表顺序给出；同标题重复的用例按出现次序得到 `~2`… id。
 * suite 位置（`suiteRanges`，key 为 `<uri>\u0000<完整路径>`）有则填 range。
 */
function buildDiscoveryState(
  runner: TypeScriptTestRunner,
  flats: readonly FlatDiscoveredTest[],
  suiteRanges: ReadonlyMap<string, Range>,
): DiscoveryState {
  const files: string[] = []
  const fileNodes = new Map<string, MutableTestItem>()
  const suiteNodes = new Map<string, MutableTestItem>()
  const occurrence = new Map<string, number>()
  const byId = new Map<string, TestItem>()

  const ensureFile = (uri: string): MutableTestItem => {
    const existing = fileNodes.get(uri)
    if (existing !== undefined) return existing
    const node: MutableTestItem = {
      id: uri,
      label: baseNameOf(uri),
      kind: 'file',
      uri,
      children: [],
    }
    fileNodes.set(uri, node)
    files.push(uri)
    return node
  }
  const ensureSuite = (
    uri: string,
    suitePath: readonly string[],
    parent: MutableTestItem,
  ): MutableTestItem => {
    const fullPath = suitePath.join(' > ')
    const key = `${uri}\u0000${fullPath}`
    const existing = suiteNodes.get(key)
    if (existing !== undefined) return existing
    const range = suiteRanges.get(key)
    const node: MutableTestItem = {
      id: typescriptSuiteIdOf(uri, fullPath),
      label: suitePath[suitePath.length - 1] ?? fullPath,
      kind: 'suite',
      uri,
      ...(range === undefined ? {} : { range }),
      children: [],
    }
    suiteNodes.set(key, node)
    parent.children.push(node)
    return node
  }

  for (const flat of flats) {
    const fileNode = ensureFile(flat.uri)
    let parent = fileNode
    let prefix: string[] = []
    for (const segment of flat.suitePath) {
      prefix = [...prefix, segment]
      parent = ensureSuite(flat.uri, prefix, parent)
    }
    const fullName = [...flat.suitePath, flat.title].join(' > ')
    const baseId = typescriptTestIdOf(flat.uri, fullName)
    const count = (occurrence.get(baseId) ?? 0) + 1
    occurrence.set(baseId, count)
    parent.children.push({
      id: count <= 1 ? baseId : `${baseId}~${count}`,
      label: flat.title,
      kind: 'test',
      uri: flat.uri,
      ...(flat.range === undefined ? {} : { range: flat.range }),
      children: [],
    })
  }

  const items: TestItem[] = []
  for (const uri of files) {
    const node = fileNodes.get(uri)
    if (node === undefined) continue
    const frozen = freezeItem(node)
    items.push(frozen)
    const collect = (item: TestItem): void => {
      byId.set(item.id, item)
      for (const child of item.children ?? []) collect(child)
    }
    collect(frozen)
  }
  return { runner, files, items, byId }
}

// ─────────────────────────── Vitest list 发现 ───────────────────────────

/** `vitest list --json` 的一条用例。 */
export interface VitestListEntry {
  readonly name: string
  readonly file: string
  readonly location?: { readonly line: number; readonly column: number }
}

/**
 * 解析 `vitest list --json` 的 stdout：容忍 runner 在 JSON 前打印的日志行（取第一个
 * `[` 到最后一个 `]`），去 ANSI；返回 undefined 表示不是可识别的列表。
 */
export function parseVitestListOutput(stdout: string): readonly VitestListEntry[] | undefined {
  const text = stripAnsi(stdout)
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start === -1 || end <= start) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed)) return undefined
  const entries: VitestListEntry[] = []
  for (const raw of parsed) {
    if (!isRecord(raw) || typeof raw['name'] !== 'string' || typeof raw['file'] !== 'string') continue
    const locationRaw = raw['location']
    let location: VitestListEntry['location']
    if (isRecord(locationRaw)) {
      const line = locationRaw['line']
      const column = locationRaw['column']
      if (
        typeof line === 'number' &&
        Number.isFinite(line) &&
        typeof column === 'number' &&
        Number.isFinite(column)
      ) {
        location = { line, column }
      }
    }
    entries.push({
      name: raw['name'],
      file: raw['file'],
      ...(location === undefined ? {} : { location }),
    })
  }
  return entries
}

/**
 * 绝对路径 → 工作区相对 URI。处理 `/tmp` 与 `/private/tmp`（以及类似真实路径前缀）
 * 不一致的情况：从 root 左侧逐段缩短，找 `<suffix>/` 在路径里的出现位置。
 */
function relativeToRoot(file: string, root: string): string | undefined {
  const normalizedFile = posixPathOf(file)
  const normalizedRoot = trimTrailingSlashes(posixPathOf(root))
  if (normalizedRoot === '') return undefined
  if (normalizedFile === normalizedRoot) return ''
  if (normalizedFile.startsWith(`${normalizedRoot}/`)) {
    return normalizedFile.slice(normalizedRoot.length + 1)
  }
  const segments = normalizedRoot.split('/').filter((segment) => segment !== '')
  for (let start = 0; start < segments.length; start += 1) {
    const suffix = `/${segments.slice(start).join('/')}/`
    const index = normalizedFile.indexOf(suffix)
    if (index !== -1) return normalizedFile.slice(index + suffix.length)
  }
  return undefined
}

/** 报告里的文件路径（绝对 / 相对）→ 工作区相对 URI。 */
function reportFileUri(
  rawFile: string,
  root: string,
  knownFiles: readonly string[],
): string | undefined {
  const normalized = posixPathOf(rawFile)
  if (normalized === '') return undefined
  if (!normalized.startsWith('/') && !/^[A-Za-z]:\//u.test(normalized)) {
    let relative = normalized
    while (relative.startsWith('./')) relative = relative.slice(2)
    if (relative.split('/').some((segment) => segment === '..')) return undefined
    return safeRelativeUri(relative) ? relative : undefined
  }
  const relative = relativeToRoot(normalized, root)
  if (relative !== undefined && relative !== '' && safeRelativeUri(relative)) return relative
  for (const known of knownFiles) {
    if (normalized.endsWith(`/${known}`)) return known
  }
  return relative !== undefined && relative !== '' && safeRelativeUri(relative) ? relative : undefined
}

async function vitestDiscoverEntries(
  execution: ExecutionPort,
  workspace: WorkspaceReadPort,
  root: string,
  config: TypeScriptTestConfig,
  providerId: ProviderId,
  signal: AbortSignal,
  targets: readonly string[] = [],
): Promise<readonly VitestListEntry[]> {
  const invocation = await resolveVitestInvocation(workspace, root, config, nodeExecutableOf(config))
  const targetArgs = targets
    .filter((target) => target.trim() !== '')
    .map((target) => (target.startsWith('-') ? joinPath(root, target.replace(/^\/+/u, '')) : target))
  const argvWithLocation = [
    ...invocation.prefixArgs,
    'list',
    ...targetArgs,
    '--json',
    '--includeTaskLocation',
    ...config.extraArgs,
  ]
  const runOnce = async (args: readonly string[]): Promise<ExecutionResult> =>
    await execution.exec({
      providerId,
      command: invocation.command,
      args,
      cwd: root,
      signal,
      timeoutMs: config.timeoutMs,
      purpose: 'TypeScript test discovery (vitest list)',
    })
  let result: ExecutionResult
  try {
    result = await runOnce(argvWithLocation)
  } catch (error) {
    throw new ProviderError(
      stacklessFailureOf(error, providerId),
    )
  }
  if (signal.aborted || result.cancelled === true) {
    throw new ProviderError(makeFailure(providerId, 'execution', 'cancelled', 'Vitest discovery was cancelled'))
  }
  if (result.timedOut === true) {
    throw new ProviderError(
      makeFailure(
        providerId,
        'execution',
        'timeout',
        `Vitest discovery timed out after ${String(config.timeoutMs)}ms`,
        tailText(combineOutput(result.stdout, result.stderr), TYPESCRIPT_TEST_OUTPUT_TAIL_CHARS),
      ),
    )
  }
  let output = combineOutput(result.stdout, result.stderr)
  if (result.exitCode !== 0) {
    // Vitest 3 之前可能不认 --includeTaskLocation；仅在这个开关上做一次兼容重试。
    if (/includeTaskLocation|unknown option|Unknown option/iu.test(output)) {
      try {
        result = await runOnce([
          ...invocation.prefixArgs,
          'list',
          ...targetArgs,
          '--json',
          ...config.extraArgs,
        ])
      } catch (error) {
        throw new ProviderError(stacklessFailureOf(error, providerId))
      }
      if (signal.aborted || result.cancelled === true) {
        throw new ProviderError(makeFailure(providerId, 'execution', 'cancelled', 'Vitest discovery was cancelled'))
      }
      if (result.timedOut === true) {
        throw new ProviderError(
          makeFailure(
            providerId,
            'execution',
            'timeout',
            `Vitest discovery timed out after ${String(config.timeoutMs)}ms`,
            tailText(combineOutput(result.stdout, result.stderr), TYPESCRIPT_TEST_OUTPUT_TAIL_CHARS),
          ),
        )
      }
      output = combineOutput(result.stdout, result.stderr)
    }
    if (result.exitCode !== 0) {
      throw new ProviderError(
        makeFailure(
          providerId,
          'test',
          'discovery-failed',
          `vitest list exited with code ${String(result.exitCode)}: ${summaryTail(output)}`,
          tailText(output, TYPESCRIPT_TEST_OUTPUT_TAIL_CHARS),
        ),
      )
    }
  }
  const entries = parseVitestListOutput(result.stdout)
  if (entries === undefined) {
    throw new ProviderError(
      makeFailure(
        providerId,
        'test',
        'discovery-failed',
        `vitest list did not print a JSON test list: ${summaryTail(output)}`,
        tailText(output, TYPESCRIPT_TEST_OUTPUT_TAIL_CHARS),
      ),
    )
  }
  return entries
}

function vitestFlatsOf(
  entries: readonly VitestListEntry[],
  root: string,
): readonly FlatDiscoveredTest[] {
  const flats: FlatDiscoveredTest[] = []
  for (const entry of entries) {
    let uri: string
    if (entry.file.startsWith('/') || /^[A-Za-z]:\//u.test(entry.file)) {
      const relative = relativeToRoot(entry.file, root)
      if (relative === undefined || relative === '' || !safeRelativeUri(relative)) continue
      uri = relative
    } else {
      uri = entry.file.replaceAll('\\', '/')
      while (uri.startsWith('./')) uri = uri.slice(2)
      if (!safeRelativeUri(uri)) continue
    }
    const segments = entry.name.split(' > ').map((segment) => segment.trim())
    const title = segments[segments.length - 1] ?? ''
    if (title === '') continue
    const suitePath = segments.slice(0, -1)
    let range: Range | undefined
    if (entry.location !== undefined) {
      const line = Math.max(0, Math.floor(entry.location.line) - 1)
      const character = Math.max(0, Math.floor(entry.location.column) - 1)
      // Vitest list location 是 1-based 声明位置；end 用同一点（不伪造标题长度）。
      range = { start: { line, character }, end: { line, character } }
    }
    flats.push({
      uri,
      suitePath,
      title,
      ...(range === undefined ? {} : { range }),
    })
  }
  return flats
}

// ─────────────────────────── 发现总入口 ───────────────────────────

interface LoadedDiscovery {
  readonly config: TypeScriptTestConfig
  readonly state: DiscoveryState
}

async function loadDiscovery(options: {
  readonly workspace: WorkspaceReadPort
  readonly execution: ExecutionPort | undefined
  readonly root: string
  readonly config: TypeScriptTestConfig
  readonly providerId: ProviderId
  readonly signal: AbortSignal
  readonly uri: unknown
}): Promise<LoadedDiscovery> {
  const { workspace, root, config, providerId, signal } = options
  const runner = await detectRunner(workspace, root, config)
  const filter = normalizeUriFilter(options.uri, root)
  if (filter === null) return { config, state: buildDiscoveryState(runner, [], new Map()) }
  if (filter !== undefined && !isTestSourceFile(filter)) {
    // 文件级请求指向的路径既不是测试文件命名、也不在 test/tests/__tests__ 目录下：
    // 只有它可能是一个目录（例如 `tests`）时才继续；`listSafe` 对普通文件返回 []。
    // 非测试源码文件（如 `src/app.ts`）因此不读文件、不遍历目录、不启动 Vitest。
    const entries = await listSafe(workspace, filter, root)
    if (entries.length === 0) {
      return { config, state: buildDiscoveryState(runner, [], new Map()) }
    }
  }
  if (runner === 'vitest') {
    if (options.execution === undefined) {
      throw new ProviderError(
        makeFailure(
          providerId,
          'permission',
          'permission-denied',
          `provider "${providerId}" cannot discover Vitest tests: the execution port is unavailable ("process.exec" is not granted to this provider or the host did not inject an execution port)`,
        ),
      )
    }
    const entries = await vitestDiscoverEntries(
      options.execution,
      workspace,
      root,
      config,
      providerId,
      signal,
      filter === undefined ? [] : [filter],
    )
    let flats = vitestFlatsOf(entries, root)
    if (filter !== undefined) {
      flats = flats.filter((flat) => flat.uri === filter || flat.uri.startsWith(`${filter}/`))
    }
    return { config, state: buildDiscoveryState(runner, flats, new Map()) }
  }
  const files = await collectTestFiles(workspace, root, filter, signal)
  const flats: FlatDiscoveredTest[] = []
  const suiteRanges = new Map<string, Range>()
  for (const uri of files) {
    if (signal.aborted) break
    const text = await readFileSafe(workspace, uri, root)
    if (text === undefined) continue
    const parsed = parseNodeTestSource(uri, text)
    for (const entry of flattenParsedTestFile(parsed)) {
      flats.push({
        uri,
        suitePath: entry.suitePath,
        title: entry.test.title,
        range: entry.test.range,
      })
      for (const [path, range] of entry.suiteRanges) {
        const key = `${uri}\u0000${path}`
        if (!suiteRanges.has(key)) suiteRanges.set(key, range)
      }
    }
  }
  return { config, state: buildDiscoveryState(runner, flats, suiteRanges) }
}

// ─────────────────────────── 选择解析 ───────────────────────────

interface Selection {
  readonly all: boolean
  readonly wholeFiles: ReadonlySet<string>
  readonly suites: ReadonlyMap<string, readonly string[]>
  readonly tests: ReadonlyMap<string, readonly string[]>
  /** 指定的重复用例序号（`<uri>\u0000<base fullName>` → 出现序号列表）。 */
  readonly testOccurrences: ReadonlyMap<string, readonly number[]>
}

type SelectionResult = { readonly ok: true; readonly selection: Selection } | { readonly ok: false; readonly message: string }

async function resolveSelection(
  items: unknown,
  workspace: WorkspaceReadPort,
  root: string,
): Promise<SelectionResult> {
  const rawItems: readonly unknown[] = Array.isArray(items) ? items : []
  const wholeFiles = new Set<string>()
  const suites = new Map<string, string[]>()
  const tests = new Map<string, string[]>()
  const testOccurrences = new Map<string, number[]>()
  if (rawItems.length === 0) {
    return {
      ok: true,
      selection: { all: true, wholeFiles, suites, tests, testOccurrences },
    }
  }
  for (const item of rawItems) {
    if (typeof item !== 'string') {
      return {
        ok: false,
        message: 'test item ids must be strings (pass ids returned by discover, or [] to run all tests)',
      }
    }
    if (item.trim() === '') {
      return {
        ok: false,
        message: 'test item ids must be non-empty (pass ids returned by discover, or [] to run all tests)',
      }
    }
    const parsed = parseTypeScriptTestItemId(item.trim())
    if (parsed === undefined) {
      return { ok: false, message: `unknown test item id "${item}"` }
    }
    if (!safeRelativeUri(parsed.uri) || !(await existsSafe(workspace, parsed.uri, root))) {
      return {
        ok: false,
        message: `unknown test item id "${item}": "${parsed.uri}" is not a file in the workspace`,
      }
    }
    if (parsed.kind === 'file') {
      wholeFiles.add(parsed.uri)
      continue
    }
    if (parsed.path.trim() === '') {
      return { ok: false, message: `test item id "${item}" has an empty suite/test name` }
    }
    const target = parsed.kind === 'suite' ? suites : tests
    const list = target.get(parsed.uri) ?? []
    const basePath = basePathOf(parsed.path)
    list.push(basePath)
    target.set(parsed.uri, list)
    if (parsed.kind === 'test') {
      const match = /^(.*)~(\d+)$/u.exec(parsed.path)
      const occurrence = match === null ? 1 : Number(match[2])
      if (occurrence > 1 && Number.isSafeInteger(occurrence)) {
        const key = `${parsed.uri}\u0000${basePath}`
        const existing = testOccurrences.get(key) ?? []
        if (!existing.includes(occurrence)) existing.push(occurrence)
        testOccurrences.set(key, existing)
      }
    }
  }
  return {
    ok: true,
    selection: { all: false, wholeFiles, suites, tests, testOccurrences },
  }
}

function selectionMatches(selection: Selection, uri: string, fullName: string): boolean {
  if (selection.all) return true
  if (selection.wholeFiles.has(uri)) return true
  for (const suitePath of selection.suites.get(uri) ?? []) {
    if (fullName === suitePath || fullName.startsWith(`${suitePath} > `)) return true
  }
  return (selection.tests.get(uri) ?? []).includes(fullName)
}

function selectionTouchesFile(selection: Selection, uri: string): boolean {
  if (selection.all) return true
  if (selection.wholeFiles.has(uri)) return true
  return selection.suites.has(uri) || selection.tests.has(uri)
}

// ─────────────────────────── 运行计划 ───────────────────────────

interface PlannedInvocation {
  readonly args: readonly string[]
  /** 该调用明确指定的文件（单文件时用于报告路径缺失的回退）。 */
  readonly files: readonly string[]
}

function nodeExecutableOf(config: TypeScriptTestConfig): string {
  return config.nodeCommand !== '' ? config.nodeCommand : process.execPath
}

function nodeTestPatternOf(fullName: string): string {
  return `^${escapeRegExp(fullName.replaceAll(' > ', ' '))}$`
}

function vitestPatternOf(fullName: string): string {
  return `^${escapeRegExp(fullName)}$`
}

async function planInvocations(
  runner: TypeScriptTestRunner,
  state: DiscoveryState,
  selection: Selection,
  config: TypeScriptTestConfig,
  workspace: WorkspaceReadPort,
  root: string,
): Promise<readonly PlannedInvocation[]> {
  const invocations: PlannedInvocation[] = []
  const node = nodeExecutableOf(config)
  const vitest = runner === 'vitest' ? await resolveVitestInvocation(workspace, root, config, node) : undefined
  const nodeArgs = (pattern: string | undefined, files: readonly string[]): readonly string[] => [
    '--test',
    '--test-reporter=junit',
    ...config.extraArgs,
    ...(pattern === undefined ? [] : [`--test-name-pattern=${pattern}`]),
    ...files,
  ]
  const vitestArgs = (pattern: string | undefined, files: readonly string[]): readonly string[] => [
    ...(vitest?.prefixArgs ?? []),
    'run',
    '--reporter=tap',
    ...config.extraArgs,
    ...files,
    ...(pattern === undefined ? [] : ['-t', pattern]),
  ]
  const files = [...state.files]
  if (selection.all) {
    invocations.push({
      args: runner === 'node-test' ? nodeArgs(undefined, files) : vitestArgs(undefined, files),
      files,
    })
    return invocations
  }
  const wholeFiles = files.filter((uri) => selection.wholeFiles.has(uri))
  if (wholeFiles.length > 0) {
    invocations.push({
      args: runner === 'node-test' ? nodeArgs(undefined, wholeFiles) : vitestArgs(undefined, wholeFiles),
      files: wholeFiles,
    })
  }
  const specificFiles = [...new Set([...selection.suites.keys(), ...selection.tests.keys()])].filter((uri) =>
    files.includes(uri),
  )
  if (specificFiles.length > 0) {
    const patterns: string[] = []
    for (const uri of specificFiles) {
      for (const suitePath of selection.suites.get(uri) ?? []) {
        patterns.push(
          runner === 'vitest'
            ? `^${escapeRegExp(suitePath)}(?: > |$)`
            : nodeTestPatternOf(suitePath),
        )
      }
      for (const fullName of selection.tests.get(uri) ?? []) {
        patterns.push(runner === 'vitest' ? vitestPatternOf(fullName) : nodeTestPatternOf(fullName))
      }
    }
    const pattern = patterns.length === 1 ? patterns[0] : `(?:${patterns.join('|')})`
    if (pattern !== undefined && pattern !== '') {
      invocations.push({
        args:
          runner === 'node-test'
            ? nodeArgs(pattern, specificFiles)
            : vitestArgs(pattern, specificFiles),
        files: specificFiles,
      })
    }
  }
  return invocations
}

// ─────────────────────────── provider 工厂 ───────────────────────────

/**
 * 创建 TypeScript / JavaScript 的 test provider（默认 `typescript#test`）。
 *
 * 端口与设置每次调用懒读；`run` 的执行端口优先取 `TestRunContext.execution`
 * （RoleGateway 注入），直接调用缺该字段时回退到 `ports.execution`。
 */
export function createTypeScriptTestProvider(
  options: TypeScriptTestProviderOptions = {},
): TypeScriptTestProvider {
  const base = testDescriptorBase(options.packId ?? TYPESCRIPT_PACK_ID)
  const providerId = base.id

  const resolveExecution = async (
    ctx: TestRunContext | ProviderCallContext,
    ports: ProviderPorts,
  ): Promise<ExecutionPort | undefined> => {
    const fromContext = (ctx as { readonly execution?: ExecutionPort }).execution
    return fromContext ?? ports.execution
  }

  const discoverImpl = async (
    request: TestDiscoverRequest,
    ctx: ProviderCallContext,
  ): Promise<readonly TestItem[]> => {
    throwIfAborted(ctx.signal, providerId, 'discovery')
    const settings = await readSettings(options.settings, providerId)
    const config = resolveConfig(settings, options)
    throwIfAborted(ctx.signal, providerId, 'discovery')
    const ports = await resolvePorts(options.ports, providerId)
    const workspace = ports.workspace
    if (workspace === undefined) {
      throw new ProviderError(
        makeFailure(
          providerId,
          'permission',
          'permission-denied',
          `provider "${providerId}" cannot discover TypeScript tests: the workspace port is unavailable ("project.read" is not granted to this provider or the host did not inject a workspace port)`,
        ),
      )
    }
    try {
      const loaded = await loadDiscovery({
        workspace,
        execution: await resolveExecution(ctx, ports),
        root: ctx.root,
        config,
        providerId,
        signal: ctx.signal,
        uri: request.uri,
      })
      throwIfAborted(ctx.signal, providerId, 'discovery')
      return loaded.state.items
    } catch (error) {
      if (ctx.signal.aborted) {
        throw new ProviderError(
          makeFailure(
            providerId,
            'execution',
            'cancelled',
            `TypeScript test discovery for provider "${providerId}" was cancelled`,
          ),
        )
      }
      if (error instanceof ProviderError) throw withProviderId(error, providerId)
      throw new ProviderError(
        makeFailure(
          providerId,
          'test',
          'discovery-failed',
          `provider "${providerId}" could not discover TypeScript tests: ${errorMessage(error)}`,
        ),
      )
    }
  }

  const runImpl = async (request: TestRunRequest, ctx: TestRunContext): Promise<TestRunResult> => {
    if (ctx.signal.aborted) return cancelledRunResult(providerId, [], undefined, undefined)
    const settings = await readSettings(options.settings, providerId)
    const config = resolveConfig(settings, options)
    if (ctx.signal.aborted) return cancelledRunResult(providerId, [], undefined, undefined)

    const ports = await resolvePorts(options.ports, providerId)
    const execution = await resolveExecution(ctx, ports)
    if (execution === undefined) {
      throw new ProviderError(
        makeFailure(
          providerId,
          'permission',
          'permission-denied',
          `provider "${providerId}" cannot run TypeScript tests: the execution port is unavailable ("process.exec" is not granted to this provider or the host did not inject an execution port)`,
        ),
      )
    }
    const workspace = ports.workspace
    if (workspace === undefined) {
      throw new ProviderError(
        makeFailure(
          providerId,
          'permission',
          'permission-denied',
          `provider "${providerId}" cannot run TypeScript tests: the workspace port is unavailable ("project.read" is not granted to this provider or the host did not inject a workspace port)`,
        ),
      )
    }

    // 先校验 items 的形状 / 文件存在性，再做发现：非法 id 不应触发任何进程
    //（尤其是 Vitest 发现会真实执行 vitest list）。
    const selection = await resolveSelection(request.items, workspace, ctx.root)
    if (!selection.ok) {
      return failedRunResult(providerId, 'invalid-request', selection.message)
    }

    let loaded: LoadedDiscovery
    try {
      loaded = await loadDiscovery({
        workspace,
        execution,
        root: ctx.root,
        config,
        providerId,
        signal: ctx.signal,
        uri: undefined,
      })
    } catch (error) {
      if (ctx.signal.aborted) return cancelledRunResult(providerId, [], undefined, undefined)
      return {
        status: 'failed',
        results: [],
        failure: stacklessFailureOf(error, providerId),
      }
    }
    if (ctx.signal.aborted) return cancelledRunResult(providerId, [], undefined, undefined)
    const { state, config: effectiveConfig } = loaded
    const planned = await planInvocations(
      state.runner,
      state,
      selection.selection,
      effectiveConfig,
      workspace,
      ctx.root,
    )
    const runnerLabel = state.runner === 'vitest' ? 'Vitest' : 'node --test'

    const results: TestResult[] = []
    const idCounts = new Map<string, number>()
    const occurrenceQueues = new Map<string, number[]>()
    for (const [key, occurrences] of selection.selection.testOccurrences) {
      occurrenceQueues.set(key, [...occurrences].sort((left, right) => left - right))
    }
    const mapRaw = (
      raw: RawTestResult,
      invocation: PlannedInvocation,
    ): TestResult | undefined => {
      const rawFile = raw.file
      let uri: string | undefined
      if (rawFile === undefined) {
        uri = invocation.files.length === 1 ? invocation.files[0] : undefined
      } else {
        uri = reportFileUri(rawFile, ctx.root, state.files)
      }
      if (uri === undefined) return undefined
      if (raw.fileLevel === true) {
        if (!selectionTouchesFile(selection.selection, uri)) return undefined
        return {
          id: uri,
          status: raw.status,
          ...(raw.durationMs === undefined ? {} : { durationMs: raw.durationMs }),
          ...(raw.message === undefined ? {} : { message: raw.message }),
        }
      }
      const fullName = [...raw.suitePath, raw.name].join(' > ')
      if (!selectionMatches(selection.selection, uri, fullName)) return undefined
      const baseId = typescriptTestIdOf(uri, fullName)
      let occurrence: number
      const requested = occurrenceQueues.get(`${uri}\u0000${fullName}`)
      if (requested !== undefined && requested.length > 0) {
        // 只重跑同名用例之一（id 带 ~N）：按请求的序号回填，不从 1 重新编号。
        occurrence = requested.shift() ?? 1
      } else {
        occurrence = (idCounts.get(baseId) ?? 0) + 1
        idCounts.set(baseId, occurrence)
      }
      const id = occurrence <= 1 ? baseId : `${baseId}~${occurrence}`
      const discovered = state.byId.get(id)
      const range = discovered?.range
      return {
        id,
        status: raw.status,
        ...(raw.durationMs === undefined ? {} : { durationMs: raw.durationMs }),
        ...(raw.message === undefined ? {} : { message: raw.message }),
        ...(range === undefined ? {} : { location: { uri, range } }),
      }
    }

    let durationTotal = 0
    let durationSeen = false
    const outputs: string[] = []
    let cancelled = false
    let timedOut = false
    let nonzeroExit = false
    let crashed: string | undefined

    for (const invocation of planned) {
      if (ctx.signal.aborted) {
        cancelled = true
        break
      }
      const node = nodeExecutableOf(effectiveConfig)
      const command = state.runner === 'vitest' ? (await resolveVitestInvocation(workspace, ctx.root, effectiveConfig, node)).command : node
      const argv: ExecutionRequest = {
        providerId,
        command,
        args: invocation.args,
        cwd: ctx.root,
        signal: ctx.signal,
        timeoutMs: effectiveConfig.timeoutMs,
        purpose: `TypeScript tests (${state.runner})`,
      }
      let result: ExecutionResult
      try {
        result = await execution.exec(argv)
      } catch (error) {
        if (ctx.signal.aborted) {
          cancelled = true
          break
        }
        const partialTail = tailText(outputs.join('\n'), TYPESCRIPT_TEST_OUTPUT_TAIL_CHARS)
        return failedRunResult(
          providerId,
          'execution-failed',
          `provider "${providerId}" could not run the test command: ${errorMessage(error)}`,
          {
            results,
            ...(durationSeen ? { durationMs: durationTotal } : {}),
            ...(partialTail === undefined ? {} : { outputTail: partialTail }),
          },
        )
      }
      if (typeof result.durationMs === 'number' && Number.isFinite(result.durationMs)) {
        durationTotal += result.durationMs
        durationSeen = true
      }
      const combined = combineOutput(result.stdout, result.stderr)
      if (combined !== '') outputs.push(combined)
      if (ctx.signal.aborted || result.cancelled === true) {
        cancelled = true
        break
      }
      if (result.timedOut === true) {
        timedOut = true
        break
      }
      if (result.exitCode === null) {
        crashed = `test command terminated without an exit code${
          typeof result.signal === 'string' && result.signal !== '' ? ` (signal ${result.signal})` : ''
        }`
        break
      }
      if (result.exitCode !== 0) nonzeroExit = true
      if (state.runner === 'node-test') {
        let rawCases = parseNodeJunit(result.stdout)
        if (rawCases.length === 0 && result.stdout !== combined) rawCases = parseNodeJunit(combined)
        for (const raw of rawCases) {
          const mapped = mapRaw(raw, invocation)
          if (mapped !== undefined) results.push(mapped)
        }
      } else {
        let rawCases = parseVitestTap(result.stdout)
        if (rawCases.length === 0 && result.stdout !== combined) rawCases = parseVitestTap(combined)
        for (const raw of rawCases) {
          const mapped = mapRaw(raw, invocation)
          if (mapped !== undefined) results.push(mapped)
        }
      }
    }

    const outputTail = tailText(outputs.join('\n'), TYPESCRIPT_TEST_OUTPUT_TAIL_CHARS)
    const durationMs = durationSeen ? durationTotal : undefined
    const base = {
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(outputTail === undefined ? {} : { outputTail }),
    }

    if (cancelled) return cancelledRunResult(providerId, results, durationMs, outputTail)
    if (timedOut) {
      return failedRunResult(
        providerId,
        'timeout',
        `${runnerLabel} test run timed out after ${String(effectiveConfig.timeoutMs)}ms`,
        { results, ...base },
      )
    }
    if (crashed !== undefined) {
      return failedRunResult(providerId, 'runner-crashed', `${runnerLabel} ${crashed}`, { results, ...base })
    }

    const output = outputs.join('\n')
    if (nonzeroExit) {
      if (results.some((entry) => entry.status === 'failed')) {
        return { status: 'failed', results, ...base }
      }
      return failedRunResult(
        providerId,
        'test-command-failed',
        `${runnerLabel} exited with a non-zero code without reporting failed test results: ${summaryTail(output)}`,
        { results, ...base },
      )
    }
    if (results.length === 0) {
      if (selection.selection.all) {
        return { status: 'passed', results: [], ...base }
      }
      return failedRunResult(
        providerId,
        'tests-not-found',
        `the selected test item(s) produced no ${runnerLabel} test results (the command exited with code 0 but no matching test was reported)`,
        base,
      )
    }
    return { status: statusOfResults(results), results, ...base }
  }

  return {
    id: providerId,
    role: 'test',
    name: base.name,
    scope: base.scope,
    languages: base.languages,
    capabilities: base.capabilities,
    availability: base.availability,
    discover: discoverImpl,
    run: runImpl,
  }
}

/** 测试 / 接线辅助：原始 runner 状态类型（仅类型导出）。 */
export type { ParsedTestCase, RawTestResult, RawTestStatus }
