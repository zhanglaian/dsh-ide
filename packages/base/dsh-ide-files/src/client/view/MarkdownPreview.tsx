/**
 * Markdown 预览 —— **复用平台的 `MarkdownText`**。
 *
 * ## 为什么不自己写渲染器
 *
 * 参考实现自研了一整套 Markdown 管线（解析、GFM、KaTeX、Mermaid、sanitize、
 * 增量流式）。那是它最大的几块代码之一，而且它的产物**和对话里 AI 回复的
 * 渲染结果长得不一样** —— 用户在同一个界面里看到两种 Markdown 排版。
 *
 * 平台已经把渲染器导出在 seed 模块 `dsh-client-ui-primitives` 里（客户端包
 * 可以直接运行时 import 它，不需要打进 bundle）。直接用它：
 *
 * - 排版、字号、代码块、脚注、KaTeX 和对话区**完全一致**
 * - 它渲染的是**不可信内容**（raw HTML 关掉、危险协议关掉），这正好是我们要的
 * - 流式优化、缓存策略都是现成的
 *
 * ## 复用的口径：照 `MarkdownBody` 传参，一个都不省
 *
 * 官方 `dsh-client-ui-sidebar-documentpreview` 的 `MarkdownBody` 是"文件里渲染
 * 一份 Markdown"的官方答案，它给 `MarkdownText` 传的是：
 *
 * ```
 * <MarkdownText text={…} streaming={!eof} labels={…} pathImages={…} />
 * ```
 *
 * 我们**只多不少**（多一个 `MarkdownDelegateProvider`，见下），但少一个都不行 ——
 * 踩过的是 `labels.code.toolbarLabels`：
 *
 * ★ `toolbarLabels` 缺失时 `CodeBlock` 走的是"裸 banner"分支（见 primitives 的
 *   `renderCode` → `CodeBlock`：`toolbarLabels !== undefined` 才加 `card` 类、
 *   才渲染 `CodeToolbar`）。结果是**同一份 README 在对话区是代码块卡片、
 *   在我们这里是灰条 + 一个文字复制按钮**，一眼就看得出不是官方那套。
 *   三条文案逐字抄平台 zh-hans（见 `locale/index.ts` 的 `markdown.codeBlock.*`）。
 *
 * `variant` 用默认的 `body`（= 官方文档排版）。`compact` 是平台给**推理过程**
 * 那种窄栏用的，正文用它会变小一号。
 *
 * ## 两个平台给的能力，正好是文件预览需要的
 *
 * `MarkdownDelegateProvider` 提供两个回调：
 *
 * - `openFile(path, {line})` → **文档里的本地链接点击后打开成页签**
 *   （`[看这里](../src/a.ts)`）。这正是"文件预览要能互相跳转"。
 * - `fileImages` → 本地图片走灯箱，而不是渲染成一个坏掉的 `<img>`
 *
 * 另外 `pathImages` 把**作者写的相对图片路径**改写成我们的文件 URL
 * （`/devtools-files/file?session=…&path=…`）—— 否则相对路径会以对话页的
 * 地址为基准去请求，404。
 *
 * ## 布局：外壳只做"排版度量"，不做二次创作
 *
 * 正文的排版**全部**由平台 CSS 决定，我们的壳只负责：
 *
 * 1. 滚动容器 + 官方 `MarkdownBody` 的同款外壳语义（`min-width: 0` /
 *    `white-space: normal`；内边距比它大，它活在 ~360px 的侧栏里），见
 *    `styles.ts` 的 `.dsh-files-markdown-body`；
 * 2. 一个居中的可读宽度（和对话区的 `--dsh-chat-content-width` 同一个量级）；
 * 3. 目录的**让位**：浮动目录展开时正文留出右侧装订线，**不压在文字上**。
 *    这条是用户圈的"太丑了"里最直接的一块 —— 原来目录是浮在正文上面的。
 *
 * ## `labels` 的身份必须稳定
 *
 * `MarkdownText` 的文档明确写着：每次传一个新的 `labels` 对象会**丢弃流式渲染
 * 缓存**。所以 {@link markdownLabels} 按"文案拼起来的串"缓存 —— 语言没变
 * 就返回同一个对象，语言一变就换新的。比引 `useMemo(…, [])` 正确（那个切语言
 * 不会更新），也比每次新建安全。
 */
