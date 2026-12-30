/**
 * 工作台域命令（票 02 迁移：`Ctrl+S` 保存）。
 *
 * ## 为什么保存也进命令表，却没有直接写盘
 *
 * 真正的写盘入口是全局捕获阶段的 `view/save-shortcut.ts`：它要先根据 DOM 判断
 * 「现在该存哪一份文档」（分栏、预览、页签条都有焦点可能），这层逻辑不属于编辑器
 * 命令。命令表里这一条负责**编辑器有焦点时的原生 `Ctrl+S`**：
 *
 * - 焦点在编辑器里、全局捕获没接管（例如同一页里有多个查看器 / 特殊宿主）时，
 *   由分派器调用 `CodeEditor` 传进来的 `onSave`；
 * - 全局捕获接管时会在捕获阶段 `stopPropagation`，这里根本收不到事件。
 *
 * 两者不会同时触发，所以「一次 `Ctrl+S` 只写一次盘」的既有回归仍然成立
 * （见 `test/client/editor-save.test.mjs`）。
 */
import type { EditorView } from '@codemirror/view'
import { editorKeymapContext } from '../editor-context.js'
import { templateBinding } from '../template.js'
import type { KeymapCommand } from '../types.js'

/**
 * `Ctrl+S` 处理器：把保存请求交给当前编辑器的 `onSave`。
 *
 * @param view - 编辑器。
 * @returns 消费了按键时为 true；编辑器没提供保存回调时放行。
 */
function saveHandler(view: EditorView): boolean {
  const onSave = editorKeymapContext(view)?.onSave
  if (onSave === undefined) return false
  onSave()
  return true
}

/** 工作台域命令表。 */
export const WORKBENCH_COMMANDS: readonly KeymapCommand[] = [
  {
    id: 'editor.save',
    group: 'workbench',
    owner: 'editor',
    // 复用既有文案键（「保存」），不新增 locale 条目。
    labelKey: 'editor.save',
    aliases: ['save', 'save file', '保存', '保存文件'],
    defaultBinding: templateBinding('editor.save'),
    run: saveHandler,
  },
]
