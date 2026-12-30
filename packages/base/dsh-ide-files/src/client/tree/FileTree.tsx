/**
 * 文件树。
 *
 * ## 交互（逐条对齐 VSCode 的资源管理器）
 *
 * | 操作 | 行为 |
 * |---|---|
 * | 单击文件 | **预览标签**打开（标题斜体，会被下一个单击替换） |
 * | 双击文件 | **固定**为新页签 |
 * | 单击目录 | 选中 + 展开/折叠 |
 * | 方向键上下 | 在**可见行**之间移动焦点 |
 * | 方向键右 | 目录：展开；已展开则进第一个子项 |
 * | 方向键左 | 目录：折叠；已折叠则跳到父目录 |
 * | 回车 | 目录展开/折叠；文件按双击处理（固定） |
 * | 右键 | 上下文菜单 |
 *
 * ## 为什么键盘导航在这里特别简单
 *
 * 因为树已经被**拍平成行列表**（`model.ts` 的 `flatten`）。"下一个可见行"就是
 * `index + 1`；"父目录"就是往上找第一个 `depth` 更小的行。嵌套结构里这两个
 * 都要写递归。
 *
 * ## 单击/双击不打架
 *
 * 浏览器在双击时会先发两次 `click`。如果单击就固定页签，双击会变成
 * "先固定一次、再固定一次"。这里的做法：单击走**预览槽**（可替换，幂等无害），
 * 双击走**固定**。两次单击的效果是"预览槽被同一个文件替换两次"，视觉上无差别。
 */
