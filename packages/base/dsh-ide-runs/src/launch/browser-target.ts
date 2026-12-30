/**
 * 浏览器调试目标的页面地址（票 15）。
 *
 * 运行配置的 **expected port** 是唯一声明过的端口事实：dev server 的 argv / 日志
 * 都可能被人为改写，猜错端口会让调试器连到另一个页面而不报错。因此这里只做
 * 「有端口 → `http://localhost:<port>`；没有 → 可读拒绝」，绝不从命令行推断。
 *
 * 纯函数，宿主在**启动前**用它拒绝（不先起 dev server 再报错）。
 */
import { browserDebugPageUrlOf } from '@zhangzhian/dsh-ide-shared/debug'
import type { LaunchConfig } from './contract.js'

/** 浏览器调试目标的解析结果。 */
export type BrowserDebugTargetResolution =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: string }

/**
 * 一条运行配置的浏览器调试目标地址。
 *
 * @param config - 归一化后的运行配置（只看 `port.expected`）。
 * @returns 页面地址，或给用户看的可执行原因。
 */
export function browserDebugTargetOf(config: LaunchConfig): BrowserDebugTargetResolution {
  const url = browserDebugPageUrlOf(config)
  if (url !== undefined) return { ok: true, url }
  return {
    ok: false,
    reason:
      'this run configuration debugs a browser page, but it has no expected port; ' +
      'set the port (for example 5173 for Vite) so the host can open http://localhost:<port>',
  }
}
