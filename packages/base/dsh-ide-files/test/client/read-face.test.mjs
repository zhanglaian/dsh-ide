// **宿主读面（`remote.workspaceFiles`）的接线测试。**
//
// 这块踩过两个**静默**的坑，两个都只会在浏览器里表现为"文件树打不开"，而且
// 一句编译错误都不给：
//
//   ① 服务键写成了 `workspaceFiles`。宿主那半边是靠 `$mount` 把命名空间挂在
//      `remote.*` 下面的，平台自己的文件页签也是 inject `"remote.workspaceFiles"`。
//      名字写错只会永远拿到 `undefined`，界面上一句"读面不可用"——看着像对方
//      没加载，其实是名字写错。
//
//   ② `list()` 的 `path` 传了空串。树的根目录在客户端用 `''` 表示（所有相对
//      路径都以它为准），但宿主回 `gateway/bad-request: path is required`。
//
// 所以这里直接对着编译产物调 `listDirectory` / `workspaceRootOf`，把"发到线上的
// 那个参数到底是什么"钉住。
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()
const {
  installWorkspaceFiles,
  listDirectory,
  readBytes,
  readTextPage,
  statFile,
  watchPath,
  workspaceRootOf,
  workspaceFilesAvailable,
  uninstallWorkspaceFiles,
} = await import('../../.scratch/client/client/api.js')
const { installFilesClient, uninstallFilesClient } = await import('../../.scratch/client/client/remote.js')

/**
 * 造一个记录调用的假命名空间。
 *
 * @param overrides - 覆盖默认实现。
 * @returns `{ face, calls }`。
 */
function fakeFace(overrides = {}) {
  const calls = { list: [], stat: [] }
  const face = {
    list: async (sessionId, location, signal) => {
      calls.list.push({ sessionId, location, signal })
      return { ok: true, value: { entries: [], truncated: false } }
    },
    stat: async (sessionId, location, signal) => {
      calls.stat.push({ sessionId, location, signal })
      return { ok: true, value: { absolutePath: '/ws', version: 'v1', size: 0 } }
    },
    ...overrides,
  }
  return { face, calls }
}

test.beforeEach(() => {
  uninstallWorkspaceFiles()
  uninstallFilesClient()
})

test('★ DSH 0.4：`list` 发 WorkspaceLocation `{ path }` + 绝对路径（根目录不能是空串或 `.`）', async () => {
  const { face, calls } = fakeFace()
  installWorkspaceFiles(face)
  await listDirectory('sess-1', '', '/Users/zhian/codes/dsh-plugins', undefined)
  assert.equal(calls.list.length, 1)
  assert.deepEqual(
    calls.list[0].location,
    { path: '/Users/zhian/codes/dsh-plugins' },
    '0.4.0-alpha.2+ 网关要求第二个参数是 { path }，且路径必须是绝对根',
  )
  assert.equal(calls.list[0].sessionId, 'sess-1', '第一个参数是会话 id（作用域由网关侧查）')
})

test('★ 根还没给时先解析绝对根再 `list`；解析不出来要报错，不能退回 `.`', async () => {
  installFilesClient({
    workspaceRoot: async () => ({ ok: true, value: { root: '/resolved/root' } }),
  })
  const { face, calls } = fakeFace()
  installWorkspaceFiles(face)
  await listDirectory('sess-root-resolve', '', '', undefined)
  assert.deepEqual(calls.list[0].location, { path: '/resolved/root' })

  uninstallFilesClient()
  uninstallWorkspaceFiles()
  installWorkspaceFiles(fakeFace().face)
  await assert.rejects(
    () => listDirectory('sess-root-missing', '', '', undefined),
    (error) => error.code === 'devtools-files/no-workspace-root',
  )
})

test('子目录的相对路径要拼成绝对路径再发（新版不接受相对路径）', async () => {
  const { face, calls } = fakeFace()
  installWorkspaceFiles(face)
  await listDirectory('sess-1', 'packages/base/dsh-ide-files/src', '/ws', undefined)
  assert.deepEqual(calls.list[0].location, { path: '/ws/packages/base/dsh-ide-files/src' })
})

