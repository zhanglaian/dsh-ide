/**
 * 平台 Modal 适配层：把真实遮罩、焦点循环、Esc / 遮罩关闭与回焦交给
 * `@deepseek-ai/dsh-client-ui-primitives`，纯编辑器视图保持可独立测试。
 */
import type { ReactNode } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { RunConfigEditor, type RunConfigEditorProps } from './run-config-editor.js'

/** 弹窗适配器 props（Modal 由本层注入）。 */
export type RunConfigDialogProps = Omit<RunConfigEditorProps, 'modal'>

/**
 * 居中运行配置弹窗。
 * @param props - 编辑器 props。
 * @returns 平台 Modal。
 */
export function RunConfigDialog(props: RunConfigDialogProps): ReactNode {
  return <RunConfigEditor {...props} modal={Modal} />
}
