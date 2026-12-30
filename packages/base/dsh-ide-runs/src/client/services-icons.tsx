/**
 * 本包**自绘**的字形（平台 primitives 没有对应形状的那一小撮）。
 *
 * ## 为什么还留着手画
 *
 * ADR-0009：图标一律先用平台 `dsh-client-ui-primitives`（Fluent 线性图标，
 * Regular 1px / Medium 1.3px，16 网格，`currentColor`）。这里只剩官方**确实没有**
 * 的语义：
 *
 * - 调试控制：继续执行（放行）、附加调试器（插头）、单步（跳过 / 进入 / 跳出）、断点列表 / 静音断点；
 * - 运行条目的状态/动作：调试（小虫子）、热更新（闪电）；
 * - 「服务」页签字形（层叠方块 + 运行角标）。
 *
 * 能对上平台的一律不再出现在这里：暂停/停止/重启/播放分别用
 * `IconPlayOutlineMedium` / `IconPauseOutlineMedium` / `IconStopFillMedium` /
 * `IconRefreshOutlineMedium`，关闭/勾选/折叠用 `IconCloseOutline*` /
 * `IconCheckOutline*` / `IconChevron*`。
 *
 * ⚠️ **「继续执行（Resume）」不能用 `IconPlayOutlineMedium`**：那个播放三角是
 * 「启动 / 运行」的图标。调试窗里如果继续也用它，用户看到的就是"又一个启动
 * 按钮"，分不清是启动程序还是放行当前暂停（见 {@link IconResume}）。
 *
 * ## 画法约定（与平台 Medium 同规格）
 *
 * - `viewBox="0 0 16 16"`、`fill="none"`、`stroke="currentColor"`、`strokeWidth={1.3}`；
 * - 圆头圆角；实心部件用 `fill="currentColor"`；
 * - **颜色只来自 `currentColor`**（根仓库 `test/design-tokens.test.mjs` 禁止硬编码色值）；
 * - props 与平台 `IconProps` 同形：`{ size?, className? }`，便于包进工具窗图标契约。
 */
import type { ReactNode } from 'react'

