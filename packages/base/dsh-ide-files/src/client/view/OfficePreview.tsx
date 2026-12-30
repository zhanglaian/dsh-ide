/**
 * Word / PowerPoint（以及老式 `.xls`）预览 —— 在**内容区**（我们的文件页签里）打开。
 *
 * ## 表格不在这里
 *
 * `.xlsx` / `.xlsm` 走 `SheetPreview`：官方对表格是"浏览器里解析成表格"，
 * 不走转换服务（详见 `contract.ts` 的 `PreviewKind` 表）。把表格塞进这条 PDF
 * 链路，用户看到的就是一张 54% 的"纸"—— 这正是要求"按官方的来兼容"的那次实拍。
 *
 * ## 走的链路（每一步都是别人的东西）
 *
 * ```
 * 点击 .docx
 *   → remote.officeToPdf.render(sessionId, path, 'foreground')   宿主：LibreOffice 转 PDF
 *   → new Blob([pdf], { type: 'application/pdf' }) → blob: URL
 *   → <iframe src=blob:…>                                       浏览器自带的 PDF 阅读器
 * ```
 *
 * 为什么不把这段逻辑塞进 `MediaPreview`：那边是"文件 → HTTP 路由 → iframe"，
 * 而这里是"文件 → Remote（宿主要跑 LibreOffice，不是静态字节）→ blob → iframe"。
 * 两条路的数据来源、失败方式、生命周期都不一样，混在一起会把 110 行的组件变成
 * 两个半截的东西。
 *
 * ## 三个状态
 *
 * - **转换中**：居中一个小转圈 + 一句"文档渲染中…"（LibreOffice 起进程要几百毫秒到
 *   几秒，第一次尤其慢，不给反馈用户会以为没点上）；
 * - **成功**：全幅 iframe（工具栏自带翻页 / 缩放 / 搜索 / 打印）；缺字体时上面加一条
 *   细横幅 —— 平台的预览也会提示这个，但这里是"我们画的"，得自己说；
 * - **失败**：原因 + 重试；**转换服务不在**时换成"用平台预览打开"（退路，右栏）。
 *
 * ## 生命周期
 *
 * blob URL 必须自己撤销：取消 / 换文件 / 卸载三处都走同一个 `cancelled` 标志 +
 * `revokeObjectURL`。不撤销的话每打开一个 docx 就漏几 MB，一上午能漏到几百兆。
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { t, type FilesLocaleKey } from '../locale/index.js'
import type { FileTarget } from '../tabs/store.js'
import { Spinner } from './ui.js'
import {
  OFFICE_PROVIDER_UNAVAILABLE,
  OfficeConversionError,
  openInPlatformPreview,
  renderOfficePdf,
} from './platform.js'

/** 预览状态。 */
type OfficeState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly url: string; readonly missingFonts: readonly string[] }
  | { readonly kind: 'error'; readonly message: string; readonly unavailable: boolean }

/**
 * 宿主的失败原因 → 我们自己的文案。
 *
 * 逐条对齐平台 `conversionErrorKey()` 的分组（`invalid` / `tooLarge` / `timeout` /
 * `busy` / `changed`），这样同一个文件在两边说的是同一件事。
 */
const FAILURE_KEYS: Record<string, FilesLocaleKey> = {
  'input-too-large': 'preview.office.tooLarge',
  'output-too-large': 'preview.office.tooLarge',
  'invalid-document': 'preview.office.invalid',
  'unsupported-format': 'preview.office.invalid',
  timeout: 'preview.office.timeout',
  unavailable: 'preview.office.unavailable',
  busy: 'preview.office.busy',
  'source-changed': 'preview.office.changed',
}

/**
 * 把一次失败翻译成人话。
 *
 * @param error - 抛出来的东西。
 * @returns 文案 + 是否属于"服务不在"（那种才给平台预览的退路）。
 */
