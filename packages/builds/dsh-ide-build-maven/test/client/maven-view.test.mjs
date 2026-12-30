/**
 * 票 15 返工：Maven 工具窗的**纯展示逻辑**测试（不是源码快照）。
 *
 * 覆盖两块：模块树（扁平/缩进/选中/行标题）与依赖树/分组/折叠的纯函数。
 * （工具栏状态与执行记录模型随「运行状态」整块移出工具窗，不再有对应用例。）
 *
 * devtools-ux-pass 票 02 起：分组口径改为**三项、无计数**（显式推翻上一批），
 * Profiles 空列表整段不渲染，Effective POM 改为只读页签（标题/只读/导航参数）。
 */
import assert from 'node:assert/strict'

const {
  moduleRows,
  moduleTree,
  moduleGroups,
  MAVEN_MODULE_GROUP_IDS,
  dependencyCoordinate,
  dependencyKey,
  dependencyVersionKnown,
  dependencyRows,
  dependencyExpansionOf,
  expandDependencyRow,
  dependencyLoadDecision,
  dependencyQueueEnqueue,
  dependencyQueueFinish,
  dependencyQueuePosition,
  dependencyQueueClear,
  EMPTY_DEPENDENCY_QUEUE,
  mergeDependencyRows,
  visibleDependencyWindow,
  DEPENDENCY_ROW_HEIGHT,
  toggleDependencyExpansion,
  emptyCollapseState,
  collapseStateOf,
  hasCollapseState,
  moduleExpanded,
  groupExpanded,
  toggleModuleCollapse,
  toggleGroupCollapse,
  expandModule,
  moduleGroupKey,
  moduleChain,
  initialCollapseState,
  moduleCoordinate,
  saveCollapseState,
  clearDependencyExpansion,
  downloadStatus,
  profileRows,
  profilesSectionVisible,
  phaseRows,
  pluginRows,
} = await import('../../.scratch/client/client/maven-view.js')

const {
  EFFECTIVE_POM_LANGUAGE,
  EFFECTIVE_POM_READ_ONLY,
  EFFECTIVE_POM_TAB_KIND,
  EFFECTIVE_POM_TAB_ID,
  effectivePomTabTitle,
  effectivePomTabTypeDefinition,
  moduleDirOfEffectivePomParams,
  installEffectivePomOpener,
  effectivePomTabAvailable,
  openEffectivePomTab,
} = await import('../../.scratch/client/client/effective-pom-tab.js')

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param name - 断言名。
 * @param fn - 断言体。
 */
