/**
 * 开发面板底部状态条右侧的**状态项注册表**。
 *
 * 状态条不是「任务中心专用」：IDEA 的同一条底边还放分支、编码、缩进、行列号等
 * 完全不同的东西。这里把「谁的图标、什么标题、点了做什么」收成一个很小的注册
 * 面，任务进度（左侧）和语言服务（内置右侧项）之外的类型可以各占一格，不需要
 * 改状态条组件。
 *
 * ## 为什么是模块级注册表
 *
 * 贡献方是别的 bundle，只能通过 `devtoolsWorkbench` 服务拿到 `registerStatusItem`；
 * 状态条组件在另一个模块里订阅同一份注册表。和页签注册表（`panes.tsx`）同一
 * 先例，但不复用它的类型：那个服务依赖 icons，状态项只需要一个最小图标形状。
 */
import type { ComponentType } from 'react'

/** 状态项图标的形状（平台图标 / 自绘字形都满足）。 */
export interface StatusItemIconProps {
  readonly size?: number
  readonly className?: string
}

/** 一个可注册的状态项。 */
export interface WorkbenchStatusItem {
  /** 稳定 id（也用于去重）。 */
  readonly id: string
  /** 右侧排序，小的靠左。 */
  readonly order: number
  /** 图标组件（渲染尺寸由状态条决定）。 */
  readonly icon: ComponentType<StatusItemIconProps>
  /** 悬停 / 无障碍名称（每次求值，跟随语言切换）。 */
  readonly title: () => string
  /**
   * 图标色调。`busy` 用品牌色 + 呼吸点；`error` 用错误色；`idle` 用三级文字色。
   */
  readonly tone?: () => 'idle' | 'busy' | 'error'
  /** 图标右侧的小计数（例如未读问题数）。省略 = 不画。 */
  readonly badge?: () => string | undefined
  /** 点击动作。省略 = 只展示，不可点。 */
  readonly run?: () => void
}

/** id → 注册项。 */
const items = new Map<string, WorkbenchStatusItem>()

/** 排序后的快照（只在注册表变化时换引用）。 */
let snapshot: readonly WorkbenchStatusItem[] = []

/** 订阅者。 */
const listeners = new Set<() => void>()

/** 重新排序并通知。 */
function emit(): void {
  snapshot = [...items.values()].sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))
  for (const listener of [...listeners]) listener()
}

/**
 * 注册一个状态项。
 *
 * @param item - 状态项定义。
 * @returns 退订函数。
 */
export function registerStatusItem(item: WorkbenchStatusItem): () => void {
  items.set(item.id, item)
  emit()
  return () => {
    if (items.get(item.id) !== item) return
    items.delete(item.id)
    emit()
  }
}

/**
 * 订阅注册表变化。
 *
 * @param listener - 回调。
 * @returns 退订。
 */
export function subscribeStatusItems(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * 通知状态条重新求值各状态项的 `title` / `tone` / `badge`。
 *
 * 状态项的值可以是实时读数（分支名、问题数）；贡献方在值变化时调用它，状态条
 * 才会重渲染。注册 / 退订已经会自动通知，这个入口只给「值变了」用。
 */
export function notifyStatusItems(): void {
  emit()
}

/**
 * 当前快照（引用稳定）。
 *
 * @returns 按 order 排序的状态项。
 */
export function statusItemsSnapshot(): readonly WorkbenchStatusItem[] {
  return snapshot
}

/** 清空（只有测试用）。 */
export function resetStatusItems(): void {
  items.clear()
  emit()
}
