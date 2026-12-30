/**
 * 编辑器的**语言路由层**（票 04 / W7：Language Platform v2 后端）。
 *
 * ## 这一层解决的问题
 *
 * 编辑器只依赖「文件 → 语言 id → 能力位 / provider」，不认识具体语言。W7 起
 * **不再**接 runs 的 `devtoolsEditor`（旧 `editorLanguages` / `languageService*`
 * 回路面）：能力来自由文件自己拉取的 v2 provider 目录
 * （`GET /devtools-languages/providers`），语言身份来自 v2 `EditorLanguageRegistry`。
 *
 * ## 数据从哪来
 *
 * - **语言表**：`devtoolsEditorLanguages` 注册表里的 `LanguageDescriptor` +
 *   贡献（内置语法包 / 语言包注册）；`resolveFile` 统一解析文件 → 语言；
 * - **能力位**：`v2-providers.ts` 按 provider 的 `role` / `languages` / `features` /
 *   `status` / `availability` 计算；没有 provider 端点 / 没有 provider 时全 false；
 * - 组件通过 `useEditorLanguageRevision()` 订阅「语言表 / provider 目录已变化」，
 *   命令处理器则在每次按键时现取快照。
 *
 * `getEditorLanguageApi()` 始终返回同一个 v2 后端实例（`v2-editor-language-api.ts`）；
 * 没有桥 / 没有 provider 时各方法安静返回空结果，不抛给 React。
 */
import { useSyncExternalStore } from 'react'
import { getEditorLanguageRegistry, subscribeEditorLanguageRegistry } from './languages.js'
import { v2EditorLanguageApi } from './v2-editor-language-api.js'
import {
  editorLanguageDescriptorOfFile,
  editorLanguageDescriptorsOf,
  refreshLanguageProviders,
  type V2ProviderFetchOptions,
} from './v2-providers.js'

/** 语言服务状态阶段。 */
export type EditorLanguagePhase = 'stopped' | 'starting' | 'installing' | 'indexing' | 'ready' | 'failed'

/** 归一化后的编辑器能力位（10 个固定键，全 boolean）。 */
export interface EditorLanguageCapabilities {
  readonly navigation: boolean
  readonly references: boolean
  readonly structure: boolean
  readonly diagnostics: boolean
  readonly runAnchors: boolean
  readonly hover: boolean
  readonly completion: boolean
  readonly declaration: boolean
  readonly typeDefinition: boolean
  readonly workspaceSymbols: boolean
}

/** 一种语言的编辑器注册描述（由 v2 注册表 + provider 目录投影）。 */
export interface EditorLanguageDescriptor {
  readonly languageId: string
  readonly extensions: readonly string[]
  readonly capabilities: EditorLanguageCapabilities
  /** 这个语言 id 有没有 v2 provider 在服务它（决定要不要做请求）。 */
  readonly hasLanguageService: boolean
  /**
   * 这门语言有没有调试适配器 provider（宿主 `debug-adapter` 角色声明了该语言）。
   */
  readonly debug: boolean
}

/** 语言服务当前状态（编辑器闸门的输入）。 */
export interface EditorLanguageStatus {
  readonly phase: EditorLanguagePhase
  readonly progress?: number
  readonly message?: string
  /** 由 v2 provider Feature 声明投影出的能力矩阵（缺失 = false）。 */
  readonly capabilities: Readonly<Record<string, boolean>>
}

/** 一个跳转目标。 */
export interface EditorLanguageLocation {
  readonly path?: string
  readonly uri: string
  readonly line: number
  readonly character: number
  /**
   * 目标是本工作区外的文档（ADR-0028）。
   *
   * 字段缺失 = 调用方按「有 path = 区内、无 path = 外部」降级，
   * **不要**把 `undefined` 当第三种状态。
   */
  readonly external?: boolean
}

