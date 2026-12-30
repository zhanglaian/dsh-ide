/**
 * 把插件手里的服务（终端视图 / 主题）变成**页签正文可以直接用的注入面**。
 *
 * ## 为什么走注入面，而不是在组件里 `ctx.get()`
 *
 * `sidebar.right.pane.tab` 是 **keyed + session 作用域**的槽：同一个组件要服务多个
 * 会话、多个页签，而「这个页签对应哪个会话」只有在注册时（`inject(sessionId)`）
 * 才知道。槽运行时会把 `inject` 的返回值作为 props 交给组件，并把 `keyedHooks` /
 * `hooks` 转成 `useTerminal` / `useTheme` 钩子（见 `@deepseek-ai/dsh-client-ui-slots`
 * 的 `InjectFace`）。平台的终端正文就是这么写的，我们照抄同一套契约。
 *
 * ## 为什么类型是结构化的
 *
 * `@deepseek-ai/dsh-api-terminal-controller/client` 不在 9 个种子模块里（不能 import，
 * 浏览器里会变成裸 require 直接失败），它导出的类型对我们也用不上 —— 我们只用
 * `ctx.webTerminals` 上的**实例方法**。所以这里用结构类型描述用到的字段，并做
 * **能力探测**（`view` 是不是函数），而不是版本比较。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { HostObservable, InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { TabId } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { outsideWorkspaceMessage } from '@zhangzhian/dsh-ide-shared/path-link'
import { createLinkOpener } from '../link-target.js'

/** 一帧渲染数据（宿主帧协议）。 */
export interface TerminalRenderFrame {
  readonly type: 'snapshot' | 'output'
  readonly screen?: string
  readonly data?: string
  readonly info?: { readonly cols: number; readonly rows: number }
}

/** 终端状态里正文读到的字段（宿主 `TerminalViewState` 的结构化子集）。 */
export interface TerminalStateSnapshot {
  readonly phase?: string
  readonly writable?: boolean
  readonly error?: string
  readonly title?: string
  readonly issue?: string
  readonly info?: {
    readonly state?: string
    readonly exitCode?: number
    readonly error?: string
    readonly title?: string
    /**
     * 终端初始工作目录（宿主 `WebTerminalInfo.cwd` 的结构化探测）。
     *
     * 不是所有 dsh 版本都有这个字段；端口上报只用它做标签，缺了不影响。
     */
    readonly cwd?: string
  }
  readonly render?: { readonly revision: number; readonly frame: TerminalRenderFrame }
  readonly environment?: {
    readonly maxCols?: number
    readonly maxRows?: number
    readonly scrollback?: number
  }
}

/** 可订阅的只读快照（`SnapshotStore` 的结构化形状）。 */
export interface TerminalStateSource {
  getSnapshot(): TerminalStateSnapshot
  subscribe(listener: () => void): () => void
}

/** 终端视图（宿主 `TerminalView` 的结构化子集）。 */
export interface TerminalViewLike {
  readonly id: string
  readonly state: HostObservable<TerminalStateSnapshot>
  /** 打开输出流；返回 detach 函数。**不调就一帧数据都不会来。** */
  mount(): () => void
  /** 重试/恢复（宿主的 recovery 逻辑）。 */
  refresh(): Promise<void>
  /** 重新接管输入。 */
  connect(): void
  /** 背压确认：必须在「画完这一帧」之后调，否则宿主不再发下一帧。 */
  acknowledge(revision: number): void
  write(data: string): void
  resize(cols: number, rows: number): void
}

/** 主题快照里正文用到的字段（平台 `ThemeSnapshot` 的结构化子集）。 */
export interface TerminalThemeSnapshot {
  readonly fontFamilies: { readonly terminal: string }
  readonly fontSizes: { readonly terminal: number }
}

/** 主题的 observable 形状（正文通过 `useTheme` 读）。 */
export type TerminalThemeSource = HostObservable<TerminalThemeSnapshot>

