/**
 * 「跳到源码某一行」的动作面。
 *
 * 文件编辑器在 `dsh-ide-files` 这个独立 bundle 里，runs 拿不到它的模块：
 * 它用根上下文的 `provide('devtoolsFilesNav', { openAt })` 把能力交出来，
 * 这里在 `apply()` 里 `ctx.get()` 读到之后存成模块级函数 —— 和
 * `debug-action.ts` / `terminal-action.ts` 同一套"可选服务 + 函数面"模式。
 *
 * 文件插件没装时调用是 no-op（断点列表点一行最多不跳，不会报错）。
 */
/** 当前可用的导航动作。 */
let action: ((sessionId: string, path: string, line: number) => void) | undefined

/**
 * 文件插件提供的**文本链接**打开能力（票 18；`openLink(candidate, {line, column, base})`）。
 *
 * 与 `openAt` 的区别：它接受文本里原样的路径（含绝对路径），自己做工作区判定，
 * 非工作区时返回可读原因。老版本文件插件没有它（undefined）→ 退回 `openAt`。
 */
let linkAction:
  | ((
      sessionId: string,
      candidate: string,
      options?: { readonly line?: number; readonly column?: number; readonly base?: string },
    ) => string | undefined)
  | undefined

/** 一条可读提示的落点（由 index 注入平台通知面）。 */
let notify: ((text: string) => void) | undefined

/**
 * 安装动作（由 `index.tsx` 调）。
 * @param next - 动作，或 undefined。
 */
export function setOpenSource(next: ((sessionId: string, path: string, line: number) => void) | undefined): void {
  action = next
}

/**
 * 安装文本链接动作与提示落点（由 `index.tsx` 在拿到 `devtoolsFilesNav` /
 * `contextMenus` 后调用；文件插件缺席时传 undefined）。
 * @param next - 打开动作。
 * @param notifyFn - 可读提示。
 */
export function setOpenSourceLink(
  next:
    | ((
        sessionId: string,
        candidate: string,
        options?: { readonly line?: number; readonly column?: number; readonly base?: string },
      ) => string | undefined)
    | undefined,
  notifyFn?: (text: string) => void,
): void {
  linkAction = next
  notify = notifyFn
}

/**
 * 打开一段**文本链接**（控制台里的 `Foo.java:42`，票 18）。
 *
 * 文件插件提供 `openLink` 时：区内打开并定位、区外给可读提示；没有时退回相对
 * 路径的 `openAt`（绝对路径给提示）。文件插件完全没装时静默 no-op（与断点跳转
 * 同一取舍）。
 * @param sessionId - 会话 id。
 * @param candidate - 文本里原样的路径。
 * @param options - 行/列/相对基准。
 */
export function openSourceLink(
  sessionId: string,
  candidate: string,
  options: { readonly line?: number; readonly column?: number; readonly base?: string } = {},
): void {
  if (linkAction !== undefined) {
    const reason = linkAction(sessionId, candidate, options)
    if (reason !== undefined) notify?.(reason)
    return
  }
  // 老版本文件插件：只有相对路径能交给 openAt（绝对路径没有工作区判定能力）。
  if (!/^(?:\/|[A-Za-z]:[\\/])/u.test(candidate)) {
    openSourceAt(sessionId, candidate.replaceAll('\\', '/'), options.line ?? 1)
  }
}

/**
 * 打开源码并定位到某一行。
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @param line - 行号（1-based）。
 */
export function openSourceAt(sessionId: string, path: string, line: number): void {
  // 文件插件没装时静默：点断点列表最多"不跳"，不值得弹错。
  if (action === undefined) return
  action(sessionId, path, line)
}
