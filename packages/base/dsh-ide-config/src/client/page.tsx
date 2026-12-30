/**
 * 「IDE 配置」页 —— 左侧栏那条入口打开的 **main 面板**。
 *
 * ## 页面骨架
 *
 * 顶部固定栏只有两样东西：标题与跨域搜索。下面分两列：
 * 左侧是**分层目录**（基础 / 扩展 → 域 → 节），右侧是当前域。
 *
 * 基础 / 扩展分组与域都可折叠；点域会选中并展开它的节目录，点节滚动到对应内容并
 * 高亮，右侧按 order 纵向展示该域的全部可配置节。域标题 + 说明固定在上方，滚动内容
 * 时左侧当前节随阅读位置同步（scroll spy）。
 *
 * ## 只读节不展示
 *
 * 声明 `surface: 'diagnostics'` 的整节只读内容不出现在左侧目录、主内容区或搜索；
 * 页面只渲染可配置节。
 *
 * ## 搜索
 *
 * 搜索仍只读 `IdeConfigView`，不碰来源、不发请求；匹配规则在 `search.ts` 里，
 * 只覆盖 `settings` 节。点击结果跳到对应域与节，并标亮目标行。
 *
 * ## 内容宽度与滚动
 *
 * 页面只有一条文档列：`styles.ts` 的 `--dsh-ide-column`。左侧导航和右侧内容
 * 都从这条列里分宽度，贡献面板不再自己设 `max-width` 或 `margin: auto`。
 * 每个域保留自己的滚动容器，切域时回到顶部；点节或搜索跳转时滚到固定域头下方。
 *
 * ## 隐藏域仍然挂载
 *
 * 非当前域用 `hidden` 藏掉而不是卸载：节面板保留自己的输入草稿 / 展开状态，
 * SSR 也能一次看到所有域的状态。读屏只会读到当前可见的部分。
 */
import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconDeliverDocRegular,
  IconRightUpOutlineRegular,
  IconSearchOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRenderSlots,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots'
import type {
  IdeConfigDomainGroup,
  IdeConfigDomainView,
  IdeConfigGroupView,
  IdeConfigRowView,
  IdeConfigValue,
} from '@zhangzhian/dsh-ide-shared/ide-config'
import { projectIdeConfig } from '@zhangzhian/dsh-ide-shared/ide-config'
import { NS, type IdeConfigLocaleKey } from './locale/index.js'
import { IdeConfigUtilityBar } from './UtilityBar.js'
import { nextDomainIndex } from './nav.js'
import { matchSegments, searchIdeConfig, type IdeConfigSearchResult } from './search.js'
import { PANEL_SLOT } from './slots.js'
import { EXTENSIONS_TUTORIAL_URL } from './extensions-tutorial.js'
import {
  resetIdeConfigGroup,
  resetIdeConfigRow,
  retryIdeConfigGroup,
  startIdeConfig,
  useIdeConfigStoreView,
  writeIdeConfig,
} from './store.js'
import {
  jumpToIdeConfigRow,
  openIdeConfigDomain,
  openIdeConfigSection,
  setIdeConfigQuery,
  syncIdeConfigActiveSection,
  toggleIdeConfigDomain,
  toggleIdeConfigGroup,
  useIdeConfigUi,
  type IdeConfigUiHighlight,
} from './state.js'

/** 页面能用到的翻译函数形状（键是任意字符串：节与行的键来自贡献方）。 */
type Translate = (key: string, params?: Record<string, unknown>) => string

/** 框架注入的业务面：节面板账本（哪些节有自定义面板）。 */
export interface IdeConfigPageInjected {
  hooks: {
    /** 已注册 `ide.config.panel` 的节 id 集合（组件侧叫 `usePanels`）。 */
    panels: HostObservable<readonly string[]>
  }
}

/** 框架给 main 面板绑定的全部 props。 */
export type IdeConfigPageProps = PropsRuntime<'main'> &
  PropsLocale<typeof NS> &
  PropsRenderSlots<typeof PANEL_SLOT> &
  InjectFace<IdeConfigPageInjected>

/** `renderSlot` 的精确类型（子组件转手时用）。 */
type PageRenderSlot = IdeConfigPageProps['renderSlot']

/** 行内错误的来源：节 id → 键 → 可读原因。 */
type RowErrors = ReadonlyMap<string, string> | undefined

/** 一条设置行的 props。 */
interface SettingRowProps {
  readonly groupId: string
  readonly row: IdeConfigRowView
  readonly t: Translate
  readonly error: string | undefined
  readonly highlighted: boolean
}

/** 控件 props 的公共部分。 */
interface ControlProps {
  readonly groupId: string
  readonly row: IdeConfigRowView
  readonly id: string
  readonly describedBy: string | undefined
  readonly t: Translate
}

/**
 * 把命中的搜索词包成 `<mark>`。
 *
 * @param props - 原文与搜索词。
 * @returns 文本或高亮片段。
 */
function HighlightedText({ text, query }: { readonly text: string; readonly query: string }): ReactNode {
  return (
    <>
      {matchSegments(text, query).map((segment, index) =>
        segment.match ? <mark key={index}>{segment.text}</mark> : <span key={index}>{segment.text}</span>,
      )}
    </>
  )
}

