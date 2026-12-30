// 票 01：键位注册表 + IDEA 模板 —— 纯逻辑、分派器装配、patch 三态与存储容错。
//
// 为什么这里几乎不碰真实编辑器：仓库测试零依赖（`node --test`，没有 jsdom /
// happy-dom），`EditorView` 需要真实 DOM 与布局。所以注册表把行为拆成纯函数
// （EditorState 进 / 变更集与命中结果出），测试直接断言这些纯函数；扩展装配
// 走 `keymap` facet（CodeMirror 的扩展规范化可以脱离视图跑）。
//
// 覆盖：
//   ① 命令表完整性 + IDEA 模板唯一来源 + 默认键不重叠；
//   ② `resolveRows` 三态（默认 / 覆盖 / 屏蔽）与未绑定；
//   ③ `dispatchGesture` 物理键 + 修饰键匹配（含 `key` 是特殊字符、AltGraph、IME）；
//   ④ 分派器装配：只有一个动态分派器且最靠前、未命中不 preventDefault、
//      CodeEditor 里排在所有命名 keymap 之前；
//   ⑤ Ctrl+D / Ctrl+Y 的行为（复制行/选区、删行、只读、最后一行无换行）；
//   ⑥ patch 编解码与 localStorage 容错；未知 id / 非法值；改 patch 即时生效；
//   ⑦ 键帽格式化；八套 locale 键集一致；redo 的 Ctrl+Shift+Z 不被吃掉。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { defaultKeymap, historyKeymap } from '@codemirror/commands'
import { searchKeymap } from '@codemirror/search'
import { EditorState, Prec } from '@codemirror/state'
import { keymap, runScopeHandlers } from '@codemirror/view'
import { installDom } from './dom.mjs'

/*
 * CodeMirror 在**模块加载那一刻**就把平台定死了（它的 `browser` 检测读当时的
 * `navigator.platform`）。静态 import 先于模块体执行，所以这里要在 `installDom()`
 * 把 `navigator` 换成无平台信息的桩**之前**抄一份宿主平台 —— 下面那条用
 * `runScopeHandlers` 跑真实级联的测试必须和 CodeMirror 心里的平台一致，否则会拿
 * Ctrl 去撞一个绑在 ⌘ 上的键（反向也一样）。
 */
const HOST_PLATFORM = (() => {
  const platform = globalThis.navigator?.platform ?? ''
  if (/Mac/i.test(platform)) return 'macos'
  if (/Win/i.test(platform)) return 'windows'
  return 'linux'
})()

installDom()

const {
  EDITOR_COMMANDS,
  EDITING_COMMANDS,
  EMPTY_KEYMAP_PATCH,
  IDEA_TEMPLATE,
  IDEA_TEMPLATE_ID,
  KEYMAP_STORAGE_KEY,
  bindingFromGesture,
  clearKeymapPatch,
  createKeymapRegistry,
  decodeKeymapPatch,
  deleteLines,
  describeCandidate,
  dispatchGesture,
  duplicateSelectionOrLine,
  editorKeymapExtension,
  formatKeybinding,
  gestureFromEvent,
  loadKeymapPatch,
  resolveBinding,
  resolveRows,
  sameResolvedBinding,
  saveKeymapPatch,
  storedBindingOf,
  withKeymapBinding,
} = await import('../../.scratch/client/client/keymap/index.js')
const { zh, en, ja, es, fr, de, ru, pt } = await import('../../.scratch/client/client/locale/index.js')

/** 一个 Linux/Windows 模型的空 patch。 */
const EMPTY_PATCH = { schemaVersion: 1, template: IDEA_TEMPLATE_ID, bindings: {} }

/**
 * 造一个模型。
 *
 * @param overrides - 覆盖字段。
 * @returns 模型。
 */
function modelOf(overrides = {}) {
  return {
    commands: EDITOR_COMMANDS,
    template: IDEA_TEMPLATE,
    patch: EMPTY_PATCH,
    platform: 'linux',
    ...overrides,
  }
}

/**
 * 造一次按键手势。
 *
 * @param code - 物理键。
 * @param modifiers - 修饰键名数组（ctrl / alt / shift / meta）。
 * @returns 手势。
 */
function gestureOf(code, modifiers = []) {
  return {
    code,
    ctrlKey: modifiers.includes('ctrl'),
    altKey: modifiers.includes('alt'),
    shiftKey: modifiers.includes('shift'),
    metaKey: modifiers.includes('meta'),
  }
}

/**
 * 造一个「够分派器用」的假视图：处理器只读 state、调 dispatch。
 *
 * @param state - 初始状态。
 * @returns 假视图（含 collects 的事务数组）。
 */
function fakeView(state) {
  const transactions = []
  const view = {
    state,
    transactions,
    dispatch(transaction) {
      transactions.push(transaction)
      view.state = transaction.state
    },
  }
  return view
}

/**
 * 把一次纯函数结果应用到状态上（测试用）。
 *
 * @param state - 初始状态。
 * @param change - `{changes, selection}`。
 * @returns 新状态。
 */
function applied(state, change) {
  return state.update({ changes: change.changes, selection: change.selection }).state
}

/**
 * 造一个内存存储面（不依赖 fake DOM，便于断言抛错路径）。
 *
 * @param initial - 初始键值。
 * @returns 存储面。
 */
