/**
 * `file:` 文档提供者 —— **工作区外**的只读源码（ADR-0028 D2/D3）。
 *
 * 认领与标题在这里；正文由 `view/FileExternalView.tsx` 经 runs 的
 * `languageServiceDocumentContent` 端点取得（许可清单与读盘都只在 runs 侧，
 * 文件插件不开任意绝对路径读取的口子）。
 *
 * 为什么用 `claims` 限定范围：`file:` 是全人类都在用的 scheme，而本提供者只该
 * 认领**工作区外**的目标 —— 区内的 `file:` 仍然走现有文件编辑器（可编辑、可保存）。
 * 工作区根未知时先认领（持久化恢复发生在根解析之前），正文端点仍会按会话事实拒绝。
 */
import { absolutePathOfFileUri, baseNameOfPath, workspaceRelativeOf } from '@zhangzhian/dsh-ide-shared/path-link'
import type { DocumentProvider } from './registry.js'

// 宿主的许可清单与客户端的认领共用同一份 URI → 绝对路径换算（shared/path-link）。
export { absolutePathOfFileUri }

/**
 * `file://` URI 的文件名（页签标题）。
 *
 * @param uri - 文档 URI。
 * @returns 文件名；形状不合法时退回 URI 末段（不抛）。
 */
export function fileNameOfFileUri(uri: string): string {
  return baseNameOfPath(absolutePathOfFileUri(uri) ?? uri)
}

/** 工作区外 `file:` 文档的提供者（只读是能力位，不是路径规则的副作用）。 */
export const fileExternalDocument: DocumentProvider = {
  id: 'file-external',
  scheme: 'file',
  readOnly: true,
  // 文档内继续 Ctrl+点击 / 大纲 / 悬停：通用语言服务的文档位置端点（ADR-0028 票 03）。
  navigation: 'language-service',

  labelOf(uri: string): string {
    return fileNameOfFileUri(uri)
  },

  claims(uri: string, facts): boolean {
    const absolute = absolutePathOfFileUri(uri)
    if (absolute === undefined) return false
    const root = facts.workspaceRoot
    if (root === undefined || root === '') return true
    return workspaceRelativeOf(root, absolute) === undefined
  },
}
