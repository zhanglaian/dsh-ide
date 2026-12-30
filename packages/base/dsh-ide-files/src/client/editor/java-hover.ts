/**
 * **Java 的本地悬停语法**（票 04 起是 `local-syntax.ts` 的 Java 条目）：
 * 哪些词算可悬停标识符、hover 纯文本怎么拆成「签名 / 文档」。
 *
 * ## 为什么还在 files 包里
 *
 * 这是**本地语法资产**（Lezer / 关键字表 / LSP hover 文本形状），不是语言服务：
 * 没有 runs 插件时编辑器照样能判断"指针停在哪个 Java 标识符上"。ADR-0023 禁止
 * 的是编辑器路由 import 语言插件，不是禁止 files 自带语法表。
 *
 * ## 兼容面
 *
 * 0.6 的纯逻辑名（`hoverTargetAt` / `parseJavaHover` / `javaHoverReducer` …）原样
 * 保留：既有测试与「降级行为」文档都按这些名字钉住。语言无关的状态机 / 闸门在
 * `hover-model.ts`（本文件只做 re-export），避免两份实现分叉。
 */
import { HOVER_DELAY_MS, HOVER_IDLE, debugHoverOwns, shouldRequestHover, type HoverPause } from './hover-model.js'
import type {
  HoverAnchor,
  HoverContent,
  HoverEvent,
  HoverState,
  HoverTarget,
} from './hover-model.js'
import { hoverReducer } from './hover-model.js'
import { languageUsable, type EditorLanguageStatus } from './editor-language.js'

/** 悬停延迟（毫秒）。 */
export { HOVER_DELAY_MS }

/** 初始状态（旧名字）。 */
export const JAVA_HOVER_IDLE: HoverState = HOVER_IDLE

/** 卡片状态机（旧名字；实现只有 `hover-model.ts` 一份）。 */
export const javaHoverReducer = hoverReducer

export { debugHoverOwns, shouldRequestHover }

/** 悬停目标（旧类型名 = 语言无关的 `HoverTarget`）。 */
export type JavaHoverTarget = HoverTarget

/** hover 文本拆解结果（旧类型名）。 */
export type JavaHoverContent = HoverContent

/** 悬停卡锚点（旧类型名）。 */
export type JavaHoverAnchor = HoverAnchor

/** 状态 / 事件类型（旧名字）。 */
export type JavaHoverState = HoverState
export type JavaHoverEvent = HoverEvent

/** 一个符号的稳定标识。 */
export { hoverKeyOf } from './hover-model.js'

/**
 * Java 关键字：停在 `if` / `return` 这类词上不该当成符号去问语言服务
 * （问也是空，白耗一次 round trip）。
 */
export const JAVA_KEYWORDS: ReadonlySet<string> = new Set([
  'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class', 'const',
  'continue', 'default', 'do', 'double', 'else', 'enum', 'extends', 'final', 'finally', 'float',
  'for', 'goto', 'if', 'implements', 'import', 'instanceof', 'int', 'interface', 'long', 'native',
  'new', 'package', 'private', 'protected', 'public', 'return', 'short', 'static', 'strictfp',
  'super', 'switch', 'synchronized', 'this', 'throw', 'throws', 'transient', 'try', 'void',
  'volatile', 'while', 'true', 'false', 'null', 'var', 'record', 'sealed', 'permits', 'yield',
])

/** 标识符字符（Java 标识符允许 Unicode 字母 / 数字 / `_` / `$`）。 */
function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}_$]/u.test(char)
}

/** 标识符首字符（数字字面量不是符号）。 */
function isWordStart(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}_$]/u.test(char)
}

/**
 * 一行里的某个偏移是否落在一个**可悬停的 Java 标识符**上。
 *
 * @param lineStart - 这一行在整份文档里的起始偏移。
 * @param lineNumber - 0-based 行号。
 * @param lineText - 这一行的文本（不含换行）。
 * @param offset - 指针在这一行里的 0-based 偏移。
 * @returns 符号位置；不在符号上时 undefined。
 */
export function hoverTargetAt(
  lineStart: number,
  lineNumber: number,
  lineText: string,
  offset: number,
): JavaHoverTarget | undefined {
  if (!Number.isInteger(lineStart) || lineStart < 0) return undefined
  if (!Number.isInteger(lineNumber) || lineNumber < 0) return undefined
  if (!Number.isInteger(offset) || offset < 0 || offset >= lineText.length) return undefined
  if (!isWordChar(lineText[offset])) return undefined
  let from = offset
  let to = offset + 1
  while (from > 0 && isWordChar(lineText[from - 1])) from -= 1
  while (to < lineText.length && isWordChar(lineText[to])) to += 1
  const word = lineText.slice(from, to)
  if (word === '' || !isWordStart(word[0])) return undefined
  if (JAVA_KEYWORDS.has(word)) return undefined
  return { line: lineNumber, character: from, from: lineStart + from, to: lineStart + to, word }
}

