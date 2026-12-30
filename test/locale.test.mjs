// 插件元数据（卡片标题 / 组件行标题 / 图标）的资源回归。
//
// 插件页上的每一条文字都不是写在代码里的 —— `dsh-app-boot` 的 `readPluginMeta`
// 是这么取的：
//
//   1. 解析 `${specifier}/locale/en.json`（**en 是锚点**，没有它整块返回 undefined）；
//   2. 扫**锚点所在目录**下所有 `*.json`，对每个 `<lang>.json` 再走一次
//      Node 解析器拿 `${specifier}/locale/<lang>.json`；
//   3. 要求 `dirname(file)` 和 en.json 同目录、文件名是合法语言 id、没有重复语言；
//   4. 每个文件必须是 `{ "meta": { "title": ..., "description": ... } }`；
//   5. 图标走 `${specifier}/package.json` 的 `icon` 字段（相对路径，≤256KB）。
//
// 任何一步不满足都**不会报错**，只会静默退化成「显示包名 / 没有图标」——
// 所以必须有断言。第 2 步是关键：`<lang>.json` 必须能被 Node 解析器解析到，
// 也就是 package.json 的 exports 必须放行 `./locale/*.json`。
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { PACKAGES as ALL_PACKAGES, packagePathOf } from './packages.mjs'

const root = new URL('../', import.meta.url)
/** 平台自己的语言 id 规则（`dsh-app-boot` 的 `LANGUAGE_ID`）。 */
const LANGUAGE_ID = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u
/** 平台自己的图标上限。 */
const MAX_ICON_BYTES = 256 * 1024
const ICON_MEDIA_TYPES = new Set(['.svg', '.png', '.jpg', '.jpeg', '.webp'])

/**
 * 需要元数据的包 = **有 `locale/` 目录**的包。
 *
 * ⚠️ 自动发现，不写死：写死过一次，新增 `dsh-ide-files` 时它的
 * `locale/en.json`（en 是锚点）没被检查 —— 缺了它插件卡片会静默退化成显示包名。
 */
const PACKAGES = ALL_PACKAGES
  .filter((pkg) => existsSync(new URL(`packages/${pkg.path}/locale/en.json`, root)))
  .map((pkg) => pkg.path)
  .sort()

/**
 * 宿主内置的 8 种语言（顺序 = 设置页语言列表）。
 *
 * ⚠️ DSH 0.2.2 起这 8 种语言由**宿主**提供，插件不需要注册语言定义；但每个包的
 * `locale/` 仍要有全部 8 份 meta —— `readPluginMeta` 是按语言取卡片标题/描述的，
 * 缺一份那种语言就静默退回英文。
 */
const LOCALES = ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt']

/** zh / en 之外、由插件自己补字典的六种语言（顺序与注册顺序一致）。 */
const EXTRA_LOCALES = ['ja', 'es', 'fr', 'de', 'ru', 'pt']

/**
 * 有**客户端字典**的包 = `src/client/locale/` 目录存在。
 *
 * 其余包的 `locale/` 只放插件卡片 meta（`dsh-ide` / `dsh-ide-picker` /
 * `dsh-ide-ports` 没有客户端 UI）。
 */
const DICT_PACKAGES = ALL_PACKAGES
  .filter((pkg) => existsSync(new URL(`packages/${pkg.path}/src/client/locale/`, root)))
  .map((pkg) => pkg.path)
  .sort()

/**
 * 读一个包的 package.json。
 * @param name - 包名。
 * @returns 解析后的 manifest。
 */
function manifestOf(name) {
  return JSON.parse(readFileSync(new URL(`packages/${packagePathOf(name)}/package.json`, root), 'utf8'))
}

test('每个包都能被 readPluginMeta 解析：en.json 是锚点，且 exports 放行了 locale', () => {
  for (const name of PACKAGES) {
    const pkg = manifestOf(name)
    const localeDir = new URL(`packages/${name}/locale/`, root)
    assert.ok(existsSync(new URL('en.json', localeDir)), `${name} 缺少 locale/en.json（en 是锚点，缺了整块元数据都没了）`)
    assert.equal(
      pkg.exports?.['./locale/*.json'],
      './locale/*.json',
      `${name} 的 exports 没有放行 ./locale/*.json —— Node 解析不到 zh.json，界面会退回英文/包名`,
    )
    assert.equal(pkg.exports?.['./package.json'], './package.json', `${name} 的 exports 没有放行 ./package.json`)
  }
})

