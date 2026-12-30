/**
 * **全局搜索键**：不依赖编辑器的入口（Electron 里 `Cmd/Ctrl+N` 在任何焦点都能开搜索）。
 *
 * ## 为什么需要这一层
 *
 * 平台把 `Mod+N` 给了「新建会话」（桌面档位），我们**不能**再注册一个同键的默认值 ——
 * 平台在 `register()` 时会抛 `Conflicting shortcut defaults`，而抛在后注册的一方
 * （本插件先加载 → 整个 workspace 插件起不来，2026-11 就是这么坏的）。
 *
 * 所以这里走「观察式接管」：自己监听 `keydown` 捕获阶段，命中默认键就 `preventDefault`
 * + `stopPropagation` 打开搜索。平台的键盘分发在 **window 冒泡阶段**且会看
 * `event.defaultPrevented`，捕获阶段拦下来它就不会再触发。
 *
 * ## 什么时候**不**接管
 *
 * - 用户把平台命令 `devtools-search.open` 绑了键（`searchKeyDecisionOf` 返回
 *   `platform`）：让平台分发，我们不再插手 —— 这样「改快捷键」直接复用平台
 *   快捷键设置页，不用再做一套；
 * - 默认键当前被**别的**平台命令占着（`yield`）：不抢。桌面上那一格由
 *   `session-new-yield.ts` 的一次性让位解决；用户手工把「新建会话」改回 `Mod+N`
 *   时我们也尊重他（退让），不会每次启动又把键抢回来。
 *
 * ## Web 与 Electron
 *
 * 浏览器可能把 `Cmd/Ctrl+N` 当「新窗口」直接吞掉 —— 那时按键到不了页面，
 * 这一层收不到事件（Electron 没有这层保留键，所以桌面端一定生效）。
 */
import {
  bindingFromGesture,
  decodeBinding,
  detectPlatform,
  gestureFromEvent,
  resolveBinding,
  sameResolvedBinding,
  type KeyBinding,
  type KeyEventLike,
  type ResolvedBinding,
  type ShortcutPlatform,
} from '../keymap/index.js'

/** 平台命令 id：在「快捷键」设置页里可见、可改键。 */
export const SEARCH_GLOBAL_COMMAND_ID = 'devtools-search.open'

/** 默认全局键：`Cmd+N`（mac）/ `Ctrl+N`（Windows/Linux），与 IDEA 的「转到类」一致。 */
export const SEARCH_GLOBAL_DEFAULT_BINDING: KeyBinding = { code: 'KeyN', modifiers: ['primary'] }

/** 全局键打开的页签（与编辑器内 `Ctrl+N` 一致：Classes）。 */
export const SEARCH_GLOBAL_TAB = 'classes'

/** 平台目录条目里本模块用到的字段（`ShortcutCatalogEntry` 的子集）。 */
export interface SearchKeyCatalogEntry {
  /** 平台命令 id。 */
  readonly id: string
  /** 当前生效键（`primary` 已按平台展开；未绑定为 `null`）。 */
  readonly binding: { readonly code: string; readonly modifiers: readonly string[] } | null
}

/** 全局键需要的平台快捷键面（真实 `Shortcuts` 结构兼容，测试好造）。 */
export interface SearchKeyFace {
  /** 运行外壳：`desktop` / `web`（平台服务自带；测试可省略）。 */
  readonly runtime?: string
  /** 设备平台（`macos` / `windows` / `linux`）。 */
  readonly platform: string
  /** 平台目录快照（+ 变化订阅；真实服务一定有）。 */
  readonly catalog: {
    getSnapshot(): readonly SearchKeyCatalogEntry[]
    subscribe?(listener: () => void): () => void
  }
  /**
   * 平台配置状态（可选；真实服务一定有）。
   *
   * 首屏时平台还在读存储：目录是空的、`session.new` 还没出现。这段时间**不能**
   * 贸然接管 —— 否则桌面上原生键盘仍按 `session.new` 分发，而我们在 DOM 上
   * 也拦了一手，结果是「搜索 + 新建会话」双触发。
   */
  readonly config?: {
    getSnapshot(): { readonly status: string }
    subscribe?(listener: () => void): () => void
  }
}

/** 一次按键该由谁处理。 */
export type SearchKeyDecision =
  | { readonly kind: 'capture'; readonly binding: ResolvedBinding }
  | { readonly kind: 'platform'; readonly binding: ResolvedBinding }
  | { readonly kind: 'yield'; readonly binding: ResolvedBinding; readonly ownerId: string }
  | { readonly kind: 'disabled'; readonly reason: string }

/**
 * 平台名归一。
 *
 * @param face - 平台面（可能缺席）。
 * @returns 设备平台；拿不到时按 `detectPlatform()` 猜。
 */
export function searchKeyPlatformOf(face: Pick<SearchKeyFace, 'platform'> | undefined): ShortcutPlatform {
  const raw = face?.platform
  if (raw === 'macos' || raw === 'windows' || raw === 'linux') return raw
  return detectPlatform()
}

