/**
 * 「程序还没停回来」时面板说什么（用户 2026-12-10：「点下一步要好久页面才有反应」）。
 *
 * `跳过` 只把 StepRequest 装进 JVM 就返回（命令本身几毫秒，宿主日志里有
 * `command=..ms`），真正什么时候停下来取决于**目标程序**执行那一行要多久 ——
 * 跳过一个 `SpringApplication.run(...)` 就是整个启动（真机日志：10.4s）。
 *
 * 所以状态是 `running` 的这段时间必须说清楚"命令发出去了、在等程序停"，而不是
 * 一句「未暂停」让用户以为按钮坏了。这里钉住：在飞的命令优先于「未暂停」，但
 * **不会盖住**会话已经结束（`exited` / `detached` / `attaching`）这种硬状态。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { debugIdleTextOf } = await import('../../.scratch/client/client/debug-view/idle-text.js')
const { devT } = await import('../../.scratch/client/client/dev-text.js')

/** 造一个"页面语言"环境：`devT` / `chinese()` 每次调用都读它。 */
function withLang(lang, run) {
  const previous = globalThis.document
  globalThis.document = { documentElement: { lang } }
  try {
    return run()
  } finally {
    globalThis.document = previous
  }
}

test('暂停态：永远说「未暂停」，跟有没有在飞的命令无关', () => {
  const text = debugIdleTextOf('paused', 'step')
  assert.equal(text, debugIdleTextOf('paused'))
  assert.doesNotMatch(text, /单步|继续/u)
})

test('单步在飞：说「正在单步」，而不是「未暂停」', () => {
  const running = debugIdleTextOf('running')
  const stepping = debugIdleTextOf('running', 'step')
  assert.notEqual(stepping, running, '单步在飞时不能和"未暂停"同一句话')
  assert.match(stepping, /单步/u)
  assert.match(stepping, /停/u, '要说清楚在等程序停下来')
})

test('继续 / 暂停在飞：各自有话', () => {
  assert.match(debugIdleTextOf('running', 'continue'), /继续/u)
  assert.match(debugIdleTextOf('running', 'pause'), /暂停/u)
})

test('在飞的命令不许盖住硬状态：会话结束 / 没连上 / 正在连', () => {
  assert.equal(debugIdleTextOf('exited', 'step'), debugIdleTextOf('exited'))
  assert.equal(debugIdleTextOf('detached', 'continue'), debugIdleTextOf('detached'))
  assert.equal(debugIdleTextOf('attaching', 'pause'), debugIdleTextOf('attaching'))
})

test('没有 document（Node 侧默认）时退回中文；英文环境下三条文案都翻出来了', () => {
  const zh = {
    step: debugIdleTextOf('running', 'step'),
    continue: debugIdleTextOf('running', 'continue'),
    pause: debugIdleTextOf('running', 'pause'),
  }
  for (const [name, text] of Object.entries(zh)) assert.match(text, /[\u4e00-\u9fff]/u, `${name} 在中文环境里应该是中文`)

  const en = withLang('en', () => ({
    step: debugIdleTextOf('running', 'step'),
    continue: debugIdleTextOf('running', 'continue'),
    pause: debugIdleTextOf('running', 'pause'),
    notPaused: debugIdleTextOf('running'),
  }))
  for (const [name, text] of Object.entries(en)) {
    assert.equal(typeof text, 'string', `${name} 在 en 字典里缺键了`)
    assert.ok(text.length > 0, `${name} 在 en 字典里是空串`)
    assert.doesNotMatch(text, /[\u4e00-\u9fff]/u, `${name} 在 en 环境里不该是中文`)
  }
  assert.notEqual(en.step, en.notPaused)
})

test('三条新文案 zh / en 都真的定义了（缺键会返回 undefined）', () => {
  for (const key of ['services.stepping', 'services.running', 'services.pausing']) {
    const zh = devT(key)
    assert.equal(typeof zh, 'string', `${key} 在 zh 字典里缺键`)
    assert.ok(zh.length > 0)
    const en = withLang('en', () => devT(key))
    assert.equal(typeof en, 'string', `${key} 在 en 字典里缺键`)
    assert.ok(en.length > 0)
    assert.notEqual(en, zh)
  }
})