import { useMemo, useRef, useState, type ReactNode } from 'react'
import {
  MarkdownDelegateProvider,
  MarkdownText,
  type FileDragActions,
  type MarkdownLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { isInlineMedia } from '../../contract.js'
import { fileUrl } from '../api.js'
import { t } from '../locale/index.js'
import type { FileTarget } from '../tabs/store.js'
import { MermaidDiagram } from './Mermaid.js'
import { splitMermaid } from './mermaid-split.js'
import { Outline } from './OutlinePanel.js'
import { parseHeadings } from './outline.js'
import { docDir, lineFromLinkValue, resolveDocPath } from './paths.js'

/** Markdown 预览的 props。 */
export interface MarkdownPreviewProps {
  /** 正在预览的文件。 */
  readonly target: FileTarget
  /** 当前文本（**可能是未保存的草稿** —— 预览跟随编辑器，VSCode 同款）。 */
  readonly text: string
  /** 打开另一个文件（`mode` 决定预览标签还是固定页签）。 */
  readonly onOpenPath: (path: string, mode: 'single' | 'pin', line?: number) => void
}

/**
 * 图片「拖出去导出文件」的宿主能力占位（0.2.2 新增的必填字段）。
 *
 * 平台 0.2.2 给 `fileImages` 加了必填的 `fileDrag: FileDragActions`：灯箱里把图片
 * 拖出去时，由传输宿主（插件）准备浏览器 payload。本仓库没有传输宿主，所以这里
 * 明确返回「原生拖拽接手」（`start` 返回 false）—— 平台会 `preventDefault` 并放弃
 * 这次拖拽，不报错；图片预览、点击放大都不受影响。**不要**用 `as any` 绕过：
 * 有传输宿主时换成真实现，这条注释就是入口。
 */
const NO_FILE_DRAG: FileDragActions = {
  prepare: () => Promise.resolve({ start: () => false, release: () => undefined }),
  reportFailure: () => undefined,
}

/**
 * 渲染一份 Markdown。
 *
 * @param props - 见 {@link MarkdownPreviewProps}。
 * @returns 渲染结果。
 */
export function MarkdownPreview({ target, text, onOpenPath }: MarkdownPreviewProps): ReactNode {
  const dir = docDir(target.path)
  /**
   * 链接落在工作区外时的一句可读提示（票 18）。
   *
   * 这一类链接**不能打开**（越界路径 / 坏路径），但静默没反应会让用户以为
   * 链接坏了；所以在正文上方给一句"指向工作区外，未打开"。
   */
  const [outsideNotice, setOutsideNotice] = useState<string | undefined>(undefined)
  const labels = markdownLabels()

  // 三个回调都随 target 变；用 useMemo 保证"同一个文件"期间身份不变，
  // 免得 MarkdownText 内部每次渲染都当词汇表变了。
  const delegate = useMemo(
    () => ({
      openFile: (path: string, options?: { line?: number }): void => {
        /*
         * ★ 票 18：`#L24` 不再被剥掉就完事 —— 链接 fragment 里的行号和平台给的
         *   `options.line` 都要落到编辑器。优先级：显式 `options.line` > `#L24`；
         *   都没有就省略（不猜 1，避免"点了却跳到第一行"的假定位）。
         */
        const line = lineFromLinkValue(path, options?.line)
        const resolved = resolveDocPath(dir, path)
        if (resolved === undefined) {
          // 本地链接解析不出来（`..` 逃逸 / 非法字符）：给提示，别让点击像没反应。
          setOutsideNotice(t('preview.outsideWorkspace', { p1: path }))
          return
        }
        setOutsideNotice(undefined)
        onOpenPath(resolved, 'single', line)
      },
      fileImages: {
        fileDrag: NO_FILE_DRAG,
        resolve: (path: string): string | undefined => {
          const resolved = resolveDocPath(dir, path)
          if (resolved === undefined) return undefined
          if (!isInlineMedia(resolved)) return undefined
          return fileUrl(target.sessionId, resolved, false)
        },
        // `ImageLightboxLabels & {open, loading, failed}` —— 灯箱对话框的无障碍名、
        // 关闭按钮名，加上打开/加载中/失败三个提示。
        labels: {
          dialog: t('preview.image'),
          close: t('common.close'),
          open: t('preview.image'),
          loading: t('preview.loading'),
          // ⚠️ 平台把这一句**原样**拼到 alt 前面（result: `${failed} · ${alt}`），
          //    所以它不能带占位符。
          failed: t('preview.imageFailed'),
        },
      },
    }),
    [dir, target.sessionId, onOpenPath],
  )

  const pathImages = useMemo(
    () => ({
      resolve: (value: string): string | undefined => {
        const resolved = resolveDocPath(dir, value)
        if (resolved === undefined) return undefined
        return fileUrl(target.sessionId, resolved, false)
      },
    }),
    [dir, target.sessionId],
  )

  const host = useRef<HTMLDivElement | null>(null)
  const headings = useMemo(() => parseHeadings(text), [text])
  // 按 ```mermaid 围栏切段：非图部分交给平台渲染器（排版和对话区一致），
  // 图部分自己画。没有图时就是一段，等价于原来的行为。
  const segments = useMemo(() => splitMermaid(text), [text])

  return (
    <div className="dsh-files-markdown">
      {outsideNotice === undefined ? null : (
        <p className="dsh-files-outside-notice" role="status" data-files-outside-notice="">
          {outsideNotice}
        </p>
      )}
      <Outline headings={headings} container={host} />
      <div className="dsh-files-markdown-body" ref={host}>
        <MarkdownDelegateProvider
          openFile={delegate.openFile}
          fileImages={delegate.fileImages}
        >
          {segments.map((segment) =>
            segment.kind === 'mermaid' ? (
              <MermaidDiagram key={segment.key} code={segment.text} id={`files-${target.sessionId}-${segment.key}-${String(text.length)}`} />
            ) : (
              <MarkdownText
                key={segment.key}
                text={segment.text}
                labels={labels}
                pathImages={pathImages}
                variant="body"
              />
            ),
          )}
        </MarkdownDelegateProvider>
      </div>
    </div>
  )
}

/** `MarkdownText` 的界面文案缓存（身份按文案内容稳定）。 */
let labelCache: { readonly key: string; readonly value: MarkdownLabels } | undefined

/**
 * 取 `MarkdownText` 需要的文案。
 *
 * ⚠️ **不要**改成"每次新建对象"：`MarkdownText` 的文档写着新身份会丢弃流式
 * 渲染缓存。也**不要**改成 `useMemo(…, [])`：那样切语言不更新。
 *
 * @returns 文案；语言不变时是同一个对象。
 */
function markdownLabels(): MarkdownLabels {
  const copyLabel = t('markdown.copy')
  const copiedLabel = t('markdown.copied')
  const footnotes = t('markdown.footnotes')
  const codeLabel = t('markdown.codeBlock.title')
  const wrapLabel = t('markdown.codeBlock.wrap')
  const unwrapLabel = t('markdown.codeBlock.unwrap')
  const key = [copyLabel, copiedLabel, footnotes, codeLabel, wrapLabel, unwrapLabel].join('\u0000')
  if (labelCache !== undefined && labelCache.key === key) return labelCache.value
  const value: MarkdownLabels = {
    code: {
      copyLabel,
      copiedLabel,
      // ★ 不传这一项代码块就不是卡片 —— 理由见文件头"复用的口径"。
      toolbarLabels: { codeLabel, wrapLabel, unwrapLabel },
    },
    footnotes,
  }
  labelCache = { key, value }
  return value
}
