/**
 * 会话级**诊断 store**（Language Platform v2 诊断的唯一数据源）。
 *
 * Problems 面板与 CodeMirror 内联标注读同一份快照。W7 起旧 runs `devtoolsEditor`
 * 的 `diagnostics()` 轮询已移除：诊断只由 `v2-diagnostics.ts` 经
 * `POST /devtools-languages/feature`（`diagnostics` feature，aggregate）拉取，
 * 归一后按「会话 + 文件路径」写入这里。
 *
 * - 写入是**按文件替换**：成功空数组清空该文件；失败由调用方保留上一份，不写；
 * - 内容没变不通知订阅者（避免无谓重渲染）；
 * - 没有订阅者时也保存快照，Problems / 编辑器稍后订阅即可读到。
 *
 * 路径做分隔符与 `./` 前缀归一（诊断路径来自 URIs；Windows 上可能是反斜杠）。
 */
import { useCallback, useSyncExternalStore } from 'react'
import { normalizeDiagnosticPath } from '@zhangzhian/dsh-ide-shared/diagnostics'
import type { EditorLanguageDiagnostic } from './editor-language.js'

/** 一份诊断列表的严重级计数（所有展示面共用同一份聚合）。 */
export interface DiagnosticSeverityCounts {
  readonly error: number
  readonly warning: number
  readonly info: number
  readonly hint: number
  readonly total: number
}

/** 头部用的诊断计数（Problems 面板 / 文件页签错误点都读它）。 */
export interface DiagnosticsSummary extends DiagnosticSeverityCounts {
  /** 是否至少成功取到过一份 v2 诊断快照。 */
  readonly loaded: boolean
}

/**
 * **严重级聚合的唯一实现**（Problems 头部、文件页签错误点都读它）。
 *
 * @param diagnostics - 诊断列表（任意顺序）。
 * @returns 各严重级条数与总数。
 */
export function countDiagnosticSeverities(
  diagnostics: readonly EditorLanguageDiagnostic[],
): DiagnosticSeverityCounts {
  let error = 0
  let warning = 0
  let info = 0
  let hint = 0
  for (const item of diagnostics) {
    if (item.severity === 'error') error += 1
    else if (item.severity === 'warning') warning += 1
    else if (item.severity === 'info') info += 1
    else hint += 1
  }
  return { error, warning, info, hint, total: diagnostics.length }
}

/** 稳定空快照。 */
const EMPTY_DIAGNOSTICS: readonly EditorLanguageDiagnostic[] = Object.freeze([])

/** 稳定空索引。 */
const EMPTY_BY_PATH: ReadonlyMap<string, readonly EditorLanguageDiagnostic[]> = new Map()

/** 稳定空摘要。 */
const EMPTY_SUMMARY: DiagnosticsSummary = Object.freeze({
  error: 0,
  warning: 0,
  info: 0,
  hint: 0,
  total: 0,
  loaded: false,
})

/** 一个会话的诊断状态（可变字段只在 store 内部改；对外全是只读快照）。 */
interface SessionDiagnosticsState {
  readonly sessionId: string
  /** 归一化路径 → 该文件最近一次成功的 v2 诊断（按文件替换）。 */
  byPath: ReadonlyMap<string, readonly EditorLanguageDiagnostic[]>
  /** 平铺快照（Problems / 导航读它）。 */
  all: readonly EditorLanguageDiagnostic[]
  summary: DiagnosticsSummary
  loaded: boolean
  readonly listeners: Set<() => void>
}

/** 模块级会话表。 */
const sessions = new Map<string, SessionDiagnosticsState>()

/** 两条诊断内容是否完全相同（写入去噪）。 */
function sameDiagnostic(left: EditorLanguageDiagnostic, right: EditorLanguageDiagnostic): boolean {
  return (
    left.path === right.path &&
    left.line === right.line &&
    left.character === right.character &&
    left.endLine === right.endLine &&
    left.endCharacter === right.endCharacter &&
    left.severity === right.severity &&
    left.message === right.message &&
    left.source === right.source &&
    left.providerId === right.providerId &&
    left.code === right.code &&
    sameTags(left.tags, right.tags)
  )
}

