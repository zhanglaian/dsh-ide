/**
 * **Maven 执行控制器**（票 15 返工：host 端点要可注入、可测）。
 *
 * 工具窗的"执行"不应该只有"真起一个 mvn"才能验证。这里把执行控制收成一个
 * facade：`startRun` / `executions` / `cancel`，依赖 core 的通用 Runs 能力面
 * （`MavenRunsCore`，结构化子集，不 import runs 包）。`MavenService` 只做
 * argv 构造与 Remote 声明；单测用 fake `MavenRunsCore` 断言行为：
 *
 * - `startRun` → `runs.start({ kind:'maven', argv, ... })`，成功后按 runId 记录；
 * - `cancel` → `runs.stop(scope, runId)`（**不私有 kill**）；
 * - 失败不记录、不伪造 runId。
 *
 * Effective POM 的 argv/失败文案也在这里（纯函数），service 只负责真跑子进程。
 */
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import { workspaceRootOf } from '@zhangzhian/dsh-ide-shared/workspace-scope'
import type { MavenExecution, MavenRunResult } from '../../contract.js'

/** core Runs 的**结构化子集**（不 import runs 包）。 */
export interface MavenRunsCore {
  workspaceEnvironment(
    scope: WorkspaceFileScope,
    overrides?: Readonly<Record<string, string>>,
  ): Promise<Record<string, string>>
  start(
    scope: WorkspaceFileScope,
    request: {
      readonly key?: string
      readonly label: string
      readonly kind: string
      readonly module: string
      readonly argv: readonly string[]
      readonly cwd: string
      readonly env?: Readonly<Record<string, string>>
      /**
       * ADR-0006 / 票 05：这条 run 的来源。Maven 工具窗**显式**带
       * `{ source: 'maven', label }`，core 只转发（不再按 `kind`/`key` 猜）。
       */
      readonly origin?: MavenRunOrigin
    },
  ): Promise<MavenRunResult>
  stop(scope: WorkspaceFileScope, runId: string): Promise<{ readonly ok: boolean; readonly reason?: string }>
  /** 可选：core 运行实例的当前状态（用于把 finished/failed 刷新回工具窗）。 */
  list?(scope: WorkspaceFileScope): Promise<readonly { readonly id: string; readonly status: string }[]>
}

/**
 * Maven 执行写进运行实例的**来源**（ADR-0006 / 票 05）。
 *
 * 只声明本票用到的两个字段（结构化契约，跨包不 import runs 包的 `RunOrigin`）：
 * `source` 固定 `'maven'`，`label` 是 `<module> <goals>` 的人话补充，服务窗口
 * 用它做来源 tooltip；**重跑不解析 label**（精确重跑走控制器的执行记录）。
 */
export interface MavenRunOrigin {
  readonly source: 'maven'
  /** 人类可读补充：`<module> <goals>`（根模块用 `root`）。 */
  readonly label: string
}

/** 一次启动的输入（argv 已由 service 按 wrapper/模块算好）。 */
export interface MavenStartInput {
  readonly root: string
  readonly moduleDir: string
  readonly goals: readonly string[]
  readonly profiles: readonly string[]
  readonly label: string
  readonly argv: readonly string[]
}

/** 执行控制器。 */
export interface MavenController {
  startRun(scope: WorkspaceFileScope, input: MavenStartInput): Promise<MavenRunResult>
  executions(root: string): MavenExecution[]
  /** 刷新（可选：用 core 的 list 把已结束的运行标记成 finished/failed）。 */
  refresh(scope: WorkspaceFileScope): Promise<MavenExecution[]>
  /** 取消一条执行：**只对 running 可用**，走 core stop，成功后标记 canceled（D-B6-3）。 */
  cancel(scope: WorkspaceFileScope, runId: string): Promise<MavenRunResult>
  /** 设备时钟（测试可注入，便于断言 startedAt）。 */
  readonly now: () => number
}

/** core 运行状态的映射（core 的字符串状态 → 工具窗四态）。 */
function statusOf(coreStatus: string): 'running' | 'finished' | 'failed' {
  if (coreStatus === 'running' || coreStatus === 'queued' || coreStatus === 'starting') return 'running'
  if (coreStatus === 'failed') return 'failed'
  return 'finished'
}

/** 执行记录上限（面板只展示最近 20 条）。 */
const EXECUTION_LIMIT = 20

/**
 * Maven 执行的来源补充标签（`<module> <goals>`，纯函数，票 05）。
 *
 * 只作**人话补充**（服务窗口 tooltip）：`source` 才是机读值。重跑不解析它 ——
 * 精确重跑走 {@link MavenExecution} 记录（含 profiles）。根模块用 `root`，
 * 和工具窗里的标签一致。
 * @param input - 模块目录与 goals。
 * @returns 形如 `order-service package` / `root clean install`。
 */
export function mavenOriginLabel(input: {
  readonly moduleDir: string
  readonly goals: readonly string[]
}): string {
  return `${input.moduleDir === '' ? 'root' : input.moduleDir} ${input.goals.join(' ')}`
}

