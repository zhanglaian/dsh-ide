// 「IDE 配置」数据面的纯逻辑测试。
//
// 登记簿与视图模型都不碰 React / cordis / DOM：插件注册分组、核心/页面只读投影，
// 所以这里只驱动公开接口 —— 注册顺序、幂等注销、订阅与 revision、投影。
import assert from 'node:assert/strict'
import test from 'node:test'

const { EMPTY_IDE_CONFIG_SNAPSHOT, EMPTY_IDE_CONFIG_SOURCE, IdeConfigRegistry, describeIdeConfigError, projectIdeConfig } =
  await import('../lib/ide-config.js')

/** 造一个假的配置来源；测试只关心它被原样带在组上。 */
function source(overrides = {}) {
  return {
    read: async () => snapshot(),
    write: async () => snapshot(),
    reset: async () => snapshot(),
    ...overrides,
  }
}

/** 造一个分组；`fields` 默认空。 */
function group(id, order, fields = [], overrides = {}) {
  return {
    id,
    order,
    label: `${id}.label`,
    fields,
    source: source(),
    ...overrides,
  }
}

/** 造一份快照；默认就绪、无值、无覆盖。 */
function snapshot(overrides = {}) {
  return {
    status: 'ready',
    values: {},
    overrides: new Set(),
    ...overrides,
  }
}

// ─────────────────────────── IdeConfigRegistry ───────────────────────────

test('登记簿：空表返回空投影，revision 为 0', () => {
  const registry = new IdeConfigRegistry()
  assert.equal(registry.revision(), 0)
  assert.deepEqual(registry.groups(), [])
})

test('登记簿：乱序注册按 order 升序投影，同 order 保持注册顺序', () => {
  const registry = new IdeConfigRegistry()
  const git = group('git', 20)
  const account = group('account', 0)
  const tunnel = group('remote-access', 10)
  const file = group('file', 10)

  registry.register(git)
  registry.register(tunnel)
  registry.register(account)
  registry.register(file)

  assert.deepEqual(
    registry.groups().map((entry) => entry.id),
    ['account', 'remote-access', 'file', 'git'],
    'order 升序；同为 10 的隧道按注册先后排在文件前',
  )
})

test('登记簿：重复 id 在落表前抛错，空 id 抛错，失败的注册不改 revision', () => {
  const registry = new IdeConfigRegistry()
  registry.register(group('git', 20))
  const before = registry.revision()

  assert.throws(() => registry.register(group('git', 0)), /already registered/)
  assert.equal(registry.revision(), before, '重复注册不算一次变化')
  assert.deepEqual(registry.groups().map((entry) => entry.id), ['git'])

  assert.throws(() => registry.register(group('', 0)), /non-empty id/)
  assert.throws(() => registry.register(group('   ', 0)), /non-empty id/)
  assert.equal(registry.revision(), before)
})

test('登记簿：注销闭包幂等 —— 重复调用不再改 revision，也不误删重注册的同 id', () => {
  const registry = new IdeConfigRegistry()
  const first = group('git', 20)
  const dispose = registry.register(first)
  assert.equal(registry.revision(), 1)

  dispose()
  assert.equal(registry.revision(), 2, '注册 +1、注销 +1')
  assert.deepEqual(registry.groups(), [])

  dispose()
  dispose()
  assert.equal(registry.revision(), 2, '幂等调用不再变化')

  const replacement = group('git', 20)
  registry.register(replacement)
  dispose()
  assert.deepEqual(registry.groups(), [replacement], '旧闭包的迟到调用不能误删新注册的组')
  assert.equal(registry.revision(), 3)
})

test('登记簿：订阅在注册/注销时触发，退订后不再触发且退订不进 revision', () => {
  const registry = new IdeConfigRegistry()
  const seen = []
  const unsubscribe = registry.subscribe(() => seen.push(registry.revision()))

  const dispose = registry.register(group('git', 20))
  assert.deepEqual(seen, [1], '监听回调里读到的 revision 已包含本次变化')
  dispose()
  assert.deepEqual(seen, [1, 2])

  unsubscribe()
  assert.equal(registry.revision(), 2, '订阅/退订不属于内容变化')
  registry.register(group('account', 0))
  assert.deepEqual(seen, [1, 2], '退订后不再收到通知')
})