import { useCallback, useEffect, useRef, type ReactNode } from 'react'
import { t } from '../locale/index.js'
import { FileTypeIcon, IconChevronRightOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import type { FlatRow } from './model.js'

/** 文件树 props。 */
/**
 * 点击时按下的修饰键。
 *
 * 单列出来（而不是直接传 `MouseEvent`）的原因：`FileTree` 是 `memo` 的，
 * 而它的子行组件只该吃"两个布尔值"这种稳定输入 —— 传事件对象会让每一行都
 * 拿到一个新引用，`memo` 直接失效（见本文件头关于 `memo` 的说明）。
 */
export interface RowModifiers {
  /** Ctrl（Windows/Linux）或 Cmd（macOS）：加选/取消选。 */
  readonly additive: boolean
  /** Shift：区间选择。 */
  readonly shift: boolean
}

export interface FileTreeProps {
  readonly rows: readonly FlatRow[]
  /** 选中的路径集合。 */
  readonly selected: ReadonlySet<string>
  /** 键盘焦点所在的行。 */
  readonly focused: string | undefined
  /** 当前在**预览槽**里的文件路径（画斜体）。 */
  readonly previewPath: string | undefined
  /** 拖拽悬停的**目标目录**（相对路径；`''` = 工作区根）。 */
  readonly dropPath?: string | undefined
  /** 单击 / 双击。 */
  readonly onActivate: (row: FlatRow, mode: 'single' | 'pin', modifiers?: RowModifiers) => void
  /** 目录展开/折叠。 */
  readonly onToggle: (row: FlatRow) => void
  /** 右键某一行。 */
  readonly onRowContextMenu: (row: FlatRow, x: number, y: number) => void
  /** 在空白处右键。 */
  readonly onBackgroundContextMenu: (x: number, y: number) => void
  /** 清空选中与聚焦态（点空白处 / Esc）。 */
  readonly onClearSelection?: () => void
  /** 焦点移动。 */
  readonly onFocusRow: (path: string) => void
}

/**
 * 渲染文件树。
 *
 * @param props - 见 {@link FileTreeProps}。
 * @returns 树。
 */
export function FileTree(props: FileTreeProps): ReactNode {
  const { rows, selected, focused, previewPath, dropPath } = props
  const host = useRef<HTMLDivElement | null>(null)

  // 焦点行滚进视口。
  useEffect(() => {
    if (focused === undefined) return
    const node = host.current?.querySelector<HTMLElement>(`[data-path="${cssEscape(focused)}"]`)
    node?.scrollIntoView({ block: 'nearest' })
  }, [focused])

  const indexOfFocused = rows.findIndex((row) => row.path === focused)

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (rows.length === 0) return
      const current = indexOfFocused === -1 ? 0 : indexOfFocused
      const row = rows[current]
      if (row === undefined) return
      switch (event.key) {
        case 'ArrowDown': {
          event.preventDefault()
          const next = rows[Math.min(current + 1, rows.length - 1)]
          if (next !== undefined) props.onFocusRow(next.path)
          return
        }
        case 'ArrowUp': {
          event.preventDefault()
          const previous = rows[Math.max(current - 1, 0)]
          if (previous !== undefined) props.onFocusRow(previous.path)
          return
        }
        case 'ArrowRight': {
          event.preventDefault()
          if (row.kind !== 'directory') return
          if (!row.expanded) {
            props.onToggle(row)
            return
          }
          const child = rows[current + 1]
          if (child !== undefined && child.depth > row.depth) props.onFocusRow(child.path)
          return
        }
        case 'ArrowLeft': {
          event.preventDefault()
          if (row.kind === 'directory' && row.expanded) {
            props.onToggle(row)
            return
          }
          for (let index = current - 1; index >= 0; index--) {
            const candidate = rows[index]
            if (candidate !== undefined && candidate.depth < row.depth) {
              props.onFocusRow(candidate.path)
              return
            }
          }
          return
        }
        case 'Enter': {
          event.preventDefault()
          props.onActivate(row, row.kind === 'directory' ? 'single' : 'pin')
          return
        }
        case 'Escape': {
          props.onClearSelection?.()
          return
        }
        default:
          return
      }
    },
    [rows, indexOfFocused, props],
  )

  return (
    <div
      className="dsh-files-tree"
      ref={host}
      role="tree"
      tabIndex={0}
      onKeyDown={onKeyDown}
      onClick={(event) => {
        // 点空白处（容器本身，不是某一行）取消选中。
        if (event.target === host.current) props.onClearSelection?.()
      }}
      onContextMenu={(event) => {
        // 空白处右键：只有点在容器本身（不是某一行）时才算。
        if (event.target === host.current) {
          event.preventDefault()
          props.onBackgroundContextMenu(event.clientX, event.clientY)
        }
      }}
    >
      {rows.map((row) => {
        const isSelected = selected.has(row.path)
        const classes = ['dsh-files-tree-row']
        if (isSelected) classes.push('is-selected')
        if (row.path === focused) classes.push('is-focused')
        if (row.kind === 'directory') classes.push('is-dir')
        if (row.kind === 'file' && row.path === previewPath) classes.push('is-preview')
        // 拖拽悬停：目录行高亮表示"松手会进这个目录"；文件行高亮表示"进它的父目录"。
        if (dropPath !== undefined && row.path === dropPath) classes.push('is-drop')
        return (
          <div
            key={row.path}
            className={classes.join(' ')}
            role="treeitem"
            data-path={row.path}
            data-kind={row.kind}
            aria-selected={isSelected}
            aria-expanded={row.kind === 'directory' ? row.expanded : undefined}
            title={row.git === undefined ? row.path : `${row.path} · ${row.git}`}
            data-git={row.git}
            style={{ paddingLeft: `${String(6 + row.depth * 12)}px` }}
            onClick={(event) => {
              // 修饰键**必须**从事件里现取：`props` 里没有它们。
              props.onActivate(row, 'pin', {
                additive: event.ctrlKey || event.metaKey,
                shift: event.shiftKey,
              })
            }}
            onDoubleClick={() => {
              props.onActivate(row, 'pin')
            }}
            onContextMenu={(event) => {
              event.preventDefault()
              event.stopPropagation()
              props.onFocusRow(row.path)
              props.onRowContextMenu(row, event.clientX, event.clientY)
            }}
          >
            <span
              className={row.kind === 'directory' ? (row.expanded ? 'dsh-files-tree-twisty is-open' : 'dsh-files-tree-twisty') : 'dsh-files-tree-twisty is-leaf'}
              aria-hidden="true"
              onClick={(event) => {
                if (row.kind !== 'directory') return
                event.stopPropagation()
                props.onToggle(row)
              }}
            >
              <IconChevronRightOutlineMedium size={10} />
            </span>
            <span className="dsh-files-tree-icon" aria-hidden="true">
              {/* 平台自己的文件类型插画：48 类代码/配置文件全彩，其余走分类色纸页。
                  和宿主资源管理器里看到的**是同一套**（`FileTypeIcon` 就在客户端已经
                  持有的种子模块里，不新增任何依赖）。目录走宿主那张单色文件夹。 */}
              {row.kind === 'directory' ? (
                <FileTypeIcon kind="folder" size={14} />
              ) : (
                <FileTypeIcon path={row.path} size={14} />
              )}
            </span>
            <span className="dsh-files-tree-name">{row.name}</span>
            {row.loading ? <span className="dsh-files-tree-badge">{t('tree.loading')}</span> : null}
            {row.error !== undefined ? (
              <span className="dsh-files-tree-badge" title={row.error}>
                {t('tree.error')}
              </span>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

/**
 * 把路径转义成可以放进 `querySelector` 属性选择器的形式。
 *
 * 路径里可能出现引号、空格、反斜杠 —— 直接插进 `[data-path="…"]` 会语法错误。
 *
 * @param value - 原值。
 * @returns 转义后的值。
 */
function cssEscape(value: string): string {
  return value.replace(/["\\]/g, '\\$&')
}
