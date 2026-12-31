// 「IDE 配置」接入后的仓库级**文本约定**守卫。
//
// 为什么这些是文本约定、不是行为测试：
//
//   · 侧栏条目与 `main` 面板由平台按**字符串**接线 —— `sidebar.panellist` 的 `id` 必须
//     等于 `main` 的 `key`。两处分别在同一个包的 client 源码里，平台不按 id 去重：多注册
//     一条就是左栏/主面板多一个同名入口，不报错、只在真机上看得见。单测抓不到，所以钉
//     源码（和 `test/devtools-settings.test.mjs` 钉 `settings.section` 同一套理由）。
//   · 跨包的槽名都是字符串契约：页面在 `main` 的 `children` 里声明子槽，贡献方用同一
//     个字面量 `slots.inject`。写错一个字母不会报错，只会让账号条 / 节静默消失。
//     所以这里同时钉住「声明方声明了什么」与「贡献方注册了什么」。
//   · 节 id 与面板 id 必须**同名**（页面按节 id 取面板）：两个包各写一半，差一个字母
//     就是点开一节下面一片空白。静态注册可以从源码扫出来；workbench 按 catalog
//     **动态**生成节与面板（id 运行时才知道），文本扫描看不到具体 id —— 这里钉住
//     「面板 id 来自节 id」的生成规则，具体六节的生成结果由仓库根
//     `test/java-domain-page.test.mjs` 的跨包 SSR 集成测试行为断言。
//   · `settings.section` 的 id 两两不同是既有不变量（在 `test/devtools-settings.test.mjs`
//     里），这里**不复制**那条扫描，只在它旁边补上参与者的显式名单。
//
// ⚠️ 先剥注释再扫：这些文件的注释本身就在讲反例（"曾经还有一条""不能重复"），不剥会被
//    自己的文档绊倒。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { PACKAGES, packagePathOf, ROOT } from './packages.mjs'

/** 侧栏图标槽（左侧栏的常驻面板列表）。 */
const SIDEBAR_SLOT = 'sidebar.panellist'

/** 主内容区槽（侧栏条目的 id = 这里的 key）。 */
const MAIN_SLOT = 'main'

/** 本票接入的面板 id / main key。 */
const PANEL_ID = 'ide-config'

/** 页面声明的子槽（字符串契约，贡献方按同一字面量注册）。 */
const PANEL_SLOT = 'ide.config.panel'
const HOME_SECTION_SLOT = 'ide.config.home.section'

/**
 * 「IDE 配置」里的**静态**节面板（面板 id = 节 id）：各贡献包在
 * `src/client/index.tsx` 里直接注册，源码扫描看得见。
 *
 * 顺序 = 用户心智里的域：编辑器（files / keymap）→ Git（git / git.path / git.config）→
 * 运行域的通用运行配置（runs.general）。旧的 runs.jdtls 已从菜单移除（Java 语言服务
 * 统一由 workbench 的 language-service.* 节提供，不出现第二个同名入口）。
 * 环境 / 语言服务不再是整页节：workbench
 * 按 catalog 的每个 kind / 每个语言服务动态生成 `toolchain.*` / `language-service.*`。
 */
const STATIC_SECTION_IDS = ['files', 'keymap', 'git', 'git.path', 'git.config', 'runs.general', 'home']

/**
 * 按 catalog **动态**生成节 / 面板的包（workbench 的 `workbenchIdeConfigPlanOf`）。
 *
 * 这类注册的面板 id 是运行时变量（`id`），文本扫描看不到具体值；{@link DYNAMIC_PLAN_OWNERS}
 * 在后面的用例里钉住「面板 id 就是节 id」的生成规则，行为由根集成测试覆盖。
 */
const DYNAMIC_PANEL_OWNERS = ['dsh-ide-workbench']

/** 旧组 id：同一轮迁移必须退场 —— 节 / 面板都不许再注册。 */
const LEGACY_GROUP_IDS = ['environment', 'language-services', 'runs']

/**
 * 剥掉块注释与整行注释。
 *
 * @param source - 源码。
 * @returns 只剩代码的文本。
 */
