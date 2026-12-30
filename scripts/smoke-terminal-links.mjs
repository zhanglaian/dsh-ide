#!/usr/bin/env node
/**
 * 端到端冒烟：**右侧栏终端被我们的插件接管之后**，输出里的 URL
 * 「Cmd/Ctrl+点击在 DSH 右栏的浏览器页签里打开、普通点击不打开」。
 *
 * ## 为什么需要这个脚本（单测证明不了的部分）
 *
 * `packages/base/dsh-ide-terminal` 的四件事都只在**真实浏览器 + 真 PTY**里才成立：
 *
 *   1. **接管真的发生了**：我们在 `sidebar.right.pane.tab` 里用
 *      `priority: 'extension'` 顶掉了平台内置的 `terminal` 页签。注册表「顶替」
 *      的语义只有平台运行时说了算 —— 单测里注册一个假槽永远「成功」。
 *   2. **链接真的在屏幕上**：URL 定位靠 xterm 的 link provider + DOM 渲染器
 *      （`.xterm-rows` 的行文字），这两样在 jsdom 里都没有。
 *   3. **点击语义是对的**：xterm 的 linkifier 在 **mouseup 时对任何左键点击**
 *      都会调 `activate`，真正区分「开 / 不开」的是插件里对修饰键的判断。
 *      这里用**真鼠标事件**核对：普通点击必须什么都不开；
 *      带激活修饰键的点击必须**在右栏浏览器页签里打开那个地址**，
 *      并且**不能**再调 `window.open`（面板优先，回退才是系统浏览器）。
 *   4. **右下角那个浏览器页签真的收到了地址**：落点靠平台
 *      `ctx.sidebarRight.openTab('browser', { params: { url } })`，页面跑在
 *      `[data-sidebar-browser-frame]`（web 是 iframe）里 —— 只把地址塞进
 *      状态、没让载体真的加载，用户看到的仍是白屏。
 *
 * 另外它还顺手钉住了几个容易悄悄坏掉的东西：右侧栏终端真的能开、
 * 终端里真的能跑命令、输出行真的能被 xterm 渲染成文字。
 *
 * ## 为什么要隔离实例，而不是直接开用户正在用的那个
 *
 * 装插件要改 profile、要重启进程 —— 这些事**绝不能**发生在用户正开着的
 * dsh web 上。所以这里用 `DSH_HOME=<临时目录>/home` 复制一份真实配置
 * （只复制，不写回），在随机端口上起一个**自己的** dsh web 子进程。
 * 脚本只解析**这个子进程** stdout 里的 URL，最后自己杀掉它。
 *
 * ## 为什么复制 profile 之后要重建软链
 *
 * `~/.dsh/profiles/web/node_modules/*` 里的软链是**相对路径**（例如
 * `../../../../../codes/dsh-plugins/packages/base/dsh-ide-git`）。原样复制到
 * 临时目录后，同一个相对路径会解析到临时目录里并不存在的 `codes/`，
 * 插件包直接 import 失败，表现为「插件没加载」而不是报错。所以复制完逐条
 * `readlink` → 按**原树**里的位置 resolve 成绝对路径 → 在副本里重建。
 *
 * ## 本机 Playwright 的特殊处（别照搬别处的写法）
 *
 * - 本机没下载 Playwright 的 chromium，必须用系统 Chrome：
 *   `chromium.launch({ headless: true, channel: 'chrome' })`。
 * - 本仓库根 `package.json` 里**没有** `@playwright/test`（这是刻意的：
 *   它只是个开发期冒烟，不进 CI）。脚本会按顺序尝试：本仓库安装 →
 *   `DSH_PLAYWRIGHT_TEST` 指定的路径 → 邻居 checkout（本机 `~/codes/*`）
 *   里的 `node_modules/@playwright/test`。找不到就 exit 2 并告诉你怎么补。
 *
 * ## 退出码
 *
 * - `0` 全部通过；
 * - `1` 断言失败（接管成功，但「普通点击不开 / Cmd/Ctrl+点击在右栏浏览器打开」
 *   不成立，或仍走了 `window.open`）；
 * - `2` 环境或插件没生效（构建产物缺失、dsh 起不来、页面没有
 *   `[data-devtools-terminal]`、终端没开出来、Playwright/Chrome 不可用）。
 *
 * 失败时会把终端文本、DOM 片段、页面地址打出来，并在仓库 `.tmp/` 留一张
 * 截图；临时 DSH_HOME、dsh 子进程、浏览器都会在 finally 里回收
 * （`DSH_SMOKE_KEEP_TMP=1` 可保留临时目录排查）。
 *
 * 用法：
 *
 *   node scripts/smoke-terminal-links.mjs
 *
 * 前置条件：`pnpm build` 出了 `packages/base/dsh-ide-terminal/client/`，
 * 且 `node scripts/profile-link.mjs` 把插件接进了 `~/.dsh/profiles/web`。
 */
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')

/** 插件名（profile 依赖里按它查；目录名可以不同）。 */
const PLUGIN_NAME = '@zhangzhian/dsh-ide-terminal'
/** 客户端构建产物：缺一个都说明「还没 build」。 */
const BUILD_ARTIFACTS = [
  join(repoRoot, 'packages', 'base', 'dsh-ide-terminal', 'client', 'client.js'),
  join(repoRoot, 'packages', 'base', 'dsh-ide-terminal', 'client', 'chunk-terminal.js'),
]
/** 启动的 dsh 运行环境（dsh remote 的托管运行时；可用环境变量换）。 */
const RUNTIME_DIR = process.env.DSH_RUNTIME_DIR ?? join(homedir(), '.dsh-remote', 'runtime', 'current')
const DSH_BIN = process.env.DSH_BIN ?? join(RUNTIME_DIR, 'bin', 'dsh')
/** 真实配置目录（只读：复制它，绝不写回）。 */
const REAL_HOME = process.env.DSH_REAL_HOME ?? join(homedir(), '.dsh')
/** 探测的 profile 名（dsh web 默认就是它）。 */
const PROFILE = process.env.DSH_PROFILE ?? 'web'
/** 失败截图/成功留档目录。 */
const OUT_DIR = join(repoRoot, '.tmp')

