#!/usr/bin/env node
/**
 * 一个**只读的本地 npm registry** —— 用来在"还没发布"的前提下验证「npm 装得上」。
 *
 * 为什么需要它：`pnpm pack` 打出来的 tarball 直接 `pnpm add file:xxx.tgz` 只能测到
 * 单个包，**测不到依赖解析** —— 清单包 `@zhangzhian/dsh-ide` 的 dependencies 写的是
 * `@zhangzhian/dsh-ide-git@0.1.0`（pnpm 在 pack 时把 `workspace:*` 改写成真实版本），
 * 从 tarball 装时这个版本号只能去 registry 找。所以"tarball 装得上"和
 * "npm 装得上"是两件事，本地 registry 补的就是这一环。
 *
 * 它只实现 pnpm 读包时真正用到的两条路径：
 *   GET /<包名>                  → packument（dist-tags + versions + dist.tarball/integrity）
 *   GET /<包名>/-/<file>.tgz     → tarball 字节
 * 别的一律 404（audit 之类不影响安装）。
 *
 * 用法：
 *   node scripts/publish.mjs --dry-run                     # 先打出 tarball
 *   node scripts/local-registry.mjs --dir .publish --port 4873
 *   dsh plugin --profile <测试profile> add @zhangzhian/dsh-ide --registry http://127.0.0.1:4873/
 *
 * ⚠️ 只监听 127.0.0.1，只读，进程退出即消失。
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve, basename } from 'node:path'

const args = process.argv.slice(2)

/**
 * 取一个 `--flag value` 形式的参数。
 * @param name - 旗标名。
 * @param fallback - 缺省值。
 * @returns 参数值。
 */
function option(name, fallback) {
  const index = args.indexOf(name)
  return index < 0 ? fallback : args[index + 1]
}

const dir = resolve(option('--dir', '.publish'))
const port = Number(option('--port', '4873'))
const host = '127.0.0.1'

/**
 * 从 tarball 里读 package.json —— 服务的就是**包里真有的那份**，
 * 而不是仓库工作区里那份（两者可能不同：pnpm 会把 `workspace:*` 改写成真实版本）。
 * @param file - tarball 绝对路径。
 * @returns 解析后的 manifest。
 */
function manifestOfTarball(file) {
  const text = execFileSync('tar', ['-xzOf', file, 'package/package.json'], { encoding: 'utf8' })
  return JSON.parse(text)
}

/** 包名 → `{ file, manifest, shasum, integrity }`。 */
const packages = new Map()
for (const name of readdirSync(dir).filter((entry) => entry.endsWith('.tgz')).sort()) {
  const file = join(dir, name)
  const manifest = manifestOfTarball(file)
  const bytes = readFileSync(file)
  packages.set(manifest.name, {
    file,
    manifest,
    shasum: createHash('sha1').update(bytes).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  })
}
if (packages.size === 0) throw new Error(`${dir} 里没有 .tgz —— 先跑 node scripts/publish.mjs --dry-run`)

const base = `http://${host}:${String(port)}`

/**
 * 包名在 URL 里的两种写法：`@zhangzhian%2fdsh-devtools` 和 `@zhangzhian/dsh-ide`。
 * @param pathname - 请求路径。
 * @returns 包名，或 undefined（不是包名请求）。
 */
function packageOfPath(pathname) {
  const decoded = decodeURIComponent(pathname.replace(/^\//, ''))
  if (packages.has(decoded)) return decoded
  // 老写法：/@zhangzhian/dsh-ide/-/xxx.tgz 里包名带斜杠。
  for (const name of packages.keys()) {
    if (decoded === name || decoded.startsWith(`${name}/-/`)) return name
  }
  return undefined
}

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', base)
  const name = packageOfPath(url.pathname)

  if (url.pathname === '/-/ping') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{}')
    return
  }
  // `npm whoami` 打的就是这个：回 `{}` 会让它报 ENEEDAUTH，于是 publish.mjs 的登录
  // 前置检查会直接拦下来 —— 想用本地 registry 验一遍发布流程，这里就得回一个用户名。
  if (url.pathname === '/-/whoami') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{"username":"local-registry"}')
    return
  }

  if (name === undefined) {
    process.stdout.write(`local-registry: 404 ${url.pathname}\n`)
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end('{"error":"Not found"}')
    return
  }

  const entry = packages.get(name)
  const tarballName = basename(entry.file)

  if (url.pathname.endsWith(`/-/${tarballName}`)) {
    const bytes = readFileSync(entry.file)
    process.stdout.write(`local-registry: 200 ${name} tarball (${String(bytes.length)} B)\n`)
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length })
    response.end(bytes)
    return
  }

  const version = entry.manifest.version
  const packument = {
    name,
    'dist-tags': { latest: version },
    versions: {
      [version]: {
        ...entry.manifest,
        dist: { tarball: `${base}/${name}/-/${tarballName}`, shasum: entry.shasum, integrity: entry.integrity },
      },
    },
  }
  process.stdout.write(`local-registry: 200 ${name} packument (${version})\n`)
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify(packument))
})

server.listen(port, host, () => {
  process.stdout.write(`local-registry: ${base} 提供 ${String(packages.size)} 个包\n`)
  for (const [name, entry] of packages) process.stdout.write(`  ${name}@${entry.manifest.version}\n`)
  process.stdout.write(`\n装法：dsh plugin --profile <测试profile> add ${[...packages.keys()].find((key) => packages.get(key).manifest.dsh?.bundle !== undefined) ?? ''} --registry ${base}/\n`)
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0))
  })
}
