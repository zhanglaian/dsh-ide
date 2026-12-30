/**
 * 文件编辑器的 **Language Platform v2 编辑器语言注册表接入层**。
 *
 * W7 之后 `files` 不再持有任何静态语法表：原 `FACTORIES` / 语言缓存 / 行式 JSON
 * tokenizer 已迁出到内置语法包 `@zhangzhian/dsh-ide-builtin-syntax`（JSON、Markdown、
 * HTML、CSS、YAML 与其余只提供高亮的模式），Python / TypeScript / Vue / Java 由各自
 * 语言包通过公开的 `EditorLanguageRegistry` 注册面提供。
 *
 * 本模块只负责：
 * - 当前接入的 v2 注册表（`dsh-ide-files` 客户端 apply 时经
 *   `ctx.get('devtoolsEditorLanguages')` 注入；服务卸载时传 undefined 清空）；
 * - 订阅注册表内容变化（`CodeEditor` 据此重新解析语言贡献）；
 * - 缓存「已经异步加载好的」贡献语法扩展，供编辑器同步查询。
 *
 * 没有 v2 注册表、文件没有 v2 贡献或语法尚未加载时，`loadedLanguageFor` 一律返回
 * `[]`（纯文本）；编辑器仍可打开与编辑，**不再回退任何静态语法表**。
 */
import type { Extension } from '@codemirror/state'
import type { EditorLanguageContribution } from '@zhangzhian/dsh-ide-shared/language-v2'
import type { EditorLanguageRegistryLike } from './editor-language-contributions.js'

/** 当前消费的 v2 编辑器语言注册表（缺省 undefined → 全部纯文本）。 */
let editorLanguageRegistry: EditorLanguageRegistryLike | undefined

/** 注册表服务替换的订阅者（`CodeEditor` 据此重新解析当前文件）。 */
const registryListeners = new Set<() => void>()

/** 注册表服务版本号：set/clear 时递增，供 React `useSyncExternalStore` 快照。 */
let registryRevision = 0

/** 当前注册表内容订阅的退订闭包（注册表实例替换/卸载时释放）。 */
let unsubscribeRegistryContent: (() => void) | undefined

/** 已加载的 v2 贡献语法（按注册表实例 + 贡献身份缓存；WeakMap 不拖住旧注册表）。 */
interface LoadedContributionLanguage {
  readonly contribution: EditorLanguageContribution
  readonly extension: Extension
}

const loadedByRegistry = new WeakMap<object, Map<string, LoadedContributionLanguage>>()

/**
 * 设置当前 v2 编辑器语言注册表（`dsh-ide-files` 客户端 apply 时经
 * `ctx.get('devtoolsEditorLanguages')` 注入；服务卸载时传 undefined 清空）。
 *
 * 设置/清空会递增注册表版本并通知订阅者；重复设置同一个实例是空操作。
 *
 * @param registry - v2 注册表（结构兼容 `EditorLanguageRegistryLike`）或 undefined。
 */
export function setEditorLanguageRegistry(registry: EditorLanguageRegistryLike | undefined): void {
  if (editorLanguageRegistry === registry) return
  if (unsubscribeRegistryContent !== undefined) {
    try {
      unsubscribeRegistryContent()
    } catch {
      // 退订失败不影响切换。
    }
    unsubscribeRegistryContent = undefined
  }
  editorLanguageRegistry = registry
  if (registry !== undefined && typeof registry.subscribe === 'function') {
    let lastRevision: number | undefined
    try {
      lastRevision = typeof registry.getRevision === 'function' ? registry.getRevision() : undefined
    } catch {
      lastRevision = undefined
    }
    try {
      const unsubscribe = registry.subscribe(() => {
        if (editorLanguageRegistry !== registry) return
        // 语法加载状态变化也会通知订阅者但不改内容 revision；这里只转发内容变化，
        // 避免异步加载触发编辑器 effect 自我取消的抖动。
        let current: number | undefined
        try {
          current = typeof registry.getRevision === 'function' ? registry.getRevision() : undefined
        } catch {
          current = undefined
        }
        if (current !== undefined && current === lastRevision) return
        if (current !== undefined) lastRevision = current
        notifyRegistryListeners()
      })
      if (typeof unsubscribe === 'function') unsubscribeRegistryContent = unsubscribe
    } catch {
      unsubscribeRegistryContent = undefined
    }
  }
  notifyRegistryListeners()
}

