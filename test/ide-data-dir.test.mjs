// IDE 数据目录迁移（scripts/migrate-ide-data-dir.mjs）回归。
//
// 所有用例都在 mkdtemp 临时 home 下工作，不读写真实 `~/.dsh`；跨盘路径通过
// `forceCopy` 或注入失败模拟（`--from/--to` 指向临时目录），不依赖真实磁盘布局。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  MIGRATION_REPORT_NAME,
  inspectMigration,
  migrateIdeDataDir,
  migrationItemsOf,
  resolveMigrationPaths,
} from '../scripts/migrate-ide-data-dir.mjs'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'migrate-ide-data-dir.mjs')

/** 建一个临时 home，并在用例结束时清掉。 */
function tempHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ide-migrate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 写文件（自动建父目录）。 */
function write(path, content) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

/** 临时 home 下的 `{ from, to, oldCache }`。 */
function layoutOf(home) {
  const { from, to } = resolveMigrationPaths({ env: {}, home })
  return { from, to, oldCache: join(home, '.dsh', 'cache') }
}

test('resolver：默认 ~/.dsh/devtools → ~/.dsh/dshIDE；DSH_IDE_HOME 覆盖；--from/--to 优先', () => {
  assert.deepEqual(resolveMigrationPaths({ env: {}, home: '/home/u' }), {
    from: '/home/u/.dsh/devtools',
    to: '/home/u/.dsh/dshIDE',
  })
  assert.equal(resolveMigrationPaths({ env: { DSH_IDE_HOME: '  /data/ide  ' }, home: '/home/u' }).to, '/data/ide')
  assert.equal(resolveMigrationPaths({ env: { DSH_IDE_HOME: '   ' }, home: '/home/u' }).to, '/home/u/.dsh/dshIDE')
  assert.equal(resolveMigrationPaths({ env: { DSH_IDE_HOME: 'relative/ide' }, home: '/home/u' }).to, join(process.cwd(), 'relative/ide'))
  assert.deepEqual(
    resolveMigrationPaths({ from: '/tmp/old', to: '/tmp/new', env: { DSH_IDE_HOME: '/ignored' }, home: '/home/u' }),
    { from: '/tmp/old', to: '/tmp/new' },
  )
})

test('目录映射：主根整体移动，旧缓存进入 <新根>/cache 且 dependencies/classpath 改名', () => {
  const items = migrationItemsOf({ from: '/home/u/.dsh/devtools', to: '/home/u/.dsh/dshIDE' })
  assert.deepEqual(
    items.map((item) => [item.kind, item.from, item.to]),
    [
      ['ide-home', '/home/u/.dsh/devtools', '/home/u/.dsh/dshIDE'],
      ['cache-jdtls', '/home/u/.dsh/cache/jdtls', '/home/u/.dsh/dshIDE/cache/jdtls'],
      ['cache-dependencies', '/home/u/.dsh/cache/devtools-dependencies', '/home/u/.dsh/dshIDE/cache/dependencies'],
      ['cache-classpath', '/home/u/.dsh/cache/devtools-classpath', '/home/u/.dsh/dshIDE/cache/classpath'],
    ],
  )
})

