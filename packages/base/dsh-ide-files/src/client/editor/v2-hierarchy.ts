/**
 * 编辑器内「调用层次 / 类型层次」面板。
 *
 * 纯 UI 编排：准备（prepare）与展开都走 v2 Feature，不认具体语言，也不直接
 * 启动进程。语言服务不提供层级能力时显示可读提示；服务端 / 原生 provider 返回
 * 的 item 原样回传用于后续展开（data、kind、range 都不能丢）。
 */
import type { EditorView } from '@codemirror/view'
import { t } from '../locale/index.js'
import { openAt } from '../view/nav.js'
import { editorBuffersOf } from './editor-buffers.js'
import { showEditorNotice } from './notice.js'
import { resolveV2EditorContext } from './v2-context.js'
import {
  requestLanguageFeature,
  type LanguageFeatureBridge,
  type V2FeatureDocument,
  type V2Position,
  type V2Range,
} from './v2-features.js'
import { selectionRangeOf } from './v2-refactor.js'

/** 层级种类：调用图 / 类型继承图。 */
export type HierarchyMode = 'call' | 'type'

/** 当前树方向。 */
export type HierarchyDirection = 'incoming' | 'outgoing' | 'supertypes' | 'subtypes'

/** 与 shared CallHierarchyItem / TypeHierarchyItem 同形的结构类型。 */
export interface HierarchyItem {
  readonly name: string
  readonly kind: string
  readonly detail?: string
  readonly uri: string
  readonly range: V2Range
  readonly selectionRange: V2Range
  readonly data?: unknown
}

/** 一条子项：call 带引用位置，type 为空。 */
export interface HierarchyEntry {
  readonly item: HierarchyItem
  readonly ranges: readonly V2Range[]
}

export interface HierarchyRequestContext {
  readonly bridge: LanguageFeatureBridge
  readonly root: string
  readonly fileName: string
  readonly languageId: string
  readonly uri: string
  readonly sessionId: string
  readonly timeoutMs?: number | undefined
  readonly document?: V2FeatureDocument | undefined
}

export interface HierarchyPanelOptions extends HierarchyRequestContext {
  readonly mode: HierarchyMode
  readonly position: V2Position
  /** 导航实现（测试可注入；默认打开文件并定位到选中符号的位置）。 */
  readonly navigate?: ((sessionId: string, path: string, line: number) => void) | undefined
}

export interface HierarchyAtOptions {
  readonly sessionId: string
  readonly path: string
  readonly fileName?: string
  readonly timeoutMs?: number
}

export type HierarchyResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }

function recordOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined
}

function isPosition(value: unknown): value is V2Position {
  const record = recordOf(value)
  return (
    record !== undefined &&
    typeof record.character === 'number' &&
    Number.isInteger(record.character) &&
    record.character >= 0 &&
    typeof record.line === 'number' &&
    Number.isInteger(record.line) &&
    record.line >= 0
  )
}

function isRange(value: unknown): value is V2Range {
  const record = recordOf(value)
  return record !== undefined && isPosition(record.start) && isPosition(record.end)
}

/** 归一一条层级 item；缺 name/uri/range 的坏条目返回 undefined。 */
export function normalizeHierarchyItem(value: unknown): HierarchyItem | undefined {
  const record = recordOf(value)
  if (record === undefined) return undefined
  if (typeof record.name !== 'string' || record.name === '') return undefined
  if (typeof record.uri !== 'string' || record.uri === '') return undefined
  if (!isRange(record.range)) return undefined
  const selectionRange = isRange(record.selectionRange) ? record.selectionRange : record.range
  const kind = typeof record.kind === 'string' && record.kind !== '' ? record.kind : 'unknown'
  return {
    name: record.name,
    kind,
    uri: record.uri,
    range: record.range,
    selectionRange,
    ...(typeof record.detail === 'string' && record.detail !== '' ? { detail: record.detail } : {}),
    ...('data' in record && record.data !== undefined ? { data: record.data } : {}),
  }
}

function rangesOf(value: unknown): V2Range[] {
  return Array.isArray(value) ? value.filter(isRange) : []
}

