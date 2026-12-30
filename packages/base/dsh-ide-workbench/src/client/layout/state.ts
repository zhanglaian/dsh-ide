/**
 * 面板状态（按会话）+ 持久化。
 *
 * ## 为什么按会话
 *
 * "我在这个会话里把终端拉到很高"和"我在另一个会话里只想让它收起来"是两件事。
 * 面板状态跟着会话走，切回来时几何和选中的页签都还在。
 *
 * ## 为什么每个会话一个防抖定时器
 *
 * 共用一个定时器的话，拖动 A 会话的面板时顺手切到 B 会话，B 的那次写入会把
 * A 的待写**取消掉**（定时器被重置），A 的高度就丢了。每个会话一个定时器
 * 才是对的。
 */
import { log } from '../log.js'

/** 持久化键前缀。 */
const PREFIX = 'dsh-devtools:wb:v1:'

/** 缓存上限（会话数）。 */
const SESSIONS_MAX = 32

/** 防抖时长。 */
const DEBOUNCE_MS = 200

/** 面板状态。 */
export interface PanelState {
  /** 打开着吗。 */
  readonly open: boolean
  /** 高度（像素）。 */
  readonly height: number
  /** 当前**视图** id（`terminal` / `pane:git`）。 */
  readonly tab: string
  /** 当前显示哪个**终端实例**（终端视图内部的切换，不影响视图）。 */
  readonly terminal: number
  /**
   * 右侧终端列表里**有哪些实例**（页签集合，不是界面临时状态）。
   *
   * ## 为什么它必须持久化（这是用户报的"刷新后状态没了"的一半）
   *
   * 以前它只是 `useState([1])`：刷新之后列表退回只有「终端 1」，而
   * `panel.terminal` 还是上次的 `2` —— 兜底虽然不至于白屏（`currentTerminal`），
   * 但**用户开出来的终端 2/3 直接消失**，切不回去；那些进程还活着，变成够不着
   * 的孤儿（`retainTabs` 只声明列表里的那几个）。
   *
   * 现在页签集合跟面板状态一起落盘：刷新/重新进会话之后实例列表原样回来，
   * 每颗终端的内容身份（见 {@link terminalEpochs}）也原样对上，能重新接回同一个
   * PTY。
   */
  readonly terminals: readonly number[]
  /**
   * 打开着的**面板视图** id（`output` / `run` / `debug`…，不含内建终端）。
   *
   * 同样是"用户意图"：用户把「运行」「输出」都摊开之后，刷新页面不应该只剩
   * 一颗「输出」。
   */
  readonly panes: readonly string[]
  /**
   * 每个终端实例的内容身份**代次**（`terminalEpochs['1'] = 2` → `…:1#2`）。
   *
   * ## 为什么需要代次
   *
   * 平台终端的 `view(sessionId, key, contentId)` 会把 `contentId` 和宿主的终端 id
   * 绑在 **localStorage** 里（`dsh.terminal.binding.v1.*`）。刷新之后平台拿这条绑定
   * 去「恢复」同一个终端；可宿主重启/回收之后那个终端已经不存在了，平台**不再
   * 新建**（`createWhenMissing = false`），直接 `missingTerminal` —— 而且永远好不了
   * （重试走的还是同一条绑定）。用户看到的就是「终端起不来：missingTerminal」。
   *
   * 代次进 `contentId` 之后，重建一次就是换一条**新的**内容身份：平台把它当新终端
   * 创建，绑定也随之更新。代次必须持久化，否则刷新之后内容身份又退回旧的，
   * 只会再撞一次 `missingTerminal`。
   */
  readonly terminalEpochs: Readonly<Record<string, number>>
  /**
   * 右侧终端列表的宽度（像素）。
   *
   * 和 `height` 一样是**用户意图**（拖出来的），所以持久化；拖动期间同样**不进
   * React**（见 `Workbench.tsx` 的横向拖动条）。
   */
  readonly termWidth: number
  /**
   * 面板是不是**全屏**（占满中心列）。
   *
   * 全屏时不记 `height`（原高度留在 `height` 里，还原时用），拖动条也不挂。
   */
  readonly maximized: boolean
  /**
   * 右侧**终端实例列表**展开着吗。
   *
   * ## 为什么默认是"收起"
   *
   * 用户实拍要求：红框那块（终端列表）**默认不占地方**，页签条右边给一颗图标，
   * 点一下才展开。理由很直白 —— 只有一个终端时那块列表就是在白占宽度：
   * 它只写一行「终端 1」，而终端本体被挤窄了。
   *
   * 它是**用户意图**（和 `height` / `termWidth` 同级），所以持久化；
   * 另外"新建终端"会把它**自动展开**（不然新终端看不见，见 `Workbench.tsx`）。
   */
  readonly termList: boolean
}