/** 正文注入面（与平台终端正文同名同形状）。 */
export interface TerminalBodyInjected {
  readonly view: (key: string) => TerminalViewLike
  readonly keyedHooks: {
    readonly terminal: (key: string) => HostObservable<TerminalStateSnapshot>
  }
  readonly hooks: {
    readonly theme: TerminalThemeSource
  }
  /**
   * 打开终端输出里的链接（Ctrl/Cmd+点击时由 `link-provider.ts` 调）。
   *
   * 不是 hook：正文把它原样交给懒加载块里的 link provider。**每次点击时**才解析
   * 落点（面板可用性可能变），见 `src/link-target.ts`。
   */
  readonly openUrl: (url: string) => void
  /**
   * 打开输出里的**文件链接**（票 18：`Foo.java:42`）—— Ctrl/Cmd+点击。
   *
   * 落点规则：文件插件提供 `devtoolsFilesNav.openLink` 时由它做**工作区判定**
   * （区内打开并定位；区外返回可读原因，这里 notify）。老版本文件插件没有
   * `openLink` 时退回 `openAt`（只处理相对路径；绝对路径给提示）。
   *
   * @param path - 文本里原样的路径。
   * @param line - 行号（1 起）。
   * @param column - 列号（1 起）。
   * @param base - 相对路径基准（终端 cwd）。
   */
  readonly openFile: (path: string, line?: number, column?: number, base?: string) => void
}

/** 正文组件的 props：槽运行时给的运行时 props + 注入面（文案走模块级 `t`）。 */
export type TerminalBodyProps = PropsRuntime<'sidebar.right.pane.tab'> & InjectFace<TerminalBodyInjected>

/** 宿主发现的 shell 清单（`webTerminals.launchShells` 的返回结构）。 */
export interface TerminalShellsLike {
  readonly shells: readonly { readonly path: string; readonly name: string }[]
  /** 宿主记住的「上次选择」；新环境或没选过时没有。 */
  readonly selectedShell?: string
}

/** 终端服务的最小结构（`ctx.webTerminals`）。 */
export interface WebTerminalsLike {
  view(
    sessionId: string,
    key: string,
    contentId: string,
    terminalId?: string,
    shellPath?: string,
  ): TerminalViewLike
  launchShells?(sessionId: string, signal: AbortSignal): Promise<TerminalShellsLike>
  selectShell?(path: string): void
}

/** 主题服务的最小结构（`ctx.theme`）。 */
export interface ThemeServiceLike {
  getTheme(): TerminalThemeSnapshot
}

/**
 * 探测终端服务在不在。
 *
 * 不能 `inject`：终端控制器可能没加载（用户关掉了那一行），插件仍应正常加载，
 * 只是正文显示「这个环境没有终端」。也不能读到一次 `undefined` 就放弃 —— 平台
 * 那个插件和我们同批加载，谁先跑完没有保证，所以正文在注册时再探一次。
 *
 * @param ctx - 客户端根上下文。
 * @returns 终端服务，或 undefined。
 */
export function getTerminals(ctx: Context): WebTerminalsLike | undefined {
  const service = ctx.get('webTerminals') as WebTerminalsLike | undefined
  return service !== undefined && typeof service.view === 'function' ? service : undefined
}

/**
 * 探测主题服务。
 *
 * @param ctx - 客户端根上下文。
 * @returns 主题服务，或 undefined。
 */
export function getTheme(ctx: Context): ThemeServiceLike | undefined {
  const service = ctx.get('theme') as ThemeServiceLike | undefined
  return service !== undefined && typeof service.getTheme === 'function' ? service : undefined
}

/**
 * 取一个页签 occurrence 的导航参数。
 *
 * @param ctx - 客户端根上下文。
 * @param sessionId - 会话 id。
 * @param key - 页签 occurrence key。
 * @returns 内容地址与参数。
 */
