/**
 * 平台快捷键桥（票 05）：把 devtools 自己注册的**应用命令**并进「键盘映射」页，并可改键。
 *
 * ## 只读平台目录，不复制常量
 *
 * 应用命令的键值来自 `shortcuts.catalog`（平台按当前设备档位解析好的目录条目），
 * 设置页不保存任何默认键副本 —— 平台换了默认值、用户在其他窗口改过，这一页都跟着走。
 *
 * ## 只碰 devtools 自己注册的 id
 *
 * 平台目录里还有聊天、会话、输入框等一大堆命令。本页只展示 / 只允许写
 * `devtools-` 前缀的 id（本仓库所有 dsh-devtools-* 包注册的 id 都是这个前缀），
 * 并且**在调用 `shortcuts.edit()` 之前**再校验一次：越权 id 直接返回 forbidden，
 * 连平台都不碰（测试钉住"越权时 edit 一次都没调"）。
 *
 * ## 写回流程（必须带 revision）
 *
 * `shortcuts.edit(edit, revision)` 的 revision 来自 `config.getSnapshot()`。平台会
 * 校验 revision 并把结果分类返回：
 *
 * - `saved`：写成功；
 * - `stale`：别的窗口先改过 → 我们重新读快照，**保留草稿**让用户确认后再存一次；
 * - `conflict`：平台判定该组合与其它应用命令 / 固定键冲突 → 回显冲突 id，保留草稿；
 * - `write-failed` / `unreadable` / `not-ready`：各有可读文案，保留草稿。
 *
 * ## 不新增任何平台默认键
 *
 * 本模块只调用 `edit({ type: 'set' | 'reset' })`。**绝不**调用
 * `shortcuts.register()`，也不在默认键模板里加任何条目 —— 默认键撞车会让平台
 * 后注册的一方抛错，进而拖垮整个工作区（files 包踩过）。
 */
import { t } from '../../locale/index.js'
import type { FilesLocaleKey } from '../../locale/index.js'
import type { KeyBinding, ShortcutPlatform } from '../index.js'
import {
  matchesParsedKeyQuery,
  normalizeSearchText,
  parseKeyQuery,
  type DescribeBinding,
  type KeymapSourceLabel,
  type KeymapStatusView,
} from './model.js'

/** devtools 应用命令的 id 前缀（本仓库包的注册 id 都是这个前缀）。 */
export const DEVTOOLS_SHORTCUT_PREFIX = 'devtools-'

/**
 * 这个 id 是不是 devtools 自己注册的（只有这些既可见又可写）。
 *
 * @param id - 平台命令 id。
 * @returns 是 devtools 命令时为 true。
 */
export function isDevtoolsShortcutId(id: string): boolean {
  return id.startsWith(DEVTOOLS_SHORTCUT_PREFIX)
}

/** 平台目录里的键位形状（`NormalizedBinding`：`primary` 已展开）。 */
export interface PlatformBinding {
  /** `KeyboardEvent.code`。 */
  readonly code: string
  /** 归一后的修饰键（control / alt / shift / meta）。 */
  readonly modifiers: readonly string[]
}

/** 平台目录条目里本页用到的字段（`ShortcutCatalogEntry` 的子集）。 */
export interface PlatformShortcutCatalogEntry {
  /** 稳定命令 id。 */
  readonly id: string
  /** 平台按当前语言解析好的动作名。 */
  readonly label: string
  /** 搜索别名。 */
  readonly aliases: readonly string[]
  /** 当前键帽（平台用 `presentBinding` 生成，可能为空 = 未绑定）。 */
  readonly keys: readonly string[]
  /** 当前生效键。 */
  readonly binding: PlatformBinding | null
  /** 是否被用户改过（来源：自定义）。 */
  readonly modified: boolean
  /** 与其它平台命令冲突的 id。 */
  readonly conflicts: readonly string[]
  /** 平台判定的保留 / 不可用原因。 */
  readonly issue: string | null
}

/** 平台快捷键服务在本页需要的最小面（真实 `Shortcuts` 结构兼容，测试好造）。 */
export interface PlatformShortcutsBridge {
  /** 设备平台（macOS / Windows / Linux）。 */
  readonly platform: string
  /** 目录快照 + 订阅（平台配置或目录变化时通知）。 */
  readonly catalog: {
    getSnapshot(): readonly PlatformShortcutCatalogEntry[]
    subscribe(listener: () => void): () => void
  }
  /** 配置快照（写回必须带这里的 revision）。 */
  readonly config: {
    getSnapshot(): { readonly revision: string; readonly status: string; readonly error?: string | null }
  }
  /**
   * 一次 revision 校验过的编辑。
   *
   * @param edit - set（绑新键 / null 解绑）或 reset（恢复平台默认）。
   * @param revision - 用户审阅时看到的快照 revision。
   * @returns 平台分类结果。
   */
  edit(
    edit: PlatformShortcutEdit,
    revision: string,
  ): Promise<{
    readonly status: string
    readonly issue?: string | undefined
    readonly conflicts?: readonly string[] | undefined
    readonly snapshot?: { readonly revision: string } | undefined
  }>
  /** 候选组合校验（录制预览用；真实服务有）。 */
  describeBinding?(binding: PlatformBinding | null): {
    readonly issue: string | null
    readonly conflicts: readonly string[]
  }
}

