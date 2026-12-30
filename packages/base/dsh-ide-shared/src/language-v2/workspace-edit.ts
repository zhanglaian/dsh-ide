/**
 * Language Platform v2 —— WorkspaceEdit v2 事务模型（ADR-0035 §3.6）。
 *
 * 支持文本编辑与资源操作（创建 / 改名 / 删除 / 移动）；应用前做文档版本与格式校验，
 * 冲突时整体拒绝并解释；提供 preview（文件级 before/after 与受影响列表）、原子 apply
 * 与 revert。纯逻辑 + 注入的 WorkspaceEditHost，不直接碰文件系统。
 */
import type { Position, Range, ResourceOperation, TextEdit, WorkspaceEdit, WorkspaceTextEdit } from './dto.js'
import { isRange, isRecord, isTextEdit } from './dto.js'

/** 一条 WorkspaceEdit 问题。 */
export interface WorkspaceEditIssue {
  readonly code: string
  readonly message: string
  readonly uri?: string
}

/** 宿主文件端口（由核心/编辑器注入；URI 为工作区相对路径）。 */
export interface WorkspaceEditHost {
  readFile(uri: string): Promise<string | undefined>
  exists(uri: string): Promise<boolean>
  versionOf?(uri: string): Promise<number | undefined>
  writeFile(uri: string, content: string): Promise<void>
  deleteFile(uri: string, recursive?: boolean): Promise<void>
  rename(oldUri: string, newUri: string, overwrite?: boolean): Promise<void>
  createFile(uri: string, overwrite?: boolean): Promise<void>
}

/** 预览里的一个文件变化。 */
export interface WorkspaceEditPreviewFile {
  readonly uri: string
  readonly kind: 'modify' | 'create' | 'delete' | 'rename' | 'move'
  readonly before?: string
  readonly after?: string
  readonly from?: string
  readonly to?: string
}

/** 预览结果（文件级 diff / 受影响列表 / 冲突）。 */
export interface WorkspaceEditPreview {
  readonly ok: boolean
  readonly issues: readonly WorkspaceEditIssue[]
  readonly files: readonly WorkspaceEditPreviewFile[]
  readonly affected: readonly string[]
}

/** 应用日志条目（用于 revert）。 */
export type WorkspaceEditJournalEntry =
  | { readonly kind: 'write'; readonly uri: string; readonly before: string }
  | { readonly kind: 'create'; readonly uri: string }
  | { readonly kind: 'delete'; readonly uri: string; readonly before: string }
  | { readonly kind: 'rename'; readonly from: string; readonly to: string }
  | { readonly kind: 'move'; readonly from: string; readonly to: string }

/** 应用日志。 */
export interface WorkspaceEditJournal {
  readonly entries: readonly WorkspaceEditJournalEntry[]
}

/** apply 结果：成功带 preview + journal；失败带问题（冲突时整体拒绝）。 */
export type WorkspaceEditApplyResult =
  | { readonly ok: true; readonly preview: WorkspaceEditPreview; readonly journal: WorkspaceEditJournal }
  | { readonly ok: false; readonly issues: readonly WorkspaceEditIssue[]; readonly rolledBack?: boolean }

/** 校验工作区相对 URI：非空、非绝对、无 scheme、无反斜杠、无 `.`/`..` 段。 */
export function workspaceUriProblem(uri: unknown): string | undefined {
  if (typeof uri !== 'string' || uri.trim() === '') return 'uri must be a non-empty string'
  if (uri.startsWith('/') || uri.startsWith('\\') || /^[A-Za-z]:[\\/]/u.test(uri)) return `uri "${uri}" must be workspace-relative`
  if (uri.includes('\\')) return `uri "${uri}" must use "/" separators`
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(uri)) return `uri "${uri}" must not contain a scheme`
  const segments = uri.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return `uri "${uri}" must not contain empty, "." or ".." segments`
  }
  return undefined
}

function rangesOverlap(left: Range, right: Range): boolean {
  const leftBeforeRight =
    left.end.line < right.start.line ||
    (left.end.line === right.start.line && left.end.character <= right.start.character)
  const rightBeforeLeft =
    right.end.line < left.start.line ||
    (right.end.line === left.start.line && right.end.character <= left.start.character)
  return !leftBeforeRight && !rightBeforeLeft
}

function resourceUris(operation: ResourceOperation): readonly string[] {
  switch (operation.kind) {
    case 'create':
    case 'delete':
      return [operation.uri]
    case 'rename':
    case 'move':
      return [operation.oldUri, operation.newUri]
  }
}

/**
 * 校验 WorkspaceEdit 的结构、URI、范围、重叠与资源操作冲突（不读文件）。
 *
 * 返回全部问题；空数组表示结构合法。
 */
