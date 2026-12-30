/**
 * 「把工作区里的一个文件**打开到看得见的地方**」 —— G1a 右键打开与 G1b Follow
 * 共用的打开路由。
 *
 * ## 为什么不直接调 `openAt` / `openLink`
 *
 * `view/nav.ts` 的 `openAt` / `openLink` 只有「登记行号 + `openFile`」两步：
 *
 * - 它们不走 `chooseOpenTarget`：空白会话（`hero` / `settling`）里平台的
 *   `conversation.view` 根本没渲染，`openFile` 注册的编辑器页签没人画；
 * - 也不看右栏全屏：手机上右栏盖住了内容区，`openFile` 成功但用户什么也看不见；
 * - 更不会处理 dirty 文档：`openFile` 每次都会换 `seq`（让查看器重挂重读），
 *   对一份还有未保存改动的文档来说这就是**把用户编辑丢进垃圾桶**。
 *
 * 所以这里把 FilesPanel 的选路逻辑（`chooseOpenTarget` / `runOpenTarget` /
 * `ensureEditorArea` / 资源页) 和 dirty 保护收成一个可单测的函数，供右键菜单和
 * Follow 控制器共同调用；**不改** `openAt` / `openLink` 的既有语义。
 *
 * ## 打开策略（dirty 文档绝不自动重载）
 *
 * 1. 文件已在该会话里打开且当前 dirty → **只激活已有页签**（不换 `seq`、不重读
 *    磁盘）；如果带了行号，照常登记 reveal（已挂载的编辑器会滚动，不改内容）；
 * 2. 文件已打开且干净 → 重新 `openFile`（换 `seq` 让查看器重读，拿到 Agent 写完
 *    的新内容），固定页签仍用 `pin`，预览页签按调用方偏好；
 * 3. 文件没打开 → 按调用方偏好开新页签（右键打开用 `pin`，Follow 用预览 `single`，
 *    不挤占用户固定好的页签）。
 *
 * 目标「资源页」（右栏全屏 / 空白会话长不出内容区）时交给平台的资源导航：
 * 平台预览自己读盘，不碰我们编辑器里的 dirty 文档。
 *
 * ## 路径与工作区判定
 *
 * 候选路径可以是绝对路径，也可以是相对 `base`（Follow 传当前会话的
 * workingDirectory）或工作区根的相对路径。最终一律用 `workspaceRelativeOf`
 * 做包含判定：工作区外 / 非法（`..` 逃逸、跨盘）**不打开**，返回可读失败原因。
 */
import { workspaceRelativeOf } from '@zhangzhian/dsh-ide-shared/path-link'
import { runOpenTarget } from './tabs/open-target.js'
import { fileAddressFor } from './tabs/resource.js'

/** 打开模式：`'single'` = 预览槽，`'pin'` = 固定页签。 */
export type OpenFileMode = 'single' | 'pin'

/** 一个已打开文件页签的引用（给 store 的 `findOpenTab` 用）。 */
export interface OpenTabRef {
  readonly id: string
  readonly kind: 'preview' | 'pinned'
}

/** 打开一个工作区文件的请求。 */
export interface OpenFileRequest {
  /** 会话 id（决定工作区根、页签集与资源地址）。 */
  readonly sessionId: string
  /** 绝对路径，或相对 `base` / 工作区根的路径。 */
  readonly path: string
  /** 相对路径的基准（Follow 传会话 workingDirectory）；省略 = 工作区根。 */
  readonly base?: string | undefined
  /** 1 起行号；仅在走内容区编辑器时用于定位。 */
  readonly line?: number | undefined
  /** 没打开过该文件时用哪种页签；默认预览（`'single'`）。 */
  readonly mode?: OpenFileMode | undefined
  /**
   * 异步解析根目录 / 等待期间是否仍作数。
   *
   * Follow 在会话切换、关闭开关、卸载或更新的事件到来时要能放弃**尚未执行**的
   * 打开；所有 `await` 之后、真正调用打开动作之前都会检查它。
   */
  readonly isActive?: (() => boolean) | undefined
}

/** 打开结果。 */
export type OpenFileOutcome =
  | {
      readonly ok: true
      /** 实际落点：中间内容区编辑器，或平台右栏资源页。 */
      readonly target: 'content' | 'resource'
      /** 归一后的工作区相对路径。 */
      readonly relativePath: string
      /** 走内容区时：文档是否 dirty（因此没有重新载入）。 */
      readonly dirty: boolean
    }
  | {
      readonly ok: false
      readonly reason: 'stale' | 'no-root' | 'outside-workspace' | 'invalid-path'
      /** 失败时保留候选路径，供调用方拼可读提示。 */
      readonly candidate?: string | undefined
    }

