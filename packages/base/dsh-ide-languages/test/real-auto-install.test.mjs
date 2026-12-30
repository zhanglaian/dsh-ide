/**
 * W10 真实首用自动安装验收（env-gated）。
 *
 * 目标：四个语言（Java/jdtls、Python/pyright、TypeScript language server、Vue/Volar）
 * 各用**全新临时 IDE 数据根**（DSH_IDE_HOME）与临时工作区，在真实缺失受管产物时，
 * 通过生产同一套 `LanguagePlatform + attachLspEngine(autoInstall) →
 * AutoInstallOrchestrator → ArtifactEndpoint → 缺省真实安装器` 路径，在**第一次真正
 * 的语言服务请求**里按 pin 清单联网下载 runtime/server、校验 sha256、解包 / npm 安装、
 * 写 registry.json，再重新 resolveServer、spawn 服务器并 initialize，最后返回真实语义
 * 结果（definition / hover）。worker 不手工调用 installer。
 *
 * 每个语言在独立子进程里运行（见 `fixtures/real-auto-install-worker.mjs`），结束后清理
 * 临时工作区与临时 IDE 数据根，不触碰用户真实 `~/.dsh/dshIDE`。它和现有
 * `real-v2-*.test.mjs` 的区别：那些测试假设语言服务器已经装好、用手动路径设置注入；
 * 这里是从**零受管产物**开始，验证自动安装全链路。
 *
 * 必需环境变量：
 * - `DSH_REAL_AUTO_INSTALL=1`：否则整个测试 skip（不会假报 PASS）。
 *
 * 可选环境变量：
 * - `DSH_REAL_AUTO_INSTALL_LANGS=python,typescript,vue,java`（默认四语言全跑；按顺序）；
 * - `DSH_REAL_AUTO_INSTALL_TIMEOUT_MS`：每个语言子进程超时；缺省 Java 2400000（40 分钟，
 *   Temurin 包大且 GitHub 主源在部分网络很慢），其它语言 1200000（20 分钟）；
 * - `DSH_REAL_AUTO_INSTALL_KEEP=1`：保留临时工作区 / IDE 数据根（默认清理）；
 * - `DSH_REAL_AUTO_INSTALL_LOG_DIR=<dir>`：把每个语言的完整日志与结果 JSON 摘要写到
 *   该目录（默认不落盘；适合验收留存，如 `.scratch/auto-install-real/logs`）。
 *
 * 运行（仓库根目录，需要当前各包 `lib/` 已构建）：
 *
 * ```bash
 * DSH_REAL_AUTO_INSTALL=1 \
 * DSH_REAL_AUTO_INSTALL_LOG_DIR=.scratch/auto-install-real/logs \
 * node --test packages/base/dsh-ide-languages/test/real-auto-install.test.mjs
 * ```
 *
 * 前置条件：本机 `node`、`npm`、`tar` 可用；网络能访问各语言 pin 的下载源（或 pin
 * 自带的镜像）。Java 需要从 Adoptium/GitHub 或 NJU 镜像取 Temurin 21（约 200MB）与
 * Eclipse 取 jdtls（约 50MB），耗时和磁盘占用都明显大于其它语言。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ENABLED = process.env.DSH_REAL_AUTO_INSTALL === '1'
const LANGUAGE_NAMES = ['java', 'python', 'typescript', 'vue']
const REQUESTED_LANGS = (process.env.DSH_REAL_AUTO_INSTALL_LANGS ?? 'python,typescript,vue,java')
  .split(',')
  .map((name) => name.trim())
  .filter((name) => name !== '')
const LANGS = REQUESTED_LANGS.filter((name) => LANGUAGE_NAMES.includes(name))
/** 可选覆盖；默认 Java 40 分钟（Temurin 归档大且主源可能很慢），其它语言 20 分钟。 */
const TIMEOUT_OVERRIDE = process.env.DSH_REAL_AUTO_INSTALL_TIMEOUT_MS
const DEFAULT_TIMEOUT_MS = { java: 2_400_000, python: 1_200_000, typescript: 1_200_000, vue: 1_200_000 }
const KEEP = process.env.DSH_REAL_AUTO_INSTALL_KEEP === '1'
const LOG_DIR = process.env.DSH_REAL_AUTO_INSTALL_LOG_DIR ?? ''
const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(HERE, '..', '..', '..', '..')
const WORKER = join(HERE, 'fixtures', 'real-auto-install-worker.mjs')

