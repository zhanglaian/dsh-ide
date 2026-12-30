/**
 * 真机 e2e：`.fixtures/boot-shop` 的**完整热更新链路**（票 11 / task-13）。
 *
 * ## 这份测试钉住的是什么
 *
 * 用户视角的一条链路，一步都不能少：
 *
 * ```
 * 启动（普通运行：java @argfile，带 onjcmd=y 预装 JDWP，不监听、不挂起）
 *   → 开启热更新（attach：jcmd VM.start_java_debugging 打开 JDWP + JDI 通道）
 *   → 改一个方法体 → 保存 → 只编译该模块 → JDI redefine 生效
 *   → 行为变化（HTTP /whoami 的返回值变）且**进程 pid 不变**
 *   → 关闭热更新（detach：只摘 watcher，进程照跑）
 *   → 再改一次：**不应**触发编译/重载（没有 watcher 了）
 *   → 停进程：端口、JDWP 监听、子进程全部清理干净
 * ```
 *
 * 断言全部来自**真机事实**，不读实现里的布尔量：
 * - 启动参数里确实有 `onjcmd=y`，且 attach 之前 JDWP 没在监听（`jdwp start ... already=false`）；
 * - attach 之后 `jcmd VM.start_java_debugging` 报 `Debugging is already active`（说明监听真的开了）；
 * - 保存后 dev 状态出现 `lastReload.kind === 'hot-reloaded'`，且 `lastCompile.ok`；
 * - HTTP `/whoami` 的响应体从 v1 变成 v2（JVM 里跑的是新字节码）；
 * - `pid` 前后一致 + `host.startRun` 只被调用一次（没有偷偷整进程重启）；
 * - detach 后再改一次：class 文件指纹不变、`/whoami` 仍是 v2、没有新的编译日志；
 * - 结束后 pid 不存在、web 端口与 JDWP 端口都不再监听。
 *
 * ## 为什么用测试自己实现的 `DevRuntimeHost`
 *
 * 生产里 host 由 `dsh-ide-runs` 提供（运行实例 / 日志 / watcher / 端口）。这里
 * 用一个**最小但真实**的 host 替身：真 spawn java、真跑 mvn/javac/jcmd、真监听文件、
 * 真收集日志 —— 只是不经过 DSH 的运行实例注册表。这样 e2e 只测语言插件这一侧
 * 的热更新链路，不把运行层（可能正在被并行修改）卷进来。
 *
 * ## 环境要求与跳过（不假绿）
 *
 * 只在 **Windows + 完整 JDK 21+（含 jdk.attach / jdk.jdwp.agent / jdk.jdi）+ Maven**
 * 上跑真机用例；任一不满足都会打印明确的 SKIP 原因（原因里带具体缺什么）。
 * 另外首次运行需要 `packages/languages/dsh-ide-lang-java/lib/` 已构建（`pnpm -r test`
 * 会先构建各包，`test` 文件在根级测试链里自动被 `node --test test/*.test.mjs` 捡到）。
 *
 * 离线优先：所有 Maven 命令都带 `-o`（与 dev loop 的生产行为一致）；依赖没进本地
 * 仓库时会以「环境不具备」SKIP，并打印 Maven 的失败输出，而不是伪装成通过。
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, watch } from 'node:fs'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import { connect, createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

// ───────────────────────────── 路径与环境 ─────────────────────────────

/** 仓库根（本文件在 `<root>/test/` 下）。 */
const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
/** 夹具根。 */
const FIXTURE = path.join(ROOT, '.fixtures', 'boot-shop')
/** 语言插件构建产物（`x` 是 `test/../packages/...`）。 */
const LANG_JAVA_LOOP = path.join(ROOT, 'packages', 'languages', 'dsh-ide-lang-java', 'lib', 'dev', 'loop.js')
/** boot 模块与源码（热更新改的就是这一个方法体）。 */
const BOOT_MODULE = 'user-service'
const MAIN_CLASS = 'com.shop.user.UserServiceApplication'
const SOURCE_FILE = path.join(FIXTURE, BOOT_MODULE, 'src', 'main', 'java', 'com', 'shop', 'user', 'UserServiceApplication.java')
const CLASS_FILE = path.join(FIXTURE, BOOT_MODULE, 'target', 'classes', 'com', 'shop', 'user', 'UserServiceApplication.class')
/** 夹具里另一个模块：user-service 依赖它，首次编译要一起构建。 */
const COMMON_CLASSES = path.join(FIXTURE, 'common', 'target', 'classes')
/** v1 行为（夹具源码里的原始返回值）。 */
const V1_BODY = 'hello user-service'
/** 两次修改分别追加的方法体标记（只改方法体：JDI 能就地替换）。 */
const MARKER_V2 = '[e2e v2]'
const MARKER_V3 = '[e2e v3]'
const V2_BODY = `${V1_BODY} ${MARKER_V2}`

/** 平台为 Windows 时的可执行文件名。 */
function exeName(name) {
  return process.platform === 'win32' ? `${name}.exe` : name
}

/** 从 `JAVA_HOME` / `PATH` 找完整 JDK（java + javac + jcmd）。 */
function findJdk() {
  const homes = []
  for (const value of [process.env.JAVA_HOME, process.env.JDK_HOME]) {
    if (value !== undefined && value.trim() !== '') homes.push(value)
  }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir === '') continue
    if (existsSync(path.join(dir, exeName('java')))) homes.push(path.dirname(dir))
  }
  for (const home of [...new Set(homes)]) {
    const java = path.join(home, 'bin', exeName('java'))
    const javac = path.join(home, 'bin', exeName('javac'))
    const jcmd = path.join(home, 'bin', exeName('jcmd'))
    if (existsSync(java) && existsSync(javac) && existsSync(jcmd)) return { home, java, javac, jcmd }
  }
  return undefined
}

/**
 * 判断真机用例能不能跑；不能时返回**可见的** SKIP 原因。
 * @returns `{ skip: string }` 或 `{ jdk: object, maven: string, javaCommand: string }`。
 */
function detectEnvironment() {
  if (process.platform !== 'win32') {
    return {
      skip:
        `real-machine boot-shop hot reload is verified on Windows only (this host is ${process.platform}); ` +
        'the JDI/JDWP chain itself is platform-neutral but the acceptance was done on Windows',
    }
  }
  if (!existsSync(FIXTURE) || !existsSync(SOURCE_FILE)) {
    return { skip: `fixture .fixtures/boot-shop is missing (${FIXTURE}/${BOOT_MODULE} not found)` }
  }
  if (!existsSync(LANG_JAVA_LOOP)) {
    return {
      skip:
        'packages/languages/dsh-ide-lang-java/lib is not built (lib/dev/loop.js missing); ' +
        'run `pnpm -r test` or `pnpm --filter @zhangzhian/dsh-ide-lang-java build` first',
    }
  }

  const jdk = findJdk()
  if (jdk === undefined) {
    return { skip: 'no full JDK found (JAVA_HOME/JDK_HOME unset and no java/javac/jcmd on PATH)' }
  }

  // boot-shop 的 pom 写死 maven.compiler.source/target=21，JDK 必须 >= 21。
  const version = spawnSync(jdk.javac, ['-version'], { windowsHide: true, encoding: 'utf8' })
  const major = Number(/javac\s+(\d+)/u.exec(`${version.stdout ?? ''}${version.stderr ?? ''}`)?.[1] ?? '0')
  if (major < 21) {
    return { skip: `JDK ${major === 0 ? 'unknown' : String(major)} is too old for boot-shop (needs 21+): ${jdk.javac}` }
  }

  // JDI 热替换要 jdk.jdi；jcmd VM.start_java_debugging 要 jdk.jdwp.agent；helper 要 jdk.attach。
  const modules = spawnSync(jdk.java, ['--list-modules'], { windowsHide: true, encoding: 'utf8' })
  const names = (modules.stdout ?? '').split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== '')
  const missing = ['jdk.attach', 'jdk.jdwp.agent', 'jdk.jdi'].filter(
    (name) => !names.some((line) => line.startsWith(`${name}@`)),
  )
  if (missing.length > 0) {
    return { skip: `JDK at ${jdk.home} is missing module(s) ${missing.join(', ')} (a JRE or a jlink image?)` }
  }
  const jdwpLibrary = path.join(jdk.home, 'bin', 'jdwp.dll')
  if (!existsSync(jdwpLibrary)) {
    return { skip: `JDK at ${jdk.home} has no JDWP agent library (${jdwpLibrary})` }
  }

  // Maven：dev loop 的编译/classpath 全走它（Windows 上会被 cmd.exe 包一层）。
  const maven = commandExists('mvn')
  if (!maven) {
    return { skip: 'Maven is not available on PATH (`mvn -v` failed); the dev loop builds with Maven' }
  }

  return { jdk, maven: 'mvn' }
}

