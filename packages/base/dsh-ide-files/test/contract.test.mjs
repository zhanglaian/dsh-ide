// 路径契约的回归。
//
// `splitRelativePath` 是整个插件**唯一的**"用户输入 → 工作区相对路径"入口：
// 树上的点击、搜索结果、Markdown 里的相对链接、对话框里敲的名字，全都从这里过。
// 它漏一个 `..`，写操作就能落到工作区外面。
//
// 这里钉的是**拒绝**的那一半 —— 拒绝逻辑比接受逻辑重要得多：
// 接受错了是功能问题，拒绝漏了是安全问题。
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  FORCE_WRITE,
  OPS_MAX_PATHS,
  baseName,
  dirName,
  isHtml,
  isInlineMedia,
  isJsonl,
  isMarkdown,
  isMermaid,
  joinRelativePath,
  looksTextual,
  normalizeEol,
  previewKindOf,
  mimeOf,
  normalizeListing,
  sameTextIgnoringEol,
  splitParent,
  splitRelativePath,
} from '../lib/contract.js'

// 行尾归一——**文档状态的不变量**，不是格式偏好。
//
// 宿主的 `read` 把 `\r` 留在行尾（Windows 检出即 CRLF），而 CodeMirror 的文档
// 模型只有 LF。两边不对齐时，编辑器会把"载入"当成一次用户改动，于是预览页签
// 一打开就被固定（下一次单击替换不掉）、并且显示假的"未保存"。
// 这里钉住两个纯函数，`test/client/eol.test.mjs` 再用真的 CodeMirror 钉一遍。
test('normalizeEol：CRLF / 单独 CR 都归一成 LF', () => {
  assert.equal(normalizeEol('a\r\nb\r\n'), 'a\nb\n')
  assert.equal(normalizeEol('a\rb'), 'a\nb', '老的 CR 行尾也要认（CodeMirror 认）')
  assert.equal(normalizeEol('a\r\nb\nc'), 'a\nb\nc', '混着也要归一')
  assert.equal(normalizeEol('a\nb\n'), 'a\nb\n', '本来就是 LF 的原样返回')
  assert.equal(normalizeEol(''), '')
  // `\r` 只吃跟 `\n` 相邻的那一个，不能把内容里的 `\r` 也吃掉 ——
  // 这里刻意用"CR 后跟非换行"的形状验证正则只匹配 `\r\n` / 孤立 `\r`。
  assert.equal(normalizeEol('a\r\r\nb'), 'a\n\nb')
})

test('sameTextIgnoringEol：只差行尾 = 同一份文本（不能当成一次改动）', () => {
  assert.equal(sameTextIgnoringEol('a\nb', 'a\r\nb'), true)
  assert.equal(sameTextIgnoringEol('a\nb', 'a\nb'), true)
  assert.equal(sameTextIgnoringEol('a\nb', 'a\nb\n'), false, '多一个换行就是真的改了')
  assert.equal(sameTextIgnoringEol('a\nb', 'a\nc'), false)
  assert.equal(sameTextIgnoringEol('', ''), true)
})

test('splitRelativePath 接受正常的工作区相对路径', () => {
  assert.deepEqual(splitRelativePath('a.txt'), ['a.txt'])
  assert.deepEqual(splitRelativePath('src/a/b.ts'), ['src', 'a', 'b.ts'])
  // 结尾 / 中间的多余分隔符要被吃掉，不是拒绝。
  assert.deepEqual(splitRelativePath('src/a.ts/'), ['src', 'a.ts'])
  assert.deepEqual(splitRelativePath('src//a.ts'), ['src', 'a.ts'])
  // 空串 / `.` = 工作区根。
  assert.deepEqual(splitRelativePath(''), [])
  assert.deepEqual(splitRelativePath('.'), [])
})