/** 只读外部源码文档（与 runs 契约 `EditorSourceDocument` 同形）。 */
export interface EditorLanguageSourceDocument {
  readonly uri: string
  readonly label: string
  readonly detail?: string
  readonly languageId?: string
  readonly text: string
  readonly readOnly: true
  readonly origin: 'workspace' | 'toolchain' | 'dependency' | 'server'
}

/** 外部文档正文的失败码（5 个）。 */
export type EditorLanguageDocumentFailureCode =
  | 'not-allowed'
  | 'not-found'
  | 'too-large'
  | 'binary'
  | 'unavailable'

/** 外部文档正文结果（失败 = 可读码 + 原因；不抛）。 */
export type EditorLanguageDocumentContent =
  | { readonly ok: true; readonly value: EditorLanguageSourceDocument }
  | {
      readonly ok: false
      readonly failure: {
        readonly code: EditorLanguageDocumentFailureCode
        readonly message: string
      }
    }

/** 外部文档位置请求的种类。 */
export type EditorLanguageDocumentLocationKind = 'definition' | 'declaration' | 'references' | 'hover'

/**
 * 外部文档上的一次位置 / 悬停结果（ADR-0028 票 03）。
 */
export type EditorLanguageDocumentLocation =
  | { readonly kind: 'hover'; readonly text?: string }
  | {
      readonly kind: 'definition' | 'declaration' | 'references'
      readonly locations: readonly EditorLanguageLocation[]
    }

/** 一条诊断。 */
export interface EditorLanguageDiagnostic {
  readonly path: string
  readonly line: number
  readonly character: number
  /** 区间终点（0-based；可选）。 */
  readonly endLine?: number
  /** 区间终点的列（0-based、UTF-16 码元；可选）。 */
  readonly endCharacter?: number
  readonly severity: 'error' | 'warning' | 'info' | 'hint'
  readonly message: string
  readonly source?: string
  /** Language Platform v2 聚合诊断的来源 providerId（canonical `<pack>#<id>`）。 */
  readonly providerId?: string
  /** 诊断码（v2 透传）。 */
  readonly code?: string | number
  /** 诊断标签（v2 透传）。 */
  readonly tags?: readonly ('unnecessary' | 'deprecated')[]
}

/** 文件大纲里的一个符号（平铺，`depth` 表层级）。 */
export interface EditorLanguageSymbol {
  readonly name: string
  readonly kind: number
  readonly line: number
  readonly character: number
  readonly depth: number
}

/** 工作区符号（带 URI / 可选工作区路径）。 */
export interface EditorLanguageWorkspaceSymbol {
  readonly name: string
  readonly container?: string
  readonly kind: number
  readonly uri: string
  readonly path?: string
  readonly line: number
  readonly character: number
}

/** 文本位置（0-based 行 / 列；与 shared `EditorTextPosition` 同形）。 */
export interface EditorLanguageTextPosition {
  readonly line: number
  readonly character: number
}

/** 一个文本区间（`[start, end)`；与 shared `EditorTextRange` 同形）。 */
export interface EditorLanguageTextRange {
  readonly start: EditorLanguageTextPosition
  readonly end: EditorLanguageTextPosition
}

/** 一条文本编辑（与 shared `EditorTextEdit` 同形）。 */
export interface EditorLanguageTextEdit {
  readonly range: EditorLanguageTextRange
  readonly newText: string
}

/** 一个工作区内文件的文本编辑（重命名结果）。 */
export interface EditorLanguageWorkspaceFileEdit {
  readonly path: string
  readonly edits: readonly EditorLanguageTextEdit[]
}

/** 跨文件重命名的全部文本编辑（`changes` 为空 = 没有可改内容）。 */
export interface EditorLanguageWorkspaceEdit {
  readonly changes: readonly EditorLanguageWorkspaceFileEdit[]
}

/** 重命名结果（不抛；失败给可读原因）。 */
export type EditorLanguageRenameOutcome =
  | { readonly ok: true; readonly value: EditorLanguageWorkspaceEdit }
  | { readonly ok: false; readonly message: string }

