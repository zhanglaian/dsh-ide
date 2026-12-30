/**
 * `dsh-ide-workbench` 的客户端半。
 *
 * ## 它注册了什么
 *
 * 1. **`body` 层的固定宿主** + React 根 —— 面板不在任何槽里（见 `host-layer.tsx`）；
 * 2. **会话标题栏的开关**（`conversation.session.header.utilities`）；
 * 3. 样式（`installStyles`）；
 * 4. **页签种类服务 `devtoolsWorkbench`**（`ctx.provide`）—— 兄弟插件靠它把自己的
 *    面板挂进「＋」菜单（见 `panes.tsx`）。
 *
 * 终端用的是**平台的** PTY（`ctx.webTerminals`），所以这里不注册任何 Remote 服务，
 * 也不 `import` 那个包 —— 全部能力都在 `ctx.webTerminals` 的实例方法上
 * （见 `terminal/service.ts` 的说明）。
 *
 * ## 依赖门
 *
 * 静态 `inject` 只写 `remote`（拿 `ctx.get` 探服务用）。
 *
 * - `webTerminals` **不能**写进 inject：它是可选的（没有它工作台的输出页签、
 *   几何挤压都还该能用），写进去会让整个插件在缺终端服务时不加载。
 * - `sidebarRight` 也不能硬依赖：它只用来读"当前会话"。缺了就用兜底来源
 *   （`session.ts` 的 `setFallbackSession`）。
 */
