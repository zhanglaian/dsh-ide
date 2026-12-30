/**
 * 「启动管理」在「IDE 配置」里的**两块节面板**：`runs.jdtls` 与 `runs.general`。
 *
 * ## 为什么拆成两个组件
 *
 * 旧版是一整块「启动管理」面板：JDTLS（Java 专属）和通用只读运行配置挤在同一页。
 * 按 spec 的域/节分配拆开：
 *
 * | 节（面板 id） | 域 | 内容 |
 * | --- | --- | --- |
 * | `runs.jdtls` | Java（order 10） | JDTLS 启用 / 路径 / 堆 / 下载 URL / sha256 / 安装 / 状态 |
 * | `runs.general` | 运行（order 60） | 通用只读运行配置（开关、并发、日志、轮询） |
 *
 * 两个组件各自取数、各自动作，互不影响：Java 页只渲染 JDTLS 面板，运行域只渲染
 * 通用面板；任一块读取失败只影响它自己。
 *
 * ## 页面报标题，面板不重复
 *
 * 节标题由「IDE 配置」页按节声明渲染（`runs.jdtls` 的 label =
 * `settings.jdtls.title`，`runs.general` 的 label = `settings.general.title`），
 * 所以面板**不再画自己的大标题**，开头只留一句 12px 的 lede 说明"这一页是什么、
 * 值从哪来"。JDTLS 面板内部只保留「语言服务状态」这个子标题。
 *
 * ## 样式
 *
 * 照抄平台设置页的度量（`dsh-client-ui-primitives/lib/settings-form/fields.module.css`）
 * 与已经重做过的 `dsh-tunnel-core/src/client/styles.ts`：680px 内容宽、12px 分组
 * 标题、只读键值用 2 列网格 + `bg-layer-2` 底 + 0.5px `border-l2` 边。
 *
 * 类名前缀用本包自己的 `dsh-runs-`：仓库级回归 `test/css-namespace.test.mjs`
 * 要求同一个 `.dsh-*` 类名只能在一个包里定义 —— 所以**只抄度量和令牌，不抄类名**。
 *
 * ⚠️ 下面这段 CSS 是**模板字符串**，里面不能出现反引号（会提前闭合，踩过）。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { runsClient, type RunsEffectiveConfig } from './remote.js'
import { t } from './locale/index.js'
import {
  RUNS_IDE_CONFIG_GENERAL_SECTION_ID,
} from './ide-config.js'

/**
 * 等宽字体栈。
 *
 * ⚠️ 平台主题表里**没有** `--dsw-font-mono-family`，只能写栈。这一段在模板字符串
 *    **外**，注释里可以有反引号。
 */
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace"

/**
 * 两块节面板共用的样式。
 *
 * 注释里写的是"为什么"：平台设置页是**扁平的行 + 0.5px 发丝线**，不是"整页等宽
 * 的一坨 key = value"；后者读起来像在看日志，用户找不到"哪个是超时"。
 */
/*
 * 票 17：平台的**设置表单服务**（`ctx.configForms`）按 loader entry id 读写
 * Config schema 里的字段。设置页拿到 ctx 之后可选地接它：
 * - 有它 → URL/sha256 可以就地编辑并落盘（走平台设置文档，与插件页的配置同一份）；
 * - 没有 → 退回只读展示 + 「去改 patch」提示（不假装能存）。
 */
let settingsContext: Context | undefined

/**
 * 安装设置页用的上下文（由 `index.tsx` 在 apply 里调）。
 * @param ctx - 客户端作用域。
 */
export function setSettingsContext(ctx: Context | undefined): void {
  settingsContext = ctx
}

/** 本包在 profile 里的 loader entry id（`packages/base/dsh-ide/cordis.patch.yml`）。 */
const SETTINGS_ENTRY_ID = 'devtools-runs'

/** `configForms.get()` 返回的单命名空间表单的**结构子集**（不 import 平台包，避免硬依赖）。 */
interface ConfigFormSnapshotLike {
  readonly status: 'loading' | 'ready' | 'unavailable'
  readonly value?: Record<string, unknown> | undefined
  readonly writable?: boolean | undefined
}

