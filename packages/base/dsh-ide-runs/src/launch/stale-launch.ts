/**
 * **旧运行配置自愈**：把「需要构建工具、但这个工作区没有构建工具」的启动方式
 * 换成今天的锚点材质化会给的那一条（ADR-0012 的单文件直跑）。
 *
 * ## 为什么需要这一层
 *
 * ADR-0012 之前，Java 锚点一律产出 `via: 'java'`（`java -cp … 主类`）。这类配置
 * 落盘后**不会**自己变形状：用户在一个没有 `pom.xml` 的空目录里写个 Hello World，
 * 点运行 → 启动链解析「这个工作区归哪个构建工具管」→ 没有 → 语言插件的 dev loop
 * 拒绝（`Dev mode needs a build tool …`）。可是同一份源码按今天的规则重新从
 * gutter 点一次，会得到 `via: 'source'`（`java Foo.java`）并且**能跑**。
 *
 * 也就是说：配置里缓存的启动方式是旧的，宿主却拿它当唯一真相。修法不是让用户
 * 删了重建，而是**在启动前按锚点重新材质化一次**，形状确实变了就替换并落盘。
 *
 * ## 什么时候**不**自愈
 *
 * - 启动方式本来就不需要构建工具（`via: 'command'` / `'source'` …）→ 一个字节不动；
 * - 用户显式勾了「兜底模式」（`fallback: true`，`mvn spring-boot:run`）→ 那是用户的
 *   选择，不能悄悄换成单文件；
 * - 没有锚点文件（对话框手填 / 旧启动列表迁来的）→ 没有可重新材质化的东西；
 * - 工作区根**有**已知构建文件（`pom.xml` / `build.gradle`）→ 优先让用户启用/安装
 *   构建工具（`core.build-support` 检查会提示），**不**静默按单文件跑（ADR-0019
 *   决策 9 的明确取舍）；
 * - 重新材质化失败（Spring Boot 无构建体系、主类找不到…）→ 保持原配置，让启动链
 *   给出它自己的可读原因。
 *
 * 纯编排：文件读取、构建文件探测、语言注册表、落盘全部注入，单测不需要宿主。
 */
import type { LaunchConfig } from './contract.js'
import type { AnchorMaterializeResult } from '@zhangzhian/dsh-ide-shared/launch'

/**
 * 自愈需要的外部事实（全部由 `RunsService` 注入；单测给假实现）。
 */
export interface StaleLaunchDeps {
  /** 执行策略模式（来自运行贡献注册表；未注册时 undefined）。 */
  readonly viaMode: (via: string) => 'spawn' | 'dev' | undefined
  /** 工作区根有没有**已知**构建体系的标志文件（`pom.xml` / `build.gradle`…）。 */
  readonly hasBuildFile: () => Promise<boolean>
  /** 读锚点文件的磁盘文本（读不到 = undefined）。 */
  readonly readSource: () => Promise<string | undefined>
  /** 按今天的规则重新材质化（构建端口由调用方按当前工作区解析后传进去）。 */
  readonly materialize: (text: string) => Promise<AnchorMaterializeResult>
  /** 落盘修复后的配置（失败只记日志，不影响这次启动）。 */
  readonly save: (config: LaunchConfig) => Promise<void>
  /** 诊断日志。 */
  readonly log: (level: 'info' | 'warn', message: string) => void
}

/**
 * 把一条旧配置修成今天能跑的形状。
 *
 * @param config - 落盘的运行配置（不改原对象）。
 * @param deps - 注入的事实。
 * @param fresh - 调用方**已经**算好的材质化结果（gutter 刚算过时传进来，省一次
 *   读文件 + 材质化）；省略时按 `deps` 现算。
 * @returns 修复后的配置；不需要/不能修时**原样**返回入参。
 */
export async function repairStaleLaunch(
  config: LaunchConfig,
  deps: StaleLaunchDeps,
  fresh?: AnchorMaterializeResult,
): Promise<LaunchConfig> {
  // ① 只有「dev 类执行策略」才依赖构建工具（`java -cp` 要 classpath）。
  if (deps.viaMode(config.run.via) !== 'dev') return config
  // ② 用户显式选的构建工具兜底目标不归这里管。
  if (config.fallback === true) return config
  // ③ 没有锚点文件就没有可重新材质化的东西。
  const file = config.anchor?.file?.trim() ?? ''
  if (file === '') return config
  // ④ 有构建文件 = 这是一个（可能缺支持的）构建工程：别静默降级成单文件。
  if (await deps.hasBuildFile()) return config

  // ⑤ 按今天的规则重新算一次形状。
  let result = fresh
  if (result === undefined) {
    const text = await deps.readSource()
    if (text === undefined) return config
    try {
      result = await deps.materialize(text)
    } catch (cause) {
      deps.log('warn', `stale launch repair failed for ${file}: ${messageOf(cause)}`)
      return config
    }
  }
  if (!result.ok) {
    deps.log('info', `stale launch repair skipped for ${file}: ${result.reason}`)
    return config
  }
  // ⑥ 新形状仍然要构建工具 → 没有更好的形状可换。
  if (deps.viaMode(result.config.run.via) === 'dev') return config
  // ⑦ 形状没变（或差异只在不该由这里决定的字段）→ 不动。
  if (
    result.config.run.via === config.run.via &&
    result.config.kind === config.kind &&
    sameArgv(result.config.run.argv, config.run.argv)
  ) {
    return config
  }

  /*
   * ⑧ 形状变了：只换「启动这一步」和模板/锚点（它们都是锚点材质化的产物），
   *    用户自己的字段（名字、cwd、参数、env、工具链、端口…）原样保留。
   */
  const healed: LaunchConfig = {
    ...config,
    kind: result.config.kind,
    ...(result.config.anchor === undefined ? {} : { anchor: result.config.anchor }),
    run: result.config.run,
  }
  try {
    await deps.save(healed)
  } catch (cause) {
    // 落盘是影子：这一次照样按修好的形状启动，下一次再试。
    deps.log('warn', `stale launch repair could not be saved for ${file}: ${messageOf(cause)}`)
  }
  deps.log(
    'info',
    `repaired stale launch configuration ${config.id} (${file}): via ${config.run.via} -> ${healed.run.via}`,
  )
  return healed
}

/** 两个 argv 逐项相等。 */
function sameArgv(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  return a.every((part, index) => part === b[index])
}

/** 把 catch 到的任意值压成一行诊断。 */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
