/**
 * **项目要求的 Java 版本**（票 01）：只回答"这个工作区要哪个大版本"，
 * 用于运行期判「配的 JDK 太低」。
 *
 * 读的是构建描述文件里的通用 `<properties>` 键（键名表在
 * `@zhangzhian/dsh-ide-shared/build-metadata`，核心不认识具体构建工具）。
 * 读不出来就是没有要求 —— 不猜、不默认。
 *
 * 纯函数：调用方把「文件名 + 文本」传进来。
 */
import { JAVA_VERSION_PROPERTY_KEYS } from '@zhangzhian/dsh-ide-shared/build-metadata'

/**
 * 从构建描述文件文本里抠出 `<properties>` 里的 Java 版本要求。
 *
 * 只认 {@link JAVA_VERSION_PROPERTY_KEYS} 这几个键；值可以是 `21`、`21.0`、
 * `1.8`。取第一个命中的键（键名表本身就是优先级）。
 * @param text - 构建描述文件全文。
 * @returns 大版本（如 `21`）；没有要求时 undefined。
 */
export function javaRequirementOfText(text: string): string | undefined {
  const properties = /<properties\b[^>]*>([\s\S]*?)<\/properties>/u.exec(text)?.[1]
  if (properties === undefined) return undefined
  for (const key of JAVA_VERSION_PROPERTY_KEYS) {
    const escaped = key.replaceAll('.', '\\.')
    const match = new RegExp(`<${escaped}\\s*>\\s*([^<\\s]+)\\s*</${escaped}\\s*>`, 'u').exec(properties)
    if (match === null) continue
    const raw = (match[1] ?? '').trim()
    const major = /^(\d+)(?:\.(\d+))?/u.exec(raw)
    if (major === null) continue
    const first = Number(major[1] ?? '')
    return String(first === 1 && major[2] !== undefined ? Number(major[2]) : first)
  }
  return undefined
}

/**
 * 在若干个构建描述文件里找 Java 版本要求（按传入顺序取第一个说得清的）。
 * @param sources - 文件（名 + 全文）。
 * @returns 大版本；都没有要求时 undefined。
 */
export function javaRequirementOf(sources: readonly { readonly name: string; readonly text: string }[]): string | undefined {
  for (const source of sources) {
    const requirement = javaRequirementOfText(source.text)
    if (requirement !== undefined) return requirement
  }
  return undefined
}
