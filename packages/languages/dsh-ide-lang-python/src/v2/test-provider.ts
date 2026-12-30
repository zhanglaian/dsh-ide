/**
 * Python 测试 provider（W4，`python#test`）：pytest 经宿主 `ExecutionPort` 执行。
 *
 * 只支持 pytest（`python -m pytest`）；不实现 unittest。所有进程都由宿主注入的
 * 执行端口启动，本文件不 import `node:child_process`、不读盘、不写盘、不访问网络。
 *
 * 默认命令与参数（设置可覆盖，见 `DEFAULT_TEST_SETTINGS_SCHEMA`）：
 *
 * - 发现：`python -m pytest --collect-only -q`（`request.uri` 非空时作为独立参数追加）
 *   - stdout 每行一个 pytest node id（`tests/a.py::test_one` /
 *     `tests/a.py::Class::test_two` / `tests/a.py::test_p[param]`），按文件分组为
 *     `kind:'suite'` 的树；`suite.id === uri === 相对文件路径`、`label` 为 basename，
 *     子项 `id` 为完整 node id、`label` 去掉文件前缀（如 `Class::test_two`）、
 *     `uri` 为文件路径。`parsePytestCollectedItems` 本身不填写 `range`（纯解析，
 *     不伪造位置）。绝对路径在工作区 root 下时转为相对路径。输出按首次出现顺序
 *     排列并去重；警告 / 空行 / 汇总行被忽略。
 *   - 文件级快速门：`request.uri` 非空且不是 `.py`、或文件名不符合 pytest 默认测试
 *     命名（`test_*.py` / `*_test.py`）时直接返回 `[]`，不启动 pytest（也不读取
 *     设置 / 端口）。无 uri 的全量发现不受影响；命名匹配时仍以 pytest 的收集结果
 *     为准（exit 5 等语义不变）。
 *   - 定义行 `range`：发现成功后，若存在 workspace 只读端口（`project.read`），
 *     按叶子项的 `uri` 懒读每个相关 `.py` 文件一次，用 `@codemirror/lang-python`
 *     语法树把 node id 映射到 `def` 行（顶层 / `async def` / `class Test*` 方法 /
 *     嵌套类 / 装饰器；参数后缀 `[...]` 去掉后匹配）。`range` 是 `def` 行上函数名
 *     token 的 0-based 起始/结束列（装饰器行不算）。未知映射保持无 `range`；
 *     workspace 不可用、读文件失败或解析失败时安静降级为无 `range`，不影响发现。
 *   - 退出码 5（pytest 未收集到测试）→ 返回 `[]`，不是错误。
 *   - 其它非 0（含被信号终止且非超时/取消）→ 抛 `ProviderError`
 *     `{ domain:'test', code:'discovery-failed', providerId, message, logTail }`；
 *     message / logTail 取 stdout+stderr 合并后的**最后 4096 个字符**（超出截断）。
 *   - `ctx.signal` 已中止 / `result.cancelled` → `ProviderError { domain:'execution',
 *     code:'cancelled' }`；`result.timedOut` → `{ domain:'execution', code:'timeout' }`；
 *     执行器抛错 → `{ domain:'execution', code:'execution-failed' }`（已是
 *     `ProviderError` 的保留其 domain/code 并补 `providerId`）。
 *   - 缺少 execution 端口（`process.exec` 未授权或宿主未注入）→ `ProviderError
 *     { domain:'permission', code:'permission-denied', providerId }`。
 *
 * - 运行：`python -m pytest -v --tb=short`（`request.items` 非空时作为独立参数追加）
 *   - `items` 里通常是发现阶段得到的 node id（如 `tests/a.py::test_one`），也支持
 *     测试套件的文件路径；空数组表示运行全部。`rerunFailed` 不单独实现方法：调用方
 *     把失败的 node id 作为 `items` 传入 `run()` 即只重跑这些项（能力词表见 shared）。
 *   - 参数注入防护：每个 item 原样作为一个 argv 元素传入（不经过 shell）；空/纯空白
 *     项被忽略。若任一目标以 `-` 开头（pathological 的工作区名或选项样字符串），
 *     在位置参数前插入 `--` 终止选项解析，避免被 pytest 当成选项。
 *     设置 `extraArgs` 追加在基础参数之后、目标之前。
 *   - 解析 stdout 的两种行：
 *     1) verbose：`tests/a.py::test_x PASSED [ 50%]`（百分比可省；SKIPPED/XFAIL 可带
 *        `(reason)`；ERROR 记为 failed）；
 *     2) `-rA` 短摘要：`PASSED tests/a.py::test_x`、`FAILED tests/a.py::test_x - msg`、
 *        `ERROR tests/a.py::test_bad - msg`（`SKIPPED [1] file:line: reason` 没有 node
 *        id，被忽略）。
 *     同一 node id 多行按“failed > passed > skipped”合并（teardown ERROR 会覆盖
 *     PASSED），摘要里的 ` - message` 作为 `TestResult.message`。XFAIL 记为 skipped，
 *     XPASS 记为 passed。`location` / 单测耗时解析不到时省略；总 `durationMs` 取
 *     `ExecutionResult.durationMs`。
 *   - 整体状态：取消 > 失败 > 全跳过 > 通过。
 *     * 运行器报告 `cancelled` 或 `ctx.signal` 已中止 → `{ status:'cancelled',
 *       cancelled:true, results: 已解析项, failure:{ domain:'test', code:'cancelled' } }`
 *       （不抛；取消是正常结果）。
 *     * `timedOut` → `{ status:'failed', results: 已解析项, failure:{ domain:'test',
 *       code:'timeout', message, logTail } }`。
 *     * 退出码 5（未收集到测试）→ `{ status:'passed', results: [] }`（约定为“通过且
 *       无结果”，不是错误也不是 skipped）。
 *     * 退出码 0：若无任何可解析行，补一个汇总结果 `{ id:'__pytest__', status:'passed' }`；
 *       若全部结果都是 skipped → 整体 `status:'skipped'`；否则 `passed`。
 *     * 退出码 1：整体 failed；若解析不到任何 failed 项（例如自定义了不可解析的
 *       args），补汇总结果 `{ id:'__pytest__', status:'failed', message }`。
 *     * 其它退出码 / 被信号终止：整体 failed，`failure:{ domain:'test',
 *       code:'execution-failed', message, logTail }`；无 failed 项时同样补 `__pytest__`
 *       汇总结果。
 *     * 执行器抛错：返回 `{ status:'failed', results: [], failure }`（若是
 *       `ProviderError` / `ProviderFailure` 保留其 domain/code 并补 providerId；否则
 *       `{ domain:'test', code:'execution-failed' }`），不抛。
 *     * **单项测试失败（退出码 1 / 结果里有 failed）不填 `TestRunResult.failure`**：
 *       失败体现在 `results[].status === 'failed'` 与 `message`；`failure` 只用于
 *       超时 / 取消 / 异常退出 / 执行器异常等工具级失败。
 *   - 缺少 `ctx.execution`（RoleGateway 会在调用前拒绝；直接调用时防御）会尝试
 *     `options.ports` 的 execution；仍缺失则抛 `ProviderError { domain:'permission',
 *     code:'permission-denied' }`（不返回 failed 结果）。
 *   - `request.debug` 忽略（调试入口由 debug-locator 基于 test-item 生成）。
 *
 * 设置（注册时以 `DEFAULT_TEST_SETTINGS_SCHEMA` 传给 `registerProvider`）：
 * `command`、`discoverArgs`、`runArgs`、`extraArgs`、`timeoutMs`。每次调用懒读
 * `settings` getter（`platform.settingsOf(providerId).value`）；非法的单字段在运行时
 * 回退到选项 / 内置默认值（问题通过 `platform.settingsOf(...).issues` 暴露）。设置
 * getter 抛错 → `ProviderError { domain:'settings', code:'invalid-settings' }`。
 * `ports` / `settings` 可以是对象、同步 getter 或异步 getter；端口在注册完成后再取，
 * 每次调用按 `platform.portsFor(providerId)`（manifest 权限裁剪）懒取。
 *
 * `platform` 选项保留给调用方对齐其它 provider 工厂；当前默认命令在所有平台都是
 * `python`，因此暂不参与行为。macOS 的 `/usr/bin` 通常只有 `python3`、Web 宿主进程
 * 的 PATH 也常没有 `python` 别名：默认 `python` 执行返回 ENOENT 时，会 best-effort
 * 回退到 `python3` 一次（Windows 不启用；用户自定义的其它命令不替换）。
 */