/** 一次平台编辑。 */
export type PlatformShortcutEdit =
  | { readonly type: 'set'; readonly id: string; readonly binding: PlatformBinding | null }
  | { readonly type: 'reset'; readonly id: string }

/** 页面上的一行应用命令。 */
export interface PlatformShortcutRow {
  /** 命令 id（也是 React key）。 */
  readonly id: string
  /** 平台已本地化的动作名。 */
  readonly label: string
  /** 搜索别名。 */
  readonly aliases: readonly string[]
  /** 键帽文案（`keys.join(' ')`；未绑定时空串）。 */
  readonly keycap: string
  /** 当前键（可能 null）。 */
  readonly binding: PlatformBinding | null
  /** 是否自定义过。 */
  readonly modified: boolean
  /** 来源展示值：应用命令的键来自平台目录，统一显示「平台」。 */
  readonly source: KeymapSourceLabel
  /** 状态徽标（冲突 / 保留 / 正常）。 */
  readonly status: KeymapStatusView
}

/**
 * 平台目录 → 页面行（只留 devtools 自己的命令，保持目录顺序）。
 *
 * @param catalog - 平台目录快照；服务缺席时传 undefined。
 * @returns 行。
 */
export function platformShortcutRows(
  catalog: readonly PlatformShortcutCatalogEntry[] | undefined,
): readonly PlatformShortcutRow[] {
  if (catalog === undefined) return []
  const rows: PlatformShortcutRow[] = []
  for (const entry of catalog) {
    if (!isDevtoolsShortcutId(entry.id)) continue
    rows.push({
      id: entry.id,
      label: entry.label,
      aliases: entry.aliases,
      keycap: entry.keys.join(' '),
      binding: entry.binding,
      modified: entry.modified,
      source: 'platform',
      status: platformRowStatus(entry),
    })
  }
  return rows
}

/**
 * 平台条目的状态徽标。
 *
 * 应用命令本身就是「平台执行」，所以不标「编辑器外归平台」（整组都是），只标
 * 冲突 / 保留 / 正常。
 *
 * @param entry - 平台目录条目。
 * @returns 状态。
 */
export function platformRowStatus(entry: PlatformShortcutCatalogEntry): KeymapStatusView {
  if (entry.conflicts.length > 0) {
    return { status: 'conflict', issue: entry.issue, conflicts: [...entry.conflicts] }
  }
  if (entry.issue !== null) return { status: 'reserved', issue: entry.issue, conflicts: [] }
  return { status: 'normal', issue: null, conflicts: [] }
}

/**
 * 应用命令行是否命中查询（动作名 / 别名 / id / 键帽 / 键组合）。
 *
 * @param row - 应用命令行。
 * @param query - 用户输入。
 * @param platform - 设备平台（键组合词元用）。
 * @returns 命中时为 true。
 */
export function platformRowMatchesQuery(
  row: PlatformShortcutRow,
  query: string,
  platform: ShortcutPlatform,
): boolean {
  const needle = normalizeSearchText(query)
  if (needle.length === 0) return true
  for (const text of [row.label, ...row.aliases, row.id, row.keycap]) {
    if (normalizeSearchText(text).includes(needle)) return true
  }
  if (row.binding === null) return false
  const parsed = parseKeyQuery(query)
  if (parsed === undefined) return false
  return matchesParsedKeyQuery(
    parsed,
    { code: row.binding.code, modifiers: row.binding.modifiers as KeyBinding['modifiers'] },
    platform,
  )
}

/** 写回失败的原因（每种都有可读文案）。 */
export type PlatformSaveFailure = 'stale' | 'write-failed' | 'unreadable' | 'not-ready' | 'conflict' | 'forbidden' | 'unavailable'

/** 一次写回的结果。 */
export interface PlatformSaveOutcome {
  /** 平台接受了这次编辑。 */
  readonly ok: boolean
  /** 失败原因（ok 时省略）。 */
  readonly failure?: PlatformSaveFailure | undefined
  /** 平台报的冲突命令 id（conflict 时）。 */
  readonly conflicts: readonly string[]
  /** 平台报的问题（conflict 时）。 */
  readonly issue: string | null
}

