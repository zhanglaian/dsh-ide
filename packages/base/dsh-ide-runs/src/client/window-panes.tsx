/**
 * 底部工具窗（pass3 票 01 重构后）：**运行 / 调试 / 构建**三个窗口。
 *
 * ## 结构（IDEA 的三段式，票 01）
 *
 * ```
 * 会话页签（一个运行配置一个，带状态点）
 * 工具栏（运行窗 / 构建窗：启动或重启 / 调试 / 停止 / 热更新；调试窗：启动调试或重启 / 停止 / 调试控制）
 * 视图页签（调试窗 = 线程与变量 / 控制台；运行 / 构建只有控制台 → 不画）
 * 当前会话 × 当前视图的内容
 * ```
 *
 * 工作台的 `WindowShell` 只剩**面板容器**；「当前槽位名 + 状态点」的窗口头与
 * 窗口内的槽位列表行（含计数 chip）已随 pass3 票 01 **删除**（spec §C）——
 * 状态信息归到会话页签的状态点上。
 *
 * ## 分工
 *
 * - **壳**（`dsh-ide-workbench`）负责页签条、固定顺序、自动开窗抑制、槽位
 *   记忆，以及共用的面板容器 `WindowShell`；
 * - **内容**（本包）负责：
 *   1. 把 `runs/live` + **启动尝试**（`launch-attempts.ts`）按 `routing.ts` 的路由表
 *      分到三个窗口；
 *   2. 窗口内按**槽位键**分组 → 窗口会话 → 会话页签（`session-view-model.ts`），
 *      记住自己最后选中的槽位；attempt 态换成「重试 / 打开运行配置」工具条 +
 *      失败原因只写进控制台正文（不再画失败条 / 重试按钮）；
 *   3. 槽位右键菜单的「添加到服务 / 从服务移除」（迁到会话页签上）。
 *
 * 跨 bundle 不能 import 组件，所以 `WindowShell` 与字形都从 `devtoolsWorkbench`
 * 服务面拿（和 `icons` 同一套路）。旧版工作台没有这些成员时这三个 pane **整体
 * 不注册**（只剩「服务」），而不是注册出点开就崩的窗口 —— 这是本包对工作台的
 * 既有可选依赖纪律（见 `index.tsx` 里 `devtoolsWorkbench` 的动态 inject）。
 */
import { useMemo, useState, type ComponentType, type MouseEvent, type ReactNode } from 'react'
import type { LaunchConfig } from '../launch/contract.js'
import { configIdOfSlot } from '../routing.js'
import { useLaunchAttempts } from './launch-attempts.js'
import { useLaunchConfigs } from './launch-store.js'
import { useLiveRuns } from './live-store.js'
import { PaneContextMenu, type PaneMenuItem } from './pane-menu.js'
import { windowActivityOf } from './run-routing.js'
import { membershipMenuItems, toggleServiceMember } from './service-membership.js'
import { setWindowSlotKey, useWindowSlotKey } from './window-slot.js'
import { SlotToolbar, ToolbarNotice } from './debug-view/slot-toolbar.js'
import { useSlotControls } from './debug-view/use-slot-controls.js'
import { SessionView } from './session-view.js'
import { useSessionTabs } from './session-tabs.js'
import { sessionViewsOf } from './session-views.js'
import { IconCloseOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  activeSessionKeyOf,
  windowSessionsOf,
  type SessionWindowId,
  type WindowSession,
} from './session-view-model.js'
import { t } from './locale/index.js'

/**
 * 窗口面板容器的输入（与工作台 `WindowShellProps` 结构一致；跨 bundle 只能按
 * 结构声明）。
 *
 * ★ pass3 票 01：`slotName` / `status` / `console` 三个输入**删除**了 —— 重复的
 *   窗口头与底部分栏都归会话视图所有，容器不再知道槽位或状态。
 */
export interface WindowShellProps {
  /** 窗口 id（`run` / `debug` / `build`）。 */
  readonly windowId: string
  /** 窗口全部内容（本包渲染的 `SessionView`）。 */
  readonly children?: ReactNode | undefined
}

