/**
 * `.xlsx` / `.xlsm` 预览 —— **在内容区**打开，渲染栈与官方同源。
 *
 * ## 和官方的关系（为什么这么接线）
 *
 * 官方 `@deepseek-ai/dsh-client-ui-sidebar-documentpreview` 里的 `ExcelBody`
 * 只导出给右栏的页签类型用，包外拿不到；模块系统也只允许"包内相对 chunk"，
 * 所以没法 import 官方那个组件。于是这里装**官方同版本的同一套库**：
 *
 * - **ExcelJS** 解析工作簿（官方用 `exceljs@4.4.0`）；
 * - **FortuneSheet** 渲染格子（官方用 `@fortune-sheet/react@1.0.4`，选区、
 *   公式栏、工作表标签、冻结、复制都是它自带的行为）。
 *
 * 数据映射在 `sheet/convert.ts`，渲染参数照抄官方调用（`allowEdit: false`、
 * `showFormulaBar: true`、`showSheetTabs: true`、`cellContextMenu: ["copy"]`）。
 * 官方升级 Excel 预览时，这里跟着升这两个依赖即可。
 *
 * 两者合计几 MB，所以放在 `chunk-sheet.js` 里懒加载；主包只有在第一次点开
 * 表格时才去拉（见 `chunk-loader.ts`）。
 *
 * ## 数据从哪来
 *
 * 走宿主的读面 `remote.workspaceFiles.readBytes`（和平台 Excel 预览同一个来源），
 * 不经过我们的 HTTP 路由：那里是给 `<img src>` 用的，而这里要的是内存里的字节。
 *
 * ## 失败怎么办
 *
 * 解析失败（加密、损坏、伪装成 xlsx 的 HTML）时给三条路：重试、下载、以及
 * **用平台预览打开**（右栏那套官方渲染器）—— 最后一条保证"我们解析不了"
 * 不会变成"这个文件打不开"。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { FilesApiError, fileUrl, readBytes, statFile } from '../api.js'
import { useChunk } from '../chunk-loader.js'
import { describe } from './document.js'
import { t } from '../locale/index.js'
import type { FileTarget } from '../tabs/store.js'
import { MAX_SHEET_BYTES } from './sheet/convert.js'
import { openInPlatformPreview } from './platform.js'
import { Spinner, TextButton } from './ui.js'
import { formatBytes } from './PagedPreview.js'

/** 预览状态。 */
type SheetState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready' }
  | { readonly kind: 'error'; readonly message: string; readonly detail: string | undefined }

/** 组件 props。 */
export interface SheetPreviewProps {
  /** 目标（会话 + 工作区相对路径）。 */
  readonly target: FileTarget
  /**
   * 外部要求重新解析的次数（页签头的刷新按钮 +1）。
   *
   * 和 Office 那边同理：文件可能在别处被改过，重新"读一次文本"没用（我们读的
   * 是字节），得让它重新 stat + 读字节 + 交给 ExcelJS 再解析一次。
   */
  readonly reloadToken?: number | undefined
}

/**
 * 渲染一个表格文件。
 *
 * @param props - 见 {@link SheetPreviewProps}。
 * @returns 预览。
 */
export function SheetPreview({ target, reloadToken }: SheetPreviewProps): ReactNode {
  const [state, setState] = useState<SheetState>({ kind: 'loading' })
  const [truncated, setTruncated] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const host = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    let cancelled = false
    let dispose: (() => void) | undefined
    const controller = new AbortController()
    const element = host.current
    setState({ kind: 'loading' })
    setTruncated(false)
    void (async () => {
      const bytes = await readSheetBytes(target, controller.signal)
      if (cancelled || element === null) return
      const mount = await useChunk('sheet')
      if (cancelled) return
      const handle = await mount(element, {
        data: bytes,
        lang: currentLang(),
        onTruncated: (value) => {
          if (!cancelled) setTruncated(value)
        },
      })
      if (cancelled) {
        handle.dispose()
        return
      }
      dispose = () => {
        handle.dispose()
      }
      setState({ kind: 'ready' })
    })().catch((cause: unknown) => {
      if (cancelled || controller.signal.aborted) return
      setState({ kind: 'error', ...describeSheetError(cause) })
    })
    return () => {
      cancelled = true
      controller.abort()
      dispose?.()
    }
  }, [target.sessionId, target.path, target.seq, attempt, reloadToken])

  const retry = useCallback(() => {
    setAttempt((previous) => previous + 1)
  }, [])

  return (
    <div className="dsh-files-sheet" data-files-sheet>
      {truncated && state.kind === 'ready' ? (
        <div className="dsh-files-banner is-warn">
          <span>{t('preview.sheet.truncated')}</span>
        </div>
      ) : null}
      <div className="dsh-files-sheet-body">
        <div ref={host} className="dsh-files-sheet-host" data-files-sheet-host />
        {state.kind === 'loading' ? (
          <div className="dsh-files-sheet-overlay">
            <Spinner />
            <p>{t('preview.sheet.loading')}</p>
          </div>
        ) : null}
        {state.kind === 'error' ? (
          <div className="dsh-files-sheet-overlay">
            <p className="dsh-files-error">{state.message}</p>
            {state.detail === undefined ? null : <p className="dsh-files-muted">{state.detail}</p>}
            <p>
              <TextButton label={t('common.retry')} onClick={retry} />
            </p>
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
            <p>
              <a className="dsh-files-btn" href={fileUrl(target.sessionId, target.path, true)} download>
                {t('preview.download')}
              </a>
            </p>
          </div>
        ) : null}
      </div>
    </div>
  )
}

