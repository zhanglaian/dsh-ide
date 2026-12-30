#!/usr/bin/env node
/**
 * 开发期工具（**不是**测试，也不进 CI）：用本机 Chrome（headless + CDP）给正在跑的
 * `dsh web` 截一张「远程接入」设置页。
 *
 * ## 为什么留着它
 *
 * 这个面板的**全部价值**就是"看着清楚"，而单测只能证明结构对、类名对、令牌对 ——
 * 证明不了"丑不丑"。这条脚本在重做面板时一次就抓出三个单测抓不到的问题：
 *
 *   1. 两颗按钮绝对定位**压在命令行文字上**（域名折行正好从按钮底下穿过）；
 *   2. 空闲时命令显示成 `--url 127.0.0.1:0`（端口 0 = "还没算"，但看着就是错的）；
 *   3. 点「开启」失败时错误只活 1.5 秒 —— 轮询把 actionError 一起清掉了。
 *
 * 所以它不是一次性的：改这个面板的样式之前先截一张，改完再截一张，肉眼对。
 *
 * ## 依赖
 *
 * 本机装了 Chrome / Chromium（自动找常见路径，找不到就报错退出，**不**自动下载），
 * 以及一个正在跑的 `dsh web`。
 *
 * 用法：
 *
 *   node scripts/shot-settings.mjs [输出] [端口] [top|bottom] [start|none] [probe|none] [terminal|enter]
 *
 * 第 4 个参数传 `start` 会顺手把隧道开起来（风险确认 → 等 ready），这样能截到
 * "已开启"那一版 —— 命令块、步骤、二维码、自检胶囊都只在那时才出现。
 * 第 5 个参数传 `probe` 会点一次「开始自检」并等它跑完。
 * 第 6 个参数传 `terminal` 会点一次引导块里的「在终端里执行」并等右侧终端起来
 * （用来肉眼确认**命令确实被预填进了终端**，而不是只弹了句提示）；
 * 传 `enter` 在预填之后**再按一下回车**，并把终端屏幕上的文字读回来。
 *
 * ⚠️ `start` 会**真的**在跑着的那个 dsh 上开一条公网隧道。要验证这一版请用隔离实例：
 *
 *   DSH_TUNNEL_STATE_DIR=/tmp/preview dsh web --port 3081 --no-open
 *
 * 并预先写好 `/tmp/preview/settings.json`（`sshdPort` 指向一个假 sshd、
 * `exposeWeb: false`、`mode: process`），**不要**对着用户自己的实例点。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 找一个可用的 Chrome / Chromium。
 *
 * 只查常见路径，不做版本嗅探也不自动下载 —— 这只是个开发期截图工具，
 * 找不到时**明确报错**比猜一个路径然后截出一张空白图好。
 *
 * @returns 可执行文件路径。
 */
function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter((value) => typeof value === 'string' && value !== '')
  const found = candidates.find((value) => existsSync(value))
  if (found === undefined) {
    throw new Error(`找不到 Chrome / Chromium，可用 CHROME_PATH 指定。试过：\n  ${candidates.join('\n  ')}`)
  }
  return found
}

const out = process.argv[2] ?? '/tmp/dsh-tunnel-settings.png'
const dshPort = Number(process.argv[3] ?? 3080)
const where = process.argv[4] ?? 'top'
const start = process.argv[5] === 'start'
const probe = process.argv[6] === 'probe'
const terminal = process.argv[7] === 'terminal' || process.argv[7] === 'enter'
const enter = process.argv[7] === 'enter'
const CHROME = findChrome()
const DEBUG_PORT = 9333

const profile = await mkdtemp(join(tmpdir(), 'dsh-shot-'))
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    `--remote-debugging-port=${String(DEBUG_PORT)}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    '--window-size=1440,940',
    'about:blank',
  ],
  { stdio: 'ignore' },
)

/** 等一小会儿。 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 等 CDP 端点起来。 */
async function endpoint() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${String(DEBUG_PORT)}/json/list`)
      const targets = await response.json()
      const page = targets.find((t) => t.type === 'page')
      if (page !== undefined) return page.webSocketDebuggerUrl
    } catch {
      /* 还没起来 */
    }
    await sleep(250)
  }
  throw new Error('Chrome CDP 没起来')
}

