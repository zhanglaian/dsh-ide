/**
 * 「文件」组面板 —— **只读地摊开"生效配置"**。
 *
 * ## 这一页现在是「IDE 配置」只读抽屉里的「文件」面板
 *
 * 以前它是「开发工具」设置页里的一个页签。现在注册进
 * 「IDE 配置」的 `ide.config.panel` 子槽，id = 组 id `files`；旧页签已撤掉，避免
 * 同一项两处可改。页面不读设置弹层的 context，也不吃 props，所以能独立 SSR。
 * 节标题与说明由外壳的只读抽屉渲染，所以这一页不再画自己的大标题与长 lede，
 * 只留下生效值网格与一句来源提示。
 *
 * ## 为什么没有可编辑的表单
 *
 * 插件的配置项（体积上限、预览模式、HTML 预览开关…）是**部署决策**：
 * 它们决定"这个插件允许多大的文件进编辑器"、"要不要把工作区的 HTML 放进
 * 沙箱渲染"。这类东西该写在 `cordis.patch.yml` 里、跟着版本走，而不是让每个
 * 用户在设置界面里各改一套（然后"我这里能编辑 20 MiB 的文件"变成一个没法复现的
 * 问题）。
 *
 * 所以这一页显示**生效值**，并指出它们从哪里来。用户想知道"为什么 5 MiB 的
 * 文件不能编辑"，答案在这一页上。
 *
 * ⚠️ 对照 `dsh-ide-git` 的设置页：那边有可编辑项（提交信息 AI 设置），
 * 因为那是**用户偏好**。判断标准是"这个值该不该因人而异"。
 *
 * ## 样式为什么是手写 CSS 而不是平台原语
 *
 * 度量照抄平台设置页（`dsh-client-ui-primitives/lib/settings-form/fields.module.css`）
 * 与已经重做过的 `dsh-tunnel-core/src/client/styles.ts`：680px 内容宽、12px 分组
 * 标题、只读键值用 2 列网格 + `bg-layer-2` 底 + 0.5px `border-l2` 边。类名前缀
 * 用本包自己的 `dsh-files-`：仓库级回归 `test/css-namespace.test.mjs` 要求同一个
 * `.dsh-*` 类名只能在一个包里定义 —— 所以**只抄度量和令牌，不抄类名**。
 *
 * ⚠️ 下面这段 CSS 是**模板字符串**，里面不能出现反引号（会提前闭合，踩过）。
 */
import { useEffect, useState, type ReactNode } from 'react'
import type { FilesCaps } from '../contract.js'
import { DEFAULT_CAPS, currentCaps, loadCaps } from './api.js'
import { t } from './locale/index.js'

/**
 * 等宽字体栈。
 *
 * ⚠️ 平台主题表里**没有** `--dsw-font-mono-family`（只有 markdown 那几个），所以
 *    只能写栈。这一段在模板字符串**外**，注释里可以有反引号。
 */
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace"

/**
 * 这一节的样式。
 *
 * 注释里写的是"为什么"：平台设置页是**扁平的行 + 0.5px 发丝线**，不是"每个区块
 * 一个带边框的盒子"；第一版那种裸 `<table>` 和平台明显不是一套。
 */
const SETTINGS_CSS = `
/* 外壳：填满只读抽屉的正文列；字号/行高保持平台的紧凑口径。 */
.dsh-files-settings { width: 100%; padding: 0; color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-family); font-size: 13px; line-height: 1.5; }
/* 错误条：读取失败时唯一需要抢注意力的东西，用状态错误色。 */
.dsh-files-alert { margin: 0 0 12px; padding: 10px 12px; border-radius: 10px; background: color-mix(in oklch, var(--dsw-alias-state-error-primary) 8%, transparent); color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 1.6; }
/* 只读键值：自适应列数。键在上、值在下，给路径与数字留出完整的阅读宽度。 */
.dsh-files-kv { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 14px 24px; margin: 0; padding: 14px 16px; border: .5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform); }
.dsh-files-kv-row { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.dsh-files-kv-line { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dsh-files-kv-key { color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 18px; }
.dsh-files-kv-val { min-width: 0; color: var(--dsw-alias-label-primary); font-size: 13px; font-weight: 500; line-height: 20px; overflow-wrap: anywhere; }
.dsh-files-kv-val.is-mono { font-family: ${MONO}; font-size: 12px; }
.dsh-files-kv-note { font-size: 11.5px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
/* 底部提示：用一条发丝线把它和上面的只读值分开。 */
.dsh-files-hint { margin: 14px 0 0; padding-top: 12px; border-top: .5px solid var(--dsw-alias-border-l1); font-size: 12px; line-height: 19px; color: var(--dsw-alias-label-secondary); }
`

/** 页面状态。 */
interface PageState {
  readonly status: 'loading' | 'ready' | 'error'
  readonly caps: FilesCaps
  readonly text: string
}

/** 只读键值网格里的一格。 */
interface CapRow {
  readonly label: string
  readonly value: string
  /** 等宽（体积、字节数这类"要逐位念"的值）。 */
  readonly mono?: boolean
  /** 人读说明：布尔值光一个"是/否"信息不够，得说清它管什么。 */
  readonly note?: string
}

/**
 * 设置页正文。
 *
 * @returns 生效配置。
 */
export function SettingsSection(): ReactNode {
  const [state, setState] = useState<PageState>({
    status: 'loading',
    caps: currentCaps() ?? DEFAULT_CAPS,
    text: '',
  })

  useEffect(() => {
    let alive = true
    void loadCaps().then(
      (caps) => {
        if (alive) setState({ status: 'ready', caps, text: '' })
      },
      (error: unknown) => {
        if (alive) setState({ status: 'error', caps: DEFAULT_CAPS, text: String(error) })
      },
    )
    return () => {
      alive = false
    }
  }, [])

  const caps = state.caps
  const rows: CapRow[] = [
    { label: t('settings.maxEditableBytes'), value: formatBytes(caps.maxEditableBytes), mono: true },
    { label: t('settings.pageBytes'), value: formatBytes(caps.pageBytes), mono: true },
    {
      label: t('settings.htmlPreview'),
      value: caps.htmlPreview ? t('settings.yes') : t('settings.no'),
      note: t('settings.htmlPreview.note'),
    },
  ]

  return (
    <div className="dsh-files-settings" data-devtools-settings={state.status}>
      <style>{SETTINGS_CSS}</style>
      {state.status === 'error' ? <p className="dsh-files-alert">{state.text}</p> : null}
      <div className="dsh-files-kv">
        {rows.map((row) => (
          <div className="dsh-files-kv-row" key={row.label}>
            <div className="dsh-files-kv-line">
              <span className="dsh-files-kv-key">{row.label}</span>
              <span
                className={row.mono === true ? 'dsh-files-kv-val is-mono' : 'dsh-files-kv-val'}
                title={row.value}
              >
                {row.value}
              </span>
            </div>
            {row.note === undefined ? null : <span className="dsh-files-kv-note">{row.note}</span>}
          </div>
        ))}
      </div>
      <p className="dsh-files-hint">{t('settings.hint')}</p>
    </div>
  )
}

/**
 * 人读的字节数。
 *
 * @param bytes - 字节数。
 * @returns 例如 `5.0 MiB`。
 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}
