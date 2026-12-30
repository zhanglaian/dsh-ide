/**
 * Python 插件的**客户端半**（W7：v2-only）。
 *
 * 注册内容：
 * 1. 8 种宿主内置语言的字典 + v2 编辑器语言贡献（`devtoolsEditorLanguages`）；
 * 2. 项目配置弹窗里的 Python 分组：只有 `python` 工具链字段（v1 语言服务项目字段 /
 *    状态文案 / 状态图标已随 W7 删除）；
 * 3. 运行锚点 detector：`.py` 文件的 gutter ▶ 位置。
 *
 * 壳（workbench）缺席时动态 inject 静默执行，Python 宿主能力照常。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { RunAnchorDetectorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'
import { EXTRA_LOCALES, installLocale, NS as LOCALE_NS, en as localeEn, zh as localeZh } from './locale/index.js'
import { pythonRunAnchors } from '../anchors.js'
import { registerPythonEditorLanguage } from './editor-language.js'
import type { PythonEditorLanguageRegistry } from './editor-language.js'

/** 项目配置弹窗的语言分组（本地结构类型；不再 import v1 shared/language）。 */
interface ProjectConfigGroup {
  readonly languageId: string
  readonly label: string
  readonly toolchains: readonly string[]
  readonly env: boolean
  readonly runDefaults: boolean
}

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-lang-python'

/** 静态依赖门：客户端根必须挂好 remote 命名空间服务。 */
export const inject = ['remote']

declare module '@deepseek-ai/cordis' {
  interface Context {
    devtoolsProjectConfigGroups: {
      register(group: ProjectConfigGroup): () => void
    }
  }
}

/** Python 在项目配置弹窗里的分组。 */
const PYTHON_PROJECT_CONFIG_GROUP: ProjectConfigGroup = {
  languageId: 'python',
  label: 'Python',
  // 0.6 工具链字段：`toolchain.python` 存解释器路径（项目覆盖），解析链不变。
  toolchains: ['python'],
  env: true,
  runDefaults: true,
}

/**
 * 挂载客户端半。
 * @param ctx - 客户端根上下文。
 */
export async function apply(ctx: Context): Promise<void> {
  // Language Platform v2 编辑器语言面（可选）：平台包缺席时 inject 回调静默不执行，
  // Python 的运行/调试/语言服务旧路径照常工作。
  ctx.inject(['devtoolsEditorLanguages'], (withLanguages) => {
    const scope = withLanguages as unknown as {
      devtoolsEditorLanguages?: PythonEditorLanguageRegistry
      get?: (name: string) => unknown
    }
    const registry =
      scope.devtoolsEditorLanguages ??
      (typeof scope.get === 'function'
        ? (scope.get('devtoolsEditorLanguages') as PythonEditorLanguageRegistry | undefined)
        : undefined)
    if (registry === undefined) return
    withLanguages.effect(
      () => registerPythonEditorLanguage(registry),
      'dsh-ide-lang-python: editor language contribution',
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
          id: 'python',
          detect: ({ file, text }) => pythonRunAnchors(file, text),
        }),
      'dsh-ide-lang-python: run anchor detector',
    )
  })

  const ui = ctx.inject(['locale'], (scoped) => {
    // ① 文案：注册本插件的字典，并把 `t()` 绑到 locale 服务上。
    installLocale(scoped.locale)
    scoped.effect(
      () => scoped.locale.register(LOCALE_NS, { zh: localeZh, en: localeEn }),
      'dsh-devtools-lang-python: dictionaries',
    )
    for (const [language, dictionary] of EXTRA_LOCALES) {
      scoped.effect(
        () => scoped.locale.register(LOCALE_NS, language, dictionary),
        `dsh-devtools-lang-python: dictionaries (${language})`,
      )
    }

    // ② 项目配置弹窗的 Python 分组（只保留工具链字段）。
    scoped.inject(['devtoolsProjectConfigGroups'], (withGroups) => {
      withGroups.effect(
        () => withGroups.devtoolsProjectConfigGroups.register(PYTHON_PROJECT_CONFIG_GROUP),
        'dsh-devtools-lang-python: project config group',
      )
    })
  })
  await ui
}