/** 要跑的 URL（整行输出的形态，方便在 `.xterm-rows` 里精确找到那一行）。 */
const TARGET_URL = 'https://example.com/path'
/** 终端里用来产出那行 URL 的命令（用 printf，避免 echo 的引号差异）。 */
const PRINTF_COMMAND = `printf '${TARGET_URL}\\n'`

/** 允许在「插件还没构建」时跑链路基线（默认不允许 —— 没产物跑出来的东西没有意义）。 */
const ALLOW_UNBUILT = process.env.DSH_SMOKE_UNBUILT_OK === '1'
/** 失败时保留临时 DSH_HOME（默认删掉，别在 /tmp 里攒垃圾）。 */
const KEEP_TMP = process.env.DSH_SMOKE_KEEP_TMP === '1'

/* ------------------------------------------------------------------ *
 * 公共小工具
 * ------------------------------------------------------------------ */

/** 打印一行阶段日志（带毫秒时间戳，方便判断卡在哪一步）。 */
const stage = (message) => console.log(`[smoke] ${String(Date.now() % 100000)} ${message}`)

/** 等一小会儿。 */
const sleep = (milliseconds) => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds))

/** 「环境/前置条件不满足」的专用错误（统一映射成退出码 2）。 */
class EnvironmentError extends Error {}

/**
 * 环境/前置条件不满足时的统一出口（退出码 2）。
 *
 * ★ 用抛错而不是直接 `process.exit`：调用它的时候可能已经起来了浏览器和
 *   dsh 子进程，直接 exit 会把它们留成孤儿进程。抛到最外层，先 cleanup 再退。
 *
 * @param message - 给人看的原因。
 */
function abortEnvironment(message) {
  throw new EnvironmentError(message)
}

/**
 * 按顺序解析 Playwright。
 *
 * 为什么不直接 `import('@playwright/test')`：本仓库刻意没有这个 devDependency
 * （冒烟脚本不进 CI），但本机邻居 checkout（dsh-electron）里有一份可用的。
 * 先试正常解析，失败再退到显式路径 / 邻居目录，最后给出可操作的报错。
 *
 * @returns Playwright 模块命名空间。
 */
async function loadPlaywright() {
  try {
    return await import('@playwright/test')
  } catch {
    /* 本仓库没装，继续找 */
  }
  const candidates = []
  if (typeof process.env.DSH_PLAYWRIGHT_TEST === 'string' && process.env.DSH_PLAYWRIGHT_TEST !== '') {
    candidates.push(
      process.env.DSH_PLAYWRIGHT_TEST.endsWith('.mjs')
        ? process.env.DSH_PLAYWRIGHT_TEST
        : join(process.env.DSH_PLAYWRIGHT_TEST, 'index.mjs'),
    )
  }
  // 邻居 checkout：同一台机器上开发 dsh-electron 时那份依赖可以直接借用。
  const codesDir = join(homedir(), 'codes')
  if (existsSync(codesDir)) {
    for (const entry of readdirSync(codesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      candidates.push(join(codesDir, entry.name, 'node_modules', '@playwright', 'test', 'index.mjs'))
    }
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      return await import(pathToFileURL(candidate).href)
    } catch (error) {
      console.error(`[smoke] 从 ${candidate} 加载 Playwright 失败：${error.message}`)
    }
  }
  abortEnvironment(
    '找不到可用的 Playwright。\n' +
      '  这个脚本用 Playwright 驱动系统 Chrome（本机没下载 Playwright 自带浏览器）。\n' +
      '  任选一种：\n' +
      '    · 在本仓库装一份开发依赖：pnpm add -D @playwright/test\n' +
      '    · 用 DSH_PLAYWRIGHT_TEST=<checkout>/node_modules/@playwright/test 指向已有安装',
  )
}

/* ------------------------------------------------------------------ *
 * 隔离 DSH_HOME：复制真实配置，重建软链
 * ------------------------------------------------------------------ */

/**
 * 把副本里所有软链改写成**绝对路径**，指向原树里的解析结果。
 *
 * 相对软链是这里唯一的坑：副本换个位置之后，同一个相对路径会指到别处（通常是
 * 不存在的临时目录），插件 import 直接失败。所以按「原树里同位置的目录」解析。
 *
 * @param copyRoot - 副本根目录（`<tmp>/home/profiles`）。
 * @param originalRoot - 原树根目录（`~/.dsh/profiles`）。
 */
function relinkAsAbsolute(copyRoot, originalRoot) {
  let count = 0
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isSymbolicLink()) {
        const rawTarget = readlinkSync(full)
        // 副本与原树结构相同：按副本里的相对位置找到原树里的同一个目录。
        const originalDir = join(originalRoot, dirname(full).slice(copyRoot.length))
        const resolvedTarget = resolve(originalDir, rawTarget)
        // unlink 而不是 rm：软链本身不是目录（避免递归删到目标）。
        unlinkSync(full)
        symlinkSync(resolvedTarget, full)
        count += 1
      } else if (entry.isDirectory()) {
        walk(full)
      }
    }
  }
  walk(copyRoot)
  return count
}

