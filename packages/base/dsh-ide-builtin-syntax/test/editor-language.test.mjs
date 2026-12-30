/**
 * W7/W2 内置语法包测试：
 * - 全部语言描述符 / 编辑器贡献通过 shared 契约校验，扩展名 / 文件名不重复；
 * - 完整迁移映射（原 `dsh-ide-files` 静态表除已迁出语言外的全部模式）与
 *   已迁出语言包（Python / TypeScript / Vue / Java）不冲突；
 * - 真实 `EditorLanguageRegistry` 注册、文件解析、纯文本回退与懒加载；
 * - 行式 JSON tokenizer 与客户端入口（`apply` / 平台缺席 / effect 清理）。
 *
 * 跑法：package.json 的 test 先 `tsc -p tsconfig.client.json --outDir .scratch/client`
 * 编译到 `.scratch/client`；依赖 `dsh-ide-languages/lib/client/registry.js`（lead 统一 build）。
 * 纯 Node，无 DOM。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { StringStream } from '@codemirror/language'

const { languageDescriptorProblem, editorContributionProblem } = await import(
  '@zhangzhian/dsh-ide-shared/language-v2'
)
const {
  BUILTIN_LANGUAGE_DESCRIPTORS,
  BUILTIN_EDITOR_CONTRIBUTIONS,
  registerBuiltinSyntax,
} = await import('../.scratch/client/client/editor-language.js')
const clientEntry = await import('../.scratch/client/client/index.js')
const { jsonlMode } = await import('../.scratch/client/client/jsonl.js')
const { EditorLanguageRegistry } = await import('../../dsh-ide-languages/lib/client/registry.js')

/** 原静态表里除已迁出语言包外全部模式的期望映射（防止迁移丢能力）。 */
const EXPECTED_EXTENSIONS = {
  json: ['.json', '.jsonc', '.json5'],
  markdown: ['.md', '.markdown', '.mdx'],
  html: ['.html', '.htm', '.xhtml', '.svelte'],
  css: ['.css'],
  yaml: ['.yaml', '.yml'],
  c: ['.c', '.h'],
  cpp: ['.cpp', '.cc', '.cxx', '.hpp', '.hh'],
  csharp: ['.cs'],
  kotlin: ['.kt', '.kts'],
  scala: ['.scala'],
  dart: ['.dart'],
  'objective-c': ['.m', '.mm'],
  rust: ['.rs'],
  go: ['.go'],
  ruby: ['.rb', '.ex', '.exs'],
  php: ['.php'],
  swift: ['.swift'],
  lua: ['.lua'],
  perl: ['.pl', '.pm'],
  r: ['.r'],
  julia: ['.jl'],
  clojure: ['.clj', '.cljs', '.edn'],
  haskell: ['.hs'],
  erlang: ['.erl', '.hrl'],
  sql: ['.sql'],
  graphql: ['.graphql', '.gql'],
  xml: ['.xml', '.svg'],
  toml: ['.toml'],
  properties: ['.ini', '.cfg', '.conf', '.env', '.properties'],
  shell: ['.sh', '.bash', '.zsh', '.fish'],
  powershell: ['.ps1'],
  batch: ['.bat', '.cmd', '.vb'],
  dockerfile: ['.dockerfile'],
  nginx: ['.nginx'],
  diff: ['.diff', '.patch'],
  pascal: ['.pas'],
  scheme: ['.scm'],
  tcl: ['.tcl'],
  sass: ['.scss', '.sass', '.less'],
  stylus: ['.styl'],
  pug: ['.pug', '.jade'],
  jsonl: ['.jsonl', '.ndjson'],
}

/** 期望的精确文件名声明（保留下来的无扩展名 / 点文件行为）。 */
const EXPECTED_FILE_NAMES = {
  properties: ['.env'],
  shell: ['Makefile', 'makefile', 'GNUmakefile', 'gnumakefile'],
  dockerfile: ['Dockerfile', 'dockerfile'],
}

/** 按 key 排序的对象，便于 deepEqual 与书写顺序解耦。 */
function sortedObject(value) {
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)))
}

/** 从已迁出语言包源码的 `extensions: [...]` 字面量提取扩展名。 */
function claimedExtensionsOf(relativeSource) {
  const text = readFileSync(new URL(relativeSource, import.meta.url), 'utf8')
  const extensions = []
  for (const match of text.matchAll(/extensions:\s*\[([^\]]*)\]/gu)) {
    for (const item of match[1].matchAll(/['"]([^'"]+)['"]/gu)) extensions.push(item[1])
  }
  return extensions
}