function killGroup(child) {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    // 进程组已退出。
  }
  try {
    child.kill('SIGKILL')
  } catch {
    // 已退出。
  }
}

function tail(text, max = 6000) {
  return text.length <= max ? text : `…${text.slice(text.length - max)}`
}

function spawnWorker(language, env, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [WORKER, language], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    const timer = setTimeout(() => {
      timedOut = true
      killGroup(child)
    }, timeoutMs)
    timer.unref?.()
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ code: null, signal: null, stdout, stderr: `${stderr}\n${String(error)}`, timedOut })
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      // worker 正常退出时服务器子进程应已全部退出；再清一次进程组兜底，避免遗留。
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // 组已空。
      }
      resolve({ code, signal, stdout, stderr, timedOut })
    })
  })
}

function summaryOf(result) {
  if (result === undefined) return undefined
  const inner = result.ok ? result : result.evidence
  return {
    ok: result.ok,
    language: result.language,
    error: result.error,
    durationMs: result.durationMs,
    node: result.node,
    platform: result.platform,
    arch: result.arch,
    initialArtifacts: inner?.initialArtifacts,
    installedArtifacts: inner?.installedArtifacts?.map((artifact) => ({
      artifactId: artifact.artifactId,
      role: artifact.role,
      autoKind: artifact.autoKind,
      state: artifact.state,
      installed: artifact.installed,
      fact: artifact.fact,
    })),
    registry: inner?.registry,
    installing: inner?.installing,
    launch: inner?.launch,
    session: inner?.session,
    firstUse: inner?.firstUse,
    secondUse: inner?.secondUse,
    processes: inner?.processes,
  }
}

