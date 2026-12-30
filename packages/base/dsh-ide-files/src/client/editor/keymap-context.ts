/**
 * `CodeEditor` props → 键位上下文（票 02 引入；票 04 泛化为语言能力路由）。
 *
 * ## 为什么从这里算，而不是在命令表里判断
 *
 * 「这个编辑器能不能跳声明 / 能不能移动成员」取决于 `CodeEditor` 的 props
 * （文件名、只读、会话、路径、提供者文档的导航身份）。命令表是全局单例，不该认识
 * React 的 props；`CodeEditor` 只在挂载时把 provider 绑到自己的 `EditorView` 上，
 * 命令执行时现取。
 *
 * ## 判据（票 04 起不再按「是不是 Java」）
 *
 * - **导航**：文件有本地语法能力（`local-syntax.ts`）**或**语言注册声明了
 *   `navigation` 能力位；还要有「文档身份」（会话 + 路径）。语言服务缺席时本地
 *   名字索引仍可兜底，所以入口不隐藏（与 0.6 Java 行为一致）。
 * - **提供者文档**：文档给了导航身份（`documentNavigation`）时按 URI 走它自己的
 *   通道；编辑器不认识 scheme / 提供者。
 * - **大纲**：本地语法有 `outline`（Java 的 Lezer 大纲）、语言注册声明了
 *   `structure`，**或** v2 编辑器语言贡献提供了 `structure.outline`。
 * - **移动成员**：本地语法声明 `moveMembers`（只有 Java 有；语言无关的判据）。
 *
 * ## 等价性对照（迁移前 → 现在）
 *
 * | 迁移前按条件装的 keymap | 现在的上下文条件 |
 * | --- | --- |
 * | `javaFor` 里 `symbolNavExtensions` + `javaLocateExtensions` | `navigation` |
 * | `javaFor` 里 `moveExtensions` | `moveMember` |
 * | `navigationHistoryFor`（有 sessionId + path） | `sessionId` + `path` |
 *
 * 条件不满足时命令处理器返回 false 放行 —— 与「这条键根本没装」的观察结果一致。
 */
import type { EditorKeymapContext } from '../keymap/index.js'
import { editorCapabilitiesOfFile, languageDescriptorForFile } from './editor-language.js'
import { localSyntaxFor } from './local-syntax.js'
import { getEditorLanguageRegistry } from './languages.js'
import { structureOfFile } from './editor-structure.js'

/** `CodeEditor` props 里与键位上下文有关的那部分（不依赖 React / 组件类型）。 */
export interface EditorKeymapProps {
  readonly fileName: string
  readonly readOnly: boolean
  readonly sessionId?: string | undefined
  readonly path?: string | undefined
  /** 提供者文档的导航身份（文档 URI）；普通文件省略。 */
  readonly documentNavigation?: { readonly uri: string } | undefined
  readonly onSave: () => void
}

/**
 * 从编辑器 props 算出键位上下文。
 *
 * @param props - 编辑器 props。
 * @returns 上下文。
 */
export function editorKeymapContextFor(props: EditorKeymapProps): EditorKeymapContext {
  const local = localSyntaxFor(props.fileName)
  const descriptor = languageDescriptorForFile(props.fileName)
  const v2 = structureOfFile(getEditorLanguageRegistry(), props.fileName)
  const v2Outline = typeof v2?.structure.outline === 'function'
  /*
   * 文档身份：普通文件用工作区相对路径；提供者文档用 URI（没有相对路径）。
   * 与迁移前 `javaFor` 的 readOnly 分支保持一致。
   */
  const documentPath = props.documentNavigation?.uri ?? props.path
  const hasIdentity = props.sessionId !== undefined && documentPath !== undefined
  /*
   * 提供者文档的导航能力由提供者声明（视图把文档 URI 转交成 `documentNavigation`），
   * 不再按 `readOnly + 类源码页签的 props` 猜。
   *
   * 大纲对提供者文档仍看语言能力位：外部只读源码（ADR-0028 票 03）没有本地语法，
   * 靠 `structure` 能力位；旧宿主拿不到语言表（descriptor undefined）时保留入口，
   * 打开后给可读空态，而不是"按了没反应"。
   */
  /*
   * 现有 `outlineHandler` 历史上复用 `locateOptionsOf`（它检查 `navigation`）取
   * 会话/路径，所以 Ctrl+F12 的可达性同时受 `navigation` 门禁约束。v2 贡献目前
   * 没有独立的导航能力位，只有 structure 兜底；大纲可用时一并放行 `navigation`，
   * 否则 v2-only 语言（无旧 runs 语言描述符）的大纲命令会被门禁静默吞掉。
   * 其余位置类命令仍会各自检查能力/服务并给出既有提示，不会伪造结果。
   */
  const navigation = props.documentNavigation !== undefined
    ? true
    : !props.readOnly &&
      hasIdentity &&
      (local?.navigation === true || descriptor?.capabilities.navigation === true || v2Outline)
  const outline = props.documentNavigation !== undefined
    ? local?.outline === true || v2Outline || descriptor === undefined || descriptor.capabilities.structure === true
    : !props.readOnly &&
      hasIdentity &&
      (local?.outline === true || v2Outline || descriptor?.capabilities.structure === true)
  const moveMember = !props.readOnly && local?.moveMembers === true
  return {
    sessionId: props.sessionId,
    path: props.path,
    documentPath,
    languageId: local?.languageId ?? descriptor?.languageId ?? v2?.languageId,
    knownLanguage: local !== undefined || descriptor !== undefined || v2 !== undefined,
    navigation,
    outline,
    moveMember,
    onSave: props.onSave,
  }
}

/**
 * 当前文件的语言 id（v2 Feature 请求用）。
 *
 * 判据顺序与 {@link editorKeymapContextFor} 一致：本地语法 / 语言注册描述符 /
 * v2 编辑器语言贡献；都没有时 undefined（调用方跳过 v2 请求）。
 *
 * @param fileName - 文件名（通常是工作区相对路径）。
 * @returns 语言 id 或 undefined。
 */
export function editorLanguageIdForFile(fileName: string): string | undefined {
  const local = localSyntaxFor(fileName)
  const descriptor = languageDescriptorForFile(fileName)
  const v2 = structureOfFile(getEditorLanguageRegistry(), fileName)
  return local?.languageId ?? descriptor?.languageId ?? v2?.languageId
}