/** 诊断标签列表是否相同（都缺省也算相同）。 */
function sameTags(
  left: readonly ('unnecessary' | 'deprecated')[] | undefined,
  right: readonly ('unnecessary' | 'deprecated')[] | undefined,
): boolean {
  if (left === right) return true
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  return left.every((tag, index) => tag === right[index])
}

/** 两份诊断快照内容是否相同。 */
function sameDiagnostics(
  left: readonly EditorLanguageDiagnostic[],
  right: readonly EditorLanguageDiagnostic[],
): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined || b === undefined || !sameDiagnostic(a, b)) return false
  }
  return true
}

/** 通知一个会话的订阅者。 */
function notify(state: SessionDiagnosticsState): void {
  for (const listener of [...state.listeners]) {
    try {
      listener()
    } catch {
      // 单个订阅者异常不影响其它订阅者。
    }
  }
}

/** 按归一化路径建索引。 */
function indexByPath(
  all: readonly EditorLanguageDiagnostic[],
): ReadonlyMap<string, readonly EditorLanguageDiagnostic[]> {
  const byPath = new Map<string, EditorLanguageDiagnostic[]>()
  for (const item of all) {
    const key = normalizeDiagnosticPath(item.path)
    const list = byPath.get(key)
    if (list === undefined) byPath.set(key, [item])
    else list.push(item)
  }
  return byPath
}

/** 从 byPath 生成新快照并通知（内容 / loaded 没变不通知）。 */
function recompute(
  state: SessionDiagnosticsState,
  byPath: ReadonlyMap<string, readonly EditorLanguageDiagnostic[]>,
  loaded: boolean,
): void {
  const all: EditorLanguageDiagnostic[] = []
  for (const items of byPath.values()) all.push(...items)
  const nextLoaded = state.loaded || loaded
  if (state.loaded === nextLoaded && sameDiagnostics(state.all, all)) {
    state.byPath = byPath
    return
  }
  state.byPath = byPath
  state.all = all
  state.loaded = nextLoaded
  state.summary = { ...countDiagnosticSeverities(all), loaded: nextLoaded }
  notify(state)
}

/** 取（或创建）一个会话的状态。 */
function ensureSession(sessionId: string): SessionDiagnosticsState {
  const existing = sessions.get(sessionId)
  if (existing !== undefined) return existing
  const state: SessionDiagnosticsState = {
    sessionId,
    byPath: EMPTY_BY_PATH,
    all: EMPTY_DIAGNOSTICS,
    summary: EMPTY_SUMMARY,
    loaded: false,
    listeners: new Set(),
  }
  sessions.set(sessionId, state)
  return state
}

/**
 * 订阅一个会话的诊断变化（没有轮询：快照只由 v2 诊断同步写入）。
 * @param sessionId - 会话 id。
 * @param listener - 快照变化回调。
 * @returns 退订函数。
 */
export function subscribeSessionDiagnostics(sessionId: string, listener: () => void): () => void {
  const state = ensureSession(sessionId)
  state.listeners.add(listener)
  return () => {
    state.listeners.delete(listener)
  }
}

/**
 * 按文件取诊断快照（没有诊断时返回稳定空数组）。
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径（反斜杠 / `./` 前缀会归一）。
 * @returns 该文件的诊断。
 */
export function getFileDiagnostics(
  sessionId: string,
  path: string,
): readonly EditorLanguageDiagnostic[] {
  const state = sessions.get(sessionId)
  if (state === undefined) return EMPTY_DIAGNOSTICS
  return state.byPath.get(normalizeDiagnosticPath(path)) ?? EMPTY_DIAGNOSTICS
}

/**
 * 会话的全部诊断（Problems 分组用）。
 * @param sessionId - 会话 id。
 * @returns 平铺诊断列表。
 */
export function getSessionDiagnostics(sessionId: string): readonly EditorLanguageDiagnostic[] {
  return sessions.get(sessionId)?.all ?? EMPTY_DIAGNOSTICS
}

/**
 * 写入某个路径的 v2 诊断（替换该路径；`[]` 清空该文件）。
 *
 * 内容没变不通知订阅者；没有订阅者时也保存快照。
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径（反斜杠 / `./` 前缀会归一）。
 * @param diagnostics - 归一后的诊断列表。
 */
