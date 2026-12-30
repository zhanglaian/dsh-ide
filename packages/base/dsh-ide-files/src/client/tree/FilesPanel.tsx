/**
 * **文件面板** —— 侧边栏里的那一整块。
 *
 * ## 布局
 *
 * ```
 * ┌─ 标题栏：文件 + 新建文件 / 新建文件夹 / 定位 / 展开 / 折叠 ───┐
 * ├─ 文件树 ───────────────────────────────────────────────────┤
 * ├─ 内联查看器（**官方资源导航也走不通时才出现**） ────────────┤
 * └───────────────────────────────────────────────────────────┘
 *
 * ## 面板里**没有**搜索框
 *
 * 面板只有一个浏览文件树的用途；找文件走 **Ctrl+N 的搜索窗**
 * （`client/search/`，文件名 / 类名 / 全文都在那里）。以前这里自带一个
 * "按文件名搜索"的输入框，和搜索窗是同一件事的两套实现，用户要求去掉。
 * 写操作后仍要失效搜索窗那份文件名索引，见 {@link FilesPanel} 的
 * `invalidateIndexes`。
 *
 * ## 提示是 Toast，传输是后台任务
 *
 * - 一次性消息（删了几个、打开失败…）走**平台的 `Toast`**：portal 到 body、
 *   不占布局。以前是面板里的一条横条，出现把文件树顶下去、消失再弹回来，
 *   用户实拍"会闪烁、会抖动"（见 `say` 的注释）。
 * - 拖拽上传 / 右键下载各报一条**后台任务**（`background.ts` →
 *   `devtoolsWorkbench.tasks`）：底部状态条有 `1.2 MB / 8.4 MB` 的字节进度，
 *   任务中心里有失败原因。没有工作台时自动降级成"只有 Toast"。
 *
 * ## 点文件走哪条路
 *
 * - **内容区能承载**（`data-content-phase === 'active'`）→ 文件开在内容区
 *   （VSCode 式的预览标签/固定页签）；
 * - **空白会话**（`hero` / `settling`：平台在空白会话 `DefaultConversationViews`
 *   直接 `return null`，`conversation.view` 根本不渲染）→ 先调 `ensureEditorArea()`
 *   让会话**长出**内容区（见 `tabs/activity.ts`），长出成功就照常开在内容区；
 *   长不出来才退回官方资源页；
 * - **右栏全屏盖住内容区** → 走**平台官方的资源导航**，在右栏新开一个资源页签；
 * - 连注入面都拿不到（`openResource === undefined`）→ **同一个 `FileViewer`**
 *   内联画在树下面兜底。几条路的正文完全一致，只是外框不同。
 *
 * 手机 `<768px` 时平台把右栏自动切成全屏覆盖，内容区页签条**还在 DOM 里**，
 * 只看 `stripAvailable` 会误判成"能开"，于是点文件静默无反应。
 *
 * ## 写操作之后一律 `invalidate`
 *
 * 新建 → 父目录；重命名 → 旧父 + 新父；删除 → 每个被删路径的父目录；
 * 上传 → 目标目录。**没有例外** —— 漏一处就会出现"操作成功了但树里看不到"。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  IconCopyOutlineRegular,
  IconDownloadOutlineRegular,
  IconEditOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconRefreshOutlineRegular,
  IconTrashOutlineRegular,
  Toast,
  fileSizeText,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { joinRelativePath } from '../../contract.js'
import { createEntry, ensureDirectories, fileUrl, removeEntriesStopping, renameEntry, uploadUrl } from '../api.js'
import { beginTransferTask } from '../background.js'
import { saveBlob, triggerDownload } from '../download.js'
import { openInHost, useHostDesktop } from '../host-open.js'
import { t } from '../locale/index.js'
import { currentTarget, fileTabsState, openFile, probeStrip, setActiveSession, useFileTabs } from '../tabs/store.js'
import { chooseOpenTarget, probeContentPhase, runOpenTarget, shouldShowInline } from '../tabs/open-target.js'
import { ensureEditorArea, isEditorAreaAvailable } from '../tabs/activity.js'
import { useCaps } from '../use-caps.js'
import { FileViewer } from '../view/FileViewer.js'
import { openAt } from '../view/nav.js'
import { describe } from '../view/document.js'
import { IconCollapse, IconExpandAll, IconNewFile, IconNewFolder, IconReveal } from '../view/icons.js'
import { IconButton, Spinner } from '../view/ui.js'
import { ContextMenu, type MenuItem } from './ContextMenu.js'
import { ConfirmDialog, PromptDialog } from './Dialogs.js'
import { FileTree, type RowModifiers } from './FileTree.js'
import { captureDrop, takesDrop, walkDrop, type DroppedFile } from './drop.js'
import { parentOf, rangeBetween, type FlatRow } from './model.js'
import { pendingTreeReveal, settleTreeReveal, subscribeTreeReveal, type TreeRevealRequest } from '../search/tree-reveal.js'
import { invalidateDeclarations, prefetchDeclarations } from '../search/declarations.js'
import { resetFilesIndex } from '../search/contributors/files.js'
import { downloadToBlob, uploadFile } from '../transfer.js'
import { useTree } from './use-tree.js'

/** 面板 props。 */
export interface FilesPanelProps {
  /** 会话 id。 */
  readonly sessionId: string
  /**
   * 用**平台官方的资源导航**打开一个文件（工作区相对路径）。
   *
   * 由 `panes.tsx` 从页签注入面拿到的 `tab.actions.openResource` 转成回调传下来。
   * 在"内容区看不见"时用 —— 空白会话（没有页签条）和**右栏全屏盖住内容区**
   * （手机窄屏 / 手动全屏）两种都算。那时平台在**右栏新开一个页签**，而不是把
   * 视图内联画在本面板里（用户实拍否掉了内联那版，见 `tabs/resource.ts`）。
   *
   * 可选：注入面读不到时留空，面板退回内联视图。
   */
  readonly openResource?: ((path: string, root: string) => void) | undefined
  /**
   * 右栏是不是**全屏覆盖**在内容区上面（平台在视口 <768px 时自动全屏，
   * 桌面手动切全屏也是）。
   *
   * 全屏时内容区页签条还在 DOM 里，但用户看不见 —— 点文件必须改走官方资源导航，
   * 否则就是"点了没反应"。由 `panes.tsx` 从平台的 `useTabInfo().sidebar.fullscreen`
   * 读下来；读不到时按 `false` 处理（那时也没 `openResource`，会走内联兜底）。
   */
  readonly sidebarFullscreen?: boolean | undefined
}

