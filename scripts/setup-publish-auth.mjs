#!/usr/bin/env node
/**
 * 一次性配好「发布到 npm 用的凭据」。
 *
 * ⚠️⚠️ **npm 已经在收这条路了，先读这段再决定用不用。**
 *
 * npm 从 2026-07 起限制 bypass-2FA 的 granular access token：
 *   https://github.blog/changelog/2026-07-31-restricting-npm-bypass-2fa-granular-access-tokens/
 * 账号类操作（建/删 token、改权限、管组织成员）已经**必须**过交互式 2FA；直接发布也在
 * 收（官方说目标 2027-01 关掉，建议转 trusted publishing / staged publishing）。
 * 实测：这种 token 现在连 `npm profile get` 都 403，publish 也只回一个 404。
 *
 * 所以**日常发布请走交互式 2FA** —— `pnpm release`，输验证器 App 里的 6 位数字。
 * 这个脚本留着是给"token 还能用"的账号/场景兜底，以及用来换掉 ~/.npmrc 里那串已经
 * 失效的 token。
 *
 * 它做三件事：
 *
 *   1. `npm token create --bypass-2fa` 建一个**只覆盖本仓库 scope** 的 token
 *      （npm 会问你的 npm 密码，输一次就行；口令直接透到你的终端）
 *   2. 写进 ~/.npmrc（先备份成 ~/.npmrc.bak-<时间戳>）
 *   3. `npm whoami` 验证新 token 能用
 *
 * 用法：
 *   node scripts/setup-publish-auth.mjs                 # 建 token + 写 .npmrc + 验证
 *   node scripts/setup-publish-auth.mjs --dry-run       # 只建 token，不动 .npmrc
 *   node scripts/setup-publish-auth.mjs --token npm_xx  # 已经建好了，只写进 .npmrc
 *   node scripts/setup-publish-auth.mjs --expires 90    # token 有效期（天，默认 365）
 *
 * 配好之后：`pnpm release`
 */
import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const has = (name) => args.includes(name)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  if (index < 0) return fallback
  const value = args[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} 后面要跟一个值`)
  return value
}

const repoRoot = join(import.meta.dirname, '..')
const dryRun = has('--dry-run')
const skipVerify = has('--skip-verify')
const expires = option('--expires', '365')
const npmrcPath = option('--npmrc', join(homedir(), '.npmrc'))
const givenToken = option('--token', undefined)

/** 从清单包的包名里取 scope（`@zhangzhian/dsh-ide` → `@zhangzhian`）。 */
function scopeOfRepo() {
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'packages/base/dsh-ide/package.json'), 'utf8'))
  const match = /^(@[^/]+)\//.exec(manifest.name)
  if (match === null) throw new Error(`${manifest.name} 没有 scope —— 发布用不到 granular token 的 scope 授权`)
  return match[1]
}

/**
 * 跑 `npm token create` 并把 token 抓回来。
 *
 * stdout 用管道抓（要解析 token），但**实时转发到终端** —— npm 的密码提示
 * （`npm password: `）是往 stdout 写的，不转发的话你会对着一个不动的光标发呆。
 * stdin 保持继承，这样密码是从你的终端输的。
 * @param scope - 授权范围，例如 `@zhangzhian`。
 * @returns 新建的 token。
 */
function createToken(scope) {
  return new Promise((resolveToken, rejectToken) => {
    const child = spawn(
      'npm',
      [
        'token',
        'create',
        '--name',
        'dsh-plugins-release',
        '--expires',
        expires,
        '--scopes',
        scope,
        '--packages-and-scopes-permission',
        'read-write',
        '--bypass-2fa',
      ],
      { cwd: repoRoot, stdio: ['inherit', 'pipe', 'inherit'] },
    )
    let captured = ''
    child.stdout.on('data', (chunk) => {
      captured += chunk.toString()
      process.stdout.write(chunk)
    })
    child.on('error', rejectToken)
    child.on('close', (code) => {
      if (code !== 0) {
        rejectToken(new Error(`npm token create 退出码 ${String(code)} —— 上面有原因`))
        return
      }
      const match = /Created token (\S+)/.exec(captured)
      if (match === null) {
        rejectToken(new Error(`没从 npm 的输出里认出 token。原始输出：\n${captured}`))
        return
      }
      resolveToken(match[1])
    })
  })
}

/**
 * 把 token 写进 .npmrc：换掉已有的 `//registry.npmjs.org/:_authToken=` 那行，
 * 没有就追加。先备份原文件。
 * @param path - .npmrc 路径。
 * @param token - 新的 token。
 * @returns 备份文件路径（没备份就是 undefined）。
 */