function describeFailure(error: unknown): { message: string; unavailable: boolean } {
  if (error instanceof OfficeConversionError) {
    const key = error.reason === undefined ? undefined : FAILURE_KEYS[error.reason]
    return {
      message: t(key ?? 'preview.office.failed'),
      unavailable: error.reason === 'unavailable',
    }
  }
  if (error instanceof Error) {
    if (error.message === OFFICE_PROVIDER_UNAVAILABLE) {
      return { message: t('preview.office.unavailable'), unavailable: true }
    }
    return { message: error.message, unavailable: false }
  }
  return { message: String(error), unavailable: false }
}

/** 组件 props。 */
export interface OfficePreviewProps {
  /** 目标（会话 + 工作区相对路径）。 */
  readonly target: FileTarget
  /**
   * 外部要求重新转换的次数（页签头的刷新按钮 +1）。
   *
   * 为什么不用 `target.seq`：那个是"重新打开同一个文件"才变，而"刷新"是
   * **同一个页签**里重新跑一次转换（比如用户在别处改完文档又切回来）。
   */
  readonly reloadToken?: number | undefined
}

/**
 * 渲染一个 Office 文档。
 *
 * @param props - 见 {@link OfficePreviewProps}。
 * @returns 预览。
 */
export function OfficePreview({ target, reloadToken }: OfficePreviewProps): ReactNode {
  const [state, setState] = useState<OfficeState>({ kind: 'loading' })
  /** 内部自增：点"重试"也走同一条转换路径。 */
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    let url: string | undefined
    const controller = new AbortController()
    setState({ kind: 'loading' })
    void renderOfficePdf(target.sessionId, target.path, controller.signal)
      .then((pdf) => {
        if (cancelled) return
        /*
         * `Blob` 复制一份字节：`pdf.data` 可能是平台缓存里那份的视图，
         * 直接交给 blob 会让"缓存被淘汰"与"iframe 还在读"这两件事赛跑。
         */
        const blob = new Blob([pdf.data as unknown as BlobPart], { type: 'application/pdf' })
        url = URL.createObjectURL(blob)
        setState({ kind: 'ready', url, missingFonts: pdf.missingFonts })
      })
      .catch((cause: unknown) => {
        if (cancelled) return
        const failure = describeFailure(cause)
        setState({ kind: 'error', message: failure.message, unavailable: failure.unavailable })
      })
    return () => {
      cancelled = true
      // 取消转换：页签关了 / 换文件了，别让 LibreOffice 白跑一次。
      controller.abort()
      if (url !== undefined) URL.revokeObjectURL(url)
    }
  }, [target.sessionId, target.path, target.seq, attempt, reloadToken])

  const retry = useCallback(() => {
    setAttempt((previous) => previous + 1)
  }, [])

  if (state.kind === 'loading') {
    return (
      <div className="dsh-files-empty">
        <Spinner />
        <p>{t('preview.office.loading')}</p>
      </div>
    )
  }

  if (state.kind === 'error') {
    return (
      <div className="dsh-files-empty">
        <p className="dsh-files-error">{state.unavailable ? t('preview.office.unavailable') : state.message}</p>
        <p>
          <button type="button" className="dsh-files-btn" onClick={retry}>
            {t('common.retry')}
          </button>
        </p>
        {state.unavailable ? (
          <p>
            <button
              type="button"
              className="dsh-files-btn"
              onClick={() => {
                openInPlatformPreview(target.sessionId, target.path, target.root)
              }}
            >
              {t('preview.platform.open')}
            </button>
          </p>
        ) : null}
      </div>
    )
  }

  return (
    <div className="dsh-files-media" data-files-media="office">
      {state.missingFonts.length === 0 ? null : (
        <div className="dsh-files-banner is-warn">
          <span>{t('preview.office.missingFonts', { count: state.missingFonts.length })}</span>
        </div>
      )}
      <div className="dsh-files-media-body">
        <iframe className="dsh-files-media-frame" src={`${state.url}#toolbar=1`} title={target.path} />
      </div>
    </div>
  )
}