function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, String(value))
    },
    removeItem: (key) => {
      data.delete(key)
    },
  }
}

/** 归一后的键位 → 可比较的字符串（键集合唯一性断言用）。 */
function bindingKeyOf(binding) {
  return [...binding.modifiers, binding.code].join('+')
}

// ───────────────────── ① 命令表与模板 ─────────────────────

test('★ 命令表完整：id 唯一、分组合法、文案键存在于八套 locale、编辑器命令有处理器', () => {
  assert.ok(EDITOR_COMMANDS.length >= 2, '票 01 至少要跑通 Ctrl+D / Ctrl+Y 两条命令')
  const seen = new Set()
  const groups = new Set(['editing', 'navigation', 'search', 'run', 'workbench'])
  const dictionaries = { zh, en, ja, es, fr, de, ru, pt }
  for (const command of EDITOR_COMMANDS) {
    assert.ok(!seen.has(command.id), `命令 id 重复：${command.id}`)
    seen.add(command.id)
    assert.ok(groups.has(command.group), `${command.id} 的分组不合法：${command.group}`)
    assert.ok(command.aliases.length > 0, `${command.id} 没有搜索别名`)
    for (const alias of command.aliases) assert.ok(alias.length > 0)
    assert.equal(
      typeof command.labelKey,
      'string',
      `${command.id} 缺少文案键`,
    )
    for (const [language, dictionary] of Object.entries(dictionaries)) {
      assert.ok(
        Object.hasOwn(dictionary, command.labelKey),
        `${command.id} 的文案键 ${command.labelKey} 在 ${language} 字典里不存在`,
      )
    }
    if (command.owner === 'editor') assert.equal(typeof command.run, 'function', `${command.id} 是编辑器命令但没有处理器`)
  }
  // Ctrl+D / Ctrl+Y 的稳定 id 是下游票（设置页）的存储键，不能随文案改。
  assert.ok(seen.has('editor.duplicateLine'))
  assert.ok(seen.has('editor.deleteLine'))
})

test('★ IDEA 模板是唯一默认值来源：模板与命令行一一对应，没有凭空多出的 id', () => {
  const expected = EDITOR_COMMANDS.filter((command) => command.defaultBinding !== null)
  assert.equal(Object.keys(IDEA_TEMPLATE).length, expected.length)
  for (const command of expected) {
    assert.deepEqual(IDEA_TEMPLATE[command.id], command.defaultBinding, `${command.id} 的模板值和命令行不一致`)
  }
  const ids = new Set(EDITOR_COMMANDS.map((command) => command.id))
  for (const id of Object.keys(IDEA_TEMPLATE)) assert.ok(ids.has(id), `模板里有不存在的命令 id：${id}`)
  assert.equal(IDEA_TEMPLATE_ID, 'idea')
})

test('★ 默认键在 Windows/Linux 与 macOS 上都互不重叠（模板 = 一套，不分端）', () => {
  for (const platform of ['linux', 'macos']) {
    const keys = EDITOR_COMMANDS.flatMap((command) => {
      const binding = IDEA_TEMPLATE[command.id]
      if (binding === undefined) return []
      const resolved = resolveBinding(binding, platform)
      assert.ok(resolved !== undefined, `${command.id} 的默认键解析失败`)
      return [bindingKeyOf(resolved)]
    })
    assert.equal(new Set(keys).size, keys.length, `${platform} 上默认键重叠：${keys.join(', ')}`)
  }
  // 本票的两条命令就是 IDEA 原键（primary = Ctrl / ⌘）。
  assert.deepEqual(EDITING_COMMANDS[0].defaultBinding, { code: 'KeyD', modifiers: ['primary'] })
  assert.deepEqual(EDITING_COMMANDS[1].defaultBinding, { code: 'KeyY', modifiers: ['primary'] })
})

// ───────────────────── ② 三态解析 ─────────────────────

test('★ 没有 patch = 默认：Ctrl+D / Ctrl+Y 解析成 control+KeyD / control+KeyY（Windows/Linux）', () => {
  const rows = resolveRows(modelOf())
  const duplicate = rows.find((row) => row.command.id === 'editor.duplicateLine')
  const remove = rows.find((row) => row.command.id === 'editor.deleteLine')
  assert.equal(duplicate.source, 'default')
  assert.deepEqual(duplicate.binding, { code: 'KeyD', modifiers: ['control'] })
  assert.deepEqual(duplicate.defaultBinding, { code: 'KeyD', modifiers: ['control'] })
  assert.equal(remove.source, 'default')
  assert.deepEqual(remove.binding, { code: 'KeyY', modifiers: ['control'] })
})

test('★ macOS 上 primary 展开成 meta（⌘D / ⌘Y），模板本身不变', () => {
  const rows = resolveRows(modelOf({ platform: 'macos' }))
  const duplicate = rows.find((row) => row.command.id === 'editor.duplicateLine')
  assert.deepEqual(duplicate.binding, { code: 'KeyD', modifiers: ['meta'] })
  // 模板常量仍是平台中立的 primary —— 没有被按端分叉。
  assert.deepEqual(IDEA_TEMPLATE['editor.duplicateLine'], { code: 'KeyD', modifiers: ['primary'] })
})