function writeNpmrc(path, token) {
  const line = `//registry.npmjs.org/:_authToken=${token}`
  if (!existsSync(path)) {
    writeFileSync(path, `${line}\n`)
    return undefined
  }
  const before = readFileSync(path, 'utf8')
  const backup = `${path}.bak-${String(Date.now())}`
  copyFileSync(path, backup)
  const pattern = /^\/\/registry\.npmjs\.org\/:_authToken=.*$/m
  const after = pattern.test(before) ? before.replace(pattern, line) : `${before.replace(/\n?$/, '\n')}${line}\n`
  writeFileSync(path, after)
  return backup
}

// ── 走 ──────────────────────────────────────────────────────────────────────
const scope = scopeOfRepo()
process.stdout.write(
  [
    'setup-publish-auth: ⚠ 先提醒一句：npm 正在限制 bypass-2FA 的 granular token',
    'setup-publish-auth:   （账号类操作已禁、直发也在收），这条路随时可能不好使。',
    'setup-publish-auth:   日常发布推荐直接用交互式 2FA：pnpm release + 验证器 App 的 6 位数字。',
    'setup-publish-auth:   https://github.blog/changelog/2026-07-31-restricting-npm-bypass-2fa-granular-access-tokens/',
    '',
  ].join('\n'),
)
process.stdout.write(`setup-publish-auth: 仓库 scope = ${scope}，.npmrc = ${npmrcPath}\n`)

let token = givenToken
if (token === undefined) {
  process.stdout.write(`setup-publish-auth: 建 granular token（有效期 ${expires} 天，勾 Bypass 2FA，权限 read-write）\n`)
  process.stdout.write('setup-publish-auth: npm 会问你的密码 —— 输入时不会显示，这是正常的\n\n')
  token = await createToken(scope)
  process.stdout.write(`\nsetup-publish-auth: ✔ 拿到 token（${token.slice(0, 8)}…，长度 ${String(token.length)}）\n`)
}

if (dryRun) {
  process.stdout.write('setup-publish-auth: --dry-run，没动 .npmrc。要写进去就去掉这个参数重跑（配 --token 避免又建一个）\n')
  process.exit(0)
}

const backup = writeNpmrc(npmrcPath, token)
process.stdout.write(`setup-publish-auth: ✔ 写进 ${npmrcPath}${backup === undefined ? '' : `（原文件备份在 ${backup}）`}\n`)

if (!skipVerify) {
  try {
    const who = execFileSync('npm', ['whoami'], { cwd: repoRoot, encoding: 'utf8' }).trim()
    process.stdout.write(`setup-publish-auth: ✔ npm whoami = ${who}\n`)
  } catch (error) {
    process.stderr.write(`setup-publish-auth: ✗ npm whoami 失败 —— token 可能不对\n${String(error.stdout ?? '')}${String(error.stderr ?? '')}`)
    process.exit(1)
  }
}

process.stdout.write(
  [
    '',
    'setup-publish-auth: 好了，接下来：',
    '  pnpm release --dry-run   # 先看一眼 tarball',
    '  pnpm release             # 真发（可重跑：已发布的版本会自动跳过）',
    '',
    '提示：旧 token 还在 npmjs.com 上。确认新 token 能用之后，去 Access Tokens 页面',
    '把旧的那个 revoke 掉（`npm token list` 看不到 granular token，得上网页）。',
    '',
  ].join('\n'),
)
