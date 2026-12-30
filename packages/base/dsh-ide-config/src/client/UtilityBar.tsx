/**
 * 「IDE 配置」顶部的细工具条：GitHub 开源仓库 / Star 入口 + DSH Remote 下载入口开关。
 *
 * 常驻在页头下方、跨所有设置域；只占一行高度，不再画大卡片或说明段落。
 * DSH Remote 开关与侧栏入口共用同一份客户端偏好（download-promo.ts）。
 */
import type { ReactNode } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { setDownloadPromoEnabled, useDownloadPromo } from './download-promo.js'
import { t } from './locale/index.js'
import { DshRemoteMark, GitHubMark, StarIcon } from './promo-mark.js'

/** GitHub 仓库主页；仓库名与 Star 入口都指向这里。 */
export const DSH_IDE_GITHUB_URL = 'https://github.com/zhanglaian/dsh-ide'

/** GitHub 上显示的仓库路径。 */
export const DSH_IDE_REPOSITORY = 'zhanglaian/dsh-ide'

/** 顶部工具条。 */
export function IdeConfigUtilityBar(): ReactNode {
  const promo = useDownloadPromo()

  return (
    <div
      className="dsh-ide-config-utility"
      data-ide-config-utility=""
      role="group"
      aria-label={t('utility.label')}
    >
      <a
        className="dsh-ide-config-utility-repo"
        href={DSH_IDE_GITHUB_URL}
        target="_blank"
        rel="noopener noreferrer"
      >
        <span className="dsh-ide-config-utility-mark" aria-hidden="true">
          <GitHubMark size={15} />
        </span>
        <span className="dsh-ide-config-utility-label">{t('utility.githubRepo')}</span>
        <span className="dsh-ide-config-utility-path">{DSH_IDE_REPOSITORY}</span>
      </a>
      <a
        className="dsh-ide-config-utility-star"
        href={DSH_IDE_GITHUB_URL}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={t('utility.githubStarLabel')}
      >
        <StarIcon size={12} />
        <span>{t('utility.githubStar')}</span>
      </a>
      <div className="dsh-ide-config-utility-client">
        <span className="dsh-ide-config-utility-client-icon" aria-hidden="true">
          <DshRemoteMark size={16} />
        </span>
        <span className="dsh-ide-config-utility-client-label">{t('utility.remoteEntry')}</span>
        <Switch
          checked={promo.enabled}
          label={t('utility.remoteSwitchLabel')}
          onChange={setDownloadPromoEnabled}
        />
      </div>
    </div>
  )
}
