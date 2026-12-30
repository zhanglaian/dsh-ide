#!/usr/bin/env node
/**
 * 把选中的工作区包发到 npm —— 「本地 link: 开发」和「npm 直接安装」之间的那一步。
 *
 * 包可以独立版本、独立发布（Changesets 负责升版本 / changelog）：
 * - 默认只发「当前版本还没上 npm」的包（changeset version 刚升过版本的就是这些）；
 * - `--filter a,b` 显式点名几个包（已发布的版本默认报错，防止忘了升版本）；
 * - `--all` 全部工作区包；`--resume` 重试已发过一部分的批次时跳过已发布版本；
 * - 目标包依赖的本地包若当前版本还没发布，会自动纳入目标并排在前面；
 * - 发布成功后打 per-package tag（`包名@版本`）并追加 `docs/releases.json` 台账。
 *
 * 为什么要有这个脚本，而不是手敲 `pnpm -r publish`：
 *
 *   1. **顺序**。依赖是「组件包 → shared → 清单包」，这里按拓扑序逐个发；
 *      手敲单包很容易先发清单包，用户装到的就是"依赖还不存在"的版本。
 *   2. **可重跑**。`pnpm -r publish` 一次发十一个，中途失败（最常见的：2FA 口令过期）
 *      重跑时前面发过的版本会被 npm 以 "cannot publish over the previously published
 *      versions" 拒掉，整批卡死。这里逐个发、**已经发过的版本自动跳过**，修好直接重跑。
 *   3. **workspace: 协议**。这些包互相依赖写的是 `workspace:*`，只有 pnpm 的
 *      pack/publish 会把它改写成真实版本号（`0.1.0`）。`npm publish` 会把
 *      `workspace:*` 原样发出去 —— 装的人直接 EUNSUPPORTEDPROTOCOL。
 *   4. **产物新鲜度**。`lib/` 和 `client/` 都在 .gitignore 里，忘了 build 就会发出
 *      一个"exports 指向空气"的包。每个包的 `prepublishOnly` 会兜底，这里再显式
 *      build 一次。
 *   5. **先打包再发布**。`--dry-run` 会走完 pack 但不推 registry，能先看清
 *      tarball 里到底有什么（这是"装不上"类问题唯一有效的检查点）。
 *
 * 用法：
 *   node scripts/publish.mjs --dry-run        # 打包 + 列内容，不推 registry
 *   node scripts/publish.mjs                  # 真发当前所有未发布版本
 *   node scripts/publish.mjs --filter @zhangzhian/dsh-ide-lang-java,@zhangzhian/dsh-ide-lang-python
 *   node scripts/publish.mjs --filter @zhangzhian/dsh-ide-lang-java --dry-run --allow-dirty
 *   node scripts/publish.mjs --all --resume   # 重试全量发布，跳过已经发过的版本
 *   node scripts/publish.mjs --otp 123456     # 账号开了 2FA 时带一次性口令
 *   node scripts/publish.mjs --tag next       # 发到别的 dist-tag
 *   node scripts/publish.mjs --allow-dirty    # 跳过"工作区必须干净"的检查
 *   node scripts/publish.mjs --skip-tests     # 跳过 pnpm test
 *
 * npm 现在不接受"只有一串普通 token"的发布 —— 会 403 让你去开 2FA 或换 granular
 * token。一劳永逸的做法是在 npmjs.com 建一个勾了 **Bypass 2FA** 的 granular access
 * token（Packages and scopes 选 `@zhangzhian` 的 Read and write），替换 ~/.npmrc 里的
 * `_authToken`。脚本碰到这个 403 会把上面这段话再打一遍。
 *
 * 发完之后装进 dsh：
 *   dsh plugin --profile web add @zhangzhian/dsh-ide
 * 重启 dsh 就生效（`dsh plugin add` 会顺带写 profile 的 dsh.profile.bundles）。
 */
import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { existsSync, mkdirSync, readFileSync, rmSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  mergeReleaseLedger,
  parsePackageList,
  rewriteReadmeHeroForPublish,
  selectPublishPlan,
  tagNameOf,
  tarballNameOf as tarballNameFor,
} from './release-lib.mjs'
import { readWorkspacePackages } from './release-workspace.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)

