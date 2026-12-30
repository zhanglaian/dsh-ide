/**
 * 两端共用的**纯函数**（不依赖 React、不依赖 cordis）。
 *
 * 为什么单独一个文件：这些逻辑都有真实的行为约束（lossy 要替换而不是追加、
 * 端口不一致的判定、工作区相对路径的拼接、"哪些 run 算这个工作区的"），值得
 * 单测。放在 `.tsx` 里就没法在 node 测试里 import —— 客户端只产出打包后的
 * `client.js`，不是逐模块的产物。
 *
 * ★ 后半段那组（`isLiveRun` / `isRunInWorkspace` / `isRecentFailure`）是
 * 「运行中」那一版加的，**宿主和客户端都用**：宿主用它筛工作区（`runs/live`），
 * 客户端用它决定哪几条要显示。同一份判据只有一个实现 —— 两边各写一遍的话，
 * "宿主筛掉了、客户端又显示出来"这类不一致会非常难查。
 */
import type { RunLogChunk, RunOrigin, RunOriginSource, RunRecord, RunStatus } from './contract.js'

// ─────────────────────── 启动来源（ADR-0006） ───────────────────────

/**
 * 旧记录 / 拿不到来源时的**缺省来源**。
 *
 * 引用稳定且冻结：列表里可能同时有几百条旧记录，不该为每一条都造一个对象。
 */
export const UNKNOWN_RUN_ORIGIN: RunOrigin = Object.freeze({ source: 'unknown' })

/**
 * 一条记录的来源；旧记录（没有 `origin`）返回 {@link UNKNOWN_RUN_ORIGIN}。
 *
 * UI 必须走这里而不是直接读 `record.origin`：宿主升级前落的记录没有这个字段，
 * 「未知 / 旧记录」也要有个能画出来的值。
 * @param record - run 记录（只要 `origin` 字段）。
 * @returns 来源；永远不会是 undefined。
 */
export function originOf(record: Pick<RunRecord, 'origin'>): RunOrigin {
  return record.origin ?? UNKNOWN_RUN_ORIGIN
}

/**
 * 启动请求的来源兜底（票 05：**不再按 `key` 前缀猜 Maven**）。
 *
 * 规则（与 ADR-0006 的入口清单一致）：
 * - 调用方显式给了（`request.origin`）→ 原样用；
 * - 没给 → `unknown`。
 *
 * 来源是**启动入口的元数据**，只有发起方知道自己是谁。票 04 曾在宿主侧按
 * 「`kind === 'maven'` 且 `key` 以 `maven:` 开头」把请求标成 Maven 工具窗，票 05
 * 改成由 Maven 控制器在 `MavenRunsCore.start()` 的请求里**显式**带
 * `origin: { source: 'maven', label }` 之后删掉了那条启发式：
 *
 * - 启发式只覆盖了 Maven 工具窗一种入口，多一个入口就要再加一条规则；
 * - Agent 的 `run_start` 也用 `kind: 'maven'`（但没有 `maven:` key），一旦有人
 *   给它的请求补上 key 就会把 AI 启动错标成 Maven；
 * - 显式传来源后，宿主只做转发，不再"猜"。
 *
 * 票 05 的取舍：AI 的 `run_start`（`src/tools/runs.ts`）**没有**显式传
 * `{ source: 'ai' }`（票面允许"是小的附加改动才做"；那份文件不在本票写范围内），
 * 所以它落到 `unknown`——这是安全的降级，至少不会被误标成 Maven。
 * @param request - 启动请求（只要 `origin`）。
 * @returns 来源；永远不会是 undefined。
 */
export function startOriginOf(request: {
  readonly origin?: RunOrigin | undefined
}): RunOrigin {
  return request.origin ?? UNKNOWN_RUN_ORIGIN
}

/**
 * 按来源种类判断一条来源是否"有用"（不是 unknown）。
 * @param origin - 来源。
 * @returns 是真实入口时为 true。
 */
export function isKnownOrigin(origin: RunOrigin | undefined): boolean {
  return origin !== undefined && origin.source !== 'unknown'
}

