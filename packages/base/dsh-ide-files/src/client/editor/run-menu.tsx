/**
 * 运行 gutter 菜单的**渲染层**（票 07）：gutter 事件 → 平台 `Menu`。
 *
 * ## 为什么是"一层 React"而不是 CodeMirror 扩展
 *
 * 手势发生在 CodeMirror 的 gutter DOM 里（没有 React 上下文），菜单必须是平台
 * `Menu`（键盘走位、主题令牌、定位能力全部自带）。所以 `run-gutter.ts`
 * 只产出一份纯数据请求（`RunMenuRequest`），由本层用 `RunMenuHost` 接住再渲染 ——
 * 和 `java-hover-card.tsx` 把"CodeMirror 指针事件 → 平台 HoverCard"是同一种分工。
 *
 * ## 锚在点击位置（票 10：不再让列表走 CSS anchor 定位）
 *
 * `Menu` 的指针锚定参数是 `anchorPoint`（与 `event.clientX/clientY` 同一客户端
 * 视口坐标系）。平台在 `portal` 模式下把**列表** portal 到 body，再用
 * `position-anchor` / `anchor()` 把它挂到包裹元素上 —— 这条链一旦解析不到锚点，
 * 列表会退回 `.portal` 的 `bottom/right: 12px`，也就是用户报的「菜单跑到窗口
 * 右下角、离按钮很远」。
 *
 * 所以本层**只用 `anchorPoint`，不给 `Menu` 传 `portal`**：`Menu` 会把零尺寸的
 * 包裹元素 `position: fixed` 钉在点击坐标上，列表用普通的
 * `position: absolute; top: calc(100% + 4px); left: 0`（下半屏是 `bottom`）落在
 * 包裹元素旁边 —— 纯静态定位，不依赖任何 CSS anchor 解析。**整棵 `Menu` 仍然
 * 由本层 `createPortal` 到 `document.body`**：
 *
 * - 编辑器所在面板有 `contain: size layout paint`，fixed 后代会以面板为包含块
 *   （不 portal 就整体偏移）；
 * - 包裹元素在 body 里，列表也跟着在 body 里，不会被面板的 overflow 裁切。
 *
 * ## 键盘与焦点
 *
 * `autoFocus` 让第一项拿到焦点，之后上下箭头 / Home / End / Enter / Esc 都是平台
 * `Menu` 的实现。菜单的锚点是零尺寸占位元素（没有可回焦的按钮），所以**焦点回到
 * 编辑器**由本层负责：Esc、选中一项都 `editor.focus()`。点外面关掉不动焦点
 * （用户已经点在自己想去的地方了）。
 *
 * ## 没有过渡动画
 *
 * 本层不加任何 transition / animation；`Menu` 自己也没有。`prefers-reduced-motion`
 * 那条只管 gutter 图标（见 `styles.ts`）。
 */
