/**
 * 「键盘映射」设置页的**纯投影层**：行 → 分组视图、状态徽标、搜索匹配。
 *
 * ## 为什么单独一层，而不是塞进组件
 *
 * 仓库的客户端测试是 `node --test` + `react-dom/server`（没有 jsdom），所以凡
 * 是「给定行和查询，页面该显示什么」的判断都必须能脱离 DOM 直接断言。这里只做
 * 数据变换，`view.tsx` 只做渲染，`index.tsx` 只做接线（注册表 + 平台服务）。
 *
 * ## 状态徽标的四个来源
 *
 * - `normal`：没查出问题；
 * - `conflict`：平台的 `describeBinding()` 说这个组合和**平台命令**撞了
 *   （`conflicts` 非空）；
 * - `reserved`：平台说这个组合是浏览器 / 系统保留键（`issue !== null`，
 *   取值 `reserved` / `unsupported-browser` / `modifier-required` / `unsupported-key`）；
 * - `platform`：这条命令的执行方是平台（`owner = 'platform'`），编辑器外也能用。
 *
 * 优先级是「冲突 > 保留 > 平台 > 正常」：撞键比"归平台"更值得提醒。
 * 平台服务**拿不到**时（`describe` 为 undefined）除了 `platform` 一律显示正常 ——
 * 宁可少标一个，也不能让整页白屏（本票的只读页必须永远能打开）。
 *
 * ## 搜索的四种命中
 *
 * 1. 动作名（locale 文案，中文/当前语言）；
 * 2. 中文别名；3. 英文别名（都来自命令表的 `aliases`）；
 * 4. 当前键组合：把查询切成"修饰键 + 物理键"词元再比对，容忍大小写、多余空格、
 *    `Ctrl+Shift+B` / `⌘⇧B` / `Ctrl + Shift + B` / `ctrl shift b` 这些写法。
 *    只写修饰键（如 "shift"）不算键组合查询，避免把所有带 Shift 的行都捞出来。
 */
import { t } from '../../locale/index.js'
import type { FilesLocaleKey } from '../../locale/index.js'
import { KEYMAP_STORAGE_KEY, formatKeybinding } from '../index.js'
import type { KeyBinding, KeymapGroup, KeymapRow, KeymapRowSource, ShortcutPlatform } from '../index.js'

/** 一行的状态徽标（四选一，顺序即展示优先级）。 */
export type KeymapRowStatus = 'normal' | 'conflict' | 'reserved' | 'platform'

/** 平台候选校验结果的最小面（`shortcuts.describeBinding()` 的子集）。 */
export interface PlatformBindingDescription {
  /** 平台判定的问题：`reserved` / `unsupported-browser` / `modifier-required` / `unsupported-key`。 */
  readonly issue: string | null
  /** 占用了同一组合的平台命令 id。 */
  readonly conflicts: readonly string[]
}

/** 候选校验函数；物理键不受平台支持时返回 undefined（平台会抛错，适配器已兜住）。 */
export type DescribeBinding = (binding: KeyBinding | null) => PlatformBindingDescription | undefined

/**
 * 平台快捷键服务在本页需要的最小面。
 *
 * 只声明用得到的一个方法：设置页拿不到（或版本不兼容）时整页降级但仍然渲染。
 */
export interface KeymapShortcutsFace {
  /**
   * 校验一个候选组合。
   *
   * @param binding - 候选键；null 表示未绑定。
   * @returns 问题与冲突。
   */
  describeBinding(binding: KeyBinding | null): PlatformBindingDescription
}

/**
 * 本地存储状态（只读探测，不写任何东西）。
 *
 * - `available`：能读且结构合法（没存过也算可用，只是没有自定义）；
 * - `unavailable`：`localStorage` 不存在 / 读取直接抛（隐私模式、被策略禁用）；
 * - `corrupt`：能读到字符串但解析 / 结构校验失败（被别的插件写坏、旧版本遗留）。
 *   读取链路会按空 patch 处理，页面仍正常渲染；下一次保存会覆盖坏数据。
 */
