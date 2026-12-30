#!/usr/bin/env node
/**
 * 一次性迁移：IDE 数据根 `~/.dsh/devtools` → `~/.dsh/dshIDE`（ADR-0038）。
 *
 * 只做「整棵目录搬家」，不重写/丢弃任何 v1 子目录（`jdtls/`、`language-services/`
 * 等仍随整树一起移动）；插件运行时不会自动调用本脚本，也不会新旧双写。
 *
 * ## 用法
 *
 * ```sh
 * # 先看计划（不改任何文件）
 * node scripts/migrate-ide-data-dir.mjs --dry-run
 *
 * # 退出 DSH / IDE 进程后执行；非交互环境需要 --yes
 * node scripts/migrate-ide-data-dir.mjs --yes
 * ```
 *
 * ## 迁移内容
 *
 * - `~/.dsh/devtools` → `~/.dsh/dshIDE`（整棵树，子目录名保持不变）
 * - `~/.dsh/cache/jdtls` → `<新根>/cache/jdtls`
 * - `~/.dsh/cache/devtools-dependencies` → `<新根>/cache/dependencies`
 * - `~/.dsh/cache/devtools-classpath` → `<新根>/cache/classpath`
 *
 * `--from <dir>` / `--to <dir>` 可改位置（测试/排障）；旧缓存按
 * `<from>/../cache` 推导（默认 from 是 `~/.dsh/devtools` 时即 `~/.dsh/cache`）。
 * 未传 `--to` 时：设置了 `DSH_IDE_HOME` 就用它（trim 后非空），否则
 * `~/.dsh/dshIDE`。
 *
 * ## 安全边界
 *
 * - 预检：源必须是目录；目标已存在且**非空** → 拒绝并说明，不动任何文件（空目录允许）；
 *   源/目标不能相同或互相包含。
 * - 同上文件系统：`renameSync` 原子移动；跨盘（EXDEV）：先复制到目标旁的临时目录，
 *   校验条目数、字节数与相对路径清单一致后，再把源改名为备份、临时目录改名为目标。
 * - 任一失败：清理临时目录，并按相反顺序回滚本次已完成的条目（rename 移回；copy 从
 *   备份恢复并删掉目标副本），不会留下半迁移的数据。迁移成功后的跨盘备份默认保留，
 *   摘要与回滚命令会写明位置（确认新版可正常使用后可自行删除备份）。
 * - 幂等：迁移完成后再次运行，源不存在而目标已有数据 → 直接报告已迁移，不重复改动。
 * - 默认先打印警告并要求交互输入 `yes`；非交互环境必须显式 `--yes`。
 * - 摘要写入 `<新根>/migration-report.json`，同时打印到 stdout（条目 / 字节 / 备份 /
 *   回滚命令）。
 *
 * 本模块仅作为 CLI 运行时才执行 `main()`；测试可直接 import 纯函数与主函数。
 */
