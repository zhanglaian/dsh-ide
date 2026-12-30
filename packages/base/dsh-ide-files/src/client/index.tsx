/**
 * 客户端半身的**装配点**。
 *
 * ## 装配顺序（每一步都有理由）
 *
 * 1. `ctx.remote.$mount(TYPERT_REMOTE)` —— 先把 `devtoolsFiles` 命名空间挂上。
 *    `await` 之后 `remote.devtoolsFiles` 这个服务键才存在。
 * 2. 动态 `ctx.inject([...])` 进它的作用域。**不能**把 `remote.devtoolsFiles`
 *    写进静态 `inject`：那个服务是第 1 步才创建的，静态 inject 会永远等不到（死锁）。
 * 3. 在作用域里：注册字典、抓住远程调用面、装 git 状态源、注入样式、
 *    往开发面板的会话级子槽注册「文件」页、注册内容区页签的注册能力、
 *    把「文件 / 键盘映射」两页注册成「IDE 配置」编辑器域里的两个节面板。
 *
 * ## 两个"可选"依赖都用 `ctx.get()` 而不是 `inject`
 *
 * `workspaceFiles`（读取面）和 `remote.git`（树上的状态色）都是**别人的**服务。
 * 写进 `inject` 列表的话，缺一个整个回调都不跑 —— 表现为"文件面板整个不见了，
 * 而且一点错误信息都没有"（git 包的文件头专门记了这个坑）。
 *
 * 所以：可选依赖一律 `ctx.get()` / 宽松转型，缺了就降级。
 *
 * ## 会话切换靠面板驱动，不靠轮询
 *
 * 页签注册是**全局的**（见 `tabs/store.ts` 约束 ②），所以要有人告诉 store
 * "现在是哪个会话"。这个信号来自 `FilesPane` 的 props —— 面板是用户看文件的
 * 唯一入口，它一定知道当前会话。
 *
 * 另外 `FileTabView` 里还有一道**自愈**：平台注入的 `sessionId` 和页签自己的
 * `target.sessionId` 不一致时，它会把 store 切过去（于是旧注册被摘掉、
 * 旧页签消失）。所以"右栏关着的时候切了会话"这种边角情况也能自己收敛。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ComponentType } from 'react'
// 浏览器端唯一的 CodeMirror / Lezer 运行时：语言包与 builtin-syntax 的客户端
// bundle 通过 `require("@zhangzhian/dsh-ide-files/client")` 取这里的同一实例，
// 不能再各自内联 `@codemirror/state` 等副本（见 editor/codemirror-runtime.ts）。
export * from './editor/codemirror-runtime.js'
// 这几个只有**类型副作用**：它们用 `declare module '@deepseek-ai/cordis'`
// 把 remote / slots / sidebarRight / layout 挂到 Context 上。
// 少一个，`scoped.slots` 之类的访问就是编译错误（运行时其实存在）。
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
// 类型副作用：`contextMenus` 服务 / `contextMenu.icon` 子槽的声明。
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
// 键盘命令服务（`ctx.shortcuts`）。只引类型：运行时由平台注入。
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import type { ShortcutCommand, Shortcuts } from '@deepseek-ai/dsh-client-shortcuts/client'
// 「IDE 配置」的组登记面（`ctx.ideConfig`）由 shared 声明；外面只 import 类型。
import type {} from '@zhangzhian/dsh-ide-shared/ide-config'
import { installFilesClient, TYPERT_REMOTE } from './remote.js'
import { createHttpLanguageFeatureBridge, installV2FeatureBridge } from './editor/v2-features.js'
import {
  cachedWorkspaceRoot,
  installWorkspaceFiles,
  type WorkspaceFilesFace,
  uninstallWorkspaceFiles,
  workspaceRootOf,
} from './api.js'
import { installBackgroundTasks, type BackgroundTaskFace } from './background.js'
import { EXTRA_LOCALES, installLocale, NS as LOCALE_NS, en as localeEn, t, zh as localeZh } from './locale/index.js'
import { installGitStatus, type GitStatusFace } from './tree/git-status.js'
import { installStyles } from './styles.js'
import { installTabMarker } from './tabs/marker.js'
import {
  activateOpenTab,
  fileTabsState,
  findOpenTab,
  mountFileTabs,
  openFile,
  probeStrip,
  provideGroupView,
  setActiveSession,
  unmountFileTabs,
} from './tabs/store.js'
import { ensureEditorArea, installEditorArea } from './tabs/activity.js'
import { probeContentPhase } from './tabs/open-target.js'
import { setEditorDebugApi, type EditorDebugApi } from './editor/debug-api.js'
import { setEditorRunApi, type EditorRunApi } from './editor/run-api.js'
import { setEditorTestApi, type EditorTestApi } from './editor/test-api.js'
import { refreshEditorLanguages } from './editor/editor-language.js'
import { getEditorLanguageRegistry, setEditorLanguageRegistry } from './editor/languages.js'
import type { EditorLanguageRegistryLike } from './editor/editor-language-contributions.js'
import { setSourcesDownloader, type MavenRunFace } from './editor/class-source-download.js'
import { installDebugJump } from './editor/debug-jump.js'
import { makeFileGroupView } from './tabs/FileTabView.js'
import { FilesPane } from './panes.js'
import { ProblemsPanel } from './view/ProblemsPanel.js'
import { IconProblems } from './view/icons.js'
import { installDirtyGuard, isPathDirty } from './view/document.js'
import { installSaveShortcut } from './view/save-shortcut.js'
import { openAt, openLink, requestReveal, type FilesNavApi } from './view/nav.js'
import { hostDesktopFaceOf, installHostDesktop } from './host-open.js'
import { openWorkspaceFile, type OpenFileRequest, type OpenRoutePorts } from './open-route.js'
import {
  OPEN_IN_IDE_ICON_KEY,
  registerOpenInIde,
  type ContextMenusLike,
} from './open-in-ide.js'
import { OpenInIdeMenuIcon } from './open-in-ide-icon.js'
import {
  createFollowController,
  type FollowController,
  type ObservableLike,
  type SessionsLike,
} from './follow/follow.js'
import { installFollowController } from './follow/store.js'
import { FollowToggle } from './follow/FollowToggle.js'
import { createClassesContributor } from './search/contributors/classes.js'
import { createFilesContributor } from './search/contributors/files.js'
import { textContributor } from './search/contributors/text.js'
import { SEARCH_GLOBAL_TAB, installGlobalSearchKey, type SearchKeyFace } from './search/global-key.js'
import { installDoubleShift } from './search/double-shift.js'
import { SearchOverlay } from './search/overlay.js'
import { searchRegistry } from './search/registry.js'
import { enforceSessionNewYield, type TakeoverFace } from './search/session-new-yield.js'
import { openSearch, SEARCH_ALL_TAB } from './search/store.js'
import {
  installOfficePreview,
  uninstallOfficePreview,
  type ServiceLookup,
  type SidebarOpener,
} from './view/platform.js'
import { SettingsSection } from './settings.js'
import { KeymapSettingsHost, setPlatformShortcutsFace, type PlatformShortcutsBridge } from './keymap/settings/index.js'
import {
  FILES_IDE_CONFIG_GROUP_ID,
  FILES_IDE_CONFIG_ORDER,
  KEYMAP_IDE_CONFIG_GROUP_ID,
  KEYMAP_IDE_CONFIG_ORDER,
  installFilesIdeConfig,
} from './ide-config.js'

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-files'

/**
 * apply() 之前必须就绪的客户端服务。
 *
 * ⚠️ `remote.devtoolsFiles` **不在**这里（它是 `$mount` 动态创建的，
 * 写进来会死锁）。见文件头第 2 步。
 */
