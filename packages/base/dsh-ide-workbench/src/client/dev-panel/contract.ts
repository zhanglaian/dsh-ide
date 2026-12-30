/**
 * 开发面板的**跨包契约**。
 *
 * 一个面板壳，多个贡献方（文件 / Git / Maven / 运行…）分属不同 bundle。浏览器里
 * 能 `require` 的只有平台那 9 个种子模块，所以跨 bundle 只能靠**槽名字符串** +
 * 平台槽账本通信 —— 和「开发工具」设置页的 `devtools.settings.tab` 是同一个先例。
 *
 * 三个东西在这里一次定死：
 *
 * 1. **右栏 kind = `devtools-panel`**：开发面板是自己的页签类型，**不接管**平台
 *    内置的 `files` kind —— 那个 kind 是 DSH 自带的「文件」页签，接管它会把右栏
 *    引导列表里的文件入口一起顶掉。老会话里持久化的 `files` 页签交还给平台。
 * 2. **子槽 = `devtools.panel.pane`**：贡献方往这个会话级 `list` 槽注册一页。
 * 3. **一页的 props**：`sessionId`（槽框架按 session 作用域自动注入）+ `useTabInfo`
 *    （壳把自己从 `sidebar.right.pane.tab` 注入面拿到的 hook 工厂原样传下去）。
 *    `useTabInfo` 必须原样传**工厂**而不是调用结果 —— 它是 hook，必须由正文组件
 *    自己无条件调用（React 规则）。
 */
import type { SidebarRightTabInfo, UseSidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'

/**
 * 开发面板占用的右栏页签 kind。
 *
 * ★ 必须是自己的 kind：平台的 `files` 是内置「文件」页签的类型，`extension`
 *   优先级会把它顶掉（引导列表、页签正文、标题一起消失）。用自己的 kind 之后
 *   两个入口并存：DSH 的「文件」浏览 + 我们的「IDE」开发面板。
 */
export const PANEL_TAB_KIND = 'devtools-panel'

/**
 * 贡献方注册内容页的子槽名。
 *
 * 由面板壳在注册 `sidebar.right.pane.tab` 正文时**声明**（`children` 表）；壳没装
 * 时贡献方的 `slots.inject` 静默不执行 —— 那是设计（每个包都能独立安装）。
 */
export const PANE_SLOT = 'devtools.panel.pane'

/**
 * 贡献方注册页**角标**（rail 图标上的小计数）的子槽名（票 05）。
 *
 * ## 为什么是独立子槽，而不是 pane 注册选项里的 `badge?: () => number`
 *
 * 平台的 `slots.register` 只把已知字段（key / id / order / label / priority）
 * 存进槽账本，**自定义字段会在这里被丢掉** —— 不 import 平台实现也知道这一点
 * （`StoredEntry.options` 的形状就是那几个字段）。所以数值 thunk 根本传不到壳里。
 *
 * 角标又必须**跟着数据变化重渲染**（诊断每 3s 一轮），因此正确的形状是：
 * 贡献方注册一个最小 React 组件，组件自己订阅数据源；壳只负责把它放进对应页的
 * rail 按钮。这样壳不需要知道"问题数"从哪来，也不需要第二套通知通道。
 *
 * ## 兼容
 *
 * - **旧壳**（没声明这个子槽）→ 贡献方的 `slots.inject` 静默不执行，表现与票前
 *   完全一致；
 * - **旧贡献方**（不注册角标）→ 壳对每个页的 `renderSlot` 得到空（fallback = null），
 *   不画角标；
 * - 没有任何必须传的字段：纯加法能力。
 */
export const PANE_BADGE_SLOT = 'devtools.panel.badge'

/**
 * 角标组件从壳这边拿到的 props（keyed 子槽的 owner）。
 *
 * 一个组件可以服务多页（按 `paneId` 区分）—— 今天 files 只给 `problems` 注册，
 * 但契约为将来（Git 变更数 / 运行中数量）留了位置。
 */
export interface PanelPaneBadgeOwnerProps {
  /** 角标所属的页 id（与注册时的 `key` 对应）。 */
  readonly paneId: string
}

/** 面板页 id（贡献方注册时写的 `id`；壳只对 files/git/maven/run 认图标）。 */
export type PanelPaneId = string

/** 面板自己知道语义的页 id（贡献方按约定写这些 id，图标/默认页据此决定）。 */
export const PANE_IDS = {
  files: 'files',
  git: 'git',
  maven: 'maven',
  gradle: 'gradle',
  run: 'run',
} as const

/** 扮演面板页的组件拿到的 props 里，**壳这一侧**注入的部分。 */
export interface PanelPaneOwnerProps {
  /**
   * 平台注入给右栏页签正文的 `useTabInfo` 工厂（`sidebar.right.pane.tab` 的
   * `inject.hooks.tabInfo`）。
   *
   * 文件面板用它拿 `tab.actions.openResource` 与 `sidebar.fullscreen`；拿不到时
   * 要能降级（写成可选）。
   */
  readonly useTabInfo?: UseSidebarRightTabInfo | undefined
  /**
   * 壳已经取过一次的**页签实时信息**（`useTabInfo()` 的结果快照）。
   *
   * 里面有 `tab.actions.openResource`（右栏全屏 / 空白会话时点文件走平台资源导航）
   * 与 `sidebar.fullscreen`。文件页现在仍自己调 `useTabInfo` 工厂拿这两样；
   * 这个快照是壳这一侧**明示**交出去的同一份能力，贡献方不必再穿透注入面。
   */
  readonly tabInfo?: SidebarRightTabInfo | undefined
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /**
     * 开发面板里的一页。
     *
     * `list` + `session`：一页一条、按 `order` 排、绑当前会话（贡献方不用自己
     * 处理会话切换，槽框架按 session 代数重挂）。
     */
    'devtools.panel.pane': {
      kind: 'list'
      scope: 'session'
      owner: PanelPaneOwnerProps
    }
    /**
     * 开发面板 rail 上一页的角标（票 05，keyed by 页 id）。
     *
     * - `inline: true`：角标画在 rail 的 `<button>` 里，渲染锚点必须是 `span`
     *   —— `<button>` 里放 `<div>` 是非法 HTML；
     * - `session`：角标跟着会话（诊断按会话取）；
     * - 没有注册项的页 = 没有角标，壳什么都不画。
     */
    'devtools.panel.badge': {
      kind: 'keyed'
      scope: 'session'
      inline: true
      owner: PanelPaneBadgeOwnerProps
    }
  }
}
