/**
 * 位置选择列表的**纯视图**（票 06）。
 *
 * 为什么是 React 组件：列表要能被服务端渲染测试（`renderToStaticMarkup`）直接
 * 断言「标题 / 行号 / 上下文 / 路径 / 选中态」，和仓库里 quick-open / 设置页的
 * 视图测试同一套做法；真正的挂载、键盘与关闭逻辑在 `location-chooser.ts`。
 *
 * 复用 `.dsh-files-symbol-menu*` 那套样式（符号候选 / 大纲共用），不新造一套视觉。
 */
import type { ReactNode } from 'react'
import { IconCloseOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import { t } from '../locale/index.js'
import { locationChoiceKey, type LocationChoice } from './location-choice.js'

/** 列表 props。 */
export interface LocationChooserProps {
  /** 标题（已翻译）。 */
  readonly title: string
  /** 底部操作提示（已翻译）。 */
  readonly hint: string
  /** 候选位置。 */
  readonly choices: readonly LocationChoice[]
  /** 当前键盘选中的下标（0-based）。 */
  readonly activeIndex: number
  /** 鼠标悬浮某一行（同步选中态）。 */
  readonly onHover: (index: number) => void
  /** 选择某一行（回车 / 点击）。 */
  readonly onSelect: (index: number) => void
  /** 取消（Esc / 点外面）。 */
  readonly onCancel: () => void
  /** 视口坐标（由宿主按编辑器位置摆放）。 */
  readonly left: number
  /** 视口坐标。 */
  readonly top: number
}

/**
 * 位置选择列表。
 *
 * 可访问性：`role="listbox"` + `role="option"` + `aria-selected`，标题进
 * `aria-label`，底部提示用 `aria-live="polite"` 播报移动结果（读屏用户）。
 *
 * @param props - 见 {@link LocationChooserProps}。
 * @returns 浮层节点。
 */
export function LocationChooser(props: LocationChooserProps): ReactNode {
  const { title, hint, choices, activeIndex, onHover, onSelect, onCancel, left, top } = props
  return (
    <div
      className="dsh-files-symbol-menu"
      role="dialog"
      aria-label={title}
      style={{ left: `${String(left)}px`, top: `${String(top)}px` }}
    >
      <div className="dsh-files-symbol-menu-title">{title}</div>
      <div className="dsh-files-symbol-menu-body" role="listbox" aria-label={title}>
        {choices.map((choice, index) => (
          <button
            key={locationChoiceKey(choice)}
            type="button"
            role="option"
            aria-selected={index === activeIndex}
            className={index === activeIndex ? 'dsh-files-symbol-item is-active' : 'dsh-files-symbol-item'}
            onMouseEnter={() => {
              onHover(index)
            }}
            onClick={() => {
              onSelect(index)
            }}
          >
            <span className="dsh-files-symbol-kind">{`L${String(choice.line)}`}</span>
            <span className="dsh-files-symbol-name">{choice.context ?? choice.displayName}</span>
            <span className="dsh-files-symbol-where" title={choice.displayPath}>
              {choice.displayPath}
            </span>
          </button>
        ))}
      </div>
      <div className="dsh-files-symbol-menu-hint" aria-live="polite">
        {choices[activeIndex] === undefined
          ? hint
          : `${hint} · ${String(activeIndex + 1)}/${String(choices.length)}`}
      </div>
      <button
        type="button"
        className="dsh-files-symbol-menu-close"
        aria-label={t('common.close')}
        title={t('common.close')}
        onClick={() => {
          onCancel()
        }}
      >
        <IconCloseOutlineMedium size={12} />
      </button>
    </div>
  )
}