test('迁移成功：整树（含 v1 旧子目录/软链/空目录）+ 三项缓存搬走，写摘要，重跑幂等', async (t) => {
  const home = tempHome(t)
  const { from, to, oldCache } = layoutOf(home)
  write(join(from, 'settings.json'), '{"version":1}\n')
  write(join(from, 'language-servers', 'java', '1.0', 'plugins', 'a.jar'), 'jar')
  write(join(from, 'jdtls', 'legacy', 'marker'), 'old-jdtls')
  write(join(from, 'language-services', 'node_modules', 'x.js'), 'x')
  mkdirSync(join(from, 'empty-dir'), { recursive: true })
  symlinkSync('settings.json', join(from, 'settings-link'))
  write(join(oldCache, 'jdtls', 'ws_1', 'index'), 'idx')
  write(join(oldCache, 'devtools-dependencies', 'dep.json'), '{}')
  write(join(oldCache, 'devtools-classpath', 'cp.json'), '[]')
  write(join(oldCache, 'unrelated', 'keep.txt'), 'keep')

  const result = await migrateIdeDataDir({ from, to, env: {}, home, yes: true })
  assert.equal(result.ok, true, result.error)
  assert.equal(result.status, 'migrated')
  assert.equal(existsSync(from), false)
  assert.equal(readFileSync(join(to, 'settings.json'), 'utf8'), '{"version":1}\n')
  assert.equal(readFileSync(join(to, 'language-servers', 'java', '1.0', 'plugins', 'a.jar'), 'utf8'), 'jar')
  assert.equal(readFileSync(join(to, 'jdtls', 'legacy', 'marker'), 'utf8'), 'old-jdtls')
  assert.equal(readFileSync(join(to, 'language-services', 'node_modules', 'x.js'), 'utf8'), 'x')
  assert.equal(lstatSync(join(to, 'empty-dir')).isDirectory(), true)
  assert.equal(readlinkSync(join(to, 'settings-link')), 'settings.json')
  assert.equal(readFileSync(join(to, 'cache', 'jdtls', 'ws_1', 'index'), 'utf8'), 'idx')
  assert.equal(readFileSync(join(to, 'cache', 'dependencies', 'dep.json'), 'utf8'), '{}')
  assert.equal(readFileSync(join(to, 'cache', 'classpath', 'cp.json'), 'utf8'), '[]')
  assert.equal(existsSync(join(oldCache, 'jdtls')), false)
  assert.equal(existsSync(join(oldCache, 'devtools-dependencies')), false)
  assert.equal(existsSync(join(oldCache, 'devtools-classpath')), false)
  assert.equal(readFileSync(join(oldCache, 'unrelated', 'keep.txt'), 'utf8'), 'keep', '非 IDE 缓存不动')

  assert.equal(result.items.length, 4)
  assert.ok(result.items.every((item) => item.method === 'rename'), '同盘走原子 rename')
  assert.equal(result.backupLocations.length, 0)
  assert.ok(result.totalBytes > 0 && result.totalEntries > 0)

  const report = JSON.parse(readFileSync(join(to, MIGRATION_REPORT_NAME), 'utf8'))
  assert.equal(report.from, from)
  assert.equal(report.to, to)
  assert.deepEqual(
    report.items.map((item) => item.kind),
    ['ide-home', 'cache-jdtls', 'cache-dependencies', 'cache-classpath'],
  )
  assert.equal(report.totalBytes, result.totalBytes)
  assert.equal(report.totalEntries, result.totalEntries)
  assert.equal(report.rollback.length, 4)
  assert.ok(report.rollback.some((line) => line.includes(from)))
  assert.equal(result.reportPath, join(to, MIGRATION_REPORT_NAME))

  const again = await migrateIdeDataDir({ from, to, env: {}, home, yes: true })
  assert.equal(again.ok, true)
  assert.equal(again.status, 'already-migrated')
  assert.equal(readFileSync(join(to, 'settings.json'), 'utf8'), '{"version":1}\n')
  assert.equal(existsSync(from), false)
})

test('目标已存在且非空：拒绝并解释，两边都不动；空目标目录允许替换', async (t) => {
  const home = tempHome(t)
  const { from, to } = layoutOf(home)
  write(join(from, 'a.txt'), 'A')
  write(join(to, 'existing.txt'), 'E')

  const refused = await migrateIdeDataDir({ from, to, env: {}, home, yes: true })
  assert.equal(refused.ok, false)
  assert.equal(refused.status, 'refused')
  assert.ok(refused.conflicts.some((line) => line.includes('已存在且非空')))
  assert.equal(readFileSync(join(from, 'a.txt'), 'utf8'), 'A')
  assert.equal(readFileSync(join(to, 'existing.txt'), 'utf8'), 'E')
  assert.equal(existsSync(join(to, 'a.txt')), false)

  const home2 = tempHome(t)
  const second = layoutOf(home2)
  write(join(second.from, 'a.txt'), 'A')
  mkdirSync(second.to, { recursive: true })
  const ok = await migrateIdeDataDir({ from: second.from, to: second.to, env: {}, home: home2, yes: true })
  assert.equal(ok.ok, true, ok.error)
  assert.equal(ok.status, 'migrated')
  assert.equal(readFileSync(join(second.to, 'a.txt'), 'utf8'), 'A')
  assert.equal(existsSync(second.from), false)
})

