/**
 * 跨 bundle 的窗口事件：请旧「开发工具」设置外壳**打开某个设置页签**。
 *
 * 项目配置弹窗在 workbench bundle、运行失败的「打开环境设置」按钮在 runs bundle、
 * 设置页签宿主（旧 `dsh-devtools-settings` 外壳，已归档；配置页当前由 dsh-ide-config 承载）
 * 与触发方不能互相 import。所以三处
 * 都 dispatch 同一个 `CustomEvent`，设置外壳监听后切到 detail 里的页签（页签 id 由
 * 注册 `devtools.settings.tab` 的插件提供）。
 *
 * 字符串契约放在契约包，避免各包各写一份常量漂移。
 *
 * 名字刻意**不带语言词**：任何设置页都可以被深链。
 *
 * 本模块零 IO、零 cordis、零 React：只有常量与类型。
 */

/** {@link OPEN_DEVTOOLS_SETTINGS_TAB_EVENT} 的事件名。 */
export const OPEN_DEVTOOLS_SETTINGS_TAB_EVENT = 'dsh-devtools:open-settings-tab'

/** {@link OPEN_DEVTOOLS_SETTINGS_TAB_EVENT} 的事件 detail。 */
export interface OpenDevtoolsSettingsTabDetail {
  /** 要打开的页签 id（`DevtoolsSettingsTabEntry.id`，例如环境设置页的 id）。 */
  readonly tabId: string
  /**
   * 可选：打开后要定位/高亮的对象 id（例如某个工具链 kind）。
   *
   * 设置外壳只负责切页签；页面自己决定是否消费它（不认识的 id 静默忽略）。
   */
  readonly targetId?: string
}
