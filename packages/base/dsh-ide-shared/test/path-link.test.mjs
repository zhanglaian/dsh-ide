/**
 * `path:line[:col]` 解析（票 18 / D-B4-4）。
 *
 * 终端与控制台共用这一份实现；这里钉的是**误认/漏认**两个方向：
 * - 认错：URL、时间、`key: value` 变成"点了跳不过去"的假链接；
 * - 漏认：Windows 盘符、带空格路径、Java 栈帧、Markdown `#L24`。
 * 外加「非工作区路径」判定（绝对路径越界 / `..` 逃逸）。
 */
import assert from 'node:assert/strict'
import {
  absolutePathOfFileUri,
  baseNameOfPath,
  fileLinksIn,
  lineFromFragment,
  normalizePath,
  outsideWorkspaceMessage,
  parseFileLink,
  workspaceRelativeOf,
} from '../lib/path-link.js'

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param {string} name - 断言名。
 * @param {() => unknown} fn - 断言体。
 */
function check(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

// ───────────────────────── 基本形状 ─────────────────────────
check('相对路径 + 行号：src/Foo.java:42', () => {
  const link = parseFileLink('src/Foo.java:42')
  assert.equal(link.path, 'src/Foo.java')
  assert.equal(link.line, 42)
  assert.equal(link.column, undefined)
})

check('只有文件名 + 行号：Foo.java:42', () => {
  assert.deepEqual(parseFileLink('Foo.java:42'), { path: 'Foo.java', line: 42, raw: 'Foo.java:42' })
})

check('行 + 列：Foo.java:42:7', () => {
  const link = parseFileLink('Foo.java:42:7')
  assert.equal(link.line, 42)
  assert.equal(link.column, 7)
})

check('无行号的文件路径**不是**链接（不猜）', () => {
  assert.equal(parseFileLink('Foo.java'), undefined)
  assert.equal(parseFileLink('src/main/Foo.java'), undefined)
})

check('Windows 盘符 + 反斜杠：C:\\work\\shop\\Foo.java:42', () => {
  const link = parseFileLink('C:\\work\\shop\\Foo.java:42')
  assert.equal(link.path, 'C:\\work\\shop\\Foo.java')
  assert.equal(link.line, 42)
})

check('绝对 POSIX：/work/shop/Foo.java:42', () => {
  assert.equal(parseFileLink('/work/shop/Foo.java:42').path, '/work/shop/Foo.java')
})

// ───────────────────────── 不误认 ─────────────────────────
check('URL 不是本地文件（https://x:443 / file 协议）', () => {
  assert.equal(parseFileLink('https://x:443'), undefined)
  assert.equal(parseFileLink('file:///a/b.java:1'), undefined)
  assert.deepEqual(fileLinksIn('see https://example.com/a:1 for details'), [])
})

check('时间不是链接（12:34 / 12:34:56）', () => {
  assert.equal(parseFileLink('12:34'), undefined)
  assert.equal(parseFileLink('12:34:56'), undefined)
})

check('`key: value` 这类冒号对不是链接', () => {
  assert.equal(parseFileLink('Error: something failed'), undefined)
  assert.equal(parseFileLink('at: 1'), undefined)
  assert.equal(parseFileLink('foo:1'), undefined, '没有扩展名/目录分隔符的裸名字不认')
})

// ───────────────────────── 空格 / 括号 / 引号 ─────────────────────────
check('★ 引号包住的带空格路径', () => {
  const links = fileLinksIn('open "/work/my project/Foo.java:42" now')
  assert.equal(links.length, 1)
  assert.equal(links[0].path, '/work/my project/Foo.java')
  assert.equal(links[0].line, 42)
})

check('★ Java 栈帧：括号里的 Foo.java:42', () => {
  const links = fileLinksIn('    at com.shop.Foo.main(Foo.java:42)')
  assert.equal(links.length, 1)
  assert.equal(links[0].path, 'Foo.java')
  assert.equal(links[0].line, 42)
})

check('两侧方括号/尖括号也剥掉', () => {
  assert.equal(parseFileLink('[src/Foo.java:42]').path, 'src/Foo.java')
  assert.equal(parseFileLink('<src/Foo.java:42>').path, 'src/Foo.java')
})

check('行尾标点不粘进路径', () => {
  const links = fileLinksIn('failed at src/Foo.java:42, retrying')
  assert.equal(links.length, 1)
  assert.equal(links[0].line, 42)
})

check('一行里多个链接（按出现顺序）', () => {
  const links = fileLinksIn('src/A.java:1 and src/B.java:2:3')
  assert.deepEqual(links.map((link) => [link.path, link.line, link.column]), [
    ['src/A.java', 1, undefined],
    ['src/B.java', 2, 3],
  ])
})

check('ANSI 颜色清掉后仍能解析（终端实际场景）', () => {
  const links = fileLinksIn('\u001b[31mERROR src/Foo.java:42\u001b[0m')
  assert.equal(links.length, 1)
  assert.equal(links[0].line, 42)
})

// ───────────────────────── #L24 fragment ─────────────────────────
check('★ 从 fragment 取行号：#L24 / #L24-L30 / #24', () => {
  assert.equal(lineFromFragment('#L24'), 24)
  assert.equal(lineFromFragment('#L24-L30'), 24)
  assert.equal(lineFromFragment('#24'), 24)
  assert.equal(lineFromFragment('L24'), 24)
  assert.equal(lineFromFragment('https://x/a.md#L24'), 24)
})

check('fragment 解析不出行号时 undefined（不猜）', () => {
  assert.equal(lineFromFragment(''), undefined)
  assert.equal(lineFromFragment('#readme'), undefined)
  assert.equal(lineFromFragment('#L0'), undefined)
  assert.equal(lineFromFragment('#L-3'), undefined)
})

// ───────────────────────── 工作区判定 ─────────────────────────
const ROOT = '/work/shop'

check('相对路径按工作区根解析', () => {
  assert.equal(workspaceRelativeOf(ROOT, 'src/Foo.java'), 'src/Foo.java')
  assert.equal(workspaceRelativeOf(ROOT, './src/Foo.java'), 'src/Foo.java')
  assert.equal(workspaceRelativeOf(ROOT, 'src/../src/Foo.java'), 'src/Foo.java')
})

check('绝对路径在工作区内 → 相对路径', () => {
  assert.equal(workspaceRelativeOf(ROOT, '/work/shop/src/Foo.java'), 'src/Foo.java')
  assert.equal(workspaceRelativeOf('/work/shop/', '/work/shop/a/b.java'), 'a/b.java')
})

check('★ 工作区外的绝对路径 → undefined（不打开）', () => {
  assert.equal(workspaceRelativeOf(ROOT, '/etc/passwd'), undefined)
  assert.equal(workspaceRelativeOf(ROOT, '/work/shop2/Foo.java'), undefined, '目录边界不能靠字符串前缀误判')
  assert.equal(workspaceRelativeOf(ROOT, '/work/other/Foo.java'), undefined)
})

check('★ `..` 逃出工作区 → undefined', () => {
  assert.equal(workspaceRelativeOf(ROOT, '../other/Foo.java'), undefined)
  assert.equal(workspaceRelativeOf(ROOT, 'src/../../other/Foo.java'), undefined)
})

check('相对路径按终端 cwd 解析（cwd 在工作区内）', () => {
  assert.equal(workspaceRelativeOf(ROOT, 'Foo.java', '/work/shop/src'), 'src/Foo.java')
  assert.equal(workspaceRelativeOf(ROOT, '../pom.xml', '/work/shop/src'), 'pom.xml')
  assert.equal(workspaceRelativeOf(ROOT, '../pom.xml', '/work/shop'), undefined, 'root 再往上就是工作区外')
})

check('Windows：盘符大小写不敏感，跨盘 → undefined', () => {
  assert.equal(workspaceRelativeOf('C:\\work\\shop', 'c:\\work\\shop\\src\\Foo.java'), 'src/Foo.java')
  assert.equal(workspaceRelativeOf('C:\\work\\shop', 'D:\\work\\shop\\Foo.java'), undefined)
})

check('空/坏输入 → undefined', () => {
  assert.equal(workspaceRelativeOf(ROOT, ''), undefined)
  assert.equal(workspaceRelativeOf('', 'src/Foo.java'), undefined)
  assert.equal(workspaceRelativeOf(ROOT, 'a\u0000b.java'), undefined)
})

check('normalizePath 基本行为', () => {
  assert.equal(normalizePath('/work/shop//src/./Foo.java'), '/work/shop/src/Foo.java')
  assert.equal(normalizePath('C:\\work\\shop\\src'), 'c:/work/shop/src')
  assert.equal(normalizePath('src//a/../b/Foo.java'), 'src/b/Foo.java')
})

check('非工作区提示是一句可读、带路径的话', () => {
  const message = outsideWorkspaceMessage('/etc/passwd')
  assert.match(message, /outside the workspace/)
  assert.match(message, /\/etc\/passwd/)
})

// ───────────────────────── file:// URI 与文件名（0.9，外部源码文档） ─────────────────────────
check('absolutePathOfFileUri：解码百分号转义、Windows 盘符、非 file 拒绝、坏转义不抛', () => {
  assert.equal(absolutePathOfFileUri('file:///opt/a%20b.pyi'), '/opt/a b.pyi')
  assert.equal(absolutePathOfFileUri('file:///C:/x/y.py'), 'C:/x/y.py')
  assert.equal(absolutePathOfFileUri('https://x/y.py'), undefined)
  assert.equal(absolutePathOfFileUri('file:///bad%zz.py'), undefined)
  assert.equal(absolutePathOfFileUri('C:/already/absolute.py'), undefined, '不是 URI 就不认')
})

check('baseNameOfPath：正反斜杠、尾部分隔符、空串', () => {
  assert.equal(baseNameOfPath('/opt/tools/builtins.pyi'), 'builtins.pyi')
  assert.equal(baseNameOfPath('C:\\work\\a.py'), 'a.py')
  assert.equal(baseNameOfPath('/opt/dir/'), 'dir')
  assert.equal(baseNameOfPath(''), '')
})

process.stdout.write(`\n${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
