/**
 * Language Platform v2 —— 纯 TypeScript snippet 引擎（ADR-0035 §4）。
 *
 * 语言包的编辑器贡献声明 snippet 文件（统一 JSON 格式：`snippet 名 → 定义`），
 * 编辑/补全侧用这里解析、展开与生成 DTO。本模块不依赖 DOM、CodeMirror、Cordis
 * 或 Node：浏览器 bundle 与 Node 测试都能直接使用。
 *
 * 约定：
 * - `parseSnippets` / `parseSnippetFile` 校验非法形状并**抛可读 Error**（消息带
 *   snippet 名与字段名）；合法时返回拷贝，外部改动影响不到结果。
 * - `expandSnippet` 从 `@zhangzhian/dsh-ide-shared/snippet` 再导出（编辑器与
 *   语言层共用同一实现）：展开 tabstop/变量/choice；初始光标落在编号最小的非零
 *   tabstop 起点，若该占位符带默认文本则同时给出 `selectionEndOffset`。没有非零
 *   tabstop 时回退首个 `$0`，再回退展开文本末尾；重复 `$0` 以首个为准。变量
 *   `${NAME}` / `$NAME` 的 `variables` 优先于内置值；内置变量（如
 *   `TM_FILENAME_BASE` / `TM_FILENAME`）未提供值时展开为空串；**未知变量原样
 *   保留**（如 `${UNKNOWN}`）。括号不配对等坏输入不抛，按字面尽量输出。
 * - `snippetCompletionItems` 生成 shared `CompletionItem[]`：`kind: 'snippet'`、
 *   `insertTextFormat: 'snippet'`、`insertText` 用 LSP snippet 语法（与展开器同一
 *   套 `$n`/`${n:default}`/`\$` 语法），每个 prefix 生成一项；给了 `languageId` 时
 *   按 `scope`（逗号/空白分隔的语言 id 列表）过滤，未声明 scope 的片段对所有语言可用。
 * - `snippetSupport()` / `snippetCapabilities()` 表示本引擎可用：只有引擎可用时
 *   上层才应向 LSP 声明 `snippetSupport`（W3 LSP 引擎消费这个常量/函数）。
 */
import type { CompletionItem } from '@zhangzhian/dsh-ide-shared/language-v2'
import { expandSnippet } from '@zhangzhian/dsh-ide-shared/snippet'

export { expandSnippet }

/** 一条 snippet 定义（与统一 JSON 格式一致）。 */
export interface SnippetDefinition {
  readonly prefix: string | readonly string[]
  readonly body: string | readonly string[]
  readonly description?: string
  readonly scope?: string
}

/** 解析后的 snippet 表：snippet 名 → 定义。 */
export type SnippetMap = Readonly<Record<string, SnippetDefinition>>

/** 判断未知值是否为普通对象（排除 null 与数组）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 校验 prefix：非空字符串，或非空且元素非空的字符串数组。 */
function isPrefix(value: unknown): value is string | readonly string[] {
  if (typeof value === 'string') return value.trim() !== ''
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === 'string' && item.trim() !== '')
  )
}

/** 校验 body：非空字符串，或非空且元素为字符串的数组。 */
function isBody(value: unknown): value is string | readonly string[] {
  if (typeof value === 'string') return value.length > 0
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string')
}

/**
 * 校验并解析一个 JSON snippet 表（已经是 JSON.parse 后的值）。
 *
 * @param json - 解析后的 JSON 值（必须为 `{ [snippet 名]: 定义 }` 对象）。
 * @returns 合法的 snippet 表（独立拷贝）。
 * @throws 非法形状时抛带 snippet 名与字段名的可读 Error。
 */
