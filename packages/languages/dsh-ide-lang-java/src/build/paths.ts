/**
 * 工作区相对路径 → 绝对路径的**通用**小工具。
 *
 * 单独成文件的原因：`dev/**` 与构建适配器目录都要用它，而 `dev/**` 不允许再
 * 反向依赖适配器目录（ADR-0018：`lang-java` 对构建适配器的 import 只允许出现在
 * 适配器目录内）。放在中立的 `build/` 根下，两边都能用、又不带构建工具词汇。
 */

import path from 'node:path'

/** 工作区相对目录 → 绝对目录（根模块空串 / `.` 都映射到工作区根）。 */
export function absDir(root: string, rel: string): string {
  return rel === '' || rel === '.' ? root : path.resolve(root, rel)
}

/**
 * 判断路径是否在工作区内（防止 `../` 逃逸）。
 * @param root - 工作区根（绝对）。
 * @param candidate - 候选绝对路径。
 * @returns 在内时为 true。
 */
export function insideWorkspace(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}