const MIGRATED_LANGUAGE_SOURCES = [
  '../../../languages/dsh-ide-lang-python/src/client/editor-language.ts',
  '../../../languages/dsh-ide-lang-typescript/src/client/editor-language.ts',
  '../../../languages/dsh-ide-lang-vue/src/client/editor-language.ts',
  '../../../languages/dsh-ide-lang-java/src/client/editor-language.ts',
]

test('全部内置语言描述符与编辑器贡献通过 shared 契约校验，且扩展名/文件名不重复', () => {
  assert.ok(BUILTIN_LANGUAGE_DESCRIPTORS.length >= 40, `内置语言太少：${BUILTIN_LANGUAGE_DESCRIPTORS.length}`)
  assert.equal(BUILTIN_EDITOR_CONTRIBUTIONS.length, BUILTIN_LANGUAGE_DESCRIPTORS.length)

  const descriptorIds = new Set()
  const extensionOwners = new Map()
  const fileNameOwners = new Map()
  for (const descriptor of BUILTIN_LANGUAGE_DESCRIPTORS) {
    assert.equal(languageDescriptorProblem(descriptor), undefined, `描述符非法：${descriptor.id}`)
    assert.equal(descriptorIds.has(descriptor.id), false, `语言 id 重复：${descriptor.id}`)
    descriptorIds.add(descriptor.id)
    for (const extension of descriptor.fileMatch.extensions) {
      const owner = extensionOwners.get(extension)
      assert.equal(
        owner,
        undefined,
        `扩展名 ${extension} 同时被 ${String(owner)} 和 ${descriptor.id} 认领`,
      )
      extensionOwners.set(extension, descriptor.id)
    }
    for (const fileName of descriptor.fileMatch.fileNames ?? []) {
      const owner = fileNameOwners.get(fileName)
      assert.equal(
        owner,
        undefined,
        `文件名 ${fileName} 同时被 ${String(owner)} 和 ${descriptor.id} 认领`,
      )
      fileNameOwners.set(fileName, descriptor.id)
    }
  }

  const contributionIds = new Set()
  const coveredLanguages = new Set()
  for (const contribution of BUILTIN_EDITOR_CONTRIBUTIONS) {
    assert.equal(editorContributionProblem(contribution), undefined, `贡献非法：${contribution.id}`)
    assert.equal(contribution.id, `${contribution.languageId}-builtin`)
    assert.equal(descriptorIds.has(contribution.languageId), true, `${contribution.id} 没有对应语言描述符`)
    assert.notEqual(contribution.editing, undefined, `${contribution.id} 缺编辑元数据`)
    assert.equal(typeof contribution.syntax?.load, 'function', `${contribution.id} 缺 syntax.load`)
    assert.equal(contribution.snippets, undefined, '内置语法包不声明片段')
    assert.equal(contribution.structure, undefined, '内置语法包不声明结构兜底')
    assert.equal(contribution.embedded, undefined, '内置语法包不声明嵌入语言')
    assert.equal(contributionIds.has(contribution.id), false, `贡献 id 重复：${contribution.id}`)
    contributionIds.add(contribution.id)
    assert.equal(coveredLanguages.has(contribution.languageId), false, `语言 ${contribution.languageId} 有多个贡献`)
    coveredLanguages.add(contribution.languageId)
  }
  assert.equal(coveredLanguages.size, BUILTIN_LANGUAGE_DESCRIPTORS.length)
})

test('迁移映射覆盖原静态表全部未迁出模式，且不重复认领已迁出语言包的扩展名', () => {
  const actualExtensions = Object.fromEntries(
    BUILTIN_LANGUAGE_DESCRIPTORS.map((descriptor) => [descriptor.id, [...descriptor.fileMatch.extensions]]),
  )
  assert.deepEqual(sortedObject(actualExtensions), sortedObject(EXPECTED_EXTENSIONS))

  const actualFileNames = Object.fromEntries(
    BUILTIN_LANGUAGE_DESCRIPTORS
      .filter((descriptor) => descriptor.fileMatch.fileNames !== undefined)
      .map((descriptor) => [descriptor.id, [...descriptor.fileMatch.fileNames]]),
  )
  assert.deepEqual(sortedObject(actualFileNames), sortedObject(EXPECTED_FILE_NAMES))

  const migratedExtensions = new Set(MIGRATED_LANGUAGE_SOURCES.flatMap(claimedExtensionsOf))
  for (const reserved of [
    '.py',
    '.pyi',
    '.js',
    '.jsx',
    '.mjs',
    '.cjs',
    '.ts',
    '.tsx',
    '.mts',
    '.cts',
    '.vue',
    '.java',
  ]) {
    assert.ok(migratedExtensions.has(reserved), `已迁出语言包源码里没找到保留扩展名 ${reserved}（守卫提取失效）`)
  }
  const overlap = [...extensionOwnersOf(BUILTIN_LANGUAGE_DESCRIPTORS)].filter((extension) =>
    migratedExtensions.has(extension),
  )
  assert.deepEqual(overlap, [], `内置语法包重复认领了已迁出语言包的扩展名：${overlap.join(', ')}`)
})