import { pythonLanguage } from '@codemirror/lang-python'
import type {
  ExecutionPort,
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
  WorkspaceReadPort,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  ProviderError,
  isProviderFailure,
  makeProviderId,
  manifestProviderDescriptor,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { PYTHON_PACK_ID, PYTHON_V2_MANIFEST } from './manifest.js'

/** manifest / canonical id 使用的包内 provider key。 */
export const PYTHON_TEST_PROVIDER_LOCAL_ID = 'test'

/** 默认 Python 解释器命令（设置 `command` 可覆盖；非 Windows 缺 `python` 时运行期回退 `python3`）。 */
export const PYTHON_TEST_COMMAND = 'python'

/** 默认发现参数（设置 `discoverArgs` 可覆盖）。 */
export const PYTHON_TEST_DISCOVER_ARGS: readonly string[] = Object.freeze([
  '-m',
  'pytest',
  '--collect-only',
  '-q',
])

/** 默认运行参数（设置 `runArgs` 可覆盖）；`-v --tb=short` 让逐项结果可解析。 */
export const PYTHON_TEST_RUN_ARGS: readonly string[] = Object.freeze([
  '-m',
  'pytest',
  '-v',
  '--tb=short',
])

/** 默认单次执行超时（毫秒）。 */
export const PYTHON_TEST_TIMEOUT_MS = 120_000

/** 输出尾 / 失败消息里保留的最大字符数。 */
export const PYTHON_TEST_OUTPUT_TAIL_CHARS = 4096

/** 解析不到逐项结果时生成的汇总结果 id。 */
export const PYTEST_SUMMARY_RESULT_ID = '__pytest__'

/**
 * 测试 provider 的设置 Schema（通过 shared `validateSettingsSchema`）。
 *
 * `additionalProperties:false` 让拼错的键出现在 `settingsOf(...).issues` 里；
 * 默认值来自本文件的命令/参数/超时常量。
 */
const TEST_SETTINGS_SCHEMA: SettingsSchema = {
  type: 'object',
  title: 'Python tests',
  description:
    'Settings for the Python test provider. pytest is executed through the host execution port (process.exec).',
  properties: {
    command: {
      type: 'string',
      default: PYTHON_TEST_COMMAND,
      description: 'Python interpreter executable used to run pytest.',
    },
    discoverArgs: {
      type: 'array',
      items: { type: 'string' },
      default: [...PYTHON_TEST_DISCOVER_ARGS],
      description:
        'Arguments for test discovery; replaces the default "-m pytest --collect-only -q". The requested uri is appended as a separate argument when present.',
    },
    runArgs: {
      type: 'array',
      items: { type: 'string' },
      default: [...PYTHON_TEST_RUN_ARGS],
      description:
        'Arguments for a test run; replaces the default "-m pytest -v --tb=short". Selected test ids or file paths are appended as separate arguments.',
    },
    extraArgs: {
      type: 'array',
      items: { type: 'string' },
      default: [],
      description:
        'Extra arguments appended after discoverArgs/runArgs (and before the uri or selected test ids) for both discovery and runs.',
    },
    timeoutMs: {
      type: 'number',
      default: PYTHON_TEST_TIMEOUT_MS,
      description:
        'Execution timeout in milliseconds. Non-positive, non-finite or non-numeric values are ignored at runtime.',
    },
  },
  i18n: {
      "zh": {
        "title": "Python 测试",
        "description": "配置 Python 测试解释器、pytest 发现 / 运行参数和超时。",
        "properties": {
          "command": {
            "title": "Python 解释器",
            "description": "用来运行 pytest 的 Python 解释器命令或路径。"
          },
          "discoverArgs": {
            "title": "测试发现参数",
            "description": "发现测试时传给 Python 的参数，会替换默认的 \"-m pytest --collect-only -q\"。"
          },
          "runArgs": {
            "title": "测试运行参数",
            "description": "运行测试时传给 Python 的参数，会替换默认的 \"-m pytest -v --tb=short\"。"
          },
          "extraArgs": {
            "title": "额外测试参数",
            "description": "同时追加在发现参数 / 运行参数之后，用于补充 pytest 选项。"
          },
          "timeoutMs": {
            "title": "测试超时（毫秒）",
            "description": "单次测试执行的超时时间（毫秒）；非正数或非法值在运行时忽略。"
          }
        }
      }
  },
  additionalProperties: false,
}

export const DEFAULT_TEST_SETTINGS_SCHEMA: SettingsSchema = Object.freeze(TEST_SETTINGS_SCHEMA)

/** 端口来源：对象、同步 getter 或异步 getter（每次调用求值，注册后经 `platform.portsFor` 懒取）。 */
export type PythonTestPortsSource = ProviderPorts | (() => ProviderPorts | Promise<ProviderPorts>)

/** 设置来源：对象、同步 getter 或异步 getter（每次调用求值）。 */
export type PythonTestSettingsSource =
  | Readonly<Record<string, unknown>>
  | (() => Readonly<Record<string, unknown>> | Promise<Readonly<Record<string, unknown>>>)

/** `createPythonTestProvider` 的选项。 */
export interface PythonTestProviderOptions {
  /** canonical id 前缀；默认 `python`（`python#test`）。 */
  readonly packId?: string | undefined
  /** 宿主端口 getter（注册函数传 `() => platform.portsFor(providerId)`）；省略 = `{}`。 */
  readonly ports?: PythonTestPortsSource | undefined
  /** 设置 getter（注册函数传 `() => platform.settingsOf(providerId).value`）；省略 = `{}`。 */
  readonly settings?: PythonTestSettingsSource | undefined
  /** 宿主平台标识（保留；默认命令目前在所有平台都是 `python`）。 */
  readonly platform?: string | undefined
  /** 默认命令；默认 `python`（`settings.command` 优先；非 Windows 缺失时回退 `python3`）。 */
  readonly command?: string | undefined
  /** 默认发现参数；默认 `-m pytest --collect-only -q`（`settings.discoverArgs` 优先）。 */
  readonly discoverArgs?: readonly string[] | undefined
  /** 默认运行参数；默认 `-m pytest -v --tb=short`（`settings.runArgs` 优先）。 */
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

function cancelledError(providerId: ProviderId, what: string, logTail?: string): ProviderError {
  return new ProviderError(
    makeFailure(
      providerId,
      'execution',
      'cancelled',
      `pytest ${what} for provider "${providerId}" was cancelled`,
      logTail,
    ),
  )
}

function withProviderId(error: ProviderError, providerId: ProviderId): ProviderError {
  if (error.failure.providerId !== undefined) return error
  return new ProviderError({ ...error.failure, providerId })
}

/** 合并 stdout / stderr（各自去掉尾部空白，非空才保留），按 stdout → stderr 排列。 */
function combineOutput(stdout: string, stderr: string): string {
  const parts: string[] = []
  const out = stdout.trimEnd()
  const err = stderr.trimEnd()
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

/** 去掉 ANSI SGR 颜色序列（pytest 在管道下通常不输出，仍然防御）。 */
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

function normalizeNodeId(nodeId: string, root: string | undefined): string {
  const marker = nodeId.indexOf('::')
  if (marker === -1) return relativePathOf(nodeId, root)
  return `${relativePathOf(nodeId.slice(0, marker), root)}${nodeId.slice(marker)}`
}

function baseNameOf(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash === -1 ? path : path.slice(slash + 1)
}

/**
 * 解析 `pytest --collect-only -q` 的 stdout 为按文件分组的 suite 树。
 *
 * 规则见文件头注释；本函数是纯函数，不做任何 IO。
 */
export function parsePytestCollectedItems(stdout: string, root?: string): readonly TestItem[] {
  interface Group {
    readonly id: string
    readonly label: string
    readonly children: TestItem[]
    readonly seen: Set<string>
  }
  const groups = new Map<string, Group>()
  for (const rawLine of stripAnsi(stdout).split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('=') || line.startsWith('!') || line.startsWith('-')) continue
    const match = /^(.+?\.py)::(.+)$/u.exec(line)
    if (match === null) continue
    const rawFile = match[1]
    const testName = match[2]
    if (rawFile === undefined || testName === undefined) continue
    const file = relativePathOf(rawFile, root)
    if (file === '') continue
    let group = groups.get(file)
    if (group === undefined) {
      group = { id: file, label: baseNameOf(file), children: [], seen: new Set() }
      groups.set(file, group)
    }
    const id = `${file}::${testName}`
    if (group.seen.has(id)) continue
    group.seen.add(id)
    group.children.push({ id, label: testName, kind: 'test', uri: file })
  }
  return [...groups.values()].map((group) => ({
    id: group.id,
    label: group.label,
    kind: 'suite' as const,
    uri: group.id,
    children: group.children,
  }))
}

// ─────────────────────────── Python 测试定义行（range） ───────────────────────────

type PythonTree = ReturnType<typeof pythonLanguage.parser.parse>
type PythonSyntaxNode = PythonTree['topNode']

function directChildrenOf(node: PythonSyntaxNode): readonly PythonSyntaxNode[] {
  const children: PythonSyntaxNode[] = []
  for (let child = node.firstChild; child !== null; child = child.nextSibling) children.push(child)
  return children
}

function findDirectChildOf(node: PythonSyntaxNode, name: string): PythonSyntaxNode | undefined {
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    if (child.name === name) return child
  }
  return undefined
}

function pythonLineStartsOf(text: string): readonly number[] {
  const starts: number[] = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1)
  }
  return starts
}

