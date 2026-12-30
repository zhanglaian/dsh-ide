/**
 * `dsh-ide-lang-python` 客户端文案（票 09）。
 *
 * 设计同 lang-java：键位联合来自 zh，8 种宿主内置语言各一份字典；
 * 切语言时槽 outlet 重渲染，`t()` 自然取到新词 —— **别把 t() 结果缓存进常量**。
 *
 * 一组键：`languageService.python.*` 语言服务状态文案（`statusLabelKey =
 * languageService.python`），注册进 `devtoolsLanguageServiceCopy`。
 */
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { ja as jaDict } from './ja.js'
import { es as esDict } from './es.js'
import { fr as frDict } from './fr.js'
import { de as deDict } from './de.js'
import { ru as ruDict } from './ru.js'
import { pt as ptDict } from './pt.js'

/** 本插件在 locale 服务里占的命名空间。 */
export const NS = 'devtools-lang-python'

/** 全部中文文案。 */
export const zh = {
  'languageService.python.label': 'Python 语言服务',
  // 票 07 产物名（spec §7：`<statusLabelKey>.artifact.<id>.label`，插件给 8 语言）。
  'languageService.python.artifact.server.label': 'pyright 语言服务',
  'languageService.python.artifact.python.label': 'Python 解释器',
  'languageService.python.phase.stopped': '已停止',
  'languageService.python.phase.starting': '启动中',
  'languageService.python.phase.indexing': '索引中',
  'languageService.python.phase.ready': '就绪',
  'languageService.python.phase.failed': '失败',
} as const

/** 本插件的文案键。 */
export type LangPythonLocaleKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'devtools-lang-python': LangPythonLocaleKey
  }
}

/** 英文词典（键集合必须与 {@link zh} 完全一致）。 */
export const en: Record<LangPythonLocaleKey, string> = {
  'languageService.python.label': 'Python language service',
  'languageService.python.artifact.server.label': 'pyright language server',
  'languageService.python.artifact.python.label': 'Python interpreter',
  'languageService.python.phase.stopped': 'Stopped',
  'languageService.python.phase.starting': 'Starting',
  'languageService.python.phase.indexing': 'Indexing',
  'languageService.python.phase.ready': 'Ready',
  'languageService.python.phase.failed': 'Failed',
}

/**
 * 键位对账：`T` 的键集必须与 {@link zh} **完全相等**。
 */
type SameKeySet<T> = [keyof T] extends [LangPythonLocaleKey]
  ? [LangPythonLocaleKey] extends [keyof T]
    ? unknown
    : never
  : never

/** 宿主内置的另外六种语言。 */
export const ja: Record<LangPythonLocaleKey, string> & SameKeySet<typeof jaDict> = jaDict
export const es: Record<LangPythonLocaleKey, string> & SameKeySet<typeof esDict> = esDict
export const fr: Record<LangPythonLocaleKey, string> & SameKeySet<typeof frDict> = frDict
export const de: Record<LangPythonLocaleKey, string> & SameKeySet<typeof deDict> = deDict
export const ru: Record<LangPythonLocaleKey, string> & SameKeySet<typeof ruDict> = ruDict
export const pt: Record<LangPythonLocaleKey, string> & SameKeySet<typeof ptDict> = ptDict

/** 新增语言 id（顺序与宿主语言列表一致）。 */
export type ExtraLocaleId = 'ja' | 'es' | 'fr' | 'de' | 'ru' | 'pt'

/** 新语言字典表：`client/index.ts` 逐语言 register。 */
export const EXTRA_LOCALES: readonly (readonly [ExtraLocaleId, Record<LangPythonLocaleKey, string>])[] = [
  ['ja', ja],
  ['es', es],
  ['fr', fr],
  ['de', de],
  ['ru', ru],
  ['pt', pt],
]

/** 当前生效的翻译函数（本包命名空间）。 */
type TranslateAny = (key: LangPythonLocaleKey, params?: Record<string, unknown>) => string

/** 当前生效的翻译函数。 */
let bound: TranslateAny | undefined

/**
 * 绑定 locale 服务。
 * @param runtime - 客户端 locale 服务。
 */
export function installLocale(runtime: LocaleRuntime): void {
  bound = runtime.bind(NS) as TranslateAny
}

/**
 * 取一条文案。
 * @param key - 字典键。
 * @param params - `{name}` 模板参数。
 * @returns 当前语言下的文案。
 */
export function t(key: LangPythonLocaleKey, params?: Record<string, unknown>): string {
  if (bound === undefined) return zh[key]
  return bound(key, params)
}

/**
 * **动态键**的安全查询（跨 bundle 的 `statusLabelKey` 拼出来的键用）。
 * @param key - 候选文案键（未收窄的字符串）。
 * @returns 当前语言文案或 undefined。
 */
export function tOptional(key: string): string | undefined {
  if (!Object.hasOwn(zh, key)) return undefined
  return t(key as LangPythonLocaleKey)
}
