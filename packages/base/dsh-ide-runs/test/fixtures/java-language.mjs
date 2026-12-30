/**
 * 测试用的运行领域 fixture（不再依赖 v1 LanguageRegistry / LanguageHost）。
 *
 * 与生产语言包一样，向 `RunDomainRegistry` 登记 v2 RunProvider 暂未覆盖的运行
 * 元数据（模板 / 执行策略 / dev loop），并向 `RunAnchorRegistry` 登记锚点。
 * Java / Maven 的字段与语言包镜像一致。
 */
import { RunAnchorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'
import { RunDomainRegistry } from '../../lib/domain/run-domain.js'
import { RunDomainHost } from '../../lib/domain/run-host.js'

/** Spring Boot 的参数拼法（与 lang-java 的实现一致）。 */
function augmentSpringBoot(input) {
  const out = [...input.argv]
  const program = input.programArgs.filter((part) => part.trim() !== '')
  const vm = input.vmArgs.filter((part) => part.trim() !== '')
  if (program.length > 0) out.push(`-Dspring-boot.run.arguments=${program.join(' ')}`)
  if (vm.length > 0) out.push(`-Dspring-boot.run.jvmArguments=${vm.join(' ')}`)
  return { argv: out, warnings: [] }
}

/** 兜底模式的 argv 生成（与 lang-java 的 Maven via `fallbackArguments` 一致）。 */
async function springBootFallbackArguments(input) {
  const argv = ['mvn']
  if (input.module !== '') argv.push('-pl', input.module)
  argv.push('spring-boot:run')
  if (input.mainClass !== undefined && input.mainClass !== '') argv.push(`-Dspring-boot.run.main-class=${input.mainClass}`)
  return { argv, goals: ['spring-boot:run'], display: argv.join(' ') }
}

/** 单文件直跑的 argv（与 lang-java 的 `resolveJavaSourceArgv` 同形状）。 */
async function resolveSourceArgv(input) {
  const file = input.config.anchor?.file ?? ''
  if (file === '') return { ok: false, reason: 'this single-file configuration has no source file' }
  const absolute = `${input.root.replace(/[/\\]+$/, '')}/${file}`.replaceAll('\\', '/')
  const debug =
    input.mode === 'debug' && input.debugPort !== undefined
      ? [`-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:${input.debugPort}`]
      : []
  return {
    ok: true,
    argv: [input.toolchain.runtime ?? 'java', ...debug, absolute, ...input.config.programArgs],
    display: `java ${file}`,
  }
}

const JAVA_RUN_TYPES = [
  {
    id: 'spring-boot',
    label: 'Spring Boot',
    via: 'java',
    toolchainKind: 'jdk',
    recordKind: 'maven',
    augmentArguments: augmentSpringBoot,
    fallback: { via: 'maven' },
  },
  {
    id: 'java-application',
    label: 'Java application',
    via: 'java',
    toolchainKind: 'jdk',
    recordKind: 'maven',
    debuggable: true,
    resolveArgv: resolveSourceArgv,
    augmentArguments: (input) => ({ argv: [...input.argv], warnings: [] }),
  },
]

const JAVA_VIAS = [{ id: 'java', label: 'java -cp (dev mode)', mode: 'dev' }]
const MAVEN_RUN_TYPES = [{ id: 'maven-goal', label: 'Maven goal', via: 'maven', recordKind: 'maven' }]
const MAVEN_VIAS = [{ id: 'maven', label: 'Maven', mode: 'spawn', fallbackArguments: springBootFallbackArguments }]

const LEGACY_PLAN = [
  {
    matches: (entry) => {
      if (entry.kind === 'maven' || entry.kind === 'gradle' || entry.kind === 'main') return true
      const head = (entry.argv[0] ?? '').replace(/^.*[/\\]/, '')
      return head === 'mvn' || head === 'mvnw' || head === 'mvnw.cmd'
    },
    runType: (entry) => (/spring-boot:run/.test(entry.argv.join(' ')) ? 'spring-boot' : 'maven-goal'),
    via: 'maven',
  },
]

/** 给 RunDomainHost 加上旧测试读取的兼容别名（只存在于测试 fixture）。 */
function withTestAliases(host, domain, anchors) {
  host.anchors = anchors
  host._prepare = { preparations: [], seen: [], detectCalls: 0 }
  host.runContributions = {
    runType: (id) => host.runType(id),
    via: (id) => host.via(id),
    register: (contribution) => {
      if (Array.isArray(contribution.preparations)) {
        host._prepare.preparations.push(...contribution.preparations)
        return () => undefined
      }
      return domain.register(contribution)
    },
  }
  const originalProviderForRunType = host.providerForRunType.bind(host)
  host.providerForRunType = (runTypeId) =>
    host._prepare.preparations.some((prep) => prep.runTypes?.includes(runTypeId))
      ? 'test#run'
      : originalProviderForRunType(runTypeId)
  host.legacyPlanMappings = () => LEGACY_PLAN
  return host
}

/** 测试用 v2 准备网关上下文（把旧 preparations 数组接到 RunProvider.prepare）。 */
export function prepareContextOf(host) {
  const providerEntry = {
    packId: 'test',
    descriptor: {
      id: 'test#run',
      role: 'run',
      name: 'Test run provider',
      scope: 'workspace',
      capabilities: ['prepare', 'templates', 'resolveArgv'],
    },
    implementation: { role: 'run', capabilities: ['prepare', 'templates', 'resolveArgv'] },
  }
  const platform = {
    providers: () => [providerEntry],
    provider: (id) => (id === 'test#run' ? providerEntry : undefined),
    providerStatus: (id) =>
      id === 'test#run'
        ? { state: 'registered', healthy: true, effectiveCapabilities: ['prepare', 'templates', 'resolveArgv'] }
        : undefined,
    languageOf: (file) => host.languageOf(file),
    selectDebugAdapter: () => ({ kind: 'none' }),
  }
  const gateway = {
    async runTemplates() {
      return { templates: [], issues: [] }
    },
    async runPrepare(providerId, request) {
      if (providerId !== 'test#run') return { ok: false, reason: `unexpected run provider "${providerId}"` }
      const state = host._prepare
      state.detectCalls += 1
      const config = request.config ?? {}
      const run = config.run ?? {}
      const anchor = config.anchor ?? {}
      const module =
        typeof config.module === 'string'
          ? config.module
          : typeof run.module === 'string'
            ? run.module
            : ''
      const mainClass = typeof anchor.mainClass === 'string' ? anchor.mainClass : undefined
      const buildPort = host._testBuildPort
      const buildContext = {
        root: request.root,
        platform: 'linux',
        env: request.env,
        toolchain: { resolve: async () => undefined },
        signal: new AbortController().signal,
        log: () => undefined,
      }
      const input = {
        root: request.root,
        config: {
          kind: request.templateId,
          module,
          ...(mainClass === undefined ? {} : { entryPoint: mainClass }),
          env: request.env,
        },
        ...(buildPort === undefined ? {} : { build: { port: buildPort, context: buildContext } }),
        log: (level, message) => host._testLog?.(level, message),
      }
      const preparations = state.preparations.filter((prep) => prep.runTypes?.includes(request.templateId))
      if (preparations.length === 0) return { ok: true }
      state.seen.push(input)
      let initialLog = ''
      let ms = 0
      for (const prep of preparations) {
        try {
          if (!(await prep.needed(input))) continue
        } catch (cause) {
          return { ok: false, reason: `the preparation "${prep.label ?? prep.id}" could not decide whether it is needed: ${cause instanceof Error ? cause.message : String(cause)}` }
        }
        let result
        try {
          result = await prep.run(input)
        } catch (cause) {
          return { ok: false, reason: `the preparation "${prep.label ?? prep.id}" failed: ${cause instanceof Error ? cause.message : String(cause)}` }
        }
        if (!result.ok) {
          return {
            ok: false,
            reason: result.reason,
            ...(result.failure === undefined
              ? {}
              : { failure: { providerId: 'test#run', domain: 'run', ...result.failure, message: result.failure.message } }),
          }
        }
        if (result.initialLog !== undefined && result.initialLog !== '') {
          initialLog = initialLog === '' ? result.initialLog : `${initialLog}\n${result.initialLog}`
        }
        if (result.ms !== undefined) ms += result.ms
      }
      return { ok: true, ...(initialLog === '' ? {} : { initialLog }), ...(ms === 0 ? {} : { ms }) }
    },
  }
  return {
    get(name) {
      if (name === 'devtoolsLanguagePlatform') return platform
      if (name === 'devtoolsRoleGateway') return gateway
      return undefined
    },
    ...platform,
  }
}

/** 让准备网关感知构建端口（测试注入）。 */
export function setTestBuildPort(host, port) {
  host._testBuildPort = port
}

/** core 领域注册表（core 自动播种）。 */
export function coreRegistries() {
  const domain = new RunDomainRegistry()
  const anchors = new RunAnchorRegistry()
  return { domain, anchors, runAnchors: anchors }
}

/** 「装了 Java 插件」的领域注册表。 */
export function javaRegistries(extra = {}) {
  const { runTypes, vias, devLoop, withMaven = true } = extra
  const { domain, anchors } = coreRegistries()
  const hasDevLoop = !Object.prototype.hasOwnProperty.call(extra, 'devLoop') || devLoop !== undefined
  domain.register({
    id: 'java',
    runTypes: runTypes === undefined ? JAVA_RUN_TYPES : runTypes,
    vias: vias === undefined ? JAVA_VIAS : vias,
    ...(hasDevLoop
      ? {
          devLoops: [
            devLoop === undefined
              ? {
                  id: 'jvm',
                  label: 'JVM reload',
                  runTypes: ['spring-boot', 'java-application'],
                  strategies: ['hotswap', 'restart'],
                }
              : devLoop,
          ],
        }
      : {}),
  })
  if (withMaven) {
    domain.register({ id: 'build-maven', runTypes: MAVEN_RUN_TYPES, vias: MAVEN_VIAS })
  }
  return { domain, anchors, runAnchors: anchors }
}

/** 测试平台（语言识别 + test#run provider；只存在于 fixture）。 */
function fixturePlatform(host) {
  return {
    languageOf: (file) => {
      const lower = String(file).toLowerCase()
      if (lower.endsWith('.java')) return 'java'
      if (lower.endsWith('.py')) return 'python'
      if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'typescript'
      if (lower.endsWith('.vue')) return 'vue'
      if (lower.endsWith('.js')) return 'javascript'
      return undefined
    },
    providers: () => [],
    provider: (id) => {
      if (id !== 'test#run') return undefined
      const descriptor = {
        id: 'test#run',
        role: 'run',
        name: 'Test run provider',
        scope: 'workspace',
        capabilities: ['prepare', 'templates', 'resolveArgv'],
      }
      return { packId: 'test', descriptor, implementation: { role: 'run', capabilities: ['prepare', 'templates', 'resolveArgv'] } }
    },
    selectDebugAdapter: () => ({ kind: 'none' }),
  }
}

/** 造一份「装了 Java 语言插件」的运行领域查找面。 */
export function javaHost(extra = {}) {
  const { domain, anchors } = javaRegistries(extra)
  const host = new RunDomainHost({ domain, anchors, platform: () => fixturePlatform(host) })
  return withTestAliases(host, domain, anchors)
}


/** 只有 core 领域注册的查找面（= 没装 Java 插件）。 */
export function coreHost() {
  const { domain, anchors } = coreRegistries()
  const host = new RunDomainHost({ domain, anchors, platform: () => fixturePlatform(host) })
  return withTestAliases(host, domain, anchors)
}