/**
 * 来源种类的展示键后缀（客户端 `t('origin.<source>')` 用）。
 * @param origin - 来源。
 * @returns 稳定的种类字符串。
 */
export function originSourceOf(origin: RunOrigin | undefined): RunOriginSource {
  return origin?.source ?? 'unknown'
}
/**
 * 启动请求里的「初始日志」（票 04）。
 *
 * ★ 为什么按**结构**读而不是直接读字段：这段文本由语言插件（Java 的 dev loop）
 * 挂在 `DevRunRequest` 上带过来，而 `DevRunRequest` 住在 `shared` 包 —— 本票的
 * 写范围不含 `shared`，所以宿主与插件按**同一个可选字段名**（`initialLog`）
 * 结构对接。两边各有测试钉住（runs 的 `runs.test.mjs` 测这个函数；lang-java 的
 * `dev-runtime.test.mjs` 测 `host.startRun` 收到的请求里确实有它）。
 * 把字段提到 shared 契约上之后，这里可以直接换成读 `request.initialLog`。
 *
 * 只收**非空字符串**：空串等于「没有编译块」，种进去会让控制台多一行空白。
 * @param request - 启动请求（任意形状；只看 `initialLog`）。
 * @returns 非空文本；没有 / 类型不对 / 空串时为 undefined。
 */
export function initialLogOf(request: unknown): string | undefined {
  if (typeof request !== 'object' || request === null) return undefined
  const value = (request as { readonly initialLog?: unknown }).initialLog
  return typeof value === 'string' && value !== '' ? value : undefined
}


/** 状态 → 中文。 */
export const STATUS_TEXT: Record<RunStatus, string> = {
  queued: 'queued',
  starting: 'starting',
  running: 'running',
  stopping: 'stopping',
  stopped: 'stopped',
  failed: 'failed',
}

/**
 * 状态对应的 CSS 颜色变量。
 * @param status - run 状态。
 * @returns 一个 CSS 颜色值。
 */
export function statusColor(status: RunStatus): string {
  if (status === 'running') return 'var(--dsw-alias-state-success-primary)'
  if (status === 'failed') return 'var(--dsw-alias-state-error-primary)'
  if (status === 'starting' || status === 'stopping') return 'var(--dsw-alias-state-warn-primary)'
  // 排队中比"启动中"更淡 —— 它连进程都还没起，不该和启动中抢注意力
  if (status === 'queued') return 'var(--dsw-alias-label-secondary)'
  return 'var(--dsw-alias-label-tertiary)'
}

/** 客户端日志缓冲的字符上限。 */
export const CLIENT_MAX_CHARS = 120_000

/**
 * 把 argv 还原成一行**能直接粘回 shell** 的命令。
 *
 * ★ 阶段 8：终端面板要在最上面显示"这条命令到底是什么"，所以这不是
 * "看着像"就行的展示 —— 用户会把它复制出去重跑。
 *
 * ⚠️ 不能简单 `join(' ')`：`pnpm run dev -- --host 0.0.0.0` 没问题，但
 * `sh -c "a && b"` 会变成 `sh -c a && b` —— **语义完全变了**（把一条命令
 * 拆成了两条）。所以含空白或 shell 元字符的参数一律单引号包起来。
 *
 * 单引号里唯一不能直接放的是单引号本身，用 `'\''` 收尾再续上。
 * @param argv - 命令 + 参数。
 * @returns 一行命令。
 */
export function formatCommand(argv: readonly string[]): string {
  return argv.map(quoteArg).join(' ')
}

