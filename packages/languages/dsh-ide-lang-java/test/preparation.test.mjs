/**
 * **launch-prepare 01b：Java 的「启动前编译」收成一份端口实现**（票 11 去 Maven 化）。
 *
 * 判据：
 * 1. `loop.ts` 的 `start` / `startPlain` 不再各自拼「要不要编译 + 怎么编译」
 *    （源码级守卫：两处都经 `preparation.ts` 的同一份实现）；
 * 2. 「要不要编译」只看**构建端口给的构建单元目录**与文件时间（ADR-0018 第 4 条），
 *    不再读构建文件；
 * 3. 没有构建端口（没有构建工具的工作区）→ 不编译、不发任何构建命令（ADR-0012）；
 * 4. 编译经 `build.compile(unit)`；`initialLog` 原样交回、失败给可读原因；
 * 5. 注册形状不变（核心按 `runTypes` 取 `jvm-build`），可见行为不变。
 *
 * ## 票 06：准备项不再是 `needed:false` 占位
 *
 * 核心跑 preparation 时注入按工作区解析的构建调用面（`RunPreparationInput.build`
 * = 窄端口 + 已绑定上下文）；`jvm-build` 真正执行 `compileBeforeLaunch`，失败返回
 * 票 02 的 `RunFailure`（与 dev / plain 启动路径**同一个** `compileRunFailureOf`
 * 包装）。旧宿主不注入时安静降级（不编译、不抛）—— 见本文件末尾「票 06」一节。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const { JVM_BUILD_PREPARATION_ID, compileBeforeLaunch, compileRunFailureOf, jvmBuildNeeded, jvmBuildPreparation } =
  await import('../lib/dev/preparation.js')

let passed = 0
let failed = 0
/**
 * 跑一条（可异步的）断言。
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

/** 造一个最小构建单元（只带准备项用到的目录字段）。 */
function unit(dir, extra = {}) {
  return {
    id: `unit:${dir}`,
    dir,
    name: dir === '' ? 'root' : dir,
    kind: dir === '' ? 'project' : 'module',
    sourceRoots: [path.join(dir, 'src/main/java')].map((value) => value.replaceAll('\\', '/')),
    outputDirs: [path.join(dir, 'target/classes').replaceAll('\\', '/')],
    resourceDirs: [path.join(dir, 'src/main/resources').replaceAll('\\', '/')],
    ...extra,
  }
}

/**
 * 假构建端口：记录 `compile` 的调用，`projectModel` 给构建单元。
 * @param options - `units` / `compileResult` / `calls`。
 */
function fakeBuildPort(options = {}) {
  const calls = options.calls ?? { projectModel: 0, compile: [] }
  return {
    calls,
    async projectModel() {
      calls.projectModel += 1
      return { units: options.units ?? [unit('order-service')], warnings: [] }
    },
    async unitForFile(_ctx, file) {
      return (options.units ?? []).find((candidate) => file.startsWith(candidate.dir))
    },
    async classpath() {
      return { entries: [], warnings: [] }
    },
    async compile(_ctx, target) {
      calls.compile.push(target.dir)
      return options.compileResult ?? { ok: true, ms: 7, initialLog: 'Before launch: mvn …\n[INFO] BUILD SUCCESS\n' }
    },
  }
}

/** 造一次构建调用面（与 `jvmBuildCallOf` 同形状；准备项只读 build/context）。 */
function buildCallFor(port, root) {
  return {
    build: port,
    context: {
      root,
      platform: 'linux',
      env: {},
      toolchain: {
        async resolve() {
          return undefined
        },
        async candidates() {
          return []
        },
      },
      signal: new AbortController().signal,
      log: () => undefined,
    },
    toolchain: {},
    settings: {},
  }
}

/** 启动事实。 */
function factsOf(root, overrides = {}) {
  return {
    root,
    module: 'order-service',
    entryPoint: 'com.shop.A',
    log: () => undefined,
    ...overrides,
  }
}