function codeOf(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

/**
 * 读一个包的客户端装配点源码（没有 `src/client/index.tsx` 的包跳过）。
 *
 * @param dir - 仓库内目录名。
 * @returns 去注释后的源码，或 undefined。
 */
function clientSource(dir) {
  const url = new URL(`packages/${packagePathOf(dir)}/src/client/index.tsx`, ROOT)
  if (!existsSync(url)) return undefined
  return codeOf(readFileSync(url, 'utf8'))
}

/**
 * 取出某个槽的所有注册里，紧跟 `name: '<slot>'` 的那一个字段值。
 *
 * 只扫注册对象开头 400 个字符——够覆盖仓库里固定的字段顺序（name → id/key → order），
 * 又不会把下一个注册的字段混进来。常量形式（`id: PANEL_ID`）原样返回常量名。
 *
 * @param source - 去注释后的源码。
 * @param slot - 槽名。
 * @param field - 字段名（`id` / `key`）。
 * @returns 每个注册的字段值（去掉引号）。
 */
function fieldValues(source, slot, field) {
  const values = []
  const pattern = new RegExp(`name:\\s*'${slot.replace('.', '\\.')}'`, 'g')
  for (const match of source.matchAll(pattern)) {
    const window = source.slice(match.index, match.index + 400)
    const value = new RegExp(`${field}:\\s*(?:'([^']+)'|([A-Z_]+))`).exec(window)
    assert.notEqual(value, null, `${slot} 的注册里找不到 ${field}`)
    values.push(value[1] ?? value[2])
  }
  return values
}

/**
 * 把注册值解析成真正的面板 id：字面量原样返回；`PANEL_ID` 读同文件里的常量声明。
 *
 * @param source - 去注释后的源码。
 * @param value - {@link fieldValues} 取到的值。
 * @returns 面板 id。
 */
function resolvePanelId(source, value) {
  if (value !== 'PANEL_ID') return value
  const declaration = /export const PANEL_ID = '([^']+)'/.exec(source)
  assert.notEqual(declaration, null, '用了 PANEL_ID 却没有 `export const PANEL_ID = …`')
  return declaration[1]
}

/**
 * 读一个包在 IDE 配置接线里用到的字符串常量。
 *
 * 这几处够了：入口声明槽名常量（`IDE_CONFIG_PANEL_SLOT`），`ide-config.ts(x)` /
 * `ide-group.ts` 声明节 id。面板注册的 `name` / `id` 都是这些常量，不是字面量。
 *
 * @param dir - 仓库内目录名。
 * @returns 常量名 → 字符串值。
 */
function constantsOf(dir) {
  const constants = new Map()
  for (const file of ['index.tsx', 'ide-config.ts', 'ide-config.tsx', 'ide-group.ts', 'slots.ts']) {
    const url = new URL(`packages/${packagePathOf(dir)}/src/client/${file}`, ROOT)
    if (!existsSync(url)) continue
    const source = codeOf(readFileSync(url, 'utf8'))
    for (const match of source.matchAll(/(?:export )?const ([A-Z][A-Z0-9_]*) = '([^']+)'/g)) {
      constants.set(match[1], match[2])
    }
  }
  return constants
}

/**
 * 一个包在 `ctx.ideConfig` 里声明的节 id。
 *
 * 命名约定：`*_IDE_CONFIG_*_GROUP_ID`（files / keymap / git 的历史名）与
 * `*_IDE_CONFIG_*_SECTION_ID`（runs 拆节后的新名）；`RELAY_GROUP_ID`（中继节，
 * 没有面板）单列。节 id 就是面板 id。
 *
 * @param dir - 仓库内目录名。
 * @returns 常量名 → 节 id。
 */
function sectionIdsOf(dir) {
  return new Map(
    [...constantsOf(dir)].filter(
      ([name]) =>
        (name.includes('IDE_CONFIG') && (name.endsWith('_GROUP_ID') || name.endsWith('_SECTION_ID'))) ||
        name === 'RELAY_GROUP_ID',
    ),
  )
}

