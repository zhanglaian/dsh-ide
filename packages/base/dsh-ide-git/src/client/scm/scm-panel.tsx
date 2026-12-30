/**
 * 源代码管理面板（VSCode SCM 的对应物）。
 *
 * ## 布局（照抄 VSCode，不自己发明）
 *
 * ```
 * ┌ 源代码管理 ─────────────────────────────  [⟳] [⋯] ┐  ← 视图标题栏
 * │ ▾ dsh-electron      master* 0↓ 2↑   [⟳] [✓] [⋯] │  ← 仓库行：可折叠，带分支/同步
 * │   ┌───────────────────────────────────────────┐ │
 * │   │ 消息(⌘Enter 在 "master" 提交)              │ │  ← 提交框（每个仓库一个）
 * │   ├───────────────────────────────────────────┤ │
 * │   │              ✓ 提交                     ⌄ │ │  ← 整行宽的提交按钮 + 变体箭头
 * │   └───────────────────────────────────────────┘ │
 * │   ▾ 更改 19                              [＋][🗑] │  ← 分组头：可折叠、可选中、批量动作
 * │     TS session.ts        electron/app       M  [＋][🗑] │  ← 文件名在前、目录淡色更小
 * │     TS forwarder.ts      electron/auto      M  │
 * │   ▸ 已暂存的更改 2                        [－]  │
 * └─────────────────────────────────────────────────┘
 * ```
 *
 * 三条和 VSCode 一致的规矩：
 *
 * 1. **仓库行永远在**（哪怕只有一个仓库），点它折叠整块 —— 提交框、分组、文件全收起。
 * 2. **分组头可折叠、可选中**：点箭头折叠，点标题选中整组（选中后批量动作常显）。
 * 3. **文件行**：`文件名` 在前、`目录` 在后（淡色、11px），状态字母在最右。
 *
 * ## 为什么是"每个仓库一块"而不是"一个列表 + 仓库列"
 *
 * 提交框是每个仓库一个 —— 多仓库时共用一个提交框会导致"我以为提交的是 A 仓库，
 * 结果提交到了 B"。
 *
 * ## 数据流
 *
 * 一条 `git/workspaceStream` 流推全量快照（仓库列表 + 每个仓库的状态 + 未收尾操作），
 * 面板只做渲染。所有写操作走 `run()`：它负责 busy 标记、失败分类展示、
 * 认证失败时自动弹凭据框。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import {
  Button,
  FileTypeIcon,
  IconArchiveOutlineRegular,
  IconBranchOutlineRegular,
  IconCheckOutlineRegular,
  IconClockOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconCompareSplitOutlineRegular,
  IconCopyOutlineRegular,
  IconDownloadOutlineRegular,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconGlobeOutlineRegular,
  IconLoadingOutlineRegular,
  IconPinOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconRightUpOutlineRegular,
  IconShieldOutlineRegular,
  IconSparkleRegular,
  IconTrashOutlineRegular,
  IconUserOutlineRegular,
  IconWarningTriangleOutlineRegular,
  Menu,
  Toast,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  GitCommandOutcome,
  GitDiagnostics,
  GitFileStatus,
  GitRepoFrame,
  GitWorkspaceFrame,
} from '../../contract.js'
import { gitClient, type GitCommitFlags, type GitEffectiveConfig } from '../remote.js'
import { activateDiffTab, openDiffTarget, setScmState } from './state.js'
import { applyDiscardPlan, planDiscard } from './discard.js'
import { openInEditor } from './editor-open.js'
import {
  leaveFullscreenForContent,
  openPlatformPreview,
  platformSaysBinary,
  rememberWorkspaceRoot,
  workspacePathOf,
} from './platform-file.js'
import { DialogHost, type Dialog, type DialogContext } from './scm-dialogs.js'
import { GraphPane } from './graph-view.js'
import { ContextMenu, DiscardIcon, EditorIcon, IconAction, MenuTrigger, ScmStyles, Spinner, splitPath } from './ui.js'
import { failureCopy, t } from '../locale/index.js'

/**
 * 状态字母配色（对齐 VSCode 的 `gitDecoration.*ResourceForeground`：
 * 改=黄、增/未跟踪=绿、删=红、冲突=红、忽略=灰）。
 */
function codeColor(file: GitFileStatus): string {
  if (file.conflicted) return 'var(--dsw-alias-state-error-primary)'
  if (file.ignored) return 'var(--dsw-alias-label-dimmed)'
  if (file.untracked) return 'var(--dsw-alias-state-success-primary)'
  switch (file.code) {
    case 'A':
    case 'R':
    case 'C':
      return 'var(--dsw-alias-state-success-primary)'
    case 'D':
      return 'var(--dsw-alias-state-error-primary)'
    case 'M':
    case 'T':
      return 'var(--dsw-alias-state-warn-primary)'
    default:
      return 'var(--dsw-alias-label-tertiary)'
  }
}

/**
 * 一行的状态字母。
 *
 * ⚠️ 冲突用 `!` 而不是 git 的 `UU`：VSCode 源码里有注释解释这件事
 * （"Using ! instead of ⚠, because the latter looks really bad on windows"），
 * 而 `UU`/`AA` 这些两字母代码只用来选 tooltip，不显示在行上。
 */
function badgeOf(file: GitFileStatus): string {
  if (file.conflicted) return '!'
  if (file.untracked) return 'U'
  if (file.ignored) return 'I'
  return file.code
}

/** 冲突的 tooltip（把 git 的两字母代码翻成人话）。 */
function conflictText(code: string): string {
  switch (code) {
    case 'DD':
      return t('panel.conflictBothDeleted')
    case 'AU':
      return t('panel.conflictAddedUs')
    case 'UD':
      return t('panel.conflictDeletedThem')
    case 'UA':
      return t('panel.conflictAddedThem')
    case 'DU':
      return t('panel.conflictDeletedUs')
    case 'AA':
      return t('panel.conflictBothAdded')
    case 'UU':
      return t('panel.conflictBothModified')
    default:
      return t('panel.conflict')
  }
}

/** 一行的 tooltip（对齐 VSCode 的 `data-tooltip`）。 */
function rowTitle(file: GitFileStatus): string {
  if (file.conflicted) return conflictText(file.code)
  if (file.untracked) return t('panel.untracked')
  if (file.ignored) return t('panel.ignored')
  switch (file.code) {
    case 'A':
      return t('panel.added')
    case 'D':
      return t('panel.deleted')
    case 'M':
      return t('panel.modified')
    case 'R':
      return t('panel.renamed')
    case 'C':
      return t('panel.copied')
    case 'T':
      return t('panel.typeChanged')
    default:
      return file.code
  }
}

/** 分组定义：顺序 = VSCode 的 Merge / Index / Working Tree / Untracked。 */
const GROUPS = [
  { key: 'conflicted', label: t('panel.mergeChanges') },
  { key: 'staged', label: t('panel.stagedChanges') },
  { key: 'unstaged', label: t('panel.changes') },
  { key: 'untracked', label: t('panel.untrackedChanges') },
] as const

/**
 * 「Git」页签的正文 —— 右栏里和「开发工具」平级的那个页签。
 *
 * 只是给 `ScmPanel` 套一个撑满高度的壳：页签宿主不会替我们设 flex 约束，
 * 而面板自己那套"高度链"（`flex: 1 1 auto; min-height: 0`）需要一个有界父元素
 * 才能把滚动条留给自己。
 * @param props - sessionId，透传给面板。
 */
export function GitPane({ sessionId }: { sessionId: string }): ReactNode {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0, height: '100%' }}>
      <ScmPanel sessionId={sessionId} />
    </div>
  )
}

