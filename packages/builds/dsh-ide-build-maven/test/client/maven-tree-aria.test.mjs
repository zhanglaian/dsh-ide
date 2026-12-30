/**
 * Maven 模块树的 **APG tree 结构 / 键盘可达 SSR 断言**（B10 非阻塞遗留 #1/#2）。
 *
 * 为什么 SSR 而不是真浏览器：仓库客户端测试零依赖（没有 jsdom）。结构（谁带
 * `role=treeitem`、`aria-selected`/`aria-expanded`/`aria-level`、整棵树只有一个
 * `tabIndex=0`、行内按钮是否退出 Tab 序列）在服务端渲染的 markup 里就能钉死；
 * 「按键真的把焦点挪到哪一行」由纯函数 `maven-tree-nav.test.mjs` 覆盖；
 * 真实浏览器 / 读屏的播报属于人工验收项。
 *
 * 平台 primitives 在 Node 侧是种子模块（本机 node_modules 里那份只有产物、不带
 * 传递依赖），先用 resolve 钩子把它指到桩，再动态 import 被测模块（同
 * `dsh-ide-files/test/client/class-source.test.mjs` 的做法）。
 *
 * 跑法：`npm test`（脚本先把客户端编译到 `.scratch/client/`）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { register } from 'node:module'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const stubUrl = new URL('./platform-primitives-stub.mjs', import.meta.url).href
register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function resolve(specifier, context, nextResolve) {\n' +
        "  if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {\n" +
        `    return { url: ${JSON.stringify(stubUrl)}, shortCircuit: true }\n` +
        '  }\n' +
        '  return nextResolve(specifier, context)\n' +
        '}\n',
    ),
)

const { MavenTreeView } = await import('../../.scratch/client/client/maven-pane.js')
const { emptyCollapseState, moduleTree } = await import('../../.scratch/client/client/maven-view.js')

/**
 * 造一个模块（只写测试关心的字段）。
 * @param dir - 模块目录。
 * @param overrides - 覆盖字段。
 * @returns MavenModuleInfo 形状的对象。
 */
function moduleInfo(dir, overrides = {}) {
  return {
    dir,
    artifactId: dir === '' ? 'root' : dir,
    packaging: dir === '' ? 'pom' : 'jar',
    modules: [],
    profiles: [],
    plugins: [],
    repositories: [],
    dependencies: [],
    ...overrides,
  }
}

/**
 * 造一棵「根 → svc」的树：根声明 svc；svc 带一个直接依赖和一个插件。
 * @returns 模块树节点。
 */
function demoTree() {
  return moduleTree([
    moduleInfo('', { modules: ['svc'] }),
    moduleInfo('svc', {
      dependencies: [{ groupId: 'com.acme', artifactId: 'lib-a', version: '1.0' }],
      plugins: [{ artifactId: 'spring-boot-maven-plugin', version: '3.3.5' }],
    }),
  ])
}

/** 默认空回调（结构断言不触发交互）。 */
const noop = () => undefined

/**
 * 渲染一次 MavenTreeView。
 * @param overrides - 覆盖字段（依赖树加载结果等）。
 * @returns SSR markup。
 */
function renderTree(overrides = {}) {
  return renderToStaticMarkup(
    createElement(MavenTreeView, {
      moduleNodes: demoTree(),
      lifecycle: ['clean', 'package'],
      collapse: emptyCollapseState(),
      deps: {},
      depQueue: { pending: [] },
      downloads: {},
      selectedDir: 'svc',
      selectedGoal: 'package',
      skipTests: false,
      onSelectModule: noop,
      onToggleModule: noop,
      onToggleGroup: noop,
      onSelectGoal: noop,
      onRunGoal: noop,
      onRequestTree: noop,
      onToggleDep: noop,
      onJumpDependency: noop,
      onDownloadDependency: noop,
      onModuleMenu: noop,
      ...overrides,
    }),
  )
}

/**
 * 造一个已加载的依赖树（`dependency:tree` 顺序输出；模块自身 depth 0）。
 * @returns `dependency-loader` 的 ready 条目。
 */
