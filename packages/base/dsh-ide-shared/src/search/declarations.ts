/**
 * 声明抽取 —— **纯函数，不碰文件系统 / IPC**：给一段文本和一个扩展名，吐出
 * 「这里声明了哪些类型」。
 *
 * ## 为什么是正则而不是解析器
 *
 * L2 声明索引（宿主扫描）的定位是「没有语言服务也能搜到类」，不是 AST。用正则
 * 换来的代价，方案里已经写明：多行声明可能漏（`public\nclass Foo`），字符串 /
 * 注释里的 `class` 字样可能误报。用户要的是「跳到那个类」，有语言服务时以服务
 * 为准并去重。
 *
 * ## 规则是数据
 *
 * 每种语言在 {@link DECLARATION_RULES} 里就是一行 `(kind, 正则)`：核心代码里
 * 不出现任何具体语言名，新增语言 = 加数据行 + 加 fixture（见方案 §4.6 不变量 1）。
 * 正则里的 `kind` 可以直接是固定档位（Python 的 `class`），也可以由捕获组给出
 * （Java 的 `class|interface|enum|record`）。
 *
 * ## 这一层做什么 / 不做什么
 *
 * - 逐行匹配：空行与 `//`、`*`、`#`、`--` 开头的注释行跳过；
 * - 单文件条数上限（默认 200，见方案附录 B）——撞上限就停；
 * - 花括号语言顺带记一层 `container`（嵌套类型的外层名字），只做「同一行开了
 *   `{`」这种最常见形态，**不承诺** AST 级准确；
 * - `module-info` / `package-info` 不产出任何声明（由
 *   {@link parseFileDeclarations} 按文件名挡住）。
 *
 * 宿主路由（`GET /devtools-files/declarations`）应使用
 * {@link parseFileDeclarations} 与 {@link packageOfPath}，而不是自己再写一套；
 * 类搜索的副标题 / 限定名过滤用 {@link qualifierOf}（Java 系等于 `packageOfPath`）。
 */

/** 声明的种类：正则里认出的语言关键字，统一成这张小表。 */
export type DeclarationKind =
  | 'class'
  | 'interface'
  | 'enum'
  | 'record'
  | 'struct'
  | 'trait'
  | 'object'
  | 'type'
  | 'annotation'
  | 'module'

/** 一条语言规则：在单行文本上找一类声明。 */
export interface DeclarationRule {
  /** 正则；`kindGroup` / `nameGroup` 指向捕获组。 */
  readonly pattern: RegExp
  /** `kind` 由捕获组给出时，它在第几组（1 起）。 */
  readonly kindGroup?: number
  /** `kind` 固定时直接给值（与 `kindGroup` 二选一）。 */
  readonly kind?: DeclarationKind
  /** name 在第几捕获组，默认 1。 */
  readonly nameGroup?: number
}

/** 抽出来的一条声明（还没有路径 / 行号之外的上下文）。 */
export interface ParsedDeclaration {
  readonly name: string
  readonly kind: DeclarationKind
  /** 1 起。 */
  readonly line: number
  /** 嵌套类型的外层名字（花括号语言尽力而为；顶层声明没有这个字段）。 */
  readonly container?: string
}

/** 单文件声明数上限的可选覆盖（方案默认 200）。 */
export interface DeclarationLimits {
  readonly maxDeclarations?: number
}

/** 方案附录 B 的默认值：单文件最多 200 条声明。 */
export const DEFAULT_MAX_DECLARATIONS = 200

// ───────────────────────────── 跳过目录表（数据） ─────────────────────────────

/**
 * 全文查找 / 文件名索引跳过的目录名 —— **保守**名单。
 *
 * 只放「内容不是用户写的、文件极多、几乎没人想在里面搜」的目录：版本库元数据、
 * 依赖目录、构建产物。宿主遍历器与客户端文件名索引共用这一份：两边各写一份的
 * 结局一定是漂成「文件树里搜得到、全文查找搜不到」这种没法解释的差异。
 *
 * 只看**条目名**（不是相对路径），所以任何层级上叫这些名字的目录都跳过。
 */
