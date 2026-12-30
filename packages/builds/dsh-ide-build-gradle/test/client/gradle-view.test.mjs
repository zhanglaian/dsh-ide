/**
 * Gradle 工具窗的**纯展示逻辑**。
 *
 * 面板只负责渲染；「输入模型 → 行列表 / 折叠位 / 可见窗口 / 键盘落点 / 命令行」
 * 全部在这里决策。这些是工具窗里最容易写错、又最难在真机上复现的部分：
 * 树的层级错一层、折叠 key 串味、虚拟化窗口差一行、复制出来的 CLI 少了 `-P`，
 * 都不会报错，只会让用户觉得"跟我预期的不一样"。所以全部脱离 DOM 单测。
 *
 * 树的形状以 IDEA 的 Gradle 工具窗为准：**工程 → Tasks / Dependencies → 分组 /
 * configuration → 任务 / 依赖**，一棵树，没有区块标题。
 *
 * 跑法：`npm test`（脚本先把客户端编译到 `.scratch/client/`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const {
  IDEA_CONFIGURATION_ORDER,
  IDEA_GROUP_ORDER,
  TREE_ROW_HEIGHT,
  TREE_VIRTUALIZE_THRESHOLD,
  branchTarget,
  buildFileOf,
  collapseStateOf,
  configurationRowKey,
  copyAsCli,
  dependenciesNodeRowKey,
  dependencyConfigurationsOf,
  dependencyNodeKeys,
  dependencyRowKey,
  dependencyStateKey,
  collapseAllState,
  emptyCollapseState,
  expandAllState,
  groupRowKey,
  hasCollapseState,
  initialCollapseState,
  isRowExpanded,
  noteRowKey,
  projectRowKey,
  rovingRowKey,
  saveCollapseState,
  stepRowKey,
  taskGroupsOf,
  taskRowKey,
  tasksNodeRowKey,
  toggleCollapse,
  treeRows,
  visibleRowWindow,
} = await import('../../.scratch/client/client/gradle-view.js')

/**
 * 造一个模型（只写测试关心的字段）。
 * @param overrides - 覆盖顶层字段。
 * @returns GradleModel 形状的对象。
 */
function modelOf(overrides = {}) {
  return {
    projects: [
      {
        path: '',
        name: 'shop',
        dir: '',
        tasks: [
          { name: 'bootRun', path: ':bootRun', projectPath: '', group: 'application' },
          { name: 'assemble', path: ':assemble', projectPath: '', group: 'build' },
          { name: 'check', path: ':check', projectPath: '', group: 'verification' },
          { name: 'doThing', path: ':doThing', projectPath: '', group: 'other' },
        ],
      },
      {
        path: ':app',
        name: 'app',
        dir: 'app',
        tasks: [
          { name: 'test', path: ':app:test', projectPath: ':app', group: 'verification' },
          { name: 'bootRun', path: ':app:bootRun', projectPath: ':app', group: 'application' },
        ],
      },
    ],
    configurations: [
      { name: 'runtimeClasspath', resolvable: true },
      { name: 'testCompileClasspath', resolvable: true },
      { name: 'implementation', resolvable: false },
      { name: 'compileClasspath', resolvable: true },
      { name: 'testRuntimeClasspath', resolvable: true },
      { name: 'archives', resolvable: false },
    ],
    gradleVersion: '8.9',
    commandSource: 'wrapper',
    commandLabel: './gradlew',
    warnings: [],
    fetchedAt: 1,
    ...overrides,
  }
}

/**
 * 取行的 (kind, level, label) 三元组，便于整体断言顺序。
 * @param rows - 树行。
 * @returns 三元组。
 */
function shapeOf(rows) {
  return rows.map((row) => [row.kind, row.level, row.label])
}

/**
 * 把两个工程的四个 configuration 都收起的折叠集合（树形状断言用：不收起的
 * configuration 会带一行「加载中」状态）。
 * @returns 折叠集合。
 */