function occurrenceOf(
  ctx: Context,
  sessionId: SessionId,
  key: string,
): { contentId: string; params: unknown } {
  /*
   * `TabId` 在平台类型里是**品牌类型**（`{ readonly [BRAND]: 'TabId' }`），而这里拿到
   * 的 key 本来就是页签 occurrence 的 id：运行时就是同一个字符串，只是类型上要显式
   * 说明。不加这个断言，`tsc` 会报 `string 不能赋给 TabId`，整个仓库就 build 不出来
   * （发版脚本第一步就是 `pnpm build`）。
   */
  const occurrence = ctx.sidebarRight.tabDomain.occurrence(sessionId, { id: key as TabId })
  const navigation = occurrence.navigation.getSnapshot()
  return { contentId: navigation.address, params: navigation.params }
}

/**
 * 造正文的 `inject` 回调。
 *
 * @param ctx - 客户端根上下文。
 * @returns 槽注册时的 `inject(sessionId)`。
 */
export function createTerminalInjection(ctx: Context): (sessionId: string) => TerminalBodyInjected {
  return (sessionId) => ({
    view: (key) => {
      const terminals = getTerminals(ctx)
      if (terminals === undefined) throw new Error('devtools-terminal: 终端服务不在')
      const { contentId, params } = occurrenceOf(ctx, sessionId as unknown as SessionId, key)
      const terminalId =
        params !== undefined && params !== null && typeof params === 'object' && 'terminalId' in params
          ? (params as { terminalId: string }).terminalId
          : undefined
      const shellPath =
        params !== undefined && params !== null && typeof params === 'object' && 'shellPath' in params
          ? (params as { shellPath: string }).shellPath
          : undefined
      return terminals.view(sessionId, key, contentId, terminalId, shellPath)
    },
    keyedHooks: {
      // 宿主自己的 `state` 就是 HostObservable；直接转发（与平台终端正文一致）。
      terminal: (key) => {
        const terminals = getTerminals(ctx)
        if (terminals === undefined) throw new Error('devtools-terminal: 终端服务不在')
        const { contentId, params } = occurrenceOf(ctx, sessionId as unknown as SessionId, key)
        const terminalId =
          params !== undefined && params !== null && typeof params === 'object' && 'terminalId' in params
            ? (params as { terminalId: string }).terminalId
            : undefined
        const shellPath =
          params !== undefined && params !== null && typeof params === 'object' && 'shellPath' in params
            ? (params as { shellPath: string }).shellPath
            : undefined
        return terminals.view(sessionId, key, contentId, terminalId, shellPath).state
      },
    },
    hooks: {
      theme: {
        getSnapshot: () => (getTheme(ctx)?.getTheme() ?? DEFAULT_THEME),
        subscribe: (listener) => (ctx.on as (event: string, callback: () => void) => () => void)('theme/change', listener),
      },
    },
    openUrl: createUrlOpener(ctx),
    openFile: createFileLinkOpener(ctx, sessionId),
  })
}

/** 文件导航服务的最小结构（`devtoolsFilesNav`；文件插件缺席时为 undefined）。 */
interface FilesNavLike {
  openLink?: (
    sessionId: string,
    candidate: string,
    options?: { readonly line?: number; readonly column?: number; readonly base?: string },
  ) => string | undefined
  openAt?: (sessionId: string, path: string, line: number) => void
}

/**
 * 造「打开输出里的文件链接」动作（票 18）。
 *
 * @param ctx - 客户端根上下文。
 * @param sessionId - 当前会话 id。
 * @returns 打开动作。
 */
function createFileLinkOpener(
  ctx: Context,
  sessionId: string,
): (path: string, line?: number, column?: number, base?: string) => void {
  return (path, line, column, base) => {
    const nav = ctx.get('devtoolsFilesNav') as FilesNavLike | undefined
    const options = {
      ...(line === undefined ? {} : { line }),
      ...(column === undefined ? {} : { column }),
      ...(base === undefined ? {} : { base }),
    }
    if (nav?.openLink !== undefined) {
      const reason = nav.openLink(sessionId, path, options)
      if (reason !== undefined) notifyReadable(ctx, reason)
      return
    }
    // 老版本文件插件：只有相对路径能交给 `openAt`（绝对路径没有工作区判定能力）。
    if (nav?.openAt !== undefined && !/^(?:\/|[A-Za-z]:[\\/])/u.test(path)) {
      nav.openAt(sessionId, path.replaceAll('\\', '/'), line ?? 1)
      return
    }
    notifyReadable(ctx, outsideWorkspaceMessage(path))
  }
}

