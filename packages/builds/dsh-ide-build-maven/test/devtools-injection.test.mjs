/**
 * 票 37 回归：**devtools 自动注入**不能再"仓库不对、版本不对也硬塞"。
 *
 * 真机事故（2026-11-22）：项目用的是 `D:\env\apache-maven-3.9.8\repository`
 * （Maven 安装自带的 settings.xml 指过去的），而代码写死查
 * `~/.m2/repository` —— 在那儿找到一个 3.3.5 的 devtools，注给了 Spring Boot
 * 3.5.9 的应用。错版本 agent 是另一个难查的启动失败，所以：
 *
 * 1. 仓库要问 Maven（`mavenLocalRepositoryOf`），不能写死 `~/.m2`；
 * 2. 版本要兼容：项目声明了 Boot 版本、仓库里没有 exact/同 minor 时**不注入**，
 *    让策略退回 JDI（warning 里说清楚找过哪个仓库）。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-build-maven test`
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const { findDevtoolsJar } = await import('../lib/build/maven/classpath.js')
const { springBootVersion } = await import('../lib/build/maven/system-deps.js')
const { toolchainPortOf } = await import('../lib/dev/jvm-commands.js')

let passed = 0
let failed = 0

/**
 * 跑一条异步断言。
 * @param {string} name - 断言名。
 * @param {() => Promise<unknown>} fn - 断言体。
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

/**
 * 造一个假的本地仓库：`org/springframework/boot/spring-boot-devtools/<version>/*.jar`。
 * @param versions - 版本列表。
 * @returns 仓库根目录（调用方负责删除）。
 */
async function fakeRepository(versions) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-devtools-repo-'))
  for (const version of versions) {
    const dir = path.join(root, 'org', 'springframework', 'boot', 'spring-boot-devtools', version)
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, `spring-boot-devtools-${version}.jar`), '')
  }
  return root
}

const repository = await fakeRepository(['3.3.5', '3.5.9', '4.0.0'])
try {
  await check('★ 完全匹配：Boot 3.5.9 注入 3.5.9 的 devtools', async () => {
    const jar = await findDevtoolsJar([repository], '3.5.9')
    assert.equal(jar, path.join(repository, 'org', 'springframework', 'boot', 'spring-boot-devtools', '3.5.9', 'spring-boot-devtools-3.5.9.jar'))
  })

  await check('★ 同 minor 兜底：Boot 3.5.3 用 3.5.9 的 devtools（同 minor 兼容）', async () => {
    const jar = await findDevtoolsJar([repository], '3.5.3')
    assert.match(jar ?? '', /3\.5\.9/u)
  })

  await check('★ 不跨版本硬塞：Boot 3.4.1 在只有 3.3/3.5/4.0 时返回 undefined', async () => {
    const jar = await findDevtoolsJar([repository], '3.4.1')
    assert.equal(jar, undefined, '不兼容的 devtools 比没有更糟（错版本 agent）')
  })

  await check('★ 版本未知（pom 没声明）：才取最新', async () => {
    const jar = await findDevtoolsJar([repository], undefined)
    assert.match(jar ?? '', /4\.0\.0/u)
  })

  await check('★ 仓库里没有 devtools：undefined（不抛）', async () => {
    const empty = await mkdtemp(path.join(os.tmpdir(), 'dsh-devtools-empty-'))
    try {
      assert.equal(await findDevtoolsJar([empty], '3.5.9'), undefined)
    } finally {
      await rm(empty, { recursive: true, force: true })
    }
  })

  await check('★ 多仓库兜底：主仓库没有兼容版本，第二个仓库有 → 用第二个（版本仍要匹配）', async () => {
    const primary = await fakeRepository(['2.6.9'])
    const secondary = await fakeRepository(['3.5.9'])
    try {
      const jar = await findDevtoolsJar([primary, secondary], '3.5.9')
      assert.match(jar ?? '', /3\.5\.9/u)
      assert.match(jar ?? '', new RegExp(secondary.replaceAll('\\', '\\\\'), 'u'))
      assert.equal(await findDevtoolsJar([primary, secondary], '3.4.1'), undefined, '两个仓库都没有兼容版本时仍然不注入')
    } finally {
      await rm(primary, { recursive: true, force: true })
      await rm(secondary, { recursive: true, force: true })
    }
  })
} finally {
  await rm(repository, { recursive: true, force: true })
}

const settings = { devMavenCommand: 'mvn', devCompileTimeoutMs: 1000, devAllowOnline: false, devExtraClasspath: [] }

await check('★ Maven 端口：归属是 Gradle 时绝不把 gradle.bat 交给 Maven', async () => {
  const port = toolchainPortOf({ buildTool: 'gradle.bat', buildToolId: 'gradle' }, settings)
  const resolved = await port.resolve('maven')
  assert.equal(resolved, undefined, 'Maven 只认识 maven，别的工具的可执行文件不能落到 mvn 命令行上')
})

await check('★ Maven 端口：归属是 Maven 时正常投影', async () => {
  const port = toolchainPortOf({ buildTool: 'D:/env/maven/bin/mvn.cmd', buildToolId: 'maven' }, settings)
  assert.equal((await port.resolve('maven'))?.path, 'D:/env/maven/bin/mvn.cmd')
})

await check('★ Maven 端口：旧宿主不填归属 → 沿用旧行为（兼容）', async () => {
  const port = toolchainPortOf({ buildTool: '/opt/maven/bin/mvn' }, settings)
  assert.equal((await port.resolve('maven'))?.path, '/opt/maven/bin/mvn')
})

await check('★ Maven 端口：没有归属信息时退回全局 devMavenCommand', async () => {
  const port = toolchainPortOf({}, settings)
  assert.equal((await port.resolve('maven'))?.path, 'mvn')
  assert.equal(await port.resolve('gradle'), undefined, '全局覆盖只属于 Maven')
})

await check('★ Boot 版本属性两种写法都要认（RuoYi / yudao 用点号）', async () => {
  assert.equal(springBootVersion('<properties><spring-boot.version>3.3.5</spring-boot.version></properties>'), '3.3.5')
  assert.equal(springBootVersion('<properties><spring.boot.version>3.5.9</spring.boot.version></properties>'), '3.5.9')
})

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
