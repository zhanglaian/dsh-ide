/**
 * 位置选择列表的**宿主**：把纯视图挂到页面上，接管键盘 / 点击 / 关闭（票 06）。
 *
 * ## 为什么用命令式 React 根，而不是再包一个常驻组件
 *
 * 列表由 CodeMirror 的按键处理器异步触发，那一刻没有 React 渲染上下文。仓库里
 * 已有先例（`chunks/sheet.ts` 用 `createRoot` 挂表格预览），这里照着做：打开时
 * 建一个根、关闭时 `unmount` + 摘节点，不给编辑器组件树加状态。
 *
 * ## 键盘归属
 *
 * 监听在 `document` 的**捕获阶段**：↑↓ / Home / End / Enter / Esc 由列表处理并
 * `preventDefault + stopPropagation`，编辑器与平台都收不到（否则 Enter 会往文档
 * 里插换行、Esc 会掉到别处）。其它键原样放行 —— 列表不是模态输入框。
 *
 * Esc 取消要**把焦点还给编辑器**（IDEA 同款），否则用户取消后按键落到别处。
 *
 * ## 可注入的渲染器
 *
 * `openLocationChooser` 的宿主逻辑（键盘、关闭、单例、焦点归还）与 React 渲染
 * 分开：`createLocationChooserHost({ renderer })` 允许测试注入假渲染器，断言
 * 「关闭幂等 / 关闭后能再打开 / 打开新的会顶掉旧的」而不需要真 DOM 布局。
 */
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { EditorView } from '@codemirror/view'
import { LocationChooser, type LocationChooserProps } from './LocationChooser.js'
import { registerLocationChooserCloser } from './location-chooser-port.js'
import { chooserKeyAction, moveChooserIndex, type LocationChoice } from './location-choice.js'

/**
 * 列表尺寸（与 `styles.ts` 里 `.dsh-files-symbol-menu` 的 CSS **单一来源对齐**：
 * `width: 340px`、`max-height: 280px`）。宿主只用它们做贴边夹取。
 */
export const LOCATION_MENU_WIDTH = 340
export const LOCATION_MENU_HEIGHT = 280

/** 一个已挂载的列表（渲染器实现 update / unmount）。 */
export interface LocationChooserMount {
  /** 重新渲染（选中态变化）。 */
  update(props: LocationChooserProps): void
  /** 卸载并摘掉 DOM。 */
  unmount(): void
  /** 浮层根节点（宿主判断「点里面还是点外面」用；假渲染器可以不给）。 */
  readonly root?: Element | undefined
}

/** 视图渲染器（默认 React；测试可注入假实现）。 */
export interface LocationChooserRenderer {
  /** 挂载视图。 */
  mount(props: LocationChooserProps): LocationChooserMount
}

/** 打开列表的参数。 */
export interface OpenLocationChooserOptions {
  readonly view: EditorView
  readonly title: string
  readonly hint: string
  readonly choices: readonly LocationChoice[]
  readonly onSelect: (choice: LocationChoice) => void
}

/** 位置列表宿主（同一时刻最多一个列表）。 */
export interface LocationChooserHost {
  /** 打开（会先关掉已打开的）。 */
  open(options: OpenLocationChooserOptions): () => void
  /** 关闭（幂等；没打开时什么都不做）。 */
  close(): void
  /** 当前是否打开（诊断 / 测试用）。 */
  isOpen(): boolean
}

/** 默认渲染器：命令式 React 根（列表打开期间没有 React 上下文）。 */
export const reactLocationChooserRenderer: LocationChooserRenderer = {
  mount(props) {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    root.render(createElement(LocationChooser, props))
    return {
      root: host,
      update(next) {
        root.render(createElement(LocationChooser, next))
      },
      unmount() {
        root.unmount()
        host.remove()
      },
    }
  },
}

/**
 * 造一个位置列表宿主。
 *
 * @param options - 可选：注入渲染器 / 测量函数（测试用）。
 * @returns 宿主。
 */