/**
 * 扫描全仓库客户端入口，抽出所有 `ide.config.panel` 注册的面板 id。
 *
 * 面板注册写的是常量（`name: IDE_CONFIG_PANEL_SLOT`、`id: FILES_IDE_CONFIG_GROUP_ID`），
 * 所以先把两边的常量都解析回字符串——只认字面量的话静态面板一个都扫不到。
 *
 * `id` 是运行时变量（workbench 的 `attachPanels((id, component) => …)`）时记为
 * `{ dynamic: true }`：具体值由 catalog 决定，文本里没有，交给生成规则断言。
 *
 * @returns `{ dir, expression, id?, dynamic }` 列表（按包目录名 + 源码顺序）。
 */
function panelRegistrations() {
  const registrations = []
  for (const pkg of PACKAGES) {
    const source = clientSource(pkg.dir)
    if (source === undefined) continue
    const constants = constantsOf(pkg.dir)
    for (const match of source.matchAll(/\bname:\s*(?:'([^']+)'|([A-Z][A-Z0-9_]*))/g)) {
      const slot = match[1] ?? constants.get(match[2])
      if (slot !== PANEL_SLOT) continue
      const declaration = source.slice(match.index, match.index + 400)
      const id = /id:\s*(?:'([^']+)'|([A-Za-z_$][\w$]*))/.exec(declaration)
      if (id === null) {
        // 简写属性 `{ name: IDE_CONFIG_PANEL_SLOT, id }`：id 是运行时变量（动态生成）。
        assert.match(declaration, /(?:,\s*|\{\s*)id\s*(?=[,}])/, `${pkg.dir} 的 ${PANEL_SLOT} 注册里找不到 id`)
        registrations.push({ dir: pkg.dir, expression: 'id', dynamic: true })
        continue
      }
      if (id[1] !== undefined) {
        registrations.push({ dir: pkg.dir, id: id[1], expression: id[1], dynamic: false })
        continue
      }
      const expression = id[2]
      const resolved = constants.get(expression)
      if (resolved !== undefined) {
        registrations.push({ dir: pkg.dir, id: resolved, expression, dynamic: false })
        continue
      }
      registrations.push({ dir: pkg.dir, expression, dynamic: true })
    }
  }
  return registrations
}

test('★ sidebar.panellist 的 ide-config 只注册一次', () => {
  /** @type {Map<string, string[]>} */
  const owners = new Map()
  for (const pkg of PACKAGES) {
    const source = clientSource(pkg.dir)
    if (source === undefined) continue
    for (const value of fieldValues(source, SIDEBAR_SLOT, 'id')) {
      const id = resolvePanelId(source, value)
      owners.set(id, [...(owners.get(id) ?? []), pkg.dir])
    }
  }
  assert.deepEqual(
    owners.get(PANEL_ID),
    ['dsh-ide-config'],
    `侧栏的「${PANEL_ID}」必须只由 dsh-ide-config 注册一次（左侧栏不按 id 去重，多一条就是两行同名入口）`,
  )
})

test('★ main 的 ide-config key 只注册一次，且与侧栏 id 是同一个值', () => {
  /** @type {Map<string, string[]>} */
  const owners = new Map()
  for (const pkg of PACKAGES) {
    const source = clientSource(pkg.dir)
    if (source === undefined) continue
    for (const value of fieldValues(source, MAIN_SLOT, 'key')) {
      const key = resolvePanelId(source, value)
      owners.set(key, [...(owners.get(key) ?? []), pkg.dir])
    }
  }
  assert.deepEqual(
    owners.get(PANEL_ID),
    ['dsh-ide-config'],
    `main 的「${PANEL_ID}」key 必须只注册一次（平台按"侧栏 id = main key"接线）`,
  )
  // 入口与面板是同一个常量：两个值分叉时用户点了会看到空白主面板，而且不报错。
  const source = clientSource('dsh-ide-config')
  assert.match(source, /export const PANEL_ID = 'ide-config'/, '面板 id 必须导出一个常量给两处共用')
  assert.ok(
    (source.match(/PANEL_ID/g) ?? []).length >= 2,
    '侧栏与 main 的注册都要用 PANEL_ID，不能另写一个字面量',
  )
})

