/**
 * **单文件直跑**（`via: 'source'`，ADR-0012）的 argv 组装。
 *
 * 这条路径只在「工作区没有构建体系」时出现：配置里 `argv` 为空，启动时由
 * `resolveArgv` 补齐。这里用真实临时文件测，因为实现的第一件事就是 `stat`
 * 源文件（不存在时要给可读原因，而不是 spawn 一条注定 ENOENT 的命令）。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-lang-java test`
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const { resolveJavaSourceArgv } = await import('../lib/source-launch.js')
const { utf8JvmArgs } = await import('../lib/dev/jvm-args.js')

let passed = 0
let failed = 0
/**
 * 跑一条断言（可异步）。
 * @param name - 断言名。
 * @param fn - 断言体。
 */
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

/** 造一个临时工作区。 */
async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-source-'))
  await writeFile(path.join(root, 'demo.java'), 'public class Demo2 { public static void main(String[] a) {} }\n', 'utf8')
  return root
}

/**
 * 一条单文件配置（形状与 `materializeJavaAnchor` 产出一致）。
 * @param over - 覆盖项。
 */
function config(over = {}) {
  return {
    id: 'cfg_src',
    name: 'Demo2',
    kind: 'java-application',
    origin: 'gutter',
    anchor: { file: 'demo.java', mainClass: 'Demo2', line: 2 },
    cwd: '',
    run: { via: 'source', argv: [], display: 'java demo.java' },
    programArgs: [],
    vmArgs: [],
    env: {},
    port: { mode: 'auto' },
    maxInstances: 1,
    createdAt: '',
    updatedAt: '',
    ...over,
  }
}

const root = await workspace()
process.stdout.write('\n── 单文件直跑（via source） ──\n')

await check('★ argv = java + 编码参数 + 源文件绝对路径（工具链缺省退回 PATH 上的 java）', async () => {
  const resolved = await resolveJavaSourceArgv({ root, config: config(), toolchain: {}, platform: 'win32' })
  assert.equal(resolved.ok, true, resolved.reason)
  assert.deepEqual(resolved.argv, ['java', ...utf8JvmArgs(), path.join(root, 'demo.java')])
  assert.equal(resolved.display, 'java demo.java', 'display 用相对路径（人能读），执行用绝对路径')
})

await check('★ 工具链给的 java 路径优先；程序参数在源文件之后、VM 参数在之前', async () => {
  const resolved = await resolveJavaSourceArgv({
    root,
    config: config({ vmArgs: ['-Xmx256m'], programArgs: ['--x=1'] }),
    toolchain: { runtime: 'D:/env/jdk-21/bin/java.exe' },
    platform: 'win32',
  })
  assert.equal(resolved.ok, true, resolved.reason)
  assert.equal(resolved.argv[0], 'D:/env/jdk-21/bin/java.exe')
  const file = resolved.argv.indexOf(path.join(root, 'demo.java'))
  assert.ok(file > 0, '源文件必须在 argv 里')
  assert.ok(resolved.argv.indexOf('-Xmx256m') < file, 'VM 参数在源文件之前')
  assert.equal(resolved.argv.at(-1), '--x=1', '程序参数在源文件之后')
})

await check('★ 调试启动（mode debug + debugPort）→ JDWP suspend=y 拼在源文件之前', async () => {
  const resolved = await resolveJavaSourceArgv({
    root,
    config: config({ vmArgs: ['-Xmx256m'] }),
    toolchain: { runtime: '/jdk/bin/java' },
    platform: 'darwin',
    mode: 'debug',
    debugPort: 5007,
  })
  assert.equal(resolved.ok, true, resolved.reason)
  const file = resolved.argv.indexOf(path.join(root, 'demo.java'))
  const jdwp = resolved.argv.findIndex((part) => part.startsWith('-agentlib:jdwp='))
  assert.ok(jdwp > 0, '调试必须带 JDWP 参数')
  assert.ok(jdwp < file, 'JDWP 是 JVM 参数，必须在源文件之前')
  assert.equal(
    resolved.argv[jdwp],
    '-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:5007',
    '调试形态是 suspend=y（等调试器 attach），端口定死',
  )
  assert.ok(resolved.argv.indexOf('-Xmx256m') < jdwp, '用户 VM 参数仍在 JDWP 之前')
  assert.equal(resolved.display, 'java demo.java', 'display 保持人能读的相对形式')
})

await check('普通运行（mode run / 没有端口）不带 JDWP 参数', async () => {
  const run = await resolveJavaSourceArgv({ root, config: config(), toolchain: {}, platform: 'darwin', mode: 'run', debugPort: 5007 })
  assert.equal(run.ok, true)
  assert.ok(!run.argv.some((part) => part.includes('-agentlib:jdwp=')), '普通运行不预装 JDWP（单文件没有热更新入口）')
  const noPort = await resolveJavaSourceArgv({ root, config: config(), toolchain: {}, platform: 'darwin', mode: 'debug' })
  assert.equal(noPort.ok, true)
  assert.ok(!noPort.argv.some((part) => part.includes('-agentlib:jdwp=')), '没有端口不猜一个')
})

await check('源文件不存在 → 可读原因（不 spawn）', async () => {
  const resolved = await resolveJavaSourceArgv({
    root,
    config: config({ anchor: { file: 'nope.java', mainClass: 'Nope' } }),
    toolchain: {},
    platform: 'win32',
  })
  assert.equal(resolved.ok, false)
  assert.match(resolved.reason, /does not exist/u)
})

await check('配置没有锚点文件 → 可读原因', async () => {
  const resolved = await resolveJavaSourceArgv({ root, config: config({ anchor: undefined }), toolchain: {}, platform: 'win32' })
  assert.equal(resolved.ok, false)
  assert.match(resolved.reason, /no source file/u)
})

await rm(root, { recursive: true, force: true })

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
