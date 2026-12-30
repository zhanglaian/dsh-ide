/**
 * 票 02 / ADR-0014：runs 侧 `devtoolsRun`（编辑器运行面）的能力供给。
 *
 * 四件事必须真的成立（否则 gutter 菜单只是「看起来能点」）：
 * 1. 暴露 `debugSupport` / `runSupport` / `openConfig` / `launch`；**不再**暴露
 *    `devCapable` / `devState` / `devToggle`（文件插件不再知道热更新，spec D5）；
 * 2. `debugSupport` 只读宿主给的 `config.capability.debug` —— 落盘 `run.via` 是旧
 *    默认值也能判对；契约缺字段时给「不可用 + 运行组件需要升级」；
 * 3. `runSupport` 只读 `config.capability.run`：已落盘配置说不可运行时菜单不出现
 *    运行项；没有配置时保持乐观（gutter 是建配置入口）；
 * 4. 锚点还没有落盘配置时调试能力未知：保持乐观行为（Java 锚点先给调试入口），
 *    非 Java 锚点本来没有 JDWP，保持不出现。
 *
 * 跑法：`npm test`（脚本先把 client 编译到 `.scratch/client/`）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const remote = await import('../../.scratch/client/client/remote.js')
const editorApi = await import('../../.scratch/client/client/run-editor-api.js')
const launchStore = await import('../../.scratch/client/client/launch-store.js')
const liveStore = await import('../../.scratch/client/client/live-store.js')
const configEditor = await import('../../.scratch/client/client/config-editor.js')
const devPanel = await import('../../.scratch/client/client/dev-panel-action.js')
const userNotify = await import('../../.scratch/client/client/user-notify.js')
const runPaneStore = await import('../../.scratch/client/client/run-pane-store.js')

const api = editorApi.runEditorApi

/** 宿主给的三项能力。 */
const OK_CAPABILITY = { run: { ok: true }, debug: { ok: true }, dev: { ok: true } }

/** 调试不可用的能力（单文件运行 / 非 dev 策略）。 */
const NO_DEBUG_CAPABILITY = {
  run: { ok: true },
  debug: { ok: false, code: 'non-dev-strategy', reasonKey: 'rc.debugUnsupported' },
  dev: { ok: true },
}

/** 运行不可用的能力（命令为空；宿主会把三项判成同一个不可用项）。 */
const NO_RUN_CAPABILITY = {
  run: { ok: false, code: 'empty-command', reasonKey: 'rc.capabilityEmptyCommand' },
  debug: { ok: false, code: 'empty-command', reasonKey: 'rc.capabilityEmptyCommand' },
  dev: { ok: false, code: 'empty-command', reasonKey: 'rc.capabilityEmptyCommand' },
}

/**
 * 一条字段齐全的 Java 运行配置。
 * @param overrides - 覆盖字段。
 * @returns 运行配置。
 */
function javaConfig(overrides = {}) {
  return {
    id: 'cfg_java',
    name: 'OrderServiceApplication',
    kind: 'spring-boot',
    origin: 'gutter',
    anchor: { file: 'order-service/src/main/java/com/shop/OrderServiceApplication.java', mainClass: 'com.shop.OrderServiceApplication', line: 7 },
    cwd: '',
    run: { via: 'java', argv: [], display: 'java -cp <classpath> com.shop.OrderServiceApplication' },
    programArgs: [],
    vmArgs: [],
    env: {},
    maxInstances: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    capability: OK_CAPABILITY,
    ...overrides,
  }
}

/** 空配置文档（`launchList` 的返回体）。 */
const EMPTY_FILE = { workspaceRoot: '/w', configs: [], updatedAt: 0 }

/**
 * 装一个假运行面（只实现本测试用到的方法）。
 * @param overrides - 覆盖 `runs` 上的方法。
 */
function installFake(overrides = {}) {
  remote.installRunsClient({
    runs: {
      async launchList() {
        return { ok: true, value: EMPTY_FILE }
      },
      ...overrides,
    },
  })
}

/** 每个用例前把模块级状态归零。 */
function resetAll() {
  remote.installRunsClient(undefined)
  configEditor.resetRunConfigEditsForTest()
  devPanel.setOpenDevPanel(undefined)
  userNotify.setUserNotify(undefined)
  runPaneStore.selectConfig('s', undefined)
  runPaneStore.selectRun(undefined)
}

