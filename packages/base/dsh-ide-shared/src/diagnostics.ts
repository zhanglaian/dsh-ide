/**
 * 跨包共享的编辑器诊断 DTO 与归一（原 `language.ts` 中的领域部分）。
 *
 * 诊断路径来自 URI 映射、编译器输出与 LSP range 三处，统一在此归一；
 * v1 语言服务注册面已删除，本模块只保留纯数据与校验。
 */

/** 一条编译诊断（0-based 行列，工作区相对路径）。 */
export interface EditorDiagnostic {
  readonly path: string
  readonly line: number
  readonly character: number
  readonly endLine?: number
  readonly endCharacter?: number
  readonly severity: 'error' | 'warning' | 'info' | 'hint'
  readonly message: string
  readonly source?: string
}

const EDITOR_DIAGNOSTIC_SEVERITIES: ReadonlySet<string> = new Set(['error', 'warning', 'info', 'hint'])

/** 归一诊断路径：反斜杠 → `/`，去掉一个 `./` 前缀。 */
export function normalizeDiagnosticPath(path: string): string {
  const normalized = path.replaceAll('\\', '/')
  return normalized.startsWith('./') ? normalized.slice(2) : normalized
}

/** 归一一条不可信诊断；非法返回 undefined。 */
export function normalizeEditorDiagnostic(value: unknown): EditorDiagnostic | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const path = record['path']
  const line = record['line']
  const character = record['character']
  const severity = record['severity']
  const message = record['message']
  if (typeof path !== 'string' || path.trim() === '') return undefined
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 0) return undefined
  if (typeof character !== 'number' || !Number.isInteger(character) || character < 0) return undefined
  if (typeof severity !== 'string' || !EDITOR_DIAGNOSTIC_SEVERITIES.has(severity)) return undefined
  if (typeof message !== 'string') return undefined
  const endLine = record['endLine']
  const endCharacter = record['endCharacter']
  const hasEndLine = typeof endLine === 'number' && Number.isInteger(endLine) && endLine >= 0
  const hasEndCharacter =
    typeof endCharacter === 'number' && Number.isInteger(endCharacter) && endCharacter >= 0
  const source = record['source']
  return {
    path: normalizeDiagnosticPath(path),
    line,
    character,
    ...(hasEndLine ? { endLine: endLine as number } : {}),
    ...(hasEndCharacter ? { endCharacter: endCharacter as number } : {}),
    severity: severity as EditorDiagnostic['severity'],
    message,
    ...(typeof source === 'string' && source !== '' ? { source } : {}),
  }
}
