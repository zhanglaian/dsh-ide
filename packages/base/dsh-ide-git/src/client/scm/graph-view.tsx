/**
 * 「图表」—— 整个面板**共用**的一块提交图（VSCode 的 *Source Control Graph*）。
 *
 * ## 长什么样
 *
 * ```
 * ┌ 更改列表（每个仓库一段，自己滚）────────────────────┐
 * │ ▾ dsh-plugins   master  ↑↓  ⟳ ✓ ⟳ ⋯                │
 * │ …                                                  │
 * ├════ 拖动条（上下拖 = 改图表高度）═══════════════════┤
 * │ ▾ 图表                      ⑂自动 ◎ ↓ ↓ ↑ ⟳ ⋯        │  ← 表头（共用；仓库跟随上方联动）
 * │   ● fix(git): 「全部提交」带不上未跟踪文件…  (main) │
 * │   │                                                │
 * │   ● fix(git): 一个项目里的多个 git 项目看不见…      │
 * └────────────────────────────────────────────────────┘
 * ```
 *
 * ## 两条用户定的规矩
 *
 * 1. **所有仓库共用这一块**（不是每个仓库一段）；而"看哪个仓库的图"**只由上方那块
 *    联动决定** —— 点仓库行 / 进提交框 / 点改动文件，图表就切到那个仓库
 *    （用户："图表切换要与上面的项目联动"）。
 *    ⚠️ 表头**不再放仓库选择器，也不再显示仓库名**（用户："我git插件里面的 图表 普通切换项目的删除。
 *    不要这样切换。"）——"上面选 A、下面下拉选 B"是同一个动作的两个入口，只会让人
 *    怀疑图表到底在看谁。要换仓库就点上面的项目，入口只有一个。
 *    理由：提交图是"看历史"的，一个人同时只会盯着一个仓库看；每个仓库一段
 *    既占地方，又要在 N 个仓库上各跑一次 `git log`。
 * 2. **高度可以上下拖**。更改列表和图表之间有一条拖动条（`scm-panel.tsx` 里
 *    渲染 + 记高度），往上拖图表变高。列表和图表各自滚自己的，互不挤占。
 *
 * ## 懒加载
 *
 * 收起时不拉 `git log`；展开后只有"选中的那个仓库"会读历史，换项目才读下一个。
 *
 * ## 工具条上的七颗图标（照参考图，逐个都有明确语义）
 *
 * | 图标 | 动作 | 说明 |
 * | --- | --- | --- |
 * | ⑂ 自动 | 自动刷新 | 开着时 HEAD / 分支 / ahead 一变就重新读日志 |
 * | ◎ | 只看当前分支 | 关 = `--all`（所有引用），开 = 只有当前分支的祖先 |
 * | ↓ | 抓取 | `git fetch`（不动工作区） |
 * | ↓ | 拉取 | `git pull` |
 * | ↑ | 推送 | `git push` |
 * | ⟳ | 刷新 | 重新读日志（等价于手动触发一次自动刷新） |
 * | ⋯ | 更多 | 提交相关的动作（签出/摘取/分支/tag/输出） |
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  FileTypeIcon,
  IconBranchOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconClockOutlineRegular,
  IconCopyOutlineRegular,
  IconDownloadOutlineRegular,
  IconEllipsisOutlineRegular,
  IconGlobeOutlineRegular,
  IconGoalOutlineRegular,
  IconPinOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconRightUpOutlineRegular,
  IconTrashOutlineRegular,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { GitCommandOutcome, GitCommit, GitCommitFile, GitRepoFrame } from '../../contract.js'
import type { GitClientFace } from '../remote.js'
import type { Dialog } from './scm-dialogs.js'
import {
  layoutGraph,
  parseRefs,
  relativeDate,
  LANE_COLORS,
  LANE_WIDTH,
  ROW_HEIGHT,
  type GraphRow,
} from './graph.js'
import { activateDiffTab, openDiffTarget } from './state.js'
import {
  leaveFullscreenForContent,
  openPlatformPreview,
  platformSaysBinary,
  workspacePathOf,
} from './platform-file.js'
import {
  CloudIcon,
  ContextMenu,
  GraphIcon,
  IconAction,
  MenuTrigger,
  PullIcon,
  Spinner,
  splitPath,
} from './ui.js'
import { t } from '../locale/index.js'

/** 一次读多少条提交（窗口大小）。 */
const GRAPH_LIMIT = 200

