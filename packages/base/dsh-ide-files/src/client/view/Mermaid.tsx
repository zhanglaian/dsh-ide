/**
 * Mermaid 图渲染。
 *
 * ## 为什么单独开一个 chunk
 *
 * Mermaid 是**几 MB** 的库（还带自己的布局引擎）。打进主 bundle 会让每个用户
 * 一进界面就付这个代价，而绝大多数会话里根本没有图。所以它走
 * `chunk-mermaid.js`：只有真的渲染第一张图时才注入 `<script>`（见
 * `chunk-loader.ts`）。代价是首图有 ~100ms 的加载窗口 —— 这段时间显示骨架。
 *
 * ## 安全
 *
 * 图源码来自**工作区里的文件**，不是可信输入。所以两道处理：
 * 1. Mermaid 用 `securityLevel: 'strict'`（它自己会关掉脚本和点击回调）；
 * 2. 出来的 SVG 再过一遍 `DOMPurify`，只留 SVG 剖面。
 * 详见 `chunks/mermaid.ts`。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useChunk } from '../chunk-loader.js'
import { t } from '../locale/index.js'
import { Spinner } from './ui.js'

/** 图组件的 props。 */
export interface MermaidDiagramProps {
  /** 图源码。 */
  readonly code: string
  /** 稳定 id（Mermaid 要求每个图一个唯一 id）。 */
  readonly id: string
}

/**
 * 画一张 Mermaid 图。
 *
 * @param props - 见 {@link MermaidDiagramProps}。
 * @returns 渲染结果。
 */
export function MermaidDiagram({ code, id }: MermaidDiagramProps): ReactNode {
  const host = useRef<HTMLDivElement | null>(null)
  const [failed, setFailed] = useState<string | undefined>(undefined)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    let alive = true
    setFailed(undefined)
    setReady(false)
    void (async () => {
      try {
        const render = await useChunk('mermaid')
        const svg = await render(code, id)
        if (!alive) return
        const element = host.current
        if (element === null) return
        element.innerHTML = svg
        setReady(true)
      } catch (error) {
        if (!alive) return
        // ⚠️ 图源码写错是**常态**（用户正在编辑）。所以要显示错误而不是空白 ——
        //    否则看起来像"预览坏了"，用户会去查插件。
        setFailed(error instanceof Error ? error.message : String(error))
      }
    })()
    return () => {
      alive = false
    }
  }, [code, id])

  return (
    <div className="dsh-files-diagram" data-files-diagram={id}>
      {failed === undefined ? null : (
        <div className="dsh-files-banner is-error">
          <span>{t('mermaid.failed')}</span>
          <code className="dsh-files-muted">{failed}</code>
        </div>
      )}
      {failed !== undefined || ready ? null : (
        <div className="dsh-files-empty">
          <Spinner />
          <p>{t('mermaid.loading')}</p>
        </div>
      )}
      <div className="dsh-files-diagram-body" ref={host} />
    </div>
  )
}

/** `.mmd` 文件预览的 props。 */
export interface MermaidPreviewProps {
  /** 图源码。 */
  readonly text: string
  /** 稳定的图 id 前缀（同一个文件重复渲染要换 id，否则 Mermaid 会复用旧图）。 */
  readonly id: string
}

/**
 * `.mmd` / `.mermaid` 文件的预览：图 + 可折叠源码。
 *
 * 源码默认**折起来**：`.mmd` 的内容就是图，展开是排查用的。
 *
 * @param props - 见 {@link MermaidPreviewProps}。
 * @returns 渲染结果。
 */
export function MermaidPreview({ text, id }: MermaidPreviewProps): ReactNode {
  const [showSource, setShowSource] = useState(false)
  return (
    <div className="dsh-files-mermaid-file">
      <MermaidDiagram code={text} id={id} />
      <div className="dsh-files-mermaid-source">
        <button
          type="button"
          className="dsh-files-btn"
          onClick={() => {
            setShowSource((previous) => !previous)
          }}
        >
          {showSource ? t('markdown.preview') : t('markdown.source')}
        </button>
        {showSource ? <pre className="dsh-files-paged-text">{text}</pre> : null}
      </div>
    </div>
  )
}
