/**
 * 一个内存假文件系统，形状与 `ctx.fs` 一致（结构类型，不是继承）。
 *
 * 为什么要它：`detect()` 只依赖 `FsLike` 那四个方法，给它一个内存实现就能把
 * **全部扫描逻辑**（XML/YAML 解析、模块递归、入口点扫描、端口提示、compose）
 * 在毫秒级测完，不用起 cordis、不用碰真实磁盘。
 *
 * 路径语义刻意与 `dsh-fs-local` 对齐：
 * - 相对路径按 `opts.cwd` 解析
 * - 列不存在的目录**抛错**（真实实现抛 `FS_NOT_FOUND`，扫描层必须自己吞掉）
 * - `stat` 对不存在的路径返回 `undefined`（不是抛）
 */

/** 规范化一个路径：去掉 `.` 与 `..`，压掉重复斜杠。 */
function normalize(path) {
  const parts = []
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') parts.pop()
    else parts.push(segment)
  }
  return `/${parts.join('/')}`
}

/**
 * 用一棵 `{ '相对路径': '内容' }` 的树建一个假 fs。
 * @param {Record<string, string>} tree - 相对根的文件树。
 * @param {string} [root] - 根路径。
 */
export function fakeFs(tree, root = '/fake') {
  const files = new Map()
  const dirs = new Set([normalize(root)])
  for (const [path, content] of Object.entries(tree)) {
    const absolute = normalize(`${root}/${path}`)
    files.set(absolute, content)
    // 把沿途所有目录都登记上
    const parts = absolute.split('/')
    for (let i = 2; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'))
  }

  /** 从 target 反推绝对路径（这里 target 就是路径字符串）。 */
  const key = (target) => normalize(target)
  /** 从绝对路径取 basename。 */
  const base = (path) => path.slice(path.lastIndexOf('/') + 1)

  return {
    /** 记录每个文件被读了几次，用来验证"没有重复扫描"。 */
    reads: new Map(),
    async resolve(path, opts = {}) {
      const cwd = opts.cwd ?? root
      return normalize(path.startsWith('/') ? path : `${cwd}/${path}`)
    },
    async stat(target) {
      const path = key(target)
      if (files.has(path)) return { type: 'file', size: Buffer.byteLength(files.get(path), 'utf8') }
      if (dirs.has(path)) return { type: 'directory' }
      return undefined
    },
    async readText(target) {
      const path = key(target)
      if (!files.has(path)) throw new Error(`FS_NOT_FOUND: ${path}`)
      this.reads.set(path, (this.reads.get(path) ?? 0) + 1)
      return files.get(path)
    },
    async listDir(target) {
      const path = key(target)
      if (!dirs.has(path)) throw new Error(`FS_NOT_FOUND: ${path}`)
      const names = new Set()
      for (const file of files.keys()) {
        if (file.startsWith(`${path}/`)) names.add(file.slice(path.length + 1).split('/')[0])
      }
      for (const dir of dirs) {
        if (dir.startsWith(`${path}/`)) names.add(dir.slice(path.length + 1).split('/')[0])
      }
      return [...names]
        .filter((name) => name !== '')
        .map((name) => {
          const child = `${path}/${name}`
          return { name, type: files.has(child) ? 'file' : 'directory', target: child, size: files.has(child) ? Buffer.byteLength(files.get(child), 'utf8') : undefined }
        })
        .sort((a, b) => (a.name < b.name ? -1 : 1))
    },
    base,
  }
}
