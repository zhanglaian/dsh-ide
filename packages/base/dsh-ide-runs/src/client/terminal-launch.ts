/**
 * 「点启动 → 在平台自己的终端里执行启动命令」。
 *
 * ## 这个文件解决的是什么
 *
 * 用户的原话：「你打开没用呀，还是要执行命令的呀。不然我项目怎么启动」——
 * 只把右栏「终端」页签开出来是不够的，**里面得真的在跑那条启动命令**。
 *
 * 平台的终端（`@deepseek-ai/dsh-client-ui-sidebar-terminal` + `ctx.webTerminals`）
 * **没有任何"在终端里执行一条命令"的公开接口**，查证如下（都在本机安装的包里）：
 *
 * - 宿主起 PTY 时 `argv: [shell.path, ...shell.args]`
 *   （`dsh-api-terminal-controller/lib/index.js:993`）—— argv 里没地方放命令；
 * - 客户端 RPC `remote.create()` 只收 `{ id, shellPath, cols, rows }`
 *   （`.../lib/client.js:197`），没有 command / argv / input 参数；
 * - `TerminalView.write()`（`.../lib/client.js:271`）要求**自己是当前写附件**
 *   （`state.writable` 且 `attachmentId` 匹配），否则**静默丢弃**——不抛错，
 *   不返回 false，什么都不发生。
 *
 * ## 所以只能这么绕（实测可行）
 *
 * 关键在于 `ClientTerminals.view()` 的**幂等性**：
 *
 * ```
 * view(sessionId, key, contentId)   // 键是 (sessionId, key)
 * ```
 *
 * 页签里的终端由平台自己的 view 持有，它的 `key` 就是**页签 id**、`contentId`
 * 就是页签的地址（`sidebar://terminal/<uuid>`）。而 `sidebarRight.openTabs`
 * 是公开的 ObservableSnapshot，**这两样都能直接读到**。于是：
 *
 * 1. `sidebarRight.openTab('terminal')` —— 让平台把页签建出来（它自己会挂 view）；
 * 2. 从 `openTabs` 里等这个新页签，读出 `tabId` 和 `contentId`；
 * 3. `webTerminals.view(sessionId, tabId, contentId)` —— **拿回来的就是页签
 *    自己那个 view 对象**（同一个 key，同一个 Map 条目），不是新建的；
 * 4. 等它 `state.writable === true`（= 已经 `hold` 完并且 follow 上了），
 *    `view.write('命令\r')`。
 *
 * 第 3 步是整件事的关键：写进**页签自己的** view，命令才会出现在屏幕上。
 * 自己另建一个 view（哪怕是同一把 PTY）也能让命令跑起来，但**屏幕上什么都
 * 看不到** —— 宿主只把输出推给当前附件，另一个 view 的写入也不会渲染到
 * 页签里（两个都实测过）。
 *
 * ## 为什么不用 `ctx.webTerminals` 的静态 inject
 *
 * `webTerminals` 由 `dsh-api-terminal-controller/client` 提供，而且它**晚于**
 * 我们的 apply 才起来（实测：apply 里 `ctx.get('webTerminals')` 是
 * `undefined`，几秒后才有）。所以这里用 `ctx.inject(...)` 现取，并且
 * **不能**把它写进 `apply()` 的静态 inject 列表 —— 静态列表等不齐就整个 apply
 * 不执行，连「开发工具」页签都注册不上（同一个坑见 README 坑 59）。
 */
/** 等待"页签出现"的时限。真实耗时约 0.5~2s，给足余量。 */
const TAB_TIMEOUT_MS = 20_000
/** 等待"终端可写"的时限。宿主起 PTY + hold 握手，冷启动实测 ~0.5s。 */
const WRITABLE_TIMEOUT_MS = 25_000
/** 轮询间隔。两个等待都用它。 */
const POLL_MS = 250

/**
 * 页签清单里我们需要的两个字段（平台声明为 `SidebarRightOpenTab`）。
 *
 * ⚠️ 这里**故意**手写而不是 import 平台的 `SidebarRightOpenTab`：
 * 公开面 `.../client` 不导出它，而 `sidebarRight` 的类型来自
 * `SidebarRightController`（有 `openTabs`），那个类也不在公开面导出。
 * 手写的代价是"平台改字段名不会有编译错误"，所以下面**逐字段做了运行时校验**
 * （`readTab`），拿不到就返回一条能看懂的原因，不会静默出错。
 * 另外：这一小块是**只读**的 —— 我们只从平台已经维护好的事实里读，
 * 不碰它的布局状态。
 */
interface OpenTabLike {
  readonly tabId: string
  readonly kind: string
  readonly contentId: string
}