test('★ 覆盖：用户改了 Ctrl+D 之后旧键不再命中、新键生效、来源是 override', () => {
  const patch = {
    schemaVersion: 1,
    template: IDEA_TEMPLATE_ID,
    bindings: { 'editor.duplicateLine': { code: 'KeyJ', modifiers: ['primary'] } },
  }
  const model = modelOf({ patch })
  const row = resolveRows(model).find((entry) => entry.command.id === 'editor.duplicateLine')
  assert.equal(row.source, 'override')
  assert.deepEqual(row.binding, { code: 'KeyJ', modifiers: ['control'] })
  assert.equal(dispatchGesture(model, gestureOf('KeyD', ['ctrl'])), undefined, '覆盖后旧键不该再命中')
  const match = dispatchGesture(model, gestureOf('KeyJ', ['ctrl']))
  assert.ok(match !== undefined)
  assert.equal(match.command.id, 'editor.duplicateLine')
  assert.equal(match.blocked, false)
})

test('★ 屏蔽：patch = null 时保留默认键用来吞键，但 blocked = true、不执行命令', () => {
  const patch = { schemaVersion: 1, template: IDEA_TEMPLATE_ID, bindings: { 'editor.duplicateLine': null } }
  const model = modelOf({ patch })
  const row = resolveRows(model).find((entry) => entry.command.id === 'editor.duplicateLine')
  assert.equal(row.source, 'blocked')
  // 屏蔽不是「没有键」：键还在，否则事件会落回 CodeMirror 的默认绑定。
  assert.deepEqual(row.binding, { code: 'KeyD', modifiers: ['control'] })
  assert.deepEqual(row.defaultBinding, { code: 'KeyD', modifiers: ['control'] })
  const match = dispatchGesture(model, gestureOf('KeyD', ['ctrl']))
  assert.ok(match !== undefined)
  assert.equal(match.blocked, true)

  // 注册表层面：命中屏蔽行 → 返回 true（吞键）且不产生任何事务。
  const view = fakeView(EditorState.create({ doc: 'one\n' }))
  const registry = createKeymapRegistry({ platform: 'linux', storage: memoryStorage(), patch })
  assert.equal(registry.handle(view, { code: 'KeyD', ctrlKey: true }), true)
  assert.equal(view.transactions.length, 0, '屏蔽行不该执行复制行命令')
  assert.equal(view.state.doc.toString(), 'one\n')
})

test('★ 未绑定：没有模板默认、没有 patch 的行是 unbound（不吞键）', () => {
  const command = {
    id: 'editor.custom',
    group: 'editing',
    owner: 'editor',
    labelKey: 'keymap.editor.deleteLine',
    aliases: ['custom'],
    defaultBinding: null,
    run: () => true,
  }
  const rows = resolveRows(modelOf({ commands: [command], template: {} }))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].source, 'unbound')
  assert.equal(rows[0].binding, null)
  assert.equal(dispatchGesture(modelOf({ commands: [command], template: {} }), gestureOf('KeyQ', ['ctrl'])), undefined)
})

// ───────────────────── ③ 物理键与修饰键匹配 ─────────────────────

test('★ 按 event.code 匹配，不看 event.key（mac Option / 非 US 布局产生特殊字符也能命中）', () => {
  const custom = {
    id: 'editor.altB',
    group: 'editing',
    owner: 'editor',
    labelKey: 'keymap.editor.deleteLine',
    aliases: ['alt b'],
    defaultBinding: { code: 'KeyB', modifiers: ['alt'] },
    run: () => true,
  }
  const model = modelOf({ commands: [custom], template: { 'editor.altB': custom.defaultBinding } })
  // macOS 上 Option+B 的 key 是特殊字符（∫）；只要 code 是 KeyB 就应该命中。
  const gesture = gestureFromEvent({ code: 'KeyB', altKey: true, key: '∫' })
  assert.ok(gesture !== undefined)
  assert.deepEqual(bindingFromGesture(gesture), { code: 'KeyB', modifiers: ['alt'] })
  const match = dispatchGesture(model, gesture)
  assert.ok(match !== undefined)
  assert.equal(match.command.id, 'editor.altB')
  // 同样的 key、不同的修饰键不该命中。
  assert.equal(dispatchGesture(model, gestureFromEvent({ code: 'KeyB', ctrlKey: true, key: '∫' })), undefined)
})

test('★ 修饰键必须精确匹配：多按 / 少按 Shift 都不命中', () => {
  const model = modelOf()
  assert.ok(dispatchGesture(model, gestureOf('KeyD', ['ctrl'])))
  assert.equal(dispatchGesture(model, gestureOf('KeyD', ['ctrl', 'shift'])), undefined)
  assert.equal(dispatchGesture(model, gestureOf('KeyD', ['ctrl', 'alt'])), undefined)
  assert.equal(dispatchGesture(model, gestureOf('KeyD')), undefined)
  // macOS 上 Cmd+D 命中、Ctrl+D 不命中（primary 展开成 meta）。
  const mac = modelOf({ platform: 'macos' })
  assert.ok(dispatchGesture(mac, gestureOf('KeyD', ['meta'])))
  assert.equal(dispatchGesture(mac, gestureOf('KeyD', ['ctrl'])), undefined)
})

