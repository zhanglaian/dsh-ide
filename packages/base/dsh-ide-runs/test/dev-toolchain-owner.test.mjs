/**
 * 票 37 回归：**工具链归属** —— Maven 项目不能拿到 Gradle 的可执行文件。
 *
 * 真机事故（2026-11-22）：工作区里同时注册了 Maven / Gradle 两个工具链规格，
 * `pluginBuildToolExecutable` 取「第一个解析成功的规格」。Gradle 规格在没有
 * wrapper 时也会退回 PATH 名（`gradle.bat`），于是 Maven 的 classpath / 依赖树
 * 全跑成 `gradle.bat dependency:build-classpath` → 依赖列表为空 → 应用启动
 * `NoClassDefFoundError: org/springframework/boot/SpringApplication`。
 *
 * 这里用最小假 service 直接驱动 `workspaceDevToolchain`：只钉住「认领工作区的
 * 那个构建工具」这一条事实，不碰进程 / 文件系统。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-runs test`
 */
import assert from 'node:assert/strict'

const { RunsService } = await import('../lib/service.js')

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
 * 一个工具链规格（只实现 `resolve`：本用例只关心「解析出哪个路径」）。
 * @param {string} kind - 种类 / 构建工具 id。
 * @param {string} path - 解析结果。
 */
function spec(kind, path) {
  return {
    kind,
    label: kind,
    normalizePath: (raw) => raw,
    async probeVersion() {
      return undefined
    },
    async resolve() {
      return { path }
    },
    envOf: (resolved, base) => base,
  }
}

/**
 * 最小假 service：借用原型上的工具链方法，其余依赖用假实现喂。
 * @param options - `{ specs, owningBuildTool, settings }`。
 */
function fakeService(options) {
  const specs = options.specs ?? []
  const providerIdOf = (kind) => `${kind}#toolchain`
  const platform = {
    providers: () =>
      specs.map((entry) => ({
        packId: entry.kind,
        descriptor: { id: providerIdOf(entry.kind), role: 'toolchain', name: entry.label, scope: 'language', languages: [], capabilities: ['resolve'] },
        implementation: {},
      })),
    provider: (providerId) => {
      const entry = specs.find((item) => providerIdOf(item.kind) === providerId)
      return entry === undefined
        ? undefined
        : { packId: entry.kind, descriptor: { id: providerId, role: 'toolchain', name: entry.label, scope: 'language', languages: [], capabilities: ['resolve'] }, implementation: {} }
    },
  }
  const gateway = {
    async toolchainResolve(providerId) {
      const kind = providerId.split('#')[0]
      const entry = specs.find((item) => item.kind === kind)
      if (entry === undefined) return undefined
      const resolved = await entry.resolve()
      return resolved === undefined ? undefined : { kind, path: resolved.path }
    },
  }
  return {
    ctx: {
      get(name) {
        if (name === 'devtoolsLanguagePlatform') return platform
        if (name === 'devtoolsRoleGateway') return gateway
        return undefined
      },
    },
    config: { devMavenCommand: options.settings?.devMavenCommand ?? '' },
    log: { info() {}, warn() {}, debug() {} },
    toolchainSpecs: RunsService.prototype.toolchainSpecs,
    toolchainSpec: RunsService.prototype.toolchainSpec,
    projectToolchainOf: RunsService.prototype.projectToolchainOf,
    toolchainContextFor: RunsService.prototype.toolchainContextFor,
    globalSettingsValues: async () => ({}),
    pluginBuildToolExecutable: RunsService.prototype.pluginBuildToolExecutable,
    workspaceDevToolchain: RunsService.prototype.workspaceDevToolchain,
    devRuntimeHost: RunsService.prototype.devRuntimeHost,
    // 构建工具归属由核心的构建注册面解析；这里直接给答案（本用例的前提）。
    async resolveBuildPortFor() {
      return options.owningBuildTool === undefined ? undefined : { id: options.owningBuildTool, port: {} }
    },
    async workspaceToolchainFor() {
      return {
        project: { config: { toolchain: {} } },
        workspace: { registry: { get: () => undefined, list: () => [] }, resolved: {} },
      }
    },
    environmentOf() {
      return {}
    },
  }
}

/** 两个规格：**Gradle 排在前面**（真机上的注册顺序就是这样翻的）。 */
const specs = [spec('gradle', 'gradle.bat'), spec('maven', 'D:\\env\\apache-maven-3.9.8\\bin\\mvn.cmd')]

await check('★ Maven 工作区：buildTool 必须是 mvn，绝不能是排在前面的 gradle.bat', async () => {
  const service = fakeService({ specs, owningBuildTool: 'maven' })
  const toolchain = await service.workspaceDevToolchain('/w', undefined)
  assert.equal(toolchain.buildTool, 'D:\\env\\apache-maven-3.9.8\\bin\\mvn.cmd')
  assert.equal(toolchain.buildToolId, 'maven', '归属 id 必须一起给出（消费方据此判断能不能用）')
})

await check('★ Gradle 工作区：buildTool 是 gradle，不会被 Maven 的规格顶掉', async () => {
  const service = fakeService({ specs, owningBuildTool: 'gradle' })
  const toolchain = await service.workspaceDevToolchain('/w', undefined)
  assert.equal(toolchain.buildTool, 'gradle.bat')
  assert.equal(toolchain.buildToolId, 'gradle')
})

await check('★ 没有构建工具认领：不给 buildTool（交给插件退回 PATH），不猜别的规格', async () => {
  const service = fakeService({ specs, owningBuildTool: undefined })
  const toolchain = await service.workspaceDevToolchain('/w', undefined)
  assert.equal(toolchain.buildTool, undefined)
  assert.equal(toolchain.buildToolId, undefined)
  // 调用方已解析过「这个工作区没有构建工具」（null）：一次都不该再问。
  let resolutions = 0
  service.resolveBuildPortFor = async () => {
    resolutions += 1
    return undefined
  }
  const known = await service.workspaceDevToolchain('/w', null)
  assert.equal(known.buildTool, undefined)
  assert.equal(resolutions, 0, 'null = 已解析过，不能再解析一次')
})

await check('★ 认领工具的规格没注册：同样退回 PATH（不拿无关规格凑数）', async () => {
  const service = fakeService({ specs: [spec('gradle', 'gradle.bat')], owningBuildTool: 'maven' })
  const toolchain = await service.workspaceDevToolchain('/w', undefined)
  assert.equal(toolchain.buildTool, undefined)
})

await check('★ 调用方已解析归属（devLoopFor 传入）：不再重复解析构建工具', async () => {
  let resolutions = 0
  const service = fakeService({ specs, owningBuildTool: 'maven' })
  service.resolveBuildPortFor = async () => {
    resolutions += 1
    return { id: 'gradle', port: {} }
  }
  const toolchain = await service.workspaceDevToolchain('/w', 'maven')
  assert.equal(toolchain.buildTool, 'D:\\env\\apache-maven-3.9.8\\bin\\mvn.cmd')
  assert.equal(resolutions, 0, '传了归属就不该再解析一次')
})

await check('★ devRuntimeHost 把归属透传给 toolchain(root)', async () => {
  const service = fakeService({ specs, owningBuildTool: 'maven' })
  const host = service.devRuntimeHost('maven')
  const toolchain = await host.toolchain('/w')
  assert.equal(toolchain.buildToolId, 'maven')
  assert.match(toolchain.buildTool, /mvn\.cmd$/u)
})

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
