/**
 * 搜索数据源的**注册表** —— 页签由它决定，壳不认识任何具体数据源。
 *
 * ## 为什么是一个模块级单例
 *
 * 注册发生在 `apply()`（根作用域 effect）里，消费发生在覆盖层组件里，两边不在
 * 同一棵 React 树。注册表在根上下文上 `provide('devtoolsSearch', registry)`，
 * 其它插件（将来的 endpoints / actions）`ctx.inject(['devtoolsSearch'])` 之后
 * 也能往同一份注册表里加页签 —— 所以必须是**同一个实例**，不能每次调用新建。
 *
 * ## 稳定性约定
 *
 * - 重复 `id` 注册**直接抛**：这是开发期错误（两个数据源抢同一个页签），
 *   静默覆盖会让其中一个永远不生效，界面也不报错。
 * - `contributors()` 返回**稳定快照**（只在注册/注销时换引用）且按 `order`
 *   排序。`useSyncExternalStore` 要求 getSnapshot 在无变化时返回同一个引用，
 *   否则每帧重渲染；展示顺序也只由 `order` 决定，**不看注册顺序**。
 * - 注销返回的 disposer 幂等；注销后快照会换引用并通知订阅者（页签自动消失）。
 */
import { useSyncExternalStore } from 'react'
import type { SearchContributor } from '@zhangzhian/dsh-ide-shared/search'

/** 搜索数据源注册表。 */
export interface SearchRegistry {
  /**
   * 注册一个数据源。
   *
   * @param contributor - 页签 = 数据源。
   * @returns 注销函数（幂等）。
   * @throws {Error} `id` 重复时。
   */
  register(contributor: SearchContributor): () => void
  /**
   * 订阅注册表变化。
   *
   * @param listener - 变化回调。
   * @returns 取消订阅。
   */
  subscribe(listener: () => void): () => void
  /**
   * 当前全部数据源（稳定快照，按 `order` 排序）。
   *
   * @returns 只读数组。
   */
  contributors(): readonly SearchContributor[]
  /**
   * 按 id 找一个数据源。
   *
   * @param id - contributor id。
   * @returns 数据源；没注册时 `undefined`。
   */
  get(id: string): SearchContributor | undefined
}

/**
 * 按 `order` 排序（同 order 时按 id 兜底，保证顺序确定）。
 *
 * @param left - 数据源。
 * @param right - 数据源。
 * @returns 比较结果。
 */
function byOrder(left: SearchContributor, right: SearchContributor): number {
  if (left.order !== right.order) return left.order - right.order
  return left.id.localeCompare(right.id)
}

/**
 * 造一个注册表。
 *
 * 导出工厂而不只导出单例：单测需要互相隔离的实例（注册 / 注销 / 重复 id），
 * 而运行时用的是 {@link searchRegistry}。
 *
 * @returns 空注册表。
 */
export function createSearchRegistry(): SearchRegistry {
  /** 已注册的数据源（插入顺序不重要，快照按 order 排）。 */
  const registered = new Map<string, SearchContributor>()
  /** 稳定快照：只在变化时重算。 */
  let snapshot: readonly SearchContributor[] = Object.freeze([])
  const listeners = new Set<() => void>()

  /** 重算快照并通知。 */
  const changed = (): void => {
    snapshot = Object.freeze([...registered.values()].sort(byOrder))
    for (const listener of [...listeners]) listener()
  }

  return {
    register(contributor) {
      if (registered.has(contributor.id)) {
        throw new Error(`搜索数据源 id 重复：${contributor.id}`)
      }
      registered.set(contributor.id, contributor)
      changed()
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        registered.delete(contributor.id)
        changed()
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    contributors() {
      return snapshot
    },
    get(id) {
      return registered.get(id)
    },
  }
}

/**
 * 运行时唯一的注册表。
 *
 * `client/index.tsx` 既用它注册内置数据源，也把它 `provide('devtoolsSearch')`
 * 给兄弟插件；覆盖层直接读它。
 */
export const searchRegistry = createSearchRegistry()

/**
 * React 版本：订阅数据源集合（页签栏随注册 / 注销重渲染）。
 *
 * @returns 按 `order` 排序的只读快照。
 */
export function useSearchContributors(): readonly SearchContributor[] {
  return useSyncExternalStore(searchRegistry.subscribe, searchRegistry.contributors, searchRegistry.contributors)
}
