// 移动成员的**纯函数**测试（附 A.2 的五个边界）。
//
// 这个测试放在仓库根 `test/`：`move-members.ts` 本身零依赖（不 import CodeMirror，
// 也不碰 DOM），但「javadoc 归属 / 嵌套类 / 一行多成员」这些边界要真的从 Java
// 文本里切出块才测得到 —— 所以这里用了同包编译产物里的 `java-structure`（Lezer
// 是纯 JS，node 里能跑）。`pnpm --filter @zhangzhian/dsh-ide-files test`
// 会先生成 `.scratch/client/client/editor/*.js`，根 `pnpm test` 再跑本文件。
import assert from 'node:assert/strict'
import test from 'node:test'

/** 编译产物目录（包测试脚本生成；根测试在 `pnpm -r test` 之后跑）。 */
const BUILT = new URL(
  '../packages/base/dsh-ide-files/.scratch/client/client/editor/',
  import.meta.url,
)

let modules

/** 源码目录（编译产物不存在时的兜底；Node 22+ 的 type stripping 能直接吃 .ts）。 */
const SOURCE = new URL('../packages/base/dsh-ide-files/src/client/editor/', import.meta.url)

/** 载入被测模块（只载一次）。 */
async function load() {
  if (modules !== undefined) return modules
  try {
    modules = {
      move: await import(new URL('move-members.js', BUILT)),
      java: await import(new URL('java-structure.js', BUILT)),
    }
  } catch (builtMissing) {
    /*
     * 编译产物是包测试脚本生成的（`pnpm -r test` 里在根测试之前跑）。单独跑本文件
     * 时退到源码：Node 22+ 默认能 strip 掉 TS 类型，这两个模块本来就没有装饰器 /
     * enum 之类不可擦除的语法。
     */
    try {
      modules = {
        move: await import(new URL('move-members.ts', SOURCE)),
        java: await import(new URL('java-structure.ts', SOURCE)),
      }
    } catch (cause) {
      throw new Error(
        '缺少编译产物，且当前 Node 不能直接载入 .ts —— 先跑 ' +
          '`pnpm --filter @zhangzhian/dsh-ide-files test`（它会生成 .scratch/client）',
        { cause: cause ?? builtMissing },
      )
    }
  }
  return modules
}

/**
 * 从一个位置切出类体块。
 *
 * @param text - Java 全文。
 * @param position - 光标位置（用来找最内层类体）。
 */
async function cut(text, position) {
  const { move, java } = await load()
  const tree = java.parseJava(text)
  const body = java.bodyAt(tree, text, position)
  assert.ok(body !== undefined, '测试文本里找不到类体')
  const spans = body.members.map((member) => member.range)
  const blocks = move.splitBlocks(text, body.range, spans)
  assert.ok(blocks !== undefined, 'splitBlocks 拒绝了合法的 spans')
  return { move, java, tree, body, blocks }
}

/**
 * 移动并拼回全文。
 *
 * @param text - Java 全文。
 * @param position - 光标位置。
 * @param from - 被移动成员下标。
 * @param to - 目标成员下标。
 * @param side - `before` / `after`。
 * @returns 移动后的全文。
 */
async function movedText(text, position, from, to, side) {
  const { move, body, blocks } = await cut(text, position)
  const next = move.moveMember(blocks, from, to, side)
  assert.notEqual(next, blocks, 'moveMember 判定成了 no-op')
  return text.slice(0, body.range.from) + move.blocksToText(next) + text.slice(body.range.to)
}

/** 在文本里找某个名字第一次出现的位置。 */
function at(text, needle) {
  const index = text.indexOf(needle)
  assert.ok(index >= 0, `文本里没有 ${needle}`)
  return index
}

test('★ 基础块重排：把 a 移到 b 后面（空行 / 缩进跟着走）', async () => {
  const source = 'class A {\n  void a() {}\n  void b() {}\n  void c() {}\n}\n'
  const result = await movedText(source, at(source, 'void a'), 0, 1, 'after')
  assert.equal(result, 'class A {\n  void b() {}\n  void a() {}\n  void c() {}\n}\n')
})

test('★ 边界 ①：javadoc / 注解跟着成员一起移动，不会留在原地', async () => {
  const source =
    'class A {\n  /** 一 */\n  @Deprecated\n  void a() {}\n  /** 二 */\n  int b;\n}\n'
  const result = await movedText(source, at(source, 'int b'), 1, 0, 'before')
  assert.equal(
    result,
    'class A {\n  /** 二 */\n  int b;\n  /** 一 */\n  @Deprecated\n  void a() {}\n}\n',
    '移动后注释没有跟着成员走',
  )
  // 严格一点：`/** 二 */` 必须紧挨 `int b;`，`/** 一 */` 必须紧挨 `@Deprecated`。
  assert.match(result, /\/\*\* 二 \*\/\n {2}int b;/)
  assert.match(result, /\/\*\* 一 \*\/\n {2}@Deprecated\n {2}void a\(\) \{\}/)
  assert.doesNotMatch(result, /\/\*\* 二 \*\/\n {2}void a/, '注释留在了原来的成员前面')
})

