// 资源地址（`dsh-resource://file/…`）的回归。
//
// 这个模块是**抄平台**的（`dsh-util-workspace-path` 不在客户端 seed 模块里，
// import 不进来），所以判据不能是"我觉得对"，只能是**和平台的语法逐字对齐**。
// 抄错一个字符的后果是静默的：地址解析不出来 → 资源注册表匹配不到类型 →
// 点文件什么都没发生，或者落进平台的"nothing can view this"提示。
//
// 所以下面每一条都对着平台源码里的 `sessionFileAddress` / `encodeSegment` /
// `encodePath` 写（见 `src/client/tabs/resource.ts` 的文件头）。
import assert from 'node:assert/strict'
import test from 'node:test'

const { sessionFileAddress, resolveWorkspacePath, fileAddressFor } = await import(
  '../../.scratch/client/client/tabs/resource.js'
)

/** 平台的前缀。 */
const PREFIX = 'dsh-resource://file/'

test('★ 基本形状（低层地址语法）：session 作用域 + 会话 id + 逐段路径', () => {
  assert.equal(
    sessionFileAddress('abc-123', 'docs/实施方案.md'),
    `${PREFIX}session/abc-123/docs/${encodeURIComponent('实施方案.md')}`,
  )
})

test('★ 斜杠是分隔符：逐段编码，不能整串 encodeURIComponent', () => {
  // 整串编码会把 `/` 变成 %2F，平台的 `parseFileAddress` 按 `/` 切段，
  // 于是整条路径变成**一个**段 —— 解析出来的 path 是错的。
  const address = sessionFileAddress('s1', 'packages/base/dsh-ide-files/README.md')
  assert.equal(address, `${PREFIX}session/s1/packages/base/dsh-ide-files/README.md`)
  assert.ok(!address.includes('%2F'), '路径分隔符被编码了')
})

test('★ 段里的特殊字符必须编码（`#` / `?` / 空格 / `+`）', () => {
  /*
   * `#` 和 `?` 不编码的话，平台按 `[?#]` 截断地址 —— 文件名后面那截直接丢掉。
   * 空格不编码的话，地址里有裸空格，`parseFileAddress` 的 `decodeURIComponent`
   * 仍然能读，但拼出来的 URL 语义不清；平台是编码的，我们跟着编码。
   */
  const address = sessionFileAddress('s1', 'notes/a b#c?d+e.md')
  assert.ok(!address.includes('#'), '# 没编码 —— 平台会把地址截断在这里')
  assert.ok(!address.includes('?'), '? 没编码 —— 平台会把地址截断在这里')
  assert.ok(!address.includes(' '), '空格没编码')
  assert.ok(address.includes('%20'), '空格没编码')
  assert.ok(address.includes('%23'), '# 没编码')
  assert.ok(address.includes('%3F'), '? 没编码')
})

test('★ `:` 保持字面（Windows 盘符要能读回来）', () => {
  // 平台的 `encodeSegment` 是 `encodeURIComponent(...).replace(/%3A/gi, ':')`。
  assert.equal(
    sessionFileAddress('s1', 'C:/Users/x/a.md'),
    `${PREFIX}session/s1/C:/Users/x/a.md`,
  )
})

test('★ 反斜杠归一化成 `/`，开头的 `./` 去掉', () => {
  assert.equal(sessionFileAddress('s1', 'a\\b\\c.md'), sessionFileAddress('s1', 'a/b/c.md'))
  assert.equal(sessionFileAddress('s1', './a/b.md'), sessionFileAddress('s1', 'a/b.md'))
  assert.equal(sessionFileAddress('s1', '././a.md'), sessionFileAddress('s1', 'a.md'))
  // 中间的 `./` **不动**（平台也不动）：它不是前缀。
  assert.equal(sessionFileAddress('s1', 'a/./b.md'), `${PREFIX}session/s1/a/./b.md`)
})

test('★ 会话 id 也要编码（它进的是路径段）', () => {
  assert.equal(sessionFileAddress('a/b', 'x.md'), `${PREFIX}session/a%2Fb/x.md`)
})

/*
 * DSH 0.4 回归：资源 provider 把地址里的 path 原样当 `WorkspaceLocation.path`
 * 发给宿主，宿主只收绝对路径。平台自己的文件树用 `fileAddressFor(sessionId, cwd,
 * path)` 先接上根；我们必须抄同一套语义，否则 README 预览直接报
 * `path must be an absolute path`。
 */
test('★ fileAddressFor：工作区相对路径先接上根，形成绝对路径', () => {
  assert.equal(
    fileAddressFor('s1', '/Users/x/proj', 'README.md'),
    // 会话地址的 path 本来就是绝对路径：sessionId 后保留绝对路径的前导 `/`。
    `${PREFIX}session/s1//Users/x/proj/README.md`,
  )
  assert.equal(
    fileAddressFor('s1', '/Users/x/proj/', 'packages/a b#c.md'),
    `${PREFIX}session/s1//Users/x/proj/packages/a%20b%23c.md`,
  )
  assert.equal(
    fileAddressFor('s1', '/Users/x/proj', './docs/guide.md'),
    `${PREFIX}session/s1//Users/x/proj/docs/guide.md`,
  )
  assert.equal(
    fileAddressFor('s1', 'C:\\Users\\x\\proj', 'src\\Main.java'),
    `${PREFIX}session/s1/C:/Users/x/proj/src/Main.java`,
  )
})

test('★ resolveWorkspacePath：已有绝对路径保持原样（单文件项目根为 / 也不重复拼）', () => {
  assert.equal(resolveWorkspacePath('/proj', '/already/abs.txt'), '/already/abs.txt')
  assert.equal(resolveWorkspacePath('/', 'README.md'), '/README.md')
  assert.equal(resolveWorkspacePath('/proj', 'C:\\Users\\x\\a.md'), 'C:\\Users\\x\\a.md')
  assert.equal(resolveWorkspacePath('/proj', '\\\\server\\share\\a.md'), '\\\\server\\share\\a.md')
})

test('★ resolveWorkspacePath：Windows 根保留反斜杠，只去掉相对路径的前导 ./ 或 /', () => {
  assert.equal(
    resolveWorkspacePath('C:\\Users\\x\\proj', 'src\\Main.java'),
    'C:\\Users\\x\\proj\\src\\Main.java',
  )
  assert.equal(
    resolveWorkspacePath('C:/Users/x/proj', 'src/Main.java'),
    'C:/Users/x/proj/src/Main.java',
  )
  assert.equal(
    resolveWorkspacePath('\\\\server\\share', 'docs/a.md'),
    '\\\\server\\share\\docs/a.md',
  )
  // DSH 的 `resolveWorkspacePath` 对 Windows 根的 `./` 也是剥掉后再接根。
  assert.equal(
    resolveWorkspacePath('C:\\proj', './src/Main.java'),
    'C:\\proj\\src/Main.java',
  )
})

test('★ resolveWorkspacePath：根未知时原样返回（不伪造路径）', () => {
  assert.equal(resolveWorkspacePath(undefined, 'README.md'), 'README.md')
  assert.equal(resolveWorkspacePath('', 'README.md'), 'README.md')
})