/** 面板里"跑一条 git 命令"的统一入口（面板负责 busy / toast / 失败分类）。 */
type RunFn = (
  repo: string,
  label: string,
  task: () => Promise<RemoteResult<GitCommandOutcome>>,
) => Promise<boolean>

/**
 * 共用的提交图。
 * @param props.repos - 工作区里的所有仓库（只用来找"当前那个"；图表自己不再切仓库）。
 * @param props.client - remote 客户端。
 * @param props.sessionId - 会话 id。
 * @param props.busy - 有命令在跑（工具条全部禁用）。
 * @param props.repoId - 当前看图的是哪个仓库（`undefined` = 第一个）。
 * @param props.open - 是否展开（收起时不拉数据，只留表头一行）。
 * @param props.onToggle - 折叠/展开。
 * @param props.refreshTick - 面板级"刷新"的计数器（仓库行的 ⟳ 会让它 +1）。
 * @param props.onRun - 跑一条写操作。
 * @param props.onDialog - 开对话框（新建分支 / tag / 历史选择）。
 * @param props.onSay - 冒一条 toast（复制 SHA 用）。
 */
export function GraphPane({
  repos,
  client,
  sessionId,
  busy,
  repoId,
  open,
  onToggle,
  refreshTick,
  onRun,
  onDialog,
  onSay,
}: {
  repos: readonly GitRepoFrame[]
  client: GitClientFace
  sessionId: string
  busy: boolean
  repoId: string | undefined
  open: boolean
  onToggle: () => void
  refreshTick: number
  onRun: RunFn
  onDialog: (dialog: Dialog) => void
  onSay: (text: string, tone?: 'success') => void
}): ReactNode {
  /*
    选中的仓库：认 id；它没了（工作区变了）就退回第一个。
    ⚠️ 仓库 id 是"相对工作区根的路径"，**根仓库的 id 就是空串** —— 所以这里
    判断"有没有选中"只能看 `active === undefined`，不能拿 `activeId === ''` 当哨兵
    （那会把根仓库误判成"没仓库"，图表永远拉不到数据）。
  */
  const active = repos.find((entry) => entry.repo.id === repoId) ?? repos[0]
  const activeId = active?.repo.id ?? ''
  const branch = active?.branch
  /**
   * HEAD 的 commit sha。
   *
   * ⚠️ 字段名容易搞反：`GitBranchInfo` 里 `head` 是**分支名**（`# branch.head`），
   * `oid` 才是 sha（`# branch.oid`）。`repo.branch`（`GitBranchSummary`）两个都没有，
   * 所以只能从状态快照里取。
   */
  const head = active?.frame?.snapshot.branch.oid

  const [commits, setCommits] = useState<readonly GitCommit[]>()
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(false)
  /** 「自动」开关：默认开（VSCode 的图表也是默认自动）。 */
  const [auto, setAuto] = useState(true)
  /** 「只看当前分支」：默认关 = `--all`（图里能看到所有分支）。 */
  const [currentOnly, setCurrentOnly] = useState(false)
  /** 手动刷新（⟳）的计数器。 */
  const [tick, setTick] = useState(0)
  const [menu, setMenu] = useState<{ x: number; y: number; commit: GitCommit }>()
  /**
   * 展开的提交 → 它改了哪些文件。
   *
   * `'loading'` 和"读到了空数组"必须分开：不然读的过程中会闪一下
   * "这条提交没有改动文件"（用户会以为真没有）。
   */
  const [expanded, setExpanded] = useState<Record<string, readonly GitCommitFile[] | 'loading'>>({})

  /**
   * 自动刷新的**触发键**：HEAD、分支名、ahead/behind 任一变化就重读。
   *
   * ⚠️ 不能拿整个 `active` 当依赖：状态流每 3 秒推一帧新对象，那样等于每 3 秒
   * 跑一次 `git log`（而"自动"要的是"有变化才刷新"）。
   */
  const headKey = `${branch?.name ?? ''}|${head ?? ''}|${String(branch?.ahead ?? 0)}|${String(branch?.behind ?? 0)}`
  const autoKey = auto ? headKey : ''

  useEffect(() => {
    if (!open || active === undefined) return
    let alive = true
    setLoading(true)
    client.git.graph(sessionId, activeId, GRAPH_LIMIT, !currentOnly).then(
      (result) => {
        if (!alive) return
        setLoading(false)
        if (result.ok) {
          setCommits(result.value)
          setError(undefined)
        } else {
          setError(JSON.stringify(result.error))
        }
      },
      (cause: unknown) => {
        if (!alive) return
        setLoading(false)
        setError(String(cause))
      },
    )
    return () => {
      alive = false
    }
  }, [open, client, sessionId, activeId, currentOnly, tick, refreshTick, autoKey])

  // 换仓库时先清空，免得"上一个仓库的提交"在新仓库名下闪一下。
  // 展开态一起清：那条 sha 属于上一个仓库，留着只会读到"没有这个对象"。
  useEffect(() => {
    setCommits(undefined)
    setError(undefined)
    setExpanded({})
  }, [activeId])

  /**
   * 展开 / 收起一条提交。
   *
   * 文件列表**按需读**（`git show --name-status`）：200 条提交一次性全读
   * 就是 200 次 git 调用。读过就缓存住（同一个 sha 再点不再问 git）。
   */
  const toggleCommit = useCallback(
    (commit: GitCommit) => {
      if (expanded[commit.sha] !== undefined) {
        setExpanded((current) => {
          const next = { ...current }
          delete next[commit.sha]
          return next
        })
        return
      }
      setExpanded((current) => ({ ...current, [commit.sha]: 'loading' }))
      client.git.commitFiles(sessionId, activeId, commit.sha).then(
        (result) => {
          setExpanded((current) => ({
            ...current,
            [commit.sha]: result.ok ? result.value : [],
          }))
          if (!result.ok) onSay(t('graph.failedReadChanges', { p1: commit.short, p2: JSON.stringify(result.error) }))
        },
        (cause: unknown) => {
          setExpanded((current) => ({ ...current, [commit.sha]: [] }))
          onSay(t('graph.failedReadChanges2', { p1: commit.short, p2: String(cause) }))
        },
      )
    },
    [activeId, client, expanded, onSay, sessionId],
  )

  /**
   * 打开一条提交里的某个文件。
   *
   * 文本文件 → 我们的 diff 页签（历史版本 vs 它的父提交）；
   * 图片 / PDF / Office 这类**二进制**文件 → 交给平台的文件预览
   * （git 的二进制 diff 只有一句"没有可显示的差异"，打开文件本身才有用；
   * 打开的是**工作区当前版本** —— 历史版本平台预览读不到，所以提示里会说明）。
   */
  const openCommitFile = useCallback(
    (commit: GitCommit, file: GitCommitFile) => {
      const workspacePath = workspacePathOf(activeId, file.path)
      if (platformSaysBinary(workspacePath) && openPlatformPreview(sessionId, workspacePath)) {
        // 说明白打开的是工作区当前版本：提交里的历史版本平台预览读不到
        // （平台的文件预览按"会话 + 路径"读磁盘上的文件）。
        onSay(t('graph.openedPlatformPreview', { p1: file.path }))
        return
      }
      leaveFullscreenForContent()
      openDiffTarget({
        sessionId,
        repo: activeId,
        repoName: active?.repo.name ?? '',
        path: file.path,
        staged: false,
        commit: commit.sha,
        commitShort: commit.short,
      })
      requestAnimationFrame(() => {
        if (!activateDiffTab()) onSay(t('graph.diffOpenContent'))
      })
    },
    [active, activeId, onSay, sessionId],
  )

  const layout = useMemo(() => layoutGraph(commits ?? [], { head }), [commits, head])
  /*
    图列宽**按行算**（`GraphRow.width`），不再整图统一。用户 2026-10-23：
    「当有多个分支时，图表的文字离前面的链条太远了」—— 整图统一时，分支一多，
    每条提交信息都被推到最右边；按行算之后文字紧跟本行最后一条线，观感和
    `git log --graph` 一致。
  */

  const repoMenu: MenuEntry[] = [
    { id: 'checkout', label: t('graph.checkOutCommit'), icon: <IconClockOutlineRegular size={14} /> },
    { id: 'cherry-pick', label: t('graph.cherryPickCommit'), icon: <IconCopyOutlineRegular size={14} /> },
    { type: 'separator', id: 's1' },
    { id: 'create-branch', label: t('graph.createBranch'), icon: <IconPlusOutlineRegular size={14} /> },
    { id: 'rename-branch', label: t('graph.renameCurrentBranch'), icon: <IconBranchOutlineRegular size={14} /> },
    { id: 'tag-create', label: t('graph.createTag'), icon: <IconPinOutlineRegular size={14} /> },
    { id: 'tag-list', label: t('graph.deleteTag'), icon: <IconTrashOutlineRegular size={14} /> },
    { type: 'separator', id: 's2' },
    { id: 'remotes', label: t('graph.remotes'), icon: <IconGlobeOutlineRegular size={14} /> },
    { id: 'output', label: t('graph.showGitOutput'), icon: <IconEllipsisOutlineRegular size={14} /> },
  ]

  const onRepoMenu = (action: string): void => {
    switch (action) {
      case 'checkout':
        onDialog({ kind: 'history', repo: activeId, mode: 'checkout' })
        break
      case 'cherry-pick':
        onDialog({ kind: 'history', repo: activeId, mode: 'cherry-pick' })
        break
      case 'create-branch':
        onDialog({ kind: 'create-branch', repo: activeId })
        break
      case 'rename-branch':
        onDialog({ kind: 'rename-branch', repo: activeId, from: branch?.name ?? '' })
        break
      case 'tag-create':
        onDialog({ kind: 'tag-create', repo: activeId })
        break
      case 'tag-list':
        onDialog({ kind: 'tags', repo: activeId })
        break
      case 'remotes':
        onDialog({ kind: 'remote-manage', repo: activeId })
        break
      case 'output':
        onDialog({ kind: 'output' })
        break
      default:
        break
    }
  }

  /** 某个提交上的动作（右键菜单 / 悬停 ⋯ 都走这里）。 */
  const onCommitMenu = (action: string, commit: GitCommit): void => {
    switch (action) {
      case 'checkout':
        void onRun(activeId, t('graph.checkOut', { p1: commit.short }), () =>
          client.git.checkoutRef(sessionId, activeId, commit.sha),
        )
        break
      case 'cherry-pick':
        void onRun(activeId, t('graph.cherryPick', { p1: commit.short }), () =>
          client.git.cherryPick(sessionId, activeId, commit.sha),
        )
        break
      case 'copy':
        void navigator.clipboard
          .writeText(commit.sha)
          .then(() => onSay(t('graph.copied', { p1: commit.short }), 'success'))
          .catch((cause: unknown) => onSay(t('graph.copyFailed', { p1: String(cause) })))
        break
      case 'create-branch':
        onDialog({ kind: 'create-branch', repo: activeId, from: commit.sha })
        break
      case 'tag-create':
        onDialog({ kind: 'tag-create', repo: activeId, ref: commit.sha })
        break
      default:
        break
    }
  }

  return (
    <div className="dsh-scm-graph" data-scm-graph={activeId} data-scm-graph-name={active?.repo.name ?? ''}>
      {/* ── 表头：折叠箭头 + 标题 + 工具条 ── */}
      <div
        className="dsh-scm-graph-head"
        data-scm-graph-head=""
        data-scm-graph-open={open ? 'true' : 'false'}
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(event) => {
          // ⚠️ 只有焦点在**这一行自己**身上时才响应：否则 Tab 到工具条图标上
          //    按回车，会连带把整块折叠起来。
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter') onToggle()
        }}
      >
        <span style={{ display: 'inline-flex', flex: 'none' }}>
          {open ? <IconChevronDownOutlineRegular size={16} /> : <IconChevronRightOutlineRegular size={16} />}
        </span>
        <span className="dsh-scm-graph-title">{t('graph.graph')}</span>
        {!loading ? null : (
          <span title={t('graph.readingCommitHistory')} data-scm-graph-loading="">
            <Spinner size={12} />
          </span>
        )}
        <span style={{ flex: 1, minWidth: 4 }} />
        {/* 工具条整体 stopPropagation：点图标绝不折叠这一段 */}
        <span className="dsh-scm-actions is-pinned" onClick={(event) => event.stopPropagation()}>
          <IconAction
            label={t('graph.autoRefreshReload')}
            icon={<GraphIcon size={16} />}
            text={t('graph.auto')}
            active={auto}
            disabled={busy}
            testId="data-scm-graph-auto"
            onClick={() => setAuto((value) => !value)}
          />
          <IconAction
            label={currentOnly ? t('graph.showCommitsAll') : t('graph.showOnlyCurrent')}
            icon={<IconGoalOutlineRegular size={16} />}
            active={currentOnly}
            disabled={busy}
            testId="data-scm-graph-current"
            onClick={() => setCurrentOnly((value) => !value)}
          />
          <IconAction
            label={t('graph.fetch')}
            icon={<IconDownloadOutlineRegular size={16} />}
            disabled={busy}
            testId="data-scm-graph-fetch"
            onClick={() => void onRun(activeId, t('graph.fetch2'), () => client.git.fetch(sessionId, activeId, '', true))}
          />
          <IconAction
            label={t('graph.pull')}
            icon={<PullIcon size={16} />}
            disabled={busy}
            testId="data-scm-graph-pull"
            onClick={() => void onRun(activeId, t('graph.pull2'), () => client.git.pull(sessionId, activeId, false))}
          />
          <IconAction
            label={t('graph.push')}
            icon={<IconRightUpOutlineRegular size={16} />}
            disabled={busy}
            testId="data-scm-graph-push"
            onClick={() =>
              void onRun(activeId, t('graph.push2'), () => client.git.push(sessionId, activeId, false, false, false))
            }
          />
          <IconAction
            label={t('graph.refresh')}
            icon={<IconRefreshOutlineRegular size={16} />}
            disabled={busy}
            testId="data-scm-graph-refresh"
            onClick={() => setTick((value) => value + 1)}
          />
          <MenuTrigger
            items={repoMenu}
            onSelect={onRepoMenu}
            label={t('graph.moreGraphActions')}
            testId="data-scm-graph-menu"
          />
        </span>
      </div>

      {/* ── 提交行（自己滚；高度由面板那条拖动条决定） ── */}
      {!open ? null : (
        <div className="dsh-scm-graph-body" data-scm-graph-body="">
          {error !== undefined ? (
            <div className="dsh-scm-graph-empty" data-scm-graph-error="">
              {t('graph.failedReadCommit')}{error}
            </div>
          ) : commits !== undefined && commits.length === 0 ? (
            <div className="dsh-scm-graph-empty" data-scm-graph-empty="">
              {t('graph.commitsYet')}
            </div>
          ) : (
            layout.rows.map((row) => {
              const files = expanded[row.commit.sha]
              return (
                <CommitRow
                  key={row.commit.sha}
                  row={row}
                  width={row.width * LANE_WIDTH}
                  ahead={branch?.ahead ?? 0}
                  expanded={files !== undefined}
                  files={files === 'loading' ? undefined : files}
                  loading={files === 'loading'}
                  onToggle={() => toggleCommit(row.commit)}
                  onMenu={(x, y) => setMenu({ x, y, commit: row.commit })}
                  onMenuAction={(id) => onCommitMenu(id, row.commit)}
                  onFile={(file) => openCommitFile(row.commit, file)}
                />
              )
            })
          )}
        </div>
      )}

      <ContextMenu
        open={menu !== undefined}
        x={menu?.x ?? 0}
        y={menu?.y ?? 0}
        items={commitMenuItems()}
        onSelect={(id) => {
          if (menu !== undefined) onCommitMenu(id, menu.commit)
        }}
        onClose={() => setMenu(undefined)}
      />
    </div>
  )
}

