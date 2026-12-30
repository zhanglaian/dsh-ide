/**
 * 客户端文案的**装配点**：注册命名空间 + 给全包一个 `t()`。
 *
 * ## 为什么 `t()` 是模块级的
 *
 * `sidebar.panellist` 的 `label` 是提交给平台的一个 thunk（`() => t('nav')`）——
 * 逐层传 `t` 没法传到这里。而且 thunk 每次读取都要取**当前**语言的词，所以它必须
 * 是模块级的、不能把结果缓存进常量（缓存了切语言就不跟着变）。
 *
 * 组件里的 `t` 则是框架注入的（注册时声明 `locale: NS`，平台把绑定过的 `t` 挂到
 * props 上），两种取词方式共用同一份字典。
 *
 * ## 兜底
 *
 * `installLocale()` 没跑过（locale 服务缺席、或单测里直接 import 组件）时
 * `t()` 退回 `zh`。
 *
 * ## 键位风格
 *
 * 键是**扁平的点分字符串**，平台的 `t()` 收的就是完整键名，不做嵌套解析。
 */
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
// 宿主内置的另外六种语言：每个语言一个纯对象文件（键集与 zh 完全一致，由生成脚本写入）。
// 这里只做导入 / 键位对账 / 注册表，**不改译文**。
import { ja as jaDict } from './ja.js'
import { es as esDict } from './es.js'
import { fr as frDict } from './fr.js'
import { de as deDict } from './de.js'
import { ru as ruDict } from './ru.js'
import { pt as ptDict } from './pt.js'

/** 本插件在 locale 服务里占的命名空间。 */
export const NS = 'ideConfig'

/**
 * 全部中文文案（也是键位联合的来源）。
 *
 * ★ 这里只有**外壳自己**的词：导航项、页面标题/说明、空态、节状态与写入动作。
 *   域、节与设置行的文案由贡献方在自己的命名空间里给（键名在登记簿里），本包不替
 *   它们写。
 */
export const zh = {
  nav: 'IDE 配置',
  title: 'IDE 配置',
  empty: '还没有可配置项',
  emptyHint: '装好一个开发工具插件后，它的配置会自动出现在这里。',
  domains: '设置分类',
  sections: '配置节',
  'group.base': '基础',
  'group.extensions': '扩展',
  'tutorial.label': '扩展安装教程',
  'tutorial.open': '打开扩展安装教程（在新标签页打开）',
  expand: '展开 {label}',
  collapse: '折叠 {label}',
  'search.label': '搜索设置',
  'search.placeholder': '搜索设置、说明或当前值',
  'search.clear': '清除搜索',
  'search.count': '找到 {count} 项设置',
  'search.resultsLabel': '“{query}”的搜索结果',
  'search.emptyTitle': '没有找到匹配的设置',
  'search.emptyHint': '换一个关键词，或直接浏览左侧分类。',
  'search.openSection': '查看这一节的设置',
  sectionLoading: '正在读取……',
  sectionUnavailable: '这一节不可用',
  sectionError: '这一节读取失败',
  sectionEmpty: '这一节没有可配置项',
  retry: '重试',
  reload: '需重启',
  modified: '已修改',
  reset: '恢复默认',
  resetSection: '整节恢复默认',
  secretSet: '已设置',
  secretUnset: '未设置',
  writeFailed: '保存失败：{reason}',

  // ── DSH Remote 下载入口（侧栏、永久开关） ──────────────────────
  'promo.dismissHint': '1 天内不再显示',
  'sidebarPromo.label': 'DSH Remote 下载入口',
  'sidebarPromo.railOpen': '下载 DSH Remote 客户端',
  'sidebarPromo.open': '下载客户端：DSH Remote（在新标签页打开）',
  'sidebarPromo.download': '下载客户端',
  'sidebarPromo.settings': 'DSH Remote 下载入口设置',
  'promoSettings.title': 'DSH Remote 下载入口',
  'promoSettings.desc': '控制侧栏和「远程接入」下方的官方应用下载入口。',
  'promoSettings.show': '显示下载入口',
  'promoSettings.hint': '关闭后永久隐藏；「隐藏 1 天」只会暂停显示。',
  'promoSettings.restore': '之后可在「账号与远程」里重新开启。',
  'promoSettings.hideToday': '隐藏 1 天',
  'promoSettings.close': '关闭',
  'promoSection.title': 'DSH Remote 客户端',
  'promoSection.label': '显示 DSH Remote 下载入口',
  'promoSection.tagline': '多台开发机，一个窗口连起来。',
  'promoSection.hint': '在侧栏和「远程接入」下方显示下载入口。关闭开关会永久隐藏；「隐藏 1 天」只会暂停显示。',
  'promoSection.download': '下载 DSH Remote',
  'promoSection.openDownload': '下载 DSH Remote（在新标签页打开）',
  'promoSection.stateShown': '已显示',
  'promoSection.stateHidden': '已隐藏',
  'promoSection.stateSnoozed': '已暂停 1 天',

  // ── 开源与客户端（账号与远程底部） ────────────────────────────────
  'community.title': '开源与客户端',
  'community.githubTitle': 'DSH IDE 已在 GitHub 开源',
  'community.githubDesc': '编辑器、Git、运行与语言服务，都在这里开放源码。给项目一颗 Star，让更多开发者发现它。',
  'community.githubStar': '在 GitHub 上 Star',
  'community.githubStarLabel': '在 GitHub 上 Star（在新标签页打开）',
  'community.githubSource': '查看源码',
  'community.githubSourceLabel': '查看源码（在新标签页打开）',

  // ── 账号与远程（原首页，放在基础目录第一位） ──────────────────
  'home.group': '账号与远程',
  'home.description': '登录账号、开启远程接入，以及查看站点消息。',
  'home.title': 'DSH 开发工具',
  'home.tagline': '把 IDE 搬进 DSH：文件树、编辑器、Git、启动管理、语言服务与远程接入。',
  valueEmpty: '—',
} as const

