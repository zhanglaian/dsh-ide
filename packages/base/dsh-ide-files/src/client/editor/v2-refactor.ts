/**
 * 编辑器内「重构」菜单（`Mod-Alt-Shift-T` / 页签工具栏按钮）。
 *
 * 流程：
 * 1. 用当前选区（空选区 = 光标位置）向 v2 `codeActions` 请求 `only: ['refactor']`；
 *    菜单只列语言服务真实返回的重构动作（Java/jdtls 的 Extract variable / Extract
 *    method / Inline / Change signature … 由服务端按位置决定）。
 * 2. 点击一条动作：未解析动作（只有 `data`）先经 `codeAction/resolve` 拿真实
 *    `WorkspaceEdit` 或 `command`；有 edit 的动作沿用通用执行器（单文件本地
 *    dispatch 保留撤销栈，跨文件 / 资源操作走宿主 WorkspaceEdit 网关事务）。
 * 3. 命令优先走编辑器本地 keymap 命令分发，其次经宿主 `workspace/executeCommand`
 *    交给语言服务（服务端执行期间发来的 `workspace/applyEdit` 由宿主网关应用）。
 * 4. 成功后把当前文档保存到磁盘（对本地 dispatch 后的文本等待一次渲染再调用保存）；
 *    失败（服务拒绝 / 超时 / 无编辑 / 文档已变化）留在编辑器提示里。
 *
 * 纯 UI 编排：不认任何具体语言，只经 v2 Feature / 命令端口工作。
 */
import type { EditorView } from '@codemirror/view'
import { indentUnit } from '@codemirror/language'
import {
  REFACTOR_FORM_APPLY_OPERATION,
  REFACTOR_FORM_PREPARE_OPERATION,
  type LanguageServerFormField,
  type LanguageServerRefactorForm,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { editorBuffersOf } from './editor-buffers.js'
import { editorKeymapContext, executeKeymapCommand, hasKeymapCommand } from '../keymap/index.js'
import { getEditorLanguageApi } from './editor-language.js'
import { showEditorNotice } from './notice.js'
import { resolveV2EditorContext } from './v2-context.js'
import {
  applyWorkspaceEditToCodeMirror,
  callServerOperationViaV2,
  executeLspCommandViaV2,
  refreshEditorsFromPreview,
  requestCodeActionsViaV2,
  resolveRequestUri,
  resolveCodeActionViaV2,
  runCodeAction,
  type LanguageFeatureBridge,
  type V2CodeActionItem,
  type V2Range,
  type V2WorkspaceEdit,
} from './v2-features.js'

/** 打开重构菜单的参数（由编辑器 / 键位 / 页签工具栏传入）。 */
export interface EditorRefactorParams {
  readonly bridge: LanguageFeatureBridge | undefined
  readonly root: string
  readonly fileName: string
  readonly languageId: string
  readonly sessionId?: string
  readonly uri?: string
  readonly timeoutMs?: number
  /** 应用成功后保存当前文档（编辑器传入自己的保存回调）。 */
  readonly save?: () => void | Promise<void>
}

/** 菜单触发结果。 */
export type EditorRefactorOutcome = 'shown' | 'empty' | 'unavailable' | 'failed'

const REFACTOR_MENU_CLASS = 'dsh-files-v2-refactor-menu'

function viewAlive(view: EditorView): boolean {
  const dom = (view as unknown as { readonly dom?: { readonly isConnected?: boolean } }).dom
  return dom === undefined || dom.isConnected !== false
}

/** 当前选区（空选区 = 光标处的零宽范围）→ v2 Range。 */
export function selectionRangeOf(view: EditorView): V2Range {
  const { main } = view.state.selection
  const from = main.from
  const to = main.to
  const startLine = view.state.doc.lineAt(from)
  const endLine = view.state.doc.lineAt(to)
  return {
    start: { line: startLine.number - 1, character: from - startLine.from },
    end: { line: endLine.number - 1, character: to - endLine.from },
  }
}

function closeMenus(view: EditorView): void {
  for (const node of view.dom.querySelectorAll(`.${REFACTOR_MENU_CLASS}`)) node.remove()
}

function styleMenu(menu: HTMLDivElement): void {
  Object.assign(menu.style, {
    position: 'absolute',
    top: '6px',
    left: '50%',
    transform: 'translateX(-50%)',
    minWidth: '260px',
    maxWidth: '460px',
    maxHeight: '300px',
    overflow: 'auto',
    padding: '4px',
    borderRadius: '8px',
    border: '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.35))',
    background: 'var(--dsw-alias-bg-layer-2, #ffffff)',
    color: 'var(--dsw-alias-label-primary, #1f2328)',
    boxShadow: '0 8px 24px rgba(0, 0, 0, 0.18)',
    fontSize: '12px',
    zIndex: '41',
  })
}

function styleButton(button: HTMLButtonElement): void {
  Object.assign(button.style, {
    display: 'block',
    width: '100%',
    boxSizing: 'border-box',
    padding: '6px 8px',
    border: 'none',
    borderRadius: '4px',
    background: 'transparent',
    color: 'inherit',
    textAlign: 'left',
    font: 'inherit',
    cursor: 'pointer',
  })
}

function styleHeading(text: string): HTMLDivElement {
  const heading = document.createElement('div')
  heading.textContent = text
  Object.assign(heading.style, {
    padding: '4px 8px 6px',
    fontSize: '11px',
    fontWeight: '600',
    opacity: '0.7',
    textTransform: 'uppercase',
    letterSpacing: '0.04em',
  })
  return heading
}

function recordOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined
}