/** 一帧运行实例（`runs/live` 的形状；只给本测试用到的字段）。 */
function runRecord(overrides = {}) {
  return {
    id: 'run-1',
    label: 'OrderServiceApplication',
    kind: 'maven',
    mode: 'run',
    module: 'order-service',
    cwd: '',
    argv: [],
    status: 'running',
    ports: [],
    startedAt: 100,
    logBytes: 0,
    logLossy: false,
    ...overrides,
  }
}

/** 等几轮微任务 + 一帧定时器（宿主假实现是异步的）。 */
function settled() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * 抓一段时间的 console.warn。
 * @param fn - 要执行的异步体。
 * @returns 记录到的告警文本。
 */
async function captureWarnings(fn) {
  const lines = []
  const original = console.warn
  console.warn = (...args) => lines.push(args.map(String).join(' '))
  try {
    await fn()
  } finally {
    console.warn = original
  }
  return lines
}

test('★ `devtoolsRun` 暴露 debugSupport / runSupport / openConfig / launch；不再暴露热更新面', () => {
  assert.equal(typeof api.configuredLines, 'function')
  assert.equal(typeof api.run, 'function')
  assert.equal(typeof api.launch, 'function')
  assert.equal(typeof api.subscribe, 'function')
  assert.equal(typeof api.debugSupport, 'function', 'files 包按结构类型找这个成员')
  assert.equal(typeof api.runSupport, 'function', '文件插件的运行项按结构类型找这个成员')
  assert.equal(typeof api.openConfig, 'function', 'files 包按结构类型找这个成员')
  // spec D5：文件插件不再知道热更新存在，跨 bundle 的 dev 成员必须删掉。
  assert.equal(api.devCapable, undefined, 'devCapable 必须删除')
  assert.equal(api.devState, undefined, 'devState 必须删除')
  assert.equal(api.devToggle, undefined, 'devToggle 必须删除')
})

// ───────────────────── 锚点 → 调试能力（唯一判据：capability.debug） ─────────────────────

const JAVA_ANCHOR = { kind: 'java', mainClass: 'com.shop.A' }
const NPM_ANCHOR = { kind: 'npm-script', script: 'dev' }

test('★★ 锚点还没有落盘配置：能力未知 → Java 保持乐观给调试入口，npm 不给', () => {
  resetAll()
  installFake()
  /*
   * 落盘配置由第一次运行创建；用户第一次弹菜单时还没有配置，客户端无法知道
   * 这条锚点会归一化成什么形状 —— 保持今天的乐观行为（Java 有 JDWP 入口）。
   * 配置一旦建出来，下一次弹菜单就按宿主的 capability.debug 判。
   */
  assert.deepEqual(api.debugSupport('s-cold', 'A.java', JAVA_ANCHOR), { supported: true })
  assert.deepEqual(api.debugSupport('s-cold', 'package.json', NPM_ANCHOR), { supported: false })
})

test('★★ 已落盘配置：读 capability.debug；即使存储 via 是旧默认值 maven 也可调试', () => {
  resetAll()
  installFake()
  launchStore.setLaunchConfigsForTest('s-migrated', [
    javaConfig({
      anchor: { file: 'A.java', mainClass: 'com.shop.A', line: 3 },
      // 真机事故形状：落盘 via 是旧默认值，宿主归一化后按 java 执行。
      run: { via: 'maven', argv: ['mvn'], display: 'mvn spring-boot:run' },
      capability: OK_CAPABILITY,
    }),
  ])
  assert.deepEqual(api.debugSupport('s-migrated', 'A.java', JAVA_ANCHOR), { supported: true })
})

