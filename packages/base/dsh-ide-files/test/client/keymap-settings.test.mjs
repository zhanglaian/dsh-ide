// 票 03：设置页「键盘映射」（只读）—— 分组投影 / 搜索语义 / 状态徽标 / SSR 渲染。
//
// 覆盖：
//   ① 行投影：分组顺序稳定、组内保持命令表顺序、键帽按平台格式化、未绑定 / 自定义 /
//      屏蔽 / 平台来源；
//   ② 状态徽标四种：正常 / 与平台命令冲突 / 浏览器保留 / 编辑器外归平台，以及平台
//      服务缺席 / describeBinding 抛错时的降级；
//   ③ 四类搜索：动作名、中文别名、英文别名、当前键组合；大小写与空格容错；
//   ④ 三态可读：空查询（总数文案）、无匹配（可行动空态）、存储不可用（降级提示）；
//   ⑤ 纯键盘浏览的 SSR 契约：可见 label、aria-live 计数、roving tabindex、命令 id 作 key；
//   ⑥ 样式硬约束：继承外壳内容宽、平台焦点环、reduced-motion、无 outline:none、类名前缀；
//   ⑦ 八套 locale 键集一致；
//   ⑧ 只读：不传 actionSlot 时页面没有按钮（04 / 05 才接挂载点）。
//
// 被测代码是 `tsc` 编译到 `.scratch/client/` 的产物（见 package.json 的 test 脚本）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { installDom } from './dom.mjs'
import { stubPrimitives } from './primitives-stub.mjs'

installDom()
stubPrimitives()

const settings = await import('../../.scratch/client/client/keymap/settings/index.js')
const { KEYMAP_SETTINGS_CSS } = await import('../../.scratch/client/client/keymap/settings/styles.js')
const keymap = await import('../../.scratch/client/client/keymap/index.js')
const locale = await import('../../.scratch/client/client/locale/index.js')

const { installLocale, zh } = locale

/*
 * 装一个**最小的 locale 服务**（和 quick-open-symbols.test.mjs 同一套做法）：
 * 裸 Node 里没有平台注入的 locale，不装的话 `t()` 退回 zh 原文案但不做 `{param}`
 * 插值 —— 计数文案里的 `{count}` 就测不到真实值。
 */
installLocale({
  bind: () => (key, params = {}) =>
    String(zh[key] ?? key).replace(/\{(\w+)\}/gu, (match, name) =>
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
    ),
})

/** 一条空 patch。 */
const EMPTY_PATCH = { schemaVersion: 1, template: keymap.IDEA_TEMPLATE_ID, bindings: {} }

/**
 * 用真实命令表解析当前行。
 *
 * @param platform - 设备平台。
 * @param patch - 覆盖 patch。
 * @returns 行。
 */
function realRows(platform = 'windows', patch = EMPTY_PATCH) {
  return keymap.resolveRows({
    commands: keymap.EDITOR_COMMANDS,
    template: keymap.IDEA_TEMPLATE,
    patch,
    platform,
  })
}

/**
 * 把命令表解析成行（合成命令用）。
 *
 * @param commands - 命令表。
 * @param options - patch / 平台。
 * @returns 行。
 */
function rowsOf(commands, options = {}) {
  const template = Object.fromEntries(
    commands.filter((command) => command.defaultBinding !== null).map((command) => [command.id, command.defaultBinding]),
  )
  return keymap.resolveRows({
    commands,
    template,
    patch: options.patch ?? EMPTY_PATCH,
    platform: options.platform ?? 'windows',
  })
}

/**
 * 造一条命令。
 *
 * @param overrides - 覆盖字段。
 * @returns 命令。
 */
function commandOf(overrides = {}) {
  return {
    id: 'editor.duplicateLine',
    group: 'editing',
    owner: 'editor',
    labelKey: 'keymap.editor.duplicateLine',
    aliases: [],
    defaultBinding: { code: 'KeyD', modifiers: ['primary'] },
    ...overrides,
  }
}