/**
 * 平台目录里的键 → 归一后的物理键。
 *
 * @param binding - 目录条目的 `binding`。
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
 * 判断这一次全局搜索键该走哪条路。
 *
 * @param face - 平台快捷键面（缺席 = 拿不到目录，按"默认键可用"处理）。
 * @param defaultBinding - 默认全局键（默认 {@link SEARCH_GLOBAL_DEFAULT_BINDING}）。
 * @returns 决策。
 */
export function searchKeyDecisionOf(
  face: SearchKeyFace | undefined,
  defaultBinding: KeyBinding = SEARCH_GLOBAL_DEFAULT_BINDING,
): SearchKeyDecision {
  const platform = searchKeyPlatformOf(face)
  // 平台配置还在加载：先不接管（见 SearchKeyFace.config 的注释）。
  if (face?.config?.getSnapshot().status === 'loading') {
    return { kind: 'disabled', reason: 'platform-config-loading' }
  }
  const target = resolveBinding(defaultBinding, platform)
  if (target === undefined) return { kind: 'disabled', reason: 'invalid-default-binding' }
  const entries = face?.catalog.getSnapshot() ?? []
  /*
   * ① 用户把平台命令绑了键：让平台分发。
   *    （桌面原生键盘、Web 冒泡分发都走平台；我们再插手会重复。）
   */
  const own = entries.find((entry) => entry.id === SEARCH_GLOBAL_COMMAND_ID)
  const ownBinding = resolvedOf(own?.binding ?? null, platform)
  if (ownBinding !== undefined) return { kind: 'platform', binding: ownBinding }
  /*
   * ② 默认键被别的平台命令占着：不抢。
   *    桌面上 `session.new` 首次就是这个状态，由一次性让位解决；
   *    用户手工改回去之后这里会一直退让（尊重用户的显式选择）。
   */
  for (const entry of entries) {
    if (entry.id === SEARCH_GLOBAL_COMMAND_ID) continue
    const other = resolvedOf(entry.binding, platform)
    if (other !== undefined && sameResolvedBinding(other, target)) {
      return { kind: 'yield', binding: target, ownerId: entry.id }
    }
  }
  return { kind: 'capture', binding: target }
}

/** 全局键监听用到的按键事件形状（`KeyboardEvent` 的子集）。 */
export interface GlobalSearchKeyEvent extends KeyEventLike {
  /** 是否为长按重复（长按不反复开窗）。 */
  readonly repeat?: boolean
  preventDefault(): void
  stopPropagation(): void
}

/**
 * 这一次按键是不是「全局搜索键」。
 *
 * @param event - 键盘事件。
 * @param decision - {@link searchKeyDecisionOf} 的结果（必须是 `capture`）。
 * @returns 命中时为 true。
 */
export function eventMatchesSearchKey(event: GlobalSearchKeyEvent, decision: SearchKeyDecision): boolean {
  if (decision.kind !== 'capture') return false
  if (event.repeat === true) return false
  const gesture = gestureFromEvent(event)
  if (gesture === undefined) return false
  const pressed = bindingFromGesture(gesture)
  if (pressed === undefined) return false
  return sameResolvedBinding(pressed, decision.binding)
}

/** 装全局键需要的回调。 */
export interface GlobalSearchKeyOptions {
  /** 读当前平台面（目录会变：用户改键后决策要跟着变）。 */
  readonly face: () => SearchKeyFace | undefined
  /** 命中后做什么（打开搜索窗）。 */
  readonly open: () => void
  /** 监听目标（默认 `window`；测试可传桩）。 */
  readonly target?: Pick<Window, 'addEventListener' | 'removeEventListener'>
}

/**
 * 安装全局搜索键（捕获阶段监听）。
 *
 * @param options - 平台面、打开动作、监听目标。
 * @returns 卸载函数；没有可用监听目标时为空操作。
 */
export function installGlobalSearchKey(options: GlobalSearchKeyOptions): () => void {
  const target =
    options.target ??
    (typeof window === 'undefined' ? undefined : (window as Pick<Window, 'addEventListener' | 'removeEventListener'>))
  if (target === undefined) return () => undefined
  const onKeyDown = (event: Event): void => {
    const decision = searchKeyDecisionOf(options.face())
    if (!eventMatchesSearchKey(event as unknown as GlobalSearchKeyEvent, decision)) return
    // 捕获阶段就吃掉：平台在 window 冒泡阶段看到 defaultPrevented 会放行；
    // 编辑器（CodeMirror 在目标上冒泡）也不会再收到——避免同一次按键开两遍。
    event.preventDefault()
    event.stopPropagation()
    options.open()
  }
  target.addEventListener('keydown', onKeyDown, true)
  return () => target.removeEventListener('keydown', onKeyDown, true)
}