/**
 * 搜索结果区（搜索框非空时替换普通域内容）。
 *
 * @param props - 搜索结果、原始查询与翻译函数。
 * @returns 结果列表或空态。
 */
function SearchResults({
  result,
  query,
  t,
}: {
  readonly result: IdeConfigSearchResult
  readonly query: string
  readonly t: Translate
}): ReactNode {
  const headingBase = useId()
  if (result.total === 0) {
    return (
      <div className="dsh-ide-config-search-empty" role="status">
        <p className="dsh-ide-config-search-empty-title">{t('search.emptyTitle')}</p>
        <p className="dsh-ide-config-search-empty-hint">{t('search.emptyHint')}</p>
      </div>
    )
  }
  return (
    <section
      className="dsh-ide-config-search-results"
      aria-label={t('search.resultsLabel', { query })}
      data-ide-config-results=""
    >
      <p className="dsh-ide-config-search-summary" role="status">
        {t('search.count', { count: result.total })}
      </p>
      {result.groups.map((group, groupIndex) => {
        const headingId = `${headingBase}-${groupIndex}`
        const singleSection = group.hits.length === 1 && group.hits[0]?.kind === 'section'
        return (
          <section
            key={`${group.domainId}/${group.sectionId}`}
            className="dsh-ide-config-search-group"
            data-ide-config-result-group={`${group.domainId}/${group.sectionId}`}
            aria-labelledby={headingId}
          >
            <header className="dsh-ide-config-search-group-head">
              <span className="dsh-ide-config-search-domain">{group.domainLabel}</span>
              <IconChevronRightOutlineRegular size={12} className="dsh-ide-config-search-domain-sep" aria-hidden="true" />
              <h2
                className={singleSection ? 'dsh-ide-config-visually-hidden' : 'dsh-ide-config-search-section'}
                id={headingId}
              >
                {group.sectionLabel}
              </h2>
            </header>
            <ul className="dsh-ide-config-search-list" role="list">
              {group.hits.map((hit, hitIndex) => (
                <li key={`${hit.domainId}/${hit.sectionId}/${hit.rowKey ?? 'section'}/${hitIndex}`}>
                  <button
                    type="button"
                    className={`dsh-ide-config-search-hit${hit.kind === 'section' ? ' is-section' : ''}`}
                    data-ide-config-result-row={hit.rowKey}
                    data-ide-config-result-kind={hit.kind}
                    onClick={() => {
                      jumpToIdeConfigRow(hit.domainId, hit.sectionId, hit.rowKey, hit.domainGroup)
                    }}
                  >
                    <span className="dsh-ide-config-search-hit-label">
                      <HighlightedText text={hit.label} query={query} />
                    </span>
                    {hit.kind === 'section' || hit.hint !== undefined ? (
                      <span className="dsh-ide-config-search-hit-hint">
                        {hit.hint === undefined ? (
                          t('search.openSection')
                        ) : (
                          <HighlightedText text={hit.hint} query={query} />
                        )}
                      </span>
                    ) : null}
                    <span className="dsh-ide-config-search-hit-arrow" aria-hidden="true">
                      <IconChevronRightOutlineRegular size={14} />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )
      })}
    </section>
  )
}

/**
 * 画一条配置行：标题 + 徽标 + 恢复默认 + 对应类型的控件 + hint / 行内错误。
 *
 * label 与控件用 `htmlFor` / `id` 关联；hint 与错误走 `aria-describedby`。
 *
 * @param props - 行声明、当前值、错误与是否高亮。
 * @returns 一行。
 */
function SettingRow({ groupId, row, t, error, highlighted }: SettingRowProps): ReactNode {
  const controlId = useId()
  const hintId = `${controlId}-hint`
  const errorId = `${controlId}-error`
  const describedBy = [row.hint === undefined ? undefined : hintId, error === undefined ? undefined : errorId]
    .filter((value): value is string => value !== undefined)
    .join(' ')

  return (
    <div
      className="dsh-ide-config-row"
      data-ide-config-row={row.key}
      data-ide-config-highlighted={highlighted ? 'true' : undefined}
      data-ide-config-readonly={row.readonly ? 'true' : undefined}
    >
      <div className="dsh-ide-config-row-main">
        <div className="dsh-ide-config-row-head">
          {row.readonly ? (
            <span className="dsh-ide-config-row-label">{row.label}</span>
          ) : (
            <label className="dsh-ide-config-row-label" htmlFor={controlId}>
              {row.label}
            </label>
          )}
          {row.requiresReload ? (
            <span className="dsh-ide-config-badge" data-ide-config-badge="reload">
              {t('reload')}
            </span>
          ) : null}
          {row.overridden ? (
            <span className="dsh-ide-config-badge" data-ide-config-badge="modified">
              {t('modified')}
            </span>
          ) : null}
          {row.overridden ? (
            <button
              type="button"
              className="dsh-ide-config-row-reset"
              data-ide-config-reset-row={row.key}
              onClick={() => {
                void resetIdeConfigRow(groupId, row.key)
              }}
            >
              {t('reset')}
            </button>
          ) : null}
        </div>
        {row.hint === undefined ? null : (
          <p className="dsh-ide-config-row-hint" id={hintId}>
            {row.hint}
          </p>
        )}
        {error === undefined ? null : (
          <p className="dsh-ide-config-row-error" id={errorId} role="alert">
            {t('writeFailed', { reason: error })}
          </p>
        )}
      </div>
      <div className="dsh-ide-config-row-control">
        <RowControl
          groupId={groupId}
          row={row}
          id={controlId}
          describedBy={describedBy === '' ? undefined : describedBy}
          t={t}
        />
      </div>
    </div>
  )
}

/**
 * 按字段类型画控件。
 *
 * @param props - 行与可访问性 id。
 * @returns 控件。
 */
function RowControl({ groupId, row, id, describedBy, t }: ControlProps): ReactNode {
  switch (row.type) {
    case 'boolean':
      return (
        <input
          id={id}
          type="checkbox"
          role="switch"
          className="dsh-ide-config-switch"
          checked={row.value === true}
          aria-describedby={describedBy}
          onChange={(event) => {
            void writeIdeConfig(groupId, { [row.key]: event.target.checked })
          }}
        />
      )
    case 'enum': {
      const current = row.value === undefined ? '' : String(row.value)
      return (
        <select
          id={id}
          className="dsh-ide-config-select"
          value={current}
          aria-describedby={describedBy}
          onChange={(event) => {
            const value = event.target.value
            void writeIdeConfig(groupId, { [row.key]: value === '' ? undefined : value })
          }}
        >
          <option value="">{t('valueEmpty')}</option>
          {row.options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      )
    }
    case 'number':
      return <NumberControl groupId={groupId} row={row} id={id} describedBy={describedBy} t={t} />
    case 'secret':
      return <SecretControl groupId={groupId} row={row} id={id} describedBy={describedBy} t={t} />
    case 'readonly':
      return (
        <span className="dsh-ide-config-readonly-value" id={id}>
          {displayValue(row.value, t)}
        </span>
      )
    case 'string':
    case 'path':
      return <TextControl groupId={groupId} row={row} id={id} describedBy={describedBy} t={t} />
  }
}

/**
 * 文本类（string / path）：失焦或回车提交，失败保留草稿。
 *
 * @param props - 行与控件 id。
 * @returns 文本框。
 */
function TextControl({ groupId, row, id, describedBy }: ControlProps): ReactNode {
  const external = textOf(row.value)
  const [draft, setDraft] = useState(external)
  const [dirty, setDirty] = useState(false)
  useEffect(() => {
    if (!dirty) setDraft(external)
  }, [external, dirty])

  const commit = (): void => {
    if (!dirty) return
    if (draft === external) {
      setDirty(false)
      return
    }
    void writeIdeConfig(groupId, { [row.key]: draft }).then((ok) => {
      if (ok) setDirty(false)
    })
  }

  return (
    <input
      id={id}
      type="text"
      className="dsh-ide-config-input"
      value={draft}
      aria-describedby={describedBy}
      onChange={(event) => {
        setDraft(event.target.value)
        setDirty(true)
      }}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          commit()
        } else if (event.key === 'Escape') {
          setDraft(external)
          setDirty(false)
        }
      }}
    />
  )
}

/**
 * 数字框：改即写；空串 = 删除该键（回到默认）。
 *
 * @param props - 行与控件 id。
 * @returns 数字输入。
 */
function NumberControl({ groupId, row, id, describedBy }: ControlProps): ReactNode {
  const external = textOf(row.value)
  const [draft, setDraft] = useState(external)
  const [dirty, setDirty] = useState(false)
  useEffect(() => {
    if (!dirty) setDraft(external)
  }, [external, dirty])

  const write = (value: number | undefined): void => {
    void writeIdeConfig(groupId, { [row.key]: value }).then((ok) => {
      if (ok) setDirty(false)
    })
  }

  const commit = (raw: string): void => {
    const trimmed = raw.trim()
    if (trimmed === '') {
      write(undefined)
      return
    }
    const next = Number(trimmed)
    if (Number.isFinite(next)) write(next)
  }

  return (
    <input
      id={id}
      type="number"
      className="dsh-ide-config-input dsh-ide-config-number"
      value={draft}
      aria-describedby={describedBy}
      onChange={(event) => {
        const raw = event.target.value
        setDraft(raw)
        setDirty(true)
        commit(raw)
      }}
      onBlur={() => {
        if (draft.trim() !== '' && !Number.isFinite(Number(draft))) {
          setDraft(external)
          setDirty(false)
        }
      }}
    />
  )
}

/**
 * 只写输入：提交后清空；界面只显示"是否已设置"。
 *
 * @param props - 行与控件 id。
 * @returns 密码框 + 状态。
 */
function SecretControl({ groupId, row, id, describedBy, t }: ControlProps): ReactNode {
  const [draft, setDraft] = useState('')

  const commit = (): void => {
    if (draft.trim() === '') return
    void writeIdeConfig(groupId, { [row.key]: draft }).then((ok) => {
      if (ok) setDraft('')
    })
  }

  return (
    <div className="dsh-ide-config-secret">
      <input
        id={id}
        type="password"
        autoComplete="new-password"
        className="dsh-ide-config-input"
        value={draft}
        aria-describedby={describedBy}
        onChange={(event) => {
          setDraft(event.target.value)
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            commit()
          } else if (event.key === 'Escape') {
            setDraft('')
          }
        }}
      />
      <span className="dsh-ide-config-secret-state">{row.value === true ? t('secretSet') : t('secretUnset')}</span>
    </div>
  )
}

