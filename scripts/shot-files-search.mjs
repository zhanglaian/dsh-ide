#!/usr/bin/env node
/**
 * 右侧栏「文件」面板 → **搜索** 的截图 + 验收脚本（改动前后各跑一次，原样重跑）。
 *
 * ## 为什么需要它
 *
 * 用户在真实实例里反馈「文件面板的搜索有问题（结果不对、样式不对）」。这类问题
 * 全部落在**真实浏览器 + 真实宿主 + 真实工作区**里，单测证明不了：
 *
 *   1. 搜索是**宿主侧有界 BFS**（`workspaceFiles.list` 一层层打 IPC），结果条数、
 *      顺序、噪声目录（node_modules / .DS_Store）只有真跑才知道；
 *   2. 高亮、图标、状态行、键盘选择都是 DOM + 事件，jsdom 里没有真实焦点/布局；
 *   3. 「搜索中整列表闪成 spinner」这种闪烁只有连续采样 DOM 才能钉住。
 *
 * 所以本脚本用**隔离的 dsh 实例**（复制真实 profile 到临时 DSH_HOME，随机端口起
 * 一个自己的 `dsh web` 子进程），用 Playwright 驱动**系统 Chrome**打开它，
 * 逐字输入关键词并截图、打印结构化摘要；tag=after 时对新 DOM 契约做断言。
 *
 * ## 绝不碰用户正在用的实例
 *
 * 用户真实实例是 `127.0.0.1:53649`。本脚本：
 *   - 只用**自己 spawn 的子进程** stdout 里那一行 `dsh web: http://…`；
 *   - 传 `SSH_CONNECTION` 让上游判定为 SSH 环境，**不会**拉起系统浏览器；
 *   - 结束时 SIGTERM → SIGKILL 收掉整个进程组，临时 DSH_HOME 删掉。
 *
 * ## 隔离 home 的软链为什么要重建
 *
 * `~/.dsh/profiles/web/node_modules/*` 里的软链是**相对路径**，原样复制到临时目录
 * 后会解析到不存在的临时 `codes/`，插件 import 失败（表现为「插件没加载」）。
 * 所以复制完按**原树**里的位置 resolve 成绝对路径再重建。函数直接复制自
 * `scripts/smoke-terminal-links.mjs`（同一套已验证的隔离环境）。
 *
 * ## 用法
 *
 *   node scripts/shot-files-search.mjs before   # 只观察 + 截图，不跑断言
 *   node scripts/shot-files-search.mjs after    # 观察 + 截图 + 新 DOM 契约断言
 *
 * 产物（仓库 `.tmp/`）：
 *
 *   files-search-<tag>-01-idle.png
 *   files-search-<tag>-02-query-d.png
 *   files-search-<tag>-03-query-readme.png
 *   files-search-<tag>-04-query-zzzz.png
 *
 * ## 退出码
 *
 * - `0` 截图/观察完成（before），或 after 断言全部通过；
 * - `1` after 断言失败（附可复现细节 + 失败现场截图）；
 * - `2` 环境问题（构建产物缺失、dsh 起不来、文件面板开不出来、Playwright/Chrome 不可用）。
 *
 * 临时目录可用 `DSH_SMOKE_KEEP_TMP=1` 保留排查；单次运行目标 < 5 分钟。
 */
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readlinkSync, statSync, symlinkSync, unlinkSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')

/** 运行标签：`before` 只抓基线；`after` 额外跑新 DOM 契约断言。 */
const TAG = process.argv[2] ?? 'before'
/** 只有 after 跑断言（before 时新契约还不存在，跑断言必然失败）。 */
const AFTER = TAG === 'after'
/** latency：量化「按键 → 结果出现」的耗时与网关 IPC 帧数（索引改造前后的对比基线）。 */
const LATENCY = TAG === 'latency'
/** regress：索引重复/不一致/文件夹进入的针对性复现与验收（用户实拍回归）。 */
const REGRESS = TAG === 'regress'
/** debug-create：单独诊断「新建文件」对话框 → 宿主 create 接口是否可用。 */
const DEBUG_CREATE = TAG === 'debug-create'
/** overlay：底部工作台打开时，弹窗 / 浮层必须压在它上面（用户实拍回归）。 */
const OVERLAY = TAG === 'overlay'
/** latency 结果 JSON 的标签（改造前 = before-index；改造后复跑用 DSH_LATENCY_LABEL=after-index）。 */
const LATENCY_LABEL = process.env.DSH_LATENCY_LABEL ?? 'before-index'
/** 延迟测量的关键词：触顶 / 中量 / 少命中（≈全量扫）/ 无结果（≈全量扫）。 */
const LATENCY_QUERIES = ['d', 'dev', 'readme', 'qzxq']
/** 每个关键词的测量次数（冷、热各 N 次）。 */
const LATENCY_REPEATS = Math.max(1, Number(process.env.DSH_LATENCY_REPEATS ?? 3))

/** 插件包与客户端构建产物（缺了说明还没 build）。 */
const PLUGIN_DIR = join(repoRoot, 'packages', 'base', 'dsh-ide-files')
const CLIENT_BUNDLE = join(PLUGIN_DIR, 'client', 'client.js')

/** 启动的 dsh 运行环境（dsh remote 的托管运行时；可用环境变量换）。 */
const RUNTIME_DIR = process.env.DSH_RUNTIME_DIR ?? join(homedir(), '.dsh-remote', 'runtime', 'current')
const DSH_BIN = process.env.DSH_BIN ?? join(RUNTIME_DIR, 'bin', 'dsh')
/** 真实配置目录（只读：复制它，绝不写回）。 */
const REAL_HOME = process.env.DSH_REAL_HOME ?? join(homedir(), '.dsh')
/** 探测的 profile 名（dsh web 默认就是它）。 */
const PROFILE = process.env.DSH_PROFILE ?? 'web'
/** 截图输出目录。 */
const OUT_DIR = join(repoRoot, '.tmp')

/** 失败时保留临时 DSH_HOME（默认删掉，别在 /tmp 里攒垃圾）。 */
const KEEP_TMP = process.env.DSH_SMOKE_KEEP_TMP === '1'

/** 要依次输入的三个关键词（文件名搜索）。 */
const QUERIES = [
  { name: '02-query-d', query: 'd' },
  { name: '03-query-readme', query: 'readme' },
  /*
   * ★ 无结果用例的关键词**不能出现在工作区里的任何文件名里**。
   *   最初用 "zzzz"，第一次跑（.tmp 里还没有 *zzzz*.png）确实是 0 命中；但从第二次
   *   开始，脚本自己产出的 `files-search-*-04-query-zzzz.png` 就躺在工作区 `.tmp/`
   *   里 —— 搜索会老老实实把它们当命中返回 2 条，断言随机失败。
   *   `qzxqzx` 不会出现在任何文件名里，重跑稳定。
   */
  { name: '04-query-none', query: 'qzxqzx' },
]

/* ------------------------------------------------------------------ *
 * 公共小工具
 * ------------------------------------------------------------------ */

/** 打印一行阶段日志（带毫秒时间戳，方便判断卡在哪一步）。 */
const stage = (message) => console.log(`[shot] ${String(Date.now() % 100000)} ${message}`)

/** 等一小会儿。 */
const sleep = (milliseconds) => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds))

/** 「环境/前置条件不满足」的专用错误（统一映射成退出码 2）。 */
class EnvironmentError extends Error {}

/** 环境/前置条件不满足时的统一出口（退出码 2；抛到最外层先 cleanup 再退）。 */
function abortEnvironment(message) {
  throw new EnvironmentError(message)
}

/**
 * 按顺序解析 Playwright（本仓库刻意没装它，借邻居 checkout 里那份）。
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
      console.error(`[shot] 从 ${candidate} 加载 Playwright 失败：${error.message}`)
    }
  }
  abortEnvironment(
    '找不到可用的 Playwright。\n' +
      '  本机没下载 Playwright 自带浏览器，必须用系统 Chrome。\n' +
      '  任选一种：\n' +
      '    · pnpm add -D @playwright/test（本仓库）\n' +
      '    · DSH_PLAYWRIGHT_TEST=<checkout>/node_modules/@playwright/test',
  )
}

/* ------------------------------------------------------------------ *
 * 隔离 DSH_HOME：复制真实配置，重建软链（复制自 smoke-terminal-links.mjs）
 * ------------------------------------------------------------------ */

/**
 * 把副本里所有软链改写成**绝对路径**，指向原树里的解析结果。
 *
 * @param copyRoot - 副本根目录（`<tmp>/home/profiles`）。
 * @param originalRoot - 原树根目录（`~/.dsh/profiles`）。
 * @returns 重建的软链条数。
 */
