/**
 * `ide-home`：IDE 数据根 / 缓存根的纯路径规则测试。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-shared test`（会先 build）。
 * 不读写真实 home；只用注入的 home 与环境变量快照。
 */
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  IDE_HOME_ENV,
  defaultIdeCacheDir,
  defaultIdeHomeDir,
  ideCacheDirOf,
  ideHomeDirOf,
} from '../lib/ide-home.js'

test('环境变量名固定为 DSH_IDE_HOME', () => {
  assert.equal(IDE_HOME_ENV, 'DSH_IDE_HOME')
})

test('默认数据根：<home>/.dsh/dshIDE（注入 home，不受进程环境干扰）', () => {
  assert.equal(ideHomeDirOf('/home/u', {}), '/home/u/.dsh/dshIDE')
  assert.equal(ideHomeDirOf('/home/u/', {}), '/home/u/.dsh/dshIDE', '尾斜杠归一')
  assert.equal(ideHomeDirOf('/home/u', { DSH_HOME: '/other', DSH_IDE_HOME: '   ' }), '/home/u/.dsh/dshIDE', '空白覆盖 = 默认')
  assert.equal(ideHomeDirOf('/home/u', { HOME: '/env/home' }), '/home/u/.dsh/dshIDE', '只看注入的 home，不读别的 env')
})

test('DSH_IDE_HOME 覆盖：trim 后按给定值使用（绝对 / 相对 / 带空格）', () => {
  assert.equal(ideHomeDirOf('/home/u', { DSH_IDE_HOME: '  /data/ide-home  ' }), '/data/ide-home')
  assert.equal(ideHomeDirOf('/home/u', { DSH_IDE_HOME: 'relative/ide' }), 'relative/ide', '相对路径不改写成绝对路径')
  assert.equal(ideHomeDirOf('/home/u', { DSH_IDE_HOME: '/data/ide home' }), '/data/ide home')
})

test('缓存根：<IDE 数据根>/cache，并随 DSH_IDE_HOME 走', () => {
  assert.equal(ideCacheDirOf('/home/u', {}), join('/home/u', '.dsh', 'dshIDE', 'cache'))
  assert.equal(ideCacheDirOf('/home/u', { DSH_IDE_HOME: ' /data/ide ' }), join('/data/ide', 'cache'))
})

test('defaultIdeHomeDir / defaultIdeCacheDir：缺省用 os.homedir()，有覆盖时不去拼 home', () => {
  assert.equal(defaultIdeHomeDir({}), join(homedir(), '.dsh', 'dshIDE'))
  assert.equal(defaultIdeCacheDir({}), join(homedir(), '.dsh', 'dshIDE', 'cache'))
  assert.equal(defaultIdeHomeDir({ DSH_IDE_HOME: ' /custom/ide ' }), '/custom/ide')
  assert.equal(defaultIdeCacheDir({ DSH_IDE_HOME: ' /custom/ide ' }), join('/custom/ide', 'cache'))
})
