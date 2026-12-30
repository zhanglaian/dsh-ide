/**
 * HTML 预览 —— **沙箱 iframe**。
 *
 * ## 为什么必须沙箱
 *
 * 工作区里的 HTML 是**不可信内容**：它可能是 AI 刚生成的、可能是从网上拉下来的、
 * 也可能是别人塞进仓库的。直接内联渲染（或用一个不加 `sandbox` 的 iframe）
 * 等于把插件所在的 origin 交出去 —— 而那个 origin 上有会话数据、有 API 网关。
 *
 * ## 三层防护
 *
 * ### ① 路由的响应头（`src/routes.ts`）
 *
 * ```text
 * Content-Security-Policy: sandbox allow-scripts allow-popups allow-downloads
 *                          allow-modals allow-forms; object-src 'none';
 *                          base-uri 'none'
 * Referrer-Policy: no-referrer
 * X-Content-Type-Options: nosniff
 * ```
 *
 * `CSP: sandbox` **没有** `allow-same-origin`，所以响应跑在一个不透明源里：
 * 它读不到 `document.cookie`、读不到 `localStorage`、`fetch('/api/…')` 会被
 * 当成跨源并被 CORS 挡住。
 *
 * ### ② iframe 的 `sandbox` 属性
 *
 * 和响应头是**两个独立的层**（属性由父文档声明，头由子文档自己声明）。
 * 两个都写，任何一个漏了都还有另一个。这里同样**不给** `allow-same-origin`。
 *
 * ### ③ 相对资源能正常加载
 *
 * iframe 的 `src` 用的是**路径形状**的 URL
 * （`/devtools-files/html/<sid>/<relpath>`），所以文档里写的
 * `<img src="./logo.png">` 会请求 `/devtools-files/html/<sid>/logo.png`
 * —— 落在同一条前缀路由上，被同一个 handler 服务。这是"HTML 预览能看到
 * 真实样式"的关键（用 `?path=` 查询串的话，相对路径会以根路径为基准，全 404）。
 *
 * ## 不能做什么
 *
 * - **不能**在 iframe 里跑需要同源的东西（`fetch` 本地文件、`import` 模块）
 * - **不能**执行 `allow-top-navigation`（点链接跳转只影响 iframe 内部）
 *
 * 想真跑起来，用户点"在新标签页打开"（同一条路由，顶层打开）。
 */
import type { ReactNode } from 'react'
import { baseName } from '../../contract.js'
import { htmlUrl } from '../api.js'
import { t } from '../locale/index.js'
import type { FileTarget } from '../tabs/store.js'

/**
 * 沙箱权限。
 *
 * ⚠️ **绝不能**加 `allow-same-origin`：和 `allow-scripts` 一起给的话，
 * iframe 里的脚本可以直接操作父文档（因为同源）—— 沙箱等于没有。
 */
const SANDBOX = 'allow-scripts allow-popups allow-downloads allow-modals allow-forms'

/** HTML 预览的 props。 */
export interface HtmlPreviewProps {
  /** 目标。 */
  readonly target: FileTarget
}

/**
 * 渲染一个沙箱 HTML 预览。
 *
 * @param props - 见 {@link HtmlPreviewProps}。
 * @returns 预览。
 */
export function HtmlPreview({ target }: HtmlPreviewProps): ReactNode {
  const url = htmlUrl(target.sessionId, target.path)
  const name = baseName(target.path)
  return (
    <div className="dsh-files-html">
      <iframe
        className="dsh-files-html-frame"
        src={url}
        sandbox={SANDBOX}
        referrerPolicy="no-referrer"
        title={name}
      />
      <div className="dsh-files-html-foot">
        <span className="dsh-files-muted">{t('preview.html.sandbox')}</span>
        <a className="dsh-files-btn" href={url} target="_blank" rel="noreferrer">
          {t('preview.html.open')}
        </a>
      </div>
    </div>
  )
}
