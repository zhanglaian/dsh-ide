/**
 * `WorkspaceFileScope` 跨版本兼容的回归（DSH 0.4.0-alpha.2 起 roots 取代 workspaceRoot）。
 *
 * 宿主侧所有服务都通过这里的 `workspaceRootOf` 取工作区根；这里直接钉住
 * 新旧两种作用域形状都能拿到正确的根，且构造出的 scope 同时满足两边。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { workspaceFileScopeOf, workspaceRootOf } = await import('../lib/workspace-scope.js')

const SESSION_ID = 'sess-workspace-scope-1'

test('新版 scope（0.4.0-alpha.2+）：从 roots 绑定取本地工作区根', () => {
  const scope = {
    sessionId: SESSION_ID,
    roots: [{ host: { kind: 'local' }, rootDir: '/workspace/new-shape' }],
  }
  assert.equal(workspaceRootOf(scope), '/workspace/new-shape')
})

test('新版 scope：本机绑定优先于 exec-host 绑定', () => {
  const scope = {
    sessionId: SESSION_ID,
    roots: [
      { host: { kind: 'exec-host', id: 'remote-1' }, rootDir: '/remote/root' },
      { host: { kind: 'local' }, rootDir: '/local/root' },
    ],
  }
  assert.equal(workspaceRootOf(scope), '/local/root')
})

test('旧版 scope（<= 0.4.0-alpha.1）：退回 workspaceRoot 字段', () => {
  assert.equal(workspaceRootOf({ sessionId: SESSION_ID, workspaceRoot: '/workspace/legacy' }), '/workspace/legacy')
})

test('两种字段都缺席时抛错，而不是返回 undefined 让调用方在 fs 里炸', () => {
  assert.throws(() => workspaceRootOf({ sessionId: SESSION_ID }), /工作区根/u)
  assert.throws(() => workspaceRootOf({ sessionId: SESSION_ID, roots: [] }), /工作区根/u)
})

test('workspaceFileScopeOf 同时带 roots 与旧 workspaceRoot，且能被 workspaceRootOf 读回', () => {
  const scope = workspaceFileScopeOf(SESSION_ID, '/workspace/compat')
  assert.equal(scope.sessionId, SESSION_ID)
  assert.deepEqual(scope.roots, [{ host: { kind: 'local' }, rootDir: '/workspace/compat' }])
  assert.equal(scope.workspaceRoot, '/workspace/compat')
  assert.equal(workspaceRootOf(scope), '/workspace/compat')
})
