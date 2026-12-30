/**
 * Vue 插件的**客户端半**（W7：v2-only）。
 *
 * 注册内容：
 * 1. 8 种宿主内置语言的字典 + v2 编辑器语言贡献（`devtoolsEditorLanguages`）；
 * 2. 运行锚点 detector：Vue 项目 package.json 的 dev/serve/start/dev:* 脚本行。
 *
 * v1 语言服务状态文案 / 图标注册已随 W7 删除；壳（workbench）缺席时动态 inject
 * 静默执行，宿主能力照常。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { RunAnchorDetectorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'
import { EXTRA_LOCALES, installLocale, NS as LOCALE_NS, en as localeEn, zh as localeZh } from './locale/index.js'
import { vueRunAnchors } from '../anchors.js'
import { registerVueEditorLanguage } from './editor-language.js'
import type { VueEditorLanguageRegistry } from './editor-language.js'

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-lang-vue'

/** 静态依赖门：客户端根必须挂好 remote 命名空间服务（与其它语言插件同口径）。 */
export const inject = ['remote']

/**
 * 挂载客户端半。
 *
 * @param ctx - 客户端根上下文。
 */
export async function apply(ctx: Context): Promise<void> {
  // Language Platform v2 编辑器语言面（可选）：平台包缺席时 inject 回调静默不执行，
  // Vue 的运行/语言服务旧路径照常工作。
  ctx.inject(['devtoolsEditorLanguages'], (withLanguages) => {
    const scope = withLanguages as unknown as {
      devtoolsEditorLanguages?: VueEditorLanguageRegistry
      get?: (name: string) => unknown
    }
    const registry =
      scope.devtoolsEditorLanguages ??
      (typeof scope.get === 'function'
        ? (scope.get('devtoolsEditorLanguages') as VueEditorLanguageRegistry | undefined)
        : undefined)
    if (registry === undefined) return
    withLanguages.effect(
      () => registerVueEditorLanguage(registry),
      'dsh-ide-lang-vue: editor language contribution',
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
          id: 'vue',
          detect: ({ file, text }) => vueRunAnchors(file, text),
        }),
      'dsh-ide-lang-vue: run anchor detector',
    )
  })

  const ui = ctx.inject(['locale'], (scoped) => {
    // ① 文案：注册本插件的字典，并把 `t()` 绑到 locale 服务上。
    installLocale(scoped.locale)
    scoped.effect(
      () => scoped.locale.register(LOCALE_NS, { zh: localeZh, en: localeEn }),
      'dsh-devtools-lang-vue: dictionaries',
    )
    for (const [language, dictionary] of EXTRA_LOCALES) {
      scoped.effect(
        () => scoped.locale.register(LOCALE_NS, language, dictionary),
        `dsh-devtools-lang-vue: dictionaries (${language})`,
      )
    }

  })
  await ui
}
