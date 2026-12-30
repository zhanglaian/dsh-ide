/**
 * ★ Language Platform v2 中立性守卫（ADR-0035）。
 *
 * 语言平台内核（`dsh-ide-languages`）与共享 v2 契约（`dsh-ide-shared/language-v2`）
 * 必须对具体语言/工具一无所知：加一门语言只加语言包，不改核心。这条约束类型系统
 * 表达不了，所以直接审计源码（不依赖 build，读 `src` 源文件）：
 *
 * 1. 不 import 任何具体语言 / 构建 / 运行时 / 文件 / 工作台插件包（允许 shared）；
 * 2. 剥掉注释后，不出现具体语言/工具名字面量（python / pyright / typescript /
 *    javascript / java / maven / gradle / vue / kotlin / scala / rust / golang）；
 * 3. 不出现 `languageId === 'python'` 之类的具体语言比较或 `case 'python':` 分支；
 * 4. shared v2 契约模块只允许相对 import（`./` / `../`），与
 *    `test/contract-dependencies.test.mjs` 同口径。
 *
 * 注释里可以解释示例语言名（剥注释后不参与判定）；代码字面量不行。
 * 怎么证明它会红：在 `src/testing/fake-provider.ts` 里写 `const x = 'python'`，或在
 * `shared/src/language-v2/ids.ts` 里 `import '@zhangzhian/dsh-ide-lang-python'`，
 * 这条测试立刻失败。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** 共享 v2 契约源码目录。 */
const SHARED_V2_DIR = 'packages/base/dsh-ide-shared/src/language-v2'
/** 语言平台内核源码目录（含 testing harness）。 */
const LANGUAGES_SRC_DIR = 'packages/base/dsh-ide-languages/src'

/** 具体语言 / 工具名字面量（按词边界、大小写不敏感）。`node` 等通用词不在此列。 */
const BANNED_WORDS = /\b(python|pyright|typescript|javascript|java|maven|gradle|vue|kotlin|scala|rust|golang)\b/gi

/** 具体语言 id 的比较（`===` / `!==` / `==` / `!=`）。 */
const CONCRETE_LANGUAGE_COMPARISON =
  /(?:===|!==|==|!=)\s*['"](?:python|java|typescript|javascript|vue|kotlin|scala|rust|go)['"]/gi

/** 具体语言 id 的 switch case 分支。 */
const CONCRETE_LANGUAGE_CASE =
  /\bcase\s+['"](?:python|java|typescript|javascript|vue|kotlin|scala|rust|go)['"]\s*:/gi

/**
 * 具体插件包路径段（裸包名或相对路径逃逸都算）：
 * `dsh-ide-lang-*` / `dsh-ide-build-*` / `dsh-ide-runtime-*` / `dsh-ide-runs` /
 * `dsh-ide-files` / `dsh-ide-workbench`。`dsh-ide-shared` 允许。
 */
const FORBIDDEN_PACKAGE =
  /(?:^|\/)(?:dsh-ide-lang-[^/]+|dsh-ide-build-[^/]+|dsh-ide-runtime-[^/]+|dsh-ide-runs|dsh-ide-files|dsh-ide-workbench)(?:\/|$)/

/**
 * 递归收集目录下的 `.ts` 源文件；目录不存在时返回空数组。
 * @param relativeDir - 仓库相对目录（`/` 分隔）。
 * @returns 仓库相对文件路径列表。
 */
function walkTs(relativeDir) {
  const absolute = join(ROOT, relativeDir)
  if (!existsSync(absolute)) return []
  const files = []
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    const child = `${relativeDir}/${entry.name}`
    if (entry.isDirectory()) files.push(...walkTs(child))
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) files.push(child)
  }
  return files.sort()
}

/**
 * 剥掉块注释与行注释（含行尾注释），保留字符串/模板字面量里的内容。
 *
 * 用一个小状态机而不是正则：`https://…` 这类字符串里的 `//` 不能被误删。
 * @param source - 源码文本。
 * @returns 去掉注释后的文本。
 */