export function parseSnippets(json: unknown): SnippetMap {
  if (!isRecord(json)) {
    throw new Error('snippets: expected a JSON object mapping snippet names to definitions')
  }
  const result: Record<string, SnippetDefinition> = {}
  for (const [name, raw] of Object.entries(json)) {
    if (name.trim() === '') throw new Error('snippets: snippet name must be a non-empty string')
    if (!isRecord(raw)) throw new Error(`snippet "${name}": definition must be an object`)
    const { prefix, body, description, scope } = raw
    if (!isPrefix(prefix)) {
      throw new Error(`snippet "${name}": prefix must be a non-empty string or an array of non-empty strings`)
    }
    if (!isBody(body)) {
      throw new Error(`snippet "${name}": body must be a non-empty string or an array of strings`)
    }
    if (description !== undefined && typeof description !== 'string') {
      throw new Error(`snippet "${name}": description must be a string when present`)
    }
    if (scope !== undefined && typeof scope !== 'string') {
      throw new Error(`snippet "${name}": scope must be a string when present`)
    }
    result[name] = {
      prefix: Array.isArray(prefix) ? [...prefix] : prefix,
      body: Array.isArray(body) ? [...body] : body,
      ...(description === undefined ? {} : { description }),
      ...(scope === undefined ? {} : { scope }),
    }
  }
  return result
}

/**
 * 解析 snippet 文件文本（JSON）。
 *
 * @param text - 文件全文。
 * @returns 合法的 snippet 表。
 * @throws JSON 语法错误或形状非法时抛可读 Error。
 */
export function parseSnippetFile(text: string): SnippetMap {
  if (typeof text !== 'string') throw new Error('snippet file: expected text to be a string')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`invalid snippet JSON: ${detail}`)
  }
  return parseSnippets(parsed)
}

/** 某 snippet 的 `scope` 是否覆盖给定语言 id（含逗号/空白分隔列表）。 */
function scopeIncludes(scope: string, languageId: string): boolean {
  return scope
    .split(/[,\s]+/u)
    .filter((item) => item.length > 0)
    .includes(languageId)
}

/** snippet body（字符串或行数组）→ 实际文本（数组以 `\n` 连接）。 */
export function snippetBodyText(body: string | readonly string[]): string {
  return typeof body === 'string' ? body : body.join('\n')
}

/**
 * 由 snippet 定义表生成 shared `CompletionItem[]`。
 *
 * 每个 prefix 生成一项：`label` / `filterText` 是 prefix，`detail` 是
 * description（缺省用 snippet 名），`insertText` 是 body 文本（数组按 `\n` 连接），
 * `insertTextFormat: 'snippet'`、`kind: 'snippet'`。
 *
 * @param defs - snippet 定义表（如 `parseSnippetFile` 的结果）。
 * @param languageId - 给了就按 `scope` 过滤（未声明 scope 的仍保留）。
 * @returns 新的补全项数组（保持定义与 prefix 的枚举顺序）。
 */
export function snippetCompletionItems(
  defs: Readonly<Record<string, SnippetDefinition>>,
  languageId?: string,
): CompletionItem[] {
  const items: CompletionItem[] = []
  for (const [name, def] of Object.entries(defs)) {
    if (languageId !== undefined && def.scope !== undefined && !scopeIncludes(def.scope, languageId)) continue
    const prefixes: readonly string[] = typeof def.prefix === 'string' ? [def.prefix] : def.prefix
    const insertText = snippetBodyText(def.body)
    for (const prefix of prefixes) {
      items.push({
        label: prefix,
        kind: 'snippet',
        detail: def.description ?? name,
        insertText,
        insertTextFormat: 'snippet',
        filterText: prefix,
      })
    }
  }
  return items
}

/** 本仓库内置的 snippet 引擎是否可用（恒为 true；没有引擎的宿主不得导入本模块）。 */
export const SNIPPET_ENGINE_AVAILABLE = true

/**
 * 是否可以向 LSP 服务端声明 `snippetSupport`。
 *
 * 只有编辑器真正能展开 snippet（本引擎可用）时才为 true；W3 LSP 引擎应把它
 * 作为 `completionItem.snippetSupport` 的取值来源，而不是硬编码 true。
 */
export function snippetSupport(): boolean {
  return SNIPPET_ENGINE_AVAILABLE
}

/** 返回 LSP completion client capability 中与 snippet 有关的最小片段。 */
export function snippetCapabilities(): { readonly snippetSupport: boolean } {
  return { snippetSupport: snippetSupport() }
}
