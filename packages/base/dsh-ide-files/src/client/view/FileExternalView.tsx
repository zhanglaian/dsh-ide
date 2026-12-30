/**
 * **工作区外只读源码文档**（`file-external` 提供者的正文，ADR-0028 票 02）。
 *
 * 内容不在这里读盘：由 v2 `POST /devtools-languages/document` 提供（宿主按许可清单
 * 读盘并 didOpen 给语言服务）；端点不存在 / 旧宿主时按
 * `symbol.externalDocumentUnavailable` 安静降级（不伪造 v1 端点）。
 * 请求 → 状态 → 交给 `DocumentView` 画。
 *
 * ## 为什么复用 `DocumentView`
 *
 * 版面（标题 / 来源副标题 / 只读徽标 / 行号 / 语法高亮 / `Ctrl+F` / 页脚）是
 * "所有只读文档都一样"的部分；内容来源才是每种文档不同的部分。`CodeEditor` 的
 * 只读形态同时把编辑、保存、格式化、文档同步全部关掉（不产生 didOpen）。
 *
 * ## 旧宿主
 *
 * runs 比 files 旧时桥上没有 `documentContent`：安静降级成"打不开 + 可读原因"，
 * 不抛、不白屏。目标 URI 仍然显示在页签标题上。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { t } from '../locale/index.js'
import { documentFailureNoticeOf, documentSourceDetailOf, originDetailKeyOf } from '../documents/document-copy.js'
import type { DocumentViewInput } from '../documents/registry.js'
import { documentLabelOf } from '../documents/registry.js'
import {
  useEditorLanguageApi,
  type EditorLanguageApi,
  type EditorLanguageDocumentContent,
  type EditorLanguageDocumentFailureCode,
  type EditorLanguageSourceDocument,
} from '../editor/editor-language.js'
import { DocumentView, type DocumentBody, type DocumentEditorSlot } from './DocumentView.js'
import { TextButton } from './ui.js'

/** 一次加载的状态。 */
type LoadState =
  | { readonly phase: 'loading' }
  | { readonly phase: 'loaded'; readonly value: EditorLanguageSourceDocument }
  | {
      readonly phase: 'failed'
      readonly code?: EditorLanguageDocumentFailureCode
      readonly reason?: string
    }

/**
 * 画一份工作区外只读文档。
 *
 * @param props - 会话 + 文档身份 + 只读能力位。
 * @returns 文档视图。
 */
export function FileExternalView({ sessionId, document, readOnly }: DocumentViewInput): ReactNode {
  const api = useEditorLanguageApi()
  const [state, setState] = useState<LoadState>({ phase: 'loading' })
  const [reloadToken, setReloadToken] = useState(0)
  const uri = document.uri
  /** 是否发起过打开请求（卸载时要做 didClose；失败/拒绝时宿主是幂等 no-op）。 */
  const requested = useRef(false)

  useEffect(() => {
    let current = true
    requested.current = true
    setState({ phase: 'loading' })
    const call = api?.documentContent
    if (call === undefined) {
      // 旧宿主 / runs 没装：端点不存在，直接给可读降级（不发注定失败的请求）。
      setState({ phase: 'failed' })
      return () => {
        current = false
      }
    }
    void call
      .call(api, sessionId, uri)
      .then((outcome: EditorLanguageDocumentContent) => {
        if (!current) return
        if (outcome.ok) {
          setState({ phase: 'loaded', value: outcome.value })
          return
        }
        setState({ phase: 'failed', code: outcome.failure.code, reason: outcome.failure.message })
      })
      .catch((cause: unknown) => {
        if (!current) return
        setState({ phase: 'failed', reason: cause instanceof Error ? cause.message : String(cause) })
      })
    return () => {
      current = false
    }
  }, [api, sessionId, uri, reloadToken])

  /*
   * 页签关掉（或编辑器被卸载）时释放语言服务里的外部文档：正文端点已经 didOpen，
   * 不 didClose 会让服务一直留着旧缓冲区。工作区文件的 CodeEditor 同步插件也是
   * 在卸载时关文档，这里保持同一生命周期。
   */
  useEffect(() => {
    return () => {
      if (!requested.current) return
      api?.close(sessionId, uri)
    }
  }, [api, sessionId, uri])

  const value = state.phase === 'loaded' ? state.value : undefined
  const title = value?.label ?? documentLabelOf(document)
  const detailKey = value === undefined ? undefined : originDetailKeyOf(value.origin)
  const fallback = detailKey === undefined ? undefined : t(detailKey)
  const detail = value === undefined ? undefined : documentSourceDetailOf(value, fallback)

  return (
    <DocumentView
      sessionId={sessionId}
      uri={uri}
      title={title}
      {...(detail === undefined ? {} : { detail })}
      readOnly={readOnly}
      readOnlyLabel={t('classfile.readonly')}
      body={bodyOf(state, uri, editorOf(api, sessionId, uri), () => {
        setReloadToken((previous) => previous + 1)
      })}
    />
  )
}

/**
 * 正文编辑器的语言能力舱位（悬停 / Ctrl+点击 / 大纲都靠它）。
 *
 * 只读文档不给文档同步（正文端点已经 didOpen）；`CodeEditor` 对提供者文档
 * 跳过同步扩展，只装导航与悬停。`documentNavigation` 无条件给出：旧宿主缺
 * 文档位置端点时，点击处理器也要在（给可读提示，而不是"点了没反应"）。
 *
 * @param api - 语言路由面；没装 runs 时 undefined。
 * @param sessionId - 会话 id。
 * @param uri - 文档 URI。
 * @returns 编辑器舱位。
 */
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

/**
 * 加载状态 → 正文形态。
 *
 * 失败时按 `document-copy` 的判定分两类：许可清单外说「工作区外不打开」，
 * 其余说「语言服务给了目标但编辑器打不开」；端点答的 `code + reason` 作为
 * 第二行原样保留，不吞。
 *
 * @param state - 当前状态。
 * @param uri - 文档 URI（失败说明里带上，用户才知道是哪一个目标）。
 * @param editor - 正文编辑器的语言能力舱位。
 * @returns 正文。
 */
function bodyOf(
  state: LoadState,
  uri: string,
  editor: DocumentEditorSlot,
  reload: () => void,
): DocumentBody {
  if (state.phase === 'loading') return { kind: 'message', lines: [t('preview.loading')] }
  if (state.phase === 'failed') {
    const notice = documentFailureNoticeOf({ code: state.code, reason: state.reason })
    return {
      kind: 'message',
      lines: [
        t(notice.messageKey, { uri }),
        ...(notice.detail === undefined ? [] : [notice.detail]),
      ],
      action: (
        <TextButton label={t('classfile.refresh')} onClick={reload}>
          {t('classfile.refresh')}
        </TextButton>
      ),
    }
  }
  const value = state.value
  return {
    kind: 'text',
    fileName: value.label,
    text: value.text,
    lineCount: value.text.split('\n').length,
    ...(editor === undefined ? {} : { editor }),
  }
}
