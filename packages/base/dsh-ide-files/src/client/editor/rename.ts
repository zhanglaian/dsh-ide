/**
 * 编辑器内「重命名符号」（`Shift+F6`，IDEA 默认键）的交互与跨文件应用。
 *
 * 流程：
 * 1. 在光标处取当前词作为初始名；状态先查能力位 `rename`（语言未就绪也允许——
 *    提交后由宿主懒启动；失败显示可读原因）。
 * 2. 在编辑器上方弹一个小表单：Enter 确认、Esc 取消；失败时把服务端原因留在
 *    表单里（不静默关掉），期间禁用输入防重复提交。
 * 3. 成功拿回 WorkspaceEdit：
 *    - 当前已挂载的编辑器（左右栏可见的 `CodeEditor`）用 CodeMirror 事务原地
 *      应用 → 保留撤销栈、标成未保存并自动触发语言同步；
 *    - 没有挂载的文件（后台页签 / 未打开）从宿主读取全文、按同一份 LF 坐标应用，
 *      再经 `devtoolsFiles.writeText` 无条件原子写回（宿主保留原 EOL）。
 *    任一条目位置非法/重叠都整体拒绝，不应用半截重命名。
 */
import type { EditorView } from '@codemirror/view'
import { FORCE_WRITE, normalizeEol } from '../../contract.js'
import { readTextPage, writeFile } from '../api.js'
import { t } from '../locale/index.js'
import { editorBuffersOf } from './editor-buffers.js'
import type {
  EditorLanguageApi,
  EditorLanguageTextEdit,
  EditorLanguageWorkspaceEdit,
} from './editor-language.js'
import { showEditorNotice } from './notice.js'
import { applyTextEditsToText, type ResolvedTextEdit } from './rename-edits.js'

/** 编辑器内重命名交互的输入。 */
export interface RenameSymbolOptions {
  readonly sessionId: string
  readonly path: string
  readonly api: EditorLanguageApi
}

/** 表单/提示文案。 */
const WORD_CHAR = /[A-Za-z0-9_$]/u

/** 光标处（或紧邻光标前）的标识符；没有时返回空串。 */
function wordAtCaret(view: EditorView): string {
  const head = view.state.selection.main.head
  const line = view.state.doc.lineAt(head)
  const offset = head - line.from
  let start = offset
  while (start > 0 && WORD_CHAR.test(line.text[start - 1] ?? '')) start -= 1
  let end = offset
  while (end < line.text.length && WORD_CHAR.test(line.text[end] ?? '')) end += 1
  if (start === end && start > 0) {
    // 光标紧贴在词尾：取前一个词。
    while (start > 0 && WORD_CHAR.test(line.text[start - 1] ?? '')) start -= 1
  }
  return line.text.slice(start, end)
}

/** 从宿主读完整份文本（按页读，归一成 LF；限制大小避免异常大文件拖死）。 */
async function readWholeText(sessionId: string, path: string): Promise<string> {
  let text = ''
  // 宿主 `read` 的 offset 是**行号，从 1 开始**（0 会被 gateway/bad-request 拒绝）。
  let offset = 1
  const pageLines = 2000
  const maxChars = 5_000_000
  for (;;) {
    const page = await readTextPage(sessionId, path, offset, pageLines)
    text += normalizeEol(page.text)
    if (text.length > maxChars) throw new Error(`文件过大，无法应用重命名：${path}`)
    if (page.eof) break
    if (page.lines <= 0) throw new Error(`读取文件没有进展：${path}`)
    offset += page.lines
  }
  return text
}

/** 一次重命名的应用结果（不抛）。 */
export type RenameApplyResult =
  | { readonly ok: true; readonly files: number; readonly edits: number }
  | { readonly ok: false; readonly message: string }

/**
 * 把 WorkspaceEdit 应用到可见编辑器和其余磁盘文件。
 *
 * @param sessionId - 会话 id。
 * @param workspaceEdit - 宿主归一化后的跨文件文本编辑。
 * @returns 更新文件 / 编辑条数，或可读失败（已写盘的文件不回滚，消息保留原始原因）。
 */