test('★ 旧宿主（<= 0.4.0-alpha.1）仍发裸路径字符串 —— 按 __DSH_BOOT__ 版本兼容', async () => {
  const original = globalThis.window.__DSH_BOOT__
  globalThis.window.__DSH_BOOT__ = { release: { version: '0.4.0-alpha.1' } }
  try {
    const { face, calls } = fakeFace()
    installWorkspaceFiles(face)
    await listDirectory('sess-legacy', 'src', '/ws', undefined)
    assert.equal(calls.list[0].location, '/ws/src', '旧版第二个参数是路径字符串（绝对路径同样接受）')
  } finally {
    if (original === undefined) delete globalThis.window.__DSH_BOOT__
    else globalThis.window.__DSH_BOOT__ = original
  }
})

test('★ 新版协议：read / readBytes / stat / changes 全部发 WorkspaceLocation + 绝对路径', async () => {
  delete globalThis.window.__DSH_BOOT__
  installFilesClient({
    workspaceRoot: async () => ({ ok: true, value: { root: '/ws' } }),
  })
  const calls = { read: [], readBytes: [], stat: [], changes: [] }
  const handle = { marker: 'changes-handle' }
  installWorkspaceFiles({
    read: async (sessionId, location, range) => {
      calls.read.push({ sessionId, location })
      return {
        ok: true,
        value: { offset: range.offset, limit: range.limit, text: '', lines: 0, eof: true, absolutePath: '/ws/a.txt', version: 'v1', bytes: 0 },
      }
    },
    readBytes: async (sessionId, location, options) => {
      calls.readBytes.push({ sessionId, location, options })
      return { ok: true, value: { data: new Uint8Array([1, 2]), bytes: 2, eof: true } }
    },
    stat: async (sessionId, location) => {
      calls.stat.push({ sessionId, location })
      return { ok: true, value: { absolutePath: '/ws/a.txt', version: 'v1', bytes: 2 } }
    },
    changes: async (sessionId, location, signal) => {
      calls.changes.push({ sessionId, location, signal })
      return handle
    },
  })

  await readTextPage('sess-wire', 'a.txt', 1, 10, undefined)
  assert.deepEqual(calls.read[0].location, { path: '/ws/a.txt' })
  assert.deepEqual([...(await readBytes('sess-wire', 'a.txt', 0, 2, undefined))], [1, 2])
  assert.deepEqual(calls.readBytes[0].location, { path: '/ws/a.txt' })
  assert.deepEqual(calls.readBytes[0].options, { range: { offset: 0, length: 2 } })
  const info = await statFile('sess-wire', 'a.txt', undefined)
  assert.equal(info.absolutePath, '/ws/a.txt')
  assert.deepEqual(calls.stat[0].location, { path: '/ws/a.txt' })
  const controller = new AbortController()
  const returned = await watchPath('sess-wire', 'a.txt', controller.signal)
  assert.equal(returned, handle)
  assert.deepEqual(calls.changes[0].location, { path: '/ws/a.txt' })
  assert.equal(calls.changes[0].signal, controller.signal)
})

test('★ 旧宿主下 read / readBytes / stat / changes 仍发裸绝对路径字符串', async () => {
  const original = globalThis.window.__DSH_BOOT__
  globalThis.window.__DSH_BOOT__ = { release: { version: '0.4.0-alpha.1' } }
  try {
    installFilesClient({
      workspaceRoot: async () => ({ ok: true, value: { root: '/ws' } }),
    })
    const calls = { read: [], readBytes: [], stat: [], changes: [] }
    const handle = { marker: 'old-changes-handle' }
    installWorkspaceFiles({
      read: async (sessionId, location, range) => {
        calls.read.push({ sessionId, location })
        return {
          ok: true,
          value: { offset: range.offset, limit: range.limit, text: '', lines: 0, eof: true, absolutePath: '/ws/a.txt', version: 'v1', bytes: 0 },
        }
      },
      readBytes: async (sessionId, location) => {
        calls.readBytes.push({ sessionId, location })
        return { ok: true, value: { data: new Uint8Array([3]), bytes: 1, eof: true } }
      },
      stat: async (sessionId, location) => {
        calls.stat.push({ sessionId, location })
        return { ok: true, value: { absolutePath: '/ws/a.txt', version: 'v1', bytes: 1 } }
      },
      changes: async (sessionId, location) => {
        calls.changes.push({ sessionId, location })
        return handle
      },
    })

    await readTextPage('sess-old', 'a.txt', 1, 10, undefined)
    await readBytes('sess-old', 'a.txt', 0, 1, undefined)
    await statFile('sess-old', 'a.txt', undefined)
    assert.equal(await watchPath('sess-old', 'a.txt', new AbortController().signal), handle)
    assert.equal(calls.read[0].location, '/ws/a.txt')
    assert.equal(calls.readBytes[0].location, '/ws/a.txt')
    assert.equal(calls.stat[0].location, '/ws/a.txt')
    assert.equal(calls.changes[0].location, '/ws/a.txt')
  } finally {
    if (original === undefined) delete globalThis.window.__DSH_BOOT__
    else globalThis.window.__DSH_BOOT__ = original
  }
})