/** shell 里"裸着写会变意思"的字符。 */
const NEEDS_QUOTE = /[\s'"\\$`!&|;<>(){}*?[\]~#^]/

/**
 * 单个参数的安全写法。
 * @param arg - 一个参数。
 * @returns 需要时加引号的写法。
 */
function quoteArg(arg: string): string {
  if (arg === '') return "''"
  if (!NEEDS_QUOTE.test(arg)) return arg
  return `'${arg.replaceAll("'", "'\\''")}'`
}

/**
 * 一条记录**该显示成什么命令行**。
 *
 * 终端命令优先用 `command`（用户敲的原文）；运行配置起的 run 用 argv ——
 * 那本来就是命令本身。见 `RunRecord.command` 上的警告。
 * @param record - run 记录。
 * @returns 一行命令。
 */
export function commandLine(record: RunRecord): string {
  return record.command ?? formatCommand(record.argv)
}

/**
 * 这条记录是不是底部终端里敲出来的命令。
 * @param record - run 记录。
 * @returns 是终端命令时为 true。
 */
export function isTerminal(record: RunRecord): boolean {
  return record.terminal === true
}

/**
 * 把一段日志增量并进缓冲。
 *
 * ⚠️ `lossy` 时必须**替换**：这时候 `text` 是整个保留窗口，追加会让日志
 * 出现大段重复。这是宿主侧 `readLogs` 的语义，不是客户端可以选的。
 * @param previous - 之前的缓冲。
 * @param chunk - 新到的增量。
 * @returns 新的缓冲。
 */
export function appendChunk(previous: string, chunk: RunLogChunk): string {
  const next = chunk.lossy ? chunk.text : previous + chunk.text
  return next.length > CLIENT_MAX_CHARS ? next.slice(next.length - CLIENT_MAX_CHARS) : next
}

/**
 * 把「子目录前缀」和「条目自己的相对目录」拼成工作区相对路径。
 *
 * Maven 聚合根候选的 `cwd` 是空串、单模块项目是 `'.'`，都要处理。
 * @param subpath - 扫描时用的子目录（可空）。
 * @param inner - 候选给出的、相对扫描根的目录（可空）。
 * @returns 工作区相对路径；两者都空时是空串。
 */
export function joinSubpath(subpath: string, inner: string): string {
  const left = subpath.trim().replace(/^\/+|\/+$/g, '')
  const right = inner.replace(/^\/+|\/+$/g, '')
  if (left === '') return right
  if (right === '' || right === '.') return left
  return `${left}/${right}`
}

/** 端口与预计不一致。 */
export interface PortMismatch {
  /** 配置里写的（由端口提示算出来的）。 */
  readonly expected: number
  /** 实际确认的。 */
  readonly actual: readonly number[]
}

/**
 * 判断端口是否与预计不一致。
 *
 * 三种情况都**不算**不一致：
 * - 没有预计值（配置没给）—— 无从比较
 * - 还没确认到任何端口 —— 还在启动
 * - 确认到的端口里包含预计值 —— 服务可能监听多个端口，包含即一致
 * @param record - run 记录。
 * @returns 不一致时返回两边；否则 undefined。
 */
export function portMismatch(record: RunRecord): PortMismatch | undefined {
  const expected = record.expectedPort
  if (expected === undefined || record.ports.length === 0) return undefined
  const actual = record.ports.map((port) => port.port)
  if (actual.includes(expected)) return undefined
  return { expected, actual }
}

// ─────────────────────── 「运行中」用的三条判据 ───────────────────────

/**
 * 刚失败的 run 还留在「运行中」里多久。
 *
 * ★ 为什么不是"失败就立刻消失"：服务起失败（端口被占、配置写错）如果**静默
 * 从列表里掉出去**，用户看到的就是"我点了启动，什么都没发生"。留 10 分钟、
 * 带失败原因、可以手动关掉，才是诚实的做法。
 */
export const FAILED_WINDOW_MS = 10 * 60 * 1000

/**
 * 这条 run 是不是"还活着"（**含排队中**）。
 *
 * ⚠️ 和 `RunInstance.live` 故意差一项：那边不含 `queued`（排队中的进程还没
 * spawn，不能让出启动槽位），而面板要显示它 —— 用户点了启动却看不到"排队中
 * #2"，只会以为没反应。
 * @param record - run 记录。
 * @returns 活着（或排着队）时为 true。
 */
export function isLiveRun(record: RunRecord): boolean {
  return (
    record.status === 'queued' ||
    record.status === 'starting' ||
    record.status === 'running' ||
    record.status === 'stopping'
  )
}

/**
 * 这条 run 属于这个工作区吗。
 *
 * `RunRecord.cwd` 是**绝对路径**（宿主在 `start()` 里拼的），而工作区根也是
 * 绝对路径，所以判据就是路径前缀。
 *
 * ⚠️ 必须比 `${root}/` 而不是裸 `root`：`/a/b` 是 `/a/bc` 的前缀，裸比会把
 * 隔壁工作区的 run 也收进来。
 * @param record - run 记录。
 * @param workspaceRoot - 工作区根（绝对路径）。
 * @returns 属于时为 true。
 */
export function isRunInWorkspace(record: RunRecord, workspaceRoot: string): boolean {
  // Windows 的 cwd / workspace root 是反斜杠；宿主的 start 拼出来又可能是
  // 正斜杠。两边都归一到 `/` 再比前缀，否则 Windows 上「运行中」永远是 0
  // （实测：dev run 明明在跑，面板却一条都看不见）。
  const normalize = (value: string): string => value.replaceAll('\\', '/').replace(/\/+$/, '')
  const root = normalize(workspaceRoot)
  const cwd = normalize(record.cwd)
  // 拿不到根（理论上不会）时**不过滤**：宁可多显示几条，也不要整个面板空掉
  if (root === '') return true
  return cwd === root || cwd.startsWith(`${root}/`)
}

/**
 * 刚失败、还值得留在「运行中」里的。
 * @param record - run 记录。
 * @param now - 当前时间（毫秒）。
 * @param windowMs - 时间窗，默认 {@link FAILED_WINDOW_MS}。
 * @returns 还在窗口内时为 true。
 */
export function isRecentFailure(
  record: RunRecord,
  now: number,
  windowMs: number = FAILED_WINDOW_MS,
): boolean {
  if (record.status !== 'failed') return false
  // `endedAt` 是权威的结束时间；老记录（宿主重启后从盘里读回来的）可能没有，
  // 退到 startedAt —— 那也比"永远显示"强
  const endedAt = record.endedAt ?? record.startedAt
  return now - endedAt <= windowMs
}

/**
 * 一组 run 的"变没变"指纹（`runs/live` 流靠它去重）。
 *
 * 只放**面板显示得到的**字段：状态、端口、队列位置、在等谁、pid、失败原因、结束时间。
 *
 * ⚠️ 故意**不含 `logBytes` / `logLossy`**：那两个每来一段日志就变，带上就等于
 * 每秒推一帧内容完全相同的列表 —— "只在变化时推"这个优化直接失效。
 * @param runs - run 列表。
 * @returns 指纹字符串（内容一样就一定一样）。
 */
export function runSignature(runs: readonly RunRecord[]): string {
  return runs
    .map((run) =>
      [
        run.id,
        run.status,
        // 票 05：模式会在 dev loop 造出实例之后由 `setMode` 后置补写（调试启动
        // 先以 run 落盘，随后补成 debug），指纹不含它就推不到客户端，路由会停在
        // 错误窗口。
        run.mode,
        run.ports.map((port) => port.port).join(','),
        run.queuePosition ?? '',
        run.waitingFor?.join(',') ?? '',
        run.note ?? '',
        run.pid ?? '',
        run.failure ?? '',
        run.endedAt ?? '',
        // 开发模式的状态变化要能推给面板（否则「重新编译」后 UI 不刷新）
        run.dev?.phase ?? '',
        run.dev?.lastCompile?.ms ?? '',
        run.dev?.lastCompile?.ok ?? '',
        run.dev?.lastReload?.at ?? '',
        run.dev?.message ?? '',
        // 来源会在启动后才补上（dev/plain 路径由 `setOrigin` 后置写入），
        // 指纹不含它的话客户端永远收不到这次变化。
        run.origin?.source ?? '',
        run.origin?.label ?? '',
      ].join(':'),
    )
    .join('|')
}

/**
 * 人类可读的字节数。
 * @param bytes - 字节数。
 * @returns 形如 `1.2 KB`。
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

