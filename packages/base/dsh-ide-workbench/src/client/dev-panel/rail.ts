/**
 * 开发面板图标列（IDE 式「工具窗栏」）的**纯逻辑**。
 *
 * 组件在 `DevPanel.tsx`，这里只放能脱离 DOM 断言的行为：排序、默认页选择、
 * 键盘焦点移动。仓库没有 jsdom，键盘事件在 Node 里造不出真实结论，所以把
 * 「按下方向键之后焦点落在哪一页」做成纯函数 —— 这是这条交互唯一可自动化的面。
 */

/** 页签条/图标列需要的一条投影（从 `devtools.panel.pane` 的槽账本投影出来）。 */
export interface PanelPaneEntry {
  /** 稳定 id（贡献方注册时写的 `id`）。 */
  readonly id: string
  /** 升序；小的在前。 */
  readonly order: number
  /** 显示名（aria-label / tooltip）；由贡献方提供，跟随语言。 */
  readonly label: string
}

/**
 * 按 `order` 排序（同序时按 id 字典序，保证稳定、跨渲染可复现）。
 *
 * @param entries - 槽账本投影（可能乱序）。
 * @returns 新数组，升序。
 */
export function orderPaneEntries(entries: readonly PanelPaneEntry[]): PanelPaneEntry[] {
  return [...entries].sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))
}

/**
 * 决定当前展示哪一页。
 *
 * - 「上次用到的那一页」还在 → 用它（会话态保留）；
 * - 它不在（插件被关掉、本批次还没贡献、旧布局指向未实现的页）→ 退到**第一页**；
 * - 一页都没有 → `undefined`（壳给空状态提示，不白屏）。
 *
 * @param entries - 已排序的页列表。
 * @param remembered - 上次记住的页 id。
 * @returns 应激活的页 id。
 */
export function resolveActivePaneId(
  entries: readonly PanelPaneEntry[],
  remembered: string | undefined,
): string | undefined {
  if (remembered !== undefined && entries.some((entry) => entry.id === remembered)) return remembered
  return entries[0]?.id
}

/** 图标列接受的按键。 */
const NAVIGATION_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'])

/**
 * 方向键 / Home / End → 新的焦点下标（首尾循环）。
 *
 * 竖向 tablist 的惯例：↑/↓（←/→ 同义，容错）移动焦点，Home/End 跳首尾；焦点移动
 * **不等于**激活 —— 激活留给 Enter/Space（页面很重，扫过一圈不该把每页都挂起来）。
 *
 * @param key - 按键的 `key`。
 * @param current - 当前焦点下标（越界时按 0 处理）。
 * @param count - 页数。
 * @returns 新下标；不处理的键 / 没有页时为 `undefined`。
 */
export function nextPaneIndex(key: string, current: number, count: number): number | undefined {
  if (count <= 0 || !NAVIGATION_KEYS.has(key)) return undefined
  const index = current >= 0 && current < count ? current : 0
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  const backwards = key === 'ArrowUp' || key === 'ArrowLeft'
  return (index + (backwards ? -1 : 1) + count) % count
}

/**
 * keep-alive 的访问集合：激活过的页都留在树上（只隐藏，不卸载）。
 *
 * 这是「切图标不丢状态」的机制本体：页面第一次激活时进集合，之后切走只是
 * `visibility: hidden`，滚动容器与组件 state 都还在。React 侧把它当 state 用，
 * 这里保持纯函数以便单测（仓库没有 jsdom，事件级测试没有通道）。
 *
 * @param visited - 已访问页 id 集合。
 * @param activeId - 当前激活页。
 * @returns 新集合；`activeId` 已在集合里或为 undefined 时返回原引用。
 */
export function nextVisited(visited: ReadonlySet<string>, activeId: string | undefined): ReadonlySet<string> {
  if (activeId === undefined || visited.has(activeId)) return visited
  return new Set(visited).add(activeId)
}
