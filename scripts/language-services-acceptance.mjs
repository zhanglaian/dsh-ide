#!/usr/bin/env node
/**
 * **语言服务真机验收**（票 11；0.7 语言服务批次；票 08 补全扩展）。
 *
 * 0.8 票 08 在本脚本上补齐补全面的真机证据：`ts` 段把「真实 TLS 6.1 的自动 import
 * 只走 `completionItem/resolve`、冻结链路不发 resolve」记成诚实的已知限制；
 * `java` 段新增真实 jdtls 的 `textDocument/completion` 步骤（候选 + 精确 `textEdit`
 * + 内联 `additionalTextEdits` 自动 import 的真实供给证据）。**GUI 弹窗/键盘/插入
 * 效果不在本脚本范围**（CodeMirror `EditorView` 在 Node 不可挂载），见维护者内部人工闸门清单。
 *
 * 这个脚本不是 mock 测试：它把**真实**的适配器（tsserver / pyright / jdtls）接进
 * `LanguageServiceManager`（通用管理器）与 0.6 工具链/设置代码，真的 spawn 进程、
 * 真的发 LSP 请求、真的跑 `.ts` 运行 / npm 安装；每一步打印可读证据，结尾给
 * 机器可读的 JSON 摘要。**缺什么就显式 SKIP（带原因），绝不把没跑成写成 PASS。**
 *
 * ## 覆盖的验收面（按票面）
 *
 * | 段 | 覆盖 | 依赖 |
 * |---|---|---|
 * | `ts` | 真实 typescript-language-server 6.x：ready / hover / definition / references / completion / documentSymbols / workspaceSymbols / diagnostics；一个 root 一个进程；`.ts` 运行解析器真 spawn。completion 步骤同时记录 `textEdit`/`additionalTextEdits` 的真实条数（TLS 6.1 不内联自动 import = 0.8 已知限制） | 本机全局装了 tsserver + 仓库自带 typescript |
 * | `python` | 真实 pyright-langserver 1.1.x + 临时 venv（strict pyrightconfig、跨文件、venv 第三方包）：ready / hover / definition / references / completion / documentSymbols / diagnostics；一个进程；坏 venv 的**诚实失败**（Python 无自动 import 需求） | 本机全局装了 pyright + 能建 venv 的 python3 |
 * | `java` | 真实 jdtls（JDK 21）：ready / hover / definition / **completion（候选 + 精确 `textEdit` + 内联 `additionalTextEdits` 自动 import）** / documentSymbols / diagnostics；一个进程；`jdt://` JDK 类定义/源码**尽力**取证 | 本机 jdtls + JDK（`JAVA_HOME` 或全局设置 `jdk.path`） |
 * | `install` | 票 06 核心安装器端到端：describe（--prefix 版本目录）→ 计划指纹 → 真下载 + sha256 校验 + npm `--prefix` 装进临时 home 的全局安装根 → 幂等二次执行 → 真失败可读 | `npm` + 网络（离线时成功安装 SKIP） |
 * | `host` | 全局设置跨**新进程**读取（等价宿主重启）、坏 JSON/坏结构降级可读、坏 tsconfig/pyrightconfig 不崩 | 无 |
 * | `fake` | 只注册假 `LanguageServiceDefinition` + 假 LSP server（reuse `shared/test/language-service/`）：状态/端点/editorLanguages/设置页模型全部可用；**产物声明实测**（两件 managed + 一件 discover → 目录三行、自动只给 managed 出计划、手动零校验）；**核心/外壳改动数实测 = 0**；真实新语言包的文件数实测清单 | 无 |
 *
 * ## 用法
 *
 * ```bash
 * # 默认跑全部段（缺环境的段显式 SKIP）
 * node scripts/language-services-acceptance.mjs
 *
 * # 只跑某几段 / 跳过某几段
 * node scripts/language-services-acceptance.mjs --only ts,python
 * node scripts/language-services-acceptance.mjs --skip java,install
 *
 * # 机器可读证据：末尾打印 JSON；写文件则 --json=<path>
 * node scripts/language-services-acceptance.mjs --json
 * node scripts/language-services-acceptance.mjs --json=.scratch/language-services/acceptance.json
 * ```
 *
 * 环境变量（都可选）：
 * - `DSH_ACCEPTANCE_ONLY` / `DSH_ACCEPTANCE_SKIP`：逗号分隔的段 id（等价 `--only`/`--skip`）；
 * - `DSH_ACCEPTANCE_TSSERVER_PATH` / `DSH_ACCEPTANCE_PYRIGHT_PATH`：显式 server 可执行文件；
 * - `DSH_ACCEPTANCE_PYTHON`：建 venv 的解释器（默认 `/usr/bin/python3`）；
 * - `DSH_ACCEPTANCE_JAVA_HOME` / `DSH_ACCEPTANCE_JDTLS_PATH`：覆盖 JDK home / jdtls 设置路径；
 * - `DSH_ACCEPTANCE_KEEP=1`：保留临时目录（排障用；默认清理）。
 *
 * 退出码：0 = 全部 PASS/SKIP；1 = 任一段断言失败；2 = 用法/前置（构建产物缺失）错误。
 *
 * ## 前置
 *
 * `packages/<pkg>/lib` 必须已构建（`pnpm build` 或各包 `npm run build`）。脚本只读构建
 * 产物，不替用户构建；缺失时给可读错误并退出 2。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// ─────────────────────────── 仓库路径与模块入口 ───────────────────────────

/** 仓库根（`scripts/` 的上一级）。 */
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
/** 本机主目录（全局语言服务工具目录的根）。 */
const HOME = process.env.HOME ?? process.env.USERPROFILE ?? ''

/** 把一个仓库内相对路径折成 `file://` URL（动态 import 用）。 */
function repoUrl(relative) {
  return pathToFileURL(join(REPO_ROOT, relative)).href
}

/** 各包构建产物里的模块入口。 */
const MODULES = {
  sharedLanguage: repoUrl('packages/base/dsh-ide-shared/lib/language.js'),
  fakeHelpers: repoUrl('packages/base/dsh-ide-shared/test/language-service/index.mjs'),
  manager: repoUrl('packages/base/dsh-ide-runs/lib/language-service/manager.js'),
  install: repoUrl('packages/base/dsh-ide-runs/lib/language-service/install.js'),
  installCore: repoUrl('packages/base/dsh-ide-runs/lib/language-service/install-core/index.js'),
  installPaths: repoUrl('packages/base/dsh-ide-runs/lib/language-service/install-core/paths.js'),
  globalSettings: repoUrl('packages/base/dsh-ide-runs/lib/settings/global.js'),
  settingsCatalog: repoUrl('packages/base/dsh-ide-runs/lib/settings/catalog.js'),
  editorLanguages: repoUrl('packages/base/dsh-ide-runs/lib/language/editor-languages.js'),
  tsDefinition: repoUrl('packages/languages/dsh-ide-lang-typescript/lib/language-service/definition.js'),
  tsCapabilities: repoUrl('packages/languages/dsh-ide-lang-typescript/lib/capabilities.js'),
  tsRun: repoUrl('packages/languages/dsh-ide-lang-typescript/lib/run.js'),
  pyDefinition: repoUrl('packages/languages/dsh-ide-lang-python/lib/language-service/definition.js'),
  pyCapabilities: repoUrl('packages/languages/dsh-ide-lang-python/lib/capabilities.js'),
  pyToolchain: repoUrl('packages/languages/dsh-ide-lang-python/lib/toolchain.js'),
  javaHost: repoUrl('packages/languages/dsh-ide-lang-java/lib/language-service/host.js'),
}

/** 启动时检查构建产物；缺了给可读错误（不静默 skip）。 */
async function assertBuilt() {
  const missing = []
  for (const [name, url] of Object.entries(MODULES)) {
    try {
      await access(fileURLToPath(url))
    } catch {
      missing.push(name)
    }
  }
  if (missing.length > 0) {
    console.error('✖ 构建产物缺失：' + missing.join(', '))
    console.error('  先构建：pnpm build（或各包 npm run build），再重跑本脚本。')
    process.exit(2)
  }
}

// ─────────────────────────── 小工具 ───────────────────────────

/** 安静日志面（管理器/适配器要 `DevtoolsLog`；证据由脚本自己打印）。 */
const QUIET_LOG = { info() {}, warn() {}, debug() {} }

/** 一轮 `\s+` 折叠 + 截断，给「一行证据」用。 */
function oneLine(value, max = 320) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/** 输出尾若干行（失败排障用）。 */
function tail(text, lines = 8) {
  return String(text ?? '')
    .replaceAll('\r\n', '\n')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .slice(-lines)
    .join(' | ')
}

/** 可读错误信息（Error 或任意值）。 */
function messageOf(cause) {
  return cause instanceof Error ? cause.message : String(cause)
}

