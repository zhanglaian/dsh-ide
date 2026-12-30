/**
 * 运行实例的**窗口路由**与**槽位键**（票 05，ADR-0010；二轮票 02，ADR-0011）。
 *
 * ## 为什么是一个纯函数模块
 *
 * 「一条实例该落在哪个底部工具窗」是一张**定死的表**（spec §C），不是散在四个
 * 窗口组件里的 if。表只有一处实现，宿主测试（`lib/routing.js`）与客户端测试
 * （`.scratch/client/routing.js`）跑的是同一份代码 —— 两边各写一遍必然漂移。
 *
 * 本文件**零运行时依赖**：只 `import type`，客户端 bundle 可以安全引用。
 *
 * ## 路由表（按顺序，第一条命中即返回）
 *
 * | 条件 | 窗口 |
 * | --- | --- |
 * | `terminal === true` | 不进底部工具窗（终端页签自管） |
 * | 运行配置是服务成员 | `services` |
 * | `origin.source === 'maven' \| 'gradle'` | `build` |
 * | `mode === 'debug'` | `debug` |
 * | 其余（普通 run，带不带热更新状态都一样） | `run` |
 *
 * ★ ADR-0011：`kind`（用哪个引擎跑）**不参与窗口归属**。Java / Spring Boot 运行
 * 实例的 `kind` 恒为 `'maven'`（它们确实由 Maven 解析类路径、由 Maven 预编译），
 * 拿它判窗口会把**每一次点 ▶ 启动应用**都送进构建窗，而 `mode === 'debug'` 那条
 * 规则永远不可达。构建窗只认「谁发起的」：构建工具工具窗执行（Maven / Gradle）
 * 与它们的 `*.execute` 工具动作显式带对应来源（这是工具动作侧必须守住的不变量）。
 *
 * ## 槽位键
 *
 * 控制台按**槽位**（不是实例）复用（票 06）。槽位键规则：
 * - 有运行配置（`configId`）→ `config:<id>`：同一配置再启动还是同一个槽位；
 * - 否则（Maven 执行 / AI 直跑）→ `kind:module:entryPoint` 联合键。
 *
 * 槽位键同时是每个窗口「当前选中槽位」的记忆值（票 04 的
 * `selectWindowSlot` / `windowSlot`）。
 */
import type { RunMode, RunOrigin, RunRecord } from './contract.js'
import type { LaunchConfig } from './launch/contract.js'

/** 底部工具窗里会被路由到的四个窗口 id（终端 / 输出是页签自己管）。 */
export type ToolWindowId = 'run' | 'debug' | 'build' | 'services'

/** 全部可被路由到的窗口（顺序与 spec/ADR-0010 一致）。 */
export const ROUTED_WINDOW_IDS: readonly ToolWindowId[] = ['run', 'debug', 'build', 'services']

/**
 * 是不是合法的**落盘**启动模式（票 05：只有 `run` / `debug`）。
 * @param value - 任意值（例如从盘里读回来的）。
 * @returns 是 `run` / `debug` 时为 true。
 */
export function isRunMode(value: unknown): value is RunMode {
  return value === 'run' || value === 'debug'
}

/**
 * 把一条 run 的模式归一到 {@link RunMode}（迁移旧记录）。
 *
 * - 新记录：显式 `run` / `debug` 原样用；
 * - 旧记录：缺 `mode`、写着 `'dev'`、或是别的非法值 → 一律 `run`。
 *
 * ★ 为什么旧 `'dev'` 读成 `run` 而不是丢弃：热更新已经从“启动模式”下沉成
 * “运行态能力”（`record.dev` 是否存在）。旧记录的 `dev` 状态本身**原样保留**
 * （由 `reviveRecord` 展开整个对象时带过去），所以迁移后仍能看出它开过热更新、
 * 重跑时仍能恢复热更新 —— 只是窗口路由不再有一个叫 dev 的模式。
 *
 * ⚠️ 也不能再按“有 `dev` → dev”推断：调试启动同样经过 dev loop、同样带 `dev`
 * 状态，那样会把调试实例迁成热更新。调试必须靠显式 `mode: 'debug'`。
 * @param record - 至少带 `mode` 的记录片段。
 * @returns 模式（永远有值）。
 */
