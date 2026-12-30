/**
 * 「账号与远程」最底下的永久开关：显示 / 关闭 DSH Remote 下载入口。
 *
 * ★ 归基础包，不依赖 `@zhangzhian/dsh-remote`：没装远程插件时页面上仍有这一节，
 *   用户可以在这里重新打开被永久关闭的入口。两个下载入口共用同一份客户端偏好
 *   （download-promo.ts）。
 */
import { useId, type ReactNode } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { setDownloadPromoEnabled, useDownloadPromo } from './download-promo.js'
import { t } from './locale/index.js'

/** 下载入口的永久开关。 */
export function DownloadEntrySection(): ReactNode {
  const headingId = useId()
  const promo = useDownloadPromo()
  return (
    <section
      className="dsh-ide-config-promo-section"
      data-ide-config-promo-section=""
      aria-labelledby={headingId}
    >
      <h3 className="dsh-ide-config-promo-section-title" id={headingId}>
        {t('promoSection.title')}
      </h3>
      <div className="dsh-ide-config-promo-section-rows">
        <div className="dsh-ide-config-promo-section-row">
          <div className="dsh-ide-config-promo-section-main">
            <span className="dsh-ide-config-promo-section-label">{t('promoSection.label')}</span>
            <p className="dsh-ide-config-promo-section-hint">{t('promoSection.hint')}</p>
          </div>
          <div className="dsh-ide-config-promo-section-control">
            <Switch
              checked={promo.enabled}
              label={t('promoSection.label')}
              onChange={setDownloadPromoEnabled}
            />
          </div>
        </div>
      </div>
    </section>
  )
}
