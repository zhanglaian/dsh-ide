/**
 * Vue 测试 provider（`vue#test`）：Vitest 经宿主 `ExecutionPort` 执行。
 *
 * 只支持 Vitest；所有进程都由宿主注入的执行端口启动，本文件不 import
 * `node:child_process`、不读盘、不写盘、不访问网络（runner 自动探测发生在运行期
 * 对执行结果的只读判定，不直接查文件系统）。
 *
 * 默认命令与参数（设置可覆盖，见 `DEFAULT_TEST_SETTINGS_SCHEMA`）：
 *
 * - `runner`：启动 argv 前缀，默认 `['node', 'node_modules/vitest/vitest.mjs']`
 *   （项目本地 Vitest）。默认前缀执行失败且输出明确是「找不到本机 vitest.mjs」
 *   （`Cannot find module .../node_modules/vitest/vitest.mjs` / `MODULE_NOT_FOUND`）
 *   时，回退一次 `['npx', '--no-install', 'vitest']`；自定义 runner、超时、取消、
 *   Vitest 自身的测试失败/配置错误不替换。`npx --no-install` 在没装 Vitest 时
 *   会快速失败并给出可读 stderr（不会联网下载包）。
 *   设置 `runner` 可完全覆盖，例如 `["pnpm", "exec", "vitest"]` 或
 *   `["node", "tools/vitest.mjs"]`；每一项都是独立 argv 元素，不经过 shell。
 *
 * - 发现：`list --json --staticParse --includeTaskLocation`（runner 前缀之后）。
 *   - `vitest list --json --staticParse --includeTaskLocation` 输出 JSON 数组：
 *     `[{ name: 'Suite > test', file: '/abs/path/tests/a.test.ts', location?: {line,column} }]`
 *     （Vitest 4.1 实测；`--json` 不需要额外参数）。`--staticParse` 用源码映射给出
 *     location（line 1 基、column 0 基）；非 staticParse 时由 `--includeTaskLocation`
 *     经调用栈给出（line / column 均 1 基）。两者都换算成 0 基 LSP 零宽 `range`。
 *   - 按文件分组为 `kind:'suite'` 树：`suite.id === uri === 相对文件路径`、`label` 为
 *     basename；子项 `id = `${file}::${name}``、`label === name`（`Suite > test` 全名）、
 *     `uri` 为文件路径；有 `location` 时填零宽 `range`（0 基行列；Vitest 只给出起始
 *     位置，不伪造结束位置）。没有 location（旧版 Vitest / 配置未启用）时不编造 range。
 *   - 绝对路径在 root 下时转为相对路径；输出按首次出现顺序排列并按 id 去重。
 *   - Vitest 的 `list` 不列出 `it.skip` / `it.todo` 项（上游实现过滤 skipped）；
 *     discover 如实只列出可执行测试，跳过项在 run 的结果里体现。这是 Vitest CLI
 *     的已知边界，不把 skipped 伪装进发现树。
 *   - 请求带 `uri` 时作为位置过滤参数追加。发现参数按
 *     `[子命令, ...目标, ...其余 discoverArgs, ...extraArgs]` 组装（`list` 的第一个
 *     参数必须是子命令）：位置过滤放在 `--json` 等选项之前，避免被可选值选项消费。
 *   - 文件级请求（带 `uri`）若路径不符合 Vitest 默认测试文件命名
 *     `*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}`，直接返回 []：不启动进程、
 *     不读取设置 / 端口（普通源码 `.ts` / `.vue` 等文件不发 discovery）。
 *   - 退出码 0 但输出无法解析为 JSON 数组（如测试文件收集报错时 Vitest 仍可能
 *     exit 0 且 stdout 为空）→ 抛 `ProviderError { domain:'test',
 *     code:'discovery-failed', message, logTail }`（取 stdout+stderr 末 4096 字符）。
 *     非 0 退出码同理；`[]` 是有效空结果。
 *   - `ctx.signal` 已中止 / `result.cancelled` → `ProviderError { domain:'execution',
 *     code:'cancelled' }`；`result.timedOut` → `{ domain:'execution', code:'timeout' }`；
 *     执行器抛错 → `{ domain:'execution', code:'execution-failed' }`（已是
 *     `ProviderError` 的保留其 domain/code 并补 `providerId`）。
 *   - 缺少 execution 端口（`process.exec` 未授权或宿主未注入）→ `ProviderError
 *     { domain:'permission', code:'permission-denied', providerId }`。
 *
 * - 运行：`run --reporter=json --includeTaskLocation`（设置 `runArgs` 可覆盖）。
 *   - `request.items` 里的 id 来自发现树（文件/套件 id 或测试 id）；空数组 = 运行全部。
 *     `rerunFailed` 不单独实现方法：调用方把失败的测试 id 作为 `items` 传入 `run()` 即
 *     只重跑这些项（能力词表见 shared）。
 *   - 文件选择：位置过滤参数为工作区相对文件路径（不传 `-t`），只保留选中文件的结果。
 *     测试选择：位置过滤为涉及的文件，并追加 `-t <regex>`——`-t` 匹配的是 JSON 报告
 *     的 `fullName`（祖先标题与标题以空格连接），所以把发现 id 的 `Suite > test` 按
 *     `' > '` 拆成空格连接，再做正则转义并锚定（`^(?:name1|name2)$`）。结果再按
 *     选中 id 精确过滤。
 *   - 两类选择同时存在时分两次执行（文件组先、测试组后）再合并结果；每次执行各自
 *     受 `timeoutMs` 约束，总耗时是两次耗时之和。选中项在输出里完全没有结果时，
 *     补一条 `status:'failed'` 的可读结果（被删除/改名/未匹配），不会静默通过。
 *   - 参数注入防护：每个目标和 `-t` 正则都是独立 argv 元素；`-` 开头的文件过滤改为
 *     `<root>/<relative>` 绝对路径（仍以 `/` 或盘符开头，不会被当选项）；路径含 `..`
 *     或工作区外绝对路径的 item id → 可读 `invalid-request` 失败，不启动进程。
 *   - 解析 `--reporter=json` 的 stdout（Vitest 4.1 实测结构）：
 *     `{ numTotalTests, success, testResults: [{ name, status, message,
 *     assertionResults: [{ ancestorTitles, fullName, title, status, duration,
 *     failureMessages, location }] }] }`。
 *     `passed` → passed；`failed` → failed；`skipped` / `todo` / `pending` /
 *     `disabled` / 未知 → skipped。失败消息取 `failureMessages.join('\n\n')`（去掉尾部
 *     空白、超过 4096 字符保留前 4096）；`duration` 为逐项耗时（四舍五入到毫秒）；
 *     `location` 有且合法时填零宽 `location`（uri 为工作区相对路径）。同一 id 多行
 *     按 failed > passed > skipped 合并。
 *   - 整体状态：取消 > 工具级失败 > 失败 > 全跳过 > 通过。
 *     * `ctx.signal` 已中止或 `result.cancelled` → `{ status:'cancelled', cancelled:true,
 *       results: 已解析项, failure:{ domain:'test', code:'cancelled', ... } }`（不抛）。
 *     * `timedOut` → `{ status:'failed', results: 已解析项, failure:{ domain:'test',
 *       code:'timeout', message, logTail } }`。
 *     * 执行器抛错 → `{ status:'failed', results: [], failure }`（保留 ProviderError /
 *       ProviderFailure 的 domain/code 并补 providerId；否则 `{ domain:'test',
 *       code:'execution-failed' }`）。
 *     * 退出码 0 且报告可解析：返回逐项结果；选中项缺失时补 failed（见上）。
 *     * 退出码非 0 且结果里有 failed 项 → 正常失败运行（**不**填 `TestRunResult.failure`；
 *       单项失败只体现在 `results[].status` / `message`）。
 *     * 退出码非 0 但没有 failed 项：若报告显示 `numTotalTests === 0` 且无 testResults
 *       （Vitest 对“没有测试文件”/过滤不中默认退出 1）→ 视为“通过且无结果”（选中的
 *       item 由缺失补 failed 规则负责）；否则视为工具级失败，`failure.code =
 *       'execution-failed'`，message 取报告里的文件级错误消息或输出摘要，并补一条
 *       `__vitest__` 失败汇总结果。
 *     * 退出码 0 但无法解析 JSON 报告 → 工具级失败 `execution-failed`。
 *   - 输出尾 / 失败消息里保留末尾 4096 字符（`VUE_TEST_OUTPUT_TAIL_CHARS`）。
 *   - 缺少执行端口（网关会先拒绝；直接调用时防御）→ 抛 ProviderError
 *     `{ domain:'permission', code:'permission-denied' }`（不返回 failed 结果）。
 *   - `request.debug` 忽略（调试入口由 debug-locator 基于 test-item 生成）。
 *
 * 设置（manifest 声明 `settings/test.schema.json`，注册时加载并随 `registerV2` 三处
 * 同源）：`runner`、`discoverArgs`、`runArgs`、`extraArgs`、`timeoutMs`。每次调用懒读
 * `settings` getter（`platform.settingsOf(providerId).value`）；非法的单字段在运行时
 * 回退到选项 / 内置默认值（问题通过 `platform.settingsOf(...).issues` 暴露）。设置
 * getter 抛错 → `ProviderError { domain:'settings', code:'invalid-settings' }`。
 * `ports` / `settings` 可以是对象、同步 getter 或异步 getter；端口在注册完成后再取，
 * 每次调用按 `platform.portsFor(providerId)`（manifest 权限裁剪）懒取。
 */