/**
 * 平台返回的 status → 本页失败原因。
 *
 * @param status - 平台 `ShortcutSaveResult.status`。
 * @returns 失败原因；`saved` 时 undefined。
 */
function failureOfStatus(status: string): PlatformSaveFailure | undefined {
  if (status === 'saved') return undefined
  if (status === 'stale') return 'stale'
  if (status === 'unreadable') return 'unreadable'
  if (status === 'not-ready') return 'not-ready'
  if (status === 'conflict') return 'conflict'
  // 未知的新状态一律按写失败处理：页面只提示、不抛错。
  return 'write-failed'
}

/**
 * 异步写回一次平台编辑（带 revision；越权 id 在调用平台前就被挡住）。
 *
 * @param bridge - 平台服务面；缺席时返回 unavailable。
 * @param edit - set / reset。
 * @returns 结果（不抛错）。
 */
async function runPlatformEdit(
  bridge: PlatformShortcutsBridge | undefined,
  edit: PlatformShortcutEdit,
): Promise<PlatformSaveOutcome> {
  if (bridge === undefined) return { ok: false, failure: 'unavailable', conflicts: [], issue: null }
  if (!isDevtoolsShortcutId(edit.id)) return { ok: false, failure: 'forbidden', conflicts: [], issue: null }
  const revision = bridge.config.getSnapshot().revision
  let result: Awaited<ReturnType<PlatformShortcutsBridge['edit']>>
  try {
    result = await bridge.edit(edit, revision)
  } catch {
    return { ok: false, failure: 'write-failed', conflicts: [], issue: null }
  }
  const failure = failureOfStatus(result.status)
  return {
    ok: failure === undefined,
    ...(failure === undefined ? {} : { failure }),
    conflicts: [...(result.conflicts ?? [])],
    issue: result.issue ?? null,
  }
}

/**
 * 给一条应用命令保存新键。
 *
 * @param bridge - 平台服务面。
 * @param id - 命令 id（必须是 devtools 自己的）。
 * @param binding - 新键（null = 解绑）。
 * @returns 结果；失败时草稿由调用方保留。
 */
export function savePlatformBinding(
  bridge: PlatformShortcutsBridge | undefined,
  id: string,
  binding: PlatformBinding | null,
): Promise<PlatformSaveOutcome> {
  return runPlatformEdit(bridge, { type: 'set', id, binding })
}

/**
 * 把一条应用命令恢复成平台默认键。
 *
 * @param bridge - 平台服务面。
 * @param id - 命令 id（必须是 devtools 自己的）。
 * @returns 结果。
 */
export function resetPlatformBinding(
  bridge: PlatformShortcutsBridge | undefined,
  id: string,
): Promise<PlatformSaveOutcome> {
  return runPlatformEdit(bridge, { type: 'reset', id })
}

/** 失败原因 → 可读文案键。 */
const PLATFORM_FAILURE_KEYS: Readonly<Record<PlatformSaveFailure, FilesLocaleKey>> = {
  stale: 'keymap.platform.failed.stale',
  'write-failed': 'keymap.platform.failed.writeFailed',
  unreadable: 'keymap.platform.failed.unreadable',
  'not-ready': 'keymap.platform.failed.notReady',
  conflict: 'keymap.platform.failed.conflict',
  forbidden: 'keymap.platform.failed.forbidden',
  unavailable: 'keymap.platform.failed.unavailable',
}

/**
 * 写回失败的可读文案（保留草稿时显示在录制面板里）。
 *
 * @param failure - 失败原因。
 * @param conflicts - 冲突的平台命令 id（conflict 时）。
 * @returns 文案。
 */
export function platformFailureText(failure: PlatformSaveFailure, conflicts: readonly string[] = []): string {
  const key = PLATFORM_FAILURE_KEYS[failure]
  if (failure === 'conflict') {
    return t(key, { ids: conflicts.length > 0 ? conflicts.join(', ') : t('keymap.platform.otherCommands') })
  }
  return t(key)
}

/**
 * 平台服务面 → 候选校验函数（录制预览用）；没有 `describeBinding` 时降级。
 *
 * @param bridge - 平台服务面。
 * @returns 校验函数；不可用时 undefined（预览不提示冲突）。
 */
export function describePlatformShortcuts(bridge: PlatformShortcutsBridge | undefined): DescribeBinding | undefined {
  if (bridge?.describeBinding === undefined) return undefined
  // 平台方法依赖 `this`（读 runtime/platform），必须绑定后再调。
  const describe = bridge.describeBinding.bind(bridge)
  return (binding) => {
    try {
      const described = describe(binding === null ? null : (binding as PlatformBinding))
      return described === undefined ? undefined : { issue: described.issue, conflicts: [...described.conflicts] }
    } catch {
      return undefined
    }
  }
}
