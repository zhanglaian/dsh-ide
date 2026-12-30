/**
 * 左侧栏底部的 DSH Remote 下载入口（宿主 `sidebar.footer.action` 槽）。
 *
 * ★ 属于**基础包**：挂在 `@zhangzhian/dsh-ide` 一定携带的 `dsh-ide-config` 上，
 *   不依赖 `@zhangzhian/dsh-remote` 是否安装。
 *
 * - 展开态：安静的下载入口卡，位于侧栏设置 / 头像上方；整张卡直接去下载，
 *   右侧只留一个「更多」按钮。设置弹层里可暂停 24 小时或永久关闭（之后在
 *   「IDE 配置 → 账号与远程」里重新打开）。
 * - 收起态：只留一个图标链接，不在 56px 轨道里塞三个按钮。
 * - 偏好与远程接入页内那一条共用 localStorage（同源），「隐藏 1 天」/ 设置开关
 *   会同时更新两处，不需要跨包 import。
 *
 * 设置弹层必须 portal 到 document.body：否则会被底部工作台等更高层级的宿主
 * 表面压住（仓库级回归 test/overlay-layer.test.mjs 守着）。
 */
import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
// 只有类型副作用：把宿主 `sidebar.footer.action` 槽加进 SlotMap。
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import {
  DOWNLOAD_PROMO_URL,
  isDownloadPromoShown,
  setDownloadPromoEnabled,
  snoozeDownloadPromo,
  useDownloadPromo
} from './download-promo.js'
import { t } from './locale/index.js'
import { DshRemoteMark, DownloadIcon, MoreIcon } from './promo-mark.js'

/** `sidebar.footer.action` 槽传给 occupant 的列状态。 */
export interface SidebarPromoProps {
  readonly wide: boolean
}

interface PanelPosition {
  readonly left: number
  readonly bottom: number
  readonly width: number
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * 卡片与弹层一起消失时，把焦点交给文档里相邻的稳定控件（通常是侧栏里下一项）。
 * 不能让焦点掉到 body，键盘用户会丢失当前位置。
 */
function nextFocusableOutside(
  root: HTMLElement | null,
  hiddenDialog: HTMLElement | null
): HTMLElement | null {
  if (root === null) return null
  const candidates = Array.from(document.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) =>
      !root.contains(element) &&
      hiddenDialog?.contains(element) !== true &&
      element.getClientRects().length > 0
  )
  const following = candidates.find(
    (element) => (root.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
  )
  if (following !== undefined) return following
  return (
    candidates
      .filter((element) => (root.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_PRECEDING) !== 0)
      .at(-1) ?? null
  )
}

/** 左侧栏下载入口。 */
export function SidebarPromo({ wide }: SidebarPromoProps): ReactNode {
  const promo = useDownloadPromo()
  const shown = isDownloadPromoShown(promo)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [panelPosition, setPanelPosition] = useState<PanelPosition | null>(null)
  const moreRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const titleId = useId()

  // 侧栏折叠成轨道时没有地方放设置按钮；把弹层收掉，避免悬空。
  useEffect(() => {
    if (wide) return
    setSettingsOpen(false)
    setPanelPosition(null)
  }, [wide])

  // 打开时把焦点交给弹层里的第一个控件；Esc 在捕获阶段先关弹层，避免宿主的
  // 全局面板把它一起关掉。
  useEffect(() => {
    if (!settingsOpen) return
    dialogRef.current?.querySelector<HTMLElement>('button:not([disabled]), a[href]')?.focus()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setSettingsOpen(false)
      window.requestAnimationFrame(() => {
        moreRef.current?.focus()
      })
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [settingsOpen])

  function openSettings(): void {
    const rect = moreRef.current?.getBoundingClientRect()
    if (rect === undefined) return
    const width = Math.min(308, window.innerWidth - 16)
    const left = Math.max(8, Math.min(rect.left - 6, window.innerWidth - width - 8))
    const bottom = Math.max(8, window.innerHeight - rect.top + 8)
    setPanelPosition({ left, bottom, width })
    setSettingsOpen(true)
  }

  function closeSettings(restoreFocus = true): void {
    setSettingsOpen(false)
    if (restoreFocus) {
      window.requestAnimationFrame(() => {
        moreRef.current?.focus()
      })
    }
  }

  function hideForToday(): void {
    const fallback = nextFocusableOutside(rootRef.current, dialogRef.current)
    snoozeDownloadPromo()
    // 卡片与触发按钮会一起消失，焦点改交给侧栏里相邻的稳定控件。
    closeSettings(false)
    window.requestAnimationFrame(() => {
      if (fallback?.isConnected === true) fallback.focus()
    })
  }

  function trapTab(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key !== 'Tab') return
    const focusable = Array.from(
      dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], input:not([disabled])'
      ) ?? []
    )
    if (focusable.length === 0) return
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (first === undefined || last === undefined) return
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  // 折叠轨道：只留一个图标链接，不显示 × / 设置。
  if (!wide) {
    if (!shown) return null
    return (
      <a
        className="dsh-ide-config-sidebar-promo-rail"
        href={DOWNLOAD_PROMO_URL}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={t('sidebarPromo.railOpen')}
        title={t('sidebarPromo.railOpen')}
      >
        <DshRemoteMark size={24} />
      </a>
    )
  }

