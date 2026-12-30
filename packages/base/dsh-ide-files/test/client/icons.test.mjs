/**
 * files 客户端**图标契约**（票 09）。
 *
 * 失败方式都是静默的：图标退回文本字符 / 自绘 `<svg` 散在组件里 / 文件字形又变回
 * 手画 —— 界面照样能渲染，只是又变成"六套图标"。所以这里守四条：
 *
 * 1. 只有 `view/icons.tsx` 允许出现 `<svg`（平台没有的字形，按 16 网格 / 1.3 描边自绘）；
 * 2. 自绘字形 SSR 出来的宿主元素按 `size` 画正方形，描边 1.3、颜色 `currentColor`；
 * 3. 文件树 / 页签 / 快速打开的文件字形来自平台 `FileTypeIcon`（分类色插画），不是手画；
 * 4. `marker.ts` 往平台页签里注入的关闭图标也取图标模块里的标记串（不在别处手写 svg）。
 *
 * 被测代码是 `tsc` 编译到 `.scratch/client/` 的产物（见 package.json 的 test 脚本）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const icons = await import('../../.scratch/client/client/view/icons.js')

/** 读本包源码。 */
function read(relative) {
  return readFileSync(new URL(`../../src/client/${relative}`, import.meta.url), 'utf8')
}

/** 逐个自绘字形渲染一次。 */
const CUSTOM_ICONS = [
  'IconSave',
  'IconPreview',
  'IconProblems',
  'IconNewFile',
  'IconNewFolder',
  'IconReveal',
  'IconCollapse',
  'IconExpandAll',
]

test('★ 自绘字形按 size 画正方形、16 网格、1.3 描边、currentColor', () => {
  for (const name of CUSTOM_ICONS) {
    const Icon = icons[name]
    assert.equal(typeof Icon, 'function', `view/icons.tsx 没有导出 ${name}`)
    const markup = renderToStaticMarkup(createElement(Icon, { size: 14 }))
    assert.match(markup, /^<svg /, `${name} 必须直接渲染宿主 svg（工具窗契约按这个探头）`)
    assert.match(markup, /width="14"/, `${name} 的 width 必须跟随请求的 size`)
    assert.match(markup, /height="14"/, `${name} 的 height 必须跟随请求的 size`)
    assert.match(markup, /viewBox="0 0 16 16"/, `${name} 必须画在 16 网格上`)
    assert.match(markup, /stroke="currentColor"/, `${name} 的颜色必须来自 currentColor（皮肤契约）`)
    assert.match(markup, /stroke-width="1\.3"/, `${name} 的描边必须是平台 Medium 权重 1.3`)
    assert.doesNotMatch(markup, /#[0-9a-fA-F]{3,8}\b/, `${name} 不许写死颜色`)
  }

  // 不传 size 时退回平台默认 16。
  const fallback = renderToStaticMarkup(createElement(icons.IconSave))
  assert.match(fallback, /width="16"/)
  assert.match(fallback, /height="16"/)
})

test('★ 平台页签关闭图标的标记串住在本模块（marker.ts 不再手写 svg）', () => {
  const markup = icons.CLOSE_ICON_MARKUP
  assert.match(markup, /^<svg width="12" height="12"/, '标记串是 12px 的 svg')
  assert.match(markup, /viewBox="0 0 16 16"/)
  assert.match(markup, /stroke="currentColor"/)
  assert.match(markup, /stroke-width="1\.3"/)
  assert.doesNotMatch(markup, /#[0-9a-fA-F]{3,8}\b/)

  const marker = read('tabs/marker.ts')
  assert.match(marker, /CLOSE_ICON_MARKUP/, 'marker.ts 必须从图标模块取字形')
  assert.doesNotMatch(marker, /<svg/, 'marker.ts 不许手写 svg —— 字形只许住图标模块')
})

test('★ 文件树 / 页签 / 快速打开的文件字形来自平台 FileTypeIcon', () => {
  for (const file of ['tree/FileTree.tsx', 'tabs/FileTabView.tsx', 'search/overlay.tsx']) {
    const source = read(file)
    assert.match(source, /FileTypeIcon/, `${file} 必须用平台 FileTypeIcon 画文件类型`)
    assert.match(source, /<FileTypeIcon path=/, `${file} 的文件字形必须按路径分类`)
    assert.doesNotMatch(source, /<svg/, `${file} 不许再手画文件/箭头/加号 svg`)
  }
  // 目录行的文件夹字形也走平台的 folder 分类（不是手画文件夹）。
  assert.match(read('tree/FileTree.tsx'), /kind="folder"/)
})

test('★ 树与页签的控件字形来自平台图标（展开箭头 / 加号 / 关闭）', () => {
  const tree = read('tree/FileTree.tsx')
  assert.match(tree, /IconChevronRightOutlineMedium/, '树的展开箭头必须用平台 chevron')
  const tabs = read('tabs/FileTabView.tsx')
  assert.match(tabs, /IconPlusOutlineMedium/, '页签条的加号必须用平台图标')
  assert.match(tabs, /IconCloseOutlineMedium/, '页签的关闭必须用平台图标')
})

test('★ 面板头的新建按钮：用自绘字形，并接到同一套新建对话框', () => {
  const panel = read('tree/FilesPanel.tsx')
  // 字形：平台没有"新建文件 / 新建文件夹"（IconProjectAddOutline 是「新增项目」），
  // 这一对住在图标模块里，和定位 / 展开 / 折叠同一规格。
  assert.match(panel, /<IconNewFile size=\{16\} \/>/u, '面板头没有新建文件图标')
  assert.match(panel, /<IconNewFolder size=\{16\} \/>/u, '面板头没有新建文件夹图标')
  // 落点：和右键菜单**同一个** fallbackDir（聚焦目录 / 聚焦文件的父目录 / 根），
  // 弹的也是同一个 PromptDialog —— 两处各写一套就该漂了。
  assert.match(panel, /kind: 'new-file', dir: fallbackDir\(\)/u, '新建文件按钮没走 fallbackDir')
  assert.match(panel, /kind: 'new-folder', dir: fallbackDir\(\)/u, '新建文件夹按钮没走 fallbackDir')
})
