/**
 * SCM 面板的对话框集合。
 *
 * VSCode 的源代码管理几乎全靠 Quick Pick 和输入框：签出分支、合并、变基、删除
 * 分支、添加远端、保存凭据…… 全是"列一个列表 / 填一个表单"。所以这里不做
 * 每个动作一个专用组件，而是两个通用件（`QuickPick` / `FormDialog`）加一张
 * **动作表** —— 加一个新动作只要在表里加一行。
 *
 * 数据都是**打开时按需拉取**的（分支、历史、stash、tag、远端），不预加载：
 * 一个工作区可能有 5 个仓库，谁也不希望打开面板就跑 5 次 `for-each-ref`。
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Button,
  IconArchiveOutlineRegular,
  IconBranchOutlineRegular,
  IconCheckOutlineRegular,
  IconGlobeOutlineRegular,
  IconPinOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  GitBranch,
  GitCommandOutcome,
  GitCommit,
  GitRemote,
  GitRepoFrame,
  GitStashEntry,
  GitTag,
  GitWorkspaceFrame,
  GitAuthRequest,
  GitIdentity,
  GitDiagnostics,
} from '../../contract.js'
import type { GitClientFace } from '../remote.js'
import { ConfirmDialog, FormDialog, QuickPick, type PickItem } from './ui.js'
import { t } from '../locale/index.js'

/** 面板当前要显示的对话框。 */
export type Dialog =
  | { readonly kind: 'checkout' | 'merge' | 'rebase' | 'delete-branch' | 'create-from'; readonly repo: string }
  | { readonly kind: 'create-branch'; readonly repo: string; readonly from?: string }
  | { readonly kind: 'rename-branch'; readonly repo: string; readonly from: string }
  | { readonly kind: 'history'; readonly repo: string; readonly mode: 'checkout' | 'cherry-pick' }
  | { readonly kind: 'stash'; readonly repo: string; readonly mode?: 'apply' | 'drop' }
  | { readonly kind: 'stash-message'; readonly repo: string }
  | { readonly kind: 'tags'; readonly repo: string }
  | { readonly kind: 'tag-create'; readonly repo: string; readonly ref?: string }
  | { readonly kind: 'remote-add'; readonly repo: string }
  | { readonly kind: 'remote-manage'; readonly repo: string }
  | { readonly kind: 'identity'; readonly repo: string }
  | {
      readonly kind: 'credential'
      readonly repo: string
      readonly auth: GitAuthRequest
      /**
       * 存好凭据之后要重放的那次操作。
       *
       * 按钮上写的就是「登录并重试」—— 不接上这个回调，那句话是假的：用户填完
       * 令牌，框一关，推送**没有**发生，还得自己再点一次。从失败块/失败横幅进来
       * 时带上（那次失败的 `task` 就是它）；从 ⋯ 菜单的常驻入口进来时没有可重放
       * 的操作，留空。
       */
      readonly retry?: () => void
    }
  | { readonly kind: 'gitignore'; readonly repo: string; readonly paths: readonly string[] }
  | { readonly kind: 'init'; readonly dir: string }
  | { readonly kind: 'output' }
  | {
      readonly kind: 'confirm'
      readonly title: string
      readonly description: string
      readonly confirmLabel: string
      readonly acknowledge?: string
      readonly run: () => void
    }

/** 对话框需要的上下文。 */
export interface DialogContext {
  readonly client: GitClientFace
  readonly sessionId: string
  readonly frame: GitWorkspaceFrame | undefined
  readonly diagnostics: GitDiagnostics | undefined
  /** 跑一次写操作（面板统一负责 toast、错误横幅、busy）；`true` = 成功。 */
  readonly run: (
    repo: string,
    label: string,
    task: () => Promise<RemoteResult<GitCommandOutcome>>,
  ) => Promise<boolean>
  /** 打开另一个对话框（对话框之间互相跳转，比如"新建分支"→"从某个分支"）。 */
  readonly open: (dialog: Dialog) => void
  readonly close: () => void
}