function readyDeps() {
  return {
    svc: {
      kind: 'ready',
      tree: [
        { depth: 0, groupId: 'com.acme', artifactId: 'svc', version: '0.1', type: 'jar', scope: 'compile' },
        { depth: 1, groupId: 'com.acme', artifactId: 'lib-a', version: '1.0', type: 'jar', scope: 'test' },
        { depth: 2, groupId: 'com.acme', artifactId: 'lib-b', version: '2.0', type: 'jar', scope: 'compile' },
        { depth: 3, groupId: 'com.acme', artifactId: 'lib-c', version: '3.0', type: 'jar', scope: 'compile' },
      ],
    },
  }
}

/**
 * 取所有 treeitem 的开始标签。
 * @param markup - SSR markup。
 * @returns 开始标签数组。
 */
function treeItemTags(markup) {
  return markup.match(/<div\b[^>]*\brole="treeitem"[^>]*>/g) ?? []
}

test('树容器是 role=tree、单选的（aria-multiselectable=false）', () => {
  const markup = renderTree()
  assert.match(markup, /<div[^>]*class="dsh-maven-tree"[^>]*role="tree"/, '树容器必须有 role="tree"')
  assert.match(markup, /role="tree"[^>]*aria-multiselectable="false"/, 'Maven 树是单选（一次一个模块/目标）')
  assert.match(markup, /aria-label="[^"]+"/, '树要有可读名字（读屏播报「模块，树」）')
})

