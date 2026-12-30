/**
 * Maven 模块树的 **APG tree 键盘导航纯函数**（B10 非阻塞遗留 #1/#2 收口）。
 *
 * ## 为什么单独一份纯函数
 *
 * 树是四类行拼出来的（模块 / 分组 / phase·插件 / 依赖），还带折叠与依赖虚拟化
 * （只渲染视口 ± 缓冲）。真正的方向键处理只能基于**当前 DOM 里实际渲染出来的行**
 * 做（见 `maven-pane.tsx` 的 `treeNavItemsOf`），但「怎么走」这件事本身是纯逻辑：
 * 给定一份视觉顺序的行列表，`ArrowUp/Down/Home/End` 落到哪一行、
 * `ArrowRight/Left` 是展开、折叠、还是把焦点移进子级 / 回父级 —— 全部在这里，
 * 可以脱离浏览器单测（`test/client/maven-tree-nav.test.mjs`）。
 *
 * 行列表的约定（与 `treeNavItemsOf` 一致）：
 * - **数组顺序 = 视觉顺序**（深度优先前序：父行后面紧跟它的可见子行）；
 * - `level` 是 1-based 的 `aria-level`；父级 = 前面最近的 `level` 更小的行；
 * - `hasChildren` = 这一行**会展开出子行**（ARIA 上是 `aria-expanded` 是否存在），
 *   与「当前是否展开」分开 —— 折叠的父行也要能用 Right 展开。
 *
 * ## 和 APG tree pattern 的对应
 *
 * - `ArrowUp/Down`：前/后一行，**只移动焦点、不改选中**（选中是 Enter/Space 的事）；
 * - `ArrowRight`：折叠的父行 → 展开；已展开的父行 → 焦点进第一个子行；叶子 → 不动；
 * - `ArrowLeft`：已展开的父行 → 折叠；折叠/叶子 → 焦点回父行（没有父行就不动）；
 * - `Home/End`：第一行 / 最后一行（当前渲染集合内的首尾）。
 */

/** 全部行种类（`treeRowKeyParts` 与测试共用，别再抄一份字面量）。 */
const TREE_ROW_KINDS = ['module', 'group', 'goal', 'plugin', 'repository', 'dep'] as const

/**
 * 树行种类。
 *
 * 编码进 `data-tree-key`，键盘处理据此决定 Right/Left 该调哪个展开回调
 * （模块 / 分组 / 依赖子树各有一套状态）。
 */
export type TreeRowKind = (typeof TREE_ROW_KINDS)[number]

/**
 * key 的分隔符。
 *
 * ⚠️ 不用 `:`：模块目录是工作区相对路径、目标 id 里也可能有冒号；用 NUL 保证
 * 分段不会被内容撞开（分组折叠 key 已经在用同一个约定）。
 */
const SEPARATOR = '\u0000'

/**
 * 编码一行树行的稳定 key。
 * @param kind - 行种类。
 * @param parts - 该种类自己的分段（模块目录 / 分组 id / 目标 id / 依赖 key）。
 * @returns 形如 `module\u0000order-service` 的 key。
 */
export function treeRowKey(kind: TreeRowKind, ...parts: readonly string[]): string {
  return [kind, ...parts].join(SEPARATOR)
}

/**
 * 解码 {@link treeRowKey}。
 * @param key - 行 key。
 * @returns 种类与分段；不是本模块编出来的 key 时返回 undefined。
 */
export function treeRowKeyParts(key: string): { readonly kind: TreeRowKind; readonly parts: readonly string[] } | undefined {
  const [kind, ...parts] = key.split(SEPARATOR)
  if (!TREE_ROW_KINDS.includes(kind as TreeRowKind)) return undefined
  return { kind: kind as TreeRowKind, parts }
}

