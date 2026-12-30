// 清单层（bundle layer）的结构回归。
//
// 这一组钉的结构规则：
//
//   `dsh-client-modules` 是**按包**发现客户端 bundle 的 —— 它遍历活跃的 loader
//   行，把行名解析成包，一个包最多贡献**一个**客户端来源。所以：
//
//     · 同一个包被两条活跃行解析出来（两条不同 name / 不同 baseUrl 的行）→
//       启动时抛 `ClientPackageCompositionError`，整个 Web 起不来；
//     · 两条**同名**行会被 `sourceKey = baseUrl + '\0' + loaderName` 合并成一个
//       来源（不报错），但宿主模块会跑两遍 —— 实测表现是
//       `tool "git_status" is already registered`，而且插件页上出现两个组件。
//
// dsh-ide 现在是「基础组合包 + 7 个可选自插组合包」：
//   · `packages/base/dsh-ide` 插基础 IDE 组件，并由 remote.patch.yml 唯一插入从 npm 安装的 dsh-remote；
//   · 语言 / 运行时 / 构建 7 个包各自声明 `dsh.bundle.patch`，patch 里只插自己；
//   · 所有组合包加起来，每个包仍然恰好出现一行。
//
// 断言用的是**平台自己的规则**，不是我们编的：
//   · 行名必须是裸包名 —— 带 scope 可以，子路径不行（locale meta 拿不到）。
//   · 清单包自己**不**声明 `dsh.client` —— 基础组合包没有客户端半，写了就是死代码。
//
// ⚠️ 发布后**包名 ≠ 目录名**：行里写的是带 scope 的包名，读文件要用分组路径。
// 两者都从 `test/packages.mjs` 拿，不写死。
import { readFileSync, existsSync } from 'node:fs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { PACKAGES, ROOT, manifestOf, dirOf, barePackageName, packagePathOf } from './packages.mjs'

/** 基础组合包的目录名（不是包名）。 */
const MANIFEST_DIR = 'dsh-ide'

/** 7 个可选组合包（自插）。 */
const OPTIONAL_DIRS = [
  'dsh-ide-lang-java',
  'dsh-ide-lang-python',
  'dsh-ide-lang-typescript',
  'dsh-ide-lang-vue',
  'dsh-ide-runtime-node',
  'dsh-ide-build-maven',
  'dsh-ide-build-gradle',
]

/**
 * 极简的 patch 行解析：只认 `- id:` / `name:` / `disabled:` 三种字段。
 * @param source - patch 文件内容。
 * @returns `{id, name, disabled}` 列表（只含写了 name 的行）。
 */
