// Excel（`.xlsx` / `.xlsm`）预览 —— 从"自己画"改成**官方同款栈**。
//
// 三轮用户反馈：
//   ① ".docx 打不开，只显示下载" → 有了 Office 预览；
//   ② "为什么是在侧边栏打开，不是中间吗" → 挪到内容区（当时用转换器转 PDF）；
//   ③ "excel 格式的打开预览不支持，官方不是这样的" → Excel 改成浏览器里解析；
//   ④ "不能选中 excel 里面的单元格，官方的就可以"；
//   ⑤ "尽量靠齐官方，最好可以直接引用，这样后续官方升级了，我们也不需要改什么"。
//
// 第 ⑤ 条落地的结论：官方的 `ExcelBody` 不对外导出（包里只有 `apply`），模块
// 系统也只允许包内相对 chunk，**没法直接 import**。所以改成装官方同版本的
// 同一套库（ExcelJS 解析 + FortuneSheet 渲染），以后官方升级跟着升依赖。
//
// 这里钉住：
//   1. 判定：`.xlsx` 是 `sheet`，`.docx` / `.pptx` / `.xls` 仍是 `office`；
//   2. 映射：ExcelJS 工作簿（值、数字格式、公式、合并、冻结、样式、列宽行高）
//      → FortuneSheet 的 `Sheet`；
//   3. 链路：懒加载分块里跑官方同款组件，主包**不**包含它们；
//   4. 产物：`chunk-sheet.js` + `fortune-sheet.css` 都在，主包仍然轻。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import test from 'node:test'
import ExcelJS from 'exceljs'
import { installDom } from './dom.mjs'

installDom()

const read = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8')

const contractSource = read('../../src/contract.ts')
const viewer = read('../../src/client/view/FileViewer.tsx')
const sheetPreview = read('../../src/client/view/SheetPreview.tsx')
const chunk = read('../../src/client/chunks/sheet.ts')
const converter = read('../../src/client/view/sheet/convert.ts')
const chunkLoader = read('../../src/client/chunk-loader.ts')
const routes = read('../../src/routes.ts')
const tsdown = read('../../tsdown.config.ts')
const styles = read('../../src/client/styles.ts')
const bundle = read('../../client/client.js')
const sheetChunkPath = new URL('../../client/chunk-sheet.js', import.meta.url)
const sheetCssPath = new URL('../../client/fortune-sheet.css', import.meta.url)

const { previewKindOf, isSpreadsheet, SHEET_EXTENSIONS, OFFICE_EXTENSIONS } = await import('../../lib/contract.js')
const { convertWorkbook, MAX_SHEET_BYTES } = await import('../../.scratch/client/client/view/sheet/convert.js')
const { installWorkspaceFiles, uninstallWorkspaceFiles, readBytes } = await import(
  '../../.scratch/client/client/api.js'
)
const { installFilesClient, uninstallFilesClient } = await import(
  '../../.scratch/client/client/remote.js'
)

// ─────────────────────────────── 判定 ───────────────────────────────

test('★ Excel 是 `sheet`，Word / PowerPoint / 老 .xls 才是 `office`', () => {
  assert.equal(previewKindOf('清单.xlsx'), 'sheet')
  assert.equal(previewKindOf('报表.XLSM'), 'sheet')
  assert.equal(previewKindOf('a.xls'), 'office', '.xls 是 BIFF，仍走转换（官方用 SheetJS，我们退一步）')
  assert.equal(previewKindOf('清单.docx'), 'office')
  assert.equal(previewKindOf('汇报.pptx'), 'office')
  assert.equal(previewKindOf('a.csv'), 'text')
  assert.equal(isSpreadsheet('dir/表.XLSX'), true)
  assert.equal(isSpreadsheet('表.xls'), false)
  assert.deepEqual([...SHEET_EXTENSIONS], ['xlsx', 'xlsm'])
  assert.ok(!OFFICE_EXTENSIONS.includes('xlsx'), 'OFFICE_EXTENSIONS 又把 xlsx 收进去了 —— 会变回一张 PDF 纸')
  assert.ok(OFFICE_EXTENSIONS.includes('pptx'), 'PPT 必须留在转换链路里（官方也是转 PDF）')
})

