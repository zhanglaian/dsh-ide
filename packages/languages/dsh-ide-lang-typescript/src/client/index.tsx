/**
 * TypeScript/JavaScript 插件的**客户端半**（W7：v2-only）。
 *
 * 注册内容：
 * 1. 8 种宿主内置语言的字典 + v2 编辑器语言贡献（`devtoolsEditorLanguages`）；
 * 2. 项目配置弹窗里的 TypeScript 分组（只保留 `node` 工具链字段；v1 语言服务
 *    项目字段 / 状态文案 / 图标已删除）；
 * 3. 运行锚点 detector：`.ts/.tsx/.mts/.cts` 的 gutter ▶ 位置。
 *
 * 壳（workbench）缺席时动态 inject 静默执行，宿主能力照常。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { RunAnchorDetectorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'
import { EXTRA_LOCALES, installLocale, NS as LOCALE_NS, en as localeEn, zh as localeZh } from './locale/index.js'
import { typescriptRunAnchors } from '../anchors.js'
import { registerTypeScriptEditorLanguage } from './editor-language.js'
import type { TypeScriptEditorLanguageRegistry } from './editor-language.js'

/** 项目配置弹窗的语言分组（本地结构类型；v2-only 不再 import v1 shared）。 */
interface ProjectConfigGroup {
  readonly languageId: string
  readonly label: string
  readonly toolchains: readonly string[]
  readonly env: boolean
  readonly runDefaults: boolean
}

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-lang-typescript'

/** 静态依赖门：客户端根必须挂好 remote 命名空间服务（与其它语言插件同口径）。 */
export const inject = ['remote']

declare module '@deepseek-ai/cordis' {
  interface Context {
    devtoolsProjectConfigGroups: {
      register(group: ProjectConfigGroup): () => void
    }
  }
}

/** TypeScript/JavaScript 在项目配置弹窗里的分组。 */
const TYPESCRIPT_PROJECT_CONFIG_GROUP: ProjectConfigGroup = {
  languageId: 'typescript',
  label: 'TypeScript',
  // 运行在 Node 上：复用 lang-node 的工具链事实（不在本包重新发明运行时）。
  toolchains: ['node'],
  env: true,
  runDefaults: true,
}

/**
 * 挂载客户端半。
 *
 * @param ctx - 客户端根上下文。
 */
export async function apply(ctx: Context): Promise<void> {
  // Language Platform v2 编辑器语言面（可选）：平台包缺席时 inject 回调静默不执行，
  // TypeScript/JavaScript 的运行/语言服务旧路径照常工作。
  ctx.inject(['devtoolsEditorLanguages'], (withLanguages) => {
    const scope = withLanguages as unknown as {
      devtoolsEditorLanguages?: TypeScriptEditorLanguageRegistry
      get?: (name: string) => unknown
    }
    const registry =
      scope.devtoolsEditorLanguages ??
      (typeof scope.get === 'function'
        ? (scope.get('devtoolsEditorLanguages') as TypeScriptEditorLanguageRegistry | undefined)
        : undefined)
    if (registry === undefined) return
    withLanguages.effect(
      () => registerTypeScriptEditorLanguage(registry),
      'dsh-ide-lang-typescript: editor language contributions',
    )
  })

  // 运行锚点 detector（runs 客户端提供注册表；没装 runs 时动态 inject 静默不执行）。
  ctx.inject(['devtoolsRunAnchorDetectors'], (withAnchors) => {
    const registry = (withAnchors as unknown as { devtoolsRunAnchorDetectors?: RunAnchorDetectorRegistry })
      .devtoolsRunAnchorDetectors
    if (registry === undefined) return
    withAnchors.effect(
      () =>
        registry.register({
          id: 'typescript',
          detect: ({ file, text }) => typescriptRunAnchors(file, text),
        }),
      'dsh-ide-lang-typescript: run anchor detector',
    )
  })

  const ui = ctx.inject(['locale'], (scoped) => {
    // ① 文案：注册本插件的字典，并把 `t()` 绑到 locale 服务上。
    installLocale(scoped.locale)
    scoped.effect(
      () => scoped.locale.register(LOCALE_NS, { zh: localeZh, en: localeEn }),
      'dsh-devtools-lang-typescript: dictionaries',
    )
    for (const [language, dictionary] of EXTRA_LOCALES) {
      scoped.effect(
        () => scoped.locale.register(LOCALE_NS, language, dictionary),
        `dsh-devtools-lang-typescript: dictionaries (${language})`,
      )
    }

    // ② 项目配置弹窗的 TypeScript 分组（只保留工具链字段）。
    scoped.inject(['devtoolsProjectConfigGroups'], (withGroups) => {
      withGroups.effect(
        () => withGroups.devtoolsProjectConfigGroups.register(TYPESCRIPT_PROJECT_CONFIG_GROUP),
        'dsh-devtools-lang-typescript: project config group',
      )
    })
  })
  await ui
}
