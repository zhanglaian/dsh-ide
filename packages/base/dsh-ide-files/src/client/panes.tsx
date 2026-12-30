/**
 * 开发面板里「文件」页的正文。
 *
 * 右栏的页签由 `@zhangzhian/dsh-ide-workbench` 的「开发」面板壳接管；
 * 本组件由壳通过会话级子槽 `devtools.panel.pane` 渲染（见 `index.tsx` ⑨）。
 *
 * 做两件事：
 *
 * 1. 给 `FilesPanel` 一个**有界高度的父元素**。页签宿主不替我们设 flex 约束，
 *    而面板自己那套高度链（`flex: 1 1 auto; min-height: 0`）需要父元素有确定
 *    高度才能把滚动条留在树里，而不是把整个页签撑高。
 *
 * 2. 把平台的**资源导航**交给面板 —— 空白会话、或右栏全屏（手机窄屏 / 手动全屏）
 *    盖住了内容区时，点文件要走官方那条路（见 `tabs/resource.ts` 的长注释）。
 *    页签宿主只把 `useTabInfo` 这个 hook 注进**页签正文**这一层，所以必须在这里
 *    调、往下传一个回调 + 一个「内容区现在看得见吗」的布尔。
 *
 * ## 为什么「右栏是不是全屏」要由平台注入面告诉我们
 *
 * 平台在视口 < 768px 时把右栏自动切成**全屏覆盖**（`RightbarSeat` 里
 * `autoFullscreen = viewportWidth < 768`），桌面手动切全屏也一样。那一刻内容区
 * （会话 + 我们注册的 `编辑器` 页签）还在 DOM 里、页签条也还在，只是被右栏整个盖住
 * 了 —— 点文件走 `openFile` 会"成功"但我们自己的预览谁也看不见，用户看到的就是
 * **点了没反应**（手机实拍）。
 *
 * 判断依据用 `info.sidebar.fullscreen`（平台自己的展示状态，含窄屏自动全屏和
 * 手动全屏两种来源），而不是在客户端再写一遍 `matchMedia('(width < 768px)')`
 * —— 阈值是平台的私有常量，抄一份迟早会漂。
 */
import type { ReactNode } from 'react'
import type { SidebarRightTabInfo, UseSidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { FilesPanel } from './tree/FilesPanel.js'
import { fileAddressFor } from './tabs/resource.js'
import { cachedWorkspaceRoot, workspaceRootOf } from './api.js'

/** 平台注入给 `sidebar.right.pane.tab` 正文的东西。 */
export interface FilesPaneProps {
  /** 会话 id。 */
  readonly sessionId: string
  /**
   * 本页签的实时信息（平台按 `inject.hooks.tabInfo` 注入，名字由槽框架定成
   * `useTabInfo`）。
   *
   * ★ 写成可选：注入面是平台的事，读不到时面板要能降级（见 `FilesPanel` 的
   *   `openResource`）。
   */
  readonly useTabInfo?: UseSidebarRightTabInfo | undefined
  /**
   * 开发面板壳**已经取好**的页签实时信息（`DevPanel` 从同一个注入面读一次后传下来）。
   *
   * 它和 `useTabInfo()` 是同一份东西：`tab.actions.openResource`（空白会话 / 右栏
   * 全屏时的平台资源导航）与 `sidebar.fullscreen`（手机窄屏自动全屏）。壳传了就用
   * 壳的，没传（独立安装 / 老壳）再自己调注入面 —— 两条路读到的能力必须一样。
   */
  readonly tabInfo?: SidebarRightTabInfo | undefined
}

/**
 * 右栏页签正文。
 *
 * @param props - 平台注入的 `sessionId` 与 `useTabInfo`。
 * @returns 面板。
 */
export function FilesPane({ sessionId, useTabInfo, tabInfo }: FilesPaneProps): ReactNode {
  /*
   * ★ hook 必须**无条件**调用（React 规则），所以这里不能写 `useTabInfo?.()`。
   *   注入面缺失时给一个恒返回 `undefined` 的替身。
   *
   *   代价：本页签会订阅 tab info，于是"页签被隐藏 / 显示 / 导航"会让面板重渲染
   *   一次。这些都不是高频事件（不是滚动、不是输入），而且面板自己的树行是
   *   memo 的，所以接受。
   */
  const injected = (useTabInfo ?? (() => undefined))()
  const info = tabInfo ?? injected
  const openResource =
    info === undefined
      ? undefined
      : (path: string, root: string): void => {
          /*
           * DSH 0.4 的资源 provider 把地址里的 path 原样交给 workspaceFiles，
           * 宿主只接受绝对路径。树通常已经解析出根，但全屏下首次点击可能早于
           * 树的 root state 落地 —— 拿不到时先读缓存 / 异步解析，绝不发相对路径。
           */
          const open = (cwd: string | undefined): boolean => {
            if (cwd === undefined || cwd === '') return false
            info.tab.actions.openResource(fileAddressFor(sessionId, cwd, path))
            return true
          }
          if (open(root)) return
          if (open(cachedWorkspaceRoot(sessionId))) return
          void workspaceRootOf(sessionId)
            .then((resolved) => {
              open(resolved)
            })
            .catch(() => undefined)
        }
  /*
   * 右栏现在是不是**全屏盖住了内容区**。
   *
   * `info` 读不到时按 `false` 处理：注入面缺失说明我们连 `openResource` 都没有，
   * 此时面板会退回内联视图（见 `FilesPanel` 的 `inline`），不需要这个开关。
   */
  const sidebarFullscreen = info?.sidebar.fullscreen ?? false

  return (
    <div className="dsh-files-pane-shell">
      <FilesPanel sessionId={sessionId} openResource={openResource} sidebarFullscreen={sidebarFullscreen} />
    </div>
  )
}
