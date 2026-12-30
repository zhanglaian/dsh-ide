/**
 * 写操作的路径校验 —— **纯函数，零 import**。
 *
 * 单独成文件有两个理由：
 * 1. `GitService` 里那套"只接受仓库内相对路径"的规则值得被单独测；
 *    混在服务里就只能靠读代码确认，测不了。
 * 2. 客户端永远不该发绝对路径或 `..` 过来，但**永远不该**和**不能**是两回事 ——
 *    网关这一层是最后一道，规则必须是显式的、可读的、有测试的。
 */

/**
 * 挑出不合法的路径。
 *
 * 规则：
 * - 必须是**相对路径**（不以 `/` 开头）
 * - 路径段里不能有 `..`（能跳出 workspace）
 * - 不能是空串
 *
 * Windows 盘符（`C:\...`）不在这里挡：`ctx.fs` 的路径形态由 provider 决定，
 * 而 `C:` 这种在 POSIX 上只是个普通文件名，误挡反而挡住正常文件。
 * @param paths - 待检路径。
 * @returns 不合法的路径数组；全部合法时为空数组。
 */
export function invalidRepoPaths(paths: readonly string[]): string[] {
  return paths.filter((path) => {
    if (path === '') return true
    if (path.startsWith('/')) return true
    return path.split('/').includes('..')
  })
}
