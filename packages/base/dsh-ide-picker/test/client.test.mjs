/**
 * `dsh-ide-picker` 客户端半（DSH 0.3 目录流程占位适配器）的回归测试。
 *
 * 背景：0.3 的官方 browse 客户端只注册 `directory.browser.web` Factory、不再占
 * ui-workspace 的三个 directoryFlow 槽；本仓库停掉了 auto 行，没有这层占位就
 * 会出现「添加工作区」入口消失。这里钉：
 *   - 四个槽都注册了 priority 1 的占位（含 0.4 新增的 workspace.dialogs.directoryFlow；
 *     0.2 官方 browse 的 priority 0 仍可遮蔽它，旧宿主没有的槽由 slots.inject 等待）；
 *   - 组件把 owner props 原样转发给 `directory.browser.web` Factory。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const client = await import('../.scratch/client/client/index.js')

test('name / inject 与客户端插件约定一致', () => {
  assert.equal(client.name, 'dsh-ide-picker')
  assert.deepEqual(client.inject, ['slots'])
})

test('★ 四个 directoryFlow 槽都注册 priority 1 的占位组件', () => {
  const injected = []
  const registered = []
  const ctx = {
    slots: {
      inject(name, callback) {
        injected.push(name)
        return callback()
      },
      register(options, component) {
        registered.push({ options, component })
        return () => undefined
      },
    },
  }
  client.apply(ctx)
  assert.deepEqual(injected, [
    'conversation.hero.workspace.directoryFlow',
    'sidebar.workspaces.directoryFlow',
    'workspace.picker.directoryFlow',
    'workspace.dialogs.directoryFlow',
  ])
  assert.equal(registered.length, 4)
  for (const entry of registered) {
    assert.equal(entry.options.priority, 1, '必须低于 0.2/auto 官方占位的 priority 0')
    assert.equal(entry.component, client.DirectoryFlowOutlet)
  }
  assert.deepEqual(
    registered.map((entry) => entry.options.name),
    [...client.DIRECTORY_FLOW_SLOTS],
  )
})

test('★ 占位组件把 owner props 转发给官方 directory.browser.web Factory', () => {
  const calls = []
  const owner = {
    open: true,
    busy: false,
    onPicked: () => undefined,
    onCancel: () => undefined,
    onError: () => undefined,
  }
  const result = client.DirectoryFlowOutlet({
    ...owner,
    renderFactorySlot(name, props, options) {
      calls.push({ name, props, options })
      return 'browse-occurrence'
    },
  })
  assert.equal(result, 'browse-occurrence')
  assert.deepEqual(calls, [
    {
      name: 'directory.browser.web',
      props: owner,
      options: { fallback: null },
    },
  ])
})

test('没有 renderFactorySlot 的旧调用不会抛异常', () => {
  assert.equal(
    client.DirectoryFlowOutlet({
      open: false,
      busy: false,
      onPicked: () => undefined,
      onCancel: () => undefined,
      onError: () => undefined,
    }),
    undefined,
  )
})
