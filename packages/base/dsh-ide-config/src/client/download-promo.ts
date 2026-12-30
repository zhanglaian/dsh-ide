/**
 * DSH Remote 下载入口的客户端共享偏好（基础包侧：侧栏入口 + 首页永久开关）。
 *
 * 侧栏入口与这里的永久开关归基础包；远程接入页内那一条归
 * `@zhangzhian/dsh-remote`。两个包各自打 bundle、不能互相 import，所以用同一个
 * 同源 localStorage key + 自定义事件对齐：
 *
 * - `dsh.download-promo.v1`：`{ enabled, dismissedUntil }`；
 * - `dsh:download-promo-change`：同一标签页里某一方写入后通知另一方；
 * - `storage`：其它标签页写入时同步。
 *
 * 偏好默认显示；「隐藏 1 天」或远程接入入口上的 × = 暂停 24 小时；设置里关闭 =
 * 永久隐藏（直到重新打开）。
 * 到期不依赖轮询：浏览器里挂一次性定时器，到点只重新通知订阅者。
 */
import { useSyncExternalStore } from 'react'

/** 与基础包约定的存储 key 与事件名（不能随意改名）。 */
export const DOWNLOAD_PROMO_STORAGE_KEY = 'dsh.download-promo.v1'
export const DOWNLOAD_PROMO_EVENT = 'dsh:download-promo-change'

/** 下载页。 */
export const DOWNLOAD_PROMO_URL = 'https://dshremote.cn/download'

/** 隐藏一次后安静 24 小时。 */
export const DOWNLOAD_PROMO_SNOOZE_MS = 24 * 60 * 60 * 1000

/** 偏好形状。 */
export interface DownloadPromoPreference {
  readonly enabled: boolean
  readonly dismissedUntil: number | null
}

export const DEFAULT_DOWNLOAD_PROMO: DownloadPromoPreference = {
  enabled: true,
  dismissedUntil: null
}

function sanitize(value: unknown): DownloadPromoPreference | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record['enabled'] !== 'boolean') return null
  const rawUntil = record['dismissedUntil']
  const dismissedUntil =
    typeof rawUntil === 'number' && Number.isFinite(rawUntil) && rawUntil > 0 ? rawUntil : null
  return { enabled: record['enabled'], dismissedUntil }
}

function readStored(): DownloadPromoPreference | null {
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(DOWNLOAD_PROMO_STORAGE_KEY)
    return raw === null ? null : sanitize(JSON.parse(raw) as unknown)
  } catch {
    return null
  }
}

const initial = readStored() ?? DEFAULT_DOWNLOAD_PROMO
let state: DownloadPromoPreference = initial
let expiryTimer: number | undefined
let windowListenersInstalled = false
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function clearExpiry(): void {
  if (expiryTimer === undefined) return
  globalThis.clearTimeout(expiryTimer)
  expiryTimer = undefined
}

function scheduleExpiry(): void {
  clearExpiry()
  // SSR / Node 单测里可能有 window 的桩，但没有 document；不挂钟。
  if (typeof document === 'undefined' || state.dismissedUntil === null) return
  const delay = state.dismissedUntil - Date.now()
  if (delay <= 0) return
  expiryTimer = globalThis.setTimeout(() => {
    expiryTimer = undefined
    emit()
  }, Math.min(delay + 50, 2_147_483_647))
}

function samePreference(a: DownloadPromoPreference, b: DownloadPromoPreference): boolean {
  return a.enabled === b.enabled && a.dismissedUntil === b.dismissedUntil
}

function accept(next: DownloadPromoPreference, persist: boolean, broadcast: boolean): void {
  const changed = !samePreference(state, next)
  state = next
  if (persist) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(DOWNLOAD_PROMO_STORAGE_KEY, JSON.stringify(next))
      }
    } catch {
      // 隐私模式 / 配额满：本次会话仍生效，只是不落盘。
    }
  }
  if (changed) scheduleExpiry()
  if (broadcast && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(
        new CustomEvent(DOWNLOAD_PROMO_EVENT, { detail: { ...next } })
      )
    } catch {
      // 没有 CustomEvent 的老环境 / 测试桩：同页其它 bundle 靠 storage 事件。
    }
  }
  if (changed) emit()
}

function onCustomEvent(event: Event): void {
  const detail = (event as CustomEvent<unknown>).detail
  const next = sanitize(detail) ?? readStored()
  if (next !== null) accept(next, false, false)
}

function onStorageEvent(event: StorageEvent): void {
  if (event.key !== DOWNLOAD_PROMO_STORAGE_KEY || event.storageArea !== localStorage) return
  const next = readStored()
  if (next !== null) accept(next, false, false)
}

function installWindowListeners(): void {
  if (windowListenersInstalled || typeof window === 'undefined') return
  if (typeof window.addEventListener !== 'function') return
  window.addEventListener(DOWNLOAD_PROMO_EVENT, onCustomEvent)
  window.addEventListener('storage', onStorageEvent)
  windowListenersInstalled = true
}

function removeWindowListeners(): void {
  if (!windowListenersInstalled || typeof window === 'undefined') return
  window.removeEventListener(DOWNLOAD_PROMO_EVENT, onCustomEvent)
  window.removeEventListener('storage', onStorageEvent)
  windowListenersInstalled = false
}

/** 订阅偏好变化（`useSyncExternalStore` 用）。 */
export function subscribeDownloadPromo(listener: () => void): () => void {
  listeners.add(listener)
  if (listeners.size === 1) {
    installWindowListeners()
    scheduleExpiry()
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      removeWindowListeners()
      clearExpiry()
    }
  }
}

/** 当前快照；没变化时引用不变。 */
export function getDownloadPromoSnapshot(): DownloadPromoPreference {
  return state
}

/** 当前是否应该显示。 */
export function isDownloadPromoShown(
  promo: DownloadPromoPreference = state,
  now: number = Date.now()
): boolean {
  if (!promo.enabled) return false
  return promo.dismissedUntil === null || promo.dismissedUntil <= now
}

/** 永久显示 / 关闭（关闭后重新打开会清掉 24 小时暂停）。 */
export function setDownloadPromoEnabled(enabled: boolean): void {
  accept({ enabled, dismissedUntil: enabled ? null : state.dismissedUntil }, true, true)
}

/** 暂停 24 小时。 */
export function snoozeDownloadPromo(): void {
  accept({ enabled: state.enabled, dismissedUntil: Date.now() + DOWNLOAD_PROMO_SNOOZE_MS }, true, true)
}

/** 仅测试用：回到没写过偏好的初始状态，不访问存储。 */
export function resetDownloadPromoForTests(): void {
  clearExpiry()
  state = DEFAULT_DOWNLOAD_PROMO
  emit()
}

/** React 订阅入口。 */
export function useDownloadPromo(): DownloadPromoPreference {
  return useSyncExternalStore(
    subscribeDownloadPromo,
    getDownloadPromoSnapshot,
    getDownloadPromoSnapshot
  )
}
