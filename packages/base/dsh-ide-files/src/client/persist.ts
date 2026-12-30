/**
 * 面板状态的持久化：**展开的目录**和**选中的路径**。
 *
 * ## 为什么放 `localStorage` 而不是插件配置
 *
 * "我展开了哪几个目录"是**每个用户、每个会话**的临时状态，不是团队约定。
 * 放进 `cordis.patch.yml` 会让它变成需要评审的东西，而且换机器就丢。
 *
 * ## 键与上限
 *
 * 键：`dsh-devtools:files:tree:v1:<sessionId>`。
 *
 * 会话数**必须有上限**（{@link SESSIONS_MAX}）—— 一个用了半年的工作区会有几千个
 * 会话，不设上限的话 `localStorage` 会被我们的键塞满，然后**别人的**键写不进去
 * （5 MiB 配额是整站共享的）。超出时按"最久没被保存"淘汰。
 *
 * ## 读失败一律当成"没有"
 *
 * `localStorage` 在隐私模式、配额满、被禁用时会**抛异常**。任何一处不 try/catch，
 * 整个面板就会白屏 —— 为了一个"记住展开状态"的功能不值得。
 */
import { PERSIST_SESSIONS_MAX } from './limits.js'

/** 键前缀。 */
const PREFIX = 'dsh-devtools:files:tree:v1:'

/** 一份面板状态。 */
export interface TreeState {
  readonly expanded: readonly string[]
  readonly selected: readonly string[]
}

/** 记录每个会话最后一次保存的时刻（淘汰用）。 */
const touched = new Map<string, number>()

/** 每个会话最多记多少条（超大目录展开几百个也够用了）。 */
const PATHS_MAX = 400

/**
 * 读一份面板状态。
 *
 * @param sessionId - 会话。
 * @returns 状态；没存过或读不出来时是空的。
 */
export function loadTreeState(sessionId: string): TreeState {
  if (typeof localStorage === 'undefined') return EMPTY
  try {
    const raw = localStorage.getItem(PREFIX + sessionId)
    if (raw === null) return EMPTY
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return EMPTY
    const record = parsed as { expanded?: unknown; selected?: unknown }
    return {
      expanded: stringsOf(record.expanded),
      selected: stringsOf(record.selected),
    }
  } catch {
    return EMPTY
  }
}

/**
 * 写一份面板状态。
 *
 * @param sessionId - 会话。
 * @param state - 状态。
 */
export function saveTreeState(sessionId: string, state: TreeState): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(
      PREFIX + sessionId,
      JSON.stringify({
        expanded: state.expanded.slice(0, PATHS_MAX),
        selected: state.selected.slice(0, PATHS_MAX),
      }),
    )
    touched.set(sessionId, Date.now())
    evict()
  } catch {
    // 配额满 / 隐私模式：忽略。功能降级为"不记住"，不影响使用。
  }
}

/** 清掉一个会话的状态（会话删除时）。 */
export function dropTreeState(sessionId: string): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.removeItem(PREFIX + sessionId)
  } catch {
    // 忽略。
  }
  touched.delete(sessionId)
}

/**
 * 淘汰超出上限的会话状态。
 *
 * ⚠️ 这里**只能删我们自己的键**（前缀匹配）。删别的插件的键是越界行为，
 * 而且会让对方以为"用户清空了配置"。
 */
function evict(): void {
  if (typeof localStorage === 'undefined') return
  if (touched.size <= PERSIST_SESSIONS_MAX) return
  const ordered = [...touched.entries()].sort((a, b) => a[1] - b[1])
  while (ordered.length > 0 && touched.size > PERSIST_SESSIONS_MAX) {
    const oldest = ordered.shift()
    if (oldest === undefined) break
    touched.delete(oldest[0])
    try {
      localStorage.removeItem(PREFIX + oldest[0])
    } catch {
      // 忽略。
    }
  }
}

/** 空状态（恒定引用）。 */
const EMPTY: TreeState = { expanded: [], selected: [] }

/**
 * 把 unknown 收成字符串数组。
 *
 * @param value - 任意值。
 * @returns 字符串数组（非字符串项被丢掉）。
 */
function stringsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}