/** 主面板。 */
export function ScmPanel({ sessionId }: { sessionId: string }): ReactNode {
  const client = gitClient()
  const [frame, setFrame] = useState<GitWorkspaceFrame>()
  const [diagnostics, setDiagnostics] = useState<GitDiagnostics>()
  const [streamError, setStreamError] = useState<string>()
  const [busy, setBusy] = useState<string>()
  const [failure, setFailure] = useState<{ repo: string; value: GitCommandOutcome }>()
  const [toast, setToast] = useState<{ seq: number; text: string; tone?: 'success' }>()
  const [dialog, setDialog] = useState<Dialog>()
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  /**
   * 「图表」—— 整个面板**共用**一块（用户："所有项目都是共用图表的"）。
   *
   * - `graphOpen`：默认收起（展开才 `git log`，不然打开面板就是 N 次调用）；
   * - `graphRepo`：看哪个仓库的图（`undefined` = 第一个，由 GraphPane 兜底）；
   * - `graphHeight`：这块的高度，**可以上下拖**（用户："图表展示层可以上下拖动"）。
   *   只存在内存里 —— 和 `collapsed` 一样，重开页签回到默认值。
   */
  const [graphOpen, setGraphOpen] = useState(false)
  const [graphRepo, setGraphRepo] = useState<string>()
  const [graphHeight, setGraphHeight] = useState(240)
  /** 拖动中的起点（`undefined` = 没在拖）。 */
  const drag = useRef<{ startY: number; startHeight: number } | undefined>(undefined)
  /** 面板根元素：拖动的上限要按它的实际高度算。 */
  const panelRef = useRef<HTMLDivElement | null>(null)
  /** 面板级刷新计数：仓库行的 ⟳ 会让它 +1，提交图跟着重读。 */
  const [refreshTick, setRefreshTick] = useState(0)
  const [selected, setSelected] = useState<{ repo: string; path: string; staged: boolean }>()
  /** 选中的分组（VSCode 里点分组头会选中整组，然后批量动作作用在整组上）。 */
  const [selectedGroup, setSelectedGroup] = useState<string>()
  /** 空白会话里没有页签条，点文件时给一句提示。 */
  const [tabHint, setTabHint] = useState(false)
  /**
   * 「AI 生成提交信息」按钮是否显示。
   *
   * 来自 `git/commitMessageSettings` 的 `enabled && available`：设置里关掉、
   * 或宿主没挂模型服务时，按钮根本不该出现（点了必然失败的按钮最糟）。
   * 面板挂载时读一次 —— 设置页改了之后重新打开面板就会跟上。
   */
  const [aiEnabled, setAiEnabled] = useState(false)
  /** 工作区根随 frame 更新，供平台资源地址拼绝对路径。 */
  useEffect(() => {
    if (frame !== undefined) rememberWorkspaceRoot(sessionId, frame.root)
  }, [frame, sessionId])
  /**
   * 生效配置里「危险动作给不给入口」的那几项。
   *
   * 面板挂载时读一次（和 `aiEnabled` 同一个套路）。读完之前按"关着"处理 ——
   * 宁可不显示，也不显示一个点了必然被宿主拒掉的按钮。三个默认值都对着
   * VSCode：`allowForcePush` = false、`allowNoVerifyCommit` = false、
   * `confirmEmptyCommits` = true。
   */
  const [prefs, setPrefs] = useState<GitEffectiveConfig>()
  const toastSeq = useRef(0)

  const say = useCallback((text: string, tone?: 'success') => {
    toastSeq.current += 1
    setToast({ seq: toastSeq.current, text, ...(tone === undefined ? {} : { tone }) })
  }, [])

  // ── 状态流 ────────────────────────────────────────────────────────────
  useEffect(() => {
    if (client === undefined) {
      setStreamError(t('panel.remoteReady'))
      return
    }
    // ⚠️ 清理必须显式 `dispose()`，不能只 abort 自己的 signal：
    //    只 abort 的话挂起的 `next()` 不一定结算，host 侧生成器的 finally 跑不到，
    //    流就永远留着（每 3 秒白跑一次 git status）。
    const handle = client.git.workspaceStream(sessionId)
    void (async () => {
      try {
        for await (const next of handle) {
          setFrame(next)
          setStreamError(undefined)
        }
      } catch (cause: unknown) {
        setStreamError(String(cause))
      }
    })()
    return () => {
      handle.dispose()
    }
  }, [sessionId, client])

  useEffect(() => {
    if (client === undefined) return
    let alive = true
    client.git.diagnostics(sessionId).then(
      (result) => {
        if (alive && result.ok) setDiagnostics(result.value)
      },
      () => undefined,
    )
    return () => {
      alive = false
    }
  }, [sessionId, client])

  // diff 面板（内容区，root 作用域）拿不到 sessionId，只能从这里递过去。
  useEffect(() => {
    setScmState({ sessionId })
  }, [sessionId])

  // 危险动作的入口开关（强推 / 跳过提交钩子 / 空提交）。
  useEffect(() => {
    if (client === undefined) return
    let alive = true
    client.git.effectiveConfig().then(
      (result) => {
        if (alive && result.ok) setPrefs(result.value)
      },
      () => undefined,
    )
    return () => {
      alive = false
    }
  }, [client])

  // AI 生成按钮的可见性（设置里开着 + 宿主挂了模型服务）。
  useEffect(() => {
    if (client === undefined) return
    let alive = true
    client.git.commitMessageSettings().then(
      (result) => {
        if (alive && result.ok) setAiEnabled(result.value.enabled && result.value.available)
      },
      () => undefined,
    )
    return () => {
      alive = false
    }
  }, [client])

  /**
   * 上一次因"缺凭据"失败的那次操作 —— 凭据框上的「登录并重试」要重放它。
   *
   * 只在这个组件里用，而且必须**跨渲染**活着（失败横幅上那颗「登录」按钮是另
   * 一条触发路径，它得拿到同一份），所以是 ref 不是 state。
   */
  const retryRef = useRef<(() => void) | undefined>(undefined)

  /**
   * 跑一次写操作。
   *
   * 失败**不抛**：git 的"正常失败"（没上游、需要登录、有冲突）都是要给用户看的
   * 信息，不是异常。认证失败直接弹凭据框 —— 那是唯一一个用户能立刻补救的失败。
   */
  const run = useCallback(
    (repo: string, label: string, task: () => Promise<RemoteResult<GitCommandOutcome>>): Promise<boolean> => {
      setBusy(label)
      return task().then(
        (result) => {
          setBusy(undefined)
          if (!result.ok) {
            setStreamError(String(result.error))
            say(t('panel.failed', { p1: label, p2: JSON.stringify(result.error) }))
            return false
          }
          const outcome = result.value
          if (outcome.ok) {
            setFailure(undefined)
            // 这次成功了 → 上一次失败的重放目标作废（否则失败横幅上那颗「登录」
            // 会拿着一条早就过时的操作去重试）。
            retryRef.current = undefined
            say(outcome.summary, 'success')
            return true
          }
          setFailure({ repo, value: outcome })
          say(failureCopy(outcome).summary)
          if (outcome.auth !== undefined) {
            /*
             * 记住"刚才失败的是哪一次操作"，供凭据框上的「登录并重试」重放。
             *
             * 用 ref 而不是 state：它只被对话框读一次，进 state 会白白多一轮
             * 渲染；而且失败横幅上那颗「登录」按钮也要拿到同一份。
             */
            const attempt = (): void => {
              void run(repo, label, task)
            }
            retryRef.current = attempt
            setDialog({ kind: 'credential', repo, auth: outcome.auth, retry: attempt })
          }
          return false
        },
        (cause: unknown) => {
          setBusy(undefined)
          say(t('panel.failed2', { p1: label, p2: String(cause) }))
          return false
        },
      )
    },
    [say],
  )

  /**
   * 仓库行的「刷新」：立刻重读一次整份工作区快照。
   *
   * 状态流自己每 3 秒推一帧，但"我刚在终端里改了东西，现在就想看到"是常事，
   * 等下一拍很别扭（VSCode 的仓库行也有这颗 ⟳）。顺手把提交图的刷新计数 +1，
   * 这样开着图表的人不用再点一次图表的 ⟳。
   */
  const refresh = useCallback(() => {
    setRefreshTick((value) => value + 1)
    if (client === undefined) return
    setBusy(t('panel.refresh'))
    client.git.workspace(sessionId).then(
      (result) => {
        setBusy(undefined)
        if (result.ok) {
          setFrame(result.value)
          setStreamError(undefined)
        } else {
          say(t('panel.refreshFailed', { p1: JSON.stringify(result.error) }))
        }
      },
      (cause: unknown) => {
        setBusy(undefined)
        say(t('panel.refreshFailed2', { p1: String(cause) }))
      },
    )
  }, [client, sessionId, say])

  /**
   * 拖动图表和列表之间的那条线（往上拖 = 图表变高）。
   *
   * 用 pointer 事件 + `setPointerCapture`：鼠标拖出面板、拖到 iframe 外面都不会
   * 丢事件（mousemove 挂在 window 上也能做，但那样要自己处理"鼠标出了窗口"）。
   */
  const graphMin = 96
  const onDragStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault()
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = { startY: event.clientY, startHeight: graphHeight }
    },
    [graphHeight],
  )
  const onDragMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current
    if (state === undefined) return
    // 上限：面板高度 - 200（上面至少留 200 给仓库列表，不然拖到顶就没法看改动了）
    const limit = Math.max(graphMin + 40, (panelRef.current?.clientHeight ?? 600) - 200)
    const next = state.startHeight - (event.clientY - state.startY)
    setGraphHeight(Math.min(limit, Math.max(graphMin, Math.round(next))))
  }, [])
  const onDragEnd = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    drag.current = undefined
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }, [])

  const dialogContext: DialogContext = useMemo(() => ({
      client: client as NonNullable<typeof client>,
      sessionId,
      frame,
      diagnostics,
      run,
      open: setDialog,
      close: () => setDialog(undefined),
    }),
    [client, sessionId, frame, diagnostics, run],
  )

  const repos = frame?.repos ?? []

  /**
   * 重名的仓库名。
   *
   * ★ 只在重名时才给仓库行补一段路径 —— 这是 VSCode 的规则
   * （`scmRepositoryRenderer`：description 的用途就是 disambiguate 同名仓库，
   * 名字唯一时它是空的）。一个工作区里 7 个仓库全挂上路径是噪音，
   * 而 dzprint 那种「根仓库叫 dzprint、里面的代码仓库也叫 dzprint」又必须区分。
   */
  const duplicatedNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const entry of repos) counts.set(entry.repo.name, (counts.get(entry.repo.name) ?? 0) + 1)
    const duplicated = new Set<string>()
    for (const [name, count] of counts) if (count > 1) duplicated.add(name)
    return duplicated
  }, [repos])

  /**
   * 打开一个文件的 diff。
   *
   * 交互对齐 VSCode：内容区出现一个**以文件名命名**的页签（预览态），
   * 再点别的文件换的是同一个页签，不越开越多。
   *
   * ⚠️ 空白会话（hero 状态）没有页签条 —— 平台的
   * `showTabs = !hideChrome && tabs.length > 1` 决定了这一点。那种情况下
   * 页签已经注册好，只是看不见；这里给一句提示，别让用户以为点了没反应。
   */
  /**
   * 把提交图切到某个仓库（用户在上面那块**碰了哪个仓库**就切到哪个）。
   *
   * 用户："图表切换要与上面的项目联动，我选择上面项目比如输入框你要切换图表。"
   *
   * 触发点：仓库行点一下、提交框获得焦点、改动文件点开、分组标题点开。
   * ⚠️ 不顺手把图表展开：图表默认是收起的，用户只是在提交而已，
   * 每点一下就弹出一大块图会很烦。收起时记下选择，展开时就是它。
   */
  const activateRepo = useCallback((repoId: string) => {
    setGraphRepo(repoId)
  }, [])

  const openDiff = useCallback(
    (repo: GitRepoFrame, path: string, staged: boolean) => {
      /*
        ── 图片 / PDF / Office：交给**平台自己的文件预览**，别自己写 ──

        用户："为什么 git 里面文件有图片，我点击好像不能打开……dsh 自带的文件预览
        是支持的，那你不能复用。因为后面 dsh 官方可能会出现预览更多东西。"

        git 对二进制文件只能说一句"没有可显示的差异"，所以这类文件点下去
        直接把文件本身打开到右栏（平台的 document preview）。判断依据来自
        平台注册表自己的 **binaryExtensions** 声明（见 platform-file.ts），
        官方以后加新预览器这里自动跟上，我们不用改代码。

        ⚠️ 只有**二进制**才走预览：Markdown / HTML / SVG 平台也有专门预览器，
        但它们的源码可读、diff 有内容 —— 那些照旧看 diff。

        平台能力不在（没装预览插件 / 右栏没挂）时 `openPlatformPreview`
        返回 false，落到下面原来的 diff 逻辑 —— 老行为，不会崩。
      */
      const workspacePath = workspacePathOf(repo.repo.id, path)
      if (platformSaysBinary(workspacePath) && openPlatformPreview(sessionId, workspacePath)) {
        activateRepo(repo.repo.id)
        setSelected({ repo: repo.repo.id, path, staged })
        say(t('panel.openedPlatformPreview', { p1: path }))
        return
      }
      activateRepo(repo.repo.id)
      setSelected({ repo: repo.repo.id, path, staged })
      // diff 在内容区：右栏全屏时先退出全屏，否则页签在 DOM 里却看不见。
      leaveFullscreenForContent()
      openDiffTarget({
        sessionId,
        repo: repo.repo.id,
        repoName: repo.repo.name,
        path,
        staged,
      })
      // 注册/改名是同步的，但页签条要等 React 重渲染出来 —— 下一帧再点。
      requestAnimationFrame(() => {
        if (!activateDiffTab()) setTabHint(true)
      })
    },
    [activateRepo, say, sessionId],
  )

  /**
   * 用编辑器插件打开工作区里的源文件（SCM 文件右键菜单的「在编辑器中打开」）。
   *
   * 和 `openDiff` 区分：这里不走 diff 页签，也不交给平台预览，而是让
   * `dsh-ide-files` 在内容区打开编辑器页签。路径由仓库相对路径拼成工作区相对路径。
   * 文件插件缺席时给一句 toast，不能让菜单点了没反应。
   */
  const openEditor = useCallback(
    (repo: GitRepoFrame, path: string, staged: boolean) => {
      activateRepo(repo.repo.id)
      setSelected({ repo: repo.repo.id, path, staged })
      if (!openInEditor(sessionId, repo.repo.id, path)) {
        say(t('panel.editorUnavailable'))
      }
    },
    [activateRepo, say, sessionId],
  )

  // remote 面还没挂上（理论上不会：apply() 先 $mount 再注册面板）。
  if (client === undefined) {
    return (
      <div className="dsh-scm-empty" data-scm-no-remote="">
        <div>{t('panel.remoteReadyReopen')}</div>
      </div>
    )
  }

  return (
    <div className="dsh-scm" data-scm-panel="" ref={panelRef}>
      <ScmStyles />

      {/* ── 视图标题栏 ── */}
      <div className="dsh-scm-toolbar">
        <span className="dsh-scm-title">{t('panel.sourceControl')}</span>
        {/*
          多仓库时在标题栏报一句"一共几个仓库"。dzprint 那种工作区（根仓库 + 6 个
          嵌套代码仓库）一屏放不下，用户需要先知道"下面还有几个"，而不是靠滚。
        */}
        {repos.length > 1 ? (
          <span
            className="dsh-scm-repo-count"
            data-scm-repo-count={repos.length}
            title={
              t('panel.gitRepositories', { p1: String(repos.length) }) +
              (repos.some((entry) => entry.repo.kind === 'root') && (frame?.scan.nested ?? 0) > 0
                ? t('panel.themInsideWorkspace', { p1: String(frame?.scan.nested ?? 0) })
                : '') +
              t('panel.workspace', { p1: frame?.root ?? '' })
            }
          >
            {repos.length} {t('panel.repositories')}
          </span>
        ) : null}
        {busy === undefined ? null : (
          <span title={busy} data-scm-busy={busy}>
            <IconLoadingOutlineRegular size={14} className="dsh-scm-spin" />
          </span>
        )}
      </div>

      {/* ── 扫描中（VSCode 的 "Scanning folder for Git repositories..."） ── */}
      {frame !== undefined && frame.empty && frame.scan !== undefined && frame.scan.visited === 0 ? (
        <div className="dsh-scm-empty" data-scm-scanning="">
          <div>{t('panel.scanningFoldersGit')}</div>
        </div>
      ) : null}

      {/* ── 空状态：没有仓库 ── */}
      {frame !== undefined && frame.empty ? (
        <div className="dsh-scm-empty" data-scm-empty="">
          <div>{t('panel.openFolderHas')}</div>
          <div style={{ color: 'var(--dsw-alias-label-tertiary)' }}>
            {t('panel.canInitializeRepository')}
          </div>
          <div className="dsh-scm-empty-actions">
            <Button
              variant="outline"
              size="sm"
              data-scm-init=""
              onClick={() => setDialog({ kind: 'init', dir: '' })}
            >
              {t('panel.initializeRepository')}
            </Button>
            <Button variant="ghost" size="sm" data-scm-init-sub="" onClick={() => setDialog({ kind: 'init', dir: 'sub' })}>
              {t('panel.initializeSubdirectory')}
            </Button>
            <Button variant="ghost" size="sm" data-scm-output="" onClick={() => setDialog({ kind: 'output' })}>
              {t('panel.showGitOutput')}
            </Button>
          </div>
          {diagnostics === undefined ? null : (
            <div className="dsh-scm-detail">
              {t('panel.diagnostics', {
                p1: diagnostics.version,
                p2: diagnostics.root,
                p3: diagnostics.credentialHelper === '' ? t('panel.notConfigured') : diagnostics.credentialHelper,
              })}
            </div>
          )}
        </div>
      ) : null}

      {streamError === undefined ? null : (
        <div className="dsh-scm-banner is-error" data-scm-stream-error="">
          <IconWarningTriangleOutlineRegular size={14} />
          <span style={{ flex: 1 }}>{t('panel.statusStreamInterrupted')}{streamError}</span>
        </div>
      )}

      {/* 空白会话：页签条还没出现，告诉用户 diff 去哪儿了 */}
      {!tabHint ? null : (
        <div className="dsh-scm-banner is-info dsh-scm-tab-hint" data-scm-tab-hint="">
          <span style={{ flex: 1 }}>
            {t('panel.diffTabOpen')}
          </span>
          <IconAction
            label={t('panel.got')}
            icon={<IconCloseOutlineRegular size={14} />}
            onClick={() => setTabHint(false)}
          />
        </div>
      )}

      {/* ── 每个仓库一块 ── */}
      <div className="dsh-scm-body">
        {repos.map((repo) => (
          <RepoSection
            key={repo.repo.id}
            repo={repo}
            client={client}
            sessionId={sessionId}
            collapsed={collapsed}
            onToggle={(key) => setCollapsed((current) => ({ ...current, [key]: current[key] !== true }))}
            draft={drafts[repo.repo.id] ?? ''}
            onDraft={(value) => setDrafts((current) => ({ ...current, [repo.repo.id]: value }))}
            selected={selected}
            selectedGroup={selectedGroup}
            onSelectGroup={(key) => {
              activateRepo(repo.repo.id)
              setSelectedGroup(key)
            }}
            onActivate={() => activateRepo(repo.repo.id)}
            /*
              `graphRepo === undefined` 时提交图实际画的是**第一个仓库**
              （`GraphPane` 的 `?? repos[0]`），所以这里也要照同一个口径算，
              否则"图表画着 A、强调线在 B"。
            */
            graphActive={
              graphOpen &&
              (graphRepo === undefined ? repos[0]?.repo.id === repo.repo.id : graphRepo === repo.repo.id)
            }
            busy={busy !== undefined}
            failure={failure?.repo === repo.repo.id ? failure.value : undefined}
            disambiguate={duplicatedNames.has(repo.repo.name)}
            onOpenDiff={openDiff}
            onOpenEditor={openEditor}
            onRun={run}
            onDialog={setDialog}
            onRefresh={refresh}
            refreshTick={refreshTick}
            onSay={say}
            aiEnabled={aiEnabled}
            prefs={prefs}
          />
        ))}
      </div>

      {/* ── 失败详情（分类过的，带"去登录"这类可执行的下一步） ── */}
      {failure === undefined ? null : (
        <div className="dsh-scm-banner is-error" data-scm-failure={failure.value.failure ?? 'unknown'}>
          <IconWarningTriangleOutlineRegular size={14} />
          <span style={{ flex: 1 }}>{failureCopy(failure.value).summary}</span>
          {failure.value.auth === undefined ? null : (
            <Button
              variant="outline"
              size="sm"
              data-scm-login=""
              onClick={() =>
                setDialog({
                  kind: 'credential',
                  repo: failure.repo,
                  auth: failure.value.auth!,
                  // 失败横幅这条路径同样要能「登录并重试」：重放的就是刚才那次失败。
                  ...(retryRef.current === undefined ? {} : { retry: retryRef.current }),
                })
              }
            >
              {t('panel.sign')}
            </Button>
          )}
          {/* 身份没配是**唯一**一个用户能当场补齐、而且不补就永远提交不了的失败，
              所以直接给一个按钮，别让用户自己去翻 git 文档。 */}
          {failure.value.failure === 'identity-missing' ? (
            <Button
              variant="outline"
              size="sm"
              data-scm-fix-identity=""
              onClick={() => setDialog({ kind: 'identity', repo: failure.repo })}
            >
              {t('panel.setIdentity')}
            </Button>
          ) : null}
          {/*
            推送被拒（`non-fast-forward`）：用户什么都没做错，但必须**再走一步**
            才能成功 —— 远端有别人推的提交。VSCode 在这里只给一句
            `Try running "Pull" first to integrate your changes.`，剩下靠用户自己
            回状态栏点同步；我们把它做成按钮，因为失败块在滚动区里，仓库行那行
            `↓3 ↑2` 常常不在同一屏（用户原话："本地与远程有 3 个版本落后，
            你就给我提交不了"）。

            「拉取并推送」= VSCode 的 Sync（先拉后推，`git.sync` 内部两步分别记账），
            「拉取」= VSCode 那句提示里让你跑的那条命令（先看清合进来什么，再自己推）。
            **不放强制推送**：VSCode 的 PushRejected 也不放 —— 覆盖远端是另一件事，
            入口在仓库行的 ⋯ 菜单里，而且要过一道"我确认覆盖远端"的确认框。
          */}
          {failure.value.failure === 'non-fast-forward' ? (
            <>
              <Button
                variant="outline"
                size="sm"
                data-scm-failure-sync=""
                disabled={busy !== undefined}
                onClick={() => void run(failure.repo, t('panel.pullPush'), () => client.git.sync(sessionId, failure.repo, false))}
              >
                {t('panel.pullPush2')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                data-scm-failure-pull=""
                disabled={busy !== undefined}
                onClick={() => void run(failure.repo, t('panel.pull'), () => client.git.pull(sessionId, failure.repo, false))}
              >
                {t('panel.pull2')}
              </Button>
            </>
          ) : null}
          {/*
            强制推送被租约挡下（`force-push-stale`）：远端在你上次抓取之后又变了。
            这时候"再强推一次"是错的方向 —— 先抓取，看清远端现在是什么。
          */}
          {failure.value.failure === 'force-push-stale' ? (
            <Button
              variant="outline"
              size="sm"
              data-scm-failure-fetch=""
              disabled={busy !== undefined}
              onClick={() => void run(failure.repo, t('panel.fetch'), () => client.git.fetch(sessionId, failure.repo, '', true))}
            >
              {t('panel.fetch2')}
            </Button>
          ) : null}
          <IconAction
            label={t('panel.collapse')}
            icon={<IconCloseOutlineRegular size={14} />}
            onClick={() => setFailure(undefined)}
          />
          {failure.value.detail === undefined ? null : (
            <div className="dsh-scm-detail" style={{ flexBasis: '100%' }}>
              {failure.value.detail}
            </div>
          )}
          {failureCopy(failure.value).hint === undefined ? null : (
            <div className="dsh-scm-hint" style={{ flexBasis: '100%' }}>
              {failureCopy(failure.value).hint}
            </div>
          )}
        </div>
      )}

      {/*
        ── 「图表」：整个面板**共用**一块提交图 ──

        位置在更改列表**下面**：上面是"还没提交的改动"，下面是"已经提交的历史"。
        两块各自滚自己的；中间那条线可以上下拖（用户："图表展示层可以上下拖动"）。
        没有仓库时整块不渲染 —— 空工作区画不出图。
      */}
      {repos.length === 0 ? null : graphOpen ? (
        <div
          className="dsh-scm-resizer"
          data-scm-graph-resizer=""
          role="separator"
          aria-orientation="horizontal"
          aria-label={t('panel.dragResizeGraph')}
          title={t('panel.dragResizeGraph2')}
          tabIndex={0}
          onPointerDown={onDragStart}
          onPointerMove={onDragMove}
          onPointerUp={onDragEnd}
          onPointerCancel={onDragEnd}
          onDoubleClick={() => setGraphHeight(240)}
          onKeyDown={(event) => {
            // 键盘也能调（上下箭头 16px 一档）——拖动条不该只有鼠标能用。
            if (event.key === 'ArrowUp') setGraphHeight((value) => value + 16)
            else if (event.key === 'ArrowDown') setGraphHeight((value) => Math.max(graphMin, value - 16))
          }}
        />
      ) : null}
      {repos.length === 0 ? null : (
        <div className="dsh-scm-graph-pane" style={graphOpen ? { height: graphHeight } : undefined}>
          <GraphPane
            repos={repos}
            client={client}
            sessionId={sessionId}
            busy={busy !== undefined}
            repoId={graphRepo}
            open={graphOpen}
            onToggle={() => setGraphOpen((value) => !value)}
            refreshTick={refreshTick}
            onRun={run}
            onDialog={setDialog}
            onSay={say}
          />
        </div>
      )}

      <DialogHost dialog={dialog} ctx={dialogContext} />

      {toast === undefined ? null : (
        <Toast
          key={toast.seq}
          text={toast.text}
          {...(toast.tone === undefined ? {} : { tone: toast.tone })}
          onDone={() => setToast(undefined)}
        />
      )}
    </div>
  )
}

