/**
 * **启动失败诊断 overlay**（run-failure-and-diagnostics 票 02；spec §4.6 / D3）。
 *
 * ## 为什么需要它
 *
 * 编译失败（javac / tsc / …）发生在 spawn **之前**，没有运行实例、没有语言服务
 * 推送 —— 如果诊断只挂在 `RunFailure` 的返回体里，Problems 与编辑器就看不到它。
 * 而要求每个语言插件都注册一个检查 provider 又违背 D3（插件只产数据）。
 *
 * 所以宿主加一份**内存态 overlay**：`launchRun` 失败且携带 `failure.diagnostics`
 * 时记录下来（只保留最近一次失败；成功或新的失败覆盖/清空），
 * `languageServiceDiagnostics` 把它按 **LSP → overlay** 的顺序并进同一个出口。
 * Problems / 编辑器零额外接线。
 *
 * ## 不落盘、不新增端点
 *
 * overlay 只活在宿主内存里：重启宿主即清空（与「启动尝试不落盘」D1 同一纪律）。
 * `DiagnosticsOutcome` 的形状不变，旧客户端不需要升级。
 */
import type { EditorDiagnostic } from '../domain/contracts.js'
import type { RunFailure } from '@zhangzhian/dsh-ide-shared/run-failure'
import { mergeWithLanguageServiceDiagnostics, type DiagnosticsOutcome } from './merge.js'

/** 一个工作区最近一次失败尝试的诊断快照。 */
export interface FailureDiagnosticsSnapshot {
  /** 失败携带的诊断（去重前；合并时由 `mergeDiagnosticLists` 去重）。 */
  readonly diagnostics: readonly EditorDiagnostic[]
  /** 记录时间（epoch ms；排查用，不参与合并）。 */
  readonly at: number
}

/**
 * 最近一次启动失败携带的诊断（宿主单例；纯类，不碰 cordis）。
 *
 * 生命周期（spec §4.6）：
 * - `record()`：一次失败带诊断 → 覆盖；**不带诊断也清空**（旧的不能冒充新状态）；
 * - `clear()`：启动成功时调用；
 * - `dispose()`：插件卸载 / 测试收尾。
 */
export class FailureDiagnosticsOverlay {
  /** 工作区根 → 最近一次失败诊断（spec 里的 `lastFailureDiagnosticsByRoot`）。 */
  private readonly byRoot = new Map<string, FailureDiagnosticsSnapshot>()

  /**
   * 记一次失败尝试的诊断（没有诊断时清空该工作区的旧快照）。
   * @param root - 工作区根（绝对）。
   * @param failure - 启动失败事实（只有 `diagnostics` 参与）。
   * @param now - 记录时间（测试可注入）。
   */
  record(root: string, failure: Pick<RunFailure, 'diagnostics'>, now: number = Date.now()): void {
    const diagnostics = failure.diagnostics ?? []
    if (diagnostics.length === 0) {
      this.byRoot.delete(root)
      return
    }
    this.byRoot.set(root, Object.freeze({ diagnostics: Object.freeze([...diagnostics]), at: now }))
  }

  /**
   * 清掉一个工作区的快照（启动成功 / 手动清理）。
   * @param root - 工作区根。
   */
  clear(root: string): void {
    this.byRoot.delete(root)
  }

  /**
   * 某个工作区最近一次失败诊断。
   * @param root - 工作区根。
   * @returns 诊断列表（没有快照时为空数组）。
   */
  diagnostics(root: string): readonly EditorDiagnostic[] {
    return this.byRoot.get(root)?.diagnostics ?? []
  }

  /**
   * 某个工作区的快照（含时间；测试 / 诊断用）。
   * @param root - 工作区根。
   * @returns 快照；没有时 undefined。
   */
  snapshot(root: string): FailureDiagnosticsSnapshot | undefined {
    return this.byRoot.get(root)
  }

  /** 清空全部快照（插件卸载 / 测试收尾；幂等）。 */
  dispose(): void {
    this.byRoot.clear()
  }
}

/**
 * 把 **LSP → 启动失败 overlay** 两路诊断并进同一个出口 (spec §4.6)。
 *
 * 顺序即优先级（精确去重时保留前面的那条）：
 * 1. LSP 推送（实时、有服务端上下文，最可信）；
 * 2. 启动失败携带的诊断（编译失败当下的事实，语言插件解析出来的）。
 *
 * 合并复用 `mergeWithLanguageServiceDiagnostics` 的口径（LSP 不可用时退回
 * overlay、`truncated` 保留、`total` 随追加条数增加）。
 *
 * @param outcome - LSP 侧诊断结果（管理器/门面给的原样结果）。
 * @param overlay - 最近一次启动失败携带的诊断（{@link FailureDiagnosticsOverlay.diagnostics}）。
 * @returns 合并后的结果（两路都空时原样返回，保留 `not-installed` 等可读失败）。
 */
export function mergeFailureDiagnostics(
  outcome: DiagnosticsOutcome,
  overlay: readonly EditorDiagnostic[],
): DiagnosticsOutcome {
  if (overlay.length === 0) return outcome
  return mergeWithLanguageServiceDiagnostics(outcome, overlay)
}