function collapsedConfigurations() {
  const collapsed = new Set()
  for (const projectPath of ['', ':app']) {
    for (const name of IDEA_CONFIGURATION_ORDER) {
      collapsed.add(configurationRowKey(projectPath, name))
    }
  }
  return collapsed
}

/**
 * 默认全展开（除依赖 configuration）的树行。
 * @param model - 模型。
 * @param collapsed - 折叠集合。
 * @param dependencyStates - 依赖状态。
 * @returns 行。
 */
function rowsOf(model, collapsed = new Set(), dependencyStates = {}, expanded = new Set()) {
  return treeRows({ model, collapse: { collapsed, expanded }, dependencyStates })
}

test('★ IDEA 分组顺序：application → build → Build Setup → documentation → help → other → verification，其余按字母', () => {
  assert.deepEqual(IDEA_GROUP_ORDER, [
    'application',
    'build',
    'Build Setup',
    'documentation',
    'help',
    'other',
    'verification',
  ])
  const groups = taskGroupsOf([
    { name: 'z', path: ':z', projectPath: '', group: 'android' },
    { name: 'v', path: ':v', projectPath: '', group: 'verification' },
    { name: 'a', path: ':a', projectPath: '', group: 'application' },
    { name: 's', path: ':s', projectPath: '', group: 'Build Setup' },
    { name: 'd', path: ':d', projectPath: '', group: 'distribution' },
    { name: 'b', path: ':b', projectPath: '', group: 'build' },
    { name: 'o', path: ':o', projectPath: '', group: 'other' },
  ])
  assert.deepEqual(
    groups.map((group) => group.name),
    ['application', 'build', 'Build Setup', 'other', 'verification', 'android', 'distribution'],
    '前 7 个是 IDEA 顺序，未知分组按字母排在后面',
  )
  assert.deepEqual(
    groups.map((group) => group.tasks.map((task) => task.name)),
    [['a'], ['b'], ['s'], ['o'], ['v'], ['z'], ['d']],
    '组内按任务名排序',
  )
})

test('★ 树形状与 IDEA 一致：工程 → Tasks / Dependencies → 分组 / configuration → 任务', () => {
  const rows = rowsOf(modelOf(), collapsedConfigurations())
  assert.deepEqual(shapeOf(rows), [
    ['project', 1, 'shop'],
    ['tasks', 2, 'Tasks'],
    ['group', 3, 'application'],
    ['task', 4, 'bootRun'],
    ['group', 3, 'build'],
    ['task', 4, 'assemble'],
    ['group', 3, 'other'],
    ['task', 4, 'doThing'],
    ['group', 3, 'verification'],
    ['task', 4, 'check'],
    ['dependencies', 2, 'Dependencies'],
    ['configuration', 3, 'compileClasspath'],
    ['configuration', 3, 'runtimeClasspath'],
    ['configuration', 3, 'testCompileClasspath'],
    ['configuration', 3, 'testRuntimeClasspath'],
    ['project', 1, 'app'],
    ['tasks', 2, 'Tasks'],
    ['group', 3, 'application'],
    ['task', 4, 'bootRun'],
    ['group', 3, 'verification'],
    ['task', 4, 'test'],
    ['dependencies', 2, 'Dependencies'],
    ['configuration', 3, 'compileClasspath'],
    ['configuration', 3, 'runtimeClasspath'],
    ['configuration', 3, 'testCompileClasspath'],
    ['configuration', 3, 'testRuntimeClasspath'],
  ])

  const project = rows[0]
  assert.equal(project.key, projectRowKey(''))
  assert.equal(project.expanded, true)
  assert.equal(project.hasChildren, true)
  assert.equal(project.projectPath, '')

  const tasks = rows[1]
  assert.equal(tasks.key, tasksNodeRowKey(''))
  assert.equal(tasks.expanded, true)
  assert.equal(tasks.projectPath, '')

  const deps = rows[10]
  assert.equal(deps.key, dependenciesNodeRowKey(''))
  assert.equal(deps.expanded, true)
  assert.equal(deps.hasChildren, true)

  const task = rows[3]
  assert.equal(task.key, taskRowKey({ path: ':bootRun' }))
  assert.equal(task.task.path, ':bootRun')
  assert.equal(task.hasChildren, false)

  const configuration = rows[11]
  assert.equal(configuration.key, configurationRowKey('', 'compileClasspath'))
  assert.equal(configuration.hasChildren, true)
  assert.equal(configuration.expanded, false, 'configuration 默认收起（展开才跑 Gradle）')
})