export function setV2Diagnostics(
  sessionId: string,
  path: string,
  diagnostics: readonly EditorLanguageDiagnostic[],
): void {
  const state = ensureSession(sessionId)
  const key = normalizeDiagnosticPath(path)
  const items = [...diagnostics]
  const existing = state.byPath.get(key)
  if (
    state.loaded &&
    existing !== undefined &&
    existing.length === items.length &&
    sameDiagnostics(existing, items)
  ) {
    return
  }
  const next = new Map(state.byPath)
  next.set(key, items)
  recompute(state, next, true)
}

/**
 * 清掉某个路径的 v2 诊断；不传 path 时清掉整个会话的诊断。
 * @param sessionId - 会话 id。
 * @param path - 可选工作区相对路径。
 */
export function clearV2Diagnostics(sessionId: string, path?: string): void {
  const state = sessions.get(sessionId)
  if (state === undefined) return
  if (path === undefined) {
    if (state.byPath.size === 0 && state.all.length === 0) return
    recompute(state, EMPTY_BY_PATH, state.loaded)
    return
  }
  const key = normalizeDiagnosticPath(path)
  if (!state.byPath.has(key)) return
  const next = new Map(state.byPath)
  next.delete(key)
  recompute(state, next, state.loaded)
}

/**
 * 读 v2 诊断（某个路径，或整个会话的平铺诊断）。
 * @param sessionId - 会话 id。
 * @param path - 可选工作区相对路径。
 * @returns 诊断（没有时稳定空数组）。
 */
export function getV2Diagnostics(
  sessionId: string,
  path?: string,
): readonly EditorLanguageDiagnostic[] {
  const state = sessions.get(sessionId)
  if (state === undefined) return EMPTY_DIAGNOSTICS
  if (path === undefined) return state.all
  return state.byPath.get(normalizeDiagnosticPath(path)) ?? EMPTY_DIAGNOSTICS
}

/**
 * 会话的诊断摘要（头部计数用）。
 * @param sessionId - 会话 id。
 * @returns 摘要（没有会话时是稳定空摘要，`loaded: false`）。
 */
export function getDiagnosticsSummary(sessionId: string): DiagnosticsSummary {
  return sessions.get(sessionId)?.summary ?? EMPTY_SUMMARY
}

/**
 * 页面可见性变化的兼容入口：v2 store 不轮询，因此是空操作。
 */
export function handleDiagnosticsVisibilityChange(): void {
  // v2 诊断由编辑器事件驱动（打开 / 变更 / 保存），没有需要暂停或补跑的定时器。
}

/**
 * 重置全部会话（测试用；也用于插件彻底卸载时的收口）。
 */
export function resetDiagnosticsStore(): void {
  for (const state of sessions.values()) {
    state.listeners.clear()
  }
  sessions.clear()
}

/** React 绑定：一个会话的全部诊断。 */
export function useSessionDiagnostics(sessionId: string): readonly EditorLanguageDiagnostic[] {
  const subscribe = useCallback(
    (listener: () => void) => subscribeSessionDiagnostics(sessionId, listener),
    [sessionId],
  )
  const getSnapshot = useCallback(() => getSessionDiagnostics(sessionId), [sessionId])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** React 绑定：一个文件的诊断。 */
export function useFileDiagnostics(
  sessionId: string,
  path: string,
): readonly EditorLanguageDiagnostic[] {
  const subscribe = useCallback(
    (listener: () => void) => subscribeSessionDiagnostics(sessionId, listener),
    [sessionId],
  )
  const getSnapshot = useCallback(() => getFileDiagnostics(sessionId, path), [sessionId, path])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** React 绑定：诊断摘要（Problems 头部）。 */
export function useDiagnosticsSummary(sessionId: string): DiagnosticsSummary {
  const subscribe = useCallback(
    (listener: () => void) => subscribeSessionDiagnostics(sessionId, listener),
    [sessionId],
  )
  const getSnapshot = useCallback(() => getDiagnosticsSummary(sessionId), [sessionId])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