export function inferRunMode(record: { readonly mode?: unknown }): RunMode {
  if (isRunMode(record.mode)) return record.mode
  return 'run'
}

/**
 * 这条记录是否带**热更新状态**（票 05 的 dev 分支唯一判据）。
 *
 * 热更新下沉为运行态能力后，客户端凡是问“要不要恢复热更新 / 要不要收 dev 监听”
 * 都必须看 `record.dev`，而不是 `mode === 'dev'`（记录层已经没有这个值）。
 * 放在纯函数模块里，宿主与客户端测试跑的是同一份实现。
 * @param run - run 记录（或其片段）。
 * @returns 有 dev 状态时为 true。
 */
export function isDevCapableRun(run: { readonly dev?: unknown } | undefined): boolean {
  return run?.dev !== undefined
}

/**
 * 这条记录是不是**调试**启动（票 09 收口：重跑模式的最高优先级判据）。
 *
 * 为什么必须单独一个判据：调试启动也经过 dev loop、也带 `record.dev`，光看
 * 「有没有 dev」会把调试实例误判成热更新实例。`RunRecord.mode` 是显式落盘的
 * （`run` / `debug`），所以调试身份**只能**看它。
 *
 * 用在客户端 `rerunModeOf`：调试实例重跑请求侧必须还是 `'debug'`，不能因为
 * `record.dev` 存在就退化成普通 launch（那样新进程不再 `suspend=y`、调试器
 * 也自动挂不上）。
 * @param run - run 记录（或其片段）。
 * @returns 调试启动时为 true。
 */
export function isDebugRun(run: { readonly mode?: unknown } | undefined): boolean {
  return run?.mode === 'debug'
}

/**
 * 路由输入：**一个对象装齐全部判据**，纯函数可以脱离 React / store 单测。
 *
 * `kind` **故意不在里面**：窗口归属不看引擎（ADR-0011）。`configId` 也不参与
 * 路由，放进来只是为了测「有无都不变」。
 */
export interface RunRouteInput {
  /** 终端里敲的命令：不进底部工具窗。 */
  readonly terminal?: boolean | undefined
  /** 实例来源（ADR-0006）；旧记录没有 → undefined，按 `unknown` 处理（不认作构建）。 */
  readonly origin?: RunOrigin | undefined
  readonly mode: RunMode
  /** 有/无运行配置**不影响**路由（只影响槽位键）。 */
  readonly configId?: string | undefined
  /** 它对应的运行配置是不是服务成员（没有配置 / 拿不到配置时 false）。 */
  readonly serviceMember?: boolean | undefined
}

/**
 * 这条来源是不是「构建工具工具窗 / 工具动作」发起的（Maven / Gradle）。
 *
 * ADR-0011 的不变量：这两个来源**只**由对应工具窗执行与 `*.execute` 工具动作
 * 写入（AI 启动是 `unknown`，依赖下载 / 启动前编译不是 run 记录）。客户端
 * 「跨 bundle 用户动作」与窗口路由共用这一条判据，免得两边各写一遍漂移。
 * @param origin - 运行来源（旧记录没有 → undefined）。
 * @returns 属于构建工具来源时为 true。
 */
export function isBuildToolOrigin(
  origin: RunOrigin | undefined,
): origin is RunOrigin & { readonly source: 'maven' | 'gradle' } {
  return origin?.source === 'maven' || origin?.source === 'gradle'
}

