/**
 * **CodeMirror 运行时共享回归测试**（跨 5 个客户端 bundle）。
 *
 * 背景：语言包 / builtin-syntax 各自把 `@codemirror/state` 内联进自己的客户端
 * bundle 时，语法扩展进入 files 的 CodeMirror 会抛
 * `Unrecognized extension value in extension set (... multiple instances of
 * @codemirror/state ...)`，编辑器被静默降级成纯文本。本测试同时钉住：
 *
 * 1. 5 个消费包的 manifest 声明了 files 依赖与 `dsh.client.external`；
 * 2. 它们的客户端 bundle 只从 files 客户端半取 CodeMirror 运行时，不再内联
 *    `EditorState` / `EditorView` / `StreamLanguage` 等副本；
 * 3. files 客户端 bundle 导出了共享运行时（state/view/language/语法工厂/legacy 模式）；
 * 4. 行为验证：真的执行消费包 bundle，拿到各语言贡献的语法扩展，放进 files
 *    导出的 `EditorState` 构造并解析语法树，必须产生实际高亮 token。
 *
 * 读的是构建产物 `client/client.js`（与 `bundle.test.mjs` / 根仓库的
 * `test/design-tokens.test.mjs` 同口径）：先跑各包 build 再跑测试。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
// 测试只用 `@lezer/highlight` 的纯函数把语法树转成高亮 token；运行时本身来自
// files 客户端 bundle 导出的 `EditorState` / `ensureSyntaxTree` / `defaultHighlightStyle`。
import { highlightTree } from '@lezer/highlight'
import { installDom } from './dom.mjs'

installDom()

const require_ = createRequire(import.meta.url)
const HERE = dirname(fileURLToPath(import.meta.url))
const FILES_ROOT = join(HERE, '..', '..')
const REPO_ROOT = join(HERE, '..', '..', '..', '..', '..')
const FILES_CLIENT_MODULE = '@zhangzhian/dsh-ide-files/client'

/** 平台在运行时提供的种子模块。 */
const SEED_MODULES = new Set([
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
])

/** 5 个消费包：builtin-syntax + 4 个语言包。 */
const CONSUMERS = [
  ['builtin-syntax', join(REPO_ROOT, 'packages', 'base', 'dsh-ide-builtin-syntax')],
  ['java', join(REPO_ROOT, 'packages', 'languages', 'dsh-ide-lang-java')],
  ['python', join(REPO_ROOT, 'packages', 'languages', 'dsh-ide-lang-python')],
  ['typescript', join(REPO_ROOT, 'packages', 'languages', 'dsh-ide-lang-typescript')],
  ['vue', join(REPO_ROOT, 'packages', 'languages', 'dsh-ide-lang-vue')],
]

/** files 客户端 bundle 必须导出的共享运行时名字。 */
const FILES_RUNTIME_EXPORTS = [
  'EditorState',
  'EditorView',
  'StreamLanguage',
  'javascript',
  'java',
  'python',
  'html',
  'css',
  'json',
  'markdown',
  'yaml',
  'c',
  'rust',
  'go',
  'standardSQL',
  'powerShell',
  'dockerFile',
  'shell',
  'pug',
]

/** 各语言用于解析 / 高亮的样例（键 = contribution.languageId）。 */
const SAMPLES = {
  json: '{\n  "name": "demo",\n  "count": 42\n}',
  markdown: '# Title\n\n**bold** and `code`\n',
  html: '<div class="x">hello</div>',
  css: '.a { color: red; }',
  yaml: 'name: demo\nitems:\n  - one\n',
  java: 'package demo;\npublic class A { int x = 1; }',
  python: 'def f(x):\n    return x + 1\n',
  javascript: 'const x = 1\nfunction f() { return x }',
  typescript: 'interface A { x: number }\nconst a: A = { x: 1 }',
  vue: '<template><div>{{ x }}</div></template>\n<script setup lang="ts">\nconst x = 1\n</script>',
  rust: 'fn main() { let x = 1; println!("{}", x); }',
  shell: '#!/bin/sh\necho "hello"\n',
}

/** 必需被行为测试覆盖的语言 id，防止样例/注册变化后测试静默跳过。 */
const REQUIRED_SAMPLE_LANGUAGES = [
  'json',
  'markdown',
  'html',
  'css',
  'yaml',
  'java',
  'python',
  'javascript',
  'typescript',
  'vue',
  'rust',
  'shell',
]