function stripComments(source) {
  let out = ''
  let index = 0
  let state = 'code'
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]
    if (state === 'code') {
      if (char === '/' && next === '*') {
        state = 'block'
        index += 2
        continue
      }
      if (char === '/' && next === '/') {
        state = 'line'
        index += 2
        continue
      }
      if (char === "'") state = 'single'
      else if (char === '"') state = 'double'
      else if (char === '`') state = 'template'
      out += char
      index += 1
      continue
    }
    if (state === 'line') {
      if (char === '\n') {
        state = 'code'
        out += char
      }
      index += 1
      continue
    }
    if (state === 'block') {
      if (char === '*' && next === '/') {
        state = 'code'
        index += 2
        continue
      }
      if (char === '\n') out += char
      index += 1
      continue
    }
    // 字符串 / 模板字面量：原样保留（含转义）。
    if (char === '\\') {
      out += char + (next ?? '')
      index += 2
      continue
    }
    if (
      (state === 'single' && char === "'") ||
      (state === 'double' && char === '"') ||
      (state === 'template' && char === '`')
    ) {
      state = 'code'
    }
    out += char
    index += 1
  }
  return out
}

/**
 * 抠出源码里的模块说明符（`from '…'`、`import '…'`、动态 `import('…')`）。
 * @param text - 源码文本。
 * @returns 说明符列表。
 */
function specifiersOf(text) {
  return [...text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g)].map((match) => match[1])
}

/**
 * 在文本里找禁词。
 * @param text - 源码文本。
 * @returns 命中的词（小写），没有则空数组。
 */
function bannedWords(text) {
  return [...text.matchAll(BANNED_WORDS)].map((match) => match[0].toLowerCase())
}

/**
 * 在文本里找按具体语言 id 的分支。
 * @param text - 源码文本。
 * @returns 命中的片段。
 */
function concreteLanguageBranches(text) {
  return [
    ...[...text.matchAll(CONCRETE_LANGUAGE_COMPARISON)].map((match) => match[0]),
    ...[...text.matchAll(CONCRETE_LANGUAGE_CASE)].map((match) => match[0]),
  ]
}

/**
 * 判定一个说明符是否指向被禁止的具体插件包。
 * @param specifier - 模块说明符。
 * @returns 是否违规。
 */
function forbiddenImport(specifier) {
  return FORBIDDEN_PACKAGE.test(specifier)
}

/**
 * 判定一个说明符是否违反「只许相对依赖」。
 * @param specifier - 模块说明符。
 * @returns 是否违规。
 */
function violatesRelativeOnly(specifier) {
  return !(specifier.startsWith('./') || specifier.startsWith('../'))
}

/** 守卫目标：shared v2 契约 + 语言平台内核（含 testing）。 */
const SHARED_V2_FILES = walkTs(SHARED_V2_DIR)
const LANGUAGES_FILES = walkTs(LANGUAGES_SRC_DIR)
const ALL_FILES = [...SHARED_V2_FILES, ...LANGUAGES_FILES]

test('★ 守卫判定器本身能抓到违规（防守卫空转）', () => {
  assert.deepEqual(bannedWords(stripComments("const x = 'python'")), ['python'])
  assert.deepEqual(bannedWords(stripComments("const x = 'TypeScript'")), ['typescript'])
  assert.deepEqual(bannedWords(stripComments('// python\nconst x = 1')), [])
  assert.deepEqual(bannedWords(stripComments('/* java */\nconst x = 1')), [])
  assert.deepEqual(bannedWords(stripComments("const x = 'node'")), [])
  assert.deepEqual(bannedWords(stripComments("const url = 'https://example.test'")), [])
  assert.ok(stripComments("const url = 'https://example.test'").includes('https://example.test'))
  assert.equal(concreteLanguageBranches("languageId === 'python'").length, 1)
  assert.equal(concreteLanguageBranches('languageId === language').length, 0)
  assert.equal(concreteLanguageBranches("switch (languageId) { case 'java': break }").length, 1)
  assert.equal(forbiddenImport('@zhangzhian/dsh-ide-lang-python'), true)
  assert.equal(forbiddenImport('@zhangzhian/dsh-ide-build-maven'), true)
  assert.equal(forbiddenImport('@zhangzhian/dsh-ide-runtime-node'), true)
  assert.equal(forbiddenImport('@zhangzhian/dsh-ide-runs'), true)
  assert.equal(forbiddenImport('@zhangzhian/dsh-ide-files'), true)
  assert.equal(forbiddenImport('@zhangzhian/dsh-ide-workbench'), true)
  assert.equal(forbiddenImport('@zhangzhian/dsh-ide-shared/language-v2'), false)
  assert.equal(forbiddenImport('../../../dsh-ide-runs/src/x.js'), true)
  assert.equal(violatesRelativeOnly('@zhangzhian/dsh-ide-shared/language-v2'), true)
  assert.equal(violatesRelativeOnly('./ids.js'), false)
  assert.equal(violatesRelativeOnly('../language.js'), false)
  assert.deepEqual(
    specifiersOf("import type { A } from './a.js'\nconst b = await import('node:fs')\nimport 'side-effect'"),
    ['./a.js', 'node:fs', 'side-effect'],
  )
})