/** 工具窗图标组件（平台 / 自绘同形：`{ size?, className? }`）。 */
type WindowPaneIcon = ComponentType<{ readonly size?: number | undefined; readonly className?: string | undefined }>

/**
 * 本包注册的三个窗口（服务窗由 `services-pane.tsx` 单独注册，不在 `WINDOW_PANES` 里）。
 *
 * ★ 它与 {@link SessionWindowId} 的区别很重要：会话视图的 id 还包含 `services`
 *   （票 03 服务窗右侧复用同一份视图），但 `registerWindowPanes()` 只装这三个。
 */
type PaneWindowId = Exclude<SessionWindowId, 'services'>

/** 一个底部工具窗的定义（本包贡献的三个）。 */
interface WindowPaneDefinition {
  /** 注册表 id。 */
  readonly id: PaneWindowId
  /** 注册表 order（页签条顺序由壳的固定表定，order 只用于「＋」菜单）。 */
  readonly order: number
  /** 标题文案键（8 语字典）。 */
  readonly titleKey: 'window.run' | 'window.debug' | 'window.build'
}

/**
 * 本包注册的三个底部窗口。
 *
 * order 91/92/93（服务保持 95）：与 spec §D 的「运行 / 调试 / 构建 / 服务」一致。
 * 页签条的**固定顺序**由工作台的 `WINDOW_TAB_IDS` 决定，不靠这里的 order ——
 * order 只影响「＋」菜单里的排列。
 */
const WINDOW_PANES: readonly WindowPaneDefinition[] = [
  { id: 'run', order: 91, titleKey: 'window.run' },
  { id: 'debug', order: 92, titleKey: 'window.debug' },
  { id: 'build', order: 93, titleKey: 'window.build' },
]

/**
 * 本文件用到的工作台服务面（结构声明）。
 *
 * 全部按寄存器的最小面写；`WindowShell` / `icons.debug` / `icons.build` 是票 04
 * 才有的成员，旧工作台缺任何一个就整体拒装（见文件头）。
 */
export interface WindowPanesWorkbench {
  /** 注册一个 pane。 */
  readonly registerPane: (pane: {
    readonly id: string
    readonly title: () => string
    readonly icon: WindowPaneIcon
    readonly order: number
    readonly Component: (props: { readonly sessionId: string }) => ReactNode
    /**
     * 页签状态点（二轮票 03）：未聚焦的窗口有后台活动时，工作台按这个值画点。
     * 旧版工作台没有这个成员时忽略（只是没有点，不影响开窗）。
     */
    readonly status?: ((sessionId: string) => 'running' | 'failed' | undefined) | undefined
  }) => () => void
  /** 共用窗口面板容器（票 04 起；pass3 票 01 起只剩容器语义）。 */
  readonly WindowShell?: ComponentType<WindowShellProps> | undefined
  /** 工作台自带字形（票 04 起多了 `debug` / `build`）。 */
  readonly icons?:
    | {
        readonly run?: WindowPaneIcon | undefined
        readonly debug?: WindowPaneIcon | undefined
        readonly build?: WindowPaneIcon | undefined
      }
    | undefined
}

/**
 * 一个窗口的主体：会话页签 + 工具栏 + 视图页签 + 内容。
 *
 * 选中会话来自工作台的会话内记忆（票 04 的 `windowSlot`），没有记忆 / 记忆失效
 * 时**兜底**选最新的存活会话 —— 兜底只渲染、不回写（二轮票 03）；写记忆只发生
 * 在用户动作启动（`routeLaunchedRun`）和用户点选会话页签时（下面的 onSelect）。
 *
 * @param props - 会话 / 窗口 id / 骨架组件。
 * @returns 骨架节点。
 */