test('locale 目录里的每个文件都是合法语言 id + 合法 meta，且 8 种语言一份不少', () => {
  for (const name of PACKAGES) {
    const localeDir = new URL(`packages/${name}/locale/`, root)
    const entries = readdirSync(localeDir, { withFileTypes: true }).filter((entry) => entry.name.endsWith('.json'))
    const seen = new Set()
    for (const entry of entries) {
      const language = entry.name.slice(0, -5)
      assert.match(language, LANGUAGE_ID, `${name}/locale/${entry.name} 的文件名不是合法语言 id（平台会直接抛错）`)
      const id = language.toLowerCase()
      assert.ok(!seen.has(id), `${name}/locale 里 ${id} 重复了`)
      seen.add(id)

      const parsed = JSON.parse(readFileSync(new URL(entry.name, localeDir), 'utf8'))
      assert.equal(typeof parsed.meta, 'object', `${name}/locale/${entry.name} 缺少 meta 对象（平台会抛错）`)
      assert.notEqual(parsed.meta, null)
      assert.equal(typeof parsed.meta.title, 'string', `${name}/locale/${entry.name} 缺少 meta.title`)
      assert.ok(parsed.meta.title.length > 0)
      assert.equal(typeof parsed.meta.description, 'string', `${name}/locale/${entry.name} 缺少 meta.description`)
      assert.ok(parsed.meta.description.length > 0)
    }
    // ★ 宿主内置的 8 种语言一份都不能少：`readPluginMeta` 按 `<lang>.json` 取标题/描述，
    //   缺一份那种语言就静默退回英文（不报错，只是卡片突然变英文）。
    for (const language of LOCALES) {
      assert.ok(seen.has(language), `${name} 缺 locale/${language}.json —— 该语言下插件卡片会退回英文`)
    }
    // 也不许多出计划外的文件（比如 ja-JP.json 这种拼错的 id，平台扫到了会把它当另一种语言）。
    assert.deepEqual([...seen].sort(), [...LOCALES].sort(), `${name}/locale 里的语言集合不是宿主内置的 8 种`)
  }
})

/**
 * 从字典源码里抠出**对象字面量的键**。
 *
 * 现有字典的键都是行首的 `'key': ...`（git/runs 的子文件、单文件包的 index.ts 都如此），
 * 生成的新语言文件是 JSON 风格的 `"key": ...`。这里按"行首、引号可有可无、后面紧跟
 * 冒号"认，并跳过注释行 —— 字典值都是单行字符串（换行已转义），不会把正文当成键。
 *
 * ⚠️ 先把 `declare module '…' { interface LocaleNamespaceMap { 'devtools-git':
 *    GitLocaleKey } }` 整块剥掉：里面的 `'devtools-git': GitLocaleKey` 是
 *    **命名空间 → 键位联合**的声明，不是字典条目。不剥的话它会被当成"zh 有、
 *    生成字典没有"的键，七个包会集体假红。
 *
 * @param source - 一个字典源码文件的文本。
 * @returns 按出现顺序的键（可能重复，调用方自己查重）。
 */
function keysOfDictionarySource(source) {
  const code = source.replace(/declare module\s+'[^']+'\s*\{[\s\S]*?\n\}/gu, '')
  const keys = []
  for (const line of code.split(/\r?\n/u)) {
    const trimmed = line.trimStart()
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue
    const match = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z_$][\w$]*))\s*:/u.exec(trimmed)
    if (match !== null) keys.push(match[1] ?? match[2] ?? match[3])
  }
  return keys
}

test('7 个客户端包的 6 种新语言字典键位与 zh 完全一致（缺键/多键都是红的）', () => {
  assert.ok(DICT_PACKAGES.length >= 7, `有客户端字典的包太少了：${DICT_PACKAGES.join(', ')}`)
  for (const name of DICT_PACKAGES) {
    /** 包的字典目录。 */
    const dir = new URL(`packages/${packagePathOf(name)}/src/client/locale/`, root)
    /** 中英字典所在文件（排除生成的新语言文件）。 */
    const reference = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => entry.name)
      .filter((file) => !EXTRA_LOCALES.includes(file.slice(0, -3)))

    /** zh 的键集 = 所有参考文件里对象字面量的键（git/runs 拆多文件，其它包在 index.ts）。 */
    const expected = new Set()
    for (const file of reference) {
      for (const key of keysOfDictionarySource(readFileSync(new URL(file, dir), 'utf8'))) expected.add(key)
    }
    // 只判「解析规则没失效」：小字典（例如只留语言服务状态文案的包）合法，
    // 但解析出来的键太少就说明这套正则已经不认现在的写法了（最少的是 runs 的
    // 语言服务文案片段，稳定在 5 条以上）。
    assert.ok(expected.size > 4, `${name} 只解析出 ${String(expected.size)} 条 zh 键，解析规则可能失效了`)
    const expectedSorted = [...expected].sort()

    for (const language of EXTRA_LOCALES) {
      const file = new URL(`${language}.ts`, dir)
      assert.ok(existsSync(file), `${name} 缺 src/client/locale/${language}.ts（宿主内置语言，插件要补字典）`)
      const source = readFileSync(file, 'utf8')
      assert.match(
        source,
        new RegExp(`export const ${language} = \\{`, 'u'),
        `${name}/${language}.ts 必须是 \`export const ${language} = {\` 的平铺对象（index.ts 按这个导出名导入）`,
      )
      const keys = keysOfDictionarySource(source)
      assert.ok(keys.length > 0, `${name}/${language}.ts 只解析出 ${String(keys.length)} 条键，解析规则可能失效了`)
      assert.equal(new Set(keys).size, keys.length, `${name}/${language}.ts 里有重复键（后一条会静默覆盖前一条）`)
      assert.deepEqual(
        [...new Set(keys)].sort(),
        expectedSorted,
        `${name}/${language}.ts 的键位与 zh 不一致（缺键 → 该条退回中文；多键 → 永远不会被用到）`,
      )
    }
  }
})

