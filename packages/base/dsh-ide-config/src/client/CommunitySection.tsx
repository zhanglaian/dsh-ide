/**
 * 「账号与远程」底部的「开源与客户端」区。
 *
 * 两块内容属于基础包自己，不依赖 DSH Remote 是否安装：
 * - GitHub 开源卡：把公开仓库和 Star 入口放在用户会停下来的设置页底部；
 * - DSH Remote 客户端卡：显示官方应用下载入口及其展示开关。
 *
 * 视觉上沿用本页的细边圆角与 12px 间距，只让 GitHub 卡承担一次深色强调。
 * 宽度用容器查询决定单列 / 双列，不依赖视口宽度（IDE 面板可能在任意栏里）。
 */
import { useId, type ReactNode } from 'react'
import { DownloadEntrySection } from './DownloadEntrySection.js'
import { t } from './locale/index.js'
import { ArrowUpRightIcon, GitHubMark, StarIcon } from './promo-mark.js'

/** 仓库主页；Star 与源码入口都指向这里。 */
export const DSH_IDE_GITHUB_URL = 'https://github.com/zhanglaian/dsh-ide'

/** GitHub 上显示的仓库路径。 */
export const DSH_IDE_REPOSITORY = 'zhanglaian/dsh-ide'

/**
 * 「开源与客户端」区。
 *
 * @returns 节标题 + GitHub 开源卡 + DSH Remote 客户端卡。
 */
export function CommunitySection(): ReactNode {
  const headingId = useId()
  const githubHeadingId = useId()

  return (
    <section
      className="dsh-ide-config-community"
      data-ide-config-community=""
      aria-labelledby={headingId}
    >
      <h3 className="dsh-ide-config-community-title" id={headingId}>
        {t('community.title')}
      </h3>
      <div className="dsh-ide-config-community-grid">
        <article
          className="dsh-ide-config-github"
          data-ide-config-github=""
          aria-labelledby={githubHeadingId}
        >
          <svg
            className="dsh-ide-config-github-watermark"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth=".7"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M12 2.6l2.9 5.88 6.49.94-4.7 4.58 1.11 6.46L12 17.4l-5.8 3.06 1.1-6.46L2.61 9.42l6.49-.94L12 2.6Z" />
          </svg>
          <div className="dsh-ide-config-github-top">
            <span className="dsh-ide-config-github-mark" aria-hidden="true">
              <GitHubMark size={21} />
            </span>
            <span className="dsh-ide-config-github-repo">{DSH_IDE_REPOSITORY}</span>
            <span className="dsh-ide-config-github-license">MIT</span>
          </div>
          <div className="dsh-ide-config-github-body">
            <h4 className="dsh-ide-config-github-title" id={githubHeadingId}>
              {t('community.githubTitle')}
            </h4>
            <p className="dsh-ide-config-github-desc">{t('community.githubDesc')}</p>
          </div>
          <div className="dsh-ide-config-github-actions">
            <a
              className="dsh-ide-config-github-star"
              href={DSH_IDE_GITHUB_URL}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={t('community.githubStarLabel')}
            >
              <StarIcon size={14} />
              <span>{t('community.githubStar')}</span>
            </a>
            <a
              className="dsh-ide-config-github-source"
              href={DSH_IDE_GITHUB_URL}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={t('community.githubSourceLabel')}
            >
              <span>{t('community.githubSource')}</span>
              <ArrowUpRightIcon size={13} />
            </a>
          </div>
        </article>
        <DownloadEntrySection />
      </div>
    </section>
  )
}
