// 废弃包归档命令的回归：帮助可用、dry-run 可做引用检查、活跃引用会拒绝。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ROOT } from './packages.mjs'

const SCRIPT = new URL('../scripts/deprecate-package.mjs', import.meta.url)

/** 跑一次命令。 */
function run(args) {
  return spawnSync(process.execPath, [fileURLToPath(SCRIPT), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
  })
}

test('archive --help 打出用法', () => {
  const result = run(['--help'])
  assert.equal(result.status, 0)
  assert.match(result.stdout, /pnpm archive/u)
  assert.match(result.stdout, /--dry-run/u)
})

test('archive --dry-run 不移动文件，并报告目标路径', () => {
  const result = run(['dsh-ide-lang-vue', '--reason', '测试', '--dry-run'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /dry-run/u)
  assert.match(result.stdout, /deprecated\/dsh-ide-lang-vue/u)
})

test('archive 在有活跃依赖时拒绝移动', () => {
  const result = run(['dsh-ide-files', '--reason', '测试'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /仍被活跃组合引用/u)
  assert.match(result.stderr, /dsh-ide\/package\.json/u)
})
