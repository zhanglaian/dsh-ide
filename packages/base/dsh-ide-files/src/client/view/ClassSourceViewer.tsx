/**
 * **JDK / 依赖 jar 类源码的只读文档页**（`jdt` 提供者正文，旧 `ClassSourceViewer` 的 v2 版）。
 *
 * 内容装配（取正文 → 加载 / 失败态 → 重试 / 下载源码）在这里；读 jdtls 源码、
 * 权限判定与超时都在宿主 `POST /devtools-languages/document`（正文走
 * `java/classFileContents`，服务端声明了 LSP 3.18 能力时降级
 * `workspace/textDocumentContent`）。
 *
 * 版面（标题 / 来源副标题 / 只读徽标 / 行号 / Java 语法高亮 / `Ctrl+F`）复用
 * `DocumentView` + `CodeEditor`；编辑器只读模式同时把编辑、保存、格式化、文档同步
 * 全关掉，但保留文档内 Ctrl+点击 / 悬停 / 引用（`documentNavigation` + `language`）。
 *
 * ## 可测试性
 *
 * 「拿到什么就画什么」的判定是纯函数 {@link classSourceViewOf}；组件只做
 * 请求 → 状态 → 翻译成正文形态。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { t } from '../locale/index.js'
import { documentFailureNoticeOf } from '../documents/document-copy.js'
import type { DocumentViewInput } from '../documents/registry.js'
import { documentLabelOf } from '../documents/registry.js'
import { classSourceOf } from '../editor/class-source.js'
import { startSourcesDownload, useSourcesDownloader } from '../editor/class-source-download.js'
import {
  useEditorLanguageApi,
  type EditorLanguageApi,
  type EditorLanguageDocumentContent,
  type EditorLanguageDocumentFailureCode,
  type EditorLanguageSourceDocument,
} from '../editor/editor-language.js'
import { DocumentView, type DocumentBody, type DocumentEditorSlot } from './DocumentView.js'
import { TextButton } from './ui.js'

/** 下载后自动轮询的间隔（Maven 下载是异步的，`dependency:sources` 常常几十秒）。 */
export const SOURCE_POLL_INTERVAL_MS = 2000

/** 最多轮询多少次（90 秒；再久就提示用户自己点「重新读取」）。 */
export const SOURCE_POLL_ATTEMPTS = 45

/** 一次加载的纯结果形状（可单测）。 */
export type ClassSourceView =
  | { readonly kind: 'missing' }
  | { readonly kind: 'source'; readonly text: string; readonly lineCount: number }
  | { readonly kind: 'failed'; readonly code?: EditorLanguageDocumentFailureCode; readonly reason?: string }

/**
 * 文档端点结果 → 正文该画什么（纯函数）。
 *
 * `undefined` = 端点不可用 / 调用没有返回（旧宿主或网络失败）；`ok:false` 保留
 * 宿主给的可读失败码与原因，不吞。
 */
export function classSourceViewOf(outcome: EditorLanguageDocumentContent | undefined): ClassSourceView {
  if (outcome === undefined) return { kind: 'missing' }
  if (outcome.ok) {
    return { kind: 'source', text: outcome.value.text, lineCount: outcome.value.text.split('\n').length }
  }
  return {
    kind: 'failed',
    ...(outcome.failure.code === undefined ? {} : { code: outcome.failure.code }),
    ...(outcome.failure.message === '' ? {} : { reason: outcome.failure.message }),
  }
}

/** 组件的加载状态。 */
type LoadState =
  | { readonly phase: 'loading' }
  | { readonly phase: 'loaded'; readonly value: EditorLanguageSourceDocument }
  | {
      readonly phase: 'failed'
      readonly code?: EditorLanguageDocumentFailureCode
      readonly reason?: string
    }

/** 下载按钮的状态。 */
type DownloadState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'starting' }
  | { readonly phase: 'polling' }
  | { readonly phase: 'notice'; readonly message: string }

/**
 * 渲染一个类源码文档（`jdt` 提供者的正文）。
 *
 * @param props - 会话 + 文档身份 + 只读能力位。
 * @returns 文档视图。
 */