test('★ 每一行本身是 treeitem（div），不是行内 button；都有 aria-level / aria-selected', () => {
  const markup = renderTree()
  const items = treeItemTags(markup)
  assert.ok(items.length > 0, '一棵有行的树必须渲染出 treeitem')
  // B10 遗留 #2 的判定：role=treeitem 不能挂在行内 button 上。
  assert.equal(
    (markup.match(/role="treeitem"/g) ?? []).length,
    items.length,
    'role="treeitem" 只允许出现在行元素（div）上 —— 挂在行内 button 上就是旧形状',
  )
  for (const tag of items) {
    assert.match(tag, /aria-level="\d+"/, `treeitem 缺 aria-level：${tag}`)
    assert.match(tag, /aria-selected="(true|false)"/, `treeitem 缺 aria-selected：${tag}`)
    assert.match(tag, /data-tree-key="/, `treeitem 缺 data-tree-key（键盘导航靠它定位）：${tag}`)
  }
})

test('★ roving tabindex：整棵树同一时刻只有一行 tabIndex=0', () => {
  const markup = renderTree()
  assert.equal((markup.match(/tabindex="0"/g) ?? []).length, 1, '整棵树只允许一个 Tab 入口（roving tabindex）')
  const tabbable = treeItemTags(markup).filter((tag) => /tabindex="0"/.test(tag))
  assert.equal(tabbable.length, 1, 'tabIndex=0 必须落在一行 treeitem 行元素上')
  // 初始焦点行 = 第一行（根模块），选中态在 svc 的 package goal 上（焦点移动/初始焦点不改选中）。
  assert.match(tabbable[0], /aria-level="1"/, '第一次进树落在第一行（根模块）')
  assert.match(markup, /aria-level="2"[^>]*aria-selected="false"/, '选了 goal 时模块行不再显示选中态（单选）')
  assert.match(markup, /aria-level="4"[^>]*aria-selected="true"[^>]*aria-label="package"/, '选中态落在 goal 行')
})

test('★ 单选：整棵树同一时刻只有一行 aria-selected=true（模块 / goal 不叠加）', () => {
  // 选了 goal（renderTree 默认 selectedGoal=package）→ 只有 goal 行是选中态。
  const withGoal = renderTree()
  assert.equal((withGoal.match(/aria-selected="true"/g) ?? []).length, 1, '选了 goal 后只允许一行选中')
  assert.equal((withGoal.match(/is-selected/g) ?? []).length, 1, '高亮 class 也只能出现一次（颜色不叠加）')
  assert.match(withGoal, /aria-level="4"[^>]*aria-selected="true"[^>]*aria-label="package"/, '选中的是 goal 行')
  // 没选 goal → 选中态回到模块行（单击模块的唯一高亮）。
  const moduleOnly = renderTree({ selectedGoal: undefined })
  assert.equal((moduleOnly.match(/aria-selected="true"/g) ?? []).length, 1, '没选 goal 时也只允许一行选中')
  assert.equal((moduleOnly.match(/is-selected/g) ?? []).length, 1, '没选 goal 时高亮 class 也只出现一次')
  assert.match(moduleOnly, /aria-level="2"[^>]*aria-selected="true"/, '没选 goal 时选中态在模块行')
})

test('★ 行内按钮全部退出 Tab 序列（tabIndex=-1），由行内键盘操作触达', () => {
  const markup = renderTree()
  const buttons = markup.match(/<button\b[^>]*>/g) ?? []
  assert.ok(buttons.length > 0, '树里应该有行内动作按钮（chevron / play / 下载）')
  for (const tag of buttons) {
    assert.match(tag, /tabindex="-1"/, `树行内按钮不能再单独进 Tab 序列：${tag}`)
    assert.doesNotMatch(tag, /role="treeitem"/, `treeitem 不能挂在行内 button 上：${tag}`)
  }
})

test('可展开行的树元信息：aria-expanded + 可读名字（模块 / 分组 / 依赖行）', () => {
  const markup = renderTree()
  // 模块行（depth 0/1 → aria-level 1/2）永远可展开（下面有分组）。
  for (const level of ['1', '2']) {
    const moduleTags = treeItemTags(markup).filter(
      (tag) => new RegExp(`aria-level="${level}"`).test(tag) && /class="dsh-maven-tree-node"/.test(tag),
    )
    assert.ok(moduleTags.length > 0, `aria-level="${level}" 的模块行必须存在`)
    for (const tag of moduleTags) assert.match(tag, /aria-expanded="true"/, `模块行缺 aria-expanded：${tag}`)
  }
  // 分组行：aria-expanded + 可读名字（分组标题，不靠内部 span 猜）。
  const groupTags = treeItemTags(markup).filter((tag) => /aria-label="(Lifecycle|Plugins|Dependencies)"/.test(tag))
  assert.ok(groupTags.length > 0, '分组行要有可读名字（Lifecycle / Plugins / Dependencies）')
  for (const tag of groupTags) assert.match(tag, /aria-expanded="true"/, `分组行缺 aria-expanded：${tag}`)
  // 依赖行（虚拟列表里的一行，pendingTree → 可展开）也要 aria-expanded + 坐标名。
  const depTags = treeItemTags(markup).filter((tag) => /data-tree-key="dep/.test(tag))
  assert.ok(depTags.length > 0, '直接依赖行必须渲染成 treeitem')
  for (const tag of depTags) {
    assert.match(tag, /aria-expanded="(true|false)"/, `可展开依赖行缺 aria-expanded：${tag}`)
    assert.match(tag, /aria-label="com\.acme:lib-a:1\.0"/, `依赖行要读坐标（g:a:v）：${tag}`)
  }
})

test('★ 依赖行按 IDEA 口径：g:a:v 一串 + library 图标，无 scope 过滤 / direct chip / scope 尾巴', () => {
  const markup = renderTree({ deps: readyDeps() })
  // 坐标一整串（版本不再拆成一个 chip）。
  assert.match(markup, />com\.acme:lib-a:1\.0</, '坐标要显示成 g:a:v 一整串')
  assert.match(markup, /aria-label="com\.acme:lib-a:1\.0"/, '读屏读坐标')
  // scope 不再显示成 `(test)` 之类的尾巴。
  assert.doesNotMatch(markup, /\(test\)|\(compile\)/, 'scope 尾巴已删除')
  assert.doesNotMatch(markup, /dsh-maven-dep-scope/)
  // 红框里删掉的两样东西不能回来。
  assert.doesNotMatch(markup, /dsh-maven-filter/, 'scope 过滤行已删除')
  assert.doesNotMatch(markup, /dsh-maven-chip is-direct/, 'direct chip 已删除')
  // 默认折叠：只看见直接依赖，传递依赖不铺出来。
  assert.doesNotMatch(markup, /com\.acme:lib-b:2\.0/, '树加载后默认不展开下一层')
  // 每条依赖前面一个 library 图标（IDEA 口径）。
  assert.match(markup, /class="dsh-maven-row-icon dsh-maven-dep-icon"[^>]*><svg/, '依赖行要有 library 图标')
})

test('★ 模块行不再显示 packaging chip（jar/pom）；加载状态画在行的 spinner 上而不是插说明行', () => {
  assert.doesNotMatch(renderTree(), /dsh-maven-chip is-muted">(?:jar|pom)</, '模块行不再渲染 jar/pom chip')
  const collapse = emptyCollapseState()
  const expanded = {
    ...collapse,
    dependencies: new Map([['svc', new Set(['com.acme:lib-a'])]]),
  }
  const markup = renderTree({
    collapse: expanded,
    deps: {},
    depQueue: { running: 'svc', pending: [] },
  })
  assert.match(markup, /class="dsh-maven-dep-spinner"[^>]*role="status"/, '加载中：用户点开的那一行显示 spinner')
  assert.doesNotMatch(markup, /dsh-maven-note[^>]*>正在跑/, '不再往树里插「正在跑」说明行')
})

test('★ 展开一层：只打开用户点的那一行，兄弟仍折叠', () => {
  const collapse = emptyCollapseState()
  const expanded = {
    ...collapse,
    dependencies: new Map([['svc', new Set(['com.acme:lib-a'])]]),
  }
  const markup = renderTree({ deps: readyDeps(), collapse: expanded })
  assert.match(markup, /com\.acme:lib-b:2\.0/, '展开了 lib-a → 它的下一层可见')
  assert.match(
    markup,
    /aria-expanded="true"[^>]*aria-label="com\.acme:lib-a:1\.0"/,
    '展开的行 aria-expanded=true',
  )
  assert.doesNotMatch(markup, /com\.acme:lib-c/, '更下一层不跟着展开')
})

test('phase / 插件行：treeitem 在行上，aria-selected 跟随选中目标', () => {
  const markup = renderTree()
  // svc 的 phase 行：depth 1 → aria-level 4；当前模块 + selectedGoal=package。
  assert.match(markup, /<div[^>]*role="treeitem"[^>]*aria-level="4"[^>]*aria-selected="true"[^>]*aria-label="package"/, '选中的 goal 行要 aria-selected=true')
  // 插件行（叶子）也在行上、有 aria-selected。
  assert.match(markup, /<div[^>]*role="treeitem"[^>]*aria-level="4"[^>]*aria-selected="false"[^>]*aria-label="spring-boot-maven-plugin"/, '插件行要挂在行元素上')
})

test('焦点可见：2px ring 画在行内容上且是 inset（不会被 overflow 裁掉）', () => {
  // CSS 在 styles.ts 的模板字符串里；这里做源码级断言（同 bundle.test.mjs 的源码审计口径）。
  const styles = readFileSync(new URL('../../src/client/styles.ts', import.meta.url), 'utf8')
  assert.match(styles, /\.dsh-maven-tree-node:focus-visible > \.dsh-maven-row/, 'treeitem 行内容的 focus ring 规则不能丢')
  assert.match(styles, /\.dsh-maven-tree-node:focus-visible > \.dsh-maven-group-row/, '分组行也要有 focus ring')
  assert.match(styles, /outline-offset: -2px/, 'ring 必须是 inset（-2px）：依赖虚拟列表/滚动容器会裁掉外扩的 ring')
  assert.match(styles, /\.dsh-maven-scroll\s*\{[\s\S]*?scroll-padding/, '滚动区要有 scroll-padding，聚焦行不被滚动边缘贴死')
  assert.match(styles, /\.dsh-maven-tree-node:focus-visible[\s\S]*?outline: none/, 'treeitem 自身不画 outline（否则框住整棵子树）')
})
