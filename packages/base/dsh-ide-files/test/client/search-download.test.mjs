// "用户实拍才发现"的回归守卫。
//
//   ① "这个搜索功能没用。"      —— 历史上是：搜索那一支判了 `tree.root === undefined`，
//                                 根一丢就收字不出结果，一句错都不报。现在面板里的
//                                 搜索框整个删掉了，找文件统一走 Ctrl+N 搜索窗，所以
//                                 这里守的是"别再长回来"+ 写操作后搜索窗索引要失效。
//   ② "这个下载有点问题，会在   —— `window.open(..., '_blank')` / `target="_blank"`
//      我们打开一个新浏览器页签"   先开页签，附件头只能让它改去下载，页签留着。
//   ③ 面板头那组按钮            —— 同一类问题：`root === undefined → 整组不渲染`。
//
// 几条的共同点：**功能静默消失**。所以守卫也盯着"依赖关系"，不是盯着像素。
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()
const { triggerDownload } = await import('../../.scratch/client/client/download.js')

const read = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8')

/** 递归收集 `src/client` 下的源码文件。 */
function clientSources() {
  const root = new URL('../../src/client/', import.meta.url)
  const out = []
  const walk = (url, prefix) => {
    for (const entry of readdirSync(url, { withFileTypes: true })) {
      const child = new URL(entry.name, url)
      const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) walk(new URL(`${entry.name}/`, url), name)
      else if (/\.tsx?$/u.test(entry.name)) out.push({ name, text: readFileSync(child, 'utf8') })
    }
  }
  walk(root, '')
  return out
}

const panel = read('../../src/client/tree/FilesPanel.tsx')
const api = read('../../src/client/api.ts')
const download = read('../../src/client/download.ts')
const bundle = read('../../client/client.js')

test('★ 下载：在当前文档里点一个隐藏的 <a>，不开新页签', () => {
  const events = []
  const anchor = {
    href: '',
    rel: '',
    style: {},
    click() {
      events.push('click')
    },
    remove() {
      events.push('remove')
    },
  }
  const realDocument = globalThis.document
  globalThis.document = {
    ...realDocument,
    createElement: () => anchor,
    body: { append: (node) => events.push(`append:${node === anchor ? 'anchor' : 'other'}`) },
  }
  try {
    triggerDownload('/devtools-files/file?session=s1&path=a.md&download=1')
  } finally {
    globalThis.document = realDocument
  }

  assert.equal(anchor.href, '/devtools-files/file?session=s1&path=a.md&download=1')
  // ★ 这三条就是"会不会多一个页签"的分水岭。
  assert.equal(anchor.target, undefined, '给了 target —— 浏览器会开新页签')
  assert.equal(anchor.download, undefined, '给了 download 属性 —— 文件名会退化成 URL 末段')
  assert.deepEqual(events, ['append:anchor', 'click', 'remove'])
})

/** 去掉注释，只留下代码（注释里会**提到**被禁的写法）。 */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '')
}

test('★ 任何下载入口都不许开新页签', () => {
  const sources = clientSources().map((file) => ({ name: file.name, code: stripComments(file.text) }))

  /*
   * `window.open` 只在**打开外部编辑器 / 外部页面**时合法（`open-with.ts`）。
   * 下载用它就会留一个空白页签。
   */
  const opened = sources.filter((file) => file.code.includes('window.open('))
  assert.deepEqual(opened.map((file) => file.name), ['view/open-with.ts'], 'window.open 跑到下载路径上了')

  /*
   * `target="_blank"` 同理：沙箱 HTML 预览的"在新页签打开"是**故意**的
   * （那个页面本来就该在浏览器里看）；其余都在同步下载，开了就是白页签。
   */
  const blanked = sources.filter((file) => file.code.includes('target="_blank"'))
  assert.deepEqual(blanked.map((file) => file.name), ['view/HtmlPreview.tsx'], '这些文件里的 target="_blank" 会多开页签')
  // 产物里也得是"点隐藏 <a>"那套（`_blank` 只剩 open-with / HtmlPreview 那两处合法的）。
  assert.ok(bundle.includes('triggerDownload'), '产物里没有下载助手')

  // 菜单那条走助手，不是手写 URL。
  assert.ok(download.includes('export function triggerDownload'), '助手没了')
  // 右键下载现在走**后台任务**（见 transfers.test.mjs）：大文件才退回浏览器下载，
  // 那时才用 triggerDownload。所以这里只钉"面板不再自己手写下载 URL"。
  assert.ok(!panel.includes('triggerDownload(fileUrl(sessionId, row.path, true))'), '右键下载又绕开后台任务了')
  assert.ok(panel.includes('void downloadFile(row)'), '右键下载没走 downloadFile')
})

