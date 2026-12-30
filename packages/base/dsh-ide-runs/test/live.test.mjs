/**
 * 「运行中」那一段的三条判据 + `runs/live` 的去重指纹。
 *
 * 为什么值得单测：这三条都是**跨工作区/跨状态**的边界判断，错一条的表现都是
 * "看起来能用"但结果不对 ——
 *
 * - `isRunInWorkspace` 写成裸前缀比较 → 隔壁 `/a/bc` 工作区的 run 混进 `/a/b`；
 * - `isLiveRun` 漏掉 `queued` → 点了启动、进程还在排队，面板上什么都看不见；
 * - `isRecentFailure` 的窗口判反 → 失败的服务永远挂着（或者刚失败就消失，
 *   用户看到的是"点了没反应"）；
 * - `runSignature` 带上 `logBytes` → 每秒推一帧一模一样的列表，"只在变化时推"
 *   这个优化等于没做。
 */
import assert from 'node:assert/strict'

const lib = '../lib/'
const { isLiveRun, isRunInWorkspace, isRecentFailure, runSignature, FAILED_WINDOW_MS } = await import(
  `${lib}view.js`
)

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param name - 断言名。
 * @param fn - 断言体。
 */
function check(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

/**
 * 造一条 run 记录（只填判据用到的字段）。
 * @param over - 覆盖字段。
 * @returns run 记录。
 */
function run(over = {}) {
  return {
    id: 'run_x',
    label: 'dsh-site · dev',
    kind: 'node',
    module: '',
    argv: ['pnpm', 'dev'],
    cwd: '/w/site',
    status: 'running',
    ports: [],
    startedAt: 1_000,
    logBytes: 0,
    logLossy: false,
    ...over,
  }
}

process.stdout.write('\n── isRunInWorkspace：工作区归属 ──\n')

check('工作区根下的 run 算这个工作区（cwd === root）', () => {
  assert.equal(isRunInWorkspace(run({ cwd: '/w/site' }), '/w/site'), true)
})

check('子目录里的 run 算这个工作区', () => {
  assert.equal(isRunInWorkspace(run({ cwd: '/w/site/services/user' }), '/w/site'), true)
})

check('★ 隔壁工作区不算（/w/site-x 不是 /w/site 的子目录）', () => {
  assert.equal(isRunInWorkspace(run({ cwd: '/w/site-x' }), '/w/site'), false)
  assert.equal(isRunInWorkspace(run({ cwd: '/w/site-x/dev' }), '/w/site'), false)
})

check('前缀相同但不同树不算（/w/site2 不是 /w/site 的子目录）', () => {
  assert.equal(isRunInWorkspace(run({ cwd: '/w/site2' }), '/w/site'), false)
})

check('工作区根带尾斜杠也认（两个方向）', () => {
  assert.equal(isRunInWorkspace(run({ cwd: '/w/site' }), '/w/site/'), true)
  assert.equal(isRunInWorkspace(run({ cwd: '/w/site/app' }), '/w/site///'), true)
})

check('★ Windows 反斜杠：dev run 的模块目录也算这个工作区', () => {
  assert.equal(isRunInWorkspace(run({ cwd: 'D:\\code\\bjx-mes2\\ruoyi-admin' }), 'D:\\code\\bjx-mes2'), true)
  assert.equal(isRunInWorkspace(run({ cwd: 'D:/code/bjx-mes2/ruoyi-admin' }), 'D:\\code\\bjx-mes2'), true)
  assert.equal(isRunInWorkspace(run({ cwd: 'D:\\code\\bjx-mes2-x' }), 'D:\\code\\bjx-mes2'), false)
})

check('别的工作区不算', () => {
  assert.equal(isRunInWorkspace(run({ cwd: '/other/site' }), '/w/site'), false)
})

check('★ 拿不到工作区根时不过滤（宁可多显示，也不要整个面板空掉）', () => {
  assert.equal(isRunInWorkspace(run({ cwd: '/anywhere' }), ''), true)
})

process.stdout.write('\n── isLiveRun：哪些算"在跑" ──\n')

check('★ queued 算活着（排队中的进程还没 spawn，但用户必须看得见它）', () => {
  assert.equal(isLiveRun(run({ status: 'queued' })), true)
})

check('starting / running / stopping 都算活着', () => {
  assert.equal(isLiveRun(run({ status: 'starting' })), true)
  assert.equal(isLiveRun(run({ status: 'running' })), true)
  assert.equal(isLiveRun(run({ status: 'stopping' })), true)
})

check('stopped / failed 不算活着', () => {
  assert.equal(isLiveRun(run({ status: 'stopped' })), false)
  assert.equal(isLiveRun(run({ status: 'failed' })), false)
})

process.stdout.write('\n── isRecentFailure：刚失败的还留着 ──\n')

check('窗口内的失败留着', () => {
  const now = 10_000_000
  assert.equal(isRecentFailure(run({ status: 'failed', endedAt: now - 60_000 }), now), true)
})

check('窗口外的失败不留', () => {
  const now = 10_000_000
  assert.equal(
    isRecentFailure(run({ status: 'failed', endedAt: now - FAILED_WINDOW_MS - 1 }), now),
    false,
  )
})

check('窗口边界（正好等于窗口）留着', () => {
  const now = 10_000_000
  assert.equal(isRecentFailure(run({ status: 'failed', endedAt: now - FAILED_WINDOW_MS }), now), true)
})

check('没结束时间的失败退到 startedAt', () => {
  const now = 10_000_000
  assert.equal(isRecentFailure(run({ status: 'failed', startedAt: now - 1000 }), now), true)
  assert.equal(isRecentFailure(run({ status: 'failed', startedAt: now - FAILED_WINDOW_MS * 2 }), now), false)
})

check('不是 failed 的一律不算', () => {
  const now = 10_000_000
  assert.equal(isRecentFailure(run({ status: 'running', endedAt: now }), now), false)
  assert.equal(isRecentFailure(run({ status: 'stopped', endedAt: now }), now), false)
})

check('窗口可注入（单测与调用方都不用改常量）', () => {
  const now = 10_000_000
  assert.equal(isRecentFailure(run({ status: 'failed', endedAt: now - 5_000 }), now, 1_000), false)
})

process.stdout.write('\n── runSignature：`runs/live` 只在变化时推 ──\n')

check('同样的内容 → 同样的指纹（同一份数据不会重复推）', () => {
  assert.equal(runSignature([run(), run({ id: 'run_y', status: 'queued' })]), runSignature([run(), run({ id: 'run_y', status: 'queued' })]))
})

check('状态变了 → 指纹变', () => {
  assert.notEqual(runSignature([run({ status: 'starting' })]), runSignature([run({ status: 'running' })]))
})

check('确认到端口 → 指纹变', () => {
  assert.notEqual(
    runSignature([run({ ports: [] })]),
    runSignature([run({ ports: [{ port: 3000, url: 'http://127.0.0.1:3000', source: 'probe' }] })]),
  )
})

check('排队位置 / 在等谁 / 失败原因 → 指纹变', () => {
  assert.notEqual(runSignature([run({ queuePosition: 1 })]), runSignature([run({ queuePosition: 2 })]))
  assert.notEqual(runSignature([run({ waitingFor: [] })]), runSignature([run({ waitingFor: ['mysql'] })]))
  assert.notEqual(runSignature([run({ failure: 'a' })]), runSignature([run({ failure: 'b' })]))
})

check('★ 日志字节数变了 → 指纹**不变**（否则每秒白推一帧）', () => {
  assert.equal(runSignature([run({ logBytes: 0 })]), runSignature([run({ logBytes: 999_999, logLossy: true })]))
})

check('顺序不同 → 指纹不同（列表顺序本身就是内容）', () => {
  const a = run({ id: 'run_a' })
  const b = run({ id: 'run_b' })
  assert.notEqual(runSignature([a, b]), runSignature([b, a]))
})

process.stdout.write(`\n${failed === 0 ? '✓' : '✗'} live: ${String(passed)} 项通过，${String(failed)} 项失败\n`)
if (failed > 0) process.exitCode = 1
