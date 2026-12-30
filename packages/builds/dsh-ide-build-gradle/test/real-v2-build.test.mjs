/**
 * **Language Platform v2 真实 Gradle 冒烟（env-gated）**。
 *
 * 真实链路：真实 `LanguagePlatform` + `registerGradleV2` + `RoleGateway` + 真实
 * child_process 构建子进程适配器 + 真实 Gradle（经项目 `gradlew` 包装脚本调用，附
 * `--offline --no-daemon`）→ `gradle#build` provider。
 *
 * 覆盖：
 * - 临时多模块 Java 项目（根 `settings.gradle` include `app`；`app/build.gradle`
 *   应用内置 `java` 插件，无可下载依赖）；
 * - 真实 `detect` 命中 `gradle#build`；
 * - 真实 `projectModel` 返回 `(root)` + `app` units；`unitForFile` 把源码归到 `app`；
 * - 真实 `compile`（`:app:classes`）成功并产出
 *   `app/build/classes/java/main/demo/App.class`，随后真实 `classpath`
 *   （init-script 注册的 `:app:dshPrintRuntimeClasspath`）返回含 classes 目录的条目；
 * - 改坏源码后真实 compile 失败：`ok:false`、reason/initialLog 带真实 javac 错误；
 * - 所有子进程经注入的 `BuildSubprocess`（测试里用 node:child_process 实现）。
 *
 * 测试不修改用户全局配置：临时项目的 `gradlew` 仅对该测试进程 export
 * `JAVA_HOME`/`PATH` 并 exec 真实 Gradle，附 `--offline --no-daemon`，避免网络下载与
 * 残留 daemon；并用 `toolchainRoot` 指向临时空目录，避免命中用户托管 Gradle。
 *
 * ## 环境变量与默认候选路径
 *
 * - `DSH_REAL_GRADLE=1`（必需）：未设置时整个测试 skip，不假报 PASS；
 * - `DSH_REAL_GRADLE_PATH`（可选）：显式 `gradle` 可执行文件；未设置时依次尝试：
 *   1. `$HOME/.gradle/wrapper/dists/gradle-8.9-bin/90cnw93cvbtalezasaz0blq0a/gradle-8.9/bin/gradle`
 *   2. `$HOME/.gradle/wrapper/dists/<dist>/<hash>/gradle-<version>/bin/gradle`（存在者中最先命中的）
 *   3. `PATH` 中的 `gradle`
 * - `DSH_REAL_JAVA_HOME`（可选）：JDK home；未设置时依次尝试：
 *   1. `$HOME/.dsh/toolchains/jdk-21/Contents/Home`
 *   2. `$HOME/.dsh/toolchains/jdk-21`
 *   3. `~/.dsh/dshIDE/settings.json` 的 `values["jdk.path"]`
 *   4. `JAVA_HOME`
 *
 * 跑法（仓库根目录，首次 Gradle 冷启动可能 >60s）：
 *
 * ```bash
 * DSH_REAL_GRADLE=1 node --test packages/builds/dsh-ide-build-gradle/test/real-v2-build.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import { access, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { delimiter, join } from 'node:path'
import test from 'node:test'

const ENABLED = process.env.DSH_REAL_GRADLE === '1'
const HOME = process.env.HOME ?? process.env.USERPROFILE ?? ''

async function executableAt(candidate) {
  try {
    await access(candidate)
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

async function gradlePathOf() {
  const explicit = process.env.DSH_REAL_GRADLE_PATH
  if (typeof explicit === 'string' && explicit !== '') {
    return (await executableAt(explicit)) ? explicit : undefined
  }
  const preferred = `${HOME}/.gradle/wrapper/dists/gradle-8.9-bin/90cnw93cvbtalezasaz0blq0a/gradle-8.9/bin/gradle`
  if (await executableAt(preferred)) return preferred
  // 扫描 wrapper dists：dists/<dist>/<hash>/gradle-<version>/bin/gradle
  try {
    const dists = `${HOME}/.gradle/wrapper/dists`
    for (const dist of await readdir(dists)) {
      for (const hash of await readdir(join(dists, dist))) {
        for (const version of await readdir(join(dists, dist, hash))) {
          if (!version.startsWith('gradle-')) continue
          const candidate = join(dists, dist, hash, version, 'bin', 'gradle')
          if (await executableAt(candidate)) return candidate
        }
      }
    }
  } catch {
    // 没有 wrapper 缓存：退回 PATH
  }
  return await findOnPath('gradle')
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

/** 测试用真实 `FsLike`（Node fs；Gradle 构建适配器经它读写项目文件）。 */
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
 * 测试用真实子进程适配器（Gradle 适配器期望的 `BuildSubprocess` 形状：spawn(spec) →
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

