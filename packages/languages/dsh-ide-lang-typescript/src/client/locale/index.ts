/**
 * `dsh-ide-lang-typescript` 客户端文案（票 09）。
 *
 * 设计同 lang-java：键位联合来自 zh，8 种宿主内置语言各一份字典；
 * 切语言时槽 outlet 重渲染，`t()` 自然取到新词 —— **别把 t() 结果缓存进常量**。
 *
 * 键只有一组：`languageService.typescript.*` 语言服务状态文案（`statusLabelKey =
 * languageService.typescript`），注册进 `devtoolsLanguageServiceCopy`；键位约定
 * `<statusLabelKey>.label` / `.phase.<phase>`（能力/失败码的外壳通用词兜底）。
 */
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { ja as jaDict } from './ja.js'
import { es as esDict } from './es.js'
import { fr as frDict } from './fr.js'
import { de as deDict } from './de.js'
import { ru as ruDict } from './ru.js'
import { pt as ptDict } from './pt.js'

/** 本插件在 locale 服务里占的命名空间。 */
export const NS = 'devtools-lang-typescript'

/** 全部中文文案。 */
export const zh = {
  'languageService.typescript.label': 'TypeScript 语言服务',
  'languageService.typescript.phase.stopped': '已停止',
  'languageService.typescript.phase.starting': '启动中',
  'languageService.typescript.phase.indexing': '索引中',
  'languageService.typescript.phase.ready': '就绪',
  'languageService.typescript.phase.failed': '失败',
  'languageService.typescript.artifact.server.label': '服务本体（typescript-language-server）',
  'languageService.typescript.artifact.typescript.label': 'TypeScript SDK',
} as const

/** 本插件的文案键。 */
export type LangTypeScriptLocaleKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'devtools-lang-typescript': LangTypeScriptLocaleKey
  }
}

/** 英文词典（键集合必须与 {@link zh} 完全一致）。 */
export const en: Record<LangTypeScriptLocaleKey, string> = {
  'languageService.typescript.label': 'TypeScript language service',
  'languageService.typescript.phase.stopped': 'Stopped',
  'languageService.typescript.phase.starting': 'Starting',
  'languageService.typescript.phase.indexing': 'Indexing',
  'languageService.typescript.phase.ready': 'Ready',
  'languageService.typescript.phase.failed': 'Failed',
  'languageService.typescript.artifact.server.label': 'typescript-language-server',
  'languageService.typescript.artifact.typescript.label': 'TypeScript SDK',
}

/**
 * 键位对账：`T` 的键集必须与 {@link zh} **完全相等**。
 */
type SameKeySet<T> = [keyof T] extends [LangTypeScriptLocaleKey]
  ? [LangTypeScriptLocaleKey] extends [keyof T]
    ? unknown
    : never
  : never

/** 宿主内置的另外六种语言。 */
export const ja: Record<LangTypeScriptLocaleKey, string> & SameKeySet<typeof jaDict> = jaDict
export const es: Record<LangTypeScriptLocaleKey, string> & SameKeySet<typeof esDict> = esDict
export const fr: Record<LangTypeScriptLocaleKey, string> & SameKeySet<typeof frDict> = frDict
export const de: Record<LangTypeScriptLocaleKey, string> & SameKeySet<typeof deDict> = deDict
export const ru: Record<LangTypeScriptLocaleKey, string> & SameKeySet<typeof ruDict> = ruDict
export const pt: Record<LangTypeScriptLocaleKey, string> & SameKeySet<typeof ptDict> = ptDict

/** 新增语言 id（顺序与宿主语言列表一致）。 */
export type ExtraLocaleId = 'ja' | 'es' | 'fr' | 'de' | 'ru' | 'pt'

/** 新语言字典表：`client/index.tsx` 逐语言 register。 */
export const EXTRA_LOCALES: readonly (readonly [ExtraLocaleId, Record<LangTypeScriptLocaleKey, string>])[] = [
  ['ja', ja],
  ['es', es],
  ['fr', fr],
  ['de', de],
  ['ru', ru],
  ['pt', pt],
]

/** 当前生效的翻译函数（本包命名空间）。 */
type TranslateAny = (key: LangTypeScriptLocaleKey, params?: Record<string, unknown>) => string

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
export function t(key: LangTypeScriptLocaleKey, params?: Record<string, unknown>): string {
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
  return t(key as LangTypeScriptLocaleKey)
}