/** 一行是不是 markdown 围栏（```java / ``` / ~~~）。 */
function isFence(trimmed: string): boolean {
  return /^(?:```|~~~)[\w-]*$/u.test(trimmed)
}

/** 一行是不是 markdown 分隔线（`---`，jdtls 用它分开签名和文档）。 */
function isSeparator(trimmed: string): boolean {
  return /^-{3,}$/u.test(trimmed)
}

/**
 * 去掉 Javadoc / markdown 里的链接，只留可读文字。
 *
 * jdtls 的 Javadoc 会把类型名写成 `[ApplicationContext](jdt://contents/...)`，
 * 目标串动辄几百字符。直接渲染会把整张卡撑成一条 URL；而 JDT 的链接目标本来
 * 也不能在 Web 编辑器里打开，所以只保留 label。
 *
 * ⚠️ label 里可能有**嵌套方括号**（`[run(Class, String \[\])](jdt://…)`）：
 *    先还原 markdown 的转义，再用允许一层嵌套的正则匹配。只写 `\[[^\]]+\]`
 *    会在 label 的第一个 `]` 处停下，把 `](jdt://…)` 原样留在正文里。
 */
function stripLinks(text: string): string {
  return text
    .replace(/\\([\\`*_[\]{}()#+.!>~-])/gu, '$1')
    .replace(/!?\[((?:[^\[\]]|\[[^\]]*\])*)\]\([^)]*\)/gu, '$1')
    .replace(/\]\(jdt:\/\/[^)]*\)/gu, ']')
    .replace(/\{@(?:link|linkplain|code|literal)\s+([^}]*)\}/gu, '$1')
    .replace(/\b(?:https?|jdt):\/\/\S+/gu, '')
}

/** 去掉文档里的轻量 markdown 标记。 */
function cleanMarkdownLine(text: string): string {
  return stripLinks(text)
    .replace(/^#{1,6}\s+/u, '')
    .replace(/^>\s?/u, '')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/__([^_]+)__/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/~~([^~]+)~~/gu, '$1')
    .replace(/\s{2,}/gu, ' ')
    .trim()
}

/**
 * LSP hover 文本（宿主已剥掉开头的 ```java 围栏）→ 签名 + 文档。
 *
 * @param raw - hover 纯文本；undefined / 空 / 全空白时返回 undefined（**不显示空卡**）。
 * @returns 拆好的内容；没有可显示的内容时 undefined。
 */
export function parseJavaHover(raw: string | undefined | null): JavaHoverContent | undefined {
  if (typeof raw !== 'string') return undefined
  const lines = raw.replace(/\r\n?/gu, '\n').split('\n')
  const signature: string[] = []
  const documentation: string[] = []
  let inSignature = true
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (isFence(trimmed) || isSeparator(trimmed)) {
      if (inSignature && signature.length > 0) inSignature = false
      continue
    }
    if (trimmed === '') {
      if (inSignature) {
        if (signature.length > 0) inSignature = false
      } else if (documentation.length > 0 && documentation[documentation.length - 1] !== '') {
        documentation.push('')
      }
      continue
    }
    if (inSignature) {
      signature.push(trimmed)
      continue
    }
    /*
     * Javadoc 里的代码示例是 4 空格缩进；保留原始缩进，渲染层才能把它画成
     * 代码块（此前每行都被 trim 成普通段落，示例糊成一片）。列表项不按代码处理。
     */
    if (/^(?: {4}|\t)/u.test(rawLine) && !/^[*\-•]\s+/u.test(trimmed)) {
      documentation.push(rawLine.replace(/\s+$/u, ''))
      continue
    }
    const text = cleanMarkdownLine(trimmed)
    if (text !== '') documentation.push(text)
  }
  while (documentation.length > 0 && documentation[documentation.length - 1] === '') documentation.pop()
  if (signature.length === 0 && documentation.length === 0) return undefined
  return { signature, documentation }
}

/** 语言服务面里悬停要用到的两个方法（结构类型；旧测试/旧宿主兼容面）。 */
export interface JavaHoverService {
  status(sessionId: string): Promise<EditorLanguageStatus>
  hover?(sessionId: string, path: string, line: number, character: number): Promise<string | undefined>
}

/** 一次悬停查询的输入（旧名字；对应 `language-hover.ts` 的 `HoverRequest`）。 */
export interface JavaHoverRequest {
  readonly sessionId: string
  readonly path: string
  readonly target: JavaHoverTarget
  readonly paused: HoverPause | undefined
}

/**
 * 问一次悬停信息（旧名字的兼容面；真实编辑器走 `language-hover.ts` 的 `lookupHover`）。
 *
 * 顺序：没有 `hover` 面 → 直接返回；否则先问状态，再用 `shouldRequestHover` 合判
 * 「没就绪 / 调试暂停这一行 / 没有符号」；最后才走 hover。任何一步失败归一成
 * undefined —— 调用方据此不显示卡片。
 *
 * @param service - 语言服务面。
 * @param request - 会话 + 文件 + 符号位置 + 暂停状态。
 * @returns 解析好的内容；不显示时 undefined。
 */
export async function lookupJavaHover(
  service: JavaHoverService,
  request: JavaHoverRequest,
): Promise<JavaHoverContent | undefined> {
  const hover = service.hover
  if (hover === undefined) return undefined
  let status: EditorLanguageStatus
  try {
    status = await service.status(request.sessionId)
  } catch {
    return undefined
  }
  const gate = shouldRequestHover({
    target: request.target,
    servicePresent: true,
    serviceUsable: languageUsable(status),
    debugPausedHere: debugHoverOwns({
      paused: request.paused,
      path: request.path,
      line: request.target.line,
    }),
  })
  if (!gate) return undefined
  let raw: string | undefined
  try {
    raw = await hover(request.sessionId, request.path, request.target.line, request.target.character)
  } catch {
    return undefined
  }
  return parseJavaHover(raw)
}