test('★ 修饰键顺序归一：shift+control 与 control+shift 是同一组', () => {
  const resolved = resolveBinding({ code: 'KeyZ', modifiers: ['shift', 'control'] }, 'linux')
  assert.deepEqual(resolved, { code: 'KeyZ', modifiers: ['control', 'shift'] })
  assert.ok(sameResolvedBinding(resolved, { code: 'KeyZ', modifiers: ['control', 'shift'] }))
  assert.ok(!sameResolvedBinding(resolved, { code: 'KeyZ', modifiers: ['control'] }))
  assert.ok(!sameResolvedBinding(resolved, { code: 'KeyY', modifiers: ['control', 'shift'] }))
})

test('★ AltGraph 过滤：Windows 的 AltGr（Ctrl+Alt）是布局输入，不触发快捷键', () => {
  const custom = {
    id: 'editor.ctrlAltB',
    group: 'editing',
    owner: 'editor',
    labelKey: 'keymap.editor.deleteLine',
    aliases: ['ctrl alt b'],
    defaultBinding: { code: 'KeyB', modifiers: ['primary', 'alt'] },
    run: () => true,
  }
  const model = modelOf({ commands: [custom], template: { 'editor.ctrlAltB': custom.defaultBinding } })
  const altGraph = gestureFromEvent({
    code: 'KeyB',
    ctrlKey: true,
    altKey: true,
    getModifierState: (name) => name === 'AltGraph',
  })
  assert.equal(altGraph, undefined, 'AltGraph 必须被过滤')
  // 没有 AltGraph 标记时，同样的物理组合才命中。
  assert.ok(dispatchGesture(model, gestureFromEvent({ code: 'KeyB', ctrlKey: true, altKey: true })))
  // 注册表的分派器也遵守同一条规则：返回 false（放行）且不执行命令。
  const registry = createKeymapRegistry({ platform: 'linux', storage: memoryStorage(), commands: model.commands, template: model.template })
  const view = fakeView(EditorState.create({ doc: 'x\n' }))
  assert.equal(
    registry.handle(view, { code: 'KeyB', ctrlKey: true, altKey: true, getModifierState: (name) => name === 'AltGraph' }),
    false,
  )
  assert.equal(view.transactions.length, 0)
})

test('★ 输入法组合态过滤：isComposing 时一律放行', () => {
  const gesture = gestureFromEvent({ code: 'KeyD', ctrlKey: true, isComposing: true })
  assert.equal(gesture, undefined)
  const registry = createKeymapRegistry({ platform: 'linux', storage: memoryStorage() })
  const view = fakeView(EditorState.create({ doc: 'x\n' }))
  assert.equal(registry.handle(view, { code: 'KeyD', ctrlKey: true, isComposing: true }), false)
  assert.equal(view.transactions.length, 0)
})

test('★ 平台不支持的物理键（如 Home）不参与快捷键匹配', () => {
  assert.equal(gestureFromEvent({ code: 'Home' }), undefined)
  assert.equal(gestureFromEvent({ code: '', ctrlKey: true }), undefined)
  assert.equal(gestureFromEvent({ ctrlKey: true }), undefined)
})

// ───────────────────── ④ 分派器装配 ─────────────────────

test('★ 扩展里只有一个动态分派器（any），且排在所有命名绑定最前面', () => {
  const registry = createKeymapRegistry({ platform: 'linux', storage: memoryStorage() })
  // 模拟 CodeEditor 的装配顺序：分派器在前，命名 keymap 在后（与真实代码一致）。
  const state = EditorState.create({
    doc: 'x\n',
    extensions: [
      editorKeymapExtension(registry),
      keymap.of([{ key: 'Mod-d', run: () => true }]),
      keymap.of([...searchKeymap]),
      keymap.of([...historyKeymap]),
      keymap.of([...defaultKeymap]),
    ],
  })
  // `keymap.of(...)` 的 facet 值是嵌套数组；拍平后按注册顺序排列。
  const bindings = state.facet(keymap).flat()
  const dynamic = bindings.filter((binding) => typeof binding.any === 'function')
  assert.equal(dynamic.length, 1, `动态分派器必须只有一个，实际 ${String(dynamic.length)} 个`)
  assert.equal(bindings[0], dynamic[0], '动态分派器必须是第一个绑定（否则命名 keymap 会先吃掉 Ctrl+D）')
  // 不设 preventDefault：设了会把未命中的按键也吃掉，打字全废。
  assert.equal(dynamic[0].preventDefault, undefined)
})

test('★ 分派器行为：命中返回 true、未命中返回 false，且自己绝不 preventDefault', () => {
  const registry = createKeymapRegistry({ platform: 'linux', storage: memoryStorage() })
  const state = EditorState.create({ doc: 'one\ntwo\n', extensions: [editorKeymapExtension(registry)] })
  const binding = state.facet(keymap).flat()[0]
  const view = fakeView(state)

  /** 带 preventDefault 计数的假事件。 */
  const makeEvent = (overrides) => {
    const event = { preventDefault: () => {}, ...overrides }
    event.prevented = false
    event.preventDefault = () => {
      event.prevented = true
    }
    return event
  }

  const matched = makeEvent({ code: 'KeyD', ctrlKey: true })
  assert.equal(binding.any(view, matched), true, 'Ctrl+D 应该命中')
  assert.equal(matched.prevented, false, '分派器自己不能 preventDefault（交给 CodeMirror）')
  assert.equal(view.transactions.length, 1, '命中后应该执行了复制行')
  assert.equal(view.state.doc.toString(), 'one\none\ntwo\n')

  const unmatched = makeEvent({ code: 'KeyQ', ctrlKey: true })
  assert.equal(binding.any(view, unmatched), false, '未命中必须放行')
  assert.equal(unmatched.prevented, false)
  assert.equal(view.transactions.length, 1, '未命中不该产生事务')
})