/** 取一个 `--flag value` 形式的参数。 */
function option(name, fallback) {
  const index = args.indexOf(name)
  if (index < 0) return fallback
  const value = args[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} 后面要跟一个值`)
  return value
}

const dryRun = args.includes('--dry-run')
const allowDirty = args.includes('--allow-dirty')
const skipTests = args.includes('--skip-tests')
const all = args.includes('--all')
const resume = args.includes('--resume')
const filterOption = option('--filter', undefined)
const filter = filterOption === undefined ? undefined : parsePackageList(filterOption)
const tag = option('--tag', 'latest')
/** npm 的一次性口令（2FA 开着时用）：`--otp 123456`。 */
const otp = option('--otp', undefined)
const packDir = join(repoRoot, '.publish')

/** 这台机器是不是 Windows（决定要不要经 cmd.exe）。 */
const IS_WINDOWS = process.platform === 'win32'

/**
 * 把一条命令翻成当前平台**真的能执行**的调用。
 *
 * ⚠️ Windows 上 `execFileSync('pnpm', …)` / `spawn('npm', …)` 一律 `ENOENT`：这两个
 * 工具装出来的是 `pnpm.cmd` / `npm.cmd`，而 CreateProcess 只补 `.exe`；直接起 `.cmd`
 * 又会被 Node（≥18.20.2）以 `EINVAL` 拒掉。唯一稳的写法是经 `cmd.exe /d /s /c`，
 * 并把整条命令串用一对引号包好（外层再套一对），配 `windowsVerbatimArguments` ——
 * 不加的话 Node 会二次加引号，参数里带空格的路径就断。
 *
 * @param command - 可执行文件名（`pnpm` / `npm` / `git` / `tar`）。
 * @param argv - 参数。
 * @returns `execFileSync` / `spawn` 的 `file`、`args` 和 verbatim 标志。
 */
function invocation(command, argv) {
  if (!IS_WINDOWS) {
    return { file: command, args: [...argv], windowsVerbatimArguments: false }
  }
  const quoted = argv.map((arg) => `"${arg.replaceAll('"', '""')}"`).join(' ')
  return {
    file: process.env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/s', '/c', `""${command}"${quoted === '' ? '' : ` ${quoted}`}"`],
    windowsVerbatimArguments: true,
  }
}

/**
 * 跑一个命令，实时把输出透到终端。
 * @param command - 可执行文件。
 * @param argv - 参数。
 * @param options - 额外选项（cwd / env / allowFailure / capture）。
 * @returns 退出码与捕获的输出。
 */
function run(command, argv, options = {}) {
  try {
    const call = invocation(command, argv)
    const output = execFileSync(call.file, call.args, {
      cwd: options.cwd ?? repoRoot,
      encoding: 'utf8',
      stdio: options.capture === true ? 'pipe' : 'inherit',
      env: { ...process.env, ...options.env },
      windowsVerbatimArguments: call.windowsVerbatimArguments,
    })
    return { code: 0, output: output ?? '' }
  } catch (error) {
    if (options.allowFailure === true) {
      return { code: error.status ?? 1, output: `${error.stdout ?? ''}${error.stderr ?? ''}` }
    }
    throw error
  }
}

/**
 * 跑 `npm publish`，把 **stdin/stdout 留给终端**。
 *
 * 这里不能图省事用 `stdio: 'pipe'` 抓输出 —— npm 判断"能不能交互"看的就是这几个流
 * 是不是 TTY。全管道的话，账号要 2FA 时它既问不了口令、也走不了浏览器授权，直接
 * 摆烂（pnpm 那边是 ERR_PNPM_OTP_NON_INTERACTIVE）。
 *
 * 所以 stdin/stdout 继承，只有 stderr 用管道 —— 那是为了抓错误文案，而且**边抓边转发**。
 * @param argv - npm 的参数。
 * @returns 退出码与捕获的 stderr。
 */
function runPublish(argv) {
  return new Promise((resolvePromise) => {
    const call = invocation('npm', argv)
    const child = spawn(call.file, call.args, {
      cwd: repoRoot,
      stdio: ['inherit', 'inherit', 'pipe'],
      windowsVerbatimArguments: call.windowsVerbatimArguments,
    })
    let captured = ''
    child.stderr.on('data', (chunk) => {
      captured += chunk.toString()
      process.stderr.write(chunk)
    })
    child.on('error', (error) => resolvePromise({ code: 1, output: String(error) }))
    child.on('close', (code) => resolvePromise({ code: code ?? 1, output: captured }))
  })
}