function pythonRangeOfOffsets(
  text: string,
  lineStarts: readonly number[],
  from: number,
  to: number,
): Range {
  const positionOf = (offset: number): { readonly line: number; readonly character: number } => {
    const clamped = Math.min(Math.max(0, Math.trunc(offset)), text.length)
    let low = 0
    let high = lineStarts.length - 1
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if ((lineStarts[mid] ?? 0) <= clamped) low = mid
      else high = mid - 1
    }
    return { line: low, character: clamped - (lineStarts[low] ?? 0) }
  }
  return { start: positionOf(from), end: positionOf(to) }
}

/**
 * 纯函数：pytest 默认测试文件命名门控（`test_*.py` / `*_test.py`）。
 *
 * 仅按 URI 的 basename 判断（支持 `/` 与 `\` 分隔）；非 `.py` 或不符合默认命名
 * 返回 false。用于文件级发现跳过明显不是测试文件的 URI，不替代 pytest 的收集。
 */
export function isPytestTestFile(uri: string): boolean {
  if (typeof uri !== 'string') return false
  const base = baseNameOf(posixPathOf(uri.trim()))
  if (!base.endsWith('.py')) return false
  return base.startsWith('test_') || base.endsWith('_test.py')
}

/**
 * 纯函数：把 pytest node id 映射为 Python 源码里的定义路径。
 *
 * `tests/test_a.py::TestClass::test_x[a::b]` → `['TestClass', 'test_x']`（去掉
 * 文件前缀与参数后缀；拆分 `::` 时忽略参数方括号内部的 `::`）。文件级 node id、
 * 空路径或含空段的畸形 node id 返回 undefined。
 */
