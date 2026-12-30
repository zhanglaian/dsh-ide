/**
 * 复用**平台自己的文件预览**（右栏的 document preview）。
 *
 * ## 为什么不自己写预览
 *
 * 用户："为什么 git 里面文件有图片，我点击好像不能打开……dsh 自带的文件预览和 git
 * 管理是支持的，那你不能复用。因为后面 dsh 官方可能会出现预览更多东西，
 * 如果你可以引用我就不需要开发了。"
 *
 * 平台里那套是 `@deepseek-ai/dsh-client-ui-sidebar-documentpreview`：它把 `text`
 * 注册成右栏的一种页签类型，**兜底**认领所有 `dsh-resource://file/session/<id>/<path>`
 * 地址；更专门的类型（图片 / Markdown / PDF / Office / Excel / HTML…）按**后缀**
 * 抢在它前面。所以"打开一个文件"这件事本身平台已经做好了，而且官方以后加新预览器
 * （视频？图纸？）我们**不用改一行** —— 这正是复用的意义。
 *
 * ## 我们做的那一点点判断
 *
 * 只有一件事平台替不了我们：**git 的文件行点下去到底该看 diff 还是看文件**。
 * 文本文件要看"暂存区 vs 工作区"的差异（那是 git 面板存在的意义），
 * 图片 / PDF / Office 看 diff 只会得到一句"二进制文件，没有可显示的差异" ——
 * 那种就该把文件本身打开。
 *
 * 判断依据来自**平台注册表自己的数据**（`documentPreviews.getSnapshot()`：
 * 每个预览器声明自己认哪些后缀、哪些后缀是二进制），不是我们自己维护一张后缀表 ——
 * 官方加了新预览器，这里自动跟上。
 *
 * ## 两个"拿不到也不算错"的依赖
 *
 * `documentPreviews` 和 `sidebarRight` 都用 `ctx.get()` **可选**读取：
 *
 * - 平台的预览插件没装 → 注册表为空 → 一律走我们自己的 diff（老行为，不会崩）
 * - 右栏没挂上 → `openPlatformPreview()` 返回 `false`，调用方回退到 diff
 *
 * ⚠️ 为什么不写进 `ctx.inject([...])`：inject 的服务缺一个，**整个回调不执行**，
 * 后面的页签注册全部不跑，界面上只会表现为"这类内容还没有可用的查看方式"，
 * 一点错误信息都没有（这条踩坑记录在 `index.tsx` 里）。可选能力必须用 `get()`。
 */

/** 平台文档预览注册表的最小形状（只列我们真正读的字段）。 */
interface PreviewDefinition {
  /** 实现名（只用来看日志/调试）。 */
  readonly id: string
  /** 认领的后缀（不带点；`tar.gz` 这种复合后缀也算一个）。 */
  readonly extensions: readonly string[]
  /** 其中**不是文本**的后缀（图片、压缩包…）。 */
  readonly binaryExtensions?: readonly string[]
}

/** 右栏控制器的最小形状（`ISidebarRight` 里我们用到的那几个能力）。 */
interface SidebarOpener {
  openResource(address: string, options?: { preferNewPane?: boolean }): void
  /** 退出全屏（DSH 0.4）；老版本可能不提供。 */
  exitFullscreen?(): void
}

/** 能按名字取服务的最小上下文形状（cordis `ctx.get`）。 */
interface ServiceLookup {
  get(name: string): unknown
}

let lookup: ServiceLookup | undefined
let sidebar: SidebarOpener | undefined
/**
 * 会话 → 工作区根绝对路径（Git 自己的 `GitWorkspaceFrame.root`）。
 *
 * 资源地址必须写绝对路径（DSH 0.4），Git 的预览入口散在面板 / 图表 / diff 页，
 * 统一在拿到 `frame.root` 时记下来。只在这里按会话 id 缓存，不改 DiffTarget 形状。
 */