export function validateWorkspaceEdit(edit: WorkspaceEdit): readonly WorkspaceEditIssue[] {
  const issues: WorkspaceEditIssue[] = []
  const add = (code: string, message: string, uri?: string): void => {
    issues.push(uri === undefined ? { code, message } : { code, message, uri })
  }
  if (!isRecord(edit) || !Array.isArray(edit.changes)) {
    add('invalid-edit', 'workspace edit must have a changes array')
    return issues
  }
  const editsByUri = new Map<string, TextEdit[]>()
  edit.changes.forEach((change, index) => {
    if (!isRecord(change) || typeof change.uri !== 'string') {
      add('invalid-change', `changes[${String(index)}] must have a uri`)
      return
    }
    const uri = change.uri
    const uriProblem = workspaceUriProblem(uri)
    if (uriProblem !== undefined) add('invalid-uri', uriProblem, uri)
    if (change.version !== undefined && (typeof change.version !== 'number' || !Number.isFinite(change.version))) {
      add('invalid-version', `changes[${String(index)}].version must be a finite number`, uri)
    }
    if (!Array.isArray(change.edits)) {
      add('invalid-change', `changes[${String(index)}].edits must be an array`, uri)
      return
    }
    const list = editsByUri.get(uri) ?? []
    change.edits.forEach((textEdit, editIndex) => {
      if (!isTextEdit(textEdit)) {
        add('invalid-text-edit', `changes[${String(index)}].edits[${String(editIndex)}] is not a valid text edit`, uri)
        return
      }
      list.push(textEdit)
    })
    editsByUri.set(uri, list)
  })
  for (const [uri, edits] of editsByUri) {
    const sorted = [...edits].sort((left, right) => {
      if (left.range.start.line !== right.range.start.line) return left.range.start.line - right.range.start.line
      return left.range.start.character - right.range.start.character
    })
    for (let index = 1; index < sorted.length; index += 1) {
      const previous = sorted[index - 1]
      const current = sorted[index]
      if (previous !== undefined && current !== undefined && rangesOverlap(previous.range, current.range)) {
        add('overlapping-edits', `text edits overlap in "${uri}"`, uri)
        break
      }
    }
  }

  const operations = edit.resourceOperations ?? []
  if (!Array.isArray(operations)) {
    add('invalid-resource-operation', 'resourceOperations must be an array')
    return issues
  }
  const sources = new Set<string>()
  const targets = new Set<string>()
  const created = new Set<string>()
  const deleted = new Set<string>()
  const movedTargets = new Set<string>()
  operations.forEach((operation, index) => {
    if (!isRecord(operation) || typeof operation.kind !== 'string') {
      add('invalid-resource-operation', `resourceOperations[${String(index)}] must have a kind`)
      return
    }
    if (operation.kind !== 'create' && operation.kind !== 'rename' && operation.kind !== 'delete' && operation.kind !== 'move') {
      add('invalid-resource-operation', `resourceOperations[${String(index)}] has unknown kind "${operation.kind}"`)
      return
    }
    const op = operation as unknown as ResourceOperation
    for (const uri of resourceUris(op)) {
      const problem = workspaceUriProblem(uri)
      if (problem !== undefined) add('invalid-uri', problem, uri)
    }
    if (op.kind === 'create') {
      if (created.has(op.uri)) add('duplicate-resource-target', `"${op.uri}" is created twice`, op.uri)
      if (targets.has(op.uri)) add('duplicate-resource-target', `"${op.uri}" is the target of multiple resource operations`, op.uri)
      created.add(op.uri)
      targets.add(op.uri)
      return
    }
    if (op.kind === 'delete') {
      if (sources.has(op.uri)) add('duplicate-resource-source', `"${op.uri}" is the source of multiple resource operations`, op.uri)
      sources.add(op.uri)
      deleted.add(op.uri)
      return
    }
    if (op.oldUri === op.newUri) {
      add('invalid-resource-operation', `${op.kind} source and target must differ`, op.oldUri)
    }
    if (sources.has(op.oldUri)) add('duplicate-resource-source', `"${op.oldUri}" is the source of multiple resource operations`, op.oldUri)
    if (targets.has(op.newUri)) add('duplicate-resource-target', `"${op.newUri}" is the target of multiple resource operations`, op.newUri)
    sources.add(op.oldUri)
    targets.add(op.newUri)
    movedTargets.add(op.newUri)
  })
  for (const uri of editsByUri.keys()) {
    if (deleted.has(uri)) add('edit-on-deleted-file', `text edits target deleted file "${uri}"`, uri)
    if (created.has(uri)) add('edit-on-created-file', `text edits target created file "${uri}"`, uri)
    if (movedTargets.has(uri)) add('edit-on-moved-target', `text edits target resource-operation destination "${uri}"`, uri)
  }
  return issues
}

