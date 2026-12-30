/**
 * Java 测试 provider（`java#test`）：Maven / Gradle Java 项目的 JUnit 5（及 JUnit 4
 * `@Test`）发现与运行。
 *
 * ## 边界
 *
 * - 进程只经宿主注入的 `ExecutionPort` 启动（`run` 用 `ctx.execution`，`RoleGateway.testRun`
 *   注入；直接调用时可回退到 `ports.execution`），本文件不 import `node:child_process`、
 *   不直接 spawn、不联网下载工具链。
 * - 文件只经 `WorkspaceReadPort`（`project.read`）读取：源码、构建标记文件、XML 报告。
 * - `discover` **不执行**任何构建工具或用户输入：它静态扫描 `**\/src/test/java` 下的
 *   `.java` 文件（JUnit 5 / JUnit 4 注解 + import 证据）。参数化 / 重复 / 动态用例只登记
 *   方法项，实际调用结果由 `run` 解析 XML 报告后补出（不虚构静态子项）。
 * - `run` 只支持 Maven（`pom.xml`，Surefire `target/surefire-reports/TEST-*.xml`）与
 *   Gradle（`build.gradle(.kts)` / `settings.gradle(.kts)`，`build/test-results/test/TEST-*.xml`）。
 *   多模块从根执行：Maven 用 `-pl` 之外的整 reactor + `-Dtest=… -DfailIfNoTests=false
 *   -Dsurefire.failIfNoSpecifiedTests=false`；Gradle 按模块目录推 `:module:cleanTest :module:test`
 *   （项目名 / `projectDir` 自定义不保证）。标准 `src/test/java` 之外的源码布局不支持。
 * - 过滤：Maven `-Dtest=<FQCN>[#<method>]`（Surefire 2.22+ 的类 / 方法过滤）；Gradle
 *   `--tests <fqcn>[.<method>]`。Gradle 的 `cleanTest test` 先清旧报告再跑；Maven 在构建
 *   于测试前失败（编译错误 / 无匹配用例等）时按输出证据丢弃可能残留的旧报告。
 * - 报告里的参数化 / 动态调用：
 *   - 报告名能匹配静态方法（`method(...)`、`method[n]`、`@DisplayName`）时，得到
 *     `<methodId>[n]`（n 为该报告内第 n 次出现；纯 `@Test` 方法用 `<methodId>`）；
 *   - Gradle 对参数化 / 重复用例只写显示名（如 `[1] 1`、`repetition 1 of 2`），整类运行
 *     无法静态归到具体方法时，产出报告派生 id `<suiteId>#report:<name>`（同名追加 `~2`…），
 *     不谎报归属；只选单个方法时归到该方法的 `[n]`；
 *   - 这些结果可能不在发现树里（UI 作为“其他结果”展示），`rerunFailed` 传回的 id
 *     （方法 id / `[n]` / 报告派生 id）都能重新解析成正确的构建过滤并复现。
 * - 未知 item id → 不启动任何进程，返回 `TestRunResult { status:'failed', failure:
 *   { domain:'test', code:'invalid-request' } }`（可读、无异常崩溃）。
 * - 工具级失败（无项目标记、无执行 / 工作区端口、执行器抛错、超时、取消、测试前构建失败、
 *   运行器崩溃、报告无结果等）走 `TestRunResult.failure` 或 `ProviderError`；**单测失败
 *   只体现为 `results[].status='failed'` + message，不填整体 `failure`**。
 *
 * ## 工具链 / 命令
 *
 * 不扫描 PATH、不下载工具链：
 * - Maven / Gradle 命令：test 设置 `mavenCommand` / `gradleCommand`（路径 / 安装目录 /
 *   bin 可执行文件 / wrapper 均可）→ 宿主已注册的 v2 toolchain provider（经
 *   `registerJavaV2` 注入的 `resolveToolchain`，沿用 Maven / Gradle 包自己的
 *   project → wrapper → global → installed 解析）→ 项目 wrapper（`mvnw` / `gradlew`）→
 *   裸命令 `mvn` / `gradle`（交给 ExecutionPort 的 PATH 环境解析，不自己扫盘）。
 * - JDK：test 设置 `jdkPath`（home / `bin/java` 归一）→ 注入的 `resolveJdk`（真实接线取
 *   Java 语言服务 `jdk` 运行时产物的 `inspect`：复用 jdtls 的手动 `jdkPath` / 托管
 *   Temurin 定位）；解析不到则不覆盖宿主环境（不读 `JAVA_HOME`，但 ExecutionPort 会把
 *   宿主 env 透传给子进程）。
 * - 解析到 JDK 时给子进程 env 写 `JAVA_HOME` 并把 `<home>/bin` 前置到 `PATH`。
 * - 设置 `offline` 默认 `false`：默认像普通 `mvn test` / `gradle test` 一样解析依赖，
 *   缺失的测试依赖（例如 Surefire 的 JUnit Platform provider）可由构建工具下载到
 *   项目默认缓存。需要禁网时显式设 `true`，Maven 加 `-o`、Gradle 加 `--offline`。
 *   Gradle wrapper 脚本自身首次拉发行包属于项目 wrapper 行为，provider 不代下载。
 *
 * ## 设置 / 端口懒取
 *
 * 与 Python test provider 同一模式：注册时只传 getter（`ports: () => platform.portsFor(id)`、
 * `settings: () => platform.settingsOf(id).value`），每次调用现取；非法字段回退默认值
 * （schema 报错经 `platform.settingsOf(...).issues` 暴露）。本模块不写盘、不访问网络。
 */
