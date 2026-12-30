/**
 * **工作区 reactor 图**：boot 模块在「运行期」到底需要哪些兄弟模块。
 *
 * ## 为什么它是唯一事实源（IDEA 的做法）
 *
 * 开发模式的 classpath 有两个集合必须严格一致：
 *
 * 1. 哪些模块用 `target/classes` 目录进 classpath（热更靠它）；
 * 2. 哪些模块的仓库 jar 必须从依赖清单里剔掉（否则旧 jar 会赢得类加载）。
 *
 * 旧实现让这两个集合来自**两个不同的工具**：目录来自 `mvn dependency:tree`
 * （它读的是本地仓库里 install 出来的兄弟模块 POM），jar 来自
 * `dependency:build-classpath`，剔除却按"工作区所有模块"算。三者一旦不一致，
 * 就会出现「jar 被剔了、目录又没加」→ 模块整块从 classpath 上消失，症状是某个
 * 父类 `.class` 打不开（`AbstractMapperHander` 那次）。
 *
 * 这里改成与 IDEA 同构：**一张图**——工作区 pom 声明出来的依赖边，从 boot 模块
 * 做可达性分析；目录和应当剔除的 jar 都从这张图派生。好处：
 *
 * - 模块增删依赖**不必先 `mvn install`**（图读的是工作区 POM，不是仓库 POM）；
 * - 不再需要 `dependency:tree`，少一次 Maven 调用、少一份可能过期的事实；
 * - `ruoyi-extend/ruoyi-monitor-admin` 这类"同工作区但不是本应用依赖"的模块天然
 *   进不来（这正是当初引入依赖树要解决的问题）。
 *
 * ## 边怎么算（与 Maven 的运行时 classpath 对齐）
 *
 * - 只跟 `compile` / `runtime` / 缺省 scope 走；`test` / `provided` / `system` /
 *   `import` 不进运行时 classpath；
 * - `<optional>true</optional>` 不传递（但**本模块自己的** optional 依赖仍然在
 *   本模块的 classpath 上 —— 这一点由调用方按"声明者自己"处理，不在这里丢）；
 * - `type=pom` 是 BOM import，不产生类；
 * - `<parent>` 里的 `<dependencies>` 会被子模块继承，所以边按**继承后的**直接依赖算。
 *
 * ⚠️ 刻意只做运行时**可达性**，不做版本仲裁 / 冲突调解：那是 `dependency:build-classpath`
 * 的活，这里只需要"谁在图上"。
 */
import type { DeclaredDependency } from './system-deps.js'

/** 参与图计算的模块（`PomSummary` 的结构子集，便于单测构造）。 */
export interface ReactorModule {
  /** 工作区相对目录（根模块空串）。 */
  readonly dir: string
  readonly artifactId?: string
  /** `<parent><artifactId>`（继承直接依赖用）。 */
  readonly parentArtifactId?: string
  /** 本 pom 自己声明的直接依赖。 */
  readonly dependencies: readonly DeclaredDependency[]
}

/** 一条被跳过的边（排查"这个模块为什么没进 classpath"用）。 */
export interface SkippedReactorEdge {
  /** 声明方目录。 */
  readonly from: string
  /** 被声明的 artifactId。 */
  readonly to: string
  /** 跳过原因：`scope:<x>` / `optional` / `pom` / `cycle`。 */
  readonly reason: string
}

/** 可达性分析结果。 */
export interface ReactorClosure {
  /** 从 boot 模块可达的模块目录（BFS 顺序，boot 在最前；boot 没有 pom 时只有它自己）。 */
  readonly dirs: readonly string[]
  /** 被跳过的边。 */
  readonly skipped: readonly SkippedReactorEdge[]
}

/** 进运行时 classpath 的 scope。 */
const RUNTIME_SCOPES = new Set(['', 'compile', 'runtime'])

/**
 * 这条依赖边是否进**运行时** classpath。
 *
 * @param dependency - pom 里声明的一条依赖。
 * @returns 运行时可见时为 true。
 */
