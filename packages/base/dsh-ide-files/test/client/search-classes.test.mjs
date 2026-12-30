// 票 04：**Classes 数据源（L1 文件名级）+ Ctrl+N + All 分组 + 最近类**。
//
// 覆盖六块：
//   ① L1 提取：文件名即类名（.java/.kt/.scala/.cs），排除 module-info /
//      package-info / 非法标识符 / 目录；包名从 src/main/java 等锚点推导；
//   ② 查询：驼峰 OS → OrderService（共享 matchText），分数归一 0..100，
//      同分按名字 / 路径稳定排序，同名不同路径都保留；
//   ③ 最近类：MRU 新的在前、重复打开置顶、按工作区根分组、上限 30、持久化；
//   ④ Classes 数据源：id / order / inAll 身份，空查询给最近类，无会话中性说明；
//   ⑤ All 两源分组：组头、每组 5 条、组尾「查看更多 N 条」；空查询按数据源分节；
//   ⑥ Ctrl+N：命令 id 保持 `editor.gotoSymbol`，dispatch 到搜索窗并预选 Classes。
//
// 被测代码是 `tsc` 编译到 `.scratch/client/` 的产物（见 package.json 的 test 脚本）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { register } from 'node:module'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { installDom } from './dom.mjs'

installDom()

/*
 * 平台 `dsh-client-ui-primitives` 在浏览器里是**种子模块**；本机 `node_modules`
 * 里那份只有产物、不带自己的传递依赖（clsx / simple-icons），裸 Node 里 import
 * 会直接 ERR_MODULE_NOT_FOUND —— SSR 渲染只需要它的导出名存在（与
 * search-overlay.test.mjs 同一套桩）。这里只桩 `FileTypeIcon`。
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

const classes = await import('../../.scratch/client/client/search/contributors/classes.js')
const files = await import('../../.scratch/client/client/search/contributors/files.js')
const open = await import('../../.scratch/client/client/search/open.js')
const registry = await import('../../.scratch/client/client/search/registry.js')
const searchStore = await import('../../.scratch/client/client/search/store.js')
const { SearchView, allGroupViews } = await import(
  '../../.scratch/client/client/search/overlay.js'
)
const keymap = await import('../../.scratch/client/client/keymap/index.js')
const { installLocale, zh: zhDictionary, t } = await import('../../.scratch/client/client/locale/index.js')

/*
 * 装一个**最小的 locale 服务**（和 search-overlay.test.mjs 同一套）：不装的话
 * `t()` 退回 zh 原文案但不做 `{param}` 插值 —— 状态行 / 组尾里的 `{count}` 不会
 * 被替换，断言只能对着模板串看。
 */
installLocale({
  bind: () => (key, params = {}) =>
    String(zhDictionary[key] ?? key).replace(/\{(\w+)\}/gu, (match, name) =>
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
    ),
})

/** 一条名字索引条目。 */
function entry(name, path, kind = 'file', depth = 1) {
  return { name, path, kind, depth }
}