/** 通知全部注册表服务订阅者（递增服务版本号）。 */
function notifyRegistryListeners(): void {
  registryRevision += 1
  for (const listener of [...registryListeners]) {
    try {
      listener()
    } catch {
      // 观察者异常不影响注册表状态。
    }
  }
}

/** 当前 v2 编辑器语言注册表（未接入时为 undefined）。 */
export function getEditorLanguageRegistry(): EditorLanguageRegistryLike | undefined {
  return editorLanguageRegistry
}

/** 订阅 v2 注册表服务接入/卸载；返回退订闭包。 */
export function subscribeEditorLanguageRegistry(listener: () => void): () => void {
  registryListeners.add(listener)
  return () => {
    registryListeners.delete(listener)
  }
}

/** 当前 v2 注册表服务版本号（`useSyncExternalStore` 快照）。 */
export function editorLanguageRegistryRevision(): number {
  return registryRevision
}

/**
 * 记住某个贡献已加载出的语言扩展（异步加载完成后由编辑器调用）。
 *
 * 只有该贡献仍是当前注册表里的那一份时才缓存，避免已卸载/替换的旧贡献污染
 * 同步查询；没有注册表时是空操作。
 *
 * @param contribution - 加载对应的编辑器贡献对象。
 * @param extension - `loadContributionExtension` 的结果（可为 `[]` 表示纯文本）。
 */
export function rememberContributionLanguage(
  contribution: EditorLanguageContribution,
  extension: Extension,
): void {
  const registry = editorLanguageRegistry
  if (registry === undefined) return
  let current: EditorLanguageContribution | undefined
  try {
    current = registry.get(contribution.languageId)
  } catch {
    current = undefined
  }
  if (current !== contribution) return
  let entries = loadedByRegistry.get(registry)
  if (entries === undefined) {
    entries = new Map<string, LoadedContributionLanguage>()
    loadedByRegistry.set(registry, entries)
  }
  entries.set(contribution.languageId, { contribution, extension })
}

/** 当前注册表下该贡献的已加载扩展；未加载/贡献已替换时 undefined。 */
function loadedContributionLanguage(registry: EditorLanguageRegistryLike, contribution: EditorLanguageContribution): LoadedContributionLanguage | undefined {
  const entry = loadedByRegistry.get(registry)?.get(contribution.languageId)
  if (entry === undefined || entry.contribution !== contribution) return undefined
  return entry
}

/**
 * 取一个文件**已经加载好**的 v2 语言扩展（同步、只查本地缓存）。
 *
 * 完整的加载流程在 `loadContributionExtension`（异步）：`CodeEditor` 解析文件 →
 * `loadSyntax` → `languageExtensionFor`，加载完成后调用
 * {@link rememberContributionLanguage} 记入本缓存；这里只服务编辑器挂载 / 切换文件
 * 时同步取到已加载的那一份。
 *
 * 没有 v2 注册表、文件没有 v2 贡献、贡献语法尚未加载（或加载失败后记入的是空数组）
 * 时一律返回 `[]`（纯文本）—— **不再回退任何静态语法表**。
 *
 * @param name - 文件名（或任意路径；由注册表统一做文件 → 贡献解析，不读盘）。
 * @returns 已加载的语言扩展；否则 `[]`（CodeMirror 接受空数组 = 纯文本）。
 */
export function loadedLanguageFor(name: string): Extension {
  const registry = editorLanguageRegistry
  if (registry === undefined) return []
  let contribution: EditorLanguageContribution | undefined
  try {
    contribution = registry.resolveFile(name).contribution
  } catch {
    contribution = undefined
  }
  if (contribution === undefined) return []
  const loaded = loadedContributionLanguage(registry, contribution)
  return loaded === undefined ? [] : loaded.extension
}
