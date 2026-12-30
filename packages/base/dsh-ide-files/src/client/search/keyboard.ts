/**
 * 搜索窗的**按键 → 意图**映射 —— 纯函数，壳只负责把意图变成状态更新。
 *
 * ## 为什么单独一层
 *
 * 键盘行为是本功能最容易被"顺手写坏"的部分：↑↓ 要**首尾循环**、Ctrl+↑↓ 跳首尾、
 * Tab 要**切页签且保留查询**、Enter 打开、Esc 关闭。这些判断塞在 JSX 的
 * `onKeyDown` 里就没法单测（SSR 也跑不到事件）。抽出来之后，单测直接喂
 * `{key, ctrlKey, shiftKey}` 断言意图，壳里只剩 `switch`。
 *
 * ## 约定
 *
 * - 输入法组合中（`isComposing`）**一律不处理**：方向键和回车属于输入法。
 * - 没有结果时 ↑↓ 不消费按键（返回 `undefined`），避免把浏览器的滚动/焦点行为
 *   也吃掉。
 * - `primary` = Ctrl（Windows/Linux）或 Cmd（macOS）；平台快捷键里的 primary
 *   语义在本插件里统一用 `ctrlKey || metaKey` 近似。
 */

/** 按键事实（`React.KeyboardEvent` / 原生 `KeyboardEvent` 的结构子集）。 */
export interface SearchKeyEvent {
  readonly key: string
  readonly shiftKey?: boolean | undefined
  readonly ctrlKey?: boolean | undefined
  readonly metaKey?: boolean | undefined
  readonly isComposing?: boolean | undefined
}

/** 键盘上下文：当前行数与高亮下标。 */
export interface SearchKeyContext {
  /** 可移动的行数（0 = 没有结果）。 */
  readonly rowCount: number
  /** 当前高亮下标（没有结果时 -1）。 */
  readonly active: number
}

/** 一次按键的意图。 */
export type SearchKeyIntent =
  /** 高亮移到指定下标。 */
  | { readonly type: 'move'; readonly index: number }
  /** 高亮跳到第一行。 */
  | { readonly type: 'first' }
  /** 高亮跳到最后一行。 */
  | { readonly type: 'last' }
  /** 切页签（`1` = 下一个，`-1` = 上一个）。 */
  | { readonly type: 'tab'; readonly direction: 1 | -1 }
  /** 打开当前高亮项。 */
  | { readonly type: 'open' }
  /** 关闭窗口。 */
  | { readonly type: 'close' }

/**
 * 把一个按键翻译成意图。
 *
 * @param event - 按键事实。
 * @param context - 当前行数与高亮。
 * @returns 意图；不处理该按键时 `undefined`（调用方不要 `preventDefault`）。
 */
export function searchKeyIntent(event: SearchKeyEvent, context: SearchKeyContext): SearchKeyIntent | undefined {
  // 输入法组字过程中，方向键 / 回车属于输入法，不是列表操作。
  if (event.isComposing === true) return undefined
  const primary = event.ctrlKey === true || event.metaKey === true
  switch (event.key) {
    case 'ArrowDown': {
      if (context.rowCount === 0) return undefined
      if (primary) return { type: 'last' }
      return { type: 'move', index: (Math.max(context.active, -1) + 1) % context.rowCount }
    }
    case 'ArrowUp': {
      if (context.rowCount === 0) return undefined
      if (primary) return { type: 'first' }
      return { type: 'move', index: context.active <= 0 ? context.rowCount - 1 : context.active - 1 }
    }
    case 'Tab':
      return { type: 'tab', direction: event.shiftKey === true ? -1 : 1 }
    case 'Enter':
      return { type: 'open' }
    case 'Escape':
      return { type: 'close' }
    default:
      return undefined
  }
}
