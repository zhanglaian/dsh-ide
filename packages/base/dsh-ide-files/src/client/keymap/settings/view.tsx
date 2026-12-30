/**
 * 「键盘映射」设置页的**纯视图**（受控、可 SSR；03/04/05 的界面都在这里）。
 *
 * ## 为什么是「受控」组件
 *
 * 查询词由外层（`index.tsx` 的容器）持有，视图只接收 `query` + `onQueryChange`。
 * 这样 SSR 测试可以直接传一个查询串断言过滤结果，不用模拟输入事件（仓库测试
 * 没有 jsdom，`renderToStaticMarkup` 只跑一次渲染）。
 *
 * ## 纯键盘可浏览
 *
 * 搜索框里按 ↓ 进入列表；列表内 ↑ / ↓ 移动、Home / End 到首尾；焦点环用平台
 * 焦点令牌（`--dsw-focus-ring-*`），可见且不被 sticky 元素遮挡（行上有
 * `scroll-margin`、列表上有 `scroll-padding-block`）。Tab 顺序 = DOM 顺序 =
 * 视觉顺序：搜索框 → 清空按钮（有查询时）→ 列表（roving tabindex，整表只占
 * 一个 Tab 位）→ 底部。
 *
 * ## 04 / 05 的扩展位（现已接入）
 *
 * - 编辑器命令行的行尾 `actionSlot`：04 的录制 / 屏蔽 / 恢复按钮；
 * - 应用命令行的行尾 `platformActionSlot`：05 的平台写回按钮；
 * - 底部「全部恢复默认」：04 的批量恢复。
 *
 * 视图本身仍只做渲染与查询过滤，写操作全部通过回调解耦（SSR 测试不碰 DOM）。
 */
import { useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { IconCloseOutlineRegular, IconSearchOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { t } from '../../locale/index.js'
import type { KeymapRow, ShortcutPlatform } from '../index.js'
import {
  filterKeymapGroups,
  normalizeSearchText,
  projectKeymapGroups,
  KEYMAP_SOURCE_LABEL_KEYS,
  KEYMAP_STATUS_LABEL_KEYS,
  type DescribeBinding,
  type KeymapGroupView,
  type KeymapRowStatus,
  type KeymapStorageStatus,
} from './model.js'
import { platformRowMatchesQuery, type PlatformShortcutRow } from './platform.js'
import { KEYMAP_SETTINGS_CSS } from './styles.js'

/** 列表行上的 data 属性（键盘导航靠它定位；测试也读它）。 */
const ROW_ATTRIBUTE = 'data-dsh-keymap-row'

/** 视图的所有输入。 */
export interface KeymapSettingsViewProps {
  /** 注册表解析出的当前行（顺序 = 命令表顺序）。 */
  readonly rows: readonly KeymapRow[]
  /** 设备平台（决定 ⌘⇧B / Ctrl+Shift+B）。 */
  readonly platform: ShortcutPlatform
  /** 平台候选校验；没有平台服务时省略（降级成只按归属判状态）。 */
  readonly describe?: DescribeBinding | undefined
  /** 本地存储可用性。 */
  readonly storage: KeymapStorageStatus
  /** 当前查询词。 */
  readonly query: string
  /** 查询词变化。 */
  readonly onQueryChange?: ((query: string) => void) | undefined
  /**
   * 行尾扩展位（票 04 / 05 的挂载点）：返回要追加到这一行里的内容。
   *
   * 03 只读页不传；04 在这里挂行内编辑器（录制 / 屏蔽 / 恢复），05 给平台行
   * 挂写回入口。
   */
  readonly actionSlot?: ((row: KeymapRow) => ReactNode) | undefined
  /** 有多少条命令被改过（覆盖或屏蔽）；底部「全部恢复默认」的计数。 */
  readonly overridesCount?: number | undefined
  /** 底部「全部恢复默认」；省略时不显示这个按钮（03 只读页即如此）。 */
  readonly onResetAll?: (() => void) | undefined
  /** 全部恢复失败的提示（靠近按钮）。 */
  readonly resetAllError?: string | undefined
  /**
   * 应用快捷键行（票 05）：devtools 注册到平台的应用命令，键值来自平台目录。
   *
   * 省略 = 平台服务不可用 / 还没加载，这一组不渲染。
   */
  readonly platformRows?: readonly PlatformShortcutRow[] | undefined
  /** 应用命令的行尾扩展位（05 的写回入口）。 */
  readonly platformActionSlot?: ((row: PlatformShortcutRow) => ReactNode) | undefined
}

/**
 * 页面正文。
 *
 * @param props - 行 / 平台 / 存储状态 / 查询。
 * @returns 只读的键盘映射列表。
 */
export function KeymapSettingsView({
  rows,
  platform,
  describe,
  storage,
  query,
  onQueryChange,
  actionSlot,
  overridesCount,
  onResetAll,
  resetAllError,
  platformRows,
  platformActionSlot,
}: KeymapSettingsViewProps): ReactNode {
  const baseId = useId()
  const searchId = `${baseId}-search`
  const hintId = `${baseId}-hint`
  const countId = `${baseId}-count`
  const listRef = useRef<HTMLDivElement | null>(null)
  /**
   * roving tabindex 的当前行（按命令 id 记，不按下标：过滤后下标会变）。
   * `undefined` 表示"还没动过"，此时第一个可见行当 Tab 位。
   */
  const [activeCommandId, setActiveCommandId] = useState<string | undefined>(undefined)

  const groups = filterKeymapGroups(projectKeymapGroups(rows, platform, describe), query, platform)
  const visiblePlatformRows =
    platformRows === undefined ? [] : platformRows.filter((row) => platformRowMatchesQuery(row, query, platform))
  const platformTotal = platformRows?.length ?? 0
  const totalRows = rows.length + platformTotal
  const filteredRows = groups.reduce((count, group) => count + group.rows.length, 0) + visiblePlatformRows.length
  const firstCommandId = groups[0]?.rows[0]?.row.command.id ?? visiblePlatformRows[0]?.id
  /**
   * roving tabindex 的落点。
   *
   * 过滤后原焦点行可能已经不在列表里 —— 这时退回第一个可见行，否则整张表会
   * 一个 Tab 位都没有（键盘用户从搜索框按 Tab 就跳过了列表）。
   */
  const activeVisible =
    activeCommandId !== undefined &&
    (groups.some((group) => group.rows.some((view) => view.row.command.id === activeCommandId)) ||
      visiblePlatformRows.some((row) => row.id === activeCommandId))
  const tabStopId = activeVisible ? activeCommandId : firstCommandId
  /** 查询有效时才算「无匹配」；空查询展示全部，不算空态。 */
  const filtering = normalizeSearchText(query).length > 0

  /** 焦点在按视觉顺序排列的第 index 行上。 */
  const focusRow = (index: number): void => {
    const all = listRef.current?.querySelectorAll<HTMLElement>(`[${ROW_ATTRIBUTE}]`)
    const target = all?.item(index)
    if (target !== undefined && target !== null) target.focus()
  }

  /** 从某一行出发的键盘移动。 */
  const moveFocus = (index: number): void => {
    const next = Math.max(0, Math.min(index, filteredRows - 1))
    focusRow(next)
  }

  /** 列表内 ↑ / ↓ / Home / End。 */
  const onListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (filteredRows === 0) return
    const target = event.target
    if (!(target instanceof HTMLElement) || !target.hasAttribute(ROW_ATTRIBUTE)) return
    const all = listRef.current?.querySelectorAll<HTMLElement>(`[${ROW_ATTRIBUTE}]`)
    if (all === undefined) return
    const current = [...all].indexOf(target)
    if (current < 0) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveFocus(current + 1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveFocus(current - 1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      moveFocus(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      moveFocus(filteredRows - 1)
    }
  }

  /** 搜索框里的 ↓（进列表）与 Esc（清空）。 */
  const onSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown' && filteredRows > 0) {
      event.preventDefault()
      moveFocus(0)
      return
    }
    if (event.key === 'Escape' && query.length > 0) {
      event.preventDefault()
      onQueryChange?.('')
    }
  }

  /** 结果条数文案：空查询报总数，有查询报匹配数（都进 aria-live）。 */
  const countText = filtering
    ? t('keymap.filteredCount', { count: filteredRows })
    : t('keymap.count', { count: totalRows })

  return (
    <div className="dsh-files-keymap" data-devtools-keymap="ready">
      <style>{KEYMAP_SETTINGS_CSS}</style>
      <p className="dsh-files-keymap-lede">{t('keymap.lede')}</p>

      {storage === 'unavailable' ? (
        <p className="dsh-files-keymap-alert" role="status">
          {t('keymap.storage.unavailable')}
        </p>
      ) : storage === 'corrupt' ? (
        <p className="dsh-files-keymap-alert" role="status">
          {t('keymap.storage.corrupt')}
        </p>
      ) : null}

      <div className="dsh-files-keymap-search">
        <label className="dsh-files-keymap-search-label" htmlFor={searchId}>
          {t('keymap.search.label')}
        </label>
        <div className="dsh-files-keymap-search-field">
          <span className="dsh-files-keymap-search-icon" aria-hidden="true">
            <IconSearchOutlineRegular size={15} />
          </span>
          <input
            id={searchId}
            className="dsh-files-keymap-search-input"
            type="search"
            value={query}
            placeholder={t('keymap.search.placeholder')}
            autoComplete="off"
            spellCheck={false}
            aria-describedby={`${hintId} ${countId}`}
            onChange={(event) => onQueryChange?.(event.currentTarget.value)}
            onKeyDown={onSearchKeyDown}
          />
          {query.length > 0 ? (
            <button
              type="button"
              className="dsh-files-keymap-search-clear"
              aria-label={t('keymap.search.clear')}
              title={t('keymap.search.clear')}
              onClick={() => onQueryChange?.('')}
            >
              <IconCloseOutlineRegular size={12} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <p className="dsh-files-keymap-search-hint" id={hintId}>
          {t('keymap.search.hint')}
        </p>
      </div>

      <p className="dsh-files-keymap-count" id={countId} aria-live="polite" aria-atomic="true">
        {countText}
      </p>

      {describe === undefined ? <p className="dsh-files-keymap-search-hint">{t('keymap.platform.unavailable')}</p> : null}

      <div className="dsh-files-keymap-list" ref={listRef} onKeyDown={onListKeyDown}>
        {groups.map((group) => (
          <KeymapGroupSection
            key={group.group}
            group={group}
            headingId={`${baseId}-group-${group.group}`}
            activeCommandId={tabStopId}
            onRowFocus={setActiveCommandId}
            actionSlot={actionSlot}
          />
        ))}
        {visiblePlatformRows.length > 0 ? (
          <section className="dsh-files-keymap-group" aria-labelledby={`${baseId}-group-platform`}>
            <div className="dsh-files-keymap-group-head">
              <h4 id={`${baseId}-group-platform`}>{t('keymap.group.platform')}</h4>
            </div>
            <p className="dsh-files-keymap-search-hint">{t('keymap.platform.lede')}</p>
            <ul className="dsh-files-keymap-rows">
              {visiblePlatformRows.map((row) => (
                <li
                  key={row.id}
                  className="dsh-files-keymap-row"
                  data-command-id={row.id}
                  data-status={row.status.status}
                  data-dsh-keymap-platform-row="true"
                  data-dsh-keymap-row="true"
                  tabIndex={row.id === tabStopId ? 0 : -1}
                  onFocus={() => setActiveCommandId(row.id)}
                >
                  <span className="dsh-files-keymap-action">{row.label}</span>
                  <span className="dsh-files-keymap-keys">
                    {row.keycap.length > 0 ? (
                      <kbd className="dsh-files-keymap-key">{row.keycap}</kbd>
                    ) : (
                      <kbd className="dsh-files-keymap-key is-unbound">{t('keymap.unbound')}</kbd>
                    )}
                  </span>
                  <div className="dsh-files-keymap-meta">
                    <span className="dsh-files-keymap-source">{t(KEYMAP_SOURCE_LABEL_KEYS[row.source])}</span>
                    <StatusBadge status={row.status.status} conflicts={row.status.conflicts} />
                  </div>
                  {platformActionSlot?.(row)}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>

      {totalRows === 0 ? (
        <div className="dsh-files-keymap-empty">
          <p className="dsh-files-keymap-empty-title">{t('keymap.empty')}</p>
        </div>
      ) : null}

      {totalRows > 0 && filtering && filteredRows === 0 ? (
        <div className="dsh-files-keymap-empty" data-dsh-keymap-no-match="true">
          <p className="dsh-files-keymap-empty-title">{t('keymap.search.noMatch.title')}</p>
          <p className="dsh-files-keymap-empty-hint">{t('keymap.search.noMatch.hint')}</p>
          <button type="button" className="dsh-files-keymap-empty-action" onClick={() => onQueryChange?.('')}>
            {t('keymap.search.noMatch.clear')}
          </button>
        </div>
      ) : null}

      {onResetAll === undefined ? null : (
        <div className="dsh-files-keymap-reset">
          <button
            type="button"
            className="dsh-files-keymap-reset-btn"
            onClick={onResetAll}
            disabled={(overridesCount ?? 0) === 0}
            title={t('keymap.action.resetAll.title')}
          >
            {t('keymap.action.resetAll', { count: overridesCount ?? 0 })}
          </button>
          {resetAllError === undefined ? null : (
            <p className="dsh-files-keymap-row-error" role="alert">
              {resetAllError}
            </p>
          )}
        </div>
      )}
      {totalRows > 0 ? <p className="dsh-files-keymap-search-hint">{t('keymap.keyboardHint')}</p> : null}
      <p className="dsh-files-keymap-hint">{t('keymap.hint')}</p>
    </div>
  )
}

/** 一个分组的 props。 */
interface KeymapGroupSectionProps {
  /** 分组视图。 */
  readonly group: KeymapGroupView
  /** 标题 id（`aria-labelledby` 用）。 */
  readonly headingId: string
  /** 唯一占 Tab 位的命令 id（roving tabindex）。 */
  readonly activeCommandId: string | undefined
  /** 某行获得焦点（命令 id）。 */
  readonly onRowFocus: (commandId: string) => void
  /** 行尾扩展位。 */
  readonly actionSlot?: ((row: KeymapRow) => ReactNode) | undefined
}

/**
 * 画一个分组。
 *
 * @param props - 分组 / 焦点回调。
 * @returns 分组节点。
 */
function KeymapGroupSection({ group, headingId, activeCommandId, onRowFocus, actionSlot }: KeymapGroupSectionProps): ReactNode {
  return (
    <section className="dsh-files-keymap-group" aria-labelledby={headingId}>
      <div className="dsh-files-keymap-group-head">
        <h4 id={headingId}>{t(group.labelKey)}</h4>
      </div>
      <ul className="dsh-files-keymap-rows">
        {group.rows.map((view) => {
          const commandId = view.row.command.id
          const status = view.status
          return (
            <li
              key={commandId}
              className="dsh-files-keymap-row"
              data-command-id={commandId}
              data-status={status.status}
              data-dsh-keymap-row="true"
              tabIndex={commandId === activeCommandId ? 0 : -1}
              onFocus={() => onRowFocus(commandId)}
            >
              <span className="dsh-files-keymap-action">{t(view.row.command.labelKey)}</span>
              <span className="dsh-files-keymap-keys">
                {view.keycap.length > 0 ? (
                  <kbd className="dsh-files-keymap-key">{view.keycap}</kbd>
                ) : (
                  <kbd className="dsh-files-keymap-key is-unbound">{t('keymap.unbound')}</kbd>
                )}
              </span>
              <div className="dsh-files-keymap-meta">
                <span className="dsh-files-keymap-source">{t(KEYMAP_SOURCE_LABEL_KEYS[view.source])}</span>
                <StatusBadge status={status.status} conflicts={status.conflicts} />
              </div>
              {actionSlot?.(view.row)}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/** 状态徽标的 props。 */
interface StatusBadgeProps {
  /** 状态。 */
  readonly status: KeymapRowStatus
  /** 冲突的平台命令 id。 */
  readonly conflicts: readonly string[]
}

/**
 * 状态徽标：文字 + 颜色双通道（不能只靠颜色区分）。
 *
 * @param props - 状态与冲突 id。
 * @returns 徽标节点。
 */
function StatusBadge({ status, conflicts }: StatusBadgeProps): ReactNode {
  // 「正常」是默认预期，不占徽标位；只有需要用户留意的状态才浮出来。
  if (status === 'normal') return null
  /*
   * 状态文案是双通道：徽标文字表达「编辑器外归平台」，但撞了平台键时 title 要
   * 说清是哪个平台命令占着同一组合（编辑器命令撞键也复用这条说明）。
   */
  const conflictTitle = conflicts.length > 0 ? t('keymap.status.conflict.title', { ids: conflicts.join(', ') }) : undefined
  const title =
    status === 'conflict'
      ? conflictTitle
      : status === 'reserved'
        ? t('keymap.status.reserved.title')
        : status === 'platform'
          ? (conflictTitle ?? t('keymap.status.platform.title'))
          : undefined
  return (
    <span className={`dsh-files-keymap-status is-${status}`} title={title}>
      {t(KEYMAP_STATUS_LABEL_KEYS[status])}
    </span>
  )
}
