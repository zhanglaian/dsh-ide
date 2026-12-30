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

/** 更多操作（三点菜单）。 */
export function MoreIcon({ size = 16 }: { readonly size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="5" cy="12" r="1.7" />
      <circle cx="12" cy="12" r="1.7" />
      <circle cx="19" cy="12" r="1.7" />
    </svg>
  )
}

/** 打开外部链接。 */
export function ArrowUpRightIcon({ size = 13 }: { readonly size?: number }): ReactNode {
  return (
    <StrokeIcon size={size}>
      <path d="M7 17 17 7M8.5 7H17v8.5" />
    </StrokeIcon>
  )
}

/** 五角星（GitHub Star / 装饰）。 */
export function StarIcon({ size = 14 }: { readonly size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M12 2.6l2.9 5.88 6.49.94-4.7 4.58 1.11 6.46L12 17.4l-5.8 3.06 1.1-6.46L2.61 9.42l6.49-.94L12 2.6Z" />
    </svg>
  )
}

/** GitHub 官方 Octocat 标（GitHub brand mark）。 */
export function GitHubMark({ size = 20 }: { readonly size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      role="presentation"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  )
}