/**
 * 创建控制器。
 * @param runs - core Runs 能力面。
 * @param options - 注入时钟（测试用）。
 * @returns 控制器。
 */
export function createMavenController(
  runs: MavenRunsCore,
  options?: { readonly now?: () => number },
): MavenController {
  const now = options?.now ?? (() => Date.now())
  const records = new Map<string, MavenExecution[]>()

  return {
    now,
    async startRun(scope, input) {
      const result = await runs.start(scope, {
        key: `maven:${input.moduleDir}:${input.goals.join(',')}`,
        label: input.label,
        kind: 'maven',
        module: input.moduleDir,
        argv: [...input.argv],
        cwd: '',
        // ADR-0006 / 票 05：来源**显式**给 core（不再靠 key 前缀在宿主侧猜）。
        origin: { source: 'maven', label: mavenOriginLabel(input) },
      })
      const runId = (result.run as { id?: unknown } | undefined)?.id
      if (result.ok && typeof runId === 'string') {
        const record: MavenExecution = {
          runId,
          label: input.label,
          goals: [...input.goals],
          moduleDir: input.moduleDir,
          profiles: [...input.profiles],
          startedAt: now(),
          status: 'running',
        }
        const previous = records.get(input.root) ?? []
        records.set(input.root, [record, ...previous.filter((item) => item.runId !== record.runId)].slice(0, EXECUTION_LIMIT))
      }
      return result
    },
    executions(root) {
      return [...(records.get(root) ?? [])]
    },
    async refresh(scope) {
      const list = runs.list
      if (list === undefined) return this.executions(workspaceRootOf(scope))
      const live = await list(scope).catch(() => undefined)
      if (live === undefined) return this.executions(workspaceRootOf(scope))
      const byId = new Map(live.map((run) => [run.id, run.status]))
      const previous = records.get(workspaceRootOf(scope)) ?? []
      const next = previous.map((record) => {
        if (record.status !== 'running') return record
        const status = byId.get(record.runId)
        return status === undefined ? { ...record, status: 'finished' as const } : { ...record, status: statusOf(status) }
      })
      records.set(workspaceRootOf(scope), next)
      return [...next]
    },
    async cancel(scope, runId) {
      const previous = records.get(workspaceRootOf(scope)) ?? []
      const record = previous.find((item) => item.runId === runId)
      if (record === undefined || record.status !== 'running') {
        return { ok: false, reason: 'this execution is not running' }
      }
      const stopped = await runs.stop(scope, runId)
      if (!stopped.ok) return { ok: false, ...(stopped.reason === undefined ? {} : { reason: stopped.reason }) }
      // D-B6-3：标记 canceled（不删记录）；刷新时不会重新出现为 running。
      records.set(
        workspaceRootOf(scope),
        previous.map((item) => (item.runId === runId ? { ...item, status: 'canceled' as const } : item)),
      )
      return { ok: true }
    },
  }
}

/**
 * 「下载源码/文档」的 argv（**纯函数**）：`mvn dependency:get -Dartifact=g:a:v:jar[:classifier]`。
 * @param input - 坐标 / 类型 / wrapper 可执行名。
 * @returns argv。
 */
export function downloadArtifactArgv(input: {
  readonly maven: string
  readonly groupId: string
  readonly artifactId: string
  readonly version: string
  readonly kind: 'sources' | 'javadoc'
}): string[] {
  return [
    input.maven,
    '-q',
    'dependency:get',
    `-Dartifact=${input.groupId}:${input.artifactId}:${input.version}:jar:${input.kind}`,
    '-Dtransitive=false',
  ]
}

/** 取消一次执行（走 core 通用 stop；兼容旧调用点，新代码用 controller.cancel）。 */
export async function cancelMavenRun(
  runs: MavenRunsCore,
  scope: WorkspaceFileScope,
  runId: string,
): Promise<MavenRunResult> {
  const result = await runs.stop(scope, runId)
  return { ok: result.ok, ...(result.reason === undefined ? {} : { reason: result.reason }) }
}

/**
 * `mvn help:effective-pom` 的 argv（**纯函数**；wrapper 探测由 service 做）。
 * @param input - 模块目录 / wrapper 可执行名 / 输出文件。
 * @returns argv。
 */
export function effectivePomArgv(input: {
  readonly moduleDir: string
  readonly maven: string
  readonly outputFile: string
}): string[] {
  return [
    input.maven,
    '-q',
    ...(input.moduleDir === '' ? [] : ['-pl', input.moduleDir]),
    'help:effective-pom',
    `-Doutput=${input.outputFile}`,
  ]
}

/**
 * Effective POM 失败时的可读原因（**纯函数**）。
 * @param exitCode - 子进程退出码。
 * @param stderr - stderr 尾部。
 * @returns 可读原因。
 */
export function effectivePomFailureReason(exitCode: number | null, stderr: string): string {
  const tail = stderr.trim().split('\n').slice(-6).join('\n')
  const code = exitCode === null ? '?' : String(exitCode)
  return `mvn help:effective-pom failed (exit ${code})${tail === '' ? '' : `: ${tail}`}`
}
