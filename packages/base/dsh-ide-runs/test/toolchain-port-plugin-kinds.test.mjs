// 票 10 回归：核心端口对 node 等插件工具链的兜底（B1 根因）。
//
// 真机事故：`resolve('node')` 只走核心工作区解析，而核心只播种 JDK；Node 规格
// 已注册却永远解析不到 → `node.runtime` 恒 missing。这里钉住：核心解析不到时，
// 端口必须回退到注册规格的 resolve，并补版本。
//
// ★ toolchain-explicit 票 05/06：端口只剩 `resolve`（候选枚举已删）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createToolchainPort } from '../lib/launch/toolchain-port.js'

/** 假 fs（本用例不读文件；端口只把 fs 透传给规格）。 */
const fakeFs = { resolve: async (p) => p, stat: async () => undefined, readText: async () => '', listDir: async () => [] }

/** 假 Node 规格。 */
const nodeSpec = {
  kind: 'node',
  label: 'Node.js',
  normalizePath: (raw) => raw,
  probeVersion: async (path) => (path === '/spec/node/bin/node' ? '24.22.0' : undefined),
  resolve: async () => ({ path: '/spec/node/bin/node', source: 'global' }),
  envOf: (_resolved, base) => ({ ...base }),
}

test('设备端口：node 核心解析不到时回退注册规格，并补 probeVersion', async () => {
  const port = createToolchainPort({
    fs: fakeFs,
    root: '/w',
    platform: 'linux',
    global: {},
    specs: [nodeSpec],
  })
  assert.deepEqual(await port.resolve('node'), { path: '/spec/node/bin/node', source: 'global', version: '24.22.0' })
  assert.deepEqual(Object.keys(port).sort(), ['resolve'], '端口只剩 resolve（票 06：候选枚举已删）')
})

test('设备端口：没有注册规格 → node 仍返回 undefined（合法降级）', async () => {
  const port = createToolchainPort({
    fs: fakeFs,
    root: '/w',
    platform: 'linux',
    global: {},
    specs: [],
  })
  assert.equal(await port.resolve('node'), undefined)
})
