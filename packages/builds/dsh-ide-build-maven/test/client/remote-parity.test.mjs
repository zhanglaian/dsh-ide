// `devtoolsMaven` 命名空间的「客户端描述符 ↔ host @Remote」一一对应回归（票 14）。
//
// Maven 端点从 core（`runs`）搬进本包后，**两边必须一起搬**：
//   · 少一个描述符 → 面板里点展开依赖/双击 phase 时"端点不存在"；
//   · 参数名/个数对不上 → `prepareInvocation` 按参数表装配，参数被静默丢掉；
//   · 取消标记漏了 → dependency:tree 跑十几秒时取消不生效。
//
// 通用规则在仓库根 `test/remote-parity.mjs`（组件包共用），这里只传坐标。
import assert from 'node:assert/strict'
import test from 'node:test'
import { registerParityTests } from '../../../../../test/remote-parity.mjs'

const { host, client } = registerParityTests(
  {
    dir: 'dsh-ide-build-maven',
    descriptorName: 'mavenDescriptor',
    namespace: 'devtoolsMaven',
    minMethods: 3,
  },
  assert,
  test,
)

test('票 14/15/09：Maven 端点两边齐（含面板 gate 的 mavenDetect）', () => {
  for (const name of ['mavenDetect', 'mavenTree', 'mavenDependencies', 'mavenRun', 'mavenExecutions', 'mavenCancel', 'mavenEffectivePom', 'mavenProfiles', 'mavenProfilesSave', 'mavenDependencyPom', 'mavenDownload']) {
    assert.ok(host.has(name), `host 侧没有 ${name}`)
    assert.ok(client.has(name), `客户端没有 ${name} 的描述符`)
  }
  assert.equal(client.get('mavenDependencies').cancellation, true, 'dependency:tree 必须可取消')
  assert.deepEqual(client.get('mavenRun').wires, ['workspaceFileScope', 'moduleDir', 'goals', 'profiles'])
  assert.deepEqual(client.get('mavenCancel').wires, ['workspaceFileScope', 'runId'])
  assert.equal(client.get('mavenEffectivePom').cancellation, true, 'effective-pom 可能跑几秒，要能取消')
})
