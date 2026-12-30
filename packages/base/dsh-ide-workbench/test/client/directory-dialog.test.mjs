// 设置页目录选择的宿主回归：请求 → 平台应用内目录浏览器（directory.browser.web）→ 回调。
// 远端部署只提供 browse 能力；这里锁住「不调用 native pick，直接走平台 Factory」。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const dialog = await import('../../.scratch/client/client/project-config/directory-dialog.js')

/** 用假 renderFactorySlot 渲染一次宿主，并记录平台 Factory 的输入。 */
function renderHost() {
  const calls = []
  const html = renderToStaticMarkup(
    createElement(dialog.DirectoryPickerOverlayHost, {
      renderFactorySlot(name, props, options) {
        calls.push({ name, props, options })
        return null
      },
    }),
  )
  return { html, calls }
}

test('★ 目录选择宿主：无请求时不渲染任何东西', () => {
  assert.equal(dialog.directoryPickSnapshot(), undefined)
  const { html, calls } = renderHost()
  assert.equal(html, '')
  assert.equal(calls.length, 0)
})

test('★ 目录选择宿主：请求后打开平台 directory.browser.web，确认路径回传并清理请求', () => {
  const picked = []
  assert.equal(
    dialog.requestDirectoryPick({
      apply(path) {
        picked.push(path)
      },
    }),
    true,
  )
  assert.equal(dialog.requestDirectoryPick({ apply() {} }), false, '已有对话框打开时不叠加第二个请求')
  const { calls } = renderHost()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'directory.browser.web', '走应用内目录浏览器，不调用 native-only 的 remote.pick')
  assert.equal(calls[0].props.open, true)
  assert.equal(calls[0].props.busy, false)
  assert.equal(typeof calls[0].props.onPicked, 'function')
  calls[0].props.onPicked('/Users/me/.jdks/temurin-21')
  assert.deepEqual(picked, ['/Users/me/.jdks/temurin-21'])
  assert.equal(dialog.directoryPickSnapshot(), undefined, '确认后请求被清理，下一次点击可以再开')
  calls[0].props.onPicked('/stale')
  assert.deepEqual(picked, ['/Users/me/.jdks/temurin-21'], '旧对话框的迟到回调不重复生效')
})

test('★ 目录选择宿主：取消静默收尾；错误交给发起方显示可读原因', () => {
  dialog.requestDirectoryPick({ apply() { assert.fail('取消不应写入路径') } })
  let opened = renderHost().calls[0]
  opened.props.onCancel()
  assert.equal(dialog.directoryPickSnapshot(), undefined)

  const errors = []
  dialog.requestDirectoryPick({
    apply() {},
    onError(message) {
      errors.push(message)
    },
  })
  opened = renderHost().calls[0]
  opened.props.onError('目录不可读')
  assert.deepEqual(errors, ['目录不可读'])
  assert.equal(dialog.directoryPickSnapshot(), undefined)
})