export function createLocationChooserHost(options: {
  readonly renderer?: LocationChooserRenderer
  readonly measure?: (view: EditorView) => { readonly left: number; readonly top: number }
} = {}): LocationChooserHost {
  const renderer = options.renderer ?? reactLocationChooserRenderer
  /** 当前打开的列表（关闭句柄）。 */
  let active: { readonly close: (restoreFocus: boolean) => void } | undefined

  /**
   * 列表摆在哪：默认贴编辑器左上角，超出视口就收回来。
   *
   * @param view - 编辑器。
   * @returns 视口坐标。
   */
  const measureOf =
    options.measure ??
    ((view: EditorView) => {
      const rect = view.dom.getBoundingClientRect()
      const viewportWidth =
        typeof window === 'undefined' || window.innerWidth === undefined ? 1024 : window.innerWidth
      const viewportHeight =
        typeof window === 'undefined' || window.innerHeight === undefined ? 768 : window.innerHeight
      return {
        left: Math.max(8, Math.min(rect.left + 12, viewportWidth - LOCATION_MENU_WIDTH - 8)),
        top: Math.max(8, Math.min(rect.top + 38, viewportHeight - LOCATION_MENU_HEIGHT - 8)),
      }
    })

  const closeCurrent = (restoreFocus: boolean): void => {
    active?.close(restoreFocus)
  }

  return {
    isOpen: () => active !== undefined,
    close() {
      closeCurrent(true)
    },
    open(openOptions) {
      // 新的顶掉旧的（不把焦点还给编辑器，马上要挂新列表）。
      closeCurrent(false)
      const doc = globalThis.document
      /** 当前键盘选中的下标。 */
      let activeIndex = 0
      const position = measureOf(openOptions.view)

      /** 当前要渲染的 props（选中态 / 位置都在里面）。 */
      const propsOf = (): LocationChooserProps => ({
        title: openOptions.title,
        hint: openOptions.hint,
        choices: openOptions.choices,
        activeIndex,
        left: position.left,
        top: position.top,
        onHover: (index: number) => {
          activeIndex = index
          render()
        },
        onSelect: (index: number) => {
          select(index)
        },
        onCancel: () => {
          close(true)
        },
      })

      const mount = renderer.mount(propsOf())

      /** 重新渲染（选中态变化）。 */
      const render = (): void => {
        mount.update(propsOf())
      }

      const onKeyDown = (event: KeyboardEvent): void => {
        const action = chooserKeyAction(event.key)
        if (action === 'none') return
        event.preventDefault()
        event.stopPropagation()
        if (action === 'cancel') {
          close(true)
          return
        }
        if (action === 'select') {
          select(activeIndex)
          return
        }
        activeIndex = moveChooserIndex(activeIndex, openOptions.choices.length, action)
        render()
      }

      const onMouseDown = (event: MouseEvent): void => {
        // 点浮层外面关闭；点里面交给 React 的 click 处理（这里不消费）。
        if (event.target instanceof Node && mount.root?.contains(event.target) === true) return
        close(true)
      }

      /** 关闭并（可选）把焦点还给编辑器。 */
      const close = (restoreFocus: boolean): void => {
        if (active?.close !== closeSelf) return
        active = undefined
        doc?.removeEventListener('keydown', onKeyDown, true)
        doc?.removeEventListener('mousedown', onMouseDown, true)
        mount.unmount()
        if (restoreFocus && openOptions.view.dom.isConnected) openOptions.view.focus()
      }

      /** 自身的关闭句柄（防止旧列表的延迟回调关掉新列表）。 */
      const closeSelf = (restoreFocus: boolean): void => {
        close(restoreFocus)
      }

      /** 选中第 index 行并关闭。 */
      const select = (index: number): void => {
        const choice = openOptions.choices[index]
        if (choice === undefined) {
          close(true)
          return
        }
        close(false)
        openOptions.onSelect(choice)
      }

      doc?.addEventListener('keydown', onKeyDown, true)
      doc?.addEventListener('mousedown', onMouseDown, true)
      active = { close: closeSelf }
      return () => {
        closeSelf(true)
      }
    },
  }
}

/** 进程内默认宿主（编辑器共用一个位置列表）。 */
const defaultHost = createLocationChooserHost()

/** 把关闭函数注册到无依赖端口，供 CodeEditor 卸载时调用（避免拖入 React 依赖链）。 */
registerLocationChooserCloser(() => {
  defaultHost.close()
})

/**
 * 打开位置选择列表（默认宿主）。
 *
 * @param options - 编辑器、文案、候选、选中回调。
 * @returns 关闭函数（幂等）。
 */
export function openLocationChooser(options: OpenLocationChooserOptions): () => void {
  return defaultHost.open(options)
}

/**
 * 关闭当前打开的位置列表（幂等；编辑器卸载 / 切文件时调，避免浮层留在 body 上）。
 */
export function closeLocationChooser(): void {
  defaultHost.close()
}