/** 方向 → 请求 feature。 */
export function featureOfDirection(direction: HierarchyDirection): string {
  switch (direction) {
    case 'incoming':
      return 'callHierarchyIncomingCalls'
    case 'outgoing':
      return 'callHierarchyOutgoingCalls'
    case 'supertypes':
      return 'typeHierarchySupertypes'
    case 'subtypes':
      return 'typeHierarchySubtypes'
  }
}

/** 把展开响应归一为条目；坏响应返回 undefined。 */
export function hierarchyEntriesOf(direction: HierarchyDirection, value: unknown): HierarchyEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const entries: HierarchyEntry[] = []
  for (const raw of value) {
    const record = recordOf(raw)
    if (record === undefined) return undefined
    if (direction === 'incoming' || direction === 'outgoing') {
      const key = direction === 'incoming' ? 'from' : 'to'
      const item = normalizeHierarchyItem(record[key])
      if (item === undefined) return undefined
      entries.push({ item, ranges: rangesOf(record.fromRanges) })
    } else {
      const item = normalizeHierarchyItem(raw)
      if (item === undefined) return undefined
      entries.push({ item, ranges: [] })
    }
  }
  return entries
}

/** 两个方向的本地化标签。 */
export function directionsOf(mode: HierarchyMode): readonly { readonly id: HierarchyDirection; readonly label: string }[] {
  return mode === 'call'
    ? [
        { id: 'incoming', label: t('hierarchy.incoming') },
        { id: 'outgoing', label: t('hierarchy.outgoing') },
      ]
    : [
        { id: 'supertypes', label: t('hierarchy.supertypes') },
        { id: 'subtypes', label: t('hierarchy.subtypes') },
      ]
}

function failureMessageOf(result: Awaited<ReturnType<typeof requestLanguageFeature>>, feature: string): string {
  if (result === undefined) return `Hierarchy request "${feature}" did not respond (language service unavailable or timed out)`
  if (result.ok) return ''
  return result.failure.message || `Hierarchy request "${feature}" failed`
}

/** 准备层级条目：成功返回至少空数组（调用方区分空结果）。 */
export async function prepareHierarchy(
  context: HierarchyRequestContext,
  mode: HierarchyMode,
  position: V2Position,
): Promise<HierarchyResult<readonly HierarchyItem[]>> {
  const feature = mode === 'call' ? 'callHierarchyPrepare' : 'typeHierarchyPrepare'
  const result = await requestLanguageFeature(context.bridge, {
    root: context.root,
    sessionId: context.sessionId,
    feature,
    languageId: context.languageId,
    request: { uri: context.uri, position },
    ...(context.document === undefined ? {} : { document: context.document }),
    ...(context.timeoutMs === undefined ? {} : { timeoutMs: context.timeoutMs }),
  })
  if (result === undefined || !result.ok) return { ok: false, message: failureMessageOf(result, feature) }
  if (!Array.isArray(result.value)) return { ok: false, message: `Hierarchy request "${feature}" returned an invalid response` }
  const items: HierarchyItem[] = []
  for (const raw of result.value) {
    const item = normalizeHierarchyItem(raw)
    if (item === undefined) return { ok: false, message: `Hierarchy request "${feature}" returned an invalid item` }
    items.push(item)
  }
  return { ok: true, value: items }
}

/** 展开某个条目的子项。 */
export async function loadHierarchyChildren(
  context: HierarchyRequestContext,
  direction: HierarchyDirection,
  item: HierarchyItem,
): Promise<HierarchyResult<readonly HierarchyEntry[]>> {
  const feature = featureOfDirection(direction)
  const result = await requestLanguageFeature(context.bridge, {
    root: context.root,
    sessionId: context.sessionId,
    feature,
    languageId: context.languageId,
    request: { item },
    ...(context.timeoutMs === undefined ? {} : { timeoutMs: context.timeoutMs }),
  })
  if (result === undefined || !result.ok) return { ok: false, message: failureMessageOf(result, feature) }
  const entries = hierarchyEntriesOf(direction, result.value)
  if (entries === undefined) {
    return { ok: false, message: `Hierarchy request "${feature}" returned an invalid response` }
  }
  return { ok: true, value: entries }
}

