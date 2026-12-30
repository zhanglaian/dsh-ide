/**
 * 「跳到某个文件的某一行」—— 给**兄弟插件**用的导航能力。
 *
 * 为什么需要它：底部「服务」的断点列表（IDEA 的 View Breakpoints）点一行应该
 * **打开对应源码并定位到那一行**。但编辑器组在 `dsh-ide-files` 这个独立
 * bundle 里，runs 拿不到它的模块，所以由文件插件在根上下文
 * `provide('devtoolsFilesNav', { openAt })`，runs 用 `ctx.get()` 可选地取。
 *
 * ## 为什么要"先登记再打开"
 *
 * `openFile()` 只负责页签；编辑器是**之后**才挂载的（还可能已经在打开同一个
 * 文件，此时不会重挂）。所以行号先放进一个**待定位队列**，编辑器挂载时取走
 * 并滚到那一行。
 *
 * ## 为什么不是"一次性 pending 槽"
 *
 * 第一版只有一个槽：`takeReveal(path)` 被**第一个**挂载的编辑器取走就清空。
 * 真机上出现两个问题：
 *
 * 1. Ctrl+点击跳转后文件打开了、**没有滚到方法**（用户原话："虽然跳转的文件
 *    对了，但是没有跳转到具体的那个方法位置"）。槽被别的实例（同一文件在
 *    另一分栏 / 先挂载后销毁的一次渲染）取走，真正给用户看的那份编辑器什么
 *    也没拿到；
 * 2. 目标编辑器**已经挂着**（比如 Alt+← 回到当前文件、或断点列表点同一行）时
 *    不会重挂，槽里的行号永远没人取 —— 请求静默丢失。
 *
 * 现在改成**按文档记账 + 订阅**：
 *
 * - `requestReveal` 按 `sessionId + path` 记下请求（带自增 id），并通知订阅者；
 * - 编辑器挂载时先查一次待办，**并且**订阅后续请求 —— 已经挂着的编辑器也能
 *   立刻响应；
 * - 应用成功后才 `settleReveal(id)` 清掉；清的时候校验 id，旧请求不会把新请求
 *   一起抹掉。
 */
import { outsideWorkspaceMessage, workspaceRelativeOf } from '@zhangzhian/dsh-ide-shared/path-link'
import { cachedWorkspaceRoot } from '../api.js'
import { openDocument, openFile } from '../tabs/store.js'


/** 一条待定位请求。 */
export interface RevealRequest {
  /** 自增 id（新旧请求靠它区分，旧请求不会抹掉新请求）。 */
  readonly id: number
  /** 会话 id。 */
  readonly sessionId: string
  /** 工作区相对路径或提供者文档 URI（已归一成正斜杠）。 */
  readonly path: string
  /** 1-based 行号。 */
  readonly line: number
}

/** 待定位请求表：`scrollKey` 形状的键 → 请求。 */
const reveals = new Map<string, RevealRequest>()

/** 订阅者（编辑器挂载期间监听新请求）。 */
const listeners = new Set<(request: RevealRequest) => void>()

/** 下一个请求 id。 */
let nextRevealId = 1

/**
 * 组装待办键（会话 + 归一后的路径）。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径 / 文档 URI。
 * @returns 键。
 */
function revealKey(sessionId: string, path: string): string {
  return `${sessionId}\u0000${path.replaceAll('\\', '/')}`
}

/**
 * 登记一条"打开后定位到第 N 行"的请求。
 *
 * 同一个文件连续登记时**后登记的生效**（比如用户点了断点 A 又点了断点 B）。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径 / 文档 URI。
 * @param line - 1-based 行号。
 * @returns 登记出来的请求（含 id，应用完交给 {@link settleReveal}）。
 */
export function requestReveal(sessionId: string, path: string, line: number): RevealRequest {
  const request: RevealRequest = {
    id: nextRevealId,
    sessionId,
    path: path.replaceAll('\\', '/'),
    line: Math.max(1, Math.trunc(line)),
  }
  nextRevealId += 1
  reveals.set(revealKey(sessionId, path), request)
  for (const listener of [...listeners]) listener(request)
  return request
}

/**
 * 看一眼某个文件有没有待定位请求（**不清除**）。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径 / 文档 URI。
 * @returns 请求；没有时 `undefined`。
 */
export function peekReveal(sessionId: string, path: string): RevealRequest | undefined {
  return reveals.get(revealKey(sessionId, path))
}

/**
 * 标记一条请求已经应用（只清掉它自己）。
 *
 * 编辑器可能有多个（分栏里同一文件的两份视图）：第一个应用完就清掉，第二个
 * 会读到 `undefined`，不会重复跳一次。旧请求的 `settle` 也不会误删新请求 ——
 * 键相同但 id 不同时什么都不做。
 *
 * @param id - {@link requestReveal} 返回的 id。
 */
