// 「IDE 配置」里的三个节：`editor.preferences`（编辑器偏好，order 5）、`files`
// （文件，order 10）与 `keymap`（键盘映射，order 20），同属「编辑器」域
// （domain id `editor`，域 order 50）。
//
// 这些声明错了都是静默的：
//
//   · 节 id 与面板 id 对不上 → 页面按节 id 取不到面板，节下面一片空白；
//   · 节 order 写错 → 编辑器域里「文件」与「键盘映射」顺序反了；
//   · 两个节给的域描述不一致 → 登记簿在注册时抛（整页红，而且是运行期才炸）；
//   · 域文案的 locale 键缺在某个语言字典里 → 该语言下域标题显示成键名；
//   · 来源给 `loading` / `unavailable` → 页面根本不渲染面板（连报错都没有）；
//   · 注销漏撤一个 → IDE 配置里留下一个点不动的空节。
//
// 节里**没有行**：页面自带表单（生效配置 / 键盘映射编辑器），字段留空、由
// `ide.config.panel` 面板承载。断言只落在登记面产物（声明 + 投影）上，不碰 React。
//
// 跑法：`pnpm --filter @zhangzhian/dsh-ide-files test`（脚本先 build）。
import assert from 'node:assert/strict'
import { test } from 'node:test'

const {
  EDITOR_PREFERENCES_IDE_CONFIG_GROUP_ID,
  EDITOR_PREFERENCES_IDE_CONFIG_ORDER,
  EDITOR_DOMAIN,
  FILES_IDE_CONFIG_GROUP_ID,
  KEYMAP_IDE_CONFIG_GROUP_ID,
  createEditorPreferencesIdeConfigGroup,
  createEditorPreferencesSource,
  createFilesIdeConfigGroup,
  createKeymapIdeConfigGroup,
  installFilesIdeConfig,
} = await import('../../.scratch/client/client/ide-config.js')
const {
  EDITOR_PREVIEW_KEY,
  EDITOR_WRAP_KEY,
  overriddenEditorPreferences,
  readEditorWordWrap,
} = await import('../../.scratch/client/client/prefs.js')
const { IdeConfigRegistry, projectIdeConfig } = await import('@zhangzhian/dsh-ide-shared/ide-config')
const locale = await import('../../.scratch/client/client/locale/index.js')

/** 本包 8 套字典（zh / en + ja/es/fr/de/ru/pt），域文案的键集要对账。 */
const DICTIONARIES = [['zh', locale.zh], ['en', locale.en], ...locale.EXTRA_LOCALES]

test('★ 域声明：偏好 / files / keymap 同属编辑器域，节内 order 5 / 10 / 20', () => {
  const preferences = createEditorPreferencesIdeConfigGroup()
  assert.equal(preferences.id, EDITOR_PREFERENCES_IDE_CONFIG_GROUP_ID)
  assert.equal(EDITOR_PREFERENCES_IDE_CONFIG_ORDER, 5, '编辑器偏好排在文件之前')
  assert.equal(preferences.order, 5)
  assert.deepEqual(
    preferences.fields.map((field) => [field.key, field.type]),
    [['wordWrap', 'boolean'], ['previewMode', 'enum']],
    '编辑器偏好是两条真实的声明式设置行',
  )

  const files = createFilesIdeConfigGroup()
  assert.equal(files.id, FILES_IDE_CONFIG_GROUP_ID)
  assert.equal(FILES_IDE_CONFIG_GROUP_ID, 'files', '面板按节 id 取，id 必须叫 files')
  assert.equal(files.order, 10, '文件是编辑器域里的第一节（节内 order 10）')
  assert.equal(files.surface, 'diagnostics', '文件生效配置只读，收进只读诊断抽屉，不占主导航')
  assert.equal(preferences.surface, undefined, '编辑器偏好是可配置设置，留在主路径')
  assert.deepEqual(files.fields, [], '文件页自带只读表单，节里不拆行')
  assert.deepEqual(
    files.domain,
    { id: 'editor', order: 50, label: 'domain.editor', description: 'domain.editor.description', group: 'base' },
    '文件节必须声明编辑器域；域 order 50 决定它在左侧导航里的位置',
  )

  const keymap = createKeymapIdeConfigGroup()
  assert.equal(keymap.id, KEYMAP_IDE_CONFIG_GROUP_ID)
  assert.equal(KEYMAP_IDE_CONFIG_GROUP_ID, 'keymap', '面板按节 id 取，id 必须叫 keymap')
  assert.equal(keymap.order, 20, '键盘映射是编辑器域里的第二节（节内 order 20）')
  assert.equal(keymap.surface, undefined, '键盘映射可改键，留在主路径')
  assert.deepEqual(keymap.fields, [], '键盘映射页自带编辑器，节里不拆行')

  // ★ 同一个域由两个节声明：id / order / label / description 必须逐字一致，
  //   否则登记簿在注册时抛（`assertDomainConsistent`）。
  assert.deepEqual(keymap.domain, files.domain, '两个节必须给逐字一致的域描述')
  assert.deepEqual(preferences.domain, files.domain, '偏好节也必须给一致的域描述')
  assert.deepEqual(EDITOR_DOMAIN, files.domain, '导出的域常量就是两个节共用的那一份')
})

