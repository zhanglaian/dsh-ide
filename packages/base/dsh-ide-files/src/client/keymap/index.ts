/**
 * 编辑器键位注册表的**公开入口**（本包其它模块只从这里 import）。
 *
 * 对外承诺的 API（票 02–08 都建立在这上面）：
 *
 * - 纯函数缝：`resolveRows` / `dispatchGesture` / `describeCandidate`；
 * - 注册表：`createKeymapRegistry` / `keymapRegistry`（单例）；
 * - 分派器：`editorKeymapExtension`；
 * - 存储：`loadKeymapPatch` / `saveKeymapPatch` / `withKeymapBinding` /
 *   `storedBindingOf`（三态与容错都在里面）；
 * - 类型与常量：`KeymapCommand` / `KeymapRow` / `KeyBinding` / `EDITOR_COMMANDS` /
 *   `IDEA_TEMPLATE` / `IDEA_TEMPLATE_ID`；
 * - 键帽：`formatKeybinding`。
 *
 * 加一条新命令见 `commands/index.ts` 的文件头；加一套新模板见 `template.ts`。
 */
export * from './types.js'
export * from './binding.js'
export * from './patch.js'
export * from './template.js'
export * from './commands/index.js'
export * from './registry.js'
export * from './extension.js'
export * from './editor-context.js'
