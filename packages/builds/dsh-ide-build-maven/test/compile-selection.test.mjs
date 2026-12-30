/**
 * 票 01：启动前置编译的「模块校验 + `-pl`/`-f` 决策 + 失败原因」单测。
 *
 * 覆盖两半：
 * - **纯函数**：模块命中判定、选择方式决策、cwd/pom 计算、重试决策、原因组装；
 * - **`compileModule` 的编排**（fake host + 临时工作区）：命中只发一发 `-pl`、
 *   未命中改发 `-f` 且 cwd 是模块目录、`-pl` 失败兜底一发 `-f`、兜底之后
 *   **不再**走在线重试、离线失败保留既有的在线重试。
 *
 * 不 spawn 真 Maven：所有命令都经 fake host 的 `runCommand`。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  commandLine,
  compileArgv,
  compileCwd,
  compileFailureReason,
  compileModule,
  decideCompileRetry,
  isModuleInReactor,
  looksLikeReactorMismatch,
  modulePomPath,
  normalizeModuleDir,
  selectModuleSelection,
} from '../lib/build/maven/compiler.js'
import {
  COMPILE_LOG_PREFIX,
  COMPILE_LOG_TAIL_CHARS,
  COMPILE_LOG_TAIL_LINES,
  compileFailureLog,
  compileLogBlock,
  compileOutputTail,
} from '../lib/build/maven/compile-log.js'
// 票 03：日志块的排版在 shared；这里同时钉住「Maven 适配器产出的就是通用形状」。
const { compileLogBlock: compileLogBlockOfShared } = await import(
  '@zhangzhian/dsh-ide-shared/build-tool'
)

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

// ───────────────────────── ① 模块校验 / 选择方式（纯函数） ─────────────────────────

await check('normalizeModuleDir：正/反斜杠、./ 前缀、尾斜杠都归一', () => {
  assert.equal(normalizeModuleDir('services/user-service'), 'services/user-service')
  assert.equal(normalizeModuleDir('services\\user-service'), 'services/user-service')
  assert.equal(normalizeModuleDir('./services/user-service/'), 'services/user-service')
  assert.equal(normalizeModuleDir(''), '')
  assert.equal(normalizeModuleDir('.'), '')
})

await check('★ 命中 reactor → -pl；未命中 → -f；空列表 → -f', () => {
  const reactor = ['', 'order-service', 'services/user-service']
  assert.equal(isModuleInReactor('order-service', reactor), true)
  assert.equal(selectModuleSelection('order-service', reactor), 'pl')
  assert.equal(isModuleInReactor('services/user-service', reactor), true)
  assert.equal(selectModuleSelection('services/user-service', reactor), 'pl')
  // 根聚合模块：reactor 列表第一个永远是 ''，维持今天的 `-pl .`
  assert.equal(selectModuleSelection('', reactor), 'pl')
  // 过期配置：目录已不在 <modules> 里
  assert.equal(isModuleInReactor('legacy-module', reactor), false)
  assert.equal(selectModuleSelection('legacy-module', reactor), 'f')
  // reactor 解析不出任何模块
  assert.equal(selectModuleSelection('order-service', []), 'f')
  // 空串模块 + 空列表：没有依据，也走 -f（根 pom 自己）
  assert.equal(selectModuleSelection('', []), 'f')
})

await check('compileCwd：命中留在工作区根，未命中换成模块目录', () => {
  const root = path.resolve(os.tmpdir(), 'dsh-ws')
  assert.equal(compileCwd(root, 'order-service', 'pl'), root)
  assert.equal(compileCwd(root, 'order-service', 'f'), path.join(root, 'order-service'))
  assert.equal(compileCwd(root, '', 'f'), root)
})

await check('modulePomPath：模块自己的 pom 绝对路径', () => {
  const root = path.resolve(os.tmpdir(), 'dsh-ws')
  assert.equal(modulePomPath(root, 'order-service'), path.join(root, 'order-service', 'pom.xml'))
  assert.equal(modulePomPath(root, ''), path.join(root, 'pom.xml'))
})

// ───────────────────────── ② 编译 argv ─────────────────────────

/** 一份最小 dev 配置（compileArgv / compileModule 只读这几个字段）。 */
function settings(overrides = {}) {
  return {
    devEnabled: true,
    devMavenCommand: 'mvn',
    devJavaPath: '',
    devJrebelJar: '',
    devUseJbr: false,
    devAllowOnline: false,
    devCompileTimeoutMs: 20_000,
    devDebounceMs: 0,
    devExtraClasspath: [],
    devJdwpPort: 5005,
    devJvmArgs: [],
    ...overrides,
  }
}

