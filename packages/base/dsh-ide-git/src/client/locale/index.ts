/**
 * 客户端文案的**装配点**：注册命名空间 + 给全包一个 `t()`。
 *
 * ## 为什么不给插件加语言设置项
 *
 * 语言由 DSH 统一管（设置 → 通用 → 语言），插件只注册字典、跟随 `ctx.locale`。
 * 所以这里**没有**任何偏好存储、没有 selector、没有配置项。
 *
 * ## 为什么字典拆成好几个文件
 *
 * 一个 `zh` 对象装 400 多条文案会变成一个没人愿意滚的文件。这里按界面区域拆
 * （`panel` / `dialog` / `graph` / …），每个文件导出自己那一块 `zh` / `en`，
 * 本文件把它们摊平成一个字典。键前缀 = 文件名，所以两个文件的键**不会撞**。
 *
 * ## 为什么 `t()` 是模块级的，而不是逐层传 prop
 *
 * 平台给的两条路都能用：`ctx.locale.bind(ns)`（稳定身份，可当 prop 传）和槽注册
 * 时声明 `locale: ns`（框架把 `t` 注进组件 props）。这里两条都不用，理由是
 * **文案出现在组件之外**：`state.ts` 的页签标题、`graph.ts` 的纯函数、各处的
 * 错误串都是非 React 代码，逐层传 `t` 得改掉几十个函数签名。
 *
 * 那语言切换时会不会不刷新？不会：`dsh-client-ui-renderer` 的每个 outlet 都
 * `useLocaleRevision(host.locale)`（"Every outlet re-renders on a locale switch"），
 * 而本插件所有的 UI 都挂在槽 outlet 下面 —— 切语言 → outlet 重渲染 → 整棵子树
 * 重渲染 → 模块级 `t()` 重新取词。注册表里的 thunk（页签标题、guide）同理。
 *
 * ⚠️ 但**别**把 `t()` 的结果缓存进模块级变量（除了确实与语言无关的），
 *    那正是"切了语言还是旧词"的来源。
 *
 * ## 兜底
 *
 * `installLocale()` 没跑过（locale 服务缺席、或单测里直接 import 组件）时，
 * `t()` 退回 `zh` —— 也就是本插件原来的行为，中文用户零变化。
 */
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { GitFailureKind } from '../../contract.js'
import { en as domainEn, zh as domainZh } from './domain.js'
import { en as panelEn, zh as panelZh } from './panel.js'
import { en as dialogEn, zh as dialogZh } from './dialog.js'
import { en as graphEn, zh as graphZh } from './graph.js'
import { en as diffEn, zh as diffZh } from './diff.js'
import { en as uiEn, zh as uiZh } from './ui.js'
import { en as stateEn, zh as stateZh } from './state.js'
import { en as settingsEn, zh as settingsZh } from './settings.js'
import { en as tabEn, zh as tabZh } from './tab.js'
import { en as failureEn, zh as failureZh } from './failure.js'
// 宿主 0.2.2 起内置的另外六种语言：每个语言一个纯对象文件（键集与 zh 完全一致，
// 由生成脚本写入）。这里只做导入 / 键位对账 / 注册表，**不改译文**。
import { ja as jaDict } from './ja.js'
import { es as esDict } from './es.js'
import { fr as frDict } from './fr.js'
import { de as deDict } from './de.js'
import { ru as ruDict } from './ru.js'
import { pt as ptDict } from './pt.js'

/** 本插件在 locale 服务里占的命名空间。 */
export const NS = 'devtools-git'

/** 全部中文文案（也是键位联合的来源）。 */
export const zh = {
  ...panelZh,
  ...dialogZh,
  ...graphZh,
  ...diffZh,
  ...uiZh,
  ...stateZh,
  ...settingsZh,
  ...tabZh,
  ...failureZh,
  ...domainZh,
}

/**
 * 字典的键位联合。
 *
 * `LocaleNamespaceMap` 收的就是它 —— 于是 `register()` 会检查 `zh` / `en`
 * 的键位**完全一致**（少一条、多一条都是编译错误），`t()` 也会检查实参不是
 * 拼错的键。
 */
export type GitLocaleKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** 开发工具 · Git 的界面文案。 */
    'devtools-git': GitLocaleKey
  }
}

/** 全部英文文案；缺一条键就编译不过。 */
export const en: Record<GitLocaleKey, string> = {
  ...panelEn,
  ...dialogEn,
  ...graphEn,
  ...diffEn,
  ...uiEn,
  ...stateEn,
  ...settingsEn,
  ...tabEn,
  ...failureEn,
  ...domainEn,
}

/**
 * 键位对账：`T` 的键集必须与 {@link zh} **完全相等**。
 *
 * `Record<Key, string>` 只能拦住「缺键」；多出来的键在结构类型下是合法的，会
 * 悄悄躺进字典、永远不会被用到。这里把「多键」也变成编译错误：
 * 键集相等 → `unknown`（与 `Record` 相交后毫无影响）；不等 → `never`。
 */
type SameKeySet<T> = [keyof T] extends [GitLocaleKey]
  ? [GitLocaleKey] extends [keyof T]
    ? unknown
    : never
  : never

/**
 * 宿主内置的另外六种语言（zh / en 之外）。
 *
 * 每份字典都用 `Record<Key, string> & SameKeySet<…>` 收口：**缺一条 / 多一条键都是
 * 编译错误**，和 {@link en} 同一套约束。译文由生成脚本写入，这里不手改。
 */
