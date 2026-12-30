// **保存语义**的回归：VSCode 那样"按一下就是写盘"，不再有冲突对话框。
//
// 这里钉住四件事，每一件都在真机上坏过：
//
//   ① 一次 `Ctrl+S` **只能**发一次写盘。旧版本查看器与 CodeMirror 各绑了一次
//      `Mod-s`（CodeMirror 只 `preventDefault`、不 `stopPropagation`），第二次
//      必然带着刚被第一次改掉的版本号 → 每次保存都弹「文件被别处改过」的冲突条。
//   ② 全局快捷键必须在**捕获阶段**接住 `Ctrl+S`，并且 `preventDefault()`：
//      否则浏览器会弹出"网页另存为"原生对话框（在桌面壳里那看起来就是卡死）。
//   ③ 没有可见编辑器时不接管 —— 不能把对话页里的 `Ctrl+S` 也吃掉。
//   ④ 源代码里**不许再出现**冲突条 / `forceOverwrite` 这类交互残留：
//      文案、按钮、状态字段只要还在，下一个人就会把它接回去。
//
// 被测代码是 `package.json` 的 test 脚本用 `tsc` 编译到 `.scratch/client/` 的产物。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const { installSaveShortcut } = await import('../../.scratch/client/client/view/save-shortcut.js')
const { registerSaver } = await import('../../.scratch/client/client/view/save-registry.js')

/** 每个用例用不同会话，避免共享的登记表互相干扰。 */
let session = 0
const freshSession = () => {
  session += 1
  return `sess-save-${String(session)}`
}

/**
 * 造一个可见 / 不可见的假编辑器节点。
 *
 * @param values - `{ sessionId, path, visible, focused }`。
 * @returns 节点。
 */
function fakeViewer({ sessionId, path, visible = true, focused = false }) {
  return {
    dataset: { filesSession: sessionId, filesPath: path },
    focused,
    getClientRects: () => (visible ? [{}] : []),
    closest: () => null,
  }
}

/**
 * 装一份只够本文件用的 window / document。
 *
 * 不用 `test/client/dom.mjs` 的桩：那边 `addEventListener` 是空实现，而这里要
 * **拿到**插件注册的监听器并按捕获阶段语义调用它。
 *
 * @param viewers - 页面上的编辑器节点。
 * @returns `{ keydown, listeners }` —— `keydown` 按捕获阶段派发一次按键。
 */
function installPage(viewers) {
  const listeners = []
  globalThis.window = {
    addEventListener(type, handler, capture) {
      listeners.push({ type, handler, capture })
    },
    removeEventListener(type, handler) {
      const index = listeners.findIndex((entry) => entry.type === type && entry.handler === handler)
      if (index >= 0) listeners.splice(index, 1)
    },
  }
  globalThis.document = {
    querySelector(selector) {
      // `FOCUSED_VIEWER` 是带 `data-files-pane="active"` 祖先约束的那一条。
      if (!selector.includes('active')) return null
      return viewers.find((viewer) => viewer.focused) ?? null
    },
    querySelectorAll() {
      return viewers
    },
  }
  return {
    listeners,
    /** 按捕获阶段派发（只有 `capture === true` 的监听器会跑）。 */
    keydown(event) {
      for (const entry of listeners) {
        if (entry.type === 'keydown' && entry.capture === true) entry.handler(event)
      }
    },
  }
}

/**
 * 造一次 `Ctrl+S` 键盘事件。
 *
 * @param overrides - 覆盖默认字段。
 * @returns `{ event, calls }`（`calls` 记录 preventDefault / stopPropagation 次数）。
 */
function ctrlS(overrides = {}) {
  const calls = { prevented: 0, stopped: 0 }
  const event = {
    key: 's',
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    target: undefined,
    preventDefault: () => {
      calls.prevented += 1
    },
    stopPropagation: () => {
      calls.stopped += 1
    },
    ...overrides,
  }
  return { event, calls }
}

test('★ 一次 Ctrl+S 只调一次保存，并且吃掉默认行为（浏览器"网页另存为"）', async () => {
  const id = freshSession()
  let writes = 0
  registerSaver(id, 'a.ts', async () => {
    writes += 1
    return true
  })
  const page = installPage([fakeViewer({ sessionId: id, path: 'a.ts' })])
  const off = installSaveShortcut()
  assert.equal(page.listeners.length, 1, '应当只注册一个 keydown 监听')
  assert.equal(page.listeners[0].capture, true, '★ 必须在捕获阶段 —— 否则被 CodeMirror 先吃掉，写两次盘')

  const { event, calls } = ctrlS()
  page.keydown(event)
  assert.equal(calls.prevented, 1, '必须 preventDefault：不拦就会弹原生"保存网页"')
  assert.equal(calls.stopped, 1, '必须 stopPropagation：不让 CodeMirror 的 Mod-s 再写一次')
  // 保存是异步的，给微任务一个机会。
  await Promise.resolve()
  assert.equal(writes, 1, '★ 一次按键只能写一次盘')
  off()
  assert.equal(page.listeners.length, 0, '卸载后监听器要摘掉')
})

test('分栏：Ctrl+S 存的是焦点栏那份，不是左边那份', async () => {
  const id = freshSession()
  const saved = []
  registerSaver(id, 'left.ts', async () => {
    saved.push('left')
    return true
  })
  registerSaver(id, 'right.ts', async () => {
    saved.push('right')
    return true
  })
  const page = installPage([
    fakeViewer({ sessionId: id, path: 'left.ts' }),
    fakeViewer({ sessionId: id, path: 'right.ts', focused: true }),
  ])
  installSaveShortcut()
  page.keydown(ctrlS().event)
  await Promise.resolve()
  assert.deepEqual(saved, ['right'], '焦点在右栏时保存的是右栏的文档')
})

