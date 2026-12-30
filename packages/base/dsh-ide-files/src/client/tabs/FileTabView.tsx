/**
 * 内容区里的**文件编辑器组**。
 *
 * ## 结构
 *
 * ```
 * ┌ [对话] [轨迹] [编辑器 ✕] ──────────────────────┐  ← 平台画的页签条（`编辑器` 上的 ✕ 由 marker.ts 注入）
 * │ [📄 README.md ✕][📄 package.json ✕] [动作按钮] │  ← 编辑器页签条 + 动作（VSCode 布局：左页签右按钮）
 * │ src › docs › README.md                        │  ← FileViewer 的面包屑（VSCode 的 breadcrumbs 行）
 * │ 1  # dsh-plugins …                            │
 * └────────────────────────────────────────────────┘
 * ```
 *
 * 平台那边**只注册一个** `编辑器` 页签（`store.ts` 的 `FILES_VIEW_ID`），组里开哪些
 * 文件完全是本地状态 —— 所以切换文件不碰平台的选中态，也就不会出现"双击一个文件
 * 反而被弹回对话"那种事。
 *
 * ## 编辑器页签条的语义（逐条对齐 VSCode）
 *
 * - 单击侧边栏里的文件 → 进**预览页签**（标题斜体）；组里只保留一个，再单击别的就替换它；
 * - 双击 → **固定**（正常字重）；
 * - 页签上的 `✕` → 关掉它；关掉最后一个，`编辑器` 页签自己消失；
 * - 有未保存改动时关页签先问一句（自绘对话框，**不用**浏览器原生 `confirm`）—— 绝不静默丢弃。
 *
 * ## 平台注入的 `sessionId` 只用来做一致性校验
 *
 * 页签集是**按会话**的，而平台注册只有一个。切换会话时旧记录会被投影成新会话的，
 * 所以平台的 `sessionId` 和 store 里的 `sessionId` 应当一致；不一致只可能出现在
 * 切换会话的那一帧。这时把 store 切过去（自愈），不需要轮询。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { FileTypeIcon, IconCloseOutlineMedium, IconPlusOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import type { FilesCaps } from '../../contract.js'
import { t } from '../locale/index.js'
import { FileViewer } from '../view/FileViewer.js'
import { DocumentHost } from '../view/DocumentHost.js'
import { openAt } from '../view/nav.js'
import { isPathDirty, subscribeDirty } from '../view/document.js'
import { canSavePath, savePath } from '../view/save-registry.js'
import { clearDraft } from '../view/drafts.js'
import { useCaps } from '../use-caps.js'
import {
  closeAllTabs,
  closeOthers,
  closeSplit,
  closeTab,
  closeToRight,
  currentTarget,
  focusPane,
  labelOf,
  moveTabToPane,
  openFile,
  pinPreview,
  reorderTabs,
  selectTab,
  setActiveSession,
  toggleSplit,
  useFileTabs,
  type FileTarget,
  type TabRecord,
} from './store.js'
import { setViewActive } from './marker.js'
import { FileTabErrorDot } from './error-dot.js'
import { scrollbarMetrics } from './scrollbar.js'
import { ContextMenu, type MenuItem } from '../tree/ContextMenu.js'
import { UnsavedCloseDialog } from './UnsavedCloseDialog.js'

/**
 * 造编辑器组的组件。
 *
 * 之所以是"工厂"而不是直接导出组件：`store.ts` 不能 import 组件（会成环），
 * 只能由 `index.tsx` 在两边都就绪之后把组件**交给** store。
 *
 * @returns 可以直接交给 `slots.register` 的组件。
 */
export function makeFileGroupView(): (props: { sessionId: string }) => ReactNode {
  return function FileGroupView({ sessionId }: { sessionId: string }): ReactNode {
    return <FileGroupBody sessionId={sessionId} />
  }
}

/**
 * 编辑器组正文。
 *
 * @param props - 平台注入的会话 id。
 * @returns 页签条 + 当前文件的查看器。
 */