test('登记簿：groups() 返回稳定引用，内容变化后才换新数组', () => {
  const registry = new IdeConfigRegistry()
  registry.register(group('git', 20))

  const first = registry.groups()
  assert.equal(registry.groups(), first, '无变化时复用同一数组')

  registry.register(group('account', 0))
  const second = registry.groups()
  assert.notEqual(second, first, '注册后换新数组')
  assert.equal(registry.groups(), second)

  assert.equal(Object.isFrozen(registry.groups()), true, '投影数组冻结，调用方改不到登记簿内部')
})

// ─────────────────────────── projectIdeConfig ───────────────────────────

/** 文案解析：字典里没有的键原样返回，方便断言"翻译过"。 */
function translator(dictionary = {}) {
  return (key) => dictionary[key] ?? key
}

const GIT_LABELS = {
  'git.label': 'Git',
  'git.description': 'Git 设置',
  'git.enabled.label': 'AI 生成提交信息',
  'git.enabled.hint': '开提交信息时由 AI 生成',
  'git.mode.label': '模型',
  'git.mode.fast': '快速',
  'git.mode.thorough': '细致',
  'git.prompt.label': '提示词',
  'git.path.label': '配置文件',
  'git.loader.label': 'Loader 配置',
}

test('投影：行按字段声明顺序，文案与 enum 候选都经过 translate', () => {
  const git = group(
    'git',
    20,
    [
      { key: 'enabled', type: 'boolean', label: 'git.enabled.label', hint: 'git.enabled.hint', requiresReload: true },
      {
        key: 'mode',
        type: 'enum',
        label: 'git.mode.label',
        options: [
          { value: 'fast', label: 'git.mode.fast' },
          { value: 'thorough', label: 'git.mode.thorough' },
        ],
      },
      { key: 'loader', type: 'readonly', label: 'git.loader.label' },
    ],
    { label: 'git.label', description: 'git.description', keywords: ['commit'] },
  )
  const view = projectIdeConfig(
    [git],
    new Map([
      [
        'git',
        snapshot({
          values: { enabled: true, mode: 'fast', loader: 'from profile' },
          overrides: new Set(['enabled']),
        }),
      ],
    ]),
    translator(GIT_LABELS),
  )

  assert.equal(view.domains.length, 1, '单个旧节 = 单个合成域')
  const projected = view.domains[0].sections[0]
  assert.equal(projected.label, 'Git')
  assert.equal(projected.description, 'Git 设置')
  assert.equal(projected.status, 'ready')
  assert.deepEqual(projected.keywords, ['commit'])
  assert.deepEqual(
    projected.rows.map((row) => row.key),
    ['enabled', 'mode', 'loader'],
    '行顺序 = 字段声明顺序',
  )

  const [enabled, mode, loader] = projected.rows
  assert.equal(enabled.label, 'AI 生成提交信息')
  assert.equal(enabled.hint, '开提交信息时由 AI 生成')
  assert.equal(enabled.type, 'boolean')
  assert.equal(enabled.value, true)
  assert.equal(enabled.requiresReload, true)
  assert.equal(enabled.readonly, false)
  assert.equal(enabled.overridden, true)
  assert.deepEqual(enabled.options, [])

  assert.deepEqual(mode.options, [
    { value: 'fast', label: '快速' },
    { value: 'thorough', label: '细致' },
  ])
  assert.equal(mode.value, 'fast')
  assert.equal(mode.requiresReload, false)
  assert.equal(mode.overridden, false)

  assert.equal(loader.readonly, true)
  assert.equal(loader.value, 'from profile')
})

