// 构建工具契约派生纯函数（ADR-0018）+ 通用编译日志块（run-failure-and-diagnostics 票 03）的测试。
//
// 派生量：`unitsOf` 去重构建单元，`outputDirsOf` / `resourceDirsOf` 去重目录列表。
// 口径统一为：去重、保留首次出现、保持原顺序；不做路径归一化，空串（根模块）与相对路径照原样保留。
//
// 编译日志块：成功给「`Before launch: <命令>` + 复现条件续行 + 输出尾部」，
// 失败给「失败原因逐字」，两端（各构建工具适配器）同一份实现、同一种形状。
import assert from 'node:assert/strict'
import test from 'node:test'

const buildTool = await import('../lib/build-tool.js')
const {
  unitsOf,
  outputDirsOf,
  resourceDirsOf,
  COMPILE_LOG_PREFIX,
  COMPILE_LOG_TAIL_LINES,
  COMPILE_LOG_TAIL_CHARS,
  compileCommandLabel,
  compileOutputTail,
  compileLogBlock,
  compileFailureLog,
} = buildTool

/** 造一个构建单元；`dir` 默认与 id 相同，根模块显式传空串。 */
function unit(id, overrides = {}) {
  return {
    id,
    dir: id,
    name: id,
    kind: 'module',
    sourceRoots: [`${id}/src`],
    outputDirs: [`${id}/out`],
    resourceDirs: [`${id}/res`],
    ...overrides,
  }
}

/** 造一个项目模型。 */
function model(units, warnings = []) {
  return { units, warnings }
}

test('★ 空模型：没有构建单元时返回空列表', () => {
  assert.deepEqual(unitsOf(model([])), [])
})

test('★ 单模块：原样返回，保留原对象引用', () => {
  const root = unit('root', { dir: '', kind: 'project' })
  const result = unitsOf(model([root]))
  assert.deepEqual(result, [root])
  assert.equal(result[0], root, '保序且不重建构建单元')
})

test('★ 多模块：保持构建工具给出的顺序', () => {
  assert.deepEqual(
    unitsOf(model([unit('b'), unit('a'), unit('c')])).map((item) => item.id),
    ['b', 'a', 'c'],
  )
})

test('★ 重复 id：保留首次出现的单元，占首次出现的位置', () => {
  const first = unit('a', { name: 'first' })
  const other = unit('b')
  const duplicate = unit('a', { name: 'duplicate' })
  const result = unitsOf(model([first, other, duplicate]))
  assert.deepEqual(result.map((item) => item.id), ['a', 'b'])
  assert.equal(result[0], first, '同一 id 保留第一次出现的对象')
  assert.equal(result[0].name, 'first', '后出现的重复项不覆盖先出现的')
})

test('★ 重复 id 夹在多模块中间时，其它单元的相对顺序不变', () => {
  const result = unitsOf(model([unit('a'), unit('b'), unit('a', { name: 'again' }), unit('c')]))
  assert.deepEqual(result.map((item) => item.id), ['a', 'b', 'c'])
})

test('★ 根模块 dir 为空串：照原样保留，不做归一化', () => {
  const result = unitsOf(model([unit('root', { dir: '', kind: 'project' })]))
  assert.equal(result[0].dir, '')
  assert.equal(result[0].kind, 'project')
})

test('★ 空目录列表：返回空目录列表', () => {
  const empty = unit('root', { outputDirs: [], resourceDirs: [] })
  assert.deepEqual(outputDirsOf(empty), [])
  assert.deepEqual(resourceDirsOf(empty), [])
})

test('★ 输出目录：去重、保序、空串与相对路径照原样保留', () => {
  const dirs = outputDirsOf(
    unit('app', { outputDirs: ['out', '', 'out/gen', 'out', '', './out/', 'out/gen'] }),
  )
  assert.deepEqual(dirs, ['out', '', 'out/gen', './out/'])
})

test('★ 资源目录：去重、保序、空串与相对路径照原样保留', () => {
  const dirs = resourceDirsOf(
    unit('app', { resourceDirs: ['', 'res', 'res', './res', 'res/main', './res'] }),
  )
  assert.deepEqual(dirs, ['', 'res', './res', 'res/main'])
})

test('★ 不做路径归一化：不同写法的同一路径不合并', () => {
  const unitWithVariants = unit('app', {
    outputDirs: ['out', './out', 'out/', 'out//gen', ''],
    resourceDirs: ['res', './res', 'res/'],
  })
  assert.deepEqual(outputDirsOf(unitWithVariants), ['out', './out', 'out/', 'out//gen', ''])
  assert.deepEqual(resourceDirsOf(unitWithVariants), ['res', './res', 'res/'])
})