/**
 * 值 → 可显示文本。
 *
 * @param value - 快照里的标量。
 * @param t - 翻译函数。
 * @returns 文本；没有值显示占位符。
 */
function displayValue(value: IdeConfigValue | undefined, t: Translate): string {
  if (value === undefined) return t('valueEmpty')
  return String(value)
}

/**
 * 值 → 输入框文本（`undefined` 用空串，避免受控输入警告）。
 *
 * @param value - 快照里的标量。
 * @returns 文本。
 */
function textOf(value: IdeConfigValue | undefined): string {
  return value === undefined ? '' : String(value)
}

/**
 * 节的读取状态（loading / unavailable / error）。
 *
 * @param props - 节与翻译函数。
 * @returns 状态块；ready 时返回 null。
 */
function SectionStatus({ section, t }: { readonly section: IdeConfigGroupView; readonly t: Translate }): ReactNode {
  if (section.status === 'loading') {
    return (
      <p className="dsh-ide-config-status" data-ide-config-status="loading">
        {t('sectionLoading')}
      </p>
    )
  }
  if (section.status === 'unavailable') {
    return (
      <p className="dsh-ide-config-status" data-ide-config-status="unavailable">
        {t('sectionUnavailable')}
      </p>
    )
  }
  if (section.status === 'error') {
    return (
      <div className="dsh-ide-config-status" data-ide-config-status="error">
        <p className="dsh-ide-config-error-text" role="alert">
          {section.error ?? t('sectionError')}
        </p>
        <button
          type="button"
          className="dsh-ide-config-retry"
          data-ide-config-retry={section.id}
          onClick={() => {
            void retryIdeConfigGroup(section.id)
          }}
        >
          {t('retry')}
        </button>
      </div>
    )
  }
  return null
}

