/**
 * 符号候选的**打分与挑选**（附 A.3 的查询第 2 步）。
 *
 * 纯函数：输入是「当前文件的上下文」+「扫描器给的一批同名符号」，输出唯一最高分
 * 或同分候选。不碰 DOM、不碰 CodeMirror —— 所以规则本身可以被 `node:test` 直接钉住。
 *
 * ## 打分表（和附 A.3 逐条一致）
 *
 * | 条件 | 分 |
 * | --- | --- |
 * | 同文件 | +100 |
 * | 同类 / 外层类 | +50 |
 * | 显式 import | +30 |
 * | 同 package | +20 |
 * | 同模块（Maven module 目录） | +10 |
 *
 * ## 为什么是「后缀匹配」而不是全等
 *
 * 扫描器给的 `container` 是全限定名（`com.shop.user.UserService`），而当前文件里
 * Lezer 能给的只有外层类型链（`UserService.Inner`）—— 两边都拿不到对方的全部信息。
 * 但「是不是同一个类」只取决于**后缀**：`com.shop.user.UserService` 的结尾就是
 * `UserService`。所以这里按 `.` 分段做后缀比较，不做字符串全等。
 *
 * ## 同模块怎么判
 *
 * 不做 Maven 解析（那是扫描器的事）。这里用路径近似：`…/模块名/src/…` 里的
 * `模块名` 就是模块；没有 `/src/` 时退化成文件所在目录。这个近似只值 +10，
 * 判错也只是排序微调，不会把「同文件」压下去。
 */
import { dirName } from '../../contract.js'
import type { SymbolHit } from '../../contract.js'

/** 当前文件的查询上下文。 */
export interface SymbolScoreContext {
  /** 当前文件的工作区相对路径（`/` 分隔）。 */
  readonly path: string
  /** 当前文件的 package（没有声明时省略）。 */
  readonly packageName?: string | undefined
  /** 光标所在成员的外层类型链（`UserService.Inner`；不在类里时省略）。 */
  readonly container?: string | undefined
  /** 当前文件的显式 import（原文目标：`a.b.C` / `a.b.*` / static `a.b.C.m`）。 */
  readonly imports: readonly string[]
}

/** 排序后的结果。 */
export interface RankedSymbols {
  /** 唯一最高分（可以直接跳）。 */
  readonly best?: SymbolHit | undefined
  /** 同分候选（`best` 为空且非空时要弹列表）。 */
  readonly candidates: readonly SymbolHit[]
}

/** 各档分值（测试直接引用这些常量，避免改代码忘改文档）。 */
export const SYMBOL_SCORES = {
  sameFile: 100,
  sameContainer: 50,
  explicitImport: 30,
  samePackage: 20,
  sameModule: 10,
} as const

/**
 * 从 Java 文本里抽 package / import（符号打分的上下文）。
 *
 * @param text - 全文。
 * @param path - 当前文件相对路径。
 * @param container - 光标所在成员的外层类型链（可选）。
 * @returns 打分上下文。
 */
export function javaScoreContext(text: string, path: string, container?: string): SymbolScoreContext {
  const packageMatch = /^\s*package\s+([\w.]+)\s*;/m.exec(text)
  const imports: string[] = []
  for (const match of text.matchAll(/^\s*import\s+(?:static\s+)?([\w.*]+)\s*;/gm)) {
    const target = match[1]
    if (target !== undefined) imports.push(target)
  }
  const packageName = packageMatch?.[1]
  return {
    path,
    ...(packageName === undefined ? {} : { packageName }),
    ...(container === undefined || container === '' ? {} : { container }),
    imports,
  }
}

/**
 * 给一个候选打分。
 *
 * @param hit - 候选符号。
 * @param context - 当前文件上下文。
 * @returns 分数（越大越可能是用户想点的那个）。
 */
export function scoreSymbol(hit: SymbolHit, context: SymbolScoreContext): number {
  let score = 0
  if (normalizePath(hit.file) === normalizePath(context.path)) score += SYMBOL_SCORES.sameFile
  if (context.container !== undefined && sameOrOuterContainer(hit.container, context.container)) {
    score += SYMBOL_SCORES.sameContainer
  }
  if (context.imports.some((target) => importMatches(target, hit.container))) score += SYMBOL_SCORES.explicitImport
  if (
    context.packageName !== undefined &&
    (hit.container === context.packageName || hit.container.startsWith(`${context.packageName}.`))
  ) {
    score += SYMBOL_SCORES.samePackage
  }
  if (sameModule(context.path, hit.file)) score += SYMBOL_SCORES.sameModule
  return score
}

