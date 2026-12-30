// 票 04：录制、覆盖、屏蔽、恢复默认 —— 存储写入 / 吞键语义 / 录制过滤 / SSR 交互契约。
//
// 覆盖：
//   ① 覆盖保存后**即时生效**（同一注册表 model 下一键就命中新键、旧键不再命中），
//      并真的写进 localStorage；
//   ② 屏蔽（clear）后该组合仍被分派器吃掉（`blocked: true`），对 CodeMirror 自带键
//      （Ctrl+F 这类）同样成立；但处理器不执行；
//   ③ 单项恢复回到 IDEA 模板；全部恢复清空覆盖/屏蔽且**保留未知命令 id**；
//   ④ 存储写失败时改动仍在本会话生效并给出可读结果；
//   ⑤ 录制过滤：AltGraph / 输入法组合态 / 纯修饰键 / 非法物理键 / 长按重复；
//   ⑥ 冲突 / 浏览器保留只提示不阻止保存；
//   ⑦ 损坏 patch 的只读探测（corrupt）与页面可读降级；
//   ⑧ SSR：行内编辑器的按钮 / 录制面板 / aria-live / 错误提示 / 全部恢复按钮；
//   ⑨ 八套 locale 键集一致。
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
const keymap = await import('../../.scratch/client/client/keymap/index.js')
const locale = await import('../../.scratch/client/client/locale/index.js')

const { installLocale, zh } = locale

installLocale({
  bind: () => (key, params = {}) =>
    String(zh[key] ?? key).replace(/\{(\w+)\}/gu, (match, name) =>
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
    ),
})

/** 空 patch。 */
const EMPTY_PATCH = { schemaVersion: 1, template: keymap.IDEA_TEMPLATE_ID, bindings: {} }

/**
 * 假存储面（记录写入；可注入初始内容）。
 *
 * @param initial - 初始 `{ 键: 值 }`。
 * @returns 存储面 + 内部 Map。
 */
function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, String(value))
    },
    removeItem: (key) => {
      map.delete(key)
    },
  }
}

/**
 * 造一个测试注册表（真实命令表 + 假存储）。
 *
 * @param options - 存储 / 命令表 / 平台 / patch。
 * @returns 注册表。
 */
function registryOf(options = {}) {
  return keymap.createKeymapRegistry({
    platform: options.platform ?? 'windows',
    commands: options.commands ?? keymap.EDITOR_COMMANDS,
    template: options.template ?? keymap.IDEA_TEMPLATE,
    patch: options.patch ?? EMPTY_PATCH,
    storage: options.storage ?? fakeStorage(),
  })
}

/** 一个 Ctrl+手势。 */
function gestureOf(code, extra = {}) {
  return { code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...extra }
}

/** 读存储里的 patch JSON。 */
function storedPatch(storage) {
  const raw = storage.map.get(keymap.KEYMAP_STORAGE_KEY)
  assert.ok(raw !== undefined, '应该已经写进 localStorage')
  return JSON.parse(raw)
}

// ───────────────────────── ① 覆盖：即时生效 + 持久化 ─────────────────────────

test('覆盖保存后同一注册表立刻生效：新键命中、旧键不再命中，并写进 localStorage', () => {
  const storage = fakeStorage()
  const registry = registryOf({ storage })
  assert.equal(
    keymap.dispatchGesture(registry.model(), gestureOf('KeyK', { ctrlKey: true })),
    undefined,
    '改键前 Ctrl+K 不该命中任何命令',
  )
  const result = settings.applyKeymapBinding(registry, 'editor.duplicateLine', { code: 'KeyK', modifiers: ['primary', 'shift'] }, storage)
  assert.equal(result.saved, true, 'localStorage 可写时应该持久化成功')
  // 不刷新、不重建：下一次按键读的就是新 model。
  const hit = keymap.dispatchGesture(registry.model(), gestureOf('KeyK', { ctrlKey: true, shiftKey: true }))
  assert.equal(hit?.command.id, 'editor.duplicateLine')
  assert.equal(keymap.dispatchGesture(registry.model(), gestureOf('KeyD', { ctrlKey: true })), undefined, '旧键已解绑')
  assert.equal(
    registry.rows().find((row) => row.command.id === 'editor.duplicateLine')?.source,
    'override',
  )
  // 存储里保留平台中立的声明形式（primary），解析时才按平台展开成 control。
  assert.deepEqual(storedPatch(storage).bindings['editor.duplicateLine'], {
    code: 'KeyK',
    modifiers: ['primary', 'shift'],
  })
})