/** 校验 provider 返回的通用表单（不可信数据）。 */
function refactorFormOf(value: unknown): LanguageServerRefactorForm | undefined {
  const form = recordOf(value)
  if (form === undefined || typeof form.title !== 'string' || !Array.isArray(form.fields)) return undefined
  const fields: LanguageServerFormField[] = []
  for (const raw of form.fields) {
    const field = recordOf(raw)
    if (field === undefined) continue
    if (
      typeof field.id !== 'string' ||
      typeof field.label !== 'string' ||
      typeof field.value !== 'string' ||
      (field.kind !== 'text' && field.kind !== 'textarea' && field.kind !== 'select')
    ) {
      continue
    }
    const options = Array.isArray(field.options)
      ? field.options.flatMap((item) => {
          const option = recordOf(item)
          if (option === undefined || typeof option.value !== 'string' || typeof option.label !== 'string') return []
          return [{ value: option.value, label: option.label }]
        })
      : undefined
    fields.push({
      id: field.id,
      label: field.label,
      kind: field.kind,
      value: field.value,
      ...(typeof field.placeholder === 'string' ? { placeholder: field.placeholder } : {}),
      ...(options === undefined || options.length === 0 ? {} : { options }),
    })
  }
  return {
    title: form.title,
    ...(typeof form.description === 'string' ? { description: form.description } : {}),
    fields,
    ...(form.state === undefined ? {} : { state: form.state }),
  }
}

/** 当前编辑器的缩进选项（提交给 provider 用于生成 WorkspaceEdit 的格式化）。 */
function indentOptionsOf(view: EditorView): { tabSize: number; insertSpaces: boolean } {
  try {
    const unit = view.state.facet(indentUnit)
    const tabSize = typeof view.state.tabSize === 'number' && view.state.tabSize > 0 ? view.state.tabSize : 4
    return { tabSize, insertSpaces: !unit.startsWith('\t') }
  } catch {
    return { tabSize: 4, insertSpaces: true }
  }
}

/**
 * 请求当前选区 / 光标处的重构动作并弹出菜单。
 *
 * 失败与空结果都通过编辑器提示告知（带原因，不静默）；返回结果区分
 * shown / empty / unavailable / failed，便于测试与调用方。
 */