function FileGroupBody({ sessionId }: { readonly sessionId: string }): ReactNode {
  const tabs = useFileTabs()
  const caps: FilesCaps = useCaps()

  /**
   * 会话不一致 → **自愈**。
   *
   * 页签集是全局的，所以"右栏关着的时候用户切了会话"会让上一个会话的文件留在
   * 新会话的内容区里。平台把当前会话注进 props，和 store 里的一比对就知道过期了。
   */
  const stale = tabs.sessionId !== undefined && tabs.sessionId !== sessionId
  useEffect(() => {
    if (stale) setActiveSession(sessionId)
  }, [stale, sessionId])

  /*
   * ★ 文件视图**占着内容区**期间，把对话输入框收掉（用户明确要求）。
   *
   *   平台的 `conversation.view` 是 `only: viewId` 渲染的 —— 同一时刻只挂一个视图，
   *   所以"挂上了"就等于"我是当前视图"，不需要再去读什么"当前视图 id"。
   */
  useEffect(() => {
    if (stale) return undefined
    setViewActive(true)
    return () => {
      setViewActive(false)
    }
  }, [stale])

  /**
   * 等用户决定的"关哪一个页签"。
   *
   * 有未保存改动时先弹自绘对话框；没有就直接关。对话框里"保存并关闭"需要等写盘，
   * 所以这条路径是异步的 —— 这也是当年用同步 `window.confirm` 的原因，现在对话框
   * 自己持有这次待办，异步就不会和 store 脱节。
   */
  const [closeAsk, setCloseAsk] = useState<TabRecord | undefined>(undefined)

  /** 关一个页签（有脏改动先问）。 */
  const requestClose = useCallback((tab: TabRecord) => {
    if (isPathDirty(tab.target.sessionId, tab.target.path)) {
      setCloseAsk(tab)
      return
    }
    closeTab(tab.id)
  }, [])

  /** 对话框：放弃改动并关闭。 */
  const discardClose = useCallback(() => {
    const tab = closeAsk
    setCloseAsk(undefined)
    if (tab !== undefined) closeTab(tab.id)
  }, [closeAsk])

  /**
   * 对话框：保存并关闭。
   *
   * 写盘成功才关；失败（版本冲突 / 宿主报错）时**不关**，把对话框收掉，让文件上方的
   * 冲突条 / 错误提示条说明原因 —— 用户还能接着处理，而不是把改动连着页签一起没了。
   */
  const saveAndClose = useCallback(async (): Promise<boolean> => {
    const tab = closeAsk
    if (tab === undefined) return false
    const saved = await savePath(tab.target.sessionId, tab.target.path)
    if (!saved) {
      setCloseAsk(undefined)
      return false
    }
    setCloseAsk(undefined)
    closeTab(tab.id)
    return true
  }, [closeAsk])

  const target = currentTarget()

  // portal 的落点：`ref` 用 state setter，挂载/卸载都会通知我们（卸载时收到 `null`）。
  const [actionsHost, setActionsHost] = useState<HTMLElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  /*
   * ★ 页签条上的顺序 = **预览页签在最前 + 固定页签**（和 `store.orderedIds` 一致）。
   *
   *   拖动排序要的是"当前顺序"，所以这里从快照现算一份，不额外维护状态。
   */
  const order: readonly TabRecord[] = tabs.preview === undefined ? tabs.pinned : [tabs.preview, ...tabs.pinned]
  /** 拖动落点算的是**当帧**顺序，闭包里读会读到旧的 —— 用 ref 兜住。 */
  const orderRef = useRef(order)
  orderRef.current = order

  /** 拖动中的页签 id。 */
  const [dragId, setDragId] = useState<string | undefined>(undefined)
  /** 落点（插入到第几个之前，`order.length` = 最后）。 */
  const [dropAt, setDropAt] = useState<number | undefined>(undefined)
  const dropRef = useRef<number | undefined>(undefined)
  /**
   * 拖动落到**某一栏**时的目标栏（`undefined` = 落在页签条上，是排序）。
   *
   * 用户："这个分栏可以参考下右侧菜单栏那边…他这里的分页和移动标签体验感就很好" ——
   * 侧边栏的落点区就是这么分的：拖到页签条上 = 排序，拖到内容区 = 进那一栏。
   */
  const [dropPane, setDropPane] = useState<0 | 1 | undefined>(undefined)
  const dropPaneRef = useRef<0 | 1 | undefined>(undefined)
  /** 正文区的矩形（拖动时算落点用）。 */
  const bodyRef = useRef<HTMLDivElement | null>(null)
  /**
   * 拖动刚结束时要吃掉一次 `click`。
   *
   * 指针按下再抬起，浏览器**照样**会补一个 `click` —— 不吃掉的话"拖完排序"会顺带
   * 把那个页签激活（还可能在拖动中把它挪到另一栏，见 `selectTab` 的分栏路由）。
   */
  const draggedRef = useRef(false)

  /*
   * ★ 拖动排序：指针事件（不用 HTML5 drag）。
   *
   *   理由有两条：① HTML5 的 `dragstart/drop` 在 CDP/无头环境里没法用鼠标事件复现，
   *   验收就只能靠肉眼看；② 指针事件还能顺手支持触控板/触屏，VSCode 自己也是这么做的。
   *
   *   落点按"鼠标落在哪个页签的左半/右半"算，`order.length` 表示落在最后。
   */
  useEffect(() => {
    if (dragId === undefined) return undefined
    const list = listRef.current
    if (list === null) return undefined
    const onMove = (event: PointerEvent): void => {
      /*
       * 先判"落点是不是正文区"：页签条下面的整块都是落点区，
       * 左半 = 左栏、右半 = 右栏（和侧边栏的落点区一个意思）。
       */
      const body = bodyRef.current
      const strip = list.getBoundingClientRect()
      if (body !== null && event.clientY > strip.bottom + 6) {
        const box = body.getBoundingClientRect()
        const pane: 0 | 1 = event.clientX < box.left + box.width / 2 ? 0 : 1
        dropRef.current = undefined
        dropPaneRef.current = pane
        setDropAt(undefined)
        setDropPane(pane)
        return
      }
      dropPaneRef.current = undefined
      setDropPane(undefined)
      const nodes = [...list.querySelectorAll<HTMLElement>('[data-files-tab]')]
      let index = nodes.length
      for (let cursor = 0; cursor < nodes.length; cursor += 1) {
        const node = nodes[cursor]
        if (node === undefined) continue
        const rect = node.getBoundingClientRect()
        if (event.clientX < rect.left + rect.width / 2) {
          index = cursor
          break
        }
      }
      dropRef.current = index
      setDropAt(index)
    }
    const onUp = (): void => {
      const at = dropRef.current
      const pane = dropPaneRef.current
      dropRef.current = undefined
      dropPaneRef.current = undefined
      setDropAt(undefined)
      setDropPane(undefined)
      setDragId(undefined)
      if (pane !== undefined) {
        // 拖到某一栏 = 明确要把它放到那一栏（不是排序）。
        draggedRef.current = true
        moveTabToPane(dragId, pane)
        return
      }
      if (at === undefined) return
      const ids = orderRef.current.map((tab) => tab.id)
      const from = ids.indexOf(dragId)
      if (from === -1) return
      // 先摘掉自己再插：落点在原列表里是"第几个之前"，摘掉之后它左边少一个。
      let to = from < at ? at - 1 : at
      const next = ids.filter((id) => id !== dragId)
      if (to < 0) to = 0
      if (to > next.length) to = next.length
      next.splice(to, 0, dragId)
      if (next.some((id, index) => id !== ids[index])) {
        draggedRef.current = true
        reorderTabs(next)
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [dragId])

  /** 点页签 = 激活（拖动刚结束时吃掉这一次点击）。 */
  const select = useCallback((id: string) => {
    if (draggedRef.current) {
      draggedRef.current = false
      return
    }
    selectTab(id)
  }, [])

  /** 右击菜单的位置与目标。 */
  const [menu, setMenu] = useState<{ tab: TabRecord; x: number; y: number } | undefined>(undefined)
  /** `+` 菜单的位置。 */
  const [addMenu, setAddMenu] = useState<{ x: number; y: number } | undefined>(undefined)

  /** 焦点栏与另一栏各自显示哪个页签。 */
  const focusedId = tabs.focus === 1 ? tabs.secondaryId : tabs.activeId
  const otherId = tabs.focus === 1 ? tabs.activeId : tabs.secondaryId
  const byId = new Map(order.map((tab) => [tab.id, tab]))
  const leftTab = tabs.activeId === undefined ? undefined : byId.get(tabs.activeId)
  const rightTab = tabs.secondaryId === undefined ? undefined : byId.get(tabs.secondaryId)
  const split = tabs.secondaryId !== undefined

  const menuItems: readonly MenuItem[] = useMemo(() => {
    if (menu === undefined) return []
    const tab = menu.tab
    const index = order.findIndex((row) => row.id === tab.id)
    return [
      { id: 'close', label: t('tab.close'), onSelect: () => requestClose(tab) },
      {
        id: 'others',
        label: t('tab.closeOthers'),
        onSelect: () => closeOthers(tab.id),
        disabled: order.length <= 1,
      },
      {
        id: 'right',
        label: t('tab.closeRight'),
        onSelect: () => closeToRight(tab.id),
        disabled: index === order.length - 1,
      },
      { id: 'all', label: t('tab.closeAll'), onSelect: closeAllTabs, separatorBefore: true },
      {
        id: 'split',
        label: tabs.secondaryId === tab.id ? t('tab.splitClose') : t('tab.split'),
        onSelect: () => toggleSplit(tab.id),
        separatorBefore: true,
      },
      {
        id: 'copy',
        label: t('tab.copyPath'),
        onSelect: () => void copyText(fullPathOf(tab.target)),
        separatorBefore: true,
      },
      {
        id: 'copyRel',
        label: t('tab.copyRelPath'),
        onSelect: () => void copyText(tab.target.path),
      },
      {
        id: 'reload',
        label: t('tab.reload'),
        onSelect: () => reloadTab(tab),
        separatorBefore: true,
      },
    ]
  }, [menu, order, tabs.secondaryId, requestClose])

  /**
   * `+` 菜单：分栏开关 + 把某个已打开的文件放到另一栏。
   *
   * 侧边栏的 `+` 是"再开一个页签（选类型）"；编辑器组里"再开一个"就是**再开一栏**，
   * 所以菜单第一段是分栏开关，第二段是"把这个文件放右栏"（"同时看两个文件"最直接的路径）。
   */
  const addItems: readonly MenuItem[] = useMemo(() => {
    const rows: MenuItem[] = [
      {
        id: 'split',
        label: t('tab.split'),
        onSelect: () => toggleSplit(),
        disabled: split,
      },
      {
        id: 'unsplit',
        label: t('tab.splitClose'),
        onSelect: () => closeSplit(),
        disabled: !split,
      },
    ]
    // 已经在右栏那个不用再列（点了也没变化）。
    for (const tab of order) {
      if (tab.id === tabs.secondaryId) continue
      rows.push({
        id: `right:${tab.id}`,
        label: `${t('tab.openInRight')} ${labelOf(tab.target)}`,
        onSelect: () => moveTabToPane(tab.id, 1),
        separatorBefore: rows.length === 2,
      })
    }
    return rows
  }, [order, split, tabs.secondaryId])

  /*
   * 滚轮 → 页签条**横向**滚动（用户："我滚动滚轮可以操控左右滚动"）。
   *
   * ⚠️ 必须用原生 `addEventListener(..., { passive: false })`：React 的 `onWheel`
   * 是挂在根上的**被动**监听，里面 `preventDefault()` 不生效（还会在控制台警告），
   * 结果就是页签横滚的同时外层正文也跟着竖滚。
   *
   * 没溢出时**不拦**：让滚轮照常滚正文（页签条只占一行，不该吃掉滚轮）。
   */
  useEffect(() => {
    const node = listRef.current
    if (node === null) return
    const onWheel = (event: WheelEvent) => {
      if (node.scrollWidth <= node.clientWidth + 1) return
      const raw = Math.abs(event.deltaY) > Math.abs(event.deltaX) ? event.deltaY : event.deltaX
      if (raw === 0) return
      // deltaMode：0=像素、1=行、2=页。
      const step = event.deltaMode === 1 ? raw * 16 : event.deltaMode === 2 ? raw * node.clientWidth : raw
      node.scrollLeft += step
      event.preventDefault()
    }
    node.addEventListener('wheel', onWheel, { passive: false })
    return () => node.removeEventListener('wheel', onWheel)
  }, [])

  if (stale) return null

  return (
    <div className="dsh-files-group" data-files-group="">
      <div className="dsh-files-group-tabs">
        <div className="dsh-files-group-tablist-wrap">
          <div
            ref={listRef}
            className="dsh-files-group-tablist"
            role="tablist"
            aria-label={t('view.files')}
          >
            {/*
             * 顺序：**预览页签在最前，固定页签按"新 → 旧"**（用户："新打开的文件要放在前面"）。
             *
             *   页签一多，`tablist` 横向溢出 —— 排在最后的新页签要滚才看得见。
             *   预览页签排最前还有额外好处：下一个单击是**就地替换**它，位置不动，
             *   鼠标不用追着跑（这是原来把它排最后的原因，排最前同样成立）。
             *
             *   这个顺序**可以被拖动改**（`reorderTabs`）：拖预览页签等于把它固定下来。
             */}
            {order.map((tab, index) => (
              <GroupTab
                key={tab.id}
                tab={tab}
                active={tab.id === focusedId}
                inOtherPane={split && tab.id === otherId && otherId !== focusedId}
                dragging={dragId === tab.id}
                dropBefore={dropAt === index}
                dropAfter={dropAt === order.length && index === order.length - 1}
                onSelect={select}
                onClose={requestClose}
                onDragStart={(id) => {
                  setDragId(id)
                }}
                onMenu={(x, y) => setMenu({ tab, x, y })}
              />
            ))}
          </div>
          <GroupScrollbar listRef={listRef} />
        </div>
        {/*
         * ★ 动作按钮的**挂载点**        {/*
         * ★ 动作按钮的**挂载点** —— 由 `FileViewer` 用 `createPortal` 把按钮画进来。
         *
         *   用户拿 VSCode 的截图对照："左边是打开的文件列表，右边是一些按钮"。
         *   按钮属于**当前文档**（折行 / 重新加载 / 保存 / 下载），状态在 `FileViewer`
         *   里的 `useDocument` —— 所以不能简单地把它们搬到组里（那要把整个文档状态提上来）。
         *   portal 让"按钮住在页签条这一行、状态仍归查看器"两件事同时成立。
         *
         *   分栏时落点给**焦点栏**：VSCode 里工具条也只属于当前编辑器组。
         */}
        <div className="dsh-files-group-actions" data-files-actions="" ref={setActionsHost} />
        {/*
         * ★ `+` 按钮 —— 对齐右侧边栏页签条那一排（用户："这个分栏可以参考下右侧菜单栏那边，
         *   如图 2。他这里的分页和移动标签体验感就很好"）。
         *
         *   原来这里是一颗自绘的"分栏图标"，用户说"这个图标有问题，去掉"。换成侧边栏那种
         *   `+`：点开是**菜单**，而不是一个说不清含义的图标。
         */}
        <button
          type="button"
          className="dsh-files-group-btn"
          data-files-add=""
          aria-haspopup="menu"
          aria-expanded={addMenu !== undefined}
          aria-label={t('tab.add')}
          title={t('tab.add')}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            setAddMenu(addMenu === undefined ? { x: rect.left, y: rect.bottom + 4 } : undefined)
          }}
        >
          <IconPlusOutlineMedium size={16} />
        </button>
      </div>
      <div className="dsh-files-group-body" ref={bodyRef}>
        {/*
         * 拖动落点区（对齐侧边栏）：拖到正文左半/右半 = 把那个页签放到那一栏。
         * `pointer-events: none` 不挡拖动中的指针事件（落点是我们自己按坐标算的）。
         */}
        {dropPane === undefined ? null : (
          <div className={dropPane === 1 ? 'dsh-files-group-dropzone is-right' : 'dsh-files-group-dropzone'}>
            <span>{split ? t('tab.dropMove') : t('tab.dropSplit')}</span>
          </div>
        )}
        {leftTab === undefined ? null : (
          <Pane
            pane={0}
            tab={leftTab}
            focused={tabs.focus === 0}
            caps={caps}
            actionsHost={tabs.focus === 0 ? actionsHost : undefined}
            onFocus={() => focusPane(0)}
          />
        )}
        {rightTab === undefined ? null : (
          <Pane
            pane={1}
            tab={rightTab}
            focused={tabs.focus === 1}
            caps={caps}
            actionsHost={tabs.focus === 1 ? actionsHost : undefined}
            onFocus={() => focusPane(1)}
          />
        )}
      </div>
      {menu === undefined ? null : (
        <ContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(undefined)} />
      )}
      {addMenu === undefined ? null : (
        <ContextMenu x={addMenu.x} y={addMenu.y} items={addItems} onClose={() => setAddMenu(undefined)} />
      )}
      {/*
       * 关脏页签的确认对话框。portal 到 body，所以放在组里哪一层都不影响定位；
       * 放这儿只是为了让它跟着 `closeAsk` 一起挂/卸载。
       */}
      {closeAsk === undefined ? null : (
        <UnsavedCloseDialog
          name={labelOf(closeAsk.target)}
          path={closeAsk.target.path === '' ? closeAsk.target.root : closeAsk.target.path}
          canSave={canSavePath(closeAsk.target.sessionId, closeAsk.target.path)}
          onCancel={() => setCloseAsk(undefined)}
          onDiscard={discardClose}
          onSave={saveAndClose}
        />
      )}
    </div>
  )
}