/** 字典的键位联合。`LocaleNamespaceMap` 收的就是它。 */
export type IdeConfigLocaleKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** IDE 配置页的界面文案。 */
    'ideConfig': IdeConfigLocaleKey
  }
}

/** 全部英文文案；缺一条键就编译不过。 */
export const en: Record<IdeConfigLocaleKey, string> = {
  nav: 'IDE Config',
  title: 'IDE Config',
  empty: 'Nothing to configure yet',
  emptyHint: 'Once a developer-tools plugin is installed, its settings show up here automatically.',
  domains: 'Setting categories',
  sections: 'Sections',
  'group.base': 'Core',
  'group.extensions': 'Extensions',
  'tutorial.label': 'Extension installation guide',
  'tutorial.open': 'Open the extension installation guide (opens in a new tab)',
  expand: 'Expand {label}',
  collapse: 'Collapse {label}',
  'search.label': 'Search settings',
  'search.placeholder': 'Search settings, descriptions or values',
  'search.clear': 'Clear search',
  'search.count': '{count} settings found',
  'search.resultsLabel': 'Search results for “{query}”',
  'search.emptyTitle': 'No matching settings',
  'search.emptyHint': 'Try another keyword or browse the categories on the left.',
  'search.openSection': 'Open this section’s settings',
  sectionLoading: 'Loading…',
  sectionUnavailable: 'This section is unavailable',
  sectionError: 'This section failed to load',
  sectionEmpty: 'Nothing to configure in this section',
  retry: 'Retry',
  reload: 'Restart required',
  modified: 'Modified',
  reset: 'Reset to default',
  resetSection: 'Reset section to defaults',
  secretSet: 'Set',
  secretUnset: 'Not set',
  writeFailed: 'Save failed: {reason}',

  'promo.dismissHint': 'Hidden for 1 day',
  'sidebarPromo.label': 'DSH Remote download entry',
  'sidebarPromo.railOpen': 'Download the DSH Remote desktop app',
  'sidebarPromo.open': 'Download desktop app: DSH Remote (opens in a new tab)',
  'sidebarPromo.download': 'Download desktop app',
  'sidebarPromo.settings': 'DSH Remote download entry settings',
  'promoSettings.title': 'DSH Remote download entry',
  'promoSettings.desc': 'Controls the official app download entry in the sidebar and under Remote access.',
  'promoSettings.show': 'Show download entry',
  'promoSettings.hint': 'Turning this off hides it permanently. “Hide for 1 day” only pauses it.',
  'promoSettings.restore': 'You can turn it back on later in Account & remote.',
  'promoSettings.hideToday': 'Hide for 1 day',
  'promoSettings.close': 'Close',
  'promoSection.title': 'DSH Remote client',
  'promoSection.label': 'Show the DSH Remote download entry',
  'promoSection.tagline': 'Many dev machines, one window.',
  'promoSection.hint': 'Shown in the sidebar and under Remote access. Turning the switch off hides it permanently; “Hide for 1 day” only pauses it.',
  'promoSection.download': 'Download DSH Remote',
  'promoSection.openDownload': 'Download DSH Remote (opens in a new tab)',
  'promoSection.stateShown': 'Shown',
  'promoSection.stateHidden': 'Hidden',
  'promoSection.stateSnoozed': 'Paused for 1 day',

  // ── Open source & client (bottom of Account & remote) ───────────────
  'community.title': 'Open source & client',
  'community.githubTitle': 'DSH IDE is open source on GitHub',
  'community.githubDesc': 'Editor, Git, run and language services — all open source here. Give the project a star to help more developers find it.',
  'community.githubStar': 'Star on GitHub',
  'community.githubStarLabel': 'Star on GitHub (opens in a new tab)',
  'community.githubSource': 'View source',
  'community.githubSourceLabel': 'View source (opens in a new tab)',

  // ── Account & remote (formerly Home; now first in Core) ──
  'home.group': 'Account & remote',
  'home.description': 'Sign in, enable remote access, and read site messages.',
  'home.title': 'DSH Devtools',
  'home.tagline': 'An IDE inside DSH: file tree, editor, Git, launch management, language services and remote access.',
  valueEmpty: '—',
}