/** 右侧终端列表的宽度下限（再窄就连实例名都看不全了）。 */
export const TERM_WIDTH_MIN = 120

/** 内置「输出」视图的 id（默认打开的那一个）。 */
export const DEFAULT_PANE = 'output'

/** 默认终端实例列表（只有一个「终端 1」）。 */
const DEFAULT_TERMINALS: readonly number[] = [1]

/** 默认打开着的面板视图。 */
const DEFAULT_PANES: readonly string[] = [DEFAULT_PANE]

/**
 * 造一份默认状态。
 *
 * @param height - 默认高度。
 * @returns 默认状态（**每次新对象**：数组/记录是共享的可变风险点）。
 */
function defaultsOf(height: number): PanelState {
  return {
    open: false,
    height,
    tab: 'terminal',
    terminal: 1,
    termWidth: 168,
    maximized: false,
    termList: false,
    terminals: DEFAULT_TERMINALS,
    panes: DEFAULT_PANES,
    terminalEpochs: {},
  }
}

/**
 * 两个字符串数组相等吗。
 *
 * @param a - 甲。
 * @param b - 乙。
 * @returns 逐项相等时为 `true`。
 */
function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

/**
 * 两个数字数组相等吗。
 *
 * @param a - 甲。
 * @param b - 乙。
 * @returns 逐项相等时为 `true`。
 */
function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

/**
 * 两份代次记录相等吗。
 *
 * @param a - 甲。
 * @param b - 乙。
 * @returns 键集与值都相等时为 `true`。
 */
function sameEpochs(a: Readonly<Record<string, number>>, b: Readonly<Record<string, number>>): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => a[key] === b[key])
}

/** 内存里的状态（会话 → 状态，`Map` 保序 → 删头插尾即 LRU）。 */
const states = new Map<string, PanelState>()

/** 每个会话一个防抖定时器。 */
const timers = new Map<string, ReturnType<typeof setTimeout>>()

/** 订阅者。 */
const listeners = new Set<() => void>()

/** 快照（`useSyncExternalStore` 要引用稳定，变了才换新对象）。 */
let snapshot: { readonly sessionId: string | undefined; readonly panel: PanelState } = {
  sessionId: undefined,
  panel: defaultsOf(260),
}

/**
 * 读某个会话的面板状态（没有就按默认建）。
 *
 * @param sessionId - 会话 id。
 * @param defaults - 默认高度。
 * @returns 状态。
 */
export function panelStateOf(sessionId: string, defaults: { height: number }): PanelState {
  const hit = states.get(sessionId)
  if (hit !== undefined) return hit
  const created = load(sessionId, defaults)
  states.set(sessionId, created)
  evict()
  return created
}

/**
 * 改状态并排一次持久化。
 *
 * @param sessionId - 会话 id。
 * @param patch - 改动。
 */
export function updatePanelState(sessionId: string, patch: Partial<PanelState>): void {
  const current = states.get(sessionId)
  if (current === undefined) return
  const next: PanelState = { ...current, ...patch }
  if (
    next.open === current.open &&
    next.height === current.height &&
    next.tab === current.tab &&
    next.terminal === current.terminal &&
    next.termWidth === current.termWidth &&
    next.maximized === current.maximized &&
    next.termList === current.termList &&
    sameNumbers(next.terminals, current.terminals) &&
    sameStrings(next.panes, current.panes) &&
    sameEpochs(next.terminalEpochs, current.terminalEpochs)
  ) {
    return
  }
  states.delete(sessionId)
  states.set(sessionId, next)
  evict()
  snapshot = { sessionId: snapshot.sessionId, panel: next }
  schedule(sessionId, next)
  notify()
}

/**
 * 立刻把待写落盘（拖动结束时调，避免最后一段高度丢掉）。
 *
 * @param sessionId - 会话 id。
 */
export function flushPanelState(sessionId: string): void {
  const timer = timers.get(sessionId)
  if (timer === undefined) return
  clearTimeout(timer)
  timers.delete(sessionId)
  const state = states.get(sessionId)
  if (state === undefined) return
  save(sessionId, state)
}

/**
 * 订阅（React）。
 *
 * @param listener - 回调。
 * @returns 退订函数。
 */