import { randomBytes } from 'node:crypto'
import {
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

/** 显式覆盖 IDE 数据根的环境变量（与 shared `ide-home` 同一名字）。 */
export const IDE_HOME_ENV = 'DSH_IDE_HOME'

/** 新的默认数据根（相对用户主目录）。 */
export const NEW_IDE_HOME_SEGMENTS = ['.dsh', 'dshIDE']

/** 旧的默认数据根（相对用户主目录）。 */
export const LEGACY_IDE_HOME_SEGMENTS = ['.dsh', 'devtools']

/** 迁移摘要文件名（写到新数据根里）。 */
export const MIGRATION_REPORT_NAME = 'migration-report.json'

/** 旧缓存根下的三个 IDE 缓存及其新落点（相对各自根）。 */
const CACHE_ITEMS = [
  { kind: 'cache-jdtls', label: 'jdtls 索引缓存', legacy: 'jdtls', current: 'jdtls' },
  { kind: 'cache-dependencies', label: 'Maven 依赖缓存', legacy: 'devtools-dependencies', current: 'dependencies' },
  { kind: 'cache-classpath', label: 'Maven classpath 缓存', legacy: 'devtools-classpath', current: 'classpath' },
]

/** 生产文件系统操作的默认实现（测试可经 `options.ops` 只替换其中几个）。 */
const DEFAULT_OPS = {
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
}

/** 把错误转成可读字符串。 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 只做 lstat；路径不存在返回 undefined（其它错误照常抛出）。 */
function lstatIfExists(ops, path) {
  try {
    return ops.lstatSync(path)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

/** 目录存在且至少有一个子项。调用前应确认它是目录。 */
function isNonEmptyDir(ops, path) {
  return ops.readdirSync(path).length > 0
}

/** 生成一个当前不存在的备份路径（与源同目录同文件系统）。 */
function uniqueBackupPath(ops, source, stamp) {
  const base = `${source}.migration-backup-${stamp}`
  let candidate = base
  let index = 1
  while (lstatIfExists(ops, candidate) !== undefined) {
    candidate = `${base}-${String(index)}`
    index += 1
  }
  return candidate
}

/**
 * 为目录树生成清单：相对路径（带类型字母）+ 条目数 + 字节总数。
 * 不跟随符号链接（`verbatimSymlinks` 复制时链接本身算一项）；目录大小不计入字节。
 * @param ops - 文件系统操作。
 * @param root - 目录绝对路径。
 * @returns `{ entries, bytes, paths }`（paths 已排序，便于逐项比较）。
 */
export function scanTree(ops, root) {
  let entries = 0
  let bytes = 0
  const paths = []
  const stack = [{ directory: root, relative: '' }]
  while (stack.length > 0) {
    const current = stack.pop()
    const names = [...ops.readdirSync(current.directory)].sort()
    const subdirs = []
    for (const name of names) {
      const absolute = join(current.directory, name)
      const relative = current.relative === '' ? name : `${current.relative}/${name}`
      const info = ops.lstatSync(absolute)
      entries += 1
      if (info.isDirectory()) {
        paths.push(`d:${relative}`)
        subdirs.push({ directory: absolute, relative })
      } else if (info.isSymbolicLink()) {
        paths.push(`l:${relative}`)
        bytes += info.size
      } else if (info.isFile()) {
        paths.push(`f:${relative}`)
        bytes += info.size
      } else {
        paths.push(`o:${relative}`)
        bytes += info.size
      }
    }
    for (let index = subdirs.length - 1; index >= 0; index -= 1) stack.push(subdirs[index])
  }
  paths.sort()
  return { entries, bytes, paths }
}

/** 校验源与副本的条目数/字节数/相对路径清单完全一致；不一致抛错。 */
function verifyCopiedTree(source, copy, label) {
  if (source.entries !== copy.entries) {
    throw new Error(`${label}：复制后的条目数不一致（源 ${String(source.entries)}，副本 ${String(copy.entries)}）`)
  }
  if (source.bytes !== copy.bytes) {
    throw new Error(`${label}：复制后的字节数不一致（源 ${String(source.bytes)}，副本 ${String(copy.bytes)}）`)
  }
  if (source.paths.length !== copy.paths.length) {
    throw new Error(`${label}：复制后的路径清单长度不一致`)
  }
  for (let index = 0; index < source.paths.length; index += 1) {
    if (source.paths[index] !== copy.paths[index]) {
      throw new Error(`${label}：复制后的路径清单不一致（${String(source.paths[index])} ≠ ${String(copy.paths[index])}）`)
    }
  }
}

/**
 * 解析本次迁移的源 / 目标。
 * @param options - `{ from?, to?, env?, home? }`；from/to 给了就按当前目录 resolve。
 * @param options.env - 环境变量快照（默认 `process.env`）。
 * @param options.home - 用户主目录（默认 `os.homedir()`）。
 * @returns `{ from, to }` 绝对路径。
 */
export function resolveMigrationPaths({
  from,
  to,
  env = process.env,
  home = homedir(),
} = {}) {
  const legacyRoot = join(home, ...LEGACY_IDE_HOME_SEGMENTS)
  const override = env[IDE_HOME_ENV]?.trim()
  const targetDefault =
    override !== undefined && override !== '' ? resolve(override) : join(home, ...NEW_IDE_HOME_SEGMENTS)
  return {
    from: from !== undefined ? resolve(from) : legacyRoot,
    to: to !== undefined ? resolve(to) : targetDefault,
  }
}

/**
 * 本次要迁移的条目（主数据目录 + 旧缓存）。
 * @param paths - `{ from, to }`。
 * @returns `{ kind, label, from, to }[]`。
 */
export function migrationItemsOf({ from, to }) {
  const items = [{ kind: 'ide-home', label: 'IDE 数据目录', from, to }]
  const legacyCacheRoot = join(dirname(from), 'cache')
  for (const cache of CACHE_ITEMS) {
    items.push({
      kind: cache.kind,
      label: cache.label,
      from: join(legacyCacheRoot, cache.legacy),
      to: join(to, 'cache', cache.current),
    })
  }
  return items
}

/**
 * 只读预检 + 统计：不创建 / 移动 / 删除任何文件。
 * @param options - `{ from?, to?, env?, home?, ops? }`。
 * @returns 计划：`{ from, to, items, pending, conflicts, status, totalBytes, totalEntries }`。
 */
export function inspectMigration(options = {}) {
  const ops = { ...DEFAULT_OPS, ...(options.ops ?? {}) }
  const { from, to } = resolveMigrationPaths(options)
  const allItems = migrationItemsOf({ from, to })
  const items = []
  const conflicts = []
  let mainSourceExists = false
  try {
    mainSourceExists = lstatIfExists(ops, from)?.isDirectory() === true
  } catch {
    mainSourceExists = false
  }

  const fromParts = from.endsWith(sep) ? from : `${from}${sep}`
  const toParts = to.endsWith(sep) ? to : `${to}${sep}`
  if (from === to) conflicts.push(`源目录与目标目录相同：${from}`)
  else if (to.startsWith(fromParts) || from.startsWith(toParts)) {
    conflicts.push(`源目录与目标目录不能互相包含：${from} ↔ ${to}`)
  }

  allItems.forEach((item, index) => {
    const entry = { ...item, action: 'skip', sourceExists: false, destExists: false }
    let sourceInfo
    let destInfo
    try {
      sourceInfo = lstatIfExists(ops, item.from)
      destInfo = lstatIfExists(ops, item.to)
    } catch (error) {
      conflicts.push(`${item.label}：无法读取路径（${messageOf(error)}）：${item.from} / ${item.to}`)
      items.push(entry)
      return
    }
    entry.sourceExists = sourceInfo !== undefined
    entry.destExists = destInfo !== undefined

    if (index > 0 && item.from === item.to) {
      conflicts.push(`${item.label}：源目录与目标目录相同：${item.from}`)
      items.push(entry)
      return
    }
    if (index > 0 && mainSourceExists && sourceInfo !== undefined) {
      // 主数据目录是整树搬入新根的：如果旧树里已存在同名 cache/<x>，它会和旧缓存
      // 的落点撞车（例如旧树自带 cache/jdtls）。预检就拒绝，不靠运行期 EEXIST 回滚。
      const relativePath = relative(to, item.to)
      if (relativePath !== '' && !relativePath.startsWith('..') && !isAbsolute(relativePath)) {
        let nested
        try {
          nested = lstatIfExists(ops, join(from, relativePath))
        } catch {
          nested = undefined
        }
        if (nested !== undefined) {
          conflicts.push(
            `${item.label}：旧数据目录里已经有 ${relativePath}，与旧缓存的迁移目标冲突；` +
              `请先人工合并或移走其中之一，拒绝自动覆盖。`,
          )
        }
      }
    }
    if (sourceInfo !== undefined && !sourceInfo.isDirectory()) {
      conflicts.push(`${item.label}：源路径存在但不是目录：${item.from}`)
      items.push(entry)
      return
    }
    if (destInfo !== undefined && !destInfo.isDirectory()) {
      conflicts.push(`${item.label}：目标路径已存在但不是目录：${item.to}`)
      items.push(entry)
      return
    }

    if (sourceInfo !== undefined) {
      if (destInfo !== undefined) {
        let nonEmpty
        try {
          nonEmpty = isNonEmptyDir(ops, item.to)
        } catch (error) {
          conflicts.push(`${item.label}：无法读取目标目录（${messageOf(error)}）：${item.to}`)
          items.push(entry)
          return
        }
        if (nonEmpty) {
          conflicts.push(
            `${item.label}：目标目录已存在且非空，拒绝迁移（避免覆盖现有数据）：${item.to}。` +
              `请先确认它是否已迁移，或备份/移走该目录，或用 --to 指定另一个位置。`,
          )
          items.push(entry)
          return
        }
        entry.targetWasEmptyDir = true
      }
      try {
        const stats = scanTree(ops, item.from)
        entry.action = 'move'
        entry.entries = stats.entries
        entry.bytes = stats.bytes
      } catch (error) {
        conflicts.push(`${item.label}：无法读取源目录（${messageOf(error)}）：${item.from}`)
        items.push(entry)
        return
      }
    }
    items.push(entry)
  })

  const pending = items.filter((item) => item.action === 'move')
  const totalBytes = pending.reduce((sum, item) => sum + item.bytes, 0)
  const totalEntries = pending.reduce((sum, item) => sum + item.entries, 0)
  const mainDest = items[0]?.destExists === true && items[0]?.sourceExists !== true
  let status
  if (conflicts.length > 0) status = 'refused'
  else if (pending.length > 0) status = 'ready'
  else if (mainDest) status = 'already-migrated'
  else status = 'nothing-to-migrate'
  return { from, to, items, pending, conflicts, status, totalBytes, totalEntries }
}

/**
 * 移动单个条目（内部函数）。返回 `{ method, bytes, entries, backup, rollback }`。
 * - 同盘：一次 `renameSync`。
 * - 跨盘（rename 抛 EXDEV，或 `forceCopy`）：复制到目标旁临时目录 → 校验 → 源改名备份 →
 *   临时目录改名目标。失败时清理临时目录；若已把源改名备份会先恢复源。
 */
function moveItem(ops, item, { stamp, forceCopy }) {
  const targetParent = dirname(item.to)
  ops.mkdirSync(targetParent, { recursive: true })

  const hadEmptyTarget = lstatIfExists(ops, item.to) !== undefined
  if (!forceCopy) {
    if (hadEmptyTarget) ops.rmdirSync(item.to)
    try {
      ops.renameSync(item.from, item.to)
      return {
        method: 'rename',
        bytes: item.bytes,
        entries: item.entries,
        backup: null,
        rollback: () => {
          ops.renameSync(item.to, item.from)
        },
      }
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EXDEV')) {
        // 同盘 rename 失败但源未动；把预检时存在的空目标目录恢复回去再报错。
        if (hadEmptyTarget && lstatIfExists(ops, item.to) === undefined) ops.mkdirSync(item.to)
        throw error
      }
      // 跨盘：源仍在原处；恢复预检时存在的空目标目录，走下面的复制校验路径。
      if (hadEmptyTarget) ops.mkdirSync(item.to)
    }
  }

  const temp = join(targetParent, `.${basename(item.to)}.migrating-${process.pid}-${randomBytes(4).toString('hex')}`)
  let backup = null
  try {
    ops.cpSync(item.from, temp, {
      recursive: true,
      preserveTimestamps: true,
      verbatimSymlinks: true,
      force: false,
      errorOnExist: true,
    })
    const sourceStats = scanTree(ops, item.from)
    const copyStats = scanTree(ops, temp)
    verifyCopiedTree(sourceStats, copyStats, item.label)
    if (lstatIfExists(ops, item.to) !== undefined) ops.rmdirSync(item.to)
    backup = uniqueBackupPath(ops, item.from, stamp)
    ops.renameSync(item.from, backup)
    try {
      ops.renameSync(temp, item.to)
    } catch (error) {
      ops.renameSync(backup, item.from)
      backup = null
      throw error
    }
    const keptBackup = backup
    return {
      method: 'copy',
      bytes: sourceStats.bytes,
      entries: sourceStats.entries,
      backup: keptBackup,
      rollback: () => {
        // 先恢复源（与备份同盘原子），再清掉目标副本；这样即使清理失败数据也还在。
        ops.renameSync(keptBackup, item.from)
        ops.rmSync(item.to, { recursive: true, force: true })
      },
    }
  } finally {
    if (lstatIfExists(ops, temp) !== undefined) {
      try {
        ops.rmSync(temp, { recursive: true, force: true })
      } catch {
        /* 临时目录清理失败不掩盖原始错误；路径会留在错误信息/摘要上下文里 */
      }
    }
  }
}

/** POSIX shell 单引号转义（只在回滚提示里展示用）。 */
function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

/** 回滚命令（按实际迁移的逆序）。 */
function rollbackCommandsOf(items) {
  return [...items].reverse().map((item) => {
    if (item.method === 'copy') {
      return `rm -rf ${shellQuote(item.to)} && mv ${shellQuote(item.backup)} ${shellQuote(item.from)}`
    }
    return `mv ${shellQuote(item.to)} ${shellQuote(item.from)}`
  })
}

/**
 * 执行迁移（核心入口）。
 * @param options - `{ from?, to?, env?, home?, dryRun?, yes?, forceCopy?, confirm?, ops? }`。
 *   `confirm(plan)` 为可选的异步确认函数（未给 `yes` 时使用；返回 false 取消）。
 * @returns 结构化结果：`{ ok, status, from, to, items?, pending?, conflicts?, totalBytes?, totalEntries?, reportPath?, backupLocations?, rollback?, error?, rollbackErrors?, rolledBack? }`。
 */
export async function migrateIdeDataDir(options = {}) {
  const ops = { ...DEFAULT_OPS, ...(options.ops ?? {}) }
  const plan = inspectMigration({ ...options, ops })

  if (plan.status === 'refused') {
    return { ...plan, ok: false, status: 'refused' }
  }
  if (options.dryRun === true) {
    return { ...plan, ok: true, status: 'dry-run' }
  }
  if (plan.status === 'already-migrated' || plan.status === 'nothing-to-migrate') {
    return { ...plan, ok: true }
  }
  if (options.yes !== true) {
    if (typeof options.confirm !== 'function') {
      return {
        ...plan,
        ok: false,
        status: 'confirmation-required',
        message: '需要交互确认，或在非交互环境显式传入 --yes。',
      }
    }
    const approved = await options.confirm(plan)
    if (approved !== true) {
      return { ...plan, ok: false, status: 'cancelled', message: '已取消，未做任何改动。' }
    }
  }

  const stamp = new Date().toISOString().replace(/[-:.TZ]/gu, '')
  const completed = []
  const migrated = []
  try {
    for (const item of plan.pending) {
      const moved = moveItem(ops, item, { stamp, forceCopy: options.forceCopy === true })
      completed.push({ item, rollback: moved.rollback })
      migrated.push({
        kind: item.kind,
        label: item.label,
        from: item.from,
        to: item.to,
        method: moved.method,
        bytes: moved.bytes,
        entries: moved.entries,
        backup: moved.backup,
      })
    }
  } catch (error) {
    const rollbackErrors = []
    for (const done of [...completed].reverse()) {
      try {
        done.rollback()
      } catch (rollbackError) {
        rollbackErrors.push(`${done.item.label}：${messageOf(rollbackError)}`)
      }
    }
    return {
      ...plan,
      ok: false,
      status: 'failed',
      error: messageOf(error),
      rolledBack: rollbackErrors.length === 0,
      rollbackErrors,
      items: migrated,
    }
  }

  const totalBytes = migrated.reduce((sum, item) => sum + item.bytes, 0)
  const totalEntries = migrated.reduce((sum, item) => sum + item.entries, 0)
  const rollback = rollbackCommandsOf(migrated)
  const backupLocations = migrated.filter((item) => item.backup !== null).map((item) => item.backup)
  const report = {
    version: 1,
    migratedAt: new Date().toISOString(),
    from: plan.from,
    to: plan.to,
    items: migrated,
    skipped: plan.items
      .filter((item) => item.action === 'skip')
      .map(({ kind, label, from, to, sourceExists, destExists }) => ({ kind, label, from, to, sourceExists, destExists })),
    totalBytes,
    totalEntries,
    backupLocations,
    rollback,
    note: '回滚前请先退出正在运行的 DSH / IDE 进程；本摘要只反映最近一次迁移。',
  }
  let reportPath = null
  let reportError
  try {
    ops.mkdirSync(plan.to, { recursive: true })
    reportPath = join(plan.to, MIGRATION_REPORT_NAME)
    ops.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  } catch (error) {
    reportError = messageOf(error)
  }
  return {
    ...plan,
    ok: true,
    status: 'migrated',
    items: migrated,
    totalBytes,
    totalEntries,
    backupLocations,
    rollback,
    report,
    reportPath,
    ...(reportError === undefined ? {} : { reportError }),
  }
}

/** 解析 CLI 参数；未知参数抛错（由 main 转成用法错误）。 */
export function parseArgs(argv) {
  const args = { from: undefined, to: undefined, dryRun: false, yes: false, help: false, forceCopy: false }
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index]
    if (raw === '--help' || raw === '-h') {
      args.help = true
      continue
    }
    if (raw === '--dry-run' || raw === '--check') {
      args.dryRun = true
      continue
    }
    if (raw === '--yes' || raw === '-y') {
      args.yes = true
      continue
    }
    if (raw === '--force-copy') {
      args.forceCopy = true
      continue
    }
    if (raw === '--from' || raw === '--to') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('-')) throw new Error(`${raw} 需要一个目录参数`)
      args[raw === '--from' ? 'from' : 'to'] = value
      index += 1
      continue
    }
    if (raw.startsWith('--from=') || raw.startsWith('--to=')) {
      const equals = raw.indexOf('=')
      const value = raw.slice(equals + 1)
      if (value === '') throw new Error(`${raw.slice(0, equals)} 需要一个目录参数`)
      args[raw.startsWith('--from=') ? 'from' : 'to'] = value
      continue
    }
    throw new Error(`未知参数：${raw}`)
  }
  return args
}

