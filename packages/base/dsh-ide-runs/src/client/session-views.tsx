/**
 * **会话视图的视图列表**（pass3 票 03）：窗口声明 → 「线程与变量 / 控制台」的
 * 视图定义（id / 文案 / 正文）。
 *
 * ## 为什么单独一层
 *
 * 票 01/02 把这个映射写在 `window-panes.tsx` 里，只能给运行 / 调试 / 构建三个窗口用。
 * 票 03 的服务窗右侧也要画**同一组**视图页签 —— 如果服务窗再抄一遍 `DebugView` /
 * `ConsoleSlot` / 文案映射，就会变成那类「长得像但其实各写一套」的重复，
 * 下次改一处漏一处。所以把它抽成共用零件：
 *
 * - 视图**顺序**来自纯函数 `windowViewsOf()`（spec pass3 §B 的表）；
 * - 视图**正文**只有这一处拼装：`threads → DebugView`、`console → ConsoleSlot`；
 * - 视图**文案**复用 `dev-text.ts` 的 `services.tab.*`（与服务窗历史词一致），
 *   渲染时取词（切语言后跟着变），不新造 8 语键。
 *
 * 运行 / 调试 / 构建 / 服务四个窗口都通过这里拿 `views`，任何一处改视图都同时
 * 生效 —— 这就是票面「线程与变量、控制台、求值输入在服务窗与调试窗完全同一份
 * 实现」的落点。
 */
import { ConsoleSlot } from './console/ConsoleSlot.js'
import { DebugView } from './debug-view/threads-view.js'
import { devT, type DevLocaleKey } from './dev-text.js'
import type { SessionViewDefinition } from './session-view.js'
import { windowViewsOf, type SessionViewId, type SessionWindowId } from './session-view-model.js'

/**
 * 视图 id → 页签文案键（pass3 票 02：调试窗的「线程与变量」+「控制台」）。
 *
 * ★ 复用 `dev-text.ts` 里服务窗已在用的两条键（`services.tab.threads` /
 *   `services.tab.console`），不新造 8 语键 —— 服务和调试窗的视图页签必须是同一个
 *   词（票 03 把同一套视图页签挪到服务窗）。
 *
 * ⚠️ 必须**渲染时**取词（不要在模块顶层缓存 `devT(...)` 的结果），否则切语言后
 * 视图页签名不跟着变 —— 所以这里只存键、不存译文。
 */
const VIEW_LABEL_KEYS: Readonly<Record<SessionViewId, DevLocaleKey>> = {
  threads: 'services.tab.threads',
  console: 'services.tab.console',
}

/**
 * 视图 id → 当前语言下的视图名。
 * @param viewId - 视图 id。
 * @returns 视图页签文字。
 */
export function viewLabelOf(viewId: SessionViewId): string {
  return devT(VIEW_LABEL_KEYS[viewId])
}

/**
 * 一个窗口的视图列表（顺序 = 视图页签顺序，第一个默认选中）。
 *
 * @param sessionId - 会话 id（调试视图按会话读 `debug-store`）。
 * @param windowId - 窗口 id（决定视图集合，见 `windowViewsOf`）。
 * @param consoleSlotKey - 控制台视图绑定的槽位键；省略 = 没有当前槽位（空态）。
 * @returns 视图定义列表（id / 文案 / 正文）。
 */
export function sessionViewsOf(
  sessionId: string,
  windowId: SessionWindowId,
  consoleSlotKey?: string | undefined,
): readonly SessionViewDefinition[] {
  return windowViewsOf(windowId).map((viewId) => ({
    id: viewId,
    label: viewLabelOf(viewId),
    content:
      viewId === 'threads' ? (
        // 「线程与变量」是**调试会话级**的（一个 JVM 一个调试会话），不按槽位。
        <DebugView sessionId={sessionId} />
      ) : (
        // 控制台按**槽位**复用（同一配置再启动还是同一份日志）。
        <ConsoleSlot
          sessionId={sessionId}
          {...(consoleSlotKey === undefined ? {} : { slotKey: consoleSlotKey })}
        />
      ),
  }))
}