/** 轮询直到 `fn()` 返回非 undefined（超时响亮失败）。 */
async function eventually(fn, options = {}) {
  const timeoutMs = options.timeoutMs ?? 60_000
  const intervalMs = options.intervalMs ?? 100
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await fn()
    if (value !== undefined) return value
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${String(timeoutMs)} ms waiting for ${options.label ?? 'the condition'}`)
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

/** 文件是否存在（不抛）。 */
async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** 跑一条一次性命令并收集输出（真 spawn；不抛，失败写进结果）。 */
function runCommand(argv, options = {}) {
  const started = Date.now()
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    /** 收尾一次。 */
    const finish = (code, signal, error) => {
      if (settled) return
      settled = true
      resolve({
        code,
        signal,
        stdout,
        stderr,
        error: error === undefined ? undefined : messageOf(error),
        durationMs: Date.now() - started,
      })
    }
    let child
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd: options.cwd ?? REPO_ROOT,
        env: { ...process.env, ...(options.env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (cause) {
      finish(null, null, cause)
      return
    }
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    child.once('error', (cause) => finish(null, null, cause))
    child.once('close', (code, signal) => finish(code, signal))
  })
}

/** `which <name>`（macOS/Linux；找不到返回 undefined）。 */
async function whichCommand(name) {
  const result = await runCommand(['which', name])
  const path = result.stdout.trim()
  return result.code === 0 && path !== '' ? path : undefined
}

/**
 * 管理器用的真子进程端口：stdio 管道 + spawn 记录（断言「一个 root 一个进程」）。
 *
 * @returns {{ subprocess: object, spawned: object[] }} 端口 + spawn 记录。
 */
function lspSubprocess() {
  /** @type {object[]} */
  const spawned = []
  const subprocess = {
    spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let exit
      const record = {
        spec,
        child,
        stderr: '',
        get exited() {
          return exit !== undefined
        },
        get exit() {
          return exit
        },
      }
      child.stderr?.on('data', (chunk) => {
        record.stderr += chunk.toString('utf8')
      })
      const done = new Promise((resolve) => {
        child.once('exit', (exitCode, signal) => {
          exit = { exitCode, signal }
          resolve(exit)
        })
        child.once('error', () => {
          exit = { exitCode: 127, signal: null }
          resolve(exit)
        })
      })
      done.catch(() => {})
      spawned.push(record)
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        done,
        terminate() {
          try {
            child.kill('SIGTERM')
          } catch {
            /* 已退出 */
          }
        },
        waitForExit() {
          return done.then(
            () => true,
            () => false,
          )
        },
      }
    },
  }
  return { subprocess, spawned }
}

/**
 * 一次性命令端口（`TypeScriptSubprocess` / 安装执行器的窄面）：真 spawn + 收集输出。
 *
 * @param {Record<string,string>} [extraEnv] - 固定追加的环境变量（例如 npm 的临时 prefix）。
 * @returns {object} 端口。
 */
function commandSubprocess(extraEnv = {}) {
  return {
    spawn(spec) {
      let stdout = ''
      let stderr = ''
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: { ...process.env, ...extraEnv, ...(spec.env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      child.stdout?.on('data', (chunk) => {
        stdout += chunk.toString('utf8')
      })
      child.stderr?.on('data', (chunk) => {
        stderr += chunk.toString('utf8')
      })
      let exit
      const done = new Promise((resolve) => {
        child.once('exit', (exitCode, signal) => {
          exit = { exitCode, signal }
          resolve(exit)
        })
        child.once('error', () => {
          exit = { exitCode: 127, signal: null }
          resolve(exit)
        })
      })
      done.catch(() => {})
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        done,
        terminate() {
          try {
            child.kill('SIGTERM')
          } catch {
            /* 已退出 */
          }
        },
        async waitForExit() {
          await done
          return true
        },
        collected: {
          stdout: { readFrom: () => ({ text: stdout }) },
          stderr: { readFrom: () => ({ text: stderr }) },
        },
        get exited() {
          return exit !== undefined
        },
      }
    },
  }
}

/** 真 fs 的 `ProbeFs`（语言插件定位/项目模型用；只读探测）。 */
function nodeProbeFs() {
  return {
    exists,
    readText: async (path) => {
      try {
        return await readFile(path, 'utf8')
      } catch {
        return undefined
      }
    },
    stat: async (path) => {
      try {
        const info = await (await import('node:fs/promises')).stat(path)
        return { type: info.isDirectory() ? 'directory' : 'file' }
      } catch {
        return undefined
      }
    },
  }
}

/** 真 `FsLike`（Python 0.6 工具链规格用；只实现它读的探测面）。 */
function realFsLike() {
  return {
    async resolve(path) {
      return path
    },
    async stat(path) {
      try {
        const info = await (await import('node:fs/promises')).stat(String(path))
        return { type: info.isDirectory() ? 'directory' : 'file' }
      } catch {
        return undefined
      }
    },
    async readText(path) {
      return readFile(String(path), 'utf8')
    },
    async listDir() {
      return []
    },
  }
}

/** 等所有 spawn 记录的进程退出（dispose 后断言「没有孤儿」）。 */
async function waitAllExited(records, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  for (const record of records) {
    while (!record.exited && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  return records.every((record) => record.exited)
}

/** 断言没有孤儿进程（先给一次 SIGTERM，再失败）。 */
async function assertNoOrphans(records) {
  const allExited = await waitAllExited(records)
  if (!allExited) {
    for (const record of records) {
      if (!record.exited) record.child.kill('SIGKILL')
    }
    throw new Error(`${String(records.filter((record) => !record.exited).length)} language service process(es) were still alive after dispose`)
  }
  assert.ok(records.length > 0, '这一轮应该有真实 spawn 记录')
  return `${String(records.length)} process(es) exited`
}

// ─────────────────────────── 分段/步骤记录 ───────────────────────────

/** 段被环境跳过（不是失败）。 */
class SkipSection extends Error {}

/**
 * 一段验收（`ts` / `python` / ...）。步骤按顺序记录；任一步抛错 = 该段失败。
 */
class Section {
  /**
   * @param {string} id - 段 id（`--only/--skip` 用）。
   * @param {string} title - 显示标题。
   */
  constructor(id, title) {
    this.id = id
    this.title = title
    this.status = 'running'
    this.steps = []
    this.notes = []
    this.unverified = []
    this.startedAt = Date.now()
    this.durationMs = 0
    this.skipReason = undefined
    this.error = undefined
  }

  /**
   * 跑一个步骤；返回 `{detail, data}` 或一个字符串 detail。
   * @param {string} name - 步骤名。
   * @param {() => Promise<unknown>} fn - 步骤体。
   * @returns {Promise<any>} 步骤返回的 data（或原值）。
   */
  async step(name, fn) {
    const started = Date.now()
    try {
      const result = await fn()
      const normalized =
        result !== null && typeof result === 'object' && ('detail' in result || 'data' in result)
          ? { detail: result.detail, data: result.data }
          : { detail: typeof result === 'string' ? result : undefined, data: undefined }
      const entry = {
        name,
        status: 'pass',
        durationMs: Date.now() - started,
        ...(normalized.detail === undefined ? {} : { detail: oneLine(normalized.detail) }),
        ...(normalized.data === undefined ? {} : { data: normalized.data }),
      }
      this.steps.push(entry)
      process.stdout.write(`  ✔ ${name}${entry.detail === undefined ? '' : ` — ${entry.detail}`}\n`)
      return normalized.data !== undefined ? normalized.data : result
    } catch (cause) {
      if (cause instanceof SkipSection) throw cause
      this.steps.push({ name, status: 'fail', durationMs: Date.now() - started, detail: messageOf(cause) })
      process.stdout.write(`  ✖ ${name} — ${messageOf(cause)}\n`)
      throw cause
    }
  }

  /** 记一条信息行（不算步骤）。 */
  note(text) {
    this.notes.push(text)
    process.stdout.write(`  · ${text}\n`)
  }

  /** 记一条「未验证」项（会进证据 JSON 与结尾摘要）。 */
  unverifiedItem(text) {
    this.unverified.push(text)
    process.stdout.write(`  ⊘ 未验证：${text}\n`)
  }

  /** 环境不满足 → 整段 SKIP（带可读原因；不算失败）。 */
  envSkip(reason) {
    throw new SkipSection(reason)
  }
}

/** 全部段定义（顺序 = 执行顺序）。 */
const SECTION_SPECS = [
  { id: 'ts', title: 'TS/JS：真实 tsserver + .ts 运行', run: tsSection },
  { id: 'python', title: 'Python：真实 pyright + venv + 坏 venv 诚实失败', run: pythonSection },
  { id: 'java', title: 'Java：真实 jdtls 导航/补全（含自动 import）/诊断 + jdt:// 尽力取证', run: javaSection },
  { id: 'install', title: '安装执行器：核心安装器 describe/execute + 真 npm 子进程', run: installSection },
  { id: 'host', title: '宿主：设置跨进程持久 + 损坏降级可读', run: hostSection },
  { id: 'fake', title: '加语言实测：假定义 + 假 LSP server，核心/外壳零改动', run: fakeSection },
]

/** 打印段头。 */
function printSectionHeader(section) {
  process.stdout.write(`\n── ${section.id}: ${section.title} ──\n`)
}

/** 跑一段（失败不中断后续段；SKIP 单独记录）。 */
async function runSection(spec) {
  const section = new Section(spec.id, spec.title)
  printSectionHeader(section)
  try {
    await spec.run(section)
    section.status = section.steps.some((step) => step.status === 'fail') ? 'fail' : 'pass'
  } catch (cause) {
    if (cause instanceof SkipSection) {
      section.status = 'skip'
      section.skipReason = cause.message
      process.stdout.write(`  SKIP ${section.id}: ${cause.message}\n`)
    } else {
      section.status = 'fail'
      section.error = messageOf(cause)
      process.stdout.write(`  FAILED ${section.id}: ${messageOf(cause)}\n`)
    }
  }
  section.durationMs = Date.now() - section.startedAt
  return section
}

// ─────────────────────────── 环境事实 ───────────────────────────

/** 读一个 JSON 文件的容错版本（不存在/坏 JSON → undefined）。 */
async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** 全局设置文件里的 `jdk.path`（真机验收的 JDK 来源之一）。 */
async function configuredJdkHome() {
  const text = await readFile(`${HOME}/.dsh/dshIDE/settings.json`, 'utf8').catch(() => undefined)
  if (text === undefined) return undefined
  try {
    const value = JSON.parse(text)?.values?.['jdk.path']
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  } catch {
    return undefined
  }
}

/** 收集环境事实（版本/路径；证据 JSON 的 environment 段）。 */
async function environmentFacts() {
  const facts = {
    platform: `${process.platform}/${process.arch}`,
    node: process.version,
    repoRoot: REPO_ROOT,
    shell: process.env.SHELL ?? '',
  }
  const gitHead = await runCommand(['git', 'rev-parse', 'HEAD'])
  facts.gitHead = gitHead.code === 0 ? gitHead.stdout.trim() : 'unknown'
  const npmVersion = await runCommand(['npm', '--version'])
  facts.npm = npmVersion.code === 0 ? npmVersion.stdout.trim() : 'not found'
  const python = process.env.DSH_ACCEPTANCE_PYTHON ?? '/usr/bin/python3'
  const pythonVersion = await runCommand([python, '--version'])
  facts.python = pythonVersion.code === 0 ? (pythonVersion.stdout || pythonVersion.stderr).trim() : `${python} (not found)`
  facts.tsserver = (await readJson(`${HOME}/.dsh/dshIDE/language-servers/node_modules/typescript-language-server/package.json`))?.version
  facts.typescript = (await readJson(join(REPO_ROOT, 'node_modules/typescript/package.json')))?.version
  facts.pyright = (await readJson(`${HOME}/.dsh/dshIDE/language-servers/node_modules/pyright/package.json`))?.version
  const jdtlsRoots = await readdir(`${HOME}/.dsh/dshIDE/jdtls`).catch(() => [])
  facts.jdtls = jdtlsRoots.filter((name) => /^\d/u.test(name)).sort().at(-1)
  facts.jdkHome = process.env.DSH_ACCEPTANCE_JAVA_HOME ?? process.env.JAVA_HOME ?? (await configuredJdkHome())
  if (facts.jdkHome !== undefined) {
    const java = await runCommand([join(facts.jdkHome, 'bin', 'java'), '-version'])
    facts.jdk = (java.stderr || java.stdout).split('\n')[0]?.trim()
  } else {
    facts.jdk = 'not found (no JAVA_HOME / jdk.path setting)'
  }
  facts.mvn = (await whichCommand('mvn')) ?? 'not found'
  facts.gradle = (await whichCommand('gradle')) ?? 'not found'
  return facts
}

// ─────────────────────────── TS / JS 段 ───────────────────────────

/** TS LSP fixture（与票 06 真机冒烟同款；含 paths 别名、tsx、JS、一个类型错误）。 */
const TS_LSP_FILES = {
  'tsconfig.json': JSON.stringify(
    {
      compilerOptions: {
        strict: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        jsx: 'preserve',
        baseUrl: '.',
        paths: { '@lib/*': ['src/lib/*'] },
      },
      include: ['src'],
    },
    null,
    2,
  ),
  'src/lib/math.ts': `export interface Point {
  x: number
  y: number
}

export function add(a: number, b: number): number {
  return a + b
}

export const origin: Point = { x: 0, y: 0 }
`,
  'src/main.ts': `import { add } from './lib/math'
import { origin } from '@lib/math'
import type { Point } from './lib/math'

export function greet(name: string): string {
  return \`hi \${name}\`
}

const p: Point = origin
const total: number = add(p.x, p.y)
const partial = ori
const broken: number = 'not a number'
export { total, partial, broken }
`,
  'src/legacy.js': `export function legacySum(a, b) {
  return a + b
}
`,
  'src/consumer.ts': `const value = ori
`,
  'src/view.tsx': `export function View(): unknown {
  return <div>hello</div>
}
`,
}

/** `.ts` 运行 fixture（无类型错误、跨文件 import；编译回退真跑）。 */
const TS_RUN_FILES = {
  'package.json': JSON.stringify({ name: 'acceptance-run-app', private: true, type: 'module' }, null, 2),
  'tsconfig.json': JSON.stringify(
    {
      compilerOptions: {
        strict: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        skipLibCheck: true,
      },
      include: ['src'],
    },
    null,
    2,
  ),
  'src/util.ts': 'export function add(a: number, b: number): number {\n  return a + b\n}\n',
  'src/app.ts': "import { add } from './util.js'\n\nconst sum: number = add(2, 3)\nconsole.log(`add=${sum}`)\n",
}

/** 把一组 fixture 写进目录。 */
async function writeFixture(root, files) {
  for (const [relative, text] of Object.entries(files)) {
    const absolute = join(root, relative)
    await mkdir(dirname(absolute), { recursive: true })
    await writeFile(absolute, text)
  }
}

/** 找本机 tsserver（显式环境变量 → 两个标准全局工具目录 → PATH）。 */
async function tsserverPathOf() {
  const candidates = [
    process.env.DSH_ACCEPTANCE_TSSERVER_PATH,
    `${HOME}/.dsh/dshIDE/language-servers/node_modules/.bin/typescript-language-server`,
    `${HOME}/.dsh/dshIDE/language-services/node_modules/.bin/typescript-language-server`,
  ].filter((path) => typeof path === 'string' && path !== '')
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate
  }
  return whichCommand('typescript-language-server')
}

/** 找本机 pyright-langserver。 */
async function pyrightPathOf() {
  const candidates = [
    process.env.DSH_ACCEPTANCE_PYRIGHT_PATH,
    `${HOME}/.dsh/dshIDE/language-servers/node_modules/.bin/pyright-langserver`,
    `${HOME}/.dsh/dshIDE/language-services/node_modules/.bin/pyright-langserver`,
  ].filter((path) => typeof path === 'string' && path !== '')
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate
  }
  return whichCommand('pyright-langserver')
}

