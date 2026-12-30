// 声明抽取（`shared/src/search/declarations.ts`）的回归。
//
// 这里钉住三件事：
//   ① 11 种语言的规则表各抽得到东西 —— 规则是数据，加语言只加数据行；
//   ② 逐行解析的边界：注释行不误报、module-info / package-info 不产出、
//      单文件条数上限、嵌套 container、CRLF 行号；
//   ③ 包名推导的四个锚点优先级与回退。
//
// 不给正则写逐字符测试：每种语言喂一段 fixture，断言「抽到了哪些声明」。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const {
  DECLARATION_EXTENSIONS,
  DECLARATION_GROUP_RULES,
  DECLARATION_RULES,
  DEFAULT_MAX_DECLARATIONS,
  extensionOfPath,
  isIgnoredDeclarationFile,
  packageOfPath,
  parseDeclarations,
  qualifierOf,
  parseFileDeclarations,
  WORKSPACE_SKIP_DIRS_AGGRESSIVE,
  WORKSPACE_SKIP_DIRS_DEFAULT,
} = await import('../lib/search/index.js')

// ─────────────────────────── 11 种语言各抽得到声明 ───────────────────────────

test('★ 11 种语言：每种语言至少一段 fixture 抽到 ({ name, kind, line })', () => {
  const cases = [
    {
      language: 'Java',
      extension: '.java',
      text: 'package com.shop;\n\npublic class OrderService {\n    private int id;\n}\n',
      expected: [{ name: 'OrderService', kind: 'class', line: 3 }],
    },
    {
      language: 'Java（interface / enum / record + @interface）',
      extension: '.java',
      text:
        'interface Repo {}\nenum Status { OK }\nrecord Money(int cents) {}\npublic @interface Marker {}\n',
      expected: [
        { name: 'Repo', kind: 'interface', line: 1 },
        { name: 'Status', kind: 'enum', line: 2 },
        { name: 'Money', kind: 'record', line: 3 },
        { name: 'Marker', kind: 'annotation', line: 4 },
      ],
    },
    {
      language: 'Kotlin',
      extension: '.kt',
      text: 'package com.shop\n\ndata class User(val id: Int)\nsealed class Shape\nobject Registry\n',
      expected: [
        { name: 'User', kind: 'class', line: 3 },
        { name: 'Shape', kind: 'class', line: 4 },
        { name: 'Registry', kind: 'object', line: 5 },
      ],
    },
    {
      language: 'Scala',
      extension: '.scala',
      text: 'package com.shop\n\ncase class User(id: Int)\ntrait Repo\nobject Main\n',
      expected: [
        { name: 'User', kind: 'class', line: 3 },
        { name: 'Repo', kind: 'trait', line: 4 },
        { name: 'Main', kind: 'object', line: 5 },
      ],
    },
    {
      language: 'C#',
      extension: '.cs',
      text:
        'namespace Shop;\n\npublic class Order {}\npublic interface IRepo {}\npublic record Money(decimal Amount);\n',
      expected: [
        { name: 'Order', kind: 'class', line: 3 },
        { name: 'IRepo', kind: 'interface', line: 4 },
        { name: 'Money', kind: 'record', line: 5 },
      ],
    },
    {
      language: 'Python',
      extension: '.py',
      text: 'import os\n\nclass Order:\n    pass\n\nclass User(Base):\n    pass\n',
      expected: [
        { name: 'Order', kind: 'class', line: 3 },
        { name: 'User', kind: 'class', line: 6 },
      ],
    },
    {
      language: 'Python（.pyi 存根复用 Python 规则）',
      extension: '.pyi',
      text: 'class Order:\n    ...\n\nclass Repo(Protocol):\n    ...\n',
      expected: [
        { name: 'Order', kind: 'class', line: 1 },
        { name: 'Repo', kind: 'class', line: 4 },
      ],
    },
    {
      language: 'TypeScript',
      extension: '.ts',
      text: 'export default class OrderService {}\nexport interface Repo {}\ntype Id = string\n',
      expected: [
        { name: 'OrderService', kind: 'class', line: 1 },
        { name: 'Repo', kind: 'interface', line: 2 },
        { name: 'Id', kind: 'type', line: 3 },
      ],
    },
    {
      language: 'TypeScript（.tsx）',
      extension: '.tsx',
      text: 'export class View {}\n',
      expected: [{ name: 'View', kind: 'class', line: 1 }],
    },
    {
      language: 'JavaScript',
      extension: '.js',
      text: 'export class OrderService {}\nclass User {}\n',
      expected: [
        { name: 'OrderService', kind: 'class', line: 1 },
        { name: 'User', kind: 'class', line: 2 },
      ],
    },
    {
      language: 'Go',
      extension: '.go',
      text: 'package main\n\ntype Order struct {\n\tID int\n}\n\ntype Repo interface {\n\tFind()\n}\n',
      expected: [
        { name: 'Order', kind: 'struct', line: 3 },
        { name: 'Repo', kind: 'interface', line: 7 },
      ],
    },
    {
      language: 'Rust',
      extension: '.rs',
      text: 'pub struct Order;\n\npub enum Status { Ok }\npub trait Repo {\n    fn find(&self);\n}\n',
      expected: [
        { name: 'Order', kind: 'struct', line: 1 },
        { name: 'Status', kind: 'enum', line: 3 },
        { name: 'Repo', kind: 'trait', line: 4 },
      ],
    },
    {
      language: 'PHP',
      extension: '.php',
      text: '<?php\n\nabstract class Order {}\ninterface Repo {}\ntrait HasId {}\n',
      expected: [
        { name: 'Order', kind: 'class', line: 3 },
        { name: 'Repo', kind: 'interface', line: 4 },
        { name: 'HasId', kind: 'trait', line: 5 },
      ],
    },
    {
      language: 'Ruby',
      extension: '.rb',
      text: 'class Order\n  def total\n  end\nend\n\nmodule Shop\nend\n',
      expected: [
        { name: 'Order', kind: 'class', line: 1 },
        { name: 'Shop', kind: 'module', line: 6 },
      ],
    },
  ]
  for (const fixture of cases) {
    assert.deepEqual(
      parseDeclarations(fixture.text, fixture.extension),
      fixture.expected,
      `${fixture.language} 的声明抽取不符合预期`,
    )
  }
})