interface ConfigFormLike {
  getSnapshot(): ConfigFormSnapshotLike
  subscribe(listener: () => void): () => void
  set(field: string, value: unknown): Promise<boolean>
}

interface ConfigFormsLike {
  get(entryId: string): ConfigFormLike
}

/**
 * 取 JDTLS 配置表单的快照：优先平台表单里的**生效值 + 可写性**。
 *
 * @returns 表单；平台设置服务缺席时 undefined。
 */
function useConfigForm(): ConfigFormLike | undefined {
  const form = useMemo(() => {
    const forms = settingsContext?.get('configForms') as ConfigFormsLike | undefined
    return forms?.get(SETTINGS_ENTRY_ID)
  }, [])
  return form
}

const SETTINGS_CSS = `
/* 外壳：填满「IDE 配置」给的统一内容列（宽度由外壳管），字号/行高与平台设置页一致。 */
.dsh-runs-settings { width: 100%; padding: 0; color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-family); font-size: 13px; line-height: 1.5; }
/* 开头一句说明：节标题由页面报，这里不再重复标题。 */
.dsh-runs-lede { margin: 4px 0 0; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-tertiary); }
/* 加载/错误状态。错误用状态色，加载中的灰字不要抢注意力。 */
.dsh-runs-status { margin: 12px 0 0; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-tertiary); }
.dsh-runs-status.is-error { color: var(--dsw-alias-state-error-primary); }
/* 四组只读值收在一张浅底卡片里，用发丝线分段，避免四个等权边框互相打架。 */
.dsh-runs-groups { display: flex; flex-direction: column; overflow: hidden; border: .5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform); }
.dsh-runs-section { margin-top: 0; padding: 13px 16px; border-top: .5px solid var(--dsw-alias-border-l1); }
.dsh-runs-section:first-child { border-top: 0; }
.dsh-runs-section-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
.dsh-runs-section-head > h4 { flex: 1; min-width: 0; margin: 0; font-size: 11px; font-weight: 600; letter-spacing: .04em; color: var(--dsw-alias-label-tertiary); }
/* 只读键值：键在上、值在下，列数随宽度自适应。 */
.dsh-runs-kv { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px 22px; margin: 0; padding: 0; border: 0; background: transparent; }
.dsh-runs-kv-row { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dsh-runs-kv-line { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.dsh-runs-kv-key { flex: none; font-family: ${MONO}; font-size: 11px; line-height: 17px; color: var(--dsw-alias-label-secondary); }
.dsh-runs-kv-val { min-width: 0; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); font-size: 12.5px; line-height: 19px; }
/* 枚举值（logLevel）与布尔值之外的裸数字保留等宽：逐位对得上配置。 */
.dsh-runs-kv-val.is-mono { font-family: ${MONO}; font-size: 12px; }
.dsh-runs-kv-note { font-size: 11.5px; line-height: 17px; color: var(--dsw-alias-label-secondary); }
/* 底部提示：和平台设置页一样，用一条发丝线把它和上面的分组分开。 */
.dsh-runs-hint { margin: 14px 0 0; padding-top: 12px; border-top: .5px solid var(--dsw-alias-border-l1); font-size: 12px; line-height: 19px; color: var(--dsw-alias-label-secondary); }
/*
 * 「检测 jdtls」按钮：设置页里唯一一个动作。
 * 描边而不是实心 —— 它不是这一页的主行动，实心会把注意力从"看配置"上拉走。
 */
.dsh-runs-btn { flex: none; height: 24px; padding: 0 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font-family: inherit; font-size: 12px; cursor: pointer; transition: background 120ms ease, color 120ms ease, border-color 120ms ease; }
.dsh-runs-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l3); }
.dsh-runs-btn:disabled { opacity: 0.5; cursor: default; }
.dsh-runs-btn:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
/* 可编辑字段（票 17：jdtls URL / sha256）：和只读键值同一套发丝线，但输入框是正文色。 */
.dsh-runs-field { display: flex; flex-direction: column; gap: 4px; margin-top: 10px; }
.dsh-runs-field-label { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dsh-runs-field-row { display: flex; gap: 8px; align-items: center; min-width: 0; }
.dsh-runs-input { flex: 1 1 auto; min-width: 0; height: 26px; padding: 0 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-family: ${MONO}; font-size: 11.5px; }
.dsh-runs-input:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dsh-runs-check { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dsh-runs-status.ok { color: var(--dsw-alias-state-success-primary); }
.dsh-runs-sessions { margin-top: 10px; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); display: flex; flex-direction: column; gap: 6px; }
.dsh-runs-session { display: flex; flex-direction: column; gap: 2px; font-size: 12px; line-height: 1.5; }
.dsh-runs-session-head { display: flex; gap: 8px; align-items: baseline; min-width: 0; }
.dsh-runs-session-root { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-secondary); }
.dsh-runs-session-phase { flex: none; font-family: ${MONO}; font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.dsh-runs-session-phase.is-ready { color: var(--dsw-alias-state-success-primary); }
.dsh-runs-session-phase.is-failed { color: var(--dsw-alias-state-error-primary); }
.dsh-runs-session-msg { color: var(--dsw-alias-label-tertiary); word-break: break-word; }
`

