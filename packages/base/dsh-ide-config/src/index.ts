/**
 * `dsh-ide-config` — IDE 配置页的**宿主半身**。
 *
 * ## 它做什么
 *
 * **什么也不做。** 这个包的全部界面都在浏览器半身（`exports['./client']` →
 * `client/client.js`）：左侧栏的一条「IDE 配置」入口 + 它打开的 `main` 面板。
 *
 * ## 为什么这一行仍然必须存在
 *
 * `dsh-client-modules` 是**按活跃的 loader 行**发现客户端 bundle 的 —— 没有这一行，
 * `client.js` 永远不会被加载，左侧栏不会多出那条入口，而**一句错都不会报**。
 * 所以宿主半身存在、导出 `apply`、不抛异常，就是它唯一的职责。
 *
 * ## ⚠️ apply 绝不抛异常
 *
 * 宿主半身挂掉 = 整个「IDE 配置」入口消失（连客户端 bundle 都不会被加载），用户连
 * "哪里坏了"都看不到。这里没有 IO、没有配置、没有常驻资源，所以也没什么可失败的。
 */
export const name = 'dsh-ide-config'

/** 宿主插件体 —— 故意为空：本包没有宿主侧能力，只为让 Loader 认到包名。 */
export function apply(): void {}