test('★★ 锚点说 vue、复用到的还是 npm-script：菜单先乐观给调试（宿主下一次会原地升级）', () => {
  resetAll()
  installFake()
  launchStore.setLaunchConfigsForTest('s-vue', [
    javaConfig({
      kind: 'npm-script',
      name: 'vue-debug-demo: dev',
      anchor: { file: 'package.json', script: 'dev', line: 7 },
      run: { via: 'command', argv: ['npm', 'run', 'dev'], display: 'npm run dev' },
      capability: NO_DEBUG_CAPABILITY,
    }),
  ])
  /*
   * 复用只看锚点身份：旧配置还是 npm-script，宿主会在下一次创建/复用时升级成
   * vue-dev。菜单不能等用户「先点运行、再重开」才露出调试项。
   */
  assert.deepEqual(api.debugSupport('s-vue', 'package.json', { kind: 'vue', script: 'dev' }), {
    supported: true,
  })
})

test('★★ 已经有 vue-dev 配置：按宿主的 capability.debug 判，不乐观', () => {
  resetAll()
  installFake()
  launchStore.setLaunchConfigsForTest('s-vue-done', [
    javaConfig({
      kind: 'vue-dev',
      anchor: { file: 'package.json', script: 'dev', line: 7 },
      run: { via: 'command', argv: ['npm', 'run', 'dev'], display: 'npm run dev' },
      capability: NO_DEBUG_CAPABILITY,
    }),
  ])
  assert.equal(api.debugSupport('s-vue-done', 'package.json', { kind: 'vue', script: 'dev' }).supported, false)
})

test('★ 已落盘配置但能力说不可调试 → supported:false + 可读原因', () => {
  resetAll()
  installFake()
  launchStore.setLaunchConfigsForTest('s-nodebug', [
    javaConfig({
      anchor: { file: 'A.java', mainClass: 'com.shop.A', line: 3 },
      capability: NO_DEBUG_CAPABILITY,
    }),
  ])
  const support = api.debugSupport('s-nodebug', 'A.java', JAVA_ANCHOR)
  assert.equal(support.supported, false)
  assert.match(support.reason, /不支持调试/u)
})

test('★ 契约缺 capability 字段（旧宿主）→ supported:false + 「运行组件需要升级」', () => {
  resetAll()
  installFake()
  launchStore.setLaunchConfigsForTest('s-old-host', [
    javaConfig({ anchor: { file: 'A.java', mainClass: 'com.shop.A', line: 3 }, capability: undefined }),
  ])
  const support = api.debugSupport('s-old-host', 'A.java', JAVA_ANCHOR)
  assert.equal(support.supported, false)
  assert.match(support.reason, /升级/u)
})

test('★★ 同锚点多条配置：按**在跑的那条**的能力判，不按列表第一条', () => {
  resetAll()
  installFake()
  launchStore.setLaunchConfigsForTest('s-two-configs', [
    javaConfig({
      id: 'cfg_ok',
      anchor: { file: 'A.java', mainClass: 'com.shop.A', line: 3 },
      capability: OK_CAPABILITY,
    }),
    javaConfig({
      id: 'cfg_no_debug',
      anchor: { file: 'A.java', mainClass: 'com.shop.A', line: 3 },
      capability: NO_DEBUG_CAPABILITY,
    }),
  ])
  liveStore.setLiveRunsForTest('s-two-configs', [runRecord({ id: 'run-src', configId: 'cfg_no_debug' })])
  assert.equal(
    api.debugSupport('s-two-configs', 'A.java', JAVA_ANCHOR).supported,
    false,
    '在跑的是不可调试那条，菜单要与运行页一致',
  )
})

// ───────────────────── 锚点 → 运行能力（唯一判据：capability.run） ─────────────────────

test('★★ 锚点还没有落盘配置：运行能力保持乐观（gutter 是建配置入口）', () => {
  /*
   * 第一次点 ▶ 之前没有配置，客户端无从知道将来的能力；gutter 是**建配置入口**，
   * 必须保持今天的乐观行为。配置一旦建出来，下一次弹菜单就按 capability.run 判。
   */
  resetAll()
  installFake()
  assert.deepEqual(api.runSupport('s-cold-run', 'A.java', JAVA_ANCHOR), { supported: true })
  assert.deepEqual(api.runSupport('s-cold-run', 'package.json', NPM_ANCHOR), { supported: true })
})