// ───────────────────────── ② 屏蔽：吞键但不执行 ─────────────────────────

test('屏蔽后该组合被分派器吃掉（blocked = true），处理器不执行', () => {
  const storage = fakeStorage()
  const registry = registryOf({ storage })
  let ran = 0
  // 用一条"执行了就计数"的命令验证"吞键但不执行"。
  const commands = [
    {
      id: 'editor.duplicateLine',
      group: 'editing',
      owner: 'editor',
      labelKey: 'keymap.editor.duplicateLine',
      aliases: [],
      defaultBinding: { code: 'KeyD', modifiers: ['primary'] },
      run: () => {
        ran += 1
        return true
      },
    },
  ]
  const ownRegistry = registryOf({ storage, commands, template: { 'editor.duplicateLine': { code: 'KeyD', modifiers: ['primary'] } }})
  settings.applyKeymapBinding(ownRegistry, 'editor.duplicateLine', null, storage)
  const row = ownRegistry.rows()[0]
  assert.equal(row.source, 'blocked')
  assert.deepEqual(row.binding, { code: 'KeyD', modifiers: ['control'] }, '屏蔽仍保留默认键，用来吞掉它')
  const hit = keymap.dispatchGesture(ownRegistry.model(), gestureOf('KeyD', { ctrlKey: true }))
  assert.equal(hit?.blocked, true, '屏蔽行必须命中并被标记为吞键')
  assert.equal(ran, 0, '处理器不能执行')
  // 覆盖/屏蔽都写进了存储（null = 屏蔽）。
  assert.equal(storedPatch(storage).bindings['editor.duplicateLine'], null)
  // 未被屏蔽的普通注册表照常执行。
  void registry
})

test('屏蔽 CodeMirror 自带键（Ctrl+F）同样吞掉：分派器先于内置绑定命中 blocked', () => {
  const commands = [
    {
      id: 'editor.findInFile',
      group: 'search',
      owner: 'editor',
      labelKey: 'keymap.editor.gotoSymbol',
      aliases: [],
      defaultBinding: { code: 'KeyF', modifiers: ['primary'] },
      run: () => true,
    },
  ]
  const registry = registryOf({
    commands,
    template: { 'editor.findInFile': { code: 'KeyF', modifiers: ['primary'] } },
  })
  settings.applyKeymapBinding(registry, 'editor.findInFile', null)
  const hit = keymap.dispatchGesture(registry.model(), gestureOf('KeyF', { ctrlKey: true }))
  assert.equal(hit?.blocked, true, 'Ctrl+F 命中屏蔽行 → 分派器返回 true，事件不会落回 CodeMirror 内置搜索')
})

// ───────────────────────── ③ 单项 / 全部恢复 ─────────────────────────

test('单项恢复：删掉该行 patch，回到 IDEA 模板默认键', () => {
  const storage = fakeStorage()
  const registry = registryOf({ storage })
  settings.applyKeymapBinding(registry, 'editor.duplicateLine', { code: 'KeyK', modifiers: ['primary'] }, storage)
  assert.equal(registry.rows().find((row) => row.command.id === 'editor.duplicateLine').source, 'override')

  const result = settings.applyKeymapBinding(registry, 'editor.duplicateLine', undefined, storage)
  assert.equal(result.saved, true)
  const row = registry.rows().find((item) => item.command.id === 'editor.duplicateLine')
  assert.equal(row.source, 'default')
  assert.deepEqual(row.binding, { code: 'KeyD', modifiers: ['control'] })
  assert.equal(storedPatch(storage).bindings['editor.duplicateLine'], undefined, '存储里这条 patch 应该被删掉')
  assert.equal(keymap.dispatchGesture(registry.model(), gestureOf('KeyD', { ctrlKey: true }))?.command.id, 'editor.duplicateLine')
})

