/**
 * 底部语言服务状态条的纯模型：把 v2 `/devtools-languages/servers` 的实时状态投影成
 * 可 SSR 的展示条目。不碰 React / DOM，也不发请求。
 *
 * ## 形态
 *
 * - 原始状态是 provider 级 **server** 行 `LanguageServiceStatusItem`；
 * - 一个 **语言 pack**（providerId 的 `#` 前缀，例如 `python`）一个图标按钮
 *   `LanguageServiceEntry`：同一 pack 的多个 provider（主语言服务 + companion LSP）
 *   与同一 provider 多 root 都归并到一个图标；点图标弹出的弹层按根只显示一行
 *   逻辑服务，同一根下的主服务与 companion 合并状态、操作与日志（后台仍是各自的
 *   provider）。汇总状态按「异常/失败 > 安装中 > 启动中 > 就绪 > 禁用 > 停止」。
 *
 * 图标按语言元数据选择（server.languageId / provider.languages / provider 名），
 * 未知语言返回 undefined 由视图退回平台代码图标；不消费旧 v1 注册面。
 */
import {
  shortRootOf,
  type LanguageServerActionKind,
  type LanguageServerProgress,
  type LanguageServerState,
  type LanguageServerStatusView,
} from '../language-center.js'
import { t } from '../locale/index.js'

/** 状态条的视觉分组。 */
export type LanguageServiceTone = 'idle' | 'busy' | 'ready' | 'error' | 'blocked'

/** 图标右下角的角标形态（不只靠颜色表达状态）。 */
export type LanguageServiceIndicator = 'none' | 'spinner' | 'success' | 'error' | 'blocked'

/** 可辨识的内置语言图标种类；未知语言退回代码图标。 */
export type LanguageServiceIconKind = 'java' | 'python' | 'typescript' | 'vue'

/** 一个 server（provider + 可选 root）的展示条目。 */
export interface LanguageServiceStatusItem {
  /** 合并行的稳定键：该根下首个 provider 的 `providerId::root`。 */
  readonly key: string
  readonly providerId: string
  /**
   * 这一行合并展示的全部 provider（同一语言服务在该根下的主服务 + companion）。
   * 原始 provider 条目只有自己；界面行为按整组统一启停 / 查看日志。
   */
  readonly providerIds: readonly string[]
  readonly root?: string | undefined
  readonly rootShort?: string | undefined
  /** 展示名：provider 元数据里的 name；没有元数据时退回 providerId。 */
  readonly label: string
  /** server 上声明的语言 id（优先用于选语言图标 / 语言标签）。 */
  readonly languageId?: string | undefined
  /** 负责语言的显示名（来自 `/providers` 顶层 `languages` 名称表，缺省不显示）。 */
  readonly languageLabel?: string | undefined
  readonly state: LanguageServerState
  readonly stateLabel: string
  /** 仅 ready / failed 时给出健康标签（installing 不误标异常 / 健康）。 */
  readonly healthLabel?: string | undefined
  readonly healthy: boolean
  readonly progress?: LanguageServerProgress | undefined
  readonly tone: LanguageServiceTone
  readonly indicator: LanguageServiceIndicator
  /** 单 server 展示文案：`名称 · 状态`。 */
  readonly summary: string
  readonly message?: string | undefined
  readonly code?: string | undefined
  readonly logTailLines: readonly string[]
  /** 失败或就绪但不健康：按异常处理。 */
  readonly isProblem: boolean
  /** 该 root 由项目层 `enabled=false` 显式禁止。 */
  readonly projectDisabled: boolean
  /** provider 是否支持项目层 `enabled` 开关（决定是否显示按项目禁用 / 启用）。 */
  readonly canDisableInProject: boolean
}

/** 弹层里一个逻辑服务行的操作目标：主键 + 同行全部 provider + 根。 */
export interface LanguageServiceActionTarget {
  readonly providerId: string
  readonly providerIds: readonly string[]
  readonly root?: string
}

/** 取逻辑服务行的操作目标；单 provider / 原始行也会得到只含自己的列表。 */
export function serviceActionTargetOf(
  item: LanguageServiceStatusItem,
): LanguageServiceActionTarget {
  return {
    providerId: item.providerId,
    providerIds: item.providerIds,
    ...(item.root === undefined ? {} : { root: item.root }),
  }
}

