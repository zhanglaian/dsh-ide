#!/usr/bin/env node
/**
 * 开发回路的一次性引导：把「本机 dsh 安装里的依赖」链接进仓库的 node_modules，
 * 让 packages/ 下各包里的裸导入
 * （`import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'`、
 * `import { z } from 'zod'`）能被 Node 解析。
 *
 * 拆包之后要链接的是 `packages/*` 下的全部 IDE 包（基础组件、语言、运行时、
 * 构建）。清单包 `dsh-ide` 没有代码，但它和组件包都从仓库根
 * node_modules 往上找；组件共同依赖的 `@zhangzhian/dsh-ide-shared` 由 pnpm 按
 * workspace 协议软链到各自的 node_modules 里，不归本脚本管。
 *
 * 链接两份：
 * - `@deepseek-ai` 整个作用域
 * - `zod` —— 阶段 4 的 storageDomain 记录 schema 用它。**必须和
 *   `dsh-storage-domain` 用同一份**，否则 schema 的 `instanceof` 之类的
 *   鸭子类型检查可能对不上。
 *
 * 为什么需要这一步（实施方案 2.3 没写到的坑）：
 *
 *   `--patch ./dev.patch.yml` 确实能做到「零安装」——host 行会被改写成
 *   file:// URL 直接加载，客户端 bundle 也能靠「向上找最近的 package.json」
 *   被发现。但 **host 半里的裸导入仍要经过 Node 的模块解析**：插件不在
 *   profiles 树里，dsh 的「profile 拦截层」不覆盖它，于是
 *   `@deepseek-ai/dsh-typert-protocol` 直接 ERR_MODULE_NOT_FOUND，
 *   启动时报一句含糊的 `devtools-dev (...): failed to import`。
 *
 * 为什么不用 npm 上的同名包：
 *
 *   本机 dsh 比 npm 上这些包新 —— @deepseek-ai/dsh-typert-protocol 最新
 *   只有 0.1.0-rc.6、dsh-client-ui-slots 只有 0.0.1-rc.1 —— 版本对不上，
 *   类型和运行时契约都可能漂移。所以只链接本机安装里那一份。
 *
 * 用法：
 *   node scripts/dev-link.mjs            # 幂等，可重复执行
 *   DSH_INSTALL=/path/to/dsh node scripts/dev-link.mjs
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 只做**类型**的两个客户端包：运行时由平台的种子模块表提供（`tsdown` 把它们列在
 * `neverBundle` 里），但 `tsc -p tsconfig.client.json` 必须能在磁盘上找到它们。
 *
 * ⚠️ 它们**不随所有 dsh 安装一起发**：`0.2.1-rc.2` / `0.2.2-alpha.2` 这类被构建进
 * web 前端 bundle 的安装里就没有（`0.2.0-rc.2` 有）。链错安装的症状不是"报个找不到
 * 模块"这么轻：每个包的 build 脚本都是「先 `rm -rf client`，再 `tsc`，最后 `tsdown`」，
 * 类型一红 `client/` 就再也不会被产出，而 dsh 启动时 `client-modules` 看到缺 bundle
 * 会直接把整个插件判为"必需插件没激活" → 起不来 → 客户端面板上只剩一句
 * 「启动后没读到端口与令牌」。真机上就是这么坏的，所以这里要挑安装。
 */
const CLIENT_TYPE_PACKAGES = ['dsh-client-ui-primitives', 'dsh-client-ui-slots']

/**
 * 这个 dsh 安装是否自带上面那两个客户端类型包。
 *
 * @param {string} install - dsh 安装目录（含 package.json 的那一层）。
 * @returns {boolean} 两个包都在。
 */
function shipsClientTypes(install) {
  const scope = join(install, 'node_modules', '@deepseek-ai')
  return CLIENT_TYPE_PACKAGES.every((name) => existsSync(join(scope, name, 'package.json')))
}

/**
 * 定位本机 dsh 安装目录（含 package.json 的那一层）。
 * @returns {string} 绝对路径。
 */