/** TS/JS 段：真实 tsserver 语言服务 + `.ts` 运行解析器。 */
async function tsSection(section) {
  const serverPath = await tsserverPathOf()
  const repoTypeScript = join(REPO_ROOT, 'node_modules/typescript/lib/tsserver.js')
  if (serverPath === undefined) {
    section.envSkip('no typescript-language-server found (set DSH_ACCEPTANCE_TSSERVER_PATH or install it under ~/.dsh/dshIDE/language-servers)')
  }
  if (!(await exists(repoTypeScript))) {
    section.envSkip('the repository devDependency "typescript" is not installed (node_modules/typescript missing)')
  }
  section.note(`real tsserver: ${serverPath}`)

  const [{ LanguageRegistry }, tsDefinition, tsCapabilities, tsRun] = await Promise.all([
    import(MODULES.sharedLanguage),
    import(MODULES.tsDefinition),
    import(MODULES.tsCapabilities),
    import(MODULES.tsRun),
  ])
  const { LanguageServiceManager } = await import(MODULES.manager)

  const base = await mkdtemp(join(tmpdir(), 'dsh-acceptance-ts-'))
  const lspRoot = join(base, 'lsp')
  const runRoot = join(base, 'run')
  await writeFixture(lspRoot, TS_LSP_FILES)
  await writeFixture(runRoot, TS_RUN_FILES)
  for (const root of [lspRoot, runRoot]) {
    await mkdir(join(root, 'node_modules'), { recursive: true })
    await symlink(join(REPO_ROOT, 'node_modules/typescript'), join(root, 'node_modules/typescript'), 'dir')
  }

  const host = new tsDefinition.TypeScriptLanguageServiceHost({})
  const registry = new LanguageRegistry()
  for (const registration of tsCapabilities.createTypeScriptLanguageRegistrations({ host })) {
    registry.register(registration)
  }
  const lsp = lspSubprocess()
  const manager = new LanguageServiceManager({
    registry,
    subprocess: lsp.subprocess,
    log: QUIET_LOG,
    envFor: async () => process.env,
  })

  try {
    const resolution = await host.resolution({ root: lspRoot, env: process.env })
    const inspection = await host.inspect({ root: lspRoot, env: process.env })
    await section.step('adapter resolves the real server and prefers the project TypeScript', async () => {
      assert.equal(inspection.available, true, 'tsserver should be available')
      assert.equal(resolution.server?.source, 'global', `server source: ${String(resolution.server?.source)}`)
      assert.equal(resolution.typescript?.source, 'project', 'project node_modules/typescript should win')
      assert.equal(resolution.typescript?.version, (await readJson(join(REPO_ROOT, 'node_modules/typescript/package.json')))?.version)
      return {
        detail: `server=${resolution.server?.command} (${String(inspection.version)}) TypeScript ${String(resolution.typescript?.version)} (${String(resolution.typescript?.source)})`,
        data: {
          server: resolution.server?.command,
          serverVersion: inspection.version,
          typescript: resolution.typescript?.version,
          typescriptSource: resolution.typescript?.source,
          tsconfigPath: resolution.project?.tsconfigPath,
        },
      }
    })

    const status = await section.step('initialize handshake reaches ready (real tsserver)', async () => {
      const synced = await manager.sync(lspRoot, 'src/main.ts', TS_LSP_FILES['src/main.ts'])
      assert.equal(synced.ok, true, synced.ok ? '' : synced.failure.message)
      assert.equal(synced.value.phase, 'ready')
      return {
        detail: `phase=${synced.value.phase} capabilities.completion=${String(synced.value.capabilities.completion)}`,
        data: { phase: synced.value.phase, version: synced.value.version, capabilities: synced.value.capabilities },
      }
    })

    await section.step('open the rest of the project (JS, TSX, library file) on the same session', async () => {
      for (const file of ['src/lib/math.ts', 'src/legacy.js', 'src/view.tsx']) {
        const outcome = await manager.sync(lspRoot, file, TS_LSP_FILES[file])
        assert.equal(outcome.ok, true, `${file}: ${outcome.ok ? '' : outcome.failure.message}`)
      }
    })

    await section.step('hover returns real documentation for add()', async () => {
      const hover = await manager.hover(lspRoot, 'src/main.ts', 9, 23)
      assert.equal(hover.ok, true, hover.ok ? '' : hover.failure.message)
      assert.match(String(hover.value), /add/u)
      return { detail: JSON.stringify(String(hover.value).split('\n').slice(0, 4).join(' | ')), data: { hover: hover.value } }
    })

    await section.step('definition jumps to the cross-file declaration (lib/math.ts)', async () => {
      const definition = await manager.definition(lspRoot, 'src/main.ts', 9, 23)
      assert.equal(definition.ok, true, definition.ok ? '' : definition.failure.message)
      assert.ok(definition.value.length > 0, 'definition should return a target')
      assert.equal(definition.value[0].path, 'src/lib/math.ts')
      return { detail: JSON.stringify(definition.value[0]), data: { location: definition.value[0] } }
    })

    await section.step('references include the cross-file call site', async () => {
      const references = await manager.references(lspRoot, 'src/lib/math.ts', 5, 17)
      assert.equal(references.ok, true, references.ok ? '' : references.failure.message)
      assert.ok(references.value.some((item) => item.path === 'src/main.ts'), 'references should include src/main.ts')
      return {
        detail: `${String(references.value.length)}: ${references.value.map((item) => `${item.path ?? item.uri}:${String(item.line)}`).join(', ')}`,
        data: { references: references.value },
      }
    })

    await section.step('completion returns real project candidates (including origin from the paths alias)', async () => {
      const completion = await manager.completion(lspRoot, 'src/main.ts', 10, 19)
      assert.equal(completion.ok, true, completion.ok ? '' : completion.failure.message)
      assert.ok(completion.value.length > 0, 'completion should return items')
      assert.ok(
        completion.value.some((item) => item.label === 'origin'),
        `completion should include origin, got: ${completion.value.slice(0, 12).map((item) => item.label).join(', ')}`,
      )
      /*
       * 诚实记录自动 import 供给（0.8 票 04/07 的已知限制）：typescript-language-server 6.1
       * 只在 `completionItem/resolve` 响应里内联 `textEdit`/`additionalTextEdits`；冻结链路
       * 只发 `textDocument/completion`、不处理 resolve。为了拿到「未 import 的项目符号」
       * 这个真实场景，另开 `src/consumer.ts`（`const value = ori`，未 import `origin`）
       * 请求补全：候选会出现，但响应里**没有** import 编辑。这里只记录真实条数与候选形状，
       * 不把待实现能力断言成 0（真实 TLS 升级/改造后该数字应自然变化），也不伪造 PASS。
       */
      const consumer = 'src/consumer.ts'
      const consumerSync = await manager.sync(lspRoot, consumer, TS_LSP_FILES[consumer])
      assert.equal(consumerSync.ok, true, consumerSync.ok ? '' : consumerSync.failure.message)
      const autoImportCompletion = await manager.completion(lspRoot, consumer, 0, 17)
      assert.equal(autoImportCompletion.ok, true, autoImportCompletion.ok ? '' : autoImportCompletion.failure.message)
      const autoImportCandidate = autoImportCompletion.value.find((item) => item.label === 'origin')
      assert.ok(
        autoImportCandidate !== undefined,
        `the unimported project symbol "origin" should be a candidate in consumer.ts, got: ${autoImportCompletion.value.slice(0, 12).map((item) => item.label).join(', ')}`,
      )
      const withTextEdit = autoImportCompletion.value.filter((item) => item.textEdit !== undefined).length
      const withAdditional = autoImportCompletion.value.filter(
        (item) => Array.isArray(item.additionalTextEdits) && item.additionalTextEdits.length > 0,
      ).length
      section.unverifiedItem(
        `TS/JS auto-import（0.8 已知限制，真实负结果）：在未 import origin 的 ${consumer} 请求补全，origin 候选出现（detail=${JSON.stringify(autoImportCandidate.detail ?? null)}、sortText=${JSON.stringify(autoImportCandidate.sortText ?? null)}），但该响应里 textEdit=${String(withTextEdit)}、additionalTextEdits=${String(withAdditional)} 条 —— TLS 6.1 只在 completionItem/resolve 返回这些字段，冻结链路不发 resolve；候选正常出现，import 行不会插入`,
      )
      return {
        detail: `${String(completion.value.length)} items in main.ts: ${completion.value.slice(0, 8).map((item) => item.label).join(', ')}; consumer.ts(未 import origin): origin 候选在（detail=${JSON.stringify(autoImportCandidate.detail ?? null)}），textEdit=${String(withTextEdit)} additionalTextEdits=${String(withAdditional)} (TLS 6.1 resolve-only = 0.8 known limitation)`,
        data: {
          count: completion.value.length,
          labels: completion.value.slice(0, 12).map((item) => item.label),
          autoImportProbe: {
            file: consumer,
            count: autoImportCompletion.value.length,
            candidate: autoImportCandidate,
            textEditCandidates: withTextEdit,
            additionalTextEditsCandidates: withAdditional,
          },
        },
      }
    })

    await section.step('documentSymbols work for TS, JS and TSX (one process)', async () => {
      const ts = await manager.documentSymbols(lspRoot, 'src/main.ts')
      assert.equal(ts.ok, true)
      const tsNames = ts.value.map((symbol) => symbol.name)
      assert.ok(tsNames.includes('greet') && tsNames.includes('total'), `TS outline: ${tsNames.join(', ')}`)
      const js = await manager.documentSymbols(lspRoot, 'src/legacy.js')
      assert.equal(js.ok, true)
      assert.ok(js.value.some((symbol) => symbol.name === 'legacySum'))
      const tsx = await manager.documentSymbols(lspRoot, 'src/view.tsx')
      assert.equal(tsx.ok, true)
      assert.ok(tsx.value.some((symbol) => symbol.name === 'View'))
      return {
        detail: `ts=${tsNames.join(',')} js=${js.value.map((symbol) => symbol.name).join(',')} tsx=${tsx.value.map((symbol) => symbol.name).join(',')}`,
        data: { ts: tsNames, js: js.value.map((symbol) => symbol.name), tsx: tsx.value.map((symbol) => symbol.name) },
      }
    })

    await section.step("workspaceSymbols('add') finds the project symbol", async () => {
      const workspaceSymbols = await manager.workspaceSymbols(lspRoot, 'add')
      assert.equal(workspaceSymbols.ok, true, workspaceSymbols.ok ? '' : workspaceSymbols.failure.message)
      assert.ok(workspaceSymbols.value.symbols.some((symbol) => symbol.name === 'add'), 'workspace symbols should include add')
      return {
        detail: workspaceSymbols.value.symbols.slice(0, 6).map((symbol) => symbol.name).join(', '),
        data: { symbols: workspaceSymbols.value.symbols.slice(0, 6).map((symbol) => symbol.name) },
      }
    })

    await section.step('diagnostics include the intentional cross-file type error', async () => {
      const diagnostics = await eventually(
        async () => {
          const outcome = await manager.diagnostics(lspRoot)
          if (!outcome.ok) return undefined
          const ofMain = outcome.value.filter((diagnostic) => diagnostic.path === 'src/main.ts')
          return ofMain.length > 0 ? outcome.value : undefined
        },
        { timeoutMs: 60_000, label: 'tsserver publishDiagnostics' },
      )
      const mainDiagnostics = diagnostics.filter((diagnostic) => diagnostic.path === 'src/main.ts')
      assert.ok(
        mainDiagnostics.some((diagnostic) => /not assignable|not a number/u.test(diagnostic.message)),
        `expected TS2322, got: ${mainDiagnostics.map((item) => item.message).join(' / ')}`,
      )
      assert.ok(
        mainDiagnostics.some((diagnostic) => /Cannot find name 'ori'/u.test(diagnostic.message)),
        'expected TS2304 for the completion line',
      )
      return {
        detail: mainDiagnostics
          .slice(0, 3)
          .map((item) => `${String(item.line)}:${String(item.character)} ${item.severity} ${oneLine(item.message, 80)}`)
          .join(' | '),
        data: { count: mainDiagnostics.length, diagnostics: mainDiagnostics.slice(0, 5) },
      }
    })

    await section.step('one root — one tsserver process serving JS + TS + TSX', async () => {
      assert.equal(lsp.spawned.length, 1, `expected 1 process, spawned ${String(lsp.spawned.length)}`)
      assert.equal(lsp.spawned[0].exited, false, 'the tsserver process should still be alive')
      const statuses = await manager.statuses(lspRoot)
      assert.equal(statuses.ok, true)
      assert.equal(statuses.value[0].phase, 'ready')
      return {
        detail: `pid=${String(lsp.spawned[0].child.pid)} alive=true phase=ready`,
        data: { pid: lsp.spawned[0].child.pid, spawned: lsp.spawned.length },
      }
    })

    await section.step('dispose stops the tsserver process (no orphan)', async () => {
      await manager.dispose()
      return await assertNoOrphans(lsp.spawned)
    })
  } finally {
    await manager.dispose().catch(() => {})
    await assertNoOrphans(lsp.spawned).catch(() => {
      for (const record of lsp.spawned) record.child.kill('SIGKILL')
    })
  }

  /** 编译回退在系统临时目录里产出的目录（脚本负责清掉，避免留垃圾）。 */
  let compiledTempDir
  try {
    // ── `.ts` 运行：票 07 的项目模型 + 运行解析器，真 spawn 编译产物 ──
    const runDeps = {
      fs: () => nodeProbeFs(),
      platform: () => process.platform,
      subprocess: () => commandSubprocess(),
      home: () => HOME,
    }
    const contributions = tsRun.createTypeScriptRunContributions(runDeps)
    const runType = contributions.runTypes?.[0]
    assert.ok(runType !== undefined, 'typescript run contribution should declare a run type')
    const anchor = await tsRun.materializeTypeScriptAnchor(
      {
        root: runRoot,
        file: 'src/app.ts',
        want: 'typescript',
        text: TS_RUN_FILES['src/app.ts'],
        platform: process.platform,
        now: Date.now(),
      },
      runDeps,
    )
    assert.equal(anchor.ok, true, anchor.ok ? '' : anchor.reason)
    const resolved = await section.step('run resolver (ticket 07) produces the real argv for a .ts file', async () => {
      const outcome = await runType.resolveArgv({
        root: runRoot,
        config: anchor.config,
        toolchain: { runtime: process.execPath, env: { ...process.env } },
        platform: process.platform,
      })
      assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.reason)
      assert.ok(outcome.argv.length >= 2, 'argv should contain node + compiled output')
      assert.match(outcome.argv[0] ?? '', /node/u)
      assert.match(outcome.argv[1] ?? '', /src\/app\.js$/u, `compiled output path: ${outcome.argv[1] ?? ''}`)
      // argv[1] = <tmp>/src/app.js → 向上两级就是编译产物临时目录（产品自己不清，验收脚本清）。
      compiledTempDir = dirname(dirname(outcome.argv[1]))
      return { detail: outcome.display, data: { argv: outcome.argv, display: outcome.display } }
    })

    await section.step('resolved .ts run really spawns and prints add=5', async () => {
      const result = await runCommand(resolved.argv, { cwd: runRoot })
      assert.equal(result.code, 0, `run exited ${String(result.code)}: ${tail(result.stderr, 6)}`)
      assert.match(result.stdout, /add=5/u, `output: ${oneLine(result.stdout)}`)
      return {
        detail: `exit=0 output=${oneLine(result.stdout)} (${String(result.durationMs)}ms)`,
        data: { code: result.code, stdout: result.stdout.trim(), stderr: result.stderr.trim(), durationMs: result.durationMs },
      }
    })

  } finally {
    if (process.env.DSH_ACCEPTANCE_KEEP === '1') {
      section.note(`kept temp directory: ${base}`)
    } else {
      await rm(base, { recursive: true, force: true })
      if (compiledTempDir !== undefined && compiledTempDir.startsWith(tmpdir())) {
        await rm(compiledTempDir, { recursive: true, force: true })
      }
    }
  }
}

// ─────────────────────────── Python 段 ───────────────────────────

/** Python fixture（strict pyrightconfig + 跨文件 + venv 第三方包 + 类型错误）。 */
const PY_FILES = {
  'pyrightconfig.json': JSON.stringify({ include: ['**/*.py'], typeCheckingMode: 'strict' }),
  'lib.py': `def add(a: int, b: int) -> int:
    return a + b


def loose(x):
    return x
`,
  'main.py': `from lib import add, loose
import samplelib

result: int = add(1, 2)
broken: int = "not an int"
sample = samplelib.triple(2)
unknown = loose(1)
`,
}

/** venv 里手写的"第三方库"（不联网；验证解释器/venv 真的被 pyright 使用）。 */
const PY_SAMPLE_LIB = `def triple(x: int) -> int:
    """Triple a number."""
    return x * 3
`