const TOOLCHAIN = {
  runtime: '/jdks/21/bin/java',
  compiler: '/jdks/21/bin/javac',
  buildTool: '/opt/maven/bin/mvn',
  env: { JAVA_HOME: '/jdks/21', PATH: '/jdks/21/bin:/opt/maven/bin:/usr/bin' },
}

const TODAY_PL_ARGV = [
  '/opt/maven/bin/mvn',
  '-q',
  '-o',
  '-pl',
  'order-service',
  '-DskipTests',
  '-Dmaven.compiler.debug=true',
  '-Dmaven.compiler.debuglevel=lines,vars,source',
  'compile',
]

await check('★ 命中：argv 与今天的 `-pl` 命令一字不差', () => {
  assert.deepEqual(
    compileArgv(settings(), 'order-service', { offline: true, selection: 'pl' }, TOOLCHAIN),
    TODAY_PL_ARGV,
  )
  // 不传 selection 的旧调用点也必须保持今天的行为（热更新重编译走这条路）
  assert.deepEqual(
    compileArgv(settings(), 'order-service', { offline: true }, TOOLCHAIN),
    TODAY_PL_ARGV,
  )
})

await check('★ 未命中：只把 `-pl <目录>` 换成 `-f <模块>/pom.xml`，其余不变', () => {
  const root = path.resolve(os.tmpdir(), 'dsh-ws')
  const pom = modulePomPath(root, 'order-service')
  assert.deepEqual(
    compileArgv(
      settings(),
      'order-service',
      { offline: true, selection: 'f', modulePom: pom },
      TOOLCHAIN,
    ),
    [
      '/opt/maven/bin/mvn',
      '-q',
      '-o',
      '-f',
      pom,
      '-DskipTests',
      '-Dmaven.compiler.debug=true',
      '-Dmaven.compiler.debuglevel=lines,vars,source',
      'compile',
    ],
  )
})

await check('`-am` 在两种选择方式下都排在选择器之后', () => {
  const argv = compileArgv(settings(), 'order-service', { offline: false, includeDependencies: true, selection: 'pl' }, TOOLCHAIN)
  assert.deepEqual(argv.slice(2, 6), ['-pl', 'order-service', '-am', '-DskipTests'])
})

// ───────────────────────── ③ 重试决策（纯函数） ─────────────────────────

/** decideCompileRetry 的默认输入：`-pl` 失败、没有 class 产物、不允许联网、允许兜底。 */
function retryInput(over = {}) {
  return {
    mode: 'pl',
    code: 1,
    output: '',
    allowOnline: false,
    producedClasses: false,
    allowFallback: true,
    ...over,
  }
}

const REACTOR_TEXT = `[ERROR] Could not find the selected project in the reactor: order-service @ `
const OFFLINE_TEXT = '[ERROR] Cannot access central in offline mode and the artifact has not been downloaded'

await check('成功/退出码 0 → 不重试', () => {
  assert.equal(decideCompileRetry(retryInput({ code: 0 })), 'none')
})

await check('★ reactor 不匹配 → 兜底一发 `-f`', () => {
  assert.equal(looksLikeReactorMismatch(REACTOR_TEXT), true)
  assert.equal(decideCompileRetry(retryInput({ output: REACTOR_TEXT })), 'fallback')
})

await check('★ 退出码非零且没产出 class → 兜底一发 `-f`', () => {
  assert.equal(decideCompileRetry(retryInput({ output: '[ERROR] cannot find symbol' })), 'fallback')
})

await check('退出码非零但已经产出 class（真编译错误）→ 不兜底', () => {
  assert.equal(
    decideCompileRetry(retryInput({ output: '[ERROR] cannot find symbol', producedClasses: true })),
    'none',
  )
})

await check('`-f` 那一发失败 → 不再兜底（不会回到 -pl，也没有第三发）', () => {
  assert.equal(decideCompileRetry(retryInput({ mode: 'f', output: 'boom' })), 'none')
  assert.equal(decideCompileRetry(retryInput({ mode: 'f', output: REACTOR_TEXT })), 'none')
})

