/**
 * xterm 懒加载块的加载器。
 *
 * 宿主用 `GET /devtools-terminal/bundle/chunk-terminal.js` 发文件（见
 * `src/routes.ts` 的白名单），这里插一个 `<script>`，再取块自己挂在全局上的
 * 工厂函数。
 *
 * ## 为什么不能 `require` 平台的 xterm
 *
 * DSH 的客户端加载器只认 `__ModuleLoader__.load({ id, factory })`，factory 里的
 * `require` 只能拿到 9 个种子模块和已加载的插件行 —— **拿不到网络上的块**。
 * 平台把 xterm 内联在自己的私有块里，也不给第三方插件，所以只能自己打一份、
 * 自己搭这条懒加载通道。
 *
 * ## 稳态开销与失败重试
 *
 * 加载过的块记在 `pending` 里（同一个块只插一次 script，多次打开终端共用一次
 * 网络请求）。**失败必须把记录删掉**：否则一次网络抖动会让这个块永远加载不了
 * （下一次重试直接命中失败的缓存，看起来就是"终端永远起不来"）。
 */

/** 终端视口尺寸（列 × 行）。 */
export interface TerminalGeometry {
  readonly cols: number
  readonly rows: number
}

/** 建终端时的一次性选项。 */
export interface TerminalChunkOptions {
  /** 等宽字体栈（已由正文拼好兜底字体）。 */
  readonly fontFamily: string
  /** 字号（px）。 */
  readonly fontSize: number
  /** 宿主的回滚行数配额；宿主没给就按 0（平台行为，回滚由宿主管）。 */
  readonly scrollback: number
  /** 只读（宿主说不可写时，禁掉键盘输入）。 */
  readonly readOnly: boolean
  /** 无障碍标签（读屏用）。 */
  readonly label: string
  /**
   * 打开输出里的链接（Ctrl/Cmd+点击）。
   *
   * 正文注入：**不能在块里直接 `window.open`** —— 「面板优先、回退系统浏览器」
   * 的落点规则在 `src/link-target.ts`，而 `ctx.sidebarRight` 只有正文那一侧拿得到。
   *
   * @param url - 已校验是 http(s) 的地址。
   */
  openUrl(url: string): void
  /**
   * 打开输出里的文件链接（票 18；`Foo.java:42`）。
   *
   * @param path - 文本里原样的路径。
   * @param line - 行号（1 起）。
   * @param column - 列号（1 起）。
   * @param base - 相对路径基准（终端 cwd）。
   */
  openFile(path: string, line?: number, column?: number, base?: string): void
  /**
   * 取当前终端工作目录（相对路径解析用；宿主没给时 undefined）。
   * @returns 绝对路径。
   */
  fileBase(): string | undefined
  /**
   * 用户键盘输入。
   *
   * @param data - 交给宿主 `view.write()` 的原始字节串。
   */
  onData(data: string): void
}

/** 一个已经打开的 xterm 实例（正文只通过这个面操作它）。 */
export interface TerminalChunkHandle {
  /**
   * 往终端写数据。
   *
   * @param data - VT 序列。
   * @param onDone - **解析完**的回调。宿主的帧协议是背压的：必须在写完之后
   *   `acknowledge`，否则它再也不发下一帧（终端看起来就是永久冻住）。
   */
  write(data: string, onDone?: () => void): void
  /** 全量重置并按宿主给的行列开屏（收到 snapshot 帧时）。 */
  reset(cols: number, rows: number): void
  /** 强制设置行列。 */
  resize(cols: number, rows: number): void
  /**
   * 按容器当前尺寸算行列并应用。
   *
   * @returns 算出来的行列；容器不可见/没有盒子尺寸时为 `undefined`。
   */
  fit(): TerminalGeometry | undefined
  /** 切换只读（不可写时禁掉输入）。 */
  setReadOnly(readOnly: boolean): void
  /**
   * 改字体。
   *
   * @returns 真的变了才为 `true`（调用方据此决定要不要重新 fit）。
   */
  setFont(fontFamily: string, fontSize: number): boolean
  /** 更新无障碍标签。 */
  setLabel(label: string): void
  /** 按容器当前计算样式换主题色（不重建终端）。 */
  applyTheme(): void
  /** 拿键盘焦点。 */
  focus(): void
  /** 销毁（卸载监听、释放 DOM）。 */
  dispose(): void
}

/** 懒加载块向全局注册的实现表。 */
export interface TerminalChunkRegistry {
  /**
   * 建一个终端。
   *
   * @param host - 挂载元素（必须已经在文档里）。
   * @param options - 选项。
   * @returns 句柄。
   */
  terminal(host: HTMLElement, options: TerminalChunkOptions): TerminalChunkHandle
}

/** 建终端工厂的简写。 */
export type TerminalChunkFactory = TerminalChunkRegistry['terminal']

declare global {
  /** 懒加载块往这里挂自己。 */
  // eslint-disable-next-line no-var
  var __devtoolsTerminalChunk__: Partial<TerminalChunkRegistry> | undefined
}

/** 块名 → 产物文件名（必须与 `tsdown.config.ts` 和 `src/routes.ts` 白名单一致）。 */
const SCRIPTS: Record<keyof TerminalChunkRegistry, string> = {
  terminal: 'chunk-terminal.js',
}

/** 路由前缀（必须与 `src/routes.ts` 的 `PREFIX` 一致）。 */
const BUNDLE_PREFIX = '/devtools-terminal/bundle'

/** 正在加载/已加载的块。 */
const pending = new Map<keyof TerminalChunkRegistry, Promise<void>>()

/**
 * 加载一个块（幂等）。
 *
 * @param name - 块名。
 * @returns 加载完成。
 */
export function loadChunk(name: keyof TerminalChunkRegistry): Promise<void> {
  if (typeof globalThis.__devtoolsTerminalChunk__?.[name] === 'function') return Promise.resolve()
  const existing = pending.get(name)
  if (existing !== undefined) return existing
  const promise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = `${BUNDLE_PREFIX}/${SCRIPTS[name]}`
    script.async = true
    script.onload = () => {
      if (typeof globalThis.__devtoolsTerminalChunk__?.[name] === 'function') resolve()
      else reject(new Error(`分块 ${name} 加载了但没有注册`))
    }
    script.onerror = () => {
      reject(new Error(`分块 ${name} 加载失败`))
    }
    document.head.append(script)
  })
  // ⚠️ 失败要把记录删掉：否则一次抖动会让这个块**永远**加载不了。
  const guarded = promise.catch((error: unknown) => {
    pending.delete(name)
    throw error
  })
  pending.set(name, guarded)
  return guarded
}

/**
 * 加载并取回实现。
 *
 * @param name - 块名。
 * @returns 实现。
 */
export async function useChunk<K extends keyof TerminalChunkRegistry>(name: K): Promise<TerminalChunkRegistry[K]> {
  await loadChunk(name)
  const implementation = globalThis.__devtoolsTerminalChunk__?.[name]
  if (implementation === undefined) throw new Error(`分块 ${name} 未注册`)
  return implementation as TerminalChunkRegistry[K]
}