/**
 * 一条补全候选（由 v2 CompletionItem 归一；0.8 增量可选字段）。
 */
export interface EditorLanguageCompletionItem {
  readonly label: string
  /** 插入文本；省略 = 用 `label`。 */
  readonly insertText?: string
  /** 插入格式（v2 透传；`snippet` 在插入前由共享展开器展开）。 */
  readonly insertTextFormat?: 'plainText' | 'snippet'
  /** 细节（类型签名 / 文档首行）。 */
  readonly detail?: string
  /** LSP `CompletionItemKind` 数字。 */
  readonly kind?: number
  /** 主插入编辑（精确区间）。 */
  readonly textEdit?: EditorLanguageTextEdit
  /** 附加编辑（自动 import）。 */
  readonly additionalTextEdits?: readonly EditorLanguageTextEdit[]
  /** 过滤文本（省略 = 用 `label` 过滤）。 */
  readonly filterText?: string
  /** 排序文本（LSP 字典序；透传给 CodeMirror）。 */
  readonly sortText?: string
}

/** 工作区符号查询结果（不抛；不支持 / 未就绪 / 截断都说清楚）。 */
export interface EditorLanguageWorkspaceSymbols {
  readonly symbols: readonly EditorLanguageWorkspaceSymbol[]
  readonly truncated?: boolean
  readonly supported: boolean
  readonly reason?: string
  readonly phase?: string
  readonly endpointMissing?: boolean
}

/**
 * 编辑器消费的通用语言路由面（v2 后端实现；所有方法**不抛**，能力不足 /
 * provider 不在 / 请求失败时返回空结果或 undefined）。
 */
export interface EditorLanguageApi {
  languages(): Promise<readonly EditorLanguageDescriptor[]>
  status(sessionId: string, path: string): Promise<EditorLanguageStatus>
  close(sessionId: string, path: string): void
  definition(
    sessionId: string,
    path: string,
    line: number,
    character: number,
    signal?: AbortSignal,
  ): Promise<readonly EditorLanguageLocation[]>
  references(
    sessionId: string,
    path: string,
    line: number,
    character: number,
    signal?: AbortSignal,
  ): Promise<readonly EditorLanguageLocation[]>
  declaration(
    sessionId: string,
    path: string,
    line: number,
    character: number,
    signal?: AbortSignal,
  ): Promise<readonly EditorLanguageLocation[]>
  typeDefinition(
    sessionId: string,
    path: string,
    line: number,
    character: number,
    signal?: AbortSignal,
  ): Promise<readonly EditorLanguageLocation[]>
  implementation(
    sessionId: string,
    path: string,
    line: number,
    character: number,
    signal?: AbortSignal,
  ): Promise<readonly EditorLanguageLocation[]>
  hover(
    sessionId: string,
    path: string,
    line: number,
    character: number,
    signal?: AbortSignal,
  ): Promise<string | undefined>
  /**
   * 按光标位置取补全候选（0-based 行 / 列）。
   *
   * 空数组 = 没有候选 / 该语言不支持 / 服务失败 —— 补全层安静不弹窗。
   *
   * `text` 是编辑器当前缓冲区快照（作为 v2 overlay `document` 随请求发送）。
   */
  completion(
    sessionId: string,
    path: string,
    line: number,
    character: number,
    signal?: AbortSignal,
    text?: string,
  ): Promise<readonly EditorLanguageCompletionItem[]>
  /** 重命名光标处符号（`text` 是当前编辑器全文快照；不支持/越界时给可读失败）。 */
  rename(
    sessionId: string,
    path: string,
    line: number,
    character: number,
    newName: string,
    text: string,
    signal?: AbortSignal,
  ): Promise<EditorLanguageRenameOutcome>
  /**
   * 读一份**工作区外**的只读文档正文（`file://` 外部源码或 `jdt://` 类源码）。
   * v2 宿主经 `POST /devtools-languages/document` 提供；旧宿主/无端点时安静降级为
   * `{ ok:false, failure:{ code:'unavailable' } }`（可读提示，不抛）。
   */
  documentContent?(sessionId: string, uri: string): Promise<EditorLanguageDocumentContent>
  /**
   * 外部文档上的定义 / 声明 / 引用 / 悬停；旧宿主/失败/超时返回 undefined。
   */
  documentLocation?(
    sessionId: string,
    uri: string,
    line: number,
    character: number,
    kind: EditorLanguageDocumentLocationKind,
    signal?: AbortSignal,
  ): Promise<EditorLanguageDocumentLocation | undefined>
  documentSymbols(sessionId: string, path: string): Promise<readonly EditorLanguageSymbol[]>
  workspaceSymbols(
    sessionId: string,
    query: string,
    limit?: number,
    signal?: AbortSignal,
    languageId?: string,
  ): Promise<EditorLanguageWorkspaceSymbols>
}

