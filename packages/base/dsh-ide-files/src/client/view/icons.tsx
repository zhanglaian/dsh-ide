/**
 * 本包**自绘**的字形（平台 primitives 没有对应形状的那一小撮）。
 *
 * ADR-0009：图标一律先用平台 `dsh-client-ui-primitives`（Fluent 线性图标，
 * Regular 1px / Medium 1.3px，16 网格，`currentColor`）。这里只剩官方**确实没有**
 * 的语义：
 *
 * - `IconSave`：保存（平台没有磁盘字形，`Button` 那套也没有）；
 * - `IconPreview`：预览（眼睛；平台没有 eye）；
 * - `IconProblems`：问题（圆环 + 感叹号；平台只有警告三角，那表达的是"告警"，
 *   不是"诊断总览"）；
 * - `IconReveal`：在文件树里定位（准星）；
 * - `IconCollapse` / `IconExpandAll`：全部折叠 / 展开（一对镜像箭头：向内 / 向外）；
 * - {@link CLOSE_ICON_MARKUP}：`marker.ts` 往平台页签里注入关闭图标时用的
 *   **标记串**（那里只能操作 DOM，拿不到 React 组件；几何与平台
 *   `IconCloseOutline` 一致）。
 *
 * 能对上平台的一律不在这里：刷新 / 折行 / 源码 / 下载 / 关闭 / 外部打开 /
 * 搜索分别用 `IconRefreshOutline*` / `IconWrapLinesOutline*` / `IconCodeOutline*` /
 * `IconDownloadOutline*` / `IconCloseOutline*` / `IconRightUpOutline*` /
 * `IconSearchOutline*`；文件与目录的类型字形用平台 `FileTypeIcon`。
 *
 * 画法约定与平台 Medium 同规格：16 网格、`stroke="currentColor"`、`strokeWidth={1.3}`、
 * 圆头圆角；颜色只来自 `currentColor`（皮肤契约禁止硬编码色值）；props 与平台
 * `IconProps` 同形：`{ size?, className? }`。
 */
import type { ReactNode } from 'react'

/** 自绘字形的 props（与平台 `IconProps` 同形）。 */
export interface FilesIconProps {
  /** 边长（px），默认 16。 */
  readonly size?: number | undefined
  /** 附加类名（着色 / 布局靠它）。 */
  readonly className?: string | undefined
}

/** 统一包一层 16 网格 svg。 */
function glyph(children: ReactNode, size: number, className?: string): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      {children}
    </svg>
  )
}

/** 保存（磁盘）。 */
export function IconSave({ size = 16, className }: FilesIconProps): ReactNode {
  return glyph(
    <>
      <path d="M3 2.5h7.5L13 5v8.5H3V2.5Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M5.5 2.5v4h5v-4M5.5 13.5v-3.5h5v3.5" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </>,
    size,
    className,
  )
}

/** 预览（眼睛）。 */
export function IconPreview({ size = 16, className }: FilesIconProps): ReactNode {
  return glyph(
    <>
      <path
        d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="8" r="1.8" stroke="currentColor" strokeWidth="1.3" />
    </>,
    size,
    className,
  )
}

/** 问题（圆环 + 感叹号；底部工作台「问题」页的页签字形）。 */
export function IconProblems({ size = 16, className }: FilesIconProps): ReactNode {
  return glyph(
    <>
      <circle cx="8" cy="8" r="6.1" stroke="currentColor" strokeWidth="1.3" />
      <path d="M8 4.8v4.1" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path d="M8 11.4v.1" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </>,
    size,
    className,
  )
}

/*
 * 「新建文件 / 新建文件夹」是一对**同族**字形：左半边是纸页 / 文件夹的轮廓，
 * 右下角一个**独立**的加号（不压边、不叠笔画）。
 *
 * 为什么不用平台的 `IconProjectAddOutline`：那个字形是「新增项目」（加号压在
 * 文件夹右上角，靠 mask 挖洞），语义和「在这里新建文件夹」不是一回事，两个动作
 * 在侧栏里挨着用同一个图形会更难认。这里按同一套画法自绘一对，纸页与文件夹的
 * 外框**同宽同高**（2.6→9.4 / 13），加号位置也共用一套坐标，看起来才是一对。
 */

