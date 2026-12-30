/**
 * 「点文件 / 点链接」的**打开目标**：中间内容区编辑器，还是平台资源页（右栏新页签）。
 *
 * ## 背景（B7 真机回归）
 *
 * 旧逻辑用 `probeStrip()`（`[data-conversation-tabs]` 是否存在 + `tab.actions` 注入面）
 * 决定走哪条路。DSH 0.2.2 的 `ConversationSessionHeader` 是
 * `showTabs = !hideChrome && tabs.length > 1` —— **只有「对话」一个视图时页签条不存在**，
 * 于是「活跃会话、还没打开过任何文件」这个最普通的场景 `probeStrip()` 恒为 false，
 * 首次点文件被送去平台 `openResource`（右栏新页签），用户看到编辑器跑到右栏。
 *
 * 正确判据是**平台有没有在渲染内容区视图**，也就是
 * `[data-conversation-content]` 上的 `data-content-phase`：
 *
 * - `active`：`conversation.view` 已挂上 —— 直接走 `openFile`；
 * - `hero` / `settling`（空白会话：新会话欢迎页 / 历史还在载入）：平台
 *   `DefaultConversationViews` 在空白会话直接 `return null`，**`conversation.view`
 *   根本不渲染**。这时先用 `ensureEditorArea()`（见 `tabs/activity.ts`）让会话
 *   "长出"内容区，能长出来就走 `openFile`，页签条一出现 `activateTab()` 就能收敛；
 *   长不出来（没有 `uiConversation` / 后台会话）才退回平台资源页；
 * - 元素缺失 / 属性为空：连内容区都没有，按空白处理；
 * - 右栏全屏盖住内容区（手机 / 手动全屏）：即使 `active` 也交给资源页（切了也看不见）。
 *
 * `stripAvailable` 只作诊断/其它逻辑用，**不再是选路的必要条件**。
 *
 * ⚠️ 平台**不会**把 `'blank'` 写进 `data-content-phase`：`ConversationMainPanel` 只写
 * `settling | hero | active`（`'blank'` 是 shell 内部的另一层概念）。所以判据必须是
 * "**是不是 `active`**"，而不是"是不是 `blank`" —— 后者永远不成立（0.2.2-rc.3 实测）。
 */

/** 打开目标。 */
export type OpenTarget = 'content' | 'resource'

/** `chooseOpenTarget` 的输入（全部来自点击这一刻的探测）。 */
export interface OpenTargetInputs {
  /** 内容区页签条当前是否存在（`probeStrip()` 的结果）。仅诊断用，不参与判定。 */
  readonly stripAvailable: boolean
  /** 右栏是否全屏盖住内容区。 */
  readonly sidebarFullscreen: boolean
  /**
   * `[data-conversation-content]` 的 `data-content-phase`（平台只会写这三个值之一）。
   *
   * - `'active'`：内容区正在渲染 `conversation.view` —— 直接能承载编辑器；
   * - `'hero'`：空白会话的欢迎页（新会话 / 没有消息）；
   * - `'settling'`：空白会话正在载入历史；
   * - `undefined`：元素缺失（没有内容区）。
   *
   * `'blank'` 是平台 shell 的**内部** phase，不会出现在这个属性上（见文件头）。
   */
  readonly contentPhase: string | undefined
  /**
   * 空白会话**能不能长出一块内容区**（`ensureEditorArea()` 的结果）。
   *
   * 只有 `hero` / `settling` / `blank` 会用到它；`active` 和 `undefined` 不看这个值。
   */
  readonly canGrow: boolean
}

/**
 * 选打开目标（**纯函数**，矩阵测试直接喂输入）。
 *
 * @param inputs - 点击这一刻的探测结果。
 * @returns `'content'` = 走 `openFile`（中间内容区）；`'resource'` = 平台资源页。
 */
