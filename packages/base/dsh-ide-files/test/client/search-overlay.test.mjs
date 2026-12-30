// 搜索窗的**视图** —— SSR 渲染断言（页签 / 分组 / 组尾 / 空态 / 状态行 / aria）。
//
// 查询是异步的（`useEffect` 里跑），`renderToStaticMarkup` 看不到。所以壳把
// "长什么样"拆成了一个纯组件 `SearchView`：模型进、DOM 出。测试直接喂一份完整
// 模型（假数据源的结果），断言用户真正看到的东西。
//
// 另外单独冒烟一次真壳：关闭时 `null`，打开且没有会话时给中性说明
// （设计文档 §3.7：缺什么都说清楚，不静默）。
//
// ⚠️ 打开状态渲染的是 `SearchOverlayOpen` 而不是入口 `SearchOverlay`：入口
//    `createPortal` 到 `document.body`（层级要被拿到根上下文里比，否则被底部工作台
//    盖住），而 `react-dom/server` 不能渲染 portal。关闭状态仍走入口 —— 它连 portal
//    都不进，那条断言顺带证明"关着的窗口不碰 document"。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { register } from 'node:module'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { installDom } from './dom.mjs'

installDom()

/*
 * 平台 `dsh-client-ui-primitives` 在浏览器里是**种子模块**；本机 `node_modules`
 * 里那份只有产物、不带自己的传递依赖（clsx / simple-icons），裸 Node 里 import
 * 会直接 ERR_MODULE_NOT_FOUND —— 而 SSR 测试只需要它的导出名存在（和
 * `problems.test.mjs` 同一套桩）。这里只桩 `FileTypeIcon`，其余解析照旧。
 */
register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function resolve(specifier, context, nextResolve) {\n' +
        "  if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {\n" +
        "    return { url: 'data:text/javascript,' + encodeURIComponent('export const FileTypeIcon = () => null; export const IconSearchOutlineRegular = () => null'), shortCircuit: true }\n" +
        '  }\n' +
        '  return nextResolve(specifier, context)\n' +
        '}\n',
    ),
)

const { SearchView, SearchOverlay, SearchOverlayOpen } = await import('../../.scratch/client/client/search/overlay.js')
const store = await import('../../.scratch/client/client/search/store.js')
const registry = await import('../../.scratch/client/client/search/registry.js')
const keyboard = await import('../../.scratch/client/client/search/keyboard.js')
const { installLocale, zh: zhDictionary, t } = await import('../../.scratch/client/client/locale/index.js')

/*
 * 装一个**最小的 locale 服务**（和 `quick-open-symbols.test.mjs` 同一套）：
 * 不装的话 `t()` 退回 zh 原文案但不做 `{param}` 插值 —— 状态行里的 `{count}`
 * 不会被替换，断言只能对着模板串看。
 */
installLocale({
  bind: () => (key, params = {}) =>
    String(zhDictionary[key] ?? key).replace(/\{(\w+)\}/gu, (match, name) =>
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
    ),
})

/**
 * 一条假结果。
 *
 * @param id - 稳定 id。
 * @param title - 主标题。
 * @param overrides - 覆盖字段。
 * @returns SearchHit。
 */
function hit(id, title, overrides = {}) {
  return {
    id,
    kind: 'file',
    title,
    score: 80,
    ranges: [],
    target: { type: 'file', path: title },
    origin: 'local',
    ...overrides,
  }
}

/**
 * 一组假结果。
 *
 * @param id - 组 id。
 * @param title - 组头。
 * @param rows - 行。
 * @param more - 组尾（tab / 总数）。
 * @returns SearchGroupView。
 */
function group(id, title, rows, more) {
  return { id, title, rows: rows.map((row) => ({ id: row.id, hit: row })), more }
}

