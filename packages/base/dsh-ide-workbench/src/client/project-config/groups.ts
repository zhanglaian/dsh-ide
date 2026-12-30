/**
 * **客户端**的项目配置分组注册面（票 07 / D-B3-4）。
 *
 * ## 为什么需要它（host 注册面已按票 24 删除）
 *
 * 票 24 之前宿主侧还有一份 `LanguageRegistration.projectConfig` 注册，但它在宿主
 * 上**没有任何消费者**（假 seam），已删除。项目配置分组本来就是**弹窗的展示
 * 结构**：由 workbench（外壳）在客户端提供一个极小的注册面，语言插件 / 构建工具
 * 插件的客户端半把分组 schema 注册进来（类型仍复用 shared 的
 * `ProjectConfigGroup`，不抄第二份）。
 *
 * 12/14 抽出 `lang-java` 后，由它的客户端半注册 Java 分组。
 *
 * ## 生命周期
 *
 * registry 由 workbench `apply()` 用 `ctx.provide('devtoolsProjectConfigGroups', …)`
 * 挂到根上下文；贡献方用动态 `ctx.inject([...])` 等它出现再 register。workbench
 * 没装时回调永远不执行（与 `devtoolsWorkbench` 同一先例）——没有弹窗要渲染，
 * 注册了也没人看，静默跳过是设计。
 *
 * ## 同一语言由多个包共同贡献（票 06）
 *
 * Java 分组天然是三家拼出来的：lang-java 给 JDK + jdtls 字段，build-maven 给
 * Maven，build-gradle 给 Gradle。早先「同 languageId 后注册的整组覆盖」会把先
 * 注册的语言服务字段洗掉；现在改为**按 languageId 合并**：工具链取并集，其余
 * 字段后注册的非 undefined 值覆盖，注销只撤掉自己那一份贡献。
 */
import type { ProjectConfigGroup } from './types.js'

/** 分组注册面（`ctx.devtoolsProjectConfigGroups` 的形状）。 */
export interface ProjectConfigGroupsRegistry {
  /**
   * 注册一份语言分组贡献（同 `languageId` 与已有贡献合并，幂等）。
   * @param group - 分组 schema。
   * @returns 注销（只移除这一次贡献；移除后没贡献了才丢掉整个分组）。
   */
  register(group: ProjectConfigGroup): () => void
  /**
   * 当前全部分组（按注册顺序；引用稳定，没变过就是同一个数组）。
   * @returns 分组列表。
   */
  list(): readonly ProjectConfigGroup[]
  /**
   * 订阅分组变化（弹窗打开时刷新用）。
   * @param listener - 回调。
   * @returns 取消订阅。
   */
  subscribe(listener: () => void): () => void
}

/**
 * 造一个分组注册表。
 * @returns 注册表。
 */
export function createProjectConfigGroupsRegistry(): ProjectConfigGroupsRegistry {
  /** 每个 languageId 的**全部**贡献（注册顺序）；分组合并结果由它们现算。 */
  const slots: { readonly languageId: string; readonly contributions: ProjectConfigGroup[] }[] = []
  let groups: readonly ProjectConfigGroup[] = []
  const listeners = new Set<() => void>()

  const refresh = (): void => {
    const next = slots.map((slot) => mergeContributions(slot.languageId, slot.contributions))
    if (sameGroupList(groups, next)) return
    groups = next
    for (const listener of listeners) listener()
  }

  return {
    register: (group) => {
      let slot = slots.find((item) => item.languageId === group.languageId)
      if (slot === undefined) {
        slot = { languageId: group.languageId, contributions: [] }
        slots.push(slot)
      }
      slot.contributions.push(group)
      refresh()
      let active = true
      return () => {
        if (!active) return
        active = false
        const contributions = slot.contributions
        const index = contributions.indexOf(group)
        if (index < 0) return
        contributions.splice(index, 1)
        if (contributions.length === 0) {
          const slotIndex = slots.indexOf(slot)
          if (slotIndex >= 0) slots.splice(slotIndex, 1)
        }
        refresh()
      }
    },
    list: () => groups,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

/**
 * 把同一语言的多份贡献合并成一个分组。
 *
 * - `toolchains`：按**首次出现顺序**取并集（`jdk` 不会被重复列出）；
 * - `label` / `env` / `runDefaults`：后注册的**非 undefined** 值覆盖；
 * - `languageId`：取槽位自己的（各贡献必然相同）。
 * @param languageId - 分组语言 id。
 * @param contributions - 该语言的全部贡献（注册顺序）。
 * @returns 合并后的分组。
 */
function mergeContributions(languageId: string, contributions: readonly ProjectConfigGroup[]): ProjectConfigGroup {
  const toolchains: string[] = []
  let label: string | undefined
  let env: boolean | undefined
  let runDefaults: boolean | undefined
  for (const group of contributions) {
    for (const field of group.toolchains) if (!toolchains.includes(field)) toolchains.push(field)
    if (group.label !== undefined) label = group.label
    if (group.env !== undefined) env = group.env
    if (group.runDefaults !== undefined) runDefaults = group.runDefaults
  }
  return {
    languageId,
    ...(label === undefined ? {} : { label }),
    toolchains,
    ...(env === undefined ? {} : { env }),
    ...(runDefaults === undefined ? {} : { runDefaults }),
  }
}

/**
 * 两个合并分组的字段是否完全一致（用于保持 `list()` 的引用稳定）。
 *
 * 不比较对象引用：每次 refresh 都是新对象，但内容没变时弹窗不该重渲染。
 * @param left - 旧分组。
 * @param right - 新分组。
 * @returns 内容一致时 true。
 */
function sameGroup(left: ProjectConfigGroup, right: ProjectConfigGroup): boolean {
  return (
    left.languageId === right.languageId &&
    left.label === right.label &&
    left.env === right.env &&
    left.runDefaults === right.runDefaults &&
    left.toolchains.length === right.toolchains.length &&
    left.toolchains.every((field, index) => field === right.toolchains[index])
  )
}

/**
 * 两个分组列表是否内容一致。
 * @param left - 旧列表。
 * @param right - 新列表。
 * @returns 一致时 true。
 */
function sameGroupList(left: readonly ProjectConfigGroup[], right: readonly ProjectConfigGroup[]): boolean {
  return left.length === right.length && left.every((group, index) => sameGroup(group, right[index]!))
}

/** 当前生效的注册表（`apply()` 里装一次；卸载时传 undefined 复原）。 */
let installed: ProjectConfigGroupsRegistry | undefined

/**
 * 装/卸注册表（供 overlay 等模块级消费者取用；跨 bundle 贡献方仍走 ctx 服务）。
 * @param next - 注册表；undefined = 卸载。
 */
export function configureProjectConfigGroups(next: ProjectConfigGroupsRegistry | undefined): void {
  installed = next
}

/**
 * 取当前注册表。
 * @returns 注册表。
 * @throws 未配置时抛（弹窗没有分组数据是接线错误，静默空列表更难查）。
 */
export function projectConfigGroups(): ProjectConfigGroupsRegistry {
  if (installed === undefined) throw new Error('project-config: 分组注册表未配置（apply() 必须先 configureProjectConfigGroups）')
  return installed
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 语言插件客户端半注册的项目配置分组（票 07 弹窗消费）。 */
    devtoolsProjectConfigGroups: ProjectConfigGroupsRegistry
  }
}
