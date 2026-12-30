/**
 * 项目模型用的**纯路径工具**（票 07；POSIX 归一，Windows 未验证，票 11 人工）。
 *
 * 为什么单独一层：tsconfig 的 `extends` / `references` / `baseUrl` 解析、
 * 运行器目录搜索、脚本行号都要同一套"归一 + 上溯"规则；复制三份迟早分叉。
 */

/**
 * 规范成 `/` 分隔、折叠 `.` / `..`、去尾斜杠（纯字符串，不做平台大小写折叠）。
 *
 * 为什么要折叠 `..`：tsconfig 的 `references` / `extends` 大量写相对路径，
 * `join(dir, '../x')` 不折叠会让 `exists()` 探测到一个**字面不同**的路径
 * （`/w/app/./packages/core` vs `/w/app/packages/core`）—— 项目发现会静默漏掉。
 *
 * @param path - 任意路径。
 * @returns 归一后的路径。
 */
export function normalizePath(path: string): string {
  if (path === '') return ''
  const raw = path.replaceAll('\\', '/')
  const drive = /^[A-Za-z]:/u.exec(raw)?.[0]
  const body = drive === undefined ? raw : raw.slice(2)
  const absolute = body.startsWith('/')
  const out: string[] = []
  for (const part of body.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop()
      else if (!absolute && drive === undefined) out.push('..')
      continue
    }
    out.push(part)
  }
  if (drive !== undefined) return `${drive}/${out.join('/')}`.replace(/\/+$/u, '/')
  if (absolute) return `/${out.join('/')}`
  if (out.length === 0) return '.'
  return out.join('/')
}

/**
 * 拼路径（POSIX 形态）。
 * @param parts - 各段。
 * @returns 拼好的绝对路径。
 */
export function joinPath(...parts: readonly string[]): string {
  const segments: string[] = []
  for (const part of parts) {
    const normalized = normalizePath(part)
    if (normalized === '') continue
    segments.push(normalized)
  }
  return normalizePath(segments.join('/'))
}

/**
 * 取目录（POSIX 形态）。
 * @param path - 文件路径。
 * @returns 目录；根目录返回 `/`。
 */
export function parentOf(path: string): string {
  const normalized = normalizePath(path)
  const slash = normalized.lastIndexOf('/')
  return slash <= 0 ? '/' : normalized.slice(0, slash)
}

/**
 * 把一个相对路径解析到目录下（已是绝对路径则原样归一）。
 * @param directory - 基准目录（绝对）。
 * @param path - 相对/绝对路径。
 * @returns 绝对路径。
 */
export function resolvePath(directory: string, path: string): string {
  const normalized = normalizePath(path)
  if (normalized.startsWith('/')) return normalized
  if (/^[A-Za-z]:\//u.test(normalized)) return normalized
  return joinPath(directory, normalized)
}

/**
 * 文件名（不含目录）。
 * @param path - 路径。
 * @returns 文件名。
 */
export function baseNameOf(path: string): string {
  const normalized = normalizePath(path)
  return normalized.slice(normalized.lastIndexOf('/') + 1)
}

/**
 * 文件相对于根目录的路径（根内相对；根外退回文件名）。
 * @param root - 工作区根（绝对）。
 * @param file - 文件绝对/相对路径。
 * @returns 相对路径（`/` 分隔）。
 */
export function relativePathOf(root: string, file: string): string {
  const normalizedRoot = normalizePath(root)
  const absolute = file.startsWith('/') || /^[A-Za-z]:\//u.test(file)
    ? normalizePath(file)
    : joinPath(normalizedRoot, file)
  const prefix = normalizedRoot.endsWith('/') ? normalizedRoot : `${normalizedRoot}/`
  return absolute.startsWith(prefix) ? absolute.slice(prefix.length) : baseNameOf(absolute)
}

/**
 * 从一个目录向上找候选配置（含起点目录，止于 stopAt）。
 * @param directory - 起点目录（绝对）。
 * @param stopAt - 停止目录（绝对，通常是工作区根）。
 * @returns 目录列表（从近到远）。
 */
export function directoriesUpTo(directory: string, stopAt: string): readonly string[] {
  const stop = normalizePath(stopAt)
  const out: string[] = []
  let current = normalizePath(directory)
  for (let depth = 0; depth < 64; depth += 1) {
    out.push(current)
    if (current === stop || current === '/') break
    current = parentOf(current)
  }
  return out
}

/**
 * 第 N 个字符所在的 1-based 行号。
 * @param text - 全文。
 * @param index - 字符下标。
 * @returns 行号。
 */
export function lineAt(text: string, index: number): number {
  let line = 1
  for (let cursor = 0; cursor < index && cursor < text.length; cursor += 1) {
    if (text[cursor] === '\n') line += 1
  }
  return line
}