test('投影：可选字段缺省 —— 无 hint/description，options 为空、requiresReload 为 false', () => {
  const minimal = group('minimal', 0, [{ key: 'note', type: 'string', label: 'note.label' }])
  const projected = projectIdeConfig(
    [minimal],
    new Map([['minimal', snapshot({ values: { note: 'hi' } })]]),
    translator(),
  ).domains[0].sections[0]

  assert.equal(projected.label, 'minimal.label')
  assert.equal('description' in projected, false, '没有描述就不带这个字段')
  assert.equal('error' in projected, false)
  assert.deepEqual(projected.keywords, [])
  const [row] = projected.rows
  assert.equal(row.label, 'note.label')
  assert.equal('hint' in row, false)
  assert.deepEqual(row.keywords, [])
  assert.deepEqual(row.options, [])
  assert.equal(row.requiresReload, false)
})

test('投影：快照缺失时组为 loading，行值为空（boolean false、string/path 空串）', () => {
  const settings = group('settings', 0, [
    { key: 'enabled', type: 'boolean', label: 'enabled.label' },
    { key: 'text', type: 'string', label: 'text.label' },
    { key: 'location', type: 'path', label: 'location.label' },
    { key: 'count', type: 'number', label: 'count.label' },
    { key: 'mode', type: 'enum', label: 'mode.label', options: [{ value: 'a', label: 'a.label' }] },
  ])
  const projected = projectIdeConfig([settings], new Map(), translator()).domains[0].sections[0]

  assert.equal(projected.status, 'loading')
  assert.equal(projected.rows[0].value, false)
  assert.equal(projected.rows[1].value, '')
  assert.equal(projected.rows[2].value, '')
  assert.equal(projected.rows[3].value, undefined)
  assert.equal(projected.rows[4].value, undefined)
  for (const row of projected.rows) assert.equal(row.overridden, false)
})

test('投影：值缺失时 overridden 仍按快照算，readonly 永远不算已修改', () => {
  const settings = group('settings', 0, [
    { key: 'text', type: 'string', label: 'text.label' },
    { key: 'loader', type: 'readonly', label: 'loader.label' },
  ])
  const projected = projectIdeConfig(
    [settings],
    new Map([
      [
        'settings',
        snapshot({
          values: {},
          overrides: new Set(['text', 'loader']),
        }),
      ],
    ]),
    translator(),
  ).domains[0].sections[0]

  assert.equal(projected.rows[0].value, '')
  assert.equal(projected.rows[0].overridden, true, '有覆盖但没读到值，仍算已修改')
  assert.equal(projected.rows[1].overridden, false, 'readonly 行永远 overridden = false')
})

test('投影：组状态与错误原样透传（失败只影响本组）', () => {
  const healthy = group('healthy', 0, [])
  const broken = group('broken', 1, [])
  const view = projectIdeConfig(
    [healthy, broken],
    new Map([
      ['healthy', snapshot({ status: 'ready' })],
      ['broken', snapshot({ status: 'error', error: '连不上远程服务' })],
    ]),
    translator(),
  )

  const [healthySection, brokenSection] = view.domains.map((domain) => domain.sections[0])
  assert.equal(healthySection.status, 'ready')
  assert.equal('error' in healthySection, false)
  assert.equal(brokenSection.status, 'error')
  assert.equal(brokenSection.error, '连不上远程服务')
})

test('describeIdeConfigError：Error / 字符串 / 对象 JSON / 空值兜底', () => {
  assert.equal(describeIdeConfigError(new Error('磁盘只读')), '磁盘只读')
  assert.equal(describeIdeConfigError('连不上'), '连不上')
  assert.equal(describeIdeConfigError({ code: 'storage-unavailable' }), '{"code":"storage-unavailable"}', '对象要 JSON 化，不能是 [object Object]')
  assert.equal(describeIdeConfigError(42), '42')
  assert.equal(describeIdeConfigError('   '), '   ', '空字符串没有更好的文案，原样返回')
})

