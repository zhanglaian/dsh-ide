/**
 * 客户端文案的**装配点**：注册命名空间 + 给全包一个 `t()`。
 *
 * 设计与 `dsh-ide-git` 的同名文件完全一致（那边注释更详细，这里不重复），
 * 只差命名空间是 `devtools-runs`、字典是启动管理那几个文件。
 */
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { en as panelEn, zh as panelZh } from './panel.js'
import { en as liveEn, zh as liveZh } from './live.js'
import { en as logsEn, zh as logsZh } from './logs.js'
import { en as settingsEn, zh as settingsZh } from './settings.js'
import { en as domainEn, zh as domainZh } from './domain.js'
import { en as tabEn, zh as tabZh } from './tab.js'
import { en as terminalEn, zh as terminalZh } from './terminal.js'
import { en as promptEn, zh as promptZh } from './prompt.js'
import { en as sectionEn, zh as sectionZh } from './section.js'
// v3「运行配置」面板的文案（和 v2 的 `panel.*` 分开，理由见 `rc.ts` 文件头）
import { en as rcEn, zh as rcZh } from './rc.js'
// 票 06：控制台槽位（右键菜单 + 空态）的文案
import { en as consoleEn, zh as consoleZh } from './console.js'
// 票 02：服务窗口动作 + 全局快捷键的文案
import { en as entriesEn, zh as entriesZh } from './entries.js'
// 票 20：环境清单里核心检查的文案（其它检查由各自插件注册）
// pass3 票 01：会话视图（会话页签 / 视图页签 / 状态点 / 空态）的文案
import { en as sessionEn, zh as sessionZh } from './session.js'
// run-failure-and-diagnostics 票 01：启动尝试 / 启动失败的文案
import { en as launchEn, zh as launchZh } from './launch.js'
// Tests 工具窗（发现 / 运行 / 取消 / 输出 / 状态）
import { en as testsEn, zh as testsZh } from './tests.js'
// 宿主 0.2.2 起内置的另外六种语言：每个语言一个纯对象文件（键集与 zh 完全一致，
// 由生成脚本写入）。这里只做导入 / 键位对账 / 注册表，**不改译文**。
import { ja as jaDict } from './ja.js'
import { es as esDict } from './es.js'
import { fr as frDict } from './fr.js'
import { de as deDict } from './de.js'
import { ru as ruDict } from './ru.js'
import { pt as ptDict } from './pt.js'

/** 本插件在 locale 服务里占的命名空间。 */
export const NS = 'devtools-runs'

/** 全部中文文案（也是键位联合的来源）。 */
export const zh = {
  ...panelZh,
  ...liveZh,
  ...logsZh,
  ...settingsZh,
  ...domainZh,
  ...tabZh,
  ...terminalZh,
  ...promptZh,
  ...sectionZh,
  ...rcZh,
  ...consoleZh,
  ...entriesZh,
  ...sessionZh,
  ...launchZh,
  ...testsZh,
}

/** 字典的键位联合（见 `dsh-ide-git/src/client/locale/index.ts` 的说明）。 */
export type RunsLocaleKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** 开发工具 · 启动管理的界面文案。 */
    'devtools-runs': RunsLocaleKey
  }
}

/** 全部英文文案；缺一条键就编译不过。 */
export const en: Record<RunsLocaleKey, string> = {
  ...panelEn,
  ...liveEn,
  ...logsEn,
  ...settingsEn,
  ...domainEn,
  ...tabEn,
  ...terminalEn,
  ...promptEn,
  ...sectionEn,
  ...rcEn,
  ...consoleEn,
  ...entriesEn,
  ...sessionEn,
  ...launchEn,
  ...testsEn,
}

/**
 * 键位对账：`T` 的键集必须与 {@link zh} **完全相等**。
 *
 * `Record<Key, string>` 只能拦住「缺键」；多出来的键在结构类型下是合法的，会
 * 悄悄躺进字典、永远不会被用到。这里把「多键」也变成编译错误：
 * 键集相等 → `unknown`（与 `Record` 相交后毫无影响）；不等 → `never`。
 */