/** Python 段：真实 pyright + 真 venv + 坏 venv 诚实失败。 */
async function pythonSection(section) {
  const serverPath = await pyrightPathOf()
  const python = process.env.DSH_ACCEPTANCE_PYTHON ?? '/usr/bin/python3'
  if (serverPath === undefined) {
    section.envSkip('no pyright-langserver found (set DSH_ACCEPTANCE_PYRIGHT_PATH or install it under ~/.dsh/dshIDE/language-servers)')
  }
  if (!(await exists(python))) section.envSkip(`python interpreter not found: ${python} (set DSH_ACCEPTANCE_PYTHON)`)
  section.note(`real pyright: ${serverPath}`)
  section.note(`venv python: ${python}`)

  const { execFileSync } = await import('node:child_process')
  const [{ LanguageRegistry }, pyDefinition, pyCapabilities, pyToolchain] = await Promise.all([
    import(MODULES.sharedLanguage),
    import(MODULES.pyDefinition),
    import(MODULES.pyCapabilities),
    import(MODULES.pyToolchain),
  ])
  const { LanguageServiceManager } = await import(MODULES.manager)

  const base = await mkdtemp(join(tmpdir(), 'dsh-acceptance-py-'))
  const root = join(base, 'project')
  const venv = join(root, '.venv')
  try {
    await mkdir(root, { recursive: true })
    execFileSync(python, ['-m', 'venv', venv], { stdio: 'pipe' })
    const sitePackages = execFileSync(join(venv, 'bin', 'python'), [
      '-c',
      "import sysconfig; print(sysconfig.get_paths()['purelib'])",
    ])
      .toString('utf8')
      .trim()
    await mkdir(sitePackages, { recursive: true })
    await writeFile(join(sitePackages, 'samplelib.py'), PY_SAMPLE_LIB)
    await writeFixture(root, PY_FILES)
    section.note(`temp venv: ${venv}`)
    section.note(`site-packages: ${sitePackages}`)

    // ★ 同源：解释器/venv 来自 0.6 工具链规格本身（项目配置 toolchain.python = 临时 venv）。
    const spec = pyToolchain.createPythonToolchainSpec({ fs: () => realFsLike() })
    const resolved = await spec.resolve({
      root,
      platform: process.platform,
      env: process.env,
      projectToolchain: { python: venv },
      settings: {},
    })
    assert.ok(resolved !== undefined, 'the 0.6 toolchain spec should resolve the temp venv interpreter')
    const env = spec.envOf(resolved, process.env, process.platform)
    assert.equal(env.VIRTUAL_ENV, venv, 'the toolchain env should export VIRTUAL_ENV')

    const host = new pyDefinition.PythonLanguageServiceHost({})
    const registry = new LanguageRegistry()
    registry.register(pyCapabilities.createPythonLanguageRegistration({ host }))
    const lsp = lspSubprocess()
    const manager = new LanguageServiceManager({
      registry,
      subprocess: lsp.subprocess,
      log: QUIET_LOG,
      envFor: async () => env,
    })

    try {
      await section.step('adapter resolves real pyright and the 0.6 toolchain interpreter (same source)', async () => {
        const resolution = await host.resolution({ root, env })
        const inspection = await host.inspect({ root, env })
        assert.equal(inspection.available, true, 'pyright should be available')
        assert.equal(resolution.server?.source, 'global')
        assert.equal(resolution.interpreter?.interpreter?.path, resolved.path, 'adapter interpreter must equal the toolchain resolution')
        assert.equal(resolution.interpreter?.interpreter?.venvRoot, venv)
        assert.match(String(inspection.hint), /pyrightconfig\.json/u)
        return {
          detail: `server=${resolution.server?.command} (${String(inspection.version)}) interpreter=${String(resolved.path)} venv=${venv}`,
          data: { server: resolution.server?.command, version: inspection.version, interpreter: resolved.path, venv, hint: inspection.hint },
        }
      })

      await section.step('initialize handshake reaches ready (real pyright)', async () => {
        const synced = await manager.sync(root, 'main.py', PY_FILES['main.py'])
        assert.equal(synced.ok, true, synced.ok ? '' : synced.failure.message)
        assert.equal(synced.value.phase, 'ready')
        assert.equal(synced.value.serviceId, 'python')
        return {
          detail: `phase=ready capabilities.definition=${String(synced.value.capabilities.definition)} capabilities.completion=${String(synced.value.capabilities.completion)} implementation=${String(synced.value.capabilities.implementation)}`,
          data: { capabilities: synced.value.capabilities },
        }
      })

      await section.step('hover shows the typed signature from lib.py', async () => {
        const hover = await manager.hover(root, 'main.py', 3, 16)
        assert.equal(hover.ok, true, hover.ok ? '' : hover.failure.message)
        assert.match(String(hover.value), /add/u)
        assert.match(String(hover.value), /int/u)
        return { detail: JSON.stringify(String(hover.value).split('\n').slice(0, 4).join(' | ')), data: { hover: hover.value } }
      })

      await section.step('definition jumps across files and into the venv third-party package', async () => {
        const definition = await manager.definition(root, 'main.py', 3, 16)
        assert.equal(definition.ok, true, definition.ok ? '' : definition.failure.message)
        assert.equal(definition.value[0]?.path, 'lib.py')
        const thirdParty = await manager.definition(root, 'main.py', 5, 19)
        assert.equal(thirdParty.ok, true, thirdParty.ok ? '' : thirdParty.failure.message)
        assert.match(String(thirdParty.value[0]?.uri), /site-packages\/samplelib\.py$/u)
        return {
          detail: `add→${JSON.stringify(definition.value[0])} samplelib→${oneLine(String(thirdParty.value[0]?.uri))}`,
          data: { local: definition.value[0], thirdParty: thirdParty.value[0] },
        }
      })

      await section.step('references include the call site in main.py', async () => {
        const references = await manager.references(root, 'lib.py', 0, 5)
        assert.equal(references.ok, true, references.ok ? '' : references.failure.message)
        assert.ok(references.value.some((item) => item.path === 'main.py'))
        return {
          detail: references.value.map((item) => `${item.path ?? item.uri}:${String(item.line)}`).join(', '),
          data: { references: references.value },
        }
      })

      await section.step('completion returns real project/venv candidates', async () => {
        const completion = await manager.completion(root, 'main.py', 6, 11)
        assert.equal(completion.ok, true, completion.ok ? '' : completion.failure.message)
        assert.ok(completion.value.length > 0)
        assert.ok(completion.value.some((item) => item.label === 'loose' || item.label === 'samplelib'))
        return {
          detail: `${String(completion.value.length)} items: ${completion.value.slice(0, 8).map((item) => item.label).join(', ')}`,
          data: { count: completion.value.length, labels: completion.value.slice(0, 10).map((item) => item.label) },
        }
      })

      await section.step('documentSymbols + workspaceSymbols have real output', async () => {
        const symbols = await manager.documentSymbols(root, 'lib.py')
        assert.equal(symbols.ok, true)
        const names = symbols.value.map((symbol) => symbol.name)
        assert.ok(names.includes('add') && names.includes('loose'))
        const workspaceSymbols = await manager.workspaceSymbols(root, 'add')
        assert.equal(workspaceSymbols.ok, true)
        assert.ok(workspaceSymbols.value.symbols.some((symbol) => symbol.name === 'add'))
        return {
          detail: `outline=${names.join(',')} workspaceSymbols=${workspaceSymbols.value.symbols.slice(0, 5).map((symbol) => symbol.name).join(',')}`,
          data: { outline: names, workspaceSymbols: workspaceSymbols.value.symbols.slice(0, 5).map((symbol) => symbol.name) },
        }
      })

      await section.step('diagnostics prove the strict pyrightconfig and venv resolution are live', async () => {
        const diagnostics = await eventually(
          async () => {
            const outcome = await manager.diagnostics(root)
            if (!outcome.ok) return undefined
            const ofMain = outcome.value.filter((diagnostic) => diagnostic.path === 'main.py')
            return ofMain.length > 0 ? outcome.value : undefined
          },
          { timeoutMs: 60_000, label: 'pyright publishDiagnostics' },
        )
        const mainDiagnostics = diagnostics.filter((diagnostic) => diagnostic.path === 'main.py')
        assert.ok(mainDiagnostics.some((diagnostic) => /not assignable/u.test(diagnostic.message)), 'expected a type error')
        assert.ok(mainDiagnostics.some((diagnostic) => /partially unknown/u.test(diagnostic.message)), 'strict mode should report unknown types')
        assert.ok(mainDiagnostics.some((diagnostic) => /Stub file not found/u.test(diagnostic.message)), 'venv samplelib should resolve')
        assert.equal(mainDiagnostics.some((diagnostic) => /Cannot resolve import/u.test(diagnostic.message)), false)
        return {
          detail: mainDiagnostics
            .slice(0, 4)
            .map((item) => `${String(item.line)}:${String(item.character)} ${item.severity} ${oneLine(item.message, 90)}`)
            .join(' | '),
          data: { count: mainDiagnostics.length, diagnostics: mainDiagnostics.slice(0, 6) },
        }
      })

      await section.step('one root — one pyright process (.py + .pyi share it)', async () => {
        const stub = await manager.sync(root, 'lib.pyi', 'def stub_only() -> None: ...\n')
        assert.equal(stub.ok, true, stub.ok ? '' : stub.failure.message)
        assert.equal(lsp.spawned.length, 1, `expected 1 process, spawned ${String(lsp.spawned.length)}`)
        assert.equal(lsp.spawned[0].exited, false)
        return {
          detail: `pid=${String(lsp.spawned[0].child.pid)} alive=true`,
          data: { pid: lsp.spawned[0].child.pid, spawned: lsp.spawned.length },
        }
      })

      await section.step('dispose stops the pyright process (no orphan)', async () => {
        await manager.dispose()
        return await assertNoOrphans(lsp.spawned)
      })
    } finally {
      await manager.dispose().catch(() => {})
      await assertNoOrphans(lsp.spawned).catch(() => {
        for (const record of lsp.spawned) record.child.kill('SIGKILL')
      })
    }

    // ── 负例：坏 venv / 解释器 → 可读失败，不伪造解释器 ──
    const emptyBin = join(base, 'empty-bin')
    const missingVenv = join(base, 'vanished-venv')
    await mkdir(emptyBin, { recursive: true })
    const brokenEnv = {
      ...process.env,
      PATH: emptyBin,
      VIRTUAL_ENV: missingVenv,
      CONDA_PREFIX: '',
    }

    await section.step('broken venv: the 0.6 toolchain spec short-circuits instead of faking an interpreter', async () => {
      const broken = await spec.resolve({
        root,
        platform: process.platform,
        env: brokenEnv,
        projectToolchain: {},
        settings: {},
      })
      assert.equal(broken, undefined, 'a broken VIRTUAL_ENV must not resolve an interpreter')
      return { detail: 'resolve() → undefined (no fake interpreter)', data: { resolved: broken ?? null } }
    })

    await section.step('broken venv: inspect gives a readable reason + fix action', async () => {
      const inspection = await host.inspect({ root, env: brokenEnv })
      assert.equal(inspection.available, true, 'pyright itself is still installed; only the interpreter is broken')
      const hint = String(inspection.hint)
      assert.match(hint, /VIRTUAL_ENV points to/u)
      assert.match(hint, /does not exist or is not a file/u)
      assert.match(hint, /fix or unset VIRTUAL_ENV/u)
      const reason = hint.split('; ').find((part) => part.includes('VIRTUAL_ENV points to')) ?? hint
      return { detail: oneLine(reason, 400), data: { hint } }
    })

    await section.step('broken venv: settingsFor does not invent a pythonPath', async () => {
      const settings = await host.settingsFor(root, brokenEnv)
      assert.deepEqual(settings, { python: {} }, `settingsFor returned: ${JSON.stringify(settings)}`)
      return { detail: 'settingsFor → { python: {} } (honest empty)', data: { settings } }
    })
  } finally {
    if (process.env.DSH_ACCEPTANCE_KEEP === '1') {
      section.note(`kept temp directory: ${base}`)
    } else {
      await rm(base, { recursive: true, force: true })
    }
  }
}

// ─────────────────────────── Java 段 ───────────────────────────

/** 小 Java fixture：一个方法定义/调用 + 一个故意写错的类型 + 一行待补全的前缀（`Lis`）。 */
const JAVA_SOURCE = `package demo;

public class App {
    private static int add(int a, int b) {
        return a + b;
    }

    public static void main(String[] args) {
        int sum = add(1, 2);
        String broken = sum;
        System.out.println(sum + broken);
        Lis
    }
}
`

/** 独立可运行的 Java 类（证明全局 JDK 的 javac/java 真能用；与语言服务无关）。 */
const JAVA_HELLO = `public class Hello {
    public static void main(String[] args) {
        System.out.println("java-hello");
    }
}
`