const SETTINGS_GRADLE = `rootProject.name = 'smoke'
include 'app'
`

const ROOT_BUILD_GRADLE = `// root project: intentionally no java plugin; module "app" owns the java code
`

const APP_BUILD_GRADLE = `plugins {
    id 'java'
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

tasks.withType(JavaCompile).configureEach {
    options.encoding = 'UTF-8'
}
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
  '★ 真实 Gradle v2 冒烟：detect / projectModel units / compile 成功（classes 产物）/ classpath（真实 init-script task）/ compile 失败的真实输出',
  { skip: ENABLED ? false : 'set DSH_REAL_GRADLE=1 to run the real Gradle v2 acceptance', timeout: 360_000 },
  async (t) => {
    const gradle = await gradlePathOf()
    if (gradle === undefined) {
      t.skip('no real gradle executable found (set DSH_REAL_GRADLE_PATH)')
      return
    }
    const jdkHome = await jdkHomeOf()
    if (jdkHome === undefined) {
      t.skip('no real JDK found (set DSH_REAL_JAVA_HOME)')
      return
    }
    const versionProbe = await new Promise((resolve) => {
      const child = spawn(gradle, ['--version'], {
        env: { ...process.env, JAVA_HOME: jdkHome, PATH: `${join(jdkHome, 'bin')}:${process.env.PATH ?? ''}` },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const out = []
      child.stdout.on('data', (chunk) => out.push(chunk))
      child.stderr.on('data', (chunk) => out.push(chunk))
      child.on('error', () => resolve({ code: null, text: '' }))
      child.on('close', (code) => resolve({ code, text: Buffer.concat(out).toString('utf8') }))
    })
    assert.equal(versionProbe.code, 0, `real gradle --version failed: ${versionProbe.text}`)

    const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
    const { RoleGateway } = await import('../../../base/dsh-ide-languages/lib/host/role-gateway.js')
    const { registerGradleV2 } = await import('../lib/v2/register.js')

    const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-v2-real-gradle-'))
    await mkdir(join(root, 'app', 'src', 'main', 'java', 'demo'), { recursive: true })
    await writeFile(join(root, 'settings.gradle'), SETTINGS_GRADLE)
    await writeFile(join(root, 'build.gradle'), ROOT_BUILD_GRADLE)
    await writeFile(join(root, 'app', 'build.gradle'), APP_BUILD_GRADLE)
    await writeFile(join(root, 'app', 'src', 'main', 'java', 'demo', 'App.java'), GOOD_APP)

    // 项目自带 wrapper：只对本测试生效；附 --offline --no-daemon 避免网络与残留 daemon。
    const gradlew = join(root, 'gradlew')
    await writeFile(
      gradlew,
      [
        '#!/bin/sh',
        `export JAVA_HOME="${jdkHome}"`,
        'export PATH="$JAVA_HOME/bin:$PATH"',
        `exec "${gradle}" --offline --no-daemon "$@"`,
        '',
      ].join('\n'),
    )
    await chmod(gradlew, 0o755)

    const realFs = createRealFs()
    const { port: subprocess, spawns } = createRealSubprocess()
    const platform = new LanguagePlatform()
    const disposeRegistration = registerGradleV2(platform, {
      fs: () => realFs,
      subprocess: () => subprocess,
      // 不命中用户托管目录里的 Gradle；用项目 wrapper 的离线真实 Gradle。
      toolchainRoot: () => join(root, '.no-toolchains'),
      timeouts: { compileMs: 240_000, modelMs: 120_000 },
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
    assert.ok(platform.resolveRoleProviders('build').includes('gradle#build'))
    const request = { root, platform: process.platform, env: { ...process.env } }
    const detected = await gateway.buildDetect(request)
    assert.equal(detected.detected, true, JSON.stringify(detected))
    assert.equal(detected.providerId, 'gradle#build')
    assert.deepEqual(detected.issues, [])

    // 2) 真实 projectModel：根 + app 模块（settings.gradle 的 include）。
    const model = await gateway.buildProjectModel('gradle#build', request)
    assert.deepEqual(model.warnings, [])
    assert.deepEqual(
      model.units.map((unit) => ({ id: unit.id, dir: unit.dir, kind: unit.kind })),
      [
        { id: '(root)', dir: '', kind: 'project' },
        { id: 'app', dir: 'app', kind: 'module' },
      ],
    )
    const appUnit = model.units.find((unit) => unit.dir === 'app')
    assert.ok(appUnit !== undefined)
    const appFile = 'app/src/main/java/demo/App.java'
    const unitForFile = await gateway.buildUnitForFile('gradle#build', { ...request, file: appFile })
    assert.equal(unitForFile?.id, 'app')

    // 3) 真实 compile 成功：`:app:classes`，真实 class 产物。
    const compiled = await gateway.buildCompile('gradle#build', { ...request, unit: appUnit })
    assert.equal(compiled.ok, true, `compile failed: ${JSON.stringify(compiled)}\nlogs: ${logs.join('\n')}`)
    assert.equal(typeof compiled.ms, 'number')
    assert.ok((compiled.initialLog ?? '').includes(':app:classes'), JSON.stringify(compiled.initialLog))
    await access(join(root, 'app', 'build', 'classes', 'java', 'main', 'demo', 'App.class'))
    const compileSpawn = [...spawns].reverse().find((item) => item.argv.includes(':app:classes'))
    assert.ok(compileSpawn !== undefined, 'compile must run a real Gradle process')
    assert.equal(compileSpawn.argv[0].replaceAll('\\', '/'), gradlew.replaceAll('\\', '/'))
    // `--offline --no-daemon` 由项目 wrapper 脚本在 exec 真实 Gradle 前追加（argv 里看不到）。
    const wrapperText = await readFile(gradlew, 'utf8')
    assert.match(wrapperText, /--offline/u, 'wrapper must force offline mode')
    assert.match(wrapperText, /--no-daemon/u, 'wrapper must avoid leaving a Gradle daemon')
    assert.equal(compileSpawn.exitCode, 0)
    t.diagnostic(`compile argv: ${JSON.stringify(compileSpawn.argv)}`)

    // 4) 真实 classpath：init-script 注册的 :app:dshPrintRuntimeClasspath。
    const classpath = await gateway.buildClasspath('gradle#build', { ...request, unit: appUnit })
    const classpathFailures = classpath.warnings.filter(
      (warning) => warning.code === 'gradle.classpath-failed' || warning.code === 'gradle.no-fs',
    )
    assert.deepEqual(classpathFailures, [], `${logs.join('\n')}\n${JSON.stringify(spawns.map((item) => ({ argv: item.argv, exitCode: item.exitCode })))}`)
    assert.ok(classpath.entries.length > 0, 'real Gradle classpath must not be empty')
    assert.ok(
      classpath.entries.some((entry) => entry.replaceAll('\\', '/').includes('app/build/classes/java/main')),
      JSON.stringify(classpath.entries),
    )
    const classpathSpawn = spawns.find((item) => item.argv.includes(':app:dshPrintRuntimeClasspath'))
    assert.ok(classpathSpawn !== undefined, 'classpath must be produced by a real Gradle task')
    assert.ok(classpathSpawn.argv.includes('--init-script'))
    assert.equal(classpathSpawn.exitCode, 0)
    t.diagnostic(`classpath entries: ${JSON.stringify(classpath.entries)}`)

    // 5) 真实 compile 失败：改坏源码，得到 ok:false + 真实 javac 错误输出。
    await writeFile(join(root, 'app', 'src', 'main', 'java', 'demo', 'App.java'), BROKEN_APP)
    const failed = await gateway.buildCompile('gradle#build', { ...request, unit: appUnit })
    assert.equal(failed.ok, false, JSON.stringify(failed))
    assert.ok(failed.reason !== undefined && failed.reason.trim() !== '', 'failure must carry a readable reason')
    const failureText = `${failed.output ?? ''}\n${failed.reason ?? ''}\n${failed.initialLog ?? ''}`
    assert.match(failureText, /error:|错误|incompatible|cannot|不兼容|无法转换|String/u)
    const failedSpawn = [...spawns].reverse().find((item) => item.argv.includes(':app:classes'))
    assert.ok(failedSpawn !== undefined)
    assert.notEqual(failedSpawn.exitCode, 0, 'Gradle compile of broken source must exit non-zero')
    assert.ok((failed.output ?? '').trim().length > 0, 'failed compile must carry real Gradle output')
    t.diagnostic(`compile failure reason: ${(failed.reason ?? '').split('\n').slice(0, 4).join(' | ')}`)
  },
)