export const ja: Record<GitLocaleKey, string> & SameKeySet<typeof jaDict> = jaDict
export const es: Record<GitLocaleKey, string> & SameKeySet<typeof esDict> = esDict
export const fr: Record<GitLocaleKey, string> & SameKeySet<typeof frDict> = frDict
export const de: Record<GitLocaleKey, string> & SameKeySet<typeof deDict> = deDict
export const ru: Record<GitLocaleKey, string> & SameKeySet<typeof ruDict> = ruDict
export const pt: Record<GitLocaleKey, string> & SameKeySet<typeof ptDict> = ptDict

/** 新增语言的 id；顺序固定与宿主语言列表一致（ja, es, fr, de, ru, pt）。 */
export type ExtraLocaleId = 'ja' | 'es' | 'fr' | 'de' | 'ru' | 'pt'

/**
 * 新语言字典表：`client/index.tsx` 按这个顺序逐个
 * `locale.register(NS, language, dictionary)`（每种语言一个 `ctx.effect`）。
 */
export const EXTRA_LOCALES: readonly (readonly [ExtraLocaleId, Record<GitLocaleKey, string>])[] = [
  ['ja', ja],
  ['es', es],
  ['fr', fr],
  ['de', de],
  ['ru', ru],
  ['pt', pt],
]

/** 当前生效的翻译函数；`installLocale()` 之前是 undefined。 */
let bound: ((key: GitLocaleKey, params?: Record<string, unknown>) => string) | undefined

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
 * ⚠️ 不要在模块顶层把结果存进常量 —— 那样语言切换后不会更新。
 * @param key - 字典键（拼错是编译错误）。
 * @param params - `{name}` 模板参数。
 * @returns 当前语言下的文案。
 */
export function t(key: GitLocaleKey, params?: Record<string, unknown>): string {
  if (bound === undefined) return zh[key]
  return bound(key, params)
}

/**
 * host 侧下发的失败信息里，**语义化 key 是哪一个**。
 *
 * 见 `failure.ts` 顶部：host 不发句子、发 kind，客户端拿 kind 查字典。
 * @param kind - `GitCommandOutcome.failure` / `GitFailure.kind`。
 * @param part - 要摘要还是建议。
 * @returns 字典键；客户端不认识这个 kind 时 undefined。
 */
function failureKey(kind: GitFailureKind, part: 'summary' | 'hint'): GitLocaleKey | undefined {
  const key = `failure.${kind}.${part}`
  // ⚠️ 这里必须**运行时**探一下：host 的 kind 集合可能比客户端字典新
  //    （插件两个半的版本可以不同步），查不到就回落到 host 的英文句子。
  return key in zh ? (key as GitLocaleKey) : undefined
}

/**
 * 一次失败要显示的两句话（客户端优先，host 英文兜底）。
 *
 * host 半拿不到 `ctx.locale`，所以它发的是 `failure`（语义化 kind）+ 英文
 * `summary` / `hint`。这里把 kind 换成当前语言的句子；字典里没有这个 kind
 * （版本漂移）就用 host 那句英文 —— 宁可显示英文，也不要显示空白或 key。
 * @param source - host 下发的失败结果（`GitCommandOutcome` / `GitFailure` 的公共子集）。
 * @returns 当前语言下的结论与建议。
 */
export function failureCopy(source: {
  readonly failure?: GitFailureKind
  readonly summary: string
  readonly hint?: string
  readonly branch?: {
    readonly upstream?: string
    readonly ahead: number
    readonly behind: number
  }
}): { summary: string; hint?: string } {
  const kind = source.failure
  if (kind === undefined) return { summary: source.summary, ...(source.hint === undefined ? {} : { hint: source.hint }) }

  const summaryKey = failureKey(kind, 'summary')
  const summary = summaryKey === undefined ? source.summary : t(summaryKey)

  // 「推送被拒」的建议里带"差几个提交"的计数，host 把那份分支摘要一起发了
  // （`withPushRemedy()` 里填的 `branch`）。只有这一条建议需要参数。
  if (kind === 'non-fast-forward' && source.branch !== undefined) {
    return { summary, hint: pushRejectedHint(source.branch) }
  }
  const hintKey = failureKey(kind, 'hint')
  if (hintKey !== undefined) return { summary, hint: t(hintKey) }
  return { summary, ...(source.hint === undefined ? {} : { hint: source.hint }) }
}

/**
 * 「推送被拒」那一句：把"远端差几个、本地差几个"拼进去。
 *
 * 与 host 的 `failures.ts` 的 `pushRejectedHint()` **同义**：host 那份是英文、
 * 给工具结果（模型看的）；这份跟当前语言走、给界面。分段见 `failure.ts`。
 * @param branch - 失败那一刻的分支摘要。
 * @returns 一句建议。
 */
function pushRejectedHint(branch: {
  readonly upstream?: string
  readonly ahead: number
  readonly behind: number
}): string {
  const parts: string[] = []
  if (branch.behind > 0) {
    parts.push(
      branch.upstream === undefined
        ? t('failure.push-rejected.behindPlain', { behind: branch.behind })
        : t('failure.push-rejected.behind', { remote: branch.upstream, behind: branch.behind }),
    )
  }
  if (branch.ahead > 0) parts.push(t('failure.push-rejected.ahead', { ahead: branch.ahead }))
  return `${parts.join('')}${t('failure.push-rejected.tail')}`
}
