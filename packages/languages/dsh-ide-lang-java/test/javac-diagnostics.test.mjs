/**
 * **javac 诊断解析**（run-failure-and-diagnostics 票 03）：`parseJavacDiagnostics`。
 *
 * 判据（spec §4.3 / T3）：
 * - 识别 javac 的 `文件:行: 错误/error:` 头 + 后续 `符号/位置` 明细行，中英 locale 双兼容；
 * - 0-based 位置（编辑器 / Problems 同口径），`source: 'javac'`；
 * - 多文件；路径归一成工作区相对（工作区外保留绝对）；
 * - 解析失败（没有可识别的头、输出被截断、Maven 风格的行）返回空数组、**不抛**；
 * - 有界：最多 2000 条（与失败诊断 / 外部诊断同一上限口径）。
 *
 * 解析器是**语言专属知识**，只留在 lang-java（不进 shared / 核心，中立守卫会拦）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { JAVAC_DIAGNOSTICS_LIMIT, parseJavacDiagnostics } = await import('../lib/dev/javac-diagnostics.js')

const ROOT = '/workspace'

/** 拼一个 javac 风格的诊断块（默认英文）。 */
function block({
  file = `${ROOT}/src/main/java/com/example/DemoApplication.java`,
  line = 13,
  severity = 'error',
  message = 'cannot find symbol',
  sourceLine = '        System.out.println(h);',
  caret = '                           ^',
  details = ['  symbol:   variable h', '  location: class DemoApplication'],
} = {}) {
  return [sourceLine === undefined ? undefined : `${file}:${line}: ${severity}: ${message}`, sourceLine, caret, ...details]
    .filter((item) => item !== undefined)
    .join('\n')
}

test('★ 英文 javac：一条错误 + 符号/位置明细 → 一条 error 诊断', () => {
  const diagnostics = parseJavacDiagnostics(block(), ROOT)
  assert.equal(diagnostics.length, 1)
  const [diagnostic] = diagnostics
  assert.equal(diagnostic.path, 'src/main/java/com/example/DemoApplication.java', '绝对路径归一成工作区相对')
  assert.equal(diagnostic.line, 12, 'javac 1-based → 0-based')
  assert.equal(diagnostic.character, 27, 'caret 列（0-based）指向出错 token')
  assert.equal(diagnostic.endLine, 12)
  assert.equal(diagnostic.endCharacter, 28, 'caret 长度给出区间终点')
  assert.equal(diagnostic.severity, 'error')
  assert.equal(diagnostic.source, 'javac')
  assert.equal(diagnostic.message, 'cannot find symbol\nsymbol: variable h\nlocation: class DemoApplication')
})

test('★ 中文 locale javac：错误 / 符号 / 位置同样识别（ASCII 与全角冒号都认）', () => {
  const ascii = parseJavacDiagnostics(
    [
      `${ROOT}/src/Demo.java:3: 错误: 找不到符号`,
      '        System.out.println(a);',
      '                           ^',
      '  符号:   变量 a',
      '  位置: 类 Demo',
    ].join('\n'),
    ROOT,
  )
  assert.equal(ascii.length, 1)
  assert.equal(ascii[0].line, 2)
  assert.equal(ascii[0].message, '找不到符号\n符号: 变量 a\n位置: 类 Demo')

  const fullWidth = parseJavacDiagnostics(
    [`${ROOT}/src/Demo.java:3：错误：找不到符号`, '  符号：变量 a', '  位置：类 Demo'].join('\n'),
    ROOT,
  )
  assert.equal(fullWidth.length, 1, '全角冒号的 locale 变体也兼容')
  assert.equal(fullWidth[0].message, '找不到符号\n符号: 变量 a\n位置: 类 Demo')
})

test('★ 多文件：一次编译的多个文件都收（保序，各自路径/行号）', () => {
  const text = [
    block({ file: `${ROOT}/src/A.java`, line: 3, sourceLine: '        int a = x;', caret: '                ^' }),
    '2 errors',
    block({ file: `${ROOT}/src/sub/B.java`, line: 10, message: 'incompatible types', sourceLine: undefined, caret: undefined, details: ['  required: int', '  found:    java.lang.String'] }),
  ].join('\n')
  const diagnostics = parseJavacDiagnostics(text, ROOT)
  assert.deepEqual(
    diagnostics.map((item) => [item.path, item.line, item.severity]),
    [
      ['src/A.java', 2, 'error'],
      ['src/sub/B.java', 9, 'error'],
    ],
  )
  assert.equal(diagnostics[1].message, 'incompatible types\nrequired: int\nfound: java.lang.String')
})