test('全部恢复：清空已知命令的覆盖/屏蔽，未知命令 id 原样保留', () => {
  const storage = fakeStorage()
  const patch = {
    schemaVersion: 1,
    template: keymap.IDEA_TEMPLATE_ID,
    bindings: {
      // 未知 id：旧版本遗留 / 临时卸过插件，不能丢。
      'editor.removedCommand': { code: 'KeyJ', modifiers: ['primary', 'alt'] },
    },
  }
  const registry = registryOf({ storage, patch })
  settings.applyKeymapBinding(registry, 'editor.duplicateLine', { code: 'KeyK', modifiers: ['primary'] }, storage)
  settings.applyKeymapBinding(registry, 'editor.deleteLine', null, storage)
  assert.equal(settings.countKeymapOverrides(registry.patch(), registry.model().commands), 2, '两条已知命令被改过')

  const result = settings.resetAllKeymapBindings(registry, storage)
  assert.equal(result.saved, true)
  assert.equal(settings.countKeymapOverrides(registry.patch(), registry.model().commands), 0)
  assert.deepEqual(
    storedPatch(storage).bindings,
    { 'editor.removedCommand': { code: 'KeyJ', modifiers: ['primary', 'alt'] } },
    '未知 id 要保留（原样写回），已知命令全部清掉',
  )
  assert.equal(registry.rows().find((row) => row.command.id === 'editor.duplicateLine').source, 'default')
})

test('没有自定义时「全部恢复」不写空 patch，而是直接删掉存储键', () => {
  const storage = fakeStorage()
  const registry = registryOf({ storage })
  settings.applyKeymapBinding(registry, 'editor.duplicateLine', { code: 'KeyK', modifiers: ['primary'] }, storage)
  settings.resetAllKeymapBindings(registry, storage)
  assert.equal(storage.map.has(keymap.KEYMAP_STORAGE_KEY), false, '没有 patch 时不该留一份空 JSON')
})

// ───────────────────────── ④ 存储写失败：仍在本会话生效 ─────────────────────────

test('localStorage 写失败：改动仍在本次会话生效，但 saved = false 交给页面提示', () => {
  const storage = fakeStorage()
  storage.setItem = () => {
    throw new Error('QuotaExceededError')
  }
  const registry = registryOf({ storage })
  const result = settings.applyKeymapBinding(registry, 'editor.duplicateLine', { code: 'KeyK', modifiers: ['primary'] }, storage)
  assert.equal(result.saved, false)
  assert.equal(
    keymap.dispatchGesture(registry.model(), gestureOf('KeyK', { ctrlKey: true }))?.command.id,
    'editor.duplicateLine',
    '写盘失败也要让这次改动在当前会话生效（注册表已装新 patch）',
  )
  assert.equal(registry.rows().find((row) => row.command.id === 'editor.duplicateLine').source, 'override')
})

// ───────────────────────── ⑤ 录制过滤 ─────────────────────────

test('录制：正常组合录成候选键位（按平台出键帽）', () => {
  const win = settings.captureKeyboardEvent({ code: 'KeyK', ctrlKey: true, shiftKey: true }, 'windows')
  assert.equal(win.kind, 'binding')
  assert.deepEqual(win.binding, { code: 'KeyK', modifiers: ['control', 'shift'] })
  assert.equal(win.keycap, 'Ctrl+Shift+K')

  const mac = settings.captureKeyboardEvent({ code: 'KeyK', ctrlKey: false, metaKey: true, shiftKey: true }, 'macos')
  assert.equal(mac.kind, 'binding')
  assert.deepEqual(mac.binding, { code: 'KeyK', modifiers: ['shift', 'meta'] })
  assert.equal(mac.keycap, '⌘⇧K')

  const arrows = settings.captureKeyboardEvent({ code: 'ArrowLeft', altKey: true }, 'windows')
  assert.equal(arrows.kind, 'binding')
  assert.equal(arrows.keycap, 'Alt+←', '方向键也要有可读键帽')
})