/** 帮助文本。 */
export function helpText() {
  return [
    '用法: node scripts/migrate-ide-data-dir.mjs [选项]',
    '',
    '把 IDE 自有数据从旧根一次性迁到新根（ADR-0038）：',
    '  ~/.dsh/devtools                 → ~/.dsh/dshIDE',
    '  ~/.dsh/cache/jdtls              → <新根>/cache/jdtls',
    '  ~/.dsh/cache/devtools-dependencies → <新根>/cache/dependencies',
    '  ~/.dsh/cache/devtools-classpath → <新根>/cache/classpath',
    '只迁移存在的项；整棵树原样搬走（包含 v1 旧子目录），不合并、不覆盖非空目标。',
    '',
    '选项:',
    '  --from <dir>    旧 IDE 数据根（默认 ~/.dsh/devtools；旧缓存由 <from>/../cache 推导）',
    '  --to <dir>      新 IDE 数据根（默认 ~/.dsh/dshIDE；若设置了 DSH_IDE_HOME 则默认用它）',
    '  --dry-run       只预检并打印计划/统计，不改动任何文件（--check 同义）',
    '  --yes, -y       跳过交互确认（非交互环境必须加；仍会打印“先退出 DSH”的警告）',
    '  --force-copy    强制走跨盘“复制→校验→改名备份→落位”路径（排障/测试用）',
    '  -h, --help      显示本帮助',
    '',
    '退出码: 0 = 成功/无需迁移/预检通过；1 = 拒绝、冲突、失败或取消；2 = 用法错误。',
    '安全: 同盘用 renameSync 原子移动；跨盘复制后校验条目数/字节数/路径清单，失败会清理',
    '临时目录并回滚本次已完成的条目。跨盘备份默认保留，摘要与回滚命令写在',
    '<新根>/migration-report.json 并打印在结尾。',
    '',
    '示例:',
    '  node scripts/migrate-ide-data-dir.mjs --dry-run',
    '  node scripts/migrate-ide-data-dir.mjs --yes',
    '  node scripts/migrate-ide-data-dir.mjs --from /tmp/old --to /tmp/new --yes',
  ].join('\n')
}

