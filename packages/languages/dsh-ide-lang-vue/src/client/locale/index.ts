/**
 * `dsh-ide-lang-vue` 客户端文案（Tax-04）。
 *
 * 设计同 lang-java / lang-python / lang-typescript：键位联合来自 zh，8 种宿主内置
 * 语言各一份字典；切语言时槽 outlet 重渲染，`t()` 自然取到新词 —— **别把 t() 结果
 * 缓存进常量**。
 *
 * 键位按 `VueLanguageServiceAdapter.statusLabelKey = languageService.vue` 的约定
 * （shared `LanguageServiceCopy` 契约）：`<statusLabelKey>.label` /
 * `.phase.<phase>` / `.capability.<capability>` / `.failure.<failureCode>`。
 * 外壳对这三类都有通用 8 语言兜底，本包按契约提供自己的那份（同一套标准词汇），
 * **不新增**任何 Vue 专属旁路键。
 */
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { ja as jaDict } from './ja.js'
import { es as esDict } from './es.js'
import { fr as frDict } from './fr.js'
import { de as deDict } from './de.js'
import { ru as ruDict } from './ru.js'
import { pt as ptDict } from './pt.js'

/** 本插件在 locale 服务里占的命名空间。 */
export const NS = 'devtools-lang-vue'

/** 全部中文文案（`statusLabelKey = languageService.vue` 的完整键面）。 */
export const zh = {
  'languageService.vue.label': 'Vue 单文件组件（SFC）语言服务',
  'languageService.vue.phase.stopped': '已停止',
  'languageService.vue.phase.starting': '启动中',
  'languageService.vue.phase.installing': '安装中',
  'languageService.vue.phase.indexing': '索引中',
  'languageService.vue.phase.ready': '就绪',
  'languageService.vue.phase.failed': '失败',
  'languageService.vue.capability.definition': '转到定义',
  'languageService.vue.capability.declaration': '转到声明',
  'languageService.vue.capability.typeDefinition': '转到类型定义',
  'languageService.vue.capability.references': '查找引用',
  'languageService.vue.capability.implementation': '转到实现',
  'languageService.vue.capability.hover': '悬停信息',
  'languageService.vue.capability.completion': '补全',
  'languageService.vue.capability.documentSymbols': '文件大纲',
  'languageService.vue.capability.workspaceSymbols': '工作区符号',
  'languageService.vue.capability.diagnostics': '诊断',
  'languageService.vue.capability.rename': '重命名',
  'languageService.vue.failure.spawn-failed': '无法启动语言服务进程',
  'languageService.vue.failure.initialize-failed': '初始化失败',
  'languageService.vue.failure.server-exited': '语言服务进程已退出',
  'languageService.vue.failure.timeout': '请求超时',
  'languageService.vue.failure.unsupported-method': '不支持的操作',
  'languageService.vue.failure.install-failed': '安装失败',
  'languageService.vue.failure.not-installed': '未安装语言服务',
  'languageService.vue.artifact.server.label': '服务本体（@vue/language-server）',
  'languageService.vue.artifact.typescript.label': 'TypeScript SDK',
} as const

/** 本插件的文案键。 */
export type LangVueLocaleKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'devtools-lang-vue': LangVueLocaleKey
  }
}