test('判定顺序：表格在 office 之前，且都早于 text 兜底', () => {
  assert.ok(
    contractSource.indexOf("if (isSpreadsheet(name)) return 'sheet'") <
      contractSource.indexOf("if (isOfficeDocument(name)) return 'office'"),
    '表格判定排在 office 后面',
  )
  assert.ok(
    contractSource.indexOf("if (isSpreadsheet(name)) return 'sheet'") < contractSource.indexOf("return 'text'"),
    '表格判定跑到兜底后面了 —— xlsx 会变回「二进制文件」',
  )
})

// ─────────────────────────────── 映射 ───────────────────────────────

/**
 * 造一个带合并、冻结、样式、公式、日期的工作簿。
 *
 * @returns {ExcelJS.Workbook} 工作簿。
 */
function makeWorkbook() {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('数据表')
  sheet.getCell('A1').value = '标题'
  sheet.mergeCells('A1:C1')
  sheet.getCell('B2').value = 1234.5
  sheet.getCell('B2').numFmt = '#,##0.00'
  sheet.getCell('C2').value = new Date(Date.UTC(2023, 2, 15))
  sheet.getCell('C2').numFmt = 'yyyy-mm-dd'
  sheet.getCell('A3').value = { formula: '1+1', result: 2 }
  sheet.getCell('B3').value = true
  sheet.getCell('C3').value = { error: '#DIV/0!' }
  sheet.getCell('A4').value = '粗体'
  sheet.getCell('A4').font = { bold: true, color: { argb: 'FFFF0000' } }
  sheet.getCell('B4').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F5F9' } }
  sheet.getCell('C4').alignment = { horizontal: 'center', wrapText: true }
  sheet.getColumn(1).width = 12
  sheet.getRow(1).height = 30
  sheet.views = [{ state: 'frozen', ySplit: 1, xSplit: 0 }]
  const second = workbook.addWorksheet('第二表')
  second.getCell('A1').value = '只有一格'
  return workbook
}

/**
 * 从映射结果里取一个格子。
 *
 * @param {object} sheet - FortuneSheet 的 Sheet。
 * @param {number} row - 行。
 * @param {number} col - 列。
 * @returns {object | undefined} 单元格。
 */
function cellOf(sheet, row, col) {
  return sheet.celldata.find((entry) => entry.r === row && entry.c === col)?.v
}

test('★ ExcelJS → FortuneSheet：值 / 数字格式 / 公式 / 布尔 / 错误 / 日期', async () => {
  const workbook = makeWorkbook()
  // 走一遍真实的 xlsx 写盘 + 读盘（ExcelJS 的 ZIP/XML 链路也在测试范围内）。
  const buffer = await workbook.xlsx.writeBuffer()
  const reloaded = new ExcelJS.Workbook()
  await reloaded.xlsx.load(buffer)
  const conversion = convertWorkbook(reloaded)

  assert.equal(conversion.sheets.length, 2)
  assert.deepEqual(
    conversion.sheets.map((sheet) => sheet.name),
    ['数据表', '第二表'],
  )
  assert.equal(conversion.sheets[0].status, 1, '第一张表应该是激活页')
  assert.equal(conversion.sheets[1].status, 0)

  const sheet = conversion.sheets[0]
  assert.equal(cellOf(sheet, 0, 0).m, '标题')
  assert.equal(cellOf(sheet, 0, 0).mc?.rs, 1)
  assert.equal(cellOf(sheet, 0, 0).mc?.cs, 3)
  assert.equal(sheet.config.merge['0_0'].cs, 3, '合并区域没进 config.merge')

  const money = cellOf(sheet, 1, 1)
  assert.equal(money.v, 1234.5)
  assert.equal(money.m, '1,234.50', '数字格式没交给 ExcelJS 的 cell.text')
  assert.equal(money.ct.fa, '#,##0.00')

  const date = cellOf(sheet, 1, 2)
  assert.equal(date.m, '2023-03-15')
  assert.equal(date.ct.t, 'd')

  const formula = cellOf(sheet, 2, 0)
  assert.equal(formula.f, '1+1', '公式没进 f')
  assert.equal(formula.v, 2, '公式的缓存结果没进 v')

  assert.equal(cellOf(sheet, 2, 1).v, true)
  assert.equal(cellOf(sheet, 2, 1).ct.t, 'b')
  assert.equal(cellOf(sheet, 2, 2).ct.t, 'e')
  assert.equal(cellOf(sheet, 2, 2).v, '#DIV/0!')

  assert.equal(cellOf(sheet, 3, 0).bl, 1, '加粗没映射')
  assert.equal(cellOf(sheet, 3, 0).fc, '#FF0000', '字体颜色没映射')
  assert.equal(cellOf(sheet, 3, 1).bg, '#F2F5F9', '填充色没映射')
  assert.equal(cellOf(sheet, 3, 2).ht, 0, '水平对齐没映射')
  assert.equal(cellOf(sheet, 3, 2).tb, '2', '自动换行没映射')

  assert.equal(sheet.config.columnlen['0'], 89, '列宽换算（width * 7 + 5）不对')
  assert.equal(sheet.config.rowlen['0'], 40, '行高换算（pt → px）不对')
  assert.deepEqual(sheet.frozen, { type: 'rangeRow', range: { row_focus: 0, column_focus: 0 } })
  assert.equal(conversion.truncated, false)
})

