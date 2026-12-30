// 票 05：平台桥 —— 应用命令并入「键盘映射」页、只读目录、带 revision 写回、失败回显。
//
// 覆盖：
//   ① 目录 → 行：只留 `devtools-` 前缀的 id（其它命令不可见），键值/别名/来源/状态来自
//      平台 `catalog`，不复制默认键常量；
//   ② 写回：`edit({type:'set'|'reset'}, revision)` 带**当前** revision；越权 id 在调用
//      平台前被挡住（edit 一次都不调）；
//   ③ 失败分支：stale / write-failed / unreadable / not-ready / conflict / unavailable
//      各有可读文案，页面保留草稿（presentational 层错误靠 error prop 展示）；
//   ④ SSR：应用快捷键分组、搜索（动作名/别名/键组合）、计数、恢复平台默认按钮；
//   ⑤ 八套 locale 键集一致。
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
const platform = await import('../../.scratch/client/client/keymap/settings/platform.js')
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
 * 造一个测试注册表（真实编辑器命令表）。
 *
 * @returns 注册表。
 */
function registryOf() {
  return keymap.createKeymapRegistry({
    platform: 'windows',
    commands: keymap.EDITOR_COMMANDS,
    template: keymap.IDEA_TEMPLATE,
    patch: EMPTY_PATCH,
    storage: undefined,
  })
}

/**
 * 一个平台目录条目。
 *
 * @param overrides - 覆盖字段。
 * @returns 条目。
 */
function entryOf(overrides = {}) {
  return {
    id: 'devtools-files.quickOpen',
    label: '快速打开文件',
    aliases: ['go to file', '快速打开'],
    keys: ['Ctrl+Shift+N'],
    binding: { code: 'KeyN', modifiers: ['control', 'shift'] },
    modified: false,
    conflicts: [],
    issue: null,
    ...overrides,
  }
}

/**
 * 假平台快捷键服务（记录 edit 调用与 revision；可注入返回）。
 *
 * @param options - 目录 / revision / 平台。
 * @returns 服务面 + 记录器。
 */
