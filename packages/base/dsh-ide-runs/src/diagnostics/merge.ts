/**
 * 诊断列表的精确去重与并入（语言服务推送 + 启动失败诊断共用）。
 *
 * 去重键：文件 + 0-based 位置 + 严重级 + 归一化消息；前面的优先保留。
 */
import {
  normalizeDiagnosticPath,
  type EditorDiagnostic,
} from '../domain/contracts.js'

/** 诊断聚合结果（原 languageServiceDiagnostics 端点的结果形状；端点已删除，纯合并逻辑保留）。 */
export type DiagnosticsOutcome =
  | { readonly ok: true; readonly value: readonly EditorDiagnostic[]; readonly total?: number }
  | { readonly ok: false; readonly failure?: unknown }

/**
 * 归一化一条诊断消息（去重键的一部分）。
 *
 * 只 `trim` + 折叠连续空白；更强的归一化（去标点/小写）会把不同错误误合并。
 *
 * @param message - 原文。
 * @returns 归一化后的消息。
 */
function normalizeDiagnosticMessage(message: string): string {
  return message.trim().replace(/\s+/gu, ' ')
}

/**
 * 一条诊断的去重键：文件 + 0-based 位置 + 严重级 + 归一化消息。
 *
 * @param diagnostic - 诊断。
 * @returns 键。
 */
function diagnosticKey(diagnostic: EditorDiagnostic): string {
  return [
    normalizeDiagnosticPath(diagnostic.path),
    String(diagnostic.line),
    String(diagnostic.character),
    diagnostic.severity,
    normalizeDiagnosticMessage(diagnostic.message),
  ].join('\u0000')
}

/**
 * 合并两组诊断（**前面的优先**；精确重复只保留第一条）。
 *
 * @param preferred - 优先保留的诊断。
 * @param extra - 追加的诊断（去重后追加）。
 * @returns 合并后的列表（preferred 原顺序 + 未重复的 extra）。
 */
function mergeDiagnosticLists(
  preferred: readonly EditorDiagnostic[],
  extra: readonly EditorDiagnostic[],
): readonly EditorDiagnostic[] {
  const seen = new Set<string>()
  const out: EditorDiagnostic[] = []
  for (const diagnostic of preferred) {
    const key = diagnosticKey(diagnostic)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(diagnostic)
  }
  for (const diagnostic of extra) {
    const key = diagnosticKey(diagnostic)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(diagnostic)
  }
  return out
}

/**
 * 把追加诊断并入语言服务诊断结果。
 *
 * - 语言服务可用：其诊断优先，追加诊断去重后追加；
 * - 语言服务不可用（没有服务 / 没推送）但有追加诊断：退回追加诊断；
 * - 追加为空：原样返回（保留 `not-installed` 等可读失败，UI 空态文案不变）。
 *
 * @param outcome - 语言服务侧的诊断结果。
 * @param extra - 追加诊断（合并去重前）。
 * @returns 合并后的结果。
 */
export function mergeWithLanguageServiceDiagnostics(
  outcome: DiagnosticsOutcome,
  extra: readonly EditorDiagnostic[],
): DiagnosticsOutcome {
  if (extra.length === 0) return outcome
  if (!outcome.ok) return { ok: true, value: [...extra] }
  return {
    ...outcome,
    value: mergeDiagnosticLists(outcome.value, extra),
    ...(outcome.total === undefined ? {} : { total: outcome.total + extra.length }),
  }
}
