/**
 * `dsh-ide-runs` — 客户端半（tsdown 产物 `client/client.js`）。
 *
 * 产物形状（DSH 模块加载器的懒工厂）由 tsdown.config.ts 的 banner/footer 包出来：
 *   window.__ModuleLoader__.load({ id: 'dsh-ide-runs', factory: (require) => { ... } })
 *
 * 运行时可用的裸模块只有平台种子表里的 9 个（react / react-dom / cordis /
 * dsh-client-store / dsh-client-ui-slots / dsh-client-ui-primitives /
 * dsh-client-ui-dockkit 等）。所以这里的 DSH 包导入**全部是 `import type`**，
 * 编译期被完全擦除，不会出现在 bundle 里。
 *
 * ## 拆包
 *
 * 拆包前这个文件（`dsh-ide` 的 `client/index.tsx`）一次注册了「开发工具」
 * 和「Git」两个页签。现在它只留启动管理那一半：关掉这个组件 = 这个 bundle
 * 整个不加载，「启动管理」页签消失，Git 那一半完全不受影响。
 *
 * ★ 页签标题从「开发工具」改成「启动管理」：拆包后它就是一个组件，名字该和
 *   插件页上的组件名一致。
 *
 * ## 注册的 UI
 *
 * | 槽 | key / id | 作用 |
 * |---|---|---|
 * | `devtools.panel.pane` | `run` | 开发面板里的「运行」页（配置/实例/控制台，票 05）；Maven 页由 lang-java 客户端半贡献（票 14） |
 * | `ide.config.panel` | `runs.jdtls` | 「IDE 配置」Java 域里 JDTLS 节的面板（票 05：启用/路径/堆/URL/SHA/安装/状态） |
 * | `ide.config.panel` | `runs.general` | 「IDE 配置」运行域里「通用运行配置」节的面板（票 05：通用只读配置） |
 */
