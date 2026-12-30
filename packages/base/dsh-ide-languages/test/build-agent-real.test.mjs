/**
 * 构建 Agent 服务（devtoolsBuildAgent）真实 Maven 冒烟（env-gated）。
 *
 * 真实链路：真实 `LanguagePlatform` + 真实 v2 Maven build provider（兄弟包
 * `dsh-ide-build-maven` 的 `registerMavenV2`）+ 真实 `RoleGateway` + 真实
 * `child_process` 适配器 + 真实 `mvn`（离线 `-o`）→ `createBuildAgentApi`。
 *
 * 覆盖：
 * - `modules()` 经真实 detect / projectModel 返回根 + app 模块 units；
 * - `modules({ path })` 经真实 unitForFile 标出 `maven:app`；
 * - `classpath()` 经真实离线 `dependency:build-classpath` 返回缓存里的依赖 jar；
 * - `compile()` 立即返回 buildId，后台真实 `mvn compile` 完成后 `compileStatus()`
 *   返回 done + 产出 class 文件；改坏源码后再次编译得到 failed + 真实编译错误；
 * - 真实环境读取器（模拟 runs.workspaceEnvironment）注入的 env 进入构建请求。
 *
 * 默认 skip，不假报 PASS。跑法（仓库根目录，先构建两个包的 lib/）：
 *
 * ```bash
 * DSH_REAL_MAVEN=1 node --test packages/base/dsh-ide-languages/test/build-agent-real.test.mjs
 * ```
 *
 * 工具链候选与 `packages/builds/dsh-ide-build-maven/test/real-v2-build.test.mjs` 一致：
 * `DSH_REAL_MAVEN_PATH` / `~/.dsh/toolchains/apache-maven-3.9.9/bin/mvn` /
 * `~/apache-maven-3.9.16/bin/mvn` / PATH；JDK 取 `DSH_REAL_JAVA_HOME` /
 * `~/.dsh/toolchains/jdk-21`。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'

const ENABLED = process.env.DSH_REAL_MAVEN === '1'
const HOME = process.env.HOME ?? process.env.USERPROFILE ?? ''

async function executableAt(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function findOnPath(name) {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue
    const candidate = join(dir, name)
    if (await executableAt(candidate)) return candidate
  }
  return undefined
}

async function mavenPathOf() {
  const explicit = process.env.DSH_REAL_MAVEN_PATH
  if (typeof explicit === 'string' && explicit !== '') {
    return (await executableAt(explicit)) ? explicit : undefined
  }
  for (const candidate of [
    `${HOME}/.dsh/toolchains/apache-maven-3.9.9/bin/mvn`,
    `${HOME}/apache-maven-3.9.16/bin/mvn`,
  ]) {
    if (await executableAt(candidate)) return candidate
  }
  return await findOnPath('mvn')
}

async function jdkHomeOf() {
  const candidates = []
  if (typeof process.env.DSH_REAL_JAVA_HOME === 'string' && process.env.DSH_REAL_JAVA_HOME !== '') {
    candidates.push(process.env.DSH_REAL_JAVA_HOME)
  }
  candidates.push(`${HOME}/.dsh/toolchains/jdk-21/Contents/Home`)
  candidates.push(`${HOME}/.dsh/toolchains/jdk-21`)
  try {
    const parsed = JSON.parse(await readFile(`${HOME}/.dsh/dshIDE/settings.json`, 'utf8'))
    const configured = parsed?.values?.['jdk.path']
    if (typeof configured === 'string' && configured !== '') candidates.push(configured)
  } catch {
    // 无全局设置
  }
  if (typeof process.env.JAVA_HOME === 'string' && process.env.JAVA_HOME !== '') {
    candidates.push(process.env.JAVA_HOME)
  }
  for (const candidate of candidates) {
    if (await executableAt(join(candidate, 'bin', 'java'))) return candidate
  }
  return undefined
}

/** Maven build 适配器期望的 `FsLike`（真实 Node fs）。 */
function createRealFs() {
  return {
    async resolve(target, options) {
      return join(options?.cwd ?? '/', target)
    },
    async stat(target) {
      try {
        const info = await fsp.stat(target)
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
      return await fsp.readFile(target, 'utf8')
    },
    async listDir(target) {
      const entries = await fsp.readdir(target, { withFileTypes: true })
      return entries.map((entry) => ({
        name: entry.name,
        type: entry.isFile() ? 'file' : entry.isDirectory() ? 'directory' : 'other',
        target: join(target, entry.name),
      }))
    },
  }
}

/** Maven build 适配器期望的 `BuildSubprocess`（真实 child_process）。 */
function createRealSubprocess() {
  const spawns = []
  const port = {
    spawn(spec) {
      const argv = [...spec.argv]
      let stdout = ''
      let stderr = ''
      const record = { argv, cwd: spec.cwd, exitCode: undefined, stdout: '', stderr: '' }
      spawns.push(record)
      const child = spawn(argv[0], argv.slice(1), {
        cwd: spec.cwd,
        env: spec.env ?? { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const maxOut = spec.stdio?.stdout?.maxBytes ?? 4 * 1024 * 1024
      const maxErr = spec.stdio?.stderr?.maxBytes ?? 4 * 1024 * 1024
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8').slice(0, Math.max(0, maxOut - stdout.length))
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8').slice(0, Math.max(0, maxErr - stderr.length))
      })
      let settled = false
      let resolveDone
      const done = new Promise((resolve) => {
        resolveDone = resolve
      })
      const finish = (exitCode, error) => {
        if (settled) return
        settled = true
        if (error !== undefined) stderr += `\n${String(error)}`
        record.exitCode = exitCode
        record.stdout = stdout
        record.stderr = stderr
        resolveDone({ exitCode })
      }
      child.on('error', (error) => finish(null, error))
      child.on('close', (code) => finish(code))
      return {
        done,
        collected: {
          stdout: { readFrom: (offset) => ({ text: stdout.slice(offset) }) },
          stderr: { readFrom: (offset) => ({ text: stderr.slice(offset) }) },
        },
        terminate() {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGTERM')
            const timer = setTimeout(() => {
              if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
            }, spec.graceMs ?? 5_000)
            timer.unref?.()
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
  return { port, spawns }
}

const ROOT_POM = `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>demo</groupId>
  <artifactId>smoke-parent</artifactId>
  <version>1.0.0</version>
  <packaging>pom</packaging>
  <modules>
    <module>app</module>
  </modules>
</project>
`

const APP_POM = `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>demo</groupId>
    <artifactId>smoke-parent</artifactId>
    <version>1.0.0</version>
  </parent>
  <artifactId>app</artifactId>
  <properties>
    <maven.compiler.source>17</maven.compiler.source>
    <maven.compiler.target>17</maven.compiler.target>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
  <dependencies>
    <dependency>
      <groupId>org.apache.commons</groupId>
      <artifactId>commons-lang3</artifactId>
      <version>3.14.0</version>
    </dependency>
  </dependencies>
  <build>
    <plugins>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-compiler-plugin</artifactId>
        <version>3.13.0</version>
      </plugin>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-resources-plugin</artifactId>
        <version>3.3.1</version>
      </plugin>
    </plugins>
  </build>
</project>
`

const GOOD_APP = `package demo;

public class App {
    public static int add(int a, int b) {
        return a + b;
    }

    public static void main(String[] args) {
        System.out.println(add(1, 2));
    }
}
`

const BROKEN_APP = `package demo;

public class App {
    public static void main(String[] args) {
        int broken = "not an int";
        System.out.println(broken);
    }
}
`

async function waitForFinalStatus(api, handle, timeoutMs = 180_000) {
  const startedAt = Date.now()
  let last
  while (Date.now() - startedAt < timeoutMs) {
    last = api.compileStatus(handle)
    if (!last.ok) return last
    if (last.status !== 'running') return last
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(`timed out waiting for compile: ${JSON.stringify(last)}`)
}

test(
  '★ 真实 Maven 冒烟：devtoolsBuildAgent modules(path) / classpath / 异步 compile 成功与失败',
  { skip: ENABLED ? false : 'set DSH_REAL_MAVEN=1 to run the real Maven build-agent acceptance', timeout: 240_000 },
  async (t) => {
    const mvn = await mavenPathOf()
    if (mvn === undefined) {
      t.skip('no real mvn executable found (set DSH_REAL_MAVEN_PATH)')
      return
    }
    const jdkHome = await jdkHomeOf()
    if (jdkHome === undefined) {
      t.skip('no real JDK found (set DSH_REAL_JAVA_HOME)')
      return
    }

    const { LanguagePlatform } = await import('../lib/host/kernel.js')
    const { RoleGateway } = await import('../lib/host/role-gateway.js')
    const { createBuildAgentApi } = await import('../lib/host/build-agent-api.js')
    const { registerMavenV2 } = await import('../../../builds/dsh-ide-build-maven/lib/v2/register.js')

    const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-build-agent-real-'))
    await mkdir(join(root, 'app', 'src', 'main', 'java', 'demo'), { recursive: true })
    await writeFile(join(root, 'pom.xml'), ROOT_POM)
    await writeFile(join(root, 'app', 'pom.xml'), APP_POM)
    const appFile = join(root, 'app', 'src', 'main', 'java', 'demo', 'App.java')
    await writeFile(appFile, GOOD_APP)

    // 只对本测试生成的命令生效的 wrapper：显式 JAVA_HOME，不修改用户配置。
    const wrapper = join(root, '.smoke-bin', 'mvn')
    await mkdir(join(root, '.smoke-bin'), { recursive: true })
    await writeFile(
      wrapper,
      ['#!/bin/sh', `export JAVA_HOME="${jdkHome}"`, 'export PATH="$JAVA_HOME/bin:$PATH"', `exec "${mvn}" "$@"`, ''].join('\n'),
    )
    await chmod(wrapper, 0o755)

    const realFs = createRealFs()
    const { port: subprocess, spawns } = createRealSubprocess()
    const platform = new LanguagePlatform()
    const disposeRegistration = registerMavenV2(platform, {
      fs: () => realFs,
      subprocess: () => subprocess,
      mavenCommand: () => wrapper,
    })
    const logs = []
    const gateway = new RoleGateway(platform, {
      defaultRoot: root,
      log: (providerId, level, message) => logs.push(`${providerId} ${level}: ${message}`),
    })
    const envReads = []
    const api = createBuildAgentApi({
      gateway: () => gateway,
      env: async (input) => {
        envReads.push(input)
        const env = {}
        for (const [key, value] of Object.entries(process.env)) {
          if (typeof value === 'string') env[key] = value
        }
        env.JAVA_HOME = jdkHome
        env.PATH = `${join(jdkHome, 'bin')}${delimiter}${process.env.PATH ?? ''}`
        return env
      },
    })
    t.after(async () => {
      api.dispose()
      disposeRegistration()
      platform.dispose()
      await rm(root, { recursive: true, force: true })
    })

    const scope = { root, sessionId: 'real-build-session' }

    // 1) modules：真实 detect + projectModel。
    const modules = await api.modules(scope)
    assert.equal(modules.ok, true, JSON.stringify(modules))
    assert.equal(modules.providerId, 'maven#build')
    assert.deepEqual(
      modules.units.map((unit) => ({ id: unit.id, dir: unit.dir, kind: unit.kind })),
      [
        { id: 'maven:', dir: '', kind: 'project' },
        { id: 'maven:app', dir: 'app', kind: 'module' },
      ],
    )
    assert.deepEqual(envReads[0], scope)
    t.diagnostic(`modules provider: ${modules.providerId}; units: ${modules.units.map((unit) => unit.id).join(',')}`)

    // 2) modules({ path })：真实 unitForFile 标出所属单元，所有 units 仍在列表里。
    const matched = await api.modules({ ...scope, path: 'app/src/main/java/demo/App.java' })
    assert.equal(matched.ok, true, JSON.stringify(matched))
    assert.equal(matched.matchedUnitId, 'maven:app')
    assert.equal(matched.units.length, 2)

    // 3) classpath：真实离线 dependency:build-classpath，包含缓存里的 commons-lang3 jar。
    const classpath = await api.classpath({ ...scope, unit: 'maven:app' })
    assert.equal(classpath.ok, true, JSON.stringify(classpath))
    assert.equal(classpath.unit.id, 'maven:app')
    const classpathFailures = classpath.warnings.filter(
      (warning) => warning.code === 'maven-classpath' || warning.code === 'maven-offline',
    )
    assert.deepEqual(
      classpathFailures,
      [],
      `${logs.join('\n')}\n${JSON.stringify(spawns.map((item) => ({ argv: item.argv, exitCode: item.exitCode })))}`,
    )
    assert.ok(
      classpath.entries.some((entry) => entry.endsWith('commons-lang3-3.14.0.jar')),
      `expected commons-lang3 jar in real classpath, got: ${JSON.stringify(classpath.entries)}`,
    )
    t.diagnostic(`classpath entries: ${classpath.entries.length}; truncated: ${String(classpath.truncated)}`)

    // 4) 异步 compile：立即返回 buildId，后台真实 mvn compile 完成后可查询到 done。
    const started = await api.compile({ ...scope, unit: 'maven:app' })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(started.status, 'running')
    assert.match(started.buildId, /^build-/)
    const handle = { sessionId: scope.sessionId, root, buildId: started.buildId }
    const settled = await waitForFinalStatus(api, handle)
    assert.equal(settled.ok, true, JSON.stringify(settled))
    assert.equal(settled.status, 'done', `${JSON.stringify(settled)}\nlogs: ${logs.join('\n')}`)
    assert.equal(settled.result.ok, true)
    assert.equal(typeof settled.result.ms, 'number')
    await access(join(root, 'app', 'target', 'classes', 'demo', 'App.class'))
    const compileSpawn = [...spawns].reverse().find((item) => item.argv.includes('compile'))
    assert.ok(compileSpawn !== undefined, 'compile must be executed by a real Maven process')
    assert.equal(compileSpawn.exitCode, 0)
    const compileFacts = `${settled.result.initialLog ?? ''}\n${JSON.stringify(settled.result.command ?? {})}`
    assert.match(compileFacts, /compile/)
    t.diagnostic(`compile ms: ${String(settled.result.ms)}; initialLog: ${(settled.result.initialLog ?? '').split('\n')[0]}`)

    // 5) 失败的异步 compile：改坏源码后重编得到 failed + 真实编译错误摘要。
    await writeFile(appFile, BROKEN_APP)
    const started2 = await api.compile({ ...scope, unit: 'maven:app' })
    assert.equal(started2.ok, true)
    const settled2 = await waitForFinalStatus(api, {
      sessionId: scope.sessionId,
      root,
      buildId: started2.buildId,
    })
    assert.equal(settled2.ok, true)
    assert.equal(settled2.status, 'failed', JSON.stringify(settled2))
    assert.equal(settled2.result.ok, false)
    const failureText = `${settled2.result.output ?? ''}\n${settled2.result.reason ?? ''}\n${settled2.result.initialLog ?? ''}`
    assert.ok((settled2.result.reason ?? '').trim() !== '', 'failure must carry a readable reason')
    assert.match(failureText, /incompatible types|COMPILATION ERROR|cannot|not an int|String/u)
    assert.equal('stack' in settled2.result, false)
    t.diagnostic(`compile failure reason: ${(settled2.result.reason ?? '').split('\n').slice(0, 3).join(' | ')}`)

    // 6) 已完成句柄取消：如实返回 cancelled:false。
    assert.deepEqual(api.compileCancel(handle), { ok: true, cancelled: false })
  },
)