/** 视图 props 的默认值。 */
function viewProps(overrides = {}) {
  return { rows: [], platform: 'windows', storage: 'available', query: '', ...overrides }
}

/**
 * SSR 渲染视图。
 *
 * @param props - 视图 props。
 * @returns HTML 串。
 */
function htmlOf(props) {
  return renderToStaticMarkup(createElement(settings.KeymapSettingsView, props))
}

/**
 * 分组投影 + 搜索过滤后的命令 id 序列。
 *
 * @param rows - 行。
 * @param query - 查询。
 * @param platform - 平台。
 * @param describe - 候选校验。
 * @returns id 数组。
 */
function idsOf(rows, query, platform = 'windows', describe = undefined) {
  const groups = settings.filterKeymapGroups(settings.projectKeymapGroups(rows, platform, describe), query, platform)
  return groups.flatMap((group) => group.rows.map((view) => view.row.command.id))
}

// ───────────────────────── ① 行投影：分组 / 键帽 / 来源 ─────────────────────────

test('分组按 编辑 → 导航 → 搜索 → 运行 → 工作台 排列，组内保持命令表顺序', () => {
  const commands = [
    commandOf({ id: 'editor.save', group: 'workbench', labelKey: 'editor.save', aliases: ['save'] }),
    commandOf({ id: 'editor.duplicateLine' }),
    commandOf({ id: 'editor.deleteLine', labelKey: 'keymap.editor.deleteLine', aliases: ['delete line'] }),
    commandOf({ id: 'editor.gotoSymbol', group: 'navigation', labelKey: 'keymap.editor.gotoSymbol' }),
    commandOf({ id: 'editor.fakeSearch', group: 'search', labelKey: 'keymap.editor.gotoSymbol', defaultBinding: null }),
    commandOf({ id: 'editor.fakeRun', group: 'run', labelKey: 'keymap.editor.gotoSymbol', defaultBinding: null }),
  ]
  const groups = settings.projectKeymapGroups(rowsOf(commands), 'windows', undefined)
  assert.deepEqual(
    groups.map((group) => group.group),
    ['editing', 'navigation', 'search', 'run', 'workbench'],
  )
  assert.deepEqual(
    groups[0].rows.map((view) => view.row.command.id),
    ['editor.duplicateLine', 'editor.deleteLine'],
    '组内顺序 = 命令表顺序（数组顺序就是分派优先级，不能按名字重排）',
  )
})

test('键帽按平台格式化：Windows 是 Ctrl+D，macOS 是 ⌘D；来源显示默认', () => {
  const commands = [commandOf()]
  const windows = settings.projectKeymapGroups(rowsOf(commands, { platform: 'windows' }), 'windows', undefined)
  const macos = settings.projectKeymapGroups(rowsOf(commands, { platform: 'macos' }), 'macos', undefined)
  assert.equal(windows[0].rows[0].keycap, 'Ctrl+D')
  assert.equal(macos[0].rows[0].keycap, '⌘D')
  assert.equal(windows[0].rows[0].row.source, 'default')
  assert.equal(windows[0].rows[0].status.status, 'normal')
})

test('用户覆盖 / 屏蔽：来源分别显示「自定义」「已屏蔽」，屏蔽仍保留默认键（用于吞键）', () => {
  const commands = [commandOf()]
  const overridePatch = { schemaVersion: 1, template: keymap.IDEA_TEMPLATE_ID, bindings: { 'editor.duplicateLine': { code: 'KeyK', modifiers: ['primary', 'shift'] } } }
  const overridden = settings.projectKeymapGroups(rowsOf(commands, { patch: overridePatch }), 'windows', undefined)[0].rows[0]
  assert.equal(overridden.row.source, 'override')
  assert.equal(overridden.keycap, 'Ctrl+Shift+K')
  assert.equal(settings.rowSourceKey(overridden.row), 'keymap.source.override')

  const blockedPatch = { schemaVersion: 1, template: keymap.IDEA_TEMPLATE_ID, bindings: { 'editor.duplicateLine': null } }
  const blocked = settings.projectKeymapGroups(rowsOf(commands, { patch: blockedPatch }), 'windows', undefined)[0].rows[0]
  assert.equal(blocked.row.source, 'blocked')
  assert.equal(blocked.keycap, 'Ctrl+D', '屏蔽 = 仍解析出默认键（分派器用它吞掉按键），只是不执行')
  assert.equal(settings.rowSourceKey(blocked.row), 'keymap.source.blocked')
})