import type {
  ExecutionPort,
  ExecutionRequest,
  ExecutionResult,
  Location,
  ManifestProvider,
  ProviderCallContext,
  ProviderFailure,
  ProviderId,
  ProviderPorts,
  Range,
  SettingsSchema,
  TestDiscoverRequest,
  TestItem,
  TestProvider,
  TestResult,
  TestRunContext,
  TestRunRequest,
  TestRunResult,
  TestStatus,
  ToolchainResolveRequest,
  ToolchainResolved,
  WorkspaceReadPort,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  ProviderError,
  isProviderFailure,
  makeProviderId,
  manifestProviderDescriptor,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { windowsCommandArgv } from '@zhangzhian/dsh-ide-shared/subprocess'
import { JAVA_V2_MANIFEST, JAVA_V2_PACK_ID } from './manifest.js'
import { jdkHomeOf } from '../language-service/locate.js'
import {
  buildJavaTestItems,
  javaMethodId,
  javaMethodRangeOf,
  javaSuiteId,
  javaSuiteRangeOf,
  parseJavaTestSource,
  type JavaTestMethodSource,
  type JavaTestSuiteSource,
} from './test-source.js'
import {
  parseJunitXml,
  type ParsedJunitCase,
  type ParsedJunitSuite,
} from './test-reports.js'

/** manifest / canonical id 使用的包内 provider key。 */
export const JAVA_TEST_PROVIDER_LOCAL_ID = 'test'

/** 默认 Maven 可执行命令名（无 wrapper / 无配置时交给 ExecutionPort 的 PATH）。 */
export const JAVA_TEST_MAVEN_COMMAND = 'mvn'

/** 默认 Gradle 可执行命令名。 */
export const JAVA_TEST_GRADLE_COMMAND = 'gradle'

/** 默认单次测试执行超时（毫秒）。 */
export const JAVA_TEST_TIMEOUT_MS = 300_000

/** 输出尾 / 失败 logTail 保留的最大字符数。 */
export const JAVA_TEST_OUTPUT_TAIL_CHARS = 4_096

/** 发现阶段源码读取上限（防止异常目录树拖死 provider）。 */
export const JAVA_TEST_MAX_SCAN_DIRS = 2_500

/** 单个测试根下收集的 `.java` 文件上限。 */
export const JAVA_TEST_MAX_TEST_FILES = 4_000

/** 默认测试设置（与 `settings/test.schema.json` 逐字一致）。 */
export const DEFAULT_TEST_SETTINGS_SCHEMA: SettingsSchema = Object.freeze({
  type: 'object',
  title: 'Java tests',
  description:
    'Settings for the Java test provider. Maven/Gradle test runs are executed through the host execution port (process.exec); reports are read through the workspace port (project.read).',
  properties: {
    mavenCommand: {
      type: 'string',
      default: '',
      description:
        'Maven executable, install directory, bin/mvn path or wrapper path. Empty uses the host Maven toolchain provider (when registered), then the project mvnw wrapper, then "mvn" on the execution PATH.',
    },
    gradleCommand: {
      type: 'string',
      default: '',
      description:
        'Gradle executable, install directory, bin/gradle path or wrapper path. Empty uses the host Gradle toolchain provider (when registered), then the project gradlew wrapper, then "gradle" on the execution PATH.',
    },
    jdkPath: {
      type: 'string',
      default: '',
      description:
        'JDK home or bin/java path used as JAVA_HOME for test runs. Empty uses the Java language service JDK runtime artifact (managed Temurin or the configured jdtls jdkPath); when still unresolved the host environment is passed through.',
    },
    buildTool: {
      type: 'string',
      enum: ['auto', 'maven', 'gradle'],
      default: 'auto',
      description:
        'Which build tool to use when the workspace root has both poms and Gradle scripts. "auto" prefers Maven when pom.xml exists, otherwise Gradle.',
    },
    extraArgs: {
      type: 'array',
      items: { type: 'string' },
      default: [],
      description:
        'Extra CLI arguments inserted before Maven goals / Gradle tasks for both runs (for example ["-DskipITs"] or ["--info"]). Each entry is a separate argv element.',
    },
    offline: {
      type: 'boolean',
      default: false,
      description:
        'Allow Maven / Gradle to resolve and download missing test dependencies (default). Set true to pass -o / --offline and forbid dependency downloads.',
    },
    timeoutMs: {
      type: 'number',
      default: JAVA_TEST_TIMEOUT_MS,
      description:
        'Execution timeout in milliseconds. Non-positive, non-finite or non-numeric values are ignored at runtime.',
    },
  },
  i18n: {
      "zh": {
        "title": "Java 测试",
        "description": "配置 Java 测试使用的 Maven / Gradle 命令、JDK 和高级参数。",
        "properties": {
          "mavenCommand": {
            "title": "Maven 命令或路径",
            "description": "Maven 可执行文件、安装目录、bin/mvn 或 wrapper 路径。留空时依次查找宿主 Maven 工具链、项目 mvnw 和 PATH 中的 mvn。"
          },
          "gradleCommand": {
            "title": "Gradle 命令或路径",
            "description": "Gradle 可执行文件、安装目录、bin/gradle 或 wrapper 路径。留空时依次查找宿主 Gradle 工具链、项目 gradlew 和 PATH 中的 gradle。"
          },
          "jdkPath": {
            "title": "测试使用的 JDK",
            "description": "作为 JAVA_HOME 使用的 JDK 主目录或 bin/java 路径。留空时沿用 Java 语言服务的 JDK 运行时，仍无法解析时使用宿主环境。"
          },
          "buildTool": {
            "title": "构建工具",
            "description": "项目同时存在 pom.xml 与 Gradle 脚本时使用的构建工具。自动模式优先 Maven，没有 Maven 时使用 Gradle。",
            "enumLabels": {
              "auto": "自动",
              "maven": "Maven",
              "gradle": "Gradle"
            }
          },
          "extraArgs": {
            "title": "额外测试参数",
            "description": "同时追加到 Maven 目标 / Gradle 任务之前的额外命令行参数，例如 [\"-DskipITs\"] 或 [\"--info\"]。"
          },
          "offline": {
            "title": "离线运行",
            "description": "开启后使用 -o / --offline，禁止 Maven / Gradle 下载缺失的测试依赖；关闭时允许联网解析依赖。"
          },
          "timeoutMs": {
            "title": "测试超时（毫秒）",
            "description": "单次测试执行的超时时间（毫秒）；非正数或非法值在运行时忽略。"
          }
        }
      }
  },
  additionalProperties: false,
} satisfies SettingsSchema)

/** 端口来源：对象、同步 getter 或异步 getter（每次调用求值，注册后经 `platform.portsFor` 懒取）。 */
export type JavaTestPortsSource = ProviderPorts | (() => ProviderPorts | Promise<ProviderPorts>)

/** 设置来源：对象、同步 getter 或异步 getter（每次调用求值）。 */
export type JavaTestSettingsSource =
  | Readonly<Record<string, unknown>>
  | (() => Readonly<Record<string, unknown>> | Promise<Readonly<Record<string, unknown>>>)

/** 宿主工具链解析函数（真实接线调用已注册的 v2 toolchain provider 的 `resolve`）。 */
export type JavaTestToolchainResolver = (
  kind: 'maven' | 'gradle' | 'jdk',
  request: ToolchainResolveRequest,
  ctx: ProviderCallContext,
) => Promise<ToolchainResolved | undefined>

/** `createJavaTestProvider` 的选项。 */
export interface JavaTestProviderOptions {
  /** canonical id 前缀；默认 `java`（`java#test`）。 */
  readonly packId?: string | undefined
  /** 宿主端口 getter（注册函数传 `() => platform.portsFor(providerId)`）；省略 = `{}`。 */
  readonly ports?: JavaTestPortsSource | undefined
  /** 设置 getter（注册函数传 `() => platform.settingsOf(providerId).value`）；省略 = `{}`。 */
  readonly settings?: JavaTestSettingsSource | undefined
  /** 宿主平台标识（保留；行为不按平台分支，除 Windows 可执行文件名）。 */
  readonly platform?: string | undefined
  /** JDK 路径解析（真实接线复用 Java 语言服务 `jdk` 运行时产物 inspect）。 */
  readonly resolveJdk?:
    | ((input: {
        readonly root: string
        readonly env: Readonly<Record<string, string | undefined>>
      }) => Promise<string | undefined> | string | undefined)
    | undefined
  /** 宿主 Maven / Gradle / JDK 工具链解析（真实接线复用已注册 toolchain provider）。 */
  readonly resolveToolchain?: JavaTestToolchainResolver | undefined
  /** 默认覆盖（测试用；设置里的合法值优先）。 */
  readonly mavenCommand?: string | undefined
  readonly gradleCommand?: string | undefined
  readonly jdkPath?: string | undefined
  readonly extraArgs?: readonly string[] | undefined
  readonly offline?: boolean | undefined
  readonly timeoutMs?: number | undefined
}

// ─────────────────────────── 纯辅助 ───────────────────────────

interface JavaTestConfig {
  readonly mavenCommand: string
  readonly gradleCommand: string
  readonly jdkPath: string
  readonly buildTool: 'auto' | 'maven' | 'gradle'
  readonly extraArgs: readonly string[]
  readonly offline: boolean
  readonly timeoutMs: number
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function stringArrayOf(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  if (!value.every((item): item is string => typeof item === 'string')) return undefined
  return [...value]
}

function positiveTimeoutOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function booleanOf(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function buildToolOf(value: unknown): 'auto' | 'maven' | 'gradle' | undefined {
  return value === 'auto' || value === 'maven' || value === 'gradle' ? value : undefined
}

function makeFailure(
  providerId: ProviderId,
  domain: ProviderFailure['domain'],
  code: string,
  message: string,
  logTail?: string,
): ProviderFailure {
  return {
    providerId,
    domain,
    code,
    message,
    ...(logTail === undefined || logTail === '' ? {} : { logTail }),
  }
}

function withProviderId(error: ProviderError, providerId: ProviderId): ProviderError {
  if (error.failure.providerId !== undefined) return error
  return new ProviderError({ ...error.failure, providerId })
}

/** 合并 stdout / stderr（各自去掉尾部空白，非空才保留），按 stdout → stderr 排列。 */
function combineOutput(stdout: string, stderr: string): string {
  const parts: string[] = []
  const out = typeof stdout === 'string' ? stdout.trimEnd() : ''
  const err = typeof stderr === 'string' ? stderr.trimEnd() : ''
  if (out !== '') parts.push(out)
  if (err !== '') parts.push(err)
  return parts.join('\n')
}

/** 取文本最后 `limit` 个字符；空文本返回 undefined。 */
function tailText(text: string, limit: number): string | undefined {
  if (text === '') return undefined
  if (text.length <= limit) return text
  return text.slice(text.length - limit)
}

/** 失败消息里的简短输出摘要（保留末尾，压缩连续空行）。 */
function summaryTail(text: string, limit = 1_000): string {
  const trimmed = text.trim()
  if (trimmed === '') return ''
  const compact = trimmed.replace(/\n{3,}/gu, '\n\n')
  return compact.length <= limit ? compact : `…${compact.slice(compact.length - limit)}`
}

function posixPathOf(value: string): string {
  return value.replace(/\\/gu, '/')
}

function trimTrailingSlashes(value: string): string {
  let out = value
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1)
  return out
}

function joinPath(root: string, name: string): string {
  const base = root.replace(/[/\\]+$/u, '')
  return base === '' ? name : `${base}/${name}`
}

function stacklessFailureOf(error: unknown, providerId: ProviderId): ProviderFailure {
  if (error instanceof ProviderError) return { ...error.failure, providerId }
  if (isProviderFailure(error)) return { ...error, providerId }
  return makeFailure(providerId, 'test', 'execution-failed', `provider "${providerId}" could not run the test command: ${errorMessage(error)}`)
}

function cancelledRunResult(
  providerId: ProviderId,
  results: readonly TestResult[],
  durationMs: number | undefined,
  outputTail: string | undefined,
): TestRunResult {
  return {
    status: 'cancelled',
    results,
    cancelled: true,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(outputTail === undefined ? {} : { outputTail }),
    failure: makeFailure(providerId, 'test', 'cancelled', `Java test run for provider "${providerId}" was cancelled`, outputTail),
  }
}

function failedRunResult(
  providerId: ProviderId,
  code: string,
  message: string,
  extra: {
    readonly results?: readonly TestResult[]
    readonly durationMs?: number | undefined
    readonly outputTail?: string | undefined
    readonly domain?: ProviderFailure['domain']
  } = {},
): TestRunResult {
  return {
    status: 'failed',
    results: extra.results ?? [],
    ...(extra.durationMs === undefined ? {} : { durationMs: extra.durationMs }),
    ...(extra.outputTail === undefined ? {} : { outputTail: extra.outputTail }),
    failure: makeFailure(providerId, extra.domain ?? 'test', code, message, extra.outputTail),
  }
}

function throwIfAborted(signal: AbortSignal, providerId: ProviderId, what: string): void {
  if (signal.aborted) {
    throw new ProviderError(
      makeFailure(providerId, 'execution', 'cancelled', `Java test ${what} for provider "${providerId}" was cancelled`),
    )
  }
}

// ─────────────────────────── 设置 / 端口 / 描述符 ───────────────────────────

async function readSettings(
  source: JavaTestSettingsSource | undefined,
  providerId: ProviderId,
): Promise<Readonly<Record<string, unknown>>> {
  if (source === undefined) return {}
  try {
    const value: unknown = typeof source === 'function' ? await source() : source
    return isRecord(value) ? value : {}
  } catch (error) {
    throw new ProviderError({
      providerId,
      domain: 'settings',
      code: 'invalid-settings',
      message: `provider "${providerId}" could not read its settings: ${errorMessage(error)}`,
      ...(error instanceof Error ? { cause: error } : {}),
    })
  }
}

async function resolvePorts(
  source: JavaTestPortsSource | undefined,
  providerId: ProviderId,
): Promise<ProviderPorts> {
  if (source === undefined) return {}
  let value: unknown
  try {
    value = typeof source === 'function' ? await source() : source
  } catch (error) {
    throw new ProviderError({
      providerId,
      domain: 'permission',
      code: 'permission-denied',
      message: `provider "${providerId}" could not resolve its host ports: ${errorMessage(error)}`,
    })
  }
  return isRecord(value) ? (value as ProviderPorts) : {}
}

function resolveConfig(
  settings: Readonly<Record<string, unknown>>,
  options: JavaTestProviderOptions,
): JavaTestConfig {
  return {
    mavenCommand: nonEmptyString(settings['mavenCommand']) ?? nonEmptyString(options.mavenCommand) ?? '',
    gradleCommand: nonEmptyString(settings['gradleCommand']) ?? nonEmptyString(options.gradleCommand) ?? '',
    jdkPath: nonEmptyString(settings['jdkPath']) ?? nonEmptyString(options.jdkPath) ?? '',
    buildTool: buildToolOf(settings['buildTool']) ?? 'auto',
    extraArgs:
      stringArrayOf(settings['extraArgs']) ?? (options.extraArgs === undefined ? [] : [...options.extraArgs]),
    offline: booleanOf(settings['offline']) ?? options.offline ?? false,
    timeoutMs:
      positiveTimeoutOf(settings['timeoutMs']) ??
      positiveTimeoutOf(options.timeoutMs) ??
      JAVA_TEST_TIMEOUT_MS,
  }
}

function manifestTestEntry(): ManifestProvider {
  const entry = JAVA_V2_MANIFEST.providers?.find((provider) => provider.id === JAVA_TEST_PROVIDER_LOCAL_ID)
  if (entry === undefined) {
    throw new Error(`Java v2 manifest is missing provider "${JAVA_TEST_PROVIDER_LOCAL_ID}"`)
  }
  return entry
}

function testDescriptorBase(packId: string): {
  readonly id: ProviderId
  readonly name: string
  readonly capabilities: readonly string[]
  readonly availability: 'auto' | 'optIn'
} {
  const declared = manifestProviderDescriptor(JAVA_V2_MANIFEST, manifestTestEntry())
  if (declared.role !== 'test' || !('capabilities' in declared)) {
    throw new Error(`Java v2 manifest entry "${JAVA_TEST_PROVIDER_LOCAL_ID}" must declare role "test" with capabilities`)
  }
  return {
    id: makeProviderId(packId, JAVA_TEST_PROVIDER_LOCAL_ID),
    name: declared.name,
    capabilities: [...declared.capabilities],
    availability: declared.availability ?? 'auto',
  }
}

async function requireWorkspace(
  options: JavaTestProviderOptions,
  providerId: ProviderId,
): Promise<WorkspaceReadPort> {
  const ports = await resolvePorts(options.ports, providerId)
  if (ports.workspace === undefined) {
    throw new ProviderError(
      makeFailure(
        providerId,
        'permission',
        'permission-denied',
        `provider "${providerId}" cannot access Java test sources or reports: the workspace port is unavailable ("project.read" is not granted to this provider or the host did not inject a workspace port)`,
      ),
    )
  }
  return ports.workspace
}

// ─────────────────────────── 项目检测 / 源码扫描 ───────────────────────────

type JavaBuildTool = 'maven' | 'gradle'

const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'target',
  'build',
  'out',
  'dist',
  '.gradle',
  '.idea',
  '.vscode',
  '.mvn',
  '.settings',
  'bin',
  'obj',
  'coverage',
  '.dsh',
  '.cache',
  '.next',
  '__pycache__',
])

