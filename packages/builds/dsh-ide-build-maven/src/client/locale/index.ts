/**
 * `dsh-ide-build-maven` 客户端文案（票 37 从 lang-java 拆出，按包过滤键位）。
 *
 * 设计同 runs/git：键位联合来自 `zh`，8 种宿主内置语言各一份字典；
 * 切语言时槽 outlet 重渲染，`t()` 自然取到新词 —— **别把 t() 结果缓存进常量**。
 */
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { ja as jaDict } from './ja.js'
import { es as esDict } from './es.js'
import { fr as frDict } from './fr.js'
import { de as deDict } from './de.js'
import { ru as ruDict } from './ru.js'
import { pt as ptDict } from './pt.js'

/** 本插件在 locale 服务里占的命名空间。 */
export const NS = 'devtools-build-maven'

/** 全部中文文案。 */
export const zh = {
  'tab.maven': 'Maven',
  'panel.clientConnectedHost': '客户端还没连上宿主',
  'maven.title': 'Maven',
  'maven.reload': 'Reload',
  'maven.reloadTask': '刷新 Maven 项目',
  'maven.collapseAll': '收起全部',
  'maven.expandAll': '展开全部',
  'maven.depsChecking': '正在检查依赖（剩余 {p1} 个模块）…',
  'maven.section.profiles': 'Profiles',
  'maven.section.lifecycle': 'Lifecycle',
  'maven.section.plugins': 'Plugins',
  'maven.section.repositories': 'Repositories',
  'maven.section.dependencies': 'Dependencies',
  'maven.chip.default': 'default',
  'maven.noModules': '这个工作区里没找到 pom.xml（没有可展示的 Maven 模块）',
  'maven.goConfigure': '打开项目配置（工具链 / Maven 路径）',
  'maven.noDependencies': '这个模块没有解析出运行时依赖',
  'maven.loadDeps': '加载依赖树（跑 mvn dependency:tree）',
  'maven.loadingDeps': '正在跑 mvn dependency:tree…',
  'maven.deps.queued': '排队中（第 {p1} 位）',
  'maven.section.modules': '模块',
  'maven.section.diagnostics': '诊断',
  'maven.skipTests': '跳过测试',
  'maven.skipTestsHint': '执行时追加 -DskipTests',
  'maven.execute': '执行',
  'maven.effectivePom': 'Effective POM',
  'maven.effectivePomNoEditor': '当前环境没有可用的右栏页签（没装工作台），无法打开 Effective POM 页签',
  'maven.effectivePomLoading': '正在跑 mvn help:effective-pom…',
  'maven.downloadSources': '下载源码',
  'maven.chip.conflict': '冲突',
  'maven.jumpPomMissing': '这个依赖在 pom 里没有直接声明（纯传递依赖）',
  'maven.jumpPomNoEditor': '已定位 {p1}（没装文件插件，无法自动打开）',
  'maven.download.sources': '源码',
  'maven.download.javadoc': '文档',
  'maven.download.loading': '下载中…',
  'maven.download.done': '已下载',
  'maven.download.failed': '下载失败：{p1}',
  'maven.failed': '失败：{p1}',
  'action.execute': '执行 Maven（当前选中的模块与目标）',
  'action.noGoal': '先在 Maven 页选择一个目标（phase / 插件目标）再执行',
  'action.replayMissing': '找不到这条 Maven 执行的记录（宿主重启过，或这条 run 不是从 Maven 页起的），无法精确重跑；请到 Maven 页重新执行',
  'action.executeFailed': 'Maven 执行失败：{p1}',
} as const

/** 本插件的文案键。 */
export type BuildMavenLocaleKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'devtools-build-maven': BuildMavenLocaleKey
  }
}