export const inject = ['remote']

/**
 * 开发面板的内容页子槽 —— 本包自己的类型声明。
 *
 * ⚠️ 槽名是**跨 bundle 的字符串契约**：槽由 `@zhangzhian/dsh-ide-workbench`
 * 的「开发」面板壳在运行时声明，但我们**不 import 它的运行时值** —— 组件包必须能
 * 在外壳缺席的组合里单独加载（那时 `slots.inject` 静默不执行，文件树入口自然消失，
 * 其余功能照常）。`slots.inject` / `slots.register` 的键被约束成 `keyof SlotMap`，
 * 所以这里补一条声明；运行时不做这个校验，类型上不补就过不了
 * `tsc -p tsconfig.client.json`。
 */
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** 开发面板里的一页（会话级 list 子槽；本包贡献「文件」页）。 */
    'devtools.panel.pane': {
      kind: 'list'
      scope: 'session'
      owner: {
        /** 面板壳把右栏页签的 `useTabInfo` 注入面原样传下来。 */
        readonly useTabInfo?: import('@deepseek-ai/dsh-client-ui-sidebar-right/client').UseSidebarRightTabInfo | undefined
        /** 面板壳取好的页签实时信息快照（openResource / fullscreen 的入口）。 */
        readonly tabInfo?: import('@deepseek-ai/dsh-client-ui-sidebar-right/client').SidebarRightTabInfo | undefined
      }
    }
  }
}

/** 开发面板里「文件」页的 id（面板壳按这个 id 给它配文件夹图标）。 */
const PANEL_PANE_ID = 'files'

/** 开发面板里「文件」页的顺序（默认页：10，排在 Git/Maven/运行之前）。 */
const PANEL_PANE_ORDER = 10

/** 底部工作台「问题」页的 id（页签注册表按它去重）。 */
const PROBLEMS_PANE_ID = 'problems'

/** 开发面板的内容页子槽名。 */
const PANEL_PANE_SLOT = 'devtools.panel.pane'

/*
 * 「IDE 配置」的节面板子槽 —— 本包自己的类型声明。
 *
 * ⚠️ 槽名是**字符串契约**：页面和子槽由外壳包 `@zhangzhian/dsh-ide-config` 拥有，
 *    但我们**不 import 它的运行时值** —— 组件包必须能在外壳缺席的组合里单独加载。
 *    而 `slots.inject` / `slots.register` 的键被约束成 `keyof SlotMap`，所以这里补
 *    一条声明；运行时不做这个校验，类型上不补就过不了 `tsc -p tsconfig.client.json`。
 */
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** 「IDE 配置」某一节下方的自定义面板（id = 节 id）。 */
    'ide.config.panel': { kind: 'list'; scope: 'root' }
  }
}

/** 「IDE 配置」的子槽名（字符串契约；页面按节 id 取面板）。 */
const IDE_CONFIG_PANEL_SLOT = 'ide.config.panel'

/**
 * 底部工作台的服务面（**结构化类型**）。
 *
 * 跨 bundle 拿不到对方的 `.d.ts`（每个包的 `./client` 导出指向打包产物），按
 * 仓库既有做法只声明我们真正用到的那一个成员；工作台没装时这个类型不会被碰到。
 */
interface WorkbenchPaneFace {
  /** 注册一个底部页签（`＋` 菜单里的一项）。 */
  registerPane(pane: {
    readonly id: string
    /** 每次都重新取词，跟随语言切换。 */
    readonly title: () => string
    readonly icon: ComponentType<{ readonly size?: number | undefined; readonly className?: string | undefined }>
    readonly order: number
    readonly Component: ComponentType<{ readonly sessionId: string }>
  }): () => void
}

/**
 * 快捷键的执行体：打开搜索窗并预选页签。
 *
 * **没有会话也放行**：窗口照样打开，状态行给一句「当前没有会话」（设计文档
 * §3.7 的降级原则）—— 按了没反应比一句中性说明更糟。
 *
 * @param tab - 预选页签 id；省略 = `All`。
 * @returns 平台约定的解析结果。
 */
function searchCommand(tab?: string): { status: 'handled'; run: () => void } {
  return {
    status: 'handled',
    run: () => {
      openSearch(tab)
    },
  }
}

/**
 * 挂载客户端半身。
 *
 * @param ctx - 客户端根上下文。
 */