export const WORKSPACE_SKIP_DIRS_DEFAULT: ReadonlySet<string> = new Set([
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

/**
 * 声明索引（L2）跳过的目录名：在 {@link WORKSPACE_SKIP_DIRS_DEFAULT} 之上补
 * Python / Go 生态的虚拟环境、包缓存与第三方依赖摊平目录。
 *
 * 声明索引要的是「用户写的类型」，而 `site-packages` / `env` 里是成千上万个
 * 第三方 `.py`，不跳会把扫描预算全烧在库代码上。全文查找**不**跳这些目录 ——
 * 有人就是要搜 `vendor/` 里的实现，这也是两张表分级而不是合并成一张的理由。
 */
export const WORKSPACE_SKIP_DIRS_AGGRESSIVE: ReadonlySet<string> = new Set([
  ...WORKSPACE_SKIP_DIRS_DEFAULT,
  'env',
  '.tox',
  '.nox',
  '.eggs',
  'site-packages',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  'vendor',
])

// ───────────────────────────── 语言规则表（数据） ─────────────────────────────

/**
 * TypeScript：`.ts` / `.tsx` 共用一组规则。
 *
 * 顺序有意义（一行命中第一条就停）：`const X = class` 要排在普通 `class` 前面，
 * 否则类表达式会报内部名（用户搜的是绑定名）；`declare module 'x'` 的引号名字
 * 要排在 `namespace|module X` 前面，否则只有引号形式的环境模块会被漏掉。
 */
const TYPESCRIPT_RULES: readonly DeclarationRule[] = [
  {
    kind: 'class',
    nameGroup: 1,
    pattern: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*class\b/u,
  },
  {
    kind: 'module',
    nameGroup: 1,
    pattern: /^\s*(?:export\s+)?(?:declare\s+)?module\s+['"]([^'"]+)['"]/u,
  },
  {
    kind: 'module',
    nameGroup: 1,
    pattern: /^\s*(?:export\s+)?(?:declare\s+)?(?:namespace|module)\s+([A-Za-z_$][\w$]*)/u,
  },
  {
    kindGroup: 1,
    nameGroup: 2,
    pattern: /(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(class|interface|enum|type)\s+([A-Za-z_$][\w$]*)/u,
  },
]

/** JavaScript：`.js` / `.jsx` / `.mjs` 共用一组规则。 */
const JAVASCRIPT_RULES: readonly DeclarationRule[] = [
  { kind: 'class', nameGroup: 1, pattern: /class\s+([A-Za-z_$][\w$]*)/u },
]

/** Python：`.py` / `.pyi` 共用一组规则（存根就是 Python 的类型面）。 */
const PYTHON_RULES: readonly DeclarationRule[] = [
  { kind: 'class', nameGroup: 1, pattern: /^\s*class\s+([A-Za-z_]\w*)/u },
]

/**
 * Go：`struct` / `interface`（含泛型参数）、函数类型与类型别名。
 *
 * 别名归 `type` 档：`type Handler func(…)`、`type OrderID = string` 都是用户会
 * 从类列表里跳过去的类型名，虽然 Go 里没有「类」这个概念。
 */
const GO_RULES: readonly DeclarationRule[] = [
  {
    kindGroup: 2,
    nameGroup: 1,
    pattern: /^type\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*(struct|interface)\b/u,
  },
  { kind: 'type', nameGroup: 1, pattern: /^type\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*=\s*\S/u },
  { kind: 'type', nameGroup: 1, pattern: /^type\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*func\b/u },
]

/**
 * 扩展名 → 规则列表。**这是语言知识的唯一落点**：顺序有意义（一行命中第一条
 * 规则就停），例如 Java 的 `@interface` 必须排在 `class|interface|...` 前面，
 * 否则注解会被当成普通 interface。
 */
export const DECLARATION_RULES: Readonly<Record<string, readonly DeclarationRule[]>> = {
  '.java': [
    { kind: 'annotation', nameGroup: 1, pattern: /@interface\s+([A-Za-z_$][\w$]*)/u },
    {
      kindGroup: 1,
      nameGroup: 2,
      pattern: /\b(class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/u,
    },
  ],
  '.kt': [
    {
      kindGroup: 1,
      nameGroup: 2,
      pattern: /(?:data\s+|sealed\s+|abstract\s+|open\s+)?(class|interface|object)\s+([A-Za-z_]\w*)/u,
    },
  ],
  '.scala': [
    { kindGroup: 1, nameGroup: 2, pattern: /(?:case\s+)?(class|trait|object)\s+([A-Za-z_]\w*)/u },
  ],
  '.cs': [
    { kindGroup: 1, nameGroup: 2, pattern: /(class|interface|struct|enum|record)\s+([A-Za-z_]\w*)/u },
  ],
  '.py': PYTHON_RULES,
  '.pyi': PYTHON_RULES,
  '.ts': TYPESCRIPT_RULES,
  '.tsx': TYPESCRIPT_RULES,
  '.js': JAVASCRIPT_RULES,
  '.jsx': JAVASCRIPT_RULES,
  '.mjs': JAVASCRIPT_RULES,
  '.go': GO_RULES,
  '.rs': [{ kindGroup: 1, nameGroup: 2, pattern: /(?:pub\s+)?(struct|enum|trait)\s+([A-Za-z_]\w*)/u }],
  '.php': [
    {
      kindGroup: 1,
      nameGroup: 2,
      pattern: /(?:abstract\s+|final\s+)?(class|interface|trait|enum)\s+([A-Za-z_]\w*)/u,
    },
  ],
  '.rb': [{ kindGroup: 1, nameGroup: 2, pattern: /^\s*(class|module)\s+([A-Z]\w*)/u }],
}

/** 声明索引认可的扩展名（宿主白名单直接用它，避免再维护第二份）。 */
export const DECLARATION_EXTENSIONS: readonly string[] = Object.freeze(Object.keys(DECLARATION_RULES))

/** 多行分组声明（Go 的 `type ( … )`）的规则：怎么进块、怎么出块、块里逐行怎么认。 */
export interface DeclarationGroupRule {
  /** 进入分组块的行（`kind ( … )`）。 */
  readonly open: RegExp
  /** 退出分组块的行。 */
  readonly close: RegExp
  /** 块内的声明行规则，语义与 {@link DeclarationRule} 相同（一行第一条命中即停）。 */
  readonly members: readonly DeclarationRule[]
}

/**
 * 扩展名 → 分组声明规则。
 *
 * 为什么不是一条跨行正则：`^type\s*\([\s\S]*\)` 会把整段文本当成一条匹配，
 * 行号、注释跳过、单文件条数上限、嵌套 container 的语义全部失守。这里只加一个
 * 「分组中」状态，块内仍然逐行走和顶层一样的匹配函数。
 *
 * 目前只有 Go 需要它；没有条目的扩展名按「不会进入分组」处理。
 */
export const DECLARATION_GROUP_RULES: Readonly<Record<string, DeclarationGroupRule>> = {
  '.go': {
    open: /^\s*type\s*\(\s*$/u,
    close: /^\s*\)/u,
    members: [
      {
        kindGroup: 2,
        nameGroup: 1,
        pattern: /^\s*([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*(struct|interface)\b/u,
      },
      { kind: 'type', nameGroup: 1, pattern: /^\s*([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*=\s*\S/u },
      { kind: 'type', nameGroup: 1, pattern: /^\s*([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*func\b/u },
    ],
  },
}

/** 正则里可以当作 `kind` 的语言关键字（`kindGroup` 命中后用它做类型收窄）。 */
const DECLARATION_KINDS: ReadonlySet<string> = new Set<DeclarationKind>([
  'class',
  'interface',
  'enum',
  'record',
  'struct',
  'trait',
  'object',
  'type',
  'annotation',
  'module',
])

/** 注释行前缀：整行以这些开头就不参与匹配（方案 §5.2 逐行匹配一节）。 */
const COMMENT_PREFIXES: readonly string[] = ['//', '*', '#', '--']

/** 不产出声明的特殊文件名（去掉扩展名后比较）。 */
const IGNORED_DECLARATION_STEMS: ReadonlySet<string> = new Set(['module-info', 'package-info'])

// ───────────────────────────── 解析 ─────────────────────────────

/**
 * 从规则命中里取档位：固定档位直接返回，否则读 `kindGroup` 指向的关键字。
 *
 * @param rule - 命中的规则。
 * @param match - 该规则的正则匹配结果。
 * @returns 档位；捕获到的关键字不在小表里返回 `undefined`。
 */
function kindOfMatch(rule: DeclarationRule, match: RegExpExecArray): DeclarationKind | undefined {
  if (rule.kindGroup === undefined) return rule.kind
  const keyword = match[rule.kindGroup]
  if (keyword === undefined || !DECLARATION_KINDS.has(keyword)) return undefined
  return keyword as DeclarationKind
}

/**
 * 判定一行命中了哪条规则（按规则表顺序，第一条命中即停）。
 *
 * @param rules - 该扩展名的规则。
 * @param line - 原始行（保留缩进，`^\s*` 类规则需要它）。
 * @returns 名字与档位；不命中返回 `undefined`。
 */
function matchDeclaration(
  rules: readonly DeclarationRule[],
  line: string,
): { readonly name: string; readonly kind: DeclarationKind } | undefined {
  for (const rule of rules) {
    const match = rule.pattern.exec(line)
    if (match === null) continue
    const name = match[rule.nameGroup ?? 1]
    if (name === undefined) continue
    const kind = kindOfMatch(rule, match)
    if (kind === undefined) continue
    return { name, kind }
  }
  return undefined
}

/**
 * 从一段文本里抽出类型声明。
 *
 * @param text - 文件内容。
 * @param extension - 扩展名，带不带点都行（`.java` / `java`），大小写不敏感。
 * @param limits - 可选上限覆盖；默认 {@link DEFAULT_MAX_DECLARATIONS}。
 * @returns 声明列表（按行号升序）；不认识的扩展名返回空数组。
 */
export function parseDeclarations(
  text: string,
  extension: string,
  limits: DeclarationLimits = {},
): ParsedDeclaration[] {
  const normalized = extension.startsWith('.') ? extension : `.${extension}`
  const rules = DECLARATION_RULES[normalized.toLowerCase()]
  if (rules === undefined) return []
  const maxDeclarations = Math.max(0, limits.maxDeclarations ?? DEFAULT_MAX_DECLARATIONS)
  if (maxDeclarations === 0) return []

  const declarations: ParsedDeclaration[] = []
  /** 未闭合的声明：花括号语言的 container 栈（只记「同一行开了 `{`」的声明）。 */
  const containerStack: { readonly name: string; readonly depth: number }[] = []
  /** 当前所在的分组声明块（Go 的 `type ( … )`）；块内换一份规则表继续逐行匹配。 */
  let group: { readonly rule: DeclarationGroupRule; readonly baseDepth: number } | undefined
  const groupRule = DECLARATION_GROUP_RULES[normalized.toLowerCase()]
  let depth = 0
  const lines = text.split(/\r?\n/u)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const trimmed = line.trim()
    if (trimmed === '') continue
    if (COMMENT_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) continue
    let declaration: { readonly name: string; readonly kind: DeclarationKind } | undefined
    if (group !== undefined) {
      if (group.rule.close.test(trimmed)) {
        group = undefined
        continue
      }
      // 成员自己的 `{ … }` 体里是字段 / 方法，不是声明：只在块自身的层级上认。
      if (depth === group.baseDepth) declaration = matchDeclaration(group.rule.members, line)
    } else if (groupRule !== undefined && groupRule.open.test(trimmed)) {
      group = { rule: groupRule, baseDepth: depth }
      continue
    } else {
      declaration = matchDeclaration(rules, line)
    }
    const container = containerStack[containerStack.length - 1]?.name
    // 先算 container 再动花括号：同一行先开 `{` 的声明，自己是别人的 container，
    // 不该把自己算成自己的 container。
    let opened = false
    for (const character of line) {
      if (character === '{') {
        depth += 1
        if (declaration !== undefined && !opened) {
          containerStack.push({ name: declaration.name, depth })
          opened = true
        }
      } else if (character === '}') {
        depth -= 1
        while (containerStack.length > 0 && (containerStack[containerStack.length - 1]?.depth ?? 0) > depth) {
          containerStack.pop()
        }
      }
    }
    if (declaration === undefined) continue
    declarations.push({
      name: declaration.name,
      kind: declaration.kind,
      line: index + 1,
      ...(container === undefined ? {} : { container }),
    })
    if (declarations.length >= maxDeclarations) break
  }
  return declarations
}

/**
 * 把路径统一成 `/` 分隔、去掉 `./` 前缀（Windows 路径也认）。
 *
 * @param path - 任意平台风格的路径。
 * @returns 规整后的路径。
 */
function normalizePath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//u, '')
}

/**
 * 取路径里的扩展名（小写，含点）。
 *
 * @param path - 文件路径。
 * @returns 例如 `.java`；没有扩展名（或只有隐藏文件名）时返回 `undefined`。
 */
export function extensionOfPath(path: string): string | undefined {
  const normalized = normalizePath(path)
  const base = normalized.slice(normalized.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return undefined
  return base.slice(dot).toLowerCase()
}

/**
 * 这个文件是不是「只承载包/模块信息、不该产出类声明」的特殊文件。
 *
 * 方案要求 `module-info` / `package-info` 不产生结果：即便正则碰巧命中，也不能
 * 让它们出现在类搜索里。
 *
 * @param path - 文件路径。
 * @returns 是否忽略。
 */
export function isIgnoredDeclarationFile(path: string): boolean {
  const normalized = normalizePath(path)
  const base = normalized.slice(normalized.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  const stem = (dot <= 0 ? base : base.slice(0, dot)).toLowerCase()
  return IGNORED_DECLARATION_STEMS.has(stem)
}

/**
 * 按文件路径解析声明：挡住 `module-info` / `package-info`、按扩展名取规则。
 *
 * 宿主扫描（方案 §5.2 L2）应调用这个函数，而不是自己拼 `parseDeclarations` ——
 * 特殊文件名与白名单只维护一份。
 *
 * @param path - 文件路径（相对或绝对都行）。
 * @param text - 文件内容。
 * @param limits - 可选上限覆盖。
 * @returns 声明列表；不认识的扩展名 / 特殊文件返回空数组。
 */
export function parseFileDeclarations(
  path: string,
  text: string,
  limits: DeclarationLimits = {},
): ParsedDeclaration[] {
  if (isIgnoredDeclarationFile(path)) return []
  const extension = extensionOfPath(path)
  if (extension === undefined) return []
  return parseDeclarations(text, extension, limits)
}

// ───────────────────────────── 包名推导 ─────────────────────────────

/**
 * 包名锚点，按优先级排列（方案附录 A 的同一个顺序）。
 *
 * 命中锚点后，锚点之前的部分（工作区根 / 仓库名）全部丢掉，只留锚点之后的目录
 * 当作包名 —— 这样同一个类在不同挂载路径下算出来的包名一致。
 */
const PACKAGE_ANCHORS: readonly string[] = [
  '/src/main/java/',
  '/src/test/java/',
  '/src/main/kotlin/',
  '/src/',
]

/**
 * 从文件路径推导包名。
 *
 * 锚点按优先级：`/src/main/java/`、`/src/test/java/`、`/src/main/kotlin/`、
 * `/src/`；都没有就用相对目录（`.` 分隔）。锚点命中时，锚点之前的部分丢弃；
 * 回退时保留整个相对目录，**只作展示，不参与强匹配**（方案附录 A）。
 *
 * @param path - 文件路径（相对或绝对、`/` 或 `\` 分隔都行）。
 * @returns 点分包名；文件在工作区根（或锚点目录下直接放文件）时是空串。
 */
export function packageOfPath(path: string): string {
  const normalized = normalizePath(path)
  const withLeadingSlash = normalized.startsWith('/') ? normalized : `/${normalized}`
  for (const anchor of PACKAGE_ANCHORS) {
    const index = withLeadingSlash.indexOf(anchor)
    if (index === -1) continue
    return directorySegments(withLeadingSlash.slice(index + anchor.length)).join('.')
  }
  return directorySegments(normalized.replace(/^\/+/u, '')).join('.')
}

/**
 * 把「目录/文件」拆成目录段（丢掉文件名、空段与 `.`）。
 *
 * @param relativePath - 已规整的路径（可以带文件名）。
 * @returns 目录段。
 */
function directorySegments(relativePath: string): string[] {
  const segments = relativePath.split('/')
  segments.pop()
  return segments.filter((segment) => segment !== '' && segment !== '.')
}

// ───────────────────────────── 限定名推导 ─────────────────────────────

/**
 * 限定名的风格 —— 语言差异只落在这一张数据表（{@link QUALIFIER_STYLES}）里。
 *
 * - `package`：包名，点分（Java / Kotlin / Scala / C#）；
 * - `python-module`：模块路径，文件 stem 也算一段，`__init__.py` 取目录；
 * - `go-package`：目录最后一段（Go 的包名就是目录名）；
 * - `relative-directory`：相对目录原样保留 `/`（TS / JS 的模块路径观感）。
 */
export type QualifierStyle = 'package' | 'python-module' | 'go-package' | 'relative-directory'

/**
 * 扩展名 → 限定名风格。
 *
 * 做成数据而不是 `switch (extension)`：加一种语言只加一行，核心逻辑里不出现
 * 语言名。没有条目的扩展名回退 {@link packageOfPath}，与本票之前的行为逐字一致。
 */
export const QUALIFIER_STYLES: Readonly<Record<string, QualifierStyle>> = {
  '.java': 'package',
  '.kt': 'package',
  '.scala': 'package',
  '.cs': 'package',
  '.py': 'python-module',
  '.pyi': 'python-module',
  '.go': 'go-package',
  '.ts': 'relative-directory',
  '.tsx': 'relative-directory',
  '.js': 'relative-directory',
  '.jsx': 'relative-directory',
  '.mjs': 'relative-directory',
}

/**
 * 把扩展名规整成表键（补前导点、小写）。
 *
 * @param extension - 调用方给的扩展名（`py` / `.PY` / `undefined`）。
 * @returns 表键；没有扩展名时 `undefined`。
 */
function qualifierStyleOf(extension: string | undefined): QualifierStyle | undefined {
  if (extension === undefined || extension === '') return undefined
  const normalized = extension.startsWith('.') ? extension : `.${extension}`
  return QUALIFIER_STYLES[normalized.toLowerCase()]
}

/**
 * 把已规整的路径拆成「目录段 + 文件名 stem」。
 *
 * @param normalizedPath - 已统一成 `/` 分隔的路径。
 * @returns 目录段与去掉最后一个扩展名的文件名。
 */
function splitPath(normalizedPath: string): { readonly directories: string[]; readonly stem: string } {
  const segments = normalizedPath.split('/').filter((segment) => segment !== '' && segment !== '.')
  const base = segments.pop() ?? ''
  const dot = base.lastIndexOf('.')
  return { directories: segments, stem: dot <= 0 ? base : base.slice(0, dot) }
}

/**
 * 从文件路径推导**限定名**：类搜索副标题与限定名查询过滤共用的那个值。
 *
 * 与 {@link packageOfPath} 的关系：Java 系逐字相同；其它语言按
 * {@link QUALIFIER_STYLES} 换成用户在该语言里认得的观感 —— Python 是模块路径
 * （`app/services/orders.py` → `app.services.orders`），Go 是目录最后一段
 * （`orders`），TS 是相对目录（`src/app`）。
 *
 * @param path - 文件路径（相对或绝对、`/` 或 `\` 分隔都行）。
 * @param extension - 可选扩展名覆盖（带不带点、大小写都行）；缺省从路径推。
 * @returns 限定名；文件直接在仓库根下时是空串。
 */
export function qualifierOf(path: string, extension?: string): string {
  const normalized = normalizePath(path)
  switch (qualifierStyleOf(extension ?? extensionOfPath(path))) {
    case 'python-module': {
      const { directories, stem } = splitPath(normalized)
      // `__init__.py` 的限定名是它所在的包，不是 `app.services.__init__`。
      return [...directories, ...(stem === '__init__' ? [] : [stem])].join('.')
    }
    case 'go-package': {
      const { directories } = splitPath(normalized)
      return directories[directories.length - 1] ?? ''
    }
    case 'relative-directory':
      return splitPath(normalized).directories.join('/')
    default:
      return packageOfPath(normalized)
  }
}