for (const language of LANGS) {
  const timeoutMs =
    TIMEOUT_OVERRIDE !== undefined && TIMEOUT_OVERRIDE.trim() !== ''
      ? Number(TIMEOUT_OVERRIDE)
      : DEFAULT_TIMEOUT_MS[language]
  test(
    `★ 真实首用自动安装：${language} 从空受管产物 → 真实联网安装 → 真实语言服务可用`,
    {
      skip: ENABLED
        ? false
        : 'set DSH_REAL_AUTO_INSTALL=1 (optional DSH_REAL_AUTO_INSTALL_LANGS=python,typescript,vue,java) to run the real auto-install acceptance',
      timeout: timeoutMs + 120_000,
    },
    async (t) => {
      const base = await realpath(tmpdir())
      const sandbox = await mkdtemp(join(base, 'dsh-auto-install-real-'))
      const workspace = join(sandbox, 'workspace')
      const ideHome = join(sandbox, 'ide-home')
      const resultPath = join(sandbox, 'result.json')
      await mkdir(workspace, { recursive: true })
      await mkdir(ideHome, { recursive: true })
      const env = {
        DSH_IDE_HOME: ideHome,
        AUTO_INSTALL_WORKSPACE: workspace,
        AUTO_INSTALL_RESULT: resultPath,
        AUTO_INSTALL_DEADLINE_MS: String(Math.max(30_000, timeoutMs - 45_000)),
        // 不让任何用户自定义下载覆盖 / 真实根泄露进隔离验收；npm 缓存也收进临时根。
        HOME: process.env.HOME ?? '',
        npm_config_cache: join(sandbox, 'npm-cache'),
        npm_config_update_notifier: 'false',
        npm_config_fund: 'false',
        npm_config_audit: 'false',
      }
      let outcome
      let result
      try {
        outcome = await spawnWorker(language, env, timeoutMs)
        try {
          result = JSON.parse(await readFile(resultPath, 'utf8'))
        } catch {
          result = undefined
        }

        if (LOG_DIR !== '') {
          const logDirectory = LOG_DIR.startsWith('/') ? LOG_DIR : join(REPO_ROOT, LOG_DIR)
          await mkdir(logDirectory, { recursive: true })
          await writeFile(
            join(logDirectory, `${language}.log`),
            `# command: DSH_REAL_AUTO_INSTALL=1 node --test packages/base/dsh-ide-languages/test/real-auto-install.test.mjs\n` +
              `# language: ${language}\n# ideHome: ${ideHome}\n# workspace: ${workspace}\n` +
              `# exit: code=${String(outcome.code)} signal=${String(outcome.signal)} timedOut=${String(outcome.timedOut)}\n` +
              `# durationMs: ${String(result?.evidence?.durationMs ?? result?.durationMs ?? 'unknown')}\n--- stdout ---\n${outcome.stdout}\n--- stderr ---\n${outcome.stderr}\n`,
            'utf8',
          )
          await writeFile(
            join(logDirectory, `${language}.result.json`),
            `${JSON.stringify(result === undefined ? { ok: false, error: 'worker produced no result JSON', outcome } : { ...result, stdout: outcome.stdout, stderr: outcome.stderr }, null, 2)}\n`,
            'utf8',
          )
        }

        if (outcome.timedOut) {
          assert.fail(
            `real auto-install worker for ${language} timed out after ${String(timeoutMs)}ms\n` +
              `--- worker stdout tail ---\n${tail(outcome.stdout)}\n--- worker stderr tail ---\n${tail(outcome.stderr)}`,
          )
        }
        if (outcome.code !== 0 || result?.ok !== true) {
          assert.fail(
            `real auto-install worker for ${language} failed (exit ${String(outcome.code)}, signal ${String(outcome.signal)}): ` +
              `${result?.error ?? 'no structured error'}\n` +
              `--- worker stdout tail ---\n${tail(outcome.stdout)}\n` +
              `--- worker stderr tail ---\n${tail(outcome.stderr)}` +
              (result?.stack === undefined ? '' : `\n--- worker stack ---\n${result.stack}`),
          )
        }

        const evidence = result
        assert.equal(evidence.language, language)
        const summary = summaryOf(result)
        t.diagnostic(`real auto-install summary for ${language}:\n${JSON.stringify(summary, null, 2)}`)
        assert.equal(summary.ok, true)
        assert.ok(summary.registry.length >= (language === 'python' ? 1 : 2))
        assert.ok(summary.firstUse.attempts >= 1)
        assert.equal(summary.session.state, 'ready')
        assert.equal(summary.session.healthy, true)
        assert.equal(summary.secondUse.registryEntriesBefore, summary.secondUse.registryEntriesAfter)
        assert.ok(summary.processes.allExitedAfterDispose)
        if (!KEEP) await rm(sandbox, { recursive: true, force: true })
      } catch (error) {
        if (LOG_DIR !== '' && result !== undefined) {
          // 失败时摘要已经写入（可能早于断言失败）；不重复写。
        }
        if (!KEEP) await rm(sandbox, { recursive: true, force: true })
        throw error
      }
    },
  )
}

test(
  'DSH_REAL_AUTO_INSTALL_LANGS 只包含已知语言',
  { skip: ENABLED ? false : 'only checked together with real auto-install acceptance' },
  () => {
    for (const name of REQUESTED_LANGS) {
      assert.ok(LANGUAGE_NAMES.includes(name), `unknown language in DSH_REAL_AUTO_INSTALL_LANGS: "${name}"`)
    }
  },
)