/** 平台种子模块的测试替身；缺的只会是被测 bundle 漏出的外部依赖。 */
function seedRequire(id) {
  if (id === 'react') return require_('react')
  if (id === 'react/jsx-runtime') return require_('react/jsx-runtime')
  if (id === 'react-dom') return require_('react-dom')
  if (id === 'react-dom/client') return require_('react-dom/client')
  if (id === '@deepseek-ai/dsh-client-ui-primitives') {
    return {
      MarkdownText: () => null,
      MarkdownDelegateProvider: ({ children }) => children,
      useMarkdownDelegate: () => ({}),
      GuideArtworkFiles: () => null,
      FileTypeIcon: () => null,
      Tag: ({ children }) => children,
      IconSearchOutlineRegular: () => null,
      IconCloseOutlineRegular: () => null,
    }
  }
  assert.ok(SEED_MODULES.has(id), `客户端 bundle 漏出了非种子模块：${id}`)
  return {}
}

/**
 * 执行一个 DSH 客户端 bundle（模拟 `window.__ModuleLoader__.load` + factory require）。
 * @param bundlePath - 构建产物路径。
 * @param resolveRequire - 测试提供的 require。
 * @returns `{ id, exports, required }`。
 */
function loadBundle(bundlePath, resolveRequire) {
  let loaded
  globalThis.window.__ModuleLoader__ = {
    load(entry) {
      loaded = entry
    },
  }
  // eslint-disable-next-line no-new-func
  new Function(readFileSync(bundlePath, 'utf8'))()
  assert.ok(loaded !== undefined, `${bundlePath} 没有调用 __ModuleLoader__.load`)
  const required = []
  const exports = loaded.factory((id) => {
    required.push(id)
    return resolveRequire(id)
  })
  return { id: loaded.id, exports, required }
}

let filesRuntime
function getFilesRuntime() {
  if (filesRuntime !== undefined) return filesRuntime
  const bundlePath = join(FILES_ROOT, 'client', 'client.js')
  filesRuntime = loadBundle(bundlePath, seedRequire)
  return filesRuntime
}

test('files 客户端 bundle 导出共享 CodeMirror 运行时（且 bundle 自身带着唯一一份）', () => {
  const { exports } = getFilesRuntime()
  const FUNCTION_EXPORTS = [
    'EditorState',
    'EditorView',
    'StreamLanguage',
    'javascript',
    'java',
    'python',
    'html',
    'css',
    'json',
    'markdown',
    'yaml',
  ]
  for (const name of FUNCTION_EXPORTS) {
    assert.equal(typeof exports[name], 'function', `files client 缺少/非法导出 ${name}`)
  }
  // legacy-modes 导出的是 StreamParser 对象（不是函数），只要求存在且非空。
  for (const name of FILES_RUNTIME_EXPORTS) {
    assert.ok(exports[name] != null, `files client 缺少导出 ${name}`)
  }
  assert.equal(typeof exports.EditorState.create, 'function')
  assert.equal(typeof exports.StreamLanguage.define, 'function')

  // files 的 `./client` 入口映射到真实构建产物（DSH 加载器按 package exports 找 bundle）。
  const manifest = JSON.parse(readFileSync(join(FILES_ROOT, 'package.json'), 'utf8'))
  assert.equal(manifest.exports['./client'], './client/client.js')

  // files bundle 里才是唯一的 `@codemirror/state` 副本。
  const source = readFileSync(join(FILES_ROOT, 'client', 'client.js'), 'utf8')
  assert.match(source, /\bclass EditorState\b/, 'files bundle 应内联唯一的 EditorState 实现')
  assert.match(source, /\bclass EditorView\b/, 'files bundle 应内联唯一的 EditorView 实现')
})