/**
 * 一栏（VSCode 的编辑器组）。
 *
 * 点这一栏任意位置 → 把焦点给它，之后从侧边栏打开的文件就进这一栏。
 *
 * @param props - 栏号、该栏显示的页签、是否焦点栏、配置、动作落点、聚焦回调。
 * @returns 一栏。
 */
function Pane({
  pane,
  tab,
  focused,
  caps,
  actionsHost,
  onFocus,
}: {
  readonly pane: 0 | 1
  readonly tab: TabRecord
  readonly focused: boolean
  readonly caps: FilesCaps
  readonly actionsHost: HTMLElement | null | undefined
  readonly onFocus: () => void
}): ReactNode {
  const target = tab.target
  return (
    <div
      className={focused ? 'dsh-files-group-pane is-focused' : 'dsh-files-group-pane'}
      data-pane={String(pane)}
      data-files-pane={focused ? 'active' : 'idle'}
      // `mousedown` 而不是 `click`：点一下就该定焦点，别等抬起（编辑器里还要处理自己的点击）。
      onMouseDown={onFocus}
    >
      {target.document === undefined ? (
        <FileViewer
          // 换文件时让 React 换一个实例，免得编辑器把旧文件的状态带过来。
          key={`${target.sessionId}\u0000${target.path}\u0000${String(target.seq)}`}
          target={target}
          caps={caps}
          chrome="tab"
          actionsHost={actionsHost}
          // 非焦点栏没有动作按钮，也就不该退回画那行面包屑（用户要求删掉的）。
          fallbackHead={focused}
          onOpenPath={(path, mode, line) => {
            // 票 18：链接带行号时走 `openAt`（打开 + 定位）；否则保持预览/固定语义。
            if (line !== undefined) {
              openAt(target.sessionId, path, line)
              return
            }
            openFile({ sessionId: target.sessionId, path, root: target.root }, mode)
          }}
          onFirstChange={() => {
            // 预览页签一旦被编辑就**固定**下来（VSCode 同款）：
            // 否则"再点一个文件就替换掉预览页签"会把正在改的内容无声丢掉。
            pinPreview(target.sessionId, target.path)
          }}
        />
      ) : (
        /*
         * ★ 提供者文档（ADR-0028）：jar / JDK 里的类不是磁盘文件 —— 正文由注册表按
         *   `document.provider` 分派的视图画（今天是 `jdt` 的类源码），没有脏状态、
         *   不可保存。`key` 仍按 URI 算：反复点同一个文档不会重建（store 已按 URI 复用页签）。
         */
        <DocumentHost
          key={`${target.sessionId}\u0000${target.path}`}
          sessionId={target.sessionId}
          document={target.document}
        />
      )}
    </div>
  )
}