test('录制拒绝：AltGraph / 输入法组合态 / 纯修饰键 / 非法物理键各有可读原因；长按重复静默忽略', () => {
  const altGraph = settings.captureKeyboardEvent(
    { code: 'KeyB', ctrlKey: true, altKey: true, getModifierState: (name) => name === 'AltGraph' },
    'windows',
  )
  assert.equal(altGraph.kind, 'rejected')
  assert.equal(altGraph.reason, 'alt-graph')

  const ime = settings.captureKeyboardEvent({ code: 'KeyB', ctrlKey: true, isComposing: true }, 'windows')
  assert.equal(ime.kind, 'rejected')
  assert.equal(ime.reason, 'ime')

  for (const code of ['ShiftLeft', 'ControlRight', 'AltLeft', 'MetaLeft']) {
    const modifier = settings.captureKeyboardEvent({ code, shiftKey: code.startsWith('Shift') }, 'windows')
    assert.equal(modifier.kind, 'rejected', `${code} 是纯修饰键`)
    assert.equal(modifier.reason, 'modifier-only')
  }

  const invalid = settings.captureKeyboardEvent({ code: 'IntlRo', ctrlKey: true }, 'windows')
  assert.equal(invalid.kind, 'rejected')
  assert.equal(invalid.reason, 'invalid-key')

  const repeat = settings.captureKeyboardEvent({ code: 'KeyK', ctrlKey: true, repeat: true }, 'windows')
  assert.equal(repeat.kind, 'ignore', '长按重复不重复录入')
})

// ───────────────────────── ⑥ 冲突只提示不阻止 ─────────────────────────

test('候选校验：冲突 / 保留只产生提示状态，不阻止保存；平台缺席或抛错按正常处理', () => {
  const conflict = settings.candidateStatus(
    () => ({ issue: null, conflicts: ['devtools-files.quickOpen'] }),
    { code: 'KeyW', modifiers: ['primary'] },
  )
  assert.equal(conflict.status, 'conflict')
  assert.deepEqual(conflict.conflicts, ['devtools-files.quickOpen'])

  const reserved = settings.candidateStatus(() => ({ issue: 'reserved', conflicts: [] }), {
    code: 'KeyW',
    modifiers: ['primary'],
  })
  assert.equal(reserved.status, 'reserved')
  assert.equal(reserved.issue, 'reserved')

  assert.equal(settings.candidateStatus(undefined, { code: 'KeyW', modifiers: ['primary'] }).status, 'normal')
  const throwing = settings.describeWithShortcuts({
    describeBinding() {
      throw new Error('unsupported')
    },
  })
  assert.equal(settings.candidateStatus(throwing, { code: 'KeyW', modifiers: ['primary'] }).status, 'normal')
})

// ───────────────────────── ⑦ 损坏 patch 的只读探测 ─────────────────────────

test('存储探测：合法 patch → available；坏 JSON / 结构不对 → corrupt；读取抛错 → unavailable', () => {
  const original = globalThis.localStorage
  try {
    const valid = fakeStorage({
      [keymap.KEYMAP_STORAGE_KEY]: JSON.stringify({ schemaVersion: 1, template: 'idea', bindings: {} }),
    })
    Object.defineProperty(globalThis, 'localStorage', { value: valid, configurable: true, writable: true })
    assert.equal(settings.probeKeymapStorage(), 'available')

    for (const raw of ['not json', '{"schemaVersion":2}', '[]', '{"schemaVersion":1,"template":"","bindings":{}}']) {
      const corrupt = fakeStorage({ [keymap.KEYMAP_STORAGE_KEY]: raw })
      Object.defineProperty(globalThis, 'localStorage', { value: corrupt, configurable: true, writable: true })
      assert.equal(settings.probeKeymapStorage(), 'corrupt', `${raw} 应该判成损坏`)
    }

    const throwing = {
      getItem() {
        throw new Error('SecurityError')
      },
    }
    Object.defineProperty(globalThis, 'localStorage', { value: throwing, configurable: true, writable: true })
    assert.equal(settings.probeKeymapStorage(), 'unavailable')
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { value: original, configurable: true, writable: true })
  }
})