/** Java 段：真实 jdtls 导航/诊断 + jdt:// 尽力取证 + 真实 JDK 运行。 */
async function javaSection(section) {
  const jdkHome = process.env.DSH_ACCEPTANCE_JAVA_HOME ?? process.env.JAVA_HOME ?? (await configuredJdkHome())
  if (jdkHome === undefined || !(await exists(join(jdkHome, 'bin', 'java')))) {
    section.envSkip('no JDK found: set JAVA_HOME / DSH_ACCEPTANCE_JAVA_HOME or the global "jdk.path" setting')
  }
  const javaBin = join(jdkHome, 'bin', 'java')
  const javacBin = join(jdkHome, 'bin', 'javac')
  if (!(await exists(javacBin))) section.envSkip(`JDK at ${jdkHome} has no javac (need a full JDK, not a JRE)`)
  const env = { ...process.env, JAVA_HOME: jdkHome }
  section.note(`JDK: ${jdkHome}`)

  const [{ LanguageRegistry }, { JavaLanguageServiceHost }] = await Promise.all([
    import(MODULES.sharedLanguage),
    import(MODULES.javaHost),
  ])
  const { LanguageServiceManager } = await import(MODULES.manager)

  const base = await mkdtemp(join(tmpdir(), 'dsh-acceptance-java-'))
  const root = join(base, 'project')
  const file = 'src/main/java/demo/App.java'
  try {
    await mkdir(join(root, 'src/main/java/demo'), { recursive: true })
    await writeFile(join(root, file), JAVA_SOURCE)

    const settings = {
      enabled: true,
      path: (process.env.DSH_ACCEPTANCE_JDTLS_PATH ?? '').trim(),
      maxHeapMb: 1024,
      downloadUrl: '',
      sha256: '',
    }
    const host = new JavaLanguageServiceHost({
      manager: () => manager,
      log: QUIET_LOG,
      settings,
      // 索引目录放临时目录（不往用户 `~/.dsh/dshIDE/cache` 留垃圾）；安装缓存根仍用产品路径。
      paths: { dataDirOf: () => join(base, 'jdtls-data') },
    })
    host.configure({
      settings,
      environmentFor: async () => env,
      jdkPath: async () => jdkHome,
      buildSettingsFor: async () => undefined,
    })
    const registry = new LanguageRegistry()
    registry.register({ id: 'java', label: 'Java', languageId: 'java', extensions: ['.java'], service: host.definition() })
    const lsp = lspSubprocess()
    const manager = new LanguageServiceManager({
      registry,
      subprocess: lsp.subprocess,
      log: QUIET_LOG,
      envFor: async () => env,
      startupTimeoutMs: 240_000,
    })

    try {
      await section.step('adapter finds the real jdtls + JDK', async () => {
        const inspection = await host.inspect({ root, env })
        assert.equal(inspection.available, true, `jdtls inspection: ${JSON.stringify(inspection)}`)
        assert.match(String(inspection.version ?? ''), /^1\./u)
        return {
          detail: `jdtls=${String(inspection.version)} JDK=${jdkHome}`,
          data: { jdtls: inspection.version, jdkHome },
        }
      })

      await section.step('jdtls initializes and reaches ready (indexing done)', async () => {
        const started = Date.now()
        const synced = await manager.sync(root, file, JAVA_SOURCE)
        assert.equal(synced.ok, true, synced.ok ? '' : synced.failure.message)
        const ready = await eventually(
          async () => {
            const statuses = await manager.statuses(root)
            const status = statuses.ok ? statuses.value.find((item) => item.serviceId === 'java') : undefined
            if (status?.phase === 'ready') return status
            if (status?.phase === 'failed') throw new Error(`jdtls failed: ${status.message ?? 'unknown'}`)
            return undefined
          },
          { timeoutMs: 240_000, label: 'jdtls to reach ready' },
        )
        return {
          detail: `phase=ready version=${String(ready.version ?? '?')} in ${String(Date.now() - started)}ms`,
          data: { phase: ready.phase, version: ready.version, readyMs: Date.now() - started },
        }
      })

      await section.step('hover returns a real JDT signature for add()', async () => {
        const hover = await eventually(
          async () => {
            const outcome = await manager.hover(root, file, 8, 18, { timeoutMs: 20_000 })
            return outcome.ok && outcome.value !== undefined ? outcome.value : undefined
          },
          { timeoutMs: 120_000, label: 'jdtls hover' },
        )
        assert.match(String(hover), /add|int/u)
        return { detail: JSON.stringify(String(hover).split('\n').slice(0, 4).join(' | ')), data: { hover } }
      })

      await section.step('definition jumps to the method declaration in the same file', async () => {
        const definition = await eventually(
          async () => {
            const outcome = await manager.definition(root, file, 8, 18, { timeoutMs: 20_000 })
            return outcome.ok && outcome.value.length > 0 ? outcome.value : undefined
          },
          { timeoutMs: 120_000, label: 'jdtls definition' },
        )
        assert.equal(definition[0].path, file)
        assert.equal(definition[0].line, 3, `definition line: ${String(definition[0].line)}`)
        return { detail: JSON.stringify(definition[0]), data: { location: definition[0] } }
      })

      /*
       * completion（0.8 票 08）：方法体最后一行已输入 `Lis`（0-based line 11；列 11 = 光标
       * 在 3 个字符之后）。jdtls 可能要等索引完成，重试到有候选。断言三件事：
       * 1. 候选 > 0 且能命中 JDK 类型（无需 Maven 的简单项目）；
       * 2. 候选带**精确替换区间** `textEdit`（接受时应只替换已输入的 `Lis`，而非插到别处）；
       * 3. `additionalTextEdits` 自动 import 的**真实供给**：jdtls 对未 import 的类型会内联
       *    import 编辑（与 tsserver 6.1 需 resolve 不同）；有就断言形状并打印真实 import，
       *    没有就诚实记录（不伪造 Java 自动 import 已可用）。
       */
      await section.step('completion returns real jdtls candidates with a precise textEdit (JDK types)', async () => {
        const completion = await eventually(
          async () => {
            const outcome = await manager.completion(root, file, 11, 11, { timeoutMs: 20_000 })
            return outcome.ok && outcome.value.length > 0 ? outcome.value : undefined
          },
          { timeoutMs: 120_000, label: 'jdtls completion at the `Lis` prefix' },
        )
        const labels = completion.slice(0, 10).map((item) => item.label)
        assert.ok(
          labels.some((label) => /List|java/u.test(label)),
          `expected JDK type candidates for the \`Lis\` prefix, got: ${JSON.stringify(labels)}`,
        )
        assert.equal(
          lsp.spawned.length,
          1,
          `completion must reuse the single jdtls process, spawned ${String(lsp.spawned.length)}`,
        )

        // textEdit：精确替换「已输入的 Lis」（start.character=8 是 8 个缩进后的 L；end=11）。
        const edited = completion.find((item) => item.textEdit !== undefined)
        assert.ok(edited !== undefined, 'jdtls completion candidates should carry a textEdit (precise replace range)')
        const range = edited.textEdit.range
        assert.equal(range.start.line, 11, `textEdit.start.line should be the completion line, got: ${JSON.stringify(edited.textEdit)}`)
        assert.equal(range.start.character, 8, `textEdit.start.character should cover the typed prefix, got: ${JSON.stringify(edited.textEdit)}`)
        assert.equal(range.end.line, 11, `textEdit.end.line should be the completion line, got: ${JSON.stringify(edited.textEdit)}`)
        assert.equal(range.end.character, 11, `textEdit.end.character should be after "Lis", got: ${JSON.stringify(edited.textEdit)}`)
        assert.equal(typeof edited.textEdit.newText, 'string', 'textEdit.newText must be a string')
        assert.ok(edited.textEdit.newText.length > 0, 'textEdit.newText must not be empty')

        // additionalTextEdits：jdtls 内联的自动 import（真实供给证据；识别 import/package 文本）。
        const withAdditional = completion.filter(
          (item) => Array.isArray(item.additionalTextEdits) && item.additionalTextEdits.length > 0,
        )
        const importSample = withAdditional.find((item) =>
          item.additionalTextEdits.some((edit) => /^\s*(?:import|package)\b/u.test(edit.newText)),
        )
        /** @type {unknown} */
        let autoImport = null
        if (importSample !== undefined) {
          for (const edit of importSample.additionalTextEdits) {
            assert.equal(typeof edit.newText, 'string', 'additionalTextEdits.newText must be a string')
            for (const end of ['start', 'end']) {
              assert.ok(
                Number.isInteger(edit.range[end].line),
                `additionalTextEdits.range.${end}.line must be an integer: ${JSON.stringify(edit)}`,
              )
              assert.ok(
                Number.isInteger(edit.range[end].character),
                `additionalTextEdits.range.${end}.character must be an integer: ${JSON.stringify(edit)}`,
              )
            }
            const ordered =
              edit.range.end.line > edit.range.start.line ||
              (edit.range.end.line === edit.range.start.line && edit.range.end.character >= edit.range.start.character)
            assert.ok(ordered, `additionalTextEdits range is inverted: ${JSON.stringify(edit.range)}`)
          }
          autoImport = { label: importSample.label, additionalTextEdits: importSample.additionalTextEdits }
        } else {
          section.unverifiedItem(
            'Java auto-import: no candidate carried an inlined additionalTextEdits import in this run (jdtls did not supply it here; recorded, not asserted)',
          )
        }
        const autoImportDetail =
          autoImport === null
            ? 'auto-import=NONE'
            : `auto-import=${String(withAdditional.length)}/${String(completion.length)} candidates`
        // 真实载荷另起 note（detail 只留一行摘要，避免长 JSON 被截断后反而看不到关键证据）。
        section.note(`completion textEdit: ${JSON.stringify({ label: edited.label, range, newText: edited.textEdit.newText })}`)
        section.note(
          `completion auto-import: ${
            autoImport === null
              ? 'NONE（本次 jdtls 候选没有内联 additionalTextEdits；记录为未验证，不算 PASS）'
              : JSON.stringify(autoImport)
          }`,
        )
        return {
          detail: `textEdit @ (${String(range.start.line)},${String(range.start.character)})-(${String(range.end.line)},${String(range.end.character)}) → ${JSON.stringify(edited.textEdit.newText)}; ${autoImportDetail}; ${String(completion.length)} items first=[${labels.slice(0, 5).join(', ')}]`,
          data: {
            position: { line: 11, character: 11 },
            count: completion.length,
            labels,
            textEdit: { label: edited.label, range, newText: edited.textEdit.newText },
            autoImport: { candidates: withAdditional.length, sample: autoImport },
            spawned: lsp.spawned.length,
          },
        }
      })

      await section.step('documentSymbols returns the real Java outline', async () => {
        const symbols = await manager.documentSymbols(root, file)
        assert.equal(symbols.ok, true, symbols.ok ? '' : symbols.failure.message)
        const names = symbols.value.map((symbol) => symbol.name)
        assert.ok(names.length > 0, 'outline should not be empty')
        assert.ok(names.some((name) => /App|add|main/u.test(name)), `outline: ${names.join(', ')}`)
        return { detail: names.join(', '), data: { symbols: names } }
      })

      await section.step('diagnostics include the intentional type mismatch', async () => {
        const diagnostics = await eventually(
          async () => {
            const outcome = await manager.diagnostics(root)
            if (!outcome.ok) return undefined
            const mine = outcome.value.filter((item) => item.path === file)
            return mine.length > 0 ? mine : undefined
          },
          { timeoutMs: 120_000, label: 'jdtls publishDiagnostics' },
        )
        assert.ok(
          diagnostics.some((item) => item.severity === 'error' && /String|int/u.test(item.message)),
          `diagnostics: ${JSON.stringify(diagnostics)}`,
        )
        return {
          detail: diagnostics
            .slice(0, 4)
            .map((item) => `${String(item.line)} ${item.severity} ${oneLine(item.message, 100)}`)
            .join(' | '),
          data: { diagnostics: diagnostics.slice(0, 6) },
        }
      })

      await section.step('one root — one jdtls process', async () => {
        assert.equal(lsp.spawned.length, 1, `expected 1 process, spawned ${String(lsp.spawned.length)}`)
        assert.equal(lsp.spawned[0].exited, false)
        return {
          detail: `pid=${String(lsp.spawned[0].child.pid)} alive=true`,
          data: { pid: lsp.spawned[0].child.pid },
        }
      })

      // ── 可选：JDK 类的 `jdt://` 定义与源码（尽力取证；失败只记录不判失败） ──
      await section.step('jdt:// JDK class definition + class-file source (best effort)', async () => {
        const definition = await manager.definition(root, file, 10, 10, { timeoutMs: 20_000 })
        if (!definition.ok || definition.value.length === 0) {
          section.unverifiedItem('jdt:// JDK class definition returned no target in this environment (jdtls may not attach JDK source)')
          return { detail: 'no JDK definition target (recorded as unverified)', data: { ok: false } }
        }
        const target = definition.value[0]
        const jdtUri = target.uri ?? ''
        assert.match(jdtUri, /^jdt:\/\//u, `expected a jdt:// URI for System, got: ${oneLine(jdtUri)}`)
        /*
         * 源码请求走两条 0.6 兼容链：jdtls 私有的 `java/classFileContents` 优先，
         * LSP 3.18 的 `workspace/textDocumentContent` 作为降级（与 lang-java 的
         * class-file 兼容层同一策略）。哪条成功就记哪条。
         */
        let sourceText
        let usedMethod
        for (const method of ['java/classFileContents', 'workspace/textDocumentContent']) {
          const raw = await manager.request(
            root,
            'java',
            method,
            method === 'java/classFileContents'
              ? { uri: jdtUri }
              : { textDocument: { uri: jdtUri }, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
            { timeoutMs: 30_000 },
          )
          const inner = raw.ok ? raw.value : undefined
          if (inner?.ok !== true) continue
          const result = inner.result
          const text = typeof result === 'string' ? result : typeof result?.value === 'string' ? result.value : undefined
          if (text !== undefined) {
            sourceText = text
            usedMethod = method
            break
          }
        }
        if (sourceText === undefined) {
          section.unverifiedItem('jdt:// class-file source request returned no source text (recorded, not asserted)')
          return { detail: `jdt:// URI ok: ${oneLine(jdtUri, 200)}; source not available`, data: { uri: jdtUri, source: null } }
        }
        assert.match(sourceText, /class System/u, 'the JDK source should contain "class System"')
        return {
          detail: `jdt:// URI + ${String(sourceText.split('\n').length)} lines of JDK source via ${String(usedMethod)}`,
          data: { uri: jdtUri, sourceLines: sourceText.split('\n').length, method: usedMethod },
        }
      })

      await section.step('dispose stops the jdtls process (no orphan)', async () => {
        await manager.dispose()
        return await assertNoOrphans(lsp.spawned)
      })
    } finally {
      await manager.dispose().catch(() => {})
      await assertNoOrphans(lsp.spawned).catch(() => {
        for (const record of lsp.spawned) record.child.kill('SIGKILL')
      })
    }

    // ── 真实 JDK 运行（证明全局 JDK 设置可用于普通 Java 程序的编译/运行） ──
    await section.step('the configured JDK really compiles and runs a plain Java class', async () => {
      const helloDir = join(base, 'hello')
      await mkdir(helloDir, { recursive: true })
      await writeFile(join(helloDir, 'Hello.java'), JAVA_HELLO)
      const compile = await runCommand([javacBin, 'Hello.java'], { cwd: helloDir, env })
      assert.equal(compile.code, 0, `javac: ${tail(compile.stderr, 8)}`)
      const run = await runCommand([javaBin, '-cp', helloDir, 'Hello'], { cwd: helloDir, env })
      assert.equal(run.code, 0, `java: ${tail(run.stderr, 8)}`)
      assert.match(run.stdout, /java-hello/u)
      return { detail: `javac exit=0, java exit=0 output=${oneLine(run.stdout)}`, data: { stdout: run.stdout.trim() } }
    })
  } finally {
    if (process.env.DSH_ACCEPTANCE_KEEP === '1') {
      section.note(`kept temp directory: ${base}`)
    } else {
      await rm(base, { recursive: true, force: true })
    }
  }

  // ── 本机无法验证项（诚实记录） ──
  const mvn = await whichCommand('mvn')
  const gradle = await whichCommand('gradle')
  section.unverifiedItem(
    mvn === undefined
      ? 'Maven-project import progress / Maven tool window: no `mvn` on PATH in this environment'
      : `Maven-project import progress / Maven tool window: mvn found at ${mvn}, but the GUI/tool window needs a human click`,
  )
  section.unverifiedItem(
    gradle === undefined
      ? 'Gradle project import / Gradle tool window: no `gradle` on PATH in this environment'
      : `Gradle project import: gradle found at ${gradle}; GUI needs a human click`,
  )
  section.unverifiedItem('Java run / debug / hot-reload / Maven tool window GUI behavior: human gate (no browser automation here); covered by the 0.6 regression suites, real click not performed')
  section.unverifiedItem('jdt:// JDK class source: attempted above; whether the result above is the full source depends on jdtls source attachment')
}

// ─────────────────────────── 安装执行器段 ───────────────────────────

/** 安装段：票 06 核心安装器的真实子进程端到端（临时 home，不污染系统）。 */
async function installSection(section) {
  const { languageServiceInstallPlanOf, languageServiceInstallShouldExecute } = await import(MODULES.install)
  const { createLanguageServiceInstaller } = await import(MODULES.installCore)
  const { languageServiceInstallRootOf } = await import(MODULES.installPaths)
  const tsDefinition = await import(MODULES.tsDefinition)
  const installPlan = new tsDefinition.TypeScriptLanguageServiceHost({}).definition().installPlan
  assert.ok(installPlan !== undefined, 'the TypeScript service should declare an install plan')

  const base = await mkdtemp(join(tmpdir(), 'dsh-acceptance-install-'))
  const home = join(base, 'home')
  const workspaceRoot = join(base, 'workspace')
  await mkdir(workspaceRoot, { recursive: true })
  const npmEnv = {
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    npm_config_progress: 'false',
  }
  const quietLog = { info() {}, warn() {}, debug() {} }
  const installer = createLanguageServiceInstaller({
    subprocess: commandSubprocess(npmEnv),
    log: quietLog,
    homeDir: home,
  })
  const describeOf = (serviceId, plan) =>
    languageServiceInstallPlanOf({ serviceId, root: workspaceRoot, env: process.env, plan, homeDir: home })

  try {
    // ── describe 阶段（纯计划；零副作用） ──
    const plan = await section.step('describe: real adapter install plan → --prefix version dir / cwd / planToken', async () => {
      const result = await describeOf('typescript', installPlan)
      assert.equal(result.ok, true, result.ok ? '' : result.failure.message)
      const value = result.value
      assert.equal(value.kind, 'package')
      assert.equal(value.manager, 'npm')
      assert.equal(value.package, 'typescript-language-server')
      assert.equal(value.version, '6.1.0')
      assert.deepEqual(value.argv?.slice(0, 3), ['npm', 'install', '--prefix'])
      assert.equal(
        value.cwd,
        join(languageServiceInstallRootOf(home), 'typescript', '6.1.0'),
        'the install target must be the global install root, not an npm global prefix',
      )
      assert.ok(value.argv?.includes('--ignore-scripts'), 'the package manager must not run workspace scripts')
      assert.match(value.planToken, /^[0-9a-f]{16}$/u)
      assert.match(value.display, /--prefix /u)
      return {
        detail: `${value.display} (cwd=${value.cwd} token=${value.planToken})`,
        data: value,
      }
    })

    await section.step('approval gate: only an explicit approve:true may execute', async () => {
      assert.equal(languageServiceInstallShouldExecute(), false)
      assert.equal(languageServiceInstallShouldExecute({}), false)
      assert.equal(languageServiceInstallShouldExecute({ approve: false }), false)
      assert.equal(languageServiceInstallShouldExecute({ approve: true }), true)
      return 'no request → false; approve:false → false; approve:true → true'
    })

    await section.step('unsafe install plans are rejected before any spawn (manager whitelist / argv injection)', async () => {
      const basePlan = {
        kind: 'package',
        manager: 'npm',
        version: '1.0.0',
        bin: 'whatever',
        verification: 'manager',
        reason: 'acceptance: this plan is only used to exercise describe validation',
      }
      const unknownManager = await describeOf('x', { ...basePlan, manager: 'cargo', package: 'whatever' })
      assert.equal(unknownManager.ok, false)
      assert.match(unknownManager.failure.message, /not supported by the core installer/u)
      const injectedPackage = await describeOf('x', { ...basePlan, package: '--prefix' })
      assert.equal(injectedPackage.ok, false)
      assert.match(injectedPackage.failure.message, /cannot be used in an install command/u)
      const injectedRange = await describeOf('x', { ...basePlan, package: 'typescript-language-server', version: '^6; rm -rf /' })
      assert.equal(injectedRange.ok, false)
      assert.match(injectedRange.failure.message, /must be an exact version/u)
      const noPlan = await languageServiceInstallPlanOf({
        serviceId: 'x',
        root: workspaceRoot,
        env: process.env,
        plan: { kind: 'artifact', verification: 'sha256', candidates: async () => [] },
        homeDir: home,
      })
      assert.equal(noPlan.ok, false)
      assert.equal(noPlan.failure.code, 'not-installed')
      return 'unknown manager / argv-injection package / injected version / no candidate all rejected'
    })

    await section.step('planToken covers version + url + sha256 (a changed pin gets a different token)', async () => {
      const describe = async (override) => {
        const result = await describeOf('typescript', { ...installPlan, ...override })
        assert.equal(result.ok, true, result.ok ? '' : result.failure.message)
        return result.value.planToken
      }
      const token = await describe({})
      assert.notEqual(await describe({ version: '6.1.1' }), token, 'a version bump must change the token')
      assert.notEqual(
        await describe({ integrity: { ...installPlan.integrity, url: 'https://mirror.example.invalid/typescript-language-server.tgz' } }),
        token,
        'a mirror change must change the token',
      )
      assert.notEqual(
        await describe({ integrity: { ...installPlan.integrity, sha256: 'f'.repeat(64) } }),
        token,
        'a hash change must change the token',
      )
      return 'version / url / sha256 each change the plan token'
    })

    // ── 真实执行：核心安装器下载根包 → 校验 → npm --prefix 装进临时 home ──
    const npmVersion = await runCommand(['npm', '--version'])
    if (npmVersion.code !== 0) {
      section.envSkip('npm is not available, so the real install path cannot be exercised (set up npm or run with --skip install)')
    }
    const versionDir = join(languageServiceInstallRootOf(home), 'typescript', '6.1.0')
    section.note(`real install target: ${versionDir} (temporary home; nothing is installed into the system)`)

    await section.step('execute: the core installer downloads, verifies sha256 and installs under the global root', async () => {
      const result = await installer({ serviceId: 'typescript', root: workspaceRoot, env: process.env, plan: installPlan })
      assert.equal(result.ok, true, `install failed: ${result.ok ? '' : result.message}`)
      const manifest = await readJson(join(versionDir, 'node_modules/typescript-language-server/package.json'))
      assert.ok(manifest !== undefined, 'the package should exist under the version directory')
      assert.match(String(manifest.version), /^6\./u)
      assert.ok(
        await exists(join(versionDir, 'node_modules/.bin/typescript-language-server')),
        'the bin link should exist under the version directory',
      )
      return {
        detail: `installed ${String(manifest.name)}@${String(manifest.version)}; message="${result.ok ? String(result.message ?? '') : ''}"`,
        data: { versionDir, installed: `${String(manifest.name)}@${String(manifest.version)}` },
      }
    })

    await section.step('second execute is idempotent (already installed → ok without a second download)', async () => {
      const result = await installer({ serviceId: 'typescript', root: workspaceRoot, env: process.env, plan: installPlan })
      assert.equal(result.ok, true, `second install failed: ${result.ok ? '' : result.message}`)
      return { detail: `message="${String(result.message ?? '')}"`, data: result }
    })

    await section.step('a failing package install is reported readably (no throw, no version directory)', async () => {
      const badPackage = `dsh-acceptance-package-that-does-not-exist-${String(Date.now()).slice(-6)}`
      const badPlan = {
        kind: 'package',
        manager: 'npm',
        package: badPackage,
        version: '1.0.0',
        bin: badPackage,
        verification: 'manager',
        reason: 'acceptance: this step intentionally installs a nonexistent package to exercise the failure path',
      }
      const result = await installer({ serviceId: 'missing', root: workspaceRoot, env: process.env, plan: badPlan })
      assert.equal(result.ok, false, 'installing a nonexistent package must fail')
      assert.equal(result.code, 'install-failed')
      assert.match(result.message, /ERR|E404|404|not found|network|registry|exited/u)
      assert.equal(await exists(join(languageServiceInstallRootOf(home), 'missing')), false, 'a failed install must not leave a version directory')
      return {
        detail: `ok=false code=${String(result.code)} message="${oneLine(result.message, 240)}"`,
        data: result,
      }
    })

    await section.step('the install root default (production path) is under ~/.dsh/dshIDE/language-servers', async () => {
      assert.equal(languageServiceInstallRootOf(HOME), `${HOME}/.dsh/dshIDE/language-servers`)
      return languageServiceInstallRootOf(HOME)
    })
  } finally {
    if (process.env.DSH_ACCEPTANCE_KEEP === '1') {
      section.note(`kept temp directory: ${base}`)
    } else {
      await rm(base, { recursive: true, force: true })
    }
  }
}

// ─────────────────────────── 宿主段（设置持久/损坏降级） ───────────────────────────

/** 宿主段：新进程读设置（等价宿主重启）、坏设置/坏项目配置降级可读。 */
async function hostSection(section) {
  const [{ readGlobalSettings, writeGlobalSettings, globalSettingsViewOf, GLOBAL_SETTINGS_VERSION }, tsDefinition, pyDefinition] =
    await Promise.all([
      import(MODULES.globalSettings),
      import(MODULES.tsDefinition),
      import(MODULES.pyDefinition),
    ])
  const tsModel = await import(repoUrl('packages/languages/dsh-ide-lang-typescript/lib/project/model.js'))

  const base = await mkdtemp(join(tmpdir(), 'dsh-acceptance-host-'))
  const home = join(base, 'home')
  const settingsFile = join(home, '.dsh/dshIDE/settings.json')
  const freshScript = join(base, 'fresh-read.mjs')
  try {
    await mkdir(dirname(settingsFile), { recursive: true })

    // 一个「新宿主进程」：只 import 构建产物里的设置模块，按默认路径（$HOME）读文件。
    await writeFile(
      freshScript,
      `const { readGlobalSettings, globalSettingsViewOf, GLOBAL_SETTINGS_FILE } = await import(${JSON.stringify(MODULES.globalSettings)})
const read = await readGlobalSettings()
const view = globalSettingsViewOf(read, GLOBAL_SETTINGS_FILE, {})
process.stdout.write(JSON.stringify({ exists: read.exists, values: read.file.values, diagnostics: read.diagnostics, viewPath: view.path, legacy: view.legacy }))
`,
    )
    /** 跑一次「新进程」读取。 */
    const freshRead = async (overrideEnv = {}) => {
      const result = await runCommand([process.execPath, freshScript], {
        cwd: base,
        env: { ...process.env, HOME: home, USERPROFILE: home, ...overrideEnv },
      })
      assert.equal(result.code, 0, `fresh process exited ${String(result.code)}: ${tail(result.stderr, 6)}`)
      return JSON.parse(result.stdout)
    }

    await section.step('settings survive a fresh process (host restart) — persisted file read from $HOME defaults', async () => {
      const values = {
        'jdk.path': '/opt/acceptance-jdk',
        'typescript.installPolicy': 'ask',
        'typescript.path': '/opt/tsserver/bin/typescript-language-server',
        'python.path': '/usr/bin/python3',
      }
      await writeGlobalSettings(settingsFile, { version: GLOBAL_SETTINGS_VERSION, values })
      const fresh = await freshRead()
      assert.equal(fresh.exists, true)
      assert.deepEqual(fresh.values, values, `fresh read: ${JSON.stringify(fresh.values)}`)
      assert.deepEqual(fresh.diagnostics, [])
      assert.equal(fresh.viewPath, settingsFile, 'the default settings path must resolve under the fresh $HOME')
      return {
        detail: `fresh process read ${String(Object.keys(values).length)} values from ${settingsFile}`,
        data: { values: fresh.values, diagnostics: fresh.diagnostics, path: fresh.viewPath },
      }
    })

    await section.step('corrupted settings (bad JSON) degrade to a readable diagnostic, not a crash', async () => {
      await writeFile(settingsFile, '{ this is not json ')
      const fresh = await freshRead()
      assert.equal(fresh.exists, true)
      assert.deepEqual(fresh.values, {})
      assert.deepEqual(fresh.diagnostics, ['invalid-json'])
      return { detail: `exists=true values={} diagnostics=${JSON.stringify(fresh.diagnostics)}`, data: fresh }
    })

    await section.step('corrupted settings (bad structure) degrade to a readable diagnostic, not a crash', async () => {
      await writeFile(settingsFile, JSON.stringify({ version: 1, values: [] }))
      const fresh = await freshRead()
      assert.equal(fresh.exists, true)
      assert.deepEqual(fresh.values, {})
      assert.deepEqual(fresh.diagnostics, ['invalid-values'])
      return { detail: `exists=true values={} diagnostics=${JSON.stringify(fresh.diagnostics)}`, data: fresh }
    })

    await section.step('a corrupted tsconfig.json parses into a readable project problem (no throw)', async () => {
      const projectRoot = join(base, 'broken-ts')
      await mkdir(projectRoot, { recursive: true })
      const configPath = join(projectRoot, 'tsconfig.json')
      await writeFile(configPath, '{ "compilerOptions": ') // 截断的 JSON：JSONC 的尾逗号容错也救不了
      const model = await tsModel.readTsconfigModel(tsDefinition.nodeProbeFs(), configPath)
      assert.ok(model.problems.some((problem) => problem.code === 'tsconfig.invalid-json'), JSON.stringify(model.problems))
      const facts = await tsModel.projectFactsOf(projectRoot, tsDefinition.nodeProbeFs())
      assert.ok(facts.model !== undefined, 'projectFactsOf should still return a model')
      assert.ok((facts.model?.problems.length ?? 0) > 0, 'the model should carry the readable problem')
      // 产品路径（适配器 inspect）也不崩：项目配置问题可读。
      const host = new tsDefinition.TypeScriptLanguageServiceHost({})
      const inspection = await host.inspect({ root: projectRoot, env: process.env })
      assert.equal(typeof inspection, 'object')
      return {
        detail: `problem=${oneLine(model.problems[0]?.message ?? '', 240)}`,
        data: { problems: model.problems, inspectionAvailable: inspection.available },
      }
    })

    await section.step('a corrupted pyrightconfig.json degrades to readable project facts (no throw)', async () => {
      const projectRoot = join(base, 'broken-py')
      await mkdir(projectRoot, { recursive: true })
      await writeFile(join(projectRoot, 'broken.py'), 'def f(x):\n    return x\n')
      await writeFile(join(projectRoot, 'pyrightconfig.json'), '{ "typeCheckingMode": "strict", ')
      const host = new pyDefinition.PythonLanguageServiceHost({})
      const inspection = await host.inspect({ root: projectRoot, env: process.env })
      assert.equal(inspection.available, true, 'pyright itself should still be detected')
      assert.match(String(inspection.hint), /project config: .*pyrightconfig\.json/u)
      return { detail: oneLine(String(inspection.hint), 300), data: { hint: inspection.hint } }
    })

    await section.step('a missing settings file is a normal empty state (not an error)', async () => {
      const result = await readGlobalSettings(join(base, 'does-not-exist/settings.json'))
      assert.equal(result.exists, false)
      assert.deepEqual(result.file.values, {})
      assert.deepEqual(result.diagnostics, [])
      return 'exists=false, empty values, no diagnostics'
    })
  } finally {
    if (process.env.DSH_ACCEPTANCE_KEEP === '1') {
      section.note(`kept temp directory: ${base}`)
    } else {
      await rm(base, { recursive: true, force: true })
    }
  }
}

// ─────────────────────────── 加语言实测段 ───────────────────────────

/** 统计一个真实语言包的文件足迹（供「加一门语言要写什么」清单）。 */
async function languagePackageFootprint(packageDir) {
  const root = join(REPO_ROOT, 'packages', packageDir)
  const walkFiles = async (dir, options = {}) => {
    const out = []
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === 'client' || entry.name === '.scratch' || entry.name === 'test') continue
      const child = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...(await walkFiles(child, options)))
      else out.push(child)
    }
    return out
  }
  const hostSources = (await walkFiles(join(root, 'src'))).filter(
    (file) => /\.tsx?$/u.test(file) && !file.includes('/src/client/'),
  )
  const localeMeta = (await readdir(join(root, 'locale')).catch(() => [])).filter((name) => name.endsWith('.json'))
  const clientLocaleDir = join(root, 'src/client/locale')
  const clientLocales = (await readdir(clientLocaleDir).catch(() => [])).filter((name) => /\.(?:ts|json)$/u.test(name))
  const packageManifests = (await readdir(root)).filter((name) => /^(?:package\.json|tsconfig.*\.json|tsdown\.config\.ts|README(?:\.en)?\.md)$/u.test(name))
  return {
    package: packageDir,
    hostSourceFiles: hostSources.length,
    hostSources: hostSources.map((file) => file.slice(root.length + 1)),
    localeMetaFiles: localeMeta.length,
    clientLocaleFiles: clientLocales.length,
    manifests: packageManifests,
  }
}