export function pythonTestNodePath(nodeId: string): readonly string[] | undefined {
  if (typeof nodeId !== 'string') return undefined
  const marker = nodeId.indexOf('::')
  if (marker <= 0) return undefined
  const rest = nodeId.slice(marker + 2)
  if (rest === '') return undefined
  const segments: string[] = []
  let current = ''
  let depth = 0
  for (let index = 0; index < rest.length; index += 1) {
    const char = rest[index]
    if (char === '[') {
      depth += 1
      current += char
      continue
    }
    if (char === ']') {
      if (depth > 0) depth -= 1
      current += char
      continue
    }
    if (depth === 0 && char === ':' && rest[index + 1] === ':') {
      segments.push(current)
      current = ''
      index += 1
      continue
    }
    if (char !== undefined) current += char
  }
  segments.push(current)
  const last = segments.length - 1
  const lastSegment = segments[last]
  if (lastSegment === undefined) return undefined
  const bracket = lastSegment.indexOf('[')
  if (bracket !== -1) segments[last] = lastSegment.slice(0, bracket)
  if (segments.some((segment) => segment === '')) return undefined
  return segments
}

/**
 * 纯函数：解析 Python 源码里的测试定义行。
 *
 * 返回 key 为定义路径（顶层 `test_x`、类方法 `TestClass::test_x`、嵌套类
 * `TestClass::TestInner::test_x`）到 `range` 的映射。`range` 是 `def` 行上函数名
 * token 的范围（0-based，与 LSP DTO 一致）：装饰器不算定义行，`async def` 也落在
 * `def` 所在行。只记录 `FunctionDefinition`（不进入函数体，嵌套函数不会被当成
 * 独立测试），并穿透 `DecoratedStatement` 与类体（含嵌套类）。同名定义后者覆盖前者
 * （与 Python 运行时绑定一致）。不限制函数 / 类名前缀，由 pytest 收集结果决定
 * node id 是否有效。
 */