test('★ 折叠投影：收起工程 / Tasks / Dependencies / 分组各自只藏自己的子行', () => {
  const projectCollapsed = rowsOf(modelOf(), new Set([projectRowKey('')]))
  assert.deepEqual(
    projectCollapsed.filter((row) => row.kind !== 'note').map((row) => [row.kind, row.label]),
    [
      ['project', 'shop'],
      ['project', 'app'],
      ['tasks', 'Tasks'],
      ['group', 'application'],
      ['task', 'bootRun'],
      ['group', 'verification'],
      ['task', 'test'],
      ['dependencies', 'Dependencies'],
      ['configuration', 'compileClasspath'],
      ['configuration', 'runtimeClasspath'],
      ['configuration', 'testCompileClasspath'],
      ['configuration', 'testRuntimeClasspath'],
    ],
    '根工程收起后只剩它自己那一行，子工程不受影响',
  )
  assert.equal(projectCollapsed[0].expanded, false)

  const tasksCollapsed = rowsOf(modelOf(), new Set([tasksNodeRowKey('')]))
  assert.deepEqual(
    tasksCollapsed.slice(0, 3).map((row) => row.label),
    ['shop', 'Tasks', 'Dependencies'],
    'Tasks 收起后直接接 Dependencies',
  )
  assert.equal(tasksCollapsed[1].expanded, false)

  const depsCollapsed = rowsOf(modelOf(), new Set([dependenciesNodeRowKey('')]))
  assert.ok(
    !depsCollapsed.some((row) => row.kind === 'configuration' && row.projectPath === ''),
    'Dependencies 收起后根工程的 configuration 全部不可见',
  )
  assert.ok(
    depsCollapsed.some((row) => row.kind === 'configuration' && row.projectPath === ':app'),
    '子工程的 Dependencies 不受影响',
  )

  const groupCollapsed = rowsOf(modelOf(), new Set([groupRowKey('', 'application')]))
  assert.ok(!groupCollapsed.some((row) => row.key === taskRowKey({ path: ':bootRun' })))
  assert.equal(groupCollapsed.find((row) => row.label === 'application').expanded, false)
})

test('★ 树投影：项目没有任务 / 模型缺失时不抛，给空或只有固定节点', () => {
  assert.deepEqual(rowsOf(undefined), [])
  const empty = rowsOf({
    ...modelOf(),
    projects: [{ path: '', name: 'empty', dir: '', tasks: [] }],
  })
  assert.deepEqual(
    empty.filter((row) => row.kind !== 'note').map((row) => [row.kind, row.label]),
    [
      ['project', 'empty'],
      ['tasks', 'Tasks'],
      ['dependencies', 'Dependencies'],
      ['configuration', 'compileClasspath'],
      ['configuration', 'runtimeClasspath'],
      ['configuration', 'testCompileClasspath'],
      ['configuration', 'testRuntimeClasspath'],
    ],
    '没有任务的工程仍然有 Tasks / Dependencies 两个节点（Dependencies 照样能展开）',
  )
  assert.equal(empty[1].hasChildren, false, '没有任务时 Tasks 是叶子（不画箭头）')
})

