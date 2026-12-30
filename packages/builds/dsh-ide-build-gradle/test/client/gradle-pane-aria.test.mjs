/**
 * Gradle 工具窗的 **APG tree 结构断言**（IDEA 形状：一棵树）。
 *
 * 为什么 SSR 而不是真浏览器：仓库客户端测试零依赖（没有 jsdom）。结构（谁带
 * `role=treeitem`、`aria-level` / `aria-expanded` / `aria-selected`、整棵树只有
 * 一个 `tabIndex=0`、行内按钮是否退出 Tab 序列）在服务端渲染的 markup 里就能钉死；
 * 「按键真的把焦点挪到哪一行」由纯函数测试 `gradle-view.test.mjs` 覆盖
 * （`stepRowKey` / `branchTarget` / `rovingRowKey`）。
 *
 * 平台 primitives 在 Node 侧是种子模块（本机 node_modules 里那份只有产物、不带
 * 传递依赖），先用 resolve 钩子把它指到桩，再动态 import 被测模块（同 Maven 包）。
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

const { GradleTreeView } = await import('../../.scratch/client/client/gradle-pane.js')
const {
  configurationRowKey,
  dependencyStateKey,
  groupRowKey,
  taskRowKey,
  treeRows,
} = await import('../../.scratch/client/client/gradle-view.js')

/**
 * 造一个模型（只写测试关心的字段）。
 * @returns GradleModel 形状的对象。
 */
function model() {
  return {
    projects: [
      {
        path: '',
        name: 'shop',
        dir: '',
        tasks: [
          { name: 'bootRun', path: ':bootRun', projectPath: '', group: 'application', description: 'Runs the app' },
          { name: 'assemble', path: ':assemble', projectPath: '', group: 'build' },
        ],
      },
      {
        path: ':app',
        name: 'app',
        dir: 'app',
        tasks: [{ name: 'test', path: ':app:test', projectPath: ':app', group: 'verification' }],
      },
    ],
    configurations: [
      { name: 'compileClasspath', resolvable: true },
      { name: 'runtimeClasspath', resolvable: true },
      { name: 'testCompileClasspath', resolvable: true },
      { name: 'testRuntimeClasspath', resolvable: true },
    ],
    warnings: [],
    fetchedAt: 1,
  }
}

/** 默认空回调（结构断言不触发交互）。 */
const noop = () => undefined

/**
 * 渲染整棵树（默认：所有分组展开、compileClasspath 已加载两条依赖，其余 configuration 收起）。
 * @param overrides - 覆盖 props。
 * @returns SSR markup。
 */
function renderTree(overrides = {}) {
  const collapsed = new Set([
    groupRowKey('', 'build'),
    configurationRowKey('', 'runtimeClasspath'),
    configurationRowKey('', 'testCompileClasspath'),
    configurationRowKey('', 'testRuntimeClasspath'),
    configurationRowKey(':app', 'compileClasspath'),
    configurationRowKey(':app', 'runtimeClasspath'),
    configurationRowKey(':app', 'testCompileClasspath'),
    configurationRowKey(':app', 'testRuntimeClasspath'),
  ])
  const dependencyStates = {
    [dependencyStateKey('', 'compileClasspath')]: {
      kind: 'ready',
      view: {
        configuration: 'compileClasspath',
        warnings: [],
        dependencies: [
          {
            group: 'org.springframework',
            name: 'spring-core',
            version: '6.1.6',
            children: [{ group: 'org.springframework', name: 'spring-jcl', version: '6.1.6', children: [] }],
          },
          { group: 'com.acme', name: 'lib-a', children: [] },
        ],
      },
    },
  }
  return renderToStaticMarkup(
    createElement(GradleTreeView, {
      rows: treeRows({ model: model(), collapse: { collapsed, expanded: new Set() }, dependencyStates }),
      selectedKey: taskRowKey({ path: ':bootRun' }),
      onToggle: noop,
      onSelectTask: noop,
      onRunTask: noop,
      onMenu: noop,
      onRetryNote: noop,
      ...overrides,
    }),
  )
}

/**
 * 取所有 treeitem 的开始标签。
 * @param markup - SSR markup。
 * @returns 开始标签数组。
 */
function treeItemTags(markup) {
  return markup.match(/<div\b[^>]*\brole="treeitem"[^>]*>/g) ?? []
}

/**
 * 按 `data-gradle-key` 的前缀找一行（`Tasks` / `Dependencies` 的显示文本跟着语言走，
 * 断言不能绑在某个语言的字面量上）。
 * @param markup - SSR markup。
 * @param prefix - key 前缀（`tasks` / `dependencies` / `project`…）。
 * @returns 开始标签；找不到时 undefined。
 */