/**
 * 问用户要一次性口令（2FA）。
 *
 * 口令会直接作为 `--otp=` 传给 pnpm，这样 pnpm 不会去走它那套网页授权流程。
 * @param prompt - 提示语。
 * @returns 6~8 位数字；非交互终端或输入不像口令时是 undefined。
 */
async function askOtp(prompt) {
  if (process.stdin.isTTY !== true) return undefined
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await rl.question(`publish: ${prompt}：`)
    const code = answer.trim()
    return /^\d{6,8}$/.test(code) ? code : undefined
  } catch {
    // Ctrl+D / Ctrl+C：当成"没给口令"返回，让调用方去打那段人话提示，
    // 而不是甩一个 AbortError: Aborted with Ctrl+D 的堆栈出来。
    return undefined
  } finally {
    rl.close()
  }
}

/**
 * 当前凭据是不是"被 npm 限制掉的 bypass-2FA token"。
 *
 * 判据：`npm profile get` 失败，且 stderr 里有那条 deprecation notice。这个探测**只能
 * 当"是"用，不能反过来当"不是"用** —— 别的原因（网络、别的 403）也可能让它失败，
 * 那时返回 false，流程照走，由真正的 publish 去报错。
 * @returns 是不是被限制的 token。
 */
function isRestrictedToken() {
  const result = run('npm', ['profile', 'get', '--json'], { capture: true, allowFailure: true })
  if (result.code === 0) return false
  return /tokens that bypass 2FA are being restricted|bypass 2fa/i.test(result.output)
}

/**
 * 输出里有没有 npm 那条"bypass-2FA token 正在被限制"的 notice。
 *
 * 这条 notice 是 registry 通过响应头下发的，npm 只在**写操作**（publish / stage）时打印 ——
 * `npm whoami`、`npm profile get` 都可能一切正常，让人误以为凭据没问题。所以判断"这个
 * token 还能不能发布"只能看写操作的实际输出。
 * @param output - 命令的 stderr。
 * @returns 是不是被限制的 token。
 */
function isBypassTokenNotice(output) {
  return /tokens that bypass 2FA are being restricted/i.test(output)
}

/**
 * 这段错误文案是不是"卡在 2FA 上"。
 *
 * 注意那个 `404 Not Found` 也在里面：registry 对**未授权**的 PUT 回的就是 404
 * （npm 故意不区分"没权限"和"不存在"），所以用户经常只看到一个光秃秃的 404。
 * @param output - 命令的 stderr。
 * @returns 是不是 2FA 相关。
 */
function needsOtp(output) {
  return /two-factor authentication|bypass 2fa|OTP_NON_INTERACTIVE|one-time password|auth\/cli|ERR_PNPM_FAILED_TO_PUBLISH/i.test(
    output,
  )
}

/**
 * 账号的 2FA 模式 —— `auth-and-writes` 意味着发布要一次性口令。
 *
 * ⚠️ 这个探测**经常问不出来**：npm 从 2026-07 起限制 bypass-2FA 的 granular token
 * 做账号类操作，`npm profile get` 会直接 403（日志里带一条 "npm tokens that bypass 2FA
 * are being restricted…" 的 notice）。所以拿不到就返回 undefined，**不能当成"没开 2FA"** ——
 * 调用方在发布失败时会自己再问一次口令（见下面的 needsOtp 重试）。
 * @returns 模式字符串；问不出来或账号确实没开 2FA 时是 undefined。
 */
function twoFactorMode() {
  const result = run('npm', ['profile', 'get', '--json'], { capture: true, allowFailure: true })
  if (result.code !== 0) return undefined
  try {
    const { tfa } = JSON.parse(result.output)
    if (tfa === undefined || tfa === null || tfa === false) return undefined
    return typeof tfa === 'object' ? String(tfa.mode) : String(tfa)
  } catch {
    return undefined
  }
}

/**
 * 工作区里的全部包（用于选包、依赖闭包与静态检查）。
 *
 * 历史上这里还过滤过「平台包」：扫描器退役（ADR-0001）之后那些包已经删除，
 * 主包也不再带 optionalDependencies —— 发布面和 workspace 完全一致。
 */