/** 打印预检计划。 */
function printPlan(stream, plan) {
  const lines = []
  lines.push('迁移计划：')
  lines.push(`  源:   ${plan.from}`)
  lines.push(`  目标: ${plan.to}`)
  for (const item of plan.items) {
    if (item.action === 'move') {
      lines.push(`  • ${item.label}: ${item.from} → ${item.to}`)
      lines.push(`    ${String(item.entries)} 个条目，${String(item.bytes)} 字节${item.targetWasEmptyDir === true ? '（目标为空目录，将替换）' : ''}`)
    } else if (item.sourceExists && item.targetWasEmptyDir) {
      lines.push(`  • ${item.label}: ${item.from} → ${item.to}（目标为空目录）`)
    } else if (!item.sourceExists && item.destExists) {
      lines.push(`  • ${item.label}: 源不存在，目标已有内容 → 跳过（可能已迁移）`)
    }
  }
  if (plan.pending.length > 0) {
    lines.push(`  合计: ${String(plan.pending.length)} 项，${String(plan.totalEntries)} 个条目，${String(plan.totalBytes)} 字节`)
  }
  for (const conflict of plan.conflicts) lines.push(`  ✗ ${conflict}`)
  if (plan.status === 'already-migrated') lines.push('  源已不存在而目标已有数据：看起来已经迁移过，无需操作。')
  if (plan.status === 'nothing-to-migrate') lines.push('  没有找到可迁移的旧数据目录或旧缓存，无需操作。')
  stream.write(`${lines.join('\n')}\n`)
}

