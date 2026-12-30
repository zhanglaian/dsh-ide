/**
 * 编辑器内「查找 / 替换」面板（`Mod-F`）。
 *
 * ## 为什么不用 CodeMirror 自带面板
 *
 * 自带面板（`@codemirror/search` 的 `SearchPanel`）在真实 GUI 里三件事都不合格：
 *
 * 1. **位置在底部**：它插在编辑器 flex 列的最下面，把正文最后几行顶上去；
 * 2. **文案写死英文**：默认面板直接用 `state.phrase("Find")`，而本插件没有给
 *    CodeMirror 注册任何 phrase —— 中文界面里整个面板是英文；
 * 3. **只有浏览器默认样式**：input / button / checkbox 各按各的默认外观画，
 *    和平台的圆角、层级、阴影、焦点环完全不在一个体系里。
 *
 * 所以这里用 `search({ createPanel })` 把**面板 DOM 整个换掉**：浮动卡片钉在
 * 编辑器右上角（VS Code 同款），文案全部走本插件字典，样式只用平台令牌。
 * 匹配高亮 / 查找命令 / 键盘作用域仍然复用 `@codemirror/search` —— 那是它的强项，
 * 我们只重画 UI，不重写搜索引擎。
 *
 * ## 为什么面板挂在绝对定位的 `.cm-panels` 里
 *
 * CodeMirror 的面板容器默认 `position: sticky`，会**占一行高度**，打开查找时正文
 * 会整体跳一下。这里在 `mount()` 里给容器加一个 `dsh-files-find-host` 类，用
 * `position: absolute` 把它从文档流里摘出来（`.cm-editor` 自带
 * `position: relative`），卡片就是浮在正文上的。关闭时容器被移除，类一起走。
 *
 * ## 计数为什么独立扫描
 *
 * CodeMirror 只高亮**可视范围**内的匹配，不提供总数。这里用
 * `SearchQuery.getCursor` 扫全文（有上限），再和当前选区对一下得出「第几个」。
 * 扫描是防抖的，大文件里不会每敲一个字就全量跑一遍。
 *
 * ## 可访问性
 *
 * - 每个纯图标按钮都有 `aria-label` + `title`；
 * - 大小写 / 全字 / 正则三个开关是 `aria-pressed` 的切换按钮；
 * - 替换区的展开按钮带 `aria-expanded`；
 * - 匹配计数是 `aria-live="polite"` 区域，并带可读的 `aria-label`；
 * - 焦点环统一用平台 `--dsw-focus-ring-*` 令牌，不 `outline: none`。
 */
import {
  SearchQuery,
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  replaceAll,
  replaceNext,
  search,
  selectMatches,
  setSearchQuery,
} from '@codemirror/search'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView, runScopeHandlers, type Panel, type ViewUpdate } from '@codemirror/view'
import { t } from '../locale/index.js'

/** 匹配计数最多扫这么多条；超过就显示 `N+`（避免超大文件里一次全量扫）。 */
export const MATCH_COUNT_LIMIT = 5000

/** 输入停顿多久后再重算计数（毫秒）。 */
const SUMMARY_DEBOUNCE_MS = 120

/** 一次性匹配统计。 */
export interface FindSummary {
  /** 文档里的匹配总数（被 {@link MATCH_COUNT_LIMIT} 截断时等于上限）。 */
  readonly total: number
  /** 当前选区正好是第几个匹配（0 起）；对不上任何匹配时 -1。 */
  readonly index: number
  /** 是否因为超过上限而没数完。 */
  readonly truncated: boolean
}

/**
 * 数一遍全文匹配，并找出当前选区对应的序号。
 *
 * @param state - 编辑器状态。
 * @param query - 当前查询；空串 / 非法正则直接返回空统计。
 * @param limit - 最多数多少条。
 * @returns 统计结果。
 */
export function matchSummary(state: EditorState, query: SearchQuery, limit = MATCH_COUNT_LIMIT): FindSummary {
  if (!query.valid || query.search.length === 0) return { total: 0, index: -1, truncated: false }
  const selection = state.selection.main
  let total = 0
  let index = -1
  const cursor = query.getCursor(state)
  for (let step = cursor.next(); !step.done; step = cursor.next()) {
    if (step.value.from === selection.from && step.value.to === selection.to) index = total
    total += 1
    if (total >= limit) return { total, index, truncated: true }
  }
  return { total, index, truncated: false }
}