type SameKeySet<T> = [keyof T] extends [RunsLocaleKey]
  ? [RunsLocaleKey] extends [keyof T]
    ? unknown
    : never
  : never

/**
 * 宿主内置的另外六种语言（zh / en 之外）。
 *
 * 每份字典都用 `Record<Key, string> & SameKeySet<…>` 收口：**缺一条 / 多一条键都是
 * 编译错误**，和 {@link en} 同一套约束。译文由生成脚本写入，这里不手改。
 */
export const ja: Record<RunsLocaleKey, string> & SameKeySet<typeof jaDict> = jaDict
export const es: Record<RunsLocaleKey, string> & SameKeySet<typeof esDict> = esDict
export const fr: Record<RunsLocaleKey, string> & SameKeySet<typeof frDict> = frDict
export const de: Record<RunsLocaleKey, string> & SameKeySet<typeof deDict> = deDict
export const ru: Record<RunsLocaleKey, string> & SameKeySet<typeof ruDict> = ruDict
export const pt: Record<RunsLocaleKey, string> & SameKeySet<typeof ptDict> = ptDict

/** 新增语言的 id；顺序固定与宿主语言列表一致（ja, es, fr, de, ru, pt）。 */
export type ExtraLocaleId = 'ja' | 'es' | 'fr' | 'de' | 'ru' | 'pt'

/**
 * 新语言字典表：`client/index.tsx` 按这个顺序逐个
 * `locale.register(NS, language, dictionary)`（每种语言一个 `ctx.effect`）。
 */
export const EXTRA_LOCALES: readonly (readonly [ExtraLocaleId, Record<RunsLocaleKey, string>])[] = [
  ['ja', ja],
  ['es', es],
  ['fr', fr],
  ['de', de],
  ['ru', ru],
  ['pt', pt],
]

/** 当前生效的翻译函数；`installLocale()` 之前是 undefined。 */
let bound: ((key: RunsLocaleKey, params?: Record<string, unknown>) => string) | undefined
let boundRuntime: LocaleRuntime | undefined

/**
 * 把 locale 服务绑上来（在 client 入口 `apply()` 里调一次）。
 * @param runtime - 客户端 locale 服务。
 */
export function installLocale(runtime: LocaleRuntime): void {
  bound = runtime.bind(NS)
  boundRuntime = runtime
}

/**
 * 解析宿主 / 模板给的界面文本（普通字符串或 `{ en, zh… }` 映射）。
 * 未安装 locale 时优先中文，其次英文；已安装时交给平台按当前语言回退。
 * @param value - 模板或核心提供的文本。
 * @returns 当前语言下的一句话。
 */
export function localized(value: string | { readonly en: string; readonly [locale: string]: string }): string {
  if (typeof value === 'string') return value
  if (boundRuntime !== undefined) return boundRuntime.resolveText(value)
  return value.zh ?? value.en
}

/**
 * 取一条文案。
 * @param key - 字典键（拼错是编译错误）。
 * @param params - `{name}` 模板参数。
 * @returns 当前语言下的文案。
 */
export function t(key: RunsLocaleKey, params?: Record<string, unknown>): string {
  if (bound === undefined) return zh[key]
  return bound(key, params)
}

/**
 * 把宿主给的**能力原因 key**（契约里的普通字符串）翻成当前语言的一句话。
 *
 * 配置能力契约（`ConfigCapabilityItem.reasonKey`）由 `shared` 定义，不能依赖本包
 * 字典的键位联合，所以这里在边界做一次收窄：认识的 key 走 {@link t}；不认识的
 * （旧宿主 / 更新版本宿主给了本客户端还没有的 key）原样显示 —— 显示原始 key
 * 总比空白好，而且一眼能看出是版本不一致。
 *
 * @param reasonKey - 宿主 `reasonKey`。
 * @returns 可渲染的原因。
 */
export function capabilityReasonOf(reasonKey: string): string {
  return Object.hasOwn(zh, reasonKey) ? t(reasonKey as RunsLocaleKey) : reasonKey
}