/*
 * 这里原来有一个 `RepoPicker`（图表的仓库下拉）。**已删掉**（用户："我git插件里面的
 * 图表 普通切换项目的删除。不要这样切换。"）。
 *
 * 不保留它的理由：图表和上方项目本来就有联动（点仓库行 / 进提交框 / 点改动文件都会
 * 调 `activateRepo()`），下拉是同一个动作的第二个入口 —— 而且它会让"上面亮着 A、
 * 图表画着 B"这种自相矛盾的状态成为可能。所以表头连静态仓库名也不再显示
 * （用户："把红框字体去掉"），换仓库的唯一入口是点上面的项目。
 *
 * ⚠️ `repos` 现在只用来 `find` 当前那条记录（下面 `active`），不要再拿它做选择器。
 */

/**
 * 一行提交：泳道 + 提交信息 + 引用标签（+ 悬停出来的 ⋯）。
 *
 * 交互照 VSCode 的提交图（用户："提交记录可以点击打开，你看图片。里面提交的文件
 * 在点击可以看diff"）：
 *
 * - **左键 = 展开/收起这条提交改了哪些文件**（VSCode 就是这样，点一下铺开文件列表）
 * - **右键 = 动作菜单**（签出/摘取/复制 SHA/建分支/建 tag）
 * - 悬停时右侧出现 `⋯`，把右键那套动作也摆到明面上（不然"能点开"之后
 *   没人知道还能签出）
 *
 * ⚠️ 三个入口都要 `stopPropagation`：行本身是可点的（展开），漏一个就会
 * "点 ⋯ 顺手把行也展开了"。
 */