import type { ComponentType, ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
// 这几个只有类型副作用：它们用 `declare module '@deepseek-ai/cordis'` 把
// remote / slots / sidebarRight / layout 挂到 Context 上。
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
// 「IDE 配置」的组登记面（`ctx.ideConfig`）由 shared 声明；外面只 import 类型。
import type {} from '@zhangzhian/dsh-ide-shared/ide-config'
import { installRunsClient, TYPERT_REMOTE } from './remote.js'
import { EXTRA_LOCALES, installLocale, NS as LOCALE_NS, en as localeEn, t, zh as localeZh } from './locale/index.js'
import { RunPane } from './run-pane.js'
import { ServicesPane } from './services-pane.js'
import { IconServices } from './services-icons.js'
import { setServicesView } from './services-store.js'
import { debugEditorApi } from './debug-editor-api.js'
import { editorTestApi } from './editor-test.js'
import { runEditorApi } from './run-editor-api.js'
import { runAnchorDetectors } from './run-anchor-detectors.js'
import { setOpenDebugPane } from './debug-action.js'
import { debugWindowOf } from './debug-window-target.js'
import { liveRunsOf } from './live-store.js'
import { launchConfigsOf } from './launch-store.js'
import { GeneralRunsSection, setSettingsContext } from './settings.js'
import {
  RUNS_IDE_CONFIG_GENERAL_ORDER,
  RUNS_IDE_CONFIG_GENERAL_SECTION_ID,
  installRunsIdeConfig,
} from './ide-config.js'
import { setOpenTerminal } from './terminal-action.js'
import { setOpenDevConsole } from './dev-action.js'
import { setOpenDevPanel } from './dev-panel-action.js'
import { setUserNotify } from './user-notify.js'
import { setOpenSource, setOpenSourceLink } from './nav-action.js'
import { setProjectConfigOpen } from './project-config-open.js'
import type { Shortcuts } from '@deepseek-ai/dsh-client-shortcuts/client'
import { installLaunchShortcuts } from './run-shortcuts.js'
import { installWorkbenchBridge } from './workbench-bridge.js'
import { installSessionRoutingDriver, windowActivityOf, type SessionSourceLike } from './run-routing.js'
import type { WindowShellProps } from './window-panes.js'
import { registerWindowPanes } from './window-panes.js'

/**
 * 工具窗图标只有组件形态（票 10 收口）：平台图标组件 `{ size, className }`。
 * 跨 bundle 拿不到工作台的类型，按结构声明。
 */
type WorkbenchPaneIcon = ComponentType<{ readonly size?: number | undefined; readonly className?: string | undefined }>

/**
 * 底部工作台的服务面（**结构化类型**）。
 *
 * 跨 bundle 拿不到对方的 `.d.ts`（每个包的 `./client` 导出指向打包产物），所以
 * 只声明我们真正用到的那几个成员。工作台没装时这个类型不会被碰到。
 */
interface WorkbenchPaneApi {
  /** 注册一个页签。 */
  registerPane(pane: {
    readonly id: string
    readonly title: () => string
    readonly icon: WorkbenchPaneIcon
    readonly order: number
    readonly Component: (props: { readonly sessionId: string }) => ReactNode
    /** 页签状态点（二轮票 03；旧工作台忽略）。 */
    readonly status?: ((sessionId: string) => 'running' | 'failed' | undefined) | undefined
  }): () => void
  /** 展开工作台并切到某个已注册页签（新版本工作台才有）。 */
  readonly openPane?: (paneId: string) => void
  /** 让当前会话的开发面板切到指定内页（新版本工作台才有；跨 bundle 服务方法）。 */
  readonly selectDevPanelPane?: ((sessionId: string, paneId: string) => void) | undefined
  /** 工作台自带的内置字形。 */
  readonly icons: {
    readonly run: ComponentType<{ readonly size?: number | undefined }>
    readonly terminal: ComponentType<{ readonly size?: number | undefined }>
    /** 调试窗页签字形（票 04 起；旧工作台没有）。 */
    readonly debug?: ComponentType<{ readonly size?: number | undefined }> | undefined
    /** 构建窗页签字形（票 04 起；旧工作台没有）。 */
    readonly build?: ComponentType<{ readonly size?: number | undefined }> | undefined
  }
  /*
   * 二轮票 03：底部工具窗面 —— 共用骨架 + 触发感知的开窗 + 槽位记忆 + 状态点。
   *
   * 全部**可选**：旧版工作台没有这些成员时，本包的运行/调试/构建三个 pane 整体
   * 不注册（见 `window-panes.tsx`），只剩「服务」窗 —— 和票 04 之前一致。
   * `openWindow` 区分用户动作 / 后台：前者开窗并激活，后者永远不抢焦点。
   */
  /** 共用窗口面板容器（票 04 起；pass3 票 01 起只剩容器语义）。 */
  readonly WindowShell?: ComponentType<WindowShellProps> | undefined
  /** 按触发原因打开并激活窗口（二轮票 03；旧工作台没有 → 用户动作退回 openPane）。 */
  readonly openWindow?:
    | ((
        sessionId: string | undefined,
        paneId: string,
        trigger: 'user' | 'background',
      ) => boolean)
    | undefined
  /** 通知页签条重算后台活动状态点（二轮票 03）。 */
  readonly notifyPaneStatus?: (() => void) | undefined
  /** 记住窗口最后选中的控制台槽位（会话内、不落盘；票 04 起）。 */
  readonly selectWindowSlot?:
    | ((sessionId: string, paneId: string, slotKey: string | undefined) => void)
    | undefined
  /** 读窗口最后选中的控制台槽位（票 04 起）。 */
  readonly windowSlot?: ((sessionId: string, paneId: string) => string | undefined) | undefined
  /*
   * 票 03 的工作台服务面：会话级开发上下文 + reveal（票 04 消费）。
   *
   * 全部按结构声明、**可选**：旧版工作台没有这些成员时 `installWorkbenchBridge`
   * 会整体拒装（见 `workbench-bridge.ts` 的能力检查），运行页退回模块级 store。
   */
  /** 读会话开发上下文的快照。 */
  readonly snapshot?: (sessionId: string) => {
    readonly runId?: string | undefined
    readonly runConfigId?: string | undefined
  }
  /** 订阅会话开发上下文变化。 */
  readonly subscribe?: (sessionId: string, listener: () => void) => () => void
  /** 选中运行配置。 */
  readonly selectRunConfig?: (sessionId: string, runConfigId: string | undefined) => unknown
  /** 选中运行实例。 */
  readonly selectRun?: (sessionId: string, runId: string | undefined) => unknown
  /** 清掉选中的运行实例。 */
  readonly clearRun?: (sessionId: string) => unknown
  /** 打开服务窗口并选中实例（`ok:false` 时降级，不抛）。 */
  readonly reveal?: (runId: string, sessionId?: string | undefined) => { readonly ok: boolean; readonly reason?: string | undefined }
}

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-runs'

/*
 * 票 06：控制台槽位的**组件与菜单条目**导出给 bundle 级测试（SSR 断言「控制台里
 * 没有 input / 没有过滤条」）。浏览器运行时本来就通过窗口组件加载同一份实现，
 * 这里只是多了 named export，不影响装配。
 */
export { ConsoleSlot } from './console/ConsoleSlot.js'
export { consoleMenuItems } from './console/menu-items.js'
/*
 * pass3 票 01：会话视图零件 + 页签模型导出给 bundle / SSR 测试（窗口里的页签集合、
 * 状态点、单视图不画视图页签条、旧槽位列表行缺席）。运行时装配走 `window-panes.tsx`
 * 的同一份实现，这里只是让测试能直接渲染。
 */
export { SessionView } from './session-view.js'
export {
  activeSessionKeyOf,
  isSessionViewId,
  sessionDotOf,
  sessionDotPriority,
  sessionIdentityOf,
  sessionTabsOf,
  sessionTabsOfSessions,
  windowSessionsOf,
  windowViewsOf,
} from './session-view-model.js'
/*
 * run-failure-and-diagnostics 票 01：启动尝试的测试注入点。
 *
 * SSR 没有点击 / 异步响应，要先注入一条 attempt（preparing / failed）才能断言
 * 页签与控制台正文；与 `setLiveRunsForTest` / `setLaunchConfigsForTest` 同一套路，
 * 只多 named export，运行时装配不受影响。
 */
export { setLaunchAttemptsForTest } from './launch-attempts.js'
/*
 * pass3 票 02：调试窗 / 运行窗 / 构建窗的**真实 SSR** 要先注入一帧 run 列表，否则
 * 窗口只有空态（看不到两个视图页签、工具条动作）。`setLiveRunsForTest` 本来就是
 * 给测试用的注入点（见 `live-store.ts` 的注释），这里按既有做法（ConsoleSlot /
 * SessionView）多一个 named export，运行时装配不受影响。
 */
export { setLiveRunsForTest } from './live-store.js'
/*
 * pass3 票 03：服务窗的真实 SSR 还需要两样测试注入：
 *
 * - 一帧运行配置（只有 `serviceMember: true` 的配置才会进服务窗，见
 *   `routing.ts` 的 `serviceMemberRuns`）；
 * - 一次「用户点选了哪个服务槽位 / 哪个视图页签」（SSR 没有点击与 effect，而
 *   票面要断言左树选中与会话页签选中是**同一个真相**）。
 *
 * 与 `setLiveRunsForTest` 同一套路，只多 named export，运行时装配不变。
 */
export { setLaunchConfigsForTest } from './launch-store.js'
export { setServicesSelectionForTest } from './services-store.js'
/**
 * 编辑器测试 gutter 的纯状态模块测试接缝（不改变运行时装配）。
 * 测试直接 import 编译后的 `editor-test.js` 也可以；保留 named export 方便
 * 根级 / bundle 级测试统一取。
 */
export {
  editorTestFileStateForTest,
  resetEditorTestsForTest,
  seedEditorTestsForTest,
  setEditorTestResultForTest,
} from './editor-test.js'
/*
 * 票 07：Java 页的跨包集成测试（仓库根 `test/java-domain-page.test.mjs`）要把真实
 * 的 `runs.jdtls` 注册进页面的登记簿。与上面几个测试注入点同一性质：只多一个
 * named export，运行时装配不变。
 */
export { installRunsIdeConfig } from './ide-config.js'

/**
 * apply() 之前必须就绪的客户端服务。
 *
 * ⚠️ `remote.runs` 不在这个列表里：它是一个独立的 cordis 服务键，由
 * apply() 里的 `$mount` 动态创建，写进静态 inject 会永远等不到（死锁）。
 * 正确做法是 $mount 之后用动态 `ctx.inject([...], cb)` 等它出现。
 */
export const inject = ['remote']

/*
 * 「IDE 配置」的组面板子槽 —— 本包自己的类型声明。
 *
 * ⚠️ 槽名是**字符串契约**：页面和子槽由外壳包 `@zhangzhian/dsh-ide-config` 拥有，
 *    但我们**不 import 它的运行时值** —— 组件包必须能在外壳缺席的组合里单独加载。
 *    而 `slots.inject` / `slots.register` 的键被约束成 `keyof SlotMap`，所以这里补
 *    一条声明；运行时不做这个校验，类型上不补就过不了 `tsc -p tsconfig.client.json`。
 */
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** 「IDE 配置」某一组下方的自定义面板（id = 组 id）。 */
    'ide.config.panel': { kind: 'list'; scope: 'root' }
    /**
     * 开发面板里的一页（会话级 list 子槽；本包贡献「运行」页，票 05）。
     *
     * ⚠️ 槽名是**跨 bundle 字符串契约**：槽由 `@zhangzhian/dsh-ide-workbench`
     * 的面板壳在运行时声明，本包不 import 它的运行时值；壳缺席时
     * `slots.inject` 静默不执行（旧「开发」页签照常工作）。
     */
    'devtools.panel.pane': {
      kind: 'list'
      scope: 'session'
      owner: {
        readonly useTabInfo?: import('@deepseek-ai/dsh-client-ui-sidebar-right/client').UseSidebarRightTabInfo | undefined
        readonly tabInfo?: import('@deepseek-ai/dsh-client-ui-sidebar-right/client').SidebarRightTabInfo | undefined
      }
    }
  }
}

