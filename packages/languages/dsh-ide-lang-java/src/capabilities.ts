/**
 * Java 的**运行领域贡献 + gutter 运行锚点**（v2-only，W7）。
 *
 * v1 的 `LanguageRegistration` / `RunContributionRegistry` 已删除；Java 的运行
 * 模板、执行策略与 dev loop 改为登记到 runs 的**运行领域注册面**
 * （`ctx.devtoolsRunDomain`），gutter 锚点仍登记在 `ctx.devtoolsRunAnchors`。
 * v2 `RunProvider` 的模板 / argv / 启动前准备直接复用这里的同一份贡献对象
 * （`preparations` 只在 vine RunProvider.prepare 内部消费，不再注册到领域面）。
 *
 * | 贡献 | 内容 |
 * |---|---|
 * | `runTypes` | `spring-boot`（via java，兜底走构建工具执行策略）、`java-application`（via java/dev；单文件直跑） |
 * | `vias` | `java`（dev：classpath 启动时算） |
 * | `devLoops` | `jvm`（`JvmDevLoop`：热替换 / devtools 重启） |
 *
 * 语言插件不认识任何具体构建工具：兜底执行策略 id 与运行记录分类沿用生态
 * 元数据常量（`build-metadata` 允许保留的纯领域 helper）。
 */
import type { RunAnchorRegistration } from '@zhangzhian/dsh-ide-shared/run-anchor'
import { BUILD_FALLBACK_VIA, DEFAULT_JVM_RUN_RECORD_KIND } from '@zhangzhian/dsh-ide-shared/build-metadata'
import type {
  AnchorMaterializeInput,
  AnchorMaterializeResult,
  DevLoopContext,
  DevLoopRegistration,
  LaunchViaRegistration,
  RunContributor,
  RunPreparationRegistration,
  RunTypeRegistration,
} from './contracts.js'
import { JvmDevLoop } from './dev/loop.js'
import { jvmBuildPreparation } from './dev/preparation.js'
import { materializeJavaAnchor } from './materialize.js'
import { resolveJavaSourceArgv } from './source-launch.js'

/** Java 语言 id。 */
export const JAVA_LANGUAGE_ID = 'java'

/** JVM dev loop id（随实现整份在本包）。 */
export const JVM_DEV_LOOP_ID = 'jvm'

/** 运行领域贡献的贡献者 id。 */
export const JAVA_RUN_CONTRIBUTOR_ID = 'java'

/**
 * Java 运行配置模板。
 *
 * `augmentArguments` 把模板专属的参数拼法放在插件里（Spring Boot 认
 * `-Dspring-boot.run.arguments=` / `-Dspring-boot.run.jvmArguments=`，直接拼到
 * 命令行上是错的）；核心不再知道 `spring-boot` 这个名字。
 */
function javaRunTypes(): readonly RunTypeRegistration[] {
  return [
    {
      id: 'spring-boot',
      label: 'Spring Boot',
      toolchainKind: 'jdk',
      // Spring Boot 默认用 java + classpath 启动（能热更新/调试）；
      // 兜底模式（构建工具执行目标）只在配置显式勾选时用。
      via: 'java',
      recordKind: DEFAULT_JVM_RUN_RECORD_KIND,
      fallback: { via: BUILD_FALLBACK_VIA },
      configEditor: {
        version: 1,
        fields: [
          { id: 'programArgs', section: 'basic', order: 40 },
          { id: 'vmArgs' },
          { id: 'port' },
        ],
      },
      augmentArguments: (input) => {
        const out = [...input.argv]
        const program = input.programArgs.filter((part) => part.trim() !== '')
        const vm = input.vmArgs.filter((part) => part.trim() !== '')
        if (program.length > 0) out.push(`-Dspring-boot.run.arguments=${program.join(' ')}`)
        if (vm.length > 0) out.push(`-Dspring-boot.run.jvmArguments=${vm.join(' ')}`)
        return { argv: out, warnings: [] }
      },
    },
    {
      id: 'java-application',
      label: 'Java application',
      toolchainKind: 'jdk',
      via: 'java',
      recordKind: DEFAULT_JVM_RUN_RECORD_KIND,
      configEditor: {
        version: 1,
        fields: [
          { id: 'programArgs', section: 'basic', order: 40 },
          { id: 'vmArgs' },
          { id: 'port' },
        ],
      },
      /*
       * 没有构建体系时锚点产出 `via: 'source'` 的配置（`java Foo.java`），argv
       * 在启动时由这里补齐。单文件也能调试：`resolveArgv` 认 `mode: 'debug'` +
       * 宿主给的 `debugPort`，把 JDWP `suspend=y` 拼进命令行。
       */
      debuggable: true,
      resolveArgv: (input) => resolveJavaSourceArgv(input),
      augmentArguments: (input) => ({ argv: [...input.argv], warnings: [] }),
    },
  ]
}

