/**
 * 客户端半身：左侧栏的**一条**「IDE 配置」+ 它打开的 **main 面板**，外加
 * `ctx.ideConfig` 注册面。
 *
 * ## 三件事
 *
 * 1. `ctx.provide('ideConfig', registry)`：把节登记簿挂到根上下文上，
 *    贡献方（隧道、DSH Remote、Git …）用 `ctx.inject(['ideConfig'], …)` 注册节
 *    与 `ide.config.panel` 面板。页面读的是**同一个实例**。
 * 2. `sidebar.panellist`：id `ide-config`、order `5`（排在「插件」0 与「自动化任务」
 *    10 之间）。`label` 必须是 **thunk**（`() => t('nav')`）—— 写成字符串就锁死了
 *    注册那一刻的语言，切语言后左栏不跟着变；
 * 3. `main`（keyed 槽）：key **与侧栏 id 相同**。平台就是靠"侧栏条目的 id =
 *    main 面板的 key"把入口和面板接起来的；两个值不一致时用户点了会看到一个空白
 *    主面板，而且不会有任何报错。同一次注册里声明两个子槽：`ide.config.panel`
 *    （节面板）与 `ide.config.header`（顶栏账号条）。
 *
 * ## 为什么先注册面板、再注册入口
 *
 * 没有依赖关系（两处都在等平台自己的声明），只是读起来"先有页面，再有指向它的门"。
 * 两者都用 `slots.inject` 等**声明**：`main` 由 ui-layout 声明、`sidebar.panellist`
 * 由 ui-sidebar 声明；对方不在的组合里 `inject` 静默不执行 —— 那是设计，不是 bug。
 *
 * ## 这个包不提供宿主能力
 *
 * 宿主半身（`src/index.ts`）是空的 `apply()`，只为让 Loader 认到包名、客户端
 * bundle 才会被发现。
 */
import type { Context } from '@deepseek-ai/cordis'
// 这几个只有**类型副作用**：它们用 `declare module '@deepseek-ai/cordis'` 把
// slots / locale 挂到 Context 上（`ctx.slots`、`ctx.locale` 少一个就是编译错误），
// 并把 `main` / `sidebar.panellist` 两个槽声明 merge 进 SlotMap。
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {
  IdeConfigDomainRef,
  IdeConfigSnapshot,
  IdeConfigSource,
} from '@zhangzhian/dsh-ide-shared/ide-config'
import { IdeConfigHome } from './home.js'
import { ideConfigNav } from './nav.js'
import { installStyles } from './styles.js'
import { en as localeEn, EXTRA_LOCALES, installLocale, NS, t, zh as localeZh } from './locale/index.js'
import { IdeConfigPanelIcon } from './icons.js'
import { IdeConfigPage } from './page.js'
import { createPanelIdsHook } from './panels.js'
import { ideConfigRegistry } from './service.js'
import { SidebarPromo } from './SidebarPromo.js'
import { IDE_CONFIG_HOME_SECTION_ID, HOME_SECTION_ORDER, HOME_SECTION_SLOT, PANEL_SLOT } from './slots.js'

/**
 * 「账号与远程」的快照：恒为就绪、没有配置行。
 *
 * 「账号与远程」不是"一节配置"：它没有可配置键、没有默认值，也就没有「已修改」
 * 可标，内容全部由贡献方经分段槽注入。写与重置都是空操作 —— 契约要求这三个
 * 动作存在，不代表要用上。
 */
const HOME_SNAPSHOT: IdeConfigSnapshot = { status: 'ready', values: {}, overrides: new Set() }

/** 首页的值来源（只读、恒就绪）。 */
const HOME_SOURCE: IdeConfigSource = {
  read: async () => HOME_SNAPSHOT,
  write: async () => HOME_SNAPSHOT,
  reset: async () => HOME_SNAPSHOT,
}

/**
 * 「账号与远程」域描述：归「基础」目录并排在最前，不用自己的品牌头冒充设置页首页。
 * 域名、域说明都由页面统一渲染，和其它域保持同一套标题层级。
 */
