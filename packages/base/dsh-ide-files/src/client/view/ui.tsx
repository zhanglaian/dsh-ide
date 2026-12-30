/**
 * 视图层共用的小零件。
 *
 * 这里的按钮**故意不用**平台的 `Button`：平台的按钮是为表单和对话框设计的
 * （有内边距、有最小宽度），塞进 24px 高的标题栏会撑破布局。所以标题栏上的
 * 控件是自绘的，但**只用令牌上色** —— 皮肤契约照样成立。
 */
import type { ReactNode } from 'react'

/** 图标按钮的 props。 */
export interface IconButtonProps {
  /** 无障碍名 / tooltip。 */
  readonly label: string
  readonly onClick: () => void
  readonly children: ReactNode
  readonly disabled?: boolean
  readonly active?: boolean
  readonly danger?: boolean
}

/**
 * 一个 24×24 的图标按钮。
 *
 * @param props - 见 {@link IconButtonProps}。
 * @returns 按钮。
 */
export function IconButton({ label, onClick, children, disabled, active, danger }: IconButtonProps): ReactNode {
  const classes = ['dsh-files-icon']
  if (active === true) classes.push('is-active')
  if (danger === true) classes.push('is-danger')
  return (
    <button
      type="button"
      className={classes.join(' ')}
      title={label}
      aria-label={label}
      disabled={disabled === true}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

/** 文字按钮的 props。 */
export interface TextButtonProps {
  readonly label: string
  readonly onClick: () => void
  readonly children?: ReactNode
  readonly disabled?: boolean
  readonly primary?: boolean
}

/**
 * 一个文字按钮。
 *
 * @param props - 见 {@link TextButtonProps}。
 * @returns 按钮。
 */
export function TextButton({ label, onClick, children, disabled, primary }: TextButtonProps): ReactNode {
  return (
    <button
      type="button"
      className={primary === true ? 'dsh-files-btn is-primary' : 'dsh-files-btn'}
      title={label}
      disabled={disabled === true}
      onClick={onClick}
    >
      {children ?? label}
    </button>
  )
}

/** 加载指示器。 */
export function Spinner(): ReactNode {
  return <span className="dsh-files-spinner" role="progressbar" aria-hidden="true" />
}

/** 面包屑的 props。 */
export interface BreadcrumbProps {
  /** 工作区根绝对路径（hover 时显示）。 */
  readonly root: string
  /** 工作区相对路径。 */
  readonly path: string
  /** 点击某一段目录。 */
  readonly onOpenDir?: ((dir: string) => void) | undefined
}

/**
 * 路径面包屑。
 *
 * 根目录名用 `root` 的末段（不是写死的"工作区"）—— 用户看到的是自己项目的名字。
 *
 * @param props - 见 {@link BreadcrumbProps}。
 * @returns 面包屑。
 */
export function Breadcrumb({ root, path, onOpenDir }: BreadcrumbProps): ReactNode {
  const segments = path.split('/').filter((part) => part !== '')
  const rootName = root.split(/[/\\]/).filter((part) => part !== '').pop() ?? root
  const nodes: ReactNode[] = []
  /*
   * 根**未知**时（`workspaceRoot` 拿不到，见 `tabs/store.ts` 的说明）不画根那一节，
   * 否则面包屑会变成 `/pnpm-workspace.yaml` —— 看着像一个从文件系统根开始的
   * 绝对路径，其实是工作区相对路径，会误导人。
   */
  const knownRoot = rootName !== ''
  if (knownRoot) {
    nodes.push(
      <span className="dsh-files-crumb" key="__root" title={root}>
        {rootName}
      </span>,
    )
  }
  let accumulated = ''
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index] as string
    accumulated = accumulated === '' ? segment : `${accumulated}/${segment}`
    const isLast = index === segments.length - 1
    const dir = accumulated
    // 根未知时第一节前面没有分隔符（它就是路径的开头）。
    if (knownRoot || index > 0) {
      nodes.push(
        <span className="dsh-files-crumb-sep" key={`sep-${dir}`} aria-hidden="true">
          /
        </span>,
      )
    }
    nodes.push(
      isLast || onOpenDir === undefined ? (
        <span className="dsh-files-crumb is-last" key={dir}>
          {segment}
        </span>
      ) : (
        <button
          type="button"
          className="dsh-files-crumb is-link"
          key={dir}
          onClick={() => {
            onOpenDir(dir)
          }}
        >
          {segment}
        </button>
      ),
    )
  }
  return <nav className="dsh-files-crumbs">{nodes}</nav>
}