/** Java 的执行策略：`java -cp`（dev 模式，classpath 启动时算）。 */
const JAVA_VIAS: readonly LaunchViaRegistration[] = [{ id: 'java', label: 'java -cp (dev mode)', mode: 'dev' }]

/** JVM dev loop 登记（实现整份在本包 `src/dev`）。 */
function javaDevLoop(): DevLoopRegistration {
  return {
    id: JVM_DEV_LOOP_ID,
    label: 'JVM reload (hot swap / devtools restart)',
    runTypes: ['spring-boot', 'java-application'],
    strategies: ['hotswap', 'restart'],
    create: (context: DevLoopContext) =>
      new JvmDevLoop({
        context,
        ...(context.reloadPorts === undefined ? {} : { reloadPorts: context.reloadPorts }),
      }),
  }
}

/**
 * 造 Java 的**运行贡献**（模板 / via / dev loop / 启动前准备）。
 *
 * `preparations` 不注册到 `ctx.devtoolsRunDomain`；它只交给 v2 `RunProvider.prepare`
 * 消费（启动前编译 `jvm-build`）。
 *
 * @returns 运行贡献对象。
 */
export function createJavaRunContributions(): RunContributor {
  return {
    id: JAVA_RUN_CONTRIBUTOR_ID,
    runTypes: javaRunTypes(),
    vias: [...JAVA_VIAS],
    devLoops: [javaDevLoop()],
    preparations: [jvmBuildPreparation()],
  }
}

/**
 * 造 Java 登记到 `ctx.devtoolsRunDomain` 的那份贡献（不带 preparations）。
 *
 * @returns 领域注册面接受的贡献形状。
 */
export function createJavaRunDomainContribution(): {
  readonly id: string
  readonly runTypes: readonly RunTypeRegistration[]
  readonly vias: readonly LaunchViaRegistration[]
  readonly devLoops: readonly DevLoopRegistration[]
} {
  const contribution = createJavaRunContributions()
  return {
    id: contribution.id,
    runTypes: contribution.runTypes ?? [],
    vias: contribution.vias ?? [],
    devLoops: contribution.devLoops ?? [],
  }
}

/**
 * 造 Java 的 gutter **运行锚点** provider（`want: 'java'`）。
 *
 * @returns 可以直接交给 `ctx.devtoolsRunAnchors.register` 的锚点 provider。
 */
export function createJavaRunAnchor(): RunAnchorRegistration {
  return {
    id: JAVA_LANGUAGE_ID,
    want: 'java',
    matches: (file: string): boolean => /\.java$/iu.test(file),
    materialize: (input: AnchorMaterializeInput): Promise<AnchorMaterializeResult> =>
      materializeJavaAnchor(input),
  }
}

/** 供 `registerJavaV2` 构造默认运行贡献时复用的准备项类型。 */
export type { RunPreparationRegistration }