test('★ 依赖配置：只显示 IDEA 的四个 classpath，且按固定顺序（模型里的其余 configuration 不进树）', () => {
  assert.deepEqual(IDEA_CONFIGURATION_ORDER, [
    'compileClasspath',
    'runtimeClasspath',
    'testCompileClasspath',
    'testRuntimeClasspath',
  ])
  const configs = dependencyConfigurationsOf(modelOf())
  assert.deepEqual(
    configs.map((configuration) => configuration.name),
    ['compileClasspath', 'runtimeClasspath', 'testCompileClasspath', 'testRuntimeClasspath'],
    'implementation / archives 这类不可解析的 configuration 不占树',
  )
  assert.deepEqual(dependencyConfigurationsOf(undefined), [])
})

test('★ 依赖状态行：加载中 / 失败（可重试）/ 空 / 截断 / 不可解析都挂在 configuration 下面', () => {
  const model = modelOf()
  const collapsed = new Set([configurationRowKey('', 'testRuntimeClasspath')])
  const rows = rowsOf(model, collapsed, {
    [dependencyStateKey('', 'compileClasspath')]: { kind: 'loading' },
    [dependencyStateKey('', 'runtimeClasspath')]: { kind: 'error', message: 'resolve failed' },
  })
  const notes = rows.filter((row) => row.kind === 'note' && row.projectPath === '')
  assert.deepEqual(
    notes.map((row) => [row.level, row.note.kind, row.note.retry]),
    [
      [4, 'loading', false],
      [4, 'error', true],
      [4, 'loading', false],
    ],
    'compile / testCompile 在等，runtime 失败并带重试',
  )
  assert.equal(notes[1].note.message, 'resolve failed')
  assert.equal(notes[1].key, noteRowKey('', 'runtimeClasspath', 'error0'))

  const unresolvedModel = {
    ...model,
    projects: [model.projects[0]],
    configurations: [{ name: 'compileClasspath', resolvable: false }],
  }
  const unresolved = rowsOf(unresolvedModel, new Set())
  const unresolvedNote = unresolved.find((row) => row.kind === 'note')
  assert.equal(unresolvedNote.note.kind, 'notResolvable', '不可解析的 configuration 只给一行说明，不发请求')
  assert.equal(unresolvedNote.note.retry, false)
})

test('★ 依赖行：展开且加载完成后出现在 configuration 下（level 4），key 带项目与 configuration', () => {
  const rows = rowsOf(
    modelOf(),
    new Set([
      configurationRowKey('', 'runtimeClasspath'),
      configurationRowKey('', 'testCompileClasspath'),
      configurationRowKey('', 'testRuntimeClasspath'),
    ]),
    {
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
              requested: '6.1.6',
              children: [
                { group: 'org.springframework', name: 'spring-jcl', version: '6.1.6', children: [] },
              ],
            },
            { group: 'com.acme', name: 'lib-a', children: [] },
          ],
        },
      },
    },
  )
  const compileRows = rows.filter(
    (row) =>
      row.projectPath === '' &&
      (row.kind === 'configuration' || row.kind === 'dependency') &&
      (row.configuration?.name === 'compileClasspath' || row.kind === 'dependency'),
  )
  assert.deepEqual(shapeOf(compileRows), [
    ['configuration', 3, 'compileClasspath'],
    ['dependency', 4, 'org.springframework:spring-core:6.1.6'],
    ['dependency', 4, 'com.acme:lib-a'],
  ], '依赖节点默认收起：只看到第一层')
  assert.equal(
    compileRows[1].key,
    dependencyRowKey('', 'compileClasspath', 'org.springframework:spring-core:6.1.6#0'),
  )
  assert.equal(compileRows[1].dependency.name, 'spring-core')
  assert.equal(compileRows[1].hasChildren, true)
  assert.equal(compileRows[1].expanded, false, '有子依赖的节点默认收起')
  assert.equal(compileRows[2].title, 'com.acme:lib-a', '没有解析版本时只显示 g:a')
  assert.equal(compileRows[2].hasChildren, false)
})

