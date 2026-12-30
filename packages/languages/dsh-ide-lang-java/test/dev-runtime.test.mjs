/**
 * 票 13b：dev loop 运行层的单测（从 runs 的 `dev.test.mjs` / `dev-toolchain.test.mjs`
 * 迁入并改成 fake-host）。
 *
 * 覆盖：
 * - pom 的 system scope / artifactId / Spring Boot 版本 / `<systemPath>` 解析；
 * - `.class` 快照 diff（Java 模块级增量编译的输入）；
 * - dev argfile 的 argv 顺序（VM 参数在主类前、程序参数在主类后）；
 * - `prepareDevPlan` 的每一次构建工具 spawn 都用工作区工具链（票 03 的 dev 注入）；
 * - classpath 磁盘缓存（第一次 spawn、第二次命中、pom 内容变了再失效）；
 * - `DevSession.reload()` 用 workspace 工具链编译；**编译失败不杀进程**（决策④）；
 * - `JvmDevLoop` 的普通 Play（编译→只起进程，不挂 watcher）与热更新启动
 *   （raw `java @argfile`、挂 watcher、可停止）；
 * - 票 04：热更新作为「挂在 run 上的能力」——attach/detach（不杀进程）、
 *   plan 身份不一致拒绝、与旧 devStart 双轨并存、按 runId 隔离（不串台）、
 *   结构变化按 configId 重新 launch 并重新绑定句柄；
 * - 票 07：调试会话共享 JDI 连接——有/无调试会话两条执行端口选择、连接中途
 *   断掉自动回落独立工具并留下可见 warning、VM 拒绝结构变化不误回落。
 *
 * 不测真 JVM/Maven：所有 spawn 走 fake host，断言 argv/env/调用序列。
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { devArgsOf } from '../lib/dev/launch-args.js'
import { prepareJvmDevPlan } from '../lib/dev/plan.js'
import { toolchainPortOf } from '../lib/dev/jvm-commands.js'
import { createMavenBuildTool } from '../../../builds/dsh-ide-build-maven/lib/build/maven/contribution.js'
import { hasClassFile } from '../../../builds/dsh-ide-build-maven/lib/build/compile-files.js'
import { classesDir, changedClasses, changedResources, compileArgv, compileEnv, resourcesDir } from '../../../builds/dsh-ide-build-maven/lib/build/maven/compiler.js'
import { classpathCacheStats } from '../../../builds/dsh-ide-build-maven/lib/build/maven/classpath-cache.js'
import { debugJdwpArg, onjcmdJdwpArg } from '../lib/dev/jdwp-launch-args.js'
import { plainJavaArgsOf } from '../lib/dev/plain-launch.js'
import { DevSession } from '../lib/dev/session.js'
import { JvmDevLoop } from '../lib/dev/loop.js'
import { classifyRedefineFailure, redefineClasses } from '../lib/dev/redefine-tool.js'
import {
  projectArtifactId,
  resolveSystemPath,
  springBootVersion,
  systemDependencies,
} from '../../../builds/dsh-ide-build-maven/lib/build/maven/system-deps.js'

// ★ classpath 缓存默认写 ~/.dsh/dshIDE/cache；测试用临时目录隔离（否则跨用例命中）。
process.env.DSH_DEVTOOLS_CLASSPATH_CACHE = await mkdtemp(path.join(os.tmpdir(), 'dsh-lang-java-cp-cache-'))
/*
 * ★ 计划解析会去 `~/.m2` 找 spring-boot-devtools 并自动注入；开发机上真装了
 *   devtools 时 `strategy` 就不再是 jdi —— 本文件"没有 devtools"的用例会假红
 *   （同一份代码在 CI 上绿、在开发机上红）。把 HOME 指到空目录，让这条探测在
 *   每台机器上答案一致；文件里的类/资源快照都不写 HOME，不受影响。
 */
const isolatedHome = await mkdtemp(path.join(os.tmpdir(), 'dsh-lang-java-home-'))
process.env.USERPROFILE = isolatedHome
process.env.HOME = isolatedHome
const requireSyncFs = () => createRequire(import.meta.url)('node:fs')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param {string} name - 断言名。
 * @param {() => unknown} fn - 断言体。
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

// ───────────────────────── ① pom 解析 ─────────────────────────

const pom = `<?xml version="1.0"?>
<project>
  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>3.4.4</version>
  </parent>
  <artifactId>ruoyi-admin</artifactId>
  <properties><spring-boot.version>3.4.4</spring-boot.version></properties>
  <dependencies>
    <dependency>
      <groupId>com.lop</groupId>
      <artifactId>open-sdk</artifactId>
      <version>1.0</version>
      <scope>system</scope>
      <systemPath>\${project.basedir}/lib/open-sdk.jar</systemPath>
    </dependency>
    <dependency>
      <groupId>org.springframework</groupId>
      <artifactId>spring-core</artifactId>
    </dependency>
  </dependencies>
</project>`

await check('项目 artifactId 不是 parent 的', () => {
  assert.equal(projectArtifactId(pom), 'ruoyi-admin')
})
await check('Spring Boot 版本优先取 property', () => {
  assert.equal(springBootVersion(pom), '3.4.4')
})
await check('只挑 system scope 的依赖', () => {
  const deps = systemDependencies(pom)
  assert.equal(deps.length, 1)
  assert.equal(deps[0]?.artifactId, 'open-sdk')
  assert.match(deps[0]?.rawPath ?? '', /open-sdk\.jar$/u)
})
await check('systemPath 的 ${project.basedir} 解析成模块目录', () => {
  assert.equal(
    resolveSystemPath('${project.basedir}/lib/open-sdk.jar', 'D:/work/ruoyi-admin', 'D:/work'),
    'D:/work/ruoyi-admin/lib/open-sdk.jar',
  )
})
await check('解析不了的 ${...} 不猜，返回 undefined', () => {
  assert.equal(resolveSystemPath('${env.LIB}/x.jar', 'D:/work', 'D:/work'), undefined)
})
await check('注释掉的 systemPath 不算依赖', () => {
  const commented = `<project><dependencies>
    <!-- <dependency><groupId>x</groupId><artifactId>y</artifactId>
      <scope>system</scope><systemPath>\${project.basedir}/lib/y.jar</systemPath></dependency> -->
  </dependencies></project>`
  assert.deepEqual(systemDependencies(commented), [])
})

// ───────────────────────── ② .class 快照 diff ─────────────────────────

const classesRoot = process.platform === 'win32' ? 'D:/work' : '/work'
const module = 'ruoyi-system'
const base = classesDir(classesRoot, module)

await check('classesDir 指向模块 target/classes', () => {
  assert.equal(base, path.join(classesRoot, module, 'target', 'classes'))
})
await check('新增 / 变化的类被选中，未变化的不选', () => {
  const before = new Map([
    [`${base}/com/a/A.class`, { mtimeMs: 1, size: 10 }],
    [`${base}/com/a/B.class`, { mtimeMs: 1, size: 10 }],
  ])
  const after = new Map([
    [`${base}/com/a/A.class`, { mtimeMs: 2, size: 11 }],
    [`${base}/com/a/B.class`, { mtimeMs: 1, size: 10 }],
    [`${base}/com/a/C.class`, { mtimeMs: 3, size: 12 }],
    [`${base}/com/a/A$Inner.class`, { mtimeMs: 2, size: 5 }],
  ])
  const changed = changedClasses(before, after, base)
  assert.deepEqual(changed.map((entry) => entry.name).sort(), ['com.a.A', 'com.a.A$Inner', 'com.a.C'])
})
await check('没有变化时返回空数组', () => {
  const snapshot = new Map([[`${base}/com/a/A.class`, { mtimeMs: 1, size: 10 }]])
  assert.deepEqual(changedClasses(snapshot, snapshot, base), [])
})

// ── 资源快照 diff：一次保存可能只改了 yml/xml（`src/main/resources`）──

const resourcesBase = resourcesDir(classesRoot, module)

await check('资源快照 diff：变化的资源被选中、未变化的不选（相对资源目录）', () => {
  const before = new Map([
    [`${resourcesBase}/application.yml`, { mtimeMs: 1, size: 10 }],
    [`${resourcesBase}/static/app.js`, { mtimeMs: 1, size: 10 }],
  ])
  const after = new Map([
    [`${resourcesBase}/application.yml`, { mtimeMs: 2, size: 11 }],
    [`${resourcesBase}/static/app.js`, { mtimeMs: 1, size: 10 }],
    [`${resourcesBase}/application-dev.yml`, { mtimeMs: 3, size: 12 }],
  ])
  const changed = changedResources(before, after, resourcesBase)
  assert.deepEqual(changed.sort(), ['application-dev.yml', 'application.yml'])
})
await check('资源快照 diff：完全没变时返回空数组', () => {
  const snapshot = new Map([[`${resourcesBase}/application.yml`, { mtimeMs: 1, size: 10 }]])
  assert.deepEqual(changedResources(snapshot, snapshot, resourcesBase), [])
})

// ───────────────────────── ③ dev argfile 顺序 ─────────────────────────

/** 一份假 dev 计划（devArgsOf 只读这几个字段）。 */
function plan(overrides = {}) {
  return {
    label: 'A',
    bootModule: 'order-service',
    mainClass: 'com.shop.A',
    modules: [],
    systemJars: [],
    classpathEntries: ['/w/order-service/target/classes'],
    debugPort: 5005,
    javaPath: '/jdks/21/bin/java',
    devtools: false,
    strategy: 'jdi',
    warnings: [],
    ...overrides,
  }
}

/** dev 配置快照（devArgsOf 只读这两个字段）。 */
function devSettings(overrides = {}) {
  return { devJrebelJar: '', devJvmArgs: [], ...overrides }
}

await check('★ devArgsOf：VM 参数在主类**前**、程序参数在主类**后**', () => {
  const args = devArgsOf(plan(), devSettings(), 5005, '/cp', {
    jvmArgs: ['-Xmx1g'],
    programArgs: ['--spring.profiles.active=dev'],
  })
  const main = args.indexOf('com.shop.A')
  assert.ok(args.indexOf('-Xmx1g') < main, '运行配置的 VM 参数必须在主类之前')
  assert.ok(args.indexOf('--spring.profiles.active=dev') > main, '程序参数必须在主类之后')
})
await check('devArgsOf：全局 devJvmArgs 在运行配置 jvmArgs 之前；suspend=y 进 JDWP', () => {
  const args = devArgsOf(plan(), devSettings({ devJvmArgs: ['-Dglobal=1'] }), 5005, '/cp', {
    suspend: true,
    jvmArgs: ['-Xmx1g'],
  })
  assert.ok(args.indexOf('-Dglobal=1') < args.indexOf('-Xmx1g'))
  assert.ok(args.includes(debugJdwpArg(5005)), 'suspend=y 必须走调试形态')
  assert.ok(args.some((arg) => arg.includes('suspend=y')))
})
await check('★ 票 06 devArgsOf：运行/热更新用 onjcmd 预装（不监听、不挂起），调试仍 suspend=y', () => {
  const run = devArgsOf(plan(), devSettings(), 5005, '/cp')
  assert.ok(
    run.includes('-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:5005,onjcmd=y'),
    `运行启动必须带 onjcmd 预装：${run.join(' ')}`,
  )
  // "裸监听"形态 = 同一段参数但没有 onjcmd。它会在启动时就 bind 端口（+499ms）。
  assert.equal(
    run.some((arg) => arg.startsWith('-agentlib:jdwp=') && !arg.includes('onjcmd=y')),
    false,
    '运行启动不能留裸监听参数',
  )
  assert.equal(run.some((arg) => arg.includes('suspend=y')), false, '运行启动不能挂起应用')

  const debug = devArgsOf(plan(), devSettings(), 5005, '/cp', { suspend: true })
  assert.ok(debug.includes(debugJdwpArg(5005)))
  assert.equal(debug.some((arg) => arg.includes('onjcmd=y')), false, '调试启动不能带 onjcmd（否则永远等不到调试器）')
})
await check('★ 票 06 plainJavaArgsOf：普通运行带 onjcmd；调试带 suspend=y 且无 onjcmd；无端口则不带 JDWP', () => {
  const plainPlan = {
    javaPath: '/jdks/21/bin/java',
    mainClass: 'com.shop.A',
    classpathEntries: ['/w/order-service/target/classes'],
    debugPort: 5007,
  }
  const run = plainJavaArgsOf(plainPlan, {})
  assert.ok(run.includes(onjcmdJdwpArg(5007)), `普通运行必须预装 JDWP：${run.join(' ')}`)
  assert.equal(run.some((arg) => arg.startsWith('-agentlib:jdwp=') && !arg.includes('onjcmd=y')), false)

  const debug = plainJavaArgsOf(plainPlan, { debug: true })
  assert.ok(debug.includes(debugJdwpArg(5007)), '调试运行必须 suspend=y 等 attach')
  assert.equal(debug.some((arg) => arg.includes('onjcmd=y')), false)

  const noJdwp = plainJavaArgsOf({ ...plainPlan, debugPort: undefined }, {})
  assert.equal(noJdwp.some((arg) => arg.startsWith('-agentlib:jdwp=')), false, '没有端口时不能凭空带 JDWP')
  assert.throws(() => onjcmdJdwpArg(0), RangeError)
  assert.throws(() => debugJdwpArg(65_536), RangeError)
})
await check('devArgsOf：没有运行配置参数时与旧行为一致（不凭空多出参数）', () => {
  const args = devArgsOf(plan(), devSettings(), 5005, '/cp')
  assert.deepEqual(args.slice(-1), ['com.shop.A'])
  assert.ok(!args.includes('-Dspring.devtools.restart.enabled=true'), '无 devtools 时不开重启')
})
await check('devArgsOf：DevTools 开关跟着 plan.devtools；JBR 用增强重定义', () => {
  const devtools = devArgsOf(plan({ devtools: true }), devSettings(), 5005, '/cp')
  assert.ok(devtools.includes('-Dspring.devtools.restart.enabled=true'))
  assert.ok(devtools.includes('-Dspring.devtools.restart.trigger-file=.dsh-reload-trigger'))
  const jbr = devArgsOf(plan({ strategy: 'jbr' }), devSettings(), 5005, '/cp')
  assert.ok(jbr.includes('-XX:+AllowEnhancedClassRedefinition'))
})

// ───────────────────────── fake host / 工作区 ─────────────────────────

/** 工作区工具链（工具链注入的所有缺陷都围绕它）。 */
const TOOLCHAIN = {
  runtime: '/jdks/21/bin/java',
  compiler: '/jdks/21/bin/javac',
  buildTool: '/opt/maven/bin/mvn',
  env: { JAVA_HOME: '/jdks/21', PATH: '/jdks/21/bin:/opt/maven/bin:/usr/bin' },
}