test('★ splitRelativePath 拒绝一切逃出工作区的写法', () => {
  // 反斜杠：Windows 上 `..\\..` 也是向上跳，而且 `path.join` 认它。
  for (const bad of ['..', '../a', 'a/../..', 'a/../../b', '..\\a', 'a\\..\\..\\b', './../a']) {
    assert.equal(splitRelativePath(bad), null, `${bad} 应该被拒绝`)
  }
  // ★ 开头的 `/` **也**拒绝。不"宽容地当成相对路径"：宽容意味着
  //   `/etc/passwd` 会被悄悄解释成 `<工作区>/etc/passwd`，用户以为他打开的是
  //   系统文件、其实打开的是另一个；而真正危险的写法（`..`）我们又拒了 ——
  //   一半宽容一半严格是最难排查的组合。
  for (const bad of ['/src/a.ts', '/', 'C:/Windows/system32', 'c:\\windows', '//host/share', '\\\\host\\share']) {
    assert.equal(splitRelativePath(bad), null, `${bad} 应该被拒绝`)
  }
  // NUL：会把底层 fs 调用截断，`a\0.txt` 变成 `a`。
  assert.equal(splitRelativePath('a\u0000.txt'), null)
  // 单个点可以（= 当前目录），但不能靠它往上跳。
  assert.deepEqual(splitRelativePath('./a.ts'), ['a.ts'])
})

test('joinRelativePath 和 splitRelativePath 互逆', () => {
  for (const path of ['a.txt', 'src/a/b.ts', 'x y/z.w']) {
    assert.equal(joinRelativePath(splitRelativePath(path)), path)
  }
  assert.equal(joinRelativePath([]), '')
})

test('splitParent / baseName / dirName 是纯字符串操作，不做规范化', () => {
  assert.deepEqual(splitParent('a/b/c.ts'), { parent: 'a/b', base: 'c.ts' })
  assert.deepEqual(splitParent('c.ts'), { parent: '', base: 'c.ts' })
  assert.equal(splitParent(''), null)
  assert.equal(baseName('a/b/c.ts'), 'c.ts')
  assert.equal(baseName('c.ts'), 'c.ts')
  assert.equal(dirName('a/b/c.ts'), 'a/b')
  assert.equal(dirName('c.ts'), '')
})

test('mimeOf 按扩展名给类型，未知后缀退化成 octet-stream', () => {
  assert.equal(mimeOf('a.png'), 'image/png')
  assert.equal(mimeOf('a.PNG'), 'image/png', '扩展名大小写不该影响')
  assert.equal(mimeOf('a.svg'), 'image/svg+xml')
  assert.equal(mimeOf('a.mp4'), 'video/mp4')
  // ⚠️ `.md` 故意映射成 `text/plain` 而**不是** `text/markdown`：
  //    `/devtools-files/file` 是"把字节吐出来"的通道，浏览器对
  //    `text/markdown` 的处理是"下载"或"显示原文"，两种都不是我们要的
  //    （Markdown 由客户端用平台渲染器画，不走这个 URL）。
  assert.equal(mimeOf('a.md'), 'text/plain; charset=utf-8')
  assert.equal(mimeOf('a.json'), 'application/json; charset=utf-8')
  assert.equal(mimeOf('a.unknownext'), 'application/octet-stream')
  // 没有扩展名 —— 一律 octet-stream，浏览器会下载而不是内联渲染（最安全）。
  assert.equal(mimeOf('Makefile'), 'application/octet-stream')
  // 路径里有点号但文件名没有扩展名：`lastIndexOf('.')` 取的是最后一段。
  assert.equal(mimeOf('dir.d/file'), 'application/octet-stream')
  // ★ SVG 是唯一一种"能执行脚本的图片"，它必须是 image/svg+xml 而不是 text/*
  //    —— routes.ts 靠这个类型给它单独加 CSP。
  assert.match(mimeOf('logo.svg'), /^image\/svg\+xml/)
})

test('分类函数：内联媒体 / HTML / Markdown / 像不像文本', () => {
  assert.ok(isInlineMedia('a.png') && isInlineMedia('a.mp4') && isInlineMedia('a.mp3') && isInlineMedia('a.pdf'))
  assert.ok(!isInlineMedia('a.txt') && !isInlineMedia('a.zip'))
  assert.ok(isHtml('a.html') && isHtml('a.htm'))
  assert.ok(!isHtml('a.txt'))
  assert.ok(isMarkdown('a.md') && isMarkdown('a.markdown'))
  // 已知的二进制后缀必须**不**被当成文本 —— 否则"像文本"的判定会把 zip 读进来。
  for (const name of ['a.zip', 'a.gz', 'a.png', 'a.exe', 'a.woff2', 'a.pdf']) {
    assert.ok(!looksTextual(name), `${name} 不该被当成文本`)
  }
  for (const name of ['a.txt', 'a.ts', 'a.md', 'a.json', 'a.yml', 'a.log', 'Makefile', 'a.sh']) {
    assert.ok(looksTextual(name), `${name} 应该被当成文本`)
  }
})

