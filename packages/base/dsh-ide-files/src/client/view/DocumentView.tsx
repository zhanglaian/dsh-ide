/**
 * **通用只读文档视图** —— 一个 URI 认领的文档长什么样（ADR-0028）。
 *
 * ## 它与 `ClassSourceViewer` 的分工
 *
 * | | 谁 | 管什么 | 不认识什么 |
 * |---|---|---|---|
 * | 通用视图（本文件） | 外壳 | 标题 / 来源副标题 / 只读徽标 / 提示条 / 正文三种形态（文本、结构、可读说明）/ 页脚 | 任何 scheme、任何语言、任何端点 |
 * | 内容装配（`ClassSourceViewer`） | 提供者 | 取 jdt 类源码、缺源码下载、结构兜底、空态原因 | 版面 |
 *
 * 拆开的理由：版面是"所有只读文档都一样"的部分，内容来源是"每种文档都不一样"的部分。
 * 票 02 的外部 `file://` 文档只要给出 `{ fileName, text }` 就能复用同一套版面。
 *
 * ## 只读是能力位
 *
 * `readOnly` 由提供者声明（`DocumentProvider.readOnly`），**不是**"路径在区外"的
 * 推断结果 —— 远端文件系统将来可能可编辑。为 `false` 时本视图不给只读徽标。
 */
import type { ReactNode } from 'react'
import { CodeEditor, type CodeEditorProps } from '../editor/CodeEditor.js'

/** 结构兜底列表里的一行（symbolKind 已翻成短标签）。 */
export interface DocumentOutlineSymbol {
  /** 短标签（`class` / `method` / `field`…）。 */
  readonly kind: string
  readonly name: string
  /** 嵌套深度（缩进用）。 */
  readonly depth: number
}

/**
 * 正文编辑器舱位：提供者可以挂自己的语言能力（jdt 的类文件跳转 / 未来的文档同步）。
 *
 * 本视图**不解释**这些字段，原样透传；它只负责"只读、带行号、可搜索"的部分。
 */
export type DocumentEditorSlot = Partial<
  Omit<CodeEditorProps, 'value' | 'fileName' | 'readOnly' | 'wrap' | 'onChange' | 'onSave' | 'sessionId' | 'path'>
>

/** 正文形态。 */
export type DocumentBody =
  /** 一行或多行可读说明 + 可选动作（加载中、旧宿主、拿不到内容、缺源码…）。 */
  | { readonly kind: 'message'; readonly lines: readonly string[]; readonly action?: ReactNode }
  /** 只读文本（带行号、语法高亮、`Mod-F`）。 */
  | {
      readonly kind: 'text'
      readonly fileName: string
      readonly text: string
      readonly lineCount: number
      readonly editor?: DocumentEditorSlot
    }
  /** 结构兜底（没有源码时列出符号，不是白屏）。 */
  | { readonly kind: 'outline'; readonly heading: string; readonly symbols: readonly DocumentOutlineSymbol[] }

/** 视图 props。 */
export interface DocumentViewProps {
  /** 所在会话（正文编辑器的语言能力要用它让宿主解析工作区）。 */
  readonly sessionId: string
  /** 文档身份（同时是 `data-files-document` 钩子）。 */
  readonly uri: string
  /** 标题（文档名 / 类名）。 */
  readonly title: string
  /** 标题的 tooltip；省略时用 URI。 */
  readonly titleHint?: string | undefined
  /** 来源副标题（`JDK · java.base`）；省略时不显示。 */
  readonly detail?: string | undefined
  /** 只读能力位（提供者声明）。 */
  readonly readOnly: boolean
  /** 只读徽标文案（本地化由调用方给）。 */
  readonly readOnlyLabel: string
  /** 正文。 */
  readonly body: DocumentBody
  /** 头部的动作按钮（刷新 / 下载…）。 */
  readonly actions?: ReactNode
  /** 正文上方的提示条（无源码 / 下载中 / 超时…）。 */
  readonly banners?: ReactNode
  /** 页脚左侧文案；省略时用只读徽标。 */
  readonly footerText?: string | undefined
  /** 页脚右侧（全限定名…）。 */
  readonly footer?: ReactNode
}

/**
 * 画一份只读文档。
 *
 * @param props - 见 {@link DocumentViewProps}。
 * @returns 文档视图。
 */
export function DocumentView(props: DocumentViewProps): ReactNode {
  return (
    <div className="dsh-files-viewer" data-files-chrome="tab" data-files-document={props.uri}>
      <div className="dsh-files-viewer-head">
        <span className="dsh-files-crumb is-last" title={props.titleHint ?? props.uri}>
          {props.title}
        </span>
        {props.detail === undefined ? null : <span className="dsh-files-muted">{props.detail}</span>}
        {props.readOnly ? <span className="dsh-files-muted">{props.readOnlyLabel}</span> : null}
        <span className="dsh-files-spacer" />
        {props.actions}
      </div>

      {props.banners}

      <div className="dsh-files-viewer-body">{bodyOf(props)}</div>

      <div className="dsh-files-viewer-foot">
        <span className="dsh-files-muted">{props.footerText ?? props.readOnlyLabel}</span>
        <span className="dsh-files-spacer" />
        {props.footer}
      </div>
    </div>
  )
}

/**
 * 正文。
 *
 * @param props - 视图 props。
 * @returns 正文节点。
 */
function bodyOf(props: DocumentViewProps): ReactNode {
  const body = props.body
  if (body.kind === 'text') {
    return (
      <CodeEditor
        fileName={body.fileName}
        value={body.text}
        readOnly={props.readOnly}
        wrap={false}
        sessionId={props.sessionId}
        path={props.uri}
        onChange={() => undefined}
        onSave={() => undefined}
        {...body.editor}
      />
    )
  }
  if (body.kind === 'outline') {
    return (
      <div style={{ flex: '1 1 auto', minHeight: 0, overflowY: 'auto', padding: '6px 0' }}>
        <div className="dsh-files-muted" style={{ padding: '0 10px 4px' }}>
          {body.heading}
        </div>
        {body.symbols.map((symbol, index) => (
          <div
            key={`${String(index)}:${symbol.name}`}
            className="dsh-files-muted"
            style={{ display: 'flex', gap: '8px', padding: '1px 10px', paddingLeft: `${10 + symbol.depth * 14}px` }}
          >
            <span style={{ minWidth: '48px', opacity: 0.8 }}>{symbol.kind}</span>
            <span style={{ color: 'var(--dsw-alias-label-primary)' }}>{symbol.name}</span>
          </div>
        ))}
      </div>
    )
  }
  return (
    <div className="dsh-files-empty">
      {body.lines.map((line, index) =>
        index === 0 ? <p key={String(index)}>{line}</p> : <p key={String(index)} className="dsh-files-muted">{line}</p>,
      )}
      {body.action}
    </div>
  )
}