// ─────────────────────────── Go：泛型 / 函数类型 / 别名 ───────────────────────────

test('★ Go：泛型声明、函数类型与类型别名都不能再漏（别名归 type 档）', () => {
  const text = [
    'package model',
    '',
    'type Set[T comparable] struct {',
    '\titems map[T]struct{}',
    '}',
    '',
    'type Store[T any] interface {',
    '\tGet() T',
    '}',
    '',
    'type Handler func(order Order) error',
    '',
    'type OrderID = string',
  ].join('\n')
  assert.deepEqual(parseDeclarations(text, '.go'), [
    { name: 'Set', kind: 'struct', line: 3 },
    { name: 'Store', kind: 'interface', line: 7 },
    { name: 'Handler', kind: 'type', line: 11 },
    { name: 'OrderID', kind: 'type', line: 13 },
  ])
})

test('★ Go：type ( … ) 分组声明逐行认出，成员体内的字段行不误报', () => {
  const text = [
    'package model',
    '',
    'type (',
    '\t// Ghost struct {  组内注释不报',
    '\tLine struct {',
    '\t\tPrice   int',
    '\t\tHandler func(x int)',
    '\t}',
    '',
    '\tStore interface {',
    '\t\tSave(line Line) error',
    '\t}',
    '',
    '\tPair[K comparable, V any] = map[K]V',
    '\tMiddleware func(next Handler) Handler',
    ')',
    '',
    'type Outside struct{}',
  ].join('\n')
  assert.deepEqual(parseDeclarations(text, '.go'), [
    { name: 'Line', kind: 'struct', line: 5 },
    { name: 'Store', kind: 'interface', line: 10 },
    { name: 'Pair', kind: 'type', line: 14 },
    { name: 'Middleware', kind: 'type', line: 15 },
    { name: 'Outside', kind: 'struct', line: 18 },
  ])
})

test('Go：注释里的伪命中不报，普通命名类型是已知漏网，一行只认第一条', () => {
  const text = [
    'package model',
    '',
    '// type Ghost struct {',
    '// type Handler func()',
    '',
    'type Celsius float64',
    'type First struct{}; type Second struct{}',
  ].join('\n')
  // `type Celsius float64` 是命名类型，但 Classes 只收「能跳过去的类型形态」
  // （struct / interface / 函数类型 / 别名）；标量定义不在本票范围，这里钉住
  // 现状，改的时候必须是有意的。分号写在一行的第二个声明也按逐行语义丢掉。
  assert.deepEqual(parseDeclarations(text, '.go'), [{ name: 'First', kind: 'struct', line: 7 }])
})