export function parsePythonTestDefinitionRanges(source: string): ReadonlyMap<string, Range> {
  const ranges = new Map<string, Range>()
  const lineStarts = pythonLineStartsOf(source)
  const tree = pythonLanguage.parser.parse(source)

  const visit = (node: PythonSyntaxNode, classPath: readonly string[]): void => {
    if (node.name === 'FunctionDefinition') {
      const nameNode = findDirectChildOf(node, 'VariableName')
      if (nameNode === undefined) return
      const name = source.slice(nameNode.from, nameNode.to)
      if (name === '') return
      ranges.set(
        [...classPath, name].join('::'),
        pythonRangeOfOffsets(source, lineStarts, nameNode.from, nameNode.to),
      )
      return
    }
    if (node.name === 'ClassDefinition') {
      const nameNode = findDirectChildOf(node, 'VariableName')
      const name = nameNode === undefined ? '' : source.slice(nameNode.from, nameNode.to)
      const body = findDirectChildOf(node, 'Body')
      if (name === '' || body === undefined) return
      const nextPath = [...classPath, name]
      for (const child of directChildrenOf(body)) visit(child, nextPath)
      return
    }
    if (node.name === 'DecoratedStatement') {
      for (const child of directChildrenOf(node)) {
        if (child.name === 'FunctionDefinition' || child.name === 'ClassDefinition') {
          visit(child, classPath)
        }
      }
      return
    }
    for (const child of directChildrenOf(node)) visit(child, classPath)
  }
  visit(tree.topNode, [])
  return ranges
}

/**
 * 纯函数：pytest node id → Python 源码里测试定义行（`def` 行的函数名 range）。
 *
 * 参数化后缀（`test_x[...]`）在匹配前去掉；顶层 / 类方法 / 嵌套类方法按路径匹配；
 * 找不到对应定义（未知映射）返回 undefined，不伪造位置。
 */
export function pythonTestDefinitionRange(source: string, nodeId: string): Range | undefined {
  const path = pythonTestNodePath(nodeId)
  if (path === undefined) return undefined
  return parsePythonTestDefinitionRanges(source).get(path.join('::'))
}

/** 单个测试结果的可能状态（`TestResult.status` 的子集）。 */
type ParsedTestStatus = 'passed' | 'failed' | 'skipped'

interface ParsedResultEntry {
  readonly id: string
  readonly status: ParsedTestStatus
  readonly message?: string
}

function statusOfOutcome(outcome: string): ParsedTestStatus | undefined {
  switch (outcome) {
    case 'PASSED':
    case 'XPASS':
      return 'passed'
    case 'FAILED':
    case 'ERROR':
      return 'failed'
    case 'SKIPPED':
    case 'XFAIL':
      return 'skipped'
    default:
      return undefined
  }
}

const STATUS_SEVERITY: Readonly<Record<ParsedTestStatus, number>> = Object.freeze({
  skipped: 0,
  passed: 1,
  failed: 2,
})

/**
 * 逐项 verbose 行：`<nodeid> PASSED [ 50%]`、`<nodeid> SKIPPED (reason)`、`<nodeid> FAILED`。
 * 百分比与 `(reason)` 可省；nodeid 可包含空格 / 方括号 / `::`（如参数化用例）。
 */
const VERBOSE_RESULT_LINE =
  /^(.*?\.py::.+?)\s+(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)(?:\s+\((.+)\))?(?:\s+\[\s*\d+%\])?\s*$/u

/** `-rA` 短摘要行：`FAILED tests/a.py::test_x - AssertionError: ...`。 */
const SUMMARY_RESULT_LINE = /^(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\s+(.+)$/u

function verboseEntryOf(match: RegExpExecArray, root: string | undefined): ParsedResultEntry | undefined {
  const nodeId = match[1]
  const outcome = match[2]
  const reason = match[3]
  if (nodeId === undefined || outcome === undefined) return undefined
  const status = statusOfOutcome(outcome)
  if (status === undefined) return undefined
  const message = reason?.trim()
  const id = normalizeNodeId(nodeId, root)
  return {
    id,
    status,
    ...(message === undefined || message === '' ? {} : { message }),
  }
}

/**
 * 找摘要行里 node id 与 message 的分隔 ` - `（跳过参数化 id 方括号里的 ` - `）。
 */
function summarySeparatorIndex(rest: string): number {
  let depth = 0
  for (let index = 1; index < rest.length - 2; index += 1) {
    const char = rest[index]
    if (char === '[') {
      depth += 1
    } else if (char === ']') {
      if (depth > 0) depth -= 1
    } else if (depth === 0 && char === ' ' && rest[index + 1] === '-' && rest[index + 2] === ' ') {
      return index
    }
  }
  return -1
}

function summaryEntryOf(
  outcome: string,
  rest: string,
  root: string | undefined,
): ParsedResultEntry | undefined {
  const status = statusOfOutcome(outcome)
  if (status === undefined) return undefined
  const separator = summarySeparatorIndex(rest)
  const rawId = (separator === -1 ? rest : rest.slice(0, separator)).trim()
  const rawMessage = separator === -1 ? '' : rest.slice(separator + 3).trim()
  // 只接受文件 / node id（`tests/a.py` 或 `tests/a.py::test_x`）；`SKIPPED [1]
  // tests/a.py:5: reason` 这类没有 node id 的汇总行被忽略。
  if (rawId === '' || !/\.py(?:::.+)?$/u.test(rawId)) return undefined
  return {
    id: normalizeNodeId(rawId, root),
    status,
    ...(rawMessage === '' ? {} : { message: rawMessage }),
  }
}

/**
 * 解析 pytest 运行输出（verbose / `-rA` 摘要）为逐项 `TestResult[]`。
 *
 * 纯函数；按首次出现顺序返回并去重。同一 id 多行按 failed > passed > skipped
 * 合并；摘要行里的 ` - message` 作为失败/跳过原因。不生成 `__pytest__` 汇总结果
 * （由 `run()` 根据退出码决定）。
 */
export function parsePytestTestResults(stdout: string, root?: string): readonly TestResult[] {
  const entries = new Map<string, ParsedResultEntry>()
  const merge = (entry: ParsedResultEntry): void => {
    const existing = entries.get(entry.id)
    if (existing === undefined) {
      entries.set(entry.id, { ...entry })
      return
    }
    const nextSeverity = STATUS_SEVERITY[entry.status]
    const existingSeverity = STATUS_SEVERITY[existing.status]
    const status = nextSeverity >= existingSeverity ? entry.status : existing.status
    let message = existing.message
    if (
      entry.message !== undefined &&
      entry.message !== '' &&
      (message === undefined || nextSeverity >= existingSeverity)
    ) {
      message = entry.message
    }
    entries.set(entry.id, {
      id: existing.id,
      status,
      ...(message === undefined || message === '' ? {} : { message }),
    })
  }
  for (const rawLine of stripAnsi(stdout).split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '') continue
    const verbose = VERBOSE_RESULT_LINE.exec(line)
    if (verbose !== null) {
      const entry = verboseEntryOf(verbose, root)
      if (entry !== undefined) merge(entry)
      continue
    }
    const summary = SUMMARY_RESULT_LINE.exec(line)
    if (summary === null) continue
    const outcome = summary[1]
    const rest = summary[2]
    if (outcome === undefined || rest === undefined) continue
    const entry = summaryEntryOf(outcome, rest, root)
    if (entry !== undefined) merge(entry)
  }
  return [...entries.values()].map((entry) => ({
    id: entry.id,
    status: entry.status,
    ...(entry.message === undefined ? {} : { message: entry.message }),
  }))
}

