/**
 * IDEA 模板：本期**唯一**的默认值来源。
 *
 * ## 为什么把它放在叶子模块、而不是从命令表派生
 *
 * 迁移（票 02）之后出现了一个环：命令处理器要调用 `editor/` 里的既有函数
 * （`locateAt` / `moveCurrentMember` / `goBack`），而 `editor/` 里的旧键位常量又要
 * 从表派生 —— 「命令表 → 处理器 → editor 模块 → 命令表」会成环，模块初始化顺序
 * 一换就 TDZ 报错。
 *
 * 所以默认键定义在**叶子**模块里（只 import 类型和 `binding.ts` 的纯函数）：
 * 命令行的 `defaultBinding` 引用这里的常量，`editor/` 模块的键位常量也从这里
 * 派生。默认值仍然只写一遍，只是从「命令行派生」换成了「命令行引用」。
 *
 * ## 为什么是「映射」而不是「数组」
 *
 * 以后要加 VSCode 模板（票外）时，只需要再提供一份 `KeymapTemplate`（id → 键），
 * 不用动命令表、不用动分派器 —— 这是规格里「模板 id 可扩展」的落点。模板**不分
 * 浏览器/桌面端**：平台差异只体现在 `primary` 修饰键的展开上（见 binding.ts）。
 */
import { toCodeMirrorKey } from './binding.js'
import type { KeyBinding, KeymapTemplate } from './types.js'

/** 本期唯一的模板 id；写进 patch 存储，给以后切模板留位置。 */
export const IDEA_TEMPLATE_ID = 'idea'

/**
 * IDEA 默认键（一套，不分浏览器/桌面端）。
 *
 * 键位与迁移前逐条一致：这些字符串曾经分散在 6 个模块里写死，现在只有这一处。
 */
export const IDEA_TEMPLATE = {
  // 编辑（票 01 + 票 02 迁移）
  'editor.duplicateLine': { code: 'KeyD', modifiers: ['primary'] },
  'editor.deleteLine': { code: 'KeyY', modifiers: ['primary'] },
  'editor.startNewLine': { code: 'Enter', modifiers: ['shift'] },
  'editor.moveMemberUp': { code: 'ArrowUp', modifiers: ['alt', 'shift'] },
  'editor.moveMemberDown': { code: 'ArrowDown', modifiers: ['alt', 'shift'] },
  // 导航（票 02 从 symbol-nav / java-navigate / nav-history / quick-open 迁入）
  'editor.gotoSymbol': { code: 'KeyN', modifiers: ['primary'] },
  'editor.gotoDeclaration': { code: 'KeyB', modifiers: ['primary'] },
  // 票 07：IDEA 的 Ctrl+Shift+B（转到类型声明）。
  'editor.gotoTypeDeclaration': { code: 'KeyB', modifiers: ['primary', 'shift'] },
  'editor.gotoImplementation': { code: 'KeyB', modifiers: ['primary', 'alt'] },
  'editor.gotoReferences': { code: 'F12', modifiers: ['shift'] },
  // 重命名符号（IDEA 原键 Shift+F6；F2 留给诊断导航）。
  'editor.renameSymbol': { code: 'F6', modifiers: ['shift'] },
  // 重构菜单（IDEA「Refactor This…」常见组合 Ctrl/Cmd+Alt+Shift+T）。
  'editor.refactor': { code: 'KeyT', modifiers: ['primary', 'alt', 'shift'] },
  'editor.fileStructure': { code: 'F12', modifiers: ['control'] },
  // 票 08：IDEA 原键 Ctrl+Alt+←/→；Alt+←/→ 作为别名（旧肌肉记忆不回归）。
  'editor.navBack': { code: 'ArrowLeft', modifiers: ['primary', 'alt'] },
  'editor.navBackAlias': { code: 'ArrowLeft', modifiers: ['alt'] },
  'editor.navForward': { code: 'ArrowRight', modifiers: ['primary', 'alt'] },
  'editor.navForwardAlias': { code: 'ArrowRight', modifiers: ['alt'] },
  // 票 05：诊断导航（IDEA 原键：F2 / Shift+F2）。
  'editor.nextProblem': { code: 'F2', modifiers: [] },
  'editor.previousProblem': { code: 'F2', modifiers: ['shift'] },
  // 工作台（票 02 从 CodeEditor 的 Mod-s 迁入）
  'editor.save': { code: 'KeyS', modifiers: ['primary'] },
} as const satisfies KeymapTemplate

/**
 * 取某条命令的默认键，并转成 CodeMirror 的 key 字符串（`Mod-b` / `Ctrl-F12`）。
 *
 * 旧模块导出的键位常量（`JAVA_LOCATE_KEYS` / `SYMBOL_NAV_KEYS` / …）用它派生，
 * 这样「表改了、常量没改」不可能发生；既有测试仍能读到同一批键。
 *
 * @param id - 命令 id（必须是模板里存在的）。
 * @returns CodeMirror 键名。
 */
export function templateKey(id: keyof typeof IDEA_TEMPLATE): string {
  return toCodeMirrorKey(IDEA_TEMPLATE[id])
}

/** 取某条命令的默认键（命令行 `defaultBinding` 用；只写一遍）。 */
export function templateBinding(id: keyof typeof IDEA_TEMPLATE): KeyBinding {
  return IDEA_TEMPLATE[id]
}