export function subscribePanel(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * 当前快照。
 *
 * @returns 快照。
 */
export function panelSnapshot(): { readonly sessionId: string | undefined; readonly panel: PanelState } {
  return snapshot
}

/**
 * 切到某个会话（`undefined` = 没有会话）。
 *
 * @param sessionId - 会话 id。
 * @param defaults - 默认高度。
 */
export function setPanelSession(sessionId: string | undefined, defaults: { height: number }): void {
  const panel = sessionId === undefined ? defaultsOf(defaults.height) : panelStateOf(sessionId, defaults)
  if (snapshot.sessionId === sessionId && snapshot.panel === panel) return
  snapshot = { sessionId, panel }
  notify()
}

/** 通知订阅者。 */
function notify(): void {
  for (const listener of listeners) listener()
}

/**
 * 排一次防抖写入。
 *
 * @param sessionId - 会话 id。
 * @param state - 状态。
 */
function schedule(sessionId: string, state: PanelState): void {
  const existing = timers.get(sessionId)
  if (existing !== undefined) clearTimeout(existing)
  timers.set(
    sessionId,
    setTimeout(() => {
      timers.delete(sessionId)
      save(sessionId, state)
    }, DEBOUNCE_MS),
  )
}

/**
 * 落盘（失败静默：隐私模式 / 配额满）。
 *
 * @param sessionId - 会话 id。
 * @param state - 状态。
 */
function save(sessionId: string, state: PanelState): void {
  try {
    localStorage.setItem(`${PREFIX}${sessionId}`, JSON.stringify(state))
  } catch {
    log('state', '面板状态写不进 localStorage（隐私模式或配额满）—— 本次会话内仍然有效', 'warn')
  }
}

/**
 * 读盘。
 *
 * @param sessionId - 会话 id。
 * @param defaults - 默认高度。
 * @returns 状态。
 */
function load(sessionId: string, defaults: { height: number }): PanelState {
  const fallback = defaultsOf(defaults.height)
  try {
    const raw = localStorage.getItem(`${PREFIX}${sessionId}`)
    if (raw === null) return fallback
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object') return fallback
    const record = parsed as Record<string, unknown>
    return {
      open: record['open'] === true,
      height: typeof record['height'] === 'number' && Number.isFinite(record['height']) ? record['height'] : defaults.height,
      tab: typeof record['tab'] === 'string' && record['tab'] !== '' ? record['tab'] : 'terminal',
      terminal: typeof record['terminal'] === 'number' && Number.isInteger(record['terminal']) && record['terminal'] > 0 ? record['terminal'] : 1,
      termWidth: typeof record['termWidth'] === 'number' && Number.isFinite(record['termWidth']) && record['termWidth'] >= TERM_WIDTH_MIN ? record['termWidth'] : 168,
      maximized: record['maximized'] === true,
      // ★ 缺字段时是 `false`（收起）—— 老数据升级上来正好落到新默认。
      termList: record['termList'] === true,
      // 老数据没有页签集合/代次：退回默认（只有「终端 1」+「输出」）。
      terminals: terminalsOf(record['terminals']),
      panes: panesOf(record['panes']),
      terminalEpochs: epochsOf(record['terminalEpochs']),
    }
  } catch {
    return fallback
  }
}

/**
 * 解析持久化的终端实例列表（只认正整数，去重 + 升序）。
 *
 * @param value - 任意值。
 * @returns 实例序号；不合法/为空时是默认的 `[1]`。
 */
function terminalsOf(value: unknown): readonly number[] {
  if (!Array.isArray(value)) return DEFAULT_TERMINALS
  const seen = new Set<number>()
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item <= 0 || item > 999) continue
    seen.add(item)
  }
  if (seen.size === 0) return DEFAULT_TERMINALS
  return [...seen].sort((a, b) => a - b)
}

/**
 * 解析持久化的面板视图 id 列表（非空字符串、去重）。
 *
 * @param value - 任意值。
 * @returns 视图 id；不合法/为空时是默认的 `['output']`。
 */
function panesOf(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return DEFAULT_PANES
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || item === '' || item.length > 200) continue
    seen.add(item)
  }
  if (seen.size === 0) return DEFAULT_PANES
  return [...seen]
}

/**
 * 解析持久化的终端代次记录。
 *
 * @param value - 任意值。
 * @returns `{ [index]: epoch }`；不合法项丢掉。
 */
function epochsOf(value: unknown): Readonly<Record<string, number>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, number> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (!/^\d+$/u.test(key)) continue
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0 || item > 9999) continue
    out[key] = item
  }
  return out
}

/** 淘汰最久未用的会话（稳态开销纪律：模块级 Map 一律封顶）。 */
function evict(): void {
  while (states.size > SESSIONS_MAX) {
    const oldest = states.keys().next()
    if (oldest.done === true) break
    states.delete(oldest.value)
    const timer = timers.get(oldest.value)
    if (timer !== undefined) {
      clearTimeout(timer)
      timers.delete(oldest.value)
    }
  }
}