/**
 * 键位对账：`T` 的键集必须与 {@link zh} **完全相等**。
 *
 * `Record<Key, string>` 只能拦住「缺键」；多出来的键在结构类型下是合法的，会
 * 悄悄躺进字典、永远不会被用到。这里把「多键」也变成编译错误。
 */
type SameKeySet<T> = [keyof T] extends [IdeConfigLocaleKey]
  ? [IdeConfigLocaleKey] extends [keyof T]
    ? unknown
    : never
  : never

/** 宿主内置的另外六种语言（缺一条 / 多一条键都是编译错误，与 {@link en} 同一套约束）。 */
export const ja: Record<IdeConfigLocaleKey, string> & SameKeySet<typeof jaDict> = jaDict
export const es: Record<IdeConfigLocaleKey, string> & SameKeySet<typeof esDict> = esDict
export const fr: Record<IdeConfigLocaleKey, string> & SameKeySet<typeof frDict> = frDict
export const de: Record<IdeConfigLocaleKey, string> & SameKeySet<typeof deDict> = deDict
export const ru: Record<IdeConfigLocaleKey, string> & SameKeySet<typeof ruDict> = ruDict
export const pt: Record<IdeConfigLocaleKey, string> & SameKeySet<typeof ptDict> = ptDict

/** 新增语言的 id；顺序固定与宿主语言列表一致（ja, es, fr, de, ru, pt）。 */
export type ExtraLocaleId = 'ja' | 'es' | 'fr' | 'de' | 'ru' | 'pt'

/**
 * 新语言字典表：`client/index.tsx` 按这个顺序逐个
 * `locale.register(NS, language, dictionary)`（每种语言一个 `ctx.effect`）。
 */
export const EXTRA_LOCALES: readonly (readonly [ExtraLocaleId, Record<IdeConfigLocaleKey, string>])[] = [
  ['ja', ja],
  ['es', es],
  ['fr', fr],
  ['de', de],
  ['ru', ru],
  ['pt', pt],
]

/** 当前生效的翻译函数；`installLocale()` 之前是 undefined。 */
let bound: ((key: IdeConfigLocaleKey, params?: Record<string, unknown>) => string) | undefined

/**
 * 把 locale 服务绑上来（在 client 入口 `apply()` 里调一次）。
 * @param runtime - 客户端 locale 服务。
 */
export function installLocale(runtime: LocaleRuntime): void {
  bound = runtime.bind(NS)
}

/**
 * 取一条文案。
 *
 * ⚠️ 不要在模块顶层把结果存进常量 —— 那样语言切换后不会更新（`label` thunk
 * 每次读取都必须取到当前语言）。
 * @param key - 字典键（拼错是编译错误）。
 * @param params - `{name}` 模板参数。
 * @returns 当前语言下的文案。
 */
export function t(key: IdeConfigLocaleKey, params?: Record<string, unknown>): string {
  if (bound === undefined) return zh[key]
  return bound(key, params)
}