test('normalizeListing 只做类型归一 + 保序（排序是客户端 tree/model.ts 的事）', () => {
  const listing = normalizeListing(
    [
      { name: 'b.txt', type: 'file' },
      { name: 'a', type: 'directory' },
      { name: 'weird', type: 'symlink' },
    ],
    false,
    'src',
    '/root',
  )
  // ⚠️ 保序，**不**在这里排序。宿主 `list` 给的就是排好的（目录在前、数字感知）；
  // 客户端 `treeEntries` 再排一次是因为它还要把 git 状态色合并进来。
  // 这里若也排序，两处排序规则一旦不同就会出现"点开目录顺序跳一下"。
  assert.deepEqual(
    listing.entries.map((entry) => entry.name),
    ['b.txt', 'a', 'weird'],
  )
  // 平台只保证 file / directory / 其它；第三类一律归成 'other'。
  assert.deepEqual(
    listing.entries.map((entry) => entry.type),
    ['file', 'directory', 'other'],
  )
  assert.equal(listing.path, 'src')
  assert.equal(listing.root, '/root')
  assert.equal(listing.truncated, false)
})

test('normalizeListing 不带 size 时不写这个字段（exactOptionalPropertyTypes）', () => {
  const [withSize, without] = normalizeListing(
    [
      { name: 'a.txt', type: 'file', size: 12 },
      { name: 'b', type: 'directory' },
    ],
    true,
    '',
    '/root',
  ).entries
  assert.equal(withSize.size, 12)
  assert.ok(!('size' in without), '目录没有 size 时不该写出 size: undefined（会让 JSON 线上多一个键）')
})

test('批量上限是两半共用的常量，客户端按它自己分片', () => {
  assert.equal(OPS_MAX_PATHS, 64)
  assert.equal(FORCE_WRITE, '*', '无条件覆盖用的哨兵值，别改成空串（空串是合法版本号的样子）')
})

// ─────────────────────── 预览类型表（用户要求"不要脱离官方太远"） ───────────────────────

test('★ 预览类型表：只有官方自己也会渲染的那几种，其余一律纯文本', () => {
  // 表就是契约。往这里加类型之前先问一句"官方支持它了吗" ——
  // 官方以后支持了新格式，我们最多是"少一个花哨预览"，不会两套渲染器抢地方。
  const table = [
    ['a.md', 'markdown'],
    ['README.markdown', 'markdown'],
    ['doc.mdx', 'markdown'],
    ['flow.mmd', 'mermaid'],
    ['flow.mermaid', 'mermaid'],
    ['trace.jsonl', 'jsonl'],
    ['trace.ndjson', 'jsonl'],
    ['page.html', 'html'],
    ['page.htm', 'html'],
    ['shot.png', 'media'],
    ['clip.mp4', 'media'],
    ['voice.mp3', 'media'],
    ['paper.pdf', 'media'],
    ['icon.svg', 'media'],
    // ↓ 兜底：不认识的、以及"看着像文本但不是特殊预览"的
    ['main.ts', 'text'],
    ['package.json', 'text'],
    ['Dockerfile', 'text'],
    ['archive.zip', 'text'],
    ['binary.bin', 'text'],
    ['no-extension', 'text'],
  ]
  for (const [name, expected] of table) {
    assert.equal(previewKindOf(name), expected, `${name} 应该判成 ${expected}`)
  }
})

test('★ 判定顺序：HTML 先于 media（.svg 是可执行 XML，必须走沙箱那条路）', () => {
  assert.equal(isHtml('x.html'), true)
  assert.equal(isInlineMedia('x.svg'), true, 'svg 算内联媒体')
  assert.equal(previewKindOf('x.html'), 'html', 'html 不能被 media 抢走')
  assert.equal(previewKindOf('x.svg'), 'media')
})

test('预览类型判定对大小写不敏感，且只看扩展名', () => {
  assert.equal(previewKindOf('A.MD'), 'markdown')
  assert.equal(previewKindOf('src/deep/Flow.MMD'), 'mermaid')
  assert.equal(previewKindOf('a.md.bak'), 'text', '只认最后一段扩展名')
  assert.equal(isMermaid('a.mmd'), true)
  assert.equal(isJsonl('a.jsonl'), true)
  assert.equal(isMermaid('a.json'), false)
})