  if (!shown && !settingsOpen) return null

  const dialog = settingsOpen && panelPosition !== null && typeof document !== 'undefined'
    ? createPortal(
        <>
          <div
            className="dsh-ide-config-sidebar-promo-backdrop"
            aria-hidden="true"
            onClick={() => {
              closeSettings()
            }}
          />
          <div
            ref={dialogRef}
            className="dsh-ide-config-sidebar-promo-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            style={{
              left: `${String(panelPosition.left)}px`,
              bottom: `${String(panelPosition.bottom)}px`,
              width: `${String(panelPosition.width)}px`
            }}
            onKeyDown={trapTab}
          >
            <header className="dsh-ide-config-sidebar-promo-panel-head">
              <span className="dsh-ide-config-sidebar-promo-panel-mark" aria-hidden="true">
                <DshRemoteMark size={28} />
              </span>
              <div className="dsh-ide-config-sidebar-promo-panel-copy">
                <h2 id={titleId}>{t('promoSettings.title')}</h2>
                <p>{t('promoSettings.desc')}</p>
              </div>
            </header>
            <div className="dsh-ide-config-sidebar-promo-panel-row">
              <div className="dsh-ide-config-sidebar-promo-panel-rowmain">
                <span className="dsh-ide-config-sidebar-promo-panel-label">
                  {t('promoSettings.show')}
                </span>
                <p>{t('promoSettings.hint')}</p>
              </div>
              <Switch
                checked={promo.enabled}
                label={t('promoSettings.show')}
                onChange={setDownloadPromoEnabled}
              />
            </div>
            {promo.enabled ? null : (
              <p className="dsh-ide-config-sidebar-promo-panel-note">{t('promoSettings.restore')}</p>
            )}
            <div className="dsh-ide-config-sidebar-promo-panel-foot">
              {promo.enabled && shown ? (
                <button
                  className="dsh-ide-config-sidebar-promo-panel-snooze"
                  type="button"
                  title={t('promo.dismissHint')}
                  onClick={hideForToday}
                >
                  {t('promoSettings.hideToday')}
                </button>
              ) : null}
              <button
                className="dsh-ide-config-sidebar-promo-panel-close"
                type="button"
                onClick={() => {
                  closeSettings()
                }}
              >
                {t('promoSettings.close')}
              </button>
            </div>
          </div>
        </>,
        document.body
      )
    : null

  return (
    <div className="dsh-ide-config-sidebar-promo-root" ref={rootRef}>
      {shown ? (
        <aside
          className="dsh-ide-config-sidebar-promo"
          data-dsh-ide-sidebar-promo=""
          aria-label={t('sidebarPromo.label')}
        >
          <div className="dsh-ide-config-sidebar-promo-top">
            <a
              className="dsh-ide-config-sidebar-promo-link"
              href={DOWNLOAD_PROMO_URL}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={t('sidebarPromo.open')}
            >
              <span className="dsh-ide-config-sidebar-promo-icon" aria-hidden="true">
                <DshRemoteMark size={26} />
              </span>
              <span className="dsh-ide-config-sidebar-promo-copy">
                <span className="dsh-ide-config-sidebar-promo-name">DSH Remote</span>
                <span className="dsh-ide-config-sidebar-promo-sub">
                  <DownloadIcon size={11} />
                  {t('sidebarPromo.download')}
                </span>
              </span>
            </a>
            <button
              ref={moreRef}
              className="dsh-ide-config-sidebar-promo-more"
              data-dsh-ide-sidebar-promo-settings=""
              type="button"
              aria-label={t('sidebarPromo.settings')}
              aria-haspopup="dialog"
              aria-expanded={settingsOpen}
              title={t('sidebarPromo.settings')}
              onClick={openSettings}
            >
              <MoreIcon size={16} />
            </button>
          </div>
        </aside>
      ) : null}
      {dialog}
    </div>
  )
}
