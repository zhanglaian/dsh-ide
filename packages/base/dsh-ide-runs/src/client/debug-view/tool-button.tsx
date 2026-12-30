/**
 * 调试视图的**图标按钮**（票 06 从 `services-pane.tsx` 抽出来的第一个小组件）。
 *
 * 只做"图标 + `aria-label`/`title` 双保险 + 危险/开关态"这一件事，样式全内联
 * （`:hover` / `:focus-visible` 在 `services-styles.ts` 的 `.dsh-runs-svc-tool`）。
 */
import type { ReactNode } from 'react'

/** 工具条上的一个图标按钮（`aria-label` + `title` 双保险）。 */
export function ToolButton({
  label,
  disabled,
  danger,
  active,
  name,
  onClick,
  children,
}: {
  readonly label: string
  readonly disabled: boolean
  readonly danger?: boolean
  /** 开关型按钮（静音 / 断点列表）：按下时保持高亮。 */
  readonly active?: boolean
  /** 动作名（渲染成 `data-services-act`，给 E2E / 调试用）。 */
  readonly name?: string
  readonly onClick: () => void
  readonly children: ReactNode
}): ReactNode {
  return (
    <button
      type="button"
      className="dsh-runs-svc-tool"
      {...(name === undefined ? {} : { 'data-services-act': name })}
      style={{
        ...S.tool,
        ...(danger === true ? S.toolDanger : {}),
        ...(active === true ? S.toolActive : {}),
        ...(disabled ? S.toolOff : {}),
      }}
      title={label}
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

/** 两撮按钮之间的竖线分隔。 */
export function ToolSeparator(): ReactNode {
  return <span style={SEP} />
}

/** 按钮样式（从服务窗口原样搬来；四个底部窗口共用）。 */
const S = {
  tool: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '21px',
    height: '20px',
    padding: 0,
    border: 'none',
    borderRadius: '4px',
    background: 'transparent',
    color: 'var(--dsw-alias-label-secondary)',
    cursor: 'pointer',
  },
  toolDanger: { color: 'var(--dsw-alias-state-error-primary)' },
  /**
   * 开关型按钮按下态：平台 ghost-active 底色 + 品牌色描边 + 品牌色图标。
   *
   * 以前只用 `bg-multi-select` 底色，工具栏上太淡，用户点了「忽略断点」后
   * 看不出它是否还选着；换成平台 active 填充 / 边框令牌 + 品牌色前景后，
   * 选中态在浅色 / 深色主题下都能一眼区分，且不改按钮尺寸。
   */
  toolActive: {
    background: 'var(--dsw-alias-button-ghost-active-fill)',
    boxShadow: 'inset 0 0 0 1px var(--dsw-alias-button-ghost-active-border)',
    color: 'var(--dsw-alias-brand-primary)',
  },
  toolOff: { opacity: 0.3, cursor: 'default' },
} as const

/** 分隔线样式。 */
const SEP = {
  flex: '0 0 auto',
  width: '1px',
  height: '12px',
  background: 'var(--dsw-alias-border-l2)',
  margin: '0 3px',
} as const
