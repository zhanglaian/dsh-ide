/**
 * 运行配置的「启动方式」归一化（票 09 / ADR-0002）。
 *
 * 两种模式：
 * - **默认**：模板声明的 `via`（Java = `java`，宿主解析 classpath）→ argv 留空；
 * - **兜底**：`config.fallback === true` → 用模板声明的 `fallback.via` + 该 via 注册
 *   的 argv 生成钩子（`mvn spring-boot:run …`；旧插件用模板的 `fallback.arguments`）。
 *
 * ## 为什么单独一层纯函数
 *
 * - 旧配置**没有** `fallback` 字段：按 ADR-0002 一律视为"默认 java"，**不得**因为
 *   历史 argv 里是 mvn 就隐式回退（用户看不见的静默行为漂移）。
 * - 兜底能力由 `RunTypeRegistration.fallback` 声明，core/表单都不按 kind 写死；
 *   兜底 argv 由 via 注册提供（票 13：构建工具适配器所有），模板只声明走哪条 via。
 * - 纯函数（只做数据变换 + 调 provider 的 argv 钩子），service 层只负责拿注册表。
 */
import type { LaunchConfig, LaunchStep } from './contract.js'
import type { LaunchViaRegistration, RunTypeRegistration } from '../domain/contracts.js'

/** 归一化输入。 */
export interface FallbackInput {
  readonly config: LaunchConfig
  /** 模板注册（没注册时 undefined → 保持原样，交给 validate 报"未知类型"）。 */
  readonly runType: RunTypeRegistration | undefined
  /** 模板声明的兜底模式。 */
  readonly fallback: RunTypeRegistration['fallback'] | undefined
  /**
   * 兜底 via 的执行策略登记（票 13：兜底 argv 优先由它提供）。
   *
   * 执行策略 / 构建工具适配器比模板更清楚自己的命令怎么拼（wrapper、目标名、
   * `-D…`）。旧宿主 / 纯函数测试可以省略（此时只用模板的 `fallback.arguments`）。
   */
  readonly via?: LaunchViaRegistration | undefined
  /** 工作区根（兜底 argv 的 wrapper 探测用）。 */
  readonly root: string
  /** 宿主平台。 */
  readonly platform: string
  /**
   * 按**工作区工具链**解析兜底 via 的构建工具命令（票 09）。
   *
   * 只有核心拿得到工具链规格 + 项目配置 / 全局设置；运行贡献只该决定"怎么拼
   * 目标名"。解析失败 / 没有规格时返回 undefined，生成器退回工作区事实。
   */
  readonly resolveToolchainCommand?: ((via: string) => Promise<string | undefined>) | undefined
}

/** 归一化结果。 */
export type FallbackResult =
  | { readonly ok: true; readonly config: LaunchConfig }
  | { readonly ok: false; readonly reason: string }

/**
 * 默认启动（`via: runType.via`，Java 是 `java -cp`）的显示串。
 *
 * ★ 启动归一化（{@link applyFallbackMode}）与旧配置迁移
 * （{@link migrateLegacyFallbackConfig}）必须算出**同一个**显示串 —— 否则
 * "列表里看到的"和"启动时执行的"又会分成两种说法（ADR-0014）。
 * @param config - 配置（只读 `anchor.mainClass` 与 `run.module`）。
 * @returns 显示串。
 */
function defaultJavaDisplay(config: LaunchConfig): string {
  const mainClass = config.anchor?.mainClass
  return mainClass === undefined || mainClass === ''
    ? `java -cp <classpath> ${config.run.module ?? ''}`.trim()
    : `java -cp <classpath> ${mainClass}`
}

/**
 * 旧运行配置的「启动方式」迁移（ADR-0014 / 决策 D4）。
 *
 * 判据：`kind === 'spring-boot'` 且 `run.via === 'maven'` 且**没有** `fallback`
 * 字段 ⇒ 改写成 `via: 'java'`，清掉遗留兜底 `argv` / `goals`。理由是宿主今天
 * 就是这么执行的（旧配置没有 `fallback` 字段 → 一律按 ADR-0002 默认 java 启动），
 * 迁移只是让**存储**停止说谎。
 *
 * 不动的配置：
 * - `fallback: true`（用户真的选了构建工具兜底）；
 * - `maven-goal` 等非 `spring-boot` 模板（它们的 `mvn` 目标是真的要执行的目标）；
 * - 已经是 `via: 'java'` 的配置（幂等：迁移过的再来一次原样返回）。
 *
 * `reviveConfig` 只保留 `fallback: true`（`false` 不落字段），所以"没有字段"与
 * 旧客户端的显式 `false` 在这里是同一形态 —— 两者都表示默认 java 启动，迁移都
 * 不改变执行语义，只清掉名不副实的 mvn 形状。
 *
 * @param config - 从存储读出来的配置（revive 之后的形状）。
 * @returns 迁移后的配置；**不需要迁移时返回同一个引用**（调用方据此决定是否回写）。
 */
