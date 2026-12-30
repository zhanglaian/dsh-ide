/**
 * 从 `pom.xml` 里抠出 **system scope** 依赖和 Spring Boot 版本。
 *
 * ## 为什么要单独做
 *
 * `system` scope 是 Maven 里最不"可移植"的一种依赖：jar 不在仓库里，靠
 * `<systemPath>` 指一个文件。它有两个坑，正好都踩在启动管理上：
 *
 * 1. **不传递**：声明在 `ruoyi-common` 的 system jar，`ruoyi-admin` 的
 *    运行时 classpath 根本看不到它 —— 这是"IDEA 能跑、`spring-boot:run`
 *    不能跑"的最常见原因；
 * 2. **Spring Boot 插件默认忽略**：`includeSystemScope` 默认 false，
 *    `run` goal 甚至没有这个参数。所以不能指望 `spring-boot:run`。
 *
 * 开发模式直接在 classpath 里显式列出这些 jar，两个坑一起绕开。
 *
 * ⚠️ 这里刻意**不做完整 Maven 模型**：只抠 `<dependency>` 块里的
 * `<scope>` / `<systemPath>`，属性只解析最常见的几个（basedir / build.directory）。
 * 解析不出来的路径不猜，交给调用方写 warning。
 */

/** 一个 system 依赖的原始信息。 */
export interface SystemDependency {
  /** `<systemPath>` 原文（可能含 `${...}`）。 */
  readonly rawPath: string
  /** `<artifactId>`（只用于排查/日志）。 */
  readonly artifactId?: string
}

/** 一条 `<dependency>` 的坐标与生效条件（reactor 图只需要这几个字段）。 */
export interface DeclaredDependency {
  readonly groupId?: string
  readonly artifactId: string
  /** `<scope>`（缺省 compile）。 */
  readonly scope?: string
  /** `<optional>true</optional>`。 */
  readonly optional?: boolean
  /** `<type>`（缺省 jar；`pom` 是 BOM import，不产生类）。 */
  readonly type?: string
}

/** 一个 pom 的轻量摘要。 */
export interface PomSummary {
  /** 工作区相对目录；根模块是空串。 */
  readonly dir: string
  readonly pom: string
  readonly artifactId?: string
  /** `<parent><artifactId>`（继承 `<dependencies>` 用）。 */
  readonly parentArtifactId?: string
  /** 这个 pom **自己**声明的 `<dependencies>`（不含继承，不含 dependencyManagement）。 */
  readonly dependencies: readonly DeclaredDependency[]
  readonly system: readonly SystemDependency[]
  /** 这个 pom（或父 pom）声明的 Spring Boot 版本。 */
  readonly bootVersion?: string
  /**
   * `<packaging>`（缺省 `jar`）。
   *
   * 聚合模块（`pom`）**没有 class 产物**是正常的：它们不进 classpath、也不该报
   * "这个模块缺席"。少了这个字段，每次启动都会对根聚合 pom 报一条假告警。
   */
  readonly packaging: string
}

/**
 * 项目的 `<packaging>`。
 * @param pom - pom.xml 文本。
 * @returns 打包方式；没写时按 Maven 默认的 `jar`。
 */
export function projectPackaging(pom: string): string {
  return tag(pom, 'packaging') ?? 'jar'
}

/** 取一个直接子标签的文本。 */
function tag(xml: string, name: string): string | undefined {
  const match = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'u').exec(xml)
  const value = match?.[1]?.trim()
  return value === undefined || value === '' ? undefined : value
}

/**
 * 项目自己的 `<artifactId>`。
 *
 * ⚠️ 不能直接取第一个：`<parent>` 里也有一个 `<artifactId>`，而且它在前面。
 * 先删掉 `<parent>` 块，剩下的第一个才是项目自己的。
 * @param pom - pom.xml 文本。
 * @returns artifactId；没有时 undefined。
 */
export function projectArtifactId(pom: string): string | undefined {
  const withoutParent = pom.replace(/<parent\b[^>]*>[\s\S]*?<\/parent>/u, '')
  return tag(withoutParent, 'artifactId')
}

/**
 * Spring Boot 版本：先看 `<spring-boot.version>`，再看 `<spring.boot.version>`
 * （RuoYi / yudao 这条线用的是**点号**写法），最后看 `spring-boot-starter-parent`
 * 的 `<parent><version>`。
 *
 * 漏掉点号写法会让 `bootVersion` 变成 undefined —— 调用方只能"取本地仓库里最新
 * 的 devtools"，于是把 2.6.x 的 agent 注给 3.5.x 的应用（真机事故）。
 * @param pom - pom.xml 文本。
 * @returns 版本号；没有时 undefined。
 */
export function springBootVersion(pom: string): string | undefined {
  const property = tag(pom, 'spring-boot.version') ?? tag(pom, 'spring.boot.version')
  if (property !== undefined) return property

  const parent = /<parent\b[^>]*>([\s\S]*?)<\/parent>/u.exec(pom)?.[1]
  if (parent === undefined) return undefined
  const parentArtifact = tag(parent, 'artifactId')
  if (parentArtifact === undefined) return undefined
  if (parentArtifact !== 'spring-boot-starter-parent') return undefined
  return tag(parent, 'version')
}