/** 造一个最小工作区（order-service 的源码目录 + 主类源码）。 */
async function makeWorkspace() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-lang-java-prep-'))
  await mkdir(path.join(root, 'order-service', 'src', 'main', 'java', 'com', 'shop'), { recursive: true })
  await writeFile(
    path.join(root, 'order-service', 'src', 'main', 'java', 'com', 'shop', 'A.java'),
    'package com.shop;\nclass A {}\n',
    'utf8',
  )
  return root
}

/**
 * 核心的 `RunPreparationInput`（票 06 起可带注入的构建调用面）。
 * @param root - 工作区根。
 * @param overrides - 覆盖项（典型：`build` / `config` / `log`）。
 * @returns 准备项输入。
 */
function preparationInput(root, overrides = {}) {
  return {
    root,
    config: { kind: 'java-application', module: 'order-service', entryPoint: 'com.shop.A', env: {} },
    log: () => undefined,
    ...overrides,
  }
}

/**
 * 核心注入的构建调用面：窄端口 + 已绑定上下文（准备项只需要这两个成员）。
 * @param call - `buildCallFor` 造出来的完整构建调用面。
 * @returns `RunPreparationInput.build`。
 */
function injectedBuildOf(call) {
  return { port: call.build, context: call.context }
}

/** 一次「javac 编译失败」的构建结果（票 03 的解析输入；票 06 的准备项返回它）。 */
function javacFailureResult(root) {
  const file = path.join(root, 'order-service/src/main/java/com/shop/A.java').replaceAll('\\', '/')
  const output = [
    `${file}:13: error: cannot find symbol`,
    '        System.out.println(h);',
    '                           ^',
    '  symbol:   variable h',
    '  location: class A',
    `${file}:14: error: cannot find symbol`,
    '  symbol:   variable h2',
  ].join('\n')
  return {
    ok: false,
    ms: 3,
    output,
    reason: 'Compile failed (cwd=/w, command=./gradlew :order-service:classes): cannot find symbol',
    initialLog: `Compile failed (cwd=/w, command=./gradlew :order-service:classes): cannot find symbol\n`,
    command: {
      label: './gradlew :order-service:classes',
      argv: ['./gradlew', ':order-service:classes'],
      cwd: root,
      exitCode: 1,
    },
  }
}

/**
 * 一次 `javac` 编译失败 → 期望的 `RunFailure`（**字面值**，不从实现反推）。
 * @param root - 工作区根。
 * @returns 票 02 的结构化失败。
 */
function expectedJavacFailure(root) {
  const file = path.join(root, 'order-service/src/main/java/com/shop/A.java').replaceAll('\\', '/')
  return {
    phase: 'prepare',
    code: 'compile-failed',
    message: 'Compilation failed (2 errors)',
    command: {
      label: './gradlew :order-service:classes',
      argv: ['./gradlew', ':order-service:classes'],
      cwd: root,
      exitCode: 1,
    },
    logTail: [
      `${file}:13: error: cannot find symbol`,
      '        System.out.println(h);',
      '                           ^',
      '  symbol:   variable h',
      '  location: class A',
      `${file}:14: error: cannot find symbol`,
      '  symbol:   variable h2',
    ],
    diagnostics: [
      {
        path: 'order-service/src/main/java/com/shop/A.java',
        line: 12,
        character: 27,
        endLine: 12,
        endCharacter: 28,
        severity: 'error',
        message: 'cannot find symbol\nsymbol: variable h\nlocation: class A',
        source: 'javac',
      },
      {
        path: 'order-service/src/main/java/com/shop/A.java',
        line: 13,
        character: 0,
        severity: 'error',
        message: 'cannot find symbol\nsymbol: variable h2',
        source: 'javac',
      },
    ],
  }
}

process.stdout.write('\n── 准备项的注册形状 ──\n')

await check('★ 注册形状：id=jvm-build、label 给人看、只服务 java-application', () => {
  const preparation = jvmBuildPreparation()
  assert.equal(preparation.id, JVM_BUILD_PREPARATION_ID)
  assert.equal(preparation.id, 'jvm-build')
  assert.equal(preparation.label, 'Build')
  assert.deepEqual(preparation.runTypes, ['java-application'])
  assert.equal(typeof preparation.needed, 'function')
  assert.equal(typeof preparation.run, 'function')
  assert.equal(JVM_BUILD_PREPARATION_ID, 'jvm-build', 'id 是稳定值（核心日志/任务列表会引用）')
})