export function chooseOpenTarget(inputs: OpenTargetInputs): OpenTarget {
  if (inputs.sidebarFullscreen) return 'resource'
  if (inputs.contentPhase === 'active') return 'content'
  if (inputs.contentPhase === undefined) return 'resource'
  // hero / settling（以及历史值 'blank'）：空白会话默认不渲染 conversation.view。
  // 能"长出"内容区就走内容区（openFile 里已经激活过 target），否则退回资源页。
  return inputs.canGrow ? 'content' : 'resource'
}

/**
 * 读内容区当前 phase。
 *
 * 元素缺失/属性为空都返回 `undefined`（按空白会话处理）；SSR/无 document 时也返回
 * `undefined`（调用方会走资源页兜底，不会白屏）。
 *
 * @returns phase 字符串；探测不到时 undefined。
 */
export function probeContentPhase(): string | undefined {
  if (typeof document === 'undefined') return undefined
  const element = document.querySelector<HTMLElement>('[data-conversation-content]')
  if (element === null) return undefined
  const phase = element.getAttribute('data-content-phase')
  return phase === null || phase === '' ? undefined : phase
}

/** `runOpenTarget` 的端口（测试可喂假实现，不碰 DOM）。 */
export interface OpenTargetPorts {
  /** 页签条是否存在（只用于诊断上报，不参与判定）。 */
  readonly isStripAvailable: () => boolean
  /** 右栏是否全屏。 */
  readonly isSidebarFullscreen: () => boolean
  /** 读内容区 phase。 */
  readonly readContentPhase: () => string | undefined
  /** 空白会话能不能长出一块内容区（`ensureEditorArea()` 的结果）。 */
  readonly canGrow: () => boolean
  /** 走中间内容区编辑器。 */
  readonly openContent: () => void
  /** 走平台资源页（右栏新页签）；注入面缺失时省略。 */
  readonly openResource?: (() => void) | undefined
}

/**
 * 按 {@link chooseOpenTarget} 的结论执行一次打开（端口可注入，便于单测）。
 *
 * 兜底：选了 `'resource'` 但平台没给 `openResource` 注入面时，仍然走内容区 ——
 * 宁可走 `openFile`（有激活重试）也不要"点了没反应"。
 *
 * @param ports - 探测与执行端口。
 * @returns 实际执行的目标（便于调用方打日志/测试）。
 */
export function runOpenTarget(ports: OpenTargetPorts): OpenTarget {
  const chosen = chooseOpenTarget({
    stripAvailable: ports.isStripAvailable(),
    sidebarFullscreen: ports.isSidebarFullscreen(),
    contentPhase: ports.readContentPhase(),
    canGrow: ports.canGrow(),
  })
  if (chosen === 'resource' && ports.openResource !== undefined) {
    ports.openResource()
    return 'resource'
  }
  ports.openContent()
  return 'content'
}

/** 「内联兜底视图」的输入（侧边栏面板下半截那个 FileViewer）。 */
export interface InlineViewInputs {
  /** `chooseOpenTarget` 的结论。 */
  readonly contentTarget: OpenTarget
  /** 平台是否给了 `openResource` 注入面。 */
  readonly hasOpenResource: boolean
}

/**
 * 要不要在侧边栏面板里内联画一个 FileViewer。
 *
 * 只有一种情况：**打开目标本该是资源页**（空白会话长不出内容区 / 无内容区 /
 * 右栏全屏），但平台连 `openResource` 注入面都没给 —— 不内联就"点文件静默无反应"。
 *
 * 能长出内容区的空白会话（{@link OpenTargetInputs.canGrow}）永远不内联：
 * `openFile` 会把页签注册进刚出现的内容区，有 12 帧激活重试收敛。
 *
 * @param inputs - 选路结论 + 注入面可用性。
 * @returns 需要内联兜底时为 true。
 */
export function shouldShowInline(inputs: InlineViewInputs): boolean {
  return inputs.contentTarget === 'resource' && !inputs.hasOpenResource
}