test('★ 真实 keydown 顺序：分派器先吃掉 Ctrl+D / Ctrl+Y，Ctrl+Shift+Z 仍落到命名绑定', () => {
  /*
   * 这条用 CodeMirror 自己的 `runScopeHandlers` 跑一遍真实的级联顺序 —— 证明
   * `any` 确实是命名绑定的前置处理器，而不只是 facet 数组里排第一。
   *
   * 事件要按**当前设备平台**造（CodeMirror 自己也是按平台把 `Mod` 展开成
   * Ctrl / ⌘ 的），否则在 mac 上会拿 Ctrl 去撞一个绑在 ⌘ 上的键。
   */
  const platform = HOST_PLATFORM
  const primary = platform === 'macos' ? 'meta' : 'ctrl'
  const registry = createKeymapRegistry({ platform, storage: memoryStorage() })
  /** 命名绑定被调用的次数（模拟 CodeMirror 的 selectNextOccurrence / redo）。 */
  const named = { duplicate: 0, redo: 0 }
  const state = EditorState.create({
    doc: 'a\nb\n',
    extensions: [
      editorKeymapExtension(registry),
      keymap.of([
        {
          key: 'Mod-d',
          run: () => {
            named.duplicate += 1
            return true
          },
        },
        {
          key: 'Mod-y',
          run: () => {
            named.redo += 1
            return true
          },
        },
        {
          key: 'Mod-Shift-z',
          run: () => {
            named.redo += 1
            return true
          },
        },
      ]),
    ],
  })
  const view = fakeView(state)
  /** 造一个 CodeMirror 认得的键盘事件（key 给字符，让它自己的 keyName 逻辑照常跑）。 */
  const press = (code, key, keyCode, modifiers) => {
    const event = {
      code,
      key,
      keyCode,
      ctrlKey: modifiers.includes('ctrl'),
      altKey: modifiers.includes('alt'),
      shiftKey: modifiers.includes('shift'),
      metaKey: modifiers.includes('meta'),
    }
    return runScopeHandlers(view, event, 'editor')
  }

  // Ctrl+D（mac 上 ⌘D）：分派器命中并复制行；searchKeymap 的「选中下一个同词」没被调用。
  assert.equal(press('KeyD', 'd', 68, [primary]), true)
  assert.equal(view.state.doc.toString(), 'a\na\nb\n')
  assert.equal(named.duplicate, 0, 'Ctrl+D 仍被命名绑定抢走了')
  // Ctrl+Y（mac 上 ⌘Y）：分派器命中并删行；Windows 上原本的 redo 绑定没被调用。
  assert.equal(press('KeyY', 'y', 89, [primary]), true)
  assert.equal(view.state.doc.toString(), 'a\nb\n')
  assert.equal(named.redo, 0, 'Ctrl+Y 仍被命名绑定（redo）抢走了')
  // Ctrl+Shift+Z（mac 上 ⌘⇧Z）：分派器不认，原样落到命名绑定 —— redo 还能用。
  assert.equal(press('KeyZ', 'Z', 90, [primary, 'shift']), true)
  assert.equal(named.redo, 1, 'Ctrl+Shift+Z 必须还能触发 redo')
})

test('★ Shift+Enter：对齐 IDEA 在当前行下方新起一行，不搬移当前行内容，也不被补全占用', () => {
  const model = modelOf()
  const matched = dispatchGesture(model, gestureOf('Enter', ['shift']))
  assert.equal(matched?.command.id, 'editor.startNewLine')
  assert.equal(matched?.blocked, false)

  // 命令本体：光标即使停在行中间，也在当前行下方新起一行；当前行内容不动，新行保留缩进。
  const commandView = fakeView(EditorState.create({ doc: '  foo', selection: { anchor: 3 } }))
  assert.equal(matched.command.run(commandView), true)
  assert.equal(commandView.state.doc.toString(), '  foo\n  ')
  assert.equal(commandView.state.selection.main.head, 8, '光标在新行（缩进之后）')

  // 真正跑 CodeMirror 的级联：Prec.highest 的 Enter（模拟补全接受）只吃无修饰 Enter。
  const accepted = { enter: 0 }
  const registry = createKeymapRegistry({ platform: HOST_PLATFORM, storage: memoryStorage() })
  const state = EditorState.create({
    doc: 'ab',
    selection: { anchor: 1 },
    extensions: [
      editorKeymapExtension(registry),
      Prec.highest(
        keymap.of([
          {
            key: 'Enter',
            run: () => {
              accepted.enter += 1
              return true
            },
          },
        ]),
      ),
      keymap.of(defaultKeymap),
    ],
  })
  const view = fakeView(state)
  const pressEnter = (shift) =>
    runScopeHandlers(
      view,
      { code: 'Enter', key: 'Enter', keyCode: 13, ctrlKey: false, altKey: false, shiftKey: shift, metaKey: false },
      'editor',
    )

  assert.equal(pressEnter(true), true)
  assert.equal(view.state.doc.toString(), 'ab\n', 'Shift+Enter 必须把整行留在上面并在下方新起一行')
  assert.equal(view.state.selection.main.head, 3, '光标落到新行')
  assert.equal(accepted.enter, 0, '带 Shift 的 Enter 不能接受补全')

  assert.equal(pressEnter(false), true)
  assert.equal(accepted.enter, 1, '无修饰 Enter 仍由最高优先级的接受键位处理')
  assert.equal(view.state.doc.toString(), 'ab\n', '模拟的补全接受不修改文档')
})

