/**
 * 「在应用中打开」—— **本机才有的能力**。
 *
 * ## 能力来自谁
 *
 * 平台自己的 `dsh-client-ui-open-in-app` 就是做这件事的。这个能力在 DSH 0.3
 * 换过一次 Remote 位置，两代都要认：
 *
 * - DSH 0.2.x：`remote.session.canOpenWorkspacePath()` /
 *   `remote.session.openWorkspacePath({ path, action, application })`。
 * - DSH 0.3.x：`remote.desktopFiles.canOpen()` /
 *   `remote.desktopFiles.open({ path, action: 'reveal'?, application? })`。
 *
 * `canOpen*` —— 宿主**有没有桌面**（Electron / 本机）。浏览器里访问远程宿主时
 * 是 `false`，所以这条能力天然"只在本地出现"。`open*` —— `open` 交给系统关联
 * 应用，`reveal` 在文件管理器里定位。
 *
 * ⚠️ 0.3 的 `remote.session` 仍然存在，但已经没有那两个方法了。以前把整个
 * `session` 当能力面传进来、`useHostDesktop()` 里直接调用，结果是渲染 FilesPane
 * 时同步抛 `face.canOpenWorkspacePath is not a function`，slot entry 崩掉，整个
 * 「文件」图标从 IDE 面板的图标列里消失。所以这里必须在入口**按形状挑能力**，
 * 并且探测失败只能收敛成"没有桌面"，不能把异常抛进 React 的 effect。
 *
 * 我们**不重新实现**这套：桌面探测、默认应用、启动占用状态都在平台里。
 * 这里只做三件事：可选地拿到命名空间、把"有没有桌面"读一次、把失败收敛成布尔。
 *
 * ## 为什么不是 `inject`
 *
 * `remote.session` / `remote.desktopFiles` 都由平台插件挂载。把它们写进静态
 * `inject`，只要那个包没加载，整个插件的回调都不跑 —— 文件面板会**整个消失**。
 * 所以两个命名空间都走可选注入（和 `remote.git` 同一条纪律），拿不到就只是
 * 没有这个菜单项。
 *
 * ## 为什么按页缓存
 *
 * 宿主的"有没有桌面"在一页生命周期里不会变（换了宿主得刷新页面），
 * 所以读一次就够了；每个面板挂载都问一遍只会增加无意义的 IPC。
 */
import { useEffect, useState } from 'react'

/** `canOpen*` 的返回形状（两代 Remote 都遵守 `{ ok, value? }`）。 */
export interface HostDesktopAvailability {
  readonly ok: boolean
  readonly value?: boolean
}

/** `open*` 的返回形状。 */
export interface HostDesktopOpenResult {
  readonly ok: boolean
}

/** 调用方交出来的打开请求；`'open'` 是默认动作，可以省略。 */
export interface HostDesktopOpenRequest {
  readonly path: string
  readonly action?: 'open' | 'reveal'
  readonly application?: string
}

/** 本模块对界面暴露的**统一能力面**（形状沿用旧 Session Remote）。 */
export interface HostDesktopFace {
  readonly canOpenWorkspacePath: () => Promise<HostDesktopAvailability>
  readonly openWorkspacePath: (request: HostDesktopOpenRequest) => Promise<HostDesktopOpenResult>
}

/** DSH 0.3 的 `remote.desktopFiles` 里我们用到的两个方法（结构类型，不 import 平台包）。 */
interface DesktopFilesRemote {
  canOpen(): Promise<HostDesktopAvailability>
  open(request: {
    readonly path: string
    readonly action?: 'reveal'
    readonly application?: string
  }): Promise<HostDesktopOpenResult>
}

/** DSH 0.2.x 的 `remote.session` 里我们用到的两个方法。 */
interface SessionDesktopRemote {
  canOpenWorkspacePath(): Promise<HostDesktopAvailability>
  openWorkspacePath(request: HostDesktopOpenRequest): Promise<HostDesktopOpenResult>
}

/**
 * 判断一个值是不是对象。
 *
 * @param value - 任意值。
 * @returns 非 null 对象时为 `true`。
 */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * 平台上是不是 DSH 0.3 的 `desktopFiles` 能力面。
 *
 * @param value - 候选对象。
 * @returns 两个方法都是函数时为 `true`。
 */
function isDesktopFilesRemote(value: unknown): value is DesktopFilesRemote {
  return isObject(value) && typeof value['canOpen'] === 'function' && typeof value['open'] === 'function'
}

/**
 * 平台上是不是 DSH 0.2.x 的 `session` 能力面。
 *
 * @param value - 候选对象。
 * @returns 两个旧方法都还在时为 `true`。
 */
function isSessionDesktopRemote(value: unknown): value is SessionDesktopRemote {
  return (
    isObject(value) &&
    typeof value['canOpenWorkspacePath'] === 'function' &&
    typeof value['openWorkspacePath'] === 'function'
  )
}

/**
 * 把统一请求翻译成 DSH 0.3 的 `desktopFiles.open` 请求。
 *
 * 新 API 的 `action` 只接受 `'reveal'`，默认打开用**省略 action** 表示；旧调用方
 * 显式写 `action: 'open'`，这里要丢掉。
 *
 * @param request - 统一请求。
 * @returns `desktopFiles.open` 的请求体。
 */
