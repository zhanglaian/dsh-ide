// ★ **包分类守卫**（0.8 Tax-03；ADR-0024 第 7 / 8 / 9 / 11 条）。
//
// ADR-0024 把「语言」拆成 语言身份 / 服务形态 / 包分类 三个正交概念，并规定
// **命名是分类的唯一可见标识**（第 7 条）：
//
//   · `lang-*`    = 注册了 ≥1 个 `languageId` 的**文件语言服务**插件（编程语言或
//                   Vue 这类文件格式）；必须同时有非空扩展名、`service`、`editor`；
//   · `runtime-*` = 运行时（Node 等）：没有 languageId、没有语言服务/编辑器/扩展名，
//                   只登记运行锚点/运行贡献/工具链；
//   · `build-*`   = 构建工具（ADR-0020）：**没有语言身份**。当前唯一登记用途是
//                   「可运行目标发现」（`detect`/`legacyPlan`），见下方已知债务；
//   · 其它         = 平台/通用/清单/共享/薄壳，不套语言前缀。
//
// **已知债务（ADR-0018 语言/构建拆分的历史形状，不是语言所有权）**：
// `build-maven` / `build-gradle` 仍向 `ctx.devtoolsLanguages.register` 登记一份
// `LanguageRegistration`（`languageId: 'java'`、`extensions: []`、只有 `detect` /
// `legacyPlan`）。原因：0.7 票 37 把「可运行目标发现」拆进构建工具包时，检测贡献
// 挂在语言注册面上，而 `LanguageRegistration.languageId` 是必填字段 —— 构建工具
// 填的 `'java'` 只是满足类型，**不认领扩展名/LSP/编辑器**，语言身份仍归 `lang-java`。
// 0.9 应把 detect/legacyPlan 拆到独立注册面（语言注册表只收文件语言身份），届时
// 本守卫的 build-* 段与分类表注释一起收紧为「不得出现 languageId」。
//
// **守卫可红演示**（0.8 Tax-03 票面记录）：给 `runtime-node` 加一条 languageId 注册、
// 把某个 `lang-*` 的 `service` 去掉、把运行时卡片标题改回「Node 语言支持」——
// 三种退化都应让本文件变红。载荷是**静态源码 + 卡片 meta**（不需要 build，跑得很快）。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { PACKAGES, packagePathOf, ROOT as ROOT_URL } from './packages.mjs'

const ROOT = fileURLToPath(ROOT_URL)

/** 宿主内置的 8 种语言（卡片 meta 一份不能少，见 `test/locale.test.mjs`）。 */
const LOCALES = ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt']

/** ADR-0024 第 7 条的四种分类。 */
const CATEGORY = Object.freeze({
  LANGUAGE: 'language',
  RUNTIME: 'runtime',
  BUILD: 'build',
  PLATFORM: 'platform',
})

/**
 * ADR-0024 第 7 条的**显式分类表**（分类的唯一来源；ADR-0024 第 11 条）。
 *
 * 新增/删除包必须改这张表 —— 「忘了归类」是本守卫要拦的第一种退化。
 * `languageIds` 只对 `language` 分类必填（= 该包认领的文件语言 id）。
 */
