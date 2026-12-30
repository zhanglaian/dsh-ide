/**
 * 位置列表打开器的**叶子端口**（票 04）。
 *
 * 为什么单独一个文件：键盘定位（`navigate.ts`）与提供者文档的定位
 * （`class-navigate.ts`）都要弹同一个列表，但两边都不该 import 位置列表视图
 * —— 它拖平台 UI 原语，会让 SSR / 单测在模块加载阶段就缺导出（同
 * `location-chooser-port.ts` 的理由）。
 *
 * 默认实现动态 import 列表视图；测试通过 {@link setLocationChooserOpener} 注入
 * spy。两边共用一个 opener，就不会出现「文件里多结果弹列表、类源码页签里多结果
 * 没反应」这种分叉。
 */
import type { OpenLocationChooserOptions } from './location-chooser.js'

/** 位置列表打开器（测试可注入 spy，断言「多结果才弹列表」）。 */
export type LocationChooserOpener = (options: OpenLocationChooserOptions) => unknown

/** 默认打开器（真宿主）。动态 import：列表视图用了平台 UI 原语。 */
const defaultOpener: LocationChooserOpener = (options) => {
  void import('./location-chooser.js').then(
    ({ openLocationChooser }) => {
      openLocationChooser(options)
    },
    () => undefined,
  )
}

/** 当前打开器。 */
let opener: LocationChooserOpener = defaultOpener

/**
 * 取当前位置列表打开器。
 *
 * @returns 打开器（默认实现或测试注入的）。
 */
export function locationChooserOpenerOf(): LocationChooserOpener {
  return opener
}

/**
 * 替换位置列表打开器（测试用；传 undefined 恢复默认）。
 * @param next - 注入的实现。
 */
export function setLocationChooserOpener(next: LocationChooserOpener | undefined): void {
  opener = next ?? defaultOpener
}
