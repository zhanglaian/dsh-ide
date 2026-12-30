/**
 * 导航域命令（票 02 从 6 处分散 keymap 迁入；06/07/08 在此扩展）。
 *
 * | 命令 id | 默认键 | 说明 |
 * | --- | --- | --- |
 * | `editor.gotoSymbol` | `Mod-N` | 转到类（打开搜索窗并预选 Classes；id 保留旧名） |
 * | `editor.gotoDeclaration` | `Mod-B` | 使用处跳声明 / 声明处列用法 / 非 Java 提示并吃键 |
 * | `editor.gotoTypeDeclaration` | `Mod-Shift-B` | 转到类型声明（能力不支持时给可读提示） |
 * | `editor.gotoImplementation` | `Mod-Alt-B` | 多实现走位置列表 |
 * | `editor.gotoReferences` | `Shift-F12` | 多结果走位置列表 |
 * | `editor.fileStructure` | `Ctrl-F12` | 文件大纲 |
 * | `editor.navBack` / `navBackAlias` | `Ctrl+Alt+←` / `Alt+←` | 后退（别名保留旧肌肉记忆） |
 * | `editor.navForward` / `navForwardAlias` | `Ctrl+Alt+→` / `Alt+→` | 前进 |
 * | `editor.nextProblem` / `previousProblem` | `F2` / `Shift+F2` | 下一个 / 上一个诊断（票 05；数据来自诊断 store） |
 *
 * ## 处理器怎么知道「当前是哪个文件」
 *
 * 迁移前这些键是**按编辑器条件装 keymap** 的（`javaFor` 只给 Java 装上）。现在
 * 只有一个分派器，条件挪进处理器：上下文说不可用就返回 false 放行。唯一的例外是
 * **非 Java 的 `Ctrl+B`**（票 06 明确要求）：给一句可读提示并返回 true 吃掉按键 ——
 * 否则用户按了 IDEA 键位却触发了平台的「切换左侧栏」，会以为功能坏了。
 *
 * ## 为什么处理器真的是「转发」
 *
 * 跳转、提示、降级、位置列表的行为都还在各自模块里（`locateAt` /
 * `openOutline` / `goBack` / `goForward`），本文件只是把它们接到命令表上。迁移以
 * 「行为等价」为验收，所以这里不复制任何业务逻辑。
 */
import type { EditorView } from '@codemirror/view'
import { navigateToDiagnostic, type DiagnosticDirection } from '../../editor/diagnostics-nav.js'
import { goBack, goForward } from '../../editor/nav-history.js'
import { locateCaret, type LocateKind, type LocateOptions } from '../../editor/navigate.js'
import { showEditorNotice } from '../../editor/notice.js'
import { openOutline } from '../../editor/symbol-nav.js'
import { getEditorLanguageApi } from '../../editor/editor-language.js'
import { renameSymbolAt } from '../../editor/rename.js'
import { openRefactorMenuAt } from '../../editor/v2-refactor.js'
import { t } from '../../locale/index.js'
import { openSearch } from '../../search/store.js'
import { editorKeymapContext } from '../editor-context.js'
import { templateBinding } from '../template.js'
import type { KeymapCommand } from '../types.js'

/**
 * 取位置类导航需要的「会话 + 文档标识」。
 *
 * @param view - 编辑器。
 * @returns 参数；文件没有导航能力 / 没有会话或路径时 undefined（处理器应放行）。
 */
function locateOptionsOf(view: EditorView): LocateOptions | undefined {
  const context = editorKeymapContext(view)
  if (context === undefined || !context.navigation) return undefined
  if (context.sessionId === undefined || context.documentPath === undefined) return undefined
  return { sessionId: context.sessionId, path: context.documentPath }
}

/**
 * 生成一个「在光标处发起位置类请求」的处理器。
 *
 * @param kind - 声明 / 实现 / 引用。
 * @returns 命令处理器。
 */
function locateHandler(kind: LocateKind): (view: EditorView) => boolean {
  return (view) => {
    const options = locateOptionsOf(view)
    if (options === undefined) return false
    locateCaret(view, kind, options)
    return true
  }
}

/**
 * `Ctrl+B`（转到声明）处理器。
 *
 * 票 06：非 Java 编辑器里这条命令**吃掉按键并给一句可读提示**，不再放行到平台
 * 的「切换左侧栏」——用户按了 IDEA 键位却切了侧栏，会以为是功能坏了。
 *
 * @param view - 编辑器。
 * @returns 总是 true（命中即消费，提示在非 Java / 服务不可用时给）。
 */
function declarationHandler(view: EditorView): boolean {
  const context = editorKeymapContext(view)
  if (context === undefined) return false
  const options = locateOptionsOf(view)
  if (options !== undefined) {
    locateCaret(view, 'declaration', options)
    return true
  }
  showEditorNotice(view, t(context.knownLanguage ? 'symbol.javaServiceUnavailable' : 'symbol.nonJavaDeclaration'))
  return true
}