/**
 * 绝对路径（"复制路径"用）。
 *
 * @param target - 文件目标。
 * @returns 绝对路径。
 */
function fullPathOf(target: FileTarget): string {
  // 文档页签：没有磁盘路径，要复制的是文档 URI 本身。
  if (target.document !== undefined) return target.document.uri
  if (target.path === '') return target.root
  const sep = target.root.endsWith('/') || target.root.endsWith('\\') ? '' : '/'
  return `${target.root}${sep}${target.path}`
}

/**
 * 写剪贴板。
 *
 * 优先 `navigator.clipboard`（要安全上下文）；不可用时退回一个离屏 `textarea` +
 * `execCommand` —— 插件跑在宿主页面里，拿不到剪贴板权限时不该整个菜单项失灵。
 *
 * @param text - 要写的内容。
 */
async function copyText(text: string): Promise<void> {
  try {
    if (navigator.clipboard !== undefined) {
      await navigator.clipboard.writeText(text)
      return
    }
  } catch {
    // 落到下面的退路。
  }
  const area = document.createElement('textarea')
  area.value = text
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  document.execCommand('copy')
  area.remove()
}

/**
 * 重新加载一个页签（换一个 `seq` → 查看器重挂、重新拉一次内容）。
 *
 * @param tab - 页签。
 */
