/**
 * 声明索引的**宿主侧薄封装** —— 纯函数，不碰 `ctx` / HTTP / 文件系统。
 *
 * ## 这里为什么还有一层
 *
 * 「抽什么声明」是语言知识，已经全部在
 * `@zhangzhian/dsh-ide-shared/search` 的 `declarations.ts` 里（规则表 +
 * 逐行解析 + 包名推导）。本文件只做三件**宿主**才关心的事：
 *
 * 1. **白名单与体积门槛**：哪些扩展名值得读、单个文件多大就不读
 *    （方案 §5.2 L2：只读白名单扩展名、单文件 ≤ 512KB）；
 * 2. **数量上限**：单文件 ≤ 200 条、总量 ≤ 20000 条（方案附录 B）；
 * 3. **线上映射**：把 shared 的 `ParsedDeclaration` 补上 `path` / `language`
 *    变成 `contract.ts` 的 {@link DeclarationHit}。
 *
 * 拆出来的意义是可单测：这些纯函数和「起 http server、造假工作区」的集成
 * 测试分开测，边界（512KB、200 条、limit 规整）不用靠真实文件去撞。
 *
 * 遍历、时限、读失败跳过都不在这里 —— 那是 `./walker.js` 的职责。
 */
import type { FsDirEntry } from '@deepseek-ai/dsh-fs'
import {
  DECLARATION_EXTENSIONS,
  extensionOfPath,
  parseFileDeclarations,
  type ParsedDeclaration,
} from '@zhangzhian/dsh-ide-shared/search'
import type { DeclarationHit } from '../contract.js'

/** 单文件超过这个字节数就不进声明索引（方案附录 B 与文本查找共用 512KB）。 */
export const DECLARATIONS_MAX_FILE_BYTES = 512 * 1024

/** 单文件最多收多少条声明（一个所有类型都塞进一个文件的大杂烩不该拖死索引）。 */
export const DECLARATIONS_MAX_PER_FILE = 200

/** 一次扫描最多返回多少条声明；客户端可以用 `limit` 收窄，不能放大。 */
export const DECLARATIONS_MAX_TOTAL = 20_000

/**
 * 白名单扩展名集合。
 *
 * 键直接来自 shared 的规则表 —— 两份白名单会分叉成「路由愿意读但规则表不认识」
 * 或反过来，而两种分叉的表现都是「这个语言的类搜不到」。
 */
const DECLARATION_EXTENSION_SET: ReadonlySet<string> = new Set(DECLARATION_EXTENSIONS)

/**
 * 这个目录项是不是声明索引该读的源文件。
 *
 * 判定 = 扩展名在共享规则表白名单里 **且** 大小不超过
 * {@link DECLARATIONS_MAX_FILE_BYTES}。`size` 缺省按 0 处理：后端报不出大小时
 * 宁可读一次（构建在后台跑，多读一个文件也不会让谁等）。
 *
 * 这个函数直接当 `walkWorkspace` 的 `shouldReadFile` 用：返回 `false` 的文件
 * 连读都不读，也不计入 `scanned`。
 *
 * @param entry - 目录项（只要 `name` / `size`）。
 * @returns 要读时为 `true`。
 */
export function isDeclarationSource(entry: Pick<FsDirEntry, 'name' | 'size'>): boolean {
  const extension = extensionOfPath(entry.name)
  if (extension === undefined || !DECLARATION_EXTENSION_SET.has(extension)) return false
  return (entry.size ?? 0) <= DECLARATIONS_MAX_FILE_BYTES
}

/**
 * 把 shared 的解析结果映射成线上契约的一条。
 *
 * @param path - 工作区相对路径（`/` 分隔）。
 * @param parsed - shared 抽出来的声明。
 * @returns 带路径与语言标识的 {@link DeclarationHit}。
 */
export function toDeclarationHit(path: string, parsed: ParsedDeclaration): DeclarationHit {
  const extension = extensionOfPath(path)
  return {
    name: parsed.name,
    kind: parsed.kind,
    path,
    line: parsed.line,
    // `extensionOfPath` 含前导点且已小写；契约里的 `language` 不带点。
    language: extension === undefined ? '' : extension.slice(1),
    // `exactOptionalPropertyTypes` 下不能传 `container: undefined`：没有就整键省略。
    ...(parsed.container === undefined ? {} : { container: parsed.container }),
  }
}

/**
 * 抽一个文件的声明，并映射成线上契约。
 *
 * **读内容不在这里**：调用方先从 `ctx.fs.readText` 拿文本；读失败（二进制 /
 * 非 UTF-8 / 权限）让异常抛给 walker 静默跳过 —— 那是 `walker.ts` 定好的策略。
 *
 * 特殊文件（`module-info` / `package-info`）与不认识的扩展名由 shared 的
 * {@link parseFileDeclarations} 挡住，这里不再判一遍。
 *
 * @param path - 工作区相对路径（`/` 分隔）。
 * @param text - 文件内容。
 * @returns 声明列表（按行号升序）；不该产出声明时是空数组。
 */
export function declarationHitsOf(path: string, text: string): DeclarationHit[] {
  return parseFileDeclarations(path, text, { maxDeclarations: DECLARATIONS_MAX_PER_FILE }).map(
    (parsed) => toDeclarationHit(path, parsed),
  )
}

/**
 * 把 `limit` 查询参数规整成有效上限。
 *
 * 规则与 `/search` 的 `limit` 一致：缺省 / 非正整数一律按默认上限；
 * 传得比 {@link DECLARATIONS_MAX_TOTAL} 大就**收窄**到上限 —— `limit` 只能
 * 让客户端少要一点，不能绕过服务端的总量预算。
 *
 * @param raw - `url.searchParams.get('limit')` 的原始值（可能为 `null`）。
 * @returns 有效上限（正整数）。
 */
export function declarationLimitOf(raw: string | null): number {
  const value = Number(raw ?? '')
  if (!Number.isInteger(value) || value <= 0) return DECLARATIONS_MAX_TOTAL
  return Math.min(value, DECLARATIONS_MAX_TOTAL)
}

/**
 * 把 `since` 查询参数规整成"客户端手里的版本号"。
 *
 * 缺省 / 空串 / 非整数一律当作**没传**（拿全量）：宁可多传一份数据，也不要
 * 因为一个畸形参数让客户端以为自己是最新的、永远看不到结果。
 *
 * @param raw - `url.searchParams.get('since')` 的原始值（可能为 `null`）。
 * @returns 有效版本号；没有时是 `undefined`。
 */
export function declarationSinceOf(raw: string | null): number | undefined {
  if (raw === null || raw === '') return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) return undefined
  return value
}