test('★ 不修改输入：冻结的模型与单元也能算出结果', () => {
  const frozen = Object.freeze({
    ...unit('a'),
    outputDirs: Object.freeze(['out', 'out']),
    resourceDirs: Object.freeze(['res', 'res']),
  })
  const frozenModel = Object.freeze({ units: Object.freeze([frozen]), warnings: Object.freeze([]) })
  assert.deepEqual(unitsOf(frozenModel).map((item) => item.id), ['a'])
  assert.deepEqual(outputDirsOf(frozen), ['out'])
  assert.deepEqual(resourceDirsOf(frozen), ['res'])
})

test('★ 运行时导出只有纯函数与常量，其余都是类型（无副作用导出）', () => {
  assert.deepEqual(Object.keys(buildTool).sort(), [
    'COMPILE_LOG_PREFIX',
    'COMPILE_LOG_TAIL_CHARS',
    'COMPILE_LOG_TAIL_LINES',
    'compileCommandLabel',
    'compileFailureLog',
    'compileLogBlock',
    'compileOutputTail',
    'outputDirsOf',
    'resourceDirsOf',
    'unitsOf',
  ])
})

// ─────────────── 票 03：通用编译日志块（成功 / 失败，各构建工具同一份实现） ───────────────

test('★ 日志块前缀是稳定可识别字符串', () => {
  assert.equal(COMPILE_LOG_PREFIX, 'Before launch: ')
})

test('★ 成功日志块：前缀命令行 + 复现条件续行 + 输出尾部，以换行结尾', () => {
  const block = compileLogBlock({
    argv: ['build-tool', '-q', 'compile'],
    cwd: '/workspace',
    details: ['selection=-pl'],
    output: '[INFO] Compiling\n[INFO] BUILD SUCCESS\n',
  })
  assert.equal(
    block,
    `Before launch: build-tool -q compile\n  (selection=-pl, cwd=/workspace)\n[INFO] Compiling\n[INFO] BUILD SUCCESS\n`,
  )
})

test('★ 成功日志块：没有复现条件时续行只写 cwd（同一形状）', () => {
  const block = compileLogBlock({ argv: ['./gradlew', ':classes'], cwd: '/w', output: 'BUILD SUCCESSFUL\n' })
  assert.equal(block, `Before launch: ./gradlew :classes\n  (cwd=/w)\nBUILD SUCCESSFUL\n`)
})

test('★ 成功日志块：没有输出时只有头部两行（不塞空行）', () => {
  const block = compileLogBlock({ argv: ['tool', 'compile'], cwd: '/w' })
  assert.equal(block, `Before launch: tool compile\n  (cwd=/w)\n`)
})

test('★ 命令行展示：含空白/引号的参数加引号；纯参数原样', () => {
  assert.equal(compileCommandLabel(['tool', '-Dx=a b', 'compile']), 'tool "-Dx=a b" compile')
  assert.equal(compileCommandLabel(['tool', '-Pfoo=bar']), 'tool -Pfoo=bar')
})

test('★ 命令行展示：超长命令截中间、留两头（不让日志块头部自己变成一条日志）', () => {
  const label = compileCommandLabel(['tool', 'x'.repeat(4_000), 'compile'])
  assert.ok(label.length <= 1_200, `命令行应被截断，实际 ${String(label.length)} 字符`)
  assert.ok(label.startsWith('tool '), `应保留开头：${label.slice(0, 40)}`)
  assert.ok(label.endsWith(' compile'), `应保留结尾：${label.slice(-40)}`)
  assert.ok(label.includes(' … '), '截断处给省略号')
})

test('★ 输出尾部：CRLF 归一、只留最后 N 行', () => {
  const lines = Array.from({ length: COMPILE_LOG_TAIL_LINES + 10 }, (_, index) => `line-${String(index)}`)
  const tail = compileOutputTail(lines.join('\r\n'))
  const kept = tail.split('\n')
  assert.equal(kept.length, COMPILE_LOG_TAIL_LINES)
  assert.equal(kept[0], lines[10])
  assert.equal(kept.at(-1), lines.at(-1))
})

test('★ 输出尾部：字符上限同时生效（取更严的那个）', () => {
  const tail = compileOutputTail('😀'.repeat(COMPILE_LOG_TAIL_CHARS))
  assert.ok(tail.length <= COMPILE_LOG_TAIL_CHARS, `字符上限应生效，实际 ${String(tail.length)}`)
})

test('★ 输出尾部：空输出是空串', () => {
  assert.equal(compileOutputTail(' \r\n\t\n'), '')
})

test('★ 失败日志块：就是失败原因本身（逐字一致，末尾一个换行）', () => {
  assert.equal(compileFailureLog('  Compile failed (cwd=/w)  \n'), 'Compile failed (cwd=/w)\n')
})