/** 一个最小模型（各用例只改自己关心的字段）。 */
function model(overrides = {}) {
  return {
    tab: 'all',
    tabs: [
      { id: 'all', title: t('search.tab.all') },
      { id: 'files', title: t('search.tab.files') },
    ],
    query: 'order',
    placeholder: t('search.placeholder.all'),
    hint: t('search.shortcuts'),
    label: t('search.tab.all'),
    groups: [],
    status: t('search.status.count', { count: 9 }),
    notes: [],
    loading: false,
    emptyText: undefined,
    active: 0,
    ...overrides,
  }
}

/**
 * 数一个子串在 HTML 里出现几次。
 *
 * @param html - 渲染结果。
 * @param needle - 子串。
 * @returns 次数。
 */
function count(html, needle) {
  return html.split(needle).length - 1
}

/** 渲染。
 * @param overrides - 模型覆盖。
 * @returns HTML。
 */
function render(overrides = {}) {
  return renderToStaticMarkup(createElement(SearchView, { model: model(overrides) }))
}

// ───────────────────────── ① 页签栏 ─────────────────────────

test('★ 页签栏：All + 注册表里的数据源，当前页签高亮', () => {
  const html = render()
  assert.ok(html.includes('dsh-files-search-overlay'), '没有画搜索窗面板')
  assert.ok(html.includes('role="tablist"'), '页签栏没有 tablist 语义')
  assert.equal(count(html, 'role="tab"'), 2)
  assert.equal(count(html, 'dsh-files-search-tab-title'), 2, '页签标题没有画出来')
})

test('All 是默认页签时第一个页签带 is-active，页签**不再显示计数**（0.9.1 起）', () => {
  const html = render()
  const allTab = /<button[^>]*role="tab"[^>]*>.*?<\/button>/u.exec(html)?.[0] ?? ''
  assert.ok(allTab.includes('is-active'), 'All 默认没有高亮')
  assert.ok(allTab.includes('全部'), '页签标题没有走 locale')
  assert.ok(html.includes(t('search.tab.files')), '缺 Files 页签')
  assert.equal(count(html, 'dsh-files-search-tab-count'), 0, '页签上不该再出现计数徽标（会干扰阅读）')
})

// ───────────────────────── ② All 分组 + 组尾 ─────────────────────────

test('★ All 视图：按数据源分组、组头、每组最多 5 条、组尾「查看更多 N 条」', () => {
  const filesRows = Array.from({ length: 5 }, (_, index) => hit(`files:${String(index)}`, `file${String(index)}.ts`))
  const textRows = [hit('text:1', 'orderService.create', { kind: 'text' })]
  const html = render({
    groups: [
      group('files', t('search.tab.files'), filesRows, { tab: 'files', count: 40 }),
      group('text', t('search.tab.text'), textRows, undefined),
    ],
    status: t('search.status.count', { count: 41 }),
  })
  assert.ok(html.includes('dsh-files-search-group-title'), '没有组头')
  assert.ok(html.includes('>文件<'), 'Files 组头缺失')
  assert.ok(html.includes('>文本<'), 'Text 组头缺失')
  assert.equal(count(html, 'role="option"'), 6)
  assert.ok(html.includes(t('search.action.more', { count: 40 })), '组尾「查看更多」缺失')
  assert.equal(count(html, 'dsh-files-search-more'), 1, '只有超限的组才该有组尾')
  assert.ok(html.includes('41 个结果'), '状态行没有总数')
})

test('单页签视图不画组头（只有一列，组头是噪音）', () => {
  const html = render({
    tab: 'files',
    groups: [group('files', '', [hit('a', 'a.ts'), hit('b', 'b.ts')], undefined)],
    status: t('search.status.count', { count: 2 }),
  })
  assert.equal(count(html, 'dsh-files-search-group-title'), 0)
  assert.equal(count(html, 'role="option"'), 2)
  assert.ok(html.includes(t('search.status.count', { count: 2 })))
})

// ───────────────────────── ③ 空态 ─────────────────────────

