/**
 * 「浏览…」的目录选择能力（票 07 工具链分组）。
 *
 * ## 平台有两条现成的选择器，但都不是本包的依赖
 *
 * 1. `ctx.uiWorkspace.pickDirectory()` —— 平台工作区界面的**原生目录选择器**
 *    （桌面端弹 OS 对话框；由 `dsh-client-ui-directory-picker-native` 的后端提供）。
 *    这是最贴近 IDEA「浏览…」的行为。
 * 2. `ctx.remote.directoryPicker.pick(signal)` —— 宿主目录选择器的 Remote 面
 *    （ADR-0008 的 browse/native 后端二选一；远端部署走它）。
 *
 * 本包**不**把这两个平台包写进 `package.json`（peer 依赖已经很长了，而且工作台
 * 在没有工作区 UI 的环境里也要能加载），所以按仓库既有的跨 bundle 做法做**结构
 * 探测**：服务在就调，不在就返回 undefined，UI 退化成「路径输入框」（票面允许的
 * fallback）。探测在**打开弹窗时**做一次，不在渲染期做。
 *
 * ## 为什么是 `ctx` 而不是 import
 *
 * 工作台客户端半没有保存宿主上下文（`apply(ctx)` 的 ctx 只在入口函数里）。
 * `open-service.ts` 在 `apply` 里被调用时顺手把 ctx 收口到这里 —— 那个文件本来就
 * 是「把弹窗打开入口挂到根上下文」的地方，放同一件事最不意外。
 */

/** 目录选择面：选到返回绝对路径，取消返回 null。 */
export interface ProjectConfigDirectoryPicker {
  pick(): Promise<string | null>
}

/** `ctx.get` 的结构子集（测试直接传假 ctx）。 */
export interface ServiceLookupLike {
  get(name: string): unknown
}

/** `uiWorkspace` 上我们真正用到的成员（结构子集）。 */
interface UiWorkspaceLike {
  pickDirectory?: () => Promise<string | null>
}

/** `remote.directoryPicker` 上我们真正用到的成员（结构子集）。 */
interface RemoteDirectoryPickerLike {
  pick?: (signal: AbortSignal) => Promise<string | null>
}

/**
 * 从客户端上下文解析目录选择能力。
 *
 * @param ctx - 客户端根上下文（没有时返回 undefined → 路径输入 fallback）。
 * @returns 可用的选择面；平台没提供时 undefined。
 */
export function resolveDirectoryPicker(ctx: ServiceLookupLike | undefined): ProjectConfigDirectoryPicker | undefined {
  if (ctx === undefined) return undefined

  // ① 工作区 UI 的原生选择器（桌面端体验最好）。
  const uiWorkspace = ctx.get('uiWorkspace') as UiWorkspaceLike | undefined
  if (uiWorkspace !== undefined && typeof uiWorkspace.pickDirectory === 'function') {
    const picker = uiWorkspace
    return {
      pick: async () => {
        const picked = await picker.pickDirectory?.()
        return typeof picked === 'string' && picked !== '' ? picked : null
      },
    }
  }

  // ② 宿主目录选择器的 Remote 面（远端部署 / 没有工作区 UI 时）。
  const remote = ctx.get('remote.directoryPicker') as RemoteDirectoryPickerLike | undefined
  if (remote !== undefined && typeof remote.pick === 'function') {
    const picker = remote
    return {
      pick: async () => {
        // 单次用户动作：给一个不会提前 abort 的 signal（取消由用户关掉对话框完成）。
        const picked = await (picker.pick as (signal: AbortSignal) => Promise<string | null>)(new AbortController().signal)
        return typeof picked === 'string' && picked !== '' ? picked : null
      },
    }
  }

  return undefined
}
