/**
 * 懒加载块（xterm）的加载器。
 *
 * 与 `dsh-ide-files` 的同名模块同构：宿主用
 * `GET /devtools-workbench/bundle/<name>.js` 发文件，这里插 `<script>` 再取全局。
 *
 * ## 为什么要自己搭一层
 *
 * DSH 的客户端加载器只认 `__ModuleLoader__.load({ id, factory })`，factory 里
 * 的 `require` 只能拿到 9 个种子模块和已加载的插件行 —— **拿不到网络上的块**。
 * 所以懒加载只能：宿主发文件 → 插 script → 块自己把导出挂到全局。
 *
 * ## 稳态开销
 *
 * 加载过的块会记在 `pending` 里（同一个块只插一次 script）。失败时**必须**把
 * 记录删掉，否则一次网络抖动会让这个块永远加载不了（重试直接命中失败的缓存）。
 */

/** xterm 句柄（`chunks/terminal.ts` 注册的实现）。 */
export interface TerminalHandle {
  /**
   * 往终端写数据。
   *
   * @param data - 数据。
   * @param onDone - **画完了**的回调。宿主的帧协议是背压的：必须在画完之后
   *   `acknowledge`，否则它再也不发下一帧。
   */
  write(data: string, onDone?: () => void): void
  /** 按容器尺寸重新计算行列（返回算出来的行列，容器不可见时为 `undefined`）。 */
  fit(): { cols: number; rows: number } | undefined
  /** 强制设置行列（`fit` 算出来的值被宿主上限夹过之后用）。 */
  resize(cols: number, rows: number): void
  /** 全量重置并开屏（宿主发来 snapshot 帧时）。 */
  reset(cols: number, rows: number): void
  /** 切换只读（不可写时禁掉输入）。 */
  setReadOnly(readOnly: boolean): void
  /** 销毁（卸载监听、释放 canvas）。 */
  dispose(): void
  /** 主题跟随宿主令牌。 */
  applyTheme(): void
}

/** 终端选项。 */
export interface TerminalOptions {
  /** 只读（宿主说不可写时）。 */
  readOnly: boolean
  /** 字号。 */
  fontSize: number
  /** 用户输入。 */
  onData(data: string): void
}

/** 块注册表。 */
export interface ChunkRegistry {
  terminal(host: HTMLElement, options: TerminalOptions): TerminalHandle
}

declare global {
  /** 懒加载块往这里注册自己。 */
  // eslint-disable-next-line no-var
  var __devtoolsWorkbenchChunk__: Partial<ChunkRegistry> | undefined
}

/** 块名 → 产物文件名（必须与 `tsdown.config.ts` 和宿主白名单一致）。 */
const SCRIPTS: Record<keyof ChunkRegistry, string> = {
  terminal: 'chunk-terminal.js',
}

/** 正在加载/已加载的块。 */
const pending = new Map<keyof ChunkRegistry, Promise<void>>()

/**
 * 加载一个块（幂等）。
 *
 * @param name - 块名。
 * @returns 加载完成。
 */
export function loadChunk(name: keyof ChunkRegistry): Promise<void> {
  if (typeof globalThis.__devtoolsWorkbenchChunk__?.[name] === 'function') return Promise.resolve()
  const existing = pending.get(name)
  if (existing !== undefined) return existing
  const promise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = `/devtools-workbench/bundle/${SCRIPTS[name]}`
    script.async = true
    script.onload = () => {
      if (typeof globalThis.__devtoolsWorkbenchChunk__?.[name] === 'function') resolve()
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
export async function useChunk<K extends keyof ChunkRegistry>(name: K): Promise<ChunkRegistry[K]> {
  await loadChunk(name)
  const impl = globalThis.__devtoolsWorkbenchChunk__?.[name]
  if (impl === undefined) throw new Error(`分块 ${name} 未注册`)
  return impl as ChunkRegistry[K]
}