test('★ 依赖树逐层展开：展开一个节点才看到它的子依赖（level 5），重复模块标 `(*)`', () => {
  const readyState = {
    [dependencyStateKey('', 'compileClasspath')]: {
      kind: 'ready',
      view: {
        configuration: 'compileClasspath',
        warnings: [],
        dependencies: [
          {
            group: 'org.springframework.boot',
            name: 'spring-boot-starter-web',
            version: '3.1.5',
            requested: '3.1.5',
            children: [
              {
                group: 'org.springframework',
                name: 'spring-core',
                version: '6.0.13',
                requested: '6.0.13',
                children: [{ group: 'org.springframework', name: 'spring-jcl', version: '6.0.13', children: [] }],
              },
              { group: 'org.springframework', name: 'spring-core', version: '6.0.13', duplicate: true, children: [] },
            ],
          },
        ],
      },
    },
  }
  const collapsed = new Set([
    configurationRowKey('', 'runtimeClasspath'),
    configurationRowKey('', 'testCompileClasspath'),
    configurationRowKey('', 'testRuntimeClasspath'),
  ])
  const firstLayer = rowsOf(modelOf(), collapsed, readyState)
  const firstDeps = firstLayer.filter((row) => row.kind === 'dependency' && row.projectPath === '')
  assert.deepEqual(
    firstDeps.map((row) => [row.level, row.label, row.expanded]),
    [[4, 'org.springframework.boot:spring-boot-starter-web:3.1.5', false]],
    '默认只铺第一层，且有子依赖的节点是收起的',
  )
  const nodeKey = firstDeps[0].key

  const secondLayer = rowsOf(modelOf(), collapsed, readyState, new Set([nodeKey]))
  const visible = secondLayer.filter((row) => row.kind === 'dependency' && row.projectPath === '')
  assert.deepEqual(
    visible.map((row) => [row.level, row.label, row.expanded]),
    [
      [4, 'org.springframework.boot:spring-boot-starter-web:3.1.5', true],
      [5, 'org.springframework:spring-core:6.0.13', false],
      [5, 'org.springframework:spring-core:6.0.13 (*)', false],
    ],
    '展开一层：子依赖 level 5；重复出现的模块带 (*) 且不再可展开',
  )
  assert.equal(visible[1].key, dependencyRowKey('', 'compileClasspath', 'org.springframework.boot:spring-boot-starter-web:3.1.5#0/org.springframework:spring-core:6.0.13#0'))

  const deepKey = visible[1].key
  const thirdLayer = rowsOf(modelOf(), collapsed, readyState, new Set([nodeKey, deepKey]))
  assert.ok(
    thirdLayer.some((row) => row.kind === 'dependency' && row.level === 6 && row.label === 'org.springframework:spring-jcl:6.0.13'),
    '再展开一层：孙依赖 level 6',
  )
})

test('★ 折叠状态：依赖节点默认收起，toggle 用 defaultExpanded=false 记到 expanded 集合', () => {
  const empty = emptyCollapseState()
  const key = 'dependency\u0000\u0000compileClasspath\u0000g:a:1#0'
  assert.equal(isRowExpanded(empty, key, false), false, '依赖节点默认收起')
  const opened = toggleCollapse(empty, key, false)
  assert.equal(isRowExpanded(opened, key, false), true)
  assert.deepEqual([...opened.expanded], [key])
  const closed = toggleCollapse(opened, key, false)
  assert.equal(isRowExpanded(closed, key, false), false)
  assert.deepEqual([...closed.collapsed], [key])
  assert.deepEqual([...closed.expanded], [])
})