/** 名称查询面（Map 或普通对象均可；缺省退回 id）。 */
export type LanguageNameLookup =
  | ReadonlyMap<string, string>
  | Readonly<Record<string, string | undefined>>
  | undefined

/** provider → 声明语言列表的查询面。 */
export type ProviderLanguagesLookup =
  | ReadonlyMap<string, readonly string[]>
  | Readonly<Record<string, readonly string[] | undefined>>
  | undefined

function nameIn(lookup: LanguageNameLookup, id: string): string | undefined {
  if (lookup === undefined) return undefined
  if ('get' in lookup && typeof lookup.get === 'function') {
    const value = lookup.get(id)
    return value === undefined || value.trim() === '' ? undefined : value
  }
  const value = (lookup as Readonly<Record<string, string | undefined>>)[id]
  return value === undefined || value.trim() === '' ? undefined : value
}

function providerLanguagesIn(
  lookup: ProviderLanguagesLookup,
  id: string,
): readonly string[] {
  if (lookup === undefined) return []
  if ('get' in lookup && typeof lookup.get === 'function') {
    return lookup.get(id) ?? []
  }
  return (lookup as Readonly<Record<string, readonly string[] | undefined>>)[id] ?? []
}

/** 状态 → 文案。 */
export function languageServerStateTextOf(state: LanguageServerState): string {
  switch (state) {
    case 'starting':
      return t('providerSettings.serverState.starting')
    case 'installing':
      return t('providerSettings.serverState.installing')
    case 'ready':
      return t('providerSettings.serverState.ready')
    case 'failed':
      return t('providerSettings.serverState.failed')
    case 'stopped':
      return t('providerSettings.serverState.stopped')
    case 'disabled':
      return t('providerSettings.serverState.disabled')
    default:
      return String(state)
  }
}

/** 状态 → 视觉分组 + 角标。`installing` 与 `starting` 一样是忙碌转圈，不是异常。 */
export function languageServerVisualOf(
  state: LanguageServerState,
  healthy: boolean,
): { readonly tone: LanguageServiceTone; readonly indicator: LanguageServiceIndicator } {
  switch (state) {
    case 'starting':
    case 'installing':
      return { tone: 'busy', indicator: 'spinner' }
    case 'ready':
      return healthy
        ? { tone: 'ready', indicator: 'success' }
        : { tone: 'error', indicator: 'error' }
    case 'failed':
      return { tone: 'error', indicator: 'error' }
    case 'disabled':
      return { tone: 'blocked', indicator: 'blocked' }
    case 'stopped':
    default:
      return { tone: 'idle', indicator: 'none' }
  }
}

/**
 * 把 `/servers` 列表归一成 server 级展示条目。
 *
 * @param servers - 后端返回的语言服务状态（保持后端顺序）。
 * @param options - provider / language 名称表（可选）。
 * @returns 条目列表。
 */
export function buildLanguageServiceStatusItems(
  servers: readonly LanguageServerStatusView[],
  options: {
    readonly providerNames?: LanguageNameLookup
    readonly languageNames?: LanguageNameLookup
    readonly projectDisableAvailable?: ReadonlySet<string> | undefined
  } = {},
): LanguageServiceStatusItem[] {
  return servers.map((server) => {
    const label = nameIn(options.providerNames, server.providerId) ?? server.providerId
    const languageLabel =
      server.languageId === undefined
        ? undefined
        : nameIn(options.languageNames, server.languageId) ?? server.languageId
    const stateLabel =
      server.state === 'ready' && !server.healthy
        ? t('providerSettings.serverUnhealthy')
        : languageServerStateTextOf(server.state)
    const visual = languageServerVisualOf(server.state, server.healthy)
    const healthLabel =
      server.state === 'ready' || server.state === 'failed'
        ? server.healthy
          ? t('providerSettings.serverHealthy')
          : t('providerSettings.serverUnhealthy')
        : undefined
    const rootShort = shortRootOf(server.root)
    const message = server.message?.trim() === '' ? undefined : server.message
    const code = server.code?.trim() === '' ? undefined : server.code
    const logTailLines =
      server.logTail === undefined
        ? []
        : server.logTail
            .split(/\r?\n/u)
            .map((line) => line.trimEnd())
            .filter((line) => line !== '')
    const isProblem = server.state === 'failed' || (server.state === 'ready' && !server.healthy)
    return {
      key: `${server.providerId}::${server.root ?? ''}`,
      providerId: server.providerId,
      providerIds: [server.providerId],
      ...(server.root === undefined ? {} : { root: server.root }),
      ...(rootShort === undefined ? {} : { rootShort }),
      label,
      ...(server.languageId === undefined ? {} : { languageId: server.languageId }),
      ...(languageLabel === undefined ? {} : { languageLabel }),
      state: server.state,
      stateLabel,
      ...(healthLabel === undefined ? {} : { healthLabel }),
      healthy: server.healthy,
      ...(server.progress === undefined ? {} : { progress: server.progress }),
      tone: visual.tone,
      indicator: visual.indicator,
      summary: `${label} · ${stateLabel}`,
      ...(message === undefined ? {} : { message }),
      ...(code === undefined ? {} : { code }),
      logTailLines,
      isProblem,
      projectDisabled: server.projectDisabled === true,
      canDisableInProject: options.projectDisableAvailable?.has(server.providerId) === true,
    }
  })
}