test('★ 空查询：画「最近打开的文件」分节（最近记录不是"空结果"）', () => {
  const html = render({
    query: '',
    groups: [group('recents', t('search.empty.recentFiles'), [hit('r1', 'recent.ts')], undefined)],
    status: t('search.status.count', { count: 1 }),
    emptyText: undefined,
  })
  assert.ok(html.includes(t('search.empty.recentFiles')), '缺少"最近打开的文件"分节')
  assert.ok(html.includes('recent.ts'))
})

test('★ 空态文案：没结果时给中性提示（不是红字「功能不可用」）', () => {
  const empty = render({ query: 'zzz', groups: [], emptyText: t('search.empty.none') })
  assert.ok(empty.includes(t('search.empty.none')))
  assert.ok(empty.includes('dsh-files-search-blank'))
  assert.ok(!empty.includes('不可用'), '空态里出现了「不可用」这类红字')
  // 空查询不画任何提示（窗口保持紧凑，输入框的 placeholder 已经说明要做什么）。
  const blankQuery = render({ query: '', groups: [], emptyText: undefined })
  assert.ok(!blankQuery.includes('dsh-files-search-blank'))
})

// ───────────────────────── ④ 状态行 ─────────────────────────

test('★ 状态行：aria-live、正常计数、加载中 spinner、数据源 note', () => {
  const normal = render({ status: t('search.status.count', { count: 9 }) })
  assert.ok(normal.includes('aria-live="polite"'), '状态行不是 live region（读屏器不会播报）')
  assert.ok(normal.includes('9 个结果'))
  assert.equal(count(normal, 'dsh-files-spinner'), 0, '没在加载却画了 spinner')

  const loading = render({
    loading: true,
    status: t('search.status.loading'),
    notes: [t('search.status.buildingIndex')],
  })
  assert.ok(loading.includes('dsh-files-spinner'), '加载中没有 spinner')
  assert.ok(loading.includes(t('search.status.loading')))
  assert.ok(loading.includes(t('search.status.buildingIndex')), '数据源自述的 note 没有进状态行')

  const noSession = render({
    status: t('search.status.noSession'),
    groups: [],
    emptyText: undefined,
    tabs: [{ id: 'all', title: t('search.tab.all'), count: undefined }],
  })
  assert.ok(noSession.includes(t('search.status.noSession')))
  assert.ok(!noSession.includes('不可用'), '无会话时出现了「不可用」')
})

// ───────────────────────── ④b 索引构建中的占位行（票 03） ─────────────────────────

test('★ 占位行：索引还在建时结果区给一行进度（不是大片空白），空态文案让位', () => {
  const placeholder = `${t('search.building.declarationTitle')} · ${t('search.building.declarationProgress', { count: 12 })}`
  // 一行结果都没有、只有占位行：这正是"Python 仓刚打开、L1 又帮不上忙"的样子。
  const html = render({
    tab: 'classes',
    query: 'Order',
    groups: [{ id: 'classes', title: '', rows: [], more: undefined, placeholder }],
    status: t('search.status.count', { count: 0 }),
    emptyText: t('search.empty.none'),
  })
  assert.ok(html.includes(t('search.building.declarationTitle')), '缺少占位行标题')
  assert.ok(html.includes(t('search.building.declarationProgress', { count: 12 })), '占位行没有进度（已扫描 N 个文件）')
  assert.ok(html.includes('dsh-files-search-building'), '占位行没有自己的样式钩子')
  assert.ok(!html.includes(t('search.empty.none')), '有占位行时不该再画「没有匹配的结果」')
  assert.equal(count(html, 'role="option"'), 0, '占位行不是可选项（不能被 Enter 打开）')

  // 已经有一些结果时：真实结果照常渲染，占位行挂在同一组的末尾。
  const withRows = render({
    tab: 'classes',
    query: 'Order',
    groups: [
      {
        id: 'classes',
        title: '',
        rows: [hit('class:app/services/orders.py:12', 'OrderService')].map((row) => ({ id: row.id, hit: row })),
        more: undefined,
        placeholder,
      },
    ],
    status: t('search.status.count', { count: 1 }),
    emptyText: undefined,
  })
  assert.equal(count(withRows, 'role="option"'), 1)
  assert.ok(withRows.includes(t('search.building.declarationProgress', { count: 12 })))
})

