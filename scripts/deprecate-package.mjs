#!/usr/bin/env node
/**
 * 把一个包从活跃工作区移入 `deprecated/` 归档。
 *
 * 归档不是删除：整棵目录搬到 `deprecated/<目录>/`，保留源码与测试，但
 * **不再属于 pnpm workspace**，因此不构建、不测试、不发布，也不会被
 * `test/packages.mjs` 和包分类守卫扫到。
 *
 * 用法：
 *   pnpm archive <目录名或包名> --reason "为什么废弃"
 *   pnpm archive <目录名或包名> --dry-run
 *
 * 安全检查：目标包仍被活跃包的 `dependencies` / `peerDependencies` 或
 * 活跃 `*.patch.yml` 的 `name:` 引用时拒绝移动。先清理引用（通常还有
 * 基础包的 patch/deps 与测试），再执行本命令；确认要越过检查时加 `--force`。
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const PACKAGES_DIR = join(ROOT, 'packages')
export const ARCHIVE_DIR = join(ROOT, 'deprecated')

const ARCHIVE_INDEX = join(ARCHIVE_DIR, 'archive.json')
const ARCHIVE_README = join(ARCHIVE_DIR, 'README.md')

/** 读一个目录下的 package.json。 */
function manifestAt(dir) {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
}

/** 列出 packages/<group>/<dir> 下的活跃包相对路径。 */
export function activePackagePaths() {
  const out = []
  for (const group of readdirSync(PACKAGES_DIR, { withFileTypes: true })) {
    if (!group.isDirectory()) continue
    for (const entry of readdirSync(join(PACKAGES_DIR, group.name), { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(join(PACKAGES_DIR, group.name, entry.name, 'package.json'))) {
        out.push(`${group.name}/${entry.name}`)
      }
    }
  }
  return out.sort()
}

/**
 * 解析用户给的包目录或包名。
 * @param {string} target - 目录名、包名，或指向包目录的路径。
 * @returns {{ dir: string, path: string, fsPath: string, manifest: object }}
 */
export function resolveTarget(target) {
  const trimmed = target.replace(/[\\/]+$/u, '')
  const candidates = [
    join(ROOT, trimmed),
    join(PACKAGES_DIR, trimmed),
  ]
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'package.json'))) {
      const rel = relative(PACKAGES_DIR, candidate).split('\\').join('/')
      if (rel.startsWith('..') || rel.split('/').length !== 2) {
        throw new Error(`${target} 不在 packages/ 下：${relative(ROOT, candidate)}`)
      }
      return { dir: basename(candidate), path: rel, fsPath: candidate, manifest: manifestAt(candidate) }
    }
  }

  const found = activePackagePaths().filter((rel) => {
    const fsPath = join(PACKAGES_DIR, rel)
    return basename(rel) === target || manifestAt(fsPath).name === target
  })
  if (found.length === 1) {
    const rel = found[0]
    const fsPath = join(PACKAGES_DIR, rel)
    return { dir: basename(rel), path: rel, fsPath, manifest: manifestAt(fsPath) }
  }
  throw new Error(`找不到包：${target}（参数可以是 packages/ 下的目录名或 package.json 的 name）`)
}

/**
 * 找活跃引用：别的包的依赖，以及活跃 patch 的 `name:` 行。
 *
 * 只读**活跃清单**，不读归档目录、测试与文档；后者可以保留历史提及。
 * @param {{ path: string, manifest: object }} target
 * @returns {string[]} 人类可读的引用位置。
 */
export function activeReferences(target) {
  const hits = []
  const name = target.manifest.name
  for (const rel of activePackagePaths()) {
    if (rel === target.path) continue
    const packageDir = join(PACKAGES_DIR, rel)
    const manifest = manifestAt(packageDir)
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      if (manifest[field]?.[name] !== undefined) hits.push(`${rel}/package.json → ${field}`)
    }
    for (const file of readdirSync(packageDir, { withFileTypes: true })) {
      if (!file.isFile() || !/\.patch\.ya?ml$/u.test(file.name)) continue
      const text = readFileSync(join(packageDir, file.name), 'utf8')
      for (const match of text.matchAll(/^\s+name:\s*['"]?([^'"\s#]+)['"]?\s*$/gmu)) {
        if (match[1] === name) hits.push(`${rel}/${file.name} → name`)
      }
    }
  }
  for (const file of ['dev.patch.yml']) {
    const path = join(ROOT, file)
    if (!existsSync(path)) continue
    const text = readFileSync(path, 'utf8')
    for (const match of text.matchAll(/^\s+name:\s*['"]?([^'"\s#]+)['"]?\s*$/gmu)) {
      if (match[1] === name) hits.push(`${file} → name`)
    }
  }
  return [...new Set(hits)].sort()
}

/** 读归档索引；不存在时返回空结构。 */
function readArchiveIndex() {
  if (!existsSync(ARCHIVE_INDEX)) return { packages: [] }
  const parsed = JSON.parse(readFileSync(ARCHIVE_INDEX, 'utf8'))
  if (!Array.isArray(parsed.packages)) throw new Error('deprecated/archive.json 的 packages 不是数组')
  return parsed
}

