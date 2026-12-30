/**
 * 「IDE 配置」最前面的基础域：**账号与远程**（内部仍沿用 home 的 id）。
 *
 * ## 这一页装什么
 *
 * 上面是贡献方（`ide.config.home.section`，目前是 DSH Remote）注入的分段：
 * 账号、远程接入与消息。最底下是基础包自己的「开源与客户端」区：GitHub 仓库
 * 入口，以及 DSH Remote 下载入口的永久开关 —— 后者必须在没装 DSH Remote 时
 * 也能出现，用户永久关闭入口后才找得到重新打开的地方。
 * 版本号 / 检查更新仍不放在这里：那是插件自身的信息，不属于「账号与远程」。
 *
 * ## 谁画哪一段
 *
 * - 外壳（本文件）：一个根节点与一个子槽；
 * - 贡献方：登录、账号与环境、远程接入、消息；
 * - 外壳（本包）：最底部的「开源与客户端」区（GitHub + 下载入口开关）。
 *
 * 分段的理由是**归属**：外壳不知道谁在里面写什么，只负责留位置。没装 DSH Remote
 * 时这一页只剩域标题与说明，不塌陷、也不再冒充「首页」。
 *
 * ## 宽度跟其它域一致
 *
 * 根节点填满外壳的内容列，和其它设置页的左边缘、右边缘对齐；具体版式由贡献方
 * 按「节标题 + 发丝线账本行」的同一套口径来画。
 */
import type { ReactNode } from 'react'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import { CommunitySection } from './CommunitySection.js'
import { HOME_SECTION_SLOT } from './slots.js'

/** 首页面板的 props（框架注入：渲染子槽）。 */
export type IdeConfigHomeProps = PropsRenderSlots<typeof HOME_SECTION_SLOT>

/**
 * 画「账号与远程」的容器。
 *
 * @param props - 框架注入的 `renderSlot`。
 * @returns 只包含贡献方分段的根节点。
 */
export function IdeConfigHome({ renderSlot }: IdeConfigHomeProps): ReactNode {
  return (
    <div className="dsh-ide-config-home" data-ide-config-home="">
      {renderSlot(HOME_SECTION_SLOT, {})}
      <CommunitySection />
    </div>
  )
}
