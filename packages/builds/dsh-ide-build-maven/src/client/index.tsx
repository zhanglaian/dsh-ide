/**
 * `dsh-ide-build-maven` 的**客户端半**（票 37 从 lang-java 拆出）。
 *
 * ## 它注册了什么
 *
 * 1. Remote 命名空间 `devtoolsMaven`（`src/client/remote.ts` 的描述符）——
 *    Maven 工具窗的端点从 core 搬进构建工具包后，客户端 face 也跟着搬；
 * 2. 开发面板一页 `devtools.panel.pane`：`id=maven`、`order=30`、label 跟随语言
 *    —— **没装本包时开发面板里就没有 Maven 图标**；装了也只在 Maven 工程里出现
 *    （`sidebarRight.mounted` + `mavenDetect` 会话级 gate，票 09）；
 * 3. 项目配置分组：`devtoolsProjectConfigGroups` 里注册 Java 分组（JDK/Maven），
 *    覆盖语言插件注册的「只有 JDK」版本 —— 装了本包才有 Maven 工具链字段；
 * 4. 8 种宿主内置语言的字典。
 *
 * ## 壳缺席时可独立加载
 *
 * - 面板槽由 `dsh-ide-workbench` 声明；没装工作台时 `slots.inject` 静默
 *   不执行（没有面板要渲染），Maven 的**数据端点**照常可用；
 * - 文案注册面 / 项目配置分组注册面同理（没装工作台时没人消费）。
 */
