/**
 * ★ 指针锚定菜单的守卫：不许再出现被宿主删除的 `getAnchorRect`，三处调用点必须用
 * `anchorPoint`，并且把整棵菜单 portal 到 `document.body`。
 *
 * ## 为什么要有这条
 *
 * 这是「编译通过、运行时静默失效」类故障：宿主 DSH 0.2.2-rc.3 的 `Menu` 删除了
 * `getAnchorRect`，**而且不 spread 未知 props** —— 旧代码传进去的 prop 被直接丢掉，
 * 不报错、不警告，菜单退化成锚在 0×0 包裹元素上。更隐蔽的是面板有
 * `contain: size layout paint`：它会让 fixed 后代以面板为包含块，于是菜单整体偏移
 * 到面板左上角。
 *
 * 单测和 typecheck 当时都发现不了，因为仓库按 0.2.1-rc.2 的类型构建。所以这里用
 * **源码审计**兜底（和 `css-namespace` / `design-tokens` / `icons` 同一手法）：
 *
 * 1. `packages/*\/src` 里任何文件提到 `getAnchorRect` 都红 —— 包括注释：注释里写旧
 *    API 是最容易被复制回去的入口（想记录历史就写在票 / ADR / 测试里）；
 * 2. 三处指针锚定的调用点（编辑器 gutter、底部工具窗 / 运行配置行 / 控制台、Git SCM）
 *    必须传 `anchorPoint`，**并且不许传平台的 `portal`**（票 16：portal 列表靠 CSS
 *    anchor positioning 定位，宿主里解析不到锚点时退回 `.portal` 的
 *    `bottom/right: 12px` —— 菜单跑到窗口角落、不在光标旁）；
 * 3. 三处都必须 `createPortal(..., document.body)` —— 只把列表 portal 出去不够，
 *    `Menu` 的锚点包裹元素是 fixed 定位，留在 `contain` 面板里就会被面板原点偏移；
 *    列表本身改为就地绝对定位，所以要给根包裹元素带层级类（否则被底部工作台盖住）；
 * 4. 落点（翻边 / 横向对齐 / 夹取）必须走纯函数，能单测。
 *
 * 怎么证明它真的会红：把任意一个源文件里的 `anchorPoint` 改成 `getAnchorRect`（或
 * 在注释里写一次 `getAnchorRect`、或把 `portal` 加回 `<Menu>`），这条测试立刻失败；
 * 改回即绿。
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
 * Windows 检出的路径用反斜杠，比较 / 报错信息统一归一成 `/`，否则断言消息里会
 * 出现两种分隔符、复制路径去搜还会搜不到。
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
      /* 不是所有目录都是包（exclude 之类）。 */
    }
  }
  return out
}

