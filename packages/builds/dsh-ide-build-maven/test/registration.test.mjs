/**
 * **Maven 构建工具包的 v2 接线（W7）**：构建 / 工具链 / 运行业务仍在本包，
 * 但 v1 注册面（BuildToolRegistry / ToolchainRegistry / RunContributionRegistry /
 * LanguageRegistry）已删除：
 *
 * - 运行类型 / via 进 `ctx.devtoolsRunDomain`；
 * - 构建 / 工具链由 v2 build / toolchain provider 直接暴露；
 * - 语言目标发现（旧 DetectRegistration / legacyPlan）随 v1 语言面删除。
 */
import assert from 'node:assert/strict'

const { createMavenBuildTool } = await import('../lib/build/maven/contribution.js')
const { createMavenRunContributions } = await import('../lib/build/maven/run-contributions.js')
const { createMavenToolchainSpec } = await import('../lib/build/maven/toolchain/spec.js')
const { apply } = await import('../lib/index.js')
const { fakeFs } = await import('./fake-fs.mjs')

let passed = 0
let failed = 0

/** 跑一条断言。 */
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

/** 没有 fs / subprocess 的依赖（可读降级路径）。 */
const EMPTY_DEPS = { fs: () => undefined, subprocess: () => undefined, mavenCommand: () => '' }

process.stdout.write('\n── Maven 构建工具包 v2 接线 ──\n')

await check('★ 构建适配器：id=maven、buildFiles 含根描述文件、六个能力齐全', () => {
  const tool = createMavenBuildTool(EMPTY_DEPS)
  assert.equal(tool.id, 'maven')
  assert.equal(tool.label, 'Maven')
  assert.deepEqual(tool.buildFiles, ['pom.xml'])
  for (const member of ['detect', 'projectModel', 'unitForFile', 'classpath', 'compile']) {
    assert.equal(typeof tool[member], 'function', `缺少 ${member}`)
  }
  assert.equal(typeof tool.lspSettings, 'function', 'lspSettings 要给 jdtls 传 settings.xml 路径')
})

await check('工具链规格：kind=maven、有 install、不再声明候选发现（票 06）', () => {
  const spec = createMavenToolchainSpec({ ...EMPTY_DEPS, command: EMPTY_DEPS.mavenCommand })
  assert.equal(spec.kind, 'maven')
  assert.equal(typeof spec.install, 'function', 'Maven 工具链必须能下载安装')
  assert.equal(typeof spec.resolve, 'function')
  assert.equal('detect' in spec, false, '候选发现已从契约删除')
  assert.deepEqual(spec.domain, { id: 'java', order: 10, label: 'domain.java', description: 'domain.java.description' })
  assert.equal(spec.sectionOrder, 20)
})

await check('运行贡献：maven-goal 运行类型 + maven 执行策略（含 fallbackArguments）', () => {
  const contribution = createMavenRunContributions({ fs: EMPTY_DEPS.fs })
  assert.equal(contribution.id, 'build-maven')
  const runType = contribution.runTypes.find((entry) => entry.id === 'maven-goal')
  assert.equal(runType.via, 'maven')
  const via = contribution.vias.find((entry) => entry.id === 'maven')
  assert.equal(via.mode, 'spawn')
  assert.equal(typeof via.fallbackArguments, 'function', '构建工具适配器要提供兜底 argv')
  assert.equal('preparations' in contribution, false)
})

await check('★ 兜底 argv：wrapper / -pl / main-class（POSIX）', async () => {
  const contribution = createMavenRunContributions({ fs: EMPTY_DEPS.fs })
  const generate = contribution.vias.find((entry) => entry.id === 'maven').fallbackArguments
  const generated = await generate({ root: '/w', module: 'order-service', mainClass: 'com.shop.Main', platform: 'linux' })
  assert.deepEqual(generated.argv, ['mvn', '-pl', 'order-service', 'spring-boot:run', '-Dspring-boot.run.main-class=com.shop.Main'])
  assert.deepEqual(generated.goals, ['spring-boot:run'])
  const rootModule = await generate({ root: '/w', module: '', platform: 'linux' })
  assert.deepEqual(rootModule.argv, ['mvn', 'spring-boot:run'])
})

await check('★ 兜底 argv：项目自带 wrapper 的平台探测（POSIX ./mvnw / Windows mvnw.cmd）', async () => {
  const posix = createMavenRunContributions({ fs: () => fakeFs({ mvnw: '' }, '/w') })
  const posixArgs = await posix.vias.find((entry) => entry.id === 'maven').fallbackArguments({ root: '/w', module: '', platform: 'linux' })
  assert.deepEqual(posixArgs.argv, ['./mvnw', 'spring-boot:run'])

  const windows = createMavenRunContributions({ fs: () => fakeFs({ 'mvnw.cmd': '' }, '/w') })
  const windowsArgs = await windows.vias.find((entry) => entry.id === 'maven').fallbackArguments({ root: '/w', module: '', platform: 'win32' })
  assert.deepEqual(windowsArgs.argv, ['mvnw.cmd', 'spring-boot:run'])
})

await check('★ 插件入口：run domain 登记 maven-goal / maven（不再 provide v1 服务）', () => {
  const registered = { domain: [], provides: [] }
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {}, error() {} }),
    effect(fn) {
      return fn()
    },
    provide(key) {
      registered.provides.push(key)
      return () => {}
    },
    get() {
      return undefined
    },
    plugin() {},
    devtoolsRunDomain: {
      register(contribution) {
        registered.domain.push(contribution)
        return () => {}
      },
    },
  }
  apply(ctx)
  assert.equal(registered.domain.length, 1)
  assert.equal(registered.domain[0].id, 'build-maven')
  assert.deepEqual(registered.domain[0].runTypes.map((entry) => entry.id), ['maven-goal'])
  assert.deepEqual(registered.domain[0].vias.map((entry) => entry.id), ['maven'])
  assert.equal('preparations' in registered.domain[0], false)
  assert.deepEqual(registered.provides, [])
})

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