test('未绑定 / 平台命令：未绑定显示「未绑定」，平台命令的来源与状态都标成「平台」', () => {
  const commands = [
    commandOf({ id: 'editor.unbound', defaultBinding: null }),
    commandOf({ id: 'devtools-files.quickOpen', group: 'search', owner: 'platform', labelKey: 'search.tab.files' }),
  ]
  const groups = settings.projectKeymapGroups(rowsOf(commands), 'windows', undefined)
  const unbound = groups[0].rows[0]
  assert.equal(unbound.keycap, '')
  assert.equal(settings.rowSourceKey(unbound.row), 'keymap.source.unbound')

  const platformRow = groups.find((group) => group.group === 'search').rows[0]
  assert.equal(settings.rowSourceKey(platformRow.row), 'keymap.source.platform')
  assert.equal(platformRow.status.status, 'platform')
})

test('来源进视图模型：默认 / 自定义 / 已屏蔽 / 未配置 / 平台都有对应展示值', () => {
  const commands = [
    commandOf({ id: 'editor.duplicateLine' }),
    commandOf({ id: 'editor.deleteLine', labelKey: 'keymap.editor.deleteLine' }),
    commandOf({ id: 'editor.unbound', group: 'editing', defaultBinding: null }),
    commandOf({ id: 'devtools-files.quickOpen', group: 'search', owner: 'platform', labelKey: 'search.tab.files' }),
  ]
  const overridePatch = {
    schemaVersion: 1,
    template: keymap.IDEA_TEMPLATE_ID,
    bindings: {
      'editor.duplicateLine': { code: 'KeyK', modifiers: ['primary'] },
      'editor.deleteLine': null,
    },
  }
  const groups = settings.projectKeymapGroups(rowsOf(commands, { patch: overridePatch }), 'windows', undefined)
  const byId = new Map(groups.flatMap((group) => group.rows.map((view) => [view.row.command.id, view.source])))
  assert.equal(byId.get('editor.duplicateLine'), 'override')
  assert.equal(byId.get('editor.deleteLine'), 'blocked')
  assert.equal(byId.get('devtools-files.quickOpen'), 'platform', '平台应用命令的来源是「平台」而不是「默认」')
  assert.equal(byId.get('editor.unbound'), 'unbound')
  assert.equal(settings.KEYMAP_SOURCE_LABEL_KEYS.platform, 'keymap.source.platform')
  assert.equal(settings.KEYMAP_SOURCE_LABEL_KEYS.override, 'keymap.source.override')
  // 视图直接渲染来源列：平台行不能显示「默认」。
  const html = htmlOf(viewProps({ rows: rowsOf(commands, { patch: overridePatch }) }))
  assert.ok(html.includes('>平台</span>'), '平台应用命令的来源列显示「平台」')
  assert.ok(html.includes('>已屏蔽</span>'))
})

test('来源字段预留「内置」：KeymapRowSource 有 builtin，映射不是死键、8 语都有文案', () => {
  // 类型级扩展点在 types.ts 的 KeymapRowSource；这里断言映射与文案真的接通。
  assert.equal(settings.KEYMAP_SOURCE_LABEL_KEYS.builtin, 'keymap.source.builtin')
  const builtinRow = {
    command: commandOf({ id: 'editor.futureBuiltin', defaultBinding: null }),
    source: 'builtin',
    defaultBinding: null,
    binding: null,
  }
  assert.equal(settings.rowSource(builtinRow), 'builtin')
  assert.equal(settings.rowSourceKey(builtinRow), 'keymap.source.builtin')
  const { zh, en, ja, es, fr, de, ru, pt } = locale
  for (const [language, dictionary] of Object.entries({ zh, en, ja, es, fr, de, ru, pt })) {
    assert.equal(typeof dictionary['keymap.source.builtin'], 'string', `${language} 缺 keymap.source.builtin`)
  }
})