const TAXONOMY = {
  // 语言服务（文件语言）：lang-* 必须注册 languageId + 非空扩展名 + service + editor。
  'dsh-ide-lang-java': {
    category: CATEGORY.LANGUAGE,
    languageIds: ['java'],
    registration: 'src/capabilities.ts',
  },
  'dsh-ide-lang-python': {
    category: CATEGORY.LANGUAGE,
    languageIds: ['python'],
    registration: 'src/capabilities.ts',
  },
  'dsh-ide-lang-typescript': {
    category: CATEGORY.LANGUAGE,
    languageIds: ['javascript', 'typescript'],
    registration: 'src/capabilities.ts',
  },
  'dsh-ide-lang-vue': {
    category: CATEGORY.LANGUAGE,
    languageIds: ['vue'],
    registration: 'src/capabilities.ts',
  },
  // 运行时（0.8 Tax-02 从 lang-node 改名）：没有语言身份。
  'dsh-ide-runtime-node': { category: CATEGORY.RUNTIME },
  // 构建工具（ADR-0020）：只允许 detect/legacyPlan 登记（已知债务见文件头）。
  'dsh-ide-build-maven': { category: CATEGORY.BUILD },
  'dsh-ide-build-gradle': { category: CATEGORY.BUILD },
  // 平台 / 通用 / 清单 / 共享：不套语言前缀、无语言身份。
  'dsh-ide': { category: CATEGORY.PLATFORM },
  'dsh-ide-shared': { category: CATEGORY.PLATFORM },
  'dsh-ide-runs': { category: CATEGORY.PLATFORM },
  'dsh-ide-languages': { category: CATEGORY.PLATFORM },
  // 内置语法包：经 v2 编辑器语言注册面提供常见格式的语法高亮；不是语言服务。
  'dsh-ide-builtin-syntax': { category: CATEGORY.PLATFORM },
  'dsh-ide-files': { category: CATEGORY.PLATFORM },
  'dsh-ide-git': { category: CATEGORY.PLATFORM },
  'dsh-ide-workbench': { category: CATEGORY.PLATFORM },
  'dsh-ide-terminal': { category: CATEGORY.PLATFORM },
  // IDE 配置页外壳：侧栏一条入口 + main 面板，宿主半身是空的 apply()。
  'dsh-ide-config': { category: CATEGORY.PLATFORM },
  'dsh-ide-picker': { category: CATEGORY.PLATFORM },
  'dsh-ide-ports': { category: CATEGORY.PLATFORM },
  // Agent 入口（纯宿主包）：全局 `/ide` 命令与内嵌 `ide-workflow` Skill。
  'dsh-ide-agent': { category: CATEGORY.PLATFORM },
}

/** 包目录名 → 发布包名（patch/README 里写包名，读文件用目录名）。 */
const NAME_BY_DIR = new Map(PACKAGES.map((pkg) => [pkg.dir, pkg.name]))

/**
 * 去掉注释（静态形状检查只看代码；注释里解释迁移、写否定句是允许的）。
 * @param text - 源码文本。
 * @returns 去掉块注释与整行行注释后的文本。
 */
function codeOf(text) {
  return text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '')
}

/**
 * 列出一个包 host 半（`src/`，跳过 `client/` 与 `node_modules`）的 `.ts`/`.tsx` 源文件。
 * @param dir - 包目录名。
 * @returns 绝对路径列表（排序稳定）。
 */
function hostSources(dir) {
  const root = join(ROOT, 'packages', packagePathOf(dir), 'src')
  if (!existsSync(root)) return []
  const out = []
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === 'client' || entry.name === 'node_modules') continue
      const child = join(current, entry.name)
      if (entry.isDirectory()) walk(child)
      else if (/\.tsx?$/u.test(entry.name)) out.push(child)
    }
  }
  walk(root)
  return out.sort()
}

/**
 * 一个包 host 半全部源码（去注释）拼起来，供「整包不得出现某形态」的断言。
 * @param dir - 包目录名。
 * @returns 代码文本。
 */
function hostCodeOf(dir) {
  return hostSources(dir)
    .map((file) => codeOf(readFileSync(file, 'utf8')))
    .join('\n')
}

/**
 * 读一个包某语言的插件卡片 meta。
 * @param dir - 包目录名。
 * @param language - 语言 id（zh/en/…）。
 * @returns `{ title, description }`。
 */
function readMeta(dir, language) {
  const file = join(ROOT, 'packages', packagePathOf(dir), 'locale', `${language}.json`)
  assert.ok(existsSync(file), `${dir} 缺 locale/${language}.json（卡片 meta 一份不能少）`)
  return JSON.parse(readFileSync(file, 'utf8')).meta
}

/**
 * 去掉注释后读一个包内指定源码文件。
 * @param dir - 包目录名。
 * @param relative - 包内相对路径。
 * @returns 代码文本。
 */
function codeAt(dir, relative) {
  const file = join(ROOT, 'packages', packagePathOf(dir), relative)
  assert.ok(existsSync(file), `${dir}/${relative} 不存在（分类表指向的实现文件没了？）`)
  return codeOf(readFileSync(file, 'utf8'))
}

/**
 * 按分类取包目录。
 * @param category - {@link CATEGORY} 里的分类。
 * @returns 排序后的目录名列表。
 */
function dirsOfCategory(category) {
  return Object.entries(TAXONOMY)
    .filter(([, entry]) => entry.category === category)
    .map(([dir]) => dir)
    .sort()
}

