/**
 * 客户端样式的幂等注入。
 *
 * DSH 的客户端 bundle 是**一个脚本**，没有 CSS 文件的概念（插件只能往
 * `<head>` 里插 `<style>`）。这里给一个按 id 幂等的小工具：同一段样式重复
 * `injectStyle` 不会插第二遍，`data-plugin` 标记方便在 DevTools 里认出是谁的。
 *
 * 为什么不直接在每个模块里 `document.head.appendChild`：插件会热重载，
 * 不按 id 去重就会在同一页里叠出好几份同 id 的样式表。
 */

/** 已经注入过的样式 id 集合。 */
const injected = new Set<string>()

/**
 * 注入一段样式（幂等）。
 *
 * @param id - 样式 id（建议用 `${包名}/${文件名}`）。
 * @param css - 样式文本。
 */
export function injectStyle(id: string, css: string): void {
  if (injected.has(id) || typeof document === 'undefined') return
  if (document.querySelector(`style[data-devtools-terminal-style=${JSON.stringify(id)}]`) !== null) {
    injected.add(id)
    return
  }
  const style = document.createElement('style')
  style.dataset.plugin = 'dsh-ide-terminal'
  style.dataset.devtoolsTerminalStyle = id
  style.textContent = css
  document.head.appendChild(style)
  injected.add(id)
}