// ───────────────────────────── 订阅 / 修订号 ─────────────────────────────

/** 初始修订号。 */
let revision = 0

/** 监听者。 */
const listeners = new Set<() => void>()

/** 通知订阅者。 */
function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // 观察者失败不影响语言表状态。
    }
  }
}

/** 修订号 +1 并通知订阅者。 */
function bumpRevision(): void {
  revision += 1
  notify()
}

/** 最近一次 provider 目录刷新（`editorLanguagesReady` 等待它）。 */
let loading: Promise<void> | undefined

/**
 * 拉一次 v2 provider 目录并刷新能力快照。
 *
 * 失败（无端点 / 网络错误 / 响应不合法）保持上一份快照；成功且内容变化时
 * 修订号 +1 并通知订阅者。
 *
 * @param options - 可选 fetch 注入（测试用；省略 = 全局同源 fetch）。
 * @returns 刷新完成。
 */
export function refreshEditorLanguages(options: V2ProviderFetchOptions = {}): Promise<void> {
  const task = refreshLanguageProviders(options)
    .then((changed) => {
      if (changed) bumpRevision()
    })
    .catch(() => undefined)
  loading = task
  return task
}

/**
 * 等首轮 provider 目录拉取完成（测试 / 首次渲染前用；真实组件不阻塞）。
 * 若还没开始过刷新，会发起一次。
 * @param options - 可选 fetch 注入（测试用）。
 */
export async function editorLanguagesReady(options: V2ProviderFetchOptions = {}): Promise<void> {
  if (loading === undefined) void refreshEditorLanguages(options)
  await loading
}

/**
 * 当前 v2 编辑器语言路由面。
 * @returns 始终可用的 v2 实现（没有 provider 时各能力返回空 / undefined）。
 */
export function getEditorLanguageApi(): EditorLanguageApi {
  return v2EditorLanguageApi
}

/**
 * 当前语言表快照（由 v2 注册表 + provider 目录实时投影）。
 * @returns 语言描述（按 v2 注册表注册顺序）。
 */
export function getEditorLanguages(): readonly EditorLanguageDescriptor[] {
  return editorLanguageDescriptorsOf(getEditorLanguageRegistry())
}

/**
 * 语言表 / 能力目录的修订号（订阅用）。
 * @returns 每次变化 +1。
 */
export function getEditorLanguageRevision(): number {
  return revision
}

/**
 * 订阅语言表 / 能力目录变化。
 * @param listener - 变化回调。
 * @returns 退订函数。
 */
