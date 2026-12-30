/**
 * 票 13a：dev loop 策略模块（已迁入 lang-java）的单测。
 *
 * 覆盖四块自包含逻辑：reload 决策四分支 + 策略优先级、可注入端口执行序列、
 * classpath 缓存 key/磁盘缓存、普通 Play 编排（先编译再起、失败不 spawn）。
 * 13b 把 classpath/compiler/session 搬完后，这些测试直接跟着实现在插件里跑。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { decideReload } from '../lib/dev/reload-decision.js'
import { performReload } from '../lib/dev/reload-ports.js'
import {
  cachedClasspath,
  classpathCacheFileName,
  classpathCacheKey,
  classpathCacheStats,
  readClasspathCache,
  readFileStamp,
  writeClasspathCache,
} from '../../../builds/dsh-ide-build-maven/lib/build/maven/classpath-cache.js'
import { plainJavaArgsOf, plainJavaLaunchArgs, runPlainLaunch } from '../lib/dev/plain-launch.js'
import { formatArgfile, javaSupportsArgfile, removeJavaArgfile, writeJavaArgfile } from '../lib/dev/argfile.js'
import { toolchainPortOf } from '../lib/dev/jvm-commands.js'

let passed = 0
let failed = 0
/**
 * 跑一条断言。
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

/** 默认决策输入（方法体、无高级策略、有 devtools）。 */
function reloadInput(over = {}) {
  return {
    compileOk: true,
    change: 'method-bodies',
    hasDevtools: true,
    hasJbr: false,
    hasJrebel: false,
    canRestartProcess: true,
    ...over,
  }
}

await check('★ 决策①：方法体变化 → redefine（不重启）', () => {
  const decision = decideReload(reloadInput())
  assert.equal(decision.action, 'redefine')
  assert.equal(decision.strategy, 'jdi')
  assert.match(decision.message, /no restart/u)
})

await check('★ 决策②：结构变化 + devtools → restart-container 且明示「已重启」', () => {
  const decision = decideReload(reloadInput({ change: 'structure' }))
  assert.equal(decision.action, 'restart-container')
  assert.equal(decision.strategy, 'devtools')
  assert.match(decision.message, /已重启/u)
})

await check('★ 决策③：结构变化 + 无 devtools + 有 restart 回调（旧 devStart 会话）→ restart-process', () => {
  const decision = decideReload(reloadInput({ change: 'structure', hasDevtools: false }))
  assert.equal(decision.action, 'restart-process')
  assert.match(decision.message, /已重启/u)
})

await check('★ 决策④（票 04）：结构变化 + 无 devtools + **没有** restart 回调（普通运行的 attach 会话）→ 明确拒绝，进程不重启', () => {
  const decision = decideReload(reloadInput({ change: 'structure', hasDevtools: false, canRestartProcess: false }))
  assert.equal(decision.action, 'not-hot-swappable', '没有重启能力时不能产出 restart-process')
  assert.equal(decision.strategy, 'none')
  // ★ 宿主诊断统一英文（本地化在客户端按稳定 code 做，这里只钉宿主原话）。
  assert.match(decision.message, /not started in debug mode/u)
  assert.match(decision.message, /Rerun this instance/u, '要告诉用户怎么办：重跑这条实例')
  assert.match(decision.message, /still running|not restarted/u, '要明示进程没有被杀')
})

await check('★ 决策⑤（票 04）：资源变化 + 无 devtools + 无 restart 回调 → 同样明确拒绝（不能偷偷整重启）', () => {
  const decision = decideReload(
    reloadInput({ change: 'resources', hasDevtools: false, canRestartProcess: false, reason: 'only resources changed' }),
  )
  assert.equal(decision.action, 'not-hot-swappable')
  assert.match(decision.message, /resource changes/u)
  assert.match(decision.message, /Rerun this instance/u)
  assert.match(decision.message, /still running|not restarted/u)
})

