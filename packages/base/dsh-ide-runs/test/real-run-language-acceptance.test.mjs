/**
 * **真实服务 / 真实进程验收（env-gated）**：AI 语言托管运行与 Maven 工具链。
 *
 * 真实链路：真实 Cordis + `ToolsService` + `nativeRegistry` + `TypertRegistry` +
 * `LocalFileSystem` + `LocalSubprocessRuntime` + 真实 `dsh-ide-languages` 宿主插件 +
 * 真实 `dsh-ide-runs` 插件（`RunsService` / 锚点 / 运行领域 / `ExecutionPlugin`）+
 * 真实语言插件（python / typescript / vue / java / build-maven）+ 真实 `defineTool`
 * 注册的 `run_*` / `ide_toolchain_*` 工具。
 *
 * 覆盖：
 * - Python：`run_config_add(.py)` → `run_config_list` → `run_start { configId }` →
 *   `run_list` running → `run_logs` READY → `run_ports` + 真实 HTTP 200 → `run_stop` →
 *   pid 消失 / 端口关闭；
 * - TypeScript：`.ts` 锚点 → 启动时真实 `tsc` 编译到临时目录 → `node` → 日志/端口/停止；
 * - Vue：`package.json` dev 脚本的 `npm-script` 路径 + 真实 Vue 插件 `vue-dev` 锚点路径
 *   （`launchCreateFromAnchor(want:'vue')`）各走一遍创建/启动/日志/停止；
 * - Maven 工具链：隔离 `DSH_IDE_HOME` + PATH 无 `mvn` → 项目未配置时
 *   `ide_toolchain_status` 报告 maven/jdk 缺失、`run_start` 启动前拦截（missing + next）；
 *   `ide_toolchain_configure` 写项目 `.dshremote/project.json` 且保留 env/run/其它 toolchain；
 *   无效路径被拒且配置字节不变；配置后真实 `mvn -o -B test -Dtest=SlowTest` 进程运行并停止；
 *   Java `.java` 锚点配置经 `run_start { configId }` 启动真实 Java 进程；
 * - 真实 `~/.dsh/dshIDE/settings.json` 内容哈希不变（脚本只读真实文件；全局设置在隔离
 *   `DSH_IDE_HOME` 里为空）。
 *
 * 默认 skip，不假报通过。需要先构建仓库包的 `lib/`（见各包 `npx tsc -p tsconfig.json`）。
 * 运行（仓库根目录）：
 * ```bash
 * DSH_REAL_RUN_ACCEPTANCE=1 node --test packages/base/dsh-ide-runs/test/real-run-language-acceptance.test.mjs
 * ```
 * 可选环境变量：
 * - `DSH_REAL_PYTHON`（默认 `/usr/bin/python3`）
 * - `DSH_REAL_MAVEN_PATH`（默认 `$HOME/.dsh/toolchains/apache-maven-3.9.9`）
 * - `DSH_REAL_JAVA_HOME`（默认 `$HOME/.dsh/dshIDE/runtimes/jdk/21.0.13.1+2/Contents/Home`）
 * - `DSH_REAL_RUN_ACCEPTANCE_OFFLINE=0` 允许 Maven 联网（默认离线 `-o`，需要本机 `~/.m2`
 *   已缓存 maven-compiler-plugin 3.14.0 / surefire 3.5.3 / junit-jupiter 5.12.2）。
 */
import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ENABLED = process.env.DSH_REAL_RUN_ACCEPTANCE === '1'
const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../../../..')
const HOME = homedir()
const OFFLINE_ARGS = process.env.DSH_REAL_RUN_ACCEPTANCE_OFFLINE === '0' ? [] : ['-o']
const PYTHON = process.env.DSH_REAL_PYTHON ?? '/usr/bin/python3'
const MAVEN_PATH = process.env.DSH_REAL_MAVEN_PATH ?? join(HOME, '.dsh', 'toolchains', 'apache-maven-3.9.9')
const MAVEN_BIN = MAVEN_PATH.endsWith('/mvn') ? MAVEN_PATH : join(MAVEN_PATH, 'bin', 'mvn')
const JDK_HOME =
  process.env.DSH_REAL_JAVA_HOME ??
  (existsSync(join(HOME, '.dsh', 'dshIDE', 'runtimes', 'jdk', '21.0.13.1+2', 'Contents', 'Home'))
    ? join(HOME, '.dsh', 'dshIDE', 'runtimes', 'jdk', '21.0.13.1+2', 'Contents', 'Home')
    : join(HOME, '.dsh', 'toolchains', 'jdk-21', 'Contents', 'Home'))
