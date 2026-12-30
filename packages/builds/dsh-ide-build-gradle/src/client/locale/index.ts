/**
 * `dsh-ide-build-gradle` 客户端文案（按包分配命名空间，1 + 7 文件）。
 *
 * 键位联合来自 `zh.ts`；8 种宿主内置语言各一份字典，缺 key 由仓库根
 * `test/locale.test.mjs` 拦。票 04 补面板全量 key，这里只放骨架。
 */
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { de } from './de.js'
import { en } from './en.js'
import { es } from './es.js'
import { fr } from './fr.js'
import { ja } from './ja.js'
import { pt } from './pt.js'
import { ru } from './ru.js'
import { zh, type BuildGradleLocaleKey } from './zh.js'

/** 本插件在 locale 服务里占的命名空间。 */
export const NS = 'devtools-build-gradle'

export { en, zh }
export type { BuildGradleLocaleKey }

/** 新增语言 id（顺序与宿主语言列表一致）。 */
export type ExtraLocaleId = 'ja' | 'es' | 'fr' | 'de' | 'ru' | 'pt'

/** 新语言字典表：`client/index.tsx` 逐语言 register。 */
export const EXTRA_LOCALES: readonly (readonly [ExtraLocaleId, Record<BuildGradleLocaleKey, string>])[] = [
  ['ja', ja],
  ['es', es],
  ['fr', fr],
  ['de', de],
  ['ru', ru],
  ['pt', pt],
]

/** 当前生效的翻译函数（本包命名空间）。 */
type TranslateAny = (key: BuildGradleLocaleKey, params?: Record<string, unknown>) => string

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
 * @returns 当前语言下的文案；locale 服务缺席时退中文。
 */
export function t(key: BuildGradleLocaleKey, params?: Record<string, unknown>): string {
  if (bound === undefined) return zh[key]
  return bound(key, params)
}

/** 宿主共享命名空间（`common`）里的通用词；本包字典不重复定义。 */
export type SharedLocaleKey = 'none' | 'expand' | 'collapse' | 'copy' | 'copied'

/**
 * 取一条**共享命名空间**的通用词（locale 服务的查找链：本包命名空间 → common）。
 * @param key - 共享词键。
 * @returns 当前语言下的文案；locale 服务缺席时退中文。
 */
export function tShared(key: SharedLocaleKey): string {
  if (bound !== undefined) return (bound as (key: SharedLocaleKey | BuildGradleLocaleKey) => string)(key)
  if (key === 'none') return '无'
  if (key === 'expand') return '展开'
  if (key === 'collapse') return '收起'
  if (key === 'copy') return '复制'
  return '复制成功'
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'devtools-build-gradle': BuildGradleLocaleKey
  }
}
