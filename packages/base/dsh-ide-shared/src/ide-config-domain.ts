/**
 * 宿主声明里的**域描述**（IDE 配置票 03）：工具链规格、语言服务定义只需回答
 * 「这个设置节属于哪个域、域序多少、文案键是什么」。
 *
 * ## 为什么不并进 `./ide-config.ts`
 *
 * 形状是 `IdeConfigDomainRef` 的结构子集（不含 `keywords`），本来最适合放在
 * 域契约旁边。但 `ide-config.ts` 还带 `declare module '@deepseek-ai/cordis'`
 * 的服务声明；`./toolchain.ts` / `./language-service.ts` 的声明文件一旦 import
 * 了 `ide-config`，TypeScript 在消费方（runs 的 host 与 client `tsc`）会把
 * cordis 的 `Context` 解析成两份（`context` 与 `index`），报一屏
 * 「Context 缺 effect/provide」。所以把这一小块形状单独放一个 **零 import** 的
 * 契约模块；id / order / label / description 与 `IdeConfigDomainRef` 逐字同构，
 * 可以直接赋给节的 `domain`。
 *
 * 本模块零 IO、零 cordis、零 React：只有类型。
 */

/**
 * 宿主声明的域描述：共享 `IdeConfigDomainRef` 的结构子集。
 *
 * 同一 `id` 的所有宿主声明必须给出逐字一致的 `order` / `label` / `description`
 * （设置页注册节时由 `IdeConfigRegistry` 校验）；`description` 可省略。
 */
export interface IdeConfigDomainDeclaration {
  readonly id: string
  /** 域的全局顺序；决定左侧导航顺序。 */
  readonly order: number
  /** 域标题的 locale 键；由节的 translate 解析。 */
  readonly label: string
  /** 域说明的 locale 键；可选。 */
  readonly description?: string
}
