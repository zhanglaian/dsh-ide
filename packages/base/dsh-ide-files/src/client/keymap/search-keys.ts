/**
 * 编辑器内「搜索」相关键位常量（票 07 从 quick-open/editor-keymap.ts 迁来）。
 *
 * 键位本身来自命令表（`editor.gotoSymbol`）；这里保留一份导出只是为了让
 * 键位测试与帮助文案读同一个事实来源，不再依赖已被删除的 quick-open 模块。
 */
import { templateKey } from './template.js'

/** 编辑器内搜索键位（`Ctrl+N` / `⌘N`）。 */
export const SEARCH_EDITOR_KEYS = {
  classes: templateKey('editor.gotoSymbol'),
} as const
