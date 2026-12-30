/**
 * 位置列表「关闭」的**叶子端口**（票 06 复查）。
 *
 * ## 为什么不让 CodeEditor 直接 import location-chooser
 *
 * 位置列表的视图用了平台 UI 原语（关闭图标），而 `location-chooser.ts` 会在模块
 * 求值时把 React 渲染器也建起来。`CodeEditor` 被很多 SSR / 单元测试间接 import
 * （ClassSourceViewer、hover 层…），它们给平台 primitives 做的 loader 桩只导出
 * 自己用到的那几个名字 —— 再多拖一个 `IconCloseOutlineMedium` 进来，这些测试就会
 * 在模块加载阶段报 "does not provide an export named …"。
 *
 * 所以这里只留一个**没有依赖**的端口：`location-chooser.ts` 加载时把真正的
 * `closeLocationChooser` 注册进来；`CodeEditor` 卸载时调端口（列表没打开过就是
 * no-op）。编辑器组件链因此不再依赖位置列表的渲染依赖。
 */

/** 真正的关闭函数（location-chooser 加载后才注册）。 */
let closer: (() => void) | undefined

/**
 * 注册位置列表的关闭函数（由 `location-chooser.ts` 在模块加载时调一次）。
 *
 * @param close - 关闭函数（幂等）。
 */
export function registerLocationChooserCloser(close: () => void): void {
  closer = close
}

/**
 * 关闭可能打开着的位置列表（没有打开 / 模块还没加载时 no-op）。
 *
 * 编辑器卸载（切文件 / 关页签）时调用，避免浮层留在 `document.body` 上。
 */
export function closeLocationChooserPort(): void {
  closer?.()
}