const allPackages = readWorkspacePackages(repoRoot)
const packages = allPackages
const scopes = new Set(packages.map(({ manifest }) => manifest.name.split('/')[0]))

// ── 0. 发布前的静态检查 ──────────────────────────────────────────────────────
if (scopes.size !== 1) throw new Error(`${packages.length} 个包不在同一个 scope 下：${[...scopes].join(', ')}`)
for (const { dir, manifest } of packages) {
  if (manifest.private === true) throw new Error(`${dir} 还是 private: true —— pnpm publish 会跳过它`)
  if (manifest.publishConfig?.access !== 'public') throw new Error(`${dir} 的 publishConfig.access 不是 public`)
}

// `@zhangzhian/dsh-remote` 的源码在独立仓库、单独发布；本仓库的基础包只写普通 npm 版本依赖。
// 正式发布前必须确认这个版本已经在 npm 上，否则发出去的基础包装不上 remote。
const baseManifest = packages.find(({ manifest }) => manifest.name === '@zhangzhian/dsh-ide')?.manifest
const remoteSpec = baseManifest?.dependencies?.['@zhangzhian/dsh-remote']
if (typeof remoteSpec === 'string') {
  if (remoteSpec.startsWith('workspace:')) {
    throw new Error('@zhangzhian/dsh-ide 对 dsh-remote 的依赖还是 workspace: 协议 —— 它是独立仓库的 npm 包，应写普通精确版本')
  }
  const remoteCheck = run('npm', ['view', `@zhangzhian/dsh-remote@${remoteSpec}`, 'version'], {
    capture: true,
    allowFailure: true,
  })
  if (remoteCheck.code === 0) {
    process.stdout.write(`publish: 独立发布的 @zhangzhian/dsh-remote@${remoteSpec} 已在 npm 上\n`)
  } else if (dryRun) {
    process.stdout.write(`publish: ⚠ dry-run：npm 上查不到 @zhangzhian/dsh-remote@${remoteSpec}；正式发布前要先发 dsh-remote\n`)
  } else {
    throw new Error(
      `npm 上查不到 @zhangzhian/dsh-remote@${remoteSpec} —— 先在独立仓库发布 dsh-remote，再发本仓库的 IDE 包`,
    )
  }
}

if (!allowDirty) {
  const status = run('git', ['status', '--porcelain'], { capture: true }).output.trim()
  if (status.length > 0) {
    throw new Error(
      '工作区不干净 —— 发出去的包和 git 里的提交对不上，出问题没法回溯。\n' +
        `先提交，或者加 --allow-dirty 明确跳过：\n${status}`,
    )
  }
}

// ── 0.5 选包计划（只读 npm view；还没有登录 / 构建） ──────────────────────────
const publishedCache = new Map()
const plan = selectPublishPlan(packages, {
  ...(filter === undefined ? {} : { filter }),
  all,
  resume,
  isPublished: alreadyPublished,
})
if (plan.skippedPublished.length > 0) {
  process.stdout.write(
    `publish: ↷ 已在 npm 上、本次跳过（--resume）：${plan.skippedPublished.map((pkg) => `${pkg.manifest.name}@${pkg.manifest.version}`).join(', ')}\n`,
  )
}
if (plan.targets.length === 0) {
  process.stdout.write('publish: 没有要发布的包 —— 当前版本都已经在 npm 上了\n')
  process.exit(0)
}
process.stdout.write(
  `publish: 目标 ${String(plan.targets.length)} 个（依赖在前）：` +
    `${plan.targets.map((pkg) => `${pkg.manifest.name}@${pkg.manifest.version}`).join(' → ')}\n`,
)

// 发布前先确认本次要打的 per-package tag 没被别的提交占用（发布后再发现就晚了）。
const headCommit = run('git', ['rev-parse', 'HEAD'], { capture: true }).output.trim()
for (const pkg of plan.targets) {
  const tagName = tagNameOf(pkg.manifest.name, pkg.manifest.version)
  const existing = tagCommitOf(tagName)
  if (existing !== undefined && existing !== headCommit) {
    throw new Error(
      `tag ${tagName} 已经指向 ${existing}，不是当前 HEAD ${headCommit}；` +
        '请先确认那次发布，或换一个版本号再发',
    )
  }
}

