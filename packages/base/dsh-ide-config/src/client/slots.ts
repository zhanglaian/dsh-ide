/**
 * 「IDE 配置」页面自己声明的**子槽**：
 *
 * - `ide.config.panel`：某一个节下方的自定义面板（登录以外的复杂交互 —— 提示词
 *   编辑器、隧道启停这类）。贡献方把面板注册进来，页面按**节 id** 取出来渲染。
 * - `ide.config.home.section`：**账号与远程面板内部**的分段槽。外壳只留位置，
 *   登录 / 账号与环境 / 远程接入 / 消息这类属于别的插件的内容由贡献方注入 ——
 *   没装 DSH Remote 时只显示域头，装了之后才长出这些内容。
 *
 * `ide.config.home.section` 挂在**首页面板那一条注册**的 `children` 上（不是
 * `main` 的）：嵌套子槽跟着它的拥有者走，谁渲染谁声明。
 *
 * 声明方声明、贡献方 `slots.inject` —— 与 `devtools.settings.tab` 同一套做法：
 * 槽由页面在 `main` 注册的 `children` 里声明，贡献方等声明出现再注册；外壳不在
 * 的组合里 `inject` 静默不执行。
 *
 * 为什么单独一个文件：`page.tsx` 要用这两个槽名做类型，`index.tsx` 要用它们声明
 * `children`。放在任何一边都会让两个模块互相 import。
 */
export const PANEL_SLOT = 'ide.config.panel'

/** 首页面板内部的分段槽名（登录 / 远程接入等由贡献方注入）。 */
export const HOME_SECTION_SLOT = 'ide.config.home.section'

/** 首页这一节的 id；也是它注册进 `ide.config.panel` 的面板 id。 */
export const IDE_CONFIG_HOME_SECTION_ID = 'home'

/**
 * 「账号与远程」的域/节序：放在设置导航最前面。
 *
 * 它已经不再用旧版「首页」品牌头占屏，而是作为「基础」目录下的第一个普通域；
 * 账号、远程接入与消息在这里，但标题层级、内容宽度与其它域一致。
 */
export const HOME_SECTION_ORDER = -10

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** 「IDE 配置」某一个节下方的自定义面板（id = 节 id）。 */
    'ide.config.panel': {
      kind: 'list'
      scope: 'root'
    }
    /** 「IDE 配置 → 首页」面板内部的分段（登录 / 远程接入由贡献方注入）。 */
    'ide.config.home.section': {
      kind: 'list'
      scope: 'root'
    }
  }
}
