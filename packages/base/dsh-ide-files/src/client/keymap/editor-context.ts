/**
 * 每个编辑器实例的键位上下文：命令处理器要从这里拿「这个编辑器是谁、能不能做」。
 *
 * ## 为什么需要它
 *
 * 票 01 的分派器是**一个** `any` 绑定，命令处理器只拿到 `EditorView`。但迁移过来
 * 的 Java 导航要知道 `sessionId` / 文档路径，保存要知道这个编辑器自己的 `onSave`，
 * 「移动成员」要知道是不是可编辑的 Java 文档 —— 这些都在 `CodeEditor` 的 props 里。
 *
 * 所以 `CodeEditor` 挂载时把一个 **provider**（每次按键现取）绑到实例上；命令
 * 执行时用 `editorKeymapContext(view)` 取当前值。用 provider 而不是快照，是因为
 * props 会变（切文件、只读切换、sessionId 变化），而分派器不重建视图。
 *
 * ## 迁移前后的行为等价
 *
 * 迁移前这些能力是**按编辑器条件装 keymap**的（`javaFor` 只在 Java / 有会话路径 /
 * 非只读时装）。现在只有一个分派器，等价性落在上下文布尔值上：
 *
 * - `javaNavigation`：等价于「原来会装 symbol-nav + java-locate keymap」；
 * - `moveMember`：等价于「原来会装 moveExtensions」；
 * - `sessionId` + `path`：等价于「原来会装导航历史 keymap」。
 *
 * 处理器在条件不满足时返回 false（放行），事件照旧落到 CodeMirror / 平台 ——
 * 和迁移前「这条键根本没装」的观察结果一致。
 */
import type { EditorView } from '@codemirror/view'

/**
 * 一个编辑器实例的键位上下文（由 `CodeEditor` 的 props 派生）。
 *
 * 票 04 起判据是「语言能力位 / 本地语法能力」，不再有 `java*` 字段。
 */
export interface EditorKeymapContext {
  /** 会话 id（宿主用它解析工作区根）；未知时 undefined。 */
  readonly sessionId: string | undefined
  /** 文档的工作区相对路径（导航历史用；类源码页签是 jdt URI）；未知时 undefined。 */
  readonly path: string | undefined
  /** 位置类端点用的文档标识（普通文件 = 相对路径；类源码页签 = jdt URI）。 */
  readonly documentPath: string | undefined
  /** 这个文件的语言 id（本地语法或语言注册给出的）；未知时 undefined。 */
  readonly languageId: string | undefined
  /** 编辑器认不认识这个文件的语言（本地语法或语言注册任一存在）。 */
  readonly knownLanguage: boolean
  /** 位置类导航可用（语言能力位或本地名字索引兜底；类源码页签走旧桥）。 */
  readonly navigation: boolean
  /** 大纲可用（本地语法或语言服务 `structure` 能力位）。 */
  readonly outline: boolean
  /** 「移动成员」可用（仅本地语法声明 moveMembers 的可编辑文档）。 */
  readonly moveMember: boolean
  /** 保存回调（`Ctrl+S` 命令用）。 */
  readonly onSave: (() => void) | undefined
}

/** 每次按键现取上下文（props 会变，视图不会重建）。 */
export type EditorKeymapContextProvider = () => EditorKeymapContext

/** 实例 → provider（WeakMap：视图被销毁后自动释放）。 */
const providers = new WeakMap<EditorView, EditorKeymapContextProvider>()

/**
 * 把一个编辑器实例和它的上下文 provider 绑定。
 *
 * @param view - 编辑器。
 * @param provider - 现取上下文的函数。
 * @returns 解绑函数（视图销毁时调）。
 */
export function bindEditorKeymapContext(view: EditorView, provider: EditorKeymapContextProvider): () => void {
  providers.set(view, provider)
  return () => {
    providers.delete(view)
  }
}

/**
 * 取一个编辑器的当前键位上下文。
 *
 * @param view - 编辑器。
 * @returns 上下文；没绑（理论上不该发生）时 undefined。
 */
export function editorKeymapContext(view: EditorView): EditorKeymapContext | undefined {
  return providers.get(view)?.()
}
