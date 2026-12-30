/**
 * 从系统拖进来的文件 —— 捕获与遍历。
 *
 * ## 为什么必须**同步**捕获
 *
 * `DataTransferItemList` 只在 `drop` 事件的**同步阶段**有效：事件回调一返回
 * （哪怕只是 `await` 了一个已经 resolve 的 promise），条目就被清空了，
 * 之后 `webkitGetAsEntry()` 全部返回 `null`。所以捕获和遍历必须**分成两步**：
 * 先在回调里同步把 entry 列表抓下来，再异步递归遍历。
 *
 * ## 为什么用 `webkitGetAsEntry` 而不是 `files`
 *
 * `dataTransfer.files` 是**拍平**的：拖一个目录进来，只能拿到里面的文件，
 * 拿不到目录结构。`webkitGetAsEntry()` 给的是树（`FileSystemDirectoryEntry`），
 * 才能还原"拖进来的目录叫 `src`，里面有 `a.ts`"。这是把目录拖进文件树的
 * 全部意义所在。
 *
 * ## 为什么检查 `types` 里有没有 `'Files'`
 *
 * 面板内部也有拖拽（比如将来做拖动文件到目录）。如果无条件接管，面板自己的
 * 拖拽会被当成"从系统拖文件"，然后因为 `files` 是空的而静默什么都不做 ——
 * 一个"功能坏了"的假象。所以只接管真的带文件的拖拽。
 */

/** 递归遍历的产出：一个待上传的文件。 */
export interface DroppedFile {
  /** 文件本体。 */
  readonly file: File
  /** 相对拖拽根的目录（`''` = 直接拖进来的文件，没有子目录）。 */
  readonly directory: string
}

/** 一次拖拽的捕获结果。 */
export interface DropCapture {
  /** 带目录结构的根条目（浏览器支持 `webkitGetAsEntry` 时）。 */
  readonly roots: readonly FileSystemEntry[]
  /** 拍平的兜底列表（不支持 `webkitGetAsEntry` 时用）。 */
  readonly files: readonly File[]
}

/**
 * 判断这次拖拽该不该由我们接管。
 *
 * @param types - `dataTransfer.types`。
 * @returns 接管时为 `true`。
 */
export function takesDrop(types: readonly string[]): boolean {
  return types.includes('Files')
}

/**
 * **同步**捕获一次拖拽。
 *
 * ⚠️ 必须在 `drop` 事件的同步阶段调用 —— 里面不能有任何 `await`。
 *
 * @param items - `dataTransfer.items`。
 * @param files - `dataTransfer.files`。
 * @returns 捕获结果。
 */
export function captureDrop(items: readonly DataTransferItem[], files: readonly File[]): DropCapture {
  const roots: FileSystemEntry[] = []
  for (const item of items) {
    if (item.kind !== 'file') continue
    // 老浏览器 / 非 Chromium 没有这个方法 —— 那时退到拍平列表。
    const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null
    if (entry !== null && entry !== undefined) roots.push(entry)
  }
  return { roots, files: roots.length > 0 ? [] : [...files] }
}

/**
 * 遍历捕获到的条目，逐个交出文件。
 *
 * @param capture - 捕获结果。
 * @param onFile - 每拿到一个文件调一次（**顺序**执行，调用方决定要不要 await）。
 */
export async function walkDrop(capture: DropCapture, onFile: (dropped: DroppedFile) => Promise<void> | void): Promise<void> {
  if (capture.roots.length === 0) {
    for (const file of capture.files) await onFile({ file, directory: '' })
    return
  }
  for (const root of capture.roots) await walkEntry(root, '', onFile)
}

/**
 * 递归一个条目。
 *
 * @param entry - 条目。
 * @param directory - 到目前为止的相对目录。
 * @param onFile - 回调。
 */
async function walkEntry(entry: FileSystemEntry, directory: string, onFile: (dropped: DroppedFile) => Promise<void> | void): Promise<void> {
  if (entry.isFile) {
    const file = await fileOf(entry as FileSystemFileEntry)
    if (file !== null) await onFile({ file, directory })
    return
  }
  if (!entry.isDirectory) return
  const reader = (entry as FileSystemDirectoryEntry).createReader()
  const prefix = directory === '' ? entry.name : `${directory}/${entry.name}`
  // ⚠️ `readEntries` **一次最多回 100 条**（规范允许分批），所以必须循环读到空为止。
  //    只读一次是最经典的分包 bug：拖一个 300 个文件的目录进来只会进 100 个。
  for (;;) {
    const batch = await readBatch(reader)
    if (batch.length === 0) break
    for (const child of batch) await walkEntry(child, prefix, onFile)
  }
}

/**
 * 读一批目录条目。
 *
 * @param reader - 目录读取器。
 * @returns 条目数组（空数组 = 读完了）。
 */
function readBatch(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve) => {
    reader.readEntries(
      (entries) => {
        resolve(entries)
      },
      () => {
        // 读失败（权限等）当成"读完了"：拖拽是尽力而为，弹一个错误框打断整个
        // 操作更糟 —— 已经上传成功的文件也不该被回滚。
        resolve([])
      },
    )
  })
}

/**
 * 取条目的文件。
 *
 * @param entry - 文件条目。
 * @returns 文件；失败时为 `null`。
 */
function fileOf(entry: FileSystemFileEntry): Promise<File | null> {
  return new Promise((resolve) => {
    entry.file(
      (file) => {
        resolve(file)
      },
      () => {
        resolve(null)
      },
    )
  })
}
