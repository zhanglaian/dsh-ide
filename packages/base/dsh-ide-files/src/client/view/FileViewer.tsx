/**
 * **文件查看器** —— 内容区页签（`chrome: 'tab'`）与侧边栏兜底视图（`'inline'`）
 * 共用的主体。
 *
 * ## 默认只有内容区那一处
 *
 * 平台的 `conversation.view` 页签条**只在会话非空白时出现**
 * （`ConversationSessionHeader` 里 `showTabs = !hideChrome && tabs.length > 1`，
 * 而空白会话整个标题栏都不渲染）。空白会话下我们**不**把视图内联画进侧边栏 ——
 * 用户实拍否掉了那版（"点击打开会覆盖文件 …… 你要用原来官方那套"），改成调平台的
 * `openResource` 在**右栏新开一个页签**（见 `tabs/resource.ts`）。
 *
 * `chrome: 'inline'` 因此只剩**兜底**一种用途：页签注入面缺失（`useTabInfo` 读不到）
 * 时，面板退回内联视图，总比"点文件什么都不发生"好。
 *
 * `chrome` 参数只影响标题栏的密度和"关闭"按钮在不在，正文完全一样。
 *
 * ## 视图模式（源码 / 预览）
 *
 * Markdown 和 HTML 有双视图。初始值由 `initialViewMode()` 决定（`.md` 默认预览），
 * 用户可以切。切换**不重新载入** —— 同一份文本喂给两个渲染器。
 *
 * 编辑器里改的内容会**立刻反映到预览**（VSCode 同款）：预览吃的是
 * `state.text`（当前草稿），不是 `state.saved`（磁盘版本）。
 *
 * ## 脏关闭守卫
 *
 * 有未保存改动时点关闭 → 就地弹一条确认条，给三条路：
 * **保存并关闭 / 放弃并关闭 / 取消**。绝不静默丢弃 —— 页签被替换
 * （单击另一个文件）时也一样会走这个守卫，因为那时组件会 unmount，
 * 我们在 `useEffect` 清理里把"有脏内容"这件事**告诉 store**，由 store 拦下替换。
 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { baseName, isHtml, previewKindOf, type FilesCaps, type FilesInlineAssistStatus } from '../../contract.js'
import { fileUrl, inlineAssistStatus } from '../api.js'
import { t } from '../locale/index.js'
import type { FileTarget } from '../tabs/store.js'
import { CodeEditor } from '../editor/CodeEditor.js'
import { editorTargets, openExternal } from './open-with.js'
import { useEditorDebugApi } from '../editor/debug-api.js'
import { useEditorRunApi } from '../editor/run-api.js'
import { useEditorTestApi } from '../editor/test-api.js'
import { useEditorLanguageApi, useEditorLanguageRevision } from '../editor/editor-language.js'
import { languageProviderSummary } from '../editor/v2-providers.js'
import { v2LanguageIdForFile } from '../editor/v2-context.js'
import { openRefactorMenuForFile } from '../editor/v2-refactor.js'
import { openHierarchyForFile } from '../editor/v2-hierarchy.js'
import { openSafeDeleteForFile } from '../editor/v2-safe-delete.js'
import { openInlineAssistForFile } from '../editor/inline-assist.js'
import { HtmlPreview } from './HtmlPreview.js'
import { JsonlPreview } from './JsonlPreview.js'
import { MarkdownPreview } from './MarkdownPreview.js'
import { MermaidPreview } from './Mermaid.js'
import { MediaPreview } from './MediaPreview.js'
import { PagedPreview, formatBytes } from './PagedPreview.js'
import { initialViewMode, useFileDoc } from './document.js'
import {
  readEditorPreviewMode,
  readEditorWordWrap,
  subscribeEditorPreferences,
  writeEditorPreference,
} from '../prefs.js'
import { OfficePreview } from './OfficePreview.js'
import { SheetPreview } from './SheetPreview.js'
import { Breadcrumb, IconButton, Spinner, TextButton } from './ui.js'
import {
  IconCloseOutlineMedium,
  IconBranchOutlineMedium,
  IconClockOutlineMedium,
  IconCodeOutlineMedium,
  IconDownloadOutlineMedium,
  IconLayersOutlineMedium,
  IconRefreshOutlineMedium,
  IconRightUpOutlineMedium,
  IconSparkleRegular,
  IconTrashOutlineMedium,
  IconWrapLinesOutlineMedium,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { IconPreview, IconSave } from './icons.js'
import { LocalHistoryDialog } from './LocalHistoryDialog.js'

/** 查看器 props。 */
export interface FileViewerProps {
  /** 要看的文件。 */
  readonly target: FileTarget
  /** 生效配置。 */
  readonly caps: FilesCaps
  /** `'tab'` = 内容区页签；`'inline'` = 侧边栏内联。 */
  readonly chrome: 'tab' | 'inline'
  /** 关闭（只在 `chrome === 'tab'` 时给）。 */
  readonly onClose?: (() => void) | undefined
  /** 打开另一个文件。 */
  readonly onOpenPath: (path: string, mode: 'single' | 'pin', line?: number) => void
  /** 草稿状态变化（`true` = 有未保存改动）。 */
  readonly onDirtyChange?: ((dirty: boolean) => void) | undefined
  /** 首次改动（预览标签自动固定用）。 */
  readonly onFirstChange?: (() => void) | undefined
  /**
   * 动作按钮还没落到页签条上时，要不要退回自己画一行 head。
   *
   * 单栏时默认 `true`（避免按钮闪一下不见）。**分栏里非焦点那一栏传 `false`** ——
   * 那一栏没有动作按钮（按钮属于焦点栏），要是还退回画 head，就会冒出一行
   * 用户已经明确要求删掉的面包屑。
   */
  readonly fallbackHead?: boolean | undefined
  /**
   * 动作按钮的**落点**（DOM 节点）。
   *
   * 内容区页签模式下，`FileGroupBody` 在编辑器页签条的右端留了一个空 div，
   * 我们把这些按钮 **portal** 进去 —— 于是布局是 VSCode 那样"左边文件页签、
   * 右边动作按钮"，而按钮要用的文档状态（折行 / 脏 / 保存中 / 分页）仍然留在
   * 本组件里，不用把整个 `useDocument` 提到组上去。
   *
   * `undefined` / `null`（还没挂载完）时按钮退回查看器自己的 head，不会消失。
   */
  readonly actionsHost?: HTMLElement | null | undefined
}

