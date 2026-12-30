/**
 * 内置语法包：Language Platform v2 的编辑器语言贡献（W7 / ADR-0035 §4）。
 *
 * 这里承接原 `dsh-ide-files` 静态语法表里**尚未由专门语言包认领**的全部文件格式：
 * JSON / Markdown / HTML / CSS / YAML 用 `@codemirror/lang-*`（Lezer 语法树），
 * 其余用 `@codemirror/legacy-modes` 的 `StreamLanguage`。Python、TypeScript /
 * JavaScript、Vue、Java 已分别由各自语言包认领，本包不重复声明它们的扩展名。
 *
 * 设计约束：
 * - 只经公开的 `EditorLanguageRegistry`（结构兼容窄面）注册；不 import
 *   `dsh-ide-languages` 运行时；
 * - 语法扩展**惰性构造**：模块顶层只建纯数据描述符、编辑元数据与闭包，只有
 *   `syntax.load()` 被调用时才构造 Lezer 语法表 / `StreamLanguage`；缓存由注册表负责；
 * - 没有语言服务、snippet、结构兜底或嵌入语言；没有缓存命中时编辑器回退纯文本。
 */
import {
  StreamLanguage,
  type LanguageSupport,
} from '@codemirror/language'
import { css } from '@codemirror/lang-css'
import { html } from '@codemirror/lang-html'
import { json } from '@codemirror/lang-json'
import { markdown } from '@codemirror/lang-markdown'
import { yaml } from '@codemirror/lang-yaml'
import { c, cpp, csharp, dart, kotlin, objectiveC, scala } from '@codemirror/legacy-modes/mode/clike'
import { shell } from '@codemirror/legacy-modes/mode/shell'
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile'
import { rust } from '@codemirror/legacy-modes/mode/rust'
import { go } from '@codemirror/legacy-modes/mode/go'
import { standardSQL } from '@codemirror/legacy-modes/mode/sql'
import { xml } from '@codemirror/legacy-modes/mode/xml'
import { ruby } from '@codemirror/legacy-modes/mode/ruby'
import { swift } from '@codemirror/legacy-modes/mode/swift'
import { lua } from '@codemirror/legacy-modes/mode/lua'
import { perl } from '@codemirror/legacy-modes/mode/perl'
import { r } from '@codemirror/legacy-modes/mode/r'
import { toml } from '@codemirror/legacy-modes/mode/toml'
import { properties } from '@codemirror/legacy-modes/mode/properties'
import { clojure } from '@codemirror/legacy-modes/mode/clojure'
import { haskell } from '@codemirror/legacy-modes/mode/haskell'
import { julia } from '@codemirror/legacy-modes/mode/julia'
import { erlang } from '@codemirror/legacy-modes/mode/erlang'
import { nginx } from '@codemirror/legacy-modes/mode/nginx'
import { diff } from '@codemirror/legacy-modes/mode/diff'
import { pascal } from '@codemirror/legacy-modes/mode/pascal'
import { scheme } from '@codemirror/legacy-modes/mode/scheme'
import { tcl } from '@codemirror/legacy-modes/mode/tcl'
import { vb } from '@codemirror/legacy-modes/mode/vb'
import { powerShell } from '@codemirror/legacy-modes/mode/powershell'
import { sass } from '@codemirror/legacy-modes/mode/sass'
import { stylus } from '@codemirror/legacy-modes/mode/stylus'
import { pug } from '@codemirror/legacy-modes/mode/pug'
import type {
  EditorEditingMetadata,
  EditorLanguageContribution,
  LanguageDescriptor,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { jsonlMode } from './jsonl.js'

/** 一个语言扩展（`LanguageSupport` 或 `StreamLanguage` 实例）。 */
type Lang = LanguageSupport | ReturnType<typeof StreamLanguage.define>

/** 普通标识符字符（多数语言共用）。 */
const IDENTIFIER_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_'

/** 括号规则集合（多数语言共用）。 */
const BRACKETS: NonNullable<EditorEditingMetadata['brackets']> = [
  { open: '(', close: ')' },
  { open: '[', close: ']' },
  { open: '{', close: '}' },
  { open: '"', close: '"' },
  { open: "'", close: "'" },
]

/**
 * 常见 C 系编辑元数据：`//` / `/* *\/` 注释、括号自动闭合与花括号缩进。
 * @param tabSize - tab 宽度 / 缩进单位（Space）。
 * @param wordCharacters - 词字符集。
 * @returns 编辑元数据。
 */
function cLikeEditing(
  tabSize: 2 | 4,
  wordCharacters: string = `${IDENTIFIER_CHARS}$`,
): EditorEditingMetadata {
  return {
    lineComments: ['//'],
    blockComment: { start: '/*', end: '*/' },
    brackets: BRACKETS,
    autoCloseBefore: ')]}:;,',
    wordCharacters,
    tabSize,
    hardTabs: false,
    indent: {
      unit: tabSize,
      useTabs: false,
      indentOnInput: ['{', '[', '('],
      dedentOnInput: ['}', ']', ')'],
      brackets: ['{', '[', '('],
    },
  }
}

/**
 * 基础编辑元数据：自定义注释 / 括号 / 词字符，简单的空格缩进。
 * @param tabSize - tab 宽度 / 缩进单位。
 * @param fields - 其它编辑元数据字段。
 * @returns 编辑元数据。
 */
function simpleEditing(
  tabSize: 2 | 4,
  fields: Omit<EditorEditingMetadata, 'tabSize' | 'hardTabs' | 'indent'> = {},
): EditorEditingMetadata {
  return {
    ...fields,
    tabSize,
    hardTabs: false,
    indent: { unit: tabSize, useTabs: false },
  }
}

const C_LIKE_4 = cLikeEditing(4)
const C_LIKE_2 = cLikeEditing(2)

const JSON_EDITING = simpleEditing(2, {
  lineComments: ['//'],
  blockComment: { start: '/*', end: '*/' },
  brackets: BRACKETS,
  autoCloseBefore: ')]},',
  wordCharacters: IDENTIFIER_CHARS,
})

const MARKDOWN_EDITING = simpleEditing(2, {
  blockComment: { start: '<!--', end: '-->' },
  brackets: BRACKETS,
  autoCloseBefore: ')]}',
  wordCharacters: `${IDENTIFIER_CHARS}-`,
})

const MARKUP_EDITING = simpleEditing(2, {
  blockComment: { start: '<!--', end: '-->' },
  brackets: BRACKETS,
  autoCloseBefore: ')]}>',
  wordCharacters: `${IDENTIFIER_CHARS}-:.`,
})

const CSS_EDITING = simpleEditing(2, {
  blockComment: { start: '/*', end: '*/' },
  brackets: BRACKETS,
  autoCloseBefore: ')]}:;,',
  wordCharacters: `${IDENTIFIER_CHARS}-`,
})

const YAML_EDITING = simpleEditing(2, {
  lineComments: ['#'],
  brackets: BRACKETS,
  autoCloseBefore: ')]},',
  wordCharacters: `${IDENTIFIER_CHARS}-`,
})

/** Go 默认用 tab 缩进（`gofmt`）。 */
const GO_EDITING: EditorEditingMetadata = {
  lineComments: ['//'],
  blockComment: { start: '/*', end: '*/' },
  brackets: BRACKETS,
  autoCloseBefore: ')]}:;,',
  wordCharacters: IDENTIFIER_CHARS,
  tabSize: 4,
  hardTabs: true,
  indent: {
    unit: 4,
    useTabs: true,
    indentOnInput: ['{', '[', '('],
    dedentOnInput: ['}', ']', ')'],
    brackets: ['{', '[', '('],
  },
}

const RUBY_EDITING = simpleEditing(2, {
  lineComments: ['#'],
  brackets: BRACKETS,
  autoCloseBefore: ')]},',
  wordCharacters: `${IDENTIFIER_CHARS}$@`,
})

const PHP_EDITING = simpleEditing(4, {
  lineComments: ['//', '#'],
  blockComment: { start: '/*', end: '*/' },
  brackets: BRACKETS,
  autoCloseBefore: ')]}:;,',
  wordCharacters: `${IDENTIFIER_CHARS}$`,
})

const LUA_EDITING = simpleEditing(2, {
  lineComments: ['--'],
  blockComment: { start: '--[[', end: ']]' },
  brackets: BRACKETS,
  autoCloseBefore: ')]},',
  wordCharacters: IDENTIFIER_CHARS,
})

const PERL_EDITING = simpleEditing(4, {
  lineComments: ['#'],
  brackets: BRACKETS,
  autoCloseBefore: ')]},',
  wordCharacters: `${IDENTIFIER_CHARS}$@%`,
})

const R_EDITING = simpleEditing(2, {
  lineComments: ['#'],
  brackets: BRACKETS,
  autoCloseBefore: ')]},',
  wordCharacters: `${IDENTIFIER_CHARS}.`,
})

const JULIA_EDITING = simpleEditing(4, {
  lineComments: ['#'],
  blockComment: { start: '#=', end: '=#' },
  brackets: BRACKETS,
  autoCloseBefore: ')]},',
  wordCharacters: `${IDENTIFIER_CHARS}!`,
})

const CLOJURE_EDITING = simpleEditing(2, {
  lineComments: [';'],
  brackets: BRACKETS,
  autoCloseBefore: ')]}',
  wordCharacters: `${IDENTIFIER_CHARS}-?!*+./`,
})

const HASKELL_EDITING = simpleEditing(2, {
  lineComments: ['--'],
  blockComment: { start: '{-', end: '-}' },
  brackets: BRACKETS,
  autoCloseBefore: ')]}',
  wordCharacters: `${IDENTIFIER_CHARS}'`,
})

const ERLANG_EDITING = simpleEditing(4, {
  lineComments: ['%'],
  brackets: BRACKETS,
  autoCloseBefore: ')]}.',
  wordCharacters: IDENTIFIER_CHARS,
})

const SQL_EDITING = simpleEditing(2, {
  lineComments: ['--'],
  blockComment: { start: '/*', end: '*/' },
  brackets: BRACKETS,
  autoCloseBefore: ')]};,',
  wordCharacters: `${IDENTIFIER_CHARS}$`,
})

const GRAPHQL_EDITING = simpleEditing(2, {
  lineComments: ['#'],
  brackets: BRACKETS,
  autoCloseBefore: ')]}{:',
  wordCharacters: IDENTIFIER_CHARS,
})

const TOML_EDITING = simpleEditing(2, {
  lineComments: ['#'],
  brackets: BRACKETS,
  autoCloseBefore: ')]},',
  wordCharacters: `${IDENTIFIER_CHARS}-.`,
})

const PROPERTIES_EDITING = simpleEditing(4, {
  lineComments: ['#', '!'],
  wordCharacters: `${IDENTIFIER_CHARS}.-`,
})

const SHELL_EDITING = simpleEditing(2, {
  lineComments: ['#'],
  brackets: BRACKETS,
  autoCloseBefore: ')]}',
  wordCharacters: `${IDENTIFIER_CHARS}-`,
})

const POWERSHELL_EDITING = simpleEditing(4, {
  lineComments: ['#'],
  blockComment: { start: '<#', end: '#>' },
  brackets: BRACKETS,
  autoCloseBefore: ')]}',
  wordCharacters: `${IDENTIFIER_CHARS}-$`,
})

const BATCH_EDITING = simpleEditing(4, {
  lineComments: ['REM', "'"],
  brackets: BRACKETS,
  autoCloseBefore: ')]}',
  wordCharacters: `${IDENTIFIER_CHARS}-`,
})

const DOCKERFILE_EDITING = simpleEditing(4, {
  lineComments: ['#'],
  brackets: BRACKETS,
  autoCloseBefore: ')]}',
  wordCharacters: `${IDENTIFIER_CHARS}-$.`,
})

const NGINX_EDITING = simpleEditing(4, {
  lineComments: ['#'],
  brackets: BRACKETS,
  autoCloseBefore: ')]};',
  wordCharacters: `${IDENTIFIER_CHARS}-$.`,
})

const DIFF_EDITING: EditorEditingMetadata = {
  tabSize: 2,
  hardTabs: false,
  indent: { unit: 2, useTabs: false },
}

const PASCAL_EDITING = simpleEditing(2, {
  lineComments: ['//'],
  blockComment: { start: '(*', end: '*)' },
  brackets: BRACKETS,
  autoCloseBefore: ')]};',
  wordCharacters: IDENTIFIER_CHARS,
})

const SCHEME_EDITING = simpleEditing(2, {
  lineComments: [';'],
  blockComment: { start: '#|', end: '|#' },
  brackets: [
    { open: '(', close: ')' },
    { open: '[', close: ']' },
  ],
  autoCloseBefore: ')]',
  wordCharacters: `${IDENTIFIER_CHARS}-?!*+./`,
})

const TCL_EDITING = simpleEditing(4, {
  lineComments: ['#'],
  brackets: BRACKETS,
  autoCloseBefore: ')]}',
  wordCharacters: `${IDENTIFIER_CHARS}-$:`,
})

const SASS_EDITING = simpleEditing(2, {
  lineComments: ['//'],
  blockComment: { start: '/*', end: '*/' },
  brackets: BRACKETS,
  autoCloseBefore: ')]};,',
  wordCharacters: `${IDENTIFIER_CHARS}-$`,
})

const STYLUS_EDITING = simpleEditing(2, {
  lineComments: ['//'],
  blockComment: { start: '/*', end: '*/' },
  brackets: BRACKETS,
  autoCloseBefore: ')]}',
  wordCharacters: `${IDENTIFIER_CHARS}-$`,
})

const PUG_EDITING = simpleEditing(2, {
  lineComments: ['//'],
  brackets: BRACKETS,
  autoCloseBefore: ')]}',
  wordCharacters: `${IDENTIFIER_CHARS}-`,
})

const JSONL_EDITING = simpleEditing(2, {
  lineComments: ['//'],
  brackets: BRACKETS,
  autoCloseBefore: ')]},',
  wordCharacters: IDENTIFIER_CHARS,
})

/** 一个内置语言的静态规格（构造器只在 `syntax.load()` 里调用）。 */
interface BuiltinLanguageSpec {
  readonly id: string
  readonly name: string
  readonly extensions: readonly string[]
  readonly fileNames?: readonly string[]
  readonly load: () => Lang
  readonly editing: EditorEditingMetadata
}

/**
 * 内置语言规格表（顺序即注册顺序）。
 *
 * `id` 之外的字段只用于描述符 / 编辑元数据；`load` 是惰性构造闭包，模块顶层不
 * 会调用任何 Lezer 语法构造器或 `StreamLanguage.define`。
 */
const BUILTIN_SPECS: readonly BuiltinLanguageSpec[] = [
  // ── Lezer 语法树 ────────────────────────────────────────────────
  {
    id: 'json',
    name: 'JSON',
    extensions: ['.json', '.jsonc', '.json5'],
    load: () => json(),
    editing: JSON_EDITING,
  },
  {
    id: 'markdown',
    name: 'Markdown',
    extensions: ['.md', '.markdown', '.mdx'],
    load: () => markdown(),
    editing: MARKDOWN_EDITING,
  },
  {
    id: 'html',
    name: 'HTML',
    // .svelte 沿用原 FACTORIES 的映射（html 模式），保留未迁出扩展名的高亮能力。
    extensions: ['.html', '.htm', '.xhtml', '.svelte'],
    load: () => html(),
    editing: MARKUP_EDITING,
  },
  {
    id: 'css',
    name: 'CSS',
    extensions: ['.css'],
    load: () => css(),
    editing: CSS_EDITING,
  },
  {
    id: 'yaml',
    name: 'YAML',
    extensions: ['.yaml', '.yml'],
    load: () => yaml(),
    editing: YAML_EDITING,
  },

  // ── C 系（StreamLanguage） ─────────────────────────────────────
  {
    id: 'c',
    name: 'C',
    extensions: ['.c', '.h'],
    load: () => StreamLanguage.define(c),
    editing: C_LIKE_4,
  },
  {
    id: 'cpp',
    name: 'C++',
    extensions: ['.cpp', '.cc', '.cxx', '.hpp', '.hh'],
    load: () => StreamLanguage.define(cpp),
    editing: C_LIKE_4,
  },
  {
    id: 'csharp',
    name: 'C#',
    extensions: ['.cs'],
    load: () => StreamLanguage.define(csharp),
    editing: C_LIKE_4,
  },
  {
    id: 'kotlin',
    name: 'Kotlin',
    extensions: ['.kt', '.kts'],
    load: () => StreamLanguage.define(kotlin),
    editing: C_LIKE_4,
  },
  {
    id: 'scala',
    name: 'Scala',
    extensions: ['.scala'],
    load: () => StreamLanguage.define(scala),
    editing: C_LIKE_2,
  },
  {
    id: 'dart',
    name: 'Dart',
    extensions: ['.dart'],
    load: () => StreamLanguage.define(dart),
    editing: C_LIKE_2,
  },
  {
    id: 'objective-c',
    name: 'Objective-C',
    extensions: ['.m', '.mm'],
    load: () => StreamLanguage.define(objectiveC),
    editing: C_LIKE_4,
  },
  {
    id: 'rust',
    name: 'Rust',
    extensions: ['.rs'],
    load: () => StreamLanguage.define(rust),
    editing: C_LIKE_4,
  },
  {
    id: 'go',
    name: 'Go',
    extensions: ['.go'],
    load: () => StreamLanguage.define(go),
    editing: GO_EDITING,
  },
  {
    id: 'ruby',
    name: 'Ruby',
    // .ex / .exs 沿用原 FACTORIES 映射（ruby 模式），保留原表的高亮能力。
    extensions: ['.rb', '.ex', '.exs'],
    load: () => StreamLanguage.define(ruby),
    editing: RUBY_EDITING,
  },
  {
    id: 'php',
    name: 'PHP',
    // 原表把 .php 映射到 clike 的 c 模式；照搬。
    extensions: ['.php'],
    load: () => StreamLanguage.define(c),
    editing: PHP_EDITING,
  },
  {
    id: 'swift',
    name: 'Swift',
    extensions: ['.swift'],
    load: () => StreamLanguage.define(swift),
    editing: C_LIKE_4,
  },
  {
    id: 'lua',
    name: 'Lua',
    extensions: ['.lua'],
    load: () => StreamLanguage.define(lua),
    editing: LUA_EDITING,
  },
  {
    id: 'perl',
    name: 'Perl',
    extensions: ['.pl', '.pm'],
    load: () => StreamLanguage.define(perl),
    editing: PERL_EDITING,
  },
  {
    id: 'r',
    name: 'R',
    extensions: ['.r'],
    load: () => StreamLanguage.define(r),
    editing: R_EDITING,
  },
  {
    id: 'julia',
    name: 'Julia',
    extensions: ['.jl'],
    load: () => StreamLanguage.define(julia),
    editing: JULIA_EDITING,
  },
  {
    id: 'clojure',
    name: 'Clojure',
    extensions: ['.clj', '.cljs', '.edn'],
    load: () => StreamLanguage.define(clojure),
    editing: CLOJURE_EDITING,
  },
  {
    id: 'haskell',
    name: 'Haskell',
    extensions: ['.hs'],
    load: () => StreamLanguage.define(haskell),
    editing: HASKELL_EDITING,
  },
  {
    id: 'erlang',
    name: 'Erlang',
    extensions: ['.erl', '.hrl'],
    load: () => StreamLanguage.define(erlang),
    editing: ERLANG_EDITING,
  },
  {
    id: 'sql',
    name: 'SQL',
    extensions: ['.sql'],
    load: () => StreamLanguage.define(standardSQL),
    editing: SQL_EDITING,
  },
  {
    id: 'graphql',
    name: 'GraphQL',
    // 原表把 GraphQL 映射到 standardSQL 模式；照搬。
    extensions: ['.graphql', '.gql'],
    load: () => StreamLanguage.define(standardSQL),
    editing: GRAPHQL_EDITING,
  },
  {
    id: 'xml',
    name: 'XML',
    extensions: ['.xml', '.svg'],
    load: () => StreamLanguage.define(xml),
    editing: MARKUP_EDITING,
  },
  {
    id: 'toml',
    name: 'TOML',
    extensions: ['.toml'],
    load: () => StreamLanguage.define(toml),
    editing: TOML_EDITING,
  },
  {
    id: 'properties',
    name: 'Properties',
    extensions: ['.ini', '.cfg', '.conf', '.env', '.properties'],
    // 无扩展名的 .env 文件（原 languageFor 会把 .env 当扩展名匹配）。
    fileNames: ['.env'],
    load: () => StreamLanguage.define(properties),
    editing: PROPERTIES_EDITING,
  },
  {
    id: 'shell',
    name: 'Shell',
    extensions: ['.sh', '.bash', '.zsh', '.fish'],
    // 原 languageFor 对无扩展名的 Makefile / GNUmakefile 给 shell 高亮（大小写不敏感）。
    fileNames: ['Makefile', 'makefile', 'GNUmakefile', 'gnumakefile'],
    load: () => StreamLanguage.define(shell),
    editing: SHELL_EDITING,
  },
  {
    id: 'powershell',
    name: 'PowerShell',
    extensions: ['.ps1'],
    load: () => StreamLanguage.define(powerShell),
    editing: POWERSHELL_EDITING,
  },
  {
    id: 'batch',
    name: 'Batch',
    // 原表 .bat / .cmd / .vb 都用 legacy vb 模式；保留同一映射。
    extensions: ['.bat', '.cmd', '.vb'],
    load: () => StreamLanguage.define(vb),
    editing: BATCH_EDITING,
  },
  {
    id: 'dockerfile',
    name: 'Dockerfile',
    extensions: ['.dockerfile'],
    // 原 languageFor 把无扩展名的 Dockerfile 和 .dockerfile 都映射到 dockerFile 模式。
    fileNames: ['Dockerfile', 'dockerfile'],
    load: () => StreamLanguage.define(dockerFile),
    editing: DOCKERFILE_EDITING,
  },
  {
    id: 'nginx',
    name: 'Nginx',
    extensions: ['.nginx'],
    load: () => StreamLanguage.define(nginx),
    editing: NGINX_EDITING,
  },
  {
    id: 'diff',
    name: 'Diff',
    extensions: ['.diff', '.patch'],
    load: () => StreamLanguage.define(diff),
    editing: DIFF_EDITING,
  },
  {
    id: 'pascal',
    name: 'Pascal',
    extensions: ['.pas'],
    load: () => StreamLanguage.define(pascal),
    editing: PASCAL_EDITING,
  },
  {
    id: 'scheme',
    name: 'Scheme',
    extensions: ['.scm'],
    load: () => StreamLanguage.define(scheme),
    editing: SCHEME_EDITING,
  },
  {
    id: 'tcl',
    name: 'Tcl',
    extensions: ['.tcl'],
    load: () => StreamLanguage.define(tcl),
    editing: TCL_EDITING,
  },
  {
    id: 'sass',
    name: 'Sass',
    extensions: ['.scss', '.sass', '.less'],
    load: () => StreamLanguage.define(sass),
    editing: SASS_EDITING,
  },
  {
    id: 'stylus',
    name: 'Stylus',
    extensions: ['.styl'],
    load: () => StreamLanguage.define(stylus),
    editing: STYLUS_EDITING,
  },
  {
    id: 'pug',
    name: 'Pug',
    extensions: ['.pug', '.jade'],
    load: () => StreamLanguage.define(pug),
    editing: PUG_EDITING,
  },

  // ── 行式 JSON（自研 tokenizer，见 jsonl.ts） ────────────────────
  {
    id: 'jsonl',
    name: 'JSON Lines',
    extensions: ['.jsonl', '.ndjson'],
    load: () => StreamLanguage.define(jsonlMode),
    editing: JSONL_EDITING,
  },
]

/** 全部内置语言描述符（按注册顺序；内容纯数据，可变性由调用方自行保证）。 */
export const BUILTIN_LANGUAGE_DESCRIPTORS: readonly LanguageDescriptor[] = BUILTIN_SPECS.map(
  (spec) => ({
    id: spec.id,
    name: spec.name,
    fileMatch: {
      extensions: [...spec.extensions],
      ...(spec.fileNames === undefined ? {} : { fileNames: [...spec.fileNames] }),
    },
  }),
)

/**
 * 全部内置编辑器语言贡献（按注册顺序）。
 *
 * `syntax.load()` 是唯一会构造 CodeMirror 语言扩展的地方；每个贡献只带编辑元数据
 * 与懒加载语法，不带 snippet / structure / embedded。
 */
export const BUILTIN_EDITOR_CONTRIBUTIONS: readonly EditorLanguageContribution[] =
  BUILTIN_SPECS.map((spec) => ({
    id: `${spec.id}-builtin`,
    languageId: spec.id,
    editing: spec.editing,
    syntax: {
      load: async () => ({ extension: spec.load(), languageId: spec.id }),
    },
  }))

/**
 * 注册内置语法所需的最小注册表窄面（`EditorLanguageRegistry` 结构兼容）。
 * 不 import `dsh-ide-languages` 运行时。
 */
export interface BuiltinSyntaxRegistry {
  registerLanguage(descriptor: LanguageDescriptor): () => void
  register(contribution: EditorLanguageContribution): () => void
}

/**
 * 把全部内置语言描述符与编辑器贡献注册到 v2 `EditorLanguageRegistry`。
 *
 * 顺序：语言描述符 → 编辑器贡献；任一步失败会回滚此前已注册的部分再抛出。
 * 返回的清理闭包逆序注销全部条目，可重复调用。
 *
 * @param registry - `devtoolsEditorLanguages` 服务实例（结构兼容）。
 * @returns 幂等的清理闭包。
 */
export function registerBuiltinSyntax(registry: BuiltinSyntaxRegistry): () => void {
  const disposers: Array<() => void> = []
  try {
    for (const descriptor of BUILTIN_LANGUAGE_DESCRIPTORS) {
      disposers.push(registry.registerLanguage(descriptor))
    }
    for (const contribution of BUILTIN_EDITOR_CONTRIBUTIONS) {
      disposers.push(registry.register(contribution))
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
