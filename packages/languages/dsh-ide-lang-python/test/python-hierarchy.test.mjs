/**
 * Python 类型层次（`python#type-hierarchy`）与 Pyright 调用层次声明测试。
 *
 * 覆盖：
 * - 纯解析 / 索引：类定义（顶层 + 嵌套）、`.pyi`、基类（同文件、相对导入、别名、
 *   点号模块路径、通配导入、re-export、泛型下标）、直接 supertypes/subtypes、
 *   `object` / 未知外部基类省略、嵌套类名/区间/kind/data；
 * - 真实工作区端口（createWorkspaceReadPort + 临时目录多文件 fixture）经
 *   `registerPythonV2` + `LanguagePlatform.requestFeature` 的 provider 选择与闭环；
 * - mock workspace 端口的 root 传递、目录过滤、文件上限、无端口 / 取消路径；
 * - manifest 对 dsh-pack 的声明：pyright 真实声明 callHierarchy 三项、不声明
 *   typeHierarchy；native-semantic provider 只声明 typeHierarchy 三项。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const LIB = process.env.PYTHON_V2_LIB ?? '../lib'

const {
  buildPythonTypeHierarchyIndex,
  collectPythonTypeHierarchyFiles,
  handlePythonTypeHierarchyRequest,
  normalizePythonBaseExpression,
  parsePythonTypeHierarchyFile,
  preparePythonTypeHierarchy,
  pythonTypeHierarchySubtypes,
  pythonTypeHierarchySupertypes,
} = await import(`${LIB}/v2/type-hierarchy.js`)
const {
  PYTHON_V2_PROVIDER_IDS,
  createPythonTypeHierarchyProvider,
} = await import(`${LIB}/v2/providers.js`)
const { PYTHON_V2_MANIFEST } = await import(`${LIB}/v2/manifest.js`)
const { registerPythonV2 } = await import(`${LIB}/v2/register.js`)
const { providerMatchesManifest, providerDescriptorProblem } = await import(
  '@zhangzhian/dsh-ide-shared/language-v2'
)
const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
const { createWorkspaceReadPort } = await import('../../../base/dsh-ide-languages/lib/host/ports.js')

// ─────────────────────────── 夹具与工具 ───────────────────────────

function lineStartsOf(text) {
  const starts = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1)
  }
  return starts
}

function positionOfNeedle(text, needle, occurrence = 0, innerOffset = 0) {
  let index = -1
  let from = 0
  for (let count = 0; count <= occurrence; count += 1) {
    index = text.indexOf(needle, from)
    if (index < 0) throw new Error(`fixture is missing "${needle}" (#${String(occurrence)})`)
    from = index + 1
  }
  const offset = index + innerOffset
  const starts = lineStartsOf(text)
  let line = 0
  for (let index2 = 0; index2 < starts.length; index2 += 1) {
    if ((starts[index2] ?? 0) <= offset) line = index2
    else break
  }
  return { line, character: offset - (starts[line] ?? 0) }
}

function rangeOfNeedle(text, needle, occurrence = 0) {
  const start = positionOfNeedle(text, needle, occurrence)
  const endOffsetStart = positionOfNeedle(text, needle, occurrence, needle.length)
  return { start, end: endOffsetStart }
}

function ctxOf(providerId, overrides = {}) {
  return {
    root: '/workspace',
    languageId: 'python',
    providerId,
    signal: new AbortController().signal,
    log: () => {},
    ...overrides,
  }
}

const FILES = {
  'pkg/__init__.py': 'from .base import Animal as ExportedAnimal\n',
  'pkg/base.py': [
    'class Animal:',
    '    pass',
    '',
    '',
    'class Mixin:',
    '    pass',
    '',
    '',
    'class Mammal(Animal):',
    '    pass',
    '',
  ].join('\n'),
  'pkg/dogs.py': [
    'from .base import Animal, Mixin as Mix',
    '',
    '',
    'class Dog(Animal):',
    '    pass',
    '',
    '',
    'class GuardDog(Dog, Mix):',
    '    pass',
    '',
    '',
    'class Puppy(Dog):',
    '    pass',
    '',
  ].join('\n'),
  'app.py': [
    'import pkg.dogs as dogs',
    'from pkg import ExportedAnimal',
    'from pkg.base import Animal as BaseAnimal',
    '',
    '',
    'class AppDog(dogs.Dog):',
    '    pass',
    '',
    '',
    'class ReexportPet(ExportedAnimal):',
    '    pass',
    '',
    '',
    'class AliasPet(BaseAnimal):',
    '    pass',
    '',
  ].join('\n'),
  'stubs.pyi': [
    'class StubBase:',
    '    pass',
    '',
    '',
    'class StubChild(StubBase):',
    '    pass',
    '',
  ].join('\n'),
  'external.py': [
    'class ExternalSub(object):',
    '    pass',
    '',
    '',
    'class Unknown(SomeExternalThing):',
    '    pass',
    '',
    '',
    'class GenericBase(object, Generic[T]):',
    '    pass',
    '',
  ].join('\n'),
  'nested.py': [
    'class Outer:',
    '    class Base:',
    '        pass',
    '',
    '    class Child(Base):',
    '        pass',
    '',
    '',
    'class Top(Outer.Base):',
    '    pass',
    '',
  ].join('\n'),
}

function memoryIndex(files = FILES) {
  return buildPythonTypeHierarchyIndex(Object.entries(files).map(([uri, text]) => ({ uri, text })))
}

function prepareAt(index, uri, needle, occurrence = 0, innerOffset = 0) {
  const text = FILES[uri] ?? ''
  const items = preparePythonTypeHierarchy(index, uri, positionOfNeedle(text, needle, occurrence, innerOffset))
  return items
}

// ─────────────────────────── 纯解析 / 索引 ───────────────────────────

test('normalizePythonBaseExpression：去掉泛型下标、拒绝动态/非点号基类', () => {
  assert.equal(normalizePythonBaseExpression('Animal'), 'Animal')
  assert.equal(normalizePythonBaseExpression(' models.Animal '), 'models.Animal')
  assert.equal(normalizePythonBaseExpression('Generic[T]'), 'Generic')
  assert.equal(normalizePythonBaseExpression('Base[tuple[int, str]]'), 'Base')
  assert.equal(normalizePythonBaseExpression('typing.Generic[T, U]'), 'typing.Generic')
  assert.equal(normalizePythonBaseExpression('*bases'), undefined)
  assert.equal(normalizePythonBaseExpression('get_base()'), undefined)
  assert.equal(normalizePythonBaseExpression('"Base"'), undefined)
  assert.equal(normalizePythonBaseExpression('Base[T].attr'), undefined)
})

test('parsePythonTypeHierarchyFile：类区间 / 类名区间 / 基类 / 相对导入解析', () => {
  const text = FILES['pkg/dogs.py']
  const parsed = parsePythonTypeHierarchyFile('pkg/dogs.py', text)
  assert.deepEqual(parsed.moduleParts, ['pkg', 'dogs'])
  assert.equal(parsed.isPackage, false)
  const dog = parsed.classes.find((cls) => cls.name === 'Dog')
  assert.ok(dog)
  assert.equal(dog.qualifiedName, 'Dog')
  assert.equal(dog.uri, 'pkg/dogs.py')
  assert.deepEqual(dog.bases, ['Animal'])
  assert.deepEqual(dog.selectionRange, rangeOfNeedle(text, 'Dog'))
  assert.equal(dog.range.start.line, dog.range.start.line)
  assert.deepEqual(dog.range.start, { line: 3, character: 0 })
  assert.equal(dog.range.end.line > dog.range.start.line, true, 'class range covers the whole definition')
  assert.equal(dog.range.start.line <= dog.selectionRange.start.line, true)
  const guardDog = parsed.classes.find((cls) => cls.name === 'GuardDog')
  assert.ok(guardDog)
  // metaclass/重复基类的去重在解析阶段不做，resolver 阶段去重；这里保留原始基类顺序。
  assert.deepEqual(guardDog.bases, ['Dog', 'Mix'])
  assert.equal(guardDog.range.start.line, 7)
  // 包 __init__.py 的模块路径是包路径（不是 pkg.__init__）。
  const init = parsePythonTypeHierarchyFile('pkg/__init__.py', FILES['pkg/__init__.py'])
  assert.deepEqual(init.moduleParts, ['pkg'])
  assert.equal(init.isPackage, true)
  assert.equal(init.fromImports.get('ExportedAnimal')?.moduleParts.join('.'), 'pkg.base')
  assert.deepEqual(init.fromImports.get('ExportedAnimal')?.symbolParts, ['Animal'])
})

test('prepare：光标在类名 / 类定义头内返回类条目；其他位置 / 越界 / 未知 URI 返回空', () => {
  const index = memoryIndex()
  const dogText = FILES['pkg/dogs.py']
  const [dog] = prepareAt(index, 'pkg/dogs.py', 'class Dog', 0, 6)
  assert.ok(dog)
  assert.equal(dog.name, 'Dog')
  assert.equal(dog.kind, 'class')
  assert.equal(dog.uri, 'pkg/dogs.py')
  assert.deepEqual(dog.selectionRange, rangeOfNeedle(dogText, 'Dog'))
  assert.deepEqual(dog.data, { language: 'python', uri: 'pkg/dogs.py', qualifiedName: 'Dog' })
  assert.equal(dog.detail, undefined)

  // 类定义头中的基类名（class Dog(Animal) 的 Animal）也命中 Dog。
  const [header] = prepareAt(index, 'pkg/dogs.py', 'class Dog(Animal)', 0, 10)
  assert.equal(header?.name, 'Dog')

  // 嵌套类返回简单名 + qualifiedName data。
  const [inner] = prepareAt(index, 'nested.py', 'class Child', 0, 6)
  assert.equal(inner?.name, 'Child')
  assert.equal(inner?.data?.qualifiedName, 'Outer.Child')

  // 类体 / 非类位置不返回。
  assert.deepEqual(preparePythonTypeHierarchy(index, 'pkg/dogs.py', positionOfNeedle(dogText, 'pass')), [])
  assert.deepEqual(preparePythonTypeHierarchy(index, 'pkg/dogs.py', { line: 99, character: 0 }), [])
  assert.deepEqual(preparePythonTypeHierarchy(index, 'missing.py', { line: 0, character: 0 }), [])
})

test('supertypes：解析工作区内直接基类（相对导入 / 别名 / 模块路径 / re-export / .pyi / 嵌套 / 泛型）', () => {
  const index = memoryIndex()
  const dog = prepareAt(index, 'pkg/dogs.py', 'class Dog', 0, 6)[0]
  assert.ok(dog)
  const animal = pythonTypeHierarchySupertypes(index, dog)
  assert.deepEqual(animal.map((item) => [item.name, item.uri]), [['Animal', 'pkg/base.py']])

  // 多继承按声明顺序返回（别名 Mix → 真实类名 Mixin）。
  const guardDog = prepareAt(index, 'pkg/dogs.py', 'class GuardDog', 0, 6)[0]
  assert.ok(guardDog)
  assert.deepEqual(
    pythonTypeHierarchySupertypes(index, guardDog).map((item) => item.name),
    ['Dog', 'Mixin'],
  )
  const mixin = pythonTypeHierarchySupertypes(index, guardDog)[1]
  assert.equal(mixin?.uri, 'pkg/base.py')

  // import pkg.dogs as dogs → dogs.Dog。
  const appDog = prepareAt(index, 'app.py', 'class AppDog', 0, 6)[0]
  assert.ok(appDog)
  assert.deepEqual(pythonTypeHierarchySupertypes(index, appDog).map((item) => `${item.name}@${item.uri}`), [
    'Dog@pkg/dogs.py',
  ])

  // from pkg import ExportedAnimal（pkg/__init__.py re-export）与 from ... import ... as 别名。
  const reexport = prepareAt(index, 'app.py', 'class ReexportPet', 0, 6)[0]
  const alias = prepareAt(index, 'app.py', 'class AliasPet', 0, 6)[0]
  assert.deepEqual(pythonTypeHierarchySupertypes(index, reexport).map((item) => [item.name, item.uri]), [
    ['Animal', 'pkg/base.py'],
  ])
  assert.deepEqual(pythonTypeHierarchySupertypes(index, alias).map((item) => [item.name, item.uri]), [
    ['Animal', 'pkg/base.py'],
  ])

  // .pyi 文件同样解析。
  const stubChild = prepareAt(index, 'stubs.pyi', 'class StubChild', 0, 6)[0]
  assert.deepEqual(pythonTypeHierarchySupertypes(index, stubChild).map((item) => [item.name, item.uri]), [
    ['StubBase', 'stubs.pyi'],
  ])

  // 嵌套类基类：Outer.Child(Base) → Outer.Base；Top(Outer.Base) → Outer.Base。
  const nestedChild = prepareAt(index, 'nested.py', 'class Child', 0, 6)[0]
  const nestedTop = prepareAt(index, 'nested.py', 'class Top', 0, 6)[0]
  assert.deepEqual(pythonTypeHierarchySupertypes(index, nestedChild).map((item) => item.data?.qualifiedName), [
    'Outer.Base',
  ])
  assert.deepEqual(pythonTypeHierarchySupertypes(index, nestedTop).map((item) => item.data?.qualifiedName), [
    'Outer.Base',
  ])

  // object / 未知外部基类省略，不伪造条目。
  for (const name of ['ExternalSub', 'Unknown', 'GenericBase']) {
    const item = prepareAt(index, 'external.py', `class ${name}`, 0, 6)[0]
    assert.ok(item)
    assert.deepEqual(pythonTypeHierarchySupertypes(index, item), [], name)
  }

  // 客户端回传 item 时即使丢了 data，也能按 uri/name/selectionRange 还原。
  const { data: _data, ...withoutData } = dog
  assert.deepEqual(pythonTypeHierarchySupertypes(index, withoutData).map((item) => item.name), ['Animal'])
  // 伪造/未知条目返回空。
  assert.deepEqual(
    pythonTypeHierarchySupertypes(index, {
      ...withoutData,
      uri: 'nowhere.py',
      name: 'Ghost',
    }),
    [],
  )
})

test('subtypes：返回工作区内直接子类（去重、稳定排序、不把间接子类算作直接）', () => {
  const index = memoryIndex()
  const animal = prepareAt(index, 'pkg/base.py', 'class Animal', 0, 6)[0]
  assert.ok(animal)
  assert.deepEqual(
    pythonTypeHierarchySubtypes(index, animal).map((item) => `${item.name}@${item.uri}`),
    ['AliasPet@app.py', 'Dog@pkg/dogs.py', 'Mammal@pkg/base.py', 'ReexportPet@app.py'],
  )

  const dog = prepareAt(index, 'pkg/dogs.py', 'class Dog', 0, 6)[0]
  assert.deepEqual(
    pythonTypeHierarchySubtypes(index, dog).map((item) => `${item.name}@${item.uri}`),
    ['AppDog@app.py', 'GuardDog@pkg/dogs.py', 'Puppy@pkg/dogs.py'],
  )

  const puppy = prepareAt(index, 'pkg/dogs.py', 'class Puppy', 0, 6)[0]
  assert.deepEqual(pythonTypeHierarchySubtypes(index, puppy), [])
  const outerBase = pythonTypeHierarchySupertypes(index, prepareAt(index, 'nested.py', 'class Top', 0, 6)[0])[0]
  assert.deepEqual(pythonTypeHierarchySubtypes(index, outerBase).map((item) => item.data?.qualifiedName), [
    'Outer.Child',
    'Top',
  ])
})

test('解析补充：from . import 子模块、import 包路径、通配导入都能解析工作区基类', () => {
  const extraFiles = {
    ...FILES,
    'pkg/helpers.py': 'class Helper:\n    pass\n',
    'pkg/use_helpers.py': [
      'from . import helpers as h',
      'import pkg.dogs',
      'from pkg.base import *',
      'from pkg.base import Animal as DirectAnimal',
      '',
      '',
      'class UsesHelpers(h.Helper):',
      '    pass',
      '',
      '',
      'class UsesModule(pkg.dogs.Dog):',
      '    pass',
      '',
      '',
      'class StarChild(Animal):',
      '    pass',
      '',
      '',
      'class DirectPet(DirectAnimal):',
      '    pass',
      '',
    ].join('\n'),
  }
  const index = memoryIndex(extraFiles)
  const usesHelpers = preparePythonTypeHierarchy(
    index,
    'pkg/use_helpers.py',
    positionOfNeedle(extraFiles['pkg/use_helpers.py'], 'UsesHelpers', 0, 2),
  )[0]
  const usesModule = preparePythonTypeHierarchy(
    index,
    'pkg/use_helpers.py',
    positionOfNeedle(extraFiles['pkg/use_helpers.py'], 'UsesModule', 0, 2),
  )[0]
  const starChild = preparePythonTypeHierarchy(
    index,
    'pkg/use_helpers.py',
    positionOfNeedle(extraFiles['pkg/use_helpers.py'], 'StarChild', 0, 2),
  )[0]
  const directPet = preparePythonTypeHierarchy(
    index,
    'pkg/use_helpers.py',
    positionOfNeedle(extraFiles['pkg/use_helpers.py'], 'DirectPet', 0, 2),
  )[0]
  assert.deepEqual(pythonTypeHierarchySupertypes(index, usesHelpers).map((item) => [item.name, item.uri]), [
    ['Helper', 'pkg/helpers.py'],
  ])
  assert.deepEqual(pythonTypeHierarchySupertypes(index, usesModule).map((item) => [item.name, item.uri]), [
    ['Dog', 'pkg/dogs.py'],
  ])
  assert.deepEqual(pythonTypeHierarchySupertypes(index, starChild).map((item) => [item.name, item.uri]), [
    ['Animal', 'pkg/base.py'],
  ])
  assert.deepEqual(pythonTypeHierarchySupertypes(index, directPet).map((item) => [item.name, item.uri]), [
    ['Animal', 'pkg/base.py'],
  ])
})

// ─────────────────────────── mock workspace / provider ───────────────────────────

test('collectPythonTypeHierarchyFiles：递归 list、跳过依赖缓存目录、传 root、上限与 search 回退', async () => {
  const tree = {
    '': [
      { uri: 'a.py', name: 'a.py', kind: 'file' },
      { uri: 'b.txt', name: 'b.txt', kind: 'file' },
      { uri: 'node_modules', name: 'node_modules', kind: 'directory' },
      { uri: '.venv', name: '.venv', kind: 'directory' },
      { uri: 'pkg', name: 'pkg', kind: 'directory' },
    ],
    pkg: [
      { uri: 'pkg/base.py', name: 'base.py', kind: 'file' },
      { uri: 'pkg/__init__.py', name: '__init__.py', kind: 'file' },
      { uri: 'pkg/types.pyi', name: 'types.pyi', kind: 'file' },
    ],
    node_modules: [{ uri: 'node_modules/x.py', name: 'x.py', kind: 'file' }],
    '.venv': [{ uri: '.venv/y.py', name: 'y.py', kind: 'file' }],
  }
  const calls = []
  const workspace = {
    async list(uri, root) {
      calls.push([uri, root])
      return tree[uri] ?? []
    },
    async readFile() {
      return undefined
    },
    async exists() {
      return false
    },
    async search() {
      return []
    },
  }
  const files = await collectPythonTypeHierarchyFiles(workspace, '/root', 50)
  assert.deepEqual(files, ['a.py', 'pkg/base.py', 'pkg/__init__.py', 'pkg/types.pyi'])
  assert.equal(calls.every(([, root]) => root === '/root'), true, 'ctx.root forwarded to workspace port')
  const limited = await collectPythonTypeHierarchyFiles(workspace, '/root', 2)
  assert.equal(limited.length, 2)

  // list 不提供任何文件时退回 search。
  const searchOnly = {
    async list() {
      return []
    },
    async readFile() {
      return undefined
    },
    async exists() {
      return false
    },
    async search(query) {
      assert.equal(query.query, 'class')
      return query.glob === '*.py'
        ? [{ uri: 'found.py', line: 0, character: 0 }]
        : [{ uri: 'stub.pyi', line: 0, character: 0 }]
    },
  }
  assert.deepEqual(await collectPythonTypeHierarchyFiles(searchOnly, '/root'), ['found.py', 'stub.pyi'])
})

test('python#type-hierarchy provider：descriptor / 无端口 / 取消 / handle 错误特征', async () => {
  const provider = createPythonTypeHierarchyProvider()
  assert.equal(PYTHON_V2_PROVIDER_IDS.typeHierarchy, 'python#type-hierarchy')
  assert.equal(provider.id, 'python#type-hierarchy')
  assert.equal(provider.role, 'native-semantic')
  assert.equal(providerDescriptorProblem(provider), undefined)
  assert.equal(providerMatchesManifest(PYTHON_V2_MANIFEST, provider), undefined)
  assert.deepEqual(provider.features, [
    { id: 'typeHierarchyPrepare', version: 1 },
    { id: 'typeHierarchySupertypes', version: 1 },
    { id: 'typeHierarchySubtypes', version: 1 },
  ])
  assert.deepEqual(
    PYTHON_V2_MANIFEST.providers.find((entry) => entry.id === 'type-hierarchy'),
    {
      id: 'type-hierarchy',
      role: 'native-semantic',
      name: 'Python type hierarchy',
      scope: 'language',
      languages: ['python'],
      features: [
        { id: 'typeHierarchyPrepare', version: 1 },
        { id: 'typeHierarchySupertypes', version: 1 },
        { id: 'typeHierarchySubtypes', version: 1 },
      ],
    },
  )

  const noPort = createPythonTypeHierarchyProvider()
  const result = await noPort.handle(
    'typeHierarchyPrepare',
    1,
    { uri: 'a.py', position: { line: 0, character: 0 } },
    ctxOf('python#type-hierarchy'),
  )
  assert.deepEqual(result, [])

  const aborted = new AbortController()
  aborted.abort(new Error('aborted by test'))
  await assert.rejects(
    () =>
      noPort.handle(
        'typeHierarchyPrepare',
        1,
        { uri: 'a.py', position: { line: 0, character: 0 } },
        ctxOf('python#type-hierarchy', { signal: aborted.signal }),
      ),
    /aborted by test/u,
  )
  await assert.rejects(
    () =>
      handlePythonTypeHierarchyRequest(
        'hover',
        {},
        ctxOf('python#type-hierarchy'),
        {
          async list() {
            return []
          },
          async readFile() {
            return undefined
          },
          async exists() {
            return false
          },
          async search() {
            return []
          },
        },
      ),
    /does not implement feature "hover"/u,
  )
})

// ─────────────────────────── 真实工作区端口 / 平台注册 ───────────────────────────

async function writeFixture(root) {
  for (const [relative, text] of Object.entries(FILES)) {
    const absolute = join(root, relative)
    await mkdir(join(absolute, '..'), { recursive: true })
    await writeFile(absolute, text)
  }
}

test('★ 真实工作区 fixture：registerPythonV2 选择 python#type-hierarchy，prepare → supertypes → subtypes 闭环', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-python-type-hierarchy-'))
  const workspace = createWorkspaceReadPort({ root })
  const platform = new LanguagePlatform()
  const registration = registerPythonV2(platform, { workspace: () => workspace })
  try {
    await writeFixture(root)
    assert.equal(platform.reconcile('python').ok, true)

    // provider 选择：typeHierarchy 只落在 native-semantic provider；callHierarchy 仍由
    // pyright 声明（真实 pyright 握手后的收窄由 real-v2-pyright.test.mjs 验证）。
    for (const name of ['typeHierarchyPrepare', 'typeHierarchySupertypes', 'typeHierarchySubtypes']) {
      assert.deepEqual(platform.resolveFeatureProviders(name, 1, 'python'), ['python#type-hierarchy'], name)
    }
    for (const name of ['callHierarchyPrepare', 'callHierarchyIncomingCalls', 'callHierarchyOutgoingCalls']) {
      assert.deepEqual(platform.resolveFeatureProviders(name, 1, 'python'), ['python#pyright'], name)
    }
    assert.deepEqual(platform.resolveFeatureProviders('codeActions', 1, 'python'), [
      'python#pyright',
      'python#refactor',
    ])

    const signal = new AbortController().signal
    const dogText = FILES['pkg/dogs.py']
    const prepare = await platform.requestFeature({
      root,
      feature: 'typeHierarchyPrepare',
      languageId: 'python',
      request: { uri: 'pkg/dogs.py', position: positionOfNeedle(dogText, 'class Dog', 0, 6) },
      signal,
    })
    assert.equal(prepare.ok, true, JSON.stringify(prepare.ok ? {} : prepare.failure))
    assert.deepEqual(prepare.providers, ['python#type-hierarchy'])
    assert.equal(prepare.value.length, 1)
    const dog = prepare.value[0]
    assert.equal(dog.name, 'Dog')
    assert.equal(dog.kind, 'class')
    assert.equal(dog.uri, 'pkg/dogs.py')
    assert.deepEqual(dog.selectionRange, rangeOfNeedle(dogText, 'Dog'))

    const supertypes = await platform.requestFeature({
      root,
      feature: 'typeHierarchySupertypes',
      languageId: 'python',
      request: { item: dog },
      signal,
    })
    assert.equal(supertypes.ok, true, JSON.stringify(supertypes.ok ? {} : supertypes.failure))
    assert.deepEqual(supertypes.value.map((item) => [item.name, item.uri]), [['Animal', 'pkg/base.py']])

    const subtypes = await platform.requestFeature({
      root,
      feature: 'typeHierarchySubtypes',
      languageId: 'python',
      request: { item: supertypes.value[0] },
      signal,
    })
    assert.equal(subtypes.ok, true, JSON.stringify(subtypes.ok ? {} : subtypes.failure))
    assert.deepEqual(
      subtypes.value.map((item) => `${item.name}@${item.uri}`),
      ['AliasPet@app.py', 'Dog@pkg/dogs.py', 'Mammal@pkg/base.py', 'ReexportPet@app.py'],
    )

    // 再次用 subtypes 中回的的 Dog 条目做 prepare 后的 supertypes，证明条目可往返。
    const dogItem = subtypes.value.find((item) => item.name === 'Dog')
    const roundTrip = await platform.requestFeature({
      root,
      feature: 'typeHierarchySupertypes',
      languageId: 'python',
      request: { item: { ...dogItem, data: undefined } },
      signal,
    })
    assert.equal(roundTrip.ok, true, JSON.stringify(roundTrip.ok ? {} : roundTrip.failure))
    assert.deepEqual(roundTrip.value.map((item) => item.name), ['Animal'])
  } finally {
    registration.dispose()
    platform.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