test('★ 依赖状态行：告警 / 空 / 截断的先后顺序稳定', () => {
  const rows = rowsOf(
    modelOf(),
    new Set([
      configurationRowKey('', 'runtimeClasspath'),
      configurationRowKey('', 'testCompileClasspath'),
      configurationRowKey('', 'testRuntimeClasspath'),
    ]),
    {
      [dependencyStateKey('', 'compileClasspath')]: {
        kind: 'ready',
        view: {
          configuration: 'compileClasspath',
          warnings: [],
          truncated: true,
          dependencies: [],
        },
      },
    },
  )
  const notes = rows.filter((row) => row.kind === 'note' && row.projectPath === '')
  assert.deepEqual(
    notes.map((row) => row.note.kind),
    ['empty', 'truncated'],
    '空依赖 + 截断：两行状态按固定顺序跟在 configuration 后面',
  )

  const warned = rowsOf(
    modelOf(),
    new Set([
      configurationRowKey('', 'runtimeClasspath'),
      configurationRowKey('', 'testCompileClasspath'),
      configurationRowKey('', 'testRuntimeClasspath'),
    ]),
    {
      [dependencyStateKey('', 'compileClasspath')]: {
        kind: 'ready',
        view: {
          configuration: 'compileClasspath',
          warnings: [{ code: 'gradle.deps.failed', message: 'boom' }],
          dependencies: [],
        },
      },
    },
  )
  assert.deepEqual(
    warned
      .filter((row) => row.kind === 'note' && row.projectPath === '')
      .map((row) => [row.note.kind, row.note.message]),
    [['warning', 'boom']],
    '有告警时不再补一行「空依赖」（告警已经解释了为什么是空）',
  )
})

test('★ 折叠状态：sessionId 键的模块级缓存（关页签再打开还在；切会话不串味）', () => {
  const first = 'session-gradle-a'
  const second = 'session-gradle-b'
  assert.equal(hasCollapseState(first), false)
  const empty = collapseStateOf(first)
  assert.deepEqual([...empty.collapsed], [])
  assert.equal(isRowExpanded(empty, 'group\u0000\u0000build'), true)

  const toggled = toggleCollapse(empty, 'group\u0000\u0000build')
  assert.equal(isRowExpanded(toggled, 'group\u0000\u0000build'), false)
  saveCollapseState(first, toggled)

  assert.equal(hasCollapseState(first), true)
  assert.equal(isRowExpanded(collapseStateOf(first), 'group\u0000\u0000build'), false)
  assert.equal(hasCollapseState(second), false, '另一个会话不受影响')
  assert.deepEqual([...collapseStateOf(second).collapsed], [])
  assert.equal(isRowExpanded(collapseStateOf(second), 'group\u0000\u0000build'), true)

  // 幂等切换回来。
  const back = toggleCollapse(collapseStateOf(first), 'group\u0000\u0000build')
  assert.equal(isRowExpanded(back, 'group\u0000\u0000build'), true)
  assert.deepEqual(emptyCollapseState().collapsed.size, 0)
})

test('★ 首次打开的默认折叠位：工程 / Tasks / Dependencies 展开，分组与 configuration 收起', () => {
  const state = initialCollapseState(modelOf())
  for (const name of IDEA_CONFIGURATION_ORDER) {
    assert.equal(
      isRowExpanded(state, configurationRowKey('', name)),
      false,
      `${name} 应默认收起（展开才跑一次 Gradle）`,
    )
    assert.equal(isRowExpanded(state, configurationRowKey(':app', name)), false)
  }
  assert.equal(isRowExpanded(state, projectRowKey('')), true)
  assert.equal(isRowExpanded(state, tasksNodeRowKey('')), true)
  assert.equal(isRowExpanded(state, dependenciesNodeRowKey('')), true)
  assert.equal(isRowExpanded(state, groupRowKey('', 'application')), false)
  assert.deepEqual(initialCollapseState(undefined).collapsed.size, 0)
})

