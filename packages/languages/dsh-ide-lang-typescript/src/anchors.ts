/**
 * TypeScript 源文件的运行锚点（gutter ▶ 与宿主 materialize 共用）。
 *
 * `.ts` 的“运行这个文件”入口就是文件本身，落在第 1 行；类型声明文件（`.d.ts` /
 * `.d.mts` / `.d.cts`）不是可执行入口，不能出 ▶。这个过滤属于 TypeScript 插件
 * 自己的运行策略 —— 文件语言身份仍包含声明文件（LSP / 跳转照常），两件事分开。
 */
import type { RunAnchorMark } from '@zhangzhian/dsh-ide-shared/run-anchor'
import { normalizePath } from './project/paths.js'

/** `.ts` 系扩展名（文件语言身份、运行 / 锚点 / 编译回退共同判据）。 */
export const TYPESCRIPT_SOURCE_EXTENSIONS: readonly string[] = Object.freeze(['.ts', '.tsx', '.mts', '.cts'])

/**
 * 这个文件是不是 TypeScript 源文件（含声明文件；只看扩展名、小写归一）。
 * @param file - 工作区相对路径。
 * @returns 是时 true。
 */
export function isTypeScriptSourceFile(file: string): boolean {
  const lower = normalizePath(file).toLowerCase()
  return TYPESCRIPT_SOURCE_EXTENSIONS.some((extension) => lower.endsWith(extension))
}

/**
 * 是不是不能作为运行入口的 TypeScript 声明文件。
 * @param file - 工作区相对路径。
 * @returns `.d.ts` / `.d.mts` / `.d.cts` 时为 true。
 */
export function isTypeScriptDeclarationFile(file: string): boolean {
  const lower = normalizePath(file).toLowerCase()
  return lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts')
}

/**
 * 这个文件能不能作为 TypeScript 运行入口（源文件且不是声明文件）。
 * @param file - 工作区相对路径。
 * @returns 可运行时 true。
 */
export function isTypeScriptRunFile(file: string): boolean {
  return isTypeScriptSourceFile(file) && !isTypeScriptDeclarationFile(file)
}

/**
 * TypeScript 文件的运行锚点（一个“运行这个文件”的主锚点，line=1）。
 * @param file - 工作区相对文件路径。
 * @param _text - 文件内容（入口位置不依赖内容）。
 * @returns 锚点（不可运行的声明文件为空）。
 */
export function typescriptRunAnchors(file: string, _text: string): RunAnchorMark[] {
  if (!isTypeScriptRunFile(file)) return []
  const base = normalizePath(file).replace(/^.*[/\\]/u, '')
  return [{ kind: 'typescript', line: 1, label: `Run ${base}`, primary: true }]
}