export type KeymapStorageStatus = 'available' | 'unavailable' | 'corrupt'

/** 行的「来源」展示值（存储三态 + 平台目录 + 预留的内置键）。 */
export type KeymapSourceLabel = KeymapRowSource | 'platform'

/** 布好的行视图：行 + 键帽 + 来源 + 状态。 */
export interface KeymapRowView {
  /** 注册表解析出的行。 */
  readonly row: KeymapRow
  /** 键帽文案；未绑定时为空串。 */
  readonly keycap: string
  /** 来源展示值（默认 / 自定义 / 已屏蔽 / 未配置 / 平台 / 预留内置）。 */
  readonly source: KeymapSourceLabel
  /** 状态徽标。 */
  readonly status: KeymapStatusView
}

/** 状态徽标详情。 */
export interface KeymapStatusView {
  /** 四选一。 */
  readonly status: KeymapRowStatus
  /** 平台报的问题（`reserved` 等）；正常时为 null。 */
  readonly issue: string | null
  /** 与平台命令冲突时，那些命令的 id。 */
  readonly conflicts: readonly string[]
}

/** 一个分组。 */
export interface KeymapGroupView {
  /** 分组 id。 */
  readonly group: KeymapGroup
  /** 分组标题的 locale 键。 */
  readonly labelKey: FilesLocaleKey
  /** 稳定顺序（命令表顺序）。 */
  readonly rows: readonly KeymapRowView[]
}

/** 分组展示顺序（与命令表的域顺序一致）。 */
export const KEYMAP_GROUP_ORDER: readonly KeymapGroup[] = ['editing', 'navigation', 'search', 'run', 'workbench']

/** 分组标题的 locale 键。 */
export const KEYMAP_GROUP_LABEL_KEYS: Readonly<Record<KeymapGroup, FilesLocaleKey>> = {
  editing: 'keymap.group.editing',
  navigation: 'keymap.group.navigation',
  search: 'keymap.group.search',
  run: 'keymap.group.run',
  workbench: 'keymap.group.workbench',
}

/** 状态文案的 locale 键。 */
export const KEYMAP_STATUS_LABEL_KEYS: Readonly<Record<KeymapRowStatus, FilesLocaleKey>> = {
  normal: 'keymap.status.normal',
  conflict: 'keymap.status.conflict',
  reserved: 'keymap.status.reserved',
  platform: 'keymap.status.platform',
}

/** 来源文案的 locale 键（含平台目录 / 预留内置两种非存储来源）。 */
export const KEYMAP_SOURCE_LABEL_KEYS: Readonly<Record<KeymapSourceLabel, FilesLocaleKey>> = {
  default: 'keymap.source.default',
  override: 'keymap.source.override',
  blocked: 'keymap.source.blocked',
  unbound: 'keymap.source.unbound',
  platform: 'keymap.source.platform',
  builtin: 'keymap.source.builtin',
}

/** 修饰键的符号写法（macOS 键帽）。 */
const MODIFIER_SYMBOLS: Readonly<Record<string, 'control' | 'alt' | 'shift' | 'meta'>> = {
  '⌃': 'control',
  '⌥': 'alt',
  '⇧': 'shift',
  '⌘': 'meta',
}

/** 修饰键的单词写法（大小写已归一）。 */
const MODIFIER_WORDS: Readonly<Record<string, 'control' | 'alt' | 'shift' | 'meta'>> = {
  ctrl: 'control',
  control: 'control',
  ctl: 'control',
  alt: 'alt',
  option: 'alt',
  opt: 'alt',
  shift: 'shift',
  cmd: 'meta',
  command: 'meta',
  meta: 'meta',
  super: 'meta',
  win: 'meta',
}

/** 物理键的别名（用户可能写方向名而不是键帽符号）。 */
const CODE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  ArrowUp: ['up', '↑'],
  ArrowDown: ['down', '↓'],
  ArrowLeft: ['left', '←'],
  ArrowRight: ['right', '→'],
  Escape: ['escape', 'esc'],
  Enter: ['enter', 'return'],
  Space: ['space'],
  Delete: ['delete', 'del'],
  Backspace: ['backspace'],
  Tab: ['tab'],
}