/** 重写归档索引与人类可读表格。 */
function writeArchiveIndex(index) {
  const packages = [...index.packages].sort((a, b) => a.dir.localeCompare(b.dir))
  writeFileSync(ARCHIVE_INDEX, `${JSON.stringify({ packages }, null, 2)}\n`)
  const rows = packages
    .map((item) => `| [\`${item.dir}\`](./${item.dir}/DEPRECATED.md) | \`${item.name}\` | ${item.archivedAt} | ${item.reason.replace(/\|/gu, '\\|')} |`)
    .join('\n')
  writeFileSync(
    ARCHIVE_README,
    [
      '# 已废弃包归档',
      '',
      '这里保存已从活跃工作区移出的包。它们**不参与 pnpm workspace、构建、测试与发布**，',
      '只作为迁移记录与历史实现留存。重新启用等于一次代码移植，不应直接把它移回 `packages/`。',
      '',
      '| 目录 | 包名 | 归档日期 | 原因 |',
      '| --- | --- | --- | --- |',
      rows,
      '',
    ].join('\n'),
  )
}

/** 在归档包内写迁移说明，并更新它的清单路径/弃用字段。 */
function markArchived(dir, entry) {
  const packagePath = join(dir, 'package.json')
  const manifest = manifestAt(dir)
  manifest.deprecated = entry.reason
  if (manifest.repository !== undefined) {
    manifest.repository.directory = `deprecated/${entry.dir}`
  }
  writeFileSync(packagePath, `${JSON.stringify(manifest, null, 2)}\n`)
  writeFileSync(
    join(dir, 'DEPRECATED.md'),
    [
      `# 已废弃：${entry.name}`,
      '',
      `- 归档日期：${entry.archivedAt}`,
      `- 原路径：\`${entry.originalPath}\``,
      `- 原因：${entry.reason}`,
      '',
      '本目录不在 pnpm workspace 内，不构建、不测试、不发布。',
      '需要恢复时，请把仍有效的代码移植回 `packages/`，而不是直接改路径重新入栈。',
      '',
    ].join('\n'),
  )
}

/** 解析命令行参数。 */
function parseArgs(argv) {
  const positional = []
  let reason = '未说明归档原因'
  let force = false
  let dryRun = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') return { help: true }
    if (arg === '--force') {
      force = true
      continue
    }
    if (arg === '--dry-run') {
      dryRun = true
      continue
    }
    if (arg === '--reason') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error('--reason 后面要跟一句原因')
      reason = value
      index += 1
      continue
    }
    positional.push(arg)
  }
  if (positional.length !== 1) throw new Error('需要且只需要一个包目录或包名')
  return { target: positional[0], reason, force, dryRun }
}

const USAGE = `用法：
  pnpm archive <目录名或包名> --reason "为什么废弃"
  pnpm archive <目录名或包名> --dry-run

选项：
  --reason <text>  写进归档索引与 DEPRECATED.md 的原因
  --dry-run        只做引用检查，不移动文件
  --force          有活跃引用时仍然归档（不推荐）
  --help           显示本帮助`

/** CLI 入口。 */
function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`deprecate: ${error.message}`)
    console.error(USAGE)
    process.exitCode = 1
    return
  }
  if (args.help === true) {
    console.log(USAGE)
    return
  }

  let target
  try {
    target = resolveTarget(args.target)
  } catch (error) {
    console.error(`deprecate: ${error.message}`)
    process.exitCode = 1
    return
  }

  const refs = activeReferences(target)
  if (refs.length > 0 && !args.force) {
    console.error(`deprecate: ${target.manifest.name} 仍被活跃组合引用，先清理：`)
    for (const ref of refs) console.error(`  · ${ref}`)
    console.error('确认要越过检查时加 --force；通常应先删基础包的依赖/insert 行与相关 patch。')
    process.exitCode = 1
    return
  }
  if (refs.length > 0) {
    console.error('deprecate: 警告：--force 越过以下活跃引用：')
    for (const ref of refs) console.error(`  · ${ref}`)
  }

  const destination = join(ARCHIVE_DIR, target.dir)
  if (existsSync(destination)) {
    console.error(`deprecate: 归档目标已存在：${relative(ROOT, destination)}`)
    process.exitCode = 1
    return
  }

  if (args.dryRun) {
    console.log(`deprecate: dry-run ${target.manifest.name}`)
    console.log(`  从 packages/${target.path} 移到 deprecated/${target.dir}`)
    console.log(`  原因：${args.reason}`)
    console.log('  引用检查：通过')
    return
  }

  mkdirSync(ARCHIVE_DIR, { recursive: true })
  renameSync(target.fsPath, destination)

  const entry = {
    dir: target.dir,
    name: target.manifest.name,
    archivedAt: new Date().toISOString().slice(0, 10),
    reason: args.reason,
    originalPath: `packages/${target.path}`,
  }
  markArchived(destination, entry)
  const index = readArchiveIndex()
  index.packages = index.packages.filter((item) => item.dir !== entry.dir)
  index.packages.push(entry)
  writeArchiveIndex(index)

  console.log(`deprecate: ${entry.name} 已归档到 deprecated/${entry.dir}`)
  console.log('下一步：pnpm install --lockfile-only --ignore-scripts 更新工作区与锁文件；')
  console.log('        然后跑根守卫，确认没有测试/文档仍把旧路径当成活跃包。')
}

const invokedDirectly = process.argv[1] !== undefined
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) main()