test('★ 面板不再自带搜索框：找文件统一走 Ctrl+N 搜索窗', () => {
  /*
   * 面板里曾经有一个「按文件名搜索」的输入框 + 结果列表，和搜索窗是同一件事的
   * 两套实现（用户要求去掉）。守两件事：
   *   1. 它不许长回来 —— 一个面板两套搜索，样式/键盘/结果口径永远在漂；
   *   2. 写操作之后仍要让**搜索窗**那份文件名索引失效，否则"新建完马上 Ctrl+N"
   *      搜不到新文件（索引是按会话缓存的快照，只能等 TTL 过期）。
   */
  assert.ok(!panel.includes('data-files-search-input'), '面板里又出现搜索输入框了')
  assert.ok(!panel.includes('useNameIndex'), '面板又在自己建文件名索引了')
  assert.ok(!panel.includes('dsh-files-search-field'), '面板又画搜索框了')
  assert.ok(!panel.includes('rankCandidates'), '面板又在自己做名字过滤了')
  assert.ok(panel.includes('resetFilesIndex(sessionId)'), '写操作没有失效搜索窗的文件名索引')
})

test('★ 索引重建不能拿旧条目当底稿（否则每个文件会被复制一遍）', () => {
  // 历史坑：重建时拿上一次的条目垫底再 append，同一个文件会出现 2~3 次，
  // 每重建一次翻一倍。现在索引缓存在搜索窗的数据源里（面板不再自建索引）。
  const index = read('../../src/client/search/contributors/files.ts')
  assert.ok(!/let entries: IndexedName\[\] = target\.snapshot/u.test(index), '重建又用旧快照垫底了')
  assert.ok(index.includes('let entries: IndexedName[] = []'), '扫描没有从空数组开始')
})

test('★ `{count}` 这类占位符必须传参，不能靠字符串拼接', () => {
  /*
   * ★ 反过来扫**全客户端**：文案里带 `{占位符}` 的键，不许出现在"不带参"的调用里。
   *   这条抓到过三个漏的：对话框标题（"删除 {count} 个条目"）、二进制预览
   *   （"二进制文件（{size}）"）、分页页脚（"第 {page} 页" 被当成量词用）。
   */
  const locale = read('../../src/client/locale/index.ts')
  const keys = new Set([...locale.matchAll(/'([a-zA-Z][\w.]*)':\s*'[^']*\{\w+\}/gu)].map((m) => m[1]))
  assert.ok(keys.size >= 4, `只扫到 ${String(keys.size)} 个带占位符的键 —— 正则失效了`)
  for (const file of clientSources()) {
    const code = stripComments(file.text)
    for (const key of keys) {
      const bare = new RegExp(`t\\('${key.replace(/\./gu, '\\.')}'\\)`, 'u')
      assert.ok(!bare.test(code), `${file.name}: ${key} 带占位符却没传参`)
    }
  }
})

test('★ 标题栏动作：旧 FileTabActions 已删；根未知时「在应用中打开」是禁用而不是消失', () => {
  // 票 20 / task-26：`view/FileTabActions.tsx` 零生产调用方，已删除（动作按钮由
  // `FileViewer` 自己画；外部编辑器菜单带真实光标行）。这里保留"根未知要禁用"
  // 的行为断言，防止以后有人把失败路径改成"整项消失"。
  assert.ok(
    !existsSync(new URL('../../src/client/view/FileTabActions.tsx', import.meta.url)),
    'FileTabActions 应已删除',
  )
  assert.ok(!panel.includes('<FileTabActions'), '面板头又挂回 FileTabActions 了')
  assert.ok(panel.includes('const absoluteOf = useCallback('), '面板没有统一的绝对路径换算')
  assert.ok(
    panel.includes('absoluteOf(row.path) === undefined'),
    '根未知时没有禁用「在应用中打开」',
  )
})

test('★ 根解析失败要在控制台留下线索（静默降级是最难查的）', () => {
  assert.ok(api.includes('function warnRootFailure'), '没有失败提示')
  assert.ok(api.includes('warnRootFailure(sessionId,'), '失败提示没被调用')
  // 每个会话只报一次，别变成日志流。
  assert.ok(api.includes('const rootWarned = new Set<string>()'), '没有"每个会话一次"的去重')
  assert.ok(api.includes('if (rootWarned.has(sessionId)) return'), '去重判断丢了')
})