/**
 * 合并同一语言服务在同一个根下的多个 provider 为一行。
 *
 * 主语言服务 + companion（例如 `python#pyright` 与 `python#refactor`）对用户是
 * 一个服务：状态按异常 → 安装中 → 启动中 → 就绪 → 禁用 → 停止汇总；失败 / 进度
 * 取实际出问题的那个 provider，不隐藏异常。操作目标保留整组 `providerIds`。
 */
function serviceRowsOf(
  providerItems: readonly LanguageServiceStatusItem[],
): LanguageServiceStatusItem[] {
  const order: string[] = []
  const grouped = new Map<string, LanguageServiceStatusItem[]>()
  for (const item of providerItems) {
    const groupKey = item.root === undefined ? '\u0000' : JSON.stringify(item.root)
    const existing = grouped.get(groupKey)
    if (existing === undefined) {
      grouped.set(groupKey, [item])
      order.push(groupKey)
    } else {
      existing.push(item)
    }
  }
  return order.map((key) => {
    const items = grouped.get(key) ?? []
    if (items.length === 1) return items[0]!
    const first = items[0]!
    const aggregate = languageServerEntryAggregateOf(items)
    const problem = items.find((item) => item.isProblem)
    const withMessage = problem ?? items.find((item) => item.message !== undefined)
    const progressItem = items.find((item) => item.progress !== undefined)
    const languageId = items.find((item) => item.languageId !== undefined)?.languageId
    const languageLabel = items.find((item) => item.languageLabel !== undefined)?.languageLabel
    const providerIds: string[] = []
    for (const item of items) {
      for (const id of item.providerIds) {
        if (!providerIds.includes(id)) providerIds.push(id)
      }
    }
    const logTailLines: string[] = []
    for (const item of items) {
      for (const line of item.logTailLines) {
        if (!logTailLines.includes(line)) logTailLines.push(line)
      }
    }
    return {
      key: first.key,
      providerId: first.providerId,
      providerIds,
      ...(first.root === undefined ? {} : { root: first.root }),
      ...(first.rootShort === undefined ? {} : { rootShort: first.rootShort }),
      label: first.label,
      ...(languageId === undefined ? {} : { languageId }),
      ...(languageLabel === undefined ? {} : { languageLabel }),
      state: aggregate.state,
      stateLabel: aggregate.stateLabel,
      ...(aggregate.state === 'ready' || aggregate.state === 'failed'
        ? {
            healthLabel: aggregate.healthy
              ? t('providerSettings.serverHealthy')
              : t('providerSettings.serverUnhealthy'),
          }
        : {}),
      healthy: aggregate.healthy,
      ...(progressItem?.progress === undefined ? {} : { progress: progressItem.progress }),
      tone: aggregate.tone,
      indicator: aggregate.indicator,
      summary: `${first.label} · ${aggregate.stateLabel}`,
      ...(withMessage?.message === undefined ? {} : { message: withMessage.message }),
      ...(withMessage?.code === undefined ? {} : { code: withMessage.code }),
      logTailLines,
      isProblem: items.some((item) => item.isProblem),
      projectDisabled: items.some((item) => item.projectDisabled),
      canDisableInProject: items.every((item) => item.canDisableInProject),
    }
  })
}