test('投影：组自带的 translate 优先，缺省才用页面传入的那一个', () => {
  const own = group('tunnel', 10, [
    { key: 'clientPort', type: 'number', label: 'tunnel.clientPort.label', hint: 'tunnel.clientPort.hint' },
  ], {
    label: 'tunnel.label',
    translate: translator({
      'tunnel.label': '远程接入',
      'tunnel.clientPort.label': '客户端端口',
      'tunnel.clientPort.hint': '0 = 自动分配',
    }),
  })
  const inherited = group('git', 20, [{ key: 'enabled', type: 'boolean', label: 'git.enabled.label' }], {
    label: 'git.label',
  })
  const view = projectIdeConfig([own, inherited], new Map(), translator(GIT_LABELS))

  const [tunnel, git] = view.domains.map((domain) => domain.sections[0])
  assert.equal(tunnel.label, '远程接入', '组自己的字典优先')
  assert.equal(tunnel.rows[0].label, '客户端端口')
  assert.equal(tunnel.rows[0].hint, '0 = 自动分配')
  assert.equal(git.label, 'Git', '没有自带 translate 的组回落到页面传入的解析函数')
  assert.equal(git.rows[0].label, 'AI 生成提交信息')
})

// ─────────────────────────── 域投影（Domain-first） ───────────────────────────

test('域投影：没有 domain 的旧节合成单节域，域 id/order/label 沿用节', () => {
  const git = group('git', 20, [{ key: 'enabled', type: 'boolean', label: 'git.enabled.label' }], {
    label: 'git.label',
    description: 'git.description',
  })
  const view = projectIdeConfig([git], new Map(), translator(GIT_LABELS))

  assert.deepEqual(
    view.domains.map((domain) => ({ id: domain.id, order: domain.order, label: domain.label })),
    [{ id: 'git', order: 20, label: 'Git' }],
    '旧节的 id/order/label 直接成为合成域的 id/order/label',
  )
  assert.deepEqual(view.domains[0].sections.map((section) => section.id), ['git'])
  assert.equal('description' in view.domains[0], false, '旧节没有域说明，合成域也不凭空造一个')
})

test('域投影：同域声明合并成一个域；域内节按节 order 排，同 order 保持传入顺序', () => {
  const domain = { id: 'editor', order: 50, label: 'editor.label', description: 'editor.description' }
  const keymap = group('keymap', 20, [], { domain: { ...domain }, label: 'keymap.label' })
  const files = group('files', 10, [], { domain: { ...domain }, label: 'files.label', description: 'files.description' })
  const other = group('other', 10, [], { domain: { ...domain }, label: 'other.label' })
  const view = projectIdeConfig(
    [keymap, files, other],
    new Map(),
    translator({ 'editor.label': '编辑器', 'editor.description': '文件与键盘映射' }),
  )

  assert.equal(view.domains.length, 1, '同 id 的域声明合并，不为每个节各开一页')
  assert.deepEqual(view.domains[0].sections.map((section) => section.id), ['files', 'other', 'keymap'])
  assert.equal(view.domains[0].label, '编辑器', '域标题来自域声明的 label 键，不是某个节的标题')
  assert.equal(view.domains[0].description, '文件与键盘映射')
  assert.equal(view.domains[0].sections[0].description, 'files.description', '节自己的说明仍留在节上')
  assert.equal('description' in view.domains[0].sections[2], false)
})

test('域投影：域标题/说明用域内排最前的节自己的 translate 解析', () => {
  const domain = { id: 'editor', order: 50, label: 'editor.label', description: 'editor.description' }
  const files = group('files', 10, [], {
    domain: { ...domain },
    label: 'files.label',
    translate: translator({ 'editor.label': '编辑器（files 字典）', 'editor.description': '说明（files 字典）' }),
  })
  const keymap = group('keymap', 20, [], {
    domain: { ...domain },
    label: 'keymap.label',
    translate: translator({ 'editor.label': '编辑器（keymap 字典）' }),
  })
  const view = projectIdeConfig([keymap, files], new Map(), translator())

  assert.equal(view.domains[0].label, '编辑器（files 字典）')
  assert.equal(view.domains[0].description, '说明（files 字典）')
})

// ─────────────────── 登记簿：同域描述一致性（写时校验） ───────────────────

const JAVA_DOMAIN = { id: 'java', order: 10, label: 'java.label', description: 'java.description' }