/**
 * 一个节的内容：状态 + 设置行 + 贡献方面板（标题由外层负责）。
 *
 * @param props - 节投影、渲染槽与错误。
 * @returns 节正文。
 */
function SectionContent({
  section,
  t,
  renderSlot,
  errors,
  hasPanel,
  highlightedRowKey,
}: {
  readonly section: IdeConfigGroupView
  readonly t: Translate
  readonly renderSlot: PageRenderSlot
  readonly errors: RowErrors
  readonly hasPanel: boolean
  readonly highlightedRowKey?: string | undefined
}): ReactNode {
  return (
    <>
      <SectionStatus section={section} t={t} />
      {section.status === 'ready' ? (
        <>
          {section.rows.length === 0 ? (
            hasPanel ? null : <p className="dsh-ide-config-status">{t('sectionEmpty')}</p>
          ) : (
            <div className="dsh-ide-config-rows" data-ide-config-rows={section.id}>
              {section.rows.map((row) => (
                <SettingRow
                  key={row.key}
                  groupId={section.id}
                  row={row}
                  t={t}
                  error={errors?.get(row.key)}
                  highlighted={highlightedRowKey === row.key}
                />
              ))}
            </div>
          )}
          {hasPanel ? (
            <div className="dsh-ide-config-panel">{renderSlot(PANEL_SLOT, {}, { only: section.id })}</div>
          ) : null}
        </>
      ) : null}
    </>
  )
}

/**
 * 画一个可配置节。
 *
 * @param props - 节投影、定位 ref 与标题由谁承担的标记。
 * @returns 节区域。
 */
function SectionBlock({
  section,
  t,
  renderSlot,
  errors,
  hasPanel,
  repeatsDomainTitle,
  sectionRef,
  sectionDomId,
  highlightedRowKey,
}: {
  section: IdeConfigGroupView
  t: Translate
  renderSlot: PageRenderSlot
  errors: RowErrors
  hasPanel: boolean
  repeatsDomainTitle: boolean
  sectionRef: (element: HTMLElement | null) => void
  sectionDomId: string
  highlightedRowKey: string | undefined
}): ReactNode {
  const overridden = section.rows.filter((row) => row.overridden).length
  // 可见标题由谁承担：复杂面板 / 域头（单节域与域同名）/ 页面节头。
  const titleOwner = section.panelOwnsHeading ? 'panel' : repeatsDomainTitle ? 'domain' : 'page'
  const hiddenTitle = titleOwner !== 'page'
  const hasHeaderContent = !hiddenTitle || section.description !== undefined || overridden > 0

  return (
    <section
      id={sectionDomId}
      ref={sectionRef}
      className="dsh-ide-config-section"
      role="region"
      aria-label={section.label}
      data-ide-config-section={section.id}
      data-ide-config-surface={section.surface}
    >
      {hasHeaderContent ? (
        <header className="dsh-ide-config-section-head">
          <div className="dsh-ide-config-section-heading">
            <h3
              className={
                hiddenTitle
                  ? 'dsh-ide-config-section-title dsh-ide-config-visually-hidden'
                  : 'dsh-ide-config-section-title'
              }
              data-ide-config-section-title={titleOwner}
            >
              {section.label}
            </h3>
            {section.description === undefined ? null : (
              <p className="dsh-ide-config-section-desc">{section.description}</p>
            )}
          </div>
          {section.status === 'ready' && overridden > 0 ? (
            <button
              type="button"
              className="dsh-ide-config-section-reset"
              data-ide-config-reset-section={section.id}
              onClick={() => {
                void resetIdeConfigGroup(section.id)
              }}
            >
              {t('resetSection')}
            </button>
          ) : null}
        </header>
      ) : null}
      <SectionContent
        section={section}
        t={t}
        renderSlot={renderSlot}
        errors={errors}
        hasPanel={hasPanel}
        highlightedRowKey={highlightedRowKey}
      />
    </section>
  )
}

