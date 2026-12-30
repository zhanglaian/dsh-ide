/**
 * 「页签条上哪一个按钮是**我们的**某个视图」—— 唯一一处判定。
 *
 * ## 为什么必须只有一处
 *
 * 平台的 `conversation.view` 页签条渲染出来是这样（宿主源码，不是我们能改的）：
 *
 * ```jsx
 * <button key={viewTab.id} role="tab" aria-selected={viewTab.id === active?.id}>
 *   {viewTab.label}
 * </button>
 * ```
 *
 * `key` **不进 HTML 属性**，`className` 是 CSS Module 的哈希类名 —— 也就是说
 * DOM 上**没有任何字段**直接写着 view id。
 *
 * 而这段判定有**两个**调用方（激活页签、给预览标签加斜体），它们必须给出同一个
 * 答案：一边认为"1 号按钮是我们的"、另一边认为"2 号"，就会出现"点 A 却激活了 B"
 * 或者"斜体加在了别人的页签上"。所以判定只写在这里。
 *
 * ## 两层识别
 *
 * 1. **React 的 fiber key（首选，精确）**：React 把 `key` 存在宿主节点的
 *    `__reactFiber$<rand>` 上。读它就能拿到准确的 view id，**不受别的插件影响**。
 *    这是 React 的内部字段（不是公开契约），所以只当第一层。
 * 2. **文本匹配（退路）**：标题就是文件名。麻烦在于**别的插件也用文件名当标题**
 *    —— 本仓库的 `dsh-ide-git` 就是这样（diff 页签标题 = 文件名）。
 *    所以这一层**只在唯一命中时**才给答案。
 *
 * 歧义时返回 `undefined`：加斜体那边宁可不标（不能改别人的样式），激活那边再用
 * {@link pickAmbiguousTab} 做一次"最不坏"的选择（见它的注释）。
 */

/** React 挂在宿主节点上的内部字段前缀。 */
const FIBER_PREFIXES = ['__reactFiber$', '__reactInternalInstance$'] as const

/**
 * 从 DOM 节点上读出 React 的 `key`（= 平台传的 `viewTab.id`）。
 *
 * ⚠️ React 内部字段。读不到时**必须**安静返回空串 —— 调用方靠它退到文本匹配，
 * 不能因为拿不到就整个功能失效。
 *
 * @param node - DOM 节点。
 * @returns key；读不到时为空串。
 */
export function viewIdOfNode(node: HTMLElement): string {
  for (const property of Object.keys(node)) {
    if (!FIBER_PREFIXES.some((prefix) => property.startsWith(prefix))) continue
    let fiber = (node as unknown as Record<string, { key?: unknown; return?: unknown } | undefined>)[property]
    // 往上留两层：不同 React 版本里指针可能落在子 fiber 上。
    for (let depth = 0; depth < 3 && fiber !== undefined && fiber !== null; depth += 1) {
      if (typeof fiber.key === 'string' && fiber.key !== '') return fiber.key
      const parent: unknown = fiber.return
      fiber = parent !== null && typeof parent === 'object' ? (parent as { key?: unknown; return?: unknown }) : undefined
    }
  }
  return ''
}

/**
 * 取页签条上的全部页签按钮。
 *
 * @param strip - 页签条。
 * @returns 按钮数组。
 */
export function tabButtons(strip: HTMLElement): HTMLElement[] {
  return Array.from(strip.querySelectorAll<HTMLElement>('[role="tab"]'))
}

/**
 * 精确找出属于 `viewId` 的那个按钮。
 *
 * @param buttons - 页签按钮。
 * @param viewId - 目标 view id。
 * @param label - 目标标题（退路匹配用）。
 * @returns 按钮；**不确定时为 `undefined`**。
 */
export function findTabButton(buttons: readonly HTMLElement[], viewId: string, label: string): HTMLElement | undefined {
  for (const button of buttons) {
    if (viewIdOfNode(button) === viewId) return button
  }
  const matches = buttons.filter((button) => (button.textContent ?? '').trim() === label)
  return matches.length === 1 ? matches[0] : undefined
}

/**
 * 歧义时的**最不坏**选择：优先没被选中的那个同名页签。
 *
 * 为什么激活路径需要它、加斜体路径不需要：
 *
 * - 加斜体错了是**改别人的样式**（可见的错误，而且会让人以为我们的页签坏了）→ 宁可不标；
 * - 激活错了最坏是"切到了同名的另一个页签"，**内容仍然是同名文件**，而什么都不做
 *   会让用户点了文件却没有任何反应（看起来像插件没工作）→ 还是切。
 *
 * @param buttons - 页签按钮。
 * @param label - 目标标题。
 * @returns 按钮；一个都没有时为 `undefined`。
 */
export function pickAmbiguousTab(buttons: readonly HTMLElement[], label: string): HTMLElement | undefined {
  const matches = buttons.filter((button) => (button.textContent ?? '').trim() === label)
  return matches.find((button) => button.getAttribute('aria-selected') !== 'true') ?? matches[0]
}