function lineStartsOf(text: string): readonly number[] {
  const starts = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') starts.push(index + 1)
  }
  return starts
}

function lineEndOf(text: string, start: number): number {
  const newline = text.indexOf('\n', start)
  let end = newline === -1 ? text.length : newline
  if (end > start && text[end - 1] === '\r') end -= 1
  return end
}

function offsetAt(text: string, position: Position, starts: readonly number[]): number | undefined {
  const lineStart = starts[position.line]
  if (lineStart === undefined) return undefined
  const lineEnd = lineEndOf(text, lineStart)
  if (position.character > lineEnd - lineStart) return undefined
  return lineStart + position.character
}

/** 对一段文本应用一组非重叠 TextEdit；越界/重叠返回可读原因。 */
export function applyTextEdits(
  text: string,
  edits: readonly TextEdit[],
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string } {
  const starts = lineStartsOf(text)
  const resolved: { readonly start: number; readonly end: number; readonly newText: string }[] = []
  for (const edit of edits) {
    if (!isTextEdit(edit)) return { ok: false, reason: 'invalid text edit' }
    const start = offsetAt(text, edit.range.start, starts)
    const end = offsetAt(text, edit.range.end, starts)
    if (start === undefined || end === undefined) return { ok: false, reason: 'text edit range is outside the document' }
    if (end < start) return { ok: false, reason: 'text edit range is reversed' }
    resolved.push({ start, end, newText: edit.newText })
  }
  resolved.sort((left, right) => left.start - right.start || left.end - right.end)
  for (let index = 1; index < resolved.length; index += 1) {
    const previous = resolved[index - 1]
    const current = resolved[index]
    if (previous !== undefined && current !== undefined && current.start < previous.end) {
      return { ok: false, reason: 'text edits overlap' }
    }
  }
  let out = text
  for (let index = resolved.length - 1; index >= 0; index -= 1) {
    const edit = resolved[index]
    if (edit === undefined) continue
    out = out.slice(0, edit.start) + edit.newText + out.slice(edit.end)
  }
  return { ok: true, text: out }
}

/** 列出 WorkspaceEdit 触及的全部 URI（文本编辑 + 资源操作）。 */
export function workspaceEditAffectedUris(edit: WorkspaceEdit): readonly string[] {
  const out = new Set<string>()
  for (const change of edit.changes ?? []) out.add(change.uri)
  for (const operation of edit.resourceOperations ?? []) {
    for (const uri of resourceUris(operation)) out.add(uri)
  }
  return [...out]
}

/**
 * 生成预览：读取当前内容、校验版本与资源操作冲突、计算每个文件的 before/after。
 *
 * 不写任何文件；有冲突时 `ok=false` 且 `issues` 说明原因。
 */
export async function previewWorkspaceEdit(edit: WorkspaceEdit, host: WorkspaceEditHost): Promise<WorkspaceEditPreview> {
  const issues: WorkspaceEditIssue[] = [...validateWorkspaceEdit(edit)]
  const files: WorkspaceEditPreviewFile[] = []
  const affected = new Set<string>()
  if (issues.some((issue) => issue.code === 'invalid-edit' || issue.code === 'invalid-change')) {
    return { ok: false, issues, files, affected: [] }
  }
  const operations = edit.resourceOperations ?? []
  const deleted = new Set(operations.filter((operation) => operation.kind === 'delete').map((operation) => operation.uri))
  const created = new Set(operations.filter((operation) => operation.kind === 'create').map((operation) => operation.uri))

  for (const change of edit.changes) {
    affected.add(change.uri)
    const before = await host.readFile(change.uri)
    if (before === undefined) {
      issues.push({ code: 'missing-file', message: `file "${change.uri}" does not exist`, uri: change.uri })
      continue
    }
    if (change.version !== undefined && host.versionOf !== undefined) {
      const current = await host.versionOf(change.uri)
      if (current !== undefined && current !== change.version) {
        issues.push({
          code: 'version-conflict',
          message: `file "${change.uri}" is at version ${String(current)}, edit expects ${String(change.version)}`,
          uri: change.uri,
        })
        continue
      }
    }
    const applied = applyTextEdits(before, change.edits)
    if (!applied.ok) {
      issues.push({ code: 'invalid-edit', message: `cannot apply edits to "${change.uri}": ${applied.reason}`, uri: change.uri })
      continue
    }
    files.push({ uri: change.uri, kind: 'modify', before, after: applied.text })
  }

  for (const operation of operations) {
    switch (operation.kind) {
      case 'create': {
        affected.add(operation.uri)
        const exists = await host.exists(operation.uri)
        if (exists && operation.overwrite !== true) {
          issues.push({ code: 'target-exists', message: `file "${operation.uri}" already exists`, uri: operation.uri })
          continue
        }
        files.push({ uri: operation.uri, kind: 'create', after: '' })
        break
      }
      case 'delete': {
        affected.add(operation.uri)
        const before = await host.readFile(operation.uri)
        if (before === undefined) {
          issues.push({ code: 'missing-file', message: `file "${operation.uri}" does not exist`, uri: operation.uri })
          continue
        }
        files.push({ uri: operation.uri, kind: 'delete', before })
        break
      }
      case 'rename':
      case 'move': {
        affected.add(operation.oldUri)
        affected.add(operation.newUri)
        const before = await host.readFile(operation.oldUri)
        if (before === undefined) {
          issues.push({ code: 'missing-file', message: `file "${operation.oldUri}" does not exist`, uri: operation.oldUri })
          continue
        }
        const exists = await host.exists(operation.newUri)
        if (exists && operation.overwrite !== true) {
          issues.push({ code: 'target-exists', message: `file "${operation.newUri}" already exists`, uri: operation.newUri })
          continue
        }
        files.push({ uri: operation.newUri, kind: operation.kind, before, from: operation.oldUri, to: operation.newUri })
        break
      }
    }
  }
  if (deleted.size > 0 && created.size > 0) {
    for (const uri of deleted) {
      if (created.has(uri)) issues.push({ code: 'duplicate-resource-target', message: `"${uri}" is both created and deleted`, uri })
    }
  }
  return { ok: issues.length === 0, issues, files, affected: [...affected] }
}

