/**
 * `body` 层固定宿主。
 *
 * ## 为什么是独立一层，而不是塞进某个槽
 *
 * 底部工作台要横向撑满**整个窗口**（左到导航栏右边、右到右栏左边）。槽里的
 * 盒子宽度由宿主决定，塞进去只能拿到那个槽的宽度。所以自己起一层：
 *
 * ```
 * position: fixed; inset: 0; height: 100vh;
 * z-index: 25; pointer-events: none; overflow: clip;
 * ```
 *
 * `pointer-events: none` 是关键：这一层盖住了整个视口，不关掉指针事件的话
 * 下面的会话区、按钮全都点不到。面板自己再 `pointer-events: auto` 收回来。
 *
 * ## z-index 契约（25）
 *
 * - **> 20**：宿主 AppFrame 的 overlay 层，否则会被盖住；
 * - **< 30**：宿主 `ui-cordis` 的动态插件面板，否则会盖住别人的面板；
 * - **< 100+**：DSH 自己的浮层（对话框、菜单、灯箱），否则弹窗会被工作台压住。
 *
 * 这三个数都是**别人的**契约，改动前先确认宿主没变。
 */
import { createRoot, type Root } from 'react-dom/client'
import type { ReactNode } from 'react'

/** 宿主元素。 */
let host: HTMLElement | undefined

/** React 根。 */
let root: Root | undefined

/**
 * 挂载工作台层。
 *
 * @param render - 渲染函数。
 * @returns 卸载函数。
 */
export function mountLayer(render: () => ReactNode): () => void {
  const element = document.createElement('div')
  element.className = 'dsh-wb-host'
  element.setAttribute('data-dsh-workbench-host', '')
  document.body.append(element)
  host = element
  root = createRoot(element)
  root.render(render())

  return () => {
    root?.unmount()
    root = undefined
    element.remove()
    host = undefined
  }
}

/**
 * 取宿主元素（调试/测试用）。
 *
 * @returns 元素。
 */
export function layerHost(): HTMLElement | undefined {
  return host
}
