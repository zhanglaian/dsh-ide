/**
 * 从 Gradle 构建脚本里读**目标 Java 版本**（ADR-0027 第 9 条配套事实）。
 *
 * 只做**文本 best-effort**：Gradle 的版本声明有十几种写法（toolchain / kotlin DSL /
 * sourceCompatibility / 插件约定），真正准确的做法是跑 `gradle -q javaToolchains`
 * 或让 Gradle 自己吐模型 —— 那要起进程、要 distribution，代价与"选个 jdtls 版本"
 * 不成比例。所以这里只认最常见的几种写法，认不出来就返回 undefined（不瞎猜）。
 */

/** 目标版本事实。 */
export interface GradleJavaTargetFact {
  /** 目标 Java 主版本。 */
  readonly major: number
  /** 命中的写法（诊断用）。 */
  readonly evidence: string
}

/** 版本字符串归一：`1.8` → 8，`17`/`17.0.8` → 17。 */
function majorOf(value: string): number | undefined {
  const match = /^(\d+)(?:\.(\d+))?/u.exec(value.trim())
  if (match === null) return undefined
  const first = Number(match[1])
  if (!Number.isFinite(first)) return undefined
  if (first === 1) {
    const second = match[2] === undefined ? undefined : Number(match[2])
    return second !== undefined && Number.isFinite(second) ? second : undefined
  }
  return first
}

/** 常见写法的正则（顺序即优先级）。 */
const PATTERNS: readonly (readonly [string, RegExp])[] = [
  ['java.toolchain.languageVersion', /JavaLanguageVersion\.of\(\s*(\d+)\s*\)/u],
  ['jvmToolchain', /jvmToolchain\(\s*(\d+)\s*\)/u],
  ['java.toolchain.languageVersion.set', /languageVersion\.set\(\s*JavaLanguageVersion\.of\(\s*(\d+)\s*\)\s*\)/u],
  ['sourceCompatibility', /sourceCompatibility\s*=\s*(?:JavaVersion\.)?(?:VERSION_)?['"]?(\d+(?:\.\d+)?)/u],
  ['targetCompatibility', /targetCompatibility\s*=\s*(?:JavaVersion\.)?(?:VERSION_)?['"]?(\d+(?:\.\d+)?)/u],
]

/**
 * 从 `build.gradle` / `build.gradle.kts` 文本推断目标 Java 主版本。
 *
 * @param script - 构建脚本文本。
 * @returns 事实；认不出来时 undefined。
 */
export function javaTargetOfGradleScript(script: string): GradleJavaTargetFact | undefined {
  for (const [evidence, pattern] of PATTERNS) {
    const match = pattern.exec(script)
    if (match === null) continue
    const value = match[1]
    if (value === undefined) continue
    const major = majorOf(value)
    if (major !== undefined) return { major, evidence }
  }
  return undefined
}
