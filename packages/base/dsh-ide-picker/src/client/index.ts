/**
 * `dsh-ide-picker` 的客户端半边：DSH 0.3 的目录流程占位适配器。
 *
 * 0.3 把「谁渲染目录选择对话框」从浏览器包挪进了
 * `dsh-host-directory-picker-auto` 的客户端半：官方
 * `dsh-client-ui-directory-picker-browse` 现在只注册 `directory.browser.web`
 * Factory，不再占用 ui-workspace 的三个 directoryFlow 槽。本仓库 patch 为了
 * 远程 / 反代场景停掉了 auto 行，于是 0.3 上这三个槽成了空槽：
 * 「添加工作区」/「选择工作区」的目录流程没有入口。
 * 0.4 又新增了第四个槽 `workspace.dialogs.directoryFlow`（编辑工作区对话框的
 * 「添加文件夹」），同样由 auto 的客户端半负责占槽，这里一并补上。
 *
 * 这里注册一个 **priority 1（最低优先级）** 的占位组件，四个槽都指向它；
 * 它只把 owner props 转发给 0.3 官方 browse Factory：
 *
 * - 0.3：官方 browse 只注册 Factory、不占槽 → 本占位生效；
 * - 0.2.2：官方 browse 客户端仍以 priority 0 占用同一槽 → 本占位被遮蔽，
 *   旧行为不变；
 * - 旧宿主（0.2 / 0.3）没有第四个槽：`slots.inject` 只等待，不会报错；
 * - 若有人重新启用 auto 行：auto 的客户端以 priority 0 占槽 → 仍由它按宿主
 *   事实选择 native/browse，本占位不会抢走。
 *
 * ⚠️ 不依赖 `directory.browser.web` 在 apply 时已经注册：客户端插件加载顺序
 * 不保证；本组件只在槽被渲染时才调用它，此时官方 browse 客户端已随同批插件
 * 注册 Factory。保持纯函数、无副作用。
 */
import type { Context } from '@deepseek-ai/cordis'

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-picker'

/** 静态依赖：客户端根必须挂好 slots 服务。 */
export const inject = ['slots']

/** 目录流程槽的 owner props（结构化子集；不 import 平台包，兼容 0.2/0.3）。 */
export interface DirectoryFlowOwnerProps {
  readonly open: boolean
  readonly busy: boolean
  readonly onPicked: (path: string) => void
  readonly onCancel: () => void
  readonly onError: (message: string) => void
}

/** 槽组件拿到的标准渲染面 + owner props。 */
export interface DirectoryFlowOutletProps extends DirectoryFlowOwnerProps {
  readonly renderFactorySlot?: (
    name: string,
    props: DirectoryFlowOwnerProps,
    options: { readonly fallback: null },
  ) => unknown
}

/** ui-workspace 的四个 directoryFlow 槽（0.4 起第四个用于编辑工作区的「添加文件夹」）。 */
export const DIRECTORY_FLOW_SLOTS = [
  'conversation.hero.workspace.directoryFlow',
  'sidebar.workspaces.directoryFlow',
  'workspace.picker.directoryFlow',
  'workspace.dialogs.directoryFlow',
] as const

/**
 * 占位组件：把目录流程交给官方 browse Factory（`directory.browser.web`）。
 *
 * @param props - 槽运行时传入的 owner props 与 renderFactorySlot。
 * @returns 官方 browse 对话框的 Factory occurrence。
 */
export function DirectoryFlowOutlet(props: DirectoryFlowOutletProps): unknown {
  return props.renderFactorySlot?.(
    'directory.browser.web',
    {
      open: props.open,
      busy: props.busy,
      onPicked: props.onPicked,
      onCancel: props.onCancel,
      onError: props.onError,
    },
    { fallback: null },
  )
}

/** `slots` 服务里本客户端用到的最小面。 */
interface SlotsLike {
  inject(name: string, callback: () => () => void): unknown
  register(options: { name: string; priority?: number }, component: unknown): () => void
}

/**
 * 挂载客户端半。
 *
 * @param ctx - 客户端根上下文。
 */
export function apply(ctx: Context): void {
  const slots = (ctx as unknown as { slots?: SlotsLike }).slots
  if (slots === undefined) return
  for (const nameKey of DIRECTORY_FLOW_SLOTS) {
    slots.inject(nameKey, () => slots.register({ name: nameKey, priority: 1 }, DirectoryFlowOutlet))
  }
}