/**
 * 把 `/servers` 投影成“一个语言服务在同一个根下一行”的展示条目。
 *
 * 与 {@link buildLanguageServiceStatusItems} 的 provider 级条目不同：这里把同一根
 * 下的主服务与 companion 合并成一行，界面不再逐 provider 展开。测试 / 调试仍可
 * 直接调用 provider 级函数查看原始行。
 */
export function buildLanguageServiceRows(
  servers: readonly LanguageServerStatusView[],
  options: Parameters<typeof buildLanguageServiceStatusItems>[1] = {},
): LanguageServiceStatusItem[] {
  return serviceRowsOf(buildLanguageServiceStatusItems(servers, options))
}

// ────────────────────────────── 语言图标选择 ──────────────────────────────

function iconKindOfLanguageId(raw: string | undefined): LanguageServiceIconKind | undefined {
  if (raw === undefined) return undefined
  const id = raw.trim().toLowerCase()
  if (id === '') return undefined
  if (id === 'java' || id.startsWith('java-')) return 'java'
  if (id === 'python' || id === 'python3' || id === 'py') return 'python'
  if (
    id === 'typescript' ||
    id === 'javascript' ||
    id === 'ts' ||
    id === 'js' ||
    id === 'tsx' ||
    id === 'jsx'
  ) {
    return 'typescript'
  }
  if (id === 'vue' || id === 'vuejs') return 'vue'
  return undefined
}

/**
 * 选择语言图标的种类。
 *
 * 依次看：语言 id 列表（按给定顺序）→ providerId 的 pack 前缀 / 全 id → provider
 * 展示名。只识别 Java / Python / TypeScript(JavaScript) / Vue 四种内置语言；未知
 * 语言返回 undefined，由视图用平台代码图标兜底。
 *
 * @param hint - 语言 id 列表 + provider id / 展示名。
 * @returns 图标种类或 undefined。
 */
export function languageServerIconKindOf(hint: {
  readonly languageIds?: readonly (string | undefined)[] | undefined
  readonly providerId?: string | undefined
  readonly providerName?: string | undefined
}): LanguageServiceIconKind | undefined {
  let declaredLanguage = false
  for (const raw of hint.languageIds ?? []) {
    if (raw !== undefined && raw.trim() !== '') declaredLanguage = true
    const kind = iconKindOfLanguageId(raw)
    if (kind !== undefined) return kind
  }
  // 已经声明了语言但一个都不认识（例如 rust）：这是未知语言，退回代码图标，
  // 不再拿 providerId / 名称猜一个内置语言图标。
  if (declaredLanguage) return undefined
  const providerId = hint.providerId?.trim().toLowerCase() ?? ''
  if (providerId !== '') {
    const packId = providerId.split('#')[0] ?? ''
    const packKind = iconKindOfLanguageId(packId) ?? iconKindOfLanguageId(providerId)
    if (packKind !== undefined) return packKind
  }
  const name = hint.providerName?.trim().toLowerCase() ?? ''
  if (name !== '') {
    if (name.includes('typescript') || name.includes('javascript')) return 'typescript'
    if (name.includes('vue')) return 'vue'
    if (name.includes('python') || name.includes('pyright')) return 'python'
    if (name.includes('java') || name.includes('jdtls')) return 'java'
  }
  return undefined
}

// ─────────────────────────────── 按语言 pack 归并 ───────────────────────────────

/**
 * 一个语言 pack 的图标入口模型；同一 pack 多 provider / 多 root 只有一条。
 *
 * `providerId` 取组内首个 server 的 providerId，作为图标 / 弹层的入口键；组内
 * 其它 provider 见 `providerIds` 与 `items`（每个 server 行保留自己的 providerId）。
 */
export interface LanguageServiceEntry {
  readonly providerId: string
  /** 组内全部 providerId（去重，按 `/servers` 首次出现顺序）。 */
  readonly providerIds: readonly string[]
  readonly label: string
  /** 语言图标种类；undefined = 未知语言，退回代码图标。 */
  readonly iconKind?: LanguageServiceIconKind | undefined
  /** 归并时采用的首个语言 id（来自 server / provider 元数据）。 */
  readonly iconLanguage?: string | undefined
  /** 语言显示名（来自 `/providers` 顶层 languages）；缺失时视图退回 provider label。 */
  readonly languageLabel?: string | undefined
  /** 组内全部 server 级条目（多个 provider 与各自 root，后端顺序）。 */
  readonly items: readonly LanguageServiceStatusItem[]
  /** 汇总状态（异常/失败 > 安装中 > 启动中 > 就绪 > 禁用 > 停止）。 */
  readonly state: LanguageServerState
  readonly stateLabel: string
  readonly tone: LanguageServiceTone
  readonly indicator: LanguageServiceIndicator
  readonly healthy: boolean
  readonly failedCount: number
  readonly rootCount: number
  /** 图标按钮的 aria-label / title：`组内首个服务名 · 汇总状态`。 */
  readonly summary: string
}

