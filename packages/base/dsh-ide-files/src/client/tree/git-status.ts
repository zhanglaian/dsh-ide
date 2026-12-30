/**
 * 文件树上的 **Git 文件名着色** —— 复用 `dsh-ide-git` 已经建立好的订阅。
 *
 * ## 为什么不自己跑 `git status`
 *
 * 参考实现自己起了一个轮询器。在这个工作区里**已经有一个**在跑了：
 * `dsh-ide-git` 的 `GitService` 用 `workspaceStream` 推送工作区快照，
 * 而且它的轮询已经做过可见性门控、去重、多仓库合并。
 *
 * 再起一个 = 同一个仓库被 `git status` 扫两遍、两套失效时机、两个可能不一致的
 * 结果。所以这里**只订阅、不生产**。
 *
 * ## 解耦
 *
 * 不 import `@zhangzhian/dsh-ide-git`：那会把两个插件绑成编译期依赖
 * （而且它的 `TypertRemoteNamespaceMap.git` 是必填成员，我这边再声明一次
 * 会撞"同名成员类型必须一致"）。所以这里用**结构化类型 + 一次宽松转型**，
 * 读 `ctx.remote.git`。git 插件没装 → 拿不到 face → 文件名不染状态色，功能照常。
 *
 * ## 开销
 *
 * - **按会话引用计数**：多个视图订阅同一个会话只开一条流
 * - **可见性门控**：标签页隐藏时断开流（对话在后台流式输出时不该还在拉 git）
 * - **上限**：会话 → 标记表 LRU 8
 * - 路径映射是 `Map<string, GitMark>`，一个仓库的改动数通常几百条
 */
import { useEffect, useState } from 'react'

/** 树上显示的状态类别。 */
export type GitMark = 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked' | 'conflicted'

/** git 工作区帧里我们用到的部分（结构化，不 import 对方的类型）。 */
interface GitWorkspaceFrameLike {
  readonly repos: readonly {
    readonly repo: { readonly id: string }
    readonly frame?: {
      readonly snapshot: {
        readonly files: readonly {
          readonly path: string
          readonly code: string
          readonly untracked: boolean
          readonly conflicted: boolean
        }[]
      }
    }
  }[]
}

/** git 远程命名空间里我们用到的部分。 */
export interface GitStatusFace {
  workspaceStream(sessionId: string, signal?: AbortSignal): AsyncIterable<GitWorkspaceFrameLike>
}

/** 一个会话的路径 → 标记。 */
const marks = new Map<string, Map<string, GitMark>>()

/** 会话 → 订阅引用计数。 */
const refs = new Map<string, number>()

/** 会话 → 正在跑的流。 */
const streams = new Map<string, AbortController>()

/** 订阅者。 */
const listeners = new Set<() => void>()

/**
 * git face 的来源：一个值，或者一个"以后再探"的函数。
 *
 * ## 为什么允许传函数
 *
 * `ctx.get('remote.git')` 在**我们**的 inject 回调跑的时候可能还是
 * `undefined` —— git 插件的客户端半和我们是同一批加载的，谁先跑完没有保证。
 * 传函数的话，第一次真正需要它时再探一次，探到就记住。
 *
 * 这**不是轮询**：只在建流（`startStream`）的时候读一次属性，之后一直用缓存值。
 * 而"文件树上的 git 状态色"本来就是可选装饰 —— 探不到就不着色，功能照常。
 */
type GitFaceSource = GitStatusFace | undefined | (() => GitStatusFace | undefined)

/** 全局的 git face 来源（`index.tsx` 装进来）。 */
let face: GitFaceSource

/**
 * 取当前的 git face。
 *
 * @returns face；没有时 `undefined`。
 */
function gitFace(): GitStatusFace | undefined {
  if (typeof face === 'function') {
    const resolved = face()
    // 探到就换成值：探测函数只在对方还没加载完的那一小段时间里起作用。
    if (resolved !== undefined) face = resolved
    return resolved
  }
  return face
}

/** 会话上限。 */
const SESSIONS_MAX = 8

/** 空表（恒定引用，避免每帧新建）。 */
const EMPTY: Map<string, GitMark> = new Map()

/**
 * 装上 git 状态源。
 *
 * @param next - `ctx.remote.git`；没有时传 `undefined`，或者传一个探测函数
 *   以便对方晚到时再探（见 {@link GitFaceSource} 的说明）。
 */
export function installGitStatus(next: GitFaceSource): void {
  face = next
}

/** 清掉所有订阅（插件卸载）。 */
export function unmountGitStatus(): void {
  for (const sessionId of [...streams.keys()]) stopStream(sessionId)
  refs.clear()
  marks.clear()
  face = undefined
  notify()
}

