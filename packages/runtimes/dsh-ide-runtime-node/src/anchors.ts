/**
 * Node 源文件的运行锚点（gutter ▶ 与宿主 materialize 共用）。
 *
 * `.js/.mjs/.cjs` 的“运行这个文件”入口就是文件本身，落在第 1 行。属于 Node
 * **运行时**插件的运行能力（不是 `.js` 语言身份的一部分，见 ADR-0024 第 8 条）。
 */
import type { RunAnchorMark } from '@zhangzhian/dsh-ide-shared/run-anchor'

/**
 * 这个文件能不能用 `node <file>` 直接运行。
 * @param file - 工作区相对路径。
 * @returns `.js/.mjs/.cjs` 时为 true。
 */
export function isNodeRunFile(file: string): boolean {
  // 扩展名大小写与原 provider 的 `matches` 逐字一致（`.JS` 不算，不去改变锚点身份）。
  return file.endsWith('.js') || file.endsWith('.mjs') || file.endsWith('.cjs')
}

/**
 * Node 文件的运行锚点（一个“运行这个文件”的主锚点，line=1）。
 * @param file - 工作区相对文件路径。
 * @param _text - 文件内容（入口位置不依赖内容）。
 * @returns 锚点（非 Node 源文件为空）。
 */
export function nodeRunAnchors(file: string, _text: string): RunAnchorMark[] {
  if (!isNodeRunFile(file)) return []
  const base = file.replace(/^.*[/\\]/u, '')
  return [{ kind: 'node', line: 1, label: `Run ${base}`, primary: true }]
}