await check('★ 决策⑥（票 04）：attach 会话（无 restart 回调）在**任何**输入下都不产出 restart-process', () => {
  const changes = ['method-bodies', 'resources', 'structure']
  for (const change of changes) {
    for (const hasDevtools of [true, false]) {
      for (const strategy of ['none', 'jdi', 'devtools', 'jbr', 'jrebel']) {
        const decision = decideReload({
          compileOk: true,
          change,
          hasDevtools,
          hasJbr: strategy === 'jbr',
          hasJrebel: strategy === 'jrebel',
          canRestartProcess: false,
        })
        assert.notEqual(
          decision.action,
          'restart-process',
          `无 restart 回调时不许整进程重启（change=${change} devtools=${String(hasDevtools)} strategy=${strategy}）`,
        )
      }
    }
  }
  // 编译失败也一样：拒绝/报错，不重启。
  assert.equal(decideReload(reloadInput({ compileOk: false, canRestartProcess: false })).action, 'compile-error')
})

await check('★ 决策④：编译失败 → compile-error，且不调用任何重启', async () => {
  const decision = decideReload(reloadInput({ compileOk: false, reason: 'cannot find symbol' }))
  assert.equal(decision.action, 'compile-error')
  assert.match(decision.message, /Compile failed/u)
  const calls = []
  const execution = await performReload(decision, {
    redefine: async () => (calls.push('redefine'), { ok: true, count: 0 }),
    restartContainer: async () => void calls.push('restart-container'),
    restartProcess: async () => void calls.push('restart-process'),
  })
  assert.equal(execution.ran, false)
  assert.deepEqual(calls, [])
})

await check('★ 策略优先级：jrebel > jbr > devtools > jdi（互斥）', () => {
  assert.equal(decideReload(reloadInput({ hasJrebel: true, hasJbr: true })).strategy, 'jrebel')
  assert.equal(decideReload(reloadInput({ hasJbr: true })).strategy, 'jbr')
  assert.equal(decideReload(reloadInput({ change: 'structure', hasJbr: true })).strategy, 'jbr')
})

await check('★ 可注入端口：按决策只调用对应动作（fake 断言调用序列）', async () => {
  const calls = []
  const ports = {
    redefine: async () => (calls.push('redefine'), { ok: true, count: 2 }),
    restartContainer: async () => void calls.push('restart-container'),
    restartProcess: async () => void calls.push('restart-process'),
  }
  await performReload(decideReload(reloadInput()), ports)
  await performReload(decideReload(reloadInput({ change: 'structure' })), ports)
  await performReload(decideReload(reloadInput({ change: 'structure', hasDevtools: false })), ports)
  assert.deepEqual(calls, ['redefine', 'restart-container', 'restart-process'])
})

await check('★ 票 04：拒绝动作不调用任何端口（ran=false），进程保持', async () => {
  const calls = []
  const ports = {
    redefine: async () => (calls.push('redefine'), { ok: true, count: 0 }),
    restartContainer: async () => void calls.push('restart-container'),
    restartProcess: async () => void calls.push('restart-process'),
  }
  const decision = decideReload(reloadInput({ change: 'structure', hasDevtools: false, canRestartProcess: false }))
  const execution = await performReload(decision, ports)
  assert.equal(execution.action, 'not-hot-swappable')
  assert.equal(execution.ran, false, '拒绝是终态动作，不执行任何重载')
  assert.deepEqual(calls, [], '拒绝时不许热替换、不许容器重启、更不许整进程重启')
})

await check('★ 票 04 防御：决策是 restart-process 但会话没有 restart 端口 → 不假装重启', async () => {
  const calls = []
  const execution = await performReload(decideReload(reloadInput({ change: 'structure', hasDevtools: false })), {
    redefine: async () => (calls.push('redefine'), { ok: true, count: 0 }),
    restartContainer: async () => void calls.push('restart-container'),
  })
  assert.equal(execution.action, 'restart-process')
  assert.equal(execution.ran, false, '端口缺席时不能声称已重启')
  assert.deepEqual(calls, [])
})

