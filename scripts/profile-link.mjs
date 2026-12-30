#!/usr/bin/env node
/**
 * 把本仓库的包接进一个 dsh profile，并跑一次 `pnpm install`。
 *
 * 为什么需要这一步（**踩过的坑，不是可选项**）：
 *
 *   `dsh-hmr` 只 watch 三个文件 —— profile 的 `cordis.patch.yml`、
 *   `$DSH_HOME/cordis.patch.yml`、profile 的 `package.json`。任何一个变了，它调的是
 *   `reconcileProfilePatches(root, patches, parentURL = **profile 目录**)` ——
 *   也就是**所有 loader 行都改用 profile 目录去解析包名**。
 *
 *   而开机时每一行是从**清单包自己的目录**解析的（`packages/<清单包>/node_modules/`）。
 *   于是本地 `link:` 开发会出现这种诡异现象：
 *
 *     · 开机 → 两个组件都好好的；
 *     · 在插件页上**打开**这个 bundle → `devtools-git (@zhangzhian/dsh-ide-git): failed to import`。
 *
 *   因为组件包只在清单包的 `node_modules` 里，不在 profile 的 `node_modules` 里。
 *   （真发布安装不会踩到：pnpm 会把清单包的依赖 hoist 到 profile 的 `node_modules`。）
 *
 *   把两个组件包也写成 profile 的依赖（`link:`）就补上了这一环。
 *   `@zhangzhian/dsh-ide-shared` **不用**加 —— 它只被组件包 import，从组件包自己的
 *   `node_modules` 解析，跟 profile 无关。
 *
 * 为什么组件包出现在 profile 的 `dependencies` 里不会弄脏插件页：
 *   `dsh-plugin-manager` 的 `listBundles()` 遍历
 *   `bundles ∪ dependencies ∪ 安装包依赖`，但**只收声明了 `dsh.bundle` 的包**；
 *   非 bundle 且不在 `dsh.profile.bundles` 里的依赖会被 `continue` 跳过。
 *   两个组件包都不声明 `dsh.bundle`，所以插件页上仍然只有一张卡片。
 *
 * ⚠️ **目录名 ≠ 包名**（2026-10 起）。发布用的包名带 scope（`@zhangzhian/dsh-ide-git`），
 * 仓库目录还是短名（`packages/base/dsh-ide-git/`）。profile 的 `dependencies` 键和
 * `dsh.profile.bundles` 里写的是**包名**（平台按它解析），`link:` 的路径用的是**目录**。
 * 脚本会顺手把旧版本留下的短名条目删掉 —— 那些条目指向同一个目录，但 loader 行
 * 已经改用带 scope 的名字，留着就是一条解析不到的僵尸依赖。
 *
 * 用法：
 *   node scripts/profile-link.mjs              # 默认接 ~/.dsh/profiles/web
 *   node scripts/profile-link.mjs rescue       # 接别的 profile
 *   DSH_PROFILE=web node scripts/profile-link.mjs
 */
import { existsSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { execFileSync, execSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 仓库目录名：清单包进 `bundles`，组件包进 `dependencies`。
 *
 * ⚠️ 组件列表**自动发现**，不写死。写死过一次：新增 `dsh-ide-files` 时
 * 它没被接进 profile，表现是"插件页上有这一行、点开却 failed to import"，
 * 而且只在**本机开发回路**里出现（真发布时 pnpm 会 hoist，踩不到）。
 *
 * 发现规则和 `test/packages.mjs` 一致：`packages/` 下每个目录一个包；
 * 「组件」= 声明了 `dsh.client` 的包（清单包和 shared 包都没有），
 * 外加**清单包 dependencies 里挂的纯宿主组件**（例如 `dsh-ide-ports`
 * 没有客户端半身，但清单的 patch 里有它一行 —— 它同样必须在 profile 的
 * `node_modules` 里，否则 HMR reconcile 时那一行会 failed to import）。
 */
/**
 * 按 `package.json` 里的声明分类，**两类都自动发现**。
 *
 * ⚠️ 以前 `MANIFEST_DIR` 是写死的 `'dsh-ide'`。加了第二个清单包
 * （`dsh-tunnel`）之后，写死就意味着「插件页上有这张卡片、点开却 failed to
 * import」—— 和当年漏掉 `dsh-ide-files` 时一模一样的坑。所以改成：
 *   · 清单包 = 声明了 `dsh.bundle` 的（进 profile 的 `bundles`）；
 *   · 组件包 = 声明了 `dsh.client` 的（进 profile 的 `dependencies`）；
 *   · 纯宿主组件 = 没有 `dsh.client`、但被清单包列进 `dependencies` 的
 *     （`dsh-ide-ports` 就属于这种：清单 patch 里有它一行，HMR reconcile
 *     时 loader 从 profile 目录解析，所以它也得进 `dependencies`）；
 *   · 两者都没有的（`dsh-ide-shared`）不进 profile —— 它只被组件包 import，
 *     从组件包自己的 `node_modules` 解析，跟 profile 无关。
 */
function readPackageJson(rel) {
  const path = join(repoRoot, 'packages', rel, 'package.json')
  if (!existsSync(path)) return undefined
  return JSON.parse(readFileSync(path, 'utf8'))
}
function readDsh(rel) {
  return readPackageJson(rel)?.dsh
}
const PACKAGE_PATHS = []
for (const group of readdirSync(join(repoRoot, 'packages'), { withFileTypes: true })) {
  if (!group.isDirectory()) continue
  for (const entry of readdirSync(join(repoRoot, 'packages', group.name), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (existsSync(join(repoRoot, 'packages', group.name, entry.name, 'package.json'))) {
      PACKAGE_PATHS.push(`${group.name}/${entry.name}`)
    }
  }
}
PACKAGE_PATHS.sort()
const MANIFEST_DIRS = PACKAGE_PATHS.filter((rel) => readDsh(rel)?.bundle !== undefined)
/** 清单包声明依赖的包名（含纯宿主组件）。 */
const MANIFEST_DEPENDENCY_NAMES = new Set(
  MANIFEST_DIRS.flatMap((rel) => Object.keys(readPackageJson(rel)?.dependencies ?? {})),
)
const COMPONENT_DIRS = PACKAGE_PATHS.filter((rel) => {
  if (readDsh(rel)?.client !== undefined) return true
  return MANIFEST_DEPENDENCY_NAMES.has(readPackageJson(rel)?.name)
})
const DIRS = [...new Set([...MANIFEST_DIRS, ...COMPONENT_DIRS])]

const profileName = process.argv[2] ?? process.env.DSH_PROFILE ?? 'web'
const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const profileDir = join(dshHome, 'profiles', profileName)
const manifestPath = join(profileDir, 'package.json')

if (!existsSync(manifestPath)) {
  console.error(`profile-link: ${manifestPath} 不存在 —— 先跑一次 \`dsh ${profileName}\` 把 profile 建出来`)
  process.exit(1)
}

/** 读一个仓库目录里 manifest 的**包名**（发布名，可能带 scope）。 */
function packageNameOf(rel) {
  const path = join(repoRoot, 'packages', rel, 'package.json')
  if (!existsSync(path)) {
    console.error(`profile-link: packages/${rel} 不存在 —— 你在仓库根跑这个脚本吗？`)
    process.exit(1)
  }
  return JSON.parse(readFileSync(path, 'utf8')).name
}

const entries = DIRS.map((rel) => ({ rel, name: packageNameOf(rel) }))
const manifestNames = MANIFEST_DIRS.map((rel) => packageNameOf(rel))
const names = new Set(entries.map((entry) => entry.name))
const dirs = new Set(DIRS.map((rel) => rel.split('/').at(-1)))

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const before = JSON.stringify(manifest)

manifest.dependencies ??= {}
manifest.dsh ??= {}
manifest.dsh.profile ??= {}
manifest.dsh.profile.bundles ??= []

// 改名迁移：以前包名就等于目录名，profile 里留着那些短名条目 —— 指向的目录没变，
// 但 loader 行已经改成带 scope 的包名，留着就是一条解析不到的僵尸依赖。
const staleDependencies = Object.keys(manifest.dependencies).filter(
  (key) => dirs.has(key) && !names.has(key) && String(manifest.dependencies[key]).startsWith('link:'),
)
for (const key of staleDependencies) delete manifest.dependencies[key]
const staleBundles = manifest.dsh.profile.bundles.filter((name) => dirs.has(name) && !names.has(name))
manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((name) => !staleBundles.includes(name))

for (const { rel, name } of entries) manifest.dependencies[name] = `link:${join(repoRoot, 'packages', rel)}`
// 保持依赖名有序，读起来干净（也是 pnpm 自己会做的排序）。
manifest.dependencies = Object.fromEntries(Object.entries(manifest.dependencies).sort(([a], [b]) => a.localeCompare(b)))

for (const name of manifestNames) {
  if (!manifest.dsh.profile.bundles.includes(name)) manifest.dsh.profile.bundles.push(name)
}

if (JSON.stringify(manifest) === before) {
  console.log(`profile-link: ${profileName} 已经接好了`)
} else {
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`profile-link: 更新 ${manifestPath}`)
  if (staleDependencies.length > 0) console.log(`  dependencies -= ${staleDependencies.join(', ')}（旧的短名）`)
  if (staleBundles.length > 0) console.log(`  bundles      -= ${staleBundles.join(', ')}（旧的短名）`)
  console.log(`  bundles      += ${manifestNames.join(', ')}`)
  console.log(`  dependencies += ${entries.map((entry) => entry.name).join(', ')}（link:）`)
}

// 软链必须真的落到 profile 的 node_modules 里，实时重载才解析得到。
//
// ⚠️ Windows 上 `pnpm` 是 `pnpm.cmd` 垫片：`execFileSync('pnpm', …)` 不走 PATHEXT，
// 会直接 `spawnSync pnpm ENOENT`（和 dev-link 里 `which` 那个坑同源）。
// 走 `execSync` 才是给 shell 用的 API（`execFileSync(..., { shell: true })` 带参数会触发
// DEP0190：参数不转义、只拼接）。
if (process.platform === 'win32') {
  execSync('pnpm install', { cwd: profileDir, stdio: 'inherit' })
} else {
  execFileSync('pnpm', ['install'], { cwd: profileDir, stdio: 'inherit' })
}

// ⚠️ 上面那次写 manifest 已经触发过一次 `dsh-hmr` 的实时重载 —— 那一刻软链还没建出来，
// 正在跑的 dsh 会 import 失败、把两个组件的页签摘掉。pnpm install 不写 package.json
// 也不写 cordis.patch.yml（只写 pnpm-lock.yaml，不在 watch 列表里），所以不补一下的话
// 它不会自己恢复。装完再碰一次 mtime，让它用**已经建好的**软链重新解析。
if (JSON.stringify(manifest) !== before) {
  const now = new Date()
  for (const file of [manifestPath, join(profileDir, 'cordis.patch.yml')]) {
    if (existsSync(file)) utimesSync(file, now, now)
  }
  console.log('profile-link: 已重新触发 profile 的实时重载（软链建好之后）')
}

let missing = 0
for (const { name } of entries) {
  const link = join(profileDir, 'node_modules', ...name.split('/'))
  if (existsSync(link)) console.log(`profile-link: ✓ node_modules/${name}`)
  else {
    console.error(`profile-link: ✗ node_modules/${name} 没建出来`)
    missing += 1
  }
}
process.exit(missing === 0 ? 0 : 1)
