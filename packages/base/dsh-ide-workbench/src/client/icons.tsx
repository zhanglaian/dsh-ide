/**
 * 工作台自己的图标集（**手画的 inline SVG**）。
 *
 * ## 为什么不装图标库
 *
 * 参考实现用的是 `react-icons/vsc`（VSCodicons）。我们这边不装：`react-icons`
 * 装完是几百 MB，而整个工作台只用到 6 个字形 —— 为了 6 个图标引入一个包，
 * 还得指望打包器摇树摇干净，不划算。仓库里已经有先例：`HeaderToggle.tsx`
 * 的开关图标就是手画的。
 *
 * ## 画法约定（和平台图标一致）
 *
 * - `viewBox="0 0 16 16"`，`fill="none"`，`stroke="currentColor"`，`strokeWidth={1.3}`；
 * - 圆头圆角（`strokeLinecap/Linejoin="round"`）；
 * - **颜色只来自 `currentColor`** —— 皮肤契约（根仓库的
 *   `test/design-tokens.test.mjs`）不允许客户端源码里出现硬编码色值，
 *   `currentColor` 正好把着色权交给外层 CSS（也就是主题令牌）。
 */
import type { ReactNode } from 'react'

/** 图标的 props（和平台的 `IconProps` 同形，便于互换）。 */
export interface WorkbenchIconProps {
  /** 边长（px），默认 16。 */
  readonly size?: number | undefined
  /** 附加类名（着色靠它）。 */
  readonly className?: string | undefined
}

/** 终端：圆角外框 + 提示符箭头 + 光标下划线。 */
export function IconTerminalOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" stroke="currentColor" strokeWidth="1.3" />
      <path d="M4.5 6.25 6.75 8 4.5 9.75" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M8.5 10.4h3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

/** 输出：一段日志（三行，最后一行短）。 */
export function IconOutputOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M2.5 3.75h11M2.5 8h11M2.5 12.25h6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

/** 加号：新建页签。 */
export function IconPlusOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M8 3.25v9.5M3.25 8h9.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

/** 向下箭头：下拉 / 收起。 */
export function IconChevronDownOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M4.25 6.5 8 10.25l3.75-3.75" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** 垃圾桶：关掉这个终端。 */
export function IconTrashOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M2.75 4.25h10.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path d="M6.25 4.25V3.1a.85.85 0 0 1 .85-.85h1.8a.85.85 0 0 1 .85.85v1.15" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path d="M4.4 4.25 5.1 13a.9.9 0 0 0 .9.85h4a.9.9 0 0 0 .9-.85l.7-8.75" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** 源代码管理：分支节点。 */
export function IconGitOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <circle cx="5" cy="4" r="1.75" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="5" cy="12" r="1.75" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="11" cy="6.5" r="1.75" stroke="currentColor" strokeWidth="1.3" />
      <path d="M5 5.75v4.5M11 8.25c0 2-2.1 2.25-3.4 2.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

/** 启动管理：播放三角。 */
export function IconRunOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.3" />
      <path d="M6.4 5.5 10.75 8l-4.35 2.5z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
  )
}

/** 启动：播放三角（语言服务弹窗顶部图标）。 */
export function IconPlayOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M5.1 3.4 12.6 8l-7.5 4.6z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
  )
}

/** 停止：实心方块。 */
export function IconStopFill16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <rect x="3.6" y="3.6" width="8.8" height="8.8" rx="1.1" fill="currentColor" />
    </svg>
  )
}

/** 重启：顺时针圆环 + 箭头。 */
export function IconRefreshOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M12.7 5.25A5.25 5.25 0 1 0 13.25 8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path d="M12.75 2.6v2.95h-2.95" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** 禁止：圆圈 + 斜杠（在当前项目中停用语言服务）。 */
export function IconBanOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <circle cx="8" cy="8" r="5.4" stroke="currentColor" strokeWidth="1.3" />
      <path d="M4.2 4.2 11.8 11.8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

/** 关闭：一个叉。页签上的 ×、面板右上角的 × 都用它。 */
export function IconCloseOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M4 4 12 12M12 4 4 12" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

/**
 * 全屏：外框 + 右上角一个小方块（VS Code 面板右上角那颗 `⧉`）。
 *
 * 画法是"从顶边中点往下、再往右到边"两条线，它们和右上角的两条边一起围出里面的
 * 小方块 —— 比画两个嵌套矩形少一半路径，而且在 14px 下更清楚。
 */
export function IconMaximizeOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <rect x="1.75" y="1.75" width="12.5" height="12.5" rx="2" stroke="currentColor" strokeWidth="1.3" />
      <path d="M8 1.75v6.25h6.25" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** 还原：外框 + 左下角一个小方块（全屏的镜像，状态一眼可辨）。 */
