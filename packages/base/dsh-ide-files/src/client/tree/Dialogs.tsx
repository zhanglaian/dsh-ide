/**
 * 两个极简对话框：**输入**和**确认**。
 *
 * ## 为什么不用 `window.prompt` / `window.confirm`
 *
 * 三个理由：
 *
 * 1. 它们**阻塞整个渲染进程** —— 对话区正在流式输出时会卡住
 * 2. 样式完全不受主题控制（浏览器原生），在深色界面里是一块刺眼的白
 * 3. `window.prompt` 在部分 WebView / Electron 配置下直接返回 `null`
 *
 * ## 为什么走平台 `Modal`（ADR-0009）
 *
 * 用户实拍：控制台（底部工作台）打开时，「新建文件夹」只压暗了编辑器，控制台那块
 * 还是亮的，卡片也可能被控制台切掉一截。
 *
 * 原因不是 z-index 写得不够大，而是**它写在了错误的层叠上下文里**：`fixed` 元素
 * 的 `z-index` 只在最近的层叠上下文祖先内比大小。文件面板住在宿主右栏里，右栏
 * 自己的层级远低于底部工作台（`.dsh-wb-host`，`z-index: 25`），于是遮罩的
 * `z-index: 1000` 只在自己那一格称王，整棵子树仍然排在工作台下面。
 *
 * 平台 `Modal` 是 `createPortal` 到 `document.body` —— 层级拿到根上下文里比，
 * 任何面板状态下都在最上层；Esc / Tab 循环 / 焦点归还由平台的 `useModalLayer`
 * 负责，也就不需要下面那套手写的 window 监听。皮肤一并交给平台：标题行 + 关闭
 * 按钮 + 页脚右对齐，和宿主自己的弹窗同款。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { t } from '../locale/index.js'

/** 输入对话框 props。 */
export interface PromptDialogProps {
  readonly title: string
  readonly placeholder: string
  readonly initial?: string
  readonly confirmLabel?: string
  readonly onSubmit: (value: string) => void
  readonly onCancel: () => void
}

/**
 * 一个输入对话框。
 *
 * 回车 = 提交（输入框在焦点上，用户敲完名字第一反应就是回车），Esc / 点背板 /
 * 右上角关闭 = 取消。名字为空时确定按钮禁用 —— 空名字提交上去只会换回一条
 * 宿主报错。
 *
 * @param props - 见 {@link PromptDialogProps}。
 * @returns 对话框。
 */
export function PromptDialog({
  title,
  placeholder,
  initial,
  confirmLabel,
  onSubmit,
  onCancel,
}: PromptDialogProps): ReactNode {
  const [value, setValue] = useState(initial ?? '')
  const trimmed = value.trim()
  const input = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    // 重命名时用户多半想整体替换：打开即全选（焦点由平台的 data-modal-autofocus 给）。
    input.current?.select()
  }, [])

  const submit = (): void => {
    if (trimmed === '') return
    onSubmit(trimmed)
  }

  return (
    <Modal
      open
      onClose={onCancel}
      title={title}
      closeLabel={t('common.close')}
      footer={
        <>
          <Button variant="outline" onClick={onCancel}>
            {t('dialog.cancel')}
          </Button>
          <Button variant="primary" disabled={trimmed === ''} onClick={submit}>
            {confirmLabel ?? t('dialog.confirm')}
          </Button>
        </>
      }
    >
      <Input
        ref={input}
        data-modal-autofocus=""
        value={value}
        placeholder={placeholder}
        aria-label={title}
        onChange={(event) => {
          setValue(event.target.value)
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return
          event.preventDefault()
          submit()
        }}
      />
    </Modal>
  )
}

/** 确认对话框 props。 */
export interface ConfirmDialogProps {
  readonly title: string
  readonly body: string
  readonly confirmLabel: string
  readonly danger?: boolean
  readonly onConfirm: () => void
  readonly onCancel: () => void
}

/**
 * 一个确认对话框。
 *
 * 正文按原文渲染：删除多条时 `body` 是一句话 + 每行一个路径，`pre-line` 保住这些
 * 换行（折成一行就数不清要删几个了）。
 *
 * @param props - 见 {@link ConfirmDialogProps}。
 * @returns 对话框。
 */
export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  danger,
  onConfirm,
  onCancel,
}: ConfirmDialogProps): ReactNode {
  return (
    <Modal
      open
      onClose={onCancel}
      title={title}
      closeLabel={t('common.close')}
      footer={
        <>
          <Button variant="outline" onClick={onCancel}>
            {t('dialog.cancel')}
          </Button>
          <Button
            variant={danger === true ? 'outline' : 'primary'}
            className={danger === true ? 'dsh-files-dialog-danger' : undefined}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <p className="dsh-files-dialog-text">{body}</p>
    </Modal>
  )
}
