/**
 * 符号跳转：Ctrl+点击 → 声明、候选列表、`Alt+←` 历史、大纲（`Ctrl+F12`）。
 *
 * ## 数据从哪来（票 04 起按语言能力路由）
 *
 * 1. **语言服务**（类型解析）：`languageServiceDefinition` 给定义位置 —— 链式调用、
 *    同名重载、import、JDK/第三方源码都靠它；
 * 2. 语言服务不可用 / 没解析到 / 该语言没有服务 → **本文件的本地语法兜底**
 *    （`local-syntax.ts` 的名字索引；Java 有，其它语言可选）；
 * 3. 两者都没有 → 不装鼠标手势（入口隐藏，不报错）。
 *
 * 路由判据只有「能力位 / provider 可用性」，没有具体语言分支。声明了文档内导航
 * 的提供者文档（今天只有 `jdt` 类源码）的点击走 `class-navigate.ts`（旧 Java 桥
 * 的类文件专有能力）。
 *
 * ## 打分与选择
 *
 * 规则在 `symbol-score.ts`（纯函数）：唯一最高分直接跳，多个同分弹候选列表。
 *
 * ## 历史与 Alt+←
 *
 * 跳转前把当前位置压栈（`nav-history.ts`）；`Alt+←` 在通用 keymap 里。
 */