/** 新建文件（纸页 + 右下角加号）。 */
export function IconNewFile({ size = 16, className }: FilesIconProps): ReactNode {
  return glyph(
    <>
      <path
        d="M7.9 2.3H4A1.4 1.4 0 0 0 2.6 3.7v8.6A1.4 1.4 0 0 0 4 13.7h4.2M7.9 2.3l2.5 2.4v4.2"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path d="M12.4 9.7v4.4M10.2 11.9h4.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </>,
    size,
    className,
  )
}

/** 新建文件夹（文件夹 + 右下角加号，和 {@link IconNewFile} 同族）。 */
export function IconNewFolder({ size = 16, className }: FilesIconProps): ReactNode {
  return glyph(
    <>
      <path
        d="M2.6 5.6c0-.75.6-1.35 1.35-1.35h2.03c.48 0 .93.25 1.19.66l.33.53c.26.41.71.66 1.19.66h.41c.62 0 1.13.51 1.13 1.13v2.05M9.55 13.15H3.95c-.75 0-1.35-.6-1.35-1.35V5.6"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path d="M12.4 9.7v4.4M10.2 11.9h4.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </>,
    size,
    className,
  )
}

/** 在文件树中定位（靶心：环 + 四根留缝的十字准星）。 */
export function IconReveal({ size = 16, className }: FilesIconProps): ReactNode {
  return glyph(
    <>
      <circle cx="8" cy="8" r="3.4" stroke="currentColor" strokeWidth="1.3" />
      <path
        d="M8 1.5v2.3M8 12.2v2.3M1.5 8h2.3M12.2 8h2.3"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </>,
    size,
    className,
  )
}

/*
 * 展开 / 折叠是一对**镜像**字形，几何取自平台 `chevrons-up-down-outline`
 * （`m5.1 6 2.9-2.9L10.9 6` / `m5.1 10 2.9 2.9 2.9-2.9`，1.3 描边）。
 *
 * 旧版把两条箭头挤在正中那条横线两侧（每条只有 2px 高），14px 下糊成一个
 * 星号 —— 用户实拍"太丑了"。现在：箭头拉开到 3px 高、去掉横线，靠**方向**
 * 区分语义（向外 = 展开，向内 = 折叠），和 VS Code 的 expand-all / collapse-all
 * 同一套读法。
 */

/** 展开全部（上下两个箭头**朝外**）。 */
export function IconExpandAll({ size = 16, className }: FilesIconProps): ReactNode {
  return glyph(
    <path
      d="M5.1 6.1 8 3.2l2.9 2.9M5.1 9.9 8 12.8l2.9-2.9"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
    />,
    size,
    className,
  )
}

/** 折叠全部（上下两个箭头**朝内**，和 {@link IconExpandAll} 镜像）。 */
export function IconCollapse({ size = 16, className }: FilesIconProps): ReactNode {
  return glyph(
    <path
      d="M5.1 3.2 8 6.1l2.9-2.9M5.1 12.8 8 9.9l2.9 2.9"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
    />,
    size,
    className,
  )
}

/**
 * 平台页签关闭图标的**标记串**（`tabs/marker.ts` 往 DOM 里注入时用）。
 *
 * 为什么是字符串而不是 React 组件：`marker.ts` 在 React 之外直接操作页签按钮的
 * DOM，改用组件就得为此把 React 渲染树再挂一处，代价远大于收益。几何取自平台
 * `IconCloseOutline`（`M2.5 2.5L13.5 13.5` / `M13.5 2.5L2.5 13.5`），按 12px
 * 渲染（12/16 × 1.3 ≈ 0.98px 视觉描边）。
 */
export const CLOSE_ICON_MARKUP =
  '<svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">' +
  '<path d="M2.5 2.5L13.5 13.5M13.5 2.5L2.5 13.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>' +
  '</svg>'
