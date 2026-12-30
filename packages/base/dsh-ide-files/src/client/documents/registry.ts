/**
 * **文档提供者注册表**：按 URI scheme 认领「不是工作区文件」的只读文档（ADR-0028）。
 *
 * ## 为什么需要它
 *
 * 票 13 的 jar / JDK 类源码页签是一条 Java 专有旁路：页签目标上挂
 * `virtual: ClassSourceIdentity`，正文由 `ClassSourceViewer` 画，编辑器里到处按
 * `jdt://` 前缀判特殊情况。每多一种外部来源（工具链自带的存根、stdlib、远端文件
 * 系统）就要再抄一遍这条旁路。
 *
 * 这里把它收成标准模型：**文档身份 = URI**。页签只记 `{ uri, provider }`，
 * 「这是哪种文档、怎么画」由注册表按 scheme 分派。
 *
 * ## 分三层，别合并
 *
 * | 层 | 位置 | 职责 | 为什么分开 |
 * |---|---|---|---|
 * | 注册表（本文件） | `documents/registry.ts` | 认领（scheme）+ 标题 + 能力位 | 必须是**纯数据**：页签状态机（`tabs/store.ts`）要在 Node 里 import 它，拉不动 React / CodeMirror |
 * | 提供者 | `documents/*.ts` | 一个 scheme 的认领与标题 | 认 scheme 的代码只出现在这里；加来源 = 加文件 + 注册表一行 |
 * | 正文视图 | `view/DocumentHost.tsx` | provider id → 视图组件 | 视图要 React，不能进状态机的 import 图 |
 *
 * ## 这一层的边界
 *
 * 登记项是「认领 + 标题 + 只读 + 文档内导航能力位」。正文与符号（spec 里的
 * `open` / `symbolsOf`）将来由提供者交出来 —— 那时正文视图也由提供者给出，
 * `view/DocumentHost.tsx` 的映射表随之消失。现在不预埋空壳方法。
 */
import { baseName } from '../../contract.js'
import { fileExternalDocument } from './file-external.js'
import { jdtDocument } from './jdt.js'

/** 一份文档的身份。页签的稳定 key 就是 `uri`（与 `FileTarget.path` 同一个值）。 */
export interface DocumentRef {
  /** 文档身份：提供者 scheme 的绝对 URI。 */
  readonly uri: string
  /** 认领它的提供者 id。 */
  readonly provider: string
}

/**
 * 认领时能拿到的会话事实（今天只有工作区根）。
 *
 * 为什么给事实而不是让注册表 import 宿主：注册表要能在 Node 测试里 import，
 * 不能拉 React / Remote；工作区根是 `openDocument()` 调用方已经知道的事实。
 */
export interface DocumentProviderFacts {
  /** 工作区根绝对路径；未知时省略（持久化恢复 / 旧宿主还没给根）。 */
  readonly workspaceRoot?: string | undefined
}

/**
 * 提供者文档的**文档内导航通道**。
 *
 * - `language-service`：走通用语言服务的文档位置端点（外部只读源码）。
 *
 * 编辑器按通道分派，不认识任何 scheme / 提供者 id；加一种来源只是加一个提供者。
 */
export type DocumentNavigationChannel = 'language-service'

/** 一个文档提供者。 */
export interface DocumentProvider {
  /** 稳定标识（`jdt`）。 */
  readonly id: string
  /** 认领的 URI scheme（`jdt`）。 */
  readonly scheme: string
  /**
   * 只读是**能力位**，不是"路径在区外"的副作用（ADR-0028 D5）。
   *
   * 区外文件将来也可能可编辑（远端文件系统），所以视图只信这个位，
   * 不根据 URI 形状推断"能不能改"。
   */
  readonly readOnly: boolean
  /**
   * 文档所属语言（可选）。文档 URI 没有可解析的扩展名（`jdt://…/String.class`）
   * 或扩展名不由 v2 编辑器语言注册表认领时，用它路由文档内悬停 / 位置请求。
   */
  readonly languageId?: string
  /**
   * 文档内有**位置类导航**（定义 / 引用 / 声明）时走哪条通道。
   *
   * 省略 = 只读死文本（还没有文档内跳转）。编辑器只按通道分派，不按 URI 前缀
   * 或提供者 id 猜；外部只读源码走通用语言服务端点。
   */
  readonly navigation?: DocumentNavigationChannel
  /** 页签标题（`String · JDK · java.base`）。 */
  labelOf(uri: string): string
  /**
   * 可选：同一 scheme 下进一步限定认领范围。
   *
   * 今天是给 `file-external` 用的 —— 它只该认领**工作区外**的 `file:`。省略 =
   * 认领整个 scheme。
   */
  claims?(uri: string, facts: DocumentProviderFacts): boolean
}