test('IDE 配置的域文案在 8 套字典里齐全：不露键名、非中文语言不夹中文', () => {
  /**
   * 包 → 该包自己拥有的域 id。
   *
   * 域标题 / 说明是声明里的 locale 键，由渲染方的字典解析：语言域由 workbench 的
   * 字典解析（catalog 生成的节都带 workbench 的 translate），工具域由各自的包解析。
   * 这些键在某种语言里缺一条，那个语言下的域头就会露出 `domain.java` 这种键名。
   */
  const DOMAINS_BY_PACKAGE = new Map([
    ['dsh-ide-workbench', ['java', 'typescript', 'python', 'vue']],
    ['dsh-ide-runs', ['java', 'run']],
    ['dsh-ide-files', ['editor']],
    ['dsh-ide-git', ['git']],
  ])
  /** 汉字（zh 之外的字典里出现，就是漏翻译 / 回落成了中文）。 */
  const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u

  /**
   * 从字典源码里抠「键 → 字符串值」。
   *
   * 键在行首（引号可有可无），值允许换行到下一行（runs 的 `domain.ts` 有一处
   * 长文案）；只取字符串字面量，`declare module` 里的键位联合声明不会被当成条目。
   *
   * @param source - 字典源码。
   * @returns 键 → 原始值文本。
   */
  function entriesOf(source) {
    const entries = new Map()
    const pattern =
      /(?:^|\n)[ \t]*(?:"([^"]+)"|'([^']+)'|([A-Za-z_$][\w$]*))\s*:\s*(?:\n[ \t]*)?(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/gu
    for (const match of source.matchAll(pattern)) entries.set(match[1] ?? match[2] ?? match[3], match[4] ?? match[5])
    return entries
  }

  for (const [name, domains] of DOMAINS_BY_PACKAGE) {
    const dir = new URL(`packages/${packagePathOf(name)}/src/client/locale/`, root)
    const files = readdirSync(dir).filter((file) => file.endsWith('.ts'))
    const reference = files.filter((file) => !EXTRA_LOCALES.includes(file.slice(0, -3)))
    /** zh / en 的键集（两份原文都在参考文件里；键集一致由类型层 `Record` 保证）。 */
    const zhKeys = new Set()
    for (const file of reference) {
      for (const key of keysOfDictionarySource(readFileSync(new URL(file, dir), 'utf8'))) zhKeys.add(key)
    }
    const expected = domains.flatMap((id) => [`domain.${id}`, `domain.${id}.description`])
    assert.ok(expected.length > 0, `${name} 没有列出任何域键（守卫空转）`)

    for (const key of expected) {
      assert.ok(zhKeys.has(key), `${name} 的 zh / en 字典缺少「${key}」—— 那种语言下域头会露出键名`)
      for (const language of EXTRA_LOCALES) {
        const value = entriesOf(readFileSync(new URL(`${language}.ts`, dir), 'utf8')).get(key)
        assert.notEqual(value, undefined, `${name}/${language}.ts 缺少「${key}」—— 该语言下域头会露出键名`)
        assert.ok(value.length > 0, `${name}/${language}.ts 的「${key}」是空串`)
        assert.notEqual(value, key, `${name}/${language}.ts 的「${key}」把键名当成了文案`)
        // 日文本来就用汉字，只有拉丁 / 西里尔等字典才能用「夹中文」判定。
        if (language !== 'ja') {
          assert.doesNotMatch(value, HAN, `${name}/${language}.ts 的「${key}」夹了中文：${value}`)
        }
      }
    }
  }
})

