/**
 * 左侧栏那条「IDE 配置」的图标。
 *
 * ★ 只用 `@deepseek-ai/dsh-client-ui-primitives` 的现成图标，**不自绘 SVG**
 *   （ADR-0009）：平台的图标集已经有 172 个字形，自绘只会多一套要维护的对齐规则。
 *
 * 选 `SlidersTwo` 而不是齿轮：齿轮是设置（平台左栏底部那一行）的语义，而这一条是
 * "调参数"的总表；两个齿轮挨在一起也分不出来。
 */
import type { ReactNode } from 'react'
// 只有类型副作用：把 `sidebar.panellist` 的 owner props 挂到 SlotMap 上。
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { IconSlidersTwoOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'

/** 侧栏图标收到的 props（`size` 由侧栏给：宽栏 16、收起后的图标栏 18）。 */
export type IdeConfigPanelIconProps = PropsRuntime<'sidebar.panellist'>

/**
 * 画侧栏图标。
 * @param props - `{ size, active }`（只用到尺寸）。
 * @returns 平台图标。
 */
export function IdeConfigPanelIcon({ size }: IdeConfigPanelIconProps): ReactNode {
  return <IconSlidersTwoOutlineRegular size={size} />
}