export function ClassSourceViewer({ sessionId, document, readOnly }: DocumentViewInput): ReactNode {
  const uri = document.uri
  const api = useEditorLanguageApi()
  const downloader = useSourcesDownloader()
  const [state, setState] = useState<LoadState>({ phase: 'loading' })
  const [reloadToken, setReloadToken] = useState(0)
  const [download, setDownload] = useState<DownloadState>({ phase: 'idle' })
  const pollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  /** 组件还挂着吗（异步回来时别 setState）。 */
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // 类身份（标题 / 语法高亮 / 页脚）全部从 URI 推出 —— 页签里不存显示字段。
  const identity = classSourceOf(uri)
  const stopPolling = useCallback(() => {
    if (pollTimer.current !== undefined) clearTimeout(pollTimer.current)
    pollTimer.current = undefined
  }, [])
  useEffect(() => () => stopPolling(), [stopPolling])

  /**
   * 请求一次内容。
   * @returns 端点结果；端点不存在 / 请求抛错时 undefined。
   */
  const loadFile = useCallback(async (): Promise<EditorLanguageDocumentContent | undefined> => {
    const call = api?.documentContent
    if (api === undefined || call === undefined) return undefined
    try {
      return await call.call(api, sessionId, uri)
    } catch {
      // 端点契约是不抛；真抛了也不该让页签炸掉 —— 走失败 / 可读提示。
      return undefined
    }
  }, [api, sessionId, uri])

  // 初次加载 / 重新读取。
  useEffect(() => {
    let current = true
    setState({ phase: 'loading' })
    void loadFile().then((outcome) => {
      if (!current) return
      if (outcome === undefined) {
        setState({ phase: 'failed' })
        return
      }
      if (outcome.ok) setState({ phase: 'loaded', value: outcome.value })
      else setState({ phase: 'failed', code: outcome.failure.code, reason: outcome.failure.message })
    })
    return () => {
      current = false
    }
  }, [loadFile, reloadToken])

  /** 重新读取一次（按钮）。 */
  const reload = useCallback(() => {
    setReloadToken((previous) => previous + 1)
  }, [])

  /**
   * 下载源码后轮询：Maven 跑完 jdtls 需要重新解析 classpath 才能读到源码，所以
   * 不能只等一次 —— 每 2 秒重试，拿到源码就停。
   */
  const beginPolling = useCallback(() => {
    let left = SOURCE_POLL_ATTEMPTS
    const step = (): void => {
      pollTimer.current = setTimeout(() => {
        void loadFile().then((outcome) => {
          if (!alive.current) return
          if (outcome?.ok === true) {
            setState({ phase: 'loaded', value: outcome.value })
            setDownload({ phase: 'idle' })
            stopPolling()
            return
          }
          left -= 1
          if (left > 0) {
            step()
            return
          }
          setDownload({ phase: 'notice', message: t('classfile.timeout') })
          stopPolling()
        })
      }, SOURCE_POLL_INTERVAL_MS)
    }
    step()
  }, [loadFile, stopPolling])

  /** 「下载源码」：起一次 `dependency:sources`，成功后开始轮询。 */
  const downloadSources = useCallback(() => {
    if (downloader === undefined) {
      setDownload({ phase: 'notice', message: t('classfile.downloadUnavailable') })
      return
    }
    setDownload({ phase: 'starting' })
    void startSourcesDownload(downloader, { sessionId }).then((outcome) => {
      if (!alive.current) return
      if (!outcome.ok) {
        setDownload({
          phase: 'notice',
          message:
            outcome.reason === 'unavailable'
              ? t('classfile.downloadUnavailable')
              : t('classfile.downloadFailed', { reason: outcome.reason }),
        })
        return
      }
      setDownload({ phase: 'polling' })
      beginPolling()
    })
  }, [beginPolling, downloader, sessionId])

  /*
   * 页签关掉（或编辑器被卸载）时释放宿主侧外部文档状态（jdt 关闭是幂等 no-op，
   * file-external 的 didOpen 由 FileExternalView 的同一生命周期关闭）。
   */
  useEffect(() => {
    return () => {
      api?.close(sessionId, uri)
    }
  }, [api, sessionId, uri])

  const value = state.phase === 'loaded' ? state.value : undefined
  const title = identity?.className ?? value?.label ?? documentLabelOf(document)
  const detail = value?.detail ?? (identity === undefined ? undefined : identity.origin)
  const body = bodyOf(
    state.phase === 'loaded'
      ? classSourceViewOf({ ok: true, value: state.value })
      : state.phase === 'failed' && (state.code !== undefined || state.reason !== undefined)
        ? classSourceViewOf({
            ok: false,
            failure: {
              code: state.code ?? 'unavailable',
              message: state.reason ?? '',
            },
          })
        : classSourceViewOf(undefined),
    {
      loading: state.phase === 'loading',
      uri,
      api,
      identityClassName: identity?.className ?? 'Class',
      editor: editorOf(api, sessionId, uri),
      downloader: downloader !== undefined,
      downloadSources,
      reload,
    },
  )

  return (
    <DocumentView
      sessionId={sessionId}
      uri={uri}
      title={title}
      titleHint={identity?.qualifiedName ?? uri}
      {...(detail === undefined || detail === '' ? {} : { detail })}
      readOnly={readOnly}
      readOnlyLabel={t('classfile.readonly')}
      actions={
        <TextButton label={t('classfile.refresh')} onClick={reload}>
          {t('classfile.refresh')}
        </TextButton>
      }
      banners={
        <>
          {download.phase === 'polling' ? (
            <div className="dsh-files-banner is-warn">
              <span>{t('classfile.downloadStarted')}</span>
            </div>
          ) : null}
          {download.phase === 'notice' ? (
            <div className="dsh-files-banner is-warn">
              <span>{download.message}</span>
            </div>
          ) : null}
        </>
      }
      body={body}
      footerText={
        value === undefined
          ? t('classfile.readonly')
          : `${String(value.text.split('\n').length)} 行 · ${identity?.origin ?? ''}`
      }
      footer={identity === undefined ? null : <span className="dsh-files-muted">{identity.qualifiedName}</span>}
    />
  )
}