const workspaceRoots = new Map<string, string>()

/**
 * 装上平台侧的两个入口（`client/index.tsx` 在 apply() 里调一次）。
 *
 * @param input.lookup - 客户端根上下文（用 `get()` 可选地取预览注册表）。
 * @param input.sidebar - `ctx.sidebarRight`（打开资源用）。
 */
export function installPlatformFiles(input: { lookup: ServiceLookup; sidebar: SidebarOpener }): void {
  lookup = input.lookup
  sidebar = input.sidebar
}

/**
 * 清掉两个入口（留住已经失效的上下文是不行的）。
 *
 * 客户端现在**没有**卸载钩子（平台 HMR 是整包换掉），所以实际只有单测在调它；
 * 真要加 teardown 时，这里是唯一的收尾点。
 */
export function uninstallPlatformFiles(): void {
  lookup = undefined
  sidebar = undefined
  workspaceRoots.clear()
}

/**
 * 记下某个会话的工作区根（`ScmPanel` 拿到 `GitWorkspaceFrame` 后调用）。
 *
 * @param sessionId - 会话 id。
 * @param root - 工作区根绝对路径。
 */
export function rememberWorkspaceRoot(sessionId: string, root: string): void {
  if (root !== '') workspaceRoots.set(sessionId, root)
}

/**
 * 仓库内路径 → **工作区相对**路径。
 *
 * 仓库 id 就是"仓库根相对工作区根的路径"（根仓库是空串），所以拼一下就是
 * 平台 `file` 资源要的那个路径。
 *
 * @param repoId - 仓库 id。
 * @param path - 仓库内相对路径。
 * @returns 工作区相对路径。
 */
export function workspacePathOf(repoId: string, path: string): string {
  return repoId === '' ? path : `${repoId}/${path}`
}

/**
 * 这个文件的**字节**能不能当文本读（依据是平台注册表自己的声明）。
 *
 * ★ 判断标准就是平台自己的 `binaryDocumentPath()`：某个预览器把它的后缀列进了
 * `binaryExtensions`，那这个文件就是"git diff 看不出东西、但平台能渲染"的那一类
 * —— 图片（png/jpg/gif/webp/bmp/ico）、PDF、Office（docx/xlsx…）、压缩包……
 *
 * ⚠️ 注意平台的取舍很讲究，我们跟着它走，不要自己加戏：
 * **Markdown / HTML / SVG 不算二进制** —— 它们的源码是可读的，git diff 有内容，
 * 所以照旧走我们的 diff（SVG 被平台特意排除在 `BINARY_IMAGE_EXTENSIONS` 之外，
 * 注释写着"its XML source is worth reading"）。第一版我写成"平台有专门预览器
 * 就走预览"，结果点一个 .md 直接弹出渲染后的 Markdown、看不到 diff —— 那是错的。
 *
 * @param path - 工作区相对路径（只看后缀）。
 * @returns `true` = 应该把文件本身交给平台预览，而不是看 diff。
 */
export function platformSaysBinary(path: string): boolean {
  const definitions = previewDefinitions()
  if (definitions.length === 0) return false
  const lower = path.toLowerCase()
  for (const definition of definitions) {
    for (const extension of definition.binaryExtensions ?? []) {
      if (lower.endsWith(`.${extension.toLowerCase()}`)) return true
    }
  }
  return false
}

/**
 * 用平台的预览打开一个文件（右栏）。
 *
 * @param sessionId - 会话 id（地址里带着它，host 才知道按哪个工作区解析路径）。
 * @param workspacePath - 工作区相对路径。
 * @returns 真的发出去了为 `true`；平台能力不在（返回 `false`）时调用方应回退。
 */