await check('离线失败保留既有的在线重试（与 reactor 不匹配显式分开）', () => {
  assert.equal(decideCompileRetry(retryInput({ output: OFFLINE_TEXT, allowOnline: true })), 'online')
  // 不允许联网时退回模块选择策略
  assert.equal(decideCompileRetry(retryInput({ output: OFFLINE_TEXT, allowOnline: false })), 'fallback')
  // 离线失败优先于 reactor 兜底：即使没产出 class 也只走在线重试
  assert.equal(
    decideCompileRetry(retryInput({ output: `${OFFLINE_TEXT}\n${REACTOR_TEXT}`, allowOnline: true })),
    'online',
  )
})

await check('★ 没校验过 reactor（allowFallback=false，热更新重编译）→ 不兜底', () => {
  assert.equal(decideCompileRetry(retryInput({ allowFallback: false })), 'none')
  assert.equal(decideCompileRetry(retryInput({ allowFallback: false, output: REACTOR_TEXT })), 'none')
})

// ───────────────────────── ④ 失败原因组装（纯函数） ─────────────────────────

await check('★ 失败原因带命令行、cwd、选择方式；单行', () => {
  const reason = compileFailureReason({
    argv: TODAY_PL_ARGV,
    cwd: 'D:\\work\\ruoyi',
    selection: 'pl',
    output: '[ERROR] line1\n[ERROR] line2 Cannot find symbol',
  })
  assert.match(reason, /Compile failed/u)
  assert.match(reason, /selection=-pl/u)
  assert.ok(reason.includes('cwd=D:\\work\\ruoyi'), '原因里必须有 cwd')
  assert.ok(reason.includes('mvn -q -o -pl order-service'), '原因里必须有实际命令行')
  assert.ok(reason.includes('Cannot find symbol'), '原因里要带最后一段输出')
  assert.equal(reason.includes('\n'), false, '失败原因保持单行（换行压成空格）')
})

await check('兜底后的失败原因标明「从 -pl 降级到 -f」', () => {
  const reason = compileFailureReason({
    argv: ['mvn', '-q', '-f', 'D:/work/app/pom.xml', 'compile'],
    cwd: 'D:/work/app',
    selection: 'f',
    fellBack: true,
    output: '',
  })
  assert.match(reason, /after falling back from -pl/u)
  assert.match(reason, /selection=-f/u)
  assert.match(reason, /cwd=D:\/work\/app/u)
  assert.match(reason, /-f D:\/work\/app\/pom\.xml/u)
})

await check('commandLine：含空白的参数加引号', () => {
  assert.equal(commandLine(['mvn', '-Dx=a b', 'compile']), 'mvn "-Dx=a b" compile')
})

// ───────────────────────── ⑥ 初始日志块（票 04，纯函数） ─────────────────────────
//
// 这块文本会**随记录落盘**，所以格式与界都是行为约束：第一行是可识别前缀 +
// 宿主实际发出的命令行，随后是输出尾部（有界），没有输出时也不能出现空行。

await check('★ compileLogBlock：首行是实际命令行，续行是 selection/cwd，之后是输出尾部', () => {
  const block = compileLogBlock({
    argv: TODAY_PL_ARGV,
    cwd: 'D:\\work\\ruoyi',
    selection: 'pl',
    output: '[INFO] Scanning for projects...\n[INFO] BUILD SUCCESS',
  })
  const lines = block.split('\n')
  assert.equal(lines[0], `${COMPILE_LOG_PREFIX}${commandLine(TODAY_PL_ARGV)}`)
  assert.match(lines[0], /^Before launch: \/opt\/maven\/bin\/mvn -q -o -pl order-service/u)
  assert.equal(lines[1], '  (selection=-pl, cwd=D:\\work\\ruoyi)', '续行给复现编译的另两样东西')
  assert.ok(block.includes('[INFO] BUILD SUCCESS'), '输出尾部要进块')
  assert.ok(block.endsWith('\n'), '块以换行结尾：应用自己的日志从下一行开始')
})

await check('★ compileLogBlock：没有输出时只有两行（无空行、无空标题）', () => {
  const block = compileLogBlock({ argv: TODAY_PL_ARGV, cwd: '/w', selection: 'pl' })
  assert.equal(block.split('\n').filter((line) => line !== '').length, 2)
  assert.equal(block.includes('\n\n'), false, '块里不能有空行')
})