test('★ CodeEditor.tsx 真的装上了分派器，且位于所有命名 keymap 之前', () => {
  const source = readFileSync(new URL('../../src/client/editor/CodeEditor.tsx', import.meta.url), 'utf8')
  const dispatcher = source.indexOf('editorKeymapExtension()')
  assert.ok(dispatcher >= 0, 'CodeEditor 没装 editorKeymapExtension()')
  // 用调用点（带括号）而不是 import 行来比较顺序：CodeMirror 自带的命名绑定
  // （searchKeymap / historyKeymap / defaultKeymap）必须排在分派器后面。
  const later = 'keymap.of(['
  const position = source.indexOf(later)
  assert.ok(position >= 0, `找不到 ${later}（装配结构变了，请同步更新这条回归）`)
  assert.ok(dispatcher < position, '分派器必须排在 CodeMirror 命名 keymap 之前，否则命名绑定会先吃掉按键')
  // 票 02 迁移后，编辑器里不该再有各模块自己的 keymap 装配（只留一个分派器）。
  for (const removed of ['quickOpenSymbolsKeymap()', 'javaLocateExtensions(', 'moveExtensions()', 'navigationHistoryFor(']) {
    assert.ok(!source.includes(removed), `CodeEditor 里还残留旧 keymap 装配：${removed}`)
  }
})

// ───────────────────── ⑤ Ctrl+D / Ctrl+Y 的行为 ─────────────────────

test('★ Ctrl+D 复制当前行：光标落到副本的同一列，连按可得到连续副本', () => {
  const state = EditorState.create({ doc: 'a\nb\n', selection: { anchor: 1 } })
  const next = applied(state, duplicateSelectionOrLine(state))
  assert.equal(next.doc.toString(), 'a\na\nb\n')
  assert.equal(next.selection.main.head, 3, '光标应落在副本第 1 行第 1 列')
  // 再按一次：光标所在行（副本）再复制一份，结果仍是连续副本。
  const again = applied(next, duplicateSelectionOrLine(next))
  assert.equal(again.doc.toString(), 'a\na\na\nb\n')
  assert.equal(again.selection.main.head, 5)
})

test('★ Ctrl+D 有选区时复制选区（不是复制整行）', () => {
  const state = EditorState.create({ doc: 'hello', selection: { anchor: 1, head: 3 } })
  const next = applied(state, duplicateSelectionOrLine(state))
  assert.equal(next.doc.toString(), 'helello')
  assert.equal(next.selection.main.head, 5, '光标应落在副本末尾')
})

test('★ Ctrl+D 多行选区整段复制', () => {
  const state = EditorState.create({ doc: 'a\nb\nc', selection: { anchor: 0, head: 3 } })
  const next = applied(state, duplicateSelectionOrLine(state))
  assert.equal(next.doc.toString(), 'a\nba\nb\nc')
})

test('★ Ctrl+D 最后一行没有行尾时也能复制（不粘行）', () => {
  const state = EditorState.create({ doc: 'a\nb', selection: { anchor: 2 } })
  const next = applied(state, duplicateSelectionOrLine(state))
  assert.equal(next.doc.toString(), 'a\nb\nb')
  assert.equal(next.selection.main.head, 4)
})

test('★ Ctrl+Y 删除当前行（连同行尾），光标落到接替行行首', () => {
  const state = EditorState.create({ doc: 'a\nb\nc', selection: { anchor: 2 } })
  const next = applied(state, deleteLines(state))
  assert.equal(next.doc.toString(), 'a\nc')
  assert.equal(next.selection.main.head, 2, '光标应落到接替行行首')
})

test('★ Ctrl+Y 删除最后一行时吞掉前一个换行', () => {
  const state = EditorState.create({ doc: 'a\nb\nc', selection: { anchor: 4 } })
  const next = applied(state, deleteLines(state))
  assert.equal(next.doc.toString(), 'a\nb')
  assert.equal(next.selection.main.head, 3)
})

test('★ Ctrl+Y 有选区时删掉选区覆盖的整行；文档删空后光标在 0', () => {
  const selection = EditorState.create({ doc: 'a\nb\nc', selection: { anchor: 2, head: 4 } })
  const next = applied(selection, deleteLines(selection))
  // 选区覆盖 b、c 两行（碰到的行整行删）；最后一行没有行尾，吞掉前一个换行。
  assert.equal(next.doc.toString(), 'a')
  assert.equal(next.selection.main.head, 1)

  const only = EditorState.create({ doc: 'abc', selection: { anchor: 1 } })
  const emptied = applied(only, deleteLines(only))
  assert.equal(emptied.doc.toString(), '')
  assert.equal(emptied.selection.main.head, 0)
  // 空文档没有可删的行。
  assert.equal(deleteLines(EditorState.create({ doc: '' })), undefined)
})