/** 打开路由的注入端口（测试喂假实现，真实实现由 `index.tsx` 接出）。 */
export interface OpenRoutePorts {
  /** 同步读已缓存的工作区根（没有则 undefined）。 */
  readonly cachedRootOf: (sessionId: string) => string | undefined
  /** 异步解析工作区根（结果应进缓存）。 */
  readonly rootOf: (sessionId: string, signal?: AbortSignal) => Promise<string | undefined>
  /** 刷新内容区页签条可用性（诊断用，并让选路与现有点击一致）。 */
  readonly probeStrip: () => void
  /** 读内容区当前 phase（`active | hero | settling | undefined`）。 */
  readonly readContentPhase: () => string | undefined
  /** 页签条当前是否可用（`probeStrip` 之后读）。 */
  readonly isStripAvailable: () => boolean
  /** 右栏是否全屏盖住内容区。 */
  readonly isSidebarFullscreen: () => boolean
  /** 空白会话能否长出内容区（`ensureEditorArea(sessionId)`）。 */
  readonly ensureEditorArea: (sessionId: string) => boolean
  /** 该文件当前是否有未保存改动。 */
  readonly isPathDirty: (sessionId: string, path: string) => boolean
  /** 找该会话里这个文件已打开的页签。 */
  readonly findOpenTab: (sessionId: string, path: string) => OpenTabRef | undefined
  /** 只激活已有页签（不重开、不换 seq）。 */
  readonly activateOpenTab: (sessionId: string, id: string) => boolean
  /** 登记按行定位请求（编辑器挂载后会消费）。 */
  readonly requestReveal: (sessionId: string, path: string, line: number) => void
  /** 内容区打开（真实实现 = `openFile`）。 */
  readonly openContent: (
    input: { readonly sessionId: string; readonly path: string; readonly root: string },
    mode: OpenFileMode,
  ) => void
  /** 平台右栏资源导航；注入面缺失时省略（选路兜底回内容区）。 */
  readonly openResource?: ((address: string) => void) | undefined
}

/**
 * 把已打开的页签激活 / 或按偏好重新打开（内容区路径）。
 *
 * @param sessionId - 会话 id。
 * @param relativePath - 工作区相对路径。
 * @param root - 工作区根。
 * @param request - 调用方请求（行号 / 偏好）。
 * @param ports - 路由端口。
 * @returns 是否因为 dirty 而跳过了重新载入。
 */
function openInContentArea(
  sessionId: string,
  relativePath: string,
  root: string,
  request: OpenFileRequest,
  ports: OpenRoutePorts,
): boolean {
  const dirty = ports.isPathDirty(sessionId, relativePath)
  const line = request.line
  const reveal = (): void => {
    if (line !== undefined && Number.isFinite(line) && Math.trunc(line) > 0) {
      ports.requestReveal(sessionId, relativePath, Math.trunc(line))
    }
  }
  const existing = ports.findOpenTab(sessionId, relativePath)
  if (dirty) {
    // ★ 不重开（`openFile` 会换 seq → 查看器重挂 → 从磁盘重读 → 丢弃本地编辑）。
    //   只把已有页签激活；没有页签时宁可不打开，也不制造一次隐含重载。
    if (existing !== undefined) {
      reveal()
      ports.activateOpenTab(sessionId, existing.id)
    }
    return true
  }
  reveal()
  const preferred = request.mode ?? 'single'
  // 固定页签必须继续用 `pin`（用 `single` 会额外造出一个同路径的预览页签）。
  const mode: OpenFileMode = existing?.kind === 'pinned' ? 'pin' : preferred
  ports.openContent({ sessionId, path: relativePath, root }, mode)
  return false
}

/**
 * 解析路径并打开一个工作区文件（G1a / G1b 共用）。
 *
 * @param request - 打开请求。
 * @param ports - 注入端口。
 * @returns 打开结果（工作区外 / 无根 / 已过期都返回可辨别的失败）。
 */
export async function openWorkspaceFile(
  request: OpenFileRequest,
  ports: OpenRoutePorts,
): Promise<OpenFileOutcome> {
  const active = (): boolean => request.isActive === undefined || request.isActive()
  if (!active()) return { ok: false, reason: 'stale' }

  let root = ports.cachedRootOf(request.sessionId)
  if (root === undefined || root === '') {
    try {
      root = await ports.rootOf(request.sessionId)
    } catch {
      root = undefined
    }
  }
  if (!active()) return { ok: false, reason: 'stale' }
  if (root === undefined || root === '') return { ok: false, reason: 'no-root' }

  const base = request.base === undefined || request.base === '' ? undefined : request.base
  const relative = workspaceRelativeOf(root, request.path, base)
  if (relative === undefined || relative === '') {
    return { ok: false, reason: 'outside-workspace', candidate: request.path }
  }

  ports.probeStrip()
  const phase = ports.readContentPhase()
  const needsGrow = phase === 'hero' || phase === 'settling' || phase === 'blank'
  // 与 tree/FilesPanel.tsx 同一套判定：空白会话先尝试长出内容区，长不出来才走资源页。
  const canGrow = needsGrow ? ports.ensureEditorArea(request.sessionId) : false
  if (!active()) return { ok: false, reason: 'stale' }

  let dirty = false
  const openResource = ports.openResource
  const target = runOpenTarget({
    isStripAvailable: () => ports.isStripAvailable(),
    isSidebarFullscreen: () => ports.isSidebarFullscreen(),
    readContentPhase: () => phase,
    canGrow: () => canGrow,
    openContent: () => {
      dirty = openInContentArea(request.sessionId, relative, root ?? '', request, ports)
    },
    ...(openResource === undefined
      ? {}
      : { openResource: () => openResource(fileAddressFor(request.sessionId, root ?? '', relative)) }),
  })

  return {
    ok: true,
    target,
    relativePath: relative,
    dirty: target === 'content' ? dirty : false,
  }
}