/**
 * `Ctrl+Shift+B`（转到类型声明，票 07）处理器。
 *
 * 非 Java 编辑器里同样吃键并给提示（与 Ctrl+B 一致，不落平台侧栏）。
 *
 * @param view - 编辑器。
 * @returns 总是 true（命中即消费）。
 */
function typeDeclarationHandler(view: EditorView): boolean {
  const context = editorKeymapContext(view)
  if (context === undefined) return false
  const options = locateOptionsOf(view)
  if (options !== undefined) {
    locateCaret(view, 'typeDefinition', options)
    return true
  }
  showEditorNotice(view, t(context.knownLanguage ? 'symbol.javaServiceUnavailable' : 'symbol.nonJavaTypeDeclaration'))
  return true
}

/**
 * `Ctrl+F12` 大纲。
 *
 * @param view - 编辑器。
 * @returns 消费了按键时为 true。
 */
function outlineHandler(view: EditorView): boolean {
  const context = editorKeymapContext(view)
  if (context === undefined || !context.outline) return false
  const options = locateOptionsOf(view)
  if (options === undefined) return false
  void openOutline(view, options)
  return true
}

/**
 * 后退 / 前进的公共入口（所有编辑器可用，不限 Java）。
 *
 * `goBack` / `goForward` 在栈空时也会给提示并返回 true —— 放行会触发浏览器自身
 * 的前进后退（真实事故），所以这里永远消费按键。
 *
 * @param view - 编辑器。
 * @param direction - 后退 / 前进。
 * @returns 消费了按键时为 true。
 */
function historyHandler(view: EditorView, direction: 'back' | 'forward'): boolean {
  const context = editorKeymapContext(view)
  if (context === undefined || context.sessionId === undefined || context.path === undefined) return false
  const options = { sessionId: context.sessionId, path: context.path }
  if (direction === 'back') goBack(view, options)
  else goForward(view, options)
  return true
}

/**
 * F2 / Shift+F2 诊断导航（票 05）。
 *
 * 数据与顺序都在 `editor/diagnostics-nav.ts`（纯函数 + 会话级诊断 store）；
 * 这里只把处理器接到命令表上。没有诊断时处理器返回 false —— 按键放行、
 * 不弹提示（票面："无诊断时安静"）。
 *
 * @param direction - 下一个 / 上一个。
 * @returns 命令处理器。
 */
function problemHandler(direction: DiagnosticDirection): (view: EditorView) => boolean {
  return (view) => navigateToDiagnostic(view, direction)
}

/**
 * 编辑器内 `Ctrl+N`：**转到类**（搜索窗，预选 Classes 页签，所有编辑器可用）。
 *
 * 命令 id 仍是 `editor.gotoSymbol` —— 只改标签文案与动作，不改 id：用户可能
 * 自己改过这个键位，换 id 会让他们的设置静默失效（设计文档 §5.2 / 12）。
 *
 * @returns 消费了按键时为 true。
 */
function gotoClassHandler(): boolean {
  openSearch('classes')
  return true
}

/**
 * `Shift+F6`（重命名符号，IDEA 默认键）。
 *
 * 只对普通工作区文件（有 sessionId + path、不是只读提供者文档）开口；语言服务
 * 缺席 / 不支持 / 未就绪由 renameSymbolAt 给可读提示并留在编辑器内。
 *
 * @param view - 编辑器。
 * @returns 消费了按键时为 true。
 */
function renameHandler(view: EditorView): boolean {
  const context = editorKeymapContext(view)
  if (
    context === undefined ||
    context.sessionId === undefined ||
    context.path === undefined ||
    context.documentPath !== context.path ||
    !context.navigation
  ) {
    return false
  }
  const api = getEditorLanguageApi()
  if (api === undefined) {
    showEditorNotice(view, t('symbol.renameUnsupported'))
    return true
  }
  void renameSymbolAt(view, { sessionId: context.sessionId, path: context.path, api })
  return true
}

/**
 * 重构菜单处理器：与页签工具栏的「重构」按钮共用同一份实现；是否支持由 v2
 * `codeActions` 能力位与语言服务回答（不支持时给可读提示并消费按键）。
 */
function refactorHandler(view: EditorView): boolean {
  const context = editorKeymapContext(view)
  if (
    context === undefined ||
    context.sessionId === undefined ||
    context.path === undefined ||
    context.documentPath !== context.path
  ) {
    return false
  }
  void openRefactorMenuAt(view, { sessionId: context.sessionId, path: context.path }).catch(() => undefined)
  return true
}

