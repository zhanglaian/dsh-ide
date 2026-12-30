/**
 * `path:line[:col]` 文本链接的**唯一解析实现**（票 18 / D-B4-4）。
 *
 * ## 为什么在 shared
 *
 * 终端输出（`dsh-ide-terminal` 的 xterm）与运行/构建控制台（`dsh-ide-runs`
 * 的日志尾巴）都要把 `Foo.java:42` 变成可点跳转。两份实现迟早漂移：一处支持
 * Windows 盘符、另一处不支持，用户看到的是"终端里能点、控制台里不能点"。
 * shared 是两边都已依赖、且**内联进每个 bundle** 的纯函数包，放这里零运行时风险。
 *
 * ## 解析口径（宁可不认，不要认错）
 *
 * 只认**带扩展名的路径**或**带目录分隔符的路径**后面跟 `:行号[:列号]`：
 * - `src/main/Foo.java:42`、`Foo.java:42`、`Foo.java:42:7`；
 * - 绝对路径 `/work/shop/Foo.java:42`、Windows `C:\work\shop\Foo.java:42`；
 * - 路径里有空格时用引号包住（`"/work/my project/Foo.java:42"`）——终端的行列
 *   是按字符算的，引号是唯一能无歧义表达空格的方式；
 * - 两侧的括号 / 方括号 / 尖括号会被剥掉（Java 栈帧 `at x.y.Z(Z.java:12)`）；
 * - **不认** URL（`https://x:443`）、时间（`12:34:56`）、`key: value` 这类
 *   没扩展名的冒号对 —— 认错会让普通日志行变成假链接，比不认更烦。
 *
 * ## `#L24`
 *
 * Markdown 链接的行号在 fragment 里（`../Foo.java#L24`）。平台渲染器把锚点当
 * 链接的一部分交给我们，所以这里提供 {@link lineFromFragment} 单独解析（支持
 * `#L24`、`#L24-L30` 取起始行、纯 `#24` 容错），由调用方决定"链接目标优先，
 * 否则当前光标行"。
 */

/** 一条解析出来的文件链接。 */
export interface FileLink {
  /** 原文里的路径（未归一化；消费方用 `workspaceRelativeOf` 归一）。 */
  readonly path: string
  /** 行号（1 起）。 */
  readonly line?: number
  /** 列号（1 起；只有 `path:line:col` 写法才有）。 */
  readonly column?: number
  /** 命中的原文（含行号，调试/测试用）。 */
  readonly raw: string
  /** 在输入文本里的起止下标（终端/控制台把字符范围映射到点击区域用；ANSI 已剥）。 */
  readonly start?: number
  readonly end?: number
}

/**
 * 去掉 ANSI 颜色/控制码（终端输出原样带 `\u001b[31m`；控制台也已经清过一遍，
 * 这里再清一次让 parser 对两种输入都稳定）。
 * @param text - 原始文本。
 * @returns 纯文本。
 */
export function stripAnsiCodes(text: string): string {
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/gu, '')
}

/**
 * 带协议的 URL / 伪协议（不是本地文件）。
 *
 * ⚠️ 不能写成 `^[A-Za-z][\w+.-]*:` —— `Foo.java:42` 里的 `Foo.java:` 会被当成
 * scheme（scheme 允许点号），所有「文件名 + 行号」都会被误判成 URL。只认
 * `xxx://` 和几个无层级协议。
 */
const SCHEME = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|(?:mailto|data|tel|javascript|about):)/iu

/** 时间（`12:34` / `12:34:56`）—— 不是文件链接。 */
const CLOCK = /^\d{1,2}:\d{2}(?::\d{2})?$/u

/** 带扩展名的路径或带目录分隔符的路径。 */
const LOOKS_LIKE_PATH = /(?:[/\\]|^\.{1,2}[/\\])|\.(?:[A-Za-z0-9]{1,8})$/u

/**
 * 一个候选 token 是否是"路径:行[:列]"。
 *
 * @param token - 已剥掉两侧括号/引号的字符串。
 * @returns 解析结果；不像文件链接时 `undefined`。
 */
export function parseFileLinkToken(token: string): FileLink | undefined {
  const text = stripAnsiCodes(token).trim()
  if (text === '') return undefined
  if (SCHEME.test(text)) return undefined
  if (CLOCK.test(text)) return undefined

  // `path:line[:col]` —— 从**右边**切，允许路径里有冒号（Windows 盘符 `C:`）。
  const match = /^(.+?):(\d+)(?::(\d+))?$/u.exec(text)
  if (match === null) return undefined
  const pathText = (match[1] ?? '').replace(/[/\\]+$/u, '')
  const line = Number(match[2])
  if (!Number.isInteger(line) || line < 1) return undefined
  if (!LOOKS_LIKE_PATH.test(pathText)) return undefined
  const column = match[3] === undefined ? undefined : Number(match[3])
  if (column !== undefined && (!Number.isInteger(column) || column < 1)) return undefined
  return {
    path: pathText,
    line,
    ...(column === undefined ? {} : { column }),
    raw: text,
  }
}

