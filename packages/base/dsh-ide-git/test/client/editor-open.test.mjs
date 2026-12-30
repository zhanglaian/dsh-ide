// 「在编辑器中打开」的跨 bundle 接线：git 面板 → 文件插件的 devtoolsFilesNav。
import assert from 'node:assert/strict'
import test from 'node:test'

const { installEditorOpen, uninstallEditorOpen, openInEditor } = await import(
  '../../.scratch/client/client/scm/editor-open.js'
)

test('编辑器打开：仓库相对路径拼成工作区相对路径并调用 devtoolsFilesNav.openAt', () => {
  const calls = []
  installEditorOpen({
    lookup: {
      get: (name) =>
        name === 'devtoolsFilesNav'
          ? {
              openAt: (sessionId, path, line) => {
                calls.push({ sessionId, path, line })
              },
            }
          : undefined,
    },
  })
  try {
    assert.equal(openInEditor('s1', '', 'src/a.ts'), true, '根仓库不带前缀')
    assert.equal(openInEditor('s2', 'packages/app', 'src/b.ts'), true, '嵌套仓库带仓库 id 前缀')
    assert.deepEqual(calls, [
      { sessionId: 's1', path: 'src/a.ts', line: 1 },
      { sessionId: 's2', path: 'packages/app/src/b.ts', line: 1 },
    ])
  } finally {
    uninstallEditorOpen()
  }
})

test('编辑器插件缺席或 openAt 失败时返回 false（调用方给可读提示）', () => {
  uninstallEditorOpen()
  assert.equal(openInEditor('s', '', 'a.ts'), false, '未安装时返回 false')
  installEditorOpen({ lookup: { get: () => ({}) } })
  try {
    assert.equal(openInEditor('s', '', 'a.ts'), false, '服务没有 openAt 时返回 false')
    installEditorOpen({
      lookup: {
        get: () => ({
          openAt: () => {
            throw new Error('boom')
          },
        }),
      },
    })
    assert.equal(openInEditor('s', '', 'a.ts'), false, 'openAt 抛错时不让面板崩溃')
  } finally {
    uninstallEditorOpen()
  }
})
