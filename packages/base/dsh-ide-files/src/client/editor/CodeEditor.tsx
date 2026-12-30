/**
 * CodeMirror 6 的 React 包装。
 *
 * ## 为什么不引 `@uiw/react-codemirror`
 *
 * 那个包自己带一层主题和一堆默认插件，会和平台的皮肤契约打架；而我们要的
 * 只是"一个受控的 EditorView"。这个包装不到 200 行，而且 `Compartment` 让
 * 语言 / 折行 / 只读三项可以**热切换**而不用重建视图（重建会丢掉撤销栈和
 * 光标位置 —— 用户在编辑时切一下折行，改动就白做了）。
 *
 * ## 受控但不失控
 *
 * `value` 是**外部权威**（重新载入磁盘版本时它会变），但编辑器自己也在改它。
 * 直接"每次 render 都把 value 灌进去"会让光标跳回开头。所以：
 *
 * - 只有 `value` 与 `view.state.doc` **真的不同**时才 dispatch（真·外部变更），
 *   而且比较要**忽略行尾**：CodeMirror 的文档模型只有 LF，`doc.toString()` 会把
 *   磁盘上的 `\r\n` 拼成 `\n`。按裸字符串比，每个 CRLF 文件一挂载就会被全量
 *   重写一遍（见 `contract.ts` 的 `normalizeEol`）。
 * - 自己产生的变化先记进 `lastEmitted`，避免回声
 * - 程序性 dispatch 不算"用户改动"：`onFirstChange` 只该由用户输入触发
 *
 * ## 预览标签自动固定
 *
 * `onFirstChange` 只在**本次挂载后的第一次用户改动**时调一次 —— 它把预览标签
 * 升级为固定页签（VSCode 同款）。之后不再调。
 */
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Compartment, EditorState, type Extension } from '@codemirror/state'
import { sameTextIgnoringEol } from '../../contract.js'
import {
  EditorView,
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  getIndentUnit,
  indentOnInput,
  indentUnit,
} from '@codemirror/language'
import { filesEditorTheme } from './theme.js'
import { findPanelExtension, findPhrasesExtension, findPhrasesSignature } from './search-panel.js'
import {
  getEditorLanguageRegistry,
  editorLanguageRegistryRevision,
  loadedLanguageFor,
  rememberContributionLanguage,
  subscribeEditorLanguageRegistry,
} from './languages.js'
import {
  loadContributionExtension,
  snippetAutocompleteSourceForFile,
} from './editor-language-contributions.js'
import {
  structureFoldChanged,
  structureFoldExtension,
  structureFoldRevisionField,
} from './editor-structure.js'
import { toggleBreakpointAt, debugExtensions, type DebugTarget } from './debug.js'
import { indentUnitOf } from './indent.js'
import { runGutterExtensions, type RunMenuHost } from './run-gutter.js'
import { testGutterExtensions } from './test-gutter.js'
import { RunMenuLayer } from './run-menu.js'
import { completionExtension } from './completion-extension.js'
import { diagnosticsExtensionsFor } from './diagnostics-extension.js'
import { moveGestureExtensions } from './move-gesture.js'
import { symbolNavExtensions } from './symbol-nav.js'
import { LanguageHoverLayer } from './language-hover-card.js'
import {
  bindEditorKeymapContext,
  editorKeymapExtension,
  executeKeymapCommand,
  hasKeymapCommand,
} from '../keymap/index.js'
import { enterEditor, focusAt, rememberPosition } from './nav-history.js'
import { editorKeymapContextFor } from './keymap-context.js'
import { closeLocationChooserPort } from './location-chooser-port.js'
import { peekReveal, settleReveal, subscribeReveal } from '../view/nav.js'
import { readScroll, rememberScroll } from './scroll-memory.js'
import type { EditorDebugApi } from './debug-api.js'
import type { EditorRunApi } from './run-api.js'
import type { EditorTestApi } from './test-api.js'
import {
  editorCapabilitiesOfFile,
  hasEditorCapability,
  hasLanguageServiceForFile,
  useEditorLanguageApi,
  useEditorLanguageRevision,
  type EditorLanguageApi,
} from './editor-language.js'
import { localSyntaxFor, DOCUMENT_HOVER_SYNTAX } from './local-syntax.js'
import { documentRefOf } from '../documents/registry.js'
import { symbolNavigationEnabled } from './symbol-nav.js'
import { registerEditorBuffer } from './editor-buffers.js'
import { disposeInlineAssistForView } from './inline-assist-port.js'
import {
  executeLspCommandViaV2,
  formatEditorInPlace,
  openV2CodeActions,
  refreshEditorsFromPreview,
  v2FeatureBridgeForSession,
  v2FeatureKeymap,
} from './v2-features.js'
import { openRefactorMenuAt } from './v2-refactor.js'
import { resolveV2EditorContext, v2LanguageIdForFile } from './v2-context.js'
import { inlayHintsExtension } from './v2-inlay-hints.js'
import { v2DiagnosticsExtension } from './v2-diagnostics.js'
import { semanticTokensExtension } from './v2-semantic-tokens.js'
import { signatureHelpExtension } from './v2-signature-help.js'

/** 编辑器 props。 */
export interface CodeEditorProps {
  /** 当前文本（外部权威）。 */
  readonly value: string
  /** 文件名（决定语法）。 */
  readonly fileName: string
  /** 会话 id（符号跳转要用它让宿主解析工作区；不知道时省略）。 */
  readonly sessionId?: string
  /** 工作区相对路径（"跳到某一行"、符号跳转的 `from` 参数用；不知道时省略）。 */
  readonly path?: string
  /** 只读（大文件、非文本、或用户手动切换）。 */
  readonly readOnly: boolean
  /** 软换行。 */
  readonly wrap: boolean
  /** 文本变化。 */
  readonly onChange: (value: string) => void
  /** `Mod-S`。 */
  readonly onSave: () => void
  /** 本次挂载后的第一次改动（预览标签自动固定用）。 */
  readonly onFirstChange?: (() => void) | undefined
  /**
   * 光标所在行（1 起）变化（票 18：外部编辑器模板带行号用）。
   *
   * 只在挂载与光标移动时回调；拿不到省略 —— 调用方不要猜一个行号。
   */
  readonly onCursorLine?: ((line: number) => void) | undefined
  /** runs 插件提供的运行服务（left gutter 的 ▶）；没装时省略。 */
  readonly run?:
    | {
        readonly api: EditorRunApi
        readonly sessionId: string
        readonly path: string
      }
    | undefined
  /** runs 插件提供的测试服务（行号旁的测试 ▶）；没装时省略。 */
  readonly test?:
    | {
        readonly api: EditorTestApi
        readonly sessionId: string
        readonly path: string
        /** 运行前保存当前编辑器内容（文件干净时是 no-op）。 */
        readonly save?: (() => Promise<boolean>) | undefined
      }
    | undefined
  /**
   * runs 插件提供的**通用语言路由面**（`devtoolsEditor`）：文档同步 / 悬停。
   *
   * 没装 / 关掉 / 这个文件的语言没有语言服务时省略 —— 编辑器只是不再同步缓冲区，
   * 其余一切照旧（语法高亮 + 本地名字索引继续工作）。
   */
  readonly language?:
    | {
        readonly api: EditorLanguageApi
        readonly sessionId: string
        readonly path: string
      }
    | undefined
  /** runs 插件提供的调试服务（断点 / 暂停行 / hover）；没装时省略。 */
  readonly debug?:
    | {
        readonly api: EditorDebugApi
        readonly sessionId: string
        readonly path: string
      }
    | undefined
  /**
   * **提供者文档的导航身份**（ADR-0028）：文档 URI（没有工作区相对路径）。
   *
   * 只读文档也要能 Ctrl+点击继续跳；装不装由提供者的视图决定（今天只有 jdt
   * 类源码在旧宿主有 URI 版端点时才传），编辑器不认识 scheme。只读页签不装
   * 「移动成员」（`EditorState.readOnly` 只挡用户输入，挡不住命令自己 dispatch
   * 的文档变更），但**要**装 Ctrl+点击 / 引用 / 声明。
   */
  readonly documentNavigation?:
    | {
        readonly uri: string
      }
    | undefined
}