test('Python：注释里伪命中不报，嵌套类照样收录，动态类构造是已知漏网', () => {
  const text = [
    'import os',
    '',
    '# class Ghost:',
    '',
    'class Outer:',
    '    class Inner:',
    '        pass',
    '',
    "Ghost = type('Ghost', (object,), {})",
  ].join('\n')
  // Python 没有花括号：嵌套类不做 container 推导，但名字必须能被搜到。
  // `type("Ghost", …)` 这种动态构造没有可解析的声明行，是已知漏网。
  assert.deepEqual(parseDeclarations(text, '.py'), [
    { name: 'Outer', kind: 'class', line: 5 },
    { name: 'Inner', kind: 'class', line: 6 },
  ])
})

// ─────────────────────────── TypeScript：namespace / 环境模块 / 类表达式 ───────────────────────────

test('★ TS：namespace、declare module、const X = class 都要认', () => {
  const text = [
    'export namespace Shop {',
    '  export interface Settings {}',
    '}',
    '',
    "declare module 'order-runtime' {",
    '  export interface RuntimeConfig {}',
    '}',
    '',
    'export const OrderFactory = class {',
    '  static create() {}',
    '}',
    '',
    'const Impl = class Named {}',
  ].join('\n')
  assert.deepEqual(parseDeclarations(text, '.ts'), [
    { name: 'Shop', kind: 'module', line: 1 },
    { name: 'Settings', kind: 'interface', line: 2, container: 'Shop' },
    { name: 'order-runtime', kind: 'module', line: 5 },
    { name: 'RuntimeConfig', kind: 'interface', line: 6, container: 'order-runtime' },
    { name: 'OrderFactory', kind: 'class', line: 9 },
    // 类表达式同时有绑定名和内部名时，用户搜的是绑定名 —— 内部名拿不到文件位置。
    { name: 'Impl', kind: 'class', line: 13 },
  ])
})

test('TS：注释里的伪命中不报，一行只认第一条，匿名类不算声明', () => {
  const text = [
    '// namespace Ghost {}',
    "// declare module 'ghost' {}",
    '* const Fake = class {}',
    'class First {} class Second {}',
    'export default class {}',
    'declare global {}',
  ].join('\n')
  // 一行多个声明只认第一个（逐行语义）；匿名默认导出与 `declare global` 没有
  // 可展示的名字，是已知漏网。
  assert.deepEqual(parseDeclarations(text, '.ts'), [
    { name: 'First', kind: 'class', line: 4 },
  ])
})

// ─────────────────────────── 夹具：真实模块里的类型 ───────────────────────────

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../.fixtures')

test('★ 夹具：真实模块里的多类 / 泛型 / 分组 / namespace 一个都不漏', async () => {
  /** 把声明压成便于阅读的 `kind name <container>` 串。 */
  const summarize = (extension, text) =>
    parseDeclarations(text, extension).map(({ name, kind, container }) =>
      container === undefined ? `${kind} ${name}` : `${kind} ${name} <${container}>`,
    )

  // Python：多类 + 嵌套类（Python 没有花括号，嵌套类按顶层声明收录 —— 模板里
  // 显示的就是 `Order`，文件位置足够跳过去）。
  assert.deepEqual(summarize('.py', await readFile(path.join(FIXTURES, 'python-real/app/models.py'), 'utf8')), [
    'class AuditMixin',
    'class Snapshot',
    'class Order',
    'class Line',
    'class Total',
    'class Customer',
  ])

  // Go：struct / interface / 泛型 / 函数类型 / 分组声明（分组里的 struct 体内
  // 的字段行不能被当成声明）。
  assert.deepEqual(summarize('.go', await readFile(path.join(FIXTURES, 'go-real/internal/model/model.go'), 'utf8')), [
    'struct Order',
    'interface Repo',
    'struct Set',
    'type Handler',
    'struct Line',
    'interface Saver',
    'type Pair',
    'type Middleware',
  ])

  // TypeScript：interface / type / namespace / 环境模块 / 类表达式 + 嵌套 container。
  assert.deepEqual(summarize('.ts', await readFile(path.join(FIXTURES, 'node-app/src/types.ts'), 'utf8')), [
    'interface Order',
    'type OrderId',
    'module Shop',
    'interface Settings <Shop>',
    'module order-runtime',
    'interface RuntimeConfig <order-runtime>',
    'class OrderFactory',
  ])
})

