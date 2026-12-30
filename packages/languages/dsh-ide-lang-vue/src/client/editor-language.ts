/**
 * Vue SFC 编辑器的 Language Platform v2 贡献（W5 / ADR-0035 §4）。
 *
 * 语言描述符 `vue`（`.vue`）、编辑元数据（模板注释 / 括号 / 自动闭合 / 缩进）、
 * 懒加载语法（`@codemirror/lang-html` 的 `html()`，与既有 `files` 的 vue 处理一致）、
 * snippet 数据与无 LSP 时的本地结构兜底（`<template>` / `<script>` / `<style>`
 * 顶层块大纲与折叠）。LSP、运行、调试 provider 不在这里。
 *
 * 片段事实来源是包根 `snippets/vue.json`；客户端 bundle 不能读盘，所以
 * `VUE_SNIPPETS` 内联同源数据，两处由 `test/editor-language.test.mjs` 钉住一致。
 */
import { html } from '@codemirror/lang-html'
import type {
  EditorLanguageContribution,
  EditorOutlineItem,
  EditorStructureInput,
  FoldingRange,
  LanguageDescriptor,
} from '@zhangzhian/dsh-ide-shared/language-v2'

/** 一条 Vue snippet 定义（结构对齐 `dsh-ide-languages` 的 `SnippetDefinition`）。 */
export interface VueSnippetDefinition {
  readonly prefix: string | readonly string[]
  readonly body: string | readonly string[]
  readonly description?: string
  readonly scope?: string
}

/** Vue 语言描述符：`.vue` 归 `vue`。 */
export const VUE_LANGUAGE_DESCRIPTOR: LanguageDescriptor = {
  id: 'vue',
  name: 'Vue SFC',
  fileMatch: { extensions: ['.vue'] },
}

/**
 * Vue snippet 数据（与 `snippets/vue.json` 完全一致的内联副本）。
 *
 * 字段顺序与 JSON 一致；修改时两处同步。
 */
export const VUE_SNIPPETS: Readonly<Record<string, VueSnippetDefinition>> = {
  template: {
    prefix: 'template',
    body: ['<template>', '  <div>${1:content}</div>', '</template>'],
    description: 'Vue template block',
    scope: 'vue',
  },
  script: {
    prefix: 'script',
    body: ['<script setup lang="ts">', '${1}', '</script>'],
    description: 'Vue script block',
    scope: 'vue',
  },
  style: {
    prefix: 'style',
    body: ['<style scoped>', '${1}', '</style>'],
    description: 'Vue style block',
    scope: 'vue',
  },
  'v-for': {
    prefix: 'v-for',
    body: ['<li v-for="${1:item} in ${2:items}" :key="${3:item.id}">${4:item}</li>'],
    description: 'Vue v-for directive',
    scope: 'vue',
  },
  'v-if': {
    prefix: 'v-if',
    body: ['<div v-if="${1:condition}">', '  ${2:content}', '</div>'],
    description: 'Vue v-if directive',
    scope: 'vue',
  },
  component: {
    prefix: 'component',
    body: [
      '<script setup lang="ts">',
      '${1:// component logic}',
      '</script>',
      '',
      '<template>',
      '  <div>${2:content}</div>',
      '</template>',
    ],
    description: 'Vue single-file component',
    scope: 'vue',
  },
}

/** 一个顶层 SFC 块（`<template>` / `<script>` / `<style>`）的位置与属性。 */
interface VueSfcBlock {
  readonly tag: 'template' | 'script' | 'style'
  readonly detail?: string
  readonly startLine: number
  readonly endLine: number
  readonly startCharacter: number
  readonly endCharacter: number
  /** 标签名在起始行里的起点（`<` 之后）。 */
  readonly tagStartCharacter: number
}

/** 顶层块开标签：行首（可带缩进）的 `<template ...>` / `<script ...>` / `<style ...>`。 */
const OPEN_TAG_PATTERN = /^([ \t]*)<(template|script|style)\b([^>]*)>/du

