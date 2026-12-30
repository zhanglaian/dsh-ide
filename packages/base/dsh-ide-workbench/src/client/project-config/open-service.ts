/**
 * 「打开项目配置」的**客户端服务**（票 08 / D-B5-5）。
 *
 * 为什么做成服务：Maven 页（lang-java client）与运行配置（runs client）都要在
 * "缺配置"时就地给一条可点击的下一步，但它们拿不到本包的模块（跨 bundle 只有
 * 字符串服务键）。本包是弹窗的所有者，于是把「按 sessionId 打开对应分组」包成
 * `devtoolsProjectConfig` 挂在根上下文上，消费方 `ctx.inject` 等它出现即可。
 *
 * 工作区路径/标题从 `ctx.sessions.list` 反查：项目配置端点仍是 session 作用域
 * （03 契约），所以只要拿到这个会话的 cwd 就够了。
 */
import type { Context } from '@deepseek-ai/cordis'
import { openProjectConfig } from './store.js'
import type { ConfigGroupId } from './model.js'

/**
 * 弹窗运行期可用的客户端上下文（票 07）。
 *
 * 弹窗挂在 `shell.overlay` 的常驻组件里，拿不到 `apply(ctx)` 的 ctx；而「浏览…」
 * 需要平台目录选择服务（`uiWorkspace.pickDirectory` / `remote.directoryPicker`）。
 * 本文件本来就是「把弹窗打开入口挂到根上下文」的地方，顺手把 ctx 收口在这里，
 * 由 `ProjectConfigDialog` 在打开时读取（`pick.ts` 做结构探测，平台没提供就退化
 * 成路径输入框）。卸载时清掉，避免 HMR 后指向旧上下文。
 */
let runtimeContext: Context | undefined

/**
 * 装/卸弹窗运行期上下文。
 * @param ctx - 客户端根上下文；undefined = 卸载。
 */
export function configureProjectConfigRuntime(ctx: Context | undefined): void {
  runtimeContext = ctx
}

/**
 * 取弹窗运行期上下文。
 * @returns 客户端上下文；未配置时 undefined（降级路径）。
 */
export function projectConfigRuntime(): Context | undefined {
  return runtimeContext
}

/** 服务面：打开失败时返回可读原因（调用方据此给提示，不静默）。 */
export interface ProjectConfigOpenFace {
  /**
   * 打开项目配置弹窗并落到某个分组。
   * @param sessionId - 目标会话。
   * @param group - 初始分组（省略 = 弹窗默认）。
   * @returns `undefined` = 已打开；否则是可读原因。
   */
  open(sessionId: string, group?: ConfigGroupId): string | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 项目配置弹窗的打开入口（wordbench 客户端提供；票 08）。 */
    devtoolsProjectConfig: ProjectConfigOpenFace
  }
}

/** `ctx.sessions.list` 的结构子集。 */
interface SessionsListLike {
  readonly list: {
    getSnapshot(): { readonly items: readonly { readonly sessionId: string; readonly cwd?: string }[] }
  }
}

/**
 * 造服务实现。
 * @param ctx - 客户端根上下文。
 * @returns 服务面。
 */
export function projectConfigOpenService(ctx: Context): ProjectConfigOpenFace {
  configureProjectConfigRuntime(ctx)
  return {
    open(sessionId, group) {
      const sessions = ctx.get('sessions') as SessionsListLike | undefined
      const entry = sessions?.list.getSnapshot().items.find((item) => item.sessionId === sessionId)
      const cwd = entry?.cwd
      if (cwd === undefined || cwd === '') {
        return 'This session has no workspace folder yet, so the project configuration cannot be opened.'
      }
      const normalized = cwd.replaceAll('\\', '/').replace(/\/+$/u, '')
      openProjectConfig({
        sessionId,
        workspacePath: normalized,
        workspaceTitle: normalized.split('/').at(-1) ?? normalized,
        ...(group === undefined ? {} : { group }),
      })
      return undefined
    },
  }
}