/**
 * 一个受控的 CodeMirror 编辑器。
 *
 * @param props - 见 {@link CodeEditorProps}。
 * @returns 编辑器容器。
 */
export function CodeEditor(props: CodeEditorProps): ReactNode {
  const host = useRef<HTMLDivElement | null>(null)
  const view = useRef<EditorView | null>(null)
  /** 异步语言加载的单调令牌：新文件/注册表变化后旧加载结果作废。 */
  const languageLoadTokens = useRef(0)
  /*
   * 票 14：悬停层要拿到**已创建的** EditorView 才能在它上面挂指针监听。
   * ref 的变化不会触发渲染，所以这里再用一份 state 把实例"公布"给子组件。
   */
  const [editor, setEditor] = useState<EditorView | null>(null)
  /*
   * 票 07：gutter 菜单的宿主。gutter 事件层没有 React 上下文，`run-menu.tsx`
   * 挂载时把真正的 `open` 填进来（卸载时置空）—— 菜单生命周期跟着本组件的
   * React 树走，不再需要 WeakMap 收口。
   */
  const runMenuHost = useRef<RunMenuHost>({ open: () => undefined })
  /** 语言表修订号：语言表就绪 / 桥重装后重算扩展与悬停层可见性。 */
  const languageRevision = useEditorLanguageRevision()
  /** v2 编辑器语言注册表服务版本：平台接入/卸载时重新解析当前文件。 */
  const languageRegistryRevision = useSyncExternalStore(
    subscribeEditorLanguageRegistry,
    editorLanguageRegistryRevision,
    editorLanguageRegistryRevision,
  )
  /**
   * 查找面板内置命令（跳到行 / 替换播报）的短语签名。
   *
   * `EditorState` 只建一次，语言切换不会重建它；签名变了就由下面的 effect
   * 重配 phrase facet，否则切到中文后「跳到行」对话框仍是英文。
   */
  const phrasesSignature = findPhrasesSignature()

  /** 三个可热切换的舱位。 */
  const compartments = useRef({
    language: new Compartment(),
    structure: new Compartment(),
    wrap: new Compartment(),
    readOnly: new Compartment(),
    debug: new Compartment(),
    run: new Compartment(),
    test: new Compartment(),
    navigation: new Compartment(),
    completion: new Compartment(),
    diagnostics: new Compartment(),
    inlayHints: new Compartment(),
    v2Diagnostics: new Compartment(),
    semanticTokens: new Compartment(),
    signatureHelp: new Compartment(),
    phrases: new Compartment(),
  })

  // 回调放进 ref：它们每次渲染都是新函数，直接进依赖数组会重建整个视图。
  const callbacks = useRef(props)
  callbacks.current = props

  /** 自己发出去的最后一份文本（防回声）。 */
  const lastEmitted = useRef<string | null>(null)
  /** 本次挂载改过没有（`onFirstChange` 只调一次）。 */
  const touched = useRef(false)
  /** 下一次文档变更是不是**我们自己**灌进去的（不是用户敲的）。 */
  const programmatic = useRef(false)

  useEffect(() => {
    const parent = host.current
    if (parent === null) return

    const state = EditorState.create({
      doc: props.value,
      extensions: [
        /*
         * ★ 键位注册表分派器（票 01）：必须是扩展数组里**第一个 keymap**。
         *
         *   CodeMirror 的 `any` 绑定是命名绑定的**前置处理器**：排在前面时，我们的
         *   处理器会先于后面所有命名 keymap（searchKeymap / historyKeymap /
         *   defaultKeymap）执行（各编辑器命令已在 02 迁进本表）。命中返回 true，CodeMirror
         *   会自动 preventDefault 并停止后续处理器 —— 这就是 Ctrl+D / Ctrl+Y 从
         *   「选中下一个同词 / redo」手里被取回的方式；未命中返回 false，内置行为
         *   完全不变。顺序被挪动的话，本票行为会静默失效（测试用 keymap facet 钉住）。
         *
         *   也不要改成 Compartment：分派器每次按键读注册表当前值，改键即时生效，
         *   重建视图反而会丢撤销栈和光标。
         */
        editorKeymapExtension(),
        /*
         * Language Platform v2 的通用编辑动作：`Alt+Shift+F` 格式化、`Mod+.`
         * 代码动作菜单。没有 v2 桥 / 没有 provider / 请求失败时按键处理器返回
         * false 或安静降级，不影响任何既有键位与编辑行为。
         */
        v2FeatureKeymap({
          format: (target) => triggerV2Format(target, callbacks.current),
          codeActions: (target) => triggerV2CodeActions(target, callbacks.current),
          refactor: (target) => triggerV2Refactor(target, callbacks.current),
        }),
        /*
         * ★ v2 编辑器语言贡献的舱位（空数组 = 纯文本）。
         *
         * 放在基础 `indentUnit` 与命名 keymap 之前：贡献里的缩进单位 facet 与
         * `closeBracketsKeymap` 才能优先于基线的推断值与默认键位；后续由异步
         * effect 在语法加载完成后通过同一个 Compartment 热替换。同步值只取
         * 本注册表已加载的缓存，没有缓存就是纯文本（不再有任何静态语法表）。
         */
        compartments.current.language.of(loadedLanguageFor(props.fileName)),
        /*
         * v2 本地结构兜底（折叠）：贡献的 `structure.fold` → foldService。
         * 没有注册表/无贡献/无 fold 时为空数组（保持语法树折叠）。
         * 异步折叠完成后通过 `structureFoldRevisionField` 通知 foldGutter 重建标记。
         */
        compartments.current.structure.of(structureFor(props)),
        compartments.current.debug.of(debugFor(props)),
        compartments.current.run.of(runFor(props, runMenuHost.current)),
        compartments.current.test.of(testFor(props)),
        /*
         * ★ gutter 从左到右：运行 ▶ → 测试 ▶ → 行号（断点压在数字上）→ 折箭。
         *
         *   CodeMirror 按扩展顺序（同一优先级下）决定 gutter 的左右次序，所以
         *   行号必须排在运行 gutter **后面**：行号紧贴折箭列 / 正文，左边才是
         *   图标列 —— 和 IDEA 一样。早先是「行号 → ▶ → 折箭」，于是行号与正文
         *   之间夹着 ▶ 列和折箭列两条多为空的窄列，看着就是"行号栏右边有一段
         *   空白"（用户实拍）。▶ 列在没有锚点的文件里宽度收成 0（见 `styles.ts`
         *   的 `.dsh-files-run-gutter`）。
         *
         *   行号同时是断点的命中区：没装调试服务时 `toggleBreakpointAt` 直接
         *   返回 false，行号上不会产生任何动作。
         */
        lineNumbers({
          domEventHandlers: {
            mousedown(view, line, event) {
              if (!(event instanceof MouseEvent) || event.button !== 0) return false
              return toggleBreakpointAt(view, line.from, debugTargetFor(callbacks.current))
            },
          },
        }),
        /*
         * 补全（票 03）：只有「语言注册声明 completion 能力位 + 该文件有语言服务 +
         * 装了 runs 桥」才装；其余语言是空数组（编辑器行为与以前完全一致）。
         *
         * 弹窗真实外观 / 键盘选择 / 插入在 Node 里测不了（EditorView 不可挂载），
         * 归 0.8 票 08 的 GUI 人工验收；这里只保证扩展装配正确、失败安静。
         */
        compartments.current.completion.of(completionFor(props)),
        /*
         * 内联诊断（票 04）：只有「语言注册声明 diagnostics 能力位 + 该文件有语言
         * 服务」才挂；数据来自会话级 store（Problems 同一份快照）。其余语言是空
         * 数组，编辑器行为与以前完全一致（不挂、不轮询、不报错）。
         */
        compartments.current.diagnostics.of(diagnosticsFor(props)),
        /*
         * Language Platform v2 的 Inlay Hints / 诊断同步：只在文件有 v2 languageId
         * 且会话 / 路径齐全时安装（否则空数组，不挂插件、不发请求）。失败 / 无
         * provider 由各自控制器安静降级，不阻塞编辑。
         */
        /* 先空；挂载后的 effect 按当前 props 安装（避免首次渲染与 effect 各发一次请求）。 */
        compartments.current.inlayHints.of([]),
        compartments.current.v2Diagnostics.of([]),
        compartments.current.semanticTokens.of([]),
        compartments.current.signatureHelp.of([]),
        /*
         * 鼠标手势（Ctrl+点击 / Ctrl+Alt+点击 / 拖动插入线）+ 本地符号索引。
         * 键盘（`Ctrl+B` / `Shift+F12` / `Ctrl+F12` / `Alt+Shift+↑↓`）已全部迁到
         * 键位注册表（票 02），由上面第一个 `any` 分派器统一处理。
         */
        compartments.current.navigation.of(navigationFor(props)),
        history(),
        /*
         * 折叠 gutter 排在运行 gutter 之后（= 最右边），和 IDEA 一致。
         * 尺寸 / hover 显示见 `theme.ts` 的 `.cm-foldGutter`。
         */
        structureFoldRevisionField,
        foldGutter({ foldingChanged: structureFoldChanged }),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        /*
         * 缩进单位：CodeMirror 默认是 **2 空格**（`indentUnit` facet 的默认值），
         * 4 空格缩进的文件里回车只前进 2 格 —— 用户实拍"换行对不齐、每次都要
         * 手动补空格"。这里按文件现有内容推断（见 `indent.ts`）。
         *
         * 只在创建时推断一次：之后用户输入不会把缩进单位改掉。
         */
        indentUnit.of(indentUnitOf(props.value)),
        indentOnInput(),
        bracketMatching(),
        rectangularSelection(),
        crosshairCursor(),
        /*
         * ⚠️ **不要**装 `highlightActiveLineGutter()`（用户 2026-12-10 实拍）：
         * 它会给光标所在行的行号格刷一层灰底，点哪一行、行号栏那一格就跟着变色。
         * 行号栏是「断点 / 行号」的静态信息面，IDEA 里点行也不会变；正文那层
         * 高亮由紧跟的 `highlightActiveLine()` 负责，够用了。
         */
        highlightActiveLine(),
        highlightSelectionMatches(),
        /*
         * 查找 / 替换（Ctrl+F）：搜索引擎、匹配高亮、键盘作用域仍用
         * `@codemirror/search`，只把面板换成插件自己的浮动卡片
         * （顶部右侧 + 平台令牌 + 中文字典，见 `search-panel.ts`）。
         */
        findPanelExtension(),
        compartments.current.phrases.of(findPhrasesExtension()),
        /*
         * CodeMirror 自带的命名绑定（搜索 / 折叠 / 撤销重做 / 基础编辑）。
         *
         * 票 02 起这里**不再有我们的命令**：`Mod-n`（符号搜索）、`Alt+←`（后退）、
         * `Shift+F12` / `Mod-b` / `Mod-Alt-b`（引用 / 声明 / 实现）、`Ctrl+F12`
         * （大纲）、`Alt+Shift+↑↓`（移动成员）、`Mod-s`（保存）全部由最前面的
         * 动态分派器按命令表处理。命中的键先被吃掉，这里排后面的绑定拿不到；
         * 未命中的键行为与以前完全一致。
         */
        keymap.of([
          ...searchKeymap,
          ...foldKeymap,
          ...historyKeymap,
          ...defaultKeymap,
          indentWithTab,
        ]),
        compartments.current.wrap.of(props.wrap ? EditorView.lineWrapping : []),
        compartments.current.readOnly.of(EditorState.readOnly.of(props.readOnly)),
        filesEditorTheme,
        EditorView.updateListener.of((update) => {
          // 票 18：记录光标行，供"在外部编辑器打开"带行号。
          // 票 11：同时把"当前位置"喂给导航历史（`Alt+←` 用它代表"离开的地方"）。
          if (update.selectionSet || update.docChanged) {
            const head = update.state.selection.main.head
            const lineInfo = update.state.doc.lineAt(head)
            callbacks.current.onCursorLine?.(lineInfo.number)
            const sessionId = callbacks.current.sessionId
            const filePath = callbacks.current.path
            if (sessionId !== undefined && filePath !== undefined) {
              rememberPosition({
                sessionId,
                path: filePath,
                line: lineInfo.number,
                character: head - lineInfo.from,
              })
            }
          }
          if (!update.docChanged) return
          const next = update.state.doc.toString()
          lastEmitted.current = next
          /*
           * ★ 外部灌进来的文本**不算用户改动**。
           *
           *   "预览页签一编辑就固定"只该由用户输入触发。把一次程序性替换也算成
           *   编辑，就会在**打开文件的瞬间**把预览固定掉 —— 用户下一次单击再也
           *   替换不了它（Windows 的 CRLF 文件上实拍过：点一个多一个页签）。
           */
          const fromUser = !programmatic.current
          programmatic.current = false
          if (fromUser && !touched.current) {
            touched.current = true
            callbacks.current.onFirstChange?.()
          }
          callbacks.current.onChange(next)
        }),
      ],
    })

    const instance = new EditorView({ state, parent })
    view.current = instance
    setEditor(instance)
    /*
     * 票 02：把「这个编辑器是谁、能不能跳/移动/保存」的上下文绑到实例上。
     *
     * 用 provider 而不是快照：props 会随切文件 / 只读切换变化，而分派器不会重建
     * 视图 —— 每次按键现取才能拿到最新值。
     */
    const unbindKeymapContext = bindEditorKeymapContext(instance, () =>
      editorKeymapContextFor(callbacks.current),
    )

    /*
     * ★ 定位与滚动记忆（用户实拍："Ctrl+点击文件对了但没跳到方法；滚到最下面
     *   切到对话区再回来，滚动条回到最上面"）：
     *
     * - **待定位请求**（断点列表 / Ctrl+点击 / Alt+←）优先：它连光标一起放到目标行；
     * - 没有待定位请求时，恢复**上次离开这个文件时的视口顶部行** —— 平台切到
     *   「对话」会卸载整个编辑器视图，回来时 CodeMirror 是新建的，不恢复就回到
     *   文件开头（用户实拍："滚到最下面，切到对话区再回来，滚动条回到最上面"）。
     *
     * 两者都**重试几帧**：视图刚插进 DOM 时布局还没稳定，`scrollIntoView` 在
     * 高度为 0 的容器里会被夹回顶部 —— 只滚一次的话真机上就是"没跳过去"。
     */
    const nav = wireEditorNavigation(instance, props, () => view.current === instance)
    /*
     * 票 11：编辑器挂载时告诉导航历史「我到了这里」。
     *
     * 上一个文件的最后位置会被自动压栈 —— 快速打开 / 跳行 / 点文件树这些**不经过
     * 导航命令**的跳转因此也能 `Alt+←` 返回。`located` 表示这次挂载带了显式行号
     * （同文件重新定位时也要能返回）。
     */
    if (props.sessionId !== undefined && props.path !== undefined) {
      const reveal = peekReveal(props.sessionId, props.path)
      enterEditor(
        { sessionId: props.sessionId, path: props.path, line: reveal?.line ?? 1, character: 0 },
        { located: reveal !== undefined },
      )
    }
    return () => {
      unbindKeymapContext()
      disposeInlineAssistForView(instance)
      /*
       * 票 06 复查：位置列表挂在 `document.body` 上，编辑器卸载（切文件 / 关页签）
       * 时必须收掉，否则浮层会留在页面上、点到时还会去操作已销毁的 EditorView。
       */
      closeLocationChooserPort()
      nav.dispose()
      instance.destroy()
      view.current = null
      setEditor(null)
    }
    // ⚠️ 只在挂载时建一次。`fileName` / `wrap` / `readOnly` / `value` 的后续变化
    //    由下面几个 effect 通过 Compartment 与 dispatch 处理。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 重命名跨文件编辑：已挂载的编辑器缓冲区要能被找到（不再从磁盘重读覆盖草稿）。
  useEffect(() => {
    if (editor === null || props.sessionId === undefined || props.path === undefined) return undefined
    return registerEditorBuffer(props.sessionId, props.path, editor)
  }, [editor, props.sessionId, props.path])

  // 切文件 / 卸载：收掉这个视图上的 Inline Assistant 浮层并 abort 在途生成。
  useEffect(() => {
    if (editor === null) return undefined
    return () => {
      disposeInlineAssistForView(editor)
    }
  }, [editor, props.sessionId, props.path])

  /*
   * 语言热切换：同步先挂当前能拿到的 v2 已加载缓存（没有就是纯文本），再异步
   * 懒加载 v2 贡献的语法与编辑元数据并在同一个 Compartment 上 reconfigure。
   *
   * - 用 token + effect cleanup 双保险：切文件/卸载后，旧文件的迟到加载结果不会
   *   覆盖新文件；`view.current` 已销毁时也不 dispatch。
   * - 没有 v2 注册表、文件没有 v2 贡献或加载失败：保持纯文本，仍可编辑。
   */
  useEffect(() => {
    const instance = view.current
    if (instance === null) return undefined
    const fileName = props.fileName
    const registry = getEditorLanguageRegistry()
    let cancelled = false
    const token = ++languageLoadTokens.current
    instance.dispatch({
      effects: compartments.current.language.reconfigure(loadedLanguageFor(fileName)),
    })
    if (registry === undefined) {
      return () => {
        cancelled = true
      }
    }
    let resolved: ReturnType<typeof registry.resolveFile> | undefined
    try {
      resolved = registry.resolveFile(fileName)
    } catch {
      resolved = undefined
    }
    const contribution = resolved?.contribution
    const languageId = resolved?.descriptor?.id ?? contribution?.languageId
    if (contribution === undefined || languageId === undefined) {
      return () => {
        cancelled = true
      }
    }
    void loadContributionExtension(registry, languageId, fileName)
      .then((extension) => {
        if (cancelled || languageLoadTokens.current !== token || view.current !== instance) return
        if (getEditorLanguageRegistry() === registry) {
          rememberContributionLanguage(contribution, extension)
        }
        instance.dispatch({
          effects: compartments.current.language.reconfigure(loadedLanguageFor(fileName)),
        })
      })
      .catch(() => {
        // loadContributionExtension 约定不 reject；这里兜底保持同步值（已加载缓存或纯文本）。
      })
    return () => {
      cancelled = true
    }
  }, [props.fileName, languageRegistryRevision])

  /*
   * v2 本地结构兜底（折叠）：切文件 / 语言包注册或卸载时重建 foldService 与
   * 异步刷新插件。大纲在 `symbol-nav.openOutline` 里按需取结构贡献，不挂常驻扩展。
   */
  useEffect(() => {
    const instance = view.current
    if (instance === null) return
    instance.dispatch({
      effects: compartments.current.structure.reconfigure(structureFor(props)),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.fileName, languageRegistryRevision])

  /*
   * 查找面板的短语随界面语言切换。
   *
   * 面板文案在**打开时**取 `t()`，切语言后再开就是新语言；这里补的是
   * CodeMirror 内置命令自己播报 / 弹框用的 phrase（跳到行、替换了几处）。
   * 签名相同就不动 —— 避免每次普通渲染都白 dispatch 一次。
   */
  useEffect(() => {
    const instance = view.current
    if (instance === null) return
    instance.dispatch({
      effects: compartments.current.phrases.reconfigure(findPhrasesExtension()),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phrasesSignature])

  // 折行热切换。
  useEffect(() => {
    const instance = view.current
    if (instance === null) return
    instance.dispatch({
      effects: compartments.current.wrap.reconfigure(props.wrap ? EditorView.lineWrapping : []),
    })
  }, [props.wrap])

  // 只读热切换。
  useEffect(() => {
    const instance = view.current
    if (instance === null) return
    instance.dispatch({
      effects: compartments.current.readOnly.reconfigure(EditorState.readOnly.of(props.readOnly)),
    })
  }, [props.readOnly])

  // 调试服务晚加载 / 切文件时热切换 debug 扩展。
  useEffect(() => {
    const instance = view.current
    if (instance === null) return
    instance.dispatch({
      effects: compartments.current.debug.reconfigure(debugFor(props)),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.debug?.api, props.debug?.sessionId, props.debug?.path, props.fileName])

  // 运行 gutter：服务晚加载 / 切文件时热切换（没装 runs 时是空数组）。
  useEffect(() => {
    const instance = view.current
    if (instance === null) return
    instance.dispatch({
      effects: compartments.current.run.reconfigure(runFor(props, runMenuHost.current)),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.run?.api, props.run?.sessionId, props.run?.path])

  // 测试 gutter：服务晚加载 / 切文件时热切换（没装 runs 时是空数组）。
  useEffect(() => {
    const instance = view.current
    if (instance === null) return
    instance.dispatch({
      effects: compartments.current.test.reconfigure(testFor(props)),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.test?.api, props.test?.sessionId, props.test?.path, props.test?.save])

  /*
   * 补全：桥晚加载 / 语言表就绪（能力位可能这时才知道）/ 切文件时热切换。
   *
   * 重配 Compartment 会销毁旧的守卫 ViewPlugin，它的 `destroy()` 取消在途请求
   * （`completion-extension.ts`）；切文件 / 关页签时整个 EditorView 销毁也走同一条
   * 清理路径 —— CodeMirror 6.20.3 的 autocomplete 插件自己不会 abort 在途查询。
   */
  useEffect(() => {
    const instance = view.current
    if (instance === null) return
    instance.dispatch({
      effects: compartments.current.completion.reconfigure(completionFor(props)),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    props.language?.api,
    props.language?.sessionId,
    props.language?.path,
    props.fileName,
    languageRevision,
    languageRegistryRevision,
  ])

  /*
   * 内联诊断：桥晚加载 / 语言表就绪（能力位可能这时才知道）/ 切文件时热切换。
   *
   * 重配 Compartment 会销毁旧的 ViewPlugin（退订 store），新插件按当前能力位决定
   * 挂不挂；切文件 / 关页签销毁整个 EditorView 时走同一条清理路径。
   */
  useEffect(() => {
    const instance = view.current
    if (instance === null) return
    instance.dispatch({
      effects: compartments.current.diagnostics.reconfigure(diagnosticsFor(props)),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.language?.api, props.language?.sessionId, props.language?.path, languageRevision])

  /*
   * v2 Inlay Hints / 诊断：文件、会话、v2 语言注册表变化时重配 Compartment。
   * 重配会销毁旧 ViewPlugin（取消定时器与在途请求）并立即为新文件请求；
   * 文件没有 v2 languageId 时是空数组（不装插件、不发请求）。
   */
  useEffect(() => {
    const instance = view.current
    if (instance === null) return
    instance.dispatch({
      effects: compartments.current.inlayHints.reconfigure(inlayHintsFor(props)),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    props.fileName,
    props.path,
    props.sessionId,
    languageRegistryRevision,
  ])

  useEffect(() => {
    const instance = view.current
    if (instance === null) return
    instance.dispatch({
      effects: compartments.current.v2Diagnostics.reconfigure(v2DiagnosticsFor(props)),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    props.fileName,
    props.path,
    props.sessionId,
    languageRegistryRevision,
  ])

  /*
   * v2 语义高亮覆盖层 / 签名提示：与 Inlay Hints / 诊断相同的重配条件。
   * 语义高亮只叠加 mark 装饰；签名提示用 showTooltip，二者都不改文档内容、不阻塞编辑。
   * 重配销毁旧 ViewPlugin（取消定时器 / 在途请求 / 解绑 blur 监听）；非 v2 文件是空数组。
   */
  useEffect(() => {
    const instance = view.current
    if (instance === null) return
    instance.dispatch({
      effects: compartments.current.semanticTokens.reconfigure(semanticTokensFor(props)),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    props.fileName,
    props.path,
    props.sessionId,
    languageRegistryRevision,
  ])

  useEffect(() => {
    const instance = view.current
    if (instance === null) return
    instance.dispatch({
      effects: compartments.current.signatureHelp.reconfigure(signatureHelpFor(props)),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    props.fileName,
    props.path,
    props.sessionId,
    languageRegistryRevision,
  ])

  // 导航手势 / 移动成员随文件 / 会话 / 语言表变化重建（没有能力的文件是空数组）。
  useEffect(() => {
    const instance = view.current
    if (instance === null) return
    instance.dispatch({
      effects: compartments.current.navigation.reconfigure(navigationFor(props)),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    props.fileName,
    props.sessionId,
    props.path,
    props.readOnly,
    props.documentNavigation?.uri,
    props.language?.api,
    props.language?.path,
    languageRevision,
  ])

  // 外部文本变更（重新载入磁盘版本、切换文件内容）。
  useEffect(() => {
    const instance = view.current
    if (instance === null) return
    const current = instance.state.doc.toString()
    /*
     * ★ 比较**忽略行尾**。
     *
     *   CodeMirror 的文档模型只有 LF：`doc.toString()` 把 `\r\n` 拼成 `\n`。
     *   按裸字符串比，CRLF 文件每次挂载都会"看起来变了" → 全量 dispatch →
     *   被当成用户改动 → 预览页签一打开就被固定（见 `contract.ts` 的
     *   `normalizeEol`）。载入侧已经归一，这一层是兜底：只差行尾就什么都不做。
     */
    if (sameTextIgnoringEol(current, props.value)) return
    // 自己刚发出去的那份就别再灌回去（否则光标会跳）。
    if (lastEmitted.current !== null && sameTextIgnoringEol(lastEmitted.current, props.value)) return
    programmatic.current = true
    try {
      instance.dispatch({
        changes: { from: 0, to: current.length, insert: props.value },
      })
    } finally {
      // 监听器同步跑过、已经把它清掉了；万一没跑（异常）也别吞掉下次用户输入。
      programmatic.current = false
    }
  }, [props.value])

  /*
   * 票 14 / 票 04：悬停卡。挂在「有 hover 能力 + 有语言服务 + 有本地语法」的文件上；
   * 别的语言 / 没装 runs 时连监听器都不装，编辑器行为与之前完全一致。
   *
   * ⚠️ 用**兄弟节点**而不是塞进下面的 host：host 的 DOM 由 CodeMirror 自己
   *    托管（它会往里 append `.cm-editor`），React 再往里插子节点虽然也能跑，
   *    但两套节点管理交叠在同一个容器里没有好处。悬停卡自己 portal 到 body，
   *    不参与编辑器布局。
   */
  const hoverSyntax =
    localSyntaxFor(props.fileName) ??
    (documentRefOf(props.path) === undefined ? undefined : DOCUMENT_HOVER_SYNTAX)
  const hoverLayer =
    editor !== null &&
    props.language !== undefined &&
    hoverSyntax !== undefined &&
    hasEditorCapability(props.fileName, 'hover') &&
    hasLanguageServiceForFile(props.fileName) ? (
      <LanguageHoverLayer
        editor={editor}
        language={props.language}
        syntax={hoverSyntax}
        debug={debugTargetFor(props)}
      />
    ) : null

  /*
   * 票 07：运行 gutter 的平台 `Menu`（运行 / 调试 / 打开运行配置 三项）。
   * 只有装了 runs（`props.run`）时才挂——它和 gutter 的 ▶ 同生共死。
   * 同样是 host 的**兄弟节点**：host 的 DOM 归 CodeMirror 托管，菜单层不往里插。
   */
  const runMenuLayer =
    editor !== null && props.run !== undefined ? (
      <RunMenuLayer editor={editor} host={runMenuHost.current} />
    ) : null

  return (
    <>
      <div className="dsh-files-editor" ref={host} data-files-editor="" />
      {hoverLayer}
      {runMenuLayer}
    </>
  )
}

/**
 * `Alt+Shift+F`：请求 v2 `formatting` 并就地 dispatch；无桥 / 无 provider / 失败
 * 时安静返回。返回 false 表示按键不消费（交回 CodeMirror / 既有键位）。
 */
function triggerV2Format(target: EditorView, props: CodeEditorProps): boolean {
  if (target.state.readOnly || props.sessionId === undefined) return false
  if (v2FeatureBridgeForSession(props.sessionId) === undefined) return false
  if (v2LanguageIdForFile(props.fileName) === undefined) return false
  const options = {
    tabSize: getIndentUnit(target.state),
    insertSpaces: !target.state.facet(indentUnit).startsWith('\t'),
  }
  void (async () => {
    const context = await resolveV2EditorContext(props)
    if (context === undefined) return
    await formatEditorInPlace(target, {
      bridge: context.bridge,
      root: context.root,
      fileName: props.fileName,
      languageId: context.languageId,
      sessionId: context.sessionId,
      ...(context.uri === undefined ? {} : { uri: context.uri }),
      options,
    })
  })().catch(() => undefined)
  return true
}

/**
 * `Mod+.`：请求 v2 diagnostics + codeActions 并弹出通用动作菜单。无桥 /
 * 无 provider / 失败时安静返回。
 */
function triggerV2CodeActions(target: EditorView, props: CodeEditorProps): boolean {
  if (target.state.readOnly || props.sessionId === undefined) return false
  if (v2FeatureBridgeForSession(props.sessionId) === undefined) return false
  if (v2LanguageIdForFile(props.fileName) === undefined) return false
  void (async () => {
    const context = await resolveV2EditorContext(props)
    if (context === undefined) return
    await openV2CodeActions(target, {
      bridge: context.bridge,
      root: context.root,
      fileName: props.fileName,
      languageId: context.languageId,
      sessionId: context.sessionId,
      ...(context.uri === undefined ? {} : { uri: context.uri }),
      // 本地 keymap 命令按 id 执行（参数原样传入；现有编辑器命令不接受参数，
      // 非空 args 会被判定不可执行）；其余命令经宿主 workspace/executeCommand
      // 交给发出该动作的语言服务，命令期间服务端应用的工作区编辑回填缓冲区。
      executeCommand: async (command, args, commandContext) => {
        if (hasKeymapCommand(command, args)) return executeKeymapCommand(target, command, args)
        if (commandContext?.providerId === undefined) {
          throw new Error(`No command handler is available for "${command}"`)
        }
        const result = await executeLspCommandViaV2(context.bridge, {
          root: context.root,
          sessionId: context.sessionId,
          languageId: context.languageId,
          providerId: commandContext.providerId,
          command,
          args,
        })
        if (!result.ok) throw new Error(result.failure.message)
        for (const preview of result.appliedEdits ?? []) {
          refreshEditorsFromPreview(context.sessionId, preview)
        }
        return true
      },
      canExecuteCommand: (command, args, commandContext) =>
        hasKeymapCommand(command, args) ||
        (commandContext?.providerId !== undefined && context.bridge.executeCommand !== undefined),
    })
  })().catch(() => undefined)
  return true
}

/**
 * `Mod+Alt+Shift+T`：在当前选区 / 光标处打开「重构」菜单（v2 codeActions +
 * resolve + WorkspaceEdit / executeCommand）。与通用代码动作菜单共用同一套后端
 * 能力，但只列重构类动作并负责成功后保存当前文档。
 */
function triggerV2Refactor(target: EditorView, props: CodeEditorProps): boolean {
  if (target.state.readOnly || props.sessionId === undefined || props.path === undefined) return false
  if (v2FeatureBridgeForSession(props.sessionId) === undefined) return false
  if (v2LanguageIdForFile(props.fileName) === undefined) return false
  void openRefactorMenuAt(target, {
    sessionId: props.sessionId,
    path: props.path,
    fileName: props.fileName,
  }).catch(() => undefined)
  return true
}

/**
 * 根据 props 生成 Inlay Hints 扩展；没有 v2 语言 / 缺会话或路径时为空数组。
 *
 * @param props - 编辑器 props。
 * @returns CodeMirror 扩展。
 */
function inlayHintsFor(props: CodeEditorProps): Extension {
  if (props.sessionId === undefined || props.path === undefined) return []
  if (v2LanguageIdForFile(props.fileName) === undefined) return []
  const contextProps = {
    sessionId: props.sessionId,
    path: props.path,
    fileName: props.fileName,
  }
  return inlayHintsExtension({
    getContext: () => resolveV2EditorContext(contextProps),
  })
}

/**
 * 根据 props 生成 v2 诊断同步扩展；没有 v2 语言 / 缺会话或路径时为空数组。
 *
 * @param props - 编辑器 props。
 * @returns CodeMirror 扩展。
 */
function v2DiagnosticsFor(props: CodeEditorProps): Extension {
  if (props.sessionId === undefined || props.path === undefined) return []
  if (v2LanguageIdForFile(props.fileName) === undefined) return []
  const contextProps = {
    sessionId: props.sessionId,
    path: props.path,
    fileName: props.fileName,
  }
  return v2DiagnosticsExtension({
    getContext: () => resolveV2EditorContext(contextProps),
  })
}

/**
 * 根据 props 生成 Semantic Tokens 覆盖层扩展；没有 v2 语言 / 缺会话或路径时为空数组。
 *
 * @param props - 编辑器 props。
 * @returns CodeMirror 扩展。
 */
function semanticTokensFor(props: CodeEditorProps): Extension {
  if (props.sessionId === undefined || props.path === undefined) return []
  if (v2LanguageIdForFile(props.fileName) === undefined) return []
  const contextProps = {
    sessionId: props.sessionId,
    path: props.path,
    fileName: props.fileName,
  }
  return semanticTokensExtension({
    getContext: () => resolveV2EditorContext(contextProps),
  })
}

/**
 * 根据 props 生成 Signature Help 扩展；没有 v2 语言 / 缺会话或路径时为空数组。
 *
 * @param props - 编辑器 props。
 * @returns CodeMirror 扩展。
 */
function signatureHelpFor(props: CodeEditorProps): Extension {
  if (props.sessionId === undefined || props.path === undefined) return []
  if (v2LanguageIdForFile(props.fileName) === undefined) return []
  const contextProps = {
    sessionId: props.sessionId,
    path: props.path,
    fileName: props.fileName,
  }
  return signatureHelpExtension({
    getContext: () => resolveV2EditorContext(contextProps),
  })
}

/**
 * 根据 props 生成**补全**扩展（票 03 + W2 片段补全）。
 *
 * - 语言服务补全：三条闸门缺一不可（装了 runs 桥、该语言注册声明 `completion`
 *   能力位、该文件有语言服务）；不满足时不产生注定失败的请求；
 * - v2 片段补全：没有 LSP 也能用。文件解析到 v2 语言且 registry 有该语言的
 *   片段定义时加入同一个 `autocompletion` 的 sources（与语言服务补全并存）；
 *   没有片段/没有注册表时不改变原有装配。
 *
 * 判据只读能力位/服务存在性/贡献数据，不认具体语言。
 *
 * @param props - 编辑器 props。
 * @returns CodeMirror 扩展（没有补全时是空数组）。
 */
function completionFor(props: CodeEditorProps): Extension {
  const language = props.language
  const snippet = snippetAutocompleteSourceForFile(getEditorLanguageRegistry(), props.fileName)
  if (
    language !== undefined &&
    hasEditorCapability(language.path, 'completion') &&
    hasLanguageServiceForFile(language.path)
  ) {
    return completionExtension(
      { sessionId: language.sessionId, path: language.path },
      snippet === undefined ? [] : [snippet],
    )
  }
  if (snippet !== undefined) return completionExtension(undefined, [snippet])
  return []
}

/**
 * 根据 props 生成 v2 本地结构折叠扩展（无 LSP 时也能折叠声明块）。
 *
 * 没有 v2 注册表 / 文件无贡献 / 贡献没有 structure.fold 时为空数组。
 *
 * @param props - 编辑器 props。
 * @returns CodeMirror 扩展。
 */
function structureFor(props: CodeEditorProps): Extension {
  return structureFoldExtension(getEditorLanguageRegistry(), props.fileName)
}

/**
 * 根据 props 生成**内联诊断**扩展（票 04）。
 *
 * 闸门在 `diagnosticsExtensionsFor`：装了 runs 桥 + 该语言注册声明 `diagnostics`
 * 能力位 + 该文件有语言服务。任一不满足 = 空数组 —— 编辑器退化为纯语法高亮 +
 * 本地名字索引，且不向 store 订阅（没有后台轮询）。
 *
 * @param props - 编辑器 props。
 * @returns CodeMirror 扩展（不挂诊断时是空数组）。
 */
function diagnosticsFor(props: CodeEditorProps): Extension {
  const language = props.language
  if (language === undefined) return []
  return diagnosticsExtensionsFor({ sessionId: language.sessionId, path: language.path })
}

/** 根据 props 生成运行 gutter；没有服务时是空数组。 */
function runFor(props: CodeEditorProps, menuHost: RunMenuHost): Extension {
  if (props.run === undefined) return []
  return runGutterExtensions(props.run.api, props.run.sessionId, props.run.path, menuHost)
}

/** 根据 props 生成测试 gutter；没有服务时是空数组。 */
function testFor(props: CodeEditorProps): Extension {
  if (props.test === undefined) return []
  return testGutterExtensions(
    props.test.api,
    props.test.sessionId,
    props.test.path,
    props.test.save,
  )
}

/**
 * 当前文件可用的调试服务面；这个文件不能调试时 undefined。
 *
 * 「能不能调试」由宿主回答（`debug.api.debuggable`，数据源是语言注册里的调试
 * 适配器）；编辑器不再持有语言 → 调试策略。YAML / Markdown / JSON 等宿主答
 * false 的文件既不该画断点，也不该因为点行号弹提示；语言服务悬停也不该被
 * 调试取值气泡接管。具体**哪一行**能停由后端的 `applied` 回答。
 *
 * @param props - 编辑器 props。
 * @returns 可用于本文件的调试目标。
 */
function debugTargetFor(props: CodeEditorProps): DebugTarget | undefined {
  const debug = props.debug
  if (debug === undefined) return undefined
  return debug.api.debuggable(debug.sessionId, debug.path) ? debug : undefined
}

/** 根据 props 生成调试扩展；没有服务 / 不是可调试语言时是空数组。 */
function debugFor(props: CodeEditorProps): Extension {
  const debug = debugTargetFor(props)
  if (debug === undefined) return []
  return debugExtensions(debug.api, debug.sessionId, debug.path)
}

/**
 * 根据 props 生成**导航鼠标手势**扩展；没有导航能力的文件是空数组。
 *
 * 票 02 之后键盘命令全部由键位注册表分派，这里只剩鼠标手势（Ctrl+点击定义 /
 * Ctrl+Alt+点击实现 / 移动成员的拖动插入线）。是否允许某条键盘命令，由
 * `keymap-context.ts` 算出的上下文决定。
 *
 * - 提供者文档（`documentNavigation`）：按 URI 走提供者的文档通道，继续能点下去；
 * - 有本地语法或语言服务导航能力：符号手势；可编辑且本地语法支持移动成员时
 *   再加拖动插入线；
 * - 其余：什么都不装。
 *
 * @param props - 编辑器 props。
 * @returns CodeMirror 扩展数组。
 */
function navigationFor(props: CodeEditorProps): Extension[] {
  if (props.readOnly) {
    /*
     * 只读页签也要能 Ctrl+点击继续跳：身份是文档 URI（没有工作区相对路径）。
     * 装不装由提供者的视图决定（`documentNavigation`）；没有语言服务 / 旧宿主
     * 缺端点时，点击处理器仍然装上 —— 它会给可读提示，而不是"点了没反应"。
     */
    const document = props.documentNavigation
    if (document === undefined || props.sessionId === undefined) return []
    return symbolNavExtensions({ sessionId: props.sessionId, path: document.uri, fileName: props.fileName })
  }
  const extensions: Extension[] = []
  const syntax = localSyntaxFor(props.fileName)
  if (syntax?.moveMembers === true) extensions.push(...moveGestureExtensions())
  // 符号跳转要会话 + 路径（宿主按会话解析工作区）；缺一个就只保留手势能力。
  if (
    props.sessionId !== undefined &&
    props.path !== undefined &&
    symbolNavigationEnabled(props.path, props.fileName)
  ) {
    extensions.push(...symbolNavExtensions({ sessionId: props.sessionId, path: props.path, fileName: props.fileName }))
  }
  return extensions
}

/** 定位 / 恢复要重试几帧。4 帧 ≈ 66ms，足够刚挂载的视图完成第一次布局。 */
const REVEAL_FRAMES = 4

/**
 * 把「定位到某一行」与「滚动位置记忆」接到一个刚建好的编辑器上。
 *
 * ## 为什么定位要重试
 *
 * 编辑器是**新建**的：`new EditorView()` 之后浏览器还没算过布局，外层如果正在
 * 切页签（`display:none` → 显示），`scrollDOM.clientHeight` 会短暂为 0，
 * `scrollIntoView` 就被夹回顶部且**不会自动重试**。真机上就是"文件跳对了、
 * 但没跳到方法"。这里连续几帧重新 dispatch 同一个滚动效果，布局稳定后总有一次
 * 生效；同一位置的重复 dispatch 没有副作用。
 *
 * ## 为什么滚动位置要一直记
 *
 * 平台切到「对话」会**卸载**编辑器视图，卸载之后再量 `scrollTop` 已经晚了
 * （元素脱离文档，布局信息不可靠）。所以在滚动事件里节流记账，卸载只做最后的
 * 一次补记。
 *
 * @param view - 编辑器实例。
 * @param props - 会话 + 路径（滚动记忆的键）。
 * @param alive - 这个实例还是当前实例吗（挂载 effect 的守卫）。
 * @returns 卸载时要调的清理函数。
 */
function wireEditorNavigation(
  view: EditorView,
  props: Pick<CodeEditorProps, 'sessionId' | 'path'>,
  alive: () => boolean,
): { dispose: () => void } {
  const sessionId = props.sessionId
  const filePath = props.path
  let disposed = false
  /**
   * 初始化（定位 / 恢复）做完了吗。
   *
   * 没做完时 `scrollTop` 还是 0（布局没稳），此时记账会把"上次滚到第几行"
   * 覆盖成第 1 行 —— 用户下一次回来就真的回到开头了。所以初始化完成之前
   * **不记账**。
   */
  let ready = false
  /** 正在进行的定位 / 恢复重试帧。 */
  let frame: number | undefined
  /** 滚动记账的节流帧。 */
  let saveFrame: number | undefined

  const cancelPending = (): void => {
    if (frame === undefined) return
    cancelAnimationFrame(frame)
    frame = undefined
  }

  /** 把光标放到目标行并滚到视口中间；多跑几帧直到布局稳定。 */
  const applyReveal = (line: number, id: number): void => {
    cancelPending()
    let left = REVEAL_FRAMES
    const step = (): void => {
      frame = undefined
      if (disposed || !alive() || !view.dom.isConnected) return
      focusAt(view, line)
      ready = true
      /*
       * 第一帧就"签收"这条请求：后续几帧只是等布局稳定后把同一次滚动再确认一遍，
       * 不算新请求。签收后即使本实例很快被卸载，也不会留一条待办把下次打开
       * 这个文件的人莫名带到旧行。
       */
      settleReveal(id)
      left -= 1
      if (left > 0) frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
  }

  /**
   * 没有待定位请求时，回到上次离开这个文件时的视口顶部行。
   *
   * @returns 有没有安排恢复（没有记忆时立刻返回 false，调用方据此放开滚动记账）。
   */
  const applyScrollMemory = (): boolean => {
    if (sessionId === undefined || filePath === undefined) return false
    const saved = readScroll(sessionId, filePath)
    if (saved === undefined) return false
    cancelPending()
    let left = REVEAL_FRAMES
    const step = (): void => {
      frame = undefined
      if (disposed || !alive() || !view.dom.isConnected) return
      const line = Math.min(Math.max(1, Math.trunc(saved.line)), view.state.doc.lines)
      const from = view.state.doc.line(line).from
      /*
       * 连光标一起放到恢复行的行首。
       *
       * 只滚视口、把光标留在第 0 行，CodeMirror 之后的测量可能为了"让光标可见"
       * 再把视口拉回顶部（用户看到的就是"恢复了又没恢复"）。光标和视口放在
       * 同一个位置，两者不会打架。
       */
      view.dispatch({
        selection: { anchor: from },
        effects: EditorView.scrollIntoView(from, { y: 'start' }),
      })
      ready = true
      left -= 1
      if (left > 0) frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return true
  }

  /**
   * 记下当前视口顶部行。
   *
   * `clientHeight <= 0` 说明还没布局 / 已经卸载：这时 `scrollTop` 恒为 0，
   * 记下去会把用户真正的滚动位置覆盖成"第一行"（宁可这次不记）。
   */
  const rememberTopLine = (): void => {
    if (!ready) return
    if (sessionId === undefined || filePath === undefined) return
    if (view.scrollDOM.clientHeight <= 0) return
    const block = view.lineBlockAtHeight(view.scrollDOM.scrollTop)
    rememberScroll(sessionId, filePath, { line: view.state.doc.lineAt(block.from).number })
  }

  /** 滚动记账（每帧最多一次）。 */
  const onScroll = (): void => {
    if (saveFrame !== undefined) return
    saveFrame = requestAnimationFrame(() => {
      saveFrame = undefined
      if (disposed) return
      rememberTopLine()
    })
  }

  let unsubscribe: (() => void) | undefined
  if (sessionId !== undefined && filePath !== undefined) {
    const pending = peekReveal(sessionId, filePath)
    // 待定位请求优先：它是用户刚刚发起的显式导航，不能被"上次滚到哪"覆盖。
    if (pending !== undefined) applyReveal(pending.line, pending.id)
    else if (!applyScrollMemory()) ready = true
    /*
     * 目标文件**已经开着**时不会重挂（比如在同一文件里 Ctrl+点击另一个方法、
     * Alt+← 回到当前文件）：新请求只能靠订阅送到这个已经存在的实例。
     */
    unsubscribe = subscribeReveal((request) => {
      if (request.sessionId !== sessionId) return
      if (normalizeDocumentPath(request.path) !== normalizeDocumentPath(filePath)) return
      applyReveal(request.line, request.id)
    })
    view.scrollDOM.addEventListener('scroll', onScroll, { passive: true })
  }

  return {
    dispose: () => {
      if (saveFrame !== undefined) {
        cancelAnimationFrame(saveFrame)
        saveFrame = undefined
      }
      // 卸载前补记一次（滚动节流可能还有一帧没落）。
      if (!disposed) rememberTopLine()
      disposed = true
      cancelPending()
      unsubscribe?.()
      view.scrollDOM.removeEventListener('scroll', onScroll)
    },
  }
}

/**
 * 文档路径归一（只用于比较：Windows 上反斜杠 / 正斜杠是同一个文件）。
 *
 * @param path - 原始路径。
 * @returns 归一后的路径。
 */
function normalizeDocumentPath(path: string): string {
  return path.replaceAll('\\', '/')
}