export function IconRestoreOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <rect x="1.75" y="1.75" width="12.5" height="12.5" rx="2" stroke="currentColor" strokeWidth="1.3" />
      <path d="M8 14.25V8H1.75" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/**
 * 终端列表：一个框 + **靠右**一条竖线。
 *
 * 语义就是"右边那一栏"：竖线画在 x=10（框内 12.5 宽，右栏占 1/4），
 * 和 VS Code 的 `layout-sidebar-right` 是同一个造型。14px 下也认得出来。
 */
export function IconListOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" stroke="currentColor" strokeWidth="1.3" />
      <path d="M10 2.75v10.5" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  )
}

/** 文件夹：工作区文件。 */
export function IconFolderOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path
        d="M1.75 4.5A1.75 1.75 0 0 1 3.5 2.75h2.6c.35 0 .68.16.9.43l.85 1.07h4.65a1.75 1.75 0 0 1 1.75 1.75v5.5a1.75 1.75 0 0 1-1.75 1.75h-10a1.75 1.75 0 0 1-1.75-1.75z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** 通用「工具窗」字形：不认识的开发面板页用它兜底（spec：未知 id 给通用图标）。 */
export function IconToolWindowOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" stroke="currentColor" strokeWidth="1.3" />
      <path d="M5.75 2.5v11" stroke="currentColor" strokeWidth="1.3" />
      <path d="M3.4 5h1.2M3.4 7h1.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

/**
 * 会话标题栏的工作台开关（16 网格，描边 1.3）。
 *
 * 和同槽位的平台按钮对齐：28×28 的按钮 + 16px 图标。终端提示符语义 —— 比文字省
 * 地方，也和「底部工作台」对得上。
 *
 * @param props - 图标 props。
 * @returns svg。
 */
export function IconWorkbenchToggle16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path
        d="M2.5 3.5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path d="M4.75 6.25 6.75 8l-2 1.75M8.5 10.25h3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

/* ────────────────────────────────────────────────────────────────
 * 底部工具窗（票 04）的页签字形：平台 primitives 没有「调试 / 构建」这两个
 * 语义（官方只有播放、警告等通用字形），所以自绘。规格与上面一致：16 网格、
 * stroke 1.3、颜色只来自 currentColor。
 * ──────────────────────────────────────────────────────────────── */

/** 调试：一只小虫子（IDEA 的 Debug 语义）。 */
export function IconDebugOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <ellipse cx="8" cy="9.1" rx="2.7" ry="3.1" stroke="currentColor" strokeWidth="1.3" />
      <path d="M8 6v-1.6M6.7 4.4h2.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path
        d="M5.3 7.3 3.2 6M5.2 9.3H3M10.7 7.3 12.8 6M10.8 9.3H13M6 11.2 4.6 12.7M10 11.2l1.4 1.5"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  )
}