/**
 * 读字节并做上限检查。
 *
 * @param target - 目标。
 * @param signal - 取消信号。
 * @returns 完整字节。
 * @throws {SheetParseError} 文件太大 / 读回来不完整。
 * @throws {FilesApiError} 宿主读面拒绝。
 */
async function readSheetBytes(target: FileTarget, signal: AbortSignal): Promise<Uint8Array> {
  const info = await statFile(target.sessionId, target.path, signal)
  const size = info?.bytes
  if (size !== undefined && size > MAX_SHEET_BYTES) {
    throw new SheetSizeError(`文件 ${formatBytes(size)} 超过表格预览上限`)
  }
  const length = size === undefined || size <= 0 ? MAX_SHEET_BYTES : size
  const bytes = await readBytes(target.sessionId, target.path, 0, length, signal)
  if (bytes.byteLength === 0) throw new SheetSizeError('宿主读回来 0 字节')
  if (size !== undefined && bytes.byteLength < size) {
    throw new SheetSizeError(`只读到 ${formatBytes(bytes.byteLength)} / ${formatBytes(size)}`)
  }
  return bytes
}

/** "太大 / 读不全"这一类失败（和"解析失败"分开说）。 */
class SheetSizeError extends Error {
  /**
   * @param message - 细节。
   */
  constructor(message: string) {
    super(message)
    this.name = 'SheetSizeError'
  }
}

/**
 * 把一次失败翻译成"一句人话 + 一句细节"。
 *
 * @param cause - 抛出来的东西。
 * @returns 文案与细节。
 */
function describeSheetError(cause: unknown): { message: string; detail: string | undefined } {
  if (cause instanceof SheetSizeError) {
    return {
      message: t('preview.sheet.tooLarge', { size: formatBytes(MAX_SHEET_BYTES) }),
      detail: cause.message,
    }
  }
  if (cause instanceof FilesApiError) {
    // 宿主的 `maxFileBytes` 上限也是"太大"，不该把 `workspace-file/too-large`
    // 原样甩给用户。
    if (/too-large|too_large/i.test(cause.code)) {
      return { message: t('preview.sheet.tooLarge', { size: formatBytes(MAX_SHEET_BYTES) }), detail: cause.message }
    }
    return { message: describe(cause), detail: undefined }
  }
  if (cause instanceof Error) {
    // 分块 / 样式没加载起来，和"文件坏了"是两回事：前者可以重试或换官方预览。
    if (/分块|chunk|MIME|Refused to execute|样式加载失败|Failed to fetch/i.test(cause.message)) {
      return { message: t('preview.sheet.renderer'), detail: cause.message }
    }
    if (/DecompressionStream|inflate/i.test(cause.message)) {
      return { message: t('preview.sheet.unsupported'), detail: cause.message }
    }
    return { message: t('preview.sheet.invalid'), detail: cause.message }
  }
  return { message: t('preview.sheet.invalid'), detail: String(cause) }
}

/**
 * 当前界面语言 → FortuneSheet 的语言。
 *
 * FortuneSheet 只认 `zh` / `en`；读 `<html lang>`（DSH 会设置），读不到按中文。
 *
 * @returns 语言。
 */
function currentLang(): 'zh' | 'en' {
  const lang = typeof document === 'undefined' ? '' : document.documentElement.lang
  return lang.toLowerCase().startsWith('zh') ? 'zh' : lang === '' ? 'zh' : 'en'
}
