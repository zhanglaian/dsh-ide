// **空白会话长出内容区**（`tabs/activity.ts`）的单元测试。
//
// 平台在空白会话（`hero` / `settling`）不渲染 `conversation.view`，所以「编辑器」
// 页签注册了也没人画。我们注册一个 Conversation view target，在第一次打开文件时
// 激活它 —— shell 的 `conversationPhase` 因此从 `blank` 变成 `active`，内容区
// （标题栏 / 页签条 / composer）出现，编辑器才有地方挂。
//
// 这里钉四件事：
//   1) 注册的 target 形状：名字、builder 恒 `true`、`isActive` 就是快照值；
//   2) `ensureEditorArea` 只订阅一次（激活单调），成功才算"长出过"；
//   3) 拿不到 binding / 激活没生效时返回 `false`（调用方要能退回资源页）；
//   4) 安装面真的接进了 `index.tsx`，`openFile` 真的会调它。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const { EDITOR_AREA_TARGET, ensureEditorArea, installEditorArea, isEditorAreaAvailable } = await import(
  '../../.scratch/client/client/tabs/activity.js'
)

const read = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8')

/** 收集注册调用与订阅次数的最小安装面。 */
function harness({ active = true, bindingThrows = false, bindingMissing = false } = {}) {
  const calls = { registered: [], subscribed: [], unregistered: 0 }
  const binding = bindingMissing
    ? undefined
    : {
        snapshot: { getSnapshot: () => ({ activeTargets: new Set(active ? [EDITOR_AREA_TARGET] : []) }) },
        target: (name) => ({
          subscribe: () => {
            calls.subscribed.push(name)
            return () => {}
          },
        }),
      }
  const uninstall = installEditorArea({
    register: (definition) => {
      calls.registered.push(definition)
      return () => { calls.unregistered += 1 }
    },
    binding: () => {
      if (bindingThrows) throw new Error('inactive session')
      return binding
    },
  })
  return { calls, uninstall }
}

test('注册的 target：名字唯一、builder 恒 true、isActive 就是快照值', () => {
  const { calls, uninstall } = harness()
  try {
    assert.equal(EDITOR_AREA_TARGET, 'devtools-files-area')
    assert.equal(calls.registered.length, 1)
    const definition = calls.registered[0]
    assert.equal(definition.target, EDITOR_AREA_TARGET)
    const builder = definition.create()
    assert.equal(builder.empty, false)
    assert.equal(builder.replace({ nodes: [], timeline: {} }), true, 'builder 必须恒报"需要内容区"')
    assert.equal(builder.apply({ upserts: [], timeline: {} }), true)
    assert.equal(definition.isActive(true), true)
    assert.equal(definition.isActive(false), false)
  } finally {
    uninstall()
  }
})

test('没有安装面：available=false，ensure=false（调用方退回资源页）', () => {
  assert.equal(isEditorAreaAvailable(), false)
  assert.equal(ensureEditorArea('session-uninstalled'), false)
})

test('★ 第一次 ensure：订阅一次并返回 true；同一会话再调不重复订阅', () => {
  const { calls, uninstall } = harness()
  try {
    assert.equal(isEditorAreaAvailable(), true)
    assert.equal(ensureEditorArea('session-a'), true)
    assert.deepEqual(calls.subscribed, [EDITOR_AREA_TARGET], '第一次必须订阅我们自己的 target')
    assert.equal(ensureEditorArea('session-a'), true)
    assert.equal(calls.subscribed.length, 1, '激活是单调的，不该重复订阅')
  } finally {
    uninstall()
  }
})

test('激活没生效（快照里没有这个 target）→ false，且下次还能重试', () => {
  const { calls, uninstall } = harness({ active: false })
  try {
    assert.equal(ensureEditorArea('session-b'), false)
    assert.equal(calls.subscribed.length, 1)
    // 失败不算"长出过"：再调一次会重新订阅（平台那边可能已经就绪）。
    assert.equal(ensureEditorArea('session-b'), false)
    assert.equal(calls.subscribed.length, 2)
  } finally {
    uninstall()
  }
})

test('binding 拿不到 / 抛错 → false，不炸调用方（后台会话就是这样）', () => {
  const missing = harness({ bindingMissing: true })
  try {
    assert.equal(ensureEditorArea('session-c'), false)
  } finally {
    missing.uninstall()
  }
  const throwing = harness({ bindingThrows: true })
  try {
    assert.equal(ensureEditorArea('session-d'), false)
  } finally {
    throwing.uninstall()
  }
})

test('卸载：注销 target、清掉模块状态（之后 available=false）', () => {
  const { calls, uninstall } = harness()
  uninstall()
  assert.equal(calls.unregistered, 1)
  assert.equal(isEditorAreaAvailable(), false)
  assert.equal(ensureEditorArea('session-e'), false)
})

test('接线：index.tsx 安装 target，store.ts 的 openFile 会 ensure', () => {
  const index = read('../../src/client/index.tsx')
  assert.ok(index.includes("inject(['uiConversation']"), 'index.tsx 没有接 uiConversation 服务')
  assert.ok(index.includes('installEditorArea({'), 'index.tsx 没安装 target')
  assert.ok(index.includes('.views.register(definition)'), '安装面没有转给 views.register')

  const store = read('../../src/client/tabs/store.ts')
  assert.ok(store.includes('ensureEditorArea(target.sessionId)'), 'openFile 没有触发生长')
})