/** 终端 view 上我们用到的那一小块（`view()` 的返回值）。 */
interface TerminalModelLike {
  readonly state: {
    readonly getSnapshot: () => {
      readonly phase: string
      readonly writable: boolean
      readonly issue?: string
      readonly error?: string
      readonly title?: string
    }
  }
  readonly write: (data: string) => void
}

/** `sidebarRight` 上我们用到的那一小块。 */
interface SidebarRightLike {
  readonly openTab: (kind: string) => void
  readonly openTabs: { readonly getSnapshot: () => readonly unknown[] }
}

/** `webTerminals` 上我们用到的那一小块。 */
interface WebTerminalsLike {
  readonly view: (sessionId: string, key: string, contentId: string, terminalId?: string) => TerminalModelLike
}

/**
 * 启动要用到的两个能力。
 *
 * ⚠️ 为什么是**函数**而不是值：`webTerminals` 由
 * `dsh-api-terminal-controller/client` 提供，而且**晚于**我们插件的 apply 才起来
 * （实测：apply 里 `ctx.get('webTerminals')` 是 undefined，几秒后才有）。
 * 注册组件时把这两个读取函数交出去，**点启动的那一刻**才真正取服务。
 *
 * ⚠️ 为什么不让组件自己去 `ctx.get`：cordis 的槽**不会**把 `ctx` 作为 prop
 * 传下来（`sidebar.right.pane.tab` 的 inject 面是 `SidebarRightTabInjected`，
 * 没有 `ctx`）。实测 `props.ctx` 是 `undefined`，于是启动静默地走了回退分支 ——
 * 界面上看起来"终端开了但没执行命令"。所以在注册处闭包捕获，明确传进来。
 */
export interface TerminalLaunchServices {
  /** 读右栏页签清单（用来认出刚打开的那个终端页签）。 */
  readonly openTabs: () => readonly unknown[]
  /** 打开一个页签类型。 */
  readonly openTab: (kind: string) => void
  /** 取某个终端的模型；键是 `(sessionId, key)`，同键返回**同一个**对象。 */
  readonly view: (sessionId: string, key: string, contentId: string, terminalId?: string) => TerminalModelLike
}

/**
 * 把一个页签快照读成 `OpenTabLike`；字段不全就返回 undefined。
 * @param value - `openTabs` 快照里的一个元素（`unknown`）。
 * @returns 字段齐全时是它，否则 undefined。
 */
function readTab(value: unknown): OpenTabLike | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const tab = value as { tabId?: unknown; kind?: unknown; contentId?: unknown }
  if (typeof tab.tabId !== 'string' || typeof tab.kind !== 'string') return undefined
  if (typeof tab.contentId !== 'string') return undefined
  return { tabId: tab.tabId, kind: tab.kind, contentId: tab.contentId }
}

/** 「在终端里执行」的输入。 */
export interface TerminalLaunchRequest {
  /** 目标会话。 */
  readonly sessionId: string
  /** 要执行的一行或多行命令（每行末尾自动补回车）。 */
  readonly commands: readonly string[]
  /**
   * 最后一条要不要按回车（默认 `true`）。
   *
   * ★ `false` = **只把命令打到提示符上，让用户自己按 Enter**。「运行中」那一段的
   * 「命令行」按钮要的就是这个：服务已经在后台跑了，跳过去再回车就是起**第二个
   * 实例**（端口冲突）。用户看到命令、确认无误再按回车，才是安全的。
   */
  readonly submitLast?: boolean
}

/** 「在终端里执行」的结果。 */
export type TerminalLaunchResult =
  | { readonly ok: true; readonly screen: string }
  | { readonly ok: false; readonly reason: string }

/** 等到 `probe()` 为真，或超时。 */
async function waitFor(probe: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (probe()) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => {
      setTimeout(resolve, POLL_MS)
    })
  }
}

/**
 * 打开平台右栏的「终端」页签，把命令真的敲进去执行。
 *
 * 全程只碰平台**公开**的接口（`sidebarRight.openTab` / `openTabs` /
 * `webTerminals.view().write()`），没有绕过任何所有权模型：页签还是页签，
 * 终端还是平台那个终端，我们只是**替用户把命令打进去**。
 * @param services - 两个能力（见 `TerminalLaunchServices`）。
 * @param request - 会话与命令。
 * @returns 成功时带上终端标题；失败时带原因（调用方据此回退到后台运行）。
 */