/** 构建：一把锤子（IDEA 的 Build 语义）。 */
export function IconBuildOutline16({ size = 16, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M2.8 13.2 8.3 7.7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path d="M7.1 8.9 10.6 5.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path
        d="M9.3 2.6 13.4 6.7 11.2 8.9 7.1 4.8Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/* ────────────────────────────────────────────────────────────────
 * 开发面板 icon rail 的**自绘字形**（票 08 收口后只剩 Maven 一个）。
 *
 * 规则（与平台 primitives 同一视觉重量）：
 *
 * - **24 网格 / stroke 2 / 默认 18px 渲染** —— 18px 下有效描边 ≈1.5px，和平台
 *   Medium（16 网格、1.3px 描边放大到 18px ≈1.46px）视觉一致；
 * - `fill="none"`、`stroke="currentColor"`、圆头圆角；
 * - **一律导出平台的 `{ size, className }` props**（`WorkbenchIconProps`），这样
 *   它和官方图标组件可以直接互换，pane 契约不用为自绘字形开特例。
 *
 * 官方有对应字形的（文件夹 / 分支 / 运行 / 警告 / 通用工具窗）**不许**再自绘 ——
 * 那几个已迁到 `@deepseek-ai/dsh-client-ui-primitives`，见 `dev-panel/DevPanel.tsx`。
 * ──────────────────────────────────────────────────────────────── */

/**
 * Gradle（rail 用）：IDEA 的大象标，按上面的 24 网格 / stroke 2 重画。
 *
 * 形状取自 JetBrains/intellij-community 的 `plugins/gradle/resources/icons/expui/gradle.svg`
 * （Apache-2.0），等比放大到 24 网格并换成 `currentColor` —— 右栏图标列是单色的，
 * 不能带 IDEA 的固定灰/蓝。
 */
export function IconGradleRail24({ size = 18, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path
        d="M20.287 4.117C19.822 3.147 18.29 2 16.574 3.5M20.287 4.117C20.88 5.248 19.862 7.357 17.809 7.357C15.132 7.357 12.323 2.921 6.21 5.935C5.67 6.201 5.43 6.835 5.614 7.408L5.763 7.87M20.287 4.117C20.287 4.117 22 7.729 17.297 11.248C15.972 12.24 15.486 14.188 15.437 15.923C15.435 15.993 15.378 16.049 15.308 16.049H13.844C13.717 16.049 13.611 15.956 13.578 15.833C13.356 15.012 12.607 14.432 11.735 14.432C10.866 14.432 10.119 15.017 9.895 15.836C9.862 15.959 9.756 16.052 9.629 16.052H8.248C8.121 16.052 8.015 15.959 7.981 15.836C7.758 15.017 7.011 14.432 6.141 14.432C5.271 14.432 4.524 15.018 4.301 15.837C4.267 15.959 4.161 16.053 4.034 16.053H2.504C2.439 16.053 2.384 16.003 2.377 15.938C2 12.289 3.057 9.585 5.763 7.87M5.763 7.87L6.509 10.322C6.786 11.138 7.9 11.273 8.579 10.891C9.423 10.435 10.201 9.894 10.916 9.25"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path
        d="M13.056 8.962C12.934 8.883 12.861 8.74 12.908 8.603C13.036 8.236 13.365 7.965 13.765 7.921C14.245 7.869 14.696 8.159 14.848 8.617C14.975 8.999 14.865 9.411 14.584 9.68C14.479 9.78 14.319 9.773 14.196 9.694L13.056 8.962Z"
        fill="currentColor"
      />
    </svg>
  )
}

/** Maven（rail 用）：官方没有对应字形，按上面的 24 网格 / stroke 2 自绘的 M 标记。 */
export function IconMavenRail24({ size = 18, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path
        d="M3.5 19.5V4.5l6 9 5.75-9v15M19.5 4.5v15"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/* ────────────────────────────────────────────────────────────────
 * 底部语言服务状态条的**语言图标**（旧版标准字形，单色 currentColor）。
 *
 * Java 咖啡杯、Python PY、TypeScript TS、Vue 嵌套 V；不是注册面，只按
 * provider 的语言元数据在本包内选择；未知语言退回平台代码图标。
 * 16 网格 / 1.3 或 1 描边，与其余工作台图标同一重量。
 * ──────────────────────────────────────────────────────────────── */

/** 语言服务：Java（咖啡杯 + 蒸汽）。 */
export function IconLanguageJava16({ size = 15, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      data-language-icon="java"
    >
      <path
        d="M4.1 6.9h6.8v2.4a3.1 3.1 0 0 1-3.1 3.1H7.2a3.1 3.1 0 0 1-3.1-3.1V6.9Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path
        d="M10.9 7.7h.8a1.65 1.65 0 0 1 0 3.3h-.8"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
      <path
        d="M5.9 3.1c-.8.9.7 1.4-.1 2.3M8.4 2.7c-.8.9.7 1.4-.1 2.3"
        stroke="currentColor"
        strokeWidth="1"
        strokeLinecap="round"
      />
      <path d="M3.1 13.3h9.8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

/** 语言服务：Python（PY 字母组合）。 */
export function IconLanguagePython16({ size = 15, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      data-language-icon="python"
    >
      <rect x="1.5" y="1.5" width="13" height="13" rx="3" stroke="currentColor" strokeWidth="1.3" />
      <text
        x="8"
        y="10.9"
        textAnchor="middle"
        fill="currentColor"
        fontFamily="ui-sans-serif, system-ui, sans-serif"
        fontSize="6.8"
        fontWeight="700"
        letterSpacing="-0.3"
      >
        PY
      </text>
    </svg>
  )
}

/** 语言服务：TypeScript / JavaScript（TS 字母组合）。 */
export function IconLanguageTypeScript16({ size = 15, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      data-language-icon="typescript"
    >
      <rect x="1.5" y="1.5" width="13" height="13" rx="3" stroke="currentColor" strokeWidth="1.3" />
      <text
        x="8"
        y="10.9"
        textAnchor="middle"
        fill="currentColor"
        fontFamily="ui-sans-serif, system-ui, sans-serif"
        fontSize="6.8"
        fontWeight="700"
        letterSpacing="-0.3"
      >
        TS
      </text>
    </svg>
  )
}

/** 语言服务：Vue（嵌套 V 字形）。 */
export function IconLanguageVue16({ size = 15, className }: WorkbenchIconProps): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      data-language-icon="vue"
    >
      <path
        d="M1.9 3.5 8 13.4l6.1-9.9h-3.4L8 7.8 5.3 3.5H1.9Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path d="M4.6 3.5 8 8.2l3.4-4.7" stroke="currentColor" strokeWidth="1" strokeLinejoin="round" />
    </svg>
  )
}