function reloadTab(tab: TabRecord): void {
  /*
   * 显式「重新载入」= 丢弃本地草稿、从磁盘重读。
   * 必须**先清草稿**：`openFile` 对带草稿的已打开页签只激活、不换 seq（防数据丢失）。
   */
  clearDraft(tab.target.sessionId, tab.target.path, tab.target.seq)
  openFile(
    {
      sessionId: tab.target.sessionId,
      path: tab.target.path,
      root: tab.target.root,
      // 文档页签：重新打开要**保留**文档身份，否则会退化成"工作区外文件"。
      ...(tab.target.document === undefined ? {} : { document: tab.target.document }),
    },
    tab.kind === 'preview' ? 'single' : 'pin',
  )
}

/**
 * 页签条的**自绘**横向滚动条。
 *
 * 原生那条做不到"鼠标放上去才出现"（实测表见 `scrollbar.ts`），所以这里把原生藏掉，
 * 用一个普通 `div` 当滑块：
 *
 * - 几何是纯函数 `scrollbarMetrics`（有单测）；
 * - `opacity` 交给 CSS 的 `:hover` 管（普通元素会重绘，原生滚动条不会）；
 * - 没溢出时 `display: none`（DOM 留着，否则 ref 挂不上、状态永远进不去）；
 * - 可以**拖**：按下滑块横向拖 = 改 `scrollLeft`（指针捕获，拖出页签条也不断）。
 *
 * 尺寸同步走 `ref` + 直接改 `style`，不进 React state —— 滚动每帧都触发，走 state 会把
 * 整棵页签树重渲染一遍。只有"有没有溢出"进 state，因为它决定画不画。
 *
 * @param props - 页签条滚动容器的 ref。
 * @returns 滚动条元素；没溢出时什么都不渲染。
 */