test('★ main 声明 panel 子槽；首页面板声明 home.section 子槽（登录不再挂页头）', () => {
  const source = clientSource('dsh-ide-config')
  assert.notEqual(source, undefined, 'dsh-ide-config 应该有 src/client/index.tsx')

  // `main` 只声明节面板槽；页头的登录位已撤掉（登录是「首页」那一节的内容）。
  assert.match(
    source,
    /\[PANEL_SLOT\]:\s*\{\s*kind:\s*'list',\s*scope:\s*'root'\s*\}/,
    'main 的 children 没有声明 ide.config.panel',
  )
  assert.doesNotMatch(source, /ide\.config\.header/, '页面还在声明页头登录位')

  // 首页面板自己声明分段槽：只有它渲染首页，所以子槽挂在它的注册上。
  assert.match(
    source,
    /children:\s*\{\s*\[HOME_SECTION_SLOT\]:\s*\{\s*kind:\s*'list',\s*scope:\s*'root'\s*\}\s*\}/,
    '首页面板的 children 没有声明 ide.config.home.section',
  )

  // 槽名本身必须只在一个地方定义（页面按它做类型，贡献方按同一字面量注册）。
  const slots = readFileSync(new URL('packages/base/dsh-ide-config/src/client/slots.ts', ROOT), 'utf8')
  for (const [name, slot] of [
    ['PANEL_SLOT', PANEL_SLOT],
    ['HOME_SECTION_SLOT', HOME_SECTION_SLOT],
  ]) {
    assert.match(
      slots,
      new RegExp(`export const ${name} = '${slot.replaceAll('.', '\\.')}'`),
      `${name} 的字面量不对`,
    )
    assert.match(
      slots,
      new RegExp(`'${slot.replaceAll('.', '\\.')}':\\s*\\{\\s*kind:\\s*'list';?\\s*scope:\\s*'root'`),
      `SlotMap 里没有 ${slot}`,
    )
  }
})

test('★ 节面板：静态面板集合正好是 files / keymap / git / git.path / git.config / runs.general / home，id = 节 id', () => {
  const registrations = panelRegistrations()
  const staticOnes = registrations.filter((registration) => !registration.dynamic)
  const dynamicOnes = registrations.filter((registration) => registration.dynamic)

  // 静态面板集合必须**正好**是这些：少一个 = 那一节只剩节名没有内容；多一个 = 又开了一条入口。
  /** @type {Map<string, string[]>} */
  const owners = new Map()
  for (const registration of staticOnes) {
    owners.set(registration.id, [...(owners.get(registration.id) ?? []), registration.dir])
  }
  assert.deepEqual([...owners.keys()].sort(), [...STATIC_SECTION_IDS].sort(), '静态节面板集合不对')
  for (const id of STATIC_SECTION_IDS) {
    assert.equal(owners.get(id).length, 1, `节面板「${id}」被重复注册（list 槽按 id 去重，后一块会被静默遮蔽）`)
  }
  // 面板 id 必须就是**同包声明的节 id**：差一个字母，页面按节 id 取面板就永远取不到。
  for (const registration of staticOnes) {
    const sections = sectionIdsOf(registration.dir)
    assert.ok(
      [...sections.values()].includes(registration.id),
      `${registration.dir} 的节面板 id「${registration.id}」不是本包声明的节 id（${[...sections.values()].join(' / ')}）`,
    )
  }
  // 动态面板只允许已知的 catalog 生成者（workbench）；别处再冒出一块"运行时才知道 id 的
  // 面板"都不许 —— 文本守卫看不到它的具体 id，就没法保证「面板 id = 节 id」。
  assert.ok(dynamicOnes.length > 0, '至少要扫到 workbench 的动态面板注册（否则这条断言是空转）')
  for (const registration of dynamicOnes) {
    assert.ok(
      DYNAMIC_PANEL_OWNERS.includes(registration.dir),
      `${registration.dir} 动态注册 ${PANEL_SLOT} 面板但没有登记在 DYNAMIC_PANEL_OWNERS 里`,
    )
    assert.equal(registration.expression, 'id', `${registration.dir} 的动态面板 id 应该直接来自节 id（id）`)
  }
})

