/**
 * 「键盘映射」页的**可编辑能力**（票 04）：录制候选、覆盖、屏蔽、恢复与存储写入。
 *
 * ## 为什么全在这里做，而不扩注册表
 *
 * 01 的注册表已经提供了 `patch()` / `setPatch()` / `rows()` / `setBinding()` 这些
 * 缝；本票需要的只是「写存储并即时生效」这一个组合动作。把它放在设置页的纯函数
 * 层，可以脱离 DOM 断言（重复的编辑 → 存储内容 → 下一次按键生效），也避免动
 * 正在被别的票并行修改的 `registry.ts`。
 *
 * **即时生效**靠的是注册表本身的设计：分派器每次按键读 `model()`，`setPatch()`
 * 之后下一键就是新键 —— 不重建 `EditorView`、不刷新页面。
 *
 * ## 保存失败也要在当前会话生效
 *
 * `localStorage` 写失败（隐私模式 / 配额满）时仍把新 patch 装进注册表（`persist:
 * false`），只是告诉调用方「没持久化」。用户这一次改键马上能用，关掉页面才丢；
 * 页面把这句话原样显示出来，而不是假装保存成功。
 *
 * ## 录制候选的过滤顺序
 *
 * 输入法组合态 → AltGraph → 物理修饰键 → 物理键合法性与重复键。顺序有意义：
 * 先排除"这次按键不属于快捷键"的情况，再判断"这个键能不能当快捷键"。
 */
import {
  bindingFromGesture,
  clearKeymapPatch,
  formatKeybinding,
  gestureFromEvent,
  saveKeymapPatch,
  withKeymapBinding,
} from '../index.js'
import type {
  KeyBinding,
  KeyEventLike,
  KeymapPatch,
  KeymapRegistry,
  KeymapStorage,
  ResolvedBinding,
  ShortcutPlatform,
} from '../index.js'
import type { DescribeBinding } from './model.js'

/** 一次改动的持久化结果。 */
export interface KeymapChangeResult {
  /** 真的写进 `localStorage` 时为 true；false = 只在本会话生效。 */
  readonly saved: boolean
}

/**
 * 改一条命令的键（覆盖 / 屏蔽 / 恢复默认）并**立刻**装进注册表。
 *
 * @param registry - 当前注册表（与编辑器分派器同一个）。
 * @param id - 命令 id。
 * @param binding - 覆盖键；null = 屏蔽；undefined = 恢复默认。
 * @param storage - 存储面；省略时用全局 `localStorage`（测试注入假存储用）。
 * @returns 持久化结果。
 */
export function applyKeymapBinding(
  registry: KeymapRegistry,
  id: string,
  binding: KeyBinding | null | undefined,
  storage?: KeymapStorage | undefined,
): KeymapChangeResult {
  const next = withKeymapBinding(registry.patch(), id, binding)
  const saved = saveKeymapPatch(next, storage)
  registry.setPatch(next, { persist: false })
  return { saved }
}

/**
 * 全部恢复默认：清掉**已知命令**的覆盖与屏蔽。
 *
 * 未知命令 id 原样保留（01 的存储约定：用户装过旧版本 / 临时卸过插件时不能丢配置），
 * 所以这里按命令表过滤，而不是无脑清空整个 `bindings`。
 *
 * @param registry - 当前注册表。
 * @param storage - 存储面；省略时用全局 `localStorage`。
 * @returns 持久化结果。
 */
export function resetAllKeymapBindings(registry: KeymapRegistry, storage?: KeymapStorage | undefined): KeymapChangeResult {
  const current = registry.patch()
  const known = new Set(registry.model().commands.map((command) => command.id))
  const bindings: Record<string, KeyBinding | null> = {}
  for (const [id, binding] of Object.entries(current.bindings)) {
    if (!known.has(id)) bindings[id] = binding
  }
  const next: KeymapPatch = { ...current, bindings }
  const saved = Object.keys(bindings).length === 0 ? clearKeymapPatch(storage) : saveKeymapPatch(next, storage)
  registry.setPatch(next, { persist: false })
  return { saved }
}

/**
 * 当前 patch 里有多少条**已知命令**被改过（覆盖或屏蔽）。
 *
 * @param patch - 当前 patch。
 * @param commands - 命令表。
 * @returns 条数。
 */
