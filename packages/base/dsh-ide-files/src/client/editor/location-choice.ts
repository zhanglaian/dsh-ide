/**
 * 位置类导航的**纯逻辑**：把一次 LSP 结果变成「跳一个 / 列表选 / 空」，
 * 以及位置列表的键盘语义。
 *
 * ## 为什么要单独一层
 *
 * 票 06 的行为（多结果弹列表、单结果直接跳、声明处 Ctrl+B 列用法）全都能用
 * 「给定文档 + 位置列表 → 计划」表达。仓库测试零依赖（没有 jsdom 布局），把这段
 * 做成纯函数就能直接断言；DOM/React 只负责把计划画出来。
 *
 * ## 为什么不读其它文件的内容
 *
 * 列表要显示「该行上下文」，但客户端手上只有**当前文档**的文本。跨文件的位置只
 * 能显示 `路径:行号`（和符号候选列表的做法一致）；当前文件的命中可以顺手取那一
 * 行原文。不为一行上下文发起 N 个文件读取 —— 那会让 Ctrl+B 变成异步风暴。
 */
import { absolutePathOfFileUri, baseNameOfPath } from '@zhangzhian/dsh-ide-shared/path-link'
import type { EditorLanguageLocation } from './editor-language.js'

/** 选择列表最多显示多少条（再多就让用户用 Shift+F12 的完整结果面板；这里只是快速选）。 */
export const MAX_LOCATION_CHOICES = 100

/** 列表行里与「打开方式无关」的展示字段。 */
interface LocationChoiceBase {
  /** 1-based 行号（给人看的）。 */
  readonly line: number
  /** 0-based 列（跳转用）。 */
  readonly character: number
  /** 原始 URI（`file://` 或提供者 scheme；打开与"打不开"提示都用它）。 */
  readonly uri: string
  /** 展示用的文件名。 */
  readonly displayName: string
  /** 展示用的完整路径。 */
  readonly displayPath: string
  /** 该行上下文（仅当前文件能同步取到；其它文件省略）。 */
  readonly context?: string
}

/**
 * 列表里的一行（已归一成可直接渲染的形状）。
 *
 * 文件身份是**判别联合**，不让 `path` 兼职装两种东西（ADR-0028）：
 * - `file`：工作区相对路径（区内文件，选中时走 `openAt`）；
 * - `document`：提供者文档 URI（只读页签，选中时走 `openDocumentAt`）。
 *
 * 老宿主没有 `external` 标记的目标按"有 path = 区内、无 path = 外部"降级，仍进
 * `file` / `document` 两格，不造第三种状态。
 */
export type LocationChoice =
  | (LocationChoiceBase & { readonly kind: 'file'; readonly path: string })
  | (LocationChoiceBase & { readonly kind: 'document' })

/** 列表行的身份（文件用相对路径，文档用 URI；去重 / React key 共用）。 */
function identityOf(choice: LocationChoice): string {
  return choice.kind === 'file' ? choice.path : choice.uri
}

/** 选择列表的文档身份（当前编辑器）。 */
export interface LocationDocument {
  /** 当前文档的工作区相对路径 / jdt URI。 */
  readonly path: string
  /** 当前文档全文。 */
  readonly text: string
}

/** 列表空态该说哪一句（对应 locale 键）。 */
export type LocateEmptyKey =
  | 'symbol.referencesNone'
  | 'symbol.usagesNone'
  | 'symbol.implementationNone'
  | 'symbol.declarationNone'
  | 'symbol.typeDeclarationNone'

/** 列表标题该用哪一句（对应 locale 键）。 */
export type LocateTitleKey = 'symbol.usages' | 'symbol.locations'

/** 一次位置请求的「计划」。 */
export interface LocatePlan {
  /** 命中列表（已过滤 / 去重 / 限长）。 */
  readonly choices: readonly LocationChoice[]
  /** 这次是不是「在声明处列用法」（标题 / 空态文案不同）。 */
  readonly listingUsages: boolean
  /** 没有命中时该显示的文案键。 */
  readonly emptyMessageKey: LocateEmptyKey
  /** 列表标题键。 */
  readonly titleKey: LocateTitleKey
}

/** 声明名的源码区间（绝对偏移；由 `declaration-site.ts` 给出）。 */
export interface DeclarationNameRange {
  readonly from: number
  readonly to: number
}