/** 一个通用的"加载中/列表"钩子。 */
function useLoaded<T>(
  open: boolean,
  load: (() => Promise<RemoteResult<T>>) | undefined,
  reloadKey = 0,
): { readonly data: T | undefined; readonly error: string | undefined } {
  const [data, setData] = useState<T>()
  const [error, setError] = useState<string>()

  useEffect(() => {
    if (!open || load === undefined) return
    let alive = true
    setData(undefined)
    setError(undefined)
    load().then(
      (result) => {
        if (!alive) return
        if (result.ok) setData(result.value)
        else setError(JSON.stringify(result.error))
      },
      (cause: unknown) => {
        if (alive) setError(String(cause))
      },
    )
    return () => {
      alive = false
    }
    // load 每次渲染都是新函数，靠 open / reloadKey 边沿触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, reloadKey])

  return { data, error }
}

/** 分支列表项（本地在前，远端在后）。 */
function branchItems(branches: readonly GitBranch[], exclude?: string): PickItem[] {
  return branches
    .filter((branch) => branch.name !== exclude)
    .map((branch) => ({
      id: branch.name,
      label: branch.name,
      ...(branch.subject === '' ? {} : { detail: branch.subject }),
      ...(branch.current
        ? { description: t('dialog.current') }
        : branch.remote
          ? { description: t('dialog.remote') }
          : branch.upstream === undefined
            ? {}
            : { description: `${branch.upstream} ↑${String(branch.ahead)} ↓${String(branch.behind)}` }),
      ...(branch.gone ? { description: t('dialog.upstreamGone') } : {}),
      group: branch.remote ? t('dialog.remoteBranches') : t('dialog.localBranches'),
      icon: <IconBranchOutlineRegular size={14} />,
    }))
}

/**
 * 把远端分支的短名拆成「远端名 + 分支名」。
 *
 * `branches()` 给远端分支的 `name` 是 `%(refname:short)`，也就是 `origin/feat`
 * 这种形式；而 `git push <remote> --delete <branch>` 要的是分开的两截。
 * 按**第一个** `/` 切：远端名里带 `/` 的仓库几乎不存在，`assertRef()` 也不允许。
 * @param ref - 形如 `origin/feat` 的远端分支短名。
 * @returns 远端名与分支名；切不开时远端名为空串。
 */
function splitRemoteRef(ref: string): { remote: string; branch: string } {
  const at = ref.indexOf('/')
  if (at <= 0) return { remote: '', branch: ref }
  return { remote: ref.slice(0, at), branch: ref.slice(at + 1) }
}

/** 分支选择对话框（签出/合并/变基/删除/作为起点共用）。 */
function BranchPicker({
  dialog,
  ctx,
}: {
  dialog: Extract<Dialog, { kind: 'checkout' | 'merge' | 'rebase' | 'delete-branch' | 'create-from' }>
  ctx: DialogContext
}): ReactNode {
  const { data, error } = useLoaded(true, () => ctx.client.git.branches(ctx.sessionId, dialog.repo))
  const current = ctx.frame?.repos.find((entry) => entry.repo.id === dialog.repo)?.branch?.name
  const items = useMemo(() => {
    const all = branchItems(data ?? [], dialog.kind === 'delete-branch' ? current : undefined)
    /*
     * 删除分支：**本地和远端都能删** —— `deleteBranch()` 的 `remote` 参数早就
     * 支持 `git push <remote> --delete`，只是这里原先把远端分支过滤掉了
     * （`item.description !== '远端'`），于是"能力全在、就是不给按钮"。
     * 只滤掉 `origin/HEAD` 这类符号引用：它不是真分支，删了只会报错。
     */
    if (dialog.kind === 'delete-branch') return all.filter((item) => !item.id.endsWith('/HEAD'))
    if (dialog.kind === 'create-from') return all
    // 合并/变基的目标不能是自己（git 会报 "Already up to date"，但列表里留着
    // 它只会让人误点）。
    return all.filter((item) => item.id !== current)
  }, [data, dialog.kind, current])

  const titles: Record<typeof dialog.kind, string> = {
    checkout: t('dialog.chooseBranchCheck'),
    merge: t('dialog.chooseBranchMerge'),
    rebase: t('dialog.chooseBranchRebase'),
    'delete-branch': t('dialog.chooseBranchDelete'),
    'create-from': t('dialog.chooseStartPoint'),
  }

  return (
    <QuickPick
      open
      title={titles[dialog.kind]}
      placeholder={t('dialog.filterBranchName')}
      items={items}
      emptyText={error ?? t('dialog.branches')}
      onClose={ctx.close}
      onPick={(id) => {
        const repo = dialog.repo
        if (dialog.kind === 'checkout') {
          ctx.run(repo, t('dialog.checkOut', { p1: id }), () => ctx.client.git.switchBranch(ctx.sessionId, repo, id, false))
        } else if (dialog.kind === 'merge') {
          ctx.run(repo, t('dialog.merge', { p1: id }), () => ctx.client.git.merge(ctx.sessionId, repo, id))
        } else if (dialog.kind === 'rebase') {
          ctx.run(repo, t('dialog.rebaseOnto', { p1: id }), () => ctx.client.git.rebase(ctx.sessionId, repo, id))
        } else if (dialog.kind === 'create-from') {
          ctx.open({ kind: 'create-branch', repo, from: id })
          return
        } else {
          const branch = (data ?? []).find((entry) => entry.name === id)
          ctx.close()
          if (branch?.remote === true) {
            // 远端分支：服务端删除，影响所有协作者 —— 所以文案和勾选项都换一套。
            const { remote, branch: name } = splitRemoteRef(id)
            ctx.open({
              kind: 'confirm',
              title: t('dialog.deleteRemoteBranch', { p1: id }),
              description: t('dialog.deletesRemoteRepository', { p1: remote, p2: name }),
              confirmLabel: t('dialog.deleteRemoteBranch2'),
              acknowledge: t('dialog.iConfirmDeleting'),
              run: () =>
                ctx.run(repo, t('dialog.deleteRemoteBranch3', { p1: id }), () =>
                  ctx.client.git.deleteBranch(ctx.sessionId, repo, name, false, remote),
                ),
            })
            return
          }
          ctx.open({
            kind: 'confirm',
            title: t('dialog.deleteBranch', { p1: id }),
            description:
              branch?.upstream === undefined
                ? t('dialog.branchWillDeleted', { p1: id })
                : t('dialog.branchWillDeleted2', { p1: id }),
            confirmLabel: t('dialog.deleted'),
            acknowledge: t('dialog.iConfirmDeleting2'),
            run: () => ctx.run(repo, t('dialog.deleteBranch2', { p1: id }), () => ctx.client.git.deleteBranch(ctx.sessionId, repo, id, true, '')),
          })
          return
        }
        ctx.close()
      }}
    />
  )
}

/** 提交历史选择（签出到某个提交 / 摘取某个提交）。 */
function HistoryPicker({
  dialog,
  ctx,
}: {
  dialog: Extract<Dialog, { kind: 'history' }>
  ctx: DialogContext
}): ReactNode {
  // 「只看当前分支」是默认：大多数时候用户想找的是自己这条线上的提交。
  // 想看别的分支（比如要摘一个 feature 上的提交）就切到「所有分支」。
  const [all, setAll] = useState(false)
  const { data, error } = useLoaded(
    true,
    () => ctx.client.git.history(ctx.sessionId, dialog.repo, 200, all),
    all ? 1 : 0,
  )
  const items: PickItem[] = (data ?? []).map((commit: GitCommit) => ({
    id: commit.sha,
    label: commit.subject === '' ? commit.short : commit.subject,
    detail: `${commit.short} · ${commit.author} · ${commit.date.slice(0, 16).replace('T', ' ')}`,
    ...(commit.refs.length === 0 ? {} : { description: commit.refs.join(' ') }),
  }))
  return (
    <QuickPick
      open
      title={dialog.mode === 'checkout' ? t('dialog.chooseCommitCheck') : t('dialog.chooseCommitCherry')}
      description={
        dialog.mode === 'checkout'
          ? t('dialog.checkingOutCommit')
          : t('dialog.copyCommitS')
      }
      placeholder={t('dialog.searchCommitMessage')}
      items={items}
      emptyText={error ?? t('dialog.commitsYet')}
      footer={
        <label className="dsh-scm-row" style={{ gap: 6, cursor: 'pointer' }}>
          <input
            type="checkbox"
            data-scm-history-all=""
            checked={all}
            onChange={(event) => setAll(event.target.checked)}
          />
          <span className="dsh-scm-label" style={{ fontSize: 12 }}>
            {t('dialog.showCommitsAll')}
          </span>
        </label>
      }
      onClose={ctx.close}
      onPick={(sha) => {
        const repo = dialog.repo
        if (dialog.mode === 'checkout') {
          ctx.run(repo, t('dialog.checkOutCommit'), () => ctx.client.git.checkoutRef(ctx.sessionId, repo, sha))
        } else {
          ctx.run(repo, t('dialog.cherryPickCommit'), () => ctx.client.git.cherryPick(ctx.sessionId, repo, sha))
        }
        ctx.close()
      }}
    />
  )
}

/**
 * stash 列表。
 *
 * 两种模式共用一份列表：
 * - `apply`（默认）：点一条**应用**回工作区，页脚还有「弹出最新一条」；
 * - `drop`：点一条**删除**它，页脚是「清空所有存储」。
 *
 * 为什么不做成"每条一个删除按钮"：平台的 `QuickPick` 只有整行一个动作，
 * 没有行内按钮。所以按 VSCode 的另一个习惯拆成"模式" —— 破坏性动作单独一屏，
 * 而且删除全部必须过勾选确认（`git stash clear` 不可逆：stash 挂在
 * `refs/stash` 的 reflog 上，reflog 过期就真捞不回来了）。
 */
function StashPicker({
  repo,
  mode,
  ctx,
}: {
  repo: string
  mode: 'apply' | 'drop'
  ctx: DialogContext
}): ReactNode {
  const { data, error } = useLoaded(true, () => ctx.client.git.stashList(ctx.sessionId, repo))
  const items: PickItem[] = (data ?? []).map((entry: GitStashEntry) => ({
    id: String(entry.index),
    label: entry.message,
    description: entry.ref,
    icon: <IconArchiveOutlineRegular size={14} />,
  }))
  const latest = data?.[0]
  const dropping = mode === 'drop'
  return (
    <QuickPick
      open
      title={dropping ? t('dialog.deleteStash') : t('dialog.stash')}
      description={
        dropping ? t('dialog.clickingEntryDeletes') : t('dialog.clickingEntryApplies')
      }
      placeholder={t('dialog.searchStashMessages')}
      items={items}
      emptyText={error ?? t('dialog.stashEntries')}
      onClose={ctx.close}
      footer={
        latest === undefined ? undefined : (
          <div className="dsh-scm-footer">
            {dropping ? (
              <button
                type="button"
                className="dsh-scm-pick-footer"
                data-scm-stash-clear=""
                onClick={() => {
                  ctx.close()
                  ctx.open({
                    kind: 'confirm',
                    title: t('dialog.clearAllStash', { p1: String(items.length) }),
                    description:
                      t('dialog.gitStashClear'),
                    confirmLabel: t('dialog.clearAll'),
                    acknowledge: t('dialog.iConfirmClearing'),
                    run: () => ctx.run(repo, t('dialog.clearStash'), () => ctx.client.git.stashClear(ctx.sessionId, repo)),
                  })
                }}
              >
                {t('dialog.clearAllStash2')}{String(items.length)} {t('dialog.text')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="dsh-scm-pick-footer"
                  data-scm-stash-pop=""
                  onClick={() => {
                    ctx.run(repo, t('dialog.popStash'), () => ctx.client.git.stashApply(ctx.sessionId, repo, latest.index, true))
                    ctx.close()
                  }}
                >
                  {t('dialog.popNewestEntry')}
                </button>
                <button
                  type="button"
                  className="dsh-scm-pick-footer"
                  data-scm-stash-manage=""
                  onClick={() => ctx.open({ kind: 'stash', repo, mode: 'drop' })}
                >
                  {t('dialog.delete')}
                </button>
              </>
            )}
          </div>
        )
      }
      onPick={(id) => {
        const index = Number(id)
        if (dropping) {
          ctx.close()
          ctx.open({
            kind: 'confirm',
            title: t('dialog.deleteStash2', { p1: id }),
            description: t('dialog.deleteStashEntry'),
            confirmLabel: t('dialog.deleted2'),
            acknowledge: t('dialog.iConfirmDeleting3'),
            run: () => ctx.run(repo, t('dialog.deleteStash3', { p1: id }), () => ctx.client.git.stashDrop(ctx.sessionId, repo, index)),
          })
          return
        }
        ctx.run(repo, t('dialog.apply', { p1: id }), () => ctx.client.git.stashApply(ctx.sessionId, repo, index, false))
        ctx.close()
      }}
    />
  )
}

/** tag 列表（删除）。 */
function TagPicker({ repo, ctx }: { repo: string; ctx: DialogContext }): ReactNode {
  const { data, error } = useLoaded(true, () => ctx.client.git.tags(ctx.sessionId, repo))
  const items: PickItem[] = (data ?? []).map((tag: GitTag) => ({
    id: tag.name,
    label: tag.name,
    detail: tag.subject,
    description: tag.sha,
    danger: true,
    icon: <IconPinOutlineRegular size={14} />,
  }))
  return (
    <QuickPick
      open
      title={t('dialog.deleteTag')}
      placeholder={t('dialog.searchTags')}
      items={items}
      emptyText={error ?? t('dialog.tags')}
      onClose={ctx.close}
      onPick={(name) => {
        ctx.close()
        ctx.open({
          kind: 'confirm',
          title: t('dialog.deleteTag2', { p1: name }),
          description: t('dialog.deletesLocalTag'),
          confirmLabel: t('dialog.deleted3'),
          acknowledge: t('dialog.iConfirmDeleting4'),
          run: () => ctx.run(repo, t('dialog.deleteTag3', { p1: name }), () => ctx.client.git.deleteTag(ctx.sessionId, repo, name)),
        })
      }}
    />
  )
}

/** 远端管理（添加 / 改地址 / 删除 / 复制 URL）。 */
function RemoteManager({ repo, ctx }: { repo: string; ctx: DialogContext }): ReactNode {
  const [tick, setTick] = useState(0)
  const { data, error } = useLoaded(true, () => ctx.client.git.remotes(ctx.sessionId, repo), tick)
  const items: PickItem[] = (data ?? []).map((remote: GitRemote) => ({
    id: remote.name,
    label: remote.name,
    detail: remote.url,
    description: remote.protocol,
    icon: <IconGlobeOutlineRegular size={14} />,
  }))
  return (
    <>
      <QuickPick
        open
        title={t('dialog.remotes')}
        description={t('dialog.selectRemoteChange')}
        placeholder={t('dialog.searchRemotes')}
        items={items}
        emptyText={error ?? t('dialog.remotesConfiguredYet')}
        onClose={ctx.close}
        footer={
          /*
            页脚用平台按钮（不是 `.dsh-scm-pick-item` 那种整行列表项）：
            列表项长得像"列表里的一行"，放在页脚会被当成第 N 个远端。
          */
          <div className="dsh-scm-footer">
            <Button
              variant="outline"
              size="sm"
              data-scm-remote-add=""
              onClick={() => ctx.open({ kind: 'remote-add', repo })}
            >
              {t('dialog.addRemote')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              data-scm-remote-refresh=""
              onClick={() => setTick((value) => value + 1)}
            >
              {t('dialog.reload')}
            </Button>
          </div>
        }
        onPick={(name) => {
          const remote = (data ?? []).find((entry) => entry.name === name)
          if (remote === undefined) return
          ctx.open({
            kind: 'confirm',
            title: t('dialog.remote2', { p1: name }),
            description: t('dialog.deleteRemovesRemote', { p1: remote.url }),
            confirmLabel: t('dialog.deleteRemote'),
            acknowledge: t('dialog.iConfirmDeleting5', { p1: name }),
            run: () =>
              ctx.run(repo, t('dialog.deleteRemote2', { p1: name }), () => ctx.client.git.removeRemote(ctx.sessionId, repo, name)),
          })
        }}
      />
    </>
  )
}

/**
 * 所有对话框的总入口。
 *
 * @param props.dialog - 当前对话框；`undefined` 表示都不显示。
 * @param props.ctx - 面板给的能力（client / sessionId / run / open / close）。
 */
export function DialogHost({ dialog, ctx }: { dialog: Dialog | undefined; ctx: DialogContext }): ReactNode {
  if (dialog === undefined) return null
  switch (dialog.kind) {
    case 'checkout':
    case 'merge':
    case 'rebase':
    case 'delete-branch':
    case 'create-from':
      return <BranchPicker dialog={dialog} ctx={ctx} />
    case 'create-branch':
      return (
        <FormDialog
          open
          title={t('dialog.createBranch')}
          description={
            dialog.from === undefined ? t('dialog.createNewBranch') : t('dialog.createNewBranch2', { p1: dialog.from })
          }
          fields={[
            {
              name: 'name',
              label: t('dialog.branchName'),
              placeholder: 'feature/login',
              hint: t('dialog.useSpacesAny'),
            },
          ]}
          submitLabel={t('dialog.createCheckOut')}
          onClose={ctx.close}
          extra={
            <button
              type="button"
              className="dsh-scm-pick-item"
              data-scm-pick-from=""
              onClick={() => ctx.open({ kind: 'create-from', repo: dialog.repo })}
            >
              {dialog.from === undefined ? t('dialog.startBranchCommit') : t('dialog.startPointClick', { p1: dialog.from })}
            </button>
          }
          onSubmit={(values) => {
            const name = values.name ?? ''
            if (name === '') return
            ctx.run(dialog.repo, t('dialog.createBranch2', { p1: name }), () =>
              ctx.client.git.createBranch(ctx.sessionId, dialog.repo, name, dialog.from ?? ''),
            )
            ctx.close()
          }}
        />
      )
    case 'rename-branch':
      return (
        <FormDialog
          open
          title={t('dialog.renameBranch', { p1: dialog.from })}
          fields={[{ name: 'to', label: t('dialog.newName'), value: dialog.from }]}
          submitLabel={t('dialog.renamed')}
          onClose={ctx.close}
          onSubmit={(values) => {
            const to = values.to ?? ''
            if (to === '' || to === dialog.from) {
              ctx.close()
              return
            }
            ctx.run(dialog.repo, t('dialog.renameBranch2', { p1: dialog.from, p2: to }), () =>
              ctx.client.git.renameBranch(ctx.sessionId, dialog.repo, dialog.from, to),
            )
            ctx.close()
          }}
        />
      )
    case 'history':
      return <HistoryPicker dialog={dialog} ctx={ctx} />
    case 'stash':
      return <StashPicker repo={dialog.repo} mode={dialog.mode ?? 'apply'} ctx={ctx} />
    case 'stash-message':
      return (
        <FormDialog
          open
          title={t('dialog.stashCurrentChanges')}
          description={t('dialog.moveWorkingTree')}
          fields={[{ name: 'message', label: t('dialog.messageOptional'), placeholder: t('dialog.wipLoginPage') }]}
          submitLabel={t('dialog.stash2')}
          onClose={ctx.close}
          onSubmit={(values) => {
            ctx.run(dialog.repo, t('dialog.stashChanges'), () =>
              ctx.client.git.stashPush(ctx.sessionId, dialog.repo, true, values.message ?? '', false),
            )
            ctx.close()
          }}
        />
      )
    case 'tags':
      return <TagPicker repo={dialog.repo} ctx={ctx} />
    case 'tag-create':
      return (
        <FormDialog
          open
          title={t('dialog.createTag')}
          description={t('dialog.leaveMessageEmpty')}
          fields={[
            { name: 'name', label: t('dialog.tagName'), placeholder: 'v1.2.0' },
            // 从提交图点进来的会把那一行的 sha 预填在这里（"在此新建 tag…"）。
            {
              name: 'ref',
              label: t('dialog.targetRefEmpty'),
              placeholder: 'main / 1a2b3c4',
              ...(dialog.ref === undefined ? {} : { value: dialog.ref }),
            },
            { name: 'message', label: t('dialog.messageOptional2') },
          ]}
          submitLabel={t('dialog.create')}
          onClose={ctx.close}
          onSubmit={(values) => {
            if ((values.name ?? '') === '') return
            ctx.run(dialog.repo, t('dialog.createTag2', { p1: values.name ?? '' }), () =>
              ctx.client.git.createTag(
                ctx.sessionId,
                dialog.repo,
                values.name ?? '',
                values.ref ?? '',
                values.message ?? '',
              ),
            )
            ctx.close()
          }}
        />
      )
    case 'remote-manage':
      return <RemoteManager repo={dialog.repo} ctx={ctx} />
    case 'remote-add':
      return (
        <FormDialog
          open
          title={t('dialog.addRemote2')}
          description={t('dialog.fillRemoteName')}
          fields={[
            { name: 'name', label: t('dialog.name'), value: 'origin' },
            {
              name: 'url',
              label: t('dialog.url'),
              placeholder: t('dialog.httpsGithubCom'),
            },
          ]}
          submitLabel={t('dialog.add')}
          onClose={ctx.close}
          onSubmit={(values) => {
            if ((values.name ?? '') === '' || (values.url ?? '') === '') return
            ctx.run(dialog.repo, t('dialog.addRemote3'), () =>
              ctx.client.git.addRemote(ctx.sessionId, dialog.repo, values.name ?? '', values.url ?? ''),
            )
            ctx.close()
          }}
        />
      )
    case 'identity':
      return <IdentityForm repo={dialog.repo} ctx={ctx} />
    case 'credential':
      return <CredentialForm repo={dialog.repo} auth={dialog.auth} ctx={ctx} retry={dialog.retry} />
    case 'gitignore':
      return (
        <FormDialog
          open
          title={t('dialog.addGitignore')}
          description={t('dialog.thesePathsWill', { p1: dialog.repo === '' ? '' : `${dialog.repo}/` })}
          fields={[
            {
              name: 'paths',
              label: t('dialog.pathsOnePer'),
              type: 'textarea',
              value: dialog.paths.join('\n'),
            },
          ]}
          submitLabel={t('dialog.write')}
          onClose={ctx.close}
          onSubmit={(values) => {
            const paths = (values.paths ?? '')
              .split('\n')
              .map((line) => line.trim())
              .filter((line) => line !== '')
            if (paths.length === 0) {
              ctx.close()
              return
            }
            ctx.run(dialog.repo, t('dialog.addGitignore2'), () =>
              ctx.client.git.addToGitignore(ctx.sessionId, dialog.repo, paths),
            )
            ctx.close()
          }}
        />
      )
    case 'init':
      return (
        <FormDialog
          open
          title={t('dialog.initializeRepository')}
          description={t('dialog.runGitInit')}
          fields={[{ name: 'dir', label: t('dialog.directoryRelativeWorkspace'), value: dialog.dir }]}
          submitLabel={t('dialog.initialize')}
          onClose={ctx.close}
          onSubmit={(values) => {
            ctx.run('', t('dialog.initializeRepository2'), () => ctx.client.git.init(ctx.sessionId, values.dir ?? ''))
            ctx.close()
          }}
        />
      )
    case 'output':
      return <OutputView ctx={ctx} />
    case 'confirm':
      return (
        <ConfirmDialog
          open
          title={dialog.title}
          description={dialog.description}
          confirmLabel={dialog.confirmLabel}
          {...(dialog.acknowledge === undefined ? {} : { acknowledgeLabel: dialog.acknowledge })}
          onClose={ctx.close}
          onConfirm={() => {
            dialog.run()
            ctx.close()
          }}
        />
      )
  }
}

/** 提交身份（user.name / user.email）。 */
function IdentityForm({ repo, ctx }: { repo: string; ctx: DialogContext }): ReactNode {
  const { data } = useLoaded(true, () => ctx.client.git.identity(ctx.sessionId, repo))
  const [global, setGlobal] = useState(false)
  return (
    <FormDialog
      open
      title={t('dialog.commitIdentity')}
      description={t('dialog.gitRecordsAuthor')}
      fields={[
        { name: 'userName', label: 'user.name', value: data?.userName ?? '' },
        { name: 'userEmail', label: 'user.email', value: data?.userEmail ?? '' },
      ]}
      submitLabel={t('dialog.save')}
      onClose={ctx.close}
      extra={
        <label className="dsh-scm-hint" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <input
            type="checkbox"
            checked={global}
            data-scm-identity-global=""
            onChange={(event) => setGlobal(event.target.checked)}
          />
          {t('dialog.writeGlobalConfiguration')}
        </label>
      }
      onSubmit={(values) => {
        ctx.run(repo, t('dialog.setCommitIdentity'), () =>
          ctx.client.git.setIdentity(
            ctx.sessionId,
            repo,
            values.userName ?? '',
            values.userEmail ?? '',
            global,
          ),
        )
        ctx.close()
      }}
    />
  )
}

/**
 * 凭据输入框。
 *
 * 触发路径只有一条：某个网络命令的失败被 `classifyGitFailure` 认成
 * `auth-required` / `auth-failed`，面板直接把 `auth` 塞进对话框。
 * 所以这里的文案要解释**刚才发生了什么**，而不是干巴巴地问用户名密码。
 */
function CredentialForm({
  repo,
  auth,
  ctx,
  retry,
}: {
  repo: string
  auth: GitAuthRequest
  ctx: DialogContext
  retry?: (() => void) | undefined
}): ReactNode {
  const [persist, setPersist] = useState(true)
  const helper = ctx.diagnostics?.credentialHelper ?? ''
  return (
    <FormDialog
      open
      title={t('dialog.sign', { p1: auth.host })}
      description={
        auth.reason === 'rejected'
          ? t('dialog.rejectedPreviousCredentials', { p1: auth.host })
          : t('dialog.requiresCredentialsContinue', { p1: auth.host })
      }
      fields={[
        { name: 'username', label: t('dialog.username'), value: auth.username ?? '', hint: t('dialog.githubGitlabUse') },
        { name: 'password', label: t('dialog.passwordAccessToken'), type: 'password' },
        { name: 'host', label: t('dialog.host'), value: auth.host, readOnly: true },
      ]}
      submitLabel={t('dialog.signRetry')}
      onClose={ctx.close}
      extra={
        <div className="dsh-scm-hint">
          <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={persist}
              data-scm-credential-persist=""
              onChange={(event) => setPersist(event.target.checked)}
            />
            {t('dialog.rememberTheseCredentials')}
          </label>
          <div>
            {helper === ''
              ? t('dialog.machineHasCredential')
              : t('dialog.currentCredentialHelper', { p1: helper })}
            {persist ? '' : t('dialog.untickedCredentialsStay')}
          </div>
        </div>
      }
      onSubmit={(values) => {
        const saving = ctx.run(repo, t('dialog.saveCredentials'), () =>
          ctx.client.git.storeCredential(
            ctx.sessionId,
            repo,
            auth.host,
            auth.protocol,
            values.username ?? '',
            values.password ?? '',
            persist,
          ),
        )
        ctx.close()
        /*
         * 按钮写着「登录并重试」，所以**存成功之后必须真重试一次**。
         * 存失败就不重放：那次操作只会用同一份空凭据再失败一遍，徒增一条红字。
         */
        void saving.then((saved) => {
          if (saved) retry?.()
        })
      }}
    />
  )
}

/** 「Git 输出」：最近跑过的命令（调试"为什么面板说没变化"用）。 */
function OutputView({ ctx }: { ctx: DialogContext }): ReactNode {
  const { data, error } = useLoaded(true, () => ctx.client.git.commandLog(ctx.sessionId))
  const entries = data ?? []
  return (
    <QuickPick
      open
      title={t('dialog.gitOutput')}
      description={t('dialog.recentlyExecutedGit')}
      placeholder={t('dialog.searchCommands')}
      items={entries.map((entry) => ({
        id: String(entry.seq),
        label: entry.command,
        detail: `${new Date(entry.ts).toLocaleTimeString()} · ${entry.cwd} · ${String(entry.durationMs)}ms${
          entry.exitCode === 0 ? '' : t('dialog.exitCodeSuffix', { p1: String(entry.exitCode) })
        }`,
        ...(entry.error === undefined ? {} : { description: entry.error }),
        icon: entry.exitCode === 0 ? <IconCheckOutlineRegular size={14} /> : undefined,
      }))}
      emptyText={error ?? t('dialog.commandsHaveRun')}
      onClose={ctx.close}
      onPick={() => undefined}
    />
  )
}