const ws = new WebSocket(await endpoint())
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true })
  ws.addEventListener('error', reject, { once: true })
})

let nextId = 1
const pending = new Map()
ws.addEventListener('message', (event) => {
  const message = JSON.parse(event.data)
  if (message.id !== undefined && pending.has(message.id)) {
    const { resolve, reject } = pending.get(message.id)
    pending.delete(message.id)
    if (message.error !== undefined) reject(new Error(JSON.stringify(message.error)))
    else resolve(message.result)
  }
})

/** 发一条 CDP 命令。 */
function send(method, params = {}) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
}

/** 在页面里求值（返回 JSON）。 */
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (result.exceptionDetails !== undefined) throw new Error(JSON.stringify(result.exceptionDetails))
  return result.result.value
}

const stage = (m) => console.log(`[stage] ${String(Date.now() % 100000)} ${m}`)
stage('CDP 已连接')
await send('Page.enable')
await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', {
  width: 1440,
  height: 940,
  deviceScaleFactor: 2,
  mobile: false,
})
await send('Page.navigate', { url: `http://127.0.0.1:${String(dshPort)}/` })
await sleep(3500)
stage('页面已加载')

// 点侧栏的「设置」，再点左栏的「开发工具」，最后点页面里的「远程接入」页签。
//
// ⚠️ 四个插件的设置页现在是**我们自己那条「开发工具」导航项里的页签**
//    （`settings.section` id `devtools` + 子槽 `devtools.settings.tab`，由外壳包
//    `@zhangzhian/dsh-ide-settings` 拥有），所以路径是
//    设置 → 开发工具 → 远程接入。更早的两版脚本分别点过「设置 → 远程接入」（迁移前）
//    和「设置 → 内置插件 → 远程接入」（第一版整合方案）—— 两条都不存在了，
//    点不到会**静默**截出一张别的页面（第一版就是这样，一张卡片都没截到）。
stage('开始点 设置/开发工具/远程接入')
const clicked = await evaluate(`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const byText = (text) => [...document.querySelectorAll('button, [role="button"], a, li, div')]
    .filter((el) => el.textContent?.trim() === text)
  const click = async (text, tries = 40) => {
    for (let i = 0; i < tries; i += 1) {
      const hit = byText(text).at(-1)
      if (hit) { hit.click(); return true }
      await sleep(250)
    }
    return false
  }
  /*
   * 按"包含"点，但**只在开发工具的卡片里找**：卡片是 button[data-tab]。
   *
   * ⚠️ 不能在整页里按包含找：设置弹窗**背后**的对话列表里就有一条标题含"远程接入"
   *    （用户自己发过的消息），它的 textContent 更短，会被"取最短"那条规则先选中 ——
   *    点下去等于点了背景，弹窗一动不动，而且**不报错**（第一次就踩了这个坑）。
   */
  const clickLoose = async (text, tries = 40) => {
    for (let i = 0; i < tries; i += 1) {
      const hit = [...document.querySelectorAll('button[data-tab]')]
        .find((el) => el.textContent?.includes(text))
      if (hit) { hit.click(); return true }
      await sleep(250)
    }
    return false
  }
  /*
   * 面板自己的页签（role="tab"）：默认停在「dsh Web 隧道」，SSH 那页才有引导块。
   */
  const clickTab = async (text, tries = 40) => {
    for (let i = 0; i < tries; i += 1) {
      const hit = [...document.querySelectorAll('[role="tab"]')]
        .find((el) => el.textContent?.includes(text))
      if (hit) { hit.click(); return true }
      await sleep(250)
    }
    return false
  }
  const settings = await click('设置')
  await sleep(1200)
  const devtools = await click('开发工具')
  await sleep(1500)
  const tunnel = await clickLoose('远程接入')
  await sleep(1800)
  // 面板默认停在「dsh Web 隧道」那一页；这一版要看的是 SSH 页签（引导块在它里面）。
  const sshTab = await clickTab('SSH 隧道')
  await sleep(1500)
  let started = null
  if (${JSON.stringify(start)}) {
    // ★ 第 1 张卡是 SSH 隧道、第 2 张是 dsh Web 隧道，各有各的「开启」。
    started = await click('开启')
    await sleep(900)
    /*
     * 风险确认：勾上"我明白风险"，再点确认。
     *
     * ⚠️ 不能用 document.querySelector('input[type="checkbox"]') 直接找：设置页**自己**
     *    就是一个 dialog，先匹配到的可能是它，里面没有复选框。按那行 label 找才稳。
     */
    for (let i = 0; i < 40; i += 1) {
      const label = [...document.querySelectorAll('label')].find((el) => el.textContent?.includes('我明白风险'))
      const box = label?.querySelector('input[type="checkbox"]')
      if (box) { if (!box.checked) box.click(); break }
      await sleep(250)
    }
    await sleep(300)
    const confirm = await click('确认开启')
    // 等到阶段变成「已开启」（域名出现）。
    for (let i = 0; i < 120; i += 1) {
      if (document.body.innerText.includes('已开启')) break
      await sleep(1000)
    }
    await sleep(1200)
  }
  let probed = null
  if (${JSON.stringify(probe)}) {
    probed = await click('开始自检')
    for (let i = 0; i < 60; i += 1) {
      if (!document.body.innerText.includes('自检中')) break
      await sleep(1000)
    }
    await sleep(1500)
  }
  /*
   * 「在终端里执行」：引导块里那颗按钮。
   *
   * 它会把命令**预填**进右侧终端（TerminalView.write()，不带换行）。xterm 用 canvas
   * 画字，innerText 读不到终端内容 —— 所以这里只回报"点到了没有 / 终端起来了没有"，
   * 命令到底进没进去**看截图**（这就是这个脚本存在的意义）。
   */
  let terminalState = null
  if (${JSON.stringify(terminal)}) {
    const hit = await click('在终端里执行')
    await sleep(4000)
    const hint = [...document.querySelectorAll('.dsh-tunnel-guide-hint')].map((el) => el.innerText)
    terminalState = {
      clicked: hit,
      hint,
      xtermNodes: document.querySelectorAll('.xterm').length,
      canvasNodes: document.querySelectorAll('canvas').length,
    }
  }
  // 把面板滚到顶或底：面板比一屏长，一张图看不完。
  const panel = document.querySelector('.dsh-tunnel-panel')
  let scroller = panel?.parentElement
  while (scroller && scroller.scrollHeight <= scroller.clientHeight + 4) scroller = scroller.parentElement
  const before = scroller ? scroller.scrollTop : -1
  if (scroller) scroller.scrollTop = ${JSON.stringify(where)} === 'bottom' ? scroller.scrollHeight : 0
  await sleep(600)
  // 顺手把面板正文带回来：检查文案（比如有没有漏出来的 markdown 标记）比看图快。
  const panelText = document.querySelector('.dsh-tunnel-panel')?.innerText ?? ''
  return { settings, tunnel, started, probed, terminalState, hasMarkdown: /\\*\\*[^*]+\\*\\*/.test(panelText), scroller: scroller?.className ?? null, before, after: scroller?.scrollTop ?? -1 }
})()`)
console.log(JSON.stringify(clicked, null, 1).slice(0, 900))

