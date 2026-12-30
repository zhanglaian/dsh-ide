/**
 * 测试共用夹具：假服务读取面、假构建/测试服务、deferred 与命令执行助手。
 */
import { runIdeCommand } from '../lib/index.js'

export const ROOT = '/workspace/project'
export const SIGNAL = new AbortController().signal
export const AGENT = { session: { header: { id: 'session-1', cwd: ROOT } } }

/**
 * 构造只通过 get() 暴露指定服务的读取面。
 * @param services - 服务名 → 值。
 * @returns 读取面（记录查询过的服务名）。
 */
export function makeReader(services = {}) {
  const lookups = []
  return {
    lookups,
    get(name) {
      lookups.push(name)
      return services[name]
    },
  }
}

/**
 * 跑一条命令（自动构造 reader）。
 * @param rawInput - `/ide` 之后的输入。
 * @param options - 服务/Agent/信号/存储覆盖。
 * @returns 命令结果。
 */
export function runCommand(rawInput, options = {}) {
  const { services = {}, agent = AGENT, signal = SIGNAL, testRuns } = options
  const reader = makeReader(services)
  return runIdeCommand({
    rawInput,
    agent,
    signal,
    ctx: reader,
    ...(testRuns === undefined ? {} : { testRuns }),
  })
}

/**
 * 假 `devtoolsBuildAgent` 服务；未覆盖的方法记录调用并返回成功结果。
 * @param overrides - 覆盖的方法。
 * @returns 服务、调用记录与默认 unit。
 */
export function fakeBuildService(overrides = {}) {
  const calls = []
  const unit = {
    id: 'app',
    name: 'app',
    dir: 'app',
    kind: 'module',
    sourceRoots: ['app/src/main/java', 'app/src/test/java'],
    outputDirs: ['app/target/classes'],
    resourceDirs: [],
  }
  const base = {
    async modules(input) {
      calls.push(['modules', input])
      return { ok: true, providerId: 'maven', units: [unit], warnings: [], truncated: false, total: 1 }
    },
    async classpath(input) {
      calls.push(['classpath', input])
      return {
        ok: true,
        providerId: 'maven',
        unit: { id: 'app', name: 'app', dir: 'app' },
        entries: ['lib/a.jar', 'lib/b.jar'],
        systemEntries: ['/jdk/lib'],
        warnings: [],
        truncated: false,
        total: 2,
        systemTotal: 1,
      }
    },
    async compile(input) {
      calls.push(['compile', input])
      return {
        ok: true,
        buildId: 'build-1',
        providerId: 'maven',
        unit: { id: 'app', name: 'app', dir: 'app' },
        status: 'running',
      }
    },
    compileStatus(input) {
      calls.push(['compileStatus', input])
      return {
        ok: true,
        buildId: input.buildId,
        providerId: 'maven',
        unit: { id: 'app', name: 'app', dir: 'app' },
        status: 'running',
      }
    },
    compileCancel(input) {
      calls.push(['compileCancel', input])
      return { ok: true, cancelled: true }
    },
  }
  return { service: { ...base, ...overrides }, calls, unit }
}

/**
 * 假 `runs` 服务（测试面）。
 * @param overrides - 覆盖的方法。
 * @returns 服务与调用记录。
 */
export function fakeRunsService(overrides = {}) {
  const calls = []
  const items = [
    {
      providerId: 'python#test',
      id: 'tests/a.py',
      label: 'tests/a.py',
      kind: 'file',
      uri: 'file:///workspace/project/tests/a.py',
      children: [
        {
          providerId: 'python#test',
          id: 'tests/a.py#test_add',
          label: 'test_add',
          kind: 'test',
        },
      ],
    },
  ]
  const base = {
    async testDiscover(scope, request) {
      calls.push(['testDiscover', scope, request])
      return {
        providers: [{ providerId: 'python#test', label: 'Python Tests', items }],
        issues: [],
      }
    },
    async testRun(scope, request) {
      calls.push(['testRun', scope, request])
      return {
        providerId: request.providerId,
        result: {
          status: 'passed',
          results: [{ id: 'tests/a.py#test_add', status: 'passed', durationMs: 10 }],
          durationMs: 12,
        },
        requestId: request.requestId,
      }
    },
    async testCancel(scope, requestId) {
      calls.push(['testCancel', scope, requestId])
      return { cancelled: true }
    },
  }
  return { service: { ...base, ...overrides }, calls }
}

/**
 * 一个可手动 settle 的 Promise。
 * @returns promise + resolve/reject。
 */
export function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * 让已排队的 Promise 回调 / 后台 then 跑完。
 */
export function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}