export async function applyRenameWorkspaceEdit(
  sessionId: string,
  workspaceEdit: EditorLanguageWorkspaceEdit,
): Promise<RenameApplyResult> {
  if (workspaceEdit.changes.length === 0) return { ok: true, files: 0, edits: 0 }
  interface MountedPlan {
    readonly path: string
    readonly view: EditorView
    readonly changes: readonly ResolvedTextEdit[]
    readonly nextText: string
  }
  interface DiskPlan {
    readonly path: string
    readonly text: string
  }
  const mounted: MountedPlan[] = []
  const disk: DiskPlan[] = []
  let totalEdits = 0
  // 先只读 + 校验，全部成功后再写/改，减少半截改名的机会。
  for (const change of workspaceEdit.changes) {
    const buffers = editorBuffersOf(sessionId, change.path)
    if (buffers.length > 0) {
      for (const buffer of buffers) {
        const currentText = buffer.state.doc.toString()
        const result = applyTextEditsToText(currentText, change.edits)
        if (!result.ok) return { ok: false, message: `${change.path}：${result.message}` }
        if (result.changes.length === 0 || result.text === currentText) continue
        totalEdits += change.edits.length
        mounted.push({ path: change.path, view: buffer, changes: result.changes, nextText: result.text })
      }
      continue
    }
    let current: string
    try {
      current = await readWholeText(sessionId, change.path)
    } catch (cause) {
      return { ok: false, message: `读取 ${change.path} 失败：${cause instanceof Error ? cause.message : String(cause)}` }
    }
    const result = applyTextEditsToText(current, change.edits)
    if (!result.ok) return { ok: false, message: `${change.path}：${result.message}` }
    if (result.text === current) continue
    totalEdits += change.edits.length
    disk.push({ path: change.path, text: result.text })
  }
  try {
    for (const plan of disk) {
      await writeFile(sessionId, plan.path, plan.text, FORCE_WRITE)
    }
  } catch (cause) {
    return { ok: false, message: `写入重命名结果失败：${cause instanceof Error ? cause.message : String(cause)}` }
  }
  const changedPaths = new Set<string>()
  for (const plan of disk) changedPaths.add(plan.path)
  for (const plan of mounted) {
    if (plan.view.dom.isConnected) {
      plan.view.dispatch({
        changes: plan.changes.map((change) => ({ from: change.from, to: change.to, insert: change.insert })),
        userEvent: 'input.rename',
      })
      changedPaths.add(plan.path)
    } else {
      // 编辑器在请求期间被卸载：退化为直接写盘，避免这次编辑凭空消失。
      try {
        await writeFile(sessionId, plan.path, plan.nextText, FORCE_WRITE)
        changedPaths.add(plan.path)
      } catch {
        // 视图已卸载，回退写盘失败时由页面后续刷新；主失败会在上方返回。
      }
    }
  }
  const files = changedPaths.size
  if (files === 0 && totalEdits === 0) return { ok: true, files: 0, edits: 0 }
  return { ok: true, files: Math.max(files, 1), edits: totalEdits }
}

/** 关闭/替换当前重命名表单。 */
function removePrompt(view: EditorView): void {
  view.dom.querySelector('.dsh-files-rename-prompt')?.remove()
}

/**
 * 在光标处开始重命名（命令处理器入口，异步返回；所有失败都落在编辑器内提示）。
 *
 * @param view - 当前编辑器。
 * @param options - 会话 / 路径 / 语言 API。
 */
