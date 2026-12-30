/**
 * 「下载源码」的**跨 bundle seam**（票 13）。
 *
 * ## 为什么不是 runs 宿主端点
 *
 * Maven 下载是 lang-java 的能力（Maven 工具窗的 `dependency:sources`）。本票的写
 * 范围里 runs 宿主不持有 Maven 端点，`shared` 的语言契约也不在范围内 —— 硬加一个
 * `javaDownloadSources` 端点会重复一套 Maven 定位/工具链逻辑，或者在契约里挖一个
 * 只有一份实现的洞。
 *
 * ## 用平台自己的 Remote 机制，不用事件总线
 *
 * lang-java 把 Maven 端点挂成 Remote 命名空间 `devtoolsMaven`（ADR-0003 之后 Maven
 * 工具窗的正式对外面）。files 的客户端半在这里**动态 inject** `remote.devtoolsMaven`：
 *
 * - 没有 import lang-java 的任何模块（跨 bundle 的硬约束）；
 * - 不是 `CustomEvent` 那种无类型、无人负责的广播 —— 参数/返回值有结构契约，
 *   lang-java 卸载时 cordis 的 inject 作用域自己退出，这里自动变回"不可用"；
 * - 老版本 lang-java / 用户关掉 Maven 页时**回调根本不执行** → 页签给可读提示
 *   （`classfile.downloadUnavailable`），而不是一个点了没反应的按钮。
 *
 * 候选方案对比（写在代码里，免得以后有人"顺手"改成事件）：
 *
 * | 方案 | 跨包 import | 类型 | 卸载语义 | 结论 |
 * |---|---|---|---|---|
 * | runs 端点 → 语言契约 hook | 要改 shared 契约 | 强 | 好 | 本票范围外，留票 14 |
 * | **`remote.devtoolsMaven`（本文件）** | 不需要 | 结构契约 | cordis 管 | **采用** |
 * | `window` CustomEvent | 不需要 | 弱（字符串） | 手工 | 降级方案，不用 |
 * | 只提示去 Maven 页 | 不需要 | — | — | 作为**兜底提示**保留 |
 */
import { useSyncExternalStore } from 'react'
import type {} from '@deepseek-ai/dsh-typert-protocol'

/**
 * 把 lang-java 的 Remote 命名空间并进本包的客户端类型表（票 13）。
 *
 * 只声明本包用到的那**一个**方法：`ctx.inject(['remote.devtoolsMaven'])` 才是类型
 * 安全的动态依赖；不声明的话 TypeScript 不认这个服务键。和 lang-java 的完整声明
 * 互不影响（两个包各自编译）。
 */
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteNamespaceMap {
    /** Maven 工具窗（lang-java 提供；本包只用 `mavenRun` 跑 `dependency:sources`）。 */
    readonly devtoolsMaven: {
      readonly mavenRun: MavenRunFace['mavenRun']
    }
  }
}

/** `dependency:sources` 的参数（和 Maven 工具窗「下载源码」按钮完全一致）。 */
export const SOURCES_GOALS = ['dependency:sources', '-DincludeTypes=jar'] as const

/** `devtoolsMaven.mavenRun` 的结构形状（只取本文件用到的部分；不 import lang-java）。 */
export interface MavenRunFace {
  mavenRun(
    sessionId: string,
    moduleDir: string,
    goals: string[],
    profiles: string[],
  ): Promise<{
    readonly ok: boolean
    readonly value?: unknown
    readonly error?: { readonly message?: string }
  }>
}

/** 「下载源码」的调用面（由 `client/index.tsx` 在 Remote 命名空间就绪后装入）。 */
export interface SourcesDownloader {
  readonly maven: MavenRunFace
}

/**
 * 一次「下载源码」的结果。
 *
 * `reason` 是**可直接显示的文本**（`'unavailable'` 由 UI 映射成本地化文案）。
 */
export type SourcesDownloadOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'unavailable' | string }

/** 当前已挂载的调用面。 */
let current: SourcesDownloader | undefined

/** 订阅者（按钮禁用态跟随可用性变化）。 */
const listeners = new Set<() => void>()

/**
 * 装 / 卸调用面。
 * @param next - 调用面；undefined = 卸载。
 */
export function setSourcesDownloader(next: SourcesDownloader | undefined): void {
  current = next
  for (const listener of [...listeners]) listener()
}

/**
 * 取当前调用面。
 * @returns 调用面或 undefined（没装 lang-java / Maven 页未加载）。
 */
export function getSourcesDownloader(): SourcesDownloader | undefined {
  return current
}

/**
 * React 绑定：页签据此显示「下载源码」按钮还是兜底提示。
 * @returns 调用面或 undefined。
 */
export function useSourcesDownloader(): SourcesDownloader | undefined {
  return useSyncExternalStore(
    (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSourcesDownloader,
    getSourcesDownloader,
  )
}

/**
 * 起一次 `dependency:sources`。
 *
 * @param downloader - 调用面（`undefined` = 当前宿主没有 Maven 入口）。
 * @param input - 会话与 Maven 模块目录（空串 = 工作区根，多模块 reactor 会全跑）。
 * @returns 是否成功启动（下载本身是异步的，进度在运行实例里）。
 */
export async function startSourcesDownload(
  downloader: SourcesDownloader | undefined,
  input: { readonly sessionId: string; readonly moduleDir?: string },
): Promise<SourcesDownloadOutcome> {
  if (downloader === undefined) return { ok: false, reason: 'unavailable' }
  try {
    const result = await downloader.maven.mavenRun(
      input.sessionId,
      input.moduleDir ?? '',
      [...SOURCES_GOALS],
      [],
    )
    if (result.ok) return { ok: true }
    return { ok: false, reason: result.error?.message ?? 'the Maven run was rejected' }
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
  }
}