test('★ 域文案走本包 8 套字典：域标题 / 说明每种语言都查得到', () => {
  const files = createFilesIdeConfigGroup()
  assert.equal(files.translate('domain.editor'), '编辑器')
  assert.equal(
    files.translate('domain.editor.description'),
    '文件与键盘映射的编辑器设置。',
    '域说明要说清这个域里有什么（译文改动时要同步 8 套字典）',
  )
  for (const [language, dictionary] of DICTIONARIES) {
    for (const key of [files.domain.label, files.domain.description]) {
      assert.equal(typeof dictionary[key], 'string', `${language} 字典缺 ${key}（该语言下域标题会变键名）`)
      assert.notEqual(dictionary[key], '', `${language}.${key} 是空串`)
    }
  }
})

test('★ 投影：三个节聚合出一个编辑器域，域内按节 order 排', () => {
  const registry = new IdeConfigRegistry()
  const dispose = installFilesIdeConfig(registry)
  const view = projectIdeConfig(registry.groups(), new Map(), (key) => locale.zh[key] ?? key)

  assert.equal(view.domains.length, 1, '两个节同属一个域，投影后只出现一个域')
  const domain = view.domains[0]
  assert.equal(domain.id, 'editor')
  assert.equal(domain.order, 50)
  assert.equal(domain.label, '编辑器', '域标题经贡献方绑的字典解析')
  assert.equal(domain.description, '文件与键盘映射的编辑器设置。')
  assert.deepEqual(
    domain.sections.map((section) => [section.id, section.order]),
    [['editor.preferences', 5], ['files', 10], ['keymap', 20]],
    '编辑器域内的节顺序：编辑器偏好 → 文件 → 键盘映射',
  )

  dispose()
  assert.deepEqual(registry.groups(), [], '注销后三个节都撤掉')
})

test('★ 节文案仍走本包字典（translate 绑 files 的 t）', () => {
  const files = createFilesIdeConfigGroup()
  const keymap = createKeymapIdeConfigGroup()

  assert.equal(typeof files.translate, 'function', '节必须带 translate —— 否则页面用 ideConfig 命名空间查到键名')
  assert.equal(files.translate('tab.settings'), '文件')
  assert.equal(typeof keymap.translate, 'function')
  assert.equal(keymap.translate('keymap.tab'), '键盘映射')
})

test('★ 空节的来源是 ready：loading/unavailable 时页面不会渲染面板', async () => {
  const files = createFilesIdeConfigGroup()
  const snapshot = await files.source.read()
  assert.equal(snapshot.status, 'ready', '节就绪，页面才会把 ide.config.panel 挂出来')
  assert.deepEqual(snapshot.values, {})
  assert.deepEqual([...snapshot.overrides], [], '没有行就没有已修改项')

  assert.equal((await files.source.write({})).status, 'ready', '没有可写字段时也要满足来源契约')
  assert.equal((await files.source.reset([])).status, 'ready')
})

test('★ 编辑器偏好：默认值来自宿主，写入 / 重置读写同一对 localStorage 键', async () => {
  const memory = new Map()
  const storage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => memory.set(key, String(value)),
    removeItem: (key) => memory.delete(key),
  }
  const defaults = { wordWrap: false, previewMode: 'editor' }
  const source = createEditorPreferencesSource(async () => defaults, storage)

  let snapshot = await source.read()
  assert.equal(snapshot.status, 'ready')
  assert.deepEqual(snapshot.values, defaults, '没有用户存储时回落到宿主默认值')
  assert.deepEqual([...snapshot.overrides], [], '没有用户层时不算已修改')

  snapshot = await source.write({ wordWrap: true, previewMode: 'preview' })
  assert.deepEqual(snapshot.values, { wordWrap: true, previewMode: 'preview' })
  assert.deepEqual([...snapshot.overrides].sort(), ['previewMode', 'wordWrap'])
  assert.equal(memory.get(EDITOR_WRAP_KEY), '1', '自动折行沿用旧的 1 / 0 存储格式')
  assert.equal(memory.get(EDITOR_PREVIEW_KEY), 'preview')

  snapshot = await source.reset(['wordWrap'])
  assert.deepEqual(snapshot.values, { wordWrap: false, previewMode: 'preview' })
  assert.deepEqual([...snapshot.overrides], ['previewMode'])
  assert.equal(memory.has(EDITOR_WRAP_KEY), false, '恢复默认要删用户层键')

  // 旧版查看器存下的 '0' 仍然按“用户选了不折行”读，不丢升级前的选择。
  const legacy = {
    getItem: (key) => (key === EDITOR_WRAP_KEY ? '0' : null),
    setItem: () => undefined,
    removeItem: () => undefined,
  }
  assert.equal(readEditorWordWrap(true, legacy), false)
  assert.deepEqual([...overriddenEditorPreferences(legacy)], ['wordWrap'])
})

test('登记面：installFilesIdeConfig 把三个节交给 ctx.ideConfig，注销只撤自己', () => {
  const registry = new IdeConfigRegistry()
  const foreign = { ...createFilesIdeConfigGroup(), id: 'foreign', order: 1, label: 'foreign' }
  registry.register(foreign)

  const dispose = installFilesIdeConfig(registry)
  assert.deepEqual(
    registry.groups().map((group) => group.id),
    ['foreign', 'editor.preferences', 'files', 'keymap'],
    '三个节都要登记，且按节 order 排好',
  )

  dispose()
  assert.deepEqual(
    registry.groups().map((group) => group.id),
    ['foreign'],
    '注销后本包的节必须消失，也不能误删别人的节',
  )
})
