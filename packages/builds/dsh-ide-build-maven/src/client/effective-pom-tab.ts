/**
 * Effective POM 的**只读编辑器页签**（devtools-ux-pass 票 02）。
 *
 * ## 为什么从面板区块改成页签
 *
 * 上一批把 `mvn help:effective-pom` 的结果画在模块树下面一个默认折叠的区块里，
 * 还得先点模块行上的小图标才拉取 —— 用户的第一反应是「这玩意儿是干嘛的」。
 * 本批按 IDEA 的形态收口：入口只在模块右键菜单（Show Effective POM），结果在
 * **右栏开一个只读页签**，XML 高亮、标题带模块名，可滚动、可搜索、可复制。
 *
 * ## 复用的是哪条既有链路
 *
 * 不新造「编辑器 API」：复用平台右栏的**页签类型注册表**（`ctx.sidebarRightTabs`）
 * + 页签正文/标题两个既有 seat（`sidebar.right.pane.tab` /
 * `sidebar.right.pane.tab.title`）+ `ctx.sidebarRight.openTab(kind, { params })`。
 * 仓库里非文件内容的页签（`dsh-ide-terminal` 的终端、工作台兼容页签）走的就是
 * 同一条路；「打开文件」那条（`devtoolsFilesNav.openAt`）只能打开**磁盘上存在的
 * 工作区文件**，而 effective POM 是宿主临时生成后即删的文本，没有文件可指。
 *
 * ## 只读
 *
 * 正文只渲染 `CodeBlock`（语法高亮 + 行号 + 复制），**没有任何输入控件** ——
 * `EFFECTIVE_POM_READ_ONLY` 是给测试与后来者的显式口径：这个页签永远不可编辑。
 * 文本由正文自己按导航参数里的 `moduleDir` 去拉（页签恢复后也能重新拉取，
 * 不需要把 512KB 文本塞进持久化的布局参数里）。
 */
import { t } from './locale/index.js'

/** 页签 kind（`openTab` 的判别符；本包自己注册，不会和平台 kind 撞）。 */
export const EFFECTIVE_POM_TAB_KIND = 'maven-effective-pom'

/** 页签实现的稳定 id（= 正文/标题在 keyed seat 里的注册 key；用包名最省心）。 */
export const EFFECTIVE_POM_TAB_ID = '@zhangzhian/dsh-ide-build-maven:effective-pom'

/** 正文的语言提示（平台共享高亮器认 `xml`；`pom.xml` 就是 XML）。 */
export const EFFECTIVE_POM_LANGUAGE = 'xml'

/** 只读口径（正文不渲染任何输入控件；测试与审查都读它）。 */
export const EFFECTIVE_POM_READ_ONLY = true

/** 页签导航参数（`openTab` 传、正文从 `tab.navigation.params` 读）。 */
export interface EffectivePomTabParams {
  /** 工作区相对的模块目录（空串 = 根工程）。 */
  readonly moduleDir: string
}

/**
 * 页签标题：`pom.xml (effective)` 形态，带模块名（spec §B 的形态口径）。
 *
 * 根工程 → `pom.xml (effective)`；`order-service` → `order-service/pom.xml (effective)`;
 * 多级目录取最后一段（页签条窄，标题要短）。
 * @param moduleDir - 工作区相对的模块目录。
 * @returns 页签标题。
 */
export function effectivePomTabTitle(moduleDir: string): string {
  const normalized = moduleDir
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/)+/u, '')
    .replace(/\/+$/u, '')
  const name = normalized === '' ? '' : (normalized.split('/').filter((part) => part !== '').at(-1) ?? '')
  return name === '' ? 'pom.xml (effective)' : `${name}/pom.xml (effective)`
}

/**
 * 造一份页签导航参数。
 * @param moduleDir - 工作区相对的模块目录。
 * @returns 导航参数。
 */
export function effectivePomTabParams(moduleDir: string): EffectivePomTabParams {
  return { moduleDir }
}

/**
 * 从 `tab.navigation.params` 读模块目录（结构校验；不是我们的参数就 undefined）。
 * @param params - 导航参数（可能来自别的 kind，按 unknown 收）。
 * @returns 模块目录；缺失/类型不对时 undefined。
 */
export function moduleDirOfEffectivePomParams(params: unknown): string | undefined {
  if (params === undefined || params === null || typeof params !== 'object') return undefined
  const value = (params as { readonly moduleDir?: unknown }).moduleDir
  return typeof value === 'string' ? value : undefined
}

/** 页签类型定义（注册进平台 `sidebarRightTabs` 的最小形状）。 */
export interface EffectivePomTabTypeDefinition {
  readonly id: string
  readonly kind: string
  readonly multiple: boolean
  /** 切走再切回时不卸载正文（否则每次切页签都要重跑一次 `help:effective-pom`）。 */
  readonly keepMounted: boolean
  readonly title: (address: string) => string
}

/**
 * 平台右栏页签类型定义。
 *
 * `multiple: true`：每个模块点一次就是**一个新页签**（IDEA 同款；平台对 page kind
 * 的 multiple 语义见终端「打开浏览器页签」的同一用法），不会把上一个模块顶掉。
 * 标题在这里只给兜底（打开瞬间的快照）；带模块名的实时标题由
 * `sidebar.right.pane.tab.title` 那个 seat 负责。
 * @returns 注册用的定义。
 */
export function effectivePomTabTypeDefinition(): EffectivePomTabTypeDefinition {
  return {
    id: EFFECTIVE_POM_TAB_ID,
    kind: EFFECTIVE_POM_TAB_KIND,
    multiple: true,
    // 正文拉一次 `mvn help:effective-pom` 是秒级成本：切页签不能重新跑。
    keepMounted: true,
    title: () => t('maven.effectivePom'),
  }
}

/** 平台右栏「打开页签」的最小调用面（结构类型；不 import 兄弟 bundle 的实现）。 */
export interface EffectivePomTabOpener {
  openTab(kind: string, options?: { readonly params?: EffectivePomTabParams }): void
}

/** 当前可用的打开动作（`apply()` 在平台服务就位后安装；缺席 = 没装右栏壳）。 */
let opener: EffectivePomTabOpener | undefined

/**
 * 安装 / 卸载平台右栏的打开动作。
 * @param next - 服务面；`undefined` = 卸载。
 */
export function installEffectivePomOpener(next: EffectivePomTabOpener | undefined): void {
  opener = next
}

/**
 * 页签能力在不在（右键菜单据此决定提示语）。
 * @returns 平台右栏可用时为 `true`。
 */
export function effectivePomTabAvailable(): boolean {
  return opener !== undefined
}

/**
 * 为某个模块打开 Effective POM 只读页签。
 * @param moduleDir - 工作区相对的模块目录（空串 = 根）。
 * @returns 真的发出去了为 `true`；右栏不可用时 `false`（调用方给可读提示）。
 */
export function openEffectivePomTab(moduleDir: string): boolean {
  if (opener === undefined) return false
  opener.openTab(EFFECTIVE_POM_TAB_KIND, { params: effectivePomTabParams(moduleDir) })
  return true
}