test('★ 占位行样式：次要色 + 与结果标题对齐的缩进（票 06 补样式）', () => {
  const styles = readFileSync(new URL('../../src/client/styles.ts', import.meta.url), 'utf8')
  const rule = /\.dsh-files-search-overlay \.dsh-files-search-building\s*\{([^}]*)\}/u.exec(styles)
  assert.ok(rule !== null, 'styles.ts 缺 .dsh-files-search-building 规则：占位行会继承正文颜色、贴左边框')
  // 结果行 = 8px 内边距 + 16px 图标 + 10px 间距，标题从 34px 起 —— 占位行要跟标题对齐。
  assert.match(rule[1], /padding[^;]*\b34px/u, '占位行没有缩进到结果标题的位置')
  assert.match(
    rule[1],
    /var\(--dsw-alias-label-(?:secondary|tertiary)\)/u,
    '占位行要用次要色（不能和正文同一个颜色）',
  )
})

test('★ 占位行来源：retryable 的数据源把自己的 note 顶成占位行（构建中 / 部分结果都成立）', async () => {
  const { allGroupViews } = await import('../../.scratch/client/client/search/overlay.js')
  const progress = `${t('search.building.declarationTitle')} · ${t('search.building.declarationProgress', { count: 3 })}`
  const targets = [{ id: 'classes', titleKey: 'search.tab.classes', order: 10, inAll: 'always' }]
  const building = allGroupViews(targets, {
    classes: { hits: [hit('class:a', 'OrderService', 'class')], retryable: true, note: progress },
  })
  assert.deepEqual(
    building.map((entry) => entry.placeholder),
    [progress],
    'retryable 的批次没有把 note 顶成占位行',
  )
  // 建完（不再 retryable）：占位行消失，结果原样留着。
  const warm = allGroupViews(targets, { classes: { hits: [hit('class:a', 'OrderService', 'class')] } })
  assert.deepEqual(warm.map((entry) => entry.placeholder), [undefined])
  // 还没扫到任何东西：批次仍然占一行（否则 All 里 Classes 组根本不出现，用户干等）。
  const empty = allGroupViews(targets, { classes: { hits: [], retryable: true, note: progress } })
  assert.equal(empty.length, 1, '构建中且零结果时 All 里没有 Classes 组')
  assert.deepEqual(empty[0].rows, [])
  assert.equal(empty[0].placeholder, progress)
})

test('★ 退避预算：只要数据源说 retryable 就一直退避（不再 6 次封顶），总预算 30s', async () => {
  const { refreshDelayMs, REFRESH_BACKOFF_MS, REFRESH_BUDGET_MS } = await import(
    '../../.scratch/client/client/search/overlay.js'
  )
  assert.deepEqual(
    [0, 1, 2, 3, 4, 9, 20].map((attempt) => refreshDelayMs(attempt, 0)),
    [400, 800, 1500, 2000, 2000, 2000, 2000],
    '退避间隔序列不对（首屏 400ms，之后逐步拉长到 2s）',
  )
  assert.equal(REFRESH_BACKOFF_MS.length >= 4, true)
  assert.equal(REFRESH_BUDGET_MS, 30_000, '退避总预算应为 30s')
  // 计时以内：继续退避；到点：停（不再白跑请求）。
  assert.equal(refreshDelayMs(30, REFRESH_BUDGET_MS - 1), 2000)
  assert.equal(refreshDelayMs(6, REFRESH_BUDGET_MS), undefined)
  assert.equal(refreshDelayMs(6, REFRESH_BUDGET_MS + 1_000), undefined)
})

