/**
 * 两栏之间的**可拖动分隔条**。
 *
 * ## 为什么拖动时不进 React
 *
 * 拖动每帧都会触发 `pointermove`；如果每帧 `setState`，整个 Services（左边是
 * 应用树、右边是变量列表）都要重渲染，60fps 下必掉帧。所以这里和底部工作台的
 * 高度拖动条同一个套路：**拖动只写 DOM + ref，松手才落库**。
 *
 * ## 键盘也要能调
 *
 * WCAG 2.2 明确要求"拖动操作必须有单指/键盘替代"。所以分隔条是可聚焦的
 * `role="separator"`，`←/→` 每按一次移动 16px，`Home/End` 到最小/最大。
 */
import { useCallback, useRef, type PointerEvent as ReactPointerEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react'

/** props。 */
export interface SplitHandleProps {
  /** 当前宽度（像素，用户意图）。 */
  readonly width: number
  readonly min: number
  readonly max: number
  /** 拖动过程中把宽度写进目标元素（**不**进 state）。 */
  readonly apply: (width: number) => void
  /** 松手 / 键盘调整后落库。 */
  readonly commit: (width: number) => void
  /** 无障碍名字（"左侧应用列表宽度"这类）。 */
  readonly label: string
}

/**
 * 分隔条。
 * @param props - 见 {@link SplitHandleProps}。
 * @returns 分隔条元素。
 */
export function SplitHandle({ width, min, max, apply, commit, label }: SplitHandleProps): React.ReactElement {
  const dragging = useRef(false)
  const latest = useRef(width)

  const clamp = useCallback((value: number): number => Math.round(Math.min(Math.max(value, min), max)), [min, max])

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      event.preventDefault()
      const startX = event.clientX
      const startWidth = width
      const node = event.currentTarget
      node.setPointerCapture(event.pointerId)
      dragging.current = true
      node.dataset.dragging = 'true'
      const onMove = (move: PointerEvent): void => {
        const next = clamp(startWidth + (move.clientX - startX))
        latest.current = next
        apply(next)
      }
      const onUp = (): void => {
        dragging.current = false
        delete node.dataset.dragging
        node.removeEventListener('pointermove', onMove)
        node.removeEventListener('pointerup', onUp)
        node.removeEventListener('pointercancel', onUp)
        commit(latest.current)
      }
      node.addEventListener('pointermove', onMove)
      node.addEventListener('pointerup', onUp)
      node.addEventListener('pointercancel', onUp)
    },
    [apply, clamp, commit, width],
  )

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 64 : 16
      let next: number | undefined
      switch (event.key) {
        case 'ArrowLeft':
          next = width - step
          break
        case 'ArrowRight':
          next = width + step
          break
        case 'Home':
          next = min
          break
        case 'End':
          next = max
          break
        default:
          return
      }
      event.preventDefault()
      const value = clamp(next)
      apply(value)
      commit(value)
    },
    [apply, clamp, commit, max, min, width],
  )

  return (
    <div
      className="dsh-runs-svc-split"
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
    />
  )
}