test('★ 虚拟化窗口：≤200 行全渲染；>200 行按固定行高算视口 ± 缓冲并夹取', () => {
  assert.equal(TREE_ROW_HEIGHT, 24)
  assert.equal(TREE_VIRTUALIZE_THRESHOLD, 200)

  assert.deepEqual(
    visibleRowWindow({ total: 120, scrollTop: 900, viewportHeight: 200 }),
    { start: 0, end: 120 },
    '200 行以内不虚拟化（滚动位置无关）',
  )

  // firstVisible = floor(2400 / 24) = 100；缓冲 6 → start 94。
  // end = ceil((2400 + 240) / 24) + 6 = 110 + 6 = 116。
  assert.deepEqual(
    visibleRowWindow({ total: 500, scrollTop: 2400, viewportHeight: 240 }),
    { start: 94, end: 116 },
  )
  assert.deepEqual(visibleRowWindow({ total: 0, scrollTop: 0, viewportHeight: 300 }), { start: 0, end: 0 })
  assert.deepEqual(
    visibleRowWindow({ total: 500, scrollTop: 999_999, viewportHeight: 240 }),
    { start: 500, end: 500 },
    '滚到底也不会越界（end 夹到 total）',
  )
  assert.deepEqual(
    visibleRowWindow({ total: 500, scrollTop: -50, viewportHeight: -10 }),
    { start: 0, end: 6 },
    '负输入按 0 处理；start ≤ end',
  )
})

test('★ Copy as CLI：命令 + 完整任务路径；带空格的任务名整体加引号', () => {
  assert.equal(copyAsCli({ command: './gradlew', tasks: [':app:bootRun'] }), './gradlew :app:bootRun')
  assert.equal(
    copyAsCli({ command: './gradlew', tasks: [':app:bootRun', ':app:test'] }),
    './gradlew :app:bootRun :app:test',
  )
  assert.equal(
    copyAsCli({ command: '/opt/gradle/bin/gradle', tasks: [':bootRun'] }),
    '/opt/gradle/bin/gradle :bootRun',
  )
  assert.equal(
    copyAsCli({ command: './gradlew', tasks: [':bootRun', ':a b'] }),
    './gradlew :bootRun ":a b"',
    '带空格的参数整体加引号（复制出去能直接执行）',
  )
})

test('★ roving tabindex：焦点行还在就用它，被折叠藏掉时归位第一行', () => {
  const rows = rowsOf(modelOf())
  assert.equal(rovingRowKey(rows, undefined), rows[0].key)
  assert.equal(rovingRowKey(rows, rows[3].key), rows[3].key)
  assert.equal(rovingRowKey(rows, 'task\u0000:hidden'), rows[0].key)
  assert.equal(rovingRowKey([], rows[0].key), undefined)
})

test('★ ↑/↓/Home/End：只移焦点，越界不循环', () => {
  const rows = rowsOf(modelOf())
  const current = rows[3].key
  assert.equal(stepRowKey(rows, current, 'up'), rows[2].key)
  assert.equal(stepRowKey(rows, current, 'down'), rows[4].key)
  assert.equal(stepRowKey(rows, current, 'home'), rows[0].key)
  assert.equal(stepRowKey(rows, current, 'end'), rows[rows.length - 1].key)
  assert.equal(stepRowKey(rows, rows[0].key, 'up'), undefined)
  assert.equal(stepRowKey(rows, rows[rows.length - 1].key, 'down'), undefined)
  assert.equal(stepRowKey(rows, 'task\u0000:missing', 'down'), undefined)
})