/** 只读键值网格里的一格。 */
interface ConfigRow {
  /** 配置键名 —— 和 patch 里的 `config:` 段逐字对应，不翻译。 */
  readonly key: string
  readonly value: string
  /** 等宽（枚举/数字这类"要逐位对"的值）。 */
  readonly mono?: boolean
  /** 人读说明（单位、含义）。 */
  readonly note?: string
}

/** 一个语义分组（通用面板里的小标题 + 行）。 */
interface ConfigGroup {
  readonly title: string
  readonly rows: readonly ConfigRow[]
}

/** 布尔值统一走 t() 的「是/否」——裸 true/false 对非开发者不友好。 */
function bool(value: boolean): string {
  return value ? t('settings.yes') : t('settings.no')
}

/**
 * 通用运行配置：按语义分组摊开**只读**的生效配置。
 *
 * ★ 分组是这一块的主要可读性来源：11 个键平铺时，用户找"哪个是超时"要一行行扫。
 *   键名**保持原样**（不翻译）：用户拿它去 patch 的 `config:` 段里搜得到。
 * ★ JDTLS 的键不在这里：它们归 `runs.jdtls`（Java 域），两节不能混。
 *
 * @param config - host 侧回传的生效配置。
 * @returns 分组后的行。
 */
function generalGroups(config: RunsEffectiveConfig): readonly ConfigGroup[] {
  return [
    {
      title: t('settings.groupToggles'),
      rows: [
        { key: 'enabled', value: bool(config.enabled) },
        { key: 'panel', value: bool(config.panel) },
        { key: 'tools', value: bool(config.tools) },
      ],
    },
    {
      title: t('settings.groupConcurrency'),
      rows: [
        { key: 'maxConcurrentRuns', value: String(config.maxConcurrentRuns), note: t('settings.unit.runs') },
        { key: 'middlewareReadyMs', value: String(config.middlewareReadyMs), note: t('settings.unit.ms') },
        { key: 'graceMs', value: String(config.graceMs), note: t('settings.unit.ms') },
      ],
    },
    {
      title: t('settings.groupLogs'),
      rows: [
        { key: 'logLevel', value: config.logLevel, mono: true },
        { key: 'logMaxBytes', value: String(config.logMaxBytes), note: t('settings.unit.bytes') },
        { key: 'logSpillBytes', value: String(config.logSpillBytes), note: t('settings.unit.bytes') },
      ],
    },
    {
      title: t('settings.groupPolling'),
      rows: [
        { key: 'logPollMs', value: String(config.logPollMs), note: t('settings.unit.ms') },
        { key: 'idlePollMs', value: String(config.idlePollMs), note: t('settings.unit.ms') },
      ],
    },
  ]
}


/** 面板读到的配置状态；`pending` 时只渲染外壳与一句可读说明。 */
interface EffectiveConfigState {
  readonly status: 'pending' | 'ok' | 'error'
  readonly config?: RunsEffectiveConfig | undefined
  readonly text: string
}

/**
 * 读一次生效配置。
 *
 * @param initial - 预载配置（SSR / 测试）；给了就不再等异步读。
 * @returns 配置状态。
 */