await check('★ compileLogBlock：输出截尾 —— 最多 40 行 / 4096 字符（记录要落盘）', () => {
  const many = Array.from({ length: 200 }, (_, index) => `[INFO] line ${String(index + 1)}`).join('\n')
  const block = compileLogBlock({ argv: TODAY_PL_ARGV, cwd: '/w', selection: 'pl', output: many })
  const body = block
    .split('\n')
    .slice(2)
    .filter((line) => line !== '')
  assert.equal(body.length, COMPILE_LOG_TAIL_LINES, '行数界：只留最后 40 行')
  assert.equal(body[0], '[INFO] line 161', '留的是尾部（错误在最后）')
  assert.equal(body[body.length - 1], '[INFO] line 200')
  // 字符界：单行超长时按字符截尾，仍保住最后那段（错误一般就在那里）。
  const cut = compileOutputTail(`x${'y'.repeat(COMPILE_LOG_TAIL_CHARS + 500)}ERROR-AT-END`)
  assert.equal(cut.length, COMPILE_LOG_TAIL_CHARS)
  assert.ok(cut.endsWith('ERROR-AT-END'))
})

await check('compileOutputTail：CRLF 归一、去首尾空白', () => {
  assert.equal(compileOutputTail('\r\n[INFO] a\r\n[INFO] b\r\n\r\n'), '[INFO] a\n[INFO] b')
})

await check('★ compileFailureLog：就是传进去的那份失败原因（同源，不另拼尾巴）', () => {
  const reason = compileFailureReason({ argv: TODAY_PL_ARGV, cwd: '/w', selection: 'pl', output: 'boom' })
  const log = compileFailureLog(reason)
  assert.equal(log, `${reason}\n`, '失败块 = 失败原因 + 换行（逐字一致）')
  assert.equal(log.trim(), reason)
  assert.equal(reason.includes('\n'), false, '失败原因仍是单行')
})

// ───────────────────────── ⑤ compileModule 的编排（fake host） ─────────────────────────

/** 记录 spawn 的假 host。 */
function fakeHost(onRun) {
  const spawns = []
  const logs = []
  const host = {
    settings: () => settings(),
    toolchain: async () => TOOLCHAIN,
    runCommand: async (argv, options) => {
      const entry = { argv: [...argv], options: { ...options } }
      spawns.push(entry)
      const outcome = (await onRun?.(entry, spawns.length)) ?? {}
      return { code: outcome.code ?? 0, out: outcome.out ?? '', err: outcome.err ?? '', timedOut: outcome.timedOut ?? false }
    },
    // compileModule 只用到 runCommand 与 log
    log: (level, message) => void logs.push({ level, message }),
    startRun: async () => ({ ok: false }),
    watch: async () => ({ watchedPaths: [], close: () => undefined }),
    canListen: async () => true,
    findFreePort: async (port) => port,
  }
  return { host, spawns, logs }
}

const workspace = await mkdtemp(path.join(os.tmpdir(), 'dsh-compile-selection-'))
const moduleDir = path.join(workspace, 'order-service')
await mkdir(moduleDir, { recursive: true })
const modulePom = path.join(moduleDir, 'pom.xml')

