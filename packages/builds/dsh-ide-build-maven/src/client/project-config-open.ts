/**
 * 「打开项目配置」的客户端入口（票 08）。
 *
 * Maven 页在"这个工作区没有 pom / 没配 Maven"时给一条可点击的下一步；弹窗
 * 所有者在 workbench bundle，跨 bundle 只能走根上下文服务
 * `devtoolsProjectConfig`（workbench 提供，形状见其 `project-config/open-service.ts`）。
 *
 * 服务缺席（没装 workbench）时返回 undefined：按钮不渲染 / 点了只给提示，
 * 绝不报错 —— Maven 页在没有面板壳的组合里本来就不该出现。
 */
import type { Context } from '@deepseek-ai/cordis'

/** 服务面（结构类型；不 import 兄弟 bundle 的实现）。 */
export interface ProjectConfigOpenFace {
  open(sessionId: string, group?: 'toolchain' | 'env' | 'run' | 'language'): string | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 由 workbench 客户端提供；缺席时 Maven 页不给「去配置」入口。 */
    devtoolsProjectConfig?: ProjectConfigOpenFace
  }
}

/** 当前可用的打开动作。 */
let face: ProjectConfigOpenFace | undefined

/**
 * 安装 / 卸载服务面。
 * @param next - 服务或 undefined。
 */
export function setProjectConfigOpen(next: ProjectConfigOpenFace | undefined): void {
  face = next
}

/**
 * 打开项目配置（缺配置提示用）。
 * @param sessionId - 目标会话。
 * @param group - 初始分组。
 * @returns `undefined` = 已打开/服务缺席；否则是可读原因。
 */
export function openProjectConfigAt(
  sessionId: string,
  group?: 'toolchain' | 'env' | 'run' | 'language',
): string | undefined {
  return face?.open(sessionId, group)
}

/**
 * 服务在不在（决定按钮是否渲染）。
 * @returns 可用时为 true。
 */
export function projectConfigOpenAvailable(): boolean {
  return face !== undefined
}
