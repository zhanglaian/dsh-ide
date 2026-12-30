// `devtoolsGradle` 命名空间的「客户端描述符 ↔ host @Remote」一一对应回归（票 03）。
//
// 手写描述符的失败方式全是静默的：
//   · 少一个描述符 → 面板里点下去"端点不存在"；
//   · 参数名/个数对不上 → `prepareInvocation` 按参数表装配，参数被静默丢掉；
//   · 取消标记漏了 → 依赖解析跑几十秒时 Reload 停不下来。
//
// 通用规则在仓库根 `test/remote-parity.mjs`（组件包共用），这里只传坐标 + 钉住
// 本票独有的两条取消端点。
import assert from 'node:assert/strict'
import test from 'node:test'
import { registerParityTests } from '../../../../../test/remote-parity.mjs'

const { host, client } = registerParityTests(
  {
    dir: 'dsh-ide-build-gradle',
    descriptorName: 'gradleDescriptor',
    namespace: 'devtoolsGradle',
    minMethods: 10,
  },
  assert,
  test,
)

test('票 03/09：Gradle 端点两边齐（detect / model / dependencies / run / install / reveal / resolve / offline×2 / daemon）', () => {
  for (const name of [
    'gradleDetect',
    'gradleModel',
    'gradleDependencies',
    'gradleRun',
    'gradleInstall',
    'gradleReveal',
    'gradleResolve',
    'gradleOffline',
    'gradleOfflineSet',
    'gradleDaemon',
  ]) {
    assert.ok(host.has(name), `host 侧没有 ${name}`)
    assert.ok(client.has(name), `客户端没有 ${name} 的描述符`)
  }
  assert.equal(client.get('gradleDependencies').cancellation, true, '依赖解析必须可取消')
  assert.equal(client.get('gradleInstall').cancellation, true, '下载安装必须可取消')
  assert.deepEqual(client.get('gradleModel').wires, ['workspaceFileScope', 'refresh'])
  assert.deepEqual(client.get('gradleDependencies').wires, ['workspaceFileScope', 'projectPath', 'configuration'])
  assert.deepEqual(client.get('gradleRun').wires, ['workspaceFileScope', 'request'])
  assert.deepEqual(client.get('gradleReveal').wires, ['workspaceFileScope', 'projectDir', 'coordinates'])
  assert.deepEqual(client.get('gradleOfflineSet').wires, ['workspaceFileScope', 'offline'])
  assert.deepEqual(client.get('gradleDaemon').wires, ['workspaceFileScope', 'action'])
})
