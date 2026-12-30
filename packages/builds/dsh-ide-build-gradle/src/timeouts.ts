/**
 * Gradle 命令超时（毫秒）**集中一处**。
 *
 * 为什么不让调用点各写一个数：编译、classpath、模型（票 03 的 init script）跑的是
 * 同一个 Gradle，超时口径不一致时，用户会看到「编译能等、模型秒退」。默认值：
 * 编译 300s（冷启动 + 依赖解析），模型 120s（projectsEvaluated 只收集事实）。
 */

/** 超时覆盖（宿主 / 测试可以收紧；省略的项取默认）。 */
export interface GradleTimeouts {
  readonly compileMs: number
  readonly modelMs: number
}

/** 编译默认超时（5 分钟）。 */
export const GRADLE_COMPILE_TIMEOUT_MS = 300_000
/** 项目模型默认超时（2 分钟）。 */
export const GRADLE_MODEL_TIMEOUT_MS = 120_000

/**
 * 合成一份完整超时表（覆盖项优先）。
 * @param overrides - 部分覆盖。
 * @returns 编译 / 模型两项超时。
 */
export function gradleTimeoutsOf(overrides?: Partial<GradleTimeouts>): GradleTimeouts {
  return {
    compileMs: overrides?.compileMs ?? GRADLE_COMPILE_TIMEOUT_MS,
    modelMs: overrides?.modelMs ?? GRADLE_MODEL_TIMEOUT_MS,
  }
}