const JAVA_BIN = join(JDK_HOME, 'bin', 'java')
const REAL_SETTINGS = join(HOME, '.dsh', 'dshIDE', 'settings.json')

const REQUIRED_BUILDS = [
  'packages/base/dsh-ide-languages/lib/index.js',
  'packages/base/dsh-ide-runs/lib/index.js',
  'packages/languages/dsh-ide-lang-python/lib/index.js',
  'packages/languages/dsh-ide-lang-typescript/lib/index.js',
  'packages/languages/dsh-ide-lang-vue/lib/index.js',
  'packages/languages/dsh-ide-lang-java/lib/index.js',
  'packages/builds/dsh-ide-build-maven/lib/index.js',
]
const missingBuilds = REQUIRED_BUILDS.filter((relative) => !existsSync(join(REPO, relative)))
const skip = !ENABLED
  ? 'set DSH_REAL_RUN_ACCEPTANCE=1 to run the real language run / Maven toolchain acceptance'
  : missingBuilds.length > 0
    ? `repository packages are not built (missing ${missingBuilds.join(', ')}); build them first`
    : false

const PY_APP = `import http.server
import socketserver


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"READY\\n"
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        return


class Server(socketserver.TCPServer):
    allow_reuse_address = True


with Server(("127.0.0.1", 0), Handler) as httpd:
    port = httpd.server_address[1]
    print(f"READY listening on http://127.0.0.1:{port}", flush=True)
    httpd.serve_forever()
`

const TS_APP = `import { createServer } from 'node:http'

const server = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end('READY\\n')
})

server.listen(0, '127.0.0.1', () => {
  const address = server.address()
  if (address !== null && typeof address === 'object') {
    console.log(\`READY listening on http://127.0.0.1:\${address.port}\`)
  }
})
`

const TS_CONFIG = JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      skipLibCheck: true,
      outDir: 'dist',
      rootDir: '.',
    },
    include: ['app.ts'],
  },
  null,
  2,
)

const VUE_SERVER = `import { createServer } from 'node:http'

const server = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end('READY\\n')
})
server.listen(0, '127.0.0.1', () => {
  const address = server.address()
  if (address !== null && typeof address === 'object') {
    console.log(\`READY listening on http://127.0.0.1:\${address.port}\`)
  }
})
`

const VUE_PACKAGE = JSON.stringify(
  {
    name: 'acceptance-vue-dev-server',
    private: true,
    version: '0.0.0',
    type: 'module',
    scripts: { dev: 'node server.mjs', start: 'node server.mjs' },
    dependencies: { vue: '^3.5.0' },
  },
  null,
  2,
)

const MAVEN_POM = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>demo</groupId>
  <artifactId>dsh-run-acceptance</artifactId>
  <version>1.0.0</version>
  <packaging>jar</packaging>
  <properties>
    <maven.compiler.source>17</maven.compiler.source>
    <maven.compiler.target>17</maven.compiler.target>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
  <dependencies>
    <dependency>
      <groupId>org.junit.jupiter</groupId>
      <artifactId>junit-jupiter</artifactId>
      <version>5.12.2</version>
      <scope>test</scope>
    </dependency>
  </dependencies>
  <build>
    <plugins>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-compiler-plugin</artifactId>
        <version>3.14.0</version>
      </plugin>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-surefire-plugin</artifactId>
        <version>3.5.3</version>
      </plugin>
    </plugins>
  </build>
</project>
`

const JAVA_APP = `package com.example;

import com.sun.net.httpserver.HttpServer;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;

