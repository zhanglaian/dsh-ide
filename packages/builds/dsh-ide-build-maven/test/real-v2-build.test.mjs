/**
 * **Language Platform v2 真实 Maven 冒烟（env-gated）**。
 *
 * 真实链路：真实 `LanguagePlatform` + `registerMavenV2` + `RoleGateway` + 真实
 * child_process 构建子进程适配器 + 真实 `mvn`（离线 `-o`）→ `maven#build` provider。
 *
 * 覆盖：
 * - 临时多模块 Java 项目（根 aggregator `pom.xml` + `app` 模块，依赖本机离线缓存里
 *   已有的 `commons-lang3:3.14.0`）；
 * - 真实 `detect` 命中 `maven#build`；
 * - 真实 `projectModel` 返回根 + `app` 模块 units；`unitForFile` 把源码归到 `app`；
 * - 真实 `classpath`（`mvn -q -o -pl app dependency:build-classpath ...`）包含本地
 *   仓库的 `commons-lang3-3.14.0.jar`，warnings 为空；
 * - 真实 `compile` 成功（`mvn -q -o -pl app ... compile`）产出
 *   `app/target/classes/demo/App.class`，命令退出码 0；改坏源码后再次 compile 失败，
 *   `ok:false` 且 reason/initialLog 带真实 javac 编译错误；
 * - 所有子进程经注入的 `BuildSubprocess`（测试里用 node:child_process 实现）。
 *
 * 测试不修改用户全局 Maven 配置；临时项目用显式插件版本（本地缓存已有
 * `maven-compiler-plugin:3.13.0` / `maven-resources-plugin:3.3.1` /
 * `maven-dependency-plugin:3.7.0`）并走离线模式。若缓存缺插件会清晰失败。
 *
 * ## 环境变量与默认候选路径
 *
 * - `DSH_REAL_MAVEN=1`（必需）：未设置时整个测试 skip，不假报 PASS；
 * - `DSH_REAL_MAVEN_PATH`（可选）：显式 `mvn` 可执行文件；未设置时依次尝试：
 *   1. `$HOME/.dsh/toolchains/apache-maven-3.9.9/bin/mvn`
 *   2. `$HOME/apache-maven-3.9.16/bin/mvn`
 *   3. `PATH` 中的 `mvn`
 * - `DSH_REAL_JAVA_HOME`（可选）：JDK home；未设置时依次尝试：
 *   1. `$HOME/.dsh/toolchains/jdk-21/Contents/Home`
 *   2. `$HOME/.dsh/toolchains/jdk-21`
 *   3. `~/.dsh/dshIDE/settings.json` 的 `values["jdk.path"]`
 *   4. `JAVA_HOME`
 *   （测试在临时目录生成一个只对该进程 export JAVA_HOME/PATH 的 wrapper 脚本作为
 *   Maven 命令，不改用户 shell 配置）
 *
 * 跑法（仓库根目录）：
 *
 * ```bash
 * DSH_REAL_MAVEN=1 node --test packages/builds/dsh-ide-build-maven/test/real-v2-build.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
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
    try {
      await access(candidate)
      return candidate
    } catch {
      // 试下一个
    }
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

/**
 * 测试用 `FsLike`（真实 Node fs；原生 ESM `node:fs/promises`）。
 * Maven 构建适配器只经注入的 fs 读 pom / 列目录 / 读 classpath 输出文件。
 */
function createRealFs() {
  return {
    async resolve(target, options) {
      return path.resolve(options?.cwd ?? '/', target)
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
        target: path.join(target, entry.name),
      }))
    },
  }
}

/**
 * 测试用真实子进程适配器（Maven 适配器期望的 `BuildSubprocess` 形状：spawn(spec) →
 * { done, collected.stdout/stderr.readFrom, terminate, waitForExit }）。
 */