test('6 种新语言都接进了客户端入口：逐语言 register + 各自 ctx.effect + t() 仍兜底 zh', () => {
  for (const name of DICT_PACKAGES) {
    /** 包的 locale 装配点。 */
    const localeIndex = readFileSync(new URL(`packages/${name}/src/client/locale/index.ts`, root), 'utf8')
    /** 客户端入口（`.tsx` 是常态；纯逻辑客户端半也可以是 `.ts`，两种都认）。 */
    const entryFile = existsSync(new URL(`packages/${name}/src/client/index.tsx`, root))
      ? 'index.tsx'
      : 'index.ts'
    const entry = readFileSync(new URL(`packages/${name}/src/client/${entryFile}`, root), 'utf8')

    // ① index.ts 导入了 6 个新字典文件，并按 ja,es,fr,de,ru,pt 顺序登记 EXTRA_LOCALES。
    for (const language of EXTRA_LOCALES) {
      assert.match(localeIndex, new RegExp(`from '\\./${language}\\.js'`, 'u'), `${name} 的 locale/index.ts 没导入 ${language}.ts`)
    }
    const order = [...localeIndex.matchAll(/^\s*\['(ja|es|fr|de|ru|pt)', /gmu)].map((match) => match[1])
    assert.deepEqual(order, EXTRA_LOCALES, `${name} 的 EXTRA_LOCALES 顺序必须是 ja,es,fr,de,ru,pt`)

    // ② 入口用单语言形式 `register(ns, language, dict)` 注册，且每一种都在自己的 effect 里。
    assert.match(
      entry,
      /for \(const \[language, dictionary\] of EXTRA_LOCALES\)/u,
      `${name} 的 client/index.tsx 没有遍历 EXTRA_LOCALES 逐语言注册`,
    )
    assert.match(
      entry,
      /\.locale\.register\((?:LOCALE_NS|NS), language, dictionary\)/u,
      `${name} 的 client/index.tsx 必须用三参数（单语言）register 形式`,
    )
    const registers = entry.match(/\.locale\.register\(/gu) ?? []
    assert.equal(registers.length, 2, `${name} 的入口应当只有两处 register：zh/en 一次 + 新语言循环一次`)

    // ③ 兜底仍是 zh（locale 服务缺席时 t() 退中文，不能变成空白/键名）。
    assert.match(
      localeIndex,
      /if \(bound === undefined\) return (?:zh\[key\]|fill\(zh\[key\], params\))/u,
      `${name} 的 t() 兜底丢了 zh`,
    )
  }
})


test('清单包有图标（卡片左上角那个），且体积在上限内', () => {
  const pkg = manifestOf('dsh-ide')
  const icon = pkg.icon
  assert.equal(typeof icon, 'string', '清单包没有 icon 字段，卡片就只能用默认图标')
  // 官方写的是 `./icon.svg`，所以只拦「跑出包外」和绝对路径。
  assert.doesNotMatch(icon, /^\.\.\//, 'icon 不能跑出包外')
  assert.ok(!icon.startsWith('/'), 'icon 必须是包内相对路径')
  const file = new URL(`packages/base/dsh-ide/${icon}`, root)
  assert.ok(existsSync(file), `图标 ${icon} 不存在`)
  const ext = icon.slice(icon.lastIndexOf('.'))
  assert.ok(ICON_MEDIA_TYPES.has(ext), `图标后缀 ${ext} 平台不认`)
  const size = statSync(file).size
  assert.ok(size > 0 && size <= MAX_ICON_BYTES, `图标 ${String(size)} 字节，平台上限 ${String(MAX_ICON_BYTES)}`)
})

test('每个组件包都有自己的标题与描述（这是拆包换来的东西）', () => {
  const titles = new Map()
  for (const name of PACKAGES) {
    const zh = JSON.parse(readFileSync(new URL(`packages/${name}/locale/zh.json`, root), 'utf8'))
    assert.ok(zh.meta.title.length > 0)
    // 组件行的标题必须互不相同，否则插件页上两个组件看起来一样。
    const seen = titles.get(zh.meta.title)
    assert.equal(seen, undefined, `${name} 和 ${String(seen)} 的标题都是「${zh.meta.title}」`)
    titles.set(zh.meta.title, name)
  }
})

test('组件包的 package.json description 也不为空（英文兜底文案）', () => {
  for (const name of PACKAGES) {
    const pkg = manifestOf(name)
    assert.equal(typeof pkg.description, 'string', `${name} 没有 description`)
    assert.ok(pkg.description.length > 0)
  }
})