/** 打印迁移成功摘要。 */
function printSummary(stream, result) {
  const lines = ['', '迁移完成：']
  for (const item of result.items) {
    const how = item.method === 'copy' ? '跨盘复制并校验' : '同盘原子移动'
    lines.push(`  ✓ ${item.label}: ${item.from} → ${item.to}（${how}，${String(item.entries)} 个条目，${String(item.bytes)} 字节）`)
    if (item.backup !== null) lines.push(`    源备份保留在: ${item.backup}`)
  }
  lines.push(`  合计: ${String(result.totalEntries)} 个条目，${String(result.totalBytes)} 字节`)
  if (result.reportPath !== null) {
    lines.push(`  迁移摘要: ${result.reportPath}`)
  } else {
    lines.push(`  ⚠ 数据已迁移，但写迁移摘要失败: ${result.reportError ?? '未知原因'}`)
  }
  if (result.backupLocations.length > 0) {
    lines.push('  跨盘备份已保留；确认新版 DSH 使用正常后可自行删除上述备份目录。')
  }
  lines.push('  回滚方法（请先退出正在运行的 DSH / IDE 进程；按从新到旧的顺序执行）：')
  if (result.rollback.length === 0) lines.push('    （没有需要回滚的条目）')
  for (const command of result.rollback) lines.push(`    ${command}`)
  stream.write(`${lines.join('\n')}\n`)
}