function check(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

/** 一份多模块数据（根 + 两层子模块）。 */
function modules() {
  return [
    { dir: 'order-service/api', artifactId: 'order-api', packaging: 'jar', modules: [], profiles: [], plugins: [], repositories: [], dependencies: [] },
    { dir: '', artifactId: 'root', packaging: 'pom', modules: [], profiles: [], plugins: [], repositories: [], dependencies: [] },
    { dir: 'order-service', artifactId: 'order-service', packaging: 'jar', modules: [], profiles: [], plugins: [], repositories: [], dependencies: [] },
  ]
}

check('★ 多模块树：按目录深度缩进、扁平顺序稳定、选中态与行标题', () => {
  const rows = moduleRows(modules(), 'order-service')
  assert.deepEqual(
    rows.map((row) => [row.dir, row.depth, row.selected]),
    [
      ['', 0, false],
      ['order-service', 1, true],
      ['order-service/api', 2, false],
    ],
    '根 → 一级 → 二级，选中项被标出',
  )
  assert.equal(rows[0].label, 'root')
  assert.equal(rows[1].title, 'order-service/pom.xml')
  assert.equal(rows[2].packaging, 'jar')
  // 旧实现是模块下拉：回归断言不允许再有 select 语义（只返回树行）
  assert.ok(Array.isArray(rows))
})

/**
 * 造一个模块（只写测试关心的字段）。
 * @param dir - 模块目录。
 * @param overrides - 覆盖字段。
 * @returns MavenModuleInfo 形状的对象。
 */
function moduleInfo(dir, overrides = {}) {
  return {
    dir,
    artifactId: dir === '' ? 'root' : dir.split('/').pop(),
    packaging: 'jar',
    modules: [],
    profiles: [],
    plugins: [],
    repositories: [],
    dependencies: [],
    ...overrides,
  }
}

/**
 * 把树拍平成 `[dir, depth]`（用于「每个模块恰好一次」断言）。
 * @param nodes - 顶层节点。
 * @returns 扁平行。
 */
function flatten(nodes) {
  return nodes.flatMap((node) => [[node.dir, node.depth], ...flatten(node.children)])
}

check('★ 票 01：声明优先（父声明非同名目录 services/user-service 也挂对，含 ../x）', () => {
  const tree = moduleTree([
    moduleInfo('', { packaging: 'pom', modules: ['services/user-service'] }),
    moduleInfo('services'),
    moduleInfo('services/user-service', { artifactId: 'user-service' }),
    moduleInfo('apps', { modules: ['../libs/core'] }),
    moduleInfo('libs'),
    moduleInfo('libs/core', { artifactId: 'core' }),
  ])
  assert.equal(tree.length, 1, '有根 pom 时只有一棵项目树')
  assert.equal(tree[0].dir, '')
  assert.equal(tree[0].depth, 0)
  assert.deepEqual(
    tree[0].children.map((node) => node.dir),
    ['services', 'services/user-service', 'apps', 'libs'],
    '根下面是 host 顺序：被声明的 user-service 直接挂在根下（声明优先于目录嵌套）',
  )
  const userService = tree[0].children.find((node) => node.dir === 'services/user-service')
  assert.ok(userService, '被声明的 user-service 是根的子节点')
  assert.equal(userService.depth, 1)
  assert.deepEqual(
    tree[0].children.find((node) => node.dir === 'services').children,
    [],
    '声明跑了先手：user-service 不会再被目录兜底挂到 services 下（每个模块只有一个父）',
  )
  const app = tree[0].children.find((node) => node.dir === 'apps')
  assert.ok(app, 'apps 模块存在')
  assert.deepEqual(
    app.children.map((node) => [node.dir, node.depth]),
    [['libs/core', 2]],
    '声明了 ../libs/core：normalize 后即使目录不在 apps 下，也挂在声明它的父 pom 下（不是 libs 下）',
  )
  assert.deepEqual(app.children[0].label, 'core')
  assert.deepEqual(
    tree[0].children.find((node) => node.dir === 'libs').children,
    [],
    '目录兜底不会把已被声明走的 core 再挂到 libs 下',
  )
})

check('★ 票 01：声明缺失回退目录前缀 root → order-service → order-service/api', () => {
  const tree = moduleTree([
    moduleInfo('', { packaging: 'pom' }),
    moduleInfo('order-service'),
    moduleInfo('order-service/api', { artifactId: 'order-api' }),
  ])
  assert.equal(tree.length, 1)
  assert.equal(tree[0].depth, 0)
  const order = tree[0].children[0]
  assert.equal(order.dir, 'order-service')
  assert.equal(order.depth, 1)
  assert.equal(order.label, 'order-service')
  assert.equal(order.title, 'order-service/pom.xml')
  assert.equal(order.children[0].dir, 'order-service/api')
  assert.equal(order.children[0].depth, 2)
  assert.equal(order.children[0].label, 'order-api')
})

check('★ 票 01：声明指向不存在的模块 → 不产生幽灵行，兄弟不受影响', () => {
  const tree = moduleTree([
    moduleInfo('', { packaging: 'pom', modules: ['missing', 'order-service'] }),
    moduleInfo('order-service'),
    moduleInfo('order-service/api'),
  ])
  assert.deepEqual(
    flatten(tree),
    [
      ['', 0],
      ['order-service', 1],
      ['order-service/api', 2],
    ],
    '声明了但目录不存在的 missing 不产生节点；order-service 仍正常',
  )
})

check('★ 票 01：声明成环 → 递归终止、每个模块恰好一次', () => {
  const tree = moduleTree([
    moduleInfo('a', { modules: ['../b'] }),
    moduleInfo('b', { modules: ['../a'] }),
    moduleInfo('c', { modules: ['.'] }),
  ])
  assert.deepEqual(
    flatten(tree),
    [
      ['a', 0],
      ['b', 1],
      ['c', 0],
    ],
    'a ↔ b 的环断开一条边；自声明 c 不产生自环',
  )
  const dirs = flatten(tree).map(([dir]) => dir)
  assert.equal(new Set(dirs).size, dirs.length, '每个模块恰好出现一次')
})

check('★ 票 01：多根（没有根 pom 时每个顶层 pom 各成一棵树，按目录名排序）', () => {
  const tree = moduleTree([moduleInfo('z-service'), moduleInfo('a-service'), moduleInfo('a-service/api')])
  assert.deepEqual(
    tree.map((node) => node.dir),
    ['a-service', 'z-service'],
    '没有根 pom：顶层模块各自成为项目节点（不再有「没有模块」空态）',
  )
  assert.deepEqual(
    flatten(tree),
    [
      ['a-service', 0],
      ['a-service/api', 1],
      ['z-service', 0],
    ],
  )
})

check('★ 票 01：空输入返回 [] 不抛；label/packaging 取自模块', () => {
  assert.deepEqual(moduleTree([]), [])
  const tree = moduleTree([moduleInfo('', { artifactId: 'demo', packaging: 'pom' })])
  assert.equal(tree[0].label, 'demo')
  assert.equal(tree[0].packaging, 'pom')
  assert.equal(tree[0].title, './pom.xml')
})

// 2026-12-08 用户对标 IDEA 的 Maven 工具窗：Repositories 重新回到分组枚举
// （IDEA 的树里就有 Lifecycle / Plugins / Repositories）。「空分组保留、不产出计数」不变。
check('★ 分组为四项、顺序固定、不产出计数/空标记', () => {
  assert.deepEqual(
    MAVEN_MODULE_GROUP_IDS,
    ['lifecycle', 'plugins', 'repositories', 'dependencies'],
    '顺序对齐 IDEA：Lifecycle → Plugins → Repositories → Dependencies',
  )
  assert.deepEqual(moduleGroups(), [
    { id: 'lifecycle' },
    { id: 'plugins' },
    { id: 'repositories' },
    { id: 'dependencies' },
  ])
  for (const group of moduleGroups()) {
    assert.deepEqual(Object.keys(group), ['id'], '组头行模型只有 id：不再有 count / empty')
  }
})

check('★ 票 02（本批口径）：Profiles 列表为空 → 整段不渲染（纯函数判定）', () => {
  assert.equal(profilesSectionVisible(0), false, '空列表必须整段消失（标题与提示一起）')
  assert.equal(profilesSectionVisible(1), true)
  assert.equal(profilesSectionVisible(3), true)
})

check('★ 票 02：选中口径 —— 非当前模块传 undefined 时 phaseRows / pluginRows 全部未选中', () => {
  assert.ok(
    phaseRows(['clean', 'package'], undefined).every((row) => row.selected === false),
    '当前模块不是它时，phase 不应残留旧选中',
  )
  const plugins = [
    { artifactId: 'spring-boot-maven-plugin', version: '3.3.5' },
    { groupId: 'com.x', artifactId: 'custom' },
  ]
  assert.ok(
    pluginRows(plugins, undefined).every((row) => row.selected === false),
    '当前模块不是它时，插件行也不应残留旧选中',
  )
  const selectedPhase = phaseRows(['clean', 'package'], 'package')
  assert.deepEqual(
    selectedPhase.map((row) => [row.label, row.selected]),
    [
      ['clean', false],
      ['package', true],
    ],
    '当前模块只高亮当前目标',
  )
  const selectedPlugin = pluginRows(plugins, 'com.x:custom')
  assert.deepEqual(
    selectedPlugin.map((row) => row.selected),
    [false, true],
  )
})

// devtools-ux-pass 票 02：上一批「Effective POM 面板状态机」被本批推翻 ——
// 结果不再落面板区块，改为**只读编辑器页签**（见 spec §B）。断言换成页签口径。
check('★ 票 02（本批口径）：Effective POM 页签标题带模块名（pom.xml (effective) 形态）', () => {
  assert.equal(effectivePomTabTitle(''), 'pom.xml (effective)', '根工程：标题就是 pom.xml (effective)')
  assert.equal(effectivePomTabTitle('order-service'), 'order-service/pom.xml (effective)')
  assert.equal(effectivePomTabTitle('order-service/api'), 'api/pom.xml (effective)', '多级目录取最后一段（页签条窄）')
  assert.equal(effectivePomTabTitle('order-service\\api\\'), 'api/pom.xml (effective)', '反斜杠/尾斜杠归一')
  assert.equal(effectivePomTabTitle('./order-service'), 'order-service/pom.xml (effective)')
})

check('★ 票 02（本批口径）：页签只读 + XML 语言 + multiple（每模块一个新页签）', () => {
  assert.equal(EFFECTIVE_POM_READ_ONLY, true, '页签正文永远不可编辑（只渲染 CodeBlock）')
  assert.equal(EFFECTIVE_POM_LANGUAGE, 'xml', 'spec §B：语言设为 XML')
  assert.equal(EFFECTIVE_POM_TAB_KIND, 'maven-effective-pom')
  assert.equal(EFFECTIVE_POM_TAB_ID, '@zhangzhian/dsh-ide-build-maven:effective-pom')
  const definition = effectivePomTabTypeDefinition()
  assert.equal(definition.id, EFFECTIVE_POM_TAB_ID)
  assert.equal(definition.kind, EFFECTIVE_POM_TAB_KIND)
  assert.equal(definition.multiple, true, '每个模块右键一次要开自己的页签，不互相顶掉')
  assert.equal(definition.keepMounted, true, '切页签不能重跑一次 help:effective-pom')
  assert.equal(typeof definition.title, 'function')
})

check('★ 票 02（本批口径）：页签导航参数（模块目录）的结构解析', () => {
  assert.equal(moduleDirOfEffectivePomParams({ moduleDir: 'order-service' }), 'order-service')
  assert.equal(moduleDirOfEffectivePomParams({ moduleDir: '' }), '', '根工程是空串')
  assert.equal(moduleDirOfEffectivePomParams(undefined), undefined)
  assert.equal(moduleDirOfEffectivePomParams(null), undefined)
  assert.equal(moduleDirOfEffectivePomParams('order-service'), undefined, '不是对象也安全')
  assert.equal(moduleDirOfEffectivePomParams({ moduleDir: 3 }), undefined)
})

check('★ 票 02（本批口径）：右键菜单 → openTab(模块目录)；右栏不可用时返回 false', () => {
  installEffectivePomOpener(undefined)
  assert.equal(effectivePomTabAvailable(), false, '没装右栏壳时能力不可用')
  assert.equal(openEffectivePomTab('order-service'), false, '不可用时返回 false（调用方给可读提示）')

  const calls = []
  installEffectivePomOpener({
    openTab(kind, options) {
      calls.push([kind, options])
    },
  })
  assert.equal(effectivePomTabAvailable(), true)
  assert.equal(openEffectivePomTab('order-service'), true)
  assert.deepEqual(calls, [[EFFECTIVE_POM_TAB_KIND, { params: { moduleDir: 'order-service' } }]])
  installEffectivePomOpener(undefined)
  assert.equal(effectivePomTabAvailable(), false, '卸载后能力一起消失（热重载/停用）')
})

check('★ 依赖行按 IDEA 口径显示：坐标一串 + scope 只做尾巴，不再有 chip / 过滤', () => {
  assert.equal(
    dependencyCoordinate({ groupId: 'com.a', artifactId: 'lib', version: '1.2' }),
    'com.a:lib:1.2',
    '有版本：g:a:v 一整串',
  )
  assert.equal(
    dependencyCoordinate({ groupId: 'com.a', artifactId: 'lib', version: '' }),
    'com.a:lib',
    '本地 pom 解析不到版本时只显示 g:a（等 dependency:tree 补）',
  )
  assert.equal(
    dependencyCoordinate({ groupId: 'com.a', artifactId: 'lib', version: '${revision}' }),
    'com.a:lib',
    '未展开的 ${revision} 不贴进坐标（比不写版本更让人困惑）',
  )
  assert.equal(dependencyVersionKnown({ version: '${revision}' }), false, '占位符版本不能拿去下载')
  assert.equal(dependencyVersionKnown({ version: '' }), false, '空版本不能拿去下载')
  assert.equal(dependencyVersionKnown({ version: '1.2' }), true)
})

check('★ 票 16：依赖 key 与下载状态机（idle→loading→done/error）', () => {
  assert.equal(dependencyKey({ groupId: 'com.a', artifactId: 'lib', version: '1.2' }), 'com.a:lib:1.2')
  assert.deepEqual(downloadStatus({ kind: 'idle' }, { type: 'start' }), { kind: 'loading' })
  assert.deepEqual(downloadStatus({ kind: 'loading' }, { type: 'done' }), { kind: 'done' })
  assert.deepEqual(downloadStatus({ kind: 'loading' }, { type: 'error', message: 'offline' }), {
    kind: 'error',
    message: 'offline',
  })
})

check('★ B7-02：IDEA 式 Profiles 行（整行可点、默认弱化 chip、停用弱化 chip）', () => {
  const rows = profileRows(
    [
      ['prod', true],
      ['dev', false],
    ],
    new Set(['dev']),
    new Set(['prod']),
  )
  assert.deepEqual(
    rows.map((row) => [row.id, row.checked, row.chip]),
    [
      ['dev', true, undefined],
      ['prod', false, 'disabled'],
    ],
    '选中 dev；activeByDefault 的 prod 被显式停用 → disabled chip',
  )
  const defaultActive = profileRows([['prod', true]], new Set(), new Set())
  assert.equal(defaultActive[0].checked, true, 'activeByDefault 未停用时默认勾选')
  assert.equal(defaultActive[0].chip, 'default', '默认激活用弱化 chip')
  assert.equal(defaultActive[0].defaultActive, true)
})

check('★ B7-02：Lifecycle / Plugins 行（选中态 + 弱化 meta）', () => {
  const phases = phaseRows(['clean', 'package'], 'package')
  assert.deepEqual(
    phases.map((row) => [row.label, row.selected]),
    [
      ['clean', false],
      ['package', true],
    ],
  )
  const plugins = pluginRows(
    [{ artifactId: 'spring-boot-maven-plugin', version: '3.3.5' }, { groupId: 'com.x', artifactId: 'custom' }],
    'com.x:custom',
  )
  assert.equal(plugins[0].meta, '3.3.5')
  assert.equal(plugins[0].selected, false)
  assert.equal(plugins[1].label, 'custom')
  assert.equal(plugins[1].selected, true)
})

// ───────────────────────── 票 03：依赖树 ─────────────────────────

/** 一段 `mvn dependency:tree` 顺序输出（模块自身 depth 0，直接依赖 depth 1）。 */
function dependencyNodes() {
  return [
    { depth: 0, groupId: 'com.shop', artifactId: 'order-service', version: '1', type: 'jar' },
    { depth: 1, groupId: 'org.springframework', artifactId: 'spring-web', version: '6.1.14', type: 'jar', scope: 'compile' },
    { depth: 2, groupId: 'org.springframework', artifactId: 'spring-core', version: '6.1.14', type: 'jar', scope: 'compile' },
    { depth: 1, groupId: 'com.h2database', artifactId: 'h2', version: '2.2.224', type: 'jar', scope: 'runtime' },
  ]
}

check('★ 票 03：dependencyRows 按 depth 嵌套；默认折叠，展开一层才见下一层', () => {
  const nodes = dependencyNodes()
  const rootKey = 'com.shop:order-service'
  const springWebKey = `${rootKey}>org.springframework:spring-web`

  // 展开集合为空 = 只看见顶层（直接依赖），不把整棵传递依赖铺开。
  assert.deepEqual(
    dependencyRows(nodes, new Set()).map((row) => [row.node.artifactId, row.depth, row.hasChildren, row.collapsed]),
    [['order-service', 0, true, true]],
    '默认只显示根行，且是折叠的',
  )

  const firstLayer = dependencyRows(nodes, new Set([rootKey]))
  assert.deepEqual(
    firstLayer.map((row) => [row.node.artifactId, row.depth, row.hasChildren, row.collapsed]),
    [
      ['order-service', 0, true, false],
      ['spring-web', 1, true, true],
      ['h2', 1, false, true],
    ],
    '展开根 → 只多出第一层；spring-web 仍折叠，h2 是叶子',
  )

  assert.deepEqual(
    dependencyRows(nodes, new Set([rootKey, springWebKey])).map((row) => [row.node.artifactId, row.depth]),
    [
      ['order-service', 0],
      ['spring-web', 1],
      ['spring-core', 2],
      ['h2', 1],
    ],
    '再展开 spring-web 才看到 spring-core（深度优先前序）',
  )
  // 有更深后继 ≠ 后面还有行：h2 后面没有更深节点，所以不是父行。
  const all = dependencyRows(nodes, new Set([rootKey, springWebKey]))
  assert.equal(all.find((row) => row.node.artifactId === 'h2')?.hasChildren, false)
})

check('★ 票 03：折叠一行 → 只隐藏它自己的子树，同层兄弟照常可见', () => {
  const nodes = dependencyNodes()
  const rootKey = 'com.shop:order-service'
  const springWebKey = `${rootKey}>org.springframework:spring-web`

  // 展开根、不展开 spring-web：spring-core 不可见，h2 这个同层兄弟仍可见。
  assert.deepEqual(
    dependencyRows(nodes, new Set([rootKey])).map((row) => [row.node.artifactId, row.collapsed]),
    [
      ['order-service', false],
      ['spring-web', true],
      ['h2', true],
    ],
    'spring-web 折叠 → spring-core 隐藏；h2 是叶子照常可见',
  )
  // 把 spring-web 从展开集合移除（= 折叠）不会影响根。
  assert.deepEqual(
    dependencyRows(nodes, new Set([rootKey, springWebKey])).map((row) => row.node.artifactId),
    ['order-service', 'spring-web', 'spring-core', 'h2'],
    '展开两层时子孙可见',
  )
})

check('★ 票 03：同名坐标挂在不同父下 → 展开 key 不串味', () => {
  const nodes = [
    { depth: 0, groupId: 'g', artifactId: 'root', version: '1' },
    { depth: 1, groupId: 'g', artifactId: 'a', version: '1' },
    { depth: 2, groupId: 'g', artifactId: 'shared', version: '1' },
    { depth: 1, groupId: 'g', artifactId: 'b', version: '1' },
    { depth: 2, groupId: 'g', artifactId: 'shared', version: '1' },
  ]
  const rootKey = 'g:root'
  const aKey = `${rootKey}>g:a`
  const bKey = `${rootKey}>g:b`
  // 展开根 + a（b 保持折叠）：只看得见 a 下的 shared。
  assert.deepEqual(
    dependencyRows(nodes, new Set([rootKey, aKey])).map((row) => row.node.artifactId),
    ['root', 'a', 'shared', 'b'],
    '展开 a 只显示它自己的 shared；b 折叠，b 下的 shared 不出现',
  )
  // 再展开 b：两个 shared 同时可见，但 key 不同（折叠互不影响）。
  const both = dependencyRows(nodes, new Set([rootKey, aKey, bKey])).filter(
    (row) => row.node.artifactId === 'shared',
  )
  assert.equal(both.length, 2)
  assert.notEqual(both[0].key, both[1].key, '两个 shared 的展开 key 必须不同')
})

check('★ 票 03 两段式：没请求 → direct（只显示本地直接依赖）；展开直接依赖 → needs-tree', () => {
  const base = { treeLoaded: false, loading: false, queued: [], dir: 'order-service' }
  assert.deepEqual(
    dependencyLoadDecision({ ...base, requested: false }),
    { kind: 'direct' },
    '展开 Dependencies 只显示直接依赖，零 Maven 调用',
  )
  assert.deepEqual(
    dependencyLoadDecision({ ...base, requested: true }),
    { kind: 'needs-tree' },
    '展开了某条直接依赖才需要跑一次 dependency:tree',
  )
})

check('★ 票 03 两段式：缓存 / 在飞 / 排队（第 N 位）优先于请求', () => {
  assert.deepEqual(
    dependencyLoadDecision({ treeLoaded: true, loading: false, queued: [], dir: 'a', requested: true }),
    { kind: 'cached' },
    '内存里已有树 → 命中缓存，不再请求',
  )
  assert.deepEqual(
    dependencyLoadDecision({ treeLoaded: false, loading: true, queued: [], dir: 'a', requested: true }),
    { kind: 'loading' },
    '本模块正在跑',
  )
  assert.deepEqual(
    dependencyLoadDecision({
      treeLoaded: false,
      loading: false,
      queued: ['b', 'a'],
      dir: 'a',
      requested: true,
    }),
    { kind: 'queued', position: 2 },
    '排队位次从 1 开始（第 2 位 = 前面还有一个在等）',
  )
})

check('★ 票 03 队列：每模块一个任务 + 单一 FIFO；第二个模块排队而不是丢弃', () => {
  assert.deepEqual(EMPTY_DEPENDENCY_QUEUE, { pending: [] })
  const first = dependencyQueueEnqueue(EMPTY_DEPENDENCY_QUEUE, 'order-service')
  assert.equal(first.action, 'start', '队列空闲 → 立刻跑第一个模块')
  assert.deepEqual(first.queue, { running: 'order-service', pending: [] })

  const second = dependencyQueueEnqueue(first.queue, 'common')
  assert.equal(second.action, 'queued', '前一个在跑 → 第二个进队列（不再显示「忙」后被丢弃）')
  assert.equal(dependencyQueuePosition(second.queue, 'common'), 1, '队列第一个 = 第 1 位')
  const third = dependencyQueueEnqueue(second.queue, 'user-service')
  assert.equal(dependencyQueuePosition(third.queue, 'user-service'), 2)

  // 重复展开同一个模块：不重复入队。
  assert.equal(dependencyQueueEnqueue(third.queue, 'common').action, 'ignore')
  assert.equal(dependencyQueueEnqueue(third.queue, 'order-service').action, 'ignore')

  const finishedFirst = dependencyQueueFinish(third.queue)
  assert.equal(finishedFirst.next, 'common', '前一个结束 → 自动开始队列里的下一个（无需再点）')
  assert.deepEqual(finishedFirst.queue, { running: 'common', pending: ['user-service'] })
  const finishedSecond = dependencyQueueFinish(finishedFirst.queue)
  assert.equal(finishedSecond.next, 'user-service')
  const finishedThird = dependencyQueueFinish(finishedSecond.queue)
  assert.deepEqual(finishedThird, { queue: { pending: [] }, next: undefined }, '空队列不会凭空启动')

  assert.deepEqual(dependencyQueueClear(), { pending: [] }, 'Reload 清空等待表')
})

check('★ 票 03 合并：只有直接依赖时标 direct；树回来后 depth 1 对上声明 → 保留树的传递子树', () => {
  const direct = [
    { groupId: 'org.springframework', artifactId: 'spring-web', version: '6.1.14', scope: 'compile' },
    { groupId: 'com.h2database', artifactId: 'h2', version: '2.2.224' },
    { groupId: 'com.acme', artifactId: 'internal-lib' },
  ]
  const directOnly = mergeDependencyRows({ direct })
  assert.deepEqual(
    directOnly.map((node) => [node.groupId, node.artifactId, node.version, node.depth, node.direct]),
    [
      ['org.springframework', 'spring-web', '6.1.14', 1, true],
      ['com.h2database', 'h2', '2.2.224', 1, true],
      // 版本由 BOM/父 pom 管、本地解析不到：空串（UI 不渲染版本 chip，等 tree 补）
      ['com.acme', 'internal-lib', '', 1, true],
    ],
    '第一段：本地 pom 的直接依赖立刻成行（depth 1、全标 direct），零 Maven',
  )

  const tree = [
    { depth: 0, groupId: 'com.shop', artifactId: 'order-service', version: '1' },
    { depth: 1, groupId: 'org.springframework', artifactId: 'spring-web', version: '6.1.14' },
    { depth: 2, groupId: 'org.springframework', artifactId: 'spring-core', version: '6.1.14' },
    { depth: 1, groupId: 'com.h2database', artifactId: 'h2', version: '2.2.224' },
  ]
  const merged = mergeDependencyRows({ direct, tree })
  assert.deepEqual(
    merged.map((node) => [node.artifactId, node.depth, node.direct === true]),
    [
      ['order-service', 0, false],
      ['spring-web', 1, true],
      ['spring-core', 2, false],
      ['h2', 1, true],
      // 本地声明了但 Maven 没输出的（optional / 解析失败的边角）补在末尾：
      // 用户看得见自己声明的东西，而不是凭 Maven 静默吞掉。
      ['internal-lib', 1, true],
    ],
    '树行保持原序；depth 1 对上声明标 direct；缺的补在末尾',
  )
})

check('★ 票 03：树未加载时直接依赖行画 chevron（第二段入口）；加载后只对真有子节点画', () => {
  const directRows = mergeDependencyRows({
    direct: [{ groupId: 'g', artifactId: 'a', version: '1' }, { groupId: 'g', artifactId: 'b' }],
  })
  const pending = dependencyRows(directRows, new Set(), { treeLoaded: false })
  assert.deepEqual(
    pending.map((row) => [row.node.artifactId, row.hasChildren, row.collapsed]),
    [
      ['a', true, true],
      ['b', true, true],
    ],
    '树还没加载：每一条直接依赖都可以点开加载传递依赖（默认折叠、箭头朝右）',
  )
  assert.deepEqual(
    dependencyRows(directRows, new Set(['g:a']), { treeLoaded: false }).map((row) => [
      row.node.artifactId,
      row.collapsed,
    ]),
    [
      ['a', false],
      ['b', true],
    ],
    '用户点了 a 的 chevron → 只把 a 记成已展开（树回来时只打开这一层）',
  )

  const tree = [
    { depth: 0, groupId: 'g', artifactId: 'root', version: '1' },
    { depth: 1, groupId: 'g', artifactId: 'a', version: '1', direct: true },
    { depth: 2, groupId: 'g', artifactId: 'a-child', version: '1' },
    { depth: 1, groupId: 'g', artifactId: 'b', version: '1', direct: true },
  ]
  const loaded = dependencyRows(tree.filter((node) => node.depth > 0), new Set(), { treeLoaded: true })
  assert.deepEqual(
    loaded.map((row) => [row.node.artifactId, row.hasChildren]),
    [
      ['a', true],
      ['b', false],
    ],
    '加载后默认全部折叠：a 有真实子节点才画 chevron，a-child 不铺出来',
  )
  assert.deepEqual(
    dependencyRows(tree.filter((node) => node.depth > 0), new Set(['g:a']), { treeLoaded: true }).map(
      (row) => row.node.artifactId,
    ),
    ['a', 'a-child', 'b'],
    '只展开用户点的那一行 → 只多出它自己的下一层',
  )
})

check('★ 票 03 虚拟化：固定行高，只产出视口 ± 缓冲的区间（越界自动夹取）', () => {
  assert.equal(DEPENDENCY_ROW_HEIGHT, 22, '行高常量必须与 CSS 的 22px 一致')
  assert.deepEqual(
    visibleDependencyWindow({ total: 400, scrollTop: 0, viewportHeight: 220 }),
    { start: 0, end: 16 },
    '顶部：10 行视口 + 6 行缓冲，不渲染全部 400 行',
  )
  assert.deepEqual(
    visibleDependencyWindow({ total: 400, scrollTop: 2200, viewportHeight: 220 }),
    { start: 94, end: 116 },
    '中部：100 行处起算，上下各 6 行缓冲',
  )
  assert.deepEqual(
    visibleDependencyWindow({ total: 12, scrollTop: 0, viewportHeight: 220 }),
    { start: 0, end: 12 },
    '总行数不够一个视口时全部渲染（end 夹到 total）',
  )
  assert.deepEqual(visibleDependencyWindow({ total: 0, scrollTop: 0, viewportHeight: 0 }), { start: 0, end: 0 })
  assert.deepEqual(
    visibleDependencyWindow({ total: 30, scrollTop: -100, viewportHeight: 44 }),
    { start: 0, end: 8 },
    '负 scrollTop / 小视口都有下界，start <= end',
  )
})

check('★ 票 03：展开集合存模块级 Map（键 sessionId，不落 localStorage）；Reload 只清依赖路径', () => {
  const empty = emptyCollapseState()
  assert.equal(dependencyExpansionOf(empty, 'order-service').size, 0)
  const expanded = expandDependencyRow(empty, 'order-service', 'g:a')
  assert.deepEqual([...dependencyExpansionOf(expanded, 'order-service')], ['g:a'])
  assert.equal(expandDependencyRow(expanded, 'order-service', 'g:a'), expanded, '重复展开是幂等的')
  assert.equal(dependencyExpansionOf(expanded, 'other-module').size, 0, '模块之间不串味')
  const toggledBack = toggleDependencyExpansion(expanded, 'order-service', 'g:a')
  assert.equal(dependencyExpansionOf(toggledBack, 'order-service').size, 0, '再点一次折叠')

  // 04 会复用 modules/groups 两栏：Reload 清依赖路径时不能把它们也清掉。
  saveCollapseState('session-a', {
    ...expanded,
    modules: new Set(['order-service']),
    groups: new Set(['order-service\u0000lifecycle']),
  })
  assert.deepEqual([...collapseStateOf('session-a').modules], ['order-service'])
  assert.equal(collapseStateOf('session-b').dependencies.size, 0, '不同会话不共享')
  const cleared = clearDependencyExpansion(collapseStateOf('session-a'))
  assert.equal(cleared.dependencies.size, 0, 'Reload 清依赖展开状态')
  assert.deepEqual([...cleared.modules], ['order-service'], '模块折叠保留（04 的持久化字段不被误清）')
  assert.deepEqual([...cleared.groups], ['order-service\u0000lifecycle'])
})

// ───────────────────────── 票 05：工具栏 / Skip Tests / 状态条 ─────────────────────────

check('★ 票 05：Skip Tests 打开时 test 行弱化（不隐藏），其它行不受影响', () => {
  const rows = phaseRows(['clean', 'test', 'package'], undefined, { skipTests: true })
  assert.deepEqual(
    rows.map((row) => [row.label, row.muted === true]),
    [
      ['clean', false],
      ['test', true],
      ['package', false],
    ],
    'test 行仍在列表里，只是 muted',
  )
  assert.equal(phaseRows(['clean', 'test'], undefined).find((row) => row.label === 'test').muted, undefined, '关闭时不再弱化')
  assert.equal(phaseRows(['test'], 'test', { skipTests: true })[0].selected, true, '弱化不影响选中口径')
})

// ───────────────────────── 票 04：折叠持久化 / 首次展开 ─────────────────────────

check('★ 票 04：moduleChain 找到根 → 选中模块整条链；找不到返回 []', () => {
  const tree = moduleTree([
    moduleInfo('', { packaging: 'pom', modules: ['services/user-service'] }),
    moduleInfo('services'),
    moduleInfo('services/user-service', { artifactId: 'user-service' }),
  ])
  assert.deepEqual(moduleChain(tree, 'services/user-service'), ['', 'services/user-service'], '声明父是根，链不含同目录的 services')
  assert.deepEqual(moduleChain(tree, ''), [''])
  assert.deepEqual(moduleChain(tree, 'missing'), [], '找不到也不抛')
})

check('★ 票 04：首次打开只展开「根 → 选中模块」链 + 该模块 Lifecycle；其它折叠', () => {
  const tree = moduleTree([
    moduleInfo('', { packaging: 'pom' }),
    moduleInfo('order-service'),
    moduleInfo('order-service/api', { artifactId: 'order-api' }),
    moduleInfo('other'),
  ])
  const state = initialCollapseState(tree, 'order-service/api')
  assert.equal(moduleExpanded(state, ''), true, '根展开')
  assert.equal(moduleExpanded(state, 'order-service'), true, '祖先展开')
  assert.equal(moduleExpanded(state, 'order-service/api'), true, '选中模块展开')
  assert.equal(moduleExpanded(state, 'other'), false, '不在链上的模块折叠')
  assert.equal(moduleExpanded(state, 'order-service/api'), true)
  assert.equal(
    groupExpanded(state, moduleGroupKey('order-service/api', 'lifecycle')),
    true,
    '选中模块的 Lifecycle 展开',
  )
  assert.equal(
    groupExpanded(state, moduleGroupKey('order-service/api', 'plugins')),
    false,
    '同一模块其它分组折叠',
  )
  assert.equal(groupExpanded(state, moduleGroupKey('', 'lifecycle')), false, '祖先模块的分组不展开')
  assert.equal(state.dependencies.size, 0, '不含依赖折叠')
})

check('★ 票 04：没有合适的选中模块 → 退化展开所有顶层节点，不抛错', () => {
  const tree = moduleTree([moduleInfo('a-service'), moduleInfo('b-service')])
  const state = initialCollapseState(tree, 'missing')
  assert.equal(moduleExpanded(state, 'a-service'), true)
  assert.equal(moduleExpanded(state, 'b-service'), true)
  assert.equal(groupExpanded(state, moduleGroupKey('a-service', 'lifecycle')), false, '只展开根（模块），不擅自展开分组')
  assert.deepEqual(initialCollapseState([], '').modules.size, 0, '空树退化为空状态、不抛')
})

check('★ 票 04：模块 / 分组折叠切换与展开 helper（模块级 Map 持久化）', () => {
  let state = emptyCollapseState()
  assert.equal(moduleExpanded(state, 'order-service'), true, '缺省展开')
  state = toggleModuleCollapse(state, 'order-service')
  assert.equal(moduleExpanded(state, 'order-service'), false, '再点折叠')
  state = toggleModuleCollapse(state, 'order-service')
  assert.equal(moduleExpanded(state, 'order-service'), true, '再点展开')

  const key = moduleGroupKey('order-service', 'dependencies')
  state = toggleGroupCollapse(state, key)
  assert.equal(groupExpanded(state, key), false)
  assert.equal(groupExpanded(state, moduleGroupKey('order-service', 'plugins')), true, '分组之间不串味')
  state = toggleGroupCollapse(state, key)
  assert.equal(groupExpanded(state, key), true)

  const collapsed = toggleModuleCollapse(emptyCollapseState(), 'order-service')
  assert.equal(moduleExpanded(expandModule(collapsed, 'order-service'), 'order-service'), true, '单击选中会展开该模块')
  const expanded = emptyCollapseState()
  assert.equal(expandModule(expanded, 'order-service'), expanded, '已展开时原样返回（不白改引用）')
})

check('★ 票 04：折叠状态存模块级 Map（键 sessionId）；hasCollapseState 区分首次打开', () => {
  assert.equal(hasCollapseState('t04-session-cold'), false, '首次打开：还没有保存状态')
  const state = {
    ...emptyCollapseState(),
    modules: new Set(['order-service']),
    groups: new Set([moduleGroupKey('order-service', 'lifecycle')]),
  }
  saveCollapseState('t04-session-warm', state)
  assert.equal(hasCollapseState('t04-session-warm'), true)
  assert.deepEqual([...collapseStateOf('t04-session-warm').modules], ['order-service'])
  assert.deepEqual([...collapseStateOf('t04-session-warm').groups], ['order-service\u0000lifecycle'])
  assert.equal(hasCollapseState('t04-session-other'), false, '跨会话不串味')
})

check('★ 票 06：模块坐标 g:a:v（父链继承 groupId/version，artifactId 缺失用目录名）', () => {
  assert.equal(moduleCoordinate({ groupId: 'com.shop', artifactId: 'order', version: '1.2' }, 'order'), 'com.shop:order:1.2')
  assert.equal(
    moduleCoordinate({ artifactId: 'child' }, 'svc/child', { groupId: 'com.shop', version: '1.0' }),
    'com.shop:child:1.0',
    '子模块继承父 pom 的 groupId / version',
  )
  assert.equal(moduleCoordinate({}, 'svc/child'), ':child:', 'artifactId 缺失时用目录名兜底')
})

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
