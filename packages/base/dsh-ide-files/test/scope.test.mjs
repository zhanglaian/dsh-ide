// 会话工作区 scope 解析的兼容回归（DSH 0.3 / 0.2.2）。
//
// 0.3 起有效工作目录来自 workingDirectory projection / sandboxPolicy，平台
// 把同一套 lookup 暴露成 `workspaceFiles.scopeOf(sessionId, signal?)`；裸 HTTP
// 路由必须优先复用它，否则会话中途换了目录后，文件路由仍指回 header.cwd。
// 0.2.2 的 workspaceFiles 没有 scopeOf，才允许回退到本地那套
// sessions → sessionPersistence → header.cwd ?? sandboxPolicy.workspaceRoot 逻辑。
//
// 路由层的集成回归（旧 API 回退路径）在 routes.test.mjs；这里钉住解析本身。
import assert from 'node:assert/strict'
import test from 'node:test'

const { resolveScope } = await import('../lib/scope.js')
const { resolveWorkspace } = await import('../lib/guard.js')

const SESSION_ID = 'sess-scope-1'
const HEADER_ROOT = '/header/original'
const DEPLOYMENT_ROOT = '/deployment/root'

/** 旧 API 回退路径现在也会补上新版 roots 绑定（同时保留 workspaceRoot）。 */
function fallbackScope(rootDir) {
  return { sessionId: SESSION_ID, roots: [{ host: { kind: 'local' }, rootDir }], workspaceRoot: rootDir }
}

/**
 * 造一个只包含 resolveScope 会碰到的服务的最小 ctx。
 *
 * @param options - workspaceFiles / live header / stored header 的可选替身。
 * @returns `{ ctx, calls }`，calls 记录旧逻辑各服务的访问次数。
 */
function fakeContext(options = {}) {
  const calls = { sessions: 0, persistence: 0, sandboxRoot: 0 }
  const live = options.live === undefined ? { header: { cwd: HEADER_ROOT } } : options.live
  const stored = options.stored
  const ctx = {
    get(name) {
      if (name === 'workspaceFiles') return options.workspaceFiles
      if (name === 'sessionPersistence') {
        if (stored === undefined) return undefined
        return {
          async stat(id) {
            calls.persistence += 1
            assert.equal(id, SESSION_ID)
            return stored
          },
        }
      }
      return undefined
    },
    sessions: {
      get(id) {
        calls.sessions += 1
        assert.equal(id, SESSION_ID)
        return live
      },
    },
    sandboxPolicy: {
      get workspaceRoot() {
        calls.sandboxRoot += 1
        return DEPLOYMENT_ROOT
      },
    },
  }
  return { ctx, calls }
}

test('0.3：采用 workspaceFiles.scopeOf 的有效目录，而不是 header.cwd', async () => {
  const effective = { sessionId: SESSION_ID, workspaceRoot: '/workspace/after-cd' }
  const scopeCalls = []
  const workspaceFiles = {
    async scopeOf(...args) {
      assert.equal(this, workspaceFiles, '方法调用必须保留 this（scopeOf 内部读 this.ctx）')
      scopeCalls.push(args)
      return effective
    },
  }
  const { ctx, calls } = fakeContext({ workspaceFiles })
  const scope = await resolveScope(ctx, SESSION_ID)
  assert.equal(scope, effective)
  assert.deepEqual(scopeCalls, [[SESSION_ID]])
  assert.equal(calls.sessions, 0, '有 0.3 API 时不再自己读 header')
  assert.equal(calls.persistence, 0)
  assert.equal(calls.sandboxRoot, 0)
})