// ─────────────────────────── 注释行不误报 ───────────────────────────

test('★ 注释行不误报：//、*、#、-- 开头的行整行跳过', () => {
  const text = [
    '// class FromLineComment',
    '* interface FromBlockComment',
    '# class FromHash',
    '-- type FromSqlComment',
    '//export class Ghost',
    'class Real {}',
  ].join('\n')
  assert.deepEqual(parseDeclarations(text, '.java'), [{ name: 'Real', kind: 'class', line: 6 }])
})

// ─────────────────────────── module-info / package-info 排除 ───────────────────────────

test('★ module-info / package-info 不产生结果', () => {
  assert.deepEqual(
    parseFileDeclarations('src/main/java/module-info.java', 'module com.shop {\n    requires java.base;\n}\n'),
    [],
  )
  assert.deepEqual(
    parseFileDeclarations('src/main/java/package-info.java', '/** package docs */\npackage com.shop;\n'),
    [],
  )
  assert.equal(isIgnoredDeclarationFile('module-info.java'), true)
  assert.equal(isIgnoredDeclarationFile('src/package-info.java'), true)
  assert.equal(isIgnoredDeclarationFile('Module-Info.java'), true, '大小写不敏感')
  assert.equal(isIgnoredDeclarationFile('src/Info.java'), false)
  assert.equal(isIgnoredDeclarationFile('src/module.ts'), false)
  // 正常文件照常解析；扩展名大小写不敏感。
  assert.deepEqual(parseFileDeclarations('src/main/java/com/shop/Order.java', 'public class Order {}'), [
    { name: 'Order', kind: 'class', line: 1 },
  ])
  assert.deepEqual(parseFileDeclarations('src/main/java/com/shop/Order.JAVA', 'public class Order {}'), [
    { name: 'Order', kind: 'class', line: 1 },
  ])
})

// ─────────────────────────── 上限 / 空 / CRLF ───────────────────────────

test('★ 单文件条数上限：默认 200，可覆盖；0 条就是不要', () => {
  assert.equal(DEFAULT_MAX_DECLARATIONS, 200)
  const many = Array.from({ length: 250 }, (_, index) => `class C${index} {}`).join('\n')
  assert.equal(parseDeclarations(many, '.java').length, DEFAULT_MAX_DECLARATIONS)
  assert.equal(parseDeclarations(many, '.java', { maxDeclarations: 3 }).length, 3)
  assert.deepEqual(parseDeclarations(many, '.java', { maxDeclarations: 0 }), [])
})

test('空文本 / 未知扩展名 / CRLF：不炸、行号正确', () => {
  assert.deepEqual(parseDeclarations('', '.java'), [])
  assert.deepEqual(parseDeclarations('class A {}', '.md'), [])
  assert.deepEqual(parseDeclarations('class A {}\r\nclass B {}\r\n', '.java'), [
    { name: 'A', kind: 'class', line: 1 },
    { name: 'B', kind: 'class', line: 2 },
  ])
  // 扩展名可以不带点。
  assert.deepEqual(parseDeclarations('class A {}', 'java'), [{ name: 'A', kind: 'class', line: 1 }])
})

// ─────────────────────────── 嵌套 container（尽力而为） ───────────────────────────

test('★ 嵌套类型带 container：Java 内层类/接口', () => {
  const text = [
    'public class Outer {',
    '    public class Inner {',
    '        public interface Deep {}',
    '    }',
    '}',
  ].join('\n')
  assert.deepEqual(parseDeclarations(text, '.java'), [
    { name: 'Outer', kind: 'class', line: 1 },
    { name: 'Inner', kind: 'class', line: 2, container: 'Outer' },
    { name: 'Deep', kind: 'interface', line: 3, container: 'Inner' },
  ])
})

// ─────────────────────────── 跳过目录表（分级） ───────────────────────────

