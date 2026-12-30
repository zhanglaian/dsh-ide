/**
 * 发布工具共用的工作区读取：只读 `packages/<group>/<dir>/package.json`。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 读出 `packages/` 下全部包的目录与 manifest。
 * @param {string} repoRoot - 仓库根绝对路径。
 * @returns {readonly { dir: string, manifest: Record<string, any> }[]} 按包名排序的包列表。
 */
export function readWorkspacePackages(repoRoot) {
  const root = join(repoRoot, 'packages')
  /** @type {{ dir: string, manifest: Record<string, any> }[]} */
  const out = []
  for (const group of readdirSync(root, { withFileTypes: true })) {
    if (!group.isDirectory()) continue
    for (const entry of readdirSync(join(root, group.name), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const manifestPath = join(root, group.name, entry.name, 'package.json')
      if (!existsSync(manifestPath)) continue
      out.push({
        dir: `${group.name}/${entry.name}`,
        manifest: JSON.parse(readFileSync(manifestPath, 'utf8')),
      })
    }
  }
  return out.sort((left, right) => left.manifest.name.localeCompare(right.manifest.name))
}