function useEffectiveConfig(initial: RunsEffectiveConfig | undefined): EffectiveConfigState {
  const [state, setState] = useState<EffectiveConfigState>(() =>
    initial === undefined
      ? { status: 'pending', text: t('settings.readingHostConfiguration') }
      : { status: 'ok', config: initial, text: '' },
  )

  useEffect(() => {
    if (initial !== undefined) return
    let alive = true
    const client = runsClient()
    if (client === undefined) {
      setState({ status: 'error', text: t('settings.remoteReady') })
      return () => {
        alive = false
      }
    }
    client.runs.effectiveConfig().then(
      (result) => {
        if (!alive) return
        if (!result.ok) {
          setState({ status: 'error', text: t('settings.failedRead', { p1: JSON.stringify(result.error) }) })
          return
        }
        setState({ status: 'ok', config: result.value, text: '' })
      },
      (error: unknown) => {
        if (alive) setState({ status: 'error', text: t('settings.unexpectedError', { p1: String(error) }) })
      },
    )
    return () => {
      alive = false
    }
  }, [initial])

  return state
}

/** 两块节面板的公共外壳（节标题由页面渲染，这里只给 lede + 内容）。 */
function SectionFrame({
  section,
  status,
  lede,
  children,
}: {
  readonly section: string
  readonly status: string
  readonly lede?: string | undefined
  readonly children: ReactNode
}): ReactNode {
  return (
    <div className="dsh-runs-settings" data-devtools-settings={status} data-devtools-section={section}>
      <style>{SETTINGS_CSS}</style>
      {lede === undefined ? null : <p className="dsh-runs-lede">{lede}</p>}
      {children}
    </div>
  )
}

/** 只读键值网格。 */
function ConfigGrid({ rows }: { readonly rows: readonly ConfigRow[] }): ReactNode {
  return (
    <div className="dsh-runs-kv">
      {rows.map((row) => (
        <div className="dsh-runs-kv-row" key={row.key}>
          <div className="dsh-runs-kv-line">
            <span className="dsh-runs-kv-key">{row.key}</span>
            <span className={row.mono === true ? 'dsh-runs-kv-val is-mono' : 'dsh-runs-kv-val'} title={row.value}>
              {row.value}
            </span>
          </div>
          {row.note === undefined ? null : <span className="dsh-runs-kv-note">{row.note}</span>}
        </div>
      ))}
    </div>
  )
}

/** 读配置期间/失败时的一句说明（不白屏）。 */
function LoadingNote({ state }: { readonly state: EffectiveConfigState }): ReactNode {
  return <p className={state.status === 'error' ? 'dsh-runs-status is-error' : 'dsh-runs-status'}>{state.text}</p>
}

/** 两块节面板的可选 props。 */
export interface RunsSectionProps {
  /**
   * 已读到的生效配置。
   *
   * 预载入口：SSR / 测试直接给一份配置就不走异步读（槽框架渲染时不传，照常读）。
   */
  readonly initial?: RunsEffectiveConfig | undefined
}

/**
 * 「通用运行配置」节面板（`runs.general`，运行域）。
 *
 * @param props - 可选的预载配置。
 * @returns 通用只读配置。
 */
export function GeneralRunsSection({ initial }: RunsSectionProps = {}): ReactNode {
  const state = useEffectiveConfig(initial)

  if (state.config === undefined) {
    return (
      <SectionFrame section={RUNS_IDE_CONFIG_GENERAL_SECTION_ID} status={state.status}>
        <LoadingNote state={state} />
      </SectionFrame>
    )
  }

  return (
    <SectionFrame section={RUNS_IDE_CONFIG_GENERAL_SECTION_ID} status="ok">
      <div className="dsh-runs-groups">
        {generalGroups(state.config).map((group) => (
          <div className="dsh-runs-section" key={group.title}>
            <div className="dsh-runs-section-head">
              <h4>{group.title}</h4>
            </div>
            <ConfigGrid rows={group.rows} />
          </div>
        ))}
      </div>
      <p className="dsh-runs-hint">{t('settings.changeConfigurationAdd')}</p>
    </SectionFrame>
  )
}
