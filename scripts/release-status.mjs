#!/usr/bin/env node
/**
 * 只读的发布状态总览：本地版本 vs npm registry + 待发 changeset + 自上次发布 tag 的改动。
 * 即使忘了写 changeset，也会根据 git 改动（含 shared / runtime-node 等传递依赖）提示
 * 「有更新，需补 changeset 并升版本」。
 *
 * 这个脚本不改文件、不发布、不升版本；它只回答「这个包上次什么时候发的、现在有没有
 * 没发的东西」。
 *
 * 用法：
 *   pnpm release:status
 *   pnpm release:status --json
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readWorkspacePackages } from './release-workspace.mjs'
import { transitiveWorkspaceDependenciesOf } from './release-lib.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const json = process.argv.includes('--json')
const help = process.argv.includes('--help') || process.argv.includes('-h')

if (help) {
  process.stdout.write(
    [
      '用法：pnpm release:status [--json]',
      '',
      '只读地列出每个工作区包的本地版本、npm latest、最新发布时间、待发 changeset、',
      '自上次 per-package tag 之后的改动数量。',
      '',
    ].join('\n'),
  )
  process.exit(0)
}

/**
 * 跑一个只读 git 命令（失败返回空串）。
 * @param {string[]} argv - git 参数。
 * @returns {string} stdout。
 */
function git(argv) {
  try {
    return execFileSync('git', argv, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}

/**
 * 读 `.changeset/*.md` 的 frontmatter，汇总每个包待发的 bump。
 * @returns {{ files: number, packages: Record<string, 'patch' | 'minor' | 'major'> }} 待发 changeset。
 */
function readPendingChangesets() {
  const dir = join(repoRoot, '.changeset')
  /** @type {Record<string, 'patch' | 'minor' | 'major'>} */
  const packages = {}
  if (!existsSync(dir)) return { files: 0, packages }
  let files = 0
  const rank = { patch: 1, minor: 2, major: 3 }
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.md') && name !== 'README.md')) {
    const text = readFileSync(join(dir, file), 'utf8')
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(text)?.[1]
    if (frontmatter === undefined) continue
    let hit = false
    for (const line of frontmatter.split(/\r?\n/u)) {
      const match = /^\s*['"]?([^'":\s]+)['"]?\s*:\s*(patch|minor|major)\s*$/u.exec(line)
      if (match === null) continue
      const name = match[1]
      const bump = /** @type {'patch' | 'minor' | 'major'} */ (match[2])
      if (rank[bump] > rank[packages[name] ?? 'patch'] || packages[name] === undefined) packages[name] = bump
      hit = true
    }
    if (hit) files += 1
  }
  return { files, packages }
}

/**
 * 取 npm registry 地址（只读配置；失败用官方 registry）。
 * @returns {string} registry base URL。
 */
function registryBase() {
  try {
    const value = execFileSync('npm', ['config', 'get', 'registry'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return normalizeRegistry(value)
  } catch {
    return 'https://registry.npmjs.org/'
  }
}

/**
 * @param {string} value - registry 地址。
 * @returns {string} 带尾斜杠的地址。
 */
function normalizeRegistry(value) {
  return value.endsWith('/') ? value : `${value}/`
}

/**
 * 从 registry 取一个包的元数据；网络/404 失败返回 `{ ok: false }`。
 * @param {string} base - registry base。
 * @param {string} name - 包名。
 * @returns {Promise<{ ok: true, latest?: string, latestTime?: string, versions: Record<string, { time?: string, integrity?: string }> } | { ok: false, reason: string }>} 元数据。
 */
async function fetchPackageMeta(base, name) {
  const url = `${base}${name.replace('/', '%2f')}`
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) })
    if (!response.ok) return { ok: false, reason: `HTTP ${String(response.status)}` }
    const data = await response.json()
    const latest = typeof data['dist-tags']?.latest === 'string' ? data['dist-tags'].latest : undefined
    const versions = {}
    for (const [version, info] of Object.entries(data.versions ?? {})) {
      versions[version] = {
        ...(typeof data.time?.[version] === 'string' ? { time: data.time[version] } : {}),
        ...(typeof info?.dist?.integrity === 'string' ? { integrity: info.dist.integrity } : {}),
      }
    }
    return {
      ok: true,
      ...(latest === undefined ? {} : { latest }),
      ...(latest !== undefined && typeof data.time?.[latest] === 'string' ? { latestTime: data.time[latest] } : {}),
      versions,
    }
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
  }
}