/** 一行参与键盘导航的最小信息。 */
export interface TreeNavItem {
  /** 行 key（`data-tree-key`）。 */
  readonly key: string
  /** 1-based 层级（`aria-level`）。 */
  readonly level: number
  /** 这一行会不会展开出子行（不是「当前是否展开」）。 */
  readonly hasChildren: boolean
  /** 当前是否展开（`aria-expanded === 'true'`）。 */
  readonly expanded: boolean
}

/** ArrowUp/Down/Home/End 的方向。 */
export type TreeStep = 'up' | 'down' | 'home' | 'end'

/**
 * 找当前行的下标。
 * @param items - 行列表。
 * @param key - 当前行 key。
 * @returns 下标；不在列表里时为 -1。
 */
function indexOf(items: readonly TreeNavItem[], key: string): number {
  return items.findIndex((item) => item.key === key)
}

/**
 * `ArrowUp/Down/Home/End` 的目标行。
 *
 * 越界时返回 undefined（焦点留在原地，不循环 —— APG 的树不做循环）。
 * @param items - 行列表（视觉顺序）。
 * @param currentKey - 当前行 key。
 * @param step - 方向。
 * @returns 目标行 key；没有可去的地方时 undefined。
 */
export function treeStepKey(items: readonly TreeNavItem[], currentKey: string, step: TreeStep): string | undefined {
  const index = indexOf(items, currentKey)
  if (index === -1) return undefined
  if (step === 'home') return items[0]?.key
  if (step === 'end') return items[items.length - 1]?.key
  const target = step === 'up' ? items[index - 1] : items[index + 1]
  return target?.key
}

/** Right/Left 的结论：展开或折叠一行，或者把焦点移到另一行。 */
export type TreeBranchTarget =
  | { readonly action: 'expand' }
  | { readonly action: 'collapse' }
  | { readonly action: 'focus'; readonly key: string }

/**
 * `ArrowRight` / `ArrowLeft` 的结论。
 *
 * Right：折叠的父行 → `expand`；已展开的父行 → `focus` 第一个子行；叶子 → undefined。
 * Left：已展开的父行 → `collapse`；折叠/叶子 → `focus` 前面最近的父行；没有 → undefined。
 * @param items - 行列表（视觉顺序）。
 * @param currentKey - 当前行 key。
 * @param direction - right / left。
 * @returns 结论；当前行不动时 undefined。
 */
export function treeBranchTarget(
  items: readonly TreeNavItem[],
  currentKey: string,
  direction: 'right' | 'left',
): TreeBranchTarget | undefined {
  const index = indexOf(items, currentKey)
  if (index === -1) return undefined
  const current = items[index]
  if (current === undefined) return undefined

  if (direction === 'right') {
    if (!current.hasChildren) return undefined
    if (!current.expanded) return { action: 'expand' }
    // 已展开：DOM 顺序里紧跟其后的更深一行就是第一个子行。
    const child = items.slice(index + 1).find((item) => item.level > current.level)
    return child === undefined ? undefined : { action: 'focus', key: child.key }
  }

  if (current.hasChildren && current.expanded) return { action: 'collapse' }
  // 折叠/叶子：前面最近的更浅一行就是父行（模块树是深度优先前序）。
  const parent = items
    .slice(0, index)
    .reverse()
    .find((item) => item.level < current.level)
  return parent === undefined ? undefined : { action: 'focus', key: parent.key }
}

/**
 * 整棵树同一时刻应该带 `tabIndex=0` 的行（roving tabindex）。
 *
 * 焦点行还在列表里就保持它；被折叠藏掉/第一次渲染时归位到第一行。
 * @param items - 行列表（视觉顺序）。
 * @param activeKey - 当前 roving 行（可能指向已经不可见的行）。
 * @returns 唯一 tabIndex=0 的行 key；空树时 undefined。
 */
export function treeRovingKey(items: readonly TreeNavItem[], activeKey: string | undefined): string | undefined {
  if (activeKey !== undefined && indexOf(items, activeKey) !== -1) return activeKey
  return items[0]?.key
}
