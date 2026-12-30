// 仓库里所有包的「包名 ↔ 目录 → 分组路径」映射 + 平台自己的裸包名判定。
//
// 为什么要有这一层：拆包发布后**包名和目录名不再相等** —— 发布用的包名带 scope
// （`@zhangzhian/dsh-ide-git`），仓库里的目录是分组下的短名
// （`packages/base/dsh-ide-git`）。回归断言三样都要用：patch 行 / dependencies
// 里写的是**包名**（平台按它解析包），读文件时用的是**分组路径**，分类表用短目录名。
import { readFileSync, readdirSync } from 'node:fs'
import { isBuiltin } from 'node:module'

/** 仓库根目录。 */
export const ROOT = new URL('../', import.meta.url)

/**
 * 找出 `packages/<group>/<dir>/package.json` 形式的全部活跃包。
 * @returns {{ dir: string, path: string, manifest: object }[]}
 */
function discoverPackages() {
  const out = []
  for (const group of readdirSync(new URL('packages/', ROOT), { withFileTypes: true })) {
    if (!group.isDirectory()) continue
    const groupUrl = new URL(`packages/${group.name}/`, ROOT)
    let entries
    try {
      entries = readdirSync(groupUrl, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      try {
        const manifest = JSON.parse(readFileSync(new URL(`packages/${group.name}/${entry.name}/package.json`, ROOT), 'utf8'))
        out.push({ dir: entry.name, path: `${group.name}/${entry.name}`, name: manifest.name, manifest })
      } catch {
        // 分组里的非包目录（构建缓存等）忽略
      }
    }
  }
  return out.sort((a, b) => a.dir.localeCompare(b.dir))
}

/** 仓库里所有包的 `{ dir, path, manifest }`（dir 是短目录名，path 是 packages/ 下的分组路径）。 */
export const PACKAGES = discoverPackages()

/** 包名 → 包记录。 */
const BY_NAME = new Map(PACKAGES.map((pkg) => [pkg.manifest.name, pkg]))
const BY_DIR = new Map(PACKAGES.map((pkg) => [pkg.dir, pkg]))
const BY_PATH = new Map(PACKAGES.map((pkg) => [pkg.path, pkg]))

/**
 * 包目录名 / 包名 / 分组路径 → 分组路径。
 * @param {string} key - 短目录名、裸包名或 `group/dir`。
 * @returns {string} 相对 `packages/` 的路径。
 */
export function packagePathOf(key) {
  return (BY_DIR.get(key) ?? BY_NAME.get(key) ?? BY_PATH.get(key))?.path ?? key
}

/**
 * 读一个包目录下的 package.json。
 * @param dir - 仓库内目录名（短名）或分组路径。
 * @returns 解析后的 manifest。
 */
export function manifestOf(dir) {
  return JSON.parse(readFileSync(new URL(`packages/${packagePathOf(dir)}/package.json`, ROOT), 'utf8'))
}

/**
 * 包名对应的仓库目录名（短名）。
 * @param name - 发布用的包名（可能带 scope）。
 * @returns 目录名。
 */
export function dirOf(name) {
  const pkg = BY_NAME.get(name)
  if (pkg === undefined) {
    throw new Error(`没有包叫 ${name}（仓库里的包：${[...BY_NAME.keys()].join(', ')}）`)
  }
  return pkg.dir
}

/**
 * 平台自己的「裸包名」判定（`dsh-app-boot` 的 `barePackageName`）。
 *
 * ⚠️ 它**允许** scope：`@zhangzhian/dsh-ide-git` 是合法裸包名，拦的是子路径
 * （`@zhangzhian/dsh-ide-git/client`）和路径 / 协议形式。`readPluginMeta` 对非裸包名
 * 直接返回 undefined，行会**静默**退化成显示包名 —— 所以这条断言不能写成"没有 `/`"。
 * @param specifier - loader 行的 name。
 * @returns 裸包名，或 undefined。
 */
export function barePackageName(specifier) {
  if (typeof specifier !== 'string' || specifier.length === 0) return undefined
  if ('.\\/#'.includes(specifier[0]) || specifier.includes(':') || isBuiltin(specifier)) return undefined
  const first = specifier.indexOf('/')
  if (specifier[0] !== '@') return first < 0 ? specifier : specifier.slice(0, first)
  if (first < 0) return undefined
  const second = specifier.indexOf('/', first + 1)
  return second < 0 ? specifier : specifier.slice(0, second)
}