/** 试跑 `<command> -v`，能跑返回 true。 */
function commandExists(command) {
  const argv = wrapWindowsArgv([command, '-v'])
  const result = spawnSync(argv[0], argv.slice(1), { windowsHide: true, encoding: 'utf8', timeout: 60_000 })
  return result.status === 0
}

// ───────────────────────────── 子进程小工具 ─────────────────────────────

/**
 * Windows 上把非 `.exe` 的命令包进 `cmd.exe /d /s /c`（与 shared 的
 * `windowsCommandArgv` 同源；这里自带一份，测试不依赖运行层实现）。
 * @param {readonly string[]} argv - 原始命令。
 * @returns {string[]} 可直接 spawn 的 argv。
 */
function wrapWindowsArgv(argv) {
  if (process.platform !== 'win32') return [...argv]
  const [command, ...rest] = argv
  if (command === undefined) return []
  if (/\.exe$/iu.test(command)) return [...argv]
  return [process.env.ComSpec ?? 'cmd.exe', '/d', '/s', '/c', command, ...rest]
}

/** 杀掉进程树（Windows: taskkill /T；其它: SIGKILL）。 */
function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    return
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // 已经退出了
  }
}

/** pid 还活着吗（`process.kill(pid, 0)`；EPERM 也算活着）。 */
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * 跑一条一次性子进程并收集输出（超时杀进程树）。
 * @param {readonly string[]} argv - 命令与参数。
 * @param {{ cwd?: string, env?: Record<string,string>, timeoutMs?: number }} [options] - 选项。
 * @returns {Promise<{ code: number|null, out: string, err: string, timedOut: boolean }>}
 */
function run(argv, options = {}) {
  const spawnArgv = wrapWindowsArgv(argv)
  return new Promise((resolve) => {
    const child = spawn(spawnArgv[0], spawnArgv.slice(1), {
      cwd: options.cwd ?? ROOT,
      env: { ...process.env, ...(options.env ?? {}) },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    let timedOut = false
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true
            killTree(child.pid)
          }, options.timeoutMs)
    child.stdout.on('data', (chunk) => {
      out += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      err += String(chunk)
    })
    child.on('error', (error) => {
      if (timer !== undefined) clearTimeout(timer)
      resolve({ code: null, out, err: `${err}${String(error)}`, timedOut: false })
    })
    child.on('close', (code) => {
      if (timer !== undefined) clearTimeout(timer)
      resolve({ code, out, err, timedOut })
    })
  })
}

/** 输出尾部（失败原因有界）。 */
function tail(text, max = 1200) {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : trimmed.slice(trimmed.length - max)
}

/** 睡眠。 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 轮询直到 predicate 返回真值；超时抛错并带上现场（日志尾巴）。
 * @param {() => Promise<unknown>|unknown} predicate - 轮询体。
 * @param {{ timeoutMs: number, intervalMs?: number, label: string, detail?: () => string }} options - 选项。
 * @returns {Promise<any>} predicate 的真值结果。
 */
async function waitFor(predicate, options) {
  const interval = options.intervalMs ?? 200
  const deadline = Date.now() + options.timeoutMs
  for (;;) {
    const value = await predicate()
    if (value !== undefined && value !== false && value !== null) return value
    if (Date.now() >= deadline) {
      const detail = options.detail === undefined ? '' : `\n${options.detail()}`
      throw new Error(`timed out after ${String(options.timeoutMs)}ms waiting for ${options.label}${detail}`)
    }
    await sleep(interval)
  }
}

// ───────────────────────────── 网络 / HTTP ─────────────────────────────

/** 找一个当前可绑定的回环端口（listen(0) 让系统分配）。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

/** 端口现在能不能连上（清理断言用；不要用它探测 JDWP 就绪，见 jdwp-attach-tool 注释）。 */
function canConnect(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    const finish = (value) => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/**
 * GET 一个本机 HTTP 接口。
 * @param {number} port - 端口。
 * @param {string} pathname - 路径。
 * @param {number} [timeoutMs] - 超时。
 * @returns {Promise<{ status: number, body: string }>}
 */
function httpGet(port, pathname, timeoutMs = 3_000) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: pathname, timeout: timeoutMs }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => {
        body += chunk
      })
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }))
    })
    request.on('timeout', () => request.destroy(new Error('http timeout')))
    request.on('error', reject)
  })
}

// ───────────────────────────── 文件指纹 ─────────────────────────────

/** class 文件指纹：sha256 + size（编译是否真的产出新字节码）。 */
async function classFingerprint(file) {
  const bytes = await fs.readFile(file)
  return { hash: createHash('sha256').update(bytes).digest('hex'), size: bytes.length }
}

/** 两个指纹是否相同。 */
function sameFingerprint(left, right) {
  return left.hash === right.hash && left.size === right.size
}

// ───────────────────────────── 测试用 DevRuntimeHost ─────────────────────────────

/**
 * 造一个最小的真实 `DevRuntimeHost`：
 * - `runCommand` 真 spawn（mvn/javac/jcmd），超时杀进程树；
 * - `startRun` 真 spawn java（`raw` argv）；
 * - `watch` 真用 `fs.watch` 递归挂目录 + 防抖（与 runs 的通用 watcher 同形）；
 * - 端口探测用真 bind。
 *
 * @param {{ jdk: { home: string, java: string, javac: string, jcmd: string }, maven: string, settings: object }} options - 环境。
 * @returns {object} host + 可观测状态（runs / launchRecords / logs / closeAll）。
 */