const HOME_DOMAIN: IdeConfigDomainRef = {
  id: 'home',
  order: HOME_SECTION_ORDER,
  label: 'home.group',
  description: 'home.description',
  group: 'base',
}

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-config'

/** apply() 之前必须就绪的客户端服务：只挂槽与文案。 */
export const inject = ['slots', 'locale']

/**
 * 侧栏条目 id 与 `main` 面板的 key —— **必须同一个值**。
 *
 * ★ 也必须是全仓库独占的：设置左栏/侧栏的列表槽不做去重，两条同 id 的条目会渲染成
 *   两行同名入口。
 */
export const PANEL_ID = 'ide-config'

/** 侧栏顺序：插件 = 0、自动化任务 = 10，这条落在两者之间。 */
const PANEL_ORDER = 5

// ── 测试出口 ────────────────────────────────────────────────────────
// ★ 只为 `test/bundle.test.mjs`：SSR 里没有 DOM 事件（点不了域、敲不了输入框），
//   测试只能直接驱动这些动作。它们不是给别的包用的 API —— 别的包靠
//   `ctx.ideConfig` / `ide.config.panel` 通信，不 import 本包。
export {
  loadIdeConfig,
  resetIdeConfigGroup,
  resetIdeConfigRow,
  retryIdeConfigGroup,
  startIdeConfig,
  useIdeConfigStoreView,
  writeIdeConfig,
} from './store.js'
export {
  expandIdeConfigGroup,
  jumpToIdeConfigRow,
  openIdeConfigDomain,
  openIdeConfigSection,
  setIdeConfigQuery,
  syncIdeConfigActiveSection,
  toggleIdeConfigGroup,
  toggleIdeConfigDomain,
  useIdeConfigUi,
} from './state.js'
export type { IdeConfigUiHighlight, IdeConfigUiScrollRequest, IdeConfigUiState } from './state.js'
export { matchSegments, searchIdeConfig } from './search.js'
export type {
  IdeConfigSearchGroup,
  IdeConfigSearchHit,
  IdeConfigSearchResult,
  IdeConfigTextSegment,
} from './search.js'
export { ideConfigNav, nextDomainIndex } from './nav.js'
export type { IdeConfigNavFace } from './nav.js'
/** 两个子槽名（测试按它们断言；贡献方按同一个字面量注册）。 */
export { IDE_CONFIG_HOME_SECTION_ID, HOME_SECTION_SLOT, PANEL_SLOT } from './slots.js'
/** 首页面板与「检查更新」的出口（SSR / 单测直接用，不走 DOM；版本卡已从页面移除）。 */
export { IdeConfigHome } from './home.js'
export { CommunitySection } from './CommunitySection.js'
export { DownloadEntrySection } from './DownloadEntrySection.js'
export { SidebarPromo } from './SidebarPromo.js'
export {
  getDownloadPromoSnapshot,
  isDownloadPromoShown,
  resetDownloadPromoForTests,
  setDownloadPromoEnabled,
  snoozeDownloadPromo,
} from './download-promo.js'
export { compareVersions, fetchLatestVersion, isNewer } from './update.js'
export { IDE_TOOLKIT_VERSION } from './version.js'

/**
 * 挂载客户端半身。
 *
 * 顺序（每一步都有理由）：
 * 1. 绑字典（`installLocale`）—— `label` thunk 要用它；
 * 2. 注册字典（zh/en 一次 + 另外六种逐语言）、注入样式，都走 `ctx.effect`
 *    （卸载时一起收）；
 * 3. 把登记簿 `provide` 到根上下文 —— 贡献方可能在 apply 之后立刻
 *    `inject(['ideConfig'])`，早于页面的第一次渲染；
 * 4. 注册 `main` 面板与侧栏入口 —— 两个都是 `slots.inject`，等平台声明出现。
 *
 * @param ctx - 客户端根上下文。
 */