function GroupScrollbar({ listRef }: { readonly listRef: RefObject<HTMLDivElement | null> }): ReactNode {
  const barRef = useRef<HTMLDivElement | null>(null)
  const thumbRef = useRef<HTMLDivElement | null>(null)
  const [dragging, setDragging] = useState(false)

  useEffect(() => {
    const list = listRef.current
    const bar = barRef.current
    const thumb = thumbRef.current
    if (list === null || bar === null || thumb === null) return
    const sync = () => {
      const metrics = scrollbarMetrics({
        clientWidth: list.clientWidth,
        scrollWidth: list.scrollWidth,
        scrollLeft: list.scrollLeft,
        // 轨道宽度用**页签条**的宽度，不能用 bar 自己的 —— 没溢出时 bar 是
        // display: none，它的 clientWidth 是 0，那就会永远判成"没溢出"（踩过）。
        trackWidth: list.clientWidth,
      })
      /*
       * ⚠️ 没溢出时用 `display: none`，**不是** `return null`。
       *
       *   踩过：一开始按"有没有溢出"决定要不要渲染，结果 ref 永远挂不上 ——
       *   没渲染就没有 DOM，effect 里 `bar === null` 直接 return，于是状态永远是
       *   "没溢出"，滚动条一辈子不出现（实测 `存在: false` 但 `溢出: 520`）。
       *   所以 DOM 一直挂着，只切 `display`；好处是整条路径**不用 React state**，
       *   滚动每帧改 `style` 不触发任何重渲染。
       */
      bar.style.display = metrics === null ? 'none' : ''
      if (metrics === null) return
      thumb.style.width = `${String(metrics.width)}px`
      thumb.style.transform = `translateX(${String(metrics.x)}px)`
    }
    sync()
    list.addEventListener('scroll', sync, { passive: true })
    // 页签增删、窗口变宽变窄 → 几何全变。ResizeObserver 同时盯容器和内容。
    const observer = new ResizeObserver(sync)
    observer.observe(list)
    if (list.firstElementChild !== null) observer.observe(list.firstElementChild)
    return () => {
      list.removeEventListener('scroll', sync)
      observer.disconnect()
    }
  }, [listRef])

  /** 按住滑块横向拖 = 滚页签条。 */
  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const list = listRef.current
      const bar = barRef.current
      const thumb = thumbRef.current
      if (list === null || bar === null || thumb === null) return
      const max = list.scrollWidth - list.clientWidth
      const travel = bar.clientWidth - thumb.offsetWidth
      if (max <= 1 || travel <= 0) return
      event.preventDefault()
      const startX = event.clientX
      const startLeft = list.scrollLeft
      const node = event.currentTarget
      node.setPointerCapture(event.pointerId)
      setDragging(true)
      const onMove = (move: PointerEvent) => {
        list.scrollLeft = startLeft + ((move.clientX - startX) / travel) * max
      }
      const onUp = () => {
        node.removeEventListener('pointermove', onMove)
        node.removeEventListener('pointerup', onUp)
        node.removeEventListener('pointercancel', onUp)
        setDragging(false)
      }
      node.addEventListener('pointermove', onMove)
      node.addEventListener('pointerup', onUp)
      node.addEventListener('pointercancel', onUp)
    },
    [listRef],
  )

  return (
    <div
      ref={barRef}
      className={dragging ? 'dsh-files-group-scrollbar is-dragging' : 'dsh-files-group-scrollbar'}
      aria-hidden
    >
      <div ref={thumbRef} className="dsh-files-group-scrollbar-thumb" onPointerDown={onPointerDown} />
    </div>
  )
}

