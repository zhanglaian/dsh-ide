/**
 * 「开源与客户端」里的 DSH Remote 客户端卡：官方应用下载入口与展示开关。
 *
 * ★ 归基础包，不依赖 `@zhangzhian/dsh-remote`：没装远程插件时页面上仍有这张卡，
 *   用户可以在这里重新打开被永久关闭的入口。这里的下载链接与侧栏 / 远程接入下方
 *   的推广入口共用同一份客户端偏好（download-promo.ts）。
 */
import { useId, type ReactNode } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  DOWNLOAD_PROMO_URL,
  isDownloadPromoShown,
  setDownloadPromoEnabled,
  useDownloadPromo
} from './download-promo.js'
import { t } from './locale/index.js'
import { ArrowUpRightIcon, DownloadIcon, DshRemoteMark } from './promo-mark.js'

/** 下载入口的当前展示状态（开关开启时仍可能处在 24 小时暂停内）。 */
type PromoVisibility = 'shown' | 'hidden' | 'snoozed'

/** DSH Remote 客户端卡与下载入口的永久开关。 */
export function DownloadEntrySection(): ReactNode {
  const headingId = useId()
  const promo = useDownloadPromo()
  const visibility: PromoVisibility = !promo.enabled
    ? 'hidden'
    : isDownloadPromoShown(promo)
      ? 'shown'
      : 'snoozed'
  const stateLabel =
    visibility === 'shown'
      ? t('promoSection.stateShown')
      : visibility === 'hidden'
        ? t('promoSection.stateHidden')
        : t('promoSection.stateSnoozed')

  return (
    <article
      className="dsh-ide-config-client-card"
      data-ide-config-promo-section=""
      data-state={visibility}
      aria-labelledby={headingId}
    >
      <div className="dsh-ide-config-client-head">
        <span className="dsh-ide-config-client-icon" aria-hidden="true">
          <DshRemoteMark size={26} />
        </span>
        <div className="dsh-ide-config-client-copy">
          <h4 className="dsh-ide-config-client-title" id={headingId}>
            {t('promoSection.title')}
          </h4>
          <p className="dsh-ide-config-client-tagline">{t('promoSection.tagline')}</p>
        </div>
        <Switch
          checked={promo.enabled}
          label={t('promoSection.label')}
          onChange={setDownloadPromoEnabled}
        />
      </div>
      <p className="dsh-ide-config-client-hint">{t('promoSection.hint')}</p>
      <div className="dsh-ide-config-client-foot">
        <a
          className="dsh-ide-config-client-download"
          href={DOWNLOAD_PROMO_URL}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={t('promoSection.openDownload')}
        >
          <DownloadIcon size={13} />
          <span>{t('promoSection.download')}</span>
          <ArrowUpRightIcon size={12} />
        </a>
        <span className="dsh-ide-config-client-state" data-state={visibility}>
          <span className="dsh-ide-config-client-state-dot" aria-hidden="true" />
          <span>{stateLabel}</span>
        </span>
      </div>
    </article>
  )
}