function parseRows(source) {
  const rows = []
  let current
  for (const line of source.split('\n')) {
    const id = /^\s*-\s+id:\s*(\S+)\s*$/.exec(line)
    if (id !== null) {
      current = { id: id[1], name: undefined, disabled: false }
      rows.push(current)
      continue
    }
    if (current === undefined) continue
    const name = /^\s+name:\s*(\S+)\s*$/.exec(line)
    if (name !== null) {
      current.name = name[1].replace(/^['"]|['"]$/g, '')
      continue
    }
    if (/^\s+disabled:\s*true\s*$/.test(line)) current.disabled = true
  }
  return rows.filter((row) => row.name !== undefined)
}

/** 一个清单声明的 patch 文件列表，按应用顺序（字符串或数组两种形态）。 */
function patchFilesOf(pkgManifest) {
  const declared = pkgManifest.dsh?.bundle?.patch
  return typeof declared === 'string' ? [declared] : declared ?? []
}

/** 读一个包的 patch 文件原文。 */
function patchSourceOf(pkg, file) {
  return readFileSync(new URL(`packages/${pkg.path}/${file.replace(/^\.\//, '')}`, ROOT), 'utf8')
}

const manifest = manifestOf(MANIFEST_DIR)
const bundlePackages = PACKAGES.filter((pkg) => patchFilesOf(pkg.manifest).length > 0)
const bundleEntries = bundlePackages.map((pkg) => ({
  pkg,
  patches: patchFilesOf(pkg.manifest).map((file) => {
    const source = patchSourceOf(pkg, file)
    return { file, source, rows: parseRows(source) }
  }),
}))
const baseEntry = bundleEntries.find((entry) => entry.pkg.dir === MANIFEST_DIR)
assert.notEqual(baseEntry, undefined, '找不到基础组合包 dsh-ide')

const PATCH_FILES = patchFilesOf(manifest)
const basePatches = baseEntry.patches
const patchSource = (file) => basePatches.find((patch) => patch.file.replace(/^\.\//, '') === file)?.source ?? ''

/** 基础组合包组件层（`cordis.patch.yml`）的行。 */
const rows = parseRows(patchSource('cordis.patch.yml'))
const pickerSource = patchSource('picker.patch.yml')
const pickerRows = parseRows(pickerSource)
const browserSource = patchSource('browser.patch.yml')
const remoteSource = patchSource('remote.patch.yml')
const remoteRows = parseRows(remoteSource)

/** 所有组合包插入的全部行（基础 + 7 个可选 + 平台层）。 */
const allRows = bundleEntries.flatMap((entry) => entry.patches.flatMap((patch) => patch.rows))
const allIds = [...new Set(allRows.map((row) => row.id))]
const ourNames = new Set(PACKAGES.map((pkg) => pkg.manifest.name))
const componentRows = allRows.filter((row) => ourNames.has(row.name))

test('基础清单声明了 dsh.bundle.patch（组件层、picker、browser、remote），文件都在', () => {
  assert.deepEqual(PATCH_FILES, [
    './cordis.patch.yml',
    './picker.patch.yml',
    './browser.patch.yml',
    './remote.patch.yml',
  ])
  for (const file of PATCH_FILES) {
    assert.ok(existsSync(new URL(`packages/${packagePathOf(MANIFEST_DIR)}/${file.replace(/^\.\//, '')}`, ROOT)), `${file} 不在基础包里`)
  }
})

test('基础清单包自己不声明 dsh.client', () => {
  assert.equal(manifest.dsh?.client, undefined, '基础清单没有代码与客户端半，写了就是死代码')
  assert.equal(manifest.exports?.['./client'], undefined)
})

test('★ 7 个可选包都是独立组合包：patch 自插且只插自己，并带上 patch 文件', () => {
  const optional = bundlePackages.filter((pkg) => pkg.dir !== MANIFEST_DIR)
  assert.deepEqual(optional.map((pkg) => pkg.dir).sort(), [...OPTIONAL_DIRS].sort())
  for (const pkg of optional) {
    const entry = bundleEntries.find((item) => item.pkg === pkg)
    assert.equal(entry.patches.length, 1, `${pkg.dir} 应只有一个自插 patch`)
    const patch = entry.patches[0]
    assert.equal(patch.rows.length, 1, `${pkg.dir} 的自插 patch 应该只有一行`)
    assert.equal(patch.rows[0].name, pkg.manifest.name, `${pkg.dir} 的 patch 必须插自己`)
    assert.equal(patch.rows[0].disabled, false, `${pkg.dir} 安装后应默认启用`)
    assert.ok(pkg.manifest.files.includes(patch.file.replace(/^\.\//, '')), `${pkg.dir} 的 files 没带 ${patch.file}`)
    assert.equal(pkg.manifest.exports?.['./cordis.patch.yml'], './cordis.patch.yml', `${pkg.dir} 没导出自己的 cordis.patch.yml`)
    assert.equal(pkg.manifest.dsh?.client !== undefined, true, `${pkg.dir} 同时应保留客户端半`)
  }
})

test('★ 基础包用 DSH IDE 品牌图标，7 个可选包各用各自的图标', () => {
  const baseIcon = readFileSync(new URL(`packages/${packagePathOf(MANIFEST_DIR)}/icon.svg`, ROOT), 'utf8')
  assert.match(baseIcon, /#8b7bff/iu, '基础包没使用 DSH IDE 的紫色品牌图标')
  const icons = new Set([baseIcon])
  for (const dir of OPTIONAL_DIRS) {
    const pkg = manifestOf(dir)
    assert.equal(pkg.icon, './icon.svg', `${dir} 没声明 icon: ./icon.svg`)
    assert.ok(pkg.files.includes('icon.svg'), `${dir} 的 files 没带 icon.svg`)
    const file = new URL(`packages/${packagePathOf(dir)}/icon.svg`, ROOT)
    assert.ok(existsSync(file), `${dir} 缺 icon.svg`)
    const icon = readFileSync(file, 'utf8')
    assert.ok(!icons.has(icon), `${dir} 应使用自己的图标，而不是沿用基础包或其它包的图标`)
    icons.add(icon)
  }
  assert.equal(icons.size, OPTIONAL_DIRS.length + 1, '基础包 + 7 个可选包的图标应各不相同')
})

test('基础清单把每个基础组件包和独立发布的 remote 写进了 dependencies（可选包不再随基础包安装）', () => {
  const deps = Object.keys(manifest.dependencies ?? {})
  for (const row of rows) assert.ok(deps.includes(row.name), `${row.name} 应该在基础包 dependencies 里`)
  assert.ok(deps.includes('@zhangzhian/dsh-remote'), '独立发布的 @zhangzhian/dsh-remote 应该写进基础包 dependencies')
  for (const pkg of bundlePackages) {
    if (pkg.dir === MANIFEST_DIR) continue
    assert.ok(!deps.includes(pkg.manifest.name), `${pkg.manifest.name} 是独立可选组合包，不该回到基础包 dependencies`)
  }
  for (const dir of OPTIONAL_DIRS) {
    assert.equal(manifest.dependencies?.[`@zhangzhian/${dir}`], undefined, `基础包不该再依赖 ${dir}`)
  }
})

test('每一行指向一个**独立的包**，而且行名是裸包名', () => {
  assert.ok(rows.length >= 2, `至少要有 2 个基础组件，实际 ${String(rows.length)}`)
  for (const row of [...rows, ...componentRows]) {
    assert.equal(
      barePackageName(row.name),
      row.name,
      `${row.name} 必须是裸包名（scope 可以，子路径不行）—— ` +
        'readPluginMeta 对非裸包名直接返回 undefined，行会静默退化成显示包名',
    )
    assert.ok(
      existsSync(new URL(`packages/${packagePathOf(dirOf(row.name))}/package.json`, ROOT)),
      `行 ${row.id} 指向的包 ${row.name} 不存在`,
    )
  }
})

test('★ 同一个包在所有组合包里只能出现一行，行 id 也全局唯一', () => {
  const byName = new Map()
  for (const row of allRows) {
    const seen = byName.get(row.name)
    assert.equal(
      seen,
      undefined,
      `行 ${String(seen)} 和 ${row.id} 都指向 ${row.name} —— ` +
        '两条活跃行会让宿主模块跑两遍（工具重名），不同名的行还会撞 ClientPackageCompositionError',
    )
    byName.set(row.name, row.id)
  }
  const ids = allRows.map((row) => row.id)
  assert.equal(new Set(ids).size, ids.length, `行 id 重复：${ids.join(', ')}`)
})

test('★ 没有任何一行解析回基础清单包自己', () => {
  for (const row of allRows) {
    assert.notEqual(row.name, manifest.name, '基础清单包没有客户端半，插它的行只会白跑一遍宿主代码')
  }
})

test('★ 所有组合包默认启用（拆包后不再靠 disabled 隐藏可选包）', () => {
  assert.deepEqual(
    allRows.filter((row) => row.disabled).map((row) => row.id),
    [],
    '组合包清单里不应再有 disabled: true；可选能力靠“不安装独立包”表达',
  )
})

test('每个组件包都带客户端半（exports["./client"] 指向的产物存在）', () => {
  for (const row of componentRows) {
    const dir = dirOf(row.name)
    const pkg = manifestOf(dir)
    if (pkg.dsh?.client === undefined) {
      assert.equal(pkg.exports?.['./client'], undefined, `${row.name} 没声明 dsh.client 却导出了 ./client`)
      continue
    }
    assert.equal(pkg.dsh?.client?.platform, 'web', `${row.name} 缺少 dsh.client.platform`)
    const client = pkg.exports?.['./client']
    const file = typeof client === 'string' ? client : client?.default
    assert.equal(typeof file, 'string', `${row.name} 的 exports["./client"] 不是字符串`)
    assert.ok(
      existsSync(new URL(`packages/${packagePathOf(dir)}/${file}`, ROOT)),
      `${row.name} 的客户端产物 ${file} 不存在（先跑 pnpm build）`,
    )
  }
})

test('每个组件包都带宿主半（exports["."] 指向的产物存在）', () => {
  for (const row of componentRows) {
    const dir = dirOf(row.name)
    const pkg = manifestOf(dir)
    const main = pkg.exports?.['.']?.default
    assert.equal(typeof main, 'string', `${row.name} 的 exports["."] 不是字符串`)
    assert.ok(
      existsSync(new URL(`packages/${packagePathOf(dir)}/${main}`, ROOT)),
      `${row.name} 的宿主产物 ${main} 不存在（先跑 pnpm build）`,
    )
  }
})

test('仓库根的 dev.patch.yml 是**改**行不是**插**行（零安装开发回路）', () => {
  const devSource = readFileSync(new URL('dev.patch.yml', ROOT), 'utf8')
  assert.doesNotMatch(devSource, /^\s*-?\s*insert:/m, 'insert 会造出第二条活跃行，见本文件顶部的说明')
  const ids = [...devSource.matchAll(/^\s*-\s+id:\s*(\S+)\s*$/gm)].map((match) => match[1])
  for (const id of ids) {
    assert.ok(
      allIds.includes(id),
      `dev.patch.yml 里的 ${id} 在任一组合包 patch 里都没有对应行（改不到任何东西）`,
    )
  }
})

// ── 平台层：远程目录选择器 ──────────────────────────────────────────────────
//
// 上面那一整组规则（每行 = 一个组件 = 本仓库的一个包）只对组件层成立。
// 平台层混了两种行：宿主行指向本仓库 picker（进 dependencies），浏览器行指向
// dsh 安装自带包（进 peerDependencies）。

test('平台层停掉 directory-picker-auto，并把 browse 的宿主半边 + 浏览器半边挂起来', () => {
  assert.match(
    pickerSource,
    /^-\s+id:\s*directory-picker\s*\n\s+disabled:\s*true\s*$/m,
    '没有把 directory-picker（auto 行）改成 disabled: true —— 它会在反代场景下挂 native',
  )
  assert.deepEqual(
    pickerRows.map((row) => row.name).sort(),
    [
      '@deepseek-ai/dsh-client-ui-directory-picker-browse',
      '@zhangzhian/dsh-ide-picker',
    ],
    '平台层应该正好挂 browse 这一对（受保护的宿主能力 + 官方浏览器界面）',
  )
  assert.match(
    pickerSource,
    /-\s+id:\s*devtools-picker-host\s*\n\s+name:\s*'@zhangzhian\/dsh-ide-picker'/,
    '宿主行必须指向本仓库的 dsh-ide-picker —— 直接挂官方 browse 后端会在升级窗口里撞重复服务',
  )
})

test('★ 平台层：宿主行是本仓库的包（dependencies），浏览器行是 dsh 自带的包（peerDependencies）', () => {
  const peers = Object.keys(manifest.peerDependencies ?? {})
  const deps = Object.keys(manifest.dependencies ?? {})
  for (const row of pickerRows) {
    assert.equal(barePackageName(row.name), row.name, `${row.name} 必须是裸包名`)
    if (row.name.startsWith('@zhangzhian/')) {
      assert.ok(deps.includes(row.name), `${row.name} 是本仓库的组件，必须写进 dependencies`)
      assert.ok(!peers.includes(row.name), `${row.name} 是本仓库的包，不该出现在 peerDependencies`)
      continue
    }
    assert.ok(peers.includes(row.name), `${row.name} 没写进 peerDependencies —— 换台机器就是 ERR_MODULE_NOT_FOUND`)
    assert.ok(
      !deps.includes(row.name),
      `${row.name} 不能写进 dependencies —— pnpm 会从 npm 装一份，和本机 dsh 的版本漂移`,
    )
  }
})

test('★ 平台层：宿主行指向的包真的在仓库里，官方 browse 后端仍由清单包声明为 peer', () => {
  const hostRow = pickerRows.find((row) => row.id === 'devtools-picker-host')
  assert.notEqual(hostRow, undefined, '没有 devtools-picker-host 这一行')
  assert.ok(
    existsSync(new URL(`packages/${packagePathOf(dirOf(hostRow.name))}/package.json`, ROOT)),
    `宿主行 ${hostRow.name} 在仓库里找不到对应目录`,
  )
  assert.ok(
    Object.keys(manifest.peerDependencies ?? {}).includes('@deepseek-ai/dsh-host-directory-picker-browse'),
    '清单包没把 @deepseek-ai/dsh-host-directory-picker-browse 声明成 peer —— 装上去就挂不了 browse 后端',
  )
})

test('★ 平台层的行 id 和组件行不撞（撞了就是两条活跃行指向同一个包）', () => {
  const ids = [...rows, ...pickerRows].map((row) => row.id)
  assert.equal(new Set(ids).size, ids.length, `行 id 重复：${ids.join(', ')}`)
})

// ── 平台层：官方右栏「浏览器」 ───────────────────────────────────────────────
//
// 只改已存在的 `ui-sidebar-browser` 行，不产生插件页组件；不写 name、不进 deps。

test('★ 平台层把官方右栏浏览器打开，而且不写 name', () => {
  assert.match(browserSource, /^-\s+id:\s*ui-sidebar-browser\s*$/m, '没有 id: ui-sidebar-browser 这一行')
  assert.match(
    browserSource,
    /^\s+disabled:\s*false\s*$/m,
    '没有 disabled: false —— web profile 里右栏不会出现「浏览器」卡片',
  )
  assert.doesNotMatch(browserSource, /^\s+name:\s/m, 'id 定向 patch 不写 name：平台改包名会让整条 patch 被跳过')
  assert.doesNotMatch(browserSource, /^\s*-\s*insert:/m, '这里只改已存在的行；insert 会造出第二条活跃行')
  assert.ok(
    !Object.keys(manifest.dependencies ?? {}).includes('@deepseek-ai/dsh-client-ui-sidebar-browser'),
    '不能写进 dependencies —— pnpm 会从 npm 装一份，和本机 dsh 的版本漂移',
  )
  assert.equal(parseRows(browserSource).length, 0, '平台层的行不该带 name（带了就进插件页，和组件层规则冲突）')
})

// ── 基础包随 npm 安装 DSH Remote：普通版本依赖 + 唯一插入行 ───────────────────

test('★ 基础包通过 remote.patch.yml 唯一插入 dsh-remote，并默认关闭远程接入', () => {
  assert.deepEqual(
    remoteRows.map((row) => ({ id: row.id, name: row.name })),
    [{ id: 'dsh-remote', name: '@zhangzhian/dsh-remote' }],
    'remote.patch.yml 应恰好插一条 dsh-remote 行，且行名使用基础包依赖里的发布包名',
  )
  assert.match(
    remoteSource,
    /^\s+remoteAccess:\s+false\s*$/m,
    '远程组件的默认配置必须显式 remoteAccess: false —— 安装基础包不能等于允许远程接入',
  )
  assert.ok(manifest.files.includes('remote.patch.yml'), '基础包 files 没带 remote.patch.yml')
  assert.equal(manifest.exports?.['./remote.patch.yml'], './remote.patch.yml', '基础包没导出 remote.patch.yml')
})

test('★ dsh-remote 从 npm 的普通版本依赖获取，不再是父仓库的 workspace 包', () => {
  const dep = manifest.dependencies?.['@zhangzhian/dsh-remote']
  assert.equal(typeof dep, 'string', '基础包 dependencies 里缺 @zhangzhian/dsh-remote')
  assert.match(dep, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u, 'remote 依赖必须是可发到 npm 的普通精确版本，不能是 workspace: / link: / file:')
  assert.ok(
    !PACKAGES.some((pkg) => pkg.manifest.name === '@zhangzhian/dsh-remote'),
    'dsh-remote 已拆到独立仓库，不该再作为本仓库的 workspace 包出现',
  )
})
