/**
 * Language Platform v2 —— 客户端编辑器语言注册表（ADR-0035 §4）。
 *
 * 按 `languageId` 寻址编辑器贡献：静态元数据（editing / snippets / structure /
 * embedded）随注册即可查询；语法加载器只在真正需要时（打开对应语言文件）经
 * `loadSyntax` 懒加载，并按语言缓存结果或失败状态。
 *
 * 本模块是纯 TypeScript：不依赖 DOM、React、CodeMirror 或 Cordis，也不在 import
 * 时触碰任何宿主全局，只消费 shared `language-v2` 契约的值与类型。因此它既能在
 * 浏览器 bundle 里运行，也能在 Node 测试里直接导入编译产物。
 */
import {
  editorContributionProblem,
  languageDescriptorProblem,
  reconcileEditorManifest,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type {
  CompletionItem,
  DshPackManifest,
  EditorEditingMetadata,
  EditorLanguageContribution,
  EditorStructureContribution,
  EditorSyntaxSupport,
  EmbeddedLanguageContribution,
  LanguageDescriptor,
  LanguageId,
  ManifestReconciliation,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  expandSnippet,
  parseSnippets,
  snippetCompletionItems,
  type SnippetDefinition,
  type SnippetMap,
} from './snippets.js'

/** `syntaxStateOf` 的返回值：不存在 / 未加载 / 加载中 / 已加载 / 失败。 */
export type EditorSyntaxState = 'missing' | 'idle' | 'loading' | 'loaded' | 'failed'

/** 已在表里的语法状态（`missing` 由“当前没有贡献或没有 syntax”推导，不落表）。 */
type LoadedSyntaxState = Exclude<EditorSyntaxState, 'missing'>

/**
 * 文件 → 语言/编辑器贡献的解析结果。
 *
 * 两个字段都可选：认不出文件时为空对象；只有语言描述符（没有编辑器贡献）时
 * 只带 `descriptor`；已注册语言描述符且有编辑器贡献时两者都有。
 */
export interface EditorFileResolution {
  readonly descriptor?: LanguageDescriptor
  readonly contribution?: EditorLanguageContribution
}

/**
 * 可注册的 snippet 定义的结构形状（与 `snippets.ts` 的 `SnippetDefinition` 对齐）。
 *
 * 片段定义由语言包/贡献注册方提供，通常直接来自 `snippets/<lang>.json`。
 */
export type SnippetDefinitionLike = SnippetDefinition

/**
 * `snippetCompletions` 在共享 `CompletionItem.data` 上附带的编辑器元数据。
 *
 * `insertText` 已经是展开后的纯文本；`cursorOffset` 是相对插入文本开头的
 * UTF-16 初始光标偏移（优先首个非零 tabstop，再回退 `$0` / 末尾）。
 * `selectionEndOffset` 可选：首个占位符带默认文本时给出其结束偏移，编辑器可
 * 选中这段默认文本，使继续输入直接替换它。使用结构形状消费，不要求跨 bundle
 * import。
 */
export interface SnippetCompletionMetadata {
  readonly cursorOffset: number
  readonly selectionEndOffset?: number
}

/**
 * 单个语言的语法加载状态。
 *
 * `contribution` 记录创建该状态时对应的贡献对象：贡献被卸载/替换后，旧条目的
 * 迟到加载结果即使返回，也因身份不匹配而被丢弃，不会污染新贡献。
 */
interface SyntaxEntry {
  readonly contribution: EditorLanguageContribution
  readonly languageId: LanguageId
  state: LoadedSyntaxState
  /** `loading` 期间的共享 Promise；其他状态为 undefined。 */
  promise: Promise<EditorSyntaxSupport | undefined> | undefined
  /** `loaded` 时缓存的语法支持。 */
  support: EditorSyntaxSupport | undefined
  /** `failed` 时的可读原因（`syntaxErrorOf`）。 */
  error: string | undefined
}

/** 加载结束的两种归宿（用判别联合区分，避免把 `reject(undefined)` 误当成功）。 */
type SyntaxOutcome =
  | { readonly ok: true; readonly support: unknown }
  | { readonly ok: false; readonly error: unknown }

/** `syntax.load()` 的合法返回：对象且 `extension !== undefined`（null 也算已定义）。 */
function isSyntaxSupport(value: unknown): value is EditorSyntaxSupport {
  return typeof value === 'object' && value !== null && (value as { extension?: unknown }).extension !== undefined
}

/**
 * 客户端编辑器语言注册表。
 *
 * 生命周期约定：
 * - `register` / `unregister` 改变表内容时 `revision + 1` 并通知订阅者；
 * - 语法加载状态变化（idle → loading → loaded / failed）只通知订阅者，不改 revision；
 * - 语法加载失败一律回退为 `undefined`（调用方按纯文本处理），绝不向调用方抛出；
 * - 注册/加载操作都不依赖具体语言 id：语言能力完全来自注册进去的贡献对象。
 */
export class EditorLanguageRegistry {
  /** 语言 id → 语言描述符登记项（与贡献注册相互独立）。 */
  private readonly languageEntries = new Map<LanguageId, { readonly descriptor: LanguageDescriptor }>()
  /** 贡献 id → 贡献（`list()` 的顺序即注册顺序）。 */
  private readonly byId = new Map<string, EditorLanguageContribution>()
  /** languageId → 贡献 id（一个语言只允许一份编辑器贡献）。 */
  private readonly idByLanguage = new Map<LanguageId, string>()
  /** 贡献 id → 注册时捕获的 languageId（用于注销时精确定位缓存，不受对象后续变更影响）。 */
  private readonly languageById = new Map<string, LanguageId>()
  /** languageId → 语法加载状态（与当前贡献身份绑定，陈旧条目视为不存在）。 */
  private readonly syntaxByLanguage = new Map<LanguageId, SyntaxEntry>()
  /** languageId → 已注册的片段定义（与编辑器贡献相互独立，由注册方负责清理）。 */
  private readonly snippetsByLanguage = new Map<LanguageId, SnippetMap>()
  private readonly listeners = new Set<() => void>()
  private revision = 0

  /**
   * 注册一个语言描述符（`LanguageDescriptor`：id / name / fileMatch）。
   *
   * 与编辑器贡献注册相互独立：语言包先注册描述符（文件 → 语言 id 由注册表统一
   * 解析），再按 `languageId` 注册编辑器贡献。校验先于落表：描述符非法、语言 id
   * 重复、扩展名或精确文件名已被其它语言占用时抛可读 Error，且不改变表内容、
   * revision 或通知订阅者。
   *
   * @param descriptor - 语言描述符（扩展名须小写带点）。
   * @returns 幂等的注销闭包；只删自己注册的那一份。
   */
  registerLanguage(descriptor: LanguageDescriptor): () => void {
    const problem = languageDescriptorProblem(descriptor)
    if (problem !== undefined) throw new Error(problem)
    if (this.languageEntries.has(descriptor.id)) {
      throw new Error(`language "${descriptor.id}" is already registered`)
    }
    for (const extension of descriptor.fileMatch.extensions) {
      for (const entry of this.languageEntries.values()) {
        if (entry.descriptor.fileMatch.extensions.includes(extension)) {
          throw new Error(`extension "${extension}" is already claimed by language "${entry.descriptor.id}"`)
        }
      }
    }
    for (const fileName of descriptor.fileMatch.fileNames ?? []) {
      for (const entry of this.languageEntries.values()) {
        if ((entry.descriptor.fileMatch.fileNames ?? []).includes(fileName)) {
          throw new Error(`file name "${fileName}" is already claimed by language "${entry.descriptor.id}"`)
        }
      }
    }
    const entry = { descriptor }
    this.languageEntries.set(descriptor.id, entry)
    this.changed()
    let active = true
    return () => {
      if (!active) return
      active = false
      if (this.languageEntries.get(descriptor.id) !== entry) return
      this.languageEntries.delete(descriptor.id)
      this.changed()
    }
  }

  /**
   * 按 id 取语言描述符。
   *
   * @param languageId - 语言 id。
   * @returns 描述符；未注册时 undefined。
   */
  language(languageId: LanguageId): LanguageDescriptor | undefined {
    return this.languageEntries.get(languageId)?.descriptor
  }

  /**
   * 全部已注册语言描述符（注册顺序）。
   *
   * @returns 新数组；修改它影响不到注册表。
   */
  languages(): readonly LanguageDescriptor[] {
    return [...this.languageEntries.values()].map((entry) => entry.descriptor)
  }

  /**
   * 文件 → 语言 id：先精确文件名（兼容 `/` 与 `\`），再小写扩展名，最后首行正则。
   *
   * 只使用调用方传入的路径/文件名与（可选）首行文本，**不读盘**。每类内按注册
   * 顺序返回首个命中的语言；非法首行正则视为不匹配。
   *
   * @param file - 文件名或路径。
   * @param firstLine - 可选的首行文本（只在给了它时尝试 `fileMatch.firstLine`）。
   * @returns 命中的语言 id；没有时 undefined。
   */
  languageOf(file: string, firstLine?: string): LanguageId | undefined {
    const normalized = file.replaceAll('\\', '/')
    const slash = normalized.lastIndexOf('/')
    const base = slash === -1 ? normalized : normalized.slice(slash + 1)
    for (const entry of this.languageEntries.values()) {
      if ((entry.descriptor.fileMatch.fileNames ?? []).includes(base)) return entry.descriptor.id
    }
    const dot = base.lastIndexOf('.')
    if (dot > 0) {
      const extension = base.slice(dot).toLowerCase()
      for (const entry of this.languageEntries.values()) {
        if (entry.descriptor.fileMatch.extensions.includes(extension)) return entry.descriptor.id
      }
    }
    if (firstLine !== undefined) {
      for (const entry of this.languageEntries.values()) {
        const pattern = entry.descriptor.fileMatch.firstLine
        if (pattern === undefined) continue
        let matched = false
        try {
          matched = new RegExp(pattern).test(firstLine)
        } catch {
          matched = false
        }
        if (matched) return entry.descriptor.id
      }
    }
    return undefined
  }

  /**
   * 解析文件对应的语言描述符与编辑器贡献（文件 → 语言 id 的统一入口）。
   *
   * `languageOf` 的结果用于查描述符与同 `languageId` 的编辑器贡献；不读盘。
   * 认不出文件时返回 `{}`；语言没有编辑器贡献时只返回 `descriptor`。
   *
   * @param file - 文件名或路径。
   * @param firstLine - 可选的首行文本（与 `languageOf` 相同）。
   * @returns `{ descriptor?, contribution? }`。
   */
  resolveFile(file: string, firstLine?: string): EditorFileResolution {
    const languageId = this.languageOf(file, firstLine)
    if (languageId === undefined) return {}
    const descriptor = this.languageEntries.get(languageId)?.descriptor
    const contribution = this.get(languageId)
    return {
      ...(descriptor === undefined ? {} : { descriptor }),
      ...(contribution === undefined ? {} : { contribution }),
    }
  }

  /**
   * 注册一个编辑器语言贡献。
   *
   * 校验顺序固定：shared `editorContributionProblem`（静态形状）→ 贡献 id 重复 →
   * 该 `languageId` 已有贡献。任何一项不通过都抛可读 Error，且不改变表内容、
   * revision 或订阅者通知。
   *
   * @param contribution - 编辑器语言贡献。
   * @returns 幂等的注销闭包；只撤自己注册的那一份（同 v1 注册表模式）。
   */
  register(contribution: EditorLanguageContribution): () => void {
    const problem = editorContributionProblem(contribution)
    if (problem !== undefined) throw new Error(problem)
    const { id, languageId } = contribution
    if (this.byId.has(id)) {
      throw new Error(`editor contribution "${id}" is already registered`)
    }
    const owner = this.idByLanguage.get(languageId)
    if (owner !== undefined) {
      throw new Error(
        `language "${languageId}" already has editor contribution "${owner}" (editor contribution "${id}" cannot claim it)`,
      )
    }

    this.byId.set(id, contribution)
    this.idByLanguage.set(languageId, id)
    this.languageById.set(id, languageId)
    // 正常路径下该语言不会残留语法状态（unregister 已清理）；这里再清一次做防御，
    // 确保新贡献从 idle 开始，不会命中任何旧缓存。
    this.syntaxByLanguage.delete(languageId)
    this.changed()

    let active = true
    return () => {
      if (!active) return
      active = false
      // 防重注册竞态：外部可能已按 id 注销过，同一 id 又被别的贡献重新注册。
      if (this.byId.get(id) !== contribution) return
      this.unregister(id)
    }
  }

  /**
   * 按贡献 id 注销。
   *
   * 删除登记项并清理该语言对应的语法缓存/状态（含进行中的加载，其迟到结果将被
   * 丢弃）。成功时通知订阅者并 `revision + 1`。
   *
   * @param id - 贡献 id。
   * @returns 确实删除了登记项时为 true；未知 id 返回 false（不通知、不改 revision）。
   */
  unregister(id: string): boolean {
    const contribution = this.byId.get(id)
    if (contribution === undefined) return false
    this.byId.delete(id)
    const languageId = this.languageById.get(id)
    this.languageById.delete(id)
    if (languageId !== undefined) {
      if (this.idByLanguage.get(languageId) === id) this.idByLanguage.delete(languageId)
      this.syntaxByLanguage.delete(languageId)
    }
    this.changed()
    return true
  }

  /**
   * 按语言 id 取贡献。
   *
   * @param languageId - 语言 id。
   * @returns 编辑器贡献；没有时 undefined（调用方回退纯文本，不抛）。
   */
  get(languageId: LanguageId): EditorLanguageContribution | undefined {
    const id = this.idByLanguage.get(languageId)
    return id === undefined ? undefined : this.byId.get(id)
  }

  /**
   * 按贡献 id 取贡献。
   *
   * @param id - 贡献 id（注意不是 languageId）。
   * @returns 编辑器贡献；没有时 undefined。
   */
  getById(id: string): EditorLanguageContribution | undefined {
    return this.byId.get(id)
  }

  /**
   * 全部已注册贡献（注册顺序）。
   *
   * @returns 新数组；修改它影响不到注册表。
   */
  list(): readonly EditorLanguageContribution[] {
    return [...this.byId.values()]
  }

  /**
   * 某语言是否已有编辑器贡献。
   *
   * @param languageId - 语言 id。
   * @returns 有贡献时为 true。
   */
  has(languageId: LanguageId): boolean {
    return this.idByLanguage.has(languageId)
  }

  /**
   * 订阅注册表变化（注册/注销，以及语法加载状态变化）。
   *
   * @param listener - 每次变化后调用；不传参。
   * @returns 退订闭包；退订本身不改变 revision、不通知任何监听者，可重复调用。
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * 表内容版本号（缓存失效用）。
   *
   * 从 0 起；只有真正改变登记内容的注册/注销才 +1，语法加载状态变化不计入。
   *
   * @returns 当前 revision。
   */
  getRevision(): number {
    return this.revision
  }

  /**
   * 某语言的编辑元数据（注释、括号、缩进、tab 等）。
   *
   * @param languageId - 语言 id。
   * @returns 元数据；无贡献或未声明时为 undefined。
   */
  editingOf(languageId: LanguageId): EditorEditingMetadata | undefined {
    return this.get(languageId)?.editing
  }

  /**
   * 某语言的 snippet 相对路径列表。
   *
   * @param languageId - 语言 id。
   * @returns 已声明的路径；无贡献或未声明时为空数组。
   */
  snippetsOf(languageId: LanguageId): readonly string[] {
    return this.get(languageId)?.snippets ?? []
  }

  /**
   * 按语言注册片段定义（纯数据；不要求该语言已有编辑器贡献）。
   *
   * 定义先经 `parseSnippets` 校验并复制，非法形状抛带 snippet 名与字段名的
   * Error，且不改变表内容/revision/订阅者。同一语言已有片段定义时抛错（避免
   * 静默覆盖）；注销后可重新注册。注册/注销成功时 revision + 1 并通知订阅者。
   *
   * @param languageId - 语言 id（非空字符串）。
   * @param definitions - `snippet 名 → 定义` 表（prefix/body/description?/scope?）。
   * @returns 幂等的注销闭包；只删自己注册的那一份。
   */
  registerSnippetDefinitions(
    languageId: LanguageId,
    definitions: Readonly<Record<string, SnippetDefinitionLike>>,
  ): () => void {
    if (typeof languageId !== 'string' || languageId.trim() === '') {
      throw new Error('registerSnippetDefinitions: languageId must be a non-empty string')
    }
    const parsed = parseSnippets(definitions)
    if (this.snippetsByLanguage.has(languageId)) {
      throw new Error(`snippets for language "${languageId}" are already registered`)
    }
    this.snippetsByLanguage.set(languageId, parsed)
    this.changed()
    let active = true
    return () => {
      if (!active) return
      active = false
      if (this.snippetsByLanguage.get(languageId) !== parsed) return
      this.snippetsByLanguage.delete(languageId)
      this.changed()
    }
  }

  /**
   * 某语言的片段补全项（无 LSP 也可用）。
   *
   * 在 `snippetCompletionItems` 的基础上把每条 `insertText` 展开为可直接插入的
   * 纯文本（占位符之后的内容保留），`insertTextFormat` 相应为 `'plainText'`，
   * 并通过 `data: { cursorOffset, selectionEndOffset? }` 给出首个占位符的初始
   * 光标与默认文本选区。没有注册片段时返回 `[]`。
   *
   * @param languageId - 语言 id。
   * @returns 新的共享 `CompletionItem[]`（每次调用重新生成，修改不影响注册表）。
   */
  snippetCompletions(languageId: LanguageId): readonly CompletionItem[] {
    const definitions = this.snippetsByLanguage.get(languageId)
    if (definitions === undefined) return []
    return snippetCompletionItems(definitions, languageId).map((item) => {
      const expanded = expandSnippet(item.insertText ?? '')
      const metadata: SnippetCompletionMetadata =
        expanded.selectionEndOffset === undefined
          ? { cursorOffset: expanded.cursorOffset }
          : { cursorOffset: expanded.cursorOffset, selectionEndOffset: expanded.selectionEndOffset }
      return {
        ...item,
        insertText: expanded.text,
        insertTextFormat: 'plainText',
        data: metadata,
      }
    })
  }

  /**
   * 某语言的本地结构兜底贡献（大纲 / 折叠 / 扩展选择）。
   *
   * @param languageId - 语言 id。
   * @returns 结构贡献；无贡献或未声明时为 undefined。
   */
  structureOf(languageId: LanguageId): EditorStructureContribution | undefined {
    return this.get(languageId)?.structure
  }

  /**
   * 某语言的嵌入/注入语言贡献。
   *
   * @param languageId - 语言 id。
   * @returns 嵌入贡献；无贡献或未声明时为 undefined。
   */
  embeddedOf(languageId: LanguageId): EmbeddedLanguageContribution | undefined {
    return this.get(languageId)?.embedded
  }

  /**
   * 某语言当前的语法加载状态。
   *
   * @param languageId - 语言 id。
   * @returns 无贡献或无 syntax 时为 `missing`；否则为 `idle` / `loading` / `loaded` / `failed`。
   */
  syntaxStateOf(languageId: LanguageId): EditorSyntaxState {
    const contribution = this.get(languageId)
    if (contribution === undefined || contribution.syntax === undefined) return 'missing'
    const entry = this.syntaxByLanguage.get(languageId)
    if (entry === undefined || entry.contribution !== contribution) return 'idle'
    return entry.state
  }

  /**
   * 某语言最近一次语法加载失败的原因。
   *
   * @param languageId - 语言 id。
   * @returns 失败消息（Error.message 或 String(error)，或非法返回的说明）；
   *   未失败、无贡献/无 syntax 或贡献已替换时为 undefined。
   */
  syntaxErrorOf(languageId: LanguageId): string | undefined {
    const contribution = this.get(languageId)
    if (contribution === undefined || contribution.syntax === undefined) return undefined
    const entry = this.syntaxByLanguage.get(languageId)
    if (entry === undefined || entry.contribution !== contribution) return undefined
    return entry.error
  }

  /**
   * 懒加载某语言的语法支持。
   *
   * - 只有调用本方法才会调用 `contribution.syntax.load()`；注册本身不触发加载。
   * - 处于 `loading` 时并发调用返回**同一个** in-flight Promise，且只调用一次 `load()`。
   * - 成功要求结果是对象且 `extension !== undefined`：缓存支持、状态 `loaded`，后续直接返回缓存。
   * - 抛错（含同步抛错）或非法返回：状态 `failed`，`syntaxErrorOf` 记录消息，本方法 resolve 为
   *   `undefined`——**绝不 reject/同步抛出**；失败后不再重试。
   * - 无贡献或无 syntax：立即 resolve 为 `undefined`（状态 `missing`）。
   * - 加载完成时若该语言贡献已被注销或替换，结果被丢弃（resolve 为 `undefined`），不落地状态、
   *   不通知订阅者，避免旧加载污染新贡献。
   * - 状态变化通知订阅者，但不改变 revision。
   *
   * @param languageId - 语言 id。
   * @returns 语法支持；缺失/失败/已过期时为 undefined。
   */
  loadSyntax(languageId: LanguageId): Promise<EditorSyntaxSupport | undefined> {
    const contribution = this.get(languageId)
    const syntax = contribution?.syntax
    if (contribution === undefined || syntax === undefined) return Promise.resolve(undefined)

    let entry = this.syntaxByLanguage.get(languageId)
    if (entry === undefined || entry.contribution !== contribution) {
      entry = {
        contribution,
        languageId,
        state: 'idle',
        promise: undefined,
        support: undefined,
        error: undefined,
      }
      this.syntaxByLanguage.set(languageId, entry)
    }
    // 下面的 const 绑定让闭包里的类型收窄稳定（entry 是 SyntaxEntry）。
    const current: SyntaxEntry = entry
    if (current.state === 'loaded') return Promise.resolve(current.support)
    if (current.state === 'failed') return Promise.resolve(undefined)
    if (current.state === 'loading') return current.promise ?? Promise.resolve(undefined)

    // 先建立 deferred Promise 并置为 loading，再通知订阅者：通知回调里重入 loadSyntax
    // 也能拿到同一个 Promise；通知之后才真正调用 load()。
    let resolveSettled: (value: EditorSyntaxSupport | undefined) => void = () => {}
    const settled = new Promise<EditorSyntaxSupport | undefined>((resolve) => {
      resolveSettled = resolve
    })
    current.state = 'loading'
    current.error = undefined
    current.promise = settled
    this.notify()

    // 观察者在 loading 通知里可能已注销/替换该贡献；此时不再调用旧加载器。
    if (this.syntaxByLanguage.get(languageId) !== current || this.get(languageId) !== contribution) {
      resolveSettled(undefined)
      return settled
    }

    let pending: Promise<unknown>
    try {
      pending = Promise.resolve(syntax.load())
    } catch (error) {
      // 同步抛错也按加载失败处理，绝不让 loadSyntax 同步抛出。
      pending = Promise.reject(error)
    }
    void pending.then(
      (support: unknown) => {
        resolveSettled(this.settleSyntax(languageId, current, contribution, { ok: true, support }))
      },
      (error: unknown) => {
        resolveSettled(this.settleSyntax(languageId, current, contribution, { ok: false, error }))
      },
    )
    return settled
  }

  /**
   * manifest 的编辑器声明与当前客户端注册对账。
   *
   * 只对账 editor contribution（不要求客户端知道语言/provider 注册表），直接委托 shared
   * `reconcileEditorManifest(manifest, this.list())`：缺失、未知、语言不匹配、重复都报。
   *
   * @param manifest - 语言包 manifest。
   * @returns 对账结果。
   */
  reconcileManifest(manifest: DshPackManifest): ManifestReconciliation {
    return reconcileEditorManifest(manifest, this.list())
  }

  /**
   * 落地一次已结束的语法加载。
   *
   * 先校验该条目仍是当前贡献的状态（未卸载、未替换）；过期结果直接丢弃，不改状态也不通知。
   */
  private settleSyntax(
    languageId: LanguageId,
    entry: SyntaxEntry,
    contribution: EditorLanguageContribution,
    outcome: SyntaxOutcome,
  ): EditorSyntaxSupport | undefined {
    if (this.syntaxByLanguage.get(languageId) !== entry || this.get(languageId) !== contribution) {
      return undefined
    }
    if (!outcome.ok) {
      entry.state = 'failed'
      entry.error = outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
      entry.support = undefined
      entry.promise = undefined
      this.notify()
      return undefined
    }
    if (!isSyntaxSupport(outcome.support)) {
      entry.state = 'failed'
      entry.error = 'syntax.load() must resolve to an object with an "extension" property'
      entry.support = undefined
      entry.promise = undefined
      this.notify()
      return undefined
    }
    entry.state = 'loaded'
    entry.support = outcome.support
    entry.error = undefined
    entry.promise = undefined
    this.notify()
    return outcome.support
  }

  /** 登记内容变化：先递增 revision 再通知（监听者读到的是本次变化后的版本号）。 */
  private changed(): void {
    this.revision += 1
    this.notify()
  }

  /**
   * 通知全部订阅者（遍历快照，允许回调里退订/再订阅）。
   *
   * 订阅者是观察者：单个监听者抛错不得破坏注册表状态，也不得让 loadSyntax 违背
   * “绝不抛”的约定，因此这里吞掉监听者异常并继续通知其余监听者。
   */
  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // 观察者失败不影响注册表本身；没有日志端口，保持纯函数式静默。
      }
    }
  }
}