/**
 * 格式化发布时间（本地时区）。
 * @param {string | undefined} iso - ISO 时间。
 * @returns {string} 可读时间或 `—`。
 */
function formatTime(iso) {
  if (iso === undefined) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('zh-CN', { hour12: false })
}

const packages = readWorkspacePackages(repoRoot)
const changesets = readPendingChangesets()
const base = registryBase()

// 最近一次发布的 per-package tag（`包名@版本`）；没有 tag 的历史仓库显示 —。
const tagLines = git(['for-each-ref', '--format=%(refname:short)', '--sort=-creatordate', 'refs/tags']).split('\n')
const latestTagOf = (name) => {
  const prefix = `${name}@`
  return tagLines.find((tag) => tag.startsWith(prefix) && !tag.slice(prefix.length).includes('@')) ?? undefined
}

const byName = new Map(packages.map((pkg) => [pkg.manifest.name, pkg]))
const untrackedFiles = git(['ls-files', '--others', '--exclude-standard'])
  .split('\n')
  .filter((line) => line.length > 0)

/** 缓存的 `git diff tag -- packages/<dir>` + 未跟踪文件计数。 */
const changedFilesCache = new Map()
function changedFilesSince(tag, dir) {
  const key = `${tag}\0${dir}`
  const cached = changedFilesCache.get(key)
  if (cached !== undefined) return cached
  const tracked = git(['diff', '--name-only', tag, '--', `packages/${dir}`])
    .split('\n')
    .filter((line) => line.length > 0)
  const untracked = untrackedFiles.filter((file) => file.startsWith(`packages/${dir}/`))
  const count = new Set([...tracked, ...untracked]).size
  changedFilesCache.set(key, count)
  return count
}

/**
 * 自动判断这个包现在处于什么状态 —— 不依赖用户记得写 changeset。
 * @param {{ localVersionPublished: boolean | null, pendingChangeset: string | null, changedSinceTag: number | null, lastTag: string | null, dirty: boolean }} row
 * @returns {string} 人话状态。
 */
function releaseStateOf(row) {
  if (row.localVersionPublished === null) return '未知（npm 查询失败）'
  if (row.localVersionPublished === false) return row.dirty ? '可发布（先提交）' : '可发布'
  if (row.pendingChangeset !== null) return `待升版本（changeset: ${row.pendingChangeset}）`
  if (row.lastTag === null) return '无 tag，无法自动判断'
  if ((row.changedSinceTag ?? 0) > 0) return '有更新（需补 changeset 并升版本）'
  return '无更新'
}