/**
 * 一条 run 应该进哪个底部工具窗（**固定优先级**，见文件头路由表）。
 *
 * @param input - 路由输入（来源 + 模式 + 服务成员 + terminal）。
 * @returns 窗口 id；终端命令返回 `undefined`（不进底部窗）。
 */
export function routeRunWindow(input: RunRouteInput): ToolWindowId | undefined {
  // ① 终端命令由终端页签自管 —— 连「服务」都不进。
  if (input.terminal === true) return undefined
  // ② 服务成员优先于模式 / 来源：一个配置加进服务后，调试 / Maven / Gradle 实例也归服务。
  if (input.serviceMember === true) return 'services'
  // ③ 构建窗只认「谁发起的」：Maven / Gradle 工具窗（及 *.execute）显式带来源。
  //    ★ 绝不能写成 `kind === 'maven' | 'gradle'`：Java / Spring Boot 运行实例的 kind 恒为 maven。
  if (isBuildToolOrigin(input.origin)) return 'build'
  // ④ 调试窗口。
  if (input.mode === 'debug') return 'debug'
  // ⑤ 其余（普通启动 / 热更新）。
  return 'run'
}

/** 一条 run 的最小路由信息（宿主 / 客户端都直接传 `RunRecord`；kind 不参与路由）。 */
export type RoutableRun = Pick<RunRecord, 'mode' | 'configId' | 'origin' | 'terminal'>

/** 能被当成「带成员标记的运行配置」的最小形状。 */
export type MembershipConfig = Pick<LaunchConfig, 'id'> & { readonly serviceMember?: boolean | undefined }

/**
 * 一条 run 的路由（先按 `configId` 找配置，再套 {@link routeRunWindow}）。
 *
 * @param run - run 记录（或其片段）。
 * @param config - 它对应的运行配置（没有时 undefined）。
 * @returns 窗口 id；终端命令返回 `undefined`。
 */
export function routeOfRun(
  run: RoutableRun,
  config: MembershipConfig | undefined,
): ToolWindowId | undefined {
  return routeRunWindow({ ...run, serviceMember: config?.serviceMember === true })
}

/**
 * 槽位键：有运行配置用 `config:<id>`，否则用既有的联合键 `kind:module:entryPoint`。
 *
 * 槽位键决定「同一配置再启动 = 同一个控制台槽位」，也决定每个窗口记住的
 * 「最后选中的槽位」。
 * @param run - 至少带 `configId` / `kind` / `module` / `entryPoint` 的记录片段。
 * @returns 稳定的槽位键（非空）。
 */
export function slotKeyOf(
  run: Pick<RunRecord, 'kind' | 'module'> & {
    readonly configId?: string | undefined
    readonly entryPoint?: string | undefined
  },
): string {
  if (run.configId !== undefined && run.configId !== '') return `config:${run.configId}`
  return `${run.kind}:${run.module}:${run.entryPoint ?? ''}`
}

/**
 * 槽位键 → 运行配置 id（不是配置槽位时 undefined）。
 *
 * 槽位菜单要按「这个槽位是不是服务成员」给「添加到服务 / 从服务移除」，
 * 从键里还原配置 id 比再扫一遍 run 更直接。
 * @param slotKey - 槽位键。
 * @returns 配置 id 或 undefined。
 */
export function configIdOfSlot(slotKey: string): string | undefined {
  return slotKey.startsWith('config:') ? slotKey.slice('config:'.length) : undefined
}

/**
 * 一组 run 里，落在某个窗口的那些（保持传入顺序）。
 *
 * @param runs - run 列表。
 * @param configs - 运行配置列表（算成员身份用）。
 * @param windowId - 目标窗口。
 * @returns 该窗口的 run（终端命令永远不会出现在结果里）。
 */
export function windowRunsOf(
  runs: readonly RunRecord[],
  configs: readonly MembershipConfig[],
  windowId: ToolWindowId,
): readonly RunRecord[] {
  const byId = new Map(configs.map((config) => [config.id, config]))
  return runs.filter((run) => {
    const configId = run.configId
    const config = configId === undefined || configId === '' ? undefined : byId.get(configId)
    return routeOfRun(run, config) === windowId
  })
}

