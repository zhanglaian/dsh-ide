/**
 * **命令行可复制展示**（run-failure-and-diagnostics 票 08）。
 *
 * 这个 helper 是「控制台文本 / 复制命令 / 构建日志块 / 外部检查展示」的**唯一**
 * 实现：引号判据与超长截断口径一变，所有消费方一起变。测试钉住三件事：
 *
 * 1. 含空白 / 引号的参数加双引号（复制到终端里才不会被拆成两个参数）；
 * 2. 普通参数原样（不制造多余引号）；
 * 3. 超长时截中间、留两头（用户仍能看出命令怎么开始、跑的是什么目标）。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-shared test`
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { COMMAND_LABEL_MAX_CHARS, commandLabelOf } from '../lib/command-line.js'

test('★ 含空白 / 引号的参数加双引号；普通参数原样', () => {
  assert.equal(commandLabelOf(['tool', '-Dx=a b', 'compile']), 'tool "-Dx=a b" compile')
  assert.equal(commandLabelOf(['tool', '-Pfoo=bar']), 'tool -Pfoo=bar')
  assert.equal(commandLabelOf(['cmd', "it's", 'x']), 'cmd "it\'s" x', '单引号也要包起来')
  assert.equal(commandLabelOf(['cmd', 'say "hi"']), 'cmd "say "hi""', '双引号参数包起来（展示用途，不做 shell 转义）')
})

test('★ 空 argv → 空串；单个参数原样', () => {
  assert.equal(commandLabelOf([]), '')
  assert.equal(commandLabelOf(['./gradlew']), './gradlew')
})

test('★ 超长命令截中间留两头（上限与构建工具日志块同一口径）', () => {
  const label = commandLabelOf(['tool', 'x'.repeat(4_000), 'compile'])
  assert.ok(label.length <= COMMAND_LABEL_MAX_CHARS, `超长命令必须截到 ${String(COMMAND_LABEL_MAX_CHARS)} 字符内`)
  assert.match(label, /^tool x/u, '留开头（能看出跑的是什么命令）')
  assert.match(label, /compile$/u, '留结尾（能看出跑的是什么目标）')
  assert.match(label, / … /u, '中间用省略号标记')
})
