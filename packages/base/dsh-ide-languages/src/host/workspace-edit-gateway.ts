/**
 * Language Platform v2 —— WorkspaceEdit 网关（W3，ADR-0035 §3.6）。
 *
 * 宿主 / 编辑器 / 测试 / Agent 的唯一写入入口。校验、预览、原子应用、失败回滚与
 * 按日志 revert 全部委托 shared 的 `workspace-edit.ts`；本文件只负责：
 *
 * - 把一次成功的 apply 记到可寻址的 token 下（保存 shared 产出的 journal）；
 * - 用 token 做 revert（同一 token 只能成功 revert 一次）；
 * - 把 apply / revert 串行化，避免同一网关上的两个事务交错写盘；
 * - 未知 token / 重复 revert 返回可读 issue，不抛栈。
 *
 * 文本编辑与资源操作（create / rename / delete / move）走同一事务：先完整预览，
 * 有冲突整体拒绝；写入中途失败由 shared 按日志自动回滚。
 */
import type {
  WorkspaceEdit,
  WorkspaceEditApplyResult,
  WorkspaceEditHost,
  WorkspaceEditIssue,
  WorkspaceEditJournal,
  WorkspaceEditPreview,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  applyWorkspaceEdit,
  previewWorkspaceEdit,
  revertWorkspaceEdit,
} from '@zhangzhian/dsh-ide-shared/language-v2'

/** apply 成功的结果：shared 的 `{ ok: true, preview, journal }` 加上本次事务的 token。 */
export type WorkspaceEditGatewayApplyResult =
  | (Extract<WorkspaceEditApplyResult, { readonly ok: true }> & { readonly token: string })
  | Extract<WorkspaceEditApplyResult, { readonly ok: false }>

/** revert 结果（失败时 issues 说明未知 token 或回滚中的错误）。 */
export interface WorkspaceEditRevertResult {
  readonly ok: boolean
  readonly issues: readonly WorkspaceEditIssue[]
}

/**
 * WorkspaceEdit 事务网关。
 *
 * 用法：
 * ```ts
 * const gateway = new WorkspaceEditGateway(host)
 * const preview = await gateway.preview(edit)      // 只读：不写盘，冲突时 ok=false
 * const applied = await gateway.apply(edit)        // 成功：{ ok:true, token, preview, journal }
 * await gateway.revert(applied.token)              // 按日志逆序恢复；未知/已用 token 返回 issue
 * ```
 */
export class WorkspaceEditGateway {
  private readonly journals = new Map<string, WorkspaceEditJournal>()
  private nextToken = 1
  /** apply / revert 串行队列：前一个事务 settle 后才执行下一个（失败不阻断队列）。 */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly host: WorkspaceEditHost) {}

  /** 预览编辑：读取当前内容、校验 URI/重叠/版本/资源冲突，计算文件级 before/after（不写盘）。 */
  preview(edit: WorkspaceEdit): Promise<WorkspaceEditPreview> {
    return previewWorkspaceEdit(edit, this.host)
  }

  /**
   * 原子应用编辑：先完整预览/校验，任何冲突整体拒绝；写入失败时由 shared 自动回滚。
   *
   * @returns 成功：`{ ok:true, token, preview, journal }`（token 用于 {@link revert}）；
   *   失败：`{ ok:false, issues, rolledBack? }`。
   */
  apply(edit: WorkspaceEdit): Promise<WorkspaceEditGatewayApplyResult> {
    return this.enqueue(async () => {
      const result = await applyWorkspaceEdit(edit, this.host)
      if (!result.ok) return result
      const token = `workspace-edit-${String(this.nextToken)}`
      this.nextToken += 1
      this.journals.set(token, result.journal)
      return { ...result, token }
    })
  }

  /**
   * 按 token 回滚一次已成功应用的编辑。
   *
   * 同一 token 首次成功回滚后即失效；未知、已回滚或属于其它网关的 token 返回
   * `{ ok:false, issues:[{ code:'unknown-token', ... }] }`，不抛异常。回滚中途失败时
   * token 保留，调用方可排查后重试（`issues` 带 `revert-failed`）。
   */
  revert(token: string): Promise<WorkspaceEditRevertResult> {
    return this.enqueue(async () => {
      const journal = this.journals.get(token)
      if (journal === undefined) {
        return {
          ok: false,
          issues: [
            {
              code: 'unknown-token',
              message: `no applied workspace edit is recorded for token "${token}" (never applied, already reverted, or from another gateway)`,
            },
          ],
        }
      }
      const result = await revertWorkspaceEdit(journal, this.host)
      if (result.ok) this.journals.delete(token)
      return result
    })
  }

  /** 查询某 token 对应的应用日志（未记录返回 undefined；不触发 IO）。 */
  journalOf(token: string): WorkspaceEditJournal | undefined {
    return this.journals.get(token)
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}
