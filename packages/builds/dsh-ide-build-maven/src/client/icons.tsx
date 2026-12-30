/**
 * 本包**自绘**的字形（平台 primitives 没有对应形状的那一小撮）。
 *
 * ADR-0009：图标一律先用平台 `dsh-client-ui-primitives`（Fluent 线性图标，
 * Regular 1px / Medium 1.3px，16 网格，`currentColor`）。这里只剩 Maven 语义里
 * 官方**确实没有**的字形：
 *
 * - `IconMaven`：Maven 的 "M" 标记（标题行 + 模块树行；工作台图标列另有一份
 *   24 网格的 `IconMavenRail24`，跨 bundle 不能 import 所以各画各的）；
 * - `IconSkipTests`：IDEA Maven 工具条的 Skip Tests 开关（圆圈 + 斜杠的「禁止」
 *   符号；平台没有这个形状）；
 * - `IconDoc`：Effective POM / 下载 javadoc 用的文档页；
 *
 * 能对上平台的一律不在这里：刷新 / 播放 / 停止 / 下载 / 折叠箭头 / 勾选 / 警告 /
 * 齿轮分别用 `IconRefreshOutline*` / `IconPlayOutline*` / `IconStopFill*` /
 * `IconDownloadOutline*` / `IconChevron*` / `IconCheckOutline*` /
 * `IconWarning*` / `IconSettingsOutline*`。
 *
 * 画法约定与平台 Medium 同规格：16 网格、`stroke="currentColor"`、`strokeWidth={1.3}`、
 * 圆头圆角；props `{ size?, className? }` 与平台 `IconProps` 同形。
 */
import type { ReactNode } from 'react'

/** 自绘字形的 props（与平台 `IconProps` 同形）。 */
export interface JavaGlyphProps {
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

/** Maven 标记（一个 "M"）。 */
export function IconMaven({ size = 16, className }: JavaGlyphProps): ReactNode {
  return glyph(
    <path
      d="M2.5 13V4l3.2 5 3.3-5v9M11.2 4v9"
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
 * Skip Tests（IDEA Maven 工具条的开关）。
 *
 * 形状是「圆圈 + 左下→右上的斜杠」的禁止符号（平台图标表里没有）：斜杠单独走
 * `<path>`，圆用 `<circle>`，都是 1.3px 描边、颜色来自 currentColor。
 */
export function IconSkipTests({ size = 16, className }: JavaGlyphProps): ReactNode {
  return glyph(
    [
      // 圆铺到 16 网格的 1.5px 安全边（与平台 refresh 等字形同光学大小）：
      // r=6.2 + 0.65 描边 → 外缘 1.15…14.85，闭合圆形在视觉上还要再放大一点。
      <circle key="ring" cx="8" cy="8" r="6.2" stroke="currentColor" strokeWidth="1.3" />,
      <path
        key="slash"
        d="M3.6 12.4 12.4 3.6"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />,
    ],
    size,
    className,
  )
}

/** 文档页（Effective POM / javadoc）。 */
export function IconDoc({ size = 16, className }: JavaGlyphProps): ReactNode {
  return glyph(
    <path
      d="M4 2h5l3 3v9H4V2Zm5 0v3h3"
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
 * 展开全部（IDEA 工具栏的 Expand All：上下两个箭头相背）。
 *
 * 形状取自 IDEA 的 `expui/general/expandAll.svg`，按本模块的 16 网格 / 1.3 描边
 * 重画（IDEA 原图是 1px 描边、双箭头）。
 */
export function IconExpandAll({ size = 16, className }: JavaGlyphProps): ReactNode {
  return glyph(
    <path
      d="M4.5 5.5 8 2l3.5 3.5M4.5 10.5 8 14l3.5-3.5"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
    />,
    size,
    className,
  )
}

/** 收起全部（IDEA 工具栏的 Collapse All：上下两个箭头相对）。 */
export function IconCollapseAll({ size = 16, className }: JavaGlyphProps): ReactNode {
  return glyph(
    <path
      d="M4.5 2.5 8 6l3.5-3.5M4.5 13.5 8 10l3.5 3.5"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
    />,
    size,
    className,
  )
}