/** 面板里用到的图标（16×16，线性，颜色跟随 currentColor）。 */
const ICONS = {
  chevron: ['M6 4.5 9.5 8 6 11.5'],
  up: ['M8 12.5v-9', 'M4 7.5 8 3.5l4 4'],
  down: ['M8 3.5v9', 'M4 8.5l4 4 4-4'],
  close: ['M4.5 4.5l7 7', 'M11.5 4.5l-7 7'],
  /** 「选中所有匹配项」：三行列表 + 左侧圆点（零长度路径 + round 线帽 = 圆点）。 */
  selectAll: ['M3.2 4h.01', 'M3.2 8h.01', 'M3.2 12h.01', 'M6.5 4h7', 'M6.5 8h7', 'M6.5 12h7'],
} as const

/**
 * 造一个图标节点。
 *
 * @param name - {@link ICONS} 的键。
 * @returns SVG 元素（`aria-hidden`：按钮自己带可读名字）。
 */
function icon(name: keyof typeof ICONS): SVGElement {
  const namespace = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(namespace, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', '14')
  svg.setAttribute('height', '14')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.4')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  for (const path of ICONS[name]) {
    const node = document.createElementNS(namespace, 'path')
    node.setAttribute('d', path)
    svg.append(node)
  }
  return svg
}

/**
 * 造一个带类名的元素。
 *
 * @param tag - 标签名。
 * @param className - 类名。
 * @returns 元素。
 */
function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  return node
}

/**
 * 造一个纯图标按钮。
 *
 * @param className - 类名。
 * @param iconName - 图标。
 * @param label - 可读名字（同时作为 tooltip）。
 * @returns 按钮。
 */
function iconButton(className: string, iconName: keyof typeof ICONS, label: string): HTMLButtonElement {
  const button = element('button', className)
  button.type = 'button'
  button.setAttribute('aria-label', label)
  button.title = label
  button.append(icon(iconName))
  return button
}

/**
 * 鼠标点按钮时**不抢焦点**（键盘 Tab 过去仍然正常聚焦）。
 *
 * 查找面板的使用节奏是「输入 → 下一个 → 再输入」：点一下箭头就把焦点从输入框
 * 挪走的话，下一次敲字会落到按钮上（甚至被当成快捷键）。`mousedown` 的默认
 * 行为才是"聚焦"，拦掉它即可，`click` 照常触发。
 *
 * @param button - 按钮。
 */
function keepFocusOnClick(button: HTMLButtonElement): void {
  button.addEventListener('mousedown', (event) => {
    event.preventDefault()
  })
}

/**
 * 自定义查找面板。
 *
 * 生命周期由 CodeMirror 管：打开时 `new`，关闭时 `destroy()`。每次打开都是一个
 * 新实例，所以文案在构造时取 `t()` 即可 —— 语言切换后再打开就是新语言。
 */
export class FilesFindPanel implements Panel {
  /** 面板根节点（CodeMirror 会再补一个 `cm-panel` 类）。 */
  readonly dom: HTMLElement

  private readonly view: EditorView

  private query: SearchQuery

  private readonly searchField: HTMLInputElement

  private readonly replaceField: HTMLInputElement

  private readonly replaceRow: HTMLElement

  private readonly expandButton: HTMLButtonElement

  private readonly countLabel: HTMLElement

  private readonly previousButton: HTMLButtonElement

  private readonly nextButton: HTMLButtonElement

  private readonly selectAllButton: HTMLButtonElement

  private readonly replaceButton: HTMLButtonElement

  private readonly replaceAllButton: HTMLButtonElement

  private readonly caseButton: HTMLButtonElement

  private readonly wordButton: HTMLButtonElement

  private readonly regexpButton: HTMLButtonElement

  private summaryTimer: ReturnType<typeof setTimeout> | undefined