// ───────────────────────── ⑤ 无障碍语义 ─────────────────────────
test('★ 无障碍：combobox + listbox + aria-activedescendant + aria-selected', () => {
  const rows = [hit('a', 'a.ts'), hit('b', 'b.ts')]
  const html = render({ groups: [group('files', t('search.tab.files'), rows, undefined)], active: 1 })
  assert.ok(html.includes('role="combobox"'), '输入框不是 combobox')
  assert.ok(html.includes(`aria-controls="dsh-files-search-results"`), 'combobox 没有 aria-controls')
  assert.ok(html.includes('id="dsh-files-search-results"'), 'listbox 的 id 不存在')
  assert.ok(html.includes('role="listbox"'), '结果列表不是 listbox')
  assert.ok(html.includes('aria-activedescendant="dsh-files-search-option-1"'), '高亮项没有 activedescendant')
  // 页签按钮也有 aria-selected；这里只看 option（结果行）里的高亮。
  assert.equal((html.match(/role="option"[^>]*aria-selected="true"/gu) ?? []).length, 1, '同时有多个高亮结果')
  assert.equal((html.match(/role="option"[^>]*aria-selected="false"/gu) ?? []).length, 1)
  assert.ok(html.includes('dsh-files-search-result is-active'), '高亮行没有 is-active 类')
})

test('输入框的值 / 占位文案按页签走', () => {
  const html = render({ tab: 'files', query: 'ord', placeholder: t('search.placeholder.files') })
  assert.ok(html.includes('value="ord"'), '输入框没有回填查询（切页签丢查询就是这里坏的）')
  assert.ok(html.includes(`placeholder="${t('search.placeholder.files')}"`))
})

// ───────────────────────── ⑤b 键盘：按键 → 意图（纯函数） ─────────────────────────

test('★ ↑↓ 首尾循环；Ctrl+↑↓ 跳首尾；没有结果时不消费按键', () => {
  const down = keyboard.searchKeyIntent({ key: 'ArrowDown' }, { rowCount: 3, active: 0 })
  assert.deepEqual(down, { type: 'move', index: 1 })
  // 最后一条再 ↓ 回到第一条。
  assert.deepEqual(keyboard.searchKeyIntent({ key: 'ArrowDown' }, { rowCount: 3, active: 2 }), {
    type: 'move',
    index: 0,
  })
  assert.deepEqual(keyboard.searchKeyIntent({ key: 'ArrowUp' }, { rowCount: 3, active: 0 }), {
    type: 'move',
    index: 2,
  })
  assert.deepEqual(keyboard.searchKeyIntent({ key: 'ArrowDown', ctrlKey: true }, { rowCount: 3, active: 0 }), {
    type: 'last',
  })
  assert.deepEqual(keyboard.searchKeyIntent({ key: 'ArrowUp', metaKey: true }, { rowCount: 3, active: 2 }), {
    type: 'first',
  })
  // 没有结果：不消费（浏览器自己的滚动/焦点行为保留）。
  assert.equal(keyboard.searchKeyIntent({ key: 'ArrowDown' }, { rowCount: 0, active: -1 }), undefined)
  assert.equal(keyboard.searchKeyIntent({ key: 'ArrowUp' }, { rowCount: 0, active: -1 }), undefined)
})

test('★ Tab / Shift+Tab 切页签；Enter 打开；Esc 关闭；未知键与输入法组合不处理', () => {
  assert.deepEqual(keyboard.searchKeyIntent({ key: 'Tab' }, { rowCount: 0, active: -1 }), {
    type: 'tab',
    direction: 1,
  })
  assert.deepEqual(keyboard.searchKeyIntent({ key: 'Tab', shiftKey: true }, { rowCount: 0, active: -1 }), {
    type: 'tab',
    direction: -1,
  })
  assert.deepEqual(keyboard.searchKeyIntent({ key: 'Enter' }, { rowCount: 3, active: 1 }), { type: 'open' })
  assert.deepEqual(keyboard.searchKeyIntent({ key: 'Escape' }, { rowCount: 0, active: -1 }), { type: 'close' })
  assert.equal(keyboard.searchKeyIntent({ key: 'a' }, { rowCount: 3, active: 0 }), undefined)
  // 输入法组合中：方向键 / 回车属于输入法，一个都不能消费。
  assert.equal(
    keyboard.searchKeyIntent({ key: 'ArrowDown', isComposing: true }, { rowCount: 3, active: 0 }),
    undefined,
  )
  assert.equal(keyboard.searchKeyIntent({ key: 'Enter', isComposing: true }, { rowCount: 3, active: 0 }), undefined)
})

