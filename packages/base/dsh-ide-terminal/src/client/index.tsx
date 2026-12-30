/**
 * `dsh-ide-terminal` 的客户端半：接管右侧栏的 `terminal` 页签。
 *
 * ## 它注册了什么
 *
 * 1. **页签类型**（`sidebarRightTabs.register`）：`kind` 与平台内置终端相同
 *    （`terminal`），`priority: 'extension'` —— 注册表里「extension 顶掉 builtin」是
 *    明文契约（见 `dsh-client-ui-sidebar-right` 的 `contract/slots.d.ts`），这也是
 *    仓库里 `dsh-ide-files` 接管内置 `files` 的同一条路。
 * 2. **正文**（`sidebar.right.pane.tab`，key = 本包 id）；
 * 3. **页签标题**（`sidebar.right.pane.tab.title`）；
 * 4. **引导页卡片**（`sidebar.right.tab.guide.entry`）。
 *
 * 页签的**生命周期**仍然由平台负责：关闭时平台终端注册的 close handler 按 kind
 * `terminal` 关掉宿主的 PTY（`ctx.webTerminals.close`），`retainTabs` 也按 kind
 * 保活 —— 我们接管的是「画什么」，不是「终端进程归谁管」。
 *
 * ## 依赖门
 *
 * 静态 inject 只写四个**必有**的服务：`slots` / `locale` / `sidebarRight` /
 * `sidebarRightTabs`。终端服务（`webTerminals`）和主题（`theme`）**不能**写进
 * inject：前者是可选的（没有它正文显示提示，插件仍要加载），后者缺了就走兜底值。
 * 两者都在**注册时**用 `ctx.get()` 再探一次，而不是在 apply 里读一次就记住 ——
 * 平台插件和我们同批加载，没有顺序保证。
 */
import type { Context } from '@deepseek-ai/cordis'
// 纯类型导入：拉进各服务的模块增强（`slots` / `locale` / `sidebarRight` / `sidebarRightTabs`）。
import { PluginArtworkTerminal } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { TerminalGuide } from './guide.js'
import { createGuideInjection, createTerminalInjection, getTerminals } from './injection.js'
import { en as localeEn, EXTRA_LOCALES, installLocale, NS as LOCALE_NS, t, zh as localeZh } from './locale/index.js'
import { TerminalBody } from './terminal/body.js'
import { TerminalTitle } from './title.js'

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-terminal'

/** 静态依赖门（见文件头）。 */
export const inject = ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs']

/** 页签类型的 id。**必须唯一**，用包名最省心（slot 注册的 key 也是它）。 */
const TAB_ID = '@zhangzhian/dsh-ide-terminal'

/** 接管的 kind（平台内置终端的 discriminator）。 */
const TAB_KIND = 'terminal'

/** 引导页里本卡片的排序（平台终端是 20；我们接替它，保持同一位置）。 */
const GUIDE_ORDER = 20

/**
 * 挂载客户端半。
 *
 * @param ctx - 客户端根上下文。
 */
export function apply(ctx: Context): void {
  const ui = ctx.inject(['slots', 'locale', 'sidebarRight', 'sidebarRightTabs'], (scoped) => {
    installLocale(scoped.locale)
    scoped.effect(
      () => scoped.locale.register(LOCALE_NS, { zh: localeZh, en: localeEn }),
      'dsh-devtools-terminal: locale',
    )
    // 宿主内置的另外六种语言（DSH 0.2.2 起：zh/en/ja/es/fr/de/ru/pt）——
    // 语言定义由宿主负责，插件只需按语言补自己的命名空间字典。
    // 两参数形式只收 zh/en；这里用 `register(ns, locale, dict)` 单语言形式，
    // 每种语言一个 effect，卸载时各自释放。顺序见 `EXTRA_LOCALES`。
    for (const [language, dictionary] of EXTRA_LOCALES) {
      scoped.effect(
        () => scoped.locale.register(LOCALE_NS, language, dictionary),
        `dsh-devtools-terminal: locale (${language})`,
      )
    }

    /**
     * 正文/标题的注入面。
     *
     * ⚠️ 必须在**注册时**造，不能提到外面：`ctx.inject` 的回调跑起来时
     * `sidebarRight` 才就位；而 `inject` 回调里的 `ctx.get('webTerminals')`
     * 是每次渲染调用时再探的（见 `injection.ts`）。
     */
    const injectFace = createTerminalInjection(scoped as unknown as Context)

    // ① 页签类型：extension 顶掉内置 terminal。
    scoped.effect(
      () =>
        scoped.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          multiple: true,
          // `extension` 是最高优先级带：同 kind 里它赢，内置终端在我们卸载后恢复。
          priority: 'extension',
          title: () => t('title'),
          guide: [
            {
              id: TAB_ID,
              order: GUIDE_ORDER,
              title: () => t('new'),
              description: () => t('description'),
              // 图标给平台插画：即使我们的引导卡组件没加载（插件半途失败），退回
              // 平台自带卡片时也不会画一个占位方块，和旁边「文件」「Git」卡一致。
              icon: PluginArtworkTerminal,
            },
          ],
        }),
      'dsh-devtools-terminal: tab type',
    )

    // ② 正文。
    scoped.effect(
      () =>
        scoped.slots.inject('sidebar.right.pane.tab', () =>
          scoped.slots.register(
            { name: 'sidebar.right.pane.tab', key: TAB_ID, inject: injectFace },
            TerminalBody,
          ),
        ),
      'dsh-devtools-terminal: body',
    )

    // ③ 标题。
    scoped.effect(
      () =>
        scoped.slots.inject('sidebar.right.pane.tab.title', () =>
          scoped.slots.register(
            { name: 'sidebar.right.pane.tab.title', key: TAB_ID, inject: injectFace },
            TerminalTitle,
          ),
        ),
      'dsh-devtools-terminal: title',
    )

    // ④ 引导页卡片。注入面在渲染时按会话求值：宿主 shell 服务在，卡片才带 Shell 下拉菜单。
    scoped.effect(
      () =>
        scoped.slots.inject('sidebar.right.tab.guide.entry', () =>
          scoped.slots.register(
            {
              name: 'sidebar.right.tab.guide.entry',
              key: TAB_ID,
              inject: (sessionId) => createGuideInjection(scoped as unknown as Context, sessionId),
            },
            TerminalGuide,
          ),
        ),
      'dsh-devtools-terminal: guide',
    )

    // 终端服务缺席时留一条能查的日志：正文会有提示，但 `console` 里得看得出原因。
    if (getTerminals(scoped as unknown as Context) === undefined) {
      console.warn('[devtools-terminal] 没有 webTerminals 服务：终端正文会显示「不可用」')
    }
  })
  void ui
}

/**
 * 页签 id（导出给测试/调试用）。
 */
export { TAB_ID, TAB_KIND }