const MAVEN_MARKERS = ['pom.xml'] as const
const GRADLE_MARKERS = ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'] as const

async function existsSafe(workspace: WorkspaceReadPort, uri: string, root: string): Promise<boolean> {
  try {
    return await workspace.exists(uri, root)
  } catch {
    return false
  }
}

async function listSafe(
  workspace: WorkspaceReadPort,
  uri: string,
  root: string,
): Promise<readonly { readonly uri: string; readonly name: string; readonly kind: string }[]> {
  try {
    return await workspace.list(uri, root)
  } catch {
    return []
  }
}

/** 检测工作区根的构建工具（Maven 优先于 Gradle；`buildTool` 设置可消歧）。 */
async function detectBuildTool(
  workspace: WorkspaceReadPort,
  root: string,
  config: JavaTestConfig,
): Promise<JavaBuildTool | undefined> {
  const hasMaven = await existsSafe(workspace, MAVEN_MARKERS[0], root)
  let hasGradle = false
  if (!hasMaven || config.buildTool === 'gradle') {
    for (const marker of GRADLE_MARKERS) {
      if (await existsSafe(workspace, marker, root)) {
        hasGradle = true
        break
      }
    }
  }
  if (config.buildTool === 'gradle') return hasGradle ? 'gradle' : undefined
  if (config.buildTool === 'maven') return hasMaven ? 'maven' : undefined
  if (hasMaven) return 'maven'
  return hasGradle ? 'gradle' : undefined
}

function joinUri(parent: string, name: string): string {
  return parent === '' ? name : `${parent}/${name}`
}

/**
 * 规范化 `request.uri`：返回 undefined（不过滤）、相对路径或 null（越界 / 非法）。
 */
function normalizeUriFilter(uri: unknown, root: string): string | undefined | null {
  if (typeof uri !== 'string') return undefined
  let value = uri.trim().replaceAll('\\', '/')
  if (value === '') return undefined
  while (value.startsWith('./')) value = value.slice(2)
  const rootNorm = trimTrailingSlashes(posixPathOf(root))
  if (value.startsWith('/') || /^[A-Za-z]:\//u.test(value)) {
    if (rootNorm !== '' && (value === rootNorm || value.startsWith(`${rootNorm}/`))) {
      value = value === rootNorm ? '' : value.slice(rootNorm.length + 1)
    } else {
      return null
    }
  }
  value = value.replace(/\/+$/u, '')
  if (value.split('/').some((segment) => segment === '..')) return null
  if (value === '' || value === '.') return undefined
  return value
}