/** 正在显示的对话框。 */
type Dialog =
  | { readonly kind: 'new-file'; readonly dir: string }
  | { readonly kind: 'new-folder'; readonly dir: string }
  | { readonly kind: 'rename'; readonly row: FlatRow }
  | { readonly kind: 'delete'; readonly paths: readonly string[] }
  | undefined

/**
 * 渲染文件面板。
 *
 * @param props - 见 {@link FilesPanelProps}。
 * @returns 面板。
 */
export function FilesPanel({ sessionId, openResource, sidebarFullscreen = false }: FilesPanelProps): ReactNode {
  const caps = useCaps()
  const tree = useTree(sessionId)
  const tabs = useFileTabs()

  const [menu, setMenu] = useState<{ x: number; y: number; row: FlatRow | undefined } | undefined>(undefined)
  const [dialog, setDialog] = useState<Dialog>(undefined)
  /**
   * 一次性提示（Toast）。
   *
   * ★ 以前这里是面板内的一条横条（`dsh-files-banner`），用户实拍"会闪烁、会抖动"：
   *   它插在文件树**上面**，出现把树往下顶、消失再弹回来 —— 一次上传就让整个面板
   *   跳两下。Toast 是**悬浮层**（portal 到 body、不占布局），所以这里改成它。
   *
   * `seq` 是"同一条文案重新弹一次"用的 key（Toast 靠 key 重启动画）。
   */
  const [toast, setToast] = useState<{
    readonly seq: number
    readonly text: string
    readonly tone?: 'success'
    readonly holdMs?: number
  }>()
  const toastSeq = useRef(0)

  /**
   * 弹一条提示。
   *
   * @param text - 已本地化的文案。
   * @param options - `tone`＝成功态（带对勾）；`holdMs`＝停留时长（错误要留久一点）。
   */
  const say = useCallback((text: string, options: { tone?: 'success'; holdMs?: number } = {}) => {
    toastSeq.current += 1
    setToast({
      seq: toastSeq.current,
      text,
      ...(options.tone === undefined ? {} : { tone: options.tone }),
      ...(options.holdMs === undefined ? {} : { holdMs: options.holdMs }),
    })
  }, [])
  /*
   * 写操作之后**两个全量索引一起失效**：搜索窗的文件名索引（`search/contributors/
   * files.ts`，Ctrl+N 的 Files 页签与 Classes 的 L1 都用它）与声明索引（Classes 的
   * L2）。它们都是工作区快照，漏掉哪一个都会出现「操作成功了但搜不到」。集中成
   * 一个动作，避免以后加写操作时只记得失效其中一个。
   *
   * 声明索引这一半自票 03 起只是**兜底**：宿主写完就地 patch 并自增 version，
   * 客户端下一次 `since` 轮询会发现；这里只处理"版本没动"（旧宿主 / patch 失败），
   * 而且**不清缓存**，所以写操作不会再让 Classes 列表闪一下。
   *
   * 文件名索引这一半**必须清**：它是按会话缓存在模块里的快照，不清就只能等
   * TTL 过期 —— 新建完马上去 Ctrl+N 搜名字会搜不到。
   */
  const invalidateIndexes = useCallback(() => {
    resetFilesIndex(sessionId)
    invalidateDeclarations(sessionId)
  }, [sessionId])
  /*
   * 预取声明索引（票 03）：面板一挂上就在后台把索引建起来，用户按 Ctrl+N 时才有
   * 内存里的东西可查（Python / TS / Go 没有 L1 文件名层，等第一次查询再建就晚了）。
   *
   * 放 effect 而不是渲染期：渲染期发请求在 SSR / StrictMode 下会被重放；同会话
   * 重复调用是幂等的（有缓存只轮询一次版本，在途就合并），见 search/declarations.ts。
   */
  useEffect(() => {
    prefetchDeclarations(sessionId)
  }, [sessionId])
  /** Shift 区间选择的锚点（上一次不带修饰键点击的行）。 */
  const anchor = useRef<string | undefined>(undefined)
  /**
   * 拖拽悬停的落点。
   *
   * `row` 是**光标下那一行**（文件行也算，用来高亮"会进它的父目录"），
   * `dir` 是实际写入的目录。两者分开是因为高亮要跟着光标，而写入目标是父目录。
   */
  const [dropTarget, setDropTarget] = useState<
    { readonly row: string | undefined; readonly dir: string } | undefined
  >(undefined)
  /** 宿主有没有桌面（"在应用中打开"只在本地出现）。 */
  const desktop = useHostDesktop()

  /*
   * 搜索窗的**「目录 → 进入文件树」**消费端。
   *
   * 搜索窗（`client/search/`）打开一个目录命中时，把请求投递到 `tree-reveal.ts`
   * 的模块级通道 —— 树的状态在这个 hook 里，没有别的共享通道。面板可能**晚于**
   * 搜索窗挂载（用户先把右栏切走），所以这里先取一次待办、再订阅后续请求；
   * 目标目录展开一级（`reveal` 只展开祖先，不展开目标本身）。
   */
  const treeRef = useRef(tree)
  treeRef.current = tree
  useEffect(() => {
    const consume = (request: TreeRevealRequest): void => {
      if (request.sessionId !== sessionId) return
      const current = treeRef.current
      current.reveal(request.path)
      if (!current.expanded.has(request.path)) current.toggle(request.path)
      settleTreeReveal(request.id)
    }
    const pendingRequest = pendingTreeReveal(sessionId)
    if (pendingRequest !== undefined) consume(pendingRequest)
    return subscribeTreeReveal(consume)
  }, [sessionId])

  /*
   * 面板一挂载就把页签集切到本会话（页签注册是全局的，见 store.ts 约束 ②）。
   *
   * ★★ **卸载时绝不能摘注册**。右栏的「文件」页签在用户切到别的页签（Git /
   *    启动管理…）或把右栏收起时，会被平台把正文**卸载**；如果在 cleanup 里
   *    `setActiveSession(undefined)`，`syncGroup()` 就会把内容区的「文件」组页签
   *    注销掉 —— 平台随即把内容区落回第一个视图（对话），用户看到的就是
   *    "我没关编辑器，怎么左边的菜单一换，中间的编辑器就没了/跳走了"。
   *
   *    会话切换由 `index.tsx` 里对 `sidebarRight.mounted` 的全局订阅负责，
   *    不依赖这个面板的挂载生命周期（面板可能只是被隐藏）。
   */
  useEffect(() => {
    setActiveSession(sessionId)
    // `setActiveSession` 在"会话没变"时是空操作，不会重新探测页签条；
    // 而面板每次被平台重新挂载（切页签回来 / 切会话）都要重新测一次。
    probeStrip()
  }, [sessionId])

  /** 打开一个文件（单击 = 预览标签，双击 = 固定）。 */
  const openPath = useCallback(
    (path: string, mode: 'single' | 'pin') => {
      /*
       * ★ 选路：内容区能开就开在内容区，开不了才走官方资源页。
       *
       * ① **空白会话**（`data-content-phase` 是 `hero` / `settling`）：平台
       *    `DefaultConversationViews` 在空白会话直接 `return null`，`conversation.view`
       *    不渲染。这里先调 `ensureEditorArea()` 让它**长出**内容区（见
       *    `tabs/activity.ts`）：长出来了就照常 `openFile`，页签条一出现
       *    `activateTab()` 的 12 帧重试就会收敛；长不出来（没有 `uiConversation`）
       *    才退回平台资源页。
       *
       * ② **右栏全屏盖住了内容区**：手机窄屏（平台在视口 <768px 时把右栏自动切成
       *    全屏覆盖）和桌面手动全屏都算。这时内容区页签条**还在 DOM 里**，`openFile`
       *    会照常注册页签、也会把内容区切过去，但全屏右栏盖在最上面 —— 用户眼前
       *    什么都不变，实拍就是"点文件没反应"。
       *
       *    这一支以前只在 ① 生效，于是手机上点文件是**静默无反应**。`sidebarFullscreen`
       *    由 `panes.tsx` 从平台的 `useTabInfo().sidebar.fullscreen` 读下来，不在这里
       *    自己写 `<768` 的阈值（那是平台的私有常量，抄一份迟早漂）。
       *
       * 官方那套 = 平台自带文件树的做法：`openResource(<文件地址>)`，交给资源
       * 注册表，由匹配到的类型（Markdown / 文本预览）在**右栏新开一个页签**。
       * 于是文件树还在自己的页签里，文件在另一个页签里，谁也不盖谁。
       *
       * 原来的兜底是把同一个视图内联画在本面板下半截。用户实拍否掉了：
       * "点击打开会覆盖文件，这是有问题的 …… 你要用原来官方那套。"
       * （截图里内联视图把文件树整个盖掉了。）
       *
       * 单击 / 双击在这里**不分**：官方那条路是"资源页签"，没有预览槽的概念；
       * 重复点同一个文件由 `revealIfOpened`（默认开）收敛成聚焦已有页签。
       */
      probeStrip()
      const phase = probeContentPhase()
      const needsGrow = phase === 'hero' || phase === 'settling' || phase === 'blank'
      // 只在空白会话里长；`undefined`（没有内容区容器）长也没用。
      const canGrow = needsGrow ? ensureEditorArea(sessionId) : false
      runOpenTarget({
        isStripAvailable: () => fileTabsState().stripAvailable,
        isSidebarFullscreen: () => sidebarFullscreen,
        // 用**长出之前**的 phase 选路：长出来了 canGrow 也是 true，结论一样；
        // 长不出来时还能按 hero 走资源页。
        readContentPhase: () => phase,
        canGrow: () => canGrow,
        openContent: () => {
          openFile({ sessionId, path, root: tree.root ?? '' }, mode)
        },
        ...(openResource === undefined
          ? {}
          : { openResource: () => openResource(path, tree.root ?? '') }),
      })
    },
    [sessionId, tree.root, sidebarFullscreen, openResource],
  )

  /** 点树上的行。 */
  const activate = useCallback(
    (row: FlatRow, mode: 'single' | 'pin', modifiers?: RowModifiers) => {
      // ── 选区（对齐 VSCode 的资源管理器） ──
      // Shift：从锚点取**可见行**上的区间；Ctrl/Cmd：加选/取消选；都不按：单选。
      // 前两种**只改选区、不打开文件** —— VSCode 也是这样：想多选的时候不希望
      // 每点一下就把内容区切走一次。
      if (modifiers !== undefined && (modifiers.shift || modifiers.additive)) {
        if (modifiers.shift) {
          const from = anchor.current ?? row.path
          tree.selectMany(rangeBetween(tree.rows, from, row.path))
        } else {
          tree.select(row.path, true)
          anchor.current = row.path
        }
        tree.focus(row.path)
        return
      }
      /*
       * 普通单击**总是**打开/切换目录，哪怕这一行已经是选中状态。
       *
       * 以前这里把"再点一次已选中的唯一一行"当成取消选中并提前 return —— 结果
       * 文件打开过、选区还留着时，再单击同一个文件只清选区不开页签（真机基础
       * 功能回归）。取消选中走 Ctrl/Cmd 加选、点空白或 Esc；普通单击不能吞掉
       * "打开"这个主操作。
       */
      anchor.current = row.path
      tree.select(row.path, false)
      tree.focus(row.path)
      if (row.kind === 'directory') {
        tree.toggle(row.path)
        return
      }
      openPath(row.path, mode)
    },
    [tree, openPath],
  )

  /** 清空树上的选中与聚焦态（点空白处 / Esc）。 */
  const clearTreeSelection = useCallback(() => {
    anchor.current = undefined
    tree.clearSelection()
    tree.focus(undefined)
  }, [tree])

  // ── 写操作 ────────────────────────────────────────────────────
  /** 新建。 */
  const doCreate = useCallback(
    async (dir: string, name: string, kind: 'file' | 'directory') => {
      const path = joinRelativePath(dir === '' ? [name] : [dir, name])
      try {
        await createEntry(sessionId, path, kind)
        tree.invalidate([dir])
        // 索引是全量快照，写操作之后必须重建（否则新文件搜不到）。
        invalidateIndexes()
        if (kind === 'file') openPath(path, 'pin')
      } catch (cause) {
        say(describe(cause), { holdMs: 8000 })
      }
    },
    [invalidateIndexes, say, sessionId, tree, openPath],
  )

  /** 重命名。 */
  const doRename = useCallback(
    async (row: FlatRow, name: string) => {
      const parent = parentOf(row.path)
      const target = joinRelativePath(parent === '' ? [name] : [parent, name])
      if (target === row.path) return
      try {
        await renameEntry(sessionId, row.path, target)
        // ⚠️ 旧父 + 新父都要失效（移动可能跨目录）。
        tree.invalidate([parent, parentOf(target)])
        invalidateIndexes()
      } catch (cause) {
        say(describe(cause), { holdMs: 8000 })
      }
    },
    [invalidateIndexes, say, sessionId, tree],
  )

  /** 删除（**首个失败即停**，没删掉的留在选区里让用户重试）。 */
  const doDelete = useCallback(
    async (paths: readonly string[]) => {
      try {
        const result = await removeEntriesStopping(sessionId, paths)
        // 每个被处理过的路径的父目录都失效（成功的要刷新，失败的也可能变了）。
        tree.invalidate([...new Set(paths.map((path) => parentOf(path)))])
        invalidateIndexes()
        // ★ 没删掉的**留在选区里**：用户改完原因（权限、非空…）直接再按一次删除。
        //   全删干净了才清空选区。
        if (result.remaining.length === 0) tree.clearSelection()
        else tree.selectMany(result.remaining)
        if (result.failure !== undefined) {
          say(
            t('notice.deletePartial', {
              count: result.removed.length,
              name: result.failure.path,
              reason: result.failure.message,
            }),
            { holdMs: 8000 },
          )
        } else if (result.removed.length > 0) {
          say(t('notice.deleted', { count: result.removed.length }), { tone: 'success' })
        }
      } catch (cause) {
        say(describe(cause), { holdMs: 8000 })
      }
    },
    [invalidateIndexes, say, sessionId, tree],
  )

  /** 复制到剪贴板。 */
  const copy = useCallback((text: string) => {
    void navigator.clipboard.writeText(text).catch(() => undefined)
  }, [])

  /**
   * 一个路径的**绝对**路径（只有工作区根解析出来时才知道）。
   *
   * @param path - 工作区相对路径。
   * @returns 绝对路径；根未知时 `undefined`。
   */
  const absoluteOf = useCallback(
    (path: string): string | undefined => {
      if (tree.root === undefined || tree.root === '') return undefined
      return `${tree.root}/${path}`
    },
    [tree.root],
  )

  /**
   * 「在文件夹显示」：文件和目录都交给系统文件管理器**定位**（reveal）。
   *
   * 文件不再交给系统关联应用打开 —— 用户明确要求：文件右键的「用系统默认应用
   * 打开」改成「在文件夹显示」，功能也一起改。目录原来就是 reveal，现在文案
   * 统一成「在文件夹显示」。
   *
   * 这条能力只在**宿主有桌面**时出现（`useHostDesktop`）—— 浏览器里访问远程
   * 宿主时 `canOpenWorkspacePath` 是 `false`，菜单里根本没有这一项。
   *
   * @param row - 右键的那一行。
   */
  const revealInFolder = useCallback(
    async (row: FlatRow) => {
      const absolute = absoluteOf(row.path)
      if (absolute === undefined) {
        say(t('tree.revealInFolder.noRoot'))
        return
      }
      const ok = await openInHost(absolute, 'reveal')
      if (!ok) say(t('tree.revealInFolder.failed'))
    },
    [absoluteOf, say],
  )

  /**
   * 下载一个文件（**后台任务**，带字节进度）。
   *
   * ## 为什么不直接点 `<a download>`
   *
   * 那条路完全交给浏览器：没有进度、失败也不告诉我们（403 / 404 时只在浏览器
   * 自己的下载列表里留一个失败项）。所以这里自己流式读（`downloadToBlob`），
   * 边读边把字节报给任务中心，读完再落盘。
   *
   * ## 大文件退回浏览器
   *
   * 整份文件要在内存里过一遍，所以超过 `STREAM_DOWNLOAD_MAX_BYTES`（64 MiB）
   * 就**不读**了：直接交给浏览器下载，任务里写明"已交给浏览器"。宁可没有进度，
   * 也不能把标签页的堆撑爆。
   *
   * @param row - 那一行（一定是文件）。
   */
  const downloadFile = useCallback(
    async (row: FlatRow): Promise<void> => {
      const url = fileUrl(sessionId, row.path, true)
      const task = beginTransferTask({ sessionId, title: t('transfer.download.title', { name: row.name }) })
      try {
        const outcome = await downloadToBlob(url, {
          onProgress: (progress) => task?.update(progress),
        })
        if (outcome.kind === 'too-large') {
          triggerDownload(url)
          task?.finish(
            'succeeded',
            t('transfer.download.large', { name: row.name, size: fileSizeText(outcome.total) }),
          )
          return
        }
        saveBlob(outcome.blob, row.name)
        task?.finish('succeeded')
      } catch (cause) {
        const reason = describe(cause)
        task?.finish('failed', reason)
        say(t('transfer.download.failed', { reason }), { holdMs: 8000 })
      }
    },
    [say, sessionId],
  )

  /**
   * 全部展开（**有预算**，见 `EXPAND_ALL_LIMITS`）。
   *
   * 撞到目录数 / 行数 / 时间上限就停下，并**如实告诉用户** —— 静默只展开一半，
   * 用户会以为树坏了或者功能没生效。停下之后那些目录照常可以单独点开。
   */
  const expandAll = useCallback(() => {
    void tree.expandAll().then((result) => {
      // `cancelled` 是用户自己折叠 / 刷新打断的，不用再弹一句。
      if (result.stopped === undefined || result.stopped === 'cancelled') return
      say(t('tree.expandAll.limit', { count: result.dirs }), { holdMs: 6000 })
    })
  }, [say, tree])

  // ── 右键菜单项 ────────────────────────────────────────────────
  const menuItems = useMemo<MenuItem[]>(() => {
    const row = menu?.row
    const dir =
      row === undefined
        ? tree.focused === undefined
          ? ''
          : parentOf(tree.focused)
        : row.kind === 'directory'
          ? row.path
          : parentOf(row.path)
    const paths = tree.selected.size > 1 ? [...tree.selected] : row === undefined ? [] : [row.path]
    /*
     * 菜单只留「对这批文件做什么」：
     * - 上传已从菜单和工具栏移除（拖拽是唯一的入口，见 FilesPanel 的 onDrop）；
     * - 「单击预览 · 双击固定」也删了 —— 单击/双击本来就打开，再放一条同名项
     *   只会让人以为它俩行为不同；
     * - 「在应用中打开」是按**本机**能力出现的（`desktop`），远程宿主不渲染。
     */
    const items: MenuItem[] = [
      {
        id: 'new-file',
        label: t('tree.newFile'),
        icon: <IconNewFile size={14} />,
        onSelect: () => setDialog({ kind: 'new-file', dir }),
      },
      {
        id: 'new-folder',
        label: t('tree.newFolder'),
        icon: <IconNewFolder size={14} />,
        onSelect: () => setDialog({ kind: 'new-folder', dir }),
      },
    ]
    if (row !== undefined) {
      if (desktop) {
        items.push({
          id: 'reveal-in-folder',
          // 文件和目录都在系统文件管理器里定位（不再用系统默认应用打开文件）。
          label: t('tree.revealInFolder'),
          icon: <IconFolderOpenOutlineRegular size={14} />,
          separatorBefore: true,
          disabled: absoluteOf(row.path) === undefined,
          onSelect: () => {
            void revealInFolder(row)
          },
        })
      }
      items.push(
        {
          id: 'rename',
          label: t('tree.rename'),
          icon: <IconEditOutlineRegular size={14} />,
          separatorBefore: !desktop,
          disabled: paths.length !== 1,
          onSelect: () => setDialog({ kind: 'rename', row }),
        },
        {
          id: 'copy-path',
          label: t('tree.copyPath'),
          icon: <IconCopyOutlineRegular size={14} />,
          separatorBefore: true,
          onSelect: () => copy(tree.root === undefined ? row.path : `${tree.root}/${row.path}`),
        },
        {
          id: 'copy-rel',
          label: t('tree.copyRelativePath'),
          icon: <IconCopyOutlineRegular size={14} />,
          onSelect: () => copy(row.path),
        },
      )
      if (row.kind === 'file') {
        items.push({
          id: 'download',
          label: t('tree.download'),
          icon: <IconDownloadOutlineRegular size={14} />,
          // 走后台任务：带进度、失败能看见（见 `downloadFile`）。
          onSelect: () => {
            void downloadFile(row)
          },
        })
      }
      items.push({
        id: 'delete',
        label: paths.length > 1 ? `${t('tree.delete')} (${String(paths.length)})` : t('tree.delete'),
        icon: <IconTrashOutlineRegular size={14} />,
        danger: true,
        separatorBefore: true,
        onSelect: () => setDialog({ kind: 'delete', paths }),
      })
    } else {
      items.push(
        {
          id: 'expand',
          label: t('tree.expandAll'),
          icon: <IconExpandAll size={14} />,
          separatorBefore: true,
          onSelect: expandAll,
        },
        {
          id: 'collapse',
          label: t('tree.collapseAll'),
          icon: <IconCollapse size={14} />,
          onSelect: tree.collapseAll,
        },
        {
          id: 'refresh',
          label: t('tree.refresh'),
          icon: <IconRefreshOutlineRegular size={14} />,
          onSelect: () => {
            tree.refresh()
            invalidateIndexes()
          },
        },
      )
    }
    return items
  }, [menu, tree, sessionId, copy, desktop, absoluteOf, revealInFolder, invalidateIndexes, downloadFile, expandAll])

  /**
   * 从拖拽事件里算出**落点目录**（以及要不要高亮某一行）。
   *
   * ## 空白处 = 工作区根
   *
   * 以前空白处落到"当前聚焦的目录"，用户实拍：
   *
   * > 我拖文件上传，已经拖入文件面板区域了呀……我就是想上传根目录呀
   *
   * 结果文件进了 `python/app`（聚焦的是 python、拖进来的是叫 app 的文件夹），
   * 那个目录还不存在 —— 直接 ENOENT。空白处本来就该是"这块面板的根"，和
   * VS Code 资源管理器一致；要进别的目录，就拖到那一行上。
   *
   * ## `row` 只在目录行上有值
   *
   * 文件行不能当容器（放进它的父目录），但高亮的是**文件行**会让人以为
   * "会覆盖这个文件"。所以文件行不高亮，只靠 {@link DROP_HINT} 那句提示说明去向。
   *
   * @param event - React 的拖拽事件。
   * @returns `dir` 永远是最终写入目录（`''` = 工作区根）；`row` 是要高亮的目录行。
   */
  const dropPointOf = useCallback(
    (event: React.DragEvent<HTMLDivElement>): { readonly row: string | undefined; readonly dir: string } => {
      const node = event.target instanceof Element ? event.target.closest('[data-path]') : null
      const path = node === null ? null : node.getAttribute('data-path')
      if (path === null) return { row: undefined, dir: '' }
      // 文件行：进它的父目录（VSCode 也是这样 —— 文件不能当容器）。
      if (node?.getAttribute('data-kind') !== 'directory') return { row: undefined, dir: parentOf(path) }
      return { row: path, dir: path }
    },
    [],
  )

  /**
   * 把这次拖拽**据为己有**。
   *
   * ## 为什么必须同时 stopPropagation 和 stopImmediatePropagation
   *
   * 平台的对话附件插件在 `document` 上挂了 `dragenter/dragover/drop` 三个
   * 监听（`dsh-client-ui-attachment` 的 `drop-events.ts`），效果是"拖文件进窗口
   * 就弹全页遮罩、松手就进对话框"。
   *
   * React 18 把合成事件挂在**根容器**上，而根容器可能就是 `document` 本身。
   * 对同节点的多个监听器，`stopPropagation()` 是**不生效**的（它只拦后续节点），
   * 必须 `stopImmediatePropagation()` —— 少这一句的表现是"文件同时进了目录和
   * 对话框"，正是用户提的那个 bug。
   *
   * @param event - React 的拖拽事件。
   * @returns 这次拖拽带文件、可以由面板接管时为 `true`。
   */
  const claimDrag = useCallback((event: React.DragEvent<HTMLDivElement>): boolean => {
    if (!takesDrop(event.dataTransfer.types)) return false
    event.preventDefault()
    event.stopPropagation()
    event.nativeEvent.stopImmediatePropagation()
    event.dataTransfer.dropEffect = 'copy'
    return true
  }, [])

  /** 光标停在空白处时的目标目录（当前聚焦目录，或聚焦文件的父目录）。 */
  const fallbackDir = useCallback((): string => {
    if (tree.focused === undefined) return ''
    const focused = tree.rows.find((entry) => entry.path === tree.focused)
    return focused?.kind === 'directory' ? tree.focused : parentOf(tree.focused)
  }, [tree.focused, tree.rows])

  /**
   * 一批拖进来的文件**串行**传上去，并把它报成一条后台任务。
   *
   * ## 为什么串行
   *
   * 同一个会话的写路径本来就在一个沙箱里；并发上传只会互相抢 IO，进度条也不再
   * 线性（用户看到的"卡在 30% 不动"多半就是并发把带宽切碎了）。
   *
   * ## 进度 / 失败去哪了
   *
   * 进度报给**任务中心**（底部状态条那条 `上传 3 个文件 … 1.2 MB / 8.4 MB`）；
   * 失败报给任务（终态 failed + 原因）和 Toast。**不再**往面板里插横条 ——
   * 那条横条会把文件树往下顶、消失时再弹回来（用户实拍"会闪烁、会抖动"）。
   *
   * ## 超上限的文件不发
   *
   * `caps.uploadMaxBytes` 是宿主的上限（路由里同样一道 `UPLOAD_MAX_BYTES`）。
   * 不先挡的话，几 GB 的文件要传到最后几个字节才被拒 —— 用户等了半天才知道失败。
   *
   * @param dropped - `walkDrop` 产出的文件（含相对目录）。
   * @param dir - 落点目录（工作区相对路径；`''` = 根）。
   */
  const uploadDropped = useCallback(
    async (dropped: readonly DroppedFile[], dir: string): Promise<void> => {
      const total = dropped.reduce((sum, item) => sum + item.file.size, 0)
      const known = total > 0 ? { total } : {}
      const first = dropped[0]
      const task = beginTransferTask({
        sessionId,
        title:
          dropped.length === 1 && first !== undefined
            ? t('transfer.upload.titleOne', { name: first.file.name })
            : t('transfer.upload.title', { count: dropped.length }),
        ...(first === undefined ? {} : { detail: first.file.name }),
        progress: { done: 0, ...known },
      })
      /*
       * 拖进来的文件夹本身可能还不存在 —— 先把目标目录树补齐（宿主的路由也会
       * `mkdir -p`，但那是给旧客户端兜底；客户端先建不用重启宿主就能生效，
       * 目录也会立刻出现在树里）。
       */
      const parents = dropped.map(({ file, directory }) =>
        joinRelativePath([...(dir === '' ? [] : [dir]), ...(directory === '' ? [] : [directory])]),
      )
      try {
        await ensureDirectories(
          sessionId,
          parents.filter((path) => path !== ''),
        )
      } catch (cause) {
        const reason = describe(cause)
        task?.finish('failed', reason)
        say(t('transfer.upload.failed', { count: dropped.length, reason }), { holdMs: 8000 })
        return
      }

      /** 已传完的字节（当前文件按事件里的 `loaded` 累加）。 */
      let settled = 0
      let uploaded = 0
      const failures: { readonly name: string; readonly reason: string }[] = []

      for (const item of dropped) {
        const { file, directory } = item
        if (file.size > caps.uploadMaxBytes) {
          failures.push({
            name: file.name,
            reason: t('transfer.upload.tooLarge', { size: fileSizeText(caps.uploadMaxBytes) }),
          })
          settled += file.size
          continue
        }
        const target = joinRelativePath([
          ...(dir === '' ? [] : [dir]),
          ...(directory === '' ? [] : [directory]),
          file.name,
        ])
        const base = settled
        try {
          await uploadFile(uploadUrl(sessionId, parentOf(target), file.name), file, {
            onProgress: (progress) => task?.update({ done: base + progress.done, ...known }, file.name),
          })
          uploaded += 1
        } catch (cause) {
          failures.push({ name: file.name, reason: describe(cause) })
        }
        settled += file.size
        task?.update({ done: settled, ...known }, file.name)
      }

      /*
       * 上传期间目标目录可能被别的写操作改过。**只失效受影响的目录**：
       * 拖拽进来的是目录时，新出现的子目录也要展开可见，所以把落到的新目录
       * 一并失效（`dir` 本身 + 每个被写到的父目录）。
       */
      tree.invalidate([...new Set(['', dir])])
      invalidateIndexes()

      if (failures.length === 0) {
        task?.finish('succeeded', t('transfer.upload.done', { count: uploaded }))
        say(t('transfer.upload.done', { count: uploaded }), { tone: 'success' })
        return
      }
      const head = failures[0] as { readonly name: string; readonly reason: string }
      task?.finish('failed', `${head.name}: ${head.reason}`)
      say(t('transfer.upload.failed', { count: failures.length, reason: `${head.name}: ${head.reason}` }), {
        holdMs: 8000,
      })
    },
    [caps.uploadMaxBytes, invalidateIndexes, say, sessionId, tree],
  )

  /**
   * 拖拽上传的入口。
   *
   * ⚠️ **捕获必须同步**：`DataTransferItemList` 在事件回调返回后就被清空，
   * 一旦 `await` 过就再也拿不到 entry（见 `drop.ts` 的说明）。所以这里先同步
   * `captureDrop`，再交给异步的 `walkDrop`；`walkDrop` 只负责把文件摊平
   * （目录递归交给它），上传本身在 {@link uploadDropped} 里。
   */
  const onDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>, dir: string) => {
      const capture = captureDrop(Array.from(event.dataTransfer.items), Array.from(event.dataTransfer.files))
      /*
       * 平台的全页拖拽状态只由 `dragend` 复位，而我们已经在 document 上截下了
       * `drop` —— 它永远等不到那次事件。手动补一个，免得遮罩留在屏幕上。
       */
      window.dispatchEvent(new Event('dragend'))
      if (capture.roots.length === 0 && capture.files.length === 0) return
      void (async () => {
        const dropped: DroppedFile[] = []
        await walkDrop(capture, (item) => {
          dropped.push(item)
        })
        if (dropped.length === 0) return
        await uploadDropped(dropped, dir)
      })().catch((cause: unknown) => {
        say(describe(cause), { holdMs: 8000 })
      })
    },
    [say, uploadDropped],
  )

  /**
   * 定位到**编辑器里当前打开的文件**。
   *
   * 屏幕上的编辑器可能是预览槽，也可能是分栏里的固定页签 —— `currentTarget()`
   * 给的就是"当前聚焦的那一栏正在显示的文件"，和工具按钮的语义一致。
   */
  const locateOpened = useCallback(() => {
    const target = currentTarget()
    if (target === undefined || target.sessionId !== sessionId) {
      say(t('tree.locateOpened.none'))
      return
    }
    tree.reveal(target.path)
  }, [say, sessionId, tree])

  const previewPath = tabs.preview?.target.path
  /*
   * 内联视图只留给"**官方那条路也走不通**"的兜底。
   *
   * 打开目标本该是**资源页**（空白会话长不出内容区 / 内容区缺失 / 右栏全屏）时，
   * 正常路径是 `openPath` 调 `openResource`，文件去**右栏自己的页签**里显示 ——
   * 面板里什么都不用画，文件树拿到整幅高度。只有注入面缺失
   * （`openResource === undefined`）时才退回内联，否则点文件会一声不响地什么都不发生。
   *
   * ⚠️ B7 热修（A3）：判据必须用和 `openPath` 同一套语义（`chooseOpenTarget`），
   * 不能再拿 `stripAvailable` 当"空白会话"的替身 —— 活跃会话第一次打开时页签条
   * 本来就不存在，旧条件会把活跃会话误判成"内容区不可见"，既画内联视图又提示
   * `tree.hint.blankSession`。
   *
   * 渲染期只问"长出内容区的能力在不在"（`isEditorAreaAvailable`，无副作用）；
   * 真正的长出发生在 `openPath` 里，长出成功就轮不到内联兜底。
   */
  const contentTarget = chooseOpenTarget({
    stripAvailable: tabs.stripAvailable,
    sidebarFullscreen,
    contentPhase: probeContentPhase(),
    canGrow: isEditorAreaAvailable(),
  })
  const inline = shouldShowInline({ contentTarget, hasOpenResource: openResource !== undefined })
  const inlineTarget = currentTarget()

  return (
    <div
      className={dropTarget === undefined ? 'dsh-files-panel' : 'dsh-files-panel is-drop'}
      /*
       * 拖拽的四个处理器挂在**整块面板**上（不是只有树那一块）：拖到标题栏上也算
       * 进入"文件面板"，否则那一条会被平台的"拖到对话"接管 —— 同一个面板里两种
       * 落法，用户没法预期。全部先 `claimDrag` 挡住平台在 document 上的投递。
       */
      onDragEnter={(event) => {
        if (!claimDrag(event)) return
        setDropTarget(dropPointOf(event))
      }}
      onDragOver={(event) => {
        if (!claimDrag(event)) return
        const point = dropPointOf(event)
        setDropTarget((previous) =>
          previous !== undefined && previous.row === point.row && previous.dir === point.dir ? previous : point,
        )
      }}
      onDragLeave={(event) => {
        // 只有真的离开容器才清（子元素之间移动也会触发 dragleave）。
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
        setDropTarget(undefined)
      }}
      onDrop={(event) => {
        if (!claimDrag(event)) return
        // ★ 必须在**同步阶段**取落点：`dataTransfer` 在回调返回后就被清空。
        const dir = dropPointOf(event).dir
        setDropTarget(undefined)
        onDrop(event, dir)
      }}
    >
      {/*
       * 标题栏五个动作，顺序对齐 VS Code 的资源管理器：先"建"（新建文件 / 新建
       * 文件夹），再"看"（定位已打开文件 / 全部展开 / 全部折叠）。
       *
       * - 新建：落点目录和右键菜单同一套规则（`fallbackDir`：聚焦的目录，或聚焦
       *   文件的父目录，都没有就是工作区根），弹的是同一个 `PromptDialog`；
       * - 定位已打开文件：把编辑器里当前那个文件在树里展开并选中。
       *
       * 新建**同时**留在右键菜单里：菜单是"在某一行的位置新建"，标题栏是"在我
       * 当前看的地方新建"，两个入口指向同一个对话框，不冲突。
       * 上传 / 刷新不放在这里（拖拽 / 右键），低频且没有位置语义。
       */}
      <div className="dsh-files-panel-head">
        <span className="dsh-files-panel-title">{t('tab.files')}</span>
        <span className="dsh-files-spacer" />
        <IconButton
          label={t('tree.newFile')}
          onClick={() => setDialog({ kind: 'new-file', dir: fallbackDir() })}
        >
          <IconNewFile size={16} />
        </IconButton>
        <IconButton
          label={t('tree.newFolder')}
          onClick={() => setDialog({ kind: 'new-folder', dir: fallbackDir() })}
        >
          <IconNewFolder size={16} />
        </IconButton>
        <IconButton label={t('tree.locateOpened')} onClick={locateOpened}>
          <IconReveal size={16} />
        </IconButton>
        <IconButton label={t('tree.expandAll')} onClick={expandAll}>
          <IconExpandAll size={16} />
        </IconButton>
        <IconButton label={t('tree.collapseAll')} onClick={tree.collapseAll}>
          <IconCollapse size={16} />
        </IconButton>
      </div>

      {/*
       * ★ 这里**没有**"已选 N 个"提示行。
       *
       *   历史：用户先要求去掉那行里的"取消选择 / 删除"两个按钮，于是只剩一个计数；
       *   随后又明确要求**整行去掉**（"这个 2 个地方去掉，没必要显示"）。
       *
       *   去掉计数不影响任何操作：多选本身照旧（Shift 区间 / Ctrl 加选），
       *   删除与重命名在**右键菜单**里，菜单上的删除项会自己写成"删除 (N)"。
       */}
      <div className="dsh-files-panel-body">
        {/*
         * 拖拽落点提示：一颗**悬浮**的胶囊，不占布局（用户明确不要会抖的横条）。
         * 它回答两个问题：「能不能放」和「会放到哪」—— 空白处就是工作区根，
         * 拖到目录行上就是那个目录。
         */}
        {dropTarget === undefined ? null : (
          <div className="dsh-files-drop-hint" aria-hidden="true">
            {dropTarget.dir === '' ? t('tree.drop.root') : t('tree.drop.target', { path: dropTarget.dir })}
          </div>
        )}

        {tree.error !== undefined ? <div className="dsh-files-tree-error">{tree.error}</div> : null}
        {tree.loading && tree.rows.length === 0 ? (
          <div className="dsh-files-tree-hint">
            <Spinner /> {t('tree.loading')}
          </div>
        ) : null}
        {!tree.loading && tree.rows.length === 0 && tree.error === undefined ? (
          <div className="dsh-files-tree-hint">{t('tree.empty')}</div>
        ) : null}
        <FileTree
          rows={tree.rows}
          selected={tree.selected}
          focused={tree.focused}
          previewPath={previewPath}
          dropPath={dropTarget?.row}
          onActivate={activate}
          onToggle={(row) => tree.toggle(row.path)}
          onRowContextMenu={(row, x, y) => {
            // 已经在选区里就**保留整个选区**（右键是"对这批文件做什么"），
            // 不在才塌成单选。
            if (!tree.selected.has(row.path)) {
              tree.select(row.path, false)
              anchor.current = row.path
            }
            setMenu({ x, y, row })
          }}
          onBackgroundContextMenu={(x, y) => setMenu({ x, y, row: undefined })}
          onFocusRow={tree.focus}
          onClearSelection={clearTreeSelection}
        />
        {tree.truncated ? <div className="dsh-files-tree-hint">{t('tree.truncated')}</div> : null}
      </div>

      {inline ? (
        <>
          <div className="dsh-files-panel-split" />
          <div className="dsh-files-panel-viewer">
            {inlineTarget === undefined ? (
              <div className="dsh-files-tree-hint">{t('tree.hint.blankSession')}</div>
            ) : (
              <FileViewer
                key={`${inlineTarget.sessionId}\u0000${inlineTarget.path}\u0000${String(inlineTarget.seq)}`}
                target={inlineTarget}
                caps={caps}
                chrome="inline"
                onOpenPath={(path, mode, line) => {
                  if (line !== undefined) {
                    openAt(inlineTarget.sessionId, path, line)
                    return
                  }
                  openPath(path, mode)
                }}
              />
            )}
          </div>
        </>
      ) : null}

      {/*
       * ★ 这里**没有**底部状态行（以前是"2 文件"那种页签计数）。
       *
       *   用户："这个 2 个地方去掉，没必要显示。"
       *   计数本来就没承载任何动作 —— 打开了几个文件，页签条上直接数得出来。
       */}

      {toast === undefined ? null : (
        <Toast
          key={toast.seq}
          text={toast.text}
          {...(toast.tone === undefined ? {} : { tone: toast.tone })}
          {...(toast.holdMs === undefined ? {} : { holdMs: toast.holdMs })}
          onDone={() => setToast(undefined)}
        />
      )}

      {menu === undefined ? null : (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={menuItems}
          onClose={() => setMenu(undefined)}
        />
      )}

      {dialog === undefined ? null : dialog.kind === 'delete' ? (
        <ConfirmDialog
          title={t('dialog.delete.title', { count: dialog.paths.length })}
          body={`${t('dialog.delete.body')}\n${dialog.paths.slice(0, 8).join('\n')}${dialog.paths.length > 8 ? `\n…+${String(dialog.paths.length - 8)}` : ''}`}
          confirmLabel={t('dialog.delete.confirm')}
          danger
          onConfirm={() => {
            const paths = dialog.paths
            setDialog(undefined)
            void doDelete(paths)
          }}
          onCancel={() => setDialog(undefined)}
        />
      ) : (
        <PromptDialog
          title={
            dialog.kind === 'new-file'
              ? t('dialog.newFile.title')
              : dialog.kind === 'new-folder'
                ? t('dialog.newFolder.title')
                : t('dialog.rename.title')
          }
          placeholder={
            dialog.kind === 'new-file'
              ? t('dialog.newFile.placeholder')
              : dialog.kind === 'new-folder'
                ? t('dialog.newFolder.placeholder')
                : t('dialog.rename.placeholder')
          }
          initial={dialog.kind === 'rename' ? dialog.row.name : ''}
          onSubmit={(value) => {
            const current = dialog
            setDialog(undefined)
            if (current.kind === 'new-file') void doCreate(current.dir, value, 'file')
            else if (current.kind === 'new-folder') void doCreate(current.dir, value, 'directory')
            else void doRename(current.row, value)
          }}
          onCancel={() => setDialog(undefined)}
        />
      )}
    </div>
  )
}