/** dev 配置快照。 */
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

/**
 * 假 `DevRuntimeHost`：记录 spawn / startRun / watch，把结果交给调用方断言。
 * @param options - 覆盖 toolchain / settings / spawn 钩子 / watch 钩子。
 */
function fakeHost(options = {}) {
  const spawns = []
  const runs = []
  const watches = []
  const handle = options.handle ?? fakeHandle()
  const host = {
    settings: () => options.settings ?? settings(),
    toolchain: async () => options.toolchain ?? TOOLCHAIN,
    runCommand: async (argv, commandOptions) => {
      const entry = { argv: [...argv], options: commandOptions }
      spawns.push(entry)
      const outcome = (await options.onSpawn?.(entry)) ?? {}
      return { code: outcome.code ?? 0, out: outcome.out ?? '', err: outcome.err ?? '', timedOut: false }
    },
    startRun: async (root, request) => {
      runs.push({ root, request })
      /*
       * 票 04：结构变化重启会再起一条进程，需要按调用次序返回不同句柄。
       * `startRunResult` 既可以是固定结果，也可以是 `(request, callCount) => 结果`。
       */
      if (typeof options.startRunResult === 'function') return options.startRunResult(request, runs.length)
      return options.startRunResult ?? { ok: true, handle }
    },
    watch: async (input) => {
      watches.push(input)
      await options.onWatch?.(input)
      return { watchedPaths: [...input.paths], close: () => void watches.push({ closed: true }) }
    },
    canListen: async () => options.portFree ?? true,
    findFreePort: async (preferred) => options.freePort ?? preferred,
    log: () => undefined,
  }
  return { host, spawns, runs, watches, handle }
}

/** 假进程句柄。 */
function fakeHandle(overrides = {}) {
  const patches = []
  const stopped = []
  let live = true
  return {
    runId: 'run_1',
    // 票 06：attach / dev 启动要拿 pid 跑 `jcmd VM.start_java_debugging`。
    pid: 4242,
    get live() {
      return live
    },
    logCursor: 0,
    status: () => ({ status: 'running' }),
    readLogs: (offset) => ({ text: '', cursor: offset, lossy: false }),
    patchDev: (state) => void patches.push(state),
    stop: async () => {
      stopped.push(true)
      live = false
      return { ok: true }
    },
    onChange: () => () => undefined,
    onExit: () => () => undefined,
    patches,
    stopped,
    ...overrides,
  }
}

/** 真·临时目录的文件系统适配（shared/maven 的 `readMavenModules` 走 FsLike）。 */
function realFs() {
  return {
    async resolve(p, opts = {}) {
      return path.resolve(opts.cwd ?? '.', p)
    },
    async stat(target) {
      try {
        const info = await import('node:fs/promises').then((mod) => mod.stat(target))
        return {
          type: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other',
          size: info.size,
          version: String(info.mtimeMs),
        }
      } catch {
        return undefined
      }
    },
    async readText(target) {
      return readFile(target, 'utf8')
    },
    async listDir(target) {
      const entries = await import('node:fs/promises').then((mod) => mod.readdir(target, { withFileTypes: true }))
      return entries.map((entry) => ({
        name: entry.name,
        type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
        target: path.join(target, entry.name),
      }))
    },
  }
}

/** 造一个最小 Maven 工作区（根 pom + order-service 子模块）。 */
async function makeWorkspace() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-lang-java-dev-'))
  await writeFile(
    path.join(root, 'pom.xml'),
    '<project><modelVersion>4.0.0</modelVersion><groupId>com.shop</groupId><artifactId>root</artifactId><version>1</version><modules><module>order-service</module></modules></project>',
    'utf8',
  )
  await mkdir(path.join(root, 'order-service', 'src', 'main', 'java'), { recursive: true })
  await writeFile(
    path.join(root, 'order-service', 'pom.xml'),
    '<project><modelVersion>4.0.0</modelVersion><groupId>com.shop</groupId><artifactId>order-service</artifactId><version>1</version></project>',
    'utf8',
  )
  return root
}

const request = {
  label: 'OrderServiceApplication',
  kind: 'maven',
  module: 'order-service',
  entryPoint: 'com.shop.A',
  cwd: 'order-service',
}

/**
 * 假 Maven 仓库里的两个依赖 jar。
 *
 * 必须用 `path.resolve` 拼出本机形态的绝对路径：产品侧会把 classpath 条目
 * `path.normalize()` 一遍（`composeClasspath` 去重），在 Windows 上
 * `/repo/dep-a.jar` 会变成 `\repo\dep-a.jar` —— 用 POSIX 字面量断言就只能在
 * macOS/Linux 上过（这就是原来那条缓存用例在 Windows 假红的根因）。
 */
const FAKE_DEP_A = path.resolve(os.tmpdir(), 'dsh-fake-m2', 'dep-a.jar')
const FAKE_DEP_B = path.resolve(os.tmpdir(), 'dsh-fake-m2', 'dep-b.jar')

/**
 * 模拟 Maven 的两个输出文件：dependency:build-classpath 的 outputFile 与
 * dependency:tree 的 outputFile（缓存的输入之一）。
 * 分隔符用 `path.delimiter`、路径用平台形态，与产品读回的方式同一套规则。
 * @param entry - 捕获的 spawn。
 * @param extraEntries - 追加到 classpath 输出的条目（模拟仓库里的 reactor jar）。
 */
function writeMavenOutputs(entry, extraEntries = []) {
  const { writeFileSync } = requireSyncFs()
  const cp = entry.argv.find((arg) => arg.startsWith('-Dmdep.outputFile='))
  if (cp !== undefined) {
    writeFileSync(cp.slice('-Dmdep.outputFile='.length), [FAKE_DEP_A, FAKE_DEP_B, ...extraEntries].join(path.delimiter))
  }
  const tree = entry.argv.find((arg) => arg.startsWith('-DoutputFile='))
  if (tree !== undefined) {
    writeFileSync(tree.slice('-DoutputFile='.length), '[INFO] +- com.shop:order-service:jar:1:compile\n')
  }
}

// ───────────────────── 构建端口（票 10/11）：真 Maven 适配器 + 假子进程 ─────────────────────

/**
 * 造一个**真 Maven 适配器**的构建端口，但把「跑命令」接到测试的假 host 上。
 *
 * 这样端口行为（classpath 组装、缓存、命令拼法、编译重试）与生产完全一致 ——
 * 只是 spawn 被 `fake.spawns` 记录下来，用的还是改前那套断言（argv[0] 是工作区
 * mvn、env 带 JAVA_HOME/PATH）。换假端口就证明不了"行为等价"。
 * @param fake - `fakeHost` 的返回值。
 * @param fsLike - 适配器读构建文件用的 fs；缺省真临时目录。
 */
function mavenPort(fake, fsLike = realFs()) {
  const subprocess = {
    spawn(spec) {
      const collected = { out: '', err: '' }
      const done = fake.host
        .runCommand(spec.argv, {
          cwd: spec.cwd,
          ...(spec.env === undefined ? {} : { env: spec.env }),
          timeoutMs: 300_000,
        })
        .then((result) => {
          collected.out = result.out
          collected.err = result.err
          return { exitCode: result.code }
        })
      return {
        done,
        collected: {
          stdout: { readFrom: () => ({ text: collected.out }) },
          stderr: { readFrom: () => ({ text: collected.err }) },
        },
        terminate() {},
        async waitForExit() {
          return true
        },
      }
    },
  }
  return createMavenBuildTool({ fs: () => fsLike, subprocess: () => subprocess })
}

/**
 * 造一次 dev 动作的构建调用面（与 `JvmDevLoop` 内部 `jvmBuildCallOf` 同形状）。
 * @param fake - `fakeHost` 的返回值。
 * @param root - 工作区根。
 * @param options - 覆盖 toolchain / settings / fs。
 */
function buildCallFor(fake, root, options = {}) {
  const settingsValue = options.settings ?? settings()
  const toolchain = options.toolchain ?? TOOLCHAIN
  return {
    build: mavenPort(fake, options.fsLike ?? realFs()),
    context: {
      root,
      platform: process.platform,
      env: { ...(toolchain.env ?? {}) },
      toolchain: toolchainPortOf(toolchain, settingsValue),
      signal: new AbortController().signal,
      log: () => undefined,
    },
    toolchain,
    settings: settingsValue,
  }
}

// ───────────────────── 票 03：编译失败 → RunFailure（假构建端口 + javac 输出） ─────────────────────

/**
 * 假构建端口（票 03）：给固定编译结果，不 spawn 真构建工具。
 *
 * 只实现 `jvmBuildNeeded` / `resolveBuildUnit` / `prepareJvmDevPlan` 用到的四个成员；
 * 单元目录用 Gradle 形态，证明「命令 / 诊断」与具体构建工具无关（都由端口给）。
 */
function fakeCompilePort(compileResult) {
  const unit = {
    id: 'order-service',
    dir: 'order-service',
    name: 'order-service',
    kind: 'module',
    sourceRoots: ['order-service/src/main/java'],
    outputDirs: ['order-service/build/classes/java/main'],
    resourceDirs: ['order-service/src/main/resources'],
  }
  return {
    async projectModel() {
      return { units: [unit], warnings: [] }
    },
    async unitForFile(_ctx, file) {
      return String(file).replaceAll('\\', '/').startsWith('order-service') ? unit : undefined
    },
    async classpath() {
      return { entries: [], warnings: [] }
    },
    async compile() {
      return compileResult
    },
  }
}

/** Gradle 风格的 javac 失败输出：两条「找不到符号」（第一条带源码回显 + caret）。 */
function javacFailureTextOf(root) {
  const file = path.join(root, 'order-service', 'src', 'main', 'java', 'com', 'shop', 'A.java').replaceAll('\\', '/')
  return [
    `${file}:13: error: cannot find symbol`,
    '        System.out.println(h);',
    '                           ^',
    '  symbol:   variable h',
    '  location: class A',
    `${file}:14: error: cannot find symbol`,
    '  symbol:   variable h2',
    '2 errors',
  ].join('\n')
}

/** 失败编译结果（构建工具能给的都给了：command + reason + 完整 output）。 */
function javacCompileFailureOf(root) {
  return {
    ok: false,
    ms: 12,
    output: javacFailureTextOf(root),
    reason: `./gradlew :order-service:classes failed with exit code 1 (cwd: ${root})`,
    command: {
      label: './gradlew :order-service:classes',
      argv: ['./gradlew', ':order-service:classes'],
      cwd: root,
      exitCode: 1,
    },
  }
}

/**
 * 断言编译失败的 `RunFailure` 形状（票 03 的验收口径）。
 * @param failure - 接缝上的结构化失败。
 * @param root - 工作区根。
 */
function assertCompileRunFailure(failure, root) {
  assert.ok(failure !== undefined, '编译失败必须带结构化 failure（旧 reason 之外）')
  assert.equal(failure.phase, 'prepare', '编译失败属于启动前任务')
  assert.equal(failure.code, 'compile-failed', '插件自定义码，不参与 8 语本地化')
  assert.equal(failure.message, 'Compilation failed (2 errors)')
  assert.equal(failure.command?.label, './gradlew :order-service:classes', '命令用可复制形式')
  assert.deepEqual(failure.command?.argv, ['./gradlew', ':order-service:classes'], 'argv 是真实事实')
  assert.equal(failure.command?.cwd, root)
  assert.equal(failure.command?.exitCode, 1)
  assert.equal(failure.diagnostics?.length, 2, 'javac 诊断进 failure.diagnostics')
  assert.deepEqual(
    failure.diagnostics?.map((diagnostic) => [diagnostic.line, diagnostic.severity, diagnostic.source]),
    [
      [12, 'error', 'javac'],
      [13, 'error', 'javac'],
    ],
  )
  assert.equal(
    failure.diagnostics?.every((diagnostic) => diagnostic.path === 'order-service/src/main/java/com/shop/A.java'),
    true,
    '诊断路径工作区相对',
  )
  assert.equal(
    failure.logTail?.some((line) => line.includes('cannot find symbol')),
    true,
    '构建输出原文进 logTail（诊断只是附加结构）',
  )
}

// ───────────────────────── ④ 计划构建 / 工具链注入 / 缓存 ─────────────────────────

