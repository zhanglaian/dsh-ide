/**
 * 开发面板正文的**运行期数据源**：把槽账本（`devtools.panel.pane`）投影成
 * 图标列要的有序页列表。
 *
 * ## 为什么是模块级配置，而不是注册时注入的 `inject` 面
 *
 * 正文是注册进 `sidebar.right.pane.tab` 的条目，那个槽**自带** slot 级注入面
 * （`useTabInfo`）。平台/类型上注册条目的 `inject` 是「registrant 的业务面」，再叠
 * 一层 hooks 容易和槽级注入的 `hooks` 撞类型；而仓库里已有的做法就是像
 * `configureWorkbench()` 这样在 `apply()` 里配一次模块级运行期（`Workbench` 组件
 * 本身就这么拿配置）。
 *
 * 这里只存**函数**，不存 React 组件，也不跨 bundle —— 贡献方永远只通过槽名通信。
 */
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import { PANE_SLOT } from './contract.js'
import { orderPaneEntries, type PanelPaneEntry } from './rail.js'

/** 槽账本里一行（只声明本模块真正读的字段，避免绑死平台的完整类型）。 */
export interface PanelSlotRow {
  readonly options: {
    readonly id?: string | undefined
    readonly order?: number | undefined
    readonly label?: string | (() => string) | undefined
  }
}

/** 槽账本的最小结构面（`ctx.slots` 满足它）。 */
export interface PanelSlotRegistry {
  entriesOfSlot(key: string): readonly PanelSlotRow[]
  getVersion(key: string): number
  subscribe(key: string, listener: () => void): () => void
}

/** locale 服务的最小结构面（切语言时重算 label）。 */
export interface PanelLocale {
  getSnapshot(): { readonly revision: number }
  subscribe(listener: () => void): () => void
}

/** 面板正文从运行期读的东西。 */
export interface PanelRuntime {
  /** 当前有序页列表（引用稳定：没变过就是同一个数组，`useSyncExternalStore` 需要）。 */
  readonly getSnapshot: () => readonly PanelPaneEntry[]
  /** 订阅「页列表变了」。 */
  readonly subscribe: (listener: () => void) => () => void
}

/**
 * 造面板运行期：槽账本 + locale revision → 有序页投影。
 *
 * 缓存键是「槽版本号 + 语言 revision」：只有这两样变了才重建数组，否则每次
 * `getSnapshot` 都返回同一个引用（否则 uSES 会每帧重渲染）。
 *
 * @param source - 槽注册表与 locale 服务。
 * @returns 运行期。
 */
export function createPanelRuntime(source: { readonly slots: PanelSlotRegistry; readonly locale: PanelLocale }): PanelRuntime {
  let version = -1
  let revision = -1
  let panes: readonly PanelPaneEntry[] = []

  return {
    getSnapshot: () => {
      const nextVersion = source.slots.getVersion(PANE_SLOT)
      const nextRevision = source.locale.getSnapshot().revision
      if (nextVersion === version && nextRevision === revision) return panes
      version = nextVersion
      revision = nextRevision
      panes = orderPaneEntries(
        source.slots
          .entriesOfSlot(PANE_SLOT)
          .map((row) => ({
            id: row.options.id ?? '',
            order: row.options.order ?? 0,
            label: resolveSlotLabel(row.options.label) ?? '',
          }))
          .filter((pane) => pane.id !== ''),
      )
      return panes
    },
    subscribe: (listener) => {
      const offLedger = source.slots.subscribe(PANE_SLOT, listener)
      const offLocale = source.locale.subscribe(listener)
      return () => {
        offLedger()
        offLocale()
      }
    },
  }
}

/** 当前生效的运行期（`apply()` 里配一次）。 */
let runtime: PanelRuntime | undefined

/**
 * 配好运行期（`apply()` 调用；卸载时传 `undefined` 复原，避免热重载后指向旧槽）。
 *
 * @param next - 运行期。
 */
export function configurePanelRuntime(next: PanelRuntime | undefined): void {
  runtime = next
}

/**
 * 取运行期。
 *
 * @returns 运行期；没配置说明接线错了，直接抛（面板是唯一入口，静默空列表比崩更难查）。
 */
export function panelRuntime(): PanelRuntime {
  if (runtime === undefined) throw new Error('dev-panel: 运行期未配置（apply() 必须先 configurePanelRuntime）')
  return runtime
}

// ───────────────── 主面板 renderSlot 桥（compat alias 用，票 04） ─────────────────
//
// 旧 `devtools-git` 页签的 compat alias 要渲染**同一个开发面板**（固定到 Git 页），
// 但子槽 `devtools.panel.pane` 只能由**一个**父注册声明（平台会拒绝重复声明），
// 所以 alias 正文拿不到自己的 `renderSlot`。这里由主面板正文渲染时把它的
// `renderSlot` 捕获下来，alias 借来用 —— alias 只是迁移窗口里的过渡壳
// （迁移动作通常在同一拍就把旧页签关掉），拿不到时返回 null 即可（不白屏报错）。

/** 主面板的 renderSlot 函数（只声明本模块用到的调用形状）。 */
export type CapturedPanelRenderSlot = (
  key: string,
  owner: { readonly useTabInfo?: unknown; readonly tabInfo?: unknown },
  options: { readonly only: string },
) => unknown

let capturedRenderSlot: CapturedPanelRenderSlot | undefined

/**
 * 捕获 / 释放主面板的 renderSlot。
 * @param renderSlot - 主面板正文注册拿到的子槽渲染函数；undefined = 释放。
 */
export function capturePanelRenderSlot(renderSlot: CapturedPanelRenderSlot | undefined): void {
  capturedRenderSlot = renderSlot
}

/**
 * 取主面板捕获的 renderSlot（alias 用）。
 * @returns 渲染函数；主面板还没挂载过时为 undefined。
 */
export function panelRenderSlot(): CapturedPanelRenderSlot | undefined {
  return capturedRenderSlot
}