test('★★ 已落盘配置：运行能力只读 capability.run（存储 via 是旧默认值也能判对）', () => {
  resetAll()
  installFake()
  launchStore.setLaunchConfigsForTest('s-run-migrated', [
    javaConfig({
      anchor: { file: 'A.java', mainClass: 'com.shop.A', line: 3 },
      // 真机事故形状：落盘 via 是旧默认值，宿主归一化后按 java 执行。
      run: { via: 'maven', argv: ['mvn'], display: 'mvn spring-boot:run' },
      capability: OK_CAPABILITY,
    }),
  ])
  assert.deepEqual(api.runSupport('s-run-migrated', 'A.java', JAVA_ANCHOR), { supported: true })
})

test('★ 已落盘配置但能力说不可运行 → supported:false + 可读原因', () => {
  resetAll()
  installFake()
  launchStore.setLaunchConfigsForTest('s-norun', [
    javaConfig({
      anchor: { file: 'A.java', mainClass: 'com.shop.A', line: 3 },
      capability: NO_RUN_CAPABILITY,
    }),
  ])
  const support = api.runSupport('s-norun', 'A.java', JAVA_ANCHOR)
  assert.equal(support.supported, false)
  assert.match(support.reason, /命令是空的/u)
})

test('★ 契约缺 capability 字段（旧宿主）→ 运行不可用 + 「运行组件需要升级」', () => {
  resetAll()
  installFake()
  launchStore.setLaunchConfigsForTest('s-old-host-run', [
    javaConfig({ anchor: { file: 'A.java', mainClass: 'com.shop.A', line: 3 }, capability: undefined }),
  ])
  const support = api.runSupport('s-old-host-run', 'A.java', JAVA_ANCHOR)
  assert.equal(support.supported, false)
  assert.match(support.reason, /升级/u)
})

test('★★ 同锚点多条配置：运行能力同样按**在跑的那条**判', () => {
  resetAll()
  installFake()
  launchStore.setLaunchConfigsForTest('s-two-configs-run', [
    javaConfig({
      id: 'cfg_run_ok',
      anchor: { file: 'A.java', mainClass: 'com.shop.A', line: 3 },
      capability: OK_CAPABILITY,
    }),
    javaConfig({
      id: 'cfg_no_run',
      anchor: { file: 'A.java', mainClass: 'com.shop.A', line: 3 },
      capability: NO_RUN_CAPABILITY,
    }),
  ])
  liveStore.setLiveRunsForTest('s-two-configs-run', [runRecord({ id: 'run-src-run', configId: 'cfg_no_run' })])
  assert.equal(
    api.runSupport('s-two-configs-run', 'A.java', JAVA_ANCHOR).supported,
    false,
    '在跑的是不可运行那条，gutter 菜单要与运行页一致',
  )
})

// ───────────────────── 启动 / 打开配置 ─────────────────────

test("★★ launch('debug')：建配置后按 mode 'debug' 走唯一的启动链路（来源 gutter）", async () => {
  resetAll()
  const created = javaConfig({ id: 'cfg_new' })
  const calls = []
  installFake({
    async launchCreateFromAnchor(sessionId, request) {
      calls.push({ kind: 'create', sessionId, request })
      return { ok: true, value: { config: created, reused: false } }
    },
    async launchRun(sessionId, id, mode, origin) {
      calls.push({ kind: 'launch', sessionId, id, mode, origin })
      // 宿主拒绝也足以证明 mode 被原样转发（不必真的起进程）。
      return { ok: true, value: { ok: false, reason: 'refused-by-host' } }
    },
  })

  const outcome = await api.launch('s-debug', 'A.java', { kind: 'java', mainClass: 'com.shop.A' }, 'debug')
  // 票 01：失败尝试已经落在目标窗口（debug），编辑器据此只弹短提示。
  assert.deepEqual(outcome, { ok: false, reason: 'refused-by-host', windowId: 'debug' })

  const create = calls.find((call) => call.kind === 'create')
  assert.deepEqual(create?.request, { file: 'A.java', want: 'java', mainClass: 'com.shop.A' })
  const launch = calls.find((call) => call.kind === 'launch')
  assert.equal(launch?.id, 'cfg_new')
  assert.equal(launch?.mode, 'debug', "launch('debug') 必须原样把 debug 交给宿主")
  assert.deepEqual(launch?.origin, { source: 'gutter' }, 'gutter 入口的来源仍是 gutter')
})