  /**
   * @param view - 面板服务的编辑器。
   */
  constructor(view: EditorView) {
    this.view = view
    this.query = getSearchQuery(view.state)

    this.searchField = element('input', 'dsh-files-find-input')
    this.searchField.type = 'text'
    this.searchField.name = 'search'
    this.searchField.setAttribute('main-field', 'true')
    this.searchField.setAttribute('autocomplete', 'off')
    this.searchField.setAttribute('autocapitalize', 'off')
    this.searchField.setAttribute('spellcheck', 'false')
    this.searchField.placeholder = t('editor.find.placeholder')
    this.searchField.setAttribute('aria-label', t('editor.find.placeholder'))
    this.searchField.value = this.query.search
    this.searchField.addEventListener('input', () => this.commit())

    this.replaceField = element('input', 'dsh-files-find-input')
    this.replaceField.type = 'text'
    this.replaceField.name = 'replace'
    this.replaceField.setAttribute('autocomplete', 'off')
    this.replaceField.setAttribute('spellcheck', 'false')
    this.replaceField.placeholder = t('editor.find.replacePlaceholder')
    this.replaceField.setAttribute('aria-label', t('editor.find.replacePlaceholder'))
    this.replaceField.value = this.query.replace
    this.replaceField.addEventListener('input', () => this.commit())

    this.caseButton = this.createToggle('Aa', t('editor.find.matchCase'), this.query.caseSensitive)
    this.wordButton = this.createToggle('ab', t('editor.find.wholeWord'), this.query.wholeWord)
    // 传统「全字匹配」符号：`ab` 加下划线（文案在 tooltip 里，随语言变，按钮不随语言变宽）。
    this.wordButton.dataset.kind = 'word'
    this.regexpButton = this.createToggle('.*', t('editor.find.regexp'), this.query.regexp)

    this.previousButton = iconButton('dsh-files-find-btn', 'up', t('editor.find.previous'))
    this.previousButton.name = 'prev'
    this.previousButton.addEventListener('click', () => {
      findPrevious(this.view)
    })
    keepFocusOnClick(this.previousButton)
    this.nextButton = iconButton('dsh-files-find-btn', 'down', t('editor.find.next'))
    this.nextButton.name = 'next'
    this.nextButton.addEventListener('click', () => {
      findNext(this.view)
    })
    keepFocusOnClick(this.nextButton)
    this.selectAllButton = iconButton('dsh-files-find-btn', 'selectAll', t('editor.find.selectAll'))
    this.selectAllButton.name = 'selectAll'
    this.selectAllButton.addEventListener('click', () => {
      selectMatches(this.view)
    })
    keepFocusOnClick(this.selectAllButton)
    const closeButton = iconButton('dsh-files-find-btn', 'close', t('editor.find.close'))
    closeButton.name = 'close'
    closeButton.addEventListener('click', () => {
      closeSearchPanel(this.view)
    })

    this.expandButton = iconButton('dsh-files-find-expand', 'chevron', t('editor.find.toggleReplace'))
    this.expandButton.setAttribute('aria-expanded', 'false')
    this.expandButton.addEventListener('click', () => {
      this.setReplaceOpen(this.replaceRow.hasAttribute('hidden'))
    })

    this.countLabel = element('span', 'dsh-files-find-count')
    this.countLabel.setAttribute('aria-live', 'polite')

    const findRow = element('div', 'dsh-files-find-row')
    findRow.append(
      this.expandButton,
      this.searchField,
      this.caseButton,
      this.wordButton,
      this.regexpButton,
      this.countLabel,
      this.selectAllButton,
      this.previousButton,
      this.nextButton,
      closeButton,
    )

    const replaceSpacer = element('span', 'dsh-files-find-spacer')
    replaceSpacer.setAttribute('aria-hidden', 'true')

    this.replaceButton = element('button', 'dsh-files-find-action')
    this.replaceButton.type = 'button'
    this.replaceButton.name = 'replace'
    this.replaceButton.textContent = t('editor.find.replace')
    this.replaceButton.addEventListener('click', () => {
      replaceNext(this.view)
    })
    keepFocusOnClick(this.replaceButton)

    this.replaceAllButton = element('button', 'dsh-files-find-action')
    this.replaceAllButton.type = 'button'
    this.replaceAllButton.name = 'replaceAll'
    this.replaceAllButton.textContent = t('editor.find.replaceAll')
    this.replaceAllButton.addEventListener('click', () => {
      replaceAll(this.view)
    })
    keepFocusOnClick(this.replaceAllButton)

    this.replaceRow = element('div', 'dsh-files-find-row dsh-files-find-replace')
    this.replaceRow.hidden = true
    this.replaceRow.append(replaceSpacer, this.replaceField, this.replaceButton, this.replaceAllButton)

    this.dom = element('div', 'dsh-files-find')
    this.dom.setAttribute('role', 'search')
    this.dom.setAttribute('aria-label', t('editor.find.label'))
    this.dom.addEventListener('keydown', (event) => {
      this.keydown(event)
    })
    this.dom.append(findRow, this.replaceRow)

    this.dom.dataset.replace = 'false'
    this.dom.dataset.state = 'idle'
    this.syncReadOnly()
    this.setToggle(this.caseButton, this.query.caseSensitive)
    this.setToggle(this.wordButton, this.query.wholeWord)
    this.setToggle(this.regexpButton, this.query.regexp)
  }