const rows = await Promise.all(
  packages.map(async (pkg) => {
    const { manifest, dir } = pkg
    const meta = await fetchPackageMeta(base, manifest.name)
    const localPublished = meta.ok && meta.versions[manifest.version] !== undefined
    const tag = latestTagOf(manifest.name)
    let ownChangedFiles = null
    let dependencyChangedFiles = 0
    let changedDependencies = []
    if (tag !== undefined) {
      ownChangedFiles = changedFilesSince(tag, dir)
      changedDependencies = transitiveWorkspaceDependenciesOf(pkg, packages).filter(
        (name) => changedFilesSince(tag, /** @type {typeof pkg} */ (byName.get(name)).dir) > 0,
      )
      dependencyChangedFiles = changedDependencies.reduce(
        (sum, name) => sum + changedFilesSince(tag, /** @type {typeof pkg} */ (byName.get(name)).dir),
        0,
      )
    }
    const changedSinceTag =
      ownChangedFiles === null ? null : ownChangedFiles + dependencyChangedFiles
    const dirty = git(['status', '--porcelain', '--', `packages/${dir}`]).length > 0
    const row = {
      name: manifest.name,
      dir,
      version: manifest.version,
      npmLatest: meta.ok ? (meta.latest ?? null) : null,
      npmLatestTime: meta.ok ? (meta.latestTime ?? null) : null,
      localVersionPublished: meta.ok ? localPublished : null,
      registryError: meta.ok ? null : meta.reason,
      pendingChangeset: changesets.packages[manifest.name] ?? null,
      lastTag: tag ?? null,
      ownChangedFiles,
      dependencyChangedFiles,
      changedDependencies,
      changedSinceTag,
      dirty,
    }
    return { ...row, status: releaseStateOf(row) }
  }),
)

if (json) {
  process.stdout.write(
    `${JSON.stringify({ generatedAt: new Date().toISOString(), changesetFiles: changesets.files, packages: rows }, null, 2)}\n`,
  )
  process.exit(0)
}

if (rows.length === 0) {
  process.stdout.write('没有找到 packages/*/*/package.json\n')
  process.exit(0)
}

const headers = ['包', '本地', 'npm latest', '最新发布时间', '本版本已发', '待发 changeset', '上次发布后改动', '状态']
const cells = rows.map((row) => [
  `${row.name}${row.dirty ? '*' : ''}`,
  row.version,
  row.npmLatest ?? (row.registryError === null ? '—' : `? ${row.registryError}`),
  formatTime(row.npmLatestTime ?? undefined),
  row.localVersionPublished === null ? '?' : row.localVersionPublished ? 'yes' : 'no',
  row.pendingChangeset ?? '—',
  row.lastTag === null
    ? '—（无 tag）'
    : `${String(row.changedSinceTag ?? 0)} 个文件` +
      (row.dependencyChangedFiles > 0 ? `（依赖 ${String(row.dependencyChangedFiles)}）` : ''),
  row.status,
])
const widths = headers.map((header, index) => Math.max(header.length, ...cells.map((row) => row[index].length)))
const line = (row) => row.map((cell, index) => cell.padEnd(widths[index])).join('  ').trimEnd()

process.stdout.write(`${line(headers)}\n${line(widths.map((width) => '-'.repeat(width)))}\n`)
for (const row of cells) process.stdout.write(`${line(row)}\n`)

const pendingPackages = Object.keys(changesets.packages).length
const unpublished = rows.filter((row) => row.localVersionPublished === false).length
const pendingVersion = rows.filter(
  (row) => row.localVersionPublished !== false && row.pendingChangeset !== null,
).length
const changedWithoutChangeset = rows.filter(
  (row) =>
    row.localVersionPublished === true &&
    row.pendingChangeset === null &&
    (row.changedSinceTag ?? 0) > 0,
).length
const noUpdate = rows.filter(
  (row) =>
    row.localVersionPublished === true &&
    row.pendingChangeset === null &&
    (row.changedSinceTag ?? 0) === 0,
).length
const dirty = rows.filter((row) => row.dirty).length
process.stdout.write(
  [
    '',
    `共 ${String(rows.length)} 个包；可发布 ${String(unpublished)} 个；待升版本（已有 changeset）${String(pendingVersion)} 个；` +
      `有更新但需补 changeset ${String(changedWithoutChangeset)} 个；无更新 ${String(noUpdate)} 个；工作区脏 ${String(dirty)} 个。`,
    `待发 changeset 文件 ${String(changesets.files)} 个（${String(pendingPackages)} 个包）。` +
      '* = 工作区有未提交改动；「上次发布后改动」= 该包自最近一次 per-package tag 以来自身目录 + 工作区传递依赖（shared / runtime-node 等）的改动文件数。',
    '',
  ].join('\n'),
)