test('登记簿：同域描述一致 → 正常合并注册，keywords 允许不同', () => {
  const registry = new IdeConfigRegistry()
  registry.register(group('jdk', 10, [], { domain: JAVA_DOMAIN }))
  registry.register(group('maven', 20, [], { domain: { ...JAVA_DOMAIN, keywords: ['build'] } }))
  registry.register(group('gradle', 30, [], { domain: { ...JAVA_DOMAIN, keywords: ['build'] } }))

  assert.deepEqual(registry.groups().map((entry) => entry.id), ['jdk', 'maven', 'gradle'])
})

test('登记簿：同域 order/label/description 不一致在落表前抛，revision 不变', () => {
  const registry = new IdeConfigRegistry()
  registry.register(group('jdk', 10, [], { domain: JAVA_DOMAIN }))
  const before = registry.revision()

  assert.throws(
    () => registry.register(group('maven', 20, [], { domain: { ...JAVA_DOMAIN, order: 20 } })),
    /ide config domain "java" is declared inconsistently/,
    '同域 order 不一致要响亮失败，否则左侧排序静默漂移',
  )
  assert.throws(
    () => registry.register(group('maven', 20, [], { domain: { ...JAVA_DOMAIN, label: 'java.other' } })),
    /ide config domain "java" is declared inconsistently/,
  )
  assert.throws(
    () => registry.register(group('maven', 20, [], { domain: { ...JAVA_DOMAIN, description: '另一个说明' } })),
    /ide config domain "java" is declared inconsistently/,
  )
  assert.throws(
    () => registry.register(group('maven', 20, [], { domain: { id: 'java', order: 10, label: 'java.label' } })),
    /ide config domain "java" is declared inconsistently/,
    '一个有 description、一个没有，也算不一致',
  )

  assert.equal(registry.revision(), before, '被拒绝的注册不算一次变化')
  assert.deepEqual(registry.groups().map((entry) => entry.id), ['jdk'])
})

test('登记簿：注销同域的一个节只撤自己，其它节照常，域仍在', () => {
  const registry = new IdeConfigRegistry()
  const disposeJdk = registry.register(group('jdk', 10, [], { domain: JAVA_DOMAIN }))
  registry.register(group('maven', 20, [], { domain: { ...JAVA_DOMAIN } }))

  disposeJdk()
  disposeJdk()
  assert.deepEqual(registry.groups().map((entry) => entry.id), ['maven'])
  assert.deepEqual(
    projectIdeConfig(registry.groups(), new Map(), translator()).domains.map((domain) => domain.id),
    ['java'],
    '域里还有节，域就还在',
  )
})

test('登记簿：同域 group 不一致要拒绝；投影把缺省 group 归一成 extensions', () => {
  const registry = new IdeConfigRegistry()
  const baseDomain = { ...JAVA_DOMAIN, group: 'base' }
  registry.register(group('jdk', 10, [], { domain: baseDomain }))
  assert.throws(
    () => registry.register(group('maven', 20, [], { domain: JAVA_DOMAIN })),
    /ide config domain "java" is declared inconsistently/,
    '同一域一个写 base、一个省略，不能让导航分组静默漂移',
  )

  const legacy = new IdeConfigRegistry()
  legacy.register(group('jdk', 10, [], { domain: JAVA_DOMAIN }))
  const view = projectIdeConfig(legacy.groups(), new Map(), translator())
  assert.equal(view.domains[0].group, 'extensions', '未声明 group 的域默认归扩展，不挤进基础')

  const explicit = new IdeConfigRegistry()
  explicit.register(group('jdk', 10, [], { domain: baseDomain }))
  assert.equal(
    projectIdeConfig(explicit.groups(), new Map(), translator()).domains[0].group,
    'base',
    '显式 base 要投影出来',
  )
})