/**
 * 订阅一个会话的 git 状态。
 *
 * @param sessionId - 会话；`undefined` 时不订阅。
 * @returns 这个会话的标记表（可能是空的）。
 */
export function useGitMarks(sessionId: string | undefined): Map<string, GitMark> {
  const [, setVersion] = useState(0)
  useEffect(() => {
    if (sessionId === undefined) return
    const release = acquire(sessionId)
    const listener = (): void => {
      setVersion((value) => value + 1)
    }
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      release()
    }
  }, [sessionId])
  return sessionId === undefined ? EMPTY : (marks.get(sessionId) ?? EMPTY)
}

/**
 * 增加一个会话的订阅引用。
 *
 * @param sessionId - 会话。
 * @returns 释放函数。
 */
function acquire(sessionId: string): () => void {
  const next = (refs.get(sessionId) ?? 0) + 1
  refs.set(sessionId, next)
  ensureSession(sessionId)
  if (next === 1) startStream(sessionId)
  let released = false
  return () => {
    if (released) return
    released = true
    const remaining = (refs.get(sessionId) ?? 1) - 1
    if (remaining <= 0) {
      refs.delete(sessionId)
      stopStream(sessionId)
      return
    }
    refs.set(sessionId, remaining)
  }
}

/**
 * 取（或建）一个会话的标记表，维护 LRU。
 *
 * @param sessionId - 会话。
 * @returns 标记表。
 */
function ensureSession(sessionId: string): Map<string, GitMark> {
  const hit = marks.get(sessionId)
  if (hit !== undefined) return hit
  const created = new Map<string, GitMark>()
  marks.set(sessionId, created)
  evict()
  return created
}

/** 淘汰最久未用的会话标记表（正在订阅的永不淘汰）。 */
function evict(): void {
  if (marks.size <= SESSIONS_MAX) return
  for (const sessionId of [...marks.keys()]) {
    if (marks.size <= SESSIONS_MAX) return
    if (refs.has(sessionId)) continue
    marks.delete(sessionId)
  }
}

/**
 * 开始一条工作区流。
 *
 * ⚠️ **可见性门控**：标签页隐藏时不开流 —— 否则用户切到别的窗口后，
 * 这个订阅还在按 git 的节奏拉 `git status`。
 *
 * @param sessionId - 会话。
 */
function startStream(sessionId: string): void {
  if (streams.has(sessionId)) return
  const source = gitFace()
  if (source === undefined) return
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
  const controller = new AbortController()
  streams.set(sessionId, controller)
  const target = ensureSession(sessionId)
  void (async () => {
    try {
      for await (const frame of source.workspaceStream(sessionId, controller.signal)) {
        if (controller.signal.aborted) return
        target.clear()
        for (const repo of frame.repos) {
          const snapshot = repo.frame?.snapshot
          if (snapshot === undefined) continue
          const prefix = repo.repo.id
          for (const file of snapshot.files) {
            const path = prefix === '' ? file.path : `${prefix}/${file.path}`
            target.set(path, classify(file))
          }
        }
        notify()
      }
    } catch {
      // 流断了（git 插件卸载、会话没了）：保持上一次的标记，不报错。
    } finally {
      streams.delete(sessionId)
    }
  })()
}

/**
 * 停掉一条流。
 *
 * ⚠️ 先 `abort()` 让 host 侧停下，`for await` 随之退出。
 *
 * @param sessionId - 会话。
 */
function stopStream(sessionId: string): void {
  const controller = streams.get(sessionId)
  if (controller === undefined) return
  controller.abort()
  streams.delete(sessionId)
}

/**
 * 把一个 git 文件状态映射成树上的标记。
 *
 * @param file - git 的文件状态。
 * @returns 标记。
 */
function classify(file: { readonly code: string; readonly untracked: boolean; readonly conflicted: boolean }): GitMark {
  if (file.conflicted || file.code === 'U') return 'conflicted'
  if (file.untracked || file.code === '?') return 'untracked'
  switch (file.code) {
    case 'A':
      return 'added'
    case 'D':
      return 'deleted'
    case 'R':
    case 'C':
      return 'renamed'
    default:
      return 'modified'
  }
}

/** 通知所有订阅者。 */
function notify(): void {
  for (const listener of listeners) listener()
}

// ─────────────────────── 可见性门控 ───────────────────────

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      for (const sessionId of refs.keys()) startStream(sessionId)
      return
    }
    for (const sessionId of [...streams.keys()]) stopStream(sessionId)
  })
}
