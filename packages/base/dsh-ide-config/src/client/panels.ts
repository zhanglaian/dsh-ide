/**
 * 「IDE 配置」节面板子槽（`ide.config.panel`）的**账本投影**：哪些节 id 注册了
 * 自定义面板。
 *
 * ## 为什么页面需要它
 *
 * 有些节只有面板、没有普通字段（文件、键盘映射、启动管理、环境与工具链、语言
 * 服务都会这样注册）。页面原来按"字段为空"显示「这一节没有可配置项」，结果它和
 * 面板同时出现，很怪。空态应当是**既无字段、又无面板**时才出现。
 *
 * ## 为什么不能看 `renderSlot` 的返回值
 *
 * 列表槽没有条目时返回的是一个空 `Fragment`（不是 `null`），拿它判"有没有面板"
 * 永远为真。所以这里按槽账本投影出 id 集合，页面再按节 id 查。
 *
 * ## 为什么是 HostObservable
 *
 * 面板由别的 bundle 后注册，页面必须跟着刷新。`getSnapshot` 返回稳定引用
 * （uSES 语义），只有槽版本变了才重建数组。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { HostObservable, SlotMap } from '@deepseek-ai/dsh-client-ui-slots'

/**
 * 节面板子槽 → 已注册的节 id 集合。
 *
 * @param ctx - 客户端根上下文（读 `ctx.slots`）。
 * @param slot - 节面板子槽名（入口把 `PANEL_SLOT` 传进来）。
 * @returns 给注册方 `inject.hooks.panels` 用的可观察投影（组件侧会变成 `usePanels`）。
 */
export function createPanelIdsHook(ctx: Context, slot: keyof SlotMap & string): HostObservable<readonly string[]> {
  let version = -1
  let ids: readonly string[] = Object.freeze([])

  return {
    getSnapshot: () => {
      const nextVersion = ctx.slots.getVersion(slot)
      if (nextVersion !== version) {
        version = nextVersion
        ids = Object.freeze(
          ctx.slots
            .entries(slot)
            .map((entry) => entry.options.id ?? '')
            .filter((id) => id !== ''),
        )
      }
      return ids
    },
    subscribe: (listener: () => void) => ctx.slots.subscribe(slot, listener),
  }
}