export async function openV2RefactorMenu(
  view: EditorView,
  params: EditorRefactorParams,
): Promise<EditorRefactorOutcome> {
  if (view.state.readOnly || params.bridge === undefined) return 'unavailable'
  const uri = resolveRequestUri(params.root, params.uri, params.fileName)
  if (uri === undefined) return 'unavailable'
  const text = view.state.doc.toString()
  const range = selectionRangeOf(view)
  const bridge = params.bridge
  const actionsResult = await requestCodeActionsViaV2(bridge, {
    root: params.root,
    fileName: params.fileName,
    languageId: params.languageId,
    uri,
    range,
    only: ['refactor'],
    diagnostics: [],
    document: { uri, text },
    ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
    ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
  })
  if (!actionsResult.ok) {
    if (viewAlive(view)) {
      try {
        showEditorNotice(view, `Refactor unavailable: ${actionsResult.message}`)
      } catch {
        // 纯 Node 测试没有 window：提示失败不影响返回值。
      }
    }
    return 'failed'
  }
  const actions = actionsResult.actions
  if (actions.length === 0) {
    if (viewAlive(view)) {
      try {
        showEditorNotice(view, 'No refactorings are available at the cursor or selection')
      } catch {
        // 同上。
      }
    }
    return 'empty'
  }
  if (!viewAlive(view) || typeof document === 'undefined') return 'failed'

  closeMenus(view)
  const menu = document.createElement('div')
  menu.className = REFACTOR_MENU_CLASS
  menu.setAttribute('role', 'menu')
  menu.setAttribute('aria-label', 'Refactor')
  menu.dataset.v2RefactorMenu = ''
  styleMenu(menu)
  menu.append(styleHeading('Refactor'))

  let closed = false
  const onPointerDown = (event: MouseEvent): void => {
    if (event.target instanceof Node && menu.contains(event.target)) return
    close()
  }
  const close = (focus: boolean = true): void => {
    if (closed) return
    closed = true
    view.dom.removeEventListener('mousedown', onPointerDown, true)
    menu.remove()
    if (focus && viewAlive(view)) view.focus()
  }

  const report = (message: string): void => {
    if (!viewAlive(view)) return
    try {
      showEditorNotice(view, message)
    } catch {
      // 非浏览器环境没有提示容器。
    }
  }

  const saveAfterRefactor = async (): Promise<void> => {
    if (params.save === undefined) return
    // 本地 dispatch 经 React 状态写回（CodeMirror update listener → onChange →
    // setText）；状态要到下一帧 React 提交后才进入保存读取的 ref。只等一个
    // macrotask 在真机上可能仍抢在提交之前，保存会拿旧文本 no-op。留出一帧的
    // 时间再保存，确保磁盘收到重构后的结果。
    await new Promise((resolve) => setTimeout(resolve, 50))
    try {
      await params.save()
    } catch {
      // 保存失败由宿主自己的错误提示负责，这里不影响已应用的重构结果。
    }
  }

  /** 应用一条重构 WorkspaceEdit：单文件本地 dispatch（保留撤销栈），否则走宿主事务。 */
  const applyRefactorEdit = async (edit: V2WorkspaceEdit): Promise<void> => {
    const resourceOps = edit.resourceOperations ?? []
    const uris = new Set(edit.changes.map((change) => change.uri))
    const local = resourceOps.length === 0 && uris.size <= 1 && (uris.size === 0 || uris.has(uri))
    if (local) {
      if (view.state.doc.toString() !== text) {
        throw new Error('The document changed while resolving the refactoring; nothing was applied')
      }
      const applied = applyWorkspaceEditToCodeMirror(view, edit, uri)
      if (!applied.ok) throw new Error(applied.message)
      return
    }
    if (bridge.applyWorkspaceEdit === undefined) {
      throw new Error('The host workspace edit bridge is not available')
    }
    const applied = await bridge.applyWorkspaceEdit({
      root: params.root,
      edit,
      ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
    })
    if (applied === undefined || applied.ok !== true) {
      const issues = applied !== undefined && applied.ok === false ? applied.issues : []
      const detail = issues
        .map((issue) => issue.message)
        .filter((message) => message !== '')
        .join('; ')
      throw new Error(detail === '' ? 'The host did not apply the refactoring edit' : detail)
    }
    refreshEditorsFromPreview(params.sessionId, applied.preview)
  }

  /**
   * 画出 provider 返回的通用表单（text / textarea / select）。提交时调用 apply
   * 扩展操作拿 WorkspaceEdit，再走与普通动作相同的应用与保存链路；错误留在表单里。
   */
  const openForm = (action: V2CodeActionItem, form: LanguageServerRefactorForm): void => {
    if (!viewAlive(view) || typeof document === 'undefined') return
    closeMenus(view)
    const panel = document.createElement('div')
    panel.className = REFACTOR_MENU_CLASS
    panel.dataset.v2RefactorForm = ''
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-label', form.title)
    styleMenu(panel)
    panel.append(styleHeading(form.title))
    if (form.description !== undefined) {
      const description = document.createElement('div')
      description.textContent = form.description
      Object.assign(description.style, {
        padding: '0 8px 6px',
        fontSize: '11px',
        lineHeight: '1.4',
        opacity: '0.75',
      })
      panel.append(description)
    }
    const entries: { readonly id: string; readonly control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement }[] = []
    for (const field of form.fields) {
      const label = document.createElement('label')
      label.textContent = field.label
      label.style.display = 'block'
      label.style.padding = '4px 8px'
      label.style.fontSize = '11px'
      label.style.opacity = '0.8'
      let control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
      if (field.kind === 'select') {
        const select = document.createElement('select')
        for (const option of field.options ?? []) {
          const node = document.createElement('option')
          node.value = option.value
          node.textContent = option.label
          select.append(node)
        }
        select.value = field.value
        control = select
      } else if (field.kind === 'textarea') {
        const area = document.createElement('textarea')
        area.value = field.value
        area.rows = 4
        if (field.placeholder !== undefined) area.placeholder = field.placeholder
        control = area
      } else {
        const input = document.createElement('input')
        input.type = 'text'
        input.value = field.value
        if (field.placeholder !== undefined) input.placeholder = field.placeholder
        control = input
      }
      Object.assign(control.style, {
        display: 'block',
        width: '100%',
        boxSizing: 'border-box',
        marginTop: '2px',
        padding: '4px 6px',
        font: 'inherit',
        color: 'inherit',
        background: 'transparent',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.35))',
        borderRadius: '4px',
      })
      control.dataset.v2RefactorField = field.id
      label.append(control)
      panel.append(label)
      entries.push({ id: field.id, control })
    }
    const error = document.createElement('div')
    error.dataset.v2RefactorError = ''
    error.setAttribute('role', 'alert')
    Object.assign(error.style, { padding: '4px 8px', fontSize: '11px', color: 'var(--dsw-alias-state-error-primary, #cf222e)' })
    panel.append(error)
    const row = document.createElement('div')
    row.style.display = 'flex'
    row.style.gap = '6px'
    row.style.justifyContent = 'flex-end'
    row.style.padding = '6px 8px 4px'
    const cancelButton = document.createElement('button')
    cancelButton.type = 'button'
    cancelButton.textContent = 'Cancel'
    styleButton(cancelButton)
    cancelButton.style.width = 'auto'
    const applyButton = document.createElement('button')
    applyButton.type = 'button'
    applyButton.textContent = 'Apply'
    styleButton(applyButton)
    applyButton.style.width = 'auto'
    applyButton.style.fontWeight = '600'
    row.append(cancelButton, applyButton)
    panel.append(row)
    const closeForm = (focus: boolean = true): void => {
      panel.remove()
      if (focus && viewAlive(view)) view.focus()
    }
    cancelButton.addEventListener('click', (event) => {
      event.preventDefault()
      closeForm()
    })
    panel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeForm()
        return
      }
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault()
        applyButton.click()
      }
    })
    applyButton.addEventListener('click', (event) => {
      event.preventDefault()
      void (async () => {
        if (view.state.doc.toString() !== text) {
          error.textContent = 'The document changed while editing the refactoring form. Reopen the refactor menu.'
          return
        }
        const values: Record<string, string> = {}
        for (const entry of entries) values[entry.id] = entry.control.value
        applyButton.disabled = true
        error.textContent = ''
        const result = await callServerOperationViaV2(bridge, {
          root: params.root,
          ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
          languageId: params.languageId,
          providerId: action.providerId ?? '',
          operation: REFACTOR_FORM_APPLY_OPERATION,
          input: {
            uri,
            range,
            action: {
              title: action.title,
              ...(action.kind === undefined ? {} : { kind: action.kind }),
              ...(action.command === undefined ? {} : { command: action.command }),
              ...(action.data === undefined ? {} : { data: action.data }),
            },
            state: form.state,
            values,
            options: indentOptionsOf(view),
          },
        })
        if (!result.ok) {
          applyButton.disabled = false
          error.textContent = result.failure.message
          return
        }
        const value = recordOf(result.value)
        const edit = recordOf(value?.edit)
        if (edit !== undefined && Array.isArray(edit.changes)) {
          try {
            await applyRefactorEdit(edit as unknown as V2WorkspaceEdit)
          } catch (cause) {
            applyButton.disabled = false
            error.textContent = cause instanceof Error ? cause.message : String(cause)
            return
          }
          closeForm(false)
          report(`Refactored: ${action.title}`)
          await saveAfterRefactor()
          return
        }
        applyButton.disabled = false
        error.textContent =
          typeof value?.message === 'string'
            ? value.message
            : typeof value?.error === 'string'
              ? value.error
              : 'The language server returned no edit for this refactoring'
      })()
    })
    view.dom.append(panel)
    entries[0]?.control.focus()
  }

  const runAction = async (action: V2CodeActionItem): Promise<void> => {
    if (view.state.doc.toString() !== text) {
      report('The document changed since the refactor menu opened. Reopen the refactor menu and try again.')
      return
    }
    report(`Refactoring: ${action.title}…`)
    /*
     * 需要输入的动作（如 Java Change Signature）：provider 声明了通用表单操作
     * （prepareForm / applyForm）。先 prepare；返回表单就画表单，否则回落到普通
     * 动作执行（resolve / command）。provider 不支持该操作或输入不是它的流程时
     * 静默回落，不把「没有表单」当失败。
     */
    if (
      action.edit === undefined &&
      action.command !== undefined &&
      action.providerId !== undefined &&
      bridge.serverOperation !== undefined
    ) {
      const prepared = await callServerOperationViaV2(bridge, {
        root: params.root,
        ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
        languageId: params.languageId,
        providerId: action.providerId,
        operation: REFACTOR_FORM_PREPARE_OPERATION,
        input: {
          uri,
          range,
          action: {
            title: action.title,
            ...(action.kind === undefined ? {} : { kind: action.kind }),
            ...(action.command === undefined ? {} : { command: action.command }),
            ...(action.data === undefined ? {} : { data: action.data }),
          },
        },
      })
      if (prepared.ok) {
        const value = recordOf(prepared.value)
        if (typeof value?.error === 'string') {
          report(`Refactor failed: ${value.error}`)
          return
        }
        const form = refactorFormOf(value?.form)
        if (form !== undefined) {
          openForm(action, form)
          return
        }
      } else if (prepared.failure.code !== 'unsupported' && prepared.failure.code !== 'invalid-request') {
        report(`Refactor failed: ${prepared.failure.message}`)
        return
      }
    }
    const outcome = await runCodeAction(action, {
      resolveAction: async (candidate) => {
        const resolved = await resolveCodeActionViaV2(
          bridge,
          {
            root: params.root,
            fileName: params.fileName,
            languageId: params.languageId,
            uri,
            range,
            document: { uri, text },
            diagnostics: [],
            ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
            ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
          },
          candidate,
        )
        if (!resolved.ok) throw new Error(resolved.message)
        return resolved.action
      },
      executeCommand: async (command, args, commandContext) => {
        if (hasKeymapCommand(command, args)) return executeKeymapCommand(view, command, args)
        if (commandContext?.providerId === undefined) {
          throw new Error(`No command handler is available for "${command}"`)
        }
        const result = await executeLspCommandViaV2(bridge, {
          root: params.root,
          ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
          languageId: params.languageId,
          providerId: commandContext.providerId,
          command,
          args,
        })
        if (!result.ok) throw new Error(result.failure.message)
        for (const preview of result.appliedEdits ?? []) {
          refreshEditorsFromPreview(params.sessionId, preview)
        }
        return true
      },
      canExecuteCommand: (command, args, commandContext) =>
        hasKeymapCommand(command, args) ||
        (commandContext?.providerId !== undefined && bridge.executeCommand !== undefined),
      applyEdit: async (edit) => {
        await applyRefactorEdit(edit)
        return true
      },
    })
    if (!outcome.ok) {
      report(`Refactor failed: ${outcome.message}`)
      return
    }
    report(`Refactored: ${outcome.action.title}`)
    await saveAfterRefactor()
  }

  const buttons: HTMLButtonElement[] = []
  for (const action of actions) {
    const button = document.createElement('button')
    button.type = 'button'
    button.setAttribute('role', 'menuitem')
    button.dataset.v2RefactorAction = ''
    if (action.kind !== undefined) {
      button.dataset.v2RefactorKind = action.kind
      button.title = action.kind
    }
    button.textContent = action.title
    styleButton(button)
    const resolvable = action.data !== undefined
    if (action.edit === undefined && action.command === undefined && !resolvable) {
      button.disabled = true
      button.style.cursor = 'default'
      button.style.opacity = '0.55'
      button.setAttribute('aria-disabled', 'true')
      button.title = 'This refactoring has no edit, command, or resolvable data'
    } else {
      button.addEventListener('mouseenter', () => {
        button.style.background = 'var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14))'
      })
      button.addEventListener('mouseleave', () => {
        button.style.background = 'transparent'
      })
      button.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        close(false)
        void runAction(action).catch(() => undefined)
      })
    }
    buttons.push(button)
    menu.append(button)
  }

  menu.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const enabled = buttons.filter((button) => !button.disabled)
    if (enabled.length === 0) return
    const active = document.activeElement
    const index = enabled.findIndex((button) => button === active)
    const delta = event.key === 'ArrowDown' ? 1 : -1
    const nextIndex =
      index === -1 ? (delta === 1 ? 0 : enabled.length - 1) : (index + delta + enabled.length) % enabled.length
    enabled[nextIndex]?.focus()
  })
  view.dom.addEventListener('mousedown', onPointerDown, true)
  view.dom.append(menu)
  buttons.find((button) => !button.disabled)?.focus()
  return 'shown'
}