test('★ workbench 动态节 / 面板：面板 id = 节 id（文本看不到具体 id，钉生成规则）', () => {
  // 动态注册的面板 id 在运行时才生成，文本扫描看不到；这里钉住三条生成规则，
  // 具体生成结果由仓库根 `test/java-domain-page.test.mjs` 的六节 SSR 行为断言兜底。
  const source = codeOf(
    readFileSync(new URL('packages/base/dsh-ide-workbench/src/client/ide-config.tsx', ROOT), 'utf8'),
  )
  // ① 面板 id 直接取节 id（同一个 group 对象），不存在两套 id。
  assert.match(source, /panels\.push\(\{\s*id:\s*group\.id,\s*component\s*\}\)/, 'workbench 的面板 id 不是节 id（group.id）')
  // ② 节 id 只来自工具链/提供者设置/高级节生成器（v1 语言服务节已删除）。
  assert.match(source, /toolchainIdeConfigSectionIdOf\(kind\.kind\)/, '工具链节 id 不是 toolchain.<kind>')
  assert.match(source, /PROVIDER_SETTINGS_IDE_CONFIG_SECTION_ID/, '缺少通用提供者设置节')
  assert.match(source, /domainAdvancedIdeConfigSectionIdOf\(domainId\)/, '高级节 id 不是 domain.<id>.advanced')
  assert.doesNotMatch(source, /languageServiceIdeConfigSectionIdOf/, 'v1 语言服务节生成函数必须删除')
  // ③ 面板注册把控制器给的 id 原样交给平台槽（id = 节 id 的传递点）。
  const index = codeOf(
    readFileSync(new URL('packages/base/dsh-ide-workbench/src/client/index.tsx', ROOT), 'utf8'),
  )
  assert.match(source, /export function createWorkbenchIdeConfigSections/, 'workbench 没有导出节控制器')
  assert.match(
    index,
    /attachPanels\(\(id, component\)\s*=>[\s\S]{0,120}?slots\.register\(\{\s*name:\s*IDE_CONFIG_PANEL_SLOT,\s*id\s*\}/,
    'workbench 没有把控制器生成的面板 id 原样注册进 ide.config.panel',
  )
  // ④ 旧整页组 / 旧面板映射已退场。
  assert.doesNotMatch(source, /WORKBENCH_IDE_CONFIG_PANELS/, '旧的面板映射导出必须删掉（新映射由 catalog 计划生成）')
  for (const legacy of LEGACY_GROUP_IDS) {
    assert.doesNotMatch(source, new RegExp(`id:\\s*'${legacy.replace('.', '\\.')}'`), `workbench 还在声明旧组「${legacy}」`)
  }
})

test('★ 节 id 在包间唯一，且旧 environment / language-services / runs 组 id 已全部退场', () => {
  /** @type {Map<string, string[]>} */
  const owners = new Map()
  for (const pkg of PACKAGES) {
    for (const [name, id] of sectionIdsOf(pkg.dir)) {
      owners.set(id, [...(owners.get(id) ?? []), `${pkg.dir} 的 ${name}`])
    }
  }
  assert.ok(owners.size > 0, '至少要扫到一个节 id（否则这条断言是空转）')
  for (const [id, declarations] of owners) {
    assert.equal(
      declarations.length,
      1,
      `节 id「${id}」被 ${declarations.join(' + ')} 同时声明 —— 登记簿按 id 去重/拒绝，后注册的那节会消失`,
    )
  }
  // 静态面板与首页节（外壳自己注册）必须都在表里，否则"唯一"会因集合变小而空转。
  for (const id of [...STATIC_SECTION_IDS, 'home']) {
    assert.ok(owners.has(id), `节 id「${id}」不见了 —— 对应的节被误删了？`)
  }
  // 旧组 id 不能再被任何包声明成节 id（同一轮迁移必须退场，不能新旧两个可改入口）。
  for (const legacy of LEGACY_GROUP_IDS) {
    assert.ok(!owners.has(legacy), `旧组 id「${legacy}」还被声明成节 id`)
  }
  // 也不能有「字面量 id」绕过常量声明（比如旧组在别的文件里被硬编码）。
  for (const pkg of PACKAGES) {
    for (const file of ['index.tsx', 'ide-config.ts', 'ide-config.tsx', 'ide-group.ts', 'slots.ts']) {
      const url = new URL(`packages/${pkg.path}/src/client/${file}`, ROOT)
      if (!existsSync(url)) continue
      const source = codeOf(readFileSync(url, 'utf8'))
      for (const legacy of LEGACY_GROUP_IDS) {
        assert.doesNotMatch(
          source,
          new RegExp(`\\bid:\\s*'${legacy.replace('.', '\\.')}'`),
          `${pkg.dir}/${file} 还在声明旧组「${legacy}」`,
        )
      }
    }
  }
})

test('★ 首页版本号与 package.json 一致（发布时忘了改就是红）', () => {
  const source = readFileSync(new URL('packages/base/dsh-ide-config/src/client/version.ts', ROOT), 'utf8')
  const declared = /export const IDE_TOOLKIT_VERSION = '([^']+)'/.exec(source)
  assert.notEqual(declared, null, 'version.ts 里没有 IDE_TOOLKIT_VERSION')
  const manifest = JSON.parse(readFileSync(new URL('packages/base/dsh-ide-config/package.json', ROOT), 'utf8'))
  assert.equal(declared[1], manifest.version, '首页显示的版本号与 package.json 不一致：改版本时两处一起改')
})