/**
 * 编辑器组里的一个页签。
 *
 * 三件事：激活、关闭、拖动排序，外加右击菜单（VSCode 的页签菜单）。
 *
 * @param props - 页签记录、各种状态与回调。
 * @returns 页签元素。
 */
function GroupTab({
  tab,
  active,
  inOtherPane,
  dragging,
  dropBefore,
  dropAfter,
  onSelect,
  onClose,
  onDragStart,
  onMenu,
}: {
  readonly tab: TabRecord
  readonly active: boolean
  readonly inOtherPane: boolean
  readonly dragging: boolean
  readonly dropBefore: boolean
  readonly dropAfter: boolean
  readonly onSelect: (id: string) => void
  readonly onClose: (tab: TabRecord) => void
  readonly onDragStart: (id: string) => void
  readonly onMenu: (x: number, y: number) => void
}): ReactNode {
  const name = labelOf(tab.target)
  // VSCode 同款：有未保存改动时，页签右端的 `✕` 变成**圆点**（点它仍然是关闭，
  // 只是会先问一句）。这样去掉面包屑那一行之后，"有没有没存的东西"照样一眼可见。
  const dirty = useSyncExternalStore(subscribeDirty, () => isPathDirty(tab.target.sessionId, tab.target.path))
  const node = useRef<HTMLDivElement | null>(null)
  /*
   * 激活时**滚进视野**。
   *
   * 页签条会横向溢出（溢出时有细滚动条），从侧边栏点一个已经开到别处的文件时，
   * 那个页签可能在视野外 —— 不滚过去的话"点了没反应"。
   * `inline/block: 'nearest'` 保证只在确实看不见时才滚，不会每次都抖一下。
   */
  useEffect(() => {
    if (!active) return
    node.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [active])
  const className = [
    'dsh-files-group-tab',
    active && 'is-active',
    tab.kind === 'preview' && 'is-preview',
    inOtherPane && 'is-other-pane',
    dragging && 'is-dragging',
    dropBefore && 'is-drop-before',
    dropAfter && 'is-drop-after',
  ]
    .filter((part) => part !== false && part !== '')
    .join(' ')
  return (
    <div
      ref={node}
      className={className}
      role="tab"
      aria-selected={active}
      tabIndex={0}
      title={tab.target.path}
      data-files-tab={tab.id}
      onClick={() => {
        onSelect(tab.id)
      }}
      /*
       * 拖动排序的**起点**。
       *
       * 只按左键、且不在关闭按钮上（否则想关页签会变成拖页签）。
       * 真正开始拖是在 `FileGroupBody` 里：那里同时看得见所有页签的位置，
       * 才算得出落点（一个页签自己只知道自己的矩形）。
       */
      onPointerDown={(event) => {
        if (event.button !== 0) return
        if ((event.target as HTMLElement).closest('.dsh-files-group-tab-close') !== null) return
        onDragStart(tab.id)
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        onMenu(event.clientX, event.clientY)
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onSelect(tab.id)
      }}
    >
      <FileTypeIcon path={tab.target.path} size={14} />
      <span className="dsh-files-group-tab-name">{name}</span>
      {/* 票 05：该文件有 error 时的错误点（dirty 点旁；只认 error，不算 warning）。 */}
      <FileTabErrorDot sessionId={tab.target.sessionId} path={tab.target.path} />
      <button
        type="button"
        className="dsh-files-group-tab-close"
        aria-label={dirty ? t('editor.unsaved') : t('tab.close')}
        title={dirty ? t('editor.unsaved') : t('tab.close')}
        onClick={(event) => {
          // 不冒泡：否则关页签的同时还会激活它（VSCode 也是只关不激活）。
          event.stopPropagation()
          onClose(tab)
        }}
      >
        {dirty ? (
          <span className="dsh-files-group-tab-dot" aria-hidden="true" />
        ) : (
          <IconCloseOutlineMedium size={12} />
        )}
      </button>
    </div>
  )
}
