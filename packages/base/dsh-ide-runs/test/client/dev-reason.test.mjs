/**
 * 热更新失败原因的**客户端本地化**回归（i18n 收口）。
 *
 * 背景：宿主诊断统一英文，客户端按稳定 code 本地化。失败原因在**两个**出口出现
 * （会话工具栏的失败原因 / 该实例控制台里的 `热更新：失败（…）` 行），以前两处各写
 * 一套顺序还相反；现在都走 `dev-reason.ts`。本文件钉住：
 *
 *   1. 已知分类 code → 输出当前语言的人话（zh / en 都验），宿主英文原文不再直接出现；
 *   2. 工具栏原因与控制台失败行**同一句**（同一次失败只有一条规则）；
 *   3. 不认识的 code（旧宿主 / 未来新增分类）→ 退回宿主英文文案，不露空字符串；
 *   4. 已知分类的宿主文案带细节时（模块名 / JVM 原文）附在本地化原因后面；
 *   5. warning 行同样按稳定 code 本地化（含资源提示的 `hot-reload-…` 写法）。
 *
 * 跑法：`npm test`（脚本先把 client 编译到 `.scratch/client/`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const feedback = await import('../../.scratch/client/client/dev-feedback.js')
const reason = await import('../../.scratch/client/client/dev-reason.js')
const services = await import('../../.scratch/client/client/services-actions.js')
const buffer = await import('../../.scratch/client/client/console/buffer.js')

/**
 * 造一条能算槽位键的运行实例。
 * @param overrides - 覆盖字段。
 * @returns run 记录。
 */
function run(overrides = {}) {
  return {
    id: 'run_1',
    label: 'shop',
    kind: 'maven',
    mode: 'run',
    module: '',
    argv: ['java', '-jar', 'shop.jar'],
    cwd: '/w',
    status: 'running',
    ports: [],
    startedAt: 1,
    logBytes: 0,
    logLossy: false,
    configId: 'cfg_1',
    ...overrides,
  }
}

/**
 * 造一份 `RunRecord.dev` 快照。
 * @param overrides - 覆盖字段。
 * @returns dev 快照。
 */
function dev(overrides = {}) {
  return {
    runId: 'run_1',
    label: 'shop',
    bootModule: '',
    mainClass: 'com.example.App',
    phase: 'watching',
    strategy: 'jdi',
    debugEndpoint: { transport: 'tcp', host: '127.0.0.1', port: 5005 },
    watchedModules: [],
    warnings: [],
    ...overrides,
  }
}

/** 读这个会话控制台槽位的当前文本。 */
function consoleText() {
  return buffer.peekConsoleBuffer('s1', 'config:cfg_1')?.text ?? ''
}

/**
 * 临时把界面语言设成 zh / en（Node 里没有 document，`devT` 默认按中文）。
 * @param lang - `document.documentElement.lang`。
 * @param fn - 断言体。
 * @returns 断言体返回值。
 */