test('dry-run 不改文件；缺 --yes/confirm 默认拒绝，confirm=false 取消，confirm=true 才执行', async (t) => {
  const home = tempHome(t)
  const { from, to } = layoutOf(home)
  write(join(from, 'a.txt'), 'A')

  const dry = await migrateIdeDataDir({ from, to, env: {}, home, dryRun: true })
  assert.equal(dry.ok, true)
  assert.equal(dry.status, 'dry-run')
  assert.equal(dry.pending.length, 1)
  assert.ok(dry.totalBytes > 0)
  assert.equal(existsSync(from), true)
  assert.equal(existsSync(to), false)

  const unconfirmed = await migrateIdeDataDir({ from, to, env: {}, home })
  assert.equal(unconfirmed.ok, false)
  assert.equal(unconfirmed.status, 'confirmation-required')
  assert.equal(existsSync(from), true)
  assert.equal(existsSync(to), false)

  const cancelled = await migrateIdeDataDir({ from, to, env: {}, home, confirm: async () => false })
  assert.equal(cancelled.ok, false)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(existsSync(from), true)
  assert.equal(existsSync(to), false)

  const confirmed = await migrateIdeDataDir({ from, to, env: {}, home, confirm: async () => true })
  assert.equal(confirmed.ok, true, confirmed.error)
  assert.equal(confirmed.status, 'migrated')
  assert.equal(existsSync(from), false)
})

test('迁移中途失败：回滚已完成的条目，源恢复原位，目标与摘要不残留', async (t) => {
  const home = tempHome(t)
  const { from, to, oldCache } = layoutOf(home)
  write(join(from, 'a.txt'), 'A')
  write(join(oldCache, 'jdtls', 'ws', 'index'), 'idx')
  const failingSource = join(oldCache, 'jdtls')
  let failed = false
  const ops = {
    renameSync(source, destination) {
      if (!failed && source === failingSource) {
        failed = true
        const error = new Error('simulated cache move failure')
        error.code = 'EIO'
        throw error
      }
      return renameSync(source, destination)
    },
  }
  const result = await migrateIdeDataDir({ from, to, env: {}, home, yes: true, ops })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'failed')
  assert.equal(result.rolledBack, true)
  assert.equal(readFileSync(join(from, 'a.txt'), 'utf8'), 'A')
  assert.equal(existsSync(to), false)
  assert.equal(readFileSync(join(oldCache, 'jdtls', 'ws', 'index'), 'utf8'), 'idx')
  assert.equal(existsSync(join(to, MIGRATION_REPORT_NAME)), false)
})

test('跨盘路径（forceCopy）：复制校验、源备份保留、摘要记录备份与回滚命令', async (t) => {
  const home = tempHome(t)
  const { from, to, oldCache } = layoutOf(home)
  write(join(from, 'a.txt'), 'A'.repeat(1000))
  write(join(from, 'nested', 'b.bin'), Buffer.alloc(2048, 7))
  symlinkSync('a.txt', join(from, 'link'))
  write(join(oldCache, 'devtools-dependencies', 'd.json'), '{}')

  const result = await migrateIdeDataDir({ from, to, env: {}, home, yes: true, forceCopy: true })
  assert.equal(result.ok, true, result.error)
  assert.equal(result.status, 'migrated')
  assert.ok(result.items.every((item) => item.method === 'copy'))
  assert.ok(result.items.every((item) => typeof item.backup === 'string' && existsSync(item.backup)))
  const main = result.items.find((item) => item.kind === 'ide-home')
  assert.equal(readFileSync(join(main.backup, 'a.txt'), 'utf8'), 'A'.repeat(1000), '源备份可读')
  assert.equal(existsSync(from), false)
  assert.equal(readFileSync(join(to, 'a.txt'), 'utf8'), 'A'.repeat(1000))
  assert.equal(readFileSync(join(to, 'nested', 'b.bin')).length, 2048)
  assert.equal(readlinkSync(join(to, 'link')), 'a.txt')
  assert.equal(readFileSync(join(to, 'cache', 'dependencies', 'd.json'), 'utf8'), '{}')

  const report = JSON.parse(readFileSync(result.reportPath, 'utf8'))
  assert.deepEqual([...report.backupLocations].sort(), [...result.backupLocations].sort())
  assert.equal(report.backupLocations.length, 2)
  assert.ok(report.rollback.some((line) => line.includes('migration-backup-') && line.includes('rm -rf')))
  assert.deepEqual(
    readdirSync(join(home, '.dsh')).filter((name) => name.includes('.migrating-')),
    [],
    '临时目录清理干净',
  )
})

