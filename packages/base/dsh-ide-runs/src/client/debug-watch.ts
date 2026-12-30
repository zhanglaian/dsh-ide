/**
 * 调试「监视」（Watch）表达式：列表持久化 + 按当前活动帧自动求值。
 *
 * ## 为什么单独一个模块
 *
 * 变量面板（`debug-view/variables-view.tsx`）只是一次性求值输入；Watch 是
 * **跨刷新保留**的调试状态：用户添加的表达式落在 localStorage，刷新页面后
 * 恢复；每次停在断点 / 单步 / 选栈帧时自动按当前帧重新求值。状态不能只放在
 * React 组件里（组件随面板关闭 / 页签切换卸载），所以它是一个模块级 store。
 *
 * ## localStorage 约定（Watch key / 格式）
 *
 * - key：`dsh-ide-runs:debug-watch:v1:<sessionId>`（每个工作区会话一份）；
 * - value：`{"v":1,"items":[{"id":"w_xxx","expression":"count"}]}`；
 * - 损坏数据容错：非 JSON / 形状不对 / 空表达式 / 重复表达式都逐项丢弃，
 *   读取失败或 localStorage 不可用（SSR / 隐私模式 / 配额满）时退回内存态，
 *   绝不因为 Watch 存储问题打断调试。
 *
 * ## 自动求值
 *
 * `debug-store` 每次收到新快照（宿主事件流 / 选帧 / 线程切换的返回值）都会调
 * {@link syncDebugWatches}：
 * - `phase === 'paused'`：所有 Watch 进入 `evaluating`，并行向宿主求值；结果
 *   回来时用一个逐会话的 generation 丢弃过期结果（继续 / 再暂停 / 选帧都会
 *   让旧请求作废）；
 * - 非暂停：清空值并标 `inactive`（界面显示「未暂停」等明确文案）。
 *
 * 求值走宿主的 `debugEvaluate`（与变量面板同一条链路、同一个当前帧）。
 */
import { useSyncExternalStore } from 'react'
import type { DebugState } from '../contract.js'
import { runsClient } from './remote.js'

/** localStorage key 前缀（后面接 sessionId）。 */
export const DEBUG_WATCH_STORAGE_PREFIX = 'dsh-ide-runs:debug-watch:v1:'
/** 持久化格式版本。 */
export const DEBUG_WATCH_STORAGE_VERSION = 1
/** 每个会话最多保留的 Watch 数。 */
export const MAX_DEBUG_WATCHES = 50

/** 一条 Watch 的求值状态。`inactive` = 当前没暂停（没有可求值的活动帧）。 */
export type DebugWatchStatus = 'inactive' | 'evaluating' | 'ok' | 'error'

/** 一条 Watch（持久化字段 + 最近一次求值状态）。 */
export interface DebugWatch {
  readonly id: string
  readonly expression: string
  readonly status: DebugWatchStatus
  readonly value?: string
  readonly type?: string
  readonly error?: string
}

/** 落盘的一条 Watch（只存 id + 表达式，不存值）。 */
export interface StoredDebugWatch {
  readonly id: string
  readonly expression: string
}

const watches = new Map<string, readonly DebugWatch[]>()
const loaded = new Set<string>()
const listeners = new Map<string, Set<() => void>>()
const generations = new Map<string, number>()
/** 最近一次收到的调试快照：暂停中新增 / 编辑 Watch 时据此立即求值。 */
const lastStates = new Map<string, DebugState>()
const EMPTY: readonly DebugWatch[] = Object.freeze([])
let idCounter = 0

/** Watch 的 localStorage key。 */
export function debugWatchStorageKey(sessionId: string): string {
  return `${DEBUG_WATCH_STORAGE_PREFIX}${sessionId}`
}

/** 生成一个稳定的 Watch id（刷新后保持同一条的编辑 / 删除目标）。 */
function newWatchId(): string {
  idCounter += 1
  return `w_${Date.now().toString(36)}_${idCounter.toString(36)}`
}

/** localStorage（SSR / 不可用时 undefined；访问本身也可能抛）。 */
function storageOf(): Storage | undefined {
  try {
    const candidate = (globalThis as { localStorage?: Storage }).localStorage
    return candidate === undefined ? undefined : candidate
  } catch {
    return undefined
  }
}

/**
 * 解析持久化负载（逐项容错）。
 *
 * @param raw - localStorage 里的原始字符串。
 * @returns 有效的 Watch 定义（已去重、已截断到上限）；损坏时返回空数组。
 */
