/**
 * ★ 插件自己的浮层必须 portal 到 `document.body` —— 否则会被底部工作台盖住。
 *
 * ## 为什么要有这条
 *
 * 用户实拍：控制台（底部工作台）打开时，「新建文件夹」只压暗了编辑器，控制台那块
 * 原样亮着；`Ctrl+N` 搜索窗、「关有未保存改动的页签」同理。根因不是 `z-index`
 * 写得不够大，而是**写在了错误的层叠上下文里**：
 *
 * - `.dsh-wb-host` 是 `position: fixed; z-index: 25` 的宿主层，面板本身 40；
 * - 文件面板住在宿主右栏里，右栏自己是一个层级远低于 25 的上下文；
 * - `shell.overlay` 渲染在 `.overlayLayer`（`z-index: 20`）里，同样低于 25。
 *
 * 于是 `fixed; inset: 0; z-index: 1000` 的遮罩只在**自己那一格**里称王，整棵子树
 * 仍然排在工作台下面 —— 编译通过、类型通过、单测通过，只有真跑起来才看得见。
 *
 * 所以规则是：**全屏浮层的根节点必须 `createPortal(..., document.body)`**（平台
 * `Modal` 内部就是这么做的，见 ADR-0009），层级拿回根上下文比。`SearchView` 这类
 * 纯视图例外：它要被 `renderToStaticMarkup` 直接渲染（服务端不支持 portal），
 * portal 由挂载它的那层入口负责。
 *
 * 怎么证明它会红：把任意一处 `createPortal(...)` 改回就地 `return <div className="…backdrop">`，
 * 这条测试立刻失败。
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { PACKAGES } from './packages.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/**
 * 递归收集 `packages/<pkg>/src` 下的源码文件。
 *
 * @returns 仓库相对路径（`/` 分隔）与内容的列表。
 */
function sourceFiles() {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === 'dist') continue
      const path = join(dir, entry)
      if (statSync(path).isDirectory()) walk(path)
      else if (/\.(?:tsx?|mjs|js)$/.test(entry)) {
        out.push([relative(ROOT, path).replaceAll('\\', '/'), readFileSync(path, 'utf8')])
      }
    }
  }
  for (const pkg of PACKAGES) {
    const src = join(ROOT, 'packages', pkg.path, 'src')
    try {
      if (statSync(src).isDirectory()) walk(src)
    } catch {
      /* 不是所有目录都是包。 */
    }
  }
  return out
}

/** 渲染全屏背板 = 这是一个"盖住整个窗口"的浮层。 */
const RENDERS_BACKDROP = /className="[^"]*backdrop[^"]*"/u
/** 平台 Modal（内部 portal 到 body + 框架级遮罩）。 */
const USES_PLATFORM_MODAL = /import \{[^}]*\bModal\b[^}]*\} from '@deepseek-ai\/dsh-client-ui-primitives'/u
/**
 * 自己 portal 到 body：单行 / 多行都算，窗口按最长的那个 JSX 块给足。
 * 窗口有上限是为了别让"另一处 createPortal 的目标"顶上来当证据。
 */
const PORTS_TO_BODY = /createPortal\([\s\S]{0,4000}?\bdocument\.body\b/u

test('★ 每处全屏背板都必须 portal 到 document.body（或被平台 Modal 接管）', () => {
  const files = sourceFiles().filter(([file]) => file.endsWith('.tsx'))
  // 兜底：目录遍历写挂时会"零命中"通过。
  assert.ok(files.length > 40, `扫到的 tsx 太少（${String(files.length)}），目录遍历大概写挂了`)

  const offenders = []
  for (const [file, source] of files) {
    if (!RENDERS_BACKDROP.test(source)) continue
    if (PORTS_TO_BODY.test(source)) continue
    // 纯视图（SSR 可测）不自己 portal：它的入口负责，入口会被下面这轮扫到。
    offenders.push(file)
  }
  assert.deepEqual(
    offenders,
    [],
    '这些文件画了全屏背板却没有 createPortal 到 document.body —— 就地渲染的 fixed 层级\n' +
      '只在最近的层叠上下文里比大小，会被底部工作台（.dsh-wb-host z-index: 25 / 面板 40）盖住：\n  ' +
      offenders.join('\n  '),
  )
})

/** 已确认的四处浮层：谁挂载、怎么挂载。 */
const OVERLAYS = [
  {
    file: 'packages/base/dsh-ide-files/src/client/tree/Dialogs.tsx',
    why: '新建文件 / 新建文件夹 / 重命名 / 删除确认（文件面板住在宿主右栏里）',
  },
  {
    file: 'packages/base/dsh-ide-files/src/client/search/overlay.tsx',
    why: '搜索窗 Ctrl+N / 双击 Shift（挂在 shell.overlay，那是 z-index: 20 的上下文）',
  },
  {
    file: 'packages/base/dsh-ide-files/src/client/tree/ContextMenu.tsx',
    why: '文件树右键菜单（菜单必须永远在最上层）',
  },
  {
    file: 'packages/base/dsh-ide-files/src/client/tabs/UnsavedCloseDialog.tsx',
    why: '关有未保存改动的页签',
  },
]

test('★ 文件组的四处浮层都走平台 Modal 或 portal 到 body', () => {
  for (const { file, why } of OVERLAYS) {
    const source = readFileSync(join(ROOT, file), 'utf8').replaceAll('\r\n', '\n')
    const ported = PORTS_TO_BODY.test(source)
    const modal = USES_PLATFORM_MODAL.test(source)
    assert.ok(
      ported || modal,
      `${file}：${why} —— 必须 createPortal 到 document.body 或改走平台 Modal（ADR-0009）；\n` +
        '  自绘 fixed 遮罩会被底部工作台盖住（用户实拍：控制台那块没被压暗）',
    )
  }
})

test('★ 文件树的输入 / 确认对话框不再自绘遮罩，也不自己抢焦点', () => {
  const source = readFileSync(join(ROOT, OVERLAYS[0].file), 'utf8').replaceAll('\r\n', '\n')
  assert.doesNotMatch(
    source,
    /dsh-files-dialog-backdrop/u,
    '回到自绘 fixed 遮罩就是回到被控制台盖住的那个 bug —— 用平台 Modal 的遮罩',
  )
  assert.doesNotMatch(
    source,
    /window\.addEventListener\('keydown'/u,
    'Esc / Tab / 焦点归还由平台的 useModalLayer 负责，别再手写一遍（两份会互相抢按键）',
  )
  assert.match(
    source,
    /data-modal-autofocus/u,
    '初始焦点要用平台约定 data-modal-autofocus（React autoFocus 会绕开焦点归还）',
  )
})