test('没有可见的编辑器时**不**接管 Ctrl+S（对话页的按键该原样留给浏览器）', async () => {
  const id = freshSession()
  let writes = 0
  registerSaver(id, 'a.ts', async () => {
    writes += 1
    return true
  })
  const page = installPage([fakeViewer({ sessionId: id, path: 'a.ts', visible: false })])
  installSaveShortcut()
  const { event, calls } = ctrlS()
  page.keydown(event)
  assert.equal(calls.prevented, 0, '看不见编辑器时不要 preventDefault')
  assert.equal(calls.stopped, 0)
  await Promise.resolve()
  assert.equal(writes, 0)
})

test('焦点在查看器外的输入框里（聊天输入 / 重命名框）时不接管', async () => {
  const id = freshSession()
  let writes = 0
  registerSaver(id, 'a.ts', async () => {
    writes += 1
    return true
  })
  class FakeElement {
    constructor(tag) {
      this.tagName = tag
      this.isContentEditable = false
    }
    closest() {
      return null
    }
  }
  const previous = globalThis.HTMLElement
  globalThis.HTMLElement = FakeElement
  try {
    const page = installPage([fakeViewer({ sessionId: id, path: 'a.ts' })])
    installSaveShortcut()
    const { event, calls } = ctrlS({ target: new FakeElement('TEXTAREA') })
    page.keydown(event)
    assert.equal(calls.prevented, 0, '输入框里的 Ctrl+S 不该被当成保存文件')
    await Promise.resolve()
    assert.equal(writes, 0)
  } finally {
    globalThis.HTMLElement = previous
  }
})

test('编辑器里（contenteditable）的 Ctrl+S 仍然保存', async () => {
  const id = freshSession()
  let writes = 0
  registerSaver(id, 'a.ts', async () => {
    writes += 1
    return true
  })
  class FakeElement {
    constructor(tag, insideViewer) {
      this.tagName = tag
      this.isContentEditable = true
      this.insideViewer = insideViewer
    }
    closest() {
      return this.insideViewer ? {} : null
    }
  }
  const previous = globalThis.HTMLElement
  globalThis.HTMLElement = FakeElement
  try {
    const page = installPage([fakeViewer({ sessionId: id, path: 'a.ts' })])
    installSaveShortcut()
    const { event, calls } = ctrlS({ target: new FakeElement('DIV', true) })
    page.keydown(event)
    assert.equal(calls.prevented, 1)
    await Promise.resolve()
    assert.equal(writes, 1, 'CodeMirror 的 contenteditable 在查看器里，必须照常保存')
  } finally {
    globalThis.HTMLElement = previous
  }
})

// ── 源码里不许留下冲突交互的残骸 ────────────────────────────────────────

test('★ 保存路径是无条件写（FORCE_WRITE），没有版本守卫 / 冲突状态', () => {
  const doc = readFileSync(new URL('../../src/client/view/document.ts', import.meta.url), 'utf8')
  assert.match(doc, /writeFile\([^)]*FORCE_WRITE\)/, '保存必须走 FORCE_WRITE（无条件写盘）')
  assert.doesNotMatch(doc, /isStale\(/, '客户端不再按 stale-version 分支')
  assert.doesNotMatch(doc, /conflict:\s*(true|false)/, '文档状态里不该再有 conflict 字段')
  assert.doesNotMatch(doc, /forceOverwrite/, '没有"仍然覆盖"这个动作了')
  // 干净的文档按 Ctrl+S 不该写盘（那会白刷一次 git 状态与 watcher）。
  assert.match(doc, /if \(!snapshot\.dirty\) return true/, '没有改动就 no-op')
})

test('★ 查看器不再画冲突条，也不自己处理 Mod-S', () => {
  const viewer = readFileSync(new URL('../../src/client/view/FileViewer.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(viewer, /conflict\.(body|overwrite|reload)/, '冲突条的文案与按钮必须删干净')
  assert.doesNotMatch(viewer, /forceOverwrite/, 'forceOverwrite 必须删干净')
  assert.doesNotMatch(viewer, /onKeyDown=\{onKeyDown\}/, '查看器不再自己绑保存键（全局快捷键统一接管）')
  // 全局快捷键靠这两个属性找"当前文档"。
  assert.match(viewer, /data-files-session=\{target\.sessionId\}/, '查看器要把会话 id 写在 DOM 上')
  assert.match(viewer, /data-files-path=\{target\.path\}/, '查看器要把路径写在 DOM 上')
})

test('★ 内容区页签的名字是「编辑器」，不是「文件」（文件是右栏那棵树）', () => {
  const locale = readFileSync(new URL('../../src/client/locale/index.ts', import.meta.url), 'utf8')
  assert.match(locale, /'view\.files': '编辑器'/, 'zh 的 view.files 必须是「编辑器」')
  assert.match(locale, /'view\.files': 'Editor'/, 'en 的 view.files 必须是 "Editor"')
  assert.match(locale, /'tab\.files': '文件'/, '右栏文件树那页仍然叫「文件」')
  assert.doesNotMatch(locale, /conflict\.(body|overwrite|reload)/, '冲突文案必须从词典里删掉（8 种语言同步）')
})