/** 一次位置请求的种类（和命令表一致）。 */
export type LocationRequestKind = 'declaration' | 'implementation' | 'references' | 'typeDefinition'

/**
 * 路径归一（只用于比较：Windows 反斜杠与类源码 URI 都按正斜杠对齐）。
 *
 * @param path - 原始路径。
 * @returns 正斜杠路径。
 */
function normalizePath(path: string): string {
  return path.replaceAll('\\', '/')
}

/** 一行文本压缩成适合放进列表的上下文（多空白压成一个空格、限长）。 */
function contextOf(lineText: string): string | undefined {
  const trimmed = lineText.replace(/\s+/gu, ' ').trim()
  if (trimmed === '') return undefined
  return trimmed.length > 120 ? `${trimmed.slice(0, 119)}…` : trimmed
}

/**
 * UTF-8 百分号转义解码（展示用；坏转义原样返回）。
 * @param value - 原始 URI / 路径。
 * @returns 解码后的值。
 */
function decode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * LSP 位置列表 → 选择列表行。
 *
 * 收两种位置：工作区文件（有 `path`）与**新宿主显式标记的外部文档**（`external:
 * true`；列表里用 URI 当身份）。老宿主没有 `external` 的「只有 uri」目标保持旧
 * 行为（不进列表，由调用方按"区外"处理）—— 不把缺字段当第三种状态。
 *
 * 同一路径 + 同一行 + 同一列去重（引用结果偶尔重复）。
 *
 * @param document - 当前文档（取行上下文用）。
 * @param locations - LSP 返回的位置。
 * @returns 列表行（保持 LSP 顺序）。
 */
export function locationChoicesOf(
  document: LocationDocument,
  locations: readonly EditorLanguageLocation[],
): readonly LocationChoice[] {
  const docPath = normalizePath(document.path)
  const lines = document.text.split('\n')
  const seen = new Set<string>()
  const choices: LocationChoice[] = []
  for (const location of locations) {
    const external = location.external === true
    if (location.path === undefined && !external) continue
    const path = normalizePath(location.path ?? location.uri)
    const key = `${path}\u0000${String(location.line)}\u0000${String(location.character)}`
    if (seen.has(key)) continue
    seen.add(key)
    const line = location.line + 1
    const sameFile = path === docPath
    const context = sameFile ? contextOf(lines[location.line] ?? '') : undefined
    const shared = {
      line,
      character: location.character,
      uri: location.uri,
      displayName: baseNameOfPath(decode(path)),
      displayPath: external ? (absolutePathOfFileUri(location.uri) ?? decode(location.uri)) : path,
      ...(context === undefined ? {} : { context }),
    }
    choices.push(external ? { kind: 'document', ...shared } : { kind: 'file', path, ...shared })
    if (choices.length >= MAX_LOCATION_CHOICES) break
  }
  return choices
}

/**
 * 位置是不是「声明本身」（列用法时要把它从结果里去掉）。
 *
 * 引用结果默认 `includeDeclaration: true`（宿主这么传），所以声明处 Ctrl+B 的
 * 用法列表里会混进光标下这一行自己。按「同文件 + 同行 + 列落在声明名区间内」过滤。
 *
 * @param choice - 列表行。
 * @param document - 当前文档。
 * @param declarationName - 声明名的源码区间。
 * @returns 是声明本身时为 true。
 */
export function isDeclarationChoice(
  choice: LocationChoice,
  document: LocationDocument,
  declarationName: DeclarationNameRange,
): boolean {
  if (choice.kind !== 'file' || choice.path !== normalizePath(document.path)) return false
  const lineStart = lineStartOf(document.text, declarationName.from)
  const line = lineNumberAt(document.text, declarationName.from)
  if (choice.line !== line) return false
  const from = declarationName.from - lineStart
  const to = declarationName.to - lineStart
  return choice.character >= from && choice.character < Math.max(to, from + 1)
}

/**
 * 这次请求该不该按「在声明处列用法」处理。
 *
 * 只对**走通用语言服务的普通文档**生效：提供者文档（今天只有 jdt 类源码）的
 * 位置请求走各自的文档通道，声明/实现退化为定义（行为与票 06 一致）。
 *
 * @param kind - 请求种类。
 * @param declarationName - 光标下的声明名（不在声明处时 undefined）。
 * @param documentNavigation - 当前文档是不是提供者声明了文档内导航的文档。
 * @returns 要列用法时为 true。
 */
