/**
 * **提供者文档的正文宿主**：`provider id → 视图组件`（ADR-0028）。
 *
 * 为什么单独一个文件（而不是把视图塞进 `DocumentProvider`）：页签状态机
 * （`tabs/store.ts`）要 import 注册表来算标题，而状态机在 Node 里跑测试 ——
 * 注册表一旦拖进 React / CodeMirror 就测不动了。所以：
 *
 * - `documents/*.ts`：纯数据（认领 + 标题 + 能力位）；
 * - 本文件：视图映射（唯一会 import 视图组件的地方）；
 * - 编辑器本身只问「有没有 document 字段」，不认识任何 scheme 或提供者。
 *
 * 加一个文档来源 = 加一个 `documents/<id>.ts` + 注册表一行 + 这里一行。
 */
import type { ReactNode } from 'react'
import { fileExternalDocument } from '../documents/file-external.js'
import { jdtDocument } from '../documents/jdt.js'
import { documentProviderOf, type DocumentRef, type DocumentViewInput } from '../documents/registry.js'
import { ClassSourceViewer } from './ClassSourceViewer.js'
import { FileExternalView } from './FileExternalView.js'

/** 正文视图（每个提供者一个）。 */
type ProviderView = (props: DocumentViewInput) => ReactNode

/** provider id → 正文视图。 */
const views = new Map<string, ProviderView>([
  [jdtDocument.id, ClassSourceViewer],
  [fileExternalDocument.id, FileExternalView],
])

/** 宿主 props。 */
export interface DocumentHostProps {
  readonly sessionId: string
  readonly document: DocumentRef
}

/**
 * 按 `document.provider` 画正文。
 *
 * @param props - 会话 + 文档身份。
 * @returns 正文；提供者没登记视图时给可读降级（不白屏）。
 */
export function DocumentHost({ sessionId, document }: DocumentHostProps): ReactNode {
  const provider = documentProviderOf(document)
  const View = views.get(document.provider)
  if (provider === undefined || View === undefined) {
    return (
      <div className="dsh-files-empty">
        <p>{document.uri}</p>
      </div>
    )
  }
  return <View sessionId={sessionId} document={document} readOnly={provider.readOnly} />
}
