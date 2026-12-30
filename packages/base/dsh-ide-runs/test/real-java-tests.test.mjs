/**
 * **Tests 工具窗的真实 Java JUnit 闭环（env-gated）**。
 *
 * 真实链路：`registerTestTools`（真实 `defineTool`）→ `ide_tests_list` /
 * `ide_test_run` / `ide_test_result` / `ide_test_cancel` → 真实 `RunsService`
 * 原型方法（`testDiscover / testRun / testCancel`）→ 真实 `TestRunCoordinator`
 * → 真实 `RoleGateway` → 真实 `LanguagePlatform` + `registerJavaV2` → `java#test`
 * → 真实 Maven + 真实 JDK 21 + JUnit 5（Surefire）。
 *
 * 覆盖：
 * - discover：真实源码静态成树（不启动 Maven）；
 * - 全量运行：真实 `mvn -o -B test`，逐项状态 / 失败 message / 有界失败摘要；
 * - 单项运行：`-Dtest=<fqcn>#<method>`；
 * - 未知 item id：可读失败且不启动新进程；
 * - 取消：慢测试运行中 `ide_test_cancel` → 真实子进程组被杀 → cancelled，
 *   取消后同一 provider 仍可运行。
 *
 * 临时工程与 `packages/languages/dsh-ide-lang-java/test/fixtures/maven-junit5`
 * 使用同一套依赖版本（JUnit 5.12.2 / Surefire 3.5.3），默认离线（`-o`），
 * 需要本机 `~/.m2` 已有缓存；`DSH_REAL_JAVA_OFFLINE=0` 可允许 Maven 联网解析。
 *
 * ## 环境变量
 * - `DSH_REAL_JAVA_TESTS=1` 必需（否则 skip，不假报通过）；
 * - `DSH_REAL_JAVA_HOME` 可选：JDK home；未设置时依次尝试
 *   `$HOME/.dsh/dshIDE/runtimes/jdk/21.0.13.1+2/Contents/Home`、
 *   `$HOME/.dsh/toolchains/jdk-21/Contents/Home`、`$HOME/.dsh/toolchains/jdk-21`、`JAVA_HOME`；
 * - `DSH_REAL_MAVEN_PATH` 可选：Maven 可执行文件；未设置时依次尝试
 *   `$HOME/.dsh/toolchains/apache-maven-3.9.9/bin/mvn`、`$HOME/apache-maven-3.9.16/bin/mvn`；
 * - `DSH_REAL_JAVA_OFFLINE=0`（可选）：关闭离线（默认 `offline: true`）。
 *
 * 跑法（仓库根目录，先编译 runs host：`cd packages/base/dsh-ide-runs && npx tsc -p tsconfig.json`）：
 * ```bash
 * DSH_REAL_JAVA_TESTS=1 \
 * DSH_REAL_JAVA_HOME="$HOME/.dsh/dshIDE/runtimes/jdk/21.0.13.1+2/Contents/Home" \
 * DSH_REAL_MAVEN_PATH="$HOME/.dsh/toolchains/apache-maven-3.9.9/bin/mvn" \
 * node --test packages/base/dsh-ide-runs/test/real-java-tests.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const ENABLED = process.env.DSH_REAL_JAVA_TESTS === '1'
const OFFLINE = process.env.DSH_REAL_JAVA_OFFLINE !== '0'
const PROVIDER_ID = 'java#test'
const CALC_SOURCE = 'src/test/java/com/example/CalcTest.java'

const POM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>demo</groupId>
  <artifactId>runs-real-java-tests</artifactId>
  <version>1.0.0</version>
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
        <artifactId>maven-surefire-plugin</artifactId>
        <version>3.5.3</version>
      </plugin>
    </plugins>
  </build>
</project>
`

const CALC_TEST_JAVA = `package com.example;

import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class CalcTest {
    @Test
    void passes() {
        assertEquals(4, 2 + 2);
    }

    @Test
    void fails() {
        assertEquals(5, 2 + 2);
    }

    @Test
    @Disabled("not now")
    void skipped() {
        assertTrue(false);
    }
}
`

const SLOW_TEST_JAVA = `package com.example;

import org.junit.jupiter.api.Test;

class SlowTest {
    @Test
    void sleeps() throws Exception {
        Thread.sleep(30000);
    }
}
`

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** 找一个同时带 java / javac 的 JDK home（环境变量 → 本机受管布局 → JAVA_HOME）。 */
async function findJdk() {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ''
  const candidates = []
  const explicit = process.env.DSH_REAL_JAVA_HOME
  if (typeof explicit === 'string' && explicit.trim() !== '') candidates.push(explicit)
  if (home !== '') {
    candidates.push(join(home, '.dsh', 'dshIDE', 'runtimes', 'jdk', '21.0.13.1+2', 'Contents', 'Home'))
    candidates.push(join(home, '.dsh', 'toolchains', 'jdk-21', 'Contents', 'Home'))
    candidates.push(join(home, '.dsh', 'toolchains', 'jdk-21'))
  }
  const envHome = process.env.JAVA_HOME
  if (typeof envHome === 'string' && envHome.trim() !== '') candidates.push(envHome)
  const exe = process.platform === 'win32' ? '.exe' : ''
  for (const candidate of candidates) {
    const java = join(candidate, 'bin', `java${exe}`)
    const javac = join(candidate, 'bin', `javac${exe}`)
    if ((await exists(java)) && (await exists(javac))) return { home: candidate, java, javac }
  }
  return undefined
}

