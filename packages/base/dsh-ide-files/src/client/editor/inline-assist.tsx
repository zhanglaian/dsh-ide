/**
 * Inline Assistant 的编辑器浮层（真实 UI / 网络 / 保存接线）。
 *
 * 生命周期与 `rename.ts` / `v2-refactor.ts` 一致：浮层挂在 `view.dom` 里，
 * 编辑器卸载时随之清理；`CodeEditor` 通过叶子端口 `inline-assist-port` 调
 * 清理函数（abort 在途请求 + 移除 React 根）。同一「会话 + 路径」同时只保留
 * 一个浮层/生成；结果只通过 `remote.devtoolsFiles.inlineAssist` 在宿主调模型。
 */
import type { EditorView } from '@codemirror/view'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { inlineAssistStatus, requestInlineAssist, statFile } from '../api.js'
import { t } from '../locale/index.js'
import { canSavePath, savePath } from '../view/save-registry.js'
import { editorKeymapContext } from '../keymap/editor-context.js'
import { editorBuffersOf } from './editor-buffers.js'
import {
  captureInlineTarget,
  inlineAssistCaptureText,
  listenEscapeToCancel,
  type InlineAssistViewSnapshot,
} from './inline-assist-core.js'
import {
  InlineAssistController,
  type InlineAssistBuffer,
} from './inline-assist-controller.js'
import { showEditorNotice } from './notice.js'
import { InlineAssistPanel } from './inline-assist-panel.js'
import { registerInlineAssistCloser } from './inline-assist-port.js'

export { inlineAssistStatus }

/** 打开浮层的选项。 */
export interface OpenInlineAssistOptions {
  readonly sessionId: string
  readonly path: string
  readonly languageId?: string | undefined
  /** 覆盖保存入口（默认走 `view/save-registry` 的当前保存函数）。 */
  readonly save?: (() => Promise<boolean>) | undefined
}

/** 一个打开的浮层记录。 */
interface OverlayEntry {
  readonly view: EditorView
  readonly cleanup: (focus: boolean) => void
}

/** 同一「会话 + 路径」的浮层登记表。 */
const overlays = new Map<string, OverlayEntry>()

/** 浮层键。 */
function overlayKeyOf(sessionId: string, path: string): string {
  return `${sessionId}\u0000${path}`
}

/**
 * 视图还挂着吗（真实 DOM 用 isConnected；测试桩缺省时按挂着处理）。
 *
 * @param view - 编辑器视图。
 * @returns 可操作时为 `true`。
 */
function viewAlive(view: EditorView): boolean {
  const dom = (view as unknown as { readonly dom?: { readonly isConnected?: boolean } }).dom
  return dom === undefined || dom.isConnected !== false
}

/**
 * 读取当前编辑器快照。
 *
 * @param view - 编辑器视图。
 * @returns 文档全文、主选区与只读状态。
 */
function snapshotOf(view: EditorView): InlineAssistViewSnapshot {
  return {
    document: view.state.doc.toString(),
    selection: { from: view.state.selection.main.from, to: view.state.selection.main.to },
    readOnly: view.state.readOnly,
  }
}

/**
 * 把 EditorView 包成控制器需要的缓冲区端口。
 *
 * @param view - 编辑器视图。
 * @returns 缓冲区端口。
 */
function bufferOf(view: EditorView): InlineAssistBuffer {
  return {
    get isConnected() {
      return viewAlive(view)
    },
    snapshot: () => snapshotOf(view),
    applyReplacement: (from, to, replacement) => {
      // 单个事务：只改 from..to；history() 会记录它，原生 Mod-z 可撤销。
      view.dispatch({
        changes: { from, to, insert: replacement },
        selection: { anchor: from + replacement.length },
        scrollIntoView: true,
        userEvent: 'input.inlineAssist',
      })
    },
  }
}

/**
 * 浮层根组件（订阅控制器状态）。
 *
 * @param props - 控制器。
 * @returns React 节点。
 */
function InlineAssistOverlay({ controller }: { readonly controller: InlineAssistController }): ReactNode {
  const [state, setState] = useState(controller.state)
  const [draft, setDraft] = useState(controller.state.instruction)
  const inputRef = useRef<HTMLInputElement | null>(null)
  useEffect(
    () =>
      controller.subscribe((next) => {
        setState(next)
        if (next.phase === 'prompt' || next.phase === 'error') setDraft(next.instruction)
      }),
    [controller],
  )
  useEffect(() => {
    if (state.phase === 'prompt' || state.phase === 'error') inputRef.current?.focus()
  }, [state.phase])
  /*
   * Esc 的 document 级兜底：点「生成」后输入框被禁用，焦点可能落到页面 body，
   * 只靠浮层根节点上的 onKeyDown 收不到键盘事件（真实浏览器验收发现 Esc 无法
   * 取消生成）。浮层挂载期间由这里统一兜底；浮层内的 keyDown 仍会先处理并
   * stopPropagation，不会重复触发。
   */
  useEffect(
    () => listenEscapeToCancel(document, () => controller.cancel()),
    [controller],
  )
  return (
    <InlineAssistPanel
      state={state}
      draft={draft}
      inputRef={inputRef}
      onDraftChange={setDraft}
      onGenerate={() => {
        void controller.start(draft)
      }}
      onApply={() => {
        void controller.apply()
      }}
      onCancel={() => {
        controller.cancel()
      }}
    />
  )
}