export function parseStoredDebugWatches(raw: string | null | undefined): readonly StoredDebugWatch[] {
  if (typeof raw !== 'string' || raw.trim() === '') return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (typeof parsed !== 'object' || parsed === null) return []
  const container = parsed as { v?: unknown; items?: unknown }
  const list: unknown[] = Array.isArray(container.items)
    ? container.items
    : Array.isArray(parsed)
      ? (parsed as unknown[])
      : []
  const result: StoredDebugWatch[] = []
  const ids = new Set<string>()
  const expressions = new Set<string>()
  for (const entry of list) {
    if (result.length >= MAX_DEBUG_WATCHES) break
    let id: string | undefined
    let expression: string | undefined
    if (typeof entry === 'string') {
      expression = entry
    } else if (typeof entry === 'object' && entry !== null) {
      const record = entry as { id?: unknown; expression?: unknown }
      id = typeof record.id === 'string' && record.id.trim() !== '' ? record.id : undefined
      expression = typeof record.expression === 'string' ? record.expression : undefined
    }
    const text = expression?.trim() ?? ''
    if (text === '') continue
    if (expressions.has(text)) continue
    let stableId = id !== undefined && !ids.has(id) ? id : newWatchId()
    while (ids.has(stableId)) stableId = newWatchId()
    ids.add(stableId)
    expressions.add(text)
    result.push({ id: stableId, expression: text })
  }
  return result
}

/** 读 localStorage（任何失败都当作没有保存过）。 */
function readStored(sessionId: string): readonly StoredDebugWatch[] {
  const storage = storageOf()
  if (storage === undefined) return []
  try {
    return parseStoredDebugWatches(storage.getItem(debugWatchStorageKey(sessionId)))
  } catch {
    return []
  }
}

/** 写 localStorage（只写 id + expression；写失败忽略，保留内存态）。 */
function persist(sessionId: string, list: readonly DebugWatch[]): void {
  const storage = storageOf()
  if (storage === undefined) return
  try {
    const items: StoredDebugWatch[] = list.map((item) => ({ id: item.id, expression: item.expression }))
    storage.setItem(
      debugWatchStorageKey(sessionId),
      JSON.stringify({ v: DEBUG_WATCH_STORAGE_VERSION, items }),
    )
  } catch {
    // 配额满 / 隐私模式：仍保留内存里的 Watch，不打断调试。
  }
}

/** 懒加载：第一次访问时从 localStorage 恢复（之后以内存为准，避免覆盖未保存的求值态）。 */
function ensureLoaded(sessionId: string): readonly DebugWatch[] {
  const cached = watches.get(sessionId)
  if (cached !== undefined && loaded.has(sessionId)) return cached
  loaded.add(sessionId)
  const restored: DebugWatch[] = readStored(sessionId).map((item) => ({
    id: item.id,
    expression: item.expression,
    status: 'inactive',
  }))
  const next: readonly DebugWatch[] = restored.length === 0 ? EMPTY : restored
  watches.set(sessionId, next)
  return next
}

function notify(sessionId: string): void {
  for (const listener of [...(listeners.get(sessionId) ?? [])]) listener()
}

/** 替换整个列表（不触发持久化：用于求值状态更新）。 */
function replaceItems(sessionId: string, next: readonly DebugWatch[]): void {
  watches.set(sessionId, next.length === 0 ? EMPTY : next)
  notify(sessionId)
}

/** 订阅某个会话的 Watch 列表变化。 */
export function subscribeDebugWatches(sessionId: string, listener: () => void): () => void {
  let set = listeners.get(sessionId)
  if (set === undefined) {
    set = new Set()
    listeners.set(sessionId, set)
  }
  set.add(listener)
  return () => {
    set.delete(listener)
  }
}

/** 当前 Watch 列表（带最近一次求值结果；引用稳定）。 */
export function debugWatchesOf(sessionId: string): readonly DebugWatch[] {
  return ensureLoaded(sessionId)
}

/**
 * 添加一条 Watch。
 *
 * @param sessionId - 会话 id。
 * @param expression - 表达式（去首尾空白；空表达式忽略）。
 * @returns 新增 / 已存在的条目；空表达式或到上限时 undefined。
 */
export function addDebugWatch(sessionId: string, expression: string): DebugWatch | undefined {
  const text = expression.trim()
  if (text === '') return undefined
  const current = ensureLoaded(sessionId)
  const existing = current.find((item) => item.expression === text)
  if (existing !== undefined) return existing
  if (current.length >= MAX_DEBUG_WATCHES) return undefined
  let id = newWatchId()
  while (current.some((item) => item.id === id)) id = newWatchId()
  const item: DebugWatch = { id, expression: text, status: 'inactive' }
  const next = [...current, item]
  watches.set(sessionId, next)
  persist(sessionId, next)
  notify(sessionId)
  refreshIfPaused(sessionId)
  return item
}

/**
 * 编辑一条 Watch 的表达式（表达式冲突 / 空白时保持不变）。
 * @returns 更新后的条目；找不到 / 无效时 undefined。
 */
export function updateDebugWatch(sessionId: string, id: string, expression: string): DebugWatch | undefined {
  const text = expression.trim()
  if (text === '') return undefined
  const current = ensureLoaded(sessionId)
  const target = current.find((item) => item.id === id)
  if (target === undefined) return undefined
  const duplicate = current.find((item) => item.id !== id && item.expression === text)
  if (duplicate !== undefined) return duplicate
  if (target.expression === text) return target
  const updated: DebugWatch = { id, expression: text, status: 'inactive' }
  const next = current.map((item) => (item.id === id ? updated : item))
  watches.set(sessionId, next)
  persist(sessionId, next)
  notify(sessionId)
  refreshIfPaused(sessionId)
  return updated
}