/** 找一个 Maven 可执行文件（环境变量 → 受管 / 本机布局）。 */
async function findMaven() {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ''
  const candidates = []
  const explicit = process.env.DSH_REAL_MAVEN_PATH
  if (typeof explicit === 'string' && explicit.trim() !== '') candidates.push(explicit)
  if (home !== '') {
    candidates.push(join(home, '.dsh', 'toolchains', 'apache-maven-3.9.9', 'bin', 'mvn'))
    candidates.push(join(home, 'apache-maven-3.9.16', 'bin', 'mvn'))
  }
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate
  }
  return undefined
}

/** 最小真实工具注册表捕获（与 `agent-test-tools.test.mjs` 同形）。 */
function captureTools() {
  const tools = new Map()
  const cleanups = []
  const ctx = {
    get() {
      return undefined
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return () => {}
    },
  }
  return {
    ctx,
    tool(name) {
      const tool = tools.get(name)
      assert.ok(tool, `missing tool ${name}`)
      return tool
    },
    cleanup() {
      for (const dispose of cleanups.splice(0)) dispose()
    },
  }
}

/** 最小 ToolRunContext：agentScope 只读 agent.session.header。 */
function fakeExec(sessionId, cwd) {
  return {
    callId: 'call-real-java',
    name: 'test',
    arguments: {},
    agent: { session: { header: { id: sessionId, cwd } } },
    signal: new AbortController().signal,
    deferContext() {},
    concludeTurn() {},
  }
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

test(
  '★ 真实 Java JUnit 经 ide_tests_* / RunsService：真实 Maven+JDK21 发现 → 全量（失败摘要）→ 单项 → 未知 id → 取消慢测试',
  {
    skip: ENABLED ? false : 'set DSH_REAL_JAVA_TESTS=1 to run the real Java JUnit tool-chain acceptance',
    timeout: 240_000,
  },
  async (t) => {
    const jdk = await findJdk()
    if (jdk === undefined) {
      t.skip('no JDK with bin/java + bin/javac found (set DSH_REAL_JAVA_HOME to a JDK 17+ home)')
      return
    }
    const maven = await findMaven()
    if (maven === undefined) {
      t.skip('no Maven executable found (set DSH_REAL_MAVEN_PATH)')
      return
    }
    t.diagnostic(`jdk=${jdk.home} maven=${maven} offline=${String(OFFLINE)}`)

    const { LanguagePlatform } = await import('../../dsh-ide-languages/lib/host/kernel.js')
    const { RoleGateway } = await import('../../dsh-ide-languages/lib/host/role-gateway.js')
    const { createWorkspaceReadPort } = await import('../../dsh-ide-languages/lib/host/ports.js')
    const javaV2 = await import('../../../languages/dsh-ide-lang-java/lib/v2/index.js')
    const { RunsService } = await import('../lib/service.js')
    const { TestRunCoordinator } = await import('../lib/tests/runner.js')
    const { createExecutionPort } = await import('../lib/execution/port.js')
    const { registerTestTools } = await import('../lib/tools/tests.js')

    const root = await mkdtemp(join(tmpdir(), 'dsh-runs-real-java-'))
    await writeFile(join(root, 'pom.xml'), POM_XML)
    const testDir = join(root, 'src/test/java/com/example')
    await mkdir(testDir, { recursive: true })
    await writeFile(join(testDir, 'CalcTest.java'), CALC_TEST_JAVA)

    const realExecution = createExecutionPort()
    const requests = []
    const execution = {
      exec(request) {
        requests.push(request)
        return realExecution.exec(request)
      },
      start(request) {
        requests.push(request)
        return realExecution.start(request)
      },
    }
    const platform = new LanguagePlatform({
      ports: { workspace: createWorkspaceReadPort({ root }), execution },
    })
    const disposeJava = javaV2.registerJavaV2(platform)
    platform.setSettings(PROVIDER_ID, 'global', {
      mavenCommand: maven,
      jdkPath: jdk.home,
      offline: OFFLINE,
      timeoutMs: 120_000,
    })
    const gateway = new RoleGateway(platform, { defaultRoot: root })

    const logs = []
    const log = {
      debug(message) {
        logs.push(message)
      },
      info(message) {
        logs.push(message)
      },
      warn(message) {
        logs.push(message)
      },
    }
    // 以 service.ts 的远端方法期待的最小 `this` 调用（真网关 + 真平台）。
    const base = {
      ctx: {
        get(name) {
          if (name === 'devtoolsRoleGateway') return gateway
          if (name === 'devtoolsLanguagePlatform') return platform
          return undefined
        },
      },
      testRuns: new TestRunCoordinator(),
      log,
    }
    const service = {
      testDiscover: (scope, request) => RunsService.prototype.testDiscover.call(base, scope, request),
      testRun: (scope, request) => RunsService.prototype.testRun.call(base, scope, request),
      testCancel: (scope, requestId) => RunsService.prototype.testCancel.call(base, scope, requestId),
    }
    const captured = captureTools()
    const handle = registerTestTools(captured.ctx, service)
    t.after(async () => {
      handle.dispose()
      captured.cleanup()
      disposeJava()
      platform.dispose()
      await rm(root, { recursive: true, force: true })
    })

    const exec = fakeExec('real-java-session', root)
    const listTool = captured.tool('ide_tests_list')
    const runTool = captured.tool('ide_test_run')
    const resultTool = captured.tool('ide_test_result')
    const cancelTool = captured.tool('ide_test_cancel')

    const untilSettled = async (runId) =>
      await waitFor(
        async () => {
          const value = await resultTool.execute({ runId }, exec)
          assert.equal(value.ok, true, JSON.stringify(value))
          return value.status === 'running' ? undefined : value
        },
        120_000,
        `test run ${runId}`,
      )

    // ── 1) discover：真实源码静态成树，不触发任何进程 ──
    const listed = await listTool.execute({ languageId: 'java' }, exec)
    assert.equal(listed.ok, true, JSON.stringify(listed))
    assert.deepEqual(listed.issues, [])
    assert.equal(requests.length, 0, 'discover must not execute Maven')
    const provider = listed.providers.find((entry) => entry.providerId === PROVIDER_ID)
    assert.ok(provider, `missing ${PROVIDER_ID}: ${JSON.stringify(listed.providers)}`)
    assert.equal(typeof provider.label, 'string')
    assert.ok(provider.label.length > 0)
    const suite = provider.items.find((entry) => entry.uri === CALC_SOURCE)
    assert.ok(suite, `missing CalcTest suite: ${JSON.stringify(provider.items)}`)
    assert.equal(suite.providerId, PROVIDER_ID)
    assert.equal(suite.kind, 'suite')
    assert.equal(suite.label, 'CalcTest')
    const methodIds = new Map(suite.children.map((child) => [child.label, child.id]))
    assert.deepEqual([...methodIds.keys()], ['passes', 'fails', 'skipped'])
    assert.ok(suite.children.every((child) => child.providerId === PROVIDER_ID))
    const passesId = methodIds.get('passes')
    const failsId = methodIds.get('fails')
    assert.ok(passesId !== undefined && failsId !== undefined)
    t.diagnostic(`discovered: suite=${suite.id} methods=${[...methodIds.values()].join(', ')}`)

    // ── 2) 全量运行：真实 mvn -o -B test，单测失败只进失败摘要，不进工具级 failure ──
    const allStart = await runTool.execute({ providerId: PROVIDER_ID, items: [] }, exec)
    assert.equal(allStart.ok, true, JSON.stringify(allStart))
    assert.equal(allStart.providerId, PROVIDER_ID)
    assert.equal(allStart.status, 'running')
    assert.match(allStart.runId, /^test-/u)
    const all = await untilSettled(allStart.runId)
    assert.equal(all.status, 'failed')
    assert.deepEqual(all.counts, { passed: 1, failed: 1, skipped: 1, cancelled: 0, total: 3 })
    assert.equal(all.failure, undefined)
    assert.equal(all.failures.length, 1)
    assert.equal(all.failures[0].id, failsId)
    assert.match(all.failures[0].message, /expected: <5> but was: <4>/u)
    assert.equal(typeof all.outputTail, 'string')
    assert.match(all.outputTail, /Tests run: 3/u)
    const allReq = requests.at(-1)
    assert.equal(allReq.command, maven)
    assert.deepEqual(allReq.args, ['-o', '-B', 'test'])
    assert.equal(allReq.cwd, root)
    assert.equal(allReq.env.JAVA_HOME, jdk.home)
    assert.equal(allReq.timeoutMs, 120_000)
    t.diagnostic(
      `all: ${all.counts.passed} passed / ${all.counts.failed} failed / ${all.counts.skipped} skipped; failure=${all.failures[0].id}`,
    )

    // ── 3) 单项运行：只返回选中方法，状态映射 done ──
    const singleStart = await runTool.execute({ providerId: PROVIDER_ID, items: [passesId] }, exec)
    assert.equal(singleStart.ok, true, JSON.stringify(singleStart))
    const single = await untilSettled(singleStart.runId)
    assert.equal(single.status, 'done')
    assert.deepEqual(single.counts, { passed: 1, failed: 0, skipped: 0, cancelled: 0, total: 1 })
    assert.deepEqual(single.failures, [])
    assert.equal(single.failure, undefined)
    assert.deepEqual(requests.at(-1).args, [
      '-o',
      '-B',
      '-Dtest=com.example.CalcTest#passes',
      '-DfailIfNoTests=false',
      '-Dsurefire.failIfNoSpecifiedTests=false',
      'test',
    ])
    t.diagnostic(`single: ${passesId} -> passed`)

    // ── 4) 未知 item id：可读失败且不触发新进程 ──
    const beforeUnknown = requests.length
    const unknownStart = await runTool.execute({ providerId: PROVIDER_ID, items: ['not-a-test#nope'] }, exec)
    assert.equal(unknownStart.ok, true, JSON.stringify(unknownStart))
    const unknown = await untilSettled(unknownStart.runId)
    assert.equal(unknown.status, 'failed')
    assert.equal(unknown.failure?.code, 'invalid-request')
    assert.match(unknown.failure?.message ?? '', /not-a-test#nope/u)
    assert.equal(requests.length, beforeUnknown, 'unknown item id must not start Maven')

    // ── 5) 取消：慢测试运行中真实杀进程组 → cancelled；取消后 provider 仍可用 ──
    await writeFile(join(testDir, 'SlowTest.java'), SLOW_TEST_JAVA)
    const listedSlow = await listTool.execute({ languageId: 'java' }, exec)
    assert.equal(listedSlow.ok, true, JSON.stringify(listedSlow))
    const slowProvider = listedSlow.providers.find((entry) => entry.providerId === PROVIDER_ID)
    assert.ok(slowProvider)
    const slowSuite = slowProvider.items.find(
      (entry) => entry.uri === 'src/test/java/com/example/SlowTest.java',
    )
    assert.ok(slowSuite, `missing SlowTest suite: ${JSON.stringify(slowProvider.items)}`)
    const slowId = slowSuite.children.find((child) => child.label === 'sleeps')?.id
    assert.ok(typeof slowId === 'string' && slowId.length > 0)

    const beforeSlow = requests.length
    const slowStart = await runTool.execute({ providerId: PROVIDER_ID, items: [slowId] }, exec)
    assert.equal(slowStart.ok, true, JSON.stringify(slowStart))
    await waitFor(
      () =>
        requests
          .slice(beforeSlow)
          .some(
            (request) =>
              Array.isArray(request.args) &&
              request.args.some(
                (arg) => typeof arg === 'string' && arg.includes('com.example.SlowTest#sleeps'),
              ),
          ),
      30_000,
      'Maven Surefire selection for SlowTest',
    )
    const cancelled = await cancelTool.execute({ runId: slowStart.runId }, exec)
    assert.deepEqual(cancelled, { ok: true, cancelled: true })
    const slowResult = await untilSettled(slowStart.runId)
    assert.equal(slowResult.status, 'cancelled')
    assert.equal(slowResult.counts.total, 0)
    assert.deepEqual(await cancelTool.execute({ runId: slowStart.runId }, exec), {
      ok: true,
      cancelled: false,
    })
    t.diagnostic(`cancel: status=${slowResult.status} failure=${slowResult.failure?.code ?? '-'}`)

    const afterStart = await runTool.execute({ providerId: PROVIDER_ID, items: [passesId] }, exec)
    assert.equal(afterStart.ok, true, JSON.stringify(afterStart))
    const after = await untilSettled(afterStart.runId)
    assert.equal(after.status, 'done')
    assert.deepEqual(after.counts, { passed: 1, failed: 0, skipped: 0, cancelled: 0, total: 1 })

    assert.ok(logs.some((line) => line.includes('tests: discover')))
    assert.ok(logs.some((line) => line.includes(`tests: run provider=${PROVIDER_ID}`)))
  },
)