function desktopFileOpenRequest(request: HostDesktopOpenRequest): {
  readonly path: string
  readonly action?: 'reveal'
  readonly application?: string
} {
  const converted: { path: string; action?: 'reveal'; application?: string } = { path: request.path }
  if (request.action === 'reveal') converted.action = 'reveal'
  if (request.application !== undefined) converted.application = request.application
  return converted
}

/**
 * 从 Remote 命名空间里挑出可用的桌面打开能力。
 *
 * 优先 DSH 0.3 的 `desktopFiles`；它缺席（或形状不完整）时回退旧的 `session`。
 * 两代都没有这两个方法时返回 `undefined` —— 调用方据此不安装能力面，而不是
 * 把一个缺方法的对象塞进去、等渲染时炸掉。
 *
 * @param remote - `{ desktopFiles?, session? }` 形状的 Remote 片段。
 * @returns 统一能力面，或 `undefined`。
 */
export function hostDesktopFaceOf(remote: unknown): HostDesktopFace | undefined {
  if (!isObject(remote)) return undefined
  const desktopFiles = remote['desktopFiles']
  if (isDesktopFilesRemote(desktopFiles)) {
    return {
      canOpenWorkspacePath: () => desktopFiles.canOpen(),
      openWorkspacePath: (request) => desktopFiles.open(desktopFileOpenRequest(request)),
    }
  }
  const session = remote['session']
  if (isSessionDesktopRemote(session)) {
    return {
      canOpenWorkspacePath: () => session.canOpenWorkspacePath(),
      openWorkspacePath: (request) => session.openWorkspacePath(request),
    }
  }
  return undefined
}

/** 当前已挂载的能力面；平台没提供桌面打开能力时是 undefined。 */
let face: HostDesktopFace | undefined

/** 有没有桌面；`undefined` = 还没问过。 */
let availability: boolean | undefined

/** 正在进行的探测（并发调用共享）。 */
let probing: Promise<void> | undefined

/** 能力面代次：旧探测落地时如果已经换过 / 卸载过能力面，就丢弃结果。 */
let generation = 0

/** 订阅者（`useHostDesktop` 的重新渲染钩子）。 */
const listeners = new Set<() => void>()

/** 通知所有订阅者。 */
function notify(): void {
  for (const listener of listeners) listener()
}

/**
 * 装上一个能力面（`index.tsx` 在 `remote.desktopFiles` / 旧 `remote.session` 出现时调用）。
 *
 * @param next - 归一后的宿主桌面打开能力面。
 * @returns 只卸载**这一份**能力面的 disposer（后装的能力面不会被旧清理掀掉）。
 */
export function installHostDesktop(next: HostDesktopFace): () => void {
  generation += 1
  face = next
  availability = undefined
  probing = undefined
  notify()
  return () => {
    if (face === next) uninstallHostDesktop()
  }
}

/** 卸载（插件停用 / 服务消失）。 */
export function uninstallHostDesktop(): void {
  generation += 1
  face = undefined
  availability = undefined
  probing = undefined
  notify()
}

/**
 * 读一次"宿主有没有桌面"。
 *
 * @returns 探测完成（无论成功失败都不会 reject）。
 */
export function loadHostDesktop(): Promise<void> {
  const current = face
  if (current === undefined) return Promise.resolve()
  if (availability !== undefined) return Promise.resolve()
  if (probing !== undefined) return probing
  const startedAt = generation
  probing = (async () => {
    let available = false
    try {
      const result = await current.canOpenWorkspacePath()
      // `ok: false` / 抛错都按"没有桌面"处理：宁可少一个菜单项，也不要给一个
      // 点了必然失败的按钮。
      available = result.ok && result.value === true
    } catch {
      available = false
    }
    // 这次探测期间换过能力面 / 卸载过：结果已经不属于当前这一份，直接丢弃。
    if (generation !== startedAt) return
    availability = available
    probing = undefined
    notify()
  })()
  return probing
}

/**
 * 同步读当前结论。
 *
 * @returns `true` 表示宿主有桌面、可以交给系统应用打开。
 */
export function hostDesktopAvailable(): boolean {
  return availability === true
}

/**
 * React 版本：面板挂载时探测一次，结果回来就重渲染。
 *
 * @returns 宿主有没有桌面。
 */
export function useHostDesktop(): boolean {
  // 这里用 `useState` + 模块级订阅而不是 `useSyncExternalStore`：探测本身是
  // 一次性的异步副作用，订阅只是为了让"迟到的那次回答"能触发重渲染。
  const [available, setAvailable] = useState<boolean>(hostDesktopAvailable)
  useEffect(() => {
    const update = (): void => {
      setAvailable(hostDesktopAvailable())
    }
    listeners.add(update)
    void loadHostDesktop()
    update()
    return () => {
      listeners.delete(update)
    }
  }, [])
  return available
}

/**
 * 交给宿主打开 / 定位一个**绝对路径**。
 *
 * @param absolutePath - 宿主进程世界里的绝对路径。
 * @param action - `open`（系统关联应用）或 `reveal`（文件管理器里定位）。
 * @returns 宿主是否接受；没有能力面时 `false`。
 */
export async function openInHost(
  absolutePath: string,
  action: 'open' | 'reveal' = 'open',
): Promise<boolean> {
  if (face === undefined || absolutePath === '') return false
  try {
    const result = await face.openWorkspacePath({ path: absolutePath, action })
    return result.ok
  } catch {
    // 桌面桥不可达：Windows/macOS 的打开失败是**静默**的（和编辑器 URI 一样），
    // 调用方只拿到 false，界面上给一句提示即可。
    return false
  }
}
