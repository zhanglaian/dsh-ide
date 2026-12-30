/**
 * Gradle 的**项目路径 ⇄ 工作区目录**映射（纯字符串，零 IO / 零依赖）。
 *
 * 为什么单独一层：编译、classpath、运行贡献与工具窗服务（票 03）都要用同一份
 * settings 解析。各写一遍正则，迟早出现「工具窗列得出 :app、编译却去 -p app」。
 *
 * 约定与 Gradle 默认布局一致：`include 'a:b'` → 项目路径 `:a:b`、目录 `a/b`；
 * 根项目路径是空串（契约里根 = ''）、任务从根执行时是 `:path:task`。
 */

/** 一个被 `include` 声明的项目：项目路径（`:a:b`）与工作区相对目录（`a/b`）。 */
export interface GradleProjectPath {
  /** 项目路径；根项目是空串。 */
  readonly path: string
  /** 工作区相对目录；根项目是空串。 */
  readonly dir: string
}

/** 去掉 Groovy / Kotlin 脚本注释，免得注释里的 `include` 被当成真声明。 */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/\/\/[^\n]*/gu, '')
}

/** 工作区相对目录归一化：`./a/` → `a`，`.` / 空串 → 空串。 */
function normalizeDir(dir: string): string {
  const trimmed = dir.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '')
  return trimmed === '.' ? '' : trimmed
}

/**
 * 把 `include` 的实参归一成项目路径。
 * @param raw - 引号里的原文（可带前导冒号，如 `':a:b'`）。
 * @returns `:a:b`；空 / 非法（`.` `..` 段）时 undefined。
 */
function normalizeProjectPath(raw: string): string | undefined {
  const value = raw.trim().replace(/^['"]|['"]$/gu, '').trim()
  if (value === '') return undefined
  const relative = value
    .replace(/^:+/, '')
    .replaceAll('/', ':')
    .replace(/^:+|:+$/gu, '')
  if (relative === '') return undefined
  if (relative.split(':').some((part) => part === '' || part === '.' || part === '..')) return undefined
  return `:${relative}`
}

/** 从一个 `include` 片段里取出全部被引号包住的实参。 */
function quotedArguments(text: string): readonly string[] {
  const values: string[] = []
  for (const match of text.matchAll(/'([^']*)'|"([^"]*)"/gu)) values.push(match[1] ?? match[2] ?? '')
  return values
}

/**
 * 解析 `settings.gradle(.kts)` 的 `include`。
 *
 * 支持 Groovy / Kotlin DSL 的常见写法：`include 'a'`、`include 'a:b'`、
 * `include(':a', ':b')`、`include("a:b")`；`includeBuild` 不算项目。
 * 自定义 `projectDir` 不在本函数的职责内（默认布局映射，票 03 的口径）。
 * @param text - settings 文件原文。
 * @returns 项目路径与目录（按出现顺序、按项目路径去重）。
 */
export function projectPathsOfSettings(text: string): readonly GradleProjectPath[] {
  const projects: GradleProjectPath[] = []
  const seen = new Set<string>()
  for (const match of stripComments(text).matchAll(/\binclude\b\s*(?:\(([\s\S]*?)\)|([^\n]*))/gu)) {
    const raw = match[1] ?? match[2] ?? ''
    for (const argument of quotedArguments(raw)) {
      const path = normalizeProjectPath(argument)
      if (path === undefined || seen.has(path)) continue
      seen.add(path)
      projects.push({ path, dir: dirOfProjectPath(path) })
    }
  }
  return projects
}

/**
 * settings 里声明的模块目录（`include 'a:b'` → `a/b`）。
 * @param text - settings 文件原文。
 * @returns 目录列表（保序去重）。
 */
export function modulesOfSettings(text: string): readonly string[] {
  const modules: string[] = []
  for (const project of projectPathsOfSettings(text)) {
    if (project.dir !== '' && !modules.includes(project.dir)) modules.push(project.dir)
  }
  return modules
}

/**
 * 项目路径 → 工作区相对目录。
 * @param projectPath - `:a:b`（可省前导冒号）；根项目空串。
 * @returns `a/b`；根项目空串。
 */
export function dirOfProjectPath(projectPath: string): string {
  const value = projectPath.trim().replace(/^:+/, '')
  return value === '' ? '' : value.replaceAll(':', '/')
}

/**
 * 工作区相对目录 → 项目路径（默认布局）。
 * @param dir - `a/b`；根项目空串。
 * @returns `:a:b`；根项目空串。
 */
export function dirToProjectPath(dir: string): string {
  const normalized = normalizeDir(dir)
  return normalized === '' ? '' : `:${normalized.replaceAll('/', ':')}`
}

/**
 * 目录 → 所属项目路径（**最长前缀**，根项目兜底）。
 * @param projects - settings 解析出的项目。
 * @param dir - 工作区相对目录（文件所在目录）。
 * @returns 最具体的项目路径；没有更具体的项目时返回空串（根项目）。
 */
export function projectPathOfDir(projects: readonly GradleProjectPath[], dir: string): string {
  const normalized = normalizeDir(dir)
  let best: GradleProjectPath | undefined
  for (const project of projects) {
    if (project.dir === '') continue
    if (normalized === project.dir || normalized.startsWith(`${project.dir}/`)) {
      if (best === undefined || project.dir.length > best.dir.length) best = project
    }
  }
  return best?.path ?? ''
}

/**
 * 从工作区根执行的任务路径：`:path:task`（根项目 `:task`）。
 * @param projectPath - 项目路径；根项目空串。
 * @param task - 任务名。
 * @returns 完整任务路径。
 */
export function taskPathOf(projectPath: string, task: string): string {
  const value = projectPath.trim().replace(/^:+/, '')
  return value === '' ? `:${task}` : `:${value}:${task}`
}