test('上限常量与官方默认值对齐（16 MiB）', () => {
  assert.equal(MAX_SHEET_BYTES, 16 * 1024 * 1024)
})

test('★ readBytes 取的是信封里的 `data`（踩过 DataView 收到普通对象）', async () => {
  uninstallWorkspaceFiles()
  installFilesClient({
    workspaceRoot: async () => ({ ok: true, value: { root: '/ws' } }),
  })
  installWorkspaceFiles({
    readBytes: async () => ({ ok: true, value: { data: new Uint8Array([80, 75, 3, 4]), bytes: 4, eof: true } }),
  })
  const bytes = await readBytes('sess-1', '清单.xlsx', 0, 4)
  assert.ok(bytes instanceof Uint8Array)
  assert.deepEqual([...bytes], [80, 75, 3, 4], 'readBytes 没有把信封里的 data 解出来')

  installWorkspaceFiles({ readBytes: async () => ({ ok: true, value: { nope: 1 } }) })
  await assert.rejects(
    () => readBytes('sess-1', '清单.xlsx', 0, 4),
    (error) => error.code === 'devtools-files/bad-bytes',
  )
  uninstallWorkspaceFiles()
  uninstallFilesClient()
})

// ─────────────────────────────── 接线 ───────────────────────────────

test('★ 内容区里画：表格走 SheetPreview，且排在最前', () => {
  assert.ok(viewer.includes('<SheetPreview target={target} reloadToken={docReload} />'), 'FileViewer 没接 SheetPreview')
  assert.ok(
    viewer.indexOf('if (sheet) return <SheetPreview') < viewer.indexOf("if (render.kind === 'loading')"),
    '表格分支排在 loading 之后 —— 会先闪一次"载入中"',
  )
  assert.ok(viewer.includes('if (office || sheet) setDocReload'), '刷新按钮没有触发表格重新解析')
})