/**
 * 把副本 profile 里「显式关掉右栏浏览器」那一行拧回 `disabled: false`。
 *
 * 为什么需要：`ui-sidebar-browser` 在 web-app 的 bundle 层默认是关的，我们清单包的
 * `browser.patch.yml` 把它打开；但 **profile 层最后应用**，用户手写一条
 * `- id: ui-sidebar-browser` + `disabled: true` 会把它重新关掉。那种环境下本冒烟
 * 必然失败，可失败原因是「用户配置」而不是「插件坏了」。为了不让冒烟误诊，只在
 * **临时副本**里把这一行改回打开（真实 profile 不写回），并返回状态给调用方打日志。
 *
 * @param patchPath - 副本里的 `profiles/<name>/cordis.patch.yml`。
 * @returns `'forced'`（改回打开）、`'already'`（本来就打开）、`'absent'`（没有这一行）、
 *   `'no-file'`（没有 patch 文件）。
 */
async function normalizeBrowserRow(patchPath) {
  if (!existsSync(patchPath)) return 'no-file'
  const text = await readFile(patchPath, 'utf8')
  const lines = text.split('\n')
  const idLine = lines.findIndex((line) => /^-\s+id:\s*["']?ui-sidebar-browser["']?\s*$/u.test(line))
  if (idLine < 0) return 'absent'
  // 条目范围：到下一个顶层 `- ` 行（或文件末尾）为止。
  let end = idLine + 1
  while (end < lines.length && !/^-\s/u.test(lines[end] ?? '')) end += 1
  for (let index = idLine + 1; index < end; index += 1) {
    const match = /^(\s*)disabled:\s*true\s*$/u.exec(lines[index] ?? '')
    if (match === null) continue
    lines[index] = `${match[1]}disabled: false`
    await writeFile(patchPath, lines.join('\n'))
    return 'forced'
  }
  return 'already'
}

/**
 * 造一个隔离的 `DSH_HOME`：只复制配置，不碰真实目录。
 *
 * @returns `{ tmpRoot, home }`。
 */
async function prepareIsolatedHome() {
  const realProfiles = join(REAL_HOME, 'profiles')
  if (!existsSync(realProfiles)) {
    abortEnvironment(`找不到真实配置目录：${realProfiles}\n  （用 DSH_REAL_HOME 指向真实的 dsh home）`)
  }
  const tmpRoot = await mkdtemp(join(tmpdir(), 'dsh-smoke-terminal-links-'))
  try {
    const home = join(tmpRoot, 'home')
    await mkdir(home, { recursive: true })

    stage(`复制配置到隔离 home：${home}`)
    await cp(realProfiles, join(home, 'profiles'), { recursive: true, force: true, verbatimSymlinks: false })
    const relinked = relinkAsAbsolute(join(home, 'profiles'), realProfiles)
    stage(`重建软链 ${relinked} 条（相对 → 绝对）`)

    // 这个冒烟要验的是「点链接有没有在右栏浏览器里打开」，所以**必须**有那个页签。
    // 用户可能在 profile 里显式关掉过它（profile 层最后应用，bundle 的
    // browser.patch.yml 覆盖不了 `disabled: true`）—— 那会让本脚本 exit 1，
    // 看起来像代码回归。所以只在**临时副本**里把它拧回 `disabled: false`；
    // 真实 profile 一个字节都不动，并在日志里说明。
    const opened = await normalizeBrowserRow(join(home, 'profiles', PROFILE, 'cordis.patch.yml'))
    if (opened === 'forced') {
      console.warn(
        `[smoke] 注意：profile ${PROFILE} 里显式关掉了 ui-sidebar-browser；` +
          '本次冒烟只在临时副本里打开了它（真实 profile 未改）。',
      )
    }

    // 这些不是 profile 的一部分，但真实实例里有；缺了会走到别的首次启动路径上。
    // 一律「有就复制，没有就跳过」：它们对断言不是必需的，只是让页面形态更接近真实。
    const optional = [
      { from: join(REAL_HOME, 'storages', 'workspace.json'), to: join(home, 'storages', 'workspace.json') },
      { from: join(REAL_HOME, '.credentials.yaml'), to: join(home, '.credentials.yaml') },
      { from: join(REAL_HOME, 'dshIDE'), to: join(home, 'dshIDE') },
    ]
    for (const item of optional) {
      if (!existsSync(item.from)) continue
      await mkdir(dirname(item.to), { recursive: true })
      await cp(item.from, item.to, { recursive: true, force: true })
    }
    return { tmpRoot, home }
  } catch (error) {
    // 复制到一半失败：别把临时目录留在 /tmp 里。
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

/* ------------------------------------------------------------------ *
 * 起隔离的 dsh web
 * ------------------------------------------------------------------ */

/**
 * 在隔离 home 上起一个 dsh web 子进程，只解析**它自己** stdout 里的 URL。
 *
 * ★ 不要传 `--no-open`：真实 profile 里装了 `dsh-shutup` 这个 bundle，它把
 *   `--no-open` **反转**了（默认安静、传了反而真的去开浏览器）。这里还额外
 *   设置 `SSH_CONNECTION` —— 上游 web-app 的判断是
 *   `handoffBrowser = openBrowser && !launchedThroughSsh(...)`，进程看到 SSH
 *   环境就绝不会去拉起系统浏览器。两道保险，避免在用户桌面弹出窗口。
 *
 * @param home - 隔离 home。
 * @returns `{ child, url, stdoutRef, stderrRef }`。
 */
async function startIsolatedServer(home) {
  if (!existsSync(DSH_BIN)) {
    abortEnvironment(`找不到 dsh 可执行文件：${DSH_BIN}\n  （用 DSH_BIN / DSH_RUNTIME_DIR 指向本机的 dsh 运行时）`)
  }
  const child = spawn(DSH_BIN, ['web', '--port', '0'], {
    cwd: RUNTIME_DIR,
    // 独立进程组：退出时能把这个进程和它拉起的 PTY 子进程一起收干净。
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DSH_HOME: home, SSH_CONNECTION: 'dsh-smoke-terminal-links' },
  })
  // 先登记，失败时最外层 cleanup 才能保证收掉它（包括 PTY 子进程）。
  resources.child = child
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk)
    if (stdout.length > 200_000) stdout = stdout.slice(-100_000)
  })
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
    if (stderr.length > 200_000) stderr = stderr.slice(-100_000)
  })

  const deadline = Date.now() + 180_000
  let url = null
  while (Date.now() < deadline) {
    // 只认「dsh web: http://…」这一行；别的插件也会打日志，不能按包含 http 找。
    const matched = stdout.match(/dsh web: (https?:\/\/\S+)/)
    if (matched !== null) {
      url = matched[1]
      break
    }
    if (child.exitCode !== null) break
    await sleep(200)
  }
  if (url === null) {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
    resources.child = null
    abortEnvironment(
      '隔离实例没起来（没等到 "dsh web: http://…"）。\n' +
        `  dsh：${DSH_BIN}\n` +
        `  DSH_HOME：${home}\n` +
        `  stdout 末尾：\n${stdout.slice(-3000)}\n` +
        `  stderr 末尾：\n${stderr.slice(-3000)}`,
    )
  }
  stage(`隔离实例已就绪：${url}`)
  return { child, url, stdoutRef: () => stdout, stderrRef: () => stderr }
}

