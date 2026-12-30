/**
 * 「在 IDE 编辑器中打开」菜单项的图标组件。
 *
 * 单独放一个 `.tsx`：菜单逻辑（`open-in-ide.ts`）是纯函数，单测直接 import
 * 编译产物时不该把平台 `primitives`（依赖 React / clsx）拖进 Node 进程。
 */
import type { ReactNode } from 'react'
import { IconCodeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'

/**
 * 菜单项图标组件：`contextMenu.icon` keyed 槽的注册体。
 *
 * @returns 代码括号图标（平台 primitives）。
 */
export function OpenInIdeMenuIcon(): ReactNode {
  return <IconCodeOutlineRegular />
}
