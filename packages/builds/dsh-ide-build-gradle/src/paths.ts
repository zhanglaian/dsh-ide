/** 工作区相对路径 → 绝对路径的通用小工具（Gradle 适配器内部用）。 */
import path from 'node:path'
/** 工作区相对目录 → 绝对目录（根模块空串 / `.` 都映射到工作区根）。 */
export function absDir(root: string, rel: string): string {
  return rel === '' || rel === '.' ? root : path.resolve(root, rel)
}
/** 判断路径是否在工作区内（防止 `../` 逃逸）。 */
export function insideWorkspace(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}