/** 把查询 / 文案归一：小写 + 去掉所有空白（空格容错的来源）。 */
export function normalizeSearchText(text: string): string {
  return text.toLowerCase().replace(/\s+/gu, '')
}

/**
 * 把一个查询切成键组合词元。
 *
 * @param query - 用户输入。
 * @returns 修饰键 + 物理键词元；**只写修饰键**或不像键组合时 undefined。
 */
export function parseKeyQuery(
  query: string,
): { readonly modifiers: readonly ('control' | 'alt' | 'shift' | 'meta')[]; readonly codes: readonly string[] } | undefined {
  const text = query.trim()
  if (text.length === 0) return undefined
  const modifiers = new Set<'control' | 'alt' | 'shift' | 'meta'>()
  let rest = ''
  for (const char of text) {
    const symbol = MODIFIER_SYMBOLS[char]
    if (symbol === undefined) rest += char
    else modifiers.add(symbol)
  }
  const codes: string[] = []
  for (const raw of rest.split(/[\s+]+/u)) {
    if (raw.length === 0) continue
    const word = raw.toLowerCase()
    const modifier = MODIFIER_WORDS[word]
    if (modifier === undefined) codes.push(word)
    else modifiers.add(modifier)
  }
  if (codes.length === 0) return undefined
  return { modifiers: [...modifiers], codes }
}

/**
 * 一个键的所有可搜索写法。
 *
 * @param binding - 解析后的键。
 * @param platform - 设备平台（决定键帽符号：`⌘` / `D` / `↑` …）。
 * @returns 归一小写后的词元集合。
 */
function bindingTokens(binding: KeyBinding, platform: ShortcutPlatform): ReadonlySet<string> {
  const tokens = new Set<string>()
  const code = binding.code
  tokens.add(code.toLowerCase())
  tokens.add(code.replace(/^(?:Key|Digit)/u, '').toLowerCase())
  const bare = formatKeybinding({ code, modifiers: [] }, platform)
  if (bare.length > 0) tokens.add(bare.toLowerCase())
  for (const alias of CODE_ALIASES[code] ?? []) tokens.add(alias)
  return tokens
}

/**
 * 查询是否命中这一行的键组合。
 *
 * 规则：查询里的修饰键必须是该键修饰键的**子集**（允许只写一部分，
 * 例如 `Ctrl+B` 能命中 `Ctrl+Shift+B`）；物理键词元必须全部命中。
 *
 * @param parsed - 解析后的查询。
 * @param binding - 行当前的键。
 * @param platform - 设备平台。
 * @returns 命中时为 true。
 */
export function matchesParsedKeyQuery(
  parsed: NonNullable<ReturnType<typeof parseKeyQuery>>,
  binding: KeyBinding,
  platform: ShortcutPlatform,
): boolean {
  const modifiers = new Set(binding.modifiers)
  for (const modifier of parsed.modifiers) {
    if (!modifiers.has(modifier)) return false
  }
  const tokens = bindingTokens(binding, platform)
  return parsed.codes.every((code) => tokens.has(code))
}

/**
 * 这一行是否命中查询（动作名 / 别名 / 命令 id / 当前键组合）。
 *
 * @param row - 注册表解析出的行。
 * @param query - 用户输入；空串视为全命中。
 * @param platform - 设备平台。
 * @returns 命中时为 true。
 */
export function rowMatchesQuery(row: KeymapRow, query: string, platform: ShortcutPlatform): boolean {
  const needle = normalizeSearchText(query)
  if (needle.length === 0) return true
  const texts = [t(row.command.labelKey), ...row.command.aliases, row.command.id]
  for (const text of texts) {
    if (normalizeSearchText(text).includes(needle)) return true
  }
  if (row.binding === null) return false
  const parsed = parseKeyQuery(query)
  if (parsed === undefined) return false
  return matchesParsedKeyQuery(parsed, row.binding, platform)
}