  /** 面板固定在顶部（容器由 CodeMirror 按这个值选 `cm-panels-top`）。 */
  get top(): boolean {
    return true
  }

  /** 面板插进 DOM 后：给容器加浮动样式用的类，聚焦并全选查找框，算一次计数。 */
  mount(): void {
    this.dom.parentElement?.classList.add('dsh-files-find-host')
    this.searchField.focus()
    this.searchField.select()
    this.scheduleSummary(0)
  }

  /**
   * 跟随编辑器更新：外部改查询（例如再次 `Mod-F` 带上选区）时同步输入框，
   * 文档 / 选区变化时重算计数。
   *
   * @param update - 本次视图更新。
   */
  update(update: ViewUpdate): void {
    for (const transaction of update.transactions) {
      for (const effect of transaction.effects) {
        if (effect.is(setSearchQuery) && !effect.value.eq(this.query)) this.setQuery(effect.value)
      }
    }
    if (update.docChanged || update.selectionSet) this.scheduleSummary()
    this.syncReadOnly()
  }

  /** 面板移除：清掉计时器与容器类。 */
  destroy(): void {
    if (this.summaryTimer !== undefined) clearTimeout(this.summaryTimer)
    this.summaryTimer = undefined
    this.dom.parentElement?.classList.remove('dsh-files-find-host')
  }

  /**
   * 造一个开关按钮（`aria-pressed` 表达选中态）。
   *
   * @param text - 按钮上的短标签。
   * @param label - 完整可读名字（tooltip + aria-label）。
   * @param pressed - 初始状态。
   * @returns 按钮。
   */
  private createToggle(text: string, label: string, pressed: boolean): HTMLButtonElement {
    const button = element('button', 'dsh-files-find-toggle')
    button.type = 'button'
    button.textContent = text
    button.setAttribute('aria-label', label)
    button.title = label
    button.setAttribute('aria-pressed', String(pressed))
    button.addEventListener('click', () => {
      this.setToggle(button, button.getAttribute('aria-pressed') !== 'true')
      this.commit()
    })
    keepFocusOnClick(button)
    return button
  }

  /**
   * 设置开关状态。
   *
   * @param button - 开关按钮。
   * @param pressed - 是否选中。
   */
  private setToggle(button: HTMLButtonElement, pressed: boolean): void {
    button.setAttribute('aria-pressed', String(pressed))
  }

  /**
   * 询问一个开关是否打开。
   *
   * @param button - 开关按钮。
   * @returns 是否选中。
   */
  private isPressed(button: HTMLButtonElement): boolean {
    return button.getAttribute('aria-pressed') === 'true'
  }

  /**
   * 展开 / 收起替换行。
   *
   * @param open - true 展开。
   */
  private setReplaceOpen(open: boolean): void {
    this.replaceRow.hidden = !open
    this.dom.dataset.replace = String(open)
    this.expandButton.setAttribute('aria-expanded', String(open))
    if (open) this.replaceField.focus()
  }

  /** 只读时没有替换可做：收起替换行并隐藏展开按钮。 */
  private syncReadOnly(): void {
    const readOnly = this.view.state.readOnly
    this.expandButton.hidden = readOnly
    if (readOnly && !this.replaceRow.hidden) this.setReplaceOpen(false)
  }

  /** 把三个开关和两个输入框的当前值收成一条查询，变了才 dispatch。 */
  private commit(): void {
    const next = new SearchQuery({
      search: this.searchField.value,
      replace: this.replaceField.value,
      caseSensitive: this.isPressed(this.caseButton),
      wholeWord: this.isPressed(this.wordButton),
      regexp: this.isPressed(this.regexpButton),
    })
    if (!next.eq(this.query)) {
      this.query = next
      this.view.dispatch({ effects: setSearchQuery.of(next) })
    }
    this.scheduleSummary()
  }

  /**
   * 响应外部传入的查询（不覆盖正在输入的文字：值相同就不写回）。
   *
   * @param query - 新查询。
   */
  private setQuery(query: SearchQuery): void {
    this.query = query
    if (this.searchField.value !== query.search) this.searchField.value = query.search
    if (this.replaceField.value !== query.replace) this.replaceField.value = query.replace
    this.setToggle(this.caseButton, query.caseSensitive)
    this.setToggle(this.wordButton, query.wholeWord)
    this.setToggle(this.regexpButton, query.regexp)
    this.scheduleSummary()
  }

