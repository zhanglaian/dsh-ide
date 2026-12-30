// **文件/链接的打开目标**：内容区编辑器优先，开不了才走右栏资源页。
//
// 历史：B7 真机回归（活跃会话第一次点文件被送去右栏）把判据从"有没有页签条"改成
// "会话是不是空白"。但 2026-12-07 发现平台的 `data-content-phase` 只会写
// `active | hero | settling`（`'blank'` 是 shell 内部值，永不落到 DOM），于是
// 空白会话（hero）原先走 `openFile` 注册了个没人渲染的视图 —— 点文件静默无反应。
//
// 现在：空白会话先调 `ensureEditorArea()`（`tabs/activity.ts`）给 Conversation
// 注册一个"文件区需要内容区"的 view target，激活后 shell 把 phase 算成 `active`，
// 页签条/标题栏/composer 出现，「编辑器」页签就能挂上；长不出来才退回资源页。
//
// 这里钉三件事：
//   1) `chooseOpenTarget` 的输入矩阵（含 canGrow）；
//   2) 端口级 fake：活跃会话 + 无页签条 → `openContent`；长不出内容区 → `openResource`；
//   3) 同类打开入口的**落点审计**（源码级）：Problems / Maven / 日志 / 终端 /
//      Markdown / 外部编辑器都走内容区（外部编辑器是系统编辑器，按设计除外）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()
const { chooseOpenTarget, probeContentPhase, runOpenTarget, shouldShowInline } = await import(
  '../../.scratch/client/client/tabs/open-target.js'
)

const read = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8')

// ───────────────────── ① 纯函数矩阵 ─────────────────────

test('★ 右栏全屏 → 资源页（内容区被盖住，切了也看不见）', () => {
  assert.equal(
    chooseOpenTarget({ stripAvailable: true, sidebarFullscreen: true, contentPhase: 'active', canGrow: true }),
    'resource',
  )
  assert.equal(
    chooseOpenTarget({ stripAvailable: false, sidebarFullscreen: true, contentPhase: 'hero', canGrow: true }),
    'resource',
  )
})

test('★ 空白会话：长出内容区才走内容区，长不出来退回资源页', () => {
  for (const phase of ['hero', 'settling', 'blank']) {
    assert.equal(
      chooseOpenTarget({ stripAvailable: true, sidebarFullscreen: false, contentPhase: phase, canGrow: true }),
      'content',
      `phase=${phase} + 能长出内容区 → 内容区`,
    )
    assert.equal(
      chooseOpenTarget({ stripAvailable: true, sidebarFullscreen: false, contentPhase: phase, canGrow: false }),
      'resource',
      `phase=${phase} + 长不出内容区 → 资源页`,
    )
  }
})

test('★ 内容区缺失（元素都没有）→ 资源页，canGrow 也救不了', () => {
  assert.equal(
    chooseOpenTarget({ stripAvailable: true, sidebarFullscreen: false, contentPhase: undefined, canGrow: false }),
    'resource',
  )
  assert.equal(
    chooseOpenTarget({ stripAvailable: true, sidebarFullscreen: false, contentPhase: undefined, canGrow: true }),
    'resource',
  )
})

test('★ 活跃会话（即使页签条不存在）→ 内容区 openFile', () => {
  // 这就是 B7 的根因场景：stripAvailable=false 但会话是 active。
  assert.equal(
    chooseOpenTarget({ stripAvailable: false, sidebarFullscreen: false, contentPhase: 'active', canGrow: false }),
    'content',
  )
  assert.equal(
    chooseOpenTarget({ stripAvailable: true, sidebarFullscreen: false, contentPhase: 'active', canGrow: false }),
    'content',
  )
})

test('stripAvailable 不再参与判定（只作诊断）', () => {
  for (const phase of ['active', 'hero', 'settling']) {
    assert.equal(
      chooseOpenTarget({ stripAvailable: false, sidebarFullscreen: false, contentPhase: phase, canGrow: true }),
      chooseOpenTarget({ stripAvailable: true, sidebarFullscreen: false, contentPhase: phase, canGrow: true }),
      `phase=${phase} 时 stripAvailable 不该影响结论`,
    )
  }
})

// ───────────────────── ② 端口级 fake（DOM/fake 用例） ─────────────────────

test('★ 活跃会话 + 无页签条：点文件调用 openContent，不碰 openResource', () => {
  const calls = []
  const chosen = runOpenTarget({
    isStripAvailable: () => false,
    isSidebarFullscreen: () => false,
    readContentPhase: () => 'active',
    canGrow: () => false,
    openContent: () => calls.push('content'),
    openResource: () => calls.push('resource'),
  })
  assert.equal(chosen, 'content')
  assert.deepEqual(calls, ['content'], '活跃会话第一次点文件必须走内容区（右栏是 B7 的 bug）')
})