interface TreeNode {
  readonly item: HierarchyItem
  readonly ranges: readonly V2Range[]
  readonly depth: number
  expanded: boolean
  loading: boolean
  loaded: boolean
  error: string | undefined
  children: TreeNode[]
}

function treeNodeOf(entry: HierarchyEntry, depth: number): TreeNode {
  return {
    item: entry.item,
    ranges: entry.ranges,
    depth,
    expanded: false,
    loading: false,
    loaded: false,
    error: undefined,
    children: [],
  }
}

function shortLabel(item: HierarchyItem): string {
  const line = item.selectionRange.start.line + 1
  const slash = item.uri.lastIndexOf('/')
  return `${slash === -1 ? item.uri : item.uri.slice(slash + 1)}:${String(line)}`
}

function viewAlive(view: EditorView): boolean {
  const dom = (view as unknown as { readonly dom?: { readonly isConnected?: boolean } }).dom
  return dom === undefined || dom.isConnected !== false
}

/**
 * 打开层级面板（已解析上下文与位置）。失败（无 provider / 超时 / 空结果）用编辑器
 * 内的短暂提示告知，不弹空面板。
 */
export async function openV2HierarchyPanel(view: EditorView, options: HierarchyPanelOptions): Promise<void> {
  const notify = (message: string): void => {
    if (!viewAlive(view)) return
    try {
      showEditorNotice(view, message)
    } catch {
      // 非浏览器环境没有提示容器。
    }
  }
  const prepared = await prepareHierarchy(options, options.mode, options.position)
  if (!viewAlive(view)) return
  if (!prepared.ok) {
    notify(t('hierarchy.error', { reason: prepared.message }))
    return
  }
  if (prepared.value.length === 0) {
    notify(t('hierarchy.none'))
    return
  }
  const doc = (view as unknown as { readonly dom?: { readonly ownerDocument?: Document } }).dom?.ownerDocument ?? globalThis.document
  if (doc === undefined) return
  const panel = doc.createElement('div')
  panel.className = 'dsh-files-v2-hierarchy-panel'
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', options.mode === 'call' ? t('hierarchy.title.call') : t('hierarchy.title.type'))
  panel.setAttribute('data-v2-hierarchy', options.mode)
  Object.assign(panel.style, {
    position: 'absolute',
    top: '6px',
    right: '12px',
    width: '360px',
    maxWidth: 'calc(100% - 24px)',
    maxHeight: '62%',
    overflow: 'auto',
    padding: '8px',
    borderRadius: '8px',
    border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35))',
    background: 'var(--dsw-alias-bg-layer-2, #ffffff)',
    color: 'var(--dsw-alias-label-primary, #1f2328)',
    boxShadow: '0 8px 24px rgba(0,0,0,0.18)',
    fontSize: '12px',
    zIndex: '42',
  } satisfies Partial<CSSStyleDeclaration>)

  const roots = [...prepared.value]
  let rootIndex = 0
  let direction: HierarchyDirection = directionsOf(options.mode)[0]!.id
  let generation = 0
  let closed = false
  const navigate = options.navigate ?? openAt

  const close = (): void => {
    if (closed) return
    closed = true
    generation += 1
    view.dom.removeEventListener('mousedown', onOutside, true)
    panel.remove()
    if (viewAlive(view)) view.focus()
  }
  const onOutside = (event: MouseEvent): void => {
    if (event.target instanceof Node && panel.contains(event.target as Node)) return
    close()
  }

  const styleButton = (button: HTMLButtonElement, primary = false): void => {
    Object.assign(button.style, {
      border: 'none',
      borderRadius: '4px',
      padding: '4px 7px',
      background: primary ? 'var(--dsw-alias-bg-layer-3, rgba(127,127,127,0.14))' : 'transparent',
      color: 'inherit',
      font: 'inherit',
      textAlign: 'left',
      cursor: 'pointer',
    })
  }
  const smallText = (text: string, color = 'var(--dsw-alias-label-tertiary, #888)'): HTMLDivElement => {
    const node = doc.createElement('div')
    node.textContent = text
    Object.assign(node.style, { fontSize: '11px', color, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' })
    return node
  }

  const header = doc.createElement('div')
  Object.assign(header.style, { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '6px', fontWeight: '600' })
  const heading = doc.createElement('span')
  heading.textContent = options.mode === 'call' ? t('hierarchy.title.call') : t('hierarchy.title.type')
  heading.style.flex = '1'
  const closeButton = doc.createElement('button')
  closeButton.type = 'button'
  closeButton.textContent = '×'
  closeButton.setAttribute('aria-label', t('hierarchy.close'))
  closeButton.title = t('hierarchy.close')
  closeButton.setAttribute('data-hierarchy-close', '')
  styleButton(closeButton)
  closeButton.addEventListener('click', close)
  header.append(heading, closeButton)

  const rootsBar = doc.createElement('div')
  Object.assign(rootsBar.style, { display: 'flex', flexWrap: 'wrap', gap: '4px', marginBottom: '6px' })

  const tabs = doc.createElement('div')
  Object.assign(tabs.style, { display: 'flex', gap: '4px', marginBottom: '6px' })
  const body = doc.createElement('div')
  body.setAttribute('role', 'tree')

  panel.append(header, rootsBar, tabs, body)

  const context = options
  const loadNode = async (node: TreeNode): Promise<void> => {
    if (node.loading) return
    node.expanded = true
    node.loading = true
    node.error = undefined
    render()
    const currentGeneration = generation
    const result = await loadHierarchyChildren(context, direction, node.item)
    if (closed || currentGeneration !== generation) return
    node.loading = false
    node.loaded = true
    if (!result.ok) {
      node.error = result.message
    } else {
      node.children = result.value.map((entry) => treeNodeOf(entry, node.depth + 1))
    }
    render()
  }

  let rootsChildren: TreeNode[] = []
  let rootLoading = false
  let rootError: string | undefined
  const loadRoot = async (): Promise<void> => {
    const root = roots[rootIndex]
    if (root === undefined) return
    generation += 1
    const currentGeneration = generation
    rootsChildren = []
    rootLoading = true
    rootError = undefined
    render()
    const result = await loadHierarchyChildren(context, direction, root)
    if (closed || currentGeneration !== generation) return
    rootLoading = false
    if (!result.ok) {
      rootError = result.message
    } else {
      rootsChildren = result.value.map((entry) => treeNodeOf(entry, 1))
    }
    render()
  }

  const renderNodes = (container: HTMLElement, nodes: readonly TreeNode[]): void => {
    for (const node of nodes) {
      const row = doc.createElement('div')
      Object.assign(row.style, {
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
        paddingLeft: `${String(node.depth * 12)}px`,
        minHeight: '22px',
      })
      row.setAttribute('role', 'treeitem')
      row.setAttribute('aria-expanded', node.expanded ? 'true' : 'false')
      row.setAttribute('data-hierarchy-item', node.item.uri)

      const toggle = doc.createElement('button')
      toggle.type = 'button'
      toggle.textContent = node.expanded ? '▾' : '▸'
      toggle.setAttribute('aria-label', node.expanded ? t('hierarchy.collapse') : t('hierarchy.expand'))
      toggle.setAttribute('aria-expanded', node.expanded ? 'true' : 'false')
      Object.assign(toggle.style, {
        border: 'none',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
        padding: '0 2px',
        font: 'inherit',
        width: '16px',
      })
      toggle.addEventListener('click', () => {
        if (node.loaded) {
          node.expanded = !node.expanded
          render()
        } else {
          void loadNode(node)
        }
      })

      const label = doc.createElement('button')
      label.type = 'button'
      label.textContent = node.item.detail === undefined ? node.item.name : `${node.item.name} — ${node.item.detail}`
      label.title = `${node.item.uri}:${String(node.item.selectionRange.start.line + 1)}`
      label.setAttribute('data-hierarchy-jump', node.item.uri)
      styleButton(label)
      Object.assign(label.style, {
        flex: '1',
        minWidth: '0',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      })
      label.addEventListener('click', () => {
        navigate(options.sessionId, node.item.uri, node.item.selectionRange.start.line + 1)
      })

      const meta = smallText(
        node.ranges.length > 0
          ? `${shortLabel(node.item)} · ${String(node.ranges.length)}`
          : shortLabel(node.item),
      )
      Object.assign(meta.style, { maxWidth: '120px', flex: 'none' })
      row.append(toggle, label, meta)
      container.append(row)
      if (node.expanded) {
        if (node.loading) {
          container.append(smallText(t('hierarchy.loading')))
        } else if (node.error !== undefined) {
          container.append(smallText(t('hierarchy.error', { reason: node.error }), 'var(--dsw-alias-state-error-primary, #d33)'))
        } else if (node.loaded && node.children.length === 0) {
          container.append(smallText(t('hierarchy.empty')))
        } else {
          renderNodes(container, node.children)
        }
      }
    }
  }

  function render(): void {
    if (closed) return
    const styleTab = (button: HTMLButtonElement, active: boolean): void => {
      styleButton(button, active)
      button.setAttribute('aria-pressed', active ? 'true' : 'false')
    }
    rootsBar.replaceChildren(
      ...roots.map((item, index) => {
        const button = doc.createElement('button')
        button.type = 'button'
        button.textContent = item.detail === undefined ? item.name : `${item.name} — ${item.detail}`
        button.title = `${item.uri}:${String(item.selectionRange.start.line + 1)}`
        button.setAttribute('data-hierarchy-root', String(index))
        styleTab(button, index === rootIndex)
        button.addEventListener('click', () => {
          if (index === rootIndex) return
          rootIndex = index
          void loadRoot()
        })
        return button
      }),
    )
    tabs.replaceChildren(
      ...directionsOf(options.mode).map((option) => {
        const button = doc.createElement('button')
        button.type = 'button'
        button.textContent = option.label
        button.setAttribute('data-hierarchy-direction', option.id)
        styleTab(button, option.id === direction)
        button.addEventListener('click', () => {
          if (option.id === direction) return
          direction = option.id
          void loadRoot()
        })
        return button
      }),
    )
    if (rootLoading) {
      body.replaceChildren(smallText(t('hierarchy.loading')))
    } else if (rootError !== undefined) {
      body.replaceChildren(smallText(t('hierarchy.error', { reason: rootError }), 'var(--dsw-alias-state-error-primary, #d33)'))
    } else if (rootsChildren.length === 0) {
      body.replaceChildren(smallText(t('hierarchy.empty')))
    } else {
      const list = doc.createElement('div')
      renderNodes(list, rootsChildren)
      body.replaceChildren(list)
    }
  }

  view.dom.addEventListener('mousedown', onOutside, true)
  view.dom.append(panel)
  await loadRoot()
  closeButton.focus()
}

/** 打开层级请求所需的 v2 上下文 + 光标位置；没有语言服务 / 根时给可读提示。 */
export async function openHierarchyAt(view: EditorView, options: HierarchyAtOptions & { readonly mode: HierarchyMode }): Promise<void> {
  const notify = (message: string): void => {
    if (!viewAlive(view)) return
    try {
      showEditorNotice(view, message)
    } catch {
      // 非浏览器环境。
    }
  }
  const fileName = options.fileName ?? options.path.split('/').pop() ?? options.path
  const context = await resolveV2EditorContext({
    sessionId: options.sessionId,
    path: options.path,
    fileName,
  })
  if (context === undefined) {
    notify(t('hierarchy.unavailable'))
    return
  }
  const position = selectionRangeOf(view).start
  const text = view.state.doc.toString()
  const uri = context.uri ?? options.path
  await openV2HierarchyPanel(view, {
    bridge: context.bridge,
    root: context.root,
    fileName: context.fileName,
    languageId: context.languageId,
    uri,
    sessionId: context.sessionId,
    mode: options.mode,
    position,
    document: { uri, text },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  })
}

/** 页签工具栏入口：从已挂载编辑器找到当前文件视图并打开层级面板。 */
export function openHierarchyForFile(sessionId: string, path: string, mode: HierarchyMode): boolean {
  const buffers = editorBuffersOf(sessionId, path)
  const view = buffers.find((candidate) => viewAlive(candidate)) ?? buffers[0]
  if (view === undefined) return false
  void openHierarchyAt(view, { sessionId, path, mode }).catch(() => undefined)
  return true
}