/** `buildLanguageServiceEntries` 的可选名称 / 语言元数据查询面。 */
export interface BuildLanguageServiceEntriesOptions {
  readonly providerNames?: LanguageNameLookup
  readonly languageNames?: LanguageNameLookup
  readonly providerLanguages?: ProviderLanguagesLookup
  /** 支持按项目层 `enabled` 开关的 providerId 集合。 */
  readonly projectDisableAvailable?: ReadonlySet<string> | undefined
}

/**
 * 同一 provider 多个 root 的汇总视觉状态。
 *
 * 语义：异常/失败优先（失败或不健康的 ready），其次进行中（installing 优先于
 * starting），再其次可工作的就绪 / 禁用 / 停止；`installing` 不算异常或健康。
 *
 * @param items - 同一 provider 的 server 条目。
 * @returns 汇总状态。
 */
export function languageServerEntryAggregateOf(
  items: readonly LanguageServiceStatusItem[],
): {
  readonly state: LanguageServerState
  readonly stateLabel: string
  readonly tone: LanguageServiceTone
  readonly indicator: LanguageServiceIndicator
  readonly healthy: boolean
  readonly failedCount: number
} {
  const failedCount = items.filter((item) => item.isProblem).length
  const failed = items.filter((item) => item.state === 'failed')
  const unhealthyReady = items.filter(
    (item) => item.state === 'ready' && !item.healthy,
  )
  if (failed.length > 0 || unhealthyReady.length > 0) {
    return {
      state: failed.length > 0 ? 'failed' : 'ready',
      stateLabel:
        failed.length > 0
          ? languageServerStateTextOf('failed')
          : t('providerSettings.serverUnhealthy'),
      tone: 'error',
      indicator: 'error',
      healthy: false,
      failedCount,
    }
  }
  for (const state of ['installing', 'starting'] as const) {
    if (items.some((item) => item.state === state)) {
      return {
        state,
        stateLabel: languageServerStateTextOf(state),
        tone: 'busy',
        indicator: 'spinner',
        healthy: false,
        failedCount,
      }
    }
  }
  if (items.some((item) => item.state === 'ready')) {
    return {
      state: 'ready',
      stateLabel: languageServerStateTextOf('ready'),
      tone: 'ready',
      indicator: 'success',
      healthy: true,
      failedCount,
    }
  }
  if (items.some((item) => item.state === 'disabled')) {
    return {
      state: 'disabled',
      stateLabel: languageServerStateTextOf('disabled'),
      tone: 'blocked',
      indicator: 'blocked',
      healthy: false,
      failedCount,
    }
  }
  return {
    state: 'stopped',
    stateLabel: languageServerStateTextOf('stopped'),
    tone: 'idle',
    indicator: 'none',
    healthy: false,
    failedCount,
  }
}

/**
 * 把 `/servers` 投影成「一个语言 pack 一个图标」的条目列表。
 *
 * 按 providerId 的 `#` 前缀归并：同一 pack 的多个 provider（例如主语言服务与
 * refactor companion LSP）以及同一 provider 多 root 都只出一个条目，保持
 * `/servers` 里首次出现顺序。没有 server 的 provider 不出现在结果里；没有 `#`
 * 的 providerId 用自身作为 pack 键。
 *
 * @param servers - 后端返回的状态列表。
 * @param options - 名称 / 语言元数据查询面。
 * @returns 服务条目列表。
 */