test('★ 只读编辑器：两条命令都返回 false（把键还给 CodeMirror，不静默改文档）', () => {
  const readOnly = EditorState.readOnly.of(true)
  const state = EditorState.create({ doc: 'a\nb\n', extensions: [readOnly] })
  const view = fakeView(state)
  const duplicate = EDITING_COMMANDS.find((command) => command.id === 'editor.duplicateLine')
  const remove = EDITING_COMMANDS.find((command) => command.id === 'editor.deleteLine')
  assert.equal(duplicate.run(view), false)
  assert.equal(remove.run(view), false)
  assert.equal(view.transactions.length, 0, '只读编辑器不该产生文档事务')
  // 空文档上的 Ctrl+Y 没有可删的行：返回 false，不产生事务（把键还回去）。
  const emptyView = fakeView(EditorState.create({ doc: '' }))
  assert.equal(remove.run(emptyView), false)
  assert.equal(emptyView.transactions.length, 0)
})

// ───────────────────── ⑥ patch 三态存储与容错 ─────────────────────

test('★ patch 编解码：三态、未知 id 保留、非法值丢弃', () => {
  const decoded = decodeKeymapPatch({
    schemaVersion: 1,
    template: 'idea',
    bindings: {
      'editor.duplicateLine': { code: 'KeyJ', modifiers: ['primary'] },
      'editor.deleteLine': null,
      'legacy.command': { code: 'F9', modifiers: ['shift'] },
      'broken.command': { code: 'Bogus', modifiers: ['primary'] },
      'broken.modifier': { code: 'KeyQ', modifiers: ['hyper'] },
      'broken.shape': 'KeyD',
    },
  })
  assert.deepEqual(decoded.bindings['editor.duplicateLine'], { code: 'KeyJ', modifiers: ['primary'] })
  assert.equal(decoded.bindings['editor.deleteLine'], null)
  // 未知 id（旧版本 / 卸过插件）原样保留，不丢配置。
  assert.deepEqual(decoded.bindings['legacy.command'], { code: 'F9', modifiers: ['shift'] })
  // 已知 / 未知 id 的非法值都丢弃（按不出来的键留着只会误导）。
  assert.ok(!Object.hasOwn(decoded.bindings, 'broken.command'))
  assert.ok(!Object.hasOwn(decoded.bindings, 'broken.modifier'))
  assert.ok(!Object.hasOwn(decoded.bindings, 'broken.shape'))
})

test('★ patch 读取容错：结构不符 / 版本不符 / 存储不可用 / JSON 损坏都当没有 patch', () => {
  for (const raw of [
    null,
    undefined,
    42,
    'text',
    [],
    {},
    { schemaVersion: 2, template: 'idea', bindings: {} },
    { schemaVersion: 1, bindings: {} },
    { schemaVersion: 1, template: 'idea', bindings: [] },
    { schemaVersion: 1, template: '', bindings: {} },
  ]) {
    assert.deepEqual(decodeKeymapPatch(raw), EMPTY_KEYMAP_PATCH, `应降级为空 patch：${JSON.stringify(raw)}`)
  }

  // 没有存储面。
  assert.deepEqual(loadKeymapPatch(undefined), EMPTY_KEYMAP_PATCH)
  // JSON 坏了。
  assert.deepEqual(loadKeymapPatch(memoryStorage({ [KEYMAP_STORAGE_KEY]: '{not json' }), ), EMPTY_KEYMAP_PATCH)
  // getItem 抛异常（隐私模式 / 被策略禁用）。
  const throwing = {
    getItem: () => {
      throw new Error('denied')
    },
    setItem: () => {
      throw new Error('denied')
    },
    removeItem: () => {
      throw new Error('denied')
    },
  }
  assert.deepEqual(loadKeymapPatch(throwing), EMPTY_KEYMAP_PATCH)
  assert.equal(saveKeymapPatch(EMPTY_KEYMAP_PATCH, throwing), false)
  assert.equal(clearKeymapPatch(throwing), false)
})

test('★ patch 读写往返：只存改过的行，键排序稳定', () => {
  const storage = memoryStorage()
  const patch = withKeymapBinding(EMPTY_PATCH, 'editor.duplicateLine', { code: 'KeyJ', modifiers: ['primary'] })
  assert.equal(saveKeymapPatch(patch, storage), true)
  const raw = JSON.parse(storage.getItem(KEYMAP_STORAGE_KEY))
  assert.deepEqual(raw, {
    schemaVersion: 1,
    template: 'idea',
    bindings: { 'editor.duplicateLine': { code: 'KeyJ', modifiers: ['primary'] } },
  })
  assert.deepEqual(loadKeymapPatch(storage), patch)
})