import type {
  ExecutionPort,
  ExecutionRequest,
  ExecutionResult,
  ManifestProvider,
  Position,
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
import { VUE_PACK_ID, VUE_V2_MANIFEST } from './manifest.js'

/** manifest / canonical id 使用的包内 provider key。 */
export const VUE_TEST_PROVIDER_LOCAL_ID = 'test'

/** 默认本地 Vitest 启动 argv 前缀（`node node_modules/vitest/vitest.mjs`）。 */
export const VUE_TEST_RUNNER: readonly string[] = Object.freeze([
  'node',
  'node_modules/vitest/vitest.mjs',
])

/** 本地 Vitest 缺失时的回退 argv 前缀（`npx --no-install vitest`，不会联网下载）。 */
export const VUE_TEST_NPX_RUNNER: readonly string[] = Object.freeze([
  'npx',
  '--no-install',
  'vitest',
])

/** 默认发现参数（settings.discoverArgs 可覆盖；第一个元素必须是 Vitest 子命令）。 */
export const VUE_TEST_DISCOVER_ARGS: readonly string[] = Object.freeze([
  'list',
  '--json',
  '--staticParse',
  '--includeTaskLocation',
])

/** 默认运行参数（settings.runArgs 可覆盖；第一个元素必须是 Vitest 子命令）。 */
export const VUE_TEST_RUN_ARGS: readonly string[] = Object.freeze([
  'run',
  '--reporter=json',
  '--includeTaskLocation',
])

/** 默认单次执行超时（毫秒）；文件组 + 测试组混合选择时每组各受此约束。 */
export const VUE_TEST_TIMEOUT_MS = 120_000

/** 输出尾 / 失败消息里保留的最大字符数。 */
export const VUE_TEST_OUTPUT_TAIL_CHARS = 4096

/** 解析不到逐项结果时（工具级失败）补的汇总结果 id。 */
export const VITEST_SUMMARY_RESULT_ID = '__vitest__'

/** Vitest `list --json` 的一项（只保留我们消费的字段）。 */
export interface VitestListEntry {
  readonly name: string
  readonly file: string
  readonly location?: Position
}

/** Vitest `--reporter=json` 的一条断言结果（归一后的最小事实）。 */
export interface VitestReportAssertion {
  readonly title: string
  readonly ancestorTitles: readonly string[]
  readonly fullName: string
  readonly status: 'passed' | 'failed' | 'skipped'
  readonly durationMs?: number
  readonly messages: readonly string[]
  readonly location?: Position
}

/** Vitest `--reporter=json` 的一个测试文件结果（归一后的最小事实）。 */
export interface VitestReportFile {
  readonly name: string
  readonly status?: string
  readonly message: string
  readonly assertions: readonly VitestReportAssertion[]
}

/** Vitest `--reporter=json` 的归一报告。 */
export interface VitestJsonReport {
  readonly success?: boolean
  readonly numTotalTests: number
  readonly files: readonly VitestReportFile[]
}

/** 一个可运行的测试目标（由 `request.items` 解析而来）。 */
export interface VitestTestTarget {
  readonly id: string
  readonly file: string
  readonly name: string
  /** JSON 报告里 `fullName` 的形态（祖先标题与标题以空格连接，`-t` 匹配它）。 */
  readonly runName: string
}

/** `request.items` 的解析结果（纯函数；未知格式 / 越界路径 → 可读错误）。 */
export type VitestSelection =
  | {
      readonly ok: true
      readonly files: readonly string[]
      readonly tests: readonly VitestTestTarget[]
      /** 请求 item id（文件 id 或测试 id）→ 原始顺序下标（合并结果排序用）。 */
      readonly order: ReadonlyMap<string, number>
    }
  | { readonly ok: false; readonly message: string }

/**
 * 测试 provider 的设置 Schema（与 `settings/test.schema.json` 逐字一致）。
 *
 * `additionalProperties:false` 让拼错的键出现在 `settingsOf(...).issues` 里；
 * 默认值来自本文件的 runner / 参数 / 超时常量。
 */
const TEST_SETTINGS_SCHEMA: SettingsSchema = {
  type: 'object',
  title: 'Vue tests (Vitest)',
  description:
    'Settings for the Vue test provider. Vitest is executed through the host execution port (process.exec).',
  properties: {
    runner: {
      type: 'array',
      items: { type: 'string' },
      default: [...VUE_TEST_RUNNER],
      description:
        'Launcher argv prefix placed before every Vitest CLI invocation (for example ["pnpm", "exec", "vitest"] or ["node", "tools/vitest.mjs"]). Each entry is a separate argv element, never passed through a shell. The default ["node", "node_modules/vitest/vitest.mjs"] falls back once to ["npx", "--no-install", "vitest"] when the local vitest.mjs entry is missing.',
    },
    discoverArgs: {
      type: 'array',
      items: { type: 'string' },
      default: [...VUE_TEST_DISCOVER_ARGS],
      description:
        'Arguments for test discovery. The first entry must be the Vitest subcommand (default "list"). The requested uri is inserted after the subcommand as one positional filter argument, before the remaining flags; extraArgs follow the remaining flags.',
    },
    runArgs: {
      type: 'array',
      items: { type: 'string' },
      default: [...VUE_TEST_RUN_ARGS],
      description:
        'Arguments for a test run; the first entry must be the Vitest subcommand (default "run"). Selected file paths, and "-t <pattern>" for selected test ids, are appended as separate arguments after extraArgs.',
    },
    extraArgs: {
      type: 'array',
      items: { type: 'string' },
      default: [],
      description:
        'Extra arguments appended for both discovery and runs (after discoverArgs/runArgs and before any selected test ids or -t pattern). Each entry is a separate argv element.',
    },
    timeoutMs: {
      type: 'number',
      default: VUE_TEST_TIMEOUT_MS,
      description:
        'Execution timeout in milliseconds (per Vitest invocation). Non-positive, non-finite or non-numeric values are ignored at runtime.',
    },
  },
  i18n: {
      "zh": {
        "title": "Vue 测试（Vitest）",
        "description": "配置 Vue 测试的 Vitest 启动命令、发现 / 运行参数和超时。",
        "properties": {
          "runner": {
            "title": "Vitest 启动命令",
            "description": "每次调用 Vitest 时放在最前面的 argv 前缀，例如 [\"pnpm\", \"exec\", \"vitest\"] 或 [\"node\", \"tools/vitest.mjs\"]；每项作为独立参数传递，不经过 shell。"
          },
          "discoverArgs": {
            "title": "测试发现参数",
            "description": "传给 Vitest 的发现参数。第一项是 Vitest 子命令（默认 list），请求的文件路径会插在子命令之后。"
          },
          "runArgs": {
            "title": "测试运行参数",
            "description": "传给 Vitest 的运行参数。第一项是 Vitest 子命令（默认 run），选中的文件或测试会在末尾追加。"
          },
          "extraArgs": {
            "title": "额外测试参数",
            "description": "同时追加到发现与运行命令的参数，每项作为独立 argv 元素。"
          },
          "timeoutMs": {
            "title": "测试超时（毫秒）",
            "description": "单次 Vitest 调用的超时时间（毫秒）；非正数或非法值在运行时忽略。"
          }
        }
      }
  },
  additionalProperties: false,
}

export const DEFAULT_TEST_SETTINGS_SCHEMA: SettingsSchema = Object.freeze(TEST_SETTINGS_SCHEMA)

/** 端口来源：对象、同步 getter 或异步 getter（每次调用求值，注册后经 `platform.portsFor` 懒取）。 */
export type VueTestPortsSource = ProviderPorts | (() => ProviderPorts | Promise<ProviderPorts>)

/** 设置来源：对象、同步 getter 或异步 getter（每次调用求值）。 */
export type VueTestSettingsSource =
  | Readonly<Record<string, unknown>>
  | (() => Readonly<Record<string, unknown>> | Promise<Readonly<Record<string, unknown>>>)

/** `createVueTestProvider` 的选项。 */
export interface VueTestProviderOptions {
  /** canonical id 前缀；默认 `vue`（`vue#test`）。 */
  readonly packId?: string | undefined
  /** 宿主端口 getter（注册函数传 `() => platform.portsFor(providerId)`）；省略 = `{}`。 */
  readonly ports?: VueTestPortsSource | undefined
  /** 设置 getter（注册函数传 `() => platform.settingsOf(providerId).value`）；省略 = `{}`。 */
  readonly settings?: VueTestSettingsSource | undefined
  /** 宿主平台标识（保留；行为不按平台分支）。 */
  readonly platform?: string | undefined
  /** 默认 runner 前缀；默认 `['node', 'node_modules/vitest/vitest.mjs']`（`settings.runner` 优先）。 */
  readonly runner?: readonly string[] | undefined
  /** 默认发现参数；默认 `['list', '--json', '--staticParse', '--includeTaskLocation']`（`settings.discoverArgs` 优先）。 */
  readonly discoverArgs?: readonly string[] | undefined
  /** 默认运行参数；默认 `['run', '--reporter=json', '--includeTaskLocation']`（`settings.runArgs` 优先）。 */
  readonly runArgs?: readonly string[] | undefined
  /** 默认额外参数；默认 `[]`（`settings.extraArgs` 优先）。 */
  readonly extraArgs?: readonly string[] | undefined
  /** 默认超时（毫秒）；默认 120000（`settings.timeoutMs` 优先）。 */
  readonly timeoutMs?: number | undefined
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

function cancelledError(
  providerId: ProviderId,
  what: string,
  logTail?: string,
): ProviderError {
  return new ProviderError(
    makeFailure(
      providerId,
      'execution',
      'cancelled',
      `Vitest ${what} for provider "${providerId}" was cancelled`,
      logTail,
    ),
  )
}

/** 合并 stdout / stderr（各自去掉尾部空白，非空才保留），按 stdout → stderr 排列。 */
function combineOutput(stdout: unknown, stderr: unknown): string {
  const parts: string[] = []
  const out = typeof stdout === 'string' ? stdout.trimEnd() : ''
  const err = typeof stderr === 'string' ? stderr.trimEnd() : ''
  if (out !== '') parts.push(out)
  if (err !== '') parts.push(err)
  return parts.join('\n')
}

/** 取文本最后 `limit` 个字符；空文本返回 undefined（不加省略号）。 */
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

/** 失败结果 message 的长度上限（保留开头，栈过长时截断）。 */
function clipMessage(text: string, limit = VUE_TEST_OUTPUT_TAIL_CHARS): string {
  const trimmed = text.trim()
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit)}…`
}

/** 去掉 ANSI SGR 颜色序列（Vitest 在管道下通常不输出，仍然防御）。 */
function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/gu, '')
}

function posixPathOf(value: string): string {
  return value.replace(/\\/gu, '/')
}

function normalizeRoot(root: string | undefined): string | undefined {
  if (root === undefined || root === '') return undefined
  let normalized = posixPathOf(root)
  while (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1)
  return normalized
}

/** 绝对路径在 root 下 → 相对 root；相对路径规范化反斜杠与 `./`；其它原样。 */
function relativePathOf(file: string, root: string | undefined): string {
  const normalized = posixPathOf(file).replace(/^\.\//u, '')
  const absolute = normalized.startsWith('/') || /^[A-Za-z]:\//u.test(normalized)
  if (!absolute) return normalized
  const normalizedRoot = normalizeRoot(root)
  if (normalizedRoot === undefined) return normalized
  if (normalizedRoot === '/') return normalized.slice(1)
  if (normalized === normalizedRoot) return normalized
  if (normalized.startsWith(`${normalizedRoot}/`)) {
    return normalized.slice(normalizedRoot.length + 1)
  }
  return normalized
}

/** Vitest 默认 include 的测试文件命名：`*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}`。 */
const VITEST_TEST_FILE = /\.(?:test|spec)\.(?:js|mjs|cjs|ts|mts|cts|jsx|tsx)$/u

/** 路径是否是 Vitest 默认测试文件命名（目录 / 普通源码 / `.vue` 均不是）。 */
function isVitestTestFile(uri: string): boolean {
  return VITEST_TEST_FILE.test(posixPathOf(uri).trim())
}

/** 边界安全：把绝对路径（root 下）转相对路径并拒绝 `..` / 工作区外绝对路径。 */
function workspaceRelativeOf(file: string, root: string | undefined): string | undefined {
  let value = posixPathOf(file).trim()
  const absolute = value.startsWith('/') || /^[A-Za-z]:\//u.test(value)
  if (absolute) {
    const normalizedRoot = normalizeRoot(root)
    if (normalizedRoot === undefined) return undefined
    if (normalizedRoot === '/') {
      value = value.slice(1)
    } else if (value.startsWith(`${normalizedRoot}/`)) {
      value = value.slice(normalizedRoot.length + 1)
    } else {
      return undefined
    }
  }
  while (value.startsWith('./')) value = value.slice(2)
  value = value.replace(/\/+$/u, '')
  if (value === '' || value === '.') return undefined
  if (value.split('/').some((segment) => segment === '..')) return undefined
  return value
}

function baseNameOf(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash === -1 ? path : path.slice(slash + 1)
}

/** 测试的规范 id：`<相对文件路径>::<发现名（Suite > test）>`。 */
export function vitestTestId(file: string, name: string): string {
  return `${file}::${name}`
}

/** 发现名（`Suite > test`）→ JSON 报告 `fullName` 形态（祖先与标题以空格连接）。 */
export function vitestRunNameOf(discoveredName: string): string {
  return discoveredName.split(' > ').join(' ')
}

/** 报告里的祖先标题 + 标题 → 发现名（`Suite > test`，与 `vitest list` 一致）。 */
function listNameOf(ancestorTitles: readonly string[], title: string): string {
  return [...ancestorTitles, title].filter((part) => part !== '').join(' > ')
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function finiteDuration(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function positionOf(location: unknown): Position | undefined {
  if (!isRecord(location)) return undefined
  const line = location['line']
  const column = location['column']
  if (
    typeof line !== 'number' ||
    !Number.isFinite(line) ||
    line < 0 ||
    typeof column !== 'number' ||
    !Number.isFinite(column) ||
    column < 0
  ) {
    return undefined
  }
  return { line: Math.floor(line), character: Math.floor(column) }
}

function zeroWidthRange(position: Position): Range {
  return { start: position, end: { line: position.line, character: position.character } }
}

/**
 * `vitest list` 的 location 换算成 0 基 LSP 零宽 range。
 *
 * - `static-parse`（`--staticParse`，默认）：源码映射给出 line 1 基、column 0 基；
 * - `runtime`（`--includeTaskLocation` 经调用栈）：line / column 都是 1 基。
 */
export type VitestListLocationMode = 'static-parse' | 'runtime'

function lspRangeOfVitestLocation(position: Position, mode: VitestListLocationMode): Range {
  const line = Math.max(0, Math.floor(position.line) - 1)
  const columnBase = mode === 'runtime' ? 1 : 0
  const character = Math.max(0, Math.floor(position.character) - columnBase)
  return { start: { line, character }, end: { line, character } }
}

/** 发现参数是否使用 `--staticParse`（决定 location 列号基准）。 */
function vitestLocationModeOf(
  config: Pick<VueTestConfig, 'discoverArgs' | 'extraArgs'>,
): VitestListLocationMode {
  return [...config.discoverArgs, ...config.extraArgs].includes('--staticParse')
    ? 'static-parse'
    : 'runtime'
}

// ─────────────────────────── JSON 提取 / 解析（纯函数） ───────────────────────────

/**
 * 从可能夹带日志的输出里取出 JSON 值（对象或数组）。
 *
 * 先整体 `JSON.parse`（Vitest JSON reporter 实测是纯 JSON）；失败时取首 `{`/`[` 到
 * 末 `}`/`]` 再试一次。解析失败返回 undefined（调用方决定是否算工具级失败）。
 */
function extractJsonValue(stdout: string, open: '[' | '{'): unknown {
  const text = stripAnsi(stdout).trim()
  if (text === '') return undefined
  try {
    return JSON.parse(text)
  } catch {
    // 可能被日志包裹：从后往前找以定界符开头的行，尝试解析到最后一个闭定界符。
  }
  const close = open === '[' ? ']' : '}'
  const end = text.lastIndexOf(close)
  if (end === -1) return undefined
  const starts: number[] = []
  let lineStart = 0
  for (const line of text.split('\n')) {
    if (line.trimStart().startsWith(open)) starts.push(lineStart + (line.length - line.trimStart().length))
    lineStart += line.length + 1
  }
  for (const start of starts.reverse()) {
    if (end <= start) continue
    try {
      return JSON.parse(text.slice(start, end + 1))
    } catch {
      // 试上一个候选起点
    }
  }
  return undefined
}

/**
 * 解析 `vitest list --json` 的 stdout 为条目数组。
 *
 * 纯函数，不做任何 IO。顶层不是数组 → undefined（与“合法空数组 `[]`”区分：后者
 * 返回 `[]`）；数组里形状不对的条目跳过。
 */
export function readVitestListEntries(stdout: string): readonly VitestListEntry[] | undefined {
  const parsed = extractJsonValue(stdout, '[')
  if (!Array.isArray(parsed)) return undefined
  const out: VitestListEntry[] = []
  for (const raw of parsed) {
    if (!isRecord(raw)) continue
    const name = typeof raw['name'] === 'string' ? raw['name'] : undefined
    const file = typeof raw['file'] === 'string' ? raw['file'] : undefined
    if (name === undefined || name === '' || file === undefined || file === '') continue
    const location = positionOf(raw['location'])
    out.push({
      name,
      file,
      ...(location === undefined ? {} : { location }),
    })
  }
  return out
}

/**
 * 把 `vitest list --json` 条目按文件分组成 `TestItem[]`（发现树）。
 *
 * 文件路径相对 root 归一；按 id 去重并保留首次出现顺序；location 转 0 基零宽 range
 * （`locationMode` 缺省 `'static-parse'`，与默认发现参数一致）。
 */
export function buildVitestTestItems(
  entries: readonly VitestListEntry[],
  root?: string,
  options: { readonly locationMode?: VitestListLocationMode } = {},
): readonly TestItem[] {
  const locationMode = options.locationMode ?? 'static-parse'
  const groups = new Map<string, TestItem[]>()
  const seen = new Set<string>()
  for (const entry of entries) {
    const file = relativePathOf(entry.file, root)
    if (file === '') continue
    const id = vitestTestId(file, entry.name)
    if (seen.has(id)) continue
    seen.add(id)
    let children = groups.get(file)
    if (children === undefined) {
      children = []
      groups.set(file, children)
    }
    children.push({
      id,
      label: entry.name,
      kind: 'test',
      uri: file,
      ...(entry.location === undefined
        ? {}
        : { range: lspRangeOfVitestLocation(entry.location, locationMode) }),
    })
  }
  return [...groups.entries()].map(([file, children]) => ({
    id: file,
    label: baseNameOf(file),
    kind: 'suite' as const,
    uri: file,
    children,
  }))
}

/**
 * 解析 `vitest list --json --staticParse` 输出为按文件分组的发现树。
 *
 * 输出不可解析为 JSON 数组时返回 undefined（调用方报 `discovery-failed`）。
 */
export function parseVitestCollectedItems(
  stdout: string,
  root?: string,
  options: { readonly locationMode?: VitestListLocationMode } = {},
): readonly TestItem[] | undefined {
  const entries = readVitestListEntries(stdout)
  if (entries === undefined) return undefined
  return buildVitestTestItems(entries, root, options)
}

function statusOfAssertion(raw: unknown): VitestReportAssertion['status'] {
  switch (raw) {
    case 'passed':
      return 'passed'
    case 'failed':
      return 'failed'
    default:
      return 'skipped'
  }
}

/**
 * 解析 Vitest `--reporter=json` 的 stdout 为归一报告。
 *
 * 顶层不是带 `testResults` 数组的对象 → undefined。断言状态只剩三种：passed /
 * failed / skipped（todo / pending / disabled 等一律 skipped）。
 */
export function parseVitestReport(stdout: string): VitestJsonReport | undefined {
  const parsed = extractJsonValue(stdout, '{')
  if (!isRecord(parsed) || !Array.isArray(parsed['testResults'])) return undefined
  const files: VitestReportFile[] = []
  for (const rawFile of parsed['testResults']) {
    if (!isRecord(rawFile)) continue
    const name = typeof rawFile['name'] === 'string' ? rawFile['name'] : ''
    if (name === '') continue
    const assertions: VitestReportAssertion[] = []
    const rawAssertions = Array.isArray(rawFile['assertionResults'])
      ? rawFile['assertionResults']
      : []
    for (const raw of rawAssertions) {
      if (!isRecord(raw)) continue
      const title = typeof raw['title'] === 'string' ? raw['title'] : ''
      const ancestorTitles = Array.isArray(raw['ancestorTitles'])
        ? raw['ancestorTitles'].filter((item): item is string => typeof item === 'string')
        : []
      const fallbackFullName = typeof raw['fullName'] === 'string' ? raw['fullName'] : ''
      const fullName = listNameOf(ancestorTitles, title) || fallbackFullName
      if (fullName === '') continue
      const durationMs = finiteDuration(raw['duration'])
      const messages = Array.isArray(raw['failureMessages'])
        ? raw['failureMessages'].filter((item): item is string => typeof item === 'string')
        : []
      const location = positionOf(raw['location'])
      assertions.push({
        title,
        ancestorTitles,
        fullName,
        status: statusOfAssertion(raw['status']),
        ...(durationMs === undefined ? {} : { durationMs: Math.round(durationMs) }),
        messages,
        ...(location === undefined ? {} : { location }),
      })
    }
    files.push({
      name,
      ...(typeof rawFile['status'] === 'string' ? { status: rawFile['status'] } : {}),
      message: typeof rawFile['message'] === 'string' ? rawFile['message'] : '',
      assertions,
    })
  }
  const numTotalTests =
    typeof parsed['numTotalTests'] === 'number' && Number.isFinite(parsed['numTotalTests'])
      ? parsed['numTotalTests']
      : files.reduce((sum, file) => sum + file.assertions.length, 0)
  return {
    ...(typeof parsed['success'] === 'boolean' ? { success: parsed['success'] } : {}),
    numTotalTests,
    files,
  }
}

const RESULT_SEVERITY: Readonly<Record<'skipped' | 'passed' | 'failed', number>> = Object.freeze({
  skipped: 0,
  passed: 1,
  failed: 2,
})

interface MappedVitestResult {
  readonly id: string
  readonly file: string
  readonly result: TestResult
}

/** 报告断言 → 带文件信息的 `TestResult`（按 id 合并重名，failed 优先）。 */
function mapVitestReportResults(
  report: VitestJsonReport,
  root: string | undefined,
  tailLimit: number,
): readonly MappedVitestResult[] {
  const entries = new Map<string, { file: string; result: TestResult }>()
  for (const file of report.files) {
    const relativeFile = relativePathOf(file.name, root)
    if (relativeFile === '') continue
    for (const assertion of file.assertions) {
      const id = vitestTestId(relativeFile, assertion.fullName)
      const failureText = assertion.messages.join('\n\n').trim()
      const failureTail = tailText(failureText, tailLimit)
      const location: Range | undefined =
        assertion.location === undefined ? undefined : zeroWidthRange(assertion.location)
      const candidate: TestResult = {
        id,
        status: assertion.status,
        ...(assertion.durationMs === undefined ? {} : { durationMs: assertion.durationMs }),
        ...(failureText === ''
          ? {}
          : { message: clipMessage(failureText, tailLimit) }),
        ...(failureTail === undefined ? {} : { outputTail: failureTail }),
        ...(location === undefined ? {} : { location: { uri: relativeFile, range: location } }),
      }
      const existing = entries.get(id)
      if (existing === undefined) {
        entries.set(id, { file: relativeFile, result: candidate })
        continue
      }
      const nextSeverity = RESULT_SEVERITY[assertion.status]
      const existingStatus = existing.result.status as 'skipped' | 'passed' | 'failed'
      const existingSeverity = RESULT_SEVERITY[existingStatus] ?? 0
      if (nextSeverity < existingSeverity) continue
      entries.set(id, {
        file: existing.file,
        result: {
          ...candidate,
          ...(candidate.message === undefined && existing.result.message !== undefined
            ? { message: existing.result.message }
            : {}),
        },
      })
    }
  }
  return [...entries.values()].map((entry) => ({
    id: entry.result.id,
    file: entry.file,
    result: entry.result,
  }))
}

/**
 * 解析 Vitest JSON 报告的 stdout 为逐项 `TestResult[]`（纯函数）。
 *
 * 不施加 items / 文件过滤；输出不可解析时返回 `[]`。同一 id 多行按 failed > passed >
 * skipped 合并；`message` 取失败消息（截断到 4096 字符）。
 */
export function parseVitestTestResults(stdout: string, root?: string): readonly TestResult[] {
  const report = parseVitestReport(stdout)
  if (report === undefined) return []
  return mapVitestReportResults(report, root, VUE_TEST_OUTPUT_TAIL_CHARS).map(
    (entry) => entry.result,
  )
}

/**
 * 把 `request.items` 解析成文件选择 + 测试选择（纯函数，不做 IO）。
 *
 * - 不含 `::` 的 id 视作套件 / 文件 id；
 * - 含 `::` 的 id 按第一个 `::` 分出文件与测试全名；
 * - 空 / 非字符串 / 工作区外绝对路径 / 含 `..` 的 id → 可读 `invalid-request` 失败。
 */
export function resolveVitestSelection(items: unknown, root: string | undefined): VitestSelection {
  if (!Array.isArray(items)) {
    return { ok: false, message: 'request.items must be an array of test item ids' }
  }
  const files: string[] = []
  const tests: VitestTestTarget[] = []
  const order = new Map<string, number>()
  const seenFiles = new Set<string>()
  const seenTests = new Set<string>()
  for (let index = 0; index < items.length; index += 1) {
    const raw: unknown = items[index]
    if (typeof raw !== 'string') {
      return {
        ok: false,
        message: `test item ids must be strings (item at index ${String(index)} is ${typeof raw})`,
      }
    }
    if (raw.trim() === '') {
      return {
        ok: false,
        message: `test item ids must be non-empty (item at index ${String(index)} is blank); pass ids returned by discover, or [] to run all tests`,
      }
    }
    const separator = raw.indexOf('::')
    if (separator === -1) {
      const file = workspaceRelativeOf(raw, root)
      if (file === undefined) {
        return {
          ok: false,
          message: `test item id ${JSON.stringify(raw)} is not a workspace-relative file path inside "${root ?? ''}" (pass the suite id returned by discover, or [] to run all tests)`,
        }
      }
      if (!seenFiles.has(file)) {
        seenFiles.add(file)
        files.push(file)
      }
      if (!order.has(file)) order.set(file, index)
      continue
    }
    const file = workspaceRelativeOf(raw.slice(0, separator), root)
    const name = raw.slice(separator + 2)
    if (file === undefined || name.trim() === '') {
      return {
        ok: false,
        message: `test item id ${JSON.stringify(raw)} is not a recognised "<file>::<Suite > test>" id (pass ids returned by discover, or [] to run all tests)`,
      }
    }
    const id = vitestTestId(file, name)
    if (!seenTests.has(id)) {
      seenTests.add(id)
      tests.push({ id, file, name, runName: vitestRunNameOf(name) })
    }
    if (!order.has(id)) order.set(id, index)
  }
  return { ok: true, files, tests, order }
}

// ─────────────────────────── 设置 / 端口 / 描述符 ───────────────────────────

interface VueTestConfig {
  readonly runner: readonly string[]
  readonly discoverArgs: readonly string[]
  readonly runArgs: readonly string[]
  readonly extraArgs: readonly string[]
  readonly timeoutMs: number
}

async function readSettings(
  source: VueTestSettingsSource | undefined,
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

function runnerOf(value: unknown, fallback: readonly string[]): readonly string[] {
  const strings = stringArrayOf(value)
  if (strings === undefined) return [...fallback]
  const first = strings[0]
  if (first === undefined || first.trim() === '') return [...fallback]
  return [...strings]
}

function nonEmptyArgvArrayOf(value: unknown, fallback: readonly string[]): readonly string[] {
  const strings = stringArrayOf(value)
  const first = strings?.[0]
  if (strings === undefined || first === undefined || first.trim() === '') return [...fallback]
  return [...strings]
}

function resolveConfig(
  settings: Readonly<Record<string, unknown>>,
  options: VueTestProviderOptions,
): VueTestConfig {
  return {
    runner: runnerOf(
      settings['runner'],
      options.runner === undefined ? VUE_TEST_RUNNER : options.runner,
    ),
    discoverArgs: nonEmptyArgvArrayOf(
      settings['discoverArgs'],
      options.discoverArgs === undefined ? VUE_TEST_DISCOVER_ARGS : options.discoverArgs,
    ),
    runArgs: nonEmptyArgvArrayOf(
      settings['runArgs'],
      options.runArgs === undefined ? VUE_TEST_RUN_ARGS : options.runArgs,
    ),
    extraArgs:
      stringArrayOf(settings['extraArgs']) ??
      (options.extraArgs === undefined ? [] : [...options.extraArgs]),
    timeoutMs:
      positiveTimeoutOf(settings['timeoutMs']) ??
      positiveTimeoutOf(options.timeoutMs) ??
      VUE_TEST_TIMEOUT_MS,
  }
}

async function resolvePorts(
  source: VueTestPortsSource | undefined,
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
      ...(error instanceof Error ? { cause: error } : {}),
    })
  }
  return isRecord(value) ? (value as ProviderPorts) : {}
}

/** 工作区里没有 `.vue` 源文件时，Vue provider 不必启动 Vitest（也避免无 Vitest 依赖的项目报错）。 */
const VUE_TEST_SCAN_SKIP_DIRECTORIES: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.nuxt',
  '.output',
  '.next',
  '.cache',
])
const VUE_TEST_SCAN_ENTRY_LIMIT = 6000

/**
 * 判断工作区是否可能包含 Vue 测试（至少存在一个 `.vue` 文件）。
 *
 * @returns true / false（扫描完整且没有）；`undefined` = 端口不可用、扫描失败或达到
 *   上限（调用方保持原行为，直接交给 Vitest，不错误地跳过有 Vue 文件的工程）。
 */
async function workspaceHasVueSource(
  workspace: WorkspaceReadPort | undefined,
  root: string,
  signal: AbortSignal,
): Promise<boolean | undefined> {
  if (workspace === undefined) return undefined
  const queue: string[] = ['']
  const seen = new Set<string>([''])
  let inspected = 0
  while (queue.length > 0) {
    if (signal.aborted) return undefined
    const directory = queue.shift()
    if (directory === undefined) break
    let entries: readonly unknown[]
    try {
      entries = await workspace.list(directory, root)
    } catch {
      return undefined
    }
    if (!Array.isArray(entries)) return undefined
    for (const raw of entries) {
      inspected += 1
      if (inspected > VUE_TEST_SCAN_ENTRY_LIMIT) return undefined
      if (!isRecord(raw) || typeof raw['name'] !== 'string' || typeof raw['kind'] !== 'string') continue
      const name = raw['name']
      if (raw['kind'] === 'directory') {
        if (VUE_TEST_SCAN_SKIP_DIRECTORIES.has(name) || name.startsWith('.')) continue
        const uri = directory === '' ? name : `${directory}/${name}`
        if (!seen.has(uri)) {
          seen.add(uri)
          queue.push(uri)
        }
        continue
      }
      if (raw['kind'] === 'file' && name.toLowerCase().endsWith('.vue')) return true
    }
  }
  return false
}

function testManifestEntry(): ManifestProvider {
  const entry = VUE_V2_MANIFEST.providers?.find(
    (provider) => provider.id === VUE_TEST_PROVIDER_LOCAL_ID,
  )
  if (entry === undefined) {
    throw new Error(`Vue v2 manifest is missing provider "${VUE_TEST_PROVIDER_LOCAL_ID}"`)
  }
  return entry
}

interface TestDescriptorBase {
  readonly id: ProviderId
  readonly name: string
  readonly capabilities: readonly string[]
  readonly availability: 'auto' | 'optIn'
}

/** 从 manifest 派生 descriptor 的公共元数据；manifest 是事实来源。 */
function testDescriptorBase(packId: string): TestDescriptorBase {
  const declared = manifestProviderDescriptor(VUE_V2_MANIFEST, testManifestEntry())
  if (declared.role !== 'test' || !('capabilities' in declared)) {
    throw new Error(
      `Vue v2 manifest entry "${VUE_TEST_PROVIDER_LOCAL_ID}" must declare role "test" with capabilities`,
    )
  }
  return {
    id: makeProviderId(packId, VUE_TEST_PROVIDER_LOCAL_ID),
    name: declared.name,
    capabilities: [...declared.capabilities],
    availability: declared.availability ?? 'auto',
  }
}

// ─────────────────────────── argv / 执行 ───────────────────────────

/** 目标以 `-` 开头时改为 root 下的绝对路径，避免被 Vitest CLI 当成选项。 */
function safeFilterTarget(target: string, root: string): string {
  if (!target.startsWith('-')) return target
  const base = normalizeRoot(root)
  if (base === undefined) return target
  return `${base}/${target.replace(/^\/+/u, '')}`
}

/**
 * 发现 argv（runner 之后的部分）：`[子命令, ...目标, ...其余 discoverArgs, ...extraArgs]`。
 * 目标放在选项之前（`--json` 的可选值不会吞掉位置过滤）。
 */
export function vitestDiscoverArgvOf(
  config: Pick<VueTestConfig, 'discoverArgs' | 'extraArgs'>,
  targets: readonly string[],
  root: string,
): readonly string[] {
  const [subcommand, ...rest] = config.discoverArgs
  const safe = targets.filter((target) => target.trim() !== '').map((target) => safeFilterTarget(target, root))
  return [subcommand ?? 'list', ...safe, ...rest, ...config.extraArgs]
}

/**
 * 运行 argv（runner 之后的部分）：
 * `[子命令, ...其余 runArgs, ...extraArgs, ...(-t pattern), ...目标]`。
 */
export function vitestRunArgvOf(
  config: Pick<VueTestConfig, 'runArgs' | 'extraArgs'>,
  targets: readonly string[],
  pattern: string | undefined,
  root: string,
): readonly string[] {
  const [subcommand, ...rest] = config.runArgs
  const safe = targets.filter((target) => target.trim() !== '').map((target) => safeFilterTarget(target, root))
  const patternArgs = pattern === undefined ? [] : ['-t', pattern]
  return [subcommand ?? 'run', ...rest, ...config.extraArgs, ...patternArgs, ...safe]
}

/** 目标全名 → `-t` 正则：锚定并转义每个 runName，多个用 alternation 合并。 */
export function vitestNamePatternOf(runNames: readonly string[]): string | undefined {
  if (runNames.length === 0) return undefined
  return `^(?:${runNames.map((name) => escapeRegExp(name)).join('|')})$`
}

function sameArgs(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/**
 * 默认 runner 的本地 `vitest.mjs` 是否存在失败 → 回退 npx。
 *
 * 只匹配**本地入口文件**缺失的明确信号（含 `node_modules/vitest/vitest.mjs` 路径且
 * 是 module-not-found / ENOENT）；项目测试代码里缺别的模块不触发回退。
 */
function missingLocalVitest(text: string): boolean {
  if (!text.includes('node_modules/vitest/vitest.mjs')) return false
  return /Cannot find module|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|\bENOENT\b/u.test(text)
}

/**
 * 经 ExecutionPort 执行 Vitest。默认 runner 且本地入口缺失时回退一次 npx。
 */
async function executeVitest(
  execution: ExecutionPort,
  providerId: ProviderId,
  config: Pick<VueTestConfig, 'runner' | 'timeoutMs'>,
  vitestArgs: readonly string[],
  cwd: string,
  signal: AbortSignal,
  purpose: string,
): Promise<ExecutionResult> {
  const requestBase = {
    providerId,
    cwd,
    signal,
    timeoutMs: config.timeoutMs,
    purpose,
  }
  const canFallback =
    config.runner[0] === VUE_TEST_RUNNER[0] && sameArgs(config.runner, VUE_TEST_RUNNER)
  const first: ExecutionRequest = {
    ...requestBase,
    command: config.runner[0] ?? VUE_TEST_RUNNER[0]!,
    args: [...config.runner.slice(1), ...vitestArgs],
  }
  const fallback: ExecutionRequest = {
    ...requestBase,
    command: VUE_TEST_NPX_RUNNER[0] ?? 'npx',
    args: [...VUE_TEST_NPX_RUNNER.slice(1), ...vitestArgs],
  }
  try {
    const result = await execution.exec(first)
    if (
      canFallback &&
      result.exitCode !== 0 &&
      result.timedOut !== true &&
      result.cancelled !== true &&
      missingLocalVitest(`${result.stdout}\n${result.stderr}`)
    ) {
      return await execution.exec(fallback)
    }
    return result
  } catch (error) {
    if (!canFallback || !missingLocalVitest(errorMessage(error))) throw error
    return await execution.exec(fallback)
  }
}

// ─────────────────────────── 结果汇总辅助 ───────────────────────────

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
      `Vitest run for provider "${providerId}" was cancelled`,
      outputTail,
    ),
  }
}

function runFailureOf(error: unknown, providerId: ProviderId): ProviderFailure {
  if (error instanceof ProviderError) {
    return {
      ...error.failure,
      ...(error.failure.providerId === undefined ? { providerId } : {}),
    }
  }
  if (isProviderFailure(error)) {
    return {
      ...error,
      ...(error.providerId === undefined ? { providerId } : {}),
    }
  }
  return makeFailure(
    providerId,
    'test',
    'execution-failed',
    `provider "${providerId}" could not run Vitest: ${errorMessage(error)}`,
  )
}

function sumDurations(values: readonly (number | undefined)[]): number | undefined {
  let total: number | undefined
  for (const value of values) {
    if (value === undefined) continue
    total = (total ?? 0) + value
  }
  return total
}

function combineTails(values: readonly (string | undefined)[], limit: number): string | undefined {
  const parts = values.filter((value): value is string => value !== undefined && value !== '')
  if (parts.length === 0) return undefined
  return tailText(parts.join('\n'), limit)
}

// ─────────────────────────── run 分组执行 ───────────────────────────

interface VitestRunPlan {
  readonly files: readonly string[]
  /** 提供时启用 `-t` 选择并只保留 acceptedIds 的结果。 */
  readonly acceptedTestIds?: ReadonlySet<string>
  readonly pattern?: string
}

interface VitestRunGroupOutcome {
  readonly results: readonly TestResult[]
  readonly durationMs?: number
  readonly outputTail?: string
  readonly failure?: ProviderFailure
  readonly cancelled?: boolean
}

function filterMappedResults(
  mapped: readonly MappedVitestResult[],
  plan: VitestRunPlan,
): readonly MappedVitestResult[] {
  if (plan.acceptedTestIds !== undefined) {
    return mapped.filter((entry) => plan.acceptedTestIds!.has(entry.id))
  }
  if (plan.files.length > 0) {
    const wanted = new Set(plan.files)
    return mapped.filter((entry) => wanted.has(entry.file))
  }
  return mapped
}

async function executeRunGroup(
  execution: ExecutionPort,
  providerId: ProviderId,
  config: VueTestConfig,
  root: string,
  signal: AbortSignal,
  plan: VitestRunPlan,
  tailLimit: number,
): Promise<VitestRunGroupOutcome> {
  const vitestArgs = vitestRunArgvOf(config, plan.files, plan.pattern, root)
  let result: ExecutionResult
  try {
    result = await executeVitest(
      execution,
      providerId,
      config,
      vitestArgs,
      root,
      signal,
      'Vitest test run',
    )
  } catch (error) {
    if (signal.aborted) return { results: [], cancelled: true, failure: makeFailure(providerId, 'test', 'cancelled', `Vitest run for provider "${providerId}" was cancelled`) }
    return { results: [], failure: runFailureOf(error, providerId) }
  }

  const rawOutput = combineOutput(result.stdout, result.stderr)
  const outputTail = tailText(rawOutput, tailLimit)
  const durationMs = finiteDuration(result.durationMs)
  const report = parseVitestReport(typeof result.stdout === 'string' ? result.stdout : '')
  const mapped =
    report === undefined ? [] : mapVitestReportResults(report, root, tailLimit)
  const results = filterMappedResults(mapped, plan).map((entry) => entry.result)
  const meta = {
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(outputTail === undefined ? {} : { outputTail }),
  }

  if (signal.aborted || result.cancelled === true) {
    return {
      results,
      ...meta,
      cancelled: true,
      failure: makeFailure(
        providerId,
        'test',
        'cancelled',
        `Vitest run for provider "${providerId}" was cancelled`,
        outputTail,
      ),
    }
  }
  if (result.timedOut === true) {
    return {
      results,
      ...meta,
      failure: makeFailure(
        providerId,
        'test',
        'timeout',
        `Vitest run timed out after ${String(config.timeoutMs)}ms`,
        outputTail,
      ),
    }
  }

  const exitCode = result.exitCode
  if (exitCode === 0) {
    if (report === undefined) {
      const detail = outputTail === undefined ? '' : `: ${summaryTail(rawOutput)}`
      return {
        results: [],
        ...meta,
        failure: makeFailure(
          providerId,
          'test',
          'execution-failed',
          `Vitest exited with code 0 without producing a parseable JSON report${detail}`,
          outputTail,
        ),
      }
    }
    return { results, ...meta }
  }

  if (results.some((entry) => entry.status === 'failed')) {
    // 正常失败运行：单项失败体现在 results[].status / message，不填工具级 failure。
    return { results, ...meta }
  }

  // Vitest 对“没有测试文件 / 过滤没有命中”默认以退出码 1 结束：报告空 → 交给调用方
  // 决定是 passed-empty（运行全部）还是补缺失项（选择了具体 items）。
  if (report !== undefined && report.numTotalTests === 0 && report.files.length === 0) {
    return { results: [], ...meta }
  }

  const fileMessages = report === undefined
    ? ''
    : report.files
        .map((file) => file.message.trim())
        .filter((message) => message !== '')
        .join('\n')
  const signalText =
    typeof result.signal === 'string' && result.signal !== '' ? ` (signal ${result.signal})` : ''
  const failureMessage =
    exitCode === null
      ? `Vitest was terminated before reporting results${signalText}${outputTail === undefined ? '' : `: ${summaryTail(rawOutput)}`}`
      : fileMessages !== ''
        ? `Vitest exited with code ${String(exitCode)} without reporting a failed test: ${clipMessage(fileMessages, 1_000)}`
        : `Vitest exited with code ${String(exitCode)} without reporting test results${outputTail === undefined ? '' : `: ${summaryTail(rawOutput)}`}`
  const summaryResult: TestResult = {
    id: VITEST_SUMMARY_RESULT_ID,
    status: 'failed',
    message: clipMessage(failureMessage),
  }
  return {
    results: [...results, summaryResult],
    ...meta,
    failure: makeFailure(
      providerId,
      'test',
      'execution-failed',
      failureMessage,
      outputTail,
    ),
  }
}

// ─────────────────────────── provider 工厂 ───────────────────────────

/**
 * 创建 Vue 的 test provider（默认 `vue#test`）。
 *
 * 端口与设置在每次调用时懒读（注册完成后传 getter 即可）；`run()` 使用
 * `TestRunContext.execution`（缺失时回退 `ports.execution`），`discover()` 使用
 * `ports.execution`。生产代码只经宿主执行端口启动进程。
 */
