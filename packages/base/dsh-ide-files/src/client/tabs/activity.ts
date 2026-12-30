/**
 * 让**空白会话**长出对话区域（内容区）。
 *
 * ## 问题
 *
 * 平台的 `DefaultConversationViews` 在空白会话直接 `return null`
 * （`session.blank && conversationPhase === 'blank'`）。所以欢迎页（`hero`）
 * 时期内容区里**没有** `conversation.view` —— 文件树调 `openFile()` 注册了
 * 「编辑器」页签也没人画，用户看到的就是"点文件没反应"。
 *
 * ## 办法
 *
 * `conversationPhase` 的判定里有一条是"**有活动的 view target**"
 * （`conversation.activeTargets.size > 0`）。我们给 Conversation 注册一个只表示
 * "这个会话需要一块内容区"的 target：它的 builder 永远返回 `true`，`isActive`
 * 就是这个值。用户在空白会话里第一次打开文件时，我们订阅一次这个 target 的
 * source —— `activateTarget()` 会把它加进该会话的活动集合并且**同步 publish**，
 * 于是 shell 立刻把 phase 从 `blank` 算成 `active`：标题栏、页签条、composer
 * 都出现，「编辑器」页签就有地方挂了。
 *
 * 右栏（开发面板）完全不受影响：我们只动 `conversation.view`，不碰
 * `activePanelId`，所以不会像全局面板那样把右栏收起来。
 *
 * ## 代价（明确接受，不要"顺手修"）
 *
 * - 空白会话的布局会从"欢迎页"变成 `active`：输入框落到底部、页签条出现；
 * - 平台的 active 集合是**单调**的：一旦长出，本次页面生命周期内不会再缩回去
 *   （关掉全部文件后剩一个空对话，不是欢迎页）。要还原只能刷新页面；
 * - 只对**屏幕上的会话**生效（`uiConversation.binding(sessionId)` 对后台会话会
 *   抛错），拿不到就返回 `false`，调用方退回右栏资源页。
 *
 * ## 为什么不是"自动新建一个会话"
 *
 * 新建的会话同样是空白（`blank` = 没有 `turn/start`），一样不渲染；要让它有
 * 内容就得**替用户发一条消息**（跑一轮 agent，花 token、可能改文件、弹审批、
 * 污染会话列表），代价和副作用都大得多。
 */
import type {
  ConversationBinding,
  ConversationViewBuilder,
  ConversationViewDefinition,
  ConversationViewNode,
} from '@deepseek-ai/dsh-client-ui-conversation/client'

/** 我们注册的 Conversation view target 名（全局唯一）。 */
export const EDITOR_AREA_TARGET = 'devtools-files-area'

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationViewSnapshotMap {
    /** `true` = 这个会话当前需要一块内容区（有文件要展示）。 */
    'devtools-files-area': boolean
  }
}

/** 安装面（真实实现由 `index.tsx` 从 `ctx.uiConversation` 接出来；测试喂假实现）。 */
export interface EditorAreaPorts {
  /** 注册一个 Conversation view 定义；返回注销函数。 */
  readonly register: (definition: ConversationViewDefinition<ConversationViewNode, boolean>) => () => void
  /** 取当前屏幕会话的 Conversation binding；拿不到返回 `undefined`。 */
  readonly binding: (sessionId: string) => ConversationBinding | undefined
}

/**
 * 无状态的 builder：本 target 不消费任何会话事件，快照恒为 `true`
 * （"这块区域需要显示"）。用同一个对象就够了 —— 它没有可变状态。
 */
const AREA_BUILDER: ConversationViewBuilder<ConversationViewNode, boolean> = {
  empty: false,
  replace: () => true,
  apply: () => true,
}

/** 当前安装面；没装（平台没有 `uiConversation`）时为 `undefined`。 */
let ports: EditorAreaPorts | undefined

/** 已经长出过内容的会话（激活是单调的，记下来避免重复订阅）。 */
const grown = new Set<string>()

/**
 * 安装文件区的 Conversation target。
 *
 * @param installed - 注册与 binding 端口。
 * @returns 卸载函数：注销 target、清掉本模块状态。
 */
export function installEditorArea(installed: EditorAreaPorts): () => void {
  ports = installed
  const unregister = installed.register({
    target: EDITOR_AREA_TARGET,
    create: () => AREA_BUILDER,
    // 快照恒为 true；只要这个 target 被激活过，就算"有活动"。
    isActive: active => active,
  })
  return () => {
    if (ports === installed) ports = undefined
    grown.clear()
    unregister()
  }
}

/**
 * 文件区当前**能不能**长出内容区（= target 已注册）。
 *
 * 只回答"能力在不在"，没有副作用 —— 面板渲染期（内联兜底判定）可以安全调用。
 *
 * @returns 已安装时为 true。
 */
export function isEditorAreaAvailable(): boolean {
  return ports !== undefined
}

/**
 * 确保这个会话有一块内容区。
 *
 * 第一次调用会激活我们注册的 target，平台的 `conversationPhase` 随即从
 * `blank` 变成 `active`（欢迎页 → 对话布局）。同一会话重复调用是空操作。
 *
 * @param sessionId - 要长出内容区的会话（必须是屏幕上那个）。
 * @returns 该会话现在已经算 `active` 时为 true；平台没有 `uiConversation` /
 *   binding 拿不到 / 激活没生效时为 false（调用方应退回右栏资源页）。
 */
export function ensureEditorArea(sessionId: string): boolean {
  const current = ports
  if (current === undefined) return false
  if (grown.has(sessionId)) return true
  try {
    const binding = current.binding(sessionId)
    if (binding === undefined) return false
    /*
     * 第一次订阅就会 `activateTarget()`（平台保证），并且**同步**发布快照。
     * 订阅本身不需要保留：激活是单调的，之后的 publish 不会再撤销它。
     */
    const unsubscribe = binding.target(EDITOR_AREA_TARGET).subscribe(() => {})
    unsubscribe()
    if (!binding.snapshot.getSnapshot().activeTargets.has(EDITOR_AREA_TARGET)) return false
    grown.add(sessionId)
    return true
  } catch {
    // `uiConversation.binding()` 对不在屏幕上的会话会抛；按"长不出来"处理。
    return false
  }
}