import type { ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
// 平台图标原子（B7-04 菜单项齿轮图标；primitives 是种子模块，可被 bundle require）。
import { IconSettingsOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
// 纯类型导入：拉进各服务的模块增强（`slots` / `locale` / `sidebarRight` / 会话标准件）。
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
// 平台上下文菜单 / 工作区右键菜单 target（票 07）：`workspace` target 由
// `dsh-client-ui-workspace/client` 的模块增强声明，类型从这里拉进来。
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { HeaderToggle, configureToggle } from './HeaderToggle.js'
import { GuideArtworkBrand } from './guide-artwork.js'
import { Workbench, configureWorkbench } from './Workbench.js'
import { DevPanel, type DevPanelProps } from './dev-panel/DevPanel.js'
import { installTaskRunsFace, type TaskRunsFace } from './tasks/sources.js'
import { PANE_BADGE_SLOT, PANE_SLOT, PANEL_TAB_KIND } from './dev-panel/contract.js'
import { createPanelRuntime, configurePanelRuntime } from './dev-panel/runtime.js'
import {
  applyPanelMigration,
  planTabMigration,
  type OpenTabLike,
  type SidebarNavigationLike,
} from './dev-panel/migration.js'
import { requestActivePane } from './dev-panel/store.js'
import { panelRenderSlot } from './dev-panel/runtime.js'
import { PANE_IDS } from './dev-panel/contract.js'
import { mountLayer } from './host-layer.js'
import { EXTRA_LOCALES, installLocale, NS as LOCALE_NS, en as localeEn, t, zh as localeZh } from './locale/index.js'
import { log } from './log.js'
import { installSelectedSessionSource, installSessionSource, type ObservableLike } from './session.js'
import { registerBuiltinPanes, workbenchService } from './panes.js'
import { installStyles } from './styles.js'
import { ProjectConfigOverlayHost } from './project-config/ProjectConfigDialog.js'
import { DirectoryPickerOverlayHost } from './project-config/directory-dialog.js'
import { configureProjectConfigGroups, createProjectConfigGroupsRegistry } from './project-config/groups.js'
import {
  installProjectConfigRemote,
  loadProjectConfig,
  saveProjectConfig,
  type RunsProjectConfigFace,
} from './project-config/remote.js'
import { installProjectConfigStyles } from './project-config/styles.js'
import { openProjectConfig } from './project-config/store.js'
import { projectConfigOpenService } from './project-config/open-service.js'
import { configureEnvironmentSettings } from './environment-settings.js'
import {
  IDE_CONFIG_PANEL_SLOT,
  createWorkbenchIdeConfigSections,
  loadWorkbenchIdeCatalog,
  type WorkbenchIdeCatalogFace,
} from './ide-config.js'
import { installEnvironmentSettingsStyles } from './environment-settings-styles.js'
import { loadProviderSettings } from './provider-settings.js'
import { installTerminals } from './terminal/service.js'
import { readWorkbenchDefaults } from './config.js'

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-workbench'

/** 静态依赖门（见文件头）。 */
export const inject = ['remote']

/**
 * 挂载客户端半。
 *
 * @param ctx - 客户端根上下文。
 * @param config - 宿主同步下发的 SyncedConfig（字段是 `{ get() }` 引用）。
 */
export async function apply(ctx: Context, config?: unknown): Promise<void> {
  const panel = readWorkbenchDefaults(config)
  configureWorkbench(panel)
  configureToggle(panel.height)

  // ★ 页签种类服务：**在 `ctx` 上**（不是 `scoped` 上）挂出去。
  //
  //   兄弟插件（`dsh-ide-git` / `dsh-ide-runs`）用
  //   `ctx.inject(['devtoolsWorkbench'], cb)` 等它 —— 它们和我们没有父子作用域关系，
  //   服务必须挂在根上下文上才看得见。挂早了没关系：动态 inject 会一直等到它出现，
  //   没装工作台的用户那边，兄弟插件只是永远收不到回调，其余功能照常。
  ctx.effect(() => ctx.provide('devtoolsWorkbench', workbenchService()), 'dsh-devtools-workbench: pane service')

  /*
   * 项目配置弹窗的**客户端分组注册面**（票 07 / D-B3-4）。
   *
   * 挂在根上下文（不是 scoped）：语言插件的客户端半和我们没有父子作用域，
   * 只有根上下文上的服务才看得见（`devtoolsWorkbench` 同一先例）。没有贡献方时
   * 弹窗对「工具链 / 语言」分组给可读降级提示（见 ProjectConfigDialogView）。
   */
  const projectConfigGroups = createProjectConfigGroupsRegistry()
  ctx.effect(
    () => {
      configureProjectConfigGroups(projectConfigGroups)
      const off = ctx.provide('devtoolsProjectConfigGroups', projectConfigGroups)
      return () => {
        off()
        configureProjectConfigGroups(undefined)
      }
    },
    'dsh-devtools-workbench: project config groups',
  )
  // 票 08：兄弟插件（runs / lang-java）缺配置时要能就地打开项目配置弹窗。
  ctx.effect(
    () => ctx.provide('devtoolsProjectConfig', projectConfigOpenService(ctx)),
    'dsh-devtools-workbench: project config opener',
  )
  // 票 02：设置页「环境与工具链」的上下文（读 `remote.runs` 的
  // globalSettings / globalSettingsCatalog / globalSettingsApply /
  // globalSettingsReset / validateToolchain）。
  ctx.effect(() => configureEnvironmentSettings(ctx), 'dsh-devtools-workbench: environment settings')
  /*
   * 票 04：IDE 配置的节由 **catalog** 驱动（每个工具链 kind / 每个语言服务一节）。
   *
   * 控制器把「登记面」「面板槽」「catalog」三个独立到达的输入攒在一起：谁先到都
   * 行，任一变化时增量补齐。catalog 在 `remote.runs` 就绪后读一次；卸载时把生成
   * 的节与面板全部撤掉。
   */
  // 语言服务设置只出现在各语言域页；不再注册全局「其它提供者与工具」兜底页。
  // toolchain.* / language-service.* 仍按 catalog 与 provider 目录到达后增量注册。
  const ideConfigSections = createWorkbenchIdeConfigSections()
  ctx.effect(
    () => () => ideConfigSections.dispose(),
    'dsh-devtools-workbench: ide config sections',
  )
  log('workbench', `客户端半加载：默认高度 ${String(panel.height)}px，会话列保命线 ${String(panel.conversationMinHeight)}px`)

  const ui = ctx.inject(['slots', 'locale'], (scoped) => {
    installLocale(scoped.locale)
    scoped.effect(() => scoped.locale.register(LOCALE_NS, { zh: localeZh, en: localeEn }), 'dsh-devtools-workbench: locale')
    // 宿主内置的另外六种语言（DSH 0.2.2 起：zh/en/ja/es/fr/de/ru/pt）——
    // 语言定义由宿主负责，插件只需按语言补自己的命名空间字典。
    // 两参数形式只收 zh/en；这里用 `register(ns, locale, dict)` 单语言形式，
    // 每种语言一个 effect，卸载时各自释放。顺序见 `EXTRA_LOCALES`。
    for (const [language, dictionary] of EXTRA_LOCALES) {
      scoped.effect(
        () => scoped.locale.register(LOCALE_NS, language, dictionary),
        `dsh-devtools-workbench: locale (${language})`,
      )
    }
    scoped.effect(() => installStyles(), 'dsh-devtools-workbench: styles')
    // 票 02：设置页「环境与工具链」的样式（独立文件，和项目配置弹窗同一先例：
    // 这一页被重做 / 摘走时整块删掉即可）。
    scoped.effect(
      () => installEnvironmentSettingsStyles(),
      'dsh-devtools-workbench: environment settings styles',
    )
    // 项目配置弹窗的样式（幂等；和主样式分开，便于票 20 若删弹窗时整块摘掉）。
    scoped.effect(
      () => {
        installProjectConfigStyles()
        return () => undefined
      },
      'dsh-devtools-workbench: project config styles',
    )
    /*
     * 菜单项图标（B7-04）：`contextMenu.icon` 是平台声明的 keyed inline **子槽**。
     *
     * ★ 必须经 `slots.inject('contextMenu.icon', …)` 注册。B7 真机事故：直接
     *   `slots.register` 在父槽尚未声明时会抛错，而 client 插件的 `apply` 一旦
     *   抛错，**它后面所有注册都会一起消失** —— 表现就是右栏只剩「开始」、开发
     *   面板和引导卡全没了。平台自己注册图标（sidebar-right）也是 inject 写法。
     */
    scoped.effect(
      () =>
        scoped.slots.inject('contextMenu.icon', () =>
          scoped.slots.register({ name: 'contextMenu.icon', key: PROJECT_CONFIG_ICON_KEY }, ProjectConfigMenuIcon),
        ),
      'dsh-devtools-workbench: project config menu icon',
    )

    // ⑦ 项目配置弹窗（票 07）：`shell.overlay` 上的常驻组件 + 工作区右键菜单项。
    //
    // - overlay 入口与远端无关：没打开时返回 null（空挂载零成本）；
    // - 菜单项只在 **runs 客户端**与平台 **contextMenus** 都在时才注册：没有
    //   `remote.runs` 就没有 `projectConfig` 端点，弹窗读不到任何东西。
    scoped.slots.inject('shell.overlay', () =>
      scoped.slots.register({ name: 'shell.overlay', id: 'devtools.project-config' }, ProjectConfigOverlayHost),
    )
    // 设置页的「选择目录」统一用平台应用内目录浏览器，不依赖只在本地桌面可用的 native pick。
    scoped.slots.inject('shell.overlay', () =>
      scoped.slots.register({ name: 'shell.overlay', id: 'devtools.directory-picker' }, DirectoryPickerOverlayHost),
    )
    scoped.inject(['remote.runs', 'contextMenus'], (withMenu) => {
      // workbench 不依赖 runs 包：按结构取 `remote.runs`（契约形状见 project-config/remote.ts）。
      const runs = (withMenu as unknown as { remote?: { runs?: RunsProjectConfigFace } }).remote?.runs
      if (runs === undefined) return
      installProjectConfigRemote(runs)
      withMenu.effect(
        () =>
          withMenu.contextMenus.register({
            // 只对 `workspace` target 注册：Ungrouped 行不是已注册工作区、没有这个
            // target，因此天然不显示（票 07 验收项）。
            id: 'devtools-workbench.project-config',
            target: 'workspace',
            // 150：落在「重命名」(100) 与「在文件夹显示」(200) 之间。
            order: 150,
            resolve: (target) => [
              {
                id: 'open',
                label: t('projectConfig.menu'),
                icon: { key: PROJECT_CONFIG_ICON_KEY },
                run: () => openProjectConfigForWorkspace(target),
              },
            ],
          }),
        'dsh-devtools-workbench: project config menu',
      )
      return () => installProjectConfigRemote(undefined)
    })

    // ★ 终端服务是**可选**的：探到就接上，探不到就在页签里显示提示。
    //   传的是**探测器**而不是当时的值：终端控制器是别的插件注册的，可能比我们
    //   晚到，页签第一次渲染时会用这个探测器再探一次（不是轮询，是属性读）。
    installTerminals(() => scoped.get('webTerminals'))

    // 会话来源：优先 `sidebarRight.mounted`（"屏幕上正在显示的会话"）。
    //
    // ★★ 必须用**动态 inject 等它出现**，不能只 `ctx.get()` 读一次。
    //
    // 平台的客户端插件和我们同一批加载，谁先跑完没有保证。一次性 `get` 在
    // `sidebarRight` 还没就位时返回 `undefined` —— 而那个 `undefined` 会被
    // 当成"永远没有会话来源"：
    //
    //   没有来源 → `currentSession()` 恒为 undefined → 标题栏开关渲染 `null`
    //   → 面板没有入口 → **整个工作台静默失效**（一点错误都不报）。
    //
    // 而开关恰恰是唯一入口，所以这里没有"等用户点一下就好了"的余地。
    scoped.inject(['sidebarRight'], (withSidebar) => {
      const mounted = (withSidebar as unknown as { sidebarRight?: { mounted?: ObservableLike<string | undefined> } })
        .sidebarRight?.mounted
      if (mounted === undefined) {
        log('workbench', 'sidebarRight 没有 mounted —— 面板会等标题栏的开关告诉它当前会话', 'warn')
        return
      }
      withSidebar.effect(() => installSessionSource(mounted), 'dsh-devtools-workbench: session source')
    })

    /*
     * 当前 UI 选中的会话：IDE 配置页打开时右栏可能卸载（sidebarRight.mounted 变为
     * undefined），但项目级设置仍需要落在用户刚才选中的工作区。DSH 的
     * `uiSession.adapter.current` 在配置页也保留选择，作为设置页的会话兜底。
     */
    scoped.inject(['uiSession'], (withUiSession) => {
      const current = (
        withUiSession as unknown as {
          uiSession?: {
            adapter?: {
              current?: {
                getSnapshot?: () => unknown
                subscribe?: (listener: () => void) => () => void
              }
            }
          }
        }
      ).uiSession?.adapter?.current
      if (current?.getSnapshot === undefined || current.subscribe === undefined) return
      const observable: ObservableLike<string | undefined> = {
        getSnapshot: () => {
          const snapshot = current.getSnapshot?.()
          if (snapshot === null || snapshot === undefined || typeof snapshot !== 'object') return undefined
          const key = (snapshot as { readonly key?: unknown }).key
          return typeof key === 'string' && key !== '' ? key : undefined
        },
        subscribe: (listener) => current.subscribe?.(() => listener()) ?? (() => undefined),
      }
      withUiSession.effect(
        () => installSelectedSessionSource(observable),
        'dsh-devtools-workbench: selected session source',
      )
    })

    /*
     * 运行实例 / 工具链目录的远端调用面（非语言域）。
     *
     * workbench 不依赖 runs 包：按结构取 `remote.runs`。用动态 inject 等它出现 ——
     * 平台客户端插件同批加载、顺序不定，一次性 get 会把"晚到"当成"永远没有"。
     */
    scoped.inject(['remote.runs'], (withRuns) => {
      const rawRuns = (withRuns as unknown as { remote?: { runs?: unknown } }).remote?.runs
      // 任务中心的三类来源里有两类走 remote.runs；调用面按结构取，旧宿主缺端点
      // 时各自静默降级（见 tasks/sources.ts 的 TaskRunsFace 全可选）。
      installTaskRunsFace((withRuns as unknown as { remote?: { runs?: TaskRunsFace } }).remote?.runs)
      // 票 04：catalog 到达后才知道有哪些工具链 kind / 语言服务，节与面板都在
      // 那时按计划注册。读不到 catalog（旧宿主）就按「没有节」处理，页面显示空态。
      let catalogAlive = true
      void loadWorkbenchIdeCatalog(rawRuns as WorkbenchIdeCatalogFace | undefined).then((catalog) => {
        if (!catalogAlive) return
        if (catalog === undefined) {
          log('workbench', 'IDE 配置：宿主没有 globalSettingsCatalog，没有可注册的节', 'warn')
        }
        try {
          ideConfigSections.update(catalog)
        } catch (cause) {
          // 注册面接线错误（例如同域描述与别的包不一致、节 id 撞车）要响亮但
          // **不能把工作台其余界面一起带走**：记一条 warning，页面显示空态。
          log('workbench', `IDE 配置：注册节失败：${cause instanceof Error ? cause.message : String(cause)}`, 'warn')
        }
      })
      return () => {
        catalogAlive = false
        installTaskRunsFace(undefined)
      }
    })

    /*
     * 票 04：把 catalog 驱动的节 / 面板接进「IDE 配置」（外壳 `dsh-ide-config`）。
     *
     * - **节**：交给 `ctx.ideConfig`。用动态 `inject(['ideConfig'])`：外壳缺席的
     *   组合里这段不执行 —— 本插件其余界面照常，不能因为少一个外壳就整块回调中断。
     * - **面板**：页面声明 `ide.config.panel` 子槽，**id 与节 id 同名**（页面按节
     *   取面板）。`slots.inject` 等外壳声明子槽；catalog 到达后控制器再按计划把
     *   每个节的面板注册进这个槽（外壳缺席时静默不注册）。
     * - 旧的 `environment` / `language-services` 整页组已删除：现在每个工具链
     *   kind、每个语言服务各一节，不再有跨语言的两页（spec「迁移与退场」）。
     */
    scoped.inject(['ideConfig'], (withConfig) => {
      const detach = ideConfigSections.attachRegistry(withConfig.ideConfig)
      return () => detach()
    })
    scoped.slots.inject(IDE_CONFIG_PANEL_SLOT, () => {
      const detach = ideConfigSections.attachPanels((id, component) =>
        scoped.slots.register({ name: IDE_CONFIG_PANEL_SLOT, id }, component),
      )
      return () => detach()
    })
    /*
     * W9：各语言域下的「语言服务」节由 v2 `/devtools-languages/providers` 驱动。
     *
     * catalog 只描述工具链（与 v2 provider 的语言域没有直接对应关系），语言节
     * 单独读一次 provider 目录；读失败只记 warn，工具链节仍可正常使用。
     */
    scoped.effect(() => {
      let alive = true
      void loadProviderSettings().then((result) => {
        if (!alive) return
        if (!result.ok) {
          log(
            'workbench',
            `IDE 配置：读取语言提供者失败，语言服务设置暂不可用：${result.message}`,
            'warn',
          )
          return
        }
        try {
          ideConfigSections.updateLanguageProviders(result.providers, result.languages ?? [])
        } catch (cause) {
          log(
            'workbench',
            `IDE 配置：注册语言服务节失败：${cause instanceof Error ? cause.message : String(cause)}`,
            'warn',
          )
        }
      })
      return () => {
        alive = false
      }
    }, 'dsh-devtools-workbench: ide language sections')
    // ① 内置页签：只有「输出」（终端是工作台自己管的一等公民，见 `panes.tsx`）。
    scoped.effect(() => registerBuiltinPanes(() => t('tab.output')), 'dsh-devtools-workbench: builtin panes')

    // ② body 层宿主 + 面板。
    scoped.effect(() => mountLayer(() => <Workbench />), 'dsh-devtools-workbench: body layer')

    // ③ 会话标题栏上的开关。
    scoped.slots.inject('conversation.session.header.utilities', () =>
      scoped.slots.register(
        { name: 'conversation.session.header.utilities', id: 'devtools-workbench.toggle', order: TOGGLE_ORDER },
        HeaderToggle,
      ),
    )

    // ④ 右栏「IDE」面板 —— 本包在右栏的**唯一**入口。
    //
    // 为什么嵌一层动态 inject：右栏是平台的（`sidebarRightTabs` 由
    // `dsh-client-ui-sidebar-right` 注册）。没有右栏的环境（纯底部工作台）里，
    // 这一整块不执行，底部工作台照常工作 —— 静态 inject 会把右栏变成硬依赖。
    scoped.inject(['sidebarRightTabs'], (withRight) => {
      if (withRight.sidebarRightTabs === undefined) return

      // ④.0 图标列的页列表数据源（槽账本 → 有序投影）。
      withRight.effect(() => {
        configurePanelRuntime(createPanelRuntime({ slots: scoped.slots, locale: scoped.locale }))
        return () => configurePanelRuntime(undefined)
      }, 'dsh-devtools-workbench: dev panel runtime')

      // ④.1 右栏页签类型：**自己的 kind**（`devtools-panel`），不接管平台的 `files`。
      //
      // 为什么用自己的 kind：
      //   · 平台的 `files` 是 DSH 自带的「文件」页签，`extension` 优先级会把它顶掉
      //     —— 右栏引导列表与页签条里都没有「文件」入口了；
      //   · 用自己的 kind 之后两个入口并存：平台的「文件」浏览 + 我们的「IDE」面板。
      // 老会话里持久化的 `files` 页签会自动交还给平台内置文件面板（不是孤儿）。
      // 标题是「IDE」；`keepMounted` 让用户切到终端页签再切回来时面板正文不卸载。
      withRight.effect(
        () =>
          withRight.sidebarRightTabs.register({
            id: PANEL_TAB_ID,
            kind: PANEL_TAB_KIND,
            priority: 'extension',
            keepMounted: true,
            title: () => t('panel.tab'),
            guide: [{ id: PANEL_TAB_ID, order: GUIDE_ORDER, title: () => t('panel.tab'), icon: GuideArtworkBrand }],
          }),
        'dsh-devtools-workbench: dev panel tab type',
      )

      // ④.1b 旧右栏页签的 **compat alias**（票 04 / 06，D-B2-1）。
      //
      // `devtools-git` / `devtools-dev` 都已退役（不再有独立页签类型 / 引导卡）；
      // 但**老会话**持久化布局里的旧 kind 会在平台恢复时先出现，而迁移动作是
      // 异步/下一拍才跑的。没有 alias 的话用户会先闪一下「这类内容还没有可用的
      // 查看方式」。alias 无 guide、正文渲染开发面板并固定到对应页（Git / 运行）。
      for (const alias of COMPAT_ALIASES) {
        withRight.effect(
          () =>
            withRight.sidebarRightTabs.register({
              id: alias.id,
              kind: alias.kind,
              title: () => t('panel.tab'),
              guide: [],
            }),
          `dsh-devtools-workbench: ${alias.kind} compat alias tab type`,
        )
        scoped.slots.inject('sidebar.right.pane.tab.title', () =>
          scoped.slots.register(
            { name: 'sidebar.right.pane.tab.title', key: alias.id, locale: LOCALE_NS },
            () => t('panel.tab'),
          ),
        )
        scoped.slots.inject('sidebar.right.pane.tab', () =>
          scoped.slots.register(
            {
              name: 'sidebar.right.pane.tab',
              key: alias.id,
              locale: LOCALE_NS,
              /*
               * alias 正文**不能**声明 `devtools.panel.pane` 子槽 —— 平台拒绝同一
               * 子槽被两个父条目声明（见 `@deepseek-ai/dsh-client-ui-slots` 的
               * "slot is already declared"）。所以它不声明 children，改用主面板
               * 捕获的 renderSlot（runtime.ts 的桥）；这里给一个惰性 tabInfo 钩子
               * 满足注册契约。
               */
              inject: () => ({ hooks: { tabInfo: () => () => ({}) } }),
            },
            // 槽注册对组件 props 的类型推导要求完整 ComposedProps；alias 只取其中
            // 三项自己拼 DevPanel（见上），所以这里收窄成 never 绕过推导。
            createCompatPane(alias.paneId) as never,
          ),
        )
      }

      // ④.2 页签标题：平台会把**打开时**的标题写进持久化布局，切语言后页签条
      //     要靠这个槽重新求值。这里注册 `sidebar.right.pane.tab.title`（平台公开的
      //     标题派发槽）—— **不改任何持久化键**（lead 裁决 §7 D2）。
      //     标题组件同时画品牌标：页签条上「文件」「浏览器」都有图标，只写字会显得缺一块。
      scoped.slots.inject('sidebar.right.pane.tab.title', () =>
        scoped.slots.register(
          { name: 'sidebar.right.pane.tab.title', key: PANEL_TAB_ID, locale: LOCALE_NS },
          PanelTabTitle,
        ),
      )

      // ④.3 页签正文 = 开发面板壳；同时**声明**贡献方用的会话级子槽。
      //
      // 壳没装时贡献方的 `slots.inject(PANE_SLOT, …)` 静默不执行（槽没被声明），
      // 那正是「各包可独立安装」的设计，不是 bug。
      scoped.slots.inject('sidebar.right.pane.tab', () =>
        scoped.slots.register(
          {
            name: 'sidebar.right.pane.tab',
            key: PANEL_TAB_ID,
            locale: LOCALE_NS,
            children: {
              [PANE_SLOT]: { kind: 'list', scope: 'session' },
              // 票 05：页角标是**独立 keyed 子槽**（见 contract.ts 的 PANE_BADGE_SLOT
              // 注释：平台不保留注册选项里的自定义字段，数值 thunk 传不过来）。
              // inline：角标画在 rail 的 <button> 里，锚点必须是 span。
              [PANE_BADGE_SLOT]: { kind: 'keyed', scope: 'session', inline: true },
            },
          },
          DevPanelPane,
        ),
      )

      // ④.4 **旧布局迁移的执行**（票 04 / 06，lead 裁决 §7 D2）。
      //
      // 老会话里持久化的 `devtools-git` / `devtools-dev` kind 在本批次之后没有类型
      // 注册了，恢复出来就是孤儿页签。这里用平台的**公开导航面**把当前挂载会话
      // 收进开发面板：
      //   · 读 `sidebarRight.openTabs` 快照（公开的打开页签清单）；
      //   · 动作只用 `openTab` / `close` / `focus`（都是 recorded 导航，平台自己
      //     把新布局写回持久化）；
      //   · 切到 Git/运行页走本 bundle 的 `requestActivePane` 通道；
      //   · **不写** `dsh.sidebar-right.v1.*` 私键、**不强转** Controller 私有方法。
      // 平台内置的 `files` 页签**不迁**：它是 DSH 自带的「文件」面板，不是旧入口。
      //
      // 可以反复跑：迁移完成后快照里没有旧页签了，`planTabMigration` 返回空计划
      // （幂等）。旧页签对应的页还没贡献时（04 时运行页、B1 时 Git 页）原样保留。
      withRight.inject(['sidebarRight'], (withSidebar) => {
        const sidebar = (withSidebar as unknown as { sidebarRight?: SidebarPublicFace }).sidebarRight
        if (sidebar === undefined) return
        const inventory = sidebar.openTabs
        if (inventory === undefined) {
          log('workbench', 'sidebarRight 没有 openTabs —— 旧布局迁移跳过（老会话可能留 Git/启动管理页签）', 'warn')
          return
        }
        const migrate = (): void => {
          const sessionId = sidebar.mounted.getSnapshot()
          if (sessionId === undefined) return
          // ★ 只迁当前挂载会话：openTabs 是跨会话清单，close/focus 只对 on-screen
          //   会话有效（见 migration.ts 的 OpenTabLike 注释）。
          const plan = planTabMigration(sessionId, inventory.getSnapshot(), {
            availablePanes: PANEL_AVAILABLE_PANES,
          })
          if (plan.closeTabIds.length === 0 && !plan.openPanelTab) return
          applyPanelMigration(sidebar, plan, {
            onActivePane: (paneId) => requestActivePane(sessionId, paneId),
          })
          log(
            'workbench',
            `旧布局迁移 session=${sessionId} close=${plan.closeTabIds.join(',') || '(none)'} ` +
              `openPanel=${String(plan.openPanelTab)} activePane=${plan.activePane ?? '(none)'}`,
          )
        }
        withSidebar.effect(() => {
          const offMounted = sidebar.mounted.subscribe(migrate)
          const offInventory = inventory.subscribe(migrate)
          migrate()
          return () => {
            offMounted()
            offInventory()
          }
        }, 'dsh-devtools-workbench: sidebar layout migration')
      })
    })
  })
  await ui
}

/** 开关按钮的排序位。 */
const TOGGLE_ORDER = 70

/** 右栏「IDE」页签的类型 id（正文/引导项都挂在它上面；kind 见 contract.ts）。 */
const PANEL_TAB_ID = 'devtools-panel'

/**
 * 右栏页签条上的标题：品牌标 + 「IDE」。
 *
 * 标题槽和引导卡不是同一条注册路径 —— 只给 `guide` 配 icon 时，引导卡有图标、
 * 页签条仍只有文字。平台的「文件」「浏览器」标题组件都是「图标 + 文字」，这里照做。
 *
 * @returns 页签标题内容（图标颜色来自 `GuideArtworkBrand` 的固定品牌渐变）。
 */
function PanelTabTitle(): ReactNode {
  return (
    <>
      <GuideArtworkBrand size={16} className="dsh-wb-brand-tab-icon" />
      {t('panel.tab')}
    </>
  )
}

/**
 * 开发面板当前**已可用**的页集合（旧布局迁移的 `availablePanes` 门控）。
 *
 * 分批扩大：B1 `{files}` → 04 加 `git` → 06 加 `run`（Maven 页由 Java 语言插件
 * 贡献、票 14 才抽出去，旧页签里没有对应 kind，不参与迁移）。不在集合里的旧页签
 * **必须原样保留**（它的 kind 还在注册，吞掉就是删掉用户的入口）。
 *
 * ★ `files` 只是面板内部的一页；平台的 `files` kind 已不再由我们接管，所以它不会
 *   作为「旧页签」被迁移（见 `migration.ts` 的 `OLD_KIND_TO_PANE`）。
 */
export const PANEL_AVAILABLE_PANES: ReadonlySet<string> = new Set([PANE_IDS.files, PANE_IDS.git, PANE_IDS.run])

/**
 * 开发面板的槽正文（票 03：外壳不再在面板上方挂任何环境 UI）。
 *
 * @param props - 槽框架注入的 DevPanel props。
 * @returns 面板。
 */
function DevPanelPane(props: DevPanelProps): ReactNode {
  return <DevPanel {...props} />
}

/**
 * 旧右栏页签的 **compat alias** 清单（D-B2-1；票 20 再删）。
 *
 * 票 04 退役 `devtools-git`、票 06 退役 `devtools-dev`：两个 kind 都没有自己的
 * 页签类型了，但老会话持久化布局里的记录会在平台恢复时先出现、迁移动作是下一拍
 * 才跑的。没有 alias 就会先闪「这类内容还没有可用的查看方式」。
 *
 * alias 一律**无 guide**（不是独立入口）+ 正文 = 开发面板固定到对应页。
 */
const COMPAT_ALIASES: readonly { readonly id: string; readonly kind: string; readonly paneId: string }[] = [
  { id: 'devtools-panel-git-compat', kind: 'devtools-git', paneId: PANE_IDS.git },
  { id: 'devtools-panel-dev-compat', kind: 'devtools-dev', paneId: PANE_IDS.run },
]

/**
 * 造一个「开发面板固定到某页」的 compat alias 正文。
 *
 * 只是迁移窗口里的过渡壳 —— 至少看到的是同一个面板，而不是孤儿文案。
 * @param paneId - 固定激活的页 id。
 * @returns 组件。
 */
function createCompatPane(paneId: string): (props: unknown) => ReactNode {
  return function CompatPane(props: unknown): ReactNode {
    const panelProps = props as unknown as DevPanelProps
    const renderSlot = panelRenderSlot()
    // 主面板还没挂载过（理论上迁移在同一拍就关掉了旧页签）：给空，不白屏也不报孤儿。
    if (renderSlot === undefined) return null
    return (
      <DevPanel
        {...panelProps}
        forcedPaneId={paneId}
        renderSlot={renderSlot as unknown as DevPanelProps['renderSlot']}
      />
    )
  }
}

/** `ctx.sidebarRight` 的公开面（迁移只用这四个 + `mounted`）。 */
interface SidebarPublicFace extends SidebarNavigationLike {
  readonly openTabs?: {
    readonly getSnapshot: () => readonly OpenTabLike[]
    readonly subscribe: (listener: () => void) => () => void
  }
  readonly mounted: {
    readonly getSnapshot: () => string | undefined
    readonly subscribe: (listener: () => void) => () => void
  }
}

/** 引导列表里的排序位（沿用旧「文件」的 80，排在平台内置入口之后）。 */
const GUIDE_ORDER = 80

/**
 * 工作区右键菜单「项目配置」的图标 key（B7-04）。
 *
 * `contextMenu.icon` 是平台声明的 **keyed inline** 槽：菜单项只带 `icon.key`，
 * 渲染时由注册该 key 的组件画图标。这里用平台 primitives 的齿轮图标，
 * 不手拼 DOM、不引入图标库。
 */
const PROJECT_CONFIG_ICON_KEY = 'devtools-workbench.settings'

/**
 * 菜单项图标组件（`contextMenu.icon` keyed 槽的注册体）。
 * @returns 齿轮图标。
 */
function ProjectConfigMenuIcon(): ReactNode {
  return <IconSettingsOutlineRegular />
}

/**
 * 工作区右键菜单 → 打开项目配置弹窗（B7-04：**workspace 模式**）。
 *
 * 项目配置是 `<root>/.dshremote/project.json`，按工作区存在，**不依赖会话** ——
 * 以前用 `ctx.sessions.list` 的 cwd 反解 sessionId，无会话工作区就弹
 * 「这个工作区还没有会话」的错（用户实测）。现在直接以 workspace 模式打开，
 * runs 侧走 `projectConfigAt(root)` 等 workspace 作用域端点（root 由宿主校验）。
 * @param target - 平台给的 workspace target。
 */
function openProjectConfigForWorkspace(target: {
  readonly workspaceId: string
  readonly path: string
  readonly displayTitle: string
}): void {
  openProjectConfig({ workspacePath: target.path, workspaceTitle: target.displayTitle })
}

// ── 测试用出口 ──────────────────────────────────────────────────────
//
// 面板与布局迁移都在 bundle 内部；`test/client/*.test.mjs` 只能拿到 bundle 的
// exports（模拟平台的模块加载器），所以这里把**纯函数**、面板组件与运行期配置交
// 出去。它们不是给别的包用的 API：跨包通信一律走 `dev-panel/contract.ts` 里的槽名。
// 工作台页签注册表 + 图标契约（票 08）：测试要直接注册假 pane、验证两种图标形态的渲染。
export {
  notifyPaneStatus,
  paneStatusRevisionOf,
  resetPaneStatus,
  SERVICES_PANE_ID,
  listPanes,
  registerBuiltinPanes,
  registerPane,
  renderWorkbenchIcon,
  resetPanes,
  revealRun,
  subscribeOpenPane,
  subscribePaneStatus,
  subscribePanes,
  workbenchService,
} from './panes.js'
export type {
  RevealFailure,
  RevealResult,
  WorkbenchIcon,
  WorkbenchIconComponent,
  WorkbenchIcons,
  WorkbenchPane,
  WorkbenchService,
} from './panes.js'
// 二轮票 03：底部工具窗壳 —— 页签顺序 / 触发感知的开窗决策 / 槽位记忆 / 共用面板
// 容器 / 页签条纯视图。这些导出是给测试与内容方（runs）用的：跨 bundle 的正式通路是
// `devtoolsWorkbench` 服务面（`WindowShell` / `openWindow` / `windowSlot` /
// `selectWindowSlot` / `notifyPaneStatus`）。
export { WindowShell } from './window-shell.js'
export {
  markWindowClosed,
  orderedPaneIds,
  resetWindowStates,
  setWindowSlot,
  tabRankOf,
  WINDOW_TAB_IDS,
  windowOpenDecision,
  windowSlotOf,
  windowStateOf,
} from './windows.js'
export type {
  OrderedPaneLike,
  WindowActivity,
  WindowOpenDecision,
  WindowOpenTrigger,
  WindowSessionState,
  WindowShellProps,
  WindowTabId,
} from './windows.js'
export { buildWorkbenchViews, WorkbenchTabsView } from './Workbench.js'
export type { MenuKind, View, WorkbenchTabsViewProps } from './Workbench.js'
// 票 03：会话级开发上下文 + 工具动作注册表（测试直接调模块级函数；跨 bundle 只能
// 通过 `devtoolsWorkbench` 服务看到它们，见 dev-context.ts 文件头）。
export {
  clearRun,
  createDevContextApi,
  createToolActionApi,
  devContextSnapshot,
  EMPTY_DEV_CONTEXT,
  invokeToolAction,
  listToolActions,
  registerToolAction,
  resetDevContexts,
  resetToolActions,
  selectModule,
  selectRun,
  selectRunConfig,
  selectWorkspace,
  setActiveFile,
  subscribeDevContext,
  subscribeToolActions,
  updateDevContext,
} from './dev-context.js'
export type {
  DevContextApi,
  DevContextListener,
  DevContextPatch,
  DevContextSnapshot,
  SessionId,
  ToolAction,
  ToolActionApi,
  ToolActionContext,
  ToolActionExecute,
  ToolActionMode,
} from './dev-context.js'
export { DevPanel, DevPanelView } from './dev-panel/DevPanel.js'
export type { DevPanelViewProps } from './dev-panel/DevPanel.js'
export type { PanelPaneBadgeOwnerProps } from './dev-panel/contract.js'
export { PANE_BADGE_SLOT, PANE_IDS, PANE_SLOT, PANEL_TAB_KIND } from './dev-panel/contract.js'
export { requestActivePane, takePendingActivePane, subscribeActivePaneRequests } from './dev-panel/store.js'
export { ProjectConfigDialogView, ProjectConfigOverlayHost } from './project-config/ProjectConfigDialog.js'
export {
  createProjectConfigGroupsRegistry,
  type ProjectConfigGroupsRegistry,
} from './project-config/groups.js'
// 语言绑定 + zh 字典（测试用：SSR 断言要真正走一遍 `{p1}` 插值，否则测的是模板）
export { installLocale as __installLocaleForTests, zh as __zhForTests } from './locale/index.js'
// 票 07：Java 页的跨包集成测试（仓库根 `test/java-domain-page.test.mjs`）要真的跑一遍
// catalog → 节计划的控制器，才能把「workbench 生成器 + runs.jdtls + 页面」接起来 SSR。
// 与上面的测试出口同一性质：不是给别的包用的 API。
export { createWorkbenchIdeConfigSections } from './ide-config.js'
export {
  configGroupIds,
  draftOf,
  draftSignature,
  draftToValues,
  emptyDraft,
  nextGroupIndex,
  parseEnvLines,
  resolveSessionForWorkspace,
  toolchainFieldsOf,
  trapTabIndex,
} from './project-config/model.js'
export { projectConfigSnapshot, subscribeProjectConfig, closeProjectConfig, openProjectConfig } from './project-config/store.js'
export { installProjectConfigRemote, loadProjectConfig, saveProjectConfig } from './project-config/remote.js'
export { PROJECT_CONFIG_ICON_KEY }
export { applyPanelMigration, planTabMigration } from './dev-panel/migration.js'
export type { ApplyMigrationOptions, MigrateOptions, MigrateResult, OpenTabLike, SidebarNavigationLike } from './dev-panel/migration.js'
export { nextPaneIndex, nextVisited, orderPaneEntries, resolveActivePaneId } from './dev-panel/rail.js'
export { configurePanelRuntime, createPanelRuntime } from './dev-panel/runtime.js'
export { ACTIVE_PANE_STORAGE_PREFIX, activePaneKey, readActivePane, writeActivePane } from './dev-panel/store.js'
export { TaskStatusBar, TaskStatusBarView } from './tasks/StatusBar.js'
export {
  LanguageServiceStatusStripView,
  languagePopoverIdOf,
  languageServicesPopoverPositionOf,
} from './language-service-status/view.js'
export type {
  LanguageServicePopoverPosition,
  LanguageServiceStatusStripViewProps,
} from './language-service-status/view.js'
export {
  buildLanguageServiceEntries,
  buildLanguageServiceStatusItems,
  languageServerEntryAggregateOf,
  languageServerIconKindOf,
  languageServerStateTextOf,
  languageStripSummaryOf,
  languageServerVisualOf,
} from './language-service-status/model.js'
export type {
  BuildLanguageServiceEntriesOptions,
  LanguageServiceEntry,
  LanguageServiceIndicator,
  LanguageServiceIconKind,
  LanguageServiceStatusItem,
  LanguageServiceStripSummary,
  LanguageServiceTone,
  ProviderLanguagesLookup,
} from './language-service-status/model.js'
export {
  createLanguageServerStatusStore,
  LANGUAGE_SERVER_STATUS_POLL_MS,
  LanguageServerStatusStore,
  startLanguageServerStatusPolling,
} from './language-service-status/store.js'
export type {
  LanguageServerStatusPollingOptions,
  LanguageServerStatusSnapshot,
  LanguageServerStatusStoreDeps,
} from './language-service-status/store.js'
export {
  LanguageServiceStripController,
  languageStripServerKeyOf,
} from './language-service-status/controller.js'
export type {
  LanguageServiceStripControllerDeps,
  LanguageServiceStripControllerState,
  LanguageStatusRefresher,
} from './language-service-status/controller.js'
export {
  LANGUAGE_AUTO_INSTALL_ROUTE,
  loadAutoInstallPreference,
  normalizeLanguageServerProgress,
  saveAutoInstallPreference,
} from './language-center.js'
export type {
  AutoInstallPreferenceResult,
  LanguageServerProgress,
} from './language-center.js'
export {
  AutoInstallPreferenceController,
  autoInstallInitialStateOf,
} from './auto-install.js'
export type {
  AutoInstallPreferenceDeps,
  AutoInstallPreferenceInit,
  AutoInstallPreferenceState,
  AutoInstallPreferenceStatus,
} from './auto-install.js'
export {
  beginTask,
  clearFinished,
  finishTask,
  removeTask,
  resetTaskStore,
  subscribeTasks,
  tasksSnapshot,
  updateTask,
} from './tasks/store.js'
export {
  ageBucket,
  formatBytes,
  formatDuration,
  primaryTask,
  sortTasks,
  taskSummary,
} from './tasks/model.js'
export type { TaskAction, TaskRecord, TaskState } from './tasks/model.js'
export {
  notifyStatusItems,
  registerStatusItem,
  resetStatusItems,
  statusItemsSnapshot,
  subscribeStatusItems,
} from './status/items.js'
export type { WorkbenchStatusItem } from './status/items.js'
// 任务中心远端调用面（运行实例 / Maven 下载）的集成测试出口。
export { installTaskRunsFace, retainTaskHub } from './tasks/sources.js'
export { setFallbackSession } from './session.js'
