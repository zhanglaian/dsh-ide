/**
 * 底部终端实例的**稳定内容身份**。
 *
 * ## 为什么单独一个模块
 *
 * 它是「终端页签 ↔ 宿主 PTY」的唯一持久键：`Workbench` 渲染时要用、
 * `layout/state.ts` 的代次字段是它的输入、测试要能不起 React 直接断言。
 * 放进 `Workbench.tsx` 会把这三件事绑在一个 JSX 模块上（测试也得跟着起 React），
 * 所以拆成纯函数。
 *
 * ## 代次为什么在内容身份里
 *
 * 平台把 `contentId` → 宿主终端 id 记在 `localStorage`（`dsh.terminal.binding.v1.*`），
 * 刷新时按绑定**恢复**而不是新建（`createWhenMissing = false`）。宿主重启/回收之后
 * 那条记录指向的终端已经不存在了 → 永远 `missingTerminal`（点重试也一样）。
 * 加一个代次后缀就是换一条新身份：平台把它当新终端创建，绑定随之更新。
 *
 * 代次为 0 时保持历史拼写（`…:1`）—— 老会话升级上来仍能接回同一个 PTY。
 */

/** 内容身份的命名空间（**稳定字符串** —— 宿主靠它做崩溃恢复）。 */
export const TERMINAL_CONTENT_NAMESPACE = 'devtools-workbench:terminal'

/**
 * 某个终端实例的**内容身份**（`devtools-workbench:terminal:1[#代次]`）。
 *
 * @param index - 终端实例序号。
 * @param epochs - 持久化的代次记录（见 `layout/state.ts` 的 `terminalEpochs`）。
 * @returns 内容身份字符串。
 */
export function terminalContentId(index: number, epochs: Readonly<Record<string, number>>): string {
  const epoch = epochs[String(index)] ?? 0
  return epoch === 0
    ? `${TERMINAL_CONTENT_NAMESPACE}:${String(index)}`
    : `${TERMINAL_CONTENT_NAMESPACE}:${String(index)}#${String(epoch)}`
}