/** 导航域命令表（顺序 = 分派优先级）。 */
export const NAVIGATION_COMMANDS: readonly KeymapCommand[] = [
  {
    id: 'editor.gotoSymbol',
    group: 'navigation',
    owner: 'editor',
    labelKey: 'keymap.editor.gotoSymbol',
    // 旧别名保留：老用户仍会按「符号」这个词找这条命令；新词补在最前。
    aliases: ['go to class', 'class search', 'go to symbol', 'symbol search', '转到类', '类搜索', '转到符号'],
    defaultBinding: templateBinding('editor.gotoSymbol'),
    run: gotoClassHandler,
  },
  {
    id: 'editor.gotoDeclaration',
    group: 'navigation',
    owner: 'editor',
    labelKey: 'keymap.editor.gotoDeclaration',
    aliases: ['go to declaration', 'go to definition', '转到声明', '跳定义'],
    defaultBinding: templateBinding('editor.gotoDeclaration'),
    run: declarationHandler,
  },
  {
    id: 'editor.gotoTypeDeclaration',
    group: 'navigation',
    owner: 'editor',
    labelKey: 'keymap.editor.gotoTypeDeclaration',
    aliases: ['go to type declaration', 'type declaration', 'jump to type', '转到类型声明', '类型声明'],
    defaultBinding: templateBinding('editor.gotoTypeDeclaration'),
    run: typeDeclarationHandler,
  },
  {
    id: 'editor.gotoImplementation',
    group: 'navigation',
    owner: 'editor',
    labelKey: 'keymap.editor.gotoImplementation',
    aliases: ['go to implementation', '转到实现', '查看实现'],
    defaultBinding: templateBinding('editor.gotoImplementation'),
    run: locateHandler('implementation'),
  },
  {
    id: 'editor.gotoReferences',
    group: 'navigation',
    owner: 'editor',
    labelKey: 'keymap.editor.gotoReferences',
    aliases: ['find references', 'find usages', '查找引用', '查找用法'],
    defaultBinding: templateBinding('editor.gotoReferences'),
    run: locateHandler('references'),
  },
  {
    id: 'editor.renameSymbol',
    group: 'navigation',
    owner: 'editor',
    labelKey: 'keymap.editor.renameSymbol',
    aliases: ['rename symbol', 'rename', 'refactor rename', '重命名符号', '重命名', '改名'],
    defaultBinding: templateBinding('editor.renameSymbol'),
    run: renameHandler,
  },
  {
    id: 'editor.refactor',
    group: 'navigation',
    owner: 'editor',
    labelKey: 'keymap.editor.refactor',
    aliases: [
      'refactor',
      'refactor this',
      'extract method',
      'extract variable',
      'inline',
      'change signature',
      '重构',
      '提取方法',
      '提取变量',
      '内联',
      '修改签名',
    ],
    defaultBinding: templateBinding('editor.refactor'),
    run: refactorHandler,
  },
  {
    id: 'editor.fileStructure',
    group: 'navigation',
    owner: 'editor',
    labelKey: 'keymap.editor.fileStructure',
    aliases: ['file structure', 'outline', '文件结构', '大纲'],
    defaultBinding: templateBinding('editor.fileStructure'),
    run: outlineHandler,
  },
  {
    id: 'editor.navBack',
    group: 'navigation',
    owner: 'editor',
    labelKey: 'keymap.editor.navBack',
    aliases: ['back', 'navigate back', 'history back', '后退', '返回'],
    defaultBinding: templateBinding('editor.navBack'),
    run: (view) => historyHandler(view, 'back'),
  },
  {
    id: 'editor.navBackAlias',
    group: 'navigation',
    owner: 'editor',
    labelKey: 'keymap.editor.navBackAlias',
    aliases: ['back alias', 'history back alias', '后退别名', '旧后退键'],
    defaultBinding: templateBinding('editor.navBackAlias'),
    run: (view) => historyHandler(view, 'back'),
  },
  {
    id: 'editor.navForward',
    group: 'navigation',
    owner: 'editor',
    labelKey: 'keymap.editor.navForward',
    aliases: ['forward', 'navigate forward', 'history forward', '前进', '向前'],
    defaultBinding: templateBinding('editor.navForward'),
    run: (view) => historyHandler(view, 'forward'),
  },
  {
    id: 'editor.navForwardAlias',
    group: 'navigation',
    owner: 'editor',
    labelKey: 'keymap.editor.navForwardAlias',
    aliases: ['forward alias', 'history forward alias', '前进别名'],
    defaultBinding: templateBinding('editor.navForwardAlias'),
    run: (view) => historyHandler(view, 'forward'),
  },
  // 票 05：F2 / Shift+F2 —— 在当前诊断之间循环（IDEA 原键）。
  {
    id: 'editor.nextProblem',
    group: 'navigation',
    owner: 'editor',
    labelKey: 'keymap.editor.nextProblem',
    aliases: ['next problem', 'next error', 'next diagnostic', '下一个问题', '下一条错误', '下一个诊断'],
    defaultBinding: templateBinding('editor.nextProblem'),
    run: problemHandler('next'),
  },
  {
    id: 'editor.previousProblem',
    group: 'navigation',
    owner: 'editor',
    labelKey: 'keymap.editor.previousProblem',
    aliases: ['previous problem', 'previous error', 'previous diagnostic', '上一个问题', '上一条错误', '上一个诊断'],
    defaultBinding: templateBinding('editor.previousProblem'),
    run: problemHandler('previous'),
  },
]