export function apply(ctx: Context): void {
  installLocale(ctx.locale)
  ctx.effect(() => ctx.locale.register(NS, { zh: localeZh, en: localeEn }), 'dsh-ide-config: dictionaries')
  // 宿主内置的另外六种语言（DSH 0.2.2 起：zh/en/ja/es/fr/de/ru/pt）——
  // 语言定义由宿主负责，插件只需按语言补自己的命名空间字典。
  // 两参数形式只收 zh/en；这里用 `register(ns, locale, dict)` 单语言形式，
  // 每种语言一个 effect，卸载时各自释放。顺序见 `EXTRA_LOCALES`。
  for (const [language, dictionary] of EXTRA_LOCALES) {
    ctx.effect(
      () => ctx.locale.register(NS, language, dictionary),
      `dsh-ide-config: dictionaries (${language})`,
    )
  }
  ctx.effect(() => installStyles(), 'dsh-ide-config: styles')

  // 节注册面：挂在**根上下文**上（不是 scoped）。贡献方与本包没有父子作用域，
  // 只有根上下文上的服务才看得见（`devtoolsSearch` / `devtoolsWorkbench` 同一先例）。
  ctx.effect(() => ctx.provide('ideConfig', ideConfigRegistry), 'dsh-ide-config: config registry')

  // 域导航入口（票 08）：别的 bundle 的面板（例如 Vue 页「在 TypeScript / JavaScript
  // 中配置」）跨 bundle 切当前域用。与页面共用 `state.ts` 的模块级状态。
  ctx.effect(() => ctx.provide('ideConfigNav', ideConfigNav), 'dsh-ide-config: domain nav')

  // 哪些节注册了自定义面板：空节只有在**没有面板**时才显示「这一节没有可配置项」。
  const panels = createPanelIdsHook(ctx, PANEL_SLOT)

  // 「账号与远程」是这套插件自己的节：字段为空，登录 / 远程接入 / 消息等内容
  // 全部由贡献方注入分段槽。它归「基础」目录并排在最前，没有独立品牌头。
  ctx.effect(
    () =>
      ideConfigRegistry.register({
        id: IDE_CONFIG_HOME_SECTION_ID,
        order: HOME_SECTION_ORDER,
        domain: HOME_DOMAIN,
        label: 'home.group',
        fields: [],
        source: HOME_SOURCE,
      }),
    'dsh-ide-config: home section',
  )

  // 面板 id 必须等于节 id（页面按节 id 取面板）；子槽挂在这一条注册上，
  // 于是只有首页面板能渲染它 —— 别的节不会长出登录卡。
  ctx.slots.inject(PANEL_SLOT, () =>
    ctx.slots.register(
      {
        name: PANEL_SLOT,
        id: IDE_CONFIG_HOME_SECTION_ID,
        children: { [HOME_SECTION_SLOT]: { kind: 'list', scope: 'root' } },
      },
      IdeConfigHome,
    ),
  )

  ctx.slots.inject('main', () =>
    ctx.slots.register(
      {
        name: 'main',
        key: PANEL_ID,
        locale: NS,
        // 声明方声明、贡献方 `slots.inject(…)`：页面按节 id 取节面板，
        // 头部条（登录）由贡献方按自己的顺序排。
        // 首页的分段槽挂在**首页面板**那一条注册上（谁渲染谁声明），不在 main 里。
        children: {
          [PANEL_SLOT]: { kind: 'list', scope: 'root' },
        },
        inject: () => ({ hooks: { panels } }),
      },
      IdeConfigPage,
    ),
  )

  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: PANEL_ORDER,
        label: () => t('nav'),
        locale: NS,
      },
      IdeConfigPanelIcon,
    ),
  )

  // 侧栏底部、设置（头像）上方的 DSH Remote 下载入口。归基础包，不依赖远程
  // 接入插件是否安装；旧宿主没有这个槽时 inject 静默不执行。
  ctx.slots.inject('sidebar.footer.action', () =>
    ctx.slots.register(
      {
        name: 'sidebar.footer.action',
        id: 'dsh-ide-download-entry',
        order: 40,
      },
      SidebarPromo,
    ),
  )
}
