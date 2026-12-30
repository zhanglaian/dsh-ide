/**
 * **「新建会话」让位**：让 `Cmd/Ctrl+N` 在桌面外壳里成为全局搜索键。
 *
 * ## 为什么必须让位
 *
 * 桌面档位的平台默认里，`session.new` 占着 `Mod+N`。平台快捷键是**唯一事实来源**：
 *
 * - 原生键盘桥按目录里的生效键分发，页面里拦 DOM 事件拦不住它；
 * - 所以我们不抢，而是把 `session.new` 改到别的键上（同时保留「新建会话」入口）。
 *
 * Web 档位的 `session.new` 是 `Mod+Alt+N`，`Mod+N` 本来就空着 —— **Web 什么都不用做**。
 *
 * ## 只做一次，且尊重用户的显式选择
 *
 * 让位成功后写一个本地标记；之后：
 * - 用户如果手工把「新建会话」改回 `Mod+N`，说明他就是想要那个键 —— 我们不再让位
 *   （`searchKeyDecisionOf` 会返回 `yield`，全局搜索键在那台机器上退让）；
 * - 想恢复默认：在平台「快捷键」页把 `session.new` 恢复默认即可。
 *
 * ## 为什么改到 `Mod+Alt+N`
 *
 * 桌面默认键表里它是空的、Web 档位也用它表示「新建会话」—— 语义一致；比直接
 * 解绑更不伤用户（新建会话仍有一个手熟的键）。
 */
import {
  decodeBinding,
  formatKeybinding,
  resolveBinding,
  sameResolvedBinding,
  type KeyBinding,
  type ResolvedBinding,
  type ShortcutPlatform,
} from '../keymap/index.js'
import {
  SEARCH_GLOBAL_DEFAULT_BINDING,
  searchKeyPlatformOf,
  type SearchKeyCatalogEntry,
  type SearchKeyFace,
} from './global-key.js'

/** 平台命令 id：桌面档位的「新建会话」。 */
export const SESSION_NEW_COMMAND_ID = 'session.new'

/** 让位后「新建会话」用的键：`Mod+Alt+N`（桌面默认表里空着）。 */
export const SESSION_NEW_FALLBACK_BINDING: KeyBinding = { code: 'KeyN', modifiers: ['primary', 'alt'] }

/** 让位标记的存储键（只写一次；用户手工改回去后不再抢）。 */
export const SEARCH_TAKEOVER_MARKER_KEY = 'dsh-devtools-files:search-takeover.v1'

/** 让位结果。 */
export type SessionNewYieldOutcome = 'none' | 'skipped' | 'rebound' | 'unbound' | 'failed'

/** 存储面（默认 localStorage；测试可注入）。 */
export interface TakeoverStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** 一次平台快捷键编辑的形状（`platform.ts` 的桥同款，测试好造）。 */
export interface TakeoverEdit {
  readonly type: 'set'
  readonly id: string
  /** `null` = 解绑。 */
  readonly binding: { readonly code: string; readonly modifiers: readonly string[] } | null
}

/** 平台快捷键面（目录 + 配置 revision + 写回）。 */
export interface TakeoverFace extends SearchKeyFace {
  readonly config: {
    getSnapshot(): { readonly revision: string; readonly status: string }
  }
  edit(
    edit: TakeoverEdit,
    revision: string,
  ): Promise<{ readonly status: string; readonly issue?: string; readonly conflicts?: readonly string[] }>
}

/**
 * 运行外壳：优先信平台服务自报的 `runtime`，否则看桌面壳写在 `<html data-platform>` 上的标记。
 *
 * @param face - 平台面（可缺）。
 * @returns `desktop` / `web`。
 */
export function runtimeKindOf(face?: Pick<SearchKeyFace, 'runtime'>): 'desktop' | 'web' {
  if (face?.runtime === 'desktop' || face?.runtime === 'web') return face.runtime
  if (typeof document !== 'undefined') {
    const mark = document.documentElement?.dataset?.platform
    if (typeof mark === 'string' && mark.length > 0) return 'desktop'
  }
  return 'web'
}

/**
 * 一次让位该怎么做（纯函数，单测主入口）。
 *
 * @param input - 运行外壳、平台、目录、目标键、备份键。
 * @returns `rebind` / `unbind` / `skip`（已让位过）/ `none`（不需要 / 不归我们管）。
 */
export function planSessionNewYield(input: {
  readonly runtime: 'desktop' | 'web'
  readonly platform: ShortcutPlatform
  readonly entries: readonly SearchKeyCatalogEntry[]
  readonly target?: KeyBinding
  readonly fallback?: KeyBinding
  readonly markerPresent?: boolean
}): 'none' | 'skip' | 'rebind' | 'unbind' {
  if (input.markerPresent === true) return 'skip'
  if (input.runtime !== 'desktop') return 'none'
  const sessionNew = input.entries.find((entry) => entry.id === SESSION_NEW_COMMAND_ID)
  if (sessionNew === undefined) return 'none'
  const current = resolvedOf(sessionNew.binding, input.platform)
  if (current === undefined) return 'none'
  const target = resolveBinding(input.target ?? SEARCH_GLOBAL_DEFAULT_BINDING, input.platform)
  if (target === undefined || !sameResolvedBinding(current, target)) return 'none'
  const fallback = resolveBinding(input.fallback ?? SESSION_NEW_FALLBACK_BINDING, input.platform)
  if (fallback === undefined) return 'unbind'
  // 备份键被别人占了就退化解绑，而不是再制造一次冲突。
  const occupied = input.entries.some((entry) => {
    if (entry.id === SESSION_NEW_COMMAND_ID) return false
    const other = resolvedOf(entry.binding, input.platform)
    return other !== undefined && sameResolvedBinding(other, fallback)
  })
  return occupied ? 'unbind' : 'rebind'
}

