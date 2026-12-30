/**
 * 终端组件的中英文案。
 *
 * 键位联合来自 `zh`：写错一个键名是**编译错误**，而不是界面上冒出一个
 * `devtoolsTerminal.new`。文案与平台终端保持同一套说法（用户看到的是「终端」，
 * 不是某个插件自己的术语）。
 *
 * ⚠️ 不要在模块顶层把 `t()` 的结果存进常量 —— 那样切语言不会更新。
 */
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
// 宿主 0.2.2 起内置的另外六种语言：每个语言一个纯对象文件（键集与 zh 完全一致，
// 由生成脚本写入）。这里只做导入 / 键位对账 / 注册表，**不改译文**。
import { ja as jaDict } from './ja.js'
import { es as esDict } from './es.js'
import { fr as frDict } from './fr.js'
import { de as deDict } from './de.js'
import { ru as ruDict } from './ru.js'
import { pt as ptDict } from './pt.js'

/** 本插件在 locale 服务里占的命名空间。 */
export const NS = 'devtools-terminal'

/** 全部中文文案。 */
export const zh = {
  // ── 页签与引导 ────────────────────────────────────────────────
  title: '终端',
  new: '新建终端',
  description: '在会话工作区运行命令',
  rename: '终端名称',
  shell: '选择 Shell',
  shellLoading: '正在读取 Shell…',
  shellEmpty: '没有可用的 Shell',

  // ── 状态 ──────────────────────────────────────────────────────
  loading: '正在读取终端环境…',
  creating: '正在启动…',
  connecting: '正在连接…',
  disconnected: '连接已断开。',
  reconnect: '重新连接',
  readonly: '此页面当前只读。',
  control: '接管输入',
  closed: '终端已关闭。',
  exited: '进程已退出（{code}）',
  failed: '终端错误：{message}',
  unavailable: '不可用',
  retry: '重试',
  missingTerminal: '此终端已不存在，请新建终端。',
  terminalLimit: '终端数量已达上限，请关闭不用的终端后重试。已退出的终端也计入数量。',
} as const

/** 终端文案键。 */
export type TerminalLocaleKey = keyof typeof zh

/** 全部英文文案。 */
export const en: Record<TerminalLocaleKey, string> = {
  title: 'Terminal',
  new: 'New terminal',
  description: 'Run commands in the session workspace',
  rename: 'Terminal name',
  shell: 'Select shell',
  shellLoading: 'Reading shells…',
  shellEmpty: 'No shell available',

  loading: 'Reading the terminal environment…',
  creating: 'Starting…',
  connecting: 'Connecting…',
  disconnected: 'Connection lost.',
  reconnect: 'Reconnect',
  readonly: 'This page is read-only.',
  control: 'Take control',
  closed: 'Terminal closed.',
  exited: 'Process exited ({code})',
  failed: 'Terminal error: {message}',
  unavailable: 'Unavailable',
  retry: 'Retry',
  missingTerminal: 'This terminal no longer exists. Open a new one.',
  terminalLimit:
    'The terminal limit has been reached. Close unused terminals and try again. Exited terminals also count toward the limit.',
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** 开发工具 · 终端组件的界面文案。 */
    'devtools-terminal': TerminalLocaleKey
  }
}

/**
 * 键位对账：`T` 的键集必须与 {@link zh} **完全相等**。
 *
 * `Record<Key, string>` 只能拦住「缺键」；多出来的键在结构类型下是合法的，会
 * 悄悄躺进字典、永远不会被用到。这里把「多键」也变成编译错误：
 * 键集相等 → `unknown`（与 `Record` 相交后毫无影响）；不等 → `never`。
 */
type SameKeySet<T> = [keyof T] extends [TerminalLocaleKey]
  ? [TerminalLocaleKey] extends [keyof T]
    ? unknown
    : never
  : never

/**
 * 宿主内置的另外六种语言（zh / en 之外）。
 *
 * 每份字典都用 `Record<Key, string> & SameKeySet<…>` 收口：**缺一条 / 多一条键都是
 * 编译错误**，和 {@link en} 同一套约束。译文由生成脚本写入，这里不手改。
 */
export const ja: Record<TerminalLocaleKey, string> & SameKeySet<typeof jaDict> = jaDict
export const es: Record<TerminalLocaleKey, string> & SameKeySet<typeof esDict> = esDict
export const fr: Record<TerminalLocaleKey, string> & SameKeySet<typeof frDict> = frDict
export const de: Record<TerminalLocaleKey, string> & SameKeySet<typeof deDict> = deDict
export const ru: Record<TerminalLocaleKey, string> & SameKeySet<typeof ruDict> = ruDict
export const pt: Record<TerminalLocaleKey, string> & SameKeySet<typeof ptDict> = ptDict

/** 新增语言的 id；顺序固定与宿主语言列表一致（ja, es, fr, de, ru, pt）。 */
export type ExtraLocaleId = 'ja' | 'es' | 'fr' | 'de' | 'ru' | 'pt'

/**
 * 新语言字典表：`client/index.tsx` 按这个顺序逐个
 * `locale.register(NS, language, dictionary)`（每种语言一个 `ctx.effect`）。
 */
export const EXTRA_LOCALES: readonly (readonly [ExtraLocaleId, Record<TerminalLocaleKey, string>])[] = [
  ['ja', ja],
  ['es', es],
  ['fr', fr],
  ['de', de],
  ['ru', ru],
  ['pt', pt],
]

/** 当前绑定的 locale 运行时（未绑定前回退中文）。 */
let bound: ((key: TerminalLocaleKey, params?: Record<string, unknown>) => string) | undefined

/**
 * 绑定 locale 服务。
 *
 * @param runtime - 客户端 locale 服务。
 */
export function installLocale(runtime: LocaleRuntime): void {
  bound = runtime.bind(NS)
}

/**
 * 取一条文案。
 *
 * @param key - 字典键。
 * @param params - `{name}` 模板参数。
 * @returns 当前语言下的文案。
 */
export function t(key: TerminalLocaleKey, params?: Record<string, unknown>): string {
  if (bound === undefined) return zh[key]
  return bound(key, params)
}