/** 加语言实测段：假定义 + 假 LSP → 全部宿主面可用，核心/外壳零改动。 */
async function fakeSection(section) {
  const [{ LanguageRegistry }, fakeHelpers, { LanguageServiceManager }, { editorLanguagesOf }, globalSettings, settingsCatalog] =
    await Promise.all([
      import(MODULES.sharedLanguage),
      import(MODULES.fakeHelpers),
      import(MODULES.manager),
      import(MODULES.editorLanguages),
      import(MODULES.globalSettings),
      import(MODULES.settingsCatalog),
    ])

  // 「加语言核心/外壳零改动」的**基线**：先记下当前工作树（本脚本自己只写临时目录，
  // 不碰仓库）。加完假语言后再比一次 —— 差值必须为 0。
  //
  // 为什么是差值而不是"git status 为空"：验收脚本经常在别的票的工作树上跑
  // （0.7 票 12 收口时工作树本来就有版本/文档改动），拿"绝对干净"当断言会把
  // 无关改动误报成"加语言改了核心"。差值才是这个步骤要证明的事实。
  const corePaths = [
    'packages/base/dsh-ide-runs',
    'packages/base/dsh-ide-workbench',
    'packages/base/dsh-ide-files',
    'packages/base/dsh-ide-shared/src',
    'package.json',
    'dev.patch.yml',
  ]
  const coreStatusBefore = await runCommand(['git', 'status', '--porcelain', '--', ...corePaths], { cwd: REPO_ROOT })
  const coreDiffBefore = await runCommand(['git', 'diff', '--numstat', '--', ...corePaths], { cwd: REPO_ROOT })
  assert.equal(coreStatusBefore.code, 0, 'git status failed (baseline)')

  const base = await mkdtemp(join(tmpdir(), 'dsh-acceptance-fake-'))
  const root = join(base, 'workspace')
  await mkdir(root, { recursive: true })
  const settingsFile = join(base, 'settings.json')
  try {
    /*
     * 票 08 收口后的形状：用 `artifacts`（server + managed runtime + discover runtime）而不是
     * 旧 `installPlan`，覆盖「两件产物行 / 自动只认托管 / 手动零校验」三件事。
     */
    const fakeService = fakeHelpers.createFakeLanguageService({
      artifacts: [
        fakeHelpers.FAKE_SERVER_ARTIFACT,
        fakeHelpers.FAKE_RUNTIME_ARTIFACT,
        fakeHelpers.FAKE_DISCOVER_ARTIFACT,
      ],
      capabilities: [
        'definition',
        'declaration',
        'typeDefinition',
        'references',
        'hover',
        'completion',
        'documentSymbols',
        'workspaceSymbols',
        'diagnostics',
      ],
    })
    const fakeRegistration = fakeHelpers.createFakeLanguageRegistration({
      service: fakeService,
      overrides: {
        editor: {
          languageId: 'fake',
          extensions: ['.fake', '.fake-alt'],
          capabilities: {
            navigation: true,
            references: true,
            structure: true,
            diagnostics: true,
            runAnchors: false,
            hover: true,
            completion: true,
            declaration: true,
            typeDefinition: true,
            workspaceSymbols: true,
          },
        },
      },
    })

    const registry = new LanguageRegistry()
    registry.register(fakeRegistration)
    const lsp = lspSubprocess()
    const manager = new LanguageServiceManager({ registry, subprocess: lsp.subprocess, log: QUIET_LOG })
    try {
      await section.step('a fake LanguageServiceDefinition appears in statuses without core edits', async () => {
        const statuses = await manager.statuses(root)
        assert.equal(statuses.ok, true)
        assert.equal(statuses.value.length, 1)
        assert.equal(statuses.value[0].serviceId, fakeHelpers.FAKE_SERVICE_ID)
        assert.equal(statuses.value[0].phase, 'stopped')
        assert.deepEqual(statuses.value[0].languageIds, [...fakeHelpers.FAKE_LANGUAGE_IDS])
        return {
          detail: `serviceId=${statuses.value[0].serviceId} languages=${statuses.value[0].languageIds.join(',')} phase=stopped`,
          data: { status: statuses.value[0] },
        }
      })

      await section.step('the fake service reaches ready over a real stdio LSP server', async () => {
        const synced = await manager.sync(root, 'demo.fake', 'fake document')
        assert.equal(synced.ok, true, synced.ok ? '' : synced.failure.message)
        assert.equal(synced.value.phase, 'ready')
        return {
          detail: `phase=ready capabilities=${Object.entries(synced.value.capabilities)
            .filter(([, value]) => value === true)
            .map(([key]) => key)
            .join(',')}`,
          data: { capabilities: synced.value.capabilities },
        }
      })

      await section.step('all languageService* endpoints work for the fake language (no core switch on language id)', async () => {
        const hover = await manager.hover(root, 'demo.fake', 0, 0)
        assert.equal(hover.ok, true, hover.ok ? '' : hover.failure.message)
        const definition = await manager.definition(root, 'demo.fake', 0, 0)
        assert.equal(definition.ok, true, definition.ok ? '' : definition.failure.message)
        const references = await manager.references(root, 'demo.fake', 0, 0)
        assert.equal(references.ok, true, references.ok ? '' : references.failure.message)
        const completion = await manager.completion(root, 'demo.fake', 0, 0)
        assert.equal(completion.ok, true, completion.ok ? '' : completion.failure.message)
        assert.ok(completion.value.length > 0)
        const symbols = await manager.documentSymbols(root, 'demo.fake')
        assert.equal(symbols.ok, true, symbols.ok ? '' : symbols.failure.message)
        assert.ok(symbols.value.length > 0)
        const workspaceSymbols = await manager.workspaceSymbols(root, 'fake')
        assert.equal(workspaceSymbols.ok, true, workspaceSymbols.ok ? '' : workspaceSymbols.failure.message)
        const diagnostics = await eventually(
          async () => {
            const outcome = await manager.diagnostics(root)
            if (!outcome.ok) return undefined
            return outcome.value.length > 0 ? outcome.value : undefined
          },
          { timeoutMs: 15_000, label: 'fake server publishDiagnostics' },
        )
        assert.equal(lsp.spawned.length, 1, 'one fake service → one process')
        return {
          detail: `hover/definition/references/completion(${String(completion.value.length)})/outline(${String(symbols.value.length)})/workspaceSymbols(${String(workspaceSymbols.value.symbols.length)})/diagnostics(${String(diagnostics.length)})`,
          data: {
            completion: completion.value.slice(0, 5).map((item) => item.label),
            symbols: symbols.value.map((symbol) => symbol.name),
            diagnostics: diagnostics.slice(0, 3),
          },
        }
      })

      await section.step('editorLanguages exposes the fake language with normalized capabilities + hasLanguageService', async () => {
        const descriptors = editorLanguagesOf(registry)
        assert.equal(descriptors.length, 1)
        const descriptor = descriptors[0]
        assert.equal(descriptor.languageId, 'fake')
        assert.deepEqual(descriptor.extensions, ['.fake', '.fake-alt'])
        assert.equal(descriptor.hasLanguageService, true)
        assert.equal(descriptor.capabilities.navigation, true)
        assert.equal(descriptor.capabilities.hover, true)
        assert.equal(descriptor.capabilities.completion, true)
        assert.equal(descriptor.capabilities.workspaceSymbols, true)
        assert.equal(descriptor.capabilities.runAnchors, false)
        return {
          detail: `languageId=fake extensions=${descriptor.extensions.join(',')} hasLanguageService=true capabilities=${Object.entries(descriptor.capabilities).filter(([, value]) => value).map(([key]) => key).join(',')}`,
          data: { descriptor },
        }
      })

      await section.step('settings-page model (globalSettingsCatalogOf) renders the fake service + its 4 standard fields', async () => {
        const globalValues = {
          [`${fakeHelpers.FAKE_SERVICE_ID}.path`]: '/opt/fake-language-server',
          [`${fakeHelpers.FAKE_SERVICE_ID}.installPolicy`]: 'ask',
        }
        await globalSettings.writeGlobalSettings(settingsFile, {
          version: globalSettings.GLOBAL_SETTINGS_VERSION,
          values: globalValues,
        })
        const read = await globalSettings.readGlobalSettings(settingsFile)
        const view = globalSettings.globalSettingsViewOf(read, settingsFile, {})
        const catalog = settingsCatalog.globalSettingsCatalogOf(view, [], [
          { definition: fakeService, inspection: { available: true, version: '9.9.9', source: 'global' } },
        ])
        const entry = catalog.languageServices?.[0]
        assert.ok(entry !== undefined, 'the fake service should appear in the settings catalog')
        assert.equal(entry.serviceId, fakeHelpers.FAKE_SERVICE_ID)
        assert.equal(entry.fields.length, 4)
        assert.deepEqual(entry.fields.map((field) => field.key), ['path', 'version', 'installPolicy', 'trace'])
        assert.equal(entry.effective.path.value, '/opt/fake-language-server')
        assert.equal(entry.effective.path.source, 'global')
        assert.equal(entry.effective.installPolicy.value, 'ask')
        assert.equal(entry.installPlan?.kind, 'artifact', '安装声明来自 server 产物的 auto.install（artifact 档）')
        assert.equal(entry.installPlan?.package, undefined, 'artifact 档没有包管理器字段')
        assert.equal(entry.autoInstall, true)
        assert.equal(entry.check.state, 'ok')
        assert.equal(entry.capabilities.definition, true)
        assert.deepEqual(entry.languageIds, [...fakeHelpers.FAKE_LANGUAGE_IDS])
        return {
          detail: `fields=${entry.fields.map((field) => field.key).join(',')} check=${entry.check.state} install=${String(entry.installPlan?.kind)} ${String(entry.installPlan?.package)}@${String(entry.installPlan?.version)}`,
          data: { entry },
        }
      })

      await section.step('production artifact declarations: 3 rows (server / managed runtime / discover) with inspected facts', async () => {
        const artifactFacts = {}
        for (const artifact of fakeService.artifacts ?? []) {
          artifactFacts[artifact.id] = await artifact.inspect({ root, env: process.env })
        }
        const globalValues = {
          [`${fakeHelpers.FAKE_SERVICE_ID}.path`]: '/opt/fake-language-server',
        }
        await globalSettings.writeGlobalSettings(settingsFile, {
          version: globalSettings.GLOBAL_SETTINGS_VERSION,
          values: globalValues,
        })
        const read = await globalSettings.readGlobalSettings(settingsFile)
        const view = globalSettings.globalSettingsViewOf(read, settingsFile, {})
        const catalog = settingsCatalog.globalSettingsCatalogOf(view, [], [
          { definition: fakeService, inspection: { available: true, version: '9.9.9', source: 'global' }, artifactFacts },
        ])
        const entry = catalog.languageServices?.[0]
        assert.ok(entry !== undefined)
        const views = entry.artifacts ?? []
        assert.equal(views.length, 3, 'two managed artifacts + the single discover artifact should render three rows')
        assert.deepEqual(
          views.map((artifact) => ({ id: artifact.id, role: artifact.role })),
          [
            { id: 'server', role: 'server' },
            { id: 'fake-runtime', role: 'runtime' },
            { id: 'fake-discovered', role: 'runtime' },
          ],
        )
        // server 行：自动模式 + 旧 key 回退（`<serviceId>.path`）+ 未安装事实。
        const server = views[0]
        assert.equal(server.mode.value, 'auto')
        assert.equal(server.path.value, '/opt/fake-language-server', 'server 产物的 path 空时回退旧 <serviceId>.path')
        assert.equal(server.fact.available, false)
        assert.equal(server.fact.source, 'missing')
        assert.equal(server.install?.kind, 'artifact')
        // managed runtime 行：已托管（fact available）+ 包管理器安装摘要。
        const runtime = views[1]
        assert.equal(runtime.fact.available, true)
        assert.equal(runtime.fact.source, 'managed')
        assert.match(String(runtime.fact.path), /runtimes\/fake-runtime\//u)
        assert.equal(runtime.install?.kind, 'package')
        // discover 行：没有安装摘要，事实是「未发现」。
        const discover = views[2]
        assert.equal(discover.fact.available, false)
        assert.equal(discover.fact.source, 'missing')
        assert.equal(discover.install, undefined, 'discover 产物没有安装摘要（核心不下载）')
        return {
          detail: `rows=${views.map((artifact) => `${artifact.id}:${artifact.fact.source}`).join(', ')}; server path falls back to the legacy <serviceId>.path key`,
          data: { artifacts: views },
        }
      })

      await section.step('auto mode only plans managed artifacts: runtime first, then server; discover is never downloaded', async () => {
        const makeMissing = (artifact) => ({
          ...artifact,
          inspect: async () => ({ available: false, source: 'missing' }),
        })
        const missingService = fakeHelpers.createFakeLanguageService({
          id: 'fake-artifacts',
          languageIds: ['fake-artifacts'],
          artifacts: [
            makeMissing(fakeHelpers.FAKE_SERVER_ARTIFACT),
            makeMissing(fakeHelpers.FAKE_RUNTIME_ARTIFACT),
            fakeHelpers.FAKE_DISCOVER_ARTIFACT,
          ],
        })
        const artifactRegistry = new LanguageRegistry()
        artifactRegistry.register(
          fakeHelpers.createFakeLanguageRegistration({
            id: 'fake-artifacts-lang',
            languageId: 'fake-artifacts',
            extensions: ['.fake-artifacts'],
            service: missingService,
          }),
        )
        const artifactManager = new LanguageServiceManager({ registry: artifactRegistry, subprocess: lsp.subprocess, log: QUIET_LOG })
        try {
          const described = await artifactManager.describeArtifactInstalls(root, 'fake-artifacts')
          assert.equal(described.ok, true, described.ok ? '' : described.failure.message)
          const plans = described.value.plans
          assert.deepEqual(
            plans.map((plan) => ({ artifactId: plan.artifactId, slot: plan.slot })),
            [
              { artifactId: 'fake-runtime', slot: 'runtime' },
              { artifactId: 'server', slot: 'server' },
            ],
            'runtime must be planned before server, and the discover artifact must never appear',
          )
          assert.equal(plans.length, 2, 'only the two managed artifacts are planned')
          const install = await import(MODULES.install)
          assert.equal(
            described.value.planToken,
            install.languageServiceInstallPlanTokenOf(plans),
            'the report-level planToken is the merged fingerprint of all child plans',
          )
          assert.match(described.value.planToken, /^[0-9a-f]{16}$/u)

          // 手动模式：两只 managed 都切 manual → 核心不生成任何计划、也**不做任何校验**（inspect 一次都不调）。
          const inspectCalls = []
          const trackedService = fakeHelpers.createFakeLanguageService({
            id: 'fake-artifacts-manual',
            languageIds: ['fake-artifacts-manual'],
            artifacts: [
              {
                ...fakeHelpers.FAKE_SERVER_ARTIFACT,
                inspect: async () => {
                  inspectCalls.push('server')
                  return { available: false, source: 'missing' }
                },
              },
              {
                ...fakeHelpers.FAKE_RUNTIME_ARTIFACT,
                inspect: async () => {
                  inspectCalls.push('fake-runtime')
                  return { available: false, source: 'missing' }
                },
              },
              fakeHelpers.FAKE_DISCOVER_ARTIFACT,
            ],
          })
          const manualRegistry = new LanguageRegistry()
          manualRegistry.register(
            fakeHelpers.createFakeLanguageRegistration({
              id: 'fake-artifacts-manual-lang',
              languageId: 'fake-artifacts-manual',
              extensions: ['.fake-manual'],
              service: trackedService,
            }),
          )
          const manualManager = new LanguageServiceManager({
            registry: manualRegistry,
            subprocess: lsp.subprocess,
            log: QUIET_LOG,
            artifactModeFor: async () => 'manual',
          })
          try {
            const manual = await manualManager.describeArtifactInstalls(root, 'fake-artifacts-manual')
            assert.equal(manual.ok, true, manual.ok ? '' : manual.failure.message)
            assert.deepEqual(manual.value.plans, [], 'manual mode never plans a download')
            assert.deepEqual(inspectCalls, [], 'manual mode performs zero validation: no inspect / existence / version check at all')
          } finally {
            await manualManager.dispose()
          }
          return {
            detail: `auto plans: ${plans.map((plan) => `${String(plan.artifactId)}(${String(plan.slot)})`).join(' → ')}; planToken=${described.value.planToken}; manual plans=0 with 0 inspections`,
            data: { plans, planToken: described.value.planToken, manualInspections: inspectCalls },
          }
        } finally {
          await artifactManager.dispose()
        }
      })

      await section.step('settings write path accepts the fake service keys (validate + patch + persist)', async () => {
        const read = await globalSettings.readGlobalSettings(settingsFile)
        const view = globalSettings.globalSettingsViewOf(read, settingsFile, {})
        const catalog = settingsCatalog.globalSettingsCatalogOf(view, [], [
          { definition: fakeService, inspection: { available: true, version: '9.9.9', source: 'global' } },
        ])
        const patch = { set: { [`${fakeHelpers.FAKE_SERVICE_ID}.installPolicy`]: 'manual', [`${fakeHelpers.FAKE_SERVICE_ID}.trace`]: 'verbose' } }
        const error = settingsCatalog.validateGlobalSettingsPatch(catalog, patch)
        assert.equal(error, undefined, String(error))
        const next = globalSettings.applyGlobalSettingsPatch(read.file, patch)
        await globalSettings.writeGlobalSettings(settingsFile, next)
        const reread = await globalSettings.readGlobalSettings(settingsFile)
        assert.equal(reread.file.values[`${fakeHelpers.FAKE_SERVICE_ID}.installPolicy`], 'manual')
        assert.equal(reread.file.values[`${fakeHelpers.FAKE_SERVICE_ID}.trace`], 'verbose')
        return {
          detail: `persisted installPolicy=manual trace=verbose via the same validation/write path the settings page uses`,
          data: { values: reread.file.values },
        }
      })

      await section.step('dispose stops the fake LSP server (no orphan)', async () => {
        await manager.dispose()
        return await assertNoOrphans(lsp.spawned)
      })
    } finally {
      await manager.dispose().catch(() => {})
      await assertNoOrphans(lsp.spawned).catch(() => {
        for (const record of lsp.spawned) record.child.kill('SIGKILL')
      })
    }

    // ── 零改动实测：核心（runs）与外壳（workbench/files/settings/shared 源码）相对基线无任何 diff ──
    await section.step('measured: 0 core/shell files changed by adding this language (git diff/status delta)', async () => {
      const status = await runCommand(['git', 'status', '--porcelain', '--', ...corePaths], { cwd: REPO_ROOT })
      assert.equal(status.code, 0, 'git status failed')
      assert.equal(
        status.stdout,
        coreStatusBefore.stdout,
        `core/shell files changed by the fake language:\nbefore:\n${coreStatusBefore.stdout}\nafter:\n${status.stdout}`,
      )
      const diff = await runCommand(['git', 'diff', '--numstat', '--', ...corePaths], { cwd: REPO_ROOT })
      assert.equal(diff.stdout, coreDiffBefore.stdout, `core/shell diff changed by the fake language:\n${diff.stdout}`)
      const preExisting = coreStatusBefore.stdout.trim() === '' ? 0 : coreStatusBefore.stdout.trim().split('\n').length
      return {
        detail: `coreFilesChangedByFake=0 (${corePaths.join(', ')}; pre-existing dirty entries in worktree: ${String(preExisting)})`,
        data: { coreFilesChangedByFake: 0, preExistingDirtyEntries: preExisting, corePaths },
      }
    })

    // ── 真实新语言包的文件足迹（实测，供「加语言清单」） ──
    await section.step('measured: real language package footprint (files a real new language needs)', async () => {
      const footprints = []
      for (const packageDir of ['dsh-ide-lang-python', 'dsh-ide-lang-java', 'dsh-ide-lang-typescript']) {
        footprints.push(await languagePackageFootprint(packageDir))
      }
      const python = footprints.find((item) => item.package === 'dsh-ide-lang-python')
      assert.ok(python !== undefined)
      assert.equal(python.localeMetaFiles, 8, 'a real language package ships 8 locale meta files')
      assert.equal(python.clientLocaleFiles >= 7, true, 'index + 6 non-default locale copy files')
      assert.ok(python.hostSourceFiles >= 3, 'adapter/locate/definition + capabilities + index wiring')
      const records = footprints.map(
        (item) => `${item.package}: host-src=${String(item.hostSourceFiles)} locale-meta=${String(item.localeMetaFiles)} client-locale=${String(item.clientLocaleFiles)} manifests=${item.manifests.join('/')}`,
      )
      return { detail: records.join('; '), data: { footprints } }
    })
  } finally {
    if (process.env.DSH_ACCEPTANCE_KEEP === '1') {
      section.note(`kept temp directory: ${base}`)
    } else {
      await rm(base, { recursive: true, force: true })
    }
  }
}

// ─────────────────────────── 入口：参数 / 汇总 / JSON ───────────────────────────

/** 解析 `--flag=value` / `--flag value` / `--flag`。 */
function parseArgs(argv) {
  const options = { only: undefined, skip: undefined, json: undefined, jsonOnly: false, help: false }
  const takeValue = (index, name) => {
    const token = argv[index]
    const equals = token.indexOf('=')
    if (equals >= 0) return { value: token.slice(equals + 1), next: index + 1 }
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`)
    return { value, next: index + 2 }
  }
  for (let index = 0; index < argv.length; ) {
    const token = argv[index]
    if (token === '--help' || token === '-h') {
      options.help = true
      index += 1
    } else if (token === '--json') {
      options.json = ''
      index += 1
    } else if (token.startsWith('--json=')) {
      options.json = token.slice('--json='.length)
      index += 1
    } else if (token === '--only' || token.startsWith('--only=')) {
      const taken = takeValue(token.includes('=') ? index : index, 'only')
      options.only = taken.value.split(',').map((value) => value.trim()).filter(Boolean)
      index = taken.next
    } else if (token === '--skip' || token.startsWith('--skip=')) {
      const taken = takeValue(index, 'skip')
      options.skip = taken.value.split(',').map((value) => value.trim()).filter(Boolean)
      index = taken.next
    } else if (token === '--json-only') {
      options.jsonOnly = true
      index += 1
    } else {
      throw new Error(`unknown argument: ${token}`)
    }
  }
  return options
}

/** 打印用法。 */
function printHelp() {
  process.stdout.write(`用法：node scripts/language-services-acceptance.mjs [options]

段（默认全部）：
  ts       真实 tsserver：hover/definition/references/completion/outline/symbols/diagnostics + .ts 运行
  python   真实 pyright + venv：全部请求 + 坏 venv 诚实失败
  java     真实 jdtls：hover/definition/completion（textEdit + 内联自动 import）/outline/diagnostics + jdt:// 尽力取证 + 真实 JDK 编译运行
  install  approval-only 安装执行器：describe/planToken/真 npm（临时 prefix）/失败可读
  host     设置跨进程持久（等价宿主重启）+ 坏设置/坏项目配置降级
  fake     加一个假语言：状态/端点/editorLanguages/设置页模型可用；两件产物行 / 自动只认托管 / 手动零校验；核心/外壳零改动

选项：
  --only ts,python    只跑这些段
  --skip java,install 跳过这些段
  --json              结尾打印机器可读 JSON
  --json=<path>       同上，并写入文件
  --help              本帮助
`)
}

/** 打印最终摘要。 */
function printSummary(sections) {
  process.stdout.write('\n══════════ 语言服务真机验收摘要 ══════════\n')
  for (const section of sections) {
    const seconds = (section.durationMs / 1000).toFixed(1)
    const passed = section.steps.filter((step) => step.status === 'pass').length
    const failed = section.steps.filter((step) => step.status === 'fail').length
    if (section.status === 'pass') {
      process.stdout.write(`PASS  ${section.id.padEnd(8)} ${passed} steps, ${seconds}s\n`)
    } else if (section.status === 'skip') {
      process.stdout.write(`SKIP  ${section.id.padEnd(8)} ${section.skipReason}\n`)
    } else {
      process.stdout.write(`FAIL  ${section.id.padEnd(8)} ${String(failed)} failed step(s), ${seconds}s — ${oneLine(section.error ?? '', 300)}\n`)
    }
    for (const item of section.unverified) {
      process.stdout.write(`      ⊘ 未验证：${oneLine(item, 240)}\n`)
    }
  }
  const pass = sections.filter((section) => section.status === 'pass').length
  const fail = sections.filter((section) => section.status === 'fail').length
  const skip = sections.filter((section) => section.status === 'skip').length
  process.stdout.write(`\nACCEPTANCE SUMMARY: ${String(pass)} passed, ${String(fail)} failed, ${String(skip)} skipped\n`)
}

/** 程序入口。 */
async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (cause) {
    console.error(`✖ ${messageOf(cause)}`)
    printHelp()
    process.exit(2)
  }
  if (options.help) {
    printHelp()
    return
  }
  if (process.platform === 'win32') {
    console.error('✖ 本脚本目前只在 macOS/Linux 上验证过；Windows 属于人工闸门（见维护者内部人工验收清单）。')
    process.exit(2)
  }
  await assertBuilt()

  process.stdout.write('语言服务真机验收（票 11）\n')
  const environment = await environmentFacts()
  process.stdout.write(
    `环境：${environment.platform} · node ${environment.node} · npm ${environment.npm}\n` +
      `      tsserver ${String(environment.tsserver ?? '?')} · typescript ${String(environment.typescript ?? '?')} · pyright ${String(environment.pyright ?? '?')} · jdtls ${String(environment.jdtls ?? '?')}\n` +
      `      JDK ${String(environment.jdk ?? '?')} · python ${environment.python} · mvn=${environment.mvn}\n` +
      `      HEAD ${environment.gitHead}\n`,
  )

  const only = options.only ?? (process.env.DSH_ACCEPTANCE_ONLY ?? '').split(',').map((value) => value.trim()).filter(Boolean)
  const skip = new Set(options.skip ?? (process.env.DSH_ACCEPTANCE_SKIP ?? '').split(',').map((value) => value.trim()).filter(Boolean))
  const known = new Set(SECTION_SPECS.map((spec) => spec.id))
  for (const id of [...only, ...skip]) {
    if (!known.has(id)) {
      console.error(`✖ 未知段 id：${id}（可选：${[...known].join(', ')}）`)
      process.exit(2)
    }
  }
  const selected = SECTION_SPECS.filter((spec) => (only.length === 0 ? true : only.includes(spec.id)) && !skip.has(spec.id))
  if (selected.length === 0) {
    console.error('✖ 没有可执行的段（--only/--skip 过滤后为空）')
    process.exit(2)
  }

  const sections = []
  for (const spec of selected) {
    const section = await runSection(spec)
    sections.push(section)
    if (section.status === 'fail' && options.jsonOnly) break
  }

  printSummary(sections)

  const report = {
    ticket: '11',
    generatedAt: new Date().toISOString(),
    environment,
    sections: sections.map((section) => ({
      id: section.id,
      title: section.title,
      status: section.status,
      durationMs: section.durationMs,
      ...(section.skipReason === undefined ? {} : { skipReason: section.skipReason }),
      ...(section.error === undefined ? {} : { error: section.error }),
      steps: section.steps,
      notes: section.notes,
      unverified: section.unverified,
    })),
    summary: {
      passed: sections.filter((section) => section.status === 'pass').length,
      failed: sections.filter((section) => section.status === 'fail').length,
      skipped: sections.filter((section) => section.status === 'skip').length,
    },
  }
  const json = JSON.stringify(report, null, 2)
  if (options.json !== undefined) {
    if (options.json !== '') {
      const target = isAbsolute(options.json) ? options.json : join(REPO_ROOT, options.json)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, `${json}\n`)
      process.stdout.write(`\nJSON evidence written to ${target}\n`)
    } else {
      process.stdout.write(`\nACCEPTANCE JSON\n${json}\n`)
    }
  }
  process.exit(report.summary.failed > 0 ? 1 : 0)
}

await main().catch((cause) => {
  console.error(`✖ 验收脚本异常：${cause instanceof Error ? cause.stack ?? cause.message : String(cause)}`)
  process.exit(1)
})
