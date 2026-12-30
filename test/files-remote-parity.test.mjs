// `devtoolsFiles` 命名空间的「描述符 ↔ host 方法」一一对应回归。
//
// 解析逻辑在 `test/remote-parity.mjs`（和 git 共用）—— 三个组件包都是
// "手写客户端描述符 + host `@Remote`"这个形状，所以规则和实现都只该有一份。
//
// ⚠️ 这条测试守的是**最贵**的一类错：wire 名写错了，host 侧的
// `assertExactArguments` 会拒绝整个调用，而客户端只会看到"点了没反应"。
// 比如把 `pathsToRemove` 写成 `paths` —— 编译期一切正常，运行时删除按钮永远不动。
import assert from 'node:assert/strict'
import test from 'node:test'
import { registerParityTests } from './remote-parity.mjs'

const { host, client } = registerParityTests(
  {
    dir: 'dsh-ide-files',
    descriptorName: 'filesDescriptor',
    namespace: 'devtoolsFiles',
    // 只有 5 个方法 —— 但每一个都是"写操作"，错了就是数据问题。
    minMethods: 5,
  },
  assert,
  test,
)

test('写操作全在 Remote 上（不是裸 HTTP），读操作全在 workspaceFiles 上', () => {
  // ★ 这是本插件最重要的一条架构决策，所以有断言钉着。
  //
  // 写走 Typert Remote 的理由：网关白送 Host/Origin 围栏、参数校验、结构化错误码，
  // 而且 host 侧落盘用的是 `ctx.fs.writeText`（原子 + 版本守卫 + 沙箱围栏都在同一个
  // 临界区里）。自己搭一条可写的 HTTP 面等于把这三样重新实现一遍，还多一个洞。
  for (const name of ['writeText', 'createEntry', 'renameEntry', 'removeEntries']) {
    assert.ok(host.has(name), `host 侧没有 ${name}`)
    assert.ok(client.has(name), `客户端没有 ${name} 的描述符`)
  }
  // 而且写方法**必须**带工作区作用域参数：没有它，host 就得从别处猜 root。
  for (const name of ['writeText', 'createEntry', 'renameEntry', 'removeEntries']) {
    assert.equal(
      client.get(name).wires[0],
      'workspaceFileScope',
      `${name} 的第一个参数不是工作区作用域 —— root 会变成"从别处猜出来的"`,
    )
  }
})

test('writeText 的三态版本参数原样传下去（null / "*" / 版本号）', () => {
  const descriptor = client.get('writeText')
  assert.deepEqual(
    descriptor.wires,
    ['workspaceFileScope', 'path', 'content', 'expectedVersion'],
    'expectedVersion 丢了的话，并发改动会静默覆盖而不是报冲突',
  )
  assert.equal(descriptor.parameters, 4)
})

test('effectiveConfig 没有作用域参数（它是部署配置，和会话无关）', () => {
  assert.deepEqual(client.get('effectiveConfig').wires, [])
  assert.equal(client.get('effectiveConfig').parameters, 0)
})