/** 正文编辑器的语言能力舱位（文档内悬停 / Ctrl+点击 / 引用都靠它）。 */
function editorOf(
  api: EditorLanguageApi | undefined,
  sessionId: string,
  uri: string,
): DocumentEditorSlot {
  return {
    documentNavigation: { uri },
    ...(api === undefined ? {} : { language: { api, sessionId, path: uri } }),
  }
}

/** 渲染上下文。 */
interface BodyContext {
  readonly loading: boolean
  readonly uri: string
  readonly api: EditorLanguageApi | undefined
  readonly identityClassName: string
  readonly editor: DocumentEditorSlot
  readonly downloader: boolean
  readonly downloadSources: () => void
  readonly reload: () => void
}

function bodyOf(view: ClassSourceView, context: BodyContext): DocumentBody {
  if (context.loading) return { kind: 'message', lines: [t('classfile.loading')] }
  if (view.kind === 'source') {
    return {
      kind: 'text',
      fileName: `${context.identityClassName}.java`,
      text: view.text,
      lineCount: view.lineCount,
      editor: context.editor,
    }
  }
  if (view.kind === 'missing') {
    return {
      kind: 'message',
      lines: [
        context.api?.documentContent === undefined
          ? t('classfile.noApi')
          : t('symbol.externalDocumentUnavailable', { uri: context.uri }),
        t('classfile.noSourceGeneric'),
      ],
      action: (
        <TextButton label={t('classfile.refresh')} onClick={context.reload}>
          {t('classfile.refresh')}
        </TextButton>
      ),
    }
  }
  const notice = documentFailureNoticeOf({ code: view.code, reason: view.reason })
  const action = (
    <>
      <TextButton label={t('classfile.refresh')} onClick={context.reload}>
        {t('classfile.refresh')}
      </TextButton>
      {context.downloader ? (
        <TextButton label={t('classfile.download')} onClick={context.downloadSources}>
          {t('classfile.download')}
        </TextButton>
      ) : null}
    </>
  )
  return {
    kind: 'message',
    lines: [
      t(notice.messageKey, { uri: context.uri }),
      ...(notice.detail === undefined ? [] : [notice.detail]),
    ],
    action,
  }
}
