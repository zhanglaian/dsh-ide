/**
 * `dsh-ide-lang-java` 的**客户端半**（W7：v2-only）。
 *
 * 注册内容：
 * 1. 8 种宿主内置语言的字典 + v2 编辑器语言贡献（`devtoolsEditorLanguages`）；
 * 2. 项目配置弹窗里的 Java 分组（`jdk` 工具链 + 环境变量 + 运行默认值；构建工具
 *    字段由对应构建工具包的客户端半补）。v1 语言服务项目字段 / 状态文案 / 图标已删除；
 * 3. 运行锚点 detector：`.java` 文件的 gutter ▶ 位置。
 *
 * 壳缺席时动态 inject 静默执行，Java 语言功能照常。
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type { RunAnchorDetectorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'
/** 项目配置弹窗里的一种工具链字段（客户端结构形状；不再 import v1 shared/language）。 */
type ProjectToolchainField = 'jdk' | 'maven' | 'node' | (string & {})

/** 项目配置分组（客户端注册面 `devtoolsProjectConfigGroups` 的形状）。 */
interface ProjectConfigGroup {
  readonly languageId: string
  readonly label: string
  readonly toolchains: readonly ProjectToolchainField[]
  readonly env: boolean
  readonly runDefaults: boolean
}

import { EXTRA_LOCALES, installLocale, NS as LOCALE_NS, en as localeEn, zh as localeZh } from './locale/index.js'
import { javaAnchorMarks } from '../anchors.js'
import { registerJavaEditorLanguage } from './editor-language.js'
import type { JavaEditorLanguageRegistry } from './editor-language.js'

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-lang-java'

/** 静态依赖门：客户端根必须挂好 remote 命名空间服务（本包不自己 mount）。 */
export const inject = ['remote']

/*
 * 项目配置分组注册面（由工作台在客户端 provide；见票 07 / 票 24）。
 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    devtoolsProjectConfigGroups: {
      register(group: ProjectConfigGroup): () => void
    }
  }
}

/** Java 在项目配置弹窗里的分组（宿主侧无登记；只在这里注册）。 */
const JAVA_PROJECT_CONFIG_GROUP: ProjectConfigGroup = {
  languageId: 'java',
  label: 'Java',
  // 构建工具字段由对应构建工具包的客户端半补（它们会注册含构建工具字段的完整分组）。
  toolchains: ['jdk'],
  env: true,
  runDefaults: true,
}

/**
 * 挂载客户端半。
 * @param ctx - 客户端根上下文。
 */
export async function apply(ctx: Context): Promise<void> {
  // Language Platform v2 编辑器语言面（可选）：平台包缺席时 inject 回调静默不执行，
  // Java 的运行/语言服务旧路径照常工作。
  ctx.inject(['devtoolsEditorLanguages'], (withLanguages) => {
    const scope = withLanguages as unknown as {
      devtoolsEditorLanguages?: JavaEditorLanguageRegistry
      get?: (name: string) => unknown
    }
    const registry =
      scope.devtoolsEditorLanguages ??
      (typeof scope.get === 'function'
        ? (scope.get('devtoolsEditorLanguages') as JavaEditorLanguageRegistry | undefined)
        : undefined)
    if (registry === undefined) return
    withLanguages.effect(
      () => registerJavaEditorLanguage(registry),
      'dsh-ide-lang-java: editor language contribution',
    )
  })

  /*
   * 运行锚点 detector：编辑器 gutter 的 ▶ 在哪儿、hover 写什么、点击带哪个 want
   * 由 Java 插件自己回答（扫描函数与宿主 materialize 共用 `../anchors.ts`）。
   * 没装 runs 客户端时动态 inject 静默不执行 —— 没有消费者就无需注册。
   */
  ctx.inject(['devtoolsRunAnchorDetectors'], (withAnchors) => {
    const registry = (withAnchors as unknown as { devtoolsRunAnchorDetectors?: RunAnchorDetectorRegistry })
      .devtoolsRunAnchorDetectors
    if (registry === undefined) return
    withAnchors.effect(
      () =>
        registry.register({
          id: 'java',
          detect: ({ file, text }) => javaAnchorMarks(file, text),
        }),
      'dsh-ide-lang-java: run anchor detector',
    )
  })

  const ui = ctx.inject(['locale'], (scoped) => {
    // ① 文案：注册本插件的字典，并把 `t()` 绑到 locale 服务上。
    installLocale(scoped.locale)
    scoped.effect(
      () => scoped.locale.register(LOCALE_NS, { zh: localeZh, en: localeEn }),
      'dsh-devtools-lang-java: dictionaries',
    )
    for (const [language, dictionary] of EXTRA_LOCALES) {
      scoped.effect(
        () => scoped.locale.register(LOCALE_NS, language, dictionary),
        `dsh-devtools-lang-java: dictionaries (${language})`,
      )
    }

    // ② 项目配置弹窗的 Java 分组（构建工具字段由构建工具包补）。
    scoped.inject(['devtoolsProjectConfigGroups'], (withGroups) => {
      withGroups.effect(
        () => withGroups.devtoolsProjectConfigGroups.register(JAVA_PROJECT_CONFIG_GROUP),
        'dsh-devtools-lang-java: java project config group',
      )
    })
  })
  await ui
}
