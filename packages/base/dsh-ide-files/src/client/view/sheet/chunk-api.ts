/**
 * `sheet` 分块的**契约**（类型 only，主包与分块共用）。
 *
 * 主包只通过这个形状和分块说话，所以 `client.js` 里不会出现 ExcelJS /
 * FortuneSheet 的任何代码 —— 它们都在 `chunk-sheet.js` 里，第一次打开表格时
 * 才下载（官方也是这么偷懒的）。
 */

/** 挂载参数。 */
export interface SheetMountOptions {
  /** 完整的 `.xlsx` / `.xlsm` 字节（复制一份，调用方可以释放自己的缓冲）。 */
  readonly data: Uint8Array
  /** FortuneSheet 的界面语言（它只认 `zh` / `en`）。 */
  readonly lang: 'zh' | 'en'
  /** 映射时有没有因为上限被截断。 */
  readonly onTruncated?: ((truncated: boolean) => void) | undefined
}

/** 挂载后的句柄。 */
export interface SheetMountHandle {
  /** 卸载 FortuneSheet（React root 一起销毁）。 */
  dispose(): void
}

/** 分块导出的挂载函数。 */
export type SheetMount = (host: HTMLElement, options: SheetMountOptions) => Promise<SheetMountHandle>