export function countKeymapOverrides(patch: KeymapPatch, commands: readonly { readonly id: string }[]): number {
  const known = new Set(commands.map((command) => command.id))
  let count = 0
  for (const id of Object.keys(patch.bindings)) if (known.has(id)) count += 1
  return count
}

/** 录制的拒绝原因（都对应一句可读提示）。 */
export type CaptureRejection = 'alt-graph' | 'ime' | 'modifier-only' | 'invalid-key'

/** 一次按键的录制结果。 */
export type CaptureResult =
  | {
      readonly kind: 'binding'
      readonly binding: ResolvedBinding
      /** 键帽文案（`Ctrl+Shift+B` / `⌘⇧B`）。 */
      readonly keycap: string
    }
  | { readonly kind: 'rejected'; readonly reason: CaptureRejection }
  /** 与改键无关的按键（例如长按重复、单纯按修饰键之外的空事件）：静默忽略。 */
  | { readonly kind: 'ignore' }

/** 物理修饰键的 `event.code`（单独按下时不能当快捷键）。 */
const MODIFIER_KEY_PATTERN = /^(?:Shift|Control|Alt|Meta|OS|AltGraph|CapsLock|Fn)(?:Left|Right)?$/u

/** 录制时能拿到的最小事件面（`KeyboardEvent` 结构兼容）。 */
export interface RecordingEventLike extends KeyEventLike {
  /** 长按重复：不能把按住不放录取成一次新组合。 */
  readonly repeat?: boolean | undefined
}

/**
 * 把一次按键录成候选键位（或给出可读的拒绝原因）。
 *
 * @param event - 键盘事件（或形状相同的桩）。
 * @param platform - 设备平台（决定是否允许该组合 / 键帽文案）。
 * @returns 录制结果。
 */
export function captureKeyboardEvent(event: RecordingEventLike, platform: ShortcutPlatform): CaptureResult {
  if (event.repeat === true) return { kind: 'ignore' }
  if (event.isComposing === true) return { kind: 'rejected', reason: 'ime' }
  if (typeof event.getModifierState === 'function' && event.getModifierState('AltGraph')) {
    return { kind: 'rejected', reason: 'alt-graph' }
  }
  const code = event.code
  if (typeof code !== 'string' || code.length === 0) return { kind: 'ignore' }
  if (MODIFIER_KEY_PATTERN.test(code)) return { kind: 'rejected', reason: 'modifier-only' }
  const gesture = gestureFromEvent(event)
  if (gesture === undefined) return { kind: 'rejected', reason: 'invalid-key' }
  const binding = bindingFromGesture(gesture)
  if (binding === undefined) return { kind: 'rejected', reason: 'invalid-key' }
  return { kind: 'binding', binding, keycap: formatKeybinding(binding, platform) }
}

/** 候选组合的冲突状态（只提示，不阻止保存）。 */
export interface CandidateStatus {
  /** `normal` / `conflict`（与平台命令冲突）/ `reserved`（浏览器 / 系统保留）。 */
  readonly status: 'normal' | 'conflict' | 'reserved'
  /** 冲突的平台命令 id。 */
  readonly conflicts: readonly string[]
  /** 平台报的具体问题（`reserved` 等）。 */
  readonly issue: string | null
}

/**
 * 校验一个候选组合（录制预览用）。
 *
 * 平台服务缺席 / 抛错时按正常处理 —— 只提示，不阻塞保存。
 *
 * @param describe - 平台候选校验；省略时没有提示。
 * @param binding - 候选键。
 * @returns 冲突状态。
 */
export function candidateStatus(describe: DescribeBinding | undefined, binding: KeyBinding): CandidateStatus {
  if (describe === undefined) return { status: 'normal', conflicts: [], issue: null }
  const described = describe(binding)
  if (described === undefined) return { status: 'normal', conflicts: [], issue: null }
  if (described.conflicts.length > 0) {
    return { status: 'conflict', conflicts: [...described.conflicts], issue: described.issue }
  }
  if (described.issue !== null) return { status: 'reserved', conflicts: [], issue: described.issue }
  return { status: 'normal', conflicts: [], issue: null }
}
