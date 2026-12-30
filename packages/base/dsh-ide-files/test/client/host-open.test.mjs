// **「在应用中打开」能力面的两代 Remote 兼容回归。**
//
// 用户症状：DSH 0.3 的 IDE 面板图标列里「文件」入口不见了。控制台是
// `slot entry crashed in 'devtools.panel.pane': TypeError: face.canOpenWorkspacePath is not a function`
// —— 0.3 把桌面打开能力从 `remote.session` 搬到 `remote.desktopFiles`；旧代码把
// `remote.session` 整个当能力面传进来，FilesPane 挂载时调不到方法，异常抛在 React
// effect 里，整个文件页随之从面板上消失。
//
// 这里钉四件事：
//   1) 0.3 的 session 缺旧方法时不安装能力面，探测不抛；
//   2) 0.3 的 desktopFiles.canOpen/open 被正确适配（`open` 动作用省略 action 表示）；
//   3) 0.2 的 session 旧 API 继续可用；
//   4) 探测或打开失败只收敛成「没有桌面」，不把异常抛给界面。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()
const {
  hostDesktopAvailable,
  hostDesktopFaceOf,
  installHostDesktop,
  loadHostDesktop,
  openInHost,
  uninstallHostDesktop,
} = await import('../../.scratch/client/client/host-open.js')

test.afterEach(() => {
  uninstallHostDesktop()
})

test('★ DSH 0.3 的 remote.session 没有旧方法：不返回能力面，挂载不再抛 TypeError', async () => {
  assert.equal(hostDesktopFaceOf({ session: {} }), undefined)
  assert.equal(
    hostDesktopFaceOf({ session: { canOpenWorkspacePath: 'not-a-function', openWorkspacePath: undefined } }),
    undefined,
  )
  assert.equal(
    hostDesktopFaceOf({
      session: { canOpenWorkspacePath: async () => ({ ok: true, value: true }) },
    }),
    undefined,
    '只缺一个方法也不能当成能力面 —— 调用另一个时还是会炸',
  )
  assert.equal(hostDesktopAvailable(), false)
  await assert.doesNotReject(() => loadHostDesktop())
})

test('★ DSH 0.3 的 remote.desktopFiles.canOpen/open 被适配（open 动作省略 action）', async () => {
  const calls = []
  const remote = {
    desktopFiles: {
      canOpen: async () => ({ ok: true, value: true }),
      open: async (request) => {
        calls.push(request)
        return { ok: true }
      },
    },
    // 0.3 的 session 可能同时存在但没有旧方法；必须优先选 desktopFiles。
    session: {},
  }
  const face = hostDesktopFaceOf(remote)
  assert.ok(face !== undefined, 'desktopFiles 的两个方法都在时必须被识别')
  installHostDesktop(face)
  await loadHostDesktop()
  assert.equal(hostDesktopAvailable(), true)

  assert.equal(await openInHost('/tmp/a.txt'), true)
  assert.equal(await openInHost('/tmp/dir', 'reveal'), true)
  assert.deepEqual(calls, [{ path: '/tmp/a.txt' }, { path: '/tmp/dir', action: 'reveal' }])

  await face.openWorkspacePath({ path: '/tmp/x', action: 'open', application: 'com.test.app' })
  assert.deepEqual(calls.at(-1), { path: '/tmp/x', application: 'com.test.app' })
  await face.openWorkspacePath({ path: '/tmp/y', action: 'reveal', application: 'com.test.app' })
  assert.deepEqual(calls.at(-1), { path: '/tmp/y', action: 'reveal', application: 'com.test.app' })
})

test('★ DSH 0.2 的 remote.session 旧 API 继续可用', async () => {
  const calls = []
  const face = hostDesktopFaceOf({
    session: {
      canOpenWorkspacePath: async () => ({ ok: true, value: true }),
      openWorkspacePath: async (request) => {
        calls.push(request)
        return { ok: true }
      },
    },
  })
  assert.ok(face !== undefined, '旧 session 的两个方法都在时必须继续识别')
  installHostDesktop(face)
  await loadHostDesktop()
  assert.equal(hostDesktopAvailable(), true)
  assert.equal(await openInHost('/tmp/old', 'open'), true)
  assert.deepEqual(calls, [{ path: '/tmp/old', action: 'open' }])
})

test('★ 探测同步抛 / 异步拒绝 / ok:false 都收敛成没有桌面，不抛进 React', async () => {
  installHostDesktop({
    canOpenWorkspacePath: () => {
      throw new Error('sync boom')
    },
    openWorkspacePath: async () => ({ ok: true }),
  })
  await assert.doesNotReject(() => loadHostDesktop())
  assert.equal(hostDesktopAvailable(), false)
  uninstallHostDesktop()

  installHostDesktop({
    canOpenWorkspacePath: async () => {
      throw new Error('async boom')
    },
    openWorkspacePath: async () => ({ ok: true }),
  })
  await loadHostDesktop()
  assert.equal(hostDesktopAvailable(), false)
  uninstallHostDesktop()

  installHostDesktop({
    canOpenWorkspacePath: async () => ({ ok: true, value: false }),
    openWorkspacePath: async () => ({ ok: true }),
  })
  await loadHostDesktop()
  assert.equal(hostDesktopAvailable(), false)
})

test('★ 没有能力面或宿主拒绝打开时 openInHost 返回 false', async () => {
  assert.equal(await openInHost('/tmp/none'), false)
  installHostDesktop({
    canOpenWorkspacePath: async () => ({ ok: true, value: true }),
    openWorkspacePath: async () => {
      throw new Error('host unreachable')
    },
  })
  assert.equal(await openInHost('/tmp/x'), false)
})

test('旧能力面的清理函数不会掀掉后来安装的新能力面', async () => {
  const first = hostDesktopFaceOf({
    desktopFiles: {
      canOpen: async () => ({ ok: true, value: false }),
      open: async () => ({ ok: true }),
    },
  })
  const second = hostDesktopFaceOf({
    desktopFiles: {
      canOpen: async () => ({ ok: true, value: true }),
      open: async () => ({ ok: true }),
    },
  })
  const disposeFirst = installHostDesktop(first)
  installHostDesktop(second)
  disposeFirst()
  await loadHostDesktop()
  assert.equal(hostDesktopAvailable(), true, '第二次安装的能力面必须仍然生效')
})