test('★ 无行号 / 无位置的输出：解析失败返回空数组，不抛', () => {
  // javac 对没有源码位置的问题只打印一句（例如选项错误、"error: cannot access …"）。
  assert.deepEqual(parseJavacDiagnostics('error: cannot find symbol\n  symbol: variable h', ROOT), [])
  assert.deepEqual(parseJavacDiagnostics('warning: [options] bootstrap class path not set', ROOT), [])
  // Maven 风格（`[ERROR] 文件:[行,列] …`）不是 javac 形状：宁可不解析，也不猜错位置。
  assert.deepEqual(
    parseJavacDiagnostics('[ERROR] /workspace/src/Demo.java:[13,5] cannot find symbol\n[ERROR]   symbol: variable h', ROOT),
    [],
  )
})

test('★ 空文本 / 乱码文本：返回空数组，不抛', () => {
  assert.deepEqual(parseJavacDiagnostics('', ROOT), [])
  assert.deepEqual(parseJavacDiagnostics('   \r\n\t\n', ROOT), [])
  assert.deepEqual(parseJavacDiagnostics('\u0000\u0001 hello world', ROOT), [])
})

test('★ 输出被截断（只剩尾巴）：完整的那条照解，残缺的明细不串到下一条、不抛', () => {
  const text = [
    // 首行是被截断的明细（上一块的残留）——必须忽略，不能算进下一条。
    '  符号:   变量 a',
    `${ROOT}/src/B.java:7: error: cannot find symbol`,
    '        b.call();',
    '        ^',
    '  symbol: method call()',
    '  location: class B',
  ].join('\n')
  const diagnostics = parseJavacDiagnostics(text, ROOT)
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0].path, 'src/B.java')
  assert.equal(diagnostics[0].message, 'cannot find symbol\nsymbol: method call()\nlocation: class B')
})

test('★ 有界：超过上限时保留前 N 条（同一口径 2000）', () => {
  const error = `${ROOT}/src/A.java:1: error: cannot find symbol\n  symbol: variable x`
  const text = Array.from({ length: JAVAC_DIAGNOSTICS_LIMIT + 5 }, () => error).join('\n')
  const diagnostics = parseJavacDiagnostics(text, ROOT)
  assert.equal(diagnostics.length, JAVAC_DIAGNOSTICS_LIMIT)
})

test('★ 警告 / 注意也收：severity 分别是 warning / info', () => {
  const text = [
    `${ROOT}/src/A.java:5: warning: [unchecked] unchecked call`,
    '  warning 行',
    `${ROOT}/src/A.java:6: 注意: 使用未经检查或不安全的操作`,
  ].join('\n')
  const diagnostics = parseJavacDiagnostics(text, ROOT)
  assert.deepEqual(
    diagnostics.map((item) => item.severity),
    ['warning', 'info'],
  )
})

test('★ 路径归一：相对路径、`./` 前缀、Windows 盘符、工作区外绝对路径', () => {
  const windows = 'C:/work/src/Demo.java:2: error: cannot find symbol\n  symbol: variable x'
  assert.equal(parseJavacDiagnostics(windows, 'C:\\work')[0].path, 'src/Demo.java')
  assert.equal(parseJavacDiagnostics('./src/A.java:2: error: boom', ROOT)[0].path, 'src/A.java')
  assert.equal(parseJavacDiagnostics('/elsewhere/A.java:2: error: boom', ROOT)[0].path, '/elsewhere/A.java')
  assert.equal(parseJavacDiagnostics('src\\pkg\\A.java:2: error: boom', ROOT)[0].path, 'src/pkg/A.java')
})

test('★ 没有 caret / 源码回显时：character 退化为 0，不猜', () => {
  const diagnostics = parseJavacDiagnostics(`${ROOT}/src/A.java:4: error: cannot find symbol\n  symbol: variable x`, ROOT)
  assert.equal(diagnostics[0].character, 0)
  assert.equal(diagnostics[0].endCharacter, undefined)
})

test('★ 源码行含 tab（caret 按展开列对齐）时不把 caret 列当字符列，退化为 0', () => {
  const text = [`${ROOT}/src/A.java:4: error: cannot find symbol`, '\t\tint x = a;', '\t\t         ^'].join('\n')
  const diagnostics = parseJavacDiagnostics(text, ROOT)
  assert.equal(diagnostics[0].character, 0, 'tab 的行列换算不可信，宁可从行首开始')
})