test('★ 跳过表：default 与宿主 walker 逐字一致，aggressive 在它之上只加不减', () => {
  // 这份字面量是改动前 `dsh-ide-files/src/search/walker.ts` 的
  // `WORKSPACE_SKIP_DIRS`：shared 默认表必须和它逐字相同，否则收敛就是漂移。
  assert.deepEqual([...WORKSPACE_SKIP_DIRS_DEFAULT], [
    '.git',
    '.hg',
    '.svn',
    'node_modules',
    'target',
    'dist',
    'build',
    'out',
    'coverage',
    '.next',
    '.nuxt',
    '.output',
    '.cache',
    '.gradle',
    '.idea',
    '.venv',
    'venv',
    '__pycache__',
    '.pnpm-store',
    '.dsh',
  ])
  // 声明索引额外跳过的生态目录：虚拟环境、包缓存、第三方依赖摊平目录。
  assert.deepEqual(
    [...WORKSPACE_SKIP_DIRS_AGGRESSIVE].filter((name) => !WORKSPACE_SKIP_DIRS_DEFAULT.has(name)),
    ['env', '.tox', '.nox', '.eggs', 'site-packages', '.mypy_cache', '.pytest_cache', '.ruff_cache', 'vendor'],
  )
  for (const name of WORKSPACE_SKIP_DIRS_DEFAULT) {
    assert.equal(WORKSPACE_SKIP_DIRS_AGGRESSIVE.has(name), true, `${name} 在 aggressive 里丢了`)
  }
  // 分级的意义：全文查找要能搜 `vendor/`，声明索引不搜；反过来 default 不跳虚拟环境。
  assert.equal(WORKSPACE_SKIP_DIRS_DEFAULT.has('vendor'), false)
  assert.equal(WORKSPACE_SKIP_DIRS_DEFAULT.has('env'), false)
  assert.equal(WORKSPACE_SKIP_DIRS_AGGRESSIVE.has('vendor'), true)
  assert.equal(WORKSPACE_SKIP_DIRS_AGGRESSIVE.has('env'), true)
})

// ─────────────────────────── 规则表本身 ───────────────────────────

test('★ 规则表是数据：覆盖 11 种语言的扩展名，正则可复用无状态', () => {
  const expectedExtensions = [
    '.java',
    '.kt',
    '.scala',
    '.cs',
    '.py',
    '.pyi',
    '.ts',
    '.tsx',
    '.js',
    '.jsx',
    '.mjs',
    '.go',
    '.rs',
    '.php',
    '.rb',
  ]
  assert.deepEqual([...DECLARATION_EXTENSIONS].sort(), [...expectedExtensions].sort())
  // `.pyi` 不另写一套规则：存根就是 Python 的类型面，规则必须同一个对象。
  assert.equal(DECLARATION_RULES['.pyi'], DECLARATION_RULES['.py'])
  for (const [extension, rules] of Object.entries(DECLARATION_RULES)) {
    assert.ok(extension.startsWith('.'), extension)
    assert.ok(rules.length > 0, extension)
    for (const rule of rules) assertUsableRule(rule, extension)
  }
  // 分组规则也是数据：只能挂在认识的扩展名上，块内规则与普通规则同一套约束。
  for (const [extension, groupRule] of Object.entries(DECLARATION_GROUP_RULES)) {
    assert.ok(DECLARATION_RULES[extension] !== undefined, `${extension} 有分组规则却没有普通规则`)
    assert.equal(groupRule.open.global, false, `${extension} 的分组开始规则不能带 g`)
    assert.equal(groupRule.close.global, false, `${extension} 的分组结束规则不能带 g`)
    assert.ok(groupRule.members.length > 0, `${extension} 的分组规则没有成员规则`)
    for (const rule of groupRule.members) assertUsableRule(rule, `${extension} 分组`)
  }
})

/**
 * 一条规则的基本约束（普通规则与分组内规则共用）。
 *
 * @param rule - 规则。
 * @param label - 断言信息里的语言 / 位置标签。
 */
function assertUsableRule(rule, label) {
  assert.ok(rule.pattern instanceof RegExp, `${label} 的规则不是正则`)
  // 带 g / y 的正则有 lastIndex 状态，跨行复用会串行污染。
  assert.equal(rule.pattern.global, false, `${label} 的规则不能带 g`)
  assert.equal(rule.pattern.sticky, false, `${label} 的规则不能带 y`)
  assert.ok(rule.kind !== undefined || rule.kindGroup !== undefined, `${label} 的规则没有 kind`)
}