/** 找到 `**\/src/test/java` 测试根与其中的 `.java` 文件（只读工作区端口）。 */
async function collectJavaTestFiles(
  workspace: WorkspaceReadPort,
  root: string,
  filter: string | undefined,
  signal: AbortSignal,
): Promise<readonly string[]> {
  const sourceRoots: string[] = []
  const queue: { readonly uri: string; readonly depth: number }[] = [{ uri: '', depth: 0 }]
  let visited = 0
  while (queue.length > 0) {
    if (signal.aborted) return []
    const current = queue.shift()!
    visited += 1
    if (visited > JAVA_TEST_MAX_SCAN_DIRS) break
    const entries = await listSafe(workspace, current.uri, root)
    for (const entry of entries) {
      if (entry.kind !== 'directory') continue
      const uri = joinUri(current.uri, entry.name)
      if (uri === 'src/test/java' || uri.endsWith('/src/test/java')) {
        sourceRoots.push(uri)
        continue
      }
      if (SKIPPED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
      if (current.depth >= 10) continue
      queue.push({ uri, depth: current.depth + 1 })
    }
  }
  sourceRoots.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  const files: string[] = []
  const seen = new Set<string>()
  for (const sourceRoot of sourceRoots) {
    if (signal.aborted) return []
    const stack: string[] = [sourceRoot]
    while (stack.length > 0) {
      if (signal.aborted) return []
      if (files.length >= JAVA_TEST_MAX_TEST_FILES) break
      const dir = stack.pop()!
      const entries = await listSafe(workspace, dir, root)
      const directories: string[] = []
      for (const entry of entries) {
        if (entry.kind === 'directory') {
          directories.push(joinUri(dir, entry.name))
        } else if (entry.kind === 'file' && entry.name.endsWith('.java')) {
          const uri = joinUri(dir, entry.name)
          if (filter !== undefined && uri !== filter && !uri.startsWith(`${filter}/`)) continue
          if (!seen.has(uri)) {
            seen.add(uri)
            files.push(uri)
          }
        }
      }
      directories.sort((left, right) => (left < right ? 1 : left > right ? -1 : 0))
      for (const directory of directories) stack.push(directory)
    }
  }
  files.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  return files
}

/** 路径是否位于某个 `**\/src/test/java` 测试根之下。 */
function isUnderJavaTestRoot(uri: string): boolean {
  return uri.startsWith('src/test/java/') || uri.includes('/src/test/java/')
}

/**
 * 文件级 uri 是否值得进入发现流程：测试根下的路径直接放行（`.java` 文件会只读它
 * 自己）；其它路径若 `list` 为空（普通文件 / 不存在），直接判定与测试无关。
 */
async function filterMayContainJavaTests(
  workspace: WorkspaceReadPort,
  root: string,
  filter: string,
): Promise<boolean> {
  if (isUnderJavaTestRoot(filter)) return true
  return (await listSafe(workspace, filter, root)).length > 0
}

function sortSuites(suites: readonly JavaTestSuiteSource[]): readonly JavaTestSuiteSource[] {
  return [...suites].sort((left, right) => {
    if (left.uri !== right.uri) return left.uri < right.uri ? -1 : 1
    if (left.line !== right.line) return left.line - right.line
    return left.fqcn < right.fqcn ? -1 : left.fqcn > right.fqcn ? 1 : 0
  })
}

/** 静态发现（不执行任何进程）；`uri` 可选收窄到一个文件或目录前缀。 */
async function discoverSuites(
  workspace: WorkspaceReadPort,
  root: string,
  config: JavaTestConfig,
  ctx: ProviderCallContext,
  uri: unknown,
): Promise<readonly JavaTestSuiteSource[]> {
  const filter = normalizeUriFilter(uri, root)
  if (filter === null) return []
  if (filter !== undefined && !(await filterMayContainJavaTests(workspace, root, filter))) {
    // 普通源码（`src/main/java/...`）或其它非测试文件：不读文件、不扫描测试树。
    return []
  }
  const tool = await detectBuildTool(workspace, root, config)
  if (tool === undefined) return []
  if (filter !== undefined && filter.endsWith('.java')) {
    if (!(await existsSafe(workspace, filter, root))) return []
    const text = await workspace.readFile(filter, root)
    if (text === undefined) return []
    throwIfAborted(ctx.signal, ctx.providerId, 'discovery')
    return parseJavaTestSource({ uri: filter, text })
  }
  const files = await collectJavaTestFiles(workspace, root, filter, ctx.signal)
  const suites: JavaTestSuiteSource[] = []
  for (const uri of files) {
    throwIfAborted(ctx.signal, ctx.providerId, 'discovery')
    const text = await workspace.readFile(uri, root)
    if (text === undefined) continue
    suites.push(...parseJavaTestSource({ uri, text }))
  }
  return sortSuites(suites)
}

// ─────────────────────────── 选择解析（ids → 运行目标） ───────────────────────────

interface MethodSelection {
  /** `undefined` = 整个方法（全部调用）；集合 = 只看这些调用（报告内第 n 次）。 */
  readonly invocations?: ReadonlySet<number>
}

interface SuiteSelection {
  readonly suite: JavaTestSuiteSource
  readonly selection: {
    all: boolean
    readonly methods: Map<string, MethodSelection>
    readonly reportIds: Set<string>
  }
}

interface ResolvedSelection {
  readonly ok: true
  /** `request.items` 为空 = 运行全部（构建工具无需 per-suite 过滤）。 */
  readonly all: boolean
  readonly selections: readonly SuiteSelection[]
  readonly byFqcn: ReadonlyMap<string, SuiteSelection>
  readonly allowAllReportSuites: boolean
}

interface SelectionError {
  readonly ok: false
  readonly message: string
}

interface MethodIndexEntry {
  readonly suite: JavaTestSuiteSource
  readonly suiteId: string
  readonly method: JavaTestMethodSource
  readonly methodId: string
  readonly range: Range
}

function selectSuite(selections: Map<string, SuiteSelection>, suite: JavaTestSuiteSource): SuiteSelection {
  const existing = selections.get(suite.fqcn)
  if (existing !== undefined) return existing
  const created: SuiteSelection = {
    suite,
    selection: { all: false, methods: new Map(), reportIds: new Set() },
  }
  selections.set(suite.fqcn, created)
  return created
}

/**
 * 把 `request.items` 解析成按 suite 归并的选择。支持：
 * - suite id `<uri>#<fqcn>`；
 * - 文件别名 `<uri>`（该源码文件里的全部 suite）；
 * - 方法 id `<suiteId>#<method>`；
 * - 调用 id `<methodId>[n]`（仅非纯 `@Test` 方法；重跑单次参数化 / 重复 / 动态调用）；
 * - 报告派生 id `<suiteId>#report:...`（重跑报告补出的用例）。
 * 未知 / 空 id → 可读错误（不启动任何进程）。
 */
function resolveSelection(
  suites: readonly JavaTestSuiteSource[],
  items: unknown,
  providerId: ProviderId,
): ResolvedSelection | SelectionError {
  const rawItems: readonly unknown[] = Array.isArray(items) ? items : []
  const normalized: string[] = []
  for (const item of rawItems) {
    if (typeof item !== 'string') {
      return { ok: false, message: 'test item ids must be strings (pass ids returned by discover, or [] to run all tests)' }
    }
    const trimmed = item.trim()
    if (trimmed === '') {
      return { ok: false, message: 'test item ids must be non-empty (pass ids returned by discover, or [] to run all tests)' }
    }
    normalized.push(item)
  }
  if (normalized.length === 0) {
    const selections = new Map<string, SuiteSelection>()
    for (const suite of suites) {
      const selected = selectSuite(selections, suite)
      selected.selection.all = true
    }
    return {
      ok: true,
      all: true,
      selections: [...selections.values()],
      byFqcn: selections,
      allowAllReportSuites: suites.length === 0,
    }
  }

  const byFqcn = new Map<string, SuiteSelection>()
  const suiteById = new Map<string, JavaTestSuiteSource>()
  const suitesByUri = new Map<string, JavaTestSuiteSource[]>()
  const methodsById = new Map<string, MethodIndexEntry>()
  const methodsBySuite = new Map<string, Map<string, MethodIndexEntry>>()
  for (const suite of suites) {
    const suiteId = javaSuiteId(suite.uri, suite.fqcn)
    suiteById.set(suiteId, suite)
    const list = suitesByUri.get(suite.uri)
    if (list === undefined) suitesByUri.set(suite.uri, [suite])
    else list.push(suite)
    for (const method of suite.methods) {
      const methodId = javaMethodId(suiteId, method.name)
      const entry: MethodIndexEntry = {
        suite,
        suiteId,
        method,
        methodId,
        range: javaMethodRangeOf(method),
      }
      methodsById.set(methodId, entry)
      let suiteMethods = methodsBySuite.get(suiteId)
      if (suiteMethods === undefined) {
        suiteMethods = new Map()
        methodsBySuite.set(suiteId, suiteMethods)
      }
      suiteMethods.set(method.name, entry)
    }
  }

  const unknown: string[] = []
  const invocationPattern = /^(.*)\[(\d+)\]$/u
  for (const item of normalized) {
    const suite = suiteById.get(item)
    if (suite !== undefined) {
      const selected = selectSuite(byFqcn, suite)
      selected.selection.all = true
      continue
    }
    const fileSuites = suitesByUri.get(item)
    if (fileSuites !== undefined) {
      for (const fileSuite of fileSuites) {
        const selected = selectSuite(byFqcn, fileSuite)
        selected.selection.all = true
      }
      continue
    }
    const method = methodsById.get(item)
    if (method !== undefined) {
      const selected = selectSuite(byFqcn, method.suite)
      const existing = selected.selection.methods.get(method.method.name)
      if (existing === undefined || existing.invocations !== undefined) {
        selected.selection.methods.set(method.method.name, {})
      }
      continue
    }
    const invocation = invocationPattern.exec(item)
    if (invocation?.[1] !== undefined && invocation[2] !== undefined) {
      const methodEntry = methodsById.get(invocation[1])
      const ordinal = Number(invocation[2])
      if (methodEntry !== undefined && methodEntry.method.kind !== 'plain' && Number.isSafeInteger(ordinal) && ordinal >= 1) {
        const selected = selectSuite(byFqcn, methodEntry.suite)
        const existing = selected.selection.methods.get(methodEntry.method.name)
        if (existing === undefined) {
          selected.selection.methods.set(methodEntry.method.name, { invocations: new Set([ordinal]) })
        } else if (existing.invocations !== undefined && !existing.invocations.has(ordinal)) {
          const merged = new Set(existing.invocations)
          merged.add(ordinal)
          selected.selection.methods.set(methodEntry.method.name, { invocations: merged })
        }
        continue
      }
    }
    let matchedReport = false
    for (const suite of suites) {
      const suiteId = javaSuiteId(suite.uri, suite.fqcn)
      if (item.startsWith(`${suiteId}#report:`)) {
        const selected = selectSuite(byFqcn, suite)
        selected.selection.reportIds.add(item)
        matchedReport = true
        break
      }
    }
    if (matchedReport) continue
    unknown.push(item)
  }

  if (unknown.length > 0) {
    const shown = unknown.slice(0, 5).map((id) => JSON.stringify(id)).join(', ')
    const more = unknown.length > 5 ? ` (+${String(unknown.length - 5)} more)` : ''
    return {
      ok: false,
      message:
        `provider "${providerId}" does not recognise test item id(s) ${shown}${more}; ` +
        'pass ids returned by discover (suite id, method id, invocation id, report id or source file uri), or an empty items array to run all discovered tests',
    }
  }
  return { ok: true, all: false, selections: [...byFqcn.values()], byFqcn, allowAllReportSuites: false }
}

// ─────────────────────────── 工具链 / 命令解析 ───────────────────────────

/** 配置值 → 可执行文件（沿用 Maven / Gradle 包 `*ExecutableFrom` 的归一规则）。 */
function executableFrom(kind: 'maven' | 'gradle', raw: string, platform: string): string {
  const value = raw.trim()
  if (value === '' || !/[/\\]/u.test(value)) return value
  const trimmed = value.replace(/[/\\]+$/u, '')
  const slash = trimmed.replaceAll('\\', '/')
  const windows = platform === 'win32'
  if (kind === 'maven') {
    if (/[/\\]mvnw(?:\.cmd)?$/iu.test(trimmed)) return trimmed
    if (/[/\\]mvn(?:\.cmd|\.bat|\.exe)?$/iu.test(trimmed)) return trimmed
    return `${slash}/bin/mvn${windows ? '.cmd' : ''}`
  }
  if (/[/\\]gradlew(?:\.(?:bat|cmd))?$/iu.test(trimmed)) return trimmed
  if (/[/\\]bin[/\\]gradle(?:\.(?:bat|cmd|exe))?$/iu.test(trimmed)) return trimmed
  if (/[/\\]gradle(?:\.(?:bat|cmd|exe))?$/iu.test(trimmed)) return trimmed
  return `${slash}/bin/gradle${windows ? '.bat' : ''}`
}

function wrapperNameOf(kind: 'maven' | 'gradle', platform: string): string {
  if (kind === 'maven') return platform === 'win32' ? 'mvnw.cmd' : 'mvnw'
  return platform === 'win32' ? 'gradlew.bat' : 'gradlew'
}

function toolLabelOf(tool: JavaBuildTool): string {
  return tool === 'maven' ? 'Maven' : 'Gradle'
}

interface ResolvedToolCommand {
  readonly command: string
  readonly env: Readonly<Record<string, string>>
}

async function resolveBuildToolCommand(
  tool: JavaBuildTool,
  config: JavaTestConfig,
  workspace: WorkspaceReadPort,
  ctx: ProviderCallContext,
  options: JavaTestProviderOptions,
  platform: string,
): Promise<ResolvedToolCommand> {
  const configured = tool === 'maven' ? config.mavenCommand : config.gradleCommand
  const defaultCommand = tool === 'maven' ? JAVA_TEST_MAVEN_COMMAND : JAVA_TEST_GRADLE_COMMAND

  // 1) 配置 / 宿主工具链 provider（沿用 Maven / Gradle 包自己的解析链与路径归一）。
  if (options.resolveToolchain !== undefined) {
    const request: ToolchainResolveRequest = {
      root: ctx.root,
      platform,
      env: process.env,
      ...(configured === ''
        ? {}
        : { project: { toolchain: { [tool]: configured } } }),
    }
    try {
      const resolved = await options.resolveToolchain(tool, request, ctx)
      const path = resolved?.path?.trim() ?? ''
      if (path !== '') {
        return {
          command: path,
          env: isRecord(resolved?.env)
            ? Object.fromEntries(
                Object.entries(resolved.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
              )
            : {},
        }
      }
    } catch (error) {
      ctx.log('warn', `java#test: host ${tool} toolchain resolution failed: ${errorMessage(error)}`)
    }
  }

  // 2) 显式设置（没有宿主解析器 / 宿主没给出结果时自己归一）。
  if (configured !== '') {
    return { command: executableFrom(tool, configured, platform), env: {} }
  }

  // 3) 项目 wrapper（工作区事实，不扫描 PATH）。
  const wrapper = wrapperNameOf(tool, platform)
  if (await existsSafe(workspace, wrapper, ctx.root)) {
    return { command: joinPath(ctx.root, wrapper), env: {} }
  }

  // 4) 裸命令名，交给 ExecutionPort 的 PATH 环境解析（不自己扫盘）。
  return { command: defaultCommand, env: {} }
}

async function resolveJdkHome(
  config: JavaTestConfig,
  options: JavaTestProviderOptions,
  root: string,
  ctx: ProviderCallContext,
): Promise<string | undefined> {
  if (config.jdkPath !== '') {
    const home = jdkHomeOf(config.jdkPath)
    return home === '' ? undefined : home
  }
  if (options.resolveJdk !== undefined) {
    try {
      const found = await options.resolveJdk({ root, env: process.env })
      if (typeof found === 'string' && found.trim() !== '') {
        const home = jdkHomeOf(found.trim())
        if (home !== '') return home
      }
    } catch (error) {
      ctx.log('warn', `java#test: JDK lookup failed: ${errorMessage(error)}`)
    }
  }
  return undefined
}

function executionEnvOf(
  platform: string,
  toolchainEnv: Readonly<Record<string, string>>,
  jdkHome: string | undefined,
): Readonly<Record<string, string>> | undefined {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(toolchainEnv)) {
    if (typeof value === 'string') env[key] = value
  }
  if (jdkHome !== undefined) {
    env.JAVA_HOME = jdkHome
    const bin = `${jdkHome.replace(/[/\\]+$/u, '')}${platform === 'win32' ? '\\bin' : '/bin'}`
    const separator = platform === 'win32' ? ';' : ':'
    const basePath = env.PATH ?? env.Path ?? process.env.PATH ?? process.env.Path ?? ''
    const pathValue = basePath === '' ? bin : `${bin}${separator}${basePath}`
    env.PATH = pathValue
    if (process.env.Path !== undefined || env.Path !== undefined) env.Path = pathValue
  }
  return Object.keys(env).length === 0 ? undefined : env
}

// ─────────────────────────── 运行计划 ───────────────────────────

/** 源码 uri → 模块目录（`app/src/test/java/...` → `app`；根模块 → ``）。 */
function moduleDirOf(uri: string): string {
  const marker = '/src/test/java/'
  const index = uri.lastIndexOf(marker)
  if (index === -1) return ''
  return uri.slice(0, index)
}

function classFilterOf(suite: JavaTestSuiteSource): string {
  return suite.fqcn
}

interface RunPlan {
  readonly args: readonly string[]
  readonly moduleDirs: readonly string[]
}

/** 构建运行计划所需的最小选择面（`SuiteSelection` 与测试构造的只读选择都满足）。 */
interface PlanSelection {
  readonly suite: JavaTestSuiteSource
  readonly selection: {
    readonly all: boolean
    readonly methods: ReadonlyMap<string, MethodSelection>
    readonly reportIds: ReadonlySet<string>
  }
}

function planMaven(
  selections: readonly PlanSelection[],
  config: JavaTestConfig,
  runAll = false,
): RunPlan {
  const patterns: string[] = []
  const seen = new Set<string>()
  const pushPattern = (pattern: string): void => {
    if (runAll) return
    if (seen.has(pattern)) return
    seen.add(pattern)
    patterns.push(pattern)
  }
  for (const { suite, selection } of selections) {
    if (runAll) break
    const runWholeClass =
      selection.all || selection.reportIds.size > 0 || selection.methods.size === 0
    if (runWholeClass) {
      pushPattern(classFilterOf(suite))
      continue
    }
    for (const methodName of selection.methods.keys()) {
      pushPattern(`${classFilterOf(suite)}#${methodName}`)
    }
  }
  const args: string[] = []
  if (config.offline) args.push('-o')
  args.push('-B')
  args.push(...config.extraArgs)
  if (patterns.length > 0) {
    args.push(`-Dtest=${patterns.join(',')}`)
    args.push('-DfailIfNoTests=false')
    args.push('-Dsurefire.failIfNoSpecifiedTests=false')
  }
  args.push('test')
  const modules = [...new Set(selections.map(({ suite }) => moduleDirOf(suite.uri)))].sort()
  return { args, moduleDirs: modules }
}

function planGradle(
  selections: readonly PlanSelection[],
  config: JavaTestConfig,
  runAll = false,
): RunPlan {
  const args: string[] = ['--console=plain']
  if (config.offline) args.push('--offline')
  args.push('--no-daemon')
  args.push(...config.extraArgs)
  const modules = [...new Set(selections.map(({ suite }) => moduleDirOf(suite.uri)))].sort()
  if (runAll || selections.length === 0) {
    // 运行全部：不加任务路径，让 Gradle 从根对全部工程执行 cleanTest / test。
    args.push('cleanTest', 'test')
  } else {
    for (const module of modules) {
      const taskPrefix = module === '' ? ':' : `:${module.replaceAll('/', ':')}:`
      args.push(`${taskPrefix}cleanTest`, `${taskPrefix}test`)
    }
  }
  for (const { suite, selection } of selections) {
    if (runAll) break
    const runWholeClass =
      selection.all || selection.reportIds.size > 0 || selection.methods.size === 0
    if (runWholeClass) {
      args.push('--tests', classFilterOf(suite))
      continue
    }
    for (const methodName of selection.methods.keys()) {
      args.push('--tests', `${classFilterOf(suite)}.${methodName}`)
    }
  }
  return { args, moduleDirs: modules }
}

// ─────────────────────────── 报告读取 / 用例映射 ───────────────────────────

interface LoadedReports {
  readonly suites: readonly ParsedJunitSuite[]
  readonly files: readonly string[]
}

function reportDirOf(tool: JavaBuildTool, moduleDir: string): string {
  const prefix = moduleDir === '' ? '' : `${moduleDir}/`
  return tool === 'maven' ? `${prefix}target/surefire-reports` : `${prefix}build/test-results/test`
}

async function moduleDirsForAllReport(
  tool: JavaBuildTool,
  workspace: WorkspaceReadPort,
  root: string,
  suites: readonly JavaTestSuiteSource[],
): Promise<readonly string[]> {
  const dirs = new Set<string>([''])
  for (const suite of suites) dirs.add(moduleDirOf(suite.uri))
  const entries = await listSafe(workspace, '', root)
  for (const entry of entries) {
    if (entry.kind !== 'directory' || SKIPPED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
    const marker = tool === 'maven' ? 'pom.xml' : 'build.gradle'
    const alternative = tool === 'maven' ? undefined : 'build.gradle.kts'
    if ((await existsSafe(workspace, `${entry.name}/${marker}`, root)) || (alternative !== undefined && (await existsSafe(workspace, `${entry.name}/${alternative}`, root)))) {
      dirs.add(entry.name)
    }
  }
  return [...dirs].sort()
}

async function readReports(
  workspace: WorkspaceReadPort,
  root: string,
  tool: JavaBuildTool,
  moduleDirs: readonly string[],
  signal: AbortSignal,
  log: (level: 'debug' | 'info' | 'warn', message: string) => void,
): Promise<LoadedReports> {
  const directories = [...new Set(moduleDirs.map((module) => reportDirOf(tool, module)))]
  const suites: ParsedJunitSuite[] = []
  const files: string[] = []
  for (const directory of directories) {
    if (signal.aborted) break
    const entries = await listSafe(workspace, directory, root)
    const names = entries
      .filter((entry) => entry.kind === 'file' && /^TEST-.*\.xml$/u.test(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    for (const name of names) {
      if (signal.aborted) break
      const uri = `${directory}/${name}`
      let text: string | undefined
      try {
        text = await workspace.readFile(uri, root)
      } catch (error) {
        log('warn', `java#test: could not read report ${uri}: ${errorMessage(error)}`)
        continue
      }
      if (text === undefined) continue
      files.push(uri)
      try {
        suites.push(...parseJunitXml(text))
      } catch (error) {
        log('warn', `java#test: could not parse report ${uri}: ${errorMessage(error)}`)
      }
    }
  }
  return { suites, files }
}

interface TestSuiteIndex {
  readonly suite: JavaTestSuiteSource | undefined
  readonly suiteId: string
  readonly fqcn: string
  readonly uri: string | undefined
  readonly suiteRange: Range | undefined
  readonly methods: ReadonlyMap<string, JavaTestMethodSource>
  readonly methodsByDisplayName: ReadonlyMap<string, readonly JavaTestMethodSource[]>
}

function suiteIndexOf(suite: JavaTestSuiteSource): TestSuiteIndex {
  const byDisplayName = new Map<string, JavaTestMethodSource[]>()
  for (const method of suite.methods) {
    if (method.displayName !== undefined) {
      const list = byDisplayName.get(method.displayName)
      if (list === undefined) byDisplayName.set(method.displayName, [method])
      else list.push(method)
    }
  }
  return {
    suite,
    suiteId: suite.uri === '' ? suite.fqcn : javaSuiteId(suite.uri, suite.fqcn),
    fqcn: suite.fqcn,
    uri: suite.uri === '' ? undefined : suite.uri,
    suiteRange: suite.uri === '' ? undefined : javaSuiteRangeOf(suite),
    methods: new Map(suite.methods.map((method) => [method.name, method] as const)),
    methodsByDisplayName: byDisplayName,
  }
}

interface SuiteMappingState {
  readonly index: TestSuiteIndex
  readonly methodCounters: Map<string, number>
  readonly reportIdCounts: Map<string, number>
}

interface MappedResult {
  readonly suiteKey: string
  readonly result: TestResult
  readonly methodName: string | undefined
  readonly invocation: number | undefined
  readonly suiteLevel: boolean
  readonly reportId: string | undefined
}

function locationOf(index: TestSuiteIndex, method: JavaTestMethodSource | undefined): Location | undefined {
  if (index.uri === undefined) return undefined
  const range = method === undefined ? index.suiteRange : javaMethodRangeOf(method)
  if (range === undefined) return undefined
  return { uri: index.uri, range }
}

function nextInvocation(state: SuiteMappingState, methodName: string): number {
  const next = (state.methodCounters.get(methodName) ?? 0) + 1
  state.methodCounters.set(methodName, next)
  return next
}

function isClassLevelName(index: TestSuiteIndex, name: string): boolean {
  if (name === '' ) return false
  if (name === index.fqcn) return true
  const dotted = index.fqcn.replaceAll('$', '.')
  if (name === dotted) return true
  const last = dotted.slice(dotted.lastIndexOf('.') + 1)
  if (name === last) return true
  const packageName = index.fqcn.includes('.') ? index.fqcn.slice(0, index.fqcn.lastIndexOf('.')) : ''
  if (packageName !== '' && name === `${packageName}.${last}`) return true
  if (/^(?:initializationError|classMethod|executionError|testClass)/u.test(name)) return true
  return false
}

/**
 * 把一条报告用例映射成 `TestResult`（含 id / location / message）。
 *
 * 归属优先级：直接方法名 / `method()` / `@DisplayName` → 带方法名前缀的调用名
 * （`method(...)[n]`）→ 单方法选择时归到该方法的第 n 次调用 → 类级失败 → 报告派生 id。
 */
function mapReportCase(
  state: SuiteMappingState,
  parsed: ParsedJunitCase,
  forcedMethodName: string | undefined,
): MappedResult {
  const index = state.index
  const name = parsed.name.trim()
  let method: JavaTestMethodSource | undefined
  let invocation: number | undefined
  let id: string | undefined
  let suiteLevel = false
  let reportId: string | undefined

  const direct = name !== '' ? index.methods.get(name) : undefined
  if (direct !== undefined) {
    if (direct.kind === 'plain') {
      method = direct
      id = javaMethodId(index.suiteId, direct.name)
    } else {
      method = direct
      invocation = nextInvocation(state, direct.name)
      id = `${javaMethodId(index.suiteId, direct.name)}[${String(invocation)}]`
    }
  }
  if (id === undefined && name !== '') {
    const parenEmpty = /^(.+?)\(\)$/u.exec(name)
    if (parenEmpty?.[1] !== undefined) {
      const candidate = index.methods.get(parenEmpty[1])
      if (candidate !== undefined && candidate.kind === 'plain') {
        method = candidate
        id = javaMethodId(index.suiteId, candidate.name)
      }
    }
  }
  if (id === undefined && name !== '') {
    const displays = index.methodsByDisplayName.get(name)
    if (displays !== undefined && displays.length > 0) {
      const candidate = displays[0]!
      method = candidate
      if (candidate.kind === 'plain') {
        id = javaMethodId(index.suiteId, candidate.name)
      } else {
        invocation = nextInvocation(state, candidate.name)
        id = `${javaMethodId(index.suiteId, candidate.name)}[${String(invocation)}]`
      }
    }
  }
  if (id === undefined && name !== '') {
    // 报告名以方法名开头（Surefire 参数化 / 重复调用常带签名）：`param(int)[1]`。
    for (const candidate of index.methods.values()) {
      if (candidate.kind === 'plain') continue
      if (
        name.startsWith(`${candidate.name}(`) ||
        name.startsWith(`${candidate.name}[`) ||
        name.startsWith(`${candidate.name} `)
      ) {
        method = candidate
        invocation = nextInvocation(state, candidate.name)
        id = `${javaMethodId(index.suiteId, candidate.name)}[${String(invocation)}]`
        break
      }
    }
  }
  if (id === undefined && forcedMethodName !== undefined) {
    const candidate = index.methods.get(forcedMethodName)
    if (candidate !== undefined) {
      method = candidate
      if (candidate.kind === 'plain') {
        id = javaMethodId(index.suiteId, candidate.name)
      } else {
        invocation = nextInvocation(state, candidate.name)
        id = `${javaMethodId(index.suiteId, candidate.name)}[${String(invocation)}]`
      }
    }
  }
  if (id === undefined && isClassLevelName(index, name)) {
    method = undefined
    suiteLevel = true
    if (!state.reportIdCounts.has(`${index.suiteId}#suite`)) {
      state.reportIdCounts.set(`${index.suiteId}#suite`, 1)
      id = index.suiteId
    } else {
      id = `${index.suiteId}#report:${name === '' ? 'suite' : name}`
      reportId = id
    }
  }
  if (id === undefined) {
    const base = `${index.suiteId}#report:${name === '' ? '(unnamed)' : name}`
    const count = (state.reportIdCounts.get(base) ?? 0) + 1
    state.reportIdCounts.set(base, count)
    id = count === 1 ? base : `${base}~${String(count)}`
    reportId = id
  }

  const result: TestResult = {
    id,
    status: parsed.status,
    ...(parsed.durationMs === undefined ? {} : { durationMs: parsed.durationMs }),
    ...(parsed.message === undefined || parsed.message === '' ? {} : { message: parsed.message }),
    ...(parsed.outputTail === undefined || parsed.outputTail === '' ? {} : { outputTail: parsed.outputTail }),
    ...((): { readonly location?: Location } => {
      const location = locationOf(index, method)
      return location === undefined ? {} : { location }
    })(),
  }
  return {
    suiteKey: index.fqcn,
    result,
    methodName: method?.name,
    invocation,
    suiteLevel,
    reportId,
  }
}

function includeMapped(mapped: MappedResult, selection: SuiteSelection | undefined): boolean {
  if (selection === undefined) return false
  const chosen = selection.selection
  if (chosen.all) return true
  if (mapped.methodName !== undefined) {
    const target = chosen.methods.get(mapped.methodName)
    if (target !== undefined) {
      if (target.invocations === undefined) return true
      return mapped.invocation !== undefined && target.invocations.has(mapped.invocation)
    }
  }
  if (mapped.suiteLevel) {
    if (chosen.methods.size > 0) return true
    if (mapped.reportId !== undefined && chosen.reportIds.has(mapped.reportId)) return true
    return false
  }
  if (mapped.reportId !== undefined) {
    if (chosen.reportIds.size > 0) return chosen.reportIds.has(mapped.reportId)
    if (chosen.methods.size > 0) {
      // 只有选中的方法里含参数化 / 重复 / 动态方法时，显示名无法归类的报告用例
      // 才可能是它们的调用（Gradle XML 只写显示名）；纯 @Test 方法必须精确匹配。
      for (const name of chosen.methods.keys()) {
        const method = selection.suite.methods.find((entry) => entry.name === name)
        if (method !== undefined && method.kind !== 'plain') return true
      }
    }
  }
  return false
}

function statusOfResults(results: readonly TestResult[]): TestStatus {
  if (results.some((entry) => entry.status === 'failed')) return 'failed'
  if (results.length > 0 && results.every((entry) => entry.status === 'skipped')) return 'skipped'
  return 'passed'
}

// ─────────────────────────── provider 工厂 ───────────────────────────

/** `createJavaTestProvider` 的返回类型（`TestProvider` 的窄化别名）。 */
export type JavaTestProvider = TestProvider

/**
 * 创建 Java 的 test provider（默认 `java#test`）。
 *
 * 端口与设置在每次调用时懒读；`run` 的执行端口优先取 `TestRunContext.execution`
 * （RoleGateway 注入），直接调用且缺该字段时回退到 `ports.execution`。
 * `discover` 只读工作区，不执行任何进程。
 */
export function createJavaTestProvider(options: JavaTestProviderOptions = {}): JavaTestProvider {
  const base = testDescriptorBase(options.packId ?? JAVA_V2_PACK_ID)
  const providerId = base.id
  const platform = options.platform ?? process.platform

  const discoverImpl = async (
    request: TestDiscoverRequest,
    ctx: ProviderCallContext,
  ): Promise<readonly TestItem[]> => {
    throwIfAborted(ctx.signal, providerId, 'discovery')
    const settings = await readSettings(options.settings, providerId)
    const config = resolveConfig(settings, options)
    throwIfAborted(ctx.signal, providerId, 'discovery')
    const workspace = await requireWorkspace(options, providerId)
    throwIfAborted(ctx.signal, providerId, 'discovery')
    try {
      const suites = await discoverSuites(
        workspace,
        ctx.root,
        config,
        { ...ctx, providerId },
        request.uri,
      )
      throwIfAborted(ctx.signal, providerId, 'discovery')
      return buildJavaTestItems(suites)
    } catch (error) {
      if (ctx.signal.aborted) {
        throw new ProviderError(
          makeFailure(providerId, 'execution', 'cancelled', `Java test discovery for provider "${providerId}" was cancelled`),
        )
      }
      if (error instanceof ProviderError) throw withProviderId(error, providerId)
      throw new ProviderError(
        makeFailure(
          providerId,
          'test',
          'discovery-failed',
          `provider "${providerId}" could not discover Java tests: ${errorMessage(error)}`,
        ),
      )
    }
  }

  const runImpl = async (
    request: TestRunRequest,
    ctx: TestRunContext,
  ): Promise<TestRunResult> => {
    if (ctx.signal.aborted) return cancelledRunResult(providerId, [], undefined, undefined)
    const settings = await readSettings(options.settings, providerId)
    const config = resolveConfig(settings, options)
    if (ctx.signal.aborted) return cancelledRunResult(providerId, [], undefined, undefined)

    const ports = await resolvePorts(options.ports, providerId)
    const execution: ExecutionPort | undefined = ctx.execution ?? ports.execution
    if (execution === undefined) {
      throw new ProviderError(
        makeFailure(
          providerId,
          'permission',
          'permission-denied',
          `provider "${providerId}" cannot run Java tests: the execution port is unavailable ("process.exec" is not granted to this provider or the host did not inject an execution port)`,
        ),
      )
    }
    const workspace = ports.workspace
    if (workspace === undefined) {
      throw new ProviderError(
        makeFailure(
          providerId,
          'permission',
          'permission-denied',
          `provider "${providerId}" cannot run Java tests: the workspace port is unavailable ("project.read" is not granted to this provider or the host did not inject a workspace port)`,
        ),
      )
    }

    const tool = await detectBuildTool(workspace, ctx.root, config)
    if (tool === undefined) {
      return failedRunResult(
        providerId,
        'no-project',
        `no Maven (pom.xml) or Gradle (build.gradle / build.gradle.kts / settings.gradle / settings.gradle.kts) project was found at "${ctx.root}"; Java tests need a Maven or Gradle build`,
      )
    }

    let suites: readonly JavaTestSuiteSource[]
    try {
      suites = await discoverSuites(workspace, ctx.root, config, { ...ctx, providerId }, undefined)
    } catch (error) {
      if (ctx.signal.aborted) return cancelledRunResult(providerId, [], undefined, undefined)
      return {
        status: 'failed',
        results: [],
        failure: stacklessFailureOf(error, providerId),
      }
    }
    if (ctx.signal.aborted) return cancelledRunResult(providerId, [], undefined, undefined)

    const selection = resolveSelection(suites, request.items, providerId)
    if (!selection.ok) {
      return failedRunResult(providerId, 'invalid-request', selection.message)
    }

    const [toolCommand, jdkHome] = await Promise.all([
      resolveBuildToolCommand(tool, config, workspace, { ...ctx, providerId }, options, platform),
      resolveJdkHome(config, options, ctx.root, { ...ctx, providerId }),
    ])
    if (ctx.signal.aborted) return cancelledRunResult(providerId, [], undefined, undefined)
    const environment = executionEnvOf(platform, toolCommand.env, jdkHome)
    const plan =
      tool === 'maven'
        ? planMaven(selection.selections, config, selection.all)
        : planGradle(selection.selections, config, selection.all)

    // Windows 上非 `.exe` 命令（mvn.cmd / gradle.bat / wrapper）需包一层 cmd.exe
    //（与 Maven / Gradle 构建适配器共用 shared 的同一份平台适配）。
    const argvForExecution = windowsCommandArgv([toolCommand.command, ...plan.args], platform)
    const requestForExecution: ExecutionRequest = {
      providerId,
      command: argvForExecution[0] ?? toolCommand.command,
      args: argvForExecution.slice(1),
      cwd: ctx.root,
      ...(environment === undefined ? {} : { env: environment }),
      signal: ctx.signal,
      timeoutMs: config.timeoutMs,
      purpose: `Java tests (${toolLabelOf(tool)})`,
    }

    let result: ExecutionResult
    try {
      result = await execution.exec(requestForExecution)
    } catch (error) {
      if (ctx.signal.aborted) return cancelledRunResult(providerId, [], undefined, undefined)
      return {
        status: 'failed',
        results: [],
        failure: stacklessFailureOf(error, providerId),
      }
    }

    const rawOutput = combineOutput(result.stdout, result.stderr)
    const outputTail = tailText(rawOutput, JAVA_TEST_OUTPUT_TAIL_CHARS)
    const durationMs =
      typeof result.durationMs === 'number' && Number.isFinite(result.durationMs)
        ? result.durationMs
        : undefined
    const label = toolLabelOf(tool)

    // 取消 / 超时是正常结果形状（不抛）：不读取可能残留的旧报告。
    if (ctx.signal.aborted || result.cancelled === true) {
      return cancelledRunResult(providerId, [], durationMs, outputTail)
    }
    if (result.timedOut === true) {
      return failedRunResult(
        providerId,
        'timeout',
        `${label} test run timed out after ${String(config.timeoutMs)}ms`,
        { durationMs, outputTail },
      )
    }

    const exitCode = result.exitCode
    if (exitCode === null) {
      const signalText = typeof result.signal === 'string' && result.signal !== '' ? ` (signal ${result.signal})` : ''
      return failedRunResult(
        providerId,
        'runner-crashed',
        `${label} test command terminated without an exit code${signalText}${
          outputTail === undefined ? '' : `: ${summaryTail(rawOutput)}`
        }`,
        { durationMs, outputTail },
      )
    }

    // 测试前构建失败 / 无匹配用例：输出里有明确标记 → 丢弃可能残留的旧报告。
    const buildFailureMarker =
      /COMPILATION ERROR|Compilation failure|Compilation failed|Failed to execute goal [^\n]*(?:maven-compiler-plugin|maven-resources-plugin|compiler:|resources:)|Could not resolve dependencies|No tests were executed|No tests found for given includes|> Task [^\n]*(?:compile|processResources|classes)[^\n]* FAILED/iu
    const preTestBuildFailure = exitCode !== 0 && buildFailureMarker.test(rawOutput)

    const reportModuleDirs = selection.all
      ? await moduleDirsForAllReport(tool, workspace, ctx.root, suites)
      : [...new Set(selection.selections.map(({ suite }) => moduleDirOf(suite.uri)))].sort()
    let mapped: MappedResult[] = []
    if (!preTestBuildFailure) {
      const reports = await readReports(
        workspace,
        ctx.root,
        tool,
        reportModuleDirs,
        ctx.signal,
        (level, message) => ctx.log(level, message),
      )
      if (ctx.signal.aborted) return cancelledRunResult(providerId, [], durationMs, outputTail)
      const states = new Map<string, SuiteMappingState>()
      const indexFor = (suite: JavaTestSuiteSource): SuiteMappingState => {
        const key = suite.fqcn
        let state = states.get(key)
        if (state === undefined) {
          state = { index: suiteIndexOf(suite), methodCounters: new Map(), reportIdCounts: new Map() }
          states.set(key, state)
        }
        return state
      }
      const suiteByAltName = new Map<string, JavaTestSuiteSource>()
      for (const suite of suites) {
        const dotted = suite.fqcn.replaceAll('$', '.')
        if (!suiteByAltName.has(dotted)) suiteByAltName.set(dotted, suite)
      }
      const pseudoStates = new Map<string, SuiteMappingState>()
      const stateForReportClass = (classname: string): { readonly state: SuiteMappingState; readonly selection: SuiteSelection | undefined; readonly allowUnselected: boolean } | undefined => {
        const discovered = selection.byFqcn.get(classname)?.suite ??
          suites.find((suite) => suite.fqcn === classname) ??
          suiteByAltName.get(classname)
        if (discovered !== undefined) {
          const chosen = selection.byFqcn.get(discovered.fqcn)
          if (chosen === undefined) return undefined
          return { state: indexFor(discovered), selection: chosen, allowUnselected: false }
        }
        // 发现阶段没有找到这个类（自定义源码布局等）：仅“运行全部”且发现树为空时接受。
        if (!selection.allowAllReportSuites) return undefined
        let pseudo = pseudoStates.get(classname)
        if (pseudo === undefined) {
          const synthetic: JavaTestSuiteSource = {
            uri: '',
            fqcn: classname,
            label: classname.slice(classname.lastIndexOf('.') + 1),
            line: 0,
            column: 0,
            endColumn: 0,
            methods: [],
          }
          pseudo = { index: suiteIndexOf(synthetic), methodCounters: new Map(), reportIdCounts: new Map() }
          pseudoStates.set(classname, pseudo)
        }
        return { state: pseudo, selection: undefined, allowUnselected: true }
      }
      for (const reportSuite of reports.suites) {
        for (const parsedCase of reportSuite.cases) {
          const classname = parsedCase.classname
          const target = stateForReportClass(classname)
          if (target === undefined) continue
          const chosen = target.selection
          let forcedMethodName: string | undefined
          if (
            chosen !== undefined &&
            !chosen.selection.all &&
            chosen.selection.reportIds.size === 0 &&
            chosen.selection.methods.size === 1
          ) {
            const onlyName = [...chosen.selection.methods.keys()][0]
            if (onlyName !== undefined) {
              const onlyMethod = target.state.index.methods.get(onlyName)
              // 只对参数化 / 重复 / 动态方法做“显示名 → 选中方法”的归属；
              // 纯 @Test 方法必须由报告名精确匹配，避免把其它可见性名误归到它名下。
              if (onlyMethod !== undefined && onlyMethod.kind !== 'plain') forcedMethodName = onlyName
            }
          }
          const mappedCase = mapReportCase(target.state, parsedCase, forcedMethodName)
          if (target.allowUnselected) {
            mapped.push(mappedCase)
          } else if (includeMapped(mappedCase, chosen)) {
            mapped.push(mappedCase)
          }
        }
      }
      // 发现顺序（suite → 声明顺序）优先；报告里补出的其它 id 保持报告顺序。
      if (mapped.length > 0) {
        const order = new Map<string, number>()
        let position = 0
        for (const suite of suites) {
          for (const method of suite.methods) {
            order.set(`${suite.fqcn}#${method.name}`, position)
            position += 1
          }
          order.set(suite.fqcn, position)
          position += 1
        }
        mapped = mapped
          .map((entry, index) => ({ entry, index }))
          .sort((left, right) => {
            const leftOrder = order.get(
              left.entry.methodName === undefined
                ? left.entry.suiteKey
                : `${left.entry.suiteKey}#${left.entry.methodName}`,
            )
            const rightOrder = order.get(
              right.entry.methodName === undefined
                ? right.entry.suiteKey
                : `${right.entry.suiteKey}#${right.entry.methodName}`,
            )
            const l = leftOrder ?? Number.MAX_SAFE_INTEGER
            const r = rightOrder ?? Number.MAX_SAFE_INTEGER
            if (l !== r) return l - r
            return left.index - right.index
          })
          .map((wrapped) => wrapped.entry)
      }
    }

    const results = mapped.map((entry) => entry.result)
    const hasFailed = results.some((entry) => entry.status === 'failed')
    const hasTestEvidence = (): boolean => {
      if (tool === 'maven') {
        return (
          /Tests run:\s*\d+/u.test(rawOutput) ||
          / T E S T S\s/u.test(rawOutput) ||
          /There are test failures/u.test(rawOutput) ||
          /maven-surefire-plugin[^\n]*:test[^\n]*(?:failed|failures?)/iu.test(rawOutput)
        )
      }
      return /\d+ tests? completed/u.test(rawOutput) || /> Task [^\n]*:test\b/u.test(rawOutput)
    }

    if (exitCode !== 0) {
      if (preTestBuildFailure || !hasTestEvidence()) {
        return failedRunResult(
          providerId,
          'test-command-failed',
          preTestBuildFailure
            ? `${label} failed before running tests (exit code ${String(exitCode)}): ${summaryTail(rawOutput)}`
            : `${label} exited with code ${String(exitCode)} without reporting test results: ${summaryTail(rawOutput)}`,
          { durationMs, outputTail },
        )
      }
      if (hasFailed) {
        return {
          status: 'failed',
          results,
          ...(durationMs === undefined ? {} : { durationMs }),
          ...(outputTail === undefined ? {} : { outputTail }),
        }
      }
      if (results.length > 0) {
        // 选中的报告派生 id 重新跑整个类时，类里其它未选中的用例可能失败；
        // 本次只对选中的结果负责（主要出现在 Gradle 无法按参数化调用名过滤时）。
        return {
          status: statusOfResults(results),
          results,
          ...(durationMs === undefined ? {} : { durationMs }),
          ...(outputTail === undefined ? {} : { outputTail }),
        }
      }
      return failedRunResult(
        providerId,
        'tests-not-found',
        `the selected test item(s) produced no ${label} test results (the command exited with code ${String(exitCode)}; tests ran but the selected items were not reported)`,
        { durationMs, outputTail },
      )
    }

    // 退出码 0。
    if (results.length === 0) {
      if (!selection.all) {
        return failedRunResult(
          providerId,
          'tests-not-found',
          `the selected test item(s) produced no ${label} test results (the command exited with code 0 but no matching testcase was found in the reports)`,
          { durationMs, outputTail },
        )
      }
      return {
        status: 'passed',
        results: [],
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(outputTail === undefined ? {} : { outputTail }),
      }
    }
    return {
      status: statusOfResults(results),
      results,
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(outputTail === undefined ? {} : { outputTail }),
    }
  }

  return {
    id: providerId,
    role: 'test',
    name: base.name,
    scope: 'language',
    languages: ['java'],
    capabilities: base.capabilities,
    availability: base.availability,
    discover: discoverImpl,
    run: runImpl,
  }
}

// ─────────────────────────── 额外导出（测试 / 接线） ───────────────────────────

/** 纯函数：把 `request.items` 解析成选择（测试用；不做 IO）。 */
export function javaTestSelectionOf(
  suites: readonly JavaTestSuiteSource[],
  items: unknown,
  providerId: ProviderId = makeProviderId(JAVA_V2_PACK_ID, JAVA_TEST_PROVIDER_LOCAL_ID),
): ResolvedSelection | SelectionError {
  return resolveSelection(suites, items, providerId)
}

/** 纯函数：生成某构建工具的默认参数（测试用；暴露过滤拼法）。 */
export function javaTestPlanOf(
  tool: JavaBuildTool,
  selections: readonly { readonly suite: JavaTestSuiteSource; readonly selection: { readonly all: boolean; readonly methods: ReadonlyMap<string, MethodSelection>; readonly reportIds: ReadonlySet<string> } }[],
  config: Partial<JavaTestConfig> = {},
  runAll = false,
): { readonly args: readonly string[]; readonly moduleDirs: readonly string[] } {
  const resolved: JavaTestConfig = {
    mavenCommand: config.mavenCommand ?? '',
    gradleCommand: config.gradleCommand ?? '',
    jdkPath: config.jdkPath ?? '',
    buildTool: config.buildTool ?? 'auto',
    extraArgs: config.extraArgs ?? [],
    offline: config.offline ?? false,
    timeoutMs: config.timeoutMs ?? JAVA_TEST_TIMEOUT_MS,
  }
  return tool === 'maven'
    ? planMaven(selections, resolved, runAll)
    : planGradle(selections, resolved, runAll)
}

export type { JavaBuildTool }
