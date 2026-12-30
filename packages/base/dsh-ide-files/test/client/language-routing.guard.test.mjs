/**
 * W7 的**源码方向守卫**：通用语言路由不认具体语言，也不再消费 runs v1 语言面。
 *
 * 判据：
 * 1. 通用路由模块（editor-language / v2-editor-language-api / v2-providers / v2-features /
 *    navigate / language-hover / symbol-nav / keymap-context / completion / diagnostics）
 *    代码里不出现具体语言 id 或旧 Java 端点名；
 * 2. files 客户端入口不再 inject `devtoolsEditor` / setEditorLanguageApi，也不 import
 *    runs v1 客户端；W7 起类文件桥 `devtoolsJava` 也已删除；
 * 3. files 客户端不 import 任何语言插件包（跨 bundle 硬约束）。
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const CLIENT_SRC = join(ROOT, 'src/client')

const GENERIC_MODULES = [
  'editor/editor-language.ts',
  'editor/v2-editor-language-api.ts',
  'editor/v2-providers.ts',
  'editor/v2-features.ts',
  'editor/v2-context.ts',
  'editor/v2-diagnostics.ts',
  'editor/navigate.ts',
  'editor/language-hover.ts',
  'editor/language-hover-card.tsx',
  'editor/symbol-nav.ts',
  'editor/keymap-context.ts',
  'editor/completion.ts',
  'editor/completion-extension.ts',
  'editor/diagnostics-store.ts',
  'editor/diagnostics-extension.ts',
]

/** 去掉块注释 / 行注释。 */
function codeOf(text) {
  return text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '')
}

/** 递归读 `.ts` / `.tsx` 源文件。 */
function sourcesOf(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const child = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourcesOf(child))
    else if (/\.tsx?$/u.test(entry.name)) out.push(child)
  }
  return out
}

test('★ 通用路由模块的代码里没有具体语言 / 旧 Java 端点 / v1 语言服务调用', () => {
  for (const module of GENERIC_MODULES) {
    const source = codeOf(readFileSync(join(CLIENT_SRC, module), 'utf8'))
    for (const forbidden of [
      'devtoolsJava',
      'javaStatus',
      'javaSync',
      'javaDefinition',
      'javaReferences',
      'javaImplementation',
      'javaDeclaration',
      'javaTypeDefinition',
      'javaHover',
      'javaDiagnostics',
      'isJavaDocument',
      "'java'",
      '"java"',
      'jdt://',
      'devtoolsEditor',
      'languageService',
      'language-sync',
    ]) {
      assert.ok(!source.includes(forbidden), `${module} 的代码里出现了具体语言 / 旧 v1 依赖：${forbidden}`)
    }
  }
})

test('★ files 入口不再注入 devtoolsEditor / devtoolsJava / setEditorLanguageApi；资源走 v2 桥 + 注册表', () => {
  const entry = readFileSync(join(CLIENT_SRC, 'index.tsx'), 'utf8')
  assert.doesNotMatch(entry, /scoped\.inject\(\['devtoolsEditor'\]/u, '不得再注入 runs 的 devtoolsEditor')
  assert.doesNotMatch(entry, /setEditorLanguageApi/u, '不得再向语言桥注入 runs 服务')
  assert.doesNotMatch(entry, /languageService/u, '不得调用旧 languageService* 端点')
  assert.match(entry, /installV2FeatureBridge\(/u, '必须安装 v2 Feature HTTP 桥')
  assert.match(entry, /refreshEditorLanguages\(/u, '必须拉取 v2 provider 能力目录')
  assert.match(entry, /setEditorLanguageRegistry\(/u, '必须接入 v2 编辑器语言注册表')
  // W7：旧 Java 桥（devtoolsJava / 类源码）已删除，不得残留注入或桥接函数。
  assert.doesNotMatch(entry, /devtoolsJava/u, '不得再注入 runs 的 devtoolsJava')
  assert.doesNotMatch(entry, /setEditorJavaApi/u, '不得再向 Java 桥注入服务')
})

test('★ files 客户端不 import 语言插件包 / runs 客户端 v1 语言面', () => {
  for (const file of sourcesOf(CLIENT_SRC)) {
    const source = readFileSync(file, 'utf8')
    assert.doesNotMatch(
      source,
      /from ['"]@zhangzhian\/dsh-devtools-lang-|from ['"]@zhangzhian\/dsh-ide-runs/u,
      `${file} 不应 import 语言插件包或 runs 包`,
    )
  }
})