// ───────────────────────── ② 状态徽标：冲突 / 保留 / 降级 ─────────────────────────

test('平台候选校验：issue → 浏览器保留；编辑器命令撞平台键 → 编辑器外归平台；其余正常', () => {
  const commands = [
    commandOf({ id: 'editor.duplicateLine' }),
    commandOf({ id: 'editor.deleteLine', labelKey: 'keymap.editor.deleteLine', defaultBinding: { code: 'KeyY', modifiers: ['primary'] } }),
    commandOf({ id: 'editor.gotoReferences', group: 'navigation', labelKey: 'keymap.editor.gotoReferences', defaultBinding: { code: 'F12', modifiers: ['shift'] } }),
  ]
  /** 假平台：Ctrl+D 撞平台命令（编辑器内我们赢），Shift+F12 被浏览器保留。 */
  const describe = (binding) => {
    if (binding.code === 'KeyD') return { issue: null, conflicts: ['devtools-files.quickOpen'] }
    if (binding.code === 'F12') return { issue: 'reserved', conflicts: [] }
    return { issue: null, conflicts: [] }
  }
  const groups = settings.projectKeymapGroups(rowsOf(commands), 'windows', describe)
  assert.equal(groups[0].rows[0].status.status, 'platform', '编辑器命令撞平台键 = 编辑器外归平台，不是冲突')
  assert.deepEqual(groups[0].rows[0].status.conflicts, ['devtools-files.quickOpen'], '冲突来源仍然保留给 UI 说明')
  assert.equal(groups[0].rows[1].status.status, 'normal')
  assert.equal(groups[1].rows[0].status.status, 'reserved')
  assert.equal(groups[1].rows[0].status.issue, 'reserved')
})

test('四态各有可达路径：正常 / 与平台命令冲突 / 浏览器保留 / 编辑器外归平台', () => {
  const editorRow = rowsOf([commandOf({ id: 'editor.duplicateLine' })])[0]
  const platformRow = rowsOf([
    commandOf({ id: 'devtools-files.quickOpen', group: 'search', owner: 'platform', labelKey: 'search.tab.files' }),
  ])[0]
  const describeOf = (result) => () => result

  // 正常：编辑器命令，平台没报问题。
  assert.equal(settings.deriveRowStatus(editorRow, undefined).status, 'normal')
  assert.equal(settings.deriveRowStatus(editorRow, { issue: null, conflicts: [] }).status, 'normal')
  // 编辑器外归平台：平台拥有这条命令（应用命令），没有冲突时也标平台。
  assert.equal(settings.deriveRowStatus(platformRow, { issue: null, conflicts: [] }).status, 'platform')
  assert.equal(settings.deriveRowStatus(platformRow, undefined).status, 'platform', '平台服务缺席也不改变归属')
  // 编辑器外归平台（另一种来源）：编辑器命令与平台命令撞键。
  assert.equal(
    settings.deriveRowStatus(editorRow, { issue: null, conflicts: ['session.new'] }).status,
    'platform',
  )
  // 与平台命令冲突：平台命令之间抢同一组合。
  assert.equal(settings.deriveRowStatus(platformRow, { issue: null, conflicts: ['devtools-runs.run'] }).status, 'conflict')
  // 浏览器保留优先于冲突。
  assert.equal(
    settings.deriveRowStatus(platformRow, { issue: 'reserved', conflicts: ['devtools-runs.run'] }).status,
    'reserved',
  )
  assert.equal(settings.deriveRowStatus(editorRow, { issue: 'reserved', conflicts: [] }).status, 'reserved')
  void describeOf
})