export async function apply(ctx: Context): Promise<void> {
  /*
   * ⓪ 搜索数据源的注册表 —— 挂在**根上下文**上（不是 scoped）：
   *    兄弟插件（将来的 endpoints / actions）用 `ctx.inject(['devtoolsSearch'])`
   *    等它出现，然后往同一份注册表里加页签；没装的文件插件的组合里，它们只是
   *    永远收不到回调，其余功能照常。
   */
  ctx.effect(() => ctx.provide('devtoolsSearch', searchRegistry), 'dsh-devtools-files: search registry')

  /*
   * ⓪a Language Platform v2 的编辑器动作（格式化 / 代码动作）走宿主 HTTP 路由
   *     `/devtools-languages/*`。这里只安装同源 fetch 桥；宿主没装 v2 端点或
   *     provider 缺席时请求安静失败，编辑器行为与之前完全一致。
   */
  ctx.effect(
    () => installV2FeatureBridge(createHttpLanguageFeatureBridge()),
    'dsh-devtools-files: v2 language feature bridge',
  )
  // v2 编辑器能力目录（provider features / languages / status）在启动时拉一次；
  // 端点缺席 / 请求失败时能力全 false，编辑器安静降级（语法高亮不受影响）。
  void refreshEditorLanguages()

  /*
   * ⓪b Language Platform v2 的编辑器语言注册表（可选）：装了 dsh-ide-languages 时
   *    把 `ctx.get('devtoolsEditorLanguages')` 注入文件编辑器桥；平台包缺席时
   *    inject 回调不执行，编辑器回退 legacy 静态语法表。平台卸载即清空。
  */
  ctx.inject(['devtoolsEditorLanguages'], (withLanguages) => {
    const scope = withLanguages as unknown as {
      devtoolsEditorLanguages?: EditorLanguageRegistryLike
      get?: (name: string) => unknown
    }
    const registry =
      scope.devtoolsEditorLanguages ??
      (typeof scope.get === 'function'
        ? (scope.get('devtoolsEditorLanguages') as EditorLanguageRegistryLike | undefined)
        : undefined)
    if (registry === undefined) return
    withLanguages.effect(() => {
      setEditorLanguageRegistry(registry)
      // 语言插件注册可能晚于首轮启动：注册表到位后再对齐一次 provider 能力。
      void refreshEditorLanguages()
      return () => {
        // 只清掉自己接入的那一份；服务快速替换时不让旧清理误清新注册表。
        if (getEditorLanguageRegistry() === registry) setEditorLanguageRegistry(undefined)
      }
    }, 'dsh-devtools-files: v2 editor language registry')
  })

  // ① 挂 Remote 命名空间。
  await ctx.remote.$mount(TYPERT_REMOTE)

  // ② 命名空间服务出现后再进作用域。
  const ui = ctx.inject(
    ['remote.devtoolsFiles', 'slots', 'sidebarRight', 'locale'],
    (scoped) => {
      // ③ 文案字典。语言由 DSH 统一管，插件不做语言设置项。
      installLocale(scoped.locale)
      scoped.effect(
        () => scoped.locale.register(LOCALE_NS, { zh: localeZh, en: localeEn }),
        'dsh-devtools-files: dictionaries',
      )
      // 宿主内置的另外六种语言（DSH 0.2.2 起：zh/en/ja/es/fr/de/ru/pt）——
      // 语言定义由宿主负责，插件只需按语言补自己的命名空间字典。
      // 两参数形式只收 zh/en；这里用 `register(ns, locale, dict)` 单语言形式，
      // 每种语言一个 effect，卸载时各自释放。顺序见 `EXTRA_LOCALES`。
      for (const [language, dictionary] of EXTRA_LOCALES) {
        scoped.effect(
          () => scoped.locale.register(LOCALE_NS, language, dictionary),
          `dsh-devtools-files: dictionaries (${language})`,
        )
      }

      // ④ 抓住远程调用面。⚠️ 每个箭头必须**原样转发参数个数** ——
      //    客户端按 descriptor 的 `parameters` 装配实参，host 侧会校验个数与名字。
      const files = scoped.remote.devtoolsFiles
      installFilesClient({
        effectiveConfig: () => files.effectiveConfig(),
        workspaceRoot: (sessionId) => files.workspaceRoot(sessionId),
        writeText: (sessionId, path, content, expectedVersion) =>
          files.writeText(sessionId, path, content, expectedVersion),
        createEntry: (sessionId, path, kind) => files.createEntry(sessionId, path, kind),
        renameEntry: (sessionId, from, to) => files.renameEntry(sessionId, from, to),
        removeEntries: (sessionId, paths) => files.removeEntries(sessionId, paths),
        listHistory: (sessionId, path) => files.listHistory(sessionId, path),
        readHistory: (sessionId, path, historyId) =>
          files.readHistory(sessionId, path, historyId),
        restoreHistory: (sessionId, path, historyId) =>
          files.restoreHistory(sessionId, path, historyId),
        inlineAssistStatus: () => files.inlineAssistStatus(),
        inlineAssist: (sessionId, path, request, signal) =>
          files.inlineAssist(sessionId, path, request, signal),
      })

      // ⑤ 读取面（别人的服务）。
      //
      // ★★ 两处都踩过坑，写清楚免得再犯：
      //
      // 1. **服务键是 `remote.workspaceFiles`，不是 `workspaceFiles`。**
      //    宿主那半边是靠 `ctx.remote.$mount()` 把命名空间挂成 `remote.*` 的
      //    （平台自己的 `dsh-client-ui-sidebar-files` 也是 inject
      //    `"remote.workspaceFiles"`）。读错名字只会永远拿到 `undefined`，
      //    然后界面上一句「读面不可用」—— 看着像对方没加载，其实是名字写错。
      //
      // 2. **必须用动态 inject 等它出现**，不能 `get` 一次。`dsh-api-workspace-files`
      //    的客户端半和我们同批加载，谁先跑完没有保证；一次性读在它还没就位时
      //    拿到 `undefined`，那就是**永远**拿不到 —— 文件树会一直显示
      //    「读面不可用」。
      //
      // 用动态 inject 还有个好处：对方真的没加载（用户关掉了那一行）时，
      // 回调不会跑，`api.ts` 里那句 `no-read-service` 照样给得出准确的原因。
      scoped.inject(['remote.workspaceFiles'], (withFiles) => {
        const face = (withFiles as unknown as { remote?: { workspaceFiles?: WorkspaceFilesFace } }).remote
          ?.workspaceFiles
        if (face === undefined) return
        withFiles.effect(() => {
          installWorkspaceFiles(face)
          return () => {
            uninstallWorkspaceFiles()
          }
        }, 'dsh-devtools-files: workspace read face')
      })

      // ⑤a-2 工作台的**后台任务面**（可选）：拖拽上传 / 右键下载报成一条任务，
      //     底部状态条与任务中心就能看见进度与失败原因（`src/client/background.ts`）。
      //
      // ★ 和 ⑤a（读面）同一个套路：动态 inject 等 `devtoolsWorkbench` 出现，
      //   跨 bundle 只认运行时形状（不 import 工作台的任何模块）。没装工作台时
      //   回调不执行 → 报送面是 undefined → 上传下载照常，只是没有任务条。
      scoped.inject(['devtoolsWorkbench'], (withWorkbench) => {
        const tasks = (
          withWorkbench as unknown as { devtoolsWorkbench?: { tasks?: BackgroundTaskFace } }
        ).devtoolsWorkbench?.tasks
        withWorkbench.effect(() => {
          installBackgroundTasks(tasks)
          return () => installBackgroundTasks(undefined)
        }, 'dsh-devtools-files: background tasks')
      })

      // ⑤a-3 底部工作台的**问题窗**（可选）：Problems 从右栏「开发」面板搬到
      //     底部控制台（用户要求，对齐 IDEA 的 Problems 工具窗；`＋` 菜单里打开）。
      //     面板本身不搬家，只换挂载点 —— 读的还是同一份会话级诊断 store。
      //
      // ★ 与 ⑤a-2 同一个套路：动态 inject 等 `devtoolsWorkbench` 出现，跨 bundle
      //   只认运行时形状（不 import 工作台的任何模块）。没装工作台时回调不执行，
      //   问题窗自然消失；编辑器内联标注照常消费同一份诊断，不受影响。
      scoped.inject(['devtoolsWorkbench'], (withWorkbench) => {
        const workbench = (
          withWorkbench as unknown as { devtoolsWorkbench?: WorkbenchPaneFace }
        ).devtoolsWorkbench
        if (workbench === undefined || typeof workbench.registerPane !== 'function') return
        withWorkbench.effect(
          () =>
            workbench.registerPane({
              id: PROBLEMS_PANE_ID,
              title: () => t('tab.problems'),
              icon: IconProblems,
              // 底部页签用工作台自己的顺序空间：96 排在运行 / 调试 / 构建 / 服务（91–95）之后。
              order: 96,
              Component: ProblemsPanel,
            }),
          'dsh-devtools-files: problems pane',
        )
      })

      // ⑤b runs 插件的调试服务（可选）：行号上的断点圆点 / 暂停行 / hover 求值，
      //     外加"停在断点就打开源码"（IDEA 行为，见 editor/debug-jump.ts）。
      scoped.inject(['devtoolsDebug'], (withDebug) => {
        const api = (withDebug as unknown as { devtoolsDebug?: EditorDebugApi }).devtoolsDebug
        if (api === undefined) return
        withDebug.effect(() => {
          setEditorDebugApi(api)
          const stopJump = installDebugJump(api)
          return () => {
            stopJump()
            setEditorDebugApi(undefined)
          }
        }, 'dsh-devtools-files: debug editor api')
      })

      // ⑤c runs 插件的**运行**服务（可选）：编辑器左侧的 ▶（v3 的主入口）。
      //     没装 runs 时服务拿不到，gutter 就不出现，编辑器完全不受影响。
      scoped.inject(['devtoolsRun'], (withRun) => {
        const api = (withRun as unknown as { devtoolsRun?: EditorRunApi }).devtoolsRun
        if (api === undefined) return
        withRun.effect(() => {
          setEditorRunApi(api)
          return () => setEditorRunApi(undefined)
        }, 'dsh-devtools-files: run gutter api')
      })

      // ⑤d runs 插件的**测试**服务（可选）：编辑器行号旁的测试 ▶。
      //     与运行 gutter 独立；没装 runs 时服务拿不到，编辑器不画测试按钮。
      scoped.inject(['devtoolsTest'], (withTest) => {
        const api = (withTest as unknown as { devtoolsTest?: EditorTestApi }).devtoolsTest
        if (api === undefined) return
        withTest.effect(() => {
          setEditorTestApi(api)
          return () => setEditorTestApi(undefined)
        }, 'dsh-devtools-files: test gutter api')
      })

      // ⑤e lang-java 的 **Maven 工具窗**（可选，票 13）：jar / JDK 源码页签里的
      //     「下载源码」直接复用它的 `dependency:sources`，不重复实现一套 Maven 定位。
      //
      // ★ 用动态 inject 等 `remote.devtoolsMaven` 这个 Remote 命名空间出现，不 import
      //   lang-java 的任何模块（跨 bundle 硬约束）。没装 / 用户关掉 Maven 页时回调
      //   不执行 → 下载面是 undefined → 页签给可读提示（按钮不会"点了没反应"）。
      scoped.inject(['remote.devtoolsMaven'], (withMaven) => {
        const namespace = (withMaven as unknown as { remote?: { devtoolsMaven?: MavenRunFace } }).remote
          ?.devtoolsMaven
        if (namespace === undefined) return
        withMaven.effect(() => {
          setSourcesDownloader({ maven: namespace })
          return () => setSourcesDownloader(undefined)
        }, 'dsh-devtools-files: maven sources downloader')
      })

      // ⑥ 树上的 git 状态色（别人的服务，可选）。
      //
      // ★★ 必须用 `ctx.get()`，**不能**写 `scoped.remote.git`。
      //
      // `scoped` 是 cordis 的上下文代理，读一个没写进 inject 列表的服务键会
      // 直接抛 `cannot get property "git" without inject`（cordis 的
      // `ReflectService.handler`）。而这里是在 **inject 回调里**抛的 ——
      // 回调被整个中断，**后面 ⑦～⑬ 全部不执行**：样式不注入、右栏「文件」
      // 页签类型不注册、页签正文不注册、内容区页签能力不注册……界面上表现为
      // 「这个插件根本没生效」，而且**一点错误信息都没有**（cordis 把回调里的
      // 异常收走了，浏览器的 error / unhandledrejection 都收不到）。
      //
      // 用 `ctx.get()` 则是"可选读"：没有 git 插件时返回 `undefined`，
      // 文件树不给文件名染状态色，其余功能照常。
      //
      // 也不能把 `remote.git` 写进 inject 列表：git 插件没装的话我们就永远
      // 等不到它，整个插件不加载 —— 比"没有状态色"糟得多。
      //
      // 传**探测函数**而不是当时的值：git 的客户端半可能比我们晚到
      // （见 `git-status.ts` 的 `GitFaceSource`）。
      installGitStatus(() => ctx.get('remote.git') as GitStatusFace | undefined)

      // ⑥.5 Office（Word / Excel / PowerPoint）预览：**转换借平台，画在内容区**。
      //
      // 为什么不是把文件甩给右栏：用户实拍否掉了两件事 ——
      //   "为什么是在侧边栏打开，不是中间吗"、"侧边栏打开，为什么要开一个分页"。
      // 平台那套只注册成右栏页签，想在中间显示就只能自己画；转换仍然走平台的
      // `remote.officeToPdf`（见 `view/platform.ts` 的长注释）。
      //
      // ★ 两个入口都用 `get()` 可选读取：`remote.officeToPdf` 属于平台的转换提供方，
      //   没装时不该让整个 apply 失败（inject 少一个服务 = 回调完全不执行）。
      scoped.effect(() => {
        installOfficePreview({
          lookup: scoped as unknown as ServiceLookup,
          sidebar: scoped.sidebarRight as unknown as SidebarOpener,
        })
        return () => {
          uninstallOfficePreview()
        }
      }, 'dsh-devtools-files: office preview')

      // ⑥.6 文件打开的共享路由 + 「跳到某一行」导航能力。
      //
      // ★ 右键「在 IDE 打开」与 Follow Agent 都走 `openWorkspaceFile`：选路
      //   （空白会话长出内容区 / 右栏全屏走资源页）与 dirty 保护都在里面。
      //   `openAt` / `openLink` 的既有语义保持不变（不改变 DSH 链接的默认点击），
      //   只新增可选的 `openResolved` 让兄弟插件也能走可见落点。
      const sidebarFace = scoped.sidebarRight as unknown as {
        isFullscreen?: () => boolean
        openResource?: (address: string) => void
      }
      const openRoutePorts: OpenRoutePorts = {
        cachedRootOf: cachedWorkspaceRoot,
        rootOf: (sessionId, signal) => workspaceRootOf(sessionId, signal),
        probeStrip,
        readContentPhase: probeContentPhase,
        isStripAvailable: () => fileTabsState().stripAvailable,
        isSidebarFullscreen: () => {
          try {
            return sidebarFace.isFullscreen?.() === true
          } catch {
            return false
          }
        },
        ensureEditorArea,
        isPathDirty,
        findOpenTab,
        activateOpenTab,
        requestReveal,
        openContent: (input, mode) => {
          openFile(input, mode)
        },
        ...(sidebarFace.openResource === undefined
          ? {}
          : {
              openResource: (address: string) => {
                try {
                  sidebarFace.openResource?.(address)
                } catch {
                  // 资源导航不可用不能让打开动作抛到调用方。
                }
              },
            }),
      }
      const openFileInIde = (request: OpenFileRequest) => openWorkspaceFile(request, openRoutePorts)

      // 兄弟插件拿不到本包的模块，只能走根上下文的服务键；openAt 内部会
      // 打开文件并把行号放进一次性 pending 槽，编辑器挂载时消费。
      scoped.effect(() => {
        const api: FilesNavApi = {
          openAt,
          openLink,
          openResolved: async (sessionId, candidate, options) => {
            const outcome = await openFileInIde({
              sessionId,
              path: candidate,
              ...(options?.base === undefined ? {} : { base: options.base }),
              ...(options?.line === undefined ? {} : { line: options.line }),
              mode: options?.mode ?? 'pin',
            })
            return outcome.ok
          },
        }
        const dispose = (ctx as unknown as { provide?: (key: string, value: unknown) => () => void }).provide?.(
          'devtoolsFilesNav',
          api,
        )
        return () => {
          dispose?.()
        }
      }, 'dsh-devtools-files: source navigation')

      // ⑥.7 G1a：`file` target 右键「在 IDE 编辑器中打开」。
      //
      // ★ 用动态 inject 等 contextMenus 出现：它是平台可选服务，写进静态 inject
      //   会让整个文件插件在缺它的环境里一直 pending。远端主机 / 工作区外由
      //   resolve 返回 []（不提供动作），不给点了必然失败的假入口。
      let notifyFollow: ((message: string) => void) | undefined
      scoped.inject(['contextMenus'], (withMenu) => {
        const menus = (withMenu as unknown as { contextMenus?: ContextMenusLike }).contextMenus
        if (menus === undefined) return
        withMenu.effect(() => {
          const notify = (message: string): void => {
            try {
              menus.notify(message, false)
            } catch {
              // 通知失败不影响打开 / 跟随。
            }
          }
          notifyFollow = notify
          return () => {
            if (notifyFollow === notify) notifyFollow = undefined
          }
        }, 'dsh-devtools-files: follow notices')
        withMenu.effect(
          () =>
            registerOpenInIde(menus, {
              cachedRootOf: cachedWorkspaceRoot,
              rootOf: (sessionId, signal) => workspaceRootOf(sessionId, signal),
              open: openFileInIde,
            }),
          'dsh-devtools-files: open in IDE menu',
        )
      })
      scoped.slots.inject('contextMenu.icon', () =>
        scoped.slots.register({ name: 'contextMenu.icon', key: OPEN_IN_IDE_ICON_KEY }, OpenInIdeMenuIcon),
      )

      // ⑥.8 G1b：Follow Agent 控制器 + 会话标题栏开关。
      //
      // 控制器自己订阅 `sidebarRight.mounted`（当前查看会话），并用动态 inject
      // 等 `ctx.sessions`；开关默认关，状态在 follow/follow.ts 里持久化。
      // 页签注册不依赖编辑器页签是否存在，空白会话也能按。
      let follow: FollowController | undefined
      scoped.effect(() => {
        const mounted = scoped.sidebarRight.mounted as unknown as
          | ObservableLike<string | undefined>
          | undefined
        const controller = createFollowController({
          open: openFileInIde,
          notify: (message) => {
            notifyFollow?.(message)
          },
          ...(mounted === undefined ? {} : { mounted }),
        })
        follow = controller
        installFollowController(controller)
        return () => {
          follow = undefined
          installFollowController(undefined)
          controller.dispose()
        }
      }, 'dsh-devtools-files: follow agent')
      scoped.inject(['sessions'], (withSessions) => {
        const sessions = (withSessions as unknown as { sessions?: SessionsLike }).sessions
        if (sessions === undefined) return
        withSessions.effect(() => {
          follow?.setSessions(sessions)
          return () => {
            follow?.setSessions(undefined)
          }
        }, 'dsh-devtools-files: follow sessions')
      })
      scoped.effect(() => {
        const on = (ctx as unknown as { on?: (name: string, listener: () => void) => () => void }).on
        if (typeof on !== 'function') return () => undefined
        const off = on.call(ctx, 'connection/reset', () => {
          follow?.resetConnection()
        })
        return () => {
          try {
            off?.()
          } catch {
            // 忽略卸载竞态。
          }
        }
      }, 'dsh-devtools-files: follow connection reset')
      scoped.slots.inject('conversation.session.header.utilities', () =>
        scoped.slots.register(
          { name: 'conversation.session.header.utilities', id: 'devtools-files.follow', order: 60 },
          FollowToggle,
        ),
      )

      // ⑦ 样式：一段字符串，按 id 幂等注入。
      scoped.effect(() => installStyles(), 'dsh-devtools-files: styles')
      // 有未保存改动时拦住关页面 / 刷新。
      scoped.effect(() => installDirtyGuard(), 'dsh-devtools-files: dirty guard')
      // 全局 `Ctrl/Cmd+S`：保存当前可见的文件，并吃掉浏览器"网页另存为"。
      // ★ 必须是**捕获阶段**的 window 监听（见 `view/save-shortcut.ts`）：晚一步
      //   就会被 CodeMirror 的 keymap 先吃掉，同一次按键会写两次盘。
      scoped.effect(() => installSaveShortcut(), 'dsh-devtools-files: save shortcut')

      // ⑧ 预览标签的斜体标记（MutationObserver，事件驱动，不用时不挂）。
      scoped.effect(() => installTabMarker(), 'dsh-devtools-files: preview tab marker')

      // ⑨ 开发面板里的「文件」页 —— 本包在右栏的唯一入口。
      //
      // ★ 右栏页签类型已经**不是本包的**：`dsh-ide-workbench` 的「开发」面板壳
      //   以 `priority: 'extension'` 接管平台内置的 `files` kind（换 kind 会让平台的
      //   「工作区文件」页签复活、老会话的 files 页签变孤儿）。所以这里只剩一件事：
      //   把文件树作为一页注册进壳的会话级子槽。
      //
      // ★ 壳没装时 `slots.inject` 静默不执行（槽没被声明）—— 那是设计：文件包仍然
      //   能独立加载，编辑器 / IDE 配置的两页 / 快捷键照常工作，只是右栏没有树。
      scoped.slots.inject(PANEL_PANE_SLOT, () =>
        scoped.slots.register(
          {
            name: PANEL_PANE_SLOT,
            id: PANEL_PANE_ID,
            order: PANEL_PANE_ORDER,
            // 页名由贡献方声明（面板图标列的 aria-label / tooltip 用它），跟随语言。
            label: () => t('tab.files'),
          },
          FilesPane,
        ),
      )

      // ⑪ 会话来源：**屏幕上正在显示的会话**，和右栏那个面板的挂载/卸载无关。
      //
      // ★★ 右栏的「文件」页签会在用户切到别的页签（Git / 启动管理…）时被平台
      //    把正文卸载掉。编辑器组的状态挂在 store 里，**不能**跟着面板走：
      //    - 面板卸载时清注册 → 内容区的「文件」组页签被注销 → 平台把内容区
      //      落回第一个视图（对话）—— 用户说"我没关编辑器，它自己跳走了"；
      //    - 面板本身只是一个入口，关掉入口不等于关掉编辑器（VSCode 同理）。
      //    所以会话切换只由 `sidebarRight.mounted` 驱动，任何一次切换都会
      //    重新投影页签集（其它会话没有文件时自动摘掉「文件」页签）。
      scoped.effect(() => {
        const mounted = scoped.sidebarRight.mounted
        // 老版本平台可能没有这个可观察量：没有就退回"面板挂载时设置"那条路
        // （FilesPanel 的 mount effect），不影响正常使用。
        if (mounted === undefined) return () => undefined
        const sync = (): void => {
          const next = mounted.getSnapshot()
          // `undefined`（切会话的中间帧 / 右栏收起）不当作"没有文件"：
          // 保持上一次的投影，避免编辑器页签自己消失。
          if (next !== undefined) setActiveSession(next)
        }
        sync()
        return mounted.subscribe(sync)
      }, 'dsh-devtools-files: active session')

      // ⑫ 内容区的**文件编辑器组**。
      //
      // 只交出"能力"（注册函数 + 组组件），不注册任何页签：VSCode 里没点文件时
      // 内容区不该有编辑器页签。真正的注册由 `openFile()` 触发（用户点树上的文件时），
      // 组里一个文件都没有时 store 会把 `编辑器` 页签摘掉。
      scoped.slots.inject('conversation.view', () => {
        provideGroupView({ label: t('view.files'), component: makeFileGroupView() })
        mountFileTabs((options, component) =>
          scoped.slots.register(
            {
              name: 'conversation.view',
              id: options.id,
              order: options.order,
              label: options.label,
            },
            component,
          ),
        )
        return () => {
          unmountFileTabs()
        }
      })

      // ⑫-b 空白会话的**内容区长出能力**。
      //
      // 平台的 `DefaultConversationViews` 在空白会话直接 `return null`，所以欢迎页
      // 阶段注册 `conversation.view` 没人画。这里给 Conversation 注册一个"文件区需要
      // 内容区"的 view target；用户在空白会话里第一次打开文件时，
      // `openFile()` 会激活它，shell 随即把 phase 从 `blank` 算成 `active` ——
      // 标题栏 / 页签条 / composer 出现，「编辑器」页签就有地方挂了。
      //
      // 为什么用动态 inject：`uiConversation` 是平台会话插件提供的服务，缺了它
      // 整个文件面板不该消失（只是没有"长出内容区"这条增强，空白会话退回右栏资源页）。
      scoped.inject(['uiConversation'], (withConversation) => {
        withConversation.effect(
          () =>
            installEditorArea({
              register: (definition) => withConversation.uiConversation.views.register(definition),
              binding: (sessionId) => {
                try {
                  // 本包一路用裸 `string` 传会话 id（槽 props 就是 string），平台的
                  // `SessionId` 是 branded 类型，边界上收窄一次。
                  return withConversation.uiConversation.binding(sessionId as Parameters<
                    typeof withConversation.uiConversation.binding
                  >[0])
                } catch {
                  // 不在屏幕上的会话拿不到 binding；按"长不出来"处理。
                  return undefined
                }
              },
            }),
          'dsh-devtools-files: grow blank conversation area',
        )
      })

      // ⑬ 「IDE 配置 → 编辑器域」里的「文件」节面板（票 10）：生效配置页原样搬过来。
      //
      //    旧「开发工具」里的页签已撤掉：同一项两处可改最容易
      //    出不一致。槽 `ide.config.panel` 由「IDE 配置」页在 `main` 注册时声明；
      //    页面按**节 id** 取面板，所以这里的 id 必须与 `FILES_IDE_CONFIG_GROUP_ID`
      //    相同。不 import 外壳的组件，也不读设置弹层的 context。
      scoped.slots.inject(IDE_CONFIG_PANEL_SLOT, () =>
        scoped.slots.register(
          {
            name: IDE_CONFIG_PANEL_SLOT,
            id: FILES_IDE_CONFIG_GROUP_ID,
            order: FILES_IDE_CONFIG_ORDER,
            label: () => t('tab.settings'),
          },
          SettingsSection,
        ),
      )

      // ⑬-b 「键盘映射」节面板（票 10；票 03 的页面、04 的录制/屏蔽/恢复、05 的
      //    平台写回都在这一页）。
      //
      //   页面展示 01 的命令表 + IDEA 模板 + 用户 patch 解析出的**当前生效行**；
      //   平台快捷键服务只读用来：① `describeBinding()` 推导「冲突 / 浏览器保留」，
      //   ② 读出 devtools 应用命令目录并由 `edit()` 写回。**本插件不注册任何平台
      //   默认键**（应用命令的注册在 ⑮，是既有行为）。
      //
      //   服务可能在用户第一次点开这一页之前/之后就绪，所以注册的是可订阅的
      //   `KeymapSettingsHost`（服务由 ⑮ 的 `setPlatformShortcutsFace` 装进持有者），
      //   服务一到页面会自动重渲染；缺席时降级仍渲染，不白屏。
      scoped.slots.inject(IDE_CONFIG_PANEL_SLOT, () =>
        scoped.slots.register(
          {
            name: IDE_CONFIG_PANEL_SLOT,
            id: KEYMAP_IDE_CONFIG_GROUP_ID,
            order: KEYMAP_IDE_CONFIG_ORDER,
            label: () => t('keymap.tab'),
          },
          KeymapSettingsHost,
        ),
      )

      /*
       * 两个节声明（票 10）：同属「编辑器」域。
       *
       * ★ 用**动态** `inject(['ideConfig'])`：登记面由外壳包 `dsh-ide-config` 挂在
       *   根上下文上。外壳不在的组合里这段不执行 —— 那是设计：文件面板、编辑器与
       *   两页的其余界面照常，不能因为少一个外壳就整块回调中断。
       * ★ `register()` 的注销闭包交给 `effect`：外壳卸载 / 本包卸载时组一起撤掉，
       *   否则页面会留下点不动的空组。
       */
      scoped.inject(['ideConfig'], (configScope) => {
        configScope.effect(
          () => installFilesIdeConfig(configScope.ideConfig),
          'dsh-devtools-files: ide config groups',
        )
      })

      // ⑭ 「在应用中打开」的能力面（可选）。
      //
      // DSH 0.3 起桌面能力挂在 `remote.desktopFiles`：`canOpen()` / `open()`。
      // 两代命名空间都用**动态 inject**（写进静态 inject 的话，只要那个包没加载，
      // 整个回调都不执行 —— 文件面板会整个消失）。`hostDesktopFaceOf()` 只挑
      // 真有对应方法的那个：0.3 的 `remote.session` 还在但没有旧方法，原样传进去
      // 会在 FilesPane 挂载时抛 `canOpenWorkspacePath is not a function`，把
      // 「文件」图标从 IDE 面板的图标列里掀掉。
      scoped.inject(['remote.desktopFiles'], (withDesktopFiles) => {
        const desktopFiles = (withDesktopFiles as unknown as { remote?: { desktopFiles?: unknown } }).remote
          ?.desktopFiles
        const face = hostDesktopFaceOf({ desktopFiles })
        if (face === undefined) return
        withDesktopFiles.effect(
          () => installHostDesktop(face),
          'dsh-devtools-files: host desktop (desktopFiles)',
        )
      })

      // DSH 0.2.x 的旧位置：只在两个旧方法还在时安装（0.3 的 session 缺方法，
      // hostDesktopFaceOf 返回 undefined，本分支不装能力面，也不影响其它功能）。
      scoped.inject(['remote.session'], (withSession) => {
        const session = (withSession as unknown as { remote?: { session?: unknown } }).remote?.session
        const face = hostDesktopFaceOf({ session })
        if (face === undefined) return
        withSession.effect(
          () => installHostDesktop(face),
          'dsh-devtools-files: host desktop (session)',
        )
      })

      // ⑮ 全局键盘命令（IDEA 习惯）。
      //
      // ★ 默认键位是**和平台共享**的命名空间：`shortcuts.register()` 会对
      //   「desktop/web × macos/windows/linux」六档逐一做冲突校验，撞上就抛
      //   `Conflicting shortcut defaults` —— 而且抛在**后注册**的那一方。本插件比
      //   `ui-workspace` 先加载，所以抢键的代价不是"我们没有快捷键"，而是**平台
      //   整个工作区插件起不来**：`uiWorkspace` 服务缺席 → 二十多个插件全部
      //   pending → 界面上只剩一张 "Failed to load plugins"。2026-11 就是这么坏的
      //   （快速打开占了 `session.new` 的 Mod+N，"在文件中查找"占了 Web 下
      //   `session.fork` 的 Mod+Shift+F）。
      //
      //   平台已经占掉的（0.2.2）：desktop 的 Mod+B/P/W/R/T/N/K/O、Mod+Alt+B/G/F/O、
      //   Mod+Shift+A、Mod+Comma、Mod+Slash、Ctrl+Backquote、Mod+Backslash、
      //   Mod+Alt+Enter；web 的 Mod+Alt+N/K/O/B/P/T/W/R/G/A/Comma、
      //   Mod+Shift+B/F、Mod+Slash。所以这里用 Mod+Shift+N（IDEA 的"按文件名跳转"
      //   本来就是 Shift+Ctrl+N）和 Mod+Shift+F（desktop）/ Mod+Alt+F（web）。
      //   回归断言见 `test/client/bundle.test.mjs` 的「默认键位不许抢平台的」。
      //
      //   五档全部直接声明，不再挂 document 级 keydown 兜底：Web 的键位白名单收
      //   Mod+Shift+字母 / Mod+Alt+字母，这两个组合都合法；兜底那层反而会**抢在**
      //   平台分派之前把 `session.fork` 的 Mod+Shift+F 吃掉。
      scoped.inject(['shortcuts'], (withShortcuts) => {
        withShortcuts.effect(() => {
          const shortcuts = (withShortcuts as unknown as { shortcuts?: Shortcuts }).shortcuts
          if (shortcuts === undefined) return () => undefined
          // 键盘映射设置页要读平台目录 / 写回：把服务装进可订阅持有者（晚到也能刷新）。
          setPlatformShortcutsFace(shortcuts as unknown as PlatformShortcutsBridge)
          const disposers: (() => void)[] = []
          const register = (command: ShortcutCommand): void => {
            try {
              disposers.push(shortcuts.register(command))
            } catch (cause) {
              // 键位冲突（平台改了默认值 / 用户改过配置）不该让整个插件起不来。
              console.warn('[dsh-ide-files] 快捷键注册失败', cause)
            }
          }
          register({
            id: 'devtools-files.quickOpen' as ShortcutCommand['id'],
            // 标签改「转到文件」：它现在打开的是搜索窗的 Files 页签，不是另一个面板。
            label: () => t('search.command.gotoFile'),
            aliases: ['go to file', '快速打开', 'quick open'],
            defaults: {
              'desktop:windows': { code: 'KeyN', modifiers: ['primary', 'shift'] },
              'desktop:macos': { code: 'KeyN', modifiers: ['primary', 'shift'] },
              'desktop:linux': { code: 'KeyN', modifiers: ['primary', 'shift'] },
              'web:windows': { code: 'KeyN', modifiers: ['primary', 'shift'] },
              'web:macos': { code: 'KeyN', modifiers: ['primary', 'shift'] },
            },
            regions: ['page', 'editable'],
            modals: [],
            resolve: () => searchCommand('files'),
          })
          register({
            id: 'devtools-files.findInFiles' as ShortcutCommand['id'],
            label: () => t('search.tab.text'),
            aliases: ['find in files', '在文件中查找'],
            defaults: {
              'desktop:windows': { code: 'KeyF', modifiers: ['primary', 'shift'] },
              'desktop:macos': { code: 'KeyF', modifiers: ['primary', 'shift'] },
              'desktop:linux': { code: 'KeyF', modifiers: ['primary', 'shift'] },
              'web:windows': { code: 'KeyF', modifiers: ['primary', 'alt'] },
              'web:macos': { code: 'KeyF', modifiers: ['primary', 'alt'] },
            },
            regions: ['page', 'editable'],
            modals: [],
            resolve: () => searchCommand('text'),
          })
          /*
           * 搜索窗的**备用入口**：默认无键，只出现在快捷键设置里（用户想绑就绑）。
           * 主入口是双击 Shift（插件级监听，平台键位表表达不了"双击"）。
           *
           * ★ defaults 故意留空：不新增任何平台默认键 —— 抢键的代价是整个
           *   ui-workspace 起不来（见本段头的长注释）。
           */
          register({
            id: 'devtools-search.open' as ShortcutCommand['id'],
            label: () => t('search.command.open'),
            aliases: ['search everywhere', 'search all', '全局搜索', '搜索全部'],
            defaults: {},
            regions: ['page', 'editable'],
            modals: [],
            resolve: () => searchCommand(SEARCH_ALL_TAB),
          })
          /*
           * 全局搜索键：默认 `Cmd/Ctrl+N`，**任何焦点**都能开搜索（Electron 主入口）。
           *
           * 与平台的分工：
           * - 用户把 `devtools-search.open` 绑了键 → 让平台分发（`global-key` 自动退让）；
           * - 默认键被别的平台命令占着 → 不抢（桌面档位由下面的一次性让位解决）。
           *
           * 见 `search/global-key.ts` 的文件头。
           */
          const searchKeyFace = shortcuts as unknown as SearchKeyFace & TakeoverFace
          disposers.push(
            installGlobalSearchKey({
              face: () => searchKeyFace,
              open: () => openSearch(SEARCH_GLOBAL_TAB),
            }),
          )
          /*
           * 桌面外壳：把「新建会话」从 `Cmd/Ctrl+N` 让开（改到 `Mod+Alt+N`，冲突则解绑）。
           * Web 档位 `session.new` 本来就不占这个键，这一步是空操作。
           *
           * ★ 平台首屏还在读配置时目录是空的 —— 这一瞬间判定"无需让位"会让桌面端
           *   留下「搜索 + 新建会话」双触发的窗口。所以等配置/目录就绪后再试；每次
           *   启动只试一次（成功写标记，失败留给下次启动，不在运行期空转）。
           */
          let yieldAttempted = false
          const attemptYield = (): void => {
            if (yieldAttempted) return
            // 平台面可能只实现了一部分（测试桩 / 老平台）：缺目录或配置就什么都不做。
            const status = searchKeyFace.config?.getSnapshot().status
            if (status === undefined || status === 'loading') return
            yieldAttempted = true
            void enforceSessionNewYield(searchKeyFace)
          }
          const offCatalog = searchKeyFace.catalog?.subscribe?.(attemptYield)
          if (offCatalog !== undefined) disposers.push(offCatalog)
          const offConfig = searchKeyFace.config?.subscribe?.(attemptYield)
          if (offConfig !== undefined) disposers.push(offConfig)
          attemptYield()
          return () => {
            setPlatformShortcutsFace(undefined)
            for (const dispose of disposers) dispose()
          }
        }, 'dsh-devtools-files: shortcuts')
      })

      // ⑯ 搜索窗：内置 Files 数据源 + 双击 Shift + 覆盖层。
      //
      // 三者拆开注册是因为各自的生命周期不同：
      // - 数据源跟着插件作用域（注销 → 页签自动消失）；
      // - 双击 Shift 是 window 监听（卸载时要摘掉，否则插件停用后还会打开窗口）；
      // - 覆盖层是 `shell.overlay` 上的一行注册（应用根上的列表槽）。
      //
      // ★ 覆盖层只订阅模块级注册表，不认识任何具体数据源 —— 新数据源 = 多一行
      //   `register()`，不改这里、不改组件（设计文档 §4.4）。
      scoped.effect(
        () => searchRegistry.register(createClassesContributor()),
        'dsh-devtools-files: search classes contributor',
      )
      scoped.effect(
        () => searchRegistry.register(createFilesContributor()),
        'dsh-devtools-files: search files contributor',
      )
      scoped.effect(
        () => searchRegistry.register(textContributor),
        'dsh-devtools-files: search text contributor',
      )
      scoped.effect(
        // 双击 Shift 打开 All；窗口已打开时不再触发（判定在 double-shift 内部）。
        () => installDoubleShift(() => openSearch(SEARCH_ALL_TAB)),
        'dsh-devtools-files: double shift search',
      )
      scoped.slots.inject('shell.overlay', () =>
        scoped.slots.register({ name: 'shell.overlay', id: 'devtools-files.search' }, SearchOverlay),
      )
    },
  )
  await ui
}
