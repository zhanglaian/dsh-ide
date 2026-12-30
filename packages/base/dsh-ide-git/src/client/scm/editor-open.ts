/**
 * 「在编辑器中打开」—— 调用文件插件（`dsh-ide-files`）的编辑器。
 *
 * 编辑器属于另一个 bundle，本包拿不到它的模块。文件插件在根上下文上
 * `provide('devtoolsFilesNav', { openAt })`，这里在**点击时**用 `get()` 现取：
 * 两个插件的加载顺序不确定，不能在 apply() 时就缓存 `undefined`。
 * 文件插件没装时返回 `false`，由调用方给用户一句可读的提示。
 */
import { workspacePathOf } from './platform-file.js'

/** 文件插件暴露的导航能力里本包用到的那一部分。 */
interface FilesNavService {
  openAt?: (sessionId: string, path: string, line: number) => void
}

/** 能按名字取服务的最小上下文形状（cordis `ctx.get`）。 */
interface ServiceLookup {
  get(name: string): unknown
}

let lookup: ServiceLookup | undefined

/**
 * 装上服务查询入口（`client/index.tsx` 在 apply() 里调一次）。
 * @param input.lookup - `ctx.get()` 的可选读取面。
 */
export function installEditorOpen(input: { lookup: ServiceLookup }): void {
  lookup = input.lookup
}

/** 清掉查询入口（单测收尾用；客户端目前没有卸载钩子）。 */
export function uninstallEditorOpen(): void {
  lookup = undefined
}

/**
 * 在一个工作区文件上打开编辑器。
 *
 * @param sessionId - 会话 id（编辑器按它解析工作区）。
 * @param repoId - 仓库相对工作区根的路径（空串 = 工作区根）。
 * @param path - 仓库内相对路径。
 * @returns 真的把打开请求交给了编辑器插件为 `true`；插件缺席时为 `false`。
 */
export function openInEditor(sessionId: string, repoId: string, path: string): boolean {
  const nav = lookup?.get('devtoolsFilesNav') as FilesNavService | undefined
  if (typeof nav?.openAt !== 'function') return false
  try {
    nav.openAt(sessionId, workspacePathOf(repoId, path), 1)
    return true
  } catch {
    // 编辑器插件注册异常 / 地址解析失败：按"没打开"返回，别把 Git 面板带崩。
    return false
  }
}