/** 英文词典（键集合必须与 {@link zh} 完全一致）。 */
export const en: Record<LangVueLocaleKey, string> = {
  'languageService.vue.label': 'Vue single-file component (SFC) language service',
  'languageService.vue.phase.stopped': 'Stopped',
  'languageService.vue.phase.starting': 'Starting',
  'languageService.vue.phase.installing': 'Installing',
  'languageService.vue.phase.indexing': 'Indexing',
  'languageService.vue.phase.ready': 'Ready',
  'languageService.vue.phase.failed': 'Failed',
  'languageService.vue.capability.definition': 'Go to definition',
  'languageService.vue.capability.declaration': 'Go to declaration',
  'languageService.vue.capability.typeDefinition': 'Go to type definition',
  'languageService.vue.capability.references': 'Find references',
  'languageService.vue.capability.implementation': 'Go to implementation',
  'languageService.vue.capability.hover': 'Hover information',
  'languageService.vue.capability.completion': 'Completion',
  'languageService.vue.capability.documentSymbols': 'Document outline',
  'languageService.vue.capability.workspaceSymbols': 'Workspace symbols',
  'languageService.vue.capability.diagnostics': 'Diagnostics',
  'languageService.vue.capability.rename': 'Rename',
  'languageService.vue.failure.spawn-failed': 'Failed to start the language server process',
  'languageService.vue.failure.initialize-failed': 'Initialization failed',
  'languageService.vue.failure.server-exited': 'The language server process exited',
  'languageService.vue.failure.timeout': 'The request timed out',
  'languageService.vue.failure.unsupported-method': 'Unsupported operation',
  'languageService.vue.failure.install-failed': 'Installation failed',
  'languageService.vue.failure.not-installed': 'The language server is not installed',
  'languageService.vue.artifact.server.label': '@vue/language-server',
  'languageService.vue.artifact.typescript.label': 'TypeScript SDK',
}

/**
 * 键位对账：`T` 的键集必须与 {@link zh} **完全相等**。
 */
type SameKeySet<T> = [keyof T] extends [LangVueLocaleKey]
  ? [LangVueLocaleKey] extends [keyof T]
    ? unknown
    : never
  : never

/** 宿主内置的另外六种语言。 */
export const ja: Record<LangVueLocaleKey, string> & SameKeySet<typeof jaDict> = jaDict
export const es: Record<LangVueLocaleKey, string> & SameKeySet<typeof esDict> = esDict
export const fr: Record<LangVueLocaleKey, string> & SameKeySet<typeof frDict> = frDict
export const de: Record<LangVueLocaleKey, string> & SameKeySet<typeof deDict> = deDict
export const ru: Record<LangVueLocaleKey, string> & SameKeySet<typeof ruDict> = ruDict
export const pt: Record<LangVueLocaleKey, string> & SameKeySet<typeof ptDict> = ptDict

/** 新增语言 id（顺序与宿主语言列表一致）。 */
export type ExtraLocaleId = 'ja' | 'es' | 'fr' | 'de' | 'ru' | 'pt'

/** 新语言字典表：`client/index.ts` 逐语言 register。 */
export const EXTRA_LOCALES: readonly (readonly [ExtraLocaleId, Record<LangVueLocaleKey, string>])[] = [
  ['ja', ja],
  ['es', es],
  ['fr', fr],
  ['de', de],
  ['ru', ru],
  ['pt', pt],
]

/** 当前生效的翻译函数（本包命名空间）。 */
type TranslateAny = (key: LangVueLocaleKey, params?: Record<string, unknown>) => string

/** 当前生效的翻译函数。 */
let bound: TranslateAny | undefined

/**
 * 绑定 locale 服务。
 *
 * @param runtime - 客户端 locale 服务。
 */
export function installLocale(runtime: LocaleRuntime): void {
  bound = runtime.bind(NS) as TranslateAny
}

/**
 * 取一条文案。
 *
 * @param key - 字典键。
 * @param params - `{name}` 模板参数。
 * @returns 当前语言下的文案。
 */
export function t(key: LangVueLocaleKey, params?: Record<string, unknown>): string {
  if (bound === undefined) return zh[key]
  return bound(key, params)
}

/**
 * **动态键**的安全查询（跨 bundle 的 `statusLabelKey` 拼出来的键用）。
 *
 * @param key - 候选文案键（未收窄的字符串）。
 * @returns 当前语言文案或 undefined。
 */
export function tOptional(key: string): string | undefined {
  if (!Object.hasOwn(zh, key)) return undefined
  return t(key as LangVueLocaleKey)
}