/**
 * 删除一条 Watch（持久化同步更新）。
 * @returns 是否删除了条目。
 */
export function removeDebugWatch(sessionId: string, id: string): boolean {
  const current = ensureLoaded(sessionId)
  if (!current.some((item) => item.id === id)) return false
  const next = current.filter((item) => item.id !== id)
  watches.set(sessionId, next.length === 0 ? EMPTY : next)
  persist(sessionId, next)
  notify(sessionId)
  return true
}

/** 清掉求值态（值 / 类型 / 错误），只保留 id + expression + 新状态。 */
function stripped(item: DebugWatch, status: DebugWatchStatus): DebugWatch {
  return { id: item.id, expression: item.expression, status }
}

/** 暂停中新增 / 修改 Watch：立即按最近一次快照的当前帧求值（不用等下一次暂停）。 */
function refreshIfPaused(sessionId: string): void {
  const state = lastStates.get(sessionId)
  if (state !== undefined && state.phase === 'paused') syncDebugWatches(sessionId, state)
}

/** 按 id 更新一条求值结果（条目已被删除 / 编辑过则丢弃）。 */
function settle(
  sessionId: string,
  generation: number,
  id: string,
  expression: string,
  result: { readonly status: 'ok'; readonly value: string; readonly type?: string } | { readonly status: 'error'; readonly error: string },
): void {
  if (generations.get(sessionId) !== generation) return
  const current = ensureLoaded(sessionId)
  const target = current.find((item) => item.id === id)
  if (target === undefined || target.expression !== expression) return
  const next = current.map((item) =>
    item.id === id
      ? result.status === 'ok'
        ? {
            id: item.id,
            expression: item.expression,
            status: 'ok' as const,
            value: result.value,
            ...(result.type === undefined || result.type === '' ? {} : { type: result.type }),
          }
        : { id: item.id, expression: item.expression, status: 'error' as const, error: result.error }
      : item,
  )
  replaceItems(sessionId, next)
}

/**
 * 宿主调试状态变化时由 `debug-store` 调用：暂停 → 按当前帧求值；否则标为未暂停。
 *
 * @param sessionId - 会话 id。
 * @param state - 最新调试快照。
 */
export function syncDebugWatches(sessionId: string, state: DebugState): void {
  lastStates.set(sessionId, state)
  // 任何一次状态推进都让在飞的旧求值结果作废（继续 / 再暂停 / 选帧 / 选线程）。
  const generation = (generations.get(sessionId) ?? 0) + 1
  generations.set(sessionId, generation)
  const current = ensureLoaded(sessionId)
  if (current.length === 0) return
  if (state.phase !== 'paused') {
    if (current.some((item) => item.status !== 'inactive' || item.value !== undefined || item.error !== undefined)) {
      replaceItems(sessionId, current.map((item) => stripped(item, 'inactive')))
    }
    return
  }
  replaceItems(sessionId, current.map((item) => stripped(item, 'evaluating')))
  const face = runsClient()
  if (face === undefined) {
    const error = 'devtools host is not connected'
    for (const item of current) settle(sessionId, generation, item.id, item.expression, { status: 'error', error })
    return
  }
  for (const item of current) {
    const { id, expression } = item
    void face.runs.debugEvaluate(sessionId, expression).then(
      (result) => {
        if (!result.ok) {
          settle(sessionId, generation, id, expression, {
            status: 'error',
            error: result.error?.message ?? 'evaluation failed',
          })
          return
        }
        if (result.value === undefined) {
          settle(sessionId, generation, id, expression, { status: 'error', error: 'evaluation returned no value' })
          return
        }
        settle(sessionId, generation, id, expression, {
          status: 'ok',
          value: result.value.value,
          ...(result.value.type === '' ? {} : { type: result.value.type }),
        })
      },
      (cause: unknown) => {
        settle(sessionId, generation, id, expression, {
          status: 'error',
          error: cause instanceof Error ? cause.message : String(cause),
        })
      },
    )
  }
}

/** React 绑定：订阅 Watch 列表 + 求值状态。 */
export function useDebugWatches(sessionId: string): readonly DebugWatch[] {
  return useSyncExternalStore(
    (listener) => subscribeDebugWatches(sessionId, listener),
    () => debugWatchesOf(sessionId),
    () => debugWatchesOf(sessionId),
  )
}

/**
 * 测试接缝：清掉内存态（可选只清一个会话）。清完再访问会重新从 localStorage
 * 恢复，用来模拟整页刷新。
 */
export function resetDebugWatchesForTest(sessionId?: string): void {
  const ids =
    sessionId === undefined
      ? new Set<string>([...watches.keys(), ...loaded, ...generations.keys(), ...listeners.keys()])
      : new Set<string>([sessionId])
  for (const id of ids) {
    watches.delete(id)
    loaded.delete(id)
    generations.delete(id)
    listeners.delete(id)
    lastStates.delete(id)
  }
  idCounter = 0
}
