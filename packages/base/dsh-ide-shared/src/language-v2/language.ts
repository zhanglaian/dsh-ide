/**
 * Language Platform v2 —— 语言身份契约（ADR-0035 §3.1）。
 *
 * `LanguageDescriptor` 只描述「这是什么语言、哪些文件属于它」，不包含服务、运行方式
 * 或工具链。文件 → 语言解析由内核统一提供，编辑器/服务/检查/测试共用同一结果。
 */
import type { LanguageId } from './ids.js'
import type { ManifestLanguage } from './manifest.js'

/** 文件匹配规则：扩展名（小写带点）、精确文件名、可选首行模式。 */
export interface LanguageFileMatch {
  readonly extensions: readonly string[]
  readonly fileNames?: readonly string[]
  /** 受限正则源码（首行匹配；非法正则视为不匹配）。 */
  readonly firstLine?: string
}

/** 语言描述符（`manifest.languages` 的运行期形状）。 */
export interface LanguageDescriptor {
  readonly id: LanguageId
  readonly name: string
  readonly aliases?: readonly string[]
  readonly fileMatch: LanguageFileMatch
}

/** 扩展名格式：小写、带点。 */
export const LANGUAGE_EXTENSION_PATTERN = /^\.[a-z0-9][a-z0-9+_-]*$/u

/**
 * 校验语言描述符的静态形状。
 *
 * @returns 第一处问题的人话；合法时 undefined。
 */
export function languageDescriptorProblem(descriptor: LanguageDescriptor): string | undefined {
  if (typeof descriptor !== 'object' || descriptor === null) return 'language descriptor must be an object'
  if (typeof descriptor.id !== 'string' || descriptor.id.trim() === '') return 'language id must be a non-empty string'
  if (typeof descriptor.name !== 'string' || descriptor.name.trim() === '') return `language "${descriptor.id}" needs a non-empty name`
  if (descriptor.aliases !== undefined) {
    if (!Array.isArray(descriptor.aliases) || !descriptor.aliases.every((alias) => typeof alias === 'string' && alias.trim() !== '')) {
      return `language "${descriptor.id}" aliases must be non-empty strings`
    }
    if (new Set(descriptor.aliases).size !== descriptor.aliases.length) {
      return `language "${descriptor.id}" aliases must not repeat`
    }
  }
  const fileMatch = descriptor.fileMatch
  if (typeof fileMatch !== 'object' || fileMatch === null) return `language "${descriptor.id}" needs fileMatch`
  if (!Array.isArray(fileMatch.extensions) || fileMatch.extensions.length === 0) {
    return `language "${descriptor.id}" needs at least one extension`
  }
  for (const extension of fileMatch.extensions) {
    if (typeof extension !== 'string' || !LANGUAGE_EXTENSION_PATTERN.test(extension)) {
      return `language "${descriptor.id}" extension "${String(extension)}" must be lowercase and start with "."`
    }
  }
  if (new Set(fileMatch.extensions).size !== fileMatch.extensions.length) {
    return `language "${descriptor.id}" extensions must not repeat`
  }
  if (fileMatch.fileNames !== undefined) {
    if (!Array.isArray(fileMatch.fileNames) || fileMatch.fileNames.some((name) => typeof name !== 'string' || name.trim() === '')) {
      return `language "${descriptor.id}" fileNames must be non-empty strings`
    }
  }
  if (fileMatch.firstLine !== undefined) {
    if (typeof fileMatch.firstLine !== 'string' || fileMatch.firstLine.length === 0) {
      return `language "${descriptor.id}" firstLine must be a non-empty pattern`
    }
    try {
      new RegExp(fileMatch.firstLine)
    } catch {
      return `language "${descriptor.id}" firstLine is not a valid regular expression`
    }
  }
  return undefined
}

/** 把 manifest 里的语言声明转成运行期描述符（host 注册/对账共用）。 */
export function languageDescriptorOf(manifestLanguage: ManifestLanguage): LanguageDescriptor {
  return {
    id: manifestLanguage.id,
    name: manifestLanguage.name,
    ...(manifestLanguage.aliases === undefined ? {} : { aliases: manifestLanguage.aliases }),
    fileMatch: {
      extensions: [...manifestLanguage.extensions],
      ...(manifestLanguage.fileNames === undefined ? {} : { fileNames: [...manifestLanguage.fileNames] }),
      ...(manifestLanguage.firstLine === undefined ? {} : { firstLine: manifestLanguage.firstLine }),
    },
  }
}