/**
 * 提取 Vue SFC 的顶层 `<template>` / `<script>` / `<style>` 块。
 *
 * 只做轻量级词法扫描：按行切分，跟踪同名开/闭标签的嵌套深度（模板里的
 * 嵌套 `<template v-if>` 不会提前结束外层块）；不解析 script 字符串里的
 * 伪标签，作为无 LSP 时的粗略兜底。
 */
function vueSfcBlocks(text: string): readonly VueSfcBlock[] {
  if (text.length === 0) return []
  const lines = text.split(/\r?\n/u)
  const blocks: VueSfcBlock[] = []
  interface OpenBlock {
    readonly tag: 'template' | 'script' | 'style'
    readonly detail?: string
    readonly startLine: number
    readonly startCharacter: number
    readonly tagStartCharacter: number
    depth: number
  }
  let open: OpenBlock | undefined

  const tokenPattern = (tag: string): RegExp => new RegExp(`<(\\/)?${tag}\\b[^>]*>`, 'gu')
  const finish = (endLine: number, endCharacter: number, block: OpenBlock): void => {
    blocks.push({
      tag: block.tag,
      ...(block.detail === undefined ? {} : { detail: block.detail }),
      startLine: block.startLine,
      endLine,
      startCharacter: block.startCharacter,
      endCharacter,
      tagStartCharacter: block.tagStartCharacter,
    })
  }
  const scanLine = (line: string, lineIndex: number, fromIndex: number): void => {
    if (open === undefined) return
    const pattern = tokenPattern(open.tag)
    pattern.lastIndex = fromIndex
    for (let match = pattern.exec(line); match !== null; match = pattern.exec(line)) {
      const closing = match[1] === '/'
      if (closing) {
        open.depth -= 1
        if (open.depth <= 0) {
          finish(lineIndex, match.index + match[0].length, open)
          open = undefined
          return
        }
      } else if (!/\/\s*>$/u.test(match[0])) {
        open.depth += 1
      }
    }
  }

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? ''
    if (open === undefined) {
      const match = OPEN_TAG_PATTERN.exec(line)
      if (match === null) continue
      const leading = match[1] ?? ''
      const tag = (match[2] ?? 'template') as OpenBlock['tag']
      const attributes = (match[3] ?? '').trim()
      open = {
        tag,
        ...(attributes === '' ? {} : { detail: attributes }),
        startLine: lineIndex,
        startCharacter: leading.length,
        tagStartCharacter: leading.length + 1,
        depth: 0,
      }
      // 开标签本身也交给深度扫描：单行块在这里闭合，跨行块 depth 变为 1。
      const pattern = tokenPattern(tag)
      pattern.lastIndex = match.index
      for (let token = pattern.exec(line); token !== null; token = pattern.exec(line)) {
        if (token.index < match.index) continue
        if (token[1] === '/') {
          open.depth -= 1
        } else if (!/\/\s*>$/u.test(token[0])) {
          open.depth += 1
        }
        if (open !== undefined && open.depth <= 0) {
          finish(lineIndex, token.index + token[0].length, open)
          open = undefined
          break
        }
      }
      // 开标签所在行剩下的内容（含同行嵌套/闭合标签）已经由上面的循环扫完。
      continue
    }
    scanLine(line, lineIndex, 0)
  }
  if (open !== undefined) {
    const lastLine = lines[lines.length - 1] ?? ''
    finish(lines.length - 1, lastLine.length, open)
  }
  return blocks
}

/**
 * Vue 本地大纲兜底：按顶层 `<template>` / `<script>` / `<style>` 块生成条目。
 *
 * @param input - `{ languageId, text, uri? }`。
 * @returns 按出现顺序的大纲条目；range 覆盖整个 SFC 块，selectionRange 是标签名。
 */