import type { Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { t } from '../locale/index.js'
import { openAt } from '../view/nav.js'
import type { SymbolHit, SymbolKind } from '../../contract.js'
import { memberAt } from './move-commands.js'
import { rankSymbols } from './symbol-score.js'
import { showEditorNotice } from './notice.js'
import { documentNavigationChannelOf } from '../documents/registry.js'
import { performLocationOpen, planLocationOpen } from './open-location.js'
import { locateAt } from './navigate.js'
import { focusAt, pushEditorPosition } from './nav-history.js'
import { templateKey } from '../keymap/template.js'
import {
  editorCapabilitiesOfFile,
  getEditorLanguageApi,
  hasLanguageServiceForFile,
  languageUsable,
  type EditorLanguageSymbol,
} from './editor-language.js'
import { localSyntaxFor, type LocalEditorSyntax } from './local-syntax.js'
import { getEditorLanguageRegistry } from './languages.js'
import { structureOutlineEntries, type StructureOutlineEntry } from './editor-structure.js'

/** 符号跳转需要知道的文件身份。 */
export interface SymbolNavOptions {
  /** 当前会话（路由用它解析工作区根）。 */
  readonly sessionId: string
  /** 当前文件的工作区相对路径（打分里的「同文件」/ `from` 参数；提供者文档是文档 URI）。 */
  readonly path: string
  /** 文件名（类源码页签的 `path` 是 URI，本地语法按文件名认扩展名）。 */
  readonly fileName?: string
}

/** 候选列表最多显示多少条。 */
const MAX_CANDIDATES = 40

/** 大纲最多列出多少条。 */
const MAX_OUTLINE = 300

/**
 * 鼠标手势（Ctrl+点击定义 / Ctrl+Alt+点击实现）。
 *
 * 纯函数，便于单测两条手势的**分派**（不需要真的 DOM 布局）。
 */
export type ClickNavigation = 'definition' | 'implementation'

/**
 * 一次 mousedown 该走哪条导航。
 *
 * @param event - mousedown 事件（只需要几个修饰键字段）。
 * @returns 导航动作；不归本模块处理时 `undefined`。
 */
export function clickNavigationOf(event: {
  readonly button: number
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly altKey: boolean
  readonly shiftKey: boolean
}): ClickNavigation | undefined {
  if (event.button !== 0) return undefined
  if (!(event.ctrlKey || event.metaKey)) return undefined
  if (event.shiftKey) return undefined
  return event.altKey ? 'implementation' : 'definition'
}

/**
 * 本文件拥有的键位（和导航快捷键不重叠）。
 *
 * 票 02 起值从命令表派生（`template.ts` 唯一默认值来源），键没有变。
 */
export const SYMBOL_NAV_KEYS = {
  outline: templateKey('editor.fileStructure'),
} as const

/**
 * 这个文件要不要装鼠标手势（能力位或本地语法任一可用）。
 *
 * 只判「文件」与注册表，不碰具体语言 —— 以后加语言只注册能力位即可。
 *
 * @param path - 工作区相对路径。
 * @returns 需要装手势时 true。
 */
export function symbolNavigationEnabled(path: string, fileName?: string): boolean {
  /*
   * 提供者文档（外部只读）始终装手势：能力位/端点可能在旧宿主里缺失，但"点了
   * 没反应"比"点了给可读提示"更糟。真正的降级在 `navigateDocument()` 里。
   *
   * 类文件桥通道（`jdt`）例外：它的 URI 没有语言扩展名，必须靠 `fileName`
   * 一侧判本地语法（这条回归 13b 钉过）。
   */
  if (documentNavigationChannelOf(path) === 'language-service') return true
  if (localSyntaxFor(fileName ?? path)?.navigation === true) return true
  if (localSyntaxFor(path)?.navigation === true) return true
  return editorCapabilitiesOfFile(path)?.navigation === true
}

/**
 * 生成符号跳转的扩展（只该装在「有导航能力」的文件上）。
 *
 * @param options - 会话与文件路径。
 * @returns CodeMirror 扩展数组。
 */
export function symbolNavExtensions(options: SymbolNavOptions): Extension[] {
  /*
   * ★ 判据要带 `fileName`，不能只看 `path`。
   *
   *   提供者文档的 `path` 是文档 URI（如 `jdt://…/UUID.class`，没有 `.java`），按扩展名认语言
   *   必然认不出来 → 手势被判据挡掉，点完没反应。语言只认文件名那一侧。
   */
  if (!symbolNavigationEnabled(options.path, options.fileName)) return []
  const syntax = localSyntaxFor(options.fileName ?? options.path)
  const handlers = EditorView.domEventHandlers({
    mousedown(event, view) {
      if (!(event instanceof MouseEvent)) return false
      const navigation = clickNavigationOf(event)
      if (navigation === undefined) return false
      const position = view.posAtCoords({ x: event.clientX, y: event.clientY })
      if (position === null) return false
      const text = view.state.doc.toString()
      const word = wordAt(text, position)
      if (word === undefined || syntax?.keywords.has(word) === true) return false
      event.preventDefault()
      if (navigation === 'implementation') {
        const docLine = view.state.doc.lineAt(position)
        void locateAt(view, 'implementation', options, {
          line: docLine.number - 1,
          character: position - docLine.from,
        })
      } else {
        void navigate(view, options, word, position, event.clientX, event.clientY)
      }
      return true
    },
    // macOS 的 Ctrl+点击会弹系统右键菜单：不挡掉的话跳转和菜单会同时出现。
    // 只在「确实点在一个词上」时挡 —— 空白处的 Ctrl+右键仍应弹默认菜单。
    contextmenu(event, view) {
      if (!(event.ctrlKey || event.metaKey)) return false
      const position = view.posAtCoords({ x: event.clientX, y: event.clientY })
      if (position === null) return false
      const word = wordAt(view.state.doc.toString(), position)
      if (word === undefined || syntax?.keywords.has(word) === true) return false
      event.preventDefault()
      return true
    },
  })
  return [handlers]
}

// ─────────────────────────────── 跳转 ───────────────────────────────

/**
 * Ctrl+点击的主流程。
 *
 * @param view - 编辑器。
 * @param options - 会话与文件路径。
 * @param word - 光标下的单词。
 * @param position - 点击位置。
 * @param x - 点击的视口坐标（候选列表定位用）。
 * @param y - 点击的视口坐标（候选列表定位用）。
 */
async function navigate(
  view: EditorView,
  options: SymbolNavOptions,
  word: string,
  position: number,
  x: number,
  y: number,
): Promise<void> {
  /*
   * 有文档内导航的提供者文档（外部只读文档）按通道走文档位置端点；
   * 不在核心写 scheme 分支。
   */
  const channel = documentNavigationChannelOf(options.path)
  /*
   * 外部只读文档（ADR-0028 票 03）：文档身份是 URI，定义请求走文档位置端点；
   * 不退回按工作区路径猜，也没有本地名字索引兜底（本文件属于别的语言）。
   */
  if (channel === 'language-service') {
    await navigateDocument(view, options, word, position)
    return
  }
  const syntax = localSyntaxFor(options.fileName ?? options.path)
  const api = getEditorLanguageApi()
  const capabilities = editorCapabilitiesOfFile(options.path)
  /*
   * 先问语言服务（类型解析）：名字索引的天花板在 v2 已经量过（链式调用、同名
   * 重载、import、JDK/第三方源码）。只有服务不可用 / 没解析到才退回本地兜底。
   */
  if (api !== undefined && capabilities?.navigation === true && hasLanguageServiceForFile(options.path)) {
    const docLine = view.state.doc.lineAt(position)
    const status = await api.status(options.sessionId, options.path)
    if (!view.dom.isConnected) return
    if (languageUsable(status)) {
      const locations = await api.definition(
        options.sessionId,
        options.path,
        docLine.number - 1,
        position - docLine.from,
      )
      if (!view.dom.isConnected) return
      if (locations.length > 0) {
        // 唯一解析：区内文件 → 文件页签；有提供者的 URI → 只读文档；否则提示。
        const target = locations.find((item) => item.path !== undefined) ?? locations[0]
        if (target !== undefined) {
          const plan = planLocationOpen(target)
          if (plan.kind === 'unsupported') {
            showEditorNotice(view, t('symbol.externalDocumentUnavailable', { uri: target.uri }))
            return
          }
          pushEditorPosition(view, options)
          if (plan.kind === 'file' && normalizePath(plan.path) === normalizePath(options.path)) {
            focusAt(view, plan.line)
            return
          }
          performLocationOpen(options.sessionId, plan)
        }
        return
      }
      // 空结果：可能真的没有声明 —— 继续走本地兜底。
    } else if (status.phase === 'starting' || status.phase === 'indexing') {
      showEditorNotice(
        view,
        t('symbol.javaStarting', { status: status.phase === 'indexing' ? `${String(status.progress ?? '?')}%` : 'starting', name: word }),
      )
    } else if (status.phase === 'failed') {
      showEditorNotice(view, t('symbol.javaUnavailable', { reason: status.message ?? 'unknown' }))
    }
  }

  /*
   * 本地兜底：没有跨文件名字索引后只在当前文件里找。宁可"找不到"，也不要给
   * 一个过时的跨文件答案。类源码页签不做这层兜底（上面已分派）。
   */
  if (syntax === undefined) {
    showEditorNotice(view, t('symbol.notFound', { name: word }))
    return
  }
  const hits = localHits(syntax, view, word, options.path)
  if (!view.dom.isConnected) return
  const context = syntax.scoreContextOf(
    view.state.doc.toString(),
    options.path,
    containerOf(syntax, view, position),
  )
  const ranked = rankSymbols(hits, context)
  if (ranked.best !== undefined) {
    jump(view, options, ranked.best)
    return
  }
  if (ranked.candidates.length === 0) {
    showEditorNotice(view, t('symbol.notFound', { name: word }))
    return
  }
  showCandidateMenu(view, options, ranked.candidates, x, y)
}

/**
 * 外部只读文档里的 Ctrl+点击（文档身份是 URI）。
 *
 * 打开目标仍然走唯一的 `planLocationOpen`：同文档 → 直接滚；另一个外部文档 →
 * 只读页签；区内文件 → 现有文件页签。旧宿主没有文档位置端点时给可读提示。
 *
 * @param view - 编辑器。
 * @param options - 会话 + 文档 URI。
 * @param word - 光标下的单词（空结果提示用）。
 * @param position - 点击位置（文档内偏移）。
 */
async function navigateDocument(
  view: EditorView,
  options: SymbolNavOptions,
  word: string,
  position: number,
): Promise<void> {
  const api = getEditorLanguageApi()
  const location = api?.documentLocation
  if (api === undefined || location === undefined) {
    showEditorNotice(view, t('symbol.externalDocumentUnavailable', { uri: options.path }))
    return
  }
  const docLine = view.state.doc.lineAt(position)
  const result = await location.call(
    api,
    options.sessionId,
    options.path,
    docLine.number - 1,
    position - docLine.from,
    'definition',
  )
  if (!view.dom.isConnected) return
  const locations = result?.kind === 'definition' ? result.locations : []
  if (locations.length === 0) {
    showEditorNotice(view, t('symbol.notFound', { name: word }))
    return
  }
  const target = locations.find((item) => item.path !== undefined) ?? locations[0]
  if (target === undefined) {
    showEditorNotice(view, t('symbol.notFound', { name: word }))
    return
  }
  const plan = planLocationOpen(target)
  if (plan.kind === 'unsupported') {
    showEditorNotice(view, t('symbol.externalDocumentUnavailable', { uri: target.uri }))
    return
  }
  pushEditorPosition(view, options)
  if (plan.kind === 'document' && plan.uri === options.path) {
    focusAt(view, plan.line)
    return
  }
  performLocationOpen(options.sessionId, plan)
}

/**
 * 光标所在成员的外层类型（打分上下文）。
 * @param syntax - 本地语法。
 * @param view - 编辑器。
 * @param position - 绝对偏移。
 * @returns 容器名；不在类里时 undefined。
 */
function containerOf(syntax: LocalEditorSyntax, view: EditorView, position: number): string | undefined {
  const text = view.state.doc.toString()
  const body = syntax.bodyAt(syntax.treeOf(view.state), text, position)
  if (body === undefined) return undefined
  const entry = memberAt(body, position)
  return entry?.member.container ?? body.container
}

/** 打开文件里的某一行（同文件直接滚，不重开页签以免丢 undo 历史）。 */
function jump(view: EditorView, options: SymbolNavOptions, hit: SymbolHit): void {
  const file = normalizePath(hit.file)
  const line = Math.max(1, Math.trunc(hit.line))
  pushEditorPosition(view, options)
  if (file === normalizePath(options.path)) {
    focusAt(view, line)
    return
  }
  openAt(options.sessionId, file, line)
}

// ─────────────────────────────── 数据 ───────────────────────────────

/** 本地兜底：只查当前文件。 */
function localHits(
  syntax: LocalEditorSyntax,
  view: EditorView,
  word: string,
  path: string,
): readonly SymbolHit[] {
  const text = view.state.doc.toString()
  const tree = syntax.treeOf(view.state)
  const hits: SymbolHit[] = []
  for (const member of syntax.declarationsNamed(tree, text, word)) {
    const kind = syntax.symbolKindOf(member)
    if (kind === undefined) continue
    hits.push({
      // 多名字段（`int a, b;`）点 `b` 时，展示的仍然是这一行 —— 取命中的那个名字。
      name: member.names.includes(word) ? word : member.name,
      kind,
      container: member.container,
      file: path,
      line: syntax.lineAt(text, member.range.from),
    })
  }
  return hits
}

// ─────────────────────────────── 大纲 ───────────────────────────────

/** 大纲里的一行（本地语法、语言服务与 v2 结构贡献统一成这个形状）。 */
type OutlineEntry = StructureOutlineEntry

/**
 * 打开大纲（`Ctrl+F12` 式的方法列表）。
 *
 * 本地语法有实现（Java）就完全走本地（0.6 行为：语法高亮在手，大纲不依赖 jdtls）；
 * 否则问语言服务的文件大纲（`structure` 能力位）；语言服务不可用/无结果时用
 * v2 编辑器语言贡献的 `structure.outline` 本地兜底（无 LSP 也可用）。都没有时
 * 给可读提示。
 *
 * @param view - 编辑器。
 * @param options - 会话与文件路径（点击条目时记历史用）。
 */
export async function openOutline(view: EditorView, options: SymbolNavOptions): Promise<void> {
  const syntax = localSyntaxFor(options.fileName ?? options.path)
  if (syntax?.outline === true) {
    const text = view.state.doc.toString()
    const members = syntax.membersOf(syntax.treeOf(view.state), text).slice(0, MAX_OUTLINE)
    if (members.length === 0) {
      showEditorNotice(view, t('symbol.outlineEmpty'))
      return
    }
    const entries: OutlineEntry[] = members.map((member) => ({
      kind: member.kind,
      name: member.names.length > 1 ? member.names.join(', ') : member.name,
      where: member.container === '' ? String(syntax.lineAt(text, member.range.from)) : `${member.container}:${String(syntax.lineAt(text, member.range.from))}`,
      line: syntax.lineAt(text, member.range.from),
    }))
    renderOutline(view, options, entries)
    return
  }
  const api = getEditorLanguageApi()
  const capabilities = editorCapabilitiesOfFile(options.path)
  let entries: readonly OutlineEntry[] = []
  if (api !== undefined && capabilities?.structure === true && hasLanguageServiceForFile(options.path)) {
    try {
      const symbols: readonly EditorLanguageSymbol[] = await api.documentSymbols(options.sessionId, options.path)
      if (!view.dom.isConnected) return
      entries = symbols.slice(0, MAX_OUTLINE).map((symbol) => ({
        kind: String(symbol.kind),
        name: symbol.name,
        where: String(symbol.line + 1),
        line: symbol.line + 1,
      }))
    } catch {
      entries = []
    }
  }
  if (entries.length === 0) {
    entries = await structureOutlineEntries(
      getEditorLanguageRegistry(),
      options.fileName ?? options.path,
      view.state.doc.toString(),
      options.path,
    )
    if (!view.dom.isConnected) return
  }
  if (entries.length === 0) {
    showEditorNotice(view, t('symbol.outlineEmpty'))
    return
  }
  renderOutline(view, options, entries.slice(0, MAX_OUTLINE))
}

/**
 * 把大纲条目画成浮层（本地 / 语言服务共用）。
 * @param view - 编辑器。
 * @param options - 会话与文件路径。
 * @param entries - 条目。
 */
function renderOutline(view: EditorView, options: SymbolNavOptions, entries: readonly OutlineEntry[]): void {
  closeMenu()
  const menu = createMenu(t('symbol.outline'))
  for (const entry of entries) {
    const item = createMenuItem(entry.kind, entry.name, entry.where, () => {
      closeMenu()
      pushEditorPosition(view, options)
      focusAt(view, entry.line)
    })
    menu.body.append(item)
  }
  placeMenu(menu.root, view.dom.getBoundingClientRect().left + 12, view.dom.getBoundingClientRect().top + 38)
}

// ─────────────────────────────── 浮层 ───────────────────────────────

/** 当前打开的浮层（同一时刻只有一个）。 */
let activeMenu: { readonly root: HTMLDivElement; readonly cleanup: () => void } | undefined

/** 候选列表。 */
function showCandidateMenu(
  view: EditorView,
  options: SymbolNavOptions,
  candidates: readonly SymbolHit[],
  x: number,
  y: number,
): void {
  closeMenu()
  const menu = createMenu(t('symbol.candidates'))
  for (const candidate of candidates.slice(0, MAX_CANDIDATES)) {
    const item = createMenuItem(
      candidate.kind,
      candidate.name,
      `${normalizePath(candidate.file)}:${String(candidate.line)}`,
      () => {
        closeMenu()
        jump(view, options, candidate)
      },
    )
    menu.body.append(item)
  }
  placeMenu(menu.root, x + 8, y + 10)
}

/** 浮层骨架（标题 + 可滚动列表）。 */
function createMenu(titleText: string): {
  readonly root: HTMLDivElement
  readonly body: HTMLDivElement
} {
  const root = document.createElement('div')
  root.className = 'dsh-files-symbol-menu'
  root.setAttribute('role', 'dialog')
  root.setAttribute('aria-label', titleText)
  const title = document.createElement('div')
  title.className = 'dsh-files-symbol-menu-title'
  title.textContent = titleText
  const body = document.createElement('div')
  body.className = 'dsh-files-symbol-menu-body'
  root.append(title, body)
  document.body.append(root)
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') closeMenu()
  }
  const onMouseDown = (event: MouseEvent): void => {
    if (event.target instanceof Node && root.contains(event.target)) return
    closeMenu()
  }
  document.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('mousedown', onMouseDown, true)
  activeMenu = {
    root,
    cleanup: () => {
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('mousedown', onMouseDown, true)
    },
  }
  return { root, body }
}