function withLocale(lang, fn) {
  const previous = globalThis.document
  globalThis.document = { documentElement: { lang } }
  try {
    return fn()
  } finally {
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
}

/**
 * 往控制台投一帧「失败」并返回输出文本。
 * @param devSnapshot - 失败态的 dev 快照。
 * @returns 控制台文本。
 */
function consoleOfFailure(devSnapshot) {
  // 第一帧只记基线，第二帧才是转换（与真实 `runs/live` 的时序一致）。
  feedback.syncDevFeedback('s1', run({ dev: dev() }))
  feedback.syncDevFeedback('s1', run({ dev: devSnapshot }))
  return consoleText()
}

test.beforeEach(() => {
  buffer.resetConsoleBuffersForTest()
  feedback.resetDevFeedbackForTest()
})

test('★★ 稳定 code 收窄：分类原值、warning 的 hot-reload- 前缀、资源提示写法都认', () => {
  for (const code of [
    'not-hot-swappable',
    'vm-rejected',
    'class-not-loaded',
    'module-mismatch',
    'jdwp-unreachable',
    'helper-failed',
    'devtools-missing',
    'resource-needs-restart',
  ]) {
    assert.equal(reason.devCauseOf(code), code, `分类原值必须认：${code}`)
    assert.equal(reason.devCauseOf(`hot-reload-${code}`), code, `warning code 去前缀后必须认：${code}`)
  }
  // 资源提示的真实写法（`hot-reload-resource-needs-restart`）要映射到同一个分类。
  assert.equal(reason.devCauseOf('hot-reload-resource-needs-restart'), 'resource-needs-restart')
  // 旧宿主 / 不是分类的 warning code / 空值：不认识（调用方退回宿主文案）。
  for (const code of ['hot-reload-fallback', 'hot-reload-crashed', 'watch-limit', '', undefined]) {
    assert.equal(reason.devCauseOf(code), undefined, `不能把 ${String(code)} 猜成分类`)
  }
})

test('★★ 已知 code 的失败行：zh / en 各自本地化（不直接展示宿主英文文案）', () => {
  const hostReason =
    'Hot reload refused: this instance was not started in debug mode (no spring-boot-devtools), so structural changes cannot be applied in place.'

  withLocale('zh-CN', () => {
    const text = consoleOfFailure(
      dev({ phase: 'failed', message: hostReason, lastReload: { at: 1, kind: 'failed', code: 'not-hot-swappable', reason: hostReason } }),
    )
    assert.match(text, /热更新：失败（这条实例不是调试启动/u, '中文界面要显示中文原因')
    assert.match(text, /需要重跑这条实例才能生效/u)
    assert.doesNotMatch(text, /was not started in debug mode/u, '认识 code 时不再把宿主英文原样塞给用户')
  })

  feedback.resetDevFeedbackForTest()
  buffer.resetConsoleBuffersForTest()
  withLocale('en-US', () => {
    const text = consoleOfFailure(
      dev({ phase: 'failed', message: hostReason, lastReload: { at: 1, kind: 'failed', code: 'not-hot-swappable', reason: hostReason } }),
    )
    assert.match(text, /Hot reload: failed \(This instance was not started in debug mode/u, '英文界面要显示英文原因')
    assert.match(text, /Rerun this instance to apply it/u)
  })
})

test('★★ 工具栏原因与控制台失败行同一句（同一次失败只有一条规则）', () => {
  const hostReason = 'The JVM rejected this class change: java.lang.UnsupportedOperationException: schema change.'
  const failed = dev({
    phase: 'failed',
    message: hostReason,
    lastReload: { at: 2, kind: 'failed', code: 'vm-rejected', reason: hostReason },
  })

  withLocale('zh-CN', () => {
    const matrix = services.servicesActionsOf({ run: run({ dev: failed }), config: undefined })
    assert.equal(matrix.devState, 'failed')
    assert.match(matrix.devFailureReason, /结构变化不能被 JDI 就地替换/u, '工具栏原因要本地化')
    const text = consoleOfFailure(failed)
    // 控制台文本末尾带换行（一行一条），比较时去掉。
    assert.equal(
      text.replace(/\n+$/u, ''),
      `热更新：失败（${matrix.devFailureReason}）`,
      '同一次失败在工具栏和控制台必须是同一句（不能各说各的）',
    )
  })
})

test('★★ 不认识的 code 退回宿主英文文案（旧宿主 / 未来分类都不露空）', () => {
  const hostReason = 'The process could not be restarted: port 8080 is already in use.'
  const future = dev({
    phase: 'failed',
    message: hostReason,
    lastReload: { at: 3, kind: 'failed', code: 'some-future-code', reason: hostReason },
  })

  withLocale('en-US', () => {
    const matrix = services.servicesActionsOf({ run: run({ dev: future }), config: undefined })
    assert.equal(matrix.devFailureReason, hostReason, '未知 code 原样用宿主文案')
    assert.match(consoleOfFailure(future), new RegExp(`Hot reload: failed \\(${hostReason.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\)`, 'u'))
  })
})

test('★ 已知分类的宿主细节要附上（哪个模块错配 / JVM 原文），不丢排查信息', () => {
  const refusalHost =
    'Hot reload refused: this instance was not started in debug mode (no spring-boot-devtools), so structural changes cannot be applied in place. Reason: The compiled module "billing-service" is not on the running instance\'s classpath (this instance runs "order-service").'
  const mismatchHost =
    'The compiled module "billing-service" is not on the running instance\'s classpath (this instance runs "order-service").'

  withLocale('zh-CN', () => {
    const text = consoleOfFailure(
      dev({
        phase: 'failed',
        message: refusalHost,
        lastReload: { at: 4, kind: 'failed', code: 'not-hot-swappable', reason: refusalHost },
        // 现实里「编译 A、跑 B」先落成一条 module-mismatch warning，再是拒绝。
        warnings: [{ code: 'hot-reload-module-mismatch', message: mismatchHost }],
      }),
    )
    assert.match(text, /热更新：hot-reload-module-mismatch（编译的模块不在运行实例的 classpath 上/u, '原因主体要本地化')
    assert.match(text, /详情：The compiled module "billing-service"/u, '宿主才有的模块名要作为详情保留')
    assert.match(text, /order-service/u, '要能看到运行实例实际跑的是哪个模块')
  })
})

test('★★ warning 行同样按 code 本地化（资源提示 / devtools-missing）', () => {
  const resourceHost =
    'Saved changes to resource files (src/main/resources); this instance cannot apply them in place and needs a rerun to take effect.'
  const devtoolsHost =
    'spring-boot-devtools is not on the classpath and no matching jar was found in ~/.m2. Structural changes will fall back to a full process restart.'
  const warned = dev({
    warnings: [
      { code: 'hot-reload-resource-needs-restart', message: resourceHost },
      { code: 'devtools-missing', message: devtoolsHost },
    ],
  })

  withLocale('zh-CN', () => {
    const text = consoleOfFailure(warned)
    assert.match(text, /热更新：hot-reload-resource-needs-restart（保存改动了资源文件/u, '资源提示要有中文')
    assert.match(text, /热更新：devtools-missing（没有 spring-boot-devtools/u, '计划 warning 也要本地化')
    assert.doesNotMatch(text, /Saved changes to resource files/u, '认识 code 时不再原样重复宿主英文')
  })

  feedback.resetDevFeedbackForTest()
  buffer.resetConsoleBuffersForTest()
  withLocale('en-US', () => {
    const text = consoleOfFailure(warned)
    assert.match(text, /Resources were saved \(src\/main\/resources\)/u)
    assert.match(text, /spring-boot-devtools is not on the classpath/u)
  })
})

test('★ 同一次拒绝：warning 与失败行按分类压成一行（本地化后字符串不再相等）', () => {
  const hostReason =
    'Hot reload refused: this instance was not started in debug mode (no spring-boot-devtools), so structural changes cannot be applied in place.'
  const refused = dev({
    phase: 'failed',
    message: hostReason,
    lastReload: { at: 5, kind: 'failed', code: 'not-hot-swappable', reason: hostReason },
    warnings: [{ code: 'hot-reload-not-hot-swappable', message: hostReason }],
  })

  withLocale('zh-CN', () => {
    const text = consoleOfFailure(refused)
    assert.equal(text.match(/热更新：失败/gu)?.length ?? 0, 1, '一次拒绝只能有一行失败')
    assert.doesNotMatch(text, /hot-reload-not-hot-swappable/u, '同一分类的 warning 不再重复打一行')
  })
})