test('★ 守卫目标不是空集（否则守卫会静默通过）', () => {
  assert.ok(SHARED_V2_FILES.includes(`${SHARED_V2_DIR}/ids.ts`))
  assert.ok(SHARED_V2_FILES.includes(`${SHARED_V2_DIR}/language.ts`))
  assert.ok(SHARED_V2_FILES.includes(`${SHARED_V2_DIR}/manifest.ts`))
  assert.ok(SHARED_V2_FILES.includes(`${SHARED_V2_DIR}/resolver.ts`))
  assert.ok(LANGUAGES_FILES.includes(`${LANGUAGES_SRC_DIR}/testing/fake-provider.ts`))
  assert.ok(LANGUAGES_FILES.includes(`${LANGUAGES_SRC_DIR}/testing/index.ts`))
  assert.ok(SHARED_V2_FILES.length >= 10, `shared v2 文件太少：${SHARED_V2_FILES.length}`)
  assert.ok(LANGUAGES_FILES.length >= 2, `languages 源文件太少：${LANGUAGES_FILES.length}`)
})

test('★ 语言平台核心不 import 具体语言/构建/运行时/文件/工作台包', () => {
  const offenders = []
  for (const file of ALL_FILES) {
    const text = stripComments(readFileSync(join(ROOT, file), 'utf8'))
    for (const specifier of specifiersOf(text)) {
      if (forbiddenImport(specifier)) offenders.push(`${file}: ${specifier}`)
    }
  }
  assert.deepEqual(offenders, [], `语言平台核心依赖了具体插件包：\n${offenders.join('\n')}`)
})

test('★ 语言平台核心源码不含具体语言/工具名字面量', () => {
  const offenders = []
  for (const file of ALL_FILES) {
    const text = stripComments(readFileSync(join(ROOT, file), 'utf8'))
    const words = [...new Set(bannedWords(text))]
    if (words.length > 0) offenders.push(`${file}: ${words.join(', ')}`)
  }
  assert.deepEqual(offenders, [], `这些文件出现了具体语言/工具名字面量：\n${offenders.join('\n')}`)
})

test('★ 语言平台核心不含按具体语言 id 的分支比较', () => {
  const offenders = []
  for (const file of ALL_FILES) {
    const text = stripComments(readFileSync(join(ROOT, file), 'utf8'))
    const branches = concreteLanguageBranches(text)
    if (branches.length > 0) offenders.push(`${file}: ${branches.join(' | ')}`)
  }
  assert.deepEqual(offenders, [], `这些文件出现了具体语言比较：\n${offenders.join('\n')}`)
})

test('★ shared v2 契约模块只允许相对 import', () => {
  const offenders = []
  for (const file of SHARED_V2_FILES) {
    const text = stripComments(readFileSync(join(ROOT, file), 'utf8'))
    for (const specifier of specifiersOf(text)) {
      if (violatesRelativeOnly(specifier)) offenders.push(`${file}: ${specifier}`)
    }
  }
  assert.deepEqual(offenders, [], `shared v2 出现了非相对依赖：\n${offenders.join('\n')}`)
})