test('稀疏徽标：正常行不占徽标位，只有需要留意的状态才出胶囊（不刷屏）', () => {
  const rows = realRows()
  const describe = (binding) => {
    if (binding.code === 'F12') return { issue: 'reserved', conflicts: [] }
    return { issue: null, conflicts: [] }
  }
  const html = htmlOf(viewProps({ rows, describe }))
  assert.ok(html.includes('dsh-files-keymap-status is-reserved'), '浏览器保留仍要有胶囊')
  assert.ok(html.includes('浏览器保留'))
  assert.ok(!html.includes('dsh-files-keymap-status is-normal'), '正常行不再渲染徽标')
  assert.ok(!html.includes('>正常<'), '页面不再逐行重复「正常」')
})

test('unsupported-browser / modifier-required / unsupported-key 也归入「浏览器保留」', () => {
  const commands = [commandOf({ id: 'editor.deleteLine', labelKey: 'keymap.editor.deleteLine' })]
  for (const issue of ['unsupported-browser', 'modifier-required', 'unsupported-key']) {
    const groups = settings.projectKeymapGroups(rowsOf(commands), 'windows', () => ({ issue, conflicts: [] }))
    assert.equal(groups[0].rows[0].status.status, 'reserved', `${issue} 应该标成浏览器保留`)
  }
})

test('describeBinding 抛错（平台不支持的物理键）只让那一行降级，不影响整页', () => {
  const face = {
    describeBinding(binding) {
      if (binding.code === 'F12') throw new Error('unsupported key')
      return { key: 'ignored', issue: null, conflicts: [] }
    },
  }
  const describe = settings.describeWithShortcuts(face)
  assert.notEqual(describe, undefined)
  const commands = [
    commandOf({ id: 'editor.duplicateLine' }),
    commandOf({ id: 'editor.gotoReferences', group: 'navigation', labelKey: 'keymap.editor.gotoReferences', defaultBinding: { code: 'F12', modifiers: ['shift'] } }),
  ]
  const groups = settings.projectKeymapGroups(rowsOf(commands), 'windows', describe)
  assert.equal(groups[0].rows[0].status.status, 'normal')
  assert.equal(groups[1].rows[0].status.status, 'normal', '抛错的一行降级成正常，而不是崩掉')
})

test('拿不到平台服务（describe 缺省）时全部降级为正常/平台，页面仍完整渲染', () => {
  assert.equal(settings.describeWithShortcuts(undefined), undefined)
  const html = htmlOf(viewProps({ rows: realRows(), describe: undefined }))
  assert.ok(html.includes('data-status="normal"'))
  assert.ok(html.includes('平台快捷键服务不可用'), '要告诉用户冲突校验这次做不了')
  assert.ok(html.includes('编辑器'), '列表本身仍然渲染')
})

// ───────────────────────── ③ 四类搜索 + 容错 ─────────────────────────

test('按动作名 / 中文别名 / 英文别名搜索，大小写与空格容错', () => {
  const rows = realRows()
  assert.deepEqual(idsOf(rows, '复制行'), ['editor.duplicateLine'])
  assert.deepEqual(idsOf(rows, '复制选区'), ['editor.duplicateLine'], '中文别名')
  assert.deepEqual(idsOf(rows, 'duplicate line'), ['editor.duplicateLine'], '英文别名')
  assert.deepEqual(idsOf(rows, 'DUPLICATE LINE'), ['editor.duplicateLine'], '英文别名大小写容忍')
  assert.deepEqual(idsOf(rows, 'find usages'), ['editor.gotoReferences'])
  assert.deepEqual(idsOf(rows, '保存'), ['editor.save'])
  assert.deepEqual(idsOf(rows, 'zzz-不存在的命令'), [])
})