test('★ 路径拼接：绝对路径原样、根归零、Windows / UNC / 尾斜杠', async () => {
  delete globalThis.window.__DSH_BOOT__
  const { face, calls } = fakeFace()
  installWorkspaceFiles(face)
  const cases = [
    ['/abs/file.ts', '/ws', '/abs/file.ts'],
    ['', '/ws', '/ws'],
    ['.', '/ws/', '/ws/'],
    ['./src/a.ts', '/ws', '/ws/src/a.ts'],
    ['src/a.ts', '/ws/', '/ws/src/a.ts'],
    ['src/a.ts', 'C:\\work\\proj\\', 'C:\\work\\proj\\src\\a.ts'],
    ['src/a.ts', '\\\\server\\share', '\\\\server\\share\\src\\a.ts'],
  ]
  for (const [path, root] of cases) {
    await listDirectory('sess-path', path, root, undefined)
  }
  assert.deepEqual(
    calls.list.map((call) => call.location.path),
    cases.map(([, , expected]) => expected),
  )
})

test('★ 协议版本边界：alpha.2 起用对象，更早用字符串，rc 视为新版', async () => {
  const original = globalThis.window.__DSH_BOOT__
  const { face, calls } = fakeFace()
  installWorkspaceFiles(face)
  try {
    const versions = ['0.3.0-rc.4', '0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-alpha.10', '0.4.0-rc.1', '0.4.0']
    for (const version of versions) {
      globalThis.window.__DSH_BOOT__ = { release: { version } }
      await listDirectory('sess-version', '', '/ws', undefined)
    }
    // 没有 boot 清单（SSR / 测试 / 未知环境）时按当前新版协议发送。
    delete globalThis.window.__DSH_BOOT__
    await listDirectory('sess-version', '', '/ws', undefined)
    assert.deepEqual(
      calls.list.map((call) => typeof call.location),
      ['string', 'string', 'object', 'object', 'object', 'object', 'object'],
    )
  } finally {
    if (original === undefined) delete globalThis.window.__DSH_BOOT__
    else globalThis.window.__DSH_BOOT__ = original
  }
})

test('★ 读面缺席时要抛带码的错，而不是 `undefined.list`（界面靠这个码给原因）', async () => {
  assert.equal(workspaceFilesAvailable(), false)
  await assert.rejects(
    () => listDirectory('sess-1', '', '/ws', undefined),
    (error) => {
      assert.equal(error.code, 'devtools-files/no-read-service')
      return true
    },
  )
})

test('★ `workspaceRootOf` 走自己的命名空间 —— 客户端**算不出**绝对根', async () => {
  // 曾经想用 `workspaceFiles.stat(sessionId, '')` 蒙一个根：`stat` 报的是"一个
  // **普通文件**的身份"，工作区根是目录，它不接受。于是 `root` 永远 undefined，
  // 树列得出来但**点文件没有任何反应**。根只能由宿主给。
  let asked
  installFilesClient({
    workspaceRoot: async (sessionId) => {
      asked = sessionId
      return { ok: true, value: { root: '/Users/zhian/codes/dsh-plugins' } }
    },
  })
  assert.equal(await workspaceRootOf('sess-1', undefined), '/Users/zhian/codes/dsh-plugins')
  assert.equal(asked, 'sess-1', '第一个参数是会话 id（网关侧换成 { sessionId, workspaceRoot }）')
})

test('写面缺席或宿主拒绝时 `workspaceRootOf` 返回 undefined（不抛）', async () => {
  // ① 调用面还没挂上。
  assert.equal(await workspaceRootOf('sess-1', undefined), undefined)

  // ② 宿主拒绝（例如那一行插件没加载）。
  installFilesClient({
    workspaceRoot: async () => ({ ok: false, error: { code: 'gateway/internal', message: 'nope' } }),
  })
  assert.equal(await workspaceRootOf('sess-1', undefined), undefined)

  // ③ 调用直接抛（传输层断了）。
  installFilesClient({
    workspaceRoot: async () => {
      throw new Error('transport down')
    },
  })
  assert.equal(await workspaceRootOf('sess-1', undefined), undefined)
})

