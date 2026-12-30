// Office（Word / Excel / PPT）在**内容区**预览 —— 两轮用户实拍攒出来的守卫。
//
// 第一轮："我点击文件里面的 word 打不开，只显示了一个下载，这个没有兼容官方的吗。"
//   → 我们只渲染文本 / 图片 / 音视频 / PDF，docx 落到 `'binary'` 就只剩一句
//     「二进制文件」+ 下载。
//
// 第二轮（照第一版修完之后）：
//   "为什么是在侧边栏打开，不是中间吗"
//   "并且现在有个很严重问题，侧边栏打开，为什么要开一个分页。"
//   → 把文件甩给平台右栏能看，但位置不对、还把右栏劈成两半。
//
// 现在的形状是"**转换借平台，画在内容区**"：
//   `remote.officeToPdf.render(...)` → PDF 字节 → blob URL → `<iframe>`（浏览器自带阅读器）。
//
// 这条链路跨四个文件（contract 判定 → FileViewer 分支 → OfficePreview 画 → platform 调
// Remote），任何一环断了都会**静默**退回"二进制文件 + 下载"，所以逐环钉住。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8')

const contract = read('../../src/contract.ts')
const viewer = read('../../src/client/view/FileViewer.tsx')
const officePreview = read('../../src/client/view/OfficePreview.tsx')
const platform = read('../../src/client/view/platform.ts')
const panel = read('../../src/client/tree/FilesPanel.tsx')
const index = read('../../src/client/index.tsx')
const bundle = read('../../client/client.js')

const { isOfficeDocument, previewKindOf, OFFICE_EXTENSIONS } = await import('../../lib/contract.js')

test('Office 后缀表和平台能转 PDF 的那几种一致', () => {
  for (const extension of ['doc', 'docx', 'ppt', 'pptx', 'xls']) {
    assert.ok(OFFICE_EXTENSIONS.includes(extension), `后缀表少了 ${extension}`)
  }
  // ★ xlsx / xlsm 不走转换：官方对表格是"浏览器里解析成表格"，
  //   塞进 PDF 链路就会变回一张 54% 的纸（见 sheet-preview.test.mjs）。
  assert.ok(!OFFICE_EXTENSIONS.includes('xlsx'), 'xlsx 又进了 PDF 链路')
  assert.equal(isOfficeDocument('a/b/清单.DOCX'), true)
  assert.equal(isOfficeDocument('清单.pdf'), false, 'PDF 走 media（浏览器原生），不该算 Office')
  assert.equal(isOfficeDocument('清单.xlsx'), false, 'xlsx 走 sheet，不该算 Office')
  assert.equal(isOfficeDocument('Makefile'), false)
})

test('★ previewKindOf 把 Office 判成 `office`，不落到 binary 那条死路', () => {
  assert.equal(previewKindOf('清单.docx'), 'office')
  assert.equal(previewKindOf('报表.XLSX'), 'sheet', 'xlsx 应该是表格预览，不是 PDF 转换')
  assert.equal(previewKindOf('汇报.pptx'), 'office')
  // 判定顺序：Office 必须在 text 的兜底之前。
  assert.ok(
    contract.indexOf("if (isOfficeDocument(name)) return 'office'") < contract.indexOf('return \'text\''),
    'Office 判定跑到兜底后面了 —— docx 会变回「二进制文件」',
  )
})

test('★ 内容区里画：Office 在 FileViewer 里走 OfficePreview，且排在最前', () => {
  assert.ok(
    viewer.includes('<OfficePreview target={target} reloadToken={docReload} />'),
    'FileViewer 没有接 OfficePreview',
  )
  // 必须早于 loading 分支：Office 不读文本字节，不该等那次注定 not-text 的读取。
  assert.ok(
    viewer.indexOf('if (office) return <OfficePreview') < viewer.indexOf("if (render.kind === 'loading')"),
    'Office 分支排在 loading 之后 —— 会先闪一次"载入中"再显示文档',
  )
  // 刷新按钮对 Office 要重新转换（重读字节拿不到新内容）。
  assert.ok(viewer.includes('if (office || sheet) setDocReload'), '刷新按钮没有触发重新转换')
})

test('★ 不再把文件甩给右栏（用户否掉了"在侧边栏打开"和"劈成两半"）', () => {
  assert.ok(
    !panel.includes('openInPlatformPreview'),
    'FilesPanel 又把 Office 交给右栏了 —— 用户要的是中间',
  )
  assert.ok(
    !platform.includes('preferNewPane: true'),
    'platform.ts 又用 preferNewPane 了 —— 那会把右栏劈成两页（用户否掉的就是这个）',
  )
})

test('转换走平台的 Remote，失败有明确出口', () => {
  assert.ok(platform.includes("get('remote.officeToPdf')"), 'platform.ts 没有读平台的转换服务')
  assert.ok(platform.includes("'foreground'"), '转换没有标成前台优先级 —— 会排到后台队列后面')
  assert.ok(platform.includes('OFFICE_PROVIDER_UNAVAILABLE'), '转换服务缺失时没有可识别的标记')
  // 转换服务缺失 ≠ 转换失败：前者给"用平台预览打开"的退路。
  assert.ok(officePreview.includes('openInPlatformPreview'), '转换服务不可用时没有退路按钮')
})

test('★ Result 信封：先判 ok 再取 value（踩过 `office-empty-result`）', () => {
  // 平台这个 Remote 返回的是 `{ ok, value|error }`，不是裸的 `{ data }`。
  // 第一版直接读 `result.data`，屏幕上就是 `devtools-files/office-empty-result`。
  assert.ok(platform.includes('if (!outcome.ok)'), 'platform.ts 没判 Result 的 ok')
  assert.ok(platform.includes('outcome.value'), 'platform.ts 没从 value 里取字节')
  assert.ok(platform.includes('details?.reason'), '失败原因没取出来 —— 界面只能显示英文码')
  // 跨 realm 的字节不能靠 instanceof 判。
  assert.ok(platform.includes('ArrayBuffer.isView'), 'asBytes 少了跨 realm 的判定 —— 会再现"空结果"')
  // 界面要把宿主原因翻译成人话，而不是甩 `document-render/failed`。
  assert.ok(officePreview.includes('FAILURE_KEYS'), '失败原因没有映射到文案')
})

test('blob URL 必须撤销（每打开一个 docx 会漏几 MB）', () => {
  assert.ok(officePreview.includes('URL.createObjectURL('), '没有 blob URL')
  assert.ok(officePreview.includes('URL.revokeObjectURL('), 'blob URL 没有撤销 —— 会漏内存')
})

test('入口装上 / 卸载时清干净', () => {
  assert.ok(index.includes('installOfficePreview('), 'index.tsx 没有装 Office 预览入口')
  assert.ok(index.includes('uninstallOfficePreview('), 'index.tsx 没有卸载入口')
})

test('产物里带着这段逻辑（没被 tree-shaking 掉）', () => {
  assert.ok(bundle.includes('preview.office.loading'), 'bundle 里没有 Office 预览文案')
  assert.ok(bundle.includes('remote.officeToPdf'), 'bundle 里没有调用平台的转换服务')
})
