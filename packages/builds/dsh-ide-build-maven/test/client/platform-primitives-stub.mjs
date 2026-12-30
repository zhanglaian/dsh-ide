// `@deepseek-ai/dsh-client-ui-primitives` 的 **Node 侧桩**（只给 SSR 结构测试用）。
//
// 为什么需要它：平台 primitives 在浏览器里是种子模块，本机 node_modules 里那份只有
// 产物、不带传递依赖，裸 Node import 会 ERR_MODULE_NOT_FOUND。Maven 树里的平台图标
// （chevron / play / 下载 / 勾选 / 警告 / 齿轮 / 文件夹 / 插件 / 归档）在 SSR 里只需要
// 「这个导出名存在且能作为组件渲染」—— 真正画成什么样是浏览器里种子模块的事。
//
// 与 `dsh-ide-files/test/client/class-source.test.mjs` 的 data: 解析钩子同一套做法：
// 测试文件先 register 一个 resolve 钩子把裸包名指到这里，再动态 import 被测模块。
import { createElement } from 'react'

/**
 * 造一个空图标组件（SSR 输出一个 `<i>`，不参与任何断言）。
 * @returns 图标组件。
 */
function icon() {
  return function StubIcon() {
    return createElement('i', { 'aria-hidden': 'true' })
  }
}

export const IconArchiveOutlineRegular = icon()
export const IconCheckOutlineMedium = icon()
export const IconChevronRightOutlineRegular = icon()
export const IconDownloadOutlineMedium = icon()
export const IconFolderOpenOutlineRegular = icon()
export const IconLayersOutlineRegular = icon()
export const IconLoadingOutlineRegular = icon()
export const IconPlayOutlineRegular = icon()
export const IconPluginPinwheelOutlineRegular = icon()
export const IconRefreshOutlineMedium = icon()
export const IconSettingsOutlineRegular = icon()
export const IconStopFillMedium = icon()
export const IconWarningOutlineMedium = icon()

/**
 * 写剪贴板（模块加载期不会调用；给 `copyCoordinates` 用）。
 * @returns 永远 false（测试里不需要真剪贴板）。
 */
export function writeClipboard() {
  return Promise.resolve(false)
}