/** 一个仓库分区。 */
function RepoSection({
  repo,
  client,
  sessionId,
  collapsed,
  onToggle,
  draft,
  onDraft,
  selected,
  selectedGroup,
  onSelectGroup,
  onActivate,
  graphActive,
  busy,
  failure,
  disambiguate,
  onOpenDiff,
  onOpenEditor,
  onRun,
  onDialog,
  onRefresh,
  refreshTick,
  onSay,
  aiEnabled,
  prefs,
}: {
  repo: GitRepoFrame
  client: ReturnType<typeof gitClient>
  sessionId: string
  collapsed: Record<string, boolean>
  onToggle: (key: string) => void
  draft: string
  onDraft: (value: string) => void
  selected: { repo: string; path: string; staged: boolean } | undefined
  selectedGroup: string | undefined
  onSelectGroup: (key: string | undefined) => void
  /** 用户在上面这块碰了这个仓库 → 提交图切到它（需求：图表与项目联动）。 */
  onActivate: () => void
  /** 提交图当前画的就是这个仓库（画一条左边的强调线，让联动看得见）。 */
  graphActive: boolean
  busy: boolean
  failure: GitCommandOutcome | undefined
  /** 仓库名与别的仓库重名 → 补一段相对路径消歧（VSCode 的 description 规则）。 */
  disambiguate: boolean
  onOpenDiff: (repo: GitRepoFrame, path: string, staged: boolean) => void
  onOpenEditor: (repo: GitRepoFrame, path: string, staged: boolean) => void
  onRun: (repo: string, label: string, task: () => Promise<RemoteResult<GitCommandOutcome>>) => Promise<boolean>
  onDialog: (dialog: Dialog) => void
  /** 仓库行的「刷新」：立刻重读一次工作区状态（不等状态流下一拍）。 */
  onRefresh: () => void
  /** 面板级刷新计数 —— 变化时提交图也跟着重读。 */
  refreshTick: number
  /** 冒一条 toast（提交图里"复制 SHA"用）。 */
  onSay: (text: string, tone?: 'success') => void
  /** AI 生成提交信息按钮是否显示（面板级，一次读好）。 */
  aiEnabled: boolean
  /** 生效配置（面板级读一次）；`undefined` = 还没读到，按最保守的默认处理。 */
  prefs: GitEffectiveConfig | undefined
}): ReactNode {
  const id = repo.repo.id
  const snapshot = repo.frame?.snapshot
  const groups = repo.frame?.groups
  const branch = repo.branch
  const state = repo.state
  /*
   * 危险动作的入口开关。默认全按"关着"：配置还没读到时不该先亮出来 ——
   * 强推会覆盖别人的提交，`--no-verify` 会跳过团队的钩子。
   */
  const allowForcePush = prefs?.allowForcePush === true
  const confirmForcePush = prefs?.confirmForcePush !== false
  const allowNoVerify = prefs?.allowNoVerifyCommit === true
  const confirmEmpty = prefs?.confirmEmptyCommits !== false

  if (repo.error !== undefined) {
    return (
      <div data-scm-repo={id}>
        <div className="dsh-scm-row is-section">
          <span className="dsh-scm-label" style={{ flex: '0 1 auto' }} title={`Git: ${repo.repo.root}`}>
            {repo.repo.name}
          </span>
          {!disambiguate ? null : (
            <span className="dsh-scm-repo-path" data-scm-repo-path={id}>
              {id === '' ? t('panel.workspaceRoot') : `${id}/`}
            </span>
          )}
        </div>
        <div className="dsh-scm-banner is-error">
          <IconWarningTriangleOutlineRegular size={14} />
          <span style={{ flex: 1 }}>{repo.error}</span>
        </div>
        {repo.detail === undefined ? null : <div className="dsh-scm-detail">{repo.detail}</div>}
      </div>
    )
  }

  /**
   * 「登录 / 凭据…」：把凭据框开在这个仓库的远端主机上。
   *
   * 远端从 `git.remotes` 现读（面板的状态帧里没有远端 URL，也不该为它多推一份），
   * 取第一个能解出主机名的 —— `GitRemote.host` / `.protocol` 就是宿主用
   * `parseRemoteUrl` 解好的那两列，凭据框要的正是它们。
   *
   * 失败**不抛**：没远端、地址解不出主机名都是要给用户看的信息（该去「远端仓库…」
   * 里补），不是异常。
   */
  const openCredentials = (): void => {
    if (client === undefined) return
    client.git.remotes(sessionId, id).then(
      (result) => {
        if (!result.ok) {
          onSay(t('panel.failedReadRemotes', { p1: JSON.stringify(result.error) }))
          return
        }
        const remote = result.value.find((item) => (item.host ?? '') !== '')
        if (remote === undefined) {
          onSay(
            result.value.length === 0
              ? t('panel.repositoryHasRemote')
              : t('panel.hostNameCould'),
          )
          return
        }
        onDialog({
          kind: 'credential',
          repo: id,
          auth: {
            kind: remote.protocol === 'ssh' ? 'ssh' : 'https',
            remote: remote.name,
            url: remote.url,
            host: remote.host ?? '',
            // 常驻入口永远按"还没给过凭据"讲：用户是主动来填的，不是被拒了。
            reason: 'required',
            protocol: remote.protocol,
          },
        })
      },
      (cause: unknown) => {
        onSay(t('panel.failedReadRemotes2', { p1: String(cause) }))
      },
    )
  }

  const repoMenu: MenuEntry[] = [
    { id: 'fetch', label: t('panel.fetch3'), icon: <IconDownloadOutlineRegular size={14} /> },
    { id: 'pull', label: t('panel.pull3'), icon: <IconDownloadOutlineRegular size={14} /> },
    /* VSCode 把「拉取（变基）」和「拉取」分成两条命令（`git.pullRebase`）；
       同步也一样（`git.syncRebase`）—— 用变基流的团队不该为了这一次去改配置。 */
    { id: 'pull-rebase', label: t('panel.pullRebase'), icon: <IconDownloadOutlineRegular size={14} /> },
    { id: 'push', label: t('panel.push'), icon: <IconRightUpOutlineRegular size={14} /> },
    /*
     * 强制推送 = VSCode 的 `git.pushForce`（它也是一条独立命令，不跟「推送」混在
     * 一起）。用的是 `--force-with-lease`（配置开着 `useForcePushIfIncludes` 时
     * 还会带 `--force-if-includes`）：远端在你上次抓取之后又变了就拒绝 ——
     * 覆盖别人的提交是**不可逆**的，所以这里必须先过一个带勾选项的确认框。
     *
     * ⚠️ 受 `allowForcePush` 门控（默认 false，与 VSCode 同）。宿主那边还有
     * 第二道同样的门 —— 入口藏起来是体验，拒绝执行才是安全。
     */
    ...(allowForcePush
      ? ([{ id: 'push-force', label: t('panel.pushForce'), icon: <IconRightUpOutlineRegular size={14} /> }] as MenuEntry[])
      : []),
    { id: 'sync', label: t('panel.sync'), icon: <IconRefreshOutlineRegular size={14} /> },
    { id: 'sync-rebase', label: t('panel.syncRebase'), icon: <IconRefreshOutlineRegular size={14} /> },
    { type: 'separator', id: 's1' },
    { id: 'checkout', label: t('panel.checkOut'), icon: <IconBranchOutlineRegular size={14} /> },
    { id: 'history', label: t('panel.checkOutCommit'), icon: <IconClockOutlineRegular size={14} /> },
    { id: 'cherry-pick', label: t('panel.cherryPickCommit'), icon: <IconCopyOutlineRegular size={14} /> },
    { id: 'create-branch', label: t('panel.createBranch'), icon: <IconPlusOutlineRegular size={14} /> },
    { id: 'rename-branch', label: t('panel.renameCurrentBranch'), icon: <IconEditOutlineRegular size={14} /> },
    { id: 'merge', label: t('panel.mergeBranch'), icon: <IconBranchOutlineRegular size={14} /> },
    { id: 'rebase', label: t('panel.rebaseBranch'), icon: <IconBranchOutlineRegular size={14} /> },
    { id: 'delete-branch', label: t('panel.deleteBranch'), icon: <IconTrashOutlineRegular size={14} /> },
    { type: 'separator', id: 's2' },
    { id: 'stash', label: t('panel.stash'), icon: <IconArchiveOutlineRegular size={14} /> },
    { id: 'stash-list', label: t('panel.applyStash'), icon: <IconArchiveOutlineRegular size={14} /> },
    { id: 'tag-create', label: t('panel.createTag'), icon: <IconPinOutlineRegular size={14} /> },
    { id: 'tag-list', label: t('panel.deleteTag'), icon: <IconPinOutlineRegular size={14} /> },
    { type: 'separator', id: 's3' },
    { id: 'remote', label: t('panel.remotes'), icon: <IconGlobeOutlineRegular size={14} /> },
    /*
     * ★ 常驻的认证入口。
     *
     * 在这之前凭据框**只有一条**触发路径：某个网络命令失败、且失败原文被
     * `classifyGitFailure` 认成 `auth-required` / `auth-failed`（失败块里那颗
     * 「登录」）。这条路径两头都会漏：
     *   * git 的原文没被规则覆盖时整条失败掉进 `unknown`，面板只剩一句
     *     "推送失败" —— 连按钮都不出现，用户没有任何地方可点；
     *   * "我知道要填访问令牌"的用户也不该先故意失败一次才能找到入口。
     *
     * VSCode 的账号入口是常驻的（左下角账号菜单随时能 Sign in to GitHub），
     * 失败提示只负责把人引过去。这里补上同一件事。
     */
    { id: 'credential', label: t('panel.signCredentials'), icon: <IconShieldOutlineRegular size={14} /> },
    { id: 'identity', label: t('panel.commitIdentity'), icon: <IconUserOutlineRegular size={14} /> },
    { id: 'output', label: t('panel.showGitOutput2'), icon: <IconEllipsisOutlineRegular size={14} /> },
  ]

  const onRepoMenu = (action: string): void => {
    switch (action) {
      case 'fetch':
        onRun(id, t('panel.fetch4'), () => client!.git.fetch(sessionId, id, '', true))
        break
      case 'pull':
        onRun(id, t('panel.pull4'), () => client!.git.pull(sessionId, id, false))
        break
      case 'pull-rebase':
        onRun(id, t('panel.pullRebase2'), () => client!.git.pull(sessionId, id, true))
        break
      case 'push':
        onRun(id, t('panel.push2'), () => client!.git.push(sessionId, id, false, false, false))
        break
      case 'push-force':
        /*
         * 确认框里的勾选项不是装饰：VSCode 的 `git.confirmForcePush` 默认开着，
         * 文案就是"这可能覆盖别人的改动"。这里连"确认"都要用户主动勾一下 ——
         * 强制推送在插件里没有撤销路径（reflog 是后话，不该指望用户会）。
         * `confirmForcePush = false` 时（用户明确关掉了）直接推。
         */
        if (!confirmForcePush) {
          onRun(id, t('panel.forcePush'), () => client!.git.push(sessionId, id, false, true, false))
          break
        }
        onDialog({
          kind: 'confirm',
          title: t('panel.forcePushCurrent'),
          description:
            t('panel.overwritesRemoteBranch') +
            t('panel.commitsAlreadyPushed'),
          confirmLabel: t('panel.forcePush2'),
          acknowledge: t('panel.iConfirmOverwriting'),
          run: () => onRun(id, t('panel.forcePush3'), () => client!.git.push(sessionId, id, false, true, false)),
        })
        break
      case 'sync':
        onRun(id, t('panel.sync2'), () => client!.git.sync(sessionId, id, false))
        break
      case 'sync-rebase':
        onRun(id, t('panel.syncRebase2'), () => client!.git.sync(sessionId, id, true))
        break
      case 'checkout':
        onDialog({ kind: 'checkout', repo: id })
        break
      case 'history':
        onDialog({ kind: 'history', repo: id, mode: 'checkout' })
        break
      case 'cherry-pick':
        onDialog({ kind: 'history', repo: id, mode: 'cherry-pick' })
        break
      case 'create-branch':
        onDialog({ kind: 'create-branch', repo: id })
        break
      case 'rename-branch':
        onDialog({ kind: 'rename-branch', repo: id, from: branch?.name ?? '' })
        break
      case 'merge':
        onDialog({ kind: 'merge', repo: id })
        break
      case 'rebase':
        onDialog({ kind: 'rebase', repo: id })
        break
      case 'delete-branch':
        onDialog({ kind: 'delete-branch', repo: id })
        break
      case 'stash':
        onDialog({ kind: 'stash-message', repo: id })
        break
      case 'stash-list':
        onDialog({ kind: 'stash', repo: id })
        break
      case 'tag-create':
        onDialog({ kind: 'tag-create', repo: id })
        break
      case 'tag-list':
        onDialog({ kind: 'tags', repo: id })
        break
      case 'remote':
        onDialog({ kind: 'remote-manage', repo: id })
        break
      case 'credential':
        openCredentials()
        break
      case 'identity':
        onDialog({ kind: 'identity', repo: id })
        break
      case 'output':
        onDialog({ kind: 'output' })
        break
      default:
        break
    }
  }

  const total = snapshot?.files.length ?? 0
  const repoKey = `repo:${id}`
  // 仓库行那个 ✓ 按钮：VSCode 里它也是"提交"。跨组件调 CommitBox 里的提交函数很别扭，
  // 用一个自增的 tick 通知它"该提交了"。
  const [commitTick, setCommitTick] = useState(0)
  /** 分组头右键菜单：开在哪个分组、鼠标在哪。 */
  const [groupMenu, setGroupMenu] = useState<{ key: string; x: number; y: number }>()
  const repoOpen = collapsed[repoKey] !== true

  return (
    <div data-scm-repo={id} data-scm-repo-graph-active={graphActive ? 'true' : 'false'}>
      {/*
        仓库行：VSCode 里它在列表最外层，**永远在**（哪怕只有一个仓库），
        点箭头折叠整块 —— 提交框、分组、文件全跟着收起来。
      */}
      <div
        className="dsh-scm-repo-head"
        data-scm-repo-head={id}
        data-scm-repo-collapsed={repoOpen ? 'false' : 'true'}
        role="button"
        tabIndex={0}
        onClick={() => {
          // 联动：点哪个仓库，图表就切到哪个（然后才是折叠/展开这块）
          onActivate()
          onToggle(repoKey)
        }}
        onKeyDown={(event) => {
          // ⚠️ 只有焦点在**这一行自己**身上时才折叠：否则 Tab 到右边那排图标上
          //    按回车/空格，会连带把整块收起来（用户反馈的同一个毛病，键盘版）。
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter') onToggle(repoKey)
        }}
      >
        <span style={{ display: 'inline-flex', flex: 'none' }}>
          {repoOpen ? <IconChevronDownOutlineRegular size={16} /> : <IconChevronRightOutlineRegular size={16} />}
        </span>
        <span className="dsh-scm-label" style={{ flex: '0 1 auto' }} title={`Git: ${repo.repo.root}`}>
          {repo.repo.name}
        </span>
        {/*
          ★ 仓库的"消歧后缀"：**只在重名时才写**，和 VSCode 的
          `scmRepositoryRenderer` 一样（源码注释：description 就是用来
          disambiguate 同名仓库的，名字唯一时不显示路径）。

          dzprint 正好是这个场景：根仓库叫 `dzprint`、它里面那个代码仓库也叫
          `dzprint`。两段一模一样的标题用户没法分辨谁是谁；根仓库标「工作区根」，
          嵌套仓库写它的相对路径 —— 和文件行的「文件名 + 目录」一个路子。
        */}
        {!disambiguate ? null : id === '' ? (
          <span className="dsh-scm-repo-path" data-scm-repo-path="">
            {t('panel.workspaceRoot2')}
          </span>
        ) : (
          <span className="dsh-scm-repo-path" data-scm-repo-path={id} title={t('panel.workspaceRelativePath', { p1: id })}>
            {id}/
          </span>
        )}
        {branch === undefined ? null : (
          <span className="dsh-scm-repo-branch" data-scm-repo-branch={id}>
            {branch.name}
            {branch.detached ? '*' : ''}
            {branch.upstream === undefined
              ? ''
              : ` ${String(branch.behind)}↓ ${String(branch.ahead)}↑`}
          </span>
        )}
        <span style={{ flex: 1 }} />
        {/*
          仓库行的动作（照 VSCode：发布/同步 → 提交 → 刷新 → 更多）。

          ⚠️ 这一层整体 `stopPropagation`：仓库行本身是"点一下折叠整块"的按钮，
          图标按钮漏一个冒泡就会连带折叠（用户："我点击一个项目右边那几个图标，
          这个项目的折叠组件就折叠了"）。图标自己也有 stopPropagation（IconAction /
          MenuTrigger），这里再兜一层 —— 以后往里加按钮不会重犯。
        */}
        <span
          className="dsh-scm-actions is-pinned"
          data-scm-repo-actions={id}
          onClick={(event) => event.stopPropagation()}
        >
          {branch === undefined ? null : branch.upstream === undefined ? (
            <IconAction
              label={t('panel.publishBranch')}
              icon={<IconRightUpOutlineRegular size={16} />}
              disabled={busy}
              testId="data-scm-publish"
              onClick={() => onRun(id, t('panel.publishBranch2'), () => client!.git.push(sessionId, id, true, false, false))}
            />
          ) : (
            <IconAction
              label={t('panel.syncChanges')}
              icon={<IconRefreshOutlineRegular size={16} />}
              disabled={busy}
              testId="data-scm-sync"
              onClick={() => onRun(id, t('panel.syncChanges2'), () => client!.git.sync(sessionId, id, false))}
            />
          )}
          <IconAction
            label={t('panel.commit')}
            icon={<IconCheckOutlineRegular size={16} />}
            disabled={busy}
            testId="data-scm-commit-head"
            onClick={() => setCommitTick((value) => value + 1)}
          />
          <IconAction
            label={t('panel.refresh2')}
            icon={<IconRefreshOutlineRegular size={16} />}
            disabled={busy}
            testId="data-scm-refresh"
            onClick={onRefresh}
          />
          <MenuTrigger
            items={repoMenu}
            onSelect={onRepoMenu}
            label={t('panel.moreActions', { p1: repo.repo.name })}
            testId="data-scm-menu"
          />
        </span>
      </div>

      {!repoOpen ? null : (
      <>
      {/* 未收尾的合并 / 变基：VSCode 会在这里显示"继续/中止" */}
      {state?.busy === true ? (
        <div className="dsh-scm-banner is-warn" data-scm-op-state="">
          <IconWarningTriangleOutlineRegular size={14} />
          <span style={{ flex: 1 }}>
            {state.merging
              ? t('panel.mergingUnresolvedConflicts')
              : state.rebasing
                ? t('panel.rebasingUnresolvedConflicts')
                : state.cherryPicking
                  ? t('panel.cherryPicking')
                  : t('panel.revertingCommit')}
          </span>
          {state.rebasing ? (
            <>
              <Button
                variant="outline"
                size="sm"
                data-scm-rebase-continue=""
                disabled={busy}
                onClick={() => onRun(id, t('panel.continueRebase'), () => client!.git.rebaseContinue(sessionId, id))}
              >
                {t('panel.continue')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                data-scm-rebase-abort=""
                disabled={busy}
                onClick={() => onRun(id, t('panel.abortRebase'), () => client!.git.rebaseAbort(sessionId, id))}
              >
                {t('panel.abort')}
              </Button>
            </>
          ) : null}
          {state.cherryPicking ? (
            <>
              <Button
                variant="outline"
                size="sm"
                data-scm-cherry-continue=""
                disabled={busy}
                onClick={() => onRun(id, t('panel.continueCherryPick'), () => client!.git.cherryPickContinue(sessionId, id))}
              >
                {t('panel.continue2')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                data-scm-cherry-abort=""
                disabled={busy}
                onClick={() => onRun(id, t('panel.abortCherryPick'), () => client!.git.cherryPickAbort(sessionId, id))}
              >
                {t('panel.abortCherryPick2')}
              </Button>
            </>
          ) : null}
          {state.merging ? (
            <Button
              variant="ghost"
              size="sm"
              data-scm-merge-abort=""
              disabled={busy}
              onClick={() => onRun(id, t('panel.abortMerge'), () => client!.git.mergeAbort(sessionId, id))}
            >
              {t('panel.abortMerge2')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* 提交框（每个仓库一个） */}
      <CommitBox
        repo={id}
        draft={draft}
        onDraft={onDraft}
        onActivate={onActivate}
        busy={busy}
        stagedCount={groups?.staged.length ?? 0}
        /*
          `total` = 快照里的**全部**改动（含未跟踪与冲突），提交框的"能不能提交 /
          要不要先问一句"都以它为准：未跟踪文件在 `untrackedChanges = separate`
          下自成一组、`hidden` 下干脆不进分组，用分组数会得出"没有改动"，
          「提交」按钮就会莫名其妙地变灰。
        */
        total={total}
        client={client}
        sessionId={sessionId}
        onRun={onRun}
        onDialog={onDialog}
        branch={branch?.name ?? ''}
        repoFrame={repo}
        commitTick={commitTick}
        aiEnabled={aiEnabled}
        onSay={onSay}
        prefs={prefs}
      />
      {/* 分组 */}
      {GROUPS.map((group) => {
        const files = groups?.[group.key] ?? []
        if (files.length === 0) return null
        const key = `${id}:${group.key}`
        const open = collapsed[key] !== true
        const groupSelected = selectedGroup === key
        return (
          <div key={group.key}>
            {/*
              分组头。VSCode 的三个行为都在这里：
              · 点箭头 → 折叠/展开
              · 点标题 → **选中整组**（选中后批量动作常显，作用在整组上）
              · 右键   → 批量动作菜单
            */}
            <div
              className={`dsh-scm-row is-group${groupSelected ? ' is-selected' : ''}`}
              data-scm-group={`${id}:${group.key}`}
              data-scm-group-selected={groupSelected ? 'true' : 'false'}
              role="button"
              tabIndex={0}
              onClick={() => onSelectGroup(groupSelected ? undefined : key)}
              onContextMenu={(event) => {
                event.preventDefault()
                onSelectGroup(key)
                setGroupMenu({ key, x: event.clientX, y: event.clientY })
              }}
              onKeyDown={(event) => {
                // 同仓库行：焦点在右边的图标上时，回车不该选中整组。
                if (event.target !== event.currentTarget) return
                if (event.key === 'Enter') onSelectGroup(groupSelected ? undefined : key)
              }}
            >
              <span
                style={{ display: 'inline-flex', flex: 'none' }}
                data-scm-group-toggle={key}
                onClick={(event) => {
                  event.stopPropagation()
                  onToggle(key)
                }}
              >
                {open ? <IconChevronDownOutlineRegular size={16} /> : <IconChevronRightOutlineRegular size={16} />}
              </span>
              <span className="dsh-scm-label">
                {group.label} <span className="dsh-scm-count">{files.length}</span>
              </span>
              {/*
                分组右侧 = 文件行那三个按钮的**批量版**（用户要求"也一样是批量的"）：
                打开文件 / 放弃更改 / 暂存更改。已暂存那组的第三个是"取消暂存"，
                未跟踪那组的第二个是"删除文件"（放弃未跟踪 = 删掉它）。
              */}
              <span
                className={`dsh-scm-actions${groupSelected ? ' is-pinned' : ''}`}
                data-scm-group-actions={key}
                onClick={(event) => event.stopPropagation()}
              >
                <IconAction
                  label={files.length > 1 ? t('panel.openFirstFile') : t('panel.openFile')}
                  icon={<IconCompareSplitOutlineRegular size={16} />}
                  disabled={busy}
                  testId="data-scm-group-open"
                  onClick={() => {
                    const first = files[0]
                    if (first !== undefined) onOpenDiff(repo, first.path, group.key === 'staged')
                  }}
                />
                {group.key === 'conflicted' ? null : group.key === 'staged' ? (
                  <IconAction
                    label={t('panel.discardAllChanges')}
                    danger
                    icon={<DiscardIcon size={16} />}
                    disabled={busy}
                    testId="data-scm-group-discard"
                    onClick={() => {
                      const paths = files.map((file) => file.path)
                      onDialog({
                        kind: 'confirm',
                        title: t('panel.discardAllChanges2', { p1: String(files.length) }),
                        description: t('panel.theseChangesStaged'),
                        confirmLabel: t('panel.discardAllFiles', { p1: String(files.length) }),
                        acknowledge: t('panel.iConfirmDiscarding'),
                        // ⚠️ 「含暂存」的放弃必须分三类跑：未跟踪只能删，
                        //    已暂存的新增要先取消暂存再删，其余才是"取消暂存 + 还原"。
                        //    一锅端调 `discard` 会被宿主拒（见 ./discard.ts 的头注释）。
                        run: () => void discardFiles(client!, sessionId, id, files, onRun),
                      })
                    }}
                  />
                ) : (
                  <IconAction
                    label={t('panel.discardAllChanges4')}
                    danger
                    icon={<DiscardIcon size={16} />}
                    disabled={busy}
                    testId="data-scm-group-discard"
                    onClick={() => {
                      const paths = files.map((file) => file.path)
                      const untracked = group.key === 'untracked'
                      onDialog({
                        kind: 'confirm',
                        title: untracked
                          ? t('panel.deleteTheseUntracked', { p1: String(files.length) })
                          : t('panel.discardAllChanges5', { p1: String(files.length) }),
                        description: untracked
                          ? t('panel.theseFilesWere')
                          : t('panel.cannotUndoneIf'),
                        confirmLabel: untracked
                          ? t('panel.deleteAllFiles', { p1: String(files.length) })
                          : t('panel.discardAllFiles2', { p1: String(files.length) }),
                        acknowledge: untracked ? t('panel.iConfirmDeleting') : t('panel.iConfirmDiscarding2'),
                        // mixed 模式下未跟踪文件混在本组里；同样必须三类分开跑。
                        run: () => void discardFiles(client!, sessionId, id, files, onRun),
                      })
                    }}
                  />
                )}
                {group.key === 'staged' ? (
                  <IconAction
                    label={t('panel.unstageAllChanges2')}
                    icon={<IconChevronLeftOutlineRegular size={16} />}
                    disabled={busy}
                    testId="data-scm-group-stage"
                    onClick={() =>
                      onRun(id, t('panel.unstageAllChanges3'), () =>
                        client!.git.unstage(sessionId, id, files.map((file) => file.path)),
                      )
                    }
                  />
                ) : (
                  <IconAction
                    label={group.key === 'conflicted' ? t('panel.stageAllChanges') : t('panel.stageAllChanges2')}
                    icon={
                      group.key === 'conflicted' ? (
                        <IconCheckOutlineRegular size={16} />
                      ) : (
                        <IconPlusOutlineRegular size={16} />
                      )
                    }
                    disabled={busy}
                    testId="data-scm-group-stage"
                    onClick={() =>
                      onRun(id, group.key === 'conflicted' ? t('panel.stageAllMerge') : t('panel.stageAllChanges3'), () =>
                        client!.git.stage(sessionId, id, files.map((file) => file.path)),
                      )
                    }
                  />
                )}
              </span>
              <ContextMenu
                open={groupMenu?.key === key}
                x={groupMenu?.x ?? 0}
                y={groupMenu?.y ?? 0}
                items={groupMenuItems(group.key, files, busy)}
                onSelect={(action) => runGroupAction(action, group.key, files, id, client!, sessionId, onRun, onDialog, onOpenDiff, repo)}
                onClose={() => setGroupMenu(undefined)}
              />
            </div>
            {!open
              ? null
              : files.map((file) => (
                  <FileRow
                    key={`${group.key}:${file.path}`}
                    repo={id}
                    file={file}
                    group={group.key}
                    staged={group.key === 'staged'}
                    selected={
                      groupSelected ||
                      (selected?.repo === id &&
                        selected.path === file.path &&
                        selected.staged === (group.key === 'staged'))
                    }
                    busy={busy}
                    client={client}
                    sessionId={sessionId}
                    onOpenDiff={onOpenDiff}
                    onOpenEditor={onOpenEditor}
                    onRun={onRun}
                    onDialog={onDialog}
                    frame={repo}
                  />
                ))}
          </div>
        )
      })}

      {/* 冲突提示：冲突文件不能提交，先让用户知道去哪解决 */}
      {(groups?.conflicted.length ?? 0) > 0 ? (
        <div className="dsh-scm-banner is-warn" data-scm-conflict="">
          <IconWarningTriangleOutlineRegular size={14} />
          <span style={{ flex: 1 }}>
            {t('panel.there')} {String(groups?.conflicted.length ?? 0)} {t('panel.filesConflictResolve')}
          </span>
        </div>
      ) : null}

      {/* 提交框 + 分组都在仓库行下面；仓库折叠时整块不渲染 */}
      </>
      )}
    </div>
  )
}

/** 文件行。 */
function FileRow({
  repo,
  file,
  group,
  staged,
  selected,
  busy,
  client,
  sessionId,
  onOpenDiff,
  onOpenEditor,
  onRun,
  onDialog,
  frame,
}: {
  repo: string
  file: GitFileStatus
  group: string
  staged: boolean
  selected: boolean
  busy: boolean
  client: ReturnType<typeof gitClient>
  sessionId: string
  onOpenDiff: (repo: GitRepoFrame, path: string, staged: boolean) => void
  onOpenEditor: (repo: GitRepoFrame, path: string, staged: boolean) => void
  onRun: (repo: string, label: string, task: () => Promise<RemoteResult<GitCommandOutcome>>) => Promise<boolean>
  onDialog: (dialog: Dialog) => void
  frame: GitRepoFrame
}): ReactNode {
  const { dir, name } = splitPath(file.path)
  /** 右键菜单的位置；`undefined` = 没开。 */
  const [menuAt, setMenuAt] = useState<{ x: number; y: number }>()

  /**
   * 右键菜单条目。VSCode 里"悬停出现行内按钮 + 右键出完整菜单"是两套：
   * 行内固定三个（打开文件 / 放弃更改 / 暂存更改），右键给全部动作。
   */
  const contextItems: MenuEntry[] = [
    { id: 'open', label: t('panel.openFile2'), icon: <IconCompareSplitOutlineRegular size={14} /> },
    {
      id: 'editor',
      label: t('panel.openInEditor'),
      disabled: file.code === 'D',
      icon: <EditorIcon size={14} />,
    },
    ...(file.conflicted
      ? ([{ id: 'stage-conflict', label: t('panel.stageChangesMark'), icon: <IconCheckOutlineRegular size={14} /> }] as MenuEntry[])
      : staged
        ? ([{ id: 'unstage', label: t('panel.unstageChanges'), icon: <IconChevronLeftOutlineRegular size={14} /> }] as MenuEntry[])
        : ([{ id: 'stage', label: t('panel.stageChanges'), icon: <IconPlusOutlineRegular size={14} /> }] as MenuEntry[])),
    { type: 'separator', id: 's1' },
    ...(file.conflicted
      ? []
      : ([
          {
            id: staged ? 'discard-staged' : file.untracked ? 'delete' : 'discard',
            label: t('panel.discardChanges'),
            danger: true,
            icon: <DiscardIcon size={14} />,
          },
        ] as MenuEntry[])),
    ...(file.untracked
      ? ([{ id: 'ignore', label: t('panel.addGitignore'), icon: <IconEditOutlineRegular size={14} /> }] as MenuEntry[])
      : []),
  ]

  const onMenu = (action: string): void => {
    switch (action) {
      case 'open':
        onOpenDiff(frame, file.path, staged)
        break
      case 'editor':
        onOpenEditor(frame, file.path, staged)
        break
      case 'stage':
        onRun(repo, t('panel.stageChanges2'), () => client!.git.stage(sessionId, repo, [file.path]))
        break
      case 'stage-conflict':
        // VSCode 也会先问一句：暂存冲突文件 = 宣布冲突已解决，很容易误点。
        onDialog({
          kind: 'confirm',
          title: t('panel.stageEvenThough', { p1: file.path }),
          description: t('panel.stagingTellsGit'),
          confirmLabel: t('panel.stage'),
          run: () => onRun(repo, t('panel.stageChanges3'), () => client!.git.stage(sessionId, repo, [file.path])),
        })
        break
      case 'unstage':
        onRun(repo, t('panel.unstageChanges2'), () => client!.git.unstage(sessionId, repo, [file.path]))
        break
      case 'ignore':
        onDialog({ kind: 'gitignore', repo, paths: [file.path] })
        break
      case 'delete':
        // 未跟踪文件的"放弃更改"就是把它删掉（git 里没有别的办法还原它）——
        // 按钮文案统一叫"放弃更改"（用户要求），后果在对话框里说清楚。
        onDialog({
          kind: 'confirm',
          title: t('panel.discardChanges2', { p1: file.path }),
          description: t('panel.fileWasNever'),
          confirmLabel: t('panel.discardChanges3'),
          acknowledge: t('panel.iConfirmDiscarding3'),
          run: () => onRun(repo, t('panel.discardChanges4'), () => client!.git.deleteUntracked(sessionId, repo, [file.path])),
        })
        break
      case 'discard-staged':
        // 已暂存的改动：`git restore --` 只还原工作区，索引里那份还在 ——
        // 所以先取消暂存再还原，语义上才是"这个改动我不要了"。
        //
        // ⚠️ 但"新增到索引"的文件（`X = A`）取消暂存之后就变成**未跟踪**了，
        //    这时 `restore --` 会被端点拒（未跟踪的路径不能 restore），
        //    只能按"放弃未跟踪"的语义删掉它 —— VSCode 也是这么做的。
        onDialog({
          kind: 'confirm',
          title: t('panel.discardChanges5', { p1: file.path }),
          description:
            file.index === 'A'
              ? t('panel.fileNewlyAdded')
              : t('panel.fileSChanges'),
          confirmLabel: t('panel.discardChanges6'),
          acknowledge: t('panel.iConfirmDiscarding4'),
          run: () => {
            const added = file.index === 'A'
            void onRun(repo, t('panel.unstageChanges3'), () =>
              client!.git.unstage(sessionId, repo, [file.path]),
            ).then((ok) => {
              if (!ok) return
              void onRun(
                repo,
                t('panel.discardChanges7'),
                () =>
                  added
                    ? client!.git.deleteUntracked(sessionId, repo, [file.path])
                    : client!.git.discard(sessionId, repo, [file.path]),
              )
            })
          },
        })
        break
      case 'discard':
        onDialog({
          kind: 'confirm',
          title: t('panel.discardChanges8', { p1: file.path }),
          description: t('panel.cannotUndoneWorking'),
          confirmLabel: t('panel.discardFile'),
          acknowledge: t('panel.iConfirmDiscarding5'),
          run: () => onRun(repo, t('panel.discardChanges9'), () => client!.git.discard(sessionId, repo, [file.path])),
        })
        break
      default:
        break
    }
  }

  return (
    <div
      className={`dsh-scm-row${selected ? ' is-selected' : ''}`}
      data-scm-file={`${repo}:${file.path}`}
      data-scm-file-group={group}
      role="button"
      tabIndex={0}
      onClick={() => onOpenDiff(frame, file.path, staged)}
      onContextMenu={(event) => {
        event.preventDefault()
        setMenuAt({ x: event.clientX, y: event.clientY })
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter') onOpenDiff(frame, file.path, staged)
      }}
    >
      {/*
        行的排布照 VSCode 的 `ResourceLabel`：图标 → 文件名 → 目录（淡、11px）→
        状态字母。目录为空（根目录下的文件）时不占位。
      */}
      <span className="dsh-scm-file-icon">
        <FileTypeIcon path={file.path} size={14} />
      </span>
      <span className="dsh-scm-name">{name}</span>
      <span className="dsh-scm-dir" title={file.path}>
        {dir === '' ? '' : dir.replace(/\/$/, '')}
        {file.origPath === undefined ? '' : ` ← ${file.origPath}`}
      </span>
      <span className="dsh-scm-code" style={{ color: codeColor(file) }} title={rowTitle(file)}>
        {badgeOf(file)}
      </span>
      {/*
        悬停出现三个按钮（用户指定：打开文件 / 放弃更改 / 暂存更改）。
        已暂存那组的第三个按钮是"取消暂存"；未跟踪的文件第二个是"删除文件"
        （git 里放弃未跟踪文件就是删掉它）—— 和 VSCode 的语义一致。
      */}
      <span className="dsh-scm-actions" data-scm-file-actions="" onClick={(event) => event.stopPropagation()}>
        <IconAction
          label={t('panel.openFile3')}
          icon={<IconCompareSplitOutlineRegular size={16} />}
          testId="data-scm-file-open"
          onClick={() => onOpenDiff(frame, file.path, staged)}
        />
        {file.conflicted ? null : staged ? (
          <IconAction
            label={t('panel.discardChanges10')}
            danger
            icon={<DiscardIcon size={16} />}
            disabled={busy}
            testId="data-scm-file-discard"
            onClick={() => onMenu('discard-staged')}
          />
        ) : (
          <IconAction
            label={t('panel.discardChanges11')}
            danger
            icon={<DiscardIcon size={16} />}
            disabled={busy}
            testId="data-scm-file-discard"
            onClick={() => onMenu(file.untracked ? 'delete' : 'discard')}
          />
        )}
        {file.conflicted ? (
          <IconAction
            label={t('panel.stageChangesMark2')}
            icon={<IconCheckOutlineRegular size={16} />}
            disabled={busy}
            testId="data-scm-file-stage"
            onClick={() => onMenu('stage-conflict')}
          />
        ) : staged ? (
          <IconAction
            label={t('panel.unstageChanges4')}
            icon={<IconChevronLeftOutlineRegular size={16} />}
            disabled={busy}
            testId="data-scm-file-stage"
            onClick={() => onRun(repo, t('panel.unstageChanges5'), () => client!.git.unstage(sessionId, repo, [file.path]))}
          />
        ) : (
          <IconAction
            label={t('panel.stageChanges4')}
            icon={<IconPlusOutlineRegular size={16} />}
            disabled={busy}
            testId="data-scm-file-stage"
            onClick={() => onRun(repo, t('panel.stageChanges5'), () => client!.git.stage(sessionId, repo, [file.path]))}
          />
        )}
      </span>
      <ContextMenu
        open={menuAt !== undefined}
        x={menuAt?.x ?? 0}
        y={menuAt?.y ?? 0}
        items={contextItems}
        onSelect={onMenu}
        onClose={() => setMenuAt(undefined)}
      />
    </div>
  )
}

/** 提交框。 */
function CommitBox({
  repo,
  draft,
  onDraft,
  onActivate,
  busy,
  stagedCount,
  total,
  client,
  sessionId,
  onRun,
  onDialog,
  branch,
  repoFrame,
  commitTick,
  aiEnabled,
  onSay,
  prefs,
}: {
  repo: string
  draft: string
  onDraft: (value: string) => void
  /** 光标进了这个仓库的提交框 → 提交图切到这个仓库（用户点名的联动入口）。 */
  onActivate: () => void
  busy: boolean
  stagedCount: number
  total: number
  client: ReturnType<typeof gitClient>
  sessionId: string
  onRun: (repo: string, label: string, task: () => Promise<RemoteResult<GitCommandOutcome>>) => Promise<boolean>
  onDialog: (dialog: Dialog) => void
  branch: string
  repoFrame: GitRepoFrame
  /** 仓库行那个 ✓ 按钮按一次自增一次 —— 变化就提交。 */
  commitTick: number
  /** AI 写提交信息可用（设置里开着 + 宿主挂了模型服务）。 */
  aiEnabled: boolean
  /** 面板级提示条（生成成功/失败都走它）。 */
  onSay: (text: string, tone?: 'success') => void
  /** 生效配置（面板级读一次）：决定「跳过钩子」给不给入口、「允许空」要不要问一句。 */
  prefs: GitEffectiveConfig | undefined
}): ReactNode {
  const [menuOpen, setMenuOpen] = useState(false)
  /*
   * 危险动作的入口开关，默认全按"关着"处理（配置还没读到时不该先亮出来）——
   * 和 RepoSection 里那份同一个口径。
   */
  const allowNoVerify = prefs?.allowNoVerifyCommit === true
  const confirmEmpty = prefs?.confirmEmptyCommits !== false
  /** 正在生成提交信息（模型调用要几秒，期间按钮转圈并禁用）。 */
  const [aiBusy, setAiBusy] = useState(false)
  /** 生成请求的取消句柄：组件卸载 / 关掉页签时把还在跑的模型调用掐掉。 */
  const aiAbort = useRef<AbortController | undefined>(undefined)

  useEffect(() => {
    return () => {
      aiAbort.current?.abort()
    }
  }, [])

  /**
   * 提交（可选 --amend / 全部暂存 / 规范件）。
   *
   * ⚠️ 只有**成功**才清空输入框。失败（比如"git 还不知道你是谁"）时清空的话，
   * 用户填的消息就没了 —— 修完身份回来还得重打一遍。VSCode 也是成功才清。
   * @param amend - 改写 HEAD。
   * @param all - 先 `git add -A` 再提交。
   * @param flags - `--signoff` / `--no-verify` / `--allow-empty`。
   */
  const commit = (amend: boolean, all: boolean, flags: GitCommitFlags = {}): void => {
    if (draft.trim() === '') return
    void onRun(repo, amend ? t('panel.commitAmend') : t('panel.commit2'), () =>
      client!.git.commit(sessionId, repo, draft, amend, all, flags),
    ).then((ok) => {
      if (ok) onDraft('')
    })
  }

  /**
   * 点「提交」。
   *
   * ★ 默认 `all = true`：**主按钮、⌘/Ctrl+Enter、仓库行 ✓ 都把当前所有改动先
   * `git add -A` 再提交**（修改、已暂存、未跟踪全带上）。用户原话："我点击提交要把
   * 当前的都 add了（包括修改，未提交过文件，还有未加入git未提交的那边）。"
   * 之前的默认是"只提交暂存区"：暂存区半满时点提交只带走暂存的那几个，用户以为
   * 漏了文件，其实是没暂存 —— 这跟 VSCode/IDEA 里"点提交就提交我看到的所有改动"
   * 的手感差得远。菜单里仍保留「只提交已暂存文件」，那是给"我特意只暂存了一部分"
   * 的人用的显式选择，不再是默认。
   *
   * 仍保留 VSCode 的 smart commit 确认框，但它现在只服务**显式 staged 路径**：
   * 走「只提交已暂存文件」而暂存区是空的、工作区却有改动时，先问一句
   * 「没有可提交的暂存更改。是否要暂存所有更改并直接提交?」—— 不问的话用户会以为
   * "点了提交但什么都没发生"。
   *
   * ⚠️ 判断用的是 `total`（快照里的全部改动）而不是分组数：未跟踪文件在
   * `git.untrackedChanges = hidden` 下不进任何分组，用分组数会得出"没有改动"。
   * @param amend - 改写 HEAD。
   * @param all - 先 `git add -A`（默认入口都传 true）。
   * @param flags - 规范件；「允许空」在 `confirmEmptyCommits` 开着时会多问一句。
   */
  const submit = (amend: boolean, all: boolean, flags: GitCommitFlags = {}): void => {
    /*
     * 「允许空提交」是用户显式选的，但 `confirmEmptyCommits`（VSCode 默认 true）
     * 问的是另一件事："一个改动都没有，你真的要建个空提交吗"。
     * 只有**完全没改动**时才问 —— 有改动时 `--allow-empty` 本来就是个无操作。
     */
    if (flags.allowEmpty === true && confirmEmpty && total === 0) {
      onDialog({
        kind: 'confirm',
        title: t('panel.thereChangesCreate'),
        description: t('panel.emptyCommitCarries'),
        confirmLabel: t('panel.createEmptyCommit'),
        run: () => commit(amend, all, flags),
      })
      return
    }
    if (stagedCount === 0 && total > 0 && !all && !amend) {
      onDialog({
        kind: 'confirm',
        title: t('panel.thereStagedChanges'),
        description: t('panel.stageAllChanges4'),
        confirmLabel: t('panel.yesCommitEverything'),
        // 规范件要跟着走：用户选了「提交（署名）」再被问这一句，
        // 答"是"之后当然还是署名提交。
        run: () => commit(false, true, flags),
      })
      return
    }
    commit(amend, all, flags)
  }

  /** 提交后接推送/同步（VSCode 的 Commit & Push / Commit & Sync）。 */
  const commitThen = (
    mode: 'push' | 'sync',
    amend: boolean,
    all: boolean,
    flags: GitCommitFlags = {},
  ): void => {
    if (draft.trim() === '') return
    const message = draft
    void onRun(repo, mode === 'push' ? t('panel.commitPush') : t('panel.commitSync'), async () => {
      const committed = await client!.git.commit(sessionId, repo, message, amend, all, flags)
      if (!committed.ok || !committed.value.ok) return committed
      return mode === 'push'
        ? client!.git.push(sessionId, repo, false, false, false)
        : client!.git.sync(sessionId, repo, false)
    }).then((ok) => {
      if (ok) onDraft('')
    })
  }

  // 没改动就没得提交（`total` = 快照里的全部改动，含未跟踪）。
  const disabled = draft.trim() === '' || total === 0

  /**
   * 让 AI 写一条提交信息，写进输入框（**不直接提交**）。
   *
   * 两个刻意的行为：
   * - **不覆盖用户已经写的内容时也要能重生成**：生成结果直接替换输入框。
   *   用户写了一半再点生成，是"我想让 AI 重写"，不是"帮我补全"。
   * - **不自动提交**：提交是不可逆动作，生成结果必须过一遍人的眼睛。
   *   这也是 VSCode 的 `github.copilot.chat.scm.generateCommitMessage` 的行为。
   */
  const generate = (): void => {
    if (aiBusy || client === undefined) return
    setAiBusy(true)
    const controller = new AbortController()
    aiAbort.current = controller
    void client.git
      .generateCommitMessage(
        sessionId,
        repo,
        /*
          ★ 第十轮起主按钮/默认提交都会先 `git add -A`，所以"马上要提交的东西"是
          **全部改动**（修改 + 已暂存 + 未跟踪），不是暂存区。这里必须传 `staged:false`
          让模型看全量；否则暂存区半满时生成的提交信息会漏掉即将提交的那些文件。
          （「只提交已暂存文件」是菜单里的显式选择，那条路暂时没有单独的"按暂存区生成"
          入口 —— 真需要时再补一个开关，不要把默认语义又搞混。）
        */
        { hint: '', staged: false },
        controller.signal,
      )
      .then(
        (response) => {
          // 两层 ok：外层是传输（RemoteResult），内层是业务（模型/路由）。
          if (!response.ok) {
            onSay(t('panel.failedGenerateCommit', { p1: JSON.stringify(response.error) }))
            return
          }
          const result = response.value
          if (!result.ok) {
            onSay(`${result.summary}${result.detail === undefined ? '' : `：${result.detail}`}`)
            return
          }
          if (result.message !== undefined) onDraft(result.message)
          // 两种"不完整"要分开说：补丁没带全（改动太多）vs 模型自己写到一半断了。
          // ★ 两句都要点明"这不影响提交" —— 用户的原话是「不是全部生成提交吗」：
          //   这颗图标只管**写这条信息**，提交永远带走全部暂存的改动，和预算无关。
          const notes: string[] = []
          if (result.truncated === true) {
            notes.push(t('panel.thereManyChanges'))
          }
          if (result.partialOutput === true) {
            notes.push(t('panel.modelHitIts'))
          }
          onSay(
            notes.length === 0 ? t('panel.commitMessageGenerated') : t('panel.commitMessageGenerated2', { p1: notes.join('；') }),
            'success',
          )
        },
        (error: unknown) => onSay(t('panel.commitMessageGeneration', { p1: String(error) })),
      )
      .finally(() => {
        setAiBusy(false)
      })
  }

  // 仓库行那个 ✓ 按钮：tick 变化就提交一次（首次挂载不算）。
  const firstTick = useRef(true)
  useEffect(() => {
    if (firstTick.current) {
      firstTick.current = false
      return
    }
    submit(false, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commitTick])

  return (
    <div className="dsh-scm-commit" data-scm-commit={repo}>
      {/*
        ★ 输入框 + 内嵌的 AI 图标（用户："放一个图标到输入里面"）。
        图标只在设置里开着、宿主挂了模型服务、**并且确实有改动**时出现
        （`aiEnabled` 来自 `git/commitMessageSettings`；没改动时不显示 ——
        没有 diff 可看，模型只能编）。外层 `is-ai` 给输入框让出右边距。
      */}
      <div className={aiEnabled && total > 0 ? 'dsh-scm-message is-ai' : 'dsh-scm-message'}>
      <textarea
        className="dsh-scm-textarea"
        data-scm-message={repo}
        placeholder={commitPlaceholder(branch)}
        value={draft}
        /*
          ★ 联动入口（用户："我选择上面项目比如输入框你要切换图表"）：
          光标一进这个仓库的提交框，右边的提交图就切到这个仓库。
          `onFocus` 管键盘 Tab 进来，`onClick` 管鼠标点进来（点已经在里面的
          输入框不会再触发 focus）。
        */
        onFocus={onActivate}
        onClick={onActivate}
        onChange={(event) => onDraft(event.target.value)}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            // 与主按钮同语义：先把当前所有改动写进索引，再提交。
            submit(false, true)
          }
        }}
      />
      {aiEnabled && total > 0 ? (
        <button
          type="button"
          className="dsh-scm-ai"
          data-scm-ai-btn=""
          title={aiBusy ? t('panel.generatingCommitMessage') : t('panel.letAiWrite')}
          aria-label={t('panel.aiCommitMessage')}
          disabled={busy || aiBusy}
          onClick={generate}
        >
          {aiBusy ? <Spinner size={12} /> : <IconSparkleRegular size={13} />}
        </button>
      ) : null}
      </div>
      {/*
        提交按钮：VSCode 是**整行宽**的 split button（左边提交、右边一个窄箭头开变体菜单），
        底色是 button.background（light+ #005FB8 / dark+ #0078D4）。
        用原生 button + 自己的类，而不是平台的 Button —— 平台的 primary 走的是
        `--dsw-alias-button-primary-fill`（主题里是近黑色 #0f1115），和 VSCode 不是一回事。
      */}
      <div className="dsh-scm-commit-split">
        <button
          type="button"
          className="is-main"
          data-scm-commit-btn=""
          disabled={busy || disabled}
          title={t('panel.commitAllHint')}
          onClick={() => submit(false, true)}
        >
          <IconCheckOutlineRegular size={14} />
          {/*
            文案固定「提交」，不再显示"提交 N 个文件" —— 那个 N 是**暂存区**的文件数，
            而按钮现在会提交全部改动（含未跟踪），写个更小的数字会误导。
            会暂存全部这件事放在 title 里说清。
          */}
          <span>{t('panel.commit3')}</span>
        </button>
        <Menu
          open={menuOpen}
          anchor={
            <button
              type="button"
              className={disabled ? 'is-chevron is-dim' : 'is-chevron'}
              aria-label={t('panel.commitOptions')}
              data-scm-commit-menu=""
              disabled={busy}
              onClick={() => setMenuOpen((value) => !value)}
            >
              <IconChevronDownOutlineRegular size={14} />
            </button>
          }
          items={[
            /*
              ★ 两条提交路：默认那条（`commit`）和主按钮一样先把全部改动 `add -A`；
              `commit-staged` 才是"只提交我暂存的那部分"。`commit-all` 这个单独的
              菜单项已经删掉 —— 它现在和默认提交完全一样，留着只会让人以为有区别。
            */
            { id: 'commit', label: t('panel.commit4') },
            { id: 'commit-staged', label: t('panel.commitStagedFiles') },
            { id: 'amend', label: t('panel.commitAmend2') },
            { type: 'separator', id: 's1' },
            /*
             * 团队规范件（VSCode 的 `git.commitSigned` / `git.commitNoVerify` /
             * `git.commitEmpty` 这一簇）。两个受配置门控，理由和 VSCode 一样：
             * 「跳过钩子」跳过的是团队的 pre-commit / commit-msg（格式化、lint、
             * 提交信息校验都挂在那儿），默认不该出现在菜单里。
             */
            { id: 'commit-signoff', label: t('panel.commitSignOff') },
            ...(allowNoVerify
              ? ([{ id: 'commit-no-verify', label: t('panel.commitSkipHooks') }] as MenuEntry[])
              : []),
            { id: 'commit-empty', label: t('panel.commitAllowEmpty') },
            { type: 'separator', id: 's1b' },
            { id: 'commit-push', label: t('panel.commitPush2') },
            { id: 'commit-sync', label: t('panel.commitSync2') },
            { type: 'separator', id: 's2' },
            { id: 'undo', label: t('panel.undoLastCommit'), danger: true },
          ]}
          onSelect={(id) => {
            setMenuOpen(false)
            if (id === 'commit') submit(false, true)
            else if (id === 'commit-staged') submit(false, false)
            else if (id === 'amend') submit(true, false)
            else if (id === 'commit-signoff') submit(false, true, { signoff: true })
            else if (id === 'commit-no-verify') submit(false, true, { noVerify: true })
            else if (id === 'commit-empty') submit(false, true, { allowEmpty: true })
            else if (id === 'commit-push') commitThen('push', false, true)
            else if (id === 'commit-sync') commitThen('sync', false, true)
            else if (id === 'undo') {
              onDialog({
                kind: 'confirm',
                title: t('panel.undoLastCommit2'),
                description: t('panel.movesHeadBack'),
                confirmLabel: t('panel.undo'),
                acknowledge: t('panel.iConfirmUndoing'),
                run: () => onRun(repo, t('panel.undoLastCommit3'), () => client!.git.undoLastCommit(sessionId, repo)),
              })
            }
          }}
          onClose={() => setMenuOpen(false)}
          portal
          compact
        />
      </div>
    </div>
  )
}

/**
 * 提交框的 placeholder。
 *
 * VSCode 的原文是 `Message ({0} to commit on "{1}")`，zh-hans 是
 * `消息({0} 在"{1}"提交)`：`{0}` 是 `scm.acceptInput` 的快捷键标签，`{1}` 是分支名。
 * 分离头指针（detached HEAD）时没有分支名，VSCode 会省略后半句。
 */
function commitPlaceholder(branch: string): string {
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
  const key = isMac ? '⌘Enter' : 'Ctrl+Enter'
  return branch === '' || branch === '(detached)'
    ? t('panel.messageEnterCommits', { p1: key })
    : t('panel.messageCommits', { p1: key, p2: branch })
}

/** 一个带「⋯」图标的菜单触发器（菜单需要一个 anchor 元素）。 */
/**
 * 执行一次「放弃全部更改」—— 三类文件分别调对应端点。
 *
 * 分组行内联按钮、右键 `discard-all`、以及文件级的多选都走这一条 —— 这样"怎么分"
 * 只有一份实现（`./discard.ts` 的 `planDiscard`），不会再出现"右键修好了、行内
 * 按钮还是老样子"的回归（用户报的第二个 bug 就是这么来的）。
 * @param client - remote 客户端。
 * @param sessionId - 会话 id。
 * @param repo - 仓库相对路径。
 * @param files - 这次要放弃的文件。
 * @param onRun - 跑一条 git 命令并报告状态。
 * @returns 三类是否全部成功。
 */
async function discardFiles(
  client: NonNullable<ReturnType<typeof gitClient>>,
  sessionId: string,
  repo: string,
  files: readonly GitFileStatus[],
  onRun: (repo: string, label: string, task: () => Promise<RemoteResult<GitCommandOutcome>>) => Promise<boolean>,
): Promise<boolean> {
  const plan = planDiscard(files)
  return applyDiscardPlan(plan, {
    unstage: (paths) =>
      onRun(repo, t('panel.unstageAllChanges5'), () => client.git.unstage(sessionId, repo, [...paths])),
    restore: (paths) =>
      onRun(repo, t('panel.discardAllChanges8'), () => client.git.discard(sessionId, repo, [...paths])),
    remove: (paths) =>
      onRun(repo, t('panel.discardChanges12'), () => client.git.deleteUntracked(sessionId, repo, [...paths])),
  })
}

/**
 * 跑一条分组批量动作（右键菜单选中之后调）。
 *
 * 危险动作（放弃 / 删除）一律先过 `ConfirmDialog`：VSCode 也是先问一句，
 * 而且未跟踪那一组要勾"我确认"复选框。
 * @param action - 菜单条目 id。
 * @param groupKey - 分组 key。
 * @param files - 该组文件。
 * @param repo - 仓库相对路径。
 * @param client - remote 客户端。
 * @param sessionId - 会话 id。
 * @param onRun - 跑一条 git 命令并报告状态。
 * @param onDialog - 开对话框。
 * @param onOpenDiff - 打开会话内容区的 diff 页签。
 * @param frame - 仓库状态帧（打开 diff 时要用）。
 */
function runGroupAction(
  action: string,
  groupKey: string,
  files: readonly GitFileStatus[],
  repo: string,
  client: NonNullable<ReturnType<typeof gitClient>>,
  sessionId: string,
  onRun: (repo: string, label: string, task: () => Promise<RemoteResult<GitCommandOutcome>>) => Promise<boolean>,
  onDialog: (dialog: Dialog) => void,
  onOpenDiff: (frame: GitRepoFrame, path: string, staged: boolean) => void,
  frame: GitRepoFrame,
): void {
  const paths = files.map((file) => file.path)
  const count = files.length
  const staged = groupKey === 'staged'
  switch (action) {
    case 'open-first': {
      const first = files[0]
      if (first !== undefined) onOpenDiff(frame, first.path, staged)
      break
    }
    case 'stage-all':
      void onRun(repo, t('panel.stageAllChanges5'), () => client.git.stage(sessionId, repo, paths))
      break
    case 'unstage-all':
      void onRun(repo, t('panel.unstageAllChanges4'), () => client.git.unstage(sessionId, repo, paths))
      break
    case 'ignore-all':
      onDialog({ kind: 'gitignore', repo, paths })
      break
    case 'discard-all': {
      // 三类文件（未跟踪 / 暂存新增 / 已跟踪）端点各不相同 —— 分组由
      // `./discard.ts` 的 `planDiscard` 决定，这里只负责确认框文案与执行。
      const plan = planDiscard(files)
      const description =
        plan.restore.length === 0
          ? t('panel.theseFilesWere2')
          : plan.remove.length > 0
            ? t('panel.untrackedAddedFiles', { p1: String(plan.remove.length) })
            : t('panel.cannotUndoneIf2')
      onDialog({
        kind: 'confirm',
        title: t('panel.discardAllChanges7', { p1: String(count) }),
        description,
        confirmLabel: t('panel.discardAllFiles3', { p1: String(count) }),
        acknowledge: t('panel.iConfirmDiscarding6'),
        run: () => void discardFiles(client, sessionId, repo, files, onRun),
      })
      break
    }
    default:
      break
  }
}

/**
 * 分组头右键菜单的条目（VSCode 的 `scm/resourceGroup/context`）。
 *
 * ⚠️ 行内的三个按钮是**固定**的（打开第一个文件 / 放弃更改 / 暂存更改），
 * 右键菜单给的是**全量**动作 —— 和 VSCode 一样分两套。
 * @param key - 分组 key（conflicted / staged / unstaged / untracked）。
 * @param files - 该组的文件。
 * @param busy - 有命令在跑时全部禁用。
 * @returns 菜单条目。
 */
function groupMenuItems(key: string, files: readonly GitFileStatus[], busy: boolean): MenuEntry[] {
  const count = files.length
  const items: MenuEntry[] = [
    {
      id: 'open-first',
      label: count > 1 ? t('panel.openFirstFile2') : t('panel.openFile4'),
      disabled: busy,
      icon: <IconCompareSplitOutlineRegular size={14} />,
    },
    { type: 'separator', id: 's0' },
  ]
  if (key === 'conflicted') {
    items.push({
      id: 'stage-all',
      label: t('panel.stageFilesMark', { p1: String(count) }),
      disabled: busy,
      icon: <IconCheckOutlineRegular size={14} />,
    })
  } else if (key === 'staged') {
    items.push({
      id: 'unstage-all',
      label: t('panel.unstageFiles', { p1: String(count) }),
      disabled: busy,
      icon: <IconChevronLeftOutlineRegular size={14} />,
    })
  } else {
    items.push({
      id: 'stage-all',
      label: t('panel.stageFiles', { p1: String(count) }),
      disabled: busy,
      icon: <IconPlusOutlineRegular size={14} />,
    })
  }
  if (key !== 'conflicted') {
    items.push({
      id: 'discard-all',
      label: key === 'untracked' ? t('panel.discardChangesFiles', { p1: String(count) }) : t('panel.discardChangesFiles2', { p1: String(count) }),
      danger: true,
      disabled: busy,
      icon: <DiscardIcon size={14} />,
    })
  }
  if (key === 'unstaged' || key === 'untracked') {
    items.push({
      id: 'ignore-all',
      label: t('panel.addGitignore2'),
      disabled: busy,
      icon: <IconEditOutlineRegular size={14} />,
    })
  }
  return items
}