/**
 * 一条可读提示（不新增常驻横幅；有平台通知面就用它）。
 * @param ctx - 客户端根上下文。
 * @param text - 提示文本。
 */
function notifyReadable(ctx: Context, text: string): void {
  const menus = ctx.get('contextMenus') as { notify?: (message: string, success?: boolean) => void } | undefined
  if (menus?.notify !== undefined) {
    try {
      menus.notify(text, false)
      return
    } catch {
      // 通知面正在卸载：退到 console，别把这一下点击变成异常。
    }
  }
  console.warn(`[devtools-terminal] ${text}`)
}

/**
 * 右栏浏览器页签的最小调用面。
 *
 * ## 为什么用结构类型 + 一次断言，而不是 import 平台的浏览器包
 *
 * `openTab(kind, options)` 的 `params` 类型来自平台包里 `SidebarRightTabParamsMap`
 * 的模块增强；我们**故意不** import `@deepseek-ai/dsh-client-ui-sidebar-browser`
 * 的类型：
 *
 * 1. 那是**可选的**平台包（profile 可以关掉那一行，某些 dsh 安装里甚至没有），
 *    而本仓库的构建脚本是先 `rm -rf client` 再 `tsc` —— 类型一红（TS2307）就再也
 *    产不出客户端 bundle，dsh 直接把整个插件判为起不来（见 commit 0ab729f）。
 * 2. 那种"自己 declare module 增强同名字段"的写法更脆：平台哪天给 `browser` 的
 *    params 加字段，两份声明就冲突，构建在别人的机器上红。
 *
 * 运行时只用到一个方法，所以按结构描述它；`browser` 这个 kind 是平台契约里的
 * 字面量（见 `dsh-client-ui-sidebar-browser` 的 README：「Client plugins can open
 * a tab through `ctx.sidebarRight.openTab('browser', { params: { url } })`」）。
 */
interface BrowserTabFace {
  /**
   * 打开一个浏览器页签。
   *
   * @param kind - 固定 `'browser'`。
   * @param options - 导航参数：初始地址。
   */
  openTab(kind: 'browser', options: { readonly params: { readonly url: string } }): void
}

/**
 * 造正文用的「打开链接」动作。
 *
 * 落点规则全部在纯模块 `src/link-target.ts` 里（可 `node --test`），这里只把
 * 平台服务接成端口：
 *
 * - 面板可用性：`sidebarRightTabs.get('browser')` —— 页签类型注册了就可用；
 *   profile 里 `disabled: true` / 安装没有这个包时是 `undefined`，自动回退；
 * - 面板：`sidebarRight.openTab('browser', { params: { url } })` —— 展开右栏并把
 *   浏览器页签切到前台。**它不收地址、也不去重**：参数只记进 navigation.params，
 *   由页签首次挂载时自己去校验/加载（非法地址是面板里的一条报错提示，不抛错），
 *   而 `browser` kind 是 `multiple: true`，所以每点一次是一个**新页签**
 *   （与平台自己的聊天链接行为一致；平台没有"按 URL 找页签"的公开接口）；
 * - 回退：`window.open(..., 'noopener,noreferrer')` —— 浏览器里是新标签页，
 *   桌面端 carrier 会把它交给系统浏览器（`dsh-electron` 的 `linkBridge`）。
 *
 * @param ctx - 客户端根上下文（`sidebarRight` / `sidebarRightTabs` 在静态 inject 里）。
 * @returns 打开动作。
 */
function createUrlOpener(ctx: Context): (url: string) => void {
  return createLinkOpener({
    panelAvailable: () => ctx.sidebarRightTabs.get('browser') !== undefined,
    openInPanel: (url) => {
      ;(ctx.sidebarRight as unknown as BrowserTabFace).openTab('browser', { params: { url } })
    },
    openExternal: (url) => {
      window.open(url, '_blank', 'noopener,noreferrer')
    },
  })
}