test('按当前键组合搜索：Ctrl+D / ctrl + d / CTRL D / 键帽符号都能命中', () => {
  const rows = realRows('windows')
  for (const query of ['Ctrl+D', 'ctrl+d', 'CTRL + D', 'ctrl d', 'Ctrl + Shift + K']) {
    const ids = idsOf(rows, query)
    if (query === 'Ctrl + Shift + K') {
      assert.deepEqual(ids, [], '没有命令绑这个键时不许乱命中')
      continue
    }
    assert.deepEqual(ids, ['editor.duplicateLine'], `${query} 应该命中 Ctrl+D`)
  }
  // F12 只写物理键：命中所有绑 F12 的命令（Shift+F12 引用 / Ctrl+F12 文件结构）。
  assert.deepEqual(idsOf(rows, 'f12'), ['editor.gotoReferences', 'editor.fileStructure'])
  // 写全修饰键时精确收窄。
  assert.deepEqual(idsOf(rows, 'shift+f12'), ['editor.gotoReferences'])
  assert.deepEqual(idsOf(rows, 'ctrl+f12'), ['editor.fileStructure'])
  // macOS 键帽符号。
  const macRows = realRows('macos')
  assert.deepEqual(idsOf(macRows, '⌘D', 'macos'), ['editor.duplicateLine'])
  assert.deepEqual(idsOf(macRows, 'cmd+d', 'macos'), ['editor.duplicateLine'])
})

test('只写修饰键不算键组合查询（不会把整组都捞出来）', () => {
  assert.equal(settings.parseKeyQuery('shift'), undefined)
  assert.equal(settings.parseKeyQuery('  '), undefined)
  assert.notEqual(settings.parseKeyQuery('ctrl+shift+b'), undefined)
  assert.deepEqual(idsOf(realRows(), 'shift'), [], '单独 shift 只按文案匹配，不按键匹配')
})

test('normalizeSearchText：小写 + 去空白（含全角空格）', () => {
  assert.equal(settings.normalizeSearchText('  Ctrl + Shift + B '), 'ctrl+shift+b')
  assert.equal(settings.normalizeSearchText('复制\u3000行'), '复制行')
})

// ───────────────────────── ④ 三态可读 + SSR 契约 ─────────────────────────

test('空查询：列出全部命令并播报总数，不出现无匹配空态', () => {
  const rows = realRows()
  const html = htmlOf(viewProps({ rows }))
  assert.ok(html.includes(`共 ${String(rows.length)} 条命令`))
  assert.ok(!html.includes('data-dsh-keymap-no-match'))
  assert.ok(html.includes('aria-live="polite"'), '计数要有 aria-live 播报')
  assert.ok(html.includes('aria-atomic="true"'))
  // 分组标题：真实命令表当前有编辑 / 导航 / 工作台三组。
  assert.ok(html.includes('>编辑</h4>'))
  assert.ok(html.includes('>导航</h4>'))
  assert.ok(html.includes('>工作台</h4>'))
})

test('有查询时计数改成「匹配 N 条命令」', () => {
  const html = htmlOf(viewProps({ rows: realRows(), query: '复制行' }))
  assert.ok(html.includes('匹配 1 条命令'))
})

test('无匹配：给出可行动建议 + 清空按钮，不是只写「0 结果」', () => {
  const html = htmlOf(viewProps({ rows: realRows(), query: 'zzz-不存在的命令' }))
  assert.ok(html.includes('data-dsh-keymap-no-match="true"'))
  assert.ok(html.includes('没有匹配的命令'))
  assert.ok(html.includes('按动作名、中文 / 英文别名或键组合再试一次'))
  assert.ok(html.includes('清空搜索，显示全部命令'), '空态必须给一个可点的动作')
})

test('存储不可用：页面顶部有可读降级说明，列表仍渲染', () => {
  const html = htmlOf(viewProps({ rows: realRows(), storage: 'unavailable' }))
  assert.ok(html.includes('role="status"'))
  assert.ok(html.includes('读不到浏览器本地存储'))
  assert.ok(html.includes('data-command-id="editor.save"'), '降级时列表照常渲染')
  const ok = htmlOf(viewProps({ rows: realRows(), storage: 'available' }))
  assert.ok(!ok.includes('读不到浏览器本地存储'))
})