test('★★ openConfig：先开开发面板，再把「用既有表单打开这条配置」交给运行页', async () => {
  resetAll()
  const created = javaConfig({ id: 'cfg_open' })
  const panelCalls = []
  devPanel.setOpenDevPanel((sessionId) => {
    panelCalls.push(`open:${String(sessionId)}`)
    return true
  })
  installFake({
    async launchCreateFromAnchor() {
      return { ok: true, value: { config: created, reused: true } }
    },
  })

  api.openConfig('s-open', 'A.java', { kind: 'java', mainClass: 'com.shop.A' })
  assert.deepEqual(panelCalls, ['open:s-open'], '面板要立刻切出来并带上当前会话，不等宿主往返')

  await settled()
  const pending = configEditor.takeRunConfigEdit('s-open')
  assert.equal(pending?.id, 'cfg_open', '运行页拿到的必须是已保存的完整配置（表单初值用它）')
  assert.equal(
    runPaneStore.runPaneSnapshot().selectedConfigId,
    'cfg_open',
    '共享上下文要选中这条配置（运行条/高亮跟着走）',
  )
})

test('★ 打开配置导航接线：打开 IDE 页签后让工作台把开发面板切到 run 页（否则弹窗要等手动进运行页）', () => {
  const index = readFileSync(new URL('../../src/client/index.tsx', import.meta.url), 'utf8')
  assert.match(index, /setOpenDevPanel\(\(sessionId\) => \{/u)
  assert.match(index, /scoped\.sidebarRight\.openTab\(DEV_PANEL_TAB_KIND\)/u)
  assert.match(index, /workbench\?\.selectDevPanelPane\?\.\(sessionId, 'run'\)/u, '必须显式请求切到运行页')
  const workbench = readFileSync(
    new URL('../../../dsh-ide-workbench/src/client/panes.tsx', import.meta.url),
    'utf8',
  )
  assert.match(workbench, /selectDevPanelPane: \(sessionId, paneId\) => \{\s*requestActivePane\(sessionId, paneId\)/u)
})

test('★ openConfig：建配置失败不抛，原因进通知面 + 运行页错误区并留痕', async () => {
  resetAll()
  const shown = []
  userNotify.setUserNotify((message) => shown.push(message))
  const warnings = await captureWarnings(async () => {
    installFake({
      async launchCreateFromAnchor() {
        return { ok: false, error: { code: 'denied', message: 'A.java is not inside a Maven module' } }
      },
    })
    api.openConfig('s-bad', 'A.java', { kind: 'java', mainClass: 'com.shop.A' })
    await settled()
  })
  assert.ok(
    shown.some((line) => line.includes('A.java is not inside a Maven module')),
    `失败原因必须给到用户（通知面收到：${shown.join(' | ') || '(空)'}）`,
  )
  assert.ok(
    warnings.some((line) => line.includes('not inside a Maven module')),
    `失败原因必须留痕（收到：${warnings.join(' | ')}）`,
  )
  assert.equal(configEditor.takeRunConfigEdit('s-bad'), undefined, '失败时不能留下一条要打开的表单请求')
})

test('★ openConfig：运行组件还没连上宿主时同步抛（files 侧显示成编辑器提示）', () => {
  resetAll()
  assert.throws(
    () => api.openConfig('s-offline', 'A.java', { kind: 'java', mainClass: 'com.shop.A' }),
    /客户端还没连上宿主/u,
  )
})

test('★ subscribe：编辑器挂载期间持有一条 runs/live 流（菜单要拿到在跑的那条配置的能力）', async () => {
  let disposed = false
  resetAll()
  installFake({
    live() {
      return {
        async *[Symbol.asyncIterator]() {
          yield [runRecord({ id: 'run-live', configId: 'cfg_java' })]
        },
        dispose() {
          disposed = true
        },
      }
    },
  })
  const off = api.subscribe('s-live', () => undefined)
  await settled()
  assert.equal(liveStore.liveRunsOf('s-live')[0]?.id, 'run-live', '流的第一帧要进缓存')
  assert.equal(disposed, false, '编辑器还挂着时不能关流')
  off()
  assert.equal(disposed, true, '编辑器卸载后要还回引用（最后一个引用才关流）')
})