test('损坏的 patch 不影响注册表：按默认键解析，页面给出可读降级说明', () => {
  const storage = fakeStorage({ [keymap.KEYMAP_STORAGE_KEY]: '写坏了{' })
  const registry = registryOf({ storage })
  assert.deepEqual(registry.patch().bindings, {}, '读取链路容错：坏数据当没有 patch')
  assert.equal(registry.rows().find((row) => row.command.id === 'editor.duplicateLine').source, 'default')
  const html = renderToStaticMarkup(
    createElement(settings.KeymapSettingsView, {
      rows: registry.rows(),
      platform: registry.platform,
      storage: 'corrupt',
      query: '',
    }),
  )
  assert.ok(html.includes('本地存储里的键位数据读不出来'), '损坏要有可读说明，不能白屏')
  assert.ok(html.includes('editor.duplicateLine'), '列表照常渲染')
})

// ───────────────────────── ⑧ SSR：行内编辑器 / 全部恢复 ─────────────────────────

/** 一行编辑器的默认 props。 */
function editorProps(overrides = {}) {
  return {
    source: 'default',
    platform: 'windows',
    phase: 'idle',
    preview: undefined,
    rejection: undefined,
    status: { status: 'normal', conflicts: [], issue: null },
    error: undefined,
    onStart() {},
    onSave() {},
    onCancel() {},
    onClear() {},
    onReset() {},
    ...overrides,
  }
}

/**
 * SSR 渲染行内编辑器。
 *
 * @param props - 覆盖项。
 * @returns HTML。
 */
function editorHtml(props) {
  return renderToStaticMarkup(createElement(settings.KeymapRowEditorView, editorProps(props)))
}

test('行内按钮按来源显示：默认只有改键；覆盖有改键/清除/恢复；屏蔽只有改键/恢复', () => {
  const defaults = editorHtml({ source: 'default' })
  assert.ok(defaults.includes('data-dsh-keymap-action="edit"'))
  assert.ok(defaults.includes('data-dsh-keymap-action="clear"'), '默认行也可以「清除」= 屏蔽模板默认键')
  assert.ok(!defaults.includes('data-dsh-keymap-action="reset"'), '默认行没有可恢复的 patch')

  const override = editorHtml({ source: 'override' })
  assert.ok(override.includes('改键'))
  assert.ok(override.includes('清除（屏蔽）'))
  assert.ok(override.includes('恢复默认'))

  const blocked = editorHtml({ source: 'blocked' })
  assert.ok(blocked.includes('data-dsh-keymap-action="edit"'))
  assert.ok(!blocked.includes('data-dsh-keymap-action="clear"'), '已经屏蔽的行不该再显示清除')
  assert.ok(blocked.includes('data-dsh-keymap-action="reset"'))
})