export async function renameSymbolAt(view: EditorView, options: RenameSymbolOptions): Promise<void> {
  const { sessionId, path, api } = options
  if (view.state.readOnly) return
  if (typeof api.rename !== 'function') {
    showEditorNotice(view, t('symbol.renameUnsupported'))
    return
  }
  const status = await api.status(sessionId, path)
  if (!view.dom.isConnected) return
  if (status.phase === 'failed') {
    showEditorNotice(view, t('symbol.renameUnavailable', { p1: status.message ?? status.phase }))
    return
  }
  if (status.capabilities.rename !== true) {
    showEditorNotice(view, t('symbol.renameUnsupported'))
    return
  }
  const initialName = wordAtCaret(view)
  if (initialName === '') {
    showEditorNotice(view, t('symbol.renameNoSymbol'))
    return
  }
  const head = view.state.selection.main.head
  const lineInfo = view.state.doc.lineAt(head)
  const line = lineInfo.number - 1
  const character = head - lineInfo.from
  removePrompt(view)

  const prompt = document.createElement('form')
  prompt.className = 'dsh-files-rename-prompt'
  prompt.setAttribute('role', 'dialog')
  prompt.setAttribute('aria-label', t('symbol.renamePrompt'))
  prompt.dataset.renamePrompt = ''
  const label = document.createElement('label')
  label.className = 'dsh-files-rename-label'
  label.htmlFor = `dsh-files-rename-input-${view.state.doc.length}-${Date.now()}`
  label.textContent = t('symbol.renamePrompt')
  const input = document.createElement('input')
  input.id = label.htmlFor
  input.className = 'dsh-files-rename-input'
  input.type = 'text'
  input.value = initialName
  input.spellcheck = false
  input.autocomplete = 'off'
  input.setAttribute('aria-label', t('symbol.renamePrompt'))
  const confirm = document.createElement('button')
  confirm.type = 'submit'
  confirm.className = 'dsh-files-rename-confirm'
  confirm.textContent = t('symbol.renameConfirm')
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.className = 'dsh-files-rename-cancel'
  cancel.textContent = t('symbol.renameCancel')
  const error = document.createElement('p')
  error.className = 'dsh-files-rename-error'
  error.setAttribute('role', 'alert')
  error.hidden = true
  const row = document.createElement('div')
  row.className = 'dsh-files-rename-row'
  row.append(label, input, confirm, cancel)
  prompt.append(row, error)
  view.dom.append(prompt)

  /** 表单还在且对应这次打开。 */
  const alive = (): boolean => prompt.isConnected
  // 鼠标点回编辑器正文 = 放弃这次输入（忙碌时忽略点击，避免把正在执行的结果丢掉）。
  const onEditorPointerDown = (event: MouseEvent): void => {
    if (input.disabled) return
    if (event.target instanceof Node && prompt.contains(event.target)) return
    close()
  }
  const close = (): void => {
    view.dom.removeEventListener('mousedown', onEditorPointerDown, true)
    prompt.remove()
    if (view.dom.isConnected) view.focus()
  }
  const setBusy = (busy: boolean): void => {
    input.disabled = busy
    confirm.disabled = busy
    cancel.disabled = busy
    confirm.textContent = busy ? t('symbol.renameWorking') : t('symbol.renameConfirm')
  }
  const showError = (message: string): void => {
    error.textContent = message
    error.hidden = false
  }
  view.dom.addEventListener('mousedown', onEditorPointerDown, true)
  cancel.addEventListener('click', () => {
    if (!input.disabled) close()
  })
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    if (!input.disabled) close()
  })
  prompt.addEventListener('submit', (event) => {
    event.preventDefault()
    if (input.disabled) return
    const newName = input.value.trim()
    if (newName === '') {
      showError(t('symbol.renameEmpty'))
      input.focus()
      return
    }
    if (newName === initialName) {
      close()
      return
    }
    error.hidden = true
    setBusy(true)
    // 提交时取最新缓冲区快照：表单打开期间若文档被外部同步改动，宿主拿到的就是当前文本。
    const snapshotAtSubmit = view.state.doc.toString()
    void api.rename(sessionId, path, line, character, newName, snapshotAtSubmit).then(
      async (outcome) => {
        if (!alive()) return
        if (!outcome.ok) {
          setBusy(false)
          showError(outcome.message || t('symbol.renameFailed'))
          input.focus()
          return
        }
        let applied: RenameApplyResult
        try {
          applied = await applyRenameWorkspaceEdit(sessionId, outcome.value)
        } catch (cause) {
          applied = { ok: false, message: cause instanceof Error ? cause.message : String(cause) }
        }
        if (!alive()) return
        if (!applied.ok) {
          setBusy(false)
          showError(applied.message)
          input.focus()
          return
        }
        if (applied.files === 0) {
          setBusy(false)
          showError(t('symbol.renameNoChanges'))
          input.focus()
          return
        }
        close()
        showEditorNotice(view, t('symbol.renameApplied', { p1: String(applied.files), p2: String(applied.edits) }))
      },
      (cause: unknown) => {
        if (!alive()) return
        setBusy(false)
        showError(cause instanceof Error ? cause.message : String(cause))
        input.focus()
      },
    )
  })
  input.focus()
  input.select()
}

/** 供测试：把一段文本按给定编辑应用（转导出，避免测试 import 内部路径）。 */
export { applyTextEditsToText, type ResolvedTextEdit, type EditorLanguageTextEdit }