function WindowBody({
  sessionId,
  windowId,
  Shell,
}: {
  readonly sessionId: string
  readonly windowId: SessionWindowId
  readonly Shell: ComponentType<WindowShellProps>
}): ReactNode {
  const runs = useLiveRuns(sessionId)
  const launch = useLaunchConfigs(sessionId)
  const attempts = useLaunchAttempts(sessionId)
  const stored = useWindowSlotKey(sessionId, windowId)
  /** 右键菜单（视口坐标 + 槽位对应的配置）。 */
  const [menu, setMenu] = useState<
    { readonly x: number; readonly y: number; readonly config: LaunchConfig } | undefined
  >(undefined)

  /*
   * 票 01（spec §4.5）：窗口会话 = 槽位分组 ∪ 该窗口的**启动尝试**。attempt 页签
   * 在请求发出的同步时刻就出现（preparing），失败后变失败点 —— 与运行实例同一张
   * 路由表（`windowSessionsOf` 内部复用 `routeRunWindow`）。
   */
  const windowSessions = useMemo<readonly WindowSession[]>(
    () => windowSessionsOf(runs, launch.state.configs, windowId, attempts),
    [runs, launch.state.configs, windowId, attempts],
  )
  /*
   * 选中规则（二轮票 03 / pass3 §D）：记忆命中用它；记忆失效回落到最新的**存活**
   * 会话，再不行取最新页签。
   *
   * ★ 兜底**只用于渲染、绝不回写**（spec §D）——旧实现在 effect 里把兜底写回
   *   记忆，于是后台刷新一次，窗口就卡在一条旧构建上（票 02 的真机问题）。
   *   写记忆只有两个入口：用户动作启动（`routeLaunchedRun`）和用户点会话页签。
   *
   * ★ 关闭页签的「按槽位键记关闭时最新 run id」状态由 `useSessionTabs` 提供：
   *   服务窗用的是同一个 hook（pass3 评审：四个窗口的关闭语义只能有一份）。
   */
  const { sessions, closeSession } = useSessionTabs(windowSessions)
  const activeKey = activeSessionKeyOf(sessions, stored)
  const active = windowSessions.find((session) => session.slotKey === activeKey)

  /**
   * 槽位键 → 运行配置（没有配置的槽位 —— Maven / AI —— 没有成员菜单）。
   * @param slotKey - 槽位键。
   * @returns 配置或 undefined。
   */
  const configOfSlot = (slotKey: string): LaunchConfig | undefined => {
    const configId = configIdOfSlot(slotKey)
    if (configId === undefined) return undefined
    return launch.state.configs.find((config) => config.id === configId)
  }

  /**
   * 会话页签的右键：有配置才弹菜单（成员身份是配置级操作）。
   * @param slotKey - 槽位键。
   * @param event - 鼠标事件。
   */
  const openMenu = (slotKey: string, event: MouseEvent): void => {
    const config = configOfSlot(slotKey)
    if (config === undefined) return
    event.preventDefault()
    setMenu({ x: event.clientX, y: event.clientY, config })
  }

  /** 菜单项：成员切换（标签按当前身份取「添加 / 移除」）。 */
  const menuItems: readonly PaneMenuItem[] = menu === undefined ? [] : membershipMenuItems(menu.config)

  /** 当前槽位对应的运行配置（Maven / AI 槽位没有配置）。 */
  const activeConfig = active === undefined ? undefined : configOfSlot(active.slotKey)
  /*
   * 票 01（spec §4.5）：attempt 态没有实例 —— 常规工具条的运行 / 调试仍然按配置
   * 能力可用（点 ▶ = 重试）；失败原因已经在控制台正文里，窗口不再叠一条失败条 /
   * 一排「重试 / 打开配置」按钮（用户要求：错误只进控制台）。
   */
  const attempt = active?.attempt
  /*
   * 票 06：槽位工具条（启动或重启 / 调试 / 停止）。和服务窗共用同一个 hook，避免
   * "重跑先停"这类语义在五个消费者里各写一遍。
   */
  const controls = useSlotControls(sessionId, active?.latest, activeConfig, undefined, {
    // 只有「失败且同槽位没有实例」才把 ▶ 当重试；preparing 期间不能重复启动。
    pendingLaunch: attempt?.state === 'failed' && active?.latest === undefined,
  })

  /*
   * pass3 票 02/03：视图列表按窗口声明（spec §B），拼装收在共用的 `sessionViewsOf()`
   * 里 —— 服务窗复用同一份，所以调试窗与服务窗的「线程与变量 / 控制台」是同一批
   * 组件、同一套文案，不会分叉。
   *
   * - 调试 / 服务窗 = 线程与变量 / 控制台 → 两个视图 → 画出视图页签条（第一个默认）；
   * - 运行 / 构建窗 = 只有控制台 → 单视图 → **不画**视图页签条（spec §D）。
   *
   * 「线程与变量」是调试会话级（`debug-store` 按 `sessionId`），控制台按**槽位**
   * 复用（`console/buffer.ts` 按 owner 清空），所以同一会话页签切视图不会串日志。
   */
  const views = sessionViewsOf(sessionId, windowId, active?.slotKey)

  return (
    <>
      <Shell windowId={windowId}>
        <SessionView
          windowId={windowId}
          sessions={sessions}
          activeKey={activeKey}
          onSelect={(slotKey) => {
            // 用户手选：唯一允许写槽位记忆的客户端入口（另一个是启动路径）。
            setWindowSlotKey(sessionId, windowId, slotKey)
          }}
          onClose={closeSession}
          /* 关闭图标由 bundle 侧给：平台 primitives 只能在种子模块运行时解析（ADR-0009）。 */
          closeIcon={<IconCloseOutlineMedium size={12} />}
          onContextMenu={openMenu}
          actions={
            <>
              <SlotToolbar
                sessionId={sessionId}
                actions={controls.actions}
                busy={controls.busy}
                onRun={controls.run}
                onDebug={controls.debug}
                onToggleDev={controls.toggleDev}
                onRerun={controls.rerun}
                onStop={controls.stop}
                /*
                 * pass3 票 02：调试窗用 IDEA 的八颗调试动作（继续/暂停/停止/
                 * 步过/步入/步出/静音断点/重跑）；运行 / 构建窗只画启动生命周期
                 * 动作，调试控制在服务窗 / 调试窗（服务成员不走调试窗）。
                 */
                variant={windowId === 'debug' ? 'debug' : 'slot'}
              />
              <ToolbarNotice text={controls.notice} />
            </>
          }
          views={views}
        />
      </Shell>
      {menu === undefined ? null : (
        <PaneContextMenu
          open
          x={menu.x}
          y={menu.y}
          items={menuItems}
          onSelect={() => {
            // 菜单只提供 add / remove 两种动作，选中即切换（标签已经表明方向）。
            void toggleServiceMember(sessionId, menu.config)
          }}
          onClose={() => setMenu(undefined)}
        />
      )}
    </>
  )
}