function positionalItems(items: readonly string[] | undefined): readonly string[] {
  if (!Array.isArray(items)) return []
  return items.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
}

/**
 * 在基础参数 + 额外参数之后追加目标（uri / node ids）。
 *
 * 每个目标都是独立 argv 元素；若任一目标以 `-` 开头则在位置参数前加 `--`，
 * 确保 pytest 不把工作区里以 `-` 开头的名字解释成选项。
 */
function withPositionalArgs(
  base: readonly string[],
  extra: readonly string[],
  targets: readonly string[],
): readonly string[] {
  if (targets.length === 0) return [...base, ...extra]
  const guard = targets.some((target) => target.startsWith('-')) ? ['--'] : []
  return [...base, ...extra, ...guard, ...targets]
}

// ─────────────────────────── 设置 / 端口 / 描述符 ───────────────────────────

interface TestProviderConfig {
  readonly command: string
  readonly discoverArgs: readonly string[]
  readonly runArgs: readonly string[]
  readonly extraArgs: readonly string[]
  readonly timeoutMs: number
}

async function readSettings(
  source: PythonTestSettingsSource | undefined,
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

function resolveConfig(
  settings: Readonly<Record<string, unknown>>,
  options: PythonTestProviderOptions,
): TestProviderConfig {
  return {
    command: nonEmptyString(settings['command']) ?? nonEmptyString(options.command) ?? PYTHON_TEST_COMMAND,
    discoverArgs:
      stringArrayOf(settings['discoverArgs']) ??
      (options.discoverArgs === undefined ? PYTHON_TEST_DISCOVER_ARGS : [...options.discoverArgs]),
    runArgs:
      stringArrayOf(settings['runArgs']) ??
      (options.runArgs === undefined ? PYTHON_TEST_RUN_ARGS : [...options.runArgs]),
    extraArgs:
      stringArrayOf(settings['extraArgs']) ?? (options.extraArgs === undefined ? [] : [...options.extraArgs]),
    timeoutMs:
      positiveTimeoutOf(settings['timeoutMs']) ??
      positiveTimeoutOf(options.timeoutMs) ??
      PYTHON_TEST_TIMEOUT_MS,
  }
}

/**
 * 默认 `python` 在 macOS / Linux 的 Web 宿主 PATH 里可能不存在（只有 `python3`）。
 * 只在命令就是默认 `python` 且错误明确是 ENOENT / not found 时回退一次 `python3`；
 * 自定义命令、Windows、超时/取消与 pytest 自身失败都不替换。
 */
function pythonFallbackText(text: string): boolean {
  return /\bENOENT\b|not found/i.test(text)
}

async function execPytest(
  execution: ExecutionPort,
  request: Parameters<ExecutionPort['exec']>[0],
  command: string,
): Promise<ExecutionResult> {
  const canFallback = process.platform !== 'win32' && command === PYTHON_TEST_COMMAND
  try {
    const result = await execution.exec(request)
    if (
      canFallback &&
      result.exitCode === null &&
      result.timedOut !== true &&
      result.cancelled !== true &&
      pythonFallbackText(`${result.stdout}\n${result.stderr}`)
    ) {
      return await execution.exec({ ...request, command: 'python3' })
    }
    return result
  } catch (error) {
    if (!canFallback || !pythonFallbackText(errorMessage(error))) throw error
    return await execution.exec({ ...request, command: 'python3' })
  }
}

async function resolvePorts(
  source: PythonTestPortsSource | undefined,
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

function testManifestEntry(): ManifestProvider {
  const entry = PYTHON_V2_MANIFEST.providers?.find(
    (provider) => provider.id === PYTHON_TEST_PROVIDER_LOCAL_ID,
  )
  if (entry === undefined) {
    throw new Error(`Python v2 manifest is missing provider "${PYTHON_TEST_PROVIDER_LOCAL_ID}"`)
  }
  return entry
}

interface TestDescriptorBase {
  readonly id: ProviderId
  readonly name: string
  readonly capabilities: readonly string[]
  readonly availability: 'auto' | 'optIn'
}

/**
 * 从 manifest 派生 descriptor 的公共元数据；不写 priority（默认 0）。
 * manifest 是事实来源，避免 name / capabilities 两处手写漂移。
 */
function testDescriptorBase(packId: string): TestDescriptorBase {
  const declared = manifestProviderDescriptor(PYTHON_V2_MANIFEST, testManifestEntry())
  if (declared.role !== 'test' || !('capabilities' in declared)) {
    throw new Error(
      `Python v2 manifest entry "${PYTHON_TEST_PROVIDER_LOCAL_ID}" must declare role "test" with capabilities`,
    )
  }
  return {
    id: makeProviderId(packId, PYTHON_TEST_PROVIDER_LOCAL_ID),
    name: declared.name,
    capabilities: [...declared.capabilities],
    availability: declared.availability ?? 'auto',
  }
}

function summaryFailureMessage(exitCode: number | null, signal: string | undefined): string {
  if (exitCode === null) {
    const detail = signal === undefined || signal === '' ? '' : ` (signal ${signal})`
    return `pytest was terminated before reporting results${detail}`
  }
  return `pytest exited with code ${String(exitCode)} without reporting a failed test`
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
      `pytest run for provider "${providerId}" was cancelled`,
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
    `provider "${providerId}" could not run pytest: ${errorMessage(error)}`,
  )
}

/**
 * 把 pytest 收集结果里的叶子测试项映射到源码 `def` 行的 `range`。
 *
 * 每个相关 `.py` 文件只经 workspace 端口读取一次；workspace 不可用、读文件失败
 * （抛错或返回 undefined / 非字符串）或解析失败时安静降级，对应项保持无 `range`。
 * 未知 node id 映射同样保持无 `range`；suite / 文件组不加 `range`。
 */
async function attachPythonTestRanges(
  items: readonly TestItem[],
  workspace: WorkspaceReadPort | undefined,
  root: string,
): Promise<readonly TestItem[]> {
  if (workspace === undefined) return items
  const uris = new Set<string>()
  for (const suite of items) {
    for (const child of suite.children ?? []) {
      if (child.uri !== undefined && child.uri.endsWith('.py')) uris.add(child.uri)
    }
  }
  if (uris.size === 0) return items

  const indexes = new Map<string, ReadonlyMap<string, Range>>()
  for (const uri of uris) {
    let text: string | undefined
    try {
      text = await workspace.readFile(uri, root)
    } catch {
      continue
    }
    if (typeof text !== 'string') continue
    try {
      indexes.set(uri, parsePythonTestDefinitionRanges(text))
    } catch {
      // 语法解析失败（防御性）：该文件安静降级为无 range。
    }
  }
  if (indexes.size === 0) return items

  let changedAny = false
  const nextItems = items.map((suite) => {
    const children = suite.children
    if (children === undefined) return suite
    let changed = false
    const nextChildren = children.map((child) => {
      if (child.uri === undefined) return child
      const index = indexes.get(child.uri)
      if (index === undefined) return child
      const path = pythonTestNodePath(child.id)
      if (path === undefined) return child
      const range = index.get(path.join('::'))
      if (range === undefined) return child
      changed = true
      return { ...child, range }
    })
    if (!changed) return suite
    changedAny = true
    return { ...suite, children: nextChildren }
  })
  return changedAny ? nextItems : items
}

// ─────────────────────────── provider 工厂 ───────────────────────────

/**
 * 创建 Python 的 test provider（默认 `python#test`）。
 *
 * 端口与设置在每次调用时懒读（注册完成后传 getter 即可）；`run()` 使用
 * `TestRunContext.execution`，`discover()` 使用 `ports.execution`。
 */
export function createPythonTestProvider(options: PythonTestProviderOptions = {}): TestProvider {
  const base = testDescriptorBase(options.packId ?? PYTHON_PACK_ID)
  const providerId = base.id
  const tailLimit = PYTHON_TEST_OUTPUT_TAIL_CHARS

  return {
    id: providerId,
    role: 'test',
    name: base.name,
    scope: 'language',
    languages: ['python'],
    capabilities: base.capabilities,
    availability: base.availability,

    async discover(request: TestDiscoverRequest, ctx: ProviderCallContext): Promise<readonly TestItem[]> {
      if (ctx.signal.aborted) throw cancelledError(providerId, 'discovery')
      const targetUri =
        typeof request.uri === 'string' && request.uri.trim() !== '' ? request.uri : undefined
      // 文件级快速门：明显不是 pytest 测试文件的 URI 直接返回 []，不启动 pytest。
      if (targetUri !== undefined && !isPytestTestFile(targetUri)) return []
      const settings = await readSettings(options.settings, providerId)
      const config = resolveConfig(settings, options)
      if (ctx.signal.aborted) throw cancelledError(providerId, 'discovery')

      const ports = await resolvePorts(options.ports, providerId)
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

      const targets = targetUri === undefined ? [] : [targetUri]
      const args = withPositionalArgs(config.discoverArgs, config.extraArgs, targets)

      let result: ExecutionResult
      try {
        result = await execPytest(
          execution,
          {
            providerId,
            command: config.command,
            args,
            cwd: ctx.root,
            signal: ctx.signal,
            timeoutMs: config.timeoutMs,
          },
          config.command,
        )
      } catch (error) {
        if (ctx.signal.aborted) throw cancelledError(providerId, 'discovery')
        if (error instanceof ProviderError) throw withProviderId(error, providerId)
        throw new ProviderError({
          providerId,
          domain: 'execution',
          code: 'execution-failed',
          message: `provider "${providerId}" could not run pytest discovery: ${errorMessage(error)}`,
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
          message: `pytest discovery timed out after ${String(config.timeoutMs)}ms${
            outputTail === undefined ? '' : `: ${outputTail}`
          }`,
          ...(outputTail === undefined ? {} : { logTail: outputTail }),
        })
      }
      if (result.cancelled === true) throw cancelledError(providerId, 'discovery', outputTail)

      const exitCode = result.exitCode
      if (exitCode === 5) return []
      if (exitCode !== 0) {
        const detail = outputTail === undefined ? '' : `: ${outputTail}`
        const exit =
          exitCode === null
            ? `signal ${result.signal ?? 'unknown'}`
            : `exit code ${String(exitCode)}`
        throw new ProviderError({
          providerId,
          domain: 'test',
          code: 'discovery-failed',
          message: `pytest discovery failed (${exit})${detail}`,
          ...(outputTail === undefined ? {} : { logTail: outputTail }),
        })
      }
      const items = parsePytestCollectedItems(result.stdout, ctx.root)
      const withRanges = await attachPythonTestRanges(items, ports.workspace, ctx.root)
      if (ctx.signal.aborted) throw cancelledError(providerId, 'discovery')
      return withRanges
    },

    async run(request: TestRunRequest, ctx: TestRunContext): Promise<TestRunResult> {
      if (ctx.signal.aborted) return cancelledRunResult(providerId, [], undefined, undefined)

      const settings = await readSettings(options.settings, providerId)
      const config = resolveConfig(settings, options)
      if (ctx.signal.aborted) return cancelledRunResult(providerId, [], undefined, undefined)

      let execution: ExecutionPort | undefined = (
        ctx as { readonly execution?: ExecutionPort | undefined }
      ).execution
      if (execution === undefined) {
        const ports = await resolvePorts(options.ports, providerId)
        execution = ports.execution
      }
      if (execution === undefined) {
        throw new ProviderError({
          providerId,
          domain: 'permission',
          code: 'permission-denied',
          message: `provider "${providerId}" cannot run tests: the execution port is unavailable (process.exec is not granted to this provider or the host did not inject an execution port)`,
        })
      }
      if (ctx.signal.aborted) return cancelledRunResult(providerId, [], undefined, undefined)

      const items = positionalItems(request.items)
      const args = withPositionalArgs(config.runArgs, config.extraArgs, items)

      let result: ExecutionResult
      try {
        result = await execPytest(
          execution,
          {
            providerId,
            command: config.command,
            args,
            cwd: ctx.root,
            signal: ctx.signal,
            timeoutMs: config.timeoutMs,
          },
          config.command,
        )
      } catch (error) {
        if (ctx.signal.aborted) return cancelledRunResult(providerId, [], undefined, undefined)
        return { status: 'failed', results: [], failure: runFailureOf(error, providerId) }
      }

      const outputTail = tailText(combineOutput(result.stdout, result.stderr), tailLimit)
      const durationMs =
        typeof result.durationMs === 'number' && Number.isFinite(result.durationMs)
          ? result.durationMs
          : undefined
      const parsed = parsePytestTestResults(result.stdout, ctx.root)

      // 取消是正常结果（不抛）：信号中止优先于超时；执行器报告 cancelled 同理。
      if (ctx.signal.aborted || result.cancelled === true) {
        return cancelledRunResult(providerId, parsed, durationMs, outputTail)
      }
      if (result.timedOut === true) {
        return {
          status: 'failed',
          results: parsed,
          ...(durationMs === undefined ? {} : { durationMs }),
          ...(outputTail === undefined ? {} : { outputTail }),
          failure: makeFailure(
            providerId,
            'test',
            'timeout',
            `pytest run timed out after ${String(config.timeoutMs)}ms`,
            outputTail,
          ),
        }
      }

      const withMeta = {
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(outputTail === undefined ? {} : { outputTail }),
      }
      const exitCode = result.exitCode

      // pytest 约定：退出码 5 = 没有收集到测试。按“通过且无结果”处理。
      if (exitCode === 5) return { status: 'passed', results: [], ...withMeta }

      const results = [...parsed]
      if (exitCode === null || (exitCode !== 0 && exitCode !== 1)) {
        if (!results.some((entry) => entry.status === 'failed')) {
          results.push({
            id: PYTEST_SUMMARY_RESULT_ID,
            status: 'failed',
            message: summaryFailureMessage(exitCode, result.signal),
          })
        }
        const message =
          exitCode === null
            ? summaryFailureMessage(exitCode, result.signal)
            : `pytest exited abnormally with code ${String(exitCode)}`
        return {
          status: 'failed',
          results,
          ...withMeta,
          failure: makeFailure(providerId, 'test', 'execution-failed', message, outputTail),
        }
      }

      const hasFailed = results.some((entry) => entry.status === 'failed')
      if (exitCode === 1 || hasFailed) {
        if (!hasFailed) {
          results.push({
            id: PYTEST_SUMMARY_RESULT_ID,
            status: 'failed',
            message: summaryFailureMessage(exitCode, result.signal),
          })
        }
        return { status: 'failed', results, ...withMeta }
      }

      // 退出码 0 且没有 failed 项：解析不到逐项时生成汇总结果。
      if (results.length === 0) {
        results.push({ id: PYTEST_SUMMARY_RESULT_ID, status: 'passed' })
      }
      const status: TestRunResult['status'] =
        results.length > 0 && results.every((entry) => entry.status === 'skipped')
          ? 'skipped'
          : 'passed'
      return { status, results, ...withMeta }
    },
  }
}