export async function launchInTerminal(
  services: TerminalLaunchServices,
  request: TerminalLaunchRequest,
): Promise<TerminalLaunchResult> {
  const commands = request.commands.map((line) => line.trim()).filter((line) => line !== '')
  if (commands.length === 0) return { ok: false, reason: t('terminal.thereCommandExecute') }

  // 服务是“用的时候”才取的（见 TerminalLaunchServices），
  // 所以到这里才能确定它真的在不在。
  if (typeof services.view !== 'function') {
    return { ok: false, reason: t('terminal.platformTerminalService') }
  }

  /** 当前打开的终端页签。 */
  const terminalTabs = (): readonly OpenTabLike[] =>
    services
      .openTabs()
      .map((value) => readTab(value))
      .filter((tab): tab is OpenTabLike => tab !== undefined && tab.kind === 'terminal')

  // ① 记下现有终端页签，好在 ③ 里认出**新开的这个**。
  const seen = new Set(terminalTabs().map((tab) => tab.tabId))

  // ② 让平台自己把页签建出来（它自己会 create PTY + 挂 view）。
  services.openTab('terminal')

  // ③ 等这个新页签出现，读出它的身份。
  let tab: OpenTabLike | undefined
  const appeared = await waitFor(() => {
    tab = terminalTabs().find((candidate) => !seen.has(candidate.tabId))
    return tab !== undefined
  }, TAB_TIMEOUT_MS)
  if (!appeared || tab === undefined) {
    return { ok: false, reason: t('terminal.timedOutWaiting') }
  }

  // ④ ★ 用页签自己的 (tabId, contentId) 取回**同一个** view 对象。
  //    换个 key 就会拿到另一个 view —— 命令照样能跑，但屏幕上看不到。
  const view = services.view(request.sessionId, tab.tabId, tab.contentId)

  // ⑤ 等它可写。`writable` 为假时 `write()` 是**静默丢弃**，所以这一步不能省。
  const ready = await waitFor(() => view.state.getSnapshot().writable, WRITABLE_TIMEOUT_MS)
  if (!ready) {
    const snapshot = view.state.getSnapshot()
    const detail = snapshot.error ?? snapshot.issue ?? snapshot.phase
    return { ok: false, reason: t('terminal.terminalDidBecome', { p1: detail }) }
  }

  // ⑥ 逐行敲进去。用 `\r`（回车）而不是 `\n` —— PTY 认的是 `\r`。
  //    ⚠️ 最后一行可能**故意不回车**（`submitLast: false`）：写进 PTY 的字符会
  //    留在 shell 的行缓冲里，用户看到命令、自己按 Enter 才执行。
  for (const [index, command] of commands.entries()) {
    const last = index === commands.length - 1
    view.write(last && request.submitLast === false ? command : `${command}\r`)
  }

  return { ok: true, screen: view.state.getSnapshot().title ?? t('terminal.fallbackTitle') }
}

/**
 * 把一条 run 变成"跳到命令行"要敲的两行：先 cd 到它的目录，再把命令打在提示符上。
 *
 * ★ 命令**不回车**（调用方传 `submitLast: false`）：服务已经在跑了，回车就是起
 * 第二个实例。
 * @param cwd - 这条 run 的工作目录（**绝对路径**，`RunRecord.cwd` 就是）。
 * @param command - 要打在提示符上的命令（`commandLine(record)`）。
 * @returns 两行命令。
 */
export function terminalJumpCommands(cwd: string, command: string): string[] {
  return [`cd ${quoteWord(cwd)}`, command]
}

/** 一个词是否**不需要**引号就能安全地交给 shell。 */
const BARE_WORD = /^[\w@%+=:,./-]+$/u

/**
 * 把一个词转义成 shell 里等价的一个词。
 *
 * 能裸写就裸写：`pnpm run dev` 而不是 `'pnpm' 'run' 'dev'` —— 用户在屏幕上
 * **看得见**这条命令（还要能照着念、照着改），加一堆引号很难读。
 * 含空格或元字符时用单引号包起来，单引号自身按 `'\''` 转义。
 * @param value - 原始词。
 * @returns shell 里等价的写法。
 */
function quoteWord(value: string): string {
  if (value !== '' && BARE_WORD.test(value)) return value
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * 把一条启动请求拼成终端里的一行命令。
 *
 * ⚠️ 这里**故意**用 `cd <dir> &&` 而不是另起 shell：终端的 cwd 是会话工作区根，
 * 而配置的 `cwd` 是相对根的子目录（`view.ts` 的 `joinSubpath` 就是拼这个的）。
 * @param cwd - 相对工作区根的目录（空串 = 根）。
 * @param argv - 命令与参数。
 * @returns 可直接粘进 shell 的一行命令。
 */
export function shellCommandFor(cwd: string, argv: readonly string[]): string {
  const command = argv.map((word) => quoteWord(word)).join(' ')
  if (cwd === '' || cwd === '.') return command
  return `cd ${quoteWord(cwd)} && ${command}`
}
import { t } from './locale/index.js'
