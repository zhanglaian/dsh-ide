// git 命名空间的「描述符 ↔ host 方法」一一对应回归。
//
// git 的客户端半是**手写**的（不像 session controller 那样由工具生成），所以
// 「host 加了 `@Remote` 方法、客户端忘了描述符」不会有任何编译期报错 ——
// 只在浏览器里点下去那一刻变成"端点不存在"。反过来更阴：描述符多了 / 参数个数
// 对不上，参数会被**静默丢掉或错位**（`prepareInvocation` 按参数表装配实参），
// 表现是"点了没反应"或"改错仓库"，而日志里一句错话都没有。
//
// 通用规则（一一对应 / 参数个数 / wire 名 / endpoint / cancellation / 流式标记）
// 在 `test/remote-parity.mjs` 里 —— 三个组件包共用同一份实现，这里只留 git 特有的。
import assert from 'node:assert/strict'
import test from 'node:test'
import { registerParityTests } from './remote-parity.mjs'

const { host, client } = registerParityTests(
  {
    dir: 'dsh-ide-git',
    descriptorName: 'gitDescriptor',
    namespace: 'git',
    minMethods: 40,
  },
  assert,
  test,
)

test('AI 写提交信息那几个端点真的挂上了（这是用户点名要的功能）', () => {
  for (const name of [
    'commitMessageSettings',
    'commitMessageCatalog',
    'commitMessageReasoning',
    'saveCommitMessageSettings',
    'generateCommitMessage',
  ]) {
    assert.ok(host.has(name), `host 侧没有 ${name}`)
    assert.ok(client.has(name), `客户端没有 ${name} 的描述符`)
  }
  // 生成走传输取消：设置页里点一次生成可能要几秒，用户关掉面板时必须能掐断。
  assert.equal(client.get('generateCommitMessage').cancellation, true)
  assert.equal(host.get('generateCommitMessage').params.length, 4)
  // 查推理等级也是"用户改了模型名 → 上一次查询作废"，所以同样要取消。
  assert.equal(client.get('commitMessageReasoning').cancellation, true)
  assert.equal(host.get('commitMessageReasoning').params.length, 2)
})