test('录制面板：等待/当前捕获/冲突提示/拒绝原因都进 aria-live 状态行，保存按钮按预览启停', () => {
  const waiting = editorHtml({ phase: 'recording' })
  assert.ok(waiting.includes('role="status"'))
  assert.ok(waiting.includes('等待按键…'))
  assert.ok(waiting.includes('按下新的组合键'))
  assert.ok(waiting.includes('Esc 取消；Tab 切换到保存 / 取消按钮。'))
  assert.match(waiting, /<button[^>]*data-dsh-keymap-action="save"[^>]*disabled/u, '没有预览时保存按钮禁用')

  const captured = editorHtml({
    phase: 'recording',
    preview: { code: 'KeyK', modifiers: ['control', 'shift'] },
  })
  assert.ok(captured.includes('当前捕获：Ctrl+Shift+K'))
  assert.ok(captured.includes('data-dsh-keymap-action="save"'))
  assert.ok(!/<button[^>]*data-dsh-keymap-action="save"[^>]*disabled/u.test(captured))

  const conflict = editorHtml({
    phase: 'recording',
    preview: { code: 'KeyW', modifiers: ['control'] },
    status: { status: 'conflict', conflicts: ['devtools-files.quickOpen'], issue: null },
  })
  assert.ok(conflict.includes('这个组合和平台命令冲突：devtools-files.quickOpen（仍可保存）'))

  const reserved = editorHtml({
    phase: 'recording',
    preview: { code: 'KeyW', modifiers: ['control'] },
    status: { status: 'reserved', conflicts: [], issue: 'reserved' },
  })
  assert.ok(reserved.includes('浏览器 / 系统保留键'))

  const rejected = editorHtml({ phase: 'recording', rejection: 'alt-graph' })
  assert.ok(rejected.includes('AltGraph 是输入法组合键'))

  const errored = editorHtml({ phase: 'recording', error: '保存失败：本地存储不可用' })
  assert.ok(errored.includes('role="alert"'))
})

test('页面底部「全部恢复默认」：按计数显示、0 时禁用、失败提示靠近按钮', () => {
  const rows = registryOf().rows()
  const html = renderToStaticMarkup(
    createElement(settings.KeymapSettingsView, {
      rows,
      platform: 'windows',
      storage: 'available',
      query: '',
      overridesCount: 2,
      onResetAll() {},
    }),
  )
  assert.ok(html.includes('全部恢复默认（2 项）'))
  assert.ok(!/<button[^>]*class="dsh-files-keymap-reset-btn"[^>]*disabled/u.test(html))

  const none = renderToStaticMarkup(
    createElement(settings.KeymapSettingsView, {
      rows,
      platform: 'windows',
      storage: 'available',
      query: '',
      overridesCount: 0,
      onResetAll() {},
      resetAllError: '恢复失败：本地存储不可用。',
    }),
  )
  assert.match(none, /<button[^>]*class="dsh-files-keymap-reset-btn"[^>]*disabled/u)
  assert.ok(none.includes('恢复失败：本地存储不可用。'))
})

test('容器：编辑器行有行内操作，平台命令行的改键留给 05（本票不挂）', () => {
  const commands = [
    keymap.EDITOR_COMMANDS.find((command) => command.id === 'editor.duplicateLine'),
    {
      id: 'devtools-files.quickOpen',
      group: 'search',
      owner: 'platform',
      labelKey: 'search.tab.files',
      aliases: [],
      defaultBinding: null,
    },
  ]
  const registry = registryOf({
    commands,
    template: { 'editor.duplicateLine': { code: 'KeyD', modifiers: ['primary'] } },
  })
  const html = renderToStaticMarkup(
    createElement(settings.KeymapSettingsSection, { registry, storage: 'available' }),
  )
  assert.equal(
    [...html.matchAll(/data-dsh-keymap-action="edit"/gu)].length,
    1,
    '只有编辑器命令那行有改键按钮；平台行由 05 负责',
  )
  assert.ok(html.includes('data-command-id="devtools-files.quickOpen"'))
})

// ───────────────────────── ⑨ locale ─────────────────────────

test('八套 locale 键集一致，04 新增的编辑/录制文案都在', () => {
  const { en, ja, es, fr, de, ru, pt } = locale
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  for (const [language, dictionary] of Object.entries({ ja, es, fr, de, ru, pt })) {
    assert.deepEqual(Object.keys(dictionary).sort(), Object.keys(zh).sort(), `${language} 键集不一致`)
  }
  const actionKeys = Object.keys(zh).filter(
    (key) => key.startsWith('keymap.action.') || key.startsWith('keymap.record.') || key.startsWith('keymap.save.') || key.startsWith('keymap.resetAll.'),
  )
  assert.ok(actionKeys.length >= 20, `04 的文案键太少了：${String(actionKeys.length)}`)
  assert.equal(zh['keymap.action.clear'], '清除（屏蔽）')
  assert.equal(en['keymap.action.clear'], 'Clear (block)')
})