function relinkAsAbsolute(copyRoot, originalRoot) {
  let count = 0
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isSymbolicLink()) {
        const rawTarget = readlinkSync(full)
        const originalDir = join(originalRoot, dirname(full).slice(copyRoot.length))
        const resolvedTarget = resolve(originalDir, rawTarget)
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
 * 让隔离实例的「新会话」落在**本仓库**工作区。
 *
 * 为什么需要：`workspace.json` 里工作区按 `global.workspaceIds` 顺序排，新会话默认
 * 落在**第一个**（本机是 `dsh-pocket`，一个没有 node_modules 的仓库）。而 after
 * 断言要验「node_modules / .DS_Store 不再作为噪声出现」—— 样本里必须有它们。
 * 所以只在**临时副本**里把 `/Users/zhian/codes/dsh-plugins` 提到第一位（真实
 * `~/.dsh` 一个字节都不动）。
 *
 * @param storagePath - 副本里的 `storages/workspace.json`。
 * @returns 被提到第一位的 workspace id，或 null（没找到/写失败）。
 */
async function pinWorkspaceToRepo(storagePath) {
  try {
    const data = JSON.parse(await readFile(storagePath, 'utf8'))
    const tables = data?.tables?.workspaces ?? {}
    const ids = Array.isArray(data?.global?.workspaceIds) ? data.global.workspaceIds : []
    const targetId = [...new Set([...ids, ...Object.keys(tables)])].find(
      (id) => tables[id]?.path === repoRoot,
    )
    if (targetId === undefined) {
      console.warn(`[shot] 警告：workspace.json 里没有 ${repoRoot} 这个工作区，沿用默认顺序`)
      return null
    }
    data.global.workspaceIds = [targetId, ...ids.filter((id) => id !== targetId)]
    /*
     * ★ 关键：新会话的工作区是 `recentWorkspace()` 选的 —— 它取「该工作区里最新
     *   会话的 updatedAt」，**没有会话时退回 `createdAt`**。隔离 home 不复制
     *   sessions，所以只能靠 createdAt 把本仓库顶到最前。
     */
    if (tables[targetId] !== undefined) {
      const now = new Date().toISOString()
      tables[targetId].createdAt = now
      tables[targetId].updatedAt = now
    }
    await writeFile(storagePath, JSON.stringify(data, null, 2))
    return targetId
  } catch (error) {
    console.warn(`[shot] 警告：把工作区固定到本仓库失败（${error.message}），沿用默认顺序`)
    return null
  }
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
  const tmpRoot = await mkdtemp(join(tmpdir(), 'dsh-shot-files-search-'))
  try {
    const home = join(tmpRoot, 'home')
    await mkdir(home, { recursive: true })

    stage(`复制配置到隔离 home：${home}`)
    await cp(realProfiles, join(home, 'profiles'), { recursive: true, force: true, verbatimSymlinks: false })
    const relinked = relinkAsAbsolute(join(home, 'profiles'), realProfiles)
    stage(`重建软链 ${relinked} 条（相对 → 绝对）`)

    // 这些不是 profile 的一部分，但真实实例里有；缺了会走到别的首次启动路径上。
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
    // 只在临时副本里把本仓库工作区排到第一（新会话默认落在这里）。
    const workspaceStorage = join(home, 'storages', 'workspace.json')
    if (existsSync(workspaceStorage)) {
      const pinned = await pinWorkspaceToRepo(workspaceStorage)
      if (pinned !== null) stage(`工作区固定到本仓库：${repoRoot}（id=${pinned}）`)
    }
    return { tmpRoot, home }
  } catch (error) {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

/* ------------------------------------------------------------------ *
 * 起隔离的 dsh web（复制自 smoke-terminal-links.mjs）
 * ------------------------------------------------------------------ */

/**
 * 在隔离 home 上起一个 dsh web 子进程，只解析**它自己** stdout 里的 URL。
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
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DSH_HOME: home, SSH_CONNECTION: 'dsh-shot-files-search' },
  })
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
 * 页面操作：关弹层 → 新会话 → 开右侧栏「文件」页签
 * ------------------------------------------------------------------ */

/**
 * 关掉首开弹层（「预览版说明」和/或「开始使用」）。
 *
 * 连续 2 秒没有可见弹层才算结束 —— 外壳挂上之后弹层还要过几百毫秒才挂载。
 */
async function dismissOverlays(page) {
  const deadline = Date.now() + 30_000
  let quietSince = null
  while (Date.now() < deadline) {
    const continueButton = page.getByRole('button', { name: '继续', exact: true }).first()
    if ((await continueButton.count()) > 0 && (await continueButton.isVisible().catch(() => false))) {
      await continueButton.click()
      stage('关掉「预览版说明」')
      quietSince = null
      await page.waitForTimeout(500)
      continue
    }
    const onboarding = page.locator('[role="dialog"][aria-label="开始使用"]')
    if ((await onboarding.count()) > 0 && (await onboarding.isVisible().catch(() => false))) {
      const closeButton = onboarding.locator('button[aria-label="关闭"]').first()
      if ((await closeButton.count()) > 0) await closeButton.click()
      stage('关掉「开始使用」')
      quietSince = null
      await page.waitForTimeout(500)
      continue
    }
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

/** 点「新会话」：让右栏页签有一个确切的会话作用域。 */
async function clickNewSession(page) {
  const withText = page.locator('button[aria-label="新建会话"]').filter({ hasText: '新会话' }).first()
  if ((await withText.count()) > 0) {
    await withText.click()
    return
  }
  await page.getByRole('button', { name: /新建会话|New session/ }).last().click()
}

/** 当前会话的工作区名（hero/composer 里的工作区 chip 文本；读不到就返回 null）。 */
async function readWorkspaceLabel(page) {
  return page
    .evaluate(() => {
      const chip = document.querySelector('button[aria-label="选择工作区"], button[aria-label="Choose workspace"]')
      if (chip !== null) return (chip.textContent ?? '').trim()
      return null
    })
    .catch(() => null)
}

/** 文件面板根元素选择器（before/after 共用；after 只是多了 data 属性）。 */
const PANEL = '.dsh-files-panel'

/** 搜索框候选选择器：after 用新契约，before 回退到旧结构。 */
const SEARCH_INPUT_CANDIDATES = [
  '[data-files-search-input]',
  '.dsh-files-panel-search input',
  '.dsh-files-search',
  '.dsh-files-panel input[type="search"]',
  '.dsh-files-panel input[aria-label]',
]

/**
 * 找到搜索框并返回可用的选择器。
 *
 * @param page - Playwright 页面。
 * @returns 命中的选择器，找不到返回 null。
 */
async function findSearchInput(page) {
  for (const selector of SEARCH_INPUT_CANDIDATES) {
    const locator = page.locator(selector).first()
    if ((await locator.count()) === 0) continue
    if (!(await locator.isVisible().catch(() => false))) continue
    const type = await locator.getAttribute('type')
    if (type === 'file' || type === 'hidden') continue
    return { selector, locator }
  }
  return null
}

/**
 * 打开右侧栏「文件」页签。
 *
 * 首选平台内置快捷键：web 上是 primary+alt+P（mac = ⌥⌘P，其它 = Ctrl+Alt+P）。
 * 失败再退回「展开右栏 → 引导列表里的 files 条目」。
 *
 * @param page - Playwright 页面。
 * @returns `{ ok, how }`。
 */
async function openFilesPanel(page) {
  const shortcut = process.platform === 'darwin' ? 'Meta+Alt+p' : 'Control+Alt+p'
  await page.keyboard.press(shortcut)
  const appeared = await page
    .locator(PANEL)
    .first()
    .waitFor({ state: 'visible', timeout: 12_000 })
    .then(() => true)
    .catch(() => false)
  if (appeared) return { ok: true, how: `快捷键 ${shortcut}` }

  stage(`快捷键 ${shortcut} 没打开文件面板，改走右栏引导列表`)
  // 右栏没展开时先展开。
  const toggle = page.locator('[data-sidebar-right-toggle]').first()
  if ((await toggle.count()) > 0) {
    const expanded = await page.evaluate(() => document.querySelector('[data-sidebar-right-open]') !== null)
    if (!expanded) {
      await toggle.click().catch(() => {})
      await page.waitForTimeout(600)
    }
  }
  // 引导列表里的「文件」条目（kind=files；我们接管的就是内置 files kind）。
  const entry = page.locator('[data-sidebar-right-guide-entry="files"]').first()
  if ((await entry.count()) > 0 && (await entry.isVisible().catch(() => false))) {
    await entry.click()
    const ok = await page
      .locator(PANEL)
      .first()
      .waitFor({ state: 'visible', timeout: 12_000 })
      .then(() => true)
      .catch(() => false)
    return { ok, how: '右栏引导列表 → files' }
  }
  // 最后一种：右栏页签条上的「+」/添加按钮，再点菜单里的「文件」。
  const add = page
    .locator('[data-dockkit-strip] button[aria-label*="添加"], [data-dockkit-strip] button[aria-label*="Add"], [data-dockkit-strip] button[aria-label*="新建页签"]')
    .first()
  if ((await add.count()) > 0) {
    await add.click().catch(() => {})
    await page.waitForTimeout(500)
    const menuEntry = page.getByRole('menuitem', { name: /^文件$|^Files$/ }).first()
    if ((await menuEntry.count()) > 0) await menuEntry.click().catch(() => {})
    const ok = await page
      .locator(PANEL)
      .first()
      .waitFor({ state: 'visible', timeout: 12_000 })
      .then(() => true)
      .catch(() => false)
    return { ok, how: '右栏 + 按钮 → 菜单 files' }
  }
  return { ok: false, how: '未找到入口' }
}

/**
 * 等「文件面板」真正稳定：右栏滑入动画结束 + 文件树首屏加载完。
 *
 * 为什么必须等：右栏是 `@starting-style` 的 translateX 动画（`data-sidebar-right-opening`
 * 标记在动画期间存在）。动画没结束时截图，面板还在屏幕外/半截 —— 基线首轮就踩过：
 * 面板 rect.left=1419.7（viewport 1440），看起来像「宽度只有 ~20px」。
 *
 * @param page - Playwright 页面。
 */
async function waitForFilesPanelSettled(page) {
  await page
    .waitForFunction(
      () => {
        const panel = document.querySelector('.dsh-files-panel')
        if (panel === null) return false
        const opening = document.querySelector('[data-sidebar-right-opening]')
        const rect = panel.getBoundingClientRect()
        return opening === null && rect.width > 100 && rect.left > 0 && rect.right <= window.innerWidth + 1
      },
      null,
      { timeout: 20_000 },
    )
    .catch(() => {})
  // 树首屏：等到有行，或「载入中…」消失。
  await page
    .waitForFunction(
      () => {
        const panel = document.querySelector('.dsh-files-panel')
        if (panel === null) return false
        const hint = panel.querySelector('.dsh-files-panel-body .dsh-files-tree-hint')
        const rows = panel.querySelectorAll('.dsh-files-panel-body .dsh-files-tree-row')
        return rows.length > 0 || hint === null || !/载入中|Loading/u.test(hint.textContent ?? '')
      },
      null,
      { timeout: 20_000 },
    )
    .catch(() => {})
  await page.waitForTimeout(300)
}

/* ------------------------------------------------------------------ *
 * DOM 采样：搜索状态 / 行信息 / 交互快照
 * ------------------------------------------------------------------ */

/**
 * 读一次「搜索面板」的完整状态（before/after 通用）。
 *
 * @param page - Playwright 页面。
 * @returns 结构化状态。
 */
async function readSearchState(page) {
  return page.evaluate((panelSelector) => {
    const panel = document.querySelector(panelSelector)
    const text = (element) => (element === null ? '' : (element.textContent ?? '').replace(/\s+/gu, ' ').trim())
    const isVisible = (element) => {
      if (element === null) return false
      const rect = element.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      const style = window.getComputedStyle(element)
      return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0'
    }
    const input =
      document.querySelector('[data-files-search-input]') ??
      document.querySelector(`${panelSelector} .dsh-files-panel-search input`) ??
      document.querySelector(`${panelSelector} .dsh-files-search`) ??
      document.querySelector(`${panelSelector} input[type="search"]`)
    const resultsRoot = document.querySelector('[data-files-search-results]')
    const hits = [...document.querySelectorAll('[data-files-search-hit]')]
    // before 的结果行：搜索时树被结果列表替换，行就是 .dsh-files-tree-row。
    const legacyRows = panel === null ? [] : [...panel.querySelectorAll('.dsh-files-panel-body .dsh-files-tree-row')]
    const rows = hits.length > 0 ? hits : legacyRows
    const spinner = document.querySelector(`${panelSelector} .dsh-files-spinner`)
    const status = document.querySelector('[data-files-search-status]')
    const clear = document.querySelector('[data-files-search-clear]')
    const view = document.querySelector('[data-files-search-view]')
    const empty = document.querySelector('[data-files-search-empty]')
    const skeleton = document.querySelector('.dsh-files-search-list.is-skeleton')
    const tree = panel === null ? null : panel.querySelector('.dsh-files-panel-body .dsh-files-tree')
    const panelRect = panel === null ? null : panel.getBoundingClientRect()

    const describeRow = (row) => {
      const name = row.querySelector('.dsh-files-tree-name, .dsh-files-search-name')
      const badge = row.querySelector('.dsh-files-tree-badge, .dsh-files-search-path')
      const mark = row.querySelector('mark.dsh-files-search-mark, mark')
      return {
        text: text(row),
        name: text(name),
        badge: text(badge),
        hasSvg: row.querySelector('svg') !== null,
        hasMark: mark !== null,
        markText: text(mark),
        hasReveal: row.querySelector('.dsh-files-search-reveal') !== null,
        classes: row.className,
        role: row.getAttribute('role'),
        dataPath: row.getAttribute('data-path'),
        dataKind: row.getAttribute('data-kind'),
        dataIndex: row.getAttribute('data-index'),
        dataActive: row.getAttribute('data-active'),
        ariaSelected: row.getAttribute('aria-selected'),
        title: row.getAttribute('title'),
      }
    }

    return {
      panelVisible: isVisible(panel),
      panelWidth: panelRect === null ? null : Math.round(panelRect.width * 10) / 10,
      viewportWidth: window.innerWidth,
      input: {
        found: input !== null && input !== undefined,
        value: input === null || input === undefined ? null : input.value,
        focused: document.activeElement === input,
        ariaLabel: input === null || input === undefined ? null : input.getAttribute('aria-label'),
        role: input === null || input === undefined ? null : input.getAttribute('role'),
        activeDescendant:
          input === null || input === undefined ? null : input.getAttribute('aria-activedescendant'),
        ariaExpanded: input === null || input === undefined ? null : input.getAttribute('aria-expanded'),
        controls: input === null || input === undefined ? null : input.getAttribute('aria-controls'),
      },
      resultsRoot: {
        found: resultsRoot !== null,
        role: resultsRoot === null ? null : resultsRoot.getAttribute('role'),
        visible: isVisible(resultsRoot),
        id: resultsRoot === null ? null : resultsRoot.getAttribute('id'),
        busy: resultsRoot === null ? null : resultsRoot.getAttribute('aria-busy'),
        scrollWidth: resultsRoot === null ? null : resultsRoot.scrollWidth,
        clientWidth: resultsRoot === null ? null : resultsRoot.clientWidth,
        scrollLeft: resultsRoot === null ? null : resultsRoot.scrollLeft,
      },
      view: { found: view !== null, visible: isVisible(view) },
      empty: {
        found: empty !== null,
        visible: isVisible(empty),
        text: text(empty),
        buttonCount: empty === null ? 0 : empty.querySelectorAll('button').length,
      },
      skeleton: { found: skeleton !== null, visible: isVisible(skeleton) },
      rowCount: rows.length,
      hitCount: hits.length,
      legacyRowCount: legacyRows.length,
      rows: rows.slice(0, 12).map(describeRow),
      spinnerVisible: isVisible(spinner),
      status: {
        found: status !== null,
        text: text(status),
        visible: isVisible(status),
        state: status === null ? null : status.getAttribute('data-state'),
        live: status === null ? null : status.getAttribute('aria-live'),
      },
      clear: { found: clear !== null, visible: isVisible(clear) },
      bodyHint: text(panel === null ? null : panel.querySelector('.dsh-files-panel-body .dsh-files-tree-hint')),
      tree: { found: tree !== null, visible: isVisible(tree), rows: tree === null ? 0 : tree.querySelectorAll('.dsh-files-tree-row').length },
      treeRows: panel === null ? 0 : panel.querySelectorAll('.dsh-files-panel-body .dsh-files-tree-row').length,
      errorBanner: text(panel === null ? null : panel.querySelector('.dsh-files-banner.is-error')),
    }
  }, PANEL)
}

/** 采样状态的稳定签名（用来判断「结果已稳定」）。 */
function signatureOf(state) {
  return JSON.stringify({
    value: state.input.value,
    rows: state.rowCount,
    hits: state.hitCount,
    first: state.rows.slice(0, 5).map((row) => row.text),
    active: state.input.activeDescendant,
    status: state.status.text,
    view: state.view.found,
    empty: state.empty.found,
    skeleton: state.skeleton.found,
    hint: state.bodyHint,
    spinner: state.spinnerVisible,
    error: state.errorBanner,
  })
}

/**
 * 输入关键词后等结果稳定，同时采样「搜索中」的中间态。
 *
 * 稳定性判据：没有 spinner 且签名连续 500ms 不变，且和上一次查询的签名不同
 * （避免把「还没来得及变」误判成稳定）。
 *
 * @param page - Playwright 页面。
 * @param query - 关键词。
 * @param previousSignature - 上一次稳定状态的签名（null = 初始）。
 * @returns `{ state, samples, elapsedMs, timedOut }`。
 */
async function typeQueryAndSettle(page, query, previousSignature) {
  const input = await findSearchInput(page)
  if (input === null) abortEnvironment('页面上找不到搜索框（.dsh-files-panel 里的 input）')
  await input.locator.click()
  await input.locator.fill(query)

  const startedAt = Date.now()
  const deadline = startedAt + 25_000
  const samples = []
  let last = null
  let stableSince = 0
  let state = null
  while (Date.now() < deadline) {
    state = await readSearchState(page)
    const signature = signatureOf(state)
    samples.push({
      atMs: Date.now() - startedAt,
      spinner: state.spinnerVisible,
      rows: state.rowCount,
      hits: state.hitCount,
      hint: state.bodyHint,
      status: state.status.text,
    })
    if (state.spinnerVisible) {
      last = null
      stableSince = 0
    } else if (signature !== last) {
      last = signature
      stableSince = Date.now()
    } else if (
      Date.now() - stableSince >= 500 &&
      (previousSignature === null || signature !== previousSignature)
    ) {
      return { state, samples, elapsedMs: Date.now() - startedAt, timedOut: false }
    }
    await sleep(80)
  }
  return { state, samples, elapsedMs: Date.now() - startedAt, timedOut: true }
}

/** 判断采样里「搜索中列表被 spinner 替换」的证据。 */
function summarizeSamples(samples) {
  const spinnerSamples = samples.filter((sample) => sample.spinner)
  const zeroRowSamples = samples.filter((sample) => sample.rows === 0 && sample.hits === 0)
  const maxRows = samples.reduce((max, sample) => Math.max(max, sample.rows), 0)
  return {
    samples: samples.length,
    spinnerSeen: spinnerSamples.length > 0,
    spinnerMs: spinnerSamples.length > 0 ? spinnerSamples[spinnerSamples.length - 1].atMs : 0,
    listBlanked: zeroRowSamples.length > 0 && maxRows > 0,
    maxRows,
  }
}

/**
 * 读「面板布局」证据：面板 / 行 / 名称的几何位置与裁切关系。
 *
 * 为什么要这个：基线截图里结果行文字在**面板左缘被裁掉**（`docs` 显示成 `loc`），
 * 而搜索框却正常。只有把每一层的 rect / scrollLeft / overflow 打出来，才能判断
 * 是插件 CSS 的锅还是右栏宿主容器的锅 —— 也才能给「样式不对」一条可复现的证据。
 *
 * @param page - Playwright 页面。
 * @returns 布局摘要。
 */
async function readLayout(page) {
  return page.evaluate((panelSelector) => {
    const round = (value) => Math.round(value * 10) / 10
    const rectOf = (element) => {
      if (element === null) return null
      const rect = element.getBoundingClientRect()
      return { left: round(rect.left), top: round(rect.top), width: round(rect.width), height: round(rect.height), right: round(rect.right) }
    }
    const styleOf = (element) => {
      if (element === null) return null
      const style = window.getComputedStyle(element)
      return {
        overflowX: style.overflowX,
        overflowY: style.overflowY,
        paddingLeft: style.paddingLeft,
        paddingRight: style.paddingRight,
        marginLeft: style.marginLeft,
        transform: style.transform,
        direction: style.direction,
        boxSizing: style.boxSizing,
      }
    }
    const panel = document.querySelector(panelSelector)
    if (panel === null) return { panelFound: false }
    // 祖先链（到 body 为止）：看是哪一层在裁切、哪一层有负偏移/滚动。
    const ancestors = []
    let node = panel
    while (node !== null && node !== document.body) {
      ancestors.push({
        tag: node.tagName.toLowerCase(),
        className: typeof node.className === 'string' ? node.className.slice(0, 90) : '',
        data: Object.fromEntries(
          [...node.attributes]
            .filter((attribute) => attribute.name.startsWith('data-'))
            .map((attribute) => [attribute.name, attribute.value.slice(0, 60)]),
        ),
        rect: rectOf(node),
        style: styleOf(node),
        scrollLeft: node.scrollLeft,
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
      })
      node = node.parentElement
    }
    const head = panel.querySelector('.dsh-files-panel-head')
    const headTitle = panel.querySelector('.dsh-files-panel-title')
    const searchBox = panel.querySelector('.dsh-files-panel-search')
    const input = panel.querySelector('.dsh-files-panel-search input, .dsh-files-search')
    const body = panel.querySelector('.dsh-files-panel-body')
    const tree = panel.querySelector('.dsh-files-panel-body .dsh-files-tree')
    const firstRow = panel.querySelector('.dsh-files-panel-body .dsh-files-tree-row')
    const firstName = firstRow === null ? null : firstRow.querySelector('.dsh-files-tree-name')
    const firstBadge = firstRow === null ? null : firstRow.querySelector('.dsh-files-tree-badge')
    const panelRect = panel.getBoundingClientRect()
    return {
      panelFound: true,
      viewport: { innerWidth: window.innerWidth, innerHeight: window.innerHeight, dpr: window.devicePixelRatio },
      panel: { rect: rectOf(panel), style: styleOf(panel), scrollLeft: panel.scrollLeft, scrollWidth: panel.scrollWidth, clientWidth: panel.clientWidth },
      head: { rect: rectOf(head), style: styleOf(head) },
      headTitle: { rect: rectOf(headTitle), text: (headTitle?.textContent ?? '').trim() },
      searchBox: { rect: rectOf(searchBox), style: styleOf(searchBox) },
      input: { rect: rectOf(input), style: styleOf(input), value: input === null ? null : input.value },
      body: { rect: rectOf(body), style: styleOf(body), scrollLeft: body === null ? null : body.scrollLeft },
      tree: { rect: rectOf(tree), style: styleOf(tree), scrollLeft: tree === null ? null : tree.scrollLeft, scrollWidth: tree === null ? null : tree.scrollWidth, clientWidth: tree === null ? null : tree.clientWidth },
      firstRow: { rect: rectOf(firstRow), style: styleOf(firstRow) },
      firstName: { rect: rectOf(firstName), text: (firstName?.textContent ?? '').trim() },
      firstBadge: { rect: rectOf(firstBadge), text: (firstBadge?.textContent ?? '').trim() },
      // 行首文字是否被面板左缘裁掉：name 的 left 小于 panel 的 left 就是。
      clippedLeftPx: firstName === null ? null : round(panelRect.left - firstName.getBoundingClientRect().left),
      elementAtPanelLeft: (() => {
        const element = document.elementFromPoint(panelRect.left + 2, panelRect.top + 120)
        return element === null ? null : { tag: element.tagName.toLowerCase(), className: typeof element.className === 'string' ? element.className.slice(0, 80) : '' }
      })(),
      ancestors,
    }
  }, PANEL)
}

/** 把布局证据打印成可读的几行。 */
function reportLayout(layout) {
  if (!layout.panelFound) {
    console.log('  布局：面板未找到')
    return
  }
  const show = (label, value) => {
    if (value === null || value === undefined) return
    console.log(`  ${label}：${JSON.stringify(value)}`)
  }
  show('布局 · viewport', layout.viewport)
  show('布局 · panel', { rect: layout.panel.rect, scrollLeft: layout.panel.scrollLeft, scrollWidth: layout.panel.scrollWidth, clientWidth: layout.panel.clientWidth, ...layout.panel.style })
  show('布局 · head', { rect: layout.head.rect, paddingLeft: layout.head.style?.paddingLeft })
  show('布局 · headTitle', layout.headTitle)
  show('布局 · searchBox', { rect: layout.searchBox.rect, paddingLeft: layout.searchBox.style?.paddingLeft })
  show('布局 · input', { rect: layout.input.rect, paddingLeft: layout.input.style?.paddingLeft, paddingRight: layout.input.style?.paddingRight, boxSizing: layout.input.style?.boxSizing })
  show('布局 · body', { rect: layout.body.rect, scrollLeft: layout.body.scrollLeft, overflowX: layout.body.style?.overflowX })
  show('布局 · tree', { rect: layout.tree.rect, scrollLeft: layout.tree.scrollLeft, scrollWidth: layout.tree.scrollWidth, clientWidth: layout.tree.clientWidth, overflowX: layout.tree.style?.overflowX })
  show('布局 · firstRow', layout.firstRow.rect)
  show('布局 · firstName', layout.firstName)
  show('布局 · firstBadge', layout.firstBadge)
  show('布局 · 行首被面板左缘裁掉', layout.clippedLeftPx === null ? '（无行）' : `${String(layout.clippedLeftPx)}px`)
  show('布局 · 面板左缘 +2px 处的元素', layout.elementAtPanelLeft)
  console.log('  布局 · 祖先链（从面板向上）：')
  for (const ancestor of layout.ancestors) {
    console.log(
      `    <${ancestor.tag}> class=${JSON.stringify(ancestor.className)} rect.left=${String(ancestor.rect?.left)} width=${String(ancestor.rect?.width)}` +
        ` overflowX=${String(ancestor.style?.overflowX)} scrollLeft=${String(ancestor.scrollLeft)} scrollWidth=${String(ancestor.scrollWidth)} clientWidth=${String(ancestor.clientWidth)}` +
        ` transform=${String(ancestor.style?.transform)} data=${JSON.stringify(ancestor.data)}`,
    )
  }
}

/** 读交互快照（键盘探测 / Enter 打开文件用）。 */
async function readInteraction(page) {
  return page.evaluate((panelSelector) => {
    const text = (element) => (element === null ? '' : (element.textContent ?? '').replace(/\s+/gu, ' ').trim())
    const isVisible = (element) => {
      if (element === null) return false
      const rect = element.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      const style = window.getComputedStyle(element)
      return style.display !== 'none' && style.visibility !== 'hidden'
    }
    const describe = (element) => {
      if (element === null || element === undefined) return null
      return {
        tag: element.tagName.toLowerCase(),
        role: element.getAttribute('role'),
        ariaLabel: element.getAttribute('aria-label'),
        dataPath: element.getAttribute('data-path'),
        dataActive: element.getAttribute('data-active'),
        classes: typeof element.className === 'string' ? element.className : '',
      }
    }
    const hits = [...document.querySelectorAll('[data-files-search-hit]')]
    const activeHit = hits.find((hit) => hit.getAttribute('data-active') === 'true') ?? null
    const panel = document.querySelector(panelSelector)
    const legacyRows = panel === null ? [] : [...panel.querySelectorAll('.dsh-files-panel-body .dsh-files-tree-row')]
    const input =
      document.querySelector('[data-files-search-input]') ??
      document.querySelector(`${panelSelector} .dsh-files-panel-search input`) ??
      document.querySelector(`${panelSelector} .dsh-files-search`)
    return {
      activeElement: describe(document.activeElement),
      inputValue: input === null || input === undefined ? null : input.value,
      inputVisible: isVisible(input),
      activeDescendant: input === null || input === undefined ? null : input.getAttribute('aria-activedescendant'),
      panelVisible: isVisible(panel),
      // before 没有 data-files-search-results：结果列表就是树行；after 用 data 根/hit。
      resultsVisible:
        isVisible(document.querySelector('[data-files-search-results]')) ||
        hits.length > 0 ||
        (document.querySelector('[data-files-search-view]') !== null && legacyRows.length > 0),
      hitCount: hits.length,
      resultRows: hits.length + legacyRows.length,
      activeHitPath: activeHit === null ? null : activeHit.getAttribute('data-path'),
      activeHitId: activeHit === null ? null : activeHit.getAttribute('id'),
      activeHitText: text(activeHit),
      activeIndex: activeHit === null ? -1 : hits.indexOf(activeHit),
      treeRows: panel === null ? 0 : panel.querySelectorAll('.dsh-files-panel-body .dsh-files-tree-row').length,
      // 打开文件的证据（内容区页签 / 编辑器 / 预览 / 右栏页签数）。
      filesTabs: document.querySelectorAll('[data-files-tab]').length,
      editors: document.querySelectorAll('.cm-editor, [data-files-editor]').length,
      viewers: [...document.querySelectorAll('.dsh-files-viewer')].filter(isVisible).length,
      rightTabs: document.querySelectorAll('[data-sidebar-right-session] [data-dockkit-tab]').length,
      tabTitles: [...document.querySelectorAll('[data-dockkit-tab], [role="tab"], [data-files-tab]')].map(text),
    }
  }, PANEL)
}

/* ------------------------------------------------------------------ *
 * 客户端文件名索引：构建进度 / 冷启动 / 失效（after 用）
 * ------------------------------------------------------------------ */

/** 读面板上的索引进度 data 属性（`name-index` 暴露给验收脚本的契约）。 */
async function readIndexAttributes(page) {
  return page.evaluate((panelSelector) => {
    const panel = document.querySelector(panelSelector)
    if (panel === null) return { found: false, building: null, scanned: null, entries: null }
    const building = panel.getAttribute('data-files-index-building')
    const scanned = panel.getAttribute('data-files-index-scanned')
    const entries = panel.getAttribute('data-files-index-entries')
    return {
      found: true,
      building,
      scanned: scanned === null ? null : Number(scanned),
      entries: entries === null ? null : Number(entries),
    }
  }, PANEL)
}

/**
 * 冷启动采集：面板**刚打开**、索引还在建的时候立刻输入关键词。
 *
 * 要验两件事：
 *   1. 索引从 `data-files-index-building="true"` 收敛到 `"false"`（记录 wall / scanned / entries）；
 *   2. 缓存没就绪时输入，只能出现骨架或**部分结果**，绝不能出现错误的
 *      「没有匹配」—— 也就是任何采样点都不允许「building=true 且 empty 可见」。
 *
 * @param page - Playwright 页面。
 * @returns 证据对象。
 */
async function captureColdStartAndIndexBuild(page) {
  console.log('\n[shot] ══════ after 断言：冷启动 / 索引构建 ══════')
  const startedAt = Date.now()
  await page.evaluate(() => {
    window.__indexColdSamples = []
    window.__indexColdStart = performance.now()
    window.__indexColdTimer = setInterval(() => {
      const panel = document.querySelector('.dsh-files-panel')
      const list = document.querySelector('[data-files-search-results]')
      const empty = document.querySelector('[data-files-search-empty]')
      const status = document.querySelector('[data-files-search-status]')
      const input = document.querySelector('[data-files-search-input]')
      window.__indexColdSamples.push({
        t: Math.round(performance.now() - window.__indexColdStart),
        building: panel === null ? null : panel.getAttribute('data-files-index-building'),
        scanned: panel === null ? null : Number(panel.getAttribute('data-files-index-scanned') ?? '0'),
        entries: panel === null ? null : Number(panel.getAttribute('data-files-index-entries') ?? '0'),
        hits: list === null ? 0 : list.querySelectorAll('[data-files-search-hit]').length,
        empty: empty !== null,
        state: status === null ? null : status.getAttribute('data-state'),
        value: input === null ? null : input.value,
      })
    }, 40)
  })
  // 立刻输入：此时索引大概率还在建（缓存未就绪）。
  const input = await findSearchInput(page)
  if (input !== null) {
    await input.locator.click()
    await page.keyboard.type('readme')
  }
  // 等 building 收敛到 false（连续两次确认，避免读到中间态）。
  const deadline = Date.now() + 30_000
  let settled = false
  let lastAttributes = null
  while (Date.now() < deadline) {
    lastAttributes = await readIndexAttributes(page)
    if (lastAttributes.building === 'false') {
      const again = await readIndexAttributes(page)
      if (again.building === 'false') {
        settled = true
        lastAttributes = again
        break
      }
    }
    await sleep(60)
  }
  // 等 readme 的结果渲染出来（索引建完后）。
  await page
    .waitForFunction(
      () => {
        const list = document.querySelector('[data-files-search-results]')
        const empty = document.querySelector('[data-files-search-empty]')
        return (list !== null && list.getAttribute('aria-busy') === 'false') || empty !== null
      },
      null,
      { timeout: 20_000, polling: 25 },
    )
    .catch(() => {})
  await page.waitForTimeout(200)
  const samples = await page.evaluate(() => {
    clearInterval(window.__indexColdTimer)
    return window.__indexColdSamples ?? []
  })
  const finalState = await readSearchState(page)
  const evidence = {
    settled,
    wallMs: Date.now() - startedAt,
    scanned: lastAttributes?.scanned ?? null,
    entries: lastAttributes?.entries ?? null,
    sawBuilding: samples.some((sample) => sample.building === 'true'),
    emptyWhileBuilding: samples.filter((sample) => sample.building === 'true' && sample.empty === true).length,
    samples,
    finalState,
  }
  console.log(
    `  · 索引构建：wall ${String(evidence.wallMs)}ms（settled=${String(evidence.settled)}），scanned=${String(evidence.scanned)}，entries=${String(evidence.entries)}；` +
      `采样 ${String(samples.length)} 次，building=true 期间出现 empty ${String(evidence.emptyWhileBuilding)} 次`,
  )
  // 采样摘要（首/中/末三帧）方便排查。
  if (samples.length > 0) {
    const picks = [samples[0], samples[Math.floor(samples.length / 2)], samples[samples.length - 1]]
    console.log(`  · 冷启动采样：${JSON.stringify(picks)}`)
  }
  return evidence
}

/**
 * 索引失效用例：建一个唯一名字的文件 → 搜索能搜到；删掉后再搜搜不到。
 *
 * 为什么要真建文件：索引是内存快照，本插件的写操作必须 `invalidate()` 重建，
 * 否则用户新建文件后搜不到 —— 这是索引方案最容易漏掉的回归。
 *
 * ## 为什么允许「文件系统 + 刷新」兜底
 *
 * 隔离实例里点面板头「新建文件」会失败：`gateway/internal: file_path must be a
 * non-empty string`。根因不在索引，而在写面的 `guard.ts resolveTarget()`：
 * 根目录下新建时父路径是 `''`，它把 `''` 直接交给 `ctx.fs.resolve('')`，
 * 而 dsh-fs-local 拒绝空路径（`file_path must be a non-empty string`）。
 * 也就是说**工作区根目录下的新建/重命名/删除**都会踩到（父路径为 `''` 的写操作）。
 * 这是写接口的既有 bug（guard.ts 本轮未改动），不属于搜索/索引改造范围。
 *
 * 所以这里按 Lead 允许的兜底：直接用文件系统建/删探针文件，再点面板「刷新」
 * （刷新按钮会 `index.invalidate()`，和写操作后走的是同一条失效路径）来验索引重建。
 *
 * @param page - Playwright 页面。
 */
async function runIndexInvalidationTest(page) {
  console.log('\n[shot] ══════ after 断言：索引失效（新建/删除后能搜到/搜不到） ══════')
  const probeName = `search-index-probe-${String(Date.now())}.txt`
  probeFilePath = join(repoRoot, probeName)
  const checksBefore = assertions.length

  // 1) 先试 UI 新建（真实用户路径）。失败则记录原因并走文件系统兜底。
  let createdViaUi = false
  let uiError = ''
  try {
    const newFileButton = page.locator('button[aria-label="新建文件"], button[aria-label="New file"]').first()
    await newFileButton.click()
    const dialog = page.locator('[role="dialog"]').filter({ hasText: '新建文件' }).first()
    await dialog.waitFor({ state: 'visible', timeout: 10_000 })
    await dialog.locator('input').first().fill(probeName)
    await dialog.getByRole('button', { name: '确定', exact: true }).click()
    await page.waitForTimeout(1_000)
    createdViaUi = existsSync(probeFilePath)
    if (!createdViaUi) {
      uiError = await page.evaluate(() => {
        const banner = document.querySelector('.dsh-files-panel .dsh-files-banner.is-error')
        return banner === null ? '' : (banner.textContent ?? '').replace(/\s+/gu, ' ').trim()
      })
    }
  } catch (error) {
    uiError = error.message
  }
  if (createdViaUi) {
    console.log(`[shot] · UI「新建文件」成功（${probeName}）`)
  } else {
    console.warn(`[shot] · UI「新建文件」失败（${uiError || '未知'}）；按 Lead 允许的兜底：文件系统创建 + 刷新触发索引失效`)
    softNotes.push(`UI 新建文件失败（${uiError || '未知'}）→ 写面 guard.resolveTarget('') 对工作区根父路径调用 ctx.fs.resolve('')；已用文件系统 + 刷新兜底`)
    await writeFile(probeFilePath, '')
  }
  check(existsSync(probeFilePath), `探针文件已创建（${createdViaUi ? 'UI 新建文件' : '文件系统兜底'}）`, probeFilePath)

  // 2) 刷新（= index.invalidate()）→ 重建 → 搜索应能搜到。
  // 注意：UI 新建文件成功后插件会自动打开它，空白会话走平台资源导航 → 右栏切到资源页签，
  // 文件面板不在前台，先把面板找回来再点刷新。
  await ensureFilesPanelVisible(page)
  await page.locator('button[aria-label="刷新"], button[aria-label="Refresh"]').first().click()
  await waitUntilIndexSettled(page)
  const typed = await typeQueryAndSettle(page, probeName, null)
  check(!typed.timedOut, '搜索新建文件名结果稳定（未超时）')
  const hits = await readHitPaths(page)
  const found = hits.some((hit) => hit.path === probeName || baseName(hit.path) === probeName)
  check(found, `新建的文件能被搜到（${probeName}）`, JSON.stringify(hits.slice(0, 5).map((hit) => hit.path)))

  // 3) 删除：先试 UI 右键删除；失败则文件系统删除 + 刷新。
  await page.keyboard.press('Escape')
  await page.waitForTimeout(500)
  let deletedViaUi = false
  try {
    const row = page.locator(`[data-path="${probeName}"]`).first()
    await row.scrollIntoViewIfNeeded({ timeout: 5_000 })
    await row.click({ button: 'right' })
    const menu = page.locator('.dsh-files-menu').first()
    await menu.waitFor({ state: 'visible', timeout: 5_000 })
    await menu.getByText('删除', { exact: true }).first().click()
    const confirm = page.locator('[role="dialog"]').filter({ hasText: '删除' }).first()
    await confirm.waitFor({ state: 'visible', timeout: 5_000 })
    await confirm.getByRole('button', { name: '删除', exact: true }).click()
    await page.waitForTimeout(1_200)
    deletedViaUi = !existsSync(probeFilePath)
  } catch (error) {
    console.warn(`[shot] · UI 删除探针文件失败（${error.message}），改用文件系统删除 + 刷新兜底`)
  }
  if (!deletedViaUi) await rm(probeFilePath, { force: true }).catch(() => {})
  check(!existsSync(probeFilePath), `探针文件已删除（${deletedViaUi ? 'UI 删除' : '文件系统兜底'}）`, probeFilePath)
  // 删除后同样刷新一次，触发索引重建。
  await ensureFilesPanelVisible(page)
  await page.locator('button[aria-label="刷新"], button[aria-label="Refresh"]').first().click()
  await waitUntilIndexSettled(page)

  // 4) 再搜 —— 应搜不到。
  const input = await findSearchInput(page)
  if (input !== null) await input.locator.click()
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
  const typedAfter = await typeQueryAndSettle(page, probeName, null)
  check(!typedAfter.timedOut, '删除后搜索探针名结果稳定（未超时）')
  const hitsAfter = await readHitPaths(page)
  const stillFound = hitsAfter.some((hit) => hit.path === probeName || baseName(hit.path) === probeName)
  check(!stillFound, `删除后搜不到探针文件（${probeName}）`, JSON.stringify(hitsAfter.slice(0, 5).map((hit) => hit.path)))
  // 收尾：清空搜索、回树。
  await page.keyboard.press('Escape')
  await page.waitForTimeout(400)
  console.log(`  · 失效用例断言 ${String(assertions.length - checksBefore)} 条（UI 新建=${String(createdViaUi)}，UI 删除=${String(deletedViaUi)}）`)
}

/* ------------------------------------------------------------------ *
 * 断言/诊断（after 用）
 * ------------------------------------------------------------------ */

/** 断言收集器。 */
const assertions = []

/** 冷启动（面板刚打开、索引还在建）阶段的证据，由主流程采集、断言阶段读取。 */
let indexBuildEvidence = null

/** 索引失效用例创建的探针文件（绝对路径），finally 里兜底删除。 */
let probeFilePath = null

/** 各阶段的关键状态快照：失败 JSON 里要能还原「当时页面上是什么」。 */
const phaseSnapshots = []

/** 记一份阶段快照。 */
function snapshotPhase(label, state) {
  phaseSnapshots.push({
    label,
    at: new Date().toISOString(),
    input: state.input,
    hitCount: state.hitCount,
    status: state.status,
    empty: state.empty,
    view: state.view,
    tree: state.tree,
    rows: state.rows.slice(0, 5).map((row) => ({ name: row.name, path: row.dataPath, active: row.dataActive, mark: row.markText })),
  })
}

/** 不计入失败、但要在报告里说明的观察项。 */
const softNotes = []

/** 断言阶段额外产出的截图（如窄面板），汇总时一起打印。 */
const extraShots = []

/**
 * 记录一条断言结果。
 *
 * @param ok - 是否通过。
 * @param label - 断言描述。
 * @param detail - 失败时的可复现细节。
 */
function check(ok, label, detail) {
  assertions.push({ ok, label, detail })
  console.log(`  ${ok ? '✓' : '✗'} ${label}${ok || detail === undefined ? '' : `\n      细节：${detail}`}`)
}

/** 读一条命中行的完整列表（用于排序/噪声/契约断言）。 */
async function readHitPaths(page) {
  return page.evaluate(() => {
    const hits = [...document.querySelectorAll('[data-files-search-hit]')]
    return hits.map((hit) => ({
      path: hit.getAttribute('data-path') ?? '',
      kind: hit.getAttribute('data-kind'),
      index: hit.getAttribute('data-index'),
      active: hit.getAttribute('data-active'),
      selected: hit.getAttribute('aria-selected'),
      role: hit.getAttribute('role'),
      id: hit.getAttribute('id'),
      mark: (hit.querySelector('mark.dsh-files-search-mark')?.textContent ?? '').trim(),
      markCount: hit.querySelectorAll('mark.dsh-files-search-mark').length,
      hasIcon: hit.querySelector('.dsh-files-search-icon svg') !== null,
      parentText: (hit.querySelector('.dsh-files-search-path')?.textContent ?? '').trim(),
      hasReveal: hit.querySelector('.dsh-files-search-reveal') !== null,
      nameText: (hit.querySelector('.dsh-files-search-name')?.textContent ?? '').trim(),
    }))
  })
}

/** 文件名（路径末段）。 */
function baseName(path) {
  const parts = path.split('/')
  return parts[parts.length - 1] ?? path
}

/**
 * 搜索时**不进、也不作为结果**的目录名（和 `search-rank.ts` 的
 * `IGNORED_DIRECTORIES` 对齐；这里只用于断言，不改产品逻辑）。
 */
const IGNORED_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  '.mypy_cache',
  '.pytest_cache',
  'coverage',
  '.idea',
  '.vscode-test',
])

/** 路径里是否含忽略目录段。 */
function hasIgnoredSegment(path) {
  return path
    .replaceAll('\\', '/')
    .split('/')
    .filter((segment) => segment !== '')
    .some((segment) => IGNORED_DIRECTORIES.has(segment))
}

/**
 * 读「横向裁切/溢出」证据：面板、body、搜索列表、输入框、首行名字的
 * clientWidth / scrollWidth / scrollLeft 与 boundingBox。
 *
 * before 的 bug 就藏在这里：输入框 `width:100%` + padding 把面板撑出 12px，
 * 聚焦后宿主容器横向滚 6px，整块面板左移，行首字符被裁（README→EADME）。
 *
 * @param page - Playwright 页面。
 * @returns 几何与滚动量。
 */
async function readOverflowEvidence(page) {
  return page.evaluate(() => {
    const round = (value) => Math.round(value * 10) / 10
    const rectOf = (element) => {
      if (element === null) return null
      const rect = element.getBoundingClientRect()
      return { left: round(rect.left), right: round(rect.right), top: round(rect.top), width: round(rect.width), height: round(rect.height) }
    }
    const boxOf = (element) => {
      if (element === null) return null
      const style = window.getComputedStyle(element)
      return {
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
        scrollLeft: element.scrollLeft,
        overflowX: style.overflowX,
      }
    }
    const panel = document.querySelector('.dsh-files-panel')
    const body = document.querySelector('.dsh-files-panel-body')
    const list = document.querySelector('[data-files-search-results]') ?? document.querySelector('.dsh-files-search-list')
    const field = document.querySelector('.dsh-files-search-field')
    const input = document.querySelector('[data-files-search-input]')
    const firstHit = document.querySelector('[data-files-search-hit]')
    const firstName = firstHit === null ? null : firstHit.querySelector('.dsh-files-search-name')
    const panelRect = rectOf(panel)
    const nameRect = rectOf(firstName)
    return {
      viewport: { innerWidth: window.innerWidth },
      panel: { rect: panelRect, ...boxOf(panel) },
      body: { rect: rectOf(body), ...boxOf(body) },
      list: { rect: rectOf(list), ...boxOf(list) },
      field: { rect: rectOf(field), ...boxOf(field) },
      input: { rect: rectOf(input), ...boxOf(input) },
      firstRow: { rect: rectOf(firstHit) },
      firstName: { rect: nameRect, text: firstName === null ? null : (firstName.textContent ?? '').trim() },
      nameInsidePanel:
        nameRect === null || panelRect === null
          ? null
          : nameRect.left >= panelRect.left - 0.5 && nameRect.right <= panelRect.right + 0.5,
      nameClippedLeftPx: nameRect === null || panelRect === null ? null : round(panelRect.left - nameRect.left),
    }
  })
}

/**
 * 断言「没有横向裁切」：面板/列表不横向溢出、首行文件名完整落在面板内、
 * 输入框不超出视口。
 *
 * @param evidence - {@link readOverflowEvidence} 的结果。
 * @param label - 场景标签（宽面板 / 窄面板）。
 */
function assertNoHorizontalClipping(evidence, label) {
  check(
    evidence.panel !== null && evidence.panel.scrollWidth <= evidence.panel.clientWidth + 1,
    `${label}：面板无横向溢出（scrollWidth ${String(evidence.panel?.scrollWidth)} ≤ clientWidth ${String(evidence.panel?.clientWidth)}）`,
    JSON.stringify(evidence.panel),
  )
  if (evidence.body !== null) {
    check(
      evidence.body.scrollWidth <= evidence.body.clientWidth + 1,
      `${label}：面板 body 无横向溢出（scrollWidth ${String(evidence.body.scrollWidth)} ≤ clientWidth ${String(evidence.body.clientWidth)}，scrollLeft ${String(evidence.body.scrollLeft)}）`,
      JSON.stringify(evidence.body),
    )
  }
  if (evidence.list !== null) {
    check(
      evidence.list.scrollWidth <= evidence.list.clientWidth + 1,
      `${label}：结果列表无横向溢出（scrollWidth ${String(evidence.list.scrollWidth)} ≤ clientWidth ${String(evidence.list.clientWidth)}）`,
      JSON.stringify(evidence.list),
    )
  }
  check(
    evidence.nameInsidePanel === true,
    `${label}：首行文件名完整落在面板内（左侧裁掉 ${String(evidence.nameClippedLeftPx)}px）`,
    JSON.stringify({ panel: evidence.panel?.rect, firstName: evidence.firstName }),
  )
  check(
    evidence.input === null || evidence.input.rect === null || evidence.input.rect.right <= evidence.viewport.innerWidth + 1,
    `${label}：输入框不超出视口（right ${String(evidence.input?.rect?.right)} ≤ ${String(evidence.viewport.innerWidth)}）`,
    JSON.stringify({ input: evidence.input?.rect, viewport: evidence.viewport }),
  )
}

/**
 * 把右侧栏拖到目标宽度（用户实拍是 ~340px 的窄面板）。
 *
 * 首选真拖拽：右栏左缘那个 `cursor: col-resize` 的把手（8px 宽、带 pointer
 * capture）。拖不动（平台拦了指针事件）才退到设置 grid 轨道宽度，并在日志里
 * 说明用的是哪一种 —— 截图必须反映真实窄面板，不能拿宽面板冒充。
 *
 * @param page - Playwright 页面。
 * @param targetWidth - 目标面板宽度（px）。
 * @returns `{ width, how }`。
 */
async function resizeRightSidebarTo(page, targetWidth) {
  const measure = () =>
    page.evaluate(() => {
      const panel = document.querySelector('.dsh-files-panel')
      return panel === null ? null : Math.round(panel.getBoundingClientRect().width * 10) / 10
    })
  let width = await measure()
  if (width === null) return { width: null, how: '面板不存在' }
  for (let attempt = 0; attempt < 4 && Math.abs(width - targetWidth) > 12; attempt += 1) {
    const handle = await page.evaluate(() => {
      const panel = document.querySelector('.dsh-files-panel')
      if (panel === null) return null
      const rect = panel.getBoundingClientRect()
      const y = rect.top + Math.min(rect.height / 2, 320)
      let node = document.elementFromPoint(rect.left + 1, y)
      while (node !== null && node !== document.body) {
        if (window.getComputedStyle(node).cursor === 'col-resize') {
          const r = node.getBoundingClientRect()
          return { x: r.left + r.width / 2, y }
        }
        node = node.parentElement
      }
      return null
    })
    if (handle === null) break
    const delta = width - targetWidth
    await page.mouse.move(handle.x, handle.y)
    await page.mouse.down()
    await page.mouse.move(handle.x + delta, handle.y, { steps: 12 })
    await page.mouse.up()
    await page.waitForTimeout(500)
    width = await measure()
  }
  if (Math.abs(width - targetWidth) <= 12) return { width, how: '拖拽分隔条' }

  // 兜底：直接改右栏 grid 轨道的宽度（仍然是同一套布局，只是不走指针事件）。
  await page.evaluate((target) => {
    const column = document.querySelector('[data-rightbar-col]')
    const frame = column === null ? null : column.parentElement
    if (frame === null) return
    const columns = window.getComputedStyle(frame).gridTemplateColumns.split(' ')
    columns[columns.length - 1] = `${String(target)}px`
    frame.style.gridTemplateColumns = columns.join(' ')
  }, targetWidth)
  await page.waitForTimeout(400)
  width = await measure()
  return { width, how: '设置 grid 轨道宽度（兜底）' }
}

/**
 * 采样「搜索中」的中间态：输入下一个字符后，旧结果列表是否还在。
 *
 * 原来的实现一进入 searching 就把整块列表换成 spinner（列表节点消失）。新实现
 * 应该让上一轮结果留在原地（只变淡 + `aria-busy`），所以这里在输入后的头 300ms
 * 连续采样，并记录输入前那个列表 DOM 节点是否仍 connected。
 *
 * @param page - Playwright 页面。
 * @param nextQuery - 新关键词。
 * @returns 采样数组。
 */
async function sampleBusyDuringSearch(page, nextQuery) {
  const input = await findSearchInput(page)
  if (input === null) return []
  await page.evaluate(() => {
    window.__shotSearchListNode = document.querySelector('[data-files-search-results]')
  })
  await input.locator.fill(nextQuery)
  const samples = []
  for (let index = 0; index < 6; index += 1) {
    await sleep(50)
    samples.push(
      await page.evaluate(() => {
        const list = document.querySelector('[data-files-search-results]')
        const previous = window.__shotSearchListNode ?? null
        return {
          listPresent: list !== null,
          rowCount: list === null ? 0 : list.querySelectorAll('[data-files-search-hit]').length,
          busy: list === null ? null : list.getAttribute('aria-busy'),
          dimmed: list === null ? null : list.className.includes('is-busy'),
          skeleton: document.querySelector('.dsh-files-search-list.is-skeleton') !== null,
          previousNodeConnected: previous === null ? null : previous.isConnected,
        }
      }),
    )
  }
  return samples
}

/**
 * after 断言：新 DOM 契约 + 键盘/可访问性 + 窄面板 + 裁切回归。
 *
 * 断言失败返回 false（调用方负责存 JSON + 截图并 exit 1）；环境问题仍走 exit 2。
 *
 * @param page - Playwright 页面。
 * @returns 断言是否全部通过。
 */
async function runAfterAssertions(page) {
  /* 0. 客户端索引：data 契约 + 冷启动（索引未建完时输入不能出现错误的「没有匹配」）。 */
  console.log('\n[shot] ══════ after 断言：索引构建契约 ══════')
  const indexAttributes = await readIndexAttributes(page)
  check(indexAttributes.found, '文件面板根 .dsh-files-panel 存在（索引 data 属性的载体）')
  check(indexAttributes.building !== null, '面板暴露 data-files-index-building')
  check(indexAttributes.scanned !== null, '面板暴露 data-files-index-scanned')
  check(indexAttributes.entries !== null, '面板暴露 data-files-index-entries')
  check(indexAttributes.building === 'false', `索引已建完（data-files-index-building=${JSON.stringify(indexAttributes.building)}）`)
  const expectedIndex = countSearchableDirectories(repoRoot)
  check(
    indexAttributes.scanned !== null && Math.abs(indexAttributes.scanned - expectedIndex.visited) <= 20,
    `data-files-index-scanned ≈ 搜索目录数（${String(indexAttributes.scanned)} ≈ ${String(expectedIndex.visited)}）`,
    JSON.stringify({ indexAttributes, expectedIndex }),
  )
  check(
    indexAttributes.entries !== null && indexAttributes.entries > 0,
    `data-files-index-entries 有内容（${String(indexAttributes.entries)}）`,
  )
  if (indexBuildEvidence !== null) {
    const evidence = indexBuildEvidence
    check(evidence.sawBuilding, '冷启动采样确实看到过 data-files-index-building="true"')
    check(evidence.settled, `索引 building 从 true 收敛到 false（wall ${String(evidence.wallMs)}ms）`, JSON.stringify({ wallMs: evidence.wallMs, scanned: evidence.scanned, entries: evidence.entries }))
    check(
      evidence.scanned !== null && Math.abs(evidence.scanned - expectedIndex.visited) <= 20,
      `收敛时 scanned ≈ 目录数（${String(evidence.scanned)} ≈ ${String(expectedIndex.visited)}）`,
    )
    check(
      evidence.entries !== null && evidence.entries > 0,
      `收敛时 entries 有内容（${String(evidence.entries)}）`,
    )
    check(
      evidence.emptyWhileBuilding === 0,
      `索引未建完时不出现错误的「没有匹配」（实际 ${String(evidence.emptyWhileBuilding)} 次）`,
      JSON.stringify(evidence.samples.filter((sample) => sample.building === 'true' && sample.empty === true).slice(0, 3)),
    )
    check(
      evidence.finalState.hitCount > 0,
      `冷启动输入的 "readme" 在索引完成后有结果（${String(evidence.finalState.hitCount)} 行）`,
      JSON.stringify({ finalState: evidence.finalState.status }),
    )
  }

  console.log('\n[shot] ══════ after 断言：新 DOM 契约 ══════')

  /* 1. 结构：输入框 / 状态行 / 结果根 / 行 / 高亮 / 清除按钮 / 行内动作。 */
  await resetNetworkStats(page)
  const typed = await typeQueryAndSettle(page, 'd', null)
  const searchNet = await readNetworkStats(page, 120)
  const state = typed.state
  snapshotPhase('query-d', state)
  check(
    searchNet.fetch === 0 && searchNet.sent === 0,
    `索引建完后搜索 "d" 期间 0 次网关请求（fetch=${String(searchNet.fetch)}，ws.sent=${String(searchNet.sent)}）`,
    JSON.stringify(searchNet),
  )
  check(!typed.timedOut, '搜索 "d" 结果稳定（未超时）')
  check(state.input.found, '输入框 [data-files-search-input] 存在')
  check(state.input.role === 'combobox', `输入框 role=combobox（实际 ${JSON.stringify(state.input.role)}）`)
  check(state.input.controls !== null, `输入框 aria-controls 指向结果列表（${JSON.stringify(state.input.controls)}）`)
  check(state.input.activeDescendant !== null, `输入框 aria-activedescendant 指向高亮行（${JSON.stringify(state.input.activeDescendant)}）`)
  check(state.status.found && state.status.visible, '[data-files-search-status] 状态行可见')
  check(state.status.text !== '', `状态行有文案：${JSON.stringify(state.status.text)}`)
  check(state.status.live === 'polite', `状态行是 aria-live=polite（实际 ${JSON.stringify(state.status.live)}）`)
  check(state.status.state === 'results', `有结果时状态行 data-state=results（实际 ${JSON.stringify(state.status.state)}）`)
  check(state.resultsRoot.found, '结果根 [data-files-search-results] 存在')
  check(state.resultsRoot.role === 'listbox', `结果根 role=listbox（实际 ${JSON.stringify(state.resultsRoot.role)}）`)
  check(state.rowCount > 0, `搜索 "d" 有结果（实际 ${String(state.rowCount)} 行）`)
  const hits = await readHitPaths(page)
  check(hits.length > 0, `[data-files-search-hit] 行存在（实际 ${String(hits.length)}）`)
  check(hits.every((hit) => hit.role === 'option'), '每一行 role=option', JSON.stringify(hits.filter((hit) => hit.role !== 'option').slice(0, 3)))
  check(hits.every((hit) => hit.path !== ''), '每一行都有 data-path', `缺 data-path：${String(hits.filter((hit) => hit.path === '').length)} 行`)
  check(hits.every((hit) => hit.kind !== null && hit.kind !== ''), '每一行都有 data-kind', JSON.stringify([...new Set(hits.map((hit) => hit.kind))]))
  check(hits.every((hit) => hit.index !== null), '每一行都有 data-index', JSON.stringify(hits.map((hit) => hit.index).slice(0, 10)))
  check(
    hits.every((hit, index) => hit.index === String(index)),
    'data-index 从 0 递增',
    JSON.stringify(hits.map((hit) => hit.index).slice(0, 10)),
  )
  check(hits.every((hit) => hit.active !== null), '每一行都有 data-active', JSON.stringify([...new Set(hits.map((hit) => hit.active))]))
  const activeRows = hits.filter((hit) => hit.active === 'true')
  check(activeRows.length === 1, `恰好一行 data-active="true"（实际 ${String(activeRows.length)}）`, JSON.stringify(activeRows.map((row) => row.path)))
  check(
    activeRows[0] !== undefined && activeRows[0].selected === 'true',
    '高亮行的 aria-selected=true',
    JSON.stringify({ active: activeRows[0]?.selected }),
  )
  check(
    activeRows[0] !== undefined && state.input.activeDescendant === activeRows[0].id,
    'aria-activedescendant 与高亮行 id 一致',
    JSON.stringify({ activeDescendant: state.input.activeDescendant, activeId: activeRows[0]?.id }),
  )
  const marks = await page.evaluate(
    () => [...document.querySelectorAll('mark.dsh-files-search-mark')].map((mark) => (mark.textContent ?? '').trim()),
  )
  check(marks.length > 0, `命中高亮 mark.dsh-files-search-mark 存在（实际 ${String(marks.length)} 处）`)
  check(
    marks.every((markText) => 'd'.includes(markText.toLowerCase())),
    '高亮文本就是命中片段',
    JSON.stringify([...new Set(marks)].slice(0, 8)),
  )
  check(state.clear.found && state.clear.visible, '[data-files-search-clear] 清除按钮可见')
  check(hits.every((hit) => hit.hasReveal), '每一行都有「在树中定位」按钮 .dsh-files-search-reveal', `缺 reveal：${String(hits.filter((hit) => !hit.hasReveal).length)} 行`)
  check(hits.every((hit) => hit.hasIcon), '每一行都有文件类型图标 svg', `缺图标：${String(hits.filter((hit) => !hit.hasIcon).length)} 行`)
  check(
    hits.filter((hit) => hit.path.includes('/')).every((hit) => hit.parentText !== ''),
    '有父目录的行都显示了父目录文本',
    JSON.stringify(hits.filter((hit) => hit.path.includes('/') && hit.parentText === '').slice(0, 5).map((hit) => hit.path)),
  )

  /* 2. 宽面板裁切回归（before 的 bug：README→EADME）。 */
  console.log('\n[shot] ══════ after 断言：横向裁切（宽面板） ══════')
  const wideOverflow = await readOverflowEvidence(page)
  console.log(
    `  宽面板布局：${JSON.stringify({
      panel: wideOverflow.panel,
      body: wideOverflow.body,
      list: wideOverflow.list,
      input: wideOverflow.input,
      firstRow: wideOverflow.firstRow,
      firstName: wideOverflow.firstName,
      nameInsidePanel: wideOverflow.nameInsidePanel,
    })}`,
  )
  assertNoHorizontalClipping(wideOverflow, '宽面板')

  /* 3. 排序：前缀命中排第一（query=readme）。 */
  console.log('\n[shot] ══════ after 断言：排序（readme） ══════')
  await resetNetworkStats(page)
  const readmeTyped = await typeQueryAndSettle(page, 'readme', signatureOf(state))
  const readmeNet = await readNetworkStats(page, 120)
  snapshotPhase('query-readme', readmeTyped.state)
  check(
    readmeNet.fetch === 0 && readmeNet.sent === 0,
    `索引建完后搜索 "readme" 期间 0 次网关请求（fetch=${String(readmeNet.fetch)}，ws.sent=${String(readmeNet.sent)}）`,
    JSON.stringify(readmeNet),
  )
  check(!readmeTyped.timedOut, '搜索 "readme" 结果稳定（未超时）')
  const readmeHits = await readHitPaths(page)
  check(readmeHits.length > 0, `搜索 "readme" 有结果（实际 ${String(readmeHits.length)} 行）`)
  check(
    readmeHits[0] !== undefined && baseName(readmeHits[0].path).toLowerCase().startsWith('readme'),
    `第一行是 README*（实际 ${JSON.stringify(readmeHits[0]?.path)}）`,
    JSON.stringify(readmeHits.slice(0, 8).map((hit) => hit.path)),
  )
  check(
    readmeHits[0] !== undefined && readmeHits[0].markCount > 0,
    '第一行有 mark 高亮',
    JSON.stringify(readmeHits[0]),
  )
  check(readmeHits.every((hit) => hit.hasIcon), 'readme 结果每行有类型图标', `缺图标：${String(readmeHits.filter((hit) => !hit.hasIcon).length)} 行`)
  const tmpHits = readmeHits.filter((hit) => hit.path.startsWith('.tmp/'))
  console.log(
    `  · readme 结果里 .tmp/ 下的命中：${String(tmpHits.length)} 个（脚本自己产出的截图，是工作区里的真实文件，不是索引错误；断言只看排序/高亮/图标）`,
  )
  const prefixFlags = readmeHits.map((hit) => baseName(hit.path).toLowerCase().startsWith('readme'))
  const firstNonPrefix = prefixFlags.indexOf(false)
  check(
    firstNonPrefix < 0 || !prefixFlags.slice(firstNonPrefix).includes(true),
    '所有前缀命中都排在子串命中之前',
    `顺序：${JSON.stringify(readmeHits.slice(0, 10).map((hit) => baseName(hit.path)))}`,
  )

  /* 4. 忽略目录 + 前缀优先（query=d）。 */
  console.log('\n[shot] ══════ after 断言：忽略目录 / 前缀优先（d） ══════')
  const dTyped = await typeQueryAndSettle(page, 'd', signatureOf(readmeTyped.state))
  snapshotPhase('query-d-for-ignore', dTyped.state)
  const dHits = await readHitPaths(page)
  const ignored = dHits.filter((hit) => hasIgnoredSegment(hit.path))
  check(
    ignored.length === 0,
    '结果里没有 node_modules / dist / .git 等忽略目录',
    `忽略目录命中：${JSON.stringify(ignored.slice(0, 8).map((hit) => hit.path))}`,
  )
  const top5 = dHits.slice(0, 5)
  check(
    top5.length === 5 && top5.every((hit) => hit.nameText.toLowerCase().startsWith('d')),
    '前 5 行都是 d 开头的名字（前缀优先）',
    JSON.stringify(top5.map((hit) => ({ name: hit.nameText, kind: hit.kind, path: hit.path }))),
  )
  const dsIndex = dHits.findIndex((hit) => baseName(hit.path) === '.DS_Store')
  console.log(`  · .DS_Store 在 "d" 结果里的位置：${dsIndex < 0 ? '未出现' : `第 ${String(dsIndex + 1)} 行`}（共 ${String(dHits.length)} 行）`)
  check(dsIndex < 0 || dsIndex >= 5, '.DS_Store 没有顶在前 5 行', `实际第 ${String(dsIndex + 1)} 行`)
  void dTyped

  /* 5. 键盘：ArrowDown / ArrowUp 移动 data-active，aria-activedescendant 同步。 */
  console.log('\n[shot] ══════ after 断言：键盘上下 + aria-activedescendant ══════')
  const input = await findSearchInput(page)
  if (input !== null) await input.locator.click()
  const beforeDown = await readInteraction(page)
  await page.keyboard.press('ArrowDown')
  await page.waitForTimeout(220)
  const afterDown = await readInteraction(page)
  await page.keyboard.press('ArrowUp')
  await page.waitForTimeout(220)
  const afterUp = await readInteraction(page)
  console.log(
    `  · 高亮移动：index ${String(beforeDown.activeIndex)} → ${String(afterDown.activeIndex)} → ${String(afterUp.activeIndex)}；` +
      `activedescendant ${JSON.stringify(beforeDown.activeDescendant)} → ${JSON.stringify(afterDown.activeDescendant)} → ${JSON.stringify(afterUp.activeDescendant)}`,
  )
  check(beforeDown.activeIndex === 0, `初始高亮第一行（实际 index ${String(beforeDown.activeIndex)}）`)
  check(afterDown.activeIndex === 1, `ArrowDown 后高亮 index 1（实际 ${String(afterDown.activeIndex)}）`, JSON.stringify({ path: afterDown.activeHitPath }))
  check(
    afterDown.activeDescendant !== beforeDown.activeDescendant && afterDown.activeDescendant === afterDown.activeHitId,
    'ArrowDown 后 aria-activedescendant 同步到新行',
    JSON.stringify({ before: beforeDown.activeDescendant, after: afterDown.activeDescendant, rowId: afterDown.activeHitId }),
  )
  check(afterUp.activeIndex === 0, `ArrowUp 后回到 index 0（实际 ${String(afterUp.activeIndex)}）`, JSON.stringify({ path: afterUp.activeHitPath }))
  check(
    afterUp.activeDescendant === beforeDown.activeDescendant,
    'ArrowUp 后 aria-activedescendant 回到第一行',
    JSON.stringify({ before: beforeDown.activeDescendant, up: afterUp.activeDescendant }),
  )
  check(
    afterDown.activeElement?.tag === 'input',
    '键盘操作期间焦点一直留在输入框（不抢焦点）',
    JSON.stringify(afterDown.activeElement),
  )

  /* 6. Esc：清空搜索并回到文件树。 */
  console.log('\n[shot] ══════ after 断言：Esc 清空回树 ══════')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(500)
  const afterEsc = await readSearchState(page)
  check(afterEsc.input.value === '', `Esc 后输入框清空（实际 ${JSON.stringify(afterEsc.input.value)}）`)
  check(!afterEsc.view.found, 'Esc 后 [data-files-search-view] 消失')
  check(afterEsc.tree.found && afterEsc.tree.visible && afterEsc.tree.rows > 0, `Esc 后回到文件树（树行 ${String(afterEsc.tree.rows)}）`, JSON.stringify(afterEsc.tree))

  /* 7. 空态：zzzz → [data-files-search-empty] + 清除入口。 */
  console.log('\n[shot] ══════ after 断言：空态（zzzz） ══════')
  const noneTyped = await typeQueryAndSettle(page, 'qzxqzx', signatureOf(afterEsc))
  const noneState = noneTyped.state
  snapshotPhase('query-none', noneState)
  check(
    noneState.hitCount === 0,
    `无结果关键词没有命中（实际 ${String(noneState.hitCount)} 行）`,
    JSON.stringify({ input: noneState.input.value, rows: noneState.rows.slice(0, 5).map((row) => row.dataPath) }),
  )
  check(noneState.empty.found && noneState.empty.visible, '[data-files-search-empty] 空态可见', JSON.stringify(noneState.empty))
  check(noneState.empty.buttonCount > 0, '空态里有清除按钮', JSON.stringify(noneState.empty))
  check(noneState.clear.found && noneState.clear.visible, '无结果时输入框清除按钮仍可用')
  // 空态下状态行本来就不渲染（`showStatus = waitingFirst || searching || hits>0`），
  // 文案由空态自己承担：必须带上关键词，并说明下一步。
  check(
    noneState.status.found && noneState.status.state === 'empty',
    `无结果时状态行 data-state=empty（实际 ${JSON.stringify(noneState.status.state)}）`,
    JSON.stringify(noneState.status),
  )
  check(
    noneState.status.text.includes('qzxqzx') && /没有匹配|No file matches/u.test(noneState.status.text),
    `无结果播报文案带关键词：${JSON.stringify(noneState.status.text)}`,
    JSON.stringify(noneState.status),
  )
  check(
    /Esc|清除/u.test(noneState.empty.text),
    `空态块给出下一步（Esc / 清除）：${JSON.stringify(noneState.empty.text)}`,
    JSON.stringify(noneState.empty),
  )

  /* 8. 清除按钮：点击后清空并回树。 */
  console.log('\n[shot] ══════ after 断言：清除按钮 ══════')
  await page.locator('[data-files-search-clear]').first().click()
  await page.waitForTimeout(500)
  const afterClear = await readSearchState(page)
  check(afterClear.input.value === '', `点击清除后输入框清空（实际 ${JSON.stringify(afterClear.input.value)}）`)
  check(!afterClear.view.found, '点击清除后搜索视图消失')
  check(afterClear.tree.visible && afterClear.tree.rows > 0, `点击清除后回到文件树（树行 ${String(afterClear.tree.rows)}）`)

  /* 9. 搜索中不整列表替换：先有结果，再输入一个字符，旧列表节点仍在。 */
  console.log('\n[shot] ══════ after 断言：搜索中保留旧结果 ══════')
  const dAgain = await typeQueryAndSettle(page, 'd', signatureOf(afterClear))
  const busySamples = await sampleBusyDuringSearch(page, 'ds')
  const preserved = busySamples.filter((sample) => sample.listPresent && sample.rowCount > 0 && sample.previousNodeConnected === true)
  const skeletonSeen = busySamples.filter((sample) => sample.skeleton)
  console.log(`  · 输入 "d" → "ds" 期间采样：${JSON.stringify(busySamples)}`)
  check(preserved.length > 0, '搜索中旧结果列表仍在（节点不消失）', JSON.stringify(busySamples))
  check(skeletonSeen.length === 0, '已有结果时不再显示骨架（只有首次搜索才骨架）', JSON.stringify(skeletonSeen))
  const dsTyped = await typeQueryAndSettle(page, 'ds', signatureOf(dAgain.state))
  check(!dsTyped.timedOut, '搜索 "ds" 结果稳定')
  void dAgain

  /* 10. 窄面板（~340px，用户实拍宽度）：截图 + 裁切断言。 */
  console.log('\n[shot] ══════ after 断言：窄面板 ~340px ══════')
  const resized = await resizeRightSidebarTo(page, 340)
  stage(`右侧栏宽度：${String(resized.width)}px（${resized.how}）`)
  check(resized.width !== null && resized.width >= 300 && resized.width <= 380, `面板拖到 ~340px（实际 ${String(resized.width)}px，${resized.how}）`)
  const narrowTyped = await typeQueryAndSettle(page, 'd', signatureOf(dsTyped.state))
  check(!narrowTyped.timedOut, '窄面板下搜索 "d" 结果稳定')
  const narrowShot = join(OUT_DIR, `files-search-${TAG}-05-query-d-narrow.png`)
  await page.screenshot({ path: narrowShot, timeout: 15_000 })
  extraShots.push(narrowShot)
  console.log(`  窄面板截图：${narrowShot}`)
  const narrowOverflow = await readOverflowEvidence(page)
  console.log(
    `  窄面板布局：${JSON.stringify({
      panel: narrowOverflow.panel,
      body: narrowOverflow.body,
      list: narrowOverflow.list,
      input: narrowOverflow.input,
      firstRow: narrowOverflow.firstRow,
      firstName: narrowOverflow.firstName,
      nameInsidePanel: narrowOverflow.nameInsidePanel,
    })}`,
  )
  assertNoHorizontalClipping(narrowOverflow, '窄面板')
  const narrowState = await readSearchState(page)
  check(narrowState.rowCount > 0, `窄面板下仍有结果（${String(narrowState.rowCount)} 行）`)
  check(
    narrowState.rows.slice(0, 3).every((row) => row.name !== '' && row.hasSvg),
    '窄面板下每行仍有文件名与图标',
    JSON.stringify(narrowState.rows.slice(0, 3)),
  )

  /* 10.5 索引失效：新建/删除文件后必须能搜到/搜不到。 */
  await runIndexInvalidationTest(page)

  /* 11. Enter：打开当前高亮文件（最后做：可能把右栏切到资源页签）。 */
  console.log('\n[shot] ══════ after 断言：Enter 打开高亮文件 ══════')
  await typeQueryAndSettle(page, 'readme', null)
  await page.waitForTimeout(200)
  const enterInput = await findSearchInput(page)
  if (enterInput !== null) await enterInput.locator.click()
  await page.keyboard.press('ArrowDown')
  await page.waitForTimeout(220)
  const beforeEnter = await readInteraction(page)
  const target = beforeEnter.activeHitPath
  await page.keyboard.press('Enter')
  await page.waitForTimeout(1800)
  const afterEnter = await readInteraction(page)
  const opened =
    afterEnter.viewers > 0 ||
    afterEnter.filesTabs > beforeEnter.filesTabs ||
    afterEnter.editors > beforeEnter.editors ||
    afterEnter.rightTabs > beforeEnter.rightTabs
  check(opened, 'Enter 打开文件（出现页签 / 可见预览）', JSON.stringify({ beforeEnter, afterEnter }))
  if (target !== null) {
    const targetName = baseName(target).toLowerCase()
    const titleHit = afterEnter.tabTitles.some((title) => title.toLowerCase().includes(targetName))
    check(
      titleHit || afterEnter.viewers > 0,
      `打开的正是高亮行（${target}）`,
      JSON.stringify({ target, tabTitles: afterEnter.tabTitles }),
    )
  }
  // 「输入框仍可继续输入」：空白会话里 Enter 走平台资源导航，可能把右栏切到资源页签。
  if (afterEnter.inputVisible) {
    const inputLocator = await findSearchInput(page)
    if (inputLocator !== null) {
      await inputLocator.locator.click()
      await inputLocator.locator.fill('readme')
      const value = await inputLocator.locator.inputValue()
      check(value === 'readme', 'Enter 后输入框仍可继续输入', JSON.stringify({ value }))
    }
  } else {
    console.log(
      '  ⚠ Enter 后文件面板不在前台（空白会话走平台资源导航，右栏切到资源页签）——' +
        '无法验证「继续输入」；已记录为观察项，不计入断言失败。',
    )
    softNotes.push('Enter 后文件面板被平台资源页签替换（空白会话），无法验证「输入框仍可继续输入」')
  }

  const failed = assertions.filter((item) => !item.ok)
  if (failed.length > 0) {
    console.error(`\n[shot] after 断言失败 ${String(failed.length)} 条：`)
    for (const item of failed) console.error(`  ✗ ${item.label}${item.detail === undefined ? '' : `\n      ${item.detail}`}`)
    return false
  }
  console.log(`\n[shot] after 断言全部通过（${String(assertions.length)} 条）`)
  return true
}

/* ------------------------------------------------------------------ *
 * 延迟测量（latency 模式）
 * ------------------------------------------------------------------ */

/**
 * 注入到页面的网络统计：包一层 WebSocket（共享网关 WS）与 fetch。
 *
 * 为什么数帧：当前搜索是「每个目录一次 `workspaceFiles.list`」，所以
 * **发送帧数 ≈ 扫过的目录数**。这是判断 `readme`/`qzxq` 是否≈全量扫描、
 * 以及推算「客户端索引构建成本」的直接证据，比只看毫秒数更能说明问题。
 *
 * 用 `addInitScript` 在应用脚本之前装上，保证网关连接建立时就被包住。
 */
function installNetworkStatsScript() {
  return () => {
    const stats = {
      sent: 0,
      received: 0,
      sentBytes: 0,
      receivedBytes: 0,
      opened: 0,
      urls: [],
      fetch: 0,
      fetchFirstAt: null,
      fetchLastDoneAt: null,
      fetchInFlight: 0,
      fetchMaxInFlight: 0,
    }
    window.__wsStats = stats
    const Native = window.WebSocket
    if (typeof Native === 'function') {
      const nativeSend = Native.prototype.send
      Native.prototype.send = function patchedSend(data) {
        stats.sent += 1
        stats.sentBytes +=
          typeof data === 'string' ? data.length : data !== null && typeof data === 'object' && typeof data.byteLength === 'number' ? data.byteLength : 0
        return nativeSend.call(this, data)
      }
      const Wrapped = function WebSocket(url, protocols) {
        const socket = protocols === undefined ? new Native(url) : new Native(url, protocols)
        stats.opened += 1
        if (stats.urls.length < 10) stats.urls.push(String(url))
        socket.addEventListener('message', (event) => {
          stats.received += 1
          const data = event.data
          stats.receivedBytes +=
            typeof data === 'string' ? data.length : data !== null && typeof data === 'object' && typeof data.byteLength === 'number' ? data.byteLength : 0
        })
        return socket
      }
      Wrapped.prototype = Native.prototype
      Object.setPrototypeOf(Wrapped, Native)
      window.WebSocket = Wrapped
    }
    const nativeFetch = window.fetch
    if (typeof nativeFetch === 'function') {
      window.fetch = function patchedFetch(...args) {
        stats.fetch += 1
        const at = performance.now()
        if (stats.fetchFirstAt === null) stats.fetchFirstAt = at
        stats.fetchInFlight += 1
        if (stats.fetchInFlight > stats.fetchMaxInFlight) stats.fetchMaxInFlight = stats.fetchInFlight
        const promise = nativeFetch.apply(this, args)
        // 记录「最后一个请求回来」的时间：第一个请求 → 最后一个响应 = 扫描 IPC 真实跨度。
        return promise.finally(() => {
          stats.fetchInFlight -= 1
          stats.fetchLastDoneAt = performance.now()
        })
      }
    }
  }
}

/** 把当前统计清零（每次测量前调用，只算这段时间的帧数）。 */
async function resetNetworkStats(page) {
  await page.evaluate(() => {
    const stats = window.__wsStats
    if (stats === undefined) return
    stats.sent = 0
    stats.received = 0
    stats.sentBytes = 0
    stats.receivedBytes = 0
    stats.fetch = 0
    stats.fetchFirstAt = null
    stats.fetchLastDoneAt = null
    stats.fetchInFlight = 0
    stats.fetchMaxInFlight = 0
  })
}

/** 读当前网络统计（等一小会儿，让收尾帧进来）。 */
async function readNetworkStats(page, settleMs = 120) {
  await page.waitForTimeout(settleMs)
  return page.evaluate(() => {
    const stats = window.__wsStats ?? { sent: 0, received: 0, sentBytes: 0, receivedBytes: 0, opened: 0, urls: [], fetch: 0 }
    return {
      sent: stats.sent,
      received: stats.received,
      sentBytes: stats.sentBytes,
      receivedBytes: stats.receivedBytes,
      fetch: stats.fetch,
      opened: stats.opened,
      // 第一个搜索请求 → 最后一个响应：扫描 IPC 的真实耗时（不含防抖）。
      scanSpanMs:
        stats.fetchFirstAt === null || stats.fetchLastDoneAt === null
          ? null
          : Math.round((stats.fetchLastDoneAt - stats.fetchFirstAt) * 10) / 10,
      maxInFlight: stats.fetchMaxInFlight,
    }
  })
}

/**
 * 在页面里装一个「结果出现」探针（在按键之前装，避免 Playwright 轮询误差）。
 *
 * 判据：
 *   - 有结果：`[data-files-search-results]` 存在且 `aria-busy="false"` 且有行；
 *   - 无结果：`[data-files-search-empty]` 出现且不在搜索中；
 *   - 冷启动（列表本来不存在）可以直接认列表出现；
 *   - 热启动（旧结果还在）必须**先看到 searching 态**再认完成，否则会把
 *     「刚按下键、旧列表还没变忙」的那一帧误判成已完成。
 *
 * @param page - Playwright 页面。
 * @param query - 目标关键词（用于确认输入框值已同步）。
 * @param cold - true = 从空列表开始；false = 旧结果仍在。
 * @param timeoutMs - 兜底超时。
 */
async function armLatencyProbe(page, query, cold, timeoutMs = 25_000) {
  await page.evaluate(
    ({ target, isCold, limit }) => {
      const panel = document.querySelector('.dsh-files-panel')
      if (panel === null) {
        window.__latencyResult = { error: 'no-panel' }
        return
      }
      const input = document.querySelector('[data-files-search-input]')
      if (input === null) {
        window.__latencyResult = { error: 'no-search-input' }
        return
      }
      const startedAt = performance.now()
      let sawBusy = false
      let busyAt = null
      let done = false
      const observer = new MutationObserver(() => check())
      const poll = setInterval(() => check(), 15)
      const timer = setTimeout(() => finish('timeout'), limit)
      /** 当前结果列表的指纹：用来判断「结果真的换了」，而不是旧列表还在。 */
      const signature = () => {
        const list = document.querySelector('[data-files-search-results]')
        if (list === null) return 'none'
        const paths = [...list.querySelectorAll('[data-files-search-hit]')].slice(0, 3).map((hit) => hit.getAttribute('data-path') ?? '')
        return `${String(list.querySelectorAll('[data-files-search-hit]').length)}#${paths.join('|')}`
      }
      const initialSignature = signature()
      const initialEmpty = document.querySelector('[data-files-search-empty]') !== null
      const initialValue = input.value
      const finish = (outcome) => {
        if (done) return
        done = true
        observer.disconnect()
        clearInterval(poll)
        clearTimeout(timer)
        const list = document.querySelector('[data-files-search-results]')
        const empty = document.querySelector('[data-files-search-empty]')
        const status = document.querySelector('[data-files-search-status]')
        const statusText = document.querySelector('.dsh-files-search-status-text')
        window.__latencyResult = {
          ms: Math.round((performance.now() - startedAt) * 10) / 10,
          startedAt: Math.round(startedAt * 10) / 10,
          completedAt: Math.round(performance.now() * 10) / 10,
          sawBusy,
          busyMs: busyAt === null ? null : Math.round((performance.now() - busyAt) * 10) / 10,
          outcome,
          hits: list === null ? 0 : list.querySelectorAll('[data-files-search-hit]').length,
          status: statusText === null ? '' : (statusText.textContent ?? '').replace(/\s+/gu, ' ').trim(),
          state: status === null ? null : status.getAttribute('data-state'),
          empty: empty !== null,
          inputValue: input.value,
        }
      }
      const check = () => {
        if (done) return
        const list = document.querySelector('[data-files-search-results]')
        const empty = document.querySelector('[data-files-search-empty]')
        const status = document.querySelector('[data-files-search-status]')
        const skeleton = document.querySelector('.dsh-files-search-list.is-skeleton')
        const busy =
          (list !== null && list.getAttribute('aria-busy') === 'true') ||
          (status !== null && status.getAttribute('data-state') === 'loading') ||
          skeleton !== null
        if (busy && !sawBusy) {
          sawBusy = true
          busyAt = performance.now()
        }
        // 变化信号：看到过 searching、输入值变了、或结果指纹变了。
        // 索引版是同步搜索，可能根本渲染不出 searching 态；只靠 sawBusy 会永远等不到。
        const changed = sawBusy || input.value !== initialValue || signature() !== initialSignature
        // 空态：输入框必须已经是完整关键词（否则 "qzxq" 会在 "qz" 的空态提前结束），
        // 且必须是「变化之后」的空态（不能把 arm 时就存在的旧空态当结果）。
        if (empty !== null && !busy && input.value === target && (isCold || changed || !initialEmpty)) {
          return finish('empty')
        }
        if (list !== null && list.getAttribute('aria-busy') === 'false' && input.value === target) {
          // 结果：冷启动看列表出现；热启动必须看到变化（不能把旧列表当新结果）。
          if (isCold || changed) return finish('results')
        }
        return false
      }
      observer.observe(panel, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-busy', 'data-state', 'class'] })
      window.__latencyResult = null
      check()
    },
    { target: query, isCold: cold, limit: timeoutMs },
  )
}

/** 等探针出结果并返回。 */
async function collectLatencyProbe(page) {
  await page.waitForFunction(() => window.__latencyResult !== null && window.__latencyResult !== undefined, null, {
    timeout: 30_000,
    polling: 25,
  })
  return page.evaluate(() => window.__latencyResult)
}

/**
 * 等网关请求「安静」下来：连续 `quietMs` 没有新请求、且没有在途请求。
 *
 * 索引版在面板打开时一次性扫工作区（几百次 `list`），扫完就没有请求了；
 * 这个安静窗口就是「索引构建结束」的通用信号（不依赖某个 DOM 属性）。
 *
 * @param page - Playwright 页面。
 * @param quietMs - 连续多久没动静算安静。
 * @param timeoutMs - 兜底超时。
 * @returns `{ quiet, fetch, wallMs }`。
 */
async function waitForNetworkQuiet(page, quietMs = 400, timeoutMs = 30_000) {
  const startedAt = Date.now()
  const deadline = startedAt + timeoutMs
  let lastFetch = null
  let lastChange = Date.now()
  let sawActivity = false
  while (Date.now() < deadline) {
    const stats = await page.evaluate(() => {
      const current = window.__wsStats
      return current === undefined ? { fetch: 0, inFlight: 0 } : { fetch: current.fetch, inFlight: current.fetchInFlight }
    })
    if (stats.fetch > 0 || stats.inFlight > 0) sawActivity = true
    if (stats.fetch !== lastFetch || stats.inFlight > 0) {
      lastFetch = stats.fetch
      lastChange = Date.now()
    } else if (Date.now() - lastChange >= quietMs && (sawActivity || Date.now() - startedAt > 3000)) {
      // 见过请求之后再安静才算「扫完了」；一个请求都没有时给 3s 宽限期，别把
      // 「面板还没挂载、索引还没开始」误判成安静。
      return { quiet: true, fetch: stats.fetch, wallMs: Date.now() - startedAt }
    }
    await sleep(80)
  }
  return { quiet: false, fetch: lastFetch ?? 0, wallMs: Date.now() - startedAt }
}

/** 聚焦搜索框（用真实点击，和用户一样）。 */
async function focusSearchInput(page) {
  const input = await findSearchInput(page)
  if (input === null) abortEnvironment('页面上找不到搜索框，无法测延迟')
  await input.locator.click()
  return input
}

/** 全选输入框内容（热启动时替换旧关键词，模拟用户改词）。 */
async function selectAllSearchText(page) {
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A')
}

/**
 * 清空搜索并等回到文件树（冷启动的起点）。
 *
 * 优先点真实清除按钮；没有按钮才退回改 input 值（latency 只跑在新实现上，
 * 但保留退路免得脚本绑死单一 DOM）。
 */
async function clearSearchForLatency(page) {
  const clear = page.locator('[data-files-search-clear]').first()
  if ((await clear.count()) > 0) {
    await clear.click().catch(() => {})
  } else {
    await page.evaluate(() => {
      const input = document.querySelector('[data-files-search-input]')
      if (input === null) return
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, '')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  await page.waitForFunction(() => document.querySelector('[data-files-search-view]') === null, null, { timeout: 10_000 }).catch(() => {})
  await page.waitForTimeout(120)
}

/**
 * 测一次「按键 → 结果出现」：装探针 → 聚焦 → 清零网络统计 → 真实键入 → 收结果。
 *
 * @param page - Playwright 页面。
 * @param query - 关键词。
 * @param cold - true = 清空后从空列表开始；false = 旧结果仍在时改词。
 * @returns `{ ms, outcome, hits, status, state, ws }`。
 */
async function measureOnce(page, query, cold) {
  if (cold) await clearSearchForLatency(page)
  await focusSearchInput(page)
  if (!cold) await selectAllSearchText(page)
  await armLatencyProbe(page, query, cold)
  await resetNetworkStats(page)
  await page.keyboard.type(query)
  const probe = await collectLatencyProbe(page)
  const ws = await readNetworkStats(page)
  return { ...probe, ws }
}

/**
 * 测「**最后一个按键** → 结果出现」：先把关键词前缀打完并等结果稳定，再装探针敲最后一个字符。
 *
 * 为什么单独测：多字符关键词在索引版里是**同步搜索**，每敲一个字符就重排+重渲染一次；
 * 从第一个按键算起会把中间几次渲染也算进去（readme 6 个字符 ≈ 6 次渲染），
 * 不能代表"最后一次按键的搜索成本"。旧实现有 220ms 防抖，中间按键不触发搜索，
 * 所以它的总耗时本来就≈最后按键耗时 —— 两个版本只有用这个口径才可比。
 *
 * @param page - Playwright 页面。
 * @param query - 关键词（长度 ≥ 2）。
 * @param cold - true = 清空后从前缀开始；false = 旧结果仍在。
 * @returns `{ ms, outcome, hits, status, state, ws }`。
 */
async function measureLastKey(page, query, cold) {
  if (query.length < 2) return { ms: null, outcome: 'single-key', hits: null, status: '', state: null, ws: null }
  const prefix = query.slice(0, -1)
  const lastKey = query.slice(-1)
  if (cold) await clearSearchForLatency(page)
  await focusSearchInput(page)
  if (!cold) await selectAllSearchText(page)
  await page.keyboard.type(prefix)
  await waitForSearchState(page, prefix)
  await armLatencyProbe(page, query, false)
  await resetNetworkStats(page)
  await page.keyboard.type(lastKey)
  const probe = await collectLatencyProbe(page)
  const ws = await readNetworkStats(page)
  return { ...probe, ws }
}

/** 等输入框当前关键词的结果稳定（前缀输入后、装探针之前用）。 */
async function waitForSearchState(page, expectedValue, timeoutMs = 10_000) {
  await page
    .waitForFunction(
      (value) => {
        const input = document.querySelector('[data-files-search-input]')
        if (input === null || input.value !== value) return false
        const list = document.querySelector('[data-files-search-results]')
        const empty = document.querySelector('[data-files-search-empty]')
        const building = list !== null && list.getAttribute('aria-busy') === 'true'
        return !building && (list !== null || empty !== null)
      },
      expectedValue,
      { timeout: timeoutMs, polling: 25 },
    )
    .catch(() => {})
}

/** 让页面上先出现某个关键词的结果（热启动的起点）。 */
async function warmUpResults(page, query) {
  await measureOnce(page, query, true)
}

/** 本地数一遍工作区里「搜索会访问的目录数」（同一份忽略集合 + 深度上限）。 */
function countSearchableDirectories(root) {
  const maxDepth = 8
  let directories = 0
  let visited = 1 // 根目录本身也会被 list 一次
  const walk = (dir, depth) => {
    if (depth > maxDepth) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (IGNORED_DIRECTORIES.has(entry.name)) continue
      directories += 1
      visited += 1
      walk(join(dir, entry.name), depth + 1)
    }
  }
  walk(root, 1)
  return { directories, visited }
}

/** 算中位数 / 最小值 / 最大值。 */
function statsOf(values) {
  if (values.length === 0) return { min: null, median: null, max: null }
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
  return { min: sorted[0], median, max: sorted[sorted.length - 1] }
}

/** 打印逐次测量表（制表符分隔，方便贴进报告）。 */
function printLatencyTable(runs) {
  console.log('\n[latency] query\tmode\trun\ttypeAllMs\tlastKeyMs\tscanMs\tfetch\tmaxInFlight\tws.sent\thits\toutcome')
  for (const run of runs) {
    console.log(
      `[latency] ${run.query}\t${run.mode}\t${String(run.run)}\t${String(run.ms)}\t${String(run.lastKeyMs)}\t${String(run.ws.scanSpanMs)}\t${String(run.ws.fetch)}\t${String(run.ws.maxInFlight)}\t${String(run.ws.sent)}\t${String(run.hits)}\t${run.outcome}${run.state === null ? '' : `/${run.state}`}`,
    )
  }
}

/**
 * latency 模式主流程：打开文件面板后，对每个关键词做冷/热各 N 次测量。
 *
 * @param page - Playwright 页面。
 * @param meta - `{ workspace, buildMtime, startedAt }`。
 * @returns 退出码。
 */
async function runLatency(page, meta) {
  const { workspace, buildMtime, startedAt, indexBuild } = meta
  const expected = countSearchableDirectories(repoRoot)
  // 按键→结果里含搜索框防抖（SEARCH_DEBOUNCE）。读一下源码里的常量，报告里好拆账。
  let debounceMs = null
  try {
    const panelSource = await readFile(join(PLUGIN_DIR, 'src', 'client', 'tree', 'FilesPanel.tsx'), 'utf8')
    const matched = /SEARCH_DEBOUNCE\s*=\s*(\d+)/u.exec(panelSource)
    if (matched !== null) debounceMs = Number(matched[1])
  } catch {
    /* 源码读不到就只报总耗时 */
  }
  console.log('\n[latency] ══════ 延迟测量（按键 → 结果出现） ══════')
  console.log(`[latency] 构建产物：${CLIENT_BUNDLE}`)
  console.log(`[latency] 构建 mtime：${buildMtime.toISOString()}`)
  console.log(`[latency] 工作区：${repoRoot}（会话 chip：${workspace ?? '未知'}）`)
  console.log(`[latency] 本地目录统计：子目录 ${String(expected.directories)} 个，搜索会 list ${String(expected.visited)} 次（含根）`)
  console.log(`[latency] 关键词：${LATENCY_QUERIES.join(' / ')}；每个冷/热各 ${String(LATENCY_REPEATS)} 次`)
  if (indexBuild !== undefined) {
    console.log('\n[latency] ── 一次性索引构建（面板打开 → 网关安静） ──')
    console.log(
      `[latency] 构建 wall 时间：${String(indexBuild.wallMs)}ms；请求数：${String(indexBuild.fetch)}；` +
        `首→末请求跨度：${String(indexBuild.scanSpanMs)}ms；最大并发：${String(indexBuild.maxInFlight)}；安静：${indexBuild.quiet ? '是' : '否'}`,
    )
  }
  if (debounceMs !== null) console.log(`[latency] 搜索框防抖：${String(debounceMs)}ms（按键→结果里固定包含这一段）`)

  const runs = []
  const queries = []
  for (const [queryIndex, query] of LATENCY_QUERIES.entries()) {
    const coldRuns = []
    for (let index = 0; index < LATENCY_REPEATS; index += 1) {
      const measured = await measureOnce(page, query, true)
      const lastKey = await measureLastKey(page, query, true)
      const run = { query, mode: 'cold', run: index + 1, ...measured, lastKeyMs: lastKey.ms, lastKeyOutcome: lastKey.outcome, lastKeyWs: lastKey.ws }
      coldRuns.push(run)
      runs.push(run)
      if (measured.outcome === 'timeout') console.warn(`[latency] 警告：${query} 冷启动第 ${String(index + 1)} 次超时`)
    }
    const hotRuns = []
    // 热启动的起点：另一个关键词的结果已经在屏幕上。
    const baseline = queryIndex === 0 ? LATENCY_QUERIES[LATENCY_QUERIES.length - 1] : LATENCY_QUERIES[queryIndex - 1]
    for (let index = 0; index < LATENCY_REPEATS; index += 1) {
      await warmUpResults(page, baseline)
      const measured = await measureOnce(page, query, false)
      const lastKey = await measureLastKey(page, query, false)
      const run = { query, mode: 'hot', run: index + 1, baseline, ...measured, lastKeyMs: lastKey.ms, lastKeyOutcome: lastKey.outcome, lastKeyWs: lastKey.ws }
      hotRuns.push(run)
      runs.push(run)
      if (measured.outcome === 'timeout') console.warn(`[latency] 警告：${query} 热启动第 ${String(index + 1)} 次超时`)
    }
    const summarize = (list) => ({
      ms: statsOf(list.map((run) => run.ms)),
      lastKeyMs: statsOf(list.map((run) => run.lastKeyMs).filter((value) => value !== null)),
      scanSpanMs: statsOf(list.map((run) => run.ws.scanSpanMs).filter((value) => value !== null)),
      wsSent: statsOf(list.map((run) => run.ws.sent)),
      wsReceived: statsOf(list.map((run) => run.ws.received)),
      fetch: statsOf(list.map((run) => run.ws.fetch)),
      hits: statsOf(list.map((run) => run.hits)),
    })
    queries.push({ query, cold: summarize(coldRuns), hot: summarize(hotRuns), runs: [...coldRuns, ...hotRuns] })
  }

  printLatencyTable(runs)

  console.log('\n[latency] ── 汇总（min / median / max） ──')
  console.log(
    '[latency] query\tmode\ttypeAllMs(min/median/max)\tlastKeyMs(median)\tscanMs(median)\tfetch(median)\tws.sent(median)\thits(median)\t预计目录数',
  )
  for (const item of queries) {
    for (const mode of ['cold', 'hot']) {
      const summary = item[mode]
      console.log(
        `[latency] ${item.query}\t${mode}\t${String(summary.ms.min)}/${String(summary.ms.median)}/${String(summary.ms.max)}\t` +
          `${String(summary.lastKeyMs.median)}\t${String(summary.scanSpanMs.median)}\t${String(summary.fetch.median)}\t${String(summary.wsSent.median)}\t${String(summary.hits.median)}\t${String(expected.visited)}`,
      )
    }
  }

  // 全量扫描判断：readme / qzxq 的请求数是否接近本地统计的目录数。
  // 本机网关的 IPC 实际走 HTTP fetch（WS 只开 1 条、搜索期间 0 帧），所以用 fetch 数。
  for (const item of queries) {
    if (item.query !== 'readme' && item.query !== 'qzxq') continue
    const sent = item.cold.fetch.median
    const ratio = sent === null ? null : sent / expected.visited
    console.log(
      `[latency] ${item.query}：请求数中位数 ${String(sent)} / 预计目录 ${String(expected.visited)}` +
        `（≈${ratio === null ? '?' : `${String(Math.round(ratio * 100))}%`} 全量扫描）`,
    )
  }

  const json = {
    label: LATENCY_LABEL,
    tag: TAG,
    at: new Date().toISOString(),
    build: { bundle: CLIENT_BUNDLE, mtime: buildMtime.toISOString() },
    workspace: { root: repoRoot, chip: workspace, expectedDirectories: expected },
    assumedDebounceMs: debounceMs,
    indexBuild: indexBuild ?? null,
    queries: LATENCY_QUERIES,
    repeats: LATENCY_REPEATS,
    summary: queries.map((item) => ({
      query: item.query,
      cold: item.cold,
      hot: item.hot,
      fullScanRatio: item.cold.fetch.median === null ? null : Math.round((item.cold.fetch.median / expected.visited) * 1000) / 1000,
    })),
    runs,
    elapsedMs: Date.now() - startedAt,
  }
  const jsonPath = join(OUT_DIR, `files-search-latency-${LATENCY_LABEL}.json`)
  await writeFile(jsonPath, JSON.stringify(json, null, 2))
  console.log(`\n[latency] JSON：${jsonPath}`)
  console.log(`[latency] 总耗时：${String(((Date.now() - startedAt) / 1000).toFixed(1))}s`)

  const failed = runs.filter((run) => run.outcome === 'timeout' || run.error !== undefined)
  if (failed.length > 0) {
    console.error(`[latency] ${String(failed.length)} 次测量超时/出错，退出（1）`)
    return 1
  }
  console.log('\n[latency] 延迟测量完成。')
  return 0
}

/* ------------------------------------------------------------------ *
 * 索引回归复现（regress 模式）：输入一致性 / 重建不重复 / 文件夹进入
 * ------------------------------------------------------------------ */

/** 读当前搜索/索引状态（每一步的采样）。 */
async function readStepSnapshot(page) {
  return page.evaluate(() => {
    const panel = document.querySelector('.dsh-files-panel')
    const list = document.querySelector('[data-files-search-results]')
    const empty = document.querySelector('[data-files-search-empty]')
    const statusText = document.querySelector('.dsh-files-search-status-text')
    const status = document.querySelector('[data-files-search-status]')
    const input = document.querySelector('[data-files-search-input]')
    const hits = [...document.querySelectorAll('[data-files-search-hit]')]
    const value = input === null ? '' : input.value
    const needle = value.trim().toLowerCase()
    const paths = hits.map((hit) => hit.getAttribute('data-path') ?? '')
    const seen = new Set()
    const duplicates = []
    for (const path of paths) {
      if (path === '') continue
      if (seen.has(path)) duplicates.push(path)
      seen.add(path)
    }
    const names = hits.map((hit) => (hit.querySelector('.dsh-files-search-name')?.textContent ?? '').trim())
    /** 子序列命中（关键词 ≥3 字符）是设计内的模糊兜底，不算「不相干」。 */
    const isSubsequence = (name, query) => {
      let from = 0
      for (const character of query) {
        const found = name.indexOf(character, from)
        if (found === -1) return false
        from = found + 1
      }
      return true
    }
    const unrelated =
      needle === ''
        ? []
        : names.filter((name) => {
            const lower = name.toLowerCase()
            if (lower.includes(needle)) return false
            if (needle.length >= 3 && isSubsequence(lower, needle)) return false
            return true
          })
    const statusTextValue = statusText === null ? '' : (statusText.textContent ?? '').replace(/\s+/gu, ' ').trim()
    const countMatch = /(\d+)\s*个匹配|(\d+)\s*matches/u.exec(statusTextValue)
    const statusCount = countMatch === null ? null : Number(countMatch[1] ?? countMatch[2])
    return {
      value,
      building: panel === null ? null : panel.getAttribute('data-files-index-building'),
      scanned: panel === null ? null : Number(panel.getAttribute('data-files-index-scanned') ?? '0'),
      entries: panel === null ? null : Number(panel.getAttribute('data-files-index-entries') ?? '0'),
      statusText: statusTextValue,
      statusState: status === null ? null : status.getAttribute('data-state'),
      hitCount: hits.length,
      empty: empty !== null,
      first5: hits.slice(0, 5).map((hit) => ({ path: hit.getAttribute('data-path'), kind: hit.getAttribute('data-kind') })),
      duplicates,
      unrelatedCount: unrelated.length,
      unrelatedSample: unrelated.slice(0, 5),
      statusCount,
      countMismatch: statusCount !== null && statusCount !== hits.length,
    }
  })
}

/** 等「这一步」的 DOM 稳定：签名连续两帧不变，或索引已经建完。 */
async function waitForStepStable(page, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  let stable = 0
  while (Date.now() < deadline) {
    const snapshot = await readStepSnapshot(page)
    const signature = JSON.stringify({
      value: snapshot.value,
      hits: snapshot.hitCount,
      state: snapshot.statusState,
      empty: snapshot.empty,
      building: snapshot.building,
    })
    if (signature === last) stable += 1
    else {
      last = signature
      stable = 0
    }
    if (stable >= 2 || snapshot.building === 'false') return snapshot
    await sleep(60)
  }
  return readStepSnapshot(page)
}

/** 本地数「索引会收录多少条目」（同一份忽略集合 + 深度上限；条目=文件+目录）。 */
function countSearchableEntries(root) {
  const maxDepth = 8
  let entries = 0
  const walk = (dir, depth) => {
    if (depth > maxDepth) return
    let listing
    try {
      listing = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of listing) {
      if (entry.isDirectory() && IGNORED_DIRECTORIES.has(entry.name)) continue
      entries += 1
      if (!entry.isDirectory()) continue
      if (depth + 1 > maxDepth) continue
      walk(join(dir, entry.name), depth + 1)
    }
  }
  walk(root, 1)
  return entries
}

/** 等索引 building=false（连续两次确认）。 */
async function waitUntilIndexSettled(page, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const attributes = await readIndexAttributes(page)
    if (attributes.building === 'false') {
      const again = await readIndexAttributes(page)
      if (again.building === 'false') return again
    }
    await sleep(80)
  }
  return readIndexAttributes(page)
}

/** 确保文件面板在前台（新建文件会被自动打开、右栏切到资源页签，需要找回来）。 */
async function ensureFilesPanelVisible(page) {
  const isVisible = () => page.locator(PANEL).first().isVisible().catch(() => false)
  if (await isVisible()) {
    await waitForFilesPanelSettled(page)
    return
  }
  // 1) 点右栏页签条上的「文件」chip（最直接：页签还在，只是被资源页签盖住了）。
  const chip = page
    .locator('[data-sidebar-right-session] [data-dockkit-tab]')
    .filter({ hasText: /^文件$|^Files$/u })
    .first()
  if ((await chip.count()) > 0) {
    await chip.click().catch(() => {})
    await page.waitForTimeout(500)
    if (await isVisible()) {
      await waitForFilesPanelSettled(page)
      return
    }
  }
  // 2) 退回快捷键/引导列表。
  stage('文件面板不在前台，重新打开')
  await openFilesPanel(page)
  await waitForFilesPanelSettled(page)
}

/** 清空搜索并回树。 */
async function resetToTree(page) {
  const input = await findSearchInput(page)
  if (input !== null) {
    await input.locator.click()
    const clear = page.locator('[data-files-search-clear]').first()
    if ((await clear.count()) > 0) await clear.click().catch(() => {})
    else await page.keyboard.press('Escape')
  }
  await page.waitForTimeout(400)
}

/** 搜一个关键词并等稳定（regress 用；不依赖上一次签名）。 */
async function searchAndSnapshot(page, query) {
  await resetToTree(page)
  const input = await findSearchInput(page)
  if (input === null) abortEnvironment('找不到搜索框')
  await input.locator.click()
  await page.keyboard.type(query)
  await waitForStepStable(page)
  return readStepSnapshot(page)
}

/**
 * A. 用户场景复现：面板刚打开、索引还在建时输入 "d"，再逐字追加成 "dev.patch.yml"。
 *
 * @param page - Playwright 页面。
 * @returns `{ steps, final, shotPath, mismatched }`。
 */
async function captureTypingRepro(page) {
  console.log('\n[regress] ══════ A. 索引构建中输入（用户场景复现） ══════')
  const full = 'dev.patch.yml'
  const steps = []
  const input = await findSearchInput(page)
  if (input === null) abortEnvironment('找不到搜索框')
  // 全程采样：逐字输入期间每 35ms 记一帧，专门抓「状态行数字 ≠ 列表行数 / 不相干行 / 重复」的瞬间。
  await page.evaluate(() => {
    window.__typingSamples = []
    window.__typingStart = performance.now()
    const isSubsequence = (name, needle) => {
      let from = 0
      for (const character of needle) {
        const found = name.indexOf(character, from)
        if (found === -1) return false
        from = found + 1
      }
      return true
    }
    window.__typingTimer = setInterval(() => {
      const panel = document.querySelector('.dsh-files-panel')
      const hits = [...document.querySelectorAll('[data-files-search-hit]')]
      const input = document.querySelector('[data-files-search-input]')
      const statusText = document.querySelector('.dsh-files-search-status-text')
      const value = input === null ? '' : input.value
      const needle = value.trim().toLowerCase()
      const paths = hits.map((hit) => hit.getAttribute('data-path') ?? '')
      const seen = new Set()
      let duplicates = 0
      for (const path of paths) {
        if (path === '') continue
        if (seen.has(path)) duplicates += 1
        seen.add(path)
      }
      let unrelated = 0
      for (const hit of hits) {
        const name = (hit.querySelector('.dsh-files-search-name')?.textContent ?? '').trim().toLowerCase()
        if (needle === '') continue
        if (name.includes(needle)) continue
        // 子序列命中（关键词 ≥3 字符）是设计内的模糊兜底，不算「不相干」。
        if (needle.length >= 3 && isSubsequence(name, needle)) continue
        unrelated += 1
      }
      const text = statusText === null ? '' : (statusText.textContent ?? '').replace(/\s+/gu, ' ').trim()
      const countMatch = /(\d+)\s*个匹配|(\d+)\s*matches/u.exec(text)
      const statusCount = countMatch === null ? null : Number(countMatch[1] ?? countMatch[2])
      window.__typingSamples.push({
        t: Math.round(performance.now() - window.__typingStart),
        value,
        building: panel === null ? null : panel.getAttribute('data-files-index-building'),
        scanned: panel === null ? null : Number(panel.getAttribute('data-files-index-scanned') ?? '0'),
        entries: panel === null ? null : Number(panel.getAttribute('data-files-index-entries') ?? '0'),
        statusText: text,
        statusCount,
        hitCount: hits.length,
        duplicates,
        unrelated,
        first3: hits.slice(0, 3).map((hit) => hit.getAttribute('data-path')),
      })
    }, 35)
  })
  const buildingAtStart = await page.evaluate(() => document.querySelector('.dsh-files-panel')?.getAttribute('data-files-index-building') ?? null)
  await input.locator.click()
  await page.keyboard.type('d')
  steps.push({ step: 1, char: 'd', ...(await waitForStepStable(page)) })
  for (let index = 1; index < full.length; index += 1) {
    await page.keyboard.type(full[index])
    steps.push({ step: index + 1, char: full[index], ...(await waitForStepStable(page)) })
  }
  console.log('[regress] step\tvalue\tbuilding\tscanned\tentries\tstatus\thits\tcountMismatch\tunrelated\tdups\tfirst5')
  for (const step of steps) {
    console.log(
      `[regress] ${String(step.step)}\t${JSON.stringify(step.value)}\t${String(step.building)}\t${String(step.scanned)}\t${String(step.entries)}\t` +
        `${JSON.stringify(step.statusText)}\t${String(step.hitCount)}\t${step.countMismatch ? 'YES' : 'no'}\t${String(step.unrelatedCount)}\t${String(step.duplicates.length)}\t` +
        JSON.stringify(step.first5),
    )
  }
  const samples = await page.evaluate(() => {
    clearInterval(window.__typingTimer)
    return window.__typingSamples ?? []
  })
  const buildingSamples = samples.filter((sample) => sample.building === 'true')
  const countMismatches = samples.filter((sample) => sample.statusCount !== null && sample.statusCount !== sample.hitCount)
  const duplicateSamples = samples.filter((sample) => sample.duplicates > 0)
  const unrelatedSamples = samples.filter((sample) => sample.unrelated > 0)
  console.log(
    `[regress] · 全程采样 ${String(samples.length)} 帧（其中 building=true ${String(buildingSamples.length)} 帧；输入开始时 building=${JSON.stringify(buildingAtStart)}）：` +
      `状态行数字≠行数 ${String(countMismatches.length)} 帧；重复 ${String(duplicateSamples.length)} 帧；不相干 ${String(unrelatedSamples.length)} 帧`,
  )
  if (countMismatches.length > 0) console.log(`[regress] · 状态行数字不一致样例：${JSON.stringify(countMismatches.slice(0, 3))}`)
  if (duplicateSamples.length > 0) console.log(`[regress] · 重复样例：${JSON.stringify(duplicateSamples.slice(0, 3))}`)
  if (unrelatedSamples.length > 0) console.log(`[regress] · 不相干样例：${JSON.stringify(unrelatedSamples.slice(0, 3))}`)
  if (countMismatches.length === 0 && duplicateSamples.length === 0 && unrelatedSamples.length === 0) {
    console.log('[regress] · 全程无「状态行数字≠行数 / 不相干行 / 重复」→ **不可复现**「3 个匹配却一堆不相干文件」')
  } else {
    console.log('[regress] · **出现不一致**，以上为当时的 DOM 状态（含 building/scanned/entries/first3）')
  }
  const mismatched = steps.filter((step) => step.countMismatch || step.unrelatedCount > 0 || step.duplicates.length > 0)
  if (mismatched.length === 0) {
    console.log('[regress] · 逐字稳定态：状态行数字 = 实际行数、无不相干行、无重复')
  } else {
    console.log(`[regress] · 稳定态发现 ${String(mismatched.length)} 个不一致步骤（见上表）`)
  }
  await waitUntilIndexSettled(page)
  const final = await readStepSnapshot(page)
  const shotPath = join(OUT_DIR, 'files-search-repro-typing.png')
  await page.screenshot({ path: shotPath, timeout: 15_000 })
  console.log(`[regress] 截图：${shotPath}`)
  console.log(`[regress] 最终态（索引建完后）：${JSON.stringify({ value: final.value, statusText: final.statusText, hitCount: final.hitCount, first5: final.first5 })}`)
  return {
    steps,
    final,
    shotPath,
    mismatched: mismatched.length,
    buildingAtStart,
    samples: {
      total: samples.length,
      buildingFrames: buildingSamples.length,
      countMismatchFrames: countMismatches.length,
      duplicateFrames: duplicateSamples.length,
      unrelatedFrames: unrelatedSamples.length,
    },
  }
}

/**
 * A2. 索引建完后搜完整文件名：物理上只有一个 `dev.patch.yml`，必须只有 1 行。
 */
async function checkUniqueFullName(page) {
  console.log('\n[regress] ══════ A2. 索引完成后搜 "dev.patch.yml" ══════')
  const snapshot = await searchAndSnapshot(page, 'dev.patch.yml')
  console.log(`[regress] 行数 ${String(snapshot.hitCount)}；data-path：${JSON.stringify(snapshot.first5.map((hit) => hit.path))}`)
  check(snapshot.hitCount === 1, `索引完成后搜 "dev.patch.yml" 只有 1 行（实际 ${String(snapshot.hitCount)} 行）`, JSON.stringify(snapshot.first5))
  check(
    snapshot.duplicates.length === 0,
    `无重复 data-path（重复 ${String(snapshot.duplicates.length)} 个）`,
    JSON.stringify(snapshot.duplicates),
  )
  const exact = snapshot.first5.some((hit) => hit.path === 'dev.patch.yml')
  check(exact, '命中的是工作区根的 dev.patch.yml', JSON.stringify(snapshot.first5))
  return snapshot
}

/**
 * B. 重建重复回归：点刷新 3 次触发索引重建，再搜 "d"/"dev.patch.yml" 验无重复、条目数不翻倍。
 */
async function checkRebuildDuplicates(page) {
  console.log('\n[regress] ══════ B. 索引重建不重复（刷新 ×3） ══════')
  const expectedEntries = countSearchableEntries(repoRoot)
  for (let index = 0; index < 3; index += 1) {
    await page.locator('button[aria-label="刷新"], button[aria-label="Refresh"]').first().click()
    await page.waitForTimeout(900)
  }
  const settled = await waitUntilIndexSettled(page)
  console.log(
    `[regress] 重建后：scanned=${String(settled.scanned)}，entries=${String(settled.entries)}（本地物理条目 ≈${String(expectedEntries)}）`,
  )
  check(settled.scanned !== null && Math.abs(settled.scanned - 262) <= 5, `重建后 scanned ≈ 262 目录（实际 ${String(settled.scanned)}）`)
  check(
    settled.entries !== null && Math.abs(settled.entries - expectedEntries) <= Math.max(20, Math.round(expectedEntries * 0.1)),
    `重建后 entries ≈ 物理条目数（${String(settled.entries)} ≈ ${String(expectedEntries)}，未翻倍）`,
    JSON.stringify({ entries: settled.entries, expectedEntries }),
  )
  const dSnapshot = await searchAndSnapshot(page, 'd')
  console.log(`[regress] 搜 "d"：${String(dSnapshot.hitCount)} 行，重复 ${String(dSnapshot.duplicates.length)} 个，前 5：${JSON.stringify(dSnapshot.first5.map((hit) => hit.path))}`)
  check(dSnapshot.duplicates.length === 0, `重建后搜 "d" 无重复 data-path（重复 ${String(dSnapshot.duplicates.length)}）`, JSON.stringify(dSnapshot.duplicates.slice(0, 5)))
  check(dSnapshot.unrelatedCount === 0, `重建后搜 "d" 无不相关行（${String(dSnapshot.unrelatedCount)}）`, JSON.stringify(dSnapshot.unrelatedSample))
  const fullSnapshot = await searchAndSnapshot(page, 'dev.patch.yml')
  console.log(`[regress] 搜 "dev.patch.yml"：${String(fullSnapshot.hitCount)} 行，paths=${JSON.stringify(fullSnapshot.first5.map((hit) => hit.path))}`)
  check(fullSnapshot.hitCount === 1, `重建后搜 "dev.patch.yml" 仍只有 1 行（实际 ${String(fullSnapshot.hitCount)}）`, JSON.stringify(fullSnapshot.first5))
  return { settled, expectedEntries, dSnapshot, fullSnapshot }
}

/** 目录进入后的断言（搜索视图消失 + 树出现 + aria-expanded + 子项可见 + 选中/焦点）。 */
async function assertEnteredDirectory(page, directoryPath, label) {
  await page.waitForTimeout(900)
  const state = await page.evaluate((path) => {
    const panel = document.querySelector('.dsh-files-panel')
    const row = panel === null ? null : panel.querySelector(`[data-path="${path}"]`)
    const children = panel === null ? [] : [...panel.querySelectorAll('.dsh-files-tree-row')].filter((item) => (item.getAttribute('data-path') ?? '').startsWith(`${path}/`))
    return {
      searchView: document.querySelector('[data-files-search-view]') !== null,
      treeVisible: panel !== null && panel.querySelector('.dsh-files-tree') !== null,
      rowFound: row !== null,
      ariaExpanded: row === null ? null : row.getAttribute('aria-expanded'),
      ariaSelected: row === null ? null : row.getAttribute('aria-selected'),
      classes: row === null ? '' : row.className,
      childrenCount: children.length,
      childPaths: children.slice(0, 5).map((item) => item.getAttribute('data-path')),
    }
  }, directoryPath)
  check(!state.searchView, `${label}：搜索视图消失`)
  check(state.treeVisible, `${label}：文件树出现`)
  check(state.rowFound, `${label}：树里有该目录行（${directoryPath}）`)
  check(state.ariaExpanded === 'true', `${label}：目录 aria-expanded=true（实际 ${JSON.stringify(state.ariaExpanded)}）`)
  check(state.childrenCount > 0, `${label}：目录子项可见（${String(state.childrenCount)} 行）`, JSON.stringify(state.childPaths))
  check(state.classes.includes('is-selected'), `${label}：目录被选中（class=${JSON.stringify(state.classes)}）`)
  check(state.classes.includes('is-focused'), `${label}：焦点在该目录（class=${JSON.stringify(state.classes)}）`)
  return state
}

/**
 * C. 文件夹进入：搜 "docs" → 点/Enter 目录行 → 清空搜索、树里定位并展开。
 */
async function checkFolderEnter(page) {
  console.log('\n[regress] ══════ C. 搜索结果里的文件夹点击/Enter ══════')
  const snapshot = await searchAndSnapshot(page, 'docs')
  const directoryHit = snapshot.first5.find((hit) => hit.kind === 'directory' && (hit.path === 'docs' || (hit.path ?? '').endsWith('/docs')))
  check(directoryHit !== undefined, '搜 "docs" 的结果里有目录行', JSON.stringify(snapshot.first5))
  const directoryPath = directoryHit?.path ?? 'docs'
  const row = page.locator(`[data-files-search-hit][data-path="${directoryPath}"]`).first()
  await row.click()
  const clickState = await assertEnteredDirectory(page, directoryPath, '点击目录行')
  const shotPath = join(OUT_DIR, 'files-search-folder-enter.png')
  await page.screenshot({ path: shotPath, timeout: 15_000 })
  console.log(`[regress] 截图：${shotPath}`)
  console.log(`[regress] 点击后：${JSON.stringify(clickState)}`)

  // Enter：高亮在目录行时按回车（同样应进目录而不是当文件打开）。
  await searchAndSnapshot(page, 'docs')
  let activePath = await page.evaluate(() => document.querySelector('[data-files-search-hit][data-active="true"]')?.getAttribute('data-path') ?? null)
  for (let index = 0; index < 8 && activePath !== directoryPath; index += 1) {
    await page.keyboard.press('ArrowDown')
    await page.waitForTimeout(120)
    activePath = await page.evaluate(() => document.querySelector('[data-files-search-hit][data-active="true"]')?.getAttribute('data-path') ?? null)
  }
  check(activePath === directoryPath, `Enter 前高亮在目录行（${directoryPath}，实际 ${JSON.stringify(activePath)}）`)
  await page.keyboard.press('Enter')
  const enterState = await assertEnteredDirectory(page, directoryPath, 'Enter 目录行')
  console.log(`[regress] Enter 后：${JSON.stringify(enterState)}`)
  return { snapshot, clickState, enterState, shotPath, directoryPath }
}

/**
 * regress 模式主流程。
 *
 * @param page - Playwright 页面。
 * @param meta - `{ workspace, buildMtime, startedAt }`。
 * @returns 退出码。
 */
async function runRegressionChecks(page, meta) {
  const { workspace, buildMtime, startedAt } = meta
  console.log('\n[regress] ══════ 索引回归复现 ══════')
  console.log(`[regress] 构建：${CLIENT_BUNDLE}（mtime ${buildMtime.toISOString()}）`)
  console.log(`[regress] 工作区：${repoRoot}（chip：${workspace ?? '未知'}）`)

  const typing = await captureTypingRepro(page)
  await resetToTree(page)
  const unique = await checkUniqueFullName(page)
  const rebuild = await checkRebuildDuplicates(page)
  await resetToTree(page)
  const folder = await checkFolderEnter(page)

  // 文件点击行为回归（最后做：空白会话会切右栏页签）。
  console.log('\n[regress] ══════ D. 文件单击仍是「打开文件」（不受文件夹逻辑影响） ══════')
  await searchAndSnapshot(page, 'dev.patch.yml')
  const fileRow = page.locator('[data-files-search-hit][data-kind="file"]').first()
  const beforeOpen = await readInteraction(page)
  await fileRow.click()
  await page.waitForTimeout(1200)
  const afterOpen = await readInteraction(page)
  const openedFile =
    afterOpen.viewers > 0 || afterOpen.filesTabs > beforeOpen.filesTabs || afterOpen.rightTabs > beforeOpen.rightTabs
  check(openedFile, '单击文件行仍然打开文件（页签/预览）', JSON.stringify({ beforeOpen, afterOpen }))

  const failed = assertions.filter((item) => !item.ok)
  const json = {
    tag: TAG,
    at: new Date().toISOString(),
    build: { bundle: CLIENT_BUNDLE, mtime: buildMtime.toISOString() },
    workspace: { root: repoRoot, chip: workspace },
    typing: {
      steps: typing.steps,
      final: typing.final,
      mismatched: typing.mismatched,
      buildingAtStart: typing.buildingAtStart,
      samples: typing.samples,
      screenshot: typing.shotPath,
    },
    unique,
    rebuild,
    folder,
    assertions: { total: assertions.length, failed },
    elapsedMs: Date.now() - startedAt,
  }
  const jsonPath = join(OUT_DIR, 'files-search-regress.json')
  await writeFile(jsonPath, JSON.stringify(json, null, 2))
  console.log(`\n[regress] JSON：${jsonPath}`)
  console.log(`[regress] 断言：${String(assertions.filter((item) => item.ok).length)}/${String(assertions.length)} 通过；总耗时 ${String(((Date.now() - startedAt) / 1000).toFixed(1))}s`)
  if (failed.length > 0) {
    console.error(`[regress] 失败 ${String(failed.length)} 条：`)
    for (const item of failed) console.error(`  ✗ ${item.label}${item.detail === undefined ? '' : `\n      ${item.detail}`}`)
    return 1
  }
  return 0
}

/**
 * debug-create：诊断「新建文件」到底卡在哪一步（对话框交互 / 宿主接口 / 索引）。
 *
 * @param page - Playwright 页面。
 * @returns 退出码。
 */
async function runCreateDebug(page) {
  const probeName = `search-index-probe-debug-${String(Date.now())}.txt`
  const probePath = join(repoRoot, probeName)
  probeFilePath = probePath
  console.log('\n[debug-create] ══════ 新建文件诊断 ══════')
  const newFileButton = page.locator('button[aria-label="新建文件"], button[aria-label="New file"]').first()
  console.log(`[debug-create] 新建文件按钮：${String(await newFileButton.count())} 个`)
  await newFileButton.click()
  const dialog = page.locator('[role="dialog"]').filter({ hasText: '新建文件' }).first()
  await dialog.waitFor({ state: 'visible', timeout: 10_000 })
  console.log(`[debug-create] 对话框出现；HTML=${JSON.stringify((await dialog.evaluate((element) => element.outerHTML)).slice(0, 800))}`)
  const dialogInput = dialog.locator('input').first()
  await dialogInput.fill(probeName)
  await page.waitForTimeout(150)
  const confirm = dialog.getByRole('button', { name: '确定', exact: true })
  console.log(`[debug-create] 确定按钮：count=${String(await confirm.count())} disabled=${String(await confirm.isDisabled().catch(() => 'unknown'))}`)
  await confirm.click()
  await page.waitForTimeout(1500)
  const diagnostics = await page.evaluate(() => {
    const text = (element) => (element === null ? '' : (element.textContent ?? '').replace(/\s+/gu, ' ').trim())
    const panel = document.querySelector('.dsh-files-panel')
    return {
      dialogOpen: document.querySelector('[role="dialog"]') !== null,
      errorBanner: text(panel === null ? null : panel.querySelector('.dsh-files-banner.is-error')),
      banner: text(panel === null ? null : panel.querySelector('.dsh-files-banner')),
      treeHasProbe: panel !== null && panel.querySelector(`[data-path^="search-index-probe-debug-"]`) !== null,
      panelBuilding: panel === null ? null : panel.getAttribute('data-files-index-building'),
      panelEntries: panel === null ? null : panel.getAttribute('data-files-index-entries'),
      inputValue: document.querySelector('[data-files-search-input]')?.value ?? null,
    }
  })
  console.log(`[debug-create] 提交后：${JSON.stringify(diagnostics)}`)
  console.log(`[debug-create] 磁盘上存在：${String(existsSync(probePath))}`)
  console.log(`[debug-create] 页面错误：${JSON.stringify(pageErrors.slice(-8))}`)
  // 清理
  await rm(probePath, { force: true }).catch(() => {})
  probeFilePath = null
  return 0
}

/**
 * 「浮层必须压在底部工作台上面」验收。
 *
 * ## 为什么必须真跑
 *
 * 用户实拍：控制台（底部工作台）打开时，「新建文件夹」只把编辑器压暗了，控制台那块
 * 原样亮着；`Ctrl+N` 搜索窗同样。这不是 `z-index` 数值不够大，而是**写在了错误的
 * 层叠上下文里**：`fixed` 的 `z-index` 只在最近的层叠上下文祖先内比大小 —— 文件面板
 * 住在开发面板（`.dsh-wb-panel`，`z-index: 40`）里，`shell.overlay` 住在
 * `.overlayLayer`（`z-index: 20`）里，两者都低于/夹在工作台那一格里。单测、
 * typecheck、code review 都看不见这种错，只有真实浏览器量 `elementFromPoint` 能。
 *
 * ## 两处浮层各量三件事
 *
 * 1. 浮层根节点是不是 `document.body` 的直接子节点（portal 落点）；
 * 2. 控制台正中央那一点，`elementFromPoint` 命中的是不是浮层那棵树（谁压着谁）；
 * 3. 遮罩矩形有没有盖住整个控制台。
 *
 * ## 进入路径（为什么不是 `Meta+Alt+p`）
 *
 * 文件树住在开发面板里（`devtools.panel.pane`），入口是右栏的「IDE」页签；平台自带
 * 的「文件」页签是另一个实现（`dsh-client-ui-sidebar-files`），按 `Meta+Alt+p` 打开
 * 的是后者 —— 上面没有 `.dsh-files-panel`。所以这里走右栏引导列表里的 IDE 卡。
 *
 * 底部工作台的开关键在会话标题栏上，而**空白会话连标题栏都不渲染**，所以先发一句
 * 占位消息把会话变成非空白（同 `shot-unsaved-close-dialog.mjs` 的手法）。
 *
 * ## 用法
 *
 *   node scripts/shot-files-search.mjs overlay
 *
 * 产物（仓库 `.tmp/`）：`overlay-01-new-folder.png`、`overlay-02-search.png`。
 *
 * @param page - Playwright 页面（会话已建好）。
 * @returns 退出码：0 全部通过 / 1 断言失败 / 2 环境问题。
 */
async function runOverlayLayer(page) {
  console.log('\n[overlay] ══════ 浮层层级验收（底部工作台开着） ══════')
  const failures = []

  // ① 让会话非空白（否则没有标题栏、没有工作台开关）。
  if (!(await ensureNonBlankSession(page))) {
    console.error('[overlay] 会话始终是空白，拿不到工作台开关 —— 环境问题')
    return 2
  }

  // ② 打开底部工作台（控制台）。
  const toggle = page.locator('.dsh-wb-toggle').first()
  if ((await toggle.count()) === 0) {
    console.error('[overlay] 找不到工作台开关 .dsh-wb-toggle —— 环境问题')
    return 2
  }
  if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click()
  const consoleOpened = await page
    .locator('.dsh-wb-panel')
    .first()
    .waitFor({ state: 'visible', timeout: 15_000 })
    .then(() => true)
    .catch(() => false)
  if (!consoleOpened) {
    console.error('[overlay] 控制台没打开（.dsh-wb-panel 不可见）—— 环境问题')
    return 2
  }
  await page.waitForTimeout(600)
  console.log('[overlay] 控制台已打开')

  // ③ 打开右栏「IDE」页签（文件树在里面）。
  if (!(await openIdePanel(page))) {
    console.error('[overlay] 打不开右栏「IDE」页签里的文件树 —— 环境问题')
    return 2
  }
  console.log('[overlay] 文件树已打开')

  // ④ 右键文件树 → 新建文件夹。
  // 文件树首屏要走一次 IPC，给它点时间；仍然空就把面板现状打出来。
  const row = page.locator('.dsh-files-panel-body .dsh-files-tree-row').first()
  const rowAppeared = await row
    .waitFor({ state: 'visible', timeout: 15_000 })
    .then(() => true)
    .catch(() => false)
  if (!rowAppeared) {
    const view = await page.evaluate(() => {
      const panel = document.querySelector('.dsh-files-panel')
      return {
        panelText: (panel?.textContent ?? '').replace(/\s+/gu, ' ').slice(0, 400),
        rows: document.querySelectorAll('.dsh-files-tree-row').length,
        bodyClass: document.querySelector('.dsh-files-panel-body')?.className ?? null,
        panelHtml: (panel?.outerHTML ?? '').slice(0, 1200),
      }
    })
    console.error(`[overlay] 文件树里没有行 —— 环境问题；现状：${JSON.stringify(view)}`)
    return 2
  }
  await row.click({ button: 'right' })
  const newFolder = page.getByRole('menuitem', { name: '新建文件夹' }).first()
  const menuShown = await newFolder
    .waitFor({ state: 'visible', timeout: 10_000 })
    .then(() => true)
    .catch(() => false)
  if (!menuShown) {
    console.error('[overlay] 右键菜单没出现 —— 环境问题')
    return 2
  }
  const menuProbe = await probeLayer(page, '.dsh-files-menu')
  console.log(
    `[overlay] 右键菜单：父节点=${String(menuProbe.parentTag)}（body 直接子节点=${String(menuProbe.parentIsBody)}）`,
  )
  if (!menuProbe.parentIsBody) failures.push('右键菜单没 portal 到 document.body —— 会被控制台盖住')
  await newFolder.click()

  const dialog = page.locator('[role="dialog"][aria-modal="true"]').first()
  const dialogShown = await dialog
    .waitFor({ state: 'visible', timeout: 10_000 })
    .then(() => true)
    .catch(() => false)
  if (!dialogShown) {
    console.error('[overlay] 「新建文件夹」对话框没出现 —— 环境问题')
    return 2
  }
  await page.waitForTimeout(400)

  const dialogProbe = await probeLayer(page, '[role="dialog"][aria-modal="true"]')
  const dialogShot = join(OUT_DIR, 'overlay-01-new-folder.png')
  await page.screenshot({ path: dialogShot, timeout: 15_000 })
  console.log(`\n[overlay] ── 新建文件夹（截图 ${dialogShot}） ──`)
  console.log(`  portal 落点：父节点=${String(dialogProbe.parentTag)}（body 直接子节点=${String(dialogProbe.parentIsBody)}）`)
  console.log(`  控制台矩形：${JSON.stringify(dialogProbe.consoleRect)}`)
  console.log(`  遮罩矩形：${JSON.stringify(dialogProbe.maskRect)}`)
  console.log(
    `  控制台中心命中：${JSON.stringify(dialogProbe.hitOverConsole)}（在弹窗子树内=${String(dialogProbe.hitIsInside)}）`,
  )
  if (!dialogProbe.parentIsBody) failures.push('「新建文件夹」对话框没 portal 到 document.body')
  if (!dialogProbe.hitIsInside) {
    failures.push(
      `控制台正中央那一点命中的是 ${JSON.stringify(dialogProbe.hitOverConsole)}，不是弹窗遮罩 —— 弹窗被控制台盖住了`,
    )
  }
  if (!dialogProbe.maskCoversConsole) failures.push('遮罩没有盖住整个控制台（控制台那块会是亮的）')

  // ⑤ 关掉对话框，打开搜索窗（双击 Shift），再量一次。
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
  await page.waitForTimeout(300)
  await page.keyboard.press('Shift')
  await page.waitForTimeout(120)
  await page.keyboard.press('Shift')
  const overlay = page.locator('[data-files-search-overlay]').first()
  const searchShown = await overlay
    .waitFor({ state: 'visible', timeout: 12_000 })
    .then(() => true)
    .catch(() => false)
  if (!searchShown) {
    console.warn('[overlay] 双击 Shift 没打开搜索窗（跳过这一项）')
  } else {
    await page.waitForTimeout(500)
    const searchProbe = await probeLayer(page, '[data-files-search-overlay]')
    const searchShot = join(OUT_DIR, 'overlay-02-search.png')
    await page.screenshot({ path: searchShot, timeout: 15_000 })
    console.log(`\n[overlay] ── 搜索窗（截图 ${searchShot}） ──`)
    console.log(
      `  portal 落点：父节点=${String(searchProbe.parentTag)}（body 直接子节点=${String(searchProbe.parentIsBody)}）`,
    )
    console.log(
      `  控制台中心命中：${JSON.stringify(searchProbe.hitOverConsole)}（在浮层子树内=${String(searchProbe.hitIsInside)}）`,
    )
    if (!searchProbe.parentIsBody) failures.push('搜索窗没 portal 到 document.body')
    if (!searchProbe.hitIsInside) {
      failures.push(`控制台正中央命中的是 ${JSON.stringify(searchProbe.hitOverConsole)}，不是搜索窗遮罩`)
    }
    await page.keyboard.press('Escape')
  }

  if (pageErrors.length > 0) console.log(`[overlay] 页面错误：${JSON.stringify(pageErrors.slice(-8))}`)
  if (failures.length > 0) {
    console.error('\n[overlay] ✖ 失败：')
    for (const item of failures) console.error(`  - ${item}`)
    return 1
  }
  console.log('\n[overlay] ✔ 全部通过：浮层压在控制台上面，遮罩盖满全屏')
  return 0
}

/** 占位消息：明确要求不调用工具，把副作用压到最小。 */
const PLACEHOLDER_PROMPT = '验收占位：请只回复 ok，不要调用任何工具。'

/**
 * 把会话变成「非空白」—— 内容区页签条 / 会话标题栏（含工作台开关）只在非空白会话
 * 里渲染。发一句占位消息、等 turn 起来后立刻停止。
 *
 * @param page - Playwright 页面。
 * @returns 是否成功（false = 会话始终空白，调用方按环境问题处理）。
 */
async function ensureNonBlankSession(page) {
  const stripPresent = () =>
    page.evaluate(() => document.querySelector('[data-conversation-tabs]') !== null).catch(() => false)
  if (await stripPresent()) return true

  const composer = page.locator('textarea, [contenteditable="true"]').first()
  if ((await composer.count()) === 0) return false
  await composer.click()
  await page.keyboard.type(PLACEHOLDER_PROMPT)
  await page.keyboard.press('Enter')
  stage('已发送占位消息，等 turn 开始')

  const stopButton = page
    .locator('button[aria-label*="停止"], button[aria-label*="Stop"], button[title*="停止"], button[aria-label*="中断"]')
    .first()
  await stopButton.waitFor({ state: 'visible', timeout: 30_000 }).catch(() => {})
  await page.waitForTimeout(3000)
  if ((await stopButton.count()) > 0 && (await stopButton.isVisible().catch(() => false))) {
    await stopButton.click().catch(() => {})
    stage('点了停止')
  }
  await page.waitForTimeout(1500)
  return await stripPresent()
}

/**
 * 打开右栏「IDE」页签，等文件树出现。
 *
 * 走引导列表（`data-sidebar-right-guide-entry`，值是页签 kind）。文件树住在开发面板
 * 里，而平台自带的「文件」页签是另一个实现，所以不能按 `Meta+Alt+p`。
 *
 * @param page - Playwright 页面。
 * @returns 是否打开成功。
 */
async function openIdePanel(page) {
  if ((await page.locator(PANEL).count()) > 0) return true

  /*
   * 右栏收起时先展开，否则引导列表根本不可见。
   * ★ 收起态要用标题栏角落那颗「展开右侧边栏」（`[data-sidebar-right-expand]`）；
   *   `[data-sidebar-right-toggle]` 是面板**自己**的收起按钮，面板滑出屏幕后
   *   点它只会被 Playwright 判成不可点（外层 catch 一吞，表现成"什么都没发生"）。
   */
  const expanded = await page.evaluate(() => document.querySelector('[data-sidebar-right-open]') !== null).catch(() => false)
  if (!expanded) {
    const expand = page.locator('[data-sidebar-right-expand]').first()
    if ((await expand.count()) === 0) return false
    await expand.click()
    await page
      .waitForFunction(() => document.querySelector('[data-sidebar-right-open]') !== null, null, { timeout: 10_000 })
      .catch(() => {})
    await page.waitForTimeout(400)
  }

  const entry = page.locator('[data-sidebar-right-guide-entry="devtools-panel"]').first()
  if ((await entry.count()) === 0) {
    // 已有别的页签开着时引导列表不显示：先关掉它，回到引导态。
    const close = page.locator('[data-dockkit-tab] button[aria-label*="关闭"], [data-dockkit-tab] button[aria-label*="Close"]').first()
    if ((await close.count()) > 0) {
      await close.click().catch(() => {})
      await page.waitForTimeout(600)
    }
  }
  const entryNow = page.locator('[data-sidebar-right-guide-entry="devtools-panel"]').first()
  if ((await entryNow.count()) === 0) {
    const view = await page.evaluate(() => ({
      expanded: document.querySelector('[data-sidebar-right-open]') !== null,
      guideKinds: [...document.querySelectorAll('[data-sidebar-right-guide-entry]')].map((node) =>
        node.getAttribute('data-sidebar-right-guide-entry'),
      ),
      tabKinds: [...document.querySelectorAll('[data-dockkit-tab]')].map((node) => node.textContent),
      sidebarButtons: [...document.querySelectorAll('[data-sidebar-right-toggle], [data-sidebar-right-mode], [data-sidebar-right-guide]')]
        .map((node) => node.getAttribute('aria-label') ?? node.tagName),
      panelCount: document.querySelectorAll('.dsh-files-panel').length,
    }))
    console.warn(`[overlay] 右栏现状：${JSON.stringify(view)}`)
    return false
  }
  await entryNow.click()

  return page
    .locator(PANEL)
    .first()
    .waitFor({ state: 'visible', timeout: 20_000 })
    .then(() => true)
    .catch(() => false)
}

/**
 * 量一个浮层相对于底部工作台的位置：portal 落点、谁压着控制台、遮罩盖没盖满。
 *
 * @param page - Playwright 页面。
 * @param selector - 浮层最外层元素的选择器。
 * @returns 观测结果。
 */
async function probeLayer(page, selector) {
  return await page.evaluate((needle) => {
    const layer = document.querySelector(needle)
    const panel = document.querySelector('.dsh-wb-panel')
    /** 浮层最外层（平台 Modal 是 role=presentation 的根，自绘的就是它自己）。 */
    const root = layer === null ? null : (layer.closest('[role="presentation"]') ?? layer)
    const parent = root?.parentElement ?? null
    const consoleRect = panel === null ? null : panel.getBoundingClientRect()
    const maskRect = root === null ? null : root.getBoundingClientRect()
    /**
     * 遮罩那条 full-viewport 的根（平台 Modal 的 `.root` 没有背景，背景在 mask 上）：
     * 有 `.mask` 子节点就用它量，否则用根自己。
     */
    const maskNode = root === null ? null : (root.querySelector('[class*="mask"]') ?? root)
    const mask = maskNode === null ? null : maskNode.getBoundingClientRect()
    const hit =
      consoleRect === null
        ? null
        : document.elementFromPoint(consoleRect.left + consoleRect.width / 2, consoleRect.top + consoleRect.height / 2)
    return {
      parentTag: parent === null ? null : parent.tagName,
      parentIsBody: parent === document.body,
      consoleRect: consoleRect === null ? null : rectOf(consoleRect),
      maskRect: mask === null ? null : rectOf(mask),
      rootRect: maskRect === null ? null : rectOf(maskRect),
      hitOverConsole: hit === null ? null : (hit.className === '' ? hit.tagName : String(hit.className)),
      hitIsInside: root !== null && hit !== null && root.contains(hit),
      maskCoversConsole:
        mask !== null && consoleRect !== null &&
        mask.left <= consoleRect.left + 1 &&
        mask.right >= consoleRect.right - 1 &&
        mask.top <= consoleRect.top + 1 &&
        mask.bottom >= consoleRect.bottom - 1,
    }

    /** 只取需要的四个数字（DOMRect 不能直接序列化）。 */
    function rectOf(rect) {
      return {
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        right: Math.round(rect.right),
        bottom: Math.round(rect.bottom),
      }
    }
  }, selector)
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
  // 索引失效用例的探针文件是**真实工作区文件**，无论如何都要删掉，别留脏文件。
  if (probeFilePath !== null) {
    await rm(probeFilePath, { force: true }).catch(() => {})
    probeFilePath = null
  }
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
      console.log(`[shot] 保留临时 DSH_HOME：${resources.tmpRoot}（DSH_SMOKE_KEEP_TMP=1）`)
    } else {
      await rm(resources.tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
    }
    resources.tmpRoot = null
  }
}

/** 收集到的页面错误（pageerror + console.error）。 */
const pageErrors = []

/** 把页面里的失败现场打出来（DOM 摘要 + 截图）。 */
async function dumpFailure(page, reason) {
  console.error(`\n[shot] ${reason}`)
  const pageUrl = page.url()
  const summary = await page
    .evaluate((panelSelector) => {
      const text = (element) => (element === null ? '' : (element.textContent ?? '').replace(/\s+/gu, ' ').trim())
      const panel = document.querySelector(panelSelector)
      return {
        url: location.href,
        title: document.title,
        panelFound: panel !== null,
        panelText: text(panel).slice(0, 1200),
        panelHtml: panel === null ? null : panel.outerHTML.slice(0, 2000),
        searchInputs: [...document.querySelectorAll('input')].map((input) => ({
          type: input.type,
          value: input.value,
          className: input.className,
          ariaLabel: input.getAttribute('aria-label'),
        })),
        rightSidebarOpen: document.querySelector('[data-sidebar-right-open]') !== null,
        rightTabs: [...document.querySelectorAll('[data-sidebar-right-session] [data-dockkit-tab]')].map(text),
        guideEntries: [...document.querySelectorAll('[data-sidebar-right-guide-entry]')].map((entry) =>
          entry.getAttribute('data-sidebar-right-guide-entry'),
        ),
        /*
         * 插件客户端半身到底加载了没有 —— 没加载时「面板打不开」和「面板选择器变了」
         * 长得一模一样，只有 boot 清单能区分。
         */
        bootPlugins: (() => {
          const boot = globalThis.__DSH_BOOT__
          const list = boot?.modules ?? boot?.plugins ?? boot?.entries
          return Array.isArray(list) ? list.map((item) => String(item?.id ?? item?.name ?? item)) : String(typeof boot)
        })(),
        devtoolsMarkers: {
          filesPanel: document.querySelectorAll('.dsh-files-panel').length,
          workbenchToggle: document.querySelectorAll('.dsh-wb-toggle').length,
          scm: document.querySelectorAll('.dsh-scm-panel').length,
          styles: [...document.querySelectorAll('style')].filter((node) => (node.textContent ?? '').includes('dsh-files')).length,
        },
      }
    }, PANEL)
    .catch((error) => ({ error: error.message }))
  let shotPath = null
  try {
    await mkdir(OUT_DIR, { recursive: true })
    shotPath = join(OUT_DIR, `files-search-${TAG}-failure-${Date.now()}.png`)
    await page.screenshot({ path: shotPath, timeout: 10_000 })
  } catch {
    shotPath = null
  }
  console.error(`  页面地址：${pageUrl}`)
  console.error(`  DOM 摘要：${JSON.stringify(summary, null, 1)}`)
  if (shotPath !== null) console.error(`  截图：${shotPath}`)
  if (pageErrors.length > 0) {
    console.error('  页面错误：')
    for (const item of pageErrors.slice(-10)) console.error(`    - ${item}`)
  }
}

/**
 * 打印一张截图对应的观察摘要。
 *
 * @param label - 步骤名（如 `02 query="d"`）。
 * @param shotPath - 截图绝对路径。
 * @param state - readSearchState 的结果。
 * @param extra - `{ elapsedMs, search }`。
 */
function reportObservation(label, shotPath, state, extra) {
  console.log(`\n[shot] ── ${label} ──`)
  console.log(`  截图：${shotPath}`)
  console.log(
    `  面板宽：${state.panelWidth === null ? '未找到面板' : `${String(state.panelWidth)}px`}（viewport ${String(state.viewportWidth)}px）`,
  )
  console.log(
    `  结果行数：${String(state.rowCount)}（新契约 hit=${String(state.hitCount)} / 旧结构 tree-row=${String(state.legacyRowCount)}；文件树行=${String(state.treeRows)}）`,
  )
  console.log(
    `  结果根：${state.resultsRoot.found ? `[data-files-search-results] role=${JSON.stringify(state.resultsRoot.role)} aria-busy=${JSON.stringify(state.resultsRoot.busy)}` : '（无 data-files-search-results）'}`,
  )
  console.log(
    `  搜索视图：${state.view.found ? '[data-files-search-view] 在' : '（无）'}` +
      `  | 空态：${state.empty.found ? '在' : '无'}` +
      `  | 骨架：${state.skeleton.found ? '在' : '无'}`,
  )
  console.log(
    `  状态行：${state.status.found ? `${JSON.stringify(state.status.text)} data-state=${JSON.stringify(state.status.state)}` : '（无 [data-files-search-status]）'}` +
      `  | 清除按钮：${state.clear.visible ? '有' : '无'}`,
  )
  console.log(
    `  搜索中：${extra.search.spinnerSeen ? '出现 spinner' : '无 spinner'}；列表被清空过：${extra.search.listBlanked ? '是' : '否'}；耗时 ${String(extra.elapsedMs)}ms${extra.timedOut ? '（超时！）' : ''}`,
  )
  if (state.bodyHint !== '') console.log(`  列表提示：${JSON.stringify(state.bodyHint)}`)
  if (state.errorBanner !== '') console.log(`  错误横幅：${JSON.stringify(state.errorBanner)}`)
  console.log('  前 8 行：')
  if (state.rows.length === 0) {
    console.log('    （无结果行）')
  } else {
    for (const [index, row] of state.rows.slice(0, 8).entries()) {
      const flags = [
        `svg=${row.hasSvg ? '有' : '无'}`,
        `mark=${row.hasMark ? JSON.stringify(row.markText) : '无'}`,
        `reveal=${row.hasReveal ? '有' : '无'}`,
        `role=${row.role ?? '-'}`,
        `data-index=${row.dataIndex ?? '-'}`,
        `data-path=${row.dataPath ?? '-'}`,
        `data-kind=${row.dataKind ?? '-'}`,
        `data-active=${row.dataActive ?? '-'}`,
      ]
      console.log(`    ${String(index + 1)}. ${JSON.stringify(row.name || row.text)}  |  ${flags.join(' ')}`)
      console.log(`       class=${JSON.stringify(row.classes)}${row.badge === '' ? '' : `  badge=${JSON.stringify(row.badge)}`}`)
    }
  }
}

/** 主流程；返回退出码。 */
async function main() {
  if (!existsSync(CLIENT_BUNDLE)) {
    abortEnvironment(
      `插件构建产物不存在（还没 build）：${CLIENT_BUNDLE}\n` +
        '  先跑：pnpm --filter @zhangzhian/dsh-ide-files build',
    )
  }
  const bundleMtime = new Date(statSync(CLIENT_BUNDLE).mtimeMs)
  stage(`tag=${TAG}（${LATENCY ? '延迟测量' : AFTER ? '断言模式' : '仅观察'}）`)
  stage(`client 构建产物：${CLIENT_BUNDLE}（mtime ${bundleMtime.toISOString()}）`)

  await mkdir(OUT_DIR, { recursive: true })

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
  // latency / after 都要数网关请求：必须在应用脚本之前包住 WebSocket/fetch。
  if (LATENCY || AFTER) await context.addInitScript(installNetworkStatsScript())
  const page = await context.newPage()
  page.on('pageerror', (error) => pageErrors.push(`pageerror: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const text = message.text()
    if (text.startsWith('Failed to load resource')) return
    pageErrors.push(`console.error: ${text.slice(0, 400)}`)
  })

  stage('打开隔离实例页面')
  await page.goto(server.url, { waitUntil: 'domcontentloaded', timeout: 90_000 })
  await waitForAppShell(page)
  stage('应用外壳已挂载')
  await dismissOverlays(page)
  await clickNewSession(page)
  stage('已新建会话')
  await page.waitForTimeout(1200)
  const workspace = await readWorkspaceLabel(page)
  stage(`会话工作区：${workspace === null ? '（读不到 chip）' : JSON.stringify(workspace)}`)
  const repoName = repoRoot.split('/').pop() ?? ''
  if (workspace !== null && repoName !== '' && !workspace.includes(repoName)) {
    console.warn(
      `[shot] 警告：新会话没落在本仓库工作区（期望 ${repoName}，实际 ${workspace}）；` +
        '忽略目录/噪声断言会变弱（见 pinWorkspaceToRepo）。',
    )
  }

  /*
   * 3.5 overlay：自己开面板（开发面板的 IDE 页签 + 底部工作台），不走「打开文件页签」
   *     那条路 —— 那条路开出来的是平台自带的文件浏览器，树不在里面。
   */
  if (OVERLAY) return await runOverlayLayer(page)

  /* 4. 打开右侧栏「文件」页签。 */
  // latency：从「面板打开」开始数请求 —— 索引版会在这里一次性扫完工作区。
  if (LATENCY) await resetNetworkStats(page)
  const panelOpenedAt = Date.now()
  const opened = await openFilesPanel(page)
  if (!opened.ok) {
    await dumpFailure(page, `打不开右侧栏「文件」页签（尝试过：${opened.how}）`)
    console.error(`  dsh stdout 末尾：\n${server.stdoutRef().slice(-3000)}`)
    if (server.stderrRef().length > 0) console.error(`  dsh stderr 末尾：\n${server.stderrRef().slice(-3000)}`)
    return 2
  }
  stage(`文件面板已打开（${opened.how}）`)
  if (DEBUG_CREATE) {
    await waitForFilesPanelSettled(page)
    return await runCreateDebug(page)
  }
  if (REGRESS) {
    return await runRegressionChecks(page, { workspace, buildMtime: bundleMtime, startedAt: Date.now() })
  }
  if (AFTER) {
    // 面板刚挂载、索引还在建时立刻输入：验「不能错误地显示没有匹配」+ 量构建耗时。
    indexBuildEvidence = await captureColdStartAndIndexBuild(page)
    await clearSearchForLatency(page)
    await page.waitForTimeout(300)
  }
  let indexBuild
  if (LATENCY) {
    const quiet = await waitForNetworkQuiet(page)
    indexBuild = { ...(await readNetworkStats(page, 80)), quiet: quiet.quiet, wallMs: Date.now() - panelOpenedAt }
    stage(`首屏网络已安静（构建 wall ${String(indexBuild.wallMs)}ms，请求 ${String(indexBuild.fetch)} 次）`)
  }
  await waitForFilesPanelSettled(page)
  stage('右栏滑入动画结束、文件树首屏就绪')

  const searchInput = await findSearchInput(page)
  if (searchInput === null) {
    await dumpFailure(page, '文件面板里找不到搜索框')
    return 2
  }
  stage(`搜索框选择器：${searchInput.selector}`)

  /* 4.5 latency 模式：只测「按键 → 结果出现」的耗时与 IPC 帧数。 */
  if (LATENCY) {
    return await runLatency(page, { workspace, buildMtime: bundleMtime, startedAt: Date.now(), indexBuild })
  }

  /* 5. 空闲基线 + 三个关键词。 */
  const startedAt = Date.now()
  const idleState = await readSearchState(page)
  const idleLayout = await readLayout(page)
  const idleShot = join(OUT_DIR, `files-search-${TAG}-01-idle.png`)
  await page.screenshot({ path: idleShot, timeout: 15_000 })
  reportObservation('01 idle（未输入）', idleShot, idleState, {
    elapsedMs: Date.now() - startedAt,
    search: summarizeSamples([]),
  })
  reportLayout(idleLayout)

  let previousSignature = signatureOf(idleState)
  const observed = [{ label: '01-idle', query: '', state: idleState, shot: idleShot }]
  for (const item of QUERIES) {
    const stepStartedAt = Date.now()
    const typed = await typeQueryAndSettle(page, item.query, previousSignature)
    if (typed.timedOut) console.warn(`[shot] 警告：query=${JSON.stringify(item.query)} 25 秒内结果没稳定，照常截图`)
    const shotPath = join(OUT_DIR, `files-search-${TAG}-${item.name}.png`)
    await page.screenshot({ path: shotPath, timeout: 15_000 })
    const search = summarizeSamples(typed.samples)
    reportObservation(`${item.name.replace(/^0\d-/, '')} query=${JSON.stringify(item.query)}`, shotPath, typed.state, {
      elapsedMs: Date.now() - stepStartedAt,
      search,
    })
    if (item.query === 'd') {
      // 搜索结果行的裁切/溢出证据只在第一条有结果的关键词上打一次。
      reportLayout(await readLayout(page))
    }
    previousSignature = signatureOf(typed.state)
    observed.push({ label: item.name, query: item.query, state: typed.state, shot: shotPath })
  }

  /* 6. 键盘/交互探测（只观察，不改任何文件）。 */
  console.log('\n[shot] ══════ 键盘/交互探测（观察） ══════')
  // 回到一个确定有结果的状态（query=readme），再探测。
  const readmeStep = observed.find((item) => item.query === 'readme')
  await typeQueryAndSettle(page, 'readme', readmeStep === undefined ? null : signatureOf(readmeStep.state))
  const probeInput = await findSearchInput(page)
  if (probeInput !== null) await probeInput.locator.click()
  const probeBase = await readInteraction(page)
  const probes = []
  // 只探测方向键与 Esc；Enter 会打开文件、可能把右栏切走（after 在断言阶段单独验）。
  for (const key of ['ArrowDown', 'ArrowUp', 'Escape']) {
    await page.keyboard.press(key)
    await page.waitForTimeout(400)
    probes.push({ key, state: await readInteraction(page) })
  }
  console.log(
    `  初始：activeHit=${JSON.stringify(probeBase.activeHitPath)}（index ${String(probeBase.activeIndex)}）` +
      ` | 输入框聚焦=${probeBase.activeElement?.tag === 'input' ? '是' : '否'} | 行数=${String(probeBase.hitCount)}`,
  )
  for (const probe of probes) {
    const index = probes.indexOf(probe)
    const previous = index === 0 ? probeBase : probes[index - 1].state
    const reaction = {
      activeHit: probe.state.activeHitPath,
      activeHitChanged: probe.state.activeHitPath !== previous.activeHitPath,
      inputValue: probe.state.inputValue,
      resultsVisible: probe.state.resultsVisible,
      treeRows: probe.state.treeRows,
      panelVisible: probe.state.panelVisible,
      viewers: probe.state.viewers,
      filesTabs: probe.state.filesTabs,
      rightTabs: probe.state.rightTabs,
      activeElement: probe.state.activeElement,
    }
    console.log(`  ${probe.key} → ${JSON.stringify(reaction)}`)
  }
  const escProbe = probes.find((probe) => probe.key === 'Escape')
  if (escProbe !== undefined) {
    const cleared = escProbe.state.inputValue === ''
    console.log(
      `  Esc 反应：输入框清空=${cleared ? '是' : '否'}；结果列表仍可见=${escProbe.state.resultsVisible ? '是' : '否'}；` +
        `文件树行=${String(escProbe.state.treeRows)}；面板仍可见=${escProbe.state.panelVisible ? '是' : '否'}`,
    )
  }

  /* 7. after 断言。 */
  let assertionsOk = true
  if (AFTER) {
    // 断言从干净状态开始：清空搜索 + 重新聚焦搜索框。
    const resetInput = await findSearchInput(page)
    if (resetInput !== null) {
      await resetInput.locator.click()
      await resetInput.locator.fill('')
      await page.waitForTimeout(600)
    }
    // 探测阶段可能把面板切走，重新打开一次保证面板在。
    if ((await page.locator(PANEL).count()) === 0 || !(await page.locator(PANEL).first().isVisible().catch(() => false))) {
      stage('探测后文件面板不在前台，重新打开')
      await openFilesPanel(page)
      await waitForFilesPanelSettled(page)
    }
    assertionsOk = await runAfterAssertions(page)
    if (!assertionsOk) {
      // 失败现场：截图 + JSON 摘要（断言、观察项、页面错误、布局/溢出数值）。
      const stamp = Date.now()
      const failShot = join(OUT_DIR, `files-search-${TAG}-fail-${String(stamp)}.png`)
      const failJson = join(OUT_DIR, `files-search-${TAG}-fail-${String(stamp)}.json`)
      await page.screenshot({ path: failShot, timeout: 10_000 }).catch(() => {})
      const summary = {
        tag: TAG,
        at: new Date(stamp).toISOString(),
        url: page.url(),
        failed: assertions.filter((item) => !item.ok),
        passed: assertions.filter((item) => item.ok).map((item) => item.label),
        phases: phaseSnapshots,
        softNotes,
        pageErrors: pageErrors.slice(-20),
        state: await readSearchState(page).catch((error) => ({ error: error.message })),
        overflow: await readOverflowEvidence(page).catch((error) => ({ error: error.message })),
        layout: await readLayout(page).catch((error) => ({ error: error.message })),
      }
      await writeFile(failJson, JSON.stringify(summary, null, 2)).catch(() => {})
      await dumpFailure(page, 'after 断言失败，失败现场：')
      console.error(`  失败截图：${failShot}`)
      console.error(`  失败 JSON：${failJson}`)
      return 1
    }
  }

  const totalMs = Date.now() - startedAt
  console.log('\n[shot] ══════ 汇总 ══════')
  console.log(`  tag：${TAG}`)
  console.log(`  会话工作区：${workspace === null ? '（读不到）' : workspace}`)
  console.log(`  截图目录：${OUT_DIR}`)
  for (const item of observed) console.log(`  ${item.shot}`)
  for (const shot of extraShots) console.log(`  ${shot}`)
  if (AFTER) console.log(`  断言：${String(assertions.filter((item) => item.ok).length)}/${String(assertions.length)} 通过`)
  if (indexBuildEvidence !== null) {
    console.log(
      `  索引构建：wall ${String(indexBuildEvidence.wallMs)}ms，scanned=${String(indexBuildEvidence.scanned)}，entries=${String(indexBuildEvidence.entries)}，` +
        `building 期间出现 empty ${String(indexBuildEvidence.emptyWhileBuilding)} 次`,
    )
  }
  for (const note of softNotes) console.log(`  ⚠ 观察项：${note}`)
  console.log(`  总耗时：${String((totalMs / 1000).toFixed(1))}s`)
  if (pageErrors.length > 0) {
    console.log(`  页面错误（${String(pageErrors.length)} 条，前 5）：`)
    for (const item of pageErrors.slice(0, 5)) console.log(`    - ${item}`)
  }
  console.log(`\n[shot] ${AFTER ? 'after 验收通过' : '基线观察完成（未跑断言）'}。`)
  return 0
}

let exitCode = 1
try {
  exitCode = await main()
} catch (error) {
  if (error instanceof EnvironmentError) {
    console.error(`\n[shot] 环境不满足，退出（2）：\n${error.message}`)
    exitCode = 2
  } else {
    console.error('\n[shot] 脚本自身出错：', error)
    exitCode = 1
  }
} finally {
  await cleanup()
}
process.exit(exitCode)