/** 快捷键目录里本卡片用到的那几项（`ctx.shortcuts.catalog` 的结构化子集）。 */
export interface ShortcutEntryLike {
  readonly id: string
  readonly keys: readonly string[]
  readonly aria?: string | undefined
}

/** 快捷键服务的最小结构（`ctx.shortcuts`）。 */
export interface ShortcutsLike {
  readonly catalog: HostObservable<readonly ShortcutEntryLike[]>
}

/**
 * 快捷键服务缺席时的空目录。
 *
 * ⚠️ 不能"没有就不注入 hooks"：`hooks` 是**注入面形状**的一部分，少一个成员会让
 * `useShortcuts` 这个 prop 从有到无，而组件里的 Hook 调用不能跟着变。所以统一注入
 * 一个空目录 —— 卡片照常渲染，只是不显示快捷键提示。
 */
const EMPTY_SHORTCUTS: HostObservable<readonly ShortcutEntryLike[]> = {
  getSnapshot: () => [],
  subscribe: () => () => undefined,
}

/**
 * 探测快捷键服务。
 *
 * `shortcuts` 是平台自带的浏览器命令服务（引导页本身的快捷键提示也用它）；它不在
 * 我们的静态 `inject` 里 —— 缺了不该让插件加载失败，只是少一行快捷键提示。
 *
 * @param ctx - 客户端根上下文。
 * @returns 快捷键服务，或 undefined。
 */
export function getShortcuts(ctx: Context): ShortcutsLike | undefined {
  const service = ctx.get('shortcuts') as ShortcutsLike | undefined
  return service !== undefined && service.catalog !== undefined ? service : undefined
}

/**
 * 引导卡注入面。
 *
 * 宿主 shell 服务缺席时两个成员都不给 —— 卡片据此**不画**下拉菜单，而不是画一个
 * 点开永远是空的菜单（平台自己那张卡也是"有 shell 服务才有 chevron"）。
 * `hooks.shortcuts` 则**永远**给（见 `EMPTY_SHORTCUTS`）。
 */
export interface TerminalGuideInjected {
  readonly loadShells?: (signal: AbortSignal) => Promise<TerminalShellsLike>
  readonly selectShell?: (path: string) => void
  readonly hooks: {
    readonly shortcuts: HostObservable<readonly ShortcutEntryLike[]>
  }
}

/**
 * 造引导卡的 `inject` 回调。
 *
 * 引导卡是 `sidebar.right.tab.guide.entry`（session 作用域 keyed 槽）：注入面在
 * **渲染时**按会话求值，所以这里可以现探终端服务 —— 用户看到引导页时平台早就加载完了。
 * 能力探测也在这里做：宿主没有 `launchShells` 就不给 `loadShells`。
 *
 * @param ctx - 客户端根上下文。
 * @param sessionId - 当前会话 id（宿主 `launchShells` 按会话解析默认 shell）。
 * @returns 引导卡注入面。
 */
export function createGuideInjection(ctx: Context, sessionId: string): TerminalGuideInjected {
  const terminals = getTerminals(ctx)
  const launchShells = terminals?.launchShells
  const shortcuts = getShortcuts(ctx)?.catalog ?? EMPTY_SHORTCUTS
  if (terminals === undefined || launchShells === undefined) {
    return { hooks: { shortcuts } }
  }
  return {
    hooks: { shortcuts },
    loadShells: (signal) => launchShells.call(terminals, sessionId, signal),
    selectShell: (path) => {
      getTerminals(ctx)?.selectShell?.(path)
    },
  }
}

/**
 * 主题服务缺席时的兜底值。
 *
 * 只影响终端字号/字体；颜色由 CSS 令牌决定，不会变成黑底白字。
 */
const DEFAULT_THEME: TerminalThemeSnapshot = {
  fontFamilies: { terminal: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
  fontSizes: { terminal: 13 },
}

