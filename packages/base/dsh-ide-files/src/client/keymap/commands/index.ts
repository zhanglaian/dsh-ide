/**
 * 命令表按**域**聚合。
 *
 * 新增一条命令只需要：
 *   1. 在对应域文件（editing / navigation / workbench …）里加一行 `KeymapCommand`
 *      （id / 分组 / 文案键 / 别名 / 默认键 / 处理器）；
 *   2. 在 `template.ts` 的 IDEA 模板里加默认键（默认值只写这一处）；
 *   3. 在下面按域展开进 {@link EDITOR_COMMANDS}；
 *   4. 给八套 locale 补上 `labelKey` 对应的文案键；
 *   5. 更新「默认键不重叠」测试。
 *
 * 数组顺序就是**分派优先级**：两条命令撞键时排在前面的先到先得（设置页仍会
 * 把两行都标出来，不静默覆盖）。所以域的顺序（编辑 → 导航 → 搜索 → 运行 →
 * 工作台）不要随手调换。
 */
import type { KeymapCommand } from '../types.js'
import { EDITING_COMMANDS } from './editing.js'
import { NAVIGATION_COMMANDS } from './navigation.js'
import { WORKBENCH_COMMANDS } from './workbench.js'

export { EDITING_COMMANDS, deleteLines, duplicateSelectionOrLine, type EditorLineChange } from './editing.js'
export { NAVIGATION_COMMANDS } from './navigation.js'
export { WORKBENCH_COMMANDS } from './workbench.js'

/** 全部编辑器命令（按分派优先级排列）。 */
export const EDITOR_COMMANDS: readonly KeymapCommand[] = [
  ...EDITING_COMMANDS,
  ...NAVIGATION_COMMANDS,
  ...WORKBENCH_COMMANDS,
]
