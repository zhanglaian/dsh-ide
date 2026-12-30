/**
 * `dsh-ide-build-maven` 组件的配置。
 *
 * ★ 票 37：从 lang-java 迁出。Maven 的全局覆盖（旧核心 `RunsConfig.devMavenCommand`）
 *   是「Maven 工具链从哪来」的一个事实，归构建工具包自己：
 *
 * ```
 * 项目配置 toolchain.maven → 项目自带 mvnw/mvnw.cmd → 本配置（全局覆盖）
 *   → MAVEN_HOME / M2_HOME → 产品下载的 Maven → PATH / 系统安装位
 * ```
 *
 * ## 为什么手写 standard-schema
 *
 * loader 只要求 `Config["~standard"].validate`（Cordis 的 `resolveConfig`），
 * 本包不新增 schemastery 依赖。
 */

/** 构建工具在核心工具链契约里声明的种类名（= 构建工具 / 运行配置 via 的 id）。 */
export const BUILD_TOOL_KIND = 'maven'

/** 生效配置。 */
export interface BuildMavenConfig {
  /**
   * 指定 mvn 可执行文件 / 安装目录；空串 = 不覆盖。
   *
   * 只作为**全局覆盖**参与 Maven 工具链解析：项目配置与项目 mvnw 优先于它，
   * 它优先于 `MAVEN_HOME` / PATH。
   */
  readonly mavenCommand: string
}

/**
 * 把 loader 给进来的原始 config 归一到 {@link BuildMavenConfig}。
 *
 * 容忍 undefined / 非对象 / 非字符串字段：插件被直接 `apply()`（单测、旧宿主）
 * 时也拿得到确定的默认值。
 * @param raw - loader 校验前的配置。
 * @returns 生效配置。
 */
export function configOf(raw: unknown): BuildMavenConfig {
  const value =
    raw !== null && typeof raw === 'object' ? (raw as { readonly mavenCommand?: unknown }) : undefined
  const mavenCommand = typeof value?.mavenCommand === 'string' ? value.mavenCommand.trim() : ''
  return { mavenCommand }
}

/** 最小 standard-schema（Cordis `resolveConfig` 只读 `~standard.validate`）。 */
export const Config = {
  '~standard': {
    version: 1 as const,
    vendor: 'dsh-ide',
    /**
     * 校验 / 填默认值。
     * @param value - loader 给进来的原始配置。
     * @returns 标准化后的配置。
     */
    validate(value: unknown): { readonly value: BuildMavenConfig } {
      return { value: configOf(value) }
    },
  },
}