export function vueOutline(input: EditorStructureInput): readonly EditorOutlineItem[] {
  return vueSfcBlocks(input.text).map((block) => ({
    name: block.tag,
    kind: block.tag,
    ...(block.detail === undefined ? {} : { detail: block.detail }),
    range: {
      start: { line: block.startLine, character: block.startCharacter },
      end: { line: block.endLine, character: block.endCharacter },
    },
    selectionRange: {
      start: { line: block.startLine, character: block.tagStartCharacter },
      end: { line: block.startLine, character: block.tagStartCharacter + block.tag.length },
    },
  }))
}

/**
 * Vue 本地折叠兜底：跨行的顶层 SFC 块各产生一个折叠范围。
 *
 * @param input - `{ languageId, text, uri? }`。
 * @returns 0-based `startLine` / `endLine` 列表（单行块不产出折叠）。
 */
export function vueFold(input: EditorStructureInput): readonly FoldingRange[] {
  return vueSfcBlocks(input.text)
    .filter((block) => block.endLine > block.startLine)
    .map((block) => ({ startLine: block.startLine, endLine: block.endLine }))
}

/** Vue 编辑器语言贡献：编辑元数据、懒加载语法、snippet 路径与结构兜底。 */
export const VUE_EDITOR_CONTRIBUTION: EditorLanguageContribution = {
  id: 'vue-editor',
  languageId: 'vue',
  editing: {
    lineComments: ['//'],
    blockComment: { start: '<!--', end: '-->' },
    brackets: [
      { open: '(', close: ')' },
      { open: '[', close: ']' },
      { open: '{', close: '}' },
      { open: '"', close: '"' },
      { open: "'", close: "'" },
      { open: '`', close: '`' },
    ],
    autoCloseBefore: ')]}:;,',
    wordCharacters: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$-',
    tabSize: 2,
    hardTabs: false,
    indent: {
      unit: 2,
      useTabs: false,
      indentOnInput: ['{', '[', '('],
      dedentOnInput: ['}', ']', ')'],
      brackets: ['{', '[', '('],
    },
  },
  syntax: {
    load: async () => ({ extension: html(), languageId: 'vue' }),
  },
  snippets: ['snippets/vue.json'],
  structure: {
    outline: vueOutline,
    fold: vueFold,
  },
}

/** 注册 Vue 编辑器语言面所需的最小注册表窄面（避免 import 兄弟包运行时）。 */
export interface VueEditorLanguageRegistry {
  registerLanguage(descriptor: LanguageDescriptor): () => void
  register(contribution: EditorLanguageContribution): () => void
  /**
   * 可选：按语言注册片段定义（`EditorLanguageRegistry.registerSnippetDefinitions`）。
   * 旧注册表/测试替身没有该方法时跳过，语言描述符与编辑器贡献照常注册。
   */
  registerSnippetDefinitions?(
    languageId: string,
    definitions: Readonly<Record<string, VueSnippetDefinition>>,
  ): () => void
}

/**
 * 把 Vue 的语言描述符、编辑器贡献与片段定义注册到 v2 `EditorLanguageRegistry`。
 *
 * 顺序：语言描述符 → 编辑器贡献 → 片段定义；任一步失败会回滚此前已注册的部分
 * 再抛出。返回的清理闭包逆序注销全部条目，可重复调用。
 *
 * @param registry - `devtoolsEditorLanguages` 服务实例（结构兼容）。
 * @returns 幂等的清理闭包。
 */
export function registerVueEditorLanguage(registry: VueEditorLanguageRegistry): () => void {
  const disposers: Array<() => void> = []
  try {
    disposers.push(registry.registerLanguage(VUE_LANGUAGE_DESCRIPTOR))
    disposers.push(registry.register(VUE_EDITOR_CONTRIBUTION))
    if (typeof registry.registerSnippetDefinitions === 'function') {
      disposers.push(registry.registerSnippetDefinitions('vue', VUE_SNIPPETS))
    }
  } catch (error) {
    for (const dispose of [...disposers].reverse()) {
      try {
        dispose()
      } catch {
        // 回滚尽力而为，保留原始错误。
      }
    }
    throw error
  }
  let active = true
  return () => {
    if (!active) return
    active = false
    for (const dispose of [...disposers].reverse()) dispose()
  }
}
