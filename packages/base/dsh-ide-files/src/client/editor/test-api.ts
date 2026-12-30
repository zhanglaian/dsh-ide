/**
 * 文件编辑器与 runs 插件的**测试服务**之间的跨 bundle 桥（测试 gutter ▶）。
 *
 * 与 `run-api.ts` 同一套手法：两个包是独立 bundle，不能互相 import；runs 在根
 * 上下文 provide `devtoolsTest`，这里用动态 inject 接住。没装 runs 时 api 是
 * undefined，编辑器不画测试按钮，其余不受影响。
 *
 * 类型按结构声明（只声明真正用到的成员），避免把 runs 的运行时实现打进 files。
 */
import { useSyncExternalStore } from 'react'

/** 测试按钮的可视状态。 */
export type EditorTestStatus = 'idle' | 'running' | 'passed' | 'failed' | 'skipped' | 'cancelled'

/** 测试 gutter 上的一行标记（由 runs 的测试状态汇总而来）。 */
export interface EditorTestMark {
  /** 稳定标记 key（providerId + itemIds）。 */
  readonly id: string
  /** 1-based 行号。 */
  readonly line: number
  /** 测试名（tooltip / 提示条用）。 */
  readonly label: string
  readonly providerId: string
  /** 该行对应的测试项 id（参数化用例同一行时可能是多项）。 */
  readonly itemIds: readonly string[]
  /** 同一行合并的测试项数。 */
  readonly itemCount: number
  readonly status: EditorTestStatus
  readonly message?: string
  readonly outputTail?: string
  readonly durationMs?: number
  readonly cancelling?: boolean
}

/** 运行完成后的结果摘要。 */
export interface EditorTestOutcome {
  readonly status: EditorTestStatus
  readonly message?: string
  readonly outputTail?: string
  readonly durationMs?: number
}

/** runs 提供的测试面（文件编辑器只消费这一组方法）。 */
export interface EditorTestApi {
  /** 当前文件的测试标记快照（同步；不触发请求）。 */
  marks(sessionId: string, path: string): readonly EditorTestMark[]
  /** 请求重新发现当前文件（文件加载 / 保存后调用）。 */
  refresh(sessionId: string, path: string, force?: boolean): void
  /** 运行某个标记对应的测试项。 */
  run(sessionId: string, path: string, markId: string): Promise<EditorTestOutcome>
  /** 取消某个正在运行的标记。 */
  cancel(sessionId: string, path: string, markId: string): void
  /** 当前会话的测试状态变化订阅。 */
  subscribe(sessionId: string, listener: () => void): () => void
}

let current: EditorTestApi | undefined
const listeners = new Set<() => void>()

/** 安装 / 卸载（由 `client/index.tsx` 动态 inject 调用）。 */
export function setEditorTestApi(next: EditorTestApi | undefined): void {
  current = next
  for (const listener of [...listeners]) listener()
}

/** 当前测试面。 */
export function getEditorTestApi(): EditorTestApi | undefined {
  return current
}

/** 订阅测试面出现 / 消失。 */
export function subscribeEditorTestApi(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** React 绑定：拿到当前测试面（可能还没出现）。 */
export function useEditorTestApi(): EditorTestApi | undefined {
  return useSyncExternalStore(subscribeEditorTestApi, getEditorTestApi, getEditorTestApi)
}