/** 内置描述符声明的全部扩展名。 */
function extensionOwnersOf(descriptors) {
  return new Set(descriptors.flatMap((descriptor) => descriptor.fileMatch.extensions))
}

test('EditorLanguageRegistry：注册全部语言/贡献、文件解析与空注册表纯文本回退', () => {
  const empty = new EditorLanguageRegistry()
  assert.deepEqual(empty.resolveFile('a.rs'), {}, '空注册表不认任何文件')
  assert.equal(empty.resolveFile('a.rs').contribution, undefined)
  assert.equal(empty.languageOf('a.rs'), undefined)

  const registry = new EditorLanguageRegistry()
  const dispose = registerBuiltinSyntax(registry)
  assert.equal(registry.languages().length, BUILTIN_LANGUAGE_DESCRIPTORS.length)
  assert.equal(registry.list().length, BUILTIN_EDITOR_CONTRIBUTIONS.length)

  for (const descriptor of BUILTIN_LANGUAGE_DESCRIPTORS) {
    assert.equal(registry.language(descriptor.id), descriptor)
    assert.equal(registry.syntaxStateOf(descriptor.id), 'idle', '注册/解析不触发语法加载')
    const sample = `src/sample${descriptor.fileMatch.extensions[0]}`
    const resolved = registry.resolveFile(sample)
    assert.equal(resolved.descriptor, descriptor, sample)
    assert.equal(resolved.contribution?.languageId, descriptor.id, sample)
    assert.equal(resolved.contribution?.id, `${descriptor.id}-builtin`)
    for (const fileName of descriptor.fileMatch.fileNames ?? []) {
      assert.equal(registry.languageOf(`dir/${fileName}`), descriptor.id, `精确文件名 ${fileName} 没命中`)
    }
  }

  // 扩展名从最后一个 '.' 取小写带点；路径只影响首行/精确文件名。
  assert.equal(registry.languageOf('a.rs'), 'rust')
  assert.equal(registry.languageOf('src/main.rs'), 'rust')
  assert.equal(registry.languageOf('a.test.rs'), 'rust')
  assert.equal(registry.languageOf('a.RS'), 'rust')
  assert.equal(registry.languageOf('data.json'), 'json')
  assert.equal(registry.languageOf('tsconfig.jsonc'), 'json')
  assert.equal(registry.languageOf('README.md'), 'markdown')
  assert.equal(registry.languageOf('styles.css'), 'css')
  assert.equal(registry.languageOf('script.sh'), 'shell')
  assert.equal(registry.languageOf('Dockerfile'), 'dockerfile')
  assert.equal(registry.languageOf('src/Dockerfile'), 'dockerfile')
  assert.equal(registry.languageOf('Makefile'), 'shell')
  assert.equal(registry.languageOf('GNUmakefile'), 'shell')
  assert.equal(registry.languageOf('.env'), 'properties')
  assert.equal(registry.languageOf('config.env'), 'properties')
  assert.equal(registry.languageOf('foo.unknown'), undefined)
  assert.equal(registry.languageOf('a.rs.bak'), undefined)

  // 已迁出语言不在本包注册表里（由各自语言包声明）。
  for (const file of ['a.py', 'a.js', 'a.ts', 'a.tsx', 'a.vue', 'a.java']) {
    assert.equal(registry.languageOf(file), undefined, `${file} 不该被内置语法包认领`)
  }

  // 注销后回到空表；返回的清理闭包幂等。
  dispose()
  dispose()
  assert.equal(registry.languages().length, 0)
  assert.equal(registry.list().length, 0)
  assert.deepEqual(registry.resolveFile('a.rs'), {})
})

