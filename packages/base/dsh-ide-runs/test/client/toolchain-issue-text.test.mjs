/**
 * 票 01 的客户端侧：把宿主的结构化缺口拼成**一行本地化原因**，并给出唯一出口
 * （打开设置里那一页）。宿主不拼人话，所以这里钉死 code → 文案的映射。
 *
 * 跑法：`npm test`（脚本先把 client 编译到 `.scratch/client/`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { openSettingsLabel, toolchainDisplayName, toolchainIssueTextOf } = await import(
  '../../.scratch/client/client/toolchain-issue-text.js'
)

/** 假 `t`：把键与参数原样拼出来，方便断言"用了哪条键、带了哪些参数"。 */
const t = (key, params) => `${key}(${JSON.stringify(params ?? {})})`

test('缺 JDK 且项目有要求：一行说清"没配 + 要求多少"', () => {
  assert.equal(
    toolchainIssueTextOf({ kind: 'jdk', code: 'toolchain.missing', expected: '21', fix: { kind: 'open-settings', section: 's' } }, t),
    'live.issueMissingRequired({"p1":"JDK","p2":"21"})',
  )
})

test('缺 JDK 且项目没要求：不硬塞一个"要求"', () => {
  assert.equal(
    toolchainIssueTextOf({ kind: 'jdk', code: 'toolchain.missing', fix: { kind: 'open-settings', section: 's' } }, t),
    'live.issueMissing({"p1":"JDK"})',
  )
})

test('路径无效：把用户填的那个值原样带出来', () => {
  assert.equal(
    toolchainIssueTextOf(
      { kind: 'jdk', code: 'toolchain.pathInvalid', found: '/opt/not-a-jdk', fix: { kind: 'open-settings', section: 's' } },
      t,
    ),
    'live.issuePathInvalid({"p1":"JDK","p2":"/opt/not-a-jdk"})',
  )
})

test('版本太低：要求与实际都给出来', () => {
  assert.equal(
    toolchainIssueTextOf(
      { kind: 'jdk', code: 'toolchain.versionMismatch', expected: '21', found: '17.0.9', fix: { kind: 'open-settings', section: 's' } },
      t,
    ),
    'live.issueVersionTooLow({"p1":"JDK","p2":"21","p3":"17.0.9"})',
  )
})

test('展示名：JDK / Node 用固定写法，其它按首字母大写；按钮文案固定一条键', () => {
  assert.equal(toolchainDisplayName('jdk'), 'JDK')
  assert.equal(toolchainDisplayName('node'), 'Node')
  assert.equal(toolchainDisplayName('maven'), 'Maven')
  assert.equal(openSettingsLabel(t), 'live.openEnvironmentSettings({})')
})