/** 一条假结果（渲染用；真实结果由数据源的纯函数产出）。 */
function hit(id, title, overrides = {}) {
  return {
    id,
    kind: 'class',
    title,
    score: 80,
    ranges: [],
    target: { type: 'class', path: title, line: 1 },
    origin: 'local',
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

/** 一个最小视图模型（只改各用例关心的字段）。 */
function modelOf(overrides = {}) {
  return {
    tab: 'all',
    tabs: [
      { id: 'all', title: t('search.tab.all') },
      { id: 'classes', title: t('search.tab.classes') },
      { id: 'files', title: t('search.tab.files') },
    ],
    query: 'Order',
    placeholder: t('search.placeholder.all'),
    hint: t('search.shortcuts'),
    label: t('search.tab.all'),
    groups: [],
    status: t('search.status.count', { count: 8 }),
    notes: [],
    loading: false,
    emptyText: undefined,
    active: 0,
    ...overrides,
  }
}

/** 渲染纯视图。 */
function render(overrides = {}) {
  return renderToStaticMarkup(createElement(SearchView, { model: modelOf(overrides) }))
}

// ───────────────────────── ① L1 提取：文件名即类名 ─────────────────────────

test('★ L1：.java/.kt/.scala/.cs 的文件名就是类名，副标题是包名', () => {
  const entries = [
    entry('OrderService.java', 'src/main/java/com/shop/order/OrderService.java'),
    entry('OrderServiceTest.java', 'src/test/java/com/shop/order/OrderServiceTest.java'),
    entry('UserService.kt', 'src/main/kotlin/com/shop/user/UserService.kt'),
    entry('Shop.scala', 'app/scala/Shop.scala'),
    entry('Money.cs', 'lib/models/Money.cs'),
    entry('readme.md', 'readme.md'),
    entry('OrderService.ts', 'src/OrderService.ts'),
    entry('order', 'src/main/java/com/shop/order', 'directory'),
  ]
  const candidates = classes.classCandidatesOf(entries)
  assert.deepEqual(
    candidates.map((candidate) => candidate.name),
    ['OrderService', 'OrderServiceTest', 'UserService', 'Shop', 'Money'],
    '类名提取不对（stem / 白名单 / 目录排除）',
  )
  assert.equal(candidates[0].qualifier, 'com.shop.order', 'Java 包的限定名没推导出来（src/main/java 锚点）')
  assert.equal(candidates[0].path, 'src/main/java/com/shop/order/OrderService.java')
  assert.equal(candidates[1].qualifier, 'com.shop.order', 'Java 测试源的限定名没推导出来（src/test/java 锚点）')
  assert.equal(candidates[2].qualifier, 'com.shop.user', 'Kotlin 的限定名没推导出来（src/main/kotlin 锚点）')
  // 非标准布局：没有锚点就用相对目录（只作展示；Java 系限定名 = 包名）。
  assert.equal(candidates[3].qualifier, 'app.scala')
  assert.equal(candidates[4].qualifier, 'lib.models')
  // 根目录下的文件没有限定名。
  assert.equal(classes.classCandidatesOf([entry('Root.java', 'Root.java')])[0].qualifier, '')
})

test('★ L1 排除：module-info / package-info / 非法标识符（即便查询命中也不出现）', () => {
  const entries = [
    entry('module-info.java', 'src/main/java/module-info.java'),
    entry('package-info.java', 'src/main/java/com/shop/package-info.java'),
    entry('my-class.java', 'src/main/java/com/shop/my-class.java'),
    entry('123.java', 'src/main/java/com/shop/123.java'),
    entry('OrderService.java', 'src/main/java/com/shop/OrderService.java'),
  ]
  assert.deepEqual(
    classes.classCandidatesOf(entries).map((candidate) => candidate.name),
    ['OrderService'],
  )
  // 查询词正好等于被排除文件的名字时必须仍为空（不是「只是没排前面」）。
  assert.deepEqual(classes.classSearchHits(entries, 'module-info', 10), [])
  assert.deepEqual(classes.classSearchHits(entries, 'package', 10), [])
})

// ───────────────────────── ② 查询 / 分数 / 排序 ─────────────────────────

test('★ 查询用 matchText：驼峰首字母 OS → OrderService（高亮多段）', () => {
  const entries = [
    entry('OrderService.java', 'src/main/java/com/shop/order/OrderService.java'),
    entry('OrderSummary.java', 'src/main/java/com/shop/order/OrderSummary.java'),
    entry('UserService.java', 'src/main/java/com/shop/user/UserService.java'),
  ]
  const hits = classes.classSearchHits(entries, 'OS', 10)
  assert.deepEqual(
    hits.map((entry_) => entry_.title),
    ['OrderService', 'OrderSummary'],
    '驼峰首字母没有命中（OS 应同时命中 OrderService / OrderSummary，UserService 不匹配）',
  )
  // 首字母命中的高亮是多段的：O 与 S 各一段。
  assert.deepEqual(hits[0].ranges, [
    { start: 0, end: 1 },
    { start: 5, end: 6 },
  ])
  for (const entry_ of hits) {
    assert.ok(entry_.score > 0 && entry_.score <= 100, `分数没有归一到 0..100：${String(entry_.score)}`)
    assert.equal(entry_.kind, 'class')
    assert.equal(entry_.origin, 'local')
    assert.equal(entry_.target.type, 'class')
    assert.equal(entry_.target.line, 1, 'L1 的类目标应定位到第 1 行')
    assert.equal(entry_.id, `class:${entry_.target.path}`, 'id 必须从路径稳定推导')
    assert.equal(entry_.subtitle, 'com.shop.order')
  }
})

test('★ 精确 > 前缀 > 子串；同分按名字 / 路径稳定排序（两次结果一致）', () => {
  const entries = [
    entry('OrderServiceFactory.java', 'src/OrderServiceFactory.java'),
    entry('OrderService.java', 'src/OrderService.java'),
    entry('AbstractOrderService.java', 'src/AbstractOrderService.java'),
  ]
  const exact = classes.classSearchHits(entries, 'OrderService', 10)
  assert.equal(exact[0].title, 'OrderService', '精确命中没有排在第一条')
  assert.equal(exact[0].score, 100)
  assert.ok(exact[1].score <= exact[0].score)

  // 同分（同档）时按名字字典序，再按路径 —— 同一查询两次必须完全相同。
  const twice = [classes.classSearchHits(entries, 'Service', 10), classes.classSearchHits(entries, 'Service', 10)]
  assert.deepEqual(twice[0].map((entry_) => entry_.id), twice[1].map((entry_) => entry_.id))
  const names = twice[0].map((entry_) => entry_.title)
  assert.deepEqual([...names].sort(), names, '同分结果没有按名字稳定排序')

  // 同名不同路径都保留（不同包下的同名类很常见），并按路径兜底排序。
  const sameName = classes.classSearchHits(
    [
      entry('Order.java', 'b/Order.java'),
      entry('Order.java', 'a/Order.java'),
    ],
    'Order',
    10,
  )
  assert.deepEqual(
    sameName.map((entry_) => entry_.target.path),
    ['a/Order.java', 'b/Order.java'],
  )
  // maxHits 截断。
  assert.equal(classes.classSearchHits(entries, 'Service', 2).length, 2)
})

// ───────────────────────── ④ Classes 数据源 ─────────────────────────

test('★ 身份：id=classes、order=10、inAll=always（All 里永远有类结果）', () => {
  const contributor = classes.createClassesContributor()
  assert.equal(contributor.id, 'classes')
  assert.equal(contributor.titleKey, 'search.tab.classes')
  assert.equal(contributor.order, 10)
  assert.equal(contributor.inAll, 'always')
})

test('★ 空查询：不列最近类（搜索窗只回答输入了什么）；没有会话时给中性说明', async () => {
  const contributor = classes.createClassesContributor()
  const batch = await contributor.search('', {
    sessionId: 's1',
    limit: 100,
    signal: new AbortController().signal,
  })
  assert.deepEqual(batch.hits, [], '空查询不该再返回任何行')
  assert.equal(batch.complete, true)
  // 04 的硬要求：没装 devtools-runs / 没有语言服务也完全可用，不出现「语言服务不可用」。
  assert.doesNotMatch(batch.note ?? '', /语言服务/u, 'Classes 是纯本地数据源，不该出现语言服务相关报错')

  const noSession = await contributor.search('', {
    sessionId: undefined,
    limit: 100,
    signal: new AbortController().signal,
  })
  assert.deepEqual(noSession.hits, [])
  assert.ok(noSession.note !== undefined && noSession.note.length > 0, '没有会话时缺少中性说明')
  assert.match(noSession.note, /会话/u)
})

test('★ 打开类目标：目标有工作区路径时打开到声明行', () => {
  const path = 'src/main/java/com/shop/order/OrderService.java'
  const outcome = open.openSearchTarget('s1', { type: 'class', path, line: 42 })
  assert.equal(outcome.ok, true)
})

// ───────────────────────── ⑤ All 分组 / 组尾 / 空查询分节 ─────────────────────────

test('★ All 两源分组：类在前、文件在后，每组最多 5 条，超限组有「查看更多 N 条」', () => {
  const registry_ = registry.createSearchRegistry()
  const classesContributor = classes.createClassesContributor()
  const filesContributor = files.createFilesContributor()
  // 故意先注册 Files：展示顺序必须只由 order 决定，不看注册顺序。
  const disposeFiles = registry_.register(filesContributor)
  const disposeClasses = registry_.register(classesContributor)
  try {
    const classEntries = Array.from({ length: 12 }, (_, index) =>
      entry(`Order${String(index)}.java`, `src/main/java/com/shop/Order${String(index)}.java`),
    )
    const fileEntries = [1, 2, 3].map((index) => entry(`Order${String(index)}.ts`, `docs/Order${String(index)}.ts`))
    const batches = {
      classes: { hits: classes.classSearchHits(classEntries, 'Order', 20), complete: true },
      files: { hits: files.fileSearchHits(fileEntries, 'Order', 20), complete: true },
    }
    const groups = allGroupViews(registry_.contributors(), batches)
    assert.deepEqual(
      groups.map((group) => group.id),
      ['classes', 'files'],
      'All 组顺序不是由 order 决定的（classes=10 应在 files=20 之前）',
    )
    assert.equal(groups[0].title, t('search.tab.classes'))
    assert.equal(groups[1].title, t('search.tab.files'))
    assert.equal(groups[0].rows.length, 5, 'All 每组最多 5 条')
    assert.deepEqual(groups[0].more, { tab: 'classes', count: 12 })
    assert.equal(groups[1].rows.length, 3)
    assert.equal(groups[1].more, undefined, '没有超限的组不该有组尾')

    // 真视图渲染：6 条结果 + 只有超限组一个「查看更多 12 条」。
    const html = render({ groups, status: t('search.status.count', { count: 15 }) })
    assert.equal(count(html, 'role="option"'), 8)
    assert.equal(count(html, 'dsh-files-search-group-title'), 2)
    assert.ok(html.includes(t('search.action.more', { count: 12 })), '组尾「查看更多 12 条」缺失')
    assert.equal(count(html, 'dsh-files-search-more'), 1)
    assert.ok(html.includes(t('search.tab.classes')), '缺少 Classes 组头')
    assert.ok(html.includes(t('search.tab.files')), '缺少 Files 组头')
  } finally {
    disposeClasses()
    disposeFiles()
  }
})

test('★ 空查询：不画任何分组（搜索窗只回答输入了什么）', () => {
  const registry_ = registry.createSearchRegistry()
  const disposeClasses = registry_.register(classes.createClassesContributor())
  const disposeFiles = registry_.register(files.createFilesContributor())
  try {
    // 空查询下数据源自己就不再返回「最近」行，所以视图也不该有分组。
    const groups = allGroupViews(registry_.contributors(), {
      classes: { hits: [], complete: true },
      files: { hits: [], complete: true },
    })
    assert.deepEqual(groups, [])
    const html = render({ query: '', groups, emptyText: undefined })
    assert.equal(count(html, 'role="option"'), 0)
    assert.equal(count(html, 'dsh-files-search-group-title'), 0)
    assert.ok(!html.includes('dsh-files-search-blank'), '空查询不该再画一块空态文案')
  } finally {
    disposeClasses()
    disposeFiles()
  }
})

// ───────────────────────── ⑥ Ctrl+N（editor.gotoSymbol）─────────────────────────

test('★ Ctrl+N：命令 id 保持 editor.gotoSymbol，dispatch 到搜索窗并预选 Classes', () => {
  const command = keymap.EDITOR_COMMANDS.find((entry_) => entry_.id === 'editor.gotoSymbol')
  assert.ok(command !== undefined, '命令表里没有 editor.gotoSymbol（用户自改的键位会丢）')
  assert.equal(command.labelKey, 'keymap.editor.gotoSymbol')
  // 默认键没变：编辑器内仍是 Mod-N。
  assert.equal(keymap.toCodeMirrorKey(keymap.IDEA_TEMPLATE['editor.gotoSymbol']), 'Mod-n')

  searchStore.closeSearch()
  try {
    assert.equal(command.run({}), true, 'Ctrl+N 处理器没有消费按键')
    const state = searchStore.searchState()
    assert.equal(state.open, true, 'Ctrl+N 没有打开搜索窗')
    assert.equal(state.tab, 'classes', 'Ctrl+N 没有预选 Classes 页签')

    // 已打开且输入了查询时再按 Ctrl+N：只切页签，查询保留（IDEA 的 Tab 语义）。
    searchStore.setSearchQuery('Order')
    assert.equal(command.run({}), true)
    assert.equal(searchStore.searchState().tab, 'classes')
    assert.equal(searchStore.searchState().query, 'Order', 'Ctrl+N 把查询清掉了')
  } finally {
    searchStore.closeSearch()
  }
})

test('★ 标签文案：keymap.editor.gotoSymbol 的值改成「转到类」', () => {
  assert.equal(zhDictionary['keymap.editor.gotoSymbol'], '转到类')
})

// 用例之间互相隔离：别把一个测试的开关状态带进下一个。
test.after(() => {
  searchStore.closeSearch()
})