function CommitRow({
  row,
  width,
  ahead,
  expanded,
  files,
  loading,
  onToggle,
  onMenu,
  onMenuAction,
  onFile,
}: {
  row: GraphRow
  /** 本行图列宽（= `row.width * LANE_WIDTH`；每行各算各的，见 GraphRow.width）。 */
  width: number
  /** 当前分支领先上游几个提交（>0 时当前分支标签旁边挂一朵云）。 */
  ahead: number
  expanded: boolean
  /** 已读到的文件列表（`undefined` = 还没读）。 */
  files: readonly GitCommitFile[] | undefined
  loading: boolean
  onToggle: () => void
  onMenu: (x: number, y: number) => void
  onMenuAction: (id: string) => void
  onFile: (file: GitCommitFile) => void
}): ReactNode {
  const commit = row.commit
  const pills = parseRefs(commit.refs)
  return (
    <>
      <div
        className={`dsh-scm-commit-row${row.head ? ' is-head' : ''}${expanded ? ' is-expanded' : ''}`}
        data-scm-commit-row={commit.short}
        data-scm-commit-lane={row.lane}
        data-scm-commit-head={row.head ? 'true' : 'false'}
        data-scm-commit-expanded={expanded ? 'true' : 'false'}
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        title={t('graph.clickExpandChanged', { p1: commit.short, p2: commit.author, p3: commit.date.slice(0, 16).replace('T', ' '), p4: relativeDate(commit.date, t), p5: commit.subject })}
        onClick={onToggle}
        onContextMenu={(event) => {
          event.preventDefault()
          onMenu(event.clientX, event.clientY)
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter') onToggle()
        }}
      >
        <span className="dsh-scm-graph-cell" style={{ width }}>
          <GraphCell row={row} width={width} />
        </span>
        <span className="dsh-scm-commit-subject">{commit.subject === '' ? commit.short : commit.subject}</span>
        {/* 作者：参考图里就挂在提交信息右边（窄面板下会被压窄到省略号） */}
        <span className="dsh-scm-commit-author" title={`${commit.author} · ${relativeDate(commit.date, t)}`}>
          {commit.author}
        </span>
        {pills.length === 0 ? null : (
          <span className="dsh-scm-pills" data-scm-commit-refs={commit.short}>
            {pills.slice(0, 2).map((pill) => (
              <span
                key={`${pill.kind}:${pill.name}`}
                className={`dsh-scm-pill is-${pill.kind}`}
                title={
                  pill.kind === 'head'
                    ? t('graph.currentBranch', { p1: pill.name })
                    : pill.kind === 'remote'
                      ? t('graph.remoteBranch', { p1: pill.name })
                      : pill.kind === 'tag'
                        ? `tag：${pill.name}`
                        : t('graph.branch', { p1: pill.name })
                }
              >
                {pill.kind === 'tag' ? (
                  <IconPinOutlineRegular size={11} />
                ) : pill.kind === 'remote' ? (
                  <IconGlobeOutlineRegular size={11} />
                ) : (
                  <IconGoalOutlineRegular size={11} />
                )}
                {pill.name}
              </span>
            ))}
            {pills.length <= 2 ? null : <span className="dsh-scm-pill">+{pills.length - 2}</span>}
            {ahead > 0 && pills.some((pill) => pill.kind === 'head') ? (
              <span
                className="dsh-scm-cloud"
                title={t('graph.commitsPushedRemote', { p1: String(ahead) })}
                data-scm-cloud=""
              >
                <CloudIcon size={14} />
              </span>
            ) : null}
          </span>
        )}
        {/* 悬停才出现：把右键那套动作摆到明面上（点它不展开） */}
        <span className="dsh-scm-actions" onClick={(event) => event.stopPropagation()}>
          <MenuTrigger
            items={commitMenuItems()}
            onSelect={onMenuAction}
            label={t('graph.actions', { p1: commit.short })}
            testId="data-scm-commit-menu"
          />
        </span>
      </div>
      {!expanded ? null : loading && files === undefined ? (
        <div className="dsh-scm-commit-file is-muted" data-scm-commit-files={commit.short}>
          {t('graph.readingChanges')}
        </div>
      ) : (files ?? []).length === 0 ? (
        <div className="dsh-scm-commit-file is-muted" data-scm-commit-files={commit.short}>
          {t('graph.commitHasChanged')}
        </div>
      ) : (
        (files ?? []).map((file) => (
          <CommitFileRow key={`${file.status}:${file.path}`} file={file} row={row} width={width} onOpen={() => onFile(file)} />
        ))
      )}
    </>
  )
}

