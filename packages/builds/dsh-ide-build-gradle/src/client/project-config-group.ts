/**
 * Gradle 在项目配置弹窗里的分组贡献（票 06）。
 *
 * 只声明 Gradle 关心的字段：Java 分组由 lang-java（JDK）、build-maven（Maven）、
 * build-gradle（Gradle）三方按 `languageId` **合并**（见 workbench
 * `project-config/groups.ts`）；v1 语言服务项目字段已随 W7 删除。
 *
 * 接线归票 04：`client/index.tsx` 里 `devtoolsProjectConfigGroups.register(JAVA_PROJECT_CONFIG_GROUP)`。
 */

/** 项目配置分组（客户端结构形状；v1 shared/language 已删除）。 */
interface ProjectConfigGroup {
  readonly languageId: string
  readonly label: string
  readonly toolchains: readonly string[]
  readonly env: boolean
  readonly runDefaults: boolean
}

/** Java 分组的 Gradle 贡献（JDK 由语言插件提供，这里只补 `gradle` 字段）。 */
export const JAVA_PROJECT_CONFIG_GROUP: ProjectConfigGroup = {
  languageId: 'java',
  label: 'Java',
  toolchains: ['jdk', 'gradle'],
  env: true,
  runDefaults: true,
}