test('搜索框有可见 label（for/id 对应）、Esc 可清空的输入、清空按钮有无障碍名', () => {
  const html = htmlOf(viewProps({ rows: realRows(), query: 'Ctrl+D' }))
  const label = /<label[^>]*for="([^"]+)"[^>]*>搜索命令<\/label>/u.exec(html)
  assert.ok(label !== null, 'label 必须可见并和输入框关联（不能只靠 placeholder）')
  assert.ok(html.includes(`<input id="${label[1]}"`), 'label 的 for 必须指向输入框')
  assert.ok(html.includes('type="search"'))
  assert.ok(html.includes('aria-label="清空搜索"'), '清空按钮要有无障碍名')
})

test('列表行：命令 id 唯一、键帽用 kbd、整表只有一个 Tab 位（roving tabindex）', () => {
  const rows = realRows()
  const html = htmlOf(viewProps({ rows }))
  const ids = [...html.matchAll(/data-command-id="([^"]+)"/gu)].map((match) => match[1])
  assert.equal(ids.length, rows.length, '每条命令都渲染了一行')
  assert.equal(new Set(ids).size, ids.length, '命令 id 唯一（React key / 测试定位都靠它）')
  assert.ok(html.includes('<kbd class="dsh-files-keymap-key">Ctrl+D</kbd>'))
  assert.equal([...html.matchAll(/tabindex="0"/gu)].length, 1, '整张列表只占一个 Tab 位（上下键在行间移动）')
})

test('未绑定行显示「未绑定」而不是空白键帽', () => {
  const commands = [commandOf({ id: 'editor.unbound', defaultBinding: null })]
  const html = htmlOf(viewProps({ rows: rowsOf(commands) }))
  assert.ok(html.includes('dsh-files-keymap-key is-unbound'))
  assert.ok(html.includes('>未绑定</kbd>'))
})

test('只读边界：不传 actionSlot 时页面没有按钮（04 / 05 的挂载点才放按钮）', () => {
  const html = htmlOf(viewProps({ rows: realRows() }))
  assert.ok(!html.includes('<button'), '只读页不该出现录制 / 恢复 / 保存按钮')
  const withSlot = htmlOf(
    viewProps({
      rows: realRows(),
      actionSlot: () => createElement('button', { type: 'button' }, '录制（04 挂载点）'),
    }),
  )
  assert.ok(withSlot.includes('录制（04 挂载点）'), 'actionSlot 挂载点可用（本票不接）')
})

test('容器：从注入的注册表读行与平台，平台服务只做只读校验', () => {
  const registry = keymap.createKeymapRegistry({
    platform: 'macos',
    commands: keymap.EDITOR_COMMANDS,
    template: keymap.IDEA_TEMPLATE,
    patch: EMPTY_PATCH,
  })
  const html = renderToStaticMarkup(
    createElement(settings.KeymapSettingsSection, {
      registry,
      storage: 'available',
      shortcuts: { describeBinding: () => ({ issue: null, conflicts: [] }) },
    }),
  )
  assert.ok(html.includes('⌘D'), '容器的平台来自注册表（macOS 键帽）')
  assert.ok(html.includes('data-command-id="editor.save"'))
})

// ───────────────────────── ⑤ 样式硬约束 ─────────────────────────