// ── 1. 登录态 ────────────────────────────────────────────────────────────────
const whoami = run('npm', ['whoami'], { capture: true, allowFailure: true })
if (whoami.code !== 0) {
  if (!dryRun) {
    throw new Error(
      '没有 npm 登录态（token 失效 / 被撤销 / 从没登录过）。先跑：\n' +
        '  npm logout && npm login --auth-type=web\n' +
        '浏览器里用 Touch ID / 安全密钥确认一下就成 —— 然后重跑 pnpm release。\n' +
        '（只想先看 tarball 的话用 --dry-run，那个不需要登录态。）',
    )
  }
  process.stdout.write('publish: 没有 npm 登录态（--dry-run 不需要，继续）\n')
} else {
  process.stdout.write(`publish: 以 ${whoami.output.trim()} 的身份发布\n`)
  // `npm whoami` 只看 `/-/whoami`，**一个被限制的 token 也能过**。真正能发布才作数 ——
  // 而 npm 从 2026-07 起限制 bypass-2FA 的 granular token 做写操作，这种 token 在
  // `npm profile get` 上会 403 并带一条 "tokens that bypass 2FA are being restricted"。
  // 这时直接说清楚，别让人对着后面那个语焉不详的 404 猜半天。
  if (!dryRun && isRestrictedToken()) {
    process.stdout.write(
      [
        '',
        'publish: ⚠ 你现在这串 token 是 **bypass-2FA 的 granular token**，npm 已经不让它发布了。',
        '         （账号类操作 2026-07 就禁了，直接发布也在收；表现为 publish 回一个光秃秃的 404。）',
        '',
        '  换成交互式登录，一条命令：',
        '      npm logout && npm login --auth-type=web',
        '  浏览器里用 Touch ID / 安全密钥确认一下就行，之后 `pnpm release` 直接跑。',
        '  详见 https://github.blog/changelog/2026-07-31-restricting-npm-bypass-2fa-granular-access-tokens/',
        '',
      ].join('\n'),
    )
    process.exit(1)
  }
}

// ── 2. 构建 + 测试 ───────────────────────────────────────────────────────────
process.stdout.write('\npublish: pnpm build\n')
run('pnpm', ['build'])
if (!skipTests) {
  process.stdout.write('\npublish: pnpm test\n')
  run('pnpm', ['test'])
}

// ── 3. 先 pack 一遍，把 tarball 摊开看 ───────────────────────────────────────
rmSync(packDir, { recursive: true, force: true })
mkdirSync(packDir, { recursive: true })
const packFilters = plan.targets.flatMap((pkg) => ['--filter', pkg.manifest.name])
const basePackage = packages.find(({ manifest }) => manifest.name === '@zhangzhian/dsh-ide')
if (basePackage === undefined) throw new Error('工作区里缺少 @zhangzhian/dsh-ide —— README 主图无版本可用')
/**
 * 包 README 在仓库里引用本地 docs/images/dsh-ide-main.png（编辑器预览可用）；
 * 打 tarball 前临时改写成版本化 jsDelivr 绝对地址，让 npm 页面也能加载。
 * 只改将要打包的包，pack 结束（含失败）立即还原源文件。
 * @type {{ path: string, original: string }[]}
 */
const readmeBackups = []
try {
  for (const pkg of plan.targets) {
    for (const readme of ['README.md', 'README.en.md']) {
      const path = join(repoRoot, 'packages', pkg.dir, readme)
      const original = readFileSync(path, 'utf8')
      const next = rewriteReadmeHeroForPublish(original, basePackage.manifest.version)
      if (next !== original) {
        readmeBackups.push({ path, original })
        writeFileSync(path, next)
      }
    }
  }
  process.stdout.write(`\npublish: pnpm -r ${packFilters.join(' ')} pack --pack-destination ${packDir}\n`)
  run('pnpm', ['-r', ...packFilters, 'pack', '--pack-destination', packDir])
} finally {
  for (const { path, original } of readmeBackups) writeFileSync(path, original)
}

const tarballs = readdirSync(packDir).filter((name) => name.endsWith('.tgz'))