test('域投影：域按 domain.order 排，旧节合成域与声明域混排；同 order 保持传入顺序', () => {
  const java = { id: 'java', order: 10, label: 'java.label' }
  const editor = { id: 'editor', order: 50, label: 'editor.label' }
  const connect = { id: 'connect', order: 50, label: 'connect.label' }
  const view = projectIdeConfig(
    [
      group('keymap', 20, [], { domain: connect, label: 'keymap.label' }),
      group('git', 70, [], { label: 'git.label' }),
      group('jdk', 10, [], { domain: java, label: 'jdk.label' }),
      group('files', 10, [], { domain: editor, label: 'files.label' }),
    ],
    new Map(),
    translator(),
  )

  assert.deepEqual(
    view.domains.map((domain) => domain.id),
    ['java', 'connect', 'editor', 'git'],
    '域序 = 域声明的 order；同 order 按传入顺序；旧节用节 order 当域 order',
  )
})

test('域投影：没有节的域不出现；注销最后一个节后域消失', () => {
  const registry = new IdeConfigRegistry()
  const dispose = registry.register(group('jdk', 10, [], { domain: JAVA_DOMAIN }))
  assert.deepEqual(projectIdeConfig(registry.groups(), new Map(), translator()).domains.map((d) => d.id), ['java'])

  dispose()
  assert.deepEqual(projectIdeConfig(registry.groups(), new Map(), translator()).domains, [], '最后一个节注销后域整个消失')
  assert.deepEqual(projectIdeConfig([], new Map(), translator()).domains, [], '空登记簿投影成空域列表')
})

test('域投影：域的已修改计数 = 各节 overridden 行数之和', () => {
  const java = { id: 'java', order: 10, label: 'java.label' }
  const jdk = group('jdk', 10, [
    { key: 'jdk.path', type: 'path', label: 'jdk.path.label' },
    { key: 'jdk.version', type: 'string', label: 'jdk.version.label' },
  ], { domain: java, label: 'jdk.label' })
  const maven = group('maven', 20, [
    { key: 'maven.command', type: 'string', label: 'maven.command.label' },
    { key: 'maven.offline', type: 'boolean', label: 'maven.offline.label' },
    { key: 'maven.readonly', type: 'readonly', label: 'maven.readonly.label' },
  ], { domain: { ...java }, label: 'maven.label' })
  const view = projectIdeConfig(
    [jdk, maven],
    new Map([
      ['jdk', snapshot({ values: { 'jdk.path': '/jdk' }, overrides: new Set(['jdk.path']) })],
      ['maven', snapshot({ values: {}, overrides: new Set(['maven.command', 'maven.offline', 'maven.readonly']) })],
    ]),
    translator(),
  )

  assert.equal(view.domains[0].sections[0].rows[0].overridden, true)
  assert.equal(view.domains[0].overriddenCount, 3, 'jdk 1 条 + maven 2 条；readonly 行不算已修改')
})

test('域投影：某节 error 只影响本节的 status/error，同域其它节与域计数照常', () => {
  const java = { id: 'java', order: 10, label: 'java.label' }
  const view = projectIdeConfig(
    [
      group('jdk', 10, [{ key: 'jdk.path', type: 'path', label: 'jdk.path.label' }], {
        domain: java,
        label: 'jdk.label',
      }),
      group('maven', 20, [{ key: 'maven.command', type: 'string', label: 'maven.command.label' }], {
        domain: { ...java },
        label: 'maven.label',
      }),
    ],
    new Map([
      ['jdk', snapshot({ status: 'error', error: '全局设置文件损坏' })],
      ['maven', snapshot({ values: { 'maven.command': 'mvn' }, overrides: new Set(['maven.command']) })],
    ]),
    translator(),
  )

  const [jdk, maven] = view.domains[0].sections
  assert.equal(jdk.status, 'error')
  assert.equal(jdk.error, '全局设置文件损坏')
  assert.equal(maven.status, 'ready')
  assert.equal('error' in maven, false)
  assert.equal(view.domains[0].overriddenCount, 1, '坏掉的节不影响别的节的计数')
})