/**
 * 目录键 → 归一后的物理键。
 *
 * @param binding - 目录条目里的键。
 * @param platform - 设备平台。
 * @returns 归一后的键；未绑定 / 非法时 `undefined`。
 */
function resolvedOf(
  binding: SearchKeyCatalogEntry['binding'],
  platform: ShortcutPlatform,
): ResolvedBinding | undefined {
  if (binding === null || binding === undefined) return undefined
  const declared = decodeBinding(binding)
  return declared === undefined ? undefined : resolveBinding(declared, platform)
}

/**
 * 取默认存储面（`localStorage` 不可用时为 `undefined`，退化成"每次启动都尝试"）。
 *
 * @returns 存储面。
 */
function defaultStorage(): TakeoverStorage | undefined {
  try {
    const storage = globalThis.localStorage
    if (storage === undefined) return undefined
    return {
      getItem: (key) => storage.getItem(key),
      setItem: (key, value) => {
        storage.setItem(key, value)
      },
    }
  } catch {
    return undefined
  }
}

/**
 * 执行一次让位（幂等）。
 *
 * 只在**桌面外壳**、且 `session.new` 当前正占着默认全局键、且没打过标记时动手。
 * 编辑走平台 `edit(edit, revision)`：先尝试改到 `Mod+Alt+N`，冲突则解绑；
 * 两步都失败就把原因打到控制台，下次启动再试（不写标记）。
 *
 * @param face - 平台快捷键面。
 * @param options - 存储面与标记键（测试注入）。
 * @returns 结果。
 */
export async function enforceSessionNewYield(
  face: TakeoverFace,
  options: { readonly storage?: TakeoverStorage; readonly markerKey?: string } = {},
): Promise<SessionNewYieldOutcome> {
  const storage = options.storage ?? defaultStorage()
  const markerKey = options.markerKey ?? SEARCH_TAKEOVER_MARKER_KEY
  const markerPresent = storage !== undefined && storage.getItem(markerKey) !== null
  /*
   * 只有桌面外壳需要让位；而且必须**先判 runtime 再碰目录** ——
   * 平台服务缺席 / 测试桩只实现了 `register()` 时，`catalog` 可能根本不存在。
   */
  const runtime = runtimeKindOf(face)
  if (runtime !== 'desktop') return 'none'
  if (typeof face.catalog?.getSnapshot !== 'function' || typeof face.config?.getSnapshot !== 'function') return 'none'
  if (typeof face.edit !== 'function') return 'none'
  const platform = searchKeyPlatformOf(face)
  const entries = face.catalog.getSnapshot()
  const plan = planSessionNewYield({
    runtime,
    platform,
    entries,
    markerPresent,
  })
  if (plan === 'none') return 'none'
  if (plan === 'skip') return 'skipped'
  const mark = (): void => {
    if (storage === undefined) return
    try {
      storage.setItem(markerKey, JSON.stringify({ version: 1, at: Date.now() }))
    } catch {
      // 标记写不进去不该让让位本身失败：下次启动会再检查一次（目录已经是让位后的状态 → none）。
    }
  }
  try {
    if (plan === 'rebind') {
      const fallback = resolveBinding(SESSION_NEW_FALLBACK_BINDING, platform)
      if (fallback !== undefined) {
        const saved = await face.edit(
          {
            type: 'set',
            id: SESSION_NEW_COMMAND_ID,
            binding: { code: fallback.code, modifiers: [...fallback.modifiers] },
          },
          face.config.getSnapshot().revision,
        )
        if (saved.status === 'saved') {
          mark()
          if (typeof console !== 'undefined') {
            console.info(
              `[dsh-ide-files] 已接管 ${formatKeybinding(SEARCH_GLOBAL_DEFAULT_BINDING, platform)} 用于搜索；` +
                `「新建会话」改为 ${formatKeybinding(SESSION_NEW_FALLBACK_BINDING, platform)}（可在「快捷键」设置里改回）。`,
            )
          }
          return 'rebound'
        }
        if (typeof console !== 'undefined') {
          console.warn('[dsh-ide-files] 「新建会话」改键失败，尝试解绑', saved.status, saved.conflicts)
        }
      }
    }
    // 退化解绑：至少保证默认全局键不再被平台命令占用。
    const unbound = await face.edit(
      { type: 'set', id: SESSION_NEW_COMMAND_ID, binding: null },
      face.config.getSnapshot().revision,
    )
    if (unbound.status === 'saved') {
      mark()
      if (typeof console !== 'undefined') {
        console.info(
          `[dsh-ide-files] 已接管 ${formatKeybinding(SEARCH_GLOBAL_DEFAULT_BINDING, platform)} 用于搜索；` +
            '「新建会话」已解绑（可在「快捷键」设置里重新分配）。',
        )
      }
      return 'unbound'
    }
    if (typeof console !== 'undefined') {
      console.warn('[dsh-ide-files] 无法让位「新建会话」，全局搜索键暂时退让', unbound.status, unbound.issue)
    }
    return 'failed'
  } catch (cause) {
    if (typeof console !== 'undefined') {
      console.warn('[dsh-ide-files] 让位「新建会话」时出错', cause)
    }
    return 'failed'
  }
}