/**
 * 原子应用：先完整预览/校验；任何冲突整体拒绝。写入失败时按日志回滚已做的步骤。
 */
export async function applyWorkspaceEdit(edit: WorkspaceEdit, host: WorkspaceEditHost): Promise<WorkspaceEditApplyResult> {
  const preview = await previewWorkspaceEdit(edit, host)
  if (!preview.ok) return { ok: false, issues: preview.issues }
  const entries: WorkspaceEditJournalEntry[] = []
  try {
    for (const change of edit.changes) {
      const before = await host.readFile(change.uri)
      if (before === undefined) throw new Error(`file "${change.uri}" disappeared before apply`)
      const applied = applyTextEdits(before, change.edits)
      if (!applied.ok) throw new Error(applied.reason)
      await host.writeFile(change.uri, applied.text)
      entries.push({ kind: 'write', uri: change.uri, before })
    }
    for (const operation of edit.resourceOperations ?? []) {
      switch (operation.kind) {
        case 'create':
          await host.createFile(operation.uri, operation.overwrite)
          entries.push({ kind: 'create', uri: operation.uri })
          break
        case 'delete': {
          const before = await host.readFile(operation.uri)
          if (before === undefined) throw new Error(`file "${operation.uri}" disappeared before delete`)
          await host.deleteFile(operation.uri, operation.recursive)
          entries.push({ kind: 'delete', uri: operation.uri, before })
          break
        }
        case 'rename':
        case 'move':
          await host.rename(operation.oldUri, operation.newUri, operation.overwrite)
          entries.push({ kind: operation.kind, from: operation.oldUri, to: operation.newUri })
          break
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const reverted = await revertWorkspaceEdit({ entries }, host)
    return {
      ok: false,
      issues: [{ code: 'apply-failed', message }],
      rolledBack: reverted.ok,
    }
  }
  return { ok: true, preview, journal: { entries } }
}

/** 按日志逆序回滚；返回是否全部成功。 */
export async function revertWorkspaceEdit(
  journal: WorkspaceEditJournal,
  host: WorkspaceEditHost,
): Promise<{ readonly ok: boolean; readonly issues: readonly WorkspaceEditIssue[] }> {
  const issues: WorkspaceEditIssue[] = []
  for (let index = journal.entries.length - 1; index >= 0; index -= 1) {
    const entry = journal.entries[index]
    if (entry === undefined) continue
    try {
      switch (entry.kind) {
        case 'write':
          await host.writeFile(entry.uri, entry.before)
          break
        case 'create':
          await host.deleteFile(entry.uri)
          break
        case 'delete':
          await host.createFile(entry.uri, true)
          await host.writeFile(entry.uri, entry.before)
          break
        case 'rename':
        case 'move':
          await host.rename(entry.to, entry.from, true)
          break
      }
    } catch (error) {
      issues.push({
        code: 'revert-failed',
        message: error instanceof Error ? error.message : String(error),
        uri: entry.kind === 'write' || entry.kind === 'create' || entry.kind === 'delete' ? entry.uri : entry.to,
      })
    }
  }
  return { ok: issues.length === 0, issues }
}

/** 便捷：把 WorkspaceEdit 的文本编辑按 URI 分组（保留版本）。 */
export function groupWorkspaceTextEdits(edit: WorkspaceEdit): readonly WorkspaceTextEdit[] {
  return edit.changes
}
