/**
 * `dsh-ide-build-gradle` 的**客户端半**（票 03 装订 + 票 04 面板）。
 *
 * ## 它注册了什么
 *
 * 1. Remote 命名空间 `devtoolsGradle`（`./remote.ts` 的描述符）与 8 种语言字典；
 * 2. 开发面板一页 `devtools.panel.pane`：`id=gradle`、`order=35`（文件 10 / Git 20 /
 *    Maven 30 / Gradle 35 / 运行 40）、label 跟随语言 —— **只在当前会话是 Gradle
 *    工程时注册**（`sidebarRight.mounted` + `gradleDetect` + 会话级缓存，
 *    非 Gradle 工程里没有 Gradle 图标）；
 * 3. 工具动作 `gradle.execute`（票 05）：Gradle 执行注册进工作台，「服务」面板
 *    重跑 Gradle 来源的实例时按 runId 精确重跑（工作台缺席时静默跳过）；
 * 4. 项目配置分组的 Java 贡献（`toolchains: ['jdk','gradle']`，票 06 的分组常量）。
 *
 * ## 壳缺席时仍可独立加载
 *
 * 面板槽由 `dsh-ide-workbench` 声明；没装工作台时 `slots.inject` 静默不执行
 * （没有面板要渲染），Gradle 的**数据端点**照常可用。文件导航（`devtoolsFilesNav`）
 * 与项目配置（`devtoolsProjectConfig`）都是可选能力，缺席时面板入口降级为禁用/提示。
 */
import type { ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
// 类型副作用：把 remote / slots / sidebarRight 服务与槽声明挂到 Context 上。
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { installGradlePaneStyles } from './styles.js'
import { gradleClient, installGradleClient, TYPERT_REMOTE, type GradleClientFace } from './remote.js'
import {
  GradlePane,
  installFilesNav,
  installProjectConfigOpen,
  type FilesNavFace,
  type ProjectConfigOpenFace,
} from './gradle-pane.js'
import { installBackgroundTasks, type BackgroundTaskFace } from './background.js'
import { installGradleRunsList, installGradleToolAction, type GradleRunsListFace } from './gradle-action.js'

/** 项目配置分组（客户端结构形状；v1 shared/language 已删除）。 */
interface ProjectConfigGroup {
  readonly languageId: string
  readonly label: string
  readonly toolchains: readonly string[]
  readonly env: boolean
  readonly runDefaults: boolean
}
import { createPaneGate } from '@zhangzhian/dsh-ide-shared/client-kit'
import { JAVA_PROJECT_CONFIG_GROUP } from './project-config-group.js'
import { EXTRA_LOCALES, installLocale, NS as LOCALE_NS, en as localeEn, t, zh as localeZh } from './locale/index.js'

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-build-gradle'

/** 静态依赖门：只依赖 remote（`TYPERT_REMOTE` 的挂载点）。 */
export const inject = ['remote']

/** 开发面板的内容页子槽（字符串契约；由工作台声明，本包不 import 它的运行时值）。 */
const PANEL_PANE_SLOT = 'devtools.panel.pane'

/** 开发面板里「Gradle」页的 id（工作台壳按它配图标）。 */
const PANEL_PANE_ID = 'gradle'

/** 顺序：文件 10 → Git 20 → Maven 30 → Gradle 35 → 运行 40。 */
const PANEL_PANE_ORDER = 35

/*
 * 开发面板子槽 —— 本包自己的类型声明。
 *
 * ⚠️ 槽名是**跨 bundle 字符串契约**：槽由工作台壳在运行时声明，本包不 import 它
 * 的运行时值（组件包必须能在外壳缺席的组合里单独加载）。运行时不做类型校验，
 * 不补声明过不了 `tsc -p tsconfig.client.json`。
 */
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** 开发面板里的一页（会话级 list 子槽；本包贡献「Gradle」页）。 */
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
 * 项目配置分组注册面（工作台在客户端 provide；见票 06 / 票 04）。
 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    devtoolsProjectConfigGroups: {
      register(group: ProjectConfigGroup): () => void
    }
  }
}