function fakePlatform(options = {}) {
  const listeners = new Set()
  const edits = []
  let entries = options.catalog ?? []
  let snapshot = { revision: options.revision ?? 'rev-1', status: 'ready', error: null }
  let editImpl = async () => ({ status: 'saved', snapshot: { revision: snapshot.revision } })
  const face = {
    platform: options.platform ?? 'windows',
    catalog: {
      getSnapshot: () => entries,
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    config: { getSnapshot: () => snapshot },
    edit: async (edit, revision) => {
      edits.push({ edit, revision })
      return await editImpl(edit, revision)
    },
    describeBinding: () => ({ issue: null, conflicts: [] }),
  }
  return {
    face,
    edits,
    listeners,
    setCatalog(next) {
      entries = next
      for (const listener of listeners) listener()
    },
    setRevision(next) {
      snapshot = { ...snapshot, revision: next }
    },
    setEditImpl(next) {
      editImpl = next
    },
  }
}

/**
 * 应用命令行的默认视图 props。
 *
 * @param overrides - 覆盖字段。
 * @returns props。
 */
function platformEditorProps(overrides = {}) {
  const row = platform.platformShortcutRows([entryOf({ modified: true })])[0]
  return {
    row,
    platform: 'windows',
    phase: 'idle',
    preview: undefined,
    rejection: undefined,
    status: { status: 'normal', conflicts: [], issue: null },
    error: undefined,
    saving: false,
    onStart() {},
    onSave() {},
    onCancel() {},
    onReset() {},
    ...overrides,
  }
}

/**
 * SSR 渲染应用命令行编辑器。
 *
 * @param props - 覆盖项。
 * @returns HTML。
 */
function platformEditorHtml(props) {
  return renderToStaticMarkup(createElement(settings.PlatformShortcutRowEditorView, platformEditorProps(props)))
}

// ───────────────────────── ① 目录 → 行（只读 devtools 自己的命令） ─────────────────────────

test('只留 devtools 前缀的命令：其它命令既不可见也不参与写回', () => {
  assert.equal(platform.isDevtoolsShortcutId('devtools-files.quickOpen'), true)
  assert.equal(platform.isDevtoolsShortcutId('devtools-runs.run'), true)
  assert.equal(platform.isDevtoolsShortcutId('session.new'), false)
  assert.equal(platform.isDevtoolsShortcutId('ui-theme.font.inc'), false)

  const rows = platform.platformShortcutRows([
    entryOf(),
    entryOf({ id: 'session.new', label: '新建会话', aliases: [], keys: ['Ctrl+N'] }),
    entryOf({
      id: 'devtools-runs.run',
      label: '运行',
      aliases: ['run'],
      keys: [],
      binding: null,
      modified: true,
    }),
    entryOf({
      id: 'devtools-files.findInFiles',
      label: '在文件中查找',
      aliases: ['find in files'],
      keys: ['Ctrl+Alt+F'],
      binding: { code: 'KeyF', modifiers: ['control', 'alt'] },
      conflicts: ['devtools-runs.run'],
    }),
  ])
  assert.deepEqual(
    rows.map((row) => row.id),
    ['devtools-files.quickOpen', 'devtools-runs.run', 'devtools-files.findInFiles'],
    '别的命令不出现；顺序沿用平台目录（= 注册顺序，稳定）',
  )
  assert.equal(rows[0].keycap, 'Ctrl+Shift+N')
  assert.equal(rows[1].keycap, '', '未绑定时键帽为空，页面显示「未绑定」')
  assert.equal(rows[0].source, 'platform', '应用命令的来源是「平台」（不是默认/自定义）')
  assert.equal(rows[1].modified, true, 'modified 仍保留（用于「恢复平台默认」按钮）')
  assert.equal(rows[2].status.status, 'conflict')
  assert.deepEqual(rows[2].status.conflicts, ['devtools-runs.run'])
})

test('平台服务缺席时没有应用命令行（页面不渲染这一组）', () => {
  assert.deepEqual(platform.platformShortcutRows(undefined), [])
})

// ───────────────────────── ② 写回：revision + 越权拦截 ─────────────────────────

test('正常保存：带当前 revision 调 set，结果 ok', async () => {
  const fake = fakePlatform({ revision: 'rev-7' })
  const outcome = await platform.savePlatformBinding(fake.face, 'devtools-files.quickOpen', {
    code: 'KeyK',
    modifiers: ['control'],
  })
  assert.equal(outcome.ok, true)
  assert.equal(fake.edits.length, 1)
  assert.deepEqual(fake.edits[0].edit, {
    type: 'set',
    id: 'devtools-files.quickOpen',
    binding: { code: 'KeyK', modifiers: ['control'] },
  })
  assert.equal(fake.edits[0].revision, 'rev-7', '保存必须带用户审阅时的 revision')

  // 平台 revision 变了之后，下一次保存带的是新 revision。
  fake.setRevision('rev-8')
  await platform.savePlatformBinding(fake.face, 'devtools-files.quickOpen', {
    code: 'KeyK',
    modifiers: ['control'],
  })
  assert.equal(fake.edits[1].revision, 'rev-8')
})

test('恢复平台默认：调 edit({ type: reset }) 并带 revision', async () => {
  const fake = fakePlatform({ revision: 'rev-3' })
  const outcome = await platform.resetPlatformBinding(fake.face, 'devtools-runs.run')
  assert.equal(outcome.ok, true)
  assert.deepEqual(fake.edits[0].edit, { type: 'reset', id: 'devtools-runs.run' })
  assert.equal(fake.edits[0].revision, 'rev-3')
})

test('越权 id：在调用平台之前就返回 forbidden，edit 一次都不调', async () => {
  const fake = fakePlatform()
  const outcome = await platform.savePlatformBinding(fake.face, 'session.new', {
    code: 'KeyK',
    modifiers: ['control'],
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.failure, 'forbidden')
  assert.equal(fake.edits.length, 0, '非 devtools 命令绝不能碰平台写回')
  assert.ok(platform.platformFailureText('forbidden').includes('不是开发工具注册的命令'))
})

// ───────────────────────── ③ 失败分支：可读反馈 ─────────────────────────

test('失败分类：stale / write-failed / unreadable / not-ready / conflict 都有可读文案', async () => {
  const cases = [
    ['stale', '别处改过'],
    ['write-failed', '写回平台失败'],
    ['unreadable', '读不出来'],
    ['not-ready', '还没准备好'],
  ]
  for (const [status, needle] of cases) {
    const fake = fakePlatform()
    fake.setEditImpl(async () => ({ status }))
    const outcome = await platform.savePlatformBinding(fake.face, 'devtools-files.quickOpen', {
      code: 'KeyK',
      modifiers: ['control'],
    })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.failure, status)
    const text = platform.platformFailureText(outcome.failure)
    assert.ok(text.includes(needle), `${status} 的文案应该包含「${needle}」，实际：${text}`)
  }

  const conflict = fakePlatform()
  conflict.setEditImpl(async () => ({
    status: 'conflict',
    conflicts: ['devtools-runs.run'],
    issue: 'reserved',
  }))
  const outcome = await platform.savePlatformBinding(conflict.face, 'devtools-files.quickOpen', {
    code: 'KeyK',
    modifiers: ['control'],
  })
  assert.equal(outcome.failure, 'conflict')
  assert.deepEqual(outcome.conflicts, ['devtools-runs.run'])
  assert.equal(outcome.issue, 'reserved')
  assert.ok(platform.platformFailureText('conflict', outcome.conflicts).includes('devtools-runs.run'))
})

test('平台服务缺席 / edit 抛错 / 未知状态：都不抛，各自降级成可读失败', async () => {
  const missing = await platform.savePlatformBinding(undefined, 'devtools-files.quickOpen', {
    code: 'KeyK',
    modifiers: ['control'],
  })
  assert.equal(missing.failure, 'unavailable')

  const throwing = fakePlatform()
  throwing.setEditImpl(async () => {
    throw new Error('IPC broken')
  })
  const thrown = await platform.savePlatformBinding(throwing.face, 'devtools-files.quickOpen', {
    code: 'KeyK',
    modifiers: ['control'],
  })
  assert.equal(thrown.failure, 'write-failed')

  const unknown = fakePlatform()
  unknown.setEditImpl(async () => ({ status: 'some-new-status' }))
  const odd = await platform.savePlatformBinding(unknown.face, 'devtools-files.quickOpen', {
    code: 'KeyK',
    modifiers: ['control'],
  })
  assert.equal(odd.failure, 'write-failed', '未知平台状态按写失败提示，不抛错')
})

test('候选校验适配：平台 describeBinding 缺席 / 抛错时降级为不提示', () => {
  assert.equal(platform.describePlatformShortcuts(undefined), undefined)
  const noDescribe = { ...fakePlatform().face, describeBinding: undefined }
  assert.equal(platform.describePlatformShortcuts(noDescribe), undefined)

  const throwing = {
    ...fakePlatform().face,
    describeBinding() {
      throw new Error('unsupported')
    },
  }
  const describe = platform.describePlatformShortcuts(throwing)
  assert.equal(describe({ code: 'KeyW', modifiers: ['control'] }), undefined)

  const fine = platform.describePlatformShortcuts(fakePlatform().face)
  assert.deepEqual(fine({ code: 'KeyW', modifiers: ['control'] }), { issue: null, conflicts: [] })
})

// ───────────────────────── ④ SSR：分组 / 搜索 / 按钮 ─────────────────────────

/** 应用命令目录：两条 devtools 命令 + 一条无关命令。 */
function catalogOf() {
  return [
    entryOf(),
    entryOf({
      id: 'devtools-files.findInFiles',
      label: '在文件中查找',
      aliases: ['find in files', '在文件中查找'],
      keys: ['Ctrl+Alt+F'],
      binding: { code: 'KeyF', modifiers: ['control', 'alt'] },
      modified: true,
    }),
    entryOf({ id: 'session.new', label: '新建会话', aliases: [], keys: ['Ctrl+N'] }),
  ]
}

test('SSR：应用快捷键是独立分组，键值/来源/状态来自平台目录，改动入口挂在行尾', () => {
  const rows = platform.platformShortcutRows(catalogOf())
  const html = renderToStaticMarkup(
    createElement(settings.KeymapSettingsView, {
      rows: registryOf().rows(),
      platform: 'windows',
      storage: 'available',
      query: '',
      platformRows: rows,
      platformActionSlot: (row) => createElement('button', { type: 'button', 'data-dsh-keymap-action': 'edit-platform' }, `改键 ${row.id}`),
    }),
  )
  assert.ok(html.includes('应用快捷键'))
  assert.ok(html.includes('这些是开发工具注册的应用命令'))
  assert.ok(html.includes('data-command-id="devtools-files.quickOpen"'))
  assert.ok(html.includes('<kbd class="dsh-files-keymap-key">Ctrl+Shift+N</kbd>'))
  assert.ok(html.includes('>平台</span>'), '平台应用命令的来源列显示「平台」（spec 的来源三态）')
  assert.ok(html.includes('data-dsh-keymap-action="edit-platform"'))
  assert.ok(!html.includes('data-command-id="session.new"'), '非 devtools 命令不出现')
  // 计数包含应用命令。
  const total = registryOf().rows().length + rows.length
  assert.ok(html.includes(`共 ${String(total)} 条命令`))
})

test('SSR：搜索也覆盖应用命令（动作名 / 别名 / 键组合），过滤后计数正确', () => {
  const rows = platform.platformShortcutRows(catalogOf())
  /** 渲染并返回 HTML。 */
  const renderQuery = (query) =>
    renderToStaticMarkup(
      createElement(settings.KeymapSettingsView, {
        rows: registryOf().rows(),
        platform: 'windows',
        storage: 'available',
        query,
        platformRows: rows,
      }),
    )

  const byLabel = renderQuery('在文件中查找')
  assert.ok(byLabel.includes('data-command-id="devtools-files.findInFiles"'))
  assert.ok(!byLabel.includes('data-command-id="devtools-files.quickOpen"'))
  assert.ok(byLabel.includes('匹配 1 条命令'))

  const byAlias = renderQuery('go to file')
  assert.ok(byAlias.includes('data-command-id="devtools-files.quickOpen"'))

  const byKey = renderQuery('ctrl+shift+n')
  assert.ok(byKey.includes('data-command-id="devtools-files.quickOpen"'))
  assert.ok(!byKey.includes('data-command-id="devtools-files.findInFiles"'))

  const noMatch = renderQuery('zzz-不存在')
  assert.ok(noMatch.includes('data-dsh-keymap-no-match="true"'), '应用命令也不匹配时要给可行动空态')
})

test('SSR：应用命令行编辑器 —— 恢复平台默认只对改过的行出现；录制/保存中/失败态可读', () => {
  const modified = platformEditorHtml({})
  assert.ok(modified.includes('data-dsh-keymap-action="edit"'))
  assert.ok(modified.includes('恢复平台默认'))

  const plain = platformEditorHtml({
    row: platform.platformShortcutRows([entryOf({ modified: false })])[0],
  })
  assert.ok(!plain.includes('恢复平台默认'), '没有平台自定义时不显示恢复按钮')

  const recording = platformEditorHtml({ phase: 'recording' })
  assert.ok(recording.includes('按下新的组合键'))
  assert.ok(recording.includes('等待按键…'), '录制状态进 aria-live（role=status）')
  assert.ok(recording.includes('保存会带 revision 写回平台') || recording.includes('Tab 到保存按钮'))
  assert.match(recording, /<button[^>]*data-dsh-keymap-action="save"[^>]*disabled/u)

  const saving = platformEditorHtml({
    phase: 'recording',
    preview: { code: 'KeyK', modifiers: ['control'] },
    saving: true,
  })
  assert.ok(saving.includes('保存中…'))

  const failed = platformEditorHtml({
    phase: 'recording',
    preview: { code: 'KeyK', modifiers: ['control'] },
    error: platform.platformFailureText('stale'),
  })
  assert.ok(failed.includes('role="alert"'))
  assert.ok(failed.includes('已重新读取'), 'stale 要提示重新读取、草稿仍在')
})

test('容器：平台服务缺席时没有应用快捷键分组；有服务时挂上写回入口', () => {
  const registry = registryOf()
  const withoutPlatform = renderToStaticMarkup(
    createElement(settings.KeymapSettingsSection, { registry, storage: 'available' }),
  )
  assert.ok(!withoutPlatform.includes('应用快捷键'), '平台服务缺席时不渲染这一组（不假装有数据）')

  const fake = fakePlatform({ catalog: catalogOf() })
  const withPlatform = renderToStaticMarkup(
    createElement(settings.KeymapSettingsSection, {
      registry,
      storage: 'available',
      shortcuts: fake.face,
      platformShortcuts: fake.face,
    }),
  )
  assert.ok(withPlatform.includes('应用快捷键'))
  assert.ok(withPlatform.includes('data-command-id="devtools-files.quickOpen"'))
  assert.ok(
    [...withPlatform.matchAll(/data-dsh-keymap-platform="true"/gu)].length >= 2,
    '每条应用命令都挂了平台写回的行内编辑器',
  )
})

// ───────────────────────── ⑤ 平台服务晚到：可订阅持有者（P2 缺口 D） ─────────────────────────

test('平台服务晚到：持有者通知订阅者，设置页宿主能拿到服务并渲染应用快捷键组', () => {
  const fake = fakePlatform({ catalog: catalogOf() })
  const seen = []
  const off = settings.subscribePlatformShortcuts(() => seen.push(settings.platformShortcutsFace()))
  try {
    settings.setPlatformShortcutsFace(fake.face)
    assert.equal(seen.length, 1, '服务装上要通知订阅者')
    assert.equal(seen[0], fake.face)
    settings.setPlatformShortcutsFace(fake.face)
    assert.equal(seen.length, 1, '同一个服务重复设置不重复通知（useSyncExternalStore 要求快照稳定）')

    // 宿主组件从持有者取服务：SSR 也能看到应用快捷键组。
    const html = renderToStaticMarkup(createElement(settings.KeymapSettingsHost))
    assert.ok(html.includes('应用快捷键'), '服务晚到后宿主重新渲染出应用快捷键组')
    assert.ok(html.includes('data-command-id="devtools-files.quickOpen"'))

    settings.setPlatformShortcutsFace(undefined)
    assert.equal(seen.length, 2, '服务卸载也要通知（页面回到降级态）')
    assert.equal(settings.platformShortcutsFace(), undefined)
  } finally {
    off()
    settings.setPlatformShortcutsFace(undefined)
  }
})

// ───────────────────────── ⑥ locale ─────────────────────────

test('八套 locale 键集一致，05 的平台桥文案都在', () => {
  const { en, ja, es, fr, de, ru, pt } = locale
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  for (const [language, dictionary] of Object.entries({ ja, es, fr, de, ru, pt })) {
    assert.deepEqual(Object.keys(dictionary).sort(), Object.keys(zh).sort(), `${language} 键集不一致`)
  }
  const platformKeys = Object.keys(zh).filter((key) => key.startsWith('keymap.platform.'))
  assert.ok(platformKeys.length >= 13, `05 的平台桥文案键太少了：${String(platformKeys.length)}`)
  assert.equal(zh['keymap.group.platform'], '应用快捷键')
  assert.equal(en['keymap.group.platform'], 'Application shortcuts')
  for (const key of platformKeys) {
    for (const [language, dictionary] of Object.entries({ en, ja, es, fr, de, ru, pt })) {
      assert.equal(typeof dictionary[key], 'string', `${language} 缺 ${key}`)
    }
  }
})