test('★ `read` 的 offset 是**行号、从 1 开始** —— 从 0 开始只会得到"打不开，重试"', async () => {
  // 宿主契约：`WorkspaceFileRange.offset` = "First line of the page. Defaults to 1."
  // 传 0 会被回 `gateway/bad-request: offset must be a safe integer of at least 1`。
  // 这个错在界面上就是一句英文错误 + 一个重试按钮，很容易被当成"读面坏了"。
  const { installWorkspaceFiles, readTextPage } = await import('../../.scratch/client/client/api.js')
  let seen
  installFilesClient({
    workspaceRoot: async () => ({ ok: true, value: { root: '/ws' } }),
  })
  installWorkspaceFiles({
    read: async (_sessionId, location, range) => {
      seen = { location, range }
      return { ok: true, value: { offset: range.offset, limit: range.limit, text: '', lines: 0, eof: true, absolutePath: '/ws/f', version: 'v1', bytes: 0 } }
    },
  })
  await readTextPage('sess-read', 'a.txt', 1, 200, undefined)
  assert.deepEqual(seen.location, { path: '/ws/a.txt' }, 'read 也走 WorkspaceLocation + 绝对路径')
  assert.deepEqual(seen.range, { offset: 1, limit: 200 })

  // 调用点不许从 0 起（两个分页入口都算）。
  const doc = readFileSync(new URL('../../src/client/view/document.ts', import.meta.url), 'utf8')
  assert.match(doc, /let offset = 1\b/, 'document.ts 的读取游标必须从第 1 行开始')
  const paged = readFileSync(new URL('../../src/client/view/PagedPreview.tsx', import.meta.url), 'utf8')
  assert.match(paged, /useRef\(1\)/, 'PagedPreview 的游标必须从第 1 行开始')
  assert.match(paged, /cursor\.current = 1\b/, '换文件时游标也要重置成 1，不是 0')
})

// ── 图标：页签动作按钮不许用**文本字符**当图标 ─────────────────────────────

test('★ 动作按钮必须是矢量图标，不许拿文本字符顶（⧉ / ✓ / ⌘）', () => {
  // 票 20 / task-26 清理：旧的 `view/FileTabActions.tsx` 已删除（零生产调用方；
  // 动作按钮由 `FileViewer` 自己画）。图标契约仍然由 `FileViewer` + `icons.tsx` 守。
  assert.ok(
    !existsSync(new URL('../../src/client/view/FileTabActions.tsx', import.meta.url)),
    'FileTabActions 应已删除（无生产调用方）',
  )
  const viewer = readFileSync(new URL('../../src/client/view/FileViewer.tsx', import.meta.url), 'utf8')
  const icons = readFileSync(new URL('../../src/client/view/icons.tsx', import.meta.url), 'utf8')

  // 外部编辑器菜单用**平台图标**；不许再用文本字符当图标。
  assert.doesNotMatch(viewer, /'⧉'|'✓'|>⌘</, '不许再用文本字符当图标')
  assert.match(viewer, /IconRightUpOutlineMedium/, '打开方式 = 平台图标（右上斜箭头）')
  assert.match(viewer, /IconRefreshOutlineMedium/, '重载 = 平台刷新图标')
  assert.match(viewer, /IconCloseOutlineMedium/, '关闭 = 平台叉')
  // 动作按钮里**不许再内联 svg**：官方有的一律 platform，平台没有的住 icons 模块。
  assert.doesNotMatch(viewer, /<svg/, '动作按钮不许内联 svg（图标走平台/图标模块）')

  // 自绘字形住在 `view/icons.tsx`（票 09 允许的图标模块），与平台 Medium 同规格；
  // 颜色只来自 currentColor（皮肤契约不许写死色值）。
  assert.match(icons, /viewBox="0 0 16 16"/)
  assert.match(icons, /stroke="currentColor"/)
  assert.match(icons, /strokeWidth="1\.3"/, '自绘描边必须是平台 Medium 权重 1.3')
  assert.doesNotMatch(icons, /#[0-9a-fA-F]{3,8}\b/, '不许写死颜色')
  assert.match(icons, /IconSave/, '保存字形（平台没有等价物）仍住在图标模块')
  assert.match(icons, /IconPreview/, '预览（眼睛）字形仍住在图标模块')

  // 容器要能居中放矢量图标。
  const styles = readFileSync(new URL('../../src/client/styles.ts', import.meta.url), 'utf8')
  assert.match(styles, /\.dsh-files-icon\s*\{[^}]*display: inline-flex[^}]*align-items: center/, '按钮容器是居中的 inline-flex')
})