test('★ 官方同款栈：ExcelJS 解析 + FortuneSheet 渲染，都只在懒加载分块里', () => {
  assert.ok(chunk.includes("from 'exceljs'"), '分块没有用 ExcelJS 解析')
  assert.ok(chunk.includes("from '@fortune-sheet/react'"), '分块没有用 FortuneSheet 渲染')
  assert.ok(chunk.includes('allowEdit: false'), 'FortuneSheet 没有按官方设成只读')
  assert.ok(chunk.includes('showFormulaBar: true'), '官方有公式栏，这里没开')
  assert.ok(chunk.includes('showSheetTabs: true'), '官方有工作表标签，这里没开')
  assert.ok(chunk.includes("cellContextMenu: ['copy']"), '官方只给复制菜单，这里没对齐')
  assert.ok(chunk.includes('convertWorkbook('), '分块没有走映射层')
  assert.ok(converter.includes('convertWorkbook'), '映射入口不见了')

  // 主包只拿类型，不拿实现。
  assert.ok(!sheetPreview.includes("from 'exceljs'"), 'SheetPreview 直接把 ExcelJS 拉进主包了')
  assert.ok(!sheetPreview.includes("from '@fortune-sheet/react'"), 'SheetPreview 直接把 FortuneSheet 拉进主包了')
  assert.ok(sheetPreview.includes("useChunk('sheet')"), 'SheetPreview 没有通过分块加载渲染器')
  assert.ok(chunkLoader.includes("sheet: 'chunk-sheet.js'"), '分块加载器没有注册 sheet')

  // 构建配置：这个分块要连 React 一起打（IIFE 里没有 require）。
  assert.ok(tsdown.includes("'src/client/chunks/sheet.ts'"), 'tsdown 没给表格分块加配置')
  assert.ok(tsdown.includes("entryFileNames: 'chunk-sheet.js'"), '分块的产物名不是 chunk-sheet.js')
  assert.ok(tsdown.includes('alwaysBundle: [/.*/]'), '表格分块没有把 React 一起打进去')
})

test('★ 产物：主包不背 ExcelJS/FortuneSheet，分块与样式都在', () => {
  assert.ok(bundle.includes('chunk-sheet.js'), '主包里没有分块加载入口')
  // 阈值随其它编辑器功能（本地历史弹窗等）增长过：HEAD 基线已 ~3.24 MB，
  // 本地历史 + 当前调试增强后 ~3.30 MB。仍留在 3.6 MB 以内，足以拦住把
  // 6 MB 的表格分块（ExcelJS / FortuneSheet）误打进主包。
  assert.ok(bundle.length < 3_600_000, `主包 ${String(bundle.length)} 字节 —— ExcelJS/FortuneSheet 被塞进来了？`)
  assert.ok(existsSync(sheetChunkPath), 'chunk-sheet.js 没构建出来')
  assert.ok(statSync(sheetChunkPath).size > 1_000_000, 'chunk-sheet.js 太小，库可能没打进去')
  const chunkSource = readFileSync(sheetChunkPath, 'utf8')
  assert.ok(chunkSource.includes('__devtoolsFilesChunk__'), '分块没有注册自己')
  assert.ok(chunkSource.includes('fortune-sheet'), '分块里没有 FortuneSheet')
  assert.ok(existsSync(sheetCssPath), 'fortune-sheet.css 没复制到 client/')
  assert.ok(readFileSync(sheetCssPath, 'utf8').includes('.fortune-sheet'), 'fortune-sheet.css 内容不对')
})

test('路由白名单包含表格分块与样式，且按扩展名给 MIME', () => {
  assert.ok(routes.includes("'chunk-sheet.js'"), '路由没放行表格分块')
  assert.ok(routes.includes("'fortune-sheet.css'"), '路由没放行 FortuneSheet 样式')
  assert.ok(routes.includes("name.endsWith('.css')"), 'CSS 没有单独的 Content-Type')
})

test('样式：只留外壳（容器 + 浮层），格子样式交给 FortuneSheet', () => {
  assert.ok(styles.includes('.dsh-files-sheet-host'), '没有给 FortuneSheet 的容器样式')
  assert.ok(styles.includes('.dsh-files-sheet-overlay'), '没有加载/错误浮层样式')
  assert.ok(!styles.includes('.dsh-files-sheet-table'), '自绘表格的样式还在 —— 已经删掉的实现')
})

test('入口装上 / 卸载时清干净（Office 与表格同一套）', () => {
  const index = read('../../src/client/index.tsx')
  assert.ok(index.includes('installOfficePreview('), 'index.tsx 没有装 Office 预览入口')
  assert.ok(index.includes('uninstallOfficePreview('), 'index.tsx 没有卸载入口')
})