/**
 * 一行文本里的**全部** `path:line[:col]` 候选（按出现顺序、互不重叠）。
 *
 * 同时处理：
 * - 引号包住的带空格路径（`"…/my project/A.java:42"`）；
 * - 两侧包着的 `()` / `[]` / `<>` / `{}`（栈帧、日志前缀）。
 *
 * @param text - 一行文本。
 * @returns 解析出的链接（可能为空）。
 */
export function fileLinksIn(rawText: string): FileLink[] {
  const text = stripAnsiCodes(rawText)
  const out: FileLink[] = []
  const occupied: { start: number; end: number }[] = []
  const overlaps = (start: number, end: number): boolean =>
    occupied.some((range) => start < range.end && end > range.start)

  // ① 引号包住的路径：允许空格，优先处理（之后普通 token 扫描跳过这些区间）。
  for (const match of text.matchAll(/"([^"\n]+)"|'([^'\n]+)'/gu)) {
    const inner = match[1] ?? match[2] ?? ''
    const link = parseFileLinkToken(inner)
    if (link === undefined) continue
    const start = match.index
    const end = start + match[0].length
    out.push({ ...link, start, end })
    occupied.push({ start, end })
  }

  // ② 普通 token：以空白/引号/括号之外的字符拼成候选。
  const tokenPattern = /(?:[^\s"'`()[\]{}<>]+)/gu
  let token: RegExpExecArray | null
  while ((token = tokenPattern.exec(text)) !== null) {
    if (overlaps(token.index, token.index + token[0].length)) continue
    // 去掉紧贴的尾部标点（`Foo.java:42,` / `Foo.java:42.`）
    const cleaned = token[0].replace(/[.,;，。；:]+$/u, '')
    if (cleaned === token[0] && cleaned.endsWith(':')) continue
    const link = parseFileLinkToken(cleaned)
    if (link === undefined) continue
    const start = token.index
    const end = start + cleaned.length
    out.push({ ...link, start, end })
    occupied.push({ start, end: token.index + token[0].length })
  }

  return out.sort((left, right) => text.indexOf(left.raw) - text.indexOf(right.raw))
}

/**
 * 单个字符串（整行/整个 token）→ 文件链接。
 *
 * @param text - 候选文本。
 * @returns 链接；不是 `path:line` 形状时 `undefined`。
 */
export function parseFileLink(text: string): FileLink | undefined {
  const trimmed = text.trim()
  const inner = trimmed.replace(/^["'([{<]+/u, '').replace(/["')\]}>]+$/u, '')
  return parseFileLinkToken(inner)
}

/**
 * 从链接 fragment 里取行号（Markdown `#L24`）。
 *
 * 支持 `#L24`、`#L24-L30`（取起始行）、`#24`（容错）。
 * @param fragment - 带或不带 `#` 的 fragment；也可以是完整 URL 的尾部。
 * @returns 行号；解析不出来时 `undefined`。
 */
export function lineFromFragment(fragment: string): number | undefined {
  const trimmed = fragment.trim()
  if (trimmed === '') return undefined
  // 允许直接传完整 URL：只取 `#` 之后。
  const hash = trimmed.lastIndexOf('#')
  const body = hash === -1 ? trimmed : trimmed.slice(hash + 1)
  const match = /^L?(\d+)(?:-L?\d+)?$/iu.exec(body)
  if (match === null) return undefined
  const line = Number(match[1])
  return Number.isInteger(line) && line >= 1 ? line : undefined
}

/**
 * 路径归一（统一分隔符、折叠 `.`/`..`、去尾斜杠、Windows 盘符小写化以便比较）。
 *
 * @param value - 原始路径。
 * @returns 归一后的路径（绝对路径仍以 `/` 或盘符开头）。
 */
export function normalizePath(value: string): string {
  const text = value.trim().replaceAll('\\', '/')
  if (text === '') return ''
  const drive = /^([A-Za-z]):/u.exec(text)
  const prefix = drive === null ? (text.startsWith('/') ? '/' : '') : drive[1]!.toLowerCase() + ':'
  const rest = drive === null ? text : text.slice(2)
  const stack: string[] = []
  for (const segment of rest.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      // 相对路径允许把 `..` 留在开头（由消费方基于 cwd/root 再解析）；
      // 绝对路径弹到根之上了同样保留，交给调用方按"越界"拒绝。
      if (stack.length === 0 || stack[stack.length - 1] === '..') {
        stack.push('..')
        continue
      }
      stack.pop()
      continue
    }
    stack.push(segment)
  }
  const joined = stack.join('/')
  if (prefix === '/') return `/${joined}`
  if (prefix === '') return joined
  return joined === '' ? prefix : `${prefix}/${joined}`
}

/**
 * 把文本里解析出的路径落到**工作区相对路径**（D-B4-4 的「非工作区」判定）。
 *
 * 规则：
 * - 绝对路径（`/…` 或 `C:\…`）必须落在 `root` 之内，否则 `undefined`；
 * - 相对路径按 `base`（终端 cwd / 文档目录，缺省 = 工作区根）解析；
 * - 任何 `..` 逃出工作区、盘符不同、NUL → `undefined`。
 *
 * @param root - 工作区根（绝对路径）。
 * @param candidate - 解析出的路径（可能是绝对/相对）。
 * @param base - 相对路径的基准（绝对路径，通常在 root 内）；省略 = root。
 * @returns 工作区相对路径（`/` 分隔，无前导 `./`）；不在工作区时 `undefined`。
 */
export function workspaceRelativeOf(root: string, candidate: string, base?: string): string | undefined {
  const text = candidate.trim()
  if (text === '' || text.includes('\u0000')) return undefined
  const rootNorm = normalizePath(root).replace(/\/+$/u, '')
  if (rootNorm === '' || rootNorm === '/..') return undefined

  const normalizedText = normalizePath(text)
  const absolute = /^(?:\/|[A-Za-z]:\/)/u.test(normalizedText)
  let absolutePath: string
  if (absolute) {
    absolutePath = normalizedText
  } else if (base !== undefined) {
    const baseNorm = normalizePath(base)
    absolutePath = `${baseNorm.replace(/\/+$/u, '')}/${normalizePath(text)}`
  } else {
    absolutePath = `${rootNorm}/${normalizePath(text)}`
  }
  absolutePath = normalizePath(absolutePath)

  // Windows 盘符大小写不敏感；POSIX 区分大小写。
  const caseInsensitive = /^[A-Za-z]:/u.test(rootNorm)
  const compareRoot = caseInsensitive ? rootNorm.toLowerCase() : rootNorm
  const comparePath = caseInsensitive ? absolutePath.toLowerCase() : absolutePath
  if (comparePath === compareRoot) return ''
  const prefix = compareRoot.endsWith('/') ? compareRoot : `${compareRoot}/`
  if (!comparePath.startsWith(prefix)) return undefined
  const relative = absolutePath.slice(rootNorm.length + 1)
  if (relative === '' || relative.includes('\u0000')) return undefined
  if (relative.split('/').includes('..')) return undefined
  return relative
}

/**
 * 一张"人看得懂的"不在工作区提示（各消费方用同一句话，避免三种措辞）。
 *
 * @param path - 原文路径。
 * @returns 提示文本（英文；UI 层可再本地化/包一层）。
 */
export function outsideWorkspaceMessage(path: string): string {
  return `"${path}" is outside the workspace, so it cannot be opened in the editor.`
}

/**
 * `file://` URI → 绝对路径（工作区内外都接受；**不做**工作区判定）。
 *
 * 只做两件事：解码百分号转义、把 Windows 的 `/C:/…` 还原成 `C:/…`。调用方必须
 * 自己用许可清单 / 工作区围栏判断能不能读 —— 这个函数只回答"URI 指向哪个绝对路径"。
 *
 * 为什么在 shared：`runs`（宿主侧读盘 / 许可清单）与 `files`（客户端认领与标题）
 * 都需要它，两份实现迟早在 Windows 盘符或坏转义上漂移 —— 那时同一个 URI 在
 * 宿主里可读、在客户端认不出。
 *
 * @param uri - 任意字符串。
 * @returns 绝对路径；不是 `file://` 或转义坏掉时 `undefined`。
 */
export function absolutePathOfFileUri(uri: string): string | undefined {
  if (typeof uri !== 'string' || !uri.startsWith('file://')) return undefined
  let decoded: string
  try {
    decoded = decodeURIComponent(uri.slice('file://'.length))
  } catch {
    return undefined
  }
  if (decoded.startsWith('/')) {
    const drive = /^\/([A-Za-z]:)(?:\/|$)/u.exec(decoded)
    if (drive !== null) return decoded.slice(1)
    return decoded
  }
  return /^[A-Za-z]:\//u.test(decoded) ? decoded : undefined
}

/**
 * 路径的最后一段（文件名；正/反斜杠都接受，尾部分隔符忽略）。
 *
 * 与 `files` 的 `contract.baseName` 分工：那个只接受**工作区相对路径**（绝对路径
 * 直接拒绝），这里面向"任意路径"（绝对路径、URI 末段），供只读文档标题等场景。
 *
 * @param path - 任意路径。
 * @returns 文件名；空串输入返回空串。
 */
export function baseNameOfPath(path: string): string {
  const normalized = path.replaceAll('\\', '/').replace(/\/+$/u, '')
  const index = normalized.lastIndexOf('/')
  return index === -1 ? normalized : normalized.slice(index + 1)
}