test('空白会话：长出内容区走内容区；长不出来 / 右栏全屏走 openResource', () => {
  const calls = []
  runOpenTarget({
    isStripAvailable: () => true,
    isSidebarFullscreen: () => false,
    readContentPhase: () => 'hero',
    canGrow: () => true,
    openContent: () => calls.push('content'),
    openResource: () => calls.push('resource'),
  })
  assert.deepEqual(calls, ['content'], '能长出内容区时不该把文件甩去右栏')

  calls.length = 0
  runOpenTarget({
    isStripAvailable: () => true,
    isSidebarFullscreen: () => false,
    readContentPhase: () => 'hero',
    canGrow: () => false,
    openContent: () => calls.push('content'),
    openResource: () => calls.push('resource'),
  })
  assert.deepEqual(calls, ['resource'])

  calls.length = 0
  runOpenTarget({
    isStripAvailable: () => true,
    isSidebarFullscreen: () => true,
    readContentPhase: () => 'active',
    canGrow: () => true,
    openContent: () => calls.push('content'),
    openResource: () => calls.push('resource'),
  })
  assert.deepEqual(calls, ['resource'])
})

test('注入面缺席（openResource undefined）：资源页兜底退回内容区，不当场没反应', () => {
  const calls = []
  const chosen = runOpenTarget({
    isStripAvailable: () => true,
    isSidebarFullscreen: () => false,
    readContentPhase: () => 'hero',
    canGrow: () => false,
    openContent: () => calls.push('content'),
  })
  assert.equal(chosen, 'content')
  assert.deepEqual(calls, ['content'])
})

// ───────────── ②b 内联兜底：活跃会话绝不能误判成"内容区不可见"（A3） ─────────────

test('★ 活跃会话 + 无页签条 + 无 openResource：**不**内联、不显示 blank 提示', () => {
  // 这就是 A3 的真实场景：新语义下活跃会话选 `content`，即使平台没给 openResource
  // 注入面，也不该退回"内容区当前不可见" + 内联视图（旧 `stripAvailable` 判据会）。
  assert.equal(
    shouldShowInline({
      contentTarget: chooseOpenTarget({
        stripAvailable: false, sidebarFullscreen: false, contentPhase: 'active', canGrow: false,
      }),
      hasOpenResource: false,
    }),
    false,
  )
})

test('内联兜底矩阵：只有"该走资源页但没有注入面"才内联', () => {
  const inputs = (phase, fullscreen, hasOpenResource, canGrow) =>
    shouldShowInline({
      contentTarget: chooseOpenTarget({ stripAvailable: false, sidebarFullscreen: fullscreen, contentPhase: phase, canGrow }),
      hasOpenResource,
    })
  // 长不出内容区 / 内容区缺失 / 右栏全屏，且没有注入面 → 内联兜底（否则点了没反应）。
  assert.equal(inputs('hero', false, false, false), true)
  assert.equal(inputs('blank', false, false, false), true)
  assert.equal(inputs(undefined, false, false, false), true)
  assert.equal(inputs('active', true, false, true), true)
  // 能长出内容区就不内联（文件开进内容区，不能把文件树盖住）。
  assert.equal(inputs('hero', false, false, true), false)
  // 有注入面就走资源页，不内联。
  assert.equal(inputs('hero', false, true, false), false)
  assert.equal(inputs('blank', false, true, false), false)
  assert.equal(inputs('active', true, true, true), false)
  // 活跃会话永远不内联（有 openFile 的激活重试）。
  assert.equal(inputs('active', false, false, false), false)
})

// ───────────────────── ③ phase 探测（DOM fake） ─────────────────────

test('probeContentPhase：元素缺失 / 空属性 → undefined；active/blank 原样返回', () => {
  const realDocument = globalThis.document
  try {
    globalThis.document = { ...realDocument, querySelector: () => null }
    assert.equal(probeContentPhase(), undefined, '元素缺失按空白会话处理')

    globalThis.document = {
      ...realDocument,
      querySelector: () => ({ getAttribute: () => null }),
    }
    assert.equal(probeContentPhase(), undefined, '属性缺失按空白会话处理')

    globalThis.document = {
      ...realDocument,
      querySelector: () => ({ getAttribute: () => 'blank' }),
    }
    assert.equal(probeContentPhase(), 'blank')

    globalThis.document = {
      ...realDocument,
      querySelector: () => ({ getAttribute: () => 'active' }),
    }
    assert.equal(probeContentPhase(), 'active')
  } finally {
    globalThis.document = realDocument
  }
})

// ───────────────────── ④ 同类打开入口审计（源码级证据） ─────────────────────

