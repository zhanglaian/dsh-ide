/**
 * 编辑器分派器：一个 `keymap.of([{ any }])`。
 *
 * ## 为什么是 `any`，以及为什么必须排在最前面
 *
 * CodeMirror 的 `KeyBinding.any` 是唯一的动态入口，而且语义是**前置处理器**：
 * `buildKeymap` 处理带 `any` 的绑定时，会把它推进此前已注册的每个命名绑定的
 * `run` 链；之后注册的命名绑定也以 `_any.run` 作为自己 `run` 的开头。所以在扩展
 * 数组里把它放在**第一个 keymap**，它就会先于 `searchKeymap` / `defaultKeymap` /
 * `historyKeymap` 以及所有 Java 导航 keymap 执行（证据见
 * `@codemirror/view` 的 `buildKeymap`）；同时它还是「没有命名绑定」的键的兜底。
 *
 * 这也是本票「取回 Ctrl+D / Ctrl+Y」的实现方式：不用删 CodeMirror 的绑定，
 * 只要我们的分派器先命中并 `return true`，`selectNextOccurrence` / `redo`
 * 就轮不到了；没命中时返回 false，它们的行为一点不变。
 *
 * ## 绝不设 `preventDefault`
 *
 * 分派器命中时返回 true，CodeMirror 的 keydown 处理器会自动 `preventDefault()`
 * 并停止后续处理器；未命中返回 false，事件原样继续。如果**给绑定设**
 * `preventDefault: true`，那么无论有没有命中都会把按键标成已处理 —— 编辑器里
 * 所有键（包括打字）的默认行为都会被吃掉，这是灾难性的。
 */
import type { Extension } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import { keymapRegistry } from './registry.js'
import type { KeymapRegistry } from './registry.js'

/**
 * 编辑器键位扩展。
 *
 * @param registry - 注册表；省略时用进程内单例（编辑器共用一个 patch）。
 * @returns CodeMirror 扩展（单个 `any` 绑定）。
 */
export function editorKeymapExtension(registry: KeymapRegistry = keymapRegistry()): Extension {
  return keymap.of([
    {
      // 不设 preventDefault（理由见文件头）。
      any: (view, event) => registry.handle(view, event),
    },
  ])
}