/**
 * 展开后的一行改动文件。
 *
 * ⚠️ 泳道**不能断**：文件行里照样画一条竖线（用提交自己的颜色），
 * 否则展开一条提交就会把图从中间劈开，看着像两条互不相干的历史。
 */
function CommitFileRow({
  file,
  row,
  width,
  onOpen,
}: {
  file: GitCommitFile
  row: GraphRow
  width: number
  onOpen: () => void
}): ReactNode {
  const { name, dir } = splitPath(file.path)
  return (
    <div
      className="dsh-scm-commit-file"
      data-scm-commit-file={`${file.status}:${file.path}`}
      role="button"
      tabIndex={0}
      title={t('graph.clickSeeFile', { p1: statusWord(file.status), p2: file.from === undefined ? file.path : `${file.from} → ${file.path}` })}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter') onOpen()
      }}
    >
      <span className="dsh-scm-graph-cell" style={{ width }}>
        {/* 只画竖线：起止都连上，图不会因为展开而断开 */}
        <GraphCell
          row={{ ...row, start: false, through: [], edges: [{ from: row.lane, to: row.lane, color: row.color }], head: false }}
          width={width}
        />
      </span>
      <span className="dsh-scm-code" style={{ color: statusColor(file.status) }}>
        {file.status}
      </span>
      <span className="dsh-scm-file-icon">
        <FileTypeIcon path={file.path} size={14} />
      </span>
      <span className="dsh-scm-name">{name}</span>
      <span className="dsh-scm-dir" title={file.from === undefined ? file.path : `${file.from} → ${file.path}`}>
        {dir === '' ? '' : dir.replace(/\/$/, '')}
      </span>
    </div>
  )
}

