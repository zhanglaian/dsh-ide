/**
 * 把"一个文件"写成平台认得的**资源地址**（`dsh-resource://file/…`）。
 *
 * ## 为什么要它：内容区看不见时"点文件"必须走官方那条路
 *
 * 内容区的文件页签是**我们**的机制（`conversation.view`）。但它有两个平台前提：
 *
 * 1. **会话标题栏得在**。平台的 `ConversationSessionHeader` 里写着
 *    `showTabs = !hideChrome && tabs.length > 1`，而 `hideChrome` 传的是"会话是不是
 *    空白" —— **空白会话整个标题栏都不渲染**，也就没有页签条可以点。
 * 2. **内容区得看得见**。手机窄屏（视口 <768px）时平台把右栏自动切成**全屏覆盖**，
 *    页签条虽然在 DOM 里，却被整个盖住 —— 打开内容区页签等于什么都看不到。
 *
 * 我们原来的兜底是"那就把同一个视图内联画在侧边栏面板里"。用户实拍否掉了它：
 *
 * > 在右侧文件菜单，点击 md 文件，点击打开会覆盖文件，这是有问题的，
 * > 如果对话也没有打开，点击文件打开，你要用原来官方那套。
 *
 * "官方那套" = 平台自带文件树的做法：它**不**自己画，而是
 *
 * ```js
 * tabActions.openResource(fileAddressFor(sessionId, root, path))
 * ```
 *
 * —— 交给资源注册表，由匹配到的资源类型（Markdown / 文本预览）在**右栏新开一个
 * 页签**。于是文件树还在自己的页签里，文件在另一个页签里，谁也不盖谁。
 *
 * ## 这个模块只做"拼地址"这一件事
 *
 * 平台的语法在 `dsh-util-workspace-path` 里（`sessionFileAddress` / `encodeSegment`
 * / `encodePath`）。**我们抄了一份而不是 import**：那个包不在客户端 bundle 的
 * 9 个 seed 模块里，`require` 不到（见 `test/client/bundle.test.mjs` 对
 * `required` 的断言）。所以这里的每一行都必须和它逐字对齐 —— 有单测钉着。
 *
 * 地址形状：
 *
 * ```
 * dsh-resource://file/session/<sessionId>/<path 逐段编码>
 * ```
 *
 * - **逐段编码**：`/` 是分隔符不能被编码，但段里的 `/`、空格、`#`、`?` 必须编码，
 *   否则 `parseFileAddress` 会把它们当成路径分隔符或查询串；
 * - `:` 保持字面（Windows 盘符 `C:` 要能读回来）；
 * - 反斜杠统一成 `/`，开头的 `./` 去掉。
 */

/** 每个文件地址的开头。 */
const FILE_ADDRESS_PREFIX = 'dsh-resource://file/'

/**
 * 编码地址里的**一段**。
 *
 * @param segment - 一段（不含 `/`）。
 * @returns 编码后的段；`:` 保持字面。
 */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}

/**
 * 逐段编码一个 `/` 分隔的路径。
 *
 * @param path - 已经归一化成 `/` 分隔的路径。
 * @returns 编码后的路径。
 */
function encodePath(path: string): string {
  return path.split('/').map(encodeSegment).join('/')
}

/**
 * 一个会话里某个文件的资源地址。
 *
 * @param sessionId - 文件在哪个会话里读（路径按那个会话的工作区根解析）。
 * @param path - 已经解析好的路径（通常是绝对路径）。DSH 0.4 的资源 provider
 *   把地址里的 path 原样交给 `workspaceFiles`，而宿主只收绝对路径 —— 传相对
 *   路径会得到 `path must be an absolute path`（README 预览真机回归）。
 * @returns `dsh-resource://file/session/<sessionId>/<path>`。
 */
export function sessionFileAddress(sessionId: string, path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  return `${FILE_ADDRESS_PREFIX}session/${encodeSegment(sessionId)}/${encodePath(normalized)}`
}

/**
 * 路径是否已经是宿主接受的绝对形式（POSIX `/a`、Windows 盘符或 UNC）。
 *
 * 与 DSH `dsh-util-workspace-path` 的 `isAbsoluteWorkspacePath` 对齐。
 *
 * @param path - 待判断路径。
 * @returns 绝对路径为 `true`。
 */
function isAbsoluteWorkspacePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\\\')
}

/**
 * 把工作区相对路径接到工作区根上（对齐 DSH `resolveWorkspacePath`）。
 *
 * 这必须在客户端本地实现：`dsh-util-workspace-path` 不在客户端 bundle 的
 * seed 模块里，不能直接 import。
 *
 * @param cwd - 会话工作区根；未知时传 `undefined` / 空串。
 * @param path - 绝对路径或相对路径。
 * @returns 有根时拼出的绝对路径；本来绝对或根未知时返回原路径。
 */
export function resolveWorkspacePath(cwd: string | undefined, path: string): string {
  if (isAbsoluteWorkspacePath(path)) return path
  if (cwd === undefined || cwd === '') return path
  const windowsStyle = /^[A-Za-z]:[/\\]/.test(cwd) || cwd.startsWith('\\\\')
  const separator = windowsStyle && cwd.includes('\\') ? '\\' : '/'
  const base = cwd.replace(/[/\\]+$/, '')
  const relative = path.replace(/^(?:\.?[/\\])+/, '')
  return `${base}${separator}${relative}`
}

/**
 * 一个会话里某个文件的资源地址，先把工作区相对路径解析成绝对路径。
 *
 * 对齐 DSH `fileAddressFor(sessionId, cwd, path)`。内容区被全屏右栏覆盖、或
 * 空白会话走平台资源页时，必须用这个函数而不是裸的相对地址。
 *
 * @param sessionId - 会话 id。
 * @param cwd - 会话工作区根。
 * @param path - 工作区相对（或已绝对）路径。
 * @returns `dsh-resource://file/session/<sessionId>/<绝对路径>`。
 */
export function fileAddressFor(
  sessionId: string,
  cwd: string | undefined,
  path: string,
): string {
  return sessionFileAddress(sessionId, resolveWorkspacePath(cwd, path))
}