export function isRuntimeDependency(dependency: DeclaredDependency): boolean {
  // BOM import 只带版本，不带类（`<scope>import</scope>` 通常伴随 `type=pom`）。
  if (dependency.type === 'pom') return false
  const scope = dependency.scope?.trim() ?? ''
  return RUNTIME_SCOPES.has(scope)
}

/**
 * 模块**继承后**的直接依赖（自己 + 父链；父链有环时截断）。
 *
 * Maven 的 `<dependencies>` 会从 parent 一路继承下来，所以只看自己那个 pom 会漏边
 * （本项目根 pom / `ruoyi-common` 里目前没有顶层 `<dependencies>`，但这是巧合，
 * 不能当成前提）。
 * @param module - 起点模块。
 * @param byArtifactId - artifactId → 模块。
 * @returns 继承后的直接依赖（保持声明顺序，父在前）。
 */
function inheritedDependencies(
  module: ReactorModule,
  byArtifactId: ReadonlyMap<string, ReactorModule>,
): DeclaredDependency[] {
  const chain: ReactorModule[] = []
  const seen = new Set<string>([module.dir])
  let current: ReactorModule | undefined = module
  while (current !== undefined && chain.length < 32) {
    chain.unshift(current)
    const parentId = current.parentArtifactId
    if (parentId === undefined) break
    const parent = byArtifactId.get(parentId)
    if (parent === undefined || seen.has(parent.dir)) break
    seen.add(parent.dir)
    current = parent
  }
  const out: DeclaredDependency[] = []
  for (const entry of chain) out.push(...entry.dependencies)
  return out
}

/**
 * 从 boot 模块做可达性分析。
 *
 * @param boot - boot 模块目录（工作区相对；根模块空串）。
 * @param modules - 工作区所有模块的 pom 摘要。
 * @returns 可达目录（含 boot）+ 跳过的边。
 */
export function reactorClosure(boot: string, modules: readonly ReactorModule[]): ReactorClosure {
  const byArtifactId = new Map<string, ReactorModule>()
  const byDir = new Map<string, ReactorModule>()
  for (const module of modules) {
    byDir.set(module.dir, module)
    // 同 artifactId 重复是 POM 配置错误：保留第一个（与 Maven 的反应器顺序一致），
    // 不为它猜哪个才对。
    if (module.artifactId !== undefined && !byArtifactId.has(module.artifactId)) {
      byArtifactId.set(module.artifactId, module)
    }
  }

  const dirs: string[] = [boot]
  const visited = new Set<string>([boot])
  const skipped: SkippedReactorEdge[] = []
  const queue: ReactorModule[] = byDir.has(boot) ? [byDir.get(boot) as ReactorModule] : []

  while (queue.length > 0) {
    const current = queue.shift() as ReactorModule
    for (const dependency of inheritedDependencies(current, byArtifactId)) {
      const target = byArtifactId.get(dependency.artifactId)
      // 不是工作区模块 → 第三方依赖，交给 Maven 的清单，不进图。
      if (target === undefined) continue
      if (target.dir === current.dir) continue
      if (!isRuntimeDependency(dependency)) {
        skipped.push({
          from: current.dir,
          to: dependency.artifactId,
          reason: dependency.type === 'pom' ? 'pom' : `scope:${dependency.scope ?? 'compile'}`,
        })
        continue
      }
      /*
       * optional 只对**声明者自己**生效：boot 自己的 optional 依赖在 boot 的运行时
       * classpath 上（`dependency:build-classpath -pl boot` 也会带它），但中间模块的
       * optional 依赖不会传递过来。
       */
      if (dependency.optional === true && current.dir !== boot) {
        skipped.push({ from: current.dir, to: dependency.artifactId, reason: 'optional' })
        continue
      }
      if (visited.has(target.dir)) continue
      visited.add(target.dir)
      dirs.push(target.dir)
      queue.push(target)
    }
  }

  return { dirs, skipped }
}