export function settleReveal(id: number): void {
  for (const [key, request] of reveals) {
    if (request.id === id) reveals.delete(key)
  }
}

/**
 * 订阅新的定位请求。
 *
 * 编辑器**挂载期间**订阅：目标文件已经打开、不会再重挂时，靠这条通知把视口
 * 滚过去（否则请求会一直躺在表里，用户看到"文件对了但没跳到方法"）。
 *
 * @param listener - 新请求到达时调用。
 * @returns 退订函数。
 */
export function subscribeReveal(listener: (request: RevealRequest) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 清空全部待办（测试用）。 */
export function resetReveals(): void {
  reveals.clear()
}

/**
 * 打开一个文件并定位到某一行。
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @param line - 行号（1-based）。
 */
export function openAt(sessionId: string, path: string, line: number): void {
  const normalized = path.replaceAll('\\', '/')
  // ★ 先登记再打开：openFile 可能同步触发 React 更新，编辑器挂载时才能取到。
  requestReveal(sessionId, normalized, line)
  openFile({ sessionId, path: normalized, root: cachedWorkspaceRoot(sessionId) ?? '' }, 'pin')
}

/**
 * 打开一个**提供者文档**（今天只有 jdt 类源码）并定位到某一行（票 13b：`Alt+←` 回到 jar 源码）。
 *
 * 文档页签的"路径"就是文档 URI，所以待定位行也按 URI 记；页签里的编辑器用同一个
 * URI 当 `path`，挂载时 `peekReveal` 就能取走并滚过去。
 * @param sessionId - 会话 id。
 * @param uri - 文档 URI（页签稳定 key）。
 * @param line - 行号（1-based）。
 */
export function openDocumentAt(sessionId: string, uri: string, line: number): void {
  requestReveal(sessionId, uri, line)
  openDocument({ sessionId, uri })
}

/** `openLink` 的选项（来自终端/控制台里 `path:line[:col]` 的解析结果）。 */
export interface FilesNavLinkOptions {
  /** 行号（1 起）；省略时只打开文件不定位。 */
  readonly line?: number
  /** 列号（1 起；目前只用于保留语义，编辑器定位用行）。 */
  readonly column?: number
  /** 相对路径的基准（终端 cwd / 文档目录，绝对路径）；省略 = 工作区根。 */
  readonly base?: string
}

/**
 * 打开一段**文本链接**（终端/控制台里的 `path:line[:col]`，票 18）。
 *
 * 与 {@link openAt} 的区别：这里接受"文本里原样的路径"（可能是相对路径、
 * 也可能是绝对路径），先按工作区做**包含判定**：
 * - 在工作区内 → 归一成相对路径打开并定位；
 * - 在工作区外 / 非法（`..` 逃逸、跨盘）→ **不打开**，返回可读原因。
 *
 * @param sessionId - 会话 id。
 * @param candidate - 文本里的路径原文。
 * @param options - 行/列/相对基准。
 * @returns `undefined` = 已打开；否则是可读失败原因（调用方给提示）。
 */
export function openLink(
  sessionId: string,
  candidate: string,
  options: FilesNavLinkOptions = {},
): string | undefined {
  const root = cachedWorkspaceRoot(sessionId) ?? ''
  const relative = workspaceRelativeOf(root, candidate, options.base)
  if (relative === undefined || relative === '') return outsideWorkspaceMessage(candidate)
  openAt(sessionId, relative, options.line ?? 1)
  return undefined
}

/** `openResolved` 的选项。 */
export interface FilesNavOpenOptions {
  /** 1 起行号；只对内容区编辑器生效。 */
  readonly line?: number
  /** 相对路径的基准（缺省 = 工作区根）。 */
  readonly base?: string
  /** 没打开过该文件时用预览还是固定页签；缺省固定（与 `openAt` 一致）。 */
  readonly mode?: 'single' | 'pin'
}

/** 暴露给兄弟插件的服务面。 */
export interface FilesNavApi {
  /** 打开文件并定位到某一行。 */
  openAt(sessionId: string, path: string, line: number): void
  /**
   * 打开文本链接（`path:line[:col]`）；非工作区返回可读原因。
   *
   * 可选实现：老版本文件插件没有它，调用方退回 `openAt`（当前行为）。
   */
  openLink?: (
    sessionId: string,
    candidate: string,
    options?: FilesNavLinkOptions,
  ) => string | undefined
  /**
   * 解析路径并按**可见落点**打开（空白会话长出内容区 / 右栏全屏走资源页 /
   * dirty 文档不重载）。工作区内打开成功返回 `true`；非工作区 / 无根返回 `false`。
   *
   * 可选实现：老版本文件插件没有它；`openAt` 的既有两个参数语义不变。
   */
  openResolved?: (
    sessionId: string,
    candidate: string,
    options?: FilesNavOpenOptions,
  ) => Promise<boolean>
}