function findDshInstall() {
  const override = process.env.DSH_INSTALL
  if (override !== undefined && override.length > 0) return resolve(override)
  if (process.platform === 'win32') {
    /*
     * Windows 上没有 `which`（那是 POSIX 工具），直接 spawnSync 会 ENOENT。
     * `where` 由 cmd.exe 提供，所以必须带 shell。它的输出是 npm 的**垫片**
     * （`dsh` / `dsh.cmd` / `dsh.ps1`），真身在同级 `node_modules` 下。
     */
    const lines = execFileSync('where', ['dsh'], { encoding: 'utf8', shell: true })
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    const candidates = []
    for (const line of lines) {
      const nested = join(dirname(line), 'node_modules', '@deepseek-ai', 'dsh')
      if (existsSync(join(nested, 'package.json'))) candidates.push(nested)
    }
    if (candidates.length === 0) {
      throw new Error(`dev-link: 没从 ${lines.join(', ')} 找到 dsh 安装目录，请设置 DSH_INSTALL`)
    }
    // ★ 有多个候选时**优先**带客户端类型包的那一个（见 CLIENT_TYPE_PACKAGES 的注释）：
    // 客户端装的 `.dsh-remote/runtime/...` 之流**不单独发**这两个包，链过去之后
    // `pnpm build` 会在 `tsc -p tsconfig.client.json` 全员 TS2307 —— 而 build 脚本
    // 开头已经把 `client/` rm 掉了，于是 dsh 下次启动直接「client bundles not found」。
    return candidates.find(shipsClientTypes) ?? candidates[0]
  }
  // `which dsh` → <prefix>/bin/dsh → 真身是 <prefix>/lib/node_modules/@deepseek-ai/dsh/lib/bin.js
  const binary = execFileSync('which', ['dsh'], { encoding: 'utf8' }).trim()
  if (binary.length === 0) throw new Error('dev-link: `which dsh` 没有输出，请设置 DSH_INSTALL')
  const real = execFileSync('node', ['-e', `process.stdout.write(require('node:fs').realpathSync(${JSON.stringify(binary)}))`], { encoding: 'utf8' })
  // 从 bin.js 往上找到带 package.json 的目录
  let dir = dirname(real)
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(join(dir, 'package.json'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error(`dev-link: 从 ${real} 向上没找到 dsh 的 package.json，请设置 DSH_INSTALL`)
}

const install = findDshInstall()
if (!shipsClientTypes(install)) {
  /*
   * 不中断：这份安装可能只是类型不全，宿主侧（运行时）照样够用。但**必须**说出来 ——
   * 否则用户看到的是 `pnpm build` 一屏 TS2307，然后 dsh 起不来，中间没有任何一句
   * 指向"你链错了安装"。
   */
  console.warn(`dev-link: 警告 —— ${install} 里没有 ${CLIENT_TYPE_PACKAGES.join(' / ')}。`)
  console.warn('dev-link: 客户端包的 `tsc -p tsconfig.client.json` 会因此报 TS2307，而 build 脚本在 tsc 之前')
  console.warn('dev-link: 已经 rm 掉了 client/ —— 结果是 dsh 起不来（客户端 bundle 缺失）。')
  console.warn('dev-link: 换一份带这两个包的安装：DSH_INSTALL=<dsh 安装目录> node scripts/dev-link.mjs（0.2.0-rc.2 实测有）。')
}
const modules = join(install, 'node_modules')
const scope = join(modules, '@deepseek-ai')
if (!existsSync(scope)) throw new Error(`dev-link: ${scope} 不存在 —— 这不是一个 dsh 安装目录`)

const linkDir = join(repoRoot, 'node_modules')
mkdirSync(linkDir, { recursive: true })

/**
 * 需要从 dsh 安装里借过来的包 → 实际要链的目录。
 *
 * ⚠️ `zod` **不能**直接用安装根上的那一份。安装里同时存在两个版本：
 * 根上是 4.6.x，而 `dsh-storage-domain` 自己 nested 了一份 4.4.x —— 后者才是
 * 插件运行时要对齐的那份。链错版本的症状不是运行时报错，而是 `tsc` 里
 * 一屏 `$ZodCheck ... is not assignable`（`_zod.version.minor: 6 vs 4`）。
 * 所以优先取 storage-domain 里 nested 的那份，拿不到才退回根上的。
 */
const storageDomainZod = join(scope, 'dsh-storage-domain', 'node_modules', 'zod')
const WANTED = [
  ['zod', existsSync(storageDomainZod) ? storageDomainZod : join(modules, 'zod')],
  /*
   * ★★ 作用域**逐个包**链，不整目录链。
   *
   * 整目录链有个致命后果：安装里缺的那两个「只做类型」的包
   * （`dsh-client-ui-primitives` / `dsh-client-ui-slots`）会跟着整个作用域一起
   * 从 `node_modules/@deepseek-ai` 里消失 —— 但应用装的是**构建进 web 前端**的
   * 那份安装（0.2.1-rc.x / 0.2.2-alpha.x 都没有它们），于是 `tsc -p
   * tsconfig.client.json` 一屏 TS2307，而各包 build 脚本开头已经 `rm -rf client`，
   * 结果就是「发版脚本第一步就挂」。
   *
   * 逐个链之后，这两个包可以单独从 npm 装成真目录，循环里会**保留**它们
   * （见下面 `existing.isDirectory()` 的分支）。
   */
  ...readScopePackages(scope).map((name) => [`@deepseek-ai/${name}`, join(scope, name)]),
]

/**
 * 列出 dsh 安装里 `@deepseek-ai` 作用域下的包名。
 *
 * @param scopeDir - 作用域目录（`<install>/node_modules/@deepseek-ai`）。
 * @returns 包名（不含 scope 前缀）。
 */
function readScopePackages(scopeDir) {
  return readdirSync(scopeDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort()
}

let changed = 0
for (const [name, target] of WANTED) {
  if (!existsSync(target)) {
    console.warn(`dev-link: 跳过 ${name} —— ${target} 不存在`)
    continue
  }
  const linkPath = join(linkDir, name)
  mkdirSync(dirname(linkPath), { recursive: true })
  const existing = lstatSync(linkPath, { throwIfNoEntry: false })
  if (existing !== undefined) {
    if (existing.isSymbolicLink() && readlinkSync(linkPath) === target) {
      console.log(`dev-link: 已就绪 → ${name}`)
      continue
    }
    /*
     * ★ 已经是**真目录**（npm / pnpm 装的那份）就保留：安装里可能根本没有这个包
     *   （`dsh-client-ui-primitives` / `dsh-client-ui-slots` 这类只做类型的包就不随
     *   应用安装发）。整目录链的老写法会把它们一起弄丢，客户端 `tsc` 直接 TS2307。
     */
    if (existing.isDirectory() && !existing.isSymbolicLink()) {
      console.log(`dev-link: 保留 ${name}（npm 装的那份）`)
      continue
    }
    /*
     * ⚠️ `nodeLinker: hoisted` 下 `zod` 是**真目录**，不是符号链接：
     * `unlinkSync` 对目录在 Windows 上是 EPERM（POSIX 上是 EISDIR），
     * 真机上就是卡在这一行（链接成功、到 `zod` 直接崩）。
     */
    if (existing.isDirectory()) rmSync(linkPath, { recursive: true, force: true })
    else unlinkSync(linkPath)
  }
  try {
    symlinkSync(target, linkPath, 'dir')
  } catch (error) {
    // Windows 上普通用户没有 SeCreateSymbolicLinkPrivilege，`symlinkSync` 直接 EPERM。
    // 目录 junction 不需要特权，解析行为与符号链接一致，正好够用。
    if (error?.code !== 'EPERM' || process.platform !== 'win32') throw error
    execFileSync('cmd', ['/c', 'mklink', '/J', linkPath, target], { stdio: 'ignore' })
  }
  console.log(`dev-link: node_modules/${name} → ${target}`)
  changed += 1
}
if (changed === 0) console.log('dev-link: 全部就绪')