import type { ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
// 类型副作用：把 remote / slots / sidebarRight 服务与槽声明挂到 Context 上。
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'

/** 项目配置分组（客户端结构形状；v1 shared/language 已删除）。 */
interface ProjectConfigGroup {
  readonly languageId: string
  readonly label: string
  readonly toolchains: readonly string[]
  readonly env: boolean
  readonly runDefaults: boolean
}
import { createPaneGate } from '@zhangzhian/dsh-ide-shared/client-kit'
import { installMavenClient, mavenClient, TYPERT_REMOTE, type MavenClientFace } from './remote.js'
import { MavenPane, installFilesNav } from './maven-pane.js'
import { installBackgroundTasks, type BackgroundTaskFace } from './background.js'
import { installMavenToolAction } from './maven-action.js'
import { installMavenPaneStyles } from './styles.js'
import { setProjectConfigOpen } from './project-config-open.js'
import {
  EFFECTIVE_POM_TAB_ID,
  effectivePomTabTypeDefinition,
  installEffectivePomOpener,
} from './effective-pom-tab.js'
import { EffectivePomTabBody, EffectivePomTabTitle } from './effective-pom-tab-view.js'
import { EXTRA_LOCALES, installLocale, NS as LOCALE_NS, en as localeEn, t, zh as localeZh } from './locale/index.js'

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-build-maven'

/** 静态依赖门：只依赖 remote（`TYPTERT_REMOTE` 的挂载点）。 */
export const inject = ['remote']

/** 开发面板的内容页子槽（字符串契约；由工作台声明，本包不 import 它的运行时值）。 */
const PANEL_PANE_SLOT = 'devtools.panel.pane'

/** 开发面板里「Maven」页的 id（工作台壳按它配 Maven 图标）。 */
const PANEL_PANE_ID = 'maven'

/** 顺序：文件 10 → Git 20 → Maven 30 → 运行 40。 */
const PANEL_PANE_ORDER = 30

/**
 * Java 在项目配置弹窗里的**完整**分组（JDK + Maven）。
 *
 * 语言插件的客户端半先注册一份只含 `jdk` 的版本；装了本包后这里覆盖成含
 * `maven` 的完整分组（分组注册表按 languageId 覆盖，加载顺序 = patch 行顺序）。
 */
const JAVA_PROJECT_CONFIG_GROUP: ProjectConfigGroup = {
  languageId: 'java',
  label: 'Java',
  toolchains: ['jdk', 'maven'],
  env: true,
  runDefaults: true,
}

/*
 * 开发面板子槽 —— 本包自己的类型声明。
 *
 * ⚠️ 槽名是**跨 bundle 字符串契约**：槽由工作台壳在运行时声明，本包不 import 它
 * 的运行时值（组件包必须能在外壳缺席的组合里单独加载）。运行时不做类型校验，
 * 不补声明过不了 `tsc -p tsconfig.client.json`。
 */
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** 开发面板里的一页（会话级 list 子槽；本包贡献「Maven」页）。 */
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

/*
 * 项目配置分组注册面（由工作台在客户端 provide；见票 07 / D-B3-4）。
 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    devtoolsProjectConfigGroups: {
      register(group: ProjectConfigGroup): () => void
    }
  }
}

/**
 * 开发面板里「Maven」页的正文（具名组件：槽注册的类型推导按组件签名走）。
 * @param props - 槽框架注入的会话。
 * @returns Maven 面板。
 */
function MavenPaneEntry(props: { readonly sessionId: string }): ReactNode {
  return <MavenPane sessionId={props.sessionId} />
}

/**
 * 挂载客户端半。
 * @param ctx - 客户端根上下文。
 */
export async function apply(ctx: Context): Promise<void> {
  // ① 把 Maven 的 Remote 命名空间挂上；await 之后 `remote.devtoolsMaven` 才存在。
  await ctx.remote.$mount(TYPERT_REMOTE)

  // ② 命名空间服务出现后再进作用域（cordis 不允许读没有 inject 的服务键）。
  const ui = ctx.inject(['remote.devtoolsMaven', 'slots', 'locale'], (scoped) => {
    installLocale(scoped.locale)
    scoped.effect(
      () => scoped.locale.register(LOCALE_NS, { zh: localeZh, en: localeEn }),
      'dsh-devtools-build-maven: dictionaries',
    )
    for (const [language, dictionary] of EXTRA_LOCALES) {
      scoped.effect(
        () => scoped.locale.register(LOCALE_NS, language, dictionary),
        `dsh-devtools-build-maven: dictionaries (${language})`,
      )
    }

    scoped.effect(
      () => {
        installMavenPaneStyles()
        return () => undefined
      },
      'dsh-devtools-build-maven: maven pane styles',
    )

    // 抓住命名空间对象：UI 侧通过 `mavenClient()` 取用（和 runs client 同一手法）。
    const namespace = (scoped as unknown as { remote?: { devtoolsMaven?: MavenClientFace['devtoolsMaven'] } }).remote
      ?.devtoolsMaven
    scoped.effect(
      () => {
        if (namespace !== undefined) installMavenClient({ devtoolsMaven: namespace })
        return () => installMavenClient(undefined)
      },
      'dsh-devtools-build-maven: remote face',
    )

    // ③ 开发面板「Maven」页 —— 没装工作台时槽不存在，静默跳过。
    //
    //    ★ 票 09：与 Gradle 页同款会话级 gate —— 只有当前会话是 Maven 工程
    //    （根有 pom.xml）时才占一个图标；非 Maven 工程里不出现只能看空态的入口。
    //    注册是插件级的、判断是会话级的，所以用 `paneVisible` 在检测结果变化时
    //    动态 register/dispose。
    const paneVisible = createPaneGate()
    scoped.slots.inject(PANEL_PANE_SLOT, () => {
      let dispose: (() => void) | undefined
      /**
       * 把可见性落到槽账本上（幂等）。
       */
      const apply = (): void => {
        if (paneVisible.getSnapshot()) {
          if (dispose !== undefined) return
          dispose = scoped.slots.register(
            {
              name: PANEL_PANE_SLOT,
              id: PANEL_PANE_ID,
              order: PANEL_PANE_ORDER,
              label: () => t('tab.maven'),
              // 会话级子槽：框架按会话把 sessionId 注进正文（与工作台壳的 owner props 合并）。
              inject: (sessionId: string) => ({ sessionId }),
            },
            MavenPaneEntry,
          )
          return
        }
        dispose?.()
        dispose = undefined
      }
      const off = paneVisible.subscribe(apply)
      apply()
      return () => {
        off()
        dispose?.()
        dispose = undefined
      }
    })

    // ③.1 会话 → 是不是 Maven 工程：`sidebarRight.mounted` 变了就问一次宿主
    //      （`mavenDetect` 只 stat 根 pom.xml）；结果按会话缓存，切回来不再问。
    //      默认可见：检测是异步 stat，默认隐藏会让 Maven 工程在检测回来之前丢图标。
    scoped.inject(['sidebarRight'], (withSidebar) => {
      const right = withSidebar.sidebarRight
      const cache = new Map<string, boolean>()
      /** 只认最近一次检测（会话快速切换时旧响应不能改可见性）。 */
      let generation = 0
      /**
       * 对某个会话求一次可见性。
       * @param sessionId - 屏幕上的会话（undefined = 还没选中会话）。
       */
      const evaluate = (sessionId: string | undefined): void => {
        if (sessionId === undefined) {
          paneVisible.set(true)
          return
        }
        const known = cache.get(sessionId)
        if (known !== undefined) {
          paneVisible.set(known)
          return
        }
        const at = ++generation
        void (async () => {
          const client = mavenClient()
          if (client === undefined) return
          const result = await client.devtoolsMaven.mavenDetect(sessionId)
          // 检测失败（host 异常）保持当前状态：不能因为一次失败把入口藏掉。
          if (!result.ok) return
          cache.set(sessionId, result.value.maven)
          if (at !== generation) return
          if (right.mounted.getSnapshot() !== sessionId) return
          paneVisible.set(result.value.maven)
        })()
      }
      withSidebar.effect(() => {
        evaluate(right.mounted.getSnapshot())
        return right.mounted.subscribe(() => evaluate(right.mounted.getSnapshot()))
      }, 'dsh-devtools-build-maven: maven project gate')
    })

    // ③.5 「点击依赖跳 pom」：文件插件的导航能力（可选；没装时降级提示）。
    //      用 getter 而不是快照：files 的 provide 可能晚于本插件 apply。
    scoped.effect(
      () => {
        installFilesNav(
          () =>
            (scoped as unknown as { get?: (key: string) => unknown }).get?.('devtoolsFilesNav') as
              | { readonly openAt: (sessionId: string, path: string, line: number) => void }
              | undefined,
        )
        return () => installFilesNav(undefined)
      },
      'dsh-devtools-build-maven: file navigation',
    )

    // ④ 项目配置弹窗的打开入口（票 08：Maven 空态「去配置」）。
    //    服务由 workbench 客户端在根上下文提供；缺席时按钮不渲染。
    scoped.inject(['devtoolsProjectConfig'], (withConfig) => {
      withConfig.effect(
        () => {
          setProjectConfigOpen(withConfig.devtoolsProjectConfig)
          return () => setProjectConfigOpen(undefined)
        },
        'dsh-devtools-build-maven: project config opener',
      )
    })

    // ⑤ 项目配置弹窗的 Java 分组（JDK/Maven）。
    scoped.inject(['devtoolsProjectConfigGroups'], (withGroups) => {
      withGroups.effect(
        () => withGroups.devtoolsProjectConfigGroups.register(JAVA_PROJECT_CONFIG_GROUP),
        'dsh-devtools-build-maven: java project config group',
      )
    })

    // ⑥ **工具动作**（票 05 / ADR-0006）：Maven 执行是第一个「非运行核心」的
    //    接入方 —— 注册成工作台的 `maven.execute`（mode=run），"服务"面板重跑
    //    Maven 来源的实例时按 id 找到它并调用。
    //
    //    ⚠️ 动态 inject（和 runs 客户端接工作台同一套路）：工作台是可选组件，
    //    没装时这里静默不执行，Maven 工具窗/执行记录照常可用。
    scoped.inject(['devtoolsWorkbench'], (withWorkbench) => {
      withWorkbench.effect(
        () =>
          installMavenToolAction(
            (withWorkbench as unknown as { devtoolsWorkbench?: unknown }).devtoolsWorkbench,
          ),
        'dsh-devtools-build-maven: maven tool action',
      )
      // 底部后台任务（刷新时的「重读 pom + 检查依赖」）：工作台没装时静默跳过。
      withWorkbench.effect(() => {
        const tasks = (withWorkbench as unknown as {
          devtoolsWorkbench?: { tasks?: BackgroundTaskFace }
        }).devtoolsWorkbench?.tasks
        installBackgroundTasks(tasks)
        return () => installBackgroundTasks(undefined)
      }, 'dsh-devtools-build-maven: background tasks')
    })

    // ⑦ **Effective POM 只读页签**（devtools-ux-pass 票 02）。
    //
    //    不新造编辑器 API：复用平台右栏既有链路 —— 页签类型注册表
    //    （`sidebarRightTabs`）+ 正文/标题两个 keyed seat + `sidebarRight.openTab`。
    //    仓库里非文件内容的页签（终端的 `terminal` 页签、工作台兼容页签）走的就是
    //    这一条；「打开文件」的 `devtoolsFilesNav.openAt` 只能打开工作区里**存在的
    //    文件**，而 effective POM 是宿主临时产物（读完即删），没有路径可指。
    //
    //    ⚠️ 动态 inject：右栏是平台组件，没装（或晚到）时不能把本插件整个拖黑。
    //    缺席时右键菜单项退化成一句可读提示，Maven 窗其余功能照常。
    scoped.inject(['sidebarRight', 'sidebarRightTabs'], (withRight) => {
      if (withRight.sidebarRightTabs === undefined || withRight.sidebarRight === undefined) return
      withRight.effect(
        () => withRight.sidebarRightTabs.register(effectivePomTabTypeDefinition()),
        'dsh-devtools-build-maven: effective pom tab type',
      )
      withRight.effect(
        () => {
          installEffectivePomOpener({
            openTab: (kind, options) => {
              // `openTab` 的 params 类型按 page kind 做模块增强；本 kind 由本包注册，
              // 跨 bundle 不 import 兄弟实现，按结构类型收窄（与终端的 browser 同一手法）。
              ;(withRight.sidebarRight as unknown as {
                openTab(kind: string, options?: { readonly params?: { readonly moduleDir: string } }): void
              }).openTab(kind, options)
            },
          })
          return () => installEffectivePomOpener(undefined)
        },
        'dsh-devtools-build-maven: effective pom opener',
      )
      withRight.effect(
        () =>
          withRight.slots.inject('sidebar.right.pane.tab', () =>
            withRight.slots.register(
              {
                name: 'sidebar.right.pane.tab',
                key: EFFECTIVE_POM_TAB_ID,
                // 页签槽是 session 作用域：正文靠它把会话换成工作区作用域去拉端点。
                inject: (sessionId: string) => ({ sessionId }),
              },
              EffectivePomTabBody,
            ),
          ),
        'dsh-devtools-build-maven: effective pom tab body',
      )
      withRight.effect(
        () =>
          withRight.slots.inject('sidebar.right.pane.tab.title', () =>
            withRight.slots.register(
              { name: 'sidebar.right.pane.tab.title', key: EFFECTIVE_POM_TAB_ID },
              EffectivePomTabTitle,
            ),
          ),
        'dsh-devtools-build-maven: effective pom tab title',
      )
    })
  })
  await ui
}

// ── 测试用出口 ──────────────────────────────────────────────────────
export { MavenPane } from './maven-pane.js'
/*
 * 自绘字形也导出：票 09 的契约是「平台没有的字形按同一 props 导出组件，
 * 留在本包 icons 模块里」。导出让 SSR/尺寸断言能直接探它（跨 bundle 仍不能 import）。
 */
export { IconDoc, IconMaven, IconSkipTests } from './icons.js'
export { installMavenPaneStyles } from './styles.js'
export { installMavenClient, mavenClient, TYPERT_REMOTE } from './remote.js'
export type { MavenClientFace } from './remote.js'