// ───────────────────────── ⑥ 真壳冒烟 ─────────────────────────

test('★ 壳：关闭时什么都不画；注册表里的数据源变成页签；没有会话时给中性说明', () => {
  const { searchRegistry } = registry
  // 假数据源：壳不认识它，只按 titleKey / order 画页签（页签集合来自注册表）。
  const dispose = searchRegistry.register({
    id: 'files',
    titleKey: 'search.tab.files',
    order: 20,
    inAll: 'always',
    async search() {
      return { hits: [], complete: true }
    },
  })
  try {
    store.closeSearch()
    assert.equal(renderToStaticMarkup(createElement(SearchOverlay)), '')
    store.openSearch()
    const html = renderToStaticMarkup(createElement(SearchOverlayOpen, { state: store.searchState() }))
    assert.ok(html.includes('dsh-files-search-overlay'), '打开后没有画搜索窗')
    assert.ok(html.includes('role="combobox"'))
    assert.equal(count(html, 'role="tab"'), 2, '注册表里的数据源没有变成页签')
    assert.ok(html.includes(t('search.tab.all')) && html.includes(t('search.tab.files')))
    assert.ok(html.includes(t('search.status.noSession')), '没有会话时没有中性说明')
  } finally {
    dispose()
    store.closeSearch()
  }
})


// ───────────────────────── ⑦ 结果图标与刷新签名 ─────────────────────────

test('★ 结果图标：按目标路径分类（类用 Foo.java，jdt 用类名 + .java）', async () => {
  const { fileIconPathOf } = await import('../../.scratch/client/client/search/overlay.js')
  const hit = (target, kind = 'class') => ({ id: 'x', kind, title: 'T', score: 1, ranges: [], origin: 'local', target })
  assert.equal(
    fileIconPathOf(hit({ type: 'file', path: 'src/com/shop/OrderService.java' }, 'file')),
    'src/com/shop/OrderService.java',
    '文件命中应该拿真实路径分类（不是标题）',
  )
  assert.equal(fileIconPathOf(hit({ type: 'file', path: 'src/com/shop/' }, 'file')), 'src/com/shop', '目录要去掉尾斜杠')
  assert.equal(
    fileIconPathOf(hit({ type: 'class', path: 'src/OrderService.java', line: 1 })),
    'src/OrderService.java',
    '有工作区路径的类用路径',
  )
  assert.equal(
    fileIconPathOf(hit({ type: 'class', uri: 'jdt://contents/java.base/java.lang/String.class', line: 1 })),
    'String.java',
    'jdt:// 的库类用类名 + .java（它打开的是只读 Java 源码页签）',
  )
  assert.equal(fileIconPathOf(hit({ type: 'class', uri: 'jdt://???', line: 1 })), undefined, '解析不出身份就不画图标')
  assert.equal(fileIconPathOf(hit({ type: 'file', path: 'x' }, 'text')), undefined, '文本命中不画文件图标')
})

test('★ 结果签名：后台重查结果没变时签名一致（壳据此跳过 setState，不再闪）', async () => {
  const { batchesSignature } = await import('../../.scratch/client/client/search/overlay.js')
  const a = { hits: [{ id: '1' }, { id: '2' }], truncated: false, note: 'n' }
  const b = { hits: [{ id: '1' }, { id: '2' }], truncated: false, note: 'n' }
  assert.equal(batchesSignature({ classes: a, files: { hits: [] } }), batchesSignature({ files: { hits: [] }, classes: b }))
  assert.notEqual(batchesSignature({ classes: a }), batchesSignature({ classes: { ...a, hits: [{ id: '1' }] } }))
  assert.notEqual(batchesSignature({ classes: a }), batchesSignature({ classes: { ...a, retryable: true } }))
})