public class App {
    public static void main(String[] args) throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            byte[] body = "READY\\n".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, body.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(body);
            }
        });
        server.start();
        int port = server.getAddress().getPort();
        String keep = System.getenv("ACCEPTANCE_KEEP");
        System.out.println("READY listening on http://127.0.0.1:" + port
                + (keep == null ? "" : " env=" + keep));
        System.out.flush();
    }
}
`

const JAVA_SLOW_TEST = `package com.example;

import org.junit.jupiter.api.Test;

class SlowTest {
    @Test
    void staysAlive() throws Exception {
        System.out.println("READY maven slow test started");
        System.out.flush();
        Thread.sleep(60_000);
    }
}
`

// ───────────────────────────── 真实宿主辅助（测试内自包含） ─────────────────────────────

async function makeHost(work, logLevel = 'info') {
  const { Context } = await import('@deepseek-ai/cordis')
  const { ToolsService } = await import('@deepseek-ai/dsh-tools')
  const nativeRegistry = await import('@deepseek-ai/dsh-tool-registry-native')
  const TypertRegistry = (await import('@deepseek-ai/dsh-typert-registry')).default
  const LocalFileSystem = (await import('@deepseek-ai/dsh-fs-local')).default
  const LocalSubprocessRuntime = (await import('@deepseek-ai/dsh-subprocess-local')).default
  const ctx = new Context()
  ctx.provide('systemPrompt', {
    tools() {
      return () => {}
    },
    section() {
      return () => {}
    },
    getSectionOrder() {
      return 0
    },
  })
  await ctx.plugin(ToolsService)
  await ctx.plugin(nativeRegistry)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(LocalFileSystem, { cwd: work })
  await ctx.plugin(LocalSubprocessRuntime)
  const settle = async (ms = 30) => {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
  }
  await settle(80)
  const fibers = []
  const mount = async (name, relative, config) => {
    const mod = await import(new URL(relative, import.meta.url).href)
    const fiber = await ctx.plugin(mod, config)
    fibers.push({ name, fiber })
    await settle(30)
    return mod
  }
  await mount('languages', '../../dsh-ide-languages/lib/index.js')
  await settle(80)
  const runsConfig = await import(new URL('../lib/config.js', import.meta.url).href)
  await mount('runs', '../lib/index.js', runsConfig.Config({ logLevel, tools: true }))
  await mount('python', '../../../languages/dsh-ide-lang-python/lib/index.js')
  await mount('typescript', '../../../languages/dsh-ide-lang-typescript/lib/index.js')
  await mount('vue', '../../../languages/dsh-ide-lang-vue/lib/index.js')
  await mount('java', '../../../languages/dsh-ide-lang-java/lib/index.js')
  await mount('maven', '../../../builds/dsh-ide-build-maven/lib/index.js')
  await settle(150)

  let seq = 0
  /**
   * 经真实 `ctx.tools.execute` 分发工具（schema 校验 + 真实工具流水线）。
   * @returns 工具结果值。
   */
  const call = async (agent, name, args = {}) => {
    seq += 1
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: `call-${seq}`, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      agent,
    })
    const result = batch.results[0]?.result
    if (result === undefined) throw new Error(`tool ${name}: no result`)
    if (result.isError === true) {
      throw new Error(`tool ${name} failed: ${result.content?.map((b) => b.text ?? '').join('\n') ?? JSON.stringify(result)}`)
    }
    return result.value
  }
  const agentFor = (root, id = 'acceptance-session') => ({
    id: 'acceptance-agent',
    session: { header: { id, cwd: root } },
  })
  const dispose = async () => {
    for (const { fiber } of fibers.reverse()) await fiber.dispose().catch(() => {})
    await ctx.dispose?.().catch(() => {})
  }
  return { ctx, call, agentFor, dispose, toolNames: () => ctx.tools.getAll().map((tool) => tool.name).sort() }
}

async function waitFor(label, fn, timeoutMs = 20_000, intervalMs = 200) {
  const started = Date.now()
  let last
  let lastError
  while (Date.now() - started < timeoutMs) {
    try {
      last = await fn()
      lastError = undefined
      if (last !== undefined && last !== false && last !== null) return last
    } catch (error) {
      lastError = error
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, intervalMs))
  }
  throw new Error(
    `timed out waiting for ${label}` +
      (lastError === undefined ? '' : `; last error: ${lastError.message}`),
  )
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForPidGone(pid, timeoutMs = 10_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (!pidAlive(pid)) return true
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100))
  }
  return !pidAlive(pid)
}

async function portClosed(port, timeoutMs = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const open = await new Promise((resolvePromise) => {
      const socket = connect({ host: '127.0.0.1', port })
      const done = (value) => {
        socket.removeAllListeners()
        socket.destroy()
        resolvePromise(value)
      }
      socket.setTimeout(300, () => done(false))
      socket.once('connect', () => done(true))
      socket.once('error', () => done(false))
    })
    if (!open) return true
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100))
  }
  return false
}

async function readMaybe(path) {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return undefined
  }
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

/** 启动配置/手动 run → running → 日志 → 端口 HTTP → stop → pid/端口清理断言。 */
async function lifecycle(t, host, agent, root, { startArgs, expectLog, expectPort = true, expectEnv, maxWaitMs = 30_000 }) {
  const started = await host.call(agent, 'run_start', startArgs)
  assert.equal(started.ok, true, JSON.stringify(started))
  const runId = started.run.runId
  const running = await waitFor(`run ${runId} running`, async () => {
    const listed = await host.call(agent, 'run_list', {})
    const run = listed.runs.find((r) => r.runId === runId)
    if (run?.status === 'failed' || run?.status === 'stopped') {
      const logs = await host.call(agent, 'run_logs', { runId }).catch(() => ({ text: '' }))
      throw new Error(`run ended before running: ${JSON.stringify(run)} logs=${logs.text.slice(-1000)}`)
    }
    return run?.status === 'running' ? run : undefined
  }, maxWaitMs, 250)
  assert.ok(Number.isInteger(running.pid) && running.pid > 0, 'running run must expose pid')
  let logsText = ''
  const logStart = Date.now()
  while (Date.now() - logStart < 15_000) {
    const logs = await host.call(agent, 'run_logs', { runId, maxChars: 8000 })
    logsText = logs.text ?? ''
    if (logsText.includes(expectLog) && (expectEnv === undefined || logsText.includes(expectEnv))) break
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 150))
  }
  assert.ok(logsText.includes(expectLog), `logs missing ${JSON.stringify(expectLog)}: ${JSON.stringify(logsText.slice(-1200))}`)
  if (expectEnv !== undefined) assert.ok(logsText.includes(expectEnv), `logs missing ${expectEnv}`)
  let port
  if (expectPort) {
    const ports = await host.call(agent, 'run_ports', { runId })
    assert.ok(ports.ports.length >= 1, JSON.stringify(ports))
    port = ports.ports[0].port
    const response = await fetch(ports.ports[0].url + '/')
    assert.equal(response.status, 200)
    assert.match(await response.text(), /READY/u)
  }
  const stopped = await host.call(agent, 'run_stop', { runId })
  assert.equal(stopped.ok, true, JSON.stringify(stopped))
  assert.equal(stopped.run?.status, 'stopped')
  assert.equal(await waitForPidGone(running.pid, 10_000), true, `pid ${running.pid} still alive`)
  if (port !== undefined) assert.equal(await portClosed(port), true, `port ${port} still listening`)
  const listedAfter = await host.call(agent, 'run_list', {})
  assert.equal(listedAfter.runs.find((r) => r.runId === runId)?.status, 'stopped')
  assert.equal(
    listedAfter.runs.filter((r) => r.status === 'running' || r.status === 'starting' || r.status === 'queued').length,
    0,
  )
  t.diagnostic(`${startArgs.label ?? startArgs.configId}: pid=${running.pid}${port === undefined ? '' : ` port=${port}`} logs=${logsText.trim().split('\n').at(-1)}`)
}

test(
  '真实语言托管运行（Python/TypeScript/Vue/Java）与 Maven 工具链流程',
  { skip },
  async (t) => {
    // 环境隔离必须在动态 import runs / 语言包之前完成。
    const tmpBase = await mkdtemp(join(tmpdir(), 'dsh-real-run-acceptance-'))
    const isoIdeHome = join(tmpBase, 'iso-ide-home')
    await mkdir(isoIdeHome, { recursive: true })
    process.env.DSH_IDE_HOME = isoIdeHome
    process.env.DSH_HOME = join(tmpBase, 'iso-dsh-home')
    const pathEntries = (process.env.PATH ?? '').split(delimiter).filter((entry) => entry !== '')
    process.env.PATH = pathEntries.filter((dir) => !existsSync(join(dir, 'mvn'))).join(delimiter)
    t.after(async () => {
      await rm(tmpBase, { recursive: true, force: true })
    })
    if (spawnSync('which', ['mvn'], { encoding: 'utf8' }).status === 0) {
      t.skip('PATH still contains mvn; cannot verify the missing-Maven preflight')
      return
    }
    const realSettingsBefore = await readMaybe(REAL_SETTINGS)

    await t.test('Python：run_config_add(.py) → configId 启动 → 日志/端口 → 停止', async (t) => {
      const work = await mkdtemp(join(tmpBase, 'python-'))
      await writeFile(join(work, 'app.py'), PY_APP)
      const host = await makeHost(work)
      const agent = host.agentFor(work, 'acceptance-python')
      try {
        const added = await host.call(agent, 'run_config_add', { files: ['app.py'] })
        assert.equal(added.created.length, 1, JSON.stringify(added))
        assert.equal(added.created[0].kind, 'python')
        assert.deepEqual(added.created[0].argv, [])
        const listed = await host.call(agent, 'run_config_list', {})
        assert.equal(listed.configs[0]?.id, added.created[0].id)
        assert.equal(listed.configs[0]?.kind, 'python')
        await lifecycle(t, host, agent, work, {
          startArgs: { configId: added.created[0].id },
          expectLog: 'READY listening on http://127.0.0.1:',
        })
        // 旧手动字段仍可启动
        await lifecycle(t, host, agent, work, {
          startArgs: { label: 'legacy-python', kind: 'python', module: '', cwd: '', argv: ['python3', 'app.py'] },
          expectLog: 'READY listening on http://127.0.0.1:',
        })
      } finally {
        await host.dispose()
      }
    })

    await t.test('TypeScript：.ts 锚点 → 真实 tsc 编译 → node → 日志/端口 → 停止', async (t) => {
      const work = await mkdtemp(join(tmpBase, 'typescript-'))
      await writeFile(join(work, 'app.ts'), TS_APP)
      await writeFile(join(work, 'tsconfig.json'), TS_CONFIG)
      await mkdir(join(work, 'node_modules'), { recursive: true })
      await symlink(join(REPO, 'node_modules', 'typescript'), join(work, 'node_modules', 'typescript'))
      await symlink(join(REPO, 'node_modules', '@types'), join(work, 'node_modules', '@types'))
      const host = await makeHost(work)
      const agent = host.agentFor(work, 'acceptance-typescript')
      try {
        const added = await host.call(agent, 'run_config_add', { files: ['app.ts'] })
        assert.equal(added.created.length, 1, JSON.stringify(added))
        assert.equal(added.created[0].kind, 'typescript')
        assert.deepEqual(added.created[0].argv, [])
        assert.match(added.created[0].command, /^tsc → node app\.ts$/u)
        const rejected = await host.call(agent, 'run_config_add', { files: ['types.d.ts'] })
        assert.equal(rejected.created.length, 0)
        assert.match(rejected.rejected[0]?.reason ?? '', /declaration file/u)
        await lifecycle(t, host, agent, work, {
          startArgs: { configId: added.created[0].id },
          expectLog: 'READY listening on http://127.0.0.1:',
          maxWaitMs: 60_000,
        })
      } finally {
        await host.dispose()
      }
    })

    await t.test('Vue：npm-script 与真实 vue-dev 锚点两条路径（创建/启动/日志/停止）', async (t) => {
      for (const mode of ['npm-script', 'vue-dev']) {
        const work = await mkdtemp(join(tmpBase, `vue-${mode}-`))
        await writeFile(join(work, 'package.json'), VUE_PACKAGE)
        await writeFile(join(work, 'server.mjs'), VUE_SERVER)
        const host = await makeHost(work)
        const agent = host.agentFor(work, `acceptance-vue-${mode}`)
        try {
          let configId
          if (mode === 'npm-script') {
            const added = await host.call(agent, 'run_config_add', { files: ['package.json'], scripts: ['dev'] })
            assert.equal(added.created[0]?.kind, 'npm-script')
            assert.deepEqual(added.created[0]?.argv, ['npm', 'run', 'dev'])
            configId = added.created[0].id
            const defaulted = await host.call(agent, 'run_config_add', { files: ['package.json'] })
            assert.ok(defaulted.reused.some((c) => c.id === configId && c.entryPoint === 'dev'))
            assert.ok(defaulted.created.some((c) => c.entryPoint === 'start'))
          } else {
            const scope = {
              sessionId: 'acceptance-vue-anchor',
              roots: [{ host: { kind: 'local' }, rootDir: work }],
              workspaceRoot: work,
            }
            const created = await host.ctx.get('runs').launchCreateFromAnchor(scope, {
              file: 'package.json',
              want: 'vue',
              script: 'dev',
            })
            assert.ok(created.config, JSON.stringify(created))
            assert.equal(created.config.kind, 'vue-dev')
            assert.equal(created.config.port?.expected, 5173)
            configId = created.config.id
          }
          const listed = await host.call(agent, 'run_config_list', {})
          const row = listed.configs.find((c) => c.id === configId)
          assert.ok(row, JSON.stringify(listed))
          assert.deepEqual(row.argv, ['npm', 'run', 'dev'])
          assert.equal(row.kind, mode)
          await lifecycle(t, host, agent, work, {
            startArgs: { configId },
            expectLog: 'READY listening on http://127.0.0.1:',
          })
        } finally {
          await host.dispose()
        }
      }
    })

    await t.test('Maven 工具链 & Java：缺失预检 → configure 保留字段 → 真实 Maven/Java 进程', async (t) => {
      if (!existsSync(MAVEN_BIN) || !existsSync(JAVA_BIN)) {
        t.skip(`managed Maven/JDK not found (${MAVEN_BIN}, ${JAVA_BIN})`)
        return
      }
      const work = await mkdtemp(join(tmpBase, 'maven-'))
      await mkdir(join(work, 'src', 'main', 'java', 'com', 'example'), { recursive: true })
      await mkdir(join(work, 'src', 'test', 'java', 'com', 'example'), { recursive: true })
      await mkdir(join(work, '.dshremote'), { recursive: true })
      await writeFile(join(work, 'pom.xml'), MAVEN_POM)
      await writeFile(join(work, 'src', 'main', 'java', 'com', 'example', 'App.java'), JAVA_APP)
      await writeFile(join(work, 'src', 'test', 'java', 'com', 'example', 'SlowTest.java'), JAVA_SLOW_TEST)
      const projectConfigPath = join(work, '.dshremote', 'project.json')
      await writeFile(
        projectConfigPath,
        JSON.stringify(
          {
            version: 1,
            env: { ACCEPTANCE_KEEP: 'preserved-env-value' },
            run: { cwd: 'app', jvmArgs: ['-Xmx1g'] },
            toolchain: { gradle: '/opt/acceptance-placeholder-gradle' },
          },
          null,
          2,
        ),
        'utf8',
      )
      const host = await makeHost(work)
      const agent = host.agentFor(work, 'acceptance-maven')
      try {
        const status0 = await host.call(agent, 'ide_toolchain_status', {})
        assert.equal(status0.ok, true)
        assert.ok(status0.missing.includes('jdk'))
        assert.ok(status0.missing.includes('maven'))
        assert.deepEqual(status0.resolved, [])
        assert.ok(status0.next?.length >= 2)

        const java = await host.call(agent, 'run_config_add', {
          files: ['src/main/java/com/example/App.java'],
        })
        assert.equal(java.created[0]?.kind, 'java-application')
        assert.equal(java.created[0]?.entryPoint, 'com.example.App')
        assert.deepEqual(java.created[0]?.argv, [])
        const javaConfigId = java.created[0].id

        const missingJdk = await host.call(agent, 'run_start', { configId: javaConfigId })
        assert.equal(missingJdk.ok, false)
        assert.deepEqual(missingJdk.missing, ['jdk'])
        assert.ok(missingJdk.next?.length >= 2)

        const mavenArgs = ['mvn', ...OFFLINE_ARGS, '-B', 'test', '-Dtest=SlowTest']
        const blocked = await host.call(agent, 'run_start', {
          label: 'maven-slow-test',
          kind: 'maven',
          module: '',
          cwd: '',
          argv: mavenArgs,
        })
        assert.equal(blocked.ok, false)
        assert.deepEqual(blocked.missing, ['maven'])
        assert.match(blocked.reason, /process was not started/u)
        assert.ok(blocked.next?.length >= 2)
        assert.equal((await host.call(agent, 'run_list', {})).runs.length, 0)

        const cfgMaven = await host.call(agent, 'ide_toolchain_configure', { kind: 'maven', path: MAVEN_PATH })
        assert.equal(cfgMaven.ok, true, JSON.stringify(cfgMaven))
        assert.deepEqual(cfgMaven.preserved, { env: true, run: true, otherToolchains: ['gradle'] })
        assert.equal(cfgMaven.configPath, projectConfigPath)
        const cfgJdk = await host.call(agent, 'ide_toolchain_configure', { kind: 'jdk', path: JDK_HOME })
        assert.equal(cfgJdk.ok, true, JSON.stringify(cfgJdk))
        assert.deepEqual(cfgJdk.preserved, { env: true, run: true, otherToolchains: ['gradle', 'maven'] })
        const onDisk = JSON.parse(await readFile(projectConfigPath, 'utf8'))
        assert.deepEqual(onDisk, {
          version: 1,
          toolchain: { gradle: '/opt/acceptance-placeholder-gradle', maven: MAVEN_PATH, jdk: JDK_HOME },
          env: { ACCEPTANCE_KEEP: 'preserved-env-value' },
          run: { cwd: 'app', jvmArgs: ['-Xmx1g'] },
        })
        assert.equal(existsSync(join(isoIdeHome, 'settings.json')), false)

        const beforeInvalid = await readFile(projectConfigPath, 'utf8')
        const invalid = await host.call(agent, 'ide_toolchain_configure', {
          kind: 'maven',
          path: '/definitely/does/not/exist/apache-maven',
        })
        assert.equal(invalid.ok, false)
        assert.equal(invalid.failure?.code, 'not-found')
        assert.equal(await readFile(projectConfigPath, 'utf8'), beforeInvalid)

        const status1 = await host.call(agent, 'ide_toolchain_status', {})
        assert.ok(!status1.missing.includes('jdk'))
        assert.ok(!status1.missing.includes('maven'))
        assert.equal(status1.resolved.find((e) => e.kind === 'jdk')?.path, JDK_HOME)
        assert.equal(status1.resolved.find((e) => e.kind === 'maven')?.path, MAVEN_BIN)

        await lifecycle(t, host, agent, work, {
          startArgs: {
            label: 'maven-slow-test',
            kind: 'maven',
            module: '',
            cwd: '',
            argv: mavenArgs,
          },
          expectLog: 'READY maven slow test started',
          expectPort: false,
          maxWaitMs: 60_000,
        })

        await lifecycle(t, host, agent, work, {
          startArgs: { configId: javaConfigId },
          expectLog: 'READY listening on http://127.0.0.1:',
          expectEnv: 'env=preserved-env-value',
          maxWaitMs: 60_000,
        })
      } finally {
        await host.dispose()
      }
    })

    const realSettingsAfter = await readMaybe(REAL_SETTINGS)
    assert.equal(
      sha256(realSettingsAfter ?? ''),
      sha256(realSettingsBefore ?? ''),
      'real ~/.dsh/dshIDE/settings.json must not change',
    )
  },
)
