// `@deepseek-ai/dsh-client-ui-primitives` 的 **Node 侧桩**（只给 SSR 结构测试用）。
//
// 平台 primitives 在浏览器里是种子模块；本机 node_modules 里那份只有产物、不带
// 传递依赖，裸 Node import 会 ERR_MODULE_NOT_FOUND（缺 clsx 之类）。SSR 只需要
// 「这些导出存在、能作为组件渲染」；真实外观由浏览器里的种子模块负责。
//
// 与 `dsh-ide-build-maven/test/client/platform-primitives-stub.mjs` 同一做法：
// 测试先 register 一个 resolve 钩子把裸包名指到这里，再动态 import 被测模块。
import { createElement } from 'react'

/**
 * 平台按钮桩：把 `data-*` 等透传属性留在 DOM 上（测试按它们断言）。
 *
 * @param props - 平台 Button 的 props（`variant` / `size` 不落到 DOM）。
 * @returns 一个 `<button>`。
 */
export function Button({ variant: _variant, size: _size, children, ...rest }) {
  return createElement('button', rest, children)
}

/**
 * 平台标签桩。
 *
 * @param props - 平台 Tag 的 props（`tone` 不落到 DOM）。
 * @returns 一个 `<span>`。
 */
export function Tag({ tone, children, ...rest }) {
  return createElement('span', { 'data-tone': tone, ...rest }, children)
}

/**
 * 平台开关桩（本票的面板不再自己画开关，留着防止将来加回时测试当场炸）。
 *
 * @param props - 平台 Switch 的 props。
 * @returns 一个 `<input type="checkbox">`。
 */
export function Switch({ checked, label, ...rest }) {
  return createElement('input', { type: 'checkbox', checked, 'aria-label': label, ...rest })
}