/** 列出 tarball 里的文件（`tar -tzf`）。 */
function tarballFiles(file) {
  return run('tar', ['-tzf', join(packDir, file)], { capture: true })
    .output.split('\n')
    .map((line) => line.replace(/^package\//, '').trim())
    .filter((line) => line.length > 0 && !line.endsWith('/'))
}

for (const { dir, manifest } of plan.targets) {
  const expected = tarballNameFor(manifest)
  if (!tarballs.includes(expected)) {
    throw new Error(`${dir} 没有对应的 tarball（期望 ${expected}，实际 ${tarballs.join(', ')}）`)
  }
  const files = tarballFiles(expected)
  const relative = (target) => target.replace(/^\.\//, '')
  const missing = []
  for (const [subpath, value] of Object.entries(manifest.exports ?? {})) {
    for (const target of typeof value === 'string' ? [value] : Object.values(value ?? {})) {
      if (typeof target !== 'string') continue
      const wanted = relative(target)
      const hit = files.some((file) => (wanted.includes('*') ? file.startsWith(wanted.slice(0, wanted.indexOf('*'))) : file === wanted))
      if (!hit) missing.push(`exports["${subpath}"] → ${target}`)
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `${manifest.name} 的 tarball 里缺东西 —— 装上去就是"exports 指向空气"：\n  ${missing.join('\n  ')}\n` +
        `tarball 内容：\n  ${files.join('\n  ')}`,
    )
  }
  // npm 会自动带上**包目录里**的 README（不在 files 里也带）。仓库根那份 2000 多行的
  // 开发日志不会被打进来 —— 所以包目录里没有 README 的话，npm 页面上就只有一行 description。
  // 中英两份都要在：npm 显示 `README.md`，`README.en.md` 靠包内的相对链接跳过去 ——
  // 少一份就是死链。
  for (const readme of ['README.md', 'README.en.md']) {
    if (!files.includes(readme)) {
      throw new Error(`${manifest.name} 的 tarball 里没有 ${readme} —— npm 页面会缺一份说明（或是死链）`)
    }
  }
  process.stdout.write(`publish: ✔ ${manifest.name}@${manifest.version} → ${expected}（${String(files.length)} 个文件）\n`)
}

// ── 4. 发布（或到此为止） ────────────────────────────────────────────────────
if (dryRun) {
  process.stdout.write(`\npublish: --dry-run，到此为止。tarball 在 ${packDir}\n`)
  process.stdout.write('publish: 想先本地试装：dsh plugin --profile <测试profile> add file:<tarball 绝对路径>\n')
  process.exit(0)
}

/** 这个包的**这个版本**是不是已经在 registry 上了（本次运行内缓存，避免闭包重复查询）。 */
function alreadyPublished(name, version) {
  const key = `${name}@${version}`
  const cached = publishedCache.get(key)
  if (cached !== undefined) return cached
  const result = run('npm', ['view', `${name}@${version}`, 'version'], { capture: true, allowFailure: true })
  const published = result.code === 0 && result.output.trim().length > 0
  if (!published && !/E404|No match found for version|is not in this registry/u.test(result.output)) {
    // 不是「版本不存在」而是网络 / 权限 / registry 错误：不能把所有包都当成未发布。
    throw new Error(
      `无法确认 ${name}@${version} 是否已发布（npm view 失败）：${result.output.trim().split('\n').slice(0, 4).join(' ')}`,
    )
  }
  publishedCache.set(key, published)
  return published
}

/**
 * 某个 tag 当前指向的 commit；不存在时 undefined。
 * @param tagName - tag 名。
 * @returns commit sha 或 undefined。
 */
function tagCommitOf(tagName) {
  const result = run('git', ['rev-parse', '-q', '--verify', `refs/tags/${tagName}`], {
    capture: true,
    allowFailure: true,
  })
  return result.code === 0 ? result.output.trim() : undefined
}

/**
 * 发布成功后从 npm 读回真正的发布时间与 integrity。
 * 失败（网络抖动 / 权限）只退回当前时间，不让台账写不进去而让已经发出去的包看起来像失败。
 * @param name - 包名。
 * @param version - 版本。
 * @returns `{ publishedAt, integrity? }`。
 */
function registryMetadataOf(name, version) {
  const result = run('npm', ['view', `${name}@${version}`, 'time', 'dist.integrity', '--json'], {
    capture: true,
    allowFailure: true,
  })
  let publishedAt = new Date().toISOString()
  let integrity
  if (result.code === 0) {
    try {
      const parsed = JSON.parse(result.output)
      if (typeof parsed?.time?.[version] === 'string') publishedAt = parsed.time[version]
      if (typeof parsed?.['dist.integrity'] === 'string') integrity = parsed['dist.integrity']
    } catch {
      // 保持当前时间兜底。
    }
  }
  return { publishedAt, ...(integrity === undefined ? {} : { integrity }) }
}

/**
 * 把本次发布的记录合并进 `docs/releases.json`（按 name@version 幂等）。
 * @param entries - 新记录。
 */
function recordReleases(entries) {
  const ledgerPath = join(repoRoot, 'docs', 'releases.json')
  /** @type {Record<string, unknown>[]} */
  let existing = []
  if (existsSync(ledgerPath)) {
    try {
      const parsed = JSON.parse(readFileSync(ledgerPath, 'utf8'))
      if (Array.isArray(parsed)) existing = parsed
      else if (Array.isArray(parsed?.releases)) existing = parsed.releases
    } catch (cause) {
      throw new Error(`docs/releases.json 不是合法 JSON，先修好它再记录发布：${String(cause)}`)
    }
  }
  mkdirSync(dirname(ledgerPath), { recursive: true })
  writeFileSync(ledgerPath, `${JSON.stringify(mergeReleaseLedger(existing, entries), null, 2)}\n`)
  process.stdout.write(`publish: 发布台账已更新 → ${ledgerPath}\n`)
}

/**
 * 发布结束（成功，或中途失败但已有包发出去）后的收尾：打 per-package tag、写台账。
 * 幂等：同 tag 已在当前 HEAD 就跳过；台账按 name@version 合并。
 * @param entries - 已经发出去的 `{ name, version }`。
 */
function finalizePublished(entries) {
  if (entries.length === 0) return
  const commit = run('git', ['rev-parse', 'HEAD'], { capture: true }).output.trim()
  const ledgerEntries = []
  for (const entry of entries) {
    const tagName = tagNameOf(entry.name, entry.version)
    const existing = tagCommitOf(tagName)
    if (existing === undefined) {
      // annotated tag：`git push --follow-tags` 只会推 annotated tag，轻量 tag 会被漏掉。
      run('git', ['tag', '-a', tagName, '-m', `release ${tagName}`, commit])
      process.stdout.write(`publish: tag ${tagName}\n`)
    } else if (existing !== commit) {
      throw new Error(`tag ${tagName} 已经指向 ${existing}，不是当前 HEAD ${commit}`)
    }
    ledgerEntries.push({
      name: entry.name,
      version: entry.version,
      tag: tagName,
      commit,
      ...registryMetadataOf(entry.name, entry.version),
    })
  }
  recordReleases(ledgerEntries)
  process.stdout.write('publish: 发布后请提交 docs/releases.json，并用 git push --follow-tags 推送 tag\n')
}

const todo = plan.targets
/** @type {{ name: string, version: string }[]} */
const published = []
{

  // 2FA 全部交给 **npm 自己**处理：`npm publish` 碰到 2FA 挑战时会
  //   · 账号是验证器 App → 在终端问 "Enter OTP:"（TOTP）
  //   · 账号是安全密钥 / 通行密钥 → 打印 https://www.npmjs.com/auth/cli/<uuid>，
  //     按 ENTER 开浏览器用指纹确认（**没有 6 位数字这回事**）
  // 之前用 pnpm 时它只会走自己那套 web-auth，安全密钥这条路一直走不通。
  //
  // 唯一由脚本提前问的情况：能确认账号是 TOTP（`npm profile get` 读得到 auth-and-writes）。
  // 那时提前问一次、整批发共用，省得 npm 每个包都问一遍。探测不到（现在经常被 403 掉）
  // 就完全不问 —— 安全密钥用户本来就没有口令可给。
  const tfaMode = twoFactorMode()
  let effectiveOtp = otp
  if (tfaMode === 'auth-and-writes' && effectiveOtp === undefined) {
    effectiveOtp = await askOtp('账号开着 2FA（验证器 App），输入 6 位口令；用安全密钥的话直接回车')
  }

  for (const pkg of todo) {
    const argvFor = (code) => {
      const argv = ['publish', join(packDir, tarballNameFor(pkg.manifest)), '--access', 'public', '--tag', tag]
      if (code !== undefined) argv.push(`--otp=${code}`)
      return argv
    }
    process.stdout.write(`publish: ${pkg.manifest.name}@${pkg.manifest.version}\n`)
    // 发**已经打好的 tarball**：workspace:* 早就被 pnpm pack 改写过了，这里不用再过
    // 一遍构建，也保证"dry-run 里核对过的那个包"就是真正发出去的那个。
    let result = await runPublish(argvFor(effectiveOtp))
    // 只有走 TOTP 那条路时才重新问口令（有效期 30 秒上下，整批发可能中途过期）。
    // 没口令（安全密钥）就交给 npm 自己的浏览器流程，别去问用户要不存在的东西。
    if (result.code !== 0 && effectiveOtp !== undefined && needsOtp(result.output)) {
      const fresh = await askOtp('口令过期了，再输一次')
      if (fresh !== undefined) {
        effectiveOtp = fresh
        result = await runPublish(argvFor(effectiveOtp))
      }
    }
    if (result.code !== 0) {
      // 发不上去基本都是"凭据"这一类，而且报错文案全都很误导（一个光秃秃的 404、或者
      // 那句 OTP_NON_INTERACTIVE），所以单独给能照着做的出路。
      const lines = ['', `publish: ✗ ${pkg.manifest.name} 没发上去。`, '']
      if (isBypassTokenNotice(result.output)) {
        // 实测过的最坑的一种：2FA 在浏览器里明明授权成功了（日志里 done-check 拿到 200），
        // 重发还是 404 —— 因为 npm 限制的是**这个 token**，跟 2FA 走没走通无关。
        lines.push(
          '  原因：你 ~/.npmrc 里那串是 **bypass-2FA 的 granular token**，npm 从 2026-07 起',
          '        不许这类 token 发布（账号类操作已禁，直接发布也在收）：',
          '        https://github.blog/changelog/2026-07-31-restricting-npm-bypass-2fa-granular-access-tokens/',
          '',
          '  ⚠️ 这跟 2FA 有没有走通**没关系** —— 浏览器里授权成功了 registry 照样拒。',
          '     而且在网页上再建一个 token 也没用（建的还是同一类）。',
          '',
          '  换成 npm 自己的登录态，一条命令（会开浏览器，Touch ID / 安全密钥确认）：',
          '      npm logout && npm login --auth-type=web',
          '',
        )
      } else {
        lines.push(
          '  两个常见原因，对号入座：',
          '',
          '  ① token 权限不对（手工建的 granular token 最容易）：Packages and scopes 里',
          '     没给 @zhangzhian 的 Read and write。最省事是换成登录态：',
          '       npm logout && npm login --auth-type=web',
          '',
          '  ② 账号要 2FA，这次没走完：',
          '     · 验证器 App → 重跑 `pnpm release`，npm 会问 "Enter OTP:"，填 6 位数字',
          '       （非交互场景：pnpm release --otp 123456）',
          '     · 安全密钥 / 通行密钥 / Touch ID → **没有 6 位数字这回事**。npm 会打印',
          '       https://www.npmjs.com/auth/cli/<uuid>，在终端里**按 ENTER** 开浏览器确认。',
          '',
        )
      }
      lines.push(
        `  已经发出去的：${published.length > 0 ? published.map((entry) => `${entry.name}@${entry.version}`).join(', ') : '（无）'}`,
        '  修好之后**直接重跑同一条命令**即可；已发出去的版本用 --resume 跳过。',
        '',
      )
      if (published.length > 0) {
        try {
          finalizePublished(published)
        } catch (cause) {
          lines.push(`  ⚠ 已经发出去的包没能写完 tag / 台账：${String(cause)}`)
        }
      }
      process.stdout.write(lines.join('\n'))
      process.exit(1)
    }
    published.push({ name: pkg.manifest.name, version: pkg.manifest.version })
  }

  finalizePublished(published)
}

process.stdout.write(
  [
    '',
    `publish: 本次 ${String(published.length)} 个包都在 registry 上了`,
    '',
    '装进 dsh：',
    `  dsh plugin --profile web add ${packages.find((pkg) => pkg.manifest.dsh?.bundle !== undefined)?.manifest.name ?? '@zhangzhian/dsh-ide'}`,
    '重启 dsh 就生效 —— `dsh plugin add` 会把这个包写进 profile 的 dsh.profile.bundles',
    '（`dsh-plugin-manager` 的 reconcile()），不用再去插件页点开关。',
    '',
  ].join('\n'),
)
