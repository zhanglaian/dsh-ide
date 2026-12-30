/**
 * 终端链接的**落点决策**：Ctrl/Cmd+点击输出里的 URL，交给谁打开。
 *
 * ## 为什么单独一个纯模块
 *
 * 「面板优先、不可用回退系统浏览器」这条规则本身只有几行，但它是本功能唯一的
 * 行为契约：面板临时抛错要能回退、非 http(s) 一律不碰、普通点击根本走不到这里
 * （修饰键判断在 `link-provider.ts`）。这些分支在浏览器里验证成本高（要真 xterm +
 * 真鼠标 + 真右栏），放到 host 编译（`lib/link-target.js`）就能用 `node --test`
 * 把每条分支钉死 —— 与 `links.ts` 同一个理由。
 *
 * ## 落点只有两个
 *
 * - `panel`：DSH 右栏的**浏览器插件页签**（`@deepseek-ai/dsh-client-ui-sidebar-browser`，
 *   web 是 iframe、桌面端 carrier 是原生 `<webview>`、移动端在 WebView 里同样是
 *   iframe）。打开的 URL 由平台校验，非法地址它自己会拒绝。
 * - `external`：`window.open(..., 'noopener,noreferrer')` —— 浏览器里是新标签页，
 *   桌面端经 carrier 的 `linkBridge` 交给系统浏览器。这是**回退**：profile 没启用
 *   右栏浏览器页签（`sidebarRightTabs.get('browser')` 为 undefined）、或者面板这次
 *   真的没打开成功时走它。
 *
 * 模块本身**不碰 DOM / cordis**：`window.open` 与 `ctx.sidebarRight` 都由调用方
 * 以端口（{@link LinkOpenPorts}）注入，于是这里只剩判断。
 */
import { isHttpUrl } from './links.js'

/** 链接最终落到哪儿。 */
export type LinkDestination = 'panel' | 'external'

/**
 * 决定一次打开该落到哪儿。
 *
 * 面板可用就优先面板 —— 这是本插件要的产品行为（用户要的是"在 DSH 插件浏览器
 * 里打开"，而不是跳出去）。不可用（profile 关掉了那一行 / 平台版本没有这个页签
 * 类型）才回退系统浏览器。
 *
 * @param panelAvailable - 右栏浏览器页签当前是否可用。
 * @returns 落点。
 */
export function linkDestination(panelAvailable: boolean): LinkDestination {
  return panelAvailable ? 'panel' : 'external'
}

/** 打开链接需要的外部动作（由客户端注入；host 侧测试喂假的）。 */
export interface LinkOpenPorts {
  /**
   * 右栏浏览器页签现在可用吗。
   *
   * 每次**点击时**都问一次（不是启动时问一次）：`browser` 页签类型由平台插件
   * 注册/卸载，和本插件同批加载、顺序不保证；而且 profile 的 patch 可能随时改。
   *
   * @returns 页签类型在注册表里存在时为 true。
   */
  panelAvailable(): boolean

  /**
   * 在右栏浏览器里打开一个地址。
   *
   * 地址已经过 {@link isHttpUrl} 校验；实现方不必再验。**允许抛错**（页签刚被
   * 关掉、面板没有会话作用域等），抛了就回退 {@link LinkOpenPorts.openExternal}。
   *
   * @param url - http(s) 地址。
   */
  openInPanel(url: string): void

  /**
   * 回退：交给系统 / 默认浏览器。
   *
   * @param url - http(s) 地址。
   */
  openExternal(url: string): void
}

/**
 * 造一个「打开终端链接」的动作。
 *
 * 语义（与 VSCode 终端一致）：只认 http(s)；面板优先；面板这次没开成功就回退
 * 系统浏览器 —— **不能因为面板抛错就什么都不做**，那等于点击没反应。
 *
 * @param ports - 外部动作。
 * @returns 打开动作（非 http(s) 静默忽略）。
 */
export function createLinkOpener(ports: LinkOpenPorts): (url: string) => void {
  return (url) => {
    // 防御：调用方（link-provider）已经验过一次，但这是公开导出的动作，
    // 别让 `file:` / `javascript:` 之类从别的调用点漏进来。
    if (!isHttpUrl(url)) return
    let destination: LinkDestination = 'external'
    try {
      destination = linkDestination(ports.panelAvailable())
    } catch {
      // 探测本身抛（服务正在卸载）：按不可用处理，不要连累回退。
      destination = 'external'
    }
    if (destination === 'panel') {
      try {
        ports.openInPanel(url)
        return
      } catch {
        // 面板这次没开起来：继续往下走回退，不能把这一下点击吞掉。
      }
    }
    ports.openExternal(url)
  }
}
