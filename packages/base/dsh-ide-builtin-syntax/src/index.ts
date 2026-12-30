/**
 * `dsh-ide-builtin-syntax` — 宿主半身。
 *
 * ## 它做什么
 *
 * **什么也不做。** 本包的全部能力在浏览器半身（`exports['./client']` →
 * `client/client.js`）：经 Language Platform v2 的 `devtoolsEditorLanguages`
 * 注册面注册内置语法语言描述符与编辑器贡献（只提供高亮 / 编辑元数据，不含语言服务）。
 *
 * ## 为什么这一行仍然必须存在
 *
 * `dsh-client-modules` 是**按活跃的 loader 行**发现客户端 bundle 的 —— 没有这一行，
 * `client.js` 永远不会被加载，内置语法不会注册，而**一句错都不会报**。
 * 所以宿主半身存在、导出 `apply`、不抛异常，就是它唯一的职责。
 *
 * ## ⚠️ apply 绝不抛异常
 *
 * 宿主半身挂掉 = 整个内置语法包消失（连客户端 bundle 都不会被加载）。这里没有 IO、
 * 没有配置、没有常驻资源，所以也没什么可失败的。
 */
import type { Context } from '@deepseek-ai/cordis'

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-builtin-syntax'

/** 宿主插件体 —— 故意为空：本包没有宿主侧能力，只为让 Loader 认到包名。 */
export function apply(_ctx: Context): void {}
