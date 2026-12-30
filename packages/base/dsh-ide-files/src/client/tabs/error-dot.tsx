/**
 * 文件页签上的**错误点**（票 05 / spec §5 T5）。
 *
 * ## 为什么单独一个模块
 *
 * 页签本体（`FileTabView.tsx`）是内容区最重的组件之一：拖拽、右击菜单、分栏、
 * 预览态全在里面。错误点只是"这个文件有没有 error"一件事，抽出来才能在
 * `node:test` 里直接 SSR（仓库没有 jsdom，不抽的话只能测整个页签组）。
 *
 * ## 口径
 *
 * - **只认 error**（票面："文件页签显示错误点（仅 error；dirty 点旁）"）——
 *   warning / info / hint 不点亮页签，否则几乎每个文件都恒亮一个红点；
 * - 数据来自票 04 的**会话级诊断 store**（与 Problems、编辑器内联标注同一份快照，
 *   同一个 3s 轮询）；没订阅到快照时安静返回 null；
 * - 纯装饰：`aria-hidden`，页签的可访问名仍由文件名 / 关闭按钮提供。
 */
import type { ReactNode } from 'react'
import { countDiagnosticSeverities, useFileDiagnostics } from '../editor/diagnostics-store.js'
import type { EditorLanguageDiagnostic } from '../editor/editor-language.js'

/** 错误点 props（页签把自己文件的会话 + 路径递进来）。 */
export interface FileTabErrorDotProps {
  /** 会话 id（诊断按会话取）。 */
  readonly sessionId: string
  /** 工作区相对路径 / 提供者文档 URI（与诊断 path 同一口径）。 */
  readonly path: string
}

/**
 * 一组诊断里有没有 error（纯函数：页签只关心"亮不亮"）。
 *
 * @param diagnostics - 该文件的诊断。
 * @returns 至少一条 error 时 true。
 */
export function hasTabError(diagnostics: readonly EditorLanguageDiagnostic[]): boolean {
  // 与 Problems 头部共用同一份严重级聚合（唯一实现）。
  return countDiagnosticSeverities(diagnostics).error > 0
}

/**
 * 页签错误点。
 *
 * 没有 error 时返回 null —— 干净页签的 DOM 与票前逐字节一致（旧调用方不受影响）。
 *
 * @param props - 见 {@link FileTabErrorDotProps}。
 * @returns 小圆点；没有 error 时 null。
 */
export function FileTabErrorDot({ sessionId, path }: FileTabErrorDotProps): ReactNode {
  const diagnostics = useFileDiagnostics(sessionId, path)
  if (!hasTabError(diagnostics)) return null
  return <span className="dsh-files-group-tab-error" data-files-tab-error="" aria-hidden="true" />
}