function createRealSubprocess() {
  const spawns = []
  const port = {
    spawn(spec) {
      const argv = [...spec.argv]
      let stdout = ''
      let stderr = ''
      const record = { argv, cwd: spec.cwd, pid: undefined, exitCode: undefined, stdout: '', stderr: '' }
      spawns.push(record)
      const child = spawn(argv[0], argv.slice(1), {
        cwd: spec.cwd,
        env: spec.env ?? { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      record.pid = child.pid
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

test(
  '★ 真实 Maven v2 冒烟：detect / projectModel units / classpath（真实 dependency:build-classpath）/ compile 成功与失败的真实输出',
  { skip: ENABLED ? false : 'set DSH_REAL_MAVEN=1 to run the real Maven v2 acceptance', timeout: 240_000 },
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
    const versionProbe = await new Promise((resolve) => {
      const child = spawn(mvn, ['--version'], {
        env: { ...process.env, JAVA_HOME: jdkHome, PATH: `${join(jdkHome, 'bin')}:${process.env.PATH ?? ''}` },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const out = []
      child.stdout.on('data', (chunk) => out.push(chunk))
      child.stderr.on('data', (chunk) => out.push(chunk))
      child.on('error', () => resolve({ code: null, text: '' }))
      child.on('close', (code) => resolve({ code, text: Buffer.concat(out).toString('utf8') }))
    })
    assert.equal(versionProbe.code, 0, `real mvn --version failed: ${versionProbe.text}`)

    const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
    const { RoleGateway } = await import('../../../base/dsh-ide-languages/lib/host/role-gateway.js')
    const { registerMavenV2 } = await import('../lib/v2/register.js')

    const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-v2-real-maven-'))
    await mkdir(join(root, 'app', 'src', 'main', 'java', 'demo'), { recursive: true })
    await writeFile(join(root, 'pom.xml'), ROOT_POM)
    await writeFile(join(root, 'app', 'pom.xml'), APP_POM)
    await writeFile(join(root, 'app', 'src', 'main', 'java', 'demo', 'App.java'), GOOD_APP)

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
    t.after(async () => {
      disposeRegistration()
      platform.dispose()
      await rm(root, { recursive: true, force: true })
    })

    // 1) 角色解析与真实 detect。
    assert.ok(platform.resolveRoleProviders('build').includes('maven#build'))
    const request = { root, platform: process.platform, env: { ...process.env } }
    const detected = await gateway.buildDetect(request)
    assert.equal(detected.detected, true, JSON.stringify(detected))
    assert.equal(detected.providerId, 'maven#build')
    assert.deepEqual(detected.issues, [])

    // 2) 真实 projectModel：根 + app 模块 units。
    const model = await gateway.buildProjectModel('maven#build', request)
    assert.deepEqual(model.warnings, [])
    const units = model.units.map((unit) => ({ id: unit.id, dir: unit.dir, kind: unit.kind }))
    assert.deepEqual(units, [
      { id: 'maven:', dir: '', kind: 'project' },
      { id: 'maven:app', dir: 'app', kind: 'module' },
    ])
    const appUnit = model.units.find((unit) => unit.dir === 'app')
    assert.ok(appUnit !== undefined)
    const appFile = 'app/src/main/java/demo/App.java'
    const unitForFile = await gateway.buildUnitForFile('maven#build', { ...request, file: appFile })
    assert.equal(unitForFile?.id, 'maven:app')

    // 3) 真实 classpath（离线 dependency:build-classpath），含缓存的 commons-lang3 jar。
    const classpath = await gateway.buildClasspath('maven#build', { ...request, unit: appUnit })
    // 真实离线 classpath 成功：不得有 classpath/offline 失败告警（`module-not-built` /
    // `devtools-injected` 是构建前/环境补充事实，不是 classpath 解析失败）。
    const classpathFailures = classpath.warnings.filter(
      (warning) => warning.code === 'maven-classpath' || warning.code === 'maven-offline',
    )
    assert.deepEqual(classpathFailures, [], `${logs.join('\n')}\n${JSON.stringify(spawns.map((item) => ({ argv: item.argv, exitCode: item.exitCode })))}`)
    t.diagnostic(`classpath warning codes: ${classpath.warnings.map((warning) => warning.code).join(',')}`)
    assert.ok(
      classpath.entries.some((entry) => entry.endsWith('commons-lang3-3.14.0.jar')),
      `expected commons-lang3 jar in real Maven classpath, got: ${JSON.stringify(classpath.entries)}`,
    )
    const classpathSpawn = spawns.find((item) => item.argv.includes('dependency:build-classpath'))
    assert.ok(classpathSpawn !== undefined, 'classpath must be produced by a real Maven process')
    assert.equal(classpathSpawn.exitCode, 0)
    assert.ok(classpathSpawn.argv.includes('-o'), 'Maven classpath runs offline first')
    t.diagnostic(`classpath entries: ${JSON.stringify(classpath.entries)}`)

    // 4) 真实 compile 成功：产物 class 文件 + 命令退出码 0 + 真实 spawn。
    const compiled = await gateway.buildCompile('maven#build', { ...request, unit: appUnit })
    assert.equal(compiled.ok, true, `compile failed: ${JSON.stringify(compiled)}\nlogs: ${logs.join('\n')}`)
    assert.equal(typeof compiled.ms, 'number')
    assert.ok((compiled.initialLog ?? '').includes('compile'), JSON.stringify(compiled.initialLog))
    assert.ok((compiled.initialLog ?? '').includes('-o'), 'compile log should show the offline attempt')
    await access(join(root, 'app', 'target', 'classes', 'demo', 'App.class'))
    const compileSpawn = [...spawns].reverse().find((item) => item.argv.includes('compile'))
    assert.ok(compileSpawn !== undefined, 'compile must be executed by a real Maven process')
    assert.ok(
      compileSpawn.argv[0].replaceAll('\\', '/').endsWith('/.smoke-bin/mvn'),
      JSON.stringify(compileSpawn.argv),
    )
    assert.ok(compileSpawn.argv.includes('-q'))
    assert.ok(compileSpawn.argv.includes('-o'), 'compile must try offline first')
    assert.ok(compileSpawn.argv.includes('-pl') && compileSpawn.argv.includes('app'))
    assert.equal(compileSpawn.exitCode, 0)
    t.diagnostic(`compile argv: ${JSON.stringify(compileSpawn.argv)}`)

    // 5) 真实 compile 失败：改坏源码，重编得到 ok:false + 真实 javac 错误输出。
    await writeFile(join(root, 'app', 'src', 'main', 'java', 'demo', 'App.java'), BROKEN_APP)
    const failed = await gateway.buildCompile('maven#build', { ...request, unit: appUnit })
    assert.equal(failed.ok, false)
    const failureText = `${failed.output ?? ''}\n${failed.reason ?? ''}\n${failed.initialLog ?? ''}`
    assert.ok(failed.reason !== undefined && failed.reason.trim() !== '', 'failure must carry a readable reason')
    assert.match(failureText, /incompatible types|COMPILATION ERROR|cannot|not an int|String/u)
    const failedSpawn = [...spawns].reverse().find((item) => item.argv.includes('compile'))
    assert.ok(failedSpawn !== undefined)
    assert.notEqual(failedSpawn.exitCode, 0, 'Maven compile of broken source must exit non-zero')
    t.diagnostic(`compile failure reason: ${(failed.reason ?? '').split('\n').slice(0, 4).join(' | ')}`)
  },
)

test(
  '★ 真实 Maven v2 + Java v2 prepare 冒烟：RoleGateway.runPrepare 注入 maven#build → jvm-build 真实编译成功/失败映射',
  { skip: ENABLED ? false : 'set DSH_REAL_MAVEN=1 to run the real Maven + Java prepare acceptance', timeout: 240_000 },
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
    const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
    const { RoleGateway } = await import('../../../base/dsh-ide-languages/lib/host/role-gateway.js')
    const { registerMavenV2 } = await import('../lib/v2/register.js')
    const { registerJavaV2 } = await import('../../../languages/dsh-ide-lang-java/lib/v2/register.js')

    const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-v2-real-prepare-'))
    const appFile = join(root, 'app', 'src', 'main', 'java', 'demo', 'App.java')
    await mkdir(join(root, 'app', 'src', 'main', 'java', 'demo'), { recursive: true })
    await writeFile(join(root, 'pom.xml'), ROOT_POM)
    await writeFile(join(root, 'app', 'pom.xml'), APP_POM)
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
    const disposeMaven = registerMavenV2(platform, {
      fs: () => realFs,
      subprocess: () => subprocess,
      mavenCommand: () => wrapper,
    })
    // dev: {} 只需要存在：它让 Java 运行贡献登记 jvm-build 启动前准备项。
    const disposeJava = registerJavaV2(platform, {
      runtime: {
        resolveServer: async () => undefined,
        inspect: async () => ({ available: false }),
        editor: {},
        dev: {},
      },
    })
    t.after(async () => {
      disposeJava()
      disposeMaven()
      platform.dispose()
      await rm(root, { recursive: true, force: true })
    })

    const gateway = new RoleGateway(platform, { defaultRoot: root })
    const request = {
      root,
      templateId: 'java-application',
      config: { module: 'app', entryPoint: 'demo.App' },
      env: { ...process.env },
    }

    // 1) 成功：网关 detect 命中 maven#build，Java prepare 把端口适配成 v1
    //    RunPreparationBuildCall 后由 jvm-build 经真实 Maven 编译。
    const prepared = await gateway.runPrepare('java#run', request)
    t.diagnostic(`prepare ok=${String(prepared.ok)} ms=${String(prepared.ms ?? '?')}`)
    assert.equal(prepared.ok, true, `prepare failed: ${JSON.stringify(prepared)}`)
    assert.equal(typeof prepared.initialLog, 'string')
    assert.ok(prepared.initialLog.includes('compile'), prepared.initialLog)
    assert.ok(prepared.initialLog.includes('-o'), 'initialLog carries the real offline Maven compile command')
    await access(join(root, 'app', 'target', 'classes', 'demo', 'App.class'))
    const compileSpawn = [...spawns].reverse().find((item) => item.argv.includes('compile'))
    assert.ok(
      compileSpawn !== undefined,
      'real Maven compile must be spawned by jvm-build through the gateway-injected build port',
    )
    assert.equal(compileSpawn.exitCode, 0)
    assert.ok(compileSpawn.argv.includes('-pl') && compileSpawn.argv.includes('app'))

    // 2) 失败：改坏源码并保证 mtime 新于 .class → jvm-build 真编译失败，映射为
    //    RunPreparationResult ok:false（providerId/domain/code + 可读 reason/logTail）。
    await writeFile(appFile, BROKEN_APP)
    const future = new Date(Date.now() + 5_000)
    await utimes(appFile, future, future)
    const failed = await gateway.runPrepare('java#run', request)
    assert.equal(failed.ok, false, `broken source prepare must fail: ${JSON.stringify(failed)}`)
    assert.match(failed.reason ?? '', /could not be compiled before launch/u)
    assert.equal(failed.failure?.providerId, 'java#run')
    assert.equal(failed.failure?.domain, 'run')
    assert.equal(failed.failure?.code, 'compile-failed')
    assert.match(failed.failure?.logTail ?? '', /incompatible types|COMPILATION ERROR|cannot|not an int|String/u)
    const failedSpawn = [...spawns].reverse().find((item) => item.argv.includes('compile'))
    assert.ok(failedSpawn !== undefined)
    assert.notEqual(failedSpawn.exitCode, 0, 'Maven compile of broken source must exit non-zero')
    t.diagnostic(`prepare failure reason: ${(failed.reason ?? '').split('\n').slice(0, 2).join(' | ')}`)
  },
)
