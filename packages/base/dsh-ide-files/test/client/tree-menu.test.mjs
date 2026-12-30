// 文件树右键菜单：对齐 Git 的平台菜单、可取消选中、「在文件夹显示」reveal 行为。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const { filesMenuPlacementOf } = await import('../../.scratch/client/client/tree/menu-placement.js')

const readText = (target) => readFileSync(target, 'utf8')
const contextMenu = readText(new URL('../../src/client/tree/ContextMenu.tsx', import.meta.url))
const fileTree = readText(new URL('../../src/client/tree/FileTree.tsx', import.meta.url))
const filesPanel = readText(new URL('../../src/client/tree/FilesPanel.tsx', import.meta.url))
const styles = readText(new URL('../../src/client/styles.ts', import.meta.url))
const locale = readText(new URL('../../src/client/locale/index.ts', import.meta.url))

/** 视口：1600×1000（"贴右边缘"的阈值是 1600 - 168 = 1432）。 */
const VIEW = { viewportWidth: 1600, viewportHeight: 1000 }

test('★ 文件树右键菜单落点与 Git 面板同口径：下半屏上翻、贴右边缘向左长', () => {
  assert.deepEqual(filesMenuPlacementOf({ x: 400, y: 200, ...VIEW }), {
    anchorPoint: { x: 400, y: 200 },
    side: 'bottom',
    align: 'start',
  })
  const lower = filesMenuPlacementOf({ x: 400, y: 800, ...VIEW })
  assert.equal(lower.side, 'top')
  const edge = filesMenuPlacementOf({ x: 1500, y: 200, ...VIEW })
  assert.equal(edge.align, 'end')
  assert.equal(edge.anchorPoint.x, 1500)
  assert.equal(filesMenuPlacementOf({ x: -5, y: 200, ...VIEW }).anchorPoint.x, 12)
})

test('★ 文件树右键菜单改为平台 Menu（与 Git 菜单同组件），不再自绘按钮样式', () => {
  assert.match(contextMenu, /import \{ Menu, type MenuEntry \} from '@deepseek-ai\/dsh-client-ui-primitives'/)
  assert.match(contextMenu, /<Menu\n\s+open\n\s+anchor=\{<span \/>\}/)
  assert.match(contextMenu, /items=\{toMenuEntries\(items\)\}/)
  assert.match(contextMenu, /icon: item\.icon/, '菜单项的图标要透传给平台 Menu')
  assert.match(contextMenu, /className="dsh-files-menu-root"/)
  assert.match(contextMenu, /\n\s+compact\n/)
  assert.doesNotMatch(styles, /\.dsh-files-menu-item\b/, '旧的自绘菜单条目样式要删掉')
  assert.match(styles, /\.dsh-files-menu-root \{ z-index: 1100; \}/)
})

test('★ 文件树右键菜单每一项都带图标（和 Git 菜单一样）', () => {
  const start = filesPanel.indexOf('const items: MenuItem[] = [')
  const end = filesPanel.indexOf('return items', start)
  assert.ok(start >= 0 && end > start, '没有找到右键菜单条目定义')
  const source = filesPanel.slice(start, end)
  const ids = ['new-file', 'new-folder', 'reveal-in-folder', 'rename', 'copy-path', 'copy-rel', 'download', 'delete', 'expand', 'collapse', 'refresh']
  for (const id of ids) {
    const at = source.indexOf(`id: '${id}'`)
    assert.ok(at >= 0, `菜单项 ${id} 不见了`)
    const next = source.indexOf("id: '", at + `id: '${id}'`.length)
    const block = source.slice(at, next < 0 ? undefined : next)
    assert.match(block, /icon: </, `菜单项 ${id} 缺少图标`)
  }
})

test('★ 选中可以取消：Ctrl/Cmd 加选、点空白、Esc 都会清选区；普通单击仍要打开文件', () => {
  assert.doesNotMatch(
    filesPanel,
    /modifiers\?\.singleClick === true && selectionAfterClick\(tree\.selected, row\.path\)\.toggledOff/,
    '普通单击已选中的文件不能只清选区并提前返回（会表现为点了不打开）',
  )
  assert.match(filesPanel, /if \(modifiers\.shift\) \{[\s\S]*?tree\.select\(row\.path, true\)/)
  assert.match(filesPanel, /openPath\(row\.path, mode\)/)
  assert.match(filesPanel, /tree\.clearSelection\(\)\n\s+tree\.focus\(undefined\)/)
  assert.match(filesPanel, /onClearSelection=\{clearTreeSelection\}/)
  assert.match(fileTree, /case 'Escape': \{\n\s+props\.onClearSelection\?\.\(\)/)
  assert.match(fileTree, /if \(event\.target === host\.current\) props\.onClearSelection\?\.\(\)/)
})

test('★ 文件和目录都叫「在文件夹显示」，且都走 openInHost 的 reveal', () => {
  assert.match(locale, /'tree\.revealInFolder': '在文件夹显示'/)
  assert.doesNotMatch(locale, /'tree\.revealInApp'/, '「用系统默认应用打开」文案要删掉')
  assert.doesNotMatch(locale, /'tree\.openInApp\./, '旧的开应用错误文案要删掉')
  assert.match(filesPanel, /const ok = await openInHost\(absolute, 'reveal'\)/)
  assert.doesNotMatch(filesPanel, /openInHost\([^)]*'open'\)/, '文件不能再交给系统默认应用打开')
  assert.match(filesPanel, /id: 'reveal-in-folder',\n\s+\/\/ 文件和目录都在系统文件管理器里定位[^\n]*\n\s+label: t\('tree\.revealInFolder'\)/)
})