/**
 * 注册「运行 / 调试 / 构建」三个底部窗口。
 *
 * 工作台没装、或版本旧到没有 `WindowShell` / 新字形时返回空的可注销函数 ——
 * 这时本包只剩「服务」窗，和票 04 之前完全一样。
 *
 * @param workbench - `devtoolsWorkbench` 服务面。
 * @returns 注销函数（三个 pane 一起卸）。
 */
export function registerWindowPanes(workbench: WindowPanesWorkbench): () => void {
  const Shell = workbench.WindowShell
  const icons = workbench.icons
  const runIcon = icons?.run
  const debugIcon = icons?.debug
  const buildIcon = icons?.build
  if (Shell === undefined || runIcon === undefined || debugIcon === undefined || buildIcon === undefined) {
    return () => undefined
  }
  const iconOf: Record<PaneWindowId, WindowPaneIcon> = {
    run: runIcon,
    debug: debugIcon,
    build: buildIcon,
  }
  const disposers = WINDOW_PANES.map((definition) =>
    workbench.registerPane({
      id: definition.id,
      title: () => t(definition.titleKey),
      icon: iconOf[definition.id],
      order: definition.order,
      /*
       * 二轮票 03（spec §E）：页签状态点。后台刷新只推 `notifyPaneStatus`，
       * 工作台在页签条重算时回调这里读「这个窗口有没有活着的实例 / 刚失败」。
       * 只读、无副作用；历史与早已停止的实例不产生点（见 `windowActivityOf`）。
       */
      status: (sessionId: string) => windowActivityOf(sessionId, definition.id),
      // pass3：内容 = 会话视图（会话页签 + 工具栏 + 视图内容）。
      Component: ({ sessionId }: { readonly sessionId: string }) => (
        <WindowBody sessionId={sessionId} windowId={definition.id} Shell={Shell} />
      ),
    }),
  )
  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}