function createHost(options) {
  const { jdk, maven, settings } = options
  /** 启动过的 run：runId → { request, record, handle }。 */
  const runs = new Map()
  /** startRun 的入参留档（断言"热更新没有偷偷重启进程"）。 */
  const launchRecords = []
  /** 宿主日志（dev loop 的 host.log；断言关键路径真的走过）。 */
  const logs = []
  /** 打开着的 fs watcher（清理用）。 */
  const watchers = new Set()
  let sequence = 0

  /** 合并环境变量。 */
  const envFor = (extra) => ({ ...process.env, ...(extra ?? {}) })

  /** 跑一条通用子进程（真实 spawn）。 */
  const runCommand = (argv, commandOptions) =>
    run(argv, {
      cwd: commandOptions.cwd,
      ...(commandOptions.env === undefined ? {} : { env: commandOptions.env }),
      ...(commandOptions.timeoutMs === undefined ? {} : { timeoutMs: commandOptions.timeoutMs }),
    })

  /** 起一个长跑 java 进程并包成 DevProcessHandle。 */
  const startRun = async (root, request) => {
    sequence += 1
    const runId = `e2e-run-${String(sequence)}`
    const cwd = path.resolve(root, request.cwd)
    const spawnArgv = wrapWindowsArgv(request.argv)
    let child
    try {
      child = spawn(spawnArgv[0], spawnArgv.slice(1), {
        cwd,
        env: envFor(request.env),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (cause) {
      return { ok: false, reason: `could not spawn the run: ${String(cause)}` }
    }

    const record = {
      runId,
      request,
      child,
      pid: child.pid,
      /** stdout + stderr 按到达顺序拼起来的日志（dev 会话的 Started/编译日志都从这里读）。 */
      log: '',
      out: '',
      err: '',
      settled: false,
      exitCode: undefined,
      failure: undefined,
      dev: request.dev,
      changeListeners: new Set(),
      exitListeners: new Set(),
      startedAt: Date.now(),
    }
    let resolveSettled
    record.settledPromise = new Promise((resolve) => {
      resolveSettled = resolve
    })

    const notifyChange = () => {
      for (const listener of [...record.changeListeners]) listener()
    }
    const settle = (code, failure) => {
      if (record.settled) return
      record.settled = true
      record.exitCode = code
      record.failure = failure ?? (code === 0 ? undefined : `the process exited with code ${String(code)}`)
      for (const listener of [...record.exitListeners]) listener()
      resolveSettled()
    }

    child.stdout.on('data', (chunk) => {
      const text = String(chunk)
      record.log += text
      record.out += text
      notifyChange()
    })
    child.stderr.on('data', (chunk) => {
      const text = String(chunk)
      record.log += text
      record.err += text
      notifyChange()
    })
    child.on('error', (error) => settle(null, String(error)))
    child.on('close', (code) => settle(code))

    const handle = {
      get runId() {
        return runId
      },
      get pid() {
        return record.pid
      },
      get live() {
        return !record.settled && child.exitCode === null
      },
      get logCursor() {
        return record.log.length
      },
      status() {
        if (!record.settled) return { status: 'running' }
        return {
          status: record.exitCode === 0 ? 'stopped' : 'failed',
          ...(record.failure === undefined ? {} : { failure: record.failure }),
        }
      },
      readLogs(offset) {
        const from = Math.max(0, Math.min(offset, record.log.length))
        return { text: record.log.slice(from), cursor: record.log.length }
      },
      patchDev(state) {
        record.dev = state
      },
      async stop() {
        if (record.settled) return { ok: true }
        killTree(record.pid)
        await record.settledPromise
        return { ok: true }
      },
      onChange(listener) {
        record.changeListeners.add(listener)
        return () => record.changeListeners.delete(listener)
      },
      onExit(listener) {
        record.exitListeners.add(listener)
        return () => record.exitListeners.delete(listener)
      },
    }

    runs.set(runId, { record, handle })
    launchRecords.push({ runId, argv: [...request.argv], cwd, at: Date.now() })
    return { ok: true, handle }
  }

  /** 通用目录监听：逐个目录 `fs.watch` + 防抖（与 runs 的通用 watcher 同形）。 */
  const watchDirectories = async (input) => {
    const opened = []
    const pending = new Set()
    let closed = false
    let timer
    const schedule = (file) => {
      pending.add(file)
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = undefined
        const batch = [...pending]
        pending.clear()
        if (!closed && batch.length > 0) input.onChange(batch)
      }, input.debounceMs)
    }
    const addDir = async (dir, depth) => {
      if (closed || depth > 32) return
      let entries
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      try {
        const watcher = watch(dir, (event, filename) => {
          if (closed) return
          const name = filename === null ? '' : filename.toString()
          if (name === '') {
            schedule(dir)
            return
          }
          const full = path.join(dir, name)
          schedule(full)
          if (event === 'rename') {
            void fs
              .stat(full)
              .then((stat) => {
                if (stat.isDirectory()) void addDir(full, depth + 1)
              })
              .catch(() => undefined)
          }
        })
        watcher.on('error', () => undefined)
        opened.push(watcher)
      } catch {
        return
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        await addDir(path.join(dir, entry.name), depth + 1)
      }
    }
    for (const dir of input.paths) await addDir(dir, 0)
    const handle = {
      watchedPaths: [...input.paths],
      close() {
        closed = true
        if (timer !== undefined) clearTimeout(timer)
        timer = undefined
        pending.clear()
        for (const watcher of opened) {
          try {
            watcher.close()
          } catch {
            // 已关闭
          }
        }
        opened.length = 0
      },
    }
    watchers.add(handle)
    return handle
  }

  /** 试绑回环端口。 */
  const canListen = (port) =>
    new Promise((resolve) => {
      const server = createServer()
      server.once('error', () => resolve(false))
      server.listen({ port, host: '127.0.0.1' }, () => server.close(() => resolve(true)))
    })

  /** 从首选端口往后找一个可绑定的端口。 */
  const findFreePort = async (preferred) => {
    for (let port = preferred; port < preferred + 50 && port <= 65_535; port += 1) {
      if (await canListen(port)) return port
    }
    throw new Error(`No free JDWP port near ${String(preferred)}.`)
  }

  const host = {
    settings: () => settings,
    toolchain: async () => ({
      runtime: jdk.java,
      compiler: jdk.javac,
      buildTool: maven,
      env: {
        JAVA_HOME: jdk.home,
        PATH: `${path.join(jdk.home, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`,
      },
    }),
    runCommand,
    startRun,
    watch: watchDirectories,
    canListen,
    findFreePort,
    log(level, message) {
      logs.push({ level, message, at: Date.now() })
    },
  }

  return {
    host,
    runs,
    launchRecords,
    logs,
    /** 关掉所有还开着的 watcher。 */
    closeAll() {
      for (const watcher of watchers) watcher.close()
      watchers.clear()
    },
  }
}

/** 测试用的 FsLike（只读 pom；`readMavenModules` 只用 resolve/stat/readText）。 */
function nodeFsLike() {
  return {
    resolve: async (target, options) => path.resolve(options?.cwd ?? ROOT, target),
    stat: async (target) => {
      try {
        const stat = await fs.stat(target)
        return {
          type: stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other',
          size: stat.size,
          version: `${String(stat.mtimeMs)}:${String(stat.size)}`,
        }
      } catch {
        return undefined
      }
    },
    readText: async (target) => fs.readFile(target, 'utf8'),
    listDir: async (target) => {
      const entries = await fs.readdir(target, { withFileTypes: true })
      return entries.map((entry) => ({
        name: entry.name,
        type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
        target: path.join(target, entry.name),
      }))
    },
  }
}

// ───────────────────────────── 夹具源码编辑 ─────────────────────────────

/**
 * 改 `whoami()` 的方法体（只改返回表达式 —— JDI 只能替换方法体）。
 *
 * @param {string} source - 当前源码。
 * @param {string|undefined} marker - 追加的标记；`undefined` = 恢复 v1。
 * @returns {string} 新源码。
 */
function sourceWithBehavior(source, marker) {
  const pattern = /return Greeting\.hello\("user-service"\)[^;]*;/u
  assert.match(
    source,
    pattern,
    'fixture source must keep the canonical method body (return Greeting.hello("user-service");)',
  )
  const canonical = 'return Greeting.hello("user-service");'
  const replacement =
    marker === undefined ? canonical : `return Greeting.hello("user-service") + " ${marker}";`
  return source.replace(pattern, replacement)
}

/**
 * 给 `UserServiceApplication` 加一个字段（**结构变化**：JDI 不能就地替换 schema）。
 *
 * 普通运行的 attach 会话换不了这类变化 —— 真机断言它必须**明确拒绝**、进程保住。
 * @param {string} source - 当前源码（v1 形态）。
 * @returns {string} 新源码。
 */
function sourceWithExtraField(source) {
  const anchor = '    @GetMapping("/whoami")'
  assert.ok(source.includes(anchor), 'fixture source must keep the /whoami mapping')
  return source.replace(anchor, `    private static final String E2E_STRUCTURAL_MARKER = "structural";\n\n${anchor}`)
}

/**
 * 真机用例的公共前置：离线 bootstrap（干净 checkout / target 被删时才编一次）。
 *
 * 用 `-am` 把 common 也编出来：之后热更新的单模块 `-pl user-service` 编译才能
 * 从 reactor 解析 com.shop:common（Maven 3.9 的 reactor 解析）。
 * @param {import('node:test').TestContext} t - 测试上下文（打印 SKIP 原因 / diagnostic）。
 * @returns {Promise<boolean>} 环境不具备（bootstrap 失败）时 false（调用方应 return）。
 */
async function ensureFixtureCompiled(t) {
  if (existsSync(CLASS_FILE) && existsSync(COMMON_CLASSES)) return true
  const started = Date.now()
  const built = await run([environment.maven, '-o', '-q', '-pl', BOOT_MODULE, '-am', '-DskipTests', 'compile'], {
    cwd: FIXTURE,
    timeoutMs: 240_000,
  })
  if (built.code !== 0) {
    t.skip(`boot-shop bootstrap compile failed (offline Maven dependencies missing?): ${tail(built.err || built.out)}`)
    return false
  }
  t.diagnostic(`bootstrap compile: ${String(Date.now() - started)}ms (fresh checkout)`)
  return true
}

// ───────────────────────────── 真机用例 ─────────────────────────────

const environment = detectEnvironment()

test(
  'boot-shop real-machine hot reload: start → attach → redefine → detach → no reload',
  { skip: environment.skip, timeout: 300_000 },
  async (t) => {
    const { jdk, maven } = environment
    /** 每一步的耗时（最终一起打出来）。 */
    const timings = {}

    // ── 0. 夹具源码回到 v1（上一次失败/中断可能留下 v2/v3） ──
    const originalSource = await fs.readFile(SOURCE_FILE, 'utf8')
    const baselineSource = sourceWithBehavior(originalSource, undefined)
    await fs.writeFile(SOURCE_FILE, baselineSource, 'utf8')
    t.diagnostic(`fixture: ${path.relative(ROOT, FIXTURE)} boot module=${BOOT_MODULE} main=${MAIN_CLASS}`)

    // ── 1. 离线 bootstrap：target/classes 不在（干净 checkout）时先构建一次 ──
    const bootstrapped = await ensureFixtureCompiled(t)
    if (!bootstrapped) return
    assert.ok(existsSync(CLASS_FILE), `bootstrap must produce ${CLASS_FILE}`)

    // ── 2. 端口与 host ──
    const webPort = await freePort()
    const jdwpBase = await freePort()
    assert.notEqual(webPort, jdwpBase, 'web and JDWP ports must differ')
    const settings = {
      devEnabled: true,
      devJavaPath: jdk.java,
      devMavenCommand: maven,
      devJdwpPort: jdwpBase,
      devJvmArgs: [],
      devExtraClasspath: [],
      devCompileTimeoutMs: 240_000,
      devDebounceMs: 150,
      devJrebelJar: '',
      devUseJbr: false,
      devAllowOnline: false,
    }
    const hostState = createHost({ jdk, maven, settings })
    const { host } = hostState
    const fsLike = nodeFsLike()
    let loop
    let runEntry
    /** 启动参数里定死的 JDWP 端口（清理断言用）。 */
    let preloadedJdwpPort = 0
    const testStarted = Date.now()

    /** 现场快照（超时/失败时打出来）。 */
    const dump = () => {
      const lines = []
      lines.push('--- host logs (last 20) ---')
      for (const entry of hostState.logs.slice(-20)) lines.push(`[${entry.level}] ${entry.message}`)
      const run = runEntry
      if (run !== undefined) {
        lines.push('--- run log (last 4000 chars) ---')
        lines.push(tail(run.record.log, 4000))
        if (run.record.dev !== undefined) {
          lines.push(`--- dev state: ${JSON.stringify(run.record.dev)}`)
        }
      }
      return lines.join('\n')
    }

    try {
      // ── 3. 普通运行：java @argfile + onjcmd=y 预装 JDWP（不监听、不挂起） ──
      const { JvmDevLoop } = await import(pathToFileURL(LANG_JAVA_LOOP).href)
      loop = new JvmDevLoop({ context: { root: FIXTURE, host }, fs: () => fsLike })
      const request = {
        label: 'boot-shop e2e',
        kind: 'maven',
        module: BOOT_MODULE,
        entryPoint: MAIN_CLASS,
        cwd: BOOT_MODULE,
        expectedPort: webPort,
        programArgs: [`--server.port=${String(webPort)}`],
      }

      /*
       * 先 prepare 再 startPlain：prepare 的结果会进 loop 的计划缓存，startPlain
       * 直接复用 —— 否则两处都会各跑一遍 `dependency:tree`/`build-classpath`。
       * 之后再拿同一份 plan 去 attach（plan key 必须与启动身份一致）。
       */
      const prepareStarted = Date.now()
      const plan = await loop.prepare(request)
      timings.prepareMs = Date.now() - prepareStarted
      assert.equal(plan.bootModule, BOOT_MODULE)
      assert.equal(plan.mainClass, MAIN_CLASS)
      assert.ok(plan.classpathEntries.length > 0, 'dev plan must have a classpath')

      const startStarted = Date.now()
      const started = await loop.startPlain(request, {})
      timings.startMs = Date.now() - startStarted
      assert.equal(started.ok, true, `startPlain failed: ${String(started.reason)}`)
      assert.ok(typeof started.runId === 'string' && started.runId !== '')
      runEntry = hostState.runs.get(started.runId)
      assert.ok(runEntry !== undefined, 'the host must have the run instance')
      const { handle, record } = runEntry
      const pid = record.pid
      assert.ok(Number.isInteger(pid) && pid > 0, `must know the process pid, got ${String(pid)}`)
      const runId = started.runId

      // 启动方式必须是 `java @argfile`（ADR-0007），且 argfile 里带 onjcmd=y 预装 JDWP。
      assert.equal(hostState.launchRecords.length, 1)
      const launch = hostState.launchRecords[0]
      assert.match(launch.argv[0], /java(?:\.exe)?$/iu, 'the run must be launched with java')
      assert.ok(launch.argv[1].startsWith('@'), `the run must use @argfile, got: ${launch.argv.slice(0, 3).join(' ')}`)
      const argfileText = await fs.readFile(launch.argv[1].slice(1), 'utf8')
      assert.match(argfileText, /onjcmd=y/u, 'the plain run must preload JDWP with onjcmd=y (no listener, no suspend)')
      const jdwpPort = Number(/address=127\.0\.0\.1:(\d+)/u.exec(argfileText)?.[1] ?? '0')
      assert.ok(jdwpPort > 0, `the argfile must pin a JDWP port, got:\n${argfileText}`)
      assert.match(argfileText, new RegExp(`--server\\.port=${String(webPort)}`, 'u'))
      preloadedJdwpPort = jdwpPort
      t.diagnostic(
        `run started: id=${runId} pid=${String(pid)} jdwp(preloaded)=${String(jdwpPort)} ` +
          `prepare=${String(timings.prepareMs)}ms start=${String(timings.startMs)}ms`,
      )

      // ── 4. 等应用真的起来（HTTP /whoami 返回 v1） ──
      const bootStarted = Date.now()
      const v1Body = await waitFor(
        async () => {
          try {
            const response = await httpGet(webPort, '/whoami')
            return response.status === 200 ? response.body : undefined
          } catch {
            return undefined
          }
        },
        { timeoutMs: 120_000, intervalMs: 250, label: `boot-shop /whoami on 127.0.0.1:${String(webPort)}`, detail: dump },
      )
      timings.bootMs = Date.now() - bootStarted
      assert.equal(v1Body, V1_BODY, 'the fresh application must return the original behaviour')
      assert.equal(processAlive(pid), true)
      t.diagnostic(`application ready: /whoami="${v1Body}" in ${String(timings.bootMs)}ms`)

      // ── 5. 开启热更新：attach（jcmd VM.start_java_debugging + 建 JDI 会话） ──
      const attachStarted = Date.now()
      const attached = await loop.attach(runId, handle, plan)
      timings.attachMs = Date.now() - attachStarted
      assert.equal(attached.ok, true, `attach failed: ${String(attached.reason ?? attached.code)}`)
      assert.ok(attached.state !== undefined)
      assert.equal(
        attached.state.debugEndpoint?.port,
        jdwpPort,
        'attach must use the port pinned on the launch command line',
      )
      assert.equal(
        attached.state.warnings.filter((warning) => warning.code.startsWith('jdwp-')).length,
        0,
        `hot reload attach must not report JDWP problems: ${JSON.stringify(attached.state.warnings)}`,
      )
      // 宿主日志是"路径真的走过"的旁证：jdwp 是本次打开的（already=false）。
      assert.ok(
        hostState.logs.some((entry) => entry.message.includes(`hot reload attach id=${runId}`) && /already=false/u.test(entry.message)),
        `expected a "hot reload attach ... already=false" log entry, got: ${JSON.stringify(hostState.logs.map((entry) => entry.message).slice(-8))}`,
      )
      assert.ok(
        hostState.logs.some((entry) => entry.message.includes(`hot reload attach id=${runId}`)),
        'expected the attach log line',
      )
      await waitFor(() => (loop.stateOf(runId)?.phase === 'watching' ? true : undefined), {
        timeoutMs: 30_000,
        label: 'hot reload session watching',
        detail: dump,
      })
      const watching = loop.stateOf(runId)
      assert.ok(watching.watchedModules.includes(BOOT_MODULE), `watcher must watch ${BOOT_MODULE}: ${String(watching.watchedModules)}`)
      t.diagnostic(
        `hot reload attached: jdwp=${String(jdwpPort)} portOpen→JDI ok, watched=${watching.watchedModules.join(',')} ` +
          `(${String(timings.attachMs)}ms)`,
      )

      // ── 6. jcmd 侧证据：监听已经起来了（再调一次是幂等的 already active） ──
      const jcmdStarted = Date.now()
      const jcmd = await run([jdk.jcmd, String(pid), 'VM.start_java_debugging'], { timeoutMs: 30_000 })
      timings.jcmdMs = Date.now() - jcmdStarted
      assert.equal(jcmd.code, 0, `jcmd failed: ${tail(jcmd.err || jcmd.out)}`)
      assert.match(jcmd.out, /Debugging is already active/iu, `expected "already active", got:\n${jcmd.out}`)
      assert.match(jcmd.out, new RegExp(`127\\.0\\.0\\.1:${String(jdwpPort)}`, 'u'))
      t.diagnostic(`jcmd: VM.start_java_debugging → already active on 127.0.0.1:${String(jdwpPort)}`)

      // ── 7. 改方法体 → 保存 → 编译 + JDI redefine 生效（进程不重启） ──
      const fingerprintBefore = await classFingerprint(CLASS_FILE)
      const reloadStarted = Date.now()
      await fs.writeFile(SOURCE_FILE, sourceWithBehavior(baselineSource, MARKER_V2), 'utf8')
      const reloadedState = await waitFor(
        () => {
          const state = loop.stateOf(runId)
          return state?.lastReload?.kind === 'hot-reloaded' ? state : undefined
        },
        { timeoutMs: 120_000, intervalMs: 100, label: 'hot-reloaded dev state after editing the method body', detail: dump },
      )
      timings.reloadMs = Date.now() - reloadStarted
      assert.equal(reloadedState.phase, 'watching')
      assert.equal(reloadedState.lastCompile?.ok, true, `the module compile must succeed: ${JSON.stringify(reloadedState.lastCompile)}`)
      assert.ok((reloadedState.lastReload?.count ?? 0) >= 1, 'at least one class must have been redefined in place')
      const fingerprintAfter = await classFingerprint(CLASS_FILE)
      assert.equal(
        sameFingerprint(fingerprintBefore, fingerprintAfter),
        false,
        'the compile step must produce new bytecode for the edited class',
      )

      // 行为变化是"JVM 里真的换了字节码"的唯一可信证据（不是只看状态字段）。
      const v2Body = await waitFor(
        async () => {
          const response = await httpGet(webPort, '/whoami')
          return response.status === 200 && response.body === V2_BODY ? response.body : undefined
        },
        { timeoutMs: 20_000, intervalMs: 200, label: `/whoami to return "${V2_BODY}" after the in-place redefine`, detail: dump },
      )
      assert.equal(v2Body, V2_BODY)

      // 进程身份不变 + 没有整进程重启（startRun 只调用过一次）。
      assert.equal(record.pid, pid, 'hot reload must not change the process pid')
      assert.equal(handle.runId, runId, 'hot reload must not move the session to another run')
      assert.equal(hostState.launchRecords.length, 1, 'hot reload must not spawn a replacement process')
      assert.equal(processAlive(pid), true, 'the process must still be alive after the in-place redefine')
      const stateAfter = loop.stateOf(runId)
      assert.equal(stateAfter?.lastReload?.kind, 'hot-reloaded')
      t.diagnostic(
        `hot reload: /whoami "${V1_BODY}" → "${V2_BODY}" in ${String(timings.reloadMs)}ms; ` +
          `pid=${String(pid)} unchanged, process restarts=0, classes=${String(reloadedState.lastReload.count)}`,
      )

      // ── 8. 关闭热更新：只摘 watcher，进程照跑 ──
      const detached = loop.detach(runId)
      assert.equal(detached.ok, true, `detach failed: ${String(detached.reason)}`)
      assert.equal(loop.stateOf(runId), undefined, 'a detached run must have no dev state')
      assert.equal(processAlive(pid), true, 'detach must not stop the run process')
      const compileLogsAtDetach = hostState.logs.filter((entry) => entry.message.includes('compile module=')).length
      const fingerprintAtDetach = await classFingerprint(CLASS_FILE)
      t.diagnostic('hot reload detached: watcher closed, process still alive')

      // ── 9. detach 之后再改一次：不应再编译/重载（"关了就是关了"） ──
      await fs.writeFile(SOURCE_FILE, sourceWithBehavior(baselineSource, MARKER_V3), 'utf8')
      // 足够覆盖 watcher 防抖（150ms）+ 一次编译的时间；没有 watcher 时什么都不该发生。
      await sleep(4_000)
      const fingerprintAfterDetach = await classFingerprint(CLASS_FILE)
      assert.equal(
        sameFingerprint(fingerprintAtDetach, fingerprintAfterDetach),
        true,
        'after detach, saving a source file must not compile the module',
      )
      assert.equal(
        hostState.logs.filter((entry) => entry.message.includes('compile module=')).length,
        compileLogsAtDetach,
        'after detach, no new compile must be started',
      )
      const v2Still = await httpGet(webPort, '/whoami')
      assert.equal(v2Still.body, V2_BODY, 'after detach, the running process must keep the last hot-reloaded behaviour')
      assert.equal(record.pid, pid)
      assert.equal(hostState.launchRecords.length, 1)
      assert.equal(processAlive(pid), true)
      t.diagnostic(`post-detach save: no compile / no reload / pid=${String(pid)} stable, /whoami still "${V2_BODY}"`)
    } finally {
      // ── 10. 清理：恢复夹具源码、停进程、关 watcher（无论断言成败都要做） ──
      try {
        await fs.writeFile(SOURCE_FILE, baselineSource, 'utf8')
      } catch {
        // 源码恢复失败不掩盖真正的断言失败
      }
      try {
        loop?.dispose()
      } catch {
        // dispose 失败不影响清理
      }
      try {
        await runEntry?.handle.stop()
      } catch {
        // 已退出
      }
      hostState.closeAll()
    }

    // ── 11. 清理好之后：pid 没了、web 端口与 JDWP 端口都释放了 ──
    if (runEntry !== undefined) {
      const pid = runEntry.record.pid
      await waitFor(() => (processAlive(pid) ? undefined : true), {
        timeoutMs: 15_000,
        label: `process ${String(pid)} to exit`,
      })
      await waitFor(async () => ((await canConnect(webPort)) ? undefined : true), {
        timeoutMs: 15_000,
        label: `web port ${String(webPort)} to be released`,
      })
      if (preloadedJdwpPort > 0) {
        await waitFor(async () => ((await canConnect(preloadedJdwpPort)) ? undefined : true), {
          timeoutMs: 15_000,
          label: `JDWP port ${String(preloadedJdwpPort)} to be released`,
        })
      }
      t.diagnostic(
        `cleanup: pid ${String(pid)} gone, web:${String(webPort)} and jdwp:${String(preloadedJdwpPort)} released`,
      )
    }

    // 收尾时源码必须与 v1 一致（不把 e2e 的改动留在工作树里）。
    const restored = await fs.readFile(SOURCE_FILE, 'utf8')
    assert.equal(restored, baselineSource, 'the e2e must restore the fixture source to its original v1 body')

    t.diagnostic(
      `timings: prepare=${String(timings.prepareMs ?? 0)}ms start=${String(timings.startMs ?? 0)}ms ` +
        `boot=${String(timings.bootMs ?? 0)}ms attach=${String(timings.attachMs ?? 0)}ms ` +
        `reload=${String(timings.reloadMs ?? 0)}ms total=${String(Date.now() - testStarted)}ms`,
    )
  },
)

test(
  'boot-shop real-machine: a structural change on a plain run is refused (process kept)',
  { skip: environment.skip, timeout: 300_000 },
  async (t) => {
    const { jdk, maven } = environment
    const testStarted = Date.now()

    // ── 0. 夹具源码回到 v1；补一次离线 bootstrap（干净 checkout 时） ──
    const originalSource = await fs.readFile(SOURCE_FILE, 'utf8')
    const baselineSource = sourceWithBehavior(originalSource, undefined)
    await fs.writeFile(SOURCE_FILE, baselineSource, 'utf8')
    const bootstrapped = await ensureFixtureCompiled(t)
    if (!bootstrapped) return
    t.diagnostic(`fixture: ${path.relative(ROOT, FIXTURE)} (structural-change refusal case)`)

    const webPort = await freePort()
    const jdwpBase = await freePort()
    assert.notEqual(webPort, jdwpBase, 'web and JDWP ports must differ')
    const settings = {
      devEnabled: true,
      devJavaPath: jdk.java,
      devMavenCommand: maven,
      devJdwpPort: jdwpBase,
      devJvmArgs: [],
      devExtraClasspath: [],
      devCompileTimeoutMs: 240_000,
      devDebounceMs: 150,
      devJrebelJar: '',
      devUseJbr: false,
      devAllowOnline: false,
    }
    const hostState = createHost({ jdk, maven, settings })
    const { host } = hostState
    const fsLike = nodeFsLike()
    let loop
    let runEntry
    /** 启动参数里定死的 JDWP 端口（清理断言用）。 */
    let preloadedJdwpPort = 0

    /** 现场快照（超时/失败时打出来）。 */
    const dump = () => {
      const lines = []
      lines.push('--- host logs (last 20) ---')
      for (const entry of hostState.logs.slice(-20)) lines.push(`[${entry.level}] ${entry.message}`)
      const run = runEntry
      if (run !== undefined) {
        lines.push('--- run log (last 4000 chars) ---')
        lines.push(tail(run.record.log, 4000))
        if (run.record.dev !== undefined) lines.push(`--- dev state: ${JSON.stringify(run.record.dev)}`)
      }
      return lines.join('\n')
    }

    try {
      // ── 1. 普通运行（不带 devtools 的 java @argfile）→ 等应用起来 ──
      const { JvmDevLoop } = await import(pathToFileURL(LANG_JAVA_LOOP).href)
      loop = new JvmDevLoop({ context: { root: FIXTURE, host }, fs: () => fsLike })
      const request = {
        label: 'boot-shop e2e structural',
        kind: 'maven',
        module: BOOT_MODULE,
        entryPoint: MAIN_CLASS,
        cwd: BOOT_MODULE,
        expectedPort: webPort,
        programArgs: [`--server.port=${String(webPort)}`],
      }
      const plan = await loop.prepare(request)
      const started = await loop.startPlain(request, {})
      assert.equal(started.ok, true, `startPlain failed: ${String(started.reason)}`)
      runEntry = hostState.runs.get(started.runId)
      assert.ok(runEntry !== undefined, 'the host must have the run instance')
      const { handle, record } = runEntry
      const pid = record.pid
      const runId = started.runId
      assert.ok(Number.isInteger(pid) && pid > 0, `must know the process pid, got ${String(pid)}`)
      const launch = hostState.launchRecords[0]
      const argfileText = await fs.readFile(launch.argv[1].slice(1), 'utf8')
      preloadedJdwpPort = Number(/address=127\.0\.0\.1:(\d+)/u.exec(argfileText)?.[1] ?? '0')
      assert.ok(preloadedJdwpPort > 0, `the argfile must pin a JDWP port, got:\n${argfileText}`)

      const v1Body = await waitFor(
        async () => {
          try {
            const response = await httpGet(webPort, '/whoami')
            return response.status === 200 ? response.body : undefined
          } catch {
            return undefined
          }
        },
        { timeoutMs: 120_000, intervalMs: 250, label: `boot-shop /whoami on 127.0.0.1:${String(webPort)}`, detail: dump },
      )
      assert.equal(v1Body, V1_BODY)
      t.diagnostic(`run started: id=${runId} pid=${String(pid)} jdwp=${String(preloadedJdwpPort)}; /whoami=v1`)

      // ── 2. 开热更新（attach 到普通 run：jcmd 开 JDWP + JDI 会话） ──
      const attached = await loop.attach(runId, handle, plan)
      assert.equal(attached.ok, true, `attach failed: ${String(attached.reason ?? attached.code)}`)
      await waitFor(() => (loop.stateOf(runId)?.phase === 'watching' ? true : undefined), {
        timeoutMs: 30_000,
        label: 'hot reload session watching',
        detail: dump,
      })
      t.diagnostic('hot reload attached to the plain run')

      // ── 3. 保存一个**结构变化**（给主类加字段）→ 必须明确拒绝，进程保住 ──
      await fs.writeFile(SOURCE_FILE, sourceWithExtraField(baselineSource), 'utf8')
      const refusedState = await waitFor(
        () => {
          const state = loop.stateOf(runId)
          return state?.phase === 'failed' && state.lastReload?.kind === 'failed' ? state : undefined
        },
        { timeoutMs: 120_000, intervalMs: 100, label: 'an explicit hot reload refusal after a structural change', detail: dump },
      )
      const codes = refusedState.warnings.map((warning) => warning.code)
      assert.ok(
        codes.includes('hot-reload-not-hot-swappable'),
        `a refused structural change must leave a visible warning, got codes: ${JSON.stringify(codes)}`,
      )
      // 宿主诊断统一用英文；拒绝必须同时给"为什么 / 怎么办 / 进程还在"。
      assert.match(
        refusedState.lastReload?.reason ?? '',
        /not started in debug mode/u,
        `the refusal reason must explain why (English host diagnostics): ${String(refusedState.lastReload?.reason)}`,
      )
      assert.match(
        refusedState.lastReload?.reason ?? '',
        /Rerun this instance/u,
        'the refusal must tell the user what to do',
      )
      assert.match(
        refusedState.lastReload?.reason ?? '',
        /still running|not restarted/u,
        'the refusal must state that the process was kept',
      )
      // 客户端按稳定 code 本地化，不解析英文文案 —— 这条是契约。
      assert.equal(
        refusedState.lastReload?.code,
        'not-hot-swappable',
        `a refused structural change must expose the stable code the client localises from: ${String(refusedState.lastReload?.code)}`,
      )

      // 进程身份不变 + **没有**替代进程（旧「重新 launch」路径已退役）。
      assert.equal(record.pid, pid, 'a refused structural change must not change the process pid')
      assert.equal(handle.runId, runId, 'a refused structural change must not move the session to another run')
      assert.equal(
        hostState.launchRecords.length,
        1,
        'a refused structural change must not spawn a replacement process',
      )
      assert.equal(processAlive(pid), true, 'the process must still be alive after the refusal')

      // 运行中的字节码没变：拒绝之后 /whoami 仍是 v1（没有任何静默重启）。
      const stillV1 = await httpGet(webPort, '/whoami')
      assert.equal(stillV1.status, 200)
      assert.equal(stillV1.body, V1_BODY, 'a refused structural change must leave the running bytecode untouched')
      t.diagnostic(
        `structural change refused: phase=${refusedState.phase} codes=${codes.join(',')} ` +
          `pid=${String(pid)} unchanged, process alive, /whoami still v1`,
      )
    } finally {
      // ── 4. 清理：恢复夹具源码、摘 watcher、停进程、关 watcher ──
      try {
        await fs.writeFile(SOURCE_FILE, baselineSource, 'utf8')
      } catch {
        // 源码恢复失败不掩盖真正的断言失败
      }
      try {
        loop?.dispose()
      } catch {
        // dispose 失败不影响清理
      }
      try {
        await runEntry?.handle.stop()
      } catch {
        // 已退出
      }
      hostState.closeAll()
    }

    // ── 5. 清理好之后：pid 没了、端口都释放了，源码回到 v1 ──
    if (runEntry !== undefined) {
      const pid = runEntry.record.pid
      await waitFor(() => (processAlive(pid) ? undefined : true), {
        timeoutMs: 15_000,
        label: `process ${String(pid)} to exit`,
      })
      await waitFor(async () => ((await canConnect(webPort)) ? undefined : true), {
        timeoutMs: 15_000,
        label: `web port ${String(webPort)} to be released`,
      })
      if (preloadedJdwpPort > 0) {
        await waitFor(async () => ((await canConnect(preloadedJdwpPort)) ? undefined : true), {
          timeoutMs: 15_000,
          label: `JDWP port ${String(preloadedJdwpPort)} to be released`,
        })
      }
    }
    const restored = await fs.readFile(SOURCE_FILE, 'utf8')
    assert.equal(restored, baselineSource, 'the e2e must restore the fixture source to its original v1 body')
    t.diagnostic(`cleanup: pid gone, web:${String(webPort)} and jdwp:${String(preloadedJdwpPort)} released; ` +
      `total=${String(Date.now() - testStarted)}ms`)
  },
)

/*
 * 第三个真机用例：**devtools 在 classpath 上**时，结构变化必须走「Spring 容器重启」，
 * 既不是 JDI 热替换，也不是拒绝，更不是偷偷换一个进程。
 *
 * 与上一个用例只差启动路径（断言不重叠）：
 * - 上一个走 `startPlain`（普通运行 + attach）：会话被硬编码成 `devtools: false`，
 *   结构变化只能明确拒绝（进程保住）；
 * - 这一个走 `loop.start(...)`（dev 启动）：`plan.devtools === true`，
 *   `spring-boot-devtools` 负责重启 Spring 上下文、**进程不退出**。
 *
 * 断言全部来自真机事实，不读实现里的布尔量：
 * - 计划里 devtools 必须真的在 classpath 上（本机由 `findDevtoolsJar` 从 `~/.m2`
 *   注入，夹具 pom 并没有声明它）；缺 jar 时**明确 SKIP 并说缺什么**，不假绿；
 * - 启动走的是 dev-start 宿主日志（`dev start ... strategy=devtools`），不是 startPlain；
 * - 状态 `lastReload.kind === 'restarted'`（容器重启，不是 `hot-reloaded`），
 *   决策文案点名 spring-boot-devtools；
 * - `pid` 前后一致 + `host.startRun` 只调用一次 —— 容器重启不是整进程重启；
 * - 进程日志里出现**第二条** `Started ... in ... seconds`（上下文真的又起了一次）；
 * - 重启后 HTTP `/whoami` 重新可用（应用真的回来了，不是状态字段自说自话）。
 */
test(
  'boot-shop real-machine: a structural change on a devtools dev run restarts the Spring container (process kept)',
  { skip: environment.skip, timeout: 300_000 },
  async (t) => {
    const { jdk, maven } = environment
    const testStarted = Date.now()

    // ── 0. 夹具源码回到 v1；补一次离线 bootstrap（复用前两个用例的公共前置） ──
    const originalSource = await fs.readFile(SOURCE_FILE, 'utf8')
    const baselineSource = sourceWithBehavior(originalSource, undefined)
    await fs.writeFile(SOURCE_FILE, baselineSource, 'utf8')
    const bootstrapped = await ensureFixtureCompiled(t)
    if (!bootstrapped) return
    t.diagnostic(`fixture: ${path.relative(ROOT, FIXTURE)} (devtools container-restart case)`)

    const webPort = await freePort()
    const jdwpBase = await freePort()
    assert.notEqual(webPort, jdwpBase, 'web and JDWP ports must differ')
    const settings = {
      devEnabled: true,
      devJavaPath: jdk.java,
      devMavenCommand: maven,
      devJdwpPort: jdwpBase,
      devJvmArgs: [],
      devExtraClasspath: [],
      devCompileTimeoutMs: 240_000,
      devDebounceMs: 150,
      devJrebelJar: '',
      devUseJbr: false,
      devAllowOnline: false,
    }
    const hostState = createHost({ jdk, maven, settings })
    const { host } = hostState
    const fsLike = nodeFsLike()
    let loop
    let runEntry
    /** 启动参数里定死的 JDWP 端口（清理断言用）。 */
    let preloadedJdwpPort = 0

    /** 现场快照（超时/失败时打出来）。 */
    const dump = () => {
      const lines = []
      lines.push('--- host logs (last 25) ---')
      for (const entry of hostState.logs.slice(-25)) lines.push(`[${entry.level}] ${entry.message}`)
      const run = runEntry
      if (run !== undefined) {
        lines.push('--- run log (last 5000 chars) ---')
        lines.push(tail(run.record.log, 5000))
        if (run.record.dev !== undefined) lines.push(`--- dev state: ${JSON.stringify(run.record.dev)}`)
      }
      return lines.join('\n')
    }

    /** 进程日志里 `Started ... in ... seconds` 的条数（容器重启后必须变多）。 */
    const startedLogLines = () => (runEntry?.record.log.match(/Started\s+\S+\s+in\s+[\d.]+\s+seconds/gu) ?? []).length

    try {
      // ── 1. dev 启动路径的计划：devtools 必须真的在 classpath 上 ──
      const { JvmDevLoop } = await import(pathToFileURL(LANG_JAVA_LOOP).href)
      loop = new JvmDevLoop({ context: { root: FIXTURE, host }, fs: () => fsLike })
      const request = {
        label: 'boot-shop e2e devtools',
        kind: 'maven',
        module: BOOT_MODULE,
        entryPoint: MAIN_CLASS,
        cwd: BOOT_MODULE,
        expectedPort: webPort,
        programArgs: [`--server.port=${String(webPort)}`],
      }
      const plan = await loop.prepare(request)
      assert.equal(plan.bootModule, BOOT_MODULE)
      assert.equal(plan.mainClass, MAIN_CLASS)
      if (plan.devtools !== true) {
        // 不假绿：这台机器没有 devtools jar 时说清楚缺什么，绝不降级断言去凑通过。
        const missing = plan.warnings.find((warning) => warning.code === 'devtools-missing')
        t.skip(
          `spring-boot-devtools is not on the dev classpath (${missing?.message ?? 'plan.devtools=false'}); ` +
            'the container-restart case needs the jar in the local Maven repository',
        )
        return
      }
      assert.equal(
        plan.strategy,
        'devtools',
        `devtools on the classpath must select the devtools reload strategy, got: ${plan.strategy}`,
      )
      assert.ok(
        plan.classpathEntries.some((entry) => /spring-boot-devtools-[^/\\]+\.jar$/u.test(entry)),
        `the dev classpath must contain the spring-boot-devtools jar: ${JSON.stringify(
          plan.classpathEntries.filter((entry) => /devtools/u.test(entry)),
        )}`,
      )
      // 夹具 pom 没声明 devtools —— 能进 classpath 只能是 findDevtoolsJar 的自动注入。
      assert.ok(
        plan.warnings.some((warning) => warning.code === 'devtools-injected'),
        `the fixture pom has no devtools dependency, so the plan must show the injection warning: ${JSON.stringify(
          plan.warnings.map((warning) => warning.code),
        )}`,
      )
      t.diagnostic(
        `dev plan: strategy=${plan.strategy} devtools=${String(plan.devtools)} ` +
          `warnings=${plan.warnings.map((warning) => warning.code).join(',')}`,
      )

      // ── 2. dev 启动（不是 startPlain）：进程由 dev 会话拥有，plan.devtools 生效 ──
      const started = await loop.start(request, {})
      assert.equal(started.ok, true, `dev start failed: ${String(started.reason)}`)
      assert.ok(typeof started.runId === 'string' && started.runId !== '')
      assert.equal(started.state?.strategy, 'devtools', 'the started dev state must carry the devtools strategy')
      runEntry = hostState.runs.get(started.runId)
      assert.ok(runEntry !== undefined, 'the host must have the run instance')
      const { handle, record } = runEntry
      const pid = record.pid
      const runId = started.runId
      assert.ok(Number.isInteger(pid) && pid > 0, `must know the process pid, got ${String(pid)}`)

      // 启动方式必须是 `java @argfile`，且 argfile 真的带上了 devtools 的重启开关。
      assert.equal(hostState.launchRecords.length, 1)
      const launch = hostState.launchRecords[0]
      assert.match(launch.argv[0], /java(?:\.exe)?$/iu, 'the run must be launched with java')
      assert.ok(launch.argv[1].startsWith('@'), `the run must use @argfile, got: ${launch.argv.slice(0, 3).join(' ')}`)
      const argfileText = await fs.readFile(launch.argv[1].slice(1), 'utf8')
      assert.match(argfileText, /spring-boot-devtools-[^/\\\s"]+\.jar/u, 'the devtools jar must be on the launch classpath')
      assert.match(
        argfileText,
        /spring\.devtools\.restart\.enabled=true/u,
        'a devtools dev run must enable the context restart watcher',
      )
      assert.match(
        argfileText,
        /spring\.devtools\.restart\.trigger-file=/u,
        'a devtools dev run must reload only when the session touches the trigger file',
      )
      preloadedJdwpPort = Number(/address=127\.0\.0\.1:(\d+)/u.exec(argfileText)?.[1] ?? '0')
      assert.ok(preloadedJdwpPort > 0, `the argfile must pin a JDWP port, got:\n${argfileText}`)
      // 宿主日志是"dev 启动路径真的走过"的旁证（startPlain 不写这条）。
      assert.ok(
        hostState.logs.some(
          (entry) => entry.message.includes(`dev start id=${runId}`) && entry.message.includes('strategy=devtools'),
        ),
        `expected a "dev start ... strategy=devtools" host log, got: ${JSON.stringify(
          hostState.logs.map((entry) => entry.message).slice(-8),
        )}`,
      )
      t.diagnostic(
        `dev run started: id=${runId} pid=${String(pid)} strategy=devtools jdwp(preloaded)=${String(preloadedJdwpPort)}`,
      )

      // ── 3. 等 dev 会话进入监听 + 应用真的起来（HTTP /whoami = v1） ──
      await waitFor(() => (loop.stateOf(runId)?.phase === 'watching' ? true : undefined), {
        timeoutMs: 60_000,
        label: 'dev session watching',
        detail: dump,
      })
      const watchingState = loop.stateOf(runId)
      assert.equal(watchingState?.strategy, 'devtools')
      assert.ok(
        watchingState?.watchedModules.includes(BOOT_MODULE),
        `watcher must watch ${BOOT_MODULE}: ${String(watchingState?.watchedModules)}`,
      )
      const v1Body = await waitFor(
        async () => {
          try {
            const response = await httpGet(webPort, '/whoami')
            return response.status === 200 ? response.body : undefined
          } catch {
            return undefined
          }
        },
        { timeoutMs: 120_000, intervalMs: 250, label: `boot-shop /whoami on 127.0.0.1:${String(webPort)}`, detail: dump },
      )
      assert.equal(v1Body, V1_BODY, 'the fresh application must return the original behaviour')
      assert.equal(processAlive(pid), true)
      const startedLinesBefore = startedLogLines()
      assert.ok(
        startedLinesBefore >= 1,
        `the running application must have logged "Started ... in ... seconds" before the structural change\n${tail(record.log, 2000)}`,
      )
      t.diagnostic(
        `application ready: /whoami="${v1Body}", watched=${watchingState?.watchedModules.join(',')}, ` +
          `Started lines=${String(startedLinesBefore)}`,
      )

      // ── 4. 结构变化（给主类加字段）：JDI 换不了 → devtools 重启 Spring 上下文，进程不动 ──
      const reloadStarted = Date.now()
      await fs.writeFile(SOURCE_FILE, sourceWithExtraField(baselineSource), 'utf8')
      const restartedState = await waitFor(
        () => {
          const state = loop.stateOf(runId)
          return state?.lastReload?.kind === 'restarted' ? state : undefined
        },
        { timeoutMs: 180_000, intervalMs: 100, label: 'a devtools container restart after a structural change', detail: dump },
      )
      const restartMs = Date.now() - reloadStarted

      // 状态必须是「重启」，不是「就地热替换」：这是两种不同的用户可观察结果。
      assert.equal(restartedState.lastReload?.kind, 'restarted', 'the reload must report a restart, not a hot swap')
      assert.equal(restartedState.phase, 'watching', `a successful container restart ends in watching, got ${restartedState.phase}`)
      assert.equal(restartedState.lastCompile?.ok, true, `the module compile must succeed: ${JSON.stringify(restartedState.lastCompile)}`)
      assert.ok((restartedState.lastReload?.count ?? 0) >= 1, 'the restart must report the number of changed classes')
      // 决策文案必须点名 devtools / Spring 上下文（本地化按稳定 code 做，这里只取机制证据）。
      assert.match(
        restartedState.message ?? '',
        /spring-boot-devtools|Spring context/iu,
        `the reload message must name the devtools container restart, got: ${String(restartedState.message)}`,
      )
      // JDI 先明确拒绝了结构变化，会话才回落到容器重启（真机证据，不是猜的）。
      assert.ok(
        restartedState.warnings.some((warning) => warning.code === 'hot-reload-fallback'),
        `the structural change must first be rejected by JDI and then fall back to devtools, got codes: ${JSON.stringify(
          restartedState.warnings.map((warning) => warning.code),
        )}`,
      )

      // 进程身份不变 + 没有替代进程：容器重启不是整进程重启。
      assert.equal(record.pid, pid, 'a container restart must not change the process pid')
      assert.equal(handle.runId, runId, 'a container restart must not move the session to another run')
      assert.equal(
        hostState.launchRecords.length,
        1,
        'a container restart must not spawn a replacement process',
      )
      assert.equal(processAlive(pid), true, 'the process must still be alive after the container restart')
      assert.equal(record.settled, false, 'the JVM must not exit during the container restart')
      assert.equal(loop.stateOf(runId)?.lastReload?.kind, 'restarted')

      // 应用真的回来了：重启后 HTTP /whoami 再次响应（结构变化不改行为，仍是 v1）。
      const v1AfterRestart = await waitFor(
        async () => {
          try {
            const response = await httpGet(webPort, '/whoami')
            return response.status === 200 ? response.body : undefined
          } catch {
            return undefined
          }
        },
        { timeoutMs: 90_000, intervalMs: 250, label: '/whoami to answer again after the container restart', detail: dump },
      )
      assert.equal(v1AfterRestart, V1_BODY, 'the restarted Spring context must serve the application again')

      // 进程日志里出现了新的 Started：上下文真的又起了一次。
      const startedLinesAfter = startedLogLines()
      assert.ok(
        startedLinesAfter > startedLinesBefore,
        `the devtools restart must log a new "Started" line (before=${String(startedLinesBefore)}, after=${String(startedLinesAfter)})\n${tail(record.log, 4000)}`,
      )
      t.diagnostic(
        `devtools container restart: kind=${String(restartedState.lastReload?.kind)} ms=${String(restartMs)} ` +
          `pid=${String(pid)} unchanged, process alive, startRun calls=${String(hostState.launchRecords.length)}, ` +
          `Started lines ${String(startedLinesBefore)}→${String(startedLinesAfter)}, /whoami answers "${v1AfterRestart}" again`,
      )
    } finally {
      // ── 5. 清理：恢复夹具源码、停 dev 会话（它拥有进程）、关 watcher ──
      try {
        await fs.writeFile(SOURCE_FILE, baselineSource, 'utf8')
      } catch {
        // 源码恢复失败不掩盖真正的断言失败
      }
      try {
        await loop?.stop()
      } catch {
        // 会话/进程可能已不在
      }
      try {
        await runEntry?.handle.stop()
      } catch {
        // 已退出
      }
      hostState.closeAll()
    }

    // ── 6. 清理好之后：pid 没了、web 端口与 JDWP 端口都释放了，源码回到 v1 ──
    if (runEntry !== undefined) {
      const pid = runEntry.record.pid
      await waitFor(() => (processAlive(pid) ? undefined : true), {
        timeoutMs: 15_000,
        label: `process ${String(pid)} to exit`,
      })
      await waitFor(async () => ((await canConnect(webPort)) ? undefined : true), {
        timeoutMs: 15_000,
        label: `web port ${String(webPort)} to be released`,
      })
      if (preloadedJdwpPort > 0) {
        await waitFor(async () => ((await canConnect(preloadedJdwpPort)) ? undefined : true), {
          timeoutMs: 15_000,
          label: `JDWP port ${String(preloadedJdwpPort)} to be released`,
        })
      }
      t.diagnostic(
        `cleanup: pid ${String(pid)} gone, web:${String(webPort)} and jdwp:${String(preloadedJdwpPort)} released`,
      )
    }
    const restored = await fs.readFile(SOURCE_FILE, 'utf8')
    assert.equal(restored, baselineSource, 'the e2e must restore the fixture source to its original v1 body')
    t.diagnostic(`total=${String(Date.now() - testStarted)}ms`)
  },
)