/**
 * 打分、排序、选唯一最高分。
 *
 * 排序键：分数降序 → 文件 → 行号。**同分**（且不是唯一最高）时返回全部最高分
 * 候选，由 UI 弹列表让用户选；这保证「点错了也能看见」，不会偷偷跳到一个
 * 靠排序侥幸胜出的文件。
 *
 * @param hits - 候选符号。
 * @param context - 当前文件上下文。
 * @returns 唯一最高分或同分候选。
 */
export function rankSymbols(hits: readonly SymbolHit[], context: SymbolScoreContext): RankedSymbols {
  if (hits.length === 0) return { candidates: [] }
  const scored = hits.map((hit) => ({ hit, score: scoreSymbol(hit, context) }))
  scored.sort(
    (left, right) =>
      right.score - left.score ||
      normalizePath(left.hit.file).localeCompare(normalizePath(right.hit.file)) ||
      left.hit.line - right.hit.line,
  )
  const first = scored[0]
  if (first === undefined) return { candidates: [] }
  const top = scored.filter((entry) => entry.score === first.score)
  if (top.length === 1) return { best: first.hit, candidates: [] }
  return { candidates: top.map((entry) => entry.hit) }
}

// ─────────────────────────────── 内部 ───────────────────────────────

/** 路径归一化（扫描器可能给 Windows 风格的分隔符）。 */
function normalizePath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//u, '')
}

/** `hitContainer` 是否就是当前类、或当前类的外层类。 */
function sameOrOuterContainer(hitContainer: string, current: string): boolean {
  const hit = hitContainer.replace(/^\./u, '')
  const now = current.replace(/^\./u, '')
  if (hit === now) return true
  // 扫描器给全限定名：`com.shop.UserService` 结尾是当前链 `UserService`。
  if (hit.endsWith(`.${now}`)) return true
  /*
   * 候选是**外层类**：扫描器给的是全限定名（`com.shop.UserService`），而当前
   * 容器只有外层链（`UserService.Inner`）—— 拿候选的最后一段去比当前链的开头。
   * 同名类在不同包会误判，但这一档只 +50，且同文件/同 package 的规则会先把它
   * 拉开；宁可多给候选一点分，也不要漏掉「在外层类里」这种最常见的场景。
   */
  const last = hit.split('.').pop()
  if (last !== undefined && last !== '' && (now === last || now.startsWith(`${last}.`))) return true
  return false
}

/** 一个 import 是否指向某个容器。 */
function importMatches(target: string, container: string): boolean {
  const clean = container.replace(/^\./u, '')
  if (target.endsWith('.*')) {
    const namespace = target.slice(0, -2)
    return clean === namespace || clean.startsWith(`${namespace}.`)
  }
  if (clean === target || clean.startsWith(`${target}.`)) return true
  /*
   * static import：`import static a.b.C.m;` 的容器是 `a.b.C` —— 去掉最后一段再比。
   * 只在「最后一段像成员名」时做（首字母小写），避免把 `a.b.C` 误砍成 `a.b`。
   */
  const lastDot = target.lastIndexOf('.')
  if (lastDot === -1) return false
  const stem = target.slice(lastDot + 1)
  // 最后一段首字母小写才像成员名（`a.b.C` 的 `C` 是类，不能砍成 `a.b`）。
  if (!/^[a-z]/u.test(stem)) return false
  const owner = target.slice(0, lastDot)
  return clean === owner || clean.startsWith(`${owner}.`)
}

/**
 * 两个文件是否属于同一个「模块」。
 *
 * @param left - 当前文件。
 * @param right - 候选文件。
 * @returns 同模块时为 `true`。
 */
export function sameModule(left: string, right: string): boolean {
  const leftKey = moduleKey(left)
  const rightKey = moduleKey(right)
  return leftKey !== '' && leftKey === rightKey
}

/** 路径 → 模块键（`…/模块/src/…` 里的模块目录；没有 src 时用所在目录）。 */
function moduleKey(path: string): string {
  const normalized = normalizePath(path)
  const src = normalized.indexOf('/src/')
  if (src !== -1) return normalized.slice(0, src)
  return dirName(normalized)
}