/**
 * 画一个域：固定的域头 + 域内全部可配置节（按 order 纵向排列）。
 *
 * 非当前域整体 `hidden`（不是卸载），保留节面板的本地状态。
 *
 * @param props - 域投影、当前与否与定位 / 渲染接线。
 * @returns 域区域。
 */
function DomainBody({
  domain,
  t,
  renderSlot,
  errors,
  panelIds,
  active,
  domainRefs,
  sectionRefs,
  highlight,
}: {
  domain: IdeConfigDomainView
  t: Translate
  renderSlot: PageRenderSlot
  errors: ReadonlyMap<string, ReadonlyMap<string, string>>
  panelIds: readonly string[]
  active: boolean
  /** 域 id → 滚动容器。 */
  domainRefs: { current: Map<string, HTMLElement | null> }
  /** `domainId/sectionId` → 节元素（目录点击 / 搜索结果定位用）。 */
  sectionRefs: { current: Map<string, HTMLElement | null> }
  /** 搜索跳转后要标亮的行。 */
  highlight: IdeConfigUiHighlight | undefined
}): ReactNode {
  const settingsSections = domain.sections.filter((section) => section.surface === 'settings')

  return (
    <section
      className="dsh-ide-config-domain"
      data-ide-config-domain={domain.id}
      hidden={!active}
      ref={(element) => {
        domainRefs.current.set(domain.id, element)
      }}
    >
      <div className="dsh-ide-config-domain-top">
        <header className="dsh-ide-config-domain-head">
          <div className="dsh-ide-config-domain-heading">
            <h2 className="dsh-ide-config-domain-title">{domain.label}</h2>
            {domain.description === undefined ? null : (
              <p className="dsh-ide-config-domain-desc">{domain.description}</p>
            )}
          </div>
        </header>
      </div>

      <div className="dsh-ide-config-domain-content">
        {settingsSections.map((section) => {
          const key = `${domain.id}/${section.id}`
          const highlightedRowKey = highlight?.domainId === domain.id && highlight.sectionId === section.id
            ? highlight.rowKey
            : undefined
          return (
            <SectionBlock
              key={section.id}
              section={section}
              t={t}
              renderSlot={renderSlot}
              errors={errors.get(section.id)}
              hasPanel={panelIds.includes(section.id)}
              // 只有一个可配置节且与域同名时，域头已经承担了标题。
              repeatsDomainTitle={settingsSections.length === 1 && section.label === domain.label}
              sectionRef={(element) => {
                if (element === null) sectionRefs.current.delete(key)
                else sectionRefs.current.set(key, element)
              }}
              sectionDomId={`${key.replace(/[^a-zA-Z0-9_-]/g, '-')}`}
              highlightedRowKey={highlightedRowKey}
            />
          )
        })}
      </div>
    </section>
  )
}

/**
 * 画「IDE 配置」页。
 *
 * @param props - 框架绑定的 props（`t` / `renderSlot` / `usePanels`）。
 * @returns 页面。
 */