/**
 * 在某个编辑器视图中打开 Inline Assistant 浮层。
 *
 * @param view - 当前编辑器。
 * @param options - 文档身份、语言与保存覆盖。
 * @returns 浮层已打开（或已为同一文件打开）时为 `true`；无选区/只读等返回 `false` 并提示。
 */
export function openInlineAssistForView(
  view: EditorView,
  options: OpenInlineAssistOptions,
): boolean {
  const { sessionId, path } = options
  if (!viewAlive(view)) return false
  const key = overlayKeyOf(sessionId, path)
  const existing = overlays.get(key)
  if (existing !== undefined) {
    if (existing.view === view || viewAlive(existing.view)) return true
    existing.cleanup(false)
    overlays.delete(key)
  }

  // 打开前先校验一次：只读/无选区（空行）/无身份直接给本地化提示，不弹空浮层。
  const captured = captureInlineTarget({
    snapshot: snapshotOf(view),
    sessionId,
    path,
    languageId: options.languageId ?? editorLanguageId(view),
  })
  if (!captured.ok) {
    showEditorNotice(view, inlineAssistCaptureText(captured.code))
    return false
  }

  const host = document.createElement('div')
  host.className = 'dsh-files-inline-assist-host'
  view.dom.append(host)

  let cleaned = false
  let controller: InlineAssistController
  let root: Root
  const cleanup = (focus: boolean): void => {
    if (cleaned) return
    cleaned = true
    if (overlays.get(key)?.view === view) overlays.delete(key)
    controller.dispose()
    host.remove()
    queueMicrotask(() => {
      try {
        root.unmount()
      } catch {
        // 根已经卸载（切页签 / 重复清理）时忽略。
      }
    })
    if (focus && viewAlive(view)) {
      try {
        view.focus()
      } catch {
        // 非浏览器环境 / 已销毁视图。
      }
    }
  }

  const save = options.save ??
    (async () => {
      if (!canSavePath(sessionId, path)) {
        throw new Error('No save entry is registered for this file')
      }
      return savePath(sessionId, path)
    })

  controller = new InlineAssistController({
    sessionId,
    path,
    languageId: options.languageId ?? editorLanguageId(view),
    capture: () => (viewAlive(view) ? snapshotOf(view) : undefined),
    buffers: () => {
      const views = [...editorBuffersOf(sessionId, path)]
      if (!views.includes(view)) views.push(view)
      return views.map(bufferOf)
    },
    request: (targetSession, targetPath, request, signal) =>
      requestInlineAssist(targetSession, targetPath, request, signal),
    statFile: (targetSession, targetPath) => statFile(targetSession, targetPath),
    save,
    onApplied: () => {
      cleanup(true)
      showEditorNotice(view, t('inlineAssist.applied'))
    },
    onClose: () => {
      cleanup(true)
    },
  })
  root = createRoot(host)
  root.render(<InlineAssistOverlay controller={controller} />)
  overlays.set(key, { view, cleanup })
  return true
}

/**
 * 从编辑器视图的键位上下文取语言 id。
 *
 * @param view - 编辑器视图。
 * @returns 语言 id 或 undefined。
 */
function editorLanguageId(view: EditorView): string | undefined {
  return editorKeymapContext(view)?.languageId
}

/**
 * 工具栏入口：按「会话 + 路径」找到当前挂载的编辑器并打开浮层。
 *
 * 分栏时优先焦点栏的视图；没有焦点信息时取第一个连接中的视图。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @param options - 可选保存覆盖与语言 id。
 * @returns 找到编辑器并打开（或复用）时为 `true`。
 */
export function openInlineAssistForFile(
  sessionId: string,
  path: string,
  options: {
    readonly save?: (() => Promise<boolean>) | undefined
    readonly languageId?: string | undefined
  } = {},
): boolean {
  const buffers = editorBuffersOf(sessionId, path).filter((candidate) => viewAlive(candidate))
  const focused = buffers.find((candidate) => candidate.hasFocus)
  const view = focused ?? buffers[0]
  if (view === undefined) return false
  return openInlineAssistForView(view, {
    sessionId,
    path,
    ...(options.languageId === undefined ? {} : { languageId: options.languageId }),
    ...(options.save === undefined ? {} : { save: options.save }),
  })
}

// 供 CodeEditor 卸载时通过叶子端口调用。
registerInlineAssistCloser((view) => {
  for (const entry of [...overlays.values()]) {
    if (entry.view === view) entry.cleanup(false)
  }
  for (const [key, entry] of [...overlays.entries()]) {
    if (!viewAlive(entry.view)) {
      entry.cleanup(false)
      overlays.delete(key)
    }
  }
})