test('FilesPanel 的 openPath 使用统一判定，旧"无页签条 → 资源页"分支已消失', () => {
  const panel = read('../../src/client/tree/FilesPanel.tsx')
  assert.ok(panel.includes('runOpenTarget('), 'openPath 没走统一判定')
  assert.ok(panel.includes('readContentPhase: () => phase'), '没在点击时探测内容区 phase')
  assert.ok(panel.includes('ensureEditorArea(sessionId)'), '空白会话没有尝试长出内容区')
  assert.ok(panel.includes('canGrow: () => canGrow'), '选路没接"能否长出内容区"')
  assert.ok(
    !panel.includes('const conversationHidden = !fileTabsState().stripAvailable || sidebarFullscreen'),
    'B7 根因判定还在',
  )
  // A3 热修：内联/blank 提示也走 `chooseOpenTarget` + `shouldShowInline`，不再拿
  // `stripAvailable` 当"空白会话"的替身。
  assert.ok(panel.includes('chooseOpenTarget({'), '内联判据没有复用统一选路')
  assert.ok(panel.includes('shouldShowInline({ contentTarget'), '内联判据没有走 shouldShowInline')
  assert.ok(
    !panel.includes('const inline = (!tabs.stripAvailable || sidebarFullscreen) && openResource === undefined'),
    '旧的内联判据还在（活跃会话会误显示 blank 提示）',
  )
})

test('★ 审计：Problems / nav.openAt / Maven 依赖跳 pom 都走内容区 openFile', () => {
  const problems = read('../../src/client/view/ProblemsPanel.tsx')
  assert.match(problems, /openAt\(sessionId, item\.path, item\.line \+ 1\)/u, 'Problems 点击没走 openAt（内容区）')

  const nav = read('../../src/client/view/nav.ts')
  assert.match(nav, /openFile\(\{ sessionId, path: normalized/u, 'openAt 没有走 openFile（内容区）')
  assert.match(nav, /openAt\(sessionId, relative, options\.line \?\? 1\)/u, 'openLink 没有收敛到 openAt')

  // Maven 依赖跳 pom（票 37 拆包后 Maven 客户端半在 build-maven 包里；它通过
  // devtoolsFilesNav 调 files 的 openAt，不 import 它的实现）。
  const mavenPane = read('../../../../builds/dsh-ide-build-maven/src/client/maven-pane.tsx')
  assert.match(mavenPane, /filesNav\.openAt\(sessionId, location\.path/u, 'Maven 依赖跳转没走 filesNav.openAt')
})

test('★ 审计：运行控制台日志链接 / 终端文件链接都收敛到 files openLink→openAt→openFile', () => {
  // 票 06（devtools-ux-pass）把控制台正文搬进 runs/src/client/console/，
  // console-pane.tsx 已删除；日志链接的接线点随之迁到 console/view.tsx。
  const consolePane = read('../../../../base/dsh-ide-runs/src/client/console/view.tsx')
  assert.ok(consolePane.includes('openSourceLink(sessionId, path'), '控制台 data-log-link 没接导航动作')

  const runsNav = read('../../../../base/dsh-ide-runs/src/client/nav-action.ts')
  assert.ok(runsNav.includes('linkAction('), '运行侧没有优先走 files 的 openLink（带工作区判定）')

  const terminalInjection = read('../../../../base/dsh-ide-terminal/src/client/injection.ts')
  assert.match(terminalInjection, /nav\.openLink\(sessionId, path, options\)/u, '终端文件链接没走 files openLink')
  assert.match(terminalInjection, /nav\.openAt\(sessionId, path\.replaceAll/u, '终端老版本 fallback 没走 openAt')

  const linkProvider = read('../../../../base/dsh-ide-terminal/src/client/link-provider.ts')
  assert.match(
    linkProvider,
    /openFile\(match\.link\.path, match\.link\.line, match\.link\.column, fileBase\?\.\(\)\)/u,
    '终端 link provider 没有把行号传给打开动作',
  )
})

test('★ 审计：Markdown #L24 走 openAt 定位；外部编辑器按设计交给系统（带光标行）', () => {
  const markdown = read('../../src/client/view/MarkdownPreview.tsx')
  assert.ok(markdown.includes("onOpenPath(resolved, 'single', line)"), 'Markdown 链接丢了行号')

  const tabView = read('../../src/client/tabs/FileTabView.tsx')
  assert.match(tabView, /openAt\(target\.sessionId, path, line\)/u, '带行号的链接没走 openAt（内容区+定位）')

  const viewer = read('../../src/client/view/FileViewer.tsx')
  assert.ok(
    viewer.includes('editorTargets(') && viewer.includes('cursorLine'),
    '外部编辑器菜单没带光标行',
  )
})

test('package 产物里 phase 探测/选路函数在（tsdown 没摇掉）', () => {
  const bundle = read('../../client/client.js')
  assert.ok(bundle.includes('data-conversation-content'), '产物里没有内容区 phase 探测')
})
