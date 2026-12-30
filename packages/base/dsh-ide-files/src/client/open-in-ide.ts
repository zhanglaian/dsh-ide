/**
 * **G1a：`file` target 右键「在 IDE 编辑器中打开」**。
 *
 * ## 只对本地、工作区内文件提供动作
 *
 * 平台 `file` target（`dsh-client-ui-context-menu`）携带
 * `{ sessionId, path, hostId?, line? }`。IDE 编辑器只打开本机、当前工作区里的文件：
 *
 * - `hostId !== undefined`（远端执行主机）→ **不提供动作**；
 * - 不在工作区根内（`workspaceRelativeOf` 判定工作区外 / `..` 逃逸）→ **不提供动作**；
 * - 工作区根还没解析出来 → 不提供（`resolve` 异步取根，`signal` 取消时返回空）。
 *
 * 所以菜单里只看得到「在这里适用」的项，不给一个点了必然失败的灰按钮。
 *
 * ## 打开走共享路由，不直接 `openAt`
 *
 * `run` 调 `open-route.ts` 的 `openWorkspaceFile`：空白会话长出内容区、右栏全屏
 * 走平台资源页、dirty 文档只激活不重载 —— 与文件树点击和 Follow 共用一套选路。
 * 失败时用 `contextMenus.notify` 给出可读原因（不吞错）。
 *
 * ## 不改变 DSH 对话文件链接的默认点击
 *
 * 单击文件提及仍由平台 `chatFileMentions` 打开右栏预览；这里只新增右键菜单项。
 */
import { workspaceRelativeOf } from '@zhangzhian/dsh-ide-shared/path-link'
import { t } from './locale/index.js'
import type { OpenFileOutcome, OpenFileRequest } from './open-route.js'

/** 菜单贡献 id（同一 target 内唯一）。 */
export const OPEN_IN_IDE_MENU_ID = 'devtools-files.open-in-ide'

/** 菜单项图标在 `contextMenu.icon` keyed 槽里的 key。 */
export const OPEN_IN_IDE_ICON_KEY = 'devtools-files.open-in-ide'

/**
 * 排序位：平台 `open-in-app.file` 是 100、`file-actions.file` 是 200；
 * 150 落在「系统应用打开」与「文件操作」之间，离文件引用最近的位置。
 */
export const OPEN_IN_IDE_MENU_ORDER = 150

/** 右键 `file` target（兼容 0.4 的 `hostId`；老版本类型里没有它）。 */
export interface FileMenuTargetLike {
  readonly sessionId: string
  readonly path: string
  readonly hostId?: string | undefined
  readonly line?: number | undefined
}

/** 本包用到的 `contextMenus` 结构面（不 import 平台运行时模块）。 */
export interface ContextMenusLike {
  register(contribution: {
    readonly id: string
    readonly target: 'file'
    readonly order: number
    readonly resolve: (
      target: FileMenuTargetLike,
      signal?: AbortSignal,
    ) => readonly ContextMenuActionLike[] | Promise<readonly ContextMenuActionLike[]>
  }): () => void
  notify(text: string, success?: boolean): void
}

/** 菜单动作（平台 `MenuAction` 的子集）。 */
export interface ContextMenuActionLike {
  readonly id: string
  readonly label: string
  readonly icon?: { readonly key: string }
  readonly failureLabel?: string
  readonly run?: () => void | Promise<void>
}

/** 注册菜单动作所需的依赖（测试可注入假实现）。 */
export interface OpenInIdeDeps {
  /** 同步读已缓存的工作区根。 */
  readonly cachedRootOf: (sessionId: string) => string | undefined
  /** 异步解析工作区根。 */
  readonly rootOf: (sessionId: string, signal?: AbortSignal) => Promise<string | undefined>
  /** 共享打开路由（`openWorkspaceFile`）。 */
  readonly open: (request: OpenFileRequest) => Promise<OpenFileOutcome>
}

/** 菜单准备被取消了吗（函数包一层：await 之后 `signal.aborted` 可能已变）。 */
function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}

/**
 * 把打开失败的结果转成一句可读提示。
 *
 * @param outcome - 打开结果（`undefined` = 抛出）。
 * @param candidate - 原始路径（工作区外提示里带上）。
 * @returns 已本地化的消息。
 */
export function openInIdeFailureMessage(outcome: OpenFileOutcome | undefined, candidate: string): string {
  if (outcome !== undefined && !outcome.ok) {
    if (outcome.reason === 'outside-workspace') {
      return t('openInIde.outsideWorkspace', { path: outcome.candidate ?? candidate })
    }
    if (outcome.reason === 'no-root') return t('openInIde.noRoot')
  }
  return t('openInIde.failed')
}

/**
 * 注册 `file` target 的「在 IDE 编辑器中打开」贡献。
 *
 * @param menus - `contextMenus` 服务面。
 * @param deps - 根目录解析 + 打开路由。
 * @returns 注销函数。
 */
export function registerOpenInIde(menus: ContextMenusLike, deps: OpenInIdeDeps): () => void {
  return menus.register({
    id: OPEN_IN_IDE_MENU_ID,
    target: 'file',
    order: OPEN_IN_IDE_MENU_ORDER,
    resolve: async (target, signal) => {
      // 远端执行主机：IDE 编辑器打不开那台机器上的文件 → 不提供。
      if (target.hostId !== undefined) return []
      if (typeof target.path !== 'string' || target.path.trim() === '') return []
      if (isAborted(signal)) return []

      let root = deps.cachedRootOf(target.sessionId)
      if (root === undefined || root === '') {
        try {
          root = await deps.rootOf(target.sessionId, signal)
        } catch {
          root = undefined
        }
      }
      if (isAborted(signal)) return []
      if (root === undefined || root === '') return []

      // 工作区外的文件不提供动作（IDE 编辑器只打开工作区内文件）。
      const relative = workspaceRelativeOf(root, target.path)
      if (relative === undefined || relative === '') return []

      const line =
        typeof target.line === 'number' && Number.isFinite(target.line) && target.line > 0
          ? Math.trunc(target.line)
          : undefined
      return [
        {
          id: 'open',
          label: t('openInIde.menu'),
          icon: { key: OPEN_IN_IDE_ICON_KEY },
          failureLabel: t('openInIde.failed'),
          run: async () => {
            let outcome: OpenFileOutcome | undefined
            try {
              outcome = await deps.open({
                sessionId: target.sessionId,
                path: target.path,
                ...(line === undefined ? {} : { line }),
                // 主动打开 = 固定页签（与 openAt 的既有语义一致）。
                mode: 'pin',
              })
            } catch {
              outcome = undefined
            }
            if (outcome !== undefined && !outcome.ok && outcome.reason === 'stale') return
            if (outcome === undefined || !outcome.ok) {
              menus.notify(openInIdeFailureMessage(outcome, target.path), false)
              return
            }
            if (outcome.dirty && outcome.target === 'content') {
              // 打开成功但文件有未保存改动：没有从磁盘重载，给用户一句说明。
              menus.notify(t('openInIde.dirty', { path: outcome.relativePath }), false)
            }
          },
        },
      ]
    },
  })
}