/* ------------------------------------------------------------------ *
 * 页面操作：关弹层 → 新会话 → 开右侧栏终端
 * ------------------------------------------------------------------ */

/**
 * 关掉首开弹层（「预览版说明」和/或「开始使用」）。
 *
 * ★ 不能「看一眼没有就收工」：外壳挂上之后引导弹层还要再过几百毫秒才挂载，
 *   早退的话后面点「新建会话」会被弹层背后的遮罩拦住（Playwright 报
 *   "mask intercepts pointer events"，看起来像按钮点不动）。
 *   所以这里等一个「安静窗口」：连续一段时间没有可见弹层，才算真的没有。
 */
async function dismissOverlays(page) {
  const deadline = Date.now() + 30_000
  let quietSince = null
  while (Date.now() < deadline) {
    // 层 1：「预览版说明」→「继续」（profile 里可能已经确认过，那就不会出现）。
    const continueButton = page.getByRole('button', { name: '继续', exact: true }).first()
    if ((await continueButton.count()) > 0 && (await continueButton.isVisible().catch(() => false))) {
      await continueButton.click()
      stage('关掉「预览版说明」')
      quietSince = null
      await page.waitForTimeout(500)
      continue
    }
    // 层 2：「开始使用」引导 → aria-label「关闭」（★ 必须限定在这个弹层里点，
    // 页面上别处也有 aria-label="关闭"，直接按 label 找会点到别人）。
    const onboarding = page.locator('[role="dialog"][aria-label="开始使用"]')
    if ((await onboarding.count()) > 0 && (await onboarding.isVisible().catch(() => false))) {
      const closeButton = onboarding.locator('button[aria-label="关闭"]').first()
      if ((await closeButton.count()) > 0) await closeButton.click()
      stage('关掉「开始使用」')
      quietSince = null
      await page.waitForTimeout(500)
      continue
    }
    // 没有可关的弹层：连续 2 秒都安静，就认为首开弹层阶段结束了。
    if (quietSince === null) quietSince = Date.now()
    if (Date.now() - quietSince > 2000) return
    await page.waitForTimeout(200)
  }
}

/** 等主界面挂上（侧栏的「新建会话」按钮出现 = 应用外壳已经渲染完）。 */
async function waitForAppShell(page) {
  const selectors = ['button[aria-label="新建会话"]', 'button[aria-label="New session"]']
  await page.waitForFunction(
    (list) => list.some((selector) => document.querySelector(selector) !== null),
    selectors,
    { timeout: 90_000 },
  )
}

/** 点「新会话」：让右侧栏终端有一个确切的会话作用域。 */
async function clickNewSession(page) {
  // 图标那颗按钮的 aria-label 也是「新建会话」，但它没有文字；用 hasText 排除掉。
  const withText = page.locator('button[aria-label="新建会话"]').filter({ hasText: '新会话' }).first()
  if ((await withText.count()) > 0) {
    await withText.click()
    return
  }
  // 英文界面/结构微调时的退路：按可见文字找最靠后的那颗（侧栏列表里的那颗）。
  await page.getByRole('button', { name: /新建会话|New session/ }).last().click()
}

/**
 * 打开页面、关弹层、新建会话、快捷键开右侧栏终端，等终端渲染出来。
 *
 * @param page - Playwright 页面。
 * @param url - 隔离实例地址。
 */
async function openTerminal(page, url) {
  stage('打开隔离实例页面')
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90_000 })
  await waitForAppShell(page)
  stage('应用外壳已挂载')

  await dismissOverlays(page)
  await clickNewSession(page)
  stage('已新建会话')
  await page.waitForTimeout(600)

  // Control+Backquote 是平台「开关右侧栏」的快捷键（终端页签在右侧栏里）。
  await page.keyboard.press('Control+Backquote')
  stage('已按 Control+Backquote 开右侧栏')

  const xtermAppeared = await page
    .locator('.xterm')
    .first()
    .waitFor({ state: 'visible', timeout: 45_000 })
    .then(() => true)
    .catch(() => false)
  if (!xtermAppeared) return false
  // 让 xterm 把第一帧（shell 提示符）画完。
  await page.waitForTimeout(2500)
  return true
}

/**
 * 等终端把 shell 提示符画出来（等不到也继续：后面命令发出去还有 30 秒兜底）。
 *
 * 为什么不能只等 `.xterm` 可见：xterm 先挂载、PTY 与 shell 稍后才就绪。
 * 太早把 `printf` 打进去，输入可能落在 shell 启动之前的空档里丢掉，
 * 表现为「屏幕一直没有那行 URL」，看起来像链接能力坏了，其实是没进去。
 */