/**
 * 派生一行的状态徽标（四种状态各有可达路径）。
 *
 * ## 为什么「编辑器命令与平台撞键」显示「编辑器外归平台」而不是「冲突」
 *
 * 规格（spec「设置页」）要求四态：正常 / 与平台命令冲突 / 浏览器保留 /
 * 编辑器外归平台；user story 22 的典型例子就是 `Ctrl+B`：编辑器内是「转到声明」
 * 归我们，编辑器外平台的 `Mod+B`（切换侧栏）照旧 —— 对用户来说这不是"坏了"，
 * 而是"编辑器外归平台"。真正的**冲突**只发生在**平台命令之间**（平台目录里两条
 * 应用命令抢同一组合，此时编辑器内也轮不到任何一条）。
 *
 * 优先级：`issue`（浏览器/系统保留，谁也按不出来）> 冲突归属 > 平台命令 > 正常。
 *
 * @param row - 注册表解析出的行。
 * @param described - 平台候选校验结果；没有平台服务时为 undefined。
 * @returns 状态详情。
 */
export function deriveRowStatus(row: KeymapRow, described: PlatformBindingDescription | undefined): KeymapStatusView {
  if (described !== undefined) {
    if (described.issue !== null) return { status: 'reserved', issue: described.issue, conflicts: [] }
    if (described.conflicts.length > 0) {
      // 平台命令之间抢键 = 冲突；编辑器命令撞平台键 = 编辑器内我们赢、编辑器外归平台。
      return {
        status: row.command.owner === 'platform' ? 'conflict' : 'platform',
        issue: described.issue,
        conflicts: [...described.conflicts],
      }
    }
  }
  if (row.command.owner === 'platform') return { status: 'platform', issue: null, conflicts: [] }
  return { status: 'normal', issue: null, conflicts: [] }
}

/**
 * 一行 → 视图。
 *
 * @param row - 注册表解析出的行。
 * @param platform - 设备平台。
 * @param describe - 平台候选校验；省略时只按命令归属判状态。
 * @returns 行视图。
 */
export function projectRow(
  row: KeymapRow,
  platform: ShortcutPlatform,
  describe: DescribeBinding | undefined,
): KeymapRowView {
  const keycap = row.binding === null ? '' : formatKeybinding(row.binding, platform)
  const described = describe === undefined || row.binding === null ? undefined : describe(row.binding)
  return { row, keycap, source: rowSource(row), status: deriveRowStatus(row, described) }
}

/**
 * 行 → 分组视图：固定分组顺序、组内保持命令表顺序。
 *
 * @param rows - 注册表解析出的行。
 * @param platform - 设备平台。
 * @param describe - 平台候选校验；省略时降级。
 * @returns 非空分组（空分组不渲染）。
 */
export function projectKeymapGroups(
  rows: readonly KeymapRow[],
  platform: ShortcutPlatform,
  describe: DescribeBinding | undefined,
): readonly KeymapGroupView[] {
  const buckets = new Map<KeymapGroup, KeymapRowView[]>()
  for (const row of rows) {
    const view = projectRow(row, platform, describe)
    const bucket = buckets.get(row.command.group)
    if (bucket === undefined) buckets.set(row.command.group, [view])
    else bucket.push(view)
  }
  const ordered: KeymapGroupView[] = []
  const known = new Set<KeymapGroup>(KEYMAP_GROUP_ORDER)
  for (const group of KEYMAP_GROUP_ORDER) {
    const bucket = buckets.get(group)
    if (bucket !== undefined) ordered.push({ group, labelKey: KEYMAP_GROUP_LABEL_KEYS[group], rows: bucket })
  }
  // 防御：以后加了分组但忘了进 KEYMAP_GROUP_ORDER 时，把它排在最后而不是丢掉。
  for (const [group, bucket] of buckets) {
    if (!known.has(group)) {
      ordered.push({ group, labelKey: KEYMAP_GROUP_LABEL_KEYS[group] ?? 'keymap.group.editing', rows: bucket })
    }
  }
  return ordered
}