/**
 * 提供者正文视图收到的入参（`view/document-host.tsx` 造，提供者的视图组件收）。
 *
 * 不含 React：注册表与状态机共用这个形状，视图层只是接收方。
 */
export interface DocumentViewInput {
  /** 所在会话（取内容 / 让宿主解析工作区用）。 */
  readonly sessionId: string
  /** 文档身份。 */
  readonly document: DocumentRef
  /** 提供者声明的只读能力位（`DocumentProvider.readOnly`）。 */
  readonly readOnly: boolean
}

/** 已登记的提供者（按登记顺序，同 scheme 先登记者优先）。 */
const providers: DocumentProvider[] = []

/**
 * 登记一个提供者（插件启动时调；内置的 `jdt` 在模块加载时登记）。
 *
 * @param provider - 提供者。
 */
export function registerDocumentProvider(provider: DocumentProvider): void {
  providers.push(provider)
}

/**
 * 按提供者 id 找登记项（页签里存的就是它）。
 *
 * @param ref - 文档身份。
 * @returns 提供者；未登记时为 `undefined`（调用方按"不认识"降级）。
 */
export function documentProviderOf(ref: Pick<DocumentRef, 'provider'> | undefined): DocumentProvider | undefined {
  if (ref === undefined) return undefined
  return providers.find((provider) => provider.id === ref.provider)
}

/**
 * 按 URI 的 scheme 找提供者 —— 这就是「scheme 分派」的全部。
 *
 * @param uri - 任意 URI / 路径。
 * @returns 提供者；没有提供者认领这个 scheme（含不是 URI 的工作区相对路径）时为 `undefined`。
 */
export function documentProviderForUri(
  uri: string | undefined,
  facts: DocumentProviderFacts = {},
): DocumentProvider | undefined {
  const scheme = documentSchemeOf(uri)
  if (scheme === undefined || uri === undefined) return undefined
  return providers.find((provider) => provider.scheme === scheme && (provider.claims?.(uri, facts) ?? true))
}

/**
 * 提供者文档的导航**通道**（编辑器据此分派，不认识 scheme / 提供者 id）。
 *
 * @param uri - 工作区相对路径或文档 URI。
 * @param facts - 认领要用的会话事实（工作区根）。
 * @returns 通道；没有提供者认领 / 未声明导航时为 `undefined`。
 */
export function documentNavigationChannelOf(
  uri: string | undefined,
  facts: DocumentProviderFacts = {},
): DocumentNavigationChannel | undefined {
  return documentProviderForUri(uri, facts)?.navigation
}

/**
 * 这个字符串是**提供者认领的文档**吗（编辑器里唯一该问的问题）。
 *
 * 取代原来的 `isClassDocument(path)`（`path.startsWith('jdt://')`）：判据从
 * "Java 的 URI 长什么样"变成"有没有提供者认领这个 scheme"。
 *
 * @param uri - 工作区相对路径或文档 URI。
 * @returns 有提供者认领时为 `true`。
 */
export function isDocumentUri(uri: string | undefined): boolean {
  return documentProviderForUri(uri) !== undefined
}

/**
 * URI → 文档身份。
 *
 * @param uri - URI。
 * @returns 身份；没有提供者认领时为 `undefined`（不是文档，按工作区文件处理）。
 */
export function documentRefOf(
  uri: string | undefined,
  facts: DocumentProviderFacts = {},
): DocumentRef | undefined {
  const provider = documentProviderForUri(uri, facts)
  if (provider === undefined || uri === undefined) return undefined
  return { uri, provider: provider.id }
}

/**
 * 文档标题（页签条上显示的名字）。
 *
 * @param ref - 文档身份。
 * @returns 标题；提供者不认识（坏持久化数据）时降级成 URI 末段 —— 不抛错、不白屏。
 */
export function documentLabelOf(ref: DocumentRef): string {
  const provider = documentProviderOf(ref)
  if (provider === undefined) return baseName(ref.uri)
  return provider.labelOf(ref.uri)
}

/**
 * 取 URI 的 scheme。
 *
 * 只认 `scheme:rest` 的形状；工作区相对路径（`src/A.java`）没有 scheme。
 * Windows 盘符（`C:\x`）会被读成 `c` —— 没有提供者认领它，所以无害。
 *
 * @param uri - 任意 URI / 路径。
 * @returns 小写 scheme；没有时为 `undefined`。
 */
export function documentSchemeOf(uri: string | undefined): string | undefined {
  if (typeof uri !== 'string') return undefined
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/u.exec(uri)
  return match?.[1]?.toLowerCase()
}

registerDocumentProvider(jdtDocument)
registerDocumentProvider(fileExternalDocument)