test('loadSyntax：全部内置语言懒加载一次并返回可挂载的 CodeMirror 扩展', async () => {
  const registry = new EditorLanguageRegistry()
  const loads = new Map()
  const disposers = []
  try {
    for (const contribution of BUILTIN_EDITOR_CONTRIBUTIONS) {
      const syntax = contribution.syntax
      assert.notEqual(syntax, undefined)
      const originalLoad = syntax.load
      assert.equal(typeof originalLoad, 'function')
      disposers.push(
        registry.register({
          ...contribution,
          syntax: {
            load: async () => {
              loads.set(contribution.languageId, (loads.get(contribution.languageId) ?? 0) + 1)
              return originalLoad.call(syntax)
            },
          },
        }),
      )
    }

    for (const descriptor of BUILTIN_LANGUAGE_DESCRIPTORS) {
      assert.equal(loads.get(descriptor.id) ?? 0, 0, `${descriptor.id} 在 loadSyntax 之前被构造`)
      const support = await registry.loadSyntax(descriptor.id)
      assert.ok(support !== null && typeof support === 'object', `${descriptor.id} 没有返回语法支持`)
      assert.equal(support.languageId, descriptor.id)
      assert.ok(
        support.extension !== undefined && support.extension !== null,
        `${descriptor.id} 的语法扩展为空`,
      )
      // 真实挂进 EditorState，确认返回的是合法 CodeMirror 扩展。
      const state = EditorState.create({ doc: 'sample', extensions: support.extension })
      assert.ok(state.doc.length > 0)
      assert.equal(registry.syntaxStateOf(descriptor.id), 'loaded')
      const again = await registry.loadSyntax(descriptor.id)
      assert.equal(again, support, `${descriptor.id} 第二次 loadSyntax 应命中缓存`)
      assert.equal(loads.get(descriptor.id), 1, `${descriptor.id} 的 load 被调用超过一次`)
    }
  } finally {
    for (const dispose of disposers.reverse()) dispose()
  }
})

test('行式 JSON tokenizer 保留（jsonlMode）：满足 / 且逐 token 分类', () => {
  assert.equal(jsonlMode.name, 'jsonl')
  const state = jsonlMode.startState()
  assert.deepEqual(state, {})
  const stream = new StringStream('{"a": 1, "b": true}', 4, 4)
  const tokens = []
  for (let index = 0; index < 12; index += 1) {
    // StreamLanguage 每轮 token 前会把 start 对齐到 pos；这里直接调 token 自行对齐。
    stream.start = stream.pos
    const token = jsonlMode.token(stream, state)
    if (token !== null) tokens.push([token, stream.start, stream.pos])
  }
  assert.deepEqual(tokens, [
    ['punctuation', 0, 1],
    ['string', 1, 4],
    ['punctuation', 4, 5],
    ['number', 6, 7],
    ['punctuation', 7, 8],
    ['string', 9, 12],
    ['punctuation', 12, 13],
    ['atom', 14, 18],
    ['punctuation', 18, 19],
  ])
})

test('客户端入口：apply 经 devtoolsEditorLanguages 注册全部内置语言，平台缺席安静跳过', () => {
  assert.equal(clientEntry.name, 'dsh-ide-builtin-syntax')
  assert.equal(typeof clientEntry.apply, 'function')
  assert.equal(clientEntry.BUILTIN_LANGUAGE_DESCRIPTORS, BUILTIN_LANGUAGE_DESCRIPTORS)
  assert.equal(clientEntry.BUILTIN_EDITOR_CONTRIBUTIONS, BUILTIN_EDITOR_CONTRIBUTIONS)

  const registry = new EditorLanguageRegistry()
  const dependencies = []
  const labels = []
  const disposers = []
  clientEntry.apply({
    inject(deps, callback) {
      dependencies.push(deps)
      callback({
        devtoolsEditorLanguages: registry,
        effect(disposer, label) {
          labels.push(label)
          disposers.push(disposer())
        },
      })
    },
  })
  assert.deepEqual(dependencies, [['devtoolsEditorLanguages']])
  assert.equal(registry.languages().length, BUILTIN_LANGUAGE_DESCRIPTORS.length)
  assert.equal(registry.list().length, BUILTIN_EDITOR_CONTRIBUTIONS.length)
  assert.equal(labels.length, 1)
  assert.match(labels[0], /dsh-ide-builtin-syntax/u)
  assert.equal(typeof disposers[0], 'function')
  disposers[0]()
  disposers[0]()
  assert.equal(registry.languages().length, 0)
  assert.equal(registry.list().length, 0)

  // 平台缺席：拿不到服务 → 不注册、不挂 effect、不抛。
  let absentEffects = 0
  assert.doesNotThrow(() =>
    clientEntry.apply({
      inject(_deps, callback) {
        callback({
          get(name) {
            assert.equal(name, 'devtoolsEditorLanguages')
            return undefined
          },
          effect() {
            absentEffects += 1
          },
        })
      },
    }),
  )
  assert.equal(absentEffects, 0)

  // 只有 get() 可用（旧作用域形状）时也能拿到注册表。
  const getRegistry = new EditorLanguageRegistry()
  const getDisposers = []
  clientEntry.apply({
    inject(_deps, callback) {
      callback({
        get(name) {
          return name === 'devtoolsEditorLanguages' ? getRegistry : undefined
        },
        effect(disposer) {
          getDisposers.push(disposer())
        },
      })
    },
  })
  assert.equal(getRegistry.languages().length, BUILTIN_LANGUAGE_DESCRIPTORS.length)
  for (const dispose of getDisposers) dispose()
  assert.equal(getRegistry.languages().length, 0)
})