test('★ 恢复默认 = 删掉那一行；屏蔽 = 存 null（三态可区分）', () => {
  const blocked = withKeymapBinding(EMPTY_PATCH, 'editor.deleteLine', null)
  assert.equal(storedBindingOf(blocked, 'editor.deleteLine'), null)
  const overridden = withKeymapBinding(blocked, 'editor.deleteLine', { code: 'KeyU', modifiers: ['control'] })
  assert.deepEqual(storedBindingOf(overridden, 'editor.deleteLine'), { code: 'KeyU', modifiers: ['control'] })
  const restored = withKeymapBinding(overridden, 'editor.deleteLine', undefined)
  assert.equal(storedBindingOf(restored, 'editor.deleteLine'), undefined)
  assert.ok(!Object.hasOwn(restored.bindings, 'editor.deleteLine'))
  // 非法键不写进 patch（返回原对象，不产生半个坏行）。
  assert.equal(withKeymapBinding(EMPTY_PATCH, 'editor.deleteLine', { code: 'Nope', modifiers: [] }), EMPTY_PATCH)
})

test('★ 改 patch 即时生效，不需要重建编辑器视图；持久化后重开仍在', () => {
  const storage = memoryStorage()
  const registry = createKeymapRegistry({ platform: 'linux', storage })
  const view = fakeView(EditorState.create({ doc: 'x\n' }))
  assert.equal(registry.handle(view, { code: 'KeyD', ctrlKey: true }), true)
  assert.equal(view.transactions.length, 1)

  // 设置页改键（票 04 的入口）：只改注册表状态 + 存储。
  registry.setBinding('editor.duplicateLine', { code: 'KeyJ', modifiers: ['primary'] })
  assert.equal(registry.handle(view, { code: 'KeyD', ctrlKey: true }), false, '旧键应该立刻失效')
  assert.equal(registry.handle(view, { code: 'KeyJ', ctrlKey: true }), true, '新键应该立刻生效')
  assert.equal(view.transactions.length, 2)

  // 重新构造（等价于重开页面）：patch 从存储读回来。
  const reopened = createKeymapRegistry({ platform: 'linux', storage })
  const row = reopened.rows().find((entry) => entry.command.id === 'editor.duplicateLine')
  assert.equal(row.source, 'override')
  assert.deepEqual(row.binding, { code: 'KeyJ', modifiers: ['control'] })
})

// ───────────────────── ⑦ 键帽 / 候选描述 / redo ─────────────────────

test('★ 键帽：macOS ⌘⇧B，Windows/Linux Ctrl+Shift+B；空键位是空串', () => {
  const switchB = { code: 'KeyB', modifiers: ['primary', 'shift'] }
  assert.equal(formatKeybinding(switchB, 'macos'), '⌘⇧B')
  assert.equal(formatKeybinding(switchB, 'windows'), 'Ctrl+Shift+B')
  assert.equal(formatKeybinding(switchB, 'linux'), 'Ctrl+Shift+B')
  assert.equal(formatKeybinding({ code: 'ArrowLeft', modifiers: ['alt'] }, 'macos'), '⌥←')
  assert.equal(formatKeybinding({ code: 'F12', modifiers: ['shift'] }, 'windows'), 'Shift+F12')
  assert.equal(formatKeybinding({ code: 'Slash', modifiers: ['primary'] }, 'macos'), '⌘/')
  assert.equal(formatKeybinding(null, 'linux'), '')
  assert.equal(formatKeybinding({ code: 'NotAKey', modifiers: [] }, 'linux'), '')
})

test('★ describeCandidate：给录制/状态提示描述一个候选组合', () => {
  const model = modelOf()
  const description = describeCandidate(model, gestureOf('KeyD', ['ctrl']))
  assert.ok(description !== undefined)
  assert.equal(description.label, '复制行或选区')
  assert.equal(description.group, 'editing')
  assert.equal(description.owner, 'editor')
  assert.equal(description.blocked, false)
  assert.equal(description.keycap, 'Ctrl+D')
  // 没被占用的组合：描述仍然给出键帽（录制时要能预览），但没有命令。
  const free = describeCandidate(model, gestureOf('KeyQ', ['ctrl', 'shift']))
  assert.ok(free !== undefined)
  assert.equal(free.command, undefined)
  assert.equal(free.label, undefined)
  assert.equal(free.keycap, 'Ctrl+Shift+Q')
})

test('★ 取回 Ctrl+D / Ctrl+Y 后 redo 仍可用 Ctrl+Shift+Z（分派器不吃这个键）', () => {
  const model = modelOf()
  assert.equal(dispatchGesture(model, gestureOf('KeyZ', ['ctrl', 'shift'])), undefined)
  assert.equal(dispatchGesture(model, gestureOf('KeyZ', ['ctrl'])), undefined)
  // Ctrl+Y 在 Windows 的 CodeMirror 里原本是 redo；现在归我们（删除行）。
  assert.equal(dispatchGesture(model, gestureOf('KeyY', ['ctrl'])).command.id, 'editor.deleteLine')
  // Ctrl+D 原本被 searchKeymap 的 selectNextOccurrence 占着；现在归我们（复制行）。
  assert.equal(dispatchGesture(model, gestureOf('KeyD', ['ctrl'])).command.id, 'editor.duplicateLine')
})

test('★ 没有把编辑器键注册成平台默认键（平台注册处不出现键位表）', () => {
  const source = readFileSync(new URL('../../src/client/index.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /editor\.duplicateLine|editor\.deleteLine/u)
  assert.doesNotMatch(source, /keymap\/index/u)
})