/** 三处指针锚定的调用点（与票面一致）。 */
const POINTER_MENUS = [
  {
    file: 'packages/base/dsh-ide-files/src/client/editor/run-menu.tsx',
    anchor: /anchorPoint=\{placement\.anchorPoint\}/u,
    placement: /runMenuPlacementOf\(/u,
    rootClass: /className="dsh-files-run-menu-root"/u,
    why: 'gutter ▶ 菜单：坐标来自 request.x/y（event.clientX/clientY）',
  },
  {
    file: 'packages/base/dsh-ide-runs/src/client/pane-menu.tsx',
    anchor: /anchorPoint=\{placement\.anchorPoint\}/u,
    placement: /paneMenuPlacementOf\(/u,
    rootClass: /className="dsh-runs-pane-menu-root"/u,
    why: '底部工具窗 / 运行配置行 / 控制台右键菜单：坐标来自 event.clientX/clientY',
  },
  {
    file: 'packages/base/dsh-ide-git/src/client/scm/ui.tsx',
    anchor: /anchorPoint=\{placement\.anchorPoint\}/u,
    placement: /scmMenuPlacementOf\(/u,
    rootClass: /className="dsh-scm-menu-root"/u,
    why: 'Git SCM 面板 / 提交图右键菜单：坐标来自 event.clientX/clientY',
  },
]

test('★ packages/*/src 里不许再出现被宿主删除的 getAnchorRect', () => {
  const files = sourceFiles()
  // 兜底：正则 / 目录写挂了会"零命中"通过。
  assert.ok(files.length > 40, `扫到的源码太少（${String(files.length)}），目录遍历大概写挂了`)

  const offenders = []
  for (const [file, source] of files) {
    for (const match of source.matchAll(/getAnchorRect/g)) {
      const line = source.slice(0, match.index).split('\n').length
      offenders.push(`${file}:${String(line)}`)
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `宿主 0.2.2-rc.3 的 Menu 已删除 getAnchorRect（且不 spread 未知 props，运行时静默失效）。\n` +
      `指针锚定改用 anchorPoint；要记录历史请写进票 / ADR / 测试，不要写进 src：\n  ${offenders.join('\n  ')}`,
  )
})

test('★ 三处指针锚定的菜单都传 anchorPoint，且整棵菜单 portal 到 document.body', () => {
  for (const { file, anchor, why } of POINTER_MENUS) {
    const source = readFileSync(join(ROOT, file), 'utf8').replaceAll('\r\n', '\n')
    assert.match(source, anchor, `${file}：${why} —— 必须传 anchorPoint`)
    assert.match(
      source,
      /import \{ createPortal \} from 'react-dom'/u,
      `${file}：必须用 createPortal 把菜单挂到 body（contain 面板会偏移 fixed 锚点）`,
    )
    assert.match(
      source,
      /createPortal\([\s\S]*?\n\s+document\.body,/u,
      `${file}：portal 目标必须是 document.body`,
    )
    assert.doesNotMatch(source, /position:\s*'fixed',\s*left:\s*x/u, `${file}：不许再手写 fixed 占位锚点`)
  }
})

/*
 * 票 16：列表不许再走平台的 `portal` 模式。
 *
 * 平台 portal 列表用 CSS anchor positioning（`position-anchor` + `anchor()`）落在
 * 0×0 包裹元素旁；宿主里这条链解析不到锚点时，列表退回 `.portal` 的静态兜底
 * `bottom/right: 12px` —— 就是「右键菜单跑到窗口右上角 / 右下角」。
 *
 * 只看**这一个** `Menu` 的属性列表（`<Menu` 到 `anchorPoint` 之间）：同一个文件里
 * 还有别的 `Menu`（例如 SCM 的「⋯」下拉，它的锚点是真实按钮、必须 portal），
 * 用整文件搜 `portal` 会误伤。
 */
test('★ 三处指针锚定的菜单都不给平台 Menu 传 portal（列表就地绝对定位）', () => {
  for (const { file, anchor } of POINTER_MENUS) {
    const source = readFileSync(join(ROOT, file), 'utf8').replaceAll('\r\n', '\n')
    const at = source.search(anchor)
    assert.ok(at > 0, `${file}：找不到 anchorPoint 调用点`)
    const tagStart = source.lastIndexOf('<Menu', at)
    assert.ok(tagStart >= 0, `${file}：anchorPoint 不在一个 <Menu> 的属性列表里`)
    const props = source.slice(tagStart, source.indexOf('anchorPoint', at))
    assert.doesNotMatch(
      props,
      /(?:^|\n)[ \t]*portal\b/u,
      `${file}：这个 Menu 不许传 portal —— CSS anchor 定位解析不到锚点时会退回视口角落；`
        + '列表应该就地绝对定位在 0×0 包裹元素里（见 dsh-ide-files 的 run-menu.tsx）',
    )
  }
})

test('★ 三处指针锚定的落点都由纯函数算（翻边 / 夹取可单测），菜单根元素带层级类', () => {
  for (const { file, placement, rootClass } of POINTER_MENUS) {
    const source = readFileSync(join(ROOT, file), 'utf8').replaceAll('\r\n', '\n')
    assert.match(source, placement, `${file}：落点必须走纯函数（side / align / 夹取都在那里）`)
    assert.match(
      source,
      rootClass,
      `${file}：菜单根包裹元素要带 className —— 就地渲染的列表没有平台 portal 列表的 z-index: 1100`,
    )
  }
})

test('★ 旧的 0×0 fixed 定位机制（宿主 div / 锚点样式）已经删干净', () => {
  const styles = readFileSync(
    join(ROOT, 'packages/base/dsh-ide-files/src/client/styles.ts'),
    'utf8',
  ).replaceAll('\r\n', '\n')
  assert.doesNotMatch(styles, /\.dsh-files-run-menu-host/u, '0×0 fixed 宿主样式要删掉，别留两套定位')
  assert.doesNotMatch(styles, /\.dsh-files-run-menu-anchor/u, '0×0 fixed 锚点样式要删掉，别留两套定位')
})