test('样式：继承外壳内容宽、宽屏单行表格布局 + 窄容器回落、平台焦点环、reduced-motion、无 outline:none、类名 dsh-files- 前缀', () => {
  assert.ok(KEYMAP_SETTINGS_CSS.includes('width: 100%'), '内容宽度应继承 IDE 配置外壳')
  assert.ok(!KEYMAP_SETTINGS_CSS.includes('max-width: 680px'), '不再自己封顶 680px')
  assert.ok(KEYMAP_SETTINGS_CSS.includes('font-size: 13px'))
  assert.ok(KEYMAP_SETTINGS_CSS.includes('--dsw-focus-ring-width'), '焦点环必须用平台令牌')
  assert.ok(KEYMAP_SETTINGS_CSS.includes(':focus-visible'))
  assert.doesNotMatch(KEYMAP_SETTINGS_CSS, /outline:\s*none/u, '不许移除焦点环')
  assert.ok(KEYMAP_SETTINGS_CSS.includes('prefers-reduced-motion'))
  assert.ok(KEYMAP_SETTINGS_CSS.includes('scroll-padding-block'), '滚动容器要留 scroll-padding（焦点不被 sticky 遮挡）')
  assert.ok(KEYMAP_SETTINGS_CSS.includes('scroll-margin'))
  assert.ok(KEYMAP_SETTINGS_CSS.includes('overflow-wrap: anywhere'), '窄宽度下中文换行而不是被截断')
  assert.ok(KEYMAP_SETTINGS_CSS.includes('flex-wrap: wrap'))
  // 类名全部本包前缀（跨包不撞：test/css-namespace.test.mjs 的约定）。
  for (const match of KEYMAP_SETTINGS_CSS.matchAll(/\.(dsh-[a-z0-9-]+)/gu)) {
    assert.ok(match[1].startsWith('dsh-files-keymap'), `${match[1]} 不是本页前缀`)
  }
  // 状态用平台状态令牌，不自造主题色。
  assert.ok(KEYMAP_SETTINGS_CSS.includes('--dsw-alias-state-warn-tertiary'))
  assert.ok(KEYMAP_SETTINGS_CSS.includes('--dsw-alias-state-error-primary'))
  assert.ok(KEYMAP_SETTINGS_CSS.includes('--dsw-alias-state-business-primary'))
  // 版式对齐「IDE 配置」：宽屏两列网格 + 容器查询回落；每行不再自己带底卡。
  assert.ok(KEYMAP_SETTINGS_CSS.includes('grid-template-columns'))
  assert.ok(KEYMAP_SETTINGS_CSS.includes('@container'))
  assert.ok(KEYMAP_SETTINGS_CSS.includes('container-type: inline-size'))
})

// ───────────────────────── ⑥ locale / 存储探测 ─────────────────────────

test('八套 locale 键集一致，且本页用到的新键都在', () => {
  const { en, ja, es, fr, de, ru, pt } = locale
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort(), 'en 与 zh 键集必须完全一致')
  for (const [language, dictionary] of Object.entries({ ja, es, fr, de, ru, pt })) {
    assert.deepEqual(Object.keys(dictionary).sort(), Object.keys(zh).sort(), `${language} 与 zh 键集必须完全一致`)
  }
  const pageKeys = Object.keys(zh).filter((key) => key.startsWith('keymap.') && !key.startsWith('keymap.editor.'))
  assert.ok(pageKeys.length >= 30, `设置页文案键太少了：${String(pageKeys.length)}`)
  for (const key of pageKeys) {
    for (const [language, dictionary] of Object.entries({ en, ja, es, fr, de, ru, pt })) {
      assert.equal(typeof dictionary[key], 'string', `${language} 缺 ${key}`)
    }
  }
  assert.equal(zh['keymap.tab'], '键盘映射')
  assert.equal(en['keymap.tab'], 'Keymap')
})

test('probeKeymapStorage：可读 → available；没有 localStorage / 读取抛错 → unavailable', () => {
  assert.equal(settings.probeKeymapStorage(), 'available')
  const original = globalThis.localStorage
  try {
    Object.defineProperty(globalThis, 'localStorage', { value: undefined, configurable: true, writable: true })
    assert.equal(settings.probeKeymapStorage(), 'unavailable', '没有 localStorage 时降级')
    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        getItem() {
          throw new Error('SecurityError')
        },
        setItem() {},
        removeItem() {},
      },
      configurable: true,
      writable: true,
    })
    assert.equal(settings.probeKeymapStorage(), 'unavailable', '隐私模式下连读都会抛')
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { value: original, configurable: true, writable: true })
  }
})