/** 状态字母 → 中文（tooltip 用）。 */
function statusWord(status: string): string {
  switch (status) {
    case 'A':
      return t('graph.added')
    case 'M':
      return t('graph.modified')
    case 'D':
      return t('graph.deleted')
    case 'R':
      return t('graph.renamed')
    case 'C':
      return t('graph.copy')
    case 'T':
      return t('graph.typeChanged')
    default:
      return status
  }
}

/** 状态字母的颜色（和文件列表里那套一致：增绿 / 改黄 / 删红 / 重命名蓝）。 */
function statusColor(status: string): string {
  switch (status) {
    case 'A':
      return 'var(--dsw-alias-state-success-primary)'
    case 'D':
      return 'var(--dsw-alias-state-error-primary)'
    case 'R':
    case 'C':
      return 'var(--dsw-alias-state-business-primary)'
    default:
      return 'var(--dsw-alias-state-warn-label)'
  }
}

/**
 * 一行的泳道图。
 *
 * 画三样东西：**过路线**（穿过本行、不经过节点）、**节点**（HEAD 是空心圆环，
 * 其余是实心点）、**向下的连线**（合并提交会有多条，斜的用二次曲线画）。
 * 列宽和行高来自 `graph.ts`，和列表行对齐。
 */
function GraphCell({ row, width }: { row: GraphRow; width: number }): ReactNode {
  const height = ROW_HEIGHT
  const middle = height / 2
  const x = (lane: number): number => lane * LANE_WIDTH + LANE_WIDTH / 2
  const color = (index: number): string => LANE_COLORS[index % LANE_COLORS.length] ?? LANE_COLORS[0]!
  return (
    <svg width={width} height={height} viewBox={`0 0 ${String(width)} ${String(height)}`} aria-hidden="true">
      {/* ① 过路线：上下贯通的竖线（别的分支正从这一行路过） */}
      {row.through.map((entry) => (
        <line
          key={`through-${String(entry.lane)}`}
          x1={x(entry.lane)}
          y1={0}
          x2={x(entry.lane)}
          y2={height}
          style={{ stroke: color(entry.color) }}
          strokeWidth={1.5}
        />
      ))}
      {/* ② 节点上方那半截：本行不是泳道起点时才画（起点上面没有线可接） */}
      {row.start ? null : (
        <line
          x1={x(row.lane)}
          y1={0}
          x2={x(row.lane)}
          y2={middle}
          style={{ stroke: color(row.color) }}
          strokeWidth={1.5}
        />
      )}
      {/* ③ 向下的连线：同列是直线，跨列是曲线（合并线） */}
      {row.edges.map((edge, index) =>
        edge.to === edge.from ? (
          <line
            key={`edge-${String(index)}`}
            x1={x(edge.from)}
            y1={middle}
            x2={x(edge.to)}
            y2={height}
            style={{ stroke: color(edge.color) }}
            strokeWidth={1.5}
          />
        ) : (
          <path
            key={`edge-${String(index)}`}
            d={`M${String(x(edge.from))} ${String(middle)} C ${String(x(edge.from))} ${String(middle + 7)}, ${String(
              x(edge.to),
            )} ${String(height - 7)}, ${String(x(edge.to))} ${String(height)}`}
            fill="none"
            style={{ stroke: color(edge.color) }}
            strokeWidth={1.5}
          />
        ),
      )}
      {/* ④ 节点：HEAD 空心（圆环），其余实心 */}
      <circle
        cx={x(row.lane)}
        cy={middle}
        r={row.head ? 3.6 : 3.2}
        style={{
          fill: row.head ? 'var(--dsw-alias-bg-base)' : color(row.color),
          stroke: color(row.color),
        }}
        strokeWidth={row.head ? 2 : 0}
      />
    </svg>
  )
}

/** 提交行的菜单（点/右键都出这个）。 */
function commitMenuItems(): MenuEntry[] {
  return [
    { id: 'checkout', label: t('graph.checkOutCommit2'), icon: <IconClockOutlineRegular size={14} /> },
    { id: 'cherry-pick', label: t('graph.cherryPickCommit2'), icon: <IconCopyOutlineRegular size={14} /> },
    { type: 'separator', id: 's1' },
    { id: 'copy', label: t('graph.copyCommitSha'), icon: <IconCopyOutlineRegular size={14} /> },
    { id: 'create-branch', label: t('graph.createBranchHere'), icon: <IconPlusOutlineRegular size={14} /> },
    { id: 'tag-create', label: t('graph.createTagHere'), icon: <IconPinOutlineRegular size={14} /> },
  ]
}