function itemByPrefix(markup, prefix) {
  return treeItemTags(markup).find((tag) => tag.includes(`data-gradle-key="${prefix}`))
}

/**
 * 按 aria-label 找一行。
 * @param markup - SSR markup。
 * @param label - 行标签。
 * @returns 开始标签；找不到时 undefined。
 */
function item(markup, label) {
  return treeItemTags(markup).find((tag) => tag.includes(`aria-label="${label}"`))
}

test('树容器是 role=tree、单选的（aria-multiselectable=false）且有可读名字', () => {
  const markup = renderTree()
  assert.match(markup, /<div[^>]*class="dsh-gradle-tree"[^>]*role="tree"/, '树容器必须有 role="tree"')
  assert.match(markup, /role="tree"[^>]*aria-multiselectable="false"/, 'Gradle 树是单选（一次一个任务）')
  assert.match(markup, /aria-label="[^"]+"/, '树要有可读名字')
})

test('★ 每一行本身是 treeitem（div），不是行内 button；都有 aria-level / data-gradle-key', () => {
  const markup = renderTree()
  const items = treeItemTags(markup)
  assert.ok(items.length > 0, '有行的树必须渲染出 treeitem')
  assert.equal(
    (markup.match(/role="treeitem"/g) ?? []).length,
    items.length,
    'role="treeitem" 只允许出现在行元素（div）上 —— 挂在行内 button 上就是旧形状',
  )
  for (const tag of items) {
    assert.match(tag, /aria-level="\d+"/, `treeitem 缺 aria-level：${tag}`)
    assert.match(tag, /data-gradle-key="/, `treeitem 缺 data-gradle-key（键盘导航靠它定位）：${tag}`)
    if (!/aria-disabled="true"/.test(tag)) {
      assert.match(tag, /aria-selected="(true|false)"/, `treeitem 缺 aria-selected：${tag}`)
    }
  }
})

test('★ roving tabindex：整棵树同一时刻只有一行 tabIndex=0', () => {
  const markup = renderTree()
  assert.equal((markup.match(/tabindex="0"/g) ?? []).length, 1, '整棵树只允许一个 Tab 入口')
  const tabbable = treeItemTags(markup).filter((tag) => /tabindex="0"/.test(tag))
  assert.equal(tabbable.length, 1, 'tabIndex=0 必须落在一行 treeitem 行元素上')
})

test('★ 行内按钮全部退出 Tab 序列（tabIndex=-1），由行内键盘操作触达', () => {
  const markup = renderTree()
  const buttons = markup.match(/<button\b[^>]*>/g) ?? []
  assert.ok(buttons.length > 0, '树里应该有行内动作按钮（chevron / play）')
  for (const tag of buttons) {
    assert.match(tag, /tabindex="-1"/, `树行内按钮不能再单独进 Tab 序列：${tag}`)
    assert.doesNotMatch(tag, /role="treeitem"/, `treeitem 不能挂在行内 button 上：${tag}`)
  }
})

test('★ IDEA 的层级：工程 1 → Tasks / Dependencies 2 → 分组 / configuration 3 → 任务 / 依赖 4', () => {
  const markup = renderTree()
  const project = item(markup, 'shop')
  assert.match(project, /aria-level="1"/)
  assert.match(project, /aria-expanded="true"/, '默认展开的工程行要有 aria-expanded')
  const tasks = itemByPrefix(markup, 'tasks')
  assert.match(tasks, /aria-level="2"/)
  assert.match(tasks, /aria-expanded="true"/)
  const group = item(markup, 'application')
  assert.match(group, /aria-level="3"/)
  assert.match(group, /aria-expanded="true"/)
  const task = item(markup, 'bootRun')
  assert.match(task, /aria-level="4"/)
  assert.doesNotMatch(task, /aria-expanded=/, '叶子任务不该有 aria-expanded')
  assert.match(task, /aria-selected="true"/, '选中的任务 aria-selected=true')
  const other = item(markup, 'test')
  assert.match(other, /aria-selected="false"/, '未选中的任务 aria-selected=false')
  const deps = itemByPrefix(markup, 'dependencies')
  assert.match(deps, /aria-level="2"/)
  assert.match(deps, /aria-expanded="true"/)
})

test('★ 折叠的分组不渲染任务行；子项目跟在根项目的整棵子树后面', () => {
  const markup = renderTree()
  const labels = [...markup.matchAll(/aria-label="([^"]+)"/g)].map((match) => match[1])
  assert.ok(!labels.includes('assemble'), '被收起的 build 分组里任务不可见')
  const shop = labels.indexOf('shop')
  const app = labels.indexOf('app')
  assert.ok(shop >= 0 && app > shop, '根项目在子项目前面')
  const appTag = item(markup, 'app')
  assert.match(appTag, /aria-level="1"/, '子项目也是第 1 层（根节点）')
})

test('★ 依赖：configuration 默认折叠；展开且加载完成后依赖行是 level 4 并读坐标', () => {
  const markup = renderTree()
  const compile = item(markup, 'compileClasspath')
  assert.match(compile, /aria-level="3"/)
  assert.match(compile, /aria-expanded="true"/, '展开的 configuration aria-expanded=true')
  const runtime = item(markup, 'runtimeClasspath')
  assert.match(runtime, /aria-expanded="false"/, '收起（默认）的 configuration aria-expanded=false')
  const dependency = item(markup, 'org.springframework:spring-core:6.1.6')
  assert.ok(dependency !== undefined, '依赖行必须渲染成 treeitem')
  assert.match(dependency, /aria-level="4"/, '依赖是 configuration 的下一层')
  assert.match(dependency, /aria-selected="false"/)
  assert.match(markup, />org\.springframework:spring-core:6\.1\.6</, '依赖坐标显示成一整串 g:a:v')
  assert.match(dependency, /aria-expanded="false"/, '有子依赖的节点默认收起（逐层展开）')
})

test('★ 状态行：aria-disabled=true、没有 aria-selected（读屏不把它当可选项）', () => {
  const markup = renderToStaticMarkup(
    createElement(GradleTreeView, {
      rows: treeRows({
        model: model(),
        collapse: { collapsed: new Set([
          configurationRowKey('', 'runtimeClasspath'),
          configurationRowKey('', 'testCompileClasspath'),
          configurationRowKey('', 'testRuntimeClasspath'),
          configurationRowKey(':app', 'compileClasspath'),
          configurationRowKey(':app', 'runtimeClasspath'),
          configurationRowKey(':app', 'testCompileClasspath'),
          configurationRowKey(':app', 'testRuntimeClasspath'),
        ]), expanded: new Set() },
        dependencyStates: { [dependencyStateKey('', 'compileClasspath')]: { kind: 'loading' } },
      }),
      selectedKey: undefined,
      onToggle: noop,
      onRetryNote: noop,
    }),
  )
  const items = treeItemTags(markup).filter((tag) => /aria-disabled="true"/.test(tag))
  assert.equal(items.length, 1, '只有一个展开中的 configuration → 一行状态')
  assert.match(items[0], /aria-level="4"/)
  assert.doesNotMatch(items[0], /aria-selected=/)
  assert.match(items[0], /aria-label="[^"]+"/, '状态行有可读文本（当前语言）')
})

test('焦点可见：2px ring 画在行内容上且是 inset（不会被 overflow 裁掉）', () => {
  // CSS 在 styles.ts 的模板字符串里；这里做源码级断言（同 Maven 的 aria 测试口径）。
  const styles = readFileSync(new URL('../../src/client/styles.ts', import.meta.url), 'utf8')
  assert.match(styles, /\.dsh-gradle-tree-node:focus-visible > \.dsh-gradle-row/, 'treeitem 行内容的 focus ring 规则不能丢')
  assert.match(styles, /outline-offset: -2px/, 'ring 必须是 inset（-2px）：虚拟列表/滚动容器会裁掉外扩的 ring')
  assert.match(styles, /\.dsh-gradle-scroll\s*\{[\s\S]*?scroll-padding/, '滚动区要有 scroll-padding，聚焦行不被滚动边缘贴死')
  assert.match(styles, /\.dsh-gradle-tree-node:focus-visible[\s\S]*?outline: none/, 'treeitem 自身不画 outline（否则框住整棵子树）')
  assert.match(
    styles,
    /\.dsh-gradle-tree-node:focus-within > \.dsh-gradle-row \.dsh-gradle-row-actions/,
    '键盘聚焦任务行时行内 play 也要露出来',
  )
  // IDEA 密度：24px 行高 / 16px 图标 / 12px 正文。
  assert.match(styles, /\.dsh-gradle-row\s*\{[\s\S]*?min-height: 24px/, '行高必须是 24px（与 TREE_ROW_HEIGHT 一致）')
  assert.match(styles, /\.dsh-gradle-glyph\s*\{[\s\S]*?width: 16px/, '树图标是 16px（IDEA 的树图标尺寸）')
  assert.match(styles, /font-size: 12px/, '正文 12px')
})