/** 触发重构菜单所需的会话 / 文档标识。 */
export interface RefactorAtOptions {
  readonly sessionId: string
  readonly path: string
  /** 文件名（省略时从 path 取末段；v2 语言解析用）。 */
  readonly fileName?: string
  readonly timeoutMs?: number
}

/**
 * 在当前编辑器打开重构菜单：解析 v2 上下文 → 检查 `codeActions` 能力位 → 弹菜单。
 *
 * 任何不可用（语言服务未就绪 / 没有 codeActions / 没有桥）都给一句可读提示，
 * 不抛异常。保存回调从键位上下文取（CodeEditor 挂的 `onSave`）。
 */
export async function openRefactorMenuAt(view: EditorView, options: RefactorAtOptions): Promise<void> {
  const fileName = options.fileName ?? options.path.split('/').pop() ?? options.path
  const notify = (message: string): void => {
    if (!viewAlive(view)) return
    try {
      showEditorNotice(view, message)
    } catch {
      // 非浏览器环境。
    }
  }
  const api = getEditorLanguageApi()
  if (api !== undefined) {
    try {
      const status = await api.status(options.sessionId, options.path)
      if (!viewAlive(view)) return
      if (status.capabilities.codeActions !== true) {
        notify('Refactor is not supported by the current language service')
        return
      }
    } catch {
      // 状态查询失败：仍尝试请求，由宿主给可读原因。
    }
  }
  const context = await resolveV2EditorContext({
    sessionId: options.sessionId,
    path: options.path,
    fileName,
  })
  if (context === undefined) {
    notify('Refactor is not available for this file (no language service or workspace root)')
    return
  }
  const save = editorKeymapContext(view)?.onSave
  await openV2RefactorMenu(view, {
    bridge: context.bridge,
    root: context.root,
    fileName: context.fileName,
    languageId: context.languageId,
    ...(context.uri === undefined ? {} : { uri: context.uri }),
    sessionId: context.sessionId,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(save === undefined ? {} : { save }),
  })
}

/**
 * 页签工具栏入口：从已挂载的编辑器缓冲区里找当前文件的视图并打开重构菜单。
 *
 * @returns 找到编辑器并触发时为 true（异步菜单结果不阻塞）。
 */
export function openRefactorMenuForFile(sessionId: string, path: string): boolean {
  const buffers = editorBuffersOf(sessionId, path)
  const view = buffers.find((candidate) => viewAlive(candidate)) ?? buffers[0]
  if (view === undefined) return false
  void openRefactorMenuAt(view, { sessionId, path }).catch(() => undefined)
  return true
}