test('★ 嵌套类：在内层类体里移动方法，容器与全文位置都对', async () => {
  const source = [
    'class Outer {',
    '  void outer() {}',
    '  class Inner {',
    '    void x() {}',
    '    void y() {}',
    '  }',
    '  void after() {}',
    '}',
    '',
  ].join('\n')
  const { body, java } = await cut(source, at(source, 'void y'))
  assert.equal(body.container, 'Outer.Inner', '光标在最内层类体里时 container 应是 Outer.Inner')
  assert.deepEqual(
    body.members.map((member) => member.name),
    ['x', 'y'],
  )
  const result = await movedText(source, at(source, 'void y'), 1, 0, 'before')
  assert.match(result, /class Inner \{\n {4}void y\(\) \{\}\n {4}void x\(\) \{\}\n {2}\}/)
  // 外层成员必须原样不动。
  assert.match(result, /void outer\(\) \{\}/)
  assert.match(result, /void after\(\) \{\}/)
  // 重新解析后不应有 ERROR。
  assert.equal(java.syntaxErrorCount(java.parseJava(result)), 0)
})

test('★ 边界 ②：一行两个成员 → singleLine=true（调用方必须拒绝并提示）', async () => {
  const source = 'class A { void a() {} void b() {} }\n'
  const { body } = await cut(source, at(source, 'void a'))
  assert.equal(body.singleLine, true, '同一行两个成员没有被识别出来')
  assert.equal(body.members.length, 2)
  // 纯函数 splitBlocks 不做拒绝（拒绝时要弹提示，只能由命令/手势层做）——
  // 标志位就是命令层拒绝的依据。
  const normal = 'class A {\n  void a() {}\n  void b() {}\n}\n'
  const normalBody = (await cut(normal, at(normal, 'void a'))).body
  assert.equal(normalBody.singleLine, false)
})

test('★ 边界 ③：CRLF 文件移动后仍然是 CRLF（不混入裸 LF）', async () => {
  const source = 'class A {\r\n  void a() {}\r\n  void b() {}\r\n}\r\n'
  const result = await movedText(source, at(source, 'void b'), 1, 0, 'before')
  assert.equal(result, 'class A {\r\n  void b() {}\r\n  void a() {}\r\n}\r\n')
  assert.doesNotMatch(result, /(?<!\r)\n/, '输出里出现了裸 LF（CRLF 被拆坏了）')
})

test('★ 边界 ④：破坏语法的移动会被命令层拦下（语法错误数可比较）', async () => {
  const { java } = await load()
  const good = 'class A {\n  void a() {}\n  void b() {}\n}\n'
  const broken = 'class A {\n  void a() {}\n  void b( {}\n}\n'
  assert.equal(java.syntaxErrorCount(java.parseJava(good)), 0)
  assert.ok(java.syntaxErrorCount(java.parseJava(broken)) > 0, 'ERROR 节点没有被数出来')
})

test('★ 边界 ⑤：第一个往上 / 最后一个往下是 no-op（不产生任何文本变化）', async () => {
  const { move, blocks } = await cut('class A {\n  void a() {}\n  void b() {}\n}\n', 18)
  assert.equal(move.moveMemberBy(blocks, 0, -1), undefined, '第一个再往上不该有结果')
  assert.equal(move.moveMemberBy(blocks, blocks.items.length - 1, 1), undefined, '最后一个再往下不该有结果')
  const up = move.moveMemberBy(blocks, 1, -1)
  assert.ok(up !== undefined)
  assert.equal(move.blocksToText(up), 'class A {\n  void b() {}\n  void a() {}\n}\n'.slice('class A {'.length, -2))
  // 只有一个成员时两个方向都 no-op。
  const single = await cut('class A {\n  void only() {}\n}\n', 18)
  assert.equal(move.moveMemberBy(single.blocks, 0, -1), undefined)
  assert.equal(move.moveMemberBy(single.blocks, 0, 1), undefined)
})

test('★ 枚举体：前缀里的常量不动（prefix 保护）', async () => {
  const source = 'enum E {\n  RED, GREEN;\n  void a() {}\n  void b() {}\n}\n'
  const result = await movedText(source, at(source, 'void a'), 0, 1, 'after')
  assert.equal(result, 'enum E {\n  RED, GREEN;\n  void b() {}\n  void a() {}\n}\n')
})

test('★ 空行跟着成员走：移动后不会多/少一行', async () => {
  const source = 'class A {\n  void a() {}\n\n  /** b */\n  void b() {}\n}\n'
  const result = await movedText(source, at(source, 'void b'), 1, 0, 'before')
  assert.equal(
    result,
    'class A {\n\n  /** b */\n  void b() {}\n  void a() {}\n}\n',
    'gap（空行）没有跟着 b 走',
  )
})