  /**
   * 防抖后重算计数。
   *
   * @param delay - 延迟毫秒；省略用默认值。
   */
  private scheduleSummary(delay: number = SUMMARY_DEBOUNCE_MS): void {
    if (this.summaryTimer !== undefined) clearTimeout(this.summaryTimer)
    this.summaryTimer = setTimeout(() => {
      this.summaryTimer = undefined
      this.updateSummary()
    }, delay)
  }

  /** 刷新计数文字、错误态与按钮可用性。 */
  private updateSummary(): void {
    const query = this.query
    const empty = query.search.length === 0
    const invalid = !empty && !query.valid
    const summary = empty || invalid ? undefined : matchSummary(this.view.state, query)

    this.dom.dataset.state = invalid ? 'error' : empty ? 'idle' : summary !== undefined && summary.total > 0 ? 'ok' : 'empty'
    this.searchField.setAttribute('aria-invalid', String(invalid))

    if (invalid) {
      this.countLabel.textContent = t('editor.find.invalidRegexp')
      this.countLabel.removeAttribute('aria-label')
    } else if (empty) {
      this.countLabel.textContent = ''
      this.countLabel.removeAttribute('aria-label')
    } else if (summary === undefined || summary.total === 0) {
      this.countLabel.textContent = t('editor.find.noResults')
      this.countLabel.removeAttribute('aria-label')
    } else if (summary.index >= 0) {
      const current = summary.index + 1
      this.countLabel.textContent = summary.truncated
        ? `${String(current)}/${String(summary.total)}+`
        : `${String(current)}/${String(summary.total)}`
      this.countLabel.setAttribute('aria-label', t('editor.find.position', { index: current, total: summary.total }))
    } else {
      this.countLabel.textContent = summary.truncated ? `${String(summary.total)}+` : String(summary.total)
      this.countLabel.setAttribute('aria-label', t('editor.find.matches', { total: summary.total }))
    }

    const usable = !empty && !invalid && summary !== undefined && summary.total > 0
    this.previousButton.disabled = !usable
    this.nextButton.disabled = !usable
    this.selectAllButton.disabled = !usable
    this.replaceButton.disabled = !usable || this.view.state.readOnly
    this.replaceAllButton.disabled = !usable || this.view.state.readOnly
  }

  /**
   * 面板内的键盘：先让 CodeMirror 的作用域绑定处理（`Esc` / `Mod-F` / `F3`），
   * 再处理输入框里的 `Enter`。
   *
   * @param event - 键盘事件。
   */
  private keydown(event: KeyboardEvent): void {
    if (runScopeHandlers(this.view, event, 'search-panel')) {
      event.preventDefault()
      return
    }
    if (event.key !== 'Enter') return
    if (event.target === this.searchField) {
      event.preventDefault()
      if (event.shiftKey) findPrevious(this.view)
      else findNext(this.view)
    } else if (event.target === this.replaceField) {
      event.preventDefault()
      replaceNext(this.view)
    }
  }
}

/**
 * 编辑器里的查找扩展：搜索引擎照旧，面板换成 {@link FilesFindPanel}。
 *
 * `top: true` 是给默认面板的配置；自定义面板用自己的 `top` getter 决定位置，
 * 两处都写是为了让读代码的人一眼看出「面板在上面」。
 *
 * @returns CodeMirror 扩展。
 */
export function findPanelExtension(): Extension {
  return search({
    top: true,
    createPanel: (view) => new FilesFindPanel(view),
  })
}

/**
 * 给 CodeMirror 内置命令用的短语表（替换数目 / 跳到行 / 屏幕阅读器播报）。
 *
 * ⚠️ 键名是 CodeMirror 写死的英文原文，**不能翻译**；值才是界面语言。
 *
 * @returns phrase 表。
 */
export function findPhrases(): Record<string, string> {
  return {
    'Go to line': t('editor.find.phrase.gotoLine'),
    go: t('editor.find.phrase.go'),
    'replaced $ matches': t('editor.find.phrase.replacedMatches'),
    'replaced match on line $': t('editor.find.phrase.replacedMatchOnLine'),
    'current match': t('editor.find.phrase.currentMatch'),
    'on line': t('editor.find.phrase.onLine'),
  }
}

/**
 * 短语表的稳定签名：语言切换后组件会重渲染，用它判断要不要重配 phrase facet。
 *
 * @returns 以 `\u0000` 连接的短语值。
 */
export function findPhrasesSignature(): string {
  return Object.values(findPhrases()).join('\u0000')
}

/**
 * 把短语表包成 CodeMirror 的 facet 扩展。
 *
 * @returns 可放进 Compartment 的扩展。
 */
export function findPhrasesExtension(): Extension {
  return EditorState.phrases.of(findPhrases())
}
