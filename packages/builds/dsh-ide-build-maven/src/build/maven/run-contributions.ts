/**
 * **Maven 适配器的运行贡献**（票 13 / ADR-0018 第 2 条）。
 *
 * `maven-goal` 运行类型、`mvn` 执行策略与 Spring Boot 的 Maven 兜底 argv 从「语言
 * 插件的能力清单」（`capabilities.ts`）搬到这里：
 *
 * | 贡献 | 内容 |
 * |---|---|
 * | `runTypes` | `maven-goal`（via `maven`，recordKind `maven`） |
 * | `vias` | `maven`（spawn；`fallbackArguments` 生成 `mvn [-pl module] spring-boot:run`） |
 *
 * ## 为什么兜底 argv 挂在 via 上（`fallbackArguments`）
 *
 * Spring Boot 模板只声明 `fallback: { via: 'maven' }`（「兜底时走 Maven 这条执行
 * 策略」）；**怎么用 Maven 起**是构建工具适配器的知识 —— wrapper 探测、`-pl`、
 * `-Dspring-boot.run.main-class` 只有这里该知道。所以核心的启动归一化优先取
 * `LaunchViaRegistration.fallbackArguments`，模板的 `fallback.arguments` 只作为旧
 * 语言插件的兼容路径。
 *
 * ## 行为冻结
 *
 * 注册本贡献后，运行模板列表（`listRunTypes`）与 via 列表（`listVias`）与搬走前
 * 逐字段一致；`maven-goal` / `maven` 的 id、label、mode、recordKind 一个字节不动。
 */
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import { existsAsFile } from '@zhangzhian/dsh-ide-shared/fs-util'
import type {
  LaunchViaRegistration,
  RunFallbackArgumentsInput,
  RunTypeRegistration,
} from '../../contracts.js'
import { mavenWrapperCommand } from '@zhangzhian/dsh-ide-shared/maven'
import type { RunContributor } from '../../contracts.js'

/** 本贡献者在运行贡献面的身份（与语言侧的 `java` 贡献者区分）。 */
export const MAVEN_RUN_CONTRIBUTOR_ID = 'build-maven'

/** Maven 的启动方式 id（= `LaunchConfig.run.via`）。 */
export const MAVEN_VIA_ID = 'maven'

/**
 * 造 Maven 运行贡献需要的依赖。
 *
 * 只要文件系统（wrapper 探测）：本贡献不跑命令、不读项目模型 —— 那些在
 * `createMavenBuildTool` 的构建端口里。
 */
export interface MavenRunContributionDeps {
  /** 插件 ctx 的文件系统（`ctx.get('fs')`；缺省 = 探测不到 wrapper，退回 PATH 上的 `mvn`）。 */
  readonly fs: () => FsLike<unknown> | undefined
}

/**
 * Spring Boot 的 Maven 兜底 argv：`mvn [-pl module] spring-boot:run [-D…main-class]`。
 *
 * 与搬走前 `capabilities.ts` 里的 `fallback.arguments` 逐字节一致：
 * - wrapper 探测优先（`./mvnw` / Windows 的 `mvnw.cmd`），探测不到用 PATH 上的 `mvn`；
 * - 模块不是根模块时带 `-pl <module>`；
 * - 有主类时带 `-Dspring-boot.run.main-class=<mainClass>`；
 * - `goals` 固定 `['spring-boot:run']`（运行配置的 `run.goals` 用它）。
 * @param input - 工作区根 / 模块 / 主类 / 平台。
 * @param deps - 注入的宿主能力（fs）。
 * @returns argv + goals + display。
 */
async function springBootRunArguments(
  input: RunFallbackArgumentsInput,
  deps: MavenRunContributionDeps,
): Promise<{ readonly argv: readonly string[]; readonly goals?: readonly string[]; readonly display: string }> {
  const wrapper = mavenWrapperCommand(input.platform)
  const fs = deps.fs()
  const hasWrapper = fs === undefined ? false : await existsAsFile(fs, input.root, wrapper.file)
  const argv: string[] = [hasWrapper ? wrapper.argv0 : 'mvn']
  if (input.module !== '') argv.push('-pl', input.module)
  argv.push('spring-boot:run')
  if (input.mainClass !== undefined && input.mainClass !== '') {
    argv.push(`-Dspring-boot.run.main-class=${input.mainClass}`)
  }
  return { argv, goals: ['spring-boot:run'], display: argv.join(' ') }
}

/** Maven 的运行配置模板（搬走后与旧实现逐字段一致）。 */
const MAVEN_RUN_TYPES: readonly RunTypeRegistration[] = [
  {
    id: 'maven-goal',
    label: 'Maven goal',
    via: MAVEN_VIA_ID,
    recordKind: 'maven',
    configEditor: { version: 1, fields: [{ id: 'command' }, { id: 'port' }] },
  },
]

/**
 * Maven 的执行策略（`mvn` 直接跑；Spring Boot 兜底也走它）。
 * @param deps - 注入的宿主能力（fs）。
 * @returns via 注册列表。
 */
function mavenVias(deps: MavenRunContributionDeps): readonly LaunchViaRegistration[] {
  return [
    {
      id: MAVEN_VIA_ID,
      label: 'Maven',
      mode: 'spawn',
      fallbackArguments: (input) => springBootRunArguments(input, deps),
    },
  ]
}

/**
 * 造 Maven 的**运行贡献**（票 13：从语言插件的能力清单搬到构建工具适配器）。
 *
 * 登记到 v2 运行领域面（`ctx.devtoolsRunDomain`），与 Java 的运行贡献分开两个
 * effect：卸载 Maven 适配器时只撤这一份。
 * @param deps - 注入的宿主能力（fs）。
 * @returns `ctx.devtoolsRunDomain.register` 接受的运行贡献。
 */
export function createMavenRunContributions(deps: MavenRunContributionDeps): RunContributor {
  return {
    id: MAVEN_RUN_CONTRIBUTOR_ID,
    runTypes: [...MAVEN_RUN_TYPES],
    vias: [...mavenVias(deps)],
  }
}