/**
 * 渲染一个文件。
 *
 * @param props - 见 {@link FileViewerProps}。
 * @returns 查看器。
 */
export function FileViewer(props: FileViewerProps): ReactNode {
  const { target, caps, chrome } = props
  /**
   * 光标行（票 18）：外部编辑器模板要带行号，来源 = 编辑器当前光标行；
   * 拿不到就省略（不猜 1，避免"打开到第一行"的假定位）。
   */
  const [cursorLine, setCursorLine] = useState<number | undefined>(undefined)
  const [editorsOpen, setEditorsOpen] = useState(false)
  const { state, actions } = useFileDoc(target, caps)
  const debugApi = useEditorDebugApi()
  const runApi = useEditorRunApi()
  const testApi = useEditorTestApi()
  const languageApi = useEditorLanguageApi()
  // 语言表 / provider 目录变化后重算「重构」按钮是否可用（v2 codeActions 能力位）。
  useEditorLanguageRevision()
  // 自动折行与默认打开方式来自「IDE 配置 → 编辑器 → 编辑器偏好」，也可以直接
  // 在查看器标题栏切折行；两者读写 localStorage 的同一个偏好，订阅后实时同步。
  const wrap = useSyncExternalStore(
    subscribeEditorPreferences,
    () => readEditorWordWrap(caps.wordWrap),
    () => caps.wordWrap,
  )
  const previewMode = useSyncExternalStore(
    subscribeEditorPreferences,
    () => readEditorPreviewMode(caps.previewMode),
    () => caps.previewMode,
  )
  const [mode, setMode] = useState<'source' | 'preview'>(() =>
    initialViewMode(target.path, { ...caps, previewMode }),
  )
  const [closing, setClosing] = useState(false)
  /** 本地历史弹窗是否打开。 */
  const [historyOpen, setHistoryOpen] = useState(false)
  /**
   * "重新渲染"的次数（Office / 表格专用）。
   *
   * 页签头的刷新按钮对这两类**有意义**：文件可能在别处被改过，重新读一次文本
   * 拿不到新内容（Office 读的是转换结果，表格读的是字节），得让渲染器重新跑一次。
   */
  const [docReload, setDocReload] = useState(0)
  /** Inline Assistant 可用性（配置开关 + 宿主是否挂载 ctx.llm）。 */
  const [inlineStatus, setInlineStatus] = useState<FilesInlineAssistStatus | undefined>(undefined)

  // 换文件：视图模式回到该文件的默认值。
  useEffect(() => {
    setMode(initialViewMode(target.path, { ...caps, previewMode }))
  }, [target.sessionId, target.path, target.seq, caps])

  // 换文件时关掉本地历史弹窗（它属于上一个文件）。
  useEffect(() => {
    setHistoryOpen(false)
  }, [target.sessionId, target.path, target.seq])

  // Inline Assistant 可用性：拉不到（旧宿主/服务未就绪）时按可用处理，点击后由请求结果解释。
  useEffect(() => {
    let alive = true
    void inlineAssistStatus().then(
      (status) => {
        if (alive) setInlineStatus(status)
      },
      () => {
        if (alive) setInlineStatus(undefined)
      },
    )
    return () => {
      alive = false
    }
  }, [target.sessionId])

  // 把脏状态报上去（store 用它拦下"替换预览标签"和"关闭"）。
  const onDirtyChange = props.onDirtyChange
  useEffect(() => {
    onDirtyChange?.(state.dirty)
  }, [state.dirty, onDirtyChange])

  // 卸载时清掉脏标记（页签没了）。
  useEffect(() => {
    return () => {
      onDirtyChange?.(false)
    }
  }, [onDirtyChange])

  const save = useCallback(() => {
    void actions.save()
  }, [actions])

  // 测试 gutter 按磁盘发现：文件载入 / 保存完成后重新请求当前文件的测试。
  // 只在磁盘文本稳定（干净）时刷新；未保存的草稿不能拿来跑测试。
  useEffect(() => {
    if (testApi === undefined || state.dirty || state.render.kind !== 'text') return
    try {
      // force：文件刚加载 / 保存的刷新不能被「挂载探测还在进行中」吞掉。
      testApi.refresh(target.sessionId, target.path, true)
    } catch {
      // 发现失败不影响编辑；gutter 保持空 / 上次结果。
    }
  }, [testApi, target.sessionId, target.path, state.render.kind, state.saved, state.dirty])

  const toggleWrap = useCallback(() => {
    writeEditorPreference('wordWrap', !wrap)
  }, [wrap])

  const name = baseName(target.path)
  const v2LanguageId = v2LanguageIdForFile(name)
  const canRefactor =
    languageApi !== undefined &&
    v2LanguageId !== undefined &&
    languageProviderSummary(v2LanguageId).features.codeActions === true
  // ★ 类型判定**只有一处**：`contract.ts` 的 `previewKindOf`（见那里的类型表与
  //   "不要脱离官方太远"的取舍说明）。这里不再各自写正则 —— 两份判定迟早分叉。
  const kind = previewKindOf(name)
  const markdown = kind === 'markdown'
  const mermaidFile = kind === 'mermaid'
  const jsonl = kind === 'jsonl'
  const html = kind === 'html'
  const office = kind === 'office'
  const sheet = kind === 'sheet'
  // 源码 / 预览双视图只给"文本类的特殊预览"：图片和 PDF 没有源码可看。
  const toggleable = markdown || html || mermaidFile || jsonl
  const render = state.render
  /** 本地历史入口：文本类（含 HTML 来源）文件都可用，与语言服务无关。 */
  const historyAvailable = (render.kind === 'text' && !render.paged) || render.kind === 'html'
  /** 当前正文是否真的挂着可编辑的 CodeEditor（预览/分页/媒体没有编辑器）。 */
  const codeEditorShown =
    render.kind === 'html'
      ? mode === 'source'
      : render.kind === 'text' && !render.paged && (!toggleable || mode === 'source')
  const inlineUnavailable =
    inlineStatus !== undefined && (!inlineStatus.enabled || !inlineStatus.available)

  /** 正文。 */
  const body = useMemo<ReactNode>(() => {
    /*
     * ★ Office 排在最前面：它**不读文本字节**，走的是平台转换服务
     *   （`remote.officeToPdf.render` → PDF → iframe），所以不该等 `useFileDoc`
     *   那次注定 `not-text` 的读取，也不该显示那次读取的失败。
     *
     * ★ 表格紧跟其后，理由相同但数据来源不同：它在浏览器里解析字节
     *   （官方 Excel 预览的做法），同样不该先闪一次"载入中"。
     */
    if (office) return <OfficePreview target={target} reloadToken={docReload} />
    if (sheet) return <SheetPreview target={target} reloadToken={docReload} />
    if (render.kind === 'loading') {
      return (
        <div className="dsh-files-empty">
          <Spinner />
          <p>{t('preview.loading')}</p>
        </div>
      )
    }
    if (render.kind === 'error') {
      return (
        <div className="dsh-files-empty">
          <p className="dsh-files-error">{render.message}</p>
          <TextButton label={t('common.retry')} onClick={actions.reload} />
        </div>
      )
    }
    if (render.kind === 'media') {
      return <MediaPreview target={target} bytes={state.bytes} />
    }
    if (render.kind === 'html') {
      if (mode === 'preview') return <HtmlPreview target={target} />
      return (
        <CodeEditor
          value={state.text}
          fileName={name}
          sessionId={target.sessionId}
          path={target.path}
          readOnly={false}
          wrap={wrap}
          onChange={actions.setText}
          onSave={save}
          onCursorLine={setCursorLine}
          run={
            runApi === undefined ? undefined : { api: runApi, sessionId: target.sessionId, path: target.path }
          }
          test={
            testApi === undefined
              ? undefined
              : {
                  api: testApi,
                  sessionId: target.sessionId,
                  path: target.path,
                  save: actions.save,
                }
          }
          language={
            languageApi === undefined
              ? undefined
              : { api: languageApi, sessionId: target.sessionId, path: target.path }
          }
          debug={
            debugApi === undefined
              ? undefined
              : { api: debugApi, sessionId: target.sessionId, path: target.path }
          }
          onFirstChange={props.onFirstChange}
        />
      )
    }
    if (render.kind === 'binary') {
      return (
        <div className="dsh-files-empty">
          <p>{t('preview.binary')}</p>
          {render.bytes === undefined ? null : <p className="dsh-files-muted">{formatBytes(render.bytes)}</p>}
          <a className="dsh-files-btn" href={fileUrl(target.sessionId, target.path, true)} download>
            {t('preview.download')}
          </a>
        </div>
      )
    }
    // render.kind === 'text'
    if (render.paged) return <PagedPreview target={target} caps={caps} />
    if (mode === 'preview') {
      if (markdown) {
        return <MarkdownPreview target={target} text={state.text} onOpenPath={props.onOpenPath} />
      }
      if (mermaidFile) {
        // 图 id 必须随内容变：Mermaid 内部按 id 缓存，同 id 重渲染会复用旧图。
        return <MermaidPreview text={state.text} id={`mmd-${String(state.text.length)}`} />
      }
      if (jsonl) return <JsonlPreview text={state.text} />
    }
    return (
      <CodeEditor
        value={state.text}
        fileName={name}
        sessionId={target.sessionId}
        path={target.path}
        readOnly={false}
        wrap={wrap}
        onChange={actions.setText}
        onSave={save}
        onCursorLine={setCursorLine}
        onFirstChange={props.onFirstChange}
        debug={
          debugApi === undefined
            ? undefined
            : { api: debugApi, sessionId: target.sessionId, path: target.path }
        }
        run={
          runApi === undefined ? undefined : { api: runApi, sessionId: target.sessionId, path: target.path }
        }
        test={
          testApi === undefined
            ? undefined
            : {
                api: testApi,
                sessionId: target.sessionId,
                path: target.path,
                save: actions.save,
              }
        }
        language={
          languageApi === undefined
            ? undefined
            : { api: languageApi, sessionId: target.sessionId, path: target.path }
        }
      />
    )
  }, [render, mode, markdown, mermaidFile, jsonl, office, sheet, docReload, wrap, state.text, state.bytes, target, caps, save, actions, name, props.onOpenPath, props.onFirstChange, debugApi, runApi, testApi, languageApi])

  /** 点关闭：有脏内容就先问。 */
  const requestClose = useCallback(() => {
    if (state.dirty) {
      setClosing(true)
      return
    }
    props.onClose?.()
  }, [state.dirty, props])

  /*
   * ★ 这里**不再**处理 `Ctrl/Cmd+S`。
   *
   *   原来查看器挂了一个 `onKeyDown`，CodeMirror 自己也绑了 `Mod-s` —— 两处都
   *   会响应同一次按键（CodeMirror 只 `preventDefault`，不 `stopPropagation`），
   *   于是一次 `Ctrl+S` 发两次写盘请求。旧版本因此每次保存都撞出"文件被别处改过"
   *   的冲突条（第二次必然带着刚被第一次改掉的版本号）。
   *
   *   现在按键统一由 `view/save-shortcut.ts` 在**捕获阶段**接住：它既挡住了
   *   CodeMirror 的 keymap，也挡住了浏览器的"网页另存为"原生对话框，而且
   *   焦点在页签条 / 预览 / 状态栏上时同样生效（VSCode 就是这样）。
   */

  /**
   * 动作按钮。抽出来是因为它有两个落点：内容区里 portal 进页签条右端
   * （VSCode 布局），侧边栏内联时退回查看器自己的 head。
   */
  /**
   * 外部编辑器条目（票 18）：模板自带 `${line}`（IDEA/Cursor/Zed 等）。
   * 绝对路径需要工作区根；根未知时整块不渲染（拼不出正确 URI 的菜单点了只会静默失败）。
   */
  const editorMenu =
    target.root === '' || target.path === ''
      ? null
      : editorTargets(target.root.endsWith('/') ? `${target.root}${target.path}` : `${target.root}/${target.path}`, cursorLine)

  const actionButtons = (
    <>
      {codeEditorShown ? (
        <IconButton
          label={inlineUnavailable ? t('inlineAssist.unavailable') : t('inlineAssist.toolbar')}
          disabled={inlineUnavailable}
          onClick={() => {
            openInlineAssistForFile(target.sessionId, target.path)
          }}
        >
          <IconSparkleRegular size={14} />
        </IconButton>
      ) : null}
      {canRefactor && render.kind === 'text' && !render.paged ? (
        <IconButton
          label={t('keymap.editor.refactor')}
          onClick={() => {
            openRefactorMenuForFile(target.sessionId, target.path)
          }}
        >
          <IconCodeOutlineMedium size={14} />
        </IconButton>
      ) : null}
      {render.kind === 'text' && !render.paged ? (
        <>
          <IconButton
            label={t('editor.callHierarchy')}
            onClick={() => {
              openHierarchyForFile(target.sessionId, target.path, 'call')
            }}
          >
            <IconBranchOutlineMedium size={14} />
          </IconButton>
          <IconButton
            label={t('editor.typeHierarchy')}
            onClick={() => {
              openHierarchyForFile(target.sessionId, target.path, 'type')
            }}
          >
            <IconLayersOutlineMedium size={14} />
          </IconButton>
          <IconButton
            label={t('editor.safeDelete')}
            onClick={() => {
              openSafeDeleteForFile(target.sessionId, target.path)
            }}
          >
            <IconTrashOutlineMedium size={14} />
          </IconButton>
        </>
      ) : null}
      {historyAvailable ? (
        <IconButton
          label={t('editor.localHistory')}
          active={historyOpen}
          onClick={() => {
            setHistoryOpen(true)
          }}
        >
          <IconClockOutlineMedium size={14} />
        </IconButton>
      ) : null}
      {toggleable ? (
        <IconButton
          label={mode === 'preview' ? t('markdown.source') : t('markdown.preview')}
          active={mode === 'preview'}
          onClick={() => {
            setMode((previous) => (previous === 'preview' ? 'source' : 'preview'))
          }}
        >
          {mode === 'preview' ? <IconPreview size={14} /> : <IconCodeOutlineMedium size={14} />}
        </IconButton>
      ) : null}
      {render.kind === 'text' && !render.paged ? (
        <IconButton label={wrap ? t('editor.noWrap') : t('editor.wrap')} active={wrap} onClick={toggleWrap}>
          <IconWrapLinesOutlineMedium size={14} />
        </IconButton>
      ) : null}
      <IconButton
        label={t('editor.reload')}
        onClick={() => {
          // Office / 表格的重载是"重新渲染"，不是"重读文本"。
          if (office || sheet) setDocReload((previous) => previous + 1)
          actions.reload()
        }}
        disabled={render.kind === 'loading'}
      >
        <IconRefreshOutlineMedium size={14} />
      </IconButton>
      <IconButton
        label={state.saving ? t('editor.saving') : t('editor.save')}
        onClick={save}
        disabled={!state.dirty || state.saving || render.kind !== 'text' || render.paged}
      >
        <IconSave size={14} />
      </IconButton>
      {editorMenu === null ? null : (
        <span className="dsh-files-file-menu">
          <IconButton
            label={t('openwith.title')}
            active={editorsOpen}
            onClick={() => setEditorsOpen((previous) => !previous)}
          >
            <IconRightUpOutlineMedium size={14} />
          </IconButton>
          {editorsOpen ? (
            <span className="dsh-files-file-menu-list" role="menu">
              {editorMenu.map((editor) => (
                <button
                  key={editor.id}
                  type="button"
                  role="menuitem"
                  className="dsh-files-file-menu-item"
                  onClick={() => {
                    openExternal(editor.url)
                    setEditorsOpen(false)
                  }}
                >
                  {editor.label}
                </button>
              ))}
            </span>
          ) : null}
        </span>
      )}
      <a
        className="dsh-files-icon"
        title={t('preview.download')}
        aria-label={t('preview.download')}
        href={fileUrl(target.sessionId, target.path, true)}
        download
      >
        <IconDownloadOutlineMedium size={14} />
      </a>
      {chrome === 'tab' && props.onClose !== undefined ? (
        <IconButton label={t('tab.close')} onClick={requestClose}>
          <IconCloseOutlineMedium size={14} />
        </IconButton>
      ) : null}
    </>
  )
  // 落点有了就 portal 过去；没有（侧边栏内联 / 落点还没挂载）就画在自己的 head 里。
  const actionsHost = props.actionsHost
  const actionsAtHost = actionsHost !== undefined && actionsHost !== null

  return (
    <div
      className="dsh-files-viewer"
      data-files-chrome={chrome}
      /*
       * ★ 文件身份挂在 DOM 上：全局 `Ctrl+S`（`view/save-shortcut.ts`）在 React 树
       *   之外，只能从 DOM 读出"现在这个可见的编辑器是哪一份文档"，再按
       *   `sessionId + path` 从保存登记表里取出保存函数。分栏时优先取焦点栏
       *   （`.dsh-files-group-pane[data-files-pane="active"]` 里的那个）。
       */
      data-files-session={target.sessionId}
      data-files-path={target.path}
    >
      {/*
       * ★ 内容区页签模式下**不画这一行**。
       *
       *   用户拿实拍圈出面包屑那一行说"这个要去掉"。去掉之后内容区只剩两行：
       *   页签条（左页签 + 右动作）→ 正文，和 VSCode 的编辑器一致。
       *
       *   面包屑本来承担的两件事都还在：
       *     · 文件身份 —— 页签上写着（`FileTypeIcon` + 文件名）；
       *     · 未保存状态 —— 页签右端变成**圆点**（见 `GroupTab`），
       *       底部的状态栏也照旧写"未保存 / 已保存"。
       *
       *   侧边栏内联模式（`chrome === 'inline'`）**保留**这一行：那边没有页签条，
       *   动作按钮和标题都只能挂在这里。落点还没就绪的那一帧也退回这里，
       *   免得按钮闪一下不见。
       */}
      {chrome !== 'tab' || (!actionsAtHost && props.fallbackHead !== false) ? (
        <div className="dsh-files-viewer-head">
          <Breadcrumb root={target.root} path={target.path} />
          {state.dirty ? <span className="dsh-files-dot" title={t('editor.unsaved')} /> : null}
          {actionsAtHost ? null : (
            <>
              <span className="dsh-files-spacer" />
              {actionButtons}
            </>
          )}
        </div>
      ) : null}
      {actionsAtHost ? createPortal(actionButtons, actionsHost) : null}

      {closing ? (
        <div className="dsh-files-banner is-warn">
          <span>{t('editor.dirty.body')}</span>
          <span className="dsh-files-spacer" />
          <TextButton
            label={t('editor.dirty.confirm')}
            primary
            onClick={() => {
              // 只有**真的写成功**才关。保存失败（版本冲突 / 宿主报错）时留在原地，
              // 上面那条冲突/错误提示条会接手说明情况 —— 失败还照关就是把改动丢了。
              void actions.save().then((saved) => {
                if (!saved) return
                setClosing(false)
                props.onClose?.()
              })
            }}
          >
            {t('editor.dirty.confirm')}
          </TextButton>
          <TextButton
            label={t('editor.discard')}
            onClick={() => {
              setClosing(false)
              props.onClose?.()
            }}
          >
            {t('editor.discard')}
          </TextButton>
          <TextButton label={t('editor.dirty.cancel')} onClick={() => setClosing(false)}>
            {t('editor.dirty.cancel')}
          </TextButton>
        </div>
      ) : null}

      {state.notice === undefined ? null : (
        <div className="dsh-files-banner is-error">
          <span>{state.notice}</span>
          <span className="dsh-files-spacer" />
          <TextButton label={t('common.close')} onClick={actions.dismissNotice}>
            {t('common.close')}
          </TextButton>
        </div>
      )}

      <div className="dsh-files-viewer-body">{body}</div>

      <div className="dsh-files-viewer-foot">
        <span className="dsh-files-muted">
          {render.kind === 'text' && !render.paged ? `${String(state.text.split('\n').length)} 行` : ''}
        </span>
        <span className="dsh-files-spacer" />
        {state.bytes === undefined ? null : <span className="dsh-files-muted">{formatBytes(state.bytes)}</span>}
        {state.eol === undefined ? null : <span className="dsh-files-muted">{state.eol.toUpperCase()}</span>}
        <span className="dsh-files-muted">
          {state.saving
            ? t('editor.saving')
            : state.dirty
              ? t('editor.unsaved')
              : state.savedAt === undefined
                ? ''
                : t('editor.saved')}
        </span>
      </div>

      {historyOpen ? (
        <LocalHistoryDialog
          sessionId={target.sessionId}
          path={target.path}
          currentText={state.text}
          onClose={() => {
            setHistoryOpen(false)
          }}
          onRestored={actions.reload}
        />
      ) : null}
    </div>
  )
}