export function IdeConfigPage({ t, renderSlot, usePanels }: IdeConfigPageProps): ReactNode {
  useEffect(() => startIdeConfig(), [])

  const store = useIdeConfigStoreView()
  const ui = useIdeConfigUi()
  const panelIds = usePanels((value) => value)
  const navId = useId()
  const searchId = useId()
  /** 左侧导航滚动容器（当前项滚到可见区域）。 */
  const navRef = useRef<HTMLElement | null>(null)
  /** 域 id → 滚动容器。 */
  const domainRefs = useRef(new Map<string, HTMLElement | null>())
  /** `domainId/sectionId` → 节元素（搜索结果定位用）。 */
  const sectionRefs = useRef(new Map<string, HTMLElement | null>())
  /** 每个导航分类入口（方向键移动焦点用）。 */
  const navButtonRefs = useRef(new Map<string, HTMLButtonElement | null>())

  // 没有自带 translate 的节回落到本包的 t（贡献方的键由 group.translate 解析）。
  const translate = useMemo<Translate>(
    () => (key, params) => t(key as IdeConfigLocaleKey, params),
    [t],
  )
  const view = useMemo(
    () => projectIdeConfig(store.groups, store.snapshots, translate),
    [store.groups, store.snapshots, translate],
  )
  /** 导航顺序：基础域在前，扩展域在后；同组内按域 order。 */
  const orderedDomains = useMemo(
    () =>
      [...view.domains].sort((left, right) => {
        const groupDelta = Number(left.group === 'extensions') - Number(right.group === 'extensions')
        return groupDelta !== 0 ? groupDelta : left.order - right.order
      }),
    [view],
  )
  /** 有至少一个可配置节的域才进入主导航；纯只读域不展示。 */
  const navigableDomains = useMemo(
    () => orderedDomains.filter((domain) => domain.sections.some((section) => section.surface === 'settings')),
    [orderedDomains],
  )
  // 当前域：用户没选过（或选中的域没有可配置节）就退回第一个可配置域。
  const active = navigableDomains.find((domain) => domain.id === ui.activeDomainId) ?? navigableDomains[0]
  const activeDomainId = active?.id
  // 当前域里真实存在且可配置的节才变成选中态。
  const activeSectionId = active?.sections.some(
    (section) => section.surface === 'settings' && section.id === ui.activeSectionId,
  )
    ? ui.activeSectionId
    : undefined
  const trimmedQuery = ui.query.trim()
  const searching = trimmedQuery !== ''
  const search = useMemo(
    () => (searching ? searchIdeConfig(view, ui.query) : undefined),
    [view, ui.query, searching],
  )

  const navGroups = useMemo(() => {
    const grouped: Record<IdeConfigDomainGroup, Array<{ domain: IdeConfigDomainView; index: number }>> = {
      base: [],
      extensions: [],
    }
    navigableDomains.forEach((domain, index) => {
      grouped[domain.group].push({ domain, index })
    })
    return (['base', 'extensions'] as const).flatMap((group) => {
      const entries = grouped[group]
      if (entries.length === 0) return []
      return [{
        group,
        label: group === 'base' ? t('group.base') : t('group.extensions'),
        entries,
      }]
    })
  }, [navigableDomains, t])

  /** 「扩展」分组上方的教程入口：教程正文在 dsh-site，点击在新标签页打开。 */
  const tutorialLink = (
    <a
      className="dsh-ide-config-tutorial"
      href={EXTENSIONS_TUTORIAL_URL}
      target="_blank"
      rel="noopener noreferrer"
      data-ide-config-tutorial=""
      aria-label={t('tutorial.open')}
      title={t('tutorial.open')}
    >
      <span className="dsh-ide-config-tutorial-icon" aria-hidden="true">
        <IconDeliverDocRegular size={14} />
      </span>
      <span className="dsh-ide-config-tutorial-label">{t('tutorial.label')}</span>
      <span className="dsh-ide-config-tutorial-external" aria-hidden="true">
        <IconRightUpOutlineRegular size={12} />
      </span>
    </a>
  )

  /** 当前实际可见（所在分组未收起）的域，供方向键只在可见项之间移动。 */
  const visibleDomains = useMemo(
    () => navGroups
      .filter((navGroup) => !ui.collapsedNavGroups.has(navGroup.group))
      .flatMap((navGroup) => navGroup.entries),
    [navGroups, ui.collapsedNavGroups],
  )

  // 定位请求：切域回到顶部；点击节 / 搜索跳转时滚到目标节（行级结果再滚到目标行）。
  useEffect(() => {
    if (activeDomainId === undefined) return
    const request = ui.scrollRequest
    const domainId = request?.domainId ?? activeDomainId
    if (domainId !== activeDomainId) return
    const container = domainRefs.current.get(domainId)
    if (container === null || container === undefined) return
    if (request === undefined) {
      container.scrollTop = 0
      return
    }
    const section = sectionRefs.current.get(`${request.domainId}/${request.sectionId}`)
    if (section === null || section === undefined) return
    let target: HTMLElement = section
    if (request.rowKey !== undefined) {
      const row = [...section.querySelectorAll<HTMLElement>('[data-ide-config-row]')]
        .find((element) => element.getAttribute('data-ide-config-row') === request.rowKey)
      if (row !== undefined) target = row
    }
    const headerHeight =
      container.querySelector<HTMLElement>('.dsh-ide-config-domain-top')?.getBoundingClientRect().height ?? 0
    const containerRect = container.getBoundingClientRect()
    const top =
      container.scrollTop +
      (target.getBoundingClientRect().top - containerRect.top) -
      headerHeight -
      (target === section ? 16 : 24)
    container.scrollTop = Math.max(0, top)
  }, [ui.scrollRequest, activeDomainId])

  // Scroll spy：内容滚动时同步左侧当前节；滚回域头时清掉当前节，让域行重新成为当前项。
  useEffect(() => {
    if (active === undefined || activeDomainId === undefined || searching) return
    const settingsSections = active.sections.filter((section) => section.surface === 'settings')
    const singleSameTitle = settingsSections.length === 1 && settingsSections[0]?.label === active.label
    if (singleSameTitle) return
    const container = domainRefs.current.get(activeDomainId)
    if (container === null || container === undefined) return
    const update = (): void => {
      const scrollable = container.scrollHeight > container.clientHeight + 2
      const atBottom = scrollable && container.scrollTop + container.clientHeight >= container.scrollHeight - 2
      let currentSection: string | undefined
      if (atBottom) {
        // 最后一节可能因为内容太短永远到不了阈值线，滚到底部时直接算它。
        currentSection = settingsSections[settingsSections.length - 1]?.id
      } else {
        const headerHeight =
          container.querySelector<HTMLElement>('.dsh-ide-config-domain-top')?.getBoundingClientRect().height ?? 0
        // 点选节目录时，滚动定位把目标节放在「域头 + 16px」处；scroll spy 的阈值
        // 必须比这个位置再低一点，否则刚点中的节仍在阈值下方，会错误地继续高亮
        // 上一节（例如点「语言服务」却高亮「Gradle」）。
        const threshold = container.getBoundingClientRect().top + headerHeight + 24
        for (const section of settingsSections) {
          const element = sectionRefs.current.get(`${activeDomainId}/${section.id}`)
          if (element === null || element === undefined) continue
          if (element.getBoundingClientRect().top <= threshold) currentSection = section.id
          else break
        }
      }
      syncIdeConfigActiveSection(activeDomainId, currentSection)
    }
    let frame: number | undefined
    const schedule = (): void => {
      if (frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        update()
      })
    }
    container.addEventListener('scroll', schedule, { passive: true })
    update()
    return () => {
      container.removeEventListener('scroll', schedule)
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [active, activeDomainId, searching, ui.scrollRequest, ui.expandedDomainIds, ui.collapsedNavGroups])

  // 当前项（当前节，否则当前域）在导航滚动区外时，只把导航滚到刚好可见。
  useEffect(() => {
    const nav = navRef.current
    if (nav === null) return
    let target: HTMLElement | null = null
    if (activeDomainId !== undefined && activeSectionId !== undefined) {
      target = [...nav.querySelectorAll<HTMLElement>('[data-ide-config-section-nav]')]
        .find((element) => element.getAttribute('data-ide-config-section-nav') === activeSectionId) ?? null
    }
    if (target === null && activeDomainId !== undefined) {
      target = [...nav.querySelectorAll<HTMLElement>('[data-ide-config-nav]')]
        .find((element) => element.getAttribute('data-ide-config-nav') === activeDomainId) ?? null
    }
    target?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeDomainId, activeSectionId, ui.expandedDomainIds, ui.collapsedNavGroups])

  return (
    <div className="dsh-ide-config-page">
      <div className="dsh-ide-config-sheet">
        <div className="dsh-ide-config-topbar" data-ide-config-topbar="">
          <header className="dsh-ide-config-titlebar" data-window-drag>
            <h1 className="dsh-ide-config-title">{t('title')}</h1>
          </header>
          <div className="dsh-ide-config-topbar-tools">
            <div className="dsh-ide-config-search" role="search">
              <span className="dsh-ide-config-search-icon" aria-hidden="true">
                <IconSearchOutlineRegular size={15} />
              </span>
              <label className="dsh-ide-config-visually-hidden" htmlFor={searchId}>
                {t('search.label')}
              </label>
              <input
                id={searchId}
                type="search"
                className="dsh-ide-config-search-input"
                value={ui.query}
                placeholder={t('search.placeholder')}
                aria-label={t('search.label')}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setIdeConfigQuery(event.target.value)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && ui.query !== '') {
                    event.preventDefault()
                    setIdeConfigQuery('')
                  }
                }}
              />
              {ui.query === '' ? null : (
                <button
                  type="button"
                  className="dsh-ide-config-search-clear"
                  aria-label={t('search.clear')}
                  onClick={() => {
                    setIdeConfigQuery('')
                  }}
                >
                  <IconCloseOutlineRegular size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </div>

        <IdeConfigUtilityBar />

        {navigableDomains.length === 0 ? (
          <div className="dsh-ide-config-empty">
            <p className="dsh-ide-config-empty-title">{t('empty')}</p>
            <p className="dsh-ide-config-empty-hint">{t('emptyHint')}</p>
          </div>
        ) : (
          <div className="dsh-ide-config-body">
            <nav ref={navRef} className="dsh-ide-config-nav" aria-label={t('domains')}>
              {navGroups.map((navGroup) => {
                const groupCollapsed = ui.collapsedNavGroups.has(navGroup.group)
                const groupListId = `${navId}-group-${navGroup.group}`
                const groupNode = (
                  <div
                    key={navGroup.group}
                    className="dsh-ide-config-nav-group"
                    data-ide-config-nav-group={navGroup.group}
                    role="group"
                    aria-label={navGroup.label}
                  >
                    <button
                      type="button"
                      className="dsh-ide-config-nav-group-toggle"
                      aria-expanded={!groupCollapsed}
                      aria-controls={groupCollapsed ? undefined : groupListId}
                      data-ide-config-nav-group-toggle={navGroup.group}
                      onClick={() => {
                        toggleIdeConfigGroup(navGroup.group)
                      }}
                    >
                      <span
                        className="dsh-ide-config-nav-toggle-icon dsh-ide-config-nav-chevron"
                        data-expanded={!groupCollapsed}
                        aria-hidden="true"
                      >
                        <IconChevronRightOutlineRegular size={14} />
                      </span>
                      <span className="dsh-ide-config-nav-group-title">{navGroup.label}</span>
                    </button>
                    {groupCollapsed ? null : (
                      <ul id={groupListId} className="dsh-ide-config-nav-list" role="list">
                        {navGroup.entries.map(({ domain, index }) => {
                          const selected = domain.id === activeDomainId
                          const settingsSections = domain.sections.filter((section) => section.surface === 'settings')
                          const singleSameTitle = settingsSections.length === 1 && settingsSections[0]?.label === domain.label
                          const hasChildren = settingsSections.length > 0 && !singleSameTitle
                          const expanded = hasChildren && ui.expandedDomainIds.has(domain.id)
                          const childSections = expanded ? settingsSections : []
                          const sectionsId = `${navId}-sections-${String(index)}`
                          const visibleIndex = visibleDomains.findIndex((entry) => entry.domain.id === domain.id)
                          const toggleLabel = expanded
                            ? t('collapse', { label: domain.label })
                            : t('expand', { label: domain.label })
                          return (
                            <li className="dsh-ide-config-nav-entry" key={domain.id}>
                              <div
                                className={`dsh-ide-config-nav-row${selected && (activeSectionId === undefined || !expanded) ? ' dsh-ide-config-nav-row-current' : ''}`}
                              >
                                {hasChildren ? (
                                  <button
                                    type="button"
                                    className="dsh-ide-config-nav-toggle"
                                    aria-expanded={expanded}
                                    aria-controls={expanded ? sectionsId : undefined}
                                    aria-label={toggleLabel}
                                    title={toggleLabel}
                                    data-ide-config-nav-toggle={domain.id}
                                    onClick={() => {
                                      toggleIdeConfigDomain(domain.id)
                                    }}
                                  >
                                    <span
                                      className="dsh-ide-config-nav-toggle-icon dsh-ide-config-nav-chevron"
                                      data-expanded={expanded}
                                      aria-hidden="true"
                                    >
                                      <IconChevronRightOutlineRegular size={14} />
                                    </span>
                                  </button>
                                ) : (
                                  <span className="dsh-ide-config-nav-toggle-placeholder" aria-hidden="true" />
                                )}
                                <button
                                  ref={(element) => {
                                    navButtonRefs.current.set(domain.id, element)
                                  }}
                                  type="button"
                                  className={`dsh-ide-config-nav-item${selected ? ' dsh-ide-config-nav-item-current' : ''}`}
                                  aria-current={selected ? 'true' : undefined}
                                  data-ide-config-nav={domain.id}
                                  onClick={() => {
                                    openIdeConfigDomain(domain.id, domain.group)
                                  }}
                                  onKeyDown={(event) => {
                                    const next = nextDomainIndex(visibleIndex, visibleDomains.length, event.key)
                                    if (next === undefined) return
                                    event.preventDefault()
                                    const nextDomain = visibleDomains[next]?.domain
                                    if (nextDomain === undefined) return
                                    navButtonRefs.current.get(nextDomain.id)?.focus()
                                    openIdeConfigDomain(nextDomain.id, nextDomain.group)
                                  }}
                                >
                                  <span className="dsh-ide-config-nav-label">{domain.label}</span>
                                </button>
                              </div>
                              {childSections.length === 0 ? null : (
                                <ul
                                  id={sectionsId}
                                  className="dsh-ide-config-nav-sections"
                                  role="list"
                                  aria-label={t('sections')}
                                >
                                  {childSections.map((section) => {
                                    const sectionSelected = domain.id === activeDomainId && section.id === activeSectionId
                                    return (
                                      <li key={section.id}>
                                        <button
                                          type="button"
                                          className={`dsh-ide-config-nav-section${sectionSelected ? ' dsh-ide-config-nav-section-current' : ''}`}
                                          aria-current={sectionSelected ? 'true' : undefined}
                                          data-ide-config-section-nav={section.id}
                                          onClick={() => {
                                            openIdeConfigSection(domain.id, section.id, domain.group)
                                          }}
                                        >
                                          <span className="dsh-ide-config-nav-section-label">{section.label}</span>
                                        </button>
                                      </li>
                                    )
                                  })}
                                </ul>
                              )}
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </div>
                )
                if (navGroup.group !== 'extensions') return groupNode
                return (
                  <Fragment key={navGroup.group}>
                    {tutorialLink}
                    {groupNode}
                  </Fragment>
                )
              })}
              {navGroups.some((navGroup) => navGroup.group === 'extensions') ? null : tutorialLink}
            </nav>

            <div className="dsh-ide-config-content">
              {search === undefined ? null : (
                <SearchResults result={search} query={trimmedQuery} t={translate} />
              )}
              {navigableDomains.map((domain) => (
                <DomainBody
                  key={domain.id}
                  domain={domain}
                  t={translate}
                  renderSlot={renderSlot}
                  errors={store.errors}
                  panelIds={panelIds}
                  active={domain.id === activeDomainId && !searching}
                  domainRefs={domainRefs}
                  sectionRefs={sectionRefs}
                  highlight={ui.highlight}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