/*
 * 第 7 个参数传 `enter` 会**在终端里按一下回车**。
 *
 * 这是"预填"那一步的收尾验证：命令在编辑缓冲里、光标在末尾 —— 按回车之后它会真的
 * 被执行（macOS 上那条 `sudo …` 会就地要密码，不会真改东西，因为没人输密码）。
 * 终端用的是 DOM 渲染器（canvas 数 = 0），所以屏幕文字能直接从 `.xterm-rows` 读出来。
 */
if (enter) {
  const focused = await evaluate(`(() => {
    const ta = document.querySelector('.xterm-helper-textarea')
    if (!ta) return false
    ta.focus()
    return document.activeElement === ta
  })()`)
  const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
  await send('Input.dispatchKeyEvent', { type: 'keyDown', ...key })
  await send('Input.dispatchKeyEvent', { type: 'char', text: '\r', ...key })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
  await sleep(3000)
  const screen = await evaluate(`document.querySelector('.xterm-rows')?.innerText ?? ''`)
  console.log(JSON.stringify({ enter: { focused, screen: screen.slice(-400) } }, null, 1))
}

stage('点击流程结束')
const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
await writeFile(out, Buffer.from(shot.data, 'base64'))
stage(`截图已写入 ${out}`)

ws.close()
chrome.kill('SIGKILL')
await rm(profile, { recursive: true, force: true })
process.exit(0)