/** 非交互/交互环境的默认确认提示。 */
async function askForConfirmation(stdin, stdout) {
  const rl = createInterface({ input: stdin, output: stdout })
  try {
    const answer = await rl.question('确认迁移？输入 yes 继续，其他任意输入取消: ')
    return answer.trim().toLowerCase() === 'yes'
  } finally {
    rl.close()
  }
}

/**
 * CLI 入口。`io` 仅用于测试注入（默认读 process）。
 * @param argv - 参数数组（不含 node / 脚本路径）。
 * @param io - `{ env?, home?, stdout?, stderr?, stdin?, isTTY?, confirm? }`。
 * @returns 进程退出码（0 / 1 / 2）。
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const env = io.env ?? process.env
  const home = io.home ?? homedir()
  const stdout = io.stdout ?? process.stdout
  const stderr = io.stderr ?? process.stderr
  const stdin = io.stdin ?? process.stdin
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    stderr.write(`✗ ${messageOf(error)}\n\n${helpText()}\n`)
    return 2
  }
  if (args.help) {
    stdout.write(`${helpText()}\n`)
    return 0
  }
  const options = {
    ...resolveMigrationPaths({ from: args.from, to: args.to, env, home }),
    dryRun: args.dryRun,
    yes: args.yes,
    forceCopy: args.forceCopy,
  }
  const plan = inspectMigration(options)
  if (args.dryRun) {
    stdout.write('dry-run：只预检并打印计划，不会改动任何文件。\n')
    printPlan(stdout, plan)
    return plan.status === 'refused' ? 1 : 0
  }
  if (plan.status === 'refused') {
    printPlan(stdout, plan)
    return 1
  }
  if (plan.status === 'already-migrated' || plan.status === 'nothing-to-migrate') {
    printPlan(stdout, plan)
    return 0
  }

  printPlan(stdout, plan)
  stdout.write(
    '\n⚠ 请先退出正在运行的 DSH / IDE（dsh web、终端里的 IDE 插件等），迁移期间它们可能继续写旧目录或占用文件。\n',
  )
  if (!args.yes) {
    const interactive = io.isTTY ?? stdin.isTTY === true
    if (!interactive) {
      stderr.write('非交互环境默认拒绝迁移：请确认已退出 DSH 后加上 --yes 重新运行。未做任何改动。\n')
      return 1
    }
    let approved
    try {
      approved = await (io.confirm ?? (() => askForConfirmation(stdin, stdout)))()
    } catch (error) {
      stderr.write(`✗ 读取确认失败：${messageOf(error)}\n未做任何改动。\n`)
      return 1
    }
    if (approved !== true) {
      stdout.write('已取消，未做任何改动。\n')
      return 1
    }
  }
  const result = await migrateIdeDataDir({ ...options, yes: true })
  if (!result.ok) {
    stderr.write(`\n✗ 迁移失败：${result.error ?? result.message ?? result.status}\n`)
    if (result.status === 'failed') {
      stderr.write(
        result.rolledBack === true
          ? '已回滚本次已完成的条目，源数据保持/恢复在原位。\n'
          : `回滚过程中出现问题：\n${(result.rollbackErrors ?? []).map((line) => `  - ${line}`).join('\n')}\n请按上面的源/备份路径人工恢复。\n`,
      )
    }
    return 1
  }
  printSummary(stdout, result)
  return 0
}

const isMain =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      process.stderr.write(`✗ 迁移脚本异常：${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
      process.exitCode = 1
    },
  )
}