test('跨盘最终落位失败：从备份恢复源并清理临时目录/备份，不丢数据', async (t) => {
  const home = tempHome(t)
  const { from, to } = layoutOf(home)
  write(join(from, 'a.txt'), 'A')
  write(join(from, 'nested', 'b.txt'), 'B')
  let failed = false
  const ops = {
    renameSync(source, destination) {
      if (!failed && destination === to && source.includes('.migrating-')) {
        failed = true
        const error = new Error('simulated final rename failure')
        error.code = 'EIO'
        throw error
      }
      return renameSync(source, destination)
    },
  }
  const result = await migrateIdeDataDir({ from, to, env: {}, home, yes: true, forceCopy: true, ops })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'failed')
  assert.equal(result.rolledBack, true)
  assert.equal(readFileSync(join(from, 'a.txt'), 'utf8'), 'A')
  assert.equal(readFileSync(join(from, 'nested', 'b.txt'), 'utf8'), 'B')
  assert.equal(existsSync(to), false)
  assert.equal(existsSync(join(to, MIGRATION_REPORT_NAME)), false)
  const entries = readdirSync(join(home, '.dsh'))
  assert.equal(entries.some((name) => name.includes('.migrating-')), false, '临时目录已清理')
  assert.equal(entries.some((name) => name.includes('.migration-backup-')), false, '失败后备份已恢复为源')
})

test('inspectMigration 只读：报告计划、拒绝冲突且不建目录', (t) => {
  const home = tempHome(t)
  const { from, to } = layoutOf(home)
  write(join(from, 'a.txt'), 'A')
  const plan = inspectMigration({ from, to, env: {}, home })
  assert.equal(plan.status, 'ready')
  assert.equal(plan.pending.length, 1)
  assert.equal(plan.conflicts.length, 0)
  assert.equal(existsSync(to), false)

  write(join(to, 'existing.txt'), 'E')
  const refused = inspectMigration({ from, to, env: {}, home })
  assert.equal(refused.status, 'refused')
  assert.ok(refused.conflicts.length > 0)
  assert.equal(readFileSync(join(from, 'a.txt'), 'utf8'), 'A')
})

test('旧树自带 cache/jdtls 且旧缓存也存在：预检拒绝冲突，不覆盖也不半迁移', async (t) => {
  const home = tempHome(t)
  const { from, to, oldCache } = layoutOf(home)
  write(join(from, 'cache', 'jdtls', 'own-marker'), 'own')
  write(join(oldCache, 'jdtls', 'legacy-marker'), 'legacy')
  const result = await migrateIdeDataDir({ from, to, env: {}, home, yes: true })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'refused')
  assert.ok(result.conflicts.some((line) => /cache[\\/]jdtls/u.test(line)))
  assert.equal(readFileSync(join(from, 'cache', 'jdtls', 'own-marker'), 'utf8'), 'own')
  assert.equal(readFileSync(join(oldCache, 'jdtls', 'legacy-marker'), 'utf8'), 'legacy')
  assert.equal(existsSync(to), false)
})

test('CLI：--help / --dry-run / 非交互无 --yes 拒绝 / --yes 执行 / 重跑幂等', (t) => {
  const cleanEnv = { ...process.env, DSH_IDE_HOME: '' }
  const help = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8', env: cleanEnv })
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /--dry-run/u)
  assert.match(help.stdout, /--yes/u)

  const home = tempHome(t)
  const { from, to } = layoutOf(home)
  write(join(from, 'a.txt'), 'A')

  const dry = spawnSync(process.execPath, [SCRIPT, '--dry-run', '--from', from, '--to', to], {
    encoding: 'utf8',
    env: cleanEnv,
  })
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /dry-run/u)
  assert.equal(existsSync(from), true)
  assert.equal(existsSync(to), false)

  const denied = spawnSync(process.execPath, [SCRIPT, '--from', from, '--to', to], {
    encoding: 'utf8',
    env: cleanEnv,
  })
  assert.equal(denied.status, 1)
  assert.match(denied.stderr, /--yes/u)
  assert.equal(existsSync(from), true)
  assert.equal(existsSync(to), false)

  const ran = spawnSync(process.execPath, [SCRIPT, '--yes', '--from', from, '--to', to], {
    encoding: 'utf8',
    env: cleanEnv,
  })
  assert.equal(ran.status, 0, ran.stderr)
  assert.match(ran.stdout, /迁移完成/u)
  assert.equal(existsSync(from), false)
  assert.equal(readFileSync(join(to, 'a.txt'), 'utf8'), 'A')
  assert.equal(existsSync(join(to, MIGRATION_REPORT_NAME)), true)

  const again = spawnSync(process.execPath, [SCRIPT, '--yes', '--from', from, '--to', to], {
    encoding: 'utf8',
    env: cleanEnv,
  })
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stdout, /无需操作|已经迁移/u)
  assert.equal(readFileSync(join(to, 'a.txt'), 'utf8'), 'A')
})