// ─────────────────────────── 包名推导 ───────────────────────────

test('★ packageOfPath：四个锚点按优先级，找不到用相对目录', () => {
  assert.equal(packageOfPath('src/main/java/com/shop/Order.java'), 'com.shop')
  assert.equal(packageOfPath('/repo/src/main/java/com/shop/Order.java'), 'com.shop')
  // /src/test/java/ 优先于 /src/：后者会把 test.java 算进包名。
  assert.equal(packageOfPath('src/test/java/com/shop/OrderTest.java'), 'com.shop')
  // /src/main/kotlin/ 优先于 /src/：后者会把 main.kotlin 算进包名。
  assert.equal(packageOfPath('src/main/kotlin/com/shop/App.kt'), 'com.shop')
  // 只有 /src/ 时用 /src/ 之后的部分。
  assert.equal(packageOfPath('src/com/shop/Order.java'), 'com.shop')
  // 锚点目录下直接放文件 = 空包名。
  assert.equal(packageOfPath('src/main/java/Order.java'), '')
  // 没有锚点：相对目录原样点分（只作展示）。
  assert.equal(packageOfPath('lib/com/shop/Order.java'), 'lib.com.shop')
  assert.equal(packageOfPath('Order.java'), '')
  // Windows 分隔符。
  assert.equal(packageOfPath('src\\main\\java\\com\\shop\\Order.java'), 'com.shop')
})

test('★ qualifierOf：Java 包名 / Python 模块路径 / Go 目录末段 / TS 相对目录 / 未知回退包名', () => {
  // JVM / .NET 系：与 packageOfPath 逐字一致（老行为不能变）。
  for (const path of [
    'src/main/java/com/shop/Order.java',
    'src/main/kotlin/com/shop/App.kt',
    'src/main/scala/com/shop/Shop.scala',
    'lib/models/Money.cs',
    'Order.java',
  ]) {
    assert.equal(qualifierOf(path), packageOfPath(path), `${path} 的限定名应与包名一致`)
  }
  // Python：模块路径（文件 stem 也算一段），`__init__` 取目录。
  assert.equal(qualifierOf('app/services/orders.py'), 'app.services.orders')
  assert.equal(qualifierOf('app/services/__init__.py'), 'app.services')
  assert.equal(qualifierOf('orders.py'), 'orders')
  assert.equal(qualifierOf('__init__.py'), '')
  assert.equal(qualifierOf('app/services/orders.pyi'), 'app.services.orders', '.pyi 与 .py 同一条规则')
  // Go：目录最后一段（IDEA 的 Go 包名观感，不是 internal.orders）。
  assert.equal(qualifierOf('internal/orders/service.go'), 'orders')
  assert.equal(qualifierOf('cmd/api/main.go'), 'api')
  assert.equal(qualifierOf('main.go'), '')
  // TS / JS：相对目录原样保留 `/`。
  assert.equal(qualifierOf('src/app/order.ts'), 'src/app')
  assert.equal(qualifierOf('src/app/Order.tsx'), 'src/app')
  assert.equal(qualifierOf('src/index.js'), 'src')
  assert.equal(qualifierOf('index.ts'), '')
  // 未知扩展名 / 没有扩展名：回退 packageOfPath。
  assert.equal(qualifierOf('lib/com/shop/Notes.txt'), 'lib.com.shop')
  assert.equal(qualifierOf('lib/com/shop/README'), 'lib.com.shop')
  // Windows 分隔符与显式扩展名（调用方已经算过扩展名时不用再推一遍）。
  assert.equal(qualifierOf('app\\services\\orders.py'), 'app.services.orders')
  assert.equal(qualifierOf('app/services/__init__', '.py'), 'app.services')
  assert.equal(qualifierOf('app/services/Orders', 'PY'), 'app.services.Orders')
})

test('extensionOfPath：取小写扩展名，隐藏文件名没有扩展名', () => {
  assert.equal(extensionOfPath('a/b/Order.JAVA'), '.java')
  assert.equal(extensionOfPath('Order'), undefined)
  assert.equal(extensionOfPath('.gitignore'), undefined)
  assert.equal(extensionOfPath('a.b/等等'), undefined)
})