export function subscribeEditorLanguages(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * React 绑定：当前语言路由面（v2 后端恒定实例）。
 * @returns 语言路由面。
 */
export function useEditorLanguageApi(): EditorLanguageApi {
  return useSyncExternalStore(
    subscribeEditorLanguages,
    getEditorLanguageApi,
    getEditorLanguageApi,
  )
}

/**
 * React 绑定：语言表修订号（用于在语言表 / provider 目录就绪后重算能力门禁）。
 * @returns 修订号。
 */
export function useEditorLanguageRevision(): number {
  return useSyncExternalStore(subscribeEditorLanguages, getEditorLanguageRevision, getEditorLanguageRevision)
}

/** v2 注册表变化（语言 / 贡献注册或注销）也要刷新修订号。 */
subscribeEditorLanguageRegistry(() => {
  bumpRevision()
})

// ───────────────────────────── 纯查询助手 ─────────────────────────────

/**
 * 某个文件对应哪种语言（由 v2 注册表统一解析文件 → 语言）。
 * @param path - 文件路径。
 * @returns 描述；没有 v2 语言注册 / 注册表缺席时 undefined。
 */
export function languageDescriptorForFile(path: string): EditorLanguageDescriptor | undefined {
  return editorLanguageDescriptorOfFile(getEditorLanguageRegistry(), path)
}

/**
 * 把一份能力声明归一化：缺失的可选位补 `false`。
 *
 * @param capabilities - 可能缺键的能力声明。
 * @returns 10 个固定键的布尔表。
 */
export function normalizeEditorCapabilities(
  capabilities: Partial<EditorLanguageCapabilities> | undefined,
): EditorLanguageCapabilities {
  return {
    navigation: capabilities?.navigation === true,
    references: capabilities?.references === true,
    structure: capabilities?.structure === true,
    diagnostics: capabilities?.diagnostics === true,
    runAnchors: capabilities?.runAnchors === true,
    hover: capabilities?.hover === true,
    completion: capabilities?.completion === true,
    declaration: capabilities?.declaration === true,
    typeDefinition: capabilities?.typeDefinition === true,
    workspaceSymbols: capabilities?.workspaceSymbols === true,
  }
}

/**
 * 位置目标是不是工作区外的文档。
 *
 * @param location - 语言服务返回的位置。
 * @returns 外部文档时 true。
 */
export function isExternalLocation(location: {
  readonly path?: string | undefined
  readonly external?: boolean | undefined
}): boolean {
  if (location.external === true) return true
  if (location.external === false) return false
  return location.path === undefined
}

/**
 * 某个文件的语言能力位（归一化后）。
 * @param path - 文件路径。
 * @returns 能力位；没有注册者时 undefined（入口隐藏，但不报错）。
 */
export function editorCapabilitiesOfFile(path: string): EditorLanguageCapabilities | undefined {
  const descriptor = languageDescriptorForFile(path)
  return descriptor === undefined ? undefined : normalizeEditorCapabilities(descriptor.capabilities)
}

/**
 * 某个文件有没有声明某个能力位。
 * @param path - 文件路径。
 * @param capability - 能力位名字。
 * @returns 声明了且为 true 时 true。
 */
export function hasEditorCapability(path: string, capability: keyof EditorLanguageCapabilities): boolean {
  return editorCapabilitiesOfFile(path)?.[capability] === true
}

/**
 * 某个文件的语言有没有 v2 provider 服务（同步/请求前的闸门）。
 * @param path - 文件路径。
 * @returns 有服务时 true。
 */
export function hasLanguageServiceForFile(path: string): boolean {
  return languageDescriptorForFile(path)?.hasLanguageService === true
}

/**
 * 当前 v2 provider 目录里有没有任何声明了 diagnostics 能力的语言。
 *
 * Problems 面板用它区分「没有诊断服务（不可用空态）」与「有服务、等待首份快照」。
 * @returns 至少一门语言声明了 diagnostics 且有 provider 时 true。
 */
export function hasAnyDiagnosticsProvider(): boolean {
  return getEditorLanguages().some(
    (descriptor) => descriptor.hasLanguageService && descriptor.capabilities.diagnostics === true,
  )
}

/**
 * 语言服务状态是不是"能用"（ready / indexing —— 索引中也能答一部分）。
 * @param status - 状态。
 * @returns 可以试着请求时 true。
 */
export function languageUsable(status: EditorLanguageStatus): boolean {
  return status.phase === 'ready' || status.phase === 'indexing'
}