/** 开发面板里「运行」页的 id（面板壳按它配运行图标、order 40 排在最后）。 */
const PANEL_PANE_ID = 'run'

/**
 * 开发面板在右栏的页签 kind（**跨 bundle 字符串契约**）。
 *
 * 等于 `dsh-ide-workbench/src/client/dev-panel/contract.ts` 的 `PANEL_TAB_KIND`
 * —— 面板壳是自己的 `devtools-panel` kind，不再接管平台内置的 `files` 页签。
 * 本包不 import 工作台（跨 bundle 只能走运行时服务），所以这里只存这个字符串；
 * 工作台没装时 `openDevPanel()` 退化成 no-op。
 */
const DEV_PANEL_TAB_KIND = 'devtools-panel'

/** 开发面板里「运行」页的顺序：文件 10 → Git 20 → Maven 30 → 运行 40。 */
const PANEL_PANE_ORDER = 40

/** 开发面板的内容页子槽名（字符串契约，见上面的类型声明）。 */
const PANEL_PANE_SLOT = 'devtools.panel.pane'


/** 「IDE 配置」的子槽名（字符串契约；页面按组 id 取面板）。 */
const IDE_CONFIG_PANEL_SLOT = 'ide.config.panel'

/**
 * 挂载客户端半。
 * @param ctx - 客户端根上下文。
 */