const CANONICAL_DOMAINS = new Map([
  ['java', { id: 'java', order: 10, label: 'domain.java', description: 'domain.java.description' }],
  ['typescript', { id: 'typescript', order: 20, label: 'domain.typescript', description: 'domain.typescript.description' }],
  ['python', { id: 'python', order: 30, label: 'domain.python', description: 'domain.python.description' }],
  ['vue', { id: 'vue', order: 40, label: 'domain.vue', description: 'domain.vue.description' }],
  ['editor', { id: 'editor', order: 50, label: 'domain.editor', description: 'domain.editor.description' }],
  ['run', { id: 'run', order: 60, label: 'domain.run', description: 'domain.run.description' }],
  ['git', { id: 'git', order: 70, label: 'domain.git', description: 'domain.git.description' }],
])

const CLIENT_DOMAIN_SOURCES = ['index.tsx', 'ide-config.ts', 'ide-config.tsx', 'ide-group.ts']
const CLIENT_DOMAIN_REF =
  /id:\s*'([a-z]+)',\s*order:\s*(\d+),\s*label:\s*'(domain\.[a-z]+)',\s*description:\s*'(domain\.[a-z]+\.description)'/g
const FIRST_PARTY_PACKAGE_PREFIX = /['"]dsh-devtools-(?:lang-|build-|runtime-)/

test('★ 客户端节声明的域（工具域 + runs 的 Java 域）与总表逐字一致', () => {
  /** 扫到的域引用：`{ owner, domain }`。 */
  const declarations = []
  for (const pkg of PACKAGES) {
    for (const file of CLIENT_DOMAIN_SOURCES) {
      const url = new URL(`packages/${pkg.path}/src/client/${file}`, ROOT)
      if (!existsSync(url)) continue
      const source = codeOf(readFileSync(url, 'utf8'))
      for (const match of source.matchAll(CLIENT_DOMAIN_REF)) {
        declarations.push({
          owner: `${pkg.dir}/${file}`,
          domain: { id: match[1], order: Number(match[2]), label: match[3], description: match[4] },
        })
      }
    }
  }
  assert.ok(declarations.length >= 4, `只扫到 ${String(declarations.length)} 份客户端域声明（expected: editor / git / java / run）`)

  /** 域 id → 声明方（同一域在客户端允许多处引用同一个常量，但不许各写一份字面量）。 */
  const owners = new Map()
  for (const { owner, domain } of declarations) {
    const canonical = CANONICAL_DOMAINS.get(domain.id)
    assert.notEqual(canonical, undefined, `${owner} 声明了未知域「${domain.id}」`)
    assert.deepEqual(domain, canonical, `${owner} 的域描述与规范不一致（同域必须逐字一致）`)
    owners.set(domain.id, [...(owners.get(domain.id) ?? []), owner])
  }
  assert.deepEqual([...owners.keys()].sort(), ['editor', 'git', 'java', 'run'], '客户端声明的域集合不对（多一个 = 新域没进总表；少一个 = 节丢了域）')
  for (const [id, list] of owners) {
    assert.equal(list.length, 1, `域「${id}」在客户端被 ${list.join(' + ')} 各写了一份字面量 —— 应共用同一个常量`)
  }
})

test('★ 外壳与 workbench 的 IDE 配置装配没有语言 / 包名特判（域只来自声明）', () => {
  /** 外壳的客户端源码（不含 locale：那里本来就有各语言的译文）。 */
  const files = readdirSync(new URL('packages/base/dsh-ide-config/src/client/', ROOT), { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
    .map((entry) => `packages/base/dsh-ide-config/src/client/${entry.name}`)
  // workbench 生成节 / 面板的两个装配文件：域、节、面板全都得从 catalog 数据来。
  files.push(
    'packages/base/dsh-ide-workbench/src/client/ide-config.tsx',
    'packages/base/dsh-ide-workbench/src/client/advanced-settings.tsx',
  )
  assert.ok(files.length >= 10, `扫描目标太少（${String(files.length)}），防呆失败`)

  for (const file of files) {
    const source = codeOf(readFileSync(new URL(file, ROOT), 'utf8'))
    for (const id of CANONICAL_DOMAINS.keys()) {
      assert.doesNotMatch(
        source,
        new RegExp(`['"]${id}['"]`),
        `${file} 写死了域 id「${id}」—— 外壳/workbench 不许认识具体语言或工具域，域只能来自声明`,
      )
    }
    assert.doesNotMatch(
      source,
      FIRST_PARTY_PACKAGE_PREFIX,
      `${file} 写死了语言 / 构建 / 运行时包名 —— 节应该由 catalog 数据驱动，不按包名猜`,
    )
  }
})


/**
 * 读一个字典源文件里某个键的所有字符串字面量（按出现顺序）。
 *
 * 根守卫不能 import 各包的 TS 字典（那会把插件实现绑进测试进程），所以只扫源文件
 * 的字面量：值可以跨行（生成字典里长句会折行）。
 *
 * @param {string} relativePath - 仓库内相对路径。
 * @param {string} key - locale 键。
 * @returns {string[]} 字面量（zh 在前、en 在后 —— 两段字典的文件顺序）。
 */
function localeLiteralsOf(relativePath, key) {
  const source = readFileSync(new URL(relativePath, ROOT), 'utf8')
  const escaped = key.replaceAll('.', '\\.')
  const pattern = new RegExp(`['"]${escaped}['"]\\s*:\\s*\\n?\\s*['"]([^'"]*)['"]`, 'g')
  return [...source.matchAll(pattern)].map((match) => match[1])
}

test('★ 同一域文案跨包逐字一致：domain.java.description 在 workbench / runs 的 8 套字典里相同', () => {
  // 页面显示的是 catalog 里排最前的节（JDK，workbench 生成）的字典；runs 也声明
  // 同一个域并拥有自己的字典。两份字面量漂移时，用户看到哪一句取决于安装集 ——
  // 这类漂移只有跨包对账能抓住（登记簿只校验 locale 键，不校验译文）。
  const pageIndex = localeLiteralsOf('packages/base/dsh-ide-workbench/src/client/locale/index.ts', 'domain.java.description')
  const runsDomain = localeLiteralsOf('packages/base/dsh-ide-runs/src/client/locale/domain.ts', 'domain.java.description')
  assert.equal(pageIndex.length, 2, 'workbench 的 zh / en 字典各缺一句 domain.java.description')
  assert.equal(runsDomain.length, 2, 'runs 的 zh / en 字典各缺一句 domain.java.description')
  assert.equal(pageIndex[0], runsDomain[0], 'domain.java.description 的中文字面量在两个包里不一致')
  assert.equal(pageIndex[1], runsDomain[1], 'domain.java.description 的英文字面量在两个包里不一致')

  // 生成字典（ja / es / fr / de / ru / pt）逐语言对账。
  for (const language of ['ja', 'es', 'fr', 'de', 'ru', 'pt']) {
    const fromPage = localeLiteralsOf(
      `packages/base/dsh-ide-workbench/src/client/locale/${language}.ts`,
      'domain.java.description',
    )
    const fromRuns = localeLiteralsOf(
      `packages/base/dsh-ide-runs/src/client/locale/${language}.ts`,
      'domain.java.description',
    )
    assert.equal(fromPage.length, 1, `workbench 的 ${language} 字典缺 domain.java.description`)
    assert.equal(fromRuns.length, 1, `runs 的 ${language} 字典缺 domain.java.description`)
    assert.equal(fromPage[0], fromRuns[0], `domain.java.description 的 ${language} 字面量在两个包里不一致`)
  }
})
