/**
 * **惰性分块加载器**。
 *
 * ## 为什么需要它
 *
 * `mermaid` 打完包 1 MB 出头，`@xterm/xterm` 加上 fit 插件也有几百 KB。
 * 全塞进 `client.js` 的话，**每一个**打开 DSH 的用户都要下载它们 ——
 * 哪怕他从来不点 `.mmd` 文件、从来不打开工作台终端。
 *
 * 所以核心包（`client.js`）里只有面板、树、编辑器；这两个重家伙各自打成
 * 一个 **IIFE 分块**，需要时才 `<script src>` 拉进来。
 *
 * ## 分块怎么"注册"自己
 *
 * 分块的 `tsdown` 配置**不带** module-loader 的 banner/footer —— 它不是 DSH
 * 插件，只是一个普通脚本。它执行时把自己挂到全局：
 *
 * ```js
 * (globalThis.__devtoolsFilesChunk__ ??= {}).mermaid = renderMermaid
 * ```
 *
 * 核心包读同一个全局对象。所以两边**唯一的契约**就是这个对象上的键，
 * 而这个契约由 TypeScript 的 {@link ChunkRegistry} 强制（两个分块都 import
 * 这个类型）。
 *
 * ## 加载去重
 *
 * 同一个分块只拉一次：`pending` 里存 Promise，第二个调用者直接复用。
 * 失败时**把 Promise 从表里删掉** —— 否则一次网络抖动会让这个功能永久不可用
 * （用户重试也拿到那个已 reject 的 Promise）。
 *
 * ## 为什么不用动态 `import()`
 *
 * 因为模块加载器把 `client.js` 包在一个 `factory(require)` 里，`require` 只认
 * 平台种子表。`import()` 会被 rolldown 改写成它自己的 chunk 加载器，而那个
 * 加载器假设我们在一个正常的 ESM 环境里 —— 在 DSH 的加载器里会 404。
 * 自己 `<script src>` 是最可靠的一条路（而且分块的 URL 由我们自己的 HTTP
 * 路由服务，见 `src/routes.ts` 的 `bundle/<name>` 白名单）。
 */
import { bundleUrl } from './api.js'
import type { SheetMount } from './view/sheet/chunk-api.js'

/** 分块注册表：全局对象上的键就是契约。 */
export interface ChunkRegistry {
  /** Mermaid 渲染：源码 + 唯一 id → 净化后的 SVG 字符串。 */
  mermaid: (code: string, id: string) => Promise<string>
  /** 终端：把 xterm 挂到一个宿主元素上。 */
  terminal: (host: HTMLElement, options: TerminalOptions) => TerminalHandle
  /** 表格：ExcelJS + FortuneSheet（官方同款栈），挂到一个宿主元素上。 */
  sheet: SheetMount
}

/** 终端选项。 */
export interface TerminalOptions {
  /** 只读（"输出"面板用）。 */
  readonly readOnly: boolean
  /** 字体大小。 */
  readonly fontSize: number
  /** 收到用户输入。 */
  readonly onData?: ((data: string) => void) | undefined
  /** 尺寸变化。 */
  readonly onResize?: ((cols: number, rows: number) => void) | undefined
}

/** 终端句柄。 */
export interface TerminalHandle {
  /** 写一段（支持 ANSI）。 */
  write(data: string): void
  /** 清屏。 */
  clear(): void
  /** 重新贴合容器尺寸。 */
  fit(): void
  /** 销毁。 */
  dispose(): void
}

declare global {
  /** 分块自注册用的全局槽。 */
  // eslint-disable-next-line no-var
  var __devtoolsFilesChunk__: Partial<ChunkRegistry> | undefined
}

/** 分块名 → 脚本文件名。 */
const SCRIPTS: Record<keyof ChunkRegistry, string> = {
  mermaid: 'chunk-mermaid.js',
  terminal: 'chunk-terminal.js',
  sheet: 'chunk-sheet.js',
}

/** 进行中的加载（去重）。 */
const pending = new Map<keyof ChunkRegistry, Promise<void>>()

/**
 * 确保一个分块已经加载。
 *
 * @param name - 分块名。
 * @returns 加载完成。
 * @throws 脚本加载失败或分块没有注册自己。
 */
export async function loadChunk(name: keyof ChunkRegistry): Promise<void> {
  // ⚠️ 这里曾经写成 `typeof ... !== undefined` —— 那个表达式恒为 true，于是
  //    分块永远"已经加载"，`useChunk` 紧接着报"分块未注册"。判存在只认 `undefined`。
  if (globalThis.__devtoolsFilesChunk__?.[name] !== undefined) return
  const existing = pending.get(name)
  if (existing !== undefined) return existing
  const task = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = bundleUrl(SCRIPTS[name])
    script.async = true
    script.onload = () => {
      if (typeof globalThis.__devtoolsFilesChunk__?.[name] === 'function') resolve()
      else reject(new Error(`分块 ${name} 加载后没有注册自己`))
    }
    script.onerror = () => {
      reject(new Error(`分块 ${name} 加载失败`))
    }
    document.head.append(script)
  }).catch((error: unknown) => {
    // ⚠️ 失败必须把 Promise 从表里删掉：否则一次网络抖动会让这个功能
    //    永久不可用（重试拿到的还是那个已 reject 的 Promise）。
    pending.delete(name)
    throw error
  })
  pending.set(name, task)
  return task
}

/**
 * 加载并取回一个分块的实现。
 *
 * @param name - 分块名。
 * @returns 实现。
 */
export async function useChunk<K extends keyof ChunkRegistry>(name: K): Promise<ChunkRegistry[K]> {
  await loadChunk(name)
  const impl = globalThis.__devtoolsFilesChunk__?.[name]
  if (impl === undefined) throw new Error(`分块 ${name} 未注册`)
  return impl as ChunkRegistry[K]
}