test('5 个消费包声明 files 依赖 + dsh.client.external，bundle 只 require files 客户端半', () => {
  for (const [name, root] of CONSUMERS) {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    assert.match(
      manifest.dependencies?.['@zhangzhian/dsh-ide-files'] ?? '',
      /^workspace:/,
      `${name} 缺少 @zhangzhian/dsh-ide-files workspace 依赖`,
    )
    assert.ok(
      manifest.dsh?.client?.external?.includes(FILES_CLIENT_MODULE),
      `${name} 的 dsh.client.external 必须包含 ${FILES_CLIENT_MODULE}`,
    )

    const bundlePath = join(root, 'client', 'client.js')
    const source = readFileSync(bundlePath, 'utf8')
    const required = [...new Set([...source.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1]))]
    assert.ok(
      required.includes(FILES_CLIENT_MODULE),
      `${name} 的 bundle 必须 require("${FILES_CLIENT_MODULE}")，实际：${required.join(', ')}`,
    )
    for (const id of required) {
      assert.ok(
        id === FILES_CLIENT_MODULE || SEED_MODULES.has(id),
        `${name} 的 bundle 漏出了未声明外部模块 ${id}`,
      )
    }
    assert.doesNotMatch(source, /require\("@(?:codemirror|lezer)\//, `${name} 内联/外泄了 CodeMirror 运行时`)

    // 再兜一层“是否带了自己的运行时副本”：这几个实现符号与错误消息只在
    // @codemirror/state / view / language 内部出现，消费包 bundle 不应出现。
    assert.doesNotMatch(source, /\bclass EditorState\b/, `${name} 内联了第二份 EditorState`)
    assert.doesNotMatch(source, /\bclass EditorView\b/, `${name} 内联了第二份 EditorView`)
    assert.doesNotMatch(source, /\bclass StreamLanguage\b/, `${name} 内联了第二份 StreamLanguage`)
    assert.equal(
      source.includes('Unrecognized extension value in extension set'),
      false,
      `${name} 内联了第二份 @codemirror/state`,
    )
  }
})

test('消费包产出的语法扩展被 files 的 EditorState 接受并产生真实高亮 token', async () => {
  const files = getFilesRuntime()
  const { EditorState, ensureSyntaxTree, defaultHighlightStyle } = files.exports
  const checked = new Set()

  for (const [name, root] of CONSUMERS) {
    const bundlePath = join(root, 'client', 'client.js')
    const mod = loadBundle(bundlePath, (id) => {
      assert.equal(id, FILES_CLIENT_MODULE, `${name} 的 bundle 请求了意外模块 ${id}`)
      return files.exports
    })

    const contributions = []
    if (name === 'builtin-syntax') {
      // builtin-syntax 直接导出全部贡献；不需要伪造 Cordis 上下文。
      contributions.push(...(mod.exports.BUILTIN_EDITOR_CONTRIBUTIONS ?? []))
    } else {
      // 语言包经 apply() 把贡献注册进去；用最小注册表/上下文捕获。
      const registry = {
        registerLanguage() {
          return () => undefined
        },
        register(contribution) {
          contributions.push(contribution)
          return () => undefined
        },
        registerSnippetDefinitions() {
          return () => undefined
        },
      }
      const scope = {
        devtoolsEditorLanguages: registry,
        get: (key) => (key === 'devtoolsEditorLanguages' ? registry : undefined),
        effect: (fn) => {
          const dispose = fn()
          return () => {
            if (typeof dispose === 'function') dispose()
          }
        },
      }
      const ctx = {
        inject(names, callback) {
          if (names.includes('devtoolsEditorLanguages')) callback(scope)
        },
      }
      await mod.exports.apply(ctx)
    }

    assert.ok(contributions.length > 0, `${name} 没有注册任何编辑器语言贡献`)
    for (const contribution of contributions) {
      const languageId = contribution.languageId
      const sample = SAMPLES[languageId]
      if (sample === undefined || contribution.syntax === undefined) continue
      const loaded = await contribution.syntax.load()
      assert.ok(
        loaded !== undefined && loaded.extension !== undefined,
        `${name}/${languageId} 的 syntax.load() 没有返回 extension`,
      )

      // 这一步就是线上故障点：若扩展来自另一份 @codemirror/state，会抛
      // `Unrecognized extension value in extension set (...)`。
      const state = EditorState.create({ doc: sample, extensions: [loaded.extension] })
      const tree = ensureSyntaxTree(state, state.doc.length, 5000)
      assert.ok(tree !== null, `${name}/${languageId} 无法为样例构造语法树`)
      const tokens = []
      highlightTree(tree, defaultHighlightStyle, (from, to, classes) => {
        if (classes !== '') tokens.push({ from, to, classes })
      })
      assert.ok(tokens.length > 0, `${name}/${languageId} 没有产生任何语法高亮 token`)
      checked.add(languageId)
    }
  }

  for (const languageId of REQUIRED_SAMPLE_LANGUAGES) {
    assert.ok(checked.has(languageId), `行为验证没有覆盖语言 ${languageId}`)
  }
})