/** 自绘字形的 props（与平台 `IconProps` 同形）。 */
export interface RunsGlyphProps {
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

/** 重新连接（插头）—— IDEA 的 Attach to Process。 */
export function IconAttach({ size = 16, className }: RunsGlyphProps): ReactNode {
  return glyph(
    <>
      <path d="M9.6 2.4 13.6 6.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path d="M11 1.9v3.1M8.9 6.1l1 1" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path
        d="M9.1 7.1 6 10.2a1.9 1.9 0 0 0 2.7 2.7l3.1-3.1"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M4.6 13.4 2.4 15.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </>,
    size,
    className,
  )
}

/** 跳过（Step Over：绕过箭头）。 */
export function IconStepOver({ size = 16, className }: RunsGlyphProps): ReactNode {
  return glyph(
    <>
      <path d="M2.6 4.2c1.6 4.2 4.6 5.6 8.2 6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path
        d="M9.2 7.4l2.9 2.9-2.9 2.5"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="12.6" cy="3.9" r="1.4" stroke="currentColor" strokeWidth="1.3" />
    </>,
    size,
    className,
  )
}

/** 进入（Step Into：向下扎进一层）。 */
export function IconStepInto({ size = 16, className }: RunsGlyphProps): ReactNode {
  return glyph(
    <>
      <path d="M8 2.6v8.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path
        d="M4.9 7.6 8 10.9l3.1-3.3"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M3.8 13.4h8.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="8" cy="2.4" r="1.1" stroke="currentColor" strokeWidth="1.3" />
    </>,
    size,
    className,
  )
}

/** 跳出（Step Out：向上弹回上一层）。 */
export function IconStepOut({ size = 16, className }: RunsGlyphProps): ReactNode {
  return glyph(
    <>
      <path d="M8 13.4V5.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path
        d="M4.9 8.2 8 4.9l3.1 3.3"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M3.8 2.6h8.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="8" cy="13.6" r="1.1" stroke="currentColor" strokeWidth="1.3" />
    </>,
    size,
    className,
  )
}

/**
 * 继续执行 / 放行（IDEA 的 Resume Program）—— 圆环内的播放三角（Play Circle）。
 *
 * 调试暂停时点它只做一件事：让**已经在跑的这条程序**从当前暂停点继续执行。
 * 它不会启动新实例：启动 / 重启用纯播放三角与刷新箭头，继续则多一圈圆环，既有
 * 「继续 / 放行」的通用识别度，也不会和启动按钮长成一个样子。
 */
export function IconResume({ size = 16, className }: RunsGlyphProps): ReactNode {
  return glyph(
    <g data-runs-glyph="resume">
      <circle cx="8" cy="8" r="5.7" stroke="currentColor" strokeWidth="1.3" />
      <path d="M6.9 5.5 10.8 8l-3.9 2.5Z" fill="currentColor" />
    </g>,
    size,
    className,
  )
}

/** 调试（IDEA 的 "Debug"：小虫子）。 */
export function IconDebug({ size = 16, className }: RunsGlyphProps): ReactNode {
  return glyph(
    <>
      <ellipse cx="8" cy="9" rx="3" ry="3.4" stroke="currentColor" strokeWidth="1.3" />
      <path d="M8 5.4V3.2M6.5 3.2h3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path
        d="M5.2 7 2.9 5.6M5 9.3H2.6M10.8 7l2.3-1.4M11 9.3h2.4M6 11.6 4.5 13.3M10 11.6l1.5 1.7"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </>,
    size,
    className,
  )
}

/**
 * 运行态热更新（闪电）—— 和 JDI 就地替换的即时感更贴近。
 * 只用于运行工具条上「已启动实例」的热更新开关。
 */
export function IconHotReload({ size = 16, className }: RunsGlyphProps): ReactNode {
  return glyph(
    <path
      d="M9.2 1.4 3.1 9.5h3.7L6.2 14.6 12.9 6.4H9l.2-5Z"
      fill="currentColor"
    />,
    size,
    className,
  )
}

/**
 * 查看断点（IDEA 的 View Breakpoints：一颗圆点 + 三条列表线）。
 *
 * ⚠️ 这两个按钮的语义必须和 IDEA 一致：
 * - **View Breakpoints**：打开断点列表（不是"清空"）；
 * - **Mute Breakpoints**：临时让所有断点不生效（不是"删除"）。
 */
export function IconViewBreakpoints({ size = 16, className }: RunsGlyphProps): ReactNode {
  return glyph(
    <>
      <circle cx="4.6" cy="4.8" r="2.1" stroke="currentColor" strokeWidth="1.3" />
      <path d="M8.4 3.6h4.8M8.4 6h4.8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="4.6" cy="10.4" r="2.1" stroke="currentColor" strokeWidth="1.3" />
      <path d="M8.4 9.2h4.8M8.4 11.6h4.8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </>,
    size,
    className,
  )
}

/** 静音断点（圆点被划掉；IDEA 的 Mute Breakpoints）。 */
export function IconMuteBreakpoints({ size = 16, className }: RunsGlyphProps): ReactNode {
  return glyph(
    <>
      <circle cx="7.4" cy="8" r="3.1" stroke="currentColor" strokeWidth="1.3" />
      <path d="M2.6 13.4 13.4 2.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </>,
    size,
    className,
  )
}

/** 「服务」页签字形（层叠的方块 + 运行角标）。 */
export function IconServices({ size = 16, className }: RunsGlyphProps): ReactNode {
  return glyph(
    <>
      <rect x="2.2" y="2.4" width="7.2" height="4.2" rx="1" stroke="currentColor" strokeWidth="1.3" />
      <rect x="2.2" y="8.4" width="7.2" height="4.2" rx="1" stroke="currentColor" strokeWidth="1.3" />
      <path d="M11.6 6.1 14.4 8l-2.8 1.9Z" fill="currentColor" />
    </>,
    size,
    className,
  )
}