export async function apply(ctx: Context): Promise<void> {
  // ① 先把 Remote 命名空间挂上；await 之后 `remote.runs` 这个服务才存在。
  await ctx.remote.$mount(TYPERT_REMOTE)
  // 文件编辑器（另一个 bundle）通过这个服务画断点 gutter / 暂停行 / hover。
  ctx.effect(() => ctx.provide('devtoolsDebug', debugEditorApi), 'dsh-devtools-runs: debug editor api')
  // 文件编辑器的运行 gutter（▶）：建配置 + 启动都走宿主，客户端只给锚点。
  ctx.effect(() => ctx.provide('devtoolsRun', runEditorApi), 'dsh-devtools-runs: run editor api')
  // 文件编辑器的测试 gutter（▶）：按文件发现测试 + 单项运行走 test provider。
  ctx.effect(() => ctx.provide('devtoolsTest', editorTestApi), 'dsh-devtools-runs: test editor api')
  // 运行锚点 detector 注册表：各语言/运行时/框架插件客户端半注册自己的扫描器。
  ctx.effect(
    () => ctx.provide('devtoolsRunAnchorDetectors', runAnchorDetectors),
    'dsh-devtools-runs: run anchor detectors',
  )
  /*
   * 「跳到源码某一行」（断点列表点一行用）。
   * 服务由 `dsh-ide-files` 提供；没装时 `get` 拿到 undefined，动作退化成 no-op。
   */
  ctx.effect(() => {
    const nav = ctx.get('devtoolsFilesNav') as
      | { openAt?: (sessionId: string, path: string, line: number) => void }
      | undefined
    setOpenSource(
      nav?.openAt === undefined ? undefined : (sessionId, path, line) => nav.openAt?.(sessionId, path, line),
    )
    // 票 18：控制台里的 `path:line` 链接。优先文件插件的 `openLink`（带工作区判定），
    // 非工作区的原因通过平台通知面给一条可读提示（不新增常驻横幅）。
    const linkNav = ctx.get('devtoolsFilesNav') as
      | {
          openLink?: (
            sessionId: string,
            candidate: string,
            options?: { readonly line?: number; readonly column?: number; readonly base?: string },
          ) => string | undefined
        }
      | undefined
    const notify = (text: string): void => {
      const menus = ctx.get('contextMenus') as
        | { notify?: (message: string, success?: boolean) => void }
        | undefined
      try {
        menus?.notify?.(text, false)
      } catch {
        // 通知面正在卸载：退到 console，不让点击变成异常。
        console.warn(`[devtools-runs] ${text}`)
      }
    }
    setOpenSourceLink(
      linkNav?.openLink === undefined
        ? undefined
        : (sessionId, candidate, options) => linkNav.openLink?.(sessionId, candidate, options),
      notify,
    )
    return () => {
      setOpenSource(undefined)
      setOpenSourceLink(undefined)
    }
  }, 'dsh-devtools-runs: open source navigation')

  /*
   * 票 09：跨 bundle 异步动作的**兜底提示**（「打开运行配置」失败时给一句原因）。
   *
   * gutter 菜单里的 openConfig 是 `void` 方法，异步失败没有返回值/编辑器提示可用；
   * 平台通知面（`contextMenus.notify`）是可选的，所以解析放在**调用那一刻**
   * （`ctx.get`），缺席时 `user-notify.ts` 自己退回 console.warn。
   */
  ctx.effect(() => {
    setUserNotify((message) => {
      const menus = ctx.get('contextMenus') as
        | { notify?: (text: string, success?: boolean) => void }
        | undefined
      if (menus?.notify === undefined) {
        console.warn(`[devtools-runs] ${message}`)
        return
      }
      menus.notify(message, false)
    })
    return () => {
      setUserNotify(undefined)
    }
  }, 'dsh-devtools-runs: user notifications')

  // ② 命名空间服务出现后再进它的作用域：cordis 不允许读没有 inject 的服务键，
  //    而它又是 ① 才创建的，所以只能用动态 inject 等。
  const ui = ctx.inject(
    ['remote.runs', 'slots', 'sidebarRight', 'locale'],
    (scoped) => {
      // ① 文案：注册本插件的字典，并把 `t()` 绑到 locale 服务上。
      //    ★ 语言本身由 DSH 统一管（设置 → 通用 → 语言），插件**不**做语言设置项；
      //    切语言时槽 outlet 会重渲染，`t()` 自然取到新词（见 locale/index.ts）。
      installLocale(scoped.locale)
      scoped.effect(
        () => scoped.locale.register(LOCALE_NS, { zh: localeZh, en: localeEn }),
        'dsh-devtools-runs: dictionaries',
      )
      // 宿主内置的另外六种语言（DSH 0.2.2 起：zh/en/ja/es/fr/de/ru/pt）——
      // 语言定义由宿主负责，插件只需按语言补自己的命名空间字典。
      // 两参数形式只收 zh/en；这里用 `register(ns, locale, dict)` 单语言形式，
      // 每种语言一个 effect，卸载时各自释放。顺序见 `EXTRA_LOCALES`。
      for (const [language, dictionary] of EXTRA_LOCALES) {
        scoped.effect(
          () => scoped.locale.register(LOCALE_NS, language, dictionary),
          `dsh-devtools-runs: dictionaries (${language})`,
        )
      }

      // 在这里抓住命名空间对象；UI 组件之后从 installRunsClient 取。
      const runs = scoped.remote.runs
      installRunsClient({
        // ⚠️ 这里的每个箭头函数都必须**原样转发**，包括参数个数：
        //    客户端 `prepareInvocation` 按 descriptor 的 `parameters` 装配 args，
        //    host 侧 SRC 会校验实参个数与名字，少一个就报参数不匹配。
        runs: {
          start: (sessionId, request) => runs.start(sessionId, request),
          exec: (sessionId, command) => runs.exec(sessionId, command),
          stop: (sessionId, id) => runs.stop(sessionId, id),
          list: (sessionId) => runs.list(sessionId),
          watch: (sessionId, signal) => runs.watch(sessionId, signal),
          console: (sessionId, signal) => runs.console(sessionId, signal),
          live: (sessionId, signal) => runs.live(sessionId, signal),
          effectiveConfig: () => runs.effectiveConfig(),
          // v3：运行配置（参数个数必须与 descriptor 一致）
          launchList: (sessionId) => runs.launchList(sessionId),
          launchSave: (sessionId, draft) => runs.launchSave(sessionId, draft),
          launchDelete: (sessionId, id) => runs.launchDelete(sessionId, id),
          launchCreateFromAnchor: (sessionId, request) => runs.launchCreateFromAnchor(sessionId, request),
          launchRun: (sessionId, id, mode: 'run' | 'debug' | 'dev', origin) =>
            runs.launchRun(sessionId, id, mode, origin),
          launchToolchains: (sessionId) => runs.launchToolchains(sessionId),
          launchRunTypes: () => runs.launchRunTypes(),
          projectConfig: (sessionId) => runs.projectConfig(sessionId),
          projectConfigSave: (sessionId, config) => runs.projectConfigSave(sessionId, config),
          // B7-04：工作区作用域（无会话也能读写项目配置；root 由宿主校验）
          projectConfigAt: (root) => runs.projectConfigAt(root),
          projectConfigSaveAt: (root, config) => runs.projectConfigSaveAt(root, config),
          launchToolchainsAt: (root) => runs.launchToolchainsAt(root),
          // 票 06：工具链候选（只读）+ Maven 内置下载
          mavenInstall: (sessionId, options, signal) => runs.mavenInstall(sessionId, options, signal),
          // 票 01：通用工具链安装（Maven / Gradle 共用一条实现）
          toolchainInstall: (sessionId, kind, options, signal) =>
            runs.toolchainInstall(sessionId, kind, options, signal),
          // W7：v1 Java* / languageService* / editorLanguages 端点与编辑器桥已删除。
          // v3：Maven 工具窗
          devPlan: (sessionId, request) => runs.devPlan(sessionId, request),
          devStart: (sessionId, request) => runs.devStart(sessionId, request),
          // 票 08：状态 / 重编译按 run 查；开启 / 关闭是对现有 run attach / detach。
          devStatus: (sessionId, runId) => runs.devStatus(sessionId, runId),
          devReload: (sessionId, runId) => runs.devReload(sessionId, runId),
          devStop: (sessionId) => runs.devStop(sessionId),
          devAttach: (sessionId, runId) => runs.devAttach(sessionId, runId),
          devDetach: (sessionId, runId) => runs.devDetach(sessionId, runId),
          debugAttach: (sessionId) => runs.debugAttach(sessionId),
          debugState: (sessionId) => runs.debugState(sessionId),
          debugToggleBreakpoint: (sessionId, relativePath, line) => runs.debugToggleBreakpoint(sessionId, relativePath, line),
          debugUpdateBreakpoint: (sessionId, relativePath, line, options) =>
            runs.debugUpdateBreakpoint(sessionId, relativePath, line, options),
          debugClearBreakpoints: (sessionId) => runs.debugClearBreakpoints(sessionId),
          debugMuteBreakpoints: (sessionId, muted) => runs.debugMuteBreakpoints(sessionId, muted),
          debugContinue: (sessionId) => runs.debugContinue(sessionId),
          debugPause: (sessionId) => runs.debugPause(sessionId),
          debugStep: (sessionId, mode) => runs.debugStep(sessionId, mode),
          debugSelectFrame: (sessionId, index) => runs.debugSelectFrame(sessionId, index),
          debugSelectThread: (sessionId, threadId) => runs.debugSelectThread(sessionId, threadId),
          debugEvaluate: (sessionId, expression) => runs.debugEvaluate(sessionId, expression),
          debugEvents: (sessionId, signal) => runs.debugEvents(sessionId, signal),
          // Tests 工具窗（v2 test 角色；root 由会话作用域解析，不含任意命令 / 路径）
          testDiscover: (sessionId, request) => runs.testDiscover(sessionId, request),
          testRun: (sessionId, request) => runs.testRun(sessionId, request),
          testCancel: (sessionId, requestId) => runs.testCancel(sessionId, requestId),
        },
      })

      /*
       * 票 09：gutter 菜单「打开运行配置」的**导航面**。
       *
       * 跨 bundle 只能走平台公开导航：先把开发面板（右栏 `devtools-panel` 页签）
       * focus 出来，再通过工作台服务的 `selectDevPanelPane(sessionId, 'run')` 把
       * 面板正文切到「运行」页 —— 否则面板若还停在 Git 等页，运行页不会挂载，
       * `config-editor.ts` 的待打开请求就没人消费（用户必须手动进一次运行页才弹窗）。
       * 旧工作台没有 selectDevPanelPane 时只做到 openTab；右栏没装 / openTab 抛错时
       * 只降级（返回 false），不打断 openConfig。
       */
      scoped.effect(
        () => {
          setOpenDevPanel((sessionId) => {
            try {
              scoped.sidebarRight.openTab(DEV_PANEL_TAB_KIND)
              const workbench = ctx.get('devtoolsWorkbench') as WorkbenchPaneApi | undefined
              workbench?.selectDevPanelPane?.(sessionId, 'run')
              return true
            } catch (cause) {
              console.warn(
                `[devtools-runs] focusing the dev panel threw: ${cause instanceof Error ? cause.message : String(cause)}`,
              )
              return false
            }
          })
          return () => {
            setOpenDevPanel(undefined)
          }
        },
        'dsh-devtools-runs: open dev panel action',
      )

      // 把正文挂到 keyed 槽上；key = 页签类型定义的 id。
      // session 作用域的槽会把 sessionId 作为标准 props 传进来。
      //
      // ── 「AI 帮我配」要在当前会话里发起一轮 AI ──────────────────────
      //
      // 和 `terminalServices` 一模一样的理由：`sessions` 服务比我们的 apply
      // 起得晚，只能"点按钮那一刻"现取；而 cordis 的槽不把 `ctx` 传下来，
      // 所以在这里闭包捕获、往下显式传。
      //
      // ⚠️ 服务**可选**：拿不到时按钮会说明原因（提示词发不出去），而不是"点了没反应"。
      const sessionPrompt = {
        sessions: () => ctx.get('sessions'),
      }
      /*
       * 票 05：运行实例的**窗口路由驱动**。
       *
       * 每帧 `runs/live` + 每次运行配置变化都把实例按 `routing.ts` 的表重算窗口：
       * Maven / AI / 服务窗口重跑这些不是本客户端发起的启动只能靠流发现，
       * 「添加到服务」切换后也要立刻把在跑的实例搬过去。
       *
       * ★ 依赖 `sidebarRight.mounted`（会话来源）：路由是**会话级**的，切会话时
       *   旧驱动要停掉。没有这个来源时整个驱动不装（运行面板仍可手动查看）。
       */
      const mounted = (scoped as unknown as { sidebarRight?: { mounted?: SessionSourceLike } }).sidebarRight?.mounted
      if (mounted !== undefined) {
        scoped.effect(
          () => installSessionRoutingDriver(mounted),
          'dsh-devtools-runs: run window routing',
        )
      }

      // ⑨ 开发面板里的「运行」页（票 05）与「Maven」页（票 06）。
      //
      // ★ 旧右栏「开发」页签本票**彻底退役**（票 06）：它的三块能力各有落点 ——
      //   Maven → 本面板的「Maven」页；运行/控制台 → 「运行」页；Services → 仍在
      //   底部工作台（下面 ⑪ 的注册不变）。spec US20「旧页签的能力不能静默消失」
      //   就是这三条去向。老会话里的 `devtools-dev` 页签由工作台的 compat alias
      //   接住，并由迁移计划收进面板（见 workbench 的 migration.ts，availablePanes
      //   已含 `run`）。
      //
      // ★ 壳没装时 `slots.inject` 静默不执行：设置页 / 底部工作台 / 编辑器集成照常。
      scoped.slots.inject(PANEL_PANE_SLOT, () =>
        scoped.slots.register(
          {
            name: PANEL_PANE_SLOT,
            id: PANEL_PANE_ID,
            order: PANEL_PANE_ORDER,
            // 页名由贡献方声明（图标列 aria-label / tooltip 用它），跟随语言。
            label: () => t('shell.run'),
          },
          (props: { sessionId: string }) => <RunPane sessionId={props.sessionId} sessionPrompt={sessionPrompt} />,
        ),
      )
      // ── 底部工作台：服务窗 + 运行 / 调试 / 构建三个窗口 ──────────────────
      //
      // ⚠️ T9（入口收敛）删掉了原来注册的 `runs` 页签（旧扫描面板）和
      //    `maven` 页签 —— 内容已归位：Maven 在开发面板「Maven」页（票 06），
      //    运行/控制台在「运行」页（票 05）；旧「开发」页签也已退役。
      //    同一个功能两个入口正是 v2 被用户吐槽的"乱"。
      //
      // 服务窗在这里注册；运行 / 调试 / 构建由 `registerWindowPanes()` 注册
      // （pass3 票 01 起是四个独立窗口）。调试动作的落点按实例路由决定，
      // 见下方 `setOpenDebugPane`；只有 dev 控制台动作固定落到服务窗的控制台视图。
      //
      // ⚠️ **动态** inject：静态 inject 会让"没装工作台"变成硬依赖（整个插件不加载），
      //    一次性 `ctx.get` 又会在工作台晚加载时永远拿到 `undefined`（坑 B）。
      scoped.inject(['devtoolsWorkbench'], (withWorkbench) => {
        const workbench = (withWorkbench as unknown as { devtoolsWorkbench?: WorkbenchPaneApi }).devtoolsWorkbench
        if (workbench === undefined) return

        /*
         * 服务窗按 IDEA 的 Services 形态注册：左侧应用树 + 右侧会话视图。
         *
         * ★ pass3 之后「调试」是**独立窗口**（`window-panes.tsx` 的 `debug`），
         *   不再是服务窗里的一个视图页签。所以暂停 / 显式打开调试要打开**这条
         *   会话所在的窗口**（普通调试 = debug，服务成员 = services）；写死服务窗
         *   会把用户切到工具条语义不同的槽位窗口，下一步点的“调试”其实是再启动
         *   一次。
         */
        /*
         * ★ 票 04：把工作台的开发上下文 + reveal 装上（运行页 / 服务窗口共享选中）。
         *   同一个 effect 里装/拆 —— 工作台服务卸载时桥一起拆，运行页退回模块级
         *   store（`workbench-bridge.ts` 的降级路径）。
         */
        withWorkbench.effect(
          () => installWorkbenchBridge(workbench),
          'dsh-devtools-runs: dev context bridge',
        )
        withWorkbench.effect(
          () =>
            workbench.registerPane({
              id: 'services',
              // 票 04：四个窗口标题统一走 8 语字典（`tab.ts` 的 `window.*`）。
              title: () => t('window.services'),
              icon: IconServices,
              order: 95,
              // 二轮票 03：服务窗同样有「未聚焦有后台活动」的状态点。
              status: (sessionId: string) => windowActivityOf(sessionId, 'services'),
              Component: ({ sessionId }) => <ServicesPane sessionId={sessionId} />,
            }),
          'dsh-devtools-runs: services pane',
        )
        /*
         * 票 04：底部「运行 / 调试 / 构建」三个工具窗（order 91/92/93）。
         *
         * pass3 票 01：三个窗口都渲染「会话页签 + 工具栏 + 视图内容」的会话视图
         * （`window-panes.tsx` 的 `WindowBody`），共用骨架只剩面板容器语义。
         */
        withWorkbench.effect(
          () => registerWindowPanes(workbench),
          'dsh-devtools-runs: run/debug/build window panes',
        )
        withWorkbench.effect(
          () => {
            /*
             * 调试暂停 / 调试启动后要打开**这条调试会话所在的窗口**：
             * - 普通 debug 实例 → 调试窗（`debug`）；
             * - 服务成员的 debug 实例 → 服务窗（`services`，右侧切到线程与变量）。
             *
             * 不能写死 `debug`：服务成员的实例只在服务窗里（routing.ts 的优先级），
             * 打开调试窗只会得到一个没有这条会话的空白窗口；也不能写死 `services`：
             * 服务窗的工具条是槽位变体（运行 / 调试 / 热更新 / 重跑），普通调试被
             * 切过去后，用户点的“调试”其实是再启动一次。
             */
            setOpenDebugPane((sessionId) => {
              const target = debugWindowOf(liveRunsOf(sessionId), launchConfigsOf(sessionId))
              if (target === undefined) return
              workbench.openPane?.(target)
              // 服务窗的视图页签是受控的：想让它停在线程与变量。
              if (target === 'services') setServicesView('threads')
            })
            return () => setOpenDebugPane(undefined)
          },
          'dsh-devtools-runs: open debug pane action',
        )
        withWorkbench.effect(
          () => {
            setOpenDevConsole(() => {
              if (workbench.openPane === undefined) return false
              setServicesView('console')
              workbench.openPane('services')
              return true
            })
            return () => setOpenDevConsole(undefined)
          },
          'dsh-devtools-runs: open dev pane action',
        )
      })

      // ── ★ 底部「终端」：已撤掉，改用平台标准终端 ──────────────────────
      //
      // 这里原来往 `shell.overlay` 注册过一个手搓的底部终端（`runs-dock.tsx`）。
      // 用户否掉了它（「命令行不是这样的，重构要用标准的」），**整块删除**。
      //
      // ⚠️ 为什么不是"改成用平台的终端组件"而是**删掉**：
      // 平台的终端（`@deepseek-ai/dsh-client-ui-sidebar-terminal`）生命周期被
      // 锁死在右栏页签上 —— 保活由
      // `ctx.webTerminals.retainTabs(右栏里 kind === 'terminal' 的页签)` 决定，
      // 不在那个列表里的终端下一次 `reconcileHolds()` 就会被 release 掉
      // （进程被收走）。平台也没有"底部面板"这种 slot。所以**真终端 + 挂在
      // 会话底部**这两件事平台目前不支持同时成立，硬塞就是绕过它的所有权模型。
      //
      // 结论：终端用平台自己的右栏「终端」页签（`⌃`` 或 guide 里的「新建终端」），
      // 我们的「启动管理」页签只留「启动」。
      //
      // ★ 「打开终端」动作保留：`sidebarRight.openTab('terminal')` 是平台的**公开
      //   API**（页签类型的 kind 由 `dsh-client-ui-sidebar-terminal` 注册为
      //   `'terminal'`），不是绕后门。票 06 之后控制台槽位是纯输出，不再内嵌按钮，
      //   这个动作由底部「终端」页签与命令入口使用。
      scoped.effect(
        () => {
          setOpenTerminal(() => {
            scoped.sidebarRight.openTab('terminal')
          })
          return () => {
            setOpenTerminal(undefined)
          }
        },
        'dsh-devtools-runs: open platform terminal',
      )

      // 票 08：缺 JDK 时「去配置」——workbench 客户端提供弹窗打开入口。
      scoped.inject(['devtoolsProjectConfig'], (withConfig) => {
        withConfig.effect(
          () => {
            setProjectConfigOpen(withConfig.devtoolsProjectConfig)
            return () => setProjectConfigOpen(undefined)
          },
          'dsh-devtools-runs: project config opener',
        )
      })

      // 「IDE 配置」里的两块节面板（票 05）：JDTLS 归 Java 域、通用只读配置归运行域。
      //
      //    旧「开发工具」里的页签已撤掉：同一项两处可改最容易出不一致。槽
      //    `ide.config.panel` 由「IDE 配置」页在 `main` 注册时声明；页面按**节 id**
      //    取面板，所以这里的 id 必须与节声明里的 id 相同。不 import 外壳的组件，
      //    也不读设置弹层的 context。
      //
      // ★ 票 17：JDTLS 的 URL/sha256 要能**就地编辑**。平台设置表单服务
      //   （`ctx.configForms`，由 dsh-client-ui-settings 提供）按 loader entry id
      //   （本包是 `devtools-runs`）读写 Config schema —— 把 ctx 传给页面，
      //   页面用 `ctx.get('configForms')` 可选拿它（缺席时退回只读 + 提示改 patch）。
      setSettingsContext(scoped)
      scoped.effect(
        () => () => setSettingsContext(undefined),
        'dsh-devtools-runs: settings context',
      )
      scoped.slots.inject(IDE_CONFIG_PANEL_SLOT, () => {
        const disposeGeneral = scoped.slots.register(
          {
            name: IDE_CONFIG_PANEL_SLOT,
            id: RUNS_IDE_CONFIG_GENERAL_SECTION_ID,
            order: RUNS_IDE_CONFIG_GENERAL_ORDER,
            label: () => t('settings.general.title'),
          },
          GeneralRunsSection,
        )
        return disposeGeneral
      })

      /*
       * 节声明：`runs.general` 归运行域。Java 语言服务只由 workbench 的
       * `language-service.java` 节提供，旧 runs.jdtls 表单不再注册第二个入口。
       *
       * ★ 用**动态** `inject(['ideConfig'])`：登记面由外壳包 `dsh-ide-config` 挂在
       *   根上下文上。外壳不在的组合里这段不执行 —— 那是设计：右栏运行页、服务窗、
       *   底部控制台照常，不能因为少一个外壳就整块回调中断。
       * ★ `register()` 的注销闭包交给 `effect`：外壳卸载 / 本包卸载时一起撤掉。
       */
      scoped.inject(['ideConfig'], (configScope) => {
        configScope.effect(
          () => installRunsIdeConfig(configScope.ideConfig),
          'dsh-devtools-runs: ide config groups',
        )
      })

      // ── 票 02：全局快捷键 Shift+F10 运行 / Shift+F9 调试 ────────────────
      //
      // 动态 inject（和 `devtoolsWorkbench` 同一套路）：快捷键服务不是本包的硬依赖，
      // 缺席时运行页 / gutter / 服务窗口照常工作，只是没有全局键位。
      //
      // ★ 注册失败**绝不能抛出**：默认键位撞车会让 `shortcuts.register()` 抛
      //   `Conflicting shortcut defaults`，抛在 apply 里 = 整个 bundle 起不来。
      //   `installLaunchShortcuts` 内部逐条 try/catch + warn（见 run-shortcuts.ts）。
      scoped.inject(['shortcuts'], (withShortcuts) => {
        const shortcuts = (withShortcuts as unknown as { shortcuts?: Shortcuts }).shortcuts
        if (shortcuts === undefined) return
        scoped.effect(() => {
          /**
           * 快捷键的"没选中 / 启动失败"提示：优先走平台通知面（右下角 toast），
           * 拿不到就退 console.warn —— 绝不能因为提示失败而让按键抛异常。
           * @param message - 文案。
           */
          const notify = (message: string): void => {
            const menus = ctx.get('contextMenus') as
              | { notify?: (text: string, success?: boolean) => void }
              | undefined
            try {
              menus?.notify?.(message, false)
            } catch {
              console.warn(`[devtools-runs] ${message}`)
            }
          }
          return installLaunchShortcuts(shortcuts, {
            notify,
            warn: (message, cause) => console.warn(`[dsh-ide-runs] ${message}`, cause),
          })
        }, 'dsh-devtools-runs: launch shortcuts')
      })
    },
  )
  await ui
}