test('登记簿 + 投影：乱序注册后域按 domain.order、节按域内 order 输出', () => {
  const registry = new IdeConfigRegistry()
  const java = { id: 'java', order: 10, label: 'java.label' }
  const editor = { id: 'editor', order: 50, label: 'editor.label' }
  registry.register(group('gradle', 30, [], { domain: { ...java }, label: 'gradle.label' }))
  registry.register(group('keymap', 20, [], { domain: editor, label: 'keymap.label' }))
  registry.register(group('jdk', 10, [], { domain: { ...java }, label: 'jdk.label' }))
  registry.register(group('maven', 20, [], { domain: { ...java }, label: 'maven.label' }))

  const view = projectIdeConfig(registry.groups(), new Map(), translator())
  assert.deepEqual(view.domains.map((domain) => domain.id), ['java', 'editor'])
  assert.deepEqual(view.domains[0].sections.map((section) => section.id), ['jdk', 'maven', 'gradle'])
})


// ─────────────────── 共享空节来源（跨包复用） ───────────────────

test('共享空节来源：三个动作都返回同一份就绪空快照（可跨包复用，不各写一份）', async () => {
  assert.deepEqual(EMPTY_IDE_CONFIG_SNAPSHOT, { status: 'ready', values: {}, overrides: new Set() })
  assert.equal(await EMPTY_IDE_CONFIG_SOURCE.read(), EMPTY_IDE_CONFIG_SNAPSHOT)
  assert.equal(await EMPTY_IDE_CONFIG_SOURCE.write({ anything: true }), EMPTY_IDE_CONFIG_SNAPSHOT)
  assert.equal(await EMPTY_IDE_CONFIG_SOURCE.reset(['anything']), EMPTY_IDE_CONFIG_SNAPSHOT)
})

// ─────────────────── 域文案：未知 locale 键不能露出键名 ───────────────────

test('域投影：域 label 的 locale 键解析不出时回退到域 id，不把 domain.kotlin 这类键名露给用户', () => {
  const kotlin = { id: 'kotlin', order: 25, label: 'domain.kotlin', description: 'domain.kotlin.description' }
  const view = projectIdeConfig(
    [group('kotlin.settings', 10, [], { domain: kotlin, label: 'kotlin.label' })],
    new Map(),
    translator(),
  )

  assert.equal(view.domains[0].id, 'kotlin', '未知域仍有入口（id 就是它的稳定名字）')
  assert.equal(view.domains[0].label, 'kotlin', '解析不出的域文案要回退到 id，不能显示 locale 键')
  assert.equal('description' in view.domains[0], false, '解析不出的域说明宁可省略，也不能显示键名')
})

test('域投影：域 label 能被翻译时照旧用译文（回退只影响解析不出的键）', () => {
  const editor = { id: 'editor', order: 50, label: 'domain.editor' }
  const view = projectIdeConfig(
    [group('files', 10, [], { domain: editor, label: 'files.label' })],
    new Map(),
    translator({ 'domain.editor': '编辑器' }),
  )
  assert.equal(view.domains[0].label, '编辑器')
})

// ─────────────────── 呈现面：只读诊断不进主导航 ───────────────────

test('域投影：节默认归 settings；显式声明 surface=diagnostics 时原样带进视图', () => {
  const editor = { id: 'editor', order: 50, label: 'domain.editor', group: 'base' }
  const view = projectIdeConfig(
    [
      group('preferences', 10, [{ key: 'wrap', type: 'boolean', label: 'wrap.label' }], {
        domain: editor,
        label: 'preferences.label',
      }),
      group('files', 20, [], {
        domain: { ...editor },
        label: 'files.label',
        surface: 'diagnostics',
      }),
    ],
    new Map(),
    translator({ 'domain.editor': '编辑器' }),
  )

  const [preferences, files] = view.domains[0].sections
  assert.equal(preferences.surface, 'settings', '没有声明 surface 的节默认是可配置设置')
  assert.equal(files.surface, 'diagnostics', '显式声明 diagnostics 的只读节应保留它的呈现面')
  assert.equal(files.order, 20, 'surface 不改变域内顺序')
  assert.deepEqual(files.rows, [], 'surface 不改变行 / 来源契约')
})
