/**
 * 下载入口共用的品牌图标与小图标。
 *
 * 品牌标来自 DSH Remote 官网的 favicon.svg（官方应用标识）；只在这里以
 * artwork 的固定品牌色出现，四周的容器、文字与控件仍然全部用平台令牌。
 * 不依赖 UI primitives，避免跨包运行时导入。
 */
import { useId, type ReactNode } from 'react'

/** 官方 DSH Remote 图标。 */
export function DshRemoteMark({ size = 28 }: { readonly size?: number }): ReactNode {
  const id = `dshremote-mark-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      role="presentation"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#8b7bff" />
          <stop offset="1" stopColor="#6e56f8" />
        </linearGradient>
      </defs>
      <g transform="translate(32 32) scale(1.6102) translate(-11.80 -11.80)">
        <path
          d="M8.2 0H15.4A8.2 8.2 0 0 1 23.6 8.2V15.4A8.2 8.2 0 0 1 15.4 23.6H8.2A8.2 8.2 0 0 1 0 15.4V8.2A8.2 8.2 0 0 1 8.2 0ZM8.2 2.85A5.35 5.35 0 0 0 2.85 8.2V15.4A5.35 5.35 0 0 0 8.2 20.75H15.4A5.35 5.35 0 0 0 20.75 15.4V8.2A5.35 5.35 0 0 0 15.4 2.85ZM8.197 5.879L13.597 10.679L11.603 12.921L6.203 8.121ZM13.463 13.027L8.063 16.827L6.337 14.373L11.737 10.573ZM5.7 7A1.5 1.5 0 1 1 8.7 7A1.5 1.5 0 1 1 5.7 7ZM11.1 11.8A1.5 1.5 0 1 1 14.1 11.8A1.5 1.5 0 1 1 11.1 11.8ZM5.7 15.6A1.5 1.5 0 1 1 8.7 15.6A1.5 1.5 0 1 1 5.7 15.6ZM17.9 10.3L17.9 16.1L15.7 16.1L15.7 10.3ZM15.7 10.3A1.1 1.1 0 1 1 17.9 10.3A1.1 1.1 0 1 1 15.7 10.3ZM15.7 16.1A1.1 1.1 0 1 1 17.9 16.1A1.1 1.1 0 1 1 15.7 16.1Z"
          fill={`url(#${id})`}
        />
      </g>
    </svg>
  )
}

function StrokeIcon({
  size,
  children
}: {
  readonly size: number
  readonly children: ReactNode
}): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  )
}

/** 下载箭头。 */
export function DownloadIcon({ size = 14 }: { readonly size?: number }): ReactNode {
  return (
    <StrokeIcon size={size}>
      <path d="M12 4v11m0 0 4-4m-4 4-4-4M5 19h14" />
    </StrokeIcon>
  )
}

/** 关闭。 */
export function CloseIcon({ size = 14 }: { readonly size?: number }): ReactNode {
  return (
    <StrokeIcon size={size}>
      <path d="M6 6l12 12M18 6 6 18" />
    </StrokeIcon>
  )
}

/** 下载入口设置（三枚滑杆）。 */
export function PromoSettingsIcon({ size = 15 }: { readonly size?: number }): ReactNode {
  return (
    <StrokeIcon size={size}>
      <path d="M4 7h8M17 7h3M4 17h3M12 17h8" />
      <circle cx="14.5" cy="7" r="2" />
      <circle cx="9.5" cy="17" r="2" />
    </StrokeIcon>
  )
}