/**
 * 一个包认领的点扩展名字面量（宿主半源码里 `extensions: [...]` /
 * `XXX_EXTENSIONS = Object.freeze([...])` 两种写法都认）。
 * @param dir - 包目录名。
 * @returns 去重排序后的扩展名列表（例如 `['.java']`）。
 */
function extensionLiteralsOf(dir) {
  const found = new Set()
  for (const file of hostSources(dir)) {
    const code = codeOf(readFileSync(file, 'utf8'))
    for (const match of code.matchAll(
      /(?:extensions\s*:\s*|_EXTENSIONS[^=]*=\s*(?:Object\.freeze\()?\[)([^\]]*)\]/gu,
    )) {
      for (const literal of match[1].matchAll(/['"](\.[A-Za-z0-9]+)['"]/gu)) found.add(literal[1])
    }
  }
  return [...found].sort()
}

// ───────────────────── 1. 分类表覆盖全部包 ─────────────────────

test('★ 分类表覆盖全部 packages：无遗漏/无幽灵项，命名 = 分类的可见标识（ADR-0024 第 7/11 条）', () => {
  const dirs = PACKAGES.map((pkg) => pkg.dir).sort()
  assert.deepEqual(
    Object.keys(TAXONOMY).sort(),
    dirs,
    '分类表与 packages/* 不一致：新增包必须在 TAXONOMY 里显式归类（幽灵项同理要删）',
  )
  // dsh-remote 已拆到独立仓库，不再属于本工作树；本工作树是 20 个 IDE 包。
  // 基础 13 + 语言 4 + 运行时 1 + 构建 2 = 20。
  assert.equal(PACKAGES.length, 20, `工作树应为 20 包（基础组锁步 + 插件组独立版本），实际 ${String(PACKAGES.length)}（改包数同步改 README/本守卫）`)
  // 版本策略（ADR-0034 / docs/releasing.md）：基础 13 包在 Changesets fixed 组里锁步；
  // 语言 / 运行时 / 构建插件独立版本，不进 fixed 组。
  const changesetConfig = JSON.parse(readFileSync(new URL('../.changeset/config.json', import.meta.url), 'utf8'))
  const fixedGroups = changesetConfig.fixed ?? []
  assert.equal(fixedGroups.length, 1, 'Changesets 必须有且只有一个 fixed 组（基础组）')
  const platformPackages = PACKAGES.filter((pkg) => TAXONOMY[pkg.dir].category === CATEGORY.PLATFORM)
  assert.deepEqual(
    [...fixedGroups.flat()].sort(),
    platformPackages.map((pkg) => pkg.manifest.name).sort(),
    'Changesets fixed 组必须恰好是 13 个基础包（分类为 platform 的包）',
  )
  const baseVersion = platformPackages[0]?.manifest.version
  for (const pkg of platformPackages) {
    assert.equal(pkg.manifest.version, baseVersion, `${pkg.manifest.name} 属于基础组，必须与其它基础包同版本`)
  }
  for (const pkg of PACKAGES.filter((item) => TAXONOMY[item.dir].category !== CATEGORY.PLATFORM)) {
    assert.equal(
      fixedGroups.flat().includes(pkg.manifest.name),
      false,
      `${pkg.manifest.name} 是独立版本插件，不能放进基础组 fixed`,
    )
  }

  for (const dir of dirs) {
    const category = TAXONOMY[dir].category
    assert.ok(
      Object.values(CATEGORY).includes(category),
      `${dir} 的分类「${String(category)}」不是合法分类（${Object.values(CATEGORY).join(' / ')}）`,
    )
    // 正向：前缀 → 允许的分类（naming 是分类的唯一可见标识）。
    if (dir.startsWith('dsh-ide-lang-')) {
      assert.ok(
        category === CATEGORY.LANGUAGE,
        `${String(dir)} 有 lang-* 前缀，分类只能是语言服务，实际「${category}」`,
      )
    } else if (dir.startsWith('dsh-ide-runtime-')) {
      assert.equal(category, CATEGORY.RUNTIME, `${dir} 是 runtime-* 前缀，分类必须是运行时`)
    } else if (dir.startsWith('dsh-ide-build-')) {
      assert.equal(category, CATEGORY.BUILD, `${dir} 是 build-* 前缀，分类必须是构建工具`)
    }
    // 反向：分类 → 必须带对应前缀（否则命名和分类漂移）。
    if (category === CATEGORY.LANGUAGE) {
      assert.ok(dir.startsWith('dsh-ide-lang-'), `语言服务包 ${dir} 必须用 lang-* 前缀（ADR-0024 第 7 条）`)
    } else if (category === CATEGORY.RUNTIME) {
      assert.ok(dir.startsWith('dsh-ide-runtime-'), `运行时包 ${dir} 必须用 runtime-* 前缀（ADR-0024 第 7 条）`)
    } else if (category === CATEGORY.BUILD) {
      assert.ok(dir.startsWith('dsh-ide-build-'), `构建工具包 ${dir} 必须用 build-* 前缀（ADR-0024 第 5/7 条）`)
    } else if (category === CATEGORY.PLATFORM) {
      assert.doesNotMatch(
        dir,
        /^dsh-ide-(?:lang|runtime|build)-/u,
        `平台/通用包 ${dir} 不能套语言/运行时/构建前缀（前缀 = 分类）`,
      )
    }
    // 语言服务条目自身要有可执行的分类信息。
    if (category === CATEGORY.LANGUAGE) {
      assert.ok(
        Array.isArray(TAXONOMY[dir].languageIds) && TAXONOMY[dir].languageIds.length > 0,
        `${dir} 是语言服务包，分类表必须写它认领的 languageIds`,
      )
      assert.equal(typeof TAXONOMY[dir].registration, 'string', `${dir} 的分类表条目缺 registration（注册实现文件）`)
    }
  }

  const summary = Object.values(CATEGORY)
    .map((category) => `${category}=${String(dirsOfCategory(category).length)}`)
    .join(' / ')
  console.log(`      分类表：${summary}（共 ${String(dirs.length)} 包）`)
})

// ───────────────────── 2. lang-* = 文件语言包（v2 manifest + providers） ─────────────────────

test('★ lang-* 是文件语言包：dsh-pack manifest 声明 language/extensions/provider，源码走 v2 不再有 v1 注册面', () => {
  const languageDirs = dirsOfCategory(CATEGORY.LANGUAGE)
  assert.ok(languageDirs.length >= 1, '分类表里一个语言包都没有 —— 守卫会空转')
  const owner = new Map()
  for (const dir of languageDirs) {
    const entry = TAXONOMY[dir]
    const manifestPath = join(ROOT, 'packages', packagePathOf(dir), 'dsh-pack.json')
    assert.ok(existsSync(manifestPath), `${dir} 缺少 dsh-pack.json（v2 manifest）`)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    assert.equal(manifest.schemaVersion, 1, `${dir} manifest schemaVersion 不是 1`)
    const declaredLanguages = new Map((manifest.languages ?? []).map((language) => [language.id, language]))
    for (const languageId of entry.languageIds) {
      const language = declaredLanguages.get(languageId)
      assert.notEqual(language, undefined, `${dir}/dsh-pack.json 没有声明语言「${languageId}」`)
      assert.ok(Array.isArray(language.extensions) && language.extensions.length > 0, `${dir} 语言「${languageId}」没有扩展名`)
      assert.equal(owner.get(languageId), undefined, `语言 id「${languageId}」被多个包认领`)
      owner.set(languageId, dir)
    }
    assert.ok(Array.isArray(manifest.providers) && manifest.providers.length > 0, `${dir} manifest 没有 providers`)
    assert.ok(manifest.providers.some((provider) => provider.role === 'language-server'), `${dir} 没有 language-server provider`)

    const hostCode = hostCodeOf(dir)
    assert.doesNotMatch(hostCode, /ctx\.devtoolsLanguages\s*\.\s*register\s*\(/u, `${dir} 仍在调用已删除的 v1 devtoolsLanguages.register`)
    assert.doesNotMatch(hostCode, /\bLanguageServiceDefinition\b/u, `${dir} 仍引用 v1 LanguageServiceDefinition`)
    assert.doesNotMatch(hostCode, /\bLanguageRegistration\b/u, `${dir} 仍引用 v1 LanguageRegistration`)
    const indexCode = codeAt(dir, 'src/index.ts')
    assert.match(indexCode, /devtoolsLanguagePlatform/u, `${dir}/src/index.ts 没有接入 v2 devtoolsLanguagePlatform`)
  }
  assert.deepEqual([...owner.keys()].sort(), ['java', 'javascript', 'python', 'typescript', 'vue'])
})

// ───────────────────── 3. runtime-* = 运行时，无语言身份 ─────────────────────

test('★ runtime-* 是运行时：manifest 不声明语言身份，源码走 runs 领域注册面而非 v1 语言注册', () => {
  const runtimeDirs = dirsOfCategory(CATEGORY.RUNTIME)
  assert.ok(runtimeDirs.length >= 1, '分类表里一个运行时包都没有 —— 守卫会空转')
  for (const dir of runtimeDirs) {
    const manifestPath = join(ROOT, 'packages', packagePathOf(dir), 'dsh-pack.json')
    assert.ok(existsSync(manifestPath), `${dir} 缺少 dsh-pack.json`)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    assert.equal((manifest.languages ?? []).length, 0, `${dir} manifest 声明了语言身份 —— 运行时不是语言包`)
    const code = hostCodeOf(dir)
    assert.doesNotMatch(code, /ctx\.devtoolsLanguages\s*\.\s*register\s*\(/u, `${dir} 仍向 v1 语言注册表登记`)
    assert.doesNotMatch(code, /\bLanguageServiceDefinition\b|\bLanguageRegistration\b/u, `${dir} 仍引用 v1 语言契约`)
    assert.match(code, /ctx\.devtoolsRunDomain\s*\.\s*register\s*\(/u, `${dir} 没有向 runs 领域注册面登记运行模板/via`)
    assert.match(code, /ctx\.devtoolsRunAnchors\s*\.\s*register\s*\(/u, `${dir} 没有登记运行锚点`)
    assert.match(hostCodeOf(dir), /registerRuntimeNodeV2/u, `${dir} 没有 v2 provider 注册入口`)
  }
})

// ───────────────────── 4. build-* = 构建工具（v2 BuildProvider） ─────────────────────

test('★ build-* 是构建工具：manifest 无语言身份，走 v2 BuildProvider + runs 领域注册', () => {
  const buildDirs = dirsOfCategory(CATEGORY.BUILD)
  assert.ok(buildDirs.length >= 1, '分类表里一个构建工具包都没有 —— 守卫会空转')
  for (const dir of buildDirs) {
    const manifestPath = join(ROOT, 'packages', packagePathOf(dir), 'dsh-pack.json')
    assert.ok(existsSync(manifestPath), `${dir} 缺少 dsh-pack.json`)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    assert.equal((manifest.languages ?? []).length, 0, `${dir} manifest 声明了语言身份 —— 构建工具不是语言包`)
    assert.ok((manifest.providers ?? []).some((provider) => provider.role === 'build'), `${dir} manifest 没有 build provider`)
    const code = hostCodeOf(dir)
    assert.doesNotMatch(code, /ctx\.devtoolsLanguages\s*\.\s*register\s*\(/u, `${dir} 仍向 v1 语言注册表登记`)
    assert.doesNotMatch(code, /\bLanguageServiceDefinition\b|\bLanguageRegistration\b/u, `${dir} 仍引用 v1 语言契约`)
    assert.match(code, /ctx\.devtoolsRunDomain\s*\.\s*register\s*\(/u, `${dir} 没有向 runs 领域注册面登记运行模板/via`)
    const indexCode = codeAt(dir, 'src/index.ts')
    assert.match(indexCode, /devtoolsLanguagePlatform/u, `${dir}/src/index.ts 没有接入 v2 devtoolsLanguagePlatform`)
  }
})

// ───────────────────── 5. 卡片分类口径 ─────────────────────

test('★ 卡片分类口径：runtime/build 标题不得称「语言」；语言服务包统一以「语言支持」结尾', () => {
  const nonLanguage = [
    ...dirsOfCategory(CATEGORY.RUNTIME),
    ...dirsOfCategory(CATEGORY.BUILD),
  ]
  assert.ok(nonLanguage.length >= 3, '非语言包太少 —— 卡片口径守卫会空转')

  /** 「语言支持 / 语言插件 / language support……」的跨语言词根（只看标题）。 */
  const TITLE_CLAIMS_LANGUAGE = /语言|語言|language|langage|lenguaje|linguagem|sprache|sprach|言語|язык/iu
  /** 0.7 已清理的过时说法（「v1 不含 LSP」是 lang-node 旧卡片文案）。 */
  const STALE_CARD_WORDING = /v1\s*不含\s*LSP|no\s+LSP\s+in\s+v1|v1\s+does\s+not\s+include\s+LSP/iu

  for (const dir of nonLanguage) {
    const category = TAXONOMY[dir].category
    for (const language of LOCALES) {
      const meta = readMeta(dir, language)
      assert.doesNotMatch(
        meta.title,
        TITLE_CLAIMS_LANGUAGE,
        `${dir}/locale/${language}.json 的卡片标题「${meta.title}」在自称语言 —— 运行时/构建工具/薄壳不得出现「语言支持/语言插件」口径（ADR-0024 第 9 条）`,
      )
      assert.doesNotMatch(
        `${meta.title}\n${meta.description}`,
        STALE_CARD_WORDING,
        `${dir}/locale/${language}.json 的卡片文案又出现已清理的过时说法「v1 不含 LSP」`,
      )
    }
    // 正向：zh/en 标题写清自己的类别（否则「不称语言」可以靠把标题写空来满足）。
    const zh = readMeta(dir, 'zh')
    const en = readMeta(dir, 'en')
    if (category === CATEGORY.RUNTIME) {
      assert.match(zh.title, /运行时/u, `${dir} 的 zh 卡片标题应写清「运行时」`)
      assert.match(en.title, /runtime/iu, `${dir} 的 en 卡片标题应写清「runtime」`)
    }
    if (category === CATEGORY.BUILD) {
      assert.match(zh.title, /构建/u, `${dir} 的 zh 卡片标题应写清「构建」`)
      assert.match(en.title, /build/iu, `${dir} 的 en 卡片标题应写清「build」`)
    }
  }

  // 语言服务的卡片可以称「语言」，但文件语言不能叫成编程语言（ADR-0024 第 1/3 条）。
  for (const dir of dirsOfCategory(CATEGORY.LANGUAGE)) {
    for (const language of LOCALES) {
      const meta = readMeta(dir, language)
      assert.doesNotMatch(
        `${meta.title}\n${meta.description}`,
        /编程语言|programming language|Programmiersprache|langage de programmation|lenguaje de programación|linguagem de programaç|プログラミング言語/iu,
        `${dir}/locale/${language}.json 把文件语言/语言服务叫成「编程语言」（Vue 这类文件语言不是编程语言）`,
      )
    }
    const zh = readMeta(dir, 'zh')
    const en = readMeta(dir, 'en')
    assert.match(zh.title, /语言支持$/u, `${dir} 的 zh 卡片标题统一以「语言支持」结尾`)
    assert.match(en.title, /language support$/iu, `${dir} 的 en 卡片标题统一以「language support」结尾`)
    assert.ok(
      !zh.description.startsWith(zh.title),
      `${dir} 的 zh 描述不要重复标题，直接说明能力`,
    )
  }
  // lang-vue 的卡片文案精确写清「SFC 语言支持」。
  const vueZh = readMeta('dsh-ide-lang-vue', 'zh')
  const vueEn = readMeta('dsh-ide-lang-vue', 'en')
  assert.match(vueZh.title, /语言支持$/u, 'lang-vue 的 zh 卡片标题应统一以「语言支持」结尾')
  assert.match(vueZh.title, /SFC/u, 'lang-vue 的 zh 卡片标题应点名 SFC（文件语言口径）')
  assert.match(vueEn.title, /language support$/iu, 'lang-vue 的 en 卡片标题应统一以「language support」结尾')
  assert.match(vueEn.title, /SFC/u, 'lang-vue 的 en 卡片标题应点名 SFC（文件语言口径）')
})

// ───────────────────── 7. 呈现（README）与 patch 一致 ─────────────────────

test('呈现一致性：根 README 按分类列出全部 20 包；聚合 README 组件行数与 patch 一致', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
  assert.match(readme, /包（20 个/u, '根 README 的包数不是 20（20 个 IDE 锁步包；dsh-remote 不在本仓库）')
  assert.match(readme, /0024-language-taxonomy-and-package-categories/u, '根 README 没有链 ADR-0024（分类的唯一来源）')

  /**
   * 按 README 的二级/三级标题切出一段。
   * @param start - 起始标题（含）。
   * @param end - 结束标题（不含）。
   * @returns 段落文本。
   */
  const section = (start, end) => {
    const from = readme.indexOf(start)
    const to = readme.indexOf(end)
    assert.ok(from >= 0 && to > from, `根 README 找不到分类段落「${start}」→「${end}」`)
    return readme.slice(from, to)
  }
  const languageSection = section('### 语言服务（文件语言，`lang-*`）', '### 运行时与工具链')
  const runtimeSection = section('### 运行时与工具链', '### 构建工具')
  const buildSection = section('### 构建工具', '### 平台与通用组件')
  const platformSection = readme.slice(readme.indexOf('### 平台与通用组件'))

  for (const dir of dirsOfCategory(CATEGORY.LANGUAGE)) {
    assert.ok(languageSection.includes(NAME_BY_DIR.get(dir)), `根 README 的语言服务表缺 ${dir}`)
    for (const languageId of TAXONOMY[dir].languageIds) {
      assert.ok(
        languageSection.includes(`\`${languageId}\``),
        `根 README 的语言服务表没写 ${dir} 的语言 id「${languageId}」`,
      )
    }
  }
  for (const dir of dirsOfCategory(CATEGORY.RUNTIME)) {
    assert.ok(runtimeSection.includes(NAME_BY_DIR.get(dir)), `根 README 的运行时表缺 ${dir}`)
  }
  for (const dir of dirsOfCategory(CATEGORY.BUILD)) {
    assert.ok(buildSection.includes(NAME_BY_DIR.get(dir)), `根 README 的构建工具表缺 ${dir}`)
  }
  for (const dir of dirsOfCategory(CATEGORY.PLATFORM)) {
    assert.ok(platformSection.includes(NAME_BY_DIR.get(dir)), `根 README 的平台/通用表缺 ${dir}`)
  }
  // 运行时/构建工具段不得再用「语言支持 / 语言插件」口径。
  for (const [name, text] of [
    ['运行时与工具链', runtimeSection],
    ['构建工具', buildSection],
  ]) {
    assert.doesNotMatch(text, /语言支持|语言插件/u, `根 README 的「${name}」段还在把运行时/构建工具称「语言支持/语言插件」`)
  }

  // 基础组合包 README 的「组件行数」必须等于基础清单 patch 的实际行数（拆卡后 7）。
  const patch = readFileSync(join(ROOT, 'packages/base/dsh-ide/cordis.patch.yml'), 'utf8')
  // 0.7 已清理的过时说法不得回潮（卡片 meta 见上一条测试；这里是清单 patch 的行注释）。
  assert.doesNotMatch(
    patch,
    /v1\s*不含\s*LSP/iu,
    'cordis.patch.yml 的组件行注释又出现已清理的过时说法「v1 不含 LSP」（lang-python 0.7 起已有 pyright 语言服务）',
  )
  const rowCount = [...patch.matchAll(/^\s+-\s+id:\s*(\S+)\s*$/gmu)].length
  assert.equal(rowCount, 10, `基础 cordis.patch.yml 的组件行数应为 10，实际 ${String(rowCount)}`)
  const aggregatorZh = readFileSync(join(ROOT, 'packages/base/dsh-ide/README.md'), 'utf8')
  const aggregatorEn = readFileSync(join(ROOT, 'packages/base/dsh-ide/README.en.md'), 'utf8')
  assert.match(aggregatorZh, /十个基础组件行/u, '基础包 README.md 的组件行数与 cordis.patch.yml（10 行）不一致')
  assert.match(aggregatorEn, /ten base component rows/iu, '基础包 README.en.md 的组件行数与 cordis.patch.yml（10 行）不一致')
  // 聚合包 README 的分类口径：语言服务 / 运行时 / 构建工具 三层都在，且不把运行时/构建工具叫语言插件。
  for (const word of ['语言服务', '运行时', '构建工具']) {
    assert.ok(aggregatorZh.includes(word), `聚合包 README.md 缺分类词「${word}」`)
  }
  for (const word of ['language services', 'runtime', 'build tools']) {
    assert.ok(aggregatorEn.toLowerCase().includes(word.toLowerCase()), `聚合包 README.en.md 缺分类词「${word}」`)
  }
  assert.doesNotMatch(aggregatorZh, /语言插件/u, '聚合包 README.md 又把运行时/构建工具叫「语言插件」')
  assert.doesNotMatch(aggregatorEn, /language plugin/iu, '聚合包 README.en.md 又把运行时/构建工具叫「language plugin」')
})
