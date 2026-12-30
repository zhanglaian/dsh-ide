#!/usr/bin/env node
/**
 * 关「有未保存改动的文件页签」→ 确认对话框的 **改前基线 / 改后验收** 脚本。
 *
 * ## 为什么需要它
 *
 * 用户原话："不要使用浏览器默认的太丑了" —— 关脏页签原来弹的是 `window.confirm`
 * （原生模态：样式不受主题控制、深色界面里一块刺眼的白、阻塞渲染进程、标题是页面标题
 * 而不是文件名）。改成插件自绘对话框以后，下面这些**只有真实浏览器能证明**：
 *
 *   1. `window.confirm` 是否真的不再触发（`page.on('dialog')` 一次都不该来）；
 *   2. 对话框的 DOM 契约（背板 / `role=dialog` / `aria-modal` / 三个按钮）与 portal 落点；
 *   3. `Escape` / 点「取消」= 继续编辑：页签还在、**仍未保存**；
 *   4. 点「丢弃并关闭」：页签关掉、**磁盘仍是旧内容**（打字没落盘）；
 *   5. 点「保存并关闭」：页签关掉、**磁盘包含刚输入的字**（`fs.readFileSync` 断言）。
 *
 * 单测 / jsdom 证明不了焦点、portal、原生对话框与磁盘的联动，所以必须真跑。
 *
 * ## 两种模式
 *
 *   node scripts/shot-unsaved-close-dialog.mjs before   # 改前基线：断言会收到**原生 confirm**
 *   node scripts/shot-unsaved-close-dialog.mjs after    # 改后验收：断言**不再**有原生弹窗 + 4 条行为
 *
 * ### before 怎么拿到「改前」的 bundle
 *
 * 本仓库的 `packages/*\/client/` 是构建产物、**不进 git**，Lead 改完源码重新构建后旧
 * bundle 就没了。所以基线用 `git archive <BASELINE_COMMIT>` 把**改动前的源码**导出到
 * `.tmp/unsaved-baseline/`（不动工作区、不动 git 状态），在里面重新构建一份 client，
 * 再把隔离 profile 里指向本包的软链临时改到那份构建上。构建结果缓存在 `.tmp/`，重跑
 * 只建一次。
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
 * 所以复制完按**原树**里的位置 resolve 成绝对路径再重建。函数复制自
 * `scripts/shot-files-search.mjs` / `scripts/smoke-terminal-links.mjs`。
 *
 * ## 空白会话没有内容区页签条（本脚本必须绕开）
 *
 * 平台的 `ConversationSessionHeader` 是 `showTabs = !hideChrome && tabs.length > 1`，
 * 而 `hideChrome` = "会话是不是空白"。空白会话整个标题栏都不渲染 → 插件探测到
 * `stripAvailable = false`，点文件会走平台的资源导航（**右栏**新页签），根本不会出现
 * 我们要验的 `[data-files-tab]`。所以先发一句最小的占位消息让会话「非空白」，再打开
 * 文件面板。占位消息发完立刻点停止，几乎不产生生成内容。
 *
 * ## 产物（仓库 `.tmp/`）
 *
 *   unsaved-close-dialog-before-01-dirty.png          改前：脏页签（点 ✕ 之前）
 *   unsaved-close-dialog-before-02-cancelled.png      改前：原生 confirm 取消后页签仍在、仍脏
 *   unsaved-close-dialog-before-03-accepted.png       改前：原生 confirm 确定后页签被直接关掉
 *   unsaved-close-dialog-after-narrow.png             改后：200px 手机窄屏（断言三档都不被裁）
 *   unsaved-close-dialog-after.png                    改后：**深色主题** + 自绘对话框（最重要）
 *   unsaved-close-dialog-after-light.png              改后：浅色主题 + 自绘对话框
 *   unsaved-close-dialog-after-01-escape.png          改后：Esc 之后页签仍在、仍脏
 *   unsaved-close-dialog-after-02-cancel.png          改后：点「取消」之后同上
 *   unsaved-close-dialog-after-03-discard.png         改后：丢弃并关闭之后
 *   unsaved-close-dialog-after-04-save.png            改后：保存并关闭之后
 *   unsaved-close-dialog-after-05-draft-tab-switch.png 改后：切走再切回后草稿还在不在
 *
 * ## 退出码
 *
 * - `0` before 成功复现原生 confirm，或 after 全部断言通过；
 * - `1` 断言失败（附可复现细节 + 失败现场截图）；
 * - `2` 环境问题（构建产物缺失、dsh 起不来、文件面板/页签开不出来、Playwright/Chrome 不可用）。
 *
 * 临时目录可用 `DSH_SMOKE_KEEP_TMP=1` 保留排查；单次运行目标 < 5 分钟。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readlinkSync, statSync, symlinkSync, unlinkSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')

/** 运行标签：`before` = 改前基线；`after` = 改后验收。 */
const TAG = process.argv[2] ?? 'after'
const AFTER = TAG === 'after'
const BEFORE = TAG === 'before'

/** 改动前的 commit（Lead 的改动在它之上未提交；即便之后提交了，它仍是改动前的父提交）。 */
const BASELINE_COMMIT = process.env.DSH_BASELINE_COMMIT ?? 'f5d0cde'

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

/** 编辑对象：工作区里的临时夹具（`.tmp/` 已 gitignore，不碰任何被跟踪文件）。 */
const FIXTURE_A = '.tmp/unsaved-dialog-fixture.txt'
const FIXTURE_B = '.tmp/unsaved-dialog-fixture-b.txt'
const FIXTURE_A_ABS = join(repoRoot, FIXTURE_A)
const FIXTURE_B_ABS = join(repoRoot, FIXTURE_B)
/** 磁盘上的「旧内容」：丢弃 / 取消之后它必须保持原样。 */
const OLD_CONTENT = 'line one\nline two\n'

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

/** 断言结果收集器。 */
const checks = []

/**
 * 记一条断言（不抛，跑完统一汇总；失败也不打断后续证据收集）。
 *
 * @param ok - 是否通过。
 * @param label - 断言名。
 * @param detail - 证据（对象/字符串）。
 */