/**
 * 开发面板里「Gradle」页的正文（具名组件：槽注册的类型推导按组件签名走）。
 * @param props - 槽框架注入的会话。
 * @returns Gradle 面板。
 */
function GradlePaneEntry(props: { readonly sessionId: string }): ReactNode {
  return <GradlePane sessionId={props.sessionId} />
}

/**
 * 挂载客户端半。
 * @param ctx - 客户端根上下文。
 */
export async function apply(ctx: Context): Promise<void> {
  // ① 先把命名空间挂上；await 之后 `remote.devtoolsGradle` 才存在。
  await ctx.remote.$mount(TYPERT_REMOTE)

  // ② 命名空间 / 槽服务出现后再进作用域（cordis 不允许读没有 inject 的服务键）。
  const ui = ctx.inject(['remote.devtoolsGradle', 'slots', 'locale'], (scoped) => {
    installLocale(scoped.locale)
    scoped.effect(
      () => scoped.locale.register(LOCALE_NS, { zh: localeZh, en: localeEn }),
      'dsh-devtools-build-gradle: dictionaries',
    )
    for (const [language, dictionary] of EXTRA_LOCALES) {
      scoped.effect(
        () => scoped.locale.register(LOCALE_NS, language, dictionary),
        `dsh-devtools-build-gradle: dictionaries (${language})`,
      )
    }

    scoped.effect(
      () => {
        installGradlePaneStyles()
        return () => undefined
      },
      'dsh-devtools-build-gradle: gradle pane styles',
    )

    // 抓住命名空间对象：UI 侧通过 `gradleClient()` 取用（和 Maven / runs 同一手法）。
    const namespace = (scoped as unknown as { remote?: { devtoolsGradle?: GradleClientFace['devtoolsGradle'] } })
      .remote?.devtoolsGradle
    scoped.effect(
      () => {
        if (namespace !== undefined) installGradleClient({ devtoolsGradle: namespace })
        return () => installGradleClient(undefined)
      },
      'dsh-devtools-build-gradle: remote face',
    )

    // ③ 开发面板「Gradle」页 —— 没装工作台时槽不存在，静默跳过。
    //
    //    ★ 只有**当前会话是 Gradle 工程**时才挂这一页（非 Gradle 工程不该出现一个
    //    只能显示空态的入口）。注册是插件级的、判断是会话级的，所以用
    //    `paneVisible` 在检测结果变化时动态 register/dispose（见 ③.1）。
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
              label: () => t('tab.gradle'),
              // 会话级子槽：框架按会话把 sessionId 注进正文（与工作台壳的 owner props 合并）。
              inject: (sessionId: string) => ({ sessionId }),
            },
            GradlePaneEntry,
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

    // ③.1 会话 → 是不是 Gradle 工程：`sidebarRight.mounted` 变了就问一次 host
    //      （`gradleDetect` 只 stat 根构建文件，毫秒级；结果按会话缓存，切回来不再问）。
    //
    //      ★ 判据是「工程类型」（根有没有 build.gradle(.kts) / settings.gradle(.kts)），
    //      不是「命令解析出来了没有」：没装 Gradle 的 Gradle 工程必须保留页面，
    //      空态里的下载 / 选路径是用户唯一的自救入口（票 05 追加修正）。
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
          const client = gradleClient()
          if (client === undefined) return
          const result = await client.devtoolsGradle.gradleDetect(sessionId)
          // 检测失败（host 异常）保持当前状态：不能因为一次失败把入口藏掉。
          if (!result.ok) return
          cache.set(sessionId, result.value.gradle)
          if (at !== generation) return
          if (right.mounted.getSnapshot() !== sessionId) return
          paneVisible.set(result.value.gradle)
        })()
      }
      withSidebar.effect(() => {
        evaluate(right.mounted.getSnapshot())
        return right.mounted.subscribe(() => evaluate(right.mounted.getSnapshot()))
      }, 'dsh-devtools-build-gradle: gradle project gate')
    })

    // ③.5 「在 build.gradle 中定位」：文件插件的导航能力（可选；缺席时菜单项禁用）。
    //      用 getter 而不是快照：files 的 provide 可能晚于本插件 apply。
    scoped.effect(
      () => {
        installFilesNav(
          () =>
            (scoped as unknown as { get?: (key: string) => unknown }).get?.('devtoolsFilesNav') as
              | FilesNavFace
              | undefined,
        )
        return () => installFilesNav(undefined)
      },
      'dsh-devtools-build-gradle: file navigation',
    )

    // ③.6 项目配置弹窗的打开入口（空态「选择路径」）。
    scoped.effect(
      () => {
        installProjectConfigOpen(
          () =>
            (scoped as unknown as { get?: (key: string) => unknown }).get?.('devtoolsProjectConfig') as
              | ProjectConfigOpenFace
              | undefined,
        )
        return () => installProjectConfigOpen(undefined)
      },
      'dsh-devtools-build-gradle: project config opener',
    )

    // ③.7 工具动作的**执行记录**来源：runs 客户端挂出来的 `remote.runs` 服务
    //      （`runId` 只有从 run 记录才能还原成 project + tasks）。runs 缺席 / 旧宿主
    //      时动作按「查不到记录」处理 —— 绝不退回当前选择去跑别的任务。
    scoped.effect(
      () => {
        installGradleRunsList(() => {
          try {
            return (scoped as unknown as { remote?: { runs?: GradleRunsListFace } }).remote?.runs
          } catch {
            return undefined
          }
        })
        return () => installGradleRunsList(undefined)
      },
      'dsh-devtools-build-gradle: runs list face',
    )

    // ③.8 **工具动作**（票 05 / ADR-0006）：Gradle 执行注册成工作台的
    //      `gradle.execute`（mode=run），"服务"面板重跑 Gradle 来源的实例时按 id
    //      找到它并调用。
    //
    //      ⚠️ 动态 inject（和 Maven / runs 客户端接工作台同一套路）：工作台是可选
    //      组件，没装时这里静默不执行，Gradle 工具窗 / 数据端点照常可用。
    scoped.inject(['devtoolsWorkbench'], (withWorkbench) => {
      withWorkbench.effect(
        () =>
          installGradleToolAction(
            (withWorkbench as unknown as { devtoolsWorkbench?: unknown }).devtoolsWorkbench,
          ),
        'dsh-devtools-build-gradle: gradle tool action',
      )
      // 底部后台任务（刷新时的「重读模型 + 解析依赖」）：工作台把 tasks 能力挂在
      // 服务上；没装工作台时这里静默跳过，刷新照常。
      withWorkbench.effect(() => {
        const tasks = (withWorkbench as unknown as {
          devtoolsWorkbench?: { tasks?: BackgroundTaskFace }
        }).devtoolsWorkbench?.tasks
        installBackgroundTasks(tasks)
        return () => installBackgroundTasks(undefined)
      }, 'dsh-devtools-build-gradle: background tasks')
    })

    // ④ 项目配置弹窗的 Java 分组（JDK + Gradle；与 Maven / 语言插件按 languageId 合并）。
    scoped.inject(['devtoolsProjectConfigGroups'], (withGroups) => {
      withGroups.effect(
        () => withGroups.devtoolsProjectConfigGroups.register(JAVA_PROJECT_CONFIG_GROUP),
        'dsh-devtools-build-gradle: java project config group',
      )
    })
  })
  await ui
}

// ── 测试用出口 ──────────────────────────────────────────────────────
export { installGradlePaneStyles } from './styles.js'
export { installGradleClient, gradleClient, TYPERT_REMOTE } from './remote.js'
export type { GradleClientFace } from './remote.js'
export { GradlePane, GradleTreeView } from './gradle-pane.js'
export { JAVA_PROJECT_CONFIG_GROUP } from './project-config-group.js'