try {
  await check('★ 命中 reactor：只 spawn 一发 `-pl`，cwd 是工作区根，日志留 argv/cwd/选择方式', async () => {
    const fake = fakeHost(async () => ({ code: 0 }))
    const result = await compileModule(fake.host, settings(), workspace, 'order-service', TOOLCHAIN, [
      '',
      'order-service',
    ])
    assert.equal(result.ok, true)
    assert.equal(fake.spawns.length, 1, `命中只应 spawn 一次，实际 ${String(fake.spawns.length)}`)
    const spawn = fake.spawns[0]
    assert.deepEqual(spawn.argv, TODAY_PL_ARGV)
    assert.equal(spawn.options.cwd, workspace, '`-pl` 的 cwd 必须是工作区根')
    assert.equal(fake.logs.length, 1, '每一发都要留一条 dev 日志')
    assert.match(fake.logs[0].message, /selection=-pl/u)
    assert.match(fake.logs[0].message, /cwd=/u)
    assert.match(fake.logs[0].message, /argv=.*-pl /u)
  })

  await check('★ 未命中 reactor：直接 `-f <模块>/pom.xml`，cwd 是模块目录', async () => {
    const fake = fakeHost(async () => ({ code: 0 }))
    const result = await compileModule(fake.host, settings(), workspace, 'order-service', TOOLCHAIN, [''])
    assert.equal(result.ok, true)
    assert.equal(fake.spawns.length, 1)
    const spawn = fake.spawns[0]
    assert.ok(spawn.argv.includes('-f'), `argv 应改用 -f：${spawn.argv.join(' ')}`)
    assert.equal(spawn.argv.includes('-pl'), false, '未命中时不能同时发 -pl')
    assert.equal(spawn.argv[spawn.argv.indexOf('-f') + 1], modulePom)
    assert.equal(spawn.options.cwd, moduleDir, '`-f` 的 cwd 必须是模块目录')
    assert.match(fake.logs[0].message, /selection=-f/u)
  })

  await check('★ reactor 列表为空：直接 `-f`', async () => {
    const fake = fakeHost(async () => ({ code: 0 }))
    await compileModule(fake.host, settings(), workspace, 'order-service', TOOLCHAIN, [])
    assert.equal(fake.spawns.length, 1)
    assert.equal(fake.spawns[0].argv.includes('-f'), true)
    assert.equal(fake.spawns[0].options.cwd, moduleDir)
  })

  await check('★ `-pl` 报 reactor 不匹配 → 兜底一发 `-f`，原因带三件套', async () => {
    // 配置说模块在 reactor 里（命中 → 第一发 -pl），但 Maven 说不在 ——
    // 这正是过期配置 / 模块刚被移出 reactor 的形态。
    const fake = fakeHost(async (entry, count) => {
      if (count === 1) return { code: 1, err: REACTOR_TEXT }
      return { code: 1, err: '[ERROR] cannot find symbol' }
    })
    const result = await compileModule(fake.host, settings(), workspace, 'order-service', TOOLCHAIN, [
      '',
      'order-service',
    ])
    assert.equal(result.ok, false)
    assert.equal(fake.spawns.length, 2, `兜底只此一发，实际 ${String(fake.spawns.length)} 发`)
    assert.deepEqual(fake.spawns[0].argv, TODAY_PL_ARGV, '第一发仍是今天的 -pl')
    assert.equal(fake.spawns[0].options.cwd, workspace)
    assert.equal(fake.spawns[1].argv.includes('-f'), true, '第二发改用 -f')
    assert.equal(fake.spawns[1].argv.includes('-pl'), false)
    assert.equal(fake.spawns[1].options.cwd, moduleDir, '兜底那发的 cwd 是模块目录')
    assert.ok(result.reason.includes('after falling back from -pl'), result.reason)
    assert.ok(result.reason.includes('selection=-f'), result.reason)
    assert.ok(result.reason.includes(`cwd=${moduleDir}`), result.reason)
    assert.ok(result.reason.includes(`-f ${modulePom}`), `原因里要有实际命令行：${result.reason}`)
  })

  await check('★ 兜底那一发失败 → 不再走在线重试（最多两发，离线判据不混用）', async () => {
    const fake = fakeHost(async (entry, count) => {
      if (count === 1) return { code: 1, err: REACTOR_TEXT }
      return { code: 1, err: OFFLINE_TEXT }
    })
    const result = await compileModule(
      fake.host,
      settings({ devAllowOnline: true }),
      workspace,
      'order-service',
      TOOLCHAIN,
      ['', 'order-service'],
    )
    assert.equal(result.ok, false)
    assert.equal(fake.spawns.length, 2, `兜底之后不能再联网重试，实际 ${String(fake.spawns.length)} 发`)
    assert.equal(fake.spawns[1].argv.includes('-o'), true, '兜底那发仍是离线（没有额外联网重试）')
    assert.equal(fake.spawns[1].argv.includes('-f'), true)
  })

  await check('★ 命中 reactor + 离线失败 + allowOnline → 保留既有的在线重试（仍是 -pl）', async () => {
    const fake = fakeHost(async (entry, count) => {
      if (count === 1) return { code: 1, err: OFFLINE_TEXT }
      return { code: 0 }
    })
    const result = await compileModule(
      fake.host,
      settings({ devAllowOnline: true }),
      workspace,
      'order-service',
      TOOLCHAIN,
      ['', 'order-service'],
    )
    assert.equal(result.ok, true)
    assert.equal(fake.spawns.length, 2, `离线 → 联网共两发，实际 ${String(fake.spawns.length)}`)
    assert.equal(fake.spawns[0].argv.includes('-o'), true)
    assert.equal(fake.spawns[1].argv.includes('-o'), false, '在线重试要去掉 -o')
    assert.equal(fake.spawns[1].argv.includes('-pl'), true, '在线重试不换模块选择方式')
  })

  await check('★ 拿不到 reactor 清单（undefined）→ 维持今天的 `-pl`，不做无依据降级', async () => {
    const fake = fakeHost(async () => ({ code: 0 }))
    await compileModule(fake.host, settings(), workspace, 'order-service', TOOLCHAIN)
    assert.equal(fake.spawns.length, 1)
    assert.deepEqual(fake.spawns[0].argv, TODAY_PL_ARGV)
    assert.equal(fake.spawns[0].options.cwd, workspace)
  })

  await check('★ 已有 class 产物 + 普通编译错误 → 不兜底（避免为真错误多跑一次 Maven）', async () => {
    const classes = path.join(moduleDir, 'target', 'classes', 'com', 'shop')
    await mkdir(classes, { recursive: true })
    await writeFile(path.join(classes, 'A.class'), 'x')
    const fake = fakeHost(async () => ({ code: 1, err: '[ERROR] cannot find symbol' }))
    const result = await compileModule(fake.host, settings(), workspace, 'order-service', TOOLCHAIN, [
      '',
      'order-service',
    ])
    assert.equal(result.ok, false)
    assert.equal(fake.spawns.length, 1, `有 class 产物时不该兜底，实际 ${String(fake.spawns.length)} 发`)
    assert.ok(result.reason.includes('selection=-pl'), result.reason)
    assert.ok(result.reason.includes(`cwd=${workspace}`), result.reason)
    assert.ok(result.reason.includes('cannot find symbol'), result.reason)
  })

  // ─────────────── 票 04：CompileResult.initialLog（种进实例日志的文本） ───────────────

  await check('★ 票 04：成功的 initialLog 来自宿主**实际发出的** argv + 输出尾部', async () => {
    const fake = fakeHost(async () => ({ code: 0, out: '[INFO] Compiling 3 source files\n[INFO] BUILD SUCCESS' }))
    const result = await compileModule(fake.host, settings(), workspace, 'order-service', TOOLCHAIN, [
      '',
      'order-service',
    ])
    assert.equal(result.ok, true)
    const spawn = fake.spawns[0]
    assert.ok(result.initialLog.startsWith(COMPILE_LOG_PREFIX), result.initialLog)
    // 命令行不是客户端猜的：和真的 spawn 的 argv 逐字一致。
    assert.ok(
      result.initialLog.startsWith(`${COMPILE_LOG_PREFIX}${spawn.argv.join(' ')}`),
      `命令行必须与实际 spawn 一致：${result.initialLog}`,
    )
    assert.match(result.initialLog, /\(selection=-pl, cwd=/u, '续行带选择方式与 cwd')
    assert.ok(result.initialLog.includes(`${spawn.options.cwd}`), 'cwd 是实际的工作目录')
    assert.ok(result.initialLog.includes('[INFO] BUILD SUCCESS'), '输出尾部进块')
    // 票 03：与其它构建工具（Gradle）同一份 shared 排版，只差自己的复现条件。
    assert.equal(
      result.initialLog,
      compileLogBlockOfShared({
        argv: spawn.argv,
        cwd: spawn.options.cwd,
        details: ['selection=-pl'],
        output: '[INFO] Compiling 3 source files\n[INFO] BUILD SUCCESS',
      }),
      'Maven 的初始日志块 = 通用形状 + Maven 自己的 selection 条件',
    )
  })

  await check('★ 票 04：失败时 initialLog 与失败原因**逐字同源**（不是第二份尾巴）', async () => {
    const fake = fakeHost(async () => ({ code: 1, err: '[ERROR] cannot find symbol' }))
    const result = await compileModule(fake.host, settings(), workspace, 'order-service', TOOLCHAIN, [
      '',
      'order-service',
    ])
    assert.equal(result.ok, false)
    assert.ok(result.reason.includes('cannot find symbol'))
    assert.equal(result.initialLog, `${result.reason}\n`, '日志块里的错误文本 = 失败原因那一份字符串')
    assert.equal(result.initialLog.split('\n').filter((line) => line !== '').length, 1, '失败原因单行')
  })
} finally {
  await rm(workspace, { recursive: true, force: true })
}

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