/** 英文词典（键集合必须与 {@link zh} 完全一致）。 */
export const en: Record<BuildMavenLocaleKey, string> = {
  'tab.maven': 'Maven',
  'panel.clientConnectedHost': 'The client is not connected to the host yet',
  'maven.title': 'Maven',
  'maven.reload': 'Reload',
  'maven.reloadTask': 'Reload Maven Project',
  'maven.collapseAll': 'Collapse All',
  'maven.expandAll': 'Expand All',
  'maven.depsChecking': 'Checking dependencies ({p1} modules left)…',
  'maven.section.profiles': 'Profiles',
  'maven.section.lifecycle': 'Lifecycle',
  'maven.section.plugins': 'Plugins',
  'maven.section.repositories': 'Repositories',
  'maven.section.dependencies': 'Dependencies',
  'maven.chip.default': 'default',
  'maven.noModules': 'No pom.xml found in this workspace, so there are no Maven modules to show',
  'maven.goConfigure': 'Open project configuration (toolchain / Maven)',
  'maven.noDependencies': 'This module resolved no runtime dependencies',
  'maven.loadDeps': 'Load dependencies (runs mvn dependency:tree)',
  'maven.loadingDeps': 'Running mvn dependency:tree…',
  'maven.deps.queued': 'Queued (position {p1})',
  'maven.section.modules': 'Modules',
  'maven.section.diagnostics': 'Diagnostics',
  'maven.skipTests': 'Skip Tests',
  'maven.skipTestsHint': 'Append -DskipTests when executing',
  'maven.execute': 'Execute',
  'maven.effectivePom': 'Effective POM',
  'maven.effectivePomNoEditor': 'No right-sidebar tab is available in this environment (workbench not installed), so the Effective POM tab cannot be opened',
  'maven.effectivePomLoading': 'Running mvn help:effective-pom…',
  'maven.downloadSources': 'Download Sources',
  'maven.chip.conflict': 'conflict',
  'maven.jumpPomMissing': 'This dependency is not declared directly in the pom (transitive only)',
  'maven.jumpPomNoEditor': 'Located {p1} (files plugin missing, cannot open automatically)',
  'maven.download.sources': 'Sources',
  'maven.download.javadoc': 'Docs',
  'maven.download.loading': 'Downloading…',
  'maven.download.done': 'Downloaded',
  'maven.download.failed': 'Download failed: {p1}',
  'maven.failed': 'Failed: {p1}',
  'action.execute': 'Run Maven (current module and goal)',
  'action.noGoal': 'Select a goal (phase / plugin goal) in the Maven pane first',
  'action.replayMissing': 'No execution record for this Maven run (the host restarted, or it was not started from the Maven pane), so it cannot be replayed exactly. Start it again from the Maven pane.',
  'action.executeFailed': 'Maven execution failed: {p1}',
}

/**
 * 键位对账：`T` 的键集必须与 {@link zh} **完全相等**。
 */
type SameKeySet<T> = [keyof T] extends [BuildMavenLocaleKey]
  ? [BuildMavenLocaleKey] extends [keyof T]
    ? unknown
    : never
  : never

/** 宿主内置的另外六种语言。 */
export const ja: Record<BuildMavenLocaleKey, string> & SameKeySet<typeof jaDict> = jaDict
export const es: Record<BuildMavenLocaleKey, string> & SameKeySet<typeof esDict> = esDict
export const fr: Record<BuildMavenLocaleKey, string> & SameKeySet<typeof frDict> = frDict
export const de: Record<BuildMavenLocaleKey, string> & SameKeySet<typeof deDict> = deDict
export const ru: Record<BuildMavenLocaleKey, string> & SameKeySet<typeof ruDict> = ruDict
export const pt: Record<BuildMavenLocaleKey, string> & SameKeySet<typeof ptDict> = ptDict

/** 新增语言 id（顺序与宿主语言列表一致）。 */
export type ExtraLocaleId = 'ja' | 'es' | 'fr' | 'de' | 'ru' | 'pt'

/** 新语言字典表：`client/index.tsx` 逐语言 register。 */
export const EXTRA_LOCALES: readonly (readonly [ExtraLocaleId, Record<BuildMavenLocaleKey, string>])[] = [
  ['ja', ja],
  ['es', es],
  ['fr', fr],
  ['de', de],
  ['ru', ru],
  ['pt', pt],
]

/**
 * 环境清单里本包拥有的检查 id（客户端文案注册用；值必须与宿主环境贡献一致，测试对账）。
 * 含构建工具可用性（必填）、用户级设置、项目模型导入三条。
 */
export const ENVIRONMENT_CHECK_IDS = ['maven.build', 'maven.settings', 'maven.import'] as const

/** 环境清单检查的 owner（分组名注册用）。 */
export const ENVIRONMENT_OWNERS = ['maven'] as const

/** 当前生效的翻译函数（本包命名空间）。 */
type TranslateAny = (key: BuildMavenLocaleKey, params?: Record<string, unknown>) => string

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
export function t(key: BuildMavenLocaleKey, params?: Record<string, unknown>): string {
  if (bound === undefined) return zh[key]
  return bound(key, params)
}

/** 宿主共享命名空间（`common`）里的通用词；本包字典不重复定义。 */
export type SharedLocaleKey = 'none' | 'expand' | 'collapse' | 'copy' | 'copied'

/** 兼容旧调用点的键位别名（Maven 工具窗代码历史上用这个名字）。 */
export type LangJavaLocaleKey = BuildMavenLocaleKey

/**
 * 取一条**共享命名空间**的通用词（locale 服务的查找链：本包命名空间 → common）。
 * @param key - 共享词键。
 * @returns 当前语言下的文案；locale 服务缺席时退中文。
 */
export function tShared(key: SharedLocaleKey): string {
  if (bound !== undefined) return (bound as (key: SharedLocaleKey | BuildMavenLocaleKey) => string)(key)
  if (key === 'none') return '无'
  if (key === 'expand') return '展开'
  if (key === 'collapse') return '收起'
  if (key === 'copy') return '复制'
  return '复制成功'
}
