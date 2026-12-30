/**
 * 编辑器的本地偏好（自动折行、默认打开方式）。
 *
 * 这两项是**每个用户的阅读习惯**，不是部署决策：放进 localStorage，不写
 * cordis.patch.yml。自动折行的键沿用旧版 FileViewer 已经在用的
 * `dsh-devtools:files:wrap:v1`，升级不丢用户已有选择。
 *
 * 模块级的小 store（无 React 依赖）：
 * - 读取函数都接受可选 storage，SSR / 单测没有 localStorage 时退回默认值；
 * - 写入后通知订阅者，让设置页的开关和已经打开的查看器实时同步；
 * - `IdeConfigSource` 的读写也走同一组函数，保持「一个值一个写入口」。
 */
import type { FilesCaps } from '../contract.js'

/** 自动折行的持久化键（旧版 FileViewer 的同一个键，保持兼容）。 */
export const EDITOR_WRAP_KEY = 'dsh-devtools:files:wrap:v1'

/** 默认打开方式的持久化键。 */
export const EDITOR_PREVIEW_KEY = 'dsh-devtools:files:preview-mode:v1'

/** 默认打开方式的取值。 */
export type EditorPreviewMode = FilesCaps['previewMode']

/** 两项偏好的值。 */
export interface EditorPreferenceValues {
  readonly wordWrap: boolean
  readonly previewMode: EditorPreviewMode
}

/** 偏好键。 */
export type EditorPreferenceKey = keyof EditorPreferenceValues

/** 偏好读取需要的默认值（从宿主配置兜底）。 */
export type EditorPreferenceFallback = Pick<FilesCaps, 'wordWrap' | 'previewMode'>

/** 可注入的最小存储面（测试用内存实现）。 */
export interface PreferenceStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** 订阅者（一个模块级集合：设置页与查看器共用）。 */
const listeners = new Set<() => void>()

/**
 * 取浏览器 localStorage；隐私模式 / SSR / 不可访问时返回 undefined。
 *
 * @returns 存储面或 undefined。
 */
export function defaultPreferenceStorage(): PreferenceStorage | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined
    return localStorage
  } catch {
    return undefined
  }
}

/** 解析可选的存储参数；undefined = 默认存储，null = 明确禁用。 */
function storageOf(storage: PreferenceStorage | null | undefined): PreferenceStorage | undefined {
  return storage === undefined ? defaultPreferenceStorage() : storage ?? undefined
}

/** 通知所有订阅者。 */
function notify(): void {
  for (const listener of [...listeners]) listener()
}

/**
 * 订阅偏好变化（设置页与编辑器共用）。
 *
 * @param listener - 变化回调。
 * @returns 退订闭包。
 */
export function subscribeEditorPreferences(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 读自动折行：兼容旧的 '1' / '0' 存储格式。 */
export function readEditorWordWrap(
  fallback: boolean,
  storage: PreferenceStorage | null | undefined = undefined,
): boolean {
  const store = storageOf(storage)
  if (store === undefined) return fallback
  try {
    const raw = store.getItem(EDITOR_WRAP_KEY)
    if (raw === '1') return true
    if (raw === '0') return false
  } catch {
    // 隐私模式下读取会抛：用默认值。
  }
  return fallback
}

/** 是不是合法的默认打开方式。 */
function isEditorPreviewMode(value: unknown): value is EditorPreviewMode {
  return value === 'auto' || value === 'editor' || value === 'preview'
}

/** 读默认打开方式；值不合法时退回 host 配置。 */
export function readEditorPreviewMode(
  fallback: EditorPreviewMode,
  storage: PreferenceStorage | null | undefined = undefined,
): EditorPreviewMode {
  const store = storageOf(storage)
  if (store === undefined) return fallback
  try {
    const raw = store.getItem(EDITOR_PREVIEW_KEY)
    if (isEditorPreviewMode(raw)) return raw
  } catch {
    // 读不到就用默认值。
  }
  return fallback
}

/**
 * 读取两项偏好的当前值。
 *
 * @param fallback - 来自宿主配置的默认值。
 * @param storage - 测试可注入；省略 = localStorage。
 * @returns 两项偏好。
 */
export function readEditorPreferences(
  fallback: EditorPreferenceFallback,
  storage: PreferenceStorage | null | undefined = undefined,
): EditorPreferenceValues {
  return {
    wordWrap: readEditorWordWrap(fallback.wordWrap, storage),
    previewMode: readEditorPreviewMode(fallback.previewMode, storage),
  }
}

/**
 * 哪些键在用户层有存储（页面上的「已修改」判定）。
 *
 * 只看有没有合法的用户存储，不看值是否等于默认。
 *
 * @param storage - 测试可注入；省略 = localStorage。
 * @returns 已存储的键集合。
 */
export function overriddenEditorPreferences(
  storage: PreferenceStorage | null | undefined = undefined,
): ReadonlySet<EditorPreferenceKey> {
  const result = new Set<EditorPreferenceKey>()
  const store = storageOf(storage)
  if (store === undefined) return result
  try {
    const wrap = store.getItem(EDITOR_WRAP_KEY)
    if (wrap === '1' || wrap === '0') result.add('wordWrap')
    const preview = store.getItem(EDITOR_PREVIEW_KEY)
    if (isEditorPreviewMode(preview)) result.add('previewMode')
  } catch {
    // 读取失败时当作没有用户层。
  }
  return result
}

/**
 * 写一项偏好并通知订阅者。
 *
 * @param key - 偏好键。
 * @param value - 新值。
 * @param storage - 测试可注入；省略 = localStorage。
 */
export function writeEditorPreference(
  key: EditorPreferenceKey,
  value: EditorPreferenceValues[EditorPreferenceKey],
  storage: PreferenceStorage | null | undefined = undefined,
): void {
  const store = storageOf(storage)
  if (store === undefined) return
  try {
    if (key === 'wordWrap') {
      store.setItem(EDITOR_WRAP_KEY, value === true ? '1' : '0')
    } else if (key === 'previewMode' && isEditorPreviewMode(value)) {
      store.setItem(EDITOR_PREVIEW_KEY, value)
    }
  } catch {
    // 存不下不影响当前会话；照常通知让界面刷新到新值（下次重开可能丢）。
  }
  notify()
}

/**
 * 恢复一项偏好的默认值（删除用户层键）。
 *
 * @param key - 偏好键。
 * @param storage - 测试可注入；省略 = localStorage。
 */
export function resetEditorPreference(
  key: EditorPreferenceKey,
  storage: PreferenceStorage | null | undefined = undefined,
): void {
  const store = storageOf(storage)
  if (store === undefined) return
  try {
    store.removeItem(key === 'wordWrap' ? EDITOR_WRAP_KEY : EDITOR_PREVIEW_KEY)
  } catch {
    // 删除失败：下一次读取仍按原值走。
  }
  notify()
}