/**
 * 一个槽位（同一运行配置 / 同一联合键）在窗口里的分组。
 *
 * `runs` 按 `startedAt` 倒序（新的在前），`latest` 就是列表第一行。
 */
export interface SlotGroup {
  /** 槽位键。 */
  readonly slotKey: string
  /** 该槽位的全部实例（新→旧）。 */
  readonly runs: readonly RunRecord[]
  /** 最新的那条（会话页签显示它的名字/状态，pass3 票 01 起）。 */
  readonly latest: RunRecord
}

/**
 * 把某个窗口的 run 按槽位分组。
 *
 * @param runs - run 列表。
 * @param configs - 运行配置列表（算成员身份用）。
 * @param windowId - 目标窗口。
 * @returns 按「最近启动」倒序的槽位分组。
 */
export function slotGroupsOf(
  runs: readonly RunRecord[],
  configs: readonly MembershipConfig[],
  windowId: ToolWindowId,
): readonly SlotGroup[] {
  const groups = new Map<string, RunRecord[]>()
  for (const run of windowRunsOf(runs, configs, windowId)) {
    const key = slotKeyOf(run)
    const bucket = groups.get(key)
    if (bucket === undefined) groups.set(key, [run])
    else bucket.push(run)
  }
  const out: SlotGroup[] = []
  for (const [slotKey, bucket] of groups) {
    const sorted = [...bucket].sort((left, right) => right.startedAt - left.startedAt)
    const latest = sorted[0]
    // 空桶不可能出现（建桶时就放了一条），防御式跳过而不是用 `!`。
    if (latest !== undefined) out.push({ slotKey, runs: sorted, latest })
  }
  // 槽位之间也按“最近启动”倒序：最新起来的东西在窗口最上面。
  return out.sort((left, right) => right.latest.startedAt - left.latest.startedAt)
}

/**
 * 窗口里当前该选中哪个槽位（**只读**，二轮票 03）。
 *
 * 记忆值命中就返回记忆值；否则返回最新的那个槽位（列表第一行）作为**兜底**。
 * ★ 兜底值只用于渲染，**绝不能回写**槽位记忆（spec §D：兜底选中一律不落盘）——
 * 否则窗口会卡在一条旧构建上（票 02 的真机问题）。
 *
 * ★ pass3 票 01 起，窗口里的「会话页签」选中走的是 `session-view-model.ts` 的
 *   `activeSessionKeyOf`：它在这条兜底上多了「优先最新的**存活**会话」。本函数
 *   保留给不需要存活语义的调用方 / 纯函数测试。
 *
 * @param groups - 窗口里的槽位分组（新→旧）。
 * @param stored - 记忆里的槽位键（没选过时 undefined）。
 * @returns 当前槽位键；窗口为空时 undefined。
 */
export function selectedSlotKeyOf(
  groups: readonly SlotGroup[],
  stored: string | undefined,
): string | undefined {
  if (stored !== undefined && groups.some((group) => group.slotKey === stored)) return stored
  return groups[0]?.slotKey
}

/**
 * 服务窗口的列表来源：**只有服务成员**（不再是所有非终端 run）。
 *
 * @param runs - run 列表。
 * @param configs - 运行配置列表。
 * @returns 服务成员实例（终端命令与未加服务的配置都不在）。
 */
export function serviceMemberRuns(
  runs: readonly RunRecord[],
  configs: readonly MembershipConfig[],
): readonly RunRecord[] {
  const members = new Set(configs.filter((config) => config.serviceMember === true).map((config) => config.id))
  return runs.filter((run) => {
    if (run.terminal === true) return false
    const configId = run.configId
    return configId !== undefined && configId !== '' && members.has(configId)
  })
}