function check(ok, label, detail) {
  checks.push({ ok, label, detail })
  const mark = ok ? '✔' : '✘'
  console.log(`  ${mark} ${label}${detail === undefined ? '' : `  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
  return ok
}

/** 观察项（只报告，不计入退出码）：设计问题 / 边界表现。 */
const observations = []

/**
 * 记一条观察项（不参与验收通过/失败的判定）。
 *
 * @param ok - 期望是否成立。
 * @param label - 观察名。
 * @param detail - 证据。
 */
function observe(ok, label, detail) {
  observations.push({ ok, label, detail })
  console.log(`  ${ok ? '✔' : '⚠'} ${label}${detail === undefined ? '' : `  ${JSON.stringify(detail)}`}`)
  return ok
}

/* ------------------------------------------------------------------ *
 * Playwright（本仓库刻意没装，借邻居 checkout 里那份）
 * ------------------------------------------------------------------ */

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
 * 改前基线 bundle：从 git 里的改动前 commit 导出源码 → 重新构建
 * ------------------------------------------------------------------ */

/** 基线构建根目录（`.tmp/` 已 gitignore）。 */
const BASELINE_ROOT = join(OUT_DIR, 'unsaved-baseline')
/** 基线包目录（完整的 package：lib + client + locale + package.json）。 */
const BASELINE_PKG = join(BASELINE_ROOT, 'src', 'packages', 'base', 'dsh-ide-files')

/**
 * 一次性构建「改动前」的插件包（含旧 client bundle）。
 *
 * 为什么不用 `.publish/` 里的旧 tarball：那是 11-03 的子集，未必等于 HEAD 的父提交。
 * 用 `git archive <commit>` 导出的是**逐字节的改动前源码**，构建出的旧 bundle 才是
 * 「同一棵树、只差这次改动」的对照。导出目录在 `.tmp/`，不污染工作区、不改 git 状态。
 *
 * @returns 基线包目录（可直接替代 profile 里指向本包的软链）。
 */
async function ensureBaselinePackage() {
  const bundlePath = join(BASELINE_PKG, 'client', 'client.js')
  if (existsSync(bundlePath)) {
    const text = await readFile(bundlePath, 'utf8')
    const hasConfirm = text.includes('window.confirm(')
    const hasDialog = text.includes('data-files-unsaved-dialog')
    if (hasConfirm && !hasDialog) {
      stage(`复用缓存的改前基线构建：${BASELINE_PKG}`)
      return BASELINE_PKG
    }
    stage('缓存的基线构建不符合预期（不是改动前的代码），重新构建')
  }

  const archived = await gitArchiveTo(BASELINE_COMMIT, join(BASELINE_ROOT, 'src'))
  if (!archived) abortEnvironment(`git archive ${BASELINE_COMMIT} 失败（基线源码导不出来）`)
  stage(`已导出改动前源码：commit ${BASELINE_COMMIT} → ${join(BASELINE_ROOT, 'src')}`)

  // 构建工具链/依赖用工作区里的（`.tmp/` 里的导出不带 node_modules）。
  symlinkSync(join(repoRoot, 'node_modules'), join(BASELINE_ROOT, 'src', 'node_modules'))
  symlinkSync(join(PLUGIN_DIR, 'node_modules'), join(BASELINE_PKG, 'node_modules'))

  const run = (command, args, cwd, label) => {
    stage(`基线构建：${label}`)
    const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
    if (result.status !== 0) {
      abortEnvironment(
        `改前基线构建失败（${label}，退出码 ${String(result.status)}）。\n` +
          `  stdout 末尾：\n${String(result.stdout ?? '').slice(-3000)}\n` +
          `  stderr 末尾：\n${String(result.stderr ?? '').slice(-3000)}`,
      )
    }
  }
  const bin = (name) => join(repoRoot, 'node_modules', '.bin', name)
  run(process.execPath, ['../../scripts/check-css-templates.mjs', 'src/client/styles.ts'], BASELINE_PKG, 'check-css-templates')
  run(bin('tsc'), ['-p', 'tsconfig.json'], BASELINE_PKG, 'tsc（host 半）')
  run(bin('tsc'), ['-p', 'tsconfig.client.json'], BASELINE_PKG, 'tsc（client 半）')
  run(bin('tsdown'), [], BASELINE_PKG, 'tsdown（client bundle）')
  run(process.execPath, ['scripts/copy-sheet-css.mjs'], BASELINE_PKG, 'copy-sheet-css')

  if (!existsSync(join(BASELINE_PKG, 'client', 'client.js'))) {
    abortEnvironment(`基线构建结束了但产物不存在：${join(BASELINE_PKG, 'client', 'client.js')}`)
  }
  const text = await readFile(join(BASELINE_PKG, 'client', 'client.js'), 'utf8')
  if (!text.includes('window.confirm(') || text.includes('data-files-unsaved-dialog')) {
    abortEnvironment('基线 bundle 内容不符合预期（应该含 window.confirm、不含 data-files-unsaved-dialog）')
  }
  stage(`改前基线 bundle 就绪：${join(BASELINE_PKG, 'client', 'client.js')}`)
  return BASELINE_PKG
}

/**
 * `git archive <commit>` 解包到目标目录。
 *
 * @param commit - commit / tag。
 * @param targetDir - 目标目录（自动创建）。
 * @returns 成功为 true。
 */
async function gitArchiveTo(commit, targetDir) {
  await rm(targetDir, { recursive: true, force: true })
  await mkdir(targetDir, { recursive: true })
  const result = spawnSync(
    'bash',
    ['-c', 'git archive "$1" | tar -x -C "$2"', '--', commit, targetDir],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  )
  if (result.status !== 0) {
    console.error(`[shot] git archive 失败：${String(result.stderr ?? '').slice(-2000)}`)
    return false
  }
  return true
}

/**
 * 把隔离 profile 里 `@zhangzhian/dsh-ide-files` 的软链改到基线包。
 *
 * @param home - 隔离 home。
 * @param target - 基线包目录。
 */
function redirectPluginPackage(home, target) {
  const linkPath = join(home, 'profiles', PROFILE, 'node_modules', '@zhangzhian', 'dsh-ide-files')
  if (!existsSync(linkPath)) {
    abortEnvironment(`隔离 profile 里找不到插件软链：${linkPath}`)
  }
  unlinkSync(linkPath)
  symlinkSync(target, linkPath)
  stage(`插件软链改到改动前的构建：${linkPath} → ${target}`)
}

/* ------------------------------------------------------------------ *
 * 隔离 DSH_HOME：复制真实配置，重建软链（复制自 shot-files-search.mjs）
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
 * 让隔离实例的「新会话」落在**本仓库**工作区（同 shot-files-search.mjs）。
 *
 * @param storagePath - 副本里的 `storages/workspace.json`。
 * @returns 被提到第一位的 workspace id，或 null。
 */
async function pinWorkspaceToRepo(storagePath) {
  try {
    const data = JSON.parse(await readFile(storagePath, 'utf8'))
    const tables = data?.tables?.workspaces ?? {}
    const ids = Array.isArray(data?.global?.workspaceIds) ? data.global.workspaceIds : []
    const targetId = [...new Set([...ids, ...Object.keys(tables)])].find((id) => tables[id]?.path === repoRoot)
    if (targetId === undefined) {
      console.warn(`[shot] 警告：workspace.json 里没有 ${repoRoot} 这个工作区，沿用默认顺序`)
      return null
    }
    data.global.workspaceIds = [targetId, ...ids.filter((id) => id !== targetId)]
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
  const tmpRoot = await mkdtemp(join(tmpdir(), 'dsh-shot-unsaved-dialog-'))
  try {
    const home = join(tmpRoot, 'home')
    await mkdir(home, { recursive: true })

    stage(`复制配置到隔离 home：${home}`)
    await cp(realProfiles, join(home, 'profiles'), { recursive: true, force: true, verbatimSymlinks: false })
    const relinked = relinkAsAbsolute(join(home, 'profiles'), realProfiles)
    stage(`重建软链 ${String(relinked)} 条（相对 → 绝对）`)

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
 * 起隔离的 dsh web（复制自 shot-files-search.mjs）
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
    env: { ...process.env, DSH_HOME: home, SSH_CONNECTION: 'dsh-shot-unsaved-dialog' },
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
 * 页面操作：关弹层 → 新会话 → 打开右侧栏「文件」页签
 * ------------------------------------------------------------------ */

/**
 * 关掉首开弹层（「预览版说明」和/或「开始使用」）。
 *
 * @param page - Playwright 页面。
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

/** 文件面板根元素选择器。 */
const PANEL = '.dsh-files-panel'

/**
 * 打开右侧栏「文件」页签（快捷键 → 引导列表 → 「+」菜单，三级回退）。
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
  const toggle = page.locator('[data-sidebar-right-toggle]').first()
  if ((await toggle.count()) > 0) {
    const expanded = await page.evaluate(() => document.querySelector('[data-sidebar-right-open]') !== null)
    if (!expanded) {
      await toggle.click().catch(() => {})
      await page.waitForTimeout(600)
    }
  }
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
  return { ok: false, how: '未找到入口' }
}

/**
 * 等「文件面板」真正稳定：右栏滑入动画结束 + 文件树首屏加载完。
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
 * 让会话「非空白」——空白会话没有内容区页签条，我们就验不到 [data-files-tab]
 * ------------------------------------------------------------------ */

/** 占位消息：明确要求不调用工具，把副作用压到最小。 */
const PLACEHOLDER_PROMPT = '验收占位：请只回复 ok，不要调用任何工具。'

/**
 * 确保会话「非空白」，从而内容区页签条（`[data-conversation-tabs]`）存在。
 *
 * 步骤：发一句占位消息 → 等「停止」按钮出现（说明 turn 已开始、用户消息已落盘）→
 * 再等 3 秒 → 点停止 → 等 1.5 秒 → 断言页签条还在。若停了以后会话又回到空白
 * （停止太早、用户消息没落盘），退一步等这轮真的跑完（最多 60 秒）。
 *
 * @param page - Playwright 页面。
 */
async function ensureNonBlankSession(page) {
  const stripPresent = () =>
    page.evaluate(() => document.querySelector('[data-conversation-tabs]') !== null).catch(() => false)

  if (await stripPresent()) {
    stage('会话已非空白（内容区页签条已在）')
    return
  }
  await clickNewSession(page)
  await page.waitForTimeout(1200)

  const composer = page.locator('textarea, [contenteditable="true"]').first()
  if ((await composer.count()) === 0) abortEnvironment('找不到会话输入框（composer）')
  await composer.click()
  await page.keyboard.type(PLACEHOLDER_PROMPT)
  await page.keyboard.press('Enter')
  stage('已发送占位消息，等 turn 开始（用户消息落盘）')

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

  if (await stripPresent()) {
    stage('会话已非空白（内容区页签条出现）')
    return
  }
  // 兜底：等这一轮自然跑完（用户消息肯定已经落盘）。
  stage('停止后会话又变回空白，等它自己跑完')
  await page
    .waitForFunction(
      () => {
        const stop = document.querySelector(
          'button[aria-label*="停止"], button[aria-label*="Stop"], button[title*="停止"], button[aria-label*="中断"]',
        )
        return stop === null && document.querySelector('[data-conversation-tabs]') !== null
      },
      null,
      { timeout: 60_000 },
    )
    .catch(() => {})
  if (!(await stripPresent())) {
    abortEnvironment(
      '会话始终是空白（没有内容区页签条），点文件只会走右栏资源导航，验不到 [data-files-tab]。\n' +
        '  可能是隔离实例的模型调用不可用（占位消息没跑起来）。',
    )
  }
  stage('会话已非空白（等自然跑完后）')
}

/* ------------------------------------------------------------------ *
 * 文件树 / 页签 / 编辑器
 * ------------------------------------------------------------------ */

/** 页签组里某个文件的页签选择器。 */
const tabSelector = (path) => `[data-files-tab][title$="${basename(path)}"]`
/** 页签的关闭按钮。 */
const closeSelector = (path) => `${tabSelector(path)} .dsh-files-group-tab-close`
/** 页签上的「未保存」圆点。 */
const dotSelector = (path) => `${tabSelector(path)} .dsh-files-group-tab-dot`

/**
 * 在文件树里双击打开一个文件（双击 = 固定页签）。
 *
 * @param page - Playwright 页面。
 * @param relativePath - 工作区相对路径（如 `.tmp/unsaved-dialog-fixture.txt`）。
 */
async function openFixtureFromTree(page, relativePath) {
  const parts = relativePath.split('/')
  // 逐级展开父目录（树是懒加载的）。
  let prefix = ''
  for (const part of parts.slice(0, -1)) {
    prefix = prefix === '' ? part : `${prefix}/${part}`
    const row = page.locator(`.dsh-files-panel .dsh-files-tree-row[data-path="${prefix}"]`).first()
    await row.waitFor({ state: 'visible', timeout: 20_000 })
    const expanded = await row.getAttribute('aria-expanded')
    if (expanded !== 'true') {
      await row.dblclick()
      await page.waitForTimeout(900)
    }
  }
  const fileRow = page.locator(`.dsh-files-panel .dsh-files-tree-row[data-path="${relativePath}"]`).first()
  await fileRow.waitFor({ state: 'visible', timeout: 20_000 })
  await fileRow.dblclick()
  const tab = page.locator(tabSelector(relativePath)).first()
  await tab.waitFor({ state: 'visible', timeout: 20_000 })
  await page.waitForTimeout(600)
  stage(`已打开页签：${relativePath}`)
}

/**
 * 点进编辑器并输入一段文字，让页签变「未保存」。
 *
 * @param page - Playwright 页面。
 * @param relativePath - 工作区相对路径。
 * @param marker - 要输入的标记文字。
 */
async function typeIntoEditor(page, relativePath, marker) {
  const editor = page.locator('.dsh-files-group-body .cm-content').first()
  await editor.waitFor({ state: 'visible', timeout: 20_000 })
  await editor.click()
  await page.waitForTimeout(250)
  // 光标放到文档末尾附近再打字：点最后一行 → End。位置其实不影响「磁盘里有没有」的断言。
  await page.keyboard.press('End')
  await page.keyboard.type(marker, { delay: 20 })
  const dirtyDot = page.locator(dotSelector(relativePath)).first()
  await dirtyDot.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {})
  await page.waitForTimeout(400)
  stage(`编辑器已输入标记：${marker}`)
}

/**
 * 原生 dialog 的处置策略：`dismiss` = 取消；`accept` = 确定（只有基线的对照用）。
 * 见 main() 里注册的 dialog 监听。
 */
let dialogPolicy = 'dismiss'

/**
 * 点页签的 ✕ 并观察两种可能：原生 confirm（基线的旧实现）/ 自绘对话框（新实现）。
 *
 * ⚠️ **不能** `await click()` 之后再去处理原生弹窗：`confirm()` 阻塞渲染进程，
 * Playwright 的 click 会一直等下去（首轮基线就是这样 30 秒超时卡死的）。所以这里
 * 只"发起"点击，然后轮询 `nativeDialogs` 与自绘背板；原生弹窗由 main() 的监听
 * 立即 dismiss/accept 收掉，click 随后自然返回。
 *
 * @param page - Playwright 页面。
 * @param relativePath - 工作区相对路径。
 * @returns `{ dialogs, backdrop, clickError }`：本次点击期间收到的原生 dialog。
 */
async function clickCloseAndWatch(page, relativePath) {
  const before = nativeDialogs.length
  const clickPromise = page
    .locator(closeSelector(relativePath))
    .first()
    .click({ timeout: 15_000 })
    .then(() => null)
    .catch((error) => error)
  const backdrop = page.locator('.dsh-files-dialog-backdrop[data-files-unsaved-dialog]').first()
  const deadline = Date.now() + (BEFORE ? 6000 : 10_000)
  let backdropVisible = false
  while (Date.now() < deadline) {
    backdropVisible = await backdrop.isVisible().catch(() => false)
    if (backdropVisible) break
    if (nativeDialogs.length > before) break
    await sleep(100)
  }
  const clickError = await Promise.race([clickPromise, sleep(2000).then(() => null)])
  await page.waitForTimeout(150)
  return { dialogs: nativeDialogs.slice(before), backdrop: backdropVisible, clickError }
}

/** 等待自绘对话框可见并返回它。 */
async function waitForDialog(page) {
  const backdrop = page.locator('.dsh-files-dialog-backdrop[data-files-unsaved-dialog]').first()
  await backdrop.waitFor({ state: 'visible', timeout: 10_000 })
  return backdrop
}

/** 等自绘对话框消失。 */
async function waitForDialogGone(page) {
  await page
    .locator('.dsh-files-dialog-backdrop[data-files-unsaved-dialog]')
    .first()
    .waitFor({ state: 'detached', timeout: 10_000 })
    .catch(() => {})
  await page.waitForTimeout(250)
}

/**
 * 读当前主题（深/浅）与几个关键色值，用来给截图命名 + 报告。
 *
 * @param page - Playwright 页面。
 */
async function readTheme(page) {
  return page.evaluate(() => {
    const html = document.documentElement
    const body = document.body
    const style = window.getComputedStyle(body)
    const background = style.backgroundColor
    const match = background.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
    const luminance =
      match === null ? null : (Number(match[1]) * 0.299 + Number(match[2]) * 0.587 + Number(match[3]) * 0.114) / 255
    return {
      htmlTheme: html.getAttribute('data-ds-theme') ?? html.dataset.dsTheme ?? null,
      themeSource: html.getAttribute('data-ds-theme-source') ?? html.dataset.dsThemeSource ?? null,
      bodyClass: body.className,
      background,
      luminance,
      dark: luminance !== null && luminance < 0.5,
    }
  })
}

/** 截图（失败只告警，不打断断言）。 */
async function screenshot(page, name) {
  const path = join(OUT_DIR, name)
  try {
    await page.screenshot({ path, timeout: 15_000 })
    stage(`截图：${path}`)
    return path
  } catch (error) {
    console.warn(`[shot] 截图失败（${name}）：${error.message}`)
    return null
  }
}

/* ------------------------------------------------------------------ *
 * 断言：DOM 契约 / 状态
 * ------------------------------------------------------------------ */

/**
 * 读「脏页签当前状态」：页签在不在、圆点在不在、aria-label。
 *
 * @param page - Playwright 页面。
 * @param relativePath - 工作区相对路径。
 */
async function readTabState(page, relativePath) {
  return page.evaluate(
    ({ selector, dot }) => {
      const tab = document.querySelector(selector)
      const close = tab === null ? null : tab.querySelector('.dsh-files-group-tab-close')
      return {
        tabExists: tab !== null,
        dirtyDot: tab !== null && tab.querySelector('.dsh-files-group-tab-dot') !== null,
        closeAriaLabel: close === null ? null : close.getAttribute('aria-label'),
        closeTitle: close === null ? null : close.getAttribute('title'),
      }
    },
    { selector: tabSelector(relativePath), dot: dotSelector(relativePath) },
  )
}

/**
 * 读自绘对话框的完整 DOM 契约。
 *
 * @param page - Playwright 页面。
 */
async function readDialogState(page) {
  return page.evaluate(() => {
    const text = (element) => (element === null ? '' : (element.textContent ?? '').replace(/\s+/gu, ' ').trim())
    const backdrop = document.querySelector('.dsh-files-dialog-backdrop[data-files-unsaved-dialog]')
    const card = document.querySelector('[role="dialog"].dsh-files-dialog.is-unsaved')
    const actions = [...document.querySelectorAll('[data-files-unsaved-action]')].map((button) => ({
      action: button.getAttribute('data-files-unsaved-action'),
      text: text(button),
      disabled: button.disabled,
    }))
    const active = document.activeElement
    return {
      backdropFound: backdrop !== null,
      backdropDetection: backdrop === null ? null : backdrop.getAttribute('data-files-unsaved-dialog'),
      backdropParentIsBody: backdrop !== null && backdrop.parentElement === document.body,
      cardFound: card !== null,
      ariaModal: card === null ? null : card.getAttribute('aria-modal'),
      heading: card === null ? null : text(card.querySelector('h3')),
      bodyText: card === null ? null : text(card.querySelector('.dsh-files-dialog-body')),
      fileName: card === null ? null : text(card.querySelector('.dsh-files-dialog-file')),
      fileTitle: card === null ? null : card.querySelector('.dsh-files-dialog-file')?.getAttribute('title') ?? null,
      actions,
      activeElement: active === null ? null : {
        tag: active.tagName,
        action: active.getAttribute?.('data-files-unsaved-action') ?? null,
        ariaLabel: active.getAttribute?.('aria-label') ?? null,
        text: text(active),
      },
      nativeDialogFree: true,
    }
  })
}

/**
 * 断言对话框的 DOM 契约（背板 / 卡片 / 标题 / 文件名 / 三个按钮 / 焦点）。
 *
 * @param page - Playwright 页面。
 * @param fileName - 期望出现的文件名。
 * @param tag - 断言标签前缀。
 */
async function assertDialogContract(page, fileName, tag) {
  const state = await readDialogState(page)
  check(state.backdropFound, `${tag}：背板存在（[data-files-unsaved-dialog]）`, state.backdropDetection)
  check(state.backdropParentIsBody, `${tag}：背板 portal 到 document.body`, { parentIsBody: state.backdropParentIsBody })
  check(state.cardFound, `${tag}：卡片 [role="dialog"].dsh-files-dialog.is-unsaved 存在`)
  check(state.ariaModal === 'true', `${tag}：aria-modal="true"`, state.ariaModal)
  check((state.heading ?? '').includes('有未保存的改动'), `${tag}：标题含「有未保存的改动」`, state.heading)
  check((state.fileName ?? '') === fileName, `${tag}：正文出现文件名`, { fileName: state.fileName })
  check((state.bodyText ?? '').includes(fileName), `${tag}：正文文本含文件名`, state.bodyText)
  const actions = new Map(state.actions.map((item) => [item.action, item]))
  check(actions.has('cancel'), `${tag}：有「继续编辑」按钮`, actions.get('cancel'))
  check(actions.has('discard'), `${tag}：有「丢弃并关闭」按钮`, actions.get('discard'))
  check(actions.has('save'), `${tag}：有「保存并关闭」按钮`, actions.get('save') ?? '（未渲染：保存入口没登记）')
  check(
    state.activeElement?.action === (actions.has('save') ? 'save' : 'cancel'),
    `${tag}：焦点默认落在主按钮`,
    state.activeElement,
  )
  return { state, actions }
}

/* ------------------------------------------------------------------ *
 * 清理 / 失败现场
 * ------------------------------------------------------------------ */

/** 运行期资源登记（失败时也要收干净）。 */
const resources = { browser: null, child: null, tmpRoot: null }

/** 页面错误（pageerror + console.error）。 */
const pageErrors = []

/** 页面收到的原生对话框（after 模式里必须为空）。 */
const nativeDialogs = []

/** 退出码（cleanup 之后统一用）。 */
let exitCode = 0

/** 收尾：删夹具、关浏览器、SIGTERM/SIGKILL 进程组、删临时 DSH_HOME。 */
async function cleanup() {
  for (const fixture of [FIXTURE_A_ABS, FIXTURE_B_ABS]) {
    await rm(fixture, { force: true }).catch(() => {})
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

/**
 * 失败现场：打印页面状态摘要 + 截图（可复现细节）。
 *
 * @param page - Playwright 页面。
 * @param reason - 失败原因。
 */
async function dumpFailure(page, reason) {
  console.error(`\n[shot] ✘ ${reason}`)
  const summary = await page
    .evaluate(() => {
      const text = (element) => (element === null ? '' : (element.textContent ?? '').replace(/\s+/gu, ' ').trim())
      return {
        url: location.href,
        title: document.title,
        conversationTabs: document.querySelector('[data-conversation-tabs]') !== null,
        filesPanel: document.querySelector('.dsh-files-panel') !== null,
        treeRows: document.querySelectorAll('.dsh-files-panel .dsh-files-tree-row').length,
        fileTabs: [...document.querySelectorAll('[data-files-tab]')].map((tab) => ({
          title: tab.getAttribute('title'),
          text: text(tab),
          dirty: tab.querySelector('.dsh-files-group-tab-dot') !== null,
        })),
        dialogs: [...document.querySelectorAll('.dsh-files-dialog-backdrop')].length,
        editors: document.querySelectorAll('.cm-content').length,
        bodyText: text(document.body).slice(0, 800),
      }
    })
    .catch((error) => ({ error: error.message }))
  console.error(`  页面地址：${page.url()}`)
  console.error(`  现场摘要：${JSON.stringify(summary, null, 1)}`)
  await screenshot(page, `unsaved-close-dialog-${TAG}-failure-${Date.now()}.png`)
  if (pageErrors.length > 0) {
    console.error('  页面错误：')
    for (const item of pageErrors.slice(-10)) console.error(`    - ${item}`)
  }
  if (nativeDialogs.length > 0) console.error(`  原生对话框：${JSON.stringify(nativeDialogs)}`)
}

/* ------------------------------------------------------------------ *
 * before：改前基线 —— 断言会收到原生 window.confirm
 * ------------------------------------------------------------------ */

/**
 * 改前基线：点脏页签的 ✕，必须收到**原生 confirm**、且没有任何自绘对话框。
 *
 * @param page - Playwright 页面。
 */
async function runBeforeBaseline(page) {
  console.log('\n[shot] ══════ 改前基线：点脏页签 ✕ ══════')
  await openFixtureFromTree(page, FIXTURE_A)
  await typeIntoEditor(page, FIXTURE_A, 'UNSAVED_EDIT_MARK')

  const dirty = await readTabState(page, FIXTURE_A)
  check(dirty.tabExists, '基线：页签已打开', dirty)
  check(dirty.dirtyDot, '基线：页签显示「未保存」圆点', dirty)
  check(dirty.closeAriaLabel === '未保存', '基线：✕ 的 aria-label 变成「未保存」', dirty.closeAriaLabel)
  await screenshot(page, 'unsaved-close-dialog-before-01-dirty.png')

  /* ① 点 ✕ → 期望原生 confirm。
   *    dialogPolicy 默认 dismiss：监听里收到就取消，click 不会卡住。 */
  const first = await clickCloseAndWatch(page, FIXTURE_A)
  check(first.clickError === null, '基线：✕ 的点击最终完成了（原生弹窗没有把页面卡死）', String(first.clickError ?? 'ok'))
  check(first.dialogs.length === 1, '基线：收到**一次**浏览器原生对话框', first.dialogs)
  const confirm = first.dialogs[0]
  check(confirm !== undefined && confirm.type === 'confirm', '基线：原生对话框类型是 confirm', confirm)
  check(
    confirm !== undefined && /未保存的改动/u.test(confirm.message ?? ''),
    '基线：原生 confirm 文案是「这个文件有未保存的改动…」',
    confirm?.message,
  )
  check(!first.backdrop, '基线：**没有**插件自绘对话框（问题复现）', { backdrop: first.backdrop })
  const customCards = await page.locator('[role="dialog"].dsh-files-dialog.is-unsaved').count()
  check(customCards === 0, '基线：DOM 里没有 .dsh-files-dialog.is-unsaved', { count: customCards })

  // 取消 = 继续编辑：页签还在、仍然脏。
  const afterDismiss = await readTabState(page, FIXTURE_A)
  check(afterDismiss.tabExists, '基线：取消后页签仍在', afterDismiss)
  check(afterDismiss.dirtyDot, '基线：取消后仍是未保存状态', afterDismiss)
  await screenshot(page, 'unsaved-close-dialog-before-02-cancelled.png')

  /* ② 再点 ✕ → 确定（accept）：原生 confirm 只有「确定/取消」两条路，
   *    确定 = 直接丢弃并关闭 —— 用户没有「保存并关闭」这个选项。*/
  dialogPolicy = 'accept'
  const second = await clickCloseAndWatch(page, FIXTURE_A)
  dialogPolicy = 'dismiss'
  const confirm2 = second.dialogs[0]
  check(confirm2 !== undefined && confirm2.type === 'confirm', '基线：第二次点 ✕ 仍是原生 confirm', confirm2)
  await page.waitForTimeout(800)
  const afterAccept = await readTabState(page, FIXTURE_A)
  const diskAfterAccept = await readFile(FIXTURE_A_ABS, 'utf8').catch(() => '')
  check(!afterAccept.tabExists, '基线：确定 = 直接丢弃并关闭（没有保存路径）', afterAccept)
  check(diskAfterAccept === OLD_CONTENT, '基线：确定后磁盘仍是旧内容（打字没落盘）', {
    disk: JSON.stringify(diskAfterAccept),
  })
  await screenshot(page, 'unsaved-close-dialog-before-03-accepted.png')

  const failures = checks.filter((item) => !item.ok)
  if (failures.length > 0) {
    console.error('\n[shot] 基线断言失败：')
    for (const item of failures) console.error(`  - ${item.label}  ${JSON.stringify(item.detail)}`)
    return 1
  }
  console.log('\n[shot] ✔ 改前基线已复现：window.confirm 原生弹窗（这就是要换掉的问题）')
  return 0
}

/* ------------------------------------------------------------------ *
 * after：改后验收
 * ------------------------------------------------------------------ */

/**
 * 改后验收：无原生弹窗 + 自绘对话框 DOM 契约 + 四条行为断言。
 *
 * @param page - Playwright 页面。
 */
async function runAfterAcceptance(page) {
  console.log('\n[shot] ══════ 改后验收 ══════')
  await openFixtureFromTree(page, FIXTURE_A)
  await typeIntoEditor(page, FIXTURE_A, 'UNSAVED_EDIT_MARK')
  const dirty = await readTabState(page, FIXTURE_A)
  check(dirty.tabExists && dirty.dirtyDot, '准备：页签已打开且显示未保存圆点', dirty)

  const dialogFailures = []

  /* ── 0. 点 ✕ → 自绘对话框（且没有原生 confirm） ── */
  console.log('\n[shot] ── 0. 点 ✕ → 自绘对话框 + DOM 契约 ──')
  const opened = await clickCloseAndWatch(page, FIXTURE_A)
  check(opened.dialogs.length === 0, '0：点 ✕ **没有**触发浏览器原生对话框', opened.dialogs)
  dialogFailures.push(...opened.dialogs)
  check(opened.backdrop, '0：出现自绘对话框背板', { backdrop: opened.backdrop })
  if (!opened.backdrop) {
    await dumpFailure(page, '点 ✕ 后没有出现 [data-files-unsaved-dialog] 背板')
    return 1
  }
  await assertDialogContract(page, basename(FIXTURE_A), '0')

  // 深浅两套主题截图：先用隔离实例的默认（浅色）拍一张，再切深色（最重要）。
  const themeBefore = await readTheme(page)
  stage(`当前主题：${JSON.stringify(themeBefore)}`)
  await screenshot(page, 'unsaved-close-dialog-after-light.png')
  await page.emulateMedia({ colorScheme: 'dark' }).catch(() => {})
  await page.waitForTimeout(1000)
  const themeAfter = await readTheme(page)
  stage(`切到深色后的主题：${JSON.stringify(themeAfter)}`)
  await page.screenshot({ path: join(OUT_DIR, 'unsaved-close-dialog-after.png'), timeout: 15_000 })
  stage(`截图（深色）：${join(OUT_DIR, 'unsaved-close-dialog-after.png')}`)

  /*
   * 手机窄屏：确认对话框是 `position: fixed` 居中，宽度靠 `min()/vw` 收窄。
   * 采 200 / 320 / 375 三个宽度（200 是最极端的边界），断言卡片完整落在视口内、
   * 页面没有横向溢出。⚠️ 这一项是**观察项**：不计入验收失败，只报告。
   */
  const desktopViewport = page.viewportSize() ?? { width: 1440, height: 900 }
  const narrowResults = []
  for (const width of [200, 320, 375]) {
    await page.setViewportSize({ width, height: 720 })
    await page.waitForTimeout(700)
    const geometry = await page.evaluate(() => {
      const card = document.querySelector('[role="dialog"].dsh-files-dialog.is-unsaved')
      const backdrop = document.querySelector('.dsh-files-dialog-backdrop[data-files-unsaved-dialog]')
      const rect = card === null ? null : card.getBoundingClientRect()
      return {
        innerWidth: window.innerWidth,
        card: rect === null ? null : { left: rect.left, right: rect.right, width: rect.width, height: rect.height },
        withinViewport: rect !== null && rect.left >= -1 && rect.right <= window.innerWidth + 1,
        docScrollWidth: document.documentElement.scrollWidth,
        horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        backdropWidth: backdrop === null ? null : backdrop.getBoundingClientRect().width,
      }
    })
    narrowResults.push({ width, ...geometry })
    stage(`窄屏 ${String(width)}px 对话框几何：${JSON.stringify(geometry)}`)
    if (width === 200) await screenshot(page, 'unsaved-close-dialog-after-narrow.png')
  }
  const narrowRects = narrowResults.map((item) => ({
    width: item.width,
    left: item.card?.left ?? null,
    right: item.card?.right ?? null,
    cardWidth: item.card?.width ?? null,
    cardHeight: item.card?.height ?? null,
    withinViewport: item.withinViewport,
  }))
  check(
    narrowResults.every((item) => item.card !== null),
    '0：窄屏三档（200/320/375）下对话框都在',
    narrowRects,
  )
  /* 用户要求：卡片不许被裁 —— `left >= 0` 且 `right <= innerWidth`，三档都要成立。 */
  check(
    narrowResults.every((item) => item.card !== null && item.card.left >= 0 && item.card.right <= item.width + 0.5),
    '0：窄屏三档（200/320/375）对话框都不被裁（left>=0 且 right<=innerWidth）',
    narrowRects,
  )
  observe(
    narrowResults.every((item) => !item.horizontalOverflow),
    '窄屏：页面没有横向滚动溢出',
    narrowResults.map((item) => ({ width: item.width, docScrollWidth: item.docScrollWidth })),
  )
  await page.setViewportSize(desktopViewport)
  await page.waitForTimeout(500)
  check(
    (await page.locator('[role="dialog"].dsh-files-dialog.is-unsaved').count()) === 1,
    '0：恢复 1440px 视口后对话框仍在',
  )

  // 恢复默认配色，后面的行为断言不受影响。
  await page.emulateMedia({ colorScheme: 'light' }).catch(() => {})
  await page.waitForTimeout(400)

  /* ── 1. Escape → 对话框消失、页签还在、仍未保存 ── */
  console.log('\n[shot] ── 1. Escape = 继续编辑 ──')
  await page.keyboard.press('Escape')
  await waitForDialogGone(page)
  const afterEscape = await readTabState(page, FIXTURE_A)
  check(afterEscape.tabExists, '1：Escape 后页签还在', afterEscape)
  check(afterEscape.dirtyDot, '1：Escape 后仍是未保存（圆点还在）', afterEscape)
  await screenshot(page, 'unsaved-close-dialog-after-01-escape.png')

  /* ── 2. 再点 ✕ → 「继续编辑」 → 同上 ── */
  console.log('\n[shot] ── 2. 点「继续编辑」 ──')
  const second = await clickCloseAndWatch(page, FIXTURE_A)
  check(second.dialogs.length === 0, '2：点 ✕ 仍无原生对话框', second.dialogs)
  dialogFailures.push(...second.dialogs)
  check(second.backdrop, '2：对话框再次出现', { backdrop: second.backdrop })
  if (second.backdrop) await page.locator('[data-files-unsaved-action="cancel"]').first().click()
  await waitForDialogGone(page)
  const afterCancel = await readTabState(page, FIXTURE_A)
  check(afterCancel.tabExists, '2：点「继续编辑」后页签还在', afterCancel)
  check(afterCancel.dirtyDot, '2：点「继续编辑」后仍未保存（圆点还在）', afterCancel)
  await screenshot(page, 'unsaved-close-dialog-after-02-cancel.png')

  /* ── 3. 再点 ✕ → 「丢弃并关闭」 → 页签消失、磁盘仍是旧内容 ── */
  console.log('\n[shot] ── 3. 点「丢弃并关闭」 ──')
  const third = await clickCloseAndWatch(page, FIXTURE_A)
  check(third.dialogs.length === 0, '3：点 ✕ 仍无原生对话框', third.dialogs)
  dialogFailures.push(...third.dialogs)
  check(third.backdrop, '3：对话框再次出现', { backdrop: third.backdrop })
  if (third.backdrop) await page.locator('[data-files-unsaved-action="discard"]').first().click()
  await waitForDialogGone(page)
  const afterDiscard = await readTabState(page, FIXTURE_A)
  const diskAfterDiscard = await readFile(FIXTURE_A_ABS, 'utf8').catch(() => '')
  check(!afterDiscard.tabExists, '3：点「丢弃并关闭」后页签消失', afterDiscard)
  check(diskAfterDiscard === OLD_CONTENT, '3：磁盘仍是旧内容（打字没落盘）', { disk: JSON.stringify(diskAfterDiscard) })
  await screenshot(page, 'unsaved-close-dialog-after-03-discard.png')

  /* ── 4. 重新打开 → 输入 → 「保存并关闭」 → 页签消失、磁盘含新内容 ── */
  console.log('\n[shot] ── 4. 点「保存并关闭」 ──')
  const saveMarker = 'SAVED_MARK_2026'
  await openFixtureFromTree(page, FIXTURE_A)
  await typeIntoEditor(page, FIXTURE_A, saveMarker)
  const beforeSave = await readTabState(page, FIXTURE_A)
  check(beforeSave.dirtyDot, '4：输入后页签变未保存', beforeSave)
  const fourth = await clickCloseAndWatch(page, FIXTURE_A)
  check(fourth.dialogs.length === 0, '4：点 ✕ 仍无原生对话框', fourth.dialogs)
  dialogFailures.push(...fourth.dialogs)
  check(fourth.backdrop, '4：对话框再次出现', { backdrop: fourth.backdrop })
  if (fourth.backdrop) await page.locator('[data-files-unsaved-action="save"]').first().click()
  // 保存是异步写盘：等页签消失（最多 15 秒）。
  await page
    .locator(tabSelector(FIXTURE_A))
    .first()
    .waitFor({ state: 'detached', timeout: 15_000 })
    .catch(() => {})
  await waitForDialogGone(page)
  const afterSave = await readTabState(page, FIXTURE_A)
  const diskAfterSave = await readFile(FIXTURE_A_ABS, 'utf8').catch(() => '')
  check(!afterSave.tabExists, '4：点「保存并关闭」后页签消失', afterSave)
  check(diskAfterSave.includes('SAVED_MARK_2026'), '4：磁盘内容包含刚输入的标记', {
    disk: JSON.stringify(diskAfterSave),
  })
  await screenshot(page, 'unsaved-close-dialog-after-04-save.png')

  /* ── 5. 设计问题观察：切到别的页签再切回来，后台草稿还在吗？ ── */
  console.log('\n[shot] ── 5. 观察：A 页签切走再切回，未保存草稿还在吗 ──')
  const draftMarker = 'DRAFT_SWITCH_MARK'
  await openFixtureFromTree(page, FIXTURE_A)
  await typeIntoEditor(page, FIXTURE_A, draftMarker)
  await openFixtureFromTree(page, FIXTURE_B) // 打开另一个文件（双击固定）
  const tabB = await readTabState(page, FIXTURE_B)
  check(tabB.tabExists, '5：第二个文件页签已打开', tabB)
  // 点回 A 页签。
  await page.locator(tabSelector(FIXTURE_A)).first().click()
  await page.waitForTimeout(800)
  const switched = await page.evaluate(
    ({ marker }) => {
      const editor = document.querySelector('.dsh-files-group-body .cm-content')
      const text = editor === null ? '' : (editor.textContent ?? '')
      const tab = document.querySelector('[data-files-tab][title$="unsaved-dialog-fixture.txt"]')
      return {
        editorText: text,
        draftMarkerPresent: text.includes(marker),
        dirtyDot: tab !== null && tab.querySelector('.dsh-files-group-tab-dot') !== null,
      }
    },
    { marker: draftMarker },
  )
  check(true, '5：（观察项，仅报告）切走再切回后 A 的草稿状态', switched)
  await screenshot(page, 'unsaved-close-dialog-after-05-draft-tab-switch.png')
  if (switched.draftMarkerPresent) {
    console.log('[shot] 观察结论：切走再切回后草稿**还在**（编辑状态被保住了）')
  } else {
    console.log('[shot] 观察结论：切走再切回后草稿**丢了**（表格：后台草稿没有跨页签保存）')
  }

  /* ── 收尾：把还开着的脏页签关掉（丢弃），别留脏状态 ── */
  for (const path of [FIXTURE_A, FIXTURE_B]) {
    const state = await readTabState(page, path)
    if (!state.tabExists) continue
    const closing = await clickCloseAndWatch(page, path)
    if (closing.backdrop) {
      const discard = page.locator('[data-files-unsaved-action="discard"]').first()
      if ((await discard.count()) > 0) await discard.click()
      await waitForDialogGone(page)
    }
    await page.waitForTimeout(300)
  }

  /* ── 汇总 ── */
  console.log('\n[shot] ══════ 汇总 ══════')
  check(dialogFailures.length === 0, '整体：全程没有触发任何浏览器原生对话框', dialogFailures)
  check(nativeDialogs.length === 0, '整体：page.on("dialog") 一次都没收到', nativeDialogs)

  if (observations.length > 0) {
    console.log('\n[shot] ── 观察项（只报告，不计入验收通过/失败） ──')
    for (const item of observations) {
      console.log(`  ${item.ok ? '✔' : '⚠'} ${item.label}  ${JSON.stringify(item.detail)}`)
    }
  }

  const failures = checks.filter((item) => !item.ok)
  if (failures.length > 0) {
    console.error(`\n[shot] ✘ 改后验收失败 ${String(failures.length)} 条：`)
    for (const item of failures) console.error(`  - ${item.label}  ${JSON.stringify(item.detail)}`)
    await dumpFailure(page, '改后验收断言失败')
    return 1
  }
  console.log(`\n[shot] ✔ 改后验收全部通过（${String(checks.length)} 条断言）`)
  console.log(`  深色对话框截图：${join(OUT_DIR, 'unsaved-close-dialog-after.png')}`)
  console.log(`  浅色对话框截图：${join(OUT_DIR, 'unsaved-close-dialog-after-light.png')}`)
  return 0
}

/* ------------------------------------------------------------------ *
 * main
 * ------------------------------------------------------------------ */

/** 主流程；返回退出码。 */
async function main() {
  if (!BEFORE && !AFTER) {
    console.error(`[shot] 未知标签：${TAG}（只支持 before / after）`)
    return 2
  }
  if (!existsSync(CLIENT_BUNDLE)) {
    abortEnvironment(
      `插件构建产物不存在（还没 build）：${CLIENT_BUNDLE}\n` +
        '  先跑：pnpm --filter @zhangzhian/dsh-ide-files build',
    )
  }
  const bundleMtime = new Date(statSync(CLIENT_BUNDLE).mtimeMs)
  stage(`tag=${TAG}（${BEFORE ? '改前基线' : '改后验收'}）`)
  stage(`client 构建产物：${CLIENT_BUNDLE}（mtime ${bundleMtime.toISOString()}）`)
  if (AFTER) {
    const current = await readFile(CLIENT_BUNDLE, 'utf8')
    if (!current.includes('data-files-unsaved-dialog')) {
      abortEnvironment(
        `当前 client bundle 里找不到 data-files-unsaved-dialog —— 改后的代码还没构建进 bundle。\n` +
          '  先跑：pnpm --filter @zhangzhian/dsh-ide-files build',
      )
    }
    stage('当前 bundle 含有自绘对话框实现（data-files-unsaved-dialog）')
  }

  await mkdir(OUT_DIR, { recursive: true })

  /* 1. 夹具：两份临时 txt（`.tmp/` 已 gitignore，不碰任何被跟踪文件）。 */
  await writeFile(FIXTURE_A_ABS, OLD_CONTENT)
  await writeFile(FIXTURE_B_ABS, 'fixture b line\n')
  stage(`夹具已写入：${FIXTURE_A} / ${FIXTURE_B}`)

  /* 2. before：准备改动前的 bundle。 */
  let baselinePkg = null
  if (BEFORE) baselinePkg = await ensureBaselinePackage()

  /* 3. Playwright + 系统 Chrome。 */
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

  /* 4. 隔离 home + 起服务。 */
  const { tmpRoot, home } = await prepareIsolatedHome()
  resources.tmpRoot = tmpRoot
  if (baselinePkg !== null) redirectPluginPackage(home, baselinePkg)
  const server = await startIsolatedServer(home)

  /* 5. 页面。 */
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  page.on('pageerror', (error) => pageErrors.push(`pageerror: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const text = message.text()
    if (text.startsWith('Failed to load resource')) return
    pageErrors.push(`console.error: ${text.slice(0, 400)}`)
  })
  /*
   * 原生 dialog 统一策略：**先注册**，收到就记下来并立刻收掉。
   *
   * 为什么必须立刻收掉：`window.confirm` 会阻塞页面的 JS。Playwright 的 `click()`
   * 要等渲染进程回应，弹窗没人处理时永远等不到 → 30 秒超时。基线首轮就是在这里
   * 卡死的（日志最后一行停在 `performing click action`）。所以本脚本任何时候都不
   * 让原生弹窗挂着：默认 dismiss，只有专门验「确定 = 丢弃」时才切成 accept。
   */
  page.on('dialog', (dialog) => {
    nativeDialogs.push({ tag: TAG, type: dialog.type(), message: dialog.message() })
    if (dialogPolicy === 'accept') {
      void dialog.accept().catch(() => {})
    } else {
      void dialog.dismiss().catch(() => {})
    }
  })

  stage('打开隔离实例页面')
  await page.goto(server.url, { waitUntil: 'domcontentloaded', timeout: 90_000 })
  await waitForAppShell(page)
  stage('应用外壳已挂载')
  await dismissOverlays(page)

  try {
    /* 6. 让会话非空白（否则没有内容区页签条，点文件会走右栏资源导航）。 */
    await ensureNonBlankSession(page)
    stage('会话已就绪（非空白）')

    /* 7. 打开右侧栏「文件」页签。 */
    const opened = await openFilesPanel(page)
    if (!opened.ok) {
      await dumpFailure(page, `打不开右侧栏「文件」页签（尝试过：${opened.how}）`)
      console.error(`  dsh stdout 末尾：\n${server.stdoutRef().slice(-3000)}`)
      if (server.stderrRef().length > 0) console.error(`  dsh stderr 末尾：\n${server.stderrRef().slice(-3000)}`)
      exitCode = 2
      return
    }
    stage(`文件面板已打开（${opened.how}）`)
    await waitForFilesPanelSettled(page)
    stage('右栏滑入动画结束、文件树首屏就绪')

    /* 8. 跑对应模式。 */
    exitCode = BEFORE ? await runBeforeBaseline(page) : await runAfterAcceptance(page)
  } catch (error) {
    if (error instanceof EnvironmentError) throw error
    await dumpFailure(page, `流程异常：${error.message}`)
    console.error(error.stack)
    exitCode = 1
  }
}

/* 顶层执行：任何异常都先 cleanup 再按类型给退出码。 */
try {
  await main()
} catch (error) {
  if (error instanceof EnvironmentError) {
    console.error(`\n[shot] 环境/前置条件不满足：\n${error.message}`)
    exitCode = 2
  } else {
    console.error(`\n[shot] 未预期异常：${error.stack ?? error.message}`)
    exitCode = 1
  }
} finally {
  await cleanup().catch((error) => console.error(`[shot] cleanup 失败：${error.message}`))
}

const failed = checks.filter((item) => !item.ok).length
if (exitCode === 0 && failed > 0) exitCode = 1
process.exit(exitCode)