export function createVueTestProvider(options: VueTestProviderOptions = {}): TestProvider {
  const base = testDescriptorBase(options.packId ?? VUE_PACK_ID)
  const providerId = base.id
  const tailLimit = VUE_TEST_OUTPUT_TAIL_CHARS
  /*
   * “工作区里有没有 .vue 源文件”的短缓存：文件级发现会在每次保存后触发，
   * 不能每次都目录全扫。5 秒足够覆盖连续保存；首次/新增 Vue 文件最多延迟一次。
   */
  let vueSourceProbe: { readonly root: string; readonly value: boolean | undefined; readonly at: number } | undefined
  const hasVueSource = async (
    workspace: WorkspaceReadPort | undefined,
    root: string,
    signal: AbortSignal,
  ): Promise<boolean | undefined> => {
    const now = Date.now()
    if (vueSourceProbe !== undefined && vueSourceProbe.root === root && now - vueSourceProbe.at < 5_000) {
      return vueSourceProbe.value
    }
    const value = await workspaceHasVueSource(workspace, root, signal)
    if (!signal.aborted) vueSourceProbe = { root, value, at: now }
    return value
  }

  return {
    id: providerId,
    role: 'test',
    name: base.name,
    scope: 'language',
    languages: ['vue'],
    capabilities: base.capabilities,
    availability: base.availability,

    async discover(
      request: TestDiscoverRequest,
      ctx: ProviderCallContext,
    ): Promise<readonly TestItem[]> {
      if (ctx.signal.aborted) throw cancelledError(providerId, 'discovery')
      const rawUri = typeof request.uri === 'string' ? request.uri.trim() : ''
      if (rawUri !== '' && !isVitestTestFile(relativePathOf(posixPathOf(rawUri), ctx.root))) {
        // 文件级请求指向普通源码（`.ts` / `.vue` 等）或目录：不读设置 / 端口，也不起进程。
        return []
      }
      const settings = await readSettings(options.settings, providerId)
      const config = resolveConfig(settings, options)
      if (ctx.signal.aborted) throw cancelledError(providerId, 'discovery')

      const ports = await resolvePorts(options.ports, providerId)
      /*
       * 不是 Vue 工程（没有 .vue 源文件）时，Vue 测试 provider 不认领任何测试：
       * 同一工作区的普通 TS / JS Vitest 测试归 `typescript#test` 管，避免两个
       * provider 在编辑器同一行上重叠。`undefined`（无 workspace 端口 / 扫描失败）
       * 保持原行为，不错误跳过。
       */
      if ((await hasVueSource(ports.workspace as WorkspaceReadPort | undefined, ctx.root, ctx.signal)) === false) {
        if (ctx.signal.aborted) throw cancelledError(providerId, 'discovery')
        return []
      }
      if (ctx.signal.aborted) throw cancelledError(providerId, 'discovery')
      const execution = ports.execution
      if (execution === undefined) {
        throw new ProviderError({
          providerId,
          domain: 'permission',
          code: 'permission-denied',
          message: `provider "${providerId}" cannot discover tests: the execution port is unavailable (process.exec is not granted to this provider or the host did not inject an execution port)`,
        })
      }
      if (ctx.signal.aborted) throw cancelledError(providerId, 'discovery')

      if (ctx.signal.aborted) throw cancelledError(providerId, 'discovery')
      const targets =
        rawUri === '' ? [] : [relativePathOf(posixPathOf(rawUri), ctx.root)]
      const vitestArgs = vitestDiscoverArgvOf(config, targets, ctx.root)

      let result: ExecutionResult
      try {
        result = await executeVitest(
          execution,
          providerId,
          config,
          vitestArgs,
          ctx.root,
          ctx.signal,
          'Vitest test discovery',
        )
      } catch (error) {
        if (ctx.signal.aborted) throw cancelledError(providerId, 'discovery')
        if (error instanceof ProviderError) throw withProviderId(error, providerId)
        throw new ProviderError({
          providerId,
          domain: 'execution',
          code: 'execution-failed',
          message: `provider "${providerId}" could not run Vitest discovery: ${errorMessage(error)}`,
          ...(error instanceof Error ? { cause: error } : {}),
        })
      }
      if (ctx.signal.aborted) throw cancelledError(providerId, 'discovery')

      const outputTail = tailText(combineOutput(result.stdout, result.stderr), tailLimit)
      if (result.timedOut === true) {
        throw new ProviderError({
          providerId,
          domain: 'execution',
          code: 'timeout',
          message: `Vitest discovery timed out after ${String(config.timeoutMs)}ms${
            outputTail === undefined ? '' : `: ${outputTail}`
          }`,
          ...(outputTail === undefined ? {} : { logTail: outputTail }),
        })
      }
      if (result.cancelled === true) throw cancelledError(providerId, 'discovery', outputTail)

      const exitCode = result.exitCode
      if (exitCode !== 0) {
        const exit =
          exitCode === null
            ? `signal ${result.signal ?? 'unknown'}`
            : `exit code ${String(exitCode)}`
        throw new ProviderError({
          providerId,
          domain: 'test',
          code: 'discovery-failed',
          message: `Vitest discovery failed (${exit})${
            outputTail === undefined ? '' : `: ${outputTail}`
          }`,
          ...(outputTail === undefined ? {} : { logTail: outputTail }),
        })
      }
      const entries = readVitestListEntries(typeof result.stdout === 'string' ? result.stdout : '')
      if (entries === undefined) {
        throw new ProviderError({
          providerId,
          domain: 'test',
          code: 'discovery-failed',
          message:
            'Vitest discovery exited with code 0 but did not output a parseable JSON test list (a test file may have failed to load)' +
            (outputTail === undefined ? '' : `: ${outputTail}`),
          ...(outputTail === undefined ? {} : { logTail: outputTail }),
        })
      }
      return buildVitestTestItems(entries, ctx.root, { locationMode: vitestLocationModeOf(config) })
    },

    async run(request: TestRunRequest, ctx: TestRunContext): Promise<TestRunResult> {
      if (ctx.signal.aborted) return cancelledRunResult(providerId, [], undefined, undefined)

      const settings = await readSettings(options.settings, providerId)
      const config = resolveConfig(settings, options)
      if (ctx.signal.aborted) return cancelledRunResult(providerId, [], undefined, undefined)

      const ports = await resolvePorts(options.ports, providerId)
      let execution: ExecutionPort | undefined = (
        ctx as { readonly execution?: ExecutionPort | undefined }
      ).execution
      if (execution === undefined) execution = ports.execution
      if (execution === undefined) {
        throw new ProviderError({
          providerId,
          domain: 'permission',
          code: 'permission-denied',
          message: `provider "${providerId}" cannot run tests: the execution port is unavailable (process.exec is not granted to this provider or the host did not inject an execution port)`,
        })
      }
      if (ctx.signal.aborted) return cancelledRunResult(providerId, [], undefined, undefined)

      const selection = resolveVitestSelection(request.items, ctx.root)
      if (!selection.ok) {
        return {
          status: 'failed',
          results: [],
          failure: makeFailure(providerId, 'test', 'invalid-request', selection.message),
        }
      }

      const collected: TestResult[] = []
      const durations: (number | undefined)[] = []
      const tails: (string | undefined)[] = []

      const toolFailure = (
        outcome: VitestRunGroupOutcome,
      ): TestRunResult | undefined => {
        if (outcome.failure === undefined) return undefined
        const cancelled = outcome.cancelled === true || outcome.failure.code === 'cancelled'
        const results = [...collected, ...outcome.results]
        const durationMs = sumDurations([...durations, outcome.durationMs])
        const outputTail = combineTails([...tails, outcome.outputTail], tailLimit)
        return {
          status: cancelled ? 'cancelled' : 'failed',
          results,
          ...(cancelled ? { cancelled: true } : {}),
          ...(durationMs === undefined ? {} : { durationMs }),
          ...(outputTail === undefined ? {} : { outputTail }),
          failure:
            outcome.failure.providerId === undefined
              ? { ...outcome.failure, providerId }
              : outcome.failure,
        }
      }

      const runAll = selection.files.length === 0 && selection.tests.length === 0
      if (selection.files.length > 0 || runAll) {
        const outcome = await executeRunGroup(
          execution,
          providerId,
          config,
          ctx.root,
          ctx.signal,
          { files: selection.files },
          tailLimit,
        )
        const failure = toolFailure(outcome)
        if (failure !== undefined) return failure
        collected.push(...outcome.results)
        durations.push(outcome.durationMs)
        tails.push(outcome.outputTail)
      }

      if (selection.tests.length > 0) {
        const pattern = vitestNamePatternOf(selection.tests.map((test) => test.runName))
        const acceptedTestIds = new Set(selection.tests.map((test) => test.id))
        const files = [...new Set(selection.tests.map((test) => test.file))]
        const outcome = await executeRunGroup(
          execution,
          providerId,
          config,
          ctx.root,
          ctx.signal,
          {
            files,
            acceptedTestIds,
            ...(pattern === undefined ? {} : { pattern }),
          },
          tailLimit,
        )
        const failure = toolFailure(outcome)
        if (failure !== undefined) return failure
        collected.push(...outcome.results)
        durations.push(outcome.durationMs)
        tails.push(outcome.outputTail)
      }

      // 选中的项在报告里完全没有结果（被删除 / 改名 / -t 不匹配）：显式补 failed，
      // 不静默当作通过。
      const results = [...collected]
      const seenIds = new Set(results.map((entry) => entry.id))
      for (const file of selection.files) {
        const prefix = `${file}::`
        if (results.some((entry) => entry.id.startsWith(prefix))) continue
        results.push({
          id: file,
          status: 'failed',
          message: `Vitest reported no test results for "${file}" (the file may contain no tests, or the filter did not match any test file)`,
        })
      }
      for (const test of selection.tests) {
        if (seenIds.has(test.id)) continue
        results.push({
          id: test.id,
          status: 'failed',
          message: `Vitest reported no result for test "${test.id}" (it may have been removed, renamed, or filtered out)`,
        })
      }

      const indexOf = (result: TestResult): number => {
        const direct = selection.order.get(result.id)
        if (direct !== undefined) return direct
        const separator = result.id.indexOf('::')
        const file = separator === -1 ? result.id : result.id.slice(0, separator)
        return selection.order.get(file) ?? Number.MAX_SAFE_INTEGER
      }
      results.sort((left, right) => indexOf(left) - indexOf(right))

      const durationMs = sumDurations(durations)
      const outputTail = combineTails(tails, tailLimit)
      const status: TestStatus =
        results.some((entry) => entry.status === 'failed')
          ? 'failed'
          : results.length > 0 && results.every((entry) => entry.status === 'skipped')
            ? 'skipped'
            : 'passed'
      return {
        status,
        results,
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(outputTail === undefined ? {} : { outputTail }),
      }
    },
  }
}