/**
 * 抠出**直接依赖**（`<dependencies>` 里的 `<dependency>`，不含继承）。
 *
 * 只给 reactor 图用，所以先剥掉四处「长得像依赖但不成边」的内容：
 *
 * - 注释：`ruoyi` 系列项目里有整段注释掉的依赖；
 * - `<dependencyManagement>`：那是版本声明，不是依赖边（BOM import 尤其不能算）；
 * - `<build>`：`<plugin><dependencies>` 是插件的依赖，不进应用 classpath；
 * - `<profiles>`：按 profile 才生效，默认构建里没有它们。
 *
 * 与 `systemDependencies` 用同一套极简 XML 规则（正则抠块 + 取直接子标签）：
 * 这里刻意**不做完整 Maven 模型**，解析不出来的字段留空，由调用方决定怎么用。
 * @param pom - pom.xml 文本。
 * @returns 直接依赖；没有时为空数组。
 */
export function declaredDependencies(pom: string): DeclaredDependency[] {
  const clean = pom
    .replace(/<!--[\s\S]*?-->/gu, '')
    .replace(/<dependencyManagement\b[^>]*>[\s\S]*?<\/dependencyManagement>/gu, '')
    .replace(/<build\b[^>]*>[\s\S]*?<\/build>/gu, '')
    .replace(/<profiles\b[^>]*>[\s\S]*?<\/profiles>/gu, '')
    .replace(/<reporting\b[^>]*>[\s\S]*?<\/reporting>/gu, '')
  const out: DeclaredDependency[] = []
  for (const match of clean.matchAll(/<dependency\b[^>]*>([\s\S]*?)<\/dependency>/gu)) {
    const block = match[1]
    if (block === undefined) continue
    const artifactId = tag(block, 'artifactId')
    if (artifactId === undefined) continue
    const groupId = tag(block, 'groupId')
    const scope = tag(block, 'scope')
    const optional = tag(block, 'optional')
    const type = tag(block, 'type')
    out.push({
      artifactId,
      ...(groupId === undefined ? {} : { groupId }),
      ...(scope === undefined ? {} : { scope }),
      ...(optional === undefined ? {} : { optional: optional === 'true' }),
      ...(type === undefined ? {} : { type }),
    })
  }
  return out
}

/**
 * `<parent><artifactId>`。
 * @param pom - pom.xml 文本。
 * @returns 父 artifactId；没有 `<parent>` 时 undefined。
 */
export function parentArtifactId(pom: string): string | undefined {
  const parent = /<parent\b[^>]*>([\s\S]*?)<\/parent>/u.exec(pom)?.[1]
  return parent === undefined ? undefined : tag(parent, 'artifactId')
}

/**
 * 抠出所有 `<scope>system</scope>` 的依赖。
 * @param pom - pom.xml 文本。
 * @returns system 依赖；没有时为空数组。
 */
export function systemDependencies(pom: string): SystemDependency[] {
  const out: SystemDependency[] = []
  // 注释掉的 systemPath 不是依赖（本项目 iotdb 的 lib 就是整段注释掉的）。
  // 不剥注释的话会把不存在的 jar 当依赖，warning 全是噪音。
  const clean = pom.replace(/<!--[\s\S]*?-->/gu, '')
  for (const match of clean.matchAll(/<dependency\b[^>]*>([\s\S]*?)<\/dependency>/gu)) {
    const block = match[1]
    if (block === undefined) continue
    const scope = tag(block, 'scope')
    if (scope !== 'system') continue
    const rawPath = tag(block, 'systemPath')
    if (rawPath === undefined) continue
    const artifactId = tag(block, 'artifactId')
    out.push({
      rawPath,
      ...(artifactId === undefined ? {} : { artifactId }),
    })
  }
  return out
}

/**
 * 解析 `<systemPath>` 里的 `${...}` 属性。
 *
 * 只支持最常见的三类：`project.basedir` / `basedir` / `project.build.directory`。
 * 还有 `${...}` 剩余时**不猜**，返回 undefined —— 让调用方写一条 warning，
 * 而不是静默指向一个错误路径。
 * @param rawPath - `<systemPath>` 原文。
 * @param moduleDir - 模块绝对目录。
 * @param root - 工作区根绝对目录（`project.parent.basedir` 的兜底）。
 * @returns 绝对路径；解析不了时 undefined。
 */
export function resolveSystemPath(
  rawPath: string,
  moduleDir: string,
  root: string,
): string | undefined {
  const replaced = rawPath
    .trim()
    .replaceAll('${project.basedir}', moduleDir)
    .replaceAll('${basedir}', moduleDir)
    .replaceAll('${project.build.directory}', `${moduleDir}/target`)
    .replaceAll('${project.parent.basedir}', root)
  if (replaced.includes('${')) return undefined
  // 统一成当前平台的路径分隔符；Windows 上 pom 里常写反斜杠或正斜杠
  return replaced
}