async function waitForTerminalReady(page) {
  await page
    .waitForFunction(
      () => {
        const rows = document.querySelector('[data-devtools-terminal] .xterm-rows')
        const text = (rows === null ? '' : rows.innerText).trim()
        // 常见的提示符结尾：% $ # ❯ > »（zsh / bash / fish / 各种主题）。
        return /[%$#❯>»]\s*$/u.test(text)
      },
      null,
      { timeout: 15_000 },
    )
    .catch(() => {})
  await page.waitForTimeout(800)
}

/* ------------------------------------------------------------------ *
 * 断言/诊断
 * ------------------------------------------------------------------ */

/** 收集到的页面错误（pageerror + console.error，资源加载失败不算）。 */
const pageErrors = []

/** 把页面里的失败现场打出来（终端文本 / DOM 片段 / 页面地址 + 截图）。 */
async function dumpFailure(page, reason) {
  console.error(`\n[smoke] ${reason}`)
  const pageUrl = page.url()
  const terminalText = await page
    .evaluate(() => {
      const rows = document.querySelector('[data-devtools-terminal] .xterm-rows, .xterm-rows')
      return rows === null ? '(没有 .xterm-rows)' : rows.innerText.slice(-1500)
    })
    .catch((error) => `(读取失败：${error.message})`)
  const domSnippet = await page
    .evaluate(() => {
      const root = document.querySelector('[data-devtools-terminal]')
      const terminal = document.querySelector('.xterm')
      // 右栏浏览器页签的载体：正常是 iframe（web）或 webview（桌面 carrier）。
      const frames = [...document.querySelectorAll('[data-sidebar-browser-frame]')].map((element) => ({
        tag: element.tagName.toLowerCase(),
        src: element.getAttribute('src'),
      }))
      // 地址栏：面板打开过的话会在这里看到地址（取不到就算了，只为排查）。
      const address = [...document.querySelectorAll('input')]
        .map((input) => input.value)
        .filter((value) => /^https?:\/\//u.test(value))
      // 右栏状态：没展开 / 开了 tab 但正文没挂 / 偷偷走了 window.open，三种失败要能分开。
      const chips = [...document.querySelectorAll('[data-sidebar-right-session] [data-dockkit-tab]')].map(
        (chip) => (chip.textContent ?? '').trim(),
      )
      return {
        takeoverRoot: root === null ? '(没有 [data-devtools-terminal])' : root.outerHTML.slice(0, 600),
        xterm: terminal === null ? '(没有 .xterm)' : terminal.outerHTML.slice(0, 300),
        xtermCount: document.querySelectorAll('.xterm').length,
        takeoverCount: document.querySelectorAll('[data-devtools-terminal]').length,
        browserFrames: frames,
        browserAddress: address,
        rightPaneOpen: document.querySelector('[data-sidebar-right-open]') !== null,
        rightTabChips: chips,
        smokeOpens: window.__smokeOpens ?? [],
      }
    })
    .catch((error) => ({ error: error.message }))
  let shotPath = null
  try {
    await mkdir(OUT_DIR, { recursive: true })
    shotPath = join(OUT_DIR, `terminal-links-failure-${Date.now()}.png`)
    await page.screenshot({ path: shotPath, timeout: 10_000 })
  } catch {
    shotPath = null
  }
  console.error(`  页面地址：${pageUrl}`)
  console.error(`  终端文本（末尾）：\n${terminalText}`)
  console.error(`  DOM 片段：${JSON.stringify(domSnippet, null, 1)}`)
  if (shotPath !== null) console.error(`  截图：${shotPath}`)
  if (pageErrors.length > 0) {
    console.error('  页面错误：')
    for (const item of pageErrors.slice(-10)) console.error(`    - ${item}`)
  }
}

/**
 * 等终端里出现「整行就是 URL」的那一行，并算出 URL 文本在屏幕上的坐标。
 *
 * 为什么用 TreeWalker + Range：xterm 的 DOM 渲染器把一行拆成一堆 `<span>`，
 * 直接读行元素拿不到子串的精确位置。Range 可以只框住 URL 那一段，拿到的
 * `getBoundingClientRect()` 就是「这几个字」的位置。
 *
 * @param page - 页面。
 * @param url - 目标 URL。
 * @returns `{ point, screen, rowText }`，或抛错说明没找到。
 */
async function locateUrlInTerminal(page, url) {
  // 先等那一行出现（shell 可能刚起来，命令还在路上）。
  await page.waitForFunction(
    (target) => {
      const rows = document.querySelectorAll('[data-devtools-terminal] .xterm-rows > div')
      return [...rows].some((row) => (row.textContent ?? '').trim() === target)
    },
    url,
    { timeout: 30_000 },
  )
  const hit = await page.evaluate((target) => {
    const rows = [...document.querySelectorAll('[data-devtools-terminal] .xterm-rows > div')]
    // 优先「整行就是 URL」：输入的那条命令里也含 URL（前面有 `printf '`），
    // 只有输出行是干净的。找不到再退到「行里包含 URL」。
    const exact = rows.find((row) => (row.textContent ?? '').trim() === target)
    const fallback = rows.find((row) => (row.textContent ?? '').includes(target))
    const row = exact ?? fallback
    if (row === undefined) return { error: '没有找到包含 URL 的行', rows: rows.map((r) => r.textContent) }
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
    let node = null
    let offset = -1
    while (walker.nextNode()) {
      const candidate = walker.currentNode
      const found = (candidate.data ?? '').indexOf(target)
      if (found >= 0) {
        node = candidate
        offset = found
        break
      }
    }
    if (node === null) return { error: '行里没有 URL 文本节点' }
    const range = document.createRange()
    range.setStart(node, offset)
    range.setEnd(node, offset + target.length)
    const rect = range.getBoundingClientRect()
    const screenElement = document.querySelector('[data-devtools-terminal] .xterm-screen')
    if (screenElement === null) return { error: '没有 .xterm-screen' }
    const screen = screenElement.getBoundingClientRect()
    return {
      point: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
      screen: { x: screen.x, y: screen.y, width: screen.width, height: screen.height },
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      rowText: (row.textContent ?? '').trim(),
      rowIndex: rows.indexOf(row),
    }
  }, url)
  if (hit.error !== undefined) {
    throw new Error(`${hit.error}; 当前行：${JSON.stringify(hit.rows?.slice(-5) ?? [])}`)
  }
  return hit
}

/**
 * 数右栏的页签 chip 个数。
 *
 * ## 为什么数 chip 而不是数 iframe
 *
 * 「一次点击会不会开出两个页签」用 `[data-sidebar-browser-frame]` 数是数不准的：
 * 平台的页签正文只在**激活**页签时挂载（`keepMounted` 仅桌面 carrier 为 true），
 * 所以开了两个 tab 也可能只有一个 iframe。chip 是用户真正看见的那排页签
 * （`data-dockkit-tab` 由平台的 dockkit 渲染）。
 *
 * @param page - Playwright 页面。
 * @returns 右栏某会话容器里的页签 chip 数量。
 */
async function countTabs(page) {
  return page.evaluate(
    () => document.querySelectorAll('[data-sidebar-right-session] [data-dockkit-tab]').length,
  )
}

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */

/** 运行中的资源，统一在 finally 里回收。 */
const resources = {
  /** @type {import('node:child_process').ChildProcess | null} */
  child: null,
  /** @type {import('@playwright/test').Browser | null} */
  browser: null,
  /** @type {string | null} */
  tmpRoot: null,
}

/** 收掉自己拉起来的进程/浏览器/临时目录（SIGKILL 兜底）。 */
async function cleanup() {
  if (resources.browser !== null) {
    await resources.browser.close().catch(() => {})
    resources.browser = null
  }
  const child = resources.child
  if (child !== null && child.exitCode === null) {
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      child.kill('SIGTERM')
    }
    for (let i = 0; i < 40 && child.exitCode === null; i += 1) await sleep(100)
    if (child.exitCode === null) {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
    resources.child = null
  }
  if (resources.tmpRoot !== null) {
    if (KEEP_TMP) {
      console.log(`[smoke] 保留临时 DSH_HOME：${resources.tmpRoot}（DSH_SMOKE_KEEP_TMP=1）`)
    } else {
      await rm(resources.tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
    }
    resources.tmpRoot = null
  }
}

/** 主流程；返回退出码。 */
async function main() {
  /* 0. 前置条件：构建产物 + 插件真的接进了 profile。 */
  const missing = BUILD_ARTIFACTS.filter((artifact) => !existsSync(artifact))
  if (missing.length > 0) {
    const message =
      '插件构建产物不存在（还没 build，或 build 失败）：\n' +
      missing.map((artifact) => `  - ${artifact}`).join('\n') +
      '\n  先跑：\n' +
      '    pnpm --filter @zhangzhian/dsh-ide-terminal build\n' +
      '    node scripts/profile-link.mjs\n' +
      '  然后重跑本脚本（每次都会重新复制 profile，不用管旧实例）。'
    if (!ALLOW_UNBUILT) abortEnvironment(message)
    console.warn(`\n[smoke] 警告：${message}\n（DSH_SMOKE_UNBUILT_OK=1：只跑链路基线，跳过「接管」断言）\n`)
  }

  const profilePackageJson = join(REAL_HOME, 'profiles', PROFILE, 'package.json')
  if (existsSync(profilePackageJson)) {
    const manifest = JSON.parse(await readFile(profilePackageJson, 'utf8'))
    if (manifest.dependencies?.[PLUGIN_NAME] === undefined) {
      const message =
        `插件还没接进 profile ${PROFILE}：${profilePackageJson} 的 dependencies 里没有 ${PLUGIN_NAME}。\n` +
        '  先跑：node scripts/profile-link.mjs（它会写依赖并执行 pnpm install）\n' +
        '  然后重跑本脚本。'
      if (!ALLOW_UNBUILT) abortEnvironment(message)
      console.warn(`\n[smoke] 警告：${message}\n（DSH_SMOKE_UNBUILT_OK=1：只跑链路基线）\n`)
    }
  }

  /* 1. Playwright + 系统 Chrome。 */
  const { chromium } = await loadPlaywright()
  let browser
  try {
    browser = await chromium.launch({ headless: true, channel: 'chrome' })
  } catch (error) {
    abortEnvironment(
      '系统 Chrome 起不来（本机 Playwright 没下载自己的浏览器，必须用系统 Chrome）。\n' +
        `  chromium.launch({ channel: 'chrome' }) 报错：${error.message}\n` +
        '  确认已安装 Google Chrome，或改装 Chrome 后重试。',
    )
  }
  resources.browser = browser
  stage('浏览器已启动（系统 Chrome，headless）')

  /* 2. 隔离 home + 起服务。 */
  const { tmpRoot, home } = await prepareIsolatedHome()
  resources.tmpRoot = tmpRoot
  const server = await startIsolatedServer(home)

  /* 3. 页面。 */
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  // 断言要网络无关：把 example.com 的请求就地回掉，弹窗不依赖外网。
  await context.route('https://example.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<title>opened</title><p>opened</p>' }),
  )
  const page = await context.newPage()
  page.on('pageerror', (error) => pageErrors.push(`pageerror: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const text = message.text()
    // 资源 404 是噪音（favicon 之类），真正的渲染/加载错误才收。
    if (text.startsWith('Failed to load resource')) return
    pageErrors.push(`console.error: ${text.slice(0, 400)}`)
  })

  // 页面新开的页签（弹窗）：Ctrl/Cmd+点击必须恰好产生一个。
  const popups = []
  context.on('page', (opened) => {
    if (opened !== page) popups.push(opened)
  })

  const terminalOpened = await openTerminal(page, server.url)
  if (!terminalOpened) {
    await dumpFailure(page, '右侧栏终端没有出现（等了 45 秒都没看到 .xterm）')
    console.error('  dsh stdout 末尾：\n' + server.stdoutRef().slice(-3000))
    if (server.stderrRef().length > 0) console.error('  dsh stderr 末尾：\n' + server.stderrRef().slice(-3000))
    return 2
  }

  /* 4. 断言 A：终端真的被我们的插件接管了。 */
  const takeover = await page
    .waitForFunction(
      () => {
        const root = document.querySelector('[data-devtools-terminal]')
        return root !== null && root.querySelector('.xterm') !== null
      },
      null,
      { timeout: 20_000 },
    )
    .then(() => true)
    .catch(() => false)
  if (!takeover) {
    await dumpFailure(page, '页面里没有 [data-devtools-terminal]（终端仍由平台渲染，插件没生效）')
    console.error(
      '\n  可能原因：\n' +
        '    1. 插件没构建：pnpm --filter @zhangzhian/dsh-ide-terminal build\n' +
        '    2. 插件没接进 profile：node scripts/profile-link.mjs（脚本每次会重新复制 profile）\n' +
        '    3. 插件 host/client 半加载失败：看上面 dsh stdout/stderr 里的 failed to import\n' +
        `  dsh stdout 末尾：\n${server.stdoutRef().slice(-3000)}`,
    )
    if (server.stderrRef().length > 0) console.error(`  dsh stderr 末尾：\n${server.stderrRef().slice(-3000)}`)
    return 2
  }
  stage('✓ 终端已被插件接管（[data-devtools-terminal] + .xterm）')

  /* 5. 在终端里跑命令，产出「整行就是 URL」的输出。 */
  await waitForTerminalReady(page)
  // 把首屏（shell 提示符）打出来：它同时证明 PTY 仍是平台 ctx.webTerminals 在跑，
  // 不是我们自己伪造的一块 DOM。
  const promptText = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-devtools-terminal] .xterm-rows > div')]
    return rows.map((row) => (row.textContent ?? '').trimEnd()).filter((text) => text !== '').slice(-2).join(' | ')
  })
  stage(`终端已出提示符：${JSON.stringify(promptText.slice(-160))}`)
  const terminalTextarea = page.locator('[data-devtools-terminal] .xterm-helper-textarea')
  await terminalTextarea.focus()
  await page.keyboard.type(PRINTF_COMMAND)
  await page.keyboard.press('Enter')
  stage(`已在终端执行：${PRINTF_COMMAND}`)

  let hit
  try {
    hit = await locateUrlInTerminal(page, TARGET_URL)
  } catch (error) {
    await dumpFailure(page, `终端里没有渲染出目标 URL：${error.message}`)
    return 1
  }
  stage(`找到 URL 文本：${JSON.stringify({ row: hit.rowIndex, rowText: hit.rowText })}`)

  /* 6. 记录 window.open 的实参（网络无关：只看调用，不依赖页面加载）。 */
  /*
   * 新行为下这里**应该永远是空的**：点击优先在 DSH 右栏的浏览器页签里打开，
   * 只有面板不可用才回退 `window.open`。所以这份记录同时是「没有偷偷跳系统
   * 浏览器」的证据。
   */
  await page.evaluate(() => {
    window.__smokeOpens = []
    window.__smokeOriginalOpen = window.open.bind(window)
    window.open = (...args) => {
      window.__smokeOpens.push(args)
      return window.__smokeOriginalOpen(...args)
    }
  })
  const readOpens = () => page.evaluate(() => window.__smokeOpens ?? [])

  /* 7. 断言 B：普通点击 → 不打开（0 次 window.open、0 个新页签、0 个面板）。 */
  const popupsBeforePlain = popups.length
  // 基线：右栏此刻应该只有终端自己的那一个 chip。
  const chipsBase = await countTabs(page)
  await page.evaluate(() => {
    window.__smokeOpens = []
  })
  await page.mouse.click(hit.point.x, hit.point.y)
  await page.waitForTimeout(900)
  const plainOpens = await readOpens()
  const plainPopupCount = popups.length - popupsBeforePlain
  // 光「不调 window.open」不够：普通点击要是偷偷开了面板，用户点一下选字就跳走了。
  // 数**页签 chip** 而不是 iframe：非激活页签不挂 body，数 iframe 会漏。
  const chipsAfterPlain = await countTabs(page)
  const plainFrames = await page.evaluate(
    () => document.querySelectorAll('[data-sidebar-browser-frame]').length,
  )
  const failures = []
  if (plainOpens.length !== 0) failures.push(`普通点击调用了 window.open ${plainOpens.length} 次（应为 0）：${JSON.stringify(plainOpens)}`)
  if (plainPopupCount !== 0) failures.push(`普通点击开出了 ${plainPopupCount} 个新页签（应为 0）`)
  if (chipsBase < 1) failures.push(`右栏连终端页签 chip 都没有（${chipsBase} 个）—— 终端可能没接管成功`)
  if (chipsAfterPlain !== chipsBase) failures.push(`普通点击后右栏页签数从 ${chipsBase} 变成了 ${chipsAfterPlain}（应不变）`)
  if (plainFrames !== 0) failures.push(`普通点击在右栏打开了 ${plainFrames} 个浏览器页签（应为 0）`)
  if (failures.length === 0) console.log('  ✓ 普通点击：不打开（window.open 0 次、无新页签、无面板）')

  /* 8. 断言 C：Cmd/Ctrl+点击 → 在 DSH 右栏的浏览器页签里打开，且不跳系统浏览器。 */
  /*
   * ★ macOS 上「Ctrl+点击」会被 Chromium 当成**右键**（系统约定），xterm 的
   *   linkifier 只处理左键，所以真正能激活的是 **Cmd(Meta)**；插件里
   *   `isActivation()` 两个修饰键都认。非 macOS 用 Control。
   */
  const activationModifier = process.platform === 'darwin' ? 'Meta' : 'Control'
  const position = { x: hit.point.x - hit.screen.x, y: hit.point.y - hit.screen.y }
  const popupsBeforeActivation = popups.length
  await page.evaluate(() => {
    window.__smokeOpens = []
  })
  await page
    .locator('[data-devtools-terminal] .xterm-screen')
    .click({ position, modifiers: [activationModifier] })

  // 等右栏浏览器页签真的把页面装进载体。web 平台的标记来自
  // `dsh-client-ui-sidebar-browser`：`element.dataset.sidebarBrowserFrame = 'iframe'`
  // （桌面端 carrier 那条分支是 `'webview'`，冒烟只在 web 上跑）。
  const panelFrame = page.locator('[data-sidebar-browser-frame]').first()
  const panelAppeared = await panelFrame
    .waitFor({ state: 'attached', timeout: 20_000 })
    .then(() => true)
    .catch(() => false)
  const panelTag = panelAppeared ? await panelFrame.evaluate((element) => element.tagName.toLowerCase()) : null
  const panelUrl = panelAppeared ? await panelFrame.getAttribute('src') : null
  // 再把「页面真的加载了」也钉住：route 把 example.com 回成固定 HTML，
  // 所以 iframe 里出现那段文字 = 地址真的交给了面板去加载，不是只画了壳。
  const panelLoaded =
    panelAppeared && panelTag === 'iframe'
      ? await page
          .frameLocator('[data-sidebar-browser-frame]')
          .locator('p')
          .first()
          .waitFor({ state: 'visible', timeout: 20_000 })
          .then(() => true)
          .catch(() => false)
      : false
  // 给 window.open 一点时间被调用（如果实现退化回旧行为，这里会抓到）。
  await sleep(500)
  const activationOpens = await readOpens()
  const activationPopups = popups.length - popupsBeforeActivation
  // 一次点击 = 一个新页签（`browser` kind 是 multiple: true，不去重）：
  // chip 增量必须正好 1，多了说明一次点击开出了两个面板。
  const chipsAfterActivation = await countTabs(page)
  // 地址栏里的值也要是那个地址（zh / en 的 aria-label 都含 "HTTP(S)"；
  // 找不到就当这条不适用 —— iframe 的 src 断言已经足够定性）。
  const addressValue = await page
    .locator('input[aria-label*="HTTP(S)"]')
    .first()
    .inputValue({ timeout: 3_000 })
    .catch(() => null)

  if (!panelAppeared) {
    failures.push(
      `${activationModifier}+点击没有在右栏打开浏览器页签（20 秒内没有 [data-sidebar-browser-frame]）。` +
        '要么插件还是 window.open（旧行为），要么 profile 没启用 browser 页签',
    )
  } else if (panelTag !== 'iframe') {
    failures.push(`右栏浏览器的载体应是 web 的 iframe，实际 <${String(panelTag)}>`)
  } else if (panelUrl !== TARGET_URL) {
    failures.push(`右栏浏览器载入的地址不对：${JSON.stringify(panelUrl)}（应为 ${TARGET_URL}）`)
  }
  if (chipsAfterActivation - chipsBase !== 1) {
    failures.push(`一次点击后右栏页签数从 ${chipsBase} 变成了 ${chipsAfterActivation}（应 +1）`)
  }
  if (panelAppeared && addressValue !== null && addressValue !== TARGET_URL) {
    failures.push(`右栏浏览器地址栏的值不对：${JSON.stringify(addressValue)}（应为 ${TARGET_URL}）`)
  }
  if (panelAppeared && !panelLoaded) failures.push('右栏浏览器页签打开了，但目标页没在 iframe 里加载出来（只画了壳）')
  if (activationOpens.length !== 0) {
    failures.push(
      `${activationModifier}+点击仍调用了 window.open ${activationOpens.length} 次（应优先在右栏浏览器打开）：${JSON.stringify(activationOpens)}`,
    )
  }
  if (activationPopups !== 0) {
    failures.push(`${activationModifier}+点击开出了 ${activationPopups} 个系统浏览器页签（应为 0：面板优先）`)
  }
  if (failures.length === 0) {
    console.log(
      `  ✓ ${activationModifier}+点击：在右栏浏览器里打开（${TARGET_URL}，` +
        `页签 ${chipsBase}→${chipsAfterActivation}，iframe 已加载、window.open 0 次）`,
    )
  }

  // 收掉弹窗（正常路径这里一个都没有），别让它拖着浏览器关闭。
  for (const popup of popups) await popup.close().catch(() => {})

  if (failures.length > 0) {
    await dumpFailure(page, '链接点击语义断言失败：')
    for (const failure of failures) console.error(`  ✗ ${failure}`)
    return 1
  }

  /* 9. 留一张成功现场图，方便肉眼核对（不是断言的一部分）。 */
  try {
    await mkdir(OUT_DIR, { recursive: true })
    const shotPath = join(OUT_DIR, 'terminal-links-ok.png')
    await page.screenshot({ path: shotPath, timeout: 10_000 })
    console.log(`  · 截图：${shotPath}`)
  } catch {
    /* 截图失败不影响结论 */
  }

  console.log('\n[smoke] 全部通过：终端已接管，URL 普通点击不开、Cmd/Ctrl+点击在右栏浏览器页签里打开。')
  return 0
}

let exitCode = 1
try {
  exitCode = await main()
} catch (error) {
  if (error instanceof EnvironmentError) {
    // 环境/前置条件不满足：退出码 2（cleanup 在 finally 里保证资源回收）。
    console.error(`\n[smoke] 环境不满足，退出（2）：\n${error.message}`)
    exitCode = 2
  } else {
    console.error('\n[smoke] 冒烟脚本自身出错：', error)
    exitCode = 1
  }
} finally {
  await cleanup()
}
process.exit(exitCode)