await check('★ 缓存 key：同输入稳定；pom 指纹 / JDK / 模块变化即换 key', () => {
  const base = { root: '/w', module: 'order-service', fingerprint: 'pom-a', toolchainKey: 'mvn|/jdk21' }
  assert.equal(classpathCacheKey(base), classpathCacheKey({ ...base }))
  assert.notEqual(classpathCacheKey(base), classpathCacheKey({ ...base, fingerprint: 'pom-b' }))
  assert.notEqual(classpathCacheKey(base), classpathCacheKey({ ...base, toolchainKey: 'mvn|/jdk17' }))
  assert.notEqual(classpathCacheKey(base), classpathCacheKey({ ...base, module: 'other' }))
  // 版本前缀由 classpath-cache.ts 的 CACHE_VERSION 决定（v2 起带 stamp），
  // 这里只断言"版本前缀 + sha1"的形状，避免每次改 schema 都假红。
  assert.match(classpathCacheFileName(base), /^v\d+-[a-f0-9]+\.json$/)
})

await check('★ 磁盘缓存：写后能读回（带 stamp）；未命中才 compute；损坏文件按未命中', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-lang-java-cp-'))
  try {
    const file = path.join(dir, 'cache.json')
    // v3 起「没有 stamp 的记录」不可校验 → 一律按未命中：解析输入必须留指纹。
    const input = path.join(dir, 'input.jar')
    await writeFile(input, 'x', 'utf8')
    const stamp = await readFileStamp(input)
    assert.ok(stamp !== undefined)
    await writeClasspathCache(file, ['/a.jar', '/b.jar'], [stamp])
    assert.deepEqual(await readClasspathCache(file), ['/a.jar', '/b.jar'])

    // 同一份清单不带 stamp 写回去 → 读不回来（宁可重算，也不复用一个不可校验的 classpath）。
    await writeClasspathCache(file, ['/a.jar', '/b.jar'])
    assert.equal(await readClasspathCache(file), undefined)
    await writeClasspathCache(file, ['/a.jar', '/b.jar'], [stamp])

    classpathCacheStats.hits = 0
    classpathCacheStats.misses = 0
    let computed = 0
    const cached = await cachedClasspath(file, async () => {
      computed += 1
      return ['/ignored.jar']
    })
    assert.deepEqual(cached, ['/a.jar', '/b.jar'], '命中时不调用 compute')
    assert.equal(computed, 0)
    assert.equal(classpathCacheStats.hits, 1)

    await writeFile(file, '{broken', 'utf8')
    const recomputed = await cachedClasspath(file, async () => {
      computed += 1
      return ['/fresh.jar']
    })
    assert.deepEqual(recomputed, ['/fresh.jar'])
    assert.equal(computed, 1)
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).entries, ['/fresh.jar'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** 一条普通 Play 的计划。 */
function plainPlan(over = {}) {
  return {
    javaPath: '/jdk/bin/java',
    mainClass: 'com.shop.A',
    classpathEntries: ['/w/order-service/target/classes', '/repo/dep.jar'],
    ...over,
  }
}

await check('★ 普通 Play argv：java -cp 主类，且关闭 devtools 自动重启', () => {
  const argv = plainJavaLaunchArgs(plainPlan(), { programArgs: ['--x=1'], jvmArgs: ['-Xmx1g'] })
  assert.equal(argv[0], '/jdk/bin/java')
  assert.deepEqual(argv.slice(1, 3), ['-Xmx1g', '-Dspring.devtools.restart.enabled=false'])
  const cp = argv.indexOf('-cp')
  assert.equal(argv[cp + 1], plainPlan().classpathEntries.join(path.delimiter))
  assert.equal(argv[cp + 2], 'com.shop.A')
  assert.deepEqual(argv.slice(cp + 3), ['--x=1'])
})

// ── ★ ADR-0007：普通运行也走 @argfile，classpath 不进命令行 ──

await check('plainJavaArgsOf 与命令行 argv 只差 java 本身（顺序一致）', () => {
  const options = { programArgs: ['--x=1'], jvmArgs: ['-Xmx1g'] }
  assert.deepEqual(plainJavaLaunchArgs(plainPlan(), options).slice(1), plainJavaArgsOf(plainPlan(), options))
})

await check('★ 编码：普通运行的 argv 也带 UTF-8 参数（与热更新共用 jvm-args）', () => {
  const args = plainJavaArgsOf(plainPlan(), {})
  for (const flag of ['-Dfile.encoding=UTF-8', '-Dstdout.encoding=UTF-8', '-Dstderr.encoding=UTF-8']) {
    assert.ok(args.includes(flag), `普通运行的 argv 缺少 ${flag}（Windows 上中文日志会乱码）`)
  }
})

await check('★ 400 条 classpath 写进 argfile 后，命令行只有 java + @file（Windows 上限也不怕）', async () => {
  const entries = Array.from(
    { length: 400 },
    (_, index) =>
      `C:\\Users\\u\\.m2\\repository\\org\\example\\some-artifact-${String(index)}\\1.2.3\\some-artifact-${String(index)}-1.2.3.jar`,
  )
  const plan = plainPlan({ classpathEntries: entries })
  const args = plainJavaArgsOf(plan, { jvmArgs: ['-Xmx1g'], programArgs: ['--x=1'] })
  const argfile = await writeJavaArgfile({ tag: 'plain-test', root: os.tmpdir(), args })
  try {
    const text = await readFile(argfile, 'utf8')
    assert.ok(text.length > 30_000, '这个用例必须真的超过 Windows 命令行上限，否则测不到东西')
    assert.match(text, /-cp\n/u)
    assert.match(text, /some-artifact-399-1\.2\.3\.jar/u)
    // 真正的 argv 只有两个 token
    const argv = ['/jdk/bin/java', `@${argfile}`]
    assert.ok(argv.join(' ').length < 200, '命令行长度与依赖数量无关')
  } finally {
    await removeJavaArgfile(argfile)
    await assert.rejects(readFile(argfile), '清理后 argfile 不应存在')
  }
})

await check('formatArgfile：含空白的参数加引号、一行一个', () => {
  const text = formatArgfile(['-Dx=a b', 'plain'])
  assert.equal(text, '"-Dx=a b"\nplain\n')
})

await check('javaSupportsArgfile：读不到 release 时按支持处理（裸命令名/新 JDK）', async () => {
  assert.equal(await javaSupportsArgfile('java'), true)
  const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-jdk8-home-'))
  try {
    await writeFile(path.join(home, 'release'), 'JAVA_VERSION="1.8.0_392"\n', 'utf8')
    assert.equal(await javaSupportsArgfile(path.join(home, 'bin', 'java')), false)
    await writeFile(path.join(home, 'release'), 'JAVA_VERSION="21.0.13"\n', 'utf8')
    assert.equal(await javaSupportsArgfile(path.join(home, 'bin', 'java')), true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

await check('★ runPlainLaunch：有 materializeArgs 时用它（raw + cleanup 透传，失败即清理）', async () => {
  const calls = []
  let cleaned = 0
  const result = await runPlainLaunch(
    {
      preparePlan: async () => plainPlan(),
      needsCompile: async () => false,
      compile: async () => ({ ok: true }),
      materializeArgs: async () => ({
        argv: ['/jdk/bin/java', '@C:/tmp/args'],
        raw: true,
        cleanup: async () => void (cleaned += 1),
      }),
      start: async (request) => {
        calls.push({ argv: request.argv, raw: request.raw })
        return { ok: true }
      },
      logInfo: () => undefined,
    },
    { root: '/w', configId: 'cfg_1', env: {}, request: { label: 'A', kind: 'maven', module: '', cwd: '' } },
  )
  assert.equal(result.ok, true)
  assert.deepEqual(calls, [{ argv: ['/jdk/bin/java', '@C:/tmp/args'], raw: true }])
  assert.equal(typeof result.cleanup, 'function')
  assert.equal(cleaned, 0, '启动成功不立刻清理（进程退出后由调用方清理）')
  await result.cleanup()
  assert.equal(cleaned, 1)

  let failedCleaned = 0
  const failed = await runPlainLaunch(
    {
      preparePlan: async () => plainPlan(),
      needsCompile: async () => false,
      compile: async () => ({ ok: true }),
      materializeArgs: async () => ({
        argv: ['/jdk/bin/java', '@C:/tmp/args'],
        raw: true,
        cleanup: async () => void (failedCleaned += 1),
      }),
      start: async () => ({ ok: false, reason: 'spawn failed' }),
      logInfo: () => undefined,
    },
    { root: '/w', configId: 'cfg_1', env: {}, request: { label: 'A', kind: 'maven', module: '', cwd: '' } },
  )
  assert.equal(failed.ok, false)
  assert.equal(failedCleaned, 1, '启动失败必须当场清理 argfile')
})

await check('★ 普通 Play 编排：需要编译时先 compile 再 start（一次性）', async () => {
  const calls = []
  const result = await runPlainLaunch(
    {
      preparePlan: async () => plainPlan(),
      needsCompile: async () => true,
      compile: async () => (calls.push('compile'), { ok: true }),
      start: async (request) => (calls.push(`start:${request.argv.join(' ')}`), { ok: true }),
      logInfo: () => undefined,
    },
    { root: '/w', configId: 'cfg_1', env: {}, request: { label: 'A', kind: 'maven', module: 'order-service', cwd: '' } },
  )
  assert.equal(result.ok, true)
  assert.deepEqual(calls.map((entry) => entry.split(':')[0]), ['compile', 'start'])
})

await check('★ 普通 Play 编排：不需要编译时直接 start；编译失败不 spawn', async () => {
  const calls = []
  await runPlainLaunch(
    {
      preparePlan: async () => plainPlan(),
      needsCompile: async () => false,
      compile: async () => (calls.push('compile'), { ok: true }),
      start: async () => (calls.push('start'), { ok: true }),
      logInfo: () => undefined,
    },
    { root: '/w', configId: 'cfg_1', env: {}, request: { label: 'A', kind: 'maven', module: '', cwd: '' } },
  )
  assert.deepEqual(calls, ['start'])

  let started = false
  const failedResult = await runPlainLaunch(
    {
      preparePlan: async () => plainPlan(),
      needsCompile: async () => true,
      compile: async () => ({ ok: false, reason: 'cannot find symbol' }),
      start: async () => ((started = true), { ok: true }),
      logInfo: () => undefined,
    },
    { root: '/w', configId: 'cfg_1', env: {}, request: { label: 'A', kind: 'maven', module: '', cwd: '' } },
  )
  assert.equal(failedResult.ok, false)
  assert.match(failedResult.reason, /could not be compiled/)
  assert.equal(started, false)
})

await check('★ 工具链归属：Maven 端口不投影别的构建工具（gradle.bat 不能落到 mvn 命令行）', async () => {
  const settings = { devMavenCommand: 'mvn' }
  const foreign = toolchainPortOf({ buildTool: 'gradle.bat', buildToolId: 'gradle' }, settings)
  assert.equal(await foreign.resolve('maven'), undefined)
  assert.equal((await foreign.resolve('gradle'))?.path, 'gradle.bat')

  const owned = toolchainPortOf({ buildTool: 'D:/env/maven/bin/mvn.cmd', buildToolId: 'maven' }, settings)
  assert.equal((await owned.resolve('maven'))?.path, 'D:/env/maven/bin/mvn.cmd')

  // 旧宿主（不填 buildToolId）沿用旧行为；全局覆盖仍是解析不出来时的兜底。
  const legacy = toolchainPortOf({ buildTool: '/opt/maven/bin/mvn' }, settings)
  assert.equal((await legacy.resolve('maven'))?.path, '/opt/maven/bin/mvn')
  const fallback = toolchainPortOf({}, settings)
  assert.equal((await fallback.resolve('maven'))?.path, 'mvn')
})

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
