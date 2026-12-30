/**
 * 浮动目录（TOC）。
 *
 * 标题从**原文**抽（见 `outline.ts` 的说明），点击时回渲染容器里找第 N 个
 * `h1..h6` 滚过去。
 *
 * 只在标题 ≥ {@link MIN_HEADINGS} 个时出现 —— 两三个标题的文档不需要目录，
 * 多出来的一块反而挡住正文。
 *
 * ## 默认**收起**
 *
 * 用户："现在这个 md 的展示，太丑了，为什么不是官方支持的 md 展示。"
 * 平台官方的文档预览**没有目录**这个浮层，默认摊开一个 240px 的卡片悬在正文
 * 右上角，就是"不像官方"最直接的一块。所以默认只留一颗「大纲」按钮：
 *
 * - 默认状态 = 官方那种干净的正文（按钮在右上角，12px，不抢注意力）；
 * - 展开后**也不会压住正文** —— `styles.ts` 用 `:has()` 给正文让出装订线；
 * - 目录本身是参考实现里就有的能力（实施方案 Phase 5.4），所以只改默认态，不删。
 */
import { useState, type ReactNode, type RefObject } from 'react'
import { t } from '../locale/index.js'
import { scrollToHeading, type Heading } from './outline.js'

/** 少于这个数就不显示目录。 */
const MIN_HEADINGS = 3

/** `Outline` 的 props。 */
export interface OutlineProps {
  /** 标题列表。 */
  readonly headings: readonly Heading[]
  /** 渲染容器（用来定位标题元素）。 */
  readonly container: RefObject<HTMLElement | null>
}

/**
 * 渲染浮动目录。
 *
 * @param props - 见 {@link OutlineProps}。
 * @returns 渲染结果；标题不够多时返回 `null`。
 */
export function Outline({ headings, container }: OutlineProps): ReactNode {
  // ★ 默认收起 —— 理由见文件头「默认收起」。
  const [collapsed, setCollapsed] = useState(true)
  const [active, setActive] = useState(0)
  if (headings.length < MIN_HEADINGS) return null

  return (
    <nav className="dsh-files-toc" data-files-toc="" aria-label={t('markdown.toc')}>
      <button
        type="button"
        className="dsh-files-toc-toggle"
        aria-expanded={!collapsed}
        onClick={() => {
          setCollapsed((previous) => !previous)
        }}
      >
        {t('markdown.toc')}
      </button>
      {collapsed ? null : (
        <ol className="dsh-files-toc-list">
          {headings.map((heading, index) => (
            <li
              // 标题会重复，序号才唯一。
              key={`${String(index)}:${heading.text}`}
              className="dsh-files-toc-item"
              data-level={heading.level}
            >
              <button
                type="button"
                className={index === active ? 'dsh-files-toc-link is-active' : 'dsh-files-toc-link'}
                onClick={() => {
                  setActive(index)
                  scrollToHeading(container.current, index)
                }}
              >
                {heading.text}
              </button>
            </li>
          ))}
        </ol>
      )}
    </nav>
  )
}