import { useCallback, useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Menu, MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import type { EditorView } from '@codemirror/view'
import type { RunMenuEntry, RunMenuHost, RunMenuId, RunMenuRequest } from './run-gutter.js'
import { runMenuPlacementOf } from './run-gutter.js'

/** 悬停层 props（由 `CodeEditor` 按文件实例注入）。 */
export interface RunMenuLayerProps {
  /** 当前编辑器（只用于菜单关闭后把焦点还回去；锚点坐标来自请求本身）。 */
  readonly editor: EditorView
  /** 菜单宿主：本层挂载时填 `open`，卸载时置空。 */
  readonly host: RunMenuHost
}

/**
 * 一行文案：菜单项标签（快捷键由 `Menu` 放右侧）。
 *
 * 今天 `runMenuEntries` 只产出可执行项（spec D5：不可用动作整项不出现），所以
 * `hint` 分支实际用不到；保留它是平台 `MenuItemButton` 禁用态的第二行能力，
 * 避免以后加"禁用但仍可见"的项时又被省略号截掉原因。
 * @param props.label - 菜单文字。
 * @param props.hint - 禁用原因（可用项不传）。
 * @returns 行内容。
 */
function RowCaption(props: { readonly label: string; readonly hint?: string | undefined }): ReactNode {
  return (
    <span className="dsh-files-run-menu-row">
      <span>{props.label}</span>
      {props.hint === undefined ? null : <span className="dsh-files-run-menu-hint">{props.hint}</span>}
    </span>
  )
}

/**
 * 把模型里的快捷键提示（`Shift+F10`）翻成平台 `shortcut`。
 *
 * `ShortcutKeys` 把每个元素渲染成一个 `<kbd>`，`+` 元素自带分隔样式 —— 所以拆成
 * `['Shift', '+', 'F10']`，不是 `['Shift', 'F10']`（那样会挤成两个相邻键帽）。
 * @param entry - 菜单项。
 * @returns 平台的快捷键描述；禁用项 / 没有快捷键时为 undefined。
 */
function shortcutOf(entry: RunMenuEntry): { keys: readonly string[]; aria: string } | undefined {
  if (!entry.enabled || entry.hint === undefined) return undefined
  const keys = entry.hint.split('+').flatMap((key, index) => (index === 0 ? [key] : ['+', key]))
  return { keys, aria: entry.hint }
}

/** 菜单浮层：只在有请求时挂载（hooks 因此不用处理"关着"的中间态）。 */
function RunMenuPopup(props: {
  readonly request: RunMenuRequest
  readonly editor: EditorView
  readonly onClose: () => void
}): ReactNode {
  const { request, editor, onClose } = props

  /** 选中：先关菜单、把焦点还给编辑器，再执行（失败提示条要挂在有焦点的编辑器上）。 */
  const activate = useCallback(
    (id: RunMenuId): void => {
      onClose()
      editor.focus()
      request.onSelect(id)
    },
    [onClose, editor, request],
  )

  /*
   * Esc：平台 `Menu` 自己会 preventDefault + onClose，但它的锚点里没有可回焦的
   * 按钮，焦点会掉到 body。这里补一次 editor.focus()。
   *
   * ⚠️ 监听走 capture，除了「关菜单 + 回焦」什么都不做：平台的 Escape 处理器先注册
   *    （子组件 effect 先跑），两边各做各的，不依赖执行顺序。
   */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      onClose()
      editor.focus()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [editor, onClose])

  /*
   * 锚点 = 这次手势的客户端视口坐标；下半屏时往上翻（横向夹取见 run-gutter 的
   * `runMenuPlacementOf`）。每次挂载只算一次。
   */
  const placement = runMenuPlacementOf({
    x: request.x,
    y: request.y,
    viewportHeight: window.innerHeight,
    viewportWidth: window.innerWidth,
  })

  /*
   * 整棵 `Menu` portal 到 body（见文件头）：面板的 `contain` 会让 fixed 包裹元素
   * 以面板为包含块；列表本身不再 portal —— 它作为零尺寸 fixed 包裹元素的绝对定位
   * 子节点直接落在点击点旁边，不依赖 CSS anchor 解析。
   */
  return createPortal(
    <Menu
      open
      autoFocus
      compact
      side={placement.side}
      anchorPoint={placement.anchorPoint}
      // 就地定位的列表没有平台 portal 的 1100 z-index；用根包裹元素把层级抬回来，
      // 避免菜单被底部工作台 / 浮动面板盖住（见 styles.ts 的同名规则）。
      className="dsh-files-run-menu-root"
      listClassName="dsh-files-run-menu"
      // 指针定位走 anchorPoint；`anchor` 只是 API 必填的触发元素占位（零尺寸）。
      anchor={<span />}
      items={[]}
      onClose={onClose}
    >
      {request.entries.map((entry) => (
        <MenuItemButton
          key={entry.id}
          separatorBefore={entry.separatorBefore}
          disabled={!entry.enabled}
          shortcut={shortcutOf(entry)}
          onSelect={() => {
            activate(entry.id)
          }}
        >
          <RowCaption label={entry.label} hint={entry.enabled ? undefined : entry.hint} />
        </MenuItemButton>
      ))}
    </Menu>,
    document.body,
  )
}

/**
 * 编辑器的运行菜单层。
 *
 * 挂在 `CodeEditor` 的 React 树里（编辑器 host 的兄弟节点），所以编辑器的生命周期
 * 就是菜单的生命周期：编辑器卸载 → 本层卸载 → 菜单消失。宿主对象只是"gutter 事件
 * 到本层"的通道，不持有菜单实现。
 * @param props - 见 {@link RunMenuLayerProps}。
 * @returns 没有请求时什么都不渲染。
 */
export function RunMenuLayer(props: RunMenuLayerProps): ReactNode {
  const { editor, host } = props
  const [request, setRequest] = useState<RunMenuRequest | null>(null)

  // 宿主接线：gutter 每次开菜单只是 setState；卸载时归还空实现。
  useLayoutEffect(() => {
    host.open = (next) => {
      setRequest(next)
    }
    return () => {
      host.open = () => {
        /* 卸载后不再有菜单。 */
      }
    }
  }, [host])

  const close = useCallback((): void => {
    setRequest(null)
  }, [])

  if (request === null) return null
  /*
   * 不再套 0×0 的 fixed 宿主 div（那是旧的「量矩形」定位机制，已删）：
   * 定位完全由 `RunMenuPopup` 的 `anchorPoint` + portal 负责，层本身不占布局。
   */
  return <RunMenuPopup request={request} editor={editor} onClose={close} />
}
