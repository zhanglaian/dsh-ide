/**
 * **「在构建文件里定位」的纯逻辑**（票 09）：候选构建文件 + 依赖字面量行号。
 *
 * 面板只能 `openAt(path, line)`，它不知道项目到底用 Groovy 还是 Kotlin DSL、也不知道
 * 依赖声明在哪一行。这两件事只有读过文件的人能做，所以放在 host 侧的纯函数里：
 * 面板发 `gradleReveal`，这里给出路径与 1-based 行号（找不到就给第 1 行）。
 *
 * Kotlin DSL 优先（`build.gradle.kts` 存在时 Gradle 用它）；否则 Groovy。模型里
 * `GradleProject.buildFile` 是 Gradle 自己报的实际文件，这个候选顺序是同一条规则的
 * 兜底（旧缓存 / 手写模型没有 buildFile 时）。
 */

/** 构建文件候选（顺序即优先级）。 */
export const GRADLE_BUILD_FILE_CANDIDATES = ['build.gradle.kts', 'build.gradle'] as const

/**
 * 项目目录 → 候选构建文件（工作区相对）。
 * @param projectDir - 项目的工作区相对目录（根 = 空串）。
 * @returns 候选路径（Kotlin DSL 在前）。
 */
export function gradleBuildFileCandidates(projectDir: string): readonly string[] {
  const prefix = projectDir === '' ? '' : `${projectDir.replace(/[\\/]+$/u, '')}/`
  return GRADLE_BUILD_FILE_CANDIDATES.map((name) => `${prefix}${name}`)
}

/**
 * 在构建文件里找依赖坐标（`group:name` / `group:name:version`）的声明行。
 *
 * best-effort：按行扫，坐标必须出现在引号后（Groovy `'g:n:1'` / Kotlin `"g:n:1"`），
 * 且后面是引号或版本分隔符 —— 避免 `com.acme:lib` 命中 `com.acme:library`。
 * @param text - 构建文件全文。
 * @param coordinates - 依赖坐标（可带版本）。
 * @returns 1-based 行号；找不到时 undefined。
 */
export function gradleDependencyLine(text: string, coordinates: string): number | undefined {
  const target = coordinates.trim()
  if (target === '') return undefined
  const parts = target.split(':')
  const base = parts.slice(0, 2).join(':')
  // 版本优先：同一模块被两个 configuration 声明不同版本时，先命中自己要找的那行。
  const needles = target === base ? [base] : [target, base]
  const lines = text.split(/\r?\n/u)
  for (const needle of needles) {
    for (let index = 0; index < lines.length; index += 1) {
      const compact = (lines[index] ?? '').replaceAll(/\s/gu, '')
      const at = compact.indexOf(needle)
      if (at <= 0) continue
      const before = compact[at - 1]
      if (before !== '"' && before !== "'") continue
      const after = compact[at + needle.length]
      if (after !== undefined && after !== ':' && after !== '"' && after !== "'") continue
      return index + 1
    }
  }
  return undefined
}