export function openPlatformPreview(sessionId: string, workspacePath: string): boolean {
  if (sidebar === undefined) return false
  try {
    /*
      `preferNewPane`：预览**尽量另开一格**，不要把我们的 Git 面板顶掉 ——
      用户是在 Git 面板里点开这张图的，面板要是被替换掉，他就"回不去"了
      （VSCode 里图片开在编辑器区，源代码管理侧栏原地不动，就是这个意思）。
      右栏太窄、平台的分栏规则不允许时，它会退回当前格（平台自己的语义）。
    */
    sidebar.openResource(fileAddress(sessionId, workspacePath, workspaceRoots.get(sessionId)), {
      preferNewPane: true,
    })
    return true
  } catch {
    // 地址没人认领时平台会抛（"wiring mistake"）—— 对我们来说就是"这条路走不通"，
    // 交给调用方回退到 diff，不要把面板搞崩。
    return false
  }
}

/**
 * 打开内容区 diff 前，退出会盖住它的右栏全屏。
 *
 * Git 的 diff 是 `conversation.view` 内容区页签，不是右栏资源；右栏全屏时它
 * 已经渲染在 DOM 里但被整个盖住。二进制预览走右栏资源页签，不需要退出。
 *
 * @returns 真的调用了退出全屏为 `true`；当前不是全屏 / 平台不支持时为 `false`。
 */
export function leaveFullscreenForContent(): boolean {
  if (sidebar === undefined) return false
  try {
    if (typeof sidebar.exitFullscreen !== 'function') return false
    sidebar.exitFullscreen()
    return true
  } catch {
    return false
  }
}

/**
 * 一个文件在平台资源系统里的地址。
 *
 * 逐段 `encodeURIComponent`（保留盘符里的冒号）—— 和平台
 * `sessionFileAddress()` 的规则逐字一致，否则 host 侧解析不出路径。
 *
 * @param sessionId - 会话 id。
 * DSH 0.4 起资源 provider 把地址里的 path 原样交给 `workspaceFiles`，宿主只收
 * 绝对路径；这里和 `dsh-util-workspace-path` 的 `fileAddressFor` 对齐，先用
 * 工作区根把相对路径接成绝对路径。
 *
 * @param workspaceRoot - 会话工作区根（绝对路径）；未知时退回相对路径。
 * @returns `dsh-resource://file/session/<id>/<路径>`。
 */
export function fileAddress(
  sessionId: string,
  workspacePath: string,
  workspaceRoot?: string,
): string {
  const absolute = isAbsoluteWorkspacePath(workspacePath)
    ? workspacePath
    : workspaceRoot === undefined || workspaceRoot === ''
      ? workspacePath
      : `${workspaceRoot.replace(/[/\\]+$/, '')}${
          /^[A-Za-z]:[/\\]/.test(workspaceRoot) || workspaceRoot.startsWith('\\\\')
            ? workspaceRoot.includes('\\')
              ? '\\'
              : '/'
            : '/'
        }${workspacePath.replace(/^(?:\.?[/\\])+/, '')}`
  const normalized = absolute.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  const encode = (segment: string): string => encodeURIComponent(segment).replace(/%3A/gi, ':')
  return `dsh-resource://file/session/${encode(sessionId)}/${normalized.split('/').map(encode).join('/')}`
}

/** 与 DSH `isAbsoluteWorkspacePath` 对齐：POSIX、Windows 盘符或 UNC。 */
function isAbsoluteWorkspacePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\\\')
}

/**
 * 读平台的预览注册表。
 *
 * ⚠️ 每次现取（不缓存）：平台的预览插件可能在**我们之后**才加载，
 * 缓存住 `undefined` 会让"图片预览"永远不生效。
 * @returns 当前注册的实现列表；平台能力不在时是空数组。
 */
function previewDefinitions(): readonly PreviewDefinition[] {
  const registry = lookup?.get('documentPreviews') as
    | { getSnapshot?: () => readonly PreviewDefinition[] }
    | undefined
  if (registry === undefined || typeof registry.getSnapshot !== 'function') return []
  try {
    return registry.getSnapshot()
  } catch {
    return []
  }
}