const workspace = await makeWorkspace()
try {
  await check('★ prepareJvmDevPlan（经构建端口）：每一次构建工具 spawn 的 argv/env 都来自工作区工具链', async () => {
    const fake = fakeHost()
    const built = await prepareJvmDevPlan({ root: workspace, request, call: buildCallFor(fake, workspace) })
    assert.ok(fake.spawns.length >= 1, `至少要跑一次 dependency:build-classpath，实际 ${String(fake.spawns.length)} 条`)
    for (const spawn of fake.spawns) {
      assert.equal(spawn.argv[0], '/opt/maven/bin/mvn', `argv[0] 应是工作区构建工具，实际 ${spawn.argv[0]}`)
      assert.equal(spawn.options.env?.JAVA_HOME, '/jdks/21', 'spawn env 必须带工作区 JAVA_HOME')
      assert.match(spawn.options.env?.PATH ?? '', /^\/jdks\/21\/bin:/u, 'spawn env 的 PATH 必须是工作区 JDK 前置')
    }
    assert.equal(built.javaPath, '/jdks/21/bin/java', '计划里的 java 与 spawn 环境是同一套工具链')
  })

  await check('★ compileArgv / compileEnv：编译命令与 env 用工作区工具链（票 03 的 dev 注入）', () => {
    const argv = compileArgv({ devMavenCommand: 'mvn' }, 'order-service', { includeDependencies: false }, TOOLCHAIN)
    assert.equal(argv[0], '/opt/maven/bin/mvn')
    const env = compileEnv(TOOLCHAIN)
    assert.equal(env.JAVA_HOME, '/jdks/21')
    assert.match(env.PATH, /^\/jdks\/21\/bin:/u)
  })

  await check('回归：没传 toolchain 时仍退回全局（不抛、不崩）', async () => {
    // 根因：这条原来直接继承宿主的 `JAVA_HOME`（`javaCommand()` 的全局回退分支：
    // 配置 → JAVA_HOME → 裸 `java`），本机装了 JDK 就会得到 `D:\...\bin\java.exe`，
    // 于是「回退全局」的断言在开发机上必红、只在没设 JAVA_HOME 的机器上偶然绿。
    // 现在由测试自己接管 JAVA_HOME，两条回退分支都断言测试控制的期望值。
    const savedJavaHome = process.env.JAVA_HOME
    try {
      // ① 有 JAVA_HOME → 用它的 bin/java（平台后缀由测试按平台算）
      const fakeHome = path.resolve(os.tmpdir(), 'dsh-fake-jdk-21')
      process.env.JAVA_HOME = fakeHome
      const withHomeFake = fakeHost({ toolchain: {} })
      const withHome = await prepareJvmDevPlan({
        root: workspace,
        request,
        call: buildCallFor(withHomeFake, workspace, { toolchain: {} }),
      })
      assert.equal(
        withHome.javaPath,
        path.join(fakeHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'),
        '没有 toolchain 时回退 JAVA_HOME（期望值由测试控制）',
      )
      // ② 没有 JAVA_HOME → 裸全局命令 `java`（PATH）
      delete process.env.JAVA_HOME
      const fake = fakeHost({ toolchain: {} })
      const built = await prepareJvmDevPlan({
        root: workspace,
        request,
        call: buildCallFor(fake, workspace, { toolchain: {} }),
      })
      assert.equal(built.javaPath, 'java', '连 JAVA_HOME 都没有时回退 PATH 上的全局 java')
      for (const spawn of fake.spawns) assert.equal(spawn.argv[0], 'mvn', '构建工具同样是全局 mvn')
    } finally {
      if (savedJavaHome === undefined) delete process.env.JAVA_HOME
      else process.env.JAVA_HOME = savedJavaHome
    }
  })

  await check('★ classpath 缓存：第一次 spawn build-classpath，第二次命中不 spawn；pom 改了再失效', async () => {
    // 根因：这条用例的假 maven 输出原来写 POSIX 字面量 `/repo/dep-a.jar`，
    // 而产品会把 classpath 条目 `path.normalize()`（去重）；Windows 上它会变成
    // `\repo\dep-a.jar`，断言就假红。现在假路径由 `path.resolve(os.tmpdir(), ...)`
    // 生成、分隔符用 `path.delimiter`，与平台无关（见 FAKE_DEP_A 的注释）。
    const cacheRoot = await makeWorkspace()
    try {
      /*
       * ★ 方案 B：解析出来的 reactor jar（本地仓库里 install 的产物）会被记进
       * 缓存的 stamp。这里在工作区里造一个假的仓库 jar + 同名 pom，模拟
       * `ruoyi-common-dingtalk-5.3.1.jar` 这类条目。
       */
      const reactorJar = path.join(cacheRoot, 'fake-repo', 'com', 'shop', 'order-service', '1', 'order-service-1.jar')
      const reactorPom = reactorJar.replace(/\.jar$/u, '.pom')
      await mkdir(path.dirname(reactorJar), { recursive: true })
      await writeFile(reactorJar, 'installed-jar', 'utf8')
      await writeFile(reactorPom, '<project/>', 'utf8')

      const fake = fakeHost({ onSpawn: (entry) => writeMavenOutputs(entry, [reactorJar]) })
      classpathCacheStats.hits = 0
      classpathCacheStats.misses = 0
      const buildClasspathSpawns = () => fake.spawns.filter((spawn) => spawn.argv.includes('dependency:build-classpath')).length

      const call = () => buildCallFor(fake, cacheRoot)
      const first = await prepareJvmDevPlan({ root: cacheRoot, request, call: call() })
      const afterFirst = buildClasspathSpawns()
      assert.ok(afterFirst >= 1, `第一次应该 spawn build-classpath，实际 ${String(afterFirst)}`)
      assert.ok(first.classpathEntries.includes(FAKE_DEP_A), '假的 classpath 文件内容要进计划')

      const second = await prepareJvmDevPlan({ root: cacheRoot, request, call: call() })
      const spawnsAfterHit = buildClasspathSpawns()
      assert.equal(spawnsAfterHit, afterFirst, '第二次必须命中缓存、不再 spawn build-classpath')
      assert.deepEqual(second.classpathEntries, first.classpathEntries, '缓存命中的 classpath 必须一致')
      assert.ok(classpathCacheStats.hits >= 1, '缓存命中计数应该 > 0')

      // ★ 回归（TeaException 事故）：`mvn install` 重写仓库里的 reactor jar/pom，
      //   工作区 pom 没变，缓存也必须失效、重新解析，否则一直用旧清单。
      await utimes(reactorJar, new Date(), new Date(Date.now() + 5_000))
      const afterInstall = await prepareJvmDevPlan({ root: cacheRoot, request, call: call() })
      const spawnsAfterInstall = buildClasspathSpawns()
      assert.ok(spawnsAfterInstall > spawnsAfterHit, 'install 改写了 reactor jar，必须重新 spawn build-classpath')
      assert.ok(afterInstall.classpathEntries.includes(FAKE_DEP_A))

      await writeFile(
        path.join(cacheRoot, 'pom.xml'),
        '<project><artifactId>root</artifactId><modules><module>order-service</module></modules><!-- changed --></project>',
        'utf8',
      )
      const third = await prepareJvmDevPlan({ root: cacheRoot, request, call: call() })
      assert.ok(buildClasspathSpawns() > spawnsAfterInstall, 'pom 内容变了必须重新 spawn build-classpath')
      assert.ok(third.classpathEntries.includes(FAKE_DEP_A))
    } finally {
      await rm(cacheRoot, { recursive: true, force: true })
    }
  })

  await check('★ hasClassFile：只有资源（META-INF）不算编译过，真 .class 才算', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-hasclass-'))
    try {
      // 半成品目录（事故现场：ruoyi-common-doc 只剩 auto-configuration imports）
      const resourcesOnly = path.join(dir, 'resources-only')
      await mkdir(path.join(resourcesOnly, 'META-INF', 'spring'), { recursive: true })
      await writeFile(
        path.join(resourcesOnly, 'META-INF', 'spring', 'org.springframework.boot.autoconfigure.AutoConfiguration.imports'),
        'org.dromara.common.doc.config.SpringDocConfig\n',
        'utf8',
      )
      assert.equal(await hasClassFile(resourcesOnly), false, 'META-INF 不能被当成编译产物')

      const empty = path.join(dir, 'empty')
      await mkdir(empty, { recursive: true })
      assert.equal(await hasClassFile(empty), false)
      assert.equal(await hasClassFile(path.join(dir, 'missing')), false, '目录不存在 → false')

      // 真编译产物：包目录里的 .class
      const compiled = path.join(dir, 'compiled')
      await mkdir(path.join(compiled, 'org', 'dromara', 'common', 'doc', 'config'), { recursive: true })
      await writeFile(path.join(compiled, 'org', 'dromara', 'common', 'doc', 'config', 'SpringDocConfig.class'), 'x', 'utf8')
      assert.equal(await hasClassFile(compiled), true, '嵌套包目录里的 .class 要能找到')

      // 顶层 .class（无包名）
      const flat = path.join(dir, 'flat')
      await mkdir(flat, { recursive: true })
      await writeFile(path.join(flat, 'A.class'), 'x', 'utf8')
      assert.equal(await hasClassFile(flat), true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await check('★ 半成品 target/classes（只有资源）必须回退到仓库 jar，而不是把资源目录塞进 classpath', async () => {
    const ws = await makeWorkspace()
    try {
      // 事故现场：模块 target/classes 只剩 META-INF/...imports，没有一个 .class
      const classes = path.join(ws, 'order-service', 'target', 'classes')
      await mkdir(path.join(classes, 'META-INF', 'spring'), { recursive: true })
      await writeFile(
        path.join(classes, 'META-INF', 'spring', 'org.springframework.boot.autoconfigure.AutoConfiguration.imports'),
        'com.shop.MissingConfig\n',
        'utf8',
      )
      // 仓库里却有完整的 jar（install 出来的）
      const reactorJar = path.join(ws, 'fake-repo', 'com', 'shop', 'order-service', '1', 'order-service-1.jar')
      await mkdir(path.dirname(reactorJar), { recursive: true })
      await writeFile(reactorJar, 'installed-jar', 'utf8')
      await writeFile(reactorJar.replace(/\.jar$/u, '.pom'), '<project/>', 'utf8')

      const fake = fakeHost({ onSpawn: (entry) => writeMavenOutputs(entry, [reactorJar]) })
      const planned = await prepareJvmDevPlan({ root: ws, request, call: buildCallFor(fake, ws) })
      assert.ok(
        planned.classpathEntries.includes(path.normalize(reactorJar)),
        '应该用仓库 jar 兜底，实际 classpath 里没有它',
      )
      assert.ok(
        !planned.classpathEntries.includes(path.normalize(classes)),
        '资源目录不能被当成编译产物放进 classpath',
      )
      assert.ok(
        planned.warnings.some((warning) => warning.code === 'classes-missing'),
        '回退到 jar 时要留下 classes-missing warning',
      )
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  // ───────────────────── ⑤ DevSession：工具链 + 编译失败不杀进程 ─────────────────────
  const planOf = (overrides = {}) => ({
    label: request.label,
    bootModule: request.module,
    mainClass: request.entryPoint,
    modules: [{ dir: 'order-service' }],
    systemJars: [],
    classpathEntries: [],
    debugPort: 5005,
    javaPath: TOOLCHAIN.runtime,
    devtools: false,
    strategy: 'jdi',
    warnings: [],
    ...overrides,
  })
  const initialOf = (overrides = {}) => ({
    runId: 'run_1',
    label: request.label,
    bootModule: request.module,
    mainClass: request.entryPoint,
    phase: 'watching',
    strategy: 'jdi',
    debugEndpoint: { transport: 'tcp', host: '127.0.0.1', port: 5005 },
    watchedModules: ['order-service'],
    warnings: [],
    ...overrides,
  })
  const triggerFile = path.join(workspace, 'order-service', 'target', 'classes', '.dsh-reload-trigger')

  await check('★ DevSession.reload()：编译用工作区工具链；编译失败 → compile-error 且**不杀进程**', async () => {
    const fake = fakeHost({
      onSpawn: async () => ({ code: 1, err: 'cannot find symbol', out: '' }),
    })
    const handle = fakeHandle()
    let restarted = false
    const session = new DevSession(
      {
        host: fake.host,
        settings: settings(),
        root: workspace,
        plan: planOf(),
        request,
        handle,
        initial: initialOf(),
        toolchain: TOOLCHAIN,
        build: buildCallFor(fake, workspace),
        log: { info() {}, warn() {}, debug() {} },
        restart: async () => {
          restarted = true
          return undefined
        },
      },
      triggerFile,
    )
    const result = await session.reload()
    assert.equal(result.ok, false, '编译失败应返回 ok:false')
    /*
     * ★ 票 11：保存触发的重编译改走构建端口（`build.compile`），命令与重试策略
     * 归构建工具适配器所有 —— 与启动前编译是**同一份实现**。编译失败且没有产出
     * class 时，适配器会像启动路径一样再发一发 `-f` 兜底（改前 session 传
     * `reactorDirs: undefined` 所以只有一发）。因此这里断言"发起了编译、用的
     * 是工作区 Maven"，不断言固定条数。
     */
    assert.ok(fake.spawns.length >= 1, `至少要跑一次 compile，实际 ${String(fake.spawns.length)}`)
    assert.equal(fake.spawns[0].argv[0], '/opt/maven/bin/mvn', '重编译必须用工作区构建工具')
    assert.equal(fake.spawns[0].options.env?.JAVA_HOME, '/jdks/21', '重编译 env 必须带工作区 JAVA_HOME')
    assert.match(fake.spawns[0].options.env?.PATH ?? '', /^\/jdks\/21\/bin:/u)
    assert.equal(session.status().phase, 'compile-error')
    assert.equal(handle.stopped.length, 0, '决策④：编译失败不能杀进程')
    assert.equal(restarted, false, '决策④：编译失败不能重启')
  })

  await check('★ DevSession.reload()：方法体变化 → 走 JDI 端口（redefine）后回到 watching', async () => {
    const fake = fakeHost({
      onSpawn: async (entry) => {
        // 编译成功，并把 boot 的 .class 真的改掉 → 快照 diff 非空 → method-bodies
        const classes = path.join(workspace, 'order-service', 'target', 'classes', 'com', 'shop')
        const { mkdirSync, writeFileSync } = requireSyncFs()
        mkdirSync(classes, { recursive: true })
        writeFileSync(path.join(classes, 'A.class'), `compiled-${String(Date.now())}-${String(Math.random())}`)
        void entry
        return { code: 0 }
      },
    })
    const calls = []
    const session = new DevSession(
      {
        host: fake.host,
        settings: settings(),
        root: workspace,
        plan: planOf(),
        request,
        handle: fakeHandle(),
        initial: initialOf(),
        toolchain: TOOLCHAIN,
        build: buildCallFor(fake, workspace),
        log: { info() {}, warn() {}, debug() {} },
        reloadPorts: {
          redefine: async () => {
            calls.push('redefine')
            return { ok: true, count: 1 }
          },
          restartContainer: async () => void calls.push('restart-container'),
          restartProcess: async () => void calls.push('restart-process'),
        },
      },
      triggerFile,
    )
    const result = await session.reload()
    assert.equal(result.ok, true)
    assert.deepEqual(calls, ['redefine'], '方法体变化只走热替换、不重启')
    assert.equal(session.status().phase, 'watching')
    assert.equal(session.status().lastReload?.kind, 'hot-reloaded')
  })

  // ───────────────────── ⑥ JvmDevLoop：普通 Play / 热更新启动 ─────────────────────

  const loopOf = (fake, overrides = {}) =>
    new JvmDevLoop({
      context: { root: workspace, host: fake.host, build: mavenPort(fake) },
      ...overrides,
    })

  await check('★ loop.startPlain：先按需编译，再**只起进程**（argfile + raw，不挂 watcher、关 devtools 重启）', async () => {
    // 主类不存在 → bootNeedsCompile=true → compile → startRun
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const exits = []
    const fake = fakeHost({
      onSpawn: writeMavenOutputs,
      handle: fakeHandle({
        onExit: (listener) => {
          exits.push(listener)
          return () => undefined
        },
      }),
    })
    const loop = loopOf(fake)
    const result = await loop.startPlain(request, {})
    assert.equal(result.ok, true)
    assert.equal(fake.runs.length, 1, '普通 Play 只能起一个进程')
    const started = fake.runs[0].request
    assert.equal(started.raw, true, '普通 Play 也走 raw + @argfile（ADR-0007）')
    assert.equal(started.argv[0], '/jdks/21/bin/java')
    assert.equal(started.argv.length, 2, '命令行只剩 java + @argfile')
    assert.match(started.argv[1], /^@/u, '普通 Play 的 argv[1] 是 @argfile')
    const argfile = started.argv[1].slice(1)
    const text = await readFile(argfile, 'utf8')
    assert.match(text, /-Dspring\.devtools\.restart\.enabled=false/u, '普通 Play 必须关闭 devtools 自动重启')
    // 票 06：普通运行 = 零监听热更新 —— 只预装 JDWP（onjcmd），不 bind 端口。
    assert.match(text, /-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127\.0\.0\.1:\d+,onjcmd=y/u)
    const jdwpArgs = text.split(/\r?\n/u).filter((line) => line.includes('-agentlib:jdwp='))
    assert.equal(jdwpArgs.length, 1, '普通运行只有一条 JDWP 启动参数')
    assert.equal(
      jdwpArgs.some((line) => !line.includes('onjcmd=y')),
      false,
      '普通运行不能留裸监听参数（那会在启动时就 bind 端口）',
    )
    assert.match(text, /-cp\n/u, 'classpath 在 argfile 里')
    assert.equal(fake.watches.length, 0, '普通 Play 不能挂 watcher')
    assert.equal(started.dev, undefined, '普通 Play 没有 dev 状态')
    assert.equal(typeof started.cwd, 'string')
    assert.equal(path.isAbsolute(started.cwd), true, '普通 Play 的 cwd 应是模块绝对目录')
    // 进程落定 → argfile 清理（临时目录不堆垃圾）
    for (const listener of exits) listener()
    await sleep(10)
    await assert.rejects(readFile(argfile), '实例退出后 argfile 应被删除')
  })

  await check('★ loop.startPlain：编译失败 → 返回可读原因且不 spawn 进程', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const fake = fakeHost({
      onSpawn: async (entry) => {
        if (entry.argv.includes('compile')) return { code: 1, err: 'cannot find symbol', out: '' }
        writeMavenOutputs(entry)
        return { code: 0 }
      },
    })
    const loop = loopOf(fake)
    const result = await loop.startPlain(request, {})
    assert.equal(result.ok, false)
    assert.match(result.reason, /could not be compiled/u)
    assert.equal(fake.runs.length, 0, '编译失败不能 spawn')
  })

  await check('★ 票 03：普通 Play 编译失败 → DevLoopStartResult.failure（phase/code/命令/日志/诊断）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const fake = fakeHost()
    const loop = new JvmDevLoop({
      context: { root: workspace, host: fake.host, build: fakeCompilePort(javacCompileFailureOf(workspace)) },
    })
    const result = await loop.startPlain(request, {})
    assert.equal(result.ok, false)
    assertCompileRunFailure(result.failure, workspace)
    assert.equal(fake.runs.length, 0, '编译失败不 spawn 进程')
  })

  await check('★ 票 03：普通 Play 编译失败但构建工具没给命令 → failure 不带 command（可选字段，不伪造）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const built = javacCompileFailureOf(workspace)
    delete built.command
    built.reason = 'Compile failed (cwd=/w): cannot find symbol'
    const fake = fakeHost()
    const loop = new JvmDevLoop({ context: { root: workspace, host: fake.host, build: fakeCompilePort(built) } })
    const result = await loop.startPlain(request, {})
    assert.equal(result.ok, false)
    assert.equal(result.failure?.phase, 'prepare')
    assert.equal(result.failure?.code, 'compile-failed')
    assert.equal('command' in (result.failure ?? {}), false, '没有命令事实就不画命令块')
    assert.equal(result.failure?.diagnostics?.length, 2, '诊断照常给')
  })

  // ───────────────── 票 04：启动前编译块 → startRun 请求的 initialLog ─────────────────

  await check('★ 票 04：普通 Play 的启动前编译块进 startRun 请求（实际 argv + 输出尾部）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const fake = fakeHost({
      onSpawn: async (entry) => {
        if (entry.argv.includes('compile')) {
          return { code: 0, out: '[INFO] Compiling 3 source files\n[INFO] BUILD SUCCESS' }
        }
        writeMavenOutputs(entry)
        return { code: 0 }
      },
    })
    const loop = loopOf(fake)
    const result = await loop.startPlain(request, {})
    assert.equal(result.ok, true, result.reason)
    const started = fake.runs[0].request
    assert.equal(typeof started.initialLog, 'string', '编译过就必须带初始日志')
    assert.ok(started.initialLog.startsWith('Before launch: '), started.initialLog)
    const compileSpawn = fake.spawns.find((spawn) => spawn.argv.includes('compile'))
    assert.ok(compileSpawn !== undefined, '这条路径应该真的编译了一发')
    // 命令来自宿主**实际发出的** argv，不是客户端猜的。
    assert.ok(
      started.initialLog.startsWith(`Before launch: ${compileSpawn.argv.join(' ')}`),
      `命令行必须与实际 spawn 一致：${started.initialLog}`,
    )
    assert.match(started.initialLog, /\(selection=-pl, cwd=/u, '续行带选择方式与 cwd')
    assert.ok(started.initialLog.includes('[INFO] BUILD SUCCESS'), '编译输出尾部进块')
  })

  await check('★ 票 04：不需要编译时请求里**完全没有** initialLog（干净日志保持干净）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    // 主类产物存在、且比源码 / pom 新 → bootNeedsCompile=false，这条路径不编译。
    const classes = path.join(workspace, 'order-service', 'target', 'classes', 'com', 'shop')
    await mkdir(classes, { recursive: true })
    await writeFile(path.join(classes, 'A.class'), 'x')
    const fake = fakeHost({ onSpawn: writeMavenOutputs })
    const loop = loopOf(fake)
    const result = await loop.startPlain(request, {})
    assert.equal(result.ok, true, result.reason)
    assert.equal(fake.spawns.some((spawn) => spawn.argv.includes('compile')), false, '这条路径本不该编译')
    assert.equal('initialLog' in fake.runs[0].request, false, '没有编译步骤 = 字段不存在（不是空串）')
  })

  await check('★ 票 04：热更新启动的启动前编译块同样进请求（watcher 之后的重编译不重播）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const fake = fakeHost({
      onSpawn: async (entry) => {
        if (entry.argv.includes('compile')) return { code: 0, out: '[INFO] BUILD SUCCESS' }
        writeMavenOutputs(entry)
        return { code: 0 }
      },
    })
    const loop = loopOf(fake)
    const result = await loop.start(request)
    assert.equal(result.ok, true, result.reason)
    const started = fake.runs[0].request
    assert.equal(typeof started.initialLog, 'string', 'dev 启动也要种预编译块')
    assert.ok(started.initialLog.startsWith('Before launch: '), started.initialLog)
    assert.ok(started.initialLog.includes('[INFO] BUILD SUCCESS'))
    // 只此一条启动记录：初始日志不额外制造"编译实例"（spec 明确不做）。
    assert.equal(fake.runs.length, 1, '编译不能变成一条运行实例')
    await loop.stop()
  })

  await check('★ 票 01：运行模块已离开 reactor → 编译改用 `-f` 且 cwd 是模块目录', async () => {
    // 过期配置的真实形态：运行配置里的 module 还在，但根 pom 的 <modules>
    // 已经不再声明它 —— 今天的 `mvn -pl order-service` 必然报
    // 「Could not find the selected project in the reactor」。
    const rootPom = path.join(workspace, 'pom.xml')
    const savedPom = await readFile(rootPom, 'utf8')
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    try {
      await writeFile(
        rootPom,
        '<project><modelVersion>4.0.0</modelVersion><groupId>com.shop</groupId><artifactId>root</artifactId><version>1</version></project>',
        'utf8',
      )
      const fake = fakeHost({ onSpawn: writeMavenOutputs })
      const loop = loopOf(fake)
      const result = await loop.startPlain(request, {})
      assert.equal(result.ok, true)
      const compileSpawns = fake.spawns.filter((spawn) => spawn.argv.includes('compile'))
      assert.equal(compileSpawns.length, 1, `编译只发一发，实际 ${String(compileSpawns.length)} 发`)
      const compile = compileSpawns[0]
      assert.equal(compile.argv.includes('-f'), true, `应改用 -f：${compile.argv.join(' ')}`)
      assert.equal(compile.argv.includes('-pl'), false, '未命中 reactor 时不能发 -pl')
      assert.equal(
        compile.argv[compile.argv.indexOf('-f') + 1],
        path.join(workspace, 'order-service', 'pom.xml'),
        '-f 指向模块自己的 pom',
      )
      assert.equal(compile.options.cwd, path.join(workspace, 'order-service'), 'cwd 换成模块目录')
    } finally {
      await writeFile(rootPom, savedPom, 'utf8')
    }
  })

  await check('★ loop.start（热更新）：raw `java @argfile` + dev 状态 + watcher；stop 能停进程', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const fake = fakeHost({ onSpawn: writeMavenOutputs })
    const loop = loopOf(fake)
    const result = await loop.start(request)
    assert.equal(result.ok, true)
    assert.equal(fake.runs.length, 1)
    const started = fake.runs[0].request
    assert.equal(started.raw, true, 'dev 启动必须 raw（Windows 上没有 /bin/sh）')
    assert.equal(started.argv[0], '/jdks/21/bin/java')
    assert.match(started.argv[1], /^@/u, 'dev 进程 argv 是 java @argfile')
    assert.equal(started.dev?.phase, 'starting')
    assert.equal(started.dev?.strategy, 'jdi')
    assert.equal(typeof started.expectedPort, 'undefined')
    // session.start() 是异步的：等它把 watcher 挂上。
    for (let i = 0; i < 20 && fake.watches.length === 0; i += 1) await sleep(10)
    assert.ok(fake.watches.length >= 1, 'dev 启动必须挂源码 watcher')
    assert.ok(fake.watches[0].paths.every((entry) => path.isAbsolute(entry)))
    const state = loop.state()
    assert.ok(state !== null && (state.phase === 'watching' || state.phase === 'running'))
    assert.equal(state.runId, 'run_1')
    const stopped = await loop.stop()
    assert.equal(stopped.ok, true)
    assert.equal(fake.handle.stopped.length, 1, 'stop 必须停进程')
    assert.equal(loop.state(), null)
  })

  await check('★ 票 06：loop.start（非调试）先 jcmd 开启预装 JDWP；调试启动不开启（suspend=y 已监听）', async () => {
    /** 同一份 fake：编译/classpath 走 writeMavenOutputs，jcmd 报成功。 */
    const onSpawn = async (entry) => {
      if (entry.argv.includes('VM.start_java_debugging')) {
        return { code: 0, out: '4242:\nDebugging has been started.\nTransport : dt_socket\nAddress : 127.0.0.1:5005\n' }
      }
      writeMavenOutputs(entry)
      return { code: 0 }
    }
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const dev = fakeHost({ onSpawn })
    const devLoop = loopOf(dev)
    const started = await devLoop.start(request)
    assert.equal(started.ok, true, started.reason)
    assert.ok(
      dev.spawns.some((spawn) => spawn.argv.includes('VM.start_java_debugging')),
      'dev / 热更新启动（onjcmd）必须 jcmd 开启监听，否则第一次保存就连不上',
    )
    assert.equal(started.state?.debugEndpoint?.port, 5005)
    assert.equal(
      (started.state?.warnings ?? []).some((warning) => warning.code === 'jdwp-not-started'),
      false,
      '开启成功不该留失败 warning',
    )
    await devLoop.stop()

    // 调试启动：suspend=y 的 JDWP 在启动时已监听，不能再 jcmd 一次。
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const debug = fakeHost({ onSpawn })
    const debugLoop = loopOf(debug)
    const debugStarted = await debugLoop.start({ ...request, debug: true })
    assert.equal(debugStarted.ok, true, debugStarted.reason)
    assert.equal(
      debug.spawns.some((spawn) => spawn.argv.includes('VM.start_java_debugging')),
      false,
      '调试启动本来就监听，不该再开启一次',
    )
    await debugLoop.stop()
  })

  await check('★ 票 06：dev 启动时 JDWP 开启失败 → 进程照跑，但状态里带可见 warning（不静默）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const fake = fakeHost({
      onSpawn: async (entry) => {
        if (entry.argv.includes('VM.start_java_debugging')) {
          return { code: 0, out: '4242:\nDebugging has not been started: Could not find jdwp agent.\n' }
        }
        writeMavenOutputs(entry)
        return { code: 0 }
      },
    })
    const loop = loopOf(fake)
    const result = await loop.start(request)
    assert.equal(result.ok, true, 'JDWP 开启失败不能把整个 dev 启动弄挂（进程照跑）')
    assert.ok(
      (result.state?.warnings ?? []).some((warning) => warning.code === 'jdwp-not-started'),
      '开启失败必须留下可见 warning，不能静默退化成整进程重启',
    )
    await loop.stop()
  })

  await check('★ loop.start：boot 编译失败 → 明确拒绝，不 spawn 进程', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const fake = fakeHost({
      onSpawn: async () => ({ code: 1, err: 'cannot find symbol', out: '' }),
    })
    const loop = loopOf(fake)
    const result = await loop.start(request)
    assert.equal(result.ok, false)
    assert.match(result.reason, /could not be compiled/u)
    assert.equal(fake.runs.length, 0)
  })

  await check('★ 票 03：dev 启动编译失败 → DevLoopStartResult.failure（与 plain 同一份包装）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const fake = fakeHost()
    const loop = new JvmDevLoop({
      context: { root: workspace, host: fake.host, build: fakeCompilePort(javacCompileFailureOf(workspace)) },
    })
    const result = await loop.start(request)
    assert.equal(result.ok, false)
    assertCompileRunFailure(result.failure, workspace)
    assert.equal(fake.runs.length, 0, '编译失败不 spawn 进程')
  })

  await check('★ loop.start：端口被占 → 明确拒绝（不等到 Spring 启动一半）', async () => {
    const fake = fakeHost({ portFree: false })
    const loop = loopOf(fake)
    const result = await loop.start({ ...request, expectedPort: 8080 })
    assert.equal(result.ok, false)
    assert.match(result.reason, /already in use/u)
    assert.equal(fake.runs.length, 0)
  })

  // ──────────────── 票 11：构建端口消费（没有端口 / 假端口两条路径） ────────────────

  await check('★ 票 11：没有构建端口（没有构建工具）→ dev 明确拒绝、原因可读、不发任何构建命令', async () => {
    const fake = fakeHost()
    // 生产语义：没有构建工具认领的工作区，核心不给端口。
    const loop = new JvmDevLoop({ context: { root: workspace, host: fake.host } })
    await assert.rejects(
      () => loop.prepare(request),
      (error) => /no build tool plugin claims it/u.test(error.message),
      'prepare 必须给"缺构建工具支持"的可读原因',
    )
    const started = await loop.start(request)
    assert.equal(started.ok, false)
    assert.match(started.reason, /no build tool plugin claims it/u)
    assert.doesNotMatch(started.reason, /Maven modules only|mvn /u, '不能是写死的具体构建工具文案')
    const plain = await loop.startPlain(request, {})
    assert.equal(plain.ok, false)
    assert.doesNotMatch(plain.reason, /Maven modules only|mvn /u)
    assert.equal(fake.spawns.length, 0, '没有构建工具时不能偷偷跑构建命令')
    assert.equal(fake.runs.length, 0, '没有构建工具时不能起进程')
  })

  await check('★ 票 11：假构建端口驱动一次成功的普通 Play（classpath / 编译都经端口）', async () => {
    const calls = { projectModel: 0, classpath: 0, compile: 0, unitForFile: 0 }
    const fakePort = {
      async projectModel() {
        calls.projectModel += 1
        return {
          units: [
            { id: 'fake:order-service', dir: 'order-service', name: 'order-service', kind: 'module', sourceRoots: [], outputDirs: [], resourceDirs: [] },
          ],
          warnings: [],
        }
      },
      async unitForFile() {
        calls.unitForFile += 1
        return undefined
      },
      async classpath() {
        calls.classpath += 1
        return { entries: ['/fake-lib/fake.jar'], systemEntries: [], warnings: [] }
      },
      async compile() {
        calls.compile += 1
        return { ok: true, ms: 4, initialLog: 'Before launch: fake build\n' }
      },
    }
    const fake = fakeHost()
    const loop = new JvmDevLoop({ context: { root: workspace, host: fake.host, build: fakePort } })
    const prepared = await loop.prepare(request)
    assert.deepEqual(prepared.classpathEntries, ['/fake-lib/fake.jar'], '计划里的 classpath 必须来自端口')
    assert.ok(calls.classpath >= 1, 'prepare 必须调用端口 classpath')
    const result = await loop.startPlain(request, {})
    assert.equal(result.ok, true, result.reason)
    assert.ok(calls.compile >= 1, '启动前编译必须经端口')
    assert.equal(fake.runs.length, 1, '普通 Play 仍然起一条进程')
    const argfile = fake.runs[0].request.argv[1].slice(1)
    const text = await readFile(argfile, 'utf8')
    assert.match(text, /\/fake-lib\/fake\.jar/u, 'argfile 的 classpath 来自端口')
    assert.match(fake.runs[0].request.initialLog ?? '', /Before launch: fake build/u, '端口给的 initialLog 原样进启动请求')
  })

  await check('★ classpath 解析失败的计划不进缓存：环境修好后下一次必须重算（真机：修了却还报 NoClassDefFound）', async () => {
    const calls = { classpath: 0 }
    /** true = 模拟构建工具解析错了（classpath 命令直接失败）。 */
    let broken = true
    const fakePort = {
      async projectModel() {
        return {
          units: [
            { id: 'fake:order-service', dir: 'order-service', name: 'order-service', kind: 'module', sourceRoots: [], outputDirs: [], resourceDirs: [] },
          ],
          warnings: [],
        }
      },
      async unitForFile() {
        return undefined
      },
      async classpath() {
        calls.classpath += 1
        if (broken) {
          return {
            entries: [],
            systemEntries: [],
            warnings: [{ code: 'maven-classpath', message: "'gradle.bat' is not recognized as a command" }],
          }
        }
        return { entries: ['/fake-lib/fake.jar'], systemEntries: [], warnings: [] }
      },
      async compile() {
        return { ok: true, ms: 1 }
      },
    }
    const call = {
      build: fakePort,
      context: {
        root: workspace,
        platform: process.platform,
        env: {},
        toolchain: { async resolve() { return undefined }, async candidates() { return [] } },
        signal: new AbortController().signal,
        log: () => undefined,
      },
      toolchain: TOOLCHAIN,
      settings: settings(),
    }
    const fake = fakeHost()
    const loop = new JvmDevLoop({ context: { root: workspace, host: fake.host, build: fakePort } })

    const failed = await loop.cachedPlan(request, call)
    assert.ok(
      failed.warnings.some((warning) => warning.code === 'maven-classpath'),
      '先拿到一份 classpath 解析失败的计划',
    )
    assert.equal(calls.classpath, 1)

    // 用户修好环境（构建工具对了 / 仓库装好了）：同一个 key 必须重算，不能吃旧计划。
    broken = false
    const fixed = await loop.cachedPlan(request, call)
    // 端口条目会按平台归一（Windows 上是 \fake-lib\fake.jar），这里只看"进来了"。
    assert.equal(fixed.classpathEntries.length, 1, '修好之后必须拿到新计划')
    assert.match(fixed.classpathEntries[0], /fake\.jar$/u)
    assert.equal(calls.classpath, 2, '失败的计划不能缓存，下一次必须重算')

    // 成功计划仍然按 TTL 复用（别把缓存整个废掉）。
    const reused = await loop.cachedPlan(request, call)
    assert.equal(reused.classpathEntries.length, 1)
    assert.equal(calls.classpath, 2, '成功计划仍然命中缓存')
  })

  await check('★ 计划缓存：仓库被 `mvn install` 重写后必须重算（真机：9:17 的清单让 vertx 整块消失，9:24 install 后点运行仍是旧计划）', async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), 'dsh-lang-java-reactor-repo-'))
    // 条目必须是真实文件：计划缓存只记录"存在的文件"的状态。
    const componentJar = path.join(repo, 'ruoyi-component-5.3.1.jar')
    const vertxJar = path.join(repo, 'vertx-core-4.5.13.jar')
    await writeFile(componentJar, 'installed before the pom change')
    await writeFile(vertxJar, 'installed with the new dependency')

    const calls = { classpath: 0 }
    /** true = 仓库里兄弟模块的 POM 还是旧的：它的新依赖（vertx）解析不出来。 */
    let stale = true
    const fakePort = {
      async projectModel() {
        return {
          units: [
            { id: 'fake:order-service', dir: 'order-service', name: 'order-service', kind: 'module', sourceRoots: [], outputDirs: [], resourceDirs: [] },
          ],
          warnings: [],
        }
      },
      async unitForFile() {
        return undefined
      },
      async classpath() {
        calls.classpath += 1
        return {
          entries: stale ? [componentJar] : [componentJar, vertxJar],
          systemEntries: [],
          warnings: [],
        }
      },
      async compile() {
        return { ok: true, ms: 1 }
      },
    }
    const call = {
      build: fakePort,
      context: {
        root: workspace,
        platform: process.platform,
        env: {},
        toolchain: { async resolve() { return undefined }, async candidates() { return [] } },
        signal: new AbortController().signal,
        log: () => undefined,
      },
      toolchain: TOOLCHAIN,
      settings: settings(),
    }
    const fake = fakeHost()
    const loop = new JvmDevLoop({ context: { root: workspace, host: fake.host, build: fakePort } })

    try {
      const first = await loop.cachedPlan(request, call)
      assert.equal(first.classpathEntries.length, 1)
      assert.equal(calls.classpath, 1)

      // 什么都没动：TTL 之内照旧复用（别把计划缓存整个废掉）。
      await loop.cachedPlan(request, call)
      assert.equal(calls.classpath, 1, 'classpath 文件没变时计划照旧复用')

      // 用户 `mvn install`：仓库里的 reactor jar 被重写，兄弟模块的新依赖这时才进得来。
      await writeFile(componentJar, 'installed after the pom change')
      await utimes(componentJar, new Date(), new Date())
      stale = false

      const fresh = await loop.cachedPlan(request, call)
      assert.equal(calls.classpath, 2, 'install 重写仓库 jar 之后必须重算，不能吃旧计划')
      assert.equal(fresh.classpathEntries.length, 2, '重算之后兄弟模块的依赖（vertx 那类）必须回到 classpath')
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  // ──────────────── 票 04：热更新作为「挂在 run 上的能力」（attach / detach / 双轨 / 隔离） ────────────────

  /** 等条件成立（`DevSession.start()` 挂 watcher 是异步的）。 */
  const waitFor = async (predicate, message) => {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (predicate()) return
      await sleep(10)
    }
    assert.ok(predicate(), message)
  }
  /** 还挂着的 watcher 数（fake 的 watch 记输入、close 往同一个数组推 `{closed:true}`）。 */
  const openWatchers = (fake) => {
    const opened = fake.watches.filter((entry) => Array.isArray(entry.paths)).length
    const closed = fake.watches.filter((entry) => entry.closed === true).length
    return opened - closed
  }
  /**
   * 票 06：fake `jcmd <pid> VM.start_java_debugging` 的成功输出。
   * @param entry - 捕获的 spawn。
   * @param port - jcmd 报回来的实际端口。
   * @returns jcmd 结果；不是这条命令时 undefined。
   */
  const jdwpStartedOutput = (entry, port = 5005) => {
    if (!entry.argv.includes('VM.start_java_debugging')) return undefined
    return {
      code: 0,
      out: `4242:\nDebugging has been started.\nTransport : dt_socket\nAddress : 127.0.0.1:${port}\n`,
    }
  }
  /**
   * 假编译：编译那条 spawn 产出一个 `.class`，让会话的 class 快照 diff 非空
   * （否则决策会落到 resources → 整进程重启，测不到 JDI 热替换）。
   * 票 06：同时应答 `jcmd VM.start_java_debugging`（预装 JDWP 的开启步骤）。
   */
  const writeCompiledClass = async (entry) => {
    const jdwp = jdwpStartedOutput(entry)
    if (jdwp !== undefined) return jdwp
    if (entry.argv.includes('compile')) {
      const classes = path.join(workspace, 'order-service', 'target', 'classes', 'com', 'shop')
      const { mkdirSync, writeFileSync } = requireSyncFs()
      mkdirSync(classes, { recursive: true })
      writeFileSync(path.join(classes, 'A.class'), `compiled-${String(Date.now())}-${String(Math.random())}`)
    }
    return { code: 0 }
  }

  await check('★ 票 04：attach 挂到普通 run 上（不 spawn 进程）；reload 走 JDI；detach 只摘 watcher、不杀进程', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const handle = fakeHandle({ runId: 'run_plain_1' })
    const fake = fakeHost({ onSpawn: writeCompiledClass, startRunResult: { ok: true, handle } })
    const redefines = []
    const loop = loopOf(fake, {
      reloadPorts: {
        redefine: async () => {
          redefines.push('redefine')
          return { ok: true, count: 1 }
        },
      },
    })
    const began = await loop.startPlain(request, { configId: 'cfg_order' })
    assert.equal(began.ok, true, began.reason)
    assert.equal(began.runId, 'run_plain_1')
    const prepared = await loop.prepare(request)

    const attached = await loop.attach('run_plain_1', handle, prepared, { configId: 'cfg_order' })
    assert.equal(attached.ok, true, attached.reason)
    assert.equal(attached.state?.runId, 'run_plain_1')
    // 票 06：attach 必须先开启"预装但未监听"的 JDWP，再建会话。
    assert.ok(
      fake.spawns.some((spawn) => spawn.argv.includes('VM.start_java_debugging')),
      'attach 必须执行 jcmd VM.start_java_debugging',
    )
    assert.equal(attached.state?.debugEndpoint?.port, 5005, '会话端口来自 jcmd 报回的实际地址')
    await waitFor(() => openWatchers(fake) === 1, 'attach 必须挂上源码 watcher')
    assert.equal(fake.runs.length, 1, 'attach 不能再 spawn 进程')

    const reloaded = await loop.reload('run_plain_1')
    assert.equal(reloaded.ok, true, reloaded.reason)
    assert.deepEqual(redefines, ['redefine'], '方法体变化必须走 JDI 热替换')
    assert.equal(reloaded.state?.lastReload?.kind, 'hot-reloaded')

    const again = await loop.attach('run_plain_1', handle, prepared)
    assert.equal(again.ok, false, '重复 attach 要被拒绝')
    assert.match(again.reason, /already attached/u)

    const detached = loop.detach('run_plain_1')
    assert.equal(detached.ok, true, detached.reason)
    assert.equal(handle.stopped.length, 0, 'detach 不能杀进程')
    assert.equal(handle.live, true, 'detach 后进程仍在跑')
    assert.equal(loop.stateOf('run_plain_1'), undefined)
    assert.equal(openWatchers(fake), 0, 'detach 必须摘掉 watcher')
    assert.match(handle.patches.at(-1)?.message ?? '', /Hot reload is off/u)

    // 随时可以再开：detach 不销毁 run 的启动留档。
    const reopened = await loop.attach('run_plain_1', handle, prepared, { configId: 'cfg_order' })
    assert.equal(reopened.ok, true, reopened.reason)
    await waitFor(() => openWatchers(fake) === 1, '再次 attach 必须重新挂上 watcher')
    assert.equal((await loop.reload('run_plain_1')).ok, true)
    assert.equal(handle.stopped.length, 0)
  })

  await check('★ 票 06：attach 拿不到 pid → 明确拒绝（不 spawn jcmd、不挂 watcher、不假装开启）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const handle = fakeHandle({ runId: 'run_no_pid', pid: undefined })
    const fake = fakeHost({ onSpawn: writeCompiledClass, startRunResult: { ok: true, handle } })
    const loop = loopOf(fake)
    assert.equal((await loop.startPlain(request, {})).ok, true)
    const prepared = await loop.prepare(request)

    const attached = await loop.attach('run_no_pid', handle, prepared)
    assert.equal(attached.ok, false, '没有 pid 时不能假装开启热更新')
    assert.equal(attached.code, 'missing-pid')
    assert.match(attached.reason, /pid/u, '失败原因要能直接显示在状态条上')
    assert.match(attached.reason, /jcmd/u, '要说明缺的是哪一步（jcmd 需要 pid）')
    assert.equal(
      fake.spawns.some((spawn) => spawn.argv.includes('VM.start_java_debugging')),
      false,
      '没有 pid 时不该去 spawn 一条注定失败的 jcmd',
    )
    assert.equal(openWatchers(fake), 0, '被拒绝时不能挂 watcher')
    assert.equal(loop.stateOf('run_no_pid'), undefined, '失败不能留下"已开启"状态')
    assert.equal(handle.stopped.length, 0, '被拒绝不能杀进程')
  })

  await check('★★ 票 08：pid 反查兜底（主类 + 唯一 JDWP 端口）—— raw java 启动没有 pid 探测壳时仍能 attach', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const handle = fakeHandle({ runId: 'run_lookup_pid', pid: undefined })
    const fake = fakeHost({
      startRunResult: { ok: true, handle },
      onSpawn: async (entry) => {
        const command = entry.argv.join(' ')
        if (entry.argv.includes('-l')) return { code: 0, out: '777 com.shop.A\n888 com.other.B\n' }
        if (entry.argv.includes('VM.command_line')) {
          return {
            code: 0,
            out: `777:\nVM Arguments:\njvm_args: -agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:5005,onjcmd=y \njava_command: com.shop.A\n`,
          }
        }
        if (command.includes('VM.start_java_debugging')) return jdwpStartedOutput(entry, 5005)
        return writeCompiledClass(entry)
      },
    })
    const loop = loopOf(fake)
    assert.equal((await loop.startPlain(request, {})).ok, true)
    const prepared = await loop.prepare(request)

    // 没传 handle.pid 也没传 options.pid：只有宿主明确 allowPidLookup 才反查。
    const attached = await loop.attach('run_lookup_pid', handle, prepared, { allowPidLookup: true })
    assert.equal(attached.ok, true, attached.reason)
    const started = fake.spawns.find((spawn) => spawn.argv.includes('VM.start_java_debugging'))
    assert.ok(started !== undefined, '反查到 pid 后要照常开启预装 JDWP')
    assert.ok(started.argv.includes('777'), 'jcmd 必须打到反查出来的 pid（不是另一条同主类的 JVM）')
  })

  await check('★ 票 06：jcmd 开启 JDWP 失败 → attach 返回可读原因（进程仍在跑、不建会话）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const handle = fakeHandle({ runId: 'run_jdwp_fail' })
    const fake = fakeHost({
      startRunResult: { ok: true, handle },
      onSpawn: async (entry) => {
        // 真实形态：exit code 仍是 0，但文本里说失败 —— 必须解析文本。
        if (entry.argv.includes('VM.start_java_debugging')) {
          return { code: 0, out: '4242:\nDebugging has not been started: Could not find jdwp agent.\n' }
        }
        return writeCompiledClass(entry)
      },
    })
    const loop = loopOf(fake)
    assert.equal((await loop.startPlain(request, {})).ok, true)
    const prepared = await loop.prepare(request)

    const attached = await loop.attach('run_jdwp_fail', handle, prepared)
    assert.equal(attached.ok, false, 'JDWP 没起来就不能说"已开启"')
    assert.equal(attached.code, 'jdwp-not-loaded')
    assert.match(attached.reason, /JDWP/u)
    assert.match(attached.reason, /onjcmd/u, '失败信息要给出可行的启动形态')
    assert.match(attached.reason, /still running/u, '要告诉用户进程没被杀')
    assert.equal(openWatchers(fake), 0, '失败时不能挂 watcher')
    assert.equal(loop.stateOf('run_jdwp_fail'), undefined)
    assert.equal(handle.live, true, '挂载失败不影响用户进程')
    assert.equal(handle.stopped.length, 0)
  })

  await check('★ 票 06：attach 用 jcmd 报回的**实际端口**建会话；与计划端口不一致要留 warning', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const handle = fakeHandle({ runId: 'run_port_actual' })
    const fake = fakeHost({
      startRunResult: { ok: true, handle },
      onSpawn: async (entry) => {
        if (entry.argv.includes('VM.start_java_debugging')) return jdwpStartedOutput(entry, 5011)
        return writeCompiledClass(entry)
      },
    })
    const loop = loopOf(fake)
    assert.equal((await loop.startPlain(request, {})).ok, true)
    const prepared = await loop.prepare(request)
    assert.equal(prepared.debugPort, 5005, '计划端口来自 devJdwpPort（fake findFreePort 原样返回）')

    const attached = await loop.attach('run_port_actual', handle, prepared)
    assert.equal(attached.ok, true, attached.reason)
    assert.equal(attached.state?.debugEndpoint?.port, 5011, '端口必须取 jcmd 报回的实际地址')
    assert.equal(loop.stateOf('run_port_actual')?.debugEndpoint?.port, 5011)
    assert.ok(
      (attached.state?.warnings ?? []).some((warning) => warning.code === 'jdwp-port-mismatch'),
      '计划端口与实际不一致必须可见（不能静默）',
    )
  })

  await check('★ 票 04：attach 的 plan 与 run 启动身份不一致 → 拒绝并说明是哪一项变了', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const handle = fakeHandle({ runId: 'run_identity' })
    const fake = fakeHost({ onSpawn: writeCompiledClass, startRunResult: { ok: true, handle } })
    const loop = loopOf(fake)
    assert.equal((await loop.startPlain(request, {})).ok, true)
    const prepared = await loop.prepare(request)

    const wrongClass = await loop.attach('run_identity', handle, { ...prepared, mainClass: 'com.shop.Other' })
    assert.equal(wrongClass.ok, false)
    assert.match(wrongClass.reason, /main class/u)
    const wrongLabel = await loop.attach('run_identity', handle, { ...prepared, label: 'Other' })
    assert.match(wrongLabel.reason, /label/u)
    const wrongModule = await loop.attach('run_identity', handle, { ...prepared, bootModule: 'billing-service' })
    assert.match(wrongModule.reason, /module/u)
    assert.equal(openWatchers(fake), 0, '被拒绝时不能挂 watcher')
    assert.equal(fake.runs.length, 1, '被拒绝时不能起进程')

    const unknownRun = await loop.attach('run_not_launched_here', fakeHandle({ runId: 'run_not_launched_here' }), prepared)
    assert.equal(unknownRun.ok, false)
    assert.match(unknownRun.reason, /not started by this dev loop/u)

    const wrongHandle = await loop.attach('run_identity', fakeHandle({ runId: 'run_other' }), prepared)
    assert.match(wrongHandle.reason, /belongs to run run_other/u)
  })

  // ───────────── 宿主重启接管：没有启动留档时用落盘身份证据重建（不猜、不硬挂） ─────────────

  /**
   * 落盘启动身份证据 = `RunRecord.dev` 的身份字段 + `RunRecord.argv`。
   * @param overrides - 覆盖项（构造"身份不一致"用）。
   */
  const adoptEvidence = (overrides = {}) => ({
    bootModule: request.module,
    mainClass: request.entryPoint,
    label: request.label,
    argv: ['/jdks/21/bin/java', '@/tmp/dsh-devtools-dev/plain-old/args'],
    debugEndpoint: { transport: 'tcp', host: '127.0.0.1', port: 5005 },
    ...overrides,
  })

  await check('★ 宿主重启：没有启动留档 + 落盘身份一致 → 重建留档并 attach（不 spawn 进程）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const handle = fakeHandle({ runId: 'run_restarted' })
    const fake = fakeHost({ onSpawn: writeCompiledClass, startRunResult: { ok: true, handle } })
    const loop = loopOf(fake)
    const prepared = await loop.prepare(request)
    // 全新 loop = 宿主重启后的内存状态：启动留档表是空的。
    const attached = await loop.attach('run_restarted', handle, prepared, { adopt: adoptEvidence() })
    assert.equal(attached.ok, true, attached.reason)
    assert.equal(attached.state?.runId, 'run_restarted')
    assert.ok(
      fake.spawns.some((spawn) => spawn.argv.includes('VM.start_java_debugging')),
      '接管后照常开启预装 JDWP',
    )
    assert.equal(attached.state?.debugEndpoint?.port, 5005)
    await waitFor(() => openWatchers(fake) === 1, '接管后要挂上 watcher')
    assert.equal(fake.runs.length, 0, 'attach 不能 spawn 进程')
    assert.equal(handle.stopped.length, 0)
    // 留档已重建：关掉再开仍走正常路径（这次不需要证据）。
    assert.equal(loop.detach('run_restarted').ok, true)
    const reopened = await loop.attach('run_restarted', handle, prepared)
    assert.equal(reopened.ok, true, reopened.reason)
    await waitFor(() => openWatchers(fake) === 1, '重建的留档要能再次 attach')
    assert.equal(loop.detach('run_restarted').ok, true)
    assert.equal(handle.stopped.length, 0, '接管 / 关闭热更新都不能杀进程')
  })

  await check('★ 宿主重启：身份不一致 → 拒绝并列出差异（module/主类/label/java/argv/JDWP 端口）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const handle = fakeHandle({ runId: 'run_restart_mismatch' })
    const fake = fakeHost({ onSpawn: writeCompiledClass, startRunResult: { ok: true, handle } })
    const loop = loopOf(fake)
    const prepared = await loop.prepare(request)

    const wrongModule = await loop.attach('run_restart_mismatch', handle, prepared, {
      adopt: adoptEvidence({ bootModule: 'billing-service' }),
    })
    assert.equal(wrongModule.ok, false)
    assert.equal(wrongModule.code, 'launch-identity-mismatch', '拒绝要给稳定失败码')
    assert.match(wrongModule.reason, /module "billing-service" → "order-service"/u, '要说明差异的两侧值')

    const wrongMain = await loop.attach('run_restart_mismatch', handle, prepared, {
      adopt: adoptEvidence({ mainClass: 'com.shop.Other' }),
    })
    assert.match(wrongMain.reason, /main class "com\.shop\.Other" → "com\.shop\.A"/u)

    const wrongLabel = await loop.attach('run_restart_mismatch', handle, prepared, {
      adopt: adoptEvidence({ label: 'Other' }),
    })
    assert.match(wrongLabel.reason, /label/u)

    // 宿主重启后换了 JDK：argv 里的 java 可执行文件与当前计划不同 → 拒绝（不拿新工具链硬挂）。
    const wrongJava = await loop.attach('run_restart_mismatch', handle, prepared, {
      adopt: adoptEvidence({ argv: ['/jdks/17/bin/java', '@/tmp/args'] }),
    })
    assert.match(wrongJava.reason, /java executable "\/jdks\/17\/bin\/java" → "\/jdks\/21\/bin\/java"/u)

    /*
     * 不支持 @argfile 的兜底形态：主类与 JDWP 端口直接出现在 argv 里，必须一起核对。
     */
    const inline = [
      '/jdks/21/bin/java',
      '-Dspring.devtools.restart.enabled=false',
      onjcmdJdwpArg(5005),
      '-cp',
      '/w/order-service/target/classes',
      'com.shop.A',
    ]
    const wrongArgvMain = await loop.attach('run_restart_mismatch', handle, prepared, {
      adopt: adoptEvidence({ argv: [...inline.slice(0, -1), 'com.shop.B'] }),
    })
    assert.match(wrongArgvMain.reason, /argv main class "com\.shop\.B" → "com\.shop\.A"/u)
    const wrongArgvPort = await loop.attach('run_restart_mismatch', handle, prepared, {
      adopt: adoptEvidence({ argv: inline, debugEndpoint: { transport: 'tcp', host: '127.0.0.1', port: 5011 } }),
    })
    assert.match(wrongArgvPort.reason, /argv JDWP port "5005" → "5011"/u)

    // 不传证据时保持旧行为：没有留档一律拒绝（接管必须显式 opt-in）。
    const noEvidence = await loop.attach('run_restart_mismatch', handle, prepared)
    assert.equal(noEvidence.ok, false)
    assert.match(noEvidence.reason, /not started by this dev loop/u)

    assert.equal(openWatchers(fake), 0, '被拒绝时不能挂 watcher')
    assert.equal(fake.runs.length, 0, '被拒绝时不能起进程')
    assert.equal(handle.stopped.length, 0, '被拒绝不能杀进程')
    assert.equal(loop.stateOf('run_restart_mismatch'), undefined, '失败不能留下"已开启"状态')
  })

  await check('★ 宿主重启：证据不完整（缺 argv）→ 拒绝，不拿猜的身份硬挂', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const handle = fakeHandle({ runId: 'run_restart_incomplete' })
    const fake = fakeHost({ onSpawn: writeCompiledClass, startRunResult: { ok: true, handle } })
    const loop = loopOf(fake)
    const prepared = await loop.prepare(request)
    const incomplete = await loop.attach('run_restart_incomplete', handle, prepared, {
      adopt: adoptEvidence({ argv: [] }),
    })
    assert.equal(incomplete.ok, false)
    assert.equal(incomplete.code, 'launch-identity-mismatch')
    assert.match(incomplete.reason, /incomplete/u)
    assert.match(incomplete.reason, /argv/u)
    assert.equal(openWatchers(fake), 0)
    assert.equal(loop.stateOf('run_restart_incomplete'), undefined)
  })

  await check('★ 票 04：run 启动后换了工具链（JDK/Maven）→ attach 拒绝，提示重启 run', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    // 可变副本：模拟"启动之后项目 JDK 被改了"，run 里仍是旧工具链编译/运行的产物。
    const toolchain = { ...TOOLCHAIN, env: { ...TOOLCHAIN.env } }
    const handle = fakeHandle({ runId: 'run_toolchain' })
    const fake = fakeHost({ toolchain, onSpawn: writeCompiledClass, startRunResult: { ok: true, handle } })
    const loop = loopOf(fake)
    assert.equal((await loop.startPlain(request, {})).ok, true)
    const prepared = await loop.prepare(request)
    toolchain.env.JAVA_HOME = '/jdks/17'
    toolchain.env.PATH = '/jdks/17/bin:/opt/maven/bin:/usr/bin'
    const rejected = await loop.attach('run_toolchain', handle, prepared)
    assert.equal(rejected.ok, false)
    assert.match(rejected.reason, /toolchain/u)
    assert.match(rejected.reason, /restart the run/iu)
  })

  await check('★ 票 04 双轨：旧 devStart 会话与 attach 会话并存；stop 仍只停旧路径进程', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const legacyHandle = fakeHandle({ runId: 'run_dev_legacy' })
    const plainHandle = fakeHandle({ runId: 'run_plain_dual' })
    const fake = fakeHost({
      onSpawn: writeCompiledClass,
      startRunResult: (_launchRequest, count) => ({ ok: true, handle: count === 1 ? legacyHandle : plainHandle }),
    })
    const loop = loopOf(fake)
    const dev = await loop.start(request)
    assert.equal(dev.ok, true, dev.reason)
    assert.equal(dev.runId, 'run_dev_legacy')
    assert.equal((await loop.startPlain(request, { configId: 'cfg_dual' })).ok, true)
    const prepared = await loop.prepare(request)
    const attached = await loop.attach('run_plain_dual', plainHandle, prepared, { configId: 'cfg_dual' })
    assert.equal(attached.ok, true, attached.reason)
    await waitFor(() => openWatchers(fake) === 2, '两条会话各自挂 watcher')

    assert.equal(loop.state()?.runId, 'run_dev_legacy', '旧 state() 仍返回 devStart 的会话')
    assert.equal(loop.stateOf('run_plain_dual')?.runId, 'run_plain_dual')

    const stopped = await loop.stop()
    assert.equal(stopped.ok, true)
    assert.equal(legacyHandle.stopped.length, 1, '旧 stop 语义：停 devStart 的进程')
    assert.equal(plainHandle.stopped.length, 0, 'stop 不能碰 attach 的 run 进程')
    assert.equal(loop.stateOf('run_plain_dual')?.runId, 'run_plain_dual')
    // 旧会话没了、只剩一条 attach 会话时，旧端点仍能读到状态（阶段 2 过渡）。
    assert.equal(loop.state()?.runId, 'run_plain_dual')
    assert.equal(loop.detach('run_plain_dual').ok, true)
    assert.equal(plainHandle.stopped.length, 0)
    assert.equal(loop.state(), null)
  })

  await check('★ 票 04 双轨：旧 devStart 的结构变化重启仍走原请求（label 仍是 dev:）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const first = fakeHandle({ runId: 'run_legacy_1' })
    const second = fakeHandle({
      runId: 'run_legacy_2',
      readLogs: (offset) => ({ text: 'Started OrderServiceApplication in 1.0 seconds', cursor: offset + 44, lossy: false }),
    })
    const fake = fakeHost({
      onSpawn: writeCompiledClass,
      startRunResult: (_launchRequest, count) => ({ ok: true, handle: count === 1 ? first : second }),
    })
    const loop = loopOf(fake, {
      reloadPorts: { redefine: async () => ({ ok: false, count: 1, error: 'structural change' }) },
    })
    assert.equal((await loop.start(request)).ok, true)
    await waitFor(() => openWatchers(fake) === 1, 'devStart 必须挂 watcher')
    const reloaded = await loop.reload()
    assert.equal(reloaded.ok, true, reloaded.reason)
    assert.equal(fake.runs.length, 2, '结构变化必须重新起一条进程')
    assert.equal(fake.runs[1].request.label, `dev: ${request.label}`, '旧路径重启沿用原启动请求')
    assert.equal('configId' in fake.runs[1].request, false, '旧路径没传 configId：行为不变')
    assert.equal(first.stopped.length, 1, '重启前停旧进程')
    assert.equal(loop.state()?.runId, 'run_legacy_2', '旧 state() 跟着新 runId（会话已重新绑定）')
    assert.equal(second.patches.at(-1)?.runId, 'run_legacy_2')
    assert.equal((await loop.stop()).ok, true)
  })

  await check('★ 票 04：同一工作区两个 java run 各自独立（plan 不串台、开关互不影响）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const handleA = fakeHandle({ runId: 'run_iso_a' })
    const handleB = fakeHandle({ runId: 'run_iso_b' })
    const fake = fakeHost({
      onSpawn: writeCompiledClass,
      startRunResult: (_launchRequest, count) => ({ ok: true, handle: count === 1 ? handleA : handleB }),
    })
    const redefines = []
    const loop = loopOf(fake, {
      reloadPorts: {
        redefine: async () => {
          redefines.push('redefine')
          return { ok: true, count: 1 }
        },
      },
    })
    const requestA = { ...request, label: 'OrderA', entryPoint: 'com.shop.A' }
    const requestB = { ...request, label: 'OrderB', entryPoint: 'com.shop.B' }
    assert.equal((await loop.startPlain(requestA, {})).ok, true)
    assert.equal((await loop.startPlain(requestB, {})).ok, true)
    const planA = await loop.prepare(requestA)
    const planB = await loop.prepare(requestB)

    assert.equal((await loop.attach('run_iso_a', handleA, planA)).ok, true)
    // 用 A 的计划挂 B：必须拒绝，不能把 A 的身份/监听串到 B 上。
    const crossed = await loop.attach('run_iso_b', handleB, planA)
    assert.equal(crossed.ok, false)
    assert.match(crossed.reason, /main class|label|module/u)
    assert.equal((await loop.attach('run_iso_b', handleB, planB)).ok, true)
    await waitFor(() => openWatchers(fake) === 2, '两条 run 各自挂 watcher')

    assert.equal((await loop.reload('run_iso_a')).ok, true)
    assert.equal((await loop.reload('run_iso_b')).ok, true)
    assert.deepEqual(redefines, ['redefine', 'redefine'], '按 runId 各自走自己的会话')

    assert.equal(loop.detach('run_iso_a').ok, true)
    assert.equal(loop.stateOf('run_iso_a'), undefined, 'A 关了不能把 B 也算进去')
    assert.equal(loop.stateOf('run_iso_b')?.runId, 'run_iso_b')
    assert.equal(openWatchers(fake), 1, '只摘 A 的 watcher')
    assert.equal(handleA.stopped.length, 0)
    assert.equal(handleB.stopped.length, 0)
    const detachedReload = await loop.reload('run_iso_a')
    assert.equal(detachedReload.ok, false)
    assert.match(detachedReload.reason, /not attached/u)
    assert.equal((await loop.reload('run_iso_b')).ok, true, 'B 仍能热更新')
  })

  await check('★ 票 04：普通运行 attach 会话遇到结构变化 → 明确拒绝（不重新 launch、pid 不变、进程仍活）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const handle = fakeHandle({ runId: 'run_refuse_structure' })
    const fake = fakeHost({ onSpawn: writeCompiledClass, startRunResult: { ok: true, handle } })
    const loop = loopOf(fake, {
      reloadPorts: {
        redefine: async () => ({
          ok: false,
          count: 1,
          code: 'vm-rejected',
          error: 'java.lang.UnsupportedOperationException: attempted to change the schema',
        }),
      },
    })
    assert.equal((await loop.startPlain(request, { configId: 'cfg_refuse' })).ok, true)
    const prepared = await loop.prepare(request)
    const attached = await loop.attach('run_refuse_structure', handle, prepared, { configId: 'cfg_refuse' })
    assert.equal(attached.ok, true, attached.reason)
    await waitFor(() => openWatchers(fake) === 1, 'attach 必须挂 watcher')

    const reloaded = await loop.reload('run_refuse_structure')
    assert.equal(reloaded.ok, false, '结构变化不能假装热替换成功')
    assert.equal(fake.runs.length, 1, 'attach 会话不许再起替代进程（旧 relaunch 路径已退役）')
    assert.equal(handle.stopped.length, 0, '拒绝不能杀进程')
    assert.equal(handle.live, true, '进程必须仍然活着')
    const state = loop.stateOf('run_refuse_structure')
    assert.ok(state !== undefined, '拒绝后会话仍挂着（下次保存还能再试）')
    assert.equal(state.phase, 'failed', '拒绝必须是可见的失败态，不能停在 watching')
    assert.equal(state.lastReload?.kind, 'failed')
    // ★ 宿主诊断是英文（客户端按 code 本地化）；拒绝的稳定 code 要带到客户端。
    assert.match(state.lastReload?.reason ?? '', /not started in debug mode/u)
    assert.equal(state.lastReload?.code, 'not-hot-swappable', '拒绝要带稳定分类 code（客户端据此本地化）')
    assert.match(state.message ?? '', /Rerun this instance/u)
    const codes = state.warnings.map((warning) => warning.code)
    assert.ok(codes.includes('hot-reload-vm-rejected'), `redefine 失败要按分类留 warning：${JSON.stringify(codes)}`)
    assert.ok(
      codes.includes('hot-reload-not-hot-swappable'),
      `拒绝本身要留一条可见 warning（不是只写进状态对象）：${JSON.stringify(codes)}`,
    )
    // 拒绝之后关闭热更新仍然只摘 watcher：run 记录与进程都还在。
    assert.equal(loop.detach('run_refuse_structure').ok, true)
    assert.equal(handle.stopped.length, 0, 'detach 仍不杀进程')
  })

  await check('★ 资源变化（没有类变化）+ 不能重启的 attach 实例 → 只留一条提示，工具栏仍是「开」', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const resources = resourcesDir(workspace, request.module)
    await rm(resources, { recursive: true, force: true })
    const handle = fakeHandle({ runId: 'run_resource_notice' })
    /*
     * 编译成功、只写了一个资源文件（没有 `.class` 变化）。
     *
     * 旧实现把"0 个类变化"一律当成资源变化拒绝，于是这条普通 run 的 attach
     * 会话落成 failed「热更新：失败」。资源变化本来就不该是失败：它只需要重跑，
     * 工具栏必须保持「开」。
     */
    const fake = fakeHost({
      onSpawn: async (entry) => {
        const jdwp = jdwpStartedOutput(entry)
        if (jdwp !== undefined) return jdwp
        if (entry.argv.includes('compile')) {
          const { mkdirSync, writeFileSync } = requireSyncFs()
          mkdirSync(resources, { recursive: true })
          writeFileSync(
            path.join(resources, 'application.yml'),
            `server:\n  port: 8080\n# ${String(Math.random())}\n`,
          )
        }
        writeMavenOutputs(entry)
        return { code: 0 }
      },
      startRunResult: { ok: true, handle },
    })
    const loop = loopOf(fake)
    const began = await loop.startPlain(request, { configId: 'cfg_resource_notice' })
    assert.equal(began.ok, true, began.reason)
    const prepared = await loop.prepare(request)
    const attached = await loop.attach('run_resource_notice', handle, prepared, { configId: 'cfg_resource_notice' })
    assert.equal(attached.ok, true, attached.reason)
    await waitFor(() => openWatchers(fake) === 1, 'attach 必须挂 watcher')

    const reloaded = await loop.reload('run_resource_notice')
    assert.equal(reloaded.ok, true, '资源变化不是热更新失败：重载结果不能是失败')
    assert.equal(fake.runs.length, 1, '资源变化也不许起替代进程')
    assert.equal(handle.stopped.length, 0, '进程保持运行')
    const state = loop.stateOf('run_resource_notice')
    assert.equal(state?.phase, 'watching', '工具栏必须保持「开」，不能因为资源变化变红')
    assert.equal(state?.lastReload, undefined, '不能写 failed 的 lastReload')
    const notices = (state?.warnings ?? []).filter((warning) => warning.code === 'hot-reload-resource-needs-restart')
    assert.equal(notices.length, 1, `资源变化恰好一条提示：${JSON.stringify(state?.warnings ?? [])}`)
    // 计划自带的 warning（devtools-missing 等）之外，资源变化只准新增这一条。
    const initialWarningCount = (attached.state?.warnings ?? []).length
    assert.equal(
      (state?.warnings ?? []).length,
      initialWarningCount + 1,
      `资源变化只新增这一条提示，不许刷别的 warning：${JSON.stringify(state?.warnings ?? [])}`,
    )
    assert.match(notices[0].message, /resource files/u, '要说清是资源变化（宿主诊断统一英文）')
    assert.match(notices[0].message, /rerun/u, '要告诉用户重跑这条实例才能生效')
    assert.equal(
      (state?.warnings ?? []).some((warning) => warning.code === 'hot-reload-not-hot-swappable'),
      false,
      '资源变化不再落成终态拒绝（那会让工具栏变红）',
    )
    // 再保存一次资源：同一句提示去重，不刷第二行。
    const again = await loop.reload('run_resource_notice')
    assert.equal(again.ok, true)
    const repeated = loop.stateOf('run_resource_notice')
    assert.equal(repeated?.phase, 'watching')
    assert.equal(
      (repeated?.warnings ?? []).filter((warning) => warning.code === 'hot-reload-resource-needs-restart').length,
      1,
      '反复保存资源不重复刷提示',
    )
  })

  await check('★ 空保存（类 / 资源都没变）→ 完全静默：不决策、不 warning、不写 lastReload', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const calls = []
    // 编译成功但什么都没产出（没有 .class 变化、也没碰资源）→ 空保存。
    const fake = fakeHost({ onSpawn: async () => ({ code: 0 }) })
    const session = new DevSession(
      {
        host: fake.host,
        settings: settings(),
        root: workspace,
        plan: planOf(),
        request,
        handle: fakeHandle(),
        initial: initialOf(),
        toolchain: TOOLCHAIN,
        build: buildCallFor(fake, workspace),
        log: { info() {}, warn() {}, debug() {} },
        reloadPorts: {
          redefine: async () => (calls.push('redefine'), { ok: true, count: 0 }),
          restartContainer: async () => void calls.push('restart-container'),
          restartProcess: async () => void calls.push('restart-process'),
        },
      },
      triggerFile,
    )
    const result = await session.reload()
    assert.equal(result.ok, true, '空保存不该被当成失败')
    assert.deepEqual(calls, [], '空保存不许调用任何重载端口（它没有任何东西可换）')
    const state = session.status()
    assert.equal(state.phase, 'watching', '空保存要把阶段放回 watching')
    assert.equal(state.lastReload, undefined, '空保存不许写 lastReload')
    assert.deepEqual(state.warnings, [], '空保存必须完全静默，不许加任何 warning')
    assert.equal(state.lastCompile?.module, request.module, '编译本身照样记账')
  })

  // ───────────────── ⑧ 票 07：调试会话共享 JDWP 连接（热替换执行端口选择） ─────────────────

  /** 静音日志（这些用例只断言调用序列，不看日志文本）。 */
  const silentLog = { info() {}, warn() {}, debug() {} }
  /** 构造一条 DevSession（票 07 用例共用）。 */
  const sharedSessionOf = (fake, reloadPorts, overrides = {}) =>
    new DevSession(
      {
        host: fake.host,
        settings: settings(),
        root: workspace,
        plan: planOf(),
        request,
        handle: fakeHandle(),
        initial: initialOf(),
        toolchain: TOOLCHAIN,
        build: buildCallFor(fake, workspace),
        log: silentLog,
        reloadPorts,
        ...overrides,
      },
      triggerFile,
    )
  /** 独立 JDI 工具（RedefineTool）是否被 spawn 过 —— 它就是"新开第二条 JDWP 连接"。 */
  const spawnedRedefineTool = (fake) => fake.spawns.some((spawn) => spawn.argv.includes('RedefineTool'))

  await check('★ 票 04：redefine 失败按分类上报（连不上 JDWP / 类未加载 / VM 拒绝 / 选错模块）', async () => {
    /**
     * 用**真实的独立 RedefineTool 路径**（不注入 redefine 端口）跑一次 reload：
     * 第一次 spawn 是编译 mvn，第二次是 javac 编译 JDI helper，第三次是 helper 本身。
     * 计划里的 classpath 决定 not-loaded 的分类：模块目录在 → class-not-loaded；
     * 不在 → module-mismatch（真机「编译 dzprint / 跑 yudao-server」的形状）。
     * @param toolOut - helper 的 stdout。
     * @param classpathEntries - 覆盖会话计划的 classpath（判模块错配用）。
     */
    const reloadWithToolFailure = async (toolOut, classpathEntries = undefined) => {
      await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
      const handle = fakeHandle()
      const fake = fakeHost({
        onSpawn: async (entry) => {
          if (entry.argv.includes('RedefineTool')) return { code: 2, out: toolOut, err: '' }
          // 编译 JDI helper（javac --release 17）—— ensureCompiled 只认退出码。
          if (entry.argv.includes('--release')) return { code: 0 }
          return writeCompiledClass(entry)
        },
      })
      const session = sharedSessionOf(
        fake,
        undefined,
        classpathEntries === undefined
          ? { handle }
          : { handle, plan: planOf({ classpathEntries }) },
      )
      const result = await session.reload()
      return { session, result, handle }
    }
    const warningCodes = (session) => session.status().warnings.map((warning) => warning.code)

    const unreachable = await reloadWithToolFailure('FAIL attach: java.net.ConnectException: Connection refused\n')
    assert.equal(unreachable.result.ok, false, '连不上 JDWP 时不能假装成功')
    assert.ok(
      warningCodes(unreachable.session).includes('hot-reload-jdwp-unreachable'),
      `连不上端口要有独立 code：${JSON.stringify(warningCodes(unreachable.session))}`,
    )
    assert.equal(unreachable.session.status().phase, 'failed')
    assert.equal(unreachable.handle.stopped.length, 0)

    const rejected = await reloadWithToolFailure(
      'FAIL vm-rejected: java.lang.UnsupportedOperationException: class redefinition failed: attempted to change the schema\n',
    )
    assert.ok(
      warningCodes(rejected.session).includes('hot-reload-vm-rejected'),
      `VM 拒绝结构变化要有独立 code：${JSON.stringify(warningCodes(rejected.session))}`,
    )
    assert.ok(warningCodes(rejected.session).includes('hot-reload-not-hot-swappable'))

    const notLoaded = await reloadWithToolFailure(
      'FAIL not-loaded: none of the 1 changed classes are loaded in the running VM\n',
      [FAKE_DEP_A],
    )
    assert.ok(
      warningCodes(notLoaded.session).includes('hot-reload-module-mismatch'),
      `编译模块不在运行实例 classpath 上时要报 module-mismatch（不是静默跳过）：${JSON.stringify(warningCodes(notLoaded.session))}`,
    )
    assert.match(
      notLoaded.session.status().message ?? '',
      /order-service/u,
      '原因里要能看出是哪个模块编译了却没进运行实例',
    )

    const lazyClass = await reloadWithToolFailure(
      'FAIL not-loaded: none of the 1 changed classes are loaded in the running VM\n',
      [path.join(workspace, 'order-service', 'target', 'classes')],
    )
    assert.ok(
      warningCodes(lazyClass.session).includes('hot-reload-class-not-loaded'),
      `模块在 classpath 上、只是类还没加载 → class-not-loaded：${JSON.stringify(warningCodes(lazyClass.session))}`,
    )

    const crashed = await reloadWithToolFailure(
      'java.lang.NullPointerException\n\tat RedefineTool.main(RedefineTool.java:1)\n',
    )
    assert.ok(
      warningCodes(crashed.session).includes('hot-reload-helper-failed'),
      `helper 异常退出也要分类（不能落成结构变化）：${JSON.stringify(warningCodes(crashed.session))}`,
    )
  })

  await check('★ 票 04：分类器本身（模块在 classpath 上 → 类未加载；不在 → module-mismatch）', () => {
    const context = {
      module: 'order-service',
      classesDir: path.join(workspace, 'order-service', 'target', 'classes'),
      classpathEntries: [path.join(workspace, 'order-service', 'target', 'classes'), FAKE_DEP_A],
      runningModule: 'order-service',
    }
    const onClasspath = classifyRedefineFailure('not-loaded', 'none of the 1 changed classes are loaded', context)
    assert.equal(onClasspath.code, 'class-not-loaded')
    assert.match(onClasspath.error, /not loaded/u)

    const offClasspath = classifyRedefineFailure('not-loaded', 'none of the 1 changed classes are loaded', {
      ...context,
      module: 'yudao-module-dzprint',
      classesDir: path.join(workspace, 'yudao-module-dzprint', 'target', 'classes'),
      runningModule: 'yudao-server',
    })
    assert.equal(offClasspath.code, 'module-mismatch')
    assert.match(offClasspath.error, /yudao-module-dzprint/u, '原因要写明编译的是哪个模块')
    assert.match(offClasspath.error, /yudao-server/u, '原因要写明跑的是哪个模块')

    assert.equal(classifyRedefineFailure('attach', 'Connection refused').code, 'jdwp-unreachable')
    assert.equal(classifyRedefineFailure('vm-rejected', 'schema').code, 'vm-rejected')
    assert.equal(classifyRedefineFailure('redefine', 'ClassFormatError: bad version').code, 'vm-rejected')
    assert.equal(classifyRedefineFailure(undefined, 'helper crashed').code, 'helper-failed')
    // 真机根因：旧代码把 helper spawn 的 ENAMETOOLONG 当成"结构变化"去整进程重启。
    const spawnFailed = classifyRedefineFailure(undefined, 'spawn ENAMETOOLONG')
    assert.equal(spawnFailed.code, 'helper-failed', 'spawn 失败必须分类成 helper-failed，不能落成结构变化')
    assert.match(spawnFailed.error, /ENAMETOOLONG/u, '原因里要保留原始错误（排查用）')
  })

  await check('★ 未加载类 warning 只留一行摘要（数量 + 前 3 个类名，不刷整份清单）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    // 真机上一次保存可能几百个类没加载（用户案例 235 个）：整份清单塞进 warning 会刷屏。
    const skippedNames = ['com.shop.used.Used', 'com.shop.lazy.Lazy', 'com.shop.idle.Idle', 'com.shop.unused.Unused']
    const fake = fakeHost({
      onSpawn: async (entry) => {
        if (entry.argv.includes('RedefineTool')) {
          return { code: 0, out: `OK 1\n${skippedNames.map((name) => `SKIP ${name} (not loaded)`).join('\n')}\n` }
        }
        // 编译 JDI helper（javac --release 17）—— ensureCompiled 只认退出码。
        if (entry.argv.includes('--release')) return { code: 0 }
        return writeCompiledClass(entry)
      },
    })
    const session = sharedSessionOf(fake, undefined, { handle: fakeHandle() })
    const result = await session.reload()
    assert.equal(result.ok, true, result.reason)
    const warning = session.status().warnings.find((entry) => entry.code === 'hot-reload-class-not-loaded')
    assert.ok(
      warning !== undefined,
      `未加载的类要留稳定 code：${JSON.stringify(session.status().warnings.map((entry) => entry.code))}`,
    )
    assert.match(warning.message, /4 compiled classes are not loaded in the running VM yet/u, '摘要要带数量')
    for (const name of skippedNames.slice(0, 3)) {
      assert.ok(warning.message.includes(name), `前 3 个类名要在摘要里：${name}`)
    }
    assert.equal(warning.message.includes(skippedNames[3]), false, '第 4 个类名不能出现（整份清单会刷屏）')
    assert.match(warning.message, /…/u, '还有更多类时用省略号')
    assert.equal(warning.message.includes('\n'), false, '摘要必须是一行')
  })

  await check('★ 票 04 真机根因：helper 的类列表走 @文件（453 个类也不触发 Windows spawn ENAMETOOLONG）', async () => {
    // 真机证据：一次保存重编译整个模块（yudao-module-dzprint）产生 453 个变化类，
    // 每条「类名=绝对路径」都摊在 argv 上 → 超过 Windows 32767 字符上限 → spawn ENAMETOOLONG。
    const classes = Array.from({ length: 453 }, (_, index) => ({
      name: `com.shop.pkg.Class${String(index)}`,
      file: path.join(workspace, 'order-service', 'target', 'classes', 'com', 'shop', `Class${String(index)}.class`),
    }))
    let helperArgv
    let listText = ''
    const fake = fakeHost({
      onSpawn: async (entry) => {
        if (entry.argv.includes('RedefineTool')) {
          helperArgv = [...entry.argv]
          const at = entry.argv.find((arg) => arg.startsWith('@'))
          assert.ok(at !== undefined, `helper 必须通过 @文件拿类列表，实际 argv=${entry.argv.join(' ')}`)
          listText = await readFile(at.slice(1), 'utf8')
          return { code: 0, out: 'OK 453' }
        }
        return { code: 0 }
      },
    })
    const result = await redefineClasses(fake.host, TOOLCHAIN.runtime, TOOLCHAIN.compiler, 5005, classes)
    assert.equal(result.ok, true, result.error)
    assert.ok(helperArgv !== undefined)
    assert.ok(
      helperArgv.join(' ').length < 1_000,
      `helper 命令行长度必须与类数无关（否则 Windows 上 spawn 直接失败）：${String(helperArgv.join(' ').length)}`,
    )
    assert.equal(listText.trim().split('\n').length, 453, '类列表文件必须一条一个类')
    assert.match(listText, /com\.shop\.pkg\.Class0=/u)
  })

  await check('★ 票 04：带 devtools 的会话（调试启动同一分支）结构变化仍走容器重启、进程不重启', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const fake = fakeHost({ onSpawn: writeCompiledClass })
    const handle = fakeHandle({
      readLogs: (offset) => ({ text: 'Started OrderServiceApplication in 2.3 seconds', cursor: offset + 44, lossy: false }),
    })
    // 调试启动的会话同样是 plan.devtools=true；决策输入里没有"启动模式"，这里钉住的
    // 是两类会话共用的「devtools → 容器重启（进程不退出）」分支。
    const session = sharedSessionOf(
      fake,
      { redefine: async () => ({ ok: false, count: 1, error: 'structural change' }) },
      { handle, plan: planOf({ devtools: true, strategy: 'devtools' }) },
    )
    const result = await session.reload()
    assert.equal(result.ok, true, result.reason)
    assert.equal(handle.stopped.length, 0, '容器重启不退出进程（pid 不变）')
    assert.equal(session.status().phase, 'watching')
    assert.equal(session.status().lastReload?.kind, 'restarted')
    assert.equal(spawnedRedefineTool(fake), false, '注入 redefine 端口时不该去 spawn 独立工具')
  })

  await check('★ 票 07：有调试会话 → 复用共享 JDI 连接做热替换（不 spawn 独立 RedefineTool）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const fake = fakeHost({ onSpawn: writeCompiledClass })
    const sharedCalls = []
    const session = sharedSessionOf(fake, {
      sharedRedefine: {
        available: () => true,
        redefine: async (definitions) => {
          sharedCalls.push(definitions)
          return { ok: true, count: definitions.length }
        },
      },
    })

    const result = await session.reload()
    assert.equal(result.ok, true, result.reason)
    assert.equal(sharedCalls.length, 1, '有调试会话时必须走共享连接（一次）')
    assert.equal(sharedCalls[0].length, 1, '变化的类数应传给共享通道')
    assert.equal(sharedCalls[0][0].name, 'com.shop.A', '类名来自 changedClasses（二进制名）')
    assert.ok(sharedCalls[0][0].bytes instanceof Uint8Array, '共享通道必须拿到类字节（不是文件路径）')
    assert.ok(Buffer.from(sharedCalls[0][0].bytes).length > 0, '必须读到真实 .class 字节')
    assert.equal(
      spawnedRedefineTool(fake),
      false,
      'JDWP 单连接：调试会话占着连接时**不能**再 SocketAttach 第二个工具',
    )
    assert.equal(session.status().phase, 'watching')
    assert.equal(session.status().lastReload?.kind, 'hot-reloaded')
  })

  await check('★ 票 07：没有调试会话 → 仍 spawn 独立 RedefineTool（SocketAttach 回落）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const fake = fakeHost({
      onSpawn: async (entry) => {
        if (entry.argv.includes('RedefineTool')) return { code: 0, out: 'OK 1' }
        return await writeCompiledClass(entry)
      },
    })
    const sharedCalls = []
    const session = sharedSessionOf(fake, {
      sharedRedefine: {
        available: () => false,
        redefine: async (definitions) => {
          sharedCalls.push(definitions)
          return { ok: false, count: 0, error: 'should not be called' }
        },
      },
    })

    const result = await session.reload()
    assert.equal(result.ok, true, result.reason)
    assert.equal(sharedCalls.length, 0, '没有调试会话时不能调用共享通道')
    assert.equal(spawnedRedefineTool(fake), true, '必须回落独立 JDI 工具')
    assert.equal(session.status().lastReload?.kind, 'hot-reloaded')
  })

  await check('★ 票 07：共享连接中途断掉 → 自动回落独立工具 + 留下可见 warning', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const fake = fakeHost({
      onSpawn: async (entry) => {
        if (entry.argv.includes('RedefineTool')) return { code: 0, out: 'OK 1' }
        return await writeCompiledClass(entry)
      },
    })
    const session = sharedSessionOf(fake, {
      sharedRedefine: {
        available: () => true,
        redefine: async () => ({
          ok: false,
          count: 0,
          skipped: [],
          disconnected: true,
          error: 'VMDisconnectedException: connection is closed',
        }),
      },
    })

    const result = await session.reload()
    assert.equal(result.ok, true, result.reason)
    assert.equal(spawnedRedefineTool(fake), true, '连接断了必须回落独立工具')
    const lost = session.status().warnings.find((warning) => warning.code === 'hot-reload-shared-connection-lost')
    assert.ok(lost !== undefined, '回落必须留下可见 warning（不能静默降级）')
    assert.match(lost.message, /falling back to a separate JDI attach/u)
    assert.equal(session.status().lastReload?.kind, 'hot-reloaded', '回落成功后应记为热替换成功')
  })

  await check('★ 票 07：VM 明确拒绝结构变化 → 不误回落独立工具（走容器/整进程重启）', async () => {
    await rm(path.join(workspace, 'order-service', 'target'), { recursive: true, force: true })
    const fake = fakeHost({
      onSpawn: async (entry) => {
        if (entry.argv.includes('RedefineTool')) return { code: 0, out: 'OK 1' }
        return await writeCompiledClass(entry)
      },
    })
    let restarted = false
    const session = sharedSessionOf(
      fake,
      {
        sharedRedefine: {
          available: () => true,
          redefine: async () => ({ ok: false, count: 1, error: 'UnsupportedOperationException: class structure changed' }),
        },
      },
      {
        restart: async () => {
          restarted = true
          return undefined
        },
      },
    )

    const result = await session.reload()
    assert.equal(result.ok, false, '结构变化不能假装热替换成功')
    assert.equal(
      spawnedRedefineTool(fake),
      false,
      'VM 明确拒绝 ≠ 连接不可用：不能再 spawn 一条注定失败/抢占连接的工具',
    )
    assert.equal(restarted, true, '结构变化要按原决策回落整进程重启')
    assert.ok(
      session.status().warnings.some((warning) => warning.code === 'hot-reload-fallback'),
      '结构变化回重启要留下可读 warning（沿用票 10 的 hot-reload-fallback）',
    )
  })
} finally {
  await rm(workspace, { recursive: true, force: true })
  await rm(isolatedHome, { recursive: true, force: true })
}

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