test('0.4：仅含 roots 的新版作用域经 resolveScope 透传后，guard 仍能解析出工作区根', async () => {
  const effective = {
    sessionId: 'sess-roots-only',
    roots: [{ host: { kind: 'local' }, rootDir: '/workspace/roots-only' }],
  }
  const workspaceFiles = {
    async scopeOf() {
      return effective
    },
  }
  const { ctx } = fakeContext({ workspaceFiles })
  const scope = await resolveScope(ctx, 'sess-roots-only')
  assert.equal(scope, effective, '新版 scope 原样透传')

  const resolvedRoots = []
  const guardCtx = {
    fs: {
      async resolve(target) {
        resolvedRoots.push(target)
        return { targetKey: target, path: target }
      },
      processPath(target) {
        return target.targetKey
      },
      contains() {
        return true
      },
    },
  }
  const paths = await resolveWorkspace(guardCtx, scope)
  assert.equal(paths.rootPath, '/workspace/roots-only')
  assert.equal(paths.sessionId, 'sess-roots-only')

  const legacy = await resolveWorkspace(guardCtx, {
    sessionId: 'sess-legacy',
    workspaceRoot: '/workspace/legacy',
  })
  assert.equal(legacy.rootPath, '/workspace/legacy')
  assert.deepEqual(resolvedRoots, ['/workspace/roots-only', '/workspace/legacy'])
})

test('0.3：resolveScope 把取消信号透传给 scopeOf', async () => {
  const controller = new AbortController()
  const seen = []
  const workspaceFiles = {
    async scopeOf(id, signal) {
      seen.push([id, signal])
      return { sessionId: SESSION_ID, workspaceRoot: '/workspace/effective' }
    },
  }
  const { ctx } = fakeContext({ workspaceFiles })
  const scope = await resolveScope(ctx, SESSION_ID, controller.signal)
  assert.deepEqual(scope, { sessionId: SESSION_ID, workspaceRoot: '/workspace/effective' })
  assert.equal(seen.length, 1)
  assert.equal(seen[0][0], SESSION_ID)
  assert.equal(seen[0][1], controller.signal)
})

test('0.3：scopeOf 返回 undefined 表示会话不存在，不回退读旧 header.cwd', async () => {
  const workspaceFiles = {
    async scopeOf() {
      return undefined
    },
  }
  const { ctx, calls } = fakeContext({ workspaceFiles, live: { header: { cwd: HEADER_ROOT } } })
  assert.equal(await resolveScope(ctx, SESSION_ID), undefined)
  assert.equal(calls.sessions, 0)
  assert.equal(calls.persistence, 0)
})

test('旧 API：workspaceFiles 没有 scopeOf 时回退活跃会话 header.cwd', async () => {
  const workspaceFiles = {
    async read() {
      throw new Error('not used')
    },
  }
  const { ctx, calls } = fakeContext({ workspaceFiles })
  const scope = await resolveScope(ctx, SESSION_ID)
  assert.deepEqual(scope, fallbackScope(HEADER_ROOT))
  assert.equal(calls.sessions, 1)
  assert.equal(calls.persistence, 0)
  assert.equal(calls.sandboxRoot, 0)
})

test('旧 API：workspaceFiles 缺席时活跃 header 无 cwd 则用 sandboxPolicy.workspaceRoot', async () => {
  const { ctx, calls } = fakeContext({ live: { header: {} } })
  const scope = await resolveScope(ctx, SESSION_ID)
  assert.deepEqual(scope, fallbackScope(DEPLOYMENT_ROOT))
  assert.equal(calls.sessions, 1)
  assert.equal(calls.sandboxRoot, 1)
})

test('旧 API：没有活跃会话时从 sessionPersistence 读历史 header.cwd', async () => {
  const { ctx, calls } = fakeContext({ live: null, stored: { header: { cwd: '/stored/project' } } })
  const scope = await resolveScope(ctx, SESSION_ID)
  assert.deepEqual(scope, fallbackScope('/stored/project'))
  assert.equal(calls.sessions, 1)
  assert.equal(calls.persistence, 1)
  assert.equal(calls.sandboxRoot, 0)
})

test('旧 API：活跃会话与历史会话都不存在时返回 undefined', async () => {
  const { ctx, calls } = fakeContext({ live: null })
  assert.equal(await resolveScope(ctx, SESSION_ID), undefined)
  assert.equal(calls.sessions, 1)
  assert.equal(calls.persistence, 0)
})
