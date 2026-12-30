/**
 * 右栏引导卡的**固定配色品牌美术图**。
 *
 * ## 为什么单独一个文件（而不是放进 `icons.tsx`）
 *
 * `icons.tsx` 里是界面字形，规矩是「颜色只来自 `currentColor`」—— 外层主题决定
 * 颜色，`terminal-chrome.test.mjs` 会扫描那个文件禁止写死色值。但右栏引导卡的图标
 * 是另一类东西：平台自己的 `GuideArtworkFiles` / `GuideArtworkBrowser` 就是**固定
 * 配色**的（橙色文件夹、蓝色地球），它们也不跟文字颜色走。
 *
 * 品牌标如果只用 `currentColor`，在引导卡里就是卡片正文的黑色 —— 和旁边几张彩色
 * 图标放在一起，看起来像"没上色"。所以这里按平台的 `guide-artwork.tsx` 先例，
 * 单独放一个固定配色的美术图文件。
 *
 * ## 颜色
 *
 * 形状是 dshremote.cn 的 `logo.svg`（圆角终端窗口 + 提示符 `>` + 光标竖线，和
 * dsh-electron / dsh-mobile 同一个字形）；两个渐变色停靠点取自站点 favicon 的品牌
 * 渐变（`#8b7bff` → `#6e56f8`）。这两个值是**品牌素材**，不是主题令牌：平台主题
 * 里没有我们这枚靛紫，换成 `var(--dsw-*)` 只会变成别家的品牌色。
 */
import { useId } from 'react'
import type { ReactNode } from 'react'
import type { WorkbenchIconProps } from './icons.js'

/** DSH Remote 品牌标的 viewBox（与站点 `logo.svg` 同一坐标系）。 */
const VIEW_BOX = '0 0 23.6 23.6'

/** 圆角终端窗口 + 提示符 + 光标竖线（与站点 `logo.svg` 逐字相同）。 */
const BRAND_PATH =
  'M8.2 0H15.4A8.2 8.2 0 0 1 23.6 8.2V15.4A8.2 8.2 0 0 1 15.4 23.6H8.2A8.2 8.2 0 0 1 0 15.4V8.2A8.2 8.2 0 0 1 8.2 0ZM8.2 2.85A5.35 5.35 0 0 0 2.85 8.2V15.4A5.35 5.35 0 0 0 8.2 20.75H15.4A5.35 5.35 0 0 0 20.75 15.4V8.2A5.35 5.35 0 0 0 15.4 2.85ZM8.197 5.879L13.597 10.679L11.603 12.921L6.203 8.121ZM13.463 13.027L8.063 16.827L6.337 14.373L11.737 10.573ZM5.7 7A1.5 1.5 0 1 1 8.7 7A1.5 1.5 0 1 1 5.7 7ZM11.1 11.8A1.5 1.5 0 1 1 14.1 11.8A1.5 1.5 0 1 1 11.1 11.8ZM5.7 15.6A1.5 1.5 0 1 1 8.7 15.6A1.5 1.5 0 1 1 5.7 15.6ZM17.9 10.3L17.9 16.1L15.7 16.1L15.7 10.3ZM15.7 10.3A1.1 1.1 0 1 1 17.9 10.3A1.1 1.1 0 1 1 15.7 10.3ZM15.7 16.1A1.1 1.1 0 1 1 17.9 16.1A1.1 1.1 0 1 1 15.7 16.1Z'

/**
 * 右栏引导卡里的 DSH Remote 品牌标。
 *
 * @param props - 引导框架给的画布尺寸与布局类名。
 * @returns 固定靛紫渐变的品牌标。
 */
export function GuideArtworkBrand({ size = 36, className }: WorkbenchIconProps): ReactNode {
  // 同一页可能出现多个实例（引导卡 + 以后别的入口）；渐变 id 必须唯一，否则
  // 后一个 SVG 会引用前一个的渐变。useId 里的冒号对 `url(#…)` 不友好，先洗掉。
  const gradientId = `dsh-remote-brand-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  return (
    <svg width={size} height={size} className={className} viewBox={VIEW_BOX} fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="#8b7bff" />
          <stop offset="1" stopColor="#6e56f8" />
        </linearGradient>
      </defs>
      <path d={BRAND_PATH} fill={`url(#${gradientId})`} />
    </svg>
  )
}
