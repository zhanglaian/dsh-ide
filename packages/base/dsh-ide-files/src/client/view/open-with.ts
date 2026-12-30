/**
 * 「在编辑器里打开」—— **纯函数**的 URL 模板表。
 *
 * ## 为什么是纯函数 + URL 模板
 *
 * 参考实现把这件事做成了**插件能力**：它去问宿主"谁能打开这个文件"。宿主确实有
 * 一个 `open-in-app` 插件，但它把动作注册在**平台自带的文件页签**的槽里
 * （`sidebar.right.tab.files.actions`）—— 我们接管了内置 `files` 类型之后那个正文
 * 不再渲染，那个槽也就没了宿主。所以这里自己实现**源 B**。
 *
 * 这里实现的是**源 B**：把「绝对路径 + 行号」映射成各家编辑器的 URI scheme。
 * 它不需要宿主的任何配合，纯字符串拼接，所以：
 *
 * - **可测**：不用起浏览器、不用起服务，输入输出都是字符串（见 `test/client/open-with.test.mjs`）；
 * - **不会失效**：编辑器没装、scheme 没注册，浏览器只会静默什么都不做，
 *   不会让我们的代码出错。
 *
 * ## 安全：绝对路径必须**百分号编码**
 *
 * 路径里出现 `&`、`?`、`#`、空格时，直接拼进 URI 会改变 query 的结构
 * （`?file=/a&b/c.ts` → `file=/a`，剩下的变成第二个参数）。所以一律
 * `encodeURIComponent`。Windows 的反斜杠也要换成 `/`。
 */

/** 一个编辑器的打开方式。 */
export interface EditorTarget {
  /** 稳定 id。 */
  readonly id: string
  /** 显示名（产品名，不翻译）。 */
  readonly label: string
  /** 完整 URI。 */
  readonly url: string
}

/** 编辑器模板。 */
interface Template {
  readonly id: string
  readonly label: string
  /**
   * 拼 URL。
   *
   * @param path - 绝对路径（已正斜杠化）。
   * @param line - 行号（1 起）；`undefined` 表示不定位。
   * @returns URI。
   */
  readonly build: (path: string, line: number | undefined) => string
}

/** 支持的编辑器（顺序 = 菜单顺序：最常见的在前）。 */
const TEMPLATES: readonly Template[] = [
  { id: 'vscode', label: 'VS Code', build: (path, line) => `vscode://file${path}${line === undefined ? '' : `:${String(line)}`}` },
  {
    id: 'cursor',
    label: 'Cursor',
    build: (path, line) => `cursor://file${path}${line === undefined ? '' : `:${String(line)}`}`,
  },
  {
    id: 'idea',
    label: 'IntelliJ IDEA',
    build: (path, line) => `idea://open?file=${encodeURIComponent(path)}${line === undefined ? '' : `&line=${String(line)}`}`,
  },
  {
    id: 'webstorm',
    label: 'WebStorm',
    build: (path, line) => `webstorm://open?file=${encodeURIComponent(path)}${line === undefined ? '' : `&line=${String(line)}`}`,
  },
  {
    id: 'sublime',
    label: 'Sublime Text',
    build: (path, line) => `subl://open?url=${encodeURIComponent(`file://${path}`)}${line === undefined ? '' : `&line=${String(line)}`}`,
  },
  {
    id: 'zed',
    label: 'Zed',
    build: (path, line) => `zed://file${path}${line === undefined ? '' : `:${String(line)}`}`,
  },
  {
    id: 'textmate',
    label: 'TextMate',
    build: (path) => `txmt://open?url=${encodeURIComponent(`file://${path}`)}`,
  },
]

/**
 * 把绝对路径规范化成 URI 里能用的形式。
 *
 * @param absolutePath - 绝对路径（可能是 Windows 形式）。
 * @returns 正斜杠化的路径。
 */
export function normalizePath(absolutePath: string): string {
  return absolutePath.replace(/\\/g, '/')
}

/**
 * 列出所有可用的打开方式。
 *
 * @param absolutePath - 绝对路径。
 * @param line - 行号（1 起，可选）。
 * @returns 目标列表。
 */
export function editorTargets(absolutePath: string, line?: number): readonly EditorTarget[] {
  if (absolutePath === '') return []
  const path = normalizePath(absolutePath)
  const at = line !== undefined && Number.isInteger(line) && line > 0 ? line : undefined
  return TEMPLATES.map((template) => ({ id: template.id, label: template.label, url: template.build(path, at) }))
}

/**
 * 用某个 URI 唤起编辑器。
 *
 * ⚠️ 失败是**静默**的（scheme 没注册时浏览器什么都不做，也不给回调）。所以
 * 调用方不该等结果，也不该把它当成"打开成功了"。
 *
 * @param url - URI。
 */
export function openExternal(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer')
}