export function migrateLegacyFallbackConfig(config: LaunchConfig): LaunchConfig {
  const run = (config as { readonly run?: LaunchStep | null }).run
  // 坏数据（缺 run / via 为空）不在这里炸：交给 revive 的既有语义丢弃，
  // 能力解析那边会把这类输入判成「不可用 + 原因」。
  if (run === null || run === undefined || typeof run.via !== 'string' || run.via === '') return config
  if (config.kind !== 'spring-boot') return config
  if (config.fallback === true) return config
  if (run.via !== 'maven') return config
  // ★ 只改形状、不动定位事实（module / anchor / env / toolchain…）。
  return {
    ...config,
    run: {
      via: 'java',
      argv: [],
      ...(run.module === undefined ? {} : { module: run.module }),
      display: defaultJavaDisplay(config),
    },
  }
}

/**
 * 按 `fallback` 标记归一化一条运行配置。
 *
 * @param input - 配置 + 模板注册 + 兜底声明。
 * @returns 归一化后的配置或可读失败原因。
 */
export async function applyFallbackMode(input: FallbackInput): Promise<FallbackResult> {
  const { config, runType, fallback } = input
  // 没注册模板（插件缺失）→ 原样返回，交给 validate 报"未知类型"。
  if (runType === undefined) return { ok: true, config }
  // ★ 只有**声明了 fallback** 的模板才做启动方式归一化。npm-script / command /
  //   compose / 外部语言模板没有声明 → 一个字节都不动（否则会把 spawn 类配置的
  //   argv 清空、display 改成 java，保存校验报 "command is empty"）。
  if (fallback === undefined) {
    if (config.fallback === true) {
      return {
        ok: false,
        reason:
          `run configuration type "${config.kind}" has no fallback mode (build-tool run target). ` +
          'Use the default launch instead.',
      }
    }
    return { ok: true, config }
  }

  if (config.fallback === true) {
    /*
     * ★ 票 13：兜底 argv 由谁提供 —— **优先 via 注册的 `fallbackArguments`**
     *   （执行策略 / 构建工具适配器自己知道命令怎么拼），其次模板的
     *   `fallback.arguments`（旧语言插件）。两侧都没有 = 这个模板声明了兜底能力
     *   却没人会算命令，给可读拒绝（说清该由哪一侧提供），绝不 spawn 空命令。
     */
    const generate = input.via?.fallbackArguments ?? fallback.arguments
    if (generate === undefined) {
      return {
        ok: false,
        reason:
          `run configuration type "${config.kind}" uses the fallback launch mode via "${fallback.via}", ` +
          'but no installed plugin provides that command: the launch strategy must declare ' +
          'fallbackArguments, or the run configuration type must declare fallback.arguments',
      }
    }
    // ★ 票 09：构建工具命令由核心按工作区工具链解析（运行配置 / 项目配置 /
    //   全局设置 / 产品自装目录），生成器优先用它；没有就退回工作区事实。
    let toolchainCommand: string | undefined
    if (input.resolveToolchainCommand !== undefined) {
      try {
        toolchainCommand = await input.resolveToolchainCommand(fallback.via)
      } catch {
        toolchainCommand = undefined
      }
    }
    const generated = await generate({
      root: input.root,
      module: config.run.module ?? '',
      ...(config.anchor?.mainClass === undefined ? {} : { mainClass: config.anchor.mainClass }),
      platform: input.platform,
      ...(toolchainCommand === undefined ? {} : { toolchainCommand }),
    })
    return {
      ok: true,
      config: {
        ...config,
        fallback: true,
        run: {
          via: fallback.via,
          argv: [...generated.argv],
          ...(config.run.module === undefined ? {} : { module: config.run.module }),
          ...(generated.goals === undefined ? {} : { goals: [...generated.goals] }),
          display: generated.display,
        },
      },
    }
  }

  // 默认模式（含"旧配置没有 fallback 字段"）：回到模板默认 via，argv 留空（dev 类
  // 启动时算 classpath）。显示串跟着换回 java——日志里能一眼看出没走 mvn 兜底。
  return {
    ok: true,
    config: {
      ...config,
      fallback: false,
      run: {
        via: runType.via,
        argv: [],
        ...(config.run.module === undefined ? {} : { module: config.run.module }),
        display: defaultJavaDisplay(config),
      },
    },
  }
}
