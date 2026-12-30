/**
 * 调用层次 / 类型层次面板：DTO 归一、真实请求链路与树交互（纯 Node + 最小 DOM 替身）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const clientBase = (() => {
  const raw = process.env.DSH_IDE_FILES_CLIENT_LIB
  if (raw === undefined || raw === '') return new URL('../.scratch/client/', import.meta.url).href
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  return new URL(raw.endsWith('/') ? raw : `${raw}/`, `file://${process.cwd()}/`).href
})()

const hierarchy = await import(`${clientBase}client/editor/v2-hierarchy.js`)

const RANGE = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } })
const ITEM = (name, extra = {}) => ({
  name,
  kind: 'method',
  uri: 'src/a.ts',
  range: RANGE(0, 0, 0, 4),
  selectionRange: RANGE(0, 0, 0, 4),
  ...extra,
})

function installDom() {
  const previousDocument = globalThis.document
  const previousWindow = globalThis.window
  const created = []
  const createElement = (tag) => {
    const listeners = new Map()
    const element = {
      tagName: String(tag).toUpperCase(),
      style: {},
      dataset: {},
      attributes: {},
      children: [],
      textContent: '',
      title: '',
      className: '',
      type: '',
      disabled: false,
      removed: false,
      setAttribute(name, value) {
        element.attributes[name] = String(value)
      },
      getAttribute(name) {
        return element.attributes[name] ?? null
      },
      addEventListener(name, handler) {
        const list = listeners.get(name) ?? []
        list.push(handler)
        listeners.set(name, list)
      },
      removeEventListener() {},
      append(...nodes) {
        element.children.push(...nodes)
      },
      replaceChildren(...nodes) {
        element.children = []
        element.children.push(...nodes)
      },
      remove() {
        element.removed = true
      },
      contains(target) {
        return target === element || element.children.some((child) => child.contains?.(target))
      },
      focus() {},
      click() {
        for (const handler of listeners.get('click') ?? []) {
          handler({ target: element, preventDefault() {}, stopPropagation() {} })
        }
      },
    }
    created.push(element)
    return element
  }
  globalThis.document = { createElement }
  globalThis.window = { setTimeout: (fn, ms) => setTimeout(fn, ms) }
  return {
    created,
    restore() {
      globalThis.document = previousDocument
      globalThis.window = previousWindow
    },
  }
}

function flatten(node, out = []) {
  out.push(node)
  for (const child of node.children ?? []) flatten(child, out)
  return out
}

function findByAttribute(panel, name, value) {
  return flatten(panel).find((node) => node.getAttribute?.(name) === value)
}

function findByText(panel, text) {
  return flatten(panel).find((node) => node.textContent === text)
}

function fakeView() {
  return {
    dom: {
      isConnected: true,
      children: [],
      append(node) {
        this.children.push(node)
      },
      addEventListener() {},
      removeEventListener() {},
    },
    focus() {},
  }
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

test('层级 DTO 归一：保留 data / detail / selectionRange，坏条目丢弃整个响应', () => {
  const item = hierarchy.normalizeHierarchyItem(
    ITEM('run', { detail: 'Demo', data: { id: 42 }, selectionRange: RANGE(1, 2, 1, 5) }),
  )
  assert.deepEqual(item, ITEM('run', { detail: 'Demo', data: { id: 42 }, selectionRange: RANGE(1, 2, 1, 5) }))
  assert.equal(hierarchy.normalizeHierarchyItem({ name: 'nope', uri: 'a', range: RANGE(0, 0, 0, 1) }) !== undefined, true)
  assert.equal(hierarchy.normalizeHierarchyItem({ name: 'nope', uri: 'a' }), undefined)

  const incoming = hierarchy.hierarchyEntriesOf('incoming', [
    { from: ITEM('caller', { data: { id: 7 } }), fromRanges: [RANGE(2, 1, 2, 3), { bad: true }] },
  ])
  assert.ok(incoming !== undefined)
  assert.equal(incoming[0].item.name, 'caller')
  assert.deepEqual(incoming[0].item.data, { id: 7 })
  assert.deepEqual(incoming[0].ranges, [RANGE(2, 1, 2, 3)])
  assert.equal(hierarchy.hierarchyEntriesOf('incoming', [{ from: { name: 'broken' } }]), undefined)

  const subtypes = hierarchy.hierarchyEntriesOf('subtypes', [ITEM('Child')])
  assert.ok(subtypes !== undefined)
  assert.deepEqual(
    subtypes.map((entry) => [entry.item.name, entry.ranges.length]),
    [['Child', 0]],
  )
})

test('层级面板：prepare → incoming/outgoing 切换 → 展开子节点 → 点击导航与关闭', async () => {
  const dom = installDom()
  const calls = []
  const navigations = []
  const rootItem = ITEM('twice', { data: { root: true } })
  const caller = ITEM('callTwice', { data: { caller: true }, selectionRange: RANGE(5, 0, 5, 9) })
  const callee = ITEM('helper', { data: { callee: true } })
  const bridge = {
    async requestFeature(input) {
      calls.push(input)
      switch (input.feature) {
        case 'callHierarchyPrepare':
          return { ok: true, feature: input.feature, value: [rootItem] }
        case 'callHierarchyIncomingCalls':
          if (input.request.item.name === 'callTwice') {
            return { ok: true, feature: input.feature, value: [] }
          }
          return {
            ok: true,
            feature: input.feature,
            value: [{ from: caller, fromRanges: [RANGE(6, 5, 6, 14)] }],
          }
        case 'callHierarchyOutgoingCalls':
          return {
            ok: true,
            feature: input.feature,
            value: [{ to: callee, fromRanges: [RANGE(1, 8, 1, 14)] }],
          }
        default:
          return { ok: false, feature: input.feature, failure: { code: 'unsupported', message: 'unsupported' } }
      }
    },
  }
  const view = fakeView()
  try {
    await hierarchy.openV2HierarchyPanel(view, {
      bridge,
      root: '/w',
      fileName: 'src/a.ts',
      languageId: 'typescript',
      uri: 'src/a.ts',
      sessionId: 's1',
      mode: 'call',
      position: { line: 1, character: 8 },
      document: { uri: 'src/a.ts', text: 'function twice() {}\n' },
      navigate: (sessionId, path, line) => navigations.push([sessionId, path, line]),
    })

    const panel = dom.created.find((node) => node.getAttribute('data-v2-hierarchy') === 'call')
    assert.ok(panel, 'panel should be created')
    assert.equal(calls[0].feature, 'callHierarchyPrepare')
    assert.deepEqual(calls[0].request.position, { line: 1, character: 8 })
    assert.deepEqual(calls[0].document, { uri: 'src/a.ts', text: 'function twice() {}\n' })
    assert.equal(calls[1].feature, 'callHierarchyIncomingCalls')
    assert.deepEqual(calls[1].request.item, rootItem, 'prepare item (including data) must round-trip')
    assert.equal(
      'document' in calls[1],
      false,
      'expand requests ({item}) must not carry document overlay; host accepts document only with a document uri',
    )
    assert.ok(findByText(panel, 'callTwice'), 'incoming item should render')
    assert.ok(findByAttribute(panel, 'data-hierarchy-jump', 'src/a.ts'))

    // 点击调用方跳转到它的 selectionRange 行（0-based → 1-based）。
    findByAttribute(panel, 'data-hierarchy-jump', 'src/a.ts').click()
    assert.deepEqual(navigations, [['s1', 'src/a.ts', 6]])

    // 切换 outgoing：重新向 root 取 outgoing，渲染 helper。
    findByAttribute(panel, 'data-hierarchy-direction', 'outgoing').click()
    await tick()
    assert.equal(calls.at(-1).feature, 'callHierarchyOutgoingCalls')
    assert.ok(findByText(panel, 'helper'))
    assert.equal(findByText(panel, 'callTwice'), undefined)

    // 展开 helper：即使没有 outgoing，也会真实请求并展示空态。
    const helperRow = findByAttribute(panel, 'data-hierarchy-jump', 'src/a.ts')
    const toggle = flatten(helperRow.parent ?? helperRow).find((node) => node.getAttribute?.('aria-expanded') === 'false') ??
      flatten(panel).find((node) => node.tagName === 'BUTTON' && node.textContent === '▸')
    assert.ok(toggle)
    toggle.click()
    await tick()
    assert.equal(calls.at(-1).feature, 'callHierarchyOutgoingCalls')
    assert.equal(calls.at(-1).request.item.name, 'helper')

    findByAttribute(panel, 'data-hierarchy-close', '').click()
    assert.equal(panel.removed, true)
  } finally {
    dom.restore()
  }
})

test('层级面板：prepare 为空 / 服务失败不弹空面板（可读提示）', async () => {
  const dom = installDom()
  const view = {
    dom: {
      isConnected: true,
      querySelector: () => null,
      append(node) {
        this.children.push(node)
      },
      children: [],
    },
  }
  try {
    await hierarchy.openV2HierarchyPanel(view, {
      bridge: { requestFeature: async () => ({ ok: true, feature: 'callHierarchyPrepare', value: [] }) },
      root: '/w',
      fileName: 'a.ts',
      languageId: 'typescript',
      uri: 'a.ts',
      sessionId: 's1',
      mode: 'call',
      position: { line: 0, character: 0 },
    })
    const notice = dom.created.find((node) => node.className === 'dsh-files-editor-notice')
    assert.ok(notice)
    assert.match(notice.textContent, /光标处没有可用的层次符号/u)

    const panel = dom.created.find((node) => node.getAttribute?.('data-v2-hierarchy') != null)
    assert.equal(panel, undefined)

    await hierarchy.openV2HierarchyPanel(view, {
      bridge: {
        requestFeature: async () => ({
          ok: false,
          feature: 'callHierarchyPrepare',
          failure: { code: 'unsupported', message: 'no hierarchy provider' },
        }),
      },
      root: '/w',
      fileName: 'a.ts',
      languageId: 'typescript',
      uri: 'a.ts',
      sessionId: 's1',
      mode: 'call',
      position: { line: 0, character: 0 },
    })
    const failureNotice = dom.created.filter((node) => node.className === 'dsh-files-editor-notice').at(-1)
    assert.match(failureNotice.textContent, /层次请求失败|no hierarchy provider/u)
  } finally {
    dom.restore()
  }
})