/** 关掉浮层。 */
function closeMenu(): void {
  if (activeMenu === undefined) return
  activeMenu.cleanup()
  activeMenu.root.remove()
  activeMenu = undefined
}

/** 一条候选 / 大纲条目。 */
function createMenuItem(kind: string, name: string, where: string, onSelect: () => void): HTMLButtonElement {
  const item = document.createElement('button')
  item.type = 'button'
  item.className = 'dsh-files-symbol-item'
  const kindNode = document.createElement('span')
  kindNode.className = 'dsh-files-symbol-kind'
  kindNode.textContent = kind
  const nameNode = document.createElement('span')
  nameNode.className = 'dsh-files-symbol-name'
  nameNode.textContent = name
  const whereNode = document.createElement('span')
  whereNode.className = 'dsh-files-symbol-where'
  whereNode.textContent = where
  item.append(kindNode, nameNode, whereNode)
  item.addEventListener('click', onSelect)
  return item
}

/** 把浮层放到视口内（别贴边被裁掉）。 */
function placeMenu(root: HTMLElement, x: number, y: number): void {
  const width = 340
  const height = 280
  const left = Math.max(8, Math.min(x, window.innerWidth - width - 8))
  const top = Math.max(8, Math.min(y, window.innerHeight - height - 8))
  root.style.left = `${String(left)}px`
  root.style.top = `${String(top)}px`
}

// ─────────────────────────────── 小工具 ───────────────────────────────

/** 光标下的标识符（含 `$` / `_` / Unicode 字母）。 */
function wordAt(text: string, offset: number): string | undefined {
  const isWord = (char: string | undefined): boolean =>
    char !== undefined && /[\p{L}\p{N}_$]/u.test(char)
  if (!isWord(text[offset])) return undefined
  let from = offset
  let to = offset
  while (from > 0 && isWord(text[from - 1])) from -= 1
  while (to < text.length && isWord(text[to])) to += 1
  return text.slice(from, to)
}

/** 路径归一化。 */
function normalizePath(path: string): string {
  return path.replaceAll('\\', '/')
}