export function buildLanguageServiceEntries(
  servers: readonly LanguageServerStatusView[],
  options: BuildLanguageServiceEntriesOptions = {},
): LanguageServiceEntry[] {
  const serverItems = buildLanguageServiceStatusItems(servers, {
    ...(options.providerNames === undefined ? {} : { providerNames: options.providerNames }),
    ...(options.languageNames === undefined ? {} : { languageNames: options.languageNames }),
    ...(options.projectDisableAvailable === undefined
      ? {}
      : { projectDisableAvailable: options.projectDisableAvailable }),
  })
  const order: string[] = []
  const grouped = new Map<string, LanguageServiceStatusItem[]>()
  for (const item of serverItems) {
    const groupKey = languagePackOfProviderId(item.providerId)
    const existing = grouped.get(groupKey)
    if (existing === undefined) {
      grouped.set(groupKey, [item])
      order.push(groupKey)
    } else {
      existing.push(item)
    }
  }
  const entries: LanguageServiceEntry[] = []
  for (const groupKey of order) {
    const providerItems = grouped.get(groupKey) ?? []
    if (providerItems.length === 0) continue
    const items = serviceRowsOf(providerItems)
    const first = providerItems[0]!
    const providerIds: string[] = []
    for (const item of providerItems) {
      if (!providerIds.includes(item.providerId)) providerIds.push(item.providerId)
    }
    const languageIds: string[] = []
    for (const item of providerItems) {
      if (item.languageId !== undefined && !languageIds.includes(item.languageId)) {
        languageIds.push(item.languageId)
      }
    }
    for (const providerId of providerIds) {
      for (const id of providerLanguagesIn(options.providerLanguages, providerId)) {
        const trimmed = id.trim()
        if (trimmed !== '' && !languageIds.includes(trimmed)) languageIds.push(trimmed)
      }
    }
    const iconKind = languageServerIconKindOf({
      languageIds,
      providerId: first.providerId,
      providerName: first.label,
    })
    const languageLabel =
      languageIds[0] === undefined ? undefined : nameIn(options.languageNames, languageIds[0])
    const aggregate = languageServerEntryAggregateOf(items)
    entries.push({
      providerId: first.providerId,
      providerIds,
      label: first.label,
      ...(iconKind === undefined ? {} : { iconKind }),
      ...(languageIds.length === 0 ? {} : { iconLanguage: languageIds[0] }),
      ...(languageLabel === undefined ? {} : { languageLabel }),
      items,
      ...aggregate,
      rootCount: items.length,
      summary: `${first.label} · ${aggregate.stateLabel}`,
    })
  }
  return entries
}

/** providerId 的语言 pack 键：`pack#provider` 取 `#` 前缀，没有则用自身。 */
function languagePackOfProviderId(providerId: string): string {
  const hash = providerId.indexOf('#')
  return hash > 0 ? providerId.slice(0, hash) : providerId
}

// ────────────────────────────── 兼容辅助（旧单入口测试 / 工具） ──────────────────────────────

/** 旧版单入口汇总信息（保留导出兼容；视图已改为每个语言 pack 一个图标）。 */
export interface LanguageServiceStripSummary {
  readonly label: string
  readonly tone: LanguageServiceTone
  readonly indicator: LanguageServiceIndicator
  readonly failedCount: number
}

/**
 * 旧版单入口汇总（保留导出兼容；新视图不再使用）。
 *
 * @param items - server 级条目。
 * @returns 汇总；空列表 undefined。
 */
export function languageStripSummaryOf(
  items: readonly LanguageServiceStatusItem[],
): LanguageServiceStripSummary | undefined {
  if (items.length === 0) return undefined
  const failedCount = items.filter((item) => item.isProblem).length
  const label =
    items.length === 1
      ? items[0]!.summary
      : failedCount > 0
        ? t('languageStatus.summaryFailed', {
            p1: String(items.length),
            p2: String(failedCount),
          })
        : t('languageStatus.summary', { p1: String(items.length) })
  if (failedCount > 0) return { label, tone: 'error', indicator: 'error', failedCount }
  if (items.some((item) => item.state === 'installing')) {
    return { label, tone: 'busy', indicator: 'spinner', failedCount }
  }
  if (items.some((item) => item.state === 'starting')) {
    return { label, tone: 'busy', indicator: 'spinner', failedCount }
  }
  if (items.some((item) => item.state === 'ready')) {
    return { label, tone: 'ready', indicator: 'success', failedCount }
  }
  if (items.every((item) => item.state === 'disabled')) {
    return { label, tone: 'blocked', indicator: 'blocked', failedCount }
  }
  return { label, tone: 'idle', indicator: 'none', failedCount }
}

/** 动作名（保持与 `LanguageServerActionKind` 同形，供视图层引用）。 */
export type LanguageServiceActionKind = LanguageServerActionKind