test('★ →/←：收起行展开、展开行进第一个子行、叶子回父行（APG tree pattern）', () => {
  const project = projectRowKey('')
  const tasks = tasksNodeRowKey('')
  const group = groupRowKey('', 'application')
  const task = taskRowKey({ path: ':bootRun' })

  const expandedRows = rowsOf(modelOf())
  assert.deepEqual(branchTarget(expandedRows, project, 'right'), { action: 'focus', key: tasks })
  assert.deepEqual(branchTarget(expandedRows, tasks, 'right'), { action: 'focus', key: group })
  assert.deepEqual(branchTarget(expandedRows, group, 'right'), { action: 'focus', key: task })
  assert.deepEqual(branchTarget(expandedRows, group, 'left'), { action: 'collapse' })
  assert.deepEqual(branchTarget(expandedRows, task, 'left'), { action: 'focus', key: group })
  assert.equal(branchTarget(expandedRows, task, 'right'), undefined, '叶子向右不动')

  const collapsed = rowsOf(modelOf(), new Set([group]))
  assert.deepEqual(branchTarget(collapsed, group, 'right'), { action: 'expand' })
  // 收起后的 group 前面最近更浅的一行是 Tasks 节点。
  assert.deepEqual(branchTarget(collapsed, group, 'left'), { action: 'focus', key: tasks })
  assert.deepEqual(branchTarget(expandedRows, project, 'left'), { action: 'collapse' }, '展开的工程 Left 收起')
  const projectCollapsed = rowsOf(modelOf(), new Set([project]))
  assert.equal(
    branchTarget(projectCollapsed, project, 'left'),
    undefined,
    '收起的工程没有父行，Left 不动',
  )
  assert.equal(branchTarget(collapsed, 'task\u0000:missing', 'right'), undefined)
})

test('★ Reveal 的构建文件只看宿主模型（Kotlin DSL / 没有构建文件 → 禁用）', () => {
  const model = modelOf()
  model.projects[0].buildFile = 'build.gradle.kts'
  model.projects[1].buildFile = 'app/build.gradle'
  assert.equal(buildFileOf(model, ''), 'build.gradle.kts', 'Kotlin DSL 工程不再硬开 build.gradle')
  assert.equal(buildFileOf(model, ':app'), 'app/build.gradle')
  assert.equal(buildFileOf(model, ':missing'), undefined)
  assert.equal(buildFileOf(undefined, ''), undefined)

  const noFile = modelOf()
  assert.equal(buildFileOf(noFile, ''), undefined, '模型没给构建文件 → 菜单项禁用')
})

test('★ 展开全部 / 收起全部：依赖节点全部展开、其余行保持默认；收起则全部折叠', () => {
  const readyState = {
    [dependencyStateKey('', 'compileClasspath')]: {
      kind: 'ready',
      view: {
        configuration: 'compileClasspath',
        warnings: [],
        dependencies: [
          {
            group: 'com.acme',
            name: 'lib-a',
            version: '1.0',
            children: [{ group: 'com.acme', name: 'lib-b', version: '2.0', children: [] }],
          },
        ],
      },
    },
  }
  const collapsed = new Set([
    configurationRowKey('', 'runtimeClasspath'),
    configurationRowKey('', 'testCompileClasspath'),
    configurationRowKey('', 'testRuntimeClasspath'),
  ])
  const input = { model: modelOf(), collapse: { collapsed, expanded: new Set() }, dependencyStates: readyState }

  const keys = dependencyNodeKeys(input)
  assert.equal(keys.size, 2, '父节点 + 子节点')
  const expanded = expandAllState(input)
  assert.deepEqual([...expanded.collapsed], [], '展开全部：没有折叠行')
  assert.deepEqual([...expanded.expanded].sort(), [...keys].sort())

  const allCollapsed = collapseAllState(modelOf())
  assert.deepEqual(allCollapsed.collapsed.has(projectRowKey('')), true)
  assert.deepEqual(allCollapsed.collapsed.has(tasksNodeRowKey('')), true)
  assert.deepEqual(allCollapsed.collapsed.has(dependenciesNodeRowKey('')), true)
  assert.deepEqual(allCollapsed.collapsed.has(groupRowKey('', 'application')), true)
  assert.deepEqual(allCollapsed.collapsed.has(configurationRowKey(':app', 'compileClasspath')), true)
  assert.deepEqual([...allCollapsed.expanded], [])
  assert.deepEqual([...collapseAllState(undefined).collapsed], [])
})