export function shouldListUsages(
  kind: LocationRequestKind,
  declarationName: DeclarationNameRange | undefined,
  documentNavigation: boolean,
): boolean {
  return kind === 'declaration' && !documentNavigation && declarationName !== undefined
}

/**
 * 把「种类 + 声明处判定 + LSP 位置」算成计划。
 *
 * @param input - 输入。
 * @returns 计划（行列表可能为空 = 显示空态文案）。
 */
export function planLocateResponse(input: {
  readonly document: LocationDocument
  readonly kind: LocationRequestKind
  readonly documentNavigation: boolean
  readonly declarationName: DeclarationNameRange | undefined
  readonly locations: readonly EditorLanguageLocation[]
}): LocatePlan {
  const listingUsages = shouldListUsages(input.kind, input.declarationName, input.documentNavigation)
  let choices = locationChoicesOf(input.document, input.locations)
  if (listingUsages && input.declarationName !== undefined) {
    choices = choices.filter((choice) => !isDeclarationChoice(choice, input.document, input.declarationName as DeclarationNameRange))
  }
  const emptyMessageKey: LocateEmptyKey = listingUsages
    ? 'symbol.usagesNone'
    : input.kind === 'references'
      ? 'symbol.referencesNone'
      : input.kind === 'implementation'
        ? 'symbol.implementationNone'
        : input.kind === 'typeDefinition'
          ? 'symbol.typeDeclarationNone'
          : 'symbol.declarationNone'
  return {
    choices,
    listingUsages,
    emptyMessageKey,
    titleKey: listingUsages ? 'symbol.usages' : 'symbol.locations',
  }
}

/**
 * 某个偏移所在行的行首偏移。
 *
 * @param text - 全文。
 * @param offset - 绝对偏移。
 * @returns 行首偏移。
 */
export function lineStartOf(text: string, offset: number): number {
  const index = text.lastIndexOf('\n', Math.max(0, offset - 1))
  return index === -1 ? 0 : index + 1
}

/**
 * 某个偏移所在的行号（1-based）。
 *
 * @param text - 全文。
 * @param offset - 绝对偏移。
 * @returns 行号。
 */
export function lineNumberAt(text: string, offset: number): number {
  let line = 1
  for (let index = text.indexOf('\n'); index !== -1 && index < offset; index = text.indexOf('\n', index + 1)) {
    line += 1
  }
  return line
}

/** 列表键盘动作。 */
export type ChooserKeyAction = 'next' | 'previous' | 'first' | 'last' | 'select' | 'cancel' | 'none'

/**
 * 键盘键名 → 列表动作。
 *
 * 只认这几种：↑↓ 移动、Home/End 到首尾、Enter 选、Esc 取消。其余（含 Tab、
 * 编辑键）一律放行给编辑器 —— 列表不该把用户的输入整个吞掉。
 *
 * @param key - `KeyboardEvent.key`。
 * @returns 动作。
 */
export function chooserKeyAction(key: string): ChooserKeyAction {
  switch (key) {
    case 'ArrowDown':
      return 'next'
    case 'ArrowUp':
      return 'previous'
    case 'Home':
      return 'first'
    case 'End':
      return 'last'
    case 'Enter':
      return 'select'
    case 'Escape':
      return 'cancel'
    default:
      return 'none'
  }
}

/**
 * 算移动后的列表下标（循环：末项往下回到首项，首项往上到末项）。
 *
 * @param index - 当前下标。
 * @param count - 条目数。
 * @param action - 移动动作。
 * @returns 新下标（`count === 0` 时恒为 0）。
 */
export function moveChooserIndex(
  index: number,
  count: number,
  action: 'next' | 'previous' | 'first' | 'last',
): number {
  if (count <= 0) return 0
  switch (action) {
    case 'next':
      return (index + 1) % count
    case 'previous':
      return (index - 1 + count) % count
    case 'first':
      return 0
    case 'last':
      return count - 1
  }
}

/**
 * 列表行的 React key（同一位置只出现一次，所以位置本身够稳定）。
 *
 * @param choice - 列表行。
 * @returns key。
 */
export function locationChoiceKey(choice: LocationChoice): string {
  return `${identityOf(choice)}\u0000${String(choice.line)}\u0000${String(choice.character)}`
}