/**
 * 按查询过滤分组视图（空分组去掉）。
 *
 * @param groups - 已投影的分组。
 * @param query - 用户输入。
 * @param platform - 设备平台。
 * @returns 过滤后的分组。
 */
export function filterKeymapGroups(
  groups: readonly KeymapGroupView[],
  query: string,
  platform: ShortcutPlatform,
): readonly KeymapGroupView[] {
  const needle = normalizeSearchText(query)
  if (needle.length === 0) return groups
  const filtered: KeymapGroupView[] = []
  for (const group of groups) {
    const rows = group.rows.filter((view) => rowMatchesQuery(view.row, query, platform))
    if (rows.length > 0) filtered.push({ ...group, rows })
  }
  return filtered
}

/**
 * 一行的来源展示值。
 *
 * 平台命令（`owner = 'platform'`）的键来自平台目录，来源统一显示「平台」；
 * 其余按 patch 三态映射（`builtin` 是类型级预留，当前链路不会产生）。
 *
 * @param row - 注册表解析出的行。
 * @returns 来源展示值。
 */
export function rowSource(row: KeymapRow): KeymapSourceLabel {
  if (row.source === 'override') return 'override'
  if (row.source === 'blocked') return 'blocked'
  if (row.command.owner === 'platform') return 'platform'
  if (row.source === 'unbound') return 'unbound'
  if (row.source === 'builtin') return 'builtin'
  return 'default'
}

/**
 * 一行的「来源」文案键。
 *
 * @param row - 注册表解析出的行。
 * @returns locale 键。
 */
export function rowSourceKey(row: KeymapRow): FilesLocaleKey {
  return KEYMAP_SOURCE_LABEL_KEYS[rowSource(row)]
}

/**
 * 平台快捷键服务 → 候选校验函数；没有服务时为 undefined（降级）。
 *
 * `describeBinding` 对平台不支持的物理键**会抛错**（见平台类型注释），所以这里
 * 逐次兜住：一行校验失败不该让整页渲染失败。
 *
 * @param shortcuts - 平台服务面；省略 / 版本不兼容时为 undefined。
 * @returns 校验函数。
 */
export function describeWithShortcuts(shortcuts: KeymapShortcutsFace | undefined): DescribeBinding | undefined {
  if (shortcuts === undefined) return undefined
  return (binding) => {
    try {
      return shortcuts.describeBinding(binding)
    } catch {
      return undefined
    }
  }
}

/**
 * 判断存储里的原始 JSON 是不是一份结构合法的 patch。
 *
 * 和 `decodeKeymapPatch` 的差别：这里只判「整体结构」，不逐条校验绑定值 ——
 * 个别非法绑定会被解码链路丢弃（那是容错，不是损坏），而顶层结构不对才是"读坏了"。
 *
 * @param raw - 存储里的字符串。
 * @returns 合法时为 true。
 */
export function isKeymapPatchDocument(raw: string): boolean {
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
    const record = value as { schemaVersion?: unknown; template?: unknown; bindings?: unknown }
    if (record.schemaVersion !== 1) return false
    if (typeof record.template !== 'string' || record.template.length === 0) return false
    const bindings = record.bindings
    return typeof bindings === 'object' && bindings !== null && !Array.isArray(bindings)
  } catch {
    return false
  }
}

/**
 * 只读探测本地存储状态（不写、不改）。
 *
 * `localStorage` 在隐私模式 / 被策略禁用时**连读都会抛**，所以必须包起来；
 * 读到了字符串再判一次结构，把"存储能读、但内容被写坏了"单独报出来（04 的
 * 可读降级：页面照常显示默认键，并说明下次保存会覆盖坏数据）。
 *
 * @returns 状态。
 */
export function probeKeymapStorage(): KeymapStorageStatus {
  try {
    if (typeof localStorage === 'undefined' || localStorage === null) return 'unavailable'
    const raw = localStorage.getItem(KEYMAP_STORAGE_KEY)
    if (raw === null) return 'available'
    return isKeymapPatchDocument(raw) ? 'available' : 'corrupt'
  } catch {
    return 'unavailable'
  }
}