process.stdout.write('\n── 票 06：核心注入构建调用面 → 准备项真正编译 ──\n')

await check('★★ 票 06：needed 经注入的端口判断（主类 .class 缺失 → 要编译）', async () => {
  const root = await makeWorkspace()
  try {
    const port = fakeBuildPort()
    const needed = await jvmBuildPreparation().needed(
      preparationInput(root, { build: injectedBuildOf(buildCallFor(port, root)) }),
    )
    assert.equal(needed, true, '端口说主类 .class 不存在 → 准备项要编译')
    assert.equal(port.calls.projectModel, 1, 'needed 经端口读项目模型（没有绕过端口自己看文件）')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('★ 票 06：主类产物新鲜 → needed=false（不每次启动都等构建工具）', async () => {
  const root = await makeWorkspace()
  try {
    const classFile = path.join(root, 'order-service', 'target', 'classes', 'com', 'shop', 'A.class')
    await mkdir(path.dirname(classFile), { recursive: true })
    await writeFile(classFile, 'fake-class', 'utf8')
    const port = fakeBuildPort()
    const needed = await jvmBuildPreparation().needed(
      preparationInput(root, { build: injectedBuildOf(buildCallFor(port, root)) }),
    )
    assert.equal(needed, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('★ 票 06：没有构建调用面（旧宿主 / 无构建工具）→ needed=false', async () => {
  const needed = await jvmBuildPreparation().needed(preparationInput('/w'))
  assert.equal(needed, false, '没有注入端口 = 没有可构建的东西；必须安静降级（不能抛）')
})

await check('★ 票 06：没有构建调用面时 run 也不编译、直接成功（老宿主行为不变）', async () => {
  const result = await jvmBuildPreparation().run(preparationInput('/w'))
  assert.deepEqual(result, { ok: true })
})

await check('★★ 票 06：run 经注入的端口编译；initialLog / ms 原样交回（宿主种进实例日志开头）', async () => {
  const root = await makeWorkspace()
  try {
    const logs = []
    const port = fakeBuildPort()
    const result = await jvmBuildPreparation().run(
      preparationInput(root, {
        log: (_level, message) => logs.push(message),
        build: injectedBuildOf(buildCallFor(port, root)),
      }),
    )
    assert.equal(result.ok, true)
    assert.equal(result.initialLog, 'Before launch: mvn …\n[INFO] BUILD SUCCESS\n', '编译日志块原样交回')
    assert.equal(typeof result.ms, 'number')
    assert.deepEqual(port.calls.compile, ['order-service'], '编译目标是端口解析出的构建单元')
    assert.ok(
      logs.some((line) => line.includes('compiling module=order-service')),
      `准备项要通过宿主的 log 通道留下 before-launch 记录：${logs.join(' | ')}`,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('★★ 票 06：编译失败 → 票 02 的结构化 failure（phase=prepare / diagnostics / command / logTail）', async () => {
  const root = await makeWorkspace()
  try {
    const port = fakeBuildPort({ compileResult: javacFailureResult(root) })
    const result = await jvmBuildPreparation().run(
      preparationInput(root, { build: injectedBuildOf(buildCallFor(port, root)) }),
    )
    assert.equal(result.ok, false)
    assert.deepEqual(result.failure, expectedJavacFailure(root), '准备项失败 = 与 dev 分支同一份 RunFailure 事实')
    assert.match(result.reason, /could not be compiled before launch/u, 'reason 是用户能执行的话')
    assert.equal(result.initialLog, javacFailureResult(root).initialLog, '失败时构建工具给的日志块也不丢')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('★★ 票 06：dev 分支与准备项失败同形（同一个 compileRunFailureOf 包装）', async () => {
  const root = await makeWorkspace()
  try {
    const port = fakeBuildPort({ compileResult: javacFailureResult(root) })
    const call = buildCallFor(port, root)
    // dev loop 侧：编译失败同样经 compileBeforeLaunch → compileRunFailureOf（loop.ts 的接线）。
    const built = await compileBeforeLaunch(call, factsOf(root))
    const devFailure = compileRunFailureOf(built)
    // 准备项侧：核心注入同一个调用面。
    const prepared = await jvmBuildPreparation().run(preparationInput(root, { build: injectedBuildOf(call) }))
    assert.equal(prepared.ok, false)
    assert.deepEqual(prepared.failure, devFailure, '两条路径的失败必须是同一形状（UI 无需分支）')
    assert.deepEqual(prepared.failure, expectedJavacFailure(root), '形状对得上票 02 的契约')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

process.stdout.write('\n── needed：什么时候不编译 ──\n')

await check('★ 没有主类（单文件直跑 java Foo.java）→ 不编译', async () => {
  const root = await makeWorkspace()
  try {
    const needed = await jvmBuildNeeded(buildCallFor(fakeBuildPort(), root), factsOf(root, { entryPoint: undefined }))
    assert.equal(needed, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('★ 没有构建端口（没有构建工具认领）→ 不编译、不发任何命令', async () => {
  const root = await makeWorkspace()
  try {
    const needed = await jvmBuildNeeded(undefined, factsOf(root))
    assert.equal(needed, false, '没有构建工具时 source 直跑由 java 自己编译')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('★ 端口说主类 .class 缺失 → 需要编译', async () => {
  const root = await makeWorkspace()
  try {
    const needed = await jvmBuildNeeded(buildCallFor(fakeBuildPort(), root), factsOf(root))
    assert.equal(needed, true, '构建单元输出目录里没有主类 → 要编')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('主类 .class 存在且比源码新 → 不需要编译（不每次启动都等构建工具）', async () => {
  const root = await makeWorkspace()
  try {
    const classFile = path.join(root, 'order-service', 'target', 'classes', 'com', 'shop', 'A.class')
    const sourceFile = path.join(root, 'order-service', 'src', 'main', 'java', 'com', 'shop', 'A.java')
    await mkdir(path.dirname(classFile), { recursive: true })
    await writeFile(classFile, 'fake-class', 'utf8')
    await utimes(sourceFile, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    await utimes(classFile, new Date(), new Date())
    const needed = await jvmBuildNeeded(buildCallFor(fakeBuildPort(), root), factsOf(root))
    assert.equal(needed, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('源码比主类新 → 需要编译（保存过代码后启动）', async () => {
  const root = await makeWorkspace()
  try {
    const classFile = path.join(root, 'order-service', 'target', 'classes', 'com', 'shop', 'A.class')
    const sourceFile = path.join(root, 'order-service', 'src', 'main', 'java', 'com', 'shop', 'A.java')
    await mkdir(path.dirname(classFile), { recursive: true })
    await writeFile(classFile, 'fake-class', 'utf8')
    // 主类产物写完之后再改源码 → 源码 mtime 更新
    await writeFile(sourceFile, 'package com.shop;\nclass A { int v; }\n', 'utf8')
    await utimes(classFile, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    await utimes(sourceFile, new Date(), new Date())
    const needed = await jvmBuildNeeded(buildCallFor(fakeBuildPort(), root), factsOf(root))
    assert.equal(needed, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('模型里没有这个模块（过期配置）→ 合成单元、默认目录仍然能判「要编译」', async () => {
  const root = await makeWorkspace()
  try {
    const port = fakeBuildPort({ units: [unit('')] })
    const needed = await jvmBuildNeeded(buildCallFor(port, root), factsOf(root, { module: 'billing-service' }))
    assert.equal(needed, true, '合成单元用通用 JVM 约定目录，主类不存在 → 要编译')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

process.stdout.write('\n── compileBeforeLaunch：经端口编译 ──\n')

await check('★ 编译经 `build.compile(unit)`；initialLog 原样交回', async () => {
  const root = await makeWorkspace()
  try {
    const port = fakeBuildPort()
    const built = await compileBeforeLaunch(buildCallFor(port, root), factsOf(root))
    assert.equal(built.ok, true)
    assert.equal(built.ms, 7)
    assert.ok(built.initialLog.startsWith('Before launch: '), built.initialLog)
    assert.deepEqual(port.calls.compile, ['order-service'], '编译目标是端口解析出的构建单元目录')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('★ 编译失败：原因来自端口（可读、可执行），不启动进程', async () => {
  const root = await makeWorkspace()
  try {
    const port = fakeBuildPort({
      compileResult: { ok: false, ms: 3, reason: 'Compile failed (selection=-pl, cwd=/w, command=mvn …): cannot find symbol' },
    })
    const built = await compileBeforeLaunch(buildCallFor(port, root), factsOf(root))
    assert.equal(built.ok, false)
    assert.match(built.reason, /Compile failed/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ───────────────── 票 03：编译失败 → 结构化 RunFailure 的原料（diagnostics） ─────────────────

await check('★ 票 03：编译失败时把 javac 输出解析成 CompileResult.diagnostics（0-based / 工作区相对 / source=javac）', async () => {
  const root = await makeWorkspace()
  try {
    const file = path.join(root, 'order-service/src/main/java/com/shop/A.java').replaceAll('\\', '/')
    const output = [
      `${file}:13: error: cannot find symbol`,
      '        System.out.println(h);',
      '                           ^',
      '  symbol:   variable h',
      '  location: class A',
      `${file}:14: error: cannot find symbol`,
      '  symbol:   variable h2',
    ].join('\n')
    const port = fakeBuildPort({
      compileResult: {
        ok: false,
        ms: 3,
        output,
        reason: 'Compile failed (cwd=/w …): cannot find symbol',
        command: {
          label: './gradlew :order-service:classes',
          argv: ['./gradlew', ':order-service:classes'],
          cwd: root,
          exitCode: 1,
        },
      },
    })
    const built = await compileBeforeLaunch(buildCallFor(port, root), factsOf(root))
    assert.equal(built.ok, false)
    assert.equal(built.diagnostics?.length, 2, '两条 javac 诊断都进 CompileResult')
    assert.deepEqual(
      built.diagnostics?.map((diagnostic) => [diagnostic.path, diagnostic.line, diagnostic.severity, diagnostic.source]),
      [
        ['order-service/src/main/java/com/shop/A.java', 12, 'error', 'javac'],
        ['order-service/src/main/java/com/shop/A.java', 13, 'error', 'javac'],
      ],
    )
    assert.match(built.diagnostics?.[0]?.message ?? '', /cannot find symbol/u)
    assert.equal(built.command?.label, './gradlew :order-service:classes', '构建工具给的命令事实原样交回')
    assert.equal(built.command?.exitCode, 1)
    assert.match(built.reason, /Compile failed/u, '原文原因仍然保留（旧客户端兜底）')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('★ 票 03：编译成功不附诊断（失败才有「编译错误进诊断管道」这回事）', async () => {
  const root = await makeWorkspace()
  try {
    const port = fakeBuildPort({
      compileResult: { ok: true, ms: 5, output: 'BUILD SUCCESSFUL', initialLog: 'Before launch: ./gradlew :order-service:classes\n' },
    })
    const built = await compileBeforeLaunch(buildCallFor(port, root), factsOf(root))
    assert.equal(built.ok, true)
    assert.equal('diagnostics' in built, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('★ 票 03：输出不是 javac 形状 → 不附诊断（原文在 reason/output 兜底，不抛）', async () => {
  const root = await makeWorkspace()
  try {
    const port = fakeBuildPort({
      compileResult: { ok: false, ms: 2, output: 'BUILD FAILED\n* What went wrong: task failed', reason: 'build failed' },
    })
    const built = await compileBeforeLaunch(buildCallFor(port, root), factsOf(root))
    assert.equal(built.ok, false)
    assert.equal('diagnostics' in built, false, '解析不出就不塞空数组')
    assert.match(built.reason, /build failed/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
